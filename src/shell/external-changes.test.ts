import { describe, expect, it, vi } from 'vitest';
import type { DiskBaseline, ExternalChangeState } from '../common/editor-buffer';
import { ExternalChangeCoordinator, type ExternalChangeCoordinatorOptions } from './external-changes';

function harness() {
  const state: ExternalChangeState = {
    loadedDiskBaseline: { len: 10, modifiedMs: 100 }, observedDiskStat: null, status: 'idle', inFlight: false,
  };
  const stat = vi.fn(async (_path: string) => ({ len: 20, modifiedMs: 90 }));
  const isDirty = vi.fn(() => false);
  const reload = vi.fn<ExternalChangeCoordinatorOptions['reload']>(async (path, observed) => {
    coordinator.recordLoaded(path, observed);
    return 'reloaded';
  });
  const coordinator = new ExternalChangeCoordinator({ state: () => state, stat, isDirty, reload });
  return { state, stat, isDirty, reload, coordinator };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

describe('ExternalChangeCoordinator', () => {
  it('mtime 回退也识别，读取提交保持视图持有的基线引用', async () => {
    const { state, stat, reload, coordinator } = harness();
    const baseline = state.loadedDiskBaseline;
    await expect(coordinator.check('a')).resolves.toBe('reloaded');
    expect(reload).toHaveBeenCalledWith('a', { len: 20, modifiedMs: 90 }, expect.any(Function));
    expect(state.loadedDiskBaseline).toBe(baseline);
    expect(baseline).toEqual({ len: 20, modifiedMs: 90 });
    expect(state.status).toBe('idle');
    expect(stat).toHaveBeenCalledOnce();
  });

  it('读取失败可重试，探测结果不会推进 loaded 基线', async () => {
    const { state, reload, coordinator } = harness();
    reload.mockResolvedValueOnce('readError');
    await expect(coordinator.check('a')).resolves.toBe('readError');
    expect(state.loadedDiskBaseline).toEqual({ len: 10, modifiedMs: 100 });
    expect(state.observedDiskStat).toEqual({ len: 20, modifiedMs: 90 });
    expect(state.status).toBe('readError');
    await expect(coordinator.check('a')).resolves.toBe('reloaded');
  });

  it('没有已读基线时探测不会认领版本，也不强制重挂', async () => {
    const { state, reload, coordinator } = harness();
    state.loadedDiskBaseline = null;
    await expect(coordinator.check('a')).resolves.toBe('unchanged');
    expect(state.loadedDiskBaseline).toBeNull();
    expect(state.observedDiskStat).toEqual({ len: 20, modifiedMs: 90 });
    expect(reload).not.toHaveBeenCalled();
  });

  it('脏缓冲保留已读基线，手动重载可显式强制', async () => {
    const { state, isDirty, reload, coordinator } = harness();
    isDirty.mockReturnValue(true);
    await expect(coordinator.check('a')).resolves.toBe('conflict');
    expect(state.loadedDiskBaseline).toEqual({ len: 10, modifiedMs: 100 });
    expect(reload).not.toHaveBeenCalled();
    coordinator.keepEditing('a');
    expect(state.status).toBe('idle');
    await expect(coordinator.check('a', { force: true })).resolves.toBe('reloaded');
  });

  it('per-path 单飞且保存后的迟到 stat 不写观察基线', async () => {
    const { state, stat, reload, coordinator } = harness();
    const slow = deferred<DiskBaseline>();
    stat.mockReturnValueOnce(slow.promise);
    let current = true;
    const first = coordinator.check('a', { isCurrent: () => current });
    await expect(coordinator.check('a')).resolves.toBe('busy');
    current = false;
    coordinator.recordLoaded('a', { len: 50, modifiedMs: 200 });
    slow.resolve({ len: 20, modifiedMs: 90 });
    await expect(first).resolves.toBe('busy');
    expect(stat).toHaveBeenCalledOnce();
    expect(reload).not.toHaveBeenCalled();
    expect(state.loadedDiskBaseline).toEqual({ len: 50, modifiedMs: 200 });
    expect(state.observedDiskStat).toEqual(state.loadedDiskBaseline);
    expect(state.inFlight).toBe(false);
  });

  it('stat 在途期间保存回执推进了基线：这次探测作废，不按迟到的观察值重载', async () => {
    const { state, stat, reload, coordinator } = harness();
    const slow = deferred<DiskBaseline>();
    stat.mockReturnValueOnce(slow.promise);
    const first = coordinator.check('a');
    // 保存完成：loaded 基线取保存回执；随后迟到的 stat 带回保存前的旧版本。
    coordinator.recordLoaded('a', { len: 50, modifiedMs: 200 });
    slow.resolve({ len: 20, modifiedMs: 90 });
    await expect(first).resolves.toBe('busy');
    expect(reload).not.toHaveBeenCalled();
    expect(state.observedDiskStat).toEqual({ len: 50, modifiedMs: 200 });
    expect(state.status).toBe('idle');
    expect(state.inFlight).toBe(false);
    // 下一轮按新基线重探：磁盘确已不同才重载。
    await expect(coordinator.check('a')).resolves.toBe('reloaded');
    expect(reload).toHaveBeenCalledOnce();
  });

  it('F5 等待正在进行的 stat 后复核并重新读取', async () => {
    const { state, stat, reload, coordinator } = harness();
    const slow = deferred<DiskBaseline>();
    stat.mockReturnValueOnce(slow.promise);
    const first = coordinator.check('a');
    const manual = coordinator.check('a', { force: true });
    expect(stat).toHaveBeenCalledOnce();
    slow.resolve(state.loadedDiskBaseline!);
    await expect(first).resolves.toBe('unchanged');
    await expect(manual).resolves.toBe('reloaded');
    expect(stat).toHaveBeenCalledTimes(2);
    expect(reload).toHaveBeenCalledOnce();
  });

  it.each([
    ['NOT_FOUND', 'deleted'], ['找不到指定路径。 (os error 3)', 'deleted'],
    ['permission denied (os error 5)', 'readError'], ['共享冲突 (os error 32)', 'readError'],
  ])('分类 stat 错误 %s → %s', async (error, result) => {
    const { state, stat, coordinator } = harness();
    stat.mockRejectedValueOnce(error);
    await expect(coordinator.check('a')).resolves.toBe(result);
    expect(state.loadedDiskBaseline).toEqual({ len: 10, modifiedMs: 100 });
  });

  it('相同基线跳过自动重载，F5 仍可重读', async () => {
    const { state, reload, coordinator } = harness();
    coordinator.recordLoaded('a', { len: 20, modifiedMs: 90 });
    await expect(coordinator.check('a')).resolves.toBe('unchanged');
    expect(reload).not.toHaveBeenCalled();
    expect(state.observedDiskStat).toEqual({ len: 20, modifiedMs: 90 });
    await expect(coordinator.check('a', { force: true })).resolves.toBe('reloaded');
  });
});
