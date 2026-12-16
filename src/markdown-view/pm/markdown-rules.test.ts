// @vitest-environment jsdom
// 行内规则的往返回归：高亮不得跨「==」合并相邻两处；表情别名只认自有属性。
// 块级公式开标记的回归：带正文却未闭合的开标记行是普通文本，不把后面的内容吞成 raw_block。
// details 块的回归：单行写法 <details><summary>…</summary>内容</details> 按多行写法同样产出语义节点。
import { required } from '../../../tests/required';
import { afterEach, describe, expect, it } from 'vitest';
import { createMarkdownKernel } from './view';
import { parseMarkdown } from './markdown-parser';
import { serializeMarkdown } from './markdown-writer';

const kernels: Array<{ destroy(): void }> = [];
afterEach(() => { kernels.splice(0).forEach(kernel => { kernel.destroy(); }); document.body.replaceChildren(); });

/** 解析再写回（不经挂载，只看解析与 writer） */
function roundTrip(source: string): { text: string; marks: string[] } {
  const kernel = createMarkdownKernel({ mode: 'md', source });
  kernels.push(kernel);
  const marks: string[] = [];
  kernel.state.doc.descendants(node => { if (node.isText) marks.push(...node.marks.map(mark => mark.type.name)); return true; });
  return { text: kernel.getMarkdown(), marks };
}

describe('行内规则往返', () => {
  it('同一行两处高亮各自独立：不并成一处，写回后仍是两处', () => {
    const source = '前 ==a== 中 ==b== 后';
    const first = roundTrip(source);
    expect(first.marks).toEqual(['highlight', 'highlight']);
    // 两处高亮各自独立：写回与原文逐字一致（合并成一处时会变成 a== ==b）
    expect(roundTrip(first.text).text).toBe(first.text);
  });

  it('高亮内可以出现单个等号（不是连续两个）', () => {
    const source = '==a=b==';
    const result = roundTrip(source);
    expect(result.marks).toEqual(['highlight']);
    expect(result.text).toBe(source);
  });

  it('表情别名只认自有属性：原型属性名不被替换成函数源码或 [object Object]', () => {
    for (const alias of ['constructor', 'toString', 'valueOf', 'hasOwnProperty']) {
      const text = roundTrip(`x :${alias}: y`).text;
      // writer 会给冒号加反斜杠转义；只看别名文字原样保留、且没有被替换
      expect(text.replace(/\\/g, '')).toBe(`x :${alias}: y`);
      expect(text).not.toMatch(/function|object Object/);
    }
  });
});

describe('未闭合的公式开标记', () => {
  const blockTypes = (source: string): string[] => {
    const types: string[] = [];
    parseMarkdown(source).forEach(node => { types.push(node.type.name); });
    return types;
  };
  /** 文档里是否有指定类型的节点，或带指定标记的文本 */
  const has = (source: string, type: string): boolean => {
    let found = false;
    parseMarkdown(source).descendants(node => { if (node.type.name === type || node.marks.some(mark => mark.type.name === type)) found = true; });
    return found;
  };

  it.each(['\\[1\\] Smith 等', '$$ 5 fee', '$$x$$ and more', '\\begin{align} a &= b'])(
    '%s 起头的一行是普通文本：后面的正文、标题、列表照常解析，不再被吞成 raw_block', opener => {
      const source = `${opener}\n\n后续正文 **粗体**\n\n## 标题\n\n- 项`;
      expect(blockTypes(source)).toEqual(['paragraph', 'paragraph', 'heading', 'bullet_list']);
      expect(has(source, 'raw_block')).toBe(false);
      const doc = parseMarkdown(source);
      expect(parseMarkdown(serializeMarkdown(doc)).toJSON()).toEqual(doc.toJSON());
    });

  it('\\[…\\] 同行闭合按行内公式处理，与行内规则口径一致；写回逐字节不变', () => {
    const source = '\\[1\\] Smith 等\n\n后续正文';
    const paragraph = required(parseMarkdown(source).firstChild);
    expect(paragraph.childCount).toBe(2);
    expect(required(paragraph.firstChild).type.name).toBe('math_inline');
    expect(required(paragraph.firstChild).attrs.source).toBe('1');
    expect(serializeMarkdown(parseMarkdown(source))).toBe(source);
  });

  it('同一行闭合后还有正文、或后面才出现独占一行的闭合定界符：都不是块级公式', () => {
    const source = '\\[1\\] Smith 等\n\nsome text\n\n\\]';
    expect(blockTypes(source)).toEqual(['paragraph', 'paragraph', 'paragraph']);
    // 写回不再逐字节相同：`]` 不转义（`\[…\]` 会被行内公式规则读成公式）；但语义必须稳定——
    // 写回再读是同一篇文档，且不出公式节点
    const doc = parseMarkdown(source);
    const written = serializeMarkdown(doc);
    expect(parseMarkdown(written).toJSON()).toEqual(doc.toJSON());
    expect(blockTypes(written)).toEqual(['paragraph', 'paragraph', 'paragraph']);
  });

  it.each(['> \\[1\\] Smith 等\n>\n> 后续 **粗体**', '- \\[1\\] Smith 等\n\n  后续 **粗体**'])(
    '引用与列表内同样成立：%s', source => {
      expect(has(source, 'raw_block')).toBe(false);
      expect(has(source, 'math_inline')).toBe(true);
      expect(has(source, 'strong')).toBe(true);
    });

  it('边界不变：闭合的仍是块级公式，定界符独占一行的未闭合块仍是不透明源码', () => {
    for (const source of ['\\[ a + b \\]\n\n后文', '$$ x = 1\n$$\n\n后文', '\\begin{align}\na &= b\n\\end{align}\n\n后文']) {
      expect(blockTypes(source)).toEqual(['math_block', 'paragraph']);
    }
    for (const source of ['$$\n  open', '\\[\n  open', '\\begin{align}\n  open']) {
      const doc = parseMarkdown(source);
      expect(blockTypes(source)).toEqual(['raw_block']);
      expect(required(doc.firstChild).textContent).toBe(source);
    }
  });
});

describe('details 块的写法', () => {
  /** 块 / 原子节点按类型、文字按内容与标记列出来 */
  const outline = (source: string): string[] => {
    const out: string[] = [];
    parseMarkdown(source).descendants(node => {
      if (node.isText) out.push(`${JSON.stringify(node.text)}${node.marks.map(mark => `:${mark.type.name}`).join('')}`);
      else if (node.type.name !== 'text') out.push(node.type.name);
    });
    return out;
  };

  it.each([
    ['<details><summary>详情</summary>内容</details>', ['details', 'details_summary', '"详情"', 'paragraph', '"内容"']],
    ['<details open><summary>详情</summary>内容</details>', ['details', 'details_summary', '"详情"', 'paragraph', '"内容"']],
    ['<details><summary>详情</summary></details>', ['details', 'details_summary', '"详情"', 'paragraph']],
    ['<details>内容</details>', ['details', 'paragraph', '"内容"']],
    ['<details><summary>**S**</summary>`x`</details>', ['details', 'details_summary', '"S":strong', 'paragraph', '"x":code']],
  ])('单行写法 %s 按多行写法同样产出 details / summary / 正文段落（修前落成 raw_block）', (source, expected) => {
    expect(outline(source)).toEqual(expected);
    const doc = parseMarkdown(source);
    expect(parseMarkdown(serializeMarkdown(doc)).toJSON()).toEqual(doc.toJSON());
    const kernel = createMarkdownKernel({ mode: 'md', source });
    kernels.push(kernel);
    expect(kernel.getMarkdown()).toBe(source); // 未编辑：原始字节
  });

  it('open 属性保留；summary 与开标记同行、正文占后续行；多行写法与修前一致', () => {
    expect(required(parseMarkdown('<details open><summary>详情</summary>内容</details>').firstChild).attrs.open).toBe(true);
    expect(required(parseMarkdown('<details><summary>详情</summary>内容</details>').firstChild).attrs.open).toBe(false);
    expect(outline('<details><summary>详情</summary>\n正文 **粗体**\n\n- 项\n</details>'))
      .toEqual(['details', 'details_summary', '"详情"', 'paragraph', '"正文 "', '"粗体":strong', 'bullet_list', 'list_item', 'paragraph', '"项"']);
    expect(outline('<details open>\n<summary>Summary</summary>\nBody\n</details>'))
      .toEqual(['details', 'details_summary', '"Summary"', 'paragraph', '"Body"']);
  });

  it('列表 / 引用内、打断段落的单行写法同样识别；嵌在多行 details 里的单行写法自成一块', () => {
    expect(outline('- <details><summary>S</summary>x</details>')).toEqual(['bullet_list', 'list_item', 'details', 'details_summary', '"S"', 'paragraph', '"x"']);
    expect(outline('> <details><summary>S</summary>x</details>')).toEqual(['blockquote', 'details', 'details_summary', '"S"', 'paragraph', '"x"']);
    expect(outline('text\n<details><summary>S</summary>x</details>\nmore'))
      .toEqual(['paragraph', '"text"', 'details', 'details_summary', '"S"', 'paragraph', '"x"', 'paragraph', '"more"']);
    expect(outline('<details>\n<summary>a</summary>\n<details><summary>b</summary>x</details>\n</details>'))
      .toEqual(['details', 'details_summary', '"a"', 'details', 'details_summary', '"b"', 'paragraph', '"x"']);
  });

  it('边界不变：未闭合、开标记行带着没闭合的正文、闭合后还有文字、带属性的写法仍是原样保留的 raw；行内出现的 <details> 仍是 raw_inline', () => {
    for (const source of [
      '<details>\n<summary>S</summary>\nBody', '<details>text', '<details><summary>S</summary>Body\nmore\n</details>',
      '<details><summary>S</summary>x</details> tail', '<details class="x"><summary>S</summary>y</details>',
    ]) {
      const doc = parseMarkdown(source);
      expect(required(doc.firstChild).type.name, source).toBe('raw_block');
      expect(required(doc.firstChild).textContent, source).toBe(source);
      expect(serializeMarkdown(doc)).toBe(source);
    }
    expect(outline('See <details><summary>x</summary>y</details> below'))
      .toEqual(['paragraph', '"See "', 'raw_inline', '"<details><summary>x</summary>y</details>"', '" below"']);
  });
});
