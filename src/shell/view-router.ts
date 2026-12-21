import type { ChromeService } from './chrome-service';
import type { WorkbenchState } from './workbench-state';
import type { DocumentSessionService } from './document-session-service';
import { flash } from './chrome';
import { errorText, t as $t, tf as $tf } from '../common/i18n';
import { mountSource, mountMarkdown, mountStream } from './adapters/text-markdown-adapters';
import { mountConflict, mountCompare, mountTable } from './adapters/compare-table-adapters';
import { createViewParking } from './view-parking';
import { isStreamView, isSourceView, viewPath } from './view-capabilities';
/**
 * 视图路由：独占当前视图、具体视图类型、懒加载模块的挂载 / 销毁 / 暂存 / 恢复、挂载世代与滚动锚。
 * - mountView：按标签形态挂载对应视图（冲突对比 / 普通对比 / PDF / Word 富预览 / 图片 / CSV(XLSX) / 尾随台 /
 *   Markdown 三形态——源码走 EditView，渲染预览与即时渲染共用同一 PM 内核实例），世代（mountEpoch）作废迟到结果；
 *   视图模块一律按需动态 import（首屏静态图不含 CodeMirror / ProseMirror / pdf.js）。
 * - maybeRenderView：活动标签 → 视图键；换挂前保留缓冲 / 脏标 / 位置锚并写恢复快照，按体量分流同步或分批清空视图区；
 *   md ↔ wysiwyg 同文件原地切换不重挂。
 * - park/resume：源码编辑面与即时渲染面跨标签切走时暂存（隐藏宿主），切回核对无误则原样恢复；destroyView 统一释放。
 * 依赖方向：app → view-router → 各 *-view 模块（懒加载经 ctx 取绑定）、shell/view-lifecycle、shell/mount-epoch；不 import 其它壳层装配模块。
 * 本模块不保存文档状态：缓冲、脏标、编码、基线都在文档会话（ctx.docs.store），这里只管视图对象的生命周期。
 */
import { WYSIWYG_LIMIT, EDIT_LIMIT, type ViewMode } from '../common/mode';
import { textOpen, type TabState } from '../common/ipc';
import type { EditView as EditViewT, EditStatus } from '../text-view/edit';
import { isConflictCompare } from '../common/tab-title';
import type { ScrollAnchor } from '../common/scroll-anchor';
import { csvContext, markdownContext, textContext, xlsxContext, type ViewZoomProvider, type WorkbenchViewContract, type WorkbenchViewProviders } from './view-capabilities';
import type { MarkdownContextHit, MarkdownLinkDraft, MarkdownSurface as MarkdownSurfaceT } from '../markdown-view/pm/view';
import type { CsvContextAction, CsvView as CsvViewT } from '../csv-view/table';
import type { DocumentSession } from './document-session';
import type { ColumnNumberingOptions } from '../text-view/rect';
import { MountEpoch } from './mount-epoch';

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
  readonly chrome: ChromeService;
  readonly state: WorkbenchState;
  readonly docs: DocumentSessionService;

  EDIT_LIMIT: import('./view-modules').ViewModules['EDIT_LIMIT'];

  applyFontSize: (n: number) => void;
  /** 表格视图的右键菜单（复制单元格 / 选区 / 整行）。 */
  csvViewMenu: (actions: CsvContextAction[], x: number, y: number) => void;
  recentItems?: () => Array<{ path: string; isDir: boolean }>;
  /** 「插入 / 编辑链接」对话框（Ctrl+K、右键菜单与链接卡共用）；返回 null 表示取消。 */
  editMarkdownLink: (initial: MarkdownLinkDraft) => Promise<MarkdownLinkDraft | null>;
  /** 「插入表格」的行列数对话框；返回 null 表示取消。 */
  insertMarkdownTable: () => Promise<{ rows: number; cols: number } | null>;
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
  /** 渲染面的右键菜单：由壳层菜单模块按落点上下文组装（即时渲染完整菜单 / 渲染预览严格只读）。 */
  markdownSurfaceMenu: (surface: MarkdownSurfaceT, hit: MarkdownContextHit, x: number, y: number) => void;
  /** 「列编号」结构化弹窗（宿主渲染）：读源码编辑面的矩形行数并按参数生成预览；返回 null = 取消。 */
  columnNumberingDialog: (source: ColumnNumberingSource) => Promise<ColumnNumberingOptions | null>;
  runAction?: (id: string) => void;
  xlsxRecordProvider: import('./view-modules').ViewModules['xlsxRecordProvider'];
  workbookState?: (path: string) => { sheet: number; formulas: boolean; views: Map<number, { top: number; left: number }> };
}
/**
 * 延后交换：同一标签在 Markdown 三形态之间互切时，新视图先在旧视图仍在场时准备好——模块加载、编码、
 * 在途保存这些异步等待都在旧视图可见时度过——直到构造新视图的那一刻才让旧视图离场（leave）。
 * 两步在同一次任务里完成，中间没有被绘制的间隙：没有空白帧，新视图也在首次呈现前就落到切换前的位置。
 */
export interface StagedSwap {
  /** 新视图的宿主：离场清空视图区时保留。 */
  keep(host: HTMLElement): void;
  /** 是否已经离场。 */
  readonly left: boolean;
  /** 让旧视图离场（暂存或销毁）并清空视图区；只执行一次。afterDestroy 在旧视图销毁之后调用。 */
  leave(afterDestroy?: () => void): void;
  /** 挂载途中被更新的意图取代（用户切回原形态 / 切到别处）：未提交的宿主直接移除，旧视图保留。 */
  cancel(): void;
}
export type MountState = ReturnType<typeof createMountState>;
export interface MountRequest {
  runtime: MountState;
  parking: ReturnType<typeof createViewParking>;
  tab: TabState;
  mode: ViewMode;
  seq: number;
  stage: StagedSwap | null;
  reloaded?: { text: string; encoding: string };
  documentSession: DocumentSession;
  stale(): boolean;
}
interface ViewMountAdapter {
  id: import('./view-capabilities').ViewKind;
  matches: (req: MountRequest) => boolean;
  mount: (req: MountRequest) => Promise<void>;
}
// 文档和图片的挂载逻辑只在路由命中时加载。加载期间切换标签的旧请求不得再创建宿主。
function mediaAdapter(name: keyof typeof import('./adapters/document-media-adapters')): ViewMountAdapter['mount'] {
  return async req => {
    let adapters: typeof import('./adapters/document-media-adapters');
    try {
      adapters = await import('./adapters/document-media-adapters');
    } catch (err) {
      if (!req.stale()) flash($tf('err.openFail', errorText(err)));
      return;
    }
    if (!req.stale()) await adapters[name](req);
  };
}

const VIEW_ADAPTERS: readonly ViewMountAdapter[] = [
  { id: 'conflict-compare', matches: ({ tab }) => isConflictCompare(tab.path), mount: mountConflict },
  { id: 'compare', matches: ({ tab }) => tab.path.startsWith('compare://'), mount: mountCompare },
  { id: 'pdf', matches: ({ tab }) => tab.route === 'pdf', mount: mediaAdapter('mountPdf') },
  { id: 'rich-docx', matches: ({ tab }) => tab.route === 'rich', mount: mediaAdapter('mountRich') },
  { id: 'slides', matches: ({ tab }) => tab.route === 'slides', mount: mediaAdapter('mountSlides') },
  { id: 'prose', matches: ({ tab }) => tab.route === 'prose', mount: mediaAdapter('mountProse') },
  { id: 'image', matches: ({ tab }) => tab.route === 'image', mount: mediaAdapter('mountImage') },
  { id: 'edit', matches: ({ mode }) => mode === 'edit', mount: mountSource },
  { id: 'markdown', matches: ({ mode, runtime }) => runtime.ctx.state.isMarkdownRenderMode(mode), mount: mountMarkdown },
  { id: 'csv', matches: ({ mode }) => mode === 'csv', mount: mountTable },
  { id: 'text', matches: () => true, mount: mountStream },
];
function createMountState(ctx: MountViewCtx) {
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
    if (ctx.state.store.active()?.path !== path || seq !== mountEpoch.value) { pendingJumps.delete(path); return; }
    const surface = ctx.state.currentMarkdown;
    if (surface && surface.path === path) {
      // 即时渲染 / 渲染预览：按源码行映射到块位置。面刚接上 DOM 时排版可能还没稳定，下一帧再定位
      requestAnimationFrame(() => {
        if (pendingJumps.get(path) !== line || ctx.state.currentMarkdown !== surface) return;
        surface.scrollToSourceLine(line, 'content');
        pendingJumps.delete(path);
        // 字体就绪前排版还会变（网页字体、公式晚于首帧改变上方的高度）：字体就绪后按同一目标复核一次。
        // 期间用户已经滚动（位置不在刚才的落点上）或已切走，就不再打扰
        const fonts = document.fonts;
        if (!fonts || fonts.status === 'loaded') return;
        const landed = surface.scrollFrameGeometry().scrollTop;
        void fonts.ready.then(() => {
          if (ctx.state.currentMarkdown !== surface || ctx.state.store.active()?.path !== path) return;
          if (Math.abs(surface.scrollFrameGeometry().scrollTop - landed) > 4) return;
          surface.scrollToSourceLine(line, 'content');
        });
      });
      return;
    }
    // 当前显示的必须正是这个路径的视图（切标签后旧视图可能还没拆，不能定位到别人身上）
    if (viewPath(ctx.state.currentViewKey) !== path) return;
    if (isStreamView(ctx.state.currentView)) {
      void ctx.state.currentView.goToLine(line, undefined, true);
      pendingJumps.delete(path);
    } else if (isSourceView(ctx.state.currentView)) {
      if (!ctx.state.currentView.view) return; // 源码面还在挂载（正文未到）：等挂载完成的回调
      ctx.state.currentView.goToLine(line);
      pendingJumps.delete(path);
    } else if (ctx.state.currentView) {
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
    ctx.state.settings.readOnlyMode === true || ctx.state.tabLock.has(tab.path) ||
    // 恢复时超 10MB 编辑上限的草稿（正文保留在会话）：只读挂载，上限保护不弱化
    tab.oversizedDraft === true;
  /** 源码编辑面的能力描述：中段按标签语言现算；可编辑性随标签锁与全局只读实时变化。 */
  /** 全局字号（设置 fontSize）作为视图的字号提供者：读偏好，写入经壳层同一入口（派发到当前视图并持久化）。
   *  源码、流式、表格与对比视图的字号都挂在同一偏好上。 */
  const fontZoom = (): ViewZoomProvider => ({ get: () => ctx.state.settings.fontSize ?? 12, set: n => ctx.applyFontSize(n) });
  /** 渲染面（预览 / 即时渲染共用同一 PM 文档）的活动描述：中段同一份（格式钮留位），可编辑性随面的只读状态实时变化。
   *  面的销毁仍由 destroyView 负责（两形态不暂存），这里只登记能力，不重复释放。 */
  const openRenderActivity = (surface: MarkdownSurfaceT, key: string, epoch: number): WorkbenchViewContract =>
    ctx.state.activity.open({
      kind: 'markdown', tabKey: key, instance: surface, epoch,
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
  const openCsvActivity = (instance: CsvViewT, tab: TabState, host: HTMLElement, epoch: number): WorkbenchViewContract => {
    // 切回暂存表格时全局锁可能已经变化。网格双击、键盘和工作台动作都要读取当前状态。
    const access = () => ctx.state.modeAccessOf(tab, 'csv');
    instance.isLocked = () => !access().canEdit;
    const entry = ctx.state.activity.open({
      kind: 'csv', tabKey: viewKey(tab, 'csv'), instance, epoch,
      providers: { table: instance,
        context: () => (tab.language === 'Xlsx' ? xlsxContext() : csvContext()),
        edit: {
          get canEdit() { return access().canEdit && instance.canEdit; },
          get reasonKey() { return access().editReasonKey ?? 'action.readOnly'; },
        },
        zoom: fontZoom(),
      },
      // 登记表保证 release 只调用一次：关闭 / 淘汰 / 迟到都走这一条释放路径（暂存中的实例不在此列）。
      hooks: { release: () => { host.remove(); instance.destroy(); } },
    });
    csvActivity.set(instance, entry);
    return entry;
  };
  const sourceProviders = (tab: TabState, view: EditViewT): WorkbenchViewProviders => ({
    source: view, context: () => (tab.language === 'Markdown' ? markdownContext() : textContext()),
    edit: { get canEdit() { return !tabLocked(tab); }, reasonKey: 'action.readOnly' },
    zoom: fontZoom(),
    // 源码面是等宽文本——列标尺的目标是编辑器的滚动容器（内核就绪前为空，宿主据此收起标尺整行）
    ruler: { get target(): HTMLElement | null { return view.view?.scrollDOM ?? null; } },
  });
  return { ctx, mountEpoch, switchAnchor, reloadText, takeAnchor, pendingMount, compareCarry, pendingJumps, requestLineJump, runLineJump, modeLock, workbookViewport, workbookState, viewKey, sourceActivity, tabLocked, fontZoom, openRenderActivity, csvActivity, openCsvActivity, sourceProviders };
}

export function createMountView(ctx: MountViewCtx) {
  const runtime = createMountState(ctx);
  const parking = createViewParking(runtime, mountView);
  const { mountEpoch, switchAnchor, reloadText, pendingMount, requestLineJump, modeLock, workbookViewport, workbookState } = runtime;
  const { parkCurrentView, resumeParkedView, maybeRenderView, restoreSwitchAnchor, destroyView, remountView, clearViewarea, csvEvictedEdits, parkedCsv } = parking;
  async function mountView(tab: TabState, mode: ViewMode, seq = mountEpoch.value, stage: StagedSwap | null = null): Promise<void> {
    const documentSession = ctx.docs.store.ensure(tab.path);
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
      ctx.docs.ensureFileMeta(tab.path);
      // 历史会话里的尾随台伪标签（尾随日志看板已下线）：无可重建的视图，如实关掉这一个标签。
      if (tab.path === 'tail://') {
        ctx.state.store.closeByPath(tab.path);
        return;
      }
      // 会话恢复时 openFile 可能尚未返回。复用编码探测的 textOpen，避免先向超限文件请求表格索引。
      if (mode === 'csv' && (tab.language === 'CSV' || tab.language === 'TSV') && !ctx.docs.store.sizes.has(tab.path)) {
        try {
          const meta = await textOpen(tab.path);
          if (stale() || !ctx.docs.store.isCurrent(documentSession)) return;
          if (!ctx.docs.store.sizes.has(tab.path)) ctx.docs.store.sizes.set(tab.path, meta.len);
        } catch (err) {
          if (!stale()) flash($tf('err.openFail', errorText(err)));
          return;
        }
      }
      const size = ctx.docs.store.sizes.get(tab.path);
      if (tab.route === 'text' && size !== undefined && !tab.path.startsWith('draft://')) {
        if (tab.language === 'CSV' || tab.language === 'TSV') {
          const access = ctx.state.modeAccessOf(tab, 'csv');
          if (mode === 'csv' && !access.tableAvailable) {
            ctx.state.setMode(tab, 'view');
            return;
          }
          if (!access.tableAvailable) flash($t('csv.tooLarge'));
          else if (!access.canSaveAs) flash($t('csv.editTooLarge'));
        } else if (tab.language === 'Markdown' && mode === 'edit' && size > WYSIWYG_LIMIT && size <= EDIT_LIMIT) {
          flash($t('msg.mdIrTooLarge'));
        }
      }
      const req = { runtime, parking, tab, mode, seq, stage, reloaded, documentSession, stale };
      const adapter = VIEW_ADAPTERS.find(candidate => candidate.matches(req));
      if (!adapter) throw new Error('Missing view adapter');
      await adapter.mount(req);
      if (!stale() && ctx.docs.store.isCurrent(documentSession)) documentSession.surface = mode;
    } finally {
      if (!stale() && reloadText.get(documentSession) === reloaded) reloadText.delete(documentSession);
      modeLock.set(tab.path, false);
      const next = pendingMount.get(tab.path);
      if (next) {
        pendingMount.delete(tab.path);
        // 排队期间用户已切到其他路径：旧请求随本次代次作废，不能拆掉当前视图。
        if (ctx.state.store.active()?.path === next.tab.path) {
          // 有更新意图：先拆掉刚挂载的视图，再按最新模式重挂

          // 先把刚挂载的编辑面的最新内容收回缓冲：初始挂载期间的新键入不能丢（重放挂载以缓冲为文本来源）
          const live = ctx.state.currentView;
          if (isSourceView(live) && live.view) {
            const path = next.tab.path;
            const dirty = ctx.docs.store.dirty.get(path) === true;
            const doc = live.view.state.doc.toString();
            ctx.docs.store.buffers.set(path, {
              state: ctx.snapshotEditorBufferState(live.view.state), dirty,
              scrollTop: live.view.scrollDOM.scrollTop, anchor: live.captureScrollAnchor(), markdownNewline: live.primaryNewline,
              markdownMixed: live.newlineIsMixed,
            });
            if (path.startsWith('draft://')) {
              ctx.docs.store.drafts.set(path, doc);
              const dt = ctx.state.store.tabs.find(t => t.path === path);
              if (dt) dt.draftContent = doc;
            }
            if (dirty) ctx.docs.writeSnapshot(path, doc, path.startsWith('draft://'));
          }
          destroyView();
          clearViewarea();
          ctx.state.currentViewKey = `${next.tab.path}#${next.tab.route}#${next.mode}`;
          const replaySeq = mountEpoch.value;
          // 重放挂载同样要在完成后刷新工具栏（否则快速连切形态后格式组可能一直置灰）
          void mountView(next.tab, next.mode).then(() => {
            if (replaySeq !== mountEpoch.value) return; // 被更新的挂载意图作废：不得占有右轨
            ctx.chrome.refreshViewCommands();
            ctx.chrome.reconcileRail();
          });
        }
      }
    }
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
