// pm/window/block-anchor.ts —— 窗口化文档的阅读位置锚：按顶层块序号表达（纯函数，不依赖 DOM）。
// 整篇呈现时阅读位置用「标题 + 区块内像素比例」表达，前提是所有块的像素高度都已知。窗口化后窗口外的高度是估的，
// 从文档顶累加会偏；而「视口顶在第几块、块内偏移多少」读的是窗口里的真实几何，重挂时再按它落位（block-window.ts 的
// scrollToBlock：先呈现、再实测、再校正）。跨内核的标题桥不变：源码行 ↔ 标题 ↔ 位置，只是区块内的比例从像素改按块序号。
import { clamp01 } from '../../../common/clamp';
import type { ProseAnchor } from '../../../common/prose-anchor';

/** 块地址：顶层块序号 + 块内偏移（px）与块高（px）。 */
export interface BlockAddress {
  index: number;
  offset: number;
  height: number;
}

/** 块地址 → 块序号坐标（小数）：块内偏移折成块高的一部分，夹在 [index, index + 1) 内。取不到地址返回 null。 */
export function blockPosition(address: BlockAddress | null | undefined): number | null {
  if (!address || !(address.index >= 0)) return null;
  const within = address.height > 0 ? clamp01(address.offset / address.height) : 0;
  return address.index + Math.min(within, 0.999);
}

/**
 * 块序号坐标 → 语义锚：视口顶落在哪个标题的区块里、区块内按块序号比例。
 * headingBlocks 是各标题所在顶层块的序号（升序，与 markdownHeadings 同序）。
 */
export function anchorAtBlockPosition(position: number, blockCount: number, headingBlocks: readonly number[], ratio: number): ProseAnchor {
  let low = 0, high = headingBlocks.length;
  if (!headingBlocks.length || !(headingBlocks[0]! <= position + 1e-6)) return { heading: -1, fraction: 0, ratio: clamp01(ratio) };
  while (low + 1 < high) {
    const middle = (low + high) >> 1;
    if (headingBlocks[middle]! <= position + 1e-6) low = middle; else high = middle;
  }
  const start = headingBlocks[low]!, end = low + 1 < headingBlocks.length ? headingBlocks[low + 1]! : Math.max(start, blockCount);
  return { heading: low, fraction: end > start ? clamp01((position - start) / (end - start)) : 0, ratio: clamp01(ratio) };
}

/**
 * 源码行 → 块序号坐标：经标题桥。先按源码行折到标题区块内的比例，再按块序号摊到该标题的区块里
 * （一块对应大致固定的几行源码，按块序号摊比按像素摊更接近源码行）。首个标题之前按整体比例。
 */
export function blockPositionForLine(line: number, source: readonly { line: number }[], headingBlocks: readonly number[], blockCount: number, totalLines: number): number {
  let heading = -1;
  for (let index = 0; index < source.length; index++) {
    if (source[index]!.line <= line) heading = index; else break;
  }
  const whole = clamp01((line - 1) / Math.max(1, totalLines - 1)) * Math.max(0, blockCount - 1);
  if (heading < 0) return whole;
  const start = headingBlocks[heading] ?? 0;
  const nextLine = source[heading + 1]?.line ?? totalLines + 1;
  const nextBlock = heading + 1 < headingBlocks.length ? headingBlocks[heading + 1]! : blockCount;
  return start + clamp01((line - source[heading]!.line) / Math.max(1, nextLine - source[heading]!.line)) * Math.max(1, nextBlock - start);
}
