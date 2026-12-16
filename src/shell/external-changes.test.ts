// @vitest-environment jsdom
import { required } from '../../tests/required';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DiskBaseline, ExternalChangeState } from '../common/editor-buffer';

const mockIpc = vi.hoisted(() => ({
  listen: vi.fn(async (_event: string, _handle: () => void) => () => {}),
  fileStat: vi.fn(async (_path: string) => ({ len: 10, modifiedMs: 100, isDir: false })),
  docxLines: vi.fn(async () => ({ lines: [{ no: 1, text: 'hello' }], total: 1 })),
  invoke: vi.fn(async () => ({ headings: [], source: 'style', truncated: false })),
}));

vi.mock('../common/ipc', async importOriginal => {
  const actual = await importOriginal<typeof import('../common/ipc')>();
  return {
    ...actual,
    fileStat: mockIpc.fileStat,
    docxLines: mockIpc.docxLines,
  };
});
vi.mock('@tauri-apps/api/core', () => ({ invoke: mockIpc.invoke }));
vi.mock('@tauri-apps/api/event', () => ({ listen: mockIpc.listen }));

import { ExternalChangeCoordinator, type ExternalChangeCoordinatorOptions } from './external-changes';
import { createActionRegistry, type ActionRegistryCtx } from './action-registry';
import { CompareView } from '../compare-view/view';
import type { CompareSource } from '../compare-view/source';
import { ProseView } from '../prose-view/view';
import { DocumentSessionStore } from './document-session';
import { setTrayHidden } from '../common/webview-idle';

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

function setDocumentHidden(hidden: boolean): void {
  Object.defineProperty(document, 'hidden', { value: hidden, configurable: true });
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
    slow.resolve(required(state.loadedDiskBaseline));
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

describe('后台轮询可见性暂停、防重入与恢复补检', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    setDocumentHidden(false);
    mockIpc.fileStat.mockResolvedValue({ len: 10, modifiedMs: 100, isDir: false });
    mockIpc.docxLines.mockResolvedValue({ lines: [{ no: 1, text: 'hello' }], total: 1 });
    mockIpc.invoke.mockResolvedValue({ headings: [], source: 'style', truncated: false });
  });

  afterEach(() => {
    setTrayHidden(false);
    setDocumentHidden(false);
    vi.useRealTimers();
    document.body.innerHTML = '';
  });

  function createPollingRegistry() {
    const documents = new DocumentSessionStore();
    const path = 'C:\\notes\\live.md';
    documents.ensure(path);
    const activeTab = { path, route: 'text' as const, language: 'Markdown', scroll: 0 };
    const services = {
      activeTab: () => activeTab,
      documents,
      dirtyPaths: documents.dirty,
      conflictBars: new Map(),
      conflictSlot: document.createElement('div'),
      fileOps: {
        reloadDocument: vi.fn(async () => 'reloaded' as const),
      },
      settings: {},
      tabLock: new Set<string>(),
      modeLock: new Map(),
      modeOf: () => 'edit',
      mountEpoch: { value: 1 },
      fileSizes: documents.sizes,
      fileMtimes: documents.mtimes,
      editorBuffers: new Map(),
      currentView: null,
      EDIT_LIMIT: 10 * 1024 * 1024,
      activity: { current: null, pending: false },
    };
    const ctx = {
      ...services, state: services, chrome: services, docs: { store: documents, fileOps: services.fileOps },
    } as unknown as ActionRegistryCtx;
    const api = createActionRegistry(ctx);
    api.noteLoaded(path, { len: 10, modifiedMs: 100 });
    return { api, reload: services.fileOps.reloadDocument };
  }

  it('原生还原窗口时即使没收到网页焦点和可见事件也立即补检，与并发事件只重载一次', async () => {
    const off = vi.fn();
    mockIpc.listen.mockResolvedValueOnce(off);
    vi.stubGlobal('__TAURI_INTERNALS__', {});
    const { api, reload } = createPollingRegistry();
    try {
      const wake = required(mockIpc.listen.mock.calls.find(([name]) => name === 'ziedit://window-restored'))[1];
      setTrayHidden(true);
      await vi.advanceTimersByTimeAsync(8_000);
      expect(mockIpc.fileStat).not.toHaveBeenCalled();
      const reading = deferred<{ len: number; modifiedMs: number; isDir: boolean }>();
      mockIpc.fileStat.mockReturnValueOnce(reading.promise);
      wake();
      expect(mockIpc.fileStat).toHaveBeenCalledOnce();
      document.dispatchEvent(new Event('visibilitychange'));
      window.dispatchEvent(new Event('focus'));
      reading.resolve({ len: 20, modifiedMs: 110, isDir: false });
      await vi.advanceTimersByTimeAsync(0);
      expect(mockIpc.fileStat).toHaveBeenCalledOnce();
      expect(reload).toHaveBeenCalledOnce();
    } finally {
      api.disposeExternalPoll();
      vi.unstubAllGlobals();
    }
    expect(off).toHaveBeenCalledOnce();
  });

  it('action-registry 2s 轮询在 document.hidden=true 时完全静默，切回可见立即补检，dispose 后停止', async () => {
    const { api } = createPollingRegistry();
    try {

      setDocumentHidden(true);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(mockIpc.fileStat).not.toHaveBeenCalled();

      setDocumentHidden(false);
      document.dispatchEvent(new Event('visibilitychange'));
      await Promise.resolve();
      expect(mockIpc.fileStat).toHaveBeenCalledTimes(1);

      api.disposeExternalPoll();
      mockIpc.fileStat.mockClear();
      await vi.advanceTimersByTimeAsync(6_000);
      document.dispatchEvent(new Event('visibilitychange'));
      await Promise.resolve();
      expect(mockIpc.fileStat).not.toHaveBeenCalled();
    } finally {
      api.disposeExternalPoll();
    }
  });

  it('CompareView 2s 双文件轮询在隐藏期间 0 调用，恢复可见立即补检，destroy 后移除监听', async () => {
    const host = document.createElement('div');
    document.body.append(host);
    const inputState = vi.fn(async () => ({ aMtimeMs: 100, aSize: 10, bMtimeMs: 200, bSize: 20 }));
    const metaA = { path: 'C:\\a.txt', encoding: 'UTF-8', bom: '', eol: 'LF', lines: 1, len: 10 };
    const metaB = { path: 'C:\\b.txt', encoding: 'UTF-8', bom: '', eol: 'LF', lines: 1, len: 20 };
    const source: CompareSource = {
      metaA,
      metaB,
      officeA: null,
      officeB: null,
      canJump: true,
      pollsInputs: true,
      canApply: true,
      bytesA: true,
      open: async () => ({
        binary: false,
        degraded: false,
        pdfUnsupported: false,
        blocks: [{ kind: 'equal', aStart: 1, aEnd: 1, bStart: 1, bEnd: 1 }],
        metaA,
        metaB,
        inputState: { aMtimeMs: 100, aSize: 10, bMtimeMs: 200, bSize: 20 },
        encMarksA: [],
        encMarksB: [],
        officeA: null,
        officeB: null,
        revisions: false,
      }),
      detail: async () => [[], []],
      equalLines: async () => ({ lines: [], total: 0 }),
      search: async () => ({ matches: [], truncated: false }),
      inputState,
      dispose: () => {},
    };
    const view = new CompareView(host, 'C:\\a.txt', 'C:\\b.txt', {
      onClose: vi.fn(), onStatus: vi.fn(), flash: vi.fn(),
    }, false, false, source);
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    setDocumentHidden(true);
    await vi.advanceTimersByTimeAsync(8_000);
    expect(inputState).not.toHaveBeenCalled();

    setDocumentHidden(false);
    document.dispatchEvent(new Event('visibilitychange'));
    await Promise.resolve();
    expect(inputState).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(0);
    setTrayHidden(true);
    await vi.advanceTimersByTimeAsync(8_000);
    expect(inputState).toHaveBeenCalledTimes(1);
    setTrayHidden(false);
    expect(inputState).toHaveBeenCalledTimes(2);

    view.destroy();
    inputState.mockClear();
    await vi.advanceTimersByTimeAsync(6_000);
    document.dispatchEvent(new Event('visibilitychange'));
    await Promise.resolve();
    expect(inputState).not.toHaveBeenCalled();
  });

  it('ProseView 1s 轮询具备 inFlight 防重入、document.hidden 暂停与可见补检', async () => {
    const host = document.createElement('div');
    document.body.append(host);
    const view = new ProseView(host, 'C:\\docs\\legacy.doc', {
      flash: vi.fn(),
      onFallback: vi.fn(),
    });
    await view.mount();
    mockIpc.fileStat.mockClear();

    // 隐藏期：推进 5 秒零 stat
    setDocumentHidden(true);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(mockIpc.fileStat).not.toHaveBeenCalled();

    // 可见恢复：挂起一次慢 stat，推进 3 秒不重入并发
    const slow = deferred<{ len: number; modifiedMs: number; isDir: boolean }>();
    mockIpc.fileStat.mockReturnValueOnce(slow.promise);
    setDocumentHidden(false);
    document.dispatchEvent(new Event('visibilitychange'));
    expect(mockIpc.fileStat).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(mockIpc.fileStat).toHaveBeenCalledTimes(1);

    slow.resolve({ len: 10, modifiedMs: 100, isDir: false });
    await Promise.resolve();
    await Promise.resolve();

    setTrayHidden(true);
    await vi.advanceTimersByTimeAsync(8_000);
    expect(mockIpc.fileStat).toHaveBeenCalledTimes(1);
    setTrayHidden(false);
    expect(mockIpc.fileStat).toHaveBeenCalledTimes(2);

    view.destroy();
    mockIpc.fileStat.mockClear();
    await vi.advanceTimersByTimeAsync(3_000);
    document.dispatchEvent(new Event('visibilitychange'));
    await Promise.resolve();
    expect(mockIpc.fileStat).not.toHaveBeenCalled();
  });
});
