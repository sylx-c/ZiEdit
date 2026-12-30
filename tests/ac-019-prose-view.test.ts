// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ipc = vi.hoisted(() => ({
  docxLines: vi.fn(),
  fileStat: vi.fn(async () => ({ len: 10, modifiedMs: 1, isDir: false })),
  invoke: vi.fn(),
}));

vi.mock('../src/common/ipc', () => ({
  docxLines: ipc.docxLines,
  fileStat: ipc.fileStat,
  legacyOutline: (path: string) => ipc.invoke('legacy_outline', { path }),
}));
vi.mock('@tauri-apps/api/core', () => ({ invoke: ipc.invoke }));

import type { RailParticipant } from '../src/common/rail-surface';
import { TabStore } from '../src/common/state';
import type { ViewRoute } from '../src/common/ipc';
import { ProseView } from '../src/prose-view/view';
import { createRailHost } from '../src/shell/rail-host';

const PATH = 'C:\\docs\\legacy.doc';

function lines(from: number, to: number, total: number) {
  const out = [];
  for (let no = from; no <= Math.min(to, total); no++) {
    out.push({ no, text: no === 3 ? '第一章 总则' : no === 150 ? '远处标题' : `段落 ${no}` });
  }
  return { lines: out, total };
}

function host(): HTMLElement {
  const el = document.createElement('div');
  document.body.append(el);
  return el;
}

// ---- 右轨用例的几何与协议文档 ----
/** 每个段落的排版高度：等高段落，文档刻度的独立真值 = 段落数 × PITCH */
const PITCH = 40;
/** 阅读面视口高 */
const VIEWPORT = 600;
/** 轨顶内边距：无标尺的视图（.editor-rail.no-ruler）为 10 */
const INSET = 10;
const LONG = '中段' + '正文'.repeat(30);

/** 右轨协议文档：首段带缩进、第二段为空（换段）、第三段为标题、中段长、末段短 */
function paragraphText(no: number, total: number): string {
  if (no === 1) return '    首段缩进';
  if (no === 2) return '';
  if (no === 3) return '第一章 总则';
  if (no === total) return '尾段';
  if (no === total / 2) return LONG;
  return `段落 ${no}`;
}

function railDoc(total: number) {
  return async (_path: string, from: number, to: number) => {
    const out = [];
    for (let no = from; no <= Math.min(to, total); no++) out.push({ no, text: paragraphText(no, total) });
    return { lines: out, total };
  };
}

const outlineResult = (truncated = false) => ({
  headings: [{ line: 3, level: 1, text: '第一章 总则' }],
  source: 'style',
  truncated,
});

function rect(top: number, height: number): DOMRect {
  return { top, bottom: top + height, height, left: 0, right: 0, width: 0, x: 0, y: top, toJSON: () => ({}) } as DOMRect;
}

/** 几何替身：段落按 PITCH 等高排进内容坐标并随滚动平移；滚动条轨道与视口同高 */
function stubGeometryPrototypes(): void {
  Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
    configurable: true,
    get(this: HTMLElement) { return this.classList.contains('vscroll') ? VIEWPORT : 0; },
  });
  Object.defineProperty(HTMLElement.prototype, 'getBoundingClientRect', {
    configurable: true,
    value(this: HTMLElement) {
      const view = this.closest('.prose-view');
      const scrollTop = view ? view.scrollTop : 0;
      const line = this.dataset.line;
      if (this.classList.contains('prose-p') && line) return rect((Number(line) - 1) * PITCH - scrollTop, PITCH);
      if (this.classList.contains('prose-scroll')) return rect(-scrollTop, 0);
      return rect(0, 0);
    },
  });
}

/** 阅读面滚动容器（.prose-view）：视口高固定、scrollTop 可写并按已排版高度钳位（与浏览器一致） */
function stubScroller(hostEl: HTMLElement): void {
  const root = hostEl.querySelector<HTMLElement>('.prose-view')!;
  let scrolled = 0;
  Object.defineProperty(root, 'clientHeight', { get: () => VIEWPORT, configurable: true });
  Object.defineProperty(root, 'scrollHeight', {
    get: () => root.querySelectorAll('.prose-p').length * PITCH,
    configurable: true,
  });
  Object.defineProperty(root, 'scrollTop', {
    get: () => scrolled,
    set: (value: number) => { scrolled = Math.max(0, Math.min(value, root.scrollHeight - VIEWPORT)); },
    configurable: true,
  });
}

/** 右轨容器 + 宿主：与壳层「挂载完成后对账」同一接法 */
function railSetup(settings = { minimapEnabled: true, autoHideShort: false }) {
  const rail = document.createElement('div');
  rail.className = 'editor-rail no-ruler';
  document.body.append(rail);
  return { rail, host: createRailHost(rail, settings) };
}

/** 文本投影视图的替身：只实现协议并提供自己的数据（后备态右轨归它自身的能力） */
const textView: RailParticipant = {
  railAdapter: () => ({
    scrollTop: () => 0, scrollHeight: () => 2000, clientHeight: () => VIEWPORT,
    scrollTo: () => void 0, totalLines: () => 50, lineText: n => `text ${n}`,
  }),
};

/** 本用例挂载的阅读面：afterEach 统一销毁，采样定时器与轮询不跨用例残留 */
const mounted: ProseView[] = [];

async function mountProse(total: number, opts: { truncated?: boolean; onRailSync?: () => void } = {}) {
  ipc.docxLines.mockImplementation(railDoc(total));
  ipc.invoke.mockResolvedValue(outlineResult(opts.truncated));
  const root = host();
  // 与壳层同一接法：视图请求同步 → 宿主按帧合并；未给时记录调用次数
  const onRailSync = opts.onRailSync ? vi.fn(opts.onRailSync) : vi.fn();
  const view = new ProseView(root, PATH, { flash: vi.fn(), onFallback: vi.fn(), onRailSync });
  mounted.push(view);
  await view.mount();
  stubScroller(root);
  const adapter = view.railAdapter();
  expect(adapter).not.toBeNull();
  return { root, view, onRailSync, adapter: adapter!, scroller: root.querySelector<HTMLElement>('.prose-view')! };
}

/** 登记 / 移除的全局监听对账：返回尚未移除的监听数 */
function trackListeners(target: EventTarget): () => number {
  const live = new Set<EventListenerOrEventListenerObject>();
  const add = target.addEventListener.bind(target);
  const remove = target.removeEventListener.bind(target);
  vi.spyOn(target, 'addEventListener').mockImplementation(((type: string, listener: EventListenerOrEventListenerObject, options?: unknown) => {
    live.add(listener); add(type, listener, options as EventListenerOptions);
  }) as typeof target.addEventListener);
  vi.spyOn(target, 'removeEventListener').mockImplementation(((type: string, listener: EventListenerOrEventListenerObject, options?: unknown) => {
    live.delete(listener); remove(type, listener, options as EventListenerOptions);
  }) as typeof target.removeEventListener);
  return () => live.size;
}

/** 右轨宿主按帧合并同步：放一帧执行排队的同步 */
const frames: FrameRequestCallback[] = [];
function flushFrames(): void { while (frames.length) frames.shift()!(0); }
/** 让顺序等待的异步批次跑完 */
async function settleMicrotasks(): Promise<void> { for (let i = 0; i < 400; i++) await Promise.resolve(); }
/** 用 vitest 自身的假计时器选项类型收口（去掉 as const 的只读字面量数组，避免与 FakeMethod[] 不兼容）。 */
const FAKE_TIMERS: NonNullable<Parameters<typeof vi.useFakeTimers>[0]> = { toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] };

beforeEach(() => {
  frames.length = 0;
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => { frames.push(callback); return frames.length; });
  vi.stubGlobal('cancelAnimationFrame', vi.fn());
  stubGeometryPrototypes();
});

afterEach(() => {
  for (const view of mounted.splice(0)) view.destroy();
  document.body.replaceChildren();
  vi.clearAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  delete (HTMLElement.prototype as { clientHeight?: unknown }).clientHeight;
  delete (HTMLElement.prototype as { getBoundingClientRect?: unknown }).getBoundingClientRect;
  localStorage.removeItem('ZiEdit-mm-w');
});

describe('旧文档右轨参与者', () => {
  it('未挂载或未就绪时不提供适配器；就绪后摘要来自有界段落数据（首中末段落的缩进 / 长度）', async () => {
    expect(new ProseView(host(), PATH, { flash: vi.fn(), onFallback: vi.fn() }).railAdapter()).toBeNull();
    const { root, view, adapter, onRailSync } = await mountProse(200);
    expect(adapter).toBe(view.railAdapter()); // 同一占有期内适配器稳定，不让宿主重新占有
    expect(adapter.totalLines()).toBe(200);
    const [first, empty, heading, middle, last] = adapter.lineSamples!([1, 2, 3, 100, 200]);
    expect(first).toMatchObject({ address: { line: 1 }, indent: 4, cols: '首段缩进'.length, kind: 'text' });
    expect(empty).toMatchObject({ address: { line: 2 }, indent: 0, cols: 0 }); // 空段是已知样本（换段保留），不是缺行
    expect(heading).toMatchObject({ address: { line: 3 }, kind: 'heading' });
    expect(middle).toBeUndefined(); // 阅读窗口外的段落：有界提取，尚未取到
    expect(last).toBeUndefined();
    // 离散请求补齐中末段落后，摘要仍按段落原文计算；采样段落不进入阅读窗口
    const version = adapter.samplesVersion!();
    onRailSync.mockClear();
    adapter.requestSamples!([100, 200]);
    await vi.waitFor(() => expect(adapter.lineSamples!([100, 200]).every(Boolean)).toBe(true));
    expect(adapter.lineSamples!([100])).toMatchObject([{ address: { line: 100 }, indent: 0, cols: LONG.length }]);
    expect(adapter.lineSamples!([200])).toMatchObject([{ address: { line: 200 }, indent: 0, cols: '尾段'.length }]);
    expect(adapter.samplesVersion!()).toBeGreaterThan(version); // 批完成：摘要版本递增并通知宿主
    expect(onRailSync).toHaveBeenCalled();
    expect(root.querySelector('[data-line="100"]')).toBeNull();
    expect(ipc.docxLines.mock.calls.every(call => (call[2] as number) - (call[1] as number) < 80)).toBe(true); // 只经有界窗口读取
    expect(root.querySelector('.vscroll, .minimap')).toBeNull(); // 视图自身不画右轨
  });

  it('离散请求按小批读取未加载段落：一批不超过 24 个请求，批间让出，摘要版本逐批递增', async () => {
    vi.useFakeTimers(FAKE_TIMERS);
    const { adapter, onRailSync } = await mountProse(400);
    onRailSync.mockClear();
    const missing = Array.from({ length: 30 }, (_, i) => 100 + i * 10); // 100、110、…、390：互不相邻
    const before = ipc.docxLines.mock.calls.length;
    const version = adapter.samplesVersion!();
    adapter.requestSamples!(missing);
    await vi.advanceTimersByTimeAsync(0);
    await settleMicrotasks();
    expect(ipc.docxLines.mock.calls.length - before).toBe(24); // 一批最多 24 个请求
    expect(adapter.lineSamples!(missing).filter(Boolean)).toHaveLength(24);
    expect(adapter.samplesVersion!()).toBe(version + 1);
    expect(onRailSync).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(49);
    expect(ipc.docxLines.mock.calls.length - before).toBe(24); // 批间让出视口读取
    await vi.advanceTimersByTimeAsync(1);
    await settleMicrotasks();
    expect(ipc.docxLines.mock.calls.length - before).toBe(30);
    expect(adapter.lineSamples!(missing).filter(Boolean)).toHaveLength(30);
    expect(adapter.samplesVersion!()).toBe(version + 2);
    expect(ipc.docxLines.mock.calls.slice(before).map(call => call[2] - call[1])).toEqual(missing.map(() => 0));
  });

  it('点击地图定位到对应段落；段落位置与视口框共用同一排版刻度', async () => {
    const { rail, host: railHost } = railSetup();
    const { view, adapter, scroller } = await mountProse(200, { onRailSync: () => railHost.sync() });
    railHost.reconcile(view);
    flushFrames();
    expect(rail.style.display).toBe('');
    expect(rail.querySelectorAll('.minimap')).toHaveLength(1);
    expect(rail.querySelectorAll('.vscroll')).toHaveLength(1);
    expect(railHost.owner()).toBe(view);
    const surface = adapter.surface!;
    expect(surface.element).toBe(scroller);
    // 已加载 80 段、全文 200 段：文档刻度总高按实际段落排版刻度估算，等高段落下即 200 × PITCH
    const before = surface.snapshot();
    expect(before.height).toBe(200 * PITCH);
    expect(before.viewport).toBe(VIEWPORT);
    expect(before.top).toBe(0);
    expect(adapter.scrollHeight()).toBe(200 * PITCH); // 短文档自动收起按全文刻度判断
    // 槽位按同一刻度落到段落：5 个槽位的中点对应第 21、61、101、141、181 段
    const slots = surface.overview(5, before);
    expect(slots.map(sample => sample.address?.line)).toEqual([21, 61, 101, 141, 181]);
    expect(slots[0]).toMatchObject({ indent: 0, cols: '段落 21'.length, kind: 'text' });
    expect(slots[2]).toMatchObject({ indent: 0, cols: 0 }); // 待取段落：先按刻度登记地址，摘要经离散请求补齐
    await vi.waitFor(() => expect(surface.overview(5, before)[2]).toMatchObject({ indent: 0, cols: '段落 101'.length }));
    // 点击轨道：组件把 [0,1] 比例交给 scrollToRatio，阅读面用同一刻度反查段落并对齐到视口顶端
    const map = rail.querySelector<HTMLElement>('.minimap')!;
    vi.spyOn(map, 'getBoundingClientRect').mockImplementation(() => rect(0, 500));
    const ratio = 230 / (500 - INSET - 10);
    const target = Math.min(200, Math.floor((ratio * 200 * PITCH) / PITCH) + 1);
    expect(target).toBe(96);
    map.dispatchEvent(new MouseEvent('mousedown', { clientY: INSET + 230, bubbles: true }));
    document.dispatchEvent(new MouseEvent('mouseup'));
    await view.settled();
    expect(scroller.querySelector(`[data-line="${target}"]`)).not.toBeNull();
    expect(scroller.scrollTop).toBe((target - 1) * PITCH);
    // 视口框读同一份快照：位置 = inset + top/(height−viewport) × (行程 − 框高)
    flushFrames();
    const snap = surface.snapshot();
    expect(snap.top).toBe((target - 1) * PITCH);
    expect(snap.height).toBe(200 * PITCH);
    const inner = VIEWPORT - INSET - 10;
    const boxHeight = Math.max(18, (VIEWPORT / snap.height) * inner);
    const boxTop = INSET + (snap.top / (snap.height - VIEWPORT)) * (inner - boxHeight);
    const box = rail.querySelector<HTMLElement>('.mm-viewport')!;
    expect(box.classList.contains('live')).toBe(true);
    expect(box.style.height).toBe(`${boxHeight}px`);
    expect(box.style.top).toBe(`${boxTop}px`);
    // 比例 1 = 文末：贴底
    surface.scrollToRatio!(1, snap);
    await view.settled();
    expect(scroller.scrollTop).toBe(200 * PITCH - VIEWPORT);
    expect(view.outline()).toEqual([{ key: 3, name: '第一章 总则', level: 1 }]);
  });

  it('显隐开关同其它文本视图：关地图保留滚动条，宽度记忆跨占有保留', async () => {
    localStorage.setItem('ZiEdit-mm-w', '120');
    const { view } = await mountProse(200);
    const { rail, host: railHost } = railSetup();
    railHost.reconcile(view);
    flushFrames();
    const map = rail.querySelector<HTMLElement>('.minimap')!;
    const track = rail.querySelector<HTMLElement>('.vscroll')!;
    expect(map.style.width).toBe('120px');
    expect(map.style.display).toBe('');
    expect(track.style.display).toBe('');
    railHost.configure({ minimapEnabled: false, autoHideShort: false });
    expect(map.style.display).toBe('none');
    expect(rail.querySelector<HTMLElement>('.mm-resize')!.style.display).toBe('none');
    expect(track.style.display).toBe('');
    railHost.configure({ minimapEnabled: true, autoHideShort: false });
    expect(map.style.display).toBe('');
    // 切走再占有：宽度记忆是全局的，与其它文本视图共用同一份
    view.destroy();
    expect(view.railAdapter()).toBeNull();
    railHost.reconcile(textView);
    flushFrames();
    expect(railHost.owner()).toBe(textView);
    expect(rail.querySelectorAll('.minimap')).toHaveLength(1);
    expect(rail.querySelector<HTMLElement>('.minimap')!.style.width).toBe('120px');
  });

  it('短文档自动收起按全文刻度判断：长文只加载一窗仍显示地图，短文只收地图', async () => {
    const { rail: longRail, host: longHost } = railSetup({ minimapEnabled: true, autoHideShort: true });
    const { view: longView } = await mountProse(200);
    longHost.reconcile(longView);
    flushFrames();
    expect(longRail.querySelector<HTMLElement>('.minimap')!.style.display).toBe('');
    const { rail, host: railHost } = railSetup({ minimapEnabled: true, autoHideShort: true });
    const { view } = await mountProse(3);
    railHost.reconcile(view);
    flushFrames();
    expect(rail.querySelector<HTMLElement>('.minimap')!.style.display).toBe('none');
    expect(rail.querySelector<HTMLElement>('.vscroll')!.style.display).toBe('');
    railHost.configure({ minimapEnabled: true, autoHideShort: false });
    expect(rail.querySelector<HTMLElement>('.minimap')!.style.display).toBe('');
  });

  it('关闭或切走后不残留：租约释放、容器清空、全局监听与定时器归零', async () => {
    vi.useFakeTimers(FAKE_TIMERS);
    const docListeners = trackListeners(document);
    const winListeners = trackListeners(window);
    const { view, adapter } = await mountProse(200);
    const { rail, host: railHost } = railSetup();
    railHost.reconcile(view);
    flushFrames();
    adapter.requestSamples!([100, 150]);
    expect(docListeners()).toBeGreaterThan(0); // 组件的 document 级监听已登记
    // 切走：占有者换人，阅读面的滚动条与缩略图节点全部移除
    const oldTrack = rail.querySelector('.vscroll');
    railHost.reconcile(textView);
    expect(railHost.owner()).toBe(textView);
    expect(oldTrack!.isConnected).toBe(false);
    expect(rail.querySelectorAll('.vscroll')).toHaveLength(1);
    // 切回后再关闭：对账释放，容器隐藏且无子节点
    railHost.reconcile(view);
    expect(railHost.owner()).toBe(view);
    view.destroy();
    expect(view.railAdapter()).toBeNull();
    railHost.reconcile(view);
    expect(rail.style.display).toBe('none');
    expect(rail.childElementCount).toBe(0);
    expect(railHost.owner()).toBeNull();
    expect(docListeners()).toBe(0);
    expect(winListeners()).toBe(0);
    const reads = ipc.docxLines.mock.calls.length;
    const stats = ipc.fileStat.mock.calls.length;
    await vi.advanceTimersByTimeAsync(5000);
    expect(ipc.docxLines.mock.calls.length).toBe(reads); // 采样定时器已清
    expect(ipc.fileStat.mock.calls.length).toBe(stats); // 轮询已停
    // 迟到的适配器调用不抛错，也不再提供数据
    expect(adapter.surface!.snapshot()).toEqual({ version: expect.any(Number), top: 0, height: 0, viewport: 0 });
    expect(adapter.lineSamples!([1])).toEqual([undefined]);
    expect(adapter.totalLines()).toBe(0);
  });

  it('回退到文本后备态：阅读面不再提供右轨数据，归文本投影视图自身能力', async () => {
    ipc.docxLines.mockRejectedValueOnce(new Error('DOC_OPEN:bad'));
    ipc.invoke.mockResolvedValue(outlineResult());
    const fallback = vi.fn();
    const onRailSync = vi.fn();
    const root = host();
    const view = new ProseView(root, PATH, { flash: vi.fn(), onFallback: fallback, onRailSync });
    mounted.push(view);
    const { rail, host: railHost } = railSetup();
    await view.mount();
    expect(fallback).toHaveBeenCalledWith(PATH, expect.any(Error));
    expect(view.railAdapter()).toBeNull();
    railHost.reconcile(view);
    expect(rail.style.display).toBe('none');
    expect(railHost.owner()).toBeNull();
    railHost.reconcile(textView);
    flushFrames();
    expect(railHost.owner()).toBe(textView);
    expect(rail.querySelectorAll('.minimap')).toHaveLength(1);
    expect(onRailSync).not.toHaveBeenCalled();
    view.destroy();
    // 已占有后外部修改导致重载失败：同样让出右轨
    vi.useFakeTimers(FAKE_TIMERS);
    const live = await mountProse(200);
    const second = railSetup();
    second.host.reconcile(live.view);
    expect(second.host.owner()).toBe(live.view);
    ipc.fileStat.mockResolvedValue({ len: 2, modifiedMs: 2, isDir: false });
    ipc.docxLines.mockImplementation(async (_path: string, from: number, to: number) => {
      if (from === 1) throw new Error('DOC_OPEN:gone'); // 重载从首窗读起：这一次失败即走后备
      return railDoc(200)(_path, from, to);
    });
    await vi.advanceTimersByTimeAsync(1100);
    expect(live.view.railAdapter()).toBeNull();
    second.host.reconcile(live.view);
    expect(second.host.owner()).toBeNull();
    expect(second.rail.childElementCount).toBe(0);
  });

  it('大纲截断提示保留：已知标题仍标注类别，其余段落按正文，空段保留为换段样本', async () => {
    const { view, adapter } = await mountProse(200, { truncated: true });
    expect(view.outlineTruncated()).toBe(true);
    const samples = adapter.lineSamples!([1, 2, 3, 4, 5]);
    expect(samples.map(sample => sample?.kind)).toEqual(['text', 'text', 'heading', 'text', 'text']);
    expect(samples[1]).toMatchObject({ address: { line: 2 }, indent: 0, cols: 0 });
    const overview = adapter.surface!.overview(5, adapter.surface!.snapshot());
    expect(overview[0]).toMatchObject({ kind: 'text', indent: 0, cols: '段落 21'.length });
    const plain = await mountProse(200);
    expect(plain.view.outlineTruncated()).toBe(false);
  });
});

describe('旧版阅读版式', () => {
  it('居中栏按级别排标题，查找可步进，大纲可跳到未加载行', async () => {
    ipc.docxLines.mockImplementation(async (_path: string, from: number, to: number) => lines(from, to, 200));
    ipc.invoke.mockResolvedValue({
      headings: [
        { line: 3, level: 1, text: '第一章 总则' },
        { line: 150, level: 2, text: '远处标题' },
      ],
      source: 'style',
      truncated: false,
    });
    const root = host();
    const view = new ProseView(root, PATH, { flash: vi.fn(), onFallback: vi.fn() });
    await view.mount();
    const col = root.querySelector('.prose-col') as HTMLElement;
    expect(col).toBeTruthy();
    expect(col.style.maxWidth).toBe('800px');
    expect(root.querySelector('.prose-h[data-level="1"]')?.textContent).toBe('第一章 总则');
    expect(root.querySelector('.prose-p[data-line="1"]')).toBeTruthy();
    expect(root.querySelector('[data-line="150"]')).toBeNull();
    expect(view.outline()).toEqual([
      { key: 3, name: '第一章 总则', level: 1 },
      { key: 150, name: '远处标题', level: 2 },
    ]);
    view.openFindBar('总则');
    expect(root.querySelector('.prose-find-current')?.textContent).toContain('总则');
    view.openFindBar('段落');
    const hitLine = () => root.querySelector('.prose-find-current')?.getAttribute('data-line');
    const firstHit = hitLine();
    expect(firstHit).not.toBeNull();
    view.findStep(1);
    expect(hitLine()).not.toBe(firstHit);
    view.findStep(-1);
    expect(hitLine()).toBe(firstHit);
    view.revealOutline(150);
    await view.settled();
    expect(root.querySelector('[data-line="150"]')).toBeTruthy();
    expect(ipc.docxLines.mock.calls.some(call => call[1] > 1)).toBe(true);
    const source = readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), '../src/prose-view/view.ts'), 'utf8');
    expect(source).not.toMatch(/from ['"][^'"]*shell\//);
  });

  it('加载失败走 onFallback，大纲失败只提示且不打断阅读', async () => {
    ipc.docxLines.mockRejectedValueOnce(new Error('DOC_OPEN:bad'));
    const fallback = vi.fn();
    const root = host();
    const failed = new ProseView(root, PATH, { flash: vi.fn(), onFallback: fallback });
    await failed.mount();
    expect(fallback).toHaveBeenCalledWith(PATH, expect.any(Error));
    failed.destroy();

    ipc.docxLines.mockImplementation(async (_path: string, from: number, to: number) => lines(from, to, 4));
    ipc.invoke.mockRejectedValueOnce(new Error('LEGACY_OUTLINE_UNSUPPORTED'));
    const flash = vi.fn();
    const fallback2 = vi.fn();
    const root2 = host();
    const view = new ProseView(root2, PATH, { flash, onFallback: fallback2 });
    await view.mount();
    expect(fallback2).not.toHaveBeenCalled();
    expect(flash).toHaveBeenCalledWith('LEGACY_OUTLINE_UNSUPPORTED');
    expect(root2.querySelector('.prose-empty')?.textContent).toContain('没有可识别的章节标题');
    expect(root2.querySelector('.prose-p[data-line="1"]')).toBeTruthy();
    expect(view.outline()).toEqual([]);
  });

  it('外部修改后重新挂载，会话恢复保留 prose 路由', async () => {
    vi.useFakeTimers();
    ipc.docxLines.mockImplementation(async (_path: string, from: number, to: number) => lines(from, to, 2));
    ipc.invoke.mockResolvedValue({ headings: [], source: 'none', truncated: false });
    ipc.fileStat
      .mockResolvedValueOnce({ len: 1, modifiedMs: 1, isDir: false })
      .mockResolvedValue({ len: 2, modifiedMs: 2, isDir: false });
    const root = host();
    const view = new ProseView(root, PATH, { flash: vi.fn(), onFallback: vi.fn() });
    await view.mount();
    const before = ipc.docxLines.mock.calls.length;
    await vi.advanceTimersByTimeAsync(1100);
    expect(ipc.docxLines.mock.calls.length).toBeGreaterThan(before);
    view.destroy();

    const store = new TabStore();
    store.restore({ tabs: [{ path: PATH, route: 'prose', language: 'Docx', scroll: 0 }], activeIndex: 0 });
    expect(store.tabs[0]?.route).toBe('prose');
    // 恢复锁：会话文件可能带着已失效的 route 值，restore 必须兜底成 text；这里注入的是
    // 故意的非法输入，字面量不在 ViewRoute 联合内，按替身入参方向收窄类型。
    store.restore({ tabs: [{ path: PATH, route: 'unknown-route' as unknown as ViewRoute, language: null, scroll: 0 }], activeIndex: 0 });
    expect(store.tabs[0]?.route).toBe('text');
  });
});
