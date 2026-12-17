// @vitest-environment jsdom
// 010 US5 T043 / SC-006：同一活动滚动容器的帧分发者。
// 记录同一帧内多次滚动事件的帧号、标题几何读取次数（同帧 ≤1 次）、大纲离屏回调与
// park/restore 后的订阅数；用真实壳层夹具 + PM 面替身，不依赖原生窗口。
import { required } from './required';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type KernelDouble = { mode: string; dirty: boolean; editable: boolean; getMarkdown(): string; destroy(): void; setMode(mode: string): void; setReadOnly(value: boolean): void };

const frames: FrameRequestCallback[] = [];
const flushFrames = (): void => { while (frames.length) required(frames.shift())(0); };

/** PM 面替身：几何读取全部计数，标题数量足以触发大纲窗口化。 */
const pm = vi.hoisted(() => ({
  surface: null as null | { onScroll: (() => void) | null; scrollToHeading(): boolean },
  scroll: { top: 0, height: 40000, viewport: 600 },
  geometryReads: 0,
  headingReads: 0,
  heading: 11,
  headCount: 240,
  heads: Array.from({ length: 240 }, (_, i) => ({ level: (i % 3) + 1, text: '标题 ' + (i + 1), id: 'h' + i, position: i * 10 })),
}));

vi.mock('../src/markdown-view/pm/view', () => ({
  createMarkdownKernel: vi.fn((options: { mode: string }) => ({
    dirty: false, mode: options.mode, revision: 0, editable: options.mode === 'wysiwyg',
    getMarkdown: () => 'hello', destroy: vi.fn(), setMode: vi.fn(), setReadOnly: vi.fn(),
    /** 文档替身：sizeHint 读 content.size，壳层挂载后扫描远程图片提示走 descendants（空文档 = 无远程图） */
    state: { doc: { descendants() {}, content: { size: 5 } } }, view: undefined,
  })),
  MarkdownSurface: class {
    onScroll: (() => void) | null = null;
    constructor(readonly host: HTMLElement, readonly path: string, readonly kernel: KernelDouble) { pm.surface = this; }
    get isDirty() { return this.kernel.dirty; }
    get isReadOnly() { return !this.kernel.editable; }
    get needle() { return ''; }
    getContent() { return this.kernel.getMarkdown(); }
    sourceAnchorLine() { return 1; }
    scrollToSourceLine(): void {}
    headings() { return pm.heads.slice(0, pm.headCount); }
    currentHeadingIndex() { pm.headingReads += 1; return pm.heading; }
    scrollToHeading = vi.fn(() => true);
    outline() { return this.headings().map((h, i) => ({ key: i, name: h.text, level: h.level })); }
    revealOutline(): void {}
    runFormat(): boolean { return true; }
    setMode = vi.fn(); setReadOnly = vi.fn(); openFindBar = vi.fn(); findStep = vi.fn(); destroy = vi.fn();
    /** 帧分发者一帧读一次：位置 / 视口 / 窗口范围 / 当前标题几何都在这里读全。 */
    scrollFrameGeometry() {
      pm.geometryReads += 1;
      return {
        scrollTop: pm.scroll.top, scrollHeight: pm.scroll.height, viewport: pm.scroll.viewport,
        range: { from: 0, to: 8 }, heading: this.currentHeadingIndex(),
      };
    }
    railAdapter() {
      return {
        scrollTop: () => pm.scroll.top, scrollHeight: () => pm.scroll.height, clientHeight: () => pm.scroll.viewport,
        scrollTo: () => {}, totalLines: () => pm.headCount, lineText: () => '',
      };
    }
  },
}));

import { shell, settle, startShell } from './shell-behavior-harness';
import { openFile } from '../src/common/ipc';
import { Minimap } from '../src/text-view/minimap';

const bridge = shell;
const MD = 'C:\\doc.md';
const TXT = 'C:\\note.txt';
const surface = () => required(pm.surface);
const frameStats = () => required(bridge.scrollFrames);
const sidebarScroller = (): HTMLElement => required(document.querySelector<HTMLElement>('.sidebar-body'));
/** 打开大纲面板（侧栏切到大纲页并渲染标题树）。 */
async function showOutline(): Promise<void> {
  if (!document.querySelector('.sym-list')) shell.actions.run('view.outline');
  await settle();
}
async function openMarkdownPreview(): Promise<void> {
  shell.cli([MD]);
  await settle();
  shell.actions.run('view.mdPreview');
  await settle();
  flushFrames();
  await settle();
}
async function openTextTab(): Promise<void> {
  shell.cli([TXT]);
  await settle();
  flushFrames();
}

beforeEach(() => {
  frames.length = 0;
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => { frames.push(callback); return frames.length; });
  vi.stubGlobal('cancelAnimationFrame', vi.fn());
  pm.surface = null;
  pm.scroll.top = 0; pm.scroll.height = 40000; pm.scroll.viewport = 600;
  pm.geometryReads = 0; pm.headingReads = 0; pm.heading = 11; pm.headCount = 240;
  vi.mocked(openFile).mockImplementation(async path => ({
    path, len: 10, modifiedMs: 100, route: 'text', language: path.endsWith('.md') ? 'Markdown' : null, readonly: false, binary: false,
  }));
});
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('同一活动容器的单帧分发', () => {
  it('同一帧内多次滚动事件只分发一次；位置、窗口范围与当前标题几何一帧各读一次', async () => {
    await startShell({ rail: true });
    await openMarkdownPreview();
    await showOutline();
    flushFrames();
    const stats = frameStats();
    const before = { frames: stats.frameCount, geometry: pm.geometryReads, heading: pm.headingReads };
    const sync = vi.spyOn(Minimap.prototype, 'sync');
    const position = (): string => document.querySelector<HTMLElement>('.st-cell.mono[aria-label]')?.textContent ?? '';

    required(surface().onScroll)();
    required(surface().onScroll)();
    required(surface().onScroll)();
    // 事件只标脏：一次申请一帧，且帧内还没读几何
    expect(frames).toHaveLength(1);
    expect(stats.frameCount).toBe(before.frames);
    expect(pm.geometryReads).toBe(before.geometry);
    expect(sync).not.toHaveBeenCalled();

    flushFrames();
    expect(stats.frameCount).toBe(before.frames + 1);
    expect(pm.geometryReads - before.geometry).toBe(1); // 一帧只读一次整帧几何
    expect(pm.headingReads - before.heading).toBe(1); // SC-006：标题几何同帧 ≤1 次
    expect(sync).toHaveBeenCalledTimes(1); // 右轨在同一帧内同步一次
    expect(position()).toContain('12'); // 状态栏位置格用同一份快照的标题序号
  });

  it('再滚一帧仍只读一次：连续滚动不累积重复测量，右轨每帧只同步一次', async () => {
    await startShell({ rail: true });
    await openMarkdownPreview();
    await showOutline();
    flushFrames();
    const stats = frameStats();
    const sync = vi.spyOn(Minimap.prototype, 'sync');
    for (let f = 0; f < 3; f++) {
      pm.scroll.top += 100;
      required(surface().onScroll)(); required(surface().onScroll)();
      const reads = pm.headingReads;
      flushFrames();
      expect(pm.headingReads - reads).toBe(1);
    }
    expect(stats.frameCount).toBeGreaterThanOrEqual(3);
    expect(sync).toHaveBeenCalledTimes(3);
  });
});

describe('大纲：挂载窗口、离屏回调与重挂基线', () => {
  it('只挂载可见窗口的行（离屏行没有 DOM 与监听），滚动经帧合并后一次重绘推进窗口', async () => {
    await startShell({ rail: true });
    await openMarkdownPreview();
    await showOutline();
    flushFrames();
    const total = pm.headCount;
    const mounted = (): HTMLElement[] => [...document.querySelectorAll<HTMLElement>('.sym-list .sym-item')];
    expect(mounted().length).toBeGreaterThan(0);
    expect(mounted().length).toBeLessThan(total); // 离屏标题不建 DOM（没有可触发的回调）
    expect(Math.max(...mounted().map(el => Number(el.dataset.index)))).toBeLessThan(total - 1);

    // 侧栏滚动容器在一次帧内被读一次 scrollTop：3 个事件只重绘一次
    const scroller = sidebarScroller();
    let scrollTopReads = 0;
    let top = 0;
    Object.defineProperty(scroller, 'scrollTop', { configurable: true, get: () => { scrollTopReads += 1; return top; }, set: v => { top = v; } });
    Object.defineProperty(scroller, 'clientHeight', { configurable: true, value: 240 });
    flushFrames();
    const readsBefore = scrollTopReads;
    top = 2400;
    scroller.dispatchEvent(new Event('scroll'));
    scroller.dispatchEvent(new Event('scroll'));
    scroller.dispatchEvent(new Event('scroll'));
    flushFrames();
    expect(scrollTopReads - readsBefore).toBe(1); // 同一帧只读一次滚动几何
    expect(Math.min(...mounted().map(el => Number(el.dataset.index)))).toBeGreaterThan(0); // 窗口已推进

    // 点击委托只在活动容器上：点挂载窗口内的行回调一次，且参数是该行的标题序号
    const row = mounted()[2];
    row.click();
    expect(surface().scrollToHeading).toHaveBeenCalledExactlyOnceWith(Number(row.dataset.index));
  });

  it('park / restore：订阅数与右轨租约回到基线，旧视图的帧票据不影响新视图', async () => {
    await startShell({ rail: true });
    await openMarkdownPreview();
    await showOutline();
    flushFrames();
    const stats = frameStats();
    const baseline = stats.subscriberCount;
    const rail = required(document.getElementById('editorRail'));
    expect(stats.subscriberCount).toBe(1);
    expect(stats.hasSource).toBe(true);
    expect(rail.querySelectorAll('.vscroll')).toHaveLength(1);

    // 旧视图申请一帧后立刻切走：切走后旧面的几何不再被读（旧票据只作用于当时的活动容器）
    const oldSurface = surface();
    required(oldSurface.onScroll)();
    await openTextTab();
    expect(pm.surface).toBe(oldSurface);
    const headingAfterSwitch = pm.headingReads;
    flushFrames();
    expect(pm.headingReads).toBe(headingAfterSwitch); // 旧票据不读旧面（PM 已卸载）
    expect(stats.subscriberCount).toBe(baseline);
    expect(rail.querySelectorAll('.vscroll')).toHaveLength(1);

    // 切回 Markdown 并重新挂大纲：订阅数仍为基线，不叠监听
    shell.store.activate(shell.store.tabs.findIndex((tab: { path: string }) => tab.path === MD));
    await settle();
    flushFrames();
    await showOutline();
    flushFrames();
    expect(stats.subscriberCount).toBe(baseline);
    expect(rail.querySelectorAll('.vscroll')).toHaveLength(1);
    expect(document.querySelectorAll('.sym-list').length).toBe(1);
  });
});
