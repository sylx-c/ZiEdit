import { isSourceView, isTableView } from './view-capabilities';
import { isCompositionKey } from '../common/composition-key';
import { listen } from '@tauri-apps/api/event';
import { fileStat, onDirChanged, type Settings } from '../common/ipc';
import { dlgConfirm, flash, initTitlebar } from './chrome';
import { startAutosaveTimers } from './autosave';
import { errorText, t as $t, tf as $tf } from '../common/i18n';
import { isVirtualTab } from '../common/paths';
import { viewModules as vm, ensureImagehost } from './view-modules';
import type { Workbench } from './app';
const shellBridge = (globalThis as { __zieditTest?: Record<string, unknown> }).__zieditTest;

export function runGlobalEvents(workbench: Workbench): void { // 本标签编辑锁，仅当前会话有效
  if (shellBridge) Object.assign(shellBridge, { markdownKernels: workbench.docs.markdownKernels, dirtyPaths: workbench.docs.store.dirty, store: workbench.state.store, tabLock: workbench.state.tabLock, getSettings: () => workbench.state.settings, setSettings: (v: Settings) => { workbench.state.settings = v; }, getMode: () => shellBridge._mode, getMarkdownSurface: () => workbench.state.currentMarkdown });

  initTitlebar(workbench.chrome.titlebarState);
  workbench.chrome.mountChrome();

  // ---- 侧栏（文件/大纲 + ⮂ 切最近） ----

  workbench.chrome.mountSidebar();

  // 侧栏拖宽（160–400）
  {
    const handle = document.getElementById('sbResize') as HTMLElement;
    let resizing = false;
    handle.addEventListener('mousedown', () => {
      resizing = true;
    });
    document.addEventListener('mousemove', e => {
      if (resizing) workbench.chrome.sidebarEl.style.width = `${Math.max(160, Math.min(400, e.clientX))}px`;
    });
    document.addEventListener('mouseup', () => {
      resizing = false;
    });
  }
  const activeTable = () => {
    const view = workbench.state.currentView;
    const table = isTableView(view) ? view.session : undefined;
    return table && table.path === workbench.state.store.active()?.path && workbench.docs.store.csv.get(table.path) === table
      ? table : undefined;
  };
  startAutosaveTimers({
    snapshotOwner: () => workbench.state.currentMarkdown ?? workbench.state.currentView,
    saveEpoch: () => workbench.docs.store.getSaveEpoch(workbench.state.store.active()?.path ?? ''),
    getSettings: () => workbench.state.settings.readOnlyMode ? { ...workbench.state.settings, autoSaveTarget: 'sidecar' } : workbench.state.settings,
    activeInfo: () => {
      const tab = workbench.state.store.active();
      if (!tab) return null;
      if (isVirtualTab(tab.path)) return null;
      return { path: tab.path, draft: tab.path.startsWith('draft://') };
    },
    isDirty: () => workbench.state.currentMarkdown?.isDirty === true || activeTable()?.dirty === true
      || (isSourceView(workbench.state.currentView) && !!workbench.state.editStatus?.dirty),
    canAutoWrite: () => {
      if (workbench.actions.isHistoryPending(workbench.state.store.active()?.path ?? '')) return false;
      const table = activeTable();
      return !table || (!table.pendingInput && table.canEdit && !workbench.state.tabLock.has(table.path)
        && !workbench.docs.store.readonly.has(table.path) && !workbench.docs.store.review.has(table.path));
    },
    content: () => {
      const table = activeTable();
      if (table) return workbench.docs.captureTable(table.path, 'snapshot');
      if (workbench.state.currentMarkdown) {
        const kernel = workbench.state.currentMarkdown.kernel;
        // 恢复快照是崩溃时的最后兜底副本：写回复核非 ok（写入器保真存疑）也要照常落盘，
        // 复核结论由直存路径向用户提示，不能让快照随之停写留下空窗；只有修订已变化（stale）才放弃本次
        if (kernel.state.doc.content.size >= 16_384 && typeof kernel.serializeVerifiedAsync === 'function') {
          return kernel.serializeVerifiedAsync().then(verified => (verified.review.status === 'stale' ? null : verified.snapshot.text));
        }
        const verified = kernel.serializeVerified();
        return verified.review.status === 'stale' ? Promise.resolve(null) : verified.snapshot.text;
      }
      const view = workbench.state.currentView;
      if (!isSourceView(view)) return Promise.resolve(null);
      // 切到源码后首次改正文才释放表格会话。在此之前仍按原记录拼装，避免 LF 缓冲覆盖格式和版本。
      const path = view.filePath;
      if (path && workbench.docs.store.csv.get(path)?.dirty) {
        return path === workbench.state.store.active()?.path ? workbench.docs.captureTable(path, 'snapshot') : Promise.resolve(null);
      }
      return view.snapshotContent();
    },
    contentRevision: () => workbench.state.currentMarkdown ? workbench.state.currentMarkdown.kernel.revision
      : isSourceView(workbench.state.currentView) ? workbench.state.currentView.contentRevision() : activeTable()?.patchRevision ?? 0,
    // 大文档快照降频的体量判据（廉价估计，1.5s 心跳里绝不全文序列化）
    sizeHint: () => workbench.state.currentMarkdown ? workbench.state.currentMarkdown.kernel.state.doc.content.size : isSourceView(workbench.state.currentView) ? workbench.state.currentView.contentSizeHint() : 0,
    snapshot: workbench.docs.writeSnapshot,
    onSnapshotFailed: error => flash($tf('snapshot.failed', errorText(error))),
    saveNow: () => workbench.docs.saveDirtyIfAny(false),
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
    const inOverlay = !!(ae?.closest('.ov-mask, .cmd-overlay, .ctx-menu, .menu-dropdown'));
    if (inOverlay) return;
    const inEditor = !!(ae?.closest('.cm-editor')); // IR 也是 CM6，编辑器焦点判定收窄到 .cm-editor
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
        workbench.chrome.menubarCtl?.open(mi);
        return;
      }
    }
    // 事件语义特例（不可表驱动）：Tab 系 / PageUp/Down / F11 / 编辑器内交还编辑器的组合键
    if (e.ctrlKey && e.key === 'Tab') {
      e.preventDefault();
      workbench.state.activateMruNext();
      return;
    }
    if ((e.ctrlKey || e.metaKey) && (e.key === 'PageUp' || e.key === 'PageDown')) {
      e.preventDefault();
      if (workbench.state.store.tabs.length > 1) {
        const d = e.key === 'PageDown' ? 1 : -1;
        workbench.state.store.activate((workbench.state.store.activeIndex + d + workbench.state.store.tabs.length) % workbench.state.store.tabs.length);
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
    // 编辑器内交还编辑器的组合：CM6 键位自带（Ctrl/Cmd+S 保存 / Ctrl/Cmd+B 加粗 / Ctrl/Cmd+F 查找均就地承载）
    if (inEditor) {
      const mod = e.ctrlKey || e.metaKey;
      const k = e.key.toLowerCase();
      // 即时渲染里代码块自带的 CodeMirror 没有保存键位：焦点在代码块里时 Ctrl/Cmd+S 不能在这里被让掉，
      // 要继续走到全局的保存派发（否则代码块里改完按 Ctrl/Cmd+S 毫无反应）
      const nested = !!ae?.closest('.cm-editor')?.closest('.md-prose, .md-pm-surface');
      if (mod && !e.shiftKey && !e.altKey && ((k === 's' && !nested) || k === 'b' || k === 'h')) return;
      // Ctrl/Cmd+F：CM6 自带 Mod-f；这里只拦下全局动作派发，避免查找栏被开两次
      if (mod && !e.shiftKey && !e.altKey && k === 'f') {
        e.preventDefault();
        return;
      }
    }
    // ProseMirror 即时渲染面内的原生键盘剪贴板事件：Ctrl/Cmd+C/X/V（含 Ctrl/Cmd+Shift+V）交还浏览器原生
    // copy/cut/paste，避免全局 reg.dispatch 的 preventDefault 阻断 PM 拿到 text/html 与位图 files。
    // 只认可编辑的 PM 根（含其内嵌代码块的 CodeMirror）：只读渲染预览里焦点落在滚动容器上，Ctrl+C 仍走全局 edit.copy——
    // 跨视口窗口的选区要从文档模型取文本，交给页面原生复制会缺一段。
    if (ae?.closest('.md-prose[contenteditable="true"], .md-prose [contenteditable="true"]')) {
      const mod = e.ctrlKey || e.metaKey;
      const k = e.key.toLowerCase();
      if (mod && !e.altKey && (k === 'x' || k === 'v' || (k === 'c' && !e.shiftKey))) return;
    }
    // 表驱动派发（Ctrl+N/O/S/W/…、Alt+Z/C、F5、Ctrl+=/-/0、Ctrl+, 等）
    if (workbench.actions.reg.dispatch(e)) e.preventDefault();
  });

  // 剪贴板贴图（浏览器开发态兼容路径——真 Chrome paste 事件正常派发；WebView2 中此监听不被触发）
  document.addEventListener('paste', e => {
    const ae = document.activeElement;
    if (ae?.closest('.ov-mask, .ctx-menu, .cmd-overlay, .menu-dropdown')) return; // 对话框/菜单内不劫持
    const dt = e.clipboardData;
    const f = dt ? vm.clipboardImageOf(dt) : null;
    if (!f) return; // 非图片剪贴板：交回默认粘贴
    const t = workbench.state.activeTab();
    const editorFocused = !!(e.target as HTMLElement | null)?.closest?.('.cm-editor');
    if (!t || !(editorFocused ? workbench.docs.mdEditableContext(t) : workbench.docs.mdImageIngestContext(t))) return;
    e.preventDefault();
    e.stopPropagation(); // 捕获阶段接管，避免 CM6 默认粘贴重复插入文本
    void workbench.docs.ingestImageBytes(t, async () => [await ensureImagehost().then(m => m.readImageFile(f))]);
  }, true);

  // 拖放：文件打开；文件夹路由为「打开文件夹」（树根切换，不再报错）。
  //  触发②：全为图片文件且落在 md 可编辑上下文 → 图床/本地入稿（混合拖放走原打开逻辑）
  void listen<{ paths: string[] }>('tauri://drag-drop', ev => {
    workbench.docs.hideDropOverlay();
    const paths = ev.payload.paths;
    if (workbench.docs.dropImagesIntoMd(paths)) return;
    for (const p of paths) {
      void fileStat(p)
        .then(async st => {
          if (st.isDir && !await dlgConfirm($tf('msg.confirmDropFolder', p))) return;
          await workbench.docs.openPath(p, undefined, st.isDir);
        })
        .catch(() => workbench.docs.openPath(p));
    }
  });

  void listen('tauri://drag-enter', () => workbench.docs.showDropOverlay());
  void listen('tauri://drag-leave', () => workbench.docs.hideDropOverlay());

  // ---- 目录变更实时同步：后端防抖推送受影响目录，前端只做定向增量刷新 ----
  let unlistenDirChanged: (() => void) | null = null;
  let dirWatchDisposed = false;
  void onDirChanged(dirs => workbench.chrome.sidebarHost.refreshDirs(dirs))
    .then(unlisten => {
      if (dirWatchDisposed) unlisten();
      else unlistenDirChanged = unlisten;
    })
    .catch(err => console.warn('dir_watch_listen', String(err)));
  window.addEventListener('beforeunload', () => {
    dirWatchDisposed = true;
    unlistenDirChanged?.();
    workbench.chrome.sidebarHost.dispose();
  });
  // 网络盘/SMB 无事件通知时的兜底：窗口重新获焦后节流（≥1s）定向刷新当前根
  let lastFocusRefresh = 0;
  window.addEventListener('focus', () => {
    const now = Date.now();
    if (now - lastFocusRefresh < 1000) return;
    lastFocusRefresh = now;
    workbench.chrome.sidebarHost.refreshOnFocus();
  });
}
