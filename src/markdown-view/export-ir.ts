import type {
  ExportBlock, ExportInline, ExportListItem, ExportMarks, ExportTableRow, MarkdownExportIr,
} from '../common/ipc';
import { toLf } from '../common/text';
import { parseMarkdown } from './pm/markdown-parser';
import { calloutDisplayName, calloutNameOf, calloutTypeOf } from './pm/nodeviews/callout';
import type { MarkdownNode } from './pm/schema';

/** 图形渲染结果：已净化的独立 SVG 与像素尺寸。 */
export interface ExportFigureResult {
  svg: string;
  width: number;
  height: number;
}

/** 整篇导出的全部同类型图形；按文档顺序收集后一次排版，跨公式编号 / 引用 / 宏才看得到整批。 */
export interface ExportFigure {
  readonly code: string;
  readonly inline: boolean;
}

/** 批量图形渲染器：一次交出一类的全部图形，返回与输入同序的槽位（失败 / 超时为 null）。 */
export type FigureRenderer = (
  kind: 'math' | 'mermaid',
  figures: readonly ExportFigure[],
) => Promise<ReadonlyArray<ExportFigureResult | null>>;

export interface BuildExportIrOptions {
  title: string;
  docPath: string | null;
  /** 缺省不采集图形：公式 / 图表保留源码，交由导出端按纯文本降级。 */
  renderFigures?: FigureRenderer;
}

/** 单图 PNG 上限（base64 字符数即 ASCII 字节数）。 */
export const EXPORT_PNG_MAX_BYTES = 8 * 1024 * 1024;
/** 整份 IR 序列化上限（UTF-8 字节）。 */
const EXPORT_IR_MAX_BYTES = 64 * 1024 * 1024;
/** 调用方据此映射本地化错误文案。 */
export const EXPORT_IR_TOO_LARGE = 'EXPORT_IR_TOO_LARGE';

export class ExportIrTooLargeError extends Error {
  readonly code = EXPORT_IR_TOO_LARGE;
  constructor(detail: string) {
    super(`${EXPORT_IR_TOO_LARGE}: ${detail}`);
    this.name = 'ExportIrTooLargeError';
  }
}

const calloutKinds = ['note', 'tip', 'important', 'warning', 'caution'] as const;
type CalloutKind = (typeof calloutKinds)[number];

type Align = 'left' | 'center' | 'right';

interface FigureSlot extends ExportFigure {
  readonly kind: 'math' | 'mermaid';
  readonly apply: (figure: ExportFigureResult) => void;
}

interface WalkContext {
  readonly renderFigures?: FigureRenderer;
  readonly anchors: Set<string>;
  readonly footnotes: Record<string, ExportBlock[]>;
  readonly figures: FigureSlot[];
}

/** 图形渲染超时：超时按降级处理，绝不让单张公式 / 图表挂住整篇导出。 */
const FIGURE_TIMEOUT_MS = 10_000;
/** 导出端接受的图形边长上限（后端同值校验）；超出即按源码文本降级，不让整篇 IR 被拒。 */
const FIGURE_MAX_DIMENSION = 100_000;
/** 光栅化画布像素总量上限（width × height × scale²）：超限按比例降低缩放，保持纵横比，不让画布分配失败。 */
const EXPORT_RASTER_MAX_PIXELS = 64 * 1024 * 1024;

const childrenOf = (node: MarkdownNode): MarkdownNode[] => {
  const children: MarkdownNode[] = [];
  node.forEach(child => { children.push(child); });
  return children;
};

const textOf = (node: MarkdownNode): string => node.isText ? node.text ?? '' : node.textContent;

function alignOf(value: unknown): Align | undefined {
  const align = String(value ?? '').toLowerCase();
  return align === 'left' || align === 'center' || align === 'right' ? align : undefined;
}

function calloutKindOf(value: unknown): CalloutKind {
  const mapped = calloutTypeOf(value).toLowerCase();
  return (calloutKinds as readonly string[]).includes(mapped) ? mapped as CalloutKind : 'note';
}

function calloutTitleOf(attrs: Record<string, unknown>): string | undefined {
  const custom = String(attrs.title ?? '').trim();
  if (custom) return custom;
  const name = calloutNameOf(attrs.type);
  return (calloutKinds as readonly string[]).includes(name.toLowerCase()) ? undefined : calloutDisplayName(name);
}

function headingLevelOf(value: unknown): 1 | 2 | 3 | 4 | 5 | 6 {
  const level = Math.round(Number(value));
  return (Number.isFinite(level) ? Math.min(6, Math.max(1, level)) : 1) as 1 | 2 | 3 | 4 | 5 | 6;
}

/** 标题锚点与 navigation.ts 的 markdownHeadings 同一规则（正文目录与导出文档互相可跳）。 */
function headingAnchor(text: string, used: Set<string>): string {
  const base = text.trim().toLowerCase().replace(/[^\p{L}\p{N}_\s-]/gu, '').trim().replace(/\s+/g, '-') || 'heading';
  let anchor = base;
  for (let suffix = 1; used.has(anchor); suffix++) anchor = `${base}-${suffix}`;
  used.add(anchor);
  return anchor;
}

function pxOf(value: unknown): number | undefined {
  const px = Number(value);
  return Number.isFinite(px) && px > 0 ? px : undefined;
}

function marksOf(node: MarkdownNode): ExportMarks | undefined {
  if (node.marks.length === 0) return undefined;
  const marks: ExportMarks = {};
  for (const mark of node.marks) {
    switch (mark.type.name) {
      case 'strong': marks.bold = true; break;
      case 'em': marks.italic = true; break;
      case 'underline': marks.underline = true; break;
      case 'strikethrough': marks.strike = true; break;
      case 'highlight': marks.highlight = true; break;
      case 'code': marks.code = true; break;
      case 'keyboard': marks.keyboard = true; break;
      case 'superscript': marks.sup = true; break;
      case 'subscript': marks.sub = true; break;
      case 'text_color': {
        // 导出端只接受 #RRGGBB；rgb()/3 位缩写等源码里的合法颜色同样降级为默认色。
        const color = String(mark.attrs.color ?? '');
        if (/^#[0-9a-fA-F]{6}$/.test(color)) marks.color = color;
        break;
      }
      case 'link': {
        const href = String(mark.attrs.href ?? '');
        if (/^(?:https?:|mailto:|#)/i.test(href)) marks.href = href;
        break;
      }
      default: break;
    }
  }
  return Object.keys(marks).length > 0 ? marks : undefined;
}

function textInline(text: string, marks: ExportMarks | undefined): ExportInline {
  return marks ? { type: 'text', text, marks } : { type: 'text', text };
}

function imageInline(node: MarkdownNode): ExportInline {
  const widthPx = pxOf(node.attrs.width);
  const heightPx = pxOf(node.attrs.height);
  return { type: 'image', src: String(node.attrs.src ?? ''), alt: String(node.attrs.alt ?? ''),
    ...(widthPx === undefined ? {} : { widthPx }), ...(heightPx === undefined ? {} : { heightPx }) };
}

function imageBlock(node: MarkdownNode): ExportBlock {
  const widthPx = pxOf(node.attrs.width);
  const heightPx = pxOf(node.attrs.height);
  return { type: 'imageBlock', src: String(node.attrs.src ?? ''), alt: String(node.attrs.alt ?? ''),
    ...(widthPx === undefined ? {} : { widthPx }), ...(heightPx === undefined ? {} : { heightPx }) };
}

function captureFigure(ctx: WalkContext, kind: 'math' | 'mermaid', code: string, inline: boolean,
  apply: (figure: ExportFigureResult) => void): void {
  if (ctx.renderFigures) ctx.figures.push({ kind, code, inline, apply });
}

function validFigure(figure: unknown): ExportFigureResult | null {
  if (!figure || typeof figure !== 'object') return null;
  const { svg, width, height } = figure as Partial<ExportFigureResult>;
  if (typeof svg !== 'string' || typeof width !== 'number' || typeof height !== 'number'
    || !Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0
    || width > FIGURE_MAX_DIMENSION || height > FIGURE_MAX_DIMENSION) return null;
  return { svg, width, height };
}

/** 整篇收集完成后按种类各排一批：结果按输入顺序填回，单槽失败只让该图降级。 */
async function attachFigures(ctx: WalkContext): Promise<void> {
  const render = ctx.renderFigures;
  if (!render || ctx.figures.length === 0) return;
  for (const kind of ['math', 'mermaid'] as const) {
    const slots = ctx.figures.filter(slot => slot.kind === kind);
    if (slots.length === 0) continue;
    let results: ReadonlyArray<ExportFigureResult | null> | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      // 渲染器内部已按图计时；这里只是兜底，避免自定义渲染器永挂把整篇导出卡住。
      const timeout = new Promise<null>(resolve => {
        timer = setTimeout(() => resolve(null), FIGURE_TIMEOUT_MS * slots.length + 1_000);
      });
      results = await Promise.race([render(kind, slots.map(slot => ({ code: slot.code, inline: slot.inline }))), timeout]);
    } catch {
      results = null;
    } finally {
      clearTimeout(timer);
    }
    if (!results) continue;
    slots.forEach((slot, index) => {
      const figure = validFigure(results![index]);
      if (figure) slot.apply(figure);
    });
  }
}

async function convertInlines(node: MarkdownNode, ctx: WalkContext): Promise<ExportInline[]> {
  const inlines: ExportInline[] = [];
  for (const child of childrenOf(node)) {
    const marks = marksOf(child);
    switch (child.type.name) {
      case 'text': inlines.push(textInline(textOf(child), marks)); break;
      case 'hard_break': inlines.push({ type: 'hardBreak' }); break;
      case 'image': inlines.push(imageInline(child)); break;
      case 'math_inline': {
        const latex = String(child.attrs.source ?? '');
        const inlineMath: ExportInline = { type: 'mathInline', latex };
        captureFigure(ctx, 'math', latex, true, figure => {
          Object.assign(inlineMath, { svg: figure.svg, widthPx: figure.width, heightPx: figure.height });
        });
        inlines.push(inlineMath);
        break;
      }
      case 'footnote_ref': inlines.push({ type: 'footnoteRef', label: String(child.attrs.label ?? '') }); break;
      // 原文行内 HTML 只保留可见文本，绝不把标签本身带进渲染通道。
      case 'raw_inline': inlines.push(textInline(textOf(child), undefined)); break;
      default: {
        const text = textOf(child);
        if (text) inlines.push(textInline(text, marks));
        break;
      }
    }
  }
  return inlines;
}

async function cellInlines(node: MarkdownNode, ctx: WalkContext): Promise<ExportInline[]> {
  const inlines: ExportInline[] = [];
  for (const child of childrenOf(node)) {
    if (inlines.length > 0) inlines.push({ type: 'hardBreak' });
    inlines.push(...await convertInlines(child, ctx));
  }
  return inlines;
}

async function listBlock(node: MarkdownNode, ctx: WalkContext): Promise<ExportBlock> {
  const ordered = node.type.name === 'ordered_list';
  const start = Number(node.attrs.order);
  const items: ExportListItem[] = [];
  for (const item of childrenOf(node)) {
    items.push({
      checked: item.type.name === 'task_item' ? Boolean(item.attrs.checked) : null,
      blocks: await convertBlocks(item, ctx),
    });
  }
  return { type: 'list', ordered, start: ordered && Number.isInteger(start) && start >= 0 ? start : 1, items };
}

async function tableBlock(node: MarkdownNode, ctx: WalkContext): Promise<ExportBlock> {
  const rows: ExportTableRow[] = [];
  for (const [index, row] of childrenOf(node).entries()) {
    const cells: ExportTableRow['cells'] = [];
    for (const cell of childrenOf(row)) {
      cells.push({ align: alignOf(cell.attrs.align) ?? 'left', inlines: await cellInlines(cell, ctx) });
    }
    rows.push({ header: index === 0, cells });
  }
  return { type: 'table', rows };
}

async function convertBlock(node: MarkdownNode, ctx: WalkContext, align?: Align): Promise<ExportBlock[]> {
  switch (node.type.name) {
    case 'heading': {
      const inlines = await convertInlines(node, ctx);
      return [{ type: 'heading', level: headingLevelOf(node.attrs.level), inlines,
        anchor: headingAnchor(node.textContent, ctx.anchors) }];
    }
    case 'paragraph': {
      const children = childrenOf(node);
      // 独占一段的图片按块级图片输出：导出端据此按版心缩放（行内图片仍走 inline）。
      if (children.length === 1 && children[0]!.type.name === 'image' && children[0]!.marks.length === 0) {
        return [imageBlock(children[0]!)];
      }
      return [{ type: 'paragraph', ...(align ? { align } : {}), inlines: await convertInlines(node, ctx) }];
    }
    case 'code_block':
      return [{ type: 'codeBlock', lang: String(node.attrs.lang ?? ''), code: node.textContent }];
    case 'blockquote': return [{ type: 'blockquote', blocks: await convertBlocks(node, ctx) }];
    case 'callout': {
      const title = calloutTitleOf(node.attrs as Record<string, unknown>);
      return [{ type: 'callout', kind: calloutKindOf(node.attrs.type), ...(title ? { title } : {}), blocks: await convertBlocks(node, ctx) }];
    }
    case 'bullet_list': case 'ordered_list': return [await listBlock(node, ctx)];
    case 'table': return [await tableBlock(node, ctx)];
    case 'horizontal_rule': return [{ type: 'horizontalRule' }];
    case 'math_block': {
      const latex = String(node.attrs.source ?? '');
      const block: ExportBlock = { type: 'mathBlock', latex };
      captureFigure(ctx, 'math', latex, false, figure => {
        Object.assign(block, { svg: figure.svg, widthPx: figure.width, heightPx: figure.height });
      });
      return [block];
    }
    case 'mermaid_block': {
      const code = String(node.attrs.source ?? '');
      const block: ExportBlock = { type: 'mermaidBlock', code };
      captureFigure(ctx, 'mermaid', code, false, figure => {
        Object.assign(block, { svg: figure.svg, widthPx: figure.width, heightPx: figure.height });
      });
      return [block];
    }
    case 'details': {
      const children = childrenOf(node);
      const summaryNode = children[0]?.type.name === 'details_summary' ? children[0] : undefined;
      const body = summaryNode ? children.slice(1) : children;
      return [{ type: 'details', summary: summaryNode?.textContent.trim() ?? '',
        blocks: await convertBlocksOf(body, ctx) }];
    }
    // 原文块级 HTML 降级为普通段落文本（raw 内容只在文本里，不进入任何 raw 通道）。
    case 'raw_block': {
      const text = textOf(node);
      return [{ type: 'paragraph', inlines: text ? [textInline(text, undefined)] : [] }];
    }
    case 'html_align': return convertBlocks(node, ctx, alignOf(node.attrs.align) ?? align);
    case 'footnote_def': {
      const label = String(node.attrs.label ?? '');
      if (label) {
        const blocks = await convertBlocks(node, ctx);
        const existing = ctx.footnotes[label];
        if (existing) existing.push(...blocks);
        else ctx.footnotes[label] = blocks;
      }
      return [];
    }
    // 前言与目录是渲染期元信息，不属于正文导出内容。
    case 'front_matter': case 'toc': return [];
    default: return [];
  }
}

async function convertBlocksOf(children: readonly MarkdownNode[], ctx: WalkContext, align?: Align): Promise<ExportBlock[]> {
  const blocks: ExportBlock[] = [];
  for (const child of children) blocks.push(...await convertBlock(child, ctx, align));
  return blocks;
}

function convertBlocks(node: MarkdownNode, ctx: WalkContext, align?: Align): Promise<ExportBlock[]> {
  return convertBlocksOf(childrenOf(node), ctx, align);
}

function collectPngBase64(ir: MarkdownExportIr): string[] {
  const found: string[] = [];
  const scanInlines = (inlines: readonly ExportInline[]): void => {
    for (const inline of inlines) if (inline.type === 'mathInline' && inline.pngBase64 !== undefined) found.push(inline.pngBase64);
  };
  const scanBlocks = (blocks: readonly ExportBlock[]): void => {
    for (const block of blocks) {
      switch (block.type) {
        case 'heading': case 'paragraph': scanInlines(block.inlines); break;
        case 'blockquote': case 'callout': case 'details': scanBlocks(block.blocks); break;
        case 'list': for (const item of block.items) scanBlocks(item.blocks); break;
        case 'table': for (const row of block.rows) for (const cell of row.cells) scanInlines(cell.inlines); break;
        case 'mathBlock': case 'mermaidBlock':
          if (block.pngBase64 !== undefined) found.push(block.pngBase64);
          break;
        default: break;
      }
    }
  };
  scanBlocks(ir.blocks);
  for (const blocks of Object.values(ir.footnotes)) scanBlocks(blocks);
  return found;
}

/** 导出 IR 体积护栏：调用方补齐 pngBase64 后应再次校验，再交给后端。 */
export function assertExportIrSize(ir: MarkdownExportIr): void {
  for (const png of collectPngBase64(ir)) {
    if (png.length > EXPORT_PNG_MAX_BYTES) throw new ExportIrTooLargeError(`png ${png.length} > ${EXPORT_PNG_MAX_BYTES}`);
  }
  const bytes = new TextEncoder().encode(JSON.stringify(ir)).length;
  if (bytes > EXPORT_IR_MAX_BYTES) throw new ExportIrTooLargeError(`ir ${bytes} > ${EXPORT_IR_MAX_BYTES}`);
}

/** 任意模式的 Markdown 正文 → 平台无关导出的 IR。 */
export async function buildExportIr(source: string, opts: BuildExportIrOptions): Promise<MarkdownExportIr> {
  const doc = parseMarkdown(toLf(source));
  const ctx: WalkContext = {
    renderFigures: opts.renderFigures,
    anchors: new Set(),
    footnotes: Object.create(null) as Record<string, ExportBlock[]>,
    figures: [],
  };
  const blocks = await convertBlocks(doc, ctx);
  await attachFigures(ctx);
  const ir: MarkdownExportIr = { title: opts.title, docPath: opts.docPath, blocks, footnotes: ctx.footnotes };
  assertExportIrSize(ir);
  return ir;
}

/**
 * SVG 离线光栅化为 PNG data URL（Word 导出用）：白底、2x 默认缩放，零网络。
 * currentColor 统一替换为正文墨色，避免白底上出现“浅色 / 仅深色主题可见”的图形。
 */
export async function rasterizeSvg(svg: string, widthPx: number, heightPx: number, scale = 2): Promise<string> {
  if (typeof Image === 'undefined' || typeof document === 'undefined') {
    throw new Error('EXPORT_CANVAS_UNAVAILABLE');
  }
  // 像素总量上限：超限按比例降缩放（保持纵横比），画布尺寸不再随图形尺寸无界增长
  const pixels = Math.max(1, widthPx) * Math.max(1, heightPx) * scale * scale;
  if (pixels > EXPORT_RASTER_MAX_PIXELS) scale = Math.max(scale * Math.sqrt(EXPORT_RASTER_MAX_PIXELS / pixels), 1 / 1024);
  const width = Math.max(1, Math.round(widthPx * scale));
  const height = Math.max(1, Math.round(heightPx * scale));
  const normalized = svg.replace(/currentColor/gi, '#111111');
  const url = URL.createObjectURL(new Blob([normalized], { type: 'image/svg+xml' }));
  try {
    const image = new Image();
    await new Promise<void>((resolve, reject) => {
      image.onload = () => resolve();
      image.onerror = () => reject(new Error('EXPORT_SVG_DECODE_FAILED'));
      image.src = url;
    });
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext('2d');
    if (!context) throw new Error('EXPORT_CANVAS_UNAVAILABLE');
    context.fillStyle = '#ffffff';
    context.fillRect(0, 0, width, height);
    context.drawImage(image, 0, 0, width, height);
    return canvas.toDataURL('image/png');
  } finally {
    URL.revokeObjectURL(url);
  }
}
