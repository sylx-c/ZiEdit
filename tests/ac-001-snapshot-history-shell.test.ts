// @vitest-environment jsdom
// 本地历史快照的壳层接线：动作登记与可用性、面板打开后按当前文件列举快照、恢复写回源码编辑面并保存。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
// 先装载壳层夹具：它登记的 IPC 替身对随后加载的壳层模块生效
import { MODULE_LOAD_WAIT_MS, shell, startShell, settle } from './shell-behavior-harness';
import { backupListForFile, backupReadSnapshot, settingsLoad } from '../src/common/ipc';

const DOC = 'C:\\docs\\notes.txt';
const [r0, r1] = [
  { index: 1, backupPath: 'C:\\bak\\0123456789abcdef.notes.txt.1.bak', sizeBytes: 2048, modifiedMs: Date.UTC(2026, 0, 2, 3, 4, 5) },
  { index: 2, backupPath: 'C:\\bak\\0123456789abcdef.notes.txt.2.bak', sizeBytes: 1024, modifiedMs: Date.UTC(2026, 0, 1, 3, 4, 5) },
] as const;
const rows = [{ ...r0 }, { ...r1 }];
const rowEls = (): HTMLElement[] => [...document.querySelectorAll<HTMLElement>('.snap-row')];
const restoreButton = (): HTMLButtonElement => {
  const row = rowEls()[0];
  const button = row?.querySelector<HTMLButtonElement>('.snap-restore-btn');
  if (!button) throw new Error('missing restore button');
  return button;
};
const flush = async (): Promise<void> => {
  await settle();
  for (let i = 0; i < 12; i++) await Promise.resolve();
};

interface DoubleOpts {
  path?: string;
  onReady?: () => void;
  onStatus?: (status: unknown) => void;
  onDocChange?: () => void;
  onSaved?: (path: string | null, stat: unknown, clean: boolean) => void;
}

/** 带整篇替换与保存的源码编辑面替身：记录被写回的文本与保存次数。 */
class SourceEditView {
  filePath: string | null; opts: DoubleOpts; destroyed = false;
  applied: string[] = []; saves = 0;
  text = 'current text';
  view = { scrollDOM: { scrollTop: 0 }, state: { doc: { length: 0 } }, requestMeasure() {} };
  constructor(_host: unknown, opts: DoubleOpts) {
    this.filePath = opts.path ?? null; this.opts = opts;
    queueMicrotask(() => { opts.onReady?.(); opts.onStatus?.({ dirty: false, line: 1, col: 1 }); });
  }
  contentRevision() { return 0; }
  contentSizeHint() { return 7; }
  destroy() { this.destroyed = true; }
  focus() {} setFontSize() {} setWrap() {} setLanguage() {} goToLine() {}
  openFindBar() {} openReplace() {} captureScrollAnchor() { return undefined; } restoreScrollAnchor() {}
  hasMultiSelection() { return false; } isColumnModeOn() { return false; } hasColumnRect() { return false; }
  railAdapter() { return this.destroyed ? null : { scrollTop: () => 0, scrollHeight: () => 100, clientHeight: () => 50, scrollTo() {}, totalLines: () => 1, lineText: () => '' }; }
  getContent() { return this.text; }
  snapshotContent = async () => this.getContent();
  setReadOnly = vi.fn();
  applyFormatted(text: string): boolean {
    if (this.text === text) return false;
    this.text = text;
    this.applied.push(text);
    this.opts.onDocChange?.();
    return true;
  }
  /** 置 true 时保存后仍保持脏态，模拟保存失败（真实 EditView 保存失败只提示、不抛异常）。 */
  failSave = false;
  savedTexts: string[] = [];
  async save() {
    this.saves++;
    this.savedTexts.push(this.text);
    if (this.failSave) return;
    // 与真实编辑面同序：保存干净后先经状态上报转净，再通知壳层保存收口
    this.opts.onStatus?.({ dirty: false, line: 1, col: 1 });
    this.opts.onSaved?.(this.filePath, { len: this.text.length, modifiedMs: 1 }, true);
  }
}
const editOf = (): SourceEditView => shell.edit as unknown as SourceEditView;
const confirmText = (call: number): string => String(shell.confirm.mock.calls[call]?.[0]);

beforeEach(async () => {
  shell.EditViewImpl = SourceEditView as never;
  vi.mocked(settingsLoad).mockResolvedValue({});
  vi.mocked(backupListForFile).mockResolvedValue([]);
  vi.mocked(backupReadSnapshot).mockResolvedValue('snapshot body');
  await startShell();
  shell.cli([DOC]);
  await settle();
});
afterEach(() => {
  for (const mask of [...document.querySelectorAll<HTMLElement>('.ov-mask')]) mask.remove();
  shell.EditViewImpl = null;
  shell.confirm.mockReset();
});

describe('本地历史快照：壳层接线', () => {
  it('动作已登记；打开真实文件后可用，面板按当前文件列举快照', async () => {
    expect(shell.actions.get('tools.snapshotHistory')).toBeTruthy();
    expect(shell.actions.isEnabled('tools.snapshotHistory')).toBe(true);
    vi.mocked(backupListForFile).mockResolvedValue(rows);
    shell.runAction('tools.snapshotHistory');
    await vi.waitFor(() => expect(rowEls()).toHaveLength(2), { timeout: MODULE_LOAD_WAIT_MS });
    expect(backupListForFile).toHaveBeenCalledWith(DOC);
  });

  it('草稿没有磁盘历史：动作不可用，也不打开面板', async () => {
    shell.store.open({ path: 'draft://草稿', route: 'text', language: 'Markdown', scroll: 0 });
    await settle();
    expect(shell.actions.isEnabled('tools.snapshotHistory')).toBe(false);
    shell.runAction('tools.snapshotHistory');
    await flush();
    expect(document.querySelector('.snap-body')).toBeNull();
    expect(backupListForFile).not.toHaveBeenCalled();
  });

  it('恢复：二次确认后把快照文本整篇写回源码编辑面并保存，文档转净', async () => {
    vi.mocked(backupListForFile).mockResolvedValue(rows);
    shell.runAction('tools.snapshotHistory');
    await vi.waitFor(() => expect(rowEls()).toHaveLength(2), { timeout: MODULE_LOAD_WAIT_MS });
    // 夹具把确认框换成 shell.confirm；没有答复时停在确认这一步，不读快照
    restoreButton().click();
    await settle();
    expect(shell.confirm).toHaveBeenCalledOnce();
    expect(confirmText(0)).toContain('历史快照 #1');
    expect(backupReadSnapshot).not.toHaveBeenCalled();
    vi.mocked(shell.confirm).mockResolvedValue(true);
    restoreButton().click();
    await settle();
    expect(shell.confirm).toHaveBeenCalledTimes(2);
    expect(backupReadSnapshot).toHaveBeenCalledWith(DOC, r0.backupPath);
    expect(editOf().applied).toEqual(['snapshot body']);
    expect(editOf().saves).toBe(1);
    expect(editOf().getContent()).toBe('snapshot body');
    // 写回并保存成功（文档转净）后 restore 才回报成功，面板随之关闭
    expect(document.querySelector('.snap-body')).toBeNull();
  });

  it('恢复：文档有未保存修改时先保存当前内容，再把快照写回并保存——未保存的修改因此留在历史里', async () => {
    vi.mocked(backupListForFile).mockResolvedValue(rows);
    shell.runAction('tools.snapshotHistory');
    await vi.waitFor(() => expect(rowEls()).toHaveLength(2), { timeout: MODULE_LOAD_WAIT_MS });
    editOf().text = 'unsaved edits';
    editOf().opts.onStatus?.({ dirty: true, line: 1, col: 1 }); // 标脏（真实编辑面经状态上报置脏）
    vi.mocked(shell.confirm).mockResolvedValue(true);
    restoreButton().click();
    await settle();
    expect(backupReadSnapshot).toHaveBeenCalledWith(DOC, r0.backupPath);
    // 第一次保存落的是未保存的修改，第二次才是快照正文；顺序不能反
    expect(editOf().savedTexts).toEqual(['unsaved edits', 'snapshot body']);
    expect(editOf().getContent()).toBe('snapshot body');
    expect(document.querySelector('.snap-body')).toBeNull();
  });

  it('恢复：先保存当前内容失败时停手，不写回快照（否则未保存的修改会丢）', async () => {
    vi.mocked(backupListForFile).mockResolvedValue(rows);
    shell.runAction('tools.snapshotHistory');
    await vi.waitFor(() => expect(rowEls()).toHaveLength(2), { timeout: MODULE_LOAD_WAIT_MS });
    editOf().text = 'unsaved edits';
    editOf().opts.onStatus?.({ dirty: true, line: 1, col: 1 });
    editOf().failSave = true; // 保存后仍脏
    vi.mocked(shell.confirm).mockResolvedValue(true);
    restoreButton().click();
    await settle();
    expect(editOf().applied).toEqual([]);
    expect(editOf().savedTexts).toEqual(['unsaved edits']);
    expect(editOf().getContent()).toBe('unsaved edits');
    // 面板留着，如实告知未能恢复
    expect(document.querySelector('.snap-body')).not.toBeNull();
  });

  it('恢复取消：不读快照、编辑面与保存都不被触碰', async () => {
    vi.mocked(backupListForFile).mockResolvedValue(rows);
    shell.runAction('tools.snapshotHistory');
    await vi.waitFor(() => expect(rowEls()).toHaveLength(2), { timeout: MODULE_LOAD_WAIT_MS });
    vi.mocked(shell.confirm).mockResolvedValue(false);
    restoreButton().click();
    await flush();
    await settle();
    expect(shell.confirm).toHaveBeenCalledOnce();
    expect(backupReadSnapshot).not.toHaveBeenCalled();
    expect(editOf().applied).toEqual([]);
    expect(editOf().saves).toBe(0);
  });
});
