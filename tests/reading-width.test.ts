// @vitest-environment jsdom
// 008 US6 T040：三档阅读宽度在启动后的取值与回落（contracts/reading-layout.md §1；data-model.md §5 的 V7）。
import { afterEach, expect, it, vi } from 'vitest';
import { startShell } from './shell-behavior-harness';
import { settingsLoad } from '../src/common/ipc';

afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); });

const widthOf = (): string => document.documentElement.style.getPropertyValue('--md-prose-max');
const STANDARD = 'clamp(860px, 66vw, 1200px)';

it.each([
  ['narrow', 'min(800px, 100%)'],
  ['standard', STANDARD],
  ['wide', 'min(1400px, 100%)'],
])('设置 mdReadingWidth=%s 时，启动后正文栏的外宽取 %s', async (mode, value) => {
  vi.mocked(settingsLoad).mockResolvedValue({ mdReadingWidth: mode } as never);
  await startShell();
  expect(widthOf()).toBe(value);
});

it.each([
  ['缺失', {}],
  ['非法字符串', { mdReadingWidth: 'gigantic' }],
  ['非法类型', { mdReadingWidth: 123 }],
])('mdReadingWidth %s 时回落标准档（V7）', async (_label, loaded) => {
  vi.mocked(settingsLoad).mockResolvedValue(loaded as never);
  await startShell();
  expect(widthOf()).toBe(STANDARD);
});

it('设置面板保存后的统一出口会重新应用界面偏好（保存后无需重开文档）', async () => {
  vi.mocked(settingsLoad).mockResolvedValue({ mdReadingWidth: 'narrow' } as never);
  await startShell();
  expect(widthOf()).toBe('min(800px, 100%)');
  // 启动与设置面板保存都经过 applySavedTheme：它必须重新调用 applyUiPreferences
  const { shellSource } = await import('./shell-sources');
  expect(shellSource('workbench-state')).toMatch(/const applySavedTheme = \(s: Settings\) => \{[^}]*applyUiPreferences\(s\)/);
});

// ---- SC-007：三种窗口宽度下的正文栏宽度（取值口径，纯算术；实测像素与两侧留白相等属真机核对）----
// .md-prose 是块级元素，max-width 只限制上限、宽度为 auto 时填满可用宽度，
// 所以实际外宽 = min(可用宽度, max-width 的解析值)。这也正是「可用宽度不足时收缩」的实现方式。
type Ctx = { viewport: number; available: number };

/** 解析并求值 --md-prose-max 支持的三类表达式：min(a, b)、clamp(lo, val, hi)、带 px / vw / % 的值 */
function evaluate(expr: string, { viewport, available }: Ctx): number {
  const term = (text: string): number => {
    const value = text.trim();
    const px = /^(-?[\d.]+)px$/.exec(value);
    if (px) return Number(px[1]);
    const vw = /^(-?[\d.]+)vw$/.exec(value);
    if (vw) return (Number(vw[1]) / 100) * viewport;
    const percent = /^(-?[\d.]+)%$/.exec(value);
    if (percent) return (Number(percent[1]) / 100) * available;
    return Number(value);
  };
  const inner = expr.trim().replace(/^(min|clamp)\((.*)\)$/, '$2');
  const args = inner.split(',').map(term);
  if (/^min\(/.test(expr.trim())) return Math.min(...args);
  if (/^clamp\(/.test(expr.trim())) return Math.min(args[2], Math.max(args[0], args[1]));
  return args[0];
}
const SIDEBAR = 232; // 侧栏默认宽度（tests/ac-blue-ink-visual 锁定 .sidebar width:232px）
const contentWidth = (expr: string, viewport: number): number =>
  Math.min(viewport - SIDEBAR, evaluate(expr, { viewport, available: viewport - SIDEBAR }));

it.each([
  [1280, 860],
  [1920, 1200],
  [2560, 1200],
])('SC-007：窗口 %i 像素时「标准」档正文栏外宽为 %i 像素（容差 2）', (viewport, expected) => {
  const actual = contentWidth(STANDARD, viewport);
  expect(Math.abs(actual - expected)).toBeLessThanOrEqual(2);
});

it('SC-007：窗口很宽时「窄」「宽」两档分别不超过 800 与 1400 像素，且任何宽度都不溢出', () => {
  for (const viewport of [1280, 1920, 2560]) {
    const available = viewport - SIDEBAR;
    for (const [expr, limit] of [['min(800px, 100%)', 800], ['min(1400px, 100%)', 1400]] as const) {
      const actual = contentWidth(expr, viewport);
      expect(actual).toBeLessThanOrEqual(limit);
      expect(actual).toBeLessThanOrEqual(available); // 不产生页面级横向滚动
    }
  }
  // 可用宽度不足时收缩到可用宽度（FR-021、FR-022），而不是撑出横向滚动
  for (const viewport of [600, 800, 1000]) {
    const available = viewport - SIDEBAR;
    for (const expr of [STANDARD, 'min(800px, 100%)', 'min(1400px, 100%)']) {
      expect(contentWidth(expr, viewport)).toBeLessThanOrEqual(Math.max(0, available));
    }
  }
});
