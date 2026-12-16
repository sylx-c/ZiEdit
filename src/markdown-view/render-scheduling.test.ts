// @vitest-environment jsdom
import { required } from '../../tests/required';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const queue = vi.hoisted(() => ({ jobs: new Map<number, () => void>(), serial: 0 }));
vi.mock('../common/render-queue', () => ({
  requestIrFrame: (run: () => void) => { const id = ++queue.serial; queue.jobs.set(id, run); return id; },
  cancelIrFrame: (id: number) => { queue.jobs.delete(id); },
}));

beforeEach(() => { vi.resetModules(); vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] }); });
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); queue.jobs.clear(); document.body.replaceChildren(); });

function library() {
  // 主线程路径按条调用 tex2svgPromise（与公式线程同一套调用）；沙盒那一下不算公式
  const typeset = vi.fn(async () => {
    const node = document.createElement('span');
    node.innerHTML = '<svg><path d="M0 0L1 1"/></svg>';
    return node;
  });
  vi.spyOn(document.head, 'append').mockImplementation((...nodes: (Node | string)[]) => {
    const script = nodes[0] as HTMLScriptElement;
    Object.assign(window, { MathJax: { startup: { promise: Promise.resolve() }, texReset: vi.fn(),
      tex2svgPromise: (source: string) => source === '\\begingroupSandbox' ? Promise.resolve(document.createElement('span')) : typeset(), typesetClear: vi.fn(),
      getMetricsFor: () => ({ em: 16, ex: 8, containerWidth: 1e6, scale: 1, family: '' }) } });
    queueMicrotask(() => script.dispatchEvent(new Event('load')));
  });
  return typeset;
}
async function releaseFrame() {
  const batch = [...queue.jobs]; queue.jobs.clear();
  for (const [, run] of batch) run();
  for (let i = 0; i < 15; i++) await Promise.resolve();
}

it('yields after cold library initialization before starting the first formula', async () => {
  const typeset = library();
  const { requestRender, createRenderContext } = await import('./render-service');
  const block = { kind: 'math' as const, source: 'x+1', display: false, from: 0, to: 3 };
  const result = requestRender(block, createRenderContext([block]), false);
  await vi.waitFor(() => expect(queue.jobs.size).toBeGreaterThan(0));
  expect(typeset).not.toHaveBeenCalled();
  await releaseFrame();
  expect((await result).html).toContain('<svg>');
});

it('delivers asynchronous results on the render queue and cancels a destroyed target before delivery', async () => {
  const typeset = library();
  const { mountRender, createRenderContext } = await import('./render-service');
  const block = { kind: 'math' as const, source: 'x+2', display: false, from: 0, to: 3 };
  const context = createRenderContext([block]), first = document.createElement('span'), second = document.createElement('span');
  document.body.append(first, second);
  const stopFirst = mountRender(first, block, context, false);
  const stopSecond = mountRender(second, block, context, false);
  await vi.advanceTimersByTimeAsync(80);
  await releaseFrame();
  await vi.waitFor(() => expect(typeset).toHaveBeenCalledTimes(1));
  for (let i = 0; i < 15; i++) await Promise.resolve();
  expect(first.dataset.renderState).toBe('loading');
  expect(second.dataset.renderState).toBe('loading');
  stopSecond();
  await releaseFrame();
  expect(first.dataset.renderState).toBe('ready');
  expect(first.querySelector('svg')).not.toBeNull();
  expect(second.querySelector('svg')).toBeNull();
  expect(second.textContent).toBe(block.source);
  stopFirst();
});

it('returns held results to the render queue when scrolling ends instead of committing in a timer', async () => {
  library();
  const { mountRender, createRenderContext } = await import('./render-service');
  const block = { kind: 'math' as const, source: 'x+3', display: false, from: 0, to: 3 };
  const target = document.createElement('span'); document.body.append(target);
  let held = true;
  const stop = mountRender(target, block, createRenderContext([block]), false, () => true, undefined, () => held);
  try {
    await vi.advanceTimersByTimeAsync(80);
    await releaseFrame();
    await releaseFrame();
    expect(target.dataset.renderState).toBe('loading');
    held = false;
    await vi.advanceTimersByTimeAsync(30);
    expect(target.dataset.renderState).toBe('loading');
    expect(queue.jobs.size).toBe(1);
    await releaseFrame();
    expect(target.dataset.renderState).toBe('ready');
  } finally { stop(); }
});

it('图表的加载态预留与视口窗口的估算同一把尺：同一内容量到过出图高度用它，否则取同类图表的平均出图高度；公式不借图表的样本', async () => {
  const { rememberedRenderHeight, rememberRenderHeight, createRenderContext } = await import('./render-service');
  const { estimateBlockHeight } = await import('./pm/window/height-memory');
  const first = { kind: 'mermaid' as const, source: 'flowchart TD\nA-->B', display: true, from: 0, to: 30 };
  const other = { kind: 'mermaid' as const, source: 'flowchart LR\nC-->D', display: true, from: 40, to: 70 };
  const math = { kind: 'math' as const, source: 'x^2', display: true, from: 80, to: 90 };
  const context = createRenderContext([first, other, math]);
  expect(rememberedRenderHeight(other, context)).toBeUndefined();
  rememberRenderHeight(first, context, 1300);
  expect(rememberedRenderHeight(first, context)).toBe(1300);
  expect(rememberedRenderHeight(other, context)).toBe(1300);
  expect(rememberedRenderHeight(math, context)).toBeUndefined();
  const { markdownSchema } = await import('./pm/schema');
  expect(estimateBlockHeight(markdownSchema.nodes.mermaid_block.create({ source: other.source }), { fontSizePx: 15, lineHeight: 1.7, contentWidthPx: 704 })).toBe(1300);
});

it('滚动中回到一张出过图的图表：缓存直出不让路（立即呈现、不再排版）；没出过图的才等停手', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  const renderDiagram = vi.fn(async () => ({ svg: '<svg xmlns="http://www.w3.org/2000/svg" data-mermaid="1"></svg>' }));
  const append = document.head.append.bind(document.head);
  vi.spyOn(document.head, 'append').mockImplementation((...nodes: (Node | string)[]) => {
    const script = nodes[0] as HTMLScriptElement;
    if (script?.tagName !== 'SCRIPT' || !String(script.src).includes('mermaid')) return append(...nodes);
    queueMicrotask(() => window.dispatchEvent(new CustomEvent('ZiEdit-mermaid-loaded', { detail: { initialize() {}, render: renderDiagram } })));
  });
  const service = await import('./render-service');
  const { markdownSchema } = await import('./pm/schema');
  const { renderNodeViewPlugin, ensureRenderService } = await import('./pm/nodeviews/render');
  await ensureRenderService();
  const { markUserScroll } = await import('../common/user-scroll');
  const { EditorState } = await import('prosemirror-state');
  const { EditorView } = await import('prosemirror-view');
  // 这张图此前出过图：结果在缓存里
  const seen = { kind: 'mermaid' as const, source: 'flowchart TD; A-->B', display: true, from: 0, to: 20 };
  const warmed = service.requestRender(seen, service.createRenderContext([seen]), false);
  for (let i = 0; i < 8; i++) await releaseFrame();
  expect((await warmed).error).toBeUndefined();
  expect(renderDiagram).toHaveBeenCalledTimes(1);
  // 读者刚滚过，来到这两张图所在的位置：出过图的立即呈现、不再排版；没出过图的保持占位，停手后才排
  //（缓存路径不经过 pending 占位、没有预留高度，让它让路会先塌成空节点，视口顶之上的内容瞬间矮掉一大截）
  const scroller = document.createElement('div'); scroller.className = 'md-pm-scroll'; document.body.append(scroller);
  const host = document.createElement('div'); scroller.append(host);
  markUserScroll(scroller);
  const doc = markdownSchema.node('doc', null, [
    markdownSchema.nodes.mermaid_block.create({ source: seen.source }),
    markdownSchema.nodes.mermaid_block.create({ source: 'graph LR; X-->Y' }),
    markdownSchema.nodes.paragraph.create(null, markdownSchema.text('段落')),
  ]);
  const view = new EditorView(host, { state: EditorState.create({ doc, plugins: [renderNodeViewPlugin()] }) });
  try {
    for (let i = 0; i < 4; i++) await releaseFrame();
    const preview = (index: number): HTMLElement => view.dom.querySelectorAll<HTMLElement>('.md-render-preview')[index];
    expect(preview(0).dataset.renderState).toBe('ready');
    expect(preview(0).querySelector('svg')).not.toBeNull();
    expect(preview(1).dataset.renderState).toBe('pending');
    expect(preview(1).style.minHeight).not.toBe('');
    expect(renderDiagram).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(300);
    for (let i = 0; i < 6; i++) await releaseFrame();
    expect(preview(1).dataset.renderState).toBe('ready');
    expect(renderDiagram).toHaveBeenCalledTimes(2);
  } finally { view.destroy(); scroller.remove(); }
});

it('整篇呈现一个本该窗口化的文档：缓存命中的结果不在挂载时直出，保留预留高度等接近视口（或显式预热）再出图；窗口化呈现照旧直出', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  const typeset = library();
  // 相交观察器是渲染节点模块里的单例：先装桩（记下回调），再导入模块
  const observed = new Set<Element>();
  type Callback = (entries: Array<{ target: Element; isIntersecting: boolean }>) => void;
  let callback: Callback | undefined;
  globalThis.IntersectionObserver = class {
    constructor(cb: Callback) { callback = cb; }
    observe(target: Element) { observed.add(target); }
    unobserve(target: Element) { observed.delete(target); }
    disconnect() { observed.clear(); }
    takeRecords() { return []; }
  } as unknown as typeof IntersectionObserver;
  const service = await import('./render-service');
  const { markdownSchema } = await import('./pm/schema');
  const { renderNodeViewPlugin, ensureRenderService } = await import('./pm/nodeviews/render');
  await ensureRenderService();
  const { windowStatePlugin } = await import('./pm/window/window-plugin');
  const { EditorState } = await import('prosemirror-state');
  const { EditorView } = await import('prosemirror-view');
  try {
    // 这条公式此前出过图：结果与成图高度都在缓存里
    const seen = { kind: 'math' as const, source: 'x^2+y^2', display: true, from: 0, to: 10 };
    const warmed = service.requestRender(seen, service.createRenderContext([seen]), false);
    for (let i = 0; i < 8; i++) await releaseFrame();
    expect((await warmed).error).toBeUndefined();
    expect(typeset).toHaveBeenCalledTimes(1);
    const mount = (initial: 'window' | 'full') => {
      const parent = document.createElement('div'); document.body.append(parent);
      const doc = markdownSchema.node('doc', null, [
        markdownSchema.nodes.math_block.create({ source: seen.source }),
        markdownSchema.nodes.paragraph.create(null, markdownSchema.text('段落')),
      ]);
      return new EditorView(parent, { state: EditorState.create({ doc, plugins: [windowStatePlugin({ initial }), renderNodeViewPlugin()] }) });
    };
    // 真机上 dense 语料一关窗口，上千条缓存命中的公式同时直出，渲染进程 0.6 → 1.2GB：整篇呈现下命中缓存也等接近视口
    const whole = mount('full');
    for (let i = 0; i < 4; i++) await releaseFrame();
    const pending = required(whole.dom.querySelector<HTMLElement>('.md-render-preview'));
    expect(pending.dataset.renderState).toBe('pending');
    expect(pending.querySelector('svg')).toBeNull();
    expect(pending.style.minHeight).not.toBe(''); // 预留成图高度：读者眼前的版面不塌
    const node = required(whole.dom.querySelector('.md-render-node'));
    expect(observed.has(node)).toBe(true);
    expect(typeset).toHaveBeenCalledTimes(1);
    // 接近视口：命中缓存，直接出图、不再排版
    required(callback)([{ target: node, isIntersecting: true }]);
    for (let i = 0; i < 4; i++) await releaseFrame();
    expect(pending.dataset.renderState).toBe('ready');
    expect(pending.querySelector('svg')).not.toBeNull();
    expect(typeset).toHaveBeenCalledTimes(1);
    // 窗口化呈现：页面里只有视口附近的块，命中缓存照旧直出
    const windowed = mount('window');
    for (let i = 0; i < 4; i++) await releaseFrame();
    expect(required(windowed.dom.querySelector<HTMLElement>('.md-render-preview')).dataset.renderState).toBe('ready');
    whole.destroy(); windowed.destroy();
  } finally { globalThis.IntersectionObserver = undefined as unknown as typeof IntersectionObserver; }
});
