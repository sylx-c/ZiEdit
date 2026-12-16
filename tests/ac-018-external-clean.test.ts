// @vitest-environment jsdom
// US2 T030：无未保存修改的标签遇外部变化——干净热刷新矩阵（contracts/workbench.md §2）。
// 自动刷新只发生在「确认无未保存修改且读取成功」；删除与暂时不可读分呈；任何失败都不弹冲突条。
import { afterEach, expect, it, vi } from 'vitest';
import { shell, startShell, settle } from './shell-behavior-harness';
import { fileStat, recoverySnapshot, textReadAll } from '../src/common/ipc';
import { t } from '../src/common/i18n';

const original = { len: 10, modifiedMs: 100, isDir: false };
const changed = { len: 12, modifiedMs: 150, isDir: false };
const a = 'C:\\a.txt';
const focus = () => window.dispatchEvent(new Event('focus'));
let removeFocusListeners: (() => void) | undefined;

afterEach(() => {
  removeFocusListeners?.();
  removeFocusListeners = undefined;
  vi.mocked(fileStat).mockReset().mockResolvedValue(original);
  vi.mocked(textReadAll).mockReset().mockResolvedValue('hello');
  vi.clearAllTimers();
  vi.useRealTimers();
});

async function start() {
  vi.useFakeTimers();
  const listeners: EventListenerOrEventListenerObject[] = [];
  const add = window.addEventListener.bind(window);
  const spy = vi.spyOn(window, 'addEventListener').mockImplementation((type, listener, options) => {
    if (type === 'focus' && listener) listeners.push(listener);
    add(type, listener, options);
  });
  try {
    await startShell();
  } finally {
    spy.mockRestore();
    removeFocusListeners = () => listeners.forEach(listener => { window.removeEventListener('focus', listener); });
  }
  shell.cli([a]);
  await settle();
  shell.edit.opts.onStatus({ dirty: false, line: 1, col: 1 });
  vi.mocked(fileStat).mockClear().mockResolvedValue(original);
  vi.mocked(textReadAll).mockClear().mockResolvedValue('hello');
  vi.mocked(recoverySnapshot).mockClear();
}

const reloadedHints = () => shell.flash.mock.calls.filter(([msg]) => msg === t('msg.reloaded')).length;
const bar = (): HTMLElement | null => document.querySelector('#conflictSlot .conflict-bar');

it('干净标签：最新磁盘内容自动载入，阅读位置保持，温和提示只出一次，不弹冲突条', async () => {
  await start();
  const view = shell.edit;
  shell.edit.opts.onStatus({ dirty: false, line: 5, col: 1 });
  vi.mocked(fileStat).mockResolvedValue(changed);
  vi.mocked(textReadAll).mockResolvedValueOnce('new text');
  focus(); focus();
  await settle();
  expect(textReadAll).toHaveBeenCalledExactlyOnceWith(a, 'UTF-8');
  expect(shell.edit).not.toBe(view);
  expect(shell.edit.opts.initialDoc).toBe('new text');
  expect(shell.edit.opts.expectedDisk).toEqual({ len: changed.len, modifiedMs: changed.modifiedMs });
  expect(reloadedHints()).toBe(1);
  expect(bar()).toBeNull();
  shell.edit.view = {}; // 新视图就绪（替身以 view 非空表示已建编辑器），锚点恢复才会定位
  // 刷新后的后续探测（轮询/聚焦）不再重复提示，也不写恢复快照（没有未保存内容）
  await vi.advanceTimersByTimeAsync(4000);
  await settle();
  focus();
  await settle();
  expect(reloadedHints()).toBe(1);
  expect(recoverySnapshot).not.toHaveBeenCalled();
  expect(bar()).toBeNull();
  // 阅读位置：行锚在重挂的编辑器构造时交给它首帧落位（目标行对齐视口顶），不再等挂载完成后的定时器
  expect(shell.edit.opts.initialLine).toBe(5);
});

it.each([
  ['同刻不同大小', { ...original, len: 11 }],
  ['mtime 回退', { ...original, modifiedMs: 90 }],
])('判定按 (len, modifiedMs) 不等：%s 也算外部变化并刷新', async (_label, stat) => {
  await start();
  const view = shell.edit;
  vi.mocked(fileStat).mockResolvedValue(stat);
  focus();
  await settle();
  expect(shell.edit).not.toBe(view);
  expect(shell.edit.opts.expectedDisk).toEqual({ len: stat.len, modifiedMs: stat.modifiedMs });
});

it('读取失败保留旧内容与基线，不弹冲突条；下次聚焦重试成功', async () => {
  await start();
  const view = shell.edit;
  vi.mocked(fileStat).mockResolvedValue(changed);
  vi.mocked(textReadAll).mockRejectedValueOnce(new Error('sharing violation')).mockResolvedValueOnce('recovered');
  focus(); await settle();
  expect(shell.edit).toBe(view);
  expect(view.destroyed).toBe(false);
  expect(view.opts.expectedDisk?.modifiedMs).toBe(original.modifiedMs);
  expect(shell.flash).toHaveBeenCalledWith(t('msg.reloadFailed'));
  expect(bar()).toBeNull();
  focus(); await settle();
  expect(shell.edit.opts.initialDoc).toBe('recovered');
  expect(shell.edit.opts.expectedDisk?.modifiedMs).toBe(changed.modifiedMs);
});

it('外部删除：标签划线弱化并提示，不重载、不弹冲突条；文件回到磁盘后自动载入', async () => {
  await start();
  const view = shell.edit;
  vi.mocked(fileStat).mockRejectedValueOnce('NOT_FOUND (os error 2)');
  focus(); await settle();
  const tabEl = document.querySelector<HTMLElement>('.tab');
  expect(tabEl?.classList.contains('tab-del')).toBe(true);
  expect(shell.flash).toHaveBeenCalledWith(t('msg.fileDeleted'));
  expect(textReadAll).not.toHaveBeenCalled();
  expect(shell.edit).toBe(view);
  expect(bar()).toBeNull();
  // 已确认删除的标签不再轮询探测；重新聚焦即可重探
  vi.mocked(fileStat).mockResolvedValue(changed);
  focus(); await settle();
  expect(shell.edit).not.toBe(view);
  expect(document.querySelector<HTMLElement>('.tab')?.classList.contains('tab-del')).toBe(false);
  expect(reloadedHints()).toBe(1);
});

it('暂时不可读（权限/共享冲突）与删除分呈：不划线、提示可重试，恢复后自动刷新', async () => {
  await start();
  const view = shell.edit;
  vi.mocked(fileStat).mockRejectedValue('permission denied (os error 5)');
  focus(); focus();
  await settle();
  expect(document.querySelector<HTMLElement>('.tab')?.classList.contains('tab-del')).toBe(false);
  expect(shell.flash.mock.calls.filter(([msg]) => msg === t('msg.reloadFailed'))).toHaveLength(1);
  expect(shell.flash).not.toHaveBeenCalledWith(t('msg.fileDeleted'));
  expect(shell.edit).toBe(view);
  expect(bar()).toBeNull();
  vi.mocked(fileStat).mockResolvedValue(changed);
  focus(); await settle();
  expect(shell.edit).not.toBe(view);
});
