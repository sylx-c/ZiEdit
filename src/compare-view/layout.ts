// compare-view/layout —— 对比视图的布局判决纯函数
// 与 DOM 无关、可单测：折叠口径、上下文铺开、差异统计、差异块序号表。
// view.ts 只负责把它们落到 DOM，判决不写第二份。
import type { CmpBlock, CmpDetailLine } from '../common/ipc';

/** 相等段折叠阈值：>CTX_MAX 行折叠为「⋯ N 行相同」，≤CTX_MAX 行且被差异夹住则铺开作上下文 */
export const CTX_MAX = 2;

export const ROW_H = 20;
export const SKIP_H = 24;

/** 字号基准：settings.fontSize 出厂 12（行距派生的锚点） */
export const CMP_BASE_FS = 12;

/** 行高随字号派生（对比行距派生；基准 ROW_H@fs12，取整防行高漂移） */
export function cmpRowHeight(fs: number): number {
  return Math.round((ROW_H * fs) / CMP_BASE_FS);
}

/** 折叠行（「⋯ N 行相同」）高度随字号派生（基准 SKIP_H@fs12） */
export function cmpSkipHeight(fs: number): number {
  return Math.round((SKIP_H * fs) / CMP_BASE_FS);
}

/** 滚动区正文字号：styles.css .cmp-scroller 基准 12.5px@fs12（+0.5 偏移，出厂观感不变；styles.css 不动，行内覆盖） */
export function cmpFontPx(fs: number): number {
  return fs + 0.5;
}

/** 视图块 = 原块，或「短等值段铺开成上下文行」的派生标记 */
export type ViewKind = CmpBlock['kind'] | 'context';
export interface ViewBlock extends Omit<CmpBlock, 'kind'> {
  kind: ViewKind;
}
/** 统计与行数只读块的行区间，不关心视图派生类别 */
export type BlockLike = Omit<CmpBlock, 'kind'> & { kind: ViewKind };

/** 块占的显示行数（变更块取两侧较大者，缺失侧补空行） */
export function blockRows(b: BlockLike): number {
  const a = b.aEnd - b.aStart + 1;
  const bRows = b.bEnd - b.bStart + 1;
  return b.kind === 'equal' || b.kind === 'context' ? a : Math.max(a, bRows);
}

/** 短等值段铺开判决：≤CTX_MAX 行 **且** 两侧都被差异夹住（首/尾段照常折叠）。
 *  不能把任何相等段一律折叠成一行「N 行相同」，否则两处差异之间夹的 1–2 行也折，折叠行刷屏。 */
export function toViewBlocks(blocks: CmpBlock[]): ViewBlock[] {
  return blocks.map((b, i) =>
    b.kind === 'equal' &&
    blockRows(b) <= CTX_MAX &&
    i > 0 &&
    i < blocks.length - 1
      ? { ...b, kind: 'context' as const }
      : { ...b }
  );
}

export const isEqualish = (k: ViewKind): boolean => k === 'equal' || k === 'context';

/** 折叠判决：仅「仅差异」态、等值块（非上下文）、未被展开、行数 > CTX_MAX 时折叠 */
export function folded(kind: ViewKind, rows: number, onlyDiff: boolean, expanded: boolean): boolean {
  return kind === 'equal' && onlyDiff && !expanded && rows > CTX_MAX;
}

export interface DisplayBlock {
  blk: ViewBlock;
  idx: number;
  top: number;
  /** SKIP_H（折叠）或 rows×ROW_H；折行时为各行高度之和 */
  height: number;
  /** 折叠成一行时为 1，否则为实际行数 */
  rows: number;
  /** 折行或统一视图时才有：每行相对块顶的偏移 */
  rowTops?: number[];
  rowHs?: number[];
  lineCounts?: number[];
}

export interface LayoutOptions {
  mode: 'side' | 'unified';
  wrap: boolean;
  paneEm: number;
  widths: (idx: number) => { aw?: number[]; bw?: number[] } | null;
  equalWidths?: (idx: number) => number[] | null;
  overrides?: (idx: number, row: number) => number | null;
  expandAll?: boolean;
}

export interface UnifiedRow { side: 'a' | 'b'; no: number; pair: number }

const NARROW = 60;
const WIDE = 100;

/** 关闭折行时，画布至少要容纳最宽一行，单位与行宽计量一致。 */
export function maxContentUnits(blocks: Array<{ aw?: number[]; bw?: number[] }>): number {
  let max = 0;
  for (const block of blocks) {
    // 单次扫描同时取两侧最大值：几十万行的宽度记录不做复制拼接（避免逐块复制 aw/bw 的额外开销）
    if (block.aw) for (const units of block.aw) if (units > max) max = units;
    if (block.bw) for (const units of block.bw) if (units > max) max = units;
  }
  return max;
}

export function wrappedLines(widthUnits: number, paneEm: number): number {
  if (paneEm <= 0) return 1;
  const capacity = paneEm * 100;
  return Math.max(1, Math.ceil(widthUnits / capacity));
}

export function advanceUnits(text: string): number {
  let units = 0;
  let col = 0;
  for (const ch of text) {
    if (ch === '\t') {
      const next = Math.ceil((col + 1) / 8) * 8;
      units += (next - col) * NARROW;
      col = next;
      continue;
    }
    const wide = isWide(ch);
    units += wide ? WIDE : ch >= '\u200b' && ch <= '\u200d' || ch === '\ufeff' ? 0 : NARROW;
    if (wide || ch > ' ') col += wide ? 2 : 1;
  }
  return units;
}

function isWide(ch: string): boolean {
  const c = ch.codePointAt(0) ?? 0;
  return (c >= 0x1100 && c <= 0x115f) || (c >= 0x2e80 && c <= 0xa4cf) || (c >= 0xac00 && c <= 0xd7a3)
    || (c >= 0xf900 && c <= 0xfaff) || (c >= 0xfe10 && c <= 0xfe19) || (c >= 0xfe30 && c <= 0xfe6f)
    || (c >= 0xff00 && c <= 0xff60) || (c >= 0xffe0 && c <= 0xffe6) || (c >= 0x1f300 && c <= 0x1f64f)
    || (c >= 0x20000 && c <= 0x3fffd);
}

/** 统一视图的行数：删除块只有 A 行、插入块只有 B 行；其余块 A、B 两侧的行各占一行 */
export function unifiedRowCount(blk: Pick<ViewBlock, 'kind' | 'aStart' | 'aEnd' | 'bStart' | 'bEnd'>): number {
  const aCount = blk.aEnd >= blk.aStart && blk.aStart > 0 ? blk.aEnd - blk.aStart + 1 : 0;
  const bCount = blk.bEnd >= blk.bStart && blk.bStart > 0 ? blk.bEnd - blk.bStart + 1 : 0;
  if (blk.kind === 'delete') return aCount;
  if (blk.kind === 'insert') return bCount;
  return aCount + bCount;
}

/** 统一视图第 index 行（越界为 null）。替换等块：前 min(A, B) 对各出 A、B 两行，其后长出一侧每对一行。
 *  按下标直接算，不为几十万行的大块物化整份行表。 */
export function unifiedRowAt(blk: ViewBlock, index: number): UnifiedRow | null {
  const aCount = blk.aEnd >= blk.aStart && blk.aStart > 0 ? blk.aEnd - blk.aStart + 1 : 0;
  const bCount = blk.bEnd >= blk.bStart && blk.bStart > 0 ? blk.bEnd - blk.bStart + 1 : 0;
  if (blk.kind === 'delete') return index < aCount ? { side: 'a', no: blk.aStart + index, pair: index } : null;
  if (blk.kind === 'insert') return index < bCount ? { side: 'b', no: blk.bStart + index, pair: index } : null;
  const paired = Math.min(aCount, bCount);
  if (index < paired * 2) {
    const pair = index >> 1;
    return index % 2 === 0 ? { side: 'a', no: blk.aStart + pair, pair } : { side: 'b', no: blk.bStart + pair, pair };
  }
  const pair = paired + (index - paired * 2);
  if (pair >= Math.max(aCount, bCount)) return null;
  return aCount < bCount ? { side: 'b', no: blk.bStart + pair, pair } : { side: 'a', no: blk.aStart + pair, pair };
}

export function unifiedRows(blk: ViewBlock): UnifiedRow[] {
  const rows: UnifiedRow[] = [];
  for (let index = 0, count = unifiedRowCount(blk); index < count; index++) {
    const row = unifiedRowAt(blk, index);
    if (row) rows.push(row);
  }
  return rows;
}

/** 大块按页渲染：一页的显示行数。块不超过一页时整块渲染，超过时只渲染视口所在的整页 */
export const ROW_PAGE = 200;

/** 大块里要渲染的行区间 [首行, 行数)：先取与视口相交的显示行，再取整到页边界（整页渲染、整页取数）。
 *  等高行按行高直接算；变高行（折行、统一视图）的行顶是前缀和，二分找。 */
export function pageWindow(d: DisplayBlock, scrollTop: number, viewportHeight: number, rowH: number): [number, number] {
  const top = scrollTop - d.top;
  const bottom = scrollTop + viewportHeight - d.top;
  let first: number;
  let end: number;
  if (d.rowTops) {
    let lo = 0;
    let hi = d.rows;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (d.rowTops[mid]! + (d.rowHs?.[mid] ?? rowH) > top) hi = mid;
      else lo = mid + 1;
    }
    first = hi;
    lo = first;
    hi = d.rows;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (d.rowTops[mid]! >= bottom) hi = mid;
      else lo = mid + 1;
    }
    end = hi;
  } else {
    first = Math.max(0, Math.floor(top / rowH));
    end = Math.min(d.rows, Math.ceil(bottom / rowH));
  }
  // 视口落在块的下边界时所有行都在上方：仍渲染最后一页，不给空页
  const pageFirst = Math.floor(Math.min(first, d.rows - 1) / ROW_PAGE) * ROW_PAGE;
  const pageLast = Math.max(pageFirst + ROW_PAGE, Math.ceil(Math.max(end, pageFirst + 1) / ROW_PAGE) * ROW_PAGE);
  return [pageFirst, Math.min(d.rows, pageLast) - pageFirst];
}

/** 前缀和布局：块绝对定位（top/height），滚动总高 = 末块 bottom。
 *  rowH/skipH 随字号派生，缺省 = 出厂基准（ROW_H/SKIP_H），旧调用点签名不变。 */
export function layoutBlocks(
  blocks: ViewBlock[],
  onlyDiff: boolean,
  expanded: Set<number>,
  rowH: number = ROW_H,
  skipH: number = SKIP_H,
  opt?: LayoutOptions,
): DisplayBlock[] {
  const display: DisplayBlock[] = [];
  let top = 0;
  const variable = !!opt && (opt.wrap || opt.mode === 'unified' || !!opt.expandAll || !!opt.overrides);
  blocks.forEach((blk, idx) => {
    const rows = blockRows(blk);
    const fold = folded(blk.kind, rows, onlyDiff && !opt?.expandAll, expanded.has(idx));
    if (!variable || fold || !opt) {
      const height = fold ? skipH : rows * rowH;
      display.push({ blk, idx, top, height, rows: fold ? 1 : rows });
      top += height;
      return;
    }
    const widths = opt.widths(idx);
    const rowHs: number[] = [];
    const lineCounts: number[] = [];
    if (opt.mode === 'unified' && !isEqualish(blk.kind)) {
      for (let index = 0, count = unifiedRowCount(blk); index < count; index++) {
        const row = unifiedRowAt(blk, index);
        if (!row) break;
        const units = row.side === 'a' ? widths?.aw?.[row.pair] : widths?.bw?.[row.pair];
        const lines = opt.wrap && units != null ? wrappedLines(units, opt.paneEm) : 1;
        const measured = opt.overrides?.(idx, rowHs.length) ?? null;
        rowHs.push(measured ?? lines * rowH);
        lineCounts.push(lines);
      }
    } else {
      for (let row = 0; row < rows; row++) {
        const aw = widths?.aw?.[row] ?? opt.equalWidths?.(idx)?.[row];
        const bw = widths?.bw?.[row];
        const units = Math.max(aw ?? 0, bw ?? 0);
        const lines = opt.wrap && (aw != null || bw != null) ? wrappedLines(units, opt.paneEm) : 1;
        const measured = opt.overrides?.(idx, row) ?? null;
        rowHs.push(measured ?? lines * rowH);
        lineCounts.push(lines);
      }
    }
    const rowTops: number[] = [];
    let offset = 0;
    for (const h of rowHs) {
      rowTops.push(offset);
      offset += h;
    }
    const height = offset || rows * rowH;
    display.push({ blk, idx, top, height, rows: rowHs.length || rows, rowTops, rowHs, lineCounts });
    top += height;
  });
  return display;
}

export interface DiffStat {
  /** 替换（~）：受影响行取两侧较大者 */
  chg: number;
  /** 新增（+，仅 B 侧） */
  add: number;
  /** 删除（−，仅 A 侧） */
  del: number;
  /** 受影响总行数 = chg+add+del（同一差异块不双重计数） */
  affected: number;
}

export function diffStat(blocks: BlockLike[]): DiffStat {
  let chg = 0;
  let add = 0;
  let del = 0;
  for (const b of blocks) {
    if (b.kind === 'replace') chg += Math.max(b.aEnd - b.aStart + 1, b.bEnd - b.bStart + 1);
    else if (b.kind === 'insert') add += b.bEnd - b.bStart + 1;
    else if (b.kind === 'delete') del += b.aEnd - b.aStart + 1;
  }
  return { chg, add, del, affected: chg + add + del };
}

/** 差异块下标表（按文档顺序，索引为视图块下标）——导航 1-based 序号 ↦ 块下标 */
export function diffIdxList(blocks: ViewBlock[]): number[] {
  const out: number[] = [];
  blocks.forEach((b, i) => {
    if (!isEqualish(b.kind)) out.push(i);
  });
  return out;
}

/** 环绕步进：cur 为 1-based 当前序号（0=未定位），dir=±1 */
export function stepIndex(cur: number, total: number, dir: 1 | -1): number {
  if (total <= 0) return 0;
  const base = cur || (dir > 0 ? 0 : 1);
  return (((base - 1 + dir) % total) + total) % total + 1;
}

/** 差异计数行文案数据（三层头 ①：「N 处差异 · M 行受影响」）。
 *  口径与导航表同源（isEqualish）：铺开的上下文块不是差异处——不能只排 equal，
 *  视图传入的 ViewBlock[] 里 context 会被计成差异（头显 7 / 导航显 1/4 自相矛盾）。 */
export function diffCounts(blocks: BlockLike[]): { diffs: number; affected: number } {
  return {
    diffs: blocks.filter(b => !isEqualish(b.kind)).length,
    affected: diffStat(blocks).affected,
  };
}

/** 行级类别 → 行/单元类名（编码=蓝、EOL 归「行尾空白」=绿，与 .cmp-row.cat-* / .cmp-tx.cat-* 同词汇） */
export function lineCatClass(cat: 'encoding' | 'eol' | null): string | null {
  return cat === 'encoding' ? 'cat-encoding' : cat === 'eol' ? 'cat-whitespace' : null;
}

/** 行级类别 → 过滤类别键（hiddenCats 口径；EOL 与行尾空白同类） */
export function lineCatKey(cat: 'encoding' | 'eol' | null): string | null {
  return cat === 'encoding' ? 'encoding' : cat === 'eol' ? 'whitespace' : null;
}

/** 行渲染分段（cat=null 渲染为纯文本；等值段与已过滤类别都走 null）。
 *  **空 spans 必须回退整行文本**：Rust 只对**配对行**跑 classify_line_pair（spans 覆盖全行），
 *  删除块 A 侧、插入块 B 侧、不等长替换的多出行都无 spans——不能只遍历 spans，
 *  这些行整行空白（删除/插入块看不到内容）。 */
export function lineParts(line: CmpDetailLine, side: 'a' | 'b'): { text: string; cat: string | null }[] {
  if (line.spans.length === 0) return [{ text: line.text, cat: null }];
  return line.spans.map(sp => ({
    text: side === 'a' ? sp.textA : sp.textB,
    cat: sp.eq ? null : sp.cat,
  }));
}

/** 布局总高（滚动区内容高度） */
export function totalHeight(display: DisplayBlock[]): number {
  const last = display[display.length - 1];
  return last ? last.top + last.height : 0;
}

/** 差异导航键位（单一来源：导航按钮提示与 ActionRegistry.shortcut 同引） */
export const NAV_SHORTCUTS = { prev: 'Alt+ArrowLeft', next: 'Alt+ArrowRight' } as const;

/** 和弦串 → 提示文本（'Alt+ArrowLeft' → 'Alt+←'） */
export function chordLabel(chord: string): string {
  return chord.replace('ArrowLeft', '←').replace('ArrowRight', '→');
}
