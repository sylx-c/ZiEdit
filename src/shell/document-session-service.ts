import { isSourceView, isTableView, viewPath } from './view-capabilities';
import { captureTableRevision, type TablePurpose } from './document-revision';
import { openUrl } from '@tauri-apps/plugin-opener';
import { relativeToRoot } from '../file-tree/tree-paths';
import { openFile, zassetAllow, textOpen, textOpenMemoInvalidate, recoverySnapshot, recoveryDiscard, type SessionState, type TabState } from '../common/ipc';
import type { DiskBaseline } from '../common/editor-buffer';
import type { EditorView } from '@codemirror/view';
import { flash } from './chrome';
import { errorText, t as $t, tf as $tf } from '../common/i18n';
import { normLocal, dirOf, isRealFilePath } from '../common/paths';
import { snapshotHint, INITIAL_SNAP_HINTS, tableRecoveryMeta } from './recovery-hints';
import { createFileOps } from './file-ops';
import { MarkdownSaveQueue } from './markdown-save';
import { MarkdownKernelCache } from './markdown-kernel-cache';
import type { EditorView as MarkdownEditorView } from 'prosemirror-view';
import type { Node as MarkdownNode } from 'prosemirror-model';
import { DocumentSessionStore, type DocumentTicket } from './document-session';
import { writeErrorReceipt, writeReceipt } from '../common/operation-state';
import type { SaveStat } from '../common/ipc';
import { viewModules as vm, ensureImagehost } from './view-modules';
import type { Workbench } from './app';

export type DocumentSessionService = ReturnType<typeof createDocumentSessionService>;

export function createDocumentSessionService(workbench: Workbench) {
  const markdownSaves = new MarkdownSaveQueue();
  /** 渲染面切到源码面时寄存的温内核：源码里没有改动就原样复用，不重新解析（见 markdown-kernel-cache.ts）。 */
  const markdownKernels = new MarkdownKernelCache();
  /** 每个内核的文件档案：编码与行尾基线（源码面接手文档时带过去，免去为取行尾再读一次盘）。 */
  const markdownProfiles = new WeakMap<import('../markdown-view/pm/kernel').MarkdownKernel, { encoding: string; newline?: string | null; mixed?: boolean }>();
  const documents = new DocumentSessionStore();

  const fileOps = createFileOps({
    get docs() { return workbench.docs; },
    get chrome() { return workbench.chrome; },
    get state() { return workbench.state; },

    get EDIT_LIMIT() { return vm.EDIT_LIMIT; },
    get captureReloadTarget() { return workbench.actions.captureReloadTarget; },
    get externalChanges() { return workbench.actions.externalChanges; },
    get keepRecoveryOnReload() { return workbench.actions.keepRecoveryOnReload; },
    get mountEpoch() { return workbench.router.mountEpoch; },
    get noteLoaded() { return workbench.actions.noteLoaded; },
    get reloadText() { return workbench.router.reloadText; },
    get renameCsvStash() { return workbench.router.renameCsvStash; },
    get csvHeldEdits() { return workbench.router.csvHeldEdits; },
    get requestLineJump() { return workbench.router.requestLineJump; },
    get removeConflictBar() { return workbench.actions.removeConflictBar; },
    get switchAnchor() { return workbench.router.switchAnchor; },
  });

  async function openPath(path: string, line?: number, isDir = false, opts?: { syncTree?: boolean }): Promise<void> {
    if (isDir) {
      // 打开文件夹即记住它；从该根进入子目录或返回祖先（树/路径框内导航）不算换一个打开对象
      const dir = normLocal(path);
      const root = workbench.state.localRoot ? normLocal(workbench.state.localRoot) : null;
      const navigating = !!(workbench.state.explicitRoot && root
        && (relativeToRoot(root, dir) !== null || relativeToRoot(dir, root) !== null));
      if (!navigating) workbench.state.openedFolder = dir;
    }
    return fileOps.openPath(path, line, isDir, opts);
  }

  async function openFileIntoTab(path: string, line?: number, opts?: import('./file-ops').OpenOptions): Promise<void> { return fileOps.openFileIntoTab(path, line, opts); }

  // ---- 目录跟随：串行执行，避免多文件并发打开时重建竞态 ----
  let treeSyncQueue: Promise<void> = Promise.resolve();
  function syncTreeToFile(filePath: string): void {
    treeSyncQueue = treeSyncQueue
      .then(async () => {
        // 文件树模块可能仍在加载。根目录由工作台持有，异根时重建会让旧的加载结果失效。
        // 目录默认收起：同根打开不展开、不重建，仅更新活动文件记录；
        // 异根才自动跟随换根，新根默认收起（expandRoots=false，见 rebuildTree）。
        if (workbench.state.localRoot && relativeToRoot(workbench.state.localRoot, filePath)) {
          workbench.chrome.tree?.setActive(filePath);
          return;
        }
        workbench.state.localRoot = normLocal(dirOf(filePath));
        workbench.state.explicitRoot = false; // 根因跟随文件而变，不再视为显式指定
        await workbench.chrome.rebuildTree();
      })
      .catch(() => { /* 目录跟随失败不阻断打开 */ });
  }

  /** 补齐文件元信息（会话恢复/CLI 打开未经 openPath 的标签：大小/修改时间/只读，状态栏列依赖）。
   *  元数据就绪后落到默认模式（≤10MB 且可写 → 编辑），闪切一次可接受。 */
  function ensureFileMeta(path: string): void {
    if (!isRealFilePath(path) || documents.mtimes.has(path)) return;
    const session = documents.ensure(path);
    const saveEpoch = documents.getSaveEpoch(path);
    const isCurrent = () => session.path === path && documents.isCurrent(session)
      && documents.getSaveEpoch(path) === saveEpoch && !documents.snapshot(path).loadedDiskBaseline;
    documents.mtimes.set(path, 0); // 先占位防重复请求
    void openFile(path)
      .then(async info => {
        if (info.language === 'Markdown' || info.route === 'image') {
          await zassetAllow(dirOf(info.path)).catch(err => console.warn('zasset_allow', String(err)));
        }
        if (!isCurrent()) return;
        workbench.actions.noteLoaded(path, info);
        if (info.binary) documents.binary.add(path);
        else documents.binary.delete(path);
        if (info.readonly) documents.readonly.add(path);
        else documents.readonly.delete(path);
        // 元数据就绪后 modeOf 自行推导默认模式；modeMap 未记用户选择时按新元数据重挂载
        if (workbench.state.activeTab()?.path === path) workbench.chrome.render();
        else workbench.chrome.renderStatus();
      })
      .catch(() => { if (isCurrent()) documents.mtimes.delete(path); });
  }

  // ---- 草稿标签----
  let draftSeq = 1;
  /** 会话恢复的草稿序号取历史最大续排：重启后计数不能归 1，
    *  否则 Ctrl+N 生成 draft://1 会撞号激活恢复的同号草稿（open 按 path 去重，新草稿被吞）。 */
  function bumpDraftSeqFromStore(): void {
    for (const t of workbench.state.store.tabs) {
      if (t.path.startsWith('draft://') && typeof t.draftContent === 'string') {
        documents.drafts.set(t.path, t.draftContent);
        documents.dirty.set(t.path, true);
      }
      const m = /^draft:\/\/(\d+)$/.exec(t.path);
      if (m) draftSeq = Math.max(draftSeq, Number(m[1]) + 1);
    }
  }
  function newDraft(content = ''): void {
    if (!workbench.state.localRoot && workbench.state.settings.newDocDirAsRoot && workbench.state.settings.newDocSaveDir) {
      void openPath(workbench.state.settings.newDocSaveDir, undefined, true);
    }
    const path = `draft://${draftSeq++}`;
    workbench.state.modeMap.set(path, 'edit');
    documents.drafts.set(path, content);
    workbench.state.store.open({ path, route: 'text', language: null, scroll: 0 });
    workbench.chrome.render();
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

  function captureDrafts(session: SessionState): SessionState {
    for (const tab of session.tabs) {
      if (!tab.path.startsWith('draft://')) continue;
      const rich = documents.getMarkdownContent(tab.path);
      // 草稿正文取当前权威内容：统一 PM 面经 kernel 取，活动 CM 编辑面取其编辑器状态
      //（源码与即时渲染两种形态都取实时正文，否则即时渲染里写的正文进会话的是旧值）
      const live = viewPath(workbench.state.currentViewKey) === tab.path && isSourceView(workbench.state.currentView) ? workbench.state.currentView.view : null;
      const content = rich?.kind === 'rich' ? rich.kernel.getMarkdown()
        : live ? live.state.doc.toString() : documents.drafts.get(tab.path) ?? tab.draftContent ?? '';
      documents.drafts.set(tab.path, content);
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
  } // 「上传中…」状态格计数（重入安全：finally 递减）
  // ---- image-ingest：首次触发贴图/拖图/读图时按需动态加载，不进入首屏静态包 ----
  let imageIngestPromise: Promise<ReturnType<typeof import('./image-ingest')['createImageIngest']>> | null = null;
  let dropOverlay: HTMLDivElement | null = null;
  const ensureImageIngest = () => {
    if (!imageIngestPromise) {
      imageIngestPromise = import('./image-ingest')
        .then(({ createImageIngest }) => createImageIngest({
          get state() { return workbench.state; },
          get docs() { return workbench.docs; },
          get chrome() { return workbench.chrome; },
          ensureImagehost,
          get bytesToBase64() { return vm.bytesToBase64; },
          get mimeOfPath() { return vm.mimeOfPath; },
        }))
        .catch(err => {
          imageIngestPromise = null;
          flash($t('action.unavailable'));
          throw err;
        });
    }
    return imageIngestPromise;
  };
  function mdEditableContext(t: TabState | null): boolean {
    if (workbench.state.settings.readOnlyMode || !t || t.route !== 'text' || t.language !== 'Markdown') return false;
    const m = workbench.state.modeOf(t);
    return (m === 'edit' || m === 'wysiwyg') && isSourceView(workbench.state.currentView);
  }
  function mdImageIngestContext(t: TabState | null): boolean { return mdEditableContext(t); }
  async function uploadForUrl(bytes: Uint8Array, mime: string, name: string): Promise<string | null> { return (await ensureImageIngest()).uploadForUrl(bytes, mime, name); }
  async function ingestPmImageSources(t: TabState, view: MarkdownEditorView, sources: Array<{ bytes: Uint8Array; mime: string; name: string }>, requestedPos?: number): Promise<void> { return (await ensureImageIngest()).ingestPmImageSources(t, view, sources, requestedPos); }
  function resolvePmImageDisplay(t: TabState, src: string): string | null | Promise<string | null> { return ensureImageIngest().then(ing => ing.resolvePmImageDisplay(t, src)).catch(() => null); }
  async function readPmImageSource(t: TabState, node: MarkdownNode): Promise<{ bytes: Uint8Array; mime: string; name: string }> { return (await ensureImageIngest()).readPmImageSource(t, node); }
  async function ingestImageBytes(t: TabState, load: () => Promise<Array<{ bytes: Uint8Array; mime: string; name: string }>>): Promise<void> { return (await ensureImageIngest()).ingestImageBytes(t, load); }
  async function rewriteLocalRef(t: TabState, ref: string, preferFrom?: number): Promise<void> { return (await ensureImageIngest()).rewriteLocalRef(t, ref, preferFrom); }
  function localImageRefAt(view: EditorView): { ref: string; from: number } | null {
    if (!ihEnabled()) return null;
    return vm.imagehostMod?.localImageRefAt(view) ?? null;
  }
  async function rgbaToPng(rgba: Uint8Array, width: number, height: number): Promise<Uint8Array | null> { return (await ensureImageIngest()).rgbaToPng(rgba, width, height); }
  function dropImagesIntoMd(paths: string[]): boolean {
    if (paths.length === 0) return false;
    const t = workbench.state.activeTab();
    if (!t || !paths.every(path => vm.mimeOfPath(path))) return false;
    const pmEditable = workbench.state.currentMarkdown?.path === t.path && workbench.state.currentMarkdown.kernel.editable && !!workbench.state.currentMarkdown.kernel.view;
    if (!pmEditable && !mdImageIngestContext(t)) return false;
    // 首次加载期间可能已经切换文档，禁止把拖入的图片转交给另一张标签。
    const target = workbench.state.currentMarkdown ?? workbench.state.currentView;
    void ensureImageIngest().then(ing => {
      if (workbench.state.activeTab() !== t || (workbench.state.currentMarkdown ?? workbench.state.currentView) !== target
        || !ing.dropImagesIntoMd(paths)) flash($t('action.unavailable'));
    }).catch(error => console.warn('Image drop failed', error));
    return true;
  }
  function hideDropOverlay(): void {
    dropOverlay?.remove();
    dropOverlay = null;
  }
  function showDropOverlay(): void {
    if (dropOverlay) return;
    dropOverlay = document.createElement('div');
    dropOverlay.className = 'drop-overlay';
    dropOverlay.textContent = $t('msg.dropOverlay');
    document.body.appendChild(dropOverlay);
  }
  const ihEnabled = (): boolean => {
    if (vm.imagehostMod) return vm.imagehostMod.imageHostEnabled(workbench.state.settings as Record<string, unknown>);
    // 模块未加载 = 零启用语义（零加载）；设置已启用则补载，下次调用起恢复精确判定
    if (workbench.state.settings.imageHostEnabled === true) {
      void ensureImagehost().catch(error => console.warn('Image host load failed', error));
    }
    return false;
  };

  /** 关闭守卫：脏标签弹三键，确认回调**按 path 重解索引**
    *  （对话框打开期间标签数组可能变动，捕获期数值索引会关错标签）。
   *  after：确认关闭成功后的续关链（「关闭全部」依赖它继续收下一个脏标签）。 */
  function closeTabGuarded(i: number, after?: () => void): Promise<boolean> { return fileOps.closeTabGuarded(i, after); }

  // ---- 另存为（返回落盘目标路径，null = 取消/失败；脏关闭守卫依赖其真假语义） ----
  async function saveTextAs(content: string, defaultName: string, encoding = 'UTF-8', sourcePath = workbench.state.activeTab()?.path,
    /** UTF-8 副本语义——目标不得指向原文件（同目标拒绝并提示，原字节不动）。 */
    forbidSource = false, sourceBom?: string): Promise<string | null> {
    return fileOps.saveTextAs(content, defaultName, encoding, sourcePath, forbidSource, sourceBom);
  }

  function confirmTableInput(path: string): boolean {
    const table = documents.csv.get(path);
    if (!table?.pendingInput) return true;
    const view = workbench.state.currentView;
    if (isTableView(view) && view.session === table && view.commitPendingEdit()) return true;
    flash($t('csv.pendingInput'));
    return false;
  }

  async function captureTable(path: string, purpose: TablePurpose) {
    const view = workbench.state.currentView;
    const table = documents.csv.get(path);
    if (!table) return null;
    if (purpose !== 'snapshot' && isTableView(view) && view.session === table && !view.commitPendingEdit()) {
      throw new Error('CSV_PENDING_INPUT');
    }
    return captureTableRevision(documents, path, purpose);
  }

  async function snapshotTable(path: string): Promise<boolean> {
    const table = documents.csv.get(path);
    if (!table?.dirty) return false;
    const ticket = documents.capture(path);
    try {
      const value = await captureTable(path, 'snapshot');
      if (!value || !documents.canAcknowledge(ticket) || !documents.unchanged(ticket)
        || documents.csv.get(path) !== table || table.patchRevision !== value.patchRevision) return false;
      return writeSnapshot(path, value.content, false, tableRecoveryMeta(value));
    } catch (error) {
      if (documents.bound(ticket)) flash($tf('snapshot.failed', errorText(error)));
      return false;
    }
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

  async function saveCsvView(view: import('../csv-view/table').CsvView, path: string): Promise<boolean> { return fileOps.saveCsvView(view, path); }
  async function exportMarkdown(kind: 'docx' | 'pdf' | 'html'): Promise<boolean> { return fileOps.exportMarkdown(kind); }
  async function exportMarkdownReview(initialFormat: 'docx' | 'pdf' | 'html' = 'html'): Promise<boolean> { return fileOps.exportMarkdownReview(initialFormat); }

  async function saveDirtyIfAny(explicit: boolean): Promise<boolean> {
    // 切签时 activeTab 已经是下一份文档。整份历史恢复核对中，禁止离开的源码面先直写未保存内容。
    const view = workbench.state.currentView;
    if (!explicit && workbench.state.settings.autoSaveTarget === 'file' && isSourceView(view)
      && view.filePath && workbench.actions.isHistoryPending(view.filePath)) return false;
    return fileOps.saveDirtyIfAny(explicit);
  }

  /** 非激活/独立预览中的 Markdown 仍可从驻留缓冲保存；失败保持脏标。 */
  async function saveBufferedTab(path: string): Promise<boolean> { return fileOps.saveBufferedTab(path); }

  /** 返回当前会话的共享已读基线；noteLoaded 在保存或读取成功后原地更新。 */
  function diskBaseline(path: string): DiskBaseline | null {
    return documents.loadedDiskBaselineOf(path);
  }

  function reviewWrite(error: unknown, ticket: DocumentTicket): boolean {
    const receipt = writeErrorReceipt(error, ticket.path);
    if (!receipt) return false;
    if (documents.bound(ticket)) documents.review.set(ticket.path, true);
    if (receipt.message) flash(receipt.message);
    return true;
  }

  /** 先报告本次提交结果，再按发起时身份更新基线。新修订不能随之前的回执丢掉恢复快照。 */
  function noteSaved(path: string, stat?: SaveStat, clean = true, session = documents.get(path), ticket?: DocumentTicket): boolean {
    const current = !!session && documents.isCurrent(session) && session.path === path
      && (!ticket || documents.canAcknowledge(ticket));
    const receipt = writeReceipt(stat, current, path);
    if (receipt.message) flash(receipt.message);
    if (!receipt.applyToSession || !stat || !isRealFilePath(path)) {
      if (current && receipt.state === 'review') documents.review.set(path, true);
      return false;
    }
    const accepted = documents.acknowledgeSave(ticket ?? documents.capture(path), stat, clean,
      () => workbench.chrome.setTabDirty(path, false));
    if (accepted === 'stale') return false;
    textOpenMemoInvalidate(path);
    workbench.actions.noteLoaded(path, stat);
    documents.deleted.delete(path);
    workbench.actions.removeConflictBar(path);
    workbench.chrome.renderStatus();
    workbench.chrome.renderTabs();
    if (accepted === 'clean') {
      if (session?.surface === 'edit') documents.csv.delete(path);
      documents.recovery.delete(path);
      void recoveryDiscard([path]).catch(() => void 0);
    }
    return accepted === 'clean';
  }

  /** 保存指定脏标签（关闭守卫用）；草稿走另存为。返回是否可以安全关闭。 */
  async function saveDirtyTab(path: string): Promise<boolean> { return fileOps.saveDirtyTab(path); }

  async function currentEncoding(path: string): Promise<string> {
    if (path.startsWith('draft://')) return 'UTF-8';
    const session = documents.ensure(path);
    const cached = documents.encoding.get(path);
    if (cached) return cached;
    try {
      const enc = (await textOpen(path)).encoding.name;
      if (documents.isCurrent(session)) documents.encoding.set(session.path, enc);
      return enc;
    } catch {
      const fallback = documents.encoding.get(path);
      if (fallback) return fallback;
      throw new Error($t('save.unknownEncoding'));
    }
  }

  /** 文件树可改目录（prefix=true，迁移其下已打开文件）。标签只改这一个文件。 */
  function promptRename(path: string, prefix: boolean): void { fileOps.promptRename(path, prefix); }

  /** 磁盘改名已经成功后才迁移。单文件不碰子路径；扩展名变化且未锁路由时才重挂。 */
  function finishRename(path: string, target: string, prefix: boolean, movedLiveView = false): void { fileOps.finishRename(path, target, prefix, movedLiveView); }

  /** 与打开文件同一套扩展名规则，只看文件名，不读内容。 */
  function routeForRenamedPath(next: string): { route: TabState['route']; language: string | null } {
    const name = next.split(/[\\/]/).pop()?.toLowerCase() ?? '';
    const ext = name.includes('.') ? name.slice(name.lastIndexOf('.') + 1) : '';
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

  // ---- 自动保存与恢复快照调度（ADR 012 v2，逻辑在 shell/autosave.ts） ----
  // sidecar（出厂）：自动保存写恢复快照旁路，原文件仅在 Ctrl+S / 三键确认 / 关闭确认时写；
  // file：直写原文件（显式选项）。R5 确认挂起期间暂停（防架空「放弃修改」）。
  //  灾备可观测：超限跳过 / 总量淘汰的提示判决在 recovery-hints.ts（超限只提示一次，
  // 写入成功复位；心跳式快照不得反复刷屏）
  let snapHints = INITIAL_SNAP_HINTS;
  /** 写恢复快照，返回是否**真实落盘**：调用失败或超限跳过都是 false——
   *  以快照为「可恢复」前提的调用方（冲突条重新加载）必须据此中止，不能把跳过当成已保住。 */
  const writeSnapshot = (path: string, content: string, draft: boolean, meta?: import('../common/ipc').RecoveryMeta): Promise<boolean> => {
    if (!draft && !meta) {
      // 切换/关闭后重挂时经 recoveryPending 还原内容（sidecar 的内存侧）
      documents.recovery.set(path, { content, diskChanged: false });
    }
    const baseline = meta && documents.csv.get(path)?.loadedDiskBaseline;
    const metadata = meta && baseline?.version ? { ...meta, baseVersion: baseline.version } : meta;
    return recoverySnapshot(
      path,
      content,
      draft ? 0 : (baseline?.modifiedMs ?? documents.mtimes.get(path) ?? 0),
      draft ? 0 : (baseline?.len ?? documents.sizes.get(path) ?? 0),
      draft,
      ...(metadata ? [metadata] as const : [] as const)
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
  return {
    currentEncoding,
    openPath,
    diskBaseline,
    draftSaveName,
    finishRename,
    noteSaved,
    reviewWrite,
    openFileIntoTab,
    routeForRenamedPath,
    saveBufferedTab,
    saveCsvView,
    exportMarkdown,
    exportMarkdownReview,
    saveDirtyIfAny,
    saveDirtyTab,
    saveDraftAs,
    saveRichMarkdown,
    saveTextAs,
    syncTreeToFile,
    store: documents,
    markdownProfiles,
    markdownSaves,
    markdownKernels,
    writeSnapshot,
    captureTable,
    snapshotTable,
    confirmTableInput,
    ihEnabled,
    ensureFileMeta,
    ingestPmImageSources,
    openExternalUrl,
    readPmImageSource,
    resolvePmImageDisplay,
    uploadForUrl,
    closeTabGuarded,
    promptRename,
    localImageRefAt,
    rewriteLocalRef,
    ingestImageBytes,
    mdImageIngestContext,
    newDraft,
    rgbaToPng,
    fileOps,
    captureDrafts,
    mdEditableContext,
    hideDropOverlay,
    dropImagesIntoMd,
    showDropOverlay,
    bumpDraftSeqFromStore,
    get noteLoaded() { return workbench.actions.noteLoaded; },
  };

}
