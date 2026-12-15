/**
 * 图床与图片入稿（ADR 016：应用出网的唯一例外——出网仅 s3PutObject / s3GetImage 两处注入；未启用时零入口零连接）。
 * 职责：贴图 / 拖图 / 右键上传三条触发链的公共执行体（判决 → 三选弹窗 → 上传或本地落盘 → 单事务入稿），
 * PM 面图片节点的本地读取与显示地址解析，以及上传出错的对话框呈现。
 * 依赖方向：app → image-ingest → common/ipc、markdown-view/imagehost；不 import 其它壳层模块，不直接写盘保存文档。
 * 由 app.ts 以工厂注入（ctx）：视图类、设置、文档会话、标签/当前视图等都是活绑定，本模块不保存文档状态。
 */
import { fontRead, fileStat, imageWrite, zassetAllow, zassetUrl, s3GetImage, s3PutObject, type TabState, type Settings } from '../common/ipc';
import { writeClipboardText } from '../common/clipboard';
import type { EditorView } from '@codemirror/view';
import type { ImageHostConfig, IngestPlan, trackImageTarget } from '../markdown-view/imagehost';
import { publicBaseUrlProblem } from '../markdown-view/s3-presets';
import { flash, overlayDialog, type OverlayMask } from './chrome';
import { errorText, t as $t, tf as $tf } from '../common/i18n';
import { dirOf, isRealFilePath } from '../common/paths';
import type { EditorView as MarkdownEditorView } from 'prosemirror-view';
import type { Node as MarkdownNode } from 'prosemirror-model';
import { localImagePath, joinRelPath as resolveLocalPath, decodeLocalRef as decodeImageRef, uncHost } from '../markdown-view/local-image';
import type { MarkdownSurface as MarkdownSurfaceT } from '../markdown-view/pm/view';
import type { TextView as TextViewT } from '../text-view/view';
import type { EditView as EditViewT } from '../text-view/edit';
import type { CsvView as CsvViewT } from '../csv-view/table';
import type { CompareView as CompareViewT } from '../compare-view/view';
import type { ImageView as ImageViewT } from '../image-view/view';
import type { PdfView } from '../pdf-view/view';
import type { RichDocxView as RichDocxViewT } from '../docx-rich/view';
import { DocumentSessionStore } from './document-session';
import type { ViewMode } from '../common/mode';

type ImagehostModule = typeof import('../markdown-view/imagehost');

// ---- ctx 类型（依据 app.ts 的注入字面量生成，成员随拆分自动更新；改名/收窄请改 app.ts 的绑定）----
export interface ImageIngestCtx {
  EditView: import('./view-modules').ViewModules['EditView'];
  activeTab: () => TabState | null;
  bytesToBase64: import('./view-modules').ViewModules['bytesToBase64'];
  currentMarkdown: MarkdownSurfaceT | undefined;
  currentView: TextViewT | EditViewT | CsvViewT | CompareViewT | ImageViewT | PdfView | RichDocxViewT | null;
  documents: DocumentSessionStore;
  ensureImagehost: typeof import('./view-modules').ensureImagehost;
  ihEnabled: () => boolean;
  mimeOfPath: import('./view-modules').ViewModules['mimeOfPath'];
  modeOf: (tab: TabState) => ViewMode;
  openImageHost: () => void;
  renderStatus: () => void;
  settings: Settings;
  uploadActive: number;
}
// ---- ctx 类型结束 ----
export function createImageIngest(ctx: ImageIngestCtx) {
  let uploaderInst: ReturnType<ImagehostModule['createUploader']> | null = null;
  const uploader = {
    upload: async (bytes: Uint8Array, mime: string, name: string, cfg: ImageHostConfig) => {
      const m: ImagehostModule = await ctx.ensureImagehost();
      uploaderInst ??= m.createUploader({ put: s3PutObject });
      return uploaderInst.upload(bytes, mime, name, cfg);
    },
  };
  const ihCfg = async (): Promise<{ cfg: ImageHostConfig; missing: string[] }> => {
    const m: ImagehostModule = await ctx.ensureImagehost();
    return m.imageHostConfigOf(ctx.settings as Record<string, unknown>);
  };
  /** E6001 缺失字段名 → 本地化标签 */
  const IH_FIELD_KEYS: Record<string, string> = {
    s3Endpoint: 'set.ihEndpoint',
    s3Region: 'set.ihRegion',
    s3Bucket: 'set.ihBucket',
  };
  /** 草稿贴图默认目录（config_dir/pasted-images），取不到返回 null 交回「先另存」口径 */
  let cachedImageDir: string | null = null;
  // 悬停遮罩反馈（drag-enter 出现 / drag-leave、drop 消失）
  let dropOverlay: HTMLDivElement | null = null;

  /** md 可编辑上下文判定（源码编辑面；草稿本地保存时提示先另存）。
   *  即时渲染（PM）面的贴图/拖图由内核的 onPasteImages / onDropImages 直接承接，不经壳层这条 CM 落点。 */
  function mdEditableContext(t: TabState | null): boolean {
    if (ctx.settings.readOnlyMode || !t || t.route !== 'text' || t.language !== 'Markdown') return false;
    const m = ctx.modeOf(t);
    return (m === 'edit' || m === 'wysiwyg') && ctx.currentView instanceof ctx.EditView;
  }
  /** 贴图/拖图入稿判定：只有可编辑的源码面 / 即时渲染面承接——严格只读的渲染预览
   *  不再有「追加图片到文档末尾」的特例（只读下一切写路径被拒，
   *  且不拦截拖入的图片文件，让它按图片路由正常打开）。统一 PM 面的图片入稿由图片 NodeView 承载。 */
  function mdImageIngestContext(t: TabState | null): boolean {
    return mdEditableContext(t);
  }
  /** 该标签的 CM6 源码视图（插入/改写落点；非激活或已切走返回 null） */
  function viewOfTab(t: TabState): EditorView | null {
    if (ctx.activeTab()?.path !== t.path) return null;
    if (ctx.currentView instanceof ctx.EditView) return ctx.currentView.view;
    return null;
  }
  /** 光标处插入 Markdown 片段（三形态同一插入——单事务 userEvent 'input'，一步撤销；
   *  失焦兜底：URL 复制到剪贴板（异常表「URL 已得仍插入」的可达成口径） */
  function insertMdIntoTab(t: TabState, snippet: string, fallbackUrl: string, target: ReturnType<typeof trackImageTarget>): void {
    const view = viewOfTab(t);
    if (ctx.settings.readOnlyMode) return;
    const range = target.range();
    target.dispose();
    if (!view || view !== target.view || !range) {
      void writeClipboardText(fallbackUrl);
      flash($tf('ih.urlCopied', fallbackUrl));
      return;
    }
    view.dispatch({
      changes: { ...range, insert: snippet },
      selection: { anchor: range.from + snippet.length },
      scrollIntoView: true,
      userEvent: 'input',
    });
    view.focus();
  }
  /** 图床问题对话框（E6xxx 经对话框透出；E6001/E6002 引导打开设置，网络类给「重试」） */
  function uploadIssueDialog(msg: string, buttons: Array<[string, () => void]>, onClose?: () => void): void {
    const body = document.createElement('div');
    body.className = 'ov-body';
    const p = document.createElement('div');
    p.style.whiteSpace = 'pre-wrap';
    p.textContent = msg;
    const row = document.createElement('div');
    row.style.cssText = 'display:flex;gap:8px;justify-content:flex-end;margin-top:14px;flex-wrap:wrap';
    let mask: OverlayMask | null = null;
    buttons.forEach(([label, fn], i) => {
      const b = document.createElement('button');
      b.className = 'dlg-btn' + (i === 0 ? ' primary' : '');
      b.textContent = label;
      b.addEventListener('click', () => {
        fn();
        mask?.close();
      });
      row.appendChild(b);
    });
    body.append(p, row);
    mask = overlayDialog($t('ih.failTitle'), body, () => onClose?.());
    document.body.appendChild(mask);
  }
  /** E6xxx 错误串 → 呈现文案（humanizeBackendError 已统一本地化 E6001–E6011，不在此重复映射） */
  function uploadErrorMsg(raw: string): string {
    return errorText(raw);
  }
  /** 上传出错对话框（含「重试」；E6001/E6002/E6003 无重试意义——引导设置/仅告知） */
  function uploadErrorDialog(raw: string): Promise<boolean> {
    const code = /^E6\d{3}/.exec(raw)?.[0] ?? 'E6004';
    const msg = uploadErrorMsg(raw);
    return new Promise(resolve => {
      const cancel = (): void => resolve(false);
      if (code === 'E6001' || code === 'E6002') {
        uploadIssueDialog(msg, [[$t('ih.openSettings'), () => { cancel(); ctx.openImageHost(); }], [$t('common.cancel'), cancel]], cancel);
      } else if (code === 'E6003') {
        uploadIssueDialog(msg, [[$t('common.ok'), cancel]], cancel);
      } else {
        uploadIssueDialog(msg, [[$t('ih.retry'), () => resolve(true)], [$t('common.cancel'), cancel]], cancel);
      }
    });
  }
  /** publicBaseUrl 未配置（上传前提示补全，不猜测端点公网形态） */
  function needBaseUrlDialog(): void {
    uploadIssueDialog($t('ih.needBaseUrl'), [
      [$t('ih.openSettings'), () => ctx.openImageHost()],
      [$t('common.cancel'), () => void 0],
    ]);
  }
  /** 上传核心：配置闸（E6001/基址提示）→ 「上传中…」→ uploader（去重/队列在彼处） */
  async function uploadForUrl(bytes: Uint8Array, mime: string, name: string): Promise<string | null> {
    if (ctx.settings.readOnlyMode) return null;
    const { cfg, missing } = await ihCfg();
    if (missing.length > 0) {
      uploadIssueDialog(
        $tf('ih.E6001', missing.map(k => $t(IH_FIELD_KEYS[k] ?? 'set.ihEndpoint')).join('、')),
        [[$t('ih.openSettings'), () => ctx.openImageHost()], [$t('common.cancel'), () => void 0]]
      );
      return null;
    }
    if (publicBaseUrlProblem(cfg.publicBaseUrl)) {
      needBaseUrlDialog();
      return null;
    }
    for (;;) {
      ctx.uploadActive++;
      ctx.renderStatus();
      let failure: string;
      try {
        return (await uploader.upload(bytes, mime, name, cfg)).url;
      } catch (err) {
        // 上传器在本地拒绝时抛的是带错误码的 UploadError（消息里不含码）：把码带进文案，
        // 错误对话框才能按码分类（否则一律当成网络错误，给出无意义的「重试」）
        const code = (err as { code?: unknown } | null)?.code;
        failure = typeof code === 'string' && /^E6\d{3}$/.test(code)
          ? `${code}: ${err instanceof Error ? err.message : String(err)}`
          : err instanceof Error ? err.message : String(err);
      } finally {
        ctx.uploadActive--;
        ctx.renderStatus();
      }
      if (!await uploadErrorDialog(failure)) return null;
    }
  }
  /** 「保存为本地文件」分支：落文档同级 `./assets/` 子目录（内容哈希命名，冲突加 -N），插入相对引用 `assets/...`；
   *  草稿无磁盘路径→存应用默认图片目录（config_dir/pasted-images），插入绝对路径（首次保存为 .md 时自动搬入 `./assets/`）。 */
  async function saveLocalImage(t: TabState, bytes: Uint8Array, name: string, mime: string): Promise<{ snippet: string; url: string } | null> {
    if (ctx.settings.readOnlyMode) return null;
    const m: ImagehostModule = await ctx.ensureImagehost();
    const stem = m.sanitizeName(name);
    const filename = await m.localImageName(bytes, mime);
    const isDraft = !isRealFilePath(t.path);
    let dir: string;
    if (isDraft) {
      // (用户需求) 草稿无目录基准——存默认图片目录，插入绝对路径
      const cfg = await getImageDir();
      if (!cfg) { flash($t('ih.saveMdFirst')); return null; }
      dir = cfg;
    } else {
      dir = `${dirOf(t.path).replace(/\\/g, '/')}/assets`;
    }
    let rel = filename;
    for (let i = 1; ; i++) {
      const exists = await fileStat(`${dir}/${rel}`).then(() => true).catch(() => false);
      if (!exists) break;
      rel = filename.replace(/\.[^.]+$/, `-${i}$&`);
    }
    try {
      if (ctx.settings.readOnlyMode) return null;
      await imageWrite(`${dir}/${rel}`, ctx.bytesToBase64(bytes));
      if (isDraft) await zassetAllow(dir).catch(() => {});
    } catch (err) {
      flash($tf('ih.writeFail', errorText(err)));
      return null;
    }
    if (isDraft) {
      flash($tf('ih.savedDefault', `${dir}/${rel}`));
      return { snippet: m.imageMarkdown(stem, m.encodePath(`${dir}/${rel}`)), url: `${dir}/${rel}` };
    }
    const relRef = `assets/${rel}`;
    flash($tf('ih.savedLocal', relRef));
    return { snippet: m.imageMarkdown(stem, m.encodePath(relRef)), url: relRef };
  }
  /** PM 图片入稿：保存/上传可以异步，但只有同一个活动内核、同一 revision 仍能接受结果。
   * 迟到的文件读取或上传不改选区、不追写新位置；一个手势最终至多 dispatch 一个事务。
   * 结果已得而守卫不通过时不静默丢弃（上传已成功 / 文件已落盘）：地址进剪贴板并如实提示未插入。 */
  async function ingestPmImageSources(
    t: TabState,
    view: MarkdownEditorView,
    sources: Array<{ bytes: Uint8Array; mime: string; name: string }>,
    requestedPos?: number,
  ): Promise<void> {
    const kernel = ctx.currentMarkdown?.path === t.path ? ctx.currentMarkdown.kernel : undefined;
    if (!kernel || kernel.view !== view || !kernel.editable || ctx.settings.readOnlyMode || !sources.length) return;
    const revision = kernel.revision;
    const session = ctx.documents.get(t.path);
    if (!session) return;
    const from = requestedPos ?? view.state.selection.from;
    const to = requestedPos ?? view.state.selection.to;
    const m: ImagehostModule = await ctx.ensureImagehost();
    const plan: IngestPlan = m.imageIngestPlan({
      enabled: m.imageHostEnabled(ctx.settings as Record<string, unknown>),
      pasteAction: ctx.settings.pasteImageAction,
    });
    const action = plan === 'ask' ? await askImageIngest() : plan;
    if (action !== 'upload' && action !== 'local') return;
    const images: Array<{ src: string; alt: string }> = [];
    // 给用户看的引用（上传 = 公开 URL；本地 = 落盘路径）。src 另算：本地引用要编码后才能进文档。
    const refs: string[] = [];
    for (const source of sources) {
      if (action === 'upload') {
        const url = await uploadForUrl(source.bytes, source.mime, source.name);
        if (url) { images.push({ src: url, alt: m.sanitizeName(source.name) }); refs.push(url); }
      } else {
        const local = await saveLocalImage(t, source.bytes, source.name, source.mime);
        if (local) { images.push({ src: m.encodePath(local.url), alt: m.sanitizeName(source.name) }); refs.push(local.url); }
      }
    }
    if (!images.length) return;
    if (ctx.currentMarkdown?.kernel !== kernel || kernel.view !== view || !kernel.editable ||
        kernel.revision !== revision || !ctx.documents.isCurrent(session)) {
      // 结果已经到手（上传成功 / 文件已落盘），只是这里不再适合落笔（见上）。静默丢弃会让用户
      // 以为粘贴失败、再去传一遍：与源码面落点失效的兜底同口径——地址进剪贴板，并如实说明未插入。
      if (action === 'upload') {
        void writeClipboardText(refs.join('\n'));
        flash($tf('ih.insertAbortedUrl', refs.join(', ')));
      } else flash($tf('ih.insertAbortedLocal', refs.join(', ')));
      return;
    }
    const content: MarkdownNode[] = [];
    images.forEach((image, index) => {
      if (index) content.push(view.state.schema.nodes.hard_break.create());
      content.push(view.state.schema.nodes.image.create({ src: image.src, alt: image.alt, title: null }));
    });
    // 所有图片共享一个事务；撤销一次即可撤销本次粘贴/拖入的全部节点。
    view.dispatch(view.state.tr.replaceWith(from, to, content).scrollIntoView().setMeta('paste', true).setMeta('uiEvent', 'paste'));
  }
  function pmLocalPath(t: TabState, ref: string): string | null {
    const base = isRealFilePath(t.path) ? dirOf(t.path) : null;
    const resolved = localImagePath(ref, base);
    if (resolved) return resolved;
    if (base) return null;
    const decoded = decodeImageRef(ref.split(/[?#]/)[0] ?? '');
    // 草稿没有「文档所在共享」可比：UNC（\\server\share / //server/share）一律不授权，不得借草稿读其它共享上的文件
    if (uncHost(decoded)) return null;
    return /^[A-Za-z]:[\\/]/.test(decoded) || decoded.startsWith('/') ? resolveLocalPath('', decoded) : null;
  }
  function resolvePmImageDisplay(t: TabState, src: string): string | null | Promise<string | null> {
    if (/^(?:data:|asset:|zasset:)/i.test(src)) return src;
    if (/^https?:/i.test(src)) {
      // 未启用图床（或未配置公网基址）时零模块加载：外链图沿用既有放行口径。
      if (ctx.settings.imageHostEnabled !== true || !ctx.settings.publicBaseUrl) return src;
      // 自有图床图必须经受限通道取回并写入本地磁盘缓存（断网可读）；失败按加载失败占位，不再直接放行 WebView 出网。
      return ctx.ensureImagehost().then(m => {
        if (!m.isOwnedImageHostUrl(src, ctx.settings)) return src;
        const { cfg } = m.imageHostConfigOf(ctx.settings as Record<string, unknown>);
        return m.fetchRemoteDataUrl(src, cfg.publicBaseUrl, s3GetImage).catch(() => null);
      });
    }
    const path = pmLocalPath(t, src);
    if (!path) return null;
    return zassetAllow(path).then(() => zassetUrl(path));
  }
  async function readPmImageSource(t: TabState, node: MarkdownNode): Promise<{ bytes: Uint8Array; mime: string; name: string }> {
    const ref = String(node.attrs.src ?? '');
    if (/^https?:/i.test(ref)) throw new Error($t('ih.readFail'));
    const absolute = pmLocalPath(t, ref);
    if (!absolute) throw new Error($t('ih.readFail'));
    const m: ImagehostModule = await ctx.ensureImagehost();
    const mime = m.mimeOfPath(absolute);
    if (!mime) throw new Error($t('ih.notImage'));
    const base64 = await fontRead(absolute);
    return {
      bytes: Uint8Array.from(atob(base64), char => char.charCodeAt(0)), mime,
      name: absolute.split(/[\\/]/).pop() ?? 'image',
    };
  }
  async function getImageDir(): Promise<string | null> {
    if (cachedImageDir) return cachedImageDir;
    try {
      const { invoke } = await import('@tauri-apps/api/core');
      const dir = await invoke<string>('default_image_dir');
      cachedImageDir = dir.replace(/\\/g, '/');
      return cachedImageDir;
    } catch { return null; }
  }
  /** 触发①②公共执行体（判决单一函数；三选弹窗在判决层）。
   *  调用方一律 void 掉返回的 Promise：函数内的任何拒绝都要在这里落成提示，否则是未处理拒绝 + 粘贴无反应。 */
  async function ingestImageBytes(
    t: TabState,
    load: () => Promise<Array<{ bytes: Uint8Array; mime: string; name: string }>>
  ): Promise<void> {
    const view = viewOfTab(t);
    if (!view || ctx.settings.readOnlyMode) return;
    const sel = view.state.selection.main;
    let target: ReturnType<typeof trackImageTarget> | undefined;
    try {
      const m: ImagehostModule = await ctx.ensureImagehost();
      target = m.trackImageTarget(view, sel.from, sel.to);
      const plan: IngestPlan = m.imageIngestPlan({
        enabled: m.imageHostEnabled(ctx.settings as Record<string, unknown>),
        pasteAction: ctx.settings.pasteImageAction,
      });
      const action = plan === 'ask' ? await askImageIngest() : plan;
      if (action !== 'upload' && action !== 'local') return;
      let srcs: Array<{ bytes: Uint8Array; mime: string; name: string }>;
      try {
        srcs = await load();
      } catch {
        flash($t('ih.readFail'));
        return;
      }
      const snippets: string[] = [];
      const urls: string[] = [];
      for (const s of srcs) {
        if (ctx.settings.readOnlyMode) return;
        if (action === 'upload') {
          const url = await uploadForUrl(s.bytes, s.mime, s.name);
          if (url) { snippets.push(m.imageMarkdown(m.sanitizeName(s.name), url)); urls.push(url); }
        } else {
          const local = await saveLocalImage(t, s.bytes, s.name, s.mime);
          if (local) { snippets.push(local.snippet); urls.push(local.url); }
        }
      }
      if (snippets.length) insertMdIntoTab(t, snippets.join('\n'), urls.join('\n'), target);
    } catch (err) {
      // 模块加载失败、判决函数抛错等都走这里：用户看得到原因，而不是「粘贴了没反应」
      console.warn('Image paste failed', err);
      flash($t('ih.readFail'));
    } finally { target?.dispose(); }
  }
  /** 三选弹窗（出厂「每次问」：上传到图床 / 保存为本地文件 / 取消） */
  function askImageIngest(): Promise<'upload' | 'local' | null> {
    return new Promise(resolve => {
      const body = document.createElement('div');
      body.className = 'ov-body';
      const p = document.createElement('p');
      p.textContent = $t('ih.askBody');
      const row = document.createElement('div');
      row.style.cssText = 'display:flex;gap:8px;justify-content:flex-end;margin-top:14px;flex-wrap:wrap';
      let mask: OverlayMask | null = null;
      let settled = false;
      const done = (v: 'upload' | 'local' | null): void => {
        if (settled) return;
        settled = true;
        resolve(v);
        mask?.close();
      };
      const mk = (label: string, primary: boolean, v: 'upload' | 'local' | null): void => {
        const b = document.createElement('button');
        b.className = 'dlg-btn' + (primary ? ' primary' : '');
        b.textContent = label;
        b.addEventListener('click', () => {
          done(v);
        });
        row.appendChild(b);
      };
      if (ctx.ihEnabled()) mk($t('ih.upload'), true, 'upload');
      mk($t('ih.local'), false, 'local');
      mk($t('common.cancel'), false, null);
      body.append(p, row);
      mask = overlayDialog($t('ih.askTitle'), body, () => done(null));
      document.body.appendChild(mask);
    });
  }
  /** 触发③公共上传体：读本地文件 → 上传 → 公开 URL（null=失败/取消，不改文档） */
  async function uploadLocalRef(t: TabState, ref: string): Promise<string | null> {
    if (ctx.settings.readOnlyMode) return null;
    if (!isRealFilePath(t.path)) return null;
    const m: ImagehostModule = await ctx.ensureImagehost();
    // 本地引用 → 绝对路径（Windows 盘符 / POSIX 根之外的都按文档目录拼 joinRelPath 同口径）
    const dec = decodeImageRef(ref);
    const abs = /^[A-Za-z]:[\\/]/.test(dec) || /^[\\/]/.test(dec) ? dec : resolveLocalPath(dirOf(t.path), dec);
    const mime = m.mimeOfPath(abs);
    if (!mime) {
      flash($t('ih.notImage'));
      return null;
    }
    let b64: string;
    try {
      b64 = await fontRead(abs); // 32MB 读上限（misc font_read 复用）
    } catch {
      flash($t('ih.readFail'));
      return null;
    }
    const bytes = Uint8Array.from(atob(b64), c => c.charCodeAt(0));
    return uploadForUrl(bytes, mime, abs.split(/[\\/]/).pop() ?? 'image');
  }
  /**
   * 源码态改写既有引用（单事务改写 URL 子串，保 alt/title，一步撤销）。
   * preferFrom 给搜索起点（光标处命中优先），失焦/找不到时 URL 落剪贴板兜底。
   */
  async function rewriteLocalRef(t: TabState, ref: string, preferFrom?: number): Promise<void> {
    const view = viewOfTab(t);
    if (!view) return;
    const m: ImagehostModule = await ctx.ensureImagehost();
    const hit = m.findImageRefRange(view.state.doc.toString(), ref, preferFrom);
    // 命中变体（含解码/角括号形式）的原文作为回填校验基准，而非入参 ref 本身
    const matched = hit ? view.state.doc.sliceString(hit.from, hit.to) : '';
    const target = hit ? m.trackImageTarget(view, hit.from, hit.to) : null;
    try {
      const url = await uploadLocalRef(t, ref);
      if (!url) return;
      const range = target?.range();
      if (!range || viewOfTab(t) !== view || view.state.doc.sliceString(range.from, range.to) !== matched) {
        void writeClipboardText(url);
        flash($tf('ih.urlCopied', url));
        return;
      }
      view.dispatch({ changes: { ...range, insert: url }, userEvent: 'input' });
    } finally { target?.dispose(); }
  }
  /** 源码态光标处本地图片引用：光标行与前一行内 ![…](url)，光标落 URL 段内才算 */
  function localImageRefAt(view: EditorView): { ref: string; from: number } | null {
    const pos = view.state.selection.main.head;
    const line = view.state.doc.lineAt(pos);
    const lines = [line.number > 1 ? view.state.doc.line(line.number - 1) : null, line];
    for (const l of lines) {
      if (!l) continue;
      for (const m of l.text.matchAll(/!\[[^\]]*\]\(\s*(<[^<>]*>|[^()\s]+)(?:\s+("[^"]*"|'[^']*'|\([^)]*\)))?\s*\)/g)) {
        const urlRaw = m[1]!;
        const ref = urlRaw.startsWith('<') ? urlRaw.slice(1, -1) : urlRaw;
        const urlFrom = l.from + (m.index ?? 0) + m[0].indexOf(urlRaw);
        if (!ref || /^(https?:|data:|asset:|blob:|\/\/)/i.test(ref)) continue;
        if (pos >= urlFrom && pos <= urlFrom + urlRaw.length) return { ref, from: urlFrom };
      }
    }
    return null;
  }
  /** RGBA 位图 → PNG bytes（Tauri clipboard 返回 RGBA，需转 PNG 才能作为图片文件保存）。局部名用 g2d，不遮蔽注入的 ctx */
  async function rgbaToPng(rgba: Uint8Array, width: number, height: number): Promise<Uint8Array | null> {
    try {
      const canvas = document.createElement('canvas');
      canvas.width = width; canvas.height = height;
      const g2d = canvas.getContext('2d');
      if (!g2d) return null;
      const imageData = g2d.createImageData(width, height);
      imageData.data.set(rgba);
      g2d.putImageData(imageData, 0, 0);
      const blob = await new Promise<Blob | null>(r => canvas.toBlob(r, 'image/png'));
      if (!blob) return null;
      return new Uint8Array(await blob.arrayBuffer());
    } catch { return null; }
  }
  /** 粘贴/拖入源读取拦截判定（全图才拦；非 md 上下文不拦——图片走 image 路由打开）
   *  判定基于 mdImageIngestContext：渲染预览形态拖入同样入稿 */
  function dropImagesIntoMd(paths: string[]): boolean {
    if (paths.length === 0) return false;
    const t = ctx.activeTab();
    if (!t || !paths.every(path => ctx.mimeOfPath(path))) return false;
    const pmView = ctx.currentMarkdown?.path === t.path && ctx.currentMarkdown.kernel.editable
      ? ctx.currentMarkdown.kernel.view : undefined;
    if (pmView) {
      void (async () => {
        const sources = await Promise.all(paths.map(async path => {
          const base64 = await fontRead(path);
          return {
            bytes: Uint8Array.from(atob(base64), char => char.charCodeAt(0)),
            mime: ctx.mimeOfPath(path)!, name: path.split(/[\\/]/).pop() ?? 'image',
          };
        }));
        await ingestPmImageSources(t, pmView, sources);
      })().catch(() => flash($t('ih.readFail')));
      return true;
    }
    if (!mdImageIngestContext(t)) return false;
    void ingestImageBytes(t, async () => {
      const out: Array<{ bytes: Uint8Array; mime: string; name: string }> = [];
      for (const p of paths) {
        const b64 = await fontRead(p); // 32MB 读上限；>20MB 由上传分支 E6003 前置拒绝
        out.push({
          bytes: Uint8Array.from(atob(b64), c => c.charCodeAt(0)),
          mime: ctx.mimeOfPath(p)!,
          name: p.split(/[\\/]/).pop() ?? 'image',
        });
      }
      return out;
    });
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

  return {
    mdEditableContext, mdImageIngestContext, viewOfTab, insertMdIntoTab, uploadIssueDialog,
    uploadErrorMsg, uploadErrorDialog, needBaseUrlDialog, uploadForUrl, saveLocalImage, ingestPmImageSources,
    pmLocalPath, resolvePmImageDisplay, readPmImageSource, getImageDir, ingestImageBytes, askImageIngest,
    uploadLocalRef, rewriteLocalRef, localImageRefAt, rgbaToPng, dropImagesIntoMd, hideDropOverlay, showDropOverlay,
  };
}
