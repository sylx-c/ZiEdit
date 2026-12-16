import { required } from './required';
import { readGlobalStyles } from './styles-source';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const css = readGlobalStyles();

function block(selector: string): string {
  const at = css.indexOf(selector);
  expect(at, selector).toBeGreaterThanOrEqual(0);
  return css.slice(at, css.indexOf('}', at));
}

function token(source: string, name: string): string {
  const match = source.match(new RegExp(`${name}:([^;]+)`));
  expect(match, `${name} in theme`).toBeTruthy();
  return required(match)[1].trim();
}

function oklch(value: string): [number, number, number, number] {
  const match = value.match(/oklch\(\s*([\d.]+)\s+([\d.]+)\s+([\d.]+)(?:\s*\/\s*([\d.]+))?/);
  expect(match, value).toBeTruthy();
  return [Number(required(match)[1]), Number(required(match)[2]), Number(required(match)[3]), required(match)[4] == null ? 1 : Number(required(match)[4])];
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

  // 语法色沿用经典的 GitHub 风格配色：关键字、字符串、数字、函数、类型、注释六个通道（浅色系里数字与类型同色）
  const SYNTAX = ['--syn-kw', '--syn-str', '--syn-num', '--syn-fn', '--syn-ty', '--syn-cm'];

  it('次要说明文字（关于框元信息、对比图例说明）用 --muted，六套主题在正文底与壳层底上都不低于 4.5:1', () => {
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
    for (const surface of ['--bg', '--surface-2', '--md-code-bg']) {
      const bg = token(body, surface);
      for (const syntax of SYNTAX) {
        expect(contrast(token(body, syntax), bg, bg), `${theme} ${syntax}/${surface}`).toBeGreaterThanOrEqual(4.5);
      }
    }
  });

  it('强调色文字用专门的 --accent-text：菜单展开项与对比视图按下按钮在六主题的壳层底上都不低于 4.5:1', () => {
    for (const theme of themes) {
      const body = block(theme);
      const ink = token(body, '--accent-text');
      const soft = token(body, '--accent-soft');
      const chrome = token(body, '--chrome');
      const chrome2 = token(body, '--chrome-2');
      // 强调色文字作正文色时（不带强调底）在壳层 / 表面底上都达标
      for (const surface of ['--chrome', '--chrome-2', '--surface-2']) {
        const bg = token(body, surface);
        expect(contrast(ink, bg, bg), `${theme} --accent-text on ${surface}`).toBeGreaterThanOrEqual(4.5);
      }
      // 菜单展开项：强调底（--accent-soft）落在壳层底上
      expect(contrast(ink, soft, chrome), `${theme} 菜单展开项`).toBeGreaterThanOrEqual(4.5);
      // 对比视图按下按钮：强调底落在二级表面底上
      expect(contrast(ink, soft, chrome2), `${theme} 对比视图按下按钮`).toBeGreaterThanOrEqual(4.5);
    }
    // 这两处确实用 --accent-text 作文字色
    expect(block('.menu-item.open{')).toMatch(/color:var\(--accent-text\)/);
    expect(block('.cmp-btn.on{')).toMatch(/color:var\(--accent-text\)/);
  });

  it('差异行号用 --diff-del-text / --diff-add-text：在行号槽洗底上六主题都不低于 4.5:1', () => {
    for (const theme of themes) {
      const body = block(theme);
      const bg = token(body, '--bg');
      const tone = body.includes('color-scheme:dark') ? block('[data-tone="dark"]{') : block('[data-tone="light"]{');
      expect(contrast(token(body, '--diff-del-text'), token(tone, '--diff-del-gutter'), bg), `${theme} 删除侧行号`).toBeGreaterThanOrEqual(4.5);
      expect(contrast(token(body, '--diff-add-text'), token(tone, '--diff-add-gutter'), bg), `${theme} 新增侧行号`).toBeGreaterThanOrEqual(4.5);
    }
    expect(block('.cmp-block.replace .cmp-row > .cmp-ln:first-child:not(:empty),')).toMatch(/color:var\(--diff-del-text\)/);
    expect(block('.cmp-block.replace .cmp-row > .cmp-ln:nth-child(4):not(:empty),')).toMatch(/color:var\(--diff-add-text\)/);
  });

  it.each(['.th-paper{', '.th-graphite{', '.th-black{'])('%s 的正文、辅助文字、交互色、按钮文字与语法色均不低于 4.5:1', theme => {
    const body = block(theme);
    for (const surface of ['--bg', '--chrome', '--surface-2']) {
      const bg = token(body, surface);
      for (const ink of ['--fg', '--muted', '--accent']) {
        expect(contrast(token(body, ink), bg, bg), `${theme} ${ink}/${surface}`).toBeGreaterThanOrEqual(4.5);
      }
    }
    expect(contrast(token(body, '--accent-fg'), token(body, '--accent')), theme).toBeGreaterThanOrEqual(4.5);
    expect(contrast(token(body, '--accent-fg'), token(body, '--accent-hover')), theme).toBeGreaterThanOrEqual(4.5);
    for (const surface of ['--bg', '--surface-2', '--md-code-bg']) {
      const bg = token(body, surface);
      for (const syntax of SYNTAX) {
        expect(contrast(token(body, syntax), bg, bg), `${theme} ${syntax}/${surface}`).toBeGreaterThanOrEqual(4.5);
      }
    }
  });

  it('关键字、字符串、函数、类型、注释五类语法色在每套皮肤里互不相同；浅色系数字与类型同色，深色系数字另成琥珀色', () => {
    for (const theme of themes) {
      const body = block(theme);
      expect(new Set(['--syn-kw', '--syn-str', '--syn-fn', '--syn-ty', '--syn-cm'].map(syntax => token(body, syntax))).size, theme).toBe(5);
    }
    for (const theme of ['.th-paper{', '.th-warm{', '.th-classic{']) expect(token(block(theme), '--syn-num'), theme).toBe(token(block(theme), '--syn-ty'));
    for (const theme of ['.th-graphite{', '.th-black{', '.th-pine{']) expect(token(block(theme), '--syn-num'), theme).not.toBe(token(block(theme), '--syn-ty'));
  });

  it('深色皮肤的外壳色与原生启动底色逐通道一致（首帧不闪色差）', () => {
    const lib = readFileSync(new URL('../src-tauri/src/lib.rs', import.meta.url), 'utf8');
    const startup = /fn startup_background[\s\S]*?\n\}/.exec(lib)?.[0] ?? '';
+    expect(startup).toContain('Color(');
    const to255 = (value: string): number[] => toRgb(value).map(n => Math.round(n * 255));
    for (const [theme, rgb] of [['.th-graphite{', [25, 27, 30]], ['.th-black{', [25, 25, 27]], ['.th-pine{', [38, 34, 32]], ['.th-paper{', [250, 250, 249]], ['.th-warm{', [231, 240, 246]], ['.th-classic{', [241, 235, 223]]] as const) {
      expect(to255(token(block(theme), '--chrome')), theme).toEqual(rgb);
      expect(startup).toContain(`Color(${rgb.join(', ')}, 255)`);
    }
  });

  it('六主题的背景与主强调色不复用同一套色值', () => {
    for (const name of ['--bg', '--accent']) {
      const values = themes.map(theme => token(block(theme), name));
      expect(new Set(values).size, name).toBe(themes.length);
    }
  });
});
