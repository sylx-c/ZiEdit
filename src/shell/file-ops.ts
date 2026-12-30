import type { WorkbenchState } from './workbench-state';
import type { DocumentSessionService } from './document-session-service';
import type { ChromeService } from './chrome-service';
import { isStreamView, isTableView, isSourceView } from './view-capabilities';
/**
 * 文件操作：打开 / 保存 / 另存 / 重载 / 改名 / 关闭守卫。写盘只经 textSave（expected 已读基线 + 原子写 + 备份）。
 * - 打开 openPath / openFileIntoTab：并行申请目录授权（zassetAllow），记元信息（noteLoaded）、开标签、目录跟随、定位行；
 *   >10MiB 走流式查看面只提示不拦。
 * - 保存路由 saveDirtyTab：草稿 → 另存为；活动标签 → saveDirtyIfAny（PM 富文本经保存队列按 revision 收口，草稿的富文本走 saveDraftAs；
 *   CSV 走补丁；只读模式拒绝；源码编辑面走视图自身的 save()）；后台标签 → 驻留缓冲保存；只剩恢复快照的标签 → 按快照内容落盘。
 * - 另存为 saveTextAs 返回落盘目标路径（null = 取消/失败），脏关闭守卫依赖其真假语义；草稿另存后弃草稿态并关旧标签。
 * - reloadDocument：clean 热刷新「完整读取成功才替换内容」，失败保留旧内容与基线；reloadActiveTab：F5 / 冲突条的重载入口，脏则先确认。
 * - closeTabGuarded：脏标签三键守卫；关闭自动保存开启时先保存，保存失败则保留标签。
 * - promptRename / finishRename：磁盘改名成功后才迁移标签、文档会话、模式 / 换行 / 锁等按路径驻留的状态，必要时重挂视图。
 * 依赖方向：app → file-ops → common/ipc、shell/external-changes、shell/autosave；不 import 其它壳层装配模块。
 * 本模块不保存文档状态：缓冲、脏标、编码、基线都在文档会话（ctx.docs.store），这里只做读写盘与标签生命周期。
 */
import { parseError } from '../common/errors';
import { beginQueuedSave, captureDocument, revisionCurrent } from './document-revision';
import { writeErrorReceipt, writeReceipt } from '../common/operation-state';
import { confirmWriteTarget } from './save-target';
import { withWebviewBusy } from '../common/webview-idle';
import { ooxmlClose, fileRename, pathsRenameRecords, openFile, zassetAllow, recentAdd, textOpen, textOpenMemoInvalidate, textSave, textRefresh, textReadAll, fileStat, fontRead, imageWrite, defaultImageDir, recoveryDiscard, deleteToTrash, type OpenedInfo, type TabState } from '../common/ipc';

import { sameDiskBaseline, type ExternalChangeCoordinator } from './external-changes';
import { serializeBufferedSave, type DiskBaseline } from '../common/editor-buffer';
import { dlgAlert, dlgConfirm, dlgPrompt, flash, overlayDialog, type OverlayMask } from './chrome';
import { closeActionFor } from './autosave';
import { errorText, t as $t, tf as $tf } from '../common/i18n';
import { normLocal, dirOf, isRealFilePath, joinPath } from '../common/paths';
import { resolveNewDocSaveDir } from '../common/save-location';

import type { CsvView } from '../csv-view/table';

// 导出 IR 与图片提取渲染器按需动态加载（见 exportMarkdown）：两者拖带 markdown-it / 图片解码链路，
// 不得进入首屏静态闭包。
// ---- ctx 类型（依据 app.ts 的注入字面量生成，成员随拆分自动更新；改名/收窄请改 app.ts 的绑定）----
export interface FileOpsCtx {
  readonly state: WorkbenchState;
  readonly docs: DocumentSessionService;
  readonly chrome: ChromeService;

  EDIT_LIMIT: import('./view-modules').ViewModules['EDIT_LIMIT'];
  captureReloadTarget: (tab: TabState) => { isCurrent: () => boolean; dirty: boolean; };
  externalChanges: ExternalChangeCoordinator;
  keepRecoveryOnReload: Set<string>;
  mountEpoch: ReturnType<typeof import('./view-router').createMountView>['mountEpoch'];
  noteLoaded: (path: string, { len, modifiedMs }: DiskBaseline) => void;
  reloadText: ReturnType<typeof import('./view-router').createMountView>['reloadText'];
  renameCsvStash: ReturnType<typeof import('./view-router').createMountView>['renameCsvStash'];
  csvHeldEdits: ReturnType<typeof import('./view-router').createMountView>['csvHeldEdits'];
  requestLineJump: ReturnType<typeof import('./view-router').createMountView>['requestLineJump'];
  removeConflictBar: (path: string) => void;
  switchAnchor: ReturnType<typeof import('./view-router').createMountView>['switchAnchor'];
}
// ---- ctx 类型结束 ----

export interface OpenOptions {
  syncTree?: boolean;
  preview?: import('../common/ipc').CliMarkdownPreview;
}

export function createFileOps(ctx: FileOpsCtx) {
  const api = {
    /**
     * 返回值是「文档已转净」——关闭 / 退出守卫只认它，写盘在途又有新输入时仍是 false（不得放行）。
     * onWritten 在写盘被确认时回调一次（无论之后是否转净）：自动保存要的是这个「写入已确认」，
     * 两者不得混用。草稿分支不回调（另存为的成功与否由 saveDraftAs 自行提示）。
     */
    saveRichMarkdown: async function saveRichMarkdown(path: string, onWritten?: () => void): Promise<boolean> {
      const session = ctx.docs.store.get(path);
      const content = ctx.docs.store.getMarkdownContent(path);
      if (!session || content?.kind !== 'rich' || ctx.state.settings.readOnlyMode || ctx.state.tabLock.has(path))
        return false;
      const { kernel } = content;
      const formatWriteReviewReason = (reason?: string): string => {
        if (reason === 'UNCHANGED_SPAN_MODIFIED' || reason === 'UNCHANGED_SPAN_ORDER_BROKEN') {
          return $t('wr.unchangedSpanModified');
        }
        return $t('wr.semanticDrift');
      };
      if (path.startsWith('draft://')) {
        try {
          const revision = kernel.revision;
          const verified = kernel.serializeVerified();
          if (verified.review.status !== 'ok') {
            dlgAlert($tf('err.mdWriteBlocked', formatWriteReviewReason(verified.review.reason)));
            return false;
          }
          await ctx.docs.saveDraftAs(verified.snapshot.text, path);
          return !ctx.docs.store.isCurrent(session) || (kernel.revision === revision && !kernel.dirty);
        }
        catch (error) {
          dlgAlert($tf('err.saveFail', errorText(error)));
          return false;
        }
      }
      const profile = ctx.docs.markdownProfiles.get(kernel);
      if (!profile || kernel.view?.composing || ctx.docs.store.review.has(path))
        return false;
      const blockedNotices = new Set<string>();
      const ticket = ctx.docs.store.capture(path);
      let writing: typeof ticket | null = null;
      try {
        return await ctx.docs.markdownSaves.save({
          kernel,
          newline: profile.newline,
          reviewWrite: true,
          onBlocked: review => {
            const key = `${path}:${review.revision}:${review.reason ?? 'UNKNOWN'}`;
            if (blockedNotices.has(key)) return;
            blockedNotices.add(key);
            dlgAlert($tf('err.mdWriteBlocked', formatWriteReviewReason(review.reason)));
          },
          isCurrent: () => ctx.docs.store.bound(ticket) && (!writing || ctx.docs.store.canAcknowledge(writing))
            && ctx.docs.store.getMarkdownContent(path) === content,
          write: (body: string) => {
            writing = beginQueuedSave(ctx.docs.store, ticket);
            if (!writing || ctx.state.settings.readOnlyMode || ctx.state.tabLock.has(path)) throw new Error($t('err.saveStale'));
            return textSave(path, body, profile.encoding, undefined, ctx.docs.diskBaseline(path));
          },
          onDetached: stat => {
            const result = writeReceipt(stat, false, path);
            if (result.message) flash(result.message);
          },
          onSaved: (stat, clean) => {
            onWritten?.();
            ctx.docs.noteSaved(path, stat, clean, session, writing ?? ticket);
          },
        });
      }
      catch (error) {
        if (ctx.docs.reviewWrite(error, ticket)) return false;
        const failure = parseError(error);
        if (failure.code === 'UNMAPPABLE') {
          // 与源码编辑面同口径：不可映射 → 仅「另存为」（UTF-8），原文件不动、编码绑定不变、脏标保持
          if (await dlgConfirm($t('ed.unmappableAsk'))) {
            void ctx.docs.saveTextAs(kernel.getMarkdown(), path.split(/[\\/]/).pop() ?? 'untitled.md', 'UTF-8', path);
          }
          return false;
        }
        dlgAlert($tf('err.saveFail', errorText(error)));
        return false;
      }
    },
    saveCsvView: async function saveCsvView(view: InstanceType<typeof CsvView>, path: string): Promise<boolean> {
      if (view.session && !ctx.docs.confirmTableInput(path)) return false;
      if (ctx.docs.store.review.has(path) || ctx.state.settings.readOnlyMode || ctx.state.tabLock.has(path)) return false;
      const ticket = ctx.docs.store.capture(path);
      try {
        // 与文本 / Markdown 保存同口径：关闭「保存前自动备份旧版本」时传 0，不产生新备份
        const stat = await view.save(ctx.state.settings.backupEnabled === false ? 0 : ctx.state.settings.backupKeep ?? 3);
        if (stat && !ctx.docs.noteSaved(path, stat, !view.dirty && !view.session?.pendingInput, ticket.session, ticket)) return false;
        if (!ctx.docs.store.bound(ticket) || !ctx.docs.store.unchanged(ticket)) return false;
        ctx.chrome.setTabDirty(path, view.dirty);
        ctx.chrome.scheduleStatusRender();
        return !view.dirty && !view.session?.pendingInput;
      }
      catch (error) {
        if (!ctx.docs.reviewWrite(error, ticket)) dlgAlert($tf('csv.saveFail', errorText(error)));
        return false;
      }
    },
    exportMarkdown: async function exportMarkdown(kind: 'docx' | 'pdf' | 'html'): Promise<boolean> {
      try {
        const tab = ctx.state.activeTab();
        if (tab?.language !== 'Markdown') return false;
        const path = tab.path;
        const session = ctx.docs.store.ensure(path);
        const { runExportMarkdown } = await import('./export-ops');
        return await withWebviewBusy(() => runExportMarkdown(ctx, kind, path, session));
      } catch {
        flash($t('action.unavailable'));
        return false;
      }
    },
    exportMarkdownReview: async function exportMarkdownReview(initialFormat: 'docx' | 'pdf' | 'html' = 'html'): Promise<boolean> {
      try {
        const tab = ctx.state.activeTab();
        if (tab?.language !== 'Markdown') return false;
        const path = tab.path;
        const session = ctx.docs.store.ensure(path);
        const { runExportMarkdownReview } = await import('./export-ops');
        return await withWebviewBusy(() => runExportMarkdownReview(ctx, path, session, initialFormat));
      } catch {
        flash($t('action.unavailable'));
        return false;
      }
    },
    reloadDocument: async function reloadDocument(path: string, observed: DiskBaseline, isCurrent: () => boolean): Promise<'reloaded' | 'readError' | 'busy'> {
      const tab = ctx.state.activeTab();
      if (!tab || tab.path !== path || !isCurrent())
        return 'busy';
      const oversized = observed.len > ctx.EDIT_LIMIT;
      if (oversized && (ctx.docs.store.dirty.get(path) === true
        || (tab.route === 'text' && ctx.state.modeOf(tab) !== 'csv' && !(isStreamView(ctx.state.currentView)))))
        return 'readError';
      const anchor = ctx.state.currentMarkdown?.path === path ? ctx.state.currentMarkdown.sourceAnchorLine()
        : ctx.state.editStatus?.line ?? ctx.state.viewStatus?.visibleLine;
      let loaded: {
        text: string;
        encoding: string;
      } | undefined;
      let stat: Awaited<ReturnType<typeof fileStat>> | undefined;
      let version: DiskBaseline['version'];
      try {
        const refreshed = await textRefresh(path);
        if (!isCurrent())
          return 'busy';
        if (refreshed?.len !== undefined && refreshed.len !== observed.len)
          return 'readError';
        // 只有文本路由用得上正文；图片、PDF 等路由读出来也会被丢弃，还会为二进制文件白跑一次行索引
        if (observed.len <= ctx.EDIT_LIMIT && tab.route === 'text') {
          const encoding = ctx.docs.store.encoding.get(path) ?? (await textOpen(path)).encoding.name;
          if (!isCurrent())
            return 'busy';
          const read = textReadAll(path, encoding);
          loaded = { text: await read, encoding };
          version = read.version;
          if (!isCurrent())
            return 'busy';
        }
        const finalStat = await fileStat(path);
        if (!isCurrent())
          return 'busy';
        if (finalStat.isDir || !sameDiskBaseline(observed, finalStat) || (version && !sameDiskBaseline(version, finalStat)))
          return 'readError';
        stat = finalStat;
      }
      catch {
        return isCurrent() ? 'readError' : 'busy';
      }
      if (anchor && anchor > 0)
        ctx.switchAnchor.set(path, anchor);
      for (const [key, parked] of ctx.chrome.parkedViews.entriesArray())
        if (parked.path === path)
          ctx.chrome.parkedViews.delete(key);
      ctx.docs.store.buffers.delete(path);
      ctx.docs.store.csv.delete(path);
      ctx.docs.store.clearMarkdownContent(path); // PM 内核随重载销毁：旧文档对象与异步世代一并作废
      ctx.docs.markdownKernels.discard(path); // 寄存在源码面的温内核同样出自重载前的文本，一并作废
      // 「保留」只指盘上快照（冲突条重载前为旧编辑写的那份）；内存里的恢复挂起是旧内容的化身，必须清——
      // 重挂时它优先于重载文本作初始文档（源码面）或内核源文本（PM 面），留着就是「重载后仍是旧内容且仍脏」。
      // 源码面此前靠 maybeRenderView 的哨兵期清理兜住，PM 面没有那一层。
      const keepRecovery = ctx.keepRecoveryOnReload.delete(path);
      ctx.docs.store.recovery.delete(path);
      const session = ctx.docs.store.ensure(path);
      ctx.docs.store.reloaded(session);
      ctx.reloadText.delete(session);
      if (loaded && tab.route === 'text')
        ctx.reloadText.set(session, loaded);
      if (!keepRecovery && ctx.docs.store.dirty.get(path) === true)
        void recoveryDiscard([path]).catch(() => void 0);
      ctx.docs.store.dirty.delete(path);
      ctx.removeConflictBar(path);
      ctx.docs.store.deleted.delete(path);
      textOpenMemoInvalidate(path);
      if (loaded)
        ctx.docs.store.encoding.set(path, loaded.encoding);
      else
        ctx.docs.store.encoding.delete(path);
      if (oversized) {
        ctx.externalChanges.recordStreamed(path, stat);
        ctx.docs.store.mtimes.set(path, stat.modifiedMs);
        ctx.docs.store.sizes.set(path, stat.len);
      }
      else
        ctx.noteLoaded(path, version ? { ...stat, version } : stat);
      ctx.state.currentViewKey = '\u0000reload';
      ctx.chrome.render();
      return 'reloaded';
    },
    openPath: async function openPath(path: string, line?: number, isDir = false, opts?: {
      syncTree?: boolean;
    }): Promise<void> {
      if (isDir) {
        ctx.state.localRoot = normLocal(path);
        ctx.state.explicitRoot = true; // 显式指定根——后续仅剩伪标签时不清树
        void recentAdd(path).then(() => void ctx.chrome.refreshRecents());
        await ctx.chrome.rebuildTree();
        return;
      }
      await ctx.docs.openFileIntoTab(path, line, opts);
    },
    openFileIntoTab: async function openFileIntoTab(path: string, line?: number, opts?: OpenOptions): Promise<void> {
      try {
        const preview = opts?.preview?.info.path === path && opts.preview.meta.path === path
          && !ctx.docs.store.get(path) ? opts.preview : undefined;
        const info: OpenedInfo = preview?.info ?? await openFile(path);
        // 默认模式改由 modeOf 按 settings+元数据推导（mode.ts），openPath 不再写 modeMap。
        // 元数据须在 store.open 之前就位——open 同步触发渲染，否则先按缺省查看态挂载
        // 资产目录授权与文件打开并行发起，不阻塞 textOpen 与 store.open 主路径
        void zassetAllow(dirOf(info.path)).catch(err => console.warn('zasset_allow', String(err)));
        ctx.docs.store.sizes.set(info.path, info.len);
        if (info.binary)
          ctx.docs.store.binary.add(info.path);
        else
          ctx.docs.store.binary.delete(info.path);
        // 已有读取基线的路径（标签已开：文件树 / 最近 / 相对链接 / CLI 再次打开）不覆盖基线——
        // 基线被改成当前磁盘版本后，外部修改检测再也看不出差别，脏标签会不经冲突检查直接覆盖外部版本。
        // 首次打开才立基线（与 ensureFileMeta 同一守卫）。
        if (!ctx.docs.diskBaseline(info.path))
          ctx.noteLoaded(info.path, { len: info.len, modifiedMs: info.modifiedMs });
        // Pass 1：text_open 按路径备忘预热——挂载链上 currentEncoding 与 EditView 探测的两次
        // text_open 均命中备忘，打开路径串行 IPC 由 4 次（open_file/text_open×2/text_read_all）
        // 降为 2 次（open_file → text_read_all，text_open 与模块加载并行已在挂载分支处理）
        if (!preview && info.route === 'text')
          void textOpen(info.path).catch(() => undefined);
        ctx.docs.store.deleted.delete(info.path); // 重新打开成功 = 文件在场，清删除标记
        if (info.readonly)
          ctx.docs.store.readonly.add(info.path);
        else
          ctx.docs.store.readonly.delete(info.path);
        // >10MB 走流式查看面 → 轻提示一次（只读不再拦截——照常进编辑面，故无只读提示）
        // （CSV/TSV 默认表格态本就可用，超限不算"被拦"，不提示）
        const tableLang = info.language === 'CSV' || info.language === 'TSV';
        if (info.route === 'text' && !tableLang && info.len > ctx.EDIT_LIMIT) {
          flash($tf('edit.tooLarge', (info.len / 1048576).toFixed(1)));
        }
        ctx.docs.store.withCliPreview(preview, () => {
          ctx.state.store.open({ path: info.path, route: info.route, language: info.language, scroll: 0 });
        });
        if (line && info.route === 'text') {
          // 带行号打开：定位绑定在目标标签的视图挂载完成之时（源码 / 流式 / 即时渲染三种形态都由壳层路由
          // 按各自的接口定位）。不靠固定延时——大文件挂载慢时固定延时会落空；挂载完成前用户已切走则作废。
          ctx.requestLineJump(info.path, line);
        }
        void recentAdd(info.path).then(() => void ctx.chrome.refreshRecents());
        // 目录跟随：树根切到文件所在目录并定位高亮
        if (opts?.syncTree !== false && isRealFilePath(info.path))
          ctx.docs.syncTreeToFile(info.path);
      }
      catch (err) {
        flash($tf('err.openFail', errorText(err)));
        dlgAlert($tf('err.openFail', errorText(err)));
      }
    },
    /** 关闭标签（带未保存守卫）。返回的 Promise：true = 已关闭，false = 取消 / 保存失败而保留标签——
     *  批量关闭据此串行逐个等待，任一取消即中止后续，任一时刻至多一个确认框。 */
    closeTabGuarded: async function closeTabGuarded(i: number, after?: () => void): Promise<boolean> {
      const t0 = ctx.state.store.tabs[i];
      if (!t0)
        return false;
      if (!ctx.docs.confirmTableInput(t0.path)) return false;
      const dirty = ctx.docs.store.dirty.get(t0.path) === true;
      const discardAndClose = (): boolean => {
        ctx.docs.store.recovery.delete(t0.path); // 放弃 / 保存关闭：内存 pending 与盘上快照一并弃（不清会复活已弃内容）
        void recoveryDiscard([t0.path]).catch(() => void 0);
        ctx.state.store.closeByPath(t0.path);
        after?.();
        return true;
      };
      if (closeActionFor(dirty, ctx.state.settings.closeAutoSave) === 'save') {
        const ok = await ctx.docs.saveDirtyTab(t0.path);
        return closeActionFor(true, true, ok) === 'close' ? discardAndClose() : false;
      }
      if (!dirty) {
        ctx.state.store.closeByPath(t0.path);
        after?.();
        return true;
      }
      return new Promise<boolean>(resolve => {
        const body = document.createElement('div');
        body.className = 'ov-body';
        const p2 = document.createElement('p');
        p2.textContent = $tf('unsaved.msg', t0.path.split(/[\\/]/).pop() ?? '');
        const row = document.createElement('div');
        row.style.cssText = 'display:flex;gap:8px;justify-content:flex-end;margin-top:14px';
        let dlgMask: OverlayMask | null = null;
        // 按钮已给出决定时，对话框关闭回调不再改判（关闭回调先于按钮动作触发）
        let decided = false;
        const done = (result: boolean): void => resolve(result);
        const mk = (label: string, primary: boolean, fn: () => boolean | Promise<boolean>) => {
          const b = document.createElement('button');
          b.className = 'dlg-btn' + (primary ? ' primary' : '');
          b.textContent = label;
          b.addEventListener('click', () => {
            decided = true;
            const result = fn();
            dlgMask?.close();
            void Promise.resolve(result).then(done);
          });
          row.appendChild(b);
        };
        mk($t('common.cancel'), false, () => false);
        mk($t('unsaved.closeAnyway'), false, () => discardAndClose());
        mk($t('unsaved.saveClose'), true, async () => {
          // 等待保存真正成功才关闭；保存失败/取消另存则保留标签
          const ok = await ctx.docs.saveDirtyTab(t0.path);
          return ok ? discardAndClose() : false;
        });
        body.append(p2, row);
        dlgMask = overlayDialog($t('unsaved.title'), body, () => {
          if (!decided) done(false);
        });
        document.body.appendChild(dlgMask);
      });
    },
    /** 另存为（闭环）：返回落盘目标路径，null = 取消/失败——脏关闭守卫依赖其真假语义。
     *  forbidSource=true（规范化 / 编码转换的 UTF-8 副本另存）：UTF-8 副本语义——目标不得指向原文件（同目标拒绝并提示，原字节不动）。 */
    saveTextAs: async function saveTextAs(content: string, defaultName: string, encoding = 'UTF-8', sourcePath = ctx.state.activeTab()?.path, forbidSource = false, sourceBom?: string): Promise<string | null> {
      let target: string | null;
      try {
        let defaultPath = defaultName;
        if (sourcePath?.startsWith('draft://')) {
          const resolved = await resolveNewDocSaveDir({
            mode: ctx.state.settings.newDocSaveMode ?? 'current',
            customDir: ctx.state.settings.newDocSaveDir ?? null,
            activePath: ctx.state.store.tabs.find(t => isRealFilePath(t.path))?.path ?? null,
            treeRoot: ctx.state.localRoot,
            docsDir: ctx.state.docsDirCached,
            homeDir: ctx.state.homeDirCached,
          }, {
            isUsableDir: async path => {
              const stat = await fileStat(path);
              return stat.isDir === true;
            },
          });
          if (resolved.dir) defaultPath = joinPath(resolved.dir, defaultName);
          if (resolved.fallbackFrom) flash($tf('set.saveFallback', resolved.dir ?? ''));
        }
        const { save: saveDialog } = await import('@tauri-apps/plugin-dialog');
        target = await saveDialog({ defaultPath });
      }
      catch (error) {
        dlgAlert($tf('err.saveAsFail', errorText(error)));
        return null;
      }
      if (!target)
        return null;
      const source = sourcePath && isRealFilePath(sourcePath) ? sourcePath : undefined;
      if (source && normLocal(target) === normLocal(source)) {
        flash($t(forbidSource ? 'msg.utf8CopySamePath' : 'backend.sameFile'));
        return null;
      }
      if (ctx.state.settings.readOnlyMode && ctx.state.store.tabs.some((t) => normLocal(t.path) === normLocal(target))) {
        flash($t('set.readOnlyMode'));
        return null;
      }
      const other = ctx.state.store.tabs.find((tab) => normLocal(tab.path) === normLocal(target) && tab.path !== sourcePath);
      const targetPath = other?.path ?? target;
      if (other && ctx.docs.store.dirty.get(other.path) === true) {
        dlgAlert($tf('msg.draftTargetDirty', target));
        return null;
      }
      const store = ctx.docs.store;
      const ticket = store.get(targetPath) ? store.capture(targetPath) : undefined;
      const validTarget = () => !store.isDirty(targetPath) && !store.review.has(targetPath)
        && !ctx.state.tabLock.has(targetPath) && !store.readonly.has(targetPath)
        && (ticket ? store.canAcknowledge(ticket) && store.unchanged(ticket) : !store.get(targetPath));
      try {
        const expected = await confirmWriteTarget(target, encoding, source);
        if (!expected) return null;
        let finalContent = content;
        // 搬图先于写盘：这次新写出的图片记下来，写盘失败就撤掉，草稿重试另存时不会攒下一堆带序号的副本
        const copiedImages: string[] = [];
        // 草稿首次保存为正式 Markdown：把草稿阶段存入 pasted-images 的图片自动搬入目标同级 ./assets/ 并改为相对路径
        if (sourcePath?.startsWith('draft://') && /\.(?:md|markdown|mdown|mkd)$/i.test(target) && /pasted-images/i.test(content)) {
          try {
            const { migrateDraftImages } = await import('../markdown-view/draft-image-migrate');
            const moved = await migrateDraftImages(content, target, {
              defaultImageDir: () => defaultImageDir().catch(() => null),
              exists: path => fileStat(path).then(() => true).catch(() => false),
              readBase64: path => fontRead(path),
              writeBase64: (path, b64) => imageWrite(path, b64),
            });
            finalContent = moved.content;
            copiedImages.push(...moved.created);
          } catch {
            // 搬图失败不阻断草稿保存，保留原内容与路径
          }
        }
        let stat: Awaited<ReturnType<typeof textSave>>;
        try {
          if (!validTarget()) throw new Error($t('err.saveStale'));
          stat = sourceBom === undefined
            ? await textSave(target, finalContent, encoding, undefined, expected, source)
            : await textSave(target, finalContent, encoding, undefined, expected, source, sourceBom);
        } catch (error) {
          const review = writeErrorReceipt(error, target);
          if (review) {
            if (ticket && store.bound(ticket)) store.review.set(targetPath, true);
            if (review.message) dlgAlert(review.message);
            return null;
          }
          for (const image of copiedImages) void deleteToTrash(image).catch(() => {});
          throw error;
        }
        const result = writeReceipt(stat, validTarget(), target);
        if (!result.applyToSession) {
          if (result.message) flash(result.message);
          return null;
        }
        if (ticket) ctx.docs.noteSaved(targetPath, stat, false, ticket.session, ticket);
        if (other) {
          // 目标是另一个已打开的干净标签：盘上内容已被这次另存替换，它的驻留视图 / 缓冲 / 内核还是旧文本，
          // 不作废就会「基线 == 磁盘」而被当成没变，继续显示旧内容、再保存时把刚写出的文件盖掉
          for (const [parkedKey, parked] of ctx.chrome.parkedViews.entriesArray())
            if (parked.path === other.path) ctx.chrome.parkedViews.delete(parkedKey);
          ctx.docs.store.buffers.delete(other.path);
          ctx.docs.store.csv.delete(other.path);
          ctx.docs.store.clearMarkdownContent(other.path);
          ctx.docs.markdownKernels.discard(other.path);
          if (ticket) store.reloaded(ticket.session);
          if (ctx.state.activeTab()?.path === other.path) {
            ctx.state.currentViewKey = '\u0000reload';
            ctx.chrome.render();
          }
        }
        if (!result.message) flash($tf('msg.saved', target));
        else if (!ticket) flash(result.message);
        return target;
      }
      catch (err) {
        dlgAlert($tf('err.saveFail', errorText(err)));
        return null;
      }
    },
    saveDraftAs: async function saveDraftAs(content: string, draftPath: string): Promise<void> {
      const ticket = ctx.docs.store.capture(draftPath);
      const language = ctx.state.store.tabs.find((t) => t.path === draftPath)?.language;
      const ext = ctx.state.LANGUAGE_EXT[language ?? ''] ?? 'txt';
      const target = await ctx.docs.saveTextAs(content, ctx.docs.draftSaveName(draftPath, ext), 'UTF-8', draftPath);
      if (!target)
        return;
      if (!ctx.docs.store.bound(ticket) || !ctx.docs.store.unchanged(ticket)) {
        flash($t('msg.savedOlderDraft'));
        return;
      }
      const dupIdx = ctx.state.store.tabs.findIndex((t) => normLocal(t.path) === normLocal(target));
      if (dupIdx >= 0 && ctx.docs.store.dirty.get(ctx.state.store.tabs[dupIdx].path) === true) {
        dlgAlert($tf('msg.draftTargetDirty', target));
        return;
      }
      if (dupIdx >= 0)
        ctx.state.store.closeByPath(ctx.state.store.tabs[dupIdx].path);
      await ctx.docs.openPath(target);
      if (!ctx.docs.store.bound(ticket) || !ctx.docs.store.unchanged(ticket)) {
        flash($t('msg.savedOlderDraft'));
        return;
      }
      ctx.docs.store.drafts.delete(draftPath);
      ctx.docs.store.recovery.delete(draftPath);
      void recoveryDiscard([draftPath]).catch(() => void 0);
      ctx.chrome.setTabDirty(draftPath, false);
      ctx.state.store.closeByPath(draftPath);
    },
    saveDirtyIfAny: async function saveDirtyIfAny(explicit: boolean): Promise<boolean> {
      if (ctx.state.currentMarkdown?.isDirty) {
        const path = ctx.state.currentMarkdown.path;
        // 关闭 / 退出守卫（explicit）以返回值为准：只有文档已转净才算保存成功，仍有新输入不得放行。
        // 自动保存（file 模式）看「写入已确认」：写盘在途又有新输入时文件其实已经写成功，
        // 按返回值记成失败会连续累计并弹出「自动保存失败」。
        if (explicit) return ctx.docs.saveRichMarkdown(path);
        let written = false;
        const clean = await api.saveRichMarkdown(path, () => { written = true; });
        return written || clean;
      }
      // 表格的未保存修改还在壳层手里（暂存实例被淘汰，重建后又没能恢复）：存不了，仍算未保存。
      // 关闭 / 退出守卫（explicit）据此不放行并如实提示——不会因为视图自身不脏而被当成已保存、静默关闭
      if (explicit && isTableView(ctx.state.currentView)) {
        if (!ctx.docs.confirmTableInput(ctx.state.activeTab()?.path ?? '')) return false;
        const held = ctx.csvHeldEdits(ctx.state.activeTab()?.path ?? '');
        if (held > 0) { flash($tf('csv.editsHeld', held)); return false; }
      }
      if (isTableView(ctx.state.currentView) && ctx.state.currentView.dirty) {
        if (!explicit && (ctx.state.settings.autoSaveTarget ?? 'sidecar') === 'sidecar')
          return false;
        const active = ctx.state.activeTab();
        return active ? ctx.docs.saveCsvView(ctx.state.currentView, active.path) : false;
      }
      if (ctx.state.settings.readOnlyMode) {
        if (explicit)
          flash($t('set.readOnlyMode'));
        return !ctx.docs.store.dirty.get(ctx.state.activeTab()?.path ?? '');
      }
      if (isSourceView(ctx.state.currentView) && ctx.state.editStatus?.dirty) {
        const vpath = ctx.state.currentView.filePath;
        if (vpath && ctx.state.store.tabs.some((t) => t.path === vpath)) {
          // 切签时活动标签已变。仍由表格会话持有的正文，按离开的路径和表格的自动保存设置处理。
          const fromTable = ctx.docs.store.csv.get(vpath)?.dirty;
          if (!explicit && fromTable && ctx.state.settings.autoSaveSec === 0) return false;
          if (!explicit && (ctx.state.settings.autoSaveTarget ?? 'sidecar') === 'sidecar') {
            // sidecar：切换不写原文件——内容进快照，重挂还原
            if (fromTable) void ctx.docs.snapshotTable(vpath);
            else ctx.docs.writeSnapshot(vpath, ctx.state.currentView.getContent(), false);
            return false; // 仍脏（正确：从未保存）
          }
          await ctx.state.currentView.save(); // 写盘成功的收口在 save() 内的 onSaved（见 noteSaved 注释）
          return !ctx.state.editStatus?.dirty;
        }
        return false; // 草稿无法原地保存；或标签已关闭（守卫已决策）
      }
      const path = ctx.state.activeTab()?.path;
      if (path && ctx.docs.store.dirty.get(path) === true && ctx.docs.store.buffers.has(path))
        return ctx.docs.saveBufferedTab(path);
      // 活动的富文本标签在挂载窗口期没有编辑面：按内核当前内容走富文本保存（与后台标签同口径）；
      // 脏内容只在恢复快照里时同样不能报「已保存」——返回 false 让关闭 / 退出守卫留住标签，不丢编辑
      if (path && ctx.docs.store.dirty.get(path) === true) {
        const rich = ctx.docs.store.getMarkdownContent(path);
        if (rich?.kind === 'rich' && ctx.docs.markdownProfiles.has(rich.kernel)) return await api.saveRichMarkdown(path);
        return false;
      }
      return true;
    },
    saveBufferedTab: async function saveBufferedTab(path: string): Promise<boolean> {
      const buffer = ctx.docs.store.buffers.get(path);
      if (!buffer || ctx.state.settings.readOnlyMode || ctx.state.tabLock.has(path))
        return false;
      const state = buffer.state;
      const ticket = ctx.docs.store.capture(path);
      const input = captureDocument(ctx.docs.store, path, { purpose: 'save' });
      if (input?.source !== 'source') return false;
      try {
        let encoding: string;
        try {
          encoding = await ctx.docs.currentEncoding(path);
        }
        catch {
          if (!await dlgConfirm($t('save.unknownEncodingAsk')))
            return false;
          encoding = 'UTF-8';
        }
        if (!revisionCurrent(ctx.docs.store, input) || ctx.state.tabLock.has(path) || ctx.state.settings.readOnlyMode) return false;
        const body = serializeBufferedSave({ text: input.payload, markdownNewline: input.format.newline });
        const stat = await textSave(path, body, encoding, undefined, input.baseline);
        // 等待写盘期间用户可能切回继续编辑，只有同一缓冲身份才可转净。
        const live = isSourceView(ctx.state.currentView) ? ctx.state.currentView.view : undefined;
        const livePath = isSourceView(ctx.state.currentView) ? ctx.state.currentView.filePath : null;
        const clean = ctx.docs.store.unchanged(ticket) && ctx.docs.store.buffers.get(path)?.state === state && !(livePath === path && live && live.state.doc !== state.doc);
        if (ctx.docs.noteSaved(path, stat, clean, ticket.session, ticket)) {
          buffer.dirty = false;
          ctx.chrome.setTabDirty(path, false);
          return true;
        }
        return false;
      }
      catch (err) {
        if (!ctx.docs.reviewWrite(err, ticket)) dlgAlert($tf('err.saveFail', errorText(err)));
        return false;
      }
    },
    saveDirtyTab: async function saveDirtyTab(path: string): Promise<boolean> {
      if (path.startsWith('draft://')) {
        // 草稿正文取当前权威内容（data-model §1.2 判别联合）：富文本草稿经 PM 内核取，活动源码编辑面取编辑器状态，
        // 其余取驻留缓冲——不得拿上次会话落盘的 draftContent 顶替（编辑后未到节流落盘窗口时它是旧值）。
        const live = ctx.state.activeTab()?.path === path && isSourceView(ctx.state.currentView) ? ctx.state.currentView.getContent() : undefined;
        const input = captureDocument(ctx.docs.store, path, { purpose: 'copy', live: live === undefined ? undefined : { text: live } });
        if (!input || typeof input.payload !== 'string') return false;
        const content = input.payload;
        const ticket = ctx.docs.store.capture(path);
        const language = ctx.state.store.tabs.find((t) => t.path === path)?.language;
        const ext = ctx.state.LANGUAGE_EXT[language ?? ''] ?? 'txt';
        return (await ctx.docs.saveTextAs(content, ctx.docs.draftSaveName(path, ext), 'UTF-8', path)) !== null
          && ctx.docs.store.bound(ticket) && ctx.docs.store.unchanged(ticket);
      }
      if (ctx.state.activeTab()?.path === path)
        return await ctx.docs.saveDirtyIfAny(true); // 关闭守卫：必须真实落盘
      const table = ctx.docs.store.csv.get(path);
      if (table?.dirty && ctx.docs.store.get(path)?.surface === 'csv') {
        if (!ctx.docs.confirmTableInput(path) || ctx.state.tabLock.has(path) || ctx.state.settings.readOnlyMode
          || ctx.docs.store.review.has(path)) return false;
        const ticket = ctx.docs.store.capture(path);
        try {
          const stat = await table.save(ctx.state.settings.backupEnabled === false ? 0 : ctx.state.settings.backupKeep ?? 3);
          return !!stat && ctx.docs.noteSaved(path, stat, !table.dirty, ticket.session, ticket);
        } catch (error) {
          if (!ctx.docs.reviewWrite(error, ticket)) dlgAlert($tf('csv.saveFail', errorText(error)));
          return false;
        }
      }
      if (ctx.docs.store.buffers.has(path))
        return ctx.docs.saveBufferedTab(path);
      // 富文本（ProseMirror）标签：脏内容只在内核里，按内核当前内容走富文本保存队列。
      // 不得落到下面的恢复快照分支：快照按节拍更新，会落后于最新输入，落盘即丢编辑。
      const rich = ctx.docs.store.getMarkdownContent(path);
      if (rich?.kind === 'rich' && ctx.docs.markdownProfiles.has(rich.kernel))
        return await api.saveRichMarkdown(path);
      // 脏内容仅驻留恢复快照的后台纯文本标签——按快照内容直接落盘，
      // 不再强制激活标签致退出/全部关闭链因「savePending」中断（口径与 saveBufferedTab 一致）。
      const pending = ctx.docs.store.recovery.get(path);
      if (pending) {
        const ticket = ctx.docs.store.capture(path);
        try {
          let encoding: string;
          try {
            encoding = await ctx.docs.currentEncoding(path);
          }
          catch {
            if (!await dlgConfirm($t('save.unknownEncodingAsk')))
              return false;
            encoding = 'UTF-8';
          }
          if (!ctx.docs.store.canAcknowledge(ticket) || !ctx.docs.store.unchanged(ticket) || ctx.docs.store.review.has(path)
            || ctx.state.tabLock.has(path) || ctx.state.settings.readOnlyMode || ctx.docs.store.recovery.get(path) !== pending) return false;
          const stat = await textSave(path, pending.content, encoding, undefined, ctx.docs.diskBaseline(path));
          const clean = ctx.docs.store.unchanged(ticket) && ctx.docs.store.recovery.get(path) === pending;
          if (!ctx.docs.noteSaved(path, stat, clean, ticket.session, ticket)) return false;
          ctx.chrome.setTabDirty(path, false);
          return true;
        }
        catch (err) {
          if (!ctx.docs.reviewWrite(err, ticket)) dlgAlert($tf('err.saveFail', errorText(err)));
          return false;
        }
      }
      // 无驻留缓冲的标签激活后交用户处理，不静默关闭。
      const idx = ctx.state.store.tabs.findIndex((t) => t.path === path);
      if (idx >= 0)
        ctx.state.store.activate(idx);
      flash($t('msg.savePending'));
      return false;
    },
    promptRename: function promptRename(path: string, prefix: boolean): void {
      const old = path.split(/[\\/]/).pop() ?? '';
      void dlgPrompt($t('prompt.rename'), old).then(name => {
        const nextName = name?.trim() ?? '';
        if (!nextName || nextName === old || nextName.includes('/') || nextName.includes('\\'))
          return;
        const dir = path.slice(0, path.length - old.length);
        const target = dir + nextName;
        const under = (candidate: string): boolean => candidate === path || (prefix && (candidate.startsWith(path + '\\') || candidate.startsWith(path + '/')));
        const editor = isSourceView(ctx.state.currentView) ? ctx.state.currentView : null;
        const viewPath = editor?.filePath ?? null;
        const follows = !!viewPath && under(viewPath);
        const rename = () => fileRename(path, target);
        const movedLiveView = follows && !!editor;
        const move = follows && editor ? editor.relocate(target + viewPath.slice(path.length), rename) : rename();
        void move
          .then(() => ctx.docs.finishRename(path, target, prefix, movedLiveView))
          .catch((err: unknown) => {
          const code = parseError(err).code;
          dlgAlert(code === 'EXISTS' ? $t('msg.nameExists')
            : code === 'NOT_FOUND' ? $t('err.renameMissing')
              : $tf('err.renameFail', errorText(err)));
        });
      });
    },
    finishRename: function finishRename(path: string, target: string, prefix: boolean, movedLiveView = false): void {
      const under = (candidate: string): boolean => candidate === path || (prefix && (candidate.startsWith(path + '\\') || candidate.startsWith(path + '/')));
      const affected = ctx.state.store.tabs.filter((t) => under(t.path));
      const active = ctx.state.activeTab();
      // PM 面的路径在挂载时固定：活动标签正处富文本形态时改名 → 重挂（内核随文档会话迁移，内容与脏标不丢）
      const richActive = !!active && ctx.state.currentMarkdown?.path === active.path && under(active.path);
      const remountActive = !prefix && !!active && under(active.path) && (richActive || affected.some((t) => {
        if (t.routeLocked)
          return false;
        const next = target + t.path.slice(path.length);
        return ctx.docs.routeForRenamedPath(next).route !== t.route;
      }));
      let preserveView = movedLiveView && !remountActive && !!active && under(active.path);
      if (remountActive && active) {
        if (isSourceView(ctx.state.currentView) && ctx.state.editStatus?.dirty) {
          ctx.docs.store.recovery.set(active.path, { content: ctx.state.currentView.getContent(), diskChanged: false });
        }
        ctx.chrome.destroyView();
        ctx.state.currentViewKey = '\u0000';
        ctx.mountEpoch.next();
      }
      else if (active && under(active.path) && ctx.state.currentView && 'adoptPath' in ctx.state.currentView) {
        ctx.state.currentView.adoptPath(target + active.path.slice(path.length));
      }
      const migrate = <T,>(map: Map<string, T>, oldPath: string, newPath: string): void => {
        const value = map.get(oldPath);
        if (value === undefined) return;
        map.set(newPath, value);
        map.delete(oldPath);
      };
      for (const tab of affected) {
        const next = target + tab.path.slice(path.length);
        const previousRoute = tab.route;
        const previousLanguage = tab.language;
        ctx.docs.store.rename(tab.path, next);
        ctx.renameCsvStash(tab.path, next);
        ctx.docs.store.deleted.delete(next);
        const moved = ctx.docs.store.get(next);
        if (moved)
          ctx.docs.store.bumpSaveEpoch(next); // 改名即视为一次换文：在途的保存回执 / 探测不得落到旧身份上
        if (!prefix && !tab.routeLocked) {
          const kind = ctx.docs.routeForRenamedPath(next);
          if (kind.route !== tab.route || kind.language !== tab.language) {
            for (const [parkedKey, parked] of ctx.chrome.parkedViews.entriesArray()) {
              if (parked.path === next || parked.path === tab.path)
                ctx.chrome.parkedViews.delete(parkedKey);
            }
          }
          tab.route = kind.route;
          tab.language = kind.language;
          if (tab === active && (kind.route !== previousRoute || kind.language !== previousLanguage))
            preserveView = false;
        }
        migrate(ctx.state.modeMap, tab.path, next);
        migrate(ctx.state.wrapMap, tab.path, next);
        migrate(ctx.state.csvDelimiters, tab.path, next);
        migrate(ctx.state.hlOverride, tab.path, next);
        migrate(ctx.switchAnchor, tab.path, next);
        ctx.docs.markdownKernels.rename(tab.path, next);
        if (ctx.state.tabLock.delete(tab.path))
          ctx.state.tabLock.add(next);
        textOpenMemoInvalidate(tab.path);
        if (['Docx', 'Pptx', 'Xlsx', 'Pdf'].includes(previousLanguage ?? '')) {
          void ooxmlClose(tab.path).catch(err => console.warn('ooxml_close', String(err)));
        }
        const pending = ctx.docs.store.recovery.get(next);
        if (pending)
          ctx.docs.writeSnapshot(next, pending.content, false);
        void recoveryDiscard([tab.path]).catch(err => console.warn('Discard renamed recovery failed', err));
        ctx.state.mruOrder = ctx.state.mruOrder.map((p) => p === tab.path ? next : p);
        for (const closed of ctx.state.closedTabs)
          if (closed.path === tab.path)
            closed.path = next;
      }
      for (const [parkedKey, parked] of ctx.chrome.parkedViews.entriesArray()) {
        if (under(parked.path))
          ctx.chrome.parkedViews.delete(parkedKey);
      }
      if (preserveView && active && ctx.state.currentViewKey.startsWith(`${active.path}#`)) {
        ctx.state.currentViewKey = (target + active.path.slice(path.length)) + ctx.state.currentViewKey.slice(active.path.length);
      }
      else if (prefix && active && under(active.path) && ctx.state.currentViewKey.startsWith(`${active.path}#`)) {
        const nextPath = target + active.path.slice(path.length);
        const rest = ctx.state.currentViewKey.slice(active.path.length);
        const nextTab = affected.find((tab) => tab.path === nextPath);
        ctx.state.currentViewKey = nextTab && rest.split('#')[2] === ctx.state.modeOf(nextTab) ? nextPath + rest : '\u0000';
      }
      ctx.state.store.renamePath(path, target, !prefix);
      ctx.chrome.syncTreeRootToActive();
      void ctx.chrome.rebuildTree();
      void pathsRenameRecords(path, target).then(() => void ctx.chrome.refreshRecents())
        .catch(err => console.warn('Rename path records failed', err));
      flash($t('msg.renamed'));
    },
    reloadActiveTab: async function reloadActiveTab(tab: TabState | null | undefined, confirmDirty: boolean): Promise<void> {
      if (!tab || tab !== ctx.state.activeTab() || !isRealFilePath(tab.path))
        return;
      const path = tab.path;
      if (!ctx.docs.confirmTableInput(path)) return;
      const { isCurrent, dirty } = ctx.captureReloadTarget(tab);
      try {
        if (confirmDirty && dirty && !await dlgConfirm($t('msg.reloadDirtyConfirm')))
          return;
        const result = await ctx.externalChanges.check(path, { isCurrent, force: true });
        if (result === 'readError' || result === 'deleted')
          flash($t('msg.reloadFailed'));
      }
      finally {
        ctx.keepRecoveryOnReload.delete(path);
      }
    }
  };
  return api;
}
