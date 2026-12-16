// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import { NodeSelection, TextSelection } from 'prosemirror-state';
import type { Node as ProseMirrorNode } from 'prosemirror-model';
import { createMarkdownKernel } from './view';
import { runMarkdownFormat } from './format';
import { pasteClipboardText } from './clipboard';
import { parseMarkdown } from './markdown-parser';
import { markdownSchema as schema } from './schema';

const surfaces: { kernel: { destroy(): void } }[] = [];
afterEach(() => {
  surfaces.splice(0).forEach(surface => { surface.kernel.destroy(); });
  document.body.replaceChildren();
});

function mount(source = 'plain') {
  const kernel = createMarkdownKernel({ mode: 'wysiwyg', source });
  const host = document.createElement('div');
  document.body.append(host);
  const view = kernel.mount(host);
  surfaces.push({ kernel });
  return { kernel, view };
}

/** 文档形状（类型 + 文字）：空段落 / 空标题一眼可见。 */
function shape(node: ProseMirrorNode): string {
  if (node.isText) return JSON.stringify(node.text);
  if (!node.content.size) return node.type.name;
  const children: string[] = [];
  node.forEach(child => { children.push(shape(child)); });
  return `${node.type.name}[${children.join(',')}]`;
}

describe('runMarkdownFormat', () => {
  it('toggles strong marks in one undo step, without a parallel history', () => {
    const { kernel, view } = mount('bold');
    view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, 1, 5)));
    expect(runMarkdownFormat(view, 'bold')).toBe(true);
    expect(view.state.doc.firstChild?.textContent).toBe('bold');
    expect(view.state.doc.firstChild?.firstChild?.marks.map(mark => mark.type.name)).toEqual(['strong']);
    kernel.unmount();
    expect(kernel.undo()).toBe(true);
    expect(kernel.state.doc.firstChild?.firstChild?.marks).toHaveLength(0);
  });

  it('creates a valid table and preserves source serialization', () => {
    const { kernel, view } = mount();
    expect(runMarkdownFormat(view, 'table')).toBe(true);
    const table = view.state.doc.child(1);
    expect(table.type.name).toBe('table');
    expect(table.childCount).toBe(2);
    expect(table.child(0).child(0).type.name).toBe('table_header');
    expect(kernel.getMarkdown()).toContain('|  |');
  });

  it('creates list/task structures and rejects every format command in preview', () => {
    const { kernel, view } = mount();
    expect(runMarkdownFormat(view, 'task')).toBe(true);
    expect(view.state.doc.firstChild?.firstChild?.type.name).toBe('task_item');
    kernel.setMode('md');
    for (const command of ['bold', 'italic', 'strike', 'inlineCode', 'h1', 'codeBlock', 'table'] as const) {
      expect(runMarkdownFormat(view, command)).toBe(false);
    }
  });
});

describe('表格单元格内的块命令', () => {
  // 格内包引用 / 列表会把表头行塞进格里的块节点，写回时整篇文档无法序列化（存不了盘）
  it('格内执行引用 / 无序 / 有序 / 任务列表：一律不动文档，文档仍可写回', () => {
    const { kernel, view } = mount(['| a | b |', '| --- | --- |', '| abc | def |'].join('\n'));
    let inside = -1;
    view.state.doc.descendants((node, pos) => { if (inside < 0 && node.type.name === 'table_cell' && node.textContent === 'abc') inside = pos + 2; return true; });
    expect(inside).toBeGreaterThan(0);
    const before = view.state.doc;
    for (const command of ['quote', 'ul', 'ol', 'task'] as const) {
      view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, inside + 1)));
      expect(runMarkdownFormat(view, command)).toBe(false);
    }
    expect(view.state.doc).toBe(before);
    expect(kernel.getMarkdown()).toContain('| abc | def |');
  });
  it('格内右键粘贴单行 Markdown（标题 / 列表 / 引用）按文本落稿，单元格仍是单段落，文档照常写回', () => {
    for (const text of ['# 不是标题', '- 不是列表', '> 不是引用']) {
      const { kernel, view } = mount(['| a | b |', '| --- | --- |', '| abc | def |'].join('\n'));
      let inside = -1;
      view.state.doc.descendants((node, pos) => { if (inside < 0 && node.type.name === 'table_cell' && node.textContent === 'abc') inside = pos + 2; return inside < 0; });
      expect(inside).toBeGreaterThan(0);
      view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, inside)));
      expect(pasteClipboardText(view, text)).toBe(true);
      const cell = view.state.doc.nodeAt(inside - 2);
      expect(cell?.childCount).toBe(1);
      expect(cell?.firstChild?.type.name).toBe('paragraph');
      expect(cell?.textContent).toContain(text);
      // 表仍是表、文档仍可写回（此前块级切片落进单元格后这里会抛错）
      expect(kernel.getMarkdown()).toContain('| def |');
    }
  });
  it('表格外照常：段落包引用生效', () => {
    const { view } = mount('quote me');
    view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, 3)));
    expect(runMarkdownFormat(view, 'quote')).toBe(true);
    expect(view.state.doc.firstChild?.type.name).toBe('blockquote');
  });
  it('格内执行代码块 / 分隔线 / 表格 / 标题：同样不动文档，文档仍可写回（修前表格被撕裂、整篇写不了盘）', () => {
    const source = ['| a | b |', '| --- | --- |', '| abc | def |'].join('\n');
    for (const command of ['codeBlock', 'hr', 'table', 'h1', 'h2', 'h3', 'h4'] as const) {
      const { kernel, view } = mount(source);
      let inside = -1;
      view.state.doc.descendants((node, pos) => { if (inside < 0 && node.type.name === 'table_cell' && node.textContent === 'abc') inside = pos + 2; return true; });
      const before = view.state.doc;
      view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, inside)));
      expect(runMarkdownFormat(view, command), command).toBe(false);
      expect(view.state.doc.eq(before), command).toBe(true);
      expect(kernel.getMarkdown()).toContain('| abc | def |');
    }
    // 格内改段落（已是段落）与行内格式照常可用
    const { view } = mount(source);
    let inside = -1;
    view.state.doc.descendants((node, pos) => { if (inside < 0 && node.type.name === 'table_cell' && node.textContent === 'abc') inside = pos + 2; return true; });
    view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, inside, inside + 3)));
    expect(runMarkdownFormat(view, 'bold')).toBe(true);
    expect(view.state.doc.textContent).toContain('abc');
  });
});

describe('codeBlock：选区内容转入代码块，前后不留空段落', () => {
  const insert = (source: string, from: number, to = from) => {
    const { kernel, view } = mount(source);
    view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, from, to)));
    expect(runMarkdownFormat(view, 'codeBlock')).toBe(true);
    return { kernel, view };
  };

  it('光标在段落中间：拆成「前半 + 代码块 + 后半」，光标落进代码块', () => {
    const { kernel, view } = insert('abc', 2);
    expect(shape(view.state.doc)).toBe('doc[paragraph["a"],code_block,paragraph["bc"]]');
    expect(kernel.getMarkdown()).toBe('a\n\n```\n```\n\nbc');
    expect(view.state.selection.$head.parent.type.name).toBe('code_block');
    expect(view.state.selection.from).toBe(4);
  });

  it('光标在段首 / 段尾 / 空段落：代码块落在段落之前 / 之后 / 取代空段落（修前段首与空行都会多出一个空段落）', () => {
    const start = insert('abc', 1);
    expect(shape(start.view.state.doc)).toBe('doc[code_block,paragraph["abc"]]');
    expect(start.kernel.getMarkdown()).toBe('```\n```\n\nabc');
    const end = insert('abc', 4);
    expect(shape(end.view.state.doc)).toBe('doc[paragraph["abc"],code_block]');
    expect(end.kernel.getMarkdown()).toBe('abc\n\n```\n```');
    const empty = insert('', 1);
    expect(shape(empty.view.state.doc)).toBe('doc[code_block]');
    // 空源文本 = 全新草稿：按通用文本惯例序列化带末尾换行（源 'abc' 无末尾换行，上面两例保持不加）
    expect(empty.kernel.getMarkdown()).toBe('```\n```\n');
    // 两个段落之间的空段落（Markdown 写不出，按文档结构构造）：被代码块取代，不在它旁边多留一个空段落
    const blankLine = mount('one\n\ntwo');
    blankLine.view.dispatch(blankLine.view.state.tr.insert(4, schema.nodes.paragraph.create()));
    blankLine.view.dispatch(blankLine.view.state.tr.setSelection(TextSelection.create(blankLine.view.state.doc, 6)));
    expect(runMarkdownFormat(blankLine.view, 'codeBlock')).toBe(true);
    expect(shape(blankLine.view.state.doc)).toBe('doc[paragraph["one"],code_block,paragraph["two"]]');
    expect(blankLine.view.state.selection.$head.parent.type.name).toBe('code_block');
  });

  it('选中的文字转入代码块（修前被直接删掉）：整段选中时取代该段，跨块选中以换行分隔', () => {
    const middle = insert('abcdef', 2, 4);
    expect(shape(middle.view.state.doc)).toBe('doc[paragraph["a"],code_block["bc"],paragraph["def"]]');
    expect(middle.kernel.getMarkdown()).toBe('a\n\n```\nbc\n```\n\ndef');
    expect(middle.view.state.selection.from).toBe(4);
    const whole = insert('abc', 1, 4);
    expect(shape(whole.view.state.doc)).toBe('doc[code_block["abc"]]');
    expect(whole.kernel.getMarkdown()).toBe('```\nabc\n```');
    const blocks = insert('para one\n\npara two\n\npara three', 3, 19);
    expect(shape(blocks.view.state.doc)).toBe('doc[paragraph["pa"],code_block["ra one\\npara two"],paragraph["para three"]]');
  });

  it('列表项 / 标题 / 引用内同样不留空壳（空段落 / 空标题），写回后重解析结构不变', () => {
    const cases: Array<[string, number, number, string]> = [
      ['- a\n- cd', 3, 3, 'doc[bullet_list[list_item[code_block,paragraph["a"]],list_item[paragraph["cd"]]]]'],
      ['- a\n- cd', 4, 4, 'doc[bullet_list[list_item[paragraph["a"],code_block],list_item[paragraph["cd"]]]]'],
      ['# heading text\n\nafter', 1, 1, 'doc[code_block,heading["heading text"],paragraph["after"]]'],
      ['# heading text\n\nafter', 7, 7, 'doc[heading["headin"],code_block,heading["g text"],paragraph["after"]]'],
      ['# heading text\n\nafter', 1, 7, 'doc[code_block["headin"],heading["g text"],paragraph["after"]]'],
      ['> quote line\n\nafter', 3, 3, 'doc[blockquote[paragraph["q"],code_block,paragraph["uote line"]],paragraph["after"]]'],
      ['> quote line\n\nafter', 12, 12, 'doc[blockquote[paragraph["quote line"],code_block],paragraph["after"]]'],
    ];
    for (const [source, from, to, expected] of cases) {
      const { kernel, view } = insert(source, from, to);
      expect(shape(view.state.doc), JSON.stringify([source, from, to])).toBe(expected);
      const markdown = kernel.getMarkdown();
      expect(shape(parseMarkdown(markdown)), JSON.stringify([source, from, to])).toBe(expected);
    }
  });

  it('选中片段里的图片 / 公式 / 脚注引用按 Markdown 写法保留，不丢内容；文字不做 Markdown 转义', () => {
    const image = insert('see ![alt](x.png) end', 1, 10);
    expect(shape(image.view.state.doc)).toBe('doc[code_block["see ![alt](x.png) end"]]');
    const math = insert('x $a+b$ y[^1]', 1, 7);
    expect(shape(math.view.state.doc)).toBe('doc[code_block["x $a+b$ y[^1]"]]');
    const literal = insert('a \\*b\\* c\\d', 1, 10);
    // 选区文字原样进代码块：星号不补转义（代码块里反斜杠是字面量），原文里的反斜杠也照搬
    expect(shape(literal.view.state.doc)).toBe('doc[code_block["a *b* c\\\\d"]]');
  });

  it('节点选区：选中的图片转成代码块（落在原段落被拆开的位置），分隔线 / 整段被选时同样保留内容', () => {
    const { view } = mount('see ![alt](x.png) end');
    view.dispatch(view.state.tr.setSelection(NodeSelection.create(view.state.doc, 5)));
    expect(runMarkdownFormat(view, 'codeBlock')).toBe(true);
    expect(shape(view.state.doc)).toBe('doc[paragraph["see "],code_block["![alt](x.png)"],paragraph[" end"]]');
    const paragraph = mount('a\n\n---\n\nb');
    paragraph.view.dispatch(paragraph.view.state.tr.setSelection(NodeSelection.create(paragraph.view.state.doc, 4)));
    expect(runMarkdownFormat(paragraph.view, 'codeBlock')).toBe(true);
    expect(shape(paragraph.view.state.doc)).toBe('doc[paragraph["a"],horizontal_rule,code_block["b"]]');
  });

  it('<details> 的 summary 之前放不下块：光标在 summary 里时代码块落在 summary 之后；summary 内选了文字则不执行（修前留下写不了盘的文档）', () => {
    const source = '<details>\n<summary>详情</summary>\n\n正文\n\n</details>';
    const atStart = insert(source, 2);
    expect(shape(atStart.view.state.doc)).toBe('doc[details[details_summary["详情"],code_block,paragraph["正文"]]]');
    expect(atStart.kernel.getMarkdown()).toBe('<details>\n<summary>详情</summary>\n```\n```\n\n正文\n</details>');
    const atEnd = insert(source, 4);
    expect(shape(atEnd.view.state.doc)).toBe('doc[details[details_summary["详情"],code_block,paragraph["正文"]]]');
    const selected = mount(source);
    const before = selected.view.state.doc;
    selected.view.dispatch(selected.view.state.tr.setSelection(TextSelection.create(selected.view.state.doc, 2, 3)));
    expect(runMarkdownFormat(selected.view, 'codeBlock')).toBe(false);
    expect(selected.view.state.doc.eq(before)).toBe(true);
    expect(selected.kernel.getMarkdown()).toContain('<summary>详情</summary>');
  });
});
