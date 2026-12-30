// TabStore —— 标签页状态机（纯逻辑，持久化经构造注入，便于单测）
// 重复打开激活已有标签；会话序列化/恢复
import type { MarkdownTabMode, SessionState, TabState } from './ipc';
import { isConflictCompare } from './paths';

export function restoreMarkdownTabMode(value: unknown): MarkdownTabMode | undefined {
  if (value === 'split') return 'edit';
  return value === 'edit' || value === 'md' || value === 'wysiwyg' ? value : undefined;
}

declare module './ipc' {
  interface TabState {
    /** 草稿正文随会话保存；真实文件不保存正文。 */
    draftContent?: string;
    /** 用户经视图菜单显式选择的路由：重开/自动写入（回退、
     *  探测刷新）不得覆盖；随会话持久化。 */
    routeLocked?: boolean;
    /** 内存标记（不持久化）：会话恢复时正文超 10MB 编辑上限的草稿。
     *  正文原样保留（唯一副本，置空会被后续会话保存覆盖丢失），
     *  标签只读挂载——编辑缓冲 10MB 上限保护不弱化。 */
    oversizedDraft?: boolean;
  }
}

export type OpenResult = 'new' | 'activated';

/** 路径归一化：统一分隔符，避免树（反斜杠）与旧会话（混合）判定为不同文件 */
function normalizePath(p: string): string {
  if (/^[A-Za-z]:[\\/]/.test(p)) return p.replace(/\//g, '\\');
  return p;
}

export class TabStore {
  tabs: TabState[] = [];
  activeIndex = 0;
  private saveHandler?: (s: SessionState) => void;
  private notifyChanged?: () => void;
  private beforeActiveChange?: () => boolean;
  private notice?: (info: { oversizedDrafts: number }) => void;

  constructor(opts?: { onSave?: (s: SessionState) => void; onChanged?: () => void; beforeActiveChange?: () => boolean; onNotice?: (info: { oversizedDrafts: number }) => void }) {
    this.saveHandler = opts?.onSave;
    this.notifyChanged = opts?.onChanged;
    this.beforeActiveChange = opts?.beforeActiveChange;
    this.notice = opts?.onNotice;
  }

  /** 打开（或激活已存在）标签 ——-。
   *  null = 决策挂起（shell 层把它包装为「离开 IR 的三键确认」入口：确认未定时不得变更状态）。 */
  open(tab: TabState): OpenResult | null {
    const path = normalizePath(tab.path);
    tab = { ...tab, path };
    const mdMode = tab.language === 'Markdown' ? restoreMarkdownTabMode(tab.mdMode) : undefined;
    if (mdMode === undefined) delete tab.mdMode;
    else tab.mdMode = mdMode;
    const existing = this.tabs.findIndex(t => t.path === path);
    if (existing !== this.activeIndex && this.active() && this.beforeActiveChange?.() === false) return null;
    if (existing >= 0) {
      const t = this.tabs[existing];
      //  缺陷修复：激活已存在标签时以**本次打开的探测路由**刷新——否则富预览
      // 一次回退（或旧会话污染）写入的 route 永久压过「Word 默认富预览」。
      // 路由变化才重置滚动（同路由激活保持位置）；语言不动（草稿格式切换走 setTabLanguage）。
      //  用户显式锁定（routeLocked）的路由不被探测刷新——不能无条件
      //  覆盖，否则用户选定的 text 投影重开即回 rich 且滚动清零。
      if (t.route !== tab.route && !t.routeLocked) {
        if (existing === this.activeIndex && this.beforeActiveChange?.() === false) return null;
        t.route = tab.route;
        t.scroll = 0;
      }
      this.activeIndex = existing;
      this.emit();
      return 'activated';
    }
    this.tabs.push(tab);
    this.activeIndex = this.tabs.length - 1;
    this.emit();
    return 'new';
  }

  /** 后台登记一个标签：只进标签栏，不改变激活标签、不触发视图切换。
   *  对比视图向尚未打开的目标取回差异时用它：走 `open()` 会把目标标签激活，壳层随即同步销毁并重建
   *  对比视图（从磁盘重新读两侧文件），取回后的基准刷新落在已销毁的实例上，再次取回就会按错位行号写入。 */
  openInBackground(tab: TabState): void {
    const path = normalizePath(tab.path);
    if (this.tabs.some(t => t.path === path)) return;
    tab = { ...tab, path };
    const mdMode = tab.language === 'Markdown' ? restoreMarkdownTabMode(tab.mdMode) : undefined;
    if (mdMode === undefined) delete tab.mdMode;
    else tab.mdMode = mdMode;
    this.tabs.push(tab);
    this.emit();
  }

  close(index: number): void {
    if (index < 0 || index >= this.tabs.length) return;
    const path = this.tabs[index]?.path;
    this.tabs.splice(index, 1);
    if (path) this.onClosed?.(path);
    if (this.tabs.length === 0) {
      this.activeIndex = 0;
    } else if (this.activeIndex >= this.tabs.length) {
      this.activeIndex = this.tabs.length - 1;
    } else if (index < this.activeIndex) {
      this.activeIndex -= 1;
    }
    this.emit();
  }

  onClosed?: (path: string) => void;

  /** 按 path 关闭（Z2-31）：关闭守卫的确认是异步对话框，期间标签数组可能变动——
   *  确认时按 path 重解索引，保证「确认谁关谁」；path 已不在（被其它路径关闭）则空操作。 */
  closeByPath(path: string): boolean {
    const i = this.tabs.findIndex(t => t.path === path);
    if (i < 0) return false;
    this.close(i);
    return true;
  }

  activate(index: number): void {
    if (index >= 0 && index < this.tabs.length && index !== this.activeIndex) {
      if (this.beforeActiveChange?.() === false) return;
      this.activeIndex = index;
      this.emit();
    }
  }

  active(): TabState | null {
    return this.tabs[this.activeIndex] ?? null;
  }

  /** 模式切换由路由层更新视图，这里只持久化用户的选择。 */
  setMarkdownMode(path: string, mode: MarkdownTabMode | undefined): void {
    const tab = this.tabs.find(item => item.path === normalizePath(path));
    if (tab?.language !== 'Markdown' || tab.mdMode === mode) return;
    if (mode === undefined) delete tab.mdMode;
    else tab.mdMode = mode;
    this.saveHandler?.(this.session());
  }

  /** 更新标签滚动位置：只触发持久化，不触发界面重渲染 */
  setScroll(path: string, scroll: number): void {
    const t = this.tabs.find(t => t.path === path);
    if (t && t.scroll !== scroll) {
      t.scroll = scroll;
      this.saveHandler?.(this.session());
    }
  }

  /** 软换行随会话保存（按标签记忆）：只触发持久化，不触发界面重渲染 */
  setWrap(path: string, on: boolean): void {
    const t = this.tabs.find(t => t.path === normalizePath(path));
    if (!t || t.wrap === (on || undefined)) return;
    if (on) t.wrap = true;
    else delete t.wrap;
    this.saveHandler?.(this.session());
  }

  /** 视图路由强制切换（菜单/工具栏"文本/图片"）：路由变更触发重渲染。
   *  opts.lock = 用户显式选择（视图菜单）：写入并标记 routeLocked，且不受既有
   *  锁限制；无 opts = 自动写入（富预览回退等）——已锁定的路由让位不写。 */
  setRoute(path: string, route: TabState['route'], opts?: { lock?: boolean }): void {
    const t = this.tabs.find(t => t.path === normalizePath(path));
    if (!t) return;
    if (t.routeLocked && !opts?.lock) return;
    if (t.route !== route && t === this.active() && this.beforeActiveChange?.() === false) return;
    // 锁先落状态再持久化：emit() 不能发生在写锁之前，否则会话快照里没有 routeLocked；
    // 路由未变时也不触发任何持久化（与路由判决同一口径）
    const newlyLocked = opts?.lock === true && t.routeLocked !== true;
    if (newlyLocked) t.routeLocked = true;
    if (t.route !== route) {
      t.route = route;
      t.scroll = 0;
      this.emit();
    } else if (newlyLocked) {
      this.saveHandler?.(this.session()); // 仅锁状态变化：免重渲染，直接存盘
    }
  }

  /** 更新标签语言；草稿格式切换会触发重渲染，自动与空值归一为无语言。 */
  setTabLanguage(path: string, language: string | null): void {
    const t = this.tabs.find(t => t.path === normalizePath(path));
    const next = !language || language === 'auto' ? null : language;
    if (t && t.language !== next) {
      if (t === this.active() && this.beforeActiveChange?.() === false) return;
      t.language = next;
      if (next !== 'Markdown') delete t.mdMode;
      this.emit();
    }
  }

  /** 标签拖拽排序：移动后保持激活标签跟随 */
  move(from: number, to: number): void {
    if (from === to || from < 0 || to < 0 || from >= this.tabs.length || to >= this.tabs.length) return;
    const active = this.active();
    const [t] = this.tabs.splice(from, 1);
    this.tabs.splice(to, 0, t);
    this.activeIndex = active ? Math.max(0, this.tabs.indexOf(active)) : 0;
    this.emit();
  }

  /** 文件/目录改名后迁移已打开标签，保留标签身份、顺序和状态。
   *  目录改名用前缀；单文件改名必须 exact，避免 `notes` 误迁 `notes\child.txt`。 */
  renamePath(from: string, to: string, exact = false): void {
    from = normalizePath(from);
    to = normalizePath(to);
    for (const tab of this.tabs) {
      if (tab.path === from || (!exact && (tab.path.startsWith(from + '\\') || tab.path.startsWith(from + '/')))) {
        tab.path = to + tab.path.slice(from.length);
      }
    }
    this.emit();
  }

  session(): SessionState {
    const tabs = this.tabs.filter(t => !isConflictCompare(t.path));
    const active = this.active();
    const activeIndex = !active ? 0
      : isConflictCompare(active.path) ? Math.max(0, Math.min(this.activeIndex, tabs.length - 1))
      : tabs.indexOf(active);
    return { tabs: tabs.map(t => ({ ...t })), activeIndex };
  }

  /** 恢复会话 ——-返回恢复的标签数（非法输入恢复 0 个）。
   *「打开的标签列表」不挑路由（图片标签同样保留，否则重启即被
   *  静默丢弃）； 保留 pdf，未知路由值按 text 收编。 */
  restore(s: SessionState | null | undefined): number {
    let oversizedDrafts = 0;
    if (!s || !Array.isArray(s.tabs)) return 0;
    // 冲突对比标签随进程消亡（A 侧内存文本不可重建）：旧会话文件里残留的直接丢弃；
    // 被丢弃的恰是活动标签时，激活位按幸存标签的原始位置重解。
    const kept: Array<{ tab: TabState; active: boolean }> = [];
    s.tabs.forEach((t, i) => {
      if (!t || typeof t.path !== 'string' || typeof t.route !== 'string' || isConflictCompare(t.path)) return;
      kept.push({ tab: t, active: i === s.activeIndex });
    });
    this.tabs = kept.map(({ tab: t }) => {
      const draft = t.path.startsWith('draft://') && typeof t.draftContent === 'string'
        ? t.draftContent : undefined;
      // 草稿正文是未保存内容的唯一副本：恢复不得置空——emit 后的会话保存会把空正文
      // 写回 session.json，原稿即丢。超 10MB 编辑上限时正文**原样保留**（fail-closed，
      // captureDrafts 会继续把原稿写回会话），标签带只读标记挂载——编辑缓冲 10MB
      // 上限的保护不弱化（不可编辑），用户仍可另存/导出取回原文。
      const oversized = draft !== undefined && draft.length > 10 * 1024 * 1024;
      if (oversized) oversizedDrafts += 1;
      const mdMode = t.language === 'Markdown' ? restoreMarkdownTabMode(t.mdMode) : undefined;
      return {
      path: normalizePath(t.path),
      route: t.route === 'image' || t.route === 'pdf' || t.route === 'rich' || t.route === 'slides' || t.route === 'prose' ? t.route : 'text',
      routeLocked: t.routeLocked === true ? true : undefined,
      language: t.language ?? null,
      scroll: typeof t.scroll === 'number' ? t.scroll : 0,
      ...(draft !== undefined ? { draftContent: draft } : {}),
      ...(oversized ? { oversizedDraft: true } : {}),
      ...(mdMode !== undefined ? { mdMode } : {}),
      ...(t.wrap === true ? { wrap: true } : {}),
      // 历史会话里的 bookmarks 字段（书签已退役）在此丢弃：不迁移、不报错、不再写回
      };
    });
    const activeAt = kept.findIndex(k => k.active);
    this.activeIndex = activeAt >= 0
      ? activeAt
      : typeof s.activeIndex === 'number' && s.activeIndex >= 0 && s.activeIndex < this.tabs.length
        ? s.activeIndex
        : 0;
    this.emit();
    if (oversizedDrafts > 0) this.notice?.({ oversizedDrafts });
    return this.tabs.length;
  }

  private emit(): void {
    this.notifyChanged?.();
    this.saveHandler?.(this.session());
  }
}
