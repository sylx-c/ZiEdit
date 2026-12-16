// pm/nodeviews/image.ts — Image NodeView.
//
// The image node remains the only source of truth.  This view owns only DOM, a
// transient scale choice, and in-flight file/loading state.  In particular, an
// upload completion is accepted only when the node position, node identity and
// view generation still match the operation that started it.
import { evictOldest } from '../../../common/cache';
import type { Node as ProseMirrorNode } from 'prosemirror-model';
import { NodeSelection, Plugin } from 'prosemirror-state';
import type { EditorView, NodeView } from 'prosemirror-view';
import { allItemsImages, clipboardImageOf, imageIngestPlan } from '../../image-input';
import type { ImageHostConfig, UploadOutcome } from '../../imagehost';
import { t } from '../../../common/i18n';
import { batchDomWrite } from '../dom-batch';
import { isRemoteImageUrl } from '../../local-image';
import { blockPresented } from '../window/delivery-guard';
import { isWholeDocumentPresentation } from '../window/window-plugin';
import { observeForRender, unobserveRender } from './render';
import { isReconfiguring } from '../reconfigure-guard';

export type ImageScale = 25 | 50 | 75 | 100;

export interface ImageUploadInput {
  bytes: Uint8Array;
  mime: string;
  name: string;
  node: ProseMirrorNode;
  view: EditorView;
  pos: number;
  generation: number;
}

export interface ImageUploadResult {
  /** New URL.  `url` is accepted as an alias for callers returning UploadOutcome. */
  src?: string;
  url?: string;
  alt?: string;
  title?: string | null;
  width?: string | null;
  height?: string | null;
}

export interface ImageNodeViewOptions {
  /** Called for a paste of one or more local image files. */
  onPasteImages?(files: File[], view: EditorView, pos: number | undefined): boolean | undefined | Promise<boolean | undefined>;
  /** Called for a drop of one or more local image files. */
  onDropImages?(files: File[], view: EditorView, pos: number | undefined, event: DragEvent): boolean | undefined | Promise<boolean | undefined>;
  /** Optional direct uploader for the toolbar's Upload action. */
  uploadImage?(input: ImageUploadInput): Promise<ImageUploadResult | UploadOutcome | string | null>;
  /** Optional source of a local image for the toolbar's Upload action. */
  readImage?(node: ProseMirrorNode, view: EditorView, pos: number): Promise<{ bytes: Uint8Array; mime: string; name: string }>;
  /** Ingest policy used by consumers that provide an image host. */
  imageHost?: { enabled: boolean; pasteAction?: 'auto' | 'ask' | 'upload' | 'local'; config?: ImageHostConfig };
  /** HTTP(S) image policy. The callback form follows live settings without rebuilding the document. */
  allowRemoteImages?: boolean | (() => boolean);
  /** 自有图床地址判定：命中时豁免「不加载外部远程图片」拦截，由解析器走受限通道取本地缓存。 */
  isOwnedImageHostUrl?(src: string): boolean;
  /** Optional local asset resolver (zasset authorization + URL). It is never called for a blocked remote image. */
  resolveImage?(src: string, node: ProseMirrorNode): string | null | Promise<string | null>;
  /** Optional hook for observing rejected/failed operations. */
  onError?(error: unknown, operation: 'load' | 'paste' | 'drop' | 'upload'): void;
}

const SCALE_VALUES: readonly ImageScale[] = [25, 50, 75, 100];
// 允许的地址形态：远程 http(s) / data 位图 / 资源协议 / 根相对 / ./ ../ 相对路径，以及盘符绝对路径（E:/a.png、C:\a.png）。
// 盘符绝对路径形似「带协议的 URL」（E: 会被当成协议名），必须在这里显式放行——它由本地图片解析器按与相对路径相同的规则授权
// （与迁移前的行为一致：单测「盘符绝对路径仍授权」）。UNC 写法（\\server\share\a.png）不带协议形态，走默认分支。
const IMAGE_URL = /^(?:https?:|data:image\/|asset:|zasset:|\/|\.\.?[\\/]|[a-z]:[\\/])/i;

function remoteImagesAllowed(options: ImageNodeViewOptions): boolean {
  return typeof options.allowRemoteImages === 'function'
    ? options.allowRemoteImages() : options.allowRemoteImages !== false;
}

/** 自有图床图不属于「外部远程图片」：关闭外链图时照常显示（取图仍经受限通道与本地缓存）。 */
function remoteSourceAllowed(options: ImageNodeViewOptions, src: string): boolean {
  return remoteImagesAllowed(options) || options.isOwnedImageHostUrl?.(src) === true;
}

function posOf(getPos: () => number | undefined): number | undefined {
  try { return getPos(); } catch { return undefined; }
}

function validImageUrl(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed || /^(?:javascript|vbscript|file|blob|about|chrome|resource|ms-|shell):/i.test(trimmed)) return false;
  return IMAGE_URL.test(trimmed) || !/^[a-z][a-z\d+.-]*:/i.test(trimmed);
}

function outcomeUrl(value: ImageUploadResult | UploadOutcome | string | null): string | null {
  if (!value) return null;
  if (typeof value === 'string') return value;
  if ('url' in value && typeof value.url === 'string') return value.url;
  if ('src' in value && typeof value.src === 'string') return value.src;
  return null;
}

/** Replace only attributes that are actually present, preserving unknown future attrs. */
function updateImageAttrs(view: EditorView, pos: number, attrs: Record<string, unknown>): void {
  const node = view.state.doc.nodeAt(pos);
  if (node?.type.name !== 'image') return;
  view.dispatch(view.state.tr.setNodeMarkup(pos, undefined, { ...node.attrs, ...attrs }));
}

/**
 * 图片的本征尺寸记忆（按源码地址）：上次出图量到的 naturalWidth × naturalHeight，只记实测值，不猜。
 * 图片进了页面才解析地址、加载数据，加载态只有一行替代文字加一行「加载中…」（真机 45.8 px）；同一张图再呈现时
 *（换窗、切标签、切形态）块先矮一截，出图后撑高（200×140 的图 141.6 px），其下已经呈现的正文跟着挪——
 *  真机：点地图落到中段后停手，视口里的图片段落迟到出图，其后的锚点位移 96 px。
 * 同一地址出过图，再挂载就按本征尺寸给 <img> 占位（width / height 属性；样式 height:auto + max-width:100% 按宽高比缩放），
 * 加载态与出图后一样高。数据地址太长不记；条数有界（LRU）。
 */
const intrinsicSizes = new Map<string, { width: number; height: number }>();
const INTRINSIC_ENTRIES = 2048, INTRINSIC_KEY_MAX = 2048;
/** 同一源码地址上次出图的本征尺寸；没量过返回 undefined。读取会刷新新旧次序。 */
export function knownImageSize(src: string): { width: number; height: number } | undefined {
  const size = intrinsicSizes.get(src);
  if (!size) return undefined;
  intrinsicSizes.delete(src); intrinsicSizes.set(src, size);
  return size;
}
function rememberImageSize(src: string, img: HTMLImageElement): void {
  const { naturalWidth: width, naturalHeight: height } = img;
  if (!src || src.length > INTRINSIC_KEY_MAX || !(width > 0 && height > 0)) return;
  intrinsicSizes.delete(src); intrinsicSizes.set(src, { width, height });
  if (intrinsicSizes.size > INTRINSIC_ENTRIES) evictOldest(intrinsicSizes);
}
/** 测试钩子：丢掉本征尺寸记忆。 */
export function __resetImageSizeMemoryForTest(): void { intrinsicSizes.clear(); }

export class ImageNodeView implements NodeView {
  readonly dom: HTMLSpanElement;
  readonly img: HTMLImageElement;
  readonly toolbar: HTMLDivElement;
  readonly altInput: HTMLInputElement;
  readonly addressInput: HTMLInputElement;
  private readonly status: HTMLSpanElement;
  private readonly listeners = new AbortController();
  private readonly options: ImageNodeViewOptions;
  private imageGeneration = 0;
  private operationGeneration = 0;
  private destroyed = false;
  private selected = false;
  private uploading = false;
  private currentNode: ProseMirrorNode;
  /** 此刻按本征尺寸记忆占位中（<img> 的 width / height 来自记忆而不是节点属性）：加载提示不占版面，加载结束就撤（见 syncSize）。 */
  private reserved = false;

  constructor(
    node: ProseMirrorNode,
    readonly view: EditorView,
    readonly getPos: () => number | undefined,
    options: ImageNodeViewOptions = {},
  ) {
    this.currentNode = node;
    this.options = options;
    const document = view.dom.ownerDocument;
    this.dom = document.createElement('span');
    this.dom.className = 'md-image-node';
    this.dom.contentEditable = 'false';
    this.dom.setAttribute('data-image-node', '');
    this.dom.setAttribute('role', 'group');

    this.img = document.createElement('img');
    this.img.className = 'md-image';
    this.img.draggable = false;
    this.img.alt = String(node.attrs.alt ?? '');
    this.img.referrerPolicy = 'no-referrer';
    this.dom.append(this.img);

    this.status = document.createElement('span');
    this.status.className = 'md-image-status';
    this.status.setAttribute('aria-live', 'polite');
    this.dom.append(this.status);

    this.toolbar = document.createElement('div');
    this.toolbar.className = 'md-image-toolbar';
    this.toolbar.contentEditable = 'false';
    this.toolbar.hidden = true;

    this.altInput = document.createElement('input');
    this.altInput.className = 'md-image-alt';
    this.altInput.type = 'text';
    this.altInput.placeholder = t('md.image.alt');
    this.altInput.setAttribute('aria-label', t('md.image.alt'));
    this.altInput.value = String(node.attrs.alt ?? '');

    this.addressInput = document.createElement('input');
    this.addressInput.className = 'md-image-address';
    this.addressInput.type = 'text';
    this.addressInput.placeholder = t('md.image.address');
    this.addressInput.setAttribute('aria-label', t('md.image.address'));
    this.addressInput.value = String(node.attrs.src ?? '');

    this.toolbar.append(this.altInput, this.addressInput);
    for (const value of SCALE_VALUES) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'md-image-scale';
      button.dataset.scale = String(value);
      button.textContent = `${value}%`;
      button.title = `${t('md.image.scale')} ${value}%`;
      button.setAttribute('aria-label', `${t('md.image.scale')} ${value}%`);
      button.addEventListener('mousedown', event => event.preventDefault(), { signal: this.listeners.signal });
      button.addEventListener('click', () => this.setScale(value), { signal: this.listeners.signal });
      this.toolbar.append(button);
    }
    const upload = this.button('md-image-upload', t('md.image.upload'), () => { void this.upload(); });
    const remove = this.button('md-image-delete', t('md.image.delete'), () => this.remove());
    this.toolbar.append(upload, remove);
    this.dom.append(this.toolbar);

    const signal = this.listeners.signal;
    this.img.addEventListener('load', () => {
      rememberImageSize(this.img.dataset.src ?? '', this.img);
      this.setLoading(false);
      this.releaseReservation();
    }, { signal });
    this.img.addEventListener('error', () => {
      this.setLoading(false);
      this.status.textContent = t('md.image.loadFailed');
      this.releaseReservation();
      this.options.onError?.(new Error('image load failed'), 'load');
    }, { signal });
    this.dom.addEventListener('click', event => {
      if (event.target === this.toolbar || this.toolbar.contains(event.target as Node)) return;
      this.select();
    }, { signal });
    this.altInput.addEventListener('change', () => this.commitAttr('alt', this.altInput.value), { signal });
    this.addressInput.addEventListener('change', () => this.commitAddress(), { signal });
    this.altInput.addEventListener('keydown', event => this.finishInput(event, 'alt'), { signal });
    this.addressInput.addEventListener('keydown', event => this.finishInput(event, 'address'), { signal });

    this.render(node);
    this.syncEditable();
  }

  private button(className: string, label: string, action: () => void): HTMLButtonElement {
    const button = this.view.dom.ownerDocument.createElement('button');
    button.type = 'button';
    button.className = className;
    button.textContent = label;
    button.title = label;
    button.setAttribute('aria-label', label);
    button.addEventListener('mousedown', event => event.preventDefault(), { signal: this.listeners.signal });
    button.addEventListener('click', action, { signal: this.listeners.signal });
    return button;
  }

  private finishInput(event: KeyboardEvent, kind: 'alt' | 'address'): void {
    if (event.key === 'Enter') {
      event.preventDefault();
      if (kind === 'alt') this.commitAttr('alt', this.altInput.value);
      else this.commitAddress();
      this.view.focus();
    } else if (event.key === 'Escape') {
      event.preventDefault();
      this.syncInputs(this.currentNode);
      this.view.focus();
    }
  }

  private commitAttr(name: 'alt' | 'title', value: string): void {
    if (!this.view.editable || this.destroyed) return;
    const pos = posOf(this.getPos);
    if (pos == null) return;
    updateImageAttrs(this.view, pos, { [name]: value });
  }

  private commitAddress(): void {
    if (!this.view.editable || this.destroyed) return;
    const value = this.addressInput.value.trim();
    if (!validImageUrl(value)) {
      this.syncInputs(this.currentNode);
      return;
    }
    const pos = posOf(this.getPos);
    if (pos == null) return;
    updateImageAttrs(this.view, pos, { src: value });
  }

  private select(): void {
    const pos = posOf(this.getPos);
    if (pos == null || this.destroyed) return;
    const selection = this.view.state.selection;
    if (!(selection instanceof NodeSelection) || selection.from !== pos) {
      this.view.dispatch(this.view.state.tr.setSelection(NodeSelection.create(this.view.state.doc, pos)));
    }
    this.selectNode();
    this.view.focus();
  }

  private setScale(value: ImageScale): void {
    if (!this.view.editable || this.destroyed) return;
    this.img.style.width = `${value}%`;
    this.dom.dataset.scale = String(value);
    this.toolbar.querySelectorAll<HTMLButtonElement>('.md-image-scale').forEach(button => {
      button.dataset.active = button.dataset.scale === String(value) ? 'true' : 'false';
    });
  }

  private setLoading(loading: boolean): void {
    this.dom.dataset.loading = loading ? 'true' : 'false';
    this.status.textContent = loading ? t('md.image.loading') : '';
  }

  /** 结束加载并留下原因：setLoading(false) 会清空状态文字，所以必须先停载再写提示。 */
  private fail(message: string): void {
    this.setLoading(false);
    this.releaseReservation();
    this.status.textContent = message;
  }

  private syncInputs(node: ProseMirrorNode): void {
    this.altInput.value = String(node.attrs.alt ?? '');
    this.addressInput.value = String(node.attrs.src ?? '');
  }

  private render(node: ProseMirrorNode): void {
    this.currentNode = node;
    this.syncInputs(node);
    const src = String(node.attrs.src ?? '');
    const generation = ++this.imageGeneration;
    this.img.removeAttribute('src');
    unobserveRender(this.dom);
    // 宽高与节点属性保持同步：属性被撤销（如撤销上传结果）时也要清掉 <img> 上的旧尺寸，不能只在存在时赋值。
    this.syncSize(node);
    // 「是否远程」含协议相对 / 反斜杠 / 夹换行等写法（isRemoteImageUrl）；UNC 与盘符路径不算远程，照常交给解析器
    if (!validImageUrl(src) || (!remoteSourceAllowed(this.options, src) && isRemoteImageUrl(src))) {
      this.fail(t('md.image.blocked'));
      return;
    }
    // 整篇呈现一个本该窗口化的文档：视口外的图片先不解析、不加载。几千张同时解析时地址回写按每秒两三张排队
    //（dense 语料真机实测 551 张要 4 分钟），视口附近的图排在后面迟迟不出。等接近视口（相交观察器 / 留块 / 显式预热）
    // 再开始，加载态从真正开始那一刻起计。窗口化呈现里页面中只有视口附近的块，照旧立即加载。
    if (isWholeDocumentPresentation(this.view)) {
      this.setLoading(false);
      if (observeForRender(this.dom, () => this.load(src, generation, node))) return;
    }
    this.load(src, generation, node);
  }

  /** 解析地址并开始加载。迟到的解析结果按世代与节点身份丢弃；块已离开视口窗口时地址不写入。 */
  private load(src: string, generation: number, node: ProseMirrorNode): void {
    if (this.destroyed || generation !== this.imageGeneration || this.currentNode !== node) return;
    this.setLoading(true);
    this.img.dataset.src = src;
    this.img.referrerPolicy = 'no-referrer';
    const assign = (resolved: string | null): void => {
      if (this.destroyed || generation !== this.imageGeneration || this.currentNode !== node) return;
      // 块已离开视口窗口：地址不写入
      if (!blockPresented(this.view, this.dom)) return;
      if (!resolved) {
        this.fail(t('md.image.loadFailed'));
        return;
      }
      this.img.src = resolved;
      if (this.img.complete) this.setLoading(false);
    };
    try {
      // 没有解析器 → 原样使用地址；解析器返回 null → 明确表示「无法解析」（不走原样回退，直接按加载失败呈现）
      const resolver = this.options.resolveImage;
      const resolved = resolver ? resolver(src, node) : src;
      if (resolved && typeof (resolved as Promise<string | null>).then === 'function') {
        // 异步解析结果交给合并器回写：大文档里逐张回写会让每张都触发一次强制布局（见 dom-batch.ts）；assign 内部照常检查销毁与世代
        void (resolved as Promise<string | null>).then(
          value => batchDomWrite(this.view, () => assign(value)),
          error => batchDomWrite(this.view, () => {
            if (this.destroyed || generation !== this.imageGeneration) return;
            this.fail(t('md.image.loadFailed'));
            this.options.onError?.(error, 'load');
          }));
      } else assign(resolved as string | null);
    } catch (error) {
      this.fail(t('md.image.loadFailed'));
      this.options.onError?.(error, 'load');
    }
  }

  /**
   * 宽高与节点属性保持同步；节点没给宽高时，同一地址出过图就按本征尺寸记忆占位（见 intrinsicSizes）：
   * 加载态与出图后一样高，迟到出图不再挪动其下的正文。只给不出宽高的节点占位——作者给了宽或高，呈现以作者为准。
   */
  private syncSize(node: ProseMirrorNode): void {
    for (const name of ['width', 'height'] as const) {
      const value = node.attrs[name];
      // 合法的宽高写法原样透传（数字 / 带百分号）；其余（空串、非数值）才清掉——
      // 一律 Number() 会把 '50%' 变成 0，图片直接不可见
      const raw = value == null ? '' : String(value).trim();
      if (/^\d+(?:\.\d+)?%?$/.test(raw)) this.img.setAttribute(name, raw);
      else this.img.removeAttribute(name);
    }
    const own = node.attrs.width != null || node.attrs.height != null;
    const known = own ? undefined : knownImageSize(String(node.attrs.src ?? ''));
    if (known) { this.img.setAttribute('width', String(known.width)); this.img.setAttribute('height', String(known.height)); }
    this.reserved = !!known;
    if (known) this.dom.dataset.reserved = 'true'; else delete this.dom.dataset.reserved;
  }

  /**
   * 加载结束（出图或失败）：撤掉按记忆给的占位尺寸，按自然尺寸 / 失败态呈现——文件换了、同一相对地址指向别的文件时，
   * 旧的尺寸不得牵制出图后的呈现（真机：按 200×140 占位而实际 300×100 的图会压成 200×66.7）。
   */
  private releaseReservation(): void {
    if (!this.reserved) return;
    this.reserved = false;
    delete this.dom.dataset.reserved;
    if (this.currentNode.attrs.width != null || this.currentNode.attrs.height != null) return;
    this.img.removeAttribute('width');
    this.img.removeAttribute('height');
  }

  /** Settings can change while the same PM view stays mounted. Re-evaluate before every src assignment/removal. */
  syncRemotePolicy(): void {
    if (this.destroyed) return;
    const src = String(this.currentNode.attrs.src ?? '');
    // 与 render() 同一「是否远程」判定：协议相对 / 反斜杠 / 夹换行的写法也要随设置翻转重新求值
    if (!isRemoteImageUrl(src)) return;
    const present = this.img.hasAttribute('src');
    if (remoteSourceAllowed(this.options, src) !== present) this.render(this.currentNode);
  }

  syncEditable(): void {
    const editable = this.view.editable && !this.destroyed;
    this.dom.dataset.editable = editable ? 'true' : 'false';
    this.toolbar.hidden = !(editable && this.selected);
    this.altInput.disabled = !editable;
    this.addressInput.disabled = !editable;
    // 按钮的禁用态只在工具条可见时逐个维护：隐藏时按钮既不能聚焦也不能点击，而「每张图一次查询 + 六次写入」
    // 在图片成百上千的文档里是构造与切换形态时的一大笔 DOM 写入（真机 CPU profile）。
    if (!this.toolbar.hidden) this.syncButtons();
  }

  private syncButtons(): void {
    const disabled = !(this.view.editable && !this.destroyed) || this.uploading;
    this.toolbar.querySelectorAll('button').forEach(button => { (button as HTMLButtonElement).disabled = disabled; });
  }

  selectNode(): void {
    this.selected = true;
    this.dom.classList.add('ProseMirror-selectednode');
    this.toolbar.hidden = !(this.view.editable && !this.destroyed);
    this.syncEditable();
  }

  deselectNode(): void {
    this.selected = false;
    this.dom.classList.remove('ProseMirror-selectednode');
    this.toolbar.hidden = true;
  }

  update(node: ProseMirrorNode): boolean {
    if (this.destroyed || node.type !== this.currentNode.type) return false;
    const oldSrc = String(this.currentNode.attrs.src ?? '');
    this.currentNode = node;
    if (oldSrc !== String(node.attrs.src ?? '')) this.operationGeneration++;
    this.render(node);
    this.syncEditable();
    return true;
  }

  stopEvent(event: Event): boolean {
    const target = event.target;
    return target instanceof Node && (this.toolbar.contains(target) || event.type === 'dragstart' || event.type === 'dragover' || event.type === 'drop' || event.type === 'paste');
  }

  ignoreMutation(): boolean { return true; }

  private async upload(): Promise<void> {
    if (!this.view.editable || this.destroyed || this.uploading || !this.options.uploadImage) return;
    const pos = posOf(this.getPos);
    if (pos == null) return;
    const operation = ++this.operationGeneration;
    const generation = this.imageGeneration;
    this.uploading = true;
    this.dom.dataset.uploading = 'true';
    this.syncEditable();
    try {
      const read = this.options.readImage;
      if (!read) return;
      const file = await read(this.currentNode, this.view, pos);
      if (this.destroyed || operation !== this.operationGeneration || posOf(this.getPos) !== pos || generation !== this.imageGeneration) return;
      const result = await this.options.uploadImage({ ...file, node: this.currentNode, view: this.view, pos, generation });
      const src = outcomeUrl(result);
      if (!src || !validImageUrl(src) || this.destroyed || operation !== this.operationGeneration || posOf(this.getPos) !== pos) return;
      updateImageAttrs(this.view, pos, { src, ...(typeof result === 'object' && result ? result : {}) });
    } catch (error) {
      if (!this.destroyed && operation === this.operationGeneration) this.options.onError?.(error, 'upload');
    } finally {
      if (!this.destroyed && operation === this.operationGeneration) {
        this.uploading = false;
        delete this.dom.dataset.uploading;
        this.syncEditable();
      }
    }
  }

  private remove(): void {
    if (!this.view.editable || this.destroyed) return;
    const pos = posOf(this.getPos);
    if (pos == null) return;
    this.operationGeneration++;
    this.view.dispatch(this.view.state.tr.delete(pos, pos + this.currentNode.nodeSize));
    this.view.focus();
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.imageGeneration++;
    this.operationGeneration++;
    unobserveRender(this.dom);
    this.listeners.abort();
    this.dom.replaceChildren();
  }
}

/**
 * Image integration plugin.  This is deliberately independent of the shell:
 * app.ts can route files to its existing imagehost/local-save orchestration
 * without teaching this NodeView about IPC or filesystem paths.
 */
export function imageNodeViewPlugin(options: ImageNodeViewOptions = {}): Plugin {
  const mounted = new WeakMap<EditorView, Set<ImageNodeView>>();
  const instancesOf = (view: EditorView): Set<ImageNodeView> => {
    let set = mounted.get(view);
    if (!set) {
      set = new Set<ImageNodeView>();
      mounted.set(view, set);
    }
    return set;
  };
  return new Plugin({
    props: {
      nodeViews: {
        image: (node, view, getPos) => {
          const instance = new ImageNodeView(node, view, getPos, options);
          const set = instancesOf(view);
          set.add(instance);
          return {
            dom: instance.dom,
            update: (next: ProseMirrorNode) => instance.update(next),
            selectNode: () => instance.selectNode(),
            deselectNode: () => instance.deselectNode(),
            stopEvent: (event: Event) => instance.stopEvent(event),
            ignoreMutation: () => true,
            destroy: () => {
              const current = mounted.get(view);
              current?.delete(instance);
              if (current?.size === 0) mounted.delete(view);
              instance.destroy();
            },
          };
        },
      },
      handlePaste(view, event) {
        if (!view.editable || !options.onPasteImages) return false;
        const file = event.clipboardData ? clipboardImageOf(event.clipboardData) : null;
        if (!file) return false;
        const files = [...(event.clipboardData?.files ?? [])].filter(item => item.type.startsWith('image/'));
        const accepted = files.length ? files : [file];
        const plan = imageIngestPlan(options.imageHost ?? { enabled: false });
        if (plan === 'none') return false;
        const pos = view.state.selection instanceof NodeSelection ? view.state.selection.from : undefined;
        void Promise.resolve(options.onPasteImages(accepted, view, pos)).catch(error => options.onError?.(error, 'paste'));
        return true;
      },
      handleDrop(view, event) {
        const transfer = event.dataTransfer;
        if (!view.editable || !options.onDropImages || !transfer || !allItemsImages(transfer)) return false;
        const files = [...transfer.files];
        const pos = view.posAtCoords({ left: event.clientX, top: event.clientY })?.pos;
        void Promise.resolve(options.onDropImages(files, view, pos, event)).catch(error => options.onError?.(error, 'drop'));
        return true;
      },
    },
    view(editorView) {
      // 逐实例同步（可编辑状态 + 远程图策略）只在两者的组合真的变化时才做：视图每次更新都遍历全部图片实例，
      // 图片多的文档每敲一键都要对每张图做一轮 DOM 写入。策略读取的是活取值，设置变化后在下一次更新即生效（语义不变）。
      let key = '';
      const sync = (): void => {
        const next = `${editorView.editable}|${remoteImagesAllowed(options)}`;
        if (next === key) return;
        key = next;
        for (const instance of mounted.get(editorView) ?? []) {
          instance.syncEditable();
          instance.syncRemotePolicy();
        }
      };
      sync();
      return {
        update: sync,
        destroy() {
          if (isReconfiguring(editorView)) return;
          mounted.delete(editorView);
        },
      };
    },
  });
}
