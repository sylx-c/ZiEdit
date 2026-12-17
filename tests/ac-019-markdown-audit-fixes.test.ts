// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { Text } from '@codemirror/state';
import { EditorState, TextSelection } from 'prosemirror-state';
import { EditorView } from 'prosemirror-view';
import { describe, expect, it, vi } from 'vitest';
import { applyFormat } from '../src/markdown-view/mdformat';
import { buildExportIr } from '../src/markdown-view/export-ir';
import { cleanRenderHtml, diagramSourceError } from '../src/markdown-view/render-service';
import { selectionHtml, selectionPlainText } from '../src/markdown-view/pm/clipboard';
import { runMarkdownFormat } from '../src/markdown-view/pm/format';
import { isClosedInlineSyntax, syntaxEdges } from '../src/markdown-view/pm/inline-reveal';
import { markdownInputPlugins } from '../src/markdown-view/pm/input-rules';
import { parseMarkdown } from '../src/markdown-view/pm/markdown-parser';
import { serializeMarkdown } from '../src/markdown-view/pm/markdown-writer';
import { findMarkdownText, MarkdownFind } from '../src/markdown-view/pm/navigation';
import { CODE_LANGUAGES, normalizeCodeLanguage } from '../src/markdown-view/pm/nodeviews/code';
import { CODE_LANGUAGE_LOADERS } from '../src/markdown-view/pm/nodeviews/code-cm';
import { createRenderNodeView } from '../src/markdown-view/pm/nodeviews/render';
import { insertTable, runTableContextAction } from '../src/markdown-view/pm/nodeviews/table';
import { markdownSchema as schema } from '../src/markdown-view/pm/schema';

function mountView(markdown: string, editable = true): { view: EditorView; host: HTMLElement } {
  const host = document.createElement('div');
  document.body.append(host);
  const state = EditorState.create({ doc: parseMarkdown(markdown), plugins: markdownInputPlugins() });
  const view = new EditorView(host, { state, editable: () => editable });
  return { view, host };
}

describe('Markdown 全面审计缺陷与体验回归', () => {
  it('Bug 1 & Bug 17: 扩展提示块配色不用 :where 降权，脚注定义展示标签伪元素', () => {
    const css = readFileSync(resolve('src/markdown-view/pm/styles.css'), 'utf8');
    expect(css).not.toMatch(/\.md-prose\s+:where\(\[data-callout=/);
    expect(css).toContain('.md-prose :is([data-callout="bug"],[data-callout="error"],[data-callout="failure"],[data-callout="fail"],[data-callout="danger"]){--callout-color:var(--c-red)}');
    expect(css).toContain('.md-prose [data-footnote-def]::before{content:"[" attr(data-footnote-def) "]"');
  });

  it('Bug 2: 行内 Markdown 标记内夹杂孤立 HTML 闭合标签不崩溃，保留外层标记与孤立源码', () => {
    for (const sample of [
      '**a </strong>b**',
      '*a </em>b*',
      '~~a </del>b~~',
      '==a </mark>b==',
      '[a </a>b](https://example.com)',
    ]) {
      const doc = parseMarkdown(sample);
      expect(doc.childCount, sample).toBe(1);
      const paragraph = doc.firstChild;
      expect(paragraph?.textContent, sample).toContain('a ');
      expect(paragraph?.textContent, sample).toContain('b');
    }
  });

  it('Bug 3: 非方阵表格左右移列不因行下标误取列下标而抛 RangeError', () => {
    const md = '| A | B | C | D |\n| --- | --- | --- | --- |\n| 1 | 2 | 3 | 4 |';
    const { view, host } = mountView(md);
    try {
      // 光标落到第 1 行（表头）第 4 列（索引 3 > 总行数 2）
      let col4Pos = -1;
      view.state.doc.descendants((node, pos) => {
        if (node.isText && node.text === 'D') { col4Pos = pos; return false; }
        return true;
      });
      expect(col4Pos).toBeGreaterThan(0);
      view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, col4Pos)));
      expect(runTableContextAction(view, 'moveColLeft')).toBe(true);
      const out = serializeMarkdown(view.state.doc);
      expect(out).toContain('| A | B | D | C |');
      expect(out).toContain('| 1 | 2 | 4 | 3 |');
    } finally {
      view.destroy();
      host.remove();
    }
  });

  it('Bug 4 & Bug 5 & Bug 16: 先挂 Mermaid 不污染公式上下文；同图重写独立 SVG id；行内展示公式传递 display=true', async () => {
    const md = [
      '```mermaid',
      'graph LR',
      'A-->B',
      '```',
      '',
      '```mermaid',
      'graph LR',
      'A-->B',
      '```',
      '',
      '$$',
      '\\newcommand{\\foo}{x}',
      '\\label{eq:one}',
      '$$',
      '',
      'Inline display \\[\\foo\\] and $$\\ref{eq:one}$$ text.',
    ].join('\n');
    const seenContexts: Array<{ kind: string; display: boolean; mathBatch: boolean; mathDigest: string }> = [];
    const render = vi.fn(async (block: { kind: string; display: boolean }, context: { mathBatch: boolean; mathDigest: string }) => {
      seenContexts.push({ kind: block.kind, display: block.display, mathBatch: context.mathBatch, mathDigest: context.mathDigest });
      if (block.kind === 'mermaid') {
        return { html: '<svg id="graph-1"><style>#graph-1 .edge{stroke:#000}</style><defs><marker id="arrow"></marker></defs><path marker-end="url(#arrow)"/></svg>' };
      }
      return { html: '<mjx-container><svg></svg></mjx-container>' };
    });
    const host = document.createElement('div');
    document.body.append(host);
    const view = new EditorView(host, {
      state: EditorState.create({ doc: parseMarkdown(md) }),
      nodeViews: {
        math_block: createRenderNodeView({ render }),
        math_inline: createRenderNodeView({ render }),
        mermaid_block: createRenderNodeView({ render }),
      },
    });
    try {
      // 等三处公式都取得全文渲染上下文，再核对宏、编号与展示模式。
      await vi.waitFor(() => expect(seenContexts.filter(entry => entry.kind === 'math').length).toBeGreaterThanOrEqual(3));
      const mathCalls = seenContexts.filter(entry => entry.kind === 'math');
      expect(mathCalls.length).toBeGreaterThanOrEqual(3);
      for (const call of mathCalls) {
        expect(call.mathBatch).toBe(true);
        expect(call.mathDigest).not.toBe('[]');
        expect(call.display).toBe(true);
      }
      const svgs = Array.from(host.querySelectorAll('.md-render-node[data-render-kind="mermaid"] svg'));
      expect(svgs.length).toBe(2);
      expect(svgs[0]?.id).not.toBe(svgs[1]?.id);
      const marker0 = svgs[0]?.querySelector('marker')?.id;
      const marker1 = svgs[1]?.querySelector('marker')?.id;
      expect(marker0).toBeTruthy();
      expect(marker0).not.toBe(marker1);
      expect(svgs[0]?.querySelector('path')?.getAttribute('marker-end')).toBe(`url(#${marker0})`);
      expect(svgs[1]?.querySelector('path')?.getAttribute('marker-end')).toBe(`url(#${marker1})`);
    } finally {
      view.destroy();
      host.remove();
    }
  });

  it('Bug 6: 行内展开支持非配对括号、完整 HTML 定界符识别与带空格上下标保真', () => {
    expect(isClosedInlineSyntax('**1) 第一步**')).toBe(true);
    expect(isClosedInlineSyntax('**arr[0**')).toBe(true);
    expect(isClosedInlineSyntax('[官网](https://a.b')).toBe(false);
    expect(syntaxEdges('<strong>「重点」</strong>')).toEqual({ open: 8, close: 9 });
    expect(syntaxEdges('<em>C++</em>')).toEqual({ open: 4, close: 5 });
    expect(syntaxEdges('<del>旧</del>')).toEqual({ open: 5, close: 6 });
    expect(syntaxEdges('<mark> x </mark>')).toEqual({ open: 6, close: 7 });
    expect(syntaxEdges('<sup>hello world</sup>')).toEqual({ open: 5, close: 6 });
    expect(syntaxEdges('<sub>a b</sub>')).toEqual({ open: 5, close: 6 });

    const { view, host } = mountView('<sup>hello world</sup>');
    try {
      // 光标移入带空格上标，就地展开不得退化成无法重解析的 ^hello world^
      view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, 3)));
      expect(view.state.doc.textContent).toBe('<sup>hello world</sup>');
    } finally {
      view.destroy();
      host.remove();
    }
  });

  it('Bug 7: 段落内的单行 $$...$$ 按行内展示公式解析并无损往返', () => {
    const doc = parseMarkdown('See $$x+1$$ and more');
    const children: Array<{ type: string; text?: string; display?: boolean; markup?: string }> = [];
    doc.firstChild?.forEach(child => {
      children.push(child.isText ? { type: 'text', text: child.text } : {
        type: child.type.name, display: Boolean(child.attrs.display), markup: String(child.attrs.markup),
      });
    });
    expect(children).toEqual([
      { type: 'text', text: 'See ' },
      { type: 'math_inline', display: true, markup: '$$' },
      { type: 'text', text: ' and more' },
    ]);
    expect(serializeMarkdown(doc)).toBe('See $$x+1$$ and more');
  });

  it('Bug 8: 表格单元格内 raw_inline 含竖线写回时转义，不撕裂列结构', () => {
    const raw = schema.nodes.raw_inline.create(null, schema.text('<span>a|b</span>'));
    const table = schema.nodes.table.create(null, [
      schema.nodes.table_row.create(null, [
        schema.nodes.table_header.create(null, schema.nodes.paragraph.create(null, schema.text('Col1'))),
        schema.nodes.table_header.create(null, schema.nodes.paragraph.create(null, schema.text('Col2'))),
      ]),
      schema.nodes.table_row.create(null, [
        schema.nodes.table_cell.create(null, schema.nodes.paragraph.create(null, raw)),
        schema.nodes.table_cell.create(null, schema.nodes.paragraph.create(null, schema.text('ok'))),
      ]),
    ]);
    const written = serializeMarkdown(schema.nodes.doc.create(null, table));
    expect(written).toContain('<span>a\\|b</span>');
    const reparsed = parseMarkdown(written);
    expect(reparsed.firstChild?.type.name).toBe('table');
    expect(reparsed.firstChild?.child(1).childCount).toBe(2);
  });

  it('Bug 9: 列表内嵌套脚注续行往返不再叠加 4 空格缩进', () => {
    const md = '- item\n\n  [^1]: first\n\n      second';
    const doc1 = parseMarkdown(md);
    const out1 = serializeMarkdown(doc1);
    const doc2 = parseMarkdown(out1);
    const out2 = serializeMarkdown(doc2);
    expect(out2).toBe(out1);
    expect(out2).not.toContain('          second');
  });

  it('Bug 10 & UX 3: 扩展提示块/折叠/自定义标题贯穿源码格式、导出 IR、剪贴板、查找，且空行后无多余空段落', async () => {
    // UX 3: 空行后与非段落首块无多余空段落
    const docBlank = parseMarkdown('> [!NOTE] Custom Title\n>\n> Body line');
    expect(docBlank.firstChild?.type.name).toBe('callout');
    expect(docBlank.firstChild?.attrs.title).toBe('Custom Title');
    expect(docBlank.firstChild?.childCount).toBe(1);
    expect(docBlank.firstChild?.firstChild?.textContent).toBe('Body line');

    const docList = parseMarkdown('> [!TIP] Steps\n> - one');
    expect(docList.firstChild?.childCount).toBe(1);
    expect(docList.firstChild?.firstChild?.type.name).toBe('bullet_list');

    // mdformat: 扩展类型切换与解除保留折叠与标题
    const switched = applyFormat(Text.of(['> [!BUG]- Crash info']), [{ from: 0, to: 0 }], 'callout:NOTE');
    // applyFormat 的返回类型按 ChangeSpec 声明；运行期这里是一条带字符串切片的替换步骤
    expect((switched.changes[0] as { insert?: unknown } | undefined)?.insert).toBe('> [!NOTE]- Crash info');

    // export-ir: 映射扩展类型并保留自定义标题
    const ir = await buildExportIr('> [!BUG]- My Bug\n> details\n\n> [!SUCCESS]\n> done', { title: 't', docPath: null });
    expect(ir.blocks[0]).toMatchObject({ type: 'callout', kind: 'caution', title: 'My Bug' });
    expect(ir.blocks[1]).toMatchObject({ type: 'callout', kind: 'tip', title: 'Success' });

    // clipboard & navigation: 复制与查找覆盖自定义标题
    const { view, host } = mountView('> [!BUG]- UniqueTitle\n> BodyText');
    try {
      view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, 0, view.state.doc.content.size)));
      expect(selectionHtml(view)).toContain('<strong>UniqueTitle</strong>');
      expect(selectionPlainText(view)).toContain('UniqueTitle');
      const hits = [...findMarkdownText(view.state.doc, 'UniqueTitle', { caseSensitive: false, wholeWord: false, regex: false })];
      expect(hits.length).toBe(1);
      const find = new MarkdownFind(view, host);
      find.show('UniqueTitle');
      find.step(1);
      find.destroy();
      // 提示块标题里同一个词出现两次：两处命中落在同一个零宽位置，逐个走向前 / 向后都要各走到一次
      const repeated = mountView('> [!BUG]- Repeat Repeat\n> BodyText');
      try {
        const find2 = new MarkdownFind(repeated.view, repeated.host);
        const run = (direction: 1 | -1): number | null => (find2 as unknown as { run(needle: string, options: object, direction: 1 | -1, jump: boolean): { hit: { col: number } | null } })
          .run('Repeat', { caseSensitive: false, wholeWord: false, regex: false }, direction, true).hit?.col ?? null;
        expect([run(1), run(1), run(1), run(-1), run(-1), run(-1)]).toEqual([1, 8, 1, 8, 1, 8]);
        find2.destroy();
      } finally { repeated.view.destroy(); repeated.host.remove(); }
    } finally {
      view.destroy();
      host.remove();
    }
  });

  it('Bug 11: 输入 ```mermaid 回车与切换语言为 mermaid 均生成 mermaid_block', () => {
    const host = document.createElement('div');
    document.body.append(host);
    const doc = schema.nodes.doc.create(null, schema.nodes.paragraph.create(null, schema.text('```mermaid')));
    const view = new EditorView(host, { state: EditorState.create({ doc, plugins: markdownInputPlugins() }) });
    try {
      const end = (view.state.doc.firstChild?.content.size ?? 0) + 1;
      view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, end)));
      view.someProp('handleKeyDown', fn => fn(view, new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })));
      expect(view.state.doc.firstChild?.type.name).toBe('mermaid_block');
    } finally {
      view.destroy();
      host.remove();
    }

    const { view: view2, host: host2 } = mountView('```txt\ngraph LR\nA-->B\n```');
    try {
      const langInput = host2.querySelector<HTMLInputElement>('.md-code-language');
      expect(langInput).toBeTruthy();
      if (langInput) {
        langInput.value = 'mermaid';
        langInput.dispatchEvent(new Event('change', { bubbles: true }));
      }
      expect(view2.state.doc.firstChild?.type.name).toBe('mermaid_block');
      expect(view2.state.doc.firstChild?.attrs.source).toBe('graph LR\nA-->B');
    } finally {
      view2.destroy();
      host2.remove();
    }
  });

  it('Bug 12: 在 <details><summary> 内插入分隔线与表格不撕裂折叠块', () => {
    for (const action of ['hr', 'table'] as const) {
      const { view, host } = mountView('<details open>\n<summary>Title</summary>\n\nBody\n</details>');
      try {
        // 光标落在 summary 内部
        view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, 4)));
        const ok = action === 'hr' ? runMarkdownFormat(view, 'hr') : insertTable(view, 2, 2);
        expect(ok, action).toBe(true);
        expect(view.state.doc.childCount, action).toBe(1);
        expect(view.state.doc.firstChild?.type.name, action).toBe('details');
        expect(view.state.doc.firstChild?.child(0).type.name, action).toBe('details_summary');
        expect(view.state.doc.firstChild?.child(1).type.name, action).toBe(action === 'hr' ? 'horizontal_rule' : 'table');
      } finally {
        view.destroy();
        host.remove();
      }
    }
  });

  it('Bug 13: 含独立 = 行的多行高亮退回 <mark> 写回，不误变成 Setext H1', () => {
    const highlighted = schema.text('title\n=\nx', [schema.marks.highlight.create()]);
    const doc = schema.nodes.doc.create(null, schema.nodes.paragraph.create(null, highlighted));
    const written = serializeMarkdown(doc);
    expect(written).toContain('<mark>');
    const reparsed = parseMarkdown(written);
    expect(reparsed.firstChild?.type.name).toBe('paragraph');
    expect(reparsed.firstChild?.firstChild?.marks.some(m => m.type === schema.marks.highlight)).toBe(true);
  });

  it('Bug 14: 表格首行上方插行与删首行均维持 table_header，悬浮删表对唯一表留空段落', () => {
    const md = '| H1 | H2 |\n| :--- | ---: |\n| A | B |';
    const { view, host } = mountView(md);
    try {
      // 在表头首行上方插行
      view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, 4)));
      expect(runTableContextAction(view, 'rowAbove')).toBe(true);
      const tableAfterAdd = view.state.doc.firstChild;
      expect(tableAfterAdd?.child(0).child(0).type.name).toBe('table_header');
      expect(tableAfterAdd?.child(0).child(0).attrs.align).toBe('left');
      expect(tableAfterAdd?.child(1).child(0).type.name).toBe('table_cell');

      // 删除表头首行，新首行升级为 table_header
      view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, 4)));
      expect(runTableContextAction(view, 'deleteRow')).toBe(true);
      const tableAfterDel = view.state.doc.firstChild;
      expect(tableAfterDel?.child(0).child(0).type.name).toBe('table_header');

      // 悬浮工具条删唯一表不留空文档
      const buttons = Array.from(host.querySelectorAll<HTMLButtonElement>('.md-table-btn'));
      const deleteBtn = buttons[buttons.length - 1];
      deleteBtn?.click();
      expect(view.state.doc.childCount).toBe(1);
      expect(view.state.doc.firstChild?.type.name).toBe('paragraph');
    } finally {
      view.destroy();
      host.remove();
    }
  });

  it('Bug 15: 行内公式剔除换行、块级公式内含独立 $$ 行写回安全往返', () => {
    const inlineDoc = schema.nodes.doc.create(null, schema.nodes.paragraph.create(null,
      schema.nodes.math_inline.create({ source: 'a\n+b', markup: '$', display: false })));
    const inlineOut = serializeMarkdown(inlineDoc);
    expect(inlineOut).toBe('$a +b$');

    const blockDoc = schema.nodes.doc.create(null, schema.nodes.math_block.create({
      source: 'x = 1\n$$\ny = 2', markup: '$$', display: true,
    }));
    const blockOut = serializeMarkdown(blockDoc);
    const reparsed = parseMarkdown(blockOut);
    expect(reparsed.childCount).toBe(1);
    expect(reparsed.firstChild?.type.name).toBe('math_block');
    expect(reparsed.firstChild?.attrs.source).toBe('x = 1\n$$\ny = 2');
  });

  it('UX 1: Mermaid 放行合法换行/构造型/泛型/纯 title YAML 头，同时拦截 config 与危险 HTML/CSS', () => {
    expect(diagramSourceError('graph LR\nA["第一行<br/>第二行"] --> B["a<br>b"]')).toBeNull();
    expect(diagramSourceError('classDiagram\nclass Service {\n  <<interface>>\n  +find() List<String>\n}')).toBeNull();
    expect(diagramSourceError('---\ntitle: System Architecture\n---\ngraph LR\nA --> B')).toBeNull();
    expect(diagramSourceError('---\nconfig:\n  theme: dark\n---\ngraph LR')).toBe('MERMAID_UNSUPPORTED');
    expect(diagramSourceError('graph LR\nA["<img src=x>"]')).toBe('MERMAID_UNSUPPORTED');
    expect(diagramSourceError('graph LR\nA["x<script>alert(1)</script>"]')).toBe('MERMAID_UNSUPPORTED');
    expect(cleanRenderHtml('<svg><g style="background:\\75rl(https://evil.test)"></g></svg>')).not.toContain('evil.test');
    expect(cleanRenderHtml('<svg><g style="background:image-set(url(https://evil.test) 1x)"></g></svg>')).not.toContain('evil.test');
  });

  it('UX 2: 代码块语言按首词归一并单独启用 JSX/TSX 加载器', () => {
    expect(normalizeCodeLanguage('ts title=a.ts')).toBe('TypeScript');
    expect(normalizeCodeLanguage('py {1,3}')).toBe('Python');
    expect(normalizeCodeLanguage('jsx')).toBe('JSX');
    expect(normalizeCodeLanguage('tsx title=App.tsx')).toBe('TSX');
    expect(CODE_LANGUAGES).toContain('JSX');
    expect(CODE_LANGUAGES).toContain('TSX');
    expect(typeof CODE_LANGUAGE_LOADERS.JSX).toBe('function');
    expect(typeof CODE_LANGUAGE_LOADERS.TSX).toBe('function');
  });

  it('UX 4: DetailsNodeView 提供独立切换按钮回写 attrs.open，编辑 summary 不误折合', () => {
    const { view, host } = mountView('<details>\n<summary>Overview</summary>\n\nBody\n</details>', true);
    try {
      const details = host.querySelector('details');
      const toggle = host.querySelector<HTMLButtonElement>('.md-details-toggle');
      const summary = host.querySelector('summary');
      expect(details).toBeTruthy();
      expect(toggle).toBeTruthy();
      expect(details?.hasAttribute('open')).toBe(false);
      // 可编辑态点击 summary 不切换 open
      summary?.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
      expect(view.state.doc.firstChild?.attrs.open).toBe(false);
      // 点击独立切换按钮回写 attrs.open 并同步原生 details[open]
      toggle?.click();
      expect(view.state.doc.firstChild?.attrs.open).toBe(true);
      expect(details?.hasAttribute('open')).toBe(true);
      expect(serializeMarkdown(view.state.doc)).toContain('<details open>');
    } finally {
      view.destroy();
      host.remove();
    }
  });
});
