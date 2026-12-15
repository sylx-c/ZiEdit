/**
 * 动作注册表：菜单 / 工具栏 / 命令面板 / 快捷键共用的单一动作来源（复用 chrome.ts 的 ActionRegistry 类）。
 * - 统一权限包装：所有可改文档 / 写原文件的动作共享同一判定——全局只读、本标签编辑锁、Office / PDF 标签、
 *   渲染预览（'md'）下一律禁用；enabled 按文档 / 模式状态判决，不依赖异步挂载的视图实例。
 * - 动作定义：file.* / edit.* / find.* / nav.* / view.* / tbmd.* / tbcsv.* / tbimg.* / tools.* / help.*；
 *   工具栏上下文动作：CSV 公式与分隔符、图片缩放、Markdown 格式钮（canFormatMarkdown）。
 * - 外部修改协调：ExternalChangeCoordinator 单飞入口（窗口 focus / 标签 activation / 轮询共用）、
 *   clean 热刷新、脏标签冲突条三动作与冻结内存对比、stat 错误分类（删除 / 暂不可读）。
 * - 外观与文本工具：字号（10–18，两态一致）、本地字体、差异 / 大纲 / 当前行高亮配色覆盖、行尾转换另存、批量替换。
 * 依赖方向：app → action-registry → shell/chrome、shell/external-changes、shell/conflict-bar、shell/help；
 * 本模块不持有视图：一切经 ctx 注入的活绑定（动作 run 时才求值）。
 */
import { openShortcuts, openUserGuide } from './help';
import { DEFAULT_COLUMN_MARKERS, markerColumns } from './ruler';

import { treeTarget } from '../file-tree/target';

import { open as openDialog } from '@tauri-apps/plugin-dialog';

import { WYSIWYG_LIMIT, lineBatchAllowed, type ViewMode } from '../common/mode';

import { backupListForFile, backupReadSnapshot, fontRead, formatJson, formatXml, fileStat, textReadAll, type TabState, type Settings } from '../common/ipc';

import { convertEol, nlSaveName, NL_PRESETS, type NlId } from '../common/text';

import { writeClipboardText } from '../common/clipboard';

import type { DiskBaseline } from '../common/editor-buffer';

import type { LineBatchOp, EditView as EditViewT, EditStatus } from '../text-view/edit';

import type { ImageView as ImageViewT } from '../image-view/view';

import type { PdfView } from '../pdf-view/view';

import type { MdFormatCmd } from '../markdown-view/mdformat';

import { NAV_SHORTCUTS } from '../compare-view/layout';

import { ActionRegistry, applyTheme, dlgAlert, dlgPrompt, flash, openPalette, openThemeDialog, overlayDialog, type ActionAvailability, type OverlayMask, type PaletteFileSource, type CtxMenuItem } from './chrome';

import { errorText, t as $t, tf as $tf } from '../common/i18n';

import { clampFontSize } from '../common/fontSize';

import { dirOf, isRealFilePath, isVirtualTab } from '../common/paths';

import { CONFLICT_COMPARE_PREFIX } from '../common/tab-title';
import { openSnapshotHistory } from './snapshot-history';

import { applyViewFontSize, contextState, type ProviderState } from './view-capabilities';
import type { ViewActivity } from './view-lifecycle';

import { readerNavigationOf } from './reader-navigation';

import { ConflictBar } from './conflict-bar';

import { ExternalChangeCoordinator } from './external-changes';
import type { CompareView as CompareViewT } from '../compare-view/view';
import type { MarkdownSurface as MarkdownSurfaceT } from '../markdown-view/pm/view';
import type { TextView as TextViewT, TextViewStatus } from '../text-view/view';
import type { CsvView as CsvViewT, CsvView } from '../csv-view/table';
import type { RichDocxView as RichDocxViewT } from '../docx-rich/view';
import { type SessionField, DocumentSessionStore, type SourceBuffers } from './document-session';
import { SidebarCtl } from './sidebar';
import { TabStore } from '../common/state';
import { viewModules as vm } from './view-modules';

// ---- ctx 类型（依据 app.ts 的注入字面量生成，成员随拆分自动更新；改名/收窄请改 app.ts 的绑定）----
export interface ActionRegistryCtx {
  CompareView: import('./view-modules').ViewModules['CompareView'];
  CsvView: import('./view-modules').ViewModules['CsvView'];
  EDIT_LIMIT: import('./view-modules').ViewModules['EDIT_LIMIT'];
  EditView: import('./view-modules').ViewModules['EditView'];
  ImageView: import('./view-modules').ViewModules['ImageView'];
  RichDocxView: import('./view-modules').ViewModules['RichDocxView'];
  PptxView: import('./view-modules').ViewModules['PptxView'];
  TextView: import('./view-modules').ViewModules['TextView'];
  activeName: () => string | null;
  activeTab: () => TabState | null;
  closeAllTabs: () => void;
  closeTabGuarded: (i: number, after?: () => void) => Promise<boolean>;
  cmpView: CompareViewT | null;
  conflictBars: Map<string, ConflictBar>;
  conflictCompareText: Map<string, string>;
  /** 冻结对比伪标签的两侧标签；没有登记的沿用「当前编辑 / 磁盘快照」。 */
  compareLabels: Map<string, { a: string; b: string }>;
  conflictSlot: HTMLElement;
  csvDelimiters: Map<string, string>;
  currentEncoding: (path: string) => Promise<string>;
  currentMarkdown: MarkdownSurfaceT | undefined;
  currentView: TextViewT | EditViewT | CsvViewT | CompareViewT | ImageViewT | PdfView | RichDocxViewT | import('../pptx-view/view').PptxView | import('../prose-view/view').ProseView | null;
  dirtyPaths: SessionField<"dirty">;
  documents: DocumentSessionStore;
  editStatus: EditStatus | null;
  editorBuffers: SourceBuffers;
  encodingByPath: SessionField<"encoding">;
  ensurePanels: typeof import('./view-modules').ensurePanels;
  fileMtimes: SessionField<"mtime">;
  fileOps: { saveRichMarkdown: (path: string) => Promise<boolean>; saveCsvView: (view: CsvView, path: string) => Promise<boolean>; exportMarkdown: (kind: 'docx' | 'pdf') => Promise<boolean>; reloadDocument: (path: string, observed: DiskBaseline, isCurrent: () => boolean) => Promise<"reloaded" | "readError" | "busy">; openPath: (path: string, line?: number | undefined, isDir?: boolean, opts?: { syncTree?: boolean | undefined; } | undefined) => Promise<void>; openFileIntoTab: (path: string, line?: number | undefined, opts?: { syncTree?: boolean | undefined; } | undefined) => Promise<void>; closeTabGuarded: (i: number, after?: (() => void) | undefined) => Promise<boolean>; saveTextAs: (content: string, defaultName: string, encoding?: string, sourcePath?: string | undefined, forbidSource?: boolean) => Promise<string | null>; saveDraftAs: (content: string, draftPath: string) => Promise<void>; saveDirtyIfAny: (explicit: boolean) => Promise<boolean>; saveBufferedTab: (path: string) => Promise<boolean>; saveDirtyTab: (path: string) => Promise<boolean>; promptRename: (path: string, prefix: boolean) => void; finishRename: (path: string, target: string, prefix: boolean, movedLiveView?: boolean) => void; reloadActiveTab: (tab: TabState | null | undefined, confirmDirty: boolean) => Promise<void>; };
  fileSizes: SessionField<"size">;
  homeDirCached: string;
  ingestImageBytes: (t: TabState, load: () => Promise<Array<{ bytes: Uint8Array; mime: string; name: string }>>) => Promise<void>;
  isWordOoxmlPath: (p: string) => boolean;
  localRoot: string | null;
  mdImageIngestContext: (t: TabState | null) => boolean;
  modeLock: ReturnType<typeof import('./view-router').createMountView>['modeLock'];
  modeOf: (tab: TabState) => ViewMode;
  mountEpoch: ReturnType<typeof import('./view-router').createMountView>['mountEpoch'];
  newDraft: (content?: string) => void;
  openAboutDialog: () => Promise<void>;
  openBackupDirectory: () => void;
  openFontPopover: () => void;
  openImageHost: () => void;
  openNormalizeDialog: () => void;
  openPath: (path: string, line?: number, isDir?: boolean, opts?: { syncTree?: boolean }) => Promise<void>;
  openSettings: (options?: { group?: import('./settings').SettingsGroupId; focus?: string }) => void;
  paletteFileSource: () => PaletteFileSource;
  popupAbove: (anchor: HTMLElement, items: CtxMenuItem[]) => void;
  recoveryPending: SessionField<"recovery">;
  redoDepth: import('./view-modules').ViewModules['redoDepth'];
  refreshViewCommands: () => void;
  /** 把「缩略图」与「短文档自动收起」两个设置写给右轨宿主 */
  railConfigure: () => void;
  /** 标尺显隐对账（「视图 → 列标尺」与活动视图变化后调用）；列标线 / 字号变化后重建。 */
  applyRulerVisible: () => void;
  updateMarkers: () => void;
  /** 当前活动视图是否是等宽文本（源码 / 流式查看面）：只有这类视图才有列标尺与列标线可切。 */
  hasRulerTarget: () => boolean;
  render: () => void;
  renderStatus: () => void;
  renderTabs: () => void;
  reopenClosedTab: () => void;
  replaceViaSource: (tab: TabState, seed: string) => void;
  rgbaToPng: (rgba: Uint8Array, width: number, height: number) => Promise<Uint8Array | null>;
  runSourceMdFormat: (v: EditViewT, cmd: MdFormatCmd) => void;
  saveCsvView: (view: InstanceType<typeof vm.CsvView>, path: string) => Promise<boolean>;
  saveDraftAs: (content: string, draftPath: string) => Promise<void>;
  saveRichMarkdown: (path: string) => Promise<boolean>;
  saveTextAs: (content: string, defaultName: string, encoding?: string, sourcePath?: string | undefined, forbidSource?: boolean) => Promise<string | null>;
  sbLayoutKey: string;
  setMode: (tab: TabState, m: ViewMode) => void;
  settings: Settings;
  settingsSave: (s?: Settings) => void;
  sidebarCtl: SidebarCtl;
  sidebarEl: HTMLElement;
  sidebarVisible: boolean;
  store: TabStore;
  tabLock: Set<string>;
  toggleMode: (m: 'csv') => void;
  promptCreate: (dir: string, isDir: boolean) => void;
  rebuildTree: () => Promise<void>;
  mountView: (tab: TabState, mode: ViewMode) => Promise<void>;
  /** 同标签同形态原地重挂（先拆后挂）：避免旧视图残留在视图区里叠加 */
  remountView: (tab: TabState, mode: ViewMode) => void;
  workbookState?: (path: string) => { formulas: boolean };
  undoDepth: import('./view-modules').ViewModules['undoDepth'];
  viewStatus: TextViewStatus | null;
  withEdit: (fn: (v: EditViewT) => void) => void;
  wrapMap: Map<string, boolean>;
  writeSnapshot: (path: string, content: string, draft: boolean) => Promise<boolean>;
  wysiwygEligible: (tab: TabState) => boolean;
  /** 活动实例登记表：动作的可用性与执行读同一份活动描述。 */
  activity: ViewActivity;
}
// ---- ctx 类型结束 ----
/** 改写文档或写原文件的动作：可用性读活动视图的编辑提供者。 */
const MODIFYING_ACTION = /^(?:edit\.(?:undo|redo|cut|paste|format|column|lineBatch|normalize|nlSave|encSave)|find\.replace|tbmd\.(?:headings|bold|italic|strike|inlineCode|codeBlock|link|table)|file\.save$)/;
/** 只对渲染形态（渲染预览 / 即时渲染）开放的入口：体量闸按 4 MiB 的渲染上限判，而不是 10 MiB 的编辑上限。 */
const RENDERED_MODE_ACTION = /^(?:view\.md(?:Wysiwyg|Preview)|tbmd\.(?:preview|ir))$/;
export function createActionRegistry(ctx: ActionRegistryCtx) {
  const reg = new ActionRegistry();
  const registerAction = reg.add.bind(reg);
  // 所有可改文档/写原文件的动作共享权限判定，菜单、工具栏、命令面板和快捷键同源。
  reg.add = def => {
    if (def.id === 'file.saveAs' || def.id === 'tbcsv.delim') {
      const enabled = def.enabled;
      def.enabled = () => enabled?.() !== false && !['Docx', 'Pptx', 'Xlsx', 'Pdf'].includes(ctx.activeTab()?.language ?? '');
    }
    if (MODIFYING_ACTION.test(def.id)) {
      const enabled = def.enabled;
      def.enabled = () => enabled?.() !== false && !ctx.settings.readOnlyMode
        && (!ctx.activeTab() || (!ctx.tabLock.has(ctx.activeTab()!.path) && ctx.activeTab()!.oversizedDraft !== true))
        && !['Docx', 'Pptx', 'Xlsx', 'Pdf'].includes(ctx.activeTab()?.language ?? '')
        && (def.id === 'file.save' || !ctx.activeTab() || ctx.modeOf(ctx.activeTab()!) !== 'md');
    }
    const availability = def.availability;
    def.availability = () => {
      const own = availability?.();
      if (own?.enabled === false) return own;
      const tab = ctx.activeTab();
      if (tab && ctx.modeLock.get(tab.path) && /^(?:edit\.|find\.|tbmd\.|file\.save(?:As)?$)/.test(def.id)) {
        return { enabled: false, reasonKey: 'action.busy' };
      }
      if (def.enabled?.() !== false) return own ?? { enabled: true };
      let reasonKey = !tab ? 'action.noDocument'
        : ctx.modeLock.get(tab.path) ? 'action.busy'
        : ctx.settings.readOnlyMode || ctx.tabLock.has(tab.path) ? 'action.readOnly'
        : (ctx.fileSizes.get(tab.path) ?? 0) > (RENDERED_MODE_ACTION.test(def.id) ? WYSIWYG_LIMIT : ctx.EDIT_LIMIT) ? 'action.tooLarge'
        : 'action.unsupported';
      // 动作与状态读同一份活动描述——活动视图声明不可编辑时，改写类动作用视图给出的原因；
      // 活动标签的视图还在挂载时说明「尚未就绪」，而不是笼统的「不支持」。
      const edit = ctx.activity.current?.providers.edit;
      if (edit && !edit.canEdit && MODIFYING_ACTION.test(def.id)) reasonKey = edit.reasonKey ?? 'action.readOnly';
      else if (reasonKey === 'action.unsupported' && ctx.activity.pending) reasonKey = 'action.notReady';
      return { enabled: false, reasonKey };
    };
    registerAction(def);
  };
  // ---- 菜单内联分组：同类开关/步进并成一行，避免逐项平铺 ----
  reg.defineInlineGroup({
    label: 'menu.groupTheme',
    actions: ['view.theme'],
    shorts: { 'view.theme': 'tb.themePick' },
  });
  reg.defineInlineGroup({
    label: 'menu.groupFontSize',
    actions: ['view.zoomOut', 'view.zoomReset', 'view.zoomIn'],
    // 中间的按钮直接显示当前字号（出厂为 12）：既是读数也是「点一下回到出厂字号」的入口
    shorts: { 'view.zoomReset': () => String(ctx.settings.fontSize ?? 12) },
    disabled: { 'view.zoomReset': () => (ctx.settings.fontSize ?? 12) === 12 },
  });
  reg.defineInlineGroup({
    label: 'menu.groupFont',
    actions: ['tools.importFont', 'tools.fontReset'],
  });
  reg.defineInlineGroup({
    label: 'menu.groupMdMode',
    actions: ['view.mdSource', 'view.mdPreview', 'view.mdWysiwyg'],
  });
  // ---- 活动描述是唯一的能力来源----
  // 编辑控制读活动描述的 edit 提供者；视图专属动作读中段清单（清单即该视图支持的动作集）；
  // 查找、大纲、书签、跳行等阅读导航读 reader-navigation 的结构适配；执行一律落在活动实例上。
  // 不再维护 currentViewKind / BY_KIND 分派，也不再在入口用 instanceof 认具体视图类。
  const active = () => ctx.activity?.current ?? null;
  const activeInstance = <T extends object = object>(): T | null => (active()?.instance as T | null) ?? null;
  /** 结构能力：活动实例是否实现了某个入口（替代各入口的 instanceof 判定）。 */
  const hasMethod = (name: string): boolean => {
    const inst = activeInstance<Record<string, unknown>>();
    return !!inst && typeof inst[name] === 'function';
  };
  /** 结构调用：把动作执行落在活动实例的入口上；没有入口时不动作。 */
  const callMethod = (name: string, ...args: unknown[]): unknown => {
    const inst = activeInstance<Record<string, unknown>>();
    const fn = inst?.[name];
    return typeof fn === 'function' ? (fn as (...a: unknown[]) => unknown).apply(inst, args) : undefined;
  };
  /** 改写类动作的总闸：活动描述的编辑提供者（含标签锁与全局只读的实时判决）。 */
  const editEnabled = (): boolean => active()?.providers.edit?.canEdit === true;
  /** 「这个视图有可编辑面」——只看视图形态，不看此刻是否被锁。
   *  解除标签锁 / 回到源码这类动作必须用它：被锁住时 canEdit 为假，用 canEdit 判决会让「解锁」自己被禁用。 */
  const editCapable = (): boolean => !!active()?.providers.edit;
  const isEditActive = () => editEnabled() && ctx.activeTab() != null;
  /** 文本-代码标签形态（伪标签含 compare://；CSV/对比源码态也走此形态）。 */
  const isTextActive = () => ctx.activeTab()?.route === 'text';
  const activeReader = () => readerNavigationOf(activeInstance());
  const isFindActive = () => activeReader() !== null;
  /** 上下文动作：活动描述的中段列出了它才可用；挂载中说明「忙」，没有标签说明「请先打开文件」。 */
  const contextAvailability = (id: string): ProviderState | { enabled: false; reasonKey: string } => {
    const tab = ctx.activeTab();
    if (!tab) return { enabled: false, reasonKey: 'action.noDocument' };
    const contract = active();
    if (!contract) return { enabled: false, reasonKey: ctx.activity.pending ? 'action.busy' : 'action.unsupported' };
    return contextState(contract, id);
  };

  reg.add({ id: 'view.outline', label: 'act.outline', group: 'view', run: () => ctx.sidebarCtl.show(ctx.sidebarCtl.isOutlineShown() ? 'files' : 'outline') });
  /** 比较视图在场且有差异（差异步进键位放行判决 无差异即禁用） */
  const hasDiffs = () => !!ctx.cmpView && ctx.cmpView.diffCount() > 0;
  const isMdActive = () => {
    const t = ctx.activeTab();
    return !!t && t.route === 'text' && t.language === 'Markdown' && !t.path.startsWith('compare://');
  };
  const mdMode = (m: ViewMode): void => {
    const t = ctx.activeTab();
    if (!t) return;
    // 显式进入可编辑形态（即时渲染或源码）时只解除本标签的会话锁；全局只读与磁盘只读保护不变
    if (m !== 'md' && ctx.settings.readOnlyMode !== true) applyTabLock(false);
    ctx.setMode(t, m);
  };

  reg.add({ id: 'file.newDraft', label: 'act.newDraft', shortcut: 'Ctrl+N', group: 'file', icon: 'newFile', tint: 'blue', run: () => ctx.newDraft() });
  const createAtTree = (folder: boolean): void => {
    const target = treeTarget(null, ctx.localRoot, ctx.settings.newDocSaveDir ?? null);
    if (!target) {
      flash($t('tree.needFolder'));
      return;
    }
    void (async () => {
      if (target.mountedCustom) await ctx.openPath(target.dir, undefined, true);
      ctx.promptCreate(target.dir, folder);
    })();
  };
  reg.add({ id: 'tree.newFile', label: 'tree.newFile', group: 'file', run: () => createAtTree(false) });
  reg.add({ id: 'tree.newFolder', label: 'tree.newFolder', group: 'file', run: () => createAtTree(true) });
  reg.add({ id: 'tree.refresh', label: 'tree.refresh', group: 'file', run: () => void ctx.rebuildTree() });
  reg.add({
    id: 'file.openDefaultDir', label: 'act.openDefaultDir', group: 'file',
    enabled: () => !!ctx.settings.newDocSaveDir,
    run: () => {
      const dir = ctx.settings.newDocSaveDir;
      if (dir) void ctx.openPath(dir, undefined, true);
    },
  });
  reg.add({
    id: 'file.openFile', label: 'act.openFile', shortcut: 'Ctrl+O', group: 'file', icon: 'open', tint: 'amber',
    run: () => void openDialog({ multiple: true }).then(paths => {
      for (const p of paths ?? []) void ctx.openPath(p);
    }).catch(error => dlgAlert($tf('err.openFail', errorText(error)))),
  });
  reg.add({
    id: 'file.openFolder', label: 'act.openFolder', shortcut: 'Ctrl+Shift+O', group: 'file', icon: 'folder',
    run: () => void openDialog({ directory: true }).then(path => {
      if (path) void ctx.openPath(path, undefined, true);
    }).catch(error => dlgAlert($tf('err.openFail', errorText(error)))),
  });
  reg.add({
    id: 'file.compare', label: 'act.compare', group: 'file', icon: 'replace', tint: 'amber',
    run: () => {
      void openDialog({ multiple: true }).then(async paths => {
        let [a, b] = (paths ?? []) as (string | null)[];
        if (!a) return;
        if (!b) {
          b = ((await openDialog({ multiple: false })) as string | null) ?? null;
          if (!b) return;
        }
        openCompare(a, b);
      }).catch(error => dlgAlert($tf('err.openFail', errorText(error))));
    },
  });
  function openCompare(a: string, b: string): void {
    ctx.store.open({
      path: `compare://${encodeURIComponent(a)}|${encodeURIComponent(b)}`,
      route: 'text',
      language: null,
      scroll: 0,
    });
    ctx.render();
  }
  // Markdown 离线导出（Word / PDF）：只对活动的 Markdown 标签启用，三种形态与草稿同口径
  reg.add({
    id: 'file.exportDocx', label: 'export.docx', group: 'file',
    enabled: () => {
      const tab = ctx.activeTab();
      return !!tab && tab.route === 'text' && tab.language === 'Markdown';
    },
    run: () => void ctx.fileOps.exportMarkdown('docx'),
  });
  reg.add({
    id: 'file.exportPdf', label: 'export.pdf', group: 'file',
    enabled: () => {
      const tab = ctx.activeTab();
      return !!tab && tab.route === 'text' && tab.language === 'Markdown';
    },
    run: () => void ctx.fileOps.exportMarkdown('pdf'),
  });
  reg.add({
    id: 'file.save', label: 'act.save', shortcut: 'Ctrl+S', group: 'file', icon: 'save', tint: 'violet',
    enabled: () => {
      const t = ctx.activeTab();
      return !!t && t.route === 'text' && !isVirtualTab(t.path) && !ctx.tabLock.has(t.path)
        && (ctx.currentMarkdown?.path === t.path ? !ctx.currentMarkdown.isReadOnly
          : ctx.currentView instanceof ctx.EditView || ctx.currentView instanceof ctx.CsvView && ctx.currentView.canEdit);
    },
    run: () => {
      if (ctx.currentMarkdown) void ctx.saveRichMarkdown(ctx.currentMarkdown.path);
      else if (ctx.currentView instanceof ctx.EditView) ctx.currentView.requestSave();
      else if (ctx.currentView instanceof ctx.CsvView) {
        const view = ctx.currentView; const tab = ctx.activeTab();
        if (!tab) return;
        void ctx.saveCsvView(view, tab.path);
      } else flash($t('msg.noDirtyInView'));
    },
  });
  reg.add({
    id: 'file.saveAs', label: 'act.saveAs', shortcut: 'Ctrl+Shift+S', group: 'file', icon: 'saveAs', tint: 'slate',
    enabled: () => {
      const t = ctx.activeTab();
      // 草稿与 file.save 同口径放行（草稿的「保存」本就是另存）；对比/尾随台伪标签仍禁用
      return !!t && t.route === 'text' && !isVirtualTab(t.path);
    },
    run: () => {
      const tab = ctx.activeTab();
      if (!tab) return;
      if (ctx.currentMarkdown?.path === tab.path) {
        const content = ctx.currentMarkdown.getContent();
        if (tab.path.startsWith('draft://')) void ctx.saveDraftAs(content, tab.path);
        else void ctx.saveTextAs(content, ctx.activeName() ?? 'untitled.md', 'UTF-8', tab.path);
        return;
      }
      if (tab.path.startsWith('draft://')) {
        // 草稿：与 Ctrl+S 同一收口——saveDraftAs（默认扩展名随语言，成功后标签关联新文件并关草稿）
        const content = ctx.currentView instanceof ctx.EditView ? ctx.currentView.getContent() : '';
        void ctx.saveDraftAs(content, tab.path);
        return;
      }
      if (ctx.currentView instanceof ctx.EditView) {
        void ctx.saveTextAs(ctx.currentView.getContent(), ctx.activeName() ?? 'untitled.txt', 'UTF-8', tab.path);
        return;
      }
      // 查看模式直接另存：整读 → 另存对话框。超编辑上限的流式查看面没有驻留全文，
      // text_read_all 后端同样拒绝整读：明确禁用这条路径并提示，不静默失败。
      if ((ctx.fileSizes.get(tab.path) ?? 0) > ctx.EDIT_LIMIT
        && !ctx.editorBuffers.has(tab.path) && !ctx.recoveryPending.has(tab.path)) {
        flash($t('action.tooLarge'));
        return;
      }
      void (async () => {
        try {
          const raw = ctx.editorBuffers.get(tab.path)?.state.doc.toString() ?? ctx.recoveryPending.get(tab.path)?.content
            ?? await textReadAll(tab.path, await ctx.currentEncoding(tab.path));
          await ctx.saveTextAs(raw, ctx.activeName() ?? 'untitled.txt', await ctx.currentEncoding(tab.path), tab.path);
        } catch (err) {
          dlgAlert($tf('err.saveAsFail', errorText(err)));
        }
      })();
    },
  });
  reg.add({
    id: 'file.closeTab', label: 'act.closeTab', shortcut: 'Ctrl+W', group: 'file', enabled: () => ctx.store.tabs.length > 0,
    run: () => ctx.closeTabGuarded(ctx.store.activeIndex),
  });
  // 关闭全部（Ctrl+Shift+W；脏标签逐个走关闭守卫）
  reg.add({
    id: 'file.closeAll', label: 'act.closeAllTabs', shortcut: 'Ctrl+Shift+W', group: 'file', enabled: () => ctx.store.tabs.length > 0,
    run: () => ctx.closeAllTabs(),
  });
  // 重开最近关闭（表驱动派发注册）
  reg.add({
    id: 'file.reopen', label: 'act.reopenTab', shortcut: 'Ctrl+Shift+T', group: 'file',
    run: () => ctx.reopenClosedTab(),
  });
  // ---- 文件重载（F5 手动 + 活动标签 mtime 轮询自动检测） ----
  // 外部修改状态记录在文档会话（按路径）：探测到冲突时 externalState(path).status === 'conflict'，
  // 「保留编辑」/保存收口/重载由状态机自身复位。不再用独立 Set——它不随关标签清理，
  // 重开同一路径会误报「外部修改」。
  const deletedPaths = ctx.documents.deleted; // 文件已不在（外部删除/移走）的路径（标记）
  function captureReloadTarget(tab: TabState) {
    const path = tab.path;
    const ticket = ctx.documents.capture(path);
    const saveEpoch = ctx.documents.getSaveEpoch(path); // 保存收口会推进 saveEpoch：旧探测据此作废
    const mount = ctx.mountEpoch.value;
    const dirty = ctx.dirtyPaths.get(path) === true;
    const isCurrent = () => ctx.activeTab() === tab && tab.path === path && ticket.session.path === path
      && ctx.documents.unchanged(ticket) && ctx.documents.getSaveEpoch(path) === saveEpoch
      && ctx.mountEpoch.value === mount && (ctx.dirtyPaths.get(path) === true) === dirty;
    return { isCurrent, dirty };
  }

  /** 成功读取前保留旧视图、缓冲、恢复快照及已读基线。 */
  async function reloadDocument(path: string, observed: DiskBaseline, isCurrent: () => boolean): Promise<'reloaded' | 'readError' | 'busy'> {
    return ctx.fileOps.reloadDocument(path, observed, isCurrent);
  }

  const externalChanges = new ExternalChangeCoordinator({
    state: path => ctx.documents.externalState(path),
    stat: async path => {
      const stat = await fileStat(path);
      if (stat.isDir) throw new Error('NOT_FOUND');
      return { len: stat.len, modifiedMs: stat.modifiedMs };
    },
    isDirty: path => ctx.dirtyPaths.get(path) === true,
    reload: reloadDocument,
  });

  function noteLoaded(path: string, { len, modifiedMs }: DiskBaseline): void {
    externalChanges.recordLoaded(path, { len, modifiedMs });
    ctx.fileMtimes.set(path, modifiedMs);
    ctx.fileSizes.set(path, len);
  }

  // ---- 冲突条三动作：脏标签遇外部修改绝不静默覆盖 ----
  // 「重新加载磁盘版」期间保留刚写的恢复快照（见 reloadDocument 的 F5 弃快照口径）。
  const keepRecoveryOnReload = new Set<string>();

  const conflictBarProbes = new Set<string>();
  function showConflictBar(path: string): void {
    if (ctx.conflictBars.has(path) || conflictBarProbes.has(path)) return;
    // 重载与比较只对可读的磁盘版提供。展示前先做一次读取探测（冲突路径必是已装入
    // 编辑缓冲的 ≤10MB 文件，探测开销与重载同量级）；不可读则收窄为「保留当前编辑」并如实说明。
    // 探测在途的重复通知不建第二条，落定后再挂。
    conflictBarProbes.add(path);
    void textReadAll(path)
      .then(() => true)
      .catch(() => false)
      .then(diskReadable => {
        conflictBarProbes.delete(path);
        // 探测在途期间标签已关或别的通知先落定了同路径条目：不再覆盖。
        if (!ctx.store.tabs.some(t => t.path === path) || ctx.conflictBars.has(path)) return;
        ctx.conflictBars.set(path, new ConflictBar(path, {
          keep: () => keepConflictEdits(path),
          reload: () => reloadConflicting(path),
          compare: () => openConflictCompare(path),
        }, { diskReadable }));
        syncConflictBars();
      });
  }

  function removeConflictBar(path: string): void {
    ctx.conflictBars.get(path)?.destroy();
    ctx.conflictBars.delete(path);
  }

  /** 只有活动标签的冲突条占据编辑器顶部；其余离屏保留，切回时原样复用。标签已不在的条回收。 */
  function syncConflictBars(): void {
    const active = ctx.activeTab()?.path;
    for (const [path, bar] of [...ctx.conflictBars]) {
      if (!ctx.store.tabs.some((t) => t.path === path)) {
        removeConflictBar(path);
        continue;
      }
      if (path === active) bar.attach(ctx.conflictSlot);
      else bar.detach();
    }
  }

  /** 「保留当前编辑」：内存内容、脏标与原 loaded 基线原样保留；后续保存仍受 expected 冲突保护。 */
  function keepConflictEdits(path: string): void {
    externalChanges.keepEditing(path);
    removeConflictBar(path);
    ctx.renderStatus();
    ctx.renderTabs();
  }

  /** 未保存内容只存在于 CSV 表格的记录补丁里（覆盖在已读基线上；磁盘已被改写时基线无从重建）：
   *  没有可落盘的全文，也不得拿驻留的源码缓冲顶替——那里面没有单元格修改。 */
  const hasTableEditsOnly = (path: string): boolean =>
    ctx.activeTab()?.path === path && ctx.currentView instanceof ctx.CsvView && ctx.currentView.dirty;

  /** 当前内存文本（LF）：富文本会话经 writer 取文本（按 revision 缓存）；活动源码视图的权威在
   *  视图自身的编辑器状态（缓冲只在切走时捕获），其余取驻留缓冲。 */
  function memoryTextOf(path: string): string | undefined {
    const content = ctx.documents.getMarkdownContent(path);
    if (content?.kind === 'rich') return content.kernel.getMarkdown();
    if (ctx.activeTab()?.path === path && ctx.currentView instanceof ctx.EditView) {
      return ctx.currentView.getContent();
    }
    if (hasTableEditsOnly(path)) return undefined;
    return ctx.editorBuffers.get(path)?.state.doc.toString();
  }

  /** 「重新加载磁盘版」：先为当前内存内容建立可恢复快照；快照失败或超限跳过则中止，不丢内容。 */
  async function reloadConflicting(path: string): Promise<void> {
    const tab = ctx.activeTab();
    if (!tab || tab.path !== path) return;
    const { isCurrent, dirty } = captureReloadTarget(tab);
    // 未保存内容只在表格的记录补丁里：没有可落快照的全文（驻留的源码缓冲、旧快照都不含单元格修改），
    // 不得跳过快照直接重载（契约：失败则中止不丢内容）。提示说明原因，并指向显式放弃的出口 F5（确认后丢弃）。
    if (hasTableEditsOnly(path)) {
      flash($t('conflict.tableReloadBlocked'));
      return;
    }
    // 只有未保存的编辑需要先保住；已转净的标签没有可丢内容，不多写一份恢复记录。
    const content = dirty ? memoryTextOf(path) ?? ctx.recoveryPending.get(path)?.content : undefined;
    // 脏却取不到可落快照的全文：同样是「没保住」，中止。
    if (dirty && content === undefined) {
      flash($t('conflict.snapshotFailed'));
      return;
    }
    if (content !== undefined && !(await ctx.writeSnapshot(path, content, false))) {
      if (isCurrent()) flash($t('conflict.snapshotFailed'));
      return;
    }
    // 快照落盘期间又有新输入：这份快照不含它，重载会丢——保留冲突条让用户重新决定。
    if (!isCurrent()) return;
    keepRecoveryOnReload.add(path);
    try {
      const result = await externalChanges.check(path, { isCurrent, force: true });
      if (result === 'readError' || result === 'deleted') flash($t('msg.reloadFailed'));
    } finally {
      keepRecoveryOnReload.delete(path);
    }
  }

  /** 「对比差异」：冻结此刻的内存文本与最新磁盘文本并排展示；无需先保存或放弃任一方。 */
  function openConflictCompare(path: string): void {
    const content = memoryTextOf(path);
    if (content === undefined) {
      // 静默无反应会让用户以为按钮失灵：说明取不到内存文本的原因
      flash($t(hasTableEditsOnly(path) ? 'conflict.tableCompareUnsupported' : 'conflict.compareUnavailable'));
      return;
    }
    const pseudo = CONFLICT_COMPARE_PREFIX + encodeURIComponent(path);
    ctx.conflictCompareText.set(pseudo, content); // 再次点击即以最新内存文本重新冻结
    ctx.compareLabels.delete(pseudo); // 冲突对比用默认标签
    ctx.store.open({ path: pseudo, route: 'text', language: null, scroll: 0 });
    ctx.render();
  }

  /** 历史快照面板只对可编辑的真实文件开放：草稿与各类伪标签没有磁盘历史。 */
  function snapshotHistoryAvailable(tab: TabState | null): boolean {
    return !!tab && tab.route === 'text' && isRealFilePath(tab.path) && (ctx.fileSizes.get(tab.path) ?? 0) <= ctx.EDIT_LIMIT;
  }

  /** 历史快照写回文档：源码编辑面整篇替换后走正常保存（保存前自动再滚一份备份，被替换的当前版本仍留在
   *  历史里，恢复本身可以再被恢复）；原本在渲染 / 表格形态的文档，保存后回到原形态。 */
  async function restoreSnapshotText(path: string, text: string): Promise<boolean> {
    const tab = ctx.activeTab();
    if (!tab || tab.path !== path || ctx.settings.readOnlyMode === true || ctx.tabLock.has(path)) return false;
    const mode = ctx.modeOf(tab);
    const back = (): void => {
      if (mode !== 'edit' && ctx.activeTab()?.path === path) ctx.setMode(tab, mode);
    };
    if (mode !== 'edit') ctx.setMode(tab, 'edit');
    // 挂载是异步的：等源码编辑面就位（与「渲染预览发起替换」同一口径），超时如实失败
    const started = Date.now();
    while (!(ctx.currentView instanceof ctx.EditView) && ctx.activeTab()?.path === path && Date.now() - started < 2500) {
      await new Promise<void>(resolve => setTimeout(resolve, 50));
    }
    const view = ctx.currentView instanceof ctx.EditView ? ctx.currentView : null;
    // 文档有未保存修改时先保存一次：确认框承诺「未保存的修改会先留存在历史里」，而写前备份只留磁盘上的
    // 旧版本——不先保存，这批修改会随整篇替换一起丢掉。保存失败时保存路径已给出提示，这里如实回报。
    if (view !== null && ctx.dirtyPaths.get(path) === true) {
      await view.save();
      if (ctx.dirtyPaths.get(path) === true) {
        back();
        return false;
      }
    }
    // applyFormatted 在内容完全相同时返回 false：那本身就是「已是该版本」的状态
    const applied = view !== null && (view.applyFormatted(text) || view.getContent() === text);
    if (!applied) {
      back();
      return false;
    }
    await view.save();
    const saved = ctx.dirtyPaths.get(path) !== true; // 保存失败时保存路径已给出提示，这里只如实回报结果
    back();
    return saved;
  }

  function openSnapshotHistoryPanel(): void {
    const tab = ctx.activeTab();
    if (!tab || !snapshotHistoryAvailable(tab)) return;
    const path = tab.path;
    openSnapshotHistory({
      path,
      list: () => backupListForFile(path),
      read: backupPath => backupReadSnapshot(path, backupPath),
      isDirty: () => ctx.dirtyPaths.get(path) === true,
      memoryText: () => memoryTextOf(path),
      compareFiles: (snapshotPath, currentPath) => openCompare(snapshotPath, currentPath),
      // 未保存内容与快照文件并排：A 侧是冻结的内存文本，B 侧是磁盘上的快照（复用冻结对比的伪标签通道）
      compareMemory: (memoryText, snapshotPath, label) => {
        const pseudo = CONFLICT_COMPARE_PREFIX + encodeURIComponent(snapshotPath);
        ctx.conflictCompareText.set(pseudo, memoryText);
        ctx.compareLabels.set(pseudo, { a: $t('snap.currentEdit'), b: label });
        ctx.store.open({ path: pseudo, route: 'text', language: null, scroll: 0 });
        ctx.render();
      },
      canRestore: () => snapshotHistoryAvailable(ctx.activeTab()) && ctx.settings.readOnlyMode !== true && !ctx.tabLock.has(path),
      restore: text => restoreSnapshotText(path, text),
      backupDisabled: () => ctx.settings.backupEnabled === false || (ctx.settings.backupKeep ?? 3) <= 0,
      openBackupSettings: () => ctx.openSettings({ group: 'files', focus: 'backupDir' }),
    });
  }

  async function checkExternal(path: string): Promise<void> {
    const tab = ctx.activeTab();
    const session = ctx.documents.get(path);
    if (!tab || tab.path !== path || !ctx.documents.snapshot(path).loadedDiskBaseline
      || !isRealFilePath(path) || ctx.viewStatus?.follow) return;
    const { isCurrent } = captureReloadTarget(tab);
    const priorStatus = ctx.documents.externalState(path).status;
    const result = await externalChanges.check(path, { isCurrent });
    if (result === 'busy' || ctx.activeTab()?.path !== path || ctx.documents.get(path) !== session) return;
    if (result === 'reloaded') {
      flash($t('msg.reloaded'));
    } else if (result === 'unchanged' && deletedPaths.delete(path)) {
      ctx.renderStatus();
      ctx.renderTabs();
    } else if (result === 'conflict' && priorStatus !== 'conflict') {
      deletedPaths.delete(path);
      ctx.renderStatus();
      ctx.renderTabs();
      showConflictBar(path);
    } else if (result === 'deleted' && !deletedPaths.has(path)) {
      deletedPaths.add(path);
      ctx.renderStatus();
      ctx.renderTabs();
      flash($t('msg.fileDeleted'));
    } else if (result === 'readError' && priorStatus !== 'readError') {
      flash($t('msg.reloadFailed'));
    }
  }

  reg.add({
    id: 'file.reload', label: 'act.reload', shortcut: 'F5', group: 'file',
    enabled: () => {
      const t = ctx.activeTab();
      return !!t && isRealFilePath(t.path);
    },
    run: () => reloadActiveTab(ctx.activeTab(), true),
  });
  async function reloadActiveTab(tab: TabState | null | undefined, confirmDirty: boolean): Promise<void> {
    return ctx.fileOps.reloadActiveTab(tab, confirmDirty);
  }
  window.addEventListener('focus', () => {
    const path = ctx.activeTab()?.path;
    if (path) void checkExternal(path);
  });
  // 已确认删除的标签不循环探测，重新激活、窗口 focus 或 F5 可以重新检查。
  setInterval(() => {
    const path = ctx.activeTab()?.path;
    if (path && !deletedPaths.has(path)) void checkExternal(path);
  }, 2000);
  // ---- 字号缩放（10–18，Ctrl+滚轮 / Ctrl+=/-/0，两态一致，持久化） ----
  // 字号控件组（步进式）：工具栏数字输入 + ± 步进，与 Ctrl+滚轮/菜单三入口同源
  let fsInputEl: HTMLInputElement | null = null;
  function syncFsWidget(): void {
    if (fsInputEl && fsInputEl.value !== String(ctx.settings.fontSize ?? 12)) fsInputEl.value = String(ctx.settings.fontSize ?? 12);
  }

  /** Markdown 正文字号跟随：统一 PM 面的 --md-fs-pm 由用户字号派生
   *  （12=15px 出厂基准，线性缩放），渲染预览与即时渲染共用（pm/styles.css 只认这一个变量）。 */
  function syncMdFontSize(): void {
    const fs = ctx.settings.fontSize ?? 12;
    document.documentElement.style.setProperty('--md-fs-pm', `${(15 * fs) / 12}px`);
  }

  /** 字号的唯一写入口（与设置项同一入口）：先持久化偏好，再派发到活动描述的当前实例。
   *  阅读面与幻灯片按自己的基准字号映射（默认偏好 12 保持 16px 出厂观感），其余面直接用偏好值；
   *  视图是否有字号能力由活动描述的 zoom 提供者判定，派发只认结构 setFontSize。 */
  function applyFontSize(n: number): void {
    const v = clampFontSize(n);
    syncFsWidget();
    if (v === ctx.settings.fontSize) return;
    ctx.settings = { ...ctx.settings, fontSize: v };
    void ctx.settingsSave(ctx.settings);
    syncFsWidget();
    applyViewFontSize(activeInstance(), v);
    syncMdFontSize();
    ctx.updateMarkers(); // 列标尺 / 列标线随字符宽联动
  }
  /** 活动视图挂载 / 切换后按已保存偏好补齐字号：出厂 12 不派发（不改默认外观），其余按基准映射补齐。 */
  function syncViewFontSize(): void {
    const pref = ctx.settings.fontSize ?? 12;
    if (pref !== 12) applyViewFontSize(activeInstance(), pref);
  }

  // 字体族：捆绑 JetBrains Mono（出厂）/ 本地导入（FontFace 会话注册，启动按路径重注册）
  const LOCAL_FONT_FAMILY = 'ZiEdit Local';
  async function registerLocalFont(path: string): Promise<boolean> {
    try {
      const b64 = await fontRead(path);
      const bin = Uint8Array.from(atob(b64), c => c.charCodeAt(0));
      const face = new FontFace(LOCAL_FONT_FAMILY, bin.buffer as ArrayBuffer);
      await face.load();
      document.fonts.add(face);
      return true;
    } catch (err) {
      flash($tf('font.loadFail', errorText(err)));
      return false;
    }
  }

  function applyEditorFontOverride(): void {
    const head = ctx.settings.editorFont === 'local' ? `'${LOCAL_FONT_FAMILY}',` : '';
    document.documentElement.style.setProperty(
      '--mono',
      `${head}'JetBrains Mono','Cascadia Code','SF Mono',ui-monospace,Menlo,Consolas,monospace`
    );
  }

  /** 当前行高亮色（编辑态 CM 活动行底色 --line-hl 令牌覆盖；空值回退主题默认）。 */
  function applyLineHlOverride(): void {
    if (ctx.settings.lineHl) document.documentElement.style.setProperty('--line-hl', ctx.settings.lineHl);
    else document.documentElement.style.removeProperty('--line-hl');
  }

  async function importLocalFont(): Promise<void> {
    const p = (await openDialog({
      multiple: false,
      filters: [{ name: 'Font', extensions: ['ttf', 'otf', 'woff', 'woff2'] }],
    })) as string | null;
    if (!p) return;
    if (await registerLocalFont(p)) {
      ctx.settings = { ...ctx.settings, editorFont: 'local', localFontPath: p };
      void ctx.settingsSave(ctx.settings);
      applyEditorFontOverride();
      ctx.updateMarkers(); // 字体族变了：列标尺 / 列标线随字符宽重建
      flash($t('font.imported'));
    }
  }
  /** 字号动作的可用性读活动描述的 zoom 提供者：支持字号的面才点亮（图片 / PDF 等无字号能力即禁用）。 */
  const zoomReady = (): boolean => active()?.providers.zoom !== undefined;
  reg.add({ id: 'view.zoomIn', label: 'act.zoomIn', short: 'tb.zoomIn', shortcut: 'Ctrl+=', group: 'view', enabled: zoomReady, run: () => applyFontSize((ctx.settings.fontSize ?? 12) + 1) });
  reg.add({ id: 'view.zoomOut', label: 'act.zoomOut', short: 'tb.zoomOut', shortcut: 'Ctrl+-', group: 'view', enabled: zoomReady, run: () => applyFontSize((ctx.settings.fontSize ?? 12) - 1) });
  reg.add({ id: 'view.zoomReset', label: 'act.zoomReset', short: 'tb.zoomReset', shortcut: 'Ctrl+0', group: 'view', enabled: zoomReady, run: () => applyFontSize(12) });
  reg.add({ id: 'view.font', label: 'act.font', group: 'view', icon: 'font', tint: 'slate', enabled: zoomReady, run: () => ctx.openFontPopover() });
  // 比较视图差异步进（键位与视图内 ◀/▶ 提示同源 NAV_SHORTCUTS）。
  // 与文本视图点击历史（view.ts 内 Alt+←/→ 局部绑定）互斥：两视图不共存，且文本视图
  // 命中时已 preventDefault（ActionRegistry 对已消费事件短路）。
  reg.add({ id: 'view.prevDiff', label: 'cmp.navPrev', shortcut: NAV_SHORTCUTS.prev, group: 'view', enabled: hasDiffs, run: () => ctx.cmpView?.stepDiff(-1) });
  reg.add({ id: 'view.nextDiff', label: 'cmp.navNext', shortcut: NAV_SHORTCUTS.next, group: 'view', enabled: hasDiffs, run: () => ctx.cmpView?.stepDiff(1) });
  reg.add({
    id: 'file.exit', label: 'act.exit', shortcut: 'Alt+F4', group: 'file',
    run: () => void (async () => {
      if (!('__TAURI_INTERNALS__' in window)) return;
      const { getCurrentWindow } = await import('@tauri-apps/api/window');
      await getCurrentWindow().close();
    })(),
  });
  // 编辑组（工具栏不再灰着没反应：查看模式下点击自动进入编辑并执行 增补）
  // 撤销/重做走当前编辑内核的历史：源码编辑面是 CM6 history，即时渲染是 ProseMirror 内核的历史；
  // 剪切/粘贴就地操作 CM6 选区；全选仍由编辑器键位承载。渲染预览没有可改的历史，维持不可用。
  const hasHistory = (redo = false): boolean => {
    const t = ctx.activeTab();
    if (!t) return false;
    if (ctx.modeOf(t) === 'md') return false;
    // 即时渲染：历史深度读渲染面自己（ProseMirror 的撤销栈）
    const markdown = ctx.currentMarkdown;
    if (markdown && markdown.path === t.path && typeof markdown.canUndo === 'function') return redo ? markdown.canRedo() : markdown.canUndo();
    // 撤销/重做只认活动实例上的编辑内核（结构入口），不认具体视图类。
    const state = activeInstance<{ view?: { state: Parameters<typeof ctx.undoDepth>[0] } }>()?.view?.state;
    const depth = state ? (redo ? ctx.redoDepth(state) : ctx.undoDepth(state)) : -1;
    return depth > 0;
  };
  const stepHistory = (redo: boolean): void => {
    const markdown = ctx.currentMarkdown;
    if (markdown && markdown.path === ctx.activeTab()?.path && typeof markdown.undo === 'function') { if (redo) markdown.redo(); else markdown.undo(); return; }
    if (redo) ctx.withEdit((v) => v.cmRedo());
    else ctx.withEdit((v) => v.cmUndo());
  };
  reg.add({ id: 'edit.undo', label: 'act.undo', shortcut: 'Ctrl+Z', group: 'edit', icon: 'undo', tint: 'teal', enabled: () => hasHistory(), run: () => stepHistory(false) });
  reg.add({ id: 'edit.redo', label: 'act.redo', shortcut: 'Ctrl+Y', group: 'edit', icon: 'redo', tint: 'teal', enabled: () => hasHistory(true), run: () => stepHistory(true) });
  reg.add({ id: 'edit.redoShift', label: 'act.redo', shortcut: 'Ctrl+Shift+Z', group: 'edit', enabled: () => hasHistory(true), run: () => stepHistory(true) });
  reg.add({ id: 'edit.cut', label: 'act.cut', shortcut: 'Ctrl+X', group: 'edit', icon: 'cut', tint: 'slate',     // 统一 PM 面（渲染预览/即时渲染）不接管 Ctrl+X：原生 cut 事件直接交 PM 处理（被这里 preventDefault 会取消原生剪切，剪贴板与文档都不变）
    enabled: () => isTextActive() && ctx.modeOf(ctx.activeTab()!) !== 'md' && ctx.currentMarkdown?.path !== ctx.activeTab()?.path, run: () => ctx.withEdit((v) => v.cmCut()) });
  reg.add({
    id: 'edit.copy', label: 'act.copy', shortcut: 'Ctrl+C', group: 'edit', icon: 'copy', tint: 'blue', enabled: isTextActive,
    run: () => {
      // 查看态矩形选区优先；其次原生选区；否则进编辑复制 CM 选区
      const streamView = activeInstance<{ hasRectSelection?: () => boolean; rectCopyText?: () => Promise<string | null> }>();
      if (typeof streamView?.hasRectSelection === 'function' && streamView.hasRectSelection() && typeof streamView.rectCopyText === 'function') {
        // 返回值可能是同步串（替身 / 旧实现），先统一成 Promise 再取结果，避免对非 Promise 调 .then
        void Promise.resolve(streamView.rectCopyText()).then(rt => {
          if (rt != null) void writeClipboardText(rt);
        });
        return;
      }
      // 统一 PM 面在场上时由阅读面给文本：渲染预览只呈现视口附近的块，跨窗口的选区要取文档模型（页面选区会缺一段）
      const markdown = ctx.currentMarkdown;
      const sel = markdown && markdown.path === ctx.activeTab()?.path ? markdown.copySelectionText() : document.getSelection()?.toString() ?? '';
      if (!isEditActive() && sel) {
        void writeClipboardText(sel);
        return;
      }
      // Markdown 复制委托视图守卫（cmCopy 空选区不写剪贴板、失败闪示），
      // 不得在此直读 state.selection——那会在空选区时把系统剪贴板清成空串）。
      ctx.withEdit((v) => v.cmCopy());
    },
  });
  reg.add({ id: 'edit.paste', label: 'act.paste', shortcut: 'Ctrl+V', group: 'edit', icon: 'paste', tint: 'amber',
    // 统一 PM 面（渲染预览/即时渲染）不接管 Ctrl+V：原生 paste 事件直接交 PM handlePaste 仲裁
    //（实测：被这里 preventDefault 就拿不到 text/html 与位图 files）
    enabled: () => isTextActive() && ctx.modeOf(ctx.activeTab()!) !== 'md' && ctx.currentMarkdown?.path !== ctx.activeTab()?.path, run: () => {
    const tab = ctx.activeTab();
    const view = ctx.currentView;
    const pasteText = () => {
      if (ctx.activeTab() !== tab || ctx.currentView !== view || ctx.settings.readOnlyMode) return;
      ctx.withEdit((v) => v.cmPaste());
    };
    if (!ctx.mdImageIngestContext(tab)) { pasteText(); return; }
    setTimeout(async () => {
      if (ctx.activeTab() !== tab || ctx.currentView !== view || ctx.settings.readOnlyMode) return;
      try {
        const { invoke } = await import('@tauri-apps/api/core');
        const img = await invoke<{ width: number; height: number; rgba_b64: string } | null>('clipboard_read_image');
        if (ctx.activeTab() !== tab || ctx.currentView !== view || ctx.settings.readOnlyMode) return;
        if (img?.width && img.height && img.rgba_b64) {
          const bin = atob(img.rgba_b64);
          const rgba = new Uint8Array(bin.length);
          for (let i = 0; i < bin.length; i++) rgba[i] = bin.charCodeAt(i);
          const png = await ctx.rgbaToPng(rgba, img.width, img.height);
          if (png && ctx.activeTab() === tab && ctx.currentView === view && !ctx.settings.readOnlyMode) {
            void ctx.ingestImageBytes(tab!, async () => [{ bytes: png, mime: 'image/png', name: 'clipboard.png' }]);
            return;
          }
        }
      } catch { /* 图片不可用时回退文本粘贴。 */ }
      pasteText();
    }, 100);
  } });
  reg.add({ id: 'edit.selectAll', label: 'act.selectAll', shortcut: 'Ctrl+A', group: 'edit', enabled: isTextActive, run: () => ctx.withEdit((v) => v.cmSelectAll()) });
  // Markdown 源码的 Ctrl+/ 已让给形态切换（菜单 / 帮助同一约定）：注释切换改由菜单 / 右键 / 命令面板提供。
  reg.add({
    id: 'edit.toggleComment', label: 'act.toggleComment', group: 'edit',
    enabled: () => isEditActive() && hasMethod('cmToggleComment') && ctx.activeTab()?.language === 'Markdown',
    run: () => ctx.withEdit(v => v.cmToggleComment()),
  });
  reg.add({
    id: 'edit.column', label: 'act.column', short: 'tb.column', shortcut: 'Alt+C', group: 'edit', icon: 'column', tint: 'blue',
    checked: () => ctx.editStatus?.columnMode ?? false,
    // 只有源码编辑面承载列模式——按结构入口判定（即时渲染/预览/流式查看无入口即禁用）
    enabled: () => isEditActive() && hasMethod('toggleColumnMode'),
    run: () => ctx.withEdit((v) => v.toggleColumnMode()),
  });
  reg.add({
    id: 'edit.format', label: 'act.format', shortcut: 'Ctrl+Shift+J', group: 'edit', icon: 'format', tint: 'teal',
    enabled: () => {
      const t = ctx.activeTab();
      // 守卫：>10MB 不整读格式化（性能红线）
      return (
        !!t &&
        (t.language === 'JSON' || t.language === 'XML') &&
        !t.path.startsWith('draft://') &&
        (ctx.fileSizes.get(t.path) ?? 0) <= 10 * 1024 * 1024
      );
    },
    run: () => {
      const tab = ctx.activeTab();
      if (!tab || tab.path.startsWith('draft://')) return;
      void (async () => {
        try {
          // 编辑态就地格式化（单次 dispatch = 单步撤销）；查看态格式化为草稿
          const source = activeInstance<{ getContent?: () => string; applyFormatted?: (text: string) => boolean }>();
          if (typeof source?.getContent === 'function' && typeof source.applyFormatted === 'function') {
            const raw = source.getContent();
            const pretty = tab.language === 'JSON' ? await formatJson(raw) : await formatXml(raw);
            if (!source.applyFormatted(pretty)) return;
            flash($t('msg.formatDone'));
            return;
          }
          const raw = await textReadAll(tab.path, await ctx.currentEncoding(tab.path));
          const pretty = tab.language === 'JSON' ? await formatJson(raw) : await formatXml(raw);
          ctx.newDraft(pretty);
        } catch (err) {
          // 格式错误行内提示：serde 错误串自带行列信息，直接透出
          flash($tf('err.formatFail', errorText(err)));
        }
      })();
    },
  });
  // 换行转换另存（单一对话框入口；状态栏快项与标签右键复用同一实现）
  async function nlConvertSave(path: string, id: NlId): Promise<void> {
    try {
      const enc = await ctx.currentEncoding(path);
      const raw = await textReadAll(path, enc);
      const preset = NL_PRESETS.find(p => p.id === id)!;
      await ctx.saveTextAs(convertEol(raw, preset.seq), nlSaveName(path, id), enc, path);
    } catch (err) {
      dlgAlert($tf('err.nlSaveFail', errorText(err)));
    }
  }
  function openNlConvertDialog(path?: string): void {
    const p = path ?? ctx.activeTab()?.path;
    if (!p || p.startsWith('draft://')) return;
    const body = document.createElement('div');
    body.className = 'ov-body';
    const row = document.createElement('label');
    row.className = 'set-row';
    const sel = document.createElement('select');
    for (const preset of NL_PRESETS) {
      const o = document.createElement('option');
      o.value = preset.id;
      o.textContent = $tf('nlDialog.option', preset.id, preset.suffix); // 括号跟随界面语言
      sel.appendChild(o);
    }
    sel.value = 'LF';
    row.append(document.createTextNode($t('nlDialog.target')), sel);
    const btn = document.createElement('button');
    btn.className = 'dlg-btn primary';
    btn.textContent = $t('cmp.saveAsNew');
    let dlgMask: OverlayMask | null = null;
    btn.addEventListener('click', () => {
      dlgMask?.close();
      void nlConvertSave(p, sel.value as NlId);
    });
    body.append(row, btn);
    dlgMask = overlayDialog($t('nlDialog.title'), body, () => void 0);
    document.body.appendChild(dlgMask);
  }
  reg.add({
    id: 'edit.nlSave', label: 'act.nlSave', group: 'edit', icon: 'swap',
    enabled: () => {
      const t = ctx.activeTab();
      return !!t && t.route === 'text' && !t.path.startsWith('draft://');
    },
    run: () => openNlConvertDialog(),
  });
  // 行批处理（编辑菜单"行批处理 ▸"，选区行或全文）
  const LINE_BATCH: Array<{ id: string; label: string; op: LineBatchOp }> = [
    { id: 'edit.lineBatch.sort', label: 'ed.sort', op: 'sort' },
    { id: 'edit.lineBatch.dedupe', label: 'ed.dedupe', op: 'dedupe' },
    { id: 'edit.lineBatch.removeEmpty', label: 'ed.removeEmpty', op: 'removeEmpty' },
    { id: 'edit.lineBatch.trim', label: 'ed.trim', op: 'trim' },
    { id: 'edit.lineBatch.tabsToSpaces', label: 'ed.tabsToSpaces', op: 'tabsToSpaces' },
    { id: 'edit.lineBatch.spacesToTabs', label: 'ed.spacesToTabs', op: 'spacesToTabs' },
  ];
  for (const b of LINE_BATCH) {
    // 行批处理适用范围：Markdown 与结构化格式（JSON/XML/CSV/TSV）
    // 不启用——排序/去重会破坏对象键序与表头；判决收口 lineBatchAllowed（与两处右键菜单同源）
    reg.add({
      id: b.id, label: b.label, group: 'edit',
      enabled: () => isEditActive() && lineBatchAllowed(ctx.activeTab()?.language ?? null),
      run: () => ctx.withEdit((v) => v.lineBatch(b.op)),
    });
  }
  // 查找 / 替换 / 步进：能力读阅读导航适配（结构识别），执行落在适配出的入口上。
  reg.add({
    id: 'find.find', label: 'act.find', shortcut: 'Ctrl+F', group: 'find', icon: 'find', tint: 'teal',
    enabled: isFindActive,
    run: () => activeReader()?.navigation.openFindBar(),
  });
  reg.add({
    id: 'find.replace', label: 'act.replace', shortcut: 'Ctrl+H', group: 'find', icon: 'replace', tint: 'violet',
    enabled: () => {
      const t = ctx.activeTab();
      return !!t && t.route === 'text' && ctx.modeOf(t) !== 'view' && isRealFilePath(t.path) && activeReader()?.supportsReplace === true;
    },
    run: () => {
      // 即时渲染态切源码并带当前查找词展开替换行（与查找栏「▸」同一口径）；其余可替换面走自身入口。
      const t = ctx.activeTab();
      if (t && ctx.currentMarkdown?.path === t.path) ctx.replaceViaSource(t, ctx.currentMarkdown.needle);
      else activeReader()?.openReplace?.();
    },
  });
  // F3/Shift+F3 步进——栏已开步进、未开则打开（编辑态以选词回填）。
  reg.add({
    id: 'find.next', label: 'act.findNext', shortcut: 'F3', group: 'find',
    enabled: isFindActive,
    run: () => activeReader()?.navigation.findStep(1),
  });
  reg.add({
    id: 'find.prev', label: 'act.findPrev', shortcut: 'Shift+F3', group: 'find',
    enabled: isFindActive,
    run: () => activeReader()?.navigation.findStep(-1),
  });

  reg.add({
    id: 'find.goto', label: 'act.goto', shortcut: 'Ctrl+G', group: 'find', icon: 'goto', tint: 'green',
    // 跳行能力读阅读导航适配：自绘跳行条优先，源码面按行号定位。
    enabled: () => isTextActive() && activeReader()?.supportsGoto === true,
    run: () => {
      const reader = activeReader();
      if (!reader) return;
      if (reader.openGotoBar) { reader.openGotoBar(); return; }
      const goToLine = reader.goToLine;
      if (!goToLine) return;
      const instance = activeInstance();
      void dlgPrompt($t('prompt.gotoLine')).then(v => {
        const n = parseInt(v ?? '', 10);
        if (Number.isFinite(n) && n >= 1 && activeInstance() === instance) goToLine.call(reader, n);
      });
    },
  });
  reg.add({
    id: 'find.findInFiles', label: 'act.findInFiles', shortcut: 'Ctrl+Shift+F', group: 'find',
    run: () => {
      const tab = ctx.activeTab();
      const root = tab && isRealFilePath(tab.path) ? dirOf(tab.path) : (ctx.localRoot ?? ctx.homeDirCached);
      void ctx.ensurePanels().then((m) => {
        const panel = m.findInFilesPanel(root, (p, l) => void ctx.openPath(p, l));
        document.body.appendChild(overlayDialog($t('fif.title'), panel, () => panel.dispose()));
      }).catch(err => flash($tf('err.openFail', errorText(err))));
    },
  });
  reg.add({
    // Word OOXML 文本投影 ↔ 富预览互切（富预览为 docx 默认形态）
    id: 'view.richDocx', label: 'act.richDocx', group: 'view', icon: 'text', tint: 'blue',
    checked: () => ctx.activeTab()?.route === 'rich',
    enabled: () => {
      const t = ctx.activeTab();
      return !!t && isRealFilePath(t.path) && ctx.isWordOoxmlPath(t.path);
    },
    run: () => {
      const t = ctx.activeTab();
      if (t && ctx.isWordOoxmlPath(t.path)) ctx.store.setRoute(t.path, 'rich', { lock: true });
    },
  });
  reg.add({
    id: 'view.slides', label: 'act.slides', group: 'view', icon: 'text', tint: 'blue',
    checked: () => ctx.activeTab()?.route === 'slides',
    enabled: () => {
      const t = ctx.activeTab();
      return !!t && isRealFilePath(t.path) && t.language === 'Pptx' && t.route !== 'slides';
    },
    run: () => {
      const t = ctx.activeTab();
      if (t && t.language === 'Pptx') ctx.store.setRoute(t.path, 'slides', { lock: true });
    },
  });
  reg.add({
    id: 'view.pptxText', label: 'act.pptxText', group: 'view', icon: 'text', tint: 'blue',
    checked: () => ctx.activeTab()?.route === 'text' && ctx.activeTab()?.language === 'Pptx',
    enabled: () => {
      const t = ctx.activeTab();
      return !!t && isRealFilePath(t.path) && t.language === 'Pptx' && t.route === 'slides';
    },
    run: () => {
      const t = ctx.activeTab();
      if (t && t.language === 'Pptx' && t.route === 'slides') ctx.store.setRoute(t.path, 'text', { lock: true });
    },
  });
  reg.add({
    id: 'view.text', label: 'act.textView', short: 'tb.text', group: 'view', icon: 'text', tint: 'blue', checked: isTextActive,
    enabled: () => {
      const t = ctx.activeTab();
      return !!t && isRealFilePath(t.path);
    },
    run: () => {
      const t = ctx.activeTab();
      if (t && isRealFilePath(t.path)) ctx.store.setRoute(t.path, 'text', { lock: true });
    },
  });
  /** 「可编辑面」的判定（供 enabled 与非 Markdown 的选中态使用）：读活动描述的编辑提供者；
   *  渲染预览（mode 'md'）由提供者声明只读，不由这里改写。 */
  const editableSurface = (): boolean => editCapable();
  /** 编辑|只读 段语义：分段控件 = 文件当前形态的可编辑性，点哪边切到哪边形态。
   *  Markdown：源码/即时渲染 =「编辑」亮；渲染预览 =「只读」亮——点「编辑」切源码，
   *  点「只读」切渲染预览（超 4MiB 无预览则回退会话级编辑锁）。渲染预览是严格只读的 PM 面
   *，不是用户可编辑面，不得点亮「编辑」。
   *  非 Markdown：可编辑面 =「编辑」；流式查看/表格/图片等 =「只读」，点「只读」=会话级锁（按路径独立）。 */
  const isMdFile = (t: TabState): boolean =>
    t.route === 'text' && t.language === 'Markdown' && !t.path.startsWith('compare://');
  const editLit = (t: TabState): boolean => {
    if (ctx.tabLock.has(t.path) || t.oversizedDraft === true) return false;
    // Markdown：源码与即时渲染是可编辑形态；渲染预览与流式查看（>10 MiB）不是
    return isMdFile(t) ? (ctx.modeOf(t) === 'edit' || ctx.modeOf(t) === 'wysiwyg') : editableSurface();
  };
  /** 全局只读开启时，解除标签锁与进入可编辑即时渲染的入口一并禁用，并说明是全局锁。 */
  const globalReadOnly = (): ActionAvailability =>
    (ctx.settings.readOnlyMode === true ? { enabled: false, reasonKey: 'action.globalReadOnly' } : { enabled: true });
  const applyTabLock = (locked: boolean) => {
    const t = ctx.activeTab();
    if (!t) return;
    if (locked) ctx.tabLock.add(t.path);
    else ctx.tabLock.delete(t.path);
    callMethod('setReadOnly', locked);
    ctx.currentMarkdown?.setReadOnly(locked);
    ctx.sbLayoutKey = '\u0000readonly'; ctx.renderStatus();
    ctx.refreshViewCommands();
  };
  reg.add({ id: 'view.tabEdit', label: 'tb.tabEdit', short: 'tb.tabEdit', group: 'view',
    checked: () => { const t = ctx.activeTab(); return !!t && editLit(t); },
    availability: globalReadOnly,
    enabled: () => {
      const t = ctx.activeTab();
      if (!t) return false;
      // Markdown：渲染预览与即时渲染都能一键回源码（>10 MiB 已在流式查看面，置灰并说明体量）；其余视图只在有可编辑面时可用
      return isMdFile(t) ? (t.path.startsWith('draft://') || (ctx.fileSizes.get(t.path) ?? 0) <= ctx.EDIT_LIMIT) : editableSurface();
    },
    run: () => {
      const t = ctx.activeTab();
      if (!t) return;
      // Markdown：点「编辑」= 解除本标签锁并回到源码视图（从渲染预览或即时渲染都一样）
      if (isMdFile(t)) { applyTabLock(false); if (ctx.modeOf(t) !== 'edit') ctx.setMode(t, 'edit'); return; }
      applyTabLock(false);
    } });
  reg.add({ id: 'view.tabLock', label: 'tb.readOnly', short: 'tb.readOnly', group: 'view',
    availability: globalReadOnly,
    checked: () => { const t = ctx.activeTab(); return !!t && !editLit(t); }, enabled: () => !!ctx.activeTab(), run: () => {
      const t = ctx.activeTab();
      if (!t) return;
      // Markdown 有预览资格时「只读」= 切渲染预览（与「编辑」=切源码对称：形态即状态）
      if (isMdFile(t) && ctx.wysiwygEligible(t)) {
        if (ctx.modeOf(t) !== 'md') ctx.setMode(t, 'md');
        return;
      }
      applyTabLock(true); // 非 Markdown / 超限无预览：(4 MiB, 10 MiB] 留在源码并上标签锁；>10 MiB 保持流式只读
    } });
  reg.add({
    id: 'view.readOnly', label: 'set.readOnlyMode', short: 'tb.readOnly', group: 'view',
    checked: () => ctx.settings.readOnlyMode === true,
    enabled: () => !!ctx.activeTab(),
    run: () => {
      const readOnlyMode = !ctx.settings.readOnlyMode;
      const locked = readOnlyMode || ctx.tabLock.has(ctx.activeTab()?.path ?? '');
      ctx.settings = { ...ctx.settings, readOnlyMode };
      callMethod('setReadOnly', locked);
      ctx.currentMarkdown?.setReadOnly(locked);
      void ctx.settingsSave(ctx.settings);
      ctx.sbLayoutKey = '\u0000readonly'; ctx.renderStatus();
      ctx.refreshViewCommands();
    },
  });
  // Markdown 三形态（源码即编辑面 / 渲染预览 / 即时渲染，后两者共用同一 PM 内核；
  // 视图菜单收敛为「Markdown ▸」子菜单，PM 两形态共用 4 MiB 准入闸——与右键/状态栏同一闸）
  // 源码项与另两项同受体量闸（>10 MiB 留在流式查看面，置灰并说明体量）；即时渲染受全局只读约束
  const sourceAvailable = (): boolean => {
    const t = ctx.activeTab();
    return !!t && (t.path.startsWith('draft://') || (ctx.fileSizes.get(t.path) ?? 0) <= ctx.EDIT_LIMIT);
  };
  reg.add({ id: 'view.mdSource', label: 'act.mdSource', short: 'tb.mdSource', group: 'view', icon: 'mdSource', checked: () => isMdActive() && ctx.modeOf(ctx.activeTab()!) === 'edit', enabled: () => isMdActive() && sourceAvailable(), run: () => mdMode('edit') });
  reg.add({ id: 'view.mdPreview', label: 'act.mdPreview', short: 'tb.mdPreview', group: 'view', checked: () => isMdActive() && ctx.modeOf(ctx.activeTab()!) === 'md', enabled: () => isMdActive() && ctx.wysiwygEligible(ctx.activeTab()!), run: () => mdMode('md') });
  reg.add({
    id: 'view.mdWysiwyg', label: 'act.mdWysiwyg', short: 'tb.mdWysiwyg', group: 'view', icon: 'mdWysiwyg',
    availability: globalReadOnly,
    checked: () => isMdActive() && ctx.modeOf(ctx.activeTab()!) === 'wysiwyg',
    enabled: () => isMdActive() && ctx.wysiwygEligible(ctx.activeTab()!),
    run: () => mdMode('wysiwyg'),
  });
  // 源码 ⇄ 即时渲染互切（应用内帮助记载的快捷键，此前只有文字没有动作）：只在 Markdown 上可用，
  // 全局只读开启时不动作；从只读锁定的源码切到即时渲染即解除该标签的锁（否则进去也无法编辑）。
  const mdToggleSource = (tab: TabState): boolean => tab.path.startsWith('draft://') || (ctx.fileSizes.get(tab.path) ?? 0) <= ctx.EDIT_LIMIT;
  reg.add({
    // 动作 id 不用 view.md* 前缀：那个前缀在契约里专指「三种形态」选项（命令面板与模式菜单只有三项）。
    id: 'view.toggleInstant', label: 'act.mdToggle', shortcut: 'Ctrl+/', group: 'view',
    availability: globalReadOnly,
    enabled: () => {
      const tab = ctx.activeTab();
      if (!isMdActive() || !tab) return false;
      return ctx.modeOf(tab) === 'edit' ? !!ctx.wysiwygEligible(tab) : mdToggleSource(tab);
    },
    run: () => {
      const tab = ctx.activeTab();
      if (!tab) return;
      if (ctx.modeOf(tab) === 'wysiwyg') { mdMode('edit'); return; }
      // 源码 → 即时渲染；只读的渲染预览 → 即时渲染（离开只读态，带上最新缓冲与阅读锚点）
      ctx.tabLock.delete(tab.path);
      mdMode('wysiwyg');
    },
  });
  reg.add({
    id: 'view.toggleTree', label: 'act.toggleTree', shortcut: 'Ctrl+Shift+B', group: 'view',
    checked: () => ctx.sidebarVisible,
    run: () => {
      ctx.sidebarVisible = !ctx.sidebarVisible;
      ctx.sidebarEl.style.display = ctx.sidebarVisible ? '' : 'none';
      (document.getElementById('sbResize') as HTMLElement).style.display = ctx.sidebarVisible ? '' : 'none';
    },
  });
  reg.add({
    id: 'view.lineNumbers', label: 'act.lineNumbers', group: 'view', icon: 'goto',
    checked: () => ctx.settings.showLineNumbers !== false,
    enabled: () => isTextActive() && hasMethod('setLineNumbersVisible'),
    run: () => {
      ctx.settings = { ...ctx.settings, showLineNumbers: ctx.settings.showLineNumbers === false };
      void ctx.settingsSave(ctx.settings);
      callMethod('setLineNumbersVisible', ctx.settings.showLineNumbers !== false);
      ctx.updateMarkers();
    },
  });
  reg.add({
    id: 'view.invisible', label: 'act.invisible', group: 'view', icon: 'invisible',
    checked: () => ctx.settings.showInvisible === true,
    enabled: () => isTextActive() && hasMethod('setInvisibleVisible'),
    run: () => {
      ctx.settings = { ...ctx.settings, showInvisible: ctx.settings.showInvisible !== true };
      void ctx.settingsSave(ctx.settings);
      callMethod('setInvisibleVisible', ctx.settings.showInvisible === true);
    },
  });
  // 自动换行：编辑态软换行，按标签记忆（随会话持久化）；查看态维持横向滚动模型
  // 位于工具栏左组（格式化之后），随 tinted 序列
  reg.add({
    id: 'view.wrap', label: 'act.wrap', shortcut: 'Alt+Z', group: 'view', icon: 'wrap', tint: 'teal',
    checked: () => {
      const t = ctx.activeTab();
      return !!t && ctx.wrapMap.get(t.path) === true;
    },
    // 软换行只在源码编辑面可切（即时渲染恒换行、预览/流式查看无此能力）——按结构入口判定
    enabled: () => isEditActive() && hasMethod('setWrap'),
    run: () => ctx.withEdit((v) => {
      const t = ctx.activeTab();
      if (!t) return;
      const next = !v.wrap;
      ctx.wrapMap.set(t.path, next);
      ctx.store.setWrap(t.path, next);
      v.setWrap(next);
      // 动作本身不会触发 render()，切换后立即同步工具栏的 checked 状态。
      ctx.refreshViewCommands();
    }),
  });
  // ---- 工具栏上下文动作（右段随视图，复用 ActionRegistry 单一来源） ----
  // 可用性读活动描述的中段清单（清单即该视图支持的动作集），执行读活动实例的结构入口；
  // mountView 异步完成前 currentView 未就位，因此不再按 route/instanceof 预判。
  /** CSV 表格形态（仅 checked 用；可用性读中段清单）。 */
  const isCsvMode = () => {
    const t = ctx.activeTab();
    return !!t && ctx.modeOf(t) === 'csv';
  };
  const readyOrNotice = (ok: boolean): boolean => {
    if (ok) return true;
    flash($t('action.notReady'));
    return false;
  };
  // Markdown 格式组：只有活动描述的中段列出了格式动作、且活动视图声明可编辑时才可用
  // （渲染预览保留槽位但说明只读，非 Markdown 面为不支持）。
  const canFormatMarkdown = () => isMdActive() && editEnabled() && contextAvailability('tbmd.headings').enabled
    && !ctx.settings.readOnlyMode;
  const formatMarkdown = (cmd: MdFormatCmd): void => {
    // 渲染面的格式入口与右键「段落 / 格式」同一落点（runFormatCommand）：链接与表格在那里带对话框；
    // 纯格式命令（runFormat）对这两项不处理，按钮会毫无反应。源码面没有这个方法，照旧走壳层源码格式化。
    if (callMethod('runFormatCommand', cmd) !== undefined) return;
    const source = activeInstance<EditViewT>();
    if (source && typeof source.getContent === 'function') ctx.runSourceMdFormat(source, cmd);
  };
  // Markdown IR 格式钮（所见即所得式；与源码态右键/IR 右键同一 runMdFormat 实现）。
  // 图标统一：与工具栏其余按钮同口径**纯图标**（悬停 title 已含完整名称）——
  // 不能给 B/I/S 带字母 short（图标+字母双写）、给代码/链接/表格带中文 short（块面更大更重），
  // 否则同组两种尺寸混排很不协调。
  // shortcut 只用于悬停 / 菜单 / 命令面板的提示：这些键在编辑器内由编辑器自己的键位先处理（已消费的
  // 按键不再派发），这里登记的必须与编辑器实际绑定的键一致（源码面与即时渲染面同一组）。
  const wyBtn = (id: string, labelKey: string, type: 'bold' | 'italic' | 'strike' | 'inlineCode' | 'codeBlock' | 'link' | 'table', tint: 'blue' | 'violet' | 'teal' | 'amber' | 'green', shortcut?: string): void => {
    reg.add({
      id, label: labelKey, shortcut, icon: type, group: 'edit', tint, enabled: canFormatMarkdown,
      run: () => formatMarkdown(type),
    });
  };
  wyBtn('tbmd.bold', 'md.bold', 'bold', 'blue', 'Ctrl+B');
  wyBtn('tbmd.italic', 'md.italic', 'italic', 'violet', 'Ctrl+I');
  wyBtn('tbmd.strike', 'md.strike', 'strike', 'teal');
  wyBtn('tbmd.inlineCode', 'md.inlineCode', 'inlineCode', 'amber', 'Ctrl+Shift+K');
  wyBtn('tbmd.codeBlock', 'md.codeBlock', 'codeBlock', 'amber');
  wyBtn('tbmd.link', 'md.link', 'link', 'blue', 'Ctrl+K');
  wyBtn('tbmd.table', 'md.table', 'table', 'green');
  reg.add({
    id: 'tbmd.headings', label: 'md.headingBtn', icon: 'heading', group: 'edit', tint: 'slate',
    enabled: canFormatMarkdown,
    // 标题 1–6 与普通段落（段落即「清除标题级别」）
    popup: anchor => {
      ctx.popupAbove(anchor, (['h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'paragraph'] as const).map(tag => [
        $t(`md.${tag}`),
        () => {
          formatMarkdown(tag);
        },
      ] as [string, () => void]));
    },
    run: () => void 0,
  });
  // Markdown 三形态直达（工具栏中段的三态分段）：与视图菜单、状态栏模式格同一组闸——
  // 渲染形态受 4 MiB 渲染上限约束，即时渲染另受全局只读约束，源码受 10 MiB 编辑上限约束。
  // 不可用项只置灰并保留悬停原因（工具栏不使用原生 disabled 属性）。
  const mdSeg = (
    id: string, labelKey: string, shortKey: string, m: ViewMode,
    tint: 'slate' | 'violet' | 'teal' | 'amber' | 'green',
    extraEnabled: (t: TabState) => boolean,
    availability?: () => ActionAvailability,
  ): void => {
    reg.add({
      id, label: labelKey, short: shortKey, group: 'view', tint, availability,
      enabled: () => {
        const t = ctx.activeTab();
        return isMdActive() && !!t && extraEnabled(t);
      },
      checked: () => {
        const t = ctx.activeTab();
        return !!t && ctx.modeOf(t) === m;
      },
      run: () => mdMode(m),
    });
  };
  mdSeg('tbmd.preview', 'act.mdPreview', 'tb.mdPreview', 'md', 'amber', ctx.wysiwygEligible);
  mdSeg('tbmd.ir', 'act.mdWysiwyg', 'tb.mdWysiwyg', 'wysiwyg', 'green', ctx.wysiwygEligible, globalReadOnly);
  mdSeg('tbmd.source', 'act.mdSource', 'tb.mdSource', 'edit', 'slate',
    t => (ctx.fileSizes.get(t.path) ?? 0) <= ctx.EDIT_LIMIT); // >10MB 已在流式查看面看源码，置灰防误导
  // 沉浸写作：专注模式淡化非当前段落，打字机模式让光标行保持在视口垂直居中附近。
  // 两者只对 Markdown 渲染面有意义，偏好随设置持久化；入口在「视图 → Markdown」与命令面板，不占工具栏。
  const renderedSurface = (apply: 'setFocusMode' | 'setTypewriterMode'): MarkdownSurfaceT | null => {
    const tab = ctx.activeTab();
    const surface = ctx.currentMarkdown;
    return tab && surface && surface.path === tab.path && typeof surface[apply] === 'function' ? surface : null;
  };
  const writingMode = (
    id: 'view.mdFocusMode' | 'view.mdTypewriterMode', label: string,
    key: 'mdFocusMode' | 'mdTypewriterMode', apply: 'setFocusMode' | 'setTypewriterMode',
    onlyInstant: boolean,
  ): void => {
    reg.add({
      id, label, group: 'view',
      checked: () => ctx.settings[key] === true,
      enabled: () => isMdActive() && renderedSurface(apply) !== null && (!onlyInstant || ctx.modeOf(ctx.activeTab()!) === 'wysiwyg'),
      run: () => {
        const enabled = ctx.settings[key] !== true;
        ctx.settings = { ...ctx.settings, [key]: enabled };
        void ctx.settingsSave(ctx.settings);
        renderedSurface(apply)?.[apply](enabled);
        ctx.refreshViewCommands();
      },
    });
  };
  writingMode('view.mdFocusMode', 'act.mdFocusMode', 'mdFocusMode', 'setFocusMode', false);
  writingMode('view.mdTypewriterMode', 'act.mdTypewriterMode', 'mdTypewriterMode', 'setTypewriterMode', true);
  // CSV 上下文：源码/表格 seg + 分隔符 ▾（可用性读活动描述的中段清单；源码态走源码描述）
  reg.add({
    id: 'tbcsv.source', label: 'act.textView', short: 'tb.csvSource', group: 'view', icon: 'text', tint: 'blue',
    // 源码/表格切换是网格专属导航，保留按文档语言判定（两点间互切不受当前形态描述影响）。
    enabled: () => { const lang = ctx.activeTab()?.language; return lang === 'CSV' || lang === 'TSV'; },
    // 源码形态 = 'edit'（≤10MB 编辑面）或 'view'（>10MB 流式查看面），非 'csv' 即源码
    checked: () => !!ctx.activeTab() && ctx.modeOf(ctx.activeTab()!) !== 'csv',
    run: () => {
      const t = ctx.activeTab();
      if (!t) return;
      ctx.setMode(t, t.path.startsWith('draft://') || (ctx.fileSizes.get(t.path) ?? 0) <= ctx.EDIT_LIMIT ? 'edit' : 'view');
    },
  });
  reg.add({
    id: 'tbcsv.table', label: 'act.csvTable', short: 'tb.csvTable', group: 'view', icon: 'grid', tint: 'teal',
    enabled: () => { const lang = ctx.activeTab()?.language; return lang === 'CSV' || lang === 'TSV'; },
    checked: isCsvMode,
    run: () => ctx.toggleMode('csv'),
  });
  reg.add({
    id: 'tbxlsx.formula', label: 'csv.formulaToggle', short: 'csv.formulaToggle', group: 'view', tint: 'teal',
    // 工作簿语言由活动描述的中段清单（xlsxContext）区分；执行走原地重挂。
    enabled: () => contextAvailability('tbxlsx.formula').enabled,
    checked: () => !!ctx.workbookState?.(ctx.activeTab()?.path ?? '')?.formulas,
    run: () => {
      const tab = ctx.activeTab();
      if (!tab) return;
      const state = ctx.workbookState?.(tab.path);
      if (!state) return;
      state.formulas = !state.formulas;
      // 走「先拆后挂」：此前直接 mountView，旧表格不销毁，每切换一次就多叠一张表
      ctx.remountView(tab, 'csv');
      // 重挂不经过切标签路径，没人刷新工具栏：不刷新则按下态停在旧值，看不出当前口径
      ctx.refreshViewCommands();
    },
  });
  reg.add({
    id: 'tbcsv.delim', label: 'act.csvDelim', short: 'tb.csvDelim', group: 'view', tint: 'teal',
    enabled: () => contextAvailability('tbcsv.delim').enabled,
    popup: anchor => {
      const opts = [
        [',', $t('csv.delimComma')],
        [';', $t('csv.delimSemicolon')],
        ['\t', $t('csv.delimTab')],
        ['|', $t('csv.delimPipe')],
      ] as const;
      const table = activeInstance<{ delimiter?: string; dirty?: boolean; setDelim?: (d: string) => void }>();
      const cur = table?.delimiter ?? ',';
      ctx.popupAbove(anchor, opts.map(([d, name]) => [
        `${cur === d ? '✓ ' : '　'}${name}`,
        () => {
          const tab = ctx.activeTab();
          const instance = activeInstance<{ dirty?: boolean; setDelim?: (d: string) => void }>();
          if (tab && instance && typeof instance.setDelim === 'function') {
            // 有未保存的单元格修改时不切换：整表重析会另起编辑会话，现有修改与撤销栈都会丢
            if (instance.dirty) { flash($t('csv.delimDirty')); return; }
            ctx.csvDelimiters.set(tab.path, d);
            instance.setDelim(d);
          }
        },
      ] as [string, () => void]));
    },
    run: () => void 0,
  });
  // 图片 / PDF：可用性读活动描述的中段清单，执行落在活动实例的结构入口上。
  type VisualSurface = {
    ready?: boolean; displayMode?: string;
    fitToWindow?: () => void; zoom100?: () => void; zoomBy?: (factor: number) => void;
    rotate?: (direction: 1 | -1) => void; copyImage?: () => void;
  };
  const visual = (): VisualSurface | null => activeInstance<VisualSurface>();
  const visualReady = (name: 'fitToWindow' | 'zoom100' | 'zoomBy' | 'rotate' | 'copyImage'): VisualSurface | null => {
    const view = visual();
    if (!view || typeof view[name] !== 'function') return null;
    return readyOrNotice(view.ready !== false) ? view : null;
  };
  reg.add({
    id: 'tbimg.fit', label: 'act.imgFit', short: 'tb.imgFit', group: 'view', tint: 'blue',
    enabled: () => contextAvailability('tbimg.fit').enabled,
    checked: () => visual()?.displayMode === 'fit',
    run: () => { visualReady('fitToWindow')?.fitToWindow?.(); },
  });
  reg.add({
    id: 'tbimg.100', label: 'act.img100', short: 'tb.img100', group: 'view', tint: 'violet',
    enabled: () => contextAvailability('tbimg.100').enabled,
    checked: () => visual()?.displayMode === '100',
    run: () => { visualReady('zoom100')?.zoom100?.(); },
  });
  reg.add({ id: 'tbimg.zoomIn', label: 'act.imgZoomIn', short: 'tb.imgZoomIn', group: 'view', tint: 'teal',
    enabled: () => contextAvailability('tbimg.zoomIn').enabled, run: () => { visualReady('zoomBy')?.zoomBy?.(1.25); } });
  reg.add({ id: 'tbimg.zoomOut', label: 'act.imgZoomOut', short: 'tb.imgZoomOut', group: 'view', tint: 'teal',
    enabled: () => contextAvailability('tbimg.zoomOut').enabled, run: () => { visualReady('zoomBy')?.zoomBy?.(0.8); } });
  reg.add({ id: 'tbimg.rotL', label: 'act.rotL', group: 'view', icon: 'rotLeft', tint: 'teal', enabled: () => contextAvailability('tbimg.rotL').enabled,
    run: () => { visualReady('rotate')?.rotate?.(-1); } });
  reg.add({ id: 'tbimg.rotR', label: 'act.rotR', group: 'view', icon: 'rotRight', tint: 'teal', enabled: () => contextAvailability('tbimg.rotR').enabled,
    run: () => { visualReady('rotate')?.rotate?.(1); } });
  reg.add({ id: 'tbimg.copy', label: 'act.copyImage', group: 'view', icon: 'copy', tint: 'teal', enabled: () => contextAvailability('tbimg.copy').enabled,
    run: () => { visualReady('copyImage')?.copyImage?.(); } });
  // PDF / Word / 演示文稿的缩放簇与图片视图同一组读法（适宽 / 100% / － / ＋）：阅读缩放是视图自己的相对缩放，
  // 提示用「放大 / 缩小」，不说成字号。每一枚都带图标或短签，工具栏中段不出现空白按钮。
  reg.add({ id: 'tbpdf.fit', label: 'act.pdfFit', short: 'tb.zoomFit', group: 'view', tint: 'blue', enabled: () => contextAvailability('tbpdf.fit').enabled, run: () => { visualReady('fitToWindow')?.fitToWindow?.(); } });
  reg.add({ id: 'tbpdf.100', label: 'act.pdf100', short: 'tb.zoom100', group: 'view', tint: 'violet', enabled: () => contextAvailability('tbpdf.100').enabled, run: () => { visualReady('zoom100')?.zoom100?.(); } });
  reg.add({ id: 'tbpdf.zoomIn', label: 'act.imgZoomIn', short: 'tb.zoomIn', group: 'view', tint: 'teal', enabled: () => contextAvailability('tbpdf.zoomIn').enabled, run: () => { visualReady('zoomBy')?.zoomBy?.(1.25); } });
  reg.add({ id: 'tbpdf.zoomOut', label: 'act.imgZoomOut', short: 'tb.zoomOut', group: 'view', tint: 'teal', enabled: () => contextAvailability('tbpdf.zoomOut').enabled, run: () => { visualReady('zoomBy')?.zoomBy?.(0.8); } });
  reg.add({ id: 'tbpdf.rotL', label: 'act.rotL', group: 'view', icon: 'rotLeft', tint: 'blue', enabled: () => contextAvailability('tbpdf.rotL').enabled, run: () => { visualReady('rotate')?.rotate?.(-1); } });
  reg.add({ id: 'tbpdf.rotR', label: 'act.rotR', group: 'view', icon: 'rotRight', tint: 'blue', enabled: () => contextAvailability('tbpdf.rotR').enabled, run: () => { visualReady('rotate')?.rotate?.(1); } });
  // Word 富预览：可用性读活动描述的中段清单（挂载完成、接管壳层之后才可用），执行落在活动实例上。
  type DocxSurface = { ready?: boolean; fitToWindow(): void; zoom100(): void; zoomBy(factor: number): void; setPaper(paper: 'theme' | 'white'): void; toggleRevisions(): void };
  const docx = (): DocxSurface | null => activeInstance<DocxSurface>();
  const isDocx = () => contextAvailability('tbdocx.fit').enabled;
  const docxReady = (): DocxSurface | null => { const view = docx(); return view && readyOrNotice(view.ready !== false) ? view : null; };
  reg.add({ id: 'tbdocx.fit', label: 'act.fitWidth', short: 'tb.zoomFit', group: 'view', tint: 'blue', enabled: isDocx, run: () => { docxReady()?.fitToWindow(); } });
  reg.add({ id: 'tbdocx.100', label: 'act.zoom100', short: 'tb.zoom100', group: 'view', tint: 'violet', enabled: isDocx, run: () => { docxReady()?.zoom100(); } });
  reg.add({ id: 'tbdocx.zoomIn', label: 'act.imgZoomIn', short: 'tb.zoomIn', group: 'view', tint: 'teal', enabled: isDocx, run: () => { docxReady()?.zoomBy(1.25); } });
  reg.add({ id: 'tbdocx.zoomOut', label: 'act.imgZoomOut', short: 'tb.zoomOut', group: 'view', tint: 'teal', enabled: isDocx, run: () => { docxReady()?.zoomBy(0.8); } });
  reg.add({
    id: 'tbdocx.paper', label: 'act.paper', group: 'view', icon: 'paper', tint: 'violet', enabled: isDocx,
    // 双态开关：选中态读当前纸张设置，点击取反；切换后刷新工具栏让按下态跟上
    checked: () => ctx.settings.docxPaper === 'white',
    run: () => {
      const view = docx();
      if (!view) return;
      const paper = ctx.settings.docxPaper === 'white' ? 'theme' : 'white';
      ctx.settings = { ...ctx.settings, docxPaper: paper };
      void ctx.settingsSave(ctx.settings);
      view.setPaper(paper);
      ctx.refreshViewCommands();
    },
  });
  reg.add({ id: 'tbdocx.revisions', label: 'act.revisions', group: 'view', icon: 'revisions', tint: 'violet', enabled: isDocx,
    checked: () => active()?.providers.toggles?.revisions?.() === true,
    run: () => { docx()?.toggleRevisions(); ctx.refreshViewCommands(); } });
  // 幻灯片：翻页与相对缩放读活动描述的中段清单；字号偏好走 zoom 提供者（setFontSize 由基准映射派发）。
  type DeckSurface = { ready?: boolean; zoom: number; stepPage(delta: 1 | -1): void; setZoom(z: number): void };
  const deck = (): DeckSurface | null => activeInstance<DeckSurface>();
  const deckReady = (): DeckSurface | null => { const view = deck(); return view && typeof view.stepPage === 'function' && readyOrNotice(view.ready !== false) ? view : null; };
  reg.add({ id: 'tbpptx.prev', label: 'pptx.prev', group: 'view', icon: 'arrowLeft', tint: 'blue', enabled: () => contextAvailability('tbpptx.prev').enabled, run: () => { deckReady()?.stepPage(-1); } });
  reg.add({ id: 'tbpptx.next', label: 'pptx.next', group: 'view', icon: 'arrowRight', tint: 'blue', enabled: () => contextAvailability('tbpptx.next').enabled, run: () => { deckReady()?.stepPage(1); } });
  reg.add({ id: 'tbpptx.zoomOut', label: 'act.imgZoomOut', short: 'tb.zoomOut', group: 'view', tint: 'teal', enabled: () => contextAvailability('tbpptx.zoomOut').enabled, run: () => { const view = deckReady(); if (view) view.setZoom(view.zoom - 0.1); } });
  reg.add({ id: 'tbpptx.zoomIn', label: 'act.imgZoomIn', short: 'tb.zoomIn', group: 'view', tint: 'teal', enabled: () => contextAvailability('tbpptx.zoomIn').enabled, run: () => { const view = deckReady(); if (view) view.setZoom(view.zoom + 0.1); } });
  // 对比：可用性与执行读同一份活动描述——普通对比与冲突快照共用；冻结快照不能交换两侧。
  type CompareSurface = { setLayout(layout: 'side' | 'unified'): void; setWrap(on: boolean): void; setOnlyDiff(on: boolean): void; savePrefs(): void; swap(): void; expandAll(): void; collapseAll(): void };
  const cmp = (): CompareSurface | null => activeInstance<CompareSurface>();
  const isCmp = () => active()?.providers.compare !== undefined;
  // 双态开关读活动描述的当前值：点一下是取反，不是写死 true（写死则第二次点击关不掉）
  const cmpToggle = (name: 'wrap' | 'onlyDiff'): boolean => active()?.providers.toggles?.[name]?.() === true;
  // 并排 / 统一是分段单选：选中态读当前布局，切换后刷新工具栏让按下态跟上。
  const cmpLayout = (): 'side' | 'unified' | null => active()?.providers.toggles?.layout?.() ?? null;
  reg.add({ id: 'tbcmp.side', label: 'cmp.side', group: 'view', enabled: isCmp, checked: () => cmpLayout() === 'side', run: () => { cmp()?.setLayout('side'); cmp()?.savePrefs(); ctx.refreshViewCommands(); } });
  reg.add({ id: 'tbcmp.unified', label: 'cmp.unified', group: 'view', enabled: isCmp, checked: () => cmpLayout() === 'unified', run: () => { cmp()?.setLayout('unified'); cmp()?.savePrefs(); ctx.refreshViewCommands(); } });
  reg.add({ id: 'tbcmp.wrap', label: 'cmp.wrap', group: 'view', icon: 'wrap', tint: 'teal', enabled: isCmp, checked: () => cmpToggle('wrap'),
    run: () => { const next = !cmpToggle('wrap'); cmp()?.setWrap(next); cmp()?.savePrefs(); ctx.refreshViewCommands(); } });
  reg.add({ id: 'tbcmp.onlyDiff', label: 'cmp.onlyDiff', short: 'tb.onlyDiff', group: 'view', tint: 'teal', enabled: isCmp, checked: () => cmpToggle('onlyDiff'),
    run: () => { cmp()?.setOnlyDiff(!cmpToggle('onlyDiff')); ctx.refreshViewCommands(); } });
  reg.add({ id: 'tbcmp.swap', label: 'cmp.swap', group: 'view', icon: 'swap', tint: 'violet', enabled: isCmp,
    availability: () => (active()?.providers.compare?.frozen === true ? { enabled: false, reasonKey: 'action.frozenSnapshot' } : { enabled: isCmp() }),
    run: () => { cmp()?.swap(); } });
  reg.add({ id: 'tbcmp.expandAll', label: 'cmp.expandAll', group: 'view', icon: 'expandAll', tint: 'blue', enabled: isCmp, run: () => { cmp()?.expandAll(); } });
  reg.add({ id: 'tbcmp.collapseAll', label: 'cmp.collapseAll', group: 'view', icon: 'collapseAll', tint: 'blue', enabled: isCmp, run: () => { cmp()?.collapseAll(); } });
  reg.add({
    id: 'edit.normalize', label: 'act.normalize', group: 'edit', icon: 'replace',
    enabled: () => {
      const t = ctx.activeTab();
      return !!t && t.route === 'text' && isRealFilePath(t.path);
    },
    run: () => ctx.openNormalizeDialog(),
  });
  reg.add({
    // 编码转换另存：编辑菜单入口——源编码取当前标签探测值
    id: 'edit.encSave', label: 'act.encSave', group: 'edit', icon: 'replace',
    enabled: () => {
      const t = ctx.activeTab();
      return !!t && t.route === 'text' && isRealFilePath(t.path);
    },
    run: () => {
      const t = ctx.activeTab()!;
      void ctx.ensurePanels().then((m) => m.encodeConvertDialog({
        isReadOnly: () => ctx.settings.readOnlyMode === true,
        path: t.path,
        fromEnc: ctx.encodingByPath.get(t.path) ?? '',
        title: $t('enc.title'),
        flash,
      })).catch(err => flash($tf('err.openFail', errorText(err))));
    },
  });
  reg.add({
    id: 'view.minimap', label: 'act.minimap', group: 'view', icon: 'minimap',
    checked: () => ctx.settings.showMinimap !== false,
    run: () => {
      ctx.settings = { ...ctx.settings, showMinimap: ctx.settings.showMinimap === false };
      void ctx.settingsSave(ctx.settings);
      // 开关只写给右轨宿主，对当前占有者（四种文本类形态）立即生效，并被后续占有采用。
      // 逐视图的显隐分支已随「视图只提供数据」删除。
      ctx.railConfigure();
    },
  });
  // 列标尺与列标线是「视图」菜单里的可选开关：只对当前活动的等宽文本视图（源码 / 流式查看面）生效。
  reg.add({
    id: 'view.toggleRuler', label: 'act.toggleRuler', group: 'view', icon: 'ruler',
    checked: () => ctx.settings.showRuler !== false,
    enabled: () => ctx.hasRulerTarget(),
    run: () => {
      ctx.settings = { ...ctx.settings, showRuler: ctx.settings.showRuler === false };
      void ctx.settingsSave(ctx.settings);
      ctx.applyRulerVisible();
    },
  });
  reg.add({
    id: 'view.toggleColumnMarkers', label: 'act.toggleColumnMarkers', group: 'view', icon: 'ruler',
    // 勾选态 = 实际在画线：开关开着且配了列位（出厂两者都没有，所以菜单里不打勾）
    checked: () => ctx.settings.showColumnMarkers !== false && markerColumns(ctx.settings).length > 0,
    enabled: () => ctx.hasRulerTarget(),
    run: () => {
      const on = !(ctx.settings.showColumnMarkers !== false && markerColumns(ctx.settings).length > 0);
      // 从关到开且还没配过列位时给一组常用列位，开关一点就有线；关掉只收线、列位保留。列位在设置的「列标线列位置」里改
      const columnMarkers = markerColumns(ctx.settings).length > 0 ? ctx.settings.columnMarkers : DEFAULT_COLUMN_MARKERS;
      ctx.settings = { ...ctx.settings, showColumnMarkers: on, columnMarkers };
      void ctx.settingsSave(ctx.settings);
      ctx.updateMarkers();
    },
  });
  reg.add({
    id: 'view.theme', label: 'act.theme', group: 'view', icon: 'theme',
    run: () => openThemeDialog(ctx.settings.theme ?? 'paper', key => {
      applyTheme(key);
      ctx.settings = { ...ctx.settings, theme: key };
      void ctx.settingsSave(ctx.settings);
      // CM6 即时渲染直接使用主题令牌；重挂会丢光标、滚动及撤销历史，且重复读取文件。
    }),
  });
  reg.add({ id: 'tools.importFont', label: 'act.importFont', group: 'tools', run: () => void importLocalFont() });
  reg.add({
    id: 'tools.fontReset', label: 'act.fontReset', group: 'tools', enabled: () => ctx.settings.editorFont === 'local',
    run: () => {
      ctx.settings = { ...ctx.settings, editorFont: 'bundled', localFontPath: undefined };
      void ctx.settingsSave(ctx.settings);
      applyEditorFontOverride();
      ctx.updateMarkers(); // 字体族回落捆绑栈：列标尺 / 列标线随字符宽重建
      flash($t('font.reset'));
    },
  });
  reg.add({ id: 'tools.palette', label: 'act.commandPalette', shortcut: 'Ctrl+Shift+P', group: 'tools', icon: 'cmd', run: () => openPalette(reg, ctx.paletteFileSource()) });
  reg.add({
    id: 'tools.snapshotHistory', label: 'act.snapshotHistory', group: 'tools',
    enabled: () => snapshotHistoryAvailable(ctx.activeTab()),
    run: openSnapshotHistoryPanel,
  });
  reg.add({ id: 'tools.imageHost', label: 'act.imageHost', group: 'tools', run: ctx.openImageHost });
  reg.add({ id: 'tools.openBackup', label: 'set.openBak', group: 'tools', run: ctx.openBackupDirectory });
  reg.add({ id: 'tools.settings', label: 'act.settings', shortcut: 'Ctrl+,', group: 'tools', icon: 'settings', run: () => ctx.openSettings() });
  reg.add({ id: 'help.about', label: 'act.about', group: 'help', icon: 'info', run: () => void ctx.openAboutDialog() });
  reg.add({ id: 'help.manual', label: 'act.manual', group: 'help', icon: 'info', run: () => { openUserGuide(); } });
  reg.add({
    id: 'help.shortcuts', label: 'act.shortcuts', group: 'help',
    run: () => { openShortcuts(reg); },
  });
  // 命名会话动态条目（文件菜单）：注册表按 id 覆盖式更新
  
  return { reg, registerAction, isEditActive, isTextActive, activeReader, isFindActive, hasDiffs, isMdActive, mdMode, openCompare, deletedPaths, captureReloadTarget, reloadDocument, externalChanges, noteLoaded, keepRecoveryOnReload, showConflictBar, removeConflictBar, syncConflictBars, keepConflictEdits, memoryTextOf, reloadConflicting, openConflictCompare, checkExternal, reloadActiveTab, fsInputEl, syncFsWidget, syncMdFontSize, applyFontSize, LOCAL_FONT_FAMILY, registerLocalFont, applyEditorFontOverride, applyLineHlOverride, importLocalFont, hasHistory, nlConvertSave, openNlConvertDialog, LINE_BATCH, editableSurface, isMdFile, editLit, applyTabLock, isCsvMode, canFormatMarkdown, formatMarkdown, syncViewFontSize, wyBtn, mdSeg };
}
