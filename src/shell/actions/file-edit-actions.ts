import { isSourceView, isTableView } from '../view-capabilities';
import { required } from '../../common/required';
import { treeTarget } from '../../file-tree/target';
import { lineBatchAllowed } from '../../common/mode';
import { serializeBufferedSave } from '../../common/editor-buffer';
import { fileCreate, fileStat, formatJson, formatXml, inspectAssets, textReadAll, textSave } from '../../common/ipc';
import { convertEol, nlSaveName, NL_PRESETS, type NlId } from '../../common/text';
import { writeClipboardText } from '../../common/clipboard';
import type { LineBatchOp } from '../../text-view/edit';
import { dlgAlert, dlgPrompt, flash, overlayDialog, type OverlayMask } from '../chrome';
import { errorText, t as $t, tf as $tf } from '../../common/i18n';
import { dirOf, isRealFilePath, isVirtualTab, joinPath } from '../../common/paths';
import type { ActionRegistryCtx } from '../action-registry';
import type { createActionTools } from '../action-registry';

export function registerFileEditActions(ctx: ActionRegistryCtx, tools: ReturnType<typeof createActionTools>) {
  const { reg, activeInstance, hasMethod, isEditActive, isTextActive, activeReader, isFindActive } = tools;
  reg.add({ id: 'file.newDraft', label: 'act.newDraft', shortcut: 'Ctrl+N', group: 'file', icon: 'newFile', tint: 'blue', run: () => ctx.docs.newDraft() });
  const createAtTree = (folder: boolean): void => {
    const target = treeTarget(null, ctx.state.localRoot, ctx.state.settings.newDocSaveDir ?? null);
    if (!target) {
      flash($t('tree.needFolder'));
      return;
    }
    void (async () => {
      if (target.mountedCustom) await ctx.docs.openPath(target.dir, undefined, true);
      ctx.chrome.promptCreate(target.dir, folder);
    })();
  };
  reg.add({ id: 'tree.newFile', label: 'tree.newFile', group: 'file', run: () => createAtTree(false) });
  reg.add({ id: 'tree.newFolder', label: 'tree.newFolder', group: 'file', run: () => createAtTree(true) });
  reg.add({ id: 'tree.refresh', label: 'tree.refresh', group: 'file', run: () => void ctx.chrome.rebuildTree() });
  reg.add({
    id: 'file.openDefaultDir', label: 'act.openDefaultDir', group: 'file',
    enabled: () => !!ctx.state.settings.newDocSaveDir,
    run: () => {
      const dir = ctx.state.settings.newDocSaveDir;
      if (dir) void ctx.docs.openPath(dir, undefined, true);
    },
  });
  const loadDialogPlugin = () => import('@tauri-apps/plugin-dialog');
  reg.add({
    id: 'file.openFile', label: 'act.openFile', shortcut: 'Ctrl+O', group: 'file', icon: 'open', tint: 'amber',
    run: () => void loadDialogPlugin().then(({ open: openDialog }) => openDialog({ multiple: true })).then(paths => {
      for (const p of paths ?? []) void ctx.docs.openPath(p);
    }).catch(error => dlgAlert($tf('err.openFail', errorText(error)))),
  });
  reg.add({
    id: 'file.openFolder', label: 'act.openFolder', shortcut: 'Ctrl+Shift+O', group: 'file', icon: 'folder',
    run: () => void loadDialogPlugin().then(({ open: openDialog }) => openDialog({ directory: true })).then(path => {
      if (path) void ctx.docs.openPath(path, undefined, true);
    }).catch(error => dlgAlert($tf('err.openFail', errorText(error)))),
  });
  reg.add({
    id: 'file.compare', label: 'act.compare', group: 'file', icon: 'replace', tint: 'amber',
    run: () => {
      void loadDialogPlugin().then(async ({ open: openDialog }) => {
        const paths = await openDialog({ multiple: true });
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
  reg.add({
    id: 'tools.textJobs', label: 'textJob.title', group: 'tools',
    run: () => {
      const tab = ctx.state.activeTab();
      const initial = tab && isRealFilePath(tab.path) ? tab.path : '';
      void import('../dialogs-forms').then(m => m.openTextJobDialog(initial)).catch(() => flash($t('action.unavailable')));
    },
  });
  function openCompare(a: string, b: string): void {
    ctx.state.store.open({
      path: `compare://${encodeURIComponent(a)}|${encodeURIComponent(b)}`,
      route: 'text',
      language: null,
      scroll: 0,
    });
    ctx.chrome.render();
  }
  // Markdown 离线导出（Word / PDF）：只对活动的 Markdown 标签启用，三种形态与草稿同口径
  reg.add({
    id: 'file.exportDocx', label: 'export.docx', group: 'file',
    enabled: () => {
      const tab = ctx.state.activeTab();
      return !!tab && tab.route === 'text' && tab.language === 'Markdown';
    },
    run: () => void ctx.docs.fileOps.exportMarkdown('docx'),
  });
  reg.add({
    id: 'file.exportPdf', label: 'export.pdf', group: 'file',
    enabled: () => {
      const tab = ctx.state.activeTab();
      return !!tab && tab.route === 'text' && tab.language === 'Markdown';
    },
    run: () => void ctx.docs.fileOps.exportMarkdown('pdf'),
  });
  reg.add({
    id: 'file.exportHtml', label: 'export.html', group: 'file',
    enabled: () => {
      const tab = ctx.state.activeTab();
      return !!tab && tab.route === 'text' && tab.language === 'Markdown';
    },
    run: () => void ctx.docs.fileOps.exportMarkdown('html'),
  });
  reg.add({
    id: 'file.exportReview', label: 'export.review', group: 'file',
    enabled: () => {
      const tab = ctx.state.activeTab();
      return !!tab && tab.route === 'text' && tab.language === 'Markdown';
    },
    run: () => void ctx.docs.fileOps.exportMarkdownReview('html'),
  });
  const readActiveMarkdownText = async (path: string): Promise<string | null> => {
    const live = ctx.state.activeTab()?.path === path && isSourceView(ctx.state.currentView) ? ctx.state.currentView.getContent() : undefined;
    const content = ctx.docs.store.getMarkdownContent(path);
    const source = live
      ?? (content?.kind === 'source' ? content.buffer.state.sliceDoc() : undefined)
      ?? (content?.kind === 'rich' ? content.kernel.getMarkdown() : undefined);
    if (source !== undefined) return source;
    if (!isRealFilePath(path)) return null;
    return textReadAll(path, await ctx.docs.currentEncoding(path));
  };
  reg.add({
    id: 'tools.assetInventory', label: 'act.assetInventory', group: 'tools',
    enabled: () => {
      const tab = ctx.state.activeTab();
      return !!tab && tab.route === 'text' && tab.language === 'Markdown';
    },
    run: () => {
      const tab = ctx.state.activeTab();
      if (tab?.language !== 'Markdown') return;
      void (async () => {
        try {
          const source = await readActiveMarkdownText(tab.path);
          if (source === null) { flash($t('action.unavailable')); return; }
          const baseDir = isRealFilePath(tab.path) ? dirOf(tab.path) : null;
          const [{ inspectDocumentAssets }, { openAssetInventoryDialog }] = await Promise.all([
            import('../../markdown-view/asset-refs'),
            import('../workflow-dialogs'),
          ]);
          const initial = inspectDocumentAssets(source, { baseDir });
          let report = initial;
          if (baseDir && initial.refs.some(r => r.resolvedPath && r.state !== 'outside_base')) {
            const candidates = Array.from(new Set(initial.refs.filter(r => r.resolvedPath && r.state !== 'outside_base').map(r => required(r.resolvedPath))));
            const stats = await inspectAssets(baseDir, candidates).catch(() => null);
            if (stats) {
              const info = new Map(stats.items.map(item => [item.path, item]));
              report = inspectDocumentAssets(source, {
                baseDir,
                exists: p => info.get(p)?.state === 'local',
                bytesOf: p => info.get(p)?.bytes,
              });
            }
          }
          openAssetInventoryDialog(report);
        } catch (err) {
          dlgAlert(errorText(err));
        }
      })();
    },
  });
  reg.add({
    id: 'tools.chapterDivide', label: 'act.chapterDivide', group: 'tools',
    enabled: () => {
      const tab = ctx.state.activeTab();
      return !!tab && tab.route === 'text' && tab.language === 'Markdown';
    },
    run: () => {
      const tab = ctx.state.activeTab();
      if (tab?.language !== 'Markdown') return;
      void (async () => {
        try {
          const source = await readActiveMarkdownText(tab.path);
          if (source === null) { flash($t('action.unavailable')); return; }
          const { openChapterSplitDialog } = await import('../workflow-dialogs');
          openChapterSplitDialog(source, 2, plan => {
            void (async () => {
              try {
                const { open: openDialog } = await loadDialogPlugin();
                const dir = await openDialog({ directory: true });
                if (typeof dir !== 'string' || !dir) return;
                let written = 0;
                for (const file of plan.files) {
                  const target = joinPath(dir, file.fileName);
                  await fileCreate(target);
                  const stat = await fileStat(target);
                  await textSave(target, file.content, 'UTF-8', 0, { len: stat.len, modifiedMs: stat.modifiedMs });
                  written++;
                }
                flash($tf('chapter.saved', written));
              } catch (err) {
                dlgAlert($tf('chapter.failed', errorText(err)));
              }
            })();
          });
        } catch (err) {
          dlgAlert(errorText(err));
        }
      })();
    },
  });
  reg.add({
    id: 'tools.recentChanges', label: 'act.recentChanges', group: 'tools',
    run: () => {
      void import('../panels').then(({ createRecentChangesPanel }) => {
        const panel = createRecentChangesPanel({
          onReverted: targetPath => {
            if (ctx.state.activeTab()?.path === targetPath) {
              flash($t('cmp.inputsChanged'));
            }
          },
        });
        const mask = overlayDialog($t('act.recentChanges'), panel, () => void 0);
        document.body.appendChild(mask);
        void panel.refresh();
      }).catch(() => flash($t('action.unavailable')));
    },
  });
  reg.add({
    id: 'file.save', label: 'act.save', shortcut: 'Ctrl+S', group: 'file', icon: 'save', tint: 'violet',
    enabled: () => {
      const t = ctx.state.activeTab();
      return !!t && t.route === 'text' && !isVirtualTab(t.path) && !ctx.state.tabLock.has(t.path)
        && (ctx.state.currentMarkdown?.path === t.path ? !ctx.state.currentMarkdown.isReadOnly
          : isSourceView(ctx.state.currentView) || isTableView(ctx.state.currentView) && ctx.state.currentView.canEdit);
    },
    run: () => {
      if (ctx.state.currentMarkdown) void ctx.docs.saveRichMarkdown(ctx.state.currentMarkdown.path);
      else if (isSourceView(ctx.state.currentView)) ctx.state.currentView.requestSave();
      else if (isTableView(ctx.state.currentView)) {
        const view = ctx.state.currentView; const tab = ctx.state.activeTab();
        if (!tab) return;
        void ctx.docs.saveCsvView(view, tab.path);
      } else flash($t('msg.noDirtyInView'));
    },
  });
  reg.add({
    id: 'file.saveAs', label: 'act.saveAs', shortcut: 'Ctrl+Shift+S', group: 'file', icon: 'saveAs', tint: 'slate',
    enabled: () => {
      const t = ctx.state.activeTab();
      // 草稿与 file.save 同口径放行（草稿的「保存」本就是另存）；对比/尾随台伪标签仍禁用
      return !!t && t.route === 'text' && !isVirtualTab(t.path);
    },
    run: () => {
      const tab = ctx.state.activeTab();
      if (!tab) return;
      if (isTableView(ctx.state.currentView) && (tab.language === 'CSV' || tab.language === 'TSV')) {
        const path = tab.path;
        const name = ctx.state.activeName() ?? 'untitled.csv';
        const table = ctx.docs.store.csv.get(path);
        if (!ctx.state.modeAccessOf(tab).canSaveAs) { flash($t('csv.editTooLarge')); return; }
        void ctx.docs.captureTable(path, 'copy').then(async value => {
          if (!value) throw new Error('CSV_EDIT_DISABLED');
          await ctx.docs.saveTextAs(value.content, name, value.encoding, path, true, table?.loadedDiskBaseline?.version?.bom);
        }).catch(error => dlgAlert($tf('err.saveAsFail', errorText(error))));
        return;
      }
      if (ctx.state.currentMarkdown?.path === tab.path) {
        const content = ctx.state.currentMarkdown.getContent();
        if (tab.path.startsWith('draft://')) void ctx.docs.saveDraftAs(content, tab.path);
        else void ctx.docs.saveTextAs(content, ctx.state.activeName() ?? 'untitled.md', 'UTF-8', tab.path);
        return;
      }
      if (tab.path.startsWith('draft://')) {
        // 草稿：与 Ctrl+S 同一收口——saveDraftAs（默认扩展名随语言，成功后标签关联新文件并关草稿）
        const content = isSourceView(ctx.state.currentView) ? ctx.state.currentView.getContent() : '';
        void ctx.docs.saveDraftAs(content, tab.path);
        return;
      }
      if (isSourceView(ctx.state.currentView)) {
        const view = ctx.state.currentView;
        const name = ctx.state.activeName() ?? 'untitled.txt';
        if (tab.language === 'CSV' || tab.language === 'TSV') {
          const path = tab.path;
          const table = ctx.docs.store.csv.get(path);
          if (table?.dirty) {
            void ctx.docs.captureTable(path, 'copy').then(async value => {
              if (!value) throw new Error('CSV_EDIT_DISABLED');
              await ctx.docs.saveTextAs(value.content, name, value.encoding, path, false, table.loadedDiskBaseline?.version?.bom);
            }).catch(error => dlgAlert($tf('err.saveAsFail', errorText(error))));
            return;
          }
          const body = serializeBufferedSave({ text: view.getContent(), markdownNewline: view.primaryNewline });
          const bom = ctx.docs.diskBaseline(path)?.version?.bom;
          void ctx.docs.currentEncoding(path)
            .catch(() => ctx.docs.diskBaseline(path)?.version?.encoding ?? 'UTF-8')
            .then(encoding => ctx.docs.saveTextAs(body, name, encoding, path, false, bom))
            .catch(error => dlgAlert($tf('err.saveAsFail', errorText(error))));
          return;
        }
        void ctx.docs.saveTextAs(view.getContent(), name, 'UTF-8', tab.path);
        return;
      }
      // 查看模式直接另存：整读 → 另存对话框。超编辑上限的流式查看面没有驻留全文，
      // text_read_all 后端同样拒绝整读：明确禁用这条路径并提示，不静默失败。
      if (!ctx.state.modeAccessOf(tab).canSaveAs
        && !ctx.docs.store.buffers.has(tab.path) && !ctx.docs.store.recovery.has(tab.path)) {
        flash($t('action.tooLarge'));
        return;
      }
      void (async () => {
        try {
          const raw = ctx.docs.store.buffers.get(tab.path)?.state.doc.toString() ?? ctx.docs.store.recovery.get(tab.path)?.content
            ?? await textReadAll(tab.path, await ctx.docs.currentEncoding(tab.path));
          await ctx.docs.saveTextAs(raw, ctx.state.activeName() ?? 'untitled.txt', await ctx.docs.currentEncoding(tab.path), tab.path);
        } catch (err) {
          dlgAlert($tf('err.saveAsFail', errorText(err)));
        }
      })();
    },
  });
  reg.add({
    id: 'file.closeTab', label: 'act.closeTab', shortcut: 'Ctrl+W', group: 'file', enabled: () => ctx.state.store.tabs.length > 0,
    run: () => ctx.docs.closeTabGuarded(ctx.state.store.activeIndex),
  });
  // 关闭全部（Ctrl+Shift+W；脏标签逐个走关闭守卫）
  reg.add({
    id: 'file.closeAll', label: 'act.closeAllTabs', shortcut: 'Ctrl+Shift+W', group: 'file', enabled: () => ctx.state.store.tabs.length > 0,
    run: () => ctx.state.closeAllTabs(),
  });
  // 重开最近关闭（表驱动派发注册）
  reg.add({
    id: 'file.reopen', label: 'act.reopenTab', shortcut: 'Ctrl+Shift+T', group: 'file',
    run: () => ctx.state.reopenClosedTab(),
  });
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
    const t = ctx.state.activeTab();
    if (!t) return false;
    if (ctx.state.modeOf(t) === 'md') return false;
    // 即时渲染：历史深度读渲染面自己（ProseMirror 的撤销栈）
    const markdown = ctx.state.currentMarkdown;
    if (markdown && markdown.path === t.path && typeof markdown.canUndo === 'function') return redo ? markdown.canRedo() : markdown.canUndo();
    // 撤销/重做只认活动实例上的编辑内核（结构入口），不认具体视图类。
    const state = activeInstance<{ view?: { state: Parameters<typeof ctx.undoDepth>[0] } }>()?.view?.state;
    const depth = state ? (redo ? ctx.redoDepth(state) : ctx.undoDepth(state)) : -1;
    return depth > 0;
  };
  const stepHistory = (redo: boolean): void => {
    const markdown = ctx.state.currentMarkdown;
    if (markdown && markdown.path === ctx.state.activeTab()?.path && typeof markdown.undo === 'function') { if (redo) markdown.redo(); else markdown.undo(); return; }
    if (redo) ctx.chrome.withEdit((v) => v.cmRedo());
    else ctx.chrome.withEdit((v) => v.cmUndo());
  };
  reg.add({ id: 'edit.undo', label: 'act.undo', shortcut: 'Ctrl+Z', group: 'edit', icon: 'undo', tint: 'teal', enabled: () => hasHistory(), run: () => stepHistory(false) });
  reg.add({ id: 'edit.redo', label: 'act.redo', shortcut: 'Ctrl+Y', group: 'edit', icon: 'redo', tint: 'teal', enabled: () => hasHistory(true), run: () => stepHistory(true) });
  reg.add({ id: 'edit.redoShift', label: 'act.redo', shortcut: 'Ctrl+Shift+Z', group: 'edit', enabled: () => hasHistory(true), run: () => stepHistory(true) });
  reg.add({ id: 'edit.cut', label: 'act.cut', shortcut: 'Ctrl+X', group: 'edit', icon: 'cut', tint: 'slate',     // 统一 PM 面（渲染预览/即时渲染）不接管 Ctrl+X：原生 cut 事件直接交 PM 处理（被这里 preventDefault 会取消原生剪切，剪贴板与文档都不变）
    enabled: () => isTextActive() && ctx.state.activeMode() !== 'md' && ctx.state.currentMarkdown?.path !== ctx.state.activeTab()?.path, run: () => ctx.chrome.withEdit((v) => v.cmCut()) });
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
      const markdown = ctx.state.currentMarkdown;
      const sel = markdown && markdown.path === ctx.state.activeTab()?.path ? markdown.copySelectionText() : document.getSelection()?.toString() ?? '';
      if (!isEditActive() && sel) {
        void writeClipboardText(sel);
        return;
      }
      // Markdown 复制委托视图守卫（cmCopy 空选区不写剪贴板、失败闪示），
      // 不得在此直读 state.selection——那会在空选区时把系统剪贴板清成空串）。
      ctx.chrome.withEdit((v) => v.cmCopy());
    },
  });
  reg.add({ id: 'edit.paste', label: 'act.paste', shortcut: 'Ctrl+V', group: 'edit', icon: 'paste', tint: 'amber',
    // 统一 PM 面（渲染预览/即时渲染）不接管 Ctrl+V：原生 paste 事件直接交 PM handlePaste 仲裁
    //（实测：被这里 preventDefault 就拿不到 text/html 与位图 files）
    enabled: () => isTextActive() && ctx.state.activeMode() !== 'md' && ctx.state.currentMarkdown?.path !== ctx.state.activeTab()?.path, run: () => {
    const tab = ctx.state.activeTab();
    const view = ctx.state.currentView;
    const pasteText = () => {
      if (ctx.state.activeTab() !== tab || ctx.state.currentView !== view || ctx.state.settings.readOnlyMode) return;
      ctx.chrome.withEdit((v) => v.cmPaste());
    };
    if (!tab || !ctx.docs.mdImageIngestContext(tab)) { pasteText(); return; }
    setTimeout(async () => {
      if (ctx.state.activeTab() !== tab || ctx.state.currentView !== view || ctx.state.settings.readOnlyMode) return;
      try {
        const { invoke } = await import('@tauri-apps/api/core');
        const img = await invoke<{ width: number; height: number; rgba_b64: string } | null>('clipboard_read_image');
        if (ctx.state.activeTab() !== tab || ctx.state.currentView !== view || ctx.state.settings.readOnlyMode) return;
        if (img?.width && img.height && img.rgba_b64) {
          const bin = atob(img.rgba_b64);
          const rgba = new Uint8Array(bin.length);
          for (let i = 0; i < bin.length; i++) rgba[i] = bin.charCodeAt(i);
          const png = await ctx.docs.rgbaToPng(rgba, img.width, img.height);
          if (png && ctx.state.activeTab() === tab && ctx.state.currentView === view && !ctx.state.settings.readOnlyMode) {
            void ctx.docs.ingestImageBytes(tab, async () => [{ bytes: png, mime: 'image/png', name: 'clipboard.png' }]);
            return;
          }
        }
      } catch { /* 图片不可用时回退文本粘贴。 */ }
      pasteText();
    }, 100);
  } });
  reg.add({ id: 'edit.selectAll', label: 'act.selectAll', shortcut: 'Ctrl+A', group: 'edit', enabled: isTextActive, run: () => ctx.chrome.withEdit((v) => v.cmSelectAll()) });
  // Markdown 源码的 Ctrl+/ 已让给形态切换（菜单 / 帮助同一约定）：注释切换改由菜单 / 右键 / 命令面板提供。
  reg.add({
    id: 'edit.toggleComment', label: 'act.toggleComment', group: 'edit',
    enabled: () => isEditActive() && hasMethod('cmToggleComment') && ctx.state.activeTab()?.language === 'Markdown',
    run: () => ctx.chrome.withEdit(v => v.cmToggleComment()),
  });
  reg.add({
    id: 'edit.column', label: 'act.column', short: 'tb.column', shortcut: 'Alt+C', group: 'edit', icon: 'column', tint: 'blue',
    checked: () => ctx.state.editStatus?.columnMode ?? false,
    // 只有源码编辑面承载列模式——按结构入口判定（即时渲染/预览/流式查看无入口即禁用）
    enabled: () => isEditActive() && hasMethod('toggleColumnMode'),
    run: () => ctx.chrome.withEdit((v) => v.toggleColumnMode()),
  });
  reg.add({
    id: 'edit.textTransform', label: 'act.textTransform', group: 'edit',
    enabled: () => isEditActive() && isSourceView(ctx.state.currentView),
    run: () => {
      const view = ctx.state.currentView;
      if (!isSourceView(view)) return;
      const cm = view.view;
      const sel = cm?.state.selection.main;
      const hasSelection = !!sel && sel.from !== sel.to;
      const from = hasSelection ? sel.from : 0;
      const to = hasSelection ? sel.to : (cm ? cm.state.doc.length : 0);
      const input = cm ? cm.state.doc.sliceString(from, to) : view.getContent();
      void import('../workflow-dialogs').then(({ openTextTransformDialog }) => {
        openTextTransformDialog(input, {
          readOnly: ctx.state.settings.readOnlyMode === true,
          onApply: nextText => {
            if (ctx.state.currentView !== view || nextText === input) return;
            if (cm) {
              cm.dispatch({ changes: { from, to, insert: nextText } });
              cm.focus();
            } else {
              view.applyFormatted(nextText);
            }
          },
        });
      }).catch(() => flash($t('action.unavailable')));
    },
  });
  reg.add({
    id: 'edit.format', label: 'act.format', shortcut: 'Ctrl+Shift+J', group: 'edit', icon: 'format', tint: 'teal',
    enabled: () => {
      const t = ctx.state.activeTab();
      // 守卫：>10MB 不整读格式化（性能红线）
      return (
        !!t &&
        (t.language === 'JSON' || t.language === 'XML') &&
        !t.path.startsWith('draft://') &&
        (ctx.docs.store.sizes.get(t.path) ?? 0) <= 10 * 1024 * 1024
      );
    },
    run: () => {
      const tab = ctx.state.activeTab();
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
          const raw = await textReadAll(tab.path, await ctx.docs.currentEncoding(tab.path));
          const pretty = tab.language === 'JSON' ? await formatJson(raw) : await formatXml(raw);
          ctx.docs.newDraft(pretty);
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
      const enc = await ctx.docs.currentEncoding(path);
      const raw = await textReadAll(path, enc);
      const preset = NL_PRESETS.find(p => p.id === id);
      if (!preset) throw new Error(`Unknown newline preset ${id}`);
      await ctx.docs.saveTextAs(convertEol(raw, preset.seq), nlSaveName(path, id), enc, path);
    } catch (err) {
      dlgAlert($tf('err.nlSaveFail', errorText(err)));
    }
  }
  function openNlConvertDialog(path?: string): void {
    const p = path ?? ctx.state.activeTab()?.path;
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
      const t = ctx.state.activeTab();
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
      enabled: () => isEditActive() && lineBatchAllowed(ctx.state.activeTab()?.language ?? null),
      run: () => ctx.chrome.withEdit((v) => v.lineBatch(b.op)),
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
      const t = ctx.state.activeTab();
      return !!t && t.route === 'text' && ctx.state.modeOf(t) !== 'view' && isRealFilePath(t.path) && activeReader()?.supportsReplace === true;
    },
    run: () => {
      // 即时渲染态切源码并带当前查找词展开替换行（与查找栏「▸」同一口径）；其余可替换面走自身入口。
      const t = ctx.state.activeTab();
      if (t && ctx.state.currentMarkdown?.path === t.path) ctx.chrome.replaceViaSource(t, ctx.state.currentMarkdown.needle);
      else activeReader()?.openReplace?.();
    },
  });
  reg.add({
    id: 'find.replacePreview', label: 'act.replacePreview', group: 'find',
    enabled: () => isEditActive() && isSourceView(ctx.state.currentView),
    run: () => {
      const tab = ctx.state.activeTab();
      const view = ctx.state.currentView;
      if (!tab || !isSourceView(view)) return;
      const body = document.createElement('div');
      body.className = 'ov-body rp-setup-dlg';
      const mkField = (label: string, el: HTMLInputElement) => {
        const l = document.createElement('label');
        l.className = 'form-field';
        const span = document.createElement('span');
        span.textContent = label;
        l.append(span, el);
        return l;
      };
      const findInput = document.createElement('input');
      findInput.className = 'dlg-input';
      findInput.type = 'text';
      const repInput = document.createElement('input');
      repInput.className = 'dlg-input';
      repInput.type = 'text';
      const mkCheck = (label: string) => {
        const l = document.createElement('label');
        l.style.cssText = 'display:inline-flex;gap:4px;align-items:center';
        const cb = document.createElement('input');
        cb.type = 'checkbox';
        l.append(cb, document.createTextNode(label));
        return { label: l, cb };
      };
      const caseOpt = mkCheck($t('rp.caseSensitive'));
      const wordOpt = mkCheck($t('rp.wholeWord'));
      const regexOpt = mkCheck($t('rp.regex'));
      const checks = document.createElement('div');
      checks.style.cssText = 'display:flex;gap:12px;flex-wrap:wrap;margin:8px 0';
      checks.append(caseOpt.label, wordOpt.label, regexOpt.label);
      const actions = document.createElement('div');
      actions.className = 'ov-row';
      actions.style.cssText = 'display:flex;gap:8px;justify-content:flex-end;margin-top:12px';
      const cancelBtn = document.createElement('button');
      cancelBtn.type = 'button';
      cancelBtn.className = 'dlg-btn';
      cancelBtn.textContent = $t('common.cancel');
      const previewBtn = document.createElement('button');
      previewBtn.type = 'button';
      previewBtn.className = 'dlg-btn primary';
      previewBtn.textContent = $t('rp.previewBtn');
      actions.append(cancelBtn, previewBtn);
      body.append(mkField($t('rp.findLabel'), findInput), mkField($t('rp.replaceLabel'), repInput), checks, actions);
      const mask = overlayDialog($t('act.replacePreview'), body, () => void 0);
      cancelBtn.addEventListener('click', () => mask.close());
      previewBtn.addEventListener('click', () => {
        const find = findInput.value;
        if (!find) return;
        const session = ctx.docs.store.ensure(tab.path);
        const text = view.getContent();
        const ref = {
          path: tab.path,
          origin: 'memory' as const,
          versionKey: `rev:${session.revision}`,
          sessionId: session.sessionId,
          revision: session.revision,
        };
        mask.close();
        void import('../workflow-dialogs').then(({ openReplacePreviewDialog }) => {
          openReplacePreviewDialog({
            text,
            sourceRef: ref,
            opts: {
              previewId: `rp-${Date.now()}`,
              find,
              replaceWith: repInput.value,
              caseSensitive: caseOpt.cb.checked,
              wholeWord: wordOpt.cb.checked,
              regex: regexOpt.cb.checked,
              readOnly: ctx.state.settings.readOnlyMode === true,
            },
            getCurrentRef: () => {
              const cur = ctx.docs.store.get(tab.path);
              if (!cur || ctx.state.activeTab()?.path !== tab.path || ctx.state.currentView !== view) return undefined;
              return { path: tab.path, origin: 'memory', versionKey: `rev:${cur.revision}`, sessionId: cur.sessionId, revision: cur.revision };
            },
            onApply: (nextText, count) => {
              if (ctx.state.currentView !== view) return;
              view.applyFormatted(nextText);
              flash($tf('rp.applied', count));
            },
          });
        }).catch(() => flash($t('action.unavailable')));
      });
      document.body.appendChild(mask);
      findInput.focus();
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
  return { loadDialogPlugin, openCompare, hasHistory, nlConvertSave, openNlConvertDialog, LINE_BATCH };
}
