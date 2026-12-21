import { setClipboardWriteSink } from '../common/clipboard';
import { modeAccess, resolveMode, menuWysiwygEligible, type ViewMode } from '../common/mode';
import { DEFAULT_SETTINGS, zassetReset, saveSession, settingsSave as settingsSaveRaw, type SessionState, type Settings, type TabState } from '../common/ipc';
import { TabStore } from '../common/state';
import type { TextView as TextViewT, TextViewStatus } from '../text-view/view';
import type { EditStatus, EditView as EditViewT } from '../text-view/edit';
import type { ImageView as ImageViewT } from '../image-view/view';
import type { PdfView } from '../pdf-view/view';
import type { CsvView as CsvViewT } from '../csv-view/table';
import type { RichDocxView as RichDocxViewT } from '../docx-rich/view';
import type { CompareStatus, CompareView as CompareViewT } from '../compare-view/view';
import { applyTheme, flash } from './chrome';
import { errorText, t as $t, tf as $tf } from '../common/i18n';
import { dirOf, isVirtualTab } from '../common/paths';
import { tabDisplayName } from '../common/tab-title';
import { ViewActivity } from './view-lifecycle';
import type { MarkdownSurface as MarkdownSurfaceT } from '../markdown-view/pm/view';
import type { Workbench } from './app';
const shellBridge = (globalThis as { __zieditTest?: Record<string, unknown> }).__zieditTest;

export type WorkbenchState = ReturnType<typeof createWorkbenchState>;

export function createWorkbenchState(workbench: Workbench) {

  // ---- 设置与主题（先于渲染，避免闪色） ----
  let settings: Settings = { ...DEFAULT_SETTINGS };
  // 图床凭据仅留在本次进程内存；所有设置落盘前都剔除，避免旧字段或后续设置写入重新泄漏。
  const settingsSave = (s: Settings | Record<string, unknown> = settings): void => {
    // 启动时设置文件读取失败：内存里是默认值，落盘会把磁盘上的真实设置整体覆盖——本会话的设置
    // 更改只在内存生效并明确提示（与会话文件不可读时的处理同口径）
    if (blockSettingsWrite) { flash($t('err.settingsUnreadable')); return; }
    const persisted: Record<string, unknown> = { ...s };
    delete persisted.s3Credentials;
    // 落盘失败显式提示：设置已在本会话生效，但重启后不会保留；写入本身按序排队（见 ipc.settingsSave）
    void settingsSaveRaw(persisted).catch(err => flash($tf('err.settingsSaveFail', err instanceof Error ? err.message : String(err))));
  };
  function applyUiPreferences(s: Settings): void {
    const root = document.documentElement;
    // 阅读宽度（「阅读栏自适应限宽」口径）——
    //  把三档写死成固定像素，窗口越宽两边空隙越大。写入的是正文栏的外宽（含内边距，配合 .md-prose
    // 的 border-box）：标准档随窗口宽度在 860–1200px 之间变化，66vw 以窗口宽度计；窄档与宽档在可用宽度
    // 不足时取可用宽度。缺失或非法回落标准档（V7）。
    const width = s.mdReadingWidth === 'narrow' ? 'narrow' : s.mdReadingWidth === 'wide' ? 'wide' : 'standard';
    root.style.setProperty('--md-prose-max', width === 'narrow' ? 'min(800px, 100%)'
      : width === 'wide' ? 'min(1400px, 100%)'       : 'clamp(860px, 66vw, 1200px)');
    const markdown = currentMarkdown;
    if (markdown?.kernel.view) markdown.kernel.view.updateState(markdown.kernel.state);
  }

  const applySavedTheme = (s: Settings) => { applyTheme(s.theme ?? 'paper'); applyUiPreferences(s); workbench.chrome.applyMinimapAutoHideShort(); };

  let saveTimer: ReturnType<typeof setTimeout> | undefined;
  // 解密失败时保持磁盘原文件。启动流程和退出流程都不得再把空会话写回去。
  let blockSessionWrite = false;
  // 设置文件在启动时读取失败（权限 / 共享冲突等）同理：不得把默认值写回去覆盖原文件。
  let blockSettingsWrite = false;
  const scheduleSave = (s: SessionState) => {
    if (blockSessionWrite) return;
    if (saveTimer) clearTimeout(saveTimer);
    saveTimer = setTimeout(() => void saveSession(workbench.docs.captureDrafts(s)).catch(err => {
      // 会话（标签与草稿正文）是未保存草稿的唯一副本：写失败不能成为未处理拒绝、也不能无声停止持久化
      console.warn('session_save', String(err));
      flash($tf('exit.sessionSaveFail', errorText(err)));
    }), 500);
  };

  let oversizedDrafts = 0;
  const finishCell = (): boolean => {
    const active = store.active();
    return !active || (active.language !== 'CSV' && active.language !== 'TSV') || workbench.docs.confirmTableInput(active.path);
  };
  const store = new TabStore({
    onSave: scheduleSave, onChanged: () => workbench.chrome.render(),
    beforeActiveChange: finishCell, onNotice: info => { oversizedDrafts += info.oversizedDrafts; },
  });

  function resetAssetScope(): void {
    void zassetReset([...new Set(store.tabs.filter(t => !isVirtualTab(t.path)).map(t => dirOf(t.path)))]).catch(err => console.warn('zasset_reset', String(err)));
  }

  // ---- Ctrl+Tab 最近使用切换与「重开关闭标签」（Ctrl+Shift+T）----
  let mruOrder: string[] = []; // path 序列，最近使用在前
  let lastActivePath: string | null = null;
  const closedTabs: Array<{ path: string; route: TabState['route']; language: string | null }> = [];
  // 关闭包装在文档状态初始化后安装，由文档会话服务负责。
  // open / activate / setRoute 直接切换；脏缓冲随标签保留，关闭才确认。
  function touchMru(path: string): void {
    mruOrder = [path, ...mruOrder.filter(p => p !== path)];
  }
  /** Ctrl+Tab：切换到最近使用的其他标签（MRU 口径） */
  function activateMruNext(): void {
    const cur = activeTab()?.path;
    const next = mruOrder.find(p => p !== cur && store.tabs.some(t => t.path === p));
    if (!next) {
      // 无历史（如首切）：退化为顺序下一个
      if (store.tabs.length > 1) store.activate((store.activeIndex + 1) % store.tabs.length);
      return;
    }
    store.activate(store.tabs.findIndex(t => t.path === next));
  }
  /** Ctrl+Shift+T：按关闭序重开最近关闭的标签 */
  function reopenClosedTab(): void {
    while (closedTabs.length) {
      const t = closedTabs.shift();
      if (!t) break;
      if (!store.tabs.some(x => x.path === t.path)) {
        void workbench.docs.openPath(t.path);
        return;
      }
    }
    flash($t('msg.noClosedTab'));
  }
  /** Ctrl+Shift+W：关闭全部（脏标签逐个走关闭守卫；关闭后续关下一个，Z2-31）。
   *  净标签同步关后由 after 链继续；脏标签由确认回调续链；取消即停（剩余保留）。 */
  function closeAllTabs(): void {
    if (!store.tabs.length) return;
    workbench.docs.closeTabGuarded(store.tabs.length - 1, () => closeAllTabs());
  }

  // ---- 全局状态 ----
  let currentView: TextViewT | EditViewT | CsvViewT | CompareViewT | ImageViewT | PdfView | RichDocxViewT | import('../pptx-view/view').PptxView | import('../prose-view/view').ProseView | null = null;
  let currentMarkdown: MarkdownSurfaceT | undefined;
  let currentViewKey = '\u0000'; // 哨兵：与任何真实 key（含无标签的 ''）都不相等，确保首帧渲染空态
  let viewStatus: TextViewStatus | null = null;
  let editStatus: EditStatus | null = null;
  let cmpStatus: CompareStatus | null = null;
  let cmpView: CompareViewT | null = null;
  const conflictCompareText = new Map<string, string>();
  // 冻结对比的两侧标签：没有登记的伪标签沿用「当前编辑 / 磁盘快照」
  const compareLabels = new Map<string, { a: string; b: string }>();
  const modeMap = new Map<string, ViewMode>(); // path → 视图模式（不持久化）
  const wrapMap = new Map<string, boolean>(); // path → 软换行（会话内按标签记忆）
  const csvDelimiters = new Map<string, string>();
  const LANGUAGE_EXT: Record<string, string> = { Markdown: 'md', JSON: 'json', YAML: 'yaml', XML: 'xml', HTML: 'html', CSS: 'css', C: 'c', 'C++': 'cpp', Python: 'py', Rust: 'rs', Go: 'go', Java: 'java', JavaScript: 'js', TypeScript: 'ts', SQL: 'sql', Shell: 'sh', Batch: 'bat', PowerShell: 'ps1' };
  const tabLock = new Set<string>();
  // 测试桥：门禁可以要求把「写剪贴板文本」截进缓冲（取走自上次读取以来的全部文本），不落使用者的系统剪贴板——
  // 验证 Ctrl+C 要走完整条真实路径，而 WebView 配置目录不隔离系统剪贴板。默认不截，行为与正式运行一致。
  const clipboardWrites: string[] = [];
  const clipboardCapture = (enabled: boolean): boolean => {
    const capture = !!enabled;
    setClipboardWriteSink(capture ? text => { clipboardWrites.push(text); return Promise.resolve(true); } : undefined);
    return capture;
  };
  if (shellBridge) Object.assign(shellBridge, { clipboardCapture, clipboardWrites: () => clipboardWrites.splice(0) });
  const hlOverride = new Map<string, string>();
  /** 活动实例登记表：壳层只认当前代次的活动实例；活动实例一变就刷新菜单、工具栏与挂件。 */
  const viewActivity = new ViewActivity(() => workbench.router.mountEpoch.value, () => { workbench.chrome.refreshViewCommands(); workbench.chrome.attachScrollFrameSource(); workbench.chrome.applyActiveViewFont(); workbench.chrome.applyRulerVisible(); workbench.chrome.updateMarkers(); }); // 菜单栏控制器（Alt 助记键 open 用）
  let localRoot: string | null = null;
  // 「打开文件夹…」/最近目录显式指定的根——仅剩伪路径标签时树不清空（豁免自动清空）
  let explicitRoot = false;
  /** 最近一次显式打开的文件夹（含 ↑ 之外的所有目录根入口）：在它的根上 ↑ 改为关闭文件夹 */
  let openedFolder: string | null = null;
  let homeDirCached = 'C:\\'; // 跨文件搜索等场景的兜底根
  let docsDirCached: string | null = null;

  // ---- 视图模式与渲染 ----
  /** Markdown 文件是否可进即时渲染（≤4MiB，只读 .md 同权——
   *  所有形态都在编辑缓冲内承载，保存侧 E1003 口径统一兜底，IR 不再单独设只读闸）。
   *  体量未知（会话恢复异步窗口）按 0 乐观放行，超限由挂载守卫复核——判决收口 mode.ts。 */
  const wysiwygEligible = (tab: TabState): boolean =>
    menuWysiwygEligible(tab.language, workbench.docs.store.sizes.get(tab.path));

  const modeMeta = (tab: TabState) => ({
    language: tab.language,
    isDraft: tab.path.startsWith('draft://'),
    readonly: workbench.docs.store.readonly.has(tab.path),
    size: workbench.docs.store.sizes.get(tab.path) ?? 0,
  });

  const modeOf = (tab: TabState): ViewMode => {
    if (tab.language === 'Docx' || tab.language === 'Pptx' || tab.language === 'Pdf') return 'view';
    if (tab.language === 'Xlsx') return 'csv';
    if (tab.route !== 'text') return 'view';
    // 状态模型：modeMap 只记用户显式选择；缺省由 settings+元数据推（mode.ts 一个真相源）
    const mode = resolveMode(modeMeta(tab), settings, modeMap.get(tab.path) ?? tab.mdMode);
    if (shellBridge) shellBridge._mode = mode;
    return mode;
  };

  const modeAccessOf = (tab: TabState, mode = modeOf(tab)) =>
    modeAccess(modeMeta(tab), mode, settings.readOnlyMode === true || tabLock.has(tab.path) || tab.oversizedDraft === true);

  /** 统一入口：记录用户显式选择的模式并重渲染（替换散落的 modeMap.set+render）。
   *  切形态免确认，缓冲与脏标随标签驻留。
   *  同键切换早退——已是该形态再点菜单/快捷键不重挂不重建（切形态挂载在途时点同形态
   *  菜单项零扰动；modeMap 与 currentViewKey 双判防视图键失效时误吞真实重挂）。 */
  function isMarkdownRenderMode(mode: ViewMode): boolean {
    return mode === 'md' || mode === 'wysiwyg';
  }

  function setMode(tab: TabState, m: ViewMode): void {
    if (m !== 'csv' && tab === store.active() && !finishCell()) return;
    // 早退比较与存储都用 sanitize 裁决后的形态——若存的是请求值：
    // 被拒的形态滞留 modeMap 导致同菜单项反复点击每次重挂，且文件变小后非法形态会突然生效。
    modeMap.set(tab.path, m);
    const effective = modeOf(tab);
    modeMap.set(tab.path, effective);
    if (currentViewKey === `${tab.path}#${tab.route}#${effective}`) return;
    if (tab.language === 'Markdown') {
      store.setMarkdownMode(tab.path, effective === 'edit' || effective === 'md' || effective === 'wysiwyg' ? effective : undefined);
    }
    // 同文档渲染预览 ↔ 即时渲染原地切换：仅走视图路由的轻量切模路径 + 刷新状态栏，避免重画标签栏/目录树/标尺触发整壳重排
    if (
      tab === activeTab()
      && !currentViewKey.startsWith('\u0000')
      && currentMarkdown
      && currentMarkdown.path === tab.path
      && isMarkdownRenderMode(effective)
    ) {
      workbench.chrome.maybeRenderView();
      return;
    }
  // 同文件换形态保留缓冲与脏标；仅关闭/退出走保存确认。
    workbench.chrome.render();
  }

  const activeTab = () => store.active();
  const activeName = (): string | null => {
    const t = activeTab();
    // 与标签栏同源（不能自造 basename：对比伪标签会退化为 URL 编码串，标题栏看不出在比哪两个文件）
    return t ? tabDisplayName(t) : null;
  };

  // ---- 图床（ADR 016：应用零网络的唯一例外；未启用时零入口零连接） ----
  // 上传器会话级单例（同内容去重 + ≤2 并发队列）；出网仅 s3PutObject 一处注入。
  // 图床件随视图懒加载（imagehost 引 CM）；设置启用或编辑面挂载时补载，未加载前按零启用处理。
  let uploadActive = 0;
  return {
    get settings() { return settings; }, set settings(value) { settings = value; },
    saveSettings: settingsSave,
    store,
    activeTab,
    get currentMarkdown() { return currentMarkdown; }, set currentMarkdown(value) { currentMarkdown = value; },
    get currentView() { return currentView; }, set currentView(value) { currentView = value; },
    get explicitRoot() { return explicitRoot; }, set explicitRoot(value) { explicitRoot = value; },
    get localRoot() { return localRoot; }, set localRoot(value) { localRoot = value; },
    modeOf,
    modeAccessOf,
    activeMode: () => {
      const tab = activeTab();
      return tab ? modeOf(tab) : undefined;
    },
    LANGUAGE_EXT,
    closedTabs,
    csvDelimiters,
    get currentViewKey() { return currentViewKey; }, set currentViewKey(value) { currentViewKey = value; },
    get editStatus() { return editStatus; }, set editStatus(value) { editStatus = value; },
    hlOverride,
    get docsDirCached() { return docsDirCached; }, set docsDirCached(value) { docsDirCached = value; },
    get homeDirCached() { return homeDirCached; }, set homeDirCached(value) { homeDirCached = value; },
    modeMap,
    get mruOrder() { return mruOrder; }, set mruOrder(value) { mruOrder = value; },
    tabLock,
    get viewStatus() { return viewStatus; }, set viewStatus(value) { viewStatus = value; },
    wrapMap,
    get uploadActive() { return uploadActive; }, set uploadActive(value) { uploadActive = value; },
    isMarkdownRenderMode,
    setMode,
    activity: viewActivity,
    get cmpStatus() { return cmpStatus; }, set cmpStatus(value) { cmpStatus = value; },
    get cmpView() { return cmpView; }, set cmpView(value) { cmpView = value; },
    conflictCompareText,
    compareLabels,
    scheduleSave,
    wysiwygEligible,
    closeAllTabs,
    reopenClosedTab,
    activeName,
    applySavedTheme,
    get settingsWriteBlocked() { return blockSettingsWrite; }, set settingsWriteBlocked(value) { blockSettingsWrite = value; },
    get blockSessionWrite() { return blockSessionWrite; }, set blockSessionWrite(value) { blockSessionWrite = value; },
    get saveTimer() { return saveTimer; }, set saveTimer(value) { saveTimer = value; },
    get openedFolder() { return openedFolder; }, set openedFolder(value) { openedFolder = value; },
    resetAssetScope,
    get lastActivePath() { return lastActivePath; }, set lastActivePath(value) { lastActivePath = value; },
    touchMru,
    activateMruNext,
    get oversizedDrafts() { return oversizedDrafts; }, set oversizedDrafts(value) { oversizedDrafts = value; },
    updateSettings(patch: Partial<Settings>) { settings = { ...settings, ...patch }; },
  };

}
