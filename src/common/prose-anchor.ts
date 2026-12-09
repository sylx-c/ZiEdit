// prose-anchor —— PM 富文本侧语义锚（跨内核位置语言：源码行 ↔ 标题桥 ↔ 渲染面停靠点）。
// 渲染面没有源码行坐标，像素高度又随形态变化；两边唯一共享的语义刻度是标题。
// 锚 = 视口顶落在哪个标题区块内 + 区块内纵向比例；首个标题之前只有整体比例。
// 纯几何函数，不依赖 DOM / ProseMirror / CodeMirror（PM 内核与 CM 内核互斥加载，见 scroll-anchor.ts）。
import { clamp01 } from './clamp';

export interface ProseAnchor {
  /** 视口顶之前最近的标题序号（-1 = 首个标题之前，此时只用 ratio） */
  heading: number;
  /** 该标题区块内的纵向比例 0–1 */
  fraction: number;
  /** 整体滚动比例 0–1（标题对不上时的兜底） */
  ratio: number;
}

/**
 * @param top 视口顶的滚动位置
 * @param stops 各标题顶边相对滚动内容顶部的纵向偏移（与标题序号同序、单调不减）
 * @param extent 可滚动总高度（scrollHeight - clientHeight）
 */
export function captureProseAnchor(top: number, stops: readonly number[], extent: number): ProseAnchor {
  const ratio = extent > 0 ? clamp01(top / extent) : 0;
  let heading = -1;
  for (let i = 0; i < stops.length; i++) {
    if (stops[i]! <= top + 1) heading = i;
    else break;
  }
  if (heading < 0) return { heading: -1, fraction: 0, ratio };
  const start = stops[heading]!;
  // 末个标题的区块延伸到内容底部：以可滚动终点为区块终点
  const end = stops[heading + 1] ?? Math.max(start, extent);
  return { heading, fraction: end > start ? clamp01((top - start) / (end - start)) : 0, ratio };
}

/** captureProseAnchor 的逆运算：锚 → 目标滚动位置。标题序号越界（文档已变）时退回整体比例。 */
export function proseAnchorTop(anchor: ProseAnchor, stops: readonly number[], extent: number): number {
  if (anchor.heading >= 0 && anchor.heading < stops.length) {
    const start = stops[anchor.heading]!;
    const end = stops[anchor.heading + 1] ?? Math.max(start, extent);
    return end > start ? start + clamp01(anchor.fraction) * (end - start) : start;
  }
  return clamp01(anchor.ratio) * Math.max(0, extent);
}
