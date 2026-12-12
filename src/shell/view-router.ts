/**
 * 视图路由：独占当前视图、具体视图类型、懒加载模块的挂载 / 销毁 / 暂存 / 恢复、挂载世代与滚动锚。
 * - mountView：按标签形态挂载对应视图（冲突对比 / 普通对比 / PDF / Word 富预览 / 图片 / CSV(XLSX) / 尾随台 /
 *   Markdown 三形态——源码走 EditView，渲染预览与即时渲染共用同一 PM 内核实例），世代（mountEpoch）作废迟到结果；
 *   视图模块一律按需动态 import（首屏静态图不含 CodeMirror / ProseMirror / pdf.js）。
 * - maybeRenderView：活动标签 → 视图键；换挂前保留缓冲 / 脏标 / 位置锚并写恢复快照，按体量分流同步或分批清空视图区；
 *   md ↔ wysiwyg 同文件原地切换不重挂。
 * - park/resume：源码编辑面与即时渲染面跨标签切走时暂存（隐藏宿主），切回核对无误则原样恢复；destroyView 统一释放。
 * 依赖方向：app → view-router → 各 *-view 模块（懒加载经 ctx 取绑定）、shell/view-lifecycle、shell/mount-epoch；不 import 其它壳层装配模块。
 * 本模块不保存文档状态：缓冲、脏标、编码、基线都在文档会话（ctx.documents），这里只管视图对象的生命周期。
 */
import { open as openDialog } from '@tauri-apps/plugin-dialog';
import { WYSIWYG_LIMIT, type ViewMode } from '../common/mode';
import { csvClose, xlsxOpen, zassetAllow, textOpen, textReadAll, type CsvRecordPatch, type TabState, type SessionState, type Settings } from '../common/ipc';
import type { EditView as EditViewT, EditStatus } from '../text-view/edit';
import type { PdfView } from '../pdf-view/view';
import { snapshotCompareSource } from '../compare-view/source';
import { TailBoard, type TailStatus } from '../text-view/tailboard';
import { dlgAlert, dlgConfirm, dlgPrompt, flash, type CtxMenuItem } from './chrome';
import { errorText, pptxLimitLabel, t as $t, tf as $tf } from '../common/i18n';
import { comparePair, isConflictCompare } from '../common/tab-title';
import { joinRelPath } from '../markdown-view/local-image';
import { dirOf } from '../common/paths';
import { yieldToBrowser } from '../common/yield';
import type { ScrollAnchor } from '../common/scroll-anchor';
import type { DiskBaseline } from '../common/editor-buffer';
import { ViewHostRegistry, ViewParking, ViewActivity } from './view-lifecycle';
import { compareContext, csvContext, imageContext, markdownContext, pdfContext, proseContext, slidesContext, richDocxContext, textContext, xlsxContext, type ViewZoomProvider, type WorkbenchViewContract, type WorkbenchViewProviders } from './view-capabilities';
import type { TextView as TextViewT, TextViewStatus } from '../text-view/view';
import type { CompareStatus, CompareView as CompareViewT } from '../compare-view/view';
import type { MarkdownContextHit, MarkdownLinkDraft, MarkdownSurface as MarkdownSurfaceT } from '../markdown-view/pm/view';
import type { CsvContextAction, CsvView as CsvViewT } from '../csv-view/table';
import type { ImageView as ImageViewT } from '../image-view/view';
import type { RichDocxView as RichDocxViewT } from '../docx-rich/view';
import { type SessionField, type SessionFlag, DocumentSessionStore, type SourceBuffers, type DocumentSession } from './document-session';
import type { EditorView as MarkdownEditorView } from 'prosemirror-view';
import type { MarkdownKernel } from '../markdown-view/pm/kernel';
import { MarkdownSaveQueue } from './markdown-save';
import { MarkdownKernelCache } from './markdown-kernel-cache';
import type { ColumnNumberingOptions } from '../text-view/rect';
import { MountEpoch } from './mount-epoch';
import type { Node as MarkdownNode } from 'prosemirror-model';
import type { ViewUpdate } from '@codemirror/view';
import { SidebarCtl } from './sidebar';
import { TabStore } from '../common/state';
import { isOwnedImageHostUrl } from '../markdown-view/s3-presets';
/** 列编号弹窗需要的源码编辑面读数（不把编辑器类引进壳层接口）。 */
export interface ColumnNumberingSource {
  /** 当前矩形的行数与列宽；没有矩形为 null。 */
  columnRectSize(): { lines: number; cols: number } | null;
  /** 按参数生成前 count 行的编号文本。 */
  columnNumberingPreview(options: ColumnNumberingOptions, count: number): string[];
}

export interface ParkedView {
  key: string; path: string; view: EditViewT; host: HTMLElement;
  sig: string; dirty: boolean; anchor?: ScrollAnchor;
  editStatus: EditStatus | null;
  /** 它在活动登记表里的那份描述：暂存时让出壳层，恢复换新代次，淘汰时经登记表只释放一次。 */
  activity?: WorkbenchViewContract;
}

// ---- ctx 类型（依据 app.ts 的注入字面量生成，成员随拆分自动更新；改名/收窄请改 app.ts 的绑定）----
export interface MountViewCtx {
  CompareView: import('./view-modules').ViewModules['CompareView'];
  CsvView: import('./view-modules').ViewModules['CsvView'];
  EDIT_LIMIT: import('./view-modules').ViewModules['EDIT_LIMIT'];
  EditView: import('./view-modules').ViewModules['EditView'];
  ImageView: import('./view-modules').ViewModules['ImageView'];
  RichDocxView: import('./view-modules').ViewModules['RichDocxView'];
  PptxView: import('./view-modules').ViewModules['PptxView'];
  TextView: import('./view-modules').ViewModules['TextView'];
  applyFontSize: (n: number) => void;
  applyHlOverride: (tv: TextViewT, path: string) => void;
  cmpStatus: CompareStatus | null;
  cmpView: CompareViewT | null;
  conflictCompareText: Map<string, string>;
  csvDelimiters: Map<string, string>;
  currentEncoding: (path: string) => Promise<string>;
  currentMarkdown: MarkdownSurfaceT | undefined;
  currentView: TextViewT | EditViewT | CsvViewT | CompareViewT | ImageViewT | PdfView | RichDocxViewT | null;
  /** 表格视图的右键菜单（复制单元格 / 选区 / 整行）。 */
  csvViewMenu: (actions: CsvContextAction[], x: number, y: number) => void;
  recentItems?: () => Array<{ path: string; isDir: boolean }>;
  // filled after the action registry exists
  currentViewKey: string;
  destroyParked: (p: ParkedView) => void;
  detachMarkerScroll: () => void;
  dirtyPaths: SessionField<"dirty">;
  discardedBuffers: SessionFlag;
  diskBaseline: (path: string) => DiskBaseline | null;
  documents: DocumentSessionStore;
  draftContent: SessionField<"draft">;
  editStatus: EditStatus | null;
  editViewMenu: (tab: TabState, x: number, y: number) => void;
  editorBuffers: SourceBuffers;
  encodingByPath: SessionField<"encoding">;
  ensureFileMeta: (path: string) => void;
  fileSizes: SessionField<"size">;
  hlOverride: Map<string, string>;
  ingestPmImageSources: (t: TabState, view: MarkdownEditorView, sources: Array<{ bytes: Uint8Array; mime: string; name: string }>, requestedPos?: number) => Promise<void>;
  /** 「插入 / 编辑链接」对话框（Ctrl+K、右键菜单与链接卡共用）；返回 null 表示取消。 */
  editMarkdownLink: (initial: MarkdownLinkDraft) => Promise<MarkdownLinkDraft | null>;
  /** 「插入表格」的行列数对话框；返回 null 表示取消。 */
  insertMarkdownTable: () => Promise<{ rows: number; cols: number } | null>;
  isMarkdownRenderMode: (mode: ViewMode) => boolean;
  loadCompare: typeof import('./view-modules').loadCompare;
  /** PDF 视图懒加载：pdfjs-dist 不进首屏静态闭包，挂载分支按需取模块 */
  loadPdf: typeof import('./view-modules').loadPdf;
  /** 停靠缓冲快照：随 loadEdit() 伴生就位（cm-editor-buffer 经 edit.ts 再出口），壳层不得静态引入 */
  snapshotEditorBufferState: typeof import('../common/cm-editor-buffer').snapshotEditorBufferState;
  loadCsv: typeof import('./view-modules').loadCsv;
  loadEdit: typeof import('./view-modules').loadEdit;
  loadImage: typeof import('./view-modules').loadImage;
  loadRichDocx: typeof import('./view-modules').loadRichDocx;
  loadPptx: typeof import('./view-modules').loadPptx;
  loadProse: typeof import('./view-modules').loadProse;
  loadTextView: typeof import('./view-modules').loadTextView;
  markdownProfiles: WeakMap<MarkdownKernel, { encoding: string; newline?: string | null | undefined; mixed?: boolean }>;
  /** 渲染面切到源码面时寄存的温内核（未改动即复用，见 markdown-kernel-cache.ts）。 */
  markdownKernels: MarkdownKernelCache;
  markdownSaves: MarkdownSaveQueue;
  /** 渲染面的右键菜单：由壳层菜单模块按落点上下文组装（即时渲染完整菜单 / 渲染预览严格只读）。 */
  markdownSurfaceMenu: (surface: MarkdownSurfaceT, hit: MarkdownContextHit, x: number, y: number) => void;
  markerOverlay: HTMLDivElement | null;
  menu: (items: CtxMenuItem[], x: number, y: number) => HTMLElement;
  modeOf: (tab: TabState) => ViewMode;
  /** 「列编号」结构化弹窗（宿主渲染）：读源码编辑面的矩形行数并按参数生成预览；返回 null = 取消。 */
  columnNumberingDialog: (source: ColumnNumberingSource) => Promise<ColumnNumberingOptions | null>;
  mountView: (tab: TabState, mode: ViewMode, seq?: number) => Promise<void>;
  noteSaved: (path: string, stat?: { len: number; modifiedMs: number }, clean?: boolean, session?: DocumentSession | undefined) => void;
  openExternalUrl: (url: string) => void;
  openPath: (path: string, line?: number, isDir?: boolean, opts?: { syncTree?: boolean }) => Promise<void>;
  parkedViews: ViewParking<ParkedView>;
  /** 活动实例登记表：挂载成功且代次仍有效的实例经它接管壳层。 */
  activity: ViewActivity;
  readPmImageSource: (t: TabState, node: MarkdownNode) => Promise<{ bytes: Uint8Array; mime: string; name: string }>;
  reconcileRail: () => void;
  recoveryPending: SessionField<"recovery">;
  refreshViewCommands: () => void;
  runAction?: (id: string) => void;
  renderStatus: () => void;
  replaceViaSource: (tab: TabState, seed: string) => void;
  resolvePmImageDisplay: (t: TabState, src: string) => string | null | Promise<string | null>;
  saveDirtyIfAny: (explicit: boolean) => Promise<boolean>;
  saveDraftAs: (content: string, draftPath: string) => Promise<void>;
  saveTextAs: (content: string, defaultName: string, encoding?: string, sourcePath?: string | undefined, forbidSource?: boolean) => Promise<string | null>;
  schedulePmOutline: (path: string) => void;
  scheduleSave: (s: SessionState) => void;
  scheduleStatusRender: () => void;
  /** 编辑态变化后刷新工具栏与菜单（壳层并入状态栏的同一帧）；测试替身可以不提供。 */
  scheduleViewCommandsRefresh?: () => void;
  setMode: (tab: TabState, m: ViewMode) => void;
  setTabDirty: (path: string, dirty: boolean) => void;
  settings: Settings;
  /** 设置落盘入口（会话保存只写标签列表，存不了偏好） */
  settingsSave: () => void;
  sidebarCtl: SidebarCtl;
  store: TabStore;
  syncPmOutlineCurrent: () => void;
  syncRail: () => void;
  tabLock: Set<string>;
  tailBoard: TailBoard | null;
  tailStatus: TailStatus | null;
  textViewMenu: (tab: TabState, x: number, y: number) => void;
  toggleMode: (m: 'csv') => void;
  updateMarkers: () => void;
  updateOutlineCur: (line: number) => void;
  uploadForUrl: (bytes: Uint8Array, mime: string, name: string) => Promise<string | null>;
  viewStatus: TextViewStatus | null;
  viewarea: HTMLElement;
  wrapMap: Map<string, boolean>;
  writeSnapshot: (path: string, content: string, draft: boolean) => Promise<boolean>;
  xlsxRecordProvider: import('./view-modules').ViewModules['xlsxRecordProvider'];
  workbookState?: (path: string) => { sheet: number; formulas: boolean; views: Map<number, { top: number; left: number }> };
}
// ---- ctx 类型结束 ----
/** 渲染面挂载时「解析完、挂载前」让出主线程的文档长度下限（字符）：够大时解析与挂载各是一次秒级长任务，值得分开 */
const PARSE_MOUNT_YIELD_CHARS = 256 * 1024;

export function createMountView(ctx: MountViewCtx) {
  // ---- 路由自持状态（app.ts 与其它模块经返回对象只读访问）----
  // 挂载序号：并发挂载竞态防护——较新的挂载意图使较早的在途挂载作废，
  // 作废视图立即销毁（否则其 DOM 残留在视图区、行缓存滞留内存；右轨里的组件由宿主在拆除时释放）
  const mountEpoch = new MountEpoch();
  // 切换连续性：同文件切模式前记录锚点行，新视图就绪后恢复（不再丢滚动位置）
  /** 切换前的阅读位置（1 起的源码行，保留小数：小数部分是块内偏移），按路径登记，新视图构造时取走。 */
  const switchAnchor = new Map<string, number>();
  const reloadText = new WeakMap<DocumentSession, { text: string; encoding: string }>();
  /** 取走并清除该路径的切换锚；没有锚为 undefined。 */
  const takeAnchor = (path: string): number | undefined => {
    const anchor = switchAnchor.get(path);
    if (anchor === undefined) return undefined;
    switchAnchor.delete(path);
    return anchor;
  };
  /**
   * 延后交换：同一标签在 Markdown 三形态之间互切时，新视图先在旧视图仍在场时准备好——模块加载、编码、
   * 在途保存这些异步等待都在旧视图可见时度过——直到构造新视图的那一刻才让旧视图离场（leave）。
   * 两步在同一次任务里完成，中间没有被绘制的间隙：没有空白帧，新视图也在首次呈现前就落到切换前的位置。
   */
  interface StagedSwap {
    /** 新视图的宿主：离场清空视图区时保留。 */
    keep(host: HTMLElement): void;
    /** 是否已经离场。 */
    readonly left: boolean;
    /** 让旧视图离场（暂存或销毁）并清空视图区；只执行一次。afterDestroy 在旧视图销毁之后调用。 */
    leave(afterDestroy?: () => void): void;
    /** 挂载途中被更新的意图取代（用户切回原形态 / 切到别处）：未提交的宿主直接移除，旧视图保留。 */
    cancel(): void;
  }
  /** 在途的延后交换：被更新的意图取代时撤销（宿主移除、代次推进），不让迟到的续体覆盖用户最后的形态选择。 */
  let activeStaged: StagedSwap | null = null;
  const cancelStaged = (): void => { activeStaged?.cancel(); activeStaged = null; };
  const pendingMount = new Map<string, { tab: TabState; mode: ViewMode }>(); // 挂载中收到的最新意图
  /** 对比标签重载时要带到新实例的即时状态（按标签路径登记，挂上后即取走）。 */
  const compareCarry = new Map<string, boolean>();
  /** 带行号打开 / 跳转的定位请求（按路径登记）：视图挂载完成且仍是当前标签时执行一次；
   *  挂载完成前用户已切走则作废。三种 Markdown 形态与流式查看面各走自己的定位接口。 */
  const pendingJumps = new Map<string, number>();
  function requestLineJump(path: string, line: number): void {
    if (!(line > 0) || !Number.isFinite(line)) return;
    pendingJumps.set(path, Math.round(line));
    runLineJump(path, mountEpoch.value); // 视图已经就位（同一标签再次传入 / 暂存恢复）就不等挂载，立即定位
  }
  function runLineJump(path: string, seq: number): void {
    const line = pendingJumps.get(path);
    if (line === undefined) return;
    // 已不是当前标签，或已被更新的挂载取代：作废
    if (ctx.store.active()?.path !== path || seq !== mountEpoch.value) { pendingJumps.delete(path); return; }
    const surface = ctx.currentMarkdown;
    if (surface && surface.path === path) {
      // 即时渲染 / 渲染预览：按源码行映射到块位置。面刚接上 DOM 时排版可能还没稳定，下一帧再定位
      requestAnimationFrame(() => {
        if (pendingJumps.get(path) !== line || ctx.currentMarkdown !== surface) return;
        surface.scrollToSourceLine(line, 'content');
        pendingJumps.delete(path);
        // 字体就绪前排版还会变（网页字体、公式晚于首帧改变上方的高度）：字体就绪后按同一目标复核一次。
        // 期间用户已经滚动（位置不在刚才的落点上）或已切走，就不再打扰
        const fonts = document.fonts;
        if (!fonts || fonts.status === 'loaded') return;
        const landed = surface.scrollFrameGeometry().scrollTop;
        void fonts.ready.then(() => {
          if (ctx.currentMarkdown !== surface || ctx.store.active()?.path !== path) return;
          if (Math.abs(surface.scrollFrameGeometry().scrollTop - landed) > 4) return;
          surface.scrollToSourceLine(line, 'content');
        });
      });
      return;
    }
    // 当前显示的必须正是这个路径的视图（切标签后旧视图可能还没拆，不能定位到别人身上）
    if (ctx.currentViewKey.split('#')[0] !== path) return;
    if (ctx.currentView instanceof ctx.TextView) {
      void ctx.currentView.goToLine(line, undefined, true);
      pendingJumps.delete(path);
    } else if (ctx.currentView instanceof ctx.EditView) {
      if (!ctx.currentView.view) return; // 源码面还在挂载（正文未到）：等挂载完成的回调
      ctx.currentView.goToLine(line);
      pendingJumps.delete(path);
    } else if (ctx.currentView) {
      // 已挂上的是表格、工作簿、PDF 等没有「行」的概念的形态：这次定位当场作废，不留到日后切到源码时突然跳转。
      // 视图还未接上（同键挂载进行中）则留着，等挂载完成的回调
      pendingJumps.delete(path);
    }
  }
  const modeLock = { get: (path: string): boolean => mountEpoch.locked(path), set: (path: string, on: boolean): void => { if (on) mountEpoch.lock(path); else mountEpoch.unlock(path); } };
  const workbookViewport = new Map<string, { sheet: number; formulas: boolean; views: Map<number, { top: number; left: number }> }>();
  function workbookState(path: string): { sheet: number; formulas: boolean; views: Map<number, { top: number; left: number }> } {
    let state = workbookViewport.get(path);
    if (!state) {
      state = { sheet: 0, formulas: false, views: new Map() };
      workbookViewport.set(path, state);
    }
    return state;
  }
  ctx.workbookState = workbookState;
  /** 视图键与壳层的渲染键同源：路径#路由#形态。 */
  const viewKey = (tab: TabState, mode: ViewMode): string => `${tab.path}#${tab.route}#${mode}`;
  /** 源码编辑面 → 它的活动描述：暂存与恢复时按视图实例找回。 */
  const sourceActivity = new WeakMap<object, WorkbenchViewContract>();
  const tabLocked = (tab: TabState): boolean =>
    ctx.settings.readOnlyMode === true || ctx.tabLock.has(tab.path) ||
    // 恢复时超 10MB 编辑上限的草稿（正文保留在会话）：只读挂载，上限保护不弱化
    tab.oversizedDraft === true;
  /** 源码编辑面的能力描述：中段按标签语言现算；可编辑性随标签锁与全局只读实时变化。 */
  /** 全局字号（设置 fontSize）作为视图的字号提供者：读偏好，写入经壳层同一入口（派发到当前视图并持久化）。
   *  源码、流式、表格与对比视图的字号都挂在同一偏好上。 */
  const fontZoom = (): ViewZoomProvider => ({ get: () => ctx.settings.fontSize ?? 12, set: n => ctx.applyFontSize(n) });
  /** 渲染面（预览 / 即时渲染共用同一 PM 文档）的活动描述：中段同一份（格式钮留位），可编辑性随面的只读状态实时变化。
   *  面的销毁仍由 destroyView 负责（两形态不暂存），这里只登记能力，不重复释放。 */
  const openRenderActivity = (surface: MarkdownSurfaceT, key: string, epoch: number): WorkbenchViewContract =>
    ctx.activity.open({
      tabKey: key, instance: surface, epoch,
      providers: {
        context: () => markdownContext(),
        edit: { get canEdit() { return !surface.isReadOnly; }, reasonKey: 'action.readOnly' },
        zoom: fontZoom(), // 正文随字号偏好等比缩放（syncMdFontSize）
      },
      hooks: { release: () => void 0 },
    });
  /** 表格视图 → 它的活动描述：原地换表、切走暂存与切回恢复时按实例找回。 */
  const csvActivity = new WeakMap<object, WorkbenchViewContract>();
  /** 表格视图的活动描述：中段按表格语言（CSV/TSV 的源码 | 表格切换与分隔符、Excel 的公式开关），可编辑性读实例
   *  （CSV 按原能力可编辑、Excel 只读）。表格不是右轨参与者、非等宽文本（没有标尺目标）。 */
  const openCsvActivity = (csv: object, tab: TabState, host: HTMLElement, epoch: number): WorkbenchViewContract => {
    const instance = csv as InstanceType<typeof ctx.CsvView>;
    const entry = ctx.activity.open({
      tabKey: viewKey(tab, 'csv'), instance, epoch,
      providers: {
        context: () => (tab.language === 'Xlsx' ? xlsxContext() : csvContext()),
        edit: { get canEdit() { return instance.canEdit; }, reasonKey: 'action.readOnly' },
        zoom: fontZoom(),
      },
      // 登记表保证 release 只调用一次：关闭 / 淘汰 / 迟到都走这一条释放路径（暂存中的实例不在此列）。
      hooks: { release: () => { host.remove(); instance.destroy(); } },
    });
    csvActivity.set(csv, entry);
    return entry;
  };
  const sourceProviders = (tab: TabState, view: EditViewT): WorkbenchViewProviders => ({
    context: () => (tab.language === 'Markdown' ? markdownContext() : textContext()),
    edit: { get canEdit() { return !tabLocked(tab); }, reasonKey: 'action.readOnly' },
    zoom: fontZoom(),
    // 源码面是等宽文本——列标尺的目标是编辑器的滚动容器（内核就绪前为空，宿主据此收起标尺整行）
    ruler: { get target(): HTMLElement | null { return view.view?.scrollDOM ?? null; } },
  });
  async function mountView(tab: TabState, mode: ViewMode, seq = mountEpoch.value, stage: StagedSwap | null = null): Promise<void> {
    const documentSession = ctx.documents.ensure(tab.path);
    if (modeLock.get(tab.path)) {
      // 上一次挂载未完成：记住最新意图，待其结束后重放（避免模式切换被丢弃）
      pendingMount.set(tab.path, { tab, mode });
      return;
    }
    modeLock.set(tab.path, true);
    pendingMount.delete(tab.path);
    // 作废判定：完成时已有更新的挂载意图 → 立即销毁刚建好的视图（防孤儿视图残留缩略图等全局挂件）
    const stale = (): boolean => seq !== mountEpoch.value;
    const reloaded = reloadText.get(documentSession);
    try {
      ctx.ensureFileMeta(tab.path);
      // 冲突对比伪标签（compare-conflict://<磁盘路径>）：A 侧是冻结的内存文本而非磁盘文件——
      // 数据源走快照会话（打开即冻结、翻页不漂移），行跳转/应用写入/输入轮询/字节徽标全部关闭。
      if (isConflictCompare(tab.path)) {
        const diskPath = comparePair(tab.path)?.[1];
        const memoryText = ctx.conflictCompareText.get(tab.path);
        if (!diskPath || memoryText === undefined) {
          // 冻结文本只属于当前进程；无从重建时如实关闭，不以空对比或路径对比冒充。
          ctx.store.closeByPath(tab.path);
          return;
        }
        try {
          await ctx.loadCompare();
        } catch (err) {
          flash($tf('err.openFail', errorText(err)));
          return;
        }
        if (stale()) return;
        const cmpHost = document.createElement('div');
        cmpHost.className = 'view-host';
        ctx.viewarea.appendChild(cmpHost);
        const cv = new ctx.CompareView(cmpHost, '', diskPath, {
          isReadOnly: () => ctx.settings.readOnlyMode === true || ctx.tabLock.has(tab.path),
          onClose: () => ctx.store.close(ctx.store.activeIndex),
          onStatus: (s: CompareStatus) => {
            ctx.cmpStatus = s;
            ctx.scheduleStatusRender();
          },
          flash,
          onPrefs: (prefs) => {
            ctx.settings.cmpLayout = prefs.cmpLayout;
            ctx.settings.cmpWrap = prefs.cmpWrap;
            ctx.settingsSave();
          },
        }, false, false, snapshotCompareSource(memoryText, diskPath, { a: $t('cmp.currentEdit'), b: $t('cmp.diskSnapshot') }));
        // 先登记所有权再收尾——挂载期间切标签由 destroyView 释放它，迟到的续体只释放自身
        const conflictActivity = ctx.activity.open({
          tabKey: viewKey(tab, mode), instance: cv, epoch: seq,
          providers: {
            context: () => compareContext(), compare: { frozen: true }, edit: { canEdit: false, reasonKey: 'action.readOnly' }, zoom: fontZoom(),
            toggles: { wrap: () => cv.isWrapOn(), onlyDiff: () => cv.isOnlyDiffOn(), layout: () => cv.currentLayout() },
          },
          hooks: { release: () => { cv.destroy(); cmpHost.remove(); } }, // 销毁即释放快照会话
        });
        cv.setLayout(ctx.settings.cmpLayout === 'unified' ? 'unified' : 'side');
        cv.setWrap(ctx.settings.cmpWrap !== false);
        if (!ctx.activity.activate(conflictActivity)) return; // 迟到结果不得落入已换挂的宿主
        ctx.currentView = cv;
        ctx.cmpView = cv;
        cv.setFontSize(ctx.settings.fontSize ?? 12);
        return;
      }
      // 对比伪标签（compare://A|B，两个路径 encodeURIComponent）
      if (tab.path.startsWith('compare://')) {
        const [ea, eb] = tab.path.slice('compare://'.length).split('|');
        try {
          await ctx.loadCompare();
        } catch (err) {
          flash($tf('err.openFail', errorText(err)));
          return;
        }
        if (stale()) return; // 模块解析期间已有新挂载意图——迟到续体不得写入共享宿主
        // 独立宿主：视图销毁时清空的是自己的宿主，不能波及视图区里切标签暂存的其他视图
        const cmpHost = document.createElement('div');
        cmpHost.className = 'view-host';
        ctx.viewarea.appendChild(cmpHost);
        const cv = new ctx.CompareView(cmpHost, decodeURIComponent(ea), decodeURIComponent(eb), {
          isReadOnly: () => ctx.settings.readOnlyMode === true || ctx.tabLock.has(tab.path),
          onClose: () => ctx.store.close(ctx.store.activeIndex),
          onStatus: (s: CompareStatus) => {
            ctx.cmpStatus = s;
            ctx.scheduleStatusRender();
          },
          flash,
          // 行点击跳转：活动标签直达 / 已开激活 / 未开则打开（openPath anchor 机制）
          onPrefs: (prefs) => {
            ctx.settings.cmpLayout = prefs.cmpLayout;
            ctx.settings.cmpWrap = prefs.cmpWrap;
            ctx.settingsSave();
            ctx.refreshViewCommands();
          },
          // 折行 / 仅看差异 / 布局变化：工具栏选中态读活动描述的当前值，变化后刷新
          onStateChanged: () => ctx.refreshViewCommands(),
          // 输入文件在磁盘被改写后的「重新加载」：经壳层路由原地重挂（先拆后挂），currentView / cmpView 与
          // 活动描述随之指向新的存活实例——不再让壳层攥着一个已销毁、只靠转发起作用的旧实例。
          onReload: () => {
            const current = ctx.store.active();
            if (!current || current.path !== tab.path) return;
            compareCarry.set(tab.path, cv.isOnlyDiffOn());
            modeLock.set(tab.path, false);
            remountView(current, mode);
          },
          onSwap: () => {
            const swapped = `compare://${eb}|${ea}`;
            if (tab.path === swapped) return;
            modeLock.set(tab.path, false);
            // renamePath → emit() → render() 已按新键拆旧挂新；这里再显式挂一次就是双重挂载
            ctx.store.renamePath(tab.path, swapped, true);
          },
          onJump: (path: string, line: number) => {
            void (async () => {
              const existing = ctx.store.tabs.find(item => item.path === path);
              if (existing && existing.route !== 'text') ctx.store.setRoute(path, 'text', { lock: true });
              switchAnchor.set(path, line);
              const act = ctx.store.active();
              if (act && act.path === path && ctx.currentView instanceof ctx.TextView) {
                void ctx.currentView.goToLine(line, undefined, true);
                return;
              }
              if (act && act.path === path && ctx.currentView instanceof ctx.EditView) {
                ctx.currentView.goToLine(line);
                return;
              }
              await ctx.openPath(path, line);
            })();
          },
        });
        // 与冲突快照同法：先登记所有权，迟到的续体只释放自身
        const compareActivity = ctx.activity.open({
          tabKey: viewKey(tab, mode), instance: cv, epoch: seq,
          providers: {
            context: () => compareContext(), compare: { frozen: false }, edit: { canEdit: false, reasonKey: 'action.readOnly' }, zoom: fontZoom(),
            // 工具栏双态开关读当前实例的实时值
            toggles: { wrap: () => cv.isWrapOn(), onlyDiff: () => cv.isOnlyDiffOn(), layout: () => cv.currentLayout() },
          },
          hooks: { release: () => { cv.destroy(); cmpHost.remove(); } },
        });
        if (!ctx.activity.activate(compareActivity)) return;
        ctx.currentView = cv;
        ctx.cmpView = cv;
        cv.setLayout(ctx.settings.cmpLayout === 'unified' ? 'unified' : 'side');
        cv.setWrap(ctx.settings.cmpWrap !== false);
        // 输入文件改写后的重载：把上一个个体的「仅看差异」选择带到新实例（它不是持久化偏好）
        const carried = compareCarry.get(tab.path);
        if (carried !== undefined) { cv.setOnlyDiff(carried); compareCarry.delete(tab.path); ctx.refreshViewCommands(); }
        cv.setFontSize(ctx.settings.fontSize ?? 12); // 对比视图行距随字号派生（初始带上保存值）
        return;
      }
      // 尾随台伪标签
      if (tab.path === 'tail://') {
        const tailHost = document.createElement('div');
        tailHost.className = 'view-host';
        ctx.viewarea.appendChild(tailHost);
        const tb = new TailBoard(tailHost, {
          onPick: async () => ((await openDialog({ multiple: false })) as string | null) ?? null,
          intervalMs: 1200, // 轮询间隔固定值（不提供设置项）
          onStatus: s => {
            ctx.tailStatus = s;
            ctx.scheduleStatusRender();
          },
        });
        // 尾随台也有一份活动描述——多源 / 暂停 / 跟随是它自己的板内动作，没有文档能力：中段为空、
        // 不声明编辑控制（改写类动作说明「不支持」）、无字号 / 右轨 / 标尺。释放经登记表，与其它视图同一条路。
        if (stale()) { tb.destroy(); tailHost.remove(); return; }
        ctx.tailBoard = tb;
        ctx.activity.activate(ctx.activity.open({
          tabKey: viewKey(tab, mode), instance: tb, epoch: seq,
          providers: { context: () => [] },
          hooks: { release: () => { tb.destroy(); tailHost.remove(); if (ctx.tailBoard === tb) ctx.tailBoard = null; } },
        }));
        return;
      }
      // 恢复与新开共用此入口；文件级授权必须早于任何字节 fetch。
      if (tab.route === 'pdf') {
        let pdfActivity: WorkbenchViewContract | null = null;
        try {
          await zassetAllow(tab.path);
          if (stale()) return;
          const { PdfView } = await ctx.loadPdf();
          if (stale()) return; // 模块解析期间已有新挂载意图——迟到续体不得构造视图
          const pdfHost = document.createElement('div'); pdfHost.style.cssText = 'height:100%';
          ctx.viewarea.appendChild(pdfHost);
          const pv = new PdfView(pdfHost, tab.path, path => ctx.store.setRoute(path, 'text'));
          // 加载等待期就登记所有权（切标签即中止并销毁，不等挂载完成）；挂载完成且代次仍有效才接管壳层。
          // PDF 保留自己的阅读导航与相对缩放（中段动作），不是字号偏好；分页右轨给选页小地图、无列标尺。
          pv.onRailChange = () => ctx.reconcileRail(); // 文档就绪 / 页数变化 → 右轨重新对账
          pv.onRailSync = () => ctx.syncRail(); // 当前页变化 → 右轨按帧同步
          pdfActivity = ctx.activity.open({
            tabKey: viewKey(tab, mode), instance: pv, epoch: seq,
            providers: { context: () => pdfContext(), edit: { canEdit: false, reasonKey: 'action.readOnly' } },
            hooks: { release: () => { pv.destroy(); pdfHost.remove(); } },
          });
          await pv.mount();
          if (stale()) { ctx.activity.release(pdfActivity); return; } // 迟到：只释放自身（登记表保证只销毁一次）
          if (!ctx.activity.activate(pdfActivity)) return;
          ctx.currentView = pv;
          ctx.sidebarCtl?.refreshOutlineState();
        } catch (err) {
          ctx.activity.release(pdfActivity); // 已创建的实例随登记表释放；授权失败时无事可释放
          if (!stale()) flash($tf('err.openFail', errorText(err)));
        }
        return;
      }

      // Word 富预览：route='rich'（docx/docm/dotx/dotm 默认）；渲染失败回退文本投影。
      // 文件级授权早于任何字节 fetch（照 pdf 分支）。
      if (tab.route === 'rich') {
        // 实例一创建就登记所有权，挂载完成且代次仍有效才接管壳层（写入 currentView）。
        // currentView 必须在 await mount() 之后才写入：提前写入的话切标签时 destroyView 销毁一次，迟到的续体再销毁
        // 一次；未就绪的实例还会提前点亮 Word 专属动作。
        let richActivity: WorkbenchViewContract | null = null;
        try {
          await zassetAllow(tab.path);
          if (stale()) return;
          const mod = await ctx.loadRichDocx();
          if (stale()) return;
          const richHost = document.createElement('div');
          richHost.style.cssText = 'height:100%';
          ctx.viewarea.appendChild(richHost);
          const rv = new mod.RichDocxView(
            richHost,
            tab.path,
            (path: string, reason: string) => {
              // 回退 = 路由切文本投影（重建挂载）+ 如实提示原因
              ctx.store.setRoute(path, 'text');
              flash($tf('docxRich.fallback', reason));
            },
            (msg: string) => flash(msg),
            // 文档内的 http(s) / mailto 外链交系统浏览器（与渲染面同一安全通道）；页内书签留在视图里定位
            (url: string) => ctx.openExternalUrl(url),
          );
          richActivity = ctx.activity.open({
            tabKey: viewKey(tab, mode), instance: rv, epoch: seq,
            providers: {
              context: () => richDocxContext(), edit: { canEdit: false, reasonKey: 'action.readOnly' },
              toggles: { revisions: () => rv.isRevisionsOpen() },
            },
            hooks: { release: () => { rv.destroy(); richHost.remove(); } },
          });
          rv.onRevisionsChanged = () => ctx.refreshViewCommands();
          rv.onRailChange = () => ctx.reconcileRail(); // 分页完成 → 选页小地图就绪
          rv.onRailSync = () => ctx.syncRail(); // 当前页变化 → 右轨按帧同步
          rv.setPaper(ctx.settings.docxPaper === 'white' ? 'white' : 'theme');
          await rv.mount();
          if (!ctx.activity.activate(richActivity)) return; // 迟到：已自行释放
          ctx.currentView = rv;
          ctx.sidebarCtl?.refreshOutlineState();
        } catch (err) {
          ctx.activity.release(richActivity);
          if (!stale()) {
            flash($tf('docxRich.fallback', errorText(err)));
            ctx.store.setRoute(tab.path, 'text');
          }
        }
        return;
      }
      // 幻灯片卡片：route='slides'（pptx/dps 默认）。失败回退文本投影，不锁路由。
      if (tab.route === 'slides') {
        let slidesActivity: WorkbenchViewContract | null = null;
        try {
          const mod = await ctx.loadPptx();
          if (stale()) return;
          const host = document.createElement('div');
          host.style.cssText = 'height:100%';
          ctx.viewarea.appendChild(host);
          const deck = new mod.PptxView(host, tab.path, {
            flash,
            onFallback: (path, reason) => {
              ctx.store.setRoute(path, 'text');
              flash($tf('pptx.fallback', pptxLimitLabel(String(reason instanceof Error ? reason.message : reason))));
            },
          });
          // 实例一创建就登记所有权；挂载完成且代次仍有效才接管壳层。幻灯片保留翻页 / 相对缩放（中段动作），
          // 字号偏好经 setFontSize 应用到文字；只读、分页右轨给选页小地图、无列标尺。currentView 在 await mount() 之后才写入
          // 并另挂 viewCleanup：切走时两条路径各销毁一次，未就绪的实例还会提前点亮幻灯片动作。
          deck.onRailChange = () => ctx.reconcileRail(); // 幻灯片渲染完成 → 选页小地图就绪
          deck.onRailSync = () => ctx.syncRail(); // 当前页变化 → 右轨按帧同步
          slidesActivity = ctx.activity.open({
            tabKey: viewKey(tab, mode), instance: deck, epoch: seq,
            providers: {
              context: () => slidesContext(),
              edit: { canEdit: false, reasonKey: 'action.readOnly' },
              zoom: { get: () => ctx.settings.fontSize ?? 12, set: n => deck.setFontSize(n) },
            },
            hooks: { release: () => { deck.destroy(); host.remove(); } },
          });
          await deck.mount();
          if (stale()) { ctx.activity.release(slidesActivity); return; } // 迟到：只释放自身（登记表保证只销毁一次）
          if (!ctx.activity.activate(slidesActivity)) return;
          ctx.currentView = deck as unknown as typeof ctx.currentView;
          ctx.sidebarCtl?.refreshOutlineState();
        } catch (err) {
          ctx.activity.release(slidesActivity); // 已创建的实例随登记表释放；模块加载失败时无事可释放
          if (!stale()) {
            flash($tf('pptx.fallback', pptxLimitLabel(errorText(err))));
            ctx.store.setRoute(tab.path, 'text');
          }
        }
        return;
      }

      if (tab.route === 'prose') {
        let proseActivity: WorkbenchViewContract | null = null;
        try {
          const mod = await ctx.loadProse();
          if (stale()) return;
          const host = document.createElement('div');
          host.style.cssText = 'height:100%';
          ctx.viewarea.appendChild(host);
          const reader = new mod.ProseView(host, tab.path, {
            flash,
            // 旧文档阅读面是右轨参与者——滚动、补窗与采样交付后请求右轨同步（宿主按帧合并）
            onRailSync: () => ctx.syncRail(),
            onFallback: (path, reason) => {
              ctx.store.setRoute(path, 'text');
              flash($tf('prose.fallback', String(reason instanceof Error ? reason.message : reason)));
            },
          });
          // 实例一创建就登记所有权，挂载完成且代次仍有效才接管壳层。阅读面是右轨参与者、非等宽文本
          //（没有列标尺目标）；只读段落，字号是阅读字号。不暂存：切走即由登记表释放一次。
          proseActivity = ctx.activity.open({
            tabKey: viewKey(tab, mode), instance: reader, epoch: seq,
            providers: {
              context: () => proseContext(),
              edit: { canEdit: false, reasonKey: 'action.readOnly' },
              zoom: { get: () => ctx.settings.fontSize ?? 12, set: n => reader.setFontSize(n) },
              rail: { participant: reader },
            },
            hooks: { release: () => { reader.destroy(); host.remove(); } },
          });
          await reader.mount();
          if (stale()) { ctx.activity.release(proseActivity); return; } // 迟到：只释放自身（登记表保证只销毁一次）
          if (!ctx.activity.activate(proseActivity)) return;
          ctx.currentView = reader as unknown as typeof ctx.currentView;
          ctx.sidebarCtl?.refreshOutlineState();
        } catch (err) {
          ctx.activity.release(proseActivity); // 已创建的实例随登记表释放；模块加载失败时无事可释放
          if (!stale()) {
            flash($tf('prose.fallback', errorText(err)));
            ctx.store.setRoute(tab.path, 'text');
          }
        }
        return;
      }
      // 图片视图：route='image'（png/jpg/gif/webp/svg/bmp）
      if (tab.route === 'image') {
        let imageActivity: WorkbenchViewContract | null = null;
        try {
          await ctx.loadImage();
          if (stale()) return; // 迟到续体不得触碰共享宿主
          // ImageView.mount 会清空宿主：挂独立包装层（同法见 TextView/CSV），stale 只移除自身节点，
          // 绝不清掉可能已就位的新视图/空态
          const imgHost = document.createElement('div');
          imgHost.style.cssText = 'height:100%'; // .img-view 高度按宿主百分比
          ctx.viewarea.appendChild(imgHost);
          const iv = new ctx.ImageView(imgHost, tab.path);
          iv.onContextMenu = (event: MouseEvent) => ctx.menu([[$t('img.copy'), () => { void iv.copyImage(); }]], event.clientX, event.clientY);
          // 实例一创建就登记所有权；挂载完成且代次仍有效才接管壳层。
          // 图片保留自己的图像动作（适配 / 原始 / 缩放 / 旋转），不是字号偏好；无右轨、无列标尺。
          imageActivity = ctx.activity.open({
            tabKey: viewKey(tab, mode), instance: iv, epoch: seq,
            providers: { context: () => imageContext(), edit: { canEdit: false, reasonKey: 'action.readOnly' } },
            hooks: { release: () => { iv.destroy(); imgHost.remove(); } },
          });
          await iv.mount();
          if (stale()) { ctx.activity.release(imageActivity); return; } // 迟到：只释放自身（登记表保证只销毁一次）
          if (!ctx.activity.activate(imageActivity)) return;
          ctx.currentView = iv;
        } catch (err) {
          ctx.activity.release(imageActivity);
          if (!stale()) flash($tf('err.openFail', errorText(err)));
        }
        return;
      }

      if (mode === 'edit') {
        // 从渲染面切来：先排在途保存前面的保存完成，再取内核里的最新文本。常规顺序下渲染面此刻已经卸载；
        // 延后交换（stage）下它仍在场上，下面另有复核。
        const rich = ctx.documents.getMarkdownContent(tab.path);
        let fromMarkdown: { text: string; revision: number } | undefined;
        if (rich?.kind === 'rich') {
          try {
            await ctx.markdownSaves.drain(rich.kernel);
            if (stale()) return;
            fromMarkdown = { text: rich.kernel.getMarkdown(), revision: rich.kernel.revision };
          } catch (error) {
            if (!stale()) flash($tf('err.openFail', errorText(error)));
            if (!stale()) ctx.setMode(tab, rich.kernel.mode);
            return;
          }
        }
        // 文件已不在（会话恢复指向被删文件 / 外部删除后切标签）时 currentEncoding 抛「无法确定原编码」：
        // 降级 UTF-8 继续（与另存为的 UTF-8 兜底口径一致），读取错误交由既有错误路径提示。
        // 编码（textOpen 已按路径备忘）与编辑模块加载互不依赖，并行进行；模块加载失败走既有的打开失败提示。
        const encPromise = ctx.currentEncoding(tab.path).catch(() => 'UTF-8');
        try {
          await ctx.loadEdit();
        } catch (err) {
          flash($tf('err.openFail', errorText(err)));
          return;
        }
        const enc = await encPromise;
        if (stale()) return; // 探测 / 加载期间已有新挂载意图：不向共享宿主构造视图
        const recovered = ctx.recoveryPending.get(tab.path);
        ctx.recoveryPending.delete(tab.path);
        // 延后交换的复核：等待期间（在途保存、首次加载编辑模块都是真实的异步等待）渲染面若又被编辑，
        // 上面取的文本已不是最新的——放弃这次挂载，按最新状态重来（旧视图仍在场，不受影响）
        if (stage && fromMarkdown && rich?.kind === 'rich' && rich.kernel.revision !== fromMarkdown.revision) {
          pendingMount.set(tab.path, { tab, mode });
          return;
        }
        // 独立宿主：切标签时整块隐藏暂存（见 parkCurrentView）
        const editHost = viewHosts.create(ctx.viewarea);
        stage?.keep(editHost);
        // 内核交接：渲染面卸载后内核并不销毁。源码面接手文档期间，只要源码里没有改动，切回渲染面时
        // 原样复用这个内核（不重新解析，撤销历史也在，见 markdown-kernel-cache.ts）。重载与崩溃恢复以
        // 磁盘 / 快照为权威，内核连同它的寄存条目一起作废。
        const keepWarm = !!fromMarkdown && rich?.kind === 'rich' && !recovered && !reloaded;
        const handoff = (): void => {
          if (keepWarm && rich?.kind === 'rich' && fromMarkdown) {
            const detached = ctx.documents.detachMarkdownContent(tab.path);
            if (detached === rich) ctx.markdownKernels.put(tab.path, fromMarkdown.text, rich.kernel, tab);
            else ctx.documents.clearMarkdownContent(tab.path); // 会话里已不是这个内核：按丢弃处理
          } else {
            ctx.documents.clearMarkdownContent(tab.path);
            ctx.markdownKernels.discard(tab.path);
          }
        };
        // 首帧落位：切换前的阅读位置（源码行）在编辑器构造的同一次任务里滚到位，优先于缓冲携带的滚动位置
        const anchor = takeAnchor(tab.path);
        const profile = rich?.kind === 'rich' ? ctx.markdownProfiles.get(rich.kernel) : undefined;
        let self: EditViewT | null = null;
        // 列编号弹窗需要的读数经 self 转给构造出来的编辑面（构造完成前弹窗不会被打开）
        const columnSource: ColumnNumberingSource = {
          columnRectSize: () => self?.columnRectSize() ?? null,
          columnNumberingPreview: (options, count) => self?.columnNumberingPreview(options, count) ?? [],
        };
        const ev = new ctx.EditView(editHost, {
          path: tab.path.startsWith('draft://') ? null : tab.path,
          expectedDisk: ctx.diskBaseline(tab.path),
          language: tab.language,
          encoding: enc,
          initialDoc: fromMarkdown?.text ?? (tab.path.startsWith('draft://')
            ? ctx.draftContent.get(tab.path) ?? tab.draftContent ?? ''
            : recovered?.content ?? reloaded?.text),
          // 脏标在构造这一刻读内核（等待期间可能有保存刚刚完成）
          startDirty: (fromMarkdown && rich?.kind === 'rich' ? rich.kernel.dirty : undefined)
            ?? (!!recovered || (tab.path.startsWith('draft://') && typeof tab.draftContent === 'string')),
          buffer: ctx.editorBuffers.get(tab.path),
          initialLine: anchor === undefined ? undefined : Math.max(1, Math.round(anchor)),
          // 行尾基线随内核带过来：编辑器不必为取它再读一次盘，构造期间没有任何异步等待
          fileMeta: fromMarkdown && profile ? { newline: profile.newline ?? null, mixed: profile.mixed === true } : undefined,
          onDocChange: (_update: ViewUpdate) => { if (!ctx.documents.isCurrent(documentSession)) return; ctx.documents.changed(documentSession); },
          readOnly: ctx.settings.readOnlyMode === true || ctx.tabLock.has(tab.path) || tab.oversizedDraft === true,
          wrap: ctx.wrapMap.get(tab.path) === true,
          columnMode: ctx.settings.columnMode === true,
          // 三个入口（工具栏、状态栏 COL 灯、Alt+C）都经编辑面的 toggleColumnMode：在这里统一写盘，重启后沿用
          onColumnModeChange: on => { ctx.settings.columnMode = on; ctx.settingsSave(); },
          // Markdown 源码面 Ctrl+/ 与菜单 / 帮助同一动作：源码 ⇄ 即时渲染（其它语言仍由编辑器切注释）
          onToggleInstant: () => { ctx.runAction?.('view.toggleInstant'); },
          showLineNumbers: ctx.settings.showLineNumbers !== false,
          onRailSync: () => ctx.syncRail(), // 滚动与语法解析器就位 → 请求右轨同步
          selectionHl: ctx.settings.selectionHl !== false,
          invisibleOn: ctx.settings.showInvisible === true,
          restoreBookmarks: tab.bookmarks,
          onBookmarksChange: (p: string, bm: number[]) => ctx.store.setBookmarks(p, bm),
          onStatus: (s: EditStatus) => {
            if (!ctx.documents.isCurrent(documentSession)) return;
            if (self && ctx.currentView !== self) { // 暂存中的视图：只记标签脏标，不写当前视图的全局状态
              ctx.setTabDirty(tab.path, s.dirty);
              return;
            }
            ctx.editStatus = s;
            if (tab.path.startsWith('draft://')) {
              // 草稿懒序列化：不在这里全文比对，只调度防抖的会话保存；落盘时 captureDrafts 才取当前全文
              ctx.scheduleSave(ctx.store.session());
            }
            ctx.setTabDirty(tab.path, s.dirty);
            ctx.scheduleStatusRender();
            // 撤销 / 重做深度、选区有无都随这次上报变化：工具栏要跟着读一次新状态
            ctx.scheduleViewCommandsRefresh?.();
            ctx.updateOutlineCur(s.line);
          },
          onFlash: (msg: string) => flash(msg),
          onSaveAsNeeded: (content: string) => {
            // 草稿走 saveDraftAs：成功后标签关联新文件；真文件另存为仅落盘副本（标签保持原文件）
            if (tab.path.startsWith('draft://')) void ctx.saveDraftAs(content, tab.path);
            else void ctx.saveTextAs(content, tab.path.split(/[\\/]/).pop() ?? 'untitled.txt', 'UTF-8', tab.path);
          },
          onAlert: dlgAlert,
          onConfirm: dlgConfirm,
          onPrompt: dlgPrompt,
          onContextMenu: (x: number, y: number) => ctx.editViewMenu(tab, x, y),
          onColumnNumbering: () => ctx.columnNumberingDialog(columnSource),
          fontSize: ctx.settings.fontSize ?? 12,
          onFontSize: (n: number) => ctx.applyFontSize(n),
          onSaved: (p: string, stat?: { len: number; modifiedMs: number }, clean?: boolean) => ctx.noteSaved(p, stat, clean, documentSession),
          // 挂载完成回调：编辑器内核就绪后对账右轨——源码编辑面只提供数据，缩略图组件由壳层的右轨宿主创建。
          onReady: () => {
            // 编辑面列标尺：视图就绪后重建（构造期 view 尚未创建，早调会拿不到滚动容器）。
            ctx.updateMarkers();
            ctx.reconcileRail();
            // 带行号打开的定位要等内核：被更新的挂载取代的迟到回调不碰。
            if (seq === mountEpoch.value) runLineJump(tab.path, seq);
          },
        });
        // 提交点：编辑器已建成并落在目标行，这一刻才让旧视图离场——两步在同一次任务里，中间没有被绘制的间隙
        if (stage) stage.leave(handoff); else handoff();
        ev.setLanguage(tab.language);
        {
          const ov = ctx.hlOverride.get(tab.path);
          if (ov === '') ev.setLanguage(null);
          else if (ov && ov !== 'auto') ev.setLanguage(ov);
        }
        const sourceEntry = ctx.activity.open({
          tabKey: viewKey(tab, mode), instance: ev, epoch: seq, providers: sourceProviders(tab, ev),
          hooks: { release: () => { ev.destroy(); editHost.remove(); } },
        });
        if (!ctx.activity.activate(sourceEntry)) { editHost.remove(); return; } // 迟到：实例已自行销毁
        self = ev;
        viewHosts.register(ev, editHost);
        sourceActivity.set(ev, sourceEntry);
        ctx.currentView = ev;
        ctx.renderStatus();
        if (recovered) {
          // 崩溃恢复：恢复的缓冲即脏；基线不匹配提示磁盘已变化
          ctx.setTabDirty(tab.path, true);
          if (recovered.diskChanged) flash($t('rec.diskChanged'));
        }
        return;
      }
      if (ctx.isMarkdownRenderMode(mode)) {
        const renderMode = mode === 'md' ? 'md' : 'wysiwyg';
        const path = tab.path;
        const isDraft = path.startsWith('draft://');
        let host: HTMLDivElement | undefined;
        try {
          const existing = ctx.documents.getMarkdownContent(path);
          const buffer = ctx.editorBuffers.get(path);
          const fromReload = reloadText.get(documentSession);
          // 体量复核：内存里已有源码缓冲、磁盘大小已知不超渲染上限时不必再读盘；
          // 其余情况（首次打开、重载、恢复、磁盘大小未知）照旧向磁盘核实
          const knownSize = ctx.fileSizes.get(path);
          const buffered = !isDraft && !fromReload && !!buffer && knownSize !== undefined
            && knownSize <= WYSIWYG_LIMIT && buffer.state.doc.length <= WYSIWYG_LIMIT;
          const meta = isDraft || buffered ? undefined : await textOpen(path);
          if (stale()) return;
          if (meta && meta.len > WYSIWYG_LIMIT) {
            ctx.fileSizes.set(path, meta.len);
            ctx.setMode(tab, meta.len <= ctx.EDIT_LIMIT ? 'edit' : 'view');
            flash($t('msg.mdIrTooLarge'));
            return;
          }
          const { createMarkdownKernel, MarkdownSurface } = await import('../markdown-view/pm/view');
          if (stale()) return; // 模块解析期间已有新的挂载意图：迟到的续体不得写入共享宿主
          // 会话刚被重载：磁盘文本是唯一权威，恢复挂起不得抢先作源文本（否则旧内容随重载复活、内核带脏）
          const recovered = fromReload ? undefined : ctx.recoveryPending.get(path);
          const encoding = fromReload?.encoding ?? (isDraft ? 'UTF-8' : await ctx.currentEncoding(path));
          if (stale()) return; // 等待编码期间已有新的挂载意图：不再往下解析整篇文档
          // 延后交换的复核：等待期间源码面若又被编辑，上面取的缓冲快照已过期——放弃这次挂载，按最新状态重来
          if (stage && buffer && !(ctx.currentView instanceof ctx.EditView && ctx.currentView.view?.state.doc === buffer.state.doc)) {
            pendingMount.set(tab.path, { tab, mode });
            return;
          }
          const sourceText = buffer?.state.sliceDoc() ?? recovered?.content ?? fromReload?.text
            ?? (isDraft ? ctx.draftContent.get(path) ?? tab.draftContent ?? '' : await textReadAll(path, encoding));
          if (stale()) return; // 等待读取期间已有新的挂载意图：迟到的续体不得取走温内核、再阻塞主线程解析
          // 温内核：切到源码面时寄存、源码里没有改动过的同一个内核——原样复用，不重新解析。
          // 取不出（文本或归属变了、没有寄存）就重新解析；对不上的寄存条目在取的时候即作废。
          const warm = existing?.kind !== 'rich' && buffer ? ctx.markdownKernels.take(path, sourceText, tab) : null;
          // 寄存期间源码面保存过（缓冲已不脏）：落盘的就是内核手里这一份文档，温内核的脏标在接手时一并清除
          const warmSaved = !!warm && warm.dirty && !recovered && buffer?.dirty !== true && ctx.dirtyPaths.get(path) !== true;
          const kernel = existing?.kind === 'rich' ? existing.kernel : warm ?? createMarkdownKernel({
            source: sourceText,
            mode: renderMode,
            inheritedDirty: buffer?.dirty || !!recovered || ctx.dirtyPaths.get(path) === true,
            readOnly: ctx.settings.readOnlyMode === true || ctx.tabLock.has(path) || tab.oversizedDraft === true,
            input: {
              // Ctrl+/ 在即时渲染内先被内核键位接到：交给壳层的同一动作（与工具栏、菜单同一判决）
              onToggleSource: () => { ctx.runAction?.('view.toggleInstant'); },
              // Ctrl+K：链接对话框（文字 + 地址），写回经渲染面
              onEditLink: () => { void ctx.currentMarkdown?.editLink(); },
              clipboard: {
                onPasteImages: (files, editor) => {
                  void Promise.all(files.map(async file => ({
                    bytes: new Uint8Array(await file.arrayBuffer()), mime: file.type, name: file.name,
                  }))).then(sources => ctx.ingestPmImageSources(tab, editor, sources)).catch(() => flash($t('ih.readFail')));
                  return true;
                },
                // 关闭「允许加载远程图片」时，粘贴的富文本里的远程图片整体剥离（净化本身不产生任何网络请求）
                allowRemoteImages: () => ctx.settings.mdAllowRemoteImages !== false,
              },
              images: {
                allowRemoteImages: () => ctx.settings.mdAllowRemoteImages !== false,
                // 自有图床图片不受「允许加载远程图片」开关拦截（经受限图床通道 + 本地缓存回显）
                isOwnedImageHostUrl: source => isOwnedImageHostUrl(source, ctx.settings),
                resolveImage: source => ctx.resolvePmImageDisplay(tab, source),
                onDropImages: (files, editor, pos) => {
                  void Promise.all(files.map(async file => ({
                    bytes: new Uint8Array(await file.arrayBuffer()), mime: file.type, name: file.name,
                  }))).then(sources => ctx.ingestPmImageSources(tab, editor, sources, pos)).catch(() => flash($t('ih.readFail')));
                  return true;
                },
                readImage: node => ctx.readPmImageSource(tab, node),
                uploadImage: async source => ctx.uploadForUrl(source.bytes, source.mime, source.name),
              },
            },
            onDocumentChange: () => {
              if (!ctx.documents.isCurrent(documentSession)) return;
              ctx.documents.changed(documentSession);
              if (documentSession.path.startsWith('draft://')) ctx.scheduleSave(ctx.store.session());
              ctx.schedulePmOutline(documentSession.path); // 标题增删改 → 侧栏大纲节流重绘
            },
            onUpdate: editor => {
              if (!ctx.documents.isCurrent(documentSession)) return;
              ctx.setTabDirty(documentSession.path, editor.dirty);
              // 只有当前显示的渲染面的事务提交才请求右轨同步（条纹与拇指长度随内容变化）；切走的渲染面的内核不触发。
              const current = ctx.currentMarkdown?.kernel === editor;
              if (current) { ctx.scheduleStatusRender(); ctx.scheduleViewCommandsRefresh?.(); }
              if (current) ctx.syncRail();
            },
          });
          // 作废守卫：有更新的挂载意图，或本会话在 await 期间已被改名迁走（documents.rename 原地改
          // session.path）——都不再把新内核落到旧路径上；复用中的既有内核不归本次挂载销毁。
          if (stale() || documentSession.path !== path) {
            if (existing?.kind !== 'rich') kernel.destroy();
            return;
          }
          kernel.setMode(renderMode);
          kernel.setReadOnly(ctx.settings.readOnlyMode === true || ctx.tabLock.has(path) || tab.oversizedDraft === true);
          // 本次挂载现解析的大文档：解析（整篇过一遍 Markdown 解析器，4 MiB 约一秒）与挂载（建视图、首次样式与排版，又是近一秒）
          // 之间让出主线程——连着做完是两秒多的整帧冻结；让出的这一拍里浏览器先处理排队的输入与绘制，旧视图仍在原位（提交点在后面）。
          // 复用的内核（温内核或别处挂着的）已经解析过，不多等这一拍
          if (existing?.kind !== 'rich' && !warm && sourceText.length >= PARSE_MOUNT_YIELD_CHARS) {
            await new Promise<void>(resolve => setTimeout(resolve, 0));
            if (stale() || documentSession.path !== path) { kernel.destroy(); return; }
          }
          host = document.createElement('div');
          host.className = 'view-host';
          ctx.viewarea.append(host);
          stage?.keep(host);
          const surface = new MarkdownSurface(host, path, kernel, () => ctx.replaceViaSource(tab, ctx.currentMarkdown?.needle ?? ''));
          // 滚动 → 状态栏与大纲当前项（面内 rAF 节流；此处只做薄转发）
          surface.onScroll = () => {
            ctx.scheduleStatusRender();
            ctx.syncPmOutlineCurrent();
            ctx.syncRail(); // 右轨：拇指与视口框随滚动同步（宿主按帧合并）
          };
          // 链接路由（判决在 pm/links.ts）：外链交系统浏览器（应用进程零网络）、
          // 相对 .md 以当前文档目录为基点新标签打开（草稿无磁盘目录 → 按不支持处理）、其余目标提示不导航
          surface.onOpenExternal = url => ctx.openExternalUrl(url);
          // 顶层块上万的文档字数在空闲时分片算：扫完那一刻重画状态栏的字数格
          surface.onWordStatsReady = () => ctx.scheduleStatusRender();
          surface.onOpenMarkdown = href => {
            const dir = isDraft ? null : dirOf(path);
            if (dir) void ctx.openPath(joinRelPath(dir, href));
            else flash($t('md.linkUnsupported'));
          };
          surface.onUnsupportedLink = () => flash($t('md.linkUnsupported'));
          // 链接 / 表格对话框与右键菜单由壳层提供（渲染面不自己画对话框；菜单按落点上下文组装，动作回到表面）
          surface.onEditLink = initial => ctx.editMarkdownLink(initial);
          surface.onInsertTable = () => ctx.insertMarkdownTable();
          surface.onLinkNotice = message => flash(message);
          surface.onContextMenu = (event, hit) => ctx.markdownSurfaceMenu(surface, hit, event.clientX, event.clientY);
          // 沉浸写作的偏好随设置持久化：面挂上后立即按当前偏好生效
          surface.setFocusMode?.(ctx.settings.mdFocusMode === true);
          surface.setTypewriterMode?.(ctx.settings.mdTypewriterMode === true);
          // 首帧落位：切换前的阅读位置在面挂上的同一次任务里滚到位（窗口化的大文档先呈现目标块），
          // 不等定时器，也不会先显示文首再跳过去。小数部分是块内偏移，原样交给面。
          const anchor = takeAnchor(path);
          if (anchor !== undefined) surface.scrollToSourceLine(Math.max(1, anchor));
          // 提交点：新面已建成并落位，这一刻才让旧视图（源码编辑面）离场——中间没有被绘制的间隙
          stage?.leave();
          ctx.documents.setMarkdownContent(path, { kind: 'rich', kernel });
          ctx.markdownProfiles.set(kernel, { encoding, newline: buffer?.markdownNewline ?? meta?.newline, mixed: buffer?.markdownMixed ?? meta?.mixed });
          if (fromReload) reloadText.delete(documentSession);
          ctx.recoveryPending.delete(path);
          ctx.currentMarkdown = surface;
          // 渲染面也有一份活动描述——工具栏中段与改写类动作的禁用原因都读它（严格只读的预览说明「只读」）。
          // 面的销毁仍由 destroyView 负责（两形态不暂存），这里只登记能力，不重复释放。
          const renderEntry = openRenderActivity(surface, viewKey(tab, mode), seq);
          if (!ctx.activity.activate(renderEntry)) return; // 迟到：面已随上一轮销毁，不再接管
          if (warmSaved && warm) warm.markSaved(warm.captureSave());
          ctx.setTabDirty(path, kernel.dirty);
          ctx.renderStatus();
          // 大纲在 render() 时早于异步挂载求值（那时 PM 面尚未就位）：挂载后按 PM 文档重绘一次
          ctx.sidebarCtl?.refreshOutlineState();
        } catch (error) {
          host?.remove();
          if (!stale()) {
            flash($tf('err.openFail', errorText(error)));
            ctx.setMode(tab, 'edit');
          }
        }
        return;
      }
      if (mode === 'csv') {
        // Pass 1：表格模块加载与工作簿/编码探测并行；加载失败走既有打开失败提示
        const csvReady = ctx.loadCsv().catch((err: unknown) => (err instanceof Error ? err : new Error(errorText(err))));
        let workbook: Awaited<ReturnType<typeof xlsxOpen>> | null = null;
        let enc = '';
        try {
          workbook = tab.language === 'Xlsx' ? await xlsxOpen(tab.path) : null;
          // CsvView 直写共享 viewarea，mount 的 host.innerHTML='' 与迟到续体
          // 会清掉/覆盖更新渲染放入的内容（关全部后的 .view-empty 即被如此吞掉，残留整张表格）——
          // 改挂包装层：stale 时只移除自身包装，绝不碰可能已就位的新视图；作废早退则完全不碰宿主。
          enc = workbook ? '' : await ctx.currentEncoding(tab.path);
        } catch (err) {
          // 工作簿被占用/损坏、编码探测失败：不接的话 mountView 整体 reject（调用方只 .then 不 .catch），
          // 成未处理拒绝，视图区空白且无任何提示。
          if (!stale()) flash($tf('err.openFail', errorText(err)));
          return;
        }
        const csvMod = await csvReady;
        if (csvMod instanceof Error) {
          if (!stale()) flash($tf('err.openFail', String(csvMod)));
          return;
        }
        if (stale()) return;
        const csvHost = document.createElement('div');
        ctx.viewarea.appendChild(csvHost);
        const sheetState = workbook ? workbookState(tab.path) : null;
        let csv = new ctx.CsvView(csvHost, tab.path, enc, () => {
          ctx.toggleMode('csv');
        }, ctx.csvDelimiters.get(tab.path), workbook ? ctx.xlsxRecordProvider(sheetState!.sheet, sheetState!.formulas) : undefined);
        csv.onDirtyChange = () => { ctx.setTabDirty(tab.path, csv.dirty); ctx.scheduleStatusRender(); };
        // 右键：复制单元格 / 选区 / 整行（菜单由壳层统一组装，主题与其余右键一致）
        csv.onContextMenu = (event, actions) => ctx.csvViewMenu(actions, event.clientX, event.clientY);
        // 实例一创建就登记所有权；挂载完成且代次仍有效才接管壳层
        const csvEntry = openCsvActivity(csv, tab, csvHost, seq);
        try {
          await csv.mount();
        } catch (err) {
          // 记录读取失败：经登记表撤掉自己挂的包装层与视图（不留空壳占着视图区），与模块加载失败同一提示
          ctx.activity.release(csvEntry);
          if (!stale()) flash($tf('err.openFail', errorText(err)));
          return;
        }
        // 挂载期间已切走：实例已被登记表释放，此时把保管的修改「恢复」进去等于丢掉——先判迟到，再谈恢复
        if (stale()) { ctx.activity.release(csvEntry); return; }
        if (!workbook) {
          // 上一个暂存实例被淘汰时取走保管的未保存修改：恢复到重建的视图（工作簿只读，没有修改）。
          // 重建的表格接住了才算完：此刻接不住（文件已不可编辑）时修改继续由壳层保管，下次重建再试；
          // 标签照旧算未保存——关标签时存不了，守卫如实提示（见 saveDirtyIfAny），不会被当成已保存
          const stashed = csvEvictedEdits.get(tab.path);
          if (stashed?.length) {
            if (csv.restoreEdits(stashed)) csvEvictedEdits.delete(tab.path);
            else flash($tf('csv.editsHeld', stashed.length));
          }
        }
        if (workbook) {
          const state = workbookState(tab.path);
          const remount = (sheet: number): void => {
            if (stale()) return;
            state.views.set(state.sheet, csv.getScrollPos());
            state.sheet = sheet;
            // 同一包装层内换表：旧表经登记表只释放一次，新表重新登记、挂载完成才接管
            ctx.activity.release(csvActivity.get(csv));
            ctx.currentView = null;
            csv = new ctx.CsvView(csvHost, tab.path, '', () => void 0, undefined, ctx.xlsxRecordProvider(sheet, state.formulas));
            csv.onContextMenu = (event, actions) => ctx.csvViewMenu(actions, event.clientX, event.clientY);
            ctx.viewarea.appendChild(csvHost); // 旧表释放时摘下了包装层：接着挂新表
            csv.setFontSize(ctx.settings.fontSize ?? 12);
            const entry = openCsvActivity(csv, tab, csvHost, seq);
            void csv.mount().then(() => {
              if (stale()) { ctx.activity.release(entry); return; } // 迟到：只释放自身
              if (!ctx.activity.activate(entry)) return;
              ctx.currentView = csv;
              csvHosts.set(csv, csvHost);
              csv.setSheetBar(workbook.sheets.map(s => s.name), sheet, remount);
              const pos = state.views.get(sheet);
              if (pos) csv.restoreScroll(pos);
            }).catch((err: unknown) => { ctx.activity.release(entry); flash(String(err)); });
          };
          csv.setSheetBar(workbook.sheets.map(s => s.name), state.sheet, remount);
          const pos = state.views.get(state.sheet);
          if (pos) csv.restoreScroll(pos);
        }
        if (stale()) { ctx.activity.release(csvEntry); return; } // 迟到：登记表已释放过这一份（宿主已摘）
        if (!ctx.activity.activate(csvEntry)) return;
        ctx.currentView = csv;
        csvHosts.set(csv, csvHost);
        csv.setFontSize(ctx.settings.fontSize ?? 12); // CSV 表格行高随字号派生（初始带上保存值）
        if (workbook) {
          // Excel 提取边界提示：缓存值-only 范围说明，超限再追加部分显示警告
          const parts = [$t('ooxml.xlsxScope')];
          if (workbook.truncated) parts.push($t('ooxml.truncated'));
          flash(parts.join(' '));
        }
        return;
      }
      // 流式查看面（'view' 仅 >10MB 文件与读取失败兜底——不可编辑、无替换/列模式入口）
      try {
        await ctx.loadTextView();
      } catch (err) {
        flash($tf('err.openFail', errorText(err)));
        return;
      }
      if (stale()) return; // 迟到续体不得触碰共享宿主
      // TextView.buildDom 会清空宿主：挂独立包装层（同法见 ImageView/CSV），stale 只移除自身节点。
      // tv-scroller/tv-bar 均 absolute 定位（以 .view 为包含块），包装层不影响布局。
      const tvHost = document.createElement('div');
      tvHost.style.cssText = 'height:100%';
      ctx.viewarea.appendChild(tvHost);
      const tv = new ctx.TextView(tvHost, tab.path, {
        onStatus: (s: TextViewStatus) => {
          ctx.viewStatus = s;
          if (s.encoding) ctx.encodingByPath.set(tab.path, s.encoding);
          ctx.scheduleStatusRender();
          ctx.updateOutlineCur(s.visibleLine);
        },
        onScrollPersist: (p: string, sc: number) => ctx.store.setScroll(p, sc),
        onBookmarksChange: (p: string, bm: number[]) => ctx.store.setBookmarks(p, bm),
        onContextMenu: (x: number, y: number) => ctx.textViewMenu(tab, x, y),
        restoreScroll: tab.scroll,
        restoreBookmarks: tab.bookmarks ?? [],
        language: tab.language,
        onRailSync: () => ctx.syncRail(), // 滚动与填充完成 → 请求右轨同步
        showLineNumbers: ctx.settings.showLineNumbers !== false,
        fontSize: ctx.settings.fontSize ?? 12,
        onFontSize: (n: number) => ctx.applyFontSize(n),
        onNotice: (msg: string) => flash(msg),
      });
      // 实例一创建就登记所有权——挂载期间切标签由 destroyView 经登记表释放，迟到的续体只释放自身。
      // 流式面是右轨参与者；它是等宽文本，列标尺的目标是查看面的滚动容器（宿主据此显示标尺整行）。
      // 挂载中途被释放时先摘宿主、等挂载续体收尾再销毁：索引监听在挂载中才建立，提前销毁会漏摘。
      let tvMounted = false;
      const streamActivity = ctx.activity.open({
        tabKey: viewKey(tab, mode), instance: tv, epoch: seq,
        providers: {
          context: () => textContext(),
          edit: { canEdit: false, reasonKey: 'action.readOnly' },
          zoom: fontZoom(),
          rail: { participant: tv },
          ruler: { get target(): HTMLElement | null { return tv.scrollEl ?? null; } },
        },
        hooks: { release: () => { tvHost.remove(); if (tvMounted) tv.destroy(); } },
      });
      await tv.mount();
      tvMounted = true;
      if (stale()) { tv.destroy(); return; } // 登记表已释放过这一份（宿主已摘）：这里只补上它自己的销毁
      if (!ctx.activity.activate(streamActivity)) return; // 迟到：已释放
      ctx.currentView = tv;
      ctx.applyHlOverride(tv, tab.path);
      if (ctx.settings.showInvisible === true) tv.setInvisibleVisible(true);
      ctx.updateMarkers();
    } finally {
      if (!stale() && reloadText.get(documentSession) === reloaded) reloadText.delete(documentSession);
      modeLock.set(tab.path, false);
      const next = pendingMount.get(tab.path);
      if (next) {
        pendingMount.delete(tab.path);
        // 排队期间用户已切到其他路径：旧请求随本次代次作废，不能拆掉当前视图。
        if (ctx.store.active()?.path !== next.tab.path) return;
        // 有更新意图：先拆掉刚挂载的视图，再按最新模式重挂
        pendingMount.delete(tab.path);
        // 先把刚挂载的编辑面的最新内容收回缓冲：初始挂载期间的新键入不能丢（重放挂载以缓冲为文本来源）
        const live = ctx.currentView;
        if (live instanceof ctx.EditView && live.view) {
          const path = next.tab.path;
          const dirty = ctx.dirtyPaths.get(path) === true;
          const doc = live.view.state.doc.toString();
          ctx.editorBuffers.set(path, {
            state: ctx.snapshotEditorBufferState(live.view.state), dirty,
            scrollTop: live.view.scrollDOM.scrollTop, anchor: live.captureScrollAnchor(), markdownNewline: live.primaryNewline,
            markdownMixed: live.newlineIsMixed,
          });
          if (path.startsWith('draft://')) {
            ctx.draftContent.set(path, doc);
            const dt = ctx.store.tabs.find(t => t.path === path);
            if (dt) dt.draftContent = doc;
          }
          if (dirty) ctx.writeSnapshot(path, doc, path.startsWith('draft://'));
        }
        destroyView();
        clearViewarea();
        ctx.currentViewKey = `${next.tab.path}#${next.tab.route}#${next.mode}`;
        const replaySeq = mountEpoch.value;
        // 重放挂载同样要在完成后刷新工具栏（否则快速连切形态后格式组可能一直置灰）
        void mountView(next.tab, next.mode).then(() => {
          if (replaySeq !== mountEpoch.value) return; // 被更新的挂载意图作废：不得占有右轨
          ctx.refreshViewCommands();
          ctx.reconcileRail();
        });
      }
    }
  };

  /** 清空视图区但保留暂存宿主（以及延后交换里尚未提交的新视图宿主） */
  const clearViewarea = (staged?: ReadonlySet<HTMLElement>): void => {
    const keep = new Set<Element>(ctx.parkedViews.hosts());
    if (staged) for (const host of staged) keep.add(host);
    for (const child of [...ctx.viewarea.children]) if (!keep.has(child)) child.remove();
  };
  // 大正文换挂的拆除按批让出（v50 共享队列 + 世代复核）：预览整棵水合 DOM（dense-2m 数千
  // 公式/代码块）单次 detach 走完整子树可达 ≥100ms（clearViewarea 占挂载长任务主体，
  // destroyView 本身仅 ≈3ms）。先按 ≤8ms 预算分批清空内容根（.md-col），片间让出，再摘空壳；
  // 非预览面分批清子节点。与同步 clearViewarea 同口径保留暂存宿主；世代失效即弃（新链会续清）。
  const clearViewareaChunked = async (isCurrent: () => boolean): Promise<void> => {
    const keep = new Set<Element>(ctx.parkedViews.hosts());
    for (const child of [...ctx.viewarea.children]) {
      if (keep.has(child)) continue;
      const content = child.querySelector('.md-col') ?? child;
      while (content.firstElementChild) {
        const deadline = performance.now() + 8;
        do { content.firstElementChild.remove(); } while (content.firstElementChild && performance.now() < deadline);
        if (content.firstElementChild) { await yieldToBrowser(); if (!isCurrent()) return; }
      }
      child.remove();
      if (!isCurrent()) return;
    }
  };
  const PARK_MAX_CHARS = 2 * 1024 * 1024;
  /** 暂存期间若变化就必须重挂的视图构造参数（与 mountView 的 edit/wysiwyg 分支 opts 同源）。
   *  列模式是随设置持久化的全局开关：暂存期间被别的标签改过，切回时按新值重挂 */
  const parkSignature = (tab: TabState): string => JSON.stringify([tab.language, ctx.settings.fontSize ?? 12, ctx.settings.readOnlyMode === true,
    ctx.tabLock.has(tab.path), ctx.wrapMap.get(tab.path) === true, ctx.settings.showLineNumbers !== false, ctx.settings.selectionHl !== false,
    ctx.settings.showInvisible === true, ctx.settings.columnMode === true, ctx.settings.showMinimap !== false, ctx.hlOverride.get(tab.path) ?? null, ctx.encodingByPath.get(tab.path) ?? null]);
  // ── 切标签保留视图 ──
  // 源码编辑面与即时渲染面切到别的标签时隐藏不销毁，切回直接复用：无空白帧、不重新读盘/解析/渲染公式，
  // 位置与横向滚动精确还原。只跨标签保留——同文件换形态照旧重挂（两个活视图持同一文档会各自编辑而分叉）。
  // 复用前逐项核对：缓冲仍是暂存时那份、脏标未被后台保存改动、无待恢复快照、影响视图的设置未变；任一不符即销毁重挂。
  /** 由 mountView 为可暂存视图创建的独立宿主（视图 DOM 全在其内，隐藏/显示整块切换） */
  const viewHosts = new ViewHostRegistry();
  /** CSV 表格视图的包装层（挂载点局部变量，暂存时要整块摘下） */
  const csvHosts = new WeakMap<object, HTMLElement>();
  /** 暂存的脏 CSV 表格视图：未保存的单元格修改只存在于视图实例里，离开时销毁即丢（切标签免确认，也不写原文件）。
   *  暂存经活动登记表 park 让出壳层、恢复经 reactivate 换新代次，关闭 / 淘汰由登记表唯一释放一次。 */
  interface ParkedCsv {
    view: InstanceType<typeof ctx.CsvView>; host: HTMLElement; path: string;
    scroll: Array<{ el: HTMLElement; top: number; left: number }>;
    activity: WorkbenchViewContract;
  }
  /** 脏表格最多暂存这么多：再多就淘汰最早的一个（修改不丢，见 csvEvictedEdits）。 */
  const PARKED_CSV_MAX = 4;
  const parkedCsv = new Map<string, ParkedCsv>();
  /** 被淘汰的暂存表格留下的未保存修改（按文件路径保管）：该标签的表格视图重建时恢复。 */
  const csvEvictedEdits = new Map<string, CsvRecordPatch[]>();

  /** 当前视图可暂存则暂存（隐藏宿主），返回是否已暂存。只有源码编辑面可暂存：PM 两形态不驻留（切走即销毁，按文档会话重建） */
  function parkCurrentView(prevKey: string, tab: TabState): boolean {
    const view = ctx.currentView;
    const host = view ? viewHosts.get(view) : undefined;
    if (!host || !(view instanceof ctx.EditView)) return false;
    if (!view.view) return false; // 未就绪（仍在读盘/建编辑器）不暂存
    if (view.view.state.doc.length > PARK_MAX_CHARS) return false; // 大文档不常驻内存，照旧销毁、切回按缓冲重挂
    const p: ParkedView = {
      key: prevKey, path: tab.path, view, host, sig: parkSignature(tab), dirty: ctx.dirtyPaths.get(tab.path) === true,
      anchor: view.captureScrollAnchor(),
      editStatus: ctx.editStatus,
      activity: sourceActivity.get(view),
    };
    // 切标签暂存：右轨由宿主在拆除时释放，源码编辑面不再自行卸载缩略图
    host.hidden = true;
    ctx.currentView = null; // destroyView 不再碰它
    const stalePark = ctx.parkedViews.get(prevKey);
    if (stalePark) ctx.parkedViews.delete(prevKey);
    ctx.parkedViews.put(prevKey, p);
    // 暂存即让出壳层：它不再是活动实例，恢复时换新代次
    if (p.activity) ctx.activity.park(p.activity);
    return true;
  }
  /** 离开脏的 CSV 表格视图：包装层从视图区摘下、视图实例保留；切回同一标签同一形态时原样放回。 */
  function parkCsvView(prevKey: string, path: string): boolean {
    const table = ctx.currentView as InstanceType<typeof ctx.CsvView> | null;
    // 先提交正在编辑的单元格：否则只有这一格的修改时表格还不算脏，不会被暂存
    table?.commitPendingEdit();
    const entry = table ? csvActivity.get(table) : undefined;
    const host = table ? csvHosts.get(table) : undefined;
    if (!table || !host || !entry || !table.dirty) return false;
    const scroll = [...host.querySelectorAll<HTMLElement>('*')].filter(el => el.scrollTop > 0 || el.scrollLeft > 0).map(el => ({ el, top: el.scrollTop, left: el.scrollLeft }));
    host.remove();
    ctx.currentView = null; // destroyView 不再碰它
    // 脏表格暂存改走活动登记表——park 让出壳层但保留实例与编辑现场，
    // 关闭 / 淘汰由登记表唯一释放一次，不再靠额外的移交标志决定销毁权。
    parkedCsv.set(prevKey, { view: table, host, path, scroll, activity: entry });
    ctx.activity.park(entry);
    // 容量上限（与源码暂存同为 4）：超出时淘汰最早暂存的实例。未保存的修改只存在于实例里——
    // 淘汰前先取走保管，切回时恢复到重建的视图，不丢数据。
    while (parkedCsv.size > PARKED_CSV_MAX) evictOldestParkedCsv();
    return true;
  }
  /** 淘汰最早暂存的脏表格：修改取走保管，实例经登记表释放一次，后端的记录偏移表随之释放。 */
  function evictOldestParkedCsv(): void {
    const oldest = parkedCsv.entries().next().value as [string, ParkedCsv] | undefined;
    if (!oldest) return;
    const [key, p] = oldest;
    parkedCsv.delete(key);
    const edits = p.view.pendingEdits();
    if (edits.length) csvEvictedEdits.set(p.path, edits);
    ctx.activity.release(p.activity);
    void csvClose(p.path).catch(err => console.warn('csv_close', String(err)));
  }
  function resumeParkedCsv(key: string): boolean {
    const p = parkedCsv.get(key);
    if (!p) return false;
    const tab = ctx.store.tabs.find(t => t.path === p.path);
    if (!tab) return false;
    parkedCsv.delete(key);
    ctx.viewarea.appendChild(p.host);
    for (const s of p.scroll) { s.el.scrollTop = s.top; s.el.scrollLeft = s.left; }
    // 恢复为当前代次的活动实例（原实例、原描述）：迟到的恢复由登记表释放这一份。
    if (!ctx.activity.reactivate(p.activity, mountEpoch.value)) {
      if (ctx.currentView === p.view) ctx.currentView = null;
      return false;
    }
    ctx.currentView = p.view;
    return true;
  }
  function resumeParkedView(tab: TabState, key: string): boolean {
    const p = ctx.parkedViews.take(key);
    if (!p) return false;
    // 比文档不比状态：隐藏期间视口/解析/装饰类事务（无文档变更）照常产生新状态，文档对象不变
    const doc = p.view.view?.state.doc;
    if (!doc || ctx.editorBuffers.get(p.path)?.state.doc !== doc || ctx.recoveryPending.has(p.path)
      || (ctx.dirtyPaths.get(p.path) === true) !== p.dirty || parkSignature(tab) !== p.sig) {
      ctx.destroyParked(p);
      return false;
    }
    p.host.hidden = false;
    ctx.currentView = p.view;
    ctx.editStatus = p.editStatus;
    switchAnchor.delete(p.path); // 暂存的编辑面带着自己的位置回来：此前登记、没用上的切换锚不再生效
    if (p.anchor) p.view.restoreScrollAnchor(p.anchor); // 隐藏期间浏览器不保留滚动偏移
    p.view.view.requestMeasure();
    // 恢复为活动实例须持当前代次；迟到的恢复（代次已推进）由登记表释放这一份，交给后续挂载
    if (p.activity && !ctx.activity.reactivate(p.activity, mountEpoch.value)) {
      if (ctx.currentView === p.view) ctx.currentView = null;
      return false;
    }
    ctx.reconcileRail(); // 切回已暂存的源码编辑面，右轨重新归它
    return true;
  }
  function maybeRenderView(): void {
    const tab = ctx.store.active();
    const key = tab ? `${tab.path}#${tab.route}#${ctx.modeOf(tab)}` : '';
    if (key === ctx.currentViewKey) return; // 同一个标签同一个形态：什么都不用换
    // 换到别的标签：此前登记、还没执行的行定位作废（不在用户切回来时突然跳）
    for (const path of [...pendingJumps.keys()]) if (!tab || path !== tab.path) pendingJumps.delete(path);
    if (!ctx.currentViewKey.startsWith('\u0000') && tab && ctx.currentMarkdown && tab.path === ctx.currentMarkdown.path) {
      const next = ctx.modeOf(tab);
      if (next === 'md' || next === 'wysiwyg') {
        // 用户已明确回到 PM 面：在途的延后交换（如切到源码）随即作废——撤销未提交的宿主、推进代次，
        // 迟到的挂载续体不得再拆掉当前面、把预览态留在可编辑源码上
        cancelStaged();
        mountEpoch.next();
        ctx.currentMarkdown.setMode(next);
        ctx.currentViewKey = key;
        // 原地切形态不重挂，但活动描述换成新形态的那一份（键随渲染键；旧描述无资源可释放）
        ctx.activity.activate(openRenderActivity(ctx.currentMarkdown, key, mountEpoch.value));
        ctx.refreshViewCommands();
        // 原地切换形态时右轨的占有者不变，但编辑态控件会改变内容高度——补一次同步
        ctx.syncRail();
        return;
      }
    }
    // 切换免确认；下面保留 Markdown EditorBuffer、脏标并写恢复快照。
    // 离开旧视图无需离开守卫：源码编辑面在下方暂存，PM 面切走即销毁（未保存内容由文档会话承载）。
    // 同文件模式切换：捕获当前锚点行（编辑态取光标行，查看态取可见行）
    const prevKey = ctx.currentViewKey;
    const prevPath = prevKey.split('#')[0];
    // 哨兵换挂（重载 / 切编码 / 崩溃恢复）以磁盘或快照为权威：这个文档寄存的温内核随之作废
    if (prevKey.startsWith('\u0000')) ctx.markdownKernels.discard(tab?.path ?? prevPath);
    // PM 富文本面没有暂存（切走即销毁）：离开时把阅读位置换算成源码行锚（标题桥），
    // 切模式/切回标签/外部刷新重挂时按同一锚还原。
    let proseAnchored = false;
    if (ctx.currentMarkdown && ctx.currentMarkdown.path === prevPath && !ctx.currentViewKey.startsWith('\u0000')
      && ctx.store.tabs.some(t => t.path === prevPath)) {
      const line = ctx.currentMarkdown.sourceAnchorLine();
      if (line && line >= 1) {
        // 保留小数：源码行锚是「标题行 + 区块内比例」，小数部分就是块内偏移。取整会把它丢掉——
        // 标题滚到贴近视口顶时锚是 33.19，存成 33 切回就落在标题块顶，读者被挪动一个标题上外边距（真机 33px）
        switchAnchor.set(prevPath, Math.max(1, line));
        proseAnchored = true;
      } else switchAnchor.delete(prevPath);
    }
    if (!proseAnchored && tab && prevPath === tab.path && tab.route === 'text') {
      const next = ctx.modeOf(tab);
      let anchor: number | undefined;
      if (ctx.currentView instanceof ctx.EditView) {
        // 源码面切到 PM 两形态：源码面随即停放或销毁，PM 面要按源码行锚（标题桥）落位
        if (next === 'md' || next === 'wysiwyg') anchor = ctx.currentView.captureScrollAnchor()?.line ?? ctx.editStatus?.line;
      } else {
        anchor = ctx.editStatus?.line ?? ctx.viewStatus?.visibleLine;
        if (!(anchor && anchor > 0)) switchAnchor.delete(tab.path);
      }
      if (anchor && anchor > 0) switchAnchor.set(tab.path, anchor);
    }
    // 崩溃恢复以所选快照为权威，不能在卸载旧视图时重新缓存/快照旧内容。
    if (!ctx.currentViewKey.startsWith('\u0000recovery') && ctx.currentView instanceof ctx.EditView) {
      const path = ctx.currentView.filePath ?? prevPath;
      // 重载换挂（'\u0000reload' 哨兵）意为"丢弃缓冲重读"。若只豁免 Markdown 的
      // editorBuffers 缓存分支，非 Markdown 脏缓冲仍走 saveDirtyIfAny(false) →
      // sidecar 快照把旧内容写回 recoveryPending，重挂时作为 initialDoc 复活——
      // "重载（丢弃修改）"就会实际无效。哨兵期跳过缓冲保留，让重挂走文件重读。
      // '\u0000enc'（切换编码重挂）同语义——旧解码缓冲若在此被捕获回写，
      // 新挂载会优先复用旧缓冲，切编码表面生效实则内容不变，Ctrl+S 即把旧文本按新编码写坏文件。
      if (ctx.currentViewKey.startsWith('\u0000reload') || ctx.currentViewKey.startsWith('\u0000enc')) {
        ctx.recoveryPending.delete(path); // 双保险：清掉换挂前可能残留的恢复挂起
      } else if (ctx.currentView.view && !ctx.discardedBuffers.has(path)
        && (ctx.store.tabs.some(t => t.path === path && t.language === 'Markdown')
          || path.startsWith('draft://'))) {
        // Markdown 跨形态：缓冲即权威；草稿（draft://）无磁盘权威，任何形态/语言切换前先保留缓冲，
        // 否则从 Markdown 形态改选其他语言时（此时 tab.language 已变）IR 期间编辑会随重挂丢失
        const dirty = ctx.dirtyPaths.get(path) === true;
        const scrollTop = ctx.currentView.view.scrollDOM.scrollTop;
        const anchor = ctx.currentView.captureScrollAnchor();
        const doc = ctx.currentView.view.state.doc.toString();
        ctx.editorBuffers.set(path, { state: ctx.snapshotEditorBufferState(ctx.currentView.view.state), dirty, scrollTop, anchor, markdownNewline: ctx.currentView.primaryNewline, markdownMixed: ctx.currentView.newlineIsMixed });
        if (path.startsWith('draft://')) {
          ctx.draftContent.set(path, doc); // 重挂 initialDoc 的依据；EditView onStatus 会在就绪后继续同步
          const dt = ctx.store.tabs.find(t => t.path === path);
          if (dt) dt.draftContent = doc;
        }
        // 草稿快照必须带 draft 标志（不能硬编码 false：崩溃恢复会把 draft://N 当真实文件
        // 打开，Windows 以 ERROR_INVALID_NAME（os error 123）拒绝，连报 E1001 与
        // 「原文件无法打开」；且同 key 覆盖会把自动保存写的正确 draft:true 记录也盖掉）
        if (dirty) ctx.writeSnapshot(path, doc, path.startsWith('draft://'));
      } else if (ctx.store.tabs.some(t => t.path === path && t.language !== 'Markdown')) {
        // 普通文本同样保留选区与滚动；脏缓冲仍沿用原有保存通道。
        if (ctx.currentView.view && !ctx.discardedBuffers.has(path)) {
          // 行尾档案一并带上：编辑器文档一律以 LF 连接，只有写盘时按打开时的主行尾回写；
          // 缓冲不带档案的话，经缓冲保存（后台标签保存 / 关闭全部 / 退出）会把 CRLF / CR 文件整篇改成 LF
          ctx.editorBuffers.set(path, {
            state: ctx.currentView.view.state,
            dirty: ctx.dirtyPaths.get(path) === true,
            scrollTop: ctx.currentView.view.scrollDOM.scrollTop,
            anchor: ctx.currentView.captureScrollAnchor(),
            markdownNewline: ctx.currentView.primaryNewline,
            markdownMixed: ctx.currentView.newlineIsMixed,
          });
        }
        void ctx.saveDirtyIfAny(false);
      }
    }
    ctx.discardedBuffers.clear();
    ctx.documents.retain(new Set(ctx.store.tabs.map(t => t.path)));
    ctx.markdownKernels.retain(new Set(ctx.store.tabs.map(t => t.path))); // 整组替换后，被换掉标签寄存的温内核一并释放
    for (const path of ctx.tabLock) if (!ctx.store.tabs.some(t => t.path === path)) ctx.tabLock.delete(path);
    // 暂存视图随标签关闭/改名而失效；同一文件换形态时旧形态的暂存也作废（新形态以缓冲为准）
    for (const [parkedKey, p] of ctx.parkedViews.entriesArray()) {
      if (!ctx.store.tabs.some(t => t.path === p.path) || (tab && tab.path === p.path && parkedKey !== key)) {
        ctx.parkedViews.delete(parkedKey);
      }
    }
    // 暂存的脏 CSV 表格随标签关闭作废（关闭守卫在前面已对脏标签问过保存 / 放弃）
    for (const [parkedKey, p] of parkedCsv)
      if (!ctx.store.tabs.some(t => t.path === p.path)) { parkedCsv.delete(parkedKey); ctx.activity.release(p.activity); }
    // 被淘汰的暂存表格留下的修改同样随标签关闭作废（关闭守卫在前面已对脏标签问过保存 / 放弃）
    for (const path of csvEvictedEdits.keys())
      if (!ctx.store.tabs.some(t => t.path === path)) csvEvictedEdits.delete(path);
    const prevTab = ctx.store.tabs.find(t => t.path === prevPath);
    const prevMode = ctx.currentViewKey.split('#')[2];
    const nextMode = tab ? ctx.modeOf(tab) : undefined;
    // 延后交换的适用条件：同一标签在 Markdown 三形态之间互切，且旧视图已经就绪。
    // 仍在挂载中的面不适用（它没有可留的画面），按先拆后挂的常规顺序走。
    const stageable = !!tab && prevPath === tab.path && tab.route === 'text' && tab.language === 'Markdown'
      && !ctx.currentViewKey.startsWith('\u0000') && prevMode !== nextMode
      && [prevMode, nextMode].every(m => m === 'edit' || m === 'md' || m === 'wysiwyg')
      && (prevMode === 'edit'
        ? ctx.currentView instanceof ctx.EditView && !!ctx.currentView.view && ctx.activity.current?.instance === ctx.currentView
        : !!ctx.currentMarkdown && ctx.currentMarkdown.path === tab.path);
    const stagedHosts = new Set<HTMLElement>();
    let left = false;
    const staged: StagedSwap | null = stageable ? {
      keep: host => { stagedHosts.add(host); },
      get left() { return left; },
      leave: afterDestroy => {
        if (left) return;
        left = true;
        leavePreviousView(true);
        afterDestroy?.();
      },
      cancel: () => {
        if (left) return;
        left = true;
        for (const host of stagedHosts) host.remove(); // 未提交的新视图宿主：直接移除，旧视图保留
      },
    } : null;
    /** 旧视图离场：该暂存的暂存，其余销毁。clear 为真时同步清空视图区（延后交换的提交点）；
     *  常规顺序下视图区的清空按体量分流（小正文同步、大正文分批让出，见下），不在这里做。 */
    const leavePreviousView = (clear: boolean): void => {
      // 跨标签切走：源码编辑面暂存不销毁（重载 / 切编码 / 崩溃恢复哨兵、被放弃的缓冲不暂存）；PM 两形态切走即销毁
      if (prevTab && tab?.path !== prevPath && !prevKey.startsWith('\u0000') && prevMode === 'edit') parkCurrentView(prevKey, prevTab);
      // 脏的 CSV 表格：离开（切标签或同标签换形态）时暂存，切回表格形态恢复
      if (prevTab && !prevKey.startsWith('\u0000') && prevMode === 'csv') parkCsvView(prevKey, prevPath);
      destroyView();
      if (clear) clearViewarea(stagedHosts);
    };
    if (staged) {
      // 旧视图继续留在场上，新视图准备好的那一刻才离场（见 mountView 的提交点）。
      // 挂载没能走到提交点就结束（模块加载失败等）时它照旧离场，与常规顺序一致。
      activeStaged = staged;
      ctx.currentViewKey = key;
      mountEpoch.next();
      const seq = mountEpoch.value;
      const isCurrent = () => seq === mountEpoch.value;
      const settle = (): void => {
        if (activeStaged === staged) activeStaged = null;
        if (!isCurrent()) return;
        // 挂载没能走到提交点就结束了（模块加载失败等）：旧视图照旧离场，与常规顺序一致（视图区空着、给出提示）。
        // 例外：挂载中途形态已被改回（取文本失败时退回原形态，原地路径已让旧面重新成为当前视图）——旧视图就是当前视图，留着。
        if (!staged.left && ctx.currentViewKey === key) staged.leave();
        ctx.refreshViewCommands();
        ctx.reconcileRail(); // 对账点：任何视图挂载完成后，右轨归属按当前显示的参与者判定
        runLineJump(tab!.path, seq); // 带行号打开：视图就位，此刻定位（不靠固定延时）
      };
      void mountView(tab!, nextMode!, seq, staged).then(settle, settle);
      return;
    }
    leavePreviousView(false);
    cancelStaged(); // 有更新的挂载意图：在途的延后交换（若有）随之撤销，未提交的宿主移除
    ctx.currentViewKey = key;
    mountEpoch.next();
    const seq = mountEpoch.value;
    const isCurrent = () => seq === mountEpoch.value;
    const mountAfterClear = (): void => {
      if (!isCurrent()) return;
      if (!tab) {
        // 没有任何标签时主区域保持纯空白——不画品牌、快捷卡片与最近列表；打开与新建仍走菜单、工具栏和快捷键。
        // 空态也是一份活动描述：没有文档能力，工具栏没有中段，改写类动作说明「请先打开文件」。
        const emptyActivity = ctx.activity.open({
          tabKey: '', instance: { blank: true }, epoch: seq,
          providers: { context: () => [], edit: { canEdit: false, reasonKey: 'action.noDocument' } },
          hooks: { release: () => void 0 },
        });
        ctx.activity.activate(emptyActivity);
        ctx.updateMarkers();
        ctx.reconcileRail(); // 空态：没有参与者，右轨释放并隐藏
        return;
      }
      const mode = ctx.modeOf(tab);
      if (resumeParkedView(tab, key) || resumeParkedCsv(key)) { ctx.renderStatus(); ctx.refreshViewCommands(); return; }
      // 挂载完成后刷新工具栏快照：enabled / checked 在构建时求值，异步挂载期间 currentView 未就位会滞留旧值
      void ctx.mountView(tab, mode, seq).then(() => {
        if (!isCurrent()) return; // 迟到的挂载：被更新的挂载意图作废，不参与对账
        ctx.refreshViewCommands();
        ctx.reconcileRail(); // 对账点：任何视图挂载完成后，右轨归属按当前显示的参与者判定
        runLineJump(tab.path, seq); // 带行号打开：视图就位，此刻定位（不靠固定延时）
      });
    };
    // 拆除按体量分流：小正文原子 detach 成本低，同步清空后立即挂载（保留锚定时序）；大正文整棵水合 DOM
    // （数千公式 / 代码块、巨表）原子 detach 可达上百毫秒，改分批让出 + 世代守卫的异步挂载链。
    if ((ctx.fileSizes.get(prevPath) ?? 0) < 256 * 1024) {
      clearViewarea();
      mountAfterClear();
    } else {
      void clearViewareaChunked(isCurrent).then(mountAfterClear);
    }
    // 位置锚：源码面与渲染面在各自构造的同一次任务里自己落位（首帧即到位）；其余视图（流式查看面）挂载是异步的，
    // 等它就绪后再定位
    if (tab && nextMode !== 'edit' && !ctx.isMarkdownRenderMode(nextMode!)) restoreSwitchAnchor(tab.path, seq);
  }
  /**
   * 流式查看面按锚点行恢复位置：它的挂载是异步的，轮询等到视图就绪为止。
   * 源码面与渲染面不走这里——它们在构造时自己落位（见 mountView 的 initialLine / scrollToSourceLine）。
   */
  function restoreSwitchAnchor(path: string, seq: number): void {
    const anchor = switchAnchor.get(path);
    if (!anchor) return;
    switchAnchor.delete(path);
    const line = Math.max(1, Math.round(anchor));
    const t0 = Date.now();
    const tryGo = (): void => {
      if (seq !== mountEpoch.value) return; // 已被更新的挂载取代
      if (ctx.currentView instanceof ctx.TextView) {
        void ctx.currentView.goToLine(line, undefined, true);
        return;
      }
      if (Date.now() - t0 < 2500) setTimeout(tryGo, 90);
    };
    setTimeout(tryGo, 120);
  }
  function destroyView(): void {
    ctx.currentMarkdown?.destroy();
    ctx.currentMarkdown = undefined;
    ctx.detachMarkerScroll();
    ctx.markerOverlay?.remove();
    ctx.markerOverlay = null;
    // 全部视图经登记表单一释放（空态、两类对比、源码、Word 富预览、流式、旧文档、表格、PDF、图片、幻灯片、尾随台）——
    // 活动与挂载中的实例各释放一次，迟到的续体再释放也无副作用；暂存中的实例留给暂存池。PM 渲染面在上面直接销毁。
    ctx.activity.releaseAll();
    ctx.currentView = null;
    ctx.viewStatus = null;
    ctx.editStatus = null;
    ctx.cmpStatus = null;
    ctx.cmpView = null;
    ctx.tailStatus = null;
    ctx.reconcileRail(); // 任何视图被拆除之后，右轨不残留上一面的组件
  }
  /**
   * 同一标签、同一形态的原地重挂（如 xlsx 公式开关）：先拆掉当前视图、清掉视图区里的宿主，再挂新的。
   * destroyView 只销毁视图对象，不清宿主（与重放路径同一口径）；漏了 clearViewarea 旧表格就留在下面叠加。
   */
  function remountView(tab: TabState, mode: ViewMode): void {
    destroyView();
    clearViewarea();
    void mountView(tab, mode);
  }
  return {
    mountView, remountView, parkCurrentView, resumeParkedView, maybeRenderView, restoreSwitchAnchor, destroyView,
    forgetWorkbook: (path: string) => { workbookViewport.delete(path); },
    /** 表格文件改名：被淘汰的暂存实例留下的未保存修改、仍在暂存中的脏表格实例都跟着新路径走。
     *  后者不迁的话，切回时按新路径找不到暂存实例——旧实例被释放、重建为干净表格，未保存的修改就没了。 */
    renameCsvStash: (from: string, to: string): void => {
      if (from === to) return;
      const edits = csvEvictedEdits.get(from);
      if (edits) {
        csvEvictedEdits.delete(from);
        csvEvictedEdits.set(to, edits);
      }
      for (const [key, p] of [...parkedCsv.entries()]) {
        if (p.path !== from) continue;
        parkedCsv.delete(key);
        p.path = to;
        p.view.adoptPath(to);
        parkedCsv.set(to + key.slice(from.length), p);
      }
    },
    /** 仍由壳层保管、尚未恢复进视图的表格未保存修改条数（关标签守卫据此判定「存不了」，不当成已保存）。 */
    csvHeldEdits: (path: string): number => csvEvictedEdits.get(path)?.length ?? 0,
    requestLineJump,

    workbookState,
    // 路由自持状态：只读句柄（mountEpoch 的推进只发生在路由内部；file-ops 改名重挂经 ctx 完成同一入口）
    mountEpoch, switchAnchor, reloadText, pendingMount, modeLock,
  };
}
