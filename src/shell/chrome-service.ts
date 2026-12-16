import { isStreamView, isSourceView, isProseView } from './view-capabilities';
import type { FileTree } from '../file-tree/tree';
import type { ViewMode } from '../common/mode';
import { ENC_TARGETS, csvClose, ooxmlClose, recentClear, textOpenMemoInvalidate, textClose, type TabState } from '../common/ipc';
import type { TextView as TextViewT } from '../text-view/view';
import type { EditView as EditViewT } from '../text-view/edit';
import type { MdFormatCmd } from '../markdown-view/mdformat';
import { buildMenubar, buildToolbar, dlgConfirm, flash, refreshTitlebar, type CtxMenuItem, type MenuDef, type PaletteFileSource, type TitlebarState, type ToolbarSpec } from './chrome';
import type { SidebarCtl } from './sidebar';
import { t as $t, tf as $tf } from '../common/i18n';
import { normLocal, dirOf, isRealFilePath, isVirtualTab, deriveTreeRoot } from '../common/paths';
import { tabDisplayName, tabShownName } from '../common/tab-title';
import { openContextMenu } from './context-menu';
import { ViewParking } from './view-lifecycle';
import { applyViewFontSize, createScrollFrames, textContext, type ScrollFrameSnapshot, type ScrollFrameSource } from './view-capabilities';
import { createStatusbar } from './statusbar';
import { createTabbar } from './tabbar';
import { createShellMenus } from './shell-menus';
import type { ParkedView } from './view-router';
import { createSidebarHost } from './sidebar-host';
import { createRailHost } from './rail-host';
import { createRuler } from './ruler';
import type { ConflictBar } from './conflict-bar';
import type { EditView } from '../text-view/edit';
import { createSourceStatsSource, type MarkdownWordStats } from '../common/text-stats';
import { viewModules as vm, ensureMdCommands, ensurePanels } from './view-modules';
import type { Workbench } from './app';
import { buildMenus } from './menu-layout';

export const isWordOoxmlPath = (p: string): boolean => /\.(docx|docm|dotx|dotm)$/i.test(p);
const shellBridge = (globalThis as { __zieditTest?: Record<string, unknown> }).__zieditTest;

function el(id: string): HTMLElement {
  const e = document.getElementById(id);
  if (!e) throw new Error($tf('err.missingEl', id));
  return e;
}

function fmtDate(ms: number): string {
  const d = new Date(ms);
  const p = (n: number): string => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

const OUTLINE_LANGS = new Set([
  'JavaScript', 'TypeScript', 'Python', 'Rust', 'Markdown', 'JSON', 'YAML', 'C', 'C++', 'Java',
]);

export type ChromeService = ReturnType<typeof createChromeService>;

export function createChromeService(workbench: Workbench) {
  const sidebarEl = el('sidebar');
  const tabbar = el('tabbar');
  const viewarea = el('viewarea');
  const statusbar = el('statusbar');
  const conflictSlot = el('conflictSlot');

  // 标签栏滚轮横滚 + 窗口缩放后刷新溢出按钮
  tabbar.addEventListener(
    'wheel',
    e => {
      if (tabbar.scrollWidth <= tabbar.clientWidth) return;
      if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
        tabbar.scrollLeft += e.deltaY;
        e.preventDefault();
      }
    },
    { passive: false }
  );
  window.addEventListener('resize', () => requestAnimationFrame(refreshTabbarChrome)); // 在场比较视图（差异导航动作的 enabled 判决）
  // 外部修改冲突条：按冲突路径各一份实例，只有活动标签那条挂在编辑器顶部；
  // 冲突对比的冻结内存文本按伪标签保存——A 侧不是磁盘文件，标签关闭即释放。
  const conflictBars = new Map<string, ConflictBar>(); // path → 手动指定高亮语言（'auto'=跟随扩展名，''=纯文本；状态栏语言弹窗）
  // ---- 右轨宿主（右轨为界面自带能力）----
  // 宿主持有右轨容器：谁占有、何时同步、应用哪两个设置都在宿主里；视图只实现 railAdapter() 提供数据。
  // 初值取自已加载的设置：宿主先按默认值建立，设置读入后经 applyMinimapAutoHideShort → railConfigure 写入。
  const railHost = createRailHost(document.getElementById('editorRail'), {
    minimapEnabled: workbench.state.settings.showMinimap !== false,
    autoHideShort: workbench.state.settings.minimapAutoHideShort === true,
  });
  /** 把「缩略图」与「短文档自动收起」两个设置写给宿主：对当前租约立即生效，并被后续每次占有采用。 */
  function railConfigure(): void {
    railHost.configure({
      minimapEnabled: workbench.state.settings.showMinimap !== false,
      autoHideShort: workbench.state.settings.minimapAutoHideShort === true,
    });
  }
  /** 对账入口：只负责选定「当前显示的参与者」——当前视图，缺省取当前 Markdown 渲染面；判定在宿主里。
   *  右轨容器的显隐只由宿主决定（当且仅当被占有时显示），不按路由与形态枚举。 */
  function reconcileRail(): void {
    railHost.reconcile(workbench.state.currentView ?? workbench.state.currentMarkdown ?? null);
  }
  /** 同步请求：视图在自身滚动、内容或布局变化时调用。有活动滚动来源时并入滚动帧——
   *  帧内 railHost.syncNow() 一次写完，不再另排一帧；没有来源时仍按 rAF 合并。 */
  function syncRail(): void { if (scrollFrames.hasSource) scrollFrames.request(); else railHost.sync(); }
  /** 测试桥用（原生门禁据此断言「右轨属于当前显示的面」）：占有者的类别与文件路径，草稿为 draft://… */
  function railOwner(): { kind: 'pm' | 'source' | 'text' | 'prose'; path: string } | null {
    const owner = railHost.owner();
    if (!owner) return null;
    if (workbench.state.currentMarkdown && owner === workbench.state.currentMarkdown) return { kind: 'pm', path: workbench.state.currentMarkdown.path };
    // 文本查看面不公开路径：它总属于活动标签，路径取活动标签的
    if (isStreamView(owner)) return { kind: 'text', path: workbench.state.activeTab()?.path ?? '' };
    if (isSourceView(owner)) return { kind: 'source', path: owner.filePath ?? workbench.state.activeTab()?.path ?? '' };
    // 旧文档阅读面：同样总属于活动标签
    if (isProseView(owner)) return { kind: 'prose', path: workbench.state.activeTab()?.path ?? '' };
    return null;
  }
  // 只在测试桥存在时挂接；生产环境没有这个字段。
  if (shellBridge) shellBridge.getRailOwner = railOwner;

  // 「短文档自动收起缩略图」只写给右轨宿主：设置加载与设置面板保存都经 applySavedTheme 到这里，
  // 对当前占有者立即生效，并被后续每次占有采用。逐视图的转发已随「视图只提供数据」删除。
  function applyMinimapAutoHideShort(): void { railConfigure(); }
  // ParkedView（暂存视图的形状）由 view-router 导出：app.ts 只持有暂存池，暂存/恢复/销毁都在路由模块里。
  /** 暂存池淘汰或标签关闭时释放暂存的源码面：经登记表单一释放（同一实例只销毁一次）。 */
  const destroyParked = (p: ParkedView): void => { workbench.state.activity.release(p.activity); };
  // ---- 列标尺与列标线（视图菜单里的两个可选开关）----
  // ctx 注入的活绑定（状态经 getter/setter；提升的函数与先前已初始化的 const 用简写）。
  // 标尺只认活动描述的列标尺目标（等宽源码 / 流式面的滚动容器），不按路由与形态枚举显隐。
  let markerOverlay: HTMLDivElement | null = null;
  const rulerUi = createRuler({
    get chrome() { return workbench.chrome; },
    get state() { return workbench.state; },
    rulerTarget: () => workbench.state.activity.current?.providers.ruler?.target ?? null,
    markerScroller: () => workbench.state.activity.current?.providers.ruler?.target ?? null,
  });
  function detachMarkerScroll(): void { rulerUi.detachMarkerScroll(); }
  function updateMarkers(): void {
    // 视图构造期的 onReady 可能早于活动切换：此刻活动代次仍滞后于当前挂载代次，
    // 标尺 / 列标线还挂在旧视图上，这次结果作废（活动接管后的活动回调会按新视图再对账一次）。
    const current = workbench.state.activity.current;
    if (current && current.epoch !== workbench.router.mountEpoch.value) return;
    rulerUi.updateMarkers();
  }
  /** 标尺显隐一变，右轨的轨顶几何随之改变：让右轨宿主合并一次同步，拇指与视口框立即按新边界重算。 */
  function applyRulerVisible(): void {
    const rail = document.getElementById('editorRail');
    const hadRuler = rail?.classList.contains('no-ruler') === false;
    rulerUi.applyRulerVisible();
    if (rail && (rail.classList.contains('no-ruler') === false) !== hadRuler) syncRail();
  }
  // 仅供原生门禁与用例核对「标尺属于当前显示的面」：当前绑定的滚动容器，未绑定即 null。
  if (shellBridge) shellBridge.getRulerTarget = (): HTMLElement | null => rulerUi.target();
  // 测试桥与原生门禁据此核对「当前活动的那一份描述」：矩阵用例逐行读它的提供者。生产环境没有这个字段。
  if (shellBridge) shellBridge.activity = workbench.state.activity;
  // ---- 滚动帧分发者----
  // 同一活动滚动容器只有一个帧分发者：滚动事件只标脏并申请一帧；帧内集中读一次位置/视口/窗口范围/
  // 当前标题几何，再把同一份快照分发给状态栏、大纲与右轨。活动视图变化（挂载、暂存、卸载）即换源；
  // 没有来源时不执行旧票据，避免迟到的滚动写给新视图。帧票据在来源换出/释放时取消。
// 测试桥下 jsdom 的帧回调不被微任务链驱动：额外用微任务落一次同一帧（生产恒走 rAF）。
// 原生门禁的页面是真浏览器：测试桥登记 realFrames 后按生产的 rAF 排帧——微任务模式会把状态栏、大纲与右轨的帧内工作
// 并进输入事件所在的同一个任务，量出来的长任务比使用者实际遇到的更长。
  const scrollFrames = createScrollFrames(undefined, undefined, !!shellBridge && !(globalThis as { __zieditTest?: { realFrames?: boolean } }).__zieditTest?.realFrames);
  /** 活动视图的帧内几何来源：优先视图自己的整帧读取入口（一帧一次读全）；否则用右轨适配器的
   *  同一版布局几何。结构识别，不认具体视图类。 */
  function frameSourceOf(view: object | null): ScrollFrameSource | null {
    if (!view) return null;
    type FrameAdapter = { scrollTop(): number; scrollHeight(): number; clientHeight(): number };
    const inst = view as {
      scrollFrameGeometry?: () => Omit<ScrollFrameSnapshot, 'frame'>;
      railAdapter?: () => FrameAdapter | null;
      currentHeadingIndex?: () => number;
    };
    if (typeof inst.scrollFrameGeometry === 'function') {
      const read = inst.scrollFrameGeometry.bind(inst);
      return { snapshot: () => read() };
    }
    if (typeof inst.railAdapter !== 'function') return null;
    const adapter = inst.railAdapter();
    if (!adapter) return null;
    const heading = typeof inst.currentHeadingIndex === 'function' ? inst.currentHeadingIndex.bind(inst) : null;
    return {
      snapshot: () => ({
        scrollTop: adapter.scrollTop(), scrollHeight: adapter.scrollHeight(), viewport: adapter.clientHeight(),
        range: null, heading: heading ? heading() : -1,
      }),
    };
  }
  /** 活动容器变化即换源；暂存/卸载时来源置空，旧帧票据不再写给新视图。 */
  function attachScrollFrameSource(): void { scrollFrames.setSource(frameSourceOf(workbench.state.activity.current?.instance ?? null)); }
  /** 活动视图挂载 / 切换后按已保存偏好补齐字号：出厂 12 不派发（默认外观不变），
   *  其余按视图基准映射（阅读面与幻灯片 16px 基准），与设置面板同一写入口。 */
  function applyActiveViewFont(): void {
    const pref = workbench.state.settings.fontSize ?? 12;
    if (pref !== 12) applyViewFontSize(workbench.state.activity.current?.instance ?? null, pref);
  }
  // 测试桥与原生门禁据此记录帧号、订阅数与来源状态。生产环境没有这个字段。
  if (shellBridge) shellBridge.scrollFrames = scrollFrames;
  const parkedViews = new ViewParking<ParkedView>(4, destroyParked);
  {
    // 记录关闭（包装 store.close，覆盖关闭守卫/中键/关闭全部全部路径）。
    const origClose = workbench.state.store.close.bind(workbench.state.store);
    workbench.state.store.close = (i: number): void => {
      const t = workbench.state.store.tabs[i];
      // 只记录真实文件：草稿（draft://）关掉后无法重开，记进去只会占掉「重新打开已关闭标签」的名额并弹错
      if (t && isRealFilePath(t.path)) {
        workbench.state.closedTabs.unshift({ path: t.path, route: t.route, language: t.language });
        if (workbench.state.closedTabs.length > 16) workbench.state.closedTabs.pop();
      }
      workbench.state.mruOrder = workbench.state.mruOrder.filter(p => p !== t?.path);
      origClose(i);
      workbench.state.resetAssetScope();
      if (t) {
        // 关闭即结束该标签的文档生命周期；后台暂存不能在下一次打开时复活已放弃的正文。
        workbench.docs.store.dispose(t.path);
        workbench.docs.markdownKernels.discard(t.path); // 寄存的温内核随标签一起释放
        for (const [key, parked] of parkedViews.entriesArray()) if (parked.path === t.path) parkedViews.delete(key);
        workbench.state.csvDelimiters.delete(t.path);
        // 冲突条与冻结的对比内存文本随标签消亡（对比视图销毁时已释放原生前端会话）。
        workbench.actions.removeConflictBar(t.path);
        workbench.state.conflictCompareText.delete(t.path);
        workbench.state.compareLabels.delete(t.path);
      }
      if (t && !isVirtualTab(t.path)) {
        textOpenMemoInvalidate(t.path);
        void textClose(t.path).catch(err => console.warn('text_close', String(err)));
        if (['Docx', 'Pptx', 'Xlsx', 'Pdf'].includes(t.language ?? '')) void ooxmlClose(t.path).catch(err => console.warn('ooxml_close', String(err)));
        // 分隔符表格：释放后端为它建的记录偏移表（未登记的路径后端按幂等处理）
        if ((t.language === 'CSV' || t.language === 'TSV') && !isVirtualTab(t.path)) void csvClose(t.path).catch(err => console.warn('csv_close', String(err)));
      }
      syncTreeRootToActive();
    };
  }
  // ---- sidebar-host：ctx 注入的活绑定（状态经 getter/setter；提升的函数与先前已初始化的 const 用简写） ----
  function treeBlankMenu(x: number, y: number): void { menuUi.treeBlankMenu(x, y); }
  const sidebarHost = createSidebarHost({
    get docs() { return workbench.docs; },
    get chrome() { return workbench.chrome; },
    get state() { return workbench.state; },
    OUTLINE_LANGS, ensurePanels,
    get reg() { return workbench.actions.reg; },
  });
  function scheduleBufferOutline(): void { sidebarHost.scheduleBufferOutline(); }
  async function renderOutlineInto(host: HTMLElement): Promise<void> { return sidebarHost.renderOutlineInto(host); }
  function updateOutlineCur(line: number): void { sidebarHost.updateOutlineCur(line); }
  /** PM 面的当前标题随滚动变化：事件只标脏，帧分发者用同一份快照里的标题序号写大纲
   *  （滚动事件里不再单独读一次标题几何）。 */
  function syncPmOutlineCurrent(): void { scrollFrames.request(); }
  function schedulePmOutline(path: string): void { sidebarHost.schedulePmOutline(path); }
  async function refreshRecents(): Promise<void> { return sidebarHost.refreshRecents(); }
  function paletteFileSource(): PaletteFileSource { return sidebarHost.paletteFileSource(); }
  function mountSidebar(): void { sidebarHost.mountSidebar(); }
  /** 文件树重建代际：新一代调用接管后，旧调用的监听集合同步不再执行 */
  let treeRebuildEpoch = 0;
  async function rebuildTree(): Promise<void> {
    const epoch = ++treeRebuildEpoch;
    await sidebarHost.rebuildTree();
    if (epoch !== treeRebuildEpoch) return;
    sidebarHost.syncWatchSet();
  }
  // 命令面板文件搜索来源（最近+收藏，不做全盘扫描）
  let statusHintEl: HTMLSpanElement | null = null; // 常驻提示节点（不随状态栏重建而丢失 flash 文案）
  let sidebarVisible = true;
  let toolbarCtl: { refresh: () => void } | null = null; // 工具栏控制器（语言切换时就地重建）
  let sidebarCtl!: SidebarCtl; // 侧栏控制器（语言切换时就地重建）
  let menubarCtl: { refresh: () => void; dispose: () => void; open: (i: number) => void } | null = null; // 目录跟随：null = 空态
  const refreshViewCommands = (): void => { toolbarCtl?.refresh(); menubarCtl?.refresh(); };
  let tree: FileTree | null = null;
  /** 标题栏 / 系统窗口标题的数据源：显示名与标签栏同源（对比伪标签不退化为 URL 编码串，
   *  同名标签附父目录），未保存状态取活动标签的脏标，真实磁盘文件才给完整路径作悬停提示。 */
  const titlebarState = (): TitlebarState => {
    const tab = workbench.state.activeTab();
    if (!tab) return { displayName: null, dirty: false, fullPath: null };
    return {
      displayName: tabShownName(tab, workbench.state.store.tabs),
      dirty: workbench.docs.store.dirty.get(tab.path) === true,
      fullPath: isRealFilePath(tab.path) ? tab.path : null,
    };
  };

/** 状态栏提示区默认文案：真实文件给完整路径，伪标签给可读显示名（不暴露 compare:// 伪路径）。 */
  const hintOf = (tab: TabState): string => {
    if (tab.path.startsWith('draft://')) return $t('status.draft');
    if (isVirtualTab(tab.path)) return tabDisplayName(tab);
    return tab.path;
  };

  let lastExternalActivePath: string | undefined;
  // 根节点上的「当前文档有未保存修改」标记：工具栏保存按钮据此着强调色（切标签与脏标变化两处都要同步）
  const syncDirtyFlag = (): void => { const at = workbench.state.activeTab()?.path; document.documentElement.toggleAttribute('data-dirty', !!at && workbench.docs.store.dirty.get(at) === true); };
  const render = () => {
    syncDirtyFlag();
    // MRU 序列维护（激活变化时把当前标签置顶）
    const at = workbench.state.activeTab()?.path;
    const activated = at !== lastExternalActivePath;
    lastExternalActivePath = at;
    if (at && at !== workbench.state.lastActivePath) {
      workbench.state.lastActivePath = at;
      workbench.state.touchMru(at);
    }
    renderTabs();
    maybeRenderView();
    renderStatus();
    workbench.actions.syncConflictBars();
    applyRulerVisible();
    tree?.setActive(workbench.state.activeTab()?.path ?? null);
    syncTreeRootToActive(); // 目录跟随：切标签换根/全关树空，幂等
    refreshTitlebar();
    refreshViewCommands();
    sidebarCtl?.refreshOutlineState();
    if (activated && at) void workbench.actions.checkExternal(at);
  };

  /** 目录跟随：活动标签决定树根（判决在 common/paths.ts deriveTreeRoot）。
   *  切标签（render）/关闭标签（store.close 包装）/会话恢复同口径；打开文件另有
   *  syncTreeToFile 的 reveal 优先路径（同根内先展开定位不重建），本函数幂等不与之冲突。
   *  仅剩伪路径标签（草稿/对比/尾随台，无任何真实文件标签存续）时树清空回空态——
    *  deriveTreeRoot 对伪标签恒 keep，关掉全部真实文件只剩草稿时树会残留旧目录；
   *  显式指定的根（explicitRoot）不受自动清空影响。 */
  function syncTreeRootToActive(): void {
    const hasRealTabs = workbench.state.store.tabs.some(t => isRealFilePath(t.path));
    const t = workbench.state.activeTab();
    const verdict = deriveTreeRoot(t ? t.path : null, workbench.state.localRoot, hasRealTabs);
    if (verdict === 'keep') return;
    // 显式根豁免（+ 上级导航）：打开文件夹/「返回上级」指定的根
    // 不被目录跟随拉回（切标签/渲染不再夺根）；跟随在下次打开根外文件时经 syncTreeToFile 重启。
    if (workbench.state.explicitRoot) return;
    workbench.state.localRoot = verdict;
    workbench.state.explicitRoot = false;
    void rebuildTree();
  }

  /** 头部 ↑ 的动作：在显式打开的文件夹根上是关闭文件夹，在其子目录上是返回上级，盘符根/空态隐藏 */
  function upRootMode(): 'close' | 'up' | 'none' {
    if (!workbench.state.localRoot) return 'none';
    const root = normLocal(workbench.state.localRoot);
    if (workbench.state.explicitRoot && workbench.state.openedFolder && normLocal(workbench.state.openedFolder) === root) return 'close';
    const parent = normLocal(dirOf(root));
    return parent && parent !== root ? 'up' : 'none';
  }

  function upTreeRoot(): void {
    const mode = upRootMode();
    if (mode === 'none' || !workbench.state.localRoot) return;
    if (mode === 'up') {
      // 返回上级：保持显式根与「打开文件夹」身份，继续在打开的文件夹内上行
      workbench.state.localRoot = normLocal(dirOf(workbench.state.localRoot));
      workbench.state.explicitRoot = true;
      void rebuildTree();
      return;
    }
    // 关闭显式打开的文件夹：根回到无显式根时的跟随结果——活动真实文件所在目录，否则空态
    workbench.state.openedFolder = null;
    workbench.state.explicitRoot = false;
    const tab = workbench.state.activeTab();
    workbench.state.localRoot = tab && isRealFilePath(tab.path) ? normLocal(dirOf(tab.path)) : null;
    void rebuildTree();
  }

  function maybeRenderView(): void { workbench.router.maybeRenderView(); }
  function destroyView(): void { workbench.router.destroyView(); }
  async function mountView(tab: TabState, mode: ViewMode, seq = workbench.router.mountEpoch.value): Promise<void> { return workbench.router.mountView(tab, mode, seq); }

  // enterEditMode/键入即编辑/查看态「进入编辑」入口已随双模式删除：
  // ≤10MB 打开即编辑面，>10MB 流式查看面无任何编辑入口（工具栏/菜单/右键/快捷键同删）。

  // ---- 标签栏（卡片标签：拖拽排序/中键关/右键 QoL） ----
  let dragTabIndex = -1;
  const statusUi = createStatusbar({
    get chrome() { return workbench.chrome; },
    get docs() { return workbench.docs; },
    get state() { return workbench.state; },
    get EDIT_LIMIT() { return vm.EDIT_LIMIT; },
    get ENCODING_CYCLE() { return ENC_TARGETS; },

    get HIGHLIGHT_LANGS() { return vm.HIGHLIGHT_LANGS; },
    /** 状态栏的按帧渲染并入活动滚动容器的帧分发者。 */
    requestFrame: () => scrollFrames.request(),
    /** 当前活动实例（状态栏按结构能力读取，不认具体视图类）。 */
    activeInstance: () => workbench.state.activity.current?.instance ?? null,
    get fmtDate() { return fmtDate; },
    get keepConflictEdits() { return workbench.actions.keepConflictEdits; },
    get nlConvertSave() { return workbench.actions.nlConvertSave; },
    get reloadActiveTab() { return workbench.actions.reloadActiveTab; },
    get reloadConflicting() { return workbench.actions.reloadConflicting; },
    get shellBridge() { return shellBridge; },
  });
  const tabUi = createTabbar({
    get docs() { return workbench.docs; },
    get chrome() { return workbench.chrome; },
    get state() { return workbench.state; }, refreshTitlebar,
    get fmtDate() { return fmtDate; },
    get openCompare() { return workbench.actions.openCompare; },
    get openNlConvertDialog() { return workbench.actions.openNlConvertDialog; },
  });
  const menuUi = createShellMenus({
    get chrome() { return workbench.chrome; },
    get docs() { return workbench.docs; },
    get state() { return workbench.state; },
    get reg() { return workbench.actions.reg; },
    get EDIT_LIMIT() { return vm.EDIT_LIMIT; },

    get MD_BLOCK_COMMANDS() { return vm.MD_BLOCK_COMMANDS; },
    get MD_INLINE_COMMANDS() { return vm.MD_INLINE_COMMANDS; },
    get ensureMdCommands() { return ensureMdCommands; },
    get editMarkdownLink() { return vm.editMarkdownLink; },
    get ensurePanels() { return ensurePanels; },
    get mountEpoch() { return workbench.router.mountEpoch; },
    get openCompare() { return workbench.actions.openCompare; },
    get runMdFormat() { return vm.runMdFormat; },
  });

  function setTabDirty(path: string, dirty: boolean): void { tabUi.setTabDirty(path, dirty); syncDirtyFlag(); }

  // 溢出下拉按钮可见性 + 活动标签滚入视口
  function refreshTabbarChrome(): void { tabUi.refreshTabbarChrome(); }

  function renderTabs(): void { tabUi.renderTabs(); }

  // ---- 上下文菜单（支持子菜单：编辑右键"列操作 ▸"等） ----
  function menu(items: CtxMenuItem[], x: number, y: number): HTMLElement { return openContextMenu(items, x, y); }

  statusbar.addEventListener('contextmenu', e => {
    e.preventDefault();
    menu(['view.invisible', 'view.minimap'].map(id => {
      const def = workbench.actions.reg.get(id);
      if (!def) throw new Error('Unregistered status command ' + id);
      return [(def.checked?.() ? '✓ ' : '') + $t(def.label), def.enabled?.() === false ? null : () => workbench.actions.reg.run(id)] as CtxMenuItem;
    }), e.clientX, e.clientY);
  });

  /** Markdown 三形态菜单：状态栏模式格的弹出菜单（不可用项置灰并说明原因）。 */
  function mdModeMenuItems(tab: TabState): [string, (() => void) | null][] { return menuUi.mdModeMenuItems(tab); }

  /** 流式查看面右键菜单：复制 / 矩形复制 / 查找 / 跳行（不可编辑，无替换与列模式入口）；路径操作归标签右键。 */
  function textViewMenu(tab: TabState, x: number, y: number): void { menuUi.textViewMenu(tab, x, y); }

  /** 行批处理 ▸（编辑面右键；只读态各项禁灰）。 */
  function lineBatchMenuItems(writable = true): [string, (() => void) | null][] { return menuUi.lineBatchMenuItems(writable); }

  function runSourceMdFormat(v: EditViewT, cmd: MdFormatCmd): void { menuUi.runSourceMdFormat(v, cmd); }

  /** 源码编辑面右键菜单：纯粹的文本 / 代码编辑菜单（适用时含列操作与行批处理；只读态改写项禁灰）。 */
  function editViewMenu(tab: TabState, x: number, y: number): void { menuUi.editViewMenu(tab, x, y); }

  /** 应用该路径手动指定的高亮语言（挂载后调用；'auto' 缺省无需处理） */
  function applyHlOverride(tv: TextViewT, path: string): void { menuUi.applyHlOverride(tv, path); }

  /** 渲染预览发起替换：切源码形态，编辑面就位后展开替换行（Ctrl+H 与查找栏「▸」共用） */
  function replaceViaSource(tab: TabState, seed: string): void { menuUi.replaceViaSource(tab, seed); }

  /**
   * 编辑类动作统一入口：编辑面直接执行；IR 态交 IR 内建（不跨形态）。
   * irAction=null 表示该动作在 IR 下不适用（如粘贴交浏览器原生）。
   * IR 里按 Ctrl+Z 不得把即时渲染标签切到源码编辑态（切换需过确认框）。
   * 无「查看态自动进编辑」兜底——流式查看面（>10MB）本就不可编辑，落到此分支即静默不执行；
   * 统一 PM 面没有 CM 实例（currentView 为空）：编辑类动作由 PM 内核自己的键位与事务过滤承载，不经这里派发。
   */
  function withEdit(fn: (v: EditViewT) => void): void { menuUi.withEdit(fn); }

  function pathMenuItems(path: string): Array<[string, () => void]> { return menuUi.pathMenuItems(path); }

  function tabMenu(path: string, index: number, x: number, y: number): void { tabUi.tabMenu(path, index, x, y); }

  /** 树右键 —— 新建/重命名轻量管理（新建文件带格式下拉）+ 通用文件操作 */
  function promptCreate(dir: string, isDir: boolean): void { menuUi.promptCreate(dir, isDir); }

  /** 新建落盘（文件名缺所选格式扩展名时补上——已带任一扩展名则尊重用户输入不覆盖）；
   *  文件建完即打开（按扩展名路由视图），文件夹只建不开。 */
  function createIn(dir: string, name: string | null, format: string, isDir: boolean): void { menuUi.createIn(dir, name, format, isDir); }

  /** 删除路径（文件或目录）后处置对应标签：净标签同步关闭；
   *  脏标签保留并标「已删除」——内容仅存在于缓冲，静默关闭即数据丢失，交用户经
   *  状态栏删除格另存恢复或三键守卫处置。 */
  function closeTabsForDeletedPath(path: string): void { menuUi.closeTabsForDeletedPath(path); }

  function trashTreePath(path: string): void { menuUi.trashTreePath(path); }

  function treeMenu(path: string, x: number, y: number, sel?: string[]): void { menuUi.treeMenu(path, x, y, sel); }

  /** 目录行右键（新建文件/文件夹/重命名 + 定位/系统打开） */
  function treeDirMenu(path: string, x: number, y: number): void { menuUi.treeDirMenu(path, x, y); }

  // ---- 状态栏（分段格 + 三灯） ----
  // 增量更新：格子序列（布局签名）变化才重建 DOM；滚动/光标等高频回调只改文本与类名。
  // 此前每个滚动事件全量重建整条状态栏，是滚动"卡卡的"主因之一。
  let sbLayoutKey = '\u0000';
  let sbSync: (() => void) | null = null;
  // Markdown 字数：状态栏每个滚动帧都会读，必须零开销。渲染面按文档对象缓存（见 pm/word-count）；
  // 源码面按「标签路径 + 文档版本」缓存，大文档的重算排到空闲时段，期间沿用上一次的结果。
  let sourceStatsPath = '';
  let sourceStatsVersion = -1;
  let sourceStatsEpoch = 0;
  let sourceStatsInstance: EditView | null = null; // 实例身份也参与版本：重挂后 docVer 从 0 重排，同名同版本不等于同内容
  const sourceStats = createSourceStatsSource({
    getText: () => (isSourceView(workbench.state.currentView) ? workbench.state.currentView.getContent() : null),
    revision: () => {
      const source = isSourceView(workbench.state.currentView) ? workbench.state.currentView : null;
      const path = source ? workbench.state.activeTab()?.path ?? '' : '';
      const version = source ? source.contentRevision() : -1;
      if (path !== sourceStatsPath || version !== sourceStatsVersion || source !== sourceStatsInstance) {
        sourceStatsPath = path;
        sourceStatsVersion = version;
        sourceStatsInstance = source;
        sourceStatsEpoch++;
      }
      return sourceStatsEpoch;
    },
    // 大文本的字数在空闲时分片算：算完那一刻没人会再来读，得主动重画一次字数格，否则要等下一次按键或滚动才更新
    onUpdate: () => scheduleStatusRender(),
  });
  function markdownStats(): MarkdownWordStats | null {
    const tab = workbench.state.activeTab();
    if (tab?.route !== 'text' || tab.language !== 'Markdown') return null;
    const surface = workbench.state.currentMarkdown;
    if (surface?.path === tab.path) return typeof surface.wordStats === 'function' ? surface.wordStats() : null;
    return isSourceView(workbench.state.currentView) ? sourceStats.stats() : null;
  }

  function popupAbove(anchor: HTMLElement, items: CtxMenuItem[]): void { statusUi.popupAbove(anchor, items); }

  // Pass 1：onStatus 高频上报（每次按键/选区变化）经 rAF 合并——同帧多次上报只渲一次；
  // 直接调用的 renderStatus（保存收口/设置变更等）保持同步语义不变（状态栏有同步读取方）。
  // 测试桥（__zieditTest）环境改用微任务——jsdom 的 rAF 定时器不被测试 settle 微任务链驱动。
  let statusRenderQueued = false;
  let lastColumnMode = false;
  function scheduleStatusRender(): void { statusUi.scheduleStatusRender(); }
  /** 编辑态变化后刷新工具栏与菜单，并入状态栏的同一帧（一帧至多一次）。撤销 / 重做 / 加粗这类按钮的
   *  可用与点亮态读的是编辑内核的当前状态；只在挂载、切标签时刷新的话，键入之后「撤销」会一直停在挂载
   *  那一刻的置灰态（点击其实仍生效，但按钮显示与置灰原因文案都是错的）。 */
  let commandsDirty = false;
  function scheduleViewCommandsRefresh(): void { commandsDirty = true; scrollFrames.request(); }

  function renderStatus(frame?: ScrollFrameSnapshot): void { statusUi.renderStatus(frame); }

  function buildStatusbar(): void { statusUi.buildStatusbar(); }

  // ---- 滚动帧的消费者----
  // 一帧内用同一份快照写完三处：状态栏位置/标题、大纲当前项、右轨；各自不再重复读取标题几何。
  scrollFrames.subscribe(snapshot => {
    const md = workbench.state.currentMarkdown;
    const tab = workbench.state.activeTab();
    const pmActive = !!md && !!tab && md.path === tab.path;
    // 几何来源缺失的瞬时（或替身未提供整帧入口）时仍只读一次标题：状态栏与大纲共用同一结果。
    const heading = snapshot.heading >= 0 || !pmActive ? snapshot.heading : md.currentHeadingIndex();
    statusUi.renderStatus({ ...snapshot, heading });
    if (pmActive && sidebarCtl?.isOutlineShown()) updateOutlineCur(heading + 1);
    railHost.syncNow();
    if (commandsDirty) { commandsDirty = false; refreshViewCommands(); }
  });

  /** 状态栏语言格点击：弹出全部支持的高亮语言 */
  function onLangCellClick(e: MouseEvent): void { statusUi.onLangCellClick(e); }

  function onModeCellClick(e?: MouseEvent): void { statusUi.onModeCellClick(e); }

  /** 无事件时（菜单动作触发）贴状态栏左侧弹出 */
  function modeCellAnchor(): HTMLElement { return statusUi.modeCellAnchor(); }

  /** CSV 源码/表格两态互切（再次点击回源码——≤10MB 即编辑面，>10MB 流式查看面） */
  function toggleMode(m: 'csv'): void { statusUi.toggleMode(m); }

  /** 切换编码（手动覆盖仅本标签）。
   *  TextView 内建重读（view.ts setEncoding 清缓存重取）；EditView 无重读能力——
   *  经「哨兵重挂」整读（挂载走 currentEncoding → encodingByPath），脏缓冲先确认丢弃（与 F5 同语义）。 */
  function setEncoding(next: string): void { statusUi.setEncoding(next); }

  function toggleFollow(): void { statusUi.toggleFollow(); }
  // 最近打开动态条目（文件菜单"最近打开 ▸"）：与侧栏最近面板同源
  function registerRecentActions(): void {
    // 只保留当前最近列表：注册表只增不删，不移除的话被清掉 / 移除的最近项仍会出现在命令面板里
    workbench.actions.reg.removeWhere(def => def.id.startsWith('file.recent:'));
    for (const r of recentMenuCache.slice(0, 10)) {
      workbench.actions.reg.add({
        id: `file.recent:${r.path}`,
        label: r.path.replace(/\\/g, '/').split('/').pop() ?? r.path,
        group: 'file',
        run: () => void workbench.docs.openPath(r.path, undefined, r.isDir),
      });
    }
    // 子菜单尾部的清理入口：与侧栏「清空」同确认口径。
    workbench.actions.reg.add({
      id: 'file.recentClear', label: 'menu.recentClear', group: 'file',
      run: () => {
        void dlgConfirm($t('rec.clearConfirm')).then(ok => {
          if (ok) void recentClear().then(() => void refreshRecents());
        });
      },
    });
  }

  // ---- 菜单（六个，结构定义见模块级 buildMenus） ----
  let recentMenuCache: Array<{ path: string; isDir: boolean }> = [];
  const MENUS: MenuDef[] = buildMenus(() => recentMenuCache, markdownMenuActive, {
    docx: () => workbench.actions.reg.isEnabled('view.richDocx'),
    pptx: () => workbench.actions.reg.isEnabled('view.slides') || workbench.actions.reg.isEnabled('view.pptxText'),
  });
  /** 路线 B：Markdown 子菜单只在活动标签是 Markdown 时出现（对比伪标签不算）。 */
  function markdownMenuActive(): boolean {
    const t = workbench.state.store.active();
    return !!t && t.route === 'text' && t.language === 'Markdown' && !t.path.startsWith('compare://');
  }

  // 工具栏：左段恒定（文件/撤销重做/剪贴板/查找），
  // 中段随活动视图上下文切换——文本/代码、Markdown IR（所见即所得式格式钮）、CSV、图片各一套；
  // 右区恒定（命令面板 + 主题）。buildToolbar 按结构签名重建，enabled/checked 始终新鲜。
  const TOOLBAR_SPEC = (): ToolbarSpec => {
    const tab = workbench.state.store.active();
    // 左段在任何窗口状态下都是同一批按钮、同一次序——不适用项置灰并说明原因，
    // 不再按只读视图整组收短（那是切换标签时左段跳动的根源）。打开文件夹保留在文件菜单，
    // 「比较文件」带色进左段；右端只留命令面板与主题。
    const left: ToolbarSpec['left'] = [
      { action: 'file.newDraft' }, { action: 'file.openFile' },
      'sep',
      { action: 'file.save' }, { action: 'file.saveAs' }, { action: 'file.compare' },
      'sep',
      { action: 'edit.undo' }, { action: 'edit.redo' },
      'sep',
      { action: 'edit.cut' }, { action: 'edit.copy' }, { action: 'edit.paste' },
      'sep',
      { action: 'find.find' }, { action: 'find.replace' }, { action: 'find.goto' },
    ];
    // 活动视图的中段由挂载成功的活动描述给出（全部视图已登记，动作与启用同源）；下面这条
    // 单一默认只服务「挂载完成前」那一瞬（切标签/挂载中的短暂空窗），不再按标签类型维护会漂移的回落清单。
    const context = workbench.state.activity.current?.providers.context?.() ?? (tab ? textContext() : undefined);
    return {
      left,
      context,
      right: [{ action: 'tools.palette' }, { action: 'view.theme' }],
    };
  };

  /** 窗口 chrome 装配（语言切换时就地重建：菜单栏 + 工具栏，不重载页面） */
  function mountChrome(): void {
    menubarCtl?.dispose(); // 卸载旧 document 级监听，避免语言反复切换时累积
    const menubarEl = el('menubar');
    menubarEl.innerHTML = '';
    menubarCtl = buildMenubar(menubarEl, MENUS, workbench.actions.reg, () => {
      const tab = workbench.state.store.active();
      if (!tab) return null;
      if (isWordOoxmlPath(tab.path)) return 'docx';
      if (tab.language === 'Pptx') return 'pptx';
      if (/\.(doc|odt|wps)$/i.test(tab.path)) return 'legacy';
      return null;
    });
    const toolbarEl = el('toolbar');
    toolbarEl.innerHTML = '';
    toolbarCtl = buildToolbar(toolbarEl, TOOLBAR_SPEC, workbench.actions.reg);
  }

  /** 大写 A：只调字号（10–18，与 Ctrl+滚轮同源）。字体导入/恢复在工具菜单。 */
  function openFontPopover(): void {
    document.querySelector('.font-pop')?.remove();
    const anchor = document.querySelector<HTMLElement>('#toolbar [data-action="view.font"]');
    const pop = document.createElement('div');
    pop.className = 'font-pop';
    pop.title = $t('fs.tip');
    const sizeRow = document.createElement('div');
    sizeRow.className = 'font-pop-row';
    const lab = document.createElement('span');
    lab.textContent = $t('set.fontSize');
    const input = document.createElement('input');
    input.className = 'fs-input';
    input.type = 'number';
    input.min = '10';
    input.max = '18';
    input.value = String(workbench.state.settings.fontSize ?? 12);
    const step = (delta: number): void => {
      workbench.actions.applyFontSize((workbench.state.settings.fontSize ?? 12) + delta);
      input.value = String(workbench.state.settings.fontSize ?? 12);
    };
    const minus = document.createElement('button');
    minus.type = 'button';
    minus.className = 'fs-step';
    minus.textContent = '−';
    minus.addEventListener('click', () => step(-1));
    const plus = document.createElement('button');
    plus.type = 'button';
    plus.className = 'fs-step';
    plus.textContent = '+';
    plus.addEventListener('click', () => step(1));
    input.addEventListener('change', () => workbench.actions.applyFontSize(parseInt(input.value || '12', 10)));
    sizeRow.append(lab, minus, input, plus);
    pop.append(sizeRow);
    document.body.appendChild(pop);
    const r = anchor?.getBoundingClientRect();
    pop.style.top = `${(r?.bottom ?? 64) + 4}px`;
    pop.style.left = `${Math.max(8, Math.min(r?.left ?? 8, window.innerWidth - 248))}px`;
    setTimeout(() => {
      const close = (ev: MouseEvent): void => {
        if (pop.contains(ev.target as Node)) return;
        pop.remove();
        document.removeEventListener('mousedown', close, true);
      };
      document.addEventListener('mousedown', close, true);
    }, 0);
  }

  // ---- 设置 ----
  // ---- app-dialogs：低频设置/关于/图床/规范化弹窗按首次触发动态加载，失败清除缓存允许重试 ----
  let dialogsPromise: Promise<ReturnType<typeof import('./app-dialogs')['createAppDialogs']>> | null = null;
  const ensureAppDialogs = () => {
    if (!dialogsPromise) {
      dialogsPromise = import('./app-dialogs')
        .then(({ createAppDialogs }) => createAppDialogs({
    get state() { return workbench.state; },
    get chrome() { return workbench.chrome; },
    get docs() { return workbench.docs; }, ensurePanels,

          get applyFontSize() { return workbench.actions.applyFontSize; },
          get applyLineHlOverride() { return workbench.actions.applyLineHlOverride; },
          get importLocalFont() { return workbench.actions.importLocalFont; },
        }))
        .catch(err => {
          dialogsPromise = null;
          flash($t('action.unavailable'));
          throw err;
        });
    }
    return dialogsPromise;
  };
  async function openAboutDialog(): Promise<void> { return (await ensureAppDialogs()).openAboutDialog(); }
  function openNormalizeDialog(): void { void ensureAppDialogs().then(d => d.openNormalizeDialog()).catch(() => undefined); }
  function openBackupDirectory(): void { void ensureAppDialogs().then(d => d.openBackupDirectory()).catch(() => undefined); }
  async function openImageHost(): Promise<void> { return (await ensureAppDialogs()).openImageHost(); }
  function openSettings(options?: { group?: import('./settings').SettingsGroupId; focus?: string }): void {
    void ensureAppDialogs().then(d => d.openSettings(options)).catch(() => undefined);
  }
  return {
    viewarea,
    get markerOverlay() { return markerOverlay; }, set markerOverlay(value) { markerOverlay = value; },
    menu,
    promptCreate,
    registerRecentActions,
    sidebarEl,
    treeBlankMenu,
    treeDirMenu,
    treeMenu,
    upRootMode,
    upTreeRoot,
    get recentMenuCache() { return recentMenuCache; }, set recentMenuCache(value) { recentMenuCache = value; },
    get sidebarCtl() { return sidebarCtl; }, set sidebarCtl(value) { sidebarCtl = value; },
    get sidebarVisible() { return sidebarVisible; }, set sidebarVisible(value) { sidebarVisible = value; },
    get tree() { return tree; }, set tree(value) { tree = value; },
    destroyView,
    rebuildTree,
    refreshRecents,
    scheduleStatusRender,
    setTabDirty,
    syncTreeRootToActive,
    parkedViews,
    render,
    openImageHost,
    renderStatus,
    applyHlOverride,
    editViewMenu,
    replaceViaSource,
    schedulePmOutline,
    syncPmOutlineCurrent,
    textViewMenu,
    toggleMode,
    scheduleViewCommandsRefresh,
    updateOutlineCur,
    reconcileRail,
    syncRail,
    destroyParked,
    mountView,
    detachMarkerScroll,
    updateMarkers,
    refreshViewCommands,
    buildStatusbar,
    mdModeMenuItems,
    modeCellAnchor,
    onLangCellClick,
    onModeCellClick,
    popupAbove,
    scheduleBufferOutline,
    setEncoding,
    toggleFollow,
    markdownStats,
    hintOf,
    get lastColumnMode() { return lastColumnMode; }, set lastColumnMode(value) { lastColumnMode = value; },
    get sbLayoutKey() { return sbLayoutKey; }, set sbLayoutKey(value) { sbLayoutKey = value; },
    get sbSync() { return sbSync; }, set sbSync(value) { sbSync = value; },
    get statusHintEl() { return statusHintEl; }, set statusHintEl(value) { statusHintEl = value; },
    get statusRenderQueued() { return statusRenderQueued; }, set statusRenderQueued(value) { statusRenderQueued = value; },
    statusbar,
    pathMenuItems,
    refreshTabbarChrome,
    renderTabs,
    tabMenu,
    get dragTabIndex() { return dragTabIndex; }, set dragTabIndex(value) { dragTabIndex = value; },
    tabbar,
    closeTabsForDeletedPath,
    createIn,
    lineBatchMenuItems,
    runSourceMdFormat,
    trashTreePath,
    withEdit,
    applyRulerVisible,
    openAboutDialog,
    openBackupDirectory,
    openFontPopover,
    openNormalizeDialog,
    openSettings,
    paletteFileSource,
    conflictBars,
    conflictSlot,
    railConfigure,
    mountChrome,
    mountSidebar,
    renderOutlineInto,
    rulerUi,
    scrollFrames,
    railHost,
    applyMinimapAutoHideShort,
    attachScrollFrameSource,
    applyActiveViewFont,
    maybeRenderView,
    titlebarState,
    get menubarCtl() { return menubarCtl; }, set menubarCtl(value) { menubarCtl = value; },
    sidebarHost,
    menuUi,
    syncMarkdownEditableChrome() { refreshViewCommands(); renderStatus(); },
    invalidateStatusLayout(sentinel: string) { sbLayoutKey = sentinel; },
  };

}
