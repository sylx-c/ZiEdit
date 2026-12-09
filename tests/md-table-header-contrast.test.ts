// 表格视觉契约：六套主题的默认柔和表头与 opt-in 深色表头对比度、全宽 tbody 布局与令牌化取色。
// 颜色换算在测试内自包含，不新增依赖：OKLCH → sRGB 按 CSS Color 4 的参考公式；
// color-mix(in srgb, …) 在 sRGB 分量上线性插值；对比度按 WCAG 相对亮度。
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

type Rgb = [number, number, number];

/** OKLCH（L 0–1，C，色相角）→ sRGB（0–1，gamma 编码） */
function oklchToSrgb(L: number, C: number, hue: number): Rgb {
  const a = C * Math.cos((hue * Math.PI) / 180);
  const b = C * Math.sin((hue * Math.PI) / 180);
  const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s = (L - 0.0894841775 * a - 1.291485548 * b) ** 3;
  const linear = [
    +4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.7076147010 * s,
  ];
  return linear.map(value => {
    const encoded = value <= 0.0031308 ? 12.92 * value : 1.055 * Math.pow(value, 1 / 2.4) - 0.055;
    return Math.min(1, Math.max(0, encoded));
  }) as Rgb;
}

/** 十六进制颜色（三位缩写按 CSS 规则展开）→ sRGB（0–1） */
const hexToRgb = (value: string): Rgb => {
  const digits = value.slice(1);
  const full = digits.length === 3 ? [...digits].map(char => char + char).join('') : digits;
  const n = Number.parseInt(full, 16);
  return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
};

/** color-mix(in srgb, first weight%, second)：sRGB 分量上线性插值 */
const mix = (first: Rgb, second: Rgb, weight: number): Rgb =>
  first.map((channel, index) => channel * weight + second[index]! * (1 - weight)) as Rgb;

const luminance = (rgb: Rgb): number => {
  const [r, g, b] = rgb.map(channel => (channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4)) as Rgb;
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const contrast = (first: Rgb, second: Rgb): number => {
  const a = luminance(first);
  const b = luminance(second);
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
};

/** 取自定义属性的值：到分号、换行或规则结束的右花括号为止（规则里最后一个声明后面可以没有分号） */
const token = (css: string, name: string): string => {
  const match = new RegExp(`${name}:\\s*([^;}\\n]+)`).exec(css);
  if (!match) throw new Error(`Missing token ${name}`);
  return match[1]!.trim();
};

/** 主题块（.th-<name>{ … }）内的全部声明 */
const themeBlock = (css: string, theme: string): string => {
  const match = new RegExp(`\\.th-${theme}\\s*\\{([\\s\\S]*?)\\n\\}`).exec(css);
  if (!match) throw new Error(`Missing theme block ${theme}`);
  return match[1]!;
};

const oklch = (value: string): Rgb => {
  const match = /^oklch\(\s*([\d.]+)\s+([\d.]+)\s+([\d.]+)\s*\)$/.exec(value);
  if (!match) throw new Error(`Unsupported oklch color: ${value}`);
  return oklchToSrgb(Number(match[1]), Number(match[2]), Number(match[3]));
};

const THEMES = ['paper', 'warm', 'classic', 'graphite', 'black', 'pine'] as const;
const styles = (): string => readFileSync('src/styles.css', 'utf8');
const pmStyles = (): string => readFileSync('src/markdown-view/pm/styles.css', 'utf8');

describe('换算口径自检', () => {
  it('OKLCH 白色回到 sRGB 白；三位缩写 #fff 与 #ffffff 等价；纯黑与纯白的对比度为 21:1', () => {
    const white = oklchToSrgb(1, 0, 0);
    for (const channel of white) expect(channel).toBeCloseTo(1, 4);
    expect(hexToRgb('#fff')).toEqual([1, 1, 1]);
    expect(hexToRgb('#2e3035')).toEqual([46 / 255, 48 / 255, 53 / 255]);
    expect(contrast([1, 1, 1], [0, 0, 0])).toBeCloseTo(21, 5);
  });
});

describe('六套主题的表格语义令牌', () => {
  it.each(THEMES)('主题 %s 用 oklch 定义表头、斑马纹与边框令牌', theme => {
    const block = themeBlock(styles(), theme);
    for (const name of ['--md-table-head-bg', '--md-table-stripe-bg', '--md-table-border']) {
      expect(token(block, name)).toMatch(/^oklch\(/);
    }
  });

  it.each(THEMES)('主题 %s 的默认柔和表头文字对比度不低于 4.5:1', theme => {
    const block = themeBlock(styles(), theme);
    const ratio = contrast(oklch(token(block, '--fg')), oklch(token(block, '--md-table-head-bg')));
    expect(ratio, `${theme} 默认表头对比度 ${ratio.toFixed(2)}:1`).toBeGreaterThanOrEqual(4.5);
  });
});

describe('opt-in 深色表头的文字对比度', () => {
  it.each(THEMES)('主题 %s 下开启态的对比度不低于 4.5:1', theme => {
    const block = themeBlock(styles(), theme);
    const fg = oklch(token(block, '--fg'));
    const bg = oklch(token(block, '--bg'));
    const pm = pmStyles();
    const base = hexToRgb(token(pm, '--md-table-head-dark'));
    const ink = hexToRgb(token(pm, '--md-table-head-ink'));
    // 开启态：底色 color-mix(in srgb, var(--fg) 8%, var(--md-table-head-dark))，文字 color-mix(in srgb, var(--md-table-head-ink) 90%, var(--bg))
    const ratio = contrast(mix(ink, bg, 0.9), mix(fg, base, 0.08));
    expect(ratio, `${theme} 对比度 ${ratio.toFixed(2)}:1`).toBeGreaterThanOrEqual(4.5);
  });
});

describe('表格全宽布局与默认柔和表头', () => {
  it('table 自身横向滚动，tbody 以表格布局铺满正文栏', () => {
    const pm = pmStyles();
    const table = /\.md-prose table\{([^}]*)\}/.exec(pm)![1]!;
    expect(table).toContain('display:block');
    expect(table).toContain('width:100%');
    expect(table).toContain('max-width:100%');
    expect(table).toContain('overflow-x:auto');
    const tbody = /\.md-prose table > tbody\{([^}]*)\}/.exec(pm)![1]!;
    expect(tbody).toContain('display:table');
    expect(tbody).toContain('width:100%');
    expect(tbody).toContain('border-collapse:collapse');
  });

  it('默认表头、斑马纹与边框走主题令牌，显式深色表头继续接管', () => {
    const pm = pmStyles();
    expect(pm).toMatch(/\.md-prose th\{[^}]*background:var\(--md-table-head-bg\)/);
    expect(pm).toMatch(/\.md-prose tbody tr:nth-child\(odd\) > td\{[^}]*background:var\(--md-table-stripe-bg\)/);
    expect(pm).toMatch(/\.md-prose :is\(th,td\)\{[^}]*border:1px solid var\(--md-table-border\)[^}]*padding:8px 13px/);
    expect(pm).toMatch(/\.md-table-head-dark \.md-prose th\{[^}]*var\(--md-table-head-dark\)[^}]*var\(--md-table-head-ink\)/);
  });

  it('.md-prose 规则只用令牌取色，不含字面十六进制颜色', () => {
    for (const line of pmStyles().split('\n')) {
      if (/^\.md-prose/.test(line)) expect(line).not.toMatch(/#[0-9a-f]{3,8}\b/i);
    }
  });
});
