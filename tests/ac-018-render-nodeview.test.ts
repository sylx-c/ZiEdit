// @vitest-environment jsdom
// US3 T035 / US4：公式与 Mermaid 的 PM NodeView（pm/nodeviews/render.ts）。
// PM 原子节点是唯一持久数据源；渲染只是异步投影：结果只落到当前代际 / 签名的节点上；
// 源码编辑同步映射为 PM 事务；只读面不可改；主题切换重渲；占位高度承接旧阅读面「停稳不弹」（滚动锚）。
import { required } from './required';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EditorState } from 'prosemirror-state';
import { EditorView } from 'prosemirror-view';
import { markdownSchema as schema } from '../src/markdown-view/pm/schema';
import { parseMarkdown } from '../src/markdown-view/pm/markdown-parser';
import { ensureRenderService, renderNodeViewPlugin, type RenderNodeViewOptions } from '../src/markdown-view/pm/nodeviews/render';
import type { RenderResult } from '../src/markdown-view/render-service';
// RenderBlock 由 render-model 定义、render-service 转用但不转出，类型引用直接指向定义处
import type { RenderBlock } from '../src/markdown-view/render-model';

// 用例同步检查投影派发顺序，先完成服务本身的异步加载。
await ensureRenderService();
const views: EditorView[] = [];
afterEach(() => {
  views.splice(0).forEach(view => { view.destroy(); });
  document.body.replaceChildren();
  delete document.documentElement.dataset.tone;
  vi.restoreAllMocks();
});

interface Call { block: RenderBlock; dark: boolean; resolve: (result: RenderResult) => void; reject: (error: unknown) => void }
/** 渲染桩：每次请求登记一条可手动结算的调用（默认立即成图）。 */
function fakeRender() {
  const calls: Call[] = [];
  let auto = true;
  const render: NonNullable<RenderNodeViewOptions['render']> = (block, _context, dark) => new Promise<RenderResult>((resolve, reject) => {
    const call = { block, dark, resolve, reject };
    calls.push(call);
    if (auto) resolve({ html: `<svg data-sink="${calls.length}"></svg>` });
  });
  return { calls, render, manual: () => { auto = false; } };
}

function mount(markdown: string, options: { editable?: boolean } & RenderNodeViewOptions = {}) {
  const host = document.createElement('div');
  document.body.append(host);
  const view = new EditorView(host, {
    state: EditorState.create({ schema, doc: parseMarkdown(markdown), plugins: [renderNodeViewPlugin(options)] }),
    editable: () => options.editable !== false,
  });
  views.push(view);
  const nodes = () => [...view.dom.querySelectorAll<HTMLElement>('.md-render-node')];
  return { host, view, nodes };
}
const flush = async (): Promise<void> => { for (let i = 0; i < 8; i++) await Promise.resolve(); };

describe('渲染投影：加载态 → 成图 / 失败', () => {
  it('三类渲染节点各建一个 NodeView：先显示源码（loading），成图后替换为 SVG；源码仍是 PM 节点里的唯一权威', async () => {
    const fake = fakeRender();
    const { view, nodes } = mount('行内 $x^2$ 公式\n\n$$\nE = mc^2\n$$\n\n```mermaid\ngraph LR; A-->B\n```', { render: fake.render });
    expect(nodes()).toHaveLength(3);
    expect(nodes().map(node => [node.dataset.renderKind, node.dataset.renderDisplay])).toEqual([['math', '0'], ['math', '1'], ['mermaid', '1']]);
    expect(fake.calls.map(call => [call.block.kind, call.block.source, call.block.display])).toEqual([
      ['math', 'x^2', false], ['math', 'E = mc^2', true], ['mermaid', 'graph LR; A-->B', true],
    ]);
    await flush();
    for (const node of nodes()) {
      expect(required(node.querySelector<HTMLElement>('.md-render-preview')).dataset.renderState).toBe('ready');
      expect(node.querySelector('.md-render-preview svg')).not.toBeNull();
      expect(required(node.querySelector<HTMLElement>('.md-render-source')).hidden).toBe(true);
    }
    // NodeView 没有 contentDOM：文档内容不受投影影响
    expect(view.state.doc.textContent).not.toContain('<svg');
  });

  it('占位高度（滚动锚）：块级渲染节点加载期间按源码行数留高，成图后释放；同一内容再挂载沿用上次成图高度', async () => {
    const fake = fakeRender();
    fake.manual();
    const { nodes } = mount('$$\na \\\\ b\n\\\\ c\n$$\n', { render: fake.render });
    const preview = required(nodes()[0].querySelector<HTMLElement>('.md-render-preview'));
    expect(preview.dataset.renderState).toBe('loading');
    expect(preview.style.minHeight).toBe('3.2em'); // 2 行源码 × 1.6em
    // jsdom 无布局：给成图后的测量一个确定高度，核对被记住并在下次挂载时用作占位
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({ height: 77, width: 300, top: 0, left: 0, right: 300, bottom: 77, x: 0, y: 0, toJSON: () => ({}) } as DOMRect);
    fake.calls[0].resolve({ html: '<svg></svg>' });
    await flush();
    expect(preview.style.minHeight).toBe('');
    expect(preview.dataset.renderState).toBe('ready');
    const again = fakeRender();
    again.manual();
    const { nodes: second } = mount('$$\na \\\\ b\n\\\\ c\n$$\n', { render: again.render });
    expect(required(required(second()[0]).querySelector<HTMLElement>('.md-render-preview')).style.minHeight).toBe('77px');
    expect(required(required(second()[0]).querySelector<HTMLElement>('.md-render-preview')).dataset.renderState).toBe('loading');
  });

  it('渲染失败：保留源码并给出错误文案（state=error）；异常拒绝同样落到 error 态且不抛出', async () => {
    const fake = fakeRender();
    fake.manual();
    const { nodes } = mount('$$\n\\unknown{x}\n$$\n', { render: fake.render });
    fake.calls[0].resolve({ error: 'Undefined control sequence' });
    await flush();
    const preview = required(nodes()[0].querySelector<HTMLElement>('.md-render-preview'));
    expect(preview.dataset.renderState).toBe('error');
    expect(preview.querySelector('code')?.textContent).toBe('\\unknown{x}');
    expect(preview.textContent).toContain('公式渲染失败：Undefined control sequence');
    const failing = fakeRender();
    failing.manual();
    const { nodes: other } = mount('```mermaid\ngraph LR; A-->B\n```', { render: failing.render });
    failing.calls[0].reject(new Error('mermaid unavailable'));
    await flush();
    expect(required(required(other()[0]).querySelector<HTMLElement>('.md-render-preview')).dataset.renderState).toBe('error');
    expect(other()[0].querySelector('code')?.textContent).toBe('graph LR; A-->B');
  });

  it('迟到的结果不落到已变化的节点：源码变更后旧结果丢弃，只呈现新结果；销毁后不再写 DOM', async () => {
    const fake = fakeRender();
    fake.manual();
    const { view, nodes } = mount('$$\nx\n$$\n', { render: fake.render, editable: true });
    const node = () => required(view.state.doc.firstChild);
    view.dispatch(view.state.tr.setNodeMarkup(0, undefined, { ...node().attrs, source: 'y' }));
    expect(fake.calls).toHaveLength(2);
    expect(fake.calls[1].block.source).toBe('y');
    fake.calls[0].resolve({ html: '<svg data-stale="1"></svg>' }); // 旧结果迟到
    await flush();
    const preview = required(nodes()[0].querySelector<HTMLElement>('.md-render-preview'));
    expect(preview.querySelector('[data-stale]')).toBeNull();
    expect(preview.querySelector('code')?.textContent).toBe('y');
    fake.calls[1].resolve({ html: '<svg data-fresh="1"></svg>' });
    await flush();
    expect(preview.querySelector('[data-fresh]')).not.toBeNull();
    const late = fakeRender();
    late.manual();
    const { view: doomed, nodes: doomedNodes } = mount('$$\nz\n$$\n', { render: late.render });
    const target = required(doomedNodes()[0].querySelector<HTMLElement>('.md-render-preview'));
    const before = target.innerHTML;
    doomed.destroy();
    late.calls[0].resolve({ html: '<svg data-late="1"></svg>' });
    await flush();
    expect(target.innerHTML).toBe(before);
  });
});

describe('点击编辑（仅即时渲染）', () => {
  it('点击投影打开源码框，预览留在下方；每次输入同步为一个 PM 事务，预览防抖后实时更新且不退回源码占位；失焦收起；撤销一步回到旧源码', async () => {
    const fake = fakeRender();
    const { view, nodes } = mount('$$\nx^2\n$$\n', { render: fake.render, editable: true });
    const dom = nodes()[0];
    const textarea = required(dom.querySelector<HTMLTextAreaElement>('.md-render-source'));
    const preview = required(dom.querySelector<HTMLElement>('.md-render-preview'));
    await flush();
    expect(preview.dataset.renderState).toBe('ready');
    expect(dom.dataset.editable).toBe('true');
    preview.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    expect(dom.classList.contains('is-editing')).toBe(true);
    expect(textarea.hidden).toBe(false);
    expect(preview.hidden).toBe(false); // 编辑态预览仍在源码框下方
    const rendersBefore = fake.calls.length;
    textarea.value = 'x^3';
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
    // 源码同步进文档是即时的；预览按下一次按键停顿防抖（公式 150ms），此刻还没发出新的渲染请求
    expect(required(view.state.doc.firstChild).attrs.source).toBe('x^3');
    expect(fake.calls.length).toBe(rendersBefore);
    expect(preview.querySelector('svg')).not.toBeNull(); // 等待期间上一次的成图留在原处
    await vi.waitFor(() => expect(required(fake.calls.at(-1)).block.source).toBe('x^3'));
    expect(preview.querySelector('code')).toBeNull(); // 新结果到达前不闪成源码占位
    await vi.waitFor(() => expect(preview.dataset.renderState).toBe('ready'));
    expect(preview.querySelector('svg')).not.toBeNull();
    textarea.dispatchEvent(new FocusEvent('blur', { relatedTarget: document.body }));
    expect(dom.classList.contains('is-editing')).toBe(false);
    expect(textarea.hidden).toBe(true);
    view.dispatch(view.state.tr.setMeta('tick', true)); // 普通事务不触发重渲
    const count = fake.calls.length;
    await flush();
    expect(fake.calls.length).toBe(count);
  });

  it('编辑期间公式出错：预览区留着上一次的成图，错误只在源码框下的提示条里；收起编辑框后按常态呈现错误', async () => {
    const fake = fakeRender();
    const { nodes } = mount('$$\nx\n$$\n', { render: fake.render, editable: true });
    const dom = nodes()[0];
    const preview = required(dom.querySelector<HTMLElement>('.md-render-preview'));
    const issue = required(dom.querySelector<HTMLElement>('.md-render-issue'));
    await flush();
    expect(issue.hidden).toBe(true);
    fake.manual();
    preview.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    const textarea = required(dom.querySelector<HTMLTextAreaElement>('.md-render-source'));
    textarea.value = '\\unknown{x}';
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
    await vi.waitFor(() => expect(fake.calls.length).toBe(2));
    fake.calls[1].resolve({ error: 'Undefined control sequence' });
    await vi.waitFor(() => expect(issue.hidden).toBe(false));
    expect(issue.textContent).toContain('Undefined control sequence');
    expect(preview.querySelector('svg')).not.toBeNull(); // 上一次的成图没有被撤掉
    expect(preview.querySelector('.md-render-error')).toBeNull();
    expect(dom.classList.contains('has-issue')).toBe(true);
    textarea.dispatchEvent(new FocusEvent('blur', { relatedTarget: document.body }));
    await vi.waitFor(() => expect(preview.dataset.renderState).toBe('error'));
    expect(preview.querySelector('code')?.textContent).toBe('\\unknown{x}');
    expect(issue.hidden).toBe(true);
  });

  it('行内公式：源码框是一张锚定的浮动卡（不进行内排版），公式本身留在原位实时更新；失焦收卡', async () => {
    const fake = fakeRender();
    const { view, nodes } = mount('行内 $x$ 公式\n', { render: fake.render, editable: true });
    const dom = nodes()[0];
    const card = required(dom.querySelector<HTMLElement>('.md-math-card'));
    const textarea = required(dom.querySelector<HTMLTextAreaElement>('.md-render-source'));
    const preview = required(dom.querySelector<HTMLElement>('.md-render-preview'));
    expect(card.parentElement).toBe(dom);
    expect(card.hidden).toBe(true);
    await vi.waitFor(() => expect(preview.dataset.renderState).toBe('ready'));
    preview.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    expect(card.hidden).toBe(false);
    expect(textarea.closest('.md-math-card')).toBe(card);
    textarea.value = 'y^2';
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
    // 行内公式是原子节点，源码在它的属性里（不进文档的文字内容）
    expect(view.state.doc.firstChild?.child(1)?.attrs.source).toBe('y^2');
    await vi.waitFor(() => expect(required(fake.calls.at(-1)).block.source).toBe('y^2'));
    await vi.waitFor(() => expect(preview.dataset.renderState).toBe('ready'));
    textarea.dispatchEvent(new FocusEvent('blur', { relatedTarget: document.body }));
    expect(card.hidden).toBe(true);
    expect(dom.classList.contains('is-editing')).toBe(false);
  });

  it('只读面：点击 / Enter 不打开编辑器；切成只读时收起；Mod+S / Z / Y 交还外层', async () => {
    const fake = fakeRender();
    const { view, nodes } = mount('$$\nx\n$$\n', { render: fake.render, editable: false });
    const dom = nodes()[0];
    const textarea = required(dom.querySelector<HTMLTextAreaElement>('.md-render-source'));
    expect(dom.dataset.editable).toBe('false');
    expect(dom.classList.contains('is-readonly')).toBe(true);
    required(dom.querySelector('.md-render-preview')).dispatchEvent(new MouseEvent('click', { bubbles: true }));
    expect(textarea.hidden).toBe(true);
    const before = fake.calls.length;
    required(dom.querySelector('.md-render-preview')).dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    expect(textarea.hidden).toBe(true); // Enter 不打开编辑器
    expect(fake.calls.length).toBe(before);
    // 外层按键：Ctrl+Z / Ctrl+S 不被 NodeView 吞掉；普通按键在节点内被吞
    const desc = required((view as unknown as { docView: { children: Array<{ spec?: { stopEvent?(e: Event): boolean } }> } }).docView.children[0].spec);
    const keyOn = (init: KeyboardEventInit): KeyboardEvent => {
      const event = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init });
      Object.defineProperty(event, 'target', { value: required(dom.querySelector('.md-render-preview')) }); // 合成事件没有 target：指到节点内
      return event;
    };
    expect(desc.stopEvent?.(keyOn({ key: 'z', ctrlKey: true }))).toBe(false);
    expect(desc.stopEvent?.(keyOn({ key: 's', ctrlKey: true }))).toBe(false);
    expect(desc.stopEvent?.(keyOn({ key: 'y', metaKey: true }))).toBe(false);
    expect(desc.stopEvent?.(keyOn({ key: 'a' }))).toBe(true);
    expect(desc.stopEvent?.(new KeyboardEvent('keydown', { key: 'a' }))).toBe(false); // 节点外的事件不拦
    const renders = fake.calls.length;
    view.setProps({ editable: () => true }); // setProps 不触发文档更新：PluginView.update 把 editable 广播到节点 DOM
    expect(dom.dataset.editable).toBe('true');
    await flush();
    expect(fake.calls.length).toBe(renders); // editable 切换不得重渲
  });
});

describe('主题', () => {
  it('data-tone 变化以新的明暗参数重渲；明暗取值来自注入的 isDark', async () => {
    const fake = fakeRender();
    document.documentElement.dataset.tone = 'light';
    mount('$$\nx\n$$\n', { render: fake.render, isDark: () => document.documentElement.dataset.tone === 'dark' });
    expect(fake.calls[0].dark).toBe(false);
    document.documentElement.dataset.tone = 'dark';
    await vi.waitFor(() => expect(fake.calls.length).toBe(2));
    expect(fake.calls[1].dark).toBe(true);
  });
});

describe('视口惰性渲染（2026-11-24 冷矩阵首跑：挂载即请求全部公式，dense-2m 出现两次约 50 秒的主线程长任务）', () => {
  type Callback = (entries: Array<{ target: Element; isIntersecting: boolean }>) => void;
  // 观察器是模块级单例，装桩一次、三个场景顺序复用（分写成多个 it 会各自换桩而单例仍持有首个桩的回调）。
  it('不在视口内不请求（pending，占位在位）→ 接近视口才请求 → 销毁解除观察 → 主题变化只重渲已出图的节点', async () => {
    const observed = new Set<Element>();
    let callback: Callback | undefined;
    const Original = globalThis.IntersectionObserver;
    globalThis.IntersectionObserver = class {
      constructor(cb: Callback) { callback = cb; }
      observe(target: Element) { observed.add(target); }
      unobserve(target: Element) { observed.delete(target); }
      disconnect() { observed.clear(); }
      takeRecords() { return []; }
    } as unknown as typeof IntersectionObserver;
    const intersect = (targets: Element[]) => required(callback)(targets.map(target => ({ target, isIntersecting: true })));
    try {
      // ① 挂载：不在视口内，不发请求；源码占位与预留高度在位
      const fake = fakeRender();
      const { nodes } = mount('$$\nE \\\\= mc^2\n\\\\\n$$\n', { render: fake.render });
      const preview = required(nodes()[0].querySelector<HTMLElement>('.md-render-preview'));
      expect(fake.calls).toHaveLength(0);
      expect(preview.dataset.renderState).toBe('pending');
      expect(preview.querySelector('code')?.textContent).toBe('E \\\\= mc^2\n\\\\');
      expect(preview.style.minHeight).toBe('3.2em');
      expect([...observed]).toEqual([nodes()[0]]);
      // ② 接近视口：请求一次，成图后解除观察
      intersect([nodes()[0]]);
      expect(fake.calls).toHaveLength(1);
      await vi.waitFor(() => expect(preview.dataset.renderState).toBe('ready'));
      expect(observed.size).toBe(0);
      // ③ 等待视口期间被销毁：观察解除，迟到的相交通知既不请求也不写 DOM
      const doomed = fakeRender();
      const second = mount('$$\nx\n$$\n', { render: doomed.render });
      const target = second.nodes()[0];
      expect(observed.has(target)).toBe(true);
      second.view.destroy(); views.splice(views.indexOf(second.view), 1);
      expect(observed.has(target)).toBe(false);
      intersect([target]);
      expect(doomed.calls).toHaveLength(0);
      // ④ 主题变化：已出图的节点按新主题重渲；仍在等视口的节点不发请求
      const themed = fakeRender();
      themed.manual();
      const third = mount('$$\na\n$$\n\n$$\nb\n$$\n', { render: themed.render });
      intersect([third.nodes()[0]]);
      expect(themed.calls.map(call => call.block.source)).toEqual(['a']);
      themed.calls[0].resolve({ html: '<svg></svg>' });
      await flush();
      document.documentElement.dataset.tone = 'dark';
      await vi.waitFor(() => expect(themed.calls.length).toBe(2));
      expect(themed.calls.map(call => [call.block.source, call.dark])).toEqual([['a', false], ['a', true]]);
      expect(themed.calls.filter(call => call.block.source === 'b')).toHaveLength(0);
      expect(required(required(third.nodes()[1]).querySelector<HTMLElement>('.md-render-preview')).dataset.renderState).toBe('pending');
    } finally {
      if (Original) globalThis.IntersectionObserver = Original;
      else delete (globalThis as { IntersectionObserver?: unknown }).IntersectionObserver;
    }
  });
});
