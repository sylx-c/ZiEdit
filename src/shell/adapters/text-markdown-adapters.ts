import { hasOwnKey } from '../../common/has-own-key';
import { isSourceView } from '../view-capabilities';
import { beginQueuedSave } from '../document-revision';
import { WYSIWYG_LIMIT } from '../../common/mode';
import { textOpen, textReadAll } from '../../common/ipc';
import type { EditView as EditViewT, EditStatus } from '../../text-view/edit';
import { dlgAlert, dlgConfirm, dlgPrompt, flash } from '../chrome';
import { errorText, t as $t, tf as $tf } from '../../common/i18n';
import { joinRelPath } from '../../markdown-view/local-image';
import { dirOf } from '../../common/paths';
import { textContext } from '../view-capabilities';
import type { TextViewStatus } from '../../text-view/view';
import type { ViewUpdate } from '@codemirror/view';
import { isOwnedImageHostUrl } from '../../markdown-view/s3-url';
import type { ColumnNumberingSource, MountRequest } from '../view-router';
import { createRemoteImagePrompter } from './remote-image-prompt';

/** 渲染面挂载时「解析完、挂载前」让出主线程的文档长度下限（字符）：够大时解析与挂载各是一次秒级长任务，值得分开 */
const PARSE_MOUNT_YIELD_CHARS = 256 * 1024;

/** 远程图片提示：按 path 在本进程内去重，多篇文档的确认串行排队（同一时刻只有一个确认框） */
const remoteImagePrompter = createRemoteImagePrompter();

export async function mountSource(req: MountRequest): Promise<void> {
  const { tab, mode, seq, stale, stage, documentSession, reloaded } = req;
  const { ctx, mountEpoch, takeAnchor, pendingMount, runLineJump, viewKey, sourceActivity, sourceProviders } = req.runtime;
  const { viewHosts } = req.parking;
  // 从渲染面切来：先排在途保存前面的保存完成，再取内核里的最新文本。常规顺序下渲染面此刻已经卸载；
  // 延后交换（stage）下它仍在场上，下面另有复核。
  const rich = ctx.docs.store.getMarkdownContent(tab.path);
  const table = ctx.docs.store.csv.get(tab.path);
  let fromTable: string | undefined;
  if (table?.dirty && documentSession.surface === 'csv' && !reloaded) {
    try {
      const current = await ctx.docs.captureTable(tab.path, 'copy');
      if (stale()) return;
      if (!current) throw new Error('CSV_EDIT_DISABLED');
      fromTable = current.content;
    } catch (error) {
      if (!stale()) {
        flash($tf('err.openFail', errorText(error)));
        ctx.state.setMode(tab, 'csv');
      }
      return;
    }
  }
  let fromMarkdown: { text: string; revision: number; reviewWarned?: boolean } | undefined;
  if (rich?.kind === 'rich') {
    try {
      await ctx.docs.markdownSaves.drain(rich.kernel);
      if (stale()) return;
      const verified = typeof rich.kernel.serializeVerified === 'function'
        ? rich.kernel.serializeVerified()
        : {
          snapshot: { text: rich.kernel.getMarkdown(), revision: rich.kernel.revision },
          review: { status: 'ok' as const, revision: rich.kernel.revision, diffs: [] },
        };
      let reviewWarned = false;
      if (verified.review.status !== 'ok') {
        const first = verified.review.diffs[0];
        const detail = first
          ? `${verified.review.reason ?? first.code}: ${first.message}`
          : (verified.review.reason ?? 'UNKNOWN');
        const proceed = await dlgConfirm($tf('err.mdWriteBlocked', detail));
        if (stale()) return;
        if (!proceed) {
          ctx.state.setMode(tab, rich.kernel.mode);
          return;
        }
        reviewWarned = true;
      }
      fromMarkdown = {
        text: verified.snapshot.text,
        revision: verified.snapshot.revision,
        reviewWarned,
      };
    } catch (error) {
      if (!stale()) flash($tf('err.openFail', errorText(error)));
      if (!stale()) ctx.state.setMode(tab, rich.kernel.mode);
      return;
    }
  }
  // 文件已不在（会话恢复指向被删文件 / 外部删除后切标签）时 currentEncoding 抛「无法确定原编码」：
  // 降级 UTF-8 继续（与另存为的 UTF-8 兜底口径一致），读取错误交由既有错误路径提示。
  // 编码（textOpen 已按路径备忘）与编辑模块加载互不依赖，并行进行；模块加载失败走既有的打开失败提示。
  const encPromise = ctx.docs.currentEncoding(tab.path).catch(() => 'UTF-8');
  let EditView: typeof import('../../text-view/edit').EditView;
  try {
    ({ EditView } = await ctx.loadEdit());
  } catch (err) {
    flash($tf('err.openFail', errorText(err)));
    return;
  }
  const enc = await encPromise;
  if (stale()) return; // 探测 / 加载期间已有新挂载意图：不向共享宿主构造视图
  const recovered = ctx.docs.store.recovery.get(tab.path);
  ctx.docs.store.recovery.delete(tab.path);
  // 延后交换的复核：等待期间（在途保存、首次加载编辑模块都是真实的异步等待）渲染面若又被编辑，
  // 上面取的文本已不是最新的——放弃这次挂载，按最新状态重来（旧视图仍在场，不受影响）
  if (stage && fromMarkdown && rich?.kind === 'rich' && rich.kernel.revision !== fromMarkdown.revision) {
    pendingMount.set(tab.path, { tab, mode });
    return;
  }
  // 独立宿主：切标签时整块隐藏暂存（见 parkCurrentView）
  const editHost = viewHosts.create(ctx.chrome.viewarea);
  stage?.keep(editHost);
  // 内核交接：渲染面卸载后内核并不销毁。源码面接手文档期间，只要源码里没有改动，切回渲染面时
  // 原样复用这个内核（不重新解析，撤销历史也在，见 markdown-kernel-cache.ts）。重载与崩溃恢复以
  // 磁盘 / 快照为权威，内核连同它的寄存条目一起作废。
  const keepWarm = !!fromMarkdown && !fromMarkdown.reviewWarned && rich?.kind === 'rich' && !recovered && !reloaded;
  const handoff = (): void => {
    if (keepWarm && rich?.kind === 'rich' && fromMarkdown) {
      const detached = ctx.docs.store.detachMarkdownContent(tab.path);
      if (detached === rich) ctx.docs.markdownKernels.put(tab.path, fromMarkdown.text, rich.kernel, tab);
      else ctx.docs.store.clearMarkdownContent(tab.path); // 会话里已不是这个内核：按丢弃处理
    } else {
      ctx.docs.store.clearMarkdownContent(tab.path);
      ctx.docs.markdownKernels.discard(tab.path);
    }
  };
  // 首帧落位：切换前的阅读位置（源码行）在编辑器构造的同一次任务里滚到位，优先于缓冲携带的滚动位置
  const anchor = takeAnchor(tab.path);
  const profile = rich?.kind === 'rich' ? ctx.docs.markdownProfiles.get(rich.kernel) : undefined;
  let self: EditViewT | null = null;
  // 列编号弹窗需要的读数经 self 转给构造出来的编辑面（构造完成前弹窗不会被打开）
  const columnSource: ColumnNumberingSource = {
    columnRectSize: () => self?.columnRectSize() ?? null,
    columnNumberingPreview: (options, count) => self?.columnNumberingPreview(options, count) ?? [],
  };
  const ev = new EditView(editHost, {
    path: tab.path.startsWith('draft://') ? null : tab.path,
    expectedDisk: ctx.docs.diskBaseline(tab.path),
    onLoadedVersion: baseline => {
      if (!stale() && ctx.docs.store.isCurrent(documentSession) && documentSession.path === tab.path)
        ctx.docs.noteLoaded(tab.path, baseline);
    },
    prepareSave: path => {
      const store = ctx.docs.store;
      const ticket = store.capture(path);
      let writing = ticket;
      return {
        begin() {
          const start = beginQueuedSave(store, ticket);
          if (!start || ticket.session !== documentSession || ctx.state.settings.readOnlyMode || ctx.state.tabLock.has(path)) return false;
          writing = start;
          return true;
        },
        finish: (stat, clean) => ctx.docs.noteSaved(path, stat, clean, documentSession, writing),
        baseline: () => ctx.docs.diskBaseline(path),
        review: error => ctx.docs.reviewWrite(error, writing),
      };
    },
    language: tab.language,
    encoding: enc,
    initialDoc: fromTable ?? fromMarkdown?.text ?? (tab.path.startsWith('draft://')
      ? ctx.docs.store.drafts.get(tab.path) ?? tab.draftContent ?? ''
      : recovered?.content ?? reloaded?.text),
    // 脏标在构造这一刻读内核（等待期间可能有保存刚刚完成）；若经复核告警后切源码修正则保持脏标
    startDirty: (fromMarkdown?.reviewWarned ? true : undefined)
      ?? (fromMarkdown && rich?.kind === 'rich' ? rich.kernel.dirty : undefined)
      ?? (fromTable !== undefined || !!recovered || (tab.path.startsWith('draft://') && typeof tab.draftContent === 'string')),
    buffer: fromTable === undefined ? ctx.docs.store.buffers.get(tab.path) : undefined,
    initialLine: anchor === undefined ? undefined : Math.max(1, Math.round(anchor)),
    // 行尾基线随内核带过来：编辑器不必为取它再读一次盘，构造期间没有任何异步等待
    fileMeta: fromMarkdown && profile ? { newline: profile.newline ?? null, mixed: profile.mixed === true } : undefined,
    onDocChange: (_update: ViewUpdate) => {
      if (!ctx.docs.store.isCurrent(documentSession)) return;
      ctx.docs.store.csv.delete(documentSession.path);
      ctx.docs.store.changed(documentSession);
    },
    readOnly: ctx.state.settings.readOnlyMode === true || ctx.state.tabLock.has(tab.path) || tab.oversizedDraft === true,
    wrap: ctx.state.wrapMap.get(tab.path) === true,
    columnMode: ctx.state.settings.columnMode === true,
    // 三个入口（工具栏、状态栏 COL 灯、Alt+C）都经编辑面的 toggleColumnMode：在这里统一写盘，重启后沿用
    onColumnModeChange: on => { ctx.state.settings.columnMode = on; ctx.state.saveSettings(); },
    // Markdown 源码面 Ctrl+/ 与菜单 / 帮助同一动作：源码 ⇄ 即时渲染（其它语言仍由编辑器切注释）
    onToggleInstant: () => { ctx.runAction?.('view.toggleInstant'); },
    showLineNumbers: ctx.state.settings.showLineNumbers !== false,
    onRailSync: () => ctx.chrome.syncRail(), // 滚动与语法解析器就位 → 请求右轨同步
    selectionHl: ctx.state.settings.selectionHl !== false,
    invisibleOn: ctx.state.settings.showInvisible === true,
    onStatus: (s: EditStatus) => {
      if (!ctx.docs.store.isCurrent(documentSession)) return;
      if (self && ctx.state.currentView !== self) { // 暂存中的视图：只记标签脏标，不写当前视图的全局状态
        ctx.chrome.setTabDirty(tab.path, s.dirty);
        return;
      }
      ctx.state.editStatus = s;
      if (tab.path.startsWith('draft://')) {
        // 草稿懒序列化：不在这里全文比对，只调度防抖的会话保存；落盘时 captureDrafts 才取当前全文
        ctx.state.scheduleSave(ctx.state.store.session());
      }
      ctx.chrome.setTabDirty(tab.path, s.dirty);
      ctx.chrome.scheduleStatusRender();
      // 撤销 / 重做深度、选区有无都随这次上报变化：工具栏要跟着读一次新状态
      ctx.chrome.scheduleViewCommandsRefresh?.();
      ctx.chrome.updateOutlineCur(s.line);
    },
    onFlash: (msg: string) => flash(msg),
    onSaveAsNeeded: (content: string) => {
      // 草稿走 saveDraftAs：成功后标签关联新文件；真文件另存为仅落盘副本（标签保持原文件）
      if (tab.path.startsWith('draft://')) void ctx.docs.saveDraftAs(content, tab.path);
      else void ctx.docs.saveTextAs(content, tab.path.split(/[\\/]/).pop() ?? 'untitled.txt', 'UTF-8', tab.path);
    },
    onAlert: dlgAlert,
    onConfirm: dlgConfirm,
    onPrompt: dlgPrompt,
    onContextMenu: (x: number, y: number) => ctx.chrome.editViewMenu(tab, x, y),
    onColumnNumbering: () => ctx.columnNumberingDialog(columnSource),
    fontSize: ctx.state.settings.fontSize ?? 12,
    onFontSize: (n: number) => ctx.applyFontSize(n),
    onSaved: (p: string, stat?: { len: number; modifiedMs: number }, clean?: boolean) => ctx.docs.noteSaved(p, stat, clean, documentSession),
    // 挂载完成回调：编辑器内核就绪后对账右轨——源码编辑面只提供数据，缩略图组件由壳层的右轨宿主创建。
    onReady: () => {
      // 编辑面列标尺：视图就绪后重建（构造期 view 尚未创建，早调会拿不到滚动容器）。
      ctx.chrome.updateMarkers();
      ctx.chrome.reconcileRail();
      // 带行号打开的定位要等内核：被更新的挂载取代的迟到回调不碰。
      if (seq === mountEpoch.value) runLineJump(tab.path, seq);
    },
  });
  // 提交点：编辑器已建成并落在目标行，这一刻才让旧视图离场——两步在同一次任务里，中间没有被绘制的间隙
  if (stage) stage.leave(handoff); else handoff();
  ev.setLanguage(tab.language);
  {
    const ov = ctx.state.hlOverride.get(tab.path);
    if (ov === '') ev.setLanguage(null);
    else if (ov && ov !== 'auto') ev.setLanguage(ov);
  }
  const sourceEntry = ctx.state.activity.open({
    kind: 'edit', tabKey: viewKey(tab, mode), instance: ev, epoch: seq, providers: sourceProviders(tab, ev),
    hooks: { release: () => { ev.destroy(); editHost.remove(); } },
  });
  if (!ctx.state.activity.activate(sourceEntry)) { editHost.remove(); return; } // 迟到：实例已自行销毁
  self = ev;
  viewHosts.register(ev, editHost);
  sourceActivity.set(ev, sourceEntry);
  ctx.state.currentView = ev;
  ctx.chrome.renderStatus();
  if (recovered) {
    // 崩溃恢复：恢复的缓冲即脏；基线不匹配提示磁盘已变化
    ctx.chrome.setTabDirty(tab.path, true);
    if (recovered.diskChanged) flash($t('rec.diskChanged'));
  }
}

export async function mountMarkdown(req: MountRequest): Promise<void> {
  const { tab, mode, seq, stale, stage, documentSession } = req;
  const { ctx, reloadText, takeAnchor, pendingMount, viewKey, openRenderActivity } = req.runtime;
  const renderMode = mode === 'md' ? 'md' : 'wysiwyg';
  const path = tab.path;
  const isDraft = path.startsWith('draft://');
  let host: HTMLDivElement | undefined;
  try {
    const existing = ctx.docs.store.getMarkdownContent(path);
    const buffer = ctx.docs.store.buffers.get(path);
    const fromReload = reloadText.get(documentSession);
    // 体量复核：内存里已有源码缓冲、磁盘大小已知不超渲染上限时不必再读盘；
    // 其余情况（首次打开、重载、恢复、磁盘大小未知）照旧向磁盘核实
    const knownSize = ctx.docs.store.sizes.get(path);
    const buffered = !isDraft && !fromReload && !!buffer && knownSize !== undefined
      && knownSize <= WYSIWYG_LIMIT && buffer.state.doc.length <= WYSIWYG_LIMIT;
    // 并发拉起 PM 渲染面模块与磁盘元信息探测，消除串行加载瀑布
    const pmViewPromise = import('../../markdown-view/pm/view');
    // 元信息读取失败、标签过期或超限时可能提前返回。先观察模块错误，仍由下方 Promise.all 向当前挂载传播失败。
    void pmViewPromise.catch(error => console.warn('Markdown view load failed', error));
    const preview = ctx.docs.store.takeCliPreview(documentSession);
    const meta = isDraft || buffered ? undefined : preview?.meta ?? await textOpen(path);
    if (stale()) return;
    if (meta && meta.len > WYSIWYG_LIMIT) {
      ctx.docs.store.sizes.set(path, meta.len);
      ctx.state.setMode(tab, meta.len <= ctx.EDIT_LIMIT ? 'edit' : 'view');
      flash($t('msg.mdIrTooLarge'));
      return;
    }
    // 会话刚被重载：磁盘文本是唯一权威，恢复挂起不得抢先作源文本（否则旧内容随重载复活、内核带脏）
    const recovered = fromReload ? undefined : ctx.docs.store.recovery.get(path);
    const explicitEncoding = ctx.docs.store.encoding.get(path);
    if (meta?.encoding?.name && !explicitEncoding && ctx.docs.store.isCurrent(documentSession)) {
      ctx.docs.store.encoding.set(path, meta.encoding.name);
    }
    const encodingPromise: Promise<string> = fromReload?.encoding
      ? Promise.resolve(fromReload.encoding)
      : isDraft
        ? Promise.resolve('UTF-8')
        : explicitEncoding
          ? Promise.resolve(explicitEncoding)
          : meta?.encoding?.name
            ? Promise.resolve(meta.encoding.name)
            : ctx.docs.currentEncoding(path);
    const needsDiskRead = !buffer && !recovered && !fromReload && !isDraft;
    let version: import('../../common/ipc').FileVersion | undefined;
    const sourceTextPromise: Promise<string> = needsDiskRead
      ? encodingPromise.then(async enc => {
          if (preview && enc === preview.meta.encoding.name) {
            version = preview.version;
            return preview.text;
          }
          const read = textReadAll(path, enc);
          const text = await read;
          version = read.version;
          return text;
        })
      : Promise.resolve(buffer?.state.sliceDoc() ?? recovered?.content ?? fromReload?.text ?? (ctx.docs.store.drafts.get(path) ?? tab.draftContent ?? ''));
    const [pmMod, encoding, sourceText] = await Promise.all([pmViewPromise, encodingPromise, sourceTextPromise]);
    const { createMarkdownKernel, MarkdownSurface } = pmMod;
    // 旧源码面一直可输入。每次让出主线程后都要复核，只有当前挂载才能排队重取最新缓冲。
    const obsolete = (): boolean => {
      if (stale() || documentSession.path !== path) return true;
      if (!stage || !buffer || (isSourceView(ctx.state.currentView) && ctx.state.currentView.view?.state.doc === buffer.state.doc)) return false;
      pendingMount.set(path, { tab, mode });
      return true;
    };
    if (obsolete()) return;
    if (version) ctx.docs.noteLoaded(path, { len: version.len, modifiedMs: version.modifiedMs, version });
    // 仅当文本包含表情短码时按需加载离线表情映射表，常规轻量文档零加载
    if (hasOwnKey(pmMod, 'hasEmojiShortcode') && pmMod.hasEmojiShortcode(sourceText)) {
      await pmMod.ensureEmojiTable(sourceText).catch(() => undefined);
      if (obsolete()) return;
    }
    // 温内核：切到源码面时寄存、源码里没有改动过的同一个内核——原样复用，不重新解析。
    // 取不出（文本或归属变了、没有寄存）就重新解析；对不上的寄存条目在取的时候即作废。
    const warm = existing?.kind !== 'rich' && buffer ? ctx.docs.markdownKernels.take(path, sourceText, tab) : null;
    // 寄存期间源码面保存过（缓冲已不脏）：落盘的就是内核手里这一份文档，温内核的脏标在接手时一并清除
    const warmSaved = !!warm && warm.dirty && !recovered && buffer?.dirty !== true && ctx.docs.store.dirty.get(path) !== true;
    const kernel = existing?.kind === 'rich' ? existing.kernel : warm ?? createMarkdownKernel({
      source: sourceText,
      mode: renderMode,
      inheritedDirty: buffer?.dirty || !!recovered || ctx.docs.store.dirty.get(path) === true,
      readOnly: ctx.state.settings.readOnlyMode === true || ctx.state.tabLock.has(path) || tab.oversizedDraft === true,
      input: {
        // Ctrl+/ 在即时渲染内先被内核键位接到：交给壳层的同一动作（与工具栏、菜单同一判决）
        onToggleSource: () => { ctx.runAction?.('view.toggleInstant'); },
        // Ctrl+K：链接对话框（文字 + 地址），写回经渲染面
        onEditLink: () => { void ctx.state.currentMarkdown?.editLink(); },
        clipboard: {
          onPasteImages: (files, editor) => {
            void Promise.all(files.map(async file => ({
              bytes: new Uint8Array(await file.arrayBuffer()), mime: file.type, name: file.name,
            }))).then(sources => ctx.docs.ingestPmImageSources(tab, editor, sources)).catch(() => flash($t('ih.readFail')));
            return true;
          },
          // 关闭「允许加载远程图片」时，粘贴的富文本里的远程图片整体剥离（净化本身不产生任何网络请求）；
          // 仅本次临时显示许可不放宽粘贴净化。
          allowRemoteImages: () => ctx.state.settings.mdAllowRemoteImages === true,
        },
        images: {
          allowRemoteImages: () => ctx.state.settings.mdAllowRemoteImages === true
            || remoteImagePrompter.isSessionAllowed(documentSession.sessionId),
          // 自有图床图片不受「允许加载远程图片」开关拦截（经受限图床通道 + 本地缓存回显）
          isOwnedImageHostUrl: source => isOwnedImageHostUrl(source, ctx.state.settings),
          resolveImage: source => ctx.docs.resolvePmImageDisplay(tab, source),
          onDropImages: (files, editor, pos) => {
            void Promise.all(files.map(async file => ({
              bytes: new Uint8Array(await file.arrayBuffer()), mime: file.type, name: file.name,
            }))).then(sources => ctx.docs.ingestPmImageSources(tab, editor, sources, pos)).catch(() => flash($t('ih.readFail')));
            return true;
          },
          readImage: node => ctx.docs.readPmImageSource(tab, node),
          uploadImage: async source => ctx.docs.uploadForUrl(source.bytes, source.mime, source.name),
        },
      },
      onDocumentChange: () => {
        if (!ctx.docs.store.isCurrent(documentSession)) return;
        ctx.docs.store.changed(documentSession);
        if (documentSession.path.startsWith('draft://')) ctx.state.scheduleSave(ctx.state.store.session());
        ctx.chrome.schedulePmOutline(documentSession.path); // 标题增删改 → 侧栏大纲节流重绘
      },
      onUpdate: editor => {
        if (!ctx.docs.store.isCurrent(documentSession)) return;
        ctx.chrome.setTabDirty(documentSession.path, editor.dirty);
        // 只有当前显示的渲染面的事务提交才请求右轨同步（条纹与拇指长度随内容变化）；切走的渲染面的内核不触发。
        const current = ctx.state.currentMarkdown?.kernel === editor;
        if (current) { ctx.chrome.scheduleStatusRender(); ctx.chrome.scheduleViewCommandsRefresh?.(); }
        if (current) ctx.chrome.syncRail();
      },
    });
    // 作废守卫：有更新的挂载意图，或本会话在 await 期间已被改名迁走（documents.rename 原地改
    // session.path）——都不再把新内核落到旧路径上；复用中的既有内核不归本次挂载销毁。
    if (obsolete()) {
      if (existing?.kind !== 'rich') kernel.destroy();
      return;
    }
    kernel.setMode(renderMode);
    kernel.setReadOnly(ctx.state.settings.readOnlyMode === true || ctx.state.tabLock.has(path) || tab.oversizedDraft === true);
    // 仅在大文档需要窗口化时按需预加载 BlockWindow 控制器，常规文档零加载
    if (kernel.windowNodeViews && hasOwnKey(pmMod, 'preloadBlockWindow')) {
      await pmMod.preloadBlockWindow().catch(() => undefined);
      if (obsolete()) {
        if (existing?.kind !== 'rich') kernel.destroy();
        return;
      }
    }
    // 本次挂载现解析的大文档：解析（整篇过一遍 Markdown 解析器，4 MiB 约一秒）与挂载（建视图、首次样式与排版，又是近一秒）
    // 之间让出主线程——连着做完是两秒多的整帧冻结；让出的这一拍里浏览器先处理排队的输入与绘制，旧视图仍在原位（提交点在后面）。
    // 复用的内核（温内核或别处挂着的）已经解析过，不多等这一拍
    if (existing?.kind !== 'rich' && !warm && sourceText.length >= PARSE_MOUNT_YIELD_CHARS) {
      await new Promise<void>(resolve => setTimeout(resolve, 0));
      if (obsolete()) { kernel.destroy(); return; }
    }
    host = document.createElement('div');
    host.className = 'view-host';
    ctx.chrome.viewarea.append(host);
    stage?.keep(host);
    const surface = new MarkdownSurface(host, path, kernel, () => ctx.chrome.replaceViaSource(tab, ctx.state.currentMarkdown?.needle ?? ''));
    // 滚动 → 状态栏与大纲当前项（面内 rAF 节流；此处只做薄转发）
    surface.onScroll = () => {
      ctx.chrome.scheduleStatusRender();
      ctx.chrome.syncPmOutlineCurrent();
      ctx.chrome.syncRail(); // 右轨：拇指与视口框随滚动同步（宿主按帧合并）
    };
    // 链接路由（判决在 pm/links.ts）：外链交系统浏览器（应用进程零网络）、
    // 相对 .md 以当前文档目录为基点新标签打开（草稿无磁盘目录 → 按不支持处理）、其余目标提示不导航
    surface.onOpenExternal = url => ctx.docs.openExternalUrl(url);
    // 顶层块上万的文档字数在空闲时分片算：扫完那一刻重画状态栏的字数格
    surface.onWordStatsReady = () => ctx.chrome.scheduleStatusRender();
    surface.onOpenMarkdown = href => {
      const dir = isDraft ? null : dirOf(path);
      if (dir) void ctx.docs.openPath(joinRelPath(dir, href));
      else flash($t('md.linkUnsupported'));
    };
    surface.onUnsupportedLink = () => flash($t('md.linkUnsupported'));
    // 链接 / 表格对话框与右键菜单由壳层提供（渲染面不自己画对话框；菜单按落点上下文组装，动作回到表面）
    surface.onEditLink = initial => ctx.editMarkdownLink(initial);
    surface.onInsertTable = () => ctx.insertMarkdownTable();
    surface.onLinkNotice = message => flash(message);
    surface.onContextMenu = (event, hit) => ctx.markdownSurfaceMenu(surface, hit, event.clientX, event.clientY);
    // 沉浸写作的偏好随设置持久化：面挂上后立即按当前偏好生效
    surface.setFocusMode?.(ctx.state.settings.mdFocusMode === true);
    surface.setTypewriterMode?.(ctx.state.settings.mdTypewriterMode === true);
    // 首帧落位：切换前的阅读位置在面挂上的同一次任务里滚到位（窗口化的大文档先呈现目标块），
    // 不等定时器，也不会先显示文首再跳过去。小数部分是块内偏移，原样交给面。
    const anchor = takeAnchor(path);
    if (anchor !== undefined) surface.scrollToSourceLine(Math.max(1, anchor));
    // 提交点：新面已建成并落位，这一刻才让旧视图（源码编辑面）离场——中间没有被绘制的间隙
    stage?.leave();
    ctx.docs.store.setMarkdownContent(path, { kind: 'rich', kernel });
    ctx.docs.markdownProfiles.set(kernel, { encoding, newline: buffer?.markdownNewline ?? meta?.newline, mixed: buffer?.markdownMixed ?? meta?.mixed });
    if (fromReload) reloadText.delete(documentSession);
    ctx.docs.store.recovery.delete(path);
    ctx.state.currentMarkdown = surface;
    // 渲染面也有一份活动描述——工具栏中段与改写类动作的禁用原因都读它（严格只读的预览说明「只读」）。
    // 面的销毁仍由 destroyView 负责（两形态不暂存），这里只登记能力，不重复释放。
    const renderEntry = openRenderActivity(surface, viewKey(tab, mode), seq);
    if (!ctx.state.activity.activate(renderEntry)) return; // 迟到：面已随上一轮销毁，不再接管
    // 本进程内首次以渲染面打开、且含自有图床之外的远程图片：提示一次，不阻塞文档显示。确认 = 显式开启并
    // 持久化全局设置（现有图片经 applySavedTheme 的 view.updateState 立即重估）；取消 = 继续阻止，不落盘。
    void remoteImagePrompter.offer(path, kernel.state.doc, {
      sessionId: documentSession.sessionId,
      isCurrent: () => ctx.docs.store.isCurrent(documentSession),
      isAllowed: () => ctx.state.settings.mdAllowRemoteImages === true,
      isOwned: source => isOwnedImageHostUrl(source, ctx.state.settings),
      confirm: dlgConfirm,
      choose: async (message, title) => (await import('../workflow-dialogs')).openRemoteImageDecisionDialog(message, title),
      enable: () => {
        ctx.state.settings = { ...ctx.state.settings, mdAllowRemoteImages: true };
        ctx.state.applySavedTheme(ctx.state.settings);
        ctx.state.saveSettings(ctx.state.settings);
      },
      onSessionAllow: () => {
        if (kernel.view) kernel.view.updateState(kernel.state);
      },
    });
    if (warmSaved && warm) warm.markSaved(warm.captureSave());
    ctx.chrome.setTabDirty(path, kernel.dirty);
    ctx.chrome.renderStatus();
    // 大纲在 render() 时早于异步挂载求值（那时 PM 面尚未就位）：挂载后按 PM 文档重绘一次
    ctx.chrome.sidebarCtl?.refreshOutlineState();
  } catch (error) {
    host?.remove();
    if (!stale()) {
      flash($tf('err.openFail', errorText(error)));
      ctx.state.setMode(tab, 'edit');
    }
  }
}

export async function mountStream(req: MountRequest): Promise<void> {
  const { tab, mode, seq, stale } = req;
  const { ctx, viewKey, fontZoom } = req.runtime;
  // 流式查看面（'view' 仅 >10MB 文件与读取失败兜底——不可编辑、无替换/列模式入口）
  let TextView: typeof import('../../text-view/view').TextView;
  try {
    ({ TextView } = await ctx.loadTextView());
  } catch (err) {
    flash($tf('err.openFail', errorText(err)));
    return;
  }
  if (stale()) return; // 迟到续体不得触碰共享宿主
  // TextView.buildDom 会清空宿主：挂独立包装层（同法见 ImageView/CSV），stale 只移除自身节点。
  // tv-scroller/tv-bar 均 absolute 定位（以 .view 为包含块），包装层不影响布局。
  const tvHost = document.createElement('div');
  tvHost.style.cssText = 'height:100%';
  ctx.chrome.viewarea.appendChild(tvHost);
  const tv = new TextView(tvHost, tab.path, {
    onStatus: (s: TextViewStatus) => {
      ctx.state.viewStatus = s;
      if (s.encoding) ctx.docs.store.encoding.set(tab.path, s.encoding);
      ctx.chrome.scheduleStatusRender();
      ctx.chrome.updateOutlineCur(s.visibleLine);
    },
    onScrollPersist: (p: string, sc: number) => ctx.state.store.setScroll(p, sc),
    onContextMenu: (x: number, y: number) => ctx.chrome.textViewMenu(tab, x, y),
    restoreScroll: tab.scroll,
    language: tab.language,
    onRailSync: () => ctx.chrome.syncRail(), // 滚动与填充完成 → 请求右轨同步
    showLineNumbers: ctx.state.settings.showLineNumbers !== false,
    onOpenTextJob: (filePath: string) => {
      void import('../dialogs-forms')
        .then(m => m.openTextJobDialog({
          initialSourcePath: filePath,
          onOpenOutputFile: p => void ctx.docs.openPath(p),
        }))
        .catch(() => flash($t('action.unavailable')));
    },
    fontSize: ctx.state.settings.fontSize ?? 12,
    onFontSize: (n: number) => ctx.applyFontSize(n),
    onNotice: (msg: string) => flash(msg),
  });
  // 实例一创建就登记所有权——挂载期间切标签由 destroyView 经登记表释放，迟到的续体只释放自身。
  // 流式面是右轨参与者（缩略图）：只提供数据，组件由壳层的右轨宿主创建。
  // TextView.destroy() 支持未挂载调用（挂载中建立索引监听后自带销毁复核）：release 钩子一律摘宿主并销毁，
  // 活动登记表的幂等 release 保证同一实例只销毁一次；挂载失败走同一释放路径，不留下登记与宿主。
  const streamActivity = ctx.state.activity.open({
    kind: 'text', tabKey: viewKey(tab, mode), instance: tv, epoch: seq,
    providers: { streamText: tv,
      context: () => textContext(),
      edit: { canEdit: false, reasonKey: 'action.readOnly' },
      zoom: fontZoom(),
      rail: { participant: tv },
      // 流式面是等宽文本，列标尺 / 列标线的目标是查看面的滚动容器
      ruler: { get target(): HTMLElement | null { return tv.scrollEl ?? null; } },
    },
    hooks: { release: () => { tvHost.remove(); tv.destroy(); } },
  });
  try {
    await tv.mount();
  } catch (err) {
    ctx.state.activity.release(streamActivity);
    if (!stale()) flash($tf('err.openFail', errorText(err)));
    return;
  }
  if (stale()) { ctx.state.activity.release(streamActivity); return; } // 登记表可能已释放过这一份：幂等
  if (!ctx.state.activity.activate(streamActivity)) return; // 迟到：已释放
  ctx.state.currentView = tv;
  ctx.chrome.applyHlOverride(tv, tab.path);
  if (ctx.state.settings.showInvisible === true) tv.setInvisibleVisible(true);
  ctx.chrome.updateMarkers();
}
