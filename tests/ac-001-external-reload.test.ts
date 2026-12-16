// @vitest-environment jsdom
import { required } from './required';
import { afterEach, expect, it, vi } from 'vitest';
import { shell, startShell, settle } from './shell-behavior-harness';
import { fileStat, recoveryDiscard, textReadAll, textRefresh } from '../src/common/ipc';
import { t } from '../src/common/i18n';

const original = { len: 10, modifiedMs: 100, isDir: false };
const changed = { len: 10, modifiedMs: 90, isDir: false };
const a = 'C:\\a.txt';
const b = 'C:\\b.txt';
const focus = () => window.dispatchEvent(new Event('focus'));
let removeFocusListeners: (() => void) | undefined;

afterEach(() => {
  removeFocusListeners?.();
  vi.mocked(fileStat).mockReset().mockResolvedValue(original);
  vi.mocked(textReadAll).mockReset().mockResolvedValue('hello');
  vi.mocked(textRefresh).mockReset();
  vi.clearAllTimers();
  vi.useRealTimers();
});

async function start(...paths: string[]) {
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
  shell.cli(paths);
  await settle();
  vi.mocked(fileStat).mockClear();
  vi.mocked(textReadAll).mockClear();
  vi.mocked(textRefresh).mockClear().mockResolvedValue({ len: 10, changed: true });
}

it('焦点和轮询单飞，挂载消费已验证正文及版本，恢复行锚', async () => {
  await start(a);
  shell.edit.opts.onStatus({ dirty: false, line: 5, col: 1 });
  vi.mocked(fileStat).mockResolvedValue(changed);
  vi.mocked(textReadAll).mockResolvedValueOnce('new text');
  focus(); focus();
  await settle();
  shell.edit.view = {};
  await vi.advanceTimersByTimeAsync(2000);
  await settle();
  expect(textReadAll).toHaveBeenCalledExactlyOnceWith(a, 'UTF-8');
  expect(shell.edit.opts.initialDoc).toBe('new text');
  expect(shell.edit.opts.expectedDisk).toEqual({ len: changed.len, modifiedMs: changed.modifiedMs });
  // 行锚在编辑器构造时交给它首帧落位（目标行对齐视口顶），不再等挂载完成后的定时器
  expect(shell.edit.opts.initialLine).toBe(5);
  expect(shell.flash.mock.calls.filter(([msg]) => msg === t('msg.reloaded'))).toHaveLength(1);
});

it('读取失败保留视图及基线，下一次 focus 重试', async () => {
  await start(a);
  const old = shell.edit;
  vi.mocked(fileStat).mockResolvedValue(changed);
  vi.mocked(textReadAll).mockRejectedValueOnce(new Error('temporary failure')).mockResolvedValueOnce('recovered');
  focus(); await settle();
  expect(shell.edit).toBe(old);
  expect(old.destroyed).toBe(false);
  expect(old.opts.expectedDisk).toBeTruthy();
  expect(required(old.opts.expectedDisk).modifiedMs).toBe(original.modifiedMs);
  expect(shell.flash).toHaveBeenCalledWith(t('msg.reloadFailed'));
  focus(); await settle();
  expect(shell.edit.opts.initialDoc).toBe('recovered');
});

it('确认中的 F5 跟随原始目标，确认后切去别的标签不重载', async () => {
  await start(a, b);
  shell.edit.opts.onStatus({ dirty: true, line: 1, col: 1 });
  let confirm!: (ok: boolean) => void;
  shell.confirm.mockReturnValueOnce(new Promise<boolean>(resolve => { confirm = resolve; }));
  shell.actions.run('file.reload');
  shell.store.activate(0);
  await settle();
  confirm(true);
  await settle();
  expect(shell.edit.filePath).toBe(a);
  expect(textRefresh).not.toHaveBeenCalled();
  expect(recoveryDiscard).not.toHaveBeenCalled();
});

it('切标签使旧读取失效，返回标签时重新检测', async () => {
  await start(a, b);
  vi.mocked(fileStat).mockImplementation(async path => path === b ? changed : original);
  let finishRead!: (text: string) => void;
  vi.mocked(textReadAll).mockReturnValueOnce(new Promise<string>(resolve => { finishRead = resolve; }));
  focus(); await settle();
  shell.store.activate(0);
  await settle();
  const other = shell.edit;
  finishRead('stale');
  await settle();
  expect(shell.edit).toBe(other);
  expect(shell.edit.filePath).toBe(a);
  vi.mocked(textReadAll).mockResolvedValueOnce('fresh');
  shell.store.activate(1);
  await settle();
  expect(shell.edit.opts.initialDoc).toBe('fresh');
});

it('重载期间自身保存使请求失效，已读版本采用保存回执', async () => {
  await start(a);
  const old = shell.edit;
  vi.mocked(fileStat).mockResolvedValue(changed);
  let finishRead!: (text: string) => void;
  vi.mocked(textReadAll).mockReturnValueOnce(new Promise<string>(resolve => { finishRead = resolve; }));
  focus(); await settle();
  await old.save();
  finishRead('stale');
  await settle();
  expect(shell.edit).toBe(old);
  expect(shell.edit.opts.expectedDisk).toEqual({ len: 20, modifiedMs: 200 });
  expect(shell.flash).not.toHaveBeenCalledWith(t('msg.reloaded'));
});

it('文件增长至上限以上时保留现有编辑缓冲', async () => {
  await start(a);
  const old = shell.edit;
  vi.mocked(fileStat).mockResolvedValue({ ...changed, len: 10 * 1024 * 1024 + 1 });
  focus(); await settle();
  expect(shell.edit).toBe(old);
  expect(textReadAll).not.toHaveBeenCalled();
  expect(old.opts.expectedDisk).toBeTruthy();
  expect(required(old.opts.expectedDisk).modifiedMs).toBe(100);
});

it('读盘期间磁盘再次变动时保留旧版本与缓冲', async () => {
  await start(a);
  const old = shell.edit;
  vi.mocked(fileStat).mockResolvedValueOnce(changed).mockResolvedValueOnce({ ...changed, modifiedMs: 91 });
  focus(); await settle();
  expect(textReadAll).toHaveBeenCalledOnce();
  expect(shell.edit).toBe(old);
  expect(old.opts.expectedDisk).toBeTruthy();
  expect(required(old.opts.expectedDisk).modifiedMs).toBe(100);
});

it('F5 读盘期间继续编辑会保留缓冲及恢复快照', async () => {
  await start(a);
  const old = shell.edit;
  old.opts.onStatus({ dirty: true, line: 1, col: 1 });
  shell.confirm.mockResolvedValueOnce(true);
  let finishRead!: (text: string) => void;
  vi.mocked(textReadAll).mockReturnValueOnce(new Promise<string>(resolve => { finishRead = resolve; }));
  shell.actions.run('file.reload');
  await settle();
  (old.opts.onDocChange as (doc: unknown) => void)({});
  finishRead('stale'); await settle();
  expect(shell.edit).toBe(old);
  expect(recoveryDiscard).not.toHaveBeenCalled();
});

it('F5 确认后成功提交空文件，并清理已放弃的恢复快照', async () => {
  await start(a);
  shell.edit.opts.onStatus({ dirty: true, line: 5, col: 1 });
  shell.confirm.mockResolvedValueOnce(true);
  vi.mocked(fileStat).mockResolvedValue({ ...changed, len: 0 });
  vi.mocked(textRefresh).mockResolvedValueOnce({ len: 0, changed: true });
  vi.mocked(textReadAll).mockResolvedValueOnce('');
  shell.actions.run('file.reload');
  await settle();
  expect(shell.edit.opts.initialDoc).toBe('');
  expect(shell.edit.opts.startDirty).toBe(false);
  expect(recoveryDiscard).toHaveBeenCalledExactlyOnceWith([a]);
});
