// @vitest-environment jsdom
// 本地历史快照面板（纯界面 + 注入的数据与动作）：列表呈现、只读预览、对比口径、二次确认恢复与失败路径。
// 后端的列举 / 读取 / 路径约束由 Rust 单测覆盖（backup_list_for_file、backup_read_snapshot）。
import { afterEach, describe, expect, it, vi } from 'vitest';
import { dict, setLang, t, tf } from '../src/common/i18n';
import type { BackupSnapshotInfo, HistoryRef } from '../src/common/ipc';
import { openSnapshotHistory, type SnapshotHistoryDeps } from '../src/shell/snapshot-history';
import { bindStatusHint } from '../src/shell/dialogs';
import type { OverlayMask } from '../src/shell/chrome';

const PATH = 'C:\\docs\\notes.md';
const [r0, r1] = [
  { index: 1, backupPath: 'C:\\bak\\0123456789abcdef.notes.md.1.bak', sizeBytes: 2048, modifiedMs: Date.UTC(2026, 0, 2, 3, 4, 5) },
  { index: 2, backupPath: 'C:\\bak\\0123456789abcdef.notes.md.2.bak', sizeBytes: 1024, modifiedMs: Date.UTC(2026, 0, 1, 3, 4, 5) },
] as [BackupSnapshotInfo, BackupSnapshotInfo];
const rows = [r0, r1];
const format = { encoding: 'UTF-8', bom: '', lineEndings: 'none' };
const ref = (row: BackupSnapshotInfo): HistoryRef => ({
  owner: PATH, versionId: String(row.index), createdAt: row.modifiedMs, size: row.sizeBytes, digest: 'digest-history', format,
});
const disk = { ...format, absent: false, resolvedParent: 'docs', parentId: 'folder', fileId: 'file',
  name: 'notes.md', len: 10, modifiedMs: 100, contentDigest: 'digest-disk' };
const submit = vi.fn(async (_decision: string) => 'restored' as const);
const prepare = async (historyRef: HistoryRef) => ({
  reviewId: 'review', historyRef, disk, needsConsent: false, protectionDir: 'copies',
  retentionDays: 7, expiresAt: Date.UTC(2026, 0, 9), submit,
});

/** 断言用的「必须存在」取值：缺失时抛出带说明的错误，而不是静默把 undefined 传下去 */
function must<T>(value: T | null | undefined, what: string): T {
  if (value === null || value === undefined) throw new Error(`missing ${what}`);
  return value;
}

function fixture(over: Partial<SnapshotHistoryDeps> = {}): SnapshotHistoryDeps {
  return {
    path: PATH,
    list: vi.fn(async () => rows),
    read: vi.fn(async (backupPath: string) => ({
      content: `body of ${backupPath}`, historyRef: ref(must(rows.find(row => row.backupPath === backupPath), 'row')),
    })),
    isDirty: vi.fn(() => false),
    memoryText: vi.fn(() => 'unsaved text'),
    compareFiles: vi.fn(),
    compareMemory: vi.fn(),
    canRestore: vi.fn(() => true),
    prepare: vi.fn(prepare),
    ...over,
  };
}
const masks = (): HTMLElement[] => [...document.querySelectorAll<HTMLElement>('.ov-mask')];
/** 打开过的面板句柄：关闭走 close()，与真实关闭路径同一套模态栈维护 */
const opened: OverlayMask[] = [];
const open = (deps: SnapshotHistoryDeps): void => { opened.push(openSnapshotHistory(deps)); };
const closePanels = (): void => { for (const mask of opened.splice(0).reverse()) mask.close(); };
const hint = document.createElement('div');
document.body.append(hint);
bindStatusHint(hint);
const hintText = (): string => hint.textContent ?? '';
const panel = (): HTMLElement => must(document.querySelector<HTMLElement>('.snap-body'), 'panel');
const rowEls = (): HTMLElement[] => [...document.querySelectorAll<HTMLElement>('.snap-row')];
const rowAt = (index: number): HTMLElement => must(rowEls()[index], `row ${index}`);
const buttonOf = (row: HTMLElement, cls: string): HTMLButtonElement => must(row.querySelector<HTMLButtonElement>(`.${cls}`), cls);
const confirmMask = (): HTMLElement => must(masks().at(-1), 'confirm mask');
const textOf = (selector: string): string => document.querySelector(selector)?.textContent ?? '';
const click = async (el: HTMLElement, times = 6): Promise<void> => {
  el.click();
  for (let i = 0; i < times; i++) await Promise.resolve();
};

afterEach(() => {
  submit.mockClear();
  closePanels();
  for (const mask of masks()) mask.remove(); // 确认框等未走句柄关闭的残留
  hint.textContent = '';
  setLang('zh-CN');
});

describe('本地历史快照面板', () => {
  it('按后端给出的顺序逐条列出快照（序号 · 本地时间 · 体积），每条带预览 / 对比 / 恢复', async () => {
    const deps = fixture();
    open(deps);
    await click(panel());
    expect(deps.list).toHaveBeenCalledOnce();
    expect(rowEls()).toHaveLength(2);
    expect(must(rowAt(0).querySelector('.snap-meta'), 'meta').textContent).toBe(`历史快照 #1 · ${new Date(r0.modifiedMs).toLocaleString()} · 2.0 KB`);
    for (const row of rowEls()) {
      expect(buttonOf(row, 'snap-preview-btn').textContent).toBe(t('snap.preview'));
      expect(buttonOf(row, 'snap-compare-btn').textContent).toBe(t('snap.compare'));
      expect(buttonOf(row, 'snap-restore-btn').textContent).toBe(t('snap.restore'));
      expect(buttonOf(row, 'snap-restore-btn').disabled).toBe(false);
    }
    expect(textOf('.ov-box h4')).toBe(t('snap.title'));
  });

  it('没有快照时显示空态；列举失败时把原因写在面板里，不弹第二层窗', async () => {
    open(fixture({ list: vi.fn(async () => []) }));
    await click(panel());
    expect(rowEls()).toHaveLength(0);
    expect(textOf('.snap-status')).toBe(t('snap.empty'));
    closePanels();

    open(fixture({ list: vi.fn(async () => { throw new Error('disk unreadable'); }) }));
    await click(panel());
    expect(textOf('.snap-status')).toBe(tf('snap.loadFailed', 'disk unreadable'));
    expect(masks()).toHaveLength(1);
  });

  it('预览：按需读取快照文本、只读呈现，返回后列表原样回来；读取失败时停在列表并说明原因', async () => {
    const deps = fixture();
    open(deps);
    await click(panel());
    expect(deps.read).not.toHaveBeenCalled(); // 预览前不读任何快照内容
    await click(buttonOf(rowAt(0), 'snap-preview-btn'));
    expect(deps.read).toHaveBeenCalledWith(r0.backupPath);
    expect(textOf('.snap-preview')).toBe(`body of ${r0.backupPath}`);
    expect(textOf('.snap-body .dialog-note')).toBe(tf('snap.previewTitle', 1, new Date(r0.modifiedMs).toLocaleString()));
    expect(document.querySelectorAll('.snap-preview')).toHaveLength(1);
    await click(buttonOf(panel(), 'snap-back-btn'));
    expect(rowEls()).toHaveLength(2);

    closePanels();
    open(fixture({ read: vi.fn(async () => { throw new Error('TOO_LARGE'); }) }));
    await click(panel());
    await click(buttonOf(rowAt(0), 'snap-preview-btn'));
    expect(textOf('.snap-status')).toBe(tf('snap.readFailed', 'TOO_LARGE'));
    expect(rowEls()).toHaveLength(2);
  });

  it('对比：文档干净时比磁盘上的快照与当前文件；有未保存修改时冻结内存文本与快照比，并带上快照名；面板让路', async () => {
    const clean = fixture();
    open(clean);
    await click(panel());
    await click(buttonOf(rowAt(0), 'snap-compare-btn'));
    expect(clean.compareFiles).toHaveBeenCalledWith(r0.backupPath, PATH);
    expect(clean.compareMemory).not.toHaveBeenCalled();
    expect(masks()).toHaveLength(0);

    const dirty = fixture({ isDirty: () => true });
    open(dirty);
    await click(panel());
    await click(buttonOf(rowAt(1), 'snap-compare-btn'));
    expect(dirty.memoryText).toHaveBeenCalledWith();
    expect(dirty.compareMemory).toHaveBeenCalledWith('unsaved text', r1.backupPath, tf('snap.snapshotLabel', 2));
    expect(dirty.compareFiles).not.toHaveBeenCalled();
    expect(masks()).toHaveLength(0);

    // 未保存的内容暂时不可用时，不能改比磁盘文件冒充当前编辑。
    const noText = fixture({ isDirty: () => true, memoryText: () => undefined });
    open(noText);
    await click(panel());
    await click(buttonOf(rowAt(0), 'snap-compare-btn'));
    expect(noText.compareFiles).not.toHaveBeenCalled();
    expect(noText.compareMemory).not.toHaveBeenCalled();
    expect(masks()).toHaveLength(1);
  });

  it('恢复：只读预检 → 确认 → 提交 → 关闭面板并提示已恢复的版本', async () => {
    const deps = fixture();
    open(deps);
    await click(panel());
    await click(buttonOf(rowAt(0), 'snap-restore-btn'));
    expect(masks()).toHaveLength(2); // 确认框叠在面板上
    expect(confirmMask().textContent).toContain(tf('snap.confirmRestore', 1, new Date(r0.modifiedMs).toLocaleString()));
    expect(deps.prepare).toHaveBeenCalledWith(ref(r0));
    expect(submit).not.toHaveBeenCalled();
    await click(must(confirmMask().querySelector<HTMLButtonElement>('.dlg-btn.primary'), 'ok'));
    expect(deps.read).toHaveBeenCalledWith(r0.backupPath);
    expect(submit).toHaveBeenCalledExactlyOnceWith('confirm');
    expect(masks()).toHaveLength(0);
    expect(hintText()).toBe(tf('snap.restored', 1));
  });

  it('恢复取消：只释放预检，不写回，面板留在原地；提交失败时提示原因且面板不关闭', async () => {
    const deps = fixture();
    open(deps);
    await click(panel());
    await click(buttonOf(rowAt(1), 'snap-restore-btn'));
    const cancel = must([...confirmMask().querySelectorAll<HTMLButtonElement>('.dlg-btn')].find(b => b.textContent === t('common.cancel')), 'cancel');
    await click(cancel);
    expect(masks()).toHaveLength(1);
    expect(deps.read).toHaveBeenCalledWith(r1.backupPath);
    expect(submit).toHaveBeenCalledExactlyOnceWith('cancel');

    const blocked = vi.fn(async () => 'blocked' as const);
    const failing = fixture({ prepare: async historyRef => ({ ...await prepare(historyRef), submit: blocked }) });
    closePanels();
    open(failing);
    await click(panel());
    await click(buttonOf(rowAt(0), 'snap-restore-btn'));
    await click(must(confirmMask().querySelector<HTMLButtonElement>('.dlg-btn.primary'), 'ok'));
    expect(failing.read).toHaveBeenCalledWith(r0.backupPath);
    expect(blocked).toHaveBeenCalledExactlyOnceWith('confirm');
    expect(masks()).toHaveLength(1);
    expect(hintText()).toBe(t('snap.restoreBlocked'));
  });

  it('读取快照失败或写回过程抛错：提示里带原因，面板不关闭', async () => {
    const unreadable = fixture({ read: vi.fn(async () => { throw new Error('TOO_LARGE'); }) });
    open(unreadable);
    await click(panel());
    await click(buttonOf(rowAt(0), 'snap-restore-btn'));
    expect(unreadable.prepare).not.toHaveBeenCalled();
    expect(submit).not.toHaveBeenCalled();
    expect(hintText()).toBe(tf('snap.readFailed', 'TOO_LARGE'));
    expect(masks()).toHaveLength(1);

    const throwing = fixture({ prepare: async historyRef => ({ ...await prepare(historyRef), submit: async () => { throw new Error('EACCES'); } }) });
    closePanels();
    open(throwing);
    await click(panel());
    await click(buttonOf(rowAt(0), 'snap-restore-btn'));
    await click(must(confirmMask().querySelector<HTMLButtonElement>('.dlg-btn.primary'), 'ok'));
    expect(hintText()).toBe(tf('snap.restoreFailed', 'EACCES'));
    expect(masks()).toHaveLength(1);
  });

  it('当前形态不能写回时恢复钮禁灰并说明原因；预览与对比照常可用', async () => {
    open(fixture({ canRestore: () => false }));
    await click(panel());
    for (const row of rowEls()) {
      expect(buttonOf(row, 'snap-restore-btn').disabled).toBe(true);
      expect(buttonOf(row, 'snap-restore-btn').title).toBe(t('snap.restoreUnavailable'));
      expect(buttonOf(row, 'snap-preview-btn').disabled).toBe(false);
      expect(buttonOf(row, 'snap-compare-btn').disabled).toBe(false);
    }
  });

  it('未开启保存前备份且无快照时提示并给出直达设置按钮', async () => {
    const openBackupSettings = vi.fn();
    open(fixture({ list: vi.fn(async () => []), backupDisabled: () => true, openBackupSettings }));
    await click(panel());
    expect(textOf('.snap-status')).toBe(t('snap.backupDisabled'));
    const btn = panel().querySelector<HTMLButtonElement>('.snap-open-backup-btn');
    expect(btn?.textContent).toBe(t('snap.openBackupSettings'));
    btn?.click();
    expect(openBackupSettings).toHaveBeenCalledOnce();
    expect(masks()).toHaveLength(0);
  });

  it.each(['zh-CN', 'en-US'] as const)('面板文案随语言切换齐全（%s）', lang => {
    setLang(lang);
    for (const key of ['snap.title', 'snap.hint', 'snap.empty', 'snap.backupDisabled', 'snap.openBackupSettings', 'snap.loadFailed', 'snap.snapshotLabel', 'snap.preview', 'snap.compare', 'snap.restore', 'snap.back', 'snap.previewTitle', 'snap.readFailed', 'snap.confirmRestore', 'snap.restored', 'snap.restoreBlocked', 'snap.restoreFailed', 'snap.restoreUnavailable', 'snap.currentEdit', 'act.snapshotHistory']) {
      expect(dict(lang)[key], `${lang} ${key}`).toBeTruthy();
      expect(t(key)).not.toBe(key);
    }
  });
});
