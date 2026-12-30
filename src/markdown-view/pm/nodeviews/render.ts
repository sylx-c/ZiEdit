// pm/nodeviews/render.ts — MathJax / Mermaid ProseMirror NodeViews.
// The PM atom is the only durable source. Rendering is an asynchronous projection;
// source edits dispatch a synchronous PM transaction before a new render is requested.
import type { Node as ProseMirrorNode } from 'prosemirror-model';
import { NodeSelection, Plugin, PluginKey, type Transaction } from 'prosemirror-state';
import type { EditorView, NodeView, NodeViewConstructor } from 'prosemirror-view';
import { renderErrorText, t } from '../../../common/i18n';
import { userScrolledRecently } from '../../../common/user-scroll';
import type { RenderBlock } from '../../render-model';
import type { RenderContext, RenderResult } from '../../render-service';
import { batchDomWrite } from '../dom-batch';
import { blockPresented } from '../window/delivery-guard';
import { isWholeDocumentPresentation } from '../window/window-plugin';

type RenderServiceModule = typeof import('../../render-service');
let renderServiceMod: RenderServiceModule | null = null;
let renderServiceLoading: Promise<RenderServiceModule> | null = null;
let deferredMathWorkerEnabled: boolean | undefined;

/** 所有活动 RenderNodeView 共享的单一主题订阅集合（由 render-service 唯一 MutationObserver 驱动）。 */
const themeSubscribers = new Set<RenderNodeView>();
let unsubscribeSharedTheme: (() => void) | null = null;

function bindSharedThemeObserver(): void {
  if (unsubscribeSharedTheme || !themeSubscribers.size || !renderServiceMod) return;
  unsubscribeSharedTheme = renderServiceMod.onThemeToneChange(() => {
    for (const view of [...themeSubscribers]) view.handleThemeChange();
  });
}

function subscribeTheme(instance: RenderNodeView): void {
  themeSubscribers.add(instance);
  bindSharedThemeObserver();
}

function unsubscribeTheme(instance: RenderNodeView): void {
  themeSubscribers.delete(instance);
  if (!themeSubscribers.size && unsubscribeSharedTheme) {
    unsubscribeSharedTheme();
    unsubscribeSharedTheme = null;
  }
}

/** 按 EditorView 实例隔离的在役渲染节点视图表。 */
const editorRenderViews = new WeakMap<EditorView, Set<RenderNodeView>>();

function registerRenderView(view: EditorView, instance: RenderNodeView): void {
  let set = editorRenderViews.get(view);
  if (!set) {
    set = new Set();
    editorRenderViews.set(view, set);
  }
  set.add(instance);
}

function unregisterRenderView(view: EditorView, instance: RenderNodeView): void {
  const set = editorRenderViews.get(view);
  if (!set) return;
  set.delete(instance);
  if (!set.size) editorRenderViews.delete(view);
}

/** 含交叉引用 / 编号 / 宏定义的数学节点特征（与 render-service 整批语义对齐）。 */
const MATH_CROSS_REF_FEATURE = /\\(?:label|tag|eqref|ref)\s*\*?\s*\{|\\begin\{(?:equation|align|gather|multline|flalign|alignat)\*?\}|\\(?:newcommand|renewcommand|providecommand|def|DeclareMathOperator)\b/;

function isCrossRefMathNode(node: ProseMirrorNode | null | undefined): boolean {
  if (!node) return false;
  const name = node.type.name;
  if (name !== 'math_block' && name !== 'math_inline') return false;
  return MATH_CROSS_REF_FEATURE.test(String(node.attrs.source ?? ''));
}

function rangeHasCrossRefMath(doc: ProseMirrorNode, from: number, to: number): boolean {
  const size = doc.content.size;
  const start = Math.max(0, Math.min(from, size));
  const end = Math.max(start, Math.min(to, size));
  let found = false;
  doc.nodesBetween(start, end, node => {
    if (found) return false;
    if (isCrossRefMathNode(node)) { found = true; return false; }
    return true;
  });
  return found;
}

/**
 * 判断一次事务是否触及了含 \label / \tag / \eqref / \ref（或编号环境 / 宏定义）的数学节点。
 * 普通正文打字仅检查当前单步变更区间，O(1) 返回 false，不遍历文档内其它公式节点。
 */
function transactionTouchesCrossRefMath(tr: Transaction, oldDoc: ProseMirrorNode, newDoc: ProseMirrorNode): boolean {
  if (!tr.docChanged) return false;
  for (const step of tr.steps) {
    const pos = (step as { pos?: unknown }).pos;
    if (typeof pos === 'number') {
      if (isCrossRefMathNode(oldDoc.nodeAt(pos)) || isCrossRefMathNode(newDoc.nodeAt(pos))) return true;
    }
    let touched = false;
    step.getMap().forEach((oldStart, oldEnd, newStart, newEnd) => {
      if (touched) return;
      if (oldEnd > oldStart && rangeHasCrossRefMath(oldDoc, oldStart, oldEnd)) { touched = true; return; }
      if (newEnd > newStart && rangeHasCrossRefMath(newDoc, newStart, newEnd)) touched = true;
    });
    if (touched) return true;
  }
  return false;
}

interface RenderPluginState {
  crossRefGeneration: number;
}

const renderPluginKey = new PluginKey<RenderPluginState>('mdRenderNodeViews');

/** 返回已加载的渲染服务模块；常规不含公式/图表的文档永不触发加载，返回 null。 */
export function loadedRenderService(): RenderServiceModule | null {
  return renderServiceMod;
}

/** 首次挂载公式或图表 NodeView 时按需加载 render-service，失败后清空缓存以允许重试。 */
export function ensureRenderService(): Promise<RenderServiceModule> {
  if (renderServiceMod) return Promise.resolve(renderServiceMod);
  if (!renderServiceLoading) {
    renderServiceLoading = import('../../render-service')
      .then(mod => {
        renderServiceMod = mod;
        if (deferredMathWorkerEnabled !== undefined) mod.setMathWorkerEnabled(deferredMathWorkerEnabled);
        bindSharedThemeObserver();
        return mod;
      })
      .catch(error => {
        renderServiceLoading = null;
        throw error;
      });
  }
  return renderServiceLoading;
}

/** 记录或立即同步公式 Worker 开关，避免在未加载 render-service 时提前拉包。 */
export function setDeferredMathWorkerEnabled(enabled: boolean): void {
  deferredMathWorkerEnabled = enabled;
  renderServiceMod?.setMathWorkerEnabled(enabled);
}

export type RenderNodeKind = 'math_block' | 'math_inline' | 'mermaid_block';

export interface RenderNodeViewOptions {
  /** Injectable in tests; production uses the shared offline render-service. */
  render?(block: RenderBlock, context: RenderContext, dark: boolean): Promise<RenderResult>;
  /** Injectable clock/theme source for embedders that do not expose data-tone. */
  isDark?(): boolean;
}

const kindFor = (node: ProseMirrorNode): RenderNodeKind | null => {
  if (node.type.name === 'math_block') return 'math_block';
  if (node.type.name === 'math_inline') return 'math_inline';
  if (node.type.name === 'mermaid_block') return 'mermaid_block';
  return null;
};

const blockFor = (node: ProseMirrorNode, position: number): RenderBlock => ({
  kind: node.type.name === 'mermaid_block' ? 'mermaid' : 'math',
  source: String(node.attrs.source ?? ''),
  display: node.type.name !== 'math_inline' || node.attrs.display === true,
  from: position,
  to: position + node.nodeSize,
});

const defaultDark = (): boolean => document.documentElement.dataset.tone === 'dark';

/**
 * 按文档世代缓存的全文渲染块上下文：一次遍历同时收集公式与图表块，避免先挂载图表时缓存出空公式上下文导致
 * 整篇 `\newcommand` / `\label` / `\ref` 与跨块编号失效；文档一变即换新 doc 对象，WeakMap 自然失效。
 */
const documentContexts = new WeakMap<ProseMirrorNode, RenderContext>();
function documentRenderContext(view: EditorView, service: RenderServiceModule): RenderContext {
  const doc = view.state.doc;
  const cached = documentContexts.get(doc);
  if (cached) return cached;
  const blocks: RenderBlock[] = [];
  doc.descendants((node, position) => {
    const name = node.type.name;
    if (name === 'math_block' || name === 'math_inline' || name === 'mermaid_block') blocks.push(blockFor(node, position));
    return true;
  });
  const context = service.createRenderContext(blocks);
  documentContexts.set(doc, context);
  return context;
}

/** 读者停手多久之后图表才开排（px 无关，ms）：两笔滚轮之间输入队列是空的，「没有待处理输入」挡不住图表趁隙开排。 */
export const QUIET_AFTER_SCROLL_MS = 200;
export const QUIET_POLL_MS = 60;
/** 输入法组字期间推迟图表排版的轮询间隔（ms）。 */
export const COMPOSITION_RENDER_DELAY_MS = 120;
/**
 * 编辑源码时的实时预览防抖（ms）：每敲一键源码就同步进文档，预览不必每一版都排——公式排版快、图表慢，各取一档。
 */
export const LIVE_RENDER_DELAY_MS: Readonly<Record<'math' | 'mermaid', number>> = { math: 150, mermaid: 250 };

/**
 * 视口惰性渲染：渲染请求只在节点接近视口时才发出。render-service 的公式队列按「队列里只有可见公式」设计；
 * PM 创建视图时会为每个公式 / 图表节点实例化一个 NodeView，挂载即请求等于把整篇公式一次排进队列——
 * dense-2m（约 2,700 个块级公式）在冷矩阵首跑里造成两次约 50 秒的主线程长任务（实测）。
 * 已有缓存的结果不经此门，同步直出。无布局引擎的环境（jsdom）没有 IntersectionObserver，退回立即渲染。
 */
const LAZY_MARGIN = '1200px 0px';
/** 等视口的异步内容：渲染节点，以及整篇呈现大文档时按视口惰性的图片（见 image.ts）。 */
const LAZY_SELECTOR = '.md-render-node,[data-image-node]';
type Attempt = () => void;
const lazyAttempts = new WeakMap<Element, Attempt>();
let lazyObserver: IntersectionObserver | undefined;
/** 目标接近视口（上下各 LAZY_MARGIN）时执行一次 attempt；没有相交观察器的环境返回 false，调用方退回立即执行。 */
export function observeForRender(target: Element, attempt: Attempt): boolean {
  if (typeof IntersectionObserver === 'undefined') return false;
  lazyAttempts.set(target, attempt);
  if (!lazyObserver) {
    lazyObserver = new IntersectionObserver(entries => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        const pending = lazyAttempts.get(entry.target);
        lazyAttempts.delete(entry.target);
        lazyObserver?.unobserve(entry.target);
        pending?.();
      }
    }, { rootMargin: LAZY_MARGIN });
  }
  lazyObserver.observe(target);
  return true;
}
export function unobserveRender(target: Element): void {
  lazyAttempts.delete(target);
  lazyObserver?.unobserve(target);
}

/**
 * 视口窗口要把一块留到它的惰性内容出图（见 BlockWindow.holdUnsettled）：不再等视口，立刻发出这一块里还没开始的渲染请求
 * 与图片加载。返回发出多少条。
 */
export function startLazyRenders(root: Element): number {
  const observer = lazyObserver;
  if (!observer) return 0;
  let started = 0;
  const start = (target: Element): void => {
    const attempt = lazyAttempts.get(target);
    if (!attempt) return;
    lazyAttempts.delete(target);
    observer.unobserve(target);
    started++;
    attempt();
  };
  // 顶层公式 / 图表块的根元素自己就是渲染节点：只搜后代会漏掉它（留块时「立刻发出渲染请求」对它们从未生效）
  if (root.matches(LAZY_SELECTOR)) start(root);
  for (const target of root.querySelectorAll(LAZY_SELECTOR)) start(target);
  return started;
}

/**
 * A render atom has no contentDOM. In WYSIWYG mode clicking the projection opens
 * a source editor; every input is synchronously mapped to PM. Async render
 * deliveries are accepted only for the current generation/signature and owner.
 *
 * 块级公式与图表：源码框在编辑框位置，预览留在它下方并随输入实时更新（防抖）。行内公式：源码框是一张锚定在
 * 公式下方的浮动小卡（不占行内排版，不撑高所在段落），公式本身照常留在原位实时更新。
 * 编辑期间渲染出错时，预览区留着上一次的成图，错误只在源码框下方的提示条里报告（不闪断）；收起编辑框后
 * 预览区才按常态呈现错误（源码与错误文案）。
 */
export class RenderNodeView implements NodeView {
  readonly dom: HTMLElement;
  private readonly preview: HTMLElement;
  private readonly sourceEditor: HTMLTextAreaElement;
  /** 编辑态的错误提示条（源码框下方）。 */
  private readonly issue: HTMLElement;
  /** 行内公式的浮动编辑卡；块级节点没有。 */
  private readonly card: HTMLElement | null;
  private readonly listeners = new AbortController();
  private readonly renderFn: RenderNodeViewOptions['render'];
  private readonly kind: RenderNodeKind;
  private readonly isDark: NonNullable<RenderNodeViewOptions['isDark']>;
  private renderGeneration = 0;
  private destroyed = false;
  private updating = false;
  private editing = false;
  private signature = '';
  /** 预览区此刻显示的是成图（编辑态的下一次渲染到来之前留着它，不退回源码占位）。 */
  private shown = false;
  /** 编辑态最近一次渲染出错：预览区里还是上一次的成图，收起编辑框时要按常态重新呈现。 */
  private failed = false;
  /** 最近一次失败的错误文案（收起编辑框时据此把预览区改成常态的错误呈现，不必再排一次）。 */
  private failure: string | null = null;
  /** 编辑态实时预览的防抖定时器。 */
  private liveTimer: ReturnType<typeof setTimeout> | undefined;
  /** 输入法组合期间推迟图表排版的定时器。 */
  private composingTimer: ReturnType<typeof setTimeout> | undefined;
  /** 源码编辑器里正在用输入法组字（compositionstart → compositionend，见构造器）。 */
  private sourceComposing = false;
  /** 读者正在滚动时推迟图表排版的定时器。 */
  private quietTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(
    public node: ProseMirrorNode,
    readonly view: EditorView,
    readonly getPos: () => number | undefined,
    options: RenderNodeViewOptions = {},
  ) {
    const kind = kindFor(node);
    if (!kind) throw new Error(`Unsupported render node: ${node.type.name}`);
    this.kind = kind;
    registerRenderView(view, this);
    this.renderFn = options.render;
    this.isDark = options.isDark ?? defaultDark;
    const document = view.dom.ownerDocument;
    const inline = kind === 'math_inline';

    this.dom = document.createElement(inline ? 'span' : 'div');
    this.dom.className = 'md-render-node';
    this.dom.dataset.renderKind = kind === 'mermaid_block' ? 'mermaid' : 'math';
    this.dom.dataset.renderDisplay = inline ? '0' : '1';
    this.dom.contentEditable = 'false';

    this.preview = document.createElement(inline ? 'span' : 'div');
    this.preview.className = 'md-render-preview';
    this.preview.tabIndex = 0;
    this.preview.setAttribute('aria-live', 'polite');
    this.preview.addEventListener('click', () => this.openEditor(), { signal: this.listeners.signal });
    this.preview.addEventListener('keydown', event => {
      if (event.key === 'Enter' || event.key === ' ') {
        if (this.view.editable) { event.preventDefault(); this.openEditor(); }
      }
    }, { signal: this.listeners.signal });

    this.issue = document.createElement(inline ? 'span' : 'div');
    this.issue.className = 'md-render-issue';
    this.issue.setAttribute('role', 'status');
    this.issue.hidden = true;

    this.sourceEditor = document.createElement('textarea');
    this.sourceEditor.className = 'md-render-source';
    this.sourceEditor.spellcheck = false;
    this.sourceEditor.hidden = true;
    this.sourceEditor.value = String(node.attrs.source ?? '');
    this.sourceEditor.setAttribute('aria-label', t(kind === 'mermaid_block' ? 'md.sourceMermaid' : 'md.sourceMath'));
    this.sourceEditor.addEventListener('input', () => this.commitSource(), { signal: this.listeners.signal });
    if (inline) {
      // 行内公式不允许换行：按回车直接收起编辑卡（不插入会破坏 $...$ 定界符的字面换行）
      this.sourceEditor.addEventListener('keydown', event => {
        if (event.key === 'Enter' && !event.isComposing) {
          event.preventDefault();
          this.closeEditor();
          this.view.focus();
        }
      }, { signal: this.listeners.signal });
    }
    // 源码编辑器里的输入法组字：落在节点里的事件被 stopEvent 拦下，ProseMirror 的 view.composing 不会置位——节点自己记。
    // 不记的话，组字期间每次 input 都会立刻在主线程排一张图（上百毫秒）。
    this.sourceEditor.addEventListener('compositionstart', () => { this.sourceComposing = true; }, { signal: this.listeners.signal });
    this.sourceEditor.addEventListener('compositionend', () => {
      this.sourceComposing = false;
      // 组字期间推迟的排版：组合结束（内核空闲）后补排一次
      if (this.composingTimer !== undefined) { clearTimeout(this.composingTimer); this.composingTimer = undefined; this.render(); }
    }, { signal: this.listeners.signal });
    this.sourceEditor.addEventListener('blur', event => {
      const next = event.relatedTarget as Node | null;
      if (!next || !this.dom.contains(next)) this.closeEditor();
    }, { signal: this.listeners.signal });

    if (inline) {
      this.card = document.createElement('span');
      this.card.className = 'md-math-card';
      this.card.hidden = true;
      this.card.append(this.sourceEditor, this.issue);
      this.dom.append(this.preview, this.card);
    } else {
      this.card = null;
      this.dom.append(this.sourceEditor, this.issue, this.preview);
    }
    subscribeTheme(this);
    this.scheduleRender();
    this.syncEditable();
  }

  private currentPosition(): number | undefined {
    if (this.destroyed) return undefined;
    try { return this.getPos(); } catch { return undefined; }
  }

  private dark(): boolean { return !!this.isDark(); }

  private makeSignature(block: RenderBlock, context: RenderContext): string {
    return JSON.stringify([block.kind, block.source, block.display, this.dark(), block.kind === 'math' ? context.mathDigest : '']);
  }

  private live(generation: number, signature: string): boolean {
    return !this.destroyed && generation === this.renderGeneration && signature === this.signature
      && this.dom.isConnected !== false && this.dom.contains(this.preview) && this.currentPosition() !== undefined
      // 块已离开视口窗口（PM 销毁视图、摘下 DOM）时迟到的结果不写入
      && blockPresented(this.view, this.dom);
  }

  /** 加载态的源码占位与预留高度（滚动锚，承接旧阅读面「停稳不弹」）：同一内容上次成图的高度优先——切标签 /
   *  切形态重挂时公式与图表不再先塌后弹，下方阅读位置不跳；首次渲染按源码行数估计（1 行 ≈ 一条行式）。 */
  private hold(block: RenderBlock, context: RenderContext | null, state: 'pending' | 'loading'): HTMLElement | null {
    this.preview.dataset.renderState = state;
    // 编辑态而预览区里已是成图：下一次结果到达之前留着它（不退回源码占位），出错也只在提示条里报告
    if (state === 'loading' && this.editing && this.shown) return null;
    this.shown = false;
    const source = this.view.dom.ownerDocument.createElement('code');
    source.textContent = block.source;
    this.preview.replaceChildren(source);
    const remembered = context && renderServiceMod ? renderServiceMod.rememberedRenderHeight(block, context) : 0;
    this.preview.style.minHeight = remembered ? `${remembered}px` : block.display ? `${Math.max(1, block.source.split('\n').length) * 1.6}em` : '';
    return source;
  }

  private showIssue(message: string): void {
    this.issue.textContent = message;
    this.issue.hidden = false;
    this.dom.classList.add('has-issue');
  }

  private hideIssue(): void {
    this.issue.hidden = true;
    this.issue.textContent = '';
    this.dom.classList.remove('has-issue');
  }

  /** 编辑态的实时预览：按键停下片刻再排（公式与图表各一档）；定时器在途时以最新源码为准，只排最后一次。 */
  private scheduleLiveRender(): void {
    clearTimeout(this.liveTimer);
    this.liveTimer = setTimeout(() => { this.liveTimer = undefined; this.render(); }, this.node.type.name === 'mermaid_block' ? LIVE_RENDER_DELAY_MS.mermaid : LIVE_RENDER_DELAY_MS.math);
  }

  /**
   * 挂载与主题变化共用：命中缓存直接出图，否则等节点接近视口再请求。
   * 例外是「整篇呈现一个本该窗口化的文档」（窗口开关关着或在做对照）：成片缓存命中的结果也在挂载时同时直出——
   * dense 语料真机实测 1,100 条一起出图，渲染进程 0.6 → 1.2GB，回写积压二十多秒。这种呈现下缓存命中同样保留预留高度、
   * 等节点接近视口（或留块 / 显式预热）再出图；窗口化呈现里页面中只有视口附近的块，直出没有这个问题，照旧。
   */
  private scheduleRender(): void {
    if (this.destroyed) return;
    const block = blockFor(this.node, this.currentPosition() ?? 0);
    const service = renderServiceMod;
    if (service) {
      const context = documentRenderContext(this.view, service);
      if (service.cachedRender(block, context, this.dark()) && !isWholeDocumentPresentation(this.view)) { this.render(); return; }
      ++this.renderGeneration; // 此前在途的结果作废
      this.hold(block, context, 'pending');
    } else {
      ++this.renderGeneration;
      this.hold(block, null, 'pending');
    }
    if (!observeForRender(this.dom, () => this.render())) this.render();
  }

  private render(): void {
    if (this.destroyed) return;
    const service = renderServiceMod;
    if (!service) {
      const generation = ++this.renderGeneration;
      const block = blockFor(this.node, this.currentPosition() ?? 0);
      this.hold(block, null, 'loading');
      void ensureRenderService().then(() => {
        if (!this.destroyed && generation === this.renderGeneration) this.render();
      }, (error: unknown) => {
        if (!this.destroyed && generation === this.renderGeneration) {
          const kind = block.kind === 'math' ? 'math' : 'diagram';
          this.presentError(renderErrorText(kind, error instanceof Error ? error.message : String(error)));
        }
      });
      return;
    }
    const position = this.currentPosition() ?? 0;
    const block = blockFor(this.node, position);
    const context = documentRenderContext(this.view, service);
    const diagram = this.node.type.name === 'mermaid_block';
    // 图表在主线程排版、一张要上百毫秒：输入法组合期间不开始（正文里组字看 view.composing，源码编辑器里组字看节点自己记的），等组合结束（内核空闲）再排
    if (diagram && (this.view.composing || this.sourceComposing)) {
      clearTimeout(this.composingTimer);
      this.composingTimer = setTimeout(() => this.render(), COMPOSITION_RENDER_DELAY_MS);
      return;
    }
    if (diagram && !this.editing && this.scrolledRecently() && !service.cachedRender(block, context, this.dark())) {
      clearTimeout(this.quietTimer);
      this.quietTimer = setTimeout(() => this.render(), QUIET_POLL_MS);
      return;
    }
    unobserveRender(this.dom); // 已经确定要渲染（可见、缓存命中或正在编辑），不再等视口
    const signature = this.makeSignature(block, context);
    const generation = ++this.renderGeneration;
    this.signature = signature;
    const source = this.hold(block, context, 'loading'); // 失败时与错误文案一起保留的源码占位；编辑态留着成图时为 null
    const kind = block.kind === 'math' ? 'math' : 'diagram';
    // 成图 / 失败的 DOM 交付交给合并器：大文档里逐个回写会让每个节点都触发一次强制布局（见 dom-batch.ts）。
    // 世代与签名在真正回写时再核一次（live()），排队期间节点可能已被销毁或改写。
    const settle = (apply: () => void): void => batchDomWrite(this.view, () => {
      if (!this.live(generation, signature)) return;
      apply();
    });
    const fail = (message: string): void => {
      this.failed = true;
      this.failure = message;
      if (!source && this.editing && this.shown) { this.showIssue(message); return; } // 编辑态：预览区留着上一次的成图，错误只在提示条里
      // 若源码框在渲染途中已关掉，此刻不是编辑态：错误落到预览区，不能留一张过期的成图
      this.presentError(message);
    };
    const renderCall = this.renderFn ?? service.requestRender;
    void renderCall(block, context, this.dark()).then(result => settle(() => {
      if (result.error !== undefined) fail(renderErrorText(kind, result.error));
      else {
        this.failed = false;
        this.failure = null;
        this.shown = true;
        this.hideIssue();
        service.applyRenderHtml(this.preview, block, result.html);
      }
      this.preview.dataset.renderDone = '1';
      this.preview.style.minHeight = '';
      const height = this.preview.getBoundingClientRect().height;
      if (result.error === undefined && height > 0) service.rememberRenderHeight(block, context, height);
    }), (error: unknown) => settle(() => {
      fail(renderErrorText(kind, error instanceof Error ? error.message : String(error)));
      this.preview.dataset.renderDone = '1';
      this.preview.style.minHeight = '';
    }));
  }

  /** 这个节点所在阅读面的滚动容器里，读者最近是否在滚动（用户意图由阅读面登记，见 common/user-scroll）。 */
  private scrolledRecently(): boolean {
    const scroller = this.view.dom.closest('.md-pm-scroll');
    return !!scroller && userScrolledRecently(scroller, QUIET_AFTER_SCROLL_MS);
  }

  /** 文档变化（任一同类块增删改）后含整篇顺序的摘要随之失效：跨块编号 / 引用 / 宏与导出保持一致，相关块照常重排。
   *  正在编辑源码的节点不插手（实时预览按自己的防抖走；收起时 closeEditor 会重排）。 */
  refreshForDocChange(): void {
    if (this.destroyed || this.editing) return;
    const block = blockFor(this.node, this.currentPosition() ?? 0);
    if (renderServiceMod && this.makeSignature(block, documentRenderContext(this.view, renderServiceMod)) === this.signature) return;
    // 仍在等视口的保持 pending 占位（重新走惰性门），已出图 / 加载中的按新摘要立即重排
    if (this.preview.dataset.renderState === 'pending') this.scheduleRender(); else this.render();
  }

  /** 是否属于数学公式节点（仅数学节点参与公式交叉引用刷新）。 */
  isMath(): boolean { return this.kind !== 'mermaid_block'; }

  /** 由进程级单一主题观察器回调触发。 */
  handleThemeChange(): void { this.rerenderIfLive(); }

  private rerenderIfLive(): void {
    if (this.destroyed) return;
    // 已出图的节点就在读者眼前，直接按新主题重渲；仍在等视口的继续等（缓存未命中时不会先退回源码）
    const state = this.preview.dataset.renderState;
    if (state === 'ready' || state === 'error' || state === 'loading') this.render();
    else this.scheduleRender();
  }

  private openEditor(): void {
    if (this.destroyed || !this.view.editable) return;
    this.editing = true;
    this.dom.classList.add('is-editing');
    this.sourceEditor.hidden = false;
    this.sourceEditor.readOnly = false;
    this.sourceEditor.value = String(this.node.attrs.source ?? '');
    if (this.card) { this.card.hidden = false; this.placeCard(); }
    this.sourceEditor.focus();
    this.sourceEditor.setSelectionRange(this.sourceEditor.value.length, this.sourceEditor.value.length);
  }

  /** 行内公式的编辑卡不超出阅读栏右缘：按公式到栏右缘的剩余宽度定卡宽；公式贴着右缘时整张卡向左挪。 */
  private placeCard(): void {
    const card = this.card;
    const scroller = this.dom.closest<HTMLElement>('.md-pm-scroll');
    if (!card || !scroller) return;
    const room = scroller.getBoundingClientRect().right - this.dom.getBoundingClientRect().left - 12;
    const width = Math.max(180, Math.min(360, room));
    card.style.width = `${width}px`;
    card.style.left = `${Math.min(0, room - width)}px`;
  }

  private closeEditor(): void {
    if (!this.editing) return;
    this.editing = false;
    this.dom.classList.remove('is-editing');
    this.sourceEditor.hidden = true;
    if (this.card) this.card.hidden = true;
    this.hideIssue();
    // 编辑期间压下的重排立即补上；收起后预览区按常态呈现（出错时显示源码与错误文案，不再留着上一次的成图）
    if (this.liveTimer !== undefined) { clearTimeout(this.liveTimer); this.liveTimer = undefined; this.render(); }
    else if (this.failed && this.failure !== null) this.presentError(this.failure);
  }

  /** 预览区按常态呈现错误：源码占位与错误文案（编辑期间留着的上一次成图到此让位）。 */
  private presentError(message: string): void {
    const source = this.view.dom.ownerDocument.createElement('code');
    source.textContent = String(this.node.attrs.source ?? '');
    const element = this.view.dom.ownerDocument.createElement('span');
    element.className = 'md-render-error';
    element.textContent = message;
    this.preview.replaceChildren(source, element);
    this.preview.dataset.renderState = 'error';
    this.shown = false;
  }

  private commitSource(): void {
    if (this.destroyed || this.updating || !this.view.editable) return;
    const position = this.currentPosition();
    if (position == null) return;
    let value = this.sourceEditor.value;
    if (this.kind === 'math_inline' && /[\r\n]/.test(value)) {
      value = value.replace(/[\r\n]+/g, ' ');
      this.sourceEditor.value = value;
    }
    if (value === String(this.node.attrs.source ?? '')) return;
    this.updating = true;
    try {
      this.view.dispatch(this.view.state.tr.setNodeMarkup(position, undefined, {
        ...this.node.attrs,
        source: value,
      }));
    } finally {
      this.updating = false;
    }
  }

  syncEditable(): void {
    const editable = !this.destroyed && this.view.editable;
    this.dom.dataset.editable = String(editable);
    this.dom.classList.toggle('is-readonly', !editable);
    this.sourceEditor.readOnly = !editable;
    if (!editable) this.closeEditor();
  }

  update(node: ProseMirrorNode): boolean {
    const kind = kindFor(node);
    if (this.destroyed || !kind || kind !== kindFor(this.node)) return false;
    const sourceChanged = String(node.attrs.source ?? '') !== String(this.node.attrs.source ?? '')
      || !!node.attrs.display !== !!this.node.attrs.display;
    this.node = node;
    if (!this.editing && this.sourceEditor.value !== String(node.attrs.source ?? '')) {
      this.sourceEditor.value = String(node.attrs.source ?? '');
    }
    this.syncEditable();
    if (!sourceChanged) return true;
    // 编辑中：预览防抖后实时更新；其余来源的源码变化（撤销、粘贴、程序改写）立即重排
    if (this.editing) this.scheduleLiveRender(); else this.render();
    return true;
  }

  stopEvent(event: Event): boolean {
    const target = event.target as Node | null;
    if (!target || !this.dom.contains(target)) return false;
    if (event.type === 'keydown') {
      const keyEvent = event as KeyboardEvent;
      const key = keyEvent.key.toLowerCase();
      if ((keyEvent.ctrlKey || keyEvent.metaKey) && (key === 's' || key === 'z' || key === 'y')) return false;
      // 整块选中时的删除 / 方向键 / 回车交给外层：可撤销删除与文首 / 文末逃逸由外层键位承载（源码编辑器没打开时）
      const { selection } = this.view.state;
      if (!this.editing && selection instanceof NodeSelection && selection.from === this.getPos()
          && ['backspace', 'delete', 'enter', 'arrowup', 'arrowdown', 'arrowleft', 'arrowright'].includes(key)) return false;
    }
    return true;
  }

  ignoreMutation(mutation: import('prosemirror-view').ViewMutationRecord): boolean {
    return this.dom.contains(mutation.target as Node);
  }

  destroy(): void {
    unregisterRenderView(this.view, this);
    unsubscribeTheme(this);
    clearTimeout(this.composingTimer);
    clearTimeout(this.quietTimer);
    clearTimeout(this.liveTimer);
    if (this.destroyed) return;
    this.destroyed = true;
    ++this.renderGeneration;
    unobserveRender(this.dom);
    this.listeners.abort();
    this.dom.replaceChildren();
  }
}

export function createRenderNodeView(options: RenderNodeViewOptions = {}): NodeViewConstructor {
  return (node, view, getPos) => new RenderNodeView(node, view, getPos, options);
}

/** Install all three render atom NodeViews; callers may append this plugin to their PM list. */
export function renderNodeViewPlugin(options: RenderNodeViewOptions = {}): Plugin {
  return new Plugin<RenderPluginState>({
    key: renderPluginKey,
    state: {
      init: () => ({ crossRefGeneration: 0 }),
      apply(tr, value, oldState, newState) {
        if (!tr.docChanged) return value;
        if (!transactionTouchesCrossRefMath(tr, oldState.doc, newState.doc)) return value;
        return { crossRefGeneration: value.crossRefGeneration + 1 };
      },
    },
    props: {
      nodeViews: {
        math_block: createRenderNodeView(options),
        math_inline: createRenderNodeView(options),
        mermaid_block: createRenderNodeView(options),
      },
    },
    view(editorView) {
      let editable = editorView.editable;
      let crossRefGeneration = renderPluginKey.getState(editorView.state)?.crossRefGeneration ?? 0;
      // 只有可编辑状态或含交叉引用的数学节点真的变化时才遍历本 EditorView 下的节点视图；普通正文打字为 O(1) 空操作。
      return {
        update: () => {
          const views = editorRenderViews.get(editorView);
          if (editorView.editable !== editable) {
            editable = editorView.editable;
            editorView.dom.querySelectorAll<HTMLElement>('.md-render-node').forEach(node => {
              node.dataset.editable = String(editable);
              node.classList.toggle('is-readonly', !editable);
            });
            // 源码编辑框开着时切到只读：只翻 DOM 属性关不掉它，要逐个通知本视图内的节点视图收起编辑框
            if (views) {
              for (const instance of views) instance.syncEditable();
            }
          }
          const nextGeneration = renderPluginKey.getState(editorView.state)?.crossRefGeneration ?? 0;
          if (nextGeneration !== crossRefGeneration) {
            crossRefGeneration = nextGeneration;
            if (views) {
              for (const instance of views) {
                if (instance.isMath()) instance.refreshForDocChange();
              }
            }
          }
        },
      };
    },
  });
}
