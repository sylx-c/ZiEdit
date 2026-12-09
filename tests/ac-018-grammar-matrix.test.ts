// US4 T043/T044：CommonMark + GFM + 项目扩展的语义矩阵与双形态一致性。
import { describe, expect, it } from 'vitest';
import { parseMarkdown } from '../src/markdown-view/pm/markdown-parser';
import { serializeMarkdown } from '../src/markdown-view/pm/markdown-writer';
import { MarkdownKernel } from '../src/markdown-view/pm/kernel';

const mixed = [
  '---\ntitle: matrix\n---',
  'Setext title\n===',
  '# ATX **strong**',
  'paragraph with <u>under</u>, <kbd>Ctrl</kbd>, <span style="color:#336699">color</span>, ==mark==, x^2^, H~2~O, :smile:.',
  '- [x] task\n- item\n\n1. ordered\n2. next',
  '> [!NOTE]\n> note',
  '> [!TIP]\n> tip',
  '> [!IMPORTANT]\n> important',
  '> [!WARNING]\n> warning',
  '> [!CAUTION]\n> caution',
  '| left | right |\n| :--- | ---: |\n| **bold** | `code` |',
  'Inline $x+y$ and \\(a+b\\) and \\[c+d\\].',
  '$$\na+b\n$$',
  '\\[\nc+d\n\\]',
  '\\begin{aligned}\na &= b\n\\end{aligned}',
  '```mermaid\ngraph LR\nA --> B\n```',
  '<center>\n**centered**\n</center>',
  '<div align="right">\nright\n</div>',
  '<p align="left">left</p>',
  '<details open>\n<summary>Summary</summary>\nBody\n</details>',
  '[TOC]',
  'Footnote[^a].\n\n[^a]: definition',
].join('\n\n');

function nodeNames(doc: ReturnType<typeof parseMarkdown>): string[] {
  const names: string[] = [];
  doc.descendants(node => { names.push(node.type.name); });
  return names;
}

describe('Markdown grammar matrix', () => {
  it('recognizes the full supported matrix without opaque raw fallbacks', () => {
    const doc = parseMarkdown(mixed);
    const names = nodeNames(doc);
    for (const expected of ['front_matter', 'heading', 'paragraph', 'task_item', 'ordered_list', 'table',
      'math_inline', 'math_block', 'mermaid_block', 'callout', 'details', 'html_align', 'toc', 'footnote_def', 'footnote_ref']) {
      expect(names, expected).toContain(expected);
    }
    expect(names).not.toContain('raw_block');
    expect(names).not.toContain('raw_inline');
    const alignments: string[] = [];
    doc.descendants(node => { if (node.type.name === 'html_align') alignments.push(String(node.attrs.align)); });
    expect(alignments).toEqual(['center', 'right', 'left']);
    const math: string[] = [];
    doc.descendants(node => { if (node.type.name === 'math_inline' || node.type.name === 'math_block') math.push(String(node.attrs.markup)); });
    expect(math).toEqual(expect.arrayContaining(['$', '\\(', '\\[', '$$', '\\begin{aligned}']));
    const callouts: string[] = [];
    doc.descendants(node => { if (node.type.name === 'callout') callouts.push(String(node.attrs.type)); });
    expect(callouts).toEqual(['NOTE', 'TIP', 'IMPORTANT', 'WARNING', 'CAUTION']);
  });

  it('serializes supported nodes deterministically and reparses to the same document', () => {
    const doc = parseMarkdown(mixed);
    const written = serializeMarkdown(doc);
    expect(parseMarkdown(written).toJSON()).toEqual(doc.toJSON());
    expect(written).toContain('Setext title\n===');
    expect(written).toContain('<center>');
    expect(written).toContain('\\begin{aligned}');
    expect(written).toContain('<span style="color:#336699">color</span>');
  });

  it('keeps one PM document identity and equivalent structure in md and wysiwyg', () => {
    const doc = parseMarkdown(mixed);
    const kernel = new MarkdownKernel({ mode: 'md', source: mixed, doc, write: serializeMarkdown });
    const before = kernel.state.doc;
    kernel.setMode('wysiwyg');
    expect(kernel.state.doc).toBe(before);
    expect(kernel.getMarkdown()).toBe(mixed);
    kernel.setMode('md');
    expect(kernel.state.doc).toBe(before);
    expect(kernel.getMarkdown()).toBe(mixed);
    kernel.destroy();
  });
});
