// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { shell, startShell, settle, tabNames } from './shell-behavior-harness';
import { cliTakeMissing, cliTakePending, loadSession, openFile } from '../src/common/ipc';
import { t, tf } from '../src/common/i18n';

afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); shell.editReadyView = false; });
it('恢复会话后拉取 CLI 文件，新增文件不会被恢复覆盖', async () => {
  vi.useFakeTimers();
  vi.mocked(loadSession).mockResolvedValueOnce({ tabs: [{ path: 'C:\\old.txt', route: 'text', language: null, scroll: 0, bookmarks: [] }], activeIndex: 0 });
  vi.mocked(cliTakePending).mockResolvedValueOnce(['C:\\new.txt']);
  await startShell();
  expect(tabNames()).toEqual(['old.txt', 'new.txt']);
  expect(vi.mocked(loadSession).mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(cliTakePending).mock.invocationCallOrder[0]);
});
it('单实例转发监听支持 Windows 路径的 :line 与 :line:col 尾缀', async () => {
  vi.useFakeTimers(); shell.editReadyView = true; await startShell();
  shell.cli(['C:\\forward.txt:42']); await settle();
  expect(openFile).toHaveBeenCalledWith('C:\\forward.txt');
  expect(tabNames()).toContain('forward.txt');
  // 定位在视图挂载完成后执行，不靠固定延时：不推进计时器也应该已经落到目标行
  expect(shell.edit.goToLine).toHaveBeenCalledWith(42);
  shell.cli(['C:\\forward.txt:77:3']); await settle();
  expect(openFile).toHaveBeenLastCalledWith('C:\\forward.txt');
  expect(shell.edit.goToLine).toHaveBeenLastCalledWith(77);
});
it('冷启动：命令行里磁盘上不存在的路径给出明确提示，不建坏标签', async () => {
  vi.useFakeTimers();
  vi.mocked(cliTakeMissing).mockResolvedValueOnce(['notes\\ghost.md', 'D:\\nope.txt:12']);
  await startShell();
  expect(shell.alert).toHaveBeenCalledWith(tf('cli.missingBody', 'notes\\ghost.md\nD:\\nope.txt:12'), t('cli.missingTitle'));
  expect(tabNames()).toEqual([]);
  expect(vi.mocked(loadSession).mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(cliTakeMissing).mock.invocationCallOrder[0]);
});
