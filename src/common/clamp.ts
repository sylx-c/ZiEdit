// 数值钳位公共实现（一事一处：common/clamp）。

/** 非有限值回落 0 的 0..1 钳位（锚点比例、进度比例等口径共用）。 */
export const clamp01 = (value: number): number => (Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 0);

/** 闭区间钳位。 */
export function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}
