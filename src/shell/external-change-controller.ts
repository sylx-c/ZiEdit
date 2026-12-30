import { parseError } from '../common/errors';
import { listen } from '@tauri-apps/api/event';
import { pollingPaused, setTrayHidden } from '../common/webview-idle';
import { isSourceView, isTableView } from './view-capabilities';
import {
  backupListForFile, backupReadSnapshot, fileStat, historyApply, historyPrepare, textReadAll, textTargetVersion,
  type HistoryRef, type HistoryRevision, type TabState,
} from '../common/ipc';
import { captureDocument } from './document-revision';
import type { PreparedHistory, ProtectionActions } from './snapshot-history';
import { writeReceipt } from '../common/operation-state';
import type { DiskBaseline } from '../common/editor-buffer';
import { flash } from './chrome';
import { errorText, t as $t } from '../common/i18n';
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

  function noteLoaded(path: string, { len, modifiedMs, version }: DiskBaseline): void {
    externalChanges.recordLoaded(path, { len, modifiedMs, ...(version && { version }) });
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

  /** 表格必须从原记录和补丁重新拼装全文，不得使用离场前的源码。 */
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
    if (!ctx.docs.confirmTableInput(path)) return;
    const { isCurrent, dirty } = captureReloadTarget(tab);
    const table = hasTableEditsOnly(path);
    if (table && !await ctx.docs.snapshotTable(path)) {
      flash($t('conflict.tableReloadBlocked'));
      return;
    }
    // 只有未保存的编辑需要先保住；已转净的标签没有可丢内容，不多写一份恢复记录。
    const content = dirty && !table ? memoryTextOf(path) ?? ctx.docs.store.recovery.get(path)?.content : undefined;
    // 脏却取不到可落快照的全文：同样是「没保住」，中止。
    if (dirty && !table && content === undefined) {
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
  async function openConflictCompare(path: string): Promise<void> {
    let content = memoryTextOf(path);
    if (hasTableEditsOnly(path) && ctx.docs.store.csv.has(path)) {
      try {
        const value = await ctx.docs.captureTable(path, 'compare');
        if (ctx.state.activeTab()?.path !== path) return;
        content = value?.content;
      } catch { flash($t('conflict.compareUnavailable')); return; }
    }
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

  const pendingHistory = new Set<string>();
  const isHistoryPending = (path: string) => pendingHistory.has(path);
  const canRestore = (tab: TabState): boolean => ctx.state.activeTab() === tab && snapshotHistoryAvailable(tab)
    && !ctx.state.settings.readOnlyMode && !ctx.state.tabLock.has(tab.path) && !ctx.docs.store.readonly.has(tab.path)
    && !ctx.docs.store.review.has(tab.path);

  /** 一次预检只绑定一个会话。原件与未保存编辑由后端分别保护，绝不对编辑器调用普通保存。 */
  async function prepareHistory(tab: TabState, historyRef: HistoryRef): Promise<PreparedHistory> {
    const path = tab.path;
    if (!canRestore(tab) || isHistoryPending(path) || !ctx.docs.confirmTableInput(path)) throw new Error('HISTORY_CHANGED');
    const store = ctx.docs.store;
    const ticket = store.capture(path);
    const { isCurrent } = captureReloadTarget(tab);
    const view = ctx.state.currentView;
    const session = isTableView(view) ? view.session : undefined;
    const patchRevision = session?.patchRevision;
    const current = () => isCurrent() && canRestore(tab) && store.bound(ticket) && ctx.state.currentView === view
      && session?.patchRevision === patchRevision && !session?.pendingInput
      && !(isSourceView(view) && view.view.composing) && !ctx.state.currentMarkdown?.kernel.view?.composing;
    pendingHistory.add(path);
    try {
      const table = session ? await ctx.docs.captureTable(path, 'copy') : null;
      if (!current() || (session && !table)) throw new Error('HISTORY_CHANGED');
      const base = session?.loadedDiskBaseline ?? store.loadedDiskBaselineOf(path);
      const encoding = table?.encoding ?? base?.version?.encoding ?? await ctx.docs.currentEncoding(path);
      if (!current()) throw new Error('HISTORY_CHANGED');
      const source = isSourceView(view) ? view : null;
      const input = captureDocument(store, path, {
        purpose: 'restore', live: source ? { text: source.getContent(), composing: source.view.composing } : undefined,
        table: table ? { committed: table.content, pending: false } : undefined,
        format: { encoding, newline: source?.primaryNewline, mixed: source?.newlineIsMixed },
      });
      if (!input || typeof input.payload !== 'string' || input.source === 'draft' || input.source === 'disk' || input.source === 'history' || input.readOnly) {
        throw new Error('HISTORY_CHANGED');
      }
      const revision: HistoryRevision = {
        sessionId: input.sessionId, path, pathEpoch: input.pathEpoch, revision: input.revision, saveEpoch: input.saveEpoch,
        dirty: input.dirty, readOnly: input.readOnly, source: input.source, payload: input.payload,
        format: { ...input.format, delimiter: table?.delimiter },
      };
      const version = base?.version ?? await textTargetVersion(path, encoding);
      if (!current() || version.absent || !base || version.modifiedMs !== base.modifiedMs || version.len !== base.len) {
        throw new Error('EXTERNAL_CHANGED');
      }
      const review = await historyPrepare(path, version, historyRef, revision);
      const cancel = () => historyApply(review.reviewId, revision, 'cancel');
      if (!current()) {
        await cancel();
        throw new Error('HISTORY_CHANGED');
      }
      return { ...review, submit: async decision => {
        let watch: ReturnType<typeof setInterval> | undefined;
        try {
          if (decision === 'cancel' || !current()) {
            await cancel();
            return decision === 'cancel' ? 'cancelled' : 'blocked';
          }
          // 原生保护和回读期间也可能换签或收到新输入。取消仅阻止尚未提交的写入。
          watch = setInterval(() => {
            if (current()) return;
            clearInterval(watch);
            void cancel().catch(error => console.warn('History cancellation', error));
          }, 100);
          const result = await historyApply(review.reviewId, revision, decision);
          clearInterval(watch);
          if (!result) return 'cancelled';
          const receipt = writeReceipt(result.stat, current(), path);
          if (receipt.message) flash(receipt.message);
          if (receipt.state === 'review') {
            if (store.bound(ticket)) store.review.set(path, true);
            return 'review';
          }
          if (receipt.applyToSession) {
            const previousEncoding = store.encoding.get(path);
            store.encoding.set(path, review.historyRef.format.encoding);
            const loaded = await reloadDocument(path, result.stat, current);
            if (loaded === 'reloaded') return 'restored';
            if (store.bound(ticket)) {
              if (previousEncoding) store.encoding.set(path, previousEncoding);
              else store.encoding.delete(path);
            }
          }
          // 原件已变为历史版，但编辑区有更新或回读失败。保留旧基线，不能自动用新编辑覆盖原件。
          if (store.bound(ticket)) {
            store.review.set(path, true);
            showConflictBar(path);
          }
          if (receipt.applyToSession) flash($t('operation.staleWrite'));
          return 'stale';
        } catch (error) {
          if (parseError(error).code === 'PROTECTION_REVIEW_REQUIRED' || ctx.docs.reviewWrite(error, ticket)) {
            if (store.bound(ticket)) store.review.set(path, true);
            flash(errorText(error));
            return 'review';
          }
          throw error;
        } finally {
          if (watch !== undefined) clearInterval(watch);
          pendingHistory.delete(path);
        }
      } };
    } catch (error) {
      pendingHistory.delete(path);
      throw error;
    }
  }

  function compareWithDisk(content: string, target: string, a: string, b: string): void {
    const pseudo = CONFLICT_COMPARE_PREFIX + encodeURIComponent(target);
    ctx.state.conflictCompareText.set(pseudo, content);
    ctx.state.compareLabels.set(pseudo, { a, b });
    ctx.state.store.open({ path: pseudo, route: 'text', language: null, scroll: 0 });
    ctx.chrome.render();
  }

  const protectionActions: ProtectionActions = {
    openDraft: content => {
      ctx.docs.newDraft(content);
      const draft = ctx.state.activeTab();
      if (!draft?.path.startsWith('draft://')) throw new Error($t('rec.openFailed'));
      draft.draftContent = content;
      ctx.chrome.setTabDirty(draft.path, true);
    },
    compare: (content, target, label) => compareWithDisk(content, target, label, $t('protect.currentDisk')),
  };
  reg.add({
    id: 'tools.protectionCopies', label: 'act.protectionCopies', group: 'tools',
    run: () => void import('./snapshot-history')
      .then(({ openProtectionCopies }) => openProtectionCopies(protectionActions))
      .catch(error => flash(errorText(error))),
  });

  function openSnapshotHistoryPanel(): void {
    const tab = ctx.state.activeTab();
    if (!tab || !snapshotHistoryAvailable(tab)) return;
    const path = tab.path;
    const session = ctx.docs.store.get(path);
    const stillOpen = () => ctx.state.activeTab() === tab && tab.path === path && ctx.docs.store.get(path) === session;
    void import('./snapshot-history')
      .then(({ openSnapshotHistory, openProtectionCopies }) => {
        if (!stillOpen() || !snapshotHistoryAvailable(tab)) return;
        openSnapshotHistory({
          path,
          list: () => backupListForFile(path),
          read: backupPath => backupReadSnapshot(path, backupPath, true),
          isDirty: () => ctx.docs.store.dirty.get(path) === true,
          memoryText: async () => {
            if (!stillOpen()) return;
            if (isTableView(ctx.state.currentView)) return (await ctx.docs.captureTable(path, 'compare'))?.content;
            return memoryTextOf(path);
          },
          compareFiles: (snapshotPath, currentPath) => openCompare(snapshotPath, currentPath),
          compareMemory: (text, snapshotPath, label) => compareWithDisk(text, snapshotPath, $t('snap.currentEdit'), label),
          canRestore: () => stillOpen() && canRestore(tab),
          prepare: ref => prepareHistory(tab, ref),
          openProtection: () => openProtectionCopies({ ...protectionActions, target: path }),
          saveCopy: async ({ content, historyRef }) => {
            const name = path.split(/[\\/]/).pop() || 'history.txt';
            await ctx.docs.saveTextAs(content, name, historyRef.format.encoding, path, true, historyRef.format.bom);
          },
          backupDisabled: () => ctx.state.settings.backupEnabled === false || (ctx.state.settings.backupKeep ?? 3) <= 0,
          openBackupSettings: () => ctx.chrome.openSettings({ group: 'files', focus: 'backupDir' }),
        });
      })
      .catch(error => flash(errorText(error)));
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
  return { deletedPaths, captureReloadTarget, reloadDocument, externalChanges, noteLoaded, keepRecoveryOnReload, showConflictBar, removeConflictBar, syncConflictBars, keepConflictEdits, memoryTextOf, reloadConflicting, openConflictCompare, snapshotHistoryAvailable, openSnapshotHistoryPanel, isHistoryPending, checkExternal, reloadActiveTab, disposeExternalPoll };
}
