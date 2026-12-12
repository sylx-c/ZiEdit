// @vitest-environment jsdom
// 验收测试：001 会话与标签管理（AC-1 冷启动恢复 / 001-AC-2 重复打开激活 / 001-AC-3 会话往返）
// 纯逻辑层验证，不依赖 DOM 与 Tauri runtime；跨平台一致（AC-3 的逻辑子集）。
import { afterEach, describe, expect, it, vi } from 'vitest';
import { shell, startShell, settle, tabNames, clickText } from './shell-behavior-harness';
import { openFile, recoveryDiscard, recoveryList, recoveryRead, textSave } from '../src/common/ipc';
import { t } from '../src/common/i18n';
import { TabStore } from '../src/common/state';
import { tabDropIndex } from '../src/shell/tab-dnd';
import { open as openDialog } from '@tauri-apps/plugin-dialog';
import type { SessionState, TabState } from '../src/common/ipc';

function tab(path: string, route: 'text' | 'image' = 'text'): TabState {
  return { path, route, language: route === 'text' ? 'JSON' : null, scroll: 0, bookmarks: [] };
}

describe('AC-1 冷启动恢复（001 规则：会话记忆标签与状态）', () => {
  it('上次打开的多个标签可完整恢复并激活原活动项', () => {
    const prev = new TabStore();
    prev.open(tab('src/main.rs', 'text'));
    prev.open(tab('logs/app.log', 'text'));
    prev.open({ ...tab('assets/icon.png', 'image') });
    prev.activate(1); // 上次活动 = logs/app.log
    const snapshot: SessionState = prev.session();

    const booted = new TabStore();
    expect(booted.restore(snapshot)).toBe(3);
    expect(booted.tabs.map(t => t.path)).toEqual(['src/main.rs', 'logs/app.log', 'assets/icon.png']);
    expect(booted.activeIndex).toBe(1);
  });

  it('损坏/非法会话恢复为 0 个且不抛错（空态降级）', () => {
    const s = new TabStore();
    expect(s.restore(null)).toBe(0);
    expect(s.restore({ tabs: 'x' } as unknown as SessionState)).toBe(0);
    expect(s.tabs).toHaveLength(0);
  });

  it('会话变更触发持久化回调（供外层防抖保存）', () => {
    const onSave = vi.fn();
    const s = new TabStore({ onSave });
    s.open(tab('a.txt'));
    expect(onSave).toHaveBeenCalled();
  });
});

describe('001-AC-2 重复打开同一文件激活已有标签', () => {
  it('重复打开不新增标签，仅激活', () => {
    const s = new TabStore();
    s.open(tab('a.txt'));
    s.open(tab('b.txt'));
    expect(s.open(tab('a.txt'))).toBe('activated');
    expect(s.tabs).toHaveLength(2);
    expect(s.activeIndex).toBe(0);
  });
});

describe('001-AC-3 会话序列化往返一致', () => {
  it('拖动非活动标签跨过活动标签不切换内容身份', () => {
    const s = new TabStore();
    for (const p of ['a.txt', 'b.txt', 'c.txt']) s.open(tab(p));
    s.activate(1);
    s.move(0, 2);
    expect(s.active()?.path).toBe('b.txt');
    s.move(2, 0);
    expect(s.active()?.path).toBe('b.txt');
  });

  it('目录改名迁移子标签且保留状态，不误迁同前缀目录', () => {
    const s = new TabStore();
    s.open({ ...tab('E:\\old\\a.txt'), scroll: 12, bookmarks: [3] });
    s.open(tab('E:\\old2\\b.txt'));
    s.activate(0);
    s.renamePath('E:\\old', 'E:\\new');
    expect(s.active()).toMatchObject({ path: 'E:\\new\\a.txt', scroll: 12, bookmarks: [3] });
    expect(s.tabs[1].path).toBe('E:\\old2\\b.txt');
  });
  it('单文件改名只替换完全相等的路径，不迁子路径', () => {
    const s = new TabStore();
    s.open({ ...tab('E:\\notes'), scroll: 4, bookmarks: [1], routeLocked: true });
    s.open(tab('E:\\notes\\child.txt'));
    s.activate(0);
    s.renamePath('E:\\notes', 'E:\\notes-old', true);
    expect(s.active()).toMatchObject({ path: 'E:\\notes-old', scroll: 4, bookmarks: [1], routeLocked: true });
    expect(s.tabs[1].path).toBe('E:\\notes\\child.txt');
  });
  it('session → restore → session 完全一致', () => {
    const s1 = new TabStore();
    s1.open(tab('a.rs')); s1.open(tab('b.bin', 'image'));
    s1.activate(0);
    const snap = s1.session();
    const s2 = new TabStore();
    s2.restore(snap);
    expect(s2.session()).toEqual(snap);
  });
});
afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); });
async function draft() {
  shell.actions.run('file.newDraft'); await settle();
  shell.edit.opts.onStatus({ dirty: true, line: 1, col: 1 });
}
describe('F001-04 草稿另存后关联文件', () => {
  it('原生保存对话框失败显示原因，保留来源草稿与快照', async () => {
    vi.useFakeTimers(); await startShell(); await draft();
    const previous = tabNames();
    shell.saveDialog.mockRejectedValueOnce(new Error('dialog unavailable'));
    await shell.edit.save(); await settle();
    expect(shell.alert).toHaveBeenCalledWith(expect.stringContaining('dialog unavailable'));
    expect(tabNames()).toEqual(previous);
    expect(textSave).not.toHaveBeenCalled();
    expect(recoveryDiscard).not.toHaveBeenCalled();
  });
  it.each(['file.openFile', 'file.openFolder'])('%s 原生对话框失败显示原因', async action => {
    vi.useFakeTimers(); await startShell();
    vi.mocked(openDialog).mockRejectedValueOnce(new Error('dialog unavailable'));
    shell.actions.run(action); await settle();
    expect(shell.alert).toHaveBeenCalledWith(expect.stringContaining('dialog unavailable'));
    expect(tabNames()).toEqual([]);
  });
  it.each(['cancel', 'failure', 'success'])('另存：%s', async outcome => {
    vi.useFakeTimers(); await startShell(); await draft();
    const previous = tabNames();
    shell.saveDialog.mockResolvedValueOnce(outcome === 'cancel' ? null : 'C:\\saved.txt');
    if (outcome === 'failure') vi.mocked(textSave).mockRejectedValueOnce(new Error('disk full'));
    await shell.edit.save(); await settle();
    expect(tabNames()).toEqual(outcome === 'success' ? ['saved.txt'] : previous);
    if (outcome === 'success') {
      expect(recoveryDiscard).toHaveBeenCalledWith([expect.stringMatching(/^draft:\/\//)]);
      await shell.edit.save(); await settle();
      expect(textSave).toHaveBeenLastCalledWith('C:\\saved.txt', 'edited', 'UTF-8');
      expect(shell.saveDialog).toHaveBeenCalledTimes(1);
    } else expect(recoveryDiscard).not.toHaveBeenCalled();
  });
  it('另存目标已有脏标签时在写盘前阻止，保留双方内容', async () => {
    vi.useFakeTimers(); await startShell();
    shell.cli(['C:\\saved.txt']); await settle();
    shell.edit.opts.onStatus({ dirty: true, line: 1, col: 1 });
    await draft(); shell.saveDialog.mockResolvedValueOnce('C:\\saved.txt');
    const previous = tabNames();
    await shell.edit.save(); await settle();
    expect(shell.alert).toHaveBeenCalledWith(expect.stringContaining('saved.txt'));
    expect(tabNames()).toEqual(previous);
    expect(textSave).not.toHaveBeenCalled();
    expect(recoveryDiscard).not.toHaveBeenCalled();
  });

  it('草稿在另存写入期间继续输入，保留原草稿和活动标签', async () => {
    vi.useFakeTimers(); await startShell(); await draft();
    const view = shell.edit;
    const previous = tabNames();
    shell.saveDialog.mockResolvedValueOnce('C:\\saved.txt');
    let finish!: (stat: { len: number; modifiedMs: number }) => void;
    vi.mocked(textSave).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    await view.save(); await settle();
    (view.opts.onDocChange as (doc: unknown) => void)({});
    finish({ len: 20, modifiedMs: 200 }); await settle();
    expect(tabNames()).toEqual(previous);
    expect(shell.edit).toBe(view);
    expect(recoveryDiscard).not.toHaveBeenCalled();
  });

  it('目标在写盘期间变脏，保留其缓冲并保留来源草稿', async () => {
    vi.useFakeTimers(); await startShell();
    shell.cli(['C:\\saved.txt']); await settle(); await draft();
    shell.saveDialog.mockResolvedValueOnce('C:\\saved.txt');
    let finish!: (stat: { len: number; modifiedMs: number }) => void;
    vi.mocked(textSave).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    await shell.edit.save(); await settle();
    shell.store.activate(0); await settle();
    const targetView = shell.edit;
    targetView.opts.onStatus({ dirty: true, line: 1, col: 1 });
    finish({ len: 20, modifiedMs: 200 }); await settle();
    expect(tabNames()).toHaveLength(2);
    expect(shell.edit).toBe(targetView);
    expect(targetView.destroyed).toBe(false);
    expect(recoveryDiscard).not.toHaveBeenCalled();
  });

  it('同路径关闭再打开后，旧视图保存回调不得修改新会话', async () => {
    vi.useFakeTimers(); await startShell();
    shell.cli(['C:\\saved.txt']); await settle();
    const old = shell.edit;
    shell.store.close(0); await settle();
    shell.cli(['C:\\saved.txt']); await settle();
    shell.edit.opts.onStatus({ dirty: true, line: 1, col: 1 });
    vi.mocked(recoveryDiscard).mockClear();
    old.opts.onSaved?.('C:\\saved.txt', { len: 999, modifiedMs: 999 }, true);
    old.opts.onStatus({ dirty: false, line: 1, col: 1 }); await settle();
    expect(document.querySelector('.tab .tab-dot')).not.toBeNull();
    expect(recoveryDiscard).not.toHaveBeenCalled();
    expect(document.querySelector('.tab')?.getAttribute('title')).not.toContain('999');
  });
});

describe('异常恢复条目', () => {
  it.each(['missing', 'error'])('快照在恢复时失效：%s，显示失败并保留快照', async kind => {
    vi.useFakeTimers();
    vi.mocked(recoveryList).mockResolvedValueOnce({ crashed: true, items: [{ key: 'draft://bad', ts: 1, bytes: 10, draft: true }] });
    if (kind === 'missing') vi.mocked(recoveryRead).mockResolvedValueOnce(null);
    else vi.mocked(recoveryRead).mockRejectedValueOnce(new Error('Cannot decrypt'));
    await startShell();
    clickText('.dlg-btn', t('rec.restore')); await settle();
    expect(shell.alert).toHaveBeenCalledWith(expect.stringContaining(kind === 'error' ? 'Cannot decrypt' : t('rec.missing')));
    expect(shell.flash).not.toHaveBeenCalledWith(t('rec.restored'));
    expect(vi.mocked(recoveryDiscard).mock.calls.flatMap(call => call[0])).not.toContain('draft://bad');
  });
  it('存量坏标志草稿快照（draft:false + draft:// key）按草稿恢复，不当文件打开', async () => {
    // 修前缺陷：视图切换通道曾以 draft:false 写 draft://N 快照；恢复分岔只认标志，
    // 把伪路径当真实文件 open_file（Windows ERROR_INVALID_NAME → E1001），
    // 再汇总「原文件无法打开，恢复快照仍保留」。修后分岔按 key 形态兜底。
    vi.useFakeTimers();
    vi.mocked(recoveryList).mockResolvedValueOnce({ crashed: true, items: [{ key: 'draft://1', ts: 1, bytes: 10, draft: false }] });
    vi.mocked(recoveryRead).mockResolvedValueOnce({ key: 'draft://1', content: 'legacy draft', mtime: 0, len: 0, draft: false, ts: 1 });
    await startShell();
    clickText('.dlg-btn', t('rec.restore')); await settle();
    expect(openFile).not.toHaveBeenCalledWith('draft://1');
    // 内容经 documents.drafts → 挂载时作 initialDoc 注入编辑面（newDraft 不直写 tab 字段）
    expect(shell.store.tabs.some((tab: { path: string }) => /^draft:\/\//.test(tab.path))).toBe(true);
    expect(shell.edit.opts.initialDoc).toBe('legacy draft');
    expect(recoveryDiscard).toHaveBeenCalledWith(['draft://1']); // 恢复即弃旧快照（F8）
    expect(shell.flash).toHaveBeenCalledWith(t('rec.restored'));
    expect(shell.alert).not.toHaveBeenCalled(); // 无 E1001、无 rec.failed
  });
  it('损坏条目展示原因；恢复正常条目时不读取或丢弃损坏条目', async () => {
    vi.useFakeTimers();
    vi.mocked(recoveryList).mockResolvedValueOnce({ crashed: true, items: [
      { key: 'bad', ts: 1, bytes: 30, draft: false, error: 'Cannot decrypt' },
      { key: 'draft://good', ts: 2, bytes: 20, draft: true },
    ] });
    vi.mocked(recoveryRead).mockResolvedValueOnce({ key: 'draft://good', content: 'recovered', mtime: 0, len: 0, draft: true, ts: 2 });
    await startShell();
    expect(document.body.textContent).toContain('Cannot decrypt');
    expect(document.querySelector<HTMLInputElement>('input[type=checkbox]:disabled')).not.toBeNull();
    clickText('.dlg-btn', t('rec.restore')); await settle();
    expect(recoveryRead).toHaveBeenCalledWith('draft://good');
    expect(recoveryRead).not.toHaveBeenCalledWith('bad');
    expect(vi.mocked(recoveryDiscard).mock.calls.flatMap(call => call[0])).not.toContain('bad');
  });
});

describe('US7 标签拖拽最终落点', () => {
  it.each([
    { source: 0, target: 2, before: true, expected: ['b', 'a', 'c', 'd'] },
    { source: 0, target: 2, before: false, expected: ['b', 'c', 'a', 'd'] },
    { source: 2, target: 0, before: true, expected: ['c', 'a', 'b', 'd'] },
    { source: 2, target: 0, before: false, expected: ['a', 'c', 'b', 'd'] },
    { source: 1, target: 3, before: false, expected: ['a', 'c', 'd', 'b'] },
  ])('source=$source target=$target before=$before', ({ source, target, before, expected }) => {
    const store = new TabStore();
    for (const path of ['a', 'b', 'c', 'd']) store.open({ path, route: 'text', language: null, scroll: 0 });
    store.move(source, tabDropIndex(source, target, before, store.tabs.length));
    expect(store.tabs.map(tab => tab.path)).toEqual(expected);
    expect(store.session().tabs.map(tab => tab.path)).toEqual(expected);
  });
});

// S02-7：标签键盘导航（Home / End / 左右键环移）——目标下标改写嵌套三元后的行为锁。
describe('标签键盘导航', () => {
  it('Home / End 直达首尾，左右键在标签间环移', async () => {
    vi.useFakeTimers();
    await startShell();
    shell.cli(['C:\\a.txt', 'C:\\b.txt', 'C:\\c.txt']);
    await settle();
    expect(shell.store.tabs).toHaveLength(3);
    expect(shell.store.activeIndex).toBe(2);
    const tabAt = (index: number) => document.querySelectorAll<HTMLElement>('.tab')[index]!;
    const press = async (index: number, key: string) => {
      tabAt(index).focus();
      tabAt(index).dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
      await settle();
    };
    await press(2, 'ArrowLeft');
    expect(shell.store.activeIndex).toBe(1);
    await press(1, 'Home');
    expect(shell.store.activeIndex).toBe(0);
    await press(0, 'ArrowLeft');
    expect(shell.store.activeIndex).toBe(2); // 首个再往左：环移到末尾
    await press(2, 'ArrowRight');
    expect(shell.store.activeIndex).toBe(0); // 末尾再往右：环移到开头
    await press(0, 'End');
    expect(shell.store.activeIndex).toBe(2);
    expect(document.activeElement).toBe(tabAt(2)); // 焦点跟随新活动标签
  });
});
