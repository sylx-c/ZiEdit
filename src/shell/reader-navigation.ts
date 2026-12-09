// 阅读导航统一接口。key 只在当前阅读会话内有意义，不带文本行号语义。
export interface ReaderOutlineEntry {
  key: string | number;
  name: string;
  level?: number;
}
export interface ReaderNavigation {
  openFindBar(seed?: string): void;
  findStep(direction: 1 | -1): void;
  outline(): ReaderOutlineEntry[];
  revealOutline(key: string | number): void;
  onCurrent?: (key: string | number) => void;
  onNavigationChange?: () => void;
}
export interface ReaderNavigationAdapter {
  navigation: ReaderNavigation;
  supportsOutline: boolean;
  /** 上一 / 下一书签（源码与流式查看面实现；渲染预览不暴露隐藏源缓冲的书签）。 */
  supportsBookmark: boolean;
  /** 跳行入口（源码面与流式面各自实现；无入口即不提供）。 */
  supportsGoto: boolean;
  /** 替换入口（源码编辑面或 PM 渲染面可切源码替换）。 */
  supportsReplace: boolean;
  prevBookmark?(): void;
  nextBookmark?(): void;
  /** 网页内跳行：有自绘跳行条时直接开；否则交回壳层按行号定位（goToLine）。 */
  openGotoBar?(): void;
  goToLine?(line: number): void;
  openReplace?(): void;
}

/** 结构化适配，不让壳层继续扩张 instanceof 分支。 */
export function readerNavigationOf(view: unknown): ReaderNavigationAdapter | null {
  if (!view || typeof view !== 'object') return null;
  const candidate = view as Partial<ReaderNavigation> & {
    outlineRows?: () => Array<{ name: string; level: number }>;
    prevBookmark?: () => void; nextBookmark?: () => void;
    openGotoBar?: () => void; goToLine?: (line: number) => void; openReplace?: () => void; runFormat?: unknown;
  };
  if (typeof candidate.openFindBar !== 'function' || typeof candidate.findStep !== 'function') return null;
  const supportsOutline = typeof candidate.outline === 'function' || typeof candidate.outlineRows === 'function';
  const optional = <K extends string>(key: K): (() => void) | undefined => {
    const fn = (candidate as unknown as Record<string, unknown>)[key];
    return typeof fn === 'function' ? (fn as () => void).bind(view) : undefined;
  };
  const goToLine = typeof candidate.goToLine === 'function' ? candidate.goToLine.bind(view) : undefined;
  const outline = typeof candidate.outline === 'function' ? candidate.outline.bind(view)
    : () => (candidate.outlineRows?.call(view) ?? []).map((row, index) => ({ key: index, name: row.name, level: row.level }));
  const prevBookmark = optional('prevBookmark');
  const nextBookmark = optional('nextBookmark');
  return {
    supportsOutline,
    supportsBookmark: !!prevBookmark && !!nextBookmark,
    supportsGoto: typeof candidate.openGotoBar === 'function' || !!goToLine,
    supportsReplace: typeof candidate.openReplace === 'function' || typeof candidate.runFormat === 'function',
    prevBookmark,
    nextBookmark,
    openGotoBar: typeof candidate.openGotoBar === 'function' ? candidate.openGotoBar.bind(view) : undefined,
    goToLine,
    openReplace: typeof candidate.openReplace === 'function' ? candidate.openReplace.bind(view) : undefined,
    navigation: {
      openFindBar: candidate.openFindBar.bind(view),
      findStep: candidate.findStep.bind(view),
      outline,
      revealOutline: typeof candidate.revealOutline === 'function' ? candidate.revealOutline.bind(view) : () => {},
      get onCurrent() { return candidate.onCurrent; },
      set onCurrent(value) { candidate.onCurrent = value; },
      get onNavigationChange() { return candidate.onNavigationChange; },
      set onNavigationChange(value) { candidate.onNavigationChange = value; },
    },
  };
}