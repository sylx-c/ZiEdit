// writer 的按位置改写回归：编辑后「写出 → 重载」语义不变；未触发的位置保持原样（未编辑文档经内核仍字节不变）。
import { describe, expect, it } from 'vitest';
import { wrapInList } from 'prosemirror-schema-list';
import type { Node } from 'prosemirror-model';
import { EditorState, TextSelection, type Transaction } from 'prosemirror-state';
import { MarkdownKernel } from './kernel';
import { parseMarkdown } from './markdown-parser';
import { serializeMarkdown } from './markdown-writer';
import { markdownSchema as schema } from './schema';

/** 结构指纹：块层级 + 文本及其标记，列表 / 代码块 / 公式带关键 attrs。只看语义，不逐字节。 */
function outline(node: Node, depth = 0, out: string[] = []): string[] {
  node.forEach(child => {
    let label = child.type.name;
    if (child.isText) label = `"${child.text}"${child.marks.map(mark => `<${mark.type.name}>`).join('')}`;
    else if (child.type.name === 'raw_block') label = `raw_block(${child.textContent})`;
    else if (child.isInline) label = `${child.type.name}(${String(child.attrs.source ?? child.attrs.src ?? '')})`;
    else if (child.type.name === 'bullet_list' || child.type.name === 'ordered_list') {
      const start = child.type.name === 'ordered_list' && Number(child.attrs.order) !== 1 ? `,start=${child.attrs.order}` : '';
      label = `${child.type.name}(${child.attrs.markup},${child.attrs.tight ? 'tight' : 'loose'}${start})`;
    } else if (child.type.name === 'code_block') label = `code_block(${child.textContent})`;
    out.push(`${'  '.repeat(depth)}${label}`);
    if (child.isBlock && !child.isAtom) outline(child, depth + 1, out);
  });
  return out;
}

/** 列表之间的注释分隔行是唯一允许的重载差异（它只用来隔开列表，不含正文）。 */
const isSeparator = (line: string) => /^\s*raw_block\(<!-- -->\)$/.test(line);

/** 「写出 → 重载」后结构不变，返回写出的文本。 */
function stable(doc: Node): string {
  const written = serializeMarkdown(doc);
  expect(outline(parseMarkdown(written)).filter(line => !isSeparator(line))).toEqual(outline(doc));
  return written;
}

const document = (...blocks: Node[]) => schema.nodes.doc.create(null, blocks);
const paragraph = (...content: Node[]) => document(schema.nodes.paragraph.create(null, content));
const text = (value: string, ...marks: string[]) => schema.text(value, marks.map(name => schema.marks[name]!.create()));
const math = (source: string) => schema.nodes.math_inline.create({ source });
const paragraphOf = (value: string) => schema.nodes.paragraph.create(null, value ? [schema.text(value)] : []);
const list = (type: 'bullet_list' | 'ordered_list', items: string[], attrs: Record<string, unknown> = {}) =>
  schema.nodes[type]!.create(attrs, items.map(item => schema.nodes.list_item.create(null, paragraphOf(item))));
const indentedCode = (code: string) => schema.nodes.code_block.create({ markup: 'indent' }, code ? schema.text(code) : null);

type ListType = 'bullet_list' | 'ordered_list' | 'task_item';

/** 经与 format.ts 相同的命令，把光标所在的块包成列表。 */
function wrapAt(doc: Node, pos: number, type: ListType): Node {
  const state = EditorState.create({ doc, selection: TextSelection.create(doc, pos) });
  let result: Node | undefined;
  const applied = wrapInList(schema.nodes[type])(state, (tr: Transaction) => { result = tr.doc; });
  if (!applied || !result) throw new Error('wrapInList was not applied');
  return result;
}

/** 模拟工具栏「列表」：光标落在第 index 个顶层块的首段落。 */
function wrapBlock(doc: Node, index: number, type: ListType): Node {
  let start = 0;
  for (let at = 0; at < index; at++) start += doc.child(at).nodeSize;
  return wrapAt(doc, start + 1, type);
}

/** 只留结构：去掉列表的松紧标记（松紧度由重载时的段落可见性反推，这里不断言）。 */
const withoutTightness = (lines: string[]) => lines.map(line => line.replace(/,(tight|loose)/, ''));

describe('缩进代码块的位置歧义', () => {
  const source = '说明\n\n    x = 1\n\n后文';

  it.each(['bullet_list', 'ordered_list', 'task_item'] as const)('段落改成 %s 后，紧跟的缩进代码块改写为围栏，重载仍是代码块', type => {
    const written = stable(wrapBlock(parseMarkdown(source), 0, type));
    expect(written).toContain('```\nx = 1\n```');
    expect(written).not.toMatch(/\n {4}x = 1/);
  });

  it('缩进形式只在这种位置上改写：其余位置原样保留，未编辑文档字节不变', () => {
    for (const untouched of ['说明\n\n    x = 1', '> 说明\n\n    x = 1', '- 说明\n\n<!-- -->\n\n    x = 1']) {
      expect(serializeMarkdown(parseMarkdown(untouched))).toBe(untouched);
    }
    const kernel = new MarkdownKernel({ mode: 'wysiwyg', source, doc: parseMarkdown(source), write: serializeMarkdown });
    expect(kernel.getMarkdown()).toBe(source);
    kernel.destroy();
  });

  it('脚注定义后面同理：缩进代码块不被并进脚注的续行', () => {
    const footnote = parseMarkdown('[^a]: note').firstChild!;
    expect(stable(document(footnote, indentedCode('x = 1')))).toBe('[^a]: note\n\n```\nx = 1\n```');
  });

  it('列表项内同样成立：内层列表后面的缩进代码块仍是独立代码块', () => {
    // 可达路径：松散列表项 [段落, 缩进代码] 里回车 + Tab 生成子列表 → 列表项 = [段落, 内层列表, 缩进代码]
    const item = schema.nodes.list_item.create(null, [paragraphOf('a'), list('bullet_list', ['b']), indentedCode('x = 1')]);
    const edited = document(schema.nodes.bullet_list.create({ tight: false }, item));
    const written = serializeMarkdown(edited);
    expect(written).toContain('```\n  x = 1\n  ```');
    expect(written).not.toMatch(/\n {6}x = 1/);
    expect(withoutTightness(outline(parseMarkdown(written)))).toEqual(withoutTightness(outline(edited)));
    expect(outline(parseMarkdown(written))).toContain('    code_block(x = 1)');
  });
});

describe('行内公式的定界符', () => {
  it('$x$ 后面紧跟数字时改用 \\(…\\)，重载后仍是公式', () => {
    expect(stable(paragraph(math('x'), text('2 kg')))).toBe('\\(x\\)2 kg');
    expect(stable(paragraph(text('共 '), math('n'), text('2 个')))).toBe('共 \\(n\\)2 个');
  });

  it('后面不是数字时保持 $ 写法，不多改', () => {
    const source = '共 $x$ kg，$y$**2**，$z$![](a.png)';
    const doc = parseMarkdown(source);
    expect(serializeMarkdown(doc)).toBe(source);
    expect(stable(doc)).toBe(source);
  });

  it('首尾带空白的 source 同样改用 \\(…\\)，公式节点不丢', () => {
    expect(stable(paragraph(math(' x ')))).toBe('\\( x \\)');
  });

  it('空公式按字面写出：不会变成未闭合的块级公式开头，也不拖累后面的公式', () => {
    // 直接写 `$$` 且独占一行时，重载会被读成未闭合的块级公式（raw_block）
    expect(serializeMarkdown(paragraph(math('')))).toBe('\\$\\$');
    expect(outline(parseMarkdown('\\$\\$'))).toEqual(['paragraph', '  "$$"']);
    const written = serializeMarkdown(paragraph(math(''), math('x')));
    expect(written).toBe('\\$\\$$x$');
    expect(outline(parseMarkdown(written))).toEqual(['paragraph', '  "$$"', '  math_inline(x)']);
  });
});

describe('裸邮箱', () => {
  it('不在链接里的邮箱：转义 @，重载后仍是纯文本', () => {
    expect(stable(paragraph(text('mail a@b.co now')))).toBe('mail a\\@b.co now');
    expect(stable(paragraph(text('a@b.co', 'strong')))).toBe('**a\\@b.co**');
    // 转义一处之后，后面剩下的部分还可能再命中一个邮箱
    expect(stable(paragraph(text('a@b.co@c.de')))).toBe('a\\@b.co\\@c.de');
    expect(stable(paragraph(text('http://a@b.co')))).toBe('http\\://a\\@b.co');
  });

  it('源文里的转义邮箱写回不变（不再退化成链接）', () => {
    const source = 'mail a\\@b.co now';
    const doc = parseMarkdown(source);
    expect(serializeMarkdown(doc)).toBe(source);
    expect(stable(doc)).toBe(source);
  });

  it('链接内的邮箱、@ 提及、代码里的 @ 不动', () => {
    for (const source of ['[a@b.co](mailto:a@b.co)', 'contact @user or @media', '`a@b.co`']) {
      const doc = parseMarkdown(source);
      expect(serializeMarkdown(doc)).toBe(source);
      expect(stable(doc)).toBe(source);
    }
    const htmlLink = parseMarkdown('<a href="http://x.invalid/">a@b.co</a>');
    expect(stable(htmlLink)).not.toContain('\\@');
    // Markdown 目标写不下的链接会退回 <a> 标签：其中的文本同样不被 linkify
    const link = schema.marks.link.create({ href: 'http://x.invalid/a(1)' });
    expect(stable(paragraph(schema.text('a@b.co', [link])))).toBe('<a href="http://x.invalid/a(1)">a@b.co</a>');
  });
});

describe('相邻同类列表', () => {
  it('同类且同标记的相邻列表之间写一行空注释，重载后仍是两个列表', () => {
    expect(stable(document(list('ordered_list', ['a']), list('ordered_list', ['b'])))).toBe('1. a\n\n<!-- -->\n\n1. b');
    expect(stable(document(list('bullet_list', ['a']), list('bullet_list', ['b'])))).toBe('- a\n\n<!-- -->\n\n- b');
    // 编号不同同样会被并成一个列表（重载后第二个列表的起始编号丢失）
    expect(stable(document(list('ordered_list', ['a']), list('ordered_list', ['b'], { order: 3 }))))
      .toBe('1. a\n\n<!-- -->\n\n3. b');
  });

  it('标记不同的相邻列表本就不会合并：不加注释，写回逐字节不变', () => {
    for (const source of ['- a\n\n* b', '1. a\n\n1) b', '- a\n\n1. b']) {
      const doc = parseMarkdown(source);
      expect(serializeMarkdown(doc)).toBe(source);
      expect(stable(doc)).toBe(source);
    }
  });

  it('「列表 / 段落 / 列表」把中间段落改成列表后，三个列表各自独立', () => {
    const written = stable(wrapBlock(parseMarkdown('- a\n\n段落\n\n- b'), 1, 'bullet_list'));
    expect(written.split('\n\n').filter(part => part === '<!-- -->')).toHaveLength(2);
  });

  it('列表项内（紧凑）与引用内同样成立', () => {
    const item = schema.nodes.list_item.create(null, [list('ordered_list', ['a']), list('ordered_list', ['b'])]);
    expect(stable(document(schema.nodes.bullet_list.create({ tight: true }, item)))).toBe('- 1. a\n  <!-- -->\n  1. b');
    const quote = schema.nodes.blockquote.create(null, [list('bullet_list', ['a']), list('bullet_list', ['b'])]);
    // 引用里的空行由 writer 写成 `> `（带尾空格），与既有写法一致
    expect(stable(document(quote))).toBe('> - a\n> \n> <!-- -->\n> \n> - b');
  });
});
