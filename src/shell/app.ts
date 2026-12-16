import { createWorkbenchState, type WorkbenchState } from './workbench-state';
import { createDocumentSessionService, type DocumentSessionService } from './document-session-service';
import { createChromeService, isWordOoxmlPath, type ChromeService } from './chrome-service';
import { runGlobalEvents } from './global-events';
import { prepareBoot, runBootSequence } from './boot-sequence';
import { flash } from './chrome';
import { ensureLang, t as $t, getLang } from '../common/i18n';
import { installBrowserShortcutGuard, installDefaultContextMenuGuard, installPointerTips } from '../common/ui-guards';
import { openEditableInputMenu } from './context-menu';
import { createActionRegistry } from './action-registry';
import { createMountView } from './view-router';
import { viewModules as vm, loadTextView, loadEdit, loadImage, loadCsv, loadCompare, loadPdf, loadRichDocx, loadPptx, loadProse, ensurePanels } from './view-modules';
export { buildMenus } from './menu-layout';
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

/** 工作台装配入口。各服务通过延迟读取的引用协作。 */
export interface Workbench {
  readonly state: WorkbenchState;
  readonly docs: DocumentSessionService;
  readonly chrome: ChromeService;
  readonly router: ReturnType<typeof createMountView>;
  readonly actions: ReturnType<typeof createActionRegistry>;
}

export async function boot(opts: { dictionaryReady?: boolean | Promise<boolean> } = {}): Promise<void> {
  const startup = prepareBoot();
  // 语种兜底：settings 重同步（applyLangFromSettings → ensureLang → setLang）会等词典就位再提交，这里确保当前语种
  // 词典就位后再重建 chrome/侧栏，避免首帧文案短暂显示键名
  if (await opts.dictionaryReady !== false) await ensureLang(getLang());
  normalizeEditorDom();
  // 桌面化兜底：右键不漏浏览器菜单（标准文本控件改弹应用内的文本编辑菜单），浏览器网页快捷键不触发；
  // title 提示统一走自定义层（原生在 WebView2 下延迟长且常不再触发）。
  installDefaultContextMenuGuard({ onEditableInputContextMenu: (control, event) => void openEditableInputMenu(control, event.clientX, event.clientY) });
  installBrowserShortcutGuard();
  installPointerTips();
  const workbench: Workbench = {
    get state() { return state; },
    get docs() { return docs; },
    get chrome() { return chrome; },
    get router() { return viewRouter; },
    get actions() { return actions; },
  };
  const state = createWorkbenchState(workbench);
  const docs = createDocumentSessionService(workbench);
  const chrome = createChromeService(workbench);

  const viewRouter = createMountView({
    get chrome() { return workbench.chrome; },
    get docs() { return workbench.docs; },
    get state() { return workbench.state; },
    editMarkdownLink: initial => import('./dialogs-forms')
      .then(m => m.linkDialog(initial))
      .catch(() => { flash($t('action.unavailable')); return null; }),
    insertMarkdownTable: () => import('./dialogs-forms')
      .then(m => m.insertTableDialog())
      .catch(() => { flash($t('action.unavailable')); return null; }),
    // 「列编号」弹窗：行数与预览文本取自源码编辑面自己（预览与实际写入同一套格式化）
    columnNumberingDialog: source => import('./dialogs-forms')
      .then(m => m.columnNumberingDialog({
        rows: source.columnRectSize()?.lines ?? 0,
        format: options => source.columnNumberingPreview(options, 4),
      }))
      .catch(() => { flash($t('action.unavailable')); return null; }),
    csvViewMenu: (actions, x, y) => workbench.chrome.menuUi.csvViewMenu(actions, x, y),
    markdownSurfaceMenu: (surface, hit, x, y) => workbench.chrome.menuUi.markdownSurfaceMenu(surface, hit, x, y),
    runAction: id => { actions.reg.run(id); },

    get EDIT_LIMIT() { return vm.EDIT_LIMIT; },

    get applyFontSize() { return actions.applyFontSize; },
    get loadCompare() { return loadCompare; },
    get loadPdf() { return loadPdf; },
    get snapshotEditorBufferState() { return vm.snapshotEditorBufferState; },
    get loadCsv() { return loadCsv; },
    get loadEdit() { return loadEdit; },
    get loadImage() { return loadImage; },
    get loadRichDocx() { return loadRichDocx; },
    get loadPptx() { return loadPptx; },
    get loadProse() { return loadProse; },

    get loadTextView() { return loadTextView; },
    get xlsxRecordProvider() { return vm.xlsxRecordProvider; },
  });
  workbench.state.store.onClosed = path => viewRouter.forgetWorkbook(path);

  // ---- 动作注册表（菜单/工具栏/命令面板/快捷键同源） ----
  const actions = createActionRegistry({
    get state() { return workbench.state; },
    get chrome() { return workbench.chrome; },
    get docs() { return workbench.docs; }, hasRulerTarget: () => workbench.state.activity.current?.providers.ruler?.target != null,

    get EDIT_LIMIT() { return vm.EDIT_LIMIT; },
    get ensurePanels() { return ensurePanels; },
    get isWordOoxmlPath() { return isWordOoxmlPath; },
    get modeLock() { return viewRouter.modeLock; },
    get remountView() { return viewRouter.remountView; },
    get workbookState() { return viewRouter.workbookState; },
    get mountEpoch() { return viewRouter.mountEpoch; },
    get redoDepth() { return vm.redoDepth; },
    get undoDepth() { return vm.undoDepth; },
  });
  runGlobalEvents(workbench);
  await runBootSequence(workbench, startup);
}
