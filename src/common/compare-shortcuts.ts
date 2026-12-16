// common/compare-shortcuts.ts —— 对比视图差异导航快捷键单一来源（供外壳动作注册与对比视图共用，避免首屏静态拉入 compare-view）。

/** 差异导航键位（单一来源：导航按钮提示与 ActionRegistry.shortcut 同引） */
export const NAV_SHORTCUTS = { prev: 'Alt+ArrowLeft', next: 'Alt+ArrowRight' } as const;

/** 和弦串 → 提示文本（'Alt+ArrowLeft' → 'Alt+←'） */
export function chordLabel(chord: string): string {
  return chord.replace('ArrowLeft', '←').replace('ArrowRight', '→');
}
