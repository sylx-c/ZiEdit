// @vitest-environment jsdom
// 010 US4：列标尺按「当前活动描述的等宽列目标 + 设置」绑定（contracts/workbench.md 的能力矩阵；
// contracts/navigation.md「滚动帧与标尺」）。两层：标尺模块的决策矩阵直测（全部视图形态），
// 以及壳层真实路由下的接线（源码面 / 渲染面 / 空态 / 尾随台 / 缩略图开关）。
// 右轨与标尺的同步都按 rAF 合并；这里把 requestAnimationFrame 换成可手动放帧的替身，不用假定时器。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Settings } from '../src/common/ipc';
import type { WorkbenchViewContract, WorkbenchViewProviders } from '../src/shell/view-capabilities';

const pm = vi.hoisted(() => ({
  MarkdownSurface: vi.fn(),
  surface: null as null | Record<string, any>,
  scroll: { top: 0, height: 2000, viewport: 600 },
}));

vi.mock('../src/markdown-view/pm/view', () => ({
  // 与右轨归属用例同款的最小渲染面替身：实现右轨协议，但不提供列标尺目标（渲染面不是等宽文本）
  createMarkdownKernel: vi.fn((options: { mode: string; inheritedDirty?: boolean; readOnly?: boolean }) => {
    const kernel = {
      dirty: options.inheritedDirty === true, mode: options.mode, revision: 0,
      editable: options.mode === 'wysiwyg' && options.readOnly !== true,
      getMarkdown: () => 'hello', destroy: vi.fn(),
      setMode: vi.fn((m: string) => { kernel.mode = m; kernel.editable = m === 'wysiwyg' && !kernel.readOnly; }),
      setReadOnly: vi.fn((r: boolean) => { kernel.readOnly = r; kernel.editable = kernel.mode === 'wysiwyg' && !r; }),
      readOnly: options.readOnly === true,
    };
    return kernel;
  }),
  MarkdownSurface: pm.MarkdownSurface,
}));

import { EditorState } from '@codemirror/state';
import { shell, startShell, settle, type ShellEditDouble } from './shell-behavior-harness';
import { openFile, settingsLoad } from '../src/common/ipc';
import { createRuler } from '../src/shell/ruler';

const frames: FrameRequestCallback[] = [];
/** 放帧：执行排队的一次重绘 / 同步 */
function flushFrames(): void { while (frames.length) frames.shift()!(0); }

/** 本文件的场景都从 Markdown 的源码编辑面出发：已有 Markdown 文件出厂默认进渲染预览，
 *  这里按用户可选的偏好把默认形态设为源码（迁移标记一并给出，启动迁移不会改动它）。 */
const SOURCE_MODE_SETTINGS = { mdDefaultMode: 'source', mdDefaultModeMigrated: true } as never;

beforeEach(() => {
  frames.length = 0;
  vi.mocked(settingsLoad).mockResolvedValue(SOURCE_MODE_SETTINGS);
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => { frames.push(callback); return frames.length; });
  vi.stubGlobal('cancelAnimationFrame', vi.fn());
  shell.deferReady = false;
  shell.pendingReady.length = 0;
  shell.EditViewImpl = null;
  shell.edit = null as unknown as ShellEditDouble; // 用例间隔离：清掉最近登记的编辑面替身（与夹具自身的初值同法）
  pm.surface = null;
  pm.scroll.top = 0; pm.scroll.height = 2000; pm.scroll.viewport = 600;
  pm.MarkdownSurface.mockReset();
  pm.MarkdownSurface.mockImplementation(function (_host: HTMLElement, path: string, kernel: any) {
    const adapter = {
      scrollTop: () => pm.scroll.top, scrollHeight: () => pm.scroll.height, clientHeight: () => pm.scroll.viewport,
      scrollTo: (y: number) => { pm.scroll.top = y; }, totalLines: () => 1, lineText: () => undefined,
    };
    const surface = {
      path, kernel, onScroll: null as null | (() => void),
      get isDirty() { return kernel.dirty; }, get isReadOnly() { return !kernel.editable; }, get needle() { return ''; },
      getContent: () => kernel.getMarkdown(), headings: () => [],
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

/** 与 index.html 同构的编辑器列：标尺整行在视口行（正文 + 右轨）之上 */
const RULER = '<div class="ruler"><div class="ruler-marks" id="rulerMarks"></div></div>';
const SKELETON = '<div class="editor-col" id="editorCol"><div class="conflict-slot" id="conflictSlot"></div>' + RULER
  + '<div class="editor-body" id="editorBody"><div class="view" id="viewarea"></div><div class="editor-rail" id="editorRail"></div></div></div>';

/** 滚动容器替身：横向偏移与视口宽可控（jsdom 没有布局） */
function scroller(left = 0, width = 600): HTMLElement {
  const el = document.createElement('div');
  Object.defineProperties(el, {
    scrollLeft: { value: left, writable: true, configurable: true },
    clientWidth: { value: width, configurable: true },
  });
  return el;
}
const scrollBy = (el: HTMLElement, left: number): void => {
  Object.defineProperty(el, 'scrollLeft', { value: left, writable: true, configurable: true });
  el.dispatchEvent(new Event('scroll'));
};
/** 一份活动描述：有等宽列目标才带列标尺提供者，其余能力与标尺无关、省略 */
function contract(providers: WorkbenchViewProviders): WorkbenchViewContract {
  return { tabKey: 'k', instance: {}, epoch: 1, phase: 'active', released: false, providers };
}

/** 契约矩阵（contracts/workbench.md「全局右轨 / 列标尺」列）：只有文本 / 代码 / MD 源码与流式大文本有列标尺 */
const MATRIX = [
  { view: '空态', ruler: false },
  { view: '文本、代码、MD 源码', ruler: true },
  { view: '流式大文本', ruler: true },
  { view: 'Markdown 预览', ruler: false }, { view: '即时渲染', ruler: false },
  { view: '旧文档阅读版式', ruler: false },
  { view: 'CSV/TSV 表格', ruler: false }, { view: 'Excel', ruler: false },
  { view: 'Word 富预览', ruler: false }, { view: 'PDF', ruler: false }, { view: '图片', ruler: false },
  { view: 'PPTX 幻灯片', ruler: false },
  { view: '磁盘双文件对比', ruler: false }, { view: '冲突快照对比', ruler: false },
  { view: '日志尾随台', ruler: false },
] as const;

/** 标尺模块的最小接线：目标读自一份可变的活动描述，文本查看面的滚动容器按需提供 */
function rig(options: { showRuler?: boolean; columnMarkers?: number[] } = {}) {
  document.body.innerHTML = SKELETON;
  let current: WorkbenchViewContract | null = null;
  let textView: HTMLElement | null = null;
  const settings = { showRuler: true, columnMarkers: [], ...options } as Settings;
  const ui = createRuler({
    viewarea: document.getElementById('viewarea')!,
    settings,
    rulerTarget: () => current?.providers.ruler?.target ?? null,
    markerScroller: () => textView,
    markerOverlay: null,
  });
  const ruler = document.querySelector<HTMLElement>('.ruler')!;
  const marks = document.getElementById('rulerMarks')!;
  const rail = document.getElementById('editorRail')!;
  return {
    ui, settings, ruler, marks, rail,
    cells: () => marks.querySelectorAll('.ruler-cell').length,
    show: (target: HTMLElement | null, extra: WorkbenchViewProviders = {}) => {
      current = contract({ ...extra, ...(target ? { ruler: { target } } : {}) });
      ui.applyRulerVisible(); flushFrames();
    },
    /** 有提供者但目标未就绪（内核未建）：返回「目标就绪」入口，调用后重新对账 */
    showPending: () => {
      let pending: HTMLElement | null = null;
      current = contract({ ruler: { get target() { return pending; } } });
      ui.applyRulerVisible(); flushFrames();
      return (el: HTMLElement) => { pending = el; ui.applyRulerVisible(); flushFrames(); };
    },
    hide: () => { current = null; ui.applyRulerVisible(); flushFrames(); },
    asTextView: (el: HTMLElement | null) => { textView = el; ui.updateMarkers(); flushFrames(); },
  };
}

describe('US4 列标尺决策矩阵：有等宽列目标且设置开启才占整行', () => {
  it.each(MATRIX)('$view：按活动描述与设置显隐，右轨同步按有无标尺计几何', ({ view, ruler }) => {
    const r = rig();
    r.show(ruler ? scroller() : null);
    if (ruler) {
      expect(r.ruler.style.display, view).toBe('');
      expect(r.ui.target(), view).not.toBeNull();
      expect(r.cells(), view).toBeGreaterThan(0);
      expect(r.rail.classList.contains('no-ruler'), view).toBe(false);
    } else {
      expect(r.ruler.style.display, view).toBe('none');
      expect(r.ui.target(), view).toBeNull();
      expect(r.marks.children, view).toHaveLength(0);
      expect(r.rail.classList.contains('no-ruler'), view).toBe(true);
    }
    // 设置开关：关闭即收起并撤销绑定；重新开启按目标恢复
    r.settings.showRuler = false; r.ui.applyRulerVisible();
    expect(r.ruler.style.display, view).toBe('none');
    expect(r.ui.target(), view).toBeNull();
    expect(r.rail.classList.contains('no-ruler'), view).toBe(true);
    r.settings.showRuler = true; r.ui.applyRulerVisible();
    expect(r.ruler.style.display, view).toBe(ruler ? '' : 'none');
    expect(r.rail.classList.contains('no-ruler'), view).toBe(!ruler);
  });

  it('有提供者但目标未就绪（内核未建）时收起；目标就绪后同一份描述下重新对账即占行', () => {
    const r = rig();
    const ready = r.showPending();
    expect(r.ruler.style.display).toBe('none');
    expect(r.rail.classList.contains('no-ruler')).toBe(true);
    const target = scroller();
    ready(target);
    expect(r.ruler.style.display).toBe('');
    expect(r.ui.target()).toBe(target);
    expect(r.cells()).toBeGreaterThan(0);
    expect(r.rail.classList.contains('no-ruler')).toBe(false);
  });

  it('流式替身：带列标尺提供者的活动描述一接入就绑定到它的滚动容器，刻度随其横向滚动', () => {
    const r = rig();
    const stream = scroller();
    r.show(stream, { context: () => [] });
    expect(r.ui.target()).toBe(stream);
    expect(r.cells()).toBe(10); // 视口 600 / 格宽 80（jsdom 无布局，取兜底格宽）：0…90 共十格
    scrollBy(stream, 160);
    expect(frames).toHaveLength(1); // 滚动先标脏，帧内集中重绘
    expect(r.marks.style.transform).toBe('translateX(0px)'); // 放帧前刻度尚未动
    flushFrames();
    expect(r.marks.style.transform).toBe('translateX(-160px)');
    expect((r.marks.querySelector('.ruler-label')!.textContent)).toBe('20'); // 首格随偏移前进两格
  });

  it('切换到另一等宽面：旧目标的滚动监听撤销，刻度跟随新目标', () => {
    const r = rig();
    const a = scroller(); const b = scroller();
    r.show(a);
    scrollBy(a, 80); flushFrames();
    expect(r.marks.style.transform).toBe('translateX(-80px)');
    r.show(b);
    expect(r.ui.target()).toBe(b);
    expect(r.marks.style.transform).toBe('translateX(0px)');
    // 旧目标再滚动：既不排队重绘，也不动刻度
    scrollBy(a, 240); flushFrames();
    expect(frames).toHaveLength(0);
    expect(r.marks.style.transform).toBe('translateX(0px)');
    scrollBy(b, 160); flushFrames();
    expect(r.marks.style.transform).toBe('translateX(-160px)');
  });

  it('收起整行（切换到非等宽面 / 关闭标签）撤销监听并清空刻度；重新开启重新生成', () => {
    const r = rig();
    const a = scroller();
    r.show(a);
    const count = r.cells();
    r.hide();
    expect(r.ruler.style.display).toBe('none');
    expect(r.ui.target()).toBeNull();
    expect(r.marks.children).toHaveLength(0);
    scrollBy(a, 320); flushFrames();
    expect(frames).toHaveLength(0);
    expect(r.marks.style.transform).toBe('');
    r.show(a);
    expect(r.cells()).toBe(count);
  });

  it('同一目标重复对账不重建刻度；字号 / 列标记变更经 updateMarkers 在同一目标上重绘，不叠加', () => {
    const r = rig();
    const a = scroller();
    r.show(a);
    const first = r.marks.firstElementChild;
    const count = r.cells();
    r.ui.applyRulerVisible(); r.ui.applyRulerVisible();
    expect(r.marks.firstElementChild).toBe(first);
    r.settings.columnMarkers = [40];
    r.ui.updateMarkers(); flushFrames();
    expect(r.cells()).toBe(count);
    expect(r.marks.querySelectorAll('.ruler-marker')).toHaveLength(1);
    expect(r.ui.target()).toBe(a);
  });

  it('列标记覆盖层画在等宽滚动容器（流式查看面同源）上并随其横向滚动；离开即移除', () => {
    const r = rig({ columnMarkers: [40, 80] });
    const text = scroller();
    r.asTextView(text);
    const overlay = document.querySelector<HTMLElement>('#viewarea > .cm-markers');
    expect(overlay).not.toBeNull();
    expect(overlay!.querySelectorAll('.cm-marker-line')).toHaveLength(2);
    scrollBy(text, 48); flushFrames();
    // 刻度容器是脚本建出的 div：按 HTMLElement 读变换（jsdom 恒成立）
    const firstRow = overlay!.firstElementChild as HTMLElement;
    expect(firstRow.style.transform).toBe('translateX(-48px)');
    r.asTextView(null);
    expect(document.querySelector('.cm-markers')).toBeNull();
    scrollBy(text, 96); flushFrames();
    expect(document.querySelector('.cm-markers')).toBeNull();
  });
});

/** 每次构造都登记，便于按路径找回「当前活动」的那个实例（切回标签可能是暂存恢复，也可能重挂） */
const instances: RulerEditView[] = [];
/** 源码编辑面替身：构造即「内核就绪」，滚动容器是真实元素（与产品里 CM 的 scrollDOM 同位） */
class RulerEditView {
  filePath: string | null; opts: any; destroyed = false;
  /** 真实的编辑器状态：切走时路由要为源码面留缓冲快照（与产品同口径） */
  view = { scrollDOM: document.createElement('div'), state: EditorState.create({ doc: 'edited' }), requestMeasure() {} };
  railScroll = { top: 0, height: 2000, viewport: 600 };
  constructor(host: unknown, opts: any) {
    this.filePath = opts.path; this.opts = opts;
    (host as HTMLElement).appendChild(this.view.scrollDOM);
    instances.push(this);
    queueMicrotask(() => opts.onReady?.());
  }
  railAdapter() {
    if (this.destroyed) return null;
    const s = this.railScroll;
    return { scrollTop: () => s.top, scrollHeight: () => s.height, clientHeight: () => s.viewport, scrollTo: (y: number) => { s.top = y; }, totalLines: () => 100, lineText: () => 'text' };
  }
  goToLine = vi.fn(); focus() {} setFontSize() {} setWrap() {} setLanguage() {} setReadOnly = vi.fn();
  openFindBar = vi.fn(); openReplace = vi.fn(); captureScrollAnchor = vi.fn(() => undefined); restoreScrollAnchor = vi.fn();
  getContent() { return 'edited'; } snapshotContent = vi.fn(async () => 'edited'); contentRevision() { return 0; } contentSizeHint() { return 1; }
  async save() { return true; }
  destroy() { this.destroyed = true; }
}
const live = (path: string): RulerEditView => [...instances].reverse().find(v => v.filePath === path && !v.destroyed)!;

const rail = (): HTMLElement => document.getElementById('editorRail')!;
const ruler = (): HTMLElement => document.querySelector<HTMLElement>('.ruler')!;
const marks = (): HTMLElement => document.getElementById('rulerMarks')!;
/** 壳层测试骨架不含标尺行：按 index.html 的位置（视口行之上）补上后再打开文件 */
async function openWithRuler(files: string[]): Promise<void> {
  instances.length = 0;
  shell.EditViewImpl = RulerEditView;
  await startShell({ rail: true });
  document.getElementById('editorBody')!.insertAdjacentHTML('beforebegin', RULER);
  vi.mocked(openFile).mockImplementation(async path => ({ path, len: 10, modifiedMs: 100, route: 'text', language: path.endsWith('.md') ? 'Markdown' : null, readonly: false, binary: false }));
  shell.cli(files);
  await settle(); flushFrames();
}

describe('US4 壳层接线：源码面有列标尺，其余面收起整行', () => {
  it('打开源码文件：标尺绑定到编辑器的滚动容器并生成刻度，右轨按「有标尺」计几何', async () => {
    await openWithRuler(['C:\\doc.md']);
    expect(ruler().style.display).toBe('');
    expect(shell.getRulerTarget()).toBe(live('C:\\doc.md').view.scrollDOM);
    expect(marks().querySelectorAll('.ruler-cell').length).toBeGreaterThan(0);
    expect(rail().classList.contains('no-ruler')).toBe(false);
    expect(shell.actions.get('view.toggleRuler')!.checked?.()).toBe(true);
  });

  it('设置开关：关闭即收起整行并撤销监听；重新开启重新绑定到当前滚动容器', async () => {
    await openWithRuler(['C:\\doc.md']);
    const target = live('C:\\doc.md').view.scrollDOM;
    scrollBy(target, 120); flushFrames();
    expect(marks().style.transform).toBe('translateX(-120px)');
    shell.actions.run('view.toggleRuler'); await settle(); flushFrames();
    expect(ruler().style.display).toBe('none');
    expect(shell.getRulerTarget()).toBeNull();
    expect(marks().children).toHaveLength(0);
    expect(rail().classList.contains('no-ruler')).toBe(true);
    scrollBy(target, 240);
    expect(frames).toHaveLength(0); // 旧目标的滚动监听已撤销：不排队重绘
    expect(marks().style.transform).toBe('');
    shell.actions.run('view.toggleRuler'); await settle();
    expect(ruler().style.display).toBe('');
    expect(shell.getRulerTarget()).toBe(target);
    expect(marks().querySelectorAll('.ruler-cell').length).toBeGreaterThan(0);
    expect(rail().classList.contains('no-ruler')).toBe(false);
  });

  it('切到渲染预览 / 即时渲染：收起整行，旧滚动容器不再驱动刻度；切回源码重新绑定', async () => {
    await openWithRuler(['C:\\doc.md']);
    const source = live('C:\\doc.md').view.scrollDOM;
    expect(shell.getRulerTarget()).toBe(source);
    shell.actions.run('view.mdPreview'); await settle(); flushFrames();
    expect(shell.getMode()).toBe('md');
    expect(ruler().style.display).toBe('none');
    expect(shell.getRulerTarget()).toBeNull();
    expect(rail().classList.contains('no-ruler')).toBe(true);
    scrollBy(source, 200);
    expect(frames).toHaveLength(0); // 源码面的滚动容器不再驱动刻度
    shell.actions.run('view.mdWysiwyg'); await settle(); flushFrames();
    expect(ruler().style.display).toBe('none');
    expect(rail().classList.contains('no-ruler')).toBe(true);
    shell.actions.run('view.mdSource'); await settle(); flushFrames();
    expect(ruler().style.display).toBe('');
    expect(shell.getRulerTarget()).toBe(live('C:\\doc.md').view.scrollDOM);
    expect(rail().classList.contains('no-ruler')).toBe(false);
  });

  it('源码编辑面同样画列标记竖线：随其横向滚动平移，切到渲染面即移除', async () => {
    await openWithRuler(['C:\\doc.md']);
    shell.setSettings({ ...shell.getSettings(), columnMarkers: [40, 80] });
    expect(document.querySelector('.cm-markers')).toBeNull();
    shell.actions.run('view.mdPreview'); await settle(); flushFrames();
    shell.actions.run('view.mdSource'); await settle(); flushFrames();
    const overlay = document.querySelector<HTMLElement>('#viewarea > .cm-markers');
    expect(overlay).not.toBeNull();
    expect(overlay!.querySelectorAll('.cm-marker-line')).toHaveLength(2);
    const source = live('C:\\doc.md').view.scrollDOM;
    scrollBy(source, 30); flushFrames();
    // 刻度容器是脚本建出的 div：按 HTMLElement 读变换（jsdom 恒成立）
    const firstRow = overlay!.firstElementChild as HTMLElement;
    expect(firstRow.style.transform).toBe('translateX(-30px)');
    shell.actions.run('view.mdPreview'); await settle(); flushFrames();
    expect(document.querySelector('.cm-markers')).toBeNull();
  });

  it('切标签：标尺始终跟随当前活动标签的源码面', async () => {
    await openWithRuler(['C:\\doc.md']);
    const first = shell.getRulerTarget();
    shell.cli(['C:\\two.md']); await settle(); flushFrames();
    const second = live('C:\\two.md').view.scrollDOM;
    expect(shell.getRulerTarget()).toBe(second);
    expect(second).not.toBe(first);
    scrollBy(second, 80); flushFrames();
    expect(marks().style.transform).toBe('translateX(-80px)');
    shell.cli(['C:\\doc.md']); await settle(); flushFrames();
    expect(shell.getRulerTarget()).toBe(live('C:\\doc.md').view.scrollDOM);
    expect(ruler().style.display).toBe('');
  });

  it('关闭全部标签（空态）：收起整行，右轨按无标尺计', async () => {
    await openWithRuler(['C:\\doc.md']);
    expect(ruler().style.display).toBe('');
    while (shell.store.tabs.length) shell.store.close(shell.store.activeIndex);
    await settle(); flushFrames();
    expect(ruler().style.display).toBe('none');
    expect(shell.getRulerTarget()).toBeNull();
    expect(marks().children).toHaveLength(0);
    expect(rail().classList.contains('no-ruler')).toBe(true);
    expect(rail().style.display).toBe('none');
  });

  it('尾随台不提供列标尺目标：收起整行', async () => {
    await openWithRuler(['C:\\doc.md']);
    shell.store.open({ path: 'tail://', route: 'text', language: null, scroll: 0, bookmarks: [] });
    await settle(); flushFrames();
    expect(ruler().style.display).toBe('none');
    expect(shell.getRulerTarget()).toBeNull();
    expect(rail().classList.contains('no-ruler')).toBe(true);
  });

  it('仅保留滚动条：关闭缩略图后标尺不受影响；标尺开关不改变滚动条拇指的轨顶行程', async () => {
    await openWithRuler(['C:\\doc.md']);
    const target = shell.getRulerTarget();
    live('C:\\doc.md').railScroll.height = 400; // 内容未溢出：没有可滚动的距离，滑块不显示
    shell.actions.run('view.minimap'); await settle(); flushFrames();
    const track = rail().querySelector<HTMLElement>('.vscroll')!;
    Object.defineProperty(track, 'clientHeight', { value: 600, configurable: true });
    const thumb = track.querySelector<HTMLElement>('.vs-thumb')!;
    expect(rail().querySelector<HTMLElement>('.minimap')!.style.display).toBe('none');
    expect(track.style.display).toBe('');
    expect(ruler().style.display).toBe('');
    expect(shell.getRulerTarget()).toBe(target);
    expect(rail().classList.contains('no-ruler')).toBe(false);
    // 标尺关闭：滚动条保留；轨道自标尺底线起算，拇指行程不因标尺开关改变（010 US4：顶 inset 恒为 10）
    shell.actions.run('view.toggleRuler'); await settle(); flushFrames();
    expect(ruler().style.display).toBe('none');
    expect(track.style.display).toBe('');
    expect(rail().querySelector<HTMLElement>('.minimap')!.style.display).toBe('none');
    expect(rail().classList.contains('no-ruler')).toBe(true);
    expect(thumb.style.display).toBe('none');
    // 重新开启：标尺回归并重新绑定到同一滚动容器；拇指行程不变（轨道自标尺底线起算，顶 inset 恒为 10）
    shell.actions.run('view.toggleRuler'); await settle(); flushFrames();
    expect(ruler().style.display).toBe('');
    expect(shell.getRulerTarget()).toBe(target);
    expect(rail().classList.contains('no-ruler')).toBe(false);
    expect(track.style.display).toBe('');
    expect(thumb.style.display).toBe('none');
  });
});
