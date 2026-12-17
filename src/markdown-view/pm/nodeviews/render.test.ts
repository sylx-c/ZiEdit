// @vitest-environment jsdom
import { required } from '../../../../tests/required';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Schema } from 'prosemirror-model';
import { EditorState } from 'prosemirror-state';
import { EditorView } from 'prosemirror-view';
import {
  COMPOSITION_RENDER_DELAY_MS, LIVE_RENDER_DELAY_MS, QUIET_AFTER_SCROLL_MS, QUIET_POLL_MS,
  RenderNodeView, renderNodeViewPlugin, startLazyRenders,
} from './render';
import type { RenderBlock } from '../../render-model';
import type { RenderContext, RenderResult } from '../../render-service';
import { markUserScroll } from '../../../common/user-scroll';

const schema = new Schema({ nodes: {
  doc: { content: 'block+' },
  paragraph: { content: 'inline*', group: 'block', toDOM: () => ['p', 0] },
  text: { group: 'inline' },
  math_block: { group: 'block', atom: true, attrs: { source: { default: '' }, display: { default: true } }, toDOM: () => ['div'] },
  math_inline: { inline: true, group: 'inline', atom: true, attrs: { source: { default: '' }, display: { default: false } }, toDOM: () => ['span'] },
  mermaid_block: { group: 'block', atom: true, attrs: { source: { default: '' } }, toDOM: () => ['div'] },
} });
const render = vi.fn(async (block: { kind: string; source: string }) => ({ html: `<svg data-source="${block.source}"></svg>` }));
const views: EditorView[] = [];
afterEach(() => {
  views.splice(0).forEach(view => { view.destroy(); });
  document.body.replaceChildren();
  render.mockClear();
  vi.useRealTimers();
});
function mount(node: ReturnType<typeof schema.node>, renderFn = render, container: HTMLElement = document.body) {
  const host = document.createElement('div'); container.append(host);
  const doc = schema.node('doc', null, [node]);
  const view = new EditorView(host, { state: EditorState.create({ doc, plugins: [renderNodeViewPlugin({ render: renderFn })] }), editable: () => true });
  views.push(view); return { view, host };
}

describe('render NodeViews', () => {
  it('renders math and maps textarea edits synchronously into PM', async () => {
    const { view } = mount(schema.node('math_block', { source: 'x^2', display: true }));
    await vi.waitFor(() => expect(render).toHaveBeenCalled());
    const preview = required(view.dom.querySelector<HTMLElement>('.md-render-preview'));
    preview.click();
    const textarea = required(view.dom.querySelector<HTMLTextAreaElement>('.md-render-source'));
    expect(textarea.hidden).toBe(false);
    textarea.value = 'y^2'; textarea.dispatchEvent(new Event('input', { bubbles: true }));
    expect(view.state.doc.firstChild?.attrs.source).toBe('y^2');
    expect(view.state.doc.firstChild?.attrs.source).toBe('y^2');
  });

  it('ignores a late promise after source replacement and destroy', async () => {
    let resolve!: (value: { html: string }) => void;
    const delayed = vi.fn(() => new Promise<{ html: string }>(r => { resolve = r; }));
    const { view, host } = mount(schema.node('math_block', { source: 'old', display: true }), delayed);
    await vi.waitFor(() => expect(delayed).toHaveBeenCalled());
    // Replace source, then destroy before the old delivery resolves.
    view.dispatch(view.state.tr.setNodeMarkup(0, undefined, { source: 'new', display: true }));
    // 断言落在销毁前取到的预览元素上：视图销毁后宿主本就是空的，查宿主永远为空、拦不住迟到结果
    const preview = required(view.dom.querySelector<HTMLElement>('.md-render-preview'));
    view.destroy(); host.remove(); resolve({ html: '<svg data-source="old"></svg>' });
    await Promise.resolve();
    expect(preview.querySelector('[data-source="old"]')).toBeNull();
    expect(delayed).toHaveBeenCalledTimes(2);
  });

  it('is read-only in md mode but still renders', async () => {
    const { view } = mount(schema.node('mermaid_block', { source: 'graph TD; A-->B' }));
    view.setProps({ editable: () => false });
    await vi.waitFor(() => expect(render).toHaveBeenCalled());
    required(view.dom.querySelector<HTMLElement>('.md-render-preview')).click();
    expect(required(view.dom.querySelector<HTMLTextAreaElement>('.md-render-source')).hidden).toBe(true);
  });

  it('图表源码编辑器里用输入法组字：组字期间不开排（事件被节点拦下，view.composing 不会置位），文档照旧同步更新，组合结束后补排一次', async () => {
    const { view } = mount(schema.node('mermaid_block', { source: 'graph TD; A-->B' }));
    await vi.waitFor(() => expect(render).toHaveBeenCalledTimes(1));
    vi.useFakeTimers();
    required(view.dom.querySelector<HTMLElement>('.md-render-preview')).click();
    const textarea = required(view.dom.querySelector<HTMLTextAreaElement>('.md-render-source'));
    expect(view.composing).toBe(false);
    textarea.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
    textarea.value = 'graph TD; A-->C';
    textarea.dispatchEvent(new InputEvent('input', { bubbles: true, isComposing: true }));
    expect(view.state.doc.firstChild?.attrs.source).toBe('graph TD; A-->C'); // 源码照旧同步进文档
    // 修前：只认 view.composing，这次 input 已经在主线程排了一张图
    expect(render).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(LIVE_RENDER_DELAY_MS.mermaid); // 实时防抖到点，组字中只登记补排
    expect(render).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(COMPOSITION_RENDER_DELAY_MS * 2); // 组字未结束，补排轮询也不开排
    expect(render).toHaveBeenCalledTimes(1);
    textarea.value = 'graph TD; A-->D';
    textarea.dispatchEvent(new InputEvent('input', { bubbles: true, isComposing: true }));
    textarea.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }));
    await vi.advanceTimersByTimeAsync(0); // 组合结束立即补排，并交付这次结果
    expect(render).toHaveBeenCalledTimes(2);
    expect(view.dom.querySelector('.md-render-preview svg')?.getAttribute('data-source')).toBe('graph TD; A-->D');
  });

  it('图表在读者滚动时让路：滚动意图有效期内重排不开排（旧图留在原处），停手 200ms 后再排；正在编辑源码时照旧实时重排', async () => {
    const scroller = document.createElement('div'); scroller.className = 'md-pm-scroll'; document.body.append(scroller);
    const { view } = mount(schema.node('mermaid_block', { source: 'graph TD; A-->B' }), render, scroller);
    await vi.waitFor(() => expect(render).toHaveBeenCalledTimes(1));
    vi.useFakeTimers();
    const preview = () => required(view.dom.querySelector<HTMLElement>('.md-render-preview'));
    const shown = () => preview().querySelector('svg')?.getAttribute('data-source') ?? '';
    // 读者刚滚过（滚轮 / 触摸 / 导航键 / 拖滚动条都会登记）：此刻改写源码，重排先不开排
    markUserScroll(scroller);
    view.dispatch(view.state.tr.setNodeMarkup(0, undefined, { source: 'graph TD; A-->C' }));
    await vi.advanceTimersByTimeAsync(QUIET_AFTER_SCROLL_MS - 1); // 停手窗口内只轮询，不开排
    expect(render).toHaveBeenCalledTimes(1);
    expect(preview().dataset.renderState).toBe('ready');
    expect(shown()).toBe('graph TD; A-->B');
    // 停手 200ms 之后开排并交付
    await vi.advanceTimersByTimeAsync(QUIET_POLL_MS); // 停手窗口后的第一次轮询恰好开排一次
    expect(render).toHaveBeenCalledTimes(2);
    expect(shown()).toBe('graph TD; A-->C');
    // 正在编辑源码：实时预览不等滚动停手（输入本身不是滚动），只等编辑态自己的防抖（图表 250ms）
    markUserScroll(scroller);
    preview().click();
    const textarea = required(view.dom.querySelector<HTMLTextAreaElement>('.md-render-source'));
    textarea.value = 'graph TD; A-->D'; textarea.dispatchEvent(new Event('input', { bubbles: true }));
    expect(view.state.doc.firstChild?.attrs.source).toBe('graph TD; A-->D'); // 源码同步进文档是即时的
    await vi.advanceTimersByTimeAsync(LIVE_RENDER_DELAY_MS.mermaid - 1);
    expect(render).toHaveBeenCalledTimes(2); // 250ms 前一毫秒仍在编辑态防抖里
    await vi.advanceTimersByTimeAsync(1);
    expect(render).toHaveBeenCalledTimes(3);
    expect(shown()).toBe('graph TD; A-->D');
  });

  it('留块时发出的渲染请求覆盖顶层渲染节点自己：根元素就是渲染节点，只搜后代会漏掉它（真机上顶层公式 / 图表的留块从未被触发）', async () => {
    const globals = globalThis as { IntersectionObserver?: unknown };
    const real = globals.IntersectionObserver;
    const observed: Element[] = [];
    // 惰性观察器的桩：只登记被观察的节点，不派发——节点停在 pending，等 startLazyRenders 来触发
    globals.IntersectionObserver = class {
      constructor(_callback: unknown) {}
      observe(target: Element) { observed.push(target); }
      unobserve(target: Element) { const at = observed.indexOf(target); if (at >= 0) observed.splice(at, 1); }
      disconnect() { observed.length = 0; }
    };
    try {
      const { view } = mount(schema.node('mermaid_block', { source: 'graph TD; A-->B' }));
      const node = required(view.dom.querySelector<HTMLElement>('.md-render-node'));
      expect(node.classList.contains('md-render-node')).toBe(true);
      expect(observed).toEqual([node]);
      expect(required(node.querySelector<HTMLElement>('.md-render-preview')).dataset.renderState).toBe('pending');
      expect(render).not.toHaveBeenCalled();
      // 留块时控制器传进来的是这一块的根元素
      expect(startLazyRenders(node)).toBe(1);
      expect(render).toHaveBeenCalledTimes(1);
      expect(observed).toEqual([]);
      // 再次触发无事可做
      expect(startLazyRenders(node)).toBe(0);
    } finally {
      if (real === undefined) delete globals.IntersectionObserver; else globals.IntersectionObserver = real;
    }
  });
});

// Keep the class exported for consumers/tests that need lifecycle inspection.
void RenderNodeView;

describe('跨块公式语义（与导出同一上下文）', () => {
  it('两个公式块共用含整篇顺序的上下文：第二个的 \\eqref 看得到第一个的 \\label，编号连续；另一块改动后按新摘要重排', async () => {
    const seen: Array<{ block: RenderBlock; context: RenderContext }> = [];
    const capturing = async (block: RenderBlock, context: RenderContext) => {
      seen.push({ block, context });
      return { html: `<svg data-source="${block.source}"></svg>` } satisfies RenderResult;
    };
    const host = document.createElement('div'); document.body.append(host);
    const doc = schema.node('doc', null, [
      schema.node('math_block', { source: 'e = mc^2 \\label{eq-energy}', display: true }),
      schema.node('paragraph', null, schema.text('段落')),
      schema.node('math_block', { source: '\\eqref{eq-energy}', display: true }),
    ]);
    const view = new EditorView(host, { state: EditorState.create({ doc, plugins: [renderNodeViewPlugin({ render: capturing })] }), editable: () => true });
    try {
      await vi.waitFor(() => expect(seen.filter(call => call.block.kind === 'math')).toHaveLength(2));
      const mathCalls = seen.filter(call => call.block.kind === 'math');
      expect(mathCalls.map(call => call.block.source)).toEqual(['e = mc^2 \\label{eq-energy}', '\\eqref{eq-energy}']);
      // 同一世代只建一份上下文，两块共用：含 \\label / \\eqref 时走整批语义
      const [first, second] = mathCalls;
      expect(first.context).toBe(second.context);
      expect(first.context.mathBatch).toBe(true);
      // 整批块表按文档顺序含两个公式块（\\eqref 与编号解析按这份顺序进行，与导出一致）
      const resolved = first.context.resolve().filter(block => block.kind === 'math');
      expect(resolved).toHaveLength(2);
      expect(resolved[1].source).toBe('\\eqref{eq-energy}');
      const digest = first.context.mathDigest;
      // 任一同类块改动：上下文换代（摘要变化），另一块按新摘要重排
      seen.length = 0;
      view.dispatch(view.state.tr.setNodeMarkup(0, undefined, { source: 'e = mc^3 \\label{eq-energy}', display: true }));
      await vi.waitFor(() => expect(seen.some(call => call.block.source === '\\eqref{eq-energy}')));
      expect(required(seen.find(call => call.block.source === '\\eqref{eq-energy}')).context.mathDigest).not.toBe(digest);
    } finally { view.destroy(); }
  });
});
