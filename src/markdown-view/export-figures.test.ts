// @vitest-environment jsdom
// 导出图形采集：渲染结果 HTML → 独立 <svg> 与像素尺寸；Word 导出前把 IR 里的图形光栅化为 PNG。
import { describe, expect, it, vi } from 'vitest';
import type { MarkdownExportIr } from '../common/ipc';

const renderService = vi.hoisted(() => ({ requestExportRender: vi.fn(), requestRender: vi.fn() }));
vi.mock('./render-service', () => ({
  requestExportRender: (block: unknown, context: unknown, dark: boolean) => renderService.requestExportRender(block, context, dark),
  requestRender: (block: unknown, context: unknown, dark: boolean) => renderService.requestRender(block, context, dark),
  createRenderContext: () => ({ mathDigest: '[]', mathBatch: false, resolve: () => [] }),
}));

const exportIr = vi.hoisted(() => ({ rasterizeSvg: vi.fn(async (_svg: string, _w: number, _h: number, _scale?: number) => 'data:image/png;base64,iVBORw0KGgo=') }));
vi.mock('./export-ir', async importOriginal => {
  const original = await importOriginal<typeof import('./export-ir')>();
  return { ...original, rasterizeSvg: (svg: string, w: number, h: number, scale?: number) => exportIr.rasterizeSvg(svg, w, h, scale) };
});

import { createExportFigureRenderer, fitExportWidth, rasterizeIrForDocx, svgOf } from './export-figures';

describe('svgOf：从渲染结果里取独立 svg 与尺寸', () => {
  it('MathJax 形态（ex 单位 + viewBox）：按 ex→px 换算，补 xmlns', () => {
    const html = '<mjx-container class="MathJax"><svg style="vertical-align: -0.566ex" width="16.6ex" height="2.262ex" viewBox="0 -750 7500 1000"><path d="M0 0"/></svg></mjx-container>';
    const figure = svgOf(html);
    expect(figure).not.toBeNull();
    expect(figure!.width).toBe(Math.round(16.6 * 8));
    expect(figure!.height).toBe(Math.round(2.262 * 8));
    expect(figure!.svg.startsWith('<svg')).toBe(true);
    expect(figure!.svg).toContain('xmlns="http://www.w3.org/2000/svg"');
    expect(figure!.svg).not.toContain('mjx-container');
  });

  it('Mermaid 形态（百分比宽 + viewBox + max-width）：按 viewBox 比例与 max-width 取像素尺寸', () => {
    const html = '<svg width="100%" id="d" viewBox="0 0 300 120" style="max-width: 300px;" xmlns="http://www.w3.org/2000/svg"><rect/></svg>';
    const figure = svgOf(html);
    expect(figure).toEqual({ svg: expect.stringContaining('<rect'), width: 300, height: 120 });
  });

  it('没有 svg 或量不出尺寸时返回 null', () => {
    expect(svgOf('<span>nothing</span>')).toBeNull();
    expect(svgOf('<svg></svg>')).toBeNull();
  });
});

describe('fitExportWidth：按页心宽度等比钳制', () => {
  it('窄图原样取整，宽图压到 600 宽并等比缩高', () => {
    expect(fitExportWidth(300, 120)).toEqual({ widthPx: 300, heightPx: 120 });
    expect(fitExportWidth(1200, 480)).toEqual({ widthPx: 600, heightPx: 240 });
  });
});

describe('createExportFigureRenderer', () => {
  it('整批白底渲染（dark=false），返回与输入同序的独立 svg；失败或抛错只把该槽位置空', async () => {
    const good = { html: '<svg width="10ex" height="2ex" viewBox="0 0 100 20"><path/></svg>' };
    renderService.requestExportRender
      .mockResolvedValueOnce(good)
      .mockResolvedValueOnce(good)
      .mockResolvedValueOnce({ error: 'MATH_SYNTAX' })
      .mockResolvedValueOnce(good);
    const render = createExportFigureRenderer();
    const results = await render('math', [
      { code: 'x^2', inline: true },
      { code: 'y', inline: true },
      { code: '\\frac{', inline: false },
      { code: 'z', inline: false },
    ]);
    expect(results).toEqual([
      { svg: expect.stringContaining('<path'), width: 80, height: 16 },
      { svg: expect.stringContaining('<path'), width: 80, height: 16 },
      null,
      { svg: expect.stringContaining('<path'), width: 80, height: 16 },
    ]);
    const [block, , dark] = renderService.requestExportRender.mock.calls[0]! as unknown as [unknown, unknown, boolean];
    expect((block as { kind: string; source: string; display: boolean })).toMatchObject({ kind: 'math', source: 'x^2', display: false });
    expect(dark).toBe(false);
    renderService.requestExportRender.mockResolvedValueOnce({ error: 'MATH_SYNTAX' });
    expect(await render('math', [{ code: '\\frac{', inline: false }])).toEqual([null]);
    renderService.requestExportRender.mockRejectedValueOnce(new Error('boom'));
    expect(await render('mermaid', [{ code: 'graph TD; A-->B', inline: false }])).toEqual([null]);
  });
});

describe('rasterizeIrForDocx', () => {
  const ir = (): MarkdownExportIr => ({
    title: 't', docPath: null, footnotes: { '1': [{ type: 'mathBlock', latex: 'x', svg: '<svg/>', widthPx: 1000, heightPx: 500 }] },
    blocks: [
      { type: 'mathBlock', latex: 'a', svg: '<svg/>', widthPx: 100, heightPx: 50 },
      { type: 'paragraph', inlines: [{ type: 'mathInline', latex: 'b', svg: '<svg/>', widthPx: 20, heightPx: 10 }, { type: 'text', text: 'x' }] },
      { type: 'list', ordered: false, start: 1, items: [{ checked: null, blocks: [{ type: 'mermaidBlock', code: 'c', svg: '<svg/>', widthPx: 1200, heightPx: 600 }] }] },
      { type: 'table', rows: [{ header: true, cells: [{ align: 'left', inlines: [{ type: 'mathInline', latex: 'd', svg: '<svg/>', widthPx: 30, heightPx: 15 }] }] }] },
      { type: 'codeBlock', lang: 'js', code: 'console.log(1)' },
    ],
  });

  it('遍历嵌套块、表格单元与脚注：全部图形填入 pngBase64（去掉 data 前缀），按页心宽度钳制', async () => {
    exportIr.rasterizeSvg.mockClear();
    const result = await rasterizeIrForDocx(ir());
    const math = result.blocks[0]!;
    expect(math.type === 'mathBlock' && math.pngBase64).toBe('iVBORw0KGgo=');
    const sizes = exportIr.rasterizeSvg.mock.calls.map(call => [call[1], call[2]]);
    expect(sizes).toContainEqual([600, 300]); // 1200 宽的图表压到页心宽度
    expect(sizes).toContainEqual([100, 50]);
    expect(exportIr.rasterizeSvg).toHaveBeenCalledTimes(5);
    const footnote = result.footnotes['1']![0]!;
    expect(footnote.type === 'mathBlock' && footnote.pngBase64).toBe('iVBORw0KGgo=');
  });

  it('单图光栅化失败保持为空（后端按源码文本降级），其余图形照常；已有 pngBase64 的不重画', async () => {
    exportIr.rasterizeSvg.mockClear();
    exportIr.rasterizeSvg.mockRejectedValueOnce(new Error('no canvas'));
    const doc = ir();
    const paragraph = doc.blocks[1]!;
    if (paragraph.type !== 'paragraph') throw new Error('fixture: expected paragraph');
    const firstInline = paragraph.inlines[0]!;
    if (firstInline.type !== 'mathInline') throw new Error('fixture: expected mathInline');
    firstInline.pngBase64 = 'EXISTING';
    const result = await rasterizeIrForDocx(doc);
    expect(result.blocks[0]!.type === 'mathBlock' && result.blocks[0]!.pngBase64).toBeUndefined();
    const inline = result.blocks[1]!;
    expect(inline.type === 'paragraph' && inline.inlines[0]!.type === 'mathInline' && inline.inlines[0]!.pngBase64).toBe('EXISTING');
    expect(exportIr.rasterizeSvg).toHaveBeenCalledTimes(4);
  });

  it('非 PNG 的 data URL 或 PNG 魔数不对时不写入 pngBase64（后端按源码文本降级）', async () => {
    exportIr.rasterizeSvg.mockClear();
    exportIr.rasterizeSvg
      .mockResolvedValueOnce('data:,')
      .mockResolvedValueOnce('data:image/png;base64,AAAA');
    const doc = ir();
    doc.blocks = [
      { type: 'mathBlock', latex: 'a', svg: '<svg/>', widthPx: 100, heightPx: 50 },
      { type: 'mathBlock', latex: 'b', svg: '<svg/>', widthPx: 100, heightPx: 50 },
    ];
    doc.footnotes = {};
    const result = await rasterizeIrForDocx(doc);
    for (const block of result.blocks) {
      expect(block.type === 'mathBlock' && block.pngBase64).toBeUndefined();
    }
  });
});
