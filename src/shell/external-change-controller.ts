import { listen } from '@tauri-apps/api/event';
import { pollingPaused, setTrayHidden } from '../common/webview-idle';
import { isSourceView, isTableView } from './view-capabilities';
import { backupListForFile, backupReadSnapshot, fileStat, textReadAll, type TabState } from '../common/ipc';
import type { DiskBaseline } from '../common/editor-buffer';
import { flash } from './chrome';
import { t as $t } from '../common/i18n';
import { isRealFilePath } from '../common/paths';
import { CONFLICT_COMPARE_PREFIX } from '../common/tab-title';
import { ConflictBar } from './conflict-bar';
import { ExternalChangeCoordinator } from './external-changes';
import type { ActionRegistryCtx } from './action-registry';
import type { createActionTools } from './action-registry';
import type { registerFileEditActions } from './actions/file-edit-actions';

export function createExternalChangeController(ctx: ActionRegistryCtx, tools: ReturnType<typeof createActionTools>, files: ReturnType<typeof registerFileEditActions>) {
  const { reg } = tools;
  const { openCompare } = files;
  // ---- 文件重载（F5 手动 + 活动标签 mtime 轮询自动检测） ----
  // 外部修改状态记录在文档会话（按路径）：探测到冲突时 externalState(path).status === 'conflict'，
  // 「保留编辑」/保存收口/重载由状态机自身复位。不再用独立 Set——它不随关标签清理，
  // 重开同一路径会误报「外部修改」。
  const deletedPaths = ctx.docs.store.deleted; // 文件已不在（外部删除/移走）的路径（标记）
  function captureReloadTarget(tab: TabState) {
    const path = tab.path;
    const ticket = ctx.docs.store.capture(path);
    const saveEpoch = ctx.docs.store.getSaveEpoch(path); // 保存收口会推进 saveEpoch：旧探测据此作废
    const mount = ctx.mountEpoch.value;
    const dirty = ctx.docs.store.dirty.get(path) === true;
    const isCurrent = () => ctx.state.activeTab() === tab && tab.path === path && ticket.session.path === path
      && ctx.docs.store.unchanged(ticket) && ctx.docs.store.getSaveEpoch(path) === saveEpoch
      && ctx.mountEpoch.value === mount && (ctx.docs.store.dirty.get(path) === true) === dirty;
    return { isCurrent, dirty };
  }

  /** 成功读取前保留旧视图、缓冲、恢复快照及已读基线。 */
  async function reloadDocument(path: string, observed: DiskBaseline, isCurrent: () => boolean): Promise<'reloaded' | 'readError' | 'busy'> {
    return ctx.docs.fileOps.reloadDocument(path, observed, isCurrent);
  }

  const externalChanges = new ExternalChangeCoordinator({
    state: path => ctx.docs.store.externalState(path),
    stat: async path => {
      const stat = await fileStat(path);
      if (stat.isDir) throw new Error('NOT_FOUND');
      return { len: stat.len, modifiedMs: stat.modifiedMs };
    },
    isDirty: path => ctx.docs.store.dirty.get(path) === true,
    reload: reloadDocument,
  });

  function noteLoaded(path: string, { len, modifiedMs }: DiskBaseline): void {
    externalChanges.recordLoaded(path, { len, modifiedMs });
    ctx.docs.store.mtimes.set(path, modifiedMs);
    ctx.docs.store.sizes.set(path, len);
  }

  // ---- 冲突条三动作：脏标签遇外部修改绝不静默覆盖 ----
  // 「重新加载磁盘版」期间保留刚写的恢复快照（见 reloadDocument 的 F5 弃快照口径）。
  const keepRecoveryOnReload = new Set<string>();

  const conflictBarProbes = new Set<string>();
  function showConflictBar(path: string): void {
    if (ctx.chrome.conflictBars.has(path) || conflictBarProbes.has(path)) return;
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
        if (!ctx.state.store.tabs.some(t => t.path === path) || ctx.chrome.conflictBars.has(path)) return;
        ctx.chrome.conflictBars.set(path, new ConflictBar(path, {
          keep: () => keepConflictEdits(path),
          reload: () => reloadConflicting(path),
          compare: () => openConflictCompare(path),
        }, { diskReadable }));
        syncConflictBars();
      });
  }

  function removeConflictBar(path: string): void {
    ctx.chrome.conflictBars.get(path)?.destroy();
    ctx.chrome.conflictBars.delete(path);
  }

  /** 只有活动标签的冲突条占据编辑器顶部；其余离屏保留，切回时原样复用。标签已不在的条回收。 */
  function syncConflictBars(): void {
    const active = ctx.state.activeTab()?.path;
    for (const [path, bar] of [...ctx.chrome.conflictBars]) {
      if (!ctx.state.store.tabs.some((t) => t.path === path)) {
        removeConflictBar(path);
        continue;
      }
      if (path === active) bar.attach(ctx.chrome.conflictSlot);
      else bar.detach();
    }
  }

  /** 「保留当前编辑」：内存内容、脏标与原 loaded 基线原样保留；后续保存仍受 expected 冲突保护。 */
  function keepConflictEdits(path: string): void {
    externalChanges.keepEditing(path);
    removeConflictBar(path);
    ctx.chrome.renderStatus();
    ctx.chrome.renderTabs();
  }

  /** 未保存内容只存在于 CSV 表格的记录补丁里（覆盖在已读基线上；磁盘已被改写时基线无从重建）：
   *  没有可落盘的全文，也不得拿驻留的源码缓冲顶替——那里面没有单元格修改。 */
  const hasTableEditsOnly = (path: string): boolean =>
    ctx.state.activeTab()?.path === path && isTableView(ctx.state.currentView) && ctx.state.currentView.dirty;

  /** 当前内存文本（LF）：富文本会话经 writer 取文本（按 revision 缓存）；活动源码视图的权威在
   *  视图自身的编辑器状态（缓冲只在切走时捕获），其余取驻留缓冲。 */
  function memoryTextOf(path: string): string | undefined {
    const content = ctx.docs.store.getMarkdownContent(path);
    if (content?.kind === 'rich') return content.kernel.getMarkdown();
    if (ctx.state.activeTab()?.path === path && isSourceView(ctx.state.currentView)) {
      return ctx.state.currentView.getContent();
    }
    if (hasTableEditsOnly(path)) return undefined;
    return ctx.docs.store.buffers.get(path)?.state.doc.toString();
  }

  /** 「重新加载磁盘版」：先为当前内存内容建立可恢复快照；快照失败或超限跳过则中止，不丢内容。 */
  async function reloadConflicting(path: string): Promise<void> {
    const tab = ctx.state.activeTab();
    if (!tab || tab.path !== path) return;
    const { isCurrent, dirty } = captureReloadTarget(tab);
    // 未保存内容只在表格的记录补丁里：没有可落快照的全文（驻留的源码缓冲、旧快照都不含单元格修改），
    // 不得跳过快照直接重载（契约：失败则中止不丢内容）。提示说明原因，并指向显式放弃的出口 F5（确认后丢弃）。
    if (hasTableEditsOnly(path)) {
      flash($t('conflict.tableReloadBlocked'));
      return;
    }
    // 只有未保存的编辑需要先保住；已转净的标签没有可丢内容，不多写一份恢复记录。
    const content = dirty ? memoryTextOf(path) ?? ctx.docs.store.recovery.get(path)?.content : undefined;
    // 脏却取不到可落快照的全文：同样是「没保住」，中止。
    if (dirty && content === undefined) {
      flash($t('conflict.snapshotFailed'));
      return;
    }
    if (content !== undefined && !(await ctx.docs.writeSnapshot(path, content, false))) {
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
    ctx.state.conflictCompareText.set(pseudo, content); // 再次点击即以最新内存文本重新冻结
    ctx.state.compareLabels.delete(pseudo); // 冲突对比用默认标签
    ctx.state.store.open({ path: pseudo, route: 'text', language: null, scroll: 0 });
    ctx.chrome.render();
  }

  /** 历史快照面板只对可编辑的真实文件开放：草稿与各类伪标签没有磁盘历史。 */
  function snapshotHistoryAvailable(tab: TabState | null): boolean {
    return !!tab && tab.route === 'text' && isRealFilePath(tab.path) && (ctx.docs.store.sizes.get(tab.path) ?? 0) <= ctx.EDIT_LIMIT;
  }

  /** 历史快照写回文档：源码编辑面整篇替换后走正常保存（保存前自动再滚一份备份，被替换的当前版本仍留在
   *  历史里，恢复本身可以再被恢复）；原本在渲染 / 表格形态的文档，保存后回到原形态。 */
  async function restoreSnapshotText(path: string, text: string): Promise<boolean> {
    const tab = ctx.state.activeTab();
    if (!tab || tab.path !== path || ctx.state.settings.readOnlyMode === true || ctx.state.tabLock.has(path)) return false;
    const mode = ctx.state.modeOf(tab);
    const back = (): void => {
      if (mode !== 'edit' && ctx.state.activeTab()?.path === path) ctx.state.setMode(tab, mode);
    };
    if (mode !== 'edit') ctx.state.setMode(tab, 'edit');
    // 挂载是异步的：等源码编辑面就位（与「渲染预览发起替换」同一口径），超时如实失败
    const started = Date.now();
    while (!(isSourceView(ctx.state.currentView)) && ctx.state.activeTab()?.path === path && Date.now() - started < 2500) {
      await new Promise<void>(resolve => setTimeout(resolve, 50));
    }
    const view = isSourceView(ctx.state.currentView) ? ctx.state.currentView : null;
    // 文档有未保存修改时先保存一次：确认框承诺「未保存的修改会先留存在历史里」，而写前备份只留磁盘上的
    // 旧版本——不先保存，这批修改会随整篇替换一起丢掉。保存失败时保存路径已给出提示，这里如实回报。
    if (view !== null && ctx.docs.store.dirty.get(path) === true) {
      await view.save();
      if (ctx.docs.store.dirty.get(path) === true) {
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
    const saved = ctx.docs.store.dirty.get(path) !== true; // 保存失败时保存路径已给出提示，这里只如实回报结果
    back();
    return saved;
  }

  function openSnapshotHistoryPanel(): void {
    const tab = ctx.state.activeTab();
    if (!tab || !snapshotHistoryAvailable(tab)) return;
    const path = tab.path;
    void import('./snapshot-history')
      .then(({ openSnapshotHistory }) => {
        if (ctx.state.activeTab()?.path !== path || !snapshotHistoryAvailable(ctx.state.activeTab())) return;
        openSnapshotHistory({
          path,
          list: () => backupListForFile(path),
          read: backupPath => backupReadSnapshot(path, backupPath),
          isDirty: () => ctx.docs.store.dirty.get(path) === true,
          memoryText: () => memoryTextOf(path),
          compareFiles: (snapshotPath, currentPath) => openCompare(snapshotPath, currentPath),
          // 未保存内容与快照文件并排：A 侧是冻结的内存文本，B 侧是磁盘上的快照（复用冻结对比的伪标签通道）
          compareMemory: (memoryText, snapshotPath, label) => {
            const pseudo = CONFLICT_COMPARE_PREFIX + encodeURIComponent(snapshotPath);
            ctx.state.conflictCompareText.set(pseudo, memoryText);
            ctx.state.compareLabels.set(pseudo, { a: $t('snap.currentEdit'), b: label });
            ctx.state.store.open({ path: pseudo, route: 'text', language: null, scroll: 0 });
            ctx.chrome.render();
          },
          canRestore: () => snapshotHistoryAvailable(ctx.state.activeTab()) && ctx.state.settings.readOnlyMode !== true && !ctx.state.tabLock.has(path),
          restore: text => restoreSnapshotText(path, text),
          backupDisabled: () => ctx.state.settings.backupEnabled === false || (ctx.state.settings.backupKeep ?? 3) <= 0,
          openBackupSettings: () => ctx.chrome.openSettings({ group: 'files', focus: 'backupDir' }),
        });
      })
      .catch(() => flash($t('action.unavailable')));
  }

  async function checkExternal(path: string): Promise<void> {
    const tab = ctx.state.activeTab();
    const session = ctx.docs.store.get(path);
    if (!tab || tab.path !== path || !ctx.docs.store.snapshot(path).loadedDiskBaseline
      || !isRealFilePath(path) || ctx.state.viewStatus?.follow) return;
    const { isCurrent } = captureReloadTarget(tab);
    const priorStatus = ctx.docs.store.externalState(path).status;
    const result = await externalChanges.check(path, { isCurrent });
    if (result === 'busy' || ctx.state.activeTab()?.path !== path || ctx.docs.store.get(path) !== session) return;
    if (result === 'reloaded') {
      flash($t('msg.reloaded'));
    } else if (result === 'unchanged' && deletedPaths.delete(path)) {
      ctx.chrome.renderStatus();
      ctx.chrome.renderTabs();
    } else if (result === 'conflict' && priorStatus !== 'conflict') {
      deletedPaths.delete(path);
      ctx.chrome.renderStatus();
      ctx.chrome.renderTabs();
      showConflictBar(path);
    } else if (result === 'deleted' && !deletedPaths.has(path)) {
      deletedPaths.add(path);
      ctx.chrome.renderStatus();
      ctx.chrome.renderTabs();
      flash($t('msg.fileDeleted'));
    } else if (result === 'readError' && priorStatus !== 'readError') {
      flash($t('msg.reloadFailed'));
    }
  }

  reg.add({
    id: 'file.reload', label: 'act.reload', shortcut: 'F5', group: 'file',
    enabled: () => {
      const t = ctx.state.activeTab();
      return !!t && isRealFilePath(t.path);
    },
    run: () => reloadActiveTab(ctx.state.activeTab(), true),
  });
  async function reloadActiveTab(tab: TabState | null | undefined, confirmDirty: boolean): Promise<void> {
    return ctx.docs.fileOps.reloadActiveTab(tab, confirmDirty);
  }
  const pollActiveIfVisible = (): void => {
    if (pollingPaused()) return;
    const path = ctx.state.activeTab()?.path;
    if (path && !deletedPaths.has(path)) void checkExternal(path);
  };
  const onFocusCheck = (): void => {
    setTrayHidden(false);
    const path = ctx.state.activeTab()?.path;
    if (path) void checkExternal(path);
  };
  const onVisibilityCheck = (): void => {
    if (!pollingPaused()) onFocusCheck();
  };
  window.addEventListener('focus', onFocusCheck);
  document.addEventListener('visibilitychange', onVisibilityCheck);
  // 窗口隐藏期间暂停轮询，恢复可见时立即补检；已确认删除的标签不循环探测。
  let externalPollTimer: ReturnType<typeof setInterval> | null = setInterval(pollActiveIfVisible, 2000);
  let stopRestore: (() => void) | undefined;
  if ('__TAURI_INTERNALS__' in window) {
    void listen('ziedit://window-restored', () => {
      if (externalPollTimer === null) return;
      onFocusCheck();
    }).then(off => {
      if (externalPollTimer === null) off();
      else stopRestore = off;
    }).catch(error => console.warn('window-restored', String(error)));
  }
  function disposeExternalPoll(): void {
    if (externalPollTimer !== null) {
      clearInterval(externalPollTimer);
      externalPollTimer = null;
    }
    window.removeEventListener('focus', onFocusCheck);
    document.removeEventListener('visibilitychange', onVisibilityCheck);
    stopRestore?.();
    stopRestore = undefined;
  }
  return { deletedPaths, captureReloadTarget, reloadDocument, externalChanges, noteLoaded, keepRecoveryOnReload, showConflictBar, removeConflictBar, syncConflictBars, keepConflictEdits, memoryTextOf, reloadConflicting, openConflictCompare, snapshotHistoryAvailable, openSnapshotHistoryPanel, checkExternal, reloadActiveTab, disposeExternalPoll };
}
