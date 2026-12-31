// @vitest-environment jsdom
// 本地历史快照的壳层接线：只有按原件版本复核、独立保护后才可一次提交选中的历史。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
// 先装载壳层夹具：它登记的 IPC 替身对随后加载的壳层模块生效
import { MODULE_LOAD_WAIT_MS, shell, startShell, settle } from './shell-behavior-harness';
import * as ipc from '../src/common/ipc';
import { backupListForFile, backupReadSnapshot, settingsLoad } from '../src/common/ipc';
import { t } from '../src/common/i18n';

const DOC = 'C:\\docs\\notes.txt';
const [r0, r1] = [
  { index: 1, backupPath: 'C:\\bak\\0123456789abcdef.notes.txt.1.bak', sizeBytes: 2048, modifiedMs: Date.UTC(2026, 0, 2, 3, 4, 5) },
  { index: 2, backupPath: 'C:\\bak\\0123456789abcdef.notes.txt.2.bak', sizeBytes: 1024, modifiedMs: Date.UTC(2026, 0, 1, 3, 4, 5) },
] as const;
const rows = [{ ...r0 }, { ...r1 }];
const format = { encoding: 'UTF-8', bom: '', lineEndings: 'none' };
const historyRef = { owner: DOC, versionId: 'one', createdAt: r0.modifiedMs, size: r0.sizeBytes, digest: 'digest-history', format };
const disk = { ...format, absent: false, resolvedParent: 'docs', parentId: 'folder', fileId: 'file', name: 'notes.txt',
  len: 10, modifiedMs: 100, contentDigest: 'digest-disk' };
const review = { reviewId: 'review-1', historyRef, disk, needsConsent: false, protectionDir: 'private-copies',
  retentionDays: 7, expiresAt: Date.UTC(2026, 0, 9) };
const result = { operationId: 'operation-1', targetId: 'target-1', copyIds: ['before', 'editing'],
  stat: { len: 9, modifiedMs: 200, version: { ...disk, len: 9, modifiedMs: 200, contentDigest: historyRef.digest } } };
const editing = { size: 9, digest: 'digest-edit', encoding: 'UTF-8' };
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
  initialDoc?: string;
  onReady?: () => void;
  onStatus?: (status: unknown) => void;
  onDocChange?: () => void;
  onSaved?: (path: string | null, stat: unknown, clean: boolean) => void;
}

/** 带整篇替换与保存的源码编辑面替身：记录被写回的文本与保存次数。 */
class SourceEditView {
  filePath: string | null; opts: DoubleOpts; destroyed = false;
  applied: string[] = []; saves = 0;
  text = 'original B';
  view = { scrollDOM: { scrollTop: 0 }, state: { doc: { length: 0 } }, requestMeasure() {} };
  constructor(_host: unknown, opts: DoubleOpts) {
    this.filePath = opts.path ?? null; this.opts = opts;
    this.text = opts.initialDoc ?? this.text;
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
  savedTexts: string[] = [];
  async save() {
    this.saves++;
    this.savedTexts.push(this.text);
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
  vi.mocked(backupReadSnapshot).mockResolvedValue({ content: 'history A', historyRef });
  vi.mocked(ipc.textTargetVersion).mockResolvedValue(disk);
  vi.mocked(ipc.fileStat).mockResolvedValue({ len: 10, modifiedMs: 100, isDir: false });
  vi.mocked(ipc.textReadAll).mockResolvedValue('original B');
  vi.mocked(ipc.historyPrepare).mockImplementation(async (_target, _version, _ref, revision) =>
    ({ ...review, edited: revision.dirty ? editing : undefined }));
  vi.mocked(ipc.historyApply).mockImplementation(async (_id, _revision, decision) => {
    if (decision === 'cancel') return null;
    vi.mocked(ipc.fileStat).mockResolvedValue({ len: 9, modifiedMs: 200, isDir: false });
    vi.mocked(ipc.textReadAll).mockResolvedValue('history A');
    return result;
  });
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

  async function show(dirty = false) {
    vi.mocked(backupListForFile).mockResolvedValue(rows);
    if (dirty) {
      editOf().text = 'editing C';
      editOf().opts.onDocChange?.();
      editOf().opts.onStatus?.({ dirty: true, line: 1, col: 1 });
    }
    shell.runAction('tools.snapshotHistory');
    await vi.waitFor(() => expect(rowEls()).toHaveLength(2), { timeout: MODULE_LOAD_WAIT_MS });
    return editOf();
  }

  it('确认框绑定所选历史 A 和磁盘 B，确认前不写，成功后以磁盘 A 重载并转净', async () => {
    const original = await show();
    let answer!: (value: boolean) => void;
    shell.confirm.mockImplementationOnce(() => new Promise<boolean>(resolve => { answer = resolve; }));
    restoreButton().click();
    await flush();
    expect(shell.confirm).toHaveBeenCalledOnce();
    expect(confirmText(0)).toContain('历史快照 #1');
    expect(confirmText(0)).toContain('history A');
    expect(confirmText(0)).toContain(DOC);
    expect(backupReadSnapshot).toHaveBeenCalledWith(DOC, r0.backupPath, true);
    expect(ipc.historyPrepare).toHaveBeenCalledWith(DOC, disk, historyRef,
      expect.objectContaining({ path: DOC, payload: 'original B', dirty: false }));
    expect(ipc.historyApply).not.toHaveBeenCalled();
    expect(original.saves).toBe(0);
    answer(true);
    await flush();
    expect(ipc.historyApply).toHaveBeenCalledExactlyOnceWith(review.reviewId, expect.objectContaining({ payload: 'original B' }), 'confirm');
    expect(original.saves).toBe(0);
    expect(original.applied).toEqual([]);
    expect(editOf().getContent()).toBe('history A');
    expect(shell.dirtyPaths.get(DOC)).not.toBe(true);
    expect(document.querySelector('.snap-body')).toBeNull();
  });

  it('预览后即使 .bak 轮换也沿用 A 的绑定，B/C 分别保护，绝不先把 C 写回原件', async () => {
    const original = await show(true);
    rowEls()[0].querySelector<HTMLButtonElement>('.snap-preview-btn')?.click();
    await flush();
    expect(document.querySelector('.snap-preview')?.textContent).toBe('history A');
    vi.mocked(backupReadSnapshot).mockResolvedValue({ content: 'another version', historyRef: { ...historyRef, digest: 'different' } });
    document.querySelector<HTMLButtonElement>('.snap-back-btn')?.click();
    shell.confirm.mockResolvedValue(true);
    restoreButton().click();
    await flush();
    expect(ipc.historyPrepare).toHaveBeenCalledWith(DOC, disk, historyRef, expect.objectContaining({ payload: 'editing C', dirty: true }));
    expect(ipc.historyApply).toHaveBeenCalledExactlyOnceWith(review.reviewId,
      expect.objectContaining({ path: DOC, source: 'source', payload: 'editing C', dirty: true }), 'confirm');
    expect(original.savedTexts).toEqual([]);
    expect(ipc.textSave).not.toHaveBeenCalled();
    expect(editOf().getContent()).toBe('history A');
    expect(document.querySelector('.snap-body')).toBeNull();
  });

  it.each(['PROTECTION_FAILED', 'EXTERNAL_CHANGED', 'BACKUP_NOT_OWNED', 'PROTECTION_SETTINGS_CHANGED'])(
    '历史预检或提交失败（%s）保留 B 与未保存的 C，提示并允许继续预览', async error => {
      const original = await show(true);
      if (error === 'BACKUP_NOT_OWNED') vi.mocked(ipc.historyPrepare).mockRejectedValueOnce(new Error(error));
      else vi.mocked(ipc.historyApply).mockRejectedValueOnce(new Error(error));
      shell.confirm.mockResolvedValue(true);
      restoreButton().click();
      await flush();
      if (error === 'BACKUP_NOT_OWNED') expect(ipc.historyApply).not.toHaveBeenCalled();
      expect(original.applied).toEqual([]);
      expect(original.savedTexts).toEqual([]);
      expect(ipc.textSave).not.toHaveBeenCalled();
      expect(editOf().getContent()).toBe('editing C');
      expect(shell.dirtyPaths.get(DOC)).toBe(true);
      expect(document.querySelector('.snap-body')).not.toBeNull();
      expect(shell.flash).toHaveBeenCalled();
    });

  it.each([{ backupEnabled: false, backupKeep: 3 }, { backupEnabled: true, backupKeep: 0 }])(
    '普通备份关闭或零份（%o）展示用途、目标、位置与期限，拒绝不写，另一次单独同意', async prefs => {
      shell.setSettings({ ...shell.getSettings(), ...prefs });
      const original = await show(true);
      vi.mocked(ipc.historyPrepare).mockResolvedValue({ ...review, needsConsent: true, edited: editing });
      shell.confirm.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
      restoreButton().click();
      await flush();
      expect(confirmText(0)).toContain(review.protectionDir);
      expect(confirmText(0)).toContain(DOC);
      expect(confirmText(0)).toContain('7');
      expect(confirmText(0)).toContain(t('snap.allowOnce'));
      expect(ipc.historyApply).toHaveBeenCalledExactlyOnceWith(review.reviewId, expect.anything(), 'cancel');
      expect(original.saves).toBe(0);
      expect(original.getContent()).toBe('editing C');
      expect(document.querySelector('.snap-body')).not.toBeNull();
      restoreButton().click();
      await flush();
      expect(ipc.historyPrepare).toHaveBeenCalledTimes(2);
      expect(shell.confirm).toHaveBeenCalledTimes(2);
      expect(ipc.historyApply).toHaveBeenLastCalledWith(review.reviewId, expect.anything(), 'allowOnce');
      expect(original.savedTexts).toEqual([]);
      expect(shell.getSettings()).toMatchObject(prefs);
    });

  it('确认期间发生新修改，旧授权失效且保留新编辑', async () => {
    const original = await show(true);
    shell.confirm.mockImplementationOnce(async () => {
      original.text = 'later edit D';
      original.opts.onDocChange?.();
      return true;
    });
    restoreButton().click();
    await flush();
    expect(ipc.historyApply).toHaveBeenCalledExactlyOnceWith(review.reviewId, expect.anything(), 'cancel');
    expect(original.applied).toEqual([]);
    expect(original.saves).toBe(0);
    expect(original.getContent()).toBe('later edit D');
    expect(shell.dirtyPaths.get(DOC)).toBe(true);
  });

  it('提交回执迟到时，保留新编辑且不把新内容转净', async () => {
    const original = await show(true);
    let finish!: () => void;
    vi.mocked(ipc.historyApply).mockImplementationOnce(async () => {
      await new Promise<void>(resolve => { finish = resolve; });
      return result;
    });
    shell.confirm.mockResolvedValue(true);
    restoreButton().click();
    await flush();
    expect(ipc.historyApply).toHaveBeenCalledOnce();
    original.text = 'later edit D';
    original.opts.onDocChange?.();
    finish();
    await flush();
    expect(editOf().getContent()).toBe('later edit D');
    expect(shell.dirtyPaths.get(DOC)).toBe(true);
    expect(original.saves).toBe(0);
    expect(shell.flash).toHaveBeenCalledWith(expect.stringContaining(t('operation.staleWrite')));
  });

  it('提交后回读失败提示待核对，不把 C 标成已保存，也不继续重试恢复', async () => {
    await show(true);
    // 慢 runner（CI macOS 连续两轮）上编辑面可能在面板打开后才完成挂载并替换实例，show() 里落的编辑态留在旧实例上：
    // 以点击时的当前编辑面为准重新落编辑态，断言也只看这个实例
    const original = editOf();
    original.text = 'editing C';
    original.opts.onDocChange?.();
    original.opts.onStatus?.({ dirty: true, line: 1, col: 1 });
    vi.mocked(ipc.historyApply).mockRejectedValueOnce(new Error('PROTECTION_REVIEW_REQUIRED'));
    shell.confirm.mockResolvedValue(true);
    restoreButton().click();
    await flush();
    expect(shell.flash).toHaveBeenCalledWith(expect.stringContaining(t('backend.protectionReviewRequired')));
    expect(ipc.historyApply).toHaveBeenCalledOnce();
    expect(editOf()).toBe(original);
    expect(original.getContent()).toBe('editing C');
    expect(shell.dirtyPaths.get(DOC)).toBe(true);
    expect(original.saves).toBe(0);
    expect(document.querySelector('.snap-restore-btn:not(:disabled)')).toBeNull();
  });

  it('没有当前文件也可从全局入口读取本人保护副本', async () => {
    shell.store.close(shell.store.tabs.findIndex(tab => tab.path === DOC));
    await settle();
    vi.mocked(ipc.protectionList).mockResolvedValue({ items: [], errors: [], protectionDir: 'private-copies', needsReview: false, hasWarnings: false });
    expect(shell.actions.isEnabled('tools.protectionCopies')).toBe(true);
    shell.runAction('tools.protectionCopies');
    await vi.waitFor(() => expect(document.querySelector('.protect-body')).not.toBeNull(), { timeout: MODULE_LOAD_WAIT_MS });
    expect(ipc.protectionList).toHaveBeenCalledWith(expect.not.objectContaining({ target: DOC }));
  });
});
