/**
 * 侧栏宿主接线：文件树 / 大纲 / 最近与收藏 / 命令面板文件来源（侧栏控件本体在 shell/sidebar.ts）。
 * - 大纲：按当前视图的 ReaderNavigation 接口取层级（PM 面直接读同一份 PM 文档的标题树），文档变更节流重绘，
 *   当前项随滚动高亮，点击按形态落到源码行 / 渲染锚点；代码符号大纲走 panels 懒加载。
 * - 文件树：根由目录跟随决定（syncTreeRootToActive / syncTreeToFile 写 localRoot），本模块只负责重建与活动文件高亮。
 * - 最近/收藏：与文件菜单「最近打开 ▸」同源（刷新后重新注册动作）。
 * 依赖方向：app → sidebar-host → shell/sidebar、file-tree、shell/outline；不 import 其它壳层模块。状态一律经 ctx 注入的活绑定。
 */
import { FileTree, type TreeRoot } from '../file-tree/tree';
import { favoritesGroupAdd, favoritesGroupRemove, favoritesList, favoritesMove, favoritesToggle, recentClear, recentList, recentRemove, watchDirs, type FavGroupView, type FavoritesView, type RecentEntry, type TabState, type Settings } from '../common/ipc';
import { mountOutlineRows } from './outline';
import { dlgConfirm, dlgPrompt, flash, type PaletteFileItem, type PaletteFileSource, type CtxMenuItem, type ActionRegistry } from './chrome';
import { SidebarCtl, type RecentItem, type SidebarOpts } from './sidebar';
import { errorText, t as $t, tf as $tf } from '../common/i18n';
import { isRealFilePath } from '../common/paths';
import { snapshotDocument } from '../common/snapshot';
import { readerNavigationOf, type ReaderOutlineEntry } from './reader-navigation';
import type { MarkdownSurface as MarkdownSurfaceT } from '../markdown-view/pm/view';
import type { TextView as TextViewT } from '../text-view/view';
import type { EditView as EditViewT } from '../text-view/edit';
import type { CsvView as CsvViewT } from '../csv-view/table';
import type { CompareView as CompareViewT } from '../compare-view/view';
import type { ImageView as ImageViewT } from '../image-view/view';
import type { PdfView } from '../pdf-view/view';
import type { RichDocxView as RichDocxViewT } from '../docx-rich/view';
import type { ViewMode } from '../common/mode';
import { TabStore } from '../common/state';

// ---- ctx 类型（依据 app.ts 的注入字面量生成，成员随拆分自动更新；改名/收窄请改 app.ts 的绑定）----
export interface SidebarHostCtx {
  EditView: import('./view-modules').ViewModules['EditView'];
  OUTLINE_LANGS: Set<string>;
  TextView: import('./view-modules').ViewModules['TextView'];
  activeTab: () => TabState | null;
  currentEncoding: (path: string) => Promise<string>;
  currentMarkdown: MarkdownSurfaceT | undefined;
  currentView: TextViewT | EditViewT | CsvViewT | CompareViewT | ImageViewT | PdfView | RichDocxViewT | null;
  ensurePanels: typeof import('./view-modules').ensurePanels;
  explicitRoot: boolean;
  localRoot: string | null;
  menu: (items: CtxMenuItem[], x: number, y: number) => HTMLElement;
  modeOf: (tab: TabState) => ViewMode;
  openPath: (path: string, line?: number, isDir?: boolean, opts?: { syncTree?: boolean }) => Promise<void>;
  recentMenuCache: Array<{ path: string; isDir: boolean }>;
  reg: ActionRegistry;
  registerRecentActions: () => void;
  settings: Settings;
  /** 经壳层写入口落盘：设置文件读取失败的本会话不落盘（直接调 ipc 会绕过这道守卫，把真实设置覆盖成默认值） */
  settingsSave: () => void;
  sidebarCtl: SidebarCtl;
  sidebarEl: HTMLElement;
  sidebarVisible: boolean;
  store: TabStore;
  tree: FileTree | null;
  treeDirMenu: (path: string, x: number, y: number) => void;
  treeBlankMenu: (x: number, y: number) => void;
  promptCreate: (dir: string, isDir: boolean) => void;
  treeMenu: (path: string, x: number, y: number, sel?: string[]) => void;
  /** 头部 ↑ 按钮此刻的动作：关闭显式打开的文件夹 / 返回上级 / 隐藏 */
  upRootMode: () => 'close' | 'up' | 'none';
  /** 执行 ↑：在打开文件夹的根上关闭它，否则上行 */
  upTreeRoot: () => void;
}
// ---- ctx 类型结束 ----
const MAX_WATCH_DIRS = 16;

/** 最近 / 收藏列表返回体的形状诊断：刷新在启动、打开、保存、聚焦时都会触发，同一个坏形状只记一次，不刷屏。 */
const reportedListShapes = new Set<string>();
function reportListShape(list: 'recents' | 'favorites', shape: string): void {
  const key = `${list}:${shape}`;
  if (reportedListShapes.has(key)) return;
  reportedListShapes.add(key);
  console.warn('list_shape', key);
}

/** favorites_list 返回体的运行时形状归一化（契约 `{ items, groups }`）。后端异常或替身失配时可能拿到
 *  数组 / null / 缺字段：整体不符归一成安全空集，单条残缺只剪掉坏条目；侧栏保持可用（空态），
 *  不让一次刷新拖垮启动。 */
export function normalizeFavorites(raw: unknown): FavoritesView {
  const kind = (value: unknown): string => (Array.isArray(value) ? 'array' : value === null ? 'null' : typeof value);
  const isEntry = (value: unknown): value is RecentEntry => {
    if (!value || typeof value !== 'object') return false;
    const { path, isDir } = value as Record<string, unknown>;
    return typeof path === 'string' && typeof isDir === 'boolean';
  };
  const isGroup = (value: unknown): value is FavGroupView => {
    if (!value || typeof value !== 'object') return false;
    const { name, items } = value as Record<string, unknown>;
    return typeof name === 'string' && Array.isArray(items);
  };
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    reportListShape('favorites', `root:${kind(raw)}`);
    return { items: [], groups: [] };
  }
  const { items, groups } = raw as Partial<FavoritesView>;
  if (!Array.isArray(items) || !Array.isArray(groups)) {
    reportListShape('favorites', `items:${kind(items)} groups:${kind(groups)}`);
    return { items: [], groups: [] };
  }
  const safeItems = items.filter(isEntry);
  const safeGroups = groups.filter(isGroup).map(group => ({ name: group.name, items: group.items.filter(isEntry) }));
  const memberCount = (list: readonly { items: readonly unknown[] }[]): number =>
    list.reduce((sum, group) => sum + group.items.length, 0);
  const pruned = safeItems.length !== items.length || safeGroups.length !== groups.length
    || memberCount(safeGroups) !== memberCount(groups);
  if (pruned) reportListShape('favorites', 'malformed-entries');
  // 契约形状原样使用；只有剪掉过坏条目才换新数组
  return pruned ? { items: safeItems, groups: safeGroups } : { items, groups };
}

export function createSidebarHost(ctx: SidebarHostCtx) {
  const outlineAvailable = () => {
    const reader = readerNavigationOf(ctx.currentView);
    if (reader?.supportsOutline) return true;
    const tab = ctx.activeTab();
    return !!tab && tab.route === 'text' && !!tab.language && ctx.OUTLINE_LANGS.has(tab.language);
  };
  let readerOutlineEntries: ReaderOutlineEntry[] = [];
  let outlineList: ReturnType<typeof mountOutlineRows> | null = null;
  let outlineRequest = 0;
  // Pass 1：指纹门控（doc.length + EditView 内容修订号）替代文档对象同一性比对——
  // 纯光标/选区变化（文档未变）不触发重解析；修订号来自 edit.ts docVer，内容每变必增
  let outlineFingerprint = '';
  let outlineTimer: ReturnType<typeof setTimeout> | undefined;
  let pmOutlineTimer: ReturnType<typeof setTimeout> | undefined;
  /** 文件树重建代际：新一代接管后旧结果直接弃置，避免闪烁与展开态被覆盖 */
  let treeGen = 0;
  /** 当前树实例的世代：侧栏重建已换掉实例后，旧树迟到的展开回调不再改写监听集合 */
  let liveTreeGen = 0;
  /** 上一次已声明的目录监听集合（空串 = 未声明/已释放） */
  let watchSetKey = '';
  let watchedExpanded: string[] = [];
  let sidebarObserver: MutationObserver | null = null;
  // 最近 / 收藏的写操作统一收口：失败要提示并照样刷新（否则点击没反应、星标停在旧状态）
  const writeRecents = (op: Promise<unknown>): void => {
    void op.then(() => void refreshRecents()).catch(err => { flash(errorText(err)); void refreshRecents(); });
  };

  const sidebarOpts: SidebarOpts = {
    outlineAvailable,
    renderOutline: host => void renderOutlineInto(host),
    onOpenPath: (path, isDir) => void ctx.openPath(path, undefined, isDir),
    // 返回上级 / 关闭文件夹：树根为显式打开的文件夹时关闭它，在其子目录时上行为父目录
    onUpRoot: () => ctx.upTreeRoot(),
    onHide: () => ctx.reg.run('view.toggleTree'),
    onRemoveRecents: paths => {
      writeRecents(recentRemove(paths));
    },
    onClearRecents: () => {
      void dlgConfirm($t('rec.clearConfirm')).then(ok => {
        if (ok) writeRecents(recentClear());
      });
    },
    onToggleFavorite: path => {
      writeRecents(favoritesToggle(path));
    },
    onFavoriteCurrent: () => {
      const t = ctx.activeTab();
      if (!t || !isRealFilePath(t.path)) {
        flash($t('msg.noLocalFile'));
        return;
      }
      void favoritesToggle(t.path).then(() => void refreshRecents());
    },
    onAddGroup: name => {
      writeRecents(favoritesGroupAdd(name));
    },
    onRemoveGroup: name => {
      writeRecents(favoritesGroupRemove(name));
    },
    onMoveFavorite: (path, group) => {
      writeRecents(favoritesMove(path, group));
    },
    showMenu: (items, x, y) => ctx.menu(items, x, y),
    promptText: msg => dlgPrompt(msg),
  };
  let favCache: RecentItem[] = [];
  let recentCache: RecentItem[] = [];

  function scheduleBufferOutline(): void {
    const language = ctx.activeTab()?.language;
    if (!(ctx.currentView instanceof ctx.EditView) || !language || !ctx.OUTLINE_LANGS.has(language) || !ctx.sidebarCtl?.isOutlineShown()) return;
    const doc = ctx.currentView.view?.state.doc;
    if (!doc) return;
    const fp = `${doc.length}#${ctx.currentView.contentRevision()}`;
    if (fp === outlineFingerprint) return; // 内容未变（仅光标移动）：跳过重解析
    outlineFingerprint = fp;
    if (outlineTimer) clearTimeout(outlineTimer);
    outlineTimer = setTimeout(() => {
      outlineTimer = undefined;
      if (ctx.sidebarCtl.isOutlineShown()) void renderOutlineInto(ctx.sidebarCtl.outlineHostEl);
    }, 300);
  }
  async function renderOutlineInto(host: HTMLElement): Promise<void> {
    const request = ++outlineRequest;
    outlineList?.dispose(); outlineList = null;
    const scroller = host.closest<HTMLElement>('.sidebar-body') ?? host;
    const keepScroll = host.dataset.path === ctx.activeTab()?.path ? scroller.scrollTop : 0;
    host.dataset.path = ctx.activeTab()?.path ?? '';
    host.innerHTML = '';
    const tab = ctx.activeTab();
    if (!tab || !outlineAvailable()) return;
    host.className = 'sym-list';
    const reader = readerNavigationOf(ctx.currentView);
    if (reader?.supportsOutline) {
      const owner = ctx.currentView;
      const navigation = reader.navigation;
      readerOutlineEntries = navigation.outline();
      if (!readerOutlineEntries.length) {
        host.textContent = ctx.activeTab()?.route === 'prose' ? $t('prose.emptyOutline') : $t('outline.empty');
      } else {
        outlineList = mountOutlineRows(host, readerOutlineEntries.map((entry, index) => ({
          line: index + 1, name: entry.name, level: entry.level, showLine: false,
        })), index => {
          const entry = readerOutlineEntries[index];
          if (entry) navigation.revealOutline(entry.key);
        });
      }
      navigation.onNavigationChange = () => {
        if (ctx.currentView === owner && ctx.activeTab() === tab && ctx.sidebarCtl?.isOutlineShown()) void renderOutlineInto(ctx.sidebarCtl.outlineHostEl);
      };
      navigation.onCurrent = key => {
        if (ctx.currentView !== owner) return;
        const index = readerOutlineEntries.findIndex(entry => entry.key === key);
        if (index >= 0) updateOutlineCur(index + 1);
      };
      scroller.scrollTop = keepScroll;
      return;
    }
    // PM 两形态（渲染预览/即时渲染）：标题树直接取自同一份 PM 文档（与查找同一口径），
    // 不另读磁盘、不另起解析器；点击按序号滚到对应标题，当前项随滚动高亮（见 syncPmOutlineCurrent）。
    if (ctx.currentMarkdown && ctx.currentMarkdown.path === tab.path) {
      const heads = ctx.currentMarkdown.headings();
      host.textContent = '';
      if (heads.length === 0) {
        host.textContent = $t('outline.empty');
        return;
      }
      outlineList = mountOutlineRows(host, heads.map((heading, index) => ({ line: index + 1, name: heading.text, level: heading.level, showLine: false })),
        index => { if (ctx.currentMarkdown?.path === tab.path) ctx.currentMarkdown.scrollToHeading(index); });
      scroller.scrollTop = keepScroll;
      syncPmOutlineCurrent();
      return;
    }
    host.textContent = $t('outline.parsing');
    try {
      // 符号行形状：line/name 必有；Markdown 标题带 H<级> 的 kind
      let syms: Array<{ line: number; name: string; kind: string }>;
      if (tab.language === 'Markdown' && ctx.currentView instanceof ctx.EditView && ctx.currentView.view.state.doc.lines <= 5000) {
        // 源码态 Markdown 大纲：与 PM 文档同一份 markdown-it 解析口径（含 Setext 标题）；沿用的 ≤5000 行直读缓冲，
        // 更大文件退回下方磁盘路径（避免每次编辑全树解析）。PM 解析器按需动态加载——壳层静态图不含 ProseMirror。
        const doc = ctx.currentView.view.state.doc;
        outlineFingerprint = `${doc.length}#${ctx.currentView.contentRevision()}`;
        const text = await snapshotDocument(doc); // Pass 1：分段取，同下
        if (!(ctx.currentView instanceof ctx.EditView) || ctx.currentView.view.state.doc !== doc) return;
        const { sourceHeadings } = await import('../markdown-view/pm/navigation');
        syms = sourceHeadings(text).map(h => ({ line: h.line, name: h.plain, kind: `H${h.level}` }));
      } else if (ctx.currentView instanceof ctx.EditView && ctx.currentView.view.state.doc.lines <= 5000) {
        // 代码大纲读未保存缓冲（≤5000 行直读；更大文件退回磁盘路径，避免每次编辑全树解析）
        const doc = ctx.currentView.view.state.doc;
        outlineFingerprint = `${doc.length}#${ctx.currentView.contentRevision()}`;
        const text = await snapshotDocument(doc); // Pass 1：分段取，同上
        if (!(ctx.currentView instanceof ctx.EditView) || ctx.currentView.view.state.doc !== doc) return;
        const panels: typeof import('./panels') = await ctx.ensurePanels(); // 面板模块与当前语言语法包均按需加载
        syms = await panels.symbolsFromTextAsync(text, tab.language!);
      } else {
        const panels: typeof import('./panels') = await ctx.ensurePanels();
        syms = await panels.extractSymbols(tab.path, tab.language!, await ctx.currentEncoding(tab.path));
      }
      if (request !== outlineRequest || ctx.activeTab()?.path !== tab.path) return;
      host.innerHTML = '';
      if (syms.length === 0) {
        host.textContent = $t('outline.none');
        return;
      }
      const isMdOutline = tab.language === 'Markdown';
      outlineList = mountOutlineRows(host, syms.map(s => ({ line: s.line, name: s.name, level: isMdOutline && /^H[1-6]$/.test(s.kind) ? Number(s.kind.slice(1)) : undefined, showLine: !isMdOutline })), i => outlineJump(syms[i]!.line));
      scroller.scrollTop = keepScroll;
    } catch (err) {
      if (request !== outlineRequest || ctx.activeTab()?.path !== tab.path) return;
      host.textContent = $tf('outline.fail', errorText(err));
    }
  }
  /** 大纲当前项常亮：光标/点击所在行落在哪个符号区间，就高亮哪个符号 */
  function updateOutlineCur(line: number): void {
    if (!ctx.sidebarCtl.isOutlineShown()) return;
    if (outlineList) { outlineList.setCurrent(line); return; }
    const host: HTMLElement = ctx.sidebarCtl.outlineHostEl;
    const items = Array.from(host.querySelectorAll<HTMLElement>('.sym-item[data-line]'));
    let hit: HTMLElement | null = null;
    for (const it of items) {
      if (Number(it.dataset.line) <= line) hit = it;
    }
    const curKey = hit ? (hit.dataset.line ?? '') : '';
    if (host.dataset.curLine === curKey) return; // 未变不重绘
    host.dataset.curLine = curKey;
    items.forEach(it => it.classList.toggle('cur', it === hit));
  }
  /** PM 面的「当前标题」= 视口顶之前最近的标题（行号即标题序号 + 1，与大纲行坐标一致）。 */
  function syncPmOutlineCurrent(): void {
    if (!ctx.sidebarCtl?.isOutlineShown() || !outlineList) return;
    const tab = ctx.activeTab();
    if (!tab || ctx.currentMarkdown?.path !== tab.path) return;
    updateOutlineCur(ctx.currentMarkdown.currentHeadingIndex() + 1);
  }
  /** PM 文档变更后节流重绘大纲（新增/删除/修改标题即时反映；光标移动不触发）。 */
  function schedulePmOutline(path: string): void {
    if (!ctx.sidebarCtl?.isOutlineShown() || ctx.activeTab()?.path !== path) return;
    if (pmOutlineTimer) clearTimeout(pmOutlineTimer);
    pmOutlineTimer = setTimeout(() => {
      pmOutlineTimer = undefined;
      if (ctx.sidebarCtl?.isOutlineShown() && ctx.activeTab()?.path === path && ctx.currentMarkdown?.path === path) {
        void renderOutlineInto(ctx.sidebarCtl.outlineHostEl);
      }
    }, 300);
  }
  /** 大纲点击跳转：源码编辑面落到源码行、流式查看面轮询等待挂载后定位。
   *  PM 两形态（渲染预览/即时渲染）的大纲行在 renderOutlineInto 里直接绑定 scrollToHeading，不经这里。 */
  function outlineJump(line: number): void {
    updateOutlineCur(line);
    const tab = ctx.activeTab();
    if (!tab) return;
    const mode = ctx.modeOf(tab);
    if (mode === 'edit') {
      // 编辑缓冲行号与源码行一致（打开即整读）
      if (ctx.currentView instanceof ctx.EditView && ctx.currentView.view) {
        ctx.currentView.goToLine(line);
      }
      return;
    }
    // 源码：TextView 可能仍在挂载（异步），轮询等待后定位
    const t0 = Date.now();
    const tryGo = (): void => {
      if (ctx.currentView instanceof ctx.TextView) void ctx.currentView.goToLine(line, undefined, true);
      else if (Date.now() - t0 < 1500) setTimeout(tryGo, 100);
    };
    tryGo();
  }
  async function refreshRecents(): Promise<void> {
    try {
      const [recentListRaw, favoritesRaw] = await Promise.all([recentList(), favoritesList()]);
      const favs = normalizeFavorites(favoritesRaw);
      // 最近列表同为契约形状兜底：非数组按空处理（侧栏显示空态，而不是在 map 上抛错）
      if (!Array.isArray(recentListRaw)) reportListShape('recents', `root:${typeof recentListRaw}`);
      const recentItems: RecentItem[] = (Array.isArray(recentListRaw) ? recentListRaw : []).map(r => ({ path: r.path, isDir: r.isDir }));
      const favFlat: RecentItem[] = [
        ...favs.items.map(f => ({ path: f.path, isDir: f.isDir })),
        ...favs.groups.flatMap(g => g.items.map(f => ({ path: f.path, isDir: f.isDir }))),
      ];
      const favPaths = new Set(favFlat.map(f => f.path));
      ctx.sidebarCtl.setRecentData(recentItems, favPaths);
      ctx.sidebarCtl.setFavData(
        favs.items.map(f => ({ path: f.path, isDir: f.isDir })),
        favs.groups.map(g => ({ name: g.name, items: g.items.map(f => ({ path: f.path, isDir: f.isDir })) }))
      );
      recentCache = recentItems;
      favCache = favFlat;
      ctx.recentMenuCache = recentItems.filter(r => isRealFilePath(r.path));
      ctx.registerRecentActions();
      // 空态为纯空白（无最近列表），数据就位不再需要强制重渲染空态
    } catch (err) {
      // 不打扰，但留痕：否则「最近 / 收藏」空着却查不到原因
      console.warn('recents_load', String(err));
    }
  }
  /** 命令面板文件搜索来源：打开的标签 + 收藏 + 最近（不做全盘扫描，避免性能红线） */
  function paletteFileSource(): PaletteFileSource {
    const base = (p: string): string => p.replace(/\\/g, '/').split('/').pop() ?? p;
    const dir = (p: string): string => {
      const s = p.replace(/\\/g, '/').split('/');
      s.pop();
      return s.join('/');
    };
    const pseudo = (p: string): boolean => !isRealFilePath(p);
    return {
      items: () => {
        const out: PaletteFileItem[] = [];
        const seen = new Set<string>();
        const push = (path: string, isDir?: boolean): void => {
          if (!path || pseudo(path) || seen.has(path)) return;
          seen.add(path);
          out.push({ path, label: base(path), sub: dir(path), isDir });
        };
        for (const t of ctx.store.tabs) push(t.path);
        for (const f of favCache) push(f.path, f.isDir);
        for (const r of recentCache) push(r.path, r.isDir);
        return out;
      },
      open: (path, isDir) => void ctx.openPath(path, undefined, isDir),
    };
  }
  /** 侧栏可见且未折叠：不可见时释放目录监听句柄 */
  function treeVisible(): boolean {
    return ctx.sidebarVisible && !ctx.sidebarEl.classList.contains('collapsed');
  }

  /** 声明式同步目录监听集合（根 + 已展开目录，上限 16；不可见/无根传空释放） */
  function syncWatchSet(): void {
    const root = ctx.localRoot;
    const dirs = ctx.tree && treeVisible() && root
      ? (watchedExpanded.length ? watchedExpanded : [root]).slice(0, MAX_WATCH_DIRS)
      : [];
    const key = dirs.join('\u0000');
    if (key === watchSetKey) return;
    const previous = watchSetKey;
    watchSetKey = key;
    void watchDirs(dirs).catch(err => {
      if (watchSetKey === key) watchSetKey = previous;
      console.warn('watch_dirs', String(err));
    });
  }

  /** 定向刷新：后端 ziedit://dir-changed 推送的目录只做局部重读 */
  function refreshDirs(dirs: string[]): void {
    if (!ctx.tree || !treeVisible() || !dirs.length) return;
    // 壳层测试替身只实现渲染接口；真实 FileTree 恒有 refreshDirs
    if (typeof ctx.tree.refreshDirs !== 'function') return;
    void ctx.tree.refreshDirs(dirs).catch(err => console.warn('tree_refresh_dirs', String(err)));
  }

  /** 窗口获焦兜底（网络盘等无事件场景）：只刷新当前根，不重建整棵树 */
  function refreshOnFocus(): void {
    if (!ctx.localRoot) return;
    refreshDirs([ctx.localRoot]);
  }

  function dispose(): void {
    sidebarObserver?.disconnect();
    sidebarObserver = null;
    watchedExpanded = [];
    watchSetKey = '\u0000disposed';
    void watchDirs([]).catch(() => undefined);
  }

  /** 侧栏装配（语言切换时就地重建：SidebarCtl 构造即清空宿主并按新语言重建全部文案） */
  function mountSidebar(): void {
    treeGen++; // 侧栏重建：在途 rebuild 结果作废
    liveTreeGen++; // 旧树实例作废：它迟到的展开回调不再写入监听集合
    watchedExpanded = [];
    ctx.sidebarCtl = new SidebarCtl(ctx.sidebarEl, sidebarOpts);
    ctx.sidebarEl.style.display = ctx.sidebarVisible ? '' : 'none';
    (document.getElementById('sbResize') as HTMLElement).style.display = ctx.sidebarVisible ? '' : 'none';
    ctx.tree = null; // 旧文件树宿主随侧栏一并移除，交由 rebuildTree 重挂
    if (!sidebarObserver && typeof MutationObserver !== 'undefined') {
      sidebarObserver = new MutationObserver(() => syncWatchSet());
      sidebarObserver.observe(ctx.sidebarEl, { attributes: true, attributeFilter: ['style', 'class'] });
    }
    syncWatchSet();
  }

  async function rebuildTree(): Promise<void> {
    const gen = ++treeGen;
    watchedExpanded = [];
    // 无本地根时空态提示
    const roots: TreeRoot[] = ctx.localRoot
      ? [{ label: ctx.localRoot.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || ctx.localRoot, path: ctx.localRoot }]
      : [];
    // 头部 ↑ 的可见性与文案随动作切换：打开文件夹的根上是「关闭文件夹」，子目录上是「返回上级文件夹」
    if (ctx.sidebarCtl) ctx.sidebarCtl.setUpRootMode(ctx.upRootMode());
    // 目录默认收起：任何自动流程（跟随当前文件、形态切换、重建）都不替用户展开，根与子目录只在手动点击时打开
    const expandRoots = false;
    if (ctx.tree) {
      await ctx.tree.refresh(roots, { expandRoots });
    } else {
      const ownerGen = ++liveTreeGen;
      ctx.tree = new FileTree(ctx.sidebarCtl.filesHost, roots, {
        onOpenFile: path => void ctx.openPath(path),
        onOpenPath: (path, isDir) => void ctx.openPath(path, undefined, isDir),
        onContextFile: (path, x, y, sel) => ctx.treeMenu(path, x, y, sel),
        onContextDir: (path, x, y) => ctx.treeDirMenu(path, x, y),
        onContextBlank: (x, y) => ctx.treeBlankMenu(x, y),
        onCreateHere: (path, isDir) => ctx.promptCreate(path, isDir),
        onNotify: message => flash(message),
        onOpenFolder: () => ctx.reg.run('file.openFolder'),
        onShowAllChange: showAll => {
          if (ctx.settings.fileTreeShowAll === showAll) return;
          ctx.settings.fileTreeShowAll = showAll;
          // 与设置面板同一条落盘路径（凭据永不写入、读取失败的会话被拦下并提示）
          ctx.settingsSave();
        },
        onExpansionChange: dirs => {
          if (ownerGen !== liveTreeGen) return; // 侧栏已换树：旧实例的迟到回调不改写监听集合
          watchedExpanded = dirs;
          syncWatchSet();
        },
      }, { expandRoots, showAllFiles: ctx.settings.fileTreeShowAll === true });
      await ctx.tree.render();
    }
    if (gen !== treeGen) return; // 新一代重建已接管：旧结果不再触碰 DOM/高亮
    // 只记录活动文件，不定位展开：用户收起的目录不会因切换标签或形态而被重新打开
    ctx.tree.setActive(ctx.activeTab()?.path ?? null);
    syncWatchSet();
  }

  return {
    scheduleBufferOutline, renderOutlineInto, updateOutlineCur, syncPmOutlineCurrent, schedulePmOutline, outlineJump,
    refreshRecents, paletteFileSource, mountSidebar, rebuildTree, refreshDirs, refreshOnFocus, syncWatchSet, dispose,
  };
}
