import { describe, expect, it } from 'vitest';
import { Transform } from 'prosemirror-transform';
import { markdownSchema as schema } from './schema';
import { findMarkdownText, markdownHeadings, sourceHeadings, type MarkdownHeading } from './navigation';
import { parseMarkdown } from './markdown-parser';

const options = { caseSensitive: false, wholeWord: false, regex: false };

describe('Markdown navigation', () => {
  it('maps text matches across marks and around atoms to ProseMirror positions', () => {
    const paragraph = schema.node('paragraph', null, [
      schema.text('Foo', [schema.mark('strong')]), schema.text(' bar'),
      schema.node('hard_break'), schema.node('math_inline', { source: 'x' }), schema.text('foo'),
    ]);
    const doc = schema.node('doc', null, [paragraph]);
    const [match] = [...findMarkdownText(doc, 'foo bar', options)];
    expect(match).toMatchObject({ from: 1, to: 8, block: 1, column: 1 });
    const hits = [...findMarkdownText(doc, 'foo', options)];
    expect(hits.map(hit => doc.textBetween(hit.from, hit.to))).toEqual(['Foo', 'foo']);
    expect([...findMarkdownText(doc, '(?:)', { ...options, regex: true })]).toEqual([]);
  });

  it('跳过零宽命中后仍能找到非 BMP 字符之后的文本', () => {
    const matches = [...findMarkdownText(parseMarkdown('𠮷Z'), 'Z|(?:)', { ...options, regex: true })];
    expect(matches.map(m => [m.from, m.to])).toEqual([[3, 4]]);
  });

  it('共同向量与可见文字位置映射：不把源码标记混入渲染正文，支持同行多处', () => {
    const doc = parseMarkdown('**ΟΔΟΣ** Σ · Σ σ ς · İ i · 𠮷a a');
    const sigma = [...findMarkdownText(doc, 'ς', options)];
    expect(sigma.map(m => doc.textBetween(m.from, m.to))).toEqual(['Σ', 'Σ', 'Σ', 'σ', 'ς']);
    expect(findMarkdownText(doc, '**', options).next().done).toBe(true);
    const dotted = [...findMarkdownText(doc, 'i', options)];
    expect(dotted.map(m => doc.textBetween(m.from, m.to))).toEqual(['İ', 'i']);
    const wholeA = [...findMarkdownText(doc, 'a', { ...options, wholeWord: true })];
    expect(wholeA.map(m => doc.textBetween(m.from, m.to))).toEqual(['a']);
    expect(wholeA[0]?.column).toBeGreaterThan(20);
  });

  it('ignores non-heading text and gives repeated headings unique IDs', () => {
    const heading = (content: string) => schema.node('heading', { level: 2 }, schema.text(content));
    const doc = schema.node('doc', null, [
      heading('同名标题'),
      schema.node('blockquote', null, [heading('同名标题')]),
      heading('同名标题-1'),
    ]);
    const entries = markdownHeadings(doc);
    expect(entries.map(item => item.id)).toEqual(['同名标题', '同名标题-1', '同名标题-1-1']);
    for (const entry of entries) expect(doc.nodeAt(entry.position)?.textContent).toBe(entry.text);
    // 顶层标题带文档直接子节点序号（DOM 下标直达），引用里的为 -1；同一份文档的标题表只算一次
    expect(entries.map(item => item.topLevelIndex)).toEqual([0, -1, 2]);
    expect(markdownHeadings(doc)).toBe(entries);
  });

  it('文档变化后的标题表按没动过的前后段搬用：位置随增删平移、序号跟着变，同名 id 按新文档从头编', () => {
    const text = ['## 甲', '', '正文', '', '## 乙', '', '> ### 引用内', '', '## 甲', '', '尾'].join('\n');
    const shape = (list: readonly MarkdownHeading[]) => list.map(h => [h.text, h.id, h.position, h.topLevelIndex] as [string, string, number, number]);
    const before = shape(markdownHeadings(parseMarkdown(text)));
    expect(before.map(item => [item[0], item[1], item[3]])).toEqual([['甲', '甲', 0], ['乙', '乙', 2], ['引用内', '引用内', -1], ['甲', '甲-1', 4]]);
    // 文首再插一个同名标题：后面每个标题的位置整体后移「一个标题块的长度」，顶层序号后移 1；同名序号按新文档从头编
    const inserted = parseMarkdown(['## 甲', '', text].join('\n'));
    const shift = inserted.child(0)!.nodeSize;
    const after = markdownHeadings(inserted);
    expect(shape(after).map(([name, , position, index]) => [name, position, index]))
      .toEqual([['甲', 0, 0], ...before.map(([name, , position, index]) => [name, position + shift, index < 0 ? -1 : index + 1])]);
    expect(after.map(item => item.id)).toEqual(['甲', '甲-1', '乙', '引用内', '甲-2']); // 第三个「甲」：甲-1 已被前一个占用
    for (const heading of after) expect(inserted.nodeAt(heading.position)?.textContent).toBe(heading.text);
    // 文末追加一段：前面的块全是同一批对象，标题表逐项不变
    expect(shape(markdownHeadings(parseMarkdown(`${text}\n\n尾二`)))).toEqual(before);
    // 只改中间一个标题的文字：它之后的标题位置跟着后移，之前的原样
    const changed = new Transform(inserted);
    changed.insert(after[2]!.position + 1, schema.text('加字'));
    expect(shape(markdownHeadings(changed.doc)).map(([name, id, position]) => [name, id, position])).toEqual([
      ['甲', '甲', 0], ['甲', '甲-1', before[0]![2] + shift], ['加字乙', '加字乙', before[1]![2] + shift],
      ['引用内', '引用内', before[2]![2] + shift + 2], ['甲', '甲-2', before[3]![2] + shift + 2],
    ]);
  });

  it('sourceHeadings 与 PM 标题逐项对齐（Setext、引用/列表内标题、Front Matter、空标题、纯图片标题），行号 1 起', () => {
    const text = [
      '---', 'title: # not a heading', '---', '',
      '# 一级 **粗**', '', 'Setext 一', '======', '', 'Setext 二', '---', '',
      '> ## 引用内', '', '- ### 列表内', '', '#', '', '# ![仅图片](a.png)', '', '#### 四级 `码`', '',
    ].join('\n');
    const source = sourceHeadings(text);
    const doc = parseMarkdown(text);
    expect(source.map(item => item.level)).toEqual(markdownHeadings(doc).map(item => item.level));
    expect(source.map(item => item.line)).toEqual([5, 7, 10, 13, 15, 21]);
    expect(source.map(item => [item.level, item.line])).toEqual([
      [1, 5], [1, 7], [2, 10], [2, 13], [3, 15], [4, 21],
    ]);
    expect(doc.nodeAt(markdownHeadings(doc)[2]!.position)?.textContent).toBe('Setext 二');
    expect(sourceHeadings('没有标题的段落\n\n第二段')).toEqual([]);
  });

  it('sourceHeadings 同一份文本只解析一次：状态栏每个滚动帧都拿同一个字符串来换算阅读行', () => {
    const text = '# 甲\n\n正文\n\n## 乙\n\n正文';
    const first = sourceHeadings(text);
    const again = sourceHeadings(`${text}`);
    expect(again).toBe(first); // 内容相同 → 同一个结果对象，不再解析
    const changed = sourceHeadings('# 甲\n\n正文\n\n## 丙\n\n正文');
    expect(changed).not.toBe(first);
    expect(changed.map(item => item.text)).toEqual(['甲', '丙']);
    expect(first.map(item => item.text)).toEqual(['甲', '乙']); // 之前的结果不被后来的解析改动
  });
});
