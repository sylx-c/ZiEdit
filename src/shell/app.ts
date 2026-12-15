// shell —— 应用骨架与总集成（-各的装配层）
// 换肤批：自绘标题栏 / 菜单六 / 工具栏 / 状态栏三灯 / 侧栏新 IA / 命令面板 / 应用内对话框
import { setClipboardWriteSink } from '../common/clipboard';
import { documentDir, homeDir } from '@tauri-apps/api/path';

const shellBridge = (globalThis as { __zieditTest?: Record<string, any> }).__zieditTest;

import { isCompositionKey } from '../common/composition-key';

import { openUrl } from '@tauri-apps/plugin-opener';

import { listen } from '@tauri-apps/api/event';

import { FileTree, relativeToRoot } from '../file-tree/tree';

import { defaultModeFor, migrateLegacySettings, sanitize, menuWysiwygEligible, type ViewMode } from '../common/mode';

import { DEFAULT_SETTINGS, ENC_TARGETS, csvClose, cliTakeMissing, ooxmlClose, fileStat, loadSession, onCliOpen, onCliMissing, onDirChanged, cliTakePending, openFile, zassetAllow, zassetReset, recentClear, RETIRED_SETTING_KEYS, saveSession, setSaveDefaults, settingsLoad, settingsSave as settingsSaveRaw, traySetLanguage, textOpen, textOpenMemoInvalidate, textClose, recoverySnapshot, recoveryDiscard, windowReady, type SessionState, type Settings, type TabState } from '../common/ipc';

import { TabStore } from '../common/state';


import type { TextView as TextViewT, TextViewStatus } from '../text-view/view';




import type { DiskBaseline } from '../common/editor-buffer';

import type { EditStatus, EditView as EditViewT } from '../text-view/edit';

import type { EditorView } from '@codemirror/view';

import type { ImageView as ImageViewT } from '../image-view/view';

import type { PdfView } from '../pdf-view/view';



import type { MdFormatCmd } from '../markdown-view/mdformat';

import type { CsvView as CsvViewT } from '../csv-view/table';

import type { RichDocxView as RichDocxViewT } from '../docx-rich/view';

import type { CompareStatus, CompareView as CompareViewT } from '../compare-view/view';

import { applyTheme, buildMenubar, buildToolbar, dlgAlert, dlgConfirm, flash, initTitlebar, insertTableDialog, linkDialog, normalizeTheme, refreshTitlebar, columnNumberingDialog, type CtxMenuItem, type MenuDef, type PaletteFileSource, type TitlebarState, type ToolbarSpec } from './chrome';

import { SidebarCtl } from './sidebar';

import { startAutosaveTimers } from './autosave';

import { applyLangFromSettings, ensureLang, errorText, t as $t, tf as $tf, getLang } from '../common/i18n';
import { logStartupFailure } from '../common/startup-log';

import { installBrowserShortcutGuard, installDefaultContextMenuGuard, installPointerTips } from '../common/ui-guards';

import { normLocal, dirOf, isRealFilePath, isVirtualTab, deriveTreeRoot } from '../common/paths';

import { tabDisplayName, tabShownName } from '../common/tab-title';

import { snapshotHint, INITIAL_SNAP_HINTS } from './recovery-hints';

import { openContextMenu, openEditableInputMenu } from './context-menu';

import { ViewActivity, ViewParking } from './view-lifecycle';
import { applyViewFontSize, createScrollFrames, textContext, type ScrollFrameSnapshot, type ScrollFrameSource } from './view-capabilities';


import { createStatusbar } from './statusbar';
import { createTabbar } from './tabbar';
import { createShellMenus } from './shell-menus';

import { createActionRegistry } from './action-registry';

import { createFileOps } from './file-ops';

import { createMountView, type ParkedView } from './view-router';
import { createImageIngest } from './image-ingest';
import { createLifecycleGuard } from './lifecycle-guard';
import { createAppDialogs } from './app-dialogs';
import { createSidebarHost } from './sidebar-host';
import { createRailHost } from './rail-host';
import { createRuler } from './ruler';

import { MarkdownSaveQueue } from './markdown-save';
import { MarkdownKernelCache } from './markdown-kernel-cache';

import { ConflictBar } from './conflict-bar';

import type { MarkdownSurface as MarkdownSurfaceT } from '../markdown-view/pm/view';
import type { EditView } from '../text-view/edit';
import { createSourceStatsSource, type MarkdownWordStats } from '../common/text-stats';

import type { EditorView as MarkdownEditorView } from 'prosemirror-view';

import type { Node as MarkdownNode } from 'prosemirror-model';

import { DocumentSessionStore } from './document-session';

import { viewModules as vm, ensureImagehost, ensureMdCommands, loadTextView, loadEdit, loadImage, loadCsv, loadCompare, loadPdf, loadRichDocx, loadPptx, loadProse, ensurePanels } from './view-modules';

// Office 文档扩展名判定（Word 富预览路由用）
const isWordOoxmlPath = (p: string): boolean => /\.(docx|docm|dotx|dotm)$/i.test(p);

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

// Markdown 三形态：源码（'edit' 编辑面）/ 渲染预览（'md'，严格只读）/ 即时渲染（'wysiwyg'）；
// 历史 'split' 会话值恢复为源码，不再有分屏形态。
// MD_PREVIEW_LIMIT 迁至 common/mode.ts 与 EDIT_LIMIT/WYSIWYG_LIMIT 同源
export function buildMenus(
  recentFiles: () => Array<{ path: string; isDir: boolean }>,
  /** 路线 B：Markdown 专属项的显示条件（活动标签是 Markdown 才出现）；缺省恒显示。 */
  markdownActive: () => boolean = () => true,
  /** 路线 B：Word / 演示文稿的视图切换项只在该类文件活动时出现；缺省恒显示。 */
  office: { docx: () => boolean; pptx: () => boolean } = { docx: () => true, pptx: () => true },
): MenuDef[] {
  return [
    {
      label: 'menu.fileF',
      entries: () => [
        { action: 'file.newDraft' }, { action: 'file.openFile' }, { action: 'file.openFolder' },
        { label: 'menu.recent', children: () => {
          const items = recentFiles().slice(0, 10).map(r => ({ action: `file.recent:${r.path}` }));
          // 菜单项不支持右键：清理入口直接放在子菜单尾部；
          // 侧栏「最近」面板的行右键仍提供逐条移除。空列表不出现分隔线与清理项。
          return items.length ? [...items, { sep: true }, { action: 'file.recentClear' }] : items;
        } },
        { sep: true },
        { action: 'file.save' }, { action: 'file.saveAs' },
        { action: 'file.reload' },
        // Markdown 离线导出（仅 Markdown 标签可用；三种形态与草稿同口径）：非 Markdown 标签下整项隐身
        { action: 'file.exportDocx', when: markdownActive }, { action: 'file.exportPdf', when: markdownActive },
        { sep: true },
        { action: 'file.reopen' }, { action: 'file.openDefaultDir' },
        { action: 'file.closeTab' }, { action: 'file.exit' },
      ],
    },
    {
      label: 'menu.editF',
      entries: () => [
        { action: 'edit.undo' }, { action: 'edit.redo' },
        { sep: true },
        { action: 'edit.cut' }, { action: 'edit.copy' }, { action: 'edit.paste' }, { action: 'edit.selectAll' },
        { sep: true },
        { action: 'edit.format' }, { action: 'edit.column' }, { action: 'edit.toggleComment' },
        { sep: true },
        // 全局只读是编辑开关（作用所有标签），归编辑而非工具
        { action: 'view.readOnly' },
      ],
    },
    {
      label: 'menu.searchF',
      entries: () => [
        { action: 'find.find' }, { action: 'find.findInFiles' },
        { sep: true },
        { action: 'find.replace' },
        { sep: true },
        { action: 'find.goto' },
      ],
    },
    {
      label: 'menu.viewF',
      entries: () => [
        { action: 'view.text' },
        { action: 'view.richDocx', when: office.docx },
        { action: 'view.slides', when: office.pptx },
        { action: 'view.pptxText', when: office.pptx },
        { label: 'menu.markdown', when: markdownActive, children: () => [
          { action: 'view.mdSource' }, { action: 'view.mdPreview' }, { action: 'view.mdWysiwyg' },
          { sep: true },
          { action: 'view.mdFocusMode' }, { action: 'view.mdTypewriterMode' },
        ] },
        { sep: true },
        { action: 'view.toggleTree' },
        { sep: true },
        { action: 'view.minimap' },
        // 列标尺与列标线是可选开关：只在当前视图是等宽文本（源码 / 流式查看面）时可点
        { action: 'view.toggleRuler' },
        { action: 'view.toggleColumnMarkers' },
        { action: 'view.lineNumbers' },
        { action: 'view.invisible' },
        { action: 'view.wrap' },
        { sep: true },
        // 外观统一收口（菜单梳理）：主题/文字大小/字体原横跨视图与工具两个菜单；
        // 四行都是「组名 + 控件」的同构行（主题行同样并入内联分组），行间不再夹分隔线
        { label: 'menu.appearance', children: () => [
          { action: 'view.theme' },
          { action: 'view.zoomIn' }, { action: 'view.zoomOut' }, { action: 'view.zoomReset' },
          { action: 'tools.importFont' }, { action: 'tools.fontReset' },
        ] },
      ],
    },
    {
      label: 'menu.toolsF',
      entries: () => [
        // 命令面板入口只保留工具栏图标与 Ctrl+Shift+P（去重：菜单项与图标重复）
        // 独立工作流类工具（双文件比较/图床/备份）与面板入口
        { action: 'file.compare' },
        { action: 'tools.snapshotHistory' },
        { action: 'tools.imageHost' },
        { action: 'tools.openBackup' },
        { sep: true },
        { action: 'tools.settings' },
      ],
    },
    {
      label: 'menu.helpF',
      entries: () => [
        { action: 'help.manual' },
        { action: 'help.shortcuts' },
        { sep: true },
        { action: 'help.about' },
      ],
    },
  ];
}

export function normalizeEditorDom(): void {
  const col = document.getElementById('editorCol');
  const body = document.getElementById('editorBody');
  const rail = document.getElementById('editorRail');
  if (!col || !body || !rail) return;
  // 冲突条宿主是后加进骨架的节点：webview 缓存旧 index.html（89bf712 记档的混合态）时它缺席或不在列首，
  // boot 随后 el('conflictSlot') 直接抛错白屏。在这里补齐并置于列首。
  const slot = document.getElementById('conflictSlot') ?? (() => {
    const created = document.createElement('div');
    created.className = 'conflict-slot';
    created.id = 'conflictSlot';
    return created;
  })();
  if (slot.parentElement !== col) col.prepend(slot);
  // 混合态 DOM 里 view/rail/main 可能都不在预期父节点下，归位时不得假设参照节点已就位，
  // 否则 insertBefore 抛 NotFoundError 使 boot 中断（89bf712 记档风险，收口）。
  const main = document.getElementById('editorMain');
  if (main) {
    const ruler = main.querySelector('.ruler');
    if (ruler) col.appendChild(ruler); // 暂存到 col 末尾，下方统一归位
    if (main.contains(body)) col.appendChild(body); // 先救出 body，防止随 main 一起被移除
    main.remove();
  }
  const ruler = col.querySelector('.ruler');
  // 标尺归位到宿主之后（index.html 里宿主排在标尺之前——有冲突条时标尺与视口整体下移）。
  // 以首个元素子节点为参照会把标尺挪到宿主之前，冲突条落到标尺下方。
  // 参照取宿主的下一个元素兄弟（不取 firstChild：它可能是白空间文本节点），必为 col 子节点，不会 NotFoundError。
  if (ruler && ruler !== slot.nextElementSibling) col.insertBefore(ruler, slot.nextElementSibling);
  const view = document.getElementById('viewarea');
  if (view && view.parentElement !== body) {
    // rail 尚未归位 body 时不能以它为插入参照；先追加 view，下一行再归位 rail，顺序仍为 [view, rail]。
    if (rail.parentElement === body) body.insertBefore(view, rail);
    else body.appendChild(view);
  }
  if (rail.parentElement !== body) body.appendChild(rail);
}

/** 首屏排版完成后最多再等这么久让出一帧，然后显示主窗（隐藏的 WebView 不出帧时不会更久）。 */
const FIRST_FRAME_WAIT_MS = 150;

/** 启动参数：词典准备决策在启动入口（main.ts）。`dictionaryReady: false` = 双词典持续失败后的降级
 *  启动——此时 boot 不再对同一份已知不可用的词典发起兜底加载（必然失败并中断启动，工作台停在
 *  静态骨架），直接以键名文案挂出其余功能齐备的可交互工作台。 */
export async function boot(opts: { dictionaryReady?: boolean } = {}): Promise<void> {
  // 语种兜底：settings 重同步（applyLangFromSettings → ensureLang → setLang）会等词典就位再提交，这里确保当前语种
  // 词典就位后再重建 chrome/侧栏，避免首帧文案短暂显示键名
  if (opts.dictionaryReady !== false) await ensureLang(getLang());
  normalizeEditorDom();
  // 桌面化兜底：右键不漏浏览器菜单（标准文本控件改弹应用内的文本编辑菜单），浏览器网页快捷键不触发；
  // title 提示统一走自定义层（原生在 WebView2 下延迟长且常不再触发）。
  installDefaultContextMenuGuard({ onEditableInputContextMenu: (control, event) => void openEditableInputMenu(control, event.clientX, event.clientY) });
  installBrowserShortcutGuard();
  installPointerTips();
  const sidebarEl = el('sidebar');
  const tabbar = el('tabbar');
  const viewarea = el('viewarea');
  const statusbar = el('statusbar');
  const conflictSlot = el('conflictSlot'); // 外部修改冲突条的宿主（编辑器顶部，占文档流不遮正文）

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

  const applySavedTheme = (s: Settings) => { applyTheme(s.theme ?? 'paper'); applyUiPreferences(s); applyMinimapAutoHideShort(); };

  let saveTimer: ReturnType<typeof setTimeout> | undefined;
  // 解密失败时保持磁盘原文件。启动流程和退出流程都不得再把空会话写回去。
  let blockSessionWrite = false;
  // 设置文件在启动时读取失败（权限 / 共享冲突等）同理：不得把默认值写回去覆盖原文件。
  let blockSettingsWrite = false;
  const scheduleSave = (s: SessionState) => {
    if (blockSessionWrite) return;
    if (saveTimer) clearTimeout(saveTimer);
    saveTimer = setTimeout(() => void saveSession(captureDrafts(s)).catch(err => {
      // 会话（标签与草稿正文）是未保存草稿的唯一副本：写失败不能成为未处理拒绝、也不能无声停止持久化
      console.warn('session_save', String(err));
      flash($tf('exit.sessionSaveFail', errorText(err)));
    }), 500);
  };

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
  window.addEventListener('resize', () => requestAnimationFrame(refreshTabbarChrome));

  let oversizedDrafts = 0;
  const store = new TabStore({ onSave: scheduleSave, onChanged: () => render(), onNotice: info => { oversizedDrafts += info.oversizedDrafts; } });

  function resetAssetScope(): void {
    void zassetReset([...new Set(store.tabs.filter(t => !isVirtualTab(t.path)).map(t => dirOf(t.path)))]).catch(err => console.warn('zasset_reset', String(err)));
  }

  // ---- Ctrl+Tab 最近使用切换与「重开关闭标签」（Ctrl+Shift+T）----
  let mruOrder: string[] = []; // path 序列，最近使用在前
  let lastActivePath: string | null = null;
  const closedTabs: Array<{ path: string; route: TabState['route']; language: string | null }> = [];
  // 关闭包装在文档状态初始化后安装，见下方「记录关闭」。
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
      const t = closedTabs.shift()!;
      if (!store.tabs.some(x => x.path === t.path)) {
        void openPath(t.path);
        return;
      }
    }
    flash($t('msg.noClosedTab'));
  }
  /** Ctrl+Shift+W：关闭全部（脏标签逐个走关闭守卫；关闭后续关下一个，Z2-31）。
   *  净标签同步关后由 after 链继续；脏标签由确认回调续链；取消即停（剩余保留）。 */
  function closeAllTabs(): void {
    if (!store.tabs.length) return;
    closeTabGuarded(store.tabs.length - 1, () => closeAllTabs());
  }

  // ---- 全局状态 ----
  let currentView: TextViewT | EditViewT | CsvViewT | CompareViewT | ImageViewT | PdfView | RichDocxViewT | null = null;
  let currentMarkdown: MarkdownSurfaceT | undefined;
  const markdownSaves = new MarkdownSaveQueue();
  /** 渲染面切到源码面时寄存的温内核：源码里没有改动就原样复用，不重新解析（见 markdown-kernel-cache.ts）。 */
  const markdownKernels = new MarkdownKernelCache();
  /** 每个内核的文件档案：编码与行尾基线（源码面接手文档时带过去，免去为取行尾再读一次盘）。 */
  const markdownProfiles = new WeakMap<import('../markdown-view/pm/kernel').MarkdownKernel, { encoding: string; newline?: string | null; mixed?: boolean }>();
  let currentViewKey = '\u0000'; // 哨兵：与任何真实 key（含无标签的 ''）都不相等，确保首帧渲染空态
  let viewStatus: TextViewStatus | null = null;
  let editStatus: EditStatus | null = null;
  let cmpStatus: CompareStatus | null = null;
  let cmpView: CompareViewT | null = null; // 在场比较视图（差异导航动作的 enabled 判决）
  // 外部修改冲突条：按冲突路径各一份实例，只有活动标签那条挂在编辑器顶部；
  // 冲突对比的冻结内存文本按伪标签保存——A 侧不是磁盘文件，标签关闭即释放。
  const conflictBars = new Map<string, ConflictBar>();
  const conflictCompareText = new Map<string, string>();
  // 冻结对比的两侧标签：没有登记的伪标签沿用「当前编辑 / 磁盘快照」
  const compareLabels = new Map<string, { a: string; b: string }>();
  const modeMap = new Map<string, ViewMode>(); // path → 视图模式（不持久化）
  const wrapMap = new Map<string, boolean>(); // path → 软换行（会话内按标签记忆）
  const csvDelimiters = new Map<string, string>(); // 显式选择随标签保留，视图重建不再重新嗅探。
  const documents = new DocumentSessionStore();
  const editorBuffers = documents.buffers;
  const discardedBuffers = documents.discarded;
  const recoveryPending = documents.recovery;
  // fileSizes/fileMtimes：路径 → 磁盘大小/修改时间，是「大小」显示的唯一数据源。
  // 契约：**改动这两张表的调用点负责失效其派生显示**——状态栏大小格走 renderStatus()，
  // 标签悬停（修改时间/大小）走 renderTabs()；两处都只在渲染时读一次，不失效就会停在旧值。
  // 四个写入点：openFile（其后必 render）、ensureFileMeta（元信息就绪后 renderStatus）、
  // 外部修改轮询（两分支各自重渲染）、noteSaved（保存收口，异步取到 stat 后 renderStatus + renderTabs）。
  const fileSizes = documents.sizes; // openFile 时记录，供 WYSIWYG 路由
  const fileMtimes = documents.mtimes; // openFile 时记录修改时间，供状态栏「修改」列
  const LANGUAGE_EXT: Record<string, string> = { Markdown: 'md', JSON: 'json', YAML: 'yaml', XML: 'xml', HTML: 'html', CSS: 'css', C: 'c', 'C++': 'cpp', Python: 'py', Rust: 'rs', Go: 'go', Java: 'java', JavaScript: 'js', TypeScript: 'ts', SQL: 'sql', Shell: 'sh', Batch: 'bat', PowerShell: 'ps1' };
  const fileReadonly = documents.readonly; // openFile 时记录只读位（可写灯；不再是编辑闸——只读文件照常进编辑面，Ctrl+S E1003 兜底）
  const fileBinary = documents.binary; // 仅提示二进制内容，不参与编辑权限裁决；旧元信息缺省 false。
  const tabLock = new Set<string>(); // 本标签编辑锁，仅当前会话有效
  if (shellBridge) Object.assign(shellBridge, { markdownKernels, store, tabLock, getSettings: () => settings, setSettings: (v: Settings) => { settings = v; }, getMode: () => shellBridge._mode, getMarkdownSurface: () => currentMarkdown });
  // 测试桥：门禁可以要求把「写剪贴板文本」截进缓冲（取走自上次读取以来的全部文本），不落使用者的系统剪贴板——
  // 验证 Ctrl+C 要走完整条真实路径，而 WebView 配置目录不隔离系统剪贴板。默认不截，行为与正式运行一致。
  const clipboardWrites: string[] = [];
  const clipboardCapture = (enabled: boolean): boolean => {
    const capture = !!enabled;
    setClipboardWriteSink(capture ? text => { clipboardWrites.push(text); return Promise.resolve(true); } : undefined);
    return capture;
  };
  if (shellBridge) Object.assign(shellBridge, { clipboardCapture, clipboardWrites: () => clipboardWrites.splice(0) });
  const encodingByPath = documents.encoding; // 各路径当前编码（避免跨标签串用活动视图编码）
  const dirtyPaths = documents.dirty; // 各标签编辑缓冲脏标记，驱动标签圆点
  const hlOverride = new Map<string, string>(); // path → 手动指定高亮语言（'auto'=跟随扩展名，''=纯文本；状态栏语言弹窗）
  // ---- 右轨宿主（右轨为界面自带能力）----
  // 宿主持有右轨容器：谁占有、何时同步、应用哪两个设置都在宿主里；视图只实现 railAdapter() 提供数据。
  // 初值取自已加载的设置：宿主先按默认值建立，设置读入后经 applyMinimapAutoHideShort → railConfigure 写入。
  const railHost = createRailHost(document.getElementById('editorRail'), {
    minimapEnabled: settings.showMinimap !== false,
    autoHideShort: settings.minimapAutoHideShort === true,
  });
  /** 把「缩略图」与「短文档自动收起」两个设置写给宿主：对当前租约立即生效，并被后续每次占有采用。 */
  function railConfigure(): void {
    railHost.configure({
      minimapEnabled: settings.showMinimap !== false,
      autoHideShort: settings.minimapAutoHideShort === true,
    });
  }
  /** 对账入口：只负责选定「当前显示的参与者」——当前视图，缺省取当前 Markdown 渲染面；判定在宿主里。
   *  右轨容器的显隐只由宿主决定（当且仅当被占有时显示），不按路由与形态枚举。 */
  function reconcileRail(): void {
    railHost.reconcile(currentView ?? currentMarkdown ?? null);
  }
  /** 同步请求：视图在自身滚动、内容或布局变化时调用。有活动滚动来源时并入滚动帧——
   *  帧内 railHost.syncNow() 一次写完，不再另排一帧；没有来源时仍按 rAF 合并。 */
  function syncRail(): void { if (scrollFrames.hasSource) scrollFrames.request(); else railHost.sync(); }
  /** 测试桥用（原生门禁据此断言「右轨属于当前显示的面」）：占有者的类别与文件路径，草稿为 draft://… */
  function railOwner(): { kind: 'pm' | 'source' | 'text' | 'prose'; path: string } | null {
    const owner = railHost.owner();
    if (!owner) return null;
    if (currentMarkdown && owner === currentMarkdown) return { kind: 'pm', path: currentMarkdown.path };
    // 文本查看面不公开路径：它总属于活动标签，路径取活动标签的
    if (owner instanceof vm.TextView) return { kind: 'text', path: activeTab()?.path ?? '' };
    if (owner instanceof vm.EditView) return { kind: 'source', path: owner.filePath ?? activeTab()?.path ?? '' };
    // 旧文档阅读面：同样总属于活动标签
    if (owner instanceof vm.ProseView) return { kind: 'prose', path: activeTab()?.path ?? '' };
    return null;
  }
  // 只在测试桥存在时挂接；生产环境没有这个字段。
  if (shellBridge) shellBridge.getRailOwner = railOwner;

  // 「短文档自动收起缩略图」只写给右轨宿主：设置加载与设置面板保存都经 applySavedTheme 到这里，
  // 对当前占有者立即生效，并被后续每次占有采用。逐视图的转发已随「视图只提供数据」删除。
  function applyMinimapAutoHideShort(): void { railConfigure(); }
  // ParkedView（暂存视图的形状）由 view-router 导出：app.ts 只持有暂存池，暂存/恢复/销毁都在路由模块里。
  /** 暂存池淘汰或标签关闭时释放暂存的源码面：经登记表单一释放（同一实例只销毁一次）。 */
  const destroyParked = (p: ParkedView): void => { viewActivity.release(p.activity); };
  // ---- 列标尺与列标线（视图菜单里的两个可选开关）----
  // ctx 注入的活绑定（状态经 getter/setter；提升的函数与先前已初始化的 const 用简写）。
  // 标尺只认活动描述的列标尺目标（等宽源码 / 流式面的滚动容器），不按路由与形态枚举显隐。
  let markerOverlay: HTMLDivElement | null = null;
  const rulerUi = createRuler({
    viewarea,
    rulerTarget: () => viewActivity.current?.providers.ruler?.target ?? null,
    markerScroller: () => viewActivity.current?.providers.ruler?.target ?? null,
    get markerOverlay() { return markerOverlay; }, set markerOverlay(value) { markerOverlay = value; },
    get settings() { return settings; },
  });
  function detachMarkerScroll(): void { return rulerUi.detachMarkerScroll(); }
  function updateMarkers(): void {
    // 视图构造期的 onReady 可能早于活动切换：此刻活动代次仍滞后于当前挂载代次，
    // 标尺 / 列标线还挂在旧视图上，这次结果作废（活动接管后的活动回调会按新视图再对账一次）。
    const current = viewActivity.current;
    if (current && current.epoch !== viewRouter.mountEpoch.value) return;
    return rulerUi.updateMarkers();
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
  /** 活动实例登记表：壳层只认当前代次的活动实例；活动实例一变就刷新菜单、工具栏与挂件。 */
  const viewActivity = new ViewActivity(() => viewRouter.mountEpoch.value, () => { refreshViewCommands(); attachScrollFrameSource(); applyActiveViewFont(); applyRulerVisible(); updateMarkers(); });
  // 测试桥与原生门禁据此核对「当前活动的那一份描述」：矩阵用例逐行读它的提供者。生产环境没有这个字段。
  if (shellBridge) shellBridge.activity = viewActivity;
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
  function attachScrollFrameSource(): void { scrollFrames.setSource(frameSourceOf(viewActivity.current?.instance ?? null)); }
  /** 活动视图挂载 / 切换后按已保存偏好补齐字号：出厂 12 不派发（默认外观不变），
   *  其余按视图基准映射（阅读面与幻灯片 16px 基准），与设置面板同一写入口。 */
  function applyActiveViewFont(): void {
    const pref = settings.fontSize ?? 12;
    if (pref !== 12) applyViewFontSize(viewActivity.current?.instance ?? null, pref);
  }
  // 测试桥与原生门禁据此记录帧号、订阅数与来源状态。生产环境没有这个字段。
  if (shellBridge) shellBridge.scrollFrames = scrollFrames;
  const parkedViews = new ViewParking<ParkedView>(4, destroyParked);
  {
    // 记录关闭（包装 store.close，覆盖关闭守卫/中键/关闭全部全部路径）。
    const origClose = store.close.bind(store);
    store.close = (i: number): void => {
      const t = store.tabs[i];
      // 只记录真实文件：草稿（draft://）关掉后无法重开，记进去只会占掉「重新打开已关闭标签」的名额并弹错
      if (t && isRealFilePath(t.path)) {
        closedTabs.unshift({ path: t.path, route: t.route, language: t.language });
        if (closedTabs.length > 16) closedTabs.pop();
      }
      mruOrder = mruOrder.filter(p => p !== t?.path);
      origClose(i);
      resetAssetScope();
      if (t) {
        // 关闭即结束该标签的文档生命周期；后台暂存不能在下一次打开时复活已放弃的正文。
        documents.dispose(t.path);
        markdownKernels.discard(t.path); // 寄存的温内核随标签一起释放
        for (const [key, parked] of parkedViews.entriesArray()) if (parked.path === t.path) parkedViews.delete(key);
        csvDelimiters.delete(t.path);
        // 冲突条与冻结的对比内存文本随标签消亡（对比视图销毁时已释放原生前端会话）。
        removeConflictBar(t.path);
        conflictCompareText.delete(t.path);
        compareLabels.delete(t.path);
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
  function treeBlankMenu(x: number, y: number): void { return menuUi.treeBlankMenu(x, y); }
  const sidebarHost = createSidebarHost({
    OUTLINE_LANGS, currentEncoding, ensurePanels, menu, openPath,
    promptCreate, registerRecentActions, sidebarEl, settingsSave, store, treeBlankMenu, treeDirMenu, treeMenu,
    upRootMode, upTreeRoot,
    get EditView() { return vm.EditView; },
    get TextView() { return vm.TextView; },
    get activeTab() { return activeTab; },
    get currentMarkdown() { return currentMarkdown; },
    get currentView() { return currentView; },
    get explicitRoot() { return explicitRoot; },
    get localRoot() { return localRoot; },
    get modeOf() { return modeOf; },
    get recentMenuCache() { return recentMenuCache; }, set recentMenuCache(value) { recentMenuCache = value; },
    get reg() { return reg; },
    get settings() { return settings; },
    get sidebarCtl() { return sidebarCtl; }, set sidebarCtl(value) { sidebarCtl = value; },
    get sidebarVisible() { return sidebarVisible; },
    get tree() { return tree; }, set tree(value) { tree = value; },
  });
  function scheduleBufferOutline(): void { return sidebarHost.scheduleBufferOutline(); }
  async function renderOutlineInto(host: HTMLElement): Promise<void> { return sidebarHost.renderOutlineInto(host); }
  function updateOutlineCur(line: number): void { return sidebarHost.updateOutlineCur(line); }
  /** PM 面的当前标题随滚动变化：事件只标脏，帧分发者用同一份快照里的标题序号写大纲
   *  （滚动事件里不再单独读一次标题几何）。 */
  function syncPmOutlineCurrent(): void { scrollFrames.request(); }
  function schedulePmOutline(path: string): void { return sidebarHost.schedulePmOutline(path); }
  async function refreshRecents(): Promise<void> { return sidebarHost.refreshRecents(); }
  function paletteFileSource(): PaletteFileSource { return sidebarHost.paletteFileSource(); }
  function mountSidebar(): void { return sidebarHost.mountSidebar(); }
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
  let menubarCtl: { refresh: () => void; dispose: () => void; open: (i: number) => void } | null = null; // 菜单栏控制器（Alt 助记键 open 用）
  let localRoot: string | null = null; // 目录跟随：null = 空态
  const refreshViewCommands = (): void => { toolbarCtl?.refresh(); menubarCtl?.refresh(); };
  // 「打开文件夹…」/最近目录显式指定的根——仅剩伪路径标签时树不清空（豁免自动清空）
  let explicitRoot = false;
  /** 最近一次显式打开的文件夹（含 ↑ 之外的所有目录根入口）：在它的根上 ↑ 改为关闭文件夹 */
  let openedFolder: string | null = null;
  let homeDirCached = 'C:\\'; // 跨文件搜索等场景的兜底根
  let docsDirCached: string | null = null;
  let tree: FileTree | null = null;

  // ---- 视图模式与渲染 ----
  /** Markdown 文件是否可进即时渲染（≤4MiB，只读 .md 同权——
   *  所有形态都在编辑缓冲内承载，保存侧 E1003 口径统一兜底，IR 不再单独设只读闸）。
   *  体量未知（会话恢复异步窗口）按 0 乐观放行，超限由挂载守卫复核——判决收口 mode.ts。 */
  const wysiwygEligible = (tab: TabState): boolean =>
    menuWysiwygEligible(tab.language, fileSizes.get(tab.path));

  const modeOf = (tab: TabState): ViewMode => {
    if (tab.language === 'Docx' || tab.language === 'Pptx' || tab.language === 'Pdf') return 'view';
    if (tab.language === 'Xlsx') return 'csv';
    if (tab.route !== 'text') return 'view';
    // 状态模型：modeMap 只记用户显式选择；缺省由 settings+元数据推（mode.ts 一个真相源）
    const meta = {
      language: tab.language,
      isDraft: tab.path.startsWith('draft://'),
      readonly: fileReadonly.has(tab.path),
      size: fileSizes.get(tab.path) ?? 0,
    };
    const mode = sanitize(modeMap.get(tab.path) ?? tab.mdMode, meta) ?? defaultModeFor(meta, settings);
    if (shellBridge) shellBridge._mode = mode;
    return mode;
  };

  /** 统一入口：记录用户显式选择的模式并重渲染（替换散落的 modeMap.set+render）。
   *  切形态免确认，缓冲与脏标随标签驻留。
   *  同键切换早退——已是该形态再点菜单/快捷键不重挂不重建（切形态挂载在途时点同形态
   *  菜单项零扰动；modeMap 与 currentViewKey 双判防视图键失效时误吞真实重挂）。 */
  function isMarkdownRenderMode(mode: ViewMode): boolean {
    return mode === 'md' || mode === 'wysiwyg';
  }

  function setMode(tab: TabState, m: ViewMode): void {
    // 早退比较与存储都用 sanitize 裁决后的形态——若存的是请求值：
    // 被拒的形态滞留 modeMap 导致同菜单项反复点击每次重挂，且文件变小后非法形态会突然生效。
    modeMap.set(tab.path, m);
    const effective = modeOf(tab); // 裁决入口与读取同源（sanitize ?? default）
    modeMap.set(tab.path, effective);
    if (currentViewKey === `${tab.path}#${tab.route}#${effective}`) return;
    if (tab.language === 'Markdown') {
      store.setMarkdownMode(tab.path, effective === 'edit' || effective === 'md' || effective === 'wysiwyg' ? effective : undefined);
    }
  // 同文件换形态保留缓冲与脏标；仅关闭/退出走保存确认。
    render();
  }

  const activeTab = () => store.active();
  const activeName = (): string | null => {
    const t = activeTab();
    // 与标签栏同源（不能自造 basename：对比伪标签会退化为 URL 编码串，标题栏看不出在比哪两个文件）
    return t ? tabDisplayName(t) : null;
  };
  /** 标题栏 / 系统窗口标题的数据源：显示名与标签栏同源（对比伪标签不退化为 URL 编码串，
   *  同名标签附父目录），未保存状态取活动标签的脏标，真实磁盘文件才给完整路径作悬停提示。 */
  const titlebarState = (): TitlebarState => {
    const tab = activeTab();
    if (!tab) return { displayName: null, dirty: false, fullPath: null };
    return {
      displayName: tabShownName(tab, store.tabs),
      dirty: dirtyPaths.get(tab.path) === true,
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
  const syncDirtyFlag = (): void => { const at = activeTab()?.path; document.documentElement.toggleAttribute('data-dirty', !!at && dirtyPaths.get(at) === true); };
  const render = () => {
    syncDirtyFlag();
    // MRU 序列维护（激活变化时把当前标签置顶）
    const at = activeTab()?.path;
    const activated = at !== lastExternalActivePath;
    lastExternalActivePath = at;
    if (at && at !== lastActivePath) {
      lastActivePath = at;
      touchMru(at);
    }
    renderTabs();
    maybeRenderView();
    renderStatus();
    syncConflictBars();
    applyRulerVisible();
    tree?.setActive(activeTab()?.path ?? null);
    syncTreeRootToActive(); // 目录跟随：切标签换根/全关树空，幂等
    refreshTitlebar();
    refreshViewCommands();
    sidebarCtl?.refreshOutlineState();
    if (activated && at) void checkExternal(at);
  };

  /** 目录跟随：活动标签决定树根（判决在 common/paths.ts deriveTreeRoot）。
   *  切标签（render）/关闭标签（store.close 包装）/会话恢复同口径；打开文件另有
   *  syncTreeToFile 的 reveal 优先路径（同根内先展开定位不重建），本函数幂等不与之冲突。
   *  仅剩伪路径标签（草稿/对比/尾随台，无任何真实文件标签存续）时树清空回空态——
    *  deriveTreeRoot 对伪标签恒 keep，关掉全部真实文件只剩草稿时树会残留旧目录；
   *  显式指定的根（explicitRoot）不受自动清空影响。 */
  function syncTreeRootToActive(): void {
    const hasRealTabs = store.tabs.some(t => isRealFilePath(t.path));
    const t = activeTab();
    const verdict = deriveTreeRoot(t ? t.path : null, localRoot, hasRealTabs);
    if (verdict === 'keep') return;
    // 显式根豁免（+ 上级导航）：打开文件夹/「返回上级」指定的根
    // 不被目录跟随拉回（切标签/渲染不再夺根）；跟随在下次打开根外文件时经 syncTreeToFile 重启。
    if (explicitRoot) return;
    localRoot = verdict;
    explicitRoot = false;
    void rebuildTree();
  }

  /** 头部 ↑ 的动作：在显式打开的文件夹根上是关闭文件夹，在其子目录上是返回上级，盘符根/空态隐藏 */
  function upRootMode(): 'close' | 'up' | 'none' {
    if (!localRoot) return 'none';
    const root = normLocal(localRoot);
    if (explicitRoot && openedFolder && normLocal(openedFolder) === root) return 'close';
    const parent = normLocal(dirOf(root));
    return parent && parent !== root ? 'up' : 'none';
  }

  function upTreeRoot(): void {
    const mode = upRootMode();
    if (mode === 'none' || !localRoot) return;
    if (mode === 'up') {
      // 返回上级：保持显式根与「打开文件夹」身份，继续在打开的文件夹内上行
      localRoot = normLocal(dirOf(localRoot));
      explicitRoot = true;
      void rebuildTree();
      return;
    }
    // 关闭显式打开的文件夹：根回到无显式根时的跟随结果——活动真实文件所在目录，否则空态
    openedFolder = null;
    explicitRoot = false;
    const tab = activeTab();
    localRoot = tab && isRealFilePath(tab.path) ? normLocal(dirOf(tab.path)) : null;
    void rebuildTree();
  }

    const fileOps = createFileOps({
    currentEncoding, destroyView, diskBaseline, draftSaveName, finishRename, noteSaved, openFileIntoTab, openPath,
    rebuildTree, refreshRecents, routeForRenamedPath, saveBufferedTab, saveCsvView,
    exportMarkdown, saveDirtyIfAny, saveDirtyTab, saveDraftAs, saveRichMarkdown, saveTextAs, scheduleStatusRender, setTabDirty,
    syncTreeRootToActive, syncTreeToFile,
    get CsvView() { return vm.CsvView; }, set CsvView(value) { vm.CsvView = value; },
    get EDIT_LIMIT() { return vm.EDIT_LIMIT; }, set EDIT_LIMIT(value) { vm.EDIT_LIMIT = value; },
    get EditView() { return vm.EditView; }, set EditView(value) { vm.EditView = value; },
    get LANGUAGE_EXT() { return LANGUAGE_EXT; },
    get TextView() { return vm.TextView; }, set TextView(value) { vm.TextView = value; },
    get activeTab() { return activeTab; },
    get captureReloadTarget() { return captureReloadTarget; },
    get closedTabs() { return closedTabs; },
    get csvDelimiters() { return csvDelimiters; },
    get currentMarkdown() { return currentMarkdown; }, set currentMarkdown(value) { currentMarkdown = value; },
    get currentView() { return currentView; }, set currentView(value) { currentView = value; },
    get currentViewKey() { return currentViewKey; }, set currentViewKey(value) { currentViewKey = value; },
    get deletedPaths() { return deletedPaths; },
    get dirtyPaths() { return dirtyPaths; },
    get documents() { return documents; },
    get draftContent() { return draftContent; },
    get editStatus() { return editStatus; }, set editStatus(value) { editStatus = value; },
    get editorBuffers() { return editorBuffers; },
    get encodingByPath() { return encodingByPath; },
    get explicitRoot() { return explicitRoot; }, set explicitRoot(value) { explicitRoot = value; },
    get externalChanges() { return externalChanges; },
    get fileBinary() { return fileBinary; },
    get fileMtimes() { return fileMtimes; },
    get fileReadonly() { return fileReadonly; },
    get fileSizes() { return fileSizes; },
    get hlOverride() { return hlOverride; },
    get keepRecoveryOnReload() { return keepRecoveryOnReload; },
    get docsDirCached() { return docsDirCached; },
    get homeDirCached() { return homeDirCached; },
    get localRoot() { return localRoot; }, set localRoot(value) { localRoot = value; },
    get markdownProfiles() { return markdownProfiles; },
    get markdownSaves() { return markdownSaves; },
    get modeMap() { return modeMap; },
    get modeOf() { return modeOf; },
    get mountEpoch() { return viewRouter.mountEpoch; },
    get mruOrder() { return mruOrder; }, set mruOrder(value) { mruOrder = value; },
    get noteLoaded() { return noteLoaded; },
    get parkedViews() { return parkedViews; },
    get recoveryPending() { return recoveryPending; },
    get reloadText() { return viewRouter.reloadText; },
    get renameCsvStash() { return viewRouter.renameCsvStash; },
    markdownKernels,
    get csvHeldEdits() { return viewRouter.csvHeldEdits; },
    get requestLineJump() { return viewRouter.requestLineJump; },
    get removeConflictBar() { return removeConflictBar; },
    get render() { return render; },
    get settings() { return settings; }, set settings(value) { settings = value; },
    get store() { return store; },
    get switchAnchor() { return viewRouter.switchAnchor; },
    get tabLock() { return tabLock; },
    get viewStatus() { return viewStatus; }, set viewStatus(value) { viewStatus = value; },
    get wrapMap() { return wrapMap; },
    get writeSnapshot() { return writeSnapshot; },
  });

  async function openPath(path: string, line?: number, isDir = false, opts?: { syncTree?: boolean }): Promise<void> {
    if (isDir) {
      // 打开文件夹即记住它；从该根进入子目录或返回祖先（树/路径框内导航）不算换一个打开对象
      const dir = normLocal(path);
      const root = localRoot ? normLocal(localRoot) : null;
      const navigating = !!(explicitRoot && root
        && (relativeToRoot(root, dir) !== null || relativeToRoot(dir, root) !== null));
      if (!navigating) openedFolder = dir;
    }
    return fileOps.openPath(path, line, isDir, opts);
  }

  async function openFileIntoTab(path: string, line?: number, opts?: { syncTree?: boolean }): Promise<void> { return fileOps.openFileIntoTab(path, line, opts); }

  // ---- 目录跟随：串行执行，避免多文件并发打开时重建竞态 ----
  let treeSyncQueue: Promise<void> = Promise.resolve();
  function syncTreeToFile(filePath: string): void {
    treeSyncQueue = treeSyncQueue
      .then(async () => {
        if (!tree) return;
        // 目录默认收起：同根打开不展开、不重建，仅更新活动文件记录；
        // 异根才自动跟随换根，新根默认收起（expandRoots=false，见 rebuildTree）。
        if (localRoot && relativeToRoot(localRoot, filePath)) {
          tree.setActive(filePath);
          return;
        }
        localRoot = normLocal(dirOf(filePath));
        explicitRoot = false; // 根因跟随文件而变，不再视为显式指定
        await rebuildTree();
      })
      .catch(() => { /* 目录跟随失败不阻断打开 */ });
  }

  /** 补齐文件元信息（会话恢复/CLI 打开未经 openPath 的标签：大小/修改时间/只读，状态栏列依赖）。
   *  元数据就绪后落到默认模式（≤10MB 且可写 → 编辑），闪切一次可接受。 */
  function ensureFileMeta(path: string): void {
    if (!isRealFilePath(path) || fileMtimes.has(path)) return;
    const session = documents.ensure(path);
    const saveEpoch = documents.getSaveEpoch(path);
    const isCurrent = () => session.path === path && documents.isCurrent(session)
      && documents.getSaveEpoch(path) === saveEpoch && !documents.snapshot(path).loadedDiskBaseline;
    fileMtimes.set(path, 0); // 先占位防重复请求
    void openFile(path)
      .then(async info => {
        if (info.language === 'Markdown' || info.route === 'image') {
          await zassetAllow(dirOf(info.path)).catch(err => console.warn('zasset_allow', String(err)));
        }
        if (!isCurrent()) return;
        noteLoaded(path, info);
        if (info.binary) fileBinary.add(path);
        else fileBinary.delete(path);
        if (info.readonly) fileReadonly.add(path);
        else fileReadonly.delete(path);
        // 元数据就绪后 modeOf 自行推导默认模式；modeMap 未记用户选择时按新元数据重挂载
        if (activeTab()?.path === path) render();
        else renderStatus();
      })
      .catch(() => { if (isCurrent()) fileMtimes.delete(path); });
  }

  // ---- 草稿标签----
  let draftSeq = 1;
  /** 会话恢复的草稿序号取历史最大续排：重启后计数不能归 1，
    *  否则 Ctrl+N 生成 draft://1 会撞号激活恢复的同号草稿（open 按 path 去重，新草稿被吞）。 */
  function bumpDraftSeqFromStore(): void {
    for (const t of store.tabs) {
      if (t.path.startsWith('draft://') && typeof t.draftContent === 'string') {
        draftContent.set(t.path, t.draftContent);
        dirtyPaths.set(t.path, true);
      }
      const m = /^draft:\/\/(\d+)$/.exec(t.path);
      if (m) draftSeq = Math.max(draftSeq, Number(m[1]) + 1);
    }
  }
  function newDraft(content = ''): void {
    if (!localRoot && settings.newDocDirAsRoot && settings.newDocSaveDir) {
      void openPath(settings.newDocSaveDir, undefined, true);
    }
    const path = `draft://${draftSeq++}`;
    modeMap.set(path, 'edit');
    draftContent.set(path, content);
    store.open({ path, route: 'text', language: null, scroll: 0 });
    render();
    // 新建文本后自动聚焦编辑器，落笔即可输入。
    // 编辑器异步挂载，rAF 轮询最长 1.2s，挂载即聚焦（CM 的 contentDOM 可直接 focus）。
    const t0 = performance.now();
    const focusDraft = (): void => {
      const el = document.querySelector('.editor-col .cm-content') as HTMLElement | null;
      if (el && el.offsetParent !== null) {
        el.focus();
        return;
      }
      if (performance.now() - t0 < 1200) requestAnimationFrame(focusDraft);
    };
    requestAnimationFrame(focusDraft);
  }
  const draftContent = documents.drafts;

  function captureDrafts(session: SessionState): SessionState {
    for (const tab of session.tabs) {
      if (!tab.path.startsWith('draft://')) continue;
      const rich = documents.getMarkdownContent(tab.path);
      // 草稿正文取当前权威内容：统一 PM 面经 kernel 取，活动 CM 编辑面取其编辑器状态
      //（源码与即时渲染两种形态都取实时正文，否则即时渲染里写的正文进会话的是旧值）
      const live = currentViewKey.split('#')[0] === tab.path && currentView instanceof vm.EditView ? currentView.view : null;
      const content = rich?.kind === 'rich' ? rich.kernel.getMarkdown()
        : live ? live.state.doc.toString() : draftContent.get(tab.path) ?? tab.draftContent ?? '';
      draftContent.set(tab.path, content);
      tab.draftContent = content;
    }
    return session;
  }

  // ---- 脏标签关闭确认（ADR 012；任何脏标签——含非激活——都必须经确认，保存成功才允许关） ----

  /** 外链交系统浏览器（应用进程零网络，仅放行 http/https/mailto 协议交 OS 默认处理器） */
  function openExternalUrl(url: string): void {
    const trimmed = url.trim();
    if (!/^(?:https?|mailto):/i.test(trimmed)) return;
    void openUrl(trimmed).catch(err => flash($tf('err.openUrlFail', errorText(err))));
  }

  // ---- 图床（ADR 016：应用零网络的唯一例外；未启用时零入口零连接） ----
  // 上传器会话级单例（同内容去重 + ≤2 并发队列）；出网仅 s3PutObject 一处注入。
  // 图床件随视图懒加载（imagehost 引 CM）；设置启用或编辑面挂载时补载，未加载前按零启用处理。
  let uploadActive = 0; // 「上传中…」状态格计数（重入安全：finally 递减）
   // ---- image-ingest：ctx 注入的活绑定（状态经 getter/setter；提升的函数与先前已初始化的 const 用简写） ----
  const imageIngest = createImageIngest({
    activeTab, documents, ensureImagehost, modeOf, openImageHost, renderStatus,
    get EditView() { return vm.EditView; },
    get bytesToBase64() { return vm.bytesToBase64; },
    get currentMarkdown() { return currentMarkdown; },
    get currentView() { return currentView; },
    get ihEnabled() { return ihEnabled; },
    get mimeOfPath() { return vm.mimeOfPath; },
    get settings() { return settings; },
    get uploadActive() { return uploadActive; }, set uploadActive(value) { uploadActive = value; },
  });
  function mdEditableContext(t: TabState | null): boolean { return imageIngest.mdEditableContext(t); }
  function mdImageIngestContext(t: TabState | null): boolean { return imageIngest.mdImageIngestContext(t); }
  async function uploadForUrl(bytes: Uint8Array, mime: string, name: string): Promise<string | null> { return imageIngest.uploadForUrl(bytes, mime, name); }
  async function ingestPmImageSources(t: TabState, view: MarkdownEditorView, sources: Array<{ bytes: Uint8Array; mime: string; name: string }>, requestedPos?: number): Promise<void> { return imageIngest.ingestPmImageSources(t, view, sources, requestedPos); }
  function resolvePmImageDisplay(t: TabState, src: string): string | null | Promise<string | null> { return imageIngest.resolvePmImageDisplay(t, src); }
  async function readPmImageSource(t: TabState, node: MarkdownNode): Promise<{ bytes: Uint8Array; mime: string; name: string }> { return imageIngest.readPmImageSource(t, node); }
  async function ingestImageBytes(t: TabState, load: () => Promise<Array<{ bytes: Uint8Array; mime: string; name: string }>>): Promise<void> { return imageIngest.ingestImageBytes(t, load); }
  async function rewriteLocalRef(t: TabState, ref: string, preferFrom?: number): Promise<void> { return imageIngest.rewriteLocalRef(t, ref, preferFrom); }
  function localImageRefAt(view: EditorView): { ref: string; from: number } | null { return imageIngest.localImageRefAt(view); }
  async function rgbaToPng(rgba: Uint8Array, width: number, height: number): Promise<Uint8Array | null> { return imageIngest.rgbaToPng(rgba, width, height); }
  function dropImagesIntoMd(paths: string[]): boolean { return imageIngest.dropImagesIntoMd(paths); }
  function hideDropOverlay(): void { return imageIngest.hideDropOverlay(); }
  function showDropOverlay(): void { return imageIngest.showDropOverlay(); }
 const ihEnabled = (): boolean => {
    if (vm.imagehostMod) return vm.imagehostMod.imageHostEnabled(settings as Record<string, unknown>);
    // 模块未加载 = 零启用语义（零加载）；设置已启用则补载，下次调用起恢复精确判定
    if ((settings as Record<string, unknown>).imageHostEnabled === true) void ensureImagehost();
    return false;
  };

  /** 关闭守卫：脏标签弹三键，确认回调**按 path 重解索引**
    *  （对话框打开期间标签数组可能变动，捕获期数值索引会关错标签）。
   *  after：确认关闭成功后的续关链（「关闭全部」依赖它继续收下一个脏标签）。 */
  function closeTabGuarded(i: number, after?: () => void): Promise<boolean> { return fileOps.closeTabGuarded(i, after); }

  // ---- 另存为（返回落盘目标路径，null = 取消/失败；脏关闭守卫依赖其真假语义） ----
async function saveTextAs(content: string, defaultName: string, encoding = 'UTF-8', sourcePath = activeTab()?.path,
  /** ）：UTF-8 副本语义——目标不得指向原文件（同目标拒绝并提示，原字节不动）。 */
  forbidSource = false): Promise<string | null> {
    return fileOps.saveTextAs(content, defaultName, encoding, sourcePath, forbidSource);
  }

  /** 草稿另存默认文件名（反馈）：与标签「文本 N / Text N」同源同号、随界面语言——
   *  中文 文本1.md、英文 Text1.md，不再是写死的 untitled。 */
  function draftSaveName(draftPath: string, ext: string): string {
    return `${$tf('draft.saveName', draftPath.slice(8))}.${ext}`;
  }

  /** 草稿另存（-）：落盘成功后标签关联新文件——弃草稿态（内容/快照/脏标），
   *  走标准 openPath（语言检测/路由判定/最近列表/树定位全部复用既有单一判决），再关草稿标签。
    *  另存成功后标签必须换为新路径并转净，否则标签恒 draft:// 恒脏，后续 Ctrl+S/关闭反复弹另存框。
   *  其它脏目标在写盘前阻止；异步写盘/打开期间的新编辑仍属于原草稿。 */
  async function saveDraftAs(content: string, draftPath: string): Promise<void> { return fileOps.saveDraftAs(content, draftPath); }

  // ---- 视图渲染 ----
  // 挂载世代 / 切换锚 / 重载文本 / 挂载意图 / 模式锁由 view-router 自持（见该模块头注释），这里经 viewRouter 只读访问。
  /** 脏缓冲落盘守卫（ADR 012 v2）：视图销毁/切换前处理未保存内容，防静默丢失。返回是否已不脏。
   *  - explicit=true（关闭守卫等"必须落盘"路径）：真实写盘（失败保留标签）。
   *  - explicit=false（切模式/切标签的自动路径）：autoSaveTarget='sidecar'（出厂）时只写
   *    恢复快照旁路（内存 pending + recovery/ 盘），原文件不动——重挂时按快照还原并保持脏标；
   *    ='file' 时维持旧行为直写。
   *  判定一律基于「视图自身的 path + 该标签是否仍在 store」；标签已关闭 = 关闭守卫已决策。 */
  async function saveRichMarkdown(path: string): Promise<boolean> { return fileOps.saveRichMarkdown(path); }

  async function saveCsvView(view: InstanceType<typeof vm.CsvView>, path: string): Promise<boolean> { return fileOps.saveCsvView(view, path); }
  async function exportMarkdown(kind: 'docx' | 'pdf'): Promise<boolean> { return fileOps.exportMarkdown(kind); }

  async function saveDirtyIfAny(explicit: boolean): Promise<boolean> { return fileOps.saveDirtyIfAny(explicit); }

  /** 非激活/独立预览中的 Markdown 仍可从驻留缓冲保存；失败保持脏标。 */
  async function saveBufferedTab(path: string): Promise<boolean> { return fileOps.saveBufferedTab(path); }

  /** 返回当前会话的共享已读基线；noteLoaded 在保存或读取成功后原地更新。 */
  function diskBaseline(path: string): DiskBaseline | null {
    return documents.loadedDiskBaselineOf(path);
  }

  /** 保存成功后的统一收口：刷新 mtime 基线（防 2s 轮询把自己保存当外部修改而重挂视图）+
   *  清除该路径的崩溃恢复快照（转净即弃，ADR 012 v2）。
   *  唯一触发点是 EditView 的 save() 成功回调 onSaved（写盘发生在视图内，
   *  收口就只能挂在那儿），shell 侧不按调用点补调——只在脏缓冲守卫这一条路上补，会漏掉
   *  编辑态 Ctrl+S（CM 键位 Mod-s）与即时渲染的 Ctrl+S（host 键位）两条主路径。 */
  function noteSaved(path: string, stat?: { len: number; modifiedMs: number }, clean = true, session = documents.get(path)): void {
    if (!session || !documents.isCurrent(session) || session.path !== path) return;
    documents.bumpSaveEpoch(path);
    if (!isRealFilePath(path)) return;
    textOpenMemoInvalidate(path);
    // text_save 的回执对应写入内容，稍后 stat 可能已探到外部覆盖。
    if (stat) noteLoaded(path, stat);
    deletedPaths.delete(path);
    // 保存收口解除外部修改冲突状态；带 stat 时 noteLoaded→recordLoaded 已复位，这里兜住无 stat 的调用
    if (!stat) documents.externalState(path).status = 'idle';
    removeConflictBar(path);
    renderStatus();
    renderTabs();
    if (clean && dirtyPaths.get(path) !== true) {
      recoveryPending.delete(path);
      void recoveryDiscard([path]).catch(() => void 0);
    }
  }

  /** 保存指定脏标签（关闭守卫用）；草稿走另存为。返回是否可以安全关闭。 */
  async function saveDirtyTab(path: string): Promise<boolean> { return fileOps.saveDirtyTab(path); }

  const viewRouter = createMountView({
    applyHlOverride, currentEncoding, diskBaseline, editViewMenu, ensureFileMeta, ingestPmImageSources,
    isMarkdownRenderMode, menu, noteSaved, openExternalUrl, openPath, readPmImageSource,
    renderStatus, replaceViaSource, resolvePmImageDisplay, saveDraftAs, saveTextAs,
    schedulePmOutline, settingsSave, scheduleStatusRender, setMode, setTabDirty, syncPmOutlineCurrent, textViewMenu, toggleMode,
    scheduleViewCommandsRefresh, updateOutlineCur, uploadForUrl,
    reconcileRail, syncRail,
    destroyParked, discardedBuffers, mountView, parkedViews,
    detachMarkerScroll, updateMarkers,
    get markerOverlay() { return markerOverlay; }, set markerOverlay(value) { markerOverlay = value; },
    activity: viewActivity,
    editMarkdownLink: initial => linkDialog(initial),
    insertMarkdownTable: () => insertTableDialog(),
    // 「列编号」弹窗：行数与预览文本取自源码编辑面自己（预览与实际写入同一套格式化）
    columnNumberingDialog: source => columnNumberingDialog({
      rows: source.columnRectSize()?.lines ?? 0,
      format: options => source.columnNumberingPreview(options, 4),
    }),
    markdownKernels,
    csvViewMenu: (actions, x, y) => menuUi.csvViewMenu(actions, x, y),
    markdownSurfaceMenu: (surface, hit, x, y) => menuUi.markdownSurfaceMenu(surface, hit, x, y),
    runAction: id => { reg.run(id); },
    saveDirtyIfAny,
    get CompareView() { return vm.CompareView; }, set CompareView(value) { vm.CompareView = value; },
    get CsvView() { return vm.CsvView; }, set CsvView(value) { vm.CsvView = value; },
    get EDIT_LIMIT() { return vm.EDIT_LIMIT; }, set EDIT_LIMIT(value) { vm.EDIT_LIMIT = value; },
    get EditView() { return vm.EditView; }, set EditView(value) { vm.EditView = value; },
    get ImageView() { return vm.ImageView; }, set ImageView(value) { vm.ImageView = value; },
    get TextView() { return vm.TextView; }, set TextView(value) { vm.TextView = value; },
    get applyFontSize() { return applyFontSize; },
    get cmpStatus() { return cmpStatus; }, set cmpStatus(value) { cmpStatus = value; },
    get cmpView() { return cmpView; }, set cmpView(value) { cmpView = value; },
    get conflictCompareText() { return conflictCompareText; },
    get compareLabels() { return compareLabels; },
    get csvDelimiters() { return csvDelimiters; },
    get currentMarkdown() { return currentMarkdown; }, set currentMarkdown(value) { currentMarkdown = value; },
    get currentView() { return currentView; }, set currentView(value) { currentView = value; },
    get currentViewKey() { return currentViewKey; }, set currentViewKey(value) { currentViewKey = value; },
    get dirtyPaths() { return dirtyPaths; },
    get documents() { return documents; },
    get draftContent() { return draftContent; },
    get editStatus() { return editStatus; }, set editStatus(value) { editStatus = value; },
    get editorBuffers() { return editorBuffers; },
    get encodingByPath() { return encodingByPath; },
    get fileSizes() { return fileSizes; },
    get hlOverride() { return hlOverride; },
    get loadCompare() { return loadCompare; },
    get loadPdf() { return loadPdf; },
    get snapshotEditorBufferState() { return vm.snapshotEditorBufferState; },
    get loadCsv() { return loadCsv; },
    get loadEdit() { return loadEdit; },
    get loadImage() { return loadImage; },
    get loadRichDocx() { return loadRichDocx; },
    get loadPptx() { return loadPptx; },
    get loadProse() { return loadProse; },
    get PptxView() { return vm.PptxView; }, set PptxView(value) { vm.PptxView = value; },
    get loadTextView() { return loadTextView; },
    get markdownProfiles() { return markdownProfiles; },
    get markdownSaves() { return markdownSaves; },
    get modeOf() { return modeOf; },
    get recoveryPending() { return recoveryPending; },
    get refreshViewCommands() { return refreshViewCommands; },
    get scheduleSave() { return scheduleSave; },
    get settings() { return settings; }, set settings(value) { settings = value; },
    get sidebarCtl() { return sidebarCtl; }, set sidebarCtl(value) { sidebarCtl = value; },
    get store() { return store; },
    get tabLock() { return tabLock; },
    get viewStatus() { return viewStatus; }, set viewStatus(value) { viewStatus = value; },
    get viewarea() { return viewarea; },
    get wrapMap() { return wrapMap; },
    get xlsxRecordProvider() { return vm.xlsxRecordProvider; }, set xlsxRecordProvider(value) { vm.xlsxRecordProvider = value; },
    get RichDocxView() { return vm.RichDocxView; },
    get writeSnapshot() { return writeSnapshot; },
  });
  store.onClosed = path => viewRouter.forgetWorkbook(path);

  function maybeRenderView(): void { return viewRouter.maybeRenderView(); }
  function destroyView(): void { return viewRouter.destroyView(); }
  async function mountView(tab: TabState, mode: ViewMode, seq = viewRouter.mountEpoch.value): Promise<void> { return viewRouter.mountView(tab, mode, seq); }

  async function currentEncoding(path: string): Promise<string> {
    if (path.startsWith('draft://')) return 'UTF-8';
    const session = documents.ensure(path);
    const cached = encodingByPath.get(path);
    if (cached) return cached;
    try {
      const enc = (await textOpen(path)).encoding.name;
      if (documents.isCurrent(session)) encodingByPath.set(session.path, enc);
      return enc;
    } catch {
      const fallback = encodingByPath.get(path);
      if (fallback) return fallback;
      throw new Error($t('save.unknownEncoding'));
    }
  }

  // enterEditMode/键入即编辑/查看态「进入编辑」入口已随双模式删除：
  // ≤10MB 打开即编辑面，>10MB 流式查看面无任何编辑入口（工具栏/菜单/右键/快捷键同删）。

  // ---- 列标记覆盖层+ 列标尺 ----

  // ---- 标签栏（卡片标签：拖拽排序/中键关/右键 QoL） ----
  let dragTabIndex = -1;
      const statusUi = createStatusbar({
    buildStatusbar, closeTabGuarded, mdModeMenuItems, menu, modeCellAnchor, onLangCellClick, onModeCellClick,
    popupAbove, renderStatus, saveDirtyTab, saveTextAs, scheduleBufferOutline, setEncoding, setMode, toggleFollow,
    toggleMode,
get EDIT_LIMIT() { return vm.EDIT_LIMIT; }, set EDIT_LIMIT(value) { vm.EDIT_LIMIT = value; },
    get ENCODING_CYCLE() { return ENC_TARGETS; },
    get EditView() { return vm.EditView; }, set EditView(value) { vm.EditView = value; },
    get HIGHLIGHT_LANGS() { return vm.HIGHLIGHT_LANGS; }, set HIGHLIGHT_LANGS(value) { vm.HIGHLIGHT_LANGS = value; },
    get TextView() { return vm.TextView; }, set TextView(value) { vm.TextView = value; },
    get activeTab() { return activeTab; },
    /** 状态栏的按帧渲染并入活动滚动容器的帧分发者。 */
    requestFrame: () => scrollFrames.request(),
    /** 当前活动实例（状态栏按结构能力读取，不认具体视图类）。 */
    activeInstance: () => viewActivity.current?.instance ?? null,
    markdownStats,
    get cmpStatus() { return cmpStatus; }, set cmpStatus(value) { cmpStatus = value; },
    get currentMarkdown() { return currentMarkdown; }, set currentMarkdown(value) { currentMarkdown = value; },
    get currentView() { return currentView; }, set currentView(value) { currentView = value; },
    get currentViewKey() { return currentViewKey; }, set currentViewKey(value) { currentViewKey = value; },
    get deletedPaths() { return deletedPaths; },
    get dirtyPaths() { return dirtyPaths; },
    get documents() { return documents; },
    get editStatus() { return editStatus; }, set editStatus(value) { editStatus = value; },
    get editorBuffers() { return editorBuffers; },
    get encodingByPath() { return encodingByPath; },
    get fileBinary() { return fileBinary; },
    get fileMtimes() { return fileMtimes; },
    get fileReadonly() { return fileReadonly; },
    get fileSizes() { return fileSizes; },
    get fmtDate() { return fmtDate; },
    get hintOf() { return hintOf; },
    get hlOverride() { return hlOverride; },
    get keepConflictEdits() { return keepConflictEdits; },
    get lastColumnMode() { return lastColumnMode; }, set lastColumnMode(value) { lastColumnMode = value; },
    get modeMap() { return modeMap; },
    get modeOf() { return modeOf; },
    get nlConvertSave() { return nlConvertSave; },
    get recoveryPending() { return recoveryPending; },
    get refreshViewCommands() { return refreshViewCommands; },
    get reloadActiveTab() { return reloadActiveTab; },
    get reloadConflicting() { return reloadConflicting; },
    get render() { return render; },
    get sbLayoutKey() { return sbLayoutKey; }, set sbLayoutKey(value) { sbLayoutKey = value; },
    get sbSync() { return sbSync; }, set sbSync(value) { sbSync = value; },
    get settings() { return settings; }, set settings(value) { settings = value; },
    get shellBridge() { return shellBridge; },
    get statusHintEl() { return statusHintEl; }, set statusHintEl(value) { statusHintEl = value; },
    get statusRenderQueued() { return statusRenderQueued; }, set statusRenderQueued(value) { statusRenderQueued = value; },
    get statusbar() { return statusbar; },
    get store() { return store; },
    get tabLock() { return tabLock; },
    get uploadActive() { return uploadActive; }, set uploadActive(value) { uploadActive = value; },
    get viewStatus() { return viewStatus; }, set viewStatus(value) { viewStatus = value; },
    get wysiwygEligible() { return wysiwygEligible; },
  });
  const tabUi = createTabbar({
    closeTabGuarded, menu, pathMenuItems, promptRename, refreshTabbarChrome, refreshTitlebar, renderTabs, tabMenu,
    get deletedPaths() { return deletedPaths; },
    get dirtyPaths() { return dirtyPaths; },
    get dragTabIndex() { return dragTabIndex; }, set dragTabIndex(value) { dragTabIndex = value; },
    get fileMtimes() { return fileMtimes; },
    get fileReadonly() { return fileReadonly; },
    get fileSizes() { return fileSizes; },
    get fmtDate() { return fmtDate; },
    get openCompare() { return openCompare; },
    get openNlConvertDialog() { return openNlConvertDialog; },
    get store() { return store; },
    get tabbar() { return tabbar; },
  });
  const menuUi = createShellMenus({
    get reg() { return reg; },
    closeTabsForDeletedPath, createIn, lineBatchMenuItems, localImageRefAt, mdModeMenuItems, menu, modeMap, openPath,
    pathMenuItems, promptCreate, promptRename, rebuildTree, renderStatus, renderTabs, rewriteLocalRef, runSourceMdFormat,
    setMode, trashTreePath, withEdit,
get EDIT_LIMIT() { return vm.EDIT_LIMIT; }, set EDIT_LIMIT(value) { vm.EDIT_LIMIT = value; },
    get EditView() { return vm.EditView; }, set EditView(value) { vm.EditView = value; },
    get MD_BLOCK_COMMANDS() { return vm.MD_BLOCK_COMMANDS; }, set MD_BLOCK_COMMANDS(value) { vm.MD_BLOCK_COMMANDS = value; },
    get MD_INLINE_COMMANDS() { return vm.MD_INLINE_COMMANDS; }, set MD_INLINE_COMMANDS(value) { vm.MD_INLINE_COMMANDS = value; },
    get ensureMdCommands() { return ensureMdCommands; },
    get TextView() { return vm.TextView; }, set TextView(value) { vm.TextView = value; },
    get activeTab() { return activeTab; },
    get currentView() { return currentView; }, set currentView(value) { currentView = value; },
    get deletedPaths() { return deletedPaths; },
    get dirtyPaths() { return dirtyPaths; },
    get editMarkdownLink() { return vm.editMarkdownLink; }, set editMarkdownLink(value) { vm.editMarkdownLink = value; },
    get ensurePanels() { return ensurePanels; },
    get fileSizes() { return fileSizes; },
    get hlOverride() { return hlOverride; },
    get homeDirCached() { return homeDirCached; }, set homeDirCached(value) { homeDirCached = value; },
    get ihEnabled() { return ihEnabled; },
    get localRoot() { return localRoot; }, set localRoot(value) { localRoot = value; },
    get settings() { return settings; },
    get modeOf() { return modeOf; },
    get mountEpoch() { return viewRouter.mountEpoch; },
    get openCompare() { return openCompare; },
    get runMdFormat() { return vm.runMdFormat; }, set runMdFormat(value) { vm.runMdFormat = value; },
    get store() { return store; },
    get tree() { return tree; }, set tree(value) { tree = value; },
    get wysiwygEligible() { return wysiwygEligible; },
  });

  function setTabDirty(path: string, dirty: boolean): void { tabUi.setTabDirty(path, dirty); syncDirtyFlag(); }

  // 溢出下拉按钮可见性 + 活动标签滚入视口
  function refreshTabbarChrome(): void { return tabUi.refreshTabbarChrome(); }

  function renderTabs(): void { return tabUi.renderTabs(); }

  // ---- 上下文菜单（支持子菜单：编辑右键"列操作 ▸"等） ----
    function menu(items: CtxMenuItem[], x: number, y: number): HTMLElement { return openContextMenu(items, x, y); }

  statusbar.addEventListener('contextmenu', e => {
    e.preventDefault();
    menu(['view.invisible', 'view.minimap'].map(id => {
      const def = reg.get(id)!;
      return [(def.checked?.() ? '✓ ' : '') + $t(def.label), def.enabled?.() === false ? null : () => reg.run(id)] as CtxMenuItem;
    }), e.clientX, e.clientY);
  });

  /** Markdown 三形态菜单：状态栏模式格的弹出菜单（不可用项置灰并说明原因）。 */
  function mdModeMenuItems(tab: TabState): [string, (() => void) | null][] { return menuUi.mdModeMenuItems(tab); }

  /** 流式查看面右键菜单：复制 / 矩形复制 / 查找 / 跳行（不可编辑，无替换与列模式入口）；路径操作归标签右键。 */
  function textViewMenu(tab: TabState, x: number, y: number): void { return menuUi.textViewMenu(tab, x, y); }

  /** 行批处理 ▸（编辑面右键；只读态各项禁灰）。 */
  function lineBatchMenuItems(writable = true): [string, (() => void) | null][] { return menuUi.lineBatchMenuItems(writable); }

  function runSourceMdFormat(v: EditViewT, cmd: MdFormatCmd): void { return menuUi.runSourceMdFormat(v, cmd); }

  /** 源码编辑面右键菜单：纯粹的文本 / 代码编辑菜单（适用时含列操作与行批处理；只读态改写项禁灰）。 */
  function editViewMenu(tab: TabState, x: number, y: number): void { return menuUi.editViewMenu(tab, x, y); }

  /** 应用该路径手动指定的高亮语言（挂载后调用；'auto' 缺省无需处理） */
  function applyHlOverride(tv: TextViewT, path: string): void { return menuUi.applyHlOverride(tv, path); }

  /** 渲染预览发起替换：切源码形态，编辑面就位后展开替换行（Ctrl+H 与查找栏「▸」共用） */
  function replaceViaSource(tab: TabState, seed: string): void { return menuUi.replaceViaSource(tab, seed); }

  /**
   * 编辑类动作统一入口：编辑面直接执行；IR 态交 IR 内建（不跨形态）。
   * irAction=null 表示该动作在 IR 下不适用（如粘贴交浏览器原生）。
   * IR 里按 Ctrl+Z 不得把即时渲染标签切到源码编辑态（切换需过确认框）。
   * 无「查看态自动进编辑」兜底——流式查看面（>10MB）本就不可编辑，落到此分支即静默不执行；
   * 统一 PM 面没有 CM 实例（currentView 为空）：编辑类动作由 PM 内核自己的键位与事务过滤承载，不经这里派发。
   */
  function withEdit(fn: (v: EditViewT) => void): void { return menuUi.withEdit(fn); }

  function pathMenuItems(path: string): Array<[string, () => void]> { return menuUi.pathMenuItems(path); }

  function tabMenu(path: string, index: number, x: number, y: number): void { return tabUi.tabMenu(path, index, x, y); }

  /** 树右键 —— 新建/重命名轻量管理（新建文件带格式下拉）+ 通用文件操作 */
  function promptCreate(dir: string, isDir: boolean): void { return menuUi.promptCreate(dir, isDir); }

  /** 新建落盘（文件名缺所选格式扩展名时补上——已带任一扩展名则尊重用户输入不覆盖）；
   *  文件建完即打开（按扩展名路由视图），文件夹只建不开。 */
  function createIn(dir: string, name: string | null, format: string, isDir: boolean): void { return menuUi.createIn(dir, name, format, isDir); }

  /** 文件树可改目录（prefix=true，迁移其下已打开文件）。标签只改这一个文件。 */
  function promptRename(path: string, prefix: boolean): void { return fileOps.promptRename(path, prefix); }

  /** 磁盘改名已经成功后才迁移。单文件不碰子路径；扩展名变化且未锁路由时才重挂。 */
  function finishRename(path: string, target: string, prefix: boolean, movedLiveView = false): void { return fileOps.finishRename(path, target, prefix, movedLiveView); }

  /** 与打开文件同一套扩展名规则，只看文件名，不读内容。 */
  function routeForRenamedPath(next: string): { route: TabState['route']; language: string | null } {
    const name = next.split(/[\\/]/).pop()?.toLowerCase() ?? '';
    const ext = name.includes('.') ? name.split('.').pop()! : '';
    if (['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'svg'].includes(ext)) {
      return { route: 'image', language: ext === 'svg' ? 'XML' : null };
    }
    if (ext === 'pdf') return { route: 'pdf', language: 'Pdf' };
    if (['docx', 'docm', 'dotx', 'dotm'].includes(ext)) return { route: 'rich', language: 'Docx' };
    if (['pptx', 'dps'].includes(ext)) return { route: 'slides', language: 'Pptx' };
    if (['doc', 'odt', 'wps'].includes(ext)) return { route: 'prose', language: 'Docx' };
    const language: Record<string, string> = {
      odt: 'Docx', wps: 'Docx', doc: 'Docx', pptx: 'Pptx', dps: 'Pptx',
      xlsx: 'Xlsx', xlsm: 'Xlsx', xltx: 'Xlsx', xltm: 'Xlsx', xlam: 'Xlsx', xls: 'Xlsx', xlsb: 'Xlsx', ods: 'Xlsx', et: 'Xlsx',
      js: 'JavaScript', mjs: 'JavaScript', cjs: 'JavaScript', jsx: 'JavaScript',
      ts: 'TypeScript', tsx: 'TypeScript', md: 'Markdown', markdown: 'Markdown',
      yml: 'YAML', yaml: 'YAML', xml: 'XML', xsl: 'XML', xslt: 'XML', svg: 'XML', plist: 'XML',
      html: 'HTML', htm: 'HTML', css: 'CSS', csv: 'CSV', tsv: 'TSV', json: 'JSON', jsonc: 'JSON',
      c: 'C', h: 'C', cpp: 'C++', cc: 'C++', cxx: 'C++', hpp: 'C++', hh: 'C++', hxx: 'C++',
      py: 'Python', pyw: 'Python', rs: 'Rust', go: 'Go', java: 'Java', sql: 'SQL',
      sh: 'Shell', bash: 'Shell', zsh: 'Shell', bat: 'Batch', cmd: 'Batch',
      ps1: 'PowerShell', psm1: 'PowerShell',
      ini: 'Config', toml: 'Config', cfg: 'Config', conf: 'Config', properties: 'Config',
      txt: 'Text', text: 'Text', log: 'Log',
    };
    return { route: 'text', language: language[ext] ?? null };
  }

  /** 删除路径（文件或目录）后处置对应标签：净标签同步关闭；
   *  脏标签保留并标「已删除」——内容仅存在于缓冲，静默关闭即数据丢失，交用户经
   *  状态栏删除格另存恢复或三键守卫处置。 */
  function closeTabsForDeletedPath(path: string): void { return menuUi.closeTabsForDeletedPath(path); }

  function trashTreePath(path: string): void { return menuUi.trashTreePath(path); }

  function treeMenu(path: string, x: number, y: number, sel?: string[]): void { return menuUi.treeMenu(path, x, y, sel); }

  /** 目录行右键（新建文件/文件夹/重命名 + 定位/系统打开） */
  function treeDirMenu(path: string, x: number, y: number): void { return menuUi.treeDirMenu(path, x, y); }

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
    getText: () => (currentView instanceof vm.EditView ? currentView.getContent() : null),
    revision: () => {
      const source = currentView instanceof vm.EditView ? currentView : null;
      const path = source ? activeTab()?.path ?? '' : '';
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
    const tab = activeTab();
    if (!tab || tab.route !== 'text' || tab.language !== 'Markdown') return null;
    const surface = currentMarkdown;
    if (surface?.path === tab.path) return typeof surface.wordStats === 'function' ? surface.wordStats() : null;
    return currentView instanceof vm.EditView ? sourceStats.stats() : null;
  }

  function popupAbove(anchor: HTMLElement, items: CtxMenuItem[]): void { return statusUi.popupAbove(anchor, items); }

  // Pass 1：onStatus 高频上报（每次按键/选区变化）经 rAF 合并——同帧多次上报只渲一次；
  // 直接调用的 renderStatus（保存收口/设置变更等）保持同步语义不变（状态栏有同步读取方）。
  // 测试桥（__zieditTest）环境改用微任务——jsdom 的 rAF 定时器不被测试 settle 微任务链驱动。
  let statusRenderQueued = false;
  let lastColumnMode = false;
  function scheduleStatusRender(): void { return statusUi.scheduleStatusRender(); }
  /** 编辑态变化后刷新工具栏与菜单，并入状态栏的同一帧（一帧至多一次）。撤销 / 重做 / 加粗这类按钮的
   *  可用与点亮态读的是编辑内核的当前状态；只在挂载、切标签时刷新的话，键入之后「撤销」会一直停在挂载
   *  那一刻的置灰态（点击其实仍生效，但按钮显示与置灰原因文案都是错的）。 */
  let commandsDirty = false;
  function scheduleViewCommandsRefresh(): void { commandsDirty = true; scrollFrames.request(); }

  function renderStatus(frame?: ScrollFrameSnapshot): void { return statusUi.renderStatus(frame); }

  function buildStatusbar(): void { return statusUi.buildStatusbar(); }

  // ---- 滚动帧的消费者----
  // 一帧内用同一份快照写完三处：状态栏位置/标题、大纲当前项、右轨；各自不再重复读取标题几何。
  scrollFrames.subscribe(snapshot => {
    const md = currentMarkdown;
    const tab = activeTab();
    const pmActive = !!md && !!tab && md.path === tab.path;
    // 几何来源缺失的瞬时（或替身未提供整帧入口）时仍只读一次标题：状态栏与大纲共用同一结果。
    const heading = snapshot.heading >= 0 || !pmActive ? snapshot.heading : md!.currentHeadingIndex();
    statusUi.renderStatus({ ...snapshot, heading });
    if (pmActive && sidebarCtl?.isOutlineShown()) updateOutlineCur(heading + 1);
    railHost.syncNow();
    if (commandsDirty) { commandsDirty = false; refreshViewCommands(); }
  });

  /** 状态栏语言格点击：弹出全部支持的高亮语言 */
  function onLangCellClick(e: MouseEvent): void { return statusUi.onLangCellClick(e); }

  function onModeCellClick(e?: MouseEvent): void { return statusUi.onModeCellClick(e); }

  /** 无事件时（菜单动作触发）贴状态栏左侧弹出 */
  function modeCellAnchor(): HTMLElement { return statusUi.modeCellAnchor(); }

  /** CSV 源码/表格两态互切（再次点击回源码——≤10MB 即编辑面，>10MB 流式查看面） */
  function toggleMode(m: 'csv'): void { return statusUi.toggleMode(m); }

  /** 切换编码（手动覆盖仅本标签）。
   *  TextView 内建重读（view.ts setEncoding 清缓存重取）；EditView 无重读能力——
   *  经「哨兵重挂」整读（挂载走 currentEncoding → encodingByPath），脏缓冲先确认丢弃（与 F5 同语义）。 */
  function setEncoding(next: string): void { return statusUi.setEncoding(next); }

  function toggleFollow(): void { return statusUi.toggleFollow(); }

  // ---- 动作注册表（菜单/工具栏/命令面板/快捷键同源） ----
    const { reg, openCompare, deletedPaths, captureReloadTarget, externalChanges, noteLoaded, keepRecoveryOnReload, removeConflictBar, syncConflictBars, keepConflictEdits, reloadConflicting, checkExternal, reloadActiveTab, syncMdFontSize, applyFontSize, registerLocalFont, applyEditorFontOverride, applyLineHlOverride, importLocalFont, nlConvertSave, openNlConvertDialog } = createActionRegistry({
    activity: viewActivity,
    applyRulerVisible, updateMarkers, hasRulerTarget: () => viewActivity.current?.providers.ruler?.target != null,
    closeAllTabs, closeTabGuarded, currentEncoding, ingestImageBytes,
    mdImageIngestContext, newDraft, openAboutDialog, openBackupDirectory, openFontPopover, openImageHost,
    openNormalizeDialog, openPath, openSettings, paletteFileSource, popupAbove,
    renderStatus, renderTabs, reopenClosedTab, replaceViaSource, rgbaToPng, runSourceMdFormat,
    saveCsvView, saveDraftAs, saveRichMarkdown, saveTextAs, setMode, toggleMode, withEdit,
    promptCreate, rebuildTree,
    get CompareView() { return vm.CompareView; }, set CompareView(value) { vm.CompareView = value; },
    get CsvView() { return vm.CsvView; }, set CsvView(value) { vm.CsvView = value; },
    get EDIT_LIMIT() { return vm.EDIT_LIMIT; }, set EDIT_LIMIT(value) { vm.EDIT_LIMIT = value; },
    get EditView() { return vm.EditView; }, set EditView(value) { vm.EditView = value; },
    get ImageView() { return vm.ImageView; }, set ImageView(value) { vm.ImageView = value; },
    get RichDocxView() { return vm.RichDocxView; }, set RichDocxView(value) { vm.RichDocxView = value; },
    get PptxView() { return vm.PptxView; }, set PptxView(value) { vm.PptxView = value; },
    get TextView() { return vm.TextView; }, set TextView(value) { vm.TextView = value; },
    get activeName() { return activeName; },
    get activeTab() { return activeTab; },
    get cmpView() { return cmpView; }, set cmpView(value) { cmpView = value; },
    get conflictBars() { return conflictBars; },
    get conflictCompareText() { return conflictCompareText; },
    get compareLabels() { return compareLabels; },
    get conflictSlot() { return conflictSlot; },
    get csvDelimiters() { return csvDelimiters; },
    get currentMarkdown() { return currentMarkdown; }, set currentMarkdown(value) { currentMarkdown = value; },
    get currentView() { return currentView; }, set currentView(value) { currentView = value; },
    get dirtyPaths() { return dirtyPaths; },
    get documents() { return documents; },
    get editStatus() { return editStatus; }, set editStatus(value) { editStatus = value; },
    get editorBuffers() { return editorBuffers; },
    get encodingByPath() { return encodingByPath; },
    get ensurePanels() { return ensurePanels; },
    get fileMtimes() { return fileMtimes; },
    get fileOps() { return fileOps; },
    get fileSizes() { return fileSizes; },
    get homeDirCached() { return homeDirCached; }, set homeDirCached(value) { homeDirCached = value; },
    get isWordOoxmlPath() { return isWordOoxmlPath; },
    get localRoot() { return localRoot; }, set localRoot(value) { localRoot = value; },
    get modeLock() { return viewRouter.modeLock; },
    get modeOf() { return modeOf; },
    get mountView() { return mountView; },
    get remountView() { return viewRouter.remountView; },
    get workbookState() { return viewRouter.workbookState; },
    get mountEpoch() { return viewRouter.mountEpoch; },
    get recoveryPending() { return recoveryPending; },
    get redoDepth() { return vm.redoDepth; }, set redoDepth(value) { vm.redoDepth = value; },
    railConfigure,
    get refreshViewCommands() { return refreshViewCommands; },
    get render() { return render; },
    get sbLayoutKey() { return sbLayoutKey; }, set sbLayoutKey(value) { sbLayoutKey = value; },
    get settings() { return settings; }, set settings(value) { settings = value; },
    get settingsSave() { return settingsSave; },
    get sidebarCtl() { return sidebarCtl; }, set sidebarCtl(value) { sidebarCtl = value; },
    get sidebarEl() { return sidebarEl; },
    get sidebarVisible() { return sidebarVisible; }, set sidebarVisible(value) { sidebarVisible = value; },
    get store() { return store; },
    get tabLock() { return tabLock; },
    get undoDepth() { return vm.undoDepth; }, set undoDepth(value) { vm.undoDepth = value; },
    get viewStatus() { return viewStatus; }, set viewStatus(value) { viewStatus = value; },
    get wrapMap() { return wrapMap; },
    get writeSnapshot() { return writeSnapshot; },
    get wysiwygEligible() { return wysiwygEligible; },
  });
  // 最近打开动态条目（文件菜单"最近打开 ▸"）：与侧栏最近面板同源
  function registerRecentActions(): void {
    // 只保留当前最近列表：注册表只增不删，不移除的话被清掉 / 移除的最近项仍会出现在命令面板里
    reg.removeWhere(def => def.id.startsWith('file.recent:'));
    for (const r of recentMenuCache.slice(0, 10)) {
      reg.add({
        id: `file.recent:${r.path}`,
        label: r.path.replace(/\\/g, '/').split('/').pop() ?? r.path,
        group: 'file',
        run: () => void openPath(r.path, undefined, r.isDir),
      });
    }
    // 子菜单尾部的清理入口：与侧栏「清空」同确认口径。
    reg.add({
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
    docx: () => reg.isEnabled('view.richDocx'),
    pptx: () => reg.isEnabled('view.slides') || reg.isEnabled('view.pptxText'),
  });
  /** 路线 B：Markdown 子菜单只在活动标签是 Markdown 时出现（对比伪标签不算）。 */
  function markdownMenuActive(): boolean {
    const t = store.active();
    return !!t && t.route === 'text' && t.language === 'Markdown' && !t.path.startsWith('compare://');
  }

  // 工具栏：左段恒定（文件/撤销重做/剪贴板/查找），
  // 中段随活动视图上下文切换——文本/代码、Markdown IR（所见即所得式格式钮）、CSV、图片各一套；
  // 右区恒定（命令面板 + 主题）。buildToolbar 按结构签名重建，enabled/checked 始终新鲜。
  const TOOLBAR_SPEC = (): ToolbarSpec => {
    const tab = store.active();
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
    const context = viewActivity.current?.providers.context?.() ?? (tab ? textContext() : undefined);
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
    menubarCtl = buildMenubar(menubarEl, MENUS, reg, () => {
      const tab = store.active();
      if (!tab) return null;
      if (isWordOoxmlPath(tab.path)) return 'docx';
      if (tab.language === 'Pptx') return 'pptx';
      if (/\.(doc|odt|wps)$/i.test(tab.path)) return 'legacy';
      return null;
    });
    const toolbarEl = el('toolbar');
    toolbarEl.innerHTML = '';
    toolbarCtl = buildToolbar(toolbarEl, TOOLBAR_SPEC, reg);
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
    input.value = String(settings.fontSize ?? 12);
    const step = (delta: number): void => {
      applyFontSize((settings.fontSize ?? 12) + delta);
      input.value = String(settings.fontSize ?? 12);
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
    input.addEventListener('change', () => applyFontSize(parseInt(input.value || '12', 10)));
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

  initTitlebar(titlebarState);
  mountChrome();

  // ---- 侧栏（文件/大纲 + ⮂ 切最近） ----

  mountSidebar();

  // 侧栏拖宽（160–400）
  {
    const handle = document.getElementById('sbResize') as HTMLElement;
    let resizing = false;
    handle.addEventListener('mousedown', () => {
      resizing = true;
    });
    document.addEventListener('mousemove', e => {
      if (resizing) sidebarEl.style.width = `${Math.max(160, Math.min(400, e.clientX))}px`;
    });
    document.addEventListener('mouseup', () => {
      resizing = false;
    });
  }

  // ---- 设置 ----
  // ---- app-dialogs：ctx 注入的活绑定（状态经 getter/setter；提升的函数与先前已初始化的 const 用简写） ----
  const dialogs = createAppDialogs({
    activeTab, applySavedTheme, ensurePanels, mountChrome, mountSidebar, openExternalUrl, rebuildTree, refreshRecents,
    refreshViewCommands, render, renderOutlineInto, renderStatus, settingsSave, tabLock, updateMarkers,
    get EditView() { return vm.EditView; },
    get RichDocxView() { return vm.RichDocxView; },
    get applyFontSize() { return applyFontSize; },
    get applyLineHlOverride() { return applyLineHlOverride; },
    get importLocalFont() { return importLocalFont; },
    get openFontPopover() { return openFontPopover; },
    get currentView() { return currentView; },
    get currentViewKey() { return currentViewKey; }, set currentViewKey(value) { currentViewKey = value; },
    get currentMarkdown() { return currentMarkdown; },
    get sbLayoutKey() { return sbLayoutKey; }, set sbLayoutKey(value) { sbLayoutKey = value; },
    get settingsWriteBlocked() { return blockSettingsWrite; },
    get settings() { return settings; }, set settings(value) { settings = value; },
    get sidebarCtl() { return sidebarCtl; },
    get tree() { return tree; },
  });
  async function openAboutDialog(): Promise<void> { return dialogs.openAboutDialog(); }
  function openNormalizeDialog(): void { return dialogs.openNormalizeDialog(); }
  function openBackupDirectory(): void { return dialogs.openBackupDirectory(); }
  function openImageHost(): Promise<void> { return dialogs.openImageHost(); }
  function openSettings(options?: { group?: import('./settings').SettingsGroupId; focus?: string }): void { return dialogs.openSettings(options); }

  // ---- 自动保存与恢复快照调度（ADR 012 v2，逻辑在 shell/autosave.ts） ----
  // sidecar（出厂）：自动保存写恢复快照旁路，原文件仅在 Ctrl+S / 三键确认 / 关闭确认时写；
  // file：直写原文件（显式选项）。R5 确认挂起期间暂停（防架空「放弃修改」）。
  //  灾备可观测：超限跳过 / 总量淘汰的提示判决在 recovery-hints.ts（超限只提示一次，
  // 写入成功复位；心跳式快照不得反复刷屏）
  let snapHints = INITIAL_SNAP_HINTS;
  /** 写恢复快照，返回是否**真实落盘**：调用失败或超限跳过都是 false——
   *  以快照为「可恢复」前提的调用方（冲突条重新加载）必须据此中止，不能把跳过当成已保住。 */
  const writeSnapshot = (path: string, content: string, draft: boolean): Promise<boolean> => {
    if (!draft) {
      // 切换/关闭后重挂时经 recoveryPending 还原内容（sidecar 的内存侧）
      recoveryPending.set(path, { content, diskChanged: false });
    }
    return recoverySnapshot(
      path,
      content,
      draft ? 0 : (fileMtimes.get(path) ?? 0),
      draft ? 0 : (fileSizes.get(path) ?? 0),
      draft
    )
      .then(out => {
        if (!out) return false;
        const h = snapshotHint(out, snapHints);
        snapHints = h.state;
        if (h.key) flash(h.arg === undefined ? $t(h.key) : $tf(h.key, h.arg));
        return !out.skipped;
      })
      .catch(e => {
        console.warn('Recovery snapshot failed', e);
        flash($tf('snapshot.failed', errorText(e)));
        return false;
      });
  };
  startAutosaveTimers({
    snapshotOwner: () => currentMarkdown ?? currentView,
    saveEpoch: () => documents.getSaveEpoch(store.active()?.path ?? ''),
    getSettings: () => settings.readOnlyMode ? { ...settings, autoSaveTarget: 'sidecar' } : settings,
    activeInfo: () => {
      const tab = store.active();
      if (!tab) return null;
      if (isVirtualTab(tab.path)) return null;
      return { path: tab.path, draft: tab.path.startsWith('draft://') };
    },
    isDirty: () => currentMarkdown?.isDirty === true || (currentView instanceof vm.EditView && !!editStatus?.dirty),
    content: () => currentMarkdown ? currentMarkdown.getContent() : currentView instanceof vm.EditView ? currentView.snapshotContent() : '',
    contentRevision: () => currentMarkdown ? currentMarkdown.kernel.revision : currentView instanceof vm.EditView ? currentView.contentRevision() : 0,
    // 大文档快照降频的体量判据（廉价估计，1.5s 心跳里绝不全文序列化）
    sizeHint: () => currentMarkdown ? currentMarkdown.kernel.state.doc.content.size : currentView instanceof vm.EditView ? currentView.contentSizeHint() : 0,
    snapshot: writeSnapshot,
    saveNow: () => saveDirtyIfAny(false),
    onFileSaved: () => flash($t('msg.autoSaved')),
    onSaveFailed: () => flash($t('msg.autoSaveFail')),
    isSwitchPending: () => false, // 切换免确认，不再有挂起的 IR 切换决策。
  });

  // ---- 全局快捷键 / 拖放 / CLI（和弦查表统一派发，单一来源 = ActionDef.shortcut；
  //      此处只做焦点守卫与少数事件语义特例，if/else 链已删） ----
  document.addEventListener('keydown', e => {
    if (isCompositionKey(e)) return;
    // 焦点守卫：对话框/命令面板/右键菜单内不响应全局快捷键（防输入框里 Ctrl+W 关标签等）
    const ae = document.activeElement;
    const inOverlay = !!(ae && ae.closest('.ov-mask, .cmd-overlay, .ctx-menu, .menu-dropdown'));
    if (inOverlay) return;
    const inEditor = !!(ae && ae.closest('.cm-editor')); // IR 也是 CM6，编辑器焦点判定收窄到 .cm-editor
    // 表单输入控件守卫（侧栏文件树过滤框等不在弹层里的 input / textarea / select）：文本编辑与行内导航组合键
    // 交还浏览器原生行为，不被全局编辑器 / 标签动作劫持——否则 Ctrl+V 粘贴进了右侧编辑器、Ctrl+A 全选了正文、
    // Ctrl+W 关了标签。编辑器内部的原生输入控件（CM / PM 的 contenteditable 与隐藏 textarea）不算表单控件。
    const field = ae instanceof Element ? ae.closest<HTMLInputElement>('input, textarea, select') : null;
    const inFormField = !!field && !field.closest('.cm-editor, .md-prose');
    if (inFormField && !e.defaultPrevented) {
      const key = e.key.toLowerCase();
      const ctrl = e.ctrlKey || e.metaKey;
      if (e.key === 'Escape') {
        // 文本类输入框有内容：先清空并通知（文件树过滤即时还原、保持焦点），再按一次失焦归还工作台；
        // 其余控件（下拉、复选等）直接失焦
        const textLike = field instanceof HTMLTextAreaElement
          || (field instanceof HTMLInputElement && ['text', 'search', 'url', ''].includes(field.type));
        if (textLike && field.value) {
          field.value = '';
          field.dispatchEvent(new Event('input', { bubbles: true }));
        } else {
          field.blur();
        }
        return;
      }
      if (ctrl && !e.altKey && !e.shiftKey && key === 'w') { e.preventDefault(); return; } // 误触不关标签
      // Ctrl+PageUp / PageDown 不在此列：仍是切换标签（对输入框没有原生含义）
      const editing = (ctrl && ['v', 'c', 'x', 'a', 'z', 'y'].includes(key))
        || ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End', 'Backspace', 'Delete'].includes(e.key);
      if (editing) return; // 其余组合键（Ctrl+Shift+P、F1、Ctrl+S…）照常走全局派发
      // Markdown 格式组合键（Ctrl+B / I 加粗斜体，Ctrl+K 链接，Ctrl+Shift+K 行内代码）只属于编辑面：焦点在输入框里时
      // 不派发给编辑器——否则会按编辑器里的旧选区开链接弹窗、加粗。这些键在输入框里没有原生含义，交给浏览器即可。
      if (ctrl && !e.altKey && ['b', 'i', 'k'].includes(key)) return;
    }
    // 菜单助记键：Alt+F/E/S/V/T/H 打开对应菜单（无 Ctrl/Shift）
    if (e.altKey && !e.ctrlKey && !e.shiftKey && !e.metaKey) {
      const mi = { KeyF: 0, KeyE: 1, KeyS: 2, KeyV: 3, KeyT: 4, KeyH: 5 }[e.code];
      if (mi != null) {
        e.preventDefault();
        menubarCtl?.open(mi);
        return;
      }
    }
    // 事件语义特例（不可表驱动）：Tab 系 / PageUp/Down / F11 / 编辑器内交还编辑器的组合键
    if (e.ctrlKey && e.key === 'Tab') {
      e.preventDefault();
      activateMruNext();
      return;
    }
    if (e.ctrlKey && (e.key === 'PageUp' || e.key === 'PageDown')) {
      e.preventDefault();
      if (store.tabs.length > 1) {
        const d = e.key === 'PageDown' ? 1 : -1;
        store.activate((store.activeIndex + d + store.tabs.length) % store.tabs.length);
      }
      return;
    }
    if (e.key === 'F11') {
      // F11 = 窗口最大化/还原（纯 Web 开发模式回退浏览器全屏）
      e.preventDefault();
      if ('__TAURI_INTERNALS__' in window) {
        void import('@tauri-apps/api/window').then(({ getCurrentWindow }) => getCurrentWindow().toggleMaximize());
      } else if (document.fullscreenElement) {
        void document.exitFullscreen();
      } else {
        void document.documentElement.requestFullscreen();
      }
      return;
    }
    // 编辑器内交还编辑器的组合：CM6 键位自带（Ctrl+S 保存 / Ctrl+B 加粗 / Ctrl+F 查找均就地承载）
    if (inEditor) {
      const k = e.key.toLowerCase();
      // 即时渲染里代码块自带的 CodeMirror 没有保存键位：焦点在代码块里时 Ctrl+S 不能在这里被让掉，
      // 要继续走到全局的保存派发（否则代码块里改完按 Ctrl+S 毫无反应）
      const nested = !!ae?.closest('.cm-editor')?.closest('.md-prose, .md-pm-surface');
      if (e.ctrlKey && !e.shiftKey && !e.altKey && ((k === 's' && !nested) || k === 'b' || k === 'h')) return;
      // Ctrl+F：CM6 自带 Mod-f；这里只拦下全局动作派发，避免查找栏被开两次
      if (e.ctrlKey && !e.shiftKey && !e.altKey && k === 'f') {
        e.preventDefault();
        return;
      }
    }
    // 即时渲染面里的 Ctrl+0：编辑面自己用它把当前块转成普通段落。光标已在普通段落时编辑面不下发
    // preventDefault，按键会冒泡到这里——不能再触发全局的字号重置（否则在即时渲染里按 Ctrl+0 字号被改回 12）。
    if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && e.key === '0' && ae && ae.closest('.md-prose')) {
      e.preventDefault();
      return;
    }
    // 表驱动派发（Ctrl+N/O/S/W/…、Alt+Z/C、F5、Ctrl+=/-/0、Ctrl+, 等）
    if (reg.dispatch(e)) e.preventDefault();
  });

  // 剪贴板贴图（浏览器开发态兼容路径——真 Chrome paste 事件正常派发；WebView2 中此监听不被触发）
  document.addEventListener('paste', e => {
    const ae = document.activeElement;
    if (ae && ae.closest('.ov-mask, .ctx-menu, .cmd-overlay, .menu-dropdown')) return; // 对话框/菜单内不劫持
    const dt = e.clipboardData;
    const f = dt ? vm.clipboardImageOf(dt) : null;
    if (!f) return; // 非图片剪贴板：交回默认粘贴
    const t = activeTab();
    const editorFocused = !!(e.target as HTMLElement | null)?.closest?.('.cm-editor');
    if (!(editorFocused ? mdEditableContext(t) : mdImageIngestContext(t))) return;
    e.preventDefault();
    e.stopPropagation(); // 捕获阶段接管，避免 CM6 默认粘贴重复插入文本
    void ingestImageBytes(t!, async () => [await ensureImagehost().then(m => m.readImageFile(f))]);
  }, true);

  // 拖放：文件打开；文件夹路由为「打开文件夹」（树根切换，不再报错）。
  //  触发②：全为图片文件且落在 md 可编辑上下文 → 图床/本地入稿（混合拖放走原打开逻辑）
  void listen<{ paths: string[] }>('tauri://drag-drop', ev => {
    hideDropOverlay();
    const paths = ev.payload.paths;
    if (dropImagesIntoMd(paths)) return;
    for (const p of paths) {
      void fileStat(p)
        .then(async st => {
          if (st.isDir && !await dlgConfirm($tf('msg.confirmDropFolder', p))) return;
          await openPath(p, undefined, st.isDir);
        })
        .catch(() => openPath(p));
    }
  });

  void listen('tauri://drag-enter', () => showDropOverlay());
  void listen('tauri://drag-leave', () => hideDropOverlay());
  const openCliFiles = (files: string[]): void => {
    for (const f of files) {
      // 支持 `path:line[:col]`（Windows 盘符不受影响——`:数字` 只出现在路径尾）。后端已把相对路径
      // 按发起命令时的工作目录解析为绝对路径，这里拿到的都是可以直接打开的完整路径。
      // 路径部分用惰性匹配：贪婪匹配会把 `:line` 并进路径、只把 `:col` 当成行号。
      const m = /^(.+?):(\d+)(?::(\d+))?$/.exec(f);
      if (!m) {
        // 整串是磁盘上的目录（文件树根，如 `ZiEdit .` / 拖放文件夹到程序）：按目录打开，同拖放处理
        void fileStat(f).then(st => openPath(f, undefined, st?.isDir === true), () => openPath(f));
        continue;
      }
      // 整串本身就是磁盘上的文件时按原样打开（类 Unix 上 `notes:12` 是合法文件名，后端解析也是这个优先级）；
      // 其余情况拆出行列。Windows 绝对路径（盘符 / UNC）不可能是「整串即文件名」（NTFS 不允许冒号进文件名），
      // 不为它多查一次磁盘；其余写法只在带 `:行` 尾缀的启动参数上多这一次 stat
      if (/^[A-Za-z]:[\\/]|^\\\\[^\\]+\\[^\\]+/.test(m[1]!)) { void openPath(m[1]!, parseInt(m[2]!, 10)); continue; }
      void fileStat(f).then(
        st => openPath(f, undefined, st?.isDir === true),
        () => openPath(m[1]!, parseInt(m[2]!, 10)),
      );
    }
  };
  const cliOpenReady = onCliOpen(openCliFiles);
  /** 命令行显式传入、但磁盘上不存在的路径：明确提示（按输入的原样列出），不静默无反应。 */
  const reportMissingCli = (args: string[]): void => {
    if (args.length) dlgAlert($tf('cli.missingBody', args.join('\n')), $t('cli.missingTitle'));
  };
  // 监听注册完成承诺：冷启动拉取排在它之后。Rust 侧以首次拉取标记「前端就绪」，就绪前单实例
  // 转发的参数入队等待、就绪后才走事件；监听未注册就拉取，其后的转发会被丢弃。
  const cliListenersReady = Promise.all([cliOpenReady, onCliMissing(reportMissingCli)])
    .then(() => undefined)
    .catch(err => console.warn('命令行监听注册失败', err));

  // ---- 目录变更实时同步：后端防抖推送受影响目录，前端只做定向增量刷新 ----
  let unlistenDirChanged: (() => void) | null = null;
  let dirWatchDisposed = false;
  void onDirChanged(dirs => sidebarHost.refreshDirs(dirs))
    .then(unlisten => {
      if (dirWatchDisposed) unlisten();
      else unlistenDirChanged = unlisten;
    })
    .catch(err => console.warn('dir_watch_listen', String(err)));
  window.addEventListener('beforeunload', () => {
    dirWatchDisposed = true;
    unlistenDirChanged?.();
    sidebarHost.dispose();
  });
  // 网络盘/SMB 无事件通知时的兜底：窗口重新获焦后节流（≥1s）定向刷新当前根
  let lastFocusRefresh = 0;
  window.addEventListener('focus', () => {
    const now = Date.now();
    if (now - lastFocusRefresh < 1000) return;
    lastFocusRefresh = now;
    sidebarHost.refreshOnFocus();
  });

  // ---- lifecycle-guard：ctx 注入的活绑定（状态经 getter/setter；提升的函数与先前已初始化的 const 用简写） ----
  const lifecycle = createLifecycleGuard({
    activeTab, captureDrafts, dirtyPaths, editorBuffers, modeMap, newDraft, openPath, recoveryPending, saveDirtyTab,
    settingsSave, store,
    get blockSessionWrite() { return blockSessionWrite; },
    get currentViewKey() { return currentViewKey; }, set currentViewKey(value) { currentViewKey = value; },
    get saveTimer() { return saveTimer; },
    get settings() { return settings; }, set settings(value) { settings = value; },
  });
  function showWelcomeOnce(): void { return lifecycle.showWelcomeOnce(); }
  async function checkCrashRecovery(): Promise<void> { return lifecycle.checkCrashRecovery(); }
  async function installCloseGuard(): Promise<void> { return lifecycle.installCloseGuard(); }
  // ---- 启动序列（各步独立容错：设置/会话损坏或非 Tauri 环境不阻断启动 异常处理） ----
  const [loadedSettings, loadedSession, loadedHome, loadedDocs] = await Promise.all([
    settingsLoad().catch(err => {
      // 读取失败不等于「尚无设置」：标记后本会话不落盘（见 settingsSave）
      blockSettingsWrite = true;
      console.warn('设置读取失败，本次运行的设置更改不写回', err);
      return {} as Settings;
    }),
    loadSession().catch(err => {
      if (String(err).includes('SESSION_UNREADABLE')) blockSessionWrite = true;
      return null;
    }),
    homeDir().catch(() => 'C:\\'),
    documentDir().catch(() => null),
  ]);
  // 旧配置的一次性迁移：早期版本把出厂默认的「源码」与「深色表头」当成用户选择写进了设置文件——
  // 没有迁移标记的非空配置回正为渲染预览 + 柔和表头并落盘一次，此后永久尊重用户保存的选择。
  // 全新安装不为此专门写盘。
  // 旧版曾把图床访问凭据明文写进 settings.json：读取后立即从内存配置中剔除（凭据已归后端加密保险库），
  // 并触发一次不含该字段的落盘清理；此后前端配置不再持有凭据。
  // 读到的不是对象（历史坏文件：整份被写成字符串 / 标量）时按空配置起步——对原始值做 `in` 会抛
  // TypeError，启动序列就此中断、窗口停在空白。后端读取侧同样归一为空对象，这里是壳层的最后一道兜底。
  const legacySettings = (loadedSettings !== null && typeof loadedSettings === 'object' ? loadedSettings : {}) as Record<string, unknown>;
  const hadLegacyS3Credentials = 's3Credentials' in legacySettings;
  delete legacySettings.s3Credentials;
  const legacySettingsMigration = migrateLegacySettings(legacySettings);
  settings = { ...DEFAULT_SETTINGS, ...(legacySettings as Settings), ...legacySettingsMigration.settings };
  // 退役键读入即丢弃：这些设置项在 1.0.2 已下线（头部双布局、四项视觉开关、标尺与列标线），
  // 历史配置里的值既不生效也不再落盘——留在内存里只会被下一次保存原样写回磁盘。
  for (const key of RETIRED_SETTING_KEYS) delete (settings as Record<string, unknown>)[key];
  // 新增设置字段取值非法时回退默认，不把坏值写进后续保存。
  if (settings.cmpLayout !== 'side' && settings.cmpLayout !== 'unified') settings.cmpLayout = 'side';
  if (typeof settings.cmpWrap !== 'boolean') settings.cmpWrap = true;
  if (settings.docxPaper !== 'theme' && settings.docxPaper !== 'white') settings.docxPaper = 'theme';
  if (settings.newDocSaveMode !== 'current' && settings.newDocSaveMode !== 'fixed' && settings.newDocSaveMode !== 'system') settings.newDocSaveMode = 'current';
  if (settings.newDocSaveDir != null && typeof settings.newDocSaveDir !== 'string') settings.newDocSaveDir = null;
  if (typeof settings.newDocDirAsRoot !== 'boolean') settings.newDocDirAsRoot = false;
  if (typeof settings.mdFocusMode !== 'boolean') settings.mdFocusMode = false;
  if (typeof settings.mdTypewriterMode !== 'boolean') settings.mdTypewriterMode = false;
  // 数值 / 数组字段同理：坏值会让每次保存都因后端反序列化失败而报错（备份份数），或让标尺、自动保存失灵
  if (!Number.isInteger(settings.backupKeep) || (settings.backupKeep as number) < 0) settings.backupKeep = DEFAULT_SETTINGS.backupKeep;
  if (!Number.isFinite(settings.autoSaveSec) || (settings.autoSaveSec as number) <= 0) settings.autoSaveSec = DEFAULT_SETTINGS.autoSaveSec;
  if (!Number.isFinite(settings.fontSize)) settings.fontSize = DEFAULT_SETTINGS.fontSize;
  // 列标线的列位同理：坏值会让标尺刻痕与竖线画到非法位置
  if (!Array.isArray(settings.columnMarkers)) settings.columnMarkers = [];
  else settings.columnMarkers = settings.columnMarkers.filter(n => Number.isFinite(n));
  if (typeof settings.showRuler !== 'boolean' && settings.showRuler !== undefined) settings.showRuler = true;
  if (typeof settings.showColumnMarkers !== 'boolean' && settings.showColumnMarkers !== undefined) settings.showColumnMarkers = false;
  // 皮肤键同理：已下线的键换成承接它的皮肤，未知值回退简洁白
  settings.theme = normalizeTheme(settings.theme);
  // 旧版本曾把 S3 凭据明文写入 settings.json；启动后立即用剔除凭据的配置重写一次。
  // 设置文件缺失时后端返回 null，这里同样按空配置处理。
  if (legacySettingsMigration.shouldPersist || hadLegacyS3Credentials) settingsSave(settings);
  setSaveDefaults({ backupKeep: settings.backupEnabled === false ? 0 : settings.backupKeep ?? 3 });
  //  语言真相源：settings.language 为准（localStorage 仅是启动早期缓存）；不一致时先等目标语种
  //  词典分片就位（applyLangFromSettings 内部 await ensureLang）再提交切换并重建，避免短暂直出键名；
  //  此处早于会话恢复与视图挂载，只需重建已挂载的 chrome/侧栏静态文案。分片失败时保持当前语种启动。
  try {
    if (await applyLangFromSettings(settings.language)) {
      mountChrome();
      mountSidebar();
      sbLayoutKey = '\u0000';
    }
  } catch (error) {
    logStartupFailure({ lang: settings.language ?? getLang(), stage: 'settings-resync', error }); // 词典分片加载失败：保持当前语种启动并记日志
  }
  // 未显式保存语言时，界面仍可能由系统/缓存探测为中文；托盘必须同步最终语言。
  if ('__TAURI_INTERNALS__' in window) void traySetLanguage(getLang()).catch(err => console.warn('tray_set_language', String(err)));
  applySavedTheme(settings);
  // 同上，仅供原生门禁（tests/gates/t054-probe.mjs）代跑「设置改变后立即生效」的核对：
  // 与设置面板保存走同一套应用逻辑（app-dialogs 的 save 回调），不新增产品行为。
  if (shellBridge) shellBridge.applyPreferences = (): void => {
    applySavedTheme(settings);
    applyFontSize(settings.fontSize ?? 12);
    refreshViewCommands();
  };
  // 同上：让原生门禁能按 id 触发已注册的动作（如 view.minimap），与点菜单等价。
  if (shellBridge) shellBridge.runAction = (id: string): void => { reg.run(id); };  // 统一 PM 面的 Markdown 正文字号随编辑区字号等比缩放（--md-fs-pm）
  // 同上：让原生门禁能直接开一个对比标签以实测工具栏槽位，与「比较文件」选定两个文件后等价。
  if (shellBridge) shellBridge.openCompare = (a: string, b: string): void => { openCompare(a, b); };
  // 同上：文件树根状态（根路径 + 是否显式指定），供壳层用例核对 ↑ 的关闭/上行结果。
  if (shellBridge) shellBridge.getTreeRoot = (): { root: string | null; explicit: boolean } => ({ root: localRoot, explicit: explicitRoot });
  syncMdFontSize();
  applyLineHlOverride(); // 当前行高亮色覆盖
  // 本地字体重注册：启动按 localFontPath 重注册；失败静默回退捆绑栈。
  // 注册完成即字体族落定：列标尺 / 列标线按新字体族失效重建（ruler 的格宽缓存键含字体族）
  if (settings.editorFont === 'local' && settings.localFontPath) {
    void registerLocalFont(settings.localFontPath).then(ok => { if (ok) { applyEditorFontOverride(); updateMarkers(); } });
  }
  try {
    const session = loadedSession ?? { tabs: [], activeIndex: 0 };
    if (store.restore(session) === 0) render();
    for (const tab of store.tabs) if (tab.wrap === true) wrapMap.set(tab.path, true); // 软换行按标签记忆，随会话恢复
    resetAssetScope();
    bumpDraftSeqFromStore(); // 会话恢复后草稿序号取历史最大续排（防 Ctrl+N 撞号）
  } catch {
    render();
  }
  // 会话文件解密失败的提示放在首次渲染之后：状态栏提示区要先绑定，否则这条唯一的说明被直接丢弃
  if (blockSessionWrite) flash($t('err.sessionUnreadable'));
  if (oversizedDrafts > 0) flash($tf('draft.droppedTooLarge', oversizedDrafts));
  // 主窗以隐藏状态创建：设置、皮肤与会话恢复都落到位、工作台首屏排好版之后，才交给原生显示，
  // 启动过程不再先出现一段空白窗口。隐藏的 WebView 不出帧，requestAnimationFrame 可能一直不回调，
  // 与一个短超时竞速，先到者触发显示（原生侧另有超时兜底）。
  if ('__TAURI_INTERNALS__' in window) {
    void new Promise<void>(resolve => {
      const timer = setTimeout(resolve, FIRST_FRAME_WAIT_MS);
      requestAnimationFrame(() => { clearTimeout(timer); resolve(); });
    }).then(() => windowReady()).catch(err => console.warn('window_ready', String(err)));
  }
  window.addEventListener('beforeunload', () => {
    if (saveTimer) clearTimeout(saveTimer);
    if (blockSessionWrite) return;
    void saveSession(captureDrafts(store.session()));
  });

  homeDirCached = loadedHome;
  docsDirCached = loadedDocs;
  // 会话恢复已经完成。文件首屏不必等待侧栏磁盘枚举与最近列表；避免慢目录拖住CLI打开。
  // 先等命令行监听注册完成再拉取：这一步同时是 Rust 侧「前端就绪」的标记点
  await cliListenersReady;
  void cliTakePending()
    .then(files => { if (files.length) openCliFiles(files); })
    .catch(err => console.warn('读取待打开文件失败', err));
  // 冷启动时命令行里磁盘上不存在的路径：同样明确提示（与单实例转发同一出口）
  void cliTakeMissing()
    .then(reportMissingCli)
    .catch(err => console.warn('读取命令行缺失路径失败', err));
  // 目录跟随：会话恢复的活动标签决定树的根（默认收起）；无则空态
  const restored = store.active();
  if (restored && isRealFilePath(restored.path)) localRoot = normLocal(dirOf(restored.path));
  // ---- 崩溃恢复：上次异常退出 + 存在脏缓冲快照 → 恢复对话框 ----
  void checkCrashRecovery();
  // ---- 退出守卫：窗口关闭统一拦截（脏标签确认；全净则清快照放行） ----
  void installCloseGuard();
  showWelcomeOnce();
  // 空闲预热——语言解析器全量。首屏完成后才拉取，体积收益保留；
  // 消除「首次打开某语言先无色后上色」的滞后闪烁。旧 markdown-it 管线的预热已随该管线退役：
  // PM 内核自带解析器，按需随分块加载，不在启动期占用主线程。
  const warmupIdle = (): void => {
    void import('../text-view/highlight').then(h => h.warmupHighlightParsers()).catch(() => undefined);
  };
  if ('requestIdleCallback' in window) requestIdleCallback(() => warmupIdle(), { timeout: 4000 });
  else setTimeout(warmupIdle, 2000);

  // Directory enumeration and recents are secondary startup work. Keep session
  // restore, CLI opens, recovery and the first usable window independent of them.
  const startupTree = (async () => {
    await rebuildTree();
    // 会话恢复不再 reveal 展开定位：自动跟随根默认收起，保持简洁首屏
  })();
  void Promise.all([startupTree, refreshRecents()]).catch(err => console.warn('启动侧栏加载失败', err));

}
