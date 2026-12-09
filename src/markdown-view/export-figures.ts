// export-figures —— 导出用的离线白底图形采集：复用 render-service（dark = false）把公式 / 图表排成独立 <svg>，
// 交 export-ir 写入 IR；任一图形失败返回 null，由 IR 侧降级为源码文本，不中断整篇导出。
// Word 路径再把 svg 光栅化为 PNG（rasterizeSvg）填进 pngBase64；PDF 路径直接嵌矢量 svg。
import { createRenderContext, requestExportRender, type RenderContext } from './render-service';
import type { RenderBlock } from './render-model';
import type { ExportFigureResult, FigureRenderer } from './export-ir';
import { assertExportIrSize, rasterizeSvg } from './export-ir';
import type { ExportBlock, ExportInline, MarkdownExportIr } from '../common/ipc';

/** 页心宽度（A4 去页边距，96dpi）：嵌入图形按此宽度等比缩放，超宽的图不溢出页面。 */
export const EXPORT_CONTENT_WIDTH_PX = 600;
/** MathJax 的 ex 单位换算（导出正文约 16px 字号时 1ex ≈ 8px）。 */
const EX_PX = 8;
/** 单图导出渲染上限：超时只降级这一张，下一张从自己的计时重新开始。 */
const EXPORT_FIGURE_TIMEOUT_MS = 10_000;
const PNG_DATA_URL_PREFIX = 'data:image/png;base64,';

/** 导出图形渲染器：整篇同类图形共用一个渲染上下文（跨公式编号 / 引用 / 宏看得到整批），
 *  每张图独立计时并依次入队，单张超时只降级自己。 */
export function createExportFigureRenderer(): FigureRenderer {
  return async (kind, figures) => {
    const blocks: RenderBlock[] = figures.map((figure, index) => ({
      kind, source: figure.code, display: !figure.inline, from: index, to: index + figure.code.length,
    }));
    const context = createRenderContext(blocks);
    const results: Array<ExportFigureResult | null> = [];
    for (const block of blocks) results.push(await renderFigure(block, context));
    return results;
  };
}

async function renderFigure(block: RenderBlock, context: RenderContext): Promise<ExportFigureResult | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeout = new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), EXPORT_FIGURE_TIMEOUT_MS); });
    const result = await Promise.race([requestExportRender(block, context, false), timeout]);
    return result && result.error === undefined ? svgOf(result.html) : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function px(value: string | null): number {
  const text = (value ?? '').trim();
  const match = /^(-?\d+(?:\.\d+)?)(ex|px|em)?$/.exec(text);
  if (!match) return 0;
  const n = Number(match[1]);
  if (!Number.isFinite(n) || n <= 0) return 0;
  if (match[2] === 'ex') return n * EX_PX;
  if (match[2] === 'em') return n * 16;
  return n;
}

/** 从渲染结果 HTML 里取出独立 <svg> 与像素尺寸：优先 width/height 属性，其次 viewBox，再退到 style 的 max-width。 */
export function svgOf(html: string): { svg: string; width: number; height: number } | null {
  const template = document.createElement('template');
  template.innerHTML = html;
  const svg = template.content.querySelector('svg');
  if (!svg) return null;
  let width = px(svg.getAttribute('width'));
  let height = px(svg.getAttribute('height'));
  const box = (svg.getAttribute('viewBox') ?? '').trim().split(/[\s,]+/).map(Number);
  const boxW = box.length === 4 && box[2]! > 0 ? box[2]! : 0;
  const boxH = box.length === 4 && box[3]! > 0 ? box[3]! : 0;
  if ((!width || !height) && boxW && boxH) {
    if (!width && !height) {
      const maxWidth = px(/max-width:\s*([\d.]+px)/.exec(svg.getAttribute('style') ?? '')?.[1] ?? null);
      width = maxWidth || EXPORT_CONTENT_WIDTH_PX;
    }
    height = height || width * (boxH / boxW);
    width = width || height * (boxW / boxH);
  }
  if (!width || !height) return null;
  svg.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
  return { svg: svg.outerHTML, width: Math.round(width), height: Math.round(height) };
}

/** 图形按页心宽度等比钳制后的尺寸。 */
export function fitExportWidth(width: number, height: number, max = EXPORT_CONTENT_WIDTH_PX): { widthPx: number; heightPx: number } {
  if (width <= max) return { widthPx: Math.round(width), heightPx: Math.round(height) };
  const ratio = max / width;
  return { widthPx: max, heightPx: Math.max(1, Math.round(height * ratio)) };
}

/** 画布可能给出 data:, 或非 PNG 的 data URL：只有前缀与 PNG 魔数都对上才交给后端。 */
function pngPayload(dataUrl: string): string | undefined {
  if (!dataUrl.startsWith(PNG_DATA_URL_PREFIX)) return undefined;
  const payload = dataUrl.slice(PNG_DATA_URL_PREFIX.length);
  try {
    const head = atob(payload.slice(0, 8));
    if (head.length < 4 || head.charCodeAt(0) !== 0x89 || head.charCodeAt(1) !== 0x50
      || head.charCodeAt(2) !== 0x4e || head.charCodeAt(3) !== 0x47) return undefined;
  } catch {
    return undefined;
  }
  return payload;
}

/** Word 导出前的光栅化：遍历 IR 的全部图形（含嵌套块与脚注），svg → 2x PNG 写入 pngBase64，并复核体积上限。
 *  单图光栅化失败保持 pngBase64 为空（Rust 侧按源码文本降级），不中断导出。 */
export async function rasterizeIrForDocx(ir: MarkdownExportIr): Promise<MarkdownExportIr> {
  const fill = async (figure: { svg?: string; widthPx?: number; heightPx?: number; pngBase64?: string }): Promise<void> => {
    if (!figure.svg || !figure.widthPx || !figure.heightPx || figure.pngBase64) return;
    const fitted = fitExportWidth(figure.widthPx, figure.heightPx);
    try {
      const png = await rasterizeSvg(figure.svg, fitted.widthPx, fitted.heightPx);
      figure.pngBase64 = pngPayload(png);
    } catch {
      figure.pngBase64 = undefined;
    }
  };
  const walkInlines = async (inlines: readonly ExportInline[]): Promise<void> => {
    for (const inline of inlines) {
      if (inline.type === 'mathInline') await fill(inline);
    }
  };
  const walk = async (blocks: readonly ExportBlock[]): Promise<void> => {
    for (const block of blocks) {
      if (block.type === 'mathBlock' || block.type === 'mermaidBlock') await fill(block);
      else if (block.type === 'blockquote' || block.type === 'callout' || block.type === 'details') await walk(block.blocks);
      else if (block.type === 'list') {
        for (const item of block.items) await walk(item.blocks);
      } else if (block.type === 'table') {
        for (const row of block.rows) for (const cell of row.cells) await walkInlines(cell.inlines);
      } else if (block.type === 'heading' || block.type === 'paragraph') await walkInlines(block.inlines);
    }
  };
  await walk(ir.blocks);
  for (const blocks of Object.values(ir.footnotes)) await walk(blocks);
  assertExportIrSize(ir);
  return ir;
}
