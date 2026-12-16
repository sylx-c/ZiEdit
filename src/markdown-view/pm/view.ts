import { deleteSelection } from 'prosemirror-commands';
import { MarkdownKernel, type MarkdownKernelOptions, type MarkdownRenderMode } from './kernel';
import { parseMarkdownSafely, rememberSourceHeadings } from './markdown-parser';
import { writeMarkdown } from './markdown-writer';
import { markdownBasePlugins, markdownEditPlugins, type MarkdownInputOptions } from './input-rules';
import { MarkdownFind, markdownHeadings, sourceHeadings } from './navigation';
import { runMarkdownFormat } from './format';
import { captureProseAnchor, proseAnchorTop, type ProseAnchor } from '../../common/prose-anchor';
import { clamp01 } from '../../common/clamp';
import { readClipboardText, writeClipboardHtml, writeClipboardTextChecked } from '../../common/clipboard';
import { trackUserScroll, userScrollVersion } from '../../common/user-scroll';
import { codeBlockCopyText, createCodeNodeView, deleteCodeBlockAt, revealOffscreenCodeChunks } from './nodeviews/code';
import { createRenderNodeView, loadedRenderService, setDeferredMathWorkerEnabled, startLazyRenders } from './nodeviews/render';
import { ensureEmojiTable, hasEmojiShortcode } from './markdown-rules';
export { ensureEmojiTable, hasEmojiShortcode };
import { __resetImageSizeMemoryForTest as forgetImageSizes } from './nodeviews/image';
import { createCalloutNodeView } from './nodeviews/callout';
import { createDetailsNodeView } from './nodeviews/details';
import { createFrontMatterNodeView } from './nodeviews/front-matter';
import { createTaskItemNodeView } from './nodeviews/task';
import { createTocNodeView } from './nodeviews/toc';
import { classifyLink, isAcceptableLinkAddress, linkActionFor, type LinkTarget } from './links';
import { collapseInlineReveal, InlineRevealController } from './inline-reveal';
import { isRemoteImageUrl } from '../local-image';
import { markdownSchema } from './schema';
import { closeHistory, redoDepth, undoDepth } from 'prosemirror-history';
import { AllSelection, NodeSelection, Selection, TextSelection } from 'prosemirror-state';
import type { Node as ProseMirrorNode } from 'prosemirror-model';
import type { NodeViewConstructor } from 'prosemirror-view';
import { pasteClipboardText, selectionHtml, selectionMarkdown, selectionPlainText } from './clipboard';
import { markdownWordStats, type MarkdownWordStats } from './word-count';
import { insertTable, runTableContextAction, tableMarkdownAt } from './nodeviews/table';
import { setFocusMode, setTypewriterMode } from './writing-modes';
import { t as $t } from '../../common/i18n';
import type { MdFormatCmd } from '../mdformat';
import type { BlockWindow, BlockWindowStats } from './window/block-window';
import { anchorAtBlockPosition, blockPosition, blockPositionForLine } from './window/block-anchor';
import { attachWindowHost, topBlockIndexAt, windowStatePlugin } from './window/window-plugin';
import { isWindowEditingEnabled, isWindowingEnabled, setWindowEditingEnabled, windowEligible } from './window/window-policy';
import { normalizeMathSvg } from '../math-worker/normalize';
import { CHILD_WINDOW_TYPES, TOP_LEVEL_WINDOW_TYPES, windowedNodeViews } from './window/window-nodeview';
import type { MinimapAdapter } from '../../common/rail-surface';
import { createPmRailAdapter } from './rail-adapter';
import './styles.css';

type BlockWindowConstructor = typeof BlockWindow;
let cachedBlockWindowCtor: BlockWindowConstructor | null = null;
let blockWindowLoading: Promise<BlockWindowConstructor> | null = null;

/** 仅当文档达到大文档窗口化门槛时按需加载 BlockWindow 控制器，常规轻量文档零加载。 */
export function preloadBlockWindow(): Promise<BlockWindowConstructor> {
  if (cachedBlockWindowCtor) return Promise.resolve(cachedBlockWindowCtor);
  if (!blockWindowLoading) {
    blockWindowLoading = import('./window/block-window')
      .then(mod => {
        cachedBlockWindowCtor = mod.BlockWindow;
        return mod.BlockWindow;
      })
      .catch(error => {
        blockWindowLoading = null;
        throw error;
      });
  }
  return blockWindowLoading;
}

type StartOptions = Omit<MarkdownKernelOptions, 'doc' | 'write' | 'plugins' | 'window'> & {
  input?: MarkdownInputOptions;
};

/**
 * 两态视图外壳：窗口管的块类型，加上它们自己的 NodeView，真实态原样委托。
 * 自定义 NodeView 的块必须都登记在这里：文档窗口化时直接 props 优先于插件提供的同名构造器，
 * 漏登记的块在窗口里会回落到按 toDOM 的默认呈现（目录成了空容器、复选框与元信息卡片消失），
 * 而不窗口化的小文档却正常——两种呈现必须一致。表格没有独立的 NodeView（对齐经 schema 写进 DOM，工具条是插件），不在此列。
 */
function windowNodeViews(input: MarkdownInputOptions = {}): Record<string, NodeViewConstructor> {
  return windowedNodeViews({
    types: [...TOP_LEVEL_WINDOW_TYPES, ...CHILD_WINDOW_TYPES],
    inner: {
      code_block: createCodeNodeView(input.code), math_block: createRenderNodeView(), mermaid_block: createRenderNodeView(),
      toc: createTocNodeView(), front_matter: createFrontMatterNodeView(), callout: createCalloutNodeView(), details: createDetailsNodeView(), task_item: createTaskItemNodeView(),
    },
  });
}

// ---- 渲染面对壳层的契约（纯类型）----
// 壳层只 import type：首屏静态模块图里不出现 ProseMirror。右键菜单、排版命令与写作模式都经这里定义的形状往来。

/** 排版命令：段落级、行内级与带类型的提示块，源码面与即时渲染面共用同一张命令表。 */
export type MarkdownFormatCommand = MdFormatCmd;

/** 表格右键操作（作用于当前选区所在的单元格 / 行 / 列）。 */
export type MarkdownTableAction =
  | 'alignLeft' | 'alignCenter' | 'alignRight'
  | 'rowAbove' | 'rowBelow' | 'colLeft' | 'colRight'
  | 'moveRowUp' | 'moveRowDown' | 'moveColLeft' | 'moveColRight'
  | 'deleteRow' | 'deleteCol' | 'deleteTable';

/** 右键菜单的一个动作：编辑与剪贴板是字符串，带参数的动作用对象表达。 */
export type MarkdownContextAction =
  | 'undo' | 'redo' | 'cut' | 'copy' | 'selectAll' | 'paste' | 'pastePlainText'
  | 'copyAsMarkdown' | 'copyAsPlainText' | 'copyAsHtml'
  | 'openLink' | 'copyLinkAddress' | 'editLink' | 'removeLink'
  | 'copyCode' | 'changeCodeLanguage' | 'deleteCodeBlock' | 'copyTable'
  | 'editImage' | 'uploadImage' | 'deleteImage'
  | { imageResize: 25 | 50 | 75 | 100 }
  | { format: MarkdownFormatCommand }
  | { table: MarkdownTableAction };

/**
 * 右键落点的判别结果：纯数据，不带 DOM。壳层据此决定菜单里出现哪些上下文项、哪些项可用，
 * 不需要了解编辑器内部结构。
 */
export interface MarkdownContextHit {
  /** 当前表面形态：md=渲染预览（只读），wysiwyg=即时渲染。 */
  mode: MarkdownRenderMode;
  /** 是否有选中的内容（文字或节点）。 */
  hasSelection: boolean;
  /** 落点是否在表格单元格内。 */
  inTable: boolean;
  /** 所在单元格的列对齐；不在表格内或未设置时为 null。 */
  tableAlign: 'left' | 'center' | 'right' | null;
  /** 落点所在代码块：文档位置、语言与代码全文。 */
  codeBlock: { pos: number; lang: string; text: string } | null;
  /** 落点所在图片：文档位置、地址、替代文字、宽度（像素，未设置为 null）与是否本地图片。 */
  image: { pos: number; src: string; alt: string; width: number | null; isLocal: boolean } | null;
  /** 落点所在链接：文档位置范围、地址与链接文字；canOpen 表示目标可打开（外链、页内锚点、相对 .md）。 */
  link: { from: number; to: number; href: string; text: string; canOpen: boolean } | null;
  canUndo: boolean;
  canRedo: boolean;
  /** 光标所在块的类型：paragraph、h1–h6、blockquote、callout 等。 */
  activeBlockType: string;
  /** 光标处生效的行内格式集合（标记类型名）。 */
  activeMarks: ReadonlySet<string>;
}

/** 链接对话框的输入与输出：文字与地址一起编辑；返回 null 表示取消。 */
export interface MarkdownLinkDraft { text: string; href: string }

/** 文档里一个链接的范围与内容（已有链接的编辑以它为基准）。 */
interface LinkRange extends MarkdownLinkDraft { from: number; to: number; title: string | null }

/**
 * 渲染面提供给壳层的编辑能力（历史、右键、剪贴板、写作模式与字数）。MarkdownSurface 实现全部成员；
 * 壳层只依赖这个形状，便于在测试里用替身。
 */
export interface MarkdownSurfaceExtras {
  canUndo(): boolean;
  canRedo(): boolean;
  undo(): boolean;
  redo(): boolean;
  contextHitAt(clientX: number, clientY: number, target?: globalThis.Node | null): MarkdownContextHit;
  /** 执行一个菜单动作；涉及剪贴板的动作返回以读写结果结算的 Promise。 */
  execContextAction(action: MarkdownContextAction): boolean | Promise<boolean>;
  copyAsMarkdown(): Promise<boolean>;
  copyAsPlainText(): Promise<boolean>;
  copyAsHtml(): Promise<boolean>;
  pastePlainText(): Promise<boolean>;
  selectAll(): void;
  setFocusMode(enabled: boolean): void;
  setTypewriterMode(enabled: boolean): void;
  /** 字数统计；顶层块很多的大文档第一次还没扫完时为 null（见 onWordStatsReady）。 */
  wordStats(): MarkdownWordStats | null;
}

/**
 * 挂载分段计时（性能诊断用）：只在页面注入 `window.__mdProfile` 时打点，产品路径零开销、无可观测副作用。
 * 读法：`performance.getEntriesByType('mark')` 里 `md:*` 的 startTime 之差就是各段耗时。
 */
export function profileMark(name: string): void {
  if ((globalThis as { __mdProfile?: boolean }).__mdProfile === true) performance.mark(name);
}

export function createMarkdownKernel(options: StartOptions): MarkdownKernel {
  profileMark('md:kernel-start');
  const parsed = parseMarkdownSafely(options.source);
  if (!parsed.ok) throw parsed.error;
  rememberSourceHeadings(options.source, parsed.doc); // 这次解析已见过全部标题：切形态时换算阅读位置不必再整篇解析
  profileMark('md:parsed');
  const { input, ...rest } = options;
  // 视口窗口（D02）：达到门槛的文档才窗口化；渲染预览挂载即按临时区间呈现；即时渲染在按需视图开关开着时同样如此
  //（C 阶段：两种形态都窗口化，切换只改可编辑态）。开关关着时即时渲染挂载是整篇、切换时再接管。
  const window = windowEligible(parsed.doc);
  profileMark('md:eligible');
  const mountedAtStart = window && (rest.mode === 'md' ? isWindowingEnabled() : isWindowEditingEnabled());
  const kernel = new MarkdownKernel({
    ...rest, doc: parsed.doc, write: writeMarkdown,
    plugins: [...markdownBasePlugins(input), ...(window ? [windowStatePlugin({ initial: mountedAtStart ? 'window' : 'full' })] : [])],
    editPlugins: markdownEditPlugins(input),
    window: window ? { nodeViews: windowNodeViews(input), mountedAtStart } : undefined,
  });
  // 行内语法就地展开是瞬态视图态：序列化 / 保存 / 切模式前由内核统一收起，判脏按展开前的文档算
  kernel.attachTransientController(new InlineRevealController());
  return kernel;
}

function countLines(text: string): number {
  let lines = 1;
  for (let i = text.indexOf('\n'); i >= 0; i = text.indexOf('\n', i + 1)) lines++;
  return lines;
}

const headingBlockCache = new WeakMap<MarkdownKernel['state']['doc'], number[]>();

/** Owns the scrollable surface and transient controls for a mounted document session. */
export class MarkdownSurface implements MarkdownSurfaceExtras {
  private readonly find: MarkdownFind;
  private readonly scroller: HTMLDivElement;
  /** 视口窗口：文档达到窗口化门槛时才有。只在渲染预览形态接管（即时渲染的按需视图见 C 阶段）。 */
  private window: BlockWindow | null = null;
  private destroyed = false;
  private settleFrame = 0;
  private modeSettleFrame = 0;
  private readonly listeners = new AbortController();
  /** 滚动容器上的用户滚动意图登记（滚轮 / 触摸 / 导航键 / 指针按下）：图表在读者滚动时让路（见 nodeviews/render.ts）。 */
  private readonly untrackUserScroll: () => void;
  /** 最近一次右键的落点：命中的链接范围（打开 / 编辑 / 取消链接时用）。 */
  private contextLink: LinkRange | null = null;
  /** 最近一次右键命中的图片、代码块与表格的文档位置（右键菜单的复制代码、图片操作、复制表格作用于它们）。 */
  private contextImagePos: number | null = null;
  private contextCodePos: number | null = null;
  private contextTablePos: number | null = null;

  /** 滚动事件转发（每个事件一次，不做帧合并）；状态栏 / 大纲 / 右轨的按帧写入由壳层的帧分发者完成。 */
  onScroll?: () => void;

  /**
   * 右键菜单请求：带上落点判别（选区、表格 / 代码块 / 图片 / 链接上下文、历史深度、光标处的块与格式）。
   * 菜单内容由壳层组装，动作经 execContextAction 回到编辑器；阅读面自己已接管默认行为，不漏浏览器菜单。
   */
  onContextMenu?: (event: MouseEvent, hit: MarkdownContextHit) => void;

  /** 链接路由（判决见 pm/links.ts）。外链交系统浏览器、相对 .md 新标签打开——
   *  目标地址一律取自 PM 文档里的 link 标记（DOM 是惰性描述，不带 href），WebView 永不离开应用。 */
  onOpenExternal?: (url: string) => void;
  /** 延后的大文档字数统计扫完了：宿主据此重画状态栏的字数格（没登记时统计一律同步算完）。 */
  onWordStatsReady?: () => void;
  /** 相对 .md 文档的原始引用（已去掉 ?query / #fragment）；由宿主按当前文档目录解析后打开。 */
  onOpenMarkdown?: (href: string) => void;
  /** 不支持的目标（非 .md 相对引用等）：渲染预览下不动作，交宿主提示。 */
  onUnsupportedLink?: (href: string) => void;
  /** 链接对话框（Ctrl+K、右键「编辑链接」与链接卡「编辑链接」共用）：带入当前文字与地址，返回新值，null = 取消。 */
  onEditLink?: (initial: MarkdownLinkDraft) => Promise<MarkdownLinkDraft | null>;
  /** 复制地址失败等需要提示的通道（缺省静默）。 */
  onLinkNotice?: (message: string) => void;
  /** 「插入表格…」的行列数对话框（返回 null = 取消）。未提供时按默认的 2×3 表格直接插入。 */
  onInsertTable?: () => Promise<{ rows: number; cols: number } | null>;

  private linkCard: HTMLDivElement | null = null;
  /** 右轨适配器：按渲染面懒建并复用 */
  private rail: MinimapAdapter | null = null;

  constructor(host: HTMLElement, readonly path: string, readonly kernel: MarkdownKernel, onRequestReplace?: () => void) {
    this.scroller = host.ownerDocument.createElement('div');
    this.scroller.className = 'md-pm-scroll';
    // 只读面没有初始焦点。在离屏容器中建好正文再接入，避免插件读取旧选区时先按裸样式排版整篇。
    const detached = kernel.mode === 'md' && !kernel.windowNodeViews;
    if (!detached) host.append(this.scroller);
    this.untrackUserScroll = trackUserScroll(this.scroller);
    profileMark('md:view-start');
    const view = kernel.mount(this.scroller);
    profileMark('md:view-end');
    view.dom.classList.add('md-prose');
    host.classList.add('md-pm-surface');
    if (detached) host.append(this.scroller);
    this.find = new MarkdownFind(view, host, onRequestReplace, { reveal: position => this.revealPosition(position) });
    // 视口窗口按需挂载：仅当文档达到窗口门槛时才实例化 BlockWindow，常规轻量文档零加载窗口控制器
    if (kernel.windowNodeViews) {
      const attachWindow = (WindowCtor: BlockWindowConstructor): void => {
        if (this.destroyed || this.window || this.kernel.view !== view || !kernel.windowNodeViews) return;
        this.window = new WindowCtor(view, this.scroller, kernel.windowNodeViews);
        profileMark('md:window-built');
        attachWindowHost(view, this.window);
        kernel.attachWindowHost(this.window);
        // 先接管内核挂载时已有的外壳，再跟随控制器加载期间可能发生的模式切换。
        if (kernel.windowMountedAtStart) this.window.start({ mounted: true });
        const wanted = kernel.mode === 'md' ? isWindowingEnabled() : isWindowEditingEnabled();
        if (wanted !== kernel.windowMountedAtStart) this.window.setRenderMode(kernel.mode);
        profileMark('md:window-started');
      };
      if (cachedBlockWindowCtor) attachWindow(cachedBlockWindowCtor);
      else void preloadBlockWindow().then(attachWindow).catch(err => console.warn('BlockWindow load failed', err));
    }
    this.scroller.addEventListener('scroll', () => {
      if (this.destroyed) return;
      this.hideLinkCard();
      // 窗口对齐由控制器自己在滚动容器上的监听同步做（单一入口）：这里不再重复调用，否则每次滚动同步两遍
      // 只转发事件：帧合并与几何读取都在壳层的帧分发者（同一活动滚动容器一帧只读一次），面内不再自带帧票据
      this.onScroll?.();
    }, { passive: true, signal: this.listeners.signal });
    host.addEventListener('contextmenu', event => {
      if (this.destroyed) return;
      const target = event.target as Element | null;
      // 面内自带的原生表单控件（图片的替代文字 / 地址栏、代码语言框、公式与图表的源码框）是标准文本控件：
      // 交给全局守卫弹应用内的文本编辑菜单（撤销 / 剪切 / 复制 / 粘贴 / 全选），这里不接管。
      if (target?.closest('input, textarea, select')) return;
      // 阅读面 / 即时渲染面一律接管右键：ProseMirror 根是 contentEditable，全局守卫（ui-guards）对可编辑区内的输入框
      // 保留系统粘贴菜单；这里不接管的话，没有菜单项的右键（无选区、非代码块、草稿）会漏出 WebView2 自带的浏览器菜单。
      event.preventDefault();
      this.onContextMenu?.(event, this.contextHitAt(event.clientX, event.clientY, event.target as globalThis.Node | null));
    }, { signal: this.listeners.signal });
    // 渲染预览里 Ctrl+End / Ctrl+Home 是整篇跳转：PM 的默认键位只把光标移到所在文本块的两端，并拦下浏览器自己的滚动。
    // 只读的正文不可聚焦，点过正文之后焦点仍留在页面上，按键事件落在文档而不是滚动容器上：监听挂在文档上，
    // 只在本阅读面以渲染预览在场、且按键不是发给输入框 / 弹层的时候接管。
    // 目标在视口窗口外时先把文末呈现出来，再落到底；窗口化时由窗口贴底（见 BlockWindow.revealEnd）。
    this.scroller.ownerDocument.addEventListener('keydown', event => {
      if (!(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey) return;
      if (event.key !== 'End' && event.key !== 'Home') return;
      if (this.destroyed || this.kernel.editable || this.kernel.mode !== 'md' || event.defaultPrevented) return;
      if (!this.scroller.isConnected || !(this.scroller.clientHeight > 0)) return; // 阅读面不在场上（别的标签、隐藏）时不接管
      if (event.target instanceof Element
        && event.target.closest('input, textarea, select, [contenteditable=""], [contenteditable="true"], .cm-editor, .ov-mask, .cmd-overlay, .ctx-menu, .menu-dropdown')) return;
      event.preventDefault();
      if (event.key === 'End') {
        if (this.window?.isActive) this.window.revealEnd();
        else this.scroller.scrollTop = this.scroller.scrollHeight;
      } else this.scroller.scrollTop = 0;
    }, { capture: true, signal: this.listeners.signal });
    // capture 阶段接管链接点击：任何落在链接上的点击都不交给浏览器默认行为
    this.scroller.addEventListener('click', event => this.onLinkClick(event as MouseEvent), { capture: true, signal: this.listeners.signal });
    // capture 阶段先于 PM 接管留白上的按下：首块之前、末块之后、两个特殊块之间——这些位置放不了光标，可编辑态下补一个空段落落进去
    this.scroller.addEventListener('mousedown', event => this.onBlankMouseDown(event as MouseEvent), { capture: true, signal: this.listeners.signal });
    this.scroller.addEventListener('pointerdown', event => {
      // 点在链接卡之外即收起（卡内按钮自己的点击交给按钮处理）
      const node = event.target as globalThis.Node | null;
      if (this.linkCard && !(node?.nodeType === Node.ELEMENT_NODE && (node as Element).closest('.md-link-card'))) this.hideLinkCard();
    }, { signal: this.listeners.signal });
    // 焦点离开编辑器（点链接卡按钮、切到查找条等）：行内语法的展开态收起，链接文字回到可点击的 <a>
    this.scroller.addEventListener('focusout', event => {
      if (!(event.relatedTarget instanceof Node) || !this.scroller.contains(event.relatedTarget)) collapseInlineReveal(this.kernel.view);
    }, { signal: this.listeners.signal });
  }

  private onLinkClick(event: MouseEvent): void {
    const target = event.target as Element | null;
    // 链接卡挂在滚动容器内：卡上按钮的点击不是「点击文档链接」
    if (target?.closest?.('.md-link-card')) return;
    const anchor = target?.closest?.('a[data-md-link]');
    if (!anchor) return;
    event.preventDefault(); // WebView 永不因链接导航
    if (this.destroyed) return;
    const found = this.linkAt(anchor);
    if (!found) return;
    const target2 = classifyLink(found.mark.attrs.href as string);
    if (!target2) return;
    const action = linkActionFor(target2, { interactive: this.kernel.editable, ctrl: event.ctrlKey || event.metaKey });
    if (action === 'open') this.openLink(target2);
    else if (action === 'card') this.showLinkCard(anchor, target2, found);
    else this.onUnsupportedLink?.(found.mark.attrs.href as string);
  }

  /** DOM 锚点对应的 link 标记及其在文档里的完整范围（同一链接可跨多个文本节点）。 */
  private linkAt(anchor: Element): { from: number; to: number; mark: ReturnType<typeof markdownSchema.marks.link.create> } | null {
    const view = this.kernel.view;
    if (!view) return null;
    const doc = view.state.doc;
    const schema = view.state.schema;
    // 链接文字可以以行内节点开头（[`代码`](…)、[**粗体** 说明](…)）：取链接内第一个文本节点
    const text = anchor.firstChild?.nodeType === Node.TEXT_NODE ? anchor.firstChild : document.createTreeWalker(anchor, NodeFilter.SHOW_TEXT).nextNode();
    const length = text?.nodeType === Node.TEXT_NODE ? text.textContent?.length ?? 0 : 0;
    if (!text || !length) return null;
    let pos: number;
    // 链接标记取自命中的文本节点本身。节点边界上的 $pos.marks() 只给出两侧共有的标记：
    // 单字符链接（[1](#fn1)）按偏移 1 取会落到节点末尾，与相邻节点无共有标记时取不到链接。
    try { pos = view.posAtDOM(text, length > 1 ? 1 : 0); } catch { return null; }
    // 锚点已脱离文档（如链接文字就地展开又被收起、DOM 重建）时 posAtDOM 给 -1：按找不到处理
    if (pos < 0 || pos > doc.content.size) return null;
    const $pos = doc.resolve(pos);
    if (!$pos.parent.inlineContent) return null;
    const inside = $pos.textOffset ? $pos.parent.maybeChild($pos.index()) : $pos.nodeAfter?.isText ? $pos.nodeAfter : $pos.nodeBefore;
    const mark = inside?.marks.find(m => m.type === schema.marks.link);
    if (!mark) return null;
    const parent = $pos.parent;
    const start = $pos.start();
    const ranges: Array<{ from: number; to: number }> = [];
    parent.forEach((child, offset) => {
      // 只合并同一个链接（地址与 title 都相同）的文本节点：紧挨着的另一个链接不得被并进来，
      // 否则「编辑地址」会把邻居的地址一起改掉。
      if (!child.isText || !child.marks.some(m => m.eq(mark))) return;
      const from = start + offset;
      const to = from + child.nodeSize;
      const last = ranges[ranges.length - 1];
      if (last && last.to === from) last.to = to;
      else ranges.push({ from, to });
    });
    const range = ranges.find(r => pos >= r.from && pos < r.to) ?? ranges.find(r => pos >= r.from && pos <= r.to);
    return range ? { ...range, mark } : null;
  }

  private openLink(target: LinkTarget): void {
    this.hideLinkCard(); // 用户转向了另一个链接 / 目标：旧卡不再悬着
    if (target.kind === 'anchor') {
      const index = this.headings().findIndex(heading => heading.id === target.id);
      if (index >= 0) this.scrollToHeading(index);
      return;
    }
    if (target.kind === 'external') this.onOpenExternal?.(target.url);
    else if (target.kind === 'markdown') this.onOpenMarkdown?.(target.href);
  }

  /** 即时渲染的链接卡：地址 + 打开 / 编辑链接 / 复制地址 / 取消；不支持的目标不出「打开」。 */
  private showLinkCard(anchor: Element, target: LinkTarget, found: NonNullable<ReturnType<MarkdownSurface['linkAt']>>): void {
    this.hideLinkCard();
    const href = String(found.mark.attrs.href ?? '');
    const doc = this.scroller.ownerDocument;
    const card = doc.createElement('div');
    card.className = 'md-link-card';
    card.setAttribute('role', 'dialog');
    card.setAttribute('aria-label', $t('md.linkAddress'));
    const label = doc.createElement('span');
    label.className = 'md-link-card-url';
    label.textContent = href;
    label.title = href;
    card.append(label);
    const row = doc.createElement('div');
    row.className = 'md-link-card-actions';
    const button = (text: string, primary: boolean, run: () => void): void => {
      const b = doc.createElement('button');
      b.type = 'button';
      b.className = 'md-link-card-btn' + (primary ? ' primary' : '');
      b.textContent = text;
      b.addEventListener('click', () => run());
      row.append(b);
    };
    if (target.kind !== 'unsupported') {
      button($t('md.linkOpen'), true, () => { this.hideLinkCard(); this.openLink(target); });
    }
    button($t('md.linkEdit'), target.kind === 'unsupported', () => {
      // 单击链接后它可能正处于就地展开态（源码文本，没有 <a> 可查）：先收起，再按弹出卡片时记下的范围校验
      collapseInlineReveal(this.kernel.view);
      const hit = this.linkAt(anchor);
      const current = hit ? this.linkRangeOf(hit) : this.linkRangeIfIntact(found);
      this.hideLinkCard();
      if (current) void this.editLink(current);
    });
    button($t('md.linkCopy'), false, () => {
      void writeClipboardTextChecked(String(found.mark.attrs.href ?? '')).then(ok => { if (!ok) this.onLinkNotice?.($t('md.copyFail')); });
    });
    button($t('common.cancel'), false, () => this.hideLinkCard());
    card.append(row);
    const box = this.scroller.getBoundingClientRect();
    const rect = anchor.getBoundingClientRect();
    card.style.left = `${Math.max(8, rect.left - box.left + this.scroller.scrollLeft)}px`;
    card.style.top = `${rect.bottom - box.top + this.scroller.scrollTop + 6}px`;
    this.scroller.append(card);
    this.linkCard = card;
  }

  hideLinkCard(): void {
    this.linkCard?.remove();
    this.linkCard = null;
  }

  /** 一个链接在文档里的完整范围与内容（文字、地址、title）。 */
  private linkRangeOf(found: { from: number; to: number; mark: { attrs: Record<string, unknown> } }): LinkRange {
    const view = this.kernel.view;
    return {
      from: found.from, to: found.to,
      href: String(found.mark.attrs.href ?? ''),
      text: view ? view.state.doc.textBetween(found.from, found.to, ' ') : '',
      title: found.mark.attrs.title == null ? null : String(found.mark.attrs.title),
    };
  }

  /**
   * 选区涉及的链接：光标落在链接里时取整个链接（同一地址的连续文字），否则取选区本身（此时是新建链接）。
   */
  private linkAtSelection(): LinkRange {
    const view = this.kernel.view;
    if (!view) return { from: 0, to: 0, href: '', text: '', title: null };
    const { from, to, $from } = view.state.selection;
    const link = view.state.schema.marks.link;
    const doc = view.state.doc;
    const plain = { from, to, href: '', text: doc.textBetween(from, to, ' '), title: null };
    const near = view.state.storedMarks ?? [...($from.nodeAfter?.marks ?? []), ...($from.marks() ?? []), ...($from.nodeBefore?.marks ?? [])];
    const active = near.find(mark => mark.type === link);
    if (!active) return plain;
    // 同一个链接（地址与 title 都相同）的连续文字节点并入同一范围；紧挨着的另一个链接不并进来。
    const parent = $from.parent, start = $from.start();
    const runs: { current: { from: number; to: number } | null; hit: { from: number; to: number } | null } = { current: null, hit: null };
    parent.forEach((child, offset) => {
      const same = child.isText && child.marks.some(mark => mark.type === link && mark.eq(active));
      if (!same) { runs.current = null; return; }
      const childFrom = start + offset, childTo = childFrom + child.nodeSize;
      runs.current = runs.current && runs.current.to === childFrom ? { from: runs.current.from, to: childTo } : { from: childFrom, to: childTo };
      if (childTo >= from && childFrom <= to) runs.hit = runs.current;
    });
    const hit = runs.hit;
    if (!hit) return plain;
    return { ...hit, href: String(active.attrs.href ?? ''), text: doc.textBetween(hit.from, hit.to, ' '), title: active.attrs.title == null ? null : String(active.attrs.title) };
  }

  /**
   * 链接对话框（Ctrl+K、右键「编辑链接」、链接卡「编辑链接」共用）：带入当前文字与地址，确认后一步写回（单步撤销）；
   * 取消或地址不合法时不动文档。文字留空时沿用原文字，新链接没有原文字就以地址为文字。
   */
  async editLink(link?: LinkRange): Promise<boolean> {
    const view = this.kernel.view;
    if (!view || !this.kernel.editable || !this.onEditLink) return false;
    // 光标所在的链接可能正处于就地展开态（源码文本）：先收起，再按收起后的文档取链接范围
    collapseInlineReveal(view);
    const range = link ?? this.linkAtSelection();
    const draft = await this.onEditLink({ text: range.text, href: range.href });
    // 对话框期间视图已重挂、变成只读或面已销毁：不写回（与 runFormatCommand('table') 同一守卫）
    if (!draft || this.destroyed || this.kernel.view !== view || !view.editable || !this.kernel.editable) return false;
    const href = draft.href.trim();
    if (!isAcceptableLinkAddress(href)) { this.onLinkNotice?.($t('md.linkAddressInvalid')); return false; }
    const text = draft.text.trim() || range.text || href;
    this.applyLink(range.from, range.to, text, href, range.title);
    return true;
  }

  /** 弹出链接卡时记下的范围：文档此后若没动过（同一链接标记仍在那段文字上），照旧可用；动过则作废。 */
  private linkRangeIfIntact(found: { from: number; to: number; mark: { attrs: Record<string, unknown>; type: { name: string } } }): LinkRange | null {
    const view = this.kernel.view;
    if (!view || found.to > view.state.doc.content.size) return null;
    // 标记从范围起点上的那个文字节点取：链接标记不外延，单字链接在 from + 1 已是节点边界，resolve().marks() 会把它滤掉
    const mark = view.state.doc.resolve(found.from).nodeAfter?.marks.find(candidate => candidate.type.name === 'link');
    if (!mark || String(mark.attrs.href ?? '') !== String(found.mark.attrs.href ?? '')) return null;
    return this.linkRangeOf(found);
  }

  /** 把一段文字写成链接（替换原范围，保留 title）；一个事务，光标落到链接文字之后。 */
  private applyLink(from: number, to: number, text: string, href: string, title: string | null): boolean {
    const view = this.kernel.view;
    if (!view?.editable) return false;
    const type = view.state.schema.marks.link;
    const end = from + text.length;
    const tr = view.state.tr.insertText(text, from, to);
    tr.removeMark(from, end, type).addMark(from, end, type.create({ href, title }));
    view.dispatch(closeHistory(tr.setSelection(TextSelection.near(tr.doc.resolve(end)))));
    return true;
  }

  /** 右键目标落在代码块卡片内时，给出这个代码块在文档里的位置与节点；否则 null。 */
  private codeBlockAt(element: Element | null): { pos: number; node: ProseMirrorNode } | null {
    const view = this.kernel.view;
    if (!element || !view) return null;
    // NodeView 外层 div 不在 PM 的 DOM 坐标系里：按文档里的 code_block 节点反查其 DOM
    let found: { pos: number; node: ProseMirrorNode } | null = null;
    this.kernel.state.doc.descendants((candidate, position) => {
      if (candidate.type.name === 'code_block' && view.nodeDOM(position) === element) {
        found = { pos: position, node: candidate };
        return false;
      }
      return true;
    });
    return found;
  }

  /** 「复制代码块」：按 PM 节点取值（不读 DOM 文本），整块写入剪贴板；写失败必须可见。 */
  private copyCodeBlock(pos: number): Promise<boolean> {
    const node = this.kernel.state.doc.nodeAt(pos);
    if (node?.type.name !== 'code_block') return Promise.resolve(false);
    return writeClipboardTextChecked(codeBlockCopyText(node)).then(ok => {
      if (!ok && !this.destroyed) this.onLinkNotice?.($t('md.copyFail'));
      return ok;
    });
  }

  /**
   * 「复制选区」的文本（右键菜单与 Ctrl+C 同一口径）。选区跨过视口窗口外的内容时取自文档模型——
   * 那些块不在页面里，页面选区的文本会缺一段；其余情况与原来一样取页面选区。
   * 两种文本在块间空白上本来就有差别（文档模型块间空一行；页面选区在标题后只换行）：与窗口无关的既有口径。
   * 大代码块离屏的分块还在页面里、只是不排版：先把选区碰到的分块亮出来，页面选区的文本就照旧逐字完整。
   */
  copySelectionText(): string {
    const view = this.kernel.view;
    const selection = this.scroller.ownerDocument.getSelection();
    if (view && this.window?.isActive) {
      const { from, to } = view.state.selection;
      if (this.window.selectionSpansHidden(from, to)) return view.serializeForClipboard(view.state.selection.content()).text;
    }
    if (selection?.rangeCount) revealOffscreenCodeChunks(this.scroller, selection.getRangeAt(0));
    return selection?.toString() ?? '';
  }

  // ---- 壳层契约：历史、右键落点与动作、多格式剪贴板、写作模式、字数 ----

  canUndo(): boolean { return !!this.kernel.view && undoDepth(this.kernel.state) > 0; }
  canRedo(): boolean { return !!this.kernel.view && redoDepth(this.kernel.state) > 0; }
  undo(): boolean { return this.kernel.undo(); }
  redo(): boolean { return this.kernel.redo(); }

  /** 全选整篇文档（两种形态都可：只读面的复制从这里起步）。 */
  selectAll(): void {
    const view = this.kernel.view;
    if (!view || this.destroyed) return;
    view.focus();
    view.dispatch(view.state.tr.setSelection(new AllSelection(view.state.doc)));
    if (!view.editable) {
      // 只读面不持有焦点，编辑器不会替页面画选区：直接给页面选区，让读者看到全选范围
      const selection = this.scroller.ownerDocument.getSelection();
      const range = this.scroller.ownerDocument.createRange();
      range.selectNodeContents(view.dom);
      selection?.removeAllRanges();
      selection?.addRange(range);
    }
  }

  /** 只读面不持有焦点，页面选区由读者的拖选产生：把它同步进编辑器状态，之后的复制、判别都按状态里的选区走。 */
  private adoptDomSelection(): void {
    const view = this.kernel.view;
    if (!view || view.editable || !view.dom.isConnected) return;
    const selection = this.scroller.ownerDocument.getSelection();
    if (!selection?.rangeCount || selection.isCollapsed) return;
    const range = selection.getRangeAt(0);
    try {
      // 静态代码块没有 contentDOM，posAtDOM 只能返回整块边界。高亮标签与分片都保留源码文本，
      // 按它们之前的 UTF-16 长度定位，再从文档模型复制，避免右键复制扩成整块。
      const endpoint = (node: globalThis.Node, offset: number, bias: number): number => {
        const element = node instanceof Element ? node : node.parentElement;
        const pre = element?.closest('.md-code-static');
        if (pre && view.dom.contains(pre)) {
          const code = this.codeBlockAt(pre.closest('.md-code-node'));
          if (code) {
            const prefix = pre.ownerDocument.createRange();
            prefix.selectNodeContents(pre);
            prefix.setEnd(node, offset);
            return code.pos + 1 + Math.min(prefix.toString().length, code.node.content.size);
          }
        }
        return view.posAtDOM(node, offset, bias);
      };
      const from = endpoint(range.startContainer, range.startOffset, -1);
      const to = endpoint(range.endContainer, range.endOffset, 1);
      if (from < to) view.dispatch(view.state.tr.setSelection(TextSelection.between(view.state.doc.resolve(from), view.state.doc.resolve(to))));
    } catch { /* 端点不在文档坐标里（落在控件上等）：保持原状 */ }
  }

  private hasSelection(): boolean {
    const view = this.kernel.view;
    return !!view && (!view.state.selection.empty || !!this.scroller.ownerDocument.getSelection()?.toString());
  }

  /** 写剪贴板文本，失败时经提示通道可见。 */
  private writeText(text: string): Promise<boolean> {
    return writeClipboardTextChecked(text).then(ok => {
      if (!ok && !this.destroyed) this.onLinkNotice?.($t('md.copyFail'));
      return ok;
    });
  }

  /** 「复制为 Markdown」：选区内容按写入器口径给出 Markdown 源码。 */
  copyAsMarkdown(): Promise<boolean> {
    this.adoptDomSelection();
    const view = this.kernel.view;
    return view ? this.writeText(selectionMarkdown(view)) : Promise.resolve(false);
  }

  /** 「复制为纯文本」：不带任何 Markdown 定界符。 */
  copyAsPlainText(): Promise<boolean> {
    this.adoptDomSelection();
    const view = this.kernel.view;
    return view ? this.writeText(selectionPlainText(view)) : Promise.resolve(false);
  }

  /**
   * 「复制为 HTML」：剪贴板同时带 HTML 与它的纯文本回退——粘贴到富文本目标保留格式，
   * 粘贴到纯文本目标得到 HTML 源码本身。HTML 由白名单序列化器生成，不含脚本、事件属性或危险地址。
   */
  copyAsHtml(): Promise<boolean> {
    this.adoptDomSelection();
    const view = this.kernel.view;
    if (!view) return Promise.resolve(false);
    const html = selectionHtml(view);
    return writeClipboardHtml(html, html).then(ok => {
      if (!ok && !this.destroyed) this.onLinkNotice?.($t('md.copyFail'));
      return ok;
    });
  }

  /** 「粘贴为纯文本」：与 Ctrl+Shift+V 同义，不做 Markdown 智能识别。 */
  pastePlainText(): Promise<boolean> { return this.pasteFromClipboard(true); }

  /** 右键菜单的粘贴：菜单只拿得到剪贴板文本，落稿口径与粘贴事件一致（见 pm/clipboard.ts）。 */
  private pasteFromClipboard(plainOnly: boolean): Promise<boolean> {
    const view = this.kernel.view;
    if (!view?.editable) return Promise.resolve(false);
    view.focus();
    return readClipboardText().then(text => {
      // 读完剪贴板时面已销毁、视图已重挂或变成只读：不往别处插入
      if (!text || this.destroyed || this.kernel.view !== view || !view.editable) return false;
      return pasteClipboardText(view, text, plainOnly);
    });
  }

  /** 页面坐标 → 文档位置；落在控件上或视口窗口之外时为 null。 */
  private posAtPoint(clientX: number, clientY: number): number | null {
    const view = this.kernel.view;
    if (!view) return null;
    try {
      const at = view.posAtCoords({ left: clientX, top: clientY });
      return typeof at?.pos === 'number' ? at.pos : null;
    } catch {
      return null;
    }
  }

  /** 行内原子节点（图片）的文档位置：先按 DOM 坐标换算并对账，对不上再按文档里的节点反查。 */
  private inlineNodePos(dom: Element, typeName: string): number | null {
    const view = this.kernel.view;
    if (!view) return null;
    try {
      const inner = view.posAtDOM(dom, 0) - 1;
      if (view.state.doc.nodeAt(inner)?.type.name === typeName) return inner;
    } catch { /* 落到下面的反查 */ }
    let found: number | null = null;
    view.state.doc.descendants((candidate, position) => {
      if (candidate.type.name === typeName && view.nodeDOM(position) === dom) { found = position; return false; }
      return true;
    });
    return found;
  }

  /** 落点若在链接上：记下它的范围与内容（随后的打开 / 编辑 / 取消链接都用这一份）。 */
  private contextLinkOf(element: Element | null): LinkRange | null {
    const anchor = element?.closest('a[data-md-link]') ?? null;
    const found = anchor ? this.linkAt(anchor) : null;
    this.contextLink = found ? this.linkRangeOf(found) : null;
    return this.contextLink;
  }

  /**
   * 右键落点判别。右键落在已有选区内部时保留选区（菜单作用于选中的内容），落在别处时把光标移到落点；
   * 随后汇总这个位置上的上下文：表格、代码块、图片、链接、历史深度、所在块与行内格式。
   */
  contextHitAt(clientX: number, clientY: number, target?: globalThis.Node | null): MarkdownContextHit {
    const hit: MarkdownContextHit = {
      mode: this.kernel.mode, hasSelection: false, inTable: false, tableAlign: null, codeBlock: null, image: null, link: null,
      canUndo: false, canRedo: false, activeBlockType: 'paragraph', activeMarks: new Set<string>(),
    };
    this.contextLink = null;
    this.contextImagePos = null;
    this.contextCodePos = null;
    this.contextTablePos = null;
    const view = this.kernel.view;
    if (!view || this.destroyed) return hit;
    const element = target?.nodeType === Node.ELEMENT_NODE ? target as Element : target?.parentElement ?? null;
    const codeDom = element?.closest('.md-code-node') ?? null;
    const imageDom = element?.closest('[data-image-node]') ?? null;
    if (view.editable) {
      const at = this.posAtPoint(clientX, clientY);
      const { from, to } = view.state.selection;
      if (!codeDom && !imageDom && at !== null && !(from !== to && at >= from && at <= to)) {
        // 与 PM 自己处理指针选区同口径（pointer 元）：落在链接上时不触发行内源码展开，
        // 否则锚点先被换成源码文本，紧接着的链接判别就取不到它了。
        view.dispatch(view.state.tr.setSelection(TextSelection.near(view.state.doc.resolve(at))).setMeta('pointer', true));
      }
    } else {
      this.adoptDomSelection();
    }
    const { $from } = view.state.selection;
    for (let depth = $from.depth; depth > 0; depth--) {
      const type = $from.node(depth).type;
      if (type === markdownSchema.nodes.table) { hit.inTable = true; this.contextTablePos = $from.before(depth); break; }
      if (type === markdownSchema.nodes.table_cell || type === markdownSchema.nodes.table_header) {
        hit.inTable = true;
        const align = $from.node(depth).attrs.align;
        hit.tableAlign = align === 'left' || align === 'center' || align === 'right' ? align : null;
      }
    }
    const code = this.codeBlockAt(codeDom);
    if (code) {
      this.contextCodePos = code.pos;
      hit.codeBlock = { pos: code.pos, lang: String(code.node.attrs.lang ?? ''), text: code.node.textContent };
    }
    if (imageDom) {
      const pos = this.inlineNodePos(imageDom, 'image');
      const node = pos === null ? null : view.state.doc.nodeAt(pos);
      if (pos !== null && node?.type.name === 'image') {
        const src = String(node.attrs.src ?? '');
        this.contextImagePos = pos;
        hit.image = { pos, src, alt: String(node.attrs.alt ?? ''), width: node.attrs.width == null ? null : Number(node.attrs.width) || null, isLocal: !isRemoteImageUrl(src) };
      }
    }
    const foundLink = this.contextLinkOf(element);
    if (foundLink) {
      const target = classifyLink(foundLink.href);
      hit.link = {
        from: foundLink.from, to: foundLink.to, href: foundLink.href, text: foundLink.text,
        canOpen: !!target && linkActionFor(target, { interactive: false, ctrl: false }) === 'open',
      };
    }
    hit.canUndo = this.canUndo();
    hit.canRedo = this.canRedo();
    hit.hasSelection = this.hasSelection();
    const block = $from.parent;
    hit.activeBlockType = block.type === markdownSchema.nodes.heading ? `h${block.attrs.level}` : block.type.name;
    hit.activeMarks = new Set((view.state.storedMarks ?? $from.marks()).map(mark => mark.type.name));
    return hit;
  }

  /**
   * 执行右键菜单的一个动作。返回是否执行；涉及剪贴板的动作要等读写完成才见分晓，返回的是以结果结算的 Promise
   *（只读面、落空或不适用时为 false）。
   */
  execContextAction(action: MarkdownContextAction): boolean | Promise<boolean> {
    const view = this.kernel.view;
    if (!view || this.destroyed) return false;
    if (typeof action !== 'string') {
      if ('imageResize' in action) return this.resizeImage(action.imageResize);
      if ('format' in action) return this.runFormatCommand(action.format);
      return this.runTableAction(action.table);
    }
    switch (action) {
      case 'undo': return this.undo();
      case 'redo': return this.redo();
      case 'copy': {
        if (!this.hasSelection()) return false;
        this.adoptDomSelection();
        return writeClipboardHtml(selectionHtml(view), selectionPlainText(view)).then(ok => this.reportCopy(ok));
      }
      case 'cut': {
        if (!view.editable || view.state.selection.empty) return false;
        view.focus();
        const { doc } = view.state;
        // 先把内容写进剪贴板、写成功再删：写失败时一个字都不丢。
        // 删的是发起时的那段范围：读写的间隙里文档若已被别处改动，就不再按旧位置删（内容已在剪贴板里）。
        return writeClipboardHtml(selectionHtml(view), selectionPlainText(view)).then(ok => {
          if (!this.reportCopy(ok) || this.destroyed || !this.kernel.editable || view.state.doc !== doc) return ok;
          // 多选区（CellSelection）按各自的选区清除，不能把 from…to 当成一段连续文本删（会带走未选中的单元格）
          deleteSelection(view.state, tr => view.dispatch(closeHistory(tr)));
          return true;
        });
      }
      case 'copyAsMarkdown': return this.copyAsMarkdown();
      case 'copyAsPlainText': return this.copyAsPlainText();
      case 'copyAsHtml': return this.copyAsHtml();
      case 'paste': return this.pasteFromClipboard(false);
      case 'pastePlainText': return this.pastePlainText();
      case 'selectAll': this.selectAll(); return true;
      case 'openLink': {
        const href = this.contextLink?.href;
        const target = href ? classifyLink(href) : null;
        if (!target || linkActionFor(target, { interactive: false, ctrl: false }) !== 'open') return false;
        this.openLink(target);
        return true;
      }
      case 'copyLinkAddress':
        return this.contextLink ? this.writeText(this.contextLink.href) : false;
      case 'editLink':
        if (!this.kernel.editable) return false;
        return this.editLink(this.contextLink ?? undefined);
      case 'removeLink': {
        const link = this.contextLink;
        if (!link || !view.editable) return false;
        view.dispatch(closeHistory(view.state.tr.removeMark(link.from, link.to, view.state.schema.marks.link)));
        return true;
      }
      case 'copyCode':
        return this.contextCodePos === null ? false : this.copyCodeBlock(this.contextCodePos);
      case 'copyTable':
        return this.contextTablePos === null ? false : this.writeText(tableMarkdownAt(view.state, this.contextTablePos) ?? '');
      case 'changeCodeLanguage': return this.focusCodeLanguage();
      case 'deleteCodeBlock': return this.deleteCodeBlock();
      case 'editImage': return this.focusImageEditor();
      case 'uploadImage': return this.clickImageButton('upload');
      case 'deleteImage': return this.deleteImage();
      default: return false;
    }
  }

  /** 剪贴板写完：失败时经提示通道可见；返回是否写成功。 */
  private reportCopy(ok: boolean): boolean {
    if (!ok && !this.destroyed) this.onLinkNotice?.($t('md.copyFail'));
    return ok;
  }

  /** 排版命令：右键「段落 ▸ / 格式 ▸」的统一落点。链接与「插入表格…」带对话框，其余直接交给格式命令。 */
  runFormatCommand(command: MarkdownFormatCommand): boolean {
    const view = this.kernel.view;
    if (!view?.editable) return false;
    if (command === 'link') { void this.editLink(); return true; }
    if (command === 'table' && this.onInsertTable) {
      const head = view.state.selection.head;
      void this.onInsertTable().then(shape => {
        // 对话框期间视图已重挂、变成只读或面已销毁：不插入
        if (!shape || this.destroyed || this.kernel.view !== view || !view.editable) return;
        view.focus();
        view.dispatch(view.state.tr.setSelection(TextSelection.near(view.state.doc.resolve(Math.min(head, view.state.doc.content.size)))));
        insertTable(view, shape.rows, shape.cols);
      });
      return true;
    }
    return runMarkdownFormat(view, command);
  }

  /** 表格右键操作：由表格模块的命令承载，作用于当前选区所在的格 / 行 / 列，单步撤销。 */
  private runTableAction(action: MarkdownTableAction): boolean {
    const view = this.kernel.view;
    return !!view && view.editable && runTableContextAction(view, action);
  }

  /** 选中图片节点（它的工具条随选中出现），返回图片的文档位置；不可编辑或落空时为 null。 */
  private selectImage(): number | null {
    const view = this.kernel.view;
    const pos = this.contextImagePos;
    if (!view?.editable || pos === null) return null;
    if (view.state.doc.nodeAt(pos)?.type.name !== 'image') return null;
    view.focus();
    if (!(view.state.selection instanceof NodeSelection && view.state.selection.from === pos)) {
      view.dispatch(view.state.tr.setSelection(NodeSelection.create(view.state.doc, pos)));
    }
    return pos;
  }

  private imageControl(pos: number, selector: string): HTMLElement | null {
    const dom = this.kernel.view?.nodeDOM(pos);
    return dom && dom.nodeType === Node.ELEMENT_NODE ? (dom as Element).querySelector<HTMLElement>(selector) : null;
  }

  /** 「编辑替代文字 / 地址…」：选中图片并把焦点放进它工具条的替代文字栏。 */
  focusImageEditor(): boolean {
    const view = this.kernel.view;
    const pos = this.selectImage();
    if (!view || pos === null) return false;
    this.imageControl(pos, '.md-image-alt')?.focus();
    return true;
  }

  /** 「上传至图床」：触发图片工具条上的上传按钮（图床未启用时按钮不可用，这里随之返回 false）。 */
  private clickImageButton(kind: 'upload'): boolean {
    const view = this.kernel.view;
    const pos = this.selectImage();
    if (!view || pos === null) return false;
    const button = this.imageControl(pos, `.md-image-${kind}`) as HTMLButtonElement | null;
    if (!button || button.disabled) return false;
    button.click();
    return true;
  }

  /** 「缩放 ▸」：25% / 50% / 75% / 100%，与图片工具条上的缩放按钮同一入口。 */
  private resizeImage(scale: number): boolean {
    const view = this.kernel.view;
    const pos = this.selectImage();
    if (!view || pos === null) return false;
    this.imageControl(pos, `.md-image-scale[data-scale="${scale}"]`)?.click();
    return true;
  }

  /** 「删除图片」：删掉图片节点，单步撤销。 */
  private deleteImage(): boolean {
    const view = this.kernel.view;
    const pos = this.selectImage();
    if (!view || pos === null) return false;
    const node = view.state.doc.nodeAt(pos);
    if (!node) return false;
    view.dispatch(closeHistory(view.state.tr.delete(pos, pos + node.nodeSize)));
    return true;
  }

  /** 「切换语言…」：把焦点放进代码块卡片的语言框并选中现值，直接输入即可替换。 */
  private focusCodeLanguage(): boolean {
    const view = this.kernel.view;
    const pos = this.contextCodePos;
    if (!view?.editable || pos === null) return false;
    const input = (view.nodeDOM(pos) as HTMLElement | null)?.querySelector<HTMLInputElement>('.md-code-language') ?? null;
    if (!input || input.readOnly) return false;
    input.focus();
    input.select();
    return true;
  }

  /** 「删除代码块」：删掉右键命中的代码块（换成空段落或落到紧随的空段落），单步撤销；只读面不提供。 */
  private deleteCodeBlock(): boolean {
    const view = this.kernel.view;
    return !!view && view.editable && this.contextCodePos !== null && deleteCodeBlockAt(view, this.contextCodePos);
  }

  /**
   * 点在留白上：阅读面本身（块之间的外边距、首尾留白）或滚动容器的空白。代码块、公式块、分隔线这类特殊块内部放不了外层光标，
   * PM 默认把点击落到「最近文本位置」且顺着向下找——文末代码块之后点到的仍是代码块里面，写完代码就再也出不去。
   * 可编辑态下：末块是特殊块时点到它下方 → 文末补空段落；首块是特殊块（元信息块除外）时点到它上方 → 文首补空段落；
   * 两个特殊块紧邻时点到夹缝 → 中间补空段落；特殊块上方紧挨普通块时点到夹缝 → 光标落到上面那块的末尾（不钻进代码块）。
   * 命中就拦下这次按下（capture 阶段先于 PM 的 mousedown），焦点不会被代码块先夺走。
   */
  private onBlankMouseDown(event: MouseEvent): void {
    if (this.destroyed || !this.kernel.editable || event.button !== 0 || event.defaultPrevented) return;
    const view = this.kernel.view;
    if (!view) return;
    const target = event.target as globalThis.Node | null;
    if (target !== view.dom && target !== this.scroller) return;
    const doc = view.state.doc, box = view.dom.getBoundingClientRect();
    let position: number;
    if (event.clientY >= box.bottom) position = doc.content.size;
    else if (event.clientY < box.top) position = 0;
    else {
      const at = view.posAtCoords({ left: event.clientX, top: event.clientY });
      if (!at || typeof at.pos !== 'number') return;
      position = at.pos;
    }
    const $pos = doc.resolve(position), before = $pos.nodeBefore, after = $pos.nodeAfter;
    const special = (node: ProseMirrorNode | null | undefined): boolean => !!node && (node.type.spec.code === true || node.isAtom);
    const paragraph = view.state.schema.nodes.paragraph;
    const atEnd = position >= doc.content.size && special(doc.lastChild);
    const atStart = position <= 0 && special(doc.firstChild) && doc.firstChild?.type.name !== 'front_matter';
    if (atEnd || atStart || (special(before) && special(after))) {
      if (!$pos.parent.canReplaceWith($pos.index(), $pos.index(), paragraph)) return;
      event.preventDefault(); event.stopPropagation();
      const tr = view.state.tr.insert(position, paragraph.create());
      view.dispatch(closeHistory(tr.setSelection(TextSelection.create(tr.doc, position + 1)).scrollIntoView()));
      view.focus();
      return;
    }
    if (special(after) && before) {
      event.preventDefault(); event.stopPropagation();
      view.dispatch(view.state.tr.setSelection(Selection.near(doc.resolve(position), -1)).scrollIntoView());
      view.focus();
    }
  }

  /** 字数统计：按文档对象缓存，状态栏每个滚动帧读取都是查表；顶层块上万的文档第一次按片扫，没扫完返回 null。 */
  wordStats(): MarkdownWordStats | null { return markdownWordStats(this.kernel.state.doc, this.onWordStatsReady); }

  /** 专注模式：淡化非当前段落（纯透明度，不改变任何几何）。 */
  setFocusMode(enabled: boolean): void {
    const view = this.kernel.view;
    if (view) setFocusMode(view, enabled);
  }

  /** 打字机模式：编辑时光标行保持在视口垂直居中附近。 */
  setTypewriterMode(enabled: boolean): void {
    const view = this.kernel.view;
    if (view) setTypewriterMode(view, enabled);
  }

  /** 把文档位置呈现出来（视口窗口：目标在窗口外时先换窗）。窗口没接管时无事可做。 */
  private revealPosition(position: number): void {
    if (this.window?.isActive) this.window.revealPosition(position);
  }

  /**
   * 视口窗口的总开关（供对比与排障）：只在渲染预览形态有意义。
   * 返回是否真的有窗口可开可关。
   */
  setWindowEnabled(enabled: boolean): boolean {
    if (!this.window || this.destroyed || this.kernel.mode !== 'md') return false;
    if (enabled) this.window.start({ mounted: false }); else this.window.stop();
    return true;
  }

  /** 窗口状态（窗口里的真实块数、占位数、批次、换窗 / 按需换入耗时、分批重估在途状态、合并占位与布局表的一致性）：门禁与排障用。文档未窗口化时为 null。 */
  windowStats(): BlockWindowStats | null {
    return this.window ? this.window.stats() : null;
  }

  /**
   * 门禁与排障用：把选区落到文档位置 position（PM 的 TextSelection.near，与查找 / 大纲 / 键盘落点同一条路径）。
   * 即时渲染里目标块在窗口外时，窗口状态插件会在同一轮更新里先把它换进来再画选区。返回是否落点成功。
   */
  selectPosition(position: number): boolean {
    const view = this.kernel.view;
    if (!view || this.destroyed) return false;
    const doc = view.state.doc;
    const at = Math.max(0, Math.min(doc.content.size, position));
    view.dispatch(view.state.tr.setSelection(TextSelection.near(doc.resolve(at))));
    return true;
  }

  /**
   * 即时渲染按需视图的开关（C 阶段受控实验 同样是可整体关闭的对照）。
   * 开启：达到窗口化门槛的文档在即时渲染下也按视口窗口呈现，形态切换只改可编辑态、不整篇重建；
   * 关闭：即时渲染让位回整篇的默认渲染。正在即时渲染形态时当场生效（从整篇接管要整篇重建这一次）。
   * 返回是否有窗口可管。
   */
  setWindowEditingEnabled(enabled: boolean): boolean {
    if (!this.window || this.destroyed) return false;
    setWindowEditingEnabled(enabled);
    if (this.kernel.mode === 'wysiwyg') {
      if (enabled) this.window.start({ mounted: this.window.isMounted }); else this.window.stop();
    }
    return true;
  }

  /**
   * 门禁与排障用：立刻发出视口上下 marginPx 内各顶层块里还没开始的渲染请求，返回发出多少条。
   * 惰性请求靠相交观察器触发，而观察器的根外边距管不到滚动容器的裁剪——被容器裁掉的节点不会自己开始，
   * 整篇呈现的呈现状态因此依赖滚动历史。窗口开启 / 关闭两侧都这样触发一遍再等到位，比对的才是同一状态的内容。
   * 读者路径不会走到这里（窗口化时控制器只对离开窗口的块这么做）。
   */
  primeRenders(marginPx = 1200): number {
    const view = this.kernel.view;
    if (this.destroyed || !view) return 0;
    const box = this.scroller.getBoundingClientRect(), top = box.top - marginPx, bottom = box.bottom + marginPx;
    let started = 0;
    for (const element of view.dom.children) {
      if (element.nodeType !== 1) continue;
      const rect = (element as HTMLElement).getBoundingClientRect();
      if (!(rect.height > 0) || rect.bottom <= top || rect.top >= bottom) continue;
      started += startLazyRenders(element as HTMLElement);
    }
    return started;
  }

  /** 公式线程的运行统计（初始化耗时、请求数、补量次数、回落次数）：门禁与排障用。还没排过公式时为 null。 */
  mathStats() { return loadedRenderService()?.mathWorkerStatistics() ?? null; }

  /** 最近的公式线程协议事件（排障用）。 */
  mathTrace(): string[] { return loadedRenderService()?.mathWorkerTrace() ?? []; }

  /** 排障：公式缓存在途项。 */
  mathDebugState() { return loadedRenderService()?.__mathDebugState() ?? null; }

  /** 公式输出的规范化（门禁比较线程输出与主线程直出的字符串用）。 */
  mathNormalize(html: string): string { return normalizeMathSvg(html); }

  /** 公式线程的总开关（对比与排障）：关闭后公式一律在主线程排版。 */
  setMathWorkerEnabled(enabled: boolean): void { setDeferredMathWorkerEnabled(enabled); }

  get isDirty(): boolean { return this.kernel.dirty; }
  get isReadOnly(): boolean { return !this.kernel.editable; }
  get needle(): string { return this.find.needle; }

  /** 向右轨宿主提供数据的唯一方式。已销毁或内核尚未挂载时返回 null；
   *  渲染预览与即时渲染共用同一个滚动容器，原地切换形态时适配器保持有效，不需要重新占有。 */
  railAdapter(): MinimapAdapter | null {
    if (this.destroyed || !this.kernel.view) return null;
    // 带上视口窗口控制器：窗口接管后地图按布局表刻度取样，比例跳转经窗口同步换入目标块再定位
    this.rail ??= createPmRailAdapter(this.scroller, this.kernel, this.window ?? undefined);
    return this.rail;
  }

  /** 测试桥：清空图片本征尺寸记忆。记忆会让同一地址的图第二次出现时不再迟到，
   *  「迟到出图」的取证场景要先清空它才能从零复现。 */
  forgetImageSizes(): void { forgetImageSizes(); }
  getContent(): string { return this.kernel.getMarkdown(); }
  runFormat(command: MdFormatCmd): boolean {
    return !!this.kernel.view && runMarkdownFormat(this.kernel.view, command);
  }
  /** 捕获视口顶部首个可见顶层块及其相对视口顶的像素差，用于同文档切模零跳动校正。 */
  private captureTopBlockAnchor(): { element: HTMLElement; offsetPx: number } | null {
    const view = this.kernel.view;
    if (!view || !(this.scroller.clientHeight > 0)) return null;
    const scrollerRect = this.scroller.getBoundingClientRect();
    if (!(scrollerRect.height > 0)) return null;
    for (const child of view.dom.children) {
      if (!(child instanceof HTMLElement)) continue;
      const rect = child.getBoundingClientRect();
      if (!(rect.height > 0)) continue;
      if (rect.bottom > scrollerRect.top + 1) {
        return { element: child, offsetPx: rect.top - scrollerRect.top };
      }
    }
    return null;
  }

  /**
   * 渲染预览 ↔ 即时渲染原地切换：
   * - 切换前捕获滚动位置、上内边距与视口顶部可见块参照；
   * - 严禁主动抢焦或写入文首光标（切入后保持失焦态直至用户点击正文）；
   * - 切换后同步及下一帧在非用户滚动条件下校验恢复滚动偏移，将位移收敛在 2px 内。
   */
  setMode(mode: MarkdownRenderMode): void {
    if (this.destroyed || this.kernel.mode === mode) return;
    const view = this.kernel.view;
    if (!view) {
      this.kernel.setMode(mode);
      if (mode === 'wysiwyg') void ensureEmojiTable().catch(() => undefined);
      return;
    }
    const hadFocus = view.hasFocus();
    const beforeScrollTop = this.scroller.scrollTop;
    const readPaddingTop = (): number => parseFloat(getComputedStyle(view.dom).paddingTop) || 0;
    const beforePaddingTop = readPaddingTop();
    const topBlock = this.captureTopBlockAnchor();
    const scrollVersion = userScrollVersion(this.scroller);

    this.kernel.setMode(mode);
    // 切入即时渲染时非阻塞预热表情表，便于用户后续直接输入 :shortcode:
    if (mode === 'wysiwyg') void ensureEmojiTable().catch(() => undefined);

    if (!hadFocus && view.hasFocus()) view.dom.blur();

    const afterPaddingTop = readPaddingTop();
    const expectedScrollTop = Math.max(0, Math.min(this.extent(), beforeScrollTop + (afterPaddingTop - beforePaddingTop)));
    const restoreViewport = (): void => {
      if (this.destroyed || userScrollVersion(this.scroller) !== scrollVersion) return;
      if (topBlock?.element.isConnected) {
        const scrollerTop = this.scroller.getBoundingClientRect().top;
        const drift = (topBlock.element.getBoundingClientRect().top - scrollerTop) - topBlock.offsetPx;
        if (Math.abs(drift) > 1) {
          this.scroller.scrollTop = Math.max(0, Math.min(this.extent(), this.scroller.scrollTop + drift));
        }
        return;
      }
      if (Math.abs(this.scroller.scrollTop - expectedScrollTop) > 1) {
        this.scroller.scrollTop = expectedScrollTop;
      }
    };
    restoreViewport();
    cancelAnimationFrame(this.modeSettleFrame);
    this.modeSettleFrame = requestAnimationFrame(() => {
      this.modeSettleFrame = 0;
      restoreViewport();
    });
  }
  setReadOnly(locked: boolean): void { this.kernel.setReadOnly(locked); }
  openFindBar(seed = ''): void { this.find.show(seed); }
  findStep(direction: 1 | -1): void { this.find.step(direction); }

  /** 文档标题（与查找同一口径）；侧栏大纲与位置锚共用。 */
  headings() { return markdownHeadings(this.kernel.state.doc); }

  scrollToHeading(index: number): boolean {
    const heading = markdownHeadings(this.kernel.state.doc)[index];
    const view = this.kernel.view;
    // 目标在视口窗口外时先换窗：标题不在页面里就取不到它的几何
    if (heading) this.revealPosition(heading.position);
    const node = heading && view?.nodeDOM(heading.position);
    if (node?.nodeType !== Node.ELEMENT_NODE) return false;
    (node as Element).scrollIntoView({ block: 'start' });
    return true;
  }

  /** 当前阅读位置所在的标题序号（视口顶之前最近的标题；首个标题之前为 -1）。 */
  currentHeadingIndex(): number {
    return this.anchorNow().heading;
  }

  /**
   * 当前阅读位置的语义锚（定义见 prose-anchor.ts）。
   * 标题全部是文档的直接子节点时走二分：标题的纵向位置随序号单调，只需约 log₂(标题数) 次几何读取。
   * 全量停靠点（headingStops）要对每个标题读一次几何，标题上千的文档一次调用就是上百毫秒，
   * 而本锚在每个滚动帧、每次状态栏渲染里都被读取（真机实测dense-2m 挂载期 3 秒耗在这里）。
   * 有嵌套标题（引用 / 列表里）或 DOM 结构对不上时，退回全量。
   * 视口窗口接管时按顶层块序号表达：窗口外的高度是估的，窗口里的块才是量准的（见 window/block-anchor.ts）。
   */
  private anchorNow(): ProseAnchor {
    const top = this.scroller.scrollTop, extent = this.extent();
    const view = this.kernel.view, headings = this.headings();
    if (!view || !headings.length) return captureProseAnchor(top, [], extent);
    if (this.window?.isActive) {
      return anchorAtBlockPosition(blockPosition(this.window.addressAtTop()) ?? 0, view.state.doc.childCount, this.headingBlocks(),
        extent > 0 ? clamp01(top / extent) : 0);
    }
    if (headings.some(heading => heading.topLevelIndex < 0)) return captureProseAnchor(top, this.headingStops(), extent);
    const base = this.scroller.getBoundingClientRect().top - top;
    const children = view.dom.children;
    // 与 headingStops 相同的偏移校准（PM 可能在 view.dom 里夹少量非节点元素）
    const probeNode = view.nodeDOM(headings[0].position);
    const offset = probeNode ? Array.prototype.indexOf.call(children, probeNode) - headings[0].topLevelIndex : -1;
    if (offset < 0) return captureProseAnchor(top, this.headingStops(), extent);
    let measurable = true;
    const stopOf = (index: number): number => {
      const element = children[headings[index].topLevelIndex + offset];
      const value = element?.nodeType === Node.ELEMENT_NODE ? (element as Element).getBoundingClientRect().top - base : NaN;
      if (!Number.isFinite(value)) measurable = false;
      return value;
    };
    const ratio = extent > 0 ? clamp01(top / extent) : 0;
    // 最后一个「顶边不晚于视口顶」的标题（与 captureProseAnchor 的 stops[i] <= top + 1 同口径）
    let low = 0, high = headings.length;
    if (!(stopOf(0) <= top + 1)) return measurable ? { heading: -1, fraction: 0, ratio } : captureProseAnchor(top, this.headingStops(), extent);
    while (low + 1 < high) {
      const middle = (low + high) >> 1;
      if (stopOf(middle) <= top + 1) low = middle; else high = middle;
    }
    const start = stopOf(low);
    const end = low + 1 < headings.length ? stopOf(low + 1) : Math.max(start, extent);
    if (!measurable) return captureProseAnchor(top, this.headingStops(), extent);
    return { heading: low, fraction: end > start ? clamp01((top - start) / (end - start)) : 0, ratio };
  }

  /** 帧分发者读取的滚动几何：一帧一次读全——位置、视口、窗口范围与当前标题。
   *  同一帧内状态栏、大纲与右轨共用这份快照，不再各自重复读取标题几何。 */
  scrollFrameGeometry(): { scrollTop: number; scrollHeight: number; viewport: number; range: { from: number; to: number } | null; heading: number } {
    const range = this.window?.isActive ? this.window.windowRanges[0] : undefined;
    return {
      scrollTop: this.scroller.scrollTop,
      scrollHeight: this.scroller.scrollHeight,
      viewport: this.scroller.clientHeight,
      range: range ? { from: range.first, to: range.last } : null,
      heading: this.currentHeadingIndex(),
    };
  }

  getScrollFraction(): number {
    const extent = this.scroller.scrollHeight - this.scroller.clientHeight;
    return extent > 0 ? this.scroller.scrollTop / extent : 0;
  }

  restoreScrollFraction(fraction: number): void {
    const extent = Math.max(0, this.scroller.scrollHeight - this.scroller.clientHeight);
    this.scroller.scrollTop = Math.max(0, Math.min(1, fraction)) * extent;
  }

  /**
   * 当前阅读位置换算成源码行（1 起，含小数）：经标题桥——视口顶落在哪个标题区块内、
   * 区块内按比例折算到该标题到下一标题之间的源码行；首个标题之前按整体比例。
   * 文本经内核取（未编辑直接用原文；已编辑走 writer 并按 revision 缓存）。
   */
  sourceAnchorLine(): number | undefined {
    const text = this.getContent();
    const headings = sourceHeadings(text);
    const lines = countLines(text);
    const anchor = this.anchorNow();
    if (anchor.heading < 0) return 1 + anchor.ratio * Math.max(0, lines - 1);
    const head = headings[anchor.heading];
    if (!head) return undefined;
    const next = headings[anchor.heading + 1];
    const span = next ? next.line - head.line : Math.max(1, lines - head.line + 1);
    return head.line + anchor.fraction * Math.max(1, span);
  }

  /**
   * sourceAnchorLine 的逆运算：把源码行对应的阅读位置滚到视口顶（标题对不上时退回整体比例）。
   * `mapping` 决定区块内比例落在哪一段高度上：
   * - `anchor`（缺省）：与阅读位置锚（captureProseAnchor，末个区块以可滚动终点为界）互为逆运算——
   *   切回标签 / 换形态后按锚点行还原位置必须用它，否则位置会漂移。
   * - `content`：落在区块内容上（带行号打开、跳转到源码行用）。可滚动高度比内容总高短一个视口，
   *   按 `anchor` 折算时目标行之后的第一个块会离视口顶「比例 × 视口高」那么远——文档只有开头一个标题、
   *   目标在末尾附近时低出大半个视口（实机 doc.md:59 离视口顶 291px）。
   */
  scrollToSourceLine(line: number, mapping: 'anchor' | 'content' = 'anchor'): void {
    if (this.window?.isActive) { this.scrollToSourceLineWindowed(line); return; }
    const text = this.getContent();
    const headings = sourceHeadings(text);
    const lines = countLines(text);
    let heading = -1;
    for (let i = 0; i < headings.length; i++) {
      if (headings[i].line <= line) heading = i;
      else break;
    }
    // 目标像素按「当前」内容高度折算：NodeView（代码/MathJax/Mermaid）与字体可能晚于首帧改变
    // 高度，下一帧复核时必须重新折算——沿用首帧前算出的像素会落到别的源码行
    const targetTop = (): number => {
      const extent = mapping === 'content' ? this.scroller.scrollHeight : this.extent();
      if (heading < 0) return clamp01((line - 1) / Math.max(1, lines - 1)) * extent;
      const head = headings[heading].line;
      const next = headings[heading + 1]?.line ?? lines + 1;
      return proseAnchorTop({ heading, fraction: clamp01((line - head) / Math.max(1, next - head)), ratio: 0 }, this.headingStops(), extent);
    };
    cancelAnimationFrame(this.settleFrame);
    this.applyScrollTop(targetTop());
    this.settleFrame = requestAnimationFrame(() => {
      this.settleFrame = 0;
      if (!this.destroyed) this.applyScrollTop(targetTop());
    });
  }

  /**
   * 视口窗口接管时按顶层块序号落位（见 window/block-anchor.ts）：源码行经标题桥折成块序号坐标，
   * 再由窗口先呈现、按实测几何滚动、量准后校正——未呈现区域的高度估算不进落点。
   */
  private scrollToSourceLineWindowed(line: number): void {
    const window = this.window, count = this.kernel.state.doc.childCount;
    if (!window || !(count > 0)) return;
    const text = this.getContent();
    const position = blockPositionForLine(line, sourceHeadings(text), this.headingBlocks(), count, countLines(text));
    const index = Math.max(0, Math.min(count - 1, Math.floor(position)));
    cancelAnimationFrame(this.settleFrame);
    window.scrollToBlock(index, (position - index) * window.blockHeight(index));
  }

  /** 各标题所在的顶层块序号（与 headings() 同序）：顶层标题就是它的序号，嵌套标题取它所在的顶层块。按文档缓存。 */
  private headingBlocks(): number[] {
    const doc = this.kernel.state.doc;
    let blocks = headingBlockCache.get(doc);
    if (!blocks) {
      blocks = markdownHeadings(doc).map(heading => heading.topLevelIndex >= 0 ? heading.topLevelIndex : topBlockIndexAt(doc, heading.position));
      headingBlockCache.set(doc, blocks);
    }
    return blocks;
  }

  private applyScrollTop(top: number): void {
    this.scroller.scrollTop = clamp01(top / Math.max(1, this.extent())) * this.extent();
  }

  private extent(): number {
    return Math.max(0, this.scroller.scrollHeight - this.scroller.clientHeight);
  }

  /** 标题停靠点：各标题顶边相对滚动内容顶部的纵向偏移（与 headings() 同序、单调不减）。 */
  private headingStops(): number[] {
    const view = this.kernel.view;
    if (!view) return [];
    const base = this.scroller.getBoundingClientRect().top - this.scroller.scrollTop;
    // 顶层标题按序号直达 view.dom.children。view.nodeDOM(pos) 每次都要从头线性扫过全部顶层块，
    // 标题多的文档一次调用就是「标题数 × 顶层块数」的步数（本函数在每个滚动帧被调用）。
    // PM 可能在 view.dom 里夹少量非节点元素（选区分隔符、尾随换行），所以用一个顶层标题校准偏移，
    // 对不上就整体退回逐个 nodeDOM。
    const headings = this.headings();
    const children = view.dom.children;
    const probe = headings.find(heading => heading.topLevelIndex >= 0);
    let offset = -1;
    if (probe) {
      const probeNode = view.nodeDOM(probe.position);
      if (probeNode) offset = Array.prototype.indexOf.call(children, probeNode) - probe.topLevelIndex;
    }
    let last = 0;
    return headings.map(heading => {
      const direct = offset >= 0 && heading.topLevelIndex >= 0 ? children[heading.topLevelIndex + offset] : undefined;
      const node = direct ?? view.nodeDOM(heading.position);
      const top = node?.nodeType === Node.ELEMENT_NODE ? (node as Element).getBoundingClientRect().top - base : NaN;
      // 未挂载/不可测的标题以前一停靠点代替，保持刻度单调
      if (Number.isFinite(top)) last = top;
      return last;
    });
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    cancelAnimationFrame(this.settleFrame);
    cancelAnimationFrame(this.modeSettleFrame);
    this.listeners.abort();
    this.untrackUserScroll();
    this.hideLinkCard();
    this.find.destroy();
    this.window?.destroy();
    this.window = null;
    this.kernel.unmount();
    this.scroller.remove();
  }
}