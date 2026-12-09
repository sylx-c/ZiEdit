// @vitest-environment jsdom
// 启动时设置文件读取失败：内存里按默认值运行，但本会话的设置更改不落盘——磁盘上的原有设置不被默认值覆盖
import { afterEach, expect, it, vi } from 'vitest';
import { shell, startShell, settle } from './shell-behavior-harness';
import { settingsLoad, settingsSave } from '../src/common/ipc';
import { t } from '../src/common/i18n';

afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); });

it('设置读取失败后：提示不会写回，设置更改只在内存生效、不调用落盘', async () => {
  vi.useFakeTimers();
  vi.mocked(settingsLoad).mockRejectedValueOnce(new Error('permission denied'));
  await startShell();
  vi.mocked(settingsSave).mockClear();
  vi.mocked(settingsSave).mockResolvedValue(undefined);
  shell.flash.mockClear();
  shell.actions.run('view.minimap');
  await settle();
  expect(settingsSave).not.toHaveBeenCalled();
  expect(shell.flash).toHaveBeenCalledWith(t('err.settingsUnreadable'));
});
