// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { setLang, t } from '../src/common/i18n';
import { DEFAULT_SETTINGS, recoveryClearAll, recoveryStats, type Settings } from '../src/common/ipc';
import { openSettingsDialog } from '../src/shell/settings';
import type { OverlayMask } from '../src/shell/chrome';

const stats = { dir: '/snapshots', exists: true, isCustom: true, fileCount: 3, totalBytes: 1536 };
vi.mock('../src/common/ipc', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/common/ipc')>();
  return {
    ...actual,
    recoveryStats: vi.fn(async () => stats),
    recoveryClearAll: vi.fn(async () => ({ clearedFiles: 3, freedBytes: 1536, skippedOtherFiles: 1 })),
    validateUserDir: vi.fn(async (path: string) => path),
  };
});

const masks: OverlayMask[] = [];
afterEach(() => {
  for (const mask of masks.splice(0).reverse()) mask.close();
  document.body.replaceChildren();
  setLang('zh-CN');
  delete (window as Window & { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__;
  vi.clearAllMocks();
});
function open(initial: Settings = {}) {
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
  const snapshotRow = [...mask.querySelectorAll<HTMLElement>('.settings-row')]
    .find(row => row.querySelector('.settings-label')?.textContent === t('set.snapDir'))!;
  const output = snapshotRow.querySelector<HTMLOutputElement>('output')!;
  const buttons = [...snapshotRow.querySelectorAll<HTMLButtonElement>('button')];
  const maintenance = mask.querySelector<HTMLElement>('[data-section="maintenance"]');
  const clearBtn = [...(maintenance?.querySelectorAll<HTMLButtonElement>('button') ?? [])]
    .find(button => button.textContent === t('set.snapDirClear'));
  return { mask, save, browseSnapshot, snapshotRow, output, buttons, clearBtn, current: () => current };
}

describe('快照目录设置', () => {
  it('默认不覆盖目录，允许持久化自定义路径', () => {
    expect(DEFAULT_SETTINGS).not.toHaveProperty('snapshotDir');
    const settings: Settings = { ...DEFAULT_SETTINGS, snapshotDir: 'E:\\snapshots' };
    expect(JSON.parse(JSON.stringify(settings)).snapshotDir).toBe('E:\\snapshots');
  });

  it('快照目录行展示真实路径与份数/占用，并提供选择、恢复默认、打开目录，一键清空独立置于维护区', async () => {
    (window as Window & { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__ = {};
    const f = open({ snapshotDir: '/snapshots' });
    await vi.waitFor(() => expect(f.output.textContent).toBe(`/snapshots · ${t('set.dirStats').replace('{0}', '3').replace('{1}', '1.5 KB')}`));
    expect(f.snapshotRow.dataset.setting).toBe('snapshotDir');
    expect(f.buttons.map(button => button.textContent)).toEqual([
      t('set.snapDirBrowse'), t('set.snapDirDefault'), t('set.openDir'),
    ]);
    expect(f.clearBtn?.textContent).toBe(t('set.snapDirClear'));
  });

  it('目录选择经 validateUserDir 校验后暂存，取消选择保留原路径；恢复默认保存为空', async () => {
    const f = open({ snapshotDir: '/old' });
    f.browseSnapshot.mockResolvedValueOnce('/chosen');
    f.buttons[0]!.click();
    await vi.waitFor(() => expect(f.output.textContent).toBe('/chosen'));
    expect(f.browseSnapshot).toHaveBeenCalledWith('/old');
    expect(f.save).not.toHaveBeenCalled();
    // 只是暂存、尚未保存：清空会作用到已保存目录，先禁用；有路径时仍可打开暂存目录
    expect(f.clearBtn?.disabled).toBe(true);
    expect(f.buttons[2]!.disabled).toBe(false);

    f.browseSnapshot.mockResolvedValueOnce(null);
    f.buttons[0]!.click();
    await vi.waitFor(() => expect(f.buttons[0]!.disabled).toBe(false));
    expect(f.output.textContent).toBe('/chosen');

    f.buttons[1]!.click();
    // 恢复默认同样算未保存：没有路径可打开，也不能清空已保存目录
    expect(f.buttons[2]!.disabled).toBe(true);
    expect(f.clearBtn?.disabled).toBe(true);
    f.mask.querySelector<HTMLButtonElement>('button[type=submit]')!.click();
    expect(f.current().snapshotDir).toBeUndefined();
  });

  it('一键清空快照经确认后调用 recoveryClearAll 并刷新占用', async () => {
    (window as Window & { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__ = {};
    const f = open({ snapshotDir: '/snapshots' });
    await vi.waitFor(() => expect(f.output.textContent).toContain('3 份'));
    f.clearBtn?.click();
    const confirm = document.querySelector<HTMLButtonElement>('.ov-mask:not(.settings-mask) .dlg-btn.primary')!;
    confirm.click();
    await vi.waitFor(() => expect(recoveryClearAll).toHaveBeenCalledOnce());
    await vi.waitFor(() => expect(recoveryStats).toHaveBeenCalledTimes(2));
  });
});
