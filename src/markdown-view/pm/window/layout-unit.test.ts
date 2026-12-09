// @vitest-environment jsdom
// 排版引擎的最小长度单位与精确落位（009 A 阶段）：实测值对齐到栅格、占位高度拆成粗细两段。
// 窗口里的内容与整篇呈现逐像素一致，靠的是「各块高度之和」精确到引擎的最小单位。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  assumedLayoutUnit, joinedLength, layoutUnitPx, measureLayoutUnit, resetLayoutUnitCache, snapScrollOffset, snapToLayout, splitLength, toUnits,
} from './layout-unit';

/** 假引擎读高度的次数（核对「同一比例只量一次」）。 */
let reads = 0;

/**
 * 假引擎：盒子高度 = ⌊样式高度 ÷ 最小单位⌋ × 最小单位，读数是单精度（与真实引擎一致）。
 * 传 null 表示量不出高度（没有版面的元素）。
 */
function fakeEngine(unit: number | null): void {
  reads = 0;
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
    reads++;
    const specified = parseFloat((this as HTMLElement).style.height) || 0;
    const height = unit === null ? 0 : Math.floor(specified / unit + 1e-9) * unit;
    const value = Math.fround(height);
    return { top: 0, bottom: value, left: 0, right: 0, width: 0, height: value, x: 0, y: 0, toJSON: () => ({}) } as DOMRect;
  });
}

/** 换一个设备像素比例运行（jsdom 的比例固定为 1）。 */
function withRatio<T>(ratio: number, run: () => T): T {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'devicePixelRatio');
  Object.defineProperty(globalThis, 'devicePixelRatio', { configurable: true, get: () => ratio });
  try { return run(); } finally {
    if (descriptor) Object.defineProperty(globalThis, 'devicePixelRatio', descriptor);
    else delete (globalThis as { devicePixelRatio?: number }).devicePixelRatio;
  }
}

afterEach(() => { vi.restoreAllMocks(); resetLayoutUnitCache(); document.body.replaceChildren(); });

describe('最小长度单位的推算与实测', () => {
  it('按设备像素比例推算：1/64 设备像素折成 CSS 像素', () => {
    expect(assumedLayoutUnit(1)).toBe(1 / 64);
    expect(assumedLayoutUnit(1.25)).toBe(1 / 80);
    expect(assumedLayoutUnit(1.5)).toBe(1 / 96);
    expect(assumedLayoutUnit(2)).toBe(1 / 128);
    // 不合理的比例按 1 计
    expect(assumedLayoutUnit(0)).toBe(1 / 64);
    expect(assumedLayoutUnit(Number.NaN)).toBe(1 / 64);
    expect(assumedLayoutUnit(-2)).toBe(1 / 64);
  });

  it.each([1 / 80, 1 / 64, 1 / 96, 1 / 128, 1 / 256, 1 / 32])('在引擎里实测出最小单位 %s', unit => {
    fakeEngine(unit);
    expect(measureLayoutUnit(document)).toBeCloseTo(unit, 12);
    // 探针用完即撤，不在文档里留东西
    expect(document.body.childElementCount).toBe(0);
  });

  it('量不出高度的环境（没有版面）返回 undefined，按比例推算；同一比例只量一次，比例变了重新量', () => {
    fakeEngine(null);
    expect(measureLayoutUnit(document)).toBeUndefined();
    expect(layoutUnitPx()).toBe(assumedLayoutUnit());
    fakeEngine(1 / 80);
    const before = reads;
    expect(layoutUnitPx()).toBe(assumedLayoutUnit()); // 已按当前比例缓存，不再去量
    expect(reads).toBe(before);
    withRatio(1.25, () => expect(layoutUnitPx()).toBeCloseTo(1 / 80, 12));
    expect(reads).toBe(before + 4);
  });

  it('实测结果与推算不一致时以实测为准', () => {
    fakeEngine(1 / 64);
    // 比例 1.25 的环境下引擎若不按设备像素缩放排版，单位仍是 1/64：按实测的算，不按推算的 1/80 对齐
    withRatio(1.25, () => expect(layoutUnitPx()).toBe(1 / 64));
  });
});

describe('读数对齐到最小单位', () => {
  beforeEach(() => { fakeEngine(1 / 80); expect(layoutUnitPx()).toBe(1 / 80); });

  it('离格点足够近的读数取格点（单精度噪声），离得远的原样保留', () => {
    expect(snapToLayout(30.224609375)).toBeCloseTo(30.225, 12); // 标题 30.225px 的单精度读数
    expect(snapToLayout(32.5498046875)).toBeCloseTo(32.55, 12);
    expect(snapToLayout(25.5)).toBe(25.5);
    expect(snapToLayout(13.953125)).toBeCloseTo(13.95, 12); // 差 0.003125：在容差内
    expect(snapToLayout(30.23)).toBe(30.23); // 差 0.005：不是噪声，是别的值
    expect(snapToLayout(30.21875)).toBe(30.21875); // 差半个单位：是被取整过的另一个值，不该当成噪声拉过来
    // 内容坐标越大读数越粗：容差随坐标放宽，最多到半个单位的九成
    expect(snapToLayout(30.2259, 100000)).toBeCloseTo(30.225, 12); // 差 0.0009
    expect(snapToLayout(30.229, 100000)).toBeCloseTo(30.225, 12); // 差 0.004：在放宽容差内
    expect(snapToLayout(30.23125, 100000)).toBe(30.23125); // 差 0.00625：超过半格的九成
  });

  it('负数与坏读数归零', () => {
    expect(snapToLayout(-3)).toBe(0);
    expect(snapToLayout(Number.NaN)).toBe(0);
    expect(snapToLayout(Number.POSITIVE_INFINITY)).toBe(0);
    expect(toUnits(Number.NaN)).toBe(0);
    expect(toUnits(-5)).toBe(0);
  });

  it('单精度滚动读数还原回物理像素栅格（26 万像素处 125% / 150% 缩放误差消除）', () => {
    // 125% 缩放下 332721 物理像素 = 266176.8 CSS px，float32 读数变成 266176.8125（多 1 个排版单位）
    expect(snapScrollOffset(Math.fround(266176.8), 1.25)).toBeCloseTo(266176.8, 12);
    expect(snapScrollOffset(Math.fround(137204.8), 1.25)).toBeCloseTo(137204.8, 12);
    // 150% 缩放下 399266 物理像素 = 266177.3333... CSS px，float32 读数变成 266177.34375
    expect(snapScrollOffset(Math.fround(399266 / 1.5), 1.5)).toBeCloseTo(399266 / 1.5, 12);
    // 真正的亚像素偏移（超出单精度舍入误差）原样保留
    expect(snapScrollOffset(100.3, 1.25)).toBe(100.3);
    expect(snapScrollOffset(0, 1.25)).toBe(0);
    expect(snapScrollOffset(Number.NaN, 1.25)).toBe(0);
  });
});

describe('占位高度拆成粗细两段', () => {
  beforeEach(() => { fakeEngine(1 / 80); expect(layoutUnitPx()).toBe(1 / 80); });

  it('整像素的粗段写高度，细段写不到一像素的零头，两段合起来恰是要撑的单位数', () => {
    const unit = layoutUnitPx();
    const units = 776202; // 9702.525px：窗口上方合并占位真机实测的高度
    const split = splitLength(units);
    expect(split.coarse).toBe(9702);
    // 细段多写四分之一个单位：引擎向下取整或四舍五入都落在同一个单位上
    expect(split.fine).toBeCloseTo((42 + 0.25) * unit, 12);
    expect(joinedLength(split)).toBe(units);
    expect(toUnits(split.coarse + 42 * unit)).toBe(units);
    // 整像素：没有零头
    expect(splitLength(80)).toEqual({ coarse: 1, fine: 0.25 * unit });
    expect(splitLength(0)).toEqual({ coarse: 0, fine: 0 });
    expect(splitLength(-4)).toEqual({ coarse: 0, fine: 0 });
    // 上亿个单位（一百多万像素的高度，单精度已经分不清相邻的单位）：粗段仍是精确的整像素，细段承担全部零头
    const tall = splitLength(123456789);
    expect(tall.coarse).toBe(1543209);
    expect(joinedLength(tall)).toBe(123456789);
  });

  it('像素值先折成整单位数再拆：不足半个单位的尾数四舍五入', () => {
    expect(toUnits(9702.51)).toBe(776202 - 1);
    expect(toUnits(9702.5254)).toBe(776202);
    expect(joinedLength(splitLength(toUnits(1234.5)))).toBe(toUnits(1234.5));
  });

  it('一像素不是整数个单位时只写细段（设备像素比例不是 1/64 的整数倍）', () => {
    // dpr 1.1：单位是 1/70.4 像素，一像素里装不下整数个单位
    fakeEngine(1 / 70.4);
    resetLayoutUnitCache();
    expect(layoutUnitPx()).toBeCloseTo(1 / 70.4, 6); // 读数是单精度，带一点误差
    const split = splitLength(5000);
    expect(split.coarse).toBe(0);
    expect(split.fine).toBeCloseTo((5000 + 0.25) * layoutUnitPx(), 9);
    expect(joinedLength(split)).toBe(5000);
  });
});
