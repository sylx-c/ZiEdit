// pm/window/layout-unit.ts —— 排版引擎的最小长度单位与精确落位。
// 合并占位撑出的高度是各块实测高度之和。窗口里的内容要落在整篇呈现时的位置上，差一个引擎单位都不行：
// 离半像素近的文字行会因此挪动 1 个设备像素（四主题截图逐像素比对失手，真机实测标题每个矮 1/160px、
// 几百块累计 0.08px）。两件事让「和」保持精确：
// ① 实测的高度与间隙对齐到引擎的最小单位——排版量只能落在这个栅格上，读数却只有单精度
//    （内容坐标一万像素量级上最低位约 0.px），读数原样累加、或被尺寸观察器报来的取整值顶掉，几百块之后就差出几个单位；
// ② 占位高度按「整像素的粗段 + 不足一像素的细段」写——样式里的长度也是单精度，几十万像素的高度
//    分辨不出相邻的单位；整像素换算成设备像素不丢位，细段数值小、精度足够，两者相加恰好是所要的单位数。

let cached: { ratio: number; unit: number } | undefined;

/** 按设备像素比例推算的最小单位（px）：Chromium 以 1/64 设备像素排版，折成 CSS 像素是 1/(64 × dpr)。 */
export function assumedLayoutUnit(ratio: number = globalThis.devicePixelRatio ?? 1): number {
  return 1 / (64 * (Number.isFinite(ratio) && ratio > 0 ? ratio : 1));
}

/** 探针逐次加高的量（px）：都故意不落在常见的单位栅格上，用了的高度在哪个值上跳变，哪个值就是单位。 */
const PROBE_OFFSETS = [0.0195, 0.039, 0.078];
/** 单位的合理范围：dpr 4 时 1/256，dpr 0.25 时 1/16。 */
const MIN_UNIT = 1 / 512, MAX_UNIT = 1 / 16;

/**
 * 由「加高量 → 用了的高度」推出单位：用了的高度 = ⌊加高量 ÷ 单位⌋ × 单位。
 * 取第一组读数的 1/k 作候选，从最粗的栅格（k = 1）试起，三组读数都吻合即定——更细的栅格在三组读数上总会露馅
 *（加高量除以它的商出现奇数）。读数是单精度的：定下档数之后用「单位数最多的那一组」反推单位（相对误差最小），再归一到 1/N。
 */
function consistentUnit(steps: ReadonlyArray<readonly [offset: number, used: number]>): number | undefined {
  const first = steps[0];
  if (!first) return undefined;
  let found: number | undefined;
  for (let k = 1; k <= 8 && found === undefined; k++) {
    const unit = first[1] / k;
    if (!(unit >= MIN_UNIT && unit <= MAX_UNIT)) continue;
    const fits = steps.every(([offset, used]) => {
      const count = Math.floor(offset / unit);
      return count >= 1 && Math.abs(count * unit - used) <= 1e-4;
    });
    if (fits) found = unit;
  }
  if (found === undefined) return undefined;
  const largest = steps.reduce((best, step) => (step[1] > best[1] ? step : best), steps[0]!);
  const refined = largest[1] / Math.max(1, Math.floor(largest[0] / found));
  // 单位是 1/N 个像素（N = 64 × 设备像素比例）：归整，去掉读数的单精度误差
  const perPixel = Math.round(1 / refined);
  return perPixel >= 1 && Math.abs(perPixel * refined - 1) <= 1e-3 ? 1 / perPixel : refined;
}

/** 在文档里实测引擎的最小单位；量不出来（没有版面的环境、探针不在布局里）返回 undefined。 */
export function measureLayoutUnit(document: Document): number | undefined {
  if (!document.body) return undefined;
  const probe = document.createElement('div');
  probe.style.cssText = 'position:absolute;top:0;left:0;width:1px;visibility:hidden;pointer-events:none;contain:strict';
  try {
    document.body.append(probe);
    probe.style.height = '100px';
    const base = probe.getBoundingClientRect().height;
    if (Math.abs(base - 100) > 1e-6) return undefined;
    const steps: Array<[offset: number, used: number]> = [];
    for (const offset of PROBE_OFFSETS) {
      probe.style.height = `${100 + offset}px`;
      const used = probe.getBoundingClientRect().height - base;
      if (used > 1e-5) steps.push([offset, used]);
    }
    return consistentUnit(steps);
  } catch {
    return undefined;
  } finally {
    probe.remove();
  }
}

/** 引擎的最小长度单位（px）：每个排版环境（设备像素比例）量一次，量不出来按比例推算。 */
export function layoutUnitPx(): number {
  const ratio = globalThis.devicePixelRatio ?? 1;
  if (cached && cached.ratio === ratio) return cached.unit;
  const unit = typeof document === 'undefined' ? undefined : measureLayoutUnit(document);
  cached = { ratio, unit: unit ?? assumedLayoutUnit(ratio) };
  return cached.unit;
}

/** 清掉量过的单位（测试与排版环境重置用）。 */
export function resetLayoutUnitCache(): void { cached = undefined; }

/**
 * 把一个读数对齐到引擎的最小单位：离最近的格点足够近就取格点，否则原样保留。
 * coordinate 是这个读数所在的内容坐标（px）：读数是单精度的，坐标越大噪声越大；
 * 噪声逼近半格时对齐就不可靠了，留给原值。
 */
export function snapToLayout(px: number, coordinate = 0): number {
  if (!Number.isFinite(px)) return 0;
  if (px < 0) return 0;
  const unit = layoutUnitPx();
  const snapped = Math.round(px / unit) * unit;
  const tolerance = Math.min(unit * 0.45, Math.max(0.0032, Math.abs(coordinate) * 2.4e-7));
  return Math.abs(snapped - px) <= tolerance ? snapped : px;
}

/**
 * 把单精度滚动读数（scrollTop）还原到物理像素栅格：
 * Chromium 内部按整设备像素（1/dpr CSS px）保存滚动位置，但 JS 读 `scrollTop` 经 float32 舍入——
 * 26 万像素处（如 266176.8 @ 125%）单精度误差达 0.0125px，恰好等于 1 个排版单位，
 * 会让占位对位误缩 1 格。只有落在单精度舍入误差内且不足半个物理像素时才归整。
 */
export function snapScrollOffset(px: number, ratio: number = globalThis.devicePixelRatio ?? 1): number {
  if (!Number.isFinite(px) || px <= 0) return Number.isFinite(px) ? px : 0;
  const dpr = Number.isFinite(ratio) && ratio > 0 ? ratio : 1;
  const snapped = Math.round(px * dpr) / dpr;
  const tolerance = Math.min(0.45 / dpr, Math.max(0.0032, Math.abs(px) * 2.4e-7));
  return Math.abs(snapped - px) <= tolerance ? snapped : px;
}

/** 像素值折成整数的单位数（四舍五入，不为负）。 */
export function toUnits(px: number): number {
  return Number.isFinite(px) ? Math.max(0, Math.round(Math.max(0, px) / layoutUnitPx())) : 0;
}

/**
 * 把「units 个单位」拆成一段写入样式的长度：粗段是整像素，细段不足一像素。
 * 细段多写四分之一个单位：引擎对长度向下取整还是四舍五入都落在同一个单位上，单精度的舍入误差也跨不过去。
 * 一像素不是整数个单位时（设备像素比例不是 1/64 的整数倍）只写细段。
 */
export function splitLength(units: number): { coarse: number; fine: number } {
  const safe = toUnits(units * layoutUnitPx());
  if (!(safe > 0)) return { coarse: 0, fine: 0 };
  const unit = layoutUnitPx(), perPixel = Math.round(1 / unit);
  if (Math.abs(perPixel * unit - 1) > 1e-9 || perPixel < 1) return { coarse: 0, fine: (safe + 0.25) * unit };
  const coarse = Math.floor(safe / perPixel);
  return { coarse, fine: (safe - coarse * perPixel + 0.25) * unit };
}

/** 把 coarse 与 fine 两段合回单位数（写入前的核对与测试用）。 */
export function joinedLength(split: { coarse: number; fine: number }): number {
  return toUnits(split.coarse + split.fine);
}
