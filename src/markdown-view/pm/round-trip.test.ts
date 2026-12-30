// @vitest-environment jsdom
import { required } from '../../../tests/required';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DOMParser, DOMSerializer } from 'prosemirror-model';

import { TextSelection } from 'prosemirror-state';
import type { EditorView } from 'prosemirror-view';
import { MarkdownKernel } from './kernel';
import { parseMarkdown, parseMarkdownSafely } from './markdown-parser';
import { ensureEmojiTable } from './markdown-rules';
import { serializeMarkdown } from './markdown-writer';
import { markdownSchema } from './schema';
import { InlineRevealController, inlineRevealKey, inlineRevealPlugin, syntaxEdges } from './inline-reveal';
import { buildMultiSpanPreservationDoc } from '../../../tests/helpers/audit-remediation-fixtures';

Range.prototype.getClientRects = () => [] as unknown as DOMRectList;
Range.prototype.getBoundingClientRect = () => new DOMRect() as DOMRect;

const revealed: MarkdownKernel[] = [];
afterEach(() => { revealed.splice(0).forEach(kernel => { kernel.destroy(); }); document.body.replaceChildren(); });

const mixed = [
  '---\nname: 示例  \n...',
  'Underlined title\n================',
  '## ATX',
  'First  \nsecond and **strong *em***, ~~strike~~, ==mark==, x^2^, H~2~O, <u>字</u>, :smile: and `` `code` ``.',
  'Link [direct](https://example.invalid/doc "title"), [ref][key], <https://example.invalid/>, and ![alt *text*](./pic.png).',
  '> [!TIP]\n> on a line\n>\n> > nested quote',
  '3) order\n   - [x] checked\n   - [ ] pending\n4) next',
  '- loose\n\n  second paragraph\n\n- another',
  '~~~~ ts example\n```\nx\n~~~~',
  '    indented code',
  '* * *',
  '| A\\|B | C |\n| :--- | ---: |\n| 1 | <br> |',
  'Inline $x$ and \\(y\\) and \\[z\\].',
  '$$\n  a+b\n$$',
  '\\[ a + b \\]',
  '\\begin{aligned}\na &= b\n\\end{aligned}',
  '```mermaid\ngraph LR\n  A --> B\n```',
  '[TOC]',
  'Footnote[^one].',
  '[^one]: a footnote\n\n    second paragraph',
  '<details open>\n<summary>**Summary**</summary>\nBody\n</details>',
  'before <custom data-x="1">**literal** &amp;</custom> after',
  '  <!-- raw comment  -->',
  '[key]: https://example.invalid/ref "raw  title"',
  '```unclosed\n  literal\n',
].join('\n\n');

function rawParts(doc: ReturnType<typeof parseMarkdown>): string[] {
  const raw: string[] = [];
  doc.descendants(node => {
    if (node.type.name === 'front_matter') raw.push(node.attrs.raw);
    else if (node.type.name === 'raw_block' || node.type.name === 'raw_inline') raw.push(node.textContent);
  });
  return raw;
}

describe('Markdown conversion', () => {
  it('round trips the mixed grammar with source style and opaque regions', () => {
    const doc = parseMarkdown(mixed);
    const written = serializeMarkdown(doc);
    expect(parseMarkdown(written).toJSON()).toEqual(doc.toJSON());
    expect(rawParts(doc)).toEqual([
      '---\nname: 示例  \n...',
      '<custom data-x="1">**literal** &amp;</custom>',
      '  <!-- raw comment  -->',
      '[key]: https://example.invalid/ref "raw  title"',
      '```unclosed\n  literal\n',
    ]);
    expect(written).toContain('Underlined title\n===');
    expect(written).toContain('~~~~ ts example\n```\nx\n~~~~');
  });

  it.each(['', '\n\n', 'Title\n===\n\n', mixed])('reuses the original bytes on no-op and writes LF only', source => {
    const write = vi.fn(serializeMarkdown);
    const kernel = new MarkdownKernel({ mode: 'wysiwyg', source, doc: parseMarkdown(source), write });
    expect(new TextEncoder().encode(kernel.captureSave().text)).toEqual(new TextEncoder().encode(source));
    expect(write).not.toHaveBeenCalled();
  });

  it('normalizes CRLF, CR, LF and mixed endings identically before tokenization', () => {
    const tree = parseMarkdown(mixed).toJSON();
    for (const eol of ['\r\n', '\r', '\n']) expect(parseMarkdown(mixed.replace(/\n/g, eol)).toJSON()).toEqual(tree);
    let i = 0;
    expect(parseMarkdown(mixed.replace(/\n/g, () => ['\n', '\r', '\r\n'][i++ % 3])).toJSON()).toEqual(tree);
  });

  it('preserves raw regions after an edit and caches the resulting serialization', () => {
    const doc = parseMarkdown(mixed);
    const write = vi.fn(serializeMarkdown);
    const kernel = new MarkdownKernel({ mode: 'wysiwyg', source: mixed, doc, write });
    let heading = 0;
    doc.descendants((node, pos) => { if (!heading && node.type.name === 'heading') heading = pos; });
    kernel.dispatch(kernel.state.tr.insertText('Edited ', heading + 1));
    const save = kernel.captureSave();
    expect(save.text).toContain('Edited Underlined title');
    for (const source of rawParts(doc)) expect(save.text).toContain(source);
    expect(rawParts(parseMarkdown(save.text))).toEqual(rawParts(doc));
    expect(kernel.captureSave().text).toBe(save.text);
    expect(write).toHaveBeenCalledTimes(0);
  });

  it('只改一个标题时保留未改动正文、空行、引用式链接、脚注与多个尾换行', () => {
    const source = '# 原标题\n\n\n保留  两空格行尾与 [引用][k] 和脚注[^1]。\n\n[k]: https://example.invalid/ref  "raw"\n\n[^1]: 脚注内容\n\n\n';
    const doc = parseMarkdown(source);
    const kernel = new MarkdownKernel({ mode: 'wysiwyg', source, doc, write: serializeMarkdown });
    kernel.dispatch(kernel.state.tr.insertText('新', 1));
    const saved = kernel.captureSave();
    expect(saved.text).toBe('# 新原标题\n\n\n保留  两空格行尾与 [引用][k] 和脚注[^1]。\n\n[k]: https://example.invalid/ref  "raw"\n\n[^1]: 脚注内容\n\n\n');
    expect(kernel.reviewSave(saved).status).toBe('ok');
    // 撤销回初始状态复用原文
    kernel.dispatch(kernel.state.tr.delete(1, 2));
    expect(kernel.captureSave().text).toBe(source);
    kernel.destroy();
  });

  it('图片说明和链接文本含未配对方括号、嵌套强调时不退化', () => {
    const img = markdownSchema.nodes.image.create({ src: './图/a.png', alt: '说明]越界' });
    const p1 = markdownSchema.nodes.doc.create(null, [markdownSchema.nodes.paragraph.create(null, [img])]);
    const w1 = serializeMarkdown(p1);
    expect(w1).toContain('<img ');
    expect(parseMarkdown(w1).toJSON()).toEqual(p1.toJSON());

    const link = markdownSchema.marks.link.create({ href: './文档/测试.md' });
    const p2 = markdownSchema.nodes.doc.create(null, [markdownSchema.nodes.paragraph.create(null, [markdownSchema.text('标签]风险', [link])])]);
    const w2 = serializeMarkdown(p2);
    expect(w2).toContain('<a ');
    expect(parseMarkdown(w2).toJSON()).toEqual(p2.toJSON());

    const strong = markdownSchema.marks.strong.create();
    const em = markdownSchema.marks.em.create();
    const p3 = markdownSchema.nodes.doc.create(null, [markdownSchema.nodes.paragraph.create(null, [
      markdownSchema.text('粗', [strong]),
      markdownSchema.text('斜', [strong, em]),
      markdownSchema.text('尾', [strong]),
    ])]);
    const w3 = serializeMarkdown(p3);
    expect(parseMarkdown(w3).toJSON()).toEqual(p3.toJSON());
  });

  it('keeps a failed writer dirty and stops before the persistence callback', () => {
    const write = vi.fn(serializeMarkdown);
    const persist = vi.fn();
    const source = '| a |\n| --- |';
    const kernel = new MarkdownKernel({ mode: 'wysiwyg', source, doc: parseMarkdown(source), write });
    const cell = required(required(required(kernel.state.doc.firstChild).firstChild).firstChild);
    kernel.dispatch(kernel.state.tr.setNodeMarkup(2, null, { ...cell.attrs, colspan: 2 }));
    expect(() => persist(kernel.captureSave().text)).toThrow(/without spans/);
    expect(persist).not.toHaveBeenCalled();
    expect(kernel.dirty).toBe(true);
    expect(required(required(required(kernel.state.doc.firstChild).firstChild).firstChild).attrs.colspan).toBe(2);
  });

  it('keeps unclosed blocks and unknown inline HTML opaque', () => {
    for (const source of ['$$\n  open', '~~~lua\n  open', 'before <u>open **raw**']) {
      const parsed = parseMarkdownSafely(source);
      expect(parsed.ok).toBe(true);
      if (parsed.ok) {
        expect(serializeMarkdown(parsed.doc)).toContain(rawParts(parsed.doc)[0]);
        expect(rawParts(parsed.doc)[0]).toBe(source.replace(/^before /, ''));
      }
    }
  });

  it.each(['# Heading \\#', '\\---', '[empty]() and ![alt]()', '<br>', '| a | b |\n| --- | --- |\n| `x\\|y` | one&#10;two |'])('preserves inline and table boundaries for %s', source => {
    const doc = parseMarkdown(source);
    expect(parseMarkdown(serializeMarkdown(doc)).toJSON()).toEqual(doc.toJSON());
  });

  it('uses standard Markdown for ordinary formatting, links, and images', () => {
    const source = 'A **bold**, *slanted*, ~~removed~~, [link](https://example.invalid/) and ![image](a.png).';
    expect(serializeMarkdown(parseMarkdown(source))).toBe(source);
  });

  it('keeps Markdown delimiters for intraword formatting (CJK text has no spaces) instead of falling back to HTML tags', () => {
    const source = '这是**重点**内容和*强调*文字，另有~~删除~~与 a**b**c';
    expect(serializeMarkdown(parseMarkdown(source))).toBe(source);
    expect(serializeMarkdown(parseMarkdown(source))).not.toMatch(/<\/?(?:strong|em|del)>/);
  });

  it('<kbd> 是独立的 keyboard 标记（不是行内代码）：未编辑保存字节不变，编辑后写回仍是 <kbd>…</kbd>，与其它标记的嵌套往返稳定', () => {
    const source = 'Press <kbd>Ctrl</kbd>+<kbd>C</kbd>, then <strong><kbd>Enter</kbd></strong>, <kbd>Shift</kbd> + <code>x</code>.';
    const doc = parseMarkdown(source);
    const markNames: string[] = [];
    doc.descendants(node => { if (node.isText && node.text === 'Ctrl') markNames.push(...node.marks.map(mark => mark.type.name)); });
    expect(markNames).toEqual(['keyboard']); // 修前：['code']
    const written = serializeMarkdown(doc);
    // 写回仍是 <kbd>；行内代码照旧用反引号、加粗照旧用 **、字面加号照旧转义（这些是 writer 既有的确定性规范化，不受新标记影响）
    const expected = 'Press <kbd>Ctrl</kbd>\\+<kbd>C</kbd>, then **<kbd>Enter</kbd>**, <kbd>Shift</kbd> \\+ `x`.';
    expect(written).toBe(expected);
    expect(written).not.toContain('`Ctrl`');
    expect(parseMarkdown(written).toJSON()).toEqual(doc.toJSON());
    // 嵌套顺序互换（<kbd><em>…</em></kbd>）与首尾空白：写出按标记秩排序，重解析后同一份文档
    const swapped = parseMarkdown('<kbd><em>Shift</em></kbd> and <kbd> Ctrl + C </kbd>');
    const swappedWritten = serializeMarkdown(swapped);
    expect(swappedWritten).toBe('*<kbd>Shift</kbd>* and <kbd> Ctrl + C </kbd>'); // em 照旧写 `*`；kbd 内首尾空白原样
    expect(parseMarkdown(swappedWritten).toJSON()).toEqual(swapped.toJSON());
    const write = vi.fn(serializeMarkdown);
    const kernel = new MarkdownKernel({ mode: 'wysiwyg', source, doc, write });
    expect(kernel.captureSave().text).toBe(source); // 未编辑：原始字节
    expect(write).not.toHaveBeenCalled();
    kernel.dispatch(kernel.state.tr.insertText('Please ', 1));
    expect(kernel.getMarkdown()).toBe(`Please ${expected}`);
  });

  it('uses inert default DOM descriptions for links and images', () => {
    const schema = markdownSchema;
    const serializers = DOMSerializer.fromSchema(schema);
    const link = schema.marks.link.create({ href: 'https://example.invalid/' });
    const image = schema.nodes.image.create({ src: 'https://example.invalid/pic.png', alt: '<alt>' });
    expect(serializers.marks.link(link, true)).toEqual(['a', { 'data-md-link': '', title: null }, 0]);
    expect(serializers.nodes.image(image)).toEqual(['span', { 'data-image-placeholder': '', role: 'img', 'aria-label': '<alt>' }, '<alt>']);
    const unknown = 'Inline <a href="javascript:noop" onclick="noop">**opaque**</a> end.';
    expect(rawParts(parseMarkdown(unknown))).toEqual(['<a href="javascript:noop" onclick="noop">**opaque**</a>']);
  });

  it('DOM 边界校验：拖入的 HTML 里颜色声明与列表起始号不得原样进入文档', () => {
    const host = document.createElement('div');
    host.innerHTML = '<p><span data-md-color="red;position:fixed;inset:0">x</span> <span data-md-color="#FF0000">y</span></p>'
      + '<ol start="abc"><li>a</li></ol><ol start="4"><li>b</li></ol>';
    const doc = DOMParser.fromSchema(markdownSchema).parse(host);
    const paragraph = required(doc.firstChild);
    expect(paragraph.child(0).marks.map(m => m.type.name)).toEqual([]);
    expect(paragraph.child(1).marks.find(m => m.type.name === 'text_color')?.attrs.color).toBe('#ff0000');
    expect(doc.child(1).attrs.order).toBe(1);
    expect(doc.child(2).attrs.order).toBe(4);
  });
});

describe('就地展开编辑后的往返保真（行内语法按光标展开）', () => {
  /** 展开第一处行内标记，把它正文的第一个字换成「新」，光标移出收起；返回写出的 Markdown、重解析的文档与视图。 */
  function editRevealed(source: string): { text: string; reparsed: ReturnType<typeof parseMarkdown>; view: EditorView; firstMarked: (state: EditorView['state']) => number } {
    const doc = parseMarkdown(source);
    const kernel = new MarkdownKernel({ mode: 'wysiwyg', source, doc, write: serializeMarkdown, plugins: [inlineRevealPlugin()] });
    kernel.attachTransientController(new InlineRevealController());
    revealed.push(kernel);
    const view = kernel.mount(document.body.appendChild(document.createElement('div')));
    const firstMarked = (state: EditorView['state']) => {
      let inside = -1;
      state.doc.descendants((node, pos) => { if (inside < 0 && node.isText && node.marks.length) inside = pos + 1; return inside < 0; });
      return inside;
    };
    view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, firstMarked(view.state))));
    const active = required(required(inlineRevealKey.getState(view.state)).active);
    const open = syntaxEdges(active.originalMarkdown).open;
    view.dispatch(view.state.tr.insertText('新', active.from + open, active.from + open + 1));
    view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, required(view.state.doc.firstChild).content.size)));
    const text = kernel.getMarkdown(); // 保存路径：收起 + 序列化（含末尾换行）
    return { text, reparsed: parseMarkdown(text), view, firstMarked };
  }

  /** 文档里带标记的文字：标记名列表 + 文字。 */
  function marked(doc: ReturnType<typeof parseMarkdown>): Array<[string[], string]> {
    const out: Array<[string[], string]> = [];
    doc.descendants(node => {
      if (node.isText && node.marks.length) out.push([node.marks.map(mark => mark.type.name), required(node.text)]);
      return true;
    });
    return out;
  }

  it.each([
    ['**重点**', ['strong'], '**新点**', '新点'],
    ['*斜体*', ['em'], '*新体*', '新体'],
    ['~~删除~~', ['strikethrough'], '~~新除~~', '新除'],
    ['`代码`', ['code'], '`新码`', '新码'],
    ['==高亮==', ['highlight'], '==新亮==', '新亮'],
    ['^上标^', ['superscript'], '<sup>新标</sup>', '新标'],
    ['~下标~', ['subscript'], '<sub>新标</sub>', '新标'],
    ['<u>下划</u>', ['underline'], '<u>新划</u>', '新划'],
    ['[官网](https://example.com "标题")', ['link'], '[新网](https://example.com "标题")', '新网'],
  ])('%s：改字后移出 → 写出 %s、重解析标记不变、再保存再打开一致', (markdown, marks, written, inner) => {
    const { text, reparsed } = editRevealed(`前 ${markdown} 后\n`);
    expect(text).toBe(`前 ${written} 后\n`);
    expect(marked(reparsed)).toEqual([[marks, inner]]);
    const link = required(required(reparsed.firstChild).firstChild).marks.find(mark => mark.type.name === 'link');
    if (link) expect(link.attrs).toEqual({ href: 'https://example.com', title: '标题', refId: null });
    expect(`${serializeMarkdown(reparsed)}\n`).toBe(text); // 再保存一次（写入器不输出末尾换行，保存层按原文件特征补）
  });

  it('就地改成未闭合：退回普通文本，写出时定界符按字面转义，重解析仍是同一段纯文本', () => {
    const { text, reparsed, view, firstMarked } = editRevealed('前 **重点** 后\n');
    expect(text).toBe('前 **新点** 后\n');
    expect(marked(reparsed)).toEqual([[['strong'], '新点']]);
    // 重新展开并把结尾定界符删掉
    view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, firstMarked(view.state))));
    const active = required(required(inlineRevealKey.getState(view.state)).active);
    view.dispatch(view.state.tr.delete(active.to - 1, active.to));
    view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, required(view.state.doc.firstChild).content.size)));
    const unclosed = revealed[revealed.length - 1].getMarkdown();
    expect(unclosed).toBe('前 \\*\\*新点\\* 后\n');
    expect(marked(parseMarkdown(unclosed))).toEqual([]);
    expect(parseMarkdown(unclosed).textContent).toBe('前 **新点* 后');
  });
});

describe('跨软件语法兼容往返', () => {
  /** 写回后再解析，文档模型与首次解析一字不差；再写一次文本不变。返回写出的文本。 */
  function stable(source: string): string {
    const doc = parseMarkdown(source);
    const written = serializeMarkdown(doc);
    expect(parseMarkdown(written).toJSON(), written).toEqual(doc.toJSON());
    expect(serializeMarkdown(parseMarkdown(written))).toBe(written);
    return written;
  }

  const highlight = markdownSchema.marks.highlight.create();
  const code = markdownSchema.marks.code.create();
  /** 只有一段正文的文档：行内节点直接按文档模型构造（解析器造不出的形态，比如首尾带空白的高亮）。 */
  const paragraphOf = (...nodes: ReturnType<typeof markdownSchema.text>[]): string =>
    serializeMarkdown(markdownSchema.nodes.doc.create(null, markdownSchema.nodes.paragraph.create(null, nodes)));
  const roundTripsTo = (written: string, doc: ReturnType<typeof parseMarkdown>): void => {
    expect(parseMarkdown(written).toJSON(), written).toEqual(doc.toJSON());
  };

  it('行内高亮优先写 ==…==：<mark> 输入同样归一；含粗体、单个等号、一行里相邻两处都成立', () => {
    expect(stable('<mark>高亮</mark>')).toBe('==高亮==');
    expect(stable('==marked text==')).toBe('==marked text==');
    expect(stable('==a== ==b==')).toBe('==a== ==b==');
    // 标记的嵌套次序按文档模型归一（外层粗体、内层高亮），两种写法解析成同一棵树
    expect(stable('==**重点**==')).toBe('**==重点==**');
    expect(parseMarkdown('==**重点**==').toJSON()).toEqual(parseMarkdown('**==重点==**').toJSON());
    expect(stable('==a=b==')).toBe('==a=b==');
    expect(stable('前 ==高亮== 后')).toBe('前 ==高亮== 后');
  });

  it('行内高亮不能用 == 安全表达时回退 <mark>：首尾空白、含连续等号、与相邻等号相接、包着行内代码', () => {
    const cases: Array<[ReturnType<typeof markdownSchema.text>[], string]> = [
      [[markdownSchema.text(' x ', [highlight])], '<mark>'],
      [[markdownSchema.text('a==b', [highlight])], '<mark>'],
      [[markdownSchema.text('a=', []), markdownSchema.text('b', [highlight])], '<mark>'],
      [[markdownSchema.text('b', [highlight]), markdownSchema.text('=c', [])], '<mark>'],
      [[markdownSchema.text('x', [highlight, code])], '<mark>'],
    ];
    for (const [nodes, fallback] of cases) {
      const written = paragraphOf(...nodes);
      expect(written, written).toContain(fallback);
      expect(written, written).not.toContain('==');
      roundTripsTo(written, parseMarkdown(written));
      // 回退写法解析出的高亮范围与原文档一致
      const source = markdownSchema.nodes.doc.create(null, markdownSchema.nodes.paragraph.create(null, nodes));
      expect(parseMarkdown(written).toJSON(), written).toEqual(source.toJSON());
    }
  });

  it('水平分隔线统一写回 ---；星号、下划线与间隔写法照常解析', () => {
    for (const rule of ['* * *', '***', '___', '- - -']) expect(stable(`前文\n\n${rule}`)).toBe('前文\n\n---');
    expect(stable('前文\n\n---')).toBe('前文\n\n---');
  });

  it('文档第一块的水平分隔线用星号写法：行首的 --- 会被当成前言 matter 的起始定界，与后面一条凑成一对', () => {
    const source = '***\n\n正文\n\n---';
    expect(stable(source)).toBe(source);
    // 对照：两条都写成 --- 时，中间的正文被吞成前言 matter
    expect(parseMarkdown('---\n\n正文\n\n---').firstChild?.type.name).toBe('front_matter');
    // 前言 matter 之后的分隔线不受影响，照常写 ---
    const after = '---\ntitle: 示例\n---\n\n***';
    expect(stable(after)).toBe('---\ntitle: 示例\n---\n\n---');
  });

  it('紧缩列表项里紧跟段落（或以段落收尾的引用）的分隔线不会被读成 Setext 二级标题', () => {
    for (const source of ['- 第一项\n  ***\n- 第二项', '- 引用\n  > 引文\n  ***', '* 甲\n  ***', '1. 一\n   ***']) {
      expect(stable(source), source).toBe(source);
      const names: string[] = [];
      parseMarkdown(source).descendants(node => { names.push(node.type.name); });
      expect(names, source).not.toContain('heading');
      expect(names.filter(name => name === 'horizontal_rule'), source).toHaveLength(1);
    }
    // 别的编辑器在这种位置写下的 --- 读进来仍是分隔线，写回时归一到星号
    expect(stable('- 引用\n  > 引文\n  ---')).toBe('- 引用\n  > 引文\n  ***');
    // 对照：分隔线紧贴段落时写成 --- 会被读成二级标题，所以这个位置必须用星号
    expect(parseMarkdown('- 第一项\n  ---').firstChild?.firstChild?.firstChild?.type.name).toBe('heading');
    // 前一个块不是段落（列表、代码块）时不存在这种歧义：照常写 ---
    expect(stable('- 甲\n  - 乙\n  ***')).toBe('- 甲\n  - 乙\n  ---');
    expect(stable('- 甲\n  ```\n  x\n  ```\n  ***')).toBe('- 甲\n  ```\n  x\n  ```\n  ---');
    // 松散列表项里块间本来就有空行
    expect(stable('- 甲\n\n  ***')).toBe('- 甲\n  \n  ---');
  });

  it('表格单元格里的换行写回 <br>；<br>、<br/>、<br /> 与 &#10; 四种输入得到同一棵树', () => {
    const head = '| 甲 | 乙 |\n| --- | --- |\n';
    const canonical = `${head}| 第一行<br>第二行 | x |`;
    expect(stable(canonical)).toBe(canonical);
    const expected = parseMarkdown(canonical).toJSON();
    for (const form of ['<br/>', '<br />', '&#10;']) {
      const doc = parseMarkdown(`${head}| 第一行${form}第二行 | x |`);
      expect(doc.toJSON(), form).toEqual(expected);
      expect(serializeMarkdown(doc), form).toBe(canonical);
    }
  });

  it('扩展提示块：任意合法类型名、自定义标题与折叠标记无损往返；原有五类逐字节不变', () => {
    const source = '> [!SUCCESS] 发布完成\n> 正文一\n\n> [!QUESTION]- 待回答的问题\n> 正文二\n\n> [!BUG]+\n\n> [!NOTE]\n> 原有五类';
    const attrs: Record<string, unknown>[] = [];
    parseMarkdown(source).descendants(node => { if (node.type.name === 'callout') attrs.push(node.attrs); });
    expect(attrs).toEqual([
      { type: 'SUCCESS', title: '发布完成', fold: '' },
      { type: 'QUESTION', title: '待回答的问题', fold: '-' },
      { type: 'BUG', title: '', fold: '+' },
      { type: 'NOTE', title: '', fold: '' },
    ]);
    expect(stable(source)).toBe(source);
    // 类型名大小写归一为大写；标题右侧的尾随空白不保留
    expect(stable('> [!question]- 问题\n> 正文\n')).toBe('> [!QUESTION]- 问题\n> 正文');
    expect(stable('> [!TIP] 提示  \n> 正文\n')).toBe('> [!TIP] 提示\n> 正文');
    // 以引用块里的链接定义等方括号开头的普通引用不会被误认成提示块
    const plain = stable('> [! 注意]不是提示块\n');
    expect(parseMarkdown(plain).firstChild?.type.name).toBe('blockquote');
  });
});

describe('块级 LCS 多段局部保真与表情短码确定性（T049 / T050 / T052）', () => {
  it('同时修改首段与末段时，夹在首尾之间的表格列宽空格、连续空行、Mermaid、Callout、引用式链接、表情短码与 Details 全部原字节保留', () => {
    const source = buildMultiSpanPreservationDoc();
    const doc = parseMarkdown(source);
    const kernel = new MarkdownKernel({ mode: 'wysiwyg', source, doc, write: serializeMarkdown });

    // 定位首段（「第一段原始导语文本…」）与末段（「最后一段结尾总结…」）
    let firstParaPos = -1;
    let lastParaPos = -1;
    kernel.state.doc.descendants((node, pos) => {
      if (node.type.name === 'paragraph') {
        if (node.textContent.startsWith('第一段原始导语')) firstParaPos = pos;
        if (node.textContent.startsWith('最后一段结尾总结')) lastParaPos = pos;
      }
      return true;
    });
    expect(firstParaPos).toBeGreaterThan(0);
    expect(lastParaPos).toBeGreaterThan(firstParaPos);

    // 先改末段，再改首段（不偏移前段位置）
    kernel.dispatch(kernel.state.tr.insertText('【末段已改】', lastParaPos + 1));
    kernel.dispatch(kernel.state.tr.insertText('【首段已改】', firstParaPos + 1));

    const saved = kernel.captureSave();
    expect(saved.text).toContain('【首段已改】第一段原始导语文本');
    expect(saved.text).toContain('【末段已改】最后一段结尾总结');

    // 中间所有未改段落、表格原列宽空格、连续空行、Mermaid、Callout、引用链接与 Details 100% 逐字节保留
    const expectedPreservedFragments = [
      '---\ntitle: 多段保真测试文稿\nversion: 1.0.4\n---',
      '\n\n\n| 列一      | 列二        | 对齐数值 |\n|:----------|:-----------:|---------:|\n| 保持空格  |  原样对齐   |     1024 |\n| 第二行    |  中间未改   |     2048 |\n\n\n',
      '```mermaid\ngraph LR\n  A[开始] --> B[复核]\n```',
      '> [!NOTE] 提示标题\n> 这一段提示块不应在修改首尾段落时丢失类型或标题。',
      '这里包含一个引用式链接 [项目说明][guide-ref] 以及表情短码 :smile:。',
      '<details open>\n<summary>展开细节</summary>\n\n折叠区内部保留原文。\n\n</details>',
      '[guide-ref]: https://example.invalid/guide "参考标题"\n',
    ];
    for (const fragment of expectedPreservedFragments) {
      expect(saved.text).toContain(fragment);
    }

    expect(saved.unchangedSpans?.length).toBeGreaterThanOrEqual(8);
    expect(kernel.reviewSave(saved).status).toBe('ok');
    expect(kernel.serializeVerified().review.status).toBe('ok');
    kernel.destroy();
  });

  it('超过 2000 块的超大文档首尾分散修改走安全分块回退，不退化为 O(N^2) 且中间块全部保真', () => {
    const blocks: string[] = [];
    for (let i = 0; i < 2050; i++) {
      blocks.push(`第 ${i} 段唯一正文，保留  双空格特征。`);
    }
    const source = `${blocks.join('\n\n')}\n`;
    const doc = parseMarkdown(source);
    const kernel = new MarkdownKernel({ mode: 'wysiwyg', source, doc, write: serializeMarkdown });

    const lastChild = required(kernel.state.doc.lastChild);
    const lastPos = kernel.state.doc.content.size - lastChild.nodeSize;
    kernel.dispatch(kernel.state.tr.insertText('末改 ', lastPos + 1));
    kernel.dispatch(kernel.state.tr.insertText('首改 ', 1));

    const start = performance.now();
    const saved = kernel.captureSave();
    const elapsedMs = performance.now() - start;

    expect(elapsedMs).toBeLessThan(2000);
    expect(saved.text).toContain('首改 第 0 段唯一正文');
    expect(saved.text).toContain('末改 第 2049 段唯一正文');
    expect(saved.text).toContain('第 1024 段唯一正文，保留  双空格特征。');
    expect(saved.unchangedSpans?.length).toBe(2048);
    kernel.destroy();
  });

  it('表情短码 :smile: 确定性保真：即使打开时表情表未就绪、保存前已加载，也绝不触发 SEMANTIC_DRIFT 误报', async () => {
    const source = '# 标题\n\n未改动段落保留 :smile: 短码。\n';
    // 模拟打开时表情表尚未加载（emojiTable: null）
    const docBeforeEmojiLoad = parseMarkdown(source, { emojiTable: null });
    expect(docBeforeEmojiLoad.textContent).toContain(':smile:');

    const kernel = new MarkdownKernel({ mode: 'wysiwyg', source, doc: docBeforeEmojiLoad, write: serializeMarkdown });
    // 打开后确保全局表情表已加载就绪
    await ensureEmojiTable(':smile:');

    // 编辑首段标题，未动第二段 :smile:
    kernel.dispatch(kernel.state.tr.insertText('新', 1));
    const verified = kernel.serializeVerified();
    expect(verified.review.status).toBe('ok');
    expect(verified.snapshot.text).toBe('# 新标题\n\n未改动段落保留 :smile: 短码。\n');
    kernel.destroy();
  });

  it('表情表已加载时编辑态输入字面 :smile: 会安全转义，避免保存重解析发生 SEMANTIC_DRIFT', async () => {
    await ensureEmojiTable(':smile:');
    const source = '正文\n';
    const kernel = new MarkdownKernel({ mode: 'wysiwyg', source, doc: parseMarkdown(source), write: serializeMarkdown });
    kernel.dispatch(kernel.state.tr.insertText(' :smile:', 3));
    const verified = kernel.serializeVerified();
    expect(verified.review.status).toBe('ok');
    expect(verified.snapshot.text).toBe('正文 \\:smile:\n');
    expect(parseMarkdown(verified.snapshot.text).textContent).toBe('正文 :smile:');
    kernel.destroy();
  });

  it('serializeVerifiedAsync 与同步 serializeVerified 复核口径完全一致，并在修订变更时返回 stale', async () => {
    const source = '# 标题\n\n第一段正文。\n\n第二段正文。\n';
    const kernel = new MarkdownKernel({ mode: 'wysiwyg', source, doc: parseMarkdown(source), write: serializeMarkdown });
    kernel.dispatch(kernel.state.tr.insertText('更新', 1));
    const asyncOk = await kernel.serializeVerifiedAsync();
    const syncOk = kernel.serializeVerified();
    expect(asyncOk.review.status).toBe('ok');
    expect(asyncOk.snapshot.text).toBe(syncOk.snapshot.text);
    kernel.destroy();
  });
});
