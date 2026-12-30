// @vitest-environment jsdom
import { required } from './required';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { setLang, t, tf } from '../src/common/i18n';
import { DEFAULT_SETTINGS, type Settings } from '../src/common/ipc';
import { openSettingsDialog } from '../src/shell/settings';
import { createAppDialogs, type AppDialogsCtx } from '../src/shell/app-dialogs';
import { createFileOps, type FileOpsCtx } from '../src/shell/file-ops';
import { DocumentSessionStore } from '../src/shell/document-session';
import { openProtectionCopies } from '../src/shell/snapshot-history';
import type { OverlayMask } from '../src/shell/chrome';

const ipcMocks = vi.hoisted(() => ({
  saveDialog: vi.fn(),
  protectionList: vi.fn(), protectionRead: vi.fn(), protectionExport: vi.fn(),
  protectionCleanup: vi.fn(), changeResolve: vi.fn(), textTargetVersion: vi.fn(),
  recoveryClearAll: vi.fn(),
  recoveryStats: vi.fn(),
  backupStats: vi.fn(),
  backupClearAll: vi.fn(),
  backupEnsureDir: vi.fn(),
  revealInDir: vi.fn(),
  validateUserDir: vi.fn(),
  logStats: vi.fn(),
}));
vi.mock('@tauri-apps/plugin-dialog', () => ({ save: ipcMocks.saveDialog }));
vi.mock('../src/common/ipc', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/common/ipc')>();
  return { ...actual, ...ipcMocks };
});

const masks: OverlayMask[] = [];
afterEach(() => {
  vi.useRealTimers();
  ipcMocks.textTargetVersion.mockReset();
  ipcMocks.protectionList.mockReset();
  ipcMocks.protectionRead.mockReset();
  for (const mask of masks.splice(0).reverse()) mask.close();
  document.body.replaceChildren();
  setLang('zh-CN');
  delete (window as Window & { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__;
  vi.clearAllMocks();
});
async function flush(): Promise<void> { for (let i = 0; i < 16; i++) await Promise.resolve(); }
function enableNative(): void {
  (window as Window & { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__ = {};
}

function openSettings(initial: Settings = {}) {
  let current: Settings = { ...DEFAULT_SETTINGS, ...initial };
  const save = vi.fn((next: Settings) => { current = next; });
  const browseSnapshot = vi.fn<(path?: string) => Promise<string | null>>().mockResolvedValue(null);
  const mask = openSettingsDialog({
    getSettings: () => current,
    save,
    switchLanguage: vi.fn(),
    clearRemembered: vi.fn(),
    browseSnapshot,
    importLocalFont: vi.fn(),
    openImageHost: vi.fn(),
    openAbout: vi.fn(),
    group: 'files',
  });
  masks.push(mask);
  const row = (key: string) => required([...mask.querySelectorAll<HTMLElement>('.settings-row')]
    .find(el => el.querySelector('.settings-label')?.textContent?.startsWith(t(key))));
  return { mask, save, browseSnapshot, row, current: () => current };
}
const selectedOption = (select: HTMLSelectElement): string => select.options[select.selectedIndex].textContent ?? '';

describe('自动保存与备份目录', () => {
  it('旧配置或无效保护期限使用七天，输入正整数只改变新副本期限', () => {
    for (const days of [undefined, -1, 1.2, 0, Number.MAX_SAFE_INTEGER]) {
      const f = openSettings({ protectionRetentionDays: days, backupEnabled: false, backupKeep: 0 });
      const field = required(f.mask.querySelector<HTMLInputElement>('input[name=protectionRetentionDays]'));
      expect(field.value).toBe('7');
      expect(field.disabled).toBe(false);
      expect(f.row('set.protectionDays').textContent).toContain(t('set.protectionFuture'));
      const submit = required(f.mask.querySelector<HTMLButtonElement>('button[type=submit]'));
      for (const invalid of ['', '0', '-1', '0.5', '999999999']) {
        field.value = invalid;
        submit.click();
        expect(f.save).not.toHaveBeenCalled();
        expect(f.mask.isConnected).toBe(true);
        expect(f.row('set.protectionDays').textContent).toContain(t('backend.protectionRetentionInvalid'));
      }
      field.value = '14';
      submit.click();
      expect(f.current()).toMatchObject({ protectionRetentionDays: 14, backupEnabled: false, backupKeep: 0 });
      expect(ipcMocks.protectionCleanup).not.toHaveBeenCalled();
    }
  });

  it('自动保存目标文案随间隔输入实时更新（不写死 15 秒）', () => {
    const f = openSettings();
    const interval = required(f.mask.querySelector<HTMLInputElement>('input[name="autoSaveSec"]'));
    const target = required(f.mask.querySelector<HTMLSelectElement>('select[name="autoSaveTarget"]'));
    const fileOption = required([...target.options].find(option => option.value === 'file'));
    expect(selectedOption(target)).toBe(t('set.autoSaveSidecar'));
    expect(fileOption.textContent).toBe(tf('set.autoSaveFile', 15));
    interval.value = '5';
    interval.dispatchEvent(new Event('input', { bubbles: true }));
    expect(fileOption.textContent).toBe(tf('set.autoSaveFile', 5));
    expect(fileOption.textContent).toContain('5 秒');
    expect(f.row('set.autoSaveTarget').textContent).toContain(tf('set.mechDirect', 5));
  });

  it('备份目录行展示真实路径与份数/占用，并支持选择、恢复默认、打开目录，一键清空置于独立维护区', async () => {
    enableNative();
    ipcMocks.backupStats.mockResolvedValue({ dir: '/backups', exists: true, isCustom: true, fileCount: 2, totalBytes: 2048 });
    const f = openSettings({ backupDir: '/backups' });
    await vi.waitFor(() => expect(f.row('set.backupDir').querySelector('output')?.textContent)
      .toBe(`/backups · ${tf('set.dirStats', 2, '2.0 KB')}`));
    expect(f.row('set.backupDir').dataset.setting).toBe('backupDir');
    expect([...f.row('set.backupDir').querySelectorAll('button')].map(button => button.textContent)).toEqual([
      t('set.snapDirBrowse'), t('set.snapDirDefault'), t('set.openDir'),
    ]);
    const clearBtn = [...f.mask.querySelectorAll<HTMLButtonElement>('[data-section="maintenance"] button')]
      .find(button => button.textContent === t('set.backupDirClear'));
    expect(clearBtn).toBeTruthy();
  });

  it('选择系统目录被拒时显示本地化原因并保留原值', async () => {
    ipcMocks.validateUserDir.mockRejectedValue(new Error('DIR_FORBIDDEN_SYSTEM'));
    const f = openSettings({ backupDir: '/old' });
    f.browseSnapshot.mockResolvedValueOnce('/Windows');
    const row = f.row('set.backupDir');
    required(row.querySelector<HTMLButtonElement>('button')).click();
    await vi.waitFor(() => expect(row.querySelector('.settings-error')?.textContent).toBe(t('backend.dirForbiddenSystem')));
    expect(required(row.querySelector('output')).textContent).toBe('/old');
    expect(required(row.querySelector('.settings-error')).textContent).not.toContain('DIR_FORBIDDEN_SYSTEM');
    required(f.mask.querySelector<HTMLButtonElement>('button[type=submit]')).click();
    expect(f.current().backupDir).toBe('/old');
    expect(ipcMocks.validateUserDir).toHaveBeenCalledWith('/Windows');
  });
});

describe('独立保护副本', () => {
  const target = 'report.csv';
  const now = Date.UTC(2026, 3, 21, 8);
  const day = 86_400_000;
  const item = {
    operationId: 'op', targetId: 'target', target, copyId: 'disk', role: 'disk',
    createdAt: now - 8 * day, expiresAt: now - day, available: true, needsReview: true, holdReason: 'review',
    format: { encoding: 'UTF-8', bom: '', lineEndings: 'LF' },
  };
  const page = { items: [item], errors: [] as string[], protectionDir: 'private-copies' };
  const show = async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(now);
    const openDraft = vi.fn();
    const compare = vi.fn();
    const mask = openProtectionCopies({ target, openDraft, compare });
    masks.push(mask);
    await flush();
    return { mask, openDraft, compare };
  };
  const click = async (selector: string) => {
    required(document.querySelector<HTMLButtonElement>(selector)).click();
    await flush();
  };

  it('列出原到期时间与暂留原因，拒绝结束核对后仍能比较', async () => {
    ipcMocks.protectionList.mockResolvedValueOnce(page);
    ipcMocks.protectionRead.mockResolvedValueOnce({ content: 'original B', format: item.format });
    ipcMocks.textTargetVersion.mockResolvedValue({ contentDigest: 'current' });
    const { mask, compare } = await show();
    expect(ipcMocks.protectionList).toHaveBeenCalledWith(expect.objectContaining({ target }));
    expect(mask.textContent).toContain(new Date(item.expiresAt).toLocaleString());
    expect(mask.textContent).toContain(t('protect.holdReview'));
    expect(mask.textContent).toContain(page.protectionDir);
    await click('.protect-resolve-btn');
    await click('.ov-mask:last-child .dlg-btn:not(.primary)');
    expect(ipcMocks.changeResolve).not.toHaveBeenCalled();
    expect(mask.textContent).toContain(t('protect.holdReview'));
    await click('.protect-compare-btn');
    expect(ipcMocks.protectionRead).toHaveBeenCalledWith({ operationId: 'op', targetId: 'target', copyId: 'disk' });
    expect(compare).toHaveBeenCalledWith('original B', target, expect.any(String));
    expect(ipcMocks.protectionExport).not.toHaveBeenCalled();
    expect(mask.isConnected).toBe(false);
  });

  it('按游标取下一页后，在第八天仍能以草稿找回期限为十四天的 C', async () => {
    const edited = { ...item, role: 'edited', copyId: 'edited', needsReview: false, holdReason: undefined, expiresAt: now + 6 * day };
    ipcMocks.protectionList.mockResolvedValueOnce({ ...page, nextCursor: 1 })
      .mockResolvedValueOnce({ ...page, items: [edited] });
    ipcMocks.protectionRead.mockResolvedValueOnce({ content: 'editing C', format: item.format });
    const { mask, openDraft } = await show();
    await click('.protect-more-btn');
    expect(ipcMocks.protectionList).toHaveBeenLastCalledWith(expect.objectContaining({ target, cursor: 1 }));
    expect(mask.textContent).toContain(new Date(edited.expiresAt).toLocaleString());
    await click('.protect-draft-btn');
    expect(openDraft).toHaveBeenCalledExactlyOnceWith('editing C');
    expect(ipcMocks.backupClearAll).not.toHaveBeenCalled();
    expect(ipcMocks.recoveryClearAll).not.toHaveBeenCalled();
  });

  it('暂留的磁盘副本可另存，目标须避开原件并绑定确认版本', async () => {
    const destination = 'saved-copy.csv';
    const expectedVersion = { absent: true, len: 0, modifiedMs: 0 };
    ipcMocks.protectionList.mockResolvedValueOnce(page);
    ipcMocks.saveDialog.mockResolvedValueOnce(target).mockResolvedValueOnce(destination);
    ipcMocks.textTargetVersion.mockRejectedValueOnce(new Error('SAME_FILE')).mockResolvedValueOnce(expectedVersion);
    ipcMocks.protectionExport.mockResolvedValueOnce({ len: 5, modifiedMs: now });
    const { mask } = await show();
    await click('.protect-export-btn');
    await vi.waitFor(() => expect(mask.textContent).toContain(t('backend.sameFile')));
    expect(ipcMocks.protectionExport).not.toHaveBeenCalled();
    await click('.protect-export-btn');
    await vi.waitFor(() => expect(ipcMocks.protectionExport).toHaveBeenCalledOnce());
    expect(ipcMocks.textTargetVersion).toHaveBeenLastCalledWith(destination, 'UTF-8', target);
    expect(ipcMocks.protectionExport).toHaveBeenCalledExactlyOnceWith({
      operationId: 'op', targetId: 'target', copyId: 'disk', destination, expectedVersion,
    });
    expect(ipcMocks.changeResolve).not.toHaveBeenCalled();
  });

  it('明确结束核对前先复核，清理失败保留提示并允许独立重试', async () => {
    const expectedVersion = { contentDigest: 'current' };
    ipcMocks.protectionList.mockResolvedValueOnce(page)
      .mockResolvedValueOnce({ ...page, errors: ['PROTECTION_CLEANUP_FAILED'] })
      .mockResolvedValue({ ...page, items: [] });
    ipcMocks.textTargetVersion.mockResolvedValue(expectedVersion);
    ipcMocks.changeResolve.mockResolvedValue({ errors: ['PROTECTION_CLEANUP_FAILED'] });
    ipcMocks.protectionCleanup.mockResolvedValue({ errors: [] });
    const { mask } = await show();
    await click('.protect-resolve-btn');
    expect(ipcMocks.changeResolve).not.toHaveBeenCalled();
    await click('.ov-mask:last-child .dlg-btn.primary');
    expect(ipcMocks.changeResolve).toHaveBeenCalledExactlyOnceWith({
      operationId: 'op', targetId: 'target', expectedVersion, confirmed: true,
    });
    expect(mask.textContent).toContain(t('backend.protectionCleanupFailed'));
    await click('.protect-retry-btn');
    expect(ipcMocks.protectionCleanup).toHaveBeenCalledOnce();
    expect(mask.querySelector('.protect-row')).toBeNull();
    expect(ipcMocks.backupClearAll).not.toHaveBeenCalled();
    expect(ipcMocks.recoveryClearAll).not.toHaveBeenCalled();
  });

  it('回读失败或仍在提交时不转入错误草稿，不得提前解除暂留', async () => {
    ipcMocks.protectionList.mockResolvedValue({ ...page, items: [{ ...item, role: 'edited', holdReason: 'committing' }] });
    ipcMocks.protectionRead.mockRejectedValueOnce(new Error('PROTECTION_UNAVAILABLE'));
    const { mask, openDraft } = await show();
    expect(mask.textContent).toContain(t('protect.holdCommit'));
    expect(mask.querySelector('.protect-resolve-btn')).toBeNull();
    await click('.protect-draft-btn');
    expect(openDraft).not.toHaveBeenCalled();
    expect(mask.textContent).toContain(t('backend.protectionUnavailable'));
    expect(mask.isConnected).toBe(true);
  });
});

describe('CSV 保存遵守备份开关', () => {
  function saveWith(settings: Settings) {
    const view = { save: vi.fn(async () => ({ len: 1, modifiedMs: 1 })), dirty: false };
    const ctx = {
      settings,
      documents: new DocumentSessionStore(),
      tabLock: new Set<string>(),
      noteSaved: vi.fn(() => true),
      setTabDirty: vi.fn(),
      scheduleStatusRender: vi.fn(),
      dlgAlert: vi.fn(),
    };
    const ops = createFileOps({ state: ctx, docs: { ...ctx, store: ctx.documents }, chrome: ctx } as unknown as FileOpsCtx);
    return { view, ops };
  }
  it('关闭「保存前自动备份旧版本」后向 CsvView.save 传 0', async () => {
    const { view, ops } = saveWith({ ...DEFAULT_SETTINGS, backupEnabled: false, backupKeep: 7 });
    expect(await ops.saveCsvView(view as never, 'C:\\a.csv')).toBe(true);
    expect(view.save).toHaveBeenCalledWith(0);
  });
  it('开启时按保留份数传值', async () => {
    const { view, ops } = saveWith({ ...DEFAULT_SETTINGS, backupEnabled: true, backupKeep: 5 });
    await ops.saveCsvView(view as never, 'C:\\a.csv');
    expect(view.save).toHaveBeenCalledWith(5);
  });
});

describe('备份目录缺失引导对话框', () => {
  const dialogsCtx = {
    settings: DEFAULT_SETTINGS,
    settingsSave: vi.fn(),
    tabLock: new Set<string>(),
    get activeTab() { return () => null; },
    get currentView() { return null; },
    get currentViewKey() { return ''; }, set currentViewKey(_value: string) { /* 打开设置不需要 */ },
    get sbLayoutKey() { return ''; }, set sbLayoutKey(_value: string) { /* 打开设置不需要 */ },
    importLocalFont: vi.fn(),
    openImageHost: vi.fn(),
    openExternalUrl: vi.fn(),
  };
  function dialogs() {
    return createAppDialogs({ ...dialogsCtx, state: dialogsCtx, docs: dialogsCtx, chrome: dialogsCtx } as unknown as AppDialogsCtx);
  }

  it('目录不存在时弹出说明与三个动作，而不是底栏短暂提示', async () => {
    ipcMocks.backupStats.mockResolvedValue({ dir: '/missing-backups', exists: false, isCustom: true, fileCount: 0, totalBytes: 0 });
    dialogs().openBackupDirectory();
    await flush();
    const box = required([...document.querySelectorAll<HTMLElement>('.ov-mask')].find(el => !el.classList.contains('settings-mask')));
    expect(box.textContent).toContain(t('set.bakDirMissingWhy'));
    expect(box.textContent).toContain('/missing-backups');
    const labels = [...box.querySelectorAll('.ov-row button')].map(button => button.textContent);
    expect(labels).toEqual([t('set.bakDirGoSettings'), t('set.bakDirCreateOpen'), t('common.cancel')]);
    expect(ipcMocks.revealInDir).not.toHaveBeenCalled();
  });

  it('「立即创建并打开」调用 backupEnsureDir 后打开目录', async () => {
    ipcMocks.backupStats.mockResolvedValue({ dir: '/missing-backups', exists: false, isCustom: true, fileCount: 0, totalBytes: 0 });
    ipcMocks.backupEnsureDir.mockResolvedValue('/missing-backups');
    dialogs().openBackupDirectory();
    await flush();
    const create = required([...document.querySelectorAll<HTMLButtonElement>('.ov-mask button')]
      .find(button => button.textContent === t('set.bakDirCreateOpen')));
    create.click();
    await flush();
    expect(ipcMocks.backupEnsureDir).toHaveBeenCalledOnce();
    expect(ipcMocks.revealInDir).toHaveBeenCalledWith('/missing-backups');
  });

  it('「前往设置备份目录」打开设置的文件与备份分组并定位备份目录行', async () => {
    ipcMocks.backupStats.mockResolvedValue({ dir: '/missing-backups', exists: false, isCustom: true, fileCount: 0, totalBytes: 0 });
    dialogs().openBackupDirectory();
    await flush();
    const go = required([...document.querySelectorAll<HTMLButtonElement>('.ov-mask button')]
      .find(button => button.textContent === t('set.bakDirGoSettings')));
    go.click();
    await flush();
    const settings = required(document.querySelector<HTMLElement>('.settings-mask'));
    masks.push(settings as unknown as OverlayMask);
    const visible = [...settings.querySelectorAll<HTMLElement>('fieldset')].filter(group => !group.hidden);
    expect(visible[0].dataset.group).toBe('files');
    expect(settings.querySelector('[data-setting="backupDir"]')?.classList.contains('settings-row-focus')).toBe(true);
  });
});
