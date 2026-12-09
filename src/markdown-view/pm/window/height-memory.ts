// pm/window/height-memory.ts —— 块高度记忆（D02 HeightMemory）。
// 窗口外的块不在页面里（见 block-window.ts），它该占多高只能来自这里：呈现过的块记实测高度，没呈现过的按类型估算。
// 块身份 = 节点类型 + 内容指纹，不含屏幕位置——同一内容在文档里挪动后记忆照样命中（HeightMemory.key）。
// 高度依赖排版环境（字号、容器宽度）：环境一变，实测值整体作废，下次呈现时重测。
import type { Node as ProseMirrorNode } from 'prosemirror-model';

/** 记忆条数上限（HeightMemory.updatedAt 的淘汰依据；与渲染服务既有的高度记忆同一量级）。 */
export const HEIGHT_MEMORY_ENTRIES = 2048;

/**
 * 各类异步块迄今量到的「出图后高度」的页内滑动平均。没呈现过的图表块按它预留位置、按它估算高度——
 * 与出图后的真实高度同一把尺。否则占位按源码行数估、出图后却是另一个量级（mermaid-100k 实测：13 行源码的流程图
 * 占位 312px、出图后 1,300px），读者停手后图表陆续出图，其下的内容成片挪动；布局表对没进过窗口的块又乘上
 * 类型校准系数（出图高度 ÷ 估算），与进了窗口按占位实量的高度每张差出约 1px，滚动条总长随滚动路径大幅摆动。
 * 只是先验：同一内容量到过的高度仍优先（HeightMemory.measured），排版环境变化不影响它多少（图表用自己的字号排版）。
 */
const renderedKindHeights = new Map<string, number>();
export function noteRenderedKindHeight(kind: string, height: number): void {
  if (!(height > 0 && Number.isFinite(height))) return;
  const before = renderedKindHeights.get(kind);
  renderedKindHeights.set(kind, before === undefined ? height : before * 0.8 + height * 0.2);
}
export function renderedKindHeight(kind: string): number | undefined { return renderedKindHeights.get(kind); }

/** 排版环境：估算与「实测值何时作废」都看它。 */
export interface LayoutContext {
  /** 正文排版字号（px） */
  fontSizePx: number;
  /** 正文行高（字号倍数） */
  lineHeight: number;
  /** 正文栏的内容宽度（px）：阅读栏宽度减去左右内边距 */
  contentWidthPx: number;
}

export const DEFAULT_LAYOUT: Readonly<LayoutContext> = Object.freeze({ fontSizePx: 15, lineHeight: 1.7, contentWidthPx: 704 });

/** 正文默认字体族下的字符宽度估算（em）。中日韩全角与表意文字按 1em，其余（拉丁、数字、符号）按 0.55em。 */
const WIDE_CHAR = /[\u1100-\u115f\u2e80-\u9fff\uac00-\ud7af\f900-\ufaff\ufe30-\ufe4f\uff00-\uff60]/u;
const NARROW_EM = 0.55, EMOJI_EM = 1.25;

/** 一段文本的排版宽度（em）。代理对（emoji 等）按一个字符计。 */
export function textWidthEm(text: string): number {
  let width = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) { width += EMOJI_EM; i++; }
    else if (code >= 0x20 && code <= 0x7e) width += NARROW_EM;
    else if (WIDE_CHAR.test(text[i]!)) width += 1;
    else if (code === 9) width += 2.2;
    else width += 0.6;
  }
  return width;
}

const keys = new WeakMap<ProseMirrorNode, string>();
function hash(text: string, seed: number): string {
  let value = seed >>> 0;
  for (let i = 0; i < text.length; i++) { value ^= text.charCodeAt(i); value = Math.imul(value, 16777619) >>> 0; }
  return value.toString(16).padStart(8, '0');
}

/**
 * 目录块的高度取决于全文标题，自身没有内容：同一份空内容放在不同文档里高度不同，内容指纹对它没有区分度。
 * 它的键固定成一个不进缓存的哨兵——实测高度只留在窗口自己的布局表里，不跨文档复用。
 */
const VOLATILE_KEY = 'toc';
export function isVolatileBlockKey(key: string): boolean { return key === VOLATILE_KEY; }

/** 目录最多列出的标题数（与目录 NodeView 同一个上限）：目录的占位高度按它封顶。 */
export const TOC_ENTRY_CAP = 500;

/**
 * 目录块的估算高度（px）：每个标题一行，加上下的内边距；目录自身限高（样式里是视口的一半）并可滚动，
 * 标题很多的文档里它不会长过这个上限。
 */
export function tocHeightEstimate(entryCount: number, context: LayoutContext, viewportHeight: number): number {
  const rows = Math.min(Math.max(entryCount, 1), TOC_ENTRY_CAP);
  const full = rows * context.fontSizePx * context.lineHeight + 18;
  const cap = viewportHeight > 0 ? viewportHeight * 0.5 : full;
  return Math.max(context.fontSizePx * context.lineHeight, Math.min(full, cap));
}

/**
 * 块身份（HeightMemory.key）：节点类型 + 内容指纹。
 * 指纹取文本内容、属性与子节点类型序列——三者相同的块排版结果相同，高度记忆可以互相复用；
 * 屏幕位置不参与。PM 节点不可变，指纹按节点对象缓存，只在对称性允许时各算一次。
 */
export function blockKey(node: ProseMirrorNode): string {
  if (node.type.name === VOLATILE_KEY) return VOLATILE_KEY;
  let key = keys.get(node);
  if (!key) {
    const shape = node.type.name + JSON.stringify(node.attrs) + ':' + childShape(node);
    key = `${node.type.name}:${hash(node.textContent, 0x811c9dc5)}${hash(shape, 0x9e3779b9)}`;
    keys.set(node, key);
  }
  return key;
}

function childShape(node: ProseMirrorNode): string {
  let shape = '';
  node.forEach(child => { shape += child.type.name + (child.marks.length ? child.marks.map(mark => mark.type.name).join('.') : '') + ','; });
  return shape;
}

/**
 * 高度记忆（HeightMemory）：实测优先（measured），其次按类型估算（estimated），LRU 淘汰（updatedAt）。
 * 记的是块的边框盒高度（px），不含外边距——外边距随相邻块折叠，由窗口的布局表按类型规则补。
 */
export class HeightMemory {
  private readonly measured = new Map<string, number>();

  constructor(private readonly limit = HEIGHT_MEMORY_ENTRIES) {
    if (!(limit >= 1)) throw new Error('HeightMemory limit must be positive');
  }

  get size(): number { return this.measured.size; }

  /** 呈现过的块的上次实测高度（px）；没量过（或不进缓存的块）返回 undefined。读取会刷新新旧次序。 */
  get(key: string): number | undefined {
    if (isVolatileBlockKey(key)) return undefined;
    const height = this.measured.get(key);
    if (height === undefined) return undefined;
    this.measured.delete(key);
    this.measured.set(key, height);
    return height;
  }

  has(key: string): boolean { return !isVolatileBlockKey(key) && this.measured.has(key); }

  /** 记下一次实测（HeightMemory.measured / updatedAt）。非有限或非正的读数不记——那是没排版的元素，不是高度。 */
  remember(key: string, height: number): void {
    if (isVolatileBlockKey(key) || !(Number.isFinite(height) && height >= 0)) return;
    this.measured.delete(key);
    this.measured.set(key, height);
    while (this.measured.size > this.limit) this.measured.delete(this.measured.keys().next().value!);
  }

  /** 排版环境变了（字号、容器宽度）：旧读数全部作废。 */
  invalidate(): void { this.measured.clear(); }

  /** 块的高度：实测优先，没有就按类型估算（HeightMemory.measured / estimated）。 */
  height(node: ProseMirrorNode, context: LayoutContext = DEFAULT_LAYOUT): number {
    return this.get(blockKey(node)) ?? estimateBlockHeight(node, context);
  }
}

/** 各块类型的外边距（em），与 pm/styles.css 的阶梯一致。只用于没量过的相邻块之间、以及占位两端的间隙。 */
const MARGINS_EM: Record<string, readonly [number, number]> = {
  paragraph: [0.6, 0.6],
  heading: [1.4, 0.6],
  blockquote: [0.8, 0.8],
  callout: [0.93, 0.93],
  bullet_list: [0.5, 0.5],
  ordered_list: [0.5, 0.5],
  list_item: [0.2, 0.2],
  task_item: [0.2, 0.2],
  code_block: [0.93, 0.93],
  math_block: [0.35, 0.35],
  mermaid_block: [0.35, 0.35],
  table: [0.93, 0.93],
  horizontal_rule: [1.6, 1.6],
  front_matter: [0, 1.2],
  footnote_def: [0.6, 0.6],
  details: [0.6, 0.6],
  html_align: [0.6, 0.6],
  raw_block: [0.6, 0.6],
  toc: [0, 0.6],
};

/** 块类型的外边距（em）；表里没有的类型按段落计。 */
export function blockMarginsEm(typeName: string): readonly [number, number] {
  return MARGINS_EM[typeName] ?? MARGINS_EM.paragraph!;
}

/** 相邻块的外边距折叠（pm/styles.css 的块都是普通流里的相邻块）：取下外边距与上外边距的较大者。 */
export function collapsedGapPx(marginBottomPx: number, marginTopPx: number): number {
  return Math.max(marginBottomPx, marginTopPx);
}

/**
 * 代码块高度与 pm/styles.css 的共享令牌同一把尺：行高 = round(正文号 × 13/15 × 1.6) 的整像素值
 * （--md-code-lh，默认 15px 正文即 21px）、上下内边距 --md-code-py × 2、独立底栏 --md-code-footer-h。
 * 空块由静态区 min-height 兜出一行，因此与单行块同高；末尾换行按 2 行计
 * （编辑态本就有末行，静态态由零宽伪元素补出）。
 */
const CODE_BLOCK_PADDING_PX = 28, CODE_FOOTER_HEIGHT_PX = 24;
const HEADING_SCALE: Record<number, number> = { 1: 2, 2: 1.55, 3: 1.3, 4: 1.12, 5: 1, 6: 0.95 };
const lineCount = (text: string): number => (text ? text.split('\n').length : 1);

/** 图片的呈现高度（px）。只有带宽高属性时才估得出：按宽高比缩到栏宽以内；否则交给实测（这里按一行文字计）。 */
function imageHeight(node: ProseMirrorNode, context: LayoutContext): number {
  const width = Number(node.attrs.width), height = Number(node.attrs.height);
  if (!(width > 0 && height > 0)) return context.fontSizePx * context.lineHeight;
  return Math.min(width, context.contentWidthPx) * (height / width);
}

/** 文本块（段落、标题、摘要）的行数：按字符宽度累加，越过栏宽即换行；硬换行另起一行。 */
function textblockLines(node: ProseMirrorNode, context: LayoutContext, fontSizePx: number): number {
  const limitEm = context.contentWidthPx / fontSizePx;
  let lines = 1, widthEm = 0;
  node.forEach(child => {
    if (child.isText) widthEm += textWidthEm(child.text ?? '');
    else if (child.type.name === 'hard_break') { lines++; widthEm = 0; return; }
    else if (child.type.name === 'image') widthEm += 1;
    else if (child.type.name === 'math_inline') widthEm += 1 + 0.12 * String(child.attrs.source ?? '').length;
    else if (child.type.name === 'raw_inline') widthEm += textWidthEm(child.textContent);
    else if (child.type.name === 'footnote_ref') widthEm += 0.8;
    else widthEm += 0.5;
    if (widthEm > limitEm) { lines += Math.floor(widthEm / limitEm); widthEm %= limitEm; }
  });
  return lines;
}

/** 容器块（引用、列表项、脚注定义等）的高度：各子块高度之和，加相邻子块之间的折叠间隙（按 0.6em 计）。 */
function containerHeight(node: ProseMirrorNode, context: LayoutContext): number {
  let height = 0;
  node.forEach(child => { height += estimateBlockHeight(child, context); });
  return height + Math.max(0, node.childCount - 1) * 0.6 * context.fontSizePx;
}

/**
 * 按类型估算块的边框盒高度（px）（HeightMemory.estimated）：
 * 表格按行列、代码按行数、公式按源码行数、图片按宽高比，文本按栏宽折行。估算只用于没呈现过的块——
 * 影响的是滚动条比例与落点预估，落点由窗口在呈现后按实测校正。
 */
/**
 * 估算结果按节点缓存：ProseMirror 节点不可变，同一排版环境下估一次就够。换窗补量、分批重估会反复问同一个没量过的块
 * （逐块估算要递归遍历子节点、按字符宽度折行，几十微秒一块；万块级文档一轮就是上百毫秒）。
 */
const estimateCache = new WeakMap<ProseMirrorNode, Map<string, number>>();

export function estimateBlockHeight(node: ProseMirrorNode, context: LayoutContext = DEFAULT_LAYOUT): number {
  // 图表的估算跟着「同类图表量到的出图高度」变，不进缓存
  if (node.type.name === 'mermaid_block') {
    return renderedKindHeight('mermaid') ?? Math.max(1, lineCount(String(node.attrs.source ?? ''))) * context.fontSizePx * 1.6;
  }
  const layoutKey = `${context.fontSizePx}|${context.lineHeight}|${context.contentWidthPx}`;
  let byLayout = estimateCache.get(node);
  if (!byLayout) { byLayout = new Map(); estimateCache.set(node, byLayout); }
  let height = byLayout.get(layoutKey);
  if (height === undefined) { height = computeBlockHeight(node, context); byLayout.set(layoutKey, height); }
  return height;
}

function computeBlockHeight(node: ProseMirrorNode, context: LayoutContext): number {
  const fs = context.fontSizePx;
  switch (node.type.name) {
    case 'paragraph': {
      let height = textblockLines(node, context, fs) * fs * context.lineHeight;
      node.forEach(child => {
        if (child.type.name === 'image' && node.childCount === 1) height = Math.max(height, imageHeight(child, context));
      });
      return height;
    }
    case 'heading': {
      const scale = HEADING_SCALE[Number(node.attrs.level)] ?? 1;
      return textblockLines(node, context, fs * scale) * fs * scale * 1.3;
    }
    case 'blockquote': return containerHeight(node, context) + 4;
    case 'callout': return containerHeight(node, context) + 20;
    case 'bullet_list':
    case 'ordered_list': {
      let height = 0;
      node.forEach(item => { height += item.childCount * 0.4 * fs + containerHeight(item, context); });
      return height;
    }
    case 'details_summary': return fs * context.lineHeight;
    case 'list_item':
    case 'task_item':
    case 'footnote_def':
    case 'html_align':
    case 'raw_block':
      return containerHeight(node, context);
    case 'code_block':
      return lineCount(node.textContent) * Math.round(fs * 13 / 15 * 1.6) + CODE_BLOCK_PADDING_PX + CODE_FOOTER_HEIGHT_PX;
    case 'math_block': return Math.max(1, lineCount(String(node.attrs.source ?? ''))) * fs * 1.6;
    case 'horizontal_rule': return 1;
    case 'front_matter': return lineCount(String(node.attrs.raw ?? '')) * 12 * 1.5 + 18;
    case 'toc': return 0;
    case 'table': {
      let height = 0;
      node.forEach(row => {
        let lines = 1;
        row.forEach(cell => {
          const cellLines = estimateBlockHeight(cell, context) / (fs * context.lineHeight);
          lines = Math.max(lines, Math.ceil(cellLines));
        });
        height += lines * fs * context.lineHeight + 14;
      });
      return height;
    }
    case 'table_row': {
      let lines = 1;
      node.forEach(cell => {
        const cellLines = estimateBlockHeight(cell, context) / (fs * context.lineHeight);
        lines = Math.max(lines, Math.ceil(cellLines));
      });
      return lines * fs * context.lineHeight + 14;
    }
    case 'table_cell':
    case 'table_header': return containerHeight(node, context);
    default:
      return node.isTextblock ? textblockLines(node, context, fs) * fs * context.lineHeight : fs * context.lineHeight;
  }
}
