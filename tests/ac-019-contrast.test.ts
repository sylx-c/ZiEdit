import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const css = readFileSync(new URL('../src/styles.css', import.meta.url), 'utf8');

function block(selector: string): string {
  const at = css.indexOf(selector);
  expect(at, selector).toBeGreaterThanOrEqual(0);
  return css.slice(at, css.indexOf('}', at));
}

function token(source: string, name: string): string {
  const match = source.match(new RegExp(`${name}:([^;]+)`));
  expect(match, `${name} in theme`).toBeTruthy();
  return match![1].trim();
}

function oklch(value: string): [number, number, number, number] {
  const match = value.match(/oklch\(\s*([\d.]+)\s+([\d.]+)\s+([\d.]+)(?:\s*\/\s*([\d.]+))?/);
  expect(match, value).toBeTruthy();
  return [Number(match![1]), Number(match![2]), Number(match![3]), match![4] == null ? 1 : Number(match![4])];
}

function toRgb(value: string, paper = 'oklch(1 0 0)'): [number, number, number] {
  const [l, c, h, alpha] = oklch(value);
  const a = c * Math.cos((h * Math.PI) / 180);
  const b = c * Math.sin((h * Math.PI) / 180);
  const l_ = l + 0.3963377774 * a + 0.2158037573 * b;
  const m_ = l - 0.1055613458 * a - 0.0638541728 * b;
  const s_ = l - 0.0894841775 * a - 1.291485548 * b;
  const cube = (n: number) => n ** 3;
  let r = 4.0767416621 * cube(l_) - 3.3077115913 * cube(m_) + 0.2309699292 * cube(s_);
  let g = -1.2684380046 * cube(l_) + 2.6097574011 * cube(m_) - 0.3413193965 * cube(s_);
  let bl = -0.0041960863 * cube(l_) - 0.7034186147 * cube(m_) + 1.707614701 * cube(s_);
  const gamma = (n: number) => {
    const x = Math.min(1, Math.max(0, n));
    return x <= 0.0031308 ? 12.92 * x : 1.055 * x ** (1 / 2.4) - 0.055;
  };
  const base = toLinear(paper);
  r = gamma(alpha * r + (1 - alpha) * base[0]);
  g = gamma(alpha * g + (1 - alpha) * base[1]);
  bl = gamma(alpha * bl + (1 - alpha) * base[2]);
  return [r, g, bl];
}

function toLinear(value: string): [number, number, number] {
  const [l, c, h] = oklch(value);
  const a = c * Math.cos((h * Math.PI) / 180);
  const b = c * Math.sin((h * Math.PI) / 180);
  const l_ = l + 0.3963377774 * a + 0.2158037573 * b;
  const m_ = l - 0.1055613458 * a - 0.0638541728 * b;
  const s_ = l - 0.0894841775 * a - 1.291485548 * b;
  const cube = (n: number) => n ** 3;
  return [
    4.0767416621 * cube(l_) - 3.3077115913 * cube(m_) + 0.2309699292 * cube(s_),
    -1.2684380046 * cube(l_) + 2.6097574011 * cube(m_) - 0.3413193965 * cube(s_),
    -0.0041960863 * cube(l_) - 0.7034186147 * cube(m_) + 1.707614701 * cube(s_),
  ];
}

function luminance(rgb: [number, number, number]): number {
  const f = (n: number) => {
    const x = Math.min(1, Math.max(0, n));
    return x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4;
  };
  const [r, g, b] = rgb.map(f);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrast(fg: string, bg: string, paper = 'oklch(1 0 0)'): number {
  const a = luminance(toRgb(fg, paper));
  const b = luminance(toRgb(bg, paper));
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

describe('007 对比配色对比度', () => {
  const themes = ['.th-paper{', '.th-warm{', '.th-classic{', '.th-graphite{', '.th-black{', '.th-pine{'];
  const palette = block('[data-tone="light"]{') + block('[data-tone="dark"]{');

  it('旧值、新值和纯内容差异文字都不低于 4.5:1', () => {
    for (const theme of themes) {
      const body = block(theme);
      const dark = body.includes('color-scheme:dark');
      const colors = dark ? block('[data-tone="dark"]{') : block('[data-tone="light"]{');
      const bg = token(body, '--bg');
      const fg = token(body, '--fg');
      // 皮肤块可以单独压深个别功能色，此时以皮肤块的值为准
      const pick = (name: string): string => (new RegExp(`${name}:`).test(body) ? token(body, name) : token(colors, name));
      expect(contrast(token(colors, '--c-red'), bg, bg), theme).toBeGreaterThanOrEqual(4.5);
      expect(contrast(pick('--c-green'), bg, bg), theme).toBeGreaterThanOrEqual(4.5);
      expect(contrast(fg, token(colors, '--c-red-wash'), bg), theme).toBeGreaterThanOrEqual(4.5);
      expect(contrast(fg, pick('--c-green-wash'), bg), theme).toBeGreaterThanOrEqual(4.5);
    }
    expect(palette).toContain('--c-red-wash');
  });

  it('次要说明文字（关于框元信息、对比图例说明）用 --muted，四套主题在正文底与壳层底上都不低于 4.5:1', () => {
    for (const theme of themes) {
      const body = block(theme);
      for (const surface of ['--bg', '--chrome']) {
        expect(contrast(token(body, '--muted'), token(body, surface), token(body, surface)), `${theme} --muted on ${surface}`).toBeGreaterThanOrEqual(4.5);
      }
    }
    // 令牌确实用在了这两处说明文字上（--faint 在部分主题达不到 4.5:1，不用于承载说明文字）
    expect(block('.about-meta{')).toMatch(/color:var\(--muted\)/);
    expect(block('.cmp-legend-note{')).toMatch(/color:var\(--muted\)/);
  });

  it.each(['.th-warm{', '.th-classic{', '.th-pine{'])('冷锋蓝、复古白与松烟的正文、辅助文字、交互色与语法色均不低于 4.5:1', theme => {
    const body = block(theme);
    for (const surface of ['--bg', '--chrome', '--surface', '--surface-2']) {
      const bg = token(body, surface);
      for (const ink of ['--fg', '--muted', '--faint', '--accent']) {
        expect(contrast(token(body, ink), bg, bg), `${theme} ${ink}/${surface}`).toBeGreaterThanOrEqual(4.5);
      }
    }
    expect(contrast(token(body, '--accent-fg'), token(body, '--accent')), theme).toBeGreaterThanOrEqual(4.5);
    expect(contrast(token(body, '--accent-fg'), token(body, '--accent-hover')), theme).toBeGreaterThanOrEqual(4.5);
    expect(contrast(token(body, '--fg'), token(body, '--selection'), token(body, '--bg')), `${theme} selection`).toBeGreaterThanOrEqual(4.5);
    for (const surface of ['--bg', '--surface-2']) {
      const bg = token(body, surface);
      for (const syntax of ['--syn-kw', '--syn-str', '--syn-cm', '--syn-fn', '--syn-ty', '--syn-num']) {
        expect(contrast(token(body, syntax), bg, bg), `${theme} ${syntax}/${surface}`).toBeGreaterThanOrEqual(4.5);
      }
    }
  });

  it('六主题的背景与主强调色不复用同一套色值', () => {
    for (const name of ['--bg', '--accent']) {
      const values = themes.map(theme => token(block(theme), name));
      expect(new Set(values).size, name).toBe(themes.length);
    }
  });
});
