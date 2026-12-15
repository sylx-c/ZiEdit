/**
 * 文件操作：打开 / 保存 / 另存 / 重载 / 改名 / 关闭守卫。写盘只经 textSave（expected 已读基线 + 原子写 + 备份）。
 * - 打开 openPath / openFileIntoTab：先授权目录（zassetAllow），再记元信息（noteLoaded）、开标签、目录跟随、定位行；
 *   >10MiB 走流式查看面只提示不拦。
 * - 保存路由 saveDirtyTab：草稿 → 另存为；活动标签 → saveDirtyIfAny（PM 富文本经保存队列按 revision 收口，草稿的富文本走 saveDraftAs；
 *   CSV 走补丁；只读模式拒绝；源码编辑面走视图自身的 save()）；后台标签 → 驻留缓冲保存；只剩恢复快照的标签 → 按快照内容落盘。
 * - 另存为 saveTextAs 返回落盘目标路径（null = 取消/失败），脏关闭守卫依赖其真假语义；草稿另存后弃草稿态并关旧标签。
 * - reloadDocument：clean 热刷新「完整读取成功才替换内容」，失败保留旧内容与基线；reloadActiveTab：F5 / 冲突条的重载入口，脏则先确认。
 * - closeTabGuarded：脏标签三键守卫；关闭自动保存开启时先保存，保存失败则保留标签。
 * - promptRename / finishRename：磁盘改名成功后才迁移标签、文档会话、模式 / 换行 / 锁等按路径驻留的状态，必要时重挂视图。
 * 依赖方向：app → file-ops → common/ipc、shell/external-changes、shell/autosave；不 import 其它壳层装配模块。
 * 本模块不保存文档状态：缓冲、脏标、编码、基线都在文档会话（ctx.documents），这里只做读写盘与标签生命周期。
 */
import { parseError } from '../common/errors';
import { save as saveDialog } from '@tauri-apps/plugin-dialog';
import { ooxmlClose, fileRename, pathsRenameRecords, openFile, zassetAllow, recentAdd, textOpen, textOpenMemoInvalidate, textSave, textRefresh, textReadAll, fileStat, fontRead, imageWrite, recoveryDiscard, deleteToTrash, exportMarkdownDocx, exportMarkdownPdf, revealInDir, type ExportResult, type OpenedInfo, type TabState, type Settings } from '../common/ipc';
import type { MarkdownKernelCache } from './markdown-kernel-cache';
import { sameDiskBaseline, type ExternalChangeCoordinator } from './external-changes';
import { serializeBufferedSave, type DiskBaseline } from '../common/editor-buffer';
import { dlgAlert, dlgConfirm, dlgPrompt, flash, overlayDialog, type OverlayMask } from './chrome';
import { closeActionFor } from './autosave';
import { errorText, t as $t, tf as $tf, getLang } from '../common/i18n';
import { normLocal, dirOf, isRealFilePath, joinPath } from '../common/paths';
import { resolveNewDocSaveDir } from '../common/save-location';
import type { MarkdownSurface as MarkdownSurfaceT } from '../markdown-view/pm/view';
import type { TextView as TextViewT, TextViewStatus } from '../text-view/view';
import type { EditView as EditViewT, EditStatus } from '../text-view/edit';
import type { CsvView as CsvViewT, CsvView } from '../csv-view/table';
import type { CompareView as CompareViewT } from '../compare-view/view';
import type { ImageView as ImageViewT } from '../image-view/view';
import type { PdfView } from '../pdf-view/view';
import type { RichDocxView as RichDocxViewT } from '../docx-rich/view';
import { type SessionField, DocumentSessionStore, type SourceBuffers, type SessionFlag, type DocumentSession } from './document-session';
import type { MarkdownKernel } from '../markdown-view/pm/kernel';
import { MarkdownSaveQueue } from './markdown-save';
import type { ViewMode } from '../common/mode';
import { ViewParking } from './view-lifecycle';
import type { ParkedView } from './view-router';
import { TabStore } from '../common/state';
import { viewModules as vm } from './view-modules';
// 导出 IR 与图片提取渲染器按需动态加载（见 exportMarkdown）：两者拖带 markdown-it / 图片解码链路，
// 不得进入首屏静态闭包。
// ---- ctx 类型（依据 app.ts 的注入字面量生成，成员随拆分自动更新；改名/收窄请改 app.ts 的绑定）----
export interface FileOpsCtx {
  CsvView: import('./view-modules').ViewModules['CsvView'];
  EDIT_LIMIT: import('./view-modules').ViewModules['EDIT_LIMIT'];
  EditView: import('./view-modules').ViewModules['EditView'];
  LANGUAGE_EXT: Record<string, string>;
  TextView: import('./view-modules').ViewModules['TextView'];
  activeTab: () => TabState | null;
  captureReloadTarget: (tab: TabState) => { isCurrent: () => boolean; dirty: boolean; };
  closedTabs: Array<{ path: string; route: TabState['route']; language: string | null }>;
  csvDelimiters: Map<string, string>;
  currentEncoding: (path: string) => Promise<string>;
  currentMarkdown: MarkdownSurfaceT | undefined;
  currentView: TextViewT | EditViewT | CsvViewT | CompareViewT | ImageViewT | PdfView | RichDocxViewT | null;
  currentViewKey: string;
  deletedPaths: SessionFlag;
  destroyView: () => void;
  dirtyPaths: SessionField<"dirty">;
  diskBaseline: (path: string) => DiskBaseline | null;
  documents: DocumentSessionStore;
  draftContent: SessionField<"draft">;
  draftSaveName: (draftPath: string, ext: string) => string;
  editStatus: EditStatus | null;
  editorBuffers: SourceBuffers;
  encodingByPath: SessionField<"encoding">;
  explicitRoot: boolean;
  externalChanges: ExternalChangeCoordinator;
  fileBinary: SessionFlag;
  fileMtimes: SessionField<"mtime">;
  fileReadonly: SessionFlag;
  fileSizes: SessionField<"size">;
  finishRename: (path: string, target: string, prefix: boolean, movedLiveView?: boolean) => void;
  hlOverride: Map<string, string>;
  keepRecoveryOnReload: Set<string>;
  docsDirCached: string | null;
  homeDirCached: string;
  localRoot: string | null;
  markdownProfiles: WeakMap<MarkdownKernel, { encoding: string; newline?: string | null | undefined; mixed?: boolean; }>;
  /** 渲染面切到源码面时寄存的温内核（重载与改名时同步处置，见 markdown-kernel-cache.ts）。 */
  markdownKernels: MarkdownKernelCache;
  markdownSaves: MarkdownSaveQueue;
  modeMap: Map<string, ViewMode>;
  modeOf: (tab: TabState) => ViewMode;
  mountEpoch: ReturnType<typeof import('./view-router').createMountView>['mountEpoch'];
  mruOrder: string[];
  noteLoaded: (path: string, { len, modifiedMs }: DiskBaseline) => void;
  noteSaved: (path: string, stat?: { len: number; modifiedMs: number }, clean?: boolean, session?: DocumentSession | undefined) => void;
  openFileIntoTab: (path: string, line?: number, opts?: { syncTree?: boolean }) => Promise<void>;
  openPath: (path: string, line?: number, isDir?: boolean, opts?: { syncTree?: boolean }) => Promise<void>;
  parkedViews: ViewParking<ParkedView>;
  rebuildTree: () => Promise<void>;
  recoveryPending: SessionField<"recovery">;
  refreshRecents: () => Promise<void>;
  reloadText: ReturnType<typeof import('./view-router').createMountView>['reloadText'];
  renameCsvStash: ReturnType<typeof import('./view-router').createMountView>['renameCsvStash'];
  csvHeldEdits: ReturnType<typeof import('./view-router').createMountView>['csvHeldEdits'];
  requestLineJump: ReturnType<typeof import('./view-router').createMountView>['requestLineJump'];
  removeConflictBar: (path: string) => void;
  render: () => void;
  routeForRenamedPath: (next: string) => { route: TabState['route']; language: string | null };
  saveBufferedTab: (path: string) => Promise<boolean>;
  saveCsvView: (view: InstanceType<typeof vm.CsvView>, path: string) => Promise<boolean>;
  saveDirtyIfAny: (explicit: boolean) => Promise<boolean>;
  saveDirtyTab: (path: string) => Promise<boolean>;
  saveDraftAs: (content: string, draftPath: string) => Promise<void>;
  saveRichMarkdown: (path: string) => Promise<boolean>;
  /** Markdown 离线导出（Word / PDF）：返回是否已生成文件；取消保存框返回 false 且不留半成品。 */
  exportMarkdown: (kind: 'docx' | 'pdf') => Promise<boolean>;
  saveTextAs: (content: string, defaultName: string, encoding?: string, sourcePath?: string | undefined, forbidSource?: boolean) => Promise<string | null>;
  scheduleStatusRender: () => void;
  setTabDirty: (path: string, dirty: boolean) => void;
  settings: Settings;
  store: TabStore;
  switchAnchor: ReturnType<typeof import('./view-router').createMountView>['switchAnchor'];
  syncTreeRootToActive: () => void;
  syncTreeToFile: (filePath: string) => void;
  tabLock: Set<string>;
  viewStatus: TextViewStatus | null;
  wrapMap: Map<string, boolean>;
  writeSnapshot: (path: string, content: string, draft: boolean) => Promise<boolean>;
}
// ---- ctx 类型结束 ----
/** 导出告警（后端 `CODE:明细`）→ 文案；未知代码原样保留（不丢信息）。 */
const EXPORT_WARNING_KEYS: Record<string, string> = {
  IMG_MISSING: 'export.warn.imgMissing',
  IMG_FORBIDDEN: 'export.warn.imgForbidden',
  IMG_TOO_LARGE: 'export.warn.imgTooLarge',
  IMG_UNSUPPORTED: 'export.warn.imgUnsupported',
  IMG_DECODE: 'export.warn.imgDecode',
  IMG_CACHE_MISS: 'export.warn.imgCacheMiss',
};
const EXPORT_WARNING_RE = /^([A-Z_]+):([\s\S]*)$/;
export function exportWarningText(warning: string): string {
  const match = EXPORT_WARNING_RE.exec(warning);
  const key = match ? EXPORT_WARNING_KEYS[match[1]!] : undefined;
  return key ? $tf(key, match![2] ?? '') : warning;
}

/** 导出完成：目标路径 + 「在资源管理器中显示」；有安全跳过项时列出（最多 5 条）。 */
function exportDoneDialog(target: string, result: ExportResult): void {
  const body = document.createElement('div');
  body.className = 'ov-body';
  const p = document.createElement('p');
  p.textContent = $tf('export.doneBody', target);
  body.appendChild(p);
  if (result.warnings.length > 0) {
    const head = document.createElement('p');
    head.textContent = $tf('export.warnings', result.warnings.length);
    const list = document.createElement('ul');
    list.className = 'export-warnings';
    for (const warning of result.warnings.slice(0, 5)) {
      const li = document.createElement('li');
      li.textContent = exportWarningText(warning);
      list.appendChild(li);
    }
    if (result.warnings.length > 5) {
      const more = document.createElement('li');
      more.textContent = $tf('export.moreWarnings', result.warnings.length - 5);
      list.appendChild(more);
    }
    body.append(head, list);
  }
  const row = document.createElement('div');
  row.style.cssText = 'display:flex;gap:8px;justify-content:flex-end;margin-top:14px;flex-wrap:wrap';
  let mask: OverlayMask | null = null;
  const mk = (label: string, primary: boolean, fn: () => void) => {
    const b = document.createElement('button');
    b.className = 'dlg-btn' + (primary ? ' primary' : '');
    b.textContent = label;
    b.addEventListener('click', () => {
      mask?.close();
      fn();
    });
    row.appendChild(b);
  };
  mk($t('ctx.revealInExplorer'), true, () => { void revealInDir(target).catch(err => flash($tf('err.openSysFail', errorText(err)))); });
  mk($t('common.close'), false, () => void 0);
  body.appendChild(row);
  mask = overlayDialog($t('export.doneTitle'), body, () => void 0);
  document.body.appendChild(mask);
}

export function createFileOps(ctx: FileOpsCtx) {
  const api = {
    /**
     * 返回值是「文档已转净」——关闭 / 退出守卫只认它，写盘在途又有新输入时仍是 false（不得放行）。
     * onWritten 在写盘被确认时回调一次（无论之后是否转净）：自动保存要的是这个「写入已确认」，
     * 两者不得混用。草稿分支不回调（另存为的成功与否由 saveDraftAs 自行提示）。
     */
    saveRichMarkdown: async function saveRichMarkdown(path: string, onWritten?: () => void): Promise<boolean> {
      const session = ctx.documents.get(path);
      const content = ctx.documents.getMarkdownContent(path);
      if (!session || content?.kind !== 'rich' || ctx.settings.readOnlyMode || ctx.tabLock.has(path))
        return false;
      const { kernel } = content;
      if (path.startsWith('draft://')) {
        try {
          const revision = kernel.revision;
          await ctx.saveDraftAs(kernel.getMarkdown(), path);
          return !ctx.documents.isCurrent(session) || (kernel.revision === revision && !kernel.dirty);
        }
        catch (error) {
          dlgAlert($tf('err.saveFail', errorText(error)));
          return false;
        }
      }
      const profile = ctx.markdownProfiles.get(kernel);
      if (!profile)
        return false;
      try {
        return await ctx.markdownSaves.save({
          kernel,
          newline: profile.newline,
          isCurrent: () => session.path === path && ctx.documents.isCurrent(session) && ctx.documents.getMarkdownContent(path) === content,
          write: (body: string) => textSave(path, body, profile.encoding, undefined, ctx.diskBaseline(path)),
          onSaved: (stat, clean) => {
            onWritten?.();
            ctx.noteSaved(path, stat, clean, session);
          },
        });
      }
      catch (error) {
        const failure = parseError(error);
        if (failure.code === 'UNMAPPABLE') {
          // 与源码编辑面同口径：不可映射 → 仅「另存为」（UTF-8），原文件不动、编码绑定不变、脏标保持
          if (await dlgConfirm($t('ed.unmappableAsk'))) {
            void ctx.saveTextAs(kernel.getMarkdown(), path.split(/[\\/]/).pop() ?? 'untitled.md', 'UTF-8', path);
          }
          return false;
        }
        dlgAlert($tf('err.saveFail', failure.message));
        return false;
      }
    },
    saveCsvView: async function saveCsvView(view: InstanceType<typeof CsvView>, path: string): Promise<boolean> {
      try {
        // 与文本 / Markdown 保存同口径：关闭「保存前自动备份旧版本」时传 0，不产生新备份
        const stat = await view.save(ctx.settings.backupEnabled === false ? 0 : ctx.settings.backupKeep ?? 3);
        if (stat)
          ctx.noteSaved(path, stat, true, ctx.documents.get(path));
        ctx.setTabDirty(path, view.dirty);
        ctx.scheduleStatusRender();
        return !view.dirty;
      }
      catch (error) {
        dlgAlert($tf('csv.saveFail', errorText(error)));
        return false;
      }
    },
    exportMarkdown: async function exportMarkdown(kind: 'docx' | 'pdf'): Promise<boolean> {
      const tab = ctx.activeTab();
      if (!tab || tab.language !== 'Markdown') return false;
      const real = isRealFilePath(tab.path);
      const stem = real
        ? (tab.path.split(/[\\/]/).pop() ?? '').replace(/\.[^.]+$/, '') || 'untitled'
        : ctx.draftSaveName(tab.path, 'md').replace(/\.md$/, '');
      const ext = kind === 'docx' ? 'docx' : 'pdf';
      const defaultPath = real ? joinPath(dirOf(tab.path), `${stem}.${ext}`) : `${stem}.${ext}`;
      let target: string | null;
      try {
        target = await saveDialog({ defaultPath });
      }
      catch (error) {
        dlgAlert($tf('err.saveAsFail', errorText(error)));
        return false;
      }
      if (!target)
        return false; // 取消：静默返回，不产生任何文件
      flash($t('export.preparing'));
      // 按需加载导出链路：ExportIrTooLargeError 经已加载模块取用，catch 里不重复发起网络/磁盘外的加载
      const mods = await Promise.all([
        import('../markdown-view/export-ir'),
        import('../markdown-view/export-figures'),
      ]).catch(error => {
        dlgAlert($tf('export.fail', errorText(error)), $t('export.failTitle'));
        return null;
      });
      if (!mods) return false;
      const [irMod, figMod] = mods;
      try {
        // 最新正文按文档会话取，与标签是否仍在前台无关（等分片期间用户可以切走标签）：活动源码编辑面 →
        // 会话里的源码缓冲 → 渲染面内核；都没有时（如超限 Markdown 的流式查看面）按标签编码从磁盘整读，
        // 读不到就失败——绝不按空文档导出，也不拿磁盘旧版顶替内存里的新正文。
        const live = ctx.activeTab()?.path === tab.path && ctx.currentView instanceof ctx.EditView ? ctx.currentView.getContent() : undefined;
        const content = ctx.documents.getMarkdownContent(tab.path);
        let source = live
          ?? (content?.kind === 'source' ? content.buffer.state.sliceDoc() : undefined)
          ?? (content?.kind === 'rich' ? content.kernel.getMarkdown() : undefined);
        if (source === undefined) {
          if (!real) {
            dlgAlert($tf('export.fail', tab.path), $t('export.failTitle'));
            return false;
          }
          try {
            source = await textReadAll(tab.path, await ctx.currentEncoding(tab.path));
          }
          catch (error) {
            dlgAlert($tf('export.fail', errorText(error)), $t('export.failTitle'));
            return false;
          }
        }
        let ir = await irMod.buildExportIr(source, { title: stem, docPath: real ? tab.path : null, renderFigures: figMod.createExportFigureRenderer() });
        if (kind === 'docx') ir = await figMod.rasterizeIrForDocx(ir);
        // 提示块标题等导出文案随界面语言输出；后端缺省时按已保存设置兜底
        ir.language = getLang();
        const result = await (kind === 'docx' ? exportMarkdownDocx : exportMarkdownPdf)(ir, target);
        exportDoneDialog(target, result);
        return true;
      }
      catch (err) {
        dlgAlert(err instanceof irMod.ExportIrTooLargeError ? $t('export.tooLarge') : $tf('export.fail', errorText(err)), $t('export.failTitle'));
        return false;
      }
    },
    reloadDocument: async function reloadDocument(path: string, observed: DiskBaseline, isCurrent: () => boolean): Promise<'reloaded' | 'readError' | 'busy'> {
      const tab = ctx.activeTab();
      if (!tab || tab.path !== path || !isCurrent())
        return 'busy';
      const oversized = observed.len > ctx.EDIT_LIMIT;
      if (oversized && (ctx.dirtyPaths.get(path) === true
        || (tab.route === 'text' && ctx.modeOf(tab) !== 'csv' && !(ctx.currentView instanceof ctx.TextView))))
        return 'readError';
      const anchor = ctx.currentMarkdown?.path === path ? ctx.currentMarkdown.sourceAnchorLine()
        : ctx.editStatus?.line ?? ctx.viewStatus?.visibleLine;
      let loaded: {
        text: string;
        encoding: string;
      } | undefined;
      let stat: Awaited<ReturnType<typeof fileStat>> | undefined;
      try {
        const refreshed = await textRefresh(path);
        if (!isCurrent())
          return 'busy';
        if (refreshed?.len !== undefined && refreshed.len !== observed.len)
          return 'readError';
        // 只有文本路由用得上正文；图片、PDF 等路由读出来也会被丢弃，还会为二进制文件白跑一次行索引
        if (observed.len <= ctx.EDIT_LIMIT && tab.route === 'text') {
          const encoding = ctx.encodingByPath.get(path) ?? (await textOpen(path)).encoding.name;
          if (!isCurrent())
            return 'busy';
          loaded = { text: await textReadAll(path, encoding), encoding };
          if (!isCurrent())
            return 'busy';
        }
        const finalStat = await fileStat(path);
        if (!isCurrent())
          return 'busy';
        if (finalStat.isDir || !sameDiskBaseline(observed, finalStat))
          return 'readError';
        stat = finalStat;
      }
      catch {
        return isCurrent() ? 'readError' : 'busy';
      }
      if (anchor && anchor > 0)
        ctx.switchAnchor.set(path, anchor);
      for (const [key, parked] of ctx.parkedViews.entriesArray())
        if (parked.path === path)
          ctx.parkedViews.delete(key);
      ctx.editorBuffers.delete(path);
      ctx.documents.clearMarkdownContent(path); // PM 内核随重载销毁：旧文档对象与异步世代一并作废
      ctx.markdownKernels.discard(path); // 寄存在源码面的温内核同样出自重载前的文本，一并作废
      // 「保留」只指盘上快照（冲突条重载前为旧编辑写的那份）；内存里的恢复挂起是旧内容的化身，必须清——
      // 重挂时它优先于重载文本作初始文档（源码面）或内核源文本（PM 面），留着就是「重载后仍是旧内容且仍脏」。
      // 源码面此前靠 maybeRenderView 的哨兵期清理兜住，PM 面没有那一层。
      const keepRecovery = ctx.keepRecoveryOnReload.delete(path);
      ctx.recoveryPending.delete(path);
      const session = ctx.documents.get(path)!;
      ctx.documents.changed(session);
      ctx.reloadText.delete(session);
      if (loaded && tab.route === 'text')
        ctx.reloadText.set(session, loaded);
      if (!keepRecovery && ctx.dirtyPaths.get(path) === true)
        void recoveryDiscard([path]).catch(() => void 0);
      ctx.dirtyPaths.delete(path);
      ctx.removeConflictBar(path);
      ctx.deletedPaths.delete(path);
      textOpenMemoInvalidate(path);
      if (loaded)
        ctx.encodingByPath.set(path, loaded.encoding);
      else
        ctx.encodingByPath.delete(path);
      if (oversized) {
        ctx.externalChanges.recordStreamed(path, stat);
        ctx.fileMtimes.set(path, stat.modifiedMs);
        ctx.fileSizes.set(path, stat.len);
      }
      else
        ctx.noteLoaded(path, stat);
      ctx.currentViewKey = '\u0000reload';
      ctx.render();
      return 'reloaded';
    },
    openPath: async function openPath(path: string, line?: number, isDir = false, opts?: {
      syncTree?: boolean;
    }): Promise<void> {
      if (isDir) {
        ctx.localRoot = normLocal(path);
        ctx.explicitRoot = true; // 显式指定根——后续仅剩伪标签时不清树
        void recentAdd(path).then(() => void ctx.refreshRecents());
        await ctx.rebuildTree();
        return;
      }
      await ctx.openFileIntoTab(path, line, opts);
    },
    openFileIntoTab: async function openFileIntoTab(path: string, line?: number, opts?: {
      syncTree?: boolean;
    }): Promise<void> {
      try {
        const info: OpenedInfo = await openFile(path);
        // 默认模式改由 modeOf 按 settings+元数据推导（mode.ts），openPath 不再写 modeMap。
        // 元数据须在 store.open 之前就位——open 同步触发渲染，否则先按缺省查看态挂载
        // 所有真实文件打开前授权目录；关闭/恢复会话时整体重建可撤销 scope。
        await zassetAllow(dirOf(info.path)).catch(err => console.warn('zasset_allow', String(err)));
        ctx.fileSizes.set(info.path, info.len);
        if (info.binary)
          ctx.fileBinary.add(info.path);
        else
          ctx.fileBinary.delete(info.path);
        // 已有读取基线的路径（标签已开：文件树 / 最近 / 相对链接 / CLI 再次打开）不覆盖基线——
        // 基线被改成当前磁盘版本后，外部修改检测再也看不出差别，脏标签会不经冲突检查直接覆盖外部版本。
        // 首次打开才立基线（与 ensureFileMeta 同一守卫）。
        if (!ctx.diskBaseline(info.path))
          ctx.noteLoaded(info.path, { len: info.len, modifiedMs: info.modifiedMs });
        // Pass 1：text_open 按路径备忘预热——挂载链上 currentEncoding 与 EditView 探测的两次
        // text_open 均命中备忘，打开路径串行 IPC 由 4 次（open_file/text_open×2/text_read_all）
        // 降为 2 次（open_file → text_read_all，text_open 与模块加载并行已在挂载分支处理）
        if (info.route === 'text')
          void textOpen(info.path).catch(() => undefined);
        ctx.deletedPaths.delete(info.path); // 重新打开成功 = 文件在场，清删除标记
        if (info.readonly)
          ctx.fileReadonly.add(info.path);
        else
          ctx.fileReadonly.delete(info.path);
        // >10MB 走流式查看面 → 轻提示一次（只读不再拦截——照常进编辑面，故无只读提示）
        // （CSV/TSV 默认表格态本就可用，超限不算"被拦"，不提示）
        const tableLang = info.language === 'CSV' || info.language === 'TSV';
        if (info.route === 'text' && !tableLang && info.len > ctx.EDIT_LIMIT) {
          flash($tf('edit.tooLarge', (info.len / 1048576).toFixed(1)));
        }
        ctx.store.open({ path: info.path, route: info.route, language: info.language, scroll: 0 });
        if (line && info.route === 'text') {
          // 带行号打开：定位绑定在目标标签的视图挂载完成之时（源码 / 流式 / 即时渲染三种形态都由壳层路由
          // 按各自的接口定位）。不靠固定延时——大文件挂载慢时固定延时会落空；挂载完成前用户已切走则作废。
          ctx.requestLineJump(info.path, line);
        }
        void recentAdd(info.path).then(() => void ctx.refreshRecents());
        // 目录跟随：树根切到文件所在目录并定位高亮
        if (opts?.syncTree !== false && isRealFilePath(info.path))
          ctx.syncTreeToFile(info.path);
      }
      catch (err) {
        flash($tf('err.openFail', errorText(err)));
        dlgAlert($tf('err.openFail', errorText(err)));
      }
    },
    /** 关闭标签（带未保存守卫）。返回的 Promise：true = 已关闭，false = 取消 / 保存失败而保留标签——
     *  批量关闭据此串行逐个等待，任一取消即中止后续，任一时刻至多一个确认框。 */
    closeTabGuarded: async function closeTabGuarded(i: number, after?: () => void): Promise<boolean> {
      const t0 = ctx.store.tabs[i];
      if (!t0)
        return false;
      const dirty = ctx.dirtyPaths.get(t0.path) === true;
      const discardAndClose = (): boolean => {
        ctx.recoveryPending.delete(t0.path); // 放弃 / 保存关闭：内存 pending 与盘上快照一并弃（不清会复活已弃内容）
        void recoveryDiscard([t0.path]).catch(() => void 0);
        ctx.store.closeByPath(t0.path);
        after?.();
        return true;
      };
      if (closeActionFor(dirty, ctx.settings.closeAutoSave) === 'save') {
        const ok = await ctx.saveDirtyTab(t0.path);
        return closeActionFor(true, true, ok) === 'close' ? discardAndClose() : false;
      }
      if (!dirty) {
        ctx.store.closeByPath(t0.path);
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
          const ok = await ctx.saveDirtyTab(t0.path);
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
    saveTextAs: async function saveTextAs(content: string, defaultName: string, encoding = 'UTF-8', sourcePath = ctx.activeTab()?.path, forbidSource = false): Promise<string | null> {
      let target: string | null;
      try {
        let defaultPath = defaultName;
        if (sourcePath?.startsWith('draft://')) {
          const resolved = await resolveNewDocSaveDir({
            mode: ctx.settings.newDocSaveMode ?? 'current',
            customDir: ctx.settings.newDocSaveDir ?? null,
            activePath: ctx.store.tabs.find(t => isRealFilePath(t.path))?.path ?? null,
            treeRoot: ctx.localRoot,
            docsDir: ctx.docsDirCached,
            homeDir: ctx.homeDirCached,
          }, {
            isUsableDir: async path => {
              const stat = await fileStat(path);
              return stat.isDir === true;
            },
          });
          if (resolved.dir) defaultPath = joinPath(resolved.dir, defaultName);
          if (resolved.fallbackFrom) flash($tf('set.saveFallback', resolved.dir ?? ''));
        }
        target = await saveDialog({ defaultPath });
      }
      catch (error) {
        dlgAlert($tf('err.saveAsFail', errorText(error)));
        return null;
      }
      if (!target)
        return null;
      if (forbidSource && sourcePath && normLocal(target) === normLocal(sourcePath)) {
        flash($t('msg.utf8CopySamePath'));
        return null;
      }
      if (ctx.settings.readOnlyMode && ctx.store.tabs.some((t) => normLocal(t.path) === normLocal(target))) {
        flash($t('set.readOnlyMode'));
        return null;
      }
      const other = ctx.store.tabs.find((tab) => normLocal(tab.path) === normLocal(target) && tab.path !== sourcePath);
      const active = ctx.activeTab();
      if (other && ctx.dirtyPaths.get(other.path) === true) {
        dlgAlert($tf('msg.draftTargetDirty', target));
        return null;
      }
      const targetSession = ctx.documents.get(other?.path ?? target);
      try {
        let finalContent = content;
        // 搬图先于写盘：这次新写出的图片记下来，写盘失败就撤掉，草稿重试另存时不会攒下一堆带序号的副本
        const copiedImages: string[] = [];
        // 草稿首次保存为正式 Markdown：把草稿阶段存入 pasted-images 的图片自动搬入目标同级 ./assets/ 并改为相对路径
        if (sourcePath?.startsWith('draft://') && /\.(?:md|markdown|mdown|mkd)$/i.test(target) && /pasted-images/i.test(content)) {
          try {
            const { migrateDraftImages } = await import('../markdown-view/draft-image-migrate');
            const { invoke } = await import('@tauri-apps/api/core');
            const moved = await migrateDraftImages(content, target, {
              defaultImageDir: () => invoke<string>('default_image_dir').catch(() => null),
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
          stat = await textSave(target, finalContent, encoding);
        } catch (error) {
          for (const image of copiedImages) void deleteToTrash(image).catch(() => {});
          throw error;
        }
        if (other) {
          // 目标是另一个已打开的干净标签：盘上内容已被这次另存替换，它的驻留视图 / 缓冲 / 内核还是旧文本，
          // 不作废就会「基线 == 磁盘」而被当成没变，继续显示旧内容、再保存时把刚写出的文件盖掉
          for (const [parkedKey, parked] of ctx.parkedViews.entriesArray())
            if (parked.path === other.path) ctx.parkedViews.delete(parkedKey);
          ctx.editorBuffers.delete(other.path);
          ctx.documents.clearMarkdownContent(other.path);
          ctx.markdownKernels.discard(other.path);
        }
        ctx.noteSaved(other?.path ?? target, stat, false, targetSession); // 另存为新路径也要立基线：否则该路径一旦已开标签，2s 轮询会当成外部修改
        // 目标就是活动标签自己（另存同名/同路径）：上面的 other 分支不含它——基线刚被推进，
        // 而活动视图的缓冲 / PM 内核还是旧文本，再保存就会用旧内容盖掉刚写出的文件。
        // 与重载同口径：哨兵换挂以磁盘为权威（哨兵期不保留缓冲，PM 内核一并作废）。
        if (active && normLocal(active.path) === normLocal(target)) {
          for (const [parkedKey, parked] of ctx.parkedViews.entriesArray())
            if (parked.path === active.path) ctx.parkedViews.delete(parkedKey);
          ctx.editorBuffers.delete(active.path);
          ctx.documents.clearMarkdownContent(active.path);
          ctx.markdownKernels.discard(active.path);
          ctx.currentViewKey = '\u0000reload';
          ctx.render();
        }
        flash($tf('msg.saved', target));
        return target;
      }
      catch (err) {
        dlgAlert($tf('err.saveFail', errorText(err)));
        return null;
      }
    },
    saveDraftAs: async function saveDraftAs(content: string, draftPath: string): Promise<void> {
      const ticket = ctx.documents.capture(draftPath);
      const language = ctx.store.tabs.find((t) => t.path === draftPath)?.language;
      const ext = ctx.LANGUAGE_EXT[language ?? ''] ?? 'txt';
      const target = await ctx.saveTextAs(content, ctx.draftSaveName(draftPath, ext), 'UTF-8', draftPath);
      if (!target)
        return;
      if (!ctx.documents.unchanged(ticket)) {
        flash($t('msg.savedOlderDraft'));
        return;
      }
      const dupIdx = ctx.store.tabs.findIndex((t) => normLocal(t.path) === normLocal(target));
      if (dupIdx >= 0 && ctx.dirtyPaths.get(ctx.store.tabs[dupIdx].path) === true) {
        dlgAlert($tf('msg.draftTargetDirty', target));
        return;
      }
      if (dupIdx >= 0)
        ctx.store.closeByPath(ctx.store.tabs[dupIdx].path);
      await ctx.openPath(target);
      if (!ctx.documents.unchanged(ticket)) {
        flash($t('msg.savedOlderDraft'));
        return;
      }
      ctx.draftContent.delete(draftPath);
      ctx.recoveryPending.delete(draftPath);
      void recoveryDiscard([draftPath]).catch(() => void 0);
      ctx.setTabDirty(draftPath, false);
      ctx.store.closeByPath(draftPath);
    },
    saveDirtyIfAny: async function saveDirtyIfAny(explicit: boolean): Promise<boolean> {
      if (ctx.currentMarkdown?.isDirty) {
        const path = ctx.currentMarkdown.path;
        // 关闭 / 退出守卫（explicit）以返回值为准：只有文档已转净才算保存成功，仍有新输入不得放行。
        // 自动保存（file 模式）看「写入已确认」：写盘在途又有新输入时文件其实已经写成功，
        // 按返回值记成失败会连续累计并弹出「自动保存失败」。
        if (explicit) return ctx.saveRichMarkdown(path);
        let written = false;
        const clean = await api.saveRichMarkdown(path, () => { written = true; });
        return written || clean;
      }
      // 表格的未保存修改还在壳层手里（暂存实例被淘汰，重建后又没能恢复）：存不了，仍算未保存。
      // 关闭 / 退出守卫（explicit）据此不放行并如实提示——不会因为视图自身不脏而被当成已保存、静默关闭
      if (explicit && ctx.currentView instanceof ctx.CsvView) {
        const held = ctx.csvHeldEdits(ctx.activeTab()?.path ?? '');
        if (held > 0) { flash($tf('csv.editsHeld', held)); return false; }
      }
      if (ctx.currentView instanceof ctx.CsvView && ctx.currentView.dirty) {
        if (!explicit && (ctx.settings.autoSaveTarget ?? 'sidecar') === 'sidecar')
          return false;
        return ctx.saveCsvView(ctx.currentView, ctx.activeTab()!.path);
      }
      if (ctx.settings.readOnlyMode) {
        if (explicit)
          flash($t('set.readOnlyMode'));
        return !ctx.dirtyPaths.get(ctx.activeTab()?.path ?? '');
      }
      if (ctx.currentView instanceof ctx.EditView && ctx.editStatus?.dirty) {
        const vpath = ctx.currentView.filePath;
        if (vpath && ctx.store.tabs.some((t) => t.path === vpath)) {
          if (!explicit && (ctx.settings.autoSaveTarget ?? 'sidecar') === 'sidecar') {
            // sidecar：切换不写原文件——内容进快照，重挂还原
            ctx.writeSnapshot(vpath, ctx.currentView.getContent(), false);
            return false; // 仍脏（正确：从未保存）
          }
          await ctx.currentView.save(); // 写盘成功的收口在 save() 内的 onSaved（见 noteSaved 注释）
          return !ctx.editStatus?.dirty;
        }
        return false; // 草稿无法原地保存；或标签已关闭（守卫已决策）
      }
      const path = ctx.activeTab()?.path;
      if (path && ctx.dirtyPaths.get(path) === true && ctx.editorBuffers.has(path))
        return ctx.saveBufferedTab(path);
      // 活动的富文本标签在挂载窗口期没有编辑面：按内核当前内容走富文本保存（与后台标签同口径）；
      // 脏内容只在恢复快照里时同样不能报「已保存」——返回 false 让关闭 / 退出守卫留住标签，不丢编辑
      if (path && ctx.dirtyPaths.get(path) === true) {
        const rich = ctx.documents.getMarkdownContent(path);
        if (rich?.kind === 'rich' && ctx.markdownProfiles.has(rich.kernel)) return await api.saveRichMarkdown(path);
        return false;
      }
      return true;
    },
    saveBufferedTab: async function saveBufferedTab(path: string): Promise<boolean> {
      const buffer = ctx.editorBuffers.get(path);
      if (!buffer || ctx.settings.readOnlyMode)
        return false;
      const state = buffer.state;
      const ticket = ctx.documents.capture(path);
      try {
        let encoding: string;
        try {
          encoding = await ctx.currentEncoding(path);
        }
        catch {
          if (!await dlgConfirm($t('save.unknownEncodingAsk')))
            return false;
          encoding = 'UTF-8';
        }
        const stat = await textSave(path, serializeBufferedSave({ ...buffer, state }), encoding, undefined, ctx.diskBaseline(path));
        // 等待写盘期间用户可能切回继续编辑，只有同一缓冲身份才可转净。
        const live = ctx.currentView instanceof ctx.EditView ? ctx.currentView.view : undefined;
        const livePath = ctx.currentView instanceof ctx.EditView ? ctx.currentView.filePath : null;
        const clean = ctx.documents.unchanged(ticket) && ctx.editorBuffers.get(path)?.state === state && !(livePath === path && live && live.state.doc !== state.doc);
        if (clean) {
          buffer.dirty = false;
          ctx.setTabDirty(path, false);
        }
        ctx.noteSaved(path, stat, clean, ticket.session);
        return clean;
      }
      catch (err) {
        dlgAlert($tf('err.saveFail', errorText(err)));
        return false;
      }
    },
    saveDirtyTab: async function saveDirtyTab(path: string): Promise<boolean> {
      if (path.startsWith('draft://')) {
        // 草稿正文取当前权威内容（data-model §1.2 判别联合）：富文本草稿经 PM 内核取，活动源码编辑面取编辑器状态，
        // 其余取驻留缓冲——不得拿上次会话落盘的 draftContent 顶替（编辑后未到节流落盘窗口时它是旧值）。
        const rich = ctx.documents.getMarkdownContent(path);
        const live = ctx.activeTab()?.path === path && ctx.currentView instanceof ctx.EditView ? ctx.currentView.getContent() : undefined;
        const content = rich?.kind === 'rich' ? rich.kernel.getMarkdown()
          : live ?? ctx.editorBuffers.get(path)?.state.doc.toString() ?? ctx.draftContent.get(path) ?? '';
        const ticket = ctx.documents.capture(path);
        const language = ctx.store.tabs.find((t) => t.path === path)?.language;
        const ext = ctx.LANGUAGE_EXT[language ?? ''] ?? 'txt';
        return (await ctx.saveTextAs(content, ctx.draftSaveName(path, ext), 'UTF-8', path)) !== null && ctx.documents.unchanged(ticket);
      }
      if (ctx.activeTab()?.path === path)
        return await ctx.saveDirtyIfAny(true); // 关闭守卫：必须真实落盘
      if (ctx.editorBuffers.has(path))
        return ctx.saveBufferedTab(path);
      // 富文本（ProseMirror）标签：脏内容只在内核里，按内核当前内容走富文本保存队列。
      // 不得落到下面的恢复快照分支：快照按节拍更新，会落后于最新输入，落盘即丢编辑。
      const rich = ctx.documents.getMarkdownContent(path);
      if (rich?.kind === 'rich' && ctx.markdownProfiles.has(rich.kernel))
        return await api.saveRichMarkdown(path);
      // 脏内容仅驻留恢复快照的后台纯文本标签——按快照内容直接落盘，
      // 不再强制激活标签致退出/全部关闭链因「savePending」中断（口径与 saveBufferedTab 一致）。
      const pending = ctx.recoveryPending.get(path);
      if (pending) {
        const ticket = ctx.documents.capture(path);
        try {
          let encoding: string;
          try {
            encoding = await ctx.currentEncoding(path);
          }
          catch {
            if (!await dlgConfirm($t('save.unknownEncodingAsk')))
              return false;
            encoding = 'UTF-8';
          }
          const stat = await textSave(path, pending.content, encoding, undefined, ctx.diskBaseline(path));
          const clean = ctx.documents.unchanged(ticket) && ctx.recoveryPending.get(path) === pending;
          if (clean)
            ctx.setTabDirty(path, false);
          ctx.noteSaved(path, stat, clean, ticket.session);
          return clean;
        }
        catch (err) {
          dlgAlert($tf('err.saveFail', errorText(err)));
          return false;
        }
      }
      // 无驻留缓冲的标签激活后交用户处理，不静默关闭。
      const idx = ctx.store.tabs.findIndex((t) => t.path === path);
      if (idx >= 0)
        ctx.store.activate(idx);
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
        const editor = ctx.currentView instanceof ctx.EditView ? ctx.currentView : null;
        const viewPath = editor?.filePath ?? null;
        const follows = !!viewPath && under(viewPath);
        const rename = () => fileRename(path, target);
        const movedLiveView = follows && !!editor;
        const move = follows && editor ? editor.relocate(target + viewPath.slice(path.length), rename) : rename();
        void move
          .then(() => ctx.finishRename(path, target, prefix, movedLiveView))
          .catch((err: unknown) => {
          const text = String(err);
          dlgAlert(text.includes('EXISTS') ? $t('msg.nameExists')
            : text.includes('NOT_FOUND') ? $t('err.renameMissing')
              : $tf('err.renameFail', errorText(text)));
        });
      });
    },
    finishRename: function finishRename(path: string, target: string, prefix: boolean, movedLiveView = false): void {
      const under = (candidate: string): boolean => candidate === path || (prefix && (candidate.startsWith(path + '\\') || candidate.startsWith(path + '/')));
      const affected = ctx.store.tabs.filter((t) => under(t.path));
      const active = ctx.activeTab();
      // PM 面的路径在挂载时固定：活动标签正处富文本形态时改名 → 重挂（内核随文档会话迁移，内容与脏标不丢）
      const richActive = !!active && ctx.currentMarkdown?.path === active.path && under(active.path);
      const remountActive = !prefix && !!active && under(active.path) && (richActive || affected.some((t) => {
        if (t.routeLocked)
          return false;
        const next = target + t.path.slice(path.length);
        return ctx.routeForRenamedPath(next).route !== t.route;
      }));
      let preserveView = movedLiveView && !remountActive && !!active && under(active.path);
      if (remountActive && active) {
        if (ctx.currentView instanceof ctx.EditView && ctx.editStatus?.dirty) {
          ctx.recoveryPending.set(active.path, { content: ctx.currentView.getContent(), diskChanged: false });
        }
        ctx.destroyView();
        ctx.currentViewKey = '\u0000';
        ctx.mountEpoch.next();
      }
      else if (active && under(active.path) && ctx.currentView && 'adoptPath' in ctx.currentView) {
        ctx.currentView.adoptPath(target + active.path.slice(path.length));
      }
      const migrate = <T,>(map: Map<string, T>, oldPath: string, newPath: string): void => {
        if (!map.has(oldPath))
          return;
        map.set(newPath, map.get(oldPath)!);
        map.delete(oldPath);
      };
      for (const tab of affected) {
        const next = target + tab.path.slice(path.length);
        const previousRoute = tab.route;
        const previousLanguage = tab.language;
        ctx.documents.rename(tab.path, next);
        ctx.renameCsvStash(tab.path, next);
        ctx.documents.deleted.delete(next);
        const moved = ctx.documents.get(next);
        if (moved)
          ctx.documents.bumpSaveEpoch(next); // 改名即视为一次换文：在途的保存回执 / 探测不得落到旧身份上
        if (!prefix && !tab.routeLocked) {
          const kind = ctx.routeForRenamedPath(next);
          if (kind.route !== tab.route || kind.language !== tab.language) {
            for (const [parkedKey, parked] of ctx.parkedViews.entriesArray()) {
              if (parked.path === next || parked.path === tab.path)
                ctx.parkedViews.delete(parkedKey);
            }
          }
          tab.route = kind.route;
          tab.language = kind.language;
          if (tab === active && (kind.route !== previousRoute || kind.language !== previousLanguage))
            preserveView = false;
        }
        migrate(ctx.modeMap, tab.path, next);
        migrate(ctx.wrapMap, tab.path, next);
        migrate(ctx.csvDelimiters, tab.path, next);
        migrate(ctx.hlOverride, tab.path, next);
        migrate(ctx.switchAnchor, tab.path, next);
        ctx.markdownKernels.rename(tab.path, next);
        if (ctx.tabLock.delete(tab.path))
          ctx.tabLock.add(next);
        textOpenMemoInvalidate(tab.path);
        if (['Docx', 'Pptx', 'Xlsx', 'Pdf'].includes(previousLanguage ?? '')) {
          void ooxmlClose(tab.path).catch(err => console.warn('ooxml_close', String(err)));
        }
        const pending = ctx.recoveryPending.get(next);
        if (pending)
          ctx.writeSnapshot(next, pending.content, false);
        void recoveryDiscard([tab.path]).catch(err => console.warn('Discard renamed recovery failed', err));
        ctx.mruOrder = ctx.mruOrder.map((p) => p === tab.path ? next : p);
        for (const closed of ctx.closedTabs)
          if (closed.path === tab.path)
            closed.path = next;
      }
      for (const [parkedKey, parked] of ctx.parkedViews.entriesArray()) {
        if (under(parked.path))
          ctx.parkedViews.delete(parkedKey);
      }
      if (preserveView && active && ctx.currentViewKey.startsWith(`${active.path}#`)) {
        ctx.currentViewKey = (target + active.path.slice(path.length)) + ctx.currentViewKey.slice(active.path.length);
      }
      else if (prefix && active && under(active.path) && ctx.currentViewKey.startsWith(`${active.path}#`)) {
        const nextPath = target + active.path.slice(path.length);
        const rest = ctx.currentViewKey.slice(active.path.length);
        const nextTab = affected.find((tab) => tab.path === nextPath);
        ctx.currentViewKey = nextTab && rest.split('#')[2] === ctx.modeOf(nextTab) ? nextPath + rest : '\u0000';
      }
      ctx.store.renamePath(path, target, !prefix);
      ctx.syncTreeRootToActive();
      void ctx.rebuildTree();
      void pathsRenameRecords(path, target).then(() => void ctx.refreshRecents())
        .catch(err => console.warn('Rename path records failed', err));
      flash($t('msg.renamed'));
    },
    reloadActiveTab: async function reloadActiveTab(tab: TabState | null | undefined, confirmDirty: boolean): Promise<void> {
      if (!tab || tab !== ctx.activeTab() || !isRealFilePath(tab.path))
        return;
      const path = tab.path;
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
