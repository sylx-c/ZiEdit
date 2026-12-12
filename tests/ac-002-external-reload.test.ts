// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { shell, startShell, settle } from './shell-behavior-harness';
import { fileStat } from '../src/common/ipc';
import { t } from '../src/common/i18n';

afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); });

it('保存前后在途的延迟 stat 不得把外部版本吞进基线；两个轮询周期内必须重载', async () => {
  // 双基线口径（US2）：保存回执直接立 loaded 基线，不再「保存后补一次 stat」。因此迟到的
  // stat 只可能来自保存前发出的轮询——它带回外部版本时必须触发重载，而不是被当成基线吸收。
  vi.useFakeTimers(); await startShell();
  shell.cli(['C:\\a.md']); await settle();
  const view = shell.edit;
  let release!: (stat: { len: number; modifiedMs: number; isDir: boolean }) => void;
  vi.mocked(fileStat).mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
  await vi.advanceTimersByTimeAsync(2000); await settle(); // 轮询已发出 stat，响应尚未返回
  // 保存回执先到：loaded 基线 = 回执。外部重写发生在保存之后，迟到的 stat 带回外部版本——
  // 它针对的是保存前的旧基线，协调器作废这次探测（不按旧观察值重载、不写观察基线）……
  view.opts.onSaved?.('C:\\a.md', { len: 20, modifiedMs: 200 }, true);
  vi.mocked(fileStat).mockResolvedValue({ len: 30, modifiedMs: 300, isDir: false });
  release({ len: 30, modifiedMs: 300, isDir: false }); await settle();
  expect(shell.edit).toBe(view);
  // ……下一轮轮询按新基线重探：外部版本在一个轮询周期内被载入，没有被当成基线吸收。
  await vi.advanceTimersByTimeAsync(2000); await settle();
  expect(shell.edit).not.toBe(view);
  expect(shell.edit.opts.expectedDisk).toEqual({ len: 30, modifiedMs: 300 });
  expect(shell.flash).toHaveBeenCalledWith(t('msg.reloaded'));
});

it('在途轮询切换标签不消费原标签基线，切回后仍能重载', async () => {
  vi.useFakeTimers(); await startShell();
  vi.mocked(fileStat).mockResolvedValue({ len: 10, modifiedMs: 100, isDir: false });
  shell.cli(['C:\\a.md']); await settle();
  let release!: (stat: { len: number; modifiedMs: number; isDir: boolean }) => void;
  vi.mocked(fileStat).mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
  await vi.advanceTimersByTimeAsync(2000);
  shell.cli(['C:\\b.txt']); await settle();
  const other = shell.edit;
  release({ len: 30, modifiedMs: 300, isDir: false }); await settle();
  expect(shell.edit).toBe(other);
  shell.store.activeIndex = 0;
  vi.mocked(fileStat).mockResolvedValue({ len: 30, modifiedMs: 300, isDir: false });
  await vi.advanceTimersByTimeAsync(4000); await settle();
  expect(shell.edit.filePath).toBe('C:\\a.md');
  expect(shell.flash).toHaveBeenCalledWith(t('msg.reloaded'));
});
