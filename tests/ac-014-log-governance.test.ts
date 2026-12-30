// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { setLang, t, tf } from '../src/common/i18n';
import { DEFAULT_SETTINGS, type Settings } from '../src/common/ipc';
import { openSettingsDialog } from '../src/shell/settings';
import { createAppDialogs, type AppDialogsCtx } from '../src/shell/app-dialogs';
import type { OverlayMask } from '../src/shell/chrome';

const ipcMocks = vi.hoisted(() => ({
  logStats: vi.fn(),
  logClear: vi.fn(),
  logOpenDir: vi.fn(),
  revealInDir: vi.fn(),
}));
vi.mock('../src/common/ipc', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/common/ipc')>();
  return { ...actual, ...ipcMocks };
});
vi.mock('@tauri-apps/api/app', () => ({ getVersion: async () => '1.0.0' }));

const masks: OverlayMask[] = [];
afterEach(() => {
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
  const mask = openSettingsDialog({
    getSettings: () => initial,
    save: vi.fn(),
    switchLanguage: vi.fn(),
    clearRemembered: vi.fn(),
    browseSnapshot: vi.fn(async () => null),
    importLocalFont: vi.fn(),
    openImageHost: vi.fn(),
    openAbout: vi.fn(),
    group: 'diagnostics',
  });
  masks.push(mask);
  const row = [...mask.querySelectorAll<HTMLElement>('.settings-row')]
    .find(el => el.querySelector('.settings-label')?.textContent === t('set.logFile'))!;
  return { mask, row };
}

describe('设置中的日志与诊断', () => {
  it('日志行展示路径与当前占用，并提供选择、恢复默认、打开目录，清空日志置于独立维护区', async () => {
    enableNative();
    ipcMocks.logStats.mockResolvedValue({ dir: '/logs', exists: true, isCustom: false, fileCount: 1, totalBytes: 4096 });
    const f = openSettings();
    await vi.waitFor(() => expect(f.row.querySelector('output')?.textContent).toBe(`/logs · ${tf('set.logSize', '4.0 KB')}`));
    expect([...f.row.querySelectorAll('button')].map(button => button.textContent)).toEqual([
      t('set.snapDirBrowse'),
      t('set.snapDirDefault'),
      t('set.openLogDir'),
    ]);
    const clearBtn = [...f.mask.querySelectorAll<HTMLButtonElement>('[data-section="maintenance"] button')]
      .find(button => button.textContent === t('set.clearLogs'));
    expect(clearBtn).toBeTruthy();
    expect(f.row.textContent).toContain(t('set.logBoundNote'));
  });

  it('「清空日志」经确认调用 logClear 并刷新占用', async () => {
    enableNative();
    ipcMocks.logStats
      .mockResolvedValueOnce({ dir: '/logs', exists: true, isCustom: false, fileCount: 1, totalBytes: 4096 })
      .mockResolvedValueOnce({ dir: '/logs', exists: true, isCustom: false, fileCount: 0, totalBytes: 0 });
    ipcMocks.logClear.mockResolvedValue({ clearedFiles: 1, freedBytes: 4096, skippedOtherFiles: 0 });
    const f = openSettings();
    await vi.waitFor(() => expect(f.row.querySelector('output')?.textContent).toContain('4.0 KB'));
    [...f.mask.querySelectorAll<HTMLButtonElement>('[data-section="maintenance"] button')]
      .find(button => button.textContent === t('set.clearLogs'))?.click();
    const confirm = [...document.querySelectorAll<HTMLButtonElement>('.ov-mask:not(.settings-mask) .dlg-btn.primary')]
      .find(button => button.textContent === t('common.ok'))!;
    confirm.click();
    await vi.waitFor(() => expect(ipcMocks.logClear).toHaveBeenCalledOnce());
    await vi.waitFor(() => expect(f.row.querySelector('output')?.textContent).toBe(`/logs · ${tf('set.logSize', '0 B')}`));
    expect(ipcMocks.logStats).toHaveBeenCalledTimes(2);
  });

  it('「打开日志目录」经 logOpenDir 返回路径后在文件管理器中显示', async () => {
    enableNative();
    ipcMocks.logStats.mockResolvedValue({ dir: '/logs', exists: true, isCustom: false, fileCount: 0, totalBytes: 0 });
    ipcMocks.logOpenDir.mockResolvedValue('/logs');
    const f = openSettings();
    [...f.row.querySelectorAll<HTMLButtonElement>('button')].find(button => button.textContent === t('set.openLogDir'))!.click();
    await vi.waitFor(() => expect(ipcMocks.revealInDir).toHaveBeenCalledWith('/logs'));
  });
});

describe('关于对话框中的日志入口', () => {
  function dialogs() {
    const ctx = {
      settings: DEFAULT_SETTINGS,
      openExternalUrl: vi.fn(),
      importLocalFont: vi.fn(),
      openImageHost: vi.fn(),
    };
    return createAppDialogs(ctx as unknown as AppDialogsCtx);
  }

  it('显示日志占用并提供打开目录', async () => {
    enableNative();
    ipcMocks.logStats.mockResolvedValue({ dir: '/logs', exists: true, fileCount: 1, totalBytes: 2048 });
    ipcMocks.logOpenDir.mockResolvedValue('/logs');
    await dialogs().openAboutDialog();
    await flush();
    const about = [...document.querySelectorAll<HTMLElement>('.ov-mask')].find(el => !el.classList.contains('settings-mask'))!;
    expect(about.querySelector('.about-logs-size')?.textContent).toBe(tf('set.logSize', '2.0 KB'));
    const labels = [...about.querySelectorAll('.about-logs-box button')].map(button => button.textContent);
    expect(labels).toEqual([t('set.openLogDir')]);
    expect(about.querySelector('.about-logs-clear')).toBeNull();

    about.querySelector<HTMLButtonElement>('.about-logs-box button')!.click();
    await vi.waitFor(() => expect(ipcMocks.revealInDir).toHaveBeenCalledWith('/logs'));
  });
});
