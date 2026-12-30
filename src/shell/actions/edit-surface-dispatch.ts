import { writeClipboardText } from '../../common/clipboard';
import { clipboardReadImage } from '../../common/ipc';
import type { ActionRegistryCtx, createActionTools } from '../action-registry';
import { isSourceView, isTableView } from '../view-capabilities';

interface TableEditSurface {
  canEdit?: boolean;
  session?: {
    dirty?: boolean;
    canUndo?: boolean;
    canRedo?: boolean;
    undoDepth?: number;
    redoDepth?: number;
  };
  canUndo?: () => boolean;
  canRedo?: () => boolean;
  undo?: () => void;
  redo?: () => void;
  cut?: () => unknown;
  copySelection?: (kind?: 'selection' | 'row' | 'column' | 'all') => unknown;
  paste?: () => unknown;
  selectAll?: () => void;
}

interface SelectableSurface {
  selectAll?: () => void;
  hasRectSelection?: () => boolean;
  rectCopyText?: () => Promise<string | null> | string | null;
}

function decodeBase64(b64: string): Uint8Array {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

function selectDomRegion(root: HTMLElement | null): void {
  if (!root) return;
  const selection = document.getSelection();
  if (!selection) return;
  const range = document.createRange();
  range.selectNodeContents(root);
  selection.removeAllRanges();
  selection.addRange(range);
}

/**
 * 工作台统一编辑动作分发（菜单 / 工具栏 / 命令面板共用的单一入口）：
 * 统一覆盖 MarkdownSurface（wysiwyg / md）、EditView（CM6 源码）、TextView（流式只读）、
 * CsvView（表格会话）与 CompareView（对比视图）。
 * 键盘原生剪贴板事件在 ProseMirror 即时渲染内由 global-events.ts 放行，不经本模块 preventDefault。
 */
export function createEditSurfaceDispatch(
  ctx: ActionRegistryCtx,
  tools: ReturnType<typeof createActionTools>,
) {
  const { activeInstance, isEditActive, isTextActive } = tools;

  const activeMarkdown = () => {
    const tab = ctx.state.activeTab();
    const md = ctx.state.currentMarkdown;
    return tab && md && md.path === tab.path ? md : null;
  };

  const activeTable = (): TableEditSurface | null => {
    const current = ctx.state.currentView;
    if (isTableView(current)) return current as unknown as TableEditSurface;
    const inst = activeInstance<TableEditSurface>();
    if (inst && (typeof inst.copySelection === 'function' || typeof inst.canUndo === 'function' || typeof inst.undo === 'function')) {
      return inst;
    }
    return null;
  };

  const isCompareTab = (): boolean => {
    const tab = ctx.state.activeTab();
    if (!tab) return false;
    return tab.path.startsWith('compare://') || !!ctx.state.cmpView;
  };

  const isStreamOnly = (): boolean => {
    const tab = ctx.state.activeTab();
    if (!tab) return false;
    return ctx.state.modeOf(tab) === 'view' && !activeMarkdown() && !isSourceView(ctx.state.currentView) && !activeTable();
  };

  const tryIngestClipboardImage = async (): Promise<boolean> => {
    const tab = ctx.state.activeTab();
    const view = ctx.state.currentView;
    const md = ctx.state.currentMarkdown;
    if (!tab || !ctx.docs.mdImageIngestContext(tab) || ctx.state.settings.readOnlyMode) return false;
    const stillActive = (): boolean =>
      ctx.state.activeTab() === tab
      && ctx.state.currentView === view
      && ctx.state.currentMarkdown === md
      && !ctx.state.settings.readOnlyMode;
    try {
      const img = await clipboardReadImage();
      if (!stillActive() || !img?.width || !img.height) return false;
      const rgba = decodeBase64(img.rgba_b64);
      const png = await ctx.docs.rgbaToPng(rgba, img.width, img.height);
      if (png && stillActive()) {
        void ctx.docs.ingestImageBytes(tab, async () => [{ bytes: png, mime: 'image/png', name: 'clipboard.png' }]);
        return true;
      }
    } catch {
      /* 图片不可用时回退文本粘贴。 */
    }
    return false;
  };

  const hasHistory = (redo = false): boolean => {
    const tab = ctx.state.activeTab();
    if (!tab) return false;
    if (ctx.state.modeOf(tab) === 'md') return false;
    const markdown = activeMarkdown();
    if (markdown) {
      if (markdown.isReadOnly) return false;
      if (typeof markdown.canUndo === 'function') {
        return redo ? markdown.canRedo() : markdown.canUndo();
      }
      return false;
    }
    const table = activeTable();
    if (table && ctx.state.modeOf(tab) === 'csv') {
      if (table.canEdit === false) return false;
      if (redo) {
        if (typeof table.canRedo === 'function') return table.canRedo();
        if (typeof table.session?.canRedo === 'boolean') return table.session.canRedo;
        if (typeof table.session?.redoDepth === 'number') return table.session.redoDepth > 0;
        return false;
      }
      if (typeof table.canUndo === 'function') return table.canUndo();
      if (typeof table.session?.canUndo === 'boolean') return table.session.canUndo;
      if (typeof table.session?.undoDepth === 'number') return table.session.undoDepth > 0;
      return typeof table.undo === 'function' && table.session?.dirty === true;
    }
    const state = activeInstance<{ view?: { state: Parameters<typeof ctx.undoDepth>[0] } }>()?.view?.state;
    const depth = state ? (redo ? ctx.redoDepth(state) : ctx.undoDepth(state)) : -1;
    return depth > 0;
  };

  const stepHistory = (redo: boolean): void => {
    const tab = ctx.state.activeTab();
    if (!tab || ctx.state.modeOf(tab) === 'md') return;
    const markdown = activeMarkdown();
    if (markdown) {
      if (markdown.isReadOnly) return;
      if (redo) markdown.redo?.();
      else markdown.undo?.();
      ctx.chrome.refreshViewCommands();
      return;
    }
    const table = activeTable();
    if (table && ctx.state.modeOf(tab) === 'csv') {
      if (table.canEdit === false) return;
      if (redo) table.redo?.();
      else table.undo?.();
      ctx.chrome.refreshViewCommands();
      return;
    }
    if (redo) ctx.chrome.withEdit(v => v.cmRedo());
    else ctx.chrome.withEdit(v => v.cmUndo());
  };

  const canCut = (): boolean => {
    const tab = ctx.state.activeTab();
    if (!tab || !isTextActive() || isCompareTab()) return false;
    const mode = ctx.state.modeOf(tab);
    if (mode === 'md') return false;
    const markdown = activeMarkdown();
    if (markdown) return !markdown.isReadOnly;
    const table = activeTable();
    if (table && mode === 'csv') return table.canEdit === true && typeof table.cut === 'function';
    if (isStreamOnly()) return false;
    return true;
  };

  const cut = (): void => {
    const tab = ctx.state.activeTab();
    if (!tab || ctx.state.modeOf(tab) === 'md') return;
    const markdown = activeMarkdown();
    if (markdown) {
      if (!markdown.isReadOnly) void markdown.execContextAction?.('cut');
      return;
    }
    const table = activeTable();
    if (table && ctx.state.modeOf(tab) === 'csv') {
      if (table.canEdit === true) void table.cut?.();
      return;
    }
    ctx.chrome.withEdit(v => v.cmCut());
  };

  const canCopy = (): boolean => isTextActive();

  const copy = (): void => {
    const tab = ctx.state.activeTab();
    if (!tab) return;
    const streamView = activeInstance<SelectableSurface>();
    if (typeof streamView?.hasRectSelection === 'function' && streamView.hasRectSelection() && typeof streamView.rectCopyText === 'function') {
      void Promise.resolve(streamView.rectCopyText()).then(rt => {
        if (rt != null) void writeClipboardText(rt);
      });
      return;
    }
    const table = activeTable();
    if (table && ctx.state.modeOf(tab) === 'csv' && typeof table.copySelection === 'function') {
      void table.copySelection('selection');
      return;
    }
    const markdown = activeMarkdown();
    if (markdown) {
      if (ctx.state.modeOf(tab) === 'wysiwyg' && typeof markdown.execContextAction === 'function') {
        const result = markdown.execContextAction('copy');
        if (result !== false) return;
      }
      const sel = typeof markdown.copySelectionText === 'function'
        ? markdown.copySelectionText()
        : document.getSelection()?.toString() ?? '';
      if (sel) void writeClipboardText(sel);
      return;
    }
    const sel = document.getSelection()?.toString() ?? '';
    if (!isEditActive() && sel) {
      void writeClipboardText(sel);
      return;
    }
    ctx.chrome.withEdit(v => v.cmCopy());
  };

  const canPaste = (): boolean => {
    const tab = ctx.state.activeTab();
    if (!tab || !isTextActive() || isCompareTab()) return false;
    const mode = ctx.state.modeOf(tab);
    if (mode === 'md') return false;
    const markdown = activeMarkdown();
    if (markdown) return !markdown.isReadOnly;
    const table = activeTable();
    if (table && mode === 'csv') return table.canEdit === true && typeof table.paste === 'function';
    if (isStreamOnly()) return false;
    return true;
  };

  const paste = (): void => {
    const tab = ctx.state.activeTab();
    if (!tab || ctx.state.modeOf(tab) === 'md' || ctx.state.settings.readOnlyMode) return;
    const markdown = activeMarkdown();
    if (markdown) {
      if (markdown.isReadOnly) return;
      if (!ctx.docs.mdImageIngestContext(tab)) {
        void markdown.execContextAction?.('paste');
        return;
      }
      void (async () => {
        if (await tryIngestClipboardImage()) return;
        if (ctx.state.activeTab() === tab && ctx.state.currentMarkdown === markdown && !markdown.isReadOnly) {
          void markdown.execContextAction?.('paste');
        }
      })();
      return;
    }
    const table = activeTable();
    if (table && ctx.state.modeOf(tab) === 'csv') {
      if (table.canEdit === true) void table.paste?.();
      return;
    }
    const view = ctx.state.currentView;
    const pasteText = (): void => {
      if (ctx.state.activeTab() !== tab || ctx.state.currentView !== view || ctx.state.settings.readOnlyMode) return;
      ctx.chrome.withEdit(v => v.cmPaste());
    };
    if (!ctx.docs.mdImageIngestContext(tab)) {
      pasteText();
      return;
    }
    void (async () => {
      if (await tryIngestClipboardImage()) return;
      pasteText();
    })();
  };

  const canSelectAll = (): boolean => isTextActive();

  const selectAll = (): void => {
    const tab = ctx.state.activeTab();
    if (!tab) return;
    const markdown = activeMarkdown();
    if (markdown) {
      markdown.selectAll?.();
      return;
    }
    const table = activeTable();
    if (table && ctx.state.modeOf(tab) === 'csv') {
      if (typeof table.selectAll === 'function') {
        table.selectAll();
        return;
      }
      selectDomRegion(document.querySelector<HTMLElement>('.csv-view .csv-body, .csv-view'));
      return;
    }
    if (isSourceView(ctx.state.currentView)) {
      ctx.chrome.withEdit(v => v.cmSelectAll());
      return;
    }
    const inst = activeInstance<SelectableSurface>();
    if (typeof inst?.selectAll === 'function') {
      inst.selectAll();
      return;
    }
    if (isCompareTab()) {
      selectDomRegion(document.querySelector<HTMLElement>('.cmp-view, #viewarea'));
      return;
    }
    selectDomRegion(document.querySelector<HTMLElement>('.text-view, #viewarea'));
  };

  return {
    hasHistory,
    stepHistory,
    canCut,
    cut,
    canCopy,
    copy,
    canPaste,
    paste,
    canSelectAll,
    selectAll,
  };
}
