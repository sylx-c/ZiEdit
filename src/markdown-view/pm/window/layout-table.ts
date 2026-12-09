// pm/window/layout-table.ts —— 块布局表：一组同级子块的高度、间隙与前缀和，支撑「滚动位置 ↔ 块序号」的换算。
// 窗口外（页面呈现）的块不在页面里，滚动条靠这张表撑住：
// 呈现过的块记实测高度，没呈现过的用高度记忆的估算；相邻块之间是折叠后的外边距间隙。
// 纯数据结构，不依赖 DOM；窗口控制器（block-window.ts）负责把实测值写回来。

/** 前缀和用 Fenwick 树：单点更新与区间求和都是 O(log n)，两万块在每次换窗时只碰其中几十个。 */
export class SlotTable {
  private readonly values: Float64Array;
  private readonly heights: Float64Array;
  private readonly gaps: Float64Array;
  /** 各块随后的间隙是否量过（相邻两块都在页面里时量到的真实间隙）。量过的间隙不再被估算值覆盖：
   *  合并占位的高度是各槽之和，一个被估算值顶掉的间隙就会让窗口里的内容与整篇呈现差出亚像素。 */
  private readonly measured: Uint8Array;
  /** 各块的高度是否量过。量过的高度只被下一次实测或「块变了」改写，不被校准后的估算顶掉：
   *  高度记忆是按内容指纹的 LRU（2 条），万块的文档里早量过的块会被挤出去——拿「记忆里有没有」当「量没量过」，
   *  重估时就把量准的高度又换回估算（真机 dense-500k：滚动条总长差出几千像素）。 */
  private readonly heightsMeasured: Uint8Array;
  private readonly tree: Float64Array;

  constructor(readonly count: number) {
    if (!(count >= 0)) throw new Error('SlotTable count must not be negative');
    this.values = new Float64Array(count);
    this.heights = new Float64Array(count);
    this.gaps = new Float64Array(count);
    this.measured = new Uint8Array(count);
    this.heightsMeasured = new Uint8Array(count);
    this.tree = new Float64Array(count + 1);
  }

  /**
   * 块数变了（回车分段、退格合并、粘贴、删块）时按旧表建新表：前 prefix 块与后 suffix 块是没动过的同一批块
   * （PM 节点不可变，按身份相等），它们的高度、间隙与「量过」标志原样继承；中间 [prefix, nextCount − suffix) 是新出现的块，
   * 留给调用方按估算写入。每次回车都整表重建会把全部实测值作废、随后逐块重估——万块文档敲一个回车就是一次全篇扫描。
   */
  static spliceCopy(prev: SlotTable, prefix: number, suffix: number, nextCount: number): SlotTable {
    const table = new SlotTable(nextCount);
    const head = Math.max(0, Math.min(prefix, prev.count, nextCount));
    const tail = Math.max(0, Math.min(suffix, prev.count - head, nextCount - head));
    for (let index = 0; index < head; index++) table.inherit(index, prev, index);
    for (let offset = 1; offset <= tail; offset++) table.inherit(nextCount - offset, prev, prev.count - offset);
    return table;
  }

  /** 把 from 表第 fromIndex 槽原样搬到本表第 index 槽（高度、间隙与两个「量过」标志一起搬）。本表此刻该槽为 0，按增量进前缀和树。末块的间隙恒为 0。 */
  private inherit(index: number, from: SlotTable, fromIndex: number): void {
    const height = from.heights[fromIndex]!, gap = index === this.count - 1 ? 0 : from.gaps[fromIndex]!;
    this.heights[index] = height;
    this.gaps[index] = gap;
    this.measured[index] = from.measured[fromIndex]!;
    this.heightsMeasured[index] = from.heightsMeasured[fromIndex]!;
    this.values[index] = height + gap;
    for (let at = index + 1; at <= this.count; at += at & -at) this.tree[at]! += height + gap;
  }

  /** 第 index 块占的高度槽 = 边框盒高度 + 其后的间隙（px）。末块的间隙恒为 0。 */
  slot(index: number): number { return this.values[index]!; }
  height(index: number): number { return this.heights[index]!; }
  gap(index: number): number { return this.gaps[index]!; }
  /** 第 index 块随后的间隙是否量过。 */
  gapMeasured(index: number): boolean { return this.measured[index] === 1; }
  /** 第 index 块的高度是否量过（见 heightsMeasured）。 */
  heightMeasured(index: number): boolean { return this.heightsMeasured[index] === 1; }
  markHeightMeasured(index: number): void { if (index >= 0 && index < this.count) this.heightsMeasured[index] = 1; }
  unmarkHeightMeasured(index: number): void { if (index >= 0 && index < this.count) this.heightsMeasured[index] = 0; }

  /**
   * 写入一块的实测或估算：边框盒高度与随后的间隙（px）。
   * 间隙只有在 measured 为真、或此前从没量过时才写入——量过的间隙是准的，估算值顶不掉它。
   */
  set(index: number, height: number, gap: number, measured = false): void {
    if (!(index >= 0 && index < this.count)) throw new RangeError(`SlotTable index ${index} out of 0..${this.count - 1}`);
    const safeHeight = Number.isFinite(height) && height >= 0 ? height : 0;
    const validGap = Number.isFinite(gap) && gap >= 0;
    let safeGap = this.gaps[index]!;
    if (index === this.count - 1) safeGap = 0;
    else if (measured) {
      // 实测读数：合法才写入并标记量过；坏读数不动已有的间隙
      if (validGap) { safeGap = gap; this.measured[index] = 1; }
    } else if (!this.measured[index]) safeGap = validGap ? gap : 0; // 估算：只在从没量过时写入；坏读数归零
    const slot = safeHeight + safeGap, delta = slot - this.values[index]!;
    this.values[index] = slot; this.heights[index] = safeHeight; this.gaps[index] = safeGap;
    // Fenwick 单点更新
    for (let at = index + 1; at <= this.count; at += at & -at) this.tree[at]! += delta;
  }

  /** 第 index 块变了（文档改动、排版环境变化）：它的间隙要重新量。 */
  forgetGap(index: number): void {
    if (index >= 0 && index < this.count) this.measured[index] = 0;
  }

  /** 第 index 块顶边的位置：前 index 块的高度槽之和（px，相对第 0 块顶边）。 */
  prefix(index: number): number {
    const limit = Math.max(0, Math.min(this.count, Math.trunc(index)));
    let sum = 0;
    for (let at = limit; at > 0; at -= at & -at) sum += this.tree[at]!;
    return sum;
  }

  /** 全部块的总高度（px）。 */
  total(): number { return this.prefix(this.count); }

  /** 位置 offset（px，相对第 0 块顶边）落在哪一块：最后一个「顶边不晚于 offset」的块；越过末块时为 count - 1。空表返回 0。 */
  indexAt(offset: number): number {
    if (this.count === 0) return 0;
    if (!(offset > 0)) return 0;
    // Fenwick 上的二分：找到最大的 at 使 tree 前缀和 <= offset
    let at = 0, sum = 0;
    const size = 1 << Math.ceil(Math.log2(this.count + 1));
    for (let step = size; step > 0; step >>= 1) {
      const next = at + step;
      if (next <= this.count && sum + this.tree[next]! <= offset) { at = next; sum += this.tree[next]!; }
    }
    return at >= this.count ? this.count - 1 : at;
  }
}

/** 视口查询：滚动位置与可见高度都取自滚动容器；origin 是第 0 块顶边相对滚动内容顶边的偏移（阅读栏上内边距）。 */
export interface WindowQuery {
  origin: number;
  scrollTop: number;
  viewportHeight: number;
  overscanPx: number;
}

/**
 * 需要呈现的块区间 [first, last)：覆盖视口及其上下各 overscanPx 的余量（
 * 按像素余量换算，真实块数量因此有上限）。整篇都落在余量之内时返回全部；空表返回 [0, 0)。
 */
export function windowRangeFor(table: SlotTable, query: WindowQuery): [number, number] {
  const count = table.count;
  if (count === 0) return [0, 0];
  const top = query.scrollTop - query.origin - query.overscanPx;
  const bottom = query.scrollTop - query.origin + query.viewportHeight + query.overscanPx;
  if (top <= 0 && bottom >= table.total()) return [0, count];
  const first = top <= 0 ? 0 : Math.min(count - 1, table.indexAt(top));
  const last = bottom >= table.total() ? count : Math.min(count, table.indexAt(bottom) + 1);
  return [first, Math.max(first + 1, last)];
}

/** 现有区间是否已经覆盖目标区间（覆盖就不必换窗——这是换窗的迟滞：余量用掉一部分之前不动作）。 */
export function rangeCovers(current: readonly [number, number], desired: readonly [number, number]): boolean {
  return desired[0] >= current[0] && desired[1] <= current[1];
}
