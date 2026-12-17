// @vitest-environment jsdom
// 007-AC-33 离线公式与图表（US8 退役旧静态渲染管线后的迁移版）：
// - 「哪些源码成为渲染节点」的索引口径改由 PM 解析器承担（math_inline / math_block / mermaid_block 节点）；
// - 渲染服务本体（SVG 净化、图表源码安全、挂载 / 取消 / 合并 / 主题）仍由 render-service 承担，PM 的公式与 Mermaid NodeView 复用；
// - 旧阅读面的水合分片（hydrateRenders：视口邻域、分片让出、登记簿）随静态渲染管线退役，PM 按节点挂载、没有整篇水合。
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Node as ProseMirrorNode } from 'prosemirror-model';
import { parseMarkdown } from '../src/markdown-view/pm/markdown-parser';
import { cleanRenderHtml, createRenderContext, diagramSourceError } from '../src/markdown-view/render-service';

afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); document.body.replaceChildren(); });

/** 文档里全部指定类型节点的 source 属性（按出现顺序）。 */
function sources(doc: ProseMirrorNode, type: string): string[] {
  const out: string[] = [];
  doc.descendants(node => { if (node.type.name === type) out.push(String(node.attrs.source)); return true; });
  return out;
}

describe('007-AC-33 离线公式与图表', () => {
  it('索引只认闭合公式与图表：代码、行内代码、转义、Front Matter、未闭合定界都不成为渲染节点', () => {
    const source = '---\nvalue: $not$\n---\n\n$x^2$ ` $code$ ` \\$escaped$\n\n$$\n\\begin{matrix}1&2\\\\3&4\\end{matrix}\n$$\n\n~~~mermaid\ngraph LR; A-->B\n~~~\n\n~~~js\n$code$\n~~~\n\n$$\n$unfinished$';
    const doc = parseMarkdown(source);
    expect(sources(doc, 'math_inline')).toEqual(['x^2']);
    expect(sources(doc, 'math_block')).toEqual(['\\begin{matrix}1&2\\\\3&4\\end{matrix}']);
    expect(sources(doc, 'mermaid_block')).toEqual(['graph LR; A-->B']);
    expect(doc.textContent).toContain('$code$'); // 代码块原样
    expect(doc.textContent).toContain('$escaped$'); // 转义定界符不成公式
    const frontMatter: ProseMirrorNode[] = [];
    doc.descendants(node => { if (node.type.name === 'front_matter') frontMatter.push(node); return true; });
    expect(frontMatter).toHaveLength(1);
    expect(JSON.stringify(frontMatter[0]!.attrs) + frontMatter[0]!.textContent).toContain('value: $not$'); // Front Matter 原样，不成公式
    // 未闭合的 $$ 不成块：保持源码文本
    expect(sources(doc, 'math_block')).toHaveLength(1);
  });

  it('块公式中的 Markdown 不创建标题；引用内的块公式去掉引用前缀、保留公式换行', () => {
    const doc = parseMarkdown('> $$\n> a+b\n> $$\n\n$$\n# not heading\n$$\n\n# Heading');
    expect(sources(doc, 'math_block')).toEqual(['a+b', '# not heading']);
    const headings: string[] = [];
    doc.descendants(node => { if (node.type.name === 'heading') headings.push(node.textContent); return true; });
    expect(headings).toEqual(['Heading']);
  });

  it('未闭合的块公式不成为渲染节点，源码逐字保留', () => {
    const source = '$x$ \\$literal$ `$code$`\n\n$$\nunclosed';
    const doc = parseMarkdown(source);
    expect(sources(doc, 'math_inline')).toEqual(['x']);
    expect(sources(doc, 'math_block')).toEqual([]);
    expect(doc.textContent).toContain('$$\nunclosed');
    expect(doc.textContent).toContain('$literal$');
    expect(doc.textContent).toContain('$code$');
  });

  it('表格单元格内的行内公式与整面同一节点类型（片段与整面同构）', () => {
    const doc = parseMarkdown('| A |\n|---|\n| $c^2$ |');
    expect(sources(doc, 'math_inline')).toEqual(['c^2']);
    let insideCell = false;
    doc.descendants(node => {
      if (node.type.name === 'table_cell') insideCell = true;
      if (node.type.name === 'math_inline') expect(insideCell).toBe(true);
      return true;
    });
    const both = parseMarkdown('$x^2$\n\n```mermaid\ngraph LR; A-->B\n```');
    expect([both.firstChild?.type.name, both.lastChild?.type.name]).toEqual(['paragraph', 'mermaid_block']);
  });

  it('SVG 保留本地 marker 与字形，移除事件、外部引用和可执行节点', () => {
    const root = document.createElement('div');
    root.innerHTML = cleanRenderHtml('<svg><script>alert(1)</script><foreignObject><img src="https://x"></foreignObject><image href="https://x"/><g onclick="go()" style="fill:url(https://x)"><use href="#glyph"/><use href="https://x"/><path marker-end="url(\'#arrow\')"/></g></svg>');
    expect(root.querySelector('script,foreignObject,image,[onclick],[style]')).toBeNull();
    expect(root.querySelector('use')?.getAttribute('href')).toBe('#glyph');
    expect(root.querySelectorAll('use')[1]!.hasAttribute('href')).toBe(false);
    expect(root.querySelector('path')?.getAttribute('marker-end')).toBe("url('#arrow')");
  });

  it('图表在进入库之前拒绝配置覆盖及图片/脚本资源入口', () => {
    for (const source of ['%%{init: {securityLevel:"loose"}}%%\ngraph LR; A-->B', 'graph LR\nA@{ img:"https://x" }',
      'graph LR\nA["<img src=x>"]', 'graph LR\nclick A callback', '---\nconfig:\n---\ngraph LR']) expect(diagramSourceError(source)).toBeTruthy();
    expect(diagramSourceError('flowchart LR\nA[Start] --> B{Save?}')).toBeNull();
  });

  it('异步结果只回填当前节点，相同公式请求合并，取消后不覆盖源码', async () => {
    vi.resetModules();
    let complete!: () => void;
    const typeset = vi.fn(async () => {
      await new Promise<void>(resolve => { complete = resolve; });
      const node = document.createElement('span');
      node.innerHTML = '<svg><path d="M0 0L1 1"/></svg>';
      return node;
    });
    const append = document.head.append.bind(document.head);
    vi.spyOn(document.head, 'append').mockImplementation((...nodes: (Node | string)[]) => {
      const script = nodes[0] as HTMLScriptElement;
      if (script.tagName !== 'SCRIPT') return append(...nodes);
      Object.assign(window, { MathJax: { startup: { promise: Promise.resolve() }, texReset: vi.fn(),
        tex2svgPromise: (source: string) => source === '\\begingroupSandbox' ? Promise.resolve(document.createElement('span')) : typeset(), typesetClear: vi.fn(),
        getMetricsFor: () => ({ em: 16, ex: 8, containerWidth: 1e6, scale: 1, family: '' }) } });
      queueMicrotask(() => script.onload?.(new Event('load')));
    });
    const { mountRender, __mathDebugState } = await import('../src/markdown-view/render-service');
    const block = { kind: 'math' as const, source: 'x^2', display: false, from: 0, to: 5 };
    const context = createRenderContext([block]);
    const first = document.createElement('span'), second = document.createElement('span');
    let current = true;
    mountRender(first, block, context, false, () => current);
    const cancel = mountRender(second, block, context, false);
    await vi.waitFor(() => expect(typeset).toHaveBeenCalledTimes(1));
    current = false; cancel(); complete();
    // 请求链跑完（结果入缓存）再挂第三个：此刻前两个目标都已作废，结果不该写进它们
    await vi.waitFor(() => expect(__mathDebugState().pending).toEqual([]));
    expect(first.textContent).toBe('x^2'); expect(second.textContent).toBe('x^2');
    const third = document.createElement('span'); mountRender(third, block, context, false);
    await vi.waitFor(() => expect(third.dataset.renderState).toBe('ready'));
    expect(typeset).toHaveBeenCalledTimes(1);
    expect(document.querySelector('.md-render-stage')).toBeNull();
  });

  it('主题切换作废旧图结果，组合结束后再回填且销毁后不继续订阅', async () => {
    vi.resetModules();
    document.documentElement.dataset.tone = 'light';
    let theme = '', release!: () => void, held = true;
    const updated = vi.fn();
    const render = vi.fn(async () => {
      const selected = theme;
      if (render.mock.calls.length === 1) await new Promise<void>(resolve => { release = resolve; });
      return { svg: '<svg><text>' + selected + '</text></svg>' };
    });
    const append = document.head.append.bind(document.head);
    vi.spyOn(document.head, 'append').mockImplementation((...nodes: (Node | string)[]) => {
      const script = nodes[0] as HTMLScriptElement;
      if (script.tagName !== 'SCRIPT' || script.type !== 'module') return append(...nodes);
      queueMicrotask(() => window.dispatchEvent(new CustomEvent('ZiEdit-mermaid-loaded', { detail: {
        initialize: (config: { theme: string }) => { theme = config.theme; }, render,
      } })));
    });
    const { mountRender } = await import('../src/markdown-view/render-service');
    const target = document.createElement('div'); document.body.append(target);
    const block = { kind: 'mermaid' as const, source: 'flowchart LR\nA-->Theme', display: true, from: 0, to: 30 };
    const cancel = mountRender(target, block, createRenderContext([block]), false, () => true, updated, () => held);
    await vi.waitFor(() => expect(render).toHaveBeenCalledTimes(1));
    document.documentElement.dataset.tone = 'dark';
    // 等深色重挂载已登记，再释放串行队列里的首个渲染。
    await vi.waitFor(() => expect(updated).toHaveBeenCalledTimes(2));
    release();
    // 等第二次初始化已选择深色主题。
    await vi.waitFor(() => expect(theme).toBe('dark'));
    await vi.waitFor(() => expect(render).toHaveBeenCalledTimes(2));
    expect(target.textContent).toBe(block.source);
    held = false;
    await vi.waitFor(() => expect(target.dataset.renderState).toBe('ready'));
    expect(target.textContent).toBe('dark');
    cancel(); document.documentElement.dataset.tone = 'light';
    vi.useFakeTimers();
    // 保留原 100ms 观察窗：取消后切浅色也不得新增渲染。
    await vi.advanceTimersByTimeAsync(100);
    expect(render).toHaveBeenCalledTimes(2); expect(target.textContent).toBe('dark');
  });
});
