// @vitest-environment jsdom
import { required } from '../../tests/required';
import { hasOwnKey } from '../common/has-own-key';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ExportBlock, ExportInline, ExportMarks, MarkdownExportIr } from '../common/ipc';
import {
  EXPORT_IR_TOO_LARGE, EXPORT_PNG_MAX_BYTES, ExportIrTooLargeError, assertExportIrSize, buildExportIr, rasterizeSvg,
} from './export-ir';
import type { ExportFigure, ExportFigureResult, FigureRenderer } from './export-ir';

const documentSource = `# Title One

Paragraph with **bold**, *italic*, ~~strike~~, <u>under</u>, ==mark==, \`code\`, <kbd>Ctrl</kbd>, H~2~O, x^2^ and [link](https://example.com), [rel](./other.md) and <span style="color:#ff0000">red</span> and <span style="color:#f00">short</span>.  
Hard break line.

> [!WARNING]
> Callout **body**

> A quote

- a
- b
  - nested

1. one
2. two

- [x] done
- [ ] todo

\`\`\`js
const a = 1;
\`\`\`

| Left | Center | Right |
| :--- | :----: | ----: |
| a | b | c |

---

$$
a^2+b^2=c^2
$$

Inline $x+1$ math.

\`\`\`mermaid
graph TD; A-->B;
\`\`\`

![alt text](images/a.png)

<details><summary>More</summary>

Inside detail.

</details>

A footnote ref[^n] with an inline ![icon](icon.png).

[^n]: Footnote body.

<div align="center"><span>centered</span></div>

<script>alert(1)</script>
`;

const figureSvg = (kind: 'math' | 'mermaid'): { svg: string; width: number; height: number } =>
  ({ svg: `<svg data-${kind}></svg>`, width: 120, height: 40 });

const textMarks = (inlines: readonly ExportInline[], text: string): ExportMarks | undefined => {
  const inline = inlines.find((item): item is Extract<ExportInline, { type: 'text' }> =>
    item.type === 'text' && item.text === text);
  return inline?.marks;
};

describe('buildExportIr', () => {
  it('converts every supported element into the platform-neutral IR', async () => {
    const render = vi.fn(async (kind: 'math' | 'mermaid', figures: readonly ExportFigure[]) => figures.map(() => figureSvg(kind)));
    const ir: MarkdownExportIr = await buildExportIr(documentSource,
      { title: 'Doc', docPath: 'E:/docs/a.md', renderFigures: render });
    const blocks = ir.blocks;
    const ofType = <T extends ExportBlock['type']>(type: T): Extract<ExportBlock, { type: T }>[] =>
      blocks.filter((item): item is Extract<ExportBlock, { type: T }> => item.type === type);

    expect(ir.title).toBe('Doc');
    expect(ir.docPath).toBe('E:/docs/a.md');
    expect(blocks.map(block => block.type)).toEqual([
      'heading', 'paragraph', 'callout', 'blockquote', 'list', 'list', 'list', 'codeBlock',
      'table', 'horizontalRule', 'mathBlock', 'paragraph', 'mermaidBlock', 'imageBlock',
      'details', 'paragraph', 'paragraph', 'paragraph',
    ]);

    const heading = ofType('heading')[0];
    expect(heading.level).toBe(1);
    expect(heading.anchor).toBe('title-one');
    expect(heading.inlines).toEqual([{ type: 'text', text: 'Title One' }]);

    const rich = ofType('paragraph')[0];
    expect(textMarks(rich.inlines, 'bold')).toEqual({ bold: true });
    expect(textMarks(rich.inlines, 'italic')).toEqual({ italic: true });
    expect(textMarks(rich.inlines, 'strike')).toEqual({ strike: true });
    expect(textMarks(rich.inlines, 'under')).toEqual({ underline: true });
    expect(textMarks(rich.inlines, 'mark')).toEqual({ highlight: true });
    expect(textMarks(rich.inlines, 'code')).toEqual({ code: true });
    expect(textMarks(rich.inlines, 'Ctrl')).toEqual({ keyboard: true });
    expect(textMarks(rich.inlines, '2')).toEqual({ sub: true });
    expect(textMarks(rich.inlines, 'x')).toBeUndefined();
    expect(rich.inlines.find(item => item.type === 'text' && item.text === 'link')).toMatchObject({
      marks: { href: 'https://example.com' },
    });
    expect(textMarks(rich.inlines, 'rel')).toBeUndefined();
    expect(textMarks(rich.inlines, 'red')).toEqual({ color: '#ff0000' });
    expect(textMarks(rich.inlines, 'short')).toBeUndefined();
    expect(rich.inlines.some(item => item.type === 'text' && (item.marks?.sup ?? false))).toBe(true);
    expect(rich.inlines).toContainEqual({ type: 'hardBreak' });
    expect(textMarks(rich.inlines, 'Hard break line.')).toBeUndefined();

    expect(ofType('callout')[0]).toMatchObject({ type: 'callout', kind: 'warning' });
    expect(ofType('blockquote')[0]?.blocks[0]).toMatchObject({ type: 'paragraph' });

    const lists = ofType('list');
    expect(lists.map(list => [list.ordered, list.start])).toEqual([[false, 1], [true, 1], [false, 1]]);
    expect(lists[0].items.map(item => item.checked)).toEqual([null, null]);
    expect(lists[0].items[1].blocks.map(item => item.type)).toEqual(['paragraph', 'list']);
    expect(lists[2].items.map(item => item.checked)).toEqual([true, false]);

    expect(ofType('codeBlock')[0]).toEqual({ type: 'codeBlock', lang: 'js', code: 'const a = 1;' });

    const table = ofType('table')[0];
    expect(table.rows.map(row => row.header)).toEqual([true, false]);
    expect(table.rows[0].cells.map(cell => cell.align)).toEqual(['left', 'center', 'right']);
    expect(table.rows[1].cells.map(cell => cell.align)).toEqual(['left', 'center', 'right']);

    expect(ofType('horizontalRule')[0]).toEqual({ type: 'horizontalRule' });
    expect(ofType('mathBlock')[0]).toEqual({
      type: 'mathBlock', latex: 'a^2+b^2=c^2', svg: '<svg data-math></svg>', widthPx: 120, heightPx: 40,
    });

    const inlineMath = ofType('paragraph')
      .flatMap(paragraph => paragraph.inlines)
      .find((item): item is Extract<ExportInline, { type: 'mathInline' }> => item.type === 'mathInline');
    expect(inlineMath).toEqual({ type: 'mathInline', latex: 'x+1', svg: '<svg data-math></svg>', widthPx: 120, heightPx: 40 });

    expect(ofType('mermaidBlock')[0]).toEqual({
      type: 'mermaidBlock', code: 'graph TD; A-->B;', svg: '<svg data-mermaid></svg>', widthPx: 120, heightPx: 40,
    });
    expect(ofType('imageBlock')[0]).toEqual({ type: 'imageBlock', src: 'images/a.png', alt: 'alt text' });

    const details = ofType('details')[0];
    expect(details.summary).toBe('More');
    expect(details.blocks).toMatchObject([{ type: 'paragraph', inlines: [{ type: 'text', text: 'Inside detail.' }] }]);

    const noteParagraph = required(ofType('paragraph').find(paragraph =>
      paragraph.inlines.some(item => item.type === 'footnoteRef')));
    expect(noteParagraph.inlines).toContainEqual({ type: 'image', src: 'icon.png', alt: 'icon' });

    expect(Object.keys(ir.footnotes)).toEqual(['n']);
    expect(ir.footnotes.n).toMatchObject([{ type: 'paragraph', inlines: [{ type: 'text', text: 'Footnote body.' }] }]);

    const centered = ofType('paragraph').find(paragraph => paragraph.align === 'center');
    expect(centered?.inlines).toMatchObject([{ type: 'text', text: '<span>centered</span>' }]);

    expect(render.mock.calls).toEqual([
      ['math', [
        { code: 'a^2+b^2=c^2', inline: false },
        { code: 'x+1', inline: true },
      ]],
      ['mermaid', [{ code: 'graph TD; A-->B;', inline: false }]],
    ]);
  });

  it('degrades raw HTML to plain text instead of a raw channel', async () => {
    const ir = await buildExportIr('<script>alert(1)</script>\n\nInline <iframe src="https://evil"></iframe> text', {
      title: 'raw', docPath: null,
    });
    expect(ir.blocks.map(block => block.type)).toEqual(['paragraph', 'paragraph']);
    const script = ir.blocks[0];
    const inline = ir.blocks[1];
    expect(script.type === 'paragraph' && script.inlines[0]).toEqual({ type: 'text', text: '<script>alert(1)</script>' });
    expect(inline.type === 'paragraph' && inline.inlines.every(item => item.type === 'text' && item.marks === undefined)).toBe(true);
    expect(JSON.stringify(ir)).not.toContain('"type":"raw');
  });

  it('normalizes CRLF input before parsing', async () => {
    const ir = await buildExportIr('# Title\r\n\r\n```js\r\nlet a = 1;\r\n```\r\n\r\nline\r\n', {
      title: 'crlf', docPath: null,
    });
    expect(JSON.stringify(ir)).not.toContain('\\r');
    expect(ir.blocks[0]).toMatchObject({ type: 'heading', inlines: [{ type: 'text', text: 'Title' }] });
    expect(ir.blocks[1]).toEqual({ type: 'codeBlock', lang: 'js', code: 'let a = 1;' });
  });

  it('keeps source text when the figure renderer is omitted, fails, or returns null', async () => {
    const source = '$$\nx^2\n$$\n\nInline $y$ math.\n\n```mermaid\ngraph TD; A-->B;\n```';
    const omitted = await buildExportIr(source, { title: 'omitted', docPath: null });
    expect(omitted.blocks[0]).toEqual({ type: 'mathBlock', latex: 'x^2' });
    expect(omitted.blocks[2]).toEqual({ type: 'mermaidBlock', code: 'graph TD; A-->B;' });

    const failing: FigureRenderer = async () => { throw new Error('render failed'); };
    const failed = await buildExportIr(source, { title: 'failed', docPath: null, renderFigures: failing });
    expect(failed.blocks[0]).toEqual({ type: 'mathBlock', latex: 'x^2' });
    expect(failed.blocks[2]).toEqual({ type: 'mermaidBlock', code: 'graph TD; A-->B;' });
    const inlineMath = failed.blocks
      .flatMap(block => block.type === 'paragraph' ? block.inlines : [])
      .find(item => item.type === 'mathInline');
    expect(inlineMath).toEqual({ type: 'mathInline', latex: 'y' });

    const nullRenderer: FigureRenderer = async (_kind, figures) => figures.map(() => null);
    const empty = await buildExportIr(source, { title: 'null', docPath: null, renderFigures: nullRenderer });
    expect(empty.blocks[0]).toEqual({ type: 'mathBlock', latex: 'x^2' });

    const throwing: FigureRenderer = () => { throw new Error('sync render failure'); };
    const thrown = await buildExportIr(source, { title: 'thrown', docPath: null, renderFigures: throwing });
    expect(thrown.blocks[0]).toEqual({ type: 'mathBlock', latex: 'x^2' });
  });

  it('只降级失败的那一张图，同批其余结果照常写入', async () => {
    const source = '$$\na\n$$\n\n$$\nb\n$$';
    const render: FigureRenderer = async (_kind, figures) => figures.map((_, index) =>
      index === 0 ? null : { svg: '<svg data-math></svg>', width: 120, height: 40 });
    const ir = await buildExportIr(source, { title: 'partial', docPath: null, renderFigures: render });
    expect(ir.blocks[0]).toEqual({ type: 'mathBlock', latex: 'a' });
    expect(ir.blocks[1]).toEqual({ type: 'mathBlock', latex: 'b', svg: '<svg data-math></svg>', widthPx: 120, heightPx: 40 });
  });

  it('宽高非有限正数或超出后端上限时丢掉图形与尺寸，按源码文本降级', async () => {
    const source = '$$\na\n$$\n\n$$\nb\n$$\n\n$$\nc\n$$';
    const render: FigureRenderer = async (_kind, figures) => figures.map((_, index) => ({
      svg: '<svg/>', width: index === 0 ? Number.NaN : index === 1 ? 0 : 10,
      height: index === 0 ? 10 : index === 1 ? 10 : 100_001,
    }));
    const ir = await buildExportIr(source, { title: 'dims', docPath: null, renderFigures: render });
    expect(ir.blocks).toEqual([
      { type: 'mathBlock', latex: 'a' },
      { type: 'mathBlock', latex: 'b' },
      { type: 'mathBlock', latex: 'c' },
    ]);
  });

  it('脚注标签与 Object.prototype 同名时仍按自身数组收集', async () => {
    const ir = await buildExportIr('ref[^constructor]\n\n[^constructor]: body', { title: 'proto', docPath: null });
    expect(hasOwnKey(ir.footnotes, 'constructor')).toBe(true);
    expect(ir.footnotes.constructor).toMatchObject([{ type: 'paragraph', inlines: [{ type: 'text', text: 'body' }] }]);
  });

  it('times out a hung figure renderer and continues', async () => {
    vi.useFakeTimers();
    try {
      const hung: FigureRenderer = () => new Promise<ReadonlyArray<ExportFigureResult | null>>(() => undefined);
      const pending = buildExportIr('$$\nx\n$$', { title: 'hung', docPath: null, renderFigures: hung });
      await vi.advanceTimersByTimeAsync(60_000);
      await expect(pending).resolves.toMatchObject({
        blocks: [{ type: 'mathBlock', latex: 'x' }],
      });
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('assertExportIrSize', () => {
  it('accepts a normal IR', async () => {
    const ir = await buildExportIr('# T\n\ntext', { title: 't', docPath: null });
    expect(() => assertExportIrSize(ir)).not.toThrow();
  });

  it('rejects an oversized pngBase64 with the stable sentinel', () => {
    const pngBase64 = 'A'.repeat(EXPORT_PNG_MAX_BYTES + 1);
    const cases: MarkdownExportIr[] = [
      { title: 'block', docPath: null, blocks: [{ type: 'mathBlock', latex: 'x', pngBase64 }], footnotes: {} },
      { title: 'inline', docPath: null,
        blocks: [{ type: 'paragraph', inlines: [{ type: 'mathInline', latex: 'x', pngBase64 }] }], footnotes: {} },
      { title: 'footnote', docPath: null, blocks: [], footnotes: { n: [{ type: 'mermaidBlock', code: 'graph', pngBase64 }] } },
    ];
    for (const ir of cases) {
      try {
        assertExportIrSize(ir);
        expect.unreachable('oversized pngBase64 must be rejected');
      } catch (error) {
        expect(error).toBeInstanceOf(ExportIrTooLargeError);
        expect(error).toMatchObject({ code: EXPORT_IR_TOO_LARGE });
      }
    }
  });
});

describe('rasterizeSvg', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('replaces currentColor and returns a PNG data URL through a canvas stub', async () => {
    class FakeImage {
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      set src(_value: string) { queueMicrotask(() => this.onload?.()); }
    }
    vi.stubGlobal('Image', FakeImage);
    const createObjectURL = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:svg');
    const revokeObjectURL = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);
    const context = { fillStyle: '', fillRect: vi.fn(), drawImage: vi.fn() };
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(context as unknown as CanvasRenderingContext2D);
    const toDataURL = vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockReturnValue('data:image/png;base64,iVBORw0KGgo=');

    const result = await rasterizeSvg('<svg stroke="currentColor">currentColor</svg>', 10, 5);

    expect(result).toBe('data:image/png;base64,iVBORw0KGgo=');
    const blob = createObjectURL.mock.calls[0]?.[0];
    expect(blob).toBeInstanceOf(Blob);
    if (!(blob instanceof Blob)) throw new Error('expected an SVG blob');
    const text = await blob.text();
    expect(text).not.toContain('currentColor');
    expect(text).toContain('#111111');
    expect(context.fillStyle).toBe('#ffffff');
    expect(context.fillRect).toHaveBeenCalledWith(0, 0, 20, 10);
    expect(context.drawImage).toHaveBeenCalledWith(expect.any(FakeImage), 0, 0, 20, 10);
    expect(toDataURL).toHaveBeenCalledWith('image/png');
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:svg');
  });

  it('rejects when the image API is unavailable', async () => {
    vi.stubGlobal('Image', undefined);
    await expect(rasterizeSvg('<svg></svg>', 10, 5)).rejects.toThrow('EXPORT_CANVAS_UNAVAILABLE');
  });
});
