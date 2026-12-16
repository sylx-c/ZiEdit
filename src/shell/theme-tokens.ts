// shell/theme-tokens.ts —— 极简静态主题注册表与应用逻辑（首屏仅加载此模块，主题选择弹窗留在 palette-theme.ts 按需加载）。

// ── 主题（六套：三种浅色、三种深色） ──
// 新增深色皮肤时同步后端 `startup_background`（主窗隐藏期间的 WebView 底色按皮肤键判明暗）。
export const THEMES = [
  { key: 'paper', name: 'theme.paper', tone: 'light' },
  { key: 'warm', name: 'theme.warm', tone: 'light' },
  { key: 'classic', name: 'theme.classic', tone: 'light' },
  { key: 'graphite', name: 'theme.graphite', tone: 'dark' },
  { key: 'black', name: 'theme.black', tone: 'dark' },
  { key: 'pine', name: 'theme.pine', tone: 'dark' },
] as const;

export type ThemeKey = (typeof THEMES)[number]['key'];

/** 已下线的皮肤键 → 承接它的现行皮肤。 */
const RETIRED_THEMES: Readonly<Record<string, ThemeKey>> = { cool: 'warm', primer: 'paper' };

/** 把设置里的皮肤键归一到现行注册表：已下线的键对应到承接它的皮肤，未知值回退简洁白。 */
export function normalizeTheme(key: string | undefined): ThemeKey {
  const mapped = (key != null && RETIRED_THEMES[key]) || key;
  return THEMES.find(x => x.key === mapped)?.key ?? THEMES[0].key;
}

export function applyTheme(key: string): void {
  const th = THEMES.find(x => x.key === normalizeTheme(key)) ?? THEMES[0];
  const root = document.documentElement;
  root.classList.remove(...THEMES.map(x => `th-${x.key}`));
  root.classList.add(`th-${th.key}`);
  root.setAttribute('data-tone', th.tone);
}
