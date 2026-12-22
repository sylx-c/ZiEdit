// @vitest-environment jsdom
// 008 右轨归属的壳层行为用例（从 US1 起，逐个故事往下追加）。
// 右轨宿主的同步按 rAF 合并；这里把 requestAnimationFrame 换成可手动放帧的替身，不用假定时器。
import { required } from './required';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ShellEditOptions } from './shell-behavior-harness';
type KernelDouble = { mode: string; dirty: boolean; editable: boolean; getMarkdown(): string; destroy(): void; setMode(mode: string): void; setReadOnly(value: boolean): void };
type RailKernel = KernelDouble & { emitUpdate(): void };

const pm = vi.hoisted(() => ({
  MarkdownSurface: vi.fn(),
  surface: null as null | { kernel: RailKernel; onScroll: null | (() => void); scrollToSourceLine(): void },
  /** 渲染面滚动容器的几何替身 */
  scroll: { top: 0, height: 2000, viewport: 600 },
}));

vi.mock('../src/markdown-view/pm/view', () => ({
  /** 与 ac-018-modes 相同的最小内核替身；渲染面替身额外实现右轨协议（RailParticipant.railAdapter），
   *  内核替身暴露 emitUpdate 作为「事务提交」的测试入口（US2）。 */
  createMarkdownKernel: vi.fn((options: { mode: string; inheritedDirty?: boolean; readOnly?: boolean; onUpdate?: (kernel: RailKernel) => void }) => {
    const kernel = {
      dirty: options.inheritedDirty === true, mode: options.mode, revision: 0,
      editable: options.mode === 'wysiwyg' && options.readOnly !== true,
      getMarkdown: () => 'hello', destroy: vi.fn(),
      setMode: vi.fn((m: string) => { kernel.mode = m; kernel.editable = m === 'wysiwyg' && !kernel.readOnly; }),
      setReadOnly: vi.fn((r: boolean) => { kernel.readOnly = r; kernel.editable = kernel.mode === 'wysiwyg' && !r; }),
      readOnly: options.readOnly === true,
      emitUpdate: () => options.onUpdate?.(kernel),
      /** 空文档替身：壳层挂载后扫描远程图片提示时访问 kernel.state.doc */
      state: { doc: { descendants() {} } },
    };
    return kernel;
  }),
  MarkdownSurface: pm.MarkdownSurface,
}));

import { MODULE_LOAD_WAIT_MS, shell, startShell, settle, type ShellEditDouble } from './shell-behavior-harness';
import { openFile, settingsLoad } from '../src/common/ipc';
import { Minimap } from '../src/text-view/minimap';

const frames: FrameRequestCallback[] = [];
/** 放一帧：执行宿主排队的一次同步 */
function flushFrames(): void { while (frames.length) required(frames.shift())(0); }

/** 本文件的场景从 Markdown 的源码编辑面出发逐一切换三种形态：已有 Markdown 文件出厂默认进渲染预览，
 *  这里按用户可选的偏好把默认形态设为源码（迁移标记一并给出，启动迁移不会改动它）。 */
const SOURCE_MODE_SETTINGS = { mdDefaultMode: 'source', mdDefaultModeMigrated: true };

beforeEach(() => {
  frames.length = 0;
  vi.mocked(settingsLoad).mockResolvedValue(SOURCE_MODE_SETTINGS as never);
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => { frames.push(callback); return frames.length; });
  vi.stubGlobal('cancelAnimationFrame', vi.fn());
  shell.deferReady = false;
  shell.pendingReady.length = 0;
  shell.EditViewImpl = null;
  shell.edit = null as unknown as ShellEditDouble; // 用例间隔离：清掉最近登记的编辑面替身（与夹具自身的初值同法）
  pm.surface = null;
  pm.scroll.top = 0; pm.scroll.height = 2000; pm.scroll.viewport = 600;
  pm.MarkdownSurface.mockReset();
  pm.MarkdownSurface.mockImplementation(function MarkdownSurfaceDouble(_host: HTMLElement, path: string, kernel: RailKernel) {
    const adapter = {
      scrollTop: () => pm.scroll.top,
      scrollHeight: () => pm.scroll.height,
      clientHeight: () => pm.scroll.viewport,
      scrollTo: (y: number) => { pm.scroll.top = y; },
      totalLines: () => 1,
      lineText: () => undefined,
    };
    const surface = {
      path, kernel, onScroll: null as null | (() => void),
      get isDirty() { return kernel.dirty; }, get isReadOnly() { return !kernel.editable; }, get needle() { return ''; },
      getContent: () => kernel.getMarkdown(), headings: () => [],
      // 阅读位置 → 源码行：按滚动高度折算（真实行为由 pm/navigation.test.ts 覆盖，这里只验证接线）
      sourceAnchorLine: () => 1 + Math.round(pm.scroll.top / 20),
      scrollToSourceLine: vi.fn(), currentHeadingIndex: () => -1, scrollToHeading: vi.fn(),
      setMode: vi.fn((m: string) => kernel.setMode(m)), setReadOnly: vi.fn((r: boolean) => kernel.setReadOnly(r)),
      openFindBar: vi.fn(), findStep: vi.fn(), destroy: vi.fn(),
      railAdapter: () => adapter,
    };
    pm.surface = surface;
    return surface;
  });
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

/** 载入含右轨的骨架并打开一个 Markdown 文件（外壳默认把语言设为 null，这里按扩展名识别）。 */
async function openMarkdown(): Promise<void> {
  await startShell({ rail: true });
  vi.mocked(openFile).mockImplementation(async path => ({ path, len: 10, modifiedMs: 100, route: 'text', language: path.endsWith('.md') ? 'Markdown' : null, readonly: false, binary: false }));
  shell.cli(['C:\\doc.md']);
  await settle();
}
const rail = (): HTMLElement => required(document.getElementById('editorRail'));
/** 连续多次微任务落定：快速连切形态后的重放挂载链比单次 settle 长 */
async function settleDeep(): Promise<void> { for (let i = 0; i < 4; i++) await settle(); }

describe('US1 渲染预览占有右轨', () => {
  it('渲染预览下右轨显示，滚动条与缩略图各恰好一个，占有者是渲染面', async () => {
    await openMarkdown();
    // 源码形态：源码编辑面经宿主占有右轨（US3 起它只提供数据）
    expect(shell.getRailOwner()).toEqual({ kind: 'source', path: 'C:\\doc.md' });
    shell.actions.run('view.mdPreview');
    await settle();
    expect(rail().style.display).toBe('');
    expect(rail().querySelectorAll('.vscroll')).toHaveLength(1);
    expect(rail().querySelectorAll('.minimap')).toHaveLength(1);
    expect(shell.getRailOwner()).toEqual({ kind: 'pm', path: 'C:\\doc.md' });
  });

  it('渲染面滚动触发一次同步：回调本身不同步，经宿主合并后只同步一次', async () => {
    await openMarkdown();
    shell.actions.run('view.mdPreview');
    await settle(); flushFrames();
    const sync = vi.spyOn(Minimap.prototype, 'sync');
    required(required(pm.surface).onScroll)();
    required(required(pm.surface).onScroll)();
    expect(sync).not.toHaveBeenCalled();
    expect(frames).toHaveLength(1);
    flushFrames();
    expect(sync).toHaveBeenCalledTimes(1);
  });

  it('内容未溢出时拇指不显示，视口框铺满地图', async () => {
    await openMarkdown();
    shell.actions.run('view.mdPreview');
    await settle(); flushFrames();
    const track = required(rail().querySelector<HTMLElement>('.vscroll'));
    Object.defineProperty(track, 'clientHeight', { value: 600, configurable: true });
    pm.scroll.height = 400; pm.scroll.viewport = 600;
    required(required(pm.surface).onScroll)(); flushFrames();
    const thumb = required(track.querySelector<HTMLElement>('.vs-thumb'));
    expect(thumb.style.display).toBe('none');
    // 视口框仍铺满整列地图（表示全文都在视野里），只有滑块不显示
    expect(required(required(track.parentElement).querySelector<HTMLElement>('.mm-viewport')).style.display).toBe('');
  });

  it('切到源码后渲染面的滚动条与缩略图节点全部移除，右轨归源码编辑面', async () => {
    await openMarkdown();
    shell.actions.run('view.mdPreview');
    await settle();
    const previewTrack = rail().querySelector('.vscroll');
    expect(previewTrack).not.toBeNull();
    shell.actions.run('view.mdSource');
    await settle();
    expect(required(previewTrack).isConnected).toBe(false);
    expect(rail().querySelectorAll('.vscroll')).toHaveLength(1);
    expect(rail().querySelectorAll('.minimap')).toHaveLength(1);
    expect(shell.getRailOwner()).toEqual({ kind: 'source', path: 'C:\\doc.md' });
  });

  it('关闭全部标签后右轨隐藏且无子节点', async () => {
    await openMarkdown();
    shell.actions.run('view.mdPreview');
    await settle();
    shell.store.close(shell.store.activeIndex);
    await settle();
    expect(rail().style.display).toBe('none');
    expect(rail().childElementCount).toBe(0);
    expect(shell.getRailOwner()).toBeNull();
  });
});

describe('US2 即时渲染里边写边用右轨', () => {
  it('当前渲染面的内核事务触发一次同步；同一帧内多次提交只同步一次', async () => {
    await openMarkdown();
    shell.actions.run('view.mdWysiwyg');
    await settle(); flushFrames();
    const sync = vi.spyOn(Minimap.prototype, 'sync');
    const kernel = required(pm.surface).kernel;
    kernel.emitUpdate(); kernel.emitUpdate(); kernel.emitUpdate();
    expect(sync).not.toHaveBeenCalled();
    expect(frames).toHaveLength(1);
    flushFrames();
    expect(sync).toHaveBeenCalledTimes(1);
  });

  it('非当前渲染面的内核事务不触发同步', async () => {
    await openMarkdown();
    shell.actions.run('view.mdPreview');
    await settle();
    const staleKernel = required(pm.surface).kernel;
    // 第二个 Markdown 文件切到渲染预览：当前渲染面换了内核，旧内核仍属于未关闭的标签
    shell.cli(['C:\\two.md']);
    await settle();
    shell.actions.run('view.mdPreview');
    await settle(); flushFrames();
    expect(required(pm.surface).kernel).not.toBe(staleKernel);
    expect(shell.getRailOwner()).toEqual({ kind: 'pm', path: 'C:\\two.md' });
    const sync = vi.spyOn(Minimap.prototype, 'sync');
    staleKernel.emitUpdate();
    flushFrames();
    expect(sync).not.toHaveBeenCalled();
  });

  it('即时渲染与渲染预览原地切换后占有者不变，组件不重建', async () => {
    await openMarkdown();
    shell.actions.run('view.mdPreview');
    await settle(); flushFrames();
    const owner = shell.getRailOwner();
    const surface = pm.surface;
    const track = rail().querySelector('.vscroll');
    expect(owner).toEqual({ kind: 'pm', path: 'C:\\doc.md' });
    shell.actions.run('view.mdWysiwyg');
    await settle(); flushFrames();
    expect(pm.surface).toBe(surface);
    expect(rail().querySelector('.vscroll')).toBe(track);
    shell.actions.run('view.mdPreview');
    await settle(); flushFrames();
    expect(rail().querySelector('.vscroll')).toBe(track);
    expect(shell.getRailOwner()).toEqual(owner);
  });

  it('经右轨滚动后切标签再切回，阅读位置仍按锚点行恢复', async () => {
    await openMarkdown();
    shell.actions.run('view.mdPreview');
    await settle(); flushFrames();
    const first = required(pm.surface);
    pm.scroll.top = 800;
    required(first.onScroll)(); flushFrames();
    expect(first.scrollToSourceLine).not.toHaveBeenCalled();
    shell.cli(['C:\\other.md']);
    await settle();
    expect(shell.getRailOwner()).toEqual({ kind: 'source', path: 'C:\\other.md' });
    shell.cli(['C:\\doc.md']);
    await settle();
    expect(shell.getRailOwner()).toEqual({ kind: 'pm', path: 'C:\\doc.md' });
    // 位置恢复在挂载后按锚点行异步落位（路由里轮询等待视图就绪）
    await vi.waitFor(() => expect(required(pm.surface).scrollToSourceLine).toHaveBeenCalledWith(41));
    expect(required(pm.surface).scrollToSourceLine).toHaveBeenCalledWith(41); // 800 / 20 + 1
  });
});

describe('US3 缩略图开关在所有文本类形态下一致生效', () => {
  const mapOf = (): HTMLElement => required(rail().querySelector<HTMLElement>('.minimap'));
  const resizeOf = (): HTMLElement => required(rail().querySelector<HTMLElement>('.mm-resize'));
  const trackOf = (): HTMLElement => required(rail().querySelector<HTMLElement>('.vscroll'));

  it('关闭缩略图：源码、渲染预览、即时渲染下地图与分隔条都收起，滚动条保留（真值表第一行）', async () => {
    await openMarkdown();
    expect(shell.getRailOwner()).toEqual({ kind: 'source', path: 'C:\\doc.md' });
    shell.actions.run('view.minimap');
    await settle(); flushFrames();
    expect(mapOf().style.display).toBe('none');
    expect(resizeOf().style.display).toBe('none');
    expect(trackOf().style.display).toBe('');
    shell.actions.run('view.mdPreview');
    await settle(); flushFrames();
    expect(shell.getRailOwner()).toEqual({ kind: 'pm', path: 'C:\\doc.md' });
    expect(mapOf().style.display).toBe('none');
    expect(resizeOf().style.display).toBe('none');
    expect(trackOf().style.display).toBe('');
    shell.actions.run('view.mdWysiwyg');
    await settle(); flushFrames();
    expect(mapOf().style.display).toBe('none');
    expect(resizeOf().style.display).toBe('none');
    expect(trackOf().style.display).toBe('');
    // 再打开：设置对当前占有者立即生效，回到源码后同样显示
    shell.actions.run('view.minimap');
    await settle(); flushFrames();
    expect(mapOf().style.display).toBe('');
    expect(resizeOf().style.display).toBe('');
    shell.actions.run('view.mdSource');
    await settle(); flushFrames();
    expect(mapOf().style.display).toBe('');
  });

  it('短文档自动收起：内容未溢出时三种形态一致地只收地图，菜单里「缩略图」仍为勾选（真值表第三行；FR-008）', async () => {
    vi.mocked(settingsLoad).mockResolvedValue({ ...SOURCE_MODE_SETTINGS, minimapAutoHideShort: true } as never);
    await openMarkdown();
    // 内容未溢出：源码编辑面与渲染面的滚动高度替身都小于视口
    shell.edit.railScroll.height = 200;
    pm.scroll.height = 200;
    flushFrames();
    expect(mapOf().style.display).toBe('none');
    expect(trackOf().style.display).toBe('');
    shell.actions.run('view.mdPreview');
    await settle(); flushFrames();
    expect(mapOf().style.display).toBe('none');
    expect(trackOf().style.display).toBe('');
    shell.actions.run('view.mdWysiwyg');
    await settle(); flushFrames();
    expect(mapOf().style.display).toBe('none');
    expect(trackOf().style.display).toBe('');
    expect(required(shell.actions.get('view.minimap')).checked?.()).toBe(true);
    // 内容溢出后地图恢复显示
    pm.scroll.height = 2000;
    required(required(pm.surface).onScroll)(); flushFrames();
    expect(mapOf().style.display).toBe('');
  });

  it('设置里缩略图本就关闭时打开文件，源码编辑面仍有滚动条', async () => {
    vi.mocked(settingsLoad).mockResolvedValue({ ...SOURCE_MODE_SETTINGS, showMinimap: false } as never);
    await openMarkdown();
    expect(rail().style.display).toBe('');
    expect(rail().querySelectorAll('.vscroll')).toHaveLength(1);
    expect(trackOf().style.display).toBe('');
    expect(mapOf().style.display).toBe('none');
  });
});

describe('US4 切换形态、标签与视图时右轨始终属于当前视图', () => {
  it('切到不实现协议的视图后右轨隐藏且无子节点（I3、I4）', async () => {
    await openMarkdown();
    shell.actions.run('view.mdPreview');
    await settle();
    expect(rail().style.display).toBe('');
    // 图片视图不实现右轨协议：没有名单，它自然不使用右轨
    shell.store.open({ path: 'C:\\a.png', route: 'image', language: null, scroll: 0 });
    await settle();
    expect(shell.getRailOwner()).toBeNull();
    expect(rail().style.display).toBe('none');
    expect(rail().childElementCount).toBe(0);
  });

  it('被更新的挂载意图作废的源码编辑面，其迟到的 onReady 不占有右轨（FR-014、FR-015）', async () => {
    shell.deferReady = true;
    await openMarkdown();
    const late = shell.edit;
    const lateReady = required(shell.pendingReady.shift());
    shell.deferReady = false;
    shell.cli(['C:\\two.md']);
    await settle();
    expect(late.destroyed).toBe(true);
    expect(shell.getRailOwner()).toEqual({ kind: 'source', path: 'C:\\two.md' });
    const track = rail().querySelector('.vscroll');
    lateReady(); // 迟到的就绪回调
    await settle();
    expect(shell.getRailOwner()).toEqual({ kind: 'source', path: 'C:\\two.md' });
    expect(rail().querySelector('.vscroll')).toBe(track);
    expect(rail().querySelectorAll('.vscroll')).toHaveLength(1);
  });

  it('快速连续切换三种形态后占有者只属于最终形态（FR-014）', async () => {
    await openMarkdown();
    shell.actions.run('view.mdPreview');
    shell.actions.run('view.mdSource');
    shell.actions.run('view.mdWysiwyg');
    // 终态是即时渲染：要等按需加载的 PM 内核落地，用套件的模块加载等待预算（只放宽预算、不放宽判据）
    await vi.waitFor(() => {
      flushFrames();
      expect(shell.getMode()).toBe('wysiwyg');
      expect(shell.getRailOwner()).toEqual({ kind: 'pm', path: 'C:\\doc.md' });
    }, { timeout: MODULE_LOAD_WAIT_MS });
    expect(rail().querySelectorAll('.vscroll')).toHaveLength(1);
    expect(rail().querySelectorAll('.minimap')).toHaveLength(1);
    expect(document.querySelectorAll('.vscroll')).toHaveLength(1);
  });

  it('内容超出一屏时每个稳定状态下恰好一条竖向滚动条', async () => {
    await openMarkdown();
    expect(document.querySelectorAll('.vscroll')).toHaveLength(1);
    shell.actions.run('view.mdPreview');
    await settleDeep(); flushFrames();
    expect(document.querySelectorAll('.vscroll')).toHaveLength(1);
    shell.actions.run('view.mdWysiwyg');
    await settleDeep(); flushFrames();
    expect(document.querySelectorAll('.vscroll')).toHaveLength(1);
    shell.actions.run('view.mdSource');
    await settleDeep(); flushFrames();
    expect(document.querySelectorAll('.vscroll')).toHaveLength(1);
  });
});

describe('US5 新增文本类视图只实现一个方法就自动获得右轨', () => {
  it('换一个只实现 railAdapter() 与最小生命周期的源码编辑面替身，不改动任何壳层代码，右轨自动归它（FR-019、FR-020）', async () => {
    class MinimalEditView {
      filePath: string | null;
      opts: ShellEditOptions;
      destroyed = false;
      constructor(_host: unknown, opts: ShellEditOptions) { this.filePath = opts.path; this.opts = opts; queueMicrotask(() => opts.onReady?.()); }
      // 唯一与右轨有关的代码：提供数据
      railAdapter() {
        if (this.destroyed) return null;
        return { scrollTop: () => 0, scrollHeight: () => 3000, clientHeight: () => 600, scrollTo: () => {}, totalLines: () => 10, lineText: () => 'x' };
      }
      goToLine = vi.fn(); focus() {} setFontSize() {} setWrap() {} setLanguage() {}
      setReadOnly = vi.fn(); openFindBar = vi.fn(); openReplace = vi.fn();
      captureScrollAnchor = vi.fn(() => undefined); restoreScrollAnchor = vi.fn();
      getContent() { return 'x'; }
      snapshotContent = vi.fn(async () => 'x'); contentRevision() { return 0; } contentSizeHint() { return 1; }
      async save() { return true; }
      destroy() { this.destroyed = true; }
    }
    shell.EditViewImpl = MinimalEditView;
    await openMarkdown();
    expect(shell.edit).toBeInstanceOf(MinimalEditView);
    expect(shell.getRailOwner()).toEqual({ kind: 'source', path: 'C:\\doc.md' });
    expect(rail().style.display).toBe('');
    expect(rail().querySelectorAll('.vscroll')).toHaveLength(1);
    expect(rail().querySelectorAll('.minimap')).toHaveLength(1);
  });

  it('打开未知扩展名的文本文件（notes.zz）时源码编辑面照常占有右轨', async () => {
    await openMarkdown();
    shell.cli(['C:\\notes.zz']);
    await settle();
    expect(shell.getRailOwner()).toEqual({ kind: 'source', path: 'C:\\notes.zz' });
    expect(rail().style.display).toBe('');
    expect(rail().querySelectorAll('.vscroll')).toHaveLength(1);
  });
});
