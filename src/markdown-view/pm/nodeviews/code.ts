// pm/nodeviews/code.ts —— 代码块 NodeView。
// ProseMirror 的 code_block 节点是唯一持久数据源；本视图只负责呈现与瞬态的 CM 选区：
// 没有 contentDOM，CM 子实例没有自己的历史/查找/保存，撤销与保存统一走外层 PM。
// 本模块不静态依赖 CodeMirror：只读阅读面只挂静态 <pre>（可选可复制）；只有用户进入可编辑
// 代码块或把光标移入其中时，才动态加载 ./code-cm 建轻量 CM 子实例。
// 着色：静态 <pre> 与无 CM 语言包的语言（bash / go / kotlin…）都复用随包 highlight.js 的离线 Worker
//（../code-worker-client，与源码编辑面同一 Worker 协议）；token 只给 span 的 class 与 UTF-16 范围，源码只以文本节点进 DOM。
import { hasOwnKey } from '../../../common/has-own-key';
import type { Node as ProseMirrorNode } from 'prosemirror-model';
import { closeHistory } from 'prosemirror-history';
import { Plugin, NodeSelection, Selection, TextSelection } from 'prosemirror-state';
import type { EditorView, NodeView, NodeViewConstructor } from 'prosemirror-view';
import { writeClipboardTextChecked } from '../../../common/clipboard';
import { isCompositionKey } from '../../../common/composition-key';
import { batchDomWrite } from '../dom-batch';
import { t } from '../../../common/i18n';
import { codeLanguage, type CodeToken } from '../../code-tokens';
import { workerCodeTokens, type CodeHighlightPriority, type CodeHighlightRequestOptions } from '../../code-worker-client';
import { isReconfiguring } from '../reconfigure-guard';
import { blockPresented } from '../window/delivery-guard';
import type { CodeEditorHandle, CodeEditorHooks, CodeEditorUpdate } from './code-cm';
import { canonicalCodeLanguage, filterCodeLanguages, type CodeLanguageEntry } from './code-language-catalog';

/** 可识别的围栏语言（规范化名）；加载器在 ./code-cm.ts 的 CODE_LANGUAGE_LOADERS，键集一一对应。 */
export const CODE_LANGUAGES: readonly string[] = [
  'JSON', 'JavaScript', 'JSX', 'TypeScript', 'TSX', 'Markdown', 'YAML', 'XML', 'HTML', 'CSS', 'C', 'C++', 'Python', 'Rust', 'Java', 'SQL',
];
/** 语言自动补全下拉一次展示的候选数上限（纯内存过滤，1ms 内）。 */
const LANGUAGE_MENU_LIMIT = 12;
/** 候选列表与语言框的间距（与 styles.css 的 4px 一致）：算上下可用空间时一并扣除。 */
const LANGUAGE_MENU_GAP_PX = 4;
/** 候选列表高度上限的钳制区间（px）：太矮点不着，太高盖住正文。 */
const LANGUAGE_MENU_MIN_PX = 96, LANGUAGE_MENU_MAX_PX = 260;

/** 候选列表相对 .md-pm-scroll 可视区的展开方向与高度上限（data-model §3.2）。 */
interface LanguageMenuPlacement {
  openAbove: boolean;
  maxHeightPx: number;
}

/** 下方放不下（desired）且上方更宽裕时向上展开；高度上限取所用方向的空间并钳到 [96, 260]。 */
function languageMenuPlacement(desired: number, spaceAbove: number, spaceBelow: number): LanguageMenuPlacement {
  const openAbove = spaceBelow < desired && spaceAbove > spaceBelow;
  const available = openAbove ? spaceAbove : spaceBelow;
  return { openAbove, maxHeightPx: Math.min(LANGUAGE_MENU_MAX_PX, Math.max(LANGUAGE_MENU_MIN_PX, Math.floor(available))) };
}
/** 各语言框的下拉 id 序号：aria-controls / aria-activedescendant 要指向文档内唯一的 id。 */
let languageMenuSeq = 0;

const LANGUAGE_ALIASES: Record<string, string> = {
  c: 'C', h: 'C',
  'c++': 'C++', cc: 'C++', cpp: 'C++', cxx: 'C++', hpp: 'C++',
  css: 'CSS',
  html: 'HTML', htm: 'HTML',
  java: 'Java',
  javascript: 'JavaScript', js: 'JavaScript', mjs: 'JavaScript', cjs: 'JavaScript',
  jsx: 'JSX',
  json: 'JSON', jsonc: 'JSON',
  markdown: 'Markdown', md: 'Markdown',
  python: 'Python', py: 'Python',
  rust: 'Rust', rs: 'Rust',
  sql: 'SQL',
  typescript: 'TypeScript', ts: 'TypeScript', mts: 'TypeScript', cts: 'TypeScript',
  tsx: 'TSX',
  xml: 'XML',
  yaml: 'YAML', yml: 'YAML',
};

export function normalizeCodeLanguage(language: unknown): string {
  // 围栏信息串可能带扩展参数（如 `ts title=a.ts`），按首个词归一语言名
  const value = String(language ?? '').trim().split(/\s+/)[0] ?? '';
  if (!value) return '';
  // 自有属性才算别名：语言名撞上 Object 原型属性（constructor / toString…）时不能把继承来的函数当成语言名
  const key = value.toLowerCase();
  if (hasOwnKey(LANGUAGE_ALIASES, key)) return LANGUAGE_ALIASES[key];
  return CODE_LANGUAGES.includes(value) ? value : '';
}

/**
 * 复制契约（与 code-copy.ts 同义）：复制值只取持久文档里的代码文本，不从渲染 DOM 推导——
 * 高亮、语言标签、工具条与渲染换行都不得进入剪贴板。已终止的围栏内容恒以行尾结束
 * （PM 的 code_block 不含末尾换行；未闭合围栏落 raw_block，不经此处）。
 */
export function codeBlockCopyText(node: ProseMirrorNode): string {
  const text = node.textContent;
  return text && !text.endsWith('\n') ? `${text}\n` : text;
}

/**
 * 删除文档位置 position 处的代码块：换成空段落并把光标放进去（文档至少要留一个可编辑块；换成段落而非直接删掉，
 * 撤销一步即复原）；紧跟的块已是空段落时不重复留空段——直接删块、光标落进那个空段落。单步撤销。
 */
export function deleteCodeBlockAt(view: EditorView, position: number): boolean {
  const { state } = view, node = state.doc.nodeAt(position), paragraph = state.schema.nodes.paragraph;
  if (!view.editable || !node || node.type !== state.schema.nodes.code_block) return false;
  const $pos = state.doc.resolve(position), after = position + node.nodeSize;
  const next = state.doc.nodeAt(after);
  const tr = state.tr;
  if (next?.type === paragraph && !next.content.size && $pos.parent.canReplace($pos.index(), $pos.index() + 1)) {
    tr.delete(position, after).setSelection(TextSelection.create(tr.doc, position + 1));
  } else if ($pos.parent.canReplaceWith($pos.index(), $pos.index() + 1, paragraph)) {
    tr.replaceWith(position, after, paragraph.create()).setSelection(TextSelection.create(tr.doc, position + 1));
  } else {
    if (!$pos.parent.canReplace($pos.index(), $pos.index() + 1)) return false;
    tr.delete(position, after).setSelection(Selection.near(tr.doc.resolve(Math.min(position, tr.doc.content.size)), -1));
  }
  view.dispatch(closeHistory(tr.scrollIntoView()));
  view.focus();
  return true;
}

/**
 * Mod+Enter：跳出 position 处的代码块到下方——紧跟的块已是空段落就落进去，否则在代码块后方插入一个空段落；焦点交回外层。
 * 子编辑器挂上时由 CM 键位经 onExit 调到这里，没挂上时由外层键位调用：同一个动作，不存在第二条路径。
 */
export function exitCodeBlockBelow(view: EditorView, position: number): boolean {
  const { state } = view, node = state.doc.nodeAt(position);
  if (!view.editable || !node || node.type !== state.schema.nodes.code_block) return false;
  const after = position + node.nodeSize, next = state.doc.nodeAt(after);
  if (next?.type === state.schema.nodes.paragraph && !next.content.size) {
    view.dispatch(state.tr.setSelection(TextSelection.create(state.doc, after + 1)).scrollIntoView());
    view.focus();
    return true;
  }
  return insertParagraphAt(view, after);
}

/** 在文档位置 pos 插入空段落并把光标放进去、焦点交回外层（单步撤销）；父节点此处放不下段落时返回 false。 */
export function insertParagraphAt(view: EditorView, pos: number): boolean {
  const { state } = view, paragraph = state.schema.nodes.paragraph, $pos = state.doc.resolve(pos);
  if (!view.editable || !$pos.parent.canReplaceWith($pos.index(), $pos.index(), paragraph)) return false;
  const tr = state.tr.insert(pos, paragraph.create());
  view.dispatch(closeHistory(tr.setSelection(TextSelection.create(tr.doc, pos + 1)).scrollIntoView()));
  view.focus();
  return true;
}

export interface CodeNodeViewOptions {
  /** 测试/替代宿主钩子：按规范化语言名提供 CM 扩展。 */
  loadLanguage?(language: string): Promise<readonly unknown[]>;
  /** 测试/替代宿主钩子：无 CM 语言包的语言（如 bash）按原始语言名提供扩展（缺省走离线 Worker 着色）。 */
  loadFallbackLanguage?(language: string): Promise<readonly unknown[]>;
  /** 测试钩子：替换离线着色取值（缺省走共享 Worker；无 Worker 的环境解析为空）。 */
  highlight?(language: string, source: string, options?: CodeHighlightRequestOptions): Promise<readonly CodeToken[]>;
  /** 剪贴板通道；缺省走应用的原生/浏览器统一通道。 */
  copyText?(text: string): boolean | undefined | Promise<boolean | undefined>;
  /** 测试钩子：替换懒加载的 CM 子实例（缺省动态 import ./code-cm）。 */
  mountEditor?(host: HTMLElement, code: string, hooks: CodeEditorHooks): CodeEditorHandle | Promise<CodeEditorHandle>;
  /** CM 子实例加载失败（该代码块因此进不去、改不了；代码仍可选可复制）：块上会标出错误状态，宿主可据此走统一提示通道。 */
  onEditorError?(error: unknown, view: EditorView): void;
  /** 测试钩子：替换大代码块的视口测量，返回落在视口内的分块下标范围 [first, last]（没有则返回 null）。 */
  measureWindow?(chunkElements: HTMLElement[]): [number, number] | null;
}

const defaultMountEditor = (host: HTMLElement, code: string, hooks: CodeEditorHooks): Promise<CodeEditorHandle> =>
  import('./code-cm').then(module => module.mountCodeEditor(host, code, hooks));

/**
 * 静态着色分两档：小块一次画完；大块按行分块，只给视口附近的分块着色。
 * 着色 span 以万计时无障碍树随之膨胀——约 35 万字符的 JS 着色后有约 11 万个无障碍节点，读一次要 5–20 秒；
 * 机器上只要有读屏 / 远程桌面 / 输入法这类无障碍客户端，浏览器界面线程就被占住，整机随之卡顿。
 * 分块 + 视口窗口让 DOM 与无障碍节点都不随代码体积增长。
 *
 * 光不着色还不够：全篇只有一个大代码块的文档，顶层块窗口无从剪枝；视口外的分块哪怕只是纯文本，
 * 浏览器也要给每一行排一个文本框、在无障碍树里各建一个对象——40 万字符的 JS 约 2 万个节点，1 MB 约 4.4 万个。
 * 所以排版也按窗口来：视口窗口之外的分块不排版（content-visibility: hidden，文本留在 DOM 里），并按「行数 × 行高」
 * 锁定占位高度，滚动条总长、块高与逐块排版时一致；分块从离屏起步，挂载那一刻就没有几万行文本可排。
 */
const STATIC_HIGHLIGHT_MAX_CHARS = 8 * 1024;
const CODE_CHUNK_LINES = 200;
/** 视口上下各留这段距离：分块在进入视口前就已着色，正常滚动看不到「先纯文本后着色」的闪变。 */
const CODE_WINDOW_MARGIN_PX = 1000;
/** 每帧最多改写的分块数：一块的着色布局约 10–30ms，限速才不会在滚动时叠成长任务。 */
const CODE_CHUNK_WRITES_PER_FRAME = 2;
/** 排版窗口比着色窗口再向外多留的分块数：滚得很快时分块在进入着色窗口之前就已排版，不至于露出空白。 */
const CODE_LAYOUT_CHUNK_MARGIN = 1;
/** 排版引擎的最小长度单位（1/64 px）：锁定的占位高度对齐到它，与逐块排出来的高度逐块相等。 */
const LAYOUT_UNIT = 1 / 64;
/** 大代码块跨分片选区保护的安全跨度上界：避免全选时放开全量分片驻留导致 DOM 与无障碍树膨胀。 */
const PINNED_CHUNK_SPAN_LIMIT = 16;

/** 分块状态（chunkState）：0 窗口内纯文本；1 已着色；2 超长行不着色；3 离屏（不排版，占位高度锁定）。 */
const CHUNK_PLAIN = 0, CHUNK_HIGHLIGHTED = 1, CHUNK_OVERSIZED = 2, CHUNK_OFFSCREEN = 3;
/** 离屏分块的状态类（styles.css：content-visibility: hidden——文本留在 DOM 里，但不排版、不绘制、不进无障碍树）。 */
export const CODE_CHUNK_OFFSCREEN_CLASS = 'is-offscreen';

/**
 * 把源码按行切成至多 linesPerChunk 行的分块区间 [from, to)。分块以换行结尾、块尾换行留在块内：
 * 分块按块级显示时行数不变，跨块的选区文本与 textContent 都逐字等于原文。
 */
export function codeChunkRanges(text: string, linesPerChunk = CODE_CHUNK_LINES): Array<[number, number]> {
  const ranges: Array<[number, number]> = [];
  let from = 0, lines = 0;
  for (let index = 0; index < text.length; index++) {
    // 行数或字符数任一到上限就分块：静态着色只接得住小块，按行数切出来的块只要行稍长就会整块超限，
    // 结果是普通源码的大代码块永远不着色（只剩真正的超长单行会超限、保持纯文本）
    if (text.charCodeAt(index) !== 10 || (++lines < linesPerChunk && index + 1 - from < STATIC_HIGHLIGHT_MAX_CHARS)) continue;
    ranges.push([from, index + 1]);
    from = index + 1;
    lines = 0;
  }
  if (from < text.length) ranges.push([from, text.length]);
  return ranges;
}

/**
 * 分块 [from, to) 的行数：静态区是不换行的 pre，分块高度 = 行数 × 行高，离屏分块据此锁定占位高度。
 * 块尾换行结束最后一行，不另起空行（与分块按块级显示时的行数一致）。
 */
export function codeChunkLineCount(text: string, from: number, to: number): number {
  let lines = 1;
  for (let index = from; index < to; index++) {
    if (text.charCodeAt(index) === 10 && index + 1 < to) lines++;
  }
  return lines;
}

/**
 * 把 text 的 [from, to) 段落里的 token 画成「带 class 的 span 文本节点」，token 之间的源码是纯文本节点；
 * 拼起来逐字等于 text.slice(from, to)。token 须按起点升序；重叠或越界的 token 截到合法范围。
 */
export function highlightedFragment(document: Document, text: string, tokens: readonly CodeToken[], from: number, to: number): DocumentFragment {
  const fragment = document.createDocumentFragment();
  let low = 0, high = tokens.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (tokens[middle].to <= from) low = middle + 1;
    else high = middle;
  }
  let position = from;
  for (let index = low; index < tokens.length; index++) {
    const token = tokens[index];
    if (token.from >= to) break;
    const start = Math.max(token.from, position), end = Math.min(token.to, to);
    if (end <= start) continue;
    if (start > position) fragment.appendChild(document.createTextNode(text.slice(position, start)));
    const span = document.createElement('span');
    span.className = token.classes;
    span.textContent = text.slice(start, end);
    fragment.appendChild(span);
    position = end;
  }
  if (position < to) fragment.appendChild(document.createTextNode(text.slice(position, to)));
  return fragment;
}

const defaultLoadLanguage = (language: string): Promise<readonly unknown[]> =>
  import('./code-cm').then(module => module.codeLanguageExtensions(language));

const defaultLoadFallbackLanguage = (language: string): Promise<readonly unknown[]> =>
  import('./code-cm').then(module => [module.workerLanguageExtensions(language)]);

const nodeViews = new WeakMap<EditorView, Set<CodeBlockNodeView>>();
/** 各代码块的横向滚动位置（按文档节点记）：分块窗口换出再换入同一块时行首不跳回。 */
const scrollMemory = new WeakMap<ProseMirrorNode, number>();
/** 各代码块静态区的 <code> 元素 → 其 NodeView：「复制选区」要经由它把离屏分块亮出来（见 revealOffscreenCodeChunks）。 */
const codeOwners = new WeakMap<Element, CodeBlockNodeView>();

/**
 * 让页面选区碰到的离屏分块亮成纯文本，返回是否有分块被亮出。
 * 不排版的内容不进页面选区的文本：选区跨过离屏分块时直接取页面选区会静默缺一段（Chromium 实证），
 * 所以「复制选区」先调用这里，再照旧取页面选区。亮出的分块仍是纯文本，下一次窗口计算把还在窗口外的收回。
 */
export function revealOffscreenCodeChunks(root: ParentNode, range: Range): boolean {
  let revealed = false;
  root.querySelectorAll<HTMLElement>(`.md-code-chunk.${CODE_CHUNK_OFFSCREEN_CLASS}`).forEach(chunk => {
    if (chunk.parentElement && range.intersectsNode(chunk) && codeOwners.get(chunk.parentElement)?.revealChunk(chunk)) revealed = true;
  });
  return revealed;
}

/**
 * ProseMirror owns code_block. This view owns only presentation and the transient CM selection.
 * There is deliberately no contentDOM and no CM history/search/save extension.
 */
export class CodeBlockNodeView implements NodeView {
  readonly dom: HTMLElement;
  /** CM 子实例句柄；未进入编辑前为空（静态只读呈现）。 */
  editor?: CodeEditorHandle;
  updating = false;

  private readonly toolbar: HTMLElement;
  private readonly codeHost: HTMLElement;
  private readonly staticCode: HTMLElement;
  private readonly languageInput: HTMLInputElement;
  private readonly copyButton: HTMLButtonElement;
  private readonly listeners = new AbortController();
  private readonly loadLanguage: (language: string) => Promise<readonly unknown[]>;
  private readonly loadFallbackLanguage: (language: string) => Promise<readonly unknown[]>;
  private readonly highlight: (language: string, source: string, options?: CodeHighlightRequestOptions) => Promise<readonly CodeToken[]>;
  private readonly customHighlight: boolean;
  private readonly copyText: (text: string) => boolean | undefined | Promise<boolean | undefined>;
  private readonly mountEditor: NonNullable<CodeNodeViewOptions['mountEditor']>;
  private readonly onEditorError: CodeNodeViewOptions['onEditorError'];
  /** 子编辑器加载失败的标记（工具条上的警示标）；块上另有 data-editor-error 状态。 */
  private readonly errorMark: HTMLElement;
  /** 规范化后的 CM 语言名（CODE_LANGUAGES 之一）；无 CM 语言包时为空串。 */
  private language: string;
  /** 离线高亮器口径的语言名（codeLanguage：sh/shell/zsh → bash；未知语言原样交 Worker 判定）。 */
  private rawLanguage: string;
  private editable: boolean;
  private destroyed = false;
  private generation = 0;
  private languageGeneration = 0;
  /** 大块的分块区间 [from, to) 与各块状态（CHUNK_PLAIN / CHUNK_HIGHLIGHTED / CHUNK_OVERSIZED / CHUNK_OFFSCREEN，见文件中部）；小块为空。 */
  private chunks: Array<[number, number]> | null = null;
  private chunkState: Uint8Array | null = null;
  private codeTokens: readonly CodeToken[] = [];
  private codeText = '';
  /** Worker 已返回但因用户正在拖选该代码块而暂缓落盘的高亮结果。 */
  private pendingTokens: readonly CodeToken[] | null = null;
  /** 当前高亮代次对应的取消信号：文本/语言变化或节点销毁时自动取消过期请求。 */
  private highlightAbort: AbortController | null = null;
  /** 选区延后着色期间挂在 document 上的一次性 selectionchange 监听控制器。 */
  private deferredSelection: { controller: AbortController; retry: () => void } | null = null;
  private staticPress: AbortController | null = null;
  /** 整篇呈现下视口外小代码块的按需着色观察器。 */
  private visibilityObserver: IntersectionObserver | null = null;
  private windowFrame = 0;
  /** 静态区的裁剪祖先（滚动容器等）；窗口 = 这些矩形的交集，尺寸变化时重算。 */
  private clipChain: HTMLElement[] | null = null;
  private windowObserver: IntersectionObserver | null = null;
  /** 分块的大代码块才有的全局监听（scroll / selectionchange / resize）：改回小块或销毁时整体摘掉。 */
  private windowListeners: AbortController | null = null;
  /** 交叉观察器是否已通知过：首次通知（挂载）当场算一次窗口，不等下一帧。 */
  private windowOpened = false;
  /** 每行排版高度（px），离屏分块的占位高度 = 行数 × 它；0 = 未知（此时不锁高度，量到后补）。 */
  private lineHeightPx = 0;
  /** 窗口尺寸变了（缩放、字号）：行高可能跟着变，下一次窗口计算重量一次并重锁离屏分块。 */
  private lineHeightStale = false;
  private readonly measureWindow: CodeNodeViewOptions['measureWindow'];
  private editorLoading = false;
  /** 最近一次子实例加载失败：此后只有用户的点击才重试，选区移入不再反复重载同一个失败的模块。 */
  private editorFailed = false;
  private pendingSelection?: { anchor: number; head: number };
  private copyReset?: ReturnType<typeof setTimeout>;
  /** 独立的文档流底栏（右下角）：承载语言框与候选列表，不与右上角复制条或横向滚动条抢位置。 */
  private readonly footer: HTMLElement;
  private readonly languageAnchor: HTMLElement;
  /** 语言自动补全下拉（挂在底栏锚点下方）：当前候选、高亮项与开关态。 */
  private readonly languageMenu: HTMLElement;
  private languageOptions: readonly CodeLanguageEntry[] = [];
  private languageActive = 0;
  private languageOpen = false;
  /** 下拉打开期间才挂的滚动 / 缩放监听：关闭即摘，平时代码块不监听全局事件。 */
  private menuListeners: AbortController | null = null;

  constructor(
    public node: ProseMirrorNode,
    readonly view: EditorView,
    readonly getPos: () => number | undefined,
    options: CodeNodeViewOptions = {},
  ) {
    this.editable = view.editable;
    this.language = normalizeCodeLanguage(node.attrs.lang);
    this.rawLanguage = codeLanguage(String(node.attrs.lang ?? ''));
    this.loadLanguage = options.loadLanguage ?? defaultLoadLanguage;
    this.loadFallbackLanguage = options.loadFallbackLanguage ?? defaultLoadFallbackLanguage;
    this.customHighlight = typeof options.highlight === 'function';
    this.highlight = options.highlight ?? workerCodeTokens;
    this.copyText = options.copyText ?? writeClipboardTextChecked;
    this.mountEditor = options.mountEditor ?? defaultMountEditor;
    this.onEditorError = options.onEditorError;
    this.measureWindow = options.measureWindow;

    const document = view.dom.ownerDocument;
    this.dom = document.createElement('div');
    this.dom.className = 'md-code-node';
    this.dom.dataset.language = String(node.attrs.lang ?? '');

    this.toolbar = document.createElement('div');
    this.toolbar.className = 'md-code-toolbar';
    this.toolbar.contentEditable = 'false';

    this.languageInput = document.createElement('input');
    this.languageInput.className = 'md-code-language';
    this.languageInput.setAttribute('aria-label', t('md.code.language'));
    this.languageInput.placeholder = t('md.code.language');
    this.languageInput.spellcheck = false;
    this.languageInput.autocomplete = 'off';
    this.languageInput.value = String(node.attrs.lang ?? '');

    this.copyButton = document.createElement('button');
    this.copyButton.type = 'button';
    this.copyButton.className = 'md-code-copy';
    this.copyButton.textContent = t('md.code.copy');
    this.copyButton.title = t('ctx.copyCode');
    this.copyButton.setAttribute('aria-label', t('ctx.copyCode'));
    this.errorMark = document.createElement('span');
    this.errorMark.className = 'md-code-editor-error';
    this.errorMark.setAttribute('role', 'status');
    this.errorMark.textContent = t('action.unavailable');
    this.errorMark.hidden = true;
    // 工具条是悬浮在代码卡片上的控件，不是文档内容：拖选跨过代码块时，按钮的文字不得进选区
    //（工具条不得进入剪贴板）。渲染预览里跨代码块选区曾每块多出一行「复制」
    for (const control of [this.copyButton, this.errorMark]) {
      control.style.userSelect = 'none';
      control.style.webkitUserSelect = 'none';
    }
    this.toolbar.append(this.errorMark, this.copyButton);

    this.codeHost = document.createElement('div');
    this.codeHost.className = 'md-code-editor-host';
    this.staticCode = document.createElement('pre');
    this.staticCode.className = 'md-code-static';
    this.codeHost.append(this.staticCode);
    // 卡片（边框盒）只装悬浮工具条与代码；语言标签与自动补全放在文档流底栏，挂在卡片下方右对齐——不压代码、不占卡片内的一行
    this.footer = document.createElement('div');
    this.footer.className = 'md-code-footer';
    this.footer.contentEditable = 'false';
    this.footer.style.userSelect = 'none';
    this.footer.style.webkitUserSelect = 'none';
    this.languageAnchor = document.createElement('div');
    this.languageAnchor.className = 'md-code-lang-anchor';
    this.footer.append(this.languageAnchor);
    const box = document.createElement('div');
    box.className = 'md-code-box';
    box.append(this.toolbar, this.codeHost);
    this.dom.append(box, this.footer);
    this.renderPlain(node.textContent);
    void this.paintStatic(node.textContent);
    const savedScrollLeft = scrollMemory.get(node);
    if (savedScrollLeft) this.restoreStaticScroll(savedScrollLeft);

    const signal = this.listeners.signal;
    // 视口窗口的监听只为分块的大代码块挂（见 syncWindowListeners）：小代码块不监听任何全局事件
    this.syncWindowListeners();
    this.staticCode.addEventListener('mousedown', event => {
      if (event.button === 0 && !this.view.editable && !this.chunks && !this.staticCode.firstElementChild) {
        this.protectDragStart();
      }
    }, { signal });
    this.codeHost.addEventListener('mousedown', event => {
      if (!this.view.editable || this.destroyed) return;
      const point = event instanceof MouseEvent && (event.clientX || event.clientY)
        ? { x: event.clientX, y: event.clientY } : undefined;
      this.ensureEditor(point, true);
    }, { signal });
    this.languageMenu = document.createElement('div');
    this.languageMenu.className = 'md-code-lang-menu';
    this.languageMenu.id = `md-code-lang-${++languageMenuSeq}`;
    this.languageMenu.setAttribute('role', 'listbox');
    this.languageMenu.setAttribute('aria-label', t('md.code.languageOptions'));
    this.languageMenu.hidden = true;
    this.languageInput.setAttribute('role', 'combobox');
    this.languageInput.setAttribute('aria-autocomplete', 'list');
    this.languageInput.setAttribute('aria-controls', this.languageMenu.id);
    this.languageInput.setAttribute('aria-expanded', 'false');
    // 候选行上按下时不夺走语言框的焦点（焦点一走下拉就收起，点击就落空）；抬起时按候选项提交
    this.languageMenu.addEventListener('mousedown', event => event.preventDefault(), { signal });
    this.languageMenu.addEventListener('click', event => {
      const option = (event.target as Element | null)?.closest<HTMLElement>('[role="option"]');
      const entry = option && this.languageOptions[Number(option.dataset.index)];
      if (entry) this.confirmLanguage(entry);
    }, { signal });
    this.languageAnchor.append(this.languageInput, this.languageMenu);
    this.languageInput.addEventListener('change', () => this.commitLanguage(), { signal });
    this.languageInput.addEventListener('focus', () => this.openLanguageMenu(), { signal });
    this.languageInput.addEventListener('input', () => this.openLanguageMenu(), { signal });
    this.languageInput.addEventListener('blur', () => this.closeLanguageMenu(), { signal });
    this.languageInput.addEventListener('keydown', (event: KeyboardEvent) => {
      // 组字期间方向键与回车归输入法候选窗：不拦截、不确认、不关闭（含未正确置 isComposing 的 229 键）
      if (isCompositionKey(event)) return;
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault();
        if (!this.languageOpen) this.openLanguageMenu();
        else this.moveLanguageActive(event.key === 'ArrowDown' ? 1 : -1);
      } else if (event.key === 'Enter' || event.key === 'Tab') {
        event.preventDefault();
        this.confirmLanguage();
      } else if (event.key === 'Escape') {
        event.preventDefault();
        this.restoreLanguage();
      }
    }, { signal });
    this.copyButton.addEventListener('click', () => { void this.copyCode(); }, { signal });

    let instances = nodeViews.get(view);
    if (!instances) {
      instances = new Set();
      nodeViews.set(view, instances);
    }
    instances.add(this);
    this.syncEditable();
  }

  /**
   * Lazily create the CM sub-editor: only on editable interaction or when PM moves the selection inside.
   * `explicit` 是用户的点击：上一次加载失败后只有点击才重试（见 editorFailed）。
   */
  ensureEditor(point?: { x: number; y: number }, explicit = false): void {
    if (this.destroyed || !this.view.editable) return;
    if (this.editor) {
      if (point) this.editor.focus(point);
      return;
    }
    if (this.editorLoading || (this.editorFailed && !explicit)) return;
    this.editorLoading = true;
    const generation = this.generation;
    void Promise.resolve()
      .then(() => this.mountEditor(this.codeHost, this.node.textContent, this.editorHooks()))
      .then(editor => {
        if (this.destroyed || generation !== this.generation) {
          editor.destroy(); // 迟到的子实例不得挂在已销毁/已换代的节点上
          return;
        }
        this.editor = editor;
        this.editorLoading = false;
        this.editorFailed = false;
        delete this.dom.dataset.editorError;
        this.errorMark.hidden = true;
        // 静态区已横向滚动到长行深处：位置先取下来，收起静态区后交给内嵌 CM，点击进入不跳回行首
        const scrollLeft = this.staticCode.scrollLeft;
        this.staticCode.hidden = true;
        this.staticCode.style.display = 'none';
        editor.setEditable(this.editable);
        this.applyLanguage();
        // 子实例按加载时的代码创建；期间外层可能已变更：以 PM 当前文本为准对齐
        this.syncEditorText(this.node.textContent);
        const pending = this.pendingSelection;
        this.pendingSelection = undefined;
        if (pending) editor.setSelection(pending.anchor, pending.head);
        editor.focus(point);
        this.setEditorScrollLeft(scrollLeft);
      })
      .catch(error => {
        // 迟到的失败（节点已销毁 / 已换代）已经没有可标记的对象
        if (this.destroyed || generation !== this.generation) return;
        this.editorLoading = false;
        this.editorFailed = true;
        // 加载失败不静默：保持静态呈现（仍可选可复制），在块上标出错误状态并上报宿主
        this.dom.dataset.editorError = 'true';
        this.errorMark.title = error instanceof Error ? error.message : String(error);
        this.errorMark.hidden = false;
        console.warn(`Markdown code editor unavailable (language "${String(this.node.attrs.lang ?? '')}")`, error);
        this.onEditorError?.(error, this.view);
      });
  }

  /** 把静态区的横向滚动位置交给内嵌 CM（长行不再跳回行首，横向滚动条也不会闪没）。 */
  private setEditorScrollLeft(left: number): void {
    if (!(left > 0)) return;
    const scroller = this.codeHost.querySelector<HTMLElement>('.cm-scroller');
    if (scroller) scroller.scrollLeft = left;
  }

  /** 重建后把横向滚动位置写回静态区；脱离文档时浏览器会把 scrollLeft 钳回 0，挂上后再补一次。 */
  private restoreStaticScroll(left: number): void {
    this.staticCode.scrollLeft = left;
    this.dom.ownerDocument.defaultView?.requestAnimationFrame(() => {
      if (this.destroyed || this.editor || !this.staticCode.isConnected) return;
      if (this.staticCode.scrollLeft !== left) this.staticCode.scrollLeft = left;
    });
  }

  private editorHooks(): CodeEditorHooks {
    return {
      onUserUpdate: update => this.forwardEditor(update),
      onEscape: direction => this.escape(direction),
      onExit: () => this.exitBelow(),
      onEmptyBackspace: () => this.deleteEmptySelf(),
      onSelectedDelete: () => this.deleteSelectedSelf(),
    };
  }

  /**
   * 光标在块首 / 块尾再按方向键：选区移到外层。代码块在文档末尾 / 开头时外侧没有可落光标的块——
   * 此前按 Selection.near 取最近文本位置，文末会被弹回代码块内部（写完文末的代码块就再也出不去）：在后方 / 前方补一个空段落并落进去。
   */
  private escape(direction: -1 | 1): boolean {
    const view = this.view;
    if (this.destroyed || !view.editable) return false;
    const position = this.getPos();
    if (position == null) return false;
    const doc = view.state.doc, end = position + this.node.nodeSize;
    if (direction > 0 ? end >= doc.content.size : position <= 0) {
      if (insertParagraphAt(view, direction > 0 ? end : position)) return true;
    }
    const selection = Selection.near(doc.resolve(direction < 0 ? position : end), direction);
    view.dispatch(view.state.tr.setSelection(selection).scrollIntoView());
    view.focus();
    return true;
  }

  /** Mod+Enter：跳出代码块到下方（见 exitCodeBlockBelow）。 */
  private exitBelow(): boolean {
    const position = this.getPos();
    return !this.destroyed && position != null && exitCodeBlockBelow(this.view, position);
  }

  /** 空代码块内按 Backspace（子编辑器只在块空、选区空、非组字期才请求）：整块换成空段落，光标落进去。 */
  private deleteEmptySelf(): boolean {
    const position = this.getPos();
    if (this.destroyed || this.node.content.size || position == null) return false;
    return deleteCodeBlockAt(this.view, position);
  }

  /** 外层整块选中（NodeSelection 选中本块）时的 Backspace / Delete：由子编辑器键位最先转来，删整块、换成空段落。 */
  private deleteSelectedSelf(): boolean {
    const selection = this.view.state.selection;
    const position = this.getPos();
    if (this.destroyed || !(selection instanceof NodeSelection) || position !== selection.from) return false;
    return deleteCodeBlockAt(this.view, position);
  }

  /** 打开语言候选：按当前输入过滤离线目录，高亮第一项。只读面永不打开。 */
  private openLanguageMenu(): void {
    if (this.destroyed || !this.view.editable) return;
    this.languageOptions = filterCodeLanguages(this.languageInput.value.trim(), LANGUAGE_MENU_LIMIT);
    this.languageActive = 0;
    this.languageOpen = true;
    const document = this.dom.ownerDocument;
    this.languageMenu.replaceChildren();
    this.languageOptions.forEach((entry, index) => {
      const option = document.createElement('div');
      option.className = 'md-code-lang-option';
      option.id = `${this.languageMenu.id}-${index}`;
      option.dataset.index = String(index);
      option.setAttribute('role', 'option');
      const label = document.createElement('span'), id = document.createElement('span');
      label.className = 'md-code-lang-option-label'; label.textContent = entry.label;
      id.className = 'md-code-lang-option-id'; id.textContent = entry.id;
      option.append(label, id);
      this.languageMenu.append(option);
    });
    if (!this.languageOptions.length) {
      // 无匹配：回车按输入原样提交自定义语言名，清空回纯文本
      const hint = document.createElement('div');
      hint.className = 'md-code-lang-hint';
      hint.setAttribute('role', 'status');
      hint.textContent = t('md.code.languageNoMatch');
      this.languageMenu.append(hint);
    }
    this.languageMenu.hidden = false;
    this.dom.classList.add('is-lang-open');
    this.languageInput.setAttribute('aria-expanded', 'true');
    this.highlightLanguageActive();
    this.placeLanguageMenu();
    this.watchMenuPlacement();
  }

  private closeLanguageMenu(): void {
    this.languageOpen = false;
    this.languageMenu.hidden = true;
    this.dom.classList.remove('is-lang-open');
    this.languageInput.setAttribute('aria-expanded', 'false');
    this.languageInput.removeAttribute('aria-activedescendant');
    this.menuListeners?.abort();
    this.menuListeners = null;
    this.languageMenu.classList.remove('is-above');
    this.languageMenu.style.maxHeight = '';
  }

  /** 下拉打开期间才监听滚动与窗口缩放：只在打开时挂，关闭即摘，平时代码块不监听全局事件。 */
  private watchMenuPlacement(): void {
    if (this.menuListeners) return;
    const controller = new AbortController();
    this.menuListeners = controller;
    const document = this.dom.ownerDocument;
    // scroll 不冒泡：捕获阶段才接得到任意滚动祖先（含 .md-pm-scroll 自身）
    document.addEventListener('scroll', () => this.placeLanguageMenu(), { capture: true, passive: true, signal: controller.signal });
    document.defaultView?.addEventListener('resize', () => this.placeLanguageMenu(), { signal: controller.signal });
  }

  /**
   * 按 .md-pm-scroll 的可视边界决定候选列表向下还是向上展开（data-model §3.2）：
   * 下方放不下且上方更宽裕时加 .is-above；可用空间钳到 [96, 260]，避免被视口底边裁切。
   */
  private placeLanguageMenu(): void {
    if (this.destroyed || !this.languageOpen) return;
    const frame = this.dom.ownerDocument.defaultView;
    if (!frame) return;
    const anchor = this.languageAnchor.getBoundingClientRect();
    const clip = this.dom.closest<HTMLElement>('.md-pm-scroll');
    const bounds = clip?.getBoundingClientRect();
    const top = bounds && bounds.height > 0 ? bounds.top : 0;
    const bottom = bounds && bounds.height > 0 ? bounds.bottom : frame.innerHeight;
    const desired = Math.max(this.languageMenu.scrollHeight, this.languageMenu.getBoundingClientRect().height);
    const spaceBelow = bottom - anchor.bottom - LANGUAGE_MENU_GAP_PX;
    const spaceAbove = anchor.top - LANGUAGE_MENU_GAP_PX - top;
    const placement = languageMenuPlacement(desired, spaceAbove, spaceBelow);
    this.languageMenu.classList.toggle('is-above', placement.openAbove);
    this.languageMenu.style.maxHeight = `${placement.maxHeightPx}px`;
  }

  /** 高亮项在候选里循环移动（方向键上下翻转）；高亮项的 id 挂到语言框的 aria-activedescendant 上。 */
  private highlightLanguageActive(): void {
    const options = this.languageMenu.querySelectorAll<HTMLElement>('[role="option"]');
    if (!options.length) { this.languageInput.removeAttribute('aria-activedescendant'); return; }
    this.languageActive = (this.languageActive + options.length) % options.length;
    options.forEach((element, index) => {
      const active = index === this.languageActive;
      element.classList.toggle('is-active', active);
      element.setAttribute('aria-selected', String(active));
      if (active) this.languageInput.setAttribute('aria-activedescendant', element.id);
      if (active) options[index].scrollIntoView?.({ block: 'nearest' });
    });
  }

  private moveLanguageActive(delta: number): void {
    this.languageActive += delta;
    this.highlightLanguageActive();
  }

  /** 确认：有候选就提交高亮项的规范名（别名随之归一）；没有命中就按输入原样提交自定义名称（清空即回纯文本）。随后收起、焦点交回代码编辑区。 */
  private confirmLanguage(entry?: CodeLanguageEntry): void {
    // 输入框为空且未用方向键挑选：回车即回到纯文本，不替用户猜常见语言
    const picked = entry ?? (this.languageInput.value.trim() || this.languageActive > 0 ? this.languageOptions[this.languageActive] : undefined);
    const raw = this.languageInput.value.trim();
    this.languageInput.value = picked ? picked.id : canonicalCodeLanguage(raw) ?? raw;
    this.commitLanguage();
    this.closeLanguageMenu();
    this.focusEditor();
  }

  /** 取消：语言框恢复原值、下拉收起，焦点交回代码编辑区。 */
  private restoreLanguage(): void {
    this.languageInput.value = String(this.node.attrs.lang ?? '');
    this.closeLanguageMenu();
    this.focusEditor();
  }

  private focusEditor(): void {
    if (this.destroyed || !this.view.editable) return;
    if (this.editor) this.editor.focus();
    else this.ensureEditor();
  }

  private withUpdating(run: () => void): void {
    const previous = this.updating;
    this.updating = true;
    try {
      run();
    } finally {
      this.updating = previous;
    }
  }

  /** Map every CM change batch into exactly one live-position PM transaction. */
  private forwardEditor(update: CodeEditorUpdate): void {
    if (this.destroyed || this.updating || !this.editor) return;
    if (update.docChanged && !this.view.editable) return;
    const position = this.getPos();
    if (position == null) return;

    const contentStart = position + 1;
    const selectionFrom = contentStart + update.selection.from;
    const selectionTo = contentStart + update.selection.to;
    const current = this.view.state.selection;
    if (!update.docChanged && current.from === selectionFrom && current.to === selectionTo) return;

    const transaction = this.view.state.tr;
    let offset = contentStart;
    for (const { fromA, toA, fromB, toB, inserted } of update.changes) {
      if (inserted.length) {
        transaction.replaceWith(offset + fromA, offset + toA, this.view.state.schema.text(inserted));
      } else {
        transaction.delete(offset + fromA, offset + toA);
      }
      // 新旧文档长度差 = (toB - fromB) - (toA - fromA)：多处变更时后续偏移才能逐条对齐
      offset += (toB - fromB) - (toA - fromA);
    }
    const from = Math.max(0, Math.min(selectionFrom, transaction.doc.content.size));
    const to = Math.max(0, Math.min(selectionTo, transaction.doc.content.size));
    transaction.setSelection(TextSelection.create(transaction.doc, from, to));
    this.withUpdating(() => this.view.dispatch(transaction));
  }

  setSelection(anchor: number, head: number, root?: Document | ShadowRoot): void {
    if (this.destroyed || (!this.editable && !this.editor)) return;
    if (!this.editor) {
      // 子实例尚未就位：记住选区，加载完成后落位。
      // 同时立即把浏览器 DOM 选区折叠进本块静态区，避免删除旧段落后 DOM 选区孤立留在外层
      // .ProseMirror 的大子索引处，导致 Blink FrameSelection 回扫数千窗口占位节点并拉偏光标。
      const docRoot = root && 'getSelection' in root ? (root as Document) : this.dom.ownerDocument;
      const selection = docRoot.getSelection?.();
      if (selection && this.staticCode.isConnected) {
        try { selection.collapse(this.staticCode, 0); } catch { /* 受限或脱离宿主下忽略 */ }
      }
      this.pendingSelection = { anchor, head };
      this.ensureEditor();
      return;
    }
    const editor = this.editor;
    this.withUpdating(() => editor.setSelection(anchor, head));
    if (this.view.editable) editor.focus();
  }

  selectNode(): void {
    this.dom.classList.add('ProseMirror-selectednode');
    // 整块选中时不把焦点送进子编辑器：送进去后 Backspace 落在 CM 的空选区上，删不掉整块（删法见 stopEvent 与 codeBlockPlugin）
    this.editor?.setSelection(0, this.node.content.size);
  }

  deselectNode(): void {
    this.dom.classList.remove('ProseMirror-selectednode');
  }

  /** Only component events are stopped. Global commands and boundary motion belong to PM. */
  stopEvent(event: Event): boolean {
    const target = event.target as globalThis.Node | null;
    if (!target || (target !== this.dom && !this.dom.contains(target))) return false;
    if (event.type === 'keydown') {
      const keyEvent = event as KeyboardEvent;
      const key = keyEvent.key.toLowerCase();
      const mod = keyEvent.ctrlKey || keyEvent.metaKey;
      // 撤销 / 重做 / 保存由外层统一处理：在 PM 与 CM 之间绝不双执行
      if (mod && (key === 'z' || key === 'y' || key === 's')) return false;
      // 整块选中（NodeSelection）时 Backspace / Delete 删的是整块：交给外层。子编辑器还没挂上时 Mod+Enter 也由外层处理
      //（挂上之后由 CM 键位经 onExit 单一路径处理，不再让外层双执行）
      const selection = this.view.state.selection;
      if ((key === 'backspace' || key === 'delete') && selection instanceof NodeSelection && this.getPos() === selection.from) return false;
      if (mod && key === 'enter' && !this.editor) return false;
      if (this.editor?.isBoundaryKey(keyEvent)) return false;
    }
    return true;
  }

  /** No child DOM is PM-managed; CM/control mutations and selections must not be reparsed. */
  ignoreMutation(mutation: import('prosemirror-view').ViewMutationRecord): boolean {
    const target = mutation.target as globalThis.Node;
    return target === this.dom || this.dom.contains(target);
  }

  update(node: ProseMirrorNode): boolean {
    if (this.destroyed || node.type !== this.node.type) return false;
    const previousLanguage = this.language;
    const previousRaw = this.rawLanguage;
    this.node = node;
    this.language = normalizeCodeLanguage(node.attrs.lang);
    this.rawLanguage = codeLanguage(String(node.attrs.lang ?? ''));
    this.dom.dataset.language = String(node.attrs.lang ?? '');
    if (this.languageInput.value !== String(node.attrs.lang ?? '') && this.dom.ownerDocument.activeElement !== this.languageInput) {
      this.languageInput.value = String(node.attrs.lang ?? '');
    }
    this.syncEditable();
    if ((previousLanguage !== this.language || previousRaw !== this.rawLanguage) && this.editor) this.applyLanguage();
    if (this.updating) return true;

    const text = node.textContent;
    if (!this.editor) {
      if (this.codeText !== text || previousRaw !== this.rawLanguage) {
        this.generation++;
        this.renderPlain(text);
        void this.paintStatic(text);
      }
      return true;
    }
    this.syncEditorText(text);
    return true;
  }

  // 按下到首次移动之间的原生选区仍是折叠的，此时换掉文本节点会让整次拖选失去起点。
  private protectDragStart(): void {
    this.staticPress?.abort();
    const controller = new AbortController();
    this.staticPress = controller;
    const doc = this.staticCode.ownerDocument;
    const finish = (): void => {
      controller.abort();
      this.staticPress = null;
      this.deferredSelection?.retry();
    };
    const options = { capture: true, signal: controller.signal };
    doc.addEventListener('mouseup', finish, options);
    doc.addEventListener('pointercancel', finish, options);
    doc.addEventListener('dragend', finish, options);
    doc.defaultView?.addEventListener('blur', finish, options);
    doc.addEventListener('mousemove', event => { if (!(event.buttons & 1)) finish(); }, options);
  }

  private clearDeferredSelection(): void {
    this.deferredSelection?.controller.abort();
    this.deferredSelection = null;
  }

  private clearVisibilityObserver(): void {
    this.visibilityObserver?.disconnect();
    this.visibilityObserver = null;
  }

  /** 判断当前活动非折叠选区是否接触本代码块的静态展示区，防止异步着色改写 DOM 清空读者拖选。 */
  private selectionTouchesStatic(): boolean {
    const selection = this.staticCode.ownerDocument.getSelection();
    if (!selection || selection.rangeCount === 0 || selection.isCollapsed) return false;
    const range = selection.getRangeAt(0);
    if (typeof range.intersectsNode === 'function') {
      try {
        if (range.intersectsNode(this.staticCode)) return true;
      } catch { /* 无效范围时退回节点包含判定 */ }
    }
    return this.staticCode.contains(selection.anchorNode) || this.staticCode.contains(selection.focusNode);
  }

  private commitSmallBlockTokens(
    text: string,
    language: string,
    generation: number,
    tokens: readonly CodeToken[],
  ): void {
    const stale = (): boolean => this.destroyed || generation !== this.generation || !!this.editor
      || !blockPresented(this.view, this.dom)
      || this.node.textContent !== text || this.rawLanguage !== language;
    // 在 8ms 帧预算合并器内部且复检 stale 后才构造高亮片段，避免微任务爆发绕过时间片预算
    batchDomWrite(this.view, () => {
      if (stale()) return;
      if (this.staticPress || this.selectionTouchesStatic()) {
        this.pendingTokens = tokens;
        this.watchDeferredSelection(text, language, generation);
        return;
      }
      this.pendingTokens = null;
      this.clearDeferredSelection();
      const doc = this.staticCode.ownerDocument;
      const code = doc.createElement('code');
      code.append(highlightedFragment(doc, text, tokens, 0, text.length));
      this.staticCode.replaceChildren(code);
    });
  }

  private watchDeferredSelection(text: string, language: string, generation: number): void {
    if (this.deferredSelection) return;
    const controller = new AbortController();
    const retry = (): void => {
      if (this.destroyed || generation !== this.generation || this.editor) {
        this.pendingTokens = null;
        this.clearDeferredSelection();
        return;
      }
      if (this.staticPress || this.selectionTouchesStatic()) return;
      const pending = this.pendingTokens;
      this.pendingTokens = null;
      this.clearDeferredSelection();
      if (pending?.length) this.commitSmallBlockTokens(text, language, generation, pending);
    };
    this.deferredSelection = { controller, retry };
    this.staticCode.ownerDocument.addEventListener('selectionchange', retry, { signal: controller.signal });
  }

  /**
   * 静态呈现的离线着色：token 来自共享高亮 Worker（随包 highlight.js，45+ 语言），只按 UTF-16 范围把源码切成带 class 的
   * span 文本节点。视口外小块经 IntersectionObserver 按需排队，过期请求随 AbortSignal 取消；
   * 小块在 8ms 帧预算内构造并受选区保护（拖选期间暂缓回写，释放选区后自动补齐着色）。
   */
  private async paintStatic(text: string): Promise<void> {
    this.highlightAbort?.abort();
    this.highlightAbort = null;
    this.pendingTokens = null;
    this.staticPress?.abort();
    this.staticPress = null;
    this.clearDeferredSelection();
    this.clearVisibilityObserver();
    const generation = this.generation;
    const language = this.rawLanguage;
    if (!language || ['text', 'txt', 'plaintext'].includes(language) || !text) return;
    if (!this.chunks && !this.customHighlight && typeof IntersectionObserver !== 'undefined') {
      const frame = this.dom.ownerDocument.defaultView;
      const rect = this.dom.isConnected ? this.dom.getBoundingClientRect() : null;
      const nearViewport = !!(rect && frame && (rect.height > 0 || rect.width > 0)
        && rect.bottom >= -CODE_WINDOW_MARGIN_PX && rect.top <= frame.innerHeight + CODE_WINDOW_MARGIN_PX);
      if (!nearViewport) {
        const observer = new IntersectionObserver(entries => {
          if (!entries.some(entry => entry.isIntersecting)) return;
          this.clearVisibilityObserver();
          if (this.destroyed || generation !== this.generation || this.editor) return;
          void this.dispatchStaticHighlight(text, language, generation, 'visible');
        }, { rootMargin: `${CODE_WINDOW_MARGIN_PX}px 0px` });
        this.visibilityObserver = observer;
        observer.observe(this.dom);
        return;
      }
    }
    await this.dispatchStaticHighlight(text, language, generation, 'visible');
  }

  private async dispatchStaticHighlight(
    text: string,
    language: string,
    generation: number,
    priority: CodeHighlightPriority,
  ): Promise<void> {
    const abort = new AbortController();
    this.highlightAbort = abort;
    const tokens = await this.highlight(language, text, { priority, signal: abort.signal });
    if (this.highlightAbort === abort) this.highlightAbort = null;
    if (abort.signal.aborted || this.destroyed || generation !== this.generation || this.editor) return;
    // 块已离开视口窗口：结果不写入
    if (!blockPresented(this.view, this.dom)) return;
    if (this.node.textContent !== text || this.rawLanguage !== language || !tokens.length) return;
    if (this.chunks) {
      this.codeTokens = tokens;
      this.codeText = text;
      this.refreshWindow();
      return;
    }
    this.commitSmallBlockTokens(text, language, generation, tokens);
  }

  /**
   * 未着色的静态呈现：小块是单个文本节点；大块是按行分块的纯文本，等待 Worker 结果后只点亮视口附近的分块。
   * 分块从离屏起步（不排版、占位高度锁定）：挂载那一刻就没有几万行文本可排、可建无障碍对象；
   * 已挂进文档时当场亮出视口附近的分块，否则留给挂载后的首次交叉通知（见构造器）。
   */
  private renderPlain(text: string): void {
    this.codeTokens = [];
    this.codeText = text;
    // 末尾换行由 CSS 零宽伪元素补出一行（[data-trailing-nl="1"]）：不改 textContent，
    // 选区、复制与 update() 的文本比较都保持纯净；编辑态 CM 本来就有这一行，两态高度才对得上。
    if (text.endsWith('\n')) this.staticCode.dataset.trailingNl = '1';
    else delete this.staticCode.dataset.trailingNl;
    const chunks = text.length > STATIC_HIGHLIGHT_MAX_CHARS ? codeChunkRanges(text) : null;
    const state = chunks ? new Uint8Array(chunks.length) : null;
    this.chunks = chunks;
    this.chunkState = state;
    this.syncWindowListeners();
    if (!chunks || !state) {
      this.staticCode.textContent = text;
      return;
    }
    const document = this.staticCode.ownerDocument;
    const code = document.createElement('code');
    state.fill(CHUNK_OFFSCREEN);
    chunks.forEach(([from, to]) => {
      const chunk = document.createElement('span');
      chunk.className = 'md-code-chunk';
      chunk.textContent = text.slice(from, to);
      this.setOffscreen(chunk, codeChunkLineCount(text, from, to), this.lineHeightPx);
      code.append(chunk);
    });
    codeOwners.set(code, this);
    this.staticCode.replaceChildren(code);
    this.refreshWindow();
    // 已挂载时 refreshWindow 自身会按需调度后续帧；仅在尚未挂载且无交叉观察器的环境保底排一帧
    if (!this.staticCode.isConnected && !this.windowObserver) this.scheduleWindow();
  }

  /**
   * 分块的大代码块才挂视口窗口的监听（scroll / selectionchange / resize 与交叉观察器），改回小块就摘掉。
   * 此前每个代码块——包括绝大多数不到 8KB 的小块——都在 document 上挂着三个全局监听：文档里几百个代码块时，
   * 任何一次滚动、任何一次选区变化都要空跑几百个回调。
   */
  private syncWindowListeners(): void {
    const wanted = this.chunks !== null && !this.destroyed;
    if (wanted === (this.windowListeners !== null)) return;
    if (!wanted) {
      this.windowListeners?.abort();
      this.windowListeners = null;
      this.windowObserver?.disconnect();
      this.windowObserver = null;
      this.windowOpened = false;
      return;
    }
    const controller = new AbortController();
    this.windowListeners = controller;
    const signal = controller.signal, document = this.dom.ownerDocument;
    // 大块的视口窗口随滚动、尺寸变化与选区移动重算。scroll 不冒泡：捕获阶段才接得到任意滚动祖先的事件。
    const scheduleWindow = (): void => this.scheduleWindow();
    document.addEventListener('scroll', scheduleWindow, { capture: true, passive: true, signal });
    document.addEventListener('selectionchange', scheduleWindow, { signal });
    document.defaultView?.addEventListener('resize', () => {
      this.clipChain = null;
      this.lineHeightStale = true;
      scheduleWindow();
    }, { signal });
    if (typeof IntersectionObserver !== 'undefined') {
      // 挂进文档后才有可测量的几何：交叉变化（含首次挂载）触发一次窗口计算。
      // 首次通知当场算：分块从离屏起步，拖到下一帧会先画一帧空白的代码卡片。
      this.windowObserver = new IntersectionObserver(() => {
        if (this.windowOpened) { scheduleWindow(); return; }
        this.windowOpened = true;
        this.refreshWindow();
      });
      this.windowObserver.observe(this.dom);
    }
  }

  private scheduleWindow(): void {
    if (!this.chunks || this.windowFrame || this.destroyed) return;
    this.windowFrame = requestAnimationFrame(() => {
      this.windowFrame = 0;
      this.refreshWindow();
    });
  }

  /** 「复制选区」用：把一个离屏分块亮成纯文本（状态同步回窗口内），随后安排一次窗口计算把该收回的收回。 */
  revealChunk(chunk: Element): boolean {
    const chunks = this.chunks;
    const code = this.staticCode.firstElementChild;
    const index = chunks && code ? Array.prototype.indexOf.call(code.children, chunk) : -1;
    if (!chunks || !this.chunkState || index < 0 || this.chunkState[index] !== CHUNK_OFFSCREEN) return false;
    this.setOnscreen(chunk as HTMLElement);
    this.chunkState[index] = CHUNK_PLAIN;
    this.scheduleWindow();
    return true;
  }

  /**
   * 每行排版高度（px），离屏分块的占位高度 = 行数 × 它。量过的直接用；没量过取静态区 line-height 的计算值
   * （只对不换行的 pre 成立）并记下，取不到记 0（此时不锁高度，量到后补）。
   * 节点视图是在脱离文档的片段里构造的：那时计算样式里没有作者的样式表（Chromium 实测返回空串），
   * 所以行高要等挂进文档后再取（见 lockUnknownLineHeight）。
   */
  private knownLineHeight(): number {
    if (this.lineHeightPx > 0) return this.lineHeightPx;
    const computed = this.staticCode.ownerDocument.defaultView?.getComputedStyle(this.staticCode).lineHeight;
    const parsed = computed ? parseFloat(computed) : NaN;
    this.lineHeightPx = Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
    return this.lineHeightPx;
  }

  /** 给全部离屏分块按给定行高锁定占位高度。 */
  private lockOffscreenHeights(lineHeight: number): void {
    const code = this.staticCode.firstElementChild;
    if (!(lineHeight > 0) || !code || !this.chunks || !this.chunkState) return;
    const state = this.chunkState;
    this.chunks.forEach(([from, to], index) => {
      if (state[index] === CHUNK_OFFSCREEN) {
        this.setOffscreen(code.children[index] as HTMLElement, codeChunkLineCount(this.codeText, from, to), lineHeight);
      }
    });
  }

  /** 行高还不知道而静态区已挂进文档：按计算值补上并锁好离屏分块——否则分块全是 0 高，量不出视口窗口。 */
  private lockUnknownLineHeight(): void {
    if (this.lineHeightPx > 0 || !this.staticCode.isConnected) return;
    this.lockOffscreenHeights(this.knownLineHeight());
  }

  private setOffscreen(chunk: HTMLElement, lines: number, lineHeight: number): void {
    chunk.classList.add(CODE_CHUNK_OFFSCREEN_CLASS);
    chunk.style.height = lineHeight > 0 ? `${Math.round((lines * lineHeight) / LAYOUT_UNIT) * LAYOUT_UNIT}px` : '';
  }

  private setOnscreen(chunk: HTMLElement): void {
    chunk.classList.remove(CODE_CHUNK_OFFSCREEN_CLASS);
    chunk.style.height = '';
  }

  /**
   * 量一个正在排版的分块得出每行高度；与记下的不同（缩放、字号变了）就按新行高重锁全部离屏分块的占位高度。
   * 离屏分块自己量不到（不排版），只能靠这个换算。
   */
  private syncLineHeight(chunk: HTMLElement | undefined, range: [number, number] | undefined): void {
    const lines = range ? codeChunkLineCount(this.codeText, range[0], range[1]) : 0;
    const height = chunk?.getBoundingClientRect().height ?? 0;
    if (!range || !chunk || !(lines > 0 && height > 0)) return;
    const measured = height / lines;
    if (Math.abs(measured - this.lineHeightPx) <= 1e-3) return;
    this.lineHeightPx = measured;
    this.lockOffscreenHeights(measured);
  }

  /**
   * 落在视口内（含上下 CODE_WINDOW_MARGIN_PX 的余量）的分块下标范围 [first, last]。
   * 静态区尚未排版（没挂进文档）时返回 undefined——挂载后的交叉通知会再触发；已排版而没有分块落在窗口里时返回 null。
   * 是否已排版看块级的 <pre>（有内边距，不会塌成 0）：行内的 <code> 在分块都没有占位高度时矩形是 0×0，不能拿它判断。
   */
  private visibleChunks(): [number, number] | null | undefined {
    const code = this.staticCode.firstElementChild;
    if (!code) return undefined;
    const chunkElements = Array.from(code.children) as HTMLElement[];
    if (this.measureWindow) return this.measureWindow(chunkElements);
    const frame = this.staticCode.ownerDocument.defaultView;
    if (!frame) return undefined;
    const bounds = this.staticCode.getBoundingClientRect();
    if (!bounds.height && !bounds.width) return undefined;
    if (!this.clipChain) {
      const chain: HTMLElement[] = [];
      for (let element = this.staticCode.parentElement; element; element = element.parentElement) {
        if (/(auto|scroll|hidden|clip)/.test(frame.getComputedStyle(element).overflowY)) chain.push(element);
      }
      this.clipChain = chain;
    }
    let top = -CODE_WINDOW_MARGIN_PX, bottom = frame.innerHeight + CODE_WINDOW_MARGIN_PX;
    for (const element of this.clipChain) {
      const rect = element.getBoundingClientRect();
      top = Math.max(top, rect.top - CODE_WINDOW_MARGIN_PX);
      bottom = Math.min(bottom, rect.bottom + CODE_WINDOW_MARGIN_PX);
    }
    const count = chunkElements.length;
    if (count === 0) return null;
    // 分块纵向单调递增：用二分查找定位首尾可见分片，避免 O(N) 逐块触发布局读取
    let low = 0, high = count;
    while (low < high) {
      const mid = (low + high) >> 1;
      if (chunkElements[mid].getBoundingClientRect().bottom > top) high = mid;
      else low = mid + 1;
    }
    const first = low;
    if (first >= count) return null;
    if (chunkElements[first].getBoundingClientRect().top >= bottom) return null;
    low = first;
    high = count;
    while (low + 1 < high) {
      const mid = (low + high) >> 1;
      if (chunkElements[mid].getBoundingClientRect().top < bottom) low = mid;
      else high = mid;
    }
    return [first, low];
  }

  /**
   * 让排版与着色跟上视口：排版窗口（着色窗口再向外多留 CODE_LAYOUT_CHUNK_MARGIN 块）之外的分块还原成单个文本节点并停止排版，
   * 窗口内的亮出，其中落在着色窗口里的分块着色。着色每次调用至多 CODE_CHUNK_WRITES_PER_FRAME 块，其余没做完的下一帧接着做。
   */
  private refreshWindow(): void {
    const chunks = this.chunks;
    if (!chunks || !this.chunkState || this.destroyed || this.editor) return;
    // 构造时取不到行高（节点还在脱离文档的片段里）：挂上后先补上并锁好离屏分块的占位高度，再量窗口
    this.lockUnknownLineHeight();
    const visible = this.visibleChunks();
    if (visible === undefined) return;
    const state = this.chunkState;
    const document = this.staticCode.ownerDocument;
    const code = this.staticCode.firstElementChild;
    if (!code) return;
    const selection = document.getSelection();
    // 定位选区端点所在分片；仅当起止端点均落在当前代码块内且跨度受限时保护中间分片，
    // 避免全选时放开全部几百个分片引发 DOM 与无障碍树膨胀。
    const chunkIndexOf = (node: globalThis.Node | null): number => {
      if (!node || !code.contains(node)) return -1;
      const element = node.nodeType === 1 ? (node as Element) : node.parentElement;
      const chunk = element?.closest('.md-code-chunk');
      return chunk && chunk.parentElement === code ? Array.prototype.indexOf.call(code.children, chunk) : -1;
    };
    const anchorIdx = selection?.rangeCount ? chunkIndexOf(selection.anchorNode) : -1;
    const focusIdx = selection?.rangeCount ? chunkIndexOf(selection.focusNode) : -1;
    let pinnedSpanMin = -1;
    let pinnedSpanMax = -1;
    if (anchorIdx >= 0 && focusIdx >= 0 && !selection?.isCollapsed) {
      const spanLo = Math.min(anchorIdx, focusIdx);
      const spanHi = Math.max(anchorIdx, focusIdx);
      if (spanHi - spanLo <= PINNED_CHUNK_SPAN_LIMIT) {
        pinnedSpanMin = spanLo;
        pinnedSpanMax = spanHi;
      }
    }
    const pinned = (index: number): boolean =>
      index === anchorIdx || index === focusIdx
      || (pinnedSpanMin >= 0 && index >= pinnedSpanMin && index <= pinnedSpanMax);
    const keepFrom = visible ? Math.max(0, visible[0] - CODE_LAYOUT_CHUNK_MARGIN) : chunks.length;
    const keepTo = visible ? Math.min(chunks.length - 1, visible[1] + CODE_LAYOUT_CHUNK_MARGIN) : -1;
    const plainText = (index: number): string => this.codeText.slice(chunks[index][0], chunks[index][1]);
    let paints = 0, shown = false, pending = false;
    for (let index = 0; index < chunks.length; index++) {
      const chunk = code.children[index];
      if (index < keepFrom || index > keepTo) {
        if (pinned(index)) {
          if (state[index] === CHUNK_OFFSCREEN) { this.setOnscreen(chunk as HTMLElement); state[index] = CHUNK_PLAIN; }
          continue;
        }
        if (state[index] === CHUNK_OFFSCREEN) continue;
        // 排版窗口之外：着色的先还原成单个文本节点，再停止排版——DOM 节点数与辅助树有界全靠这一步
        if (state[index] === CHUNK_HIGHLIGHTED) chunk.replaceChildren(plainText(index));
        this.setOffscreen(chunk as HTMLElement, codeChunkLineCount(this.codeText, chunks[index][0], chunks[index][1]), this.lineHeightPx);
        state[index] = CHUNK_OFFSCREEN;
        continue;
      }
      if (state[index] === CHUNK_OFFSCREEN) {
        this.setOnscreen(chunk as HTMLElement);
        state[index] = CHUNK_PLAIN;
        shown = true;
      }
      if (!visible || index < visible[0] || index > visible[1]) {
        // 排版窗口内、着色窗口外：保持纯文本
        if (state[index] === CHUNK_HIGHLIGHTED && !pinned(index)) {
          chunk.replaceChildren(plainText(index));
          state[index] = CHUNK_PLAIN;
        }
        continue;
      }
      if (!this.codeTokens.length || state[index] !== CHUNK_PLAIN || pinned(index)) continue;
      const [from, to] = chunks[index];
      // 一块就超过小块上限（超长行）：着色后的节点数没有保证，保持纯文本
      if (to - from > STATIC_HIGHLIGHT_MAX_CHARS) {
        state[index] = CHUNK_OVERSIZED;
        continue;
      }
      if (paints === CODE_CHUNK_WRITES_PER_FRAME) {
        pending = true;
        continue;
      }
      chunk.replaceChildren(highlightedFragment(document, this.codeText, this.codeTokens, from, to));
      state[index] = CHUNK_HIGHLIGHTED;
      paints++;
    }
    // 刚亮出过分块或窗口尺寸变过：量一次行高，变了就重锁离屏分块的占位高度
    if (visible && (shown || this.lineHeightStale)) {
      this.syncLineHeight(code.children[visible[0]] as HTMLElement, chunks[visible[0]]);
      this.lineHeightStale = false;
    }
    if (pending) this.scheduleWindow();
  }

  /** Outer document changed (or the sub-editor just arrived): bring its text in line with a minimal diff. */
  private syncEditorText(text: string): void {
    const editor = this.editor;
    if (!editor) return;
    const current = editor.docText();
    if (current === text) return;

    // Official embedded-CM minimal diff: keep the inner selection and undo-independent state intact.
    let start = 0;
    let currentEnd = current.length;
    let newEnd = text.length;
    while (start < currentEnd && start < newEnd && current.charCodeAt(start) === text.charCodeAt(start)) start++;
    while (currentEnd > start && newEnd > start && current.charCodeAt(currentEnd - 1) === text.charCodeAt(newEnd - 1)) {
      currentEnd--;
      newEnd--;
    }
    this.withUpdating(() => editor.applyChanges([{ from: start, to: currentEnd, insert: text.slice(start, newEnd) }]));
  }

  /** PluginView calls this after view.setProps({ editable }), even when no document update occurs. */
  syncEditable(): void {
    const editable = !this.destroyed && this.view.editable;
    const changed = editable !== this.editable;
    this.editable = editable;
    this.dom.classList.toggle('is-readonly', !editable);
    if (!editable) this.closeLanguageMenu();
    this.languageInput.readOnly = !editable;
    this.languageInput.setAttribute('aria-readonly', String(!editable));
    this.dom.dataset.editable = String(editable);
    const editor = this.editor;
    if (changed && editor) this.withUpdating(() => editor.setEditable(editable));
  }

  private commitLanguage(): void {
    if (this.destroyed || !this.view.editable) {
      this.languageInput.value = String(this.node.attrs.lang ?? '');
      return;
    }
    const language = this.languageInput.value.trim();
    const position = this.getPos();
    if (position == null || language === String(this.node.attrs.lang ?? '')) return;
    const firstWord = language.split(/\s+/)[0] ?? '';
    const canonical = canonicalCodeLanguage(firstWord) ?? firstWord;
    if (/^mermaid$/i.test(canonical)) {
      const diagram = this.view.state.schema.nodes.mermaid_block.create({ source: this.node.textContent });
      const tr = this.view.state.tr.replaceWith(position, position + this.node.nodeSize, diagram);
      this.view.dispatch(closeHistory(tr));
      return;
    }
    this.view.dispatch(this.view.state.tr.setNodeMarkup(position, undefined, {
      ...this.node.attrs,
      lang: language,
    }));
  }

  private applyLanguage(): void {
    const editor = this.editor;
    if (!editor || this.destroyed) return;
    const language = this.language;
    const raw = this.rawLanguage;
    const generation = this.generation;
    const ticket = ++this.languageGeneration;
    if (!language && !raw) {
      this.withUpdating(() => editor.setLanguage([]));
      return;
    }
    // 有 CM 语言包的语言用语言包；其余（bash / go / kotlin…）用离线 Worker 着色扩展——同一入口，对调用方无感
    const loading = language ? this.loadLanguage(language) : this.loadFallbackLanguage(raw);
    void loading.then(extensions => {
      if (this.destroyed || this.editor !== editor || generation !== this.generation
        || ticket !== this.languageGeneration || language !== this.language || raw !== this.rawLanguage) return;
      this.withUpdating(() => editor.setLanguage(extensions));
    }).catch(() => {
      if (this.destroyed || this.editor !== editor || generation !== this.generation || ticket !== this.languageGeneration) return;
      this.withUpdating(() => editor.setLanguage([]));
    });
  }

  private async copyCode(): Promise<void> {
    if (this.destroyed) return;
    const generation = this.generation;
    const state = (value: 'copied' | 'error'): void => {
      this.copyButton.dataset.copyState = value;
      this.copyButton.textContent = value === 'copied' ? t('md.code.copied') : t('md.code.copyFailed');
      clearTimeout(this.copyReset);
      this.copyReset = setTimeout(() => {
        if (this.destroyed) return;
        delete this.copyButton.dataset.copyState;
        this.copyButton.textContent = t('md.code.copy');
      }, 1500);
    };
    try {
      // Read PM, not CM/DOM: the persistent document remains the sole authority.
      const result = await this.copyText(codeBlockCopyText(this.node));
      if (this.destroyed || generation !== this.generation) return;
      state(result === false ? 'error' : 'copied');
    } catch {
      if (!this.destroyed && generation === this.generation) state('error');
    }
  }

  destroy(): void {
    if (this.destroyed) return;
    // Invalidate async language/clipboard/editor deliveries before tearing down their targets.
    this.destroyed = true;
    this.generation++;
    this.languageGeneration++;
    this.highlightAbort?.abort();
    this.highlightAbort = null;
    this.pendingTokens = null;
    this.staticPress?.abort();
    this.staticPress = null;
    this.clearDeferredSelection();
    this.clearVisibilityObserver();
    clearTimeout(this.copyReset);
    cancelAnimationFrame(this.windowFrame);
    this.windowListeners?.abort();
    this.windowListeners = null;
    this.windowObserver?.disconnect();
    this.windowObserver = null;
    const instances = nodeViews.get(this.view);
    instances?.delete(this);
    if (instances?.size === 0) nodeViews.delete(this.view);
    this.listeners.abort();
    this.menuListeners?.abort();
    this.menuListeners = null;
    const editor = this.editor;
    this.editor = undefined;
    this.pendingSelection = undefined;
    // 横向滚动位置按块记在视图之外：窗口化重建会新建节点视图，记在即将被 replaceChildren 丢掉的 <pre> 上等于没记。
    const scroller = editor ? this.codeHost.querySelector<HTMLElement>('.cm-scroller') : null;
    const scrollLeft = editor ? scroller?.scrollLeft ?? 0 : this.staticCode.scrollLeft;
    if (scrollLeft > 0) scrollMemory.set(this.node, scrollLeft);
    else scrollMemory.delete(this.node);
    editor?.destroy();
    this.dom.replaceChildren();
  }
}

export function createCodeNodeView(options: CodeNodeViewOptions = {}): NodeViewConstructor {
  return (node, view, getPos) => new CodeBlockNodeView(node, view, getPos, options);
}

type ArrowDirection = 'left' | 'right' | 'up' | 'down';

/** Official outer-editor arrow bridge for moving from a paragraph into a code NodeView. */
function arrowHandler(direction: ArrowDirection) {
  return (state: import('prosemirror-state').EditorState, dispatch: EditorView['dispatch'], view: EditorView): boolean => {
    if (!state.selection.empty || !view.endOfTextblock(direction)) return false;
    const side = direction === 'left' || direction === 'up' ? -1 : 1;
    const head = state.selection.$head;
    let position: number;
    try {
      position = side > 0 ? head.after() : head.before();
    } catch {
      return false;
    }
    const selection = Selection.near(state.doc.resolve(position), side);
    if (selection.$head?.parent.type.name !== 'code_block') return false;
    dispatch(state.tr.setSelection(selection));
    return true;
  };
}

const ARROW_KEYS: Record<string, ArrowDirection | undefined> = {
  ArrowLeft: 'left', ArrowRight: 'right', ArrowUp: 'up', ArrowDown: 'down',
};

/**
 * View integration: registers code_block, broadcasts editable changes, and handles outer arrows.
 * Undo/redo/save/find remain owned by the surrounding editor's existing plugins.
 */
export function codeBlockPlugin(options: CodeNodeViewOptions = {}): Plugin {
  return new Plugin({
    props: {
      nodeViews: { code_block: createCodeNodeView(options) },
      handleKeyDown(view, event) {
        // 整块选中（NodeSelection）的代码块：Backspace / Delete 删整块（换成空段落或落到紧随的空段落，单步撤销），
        // 文档只剩这一块时也不会删成空文档
        if (event.key === 'Backspace' || event.key === 'Delete') {
          const selection = view.state.selection;
          if (selection instanceof NodeSelection && view.state.doc.nodeAt(selection.from)?.type === view.state.schema.nodes.code_block
            && deleteCodeBlockAt(view, selection.from)) return true;
        }
        if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return false;
        const direction = ARROW_KEYS[event.key];
        return direction ? arrowHandler(direction)(view.state, view.dispatch, view) : false;
      },
    },
    view(editorView) {
      // 可编辑状态只在真的变化时才逐块同步：视图每次更新（每个事务、每次移动光标）都遍历全部代码块，
      // 代码块多的文档每敲一键都要对每个块做一轮 DOM 属性写入。
      let editable = editorView.editable;
      const synchronize = (current: EditorView): void => {
        if (current.editable === editable) return;
        editable = current.editable;
        nodeViews.get(current)?.forEach(nodeView => { nodeView.syncEditable(); });
      };
      nodeViews.get(editorView)?.forEach(nodeView => { nodeView.syncEditable(); });
      return {
        update: synchronize,
        destroy() {
          if (isReconfiguring(editorView)) return;
          nodeViews.delete(editorView);
        },
      };
    },
  });
}
