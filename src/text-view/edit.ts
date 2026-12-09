import { parseError } from '../common/errors';
// edit —— CM6 编辑缓冲（列选择与折叠的载体）。
// 列选择在 CodeMirror 6 之上实现；查看路径（大文件）仍走 TextView（Alt+拖拽矩形复制）。
// Alt+拖拽任何时候产生矩形选区；列模式开启后普通拖拽也矩形化；
// 列命令收进编辑右键「列操作」子菜单，行批处理进编辑菜单「行批处理」子菜单。
import { bufferHistory, ReadOnlyControl, restoreBufferScroll, type EditorBuffer } from '../common/editor-buffer';
import { startParseWarmup } from '../common/parse-warmup';
import { background } from '../common/background';
import { yieldToBrowser } from '../common/yield';
import { safeSyntaxLanguage } from './language-guard';
import { compositionGuard, isComposing } from '../common/composition';
import { attachSmoothWheel } from '../common/smooth-wheel';
import { Compartment, EditorSelection, EditorState, Prec, StateEffect, StateField, RangeSet, findClusterBreak, type Extension, type SelectionRange, type Text } from '@codemirror/state';
import { EditorView, keymap, lineNumbers, gutter, GutterMarker, drawSelection, rectangularSelection, crosshairCursor, highlightActiveLine, ViewPlugin, Decoration, type DecorationSet, type ViewUpdate } from '@codemirror/view';
import { defaultKeymap, history, historyKeymap, indentWithTab, redo, redoSelection, selectAll, toggleComment, undo, undoSelection } from '@codemirror/commands';
import { foldGutter, foldKeymap, indentUnit, syntaxHighlighting } from '@codemirror/language';
import { classHighlighter } from '@lezer/highlight';
import { highlightSelectionMatches } from '@codemirror/search';
import { textReadAll, textSave, textOpen } from '../common/ipc';
import { errorText, t, tf } from '../common/i18n';
import { clampFontSize } from '../common/fontSize';
import { INVISIBLE_RE } from './view';
import { runMdFormat, type MdFormatCmd } from '../markdown-view/mdformat';
import { buildReplaceRegex, expandReplacement, parsePairs, replaceDocLines, replaceInLine, type ReplaceOpts } from './replace';
import {
  markRectCopy,
  wasRectCopy,
  rectFromCells,
  rectOf,
  rectOfCursors,
  rectLines,
  rectText,
  visualColOf,
  charAtVisualCol,
  visualWidth,
  stepVisualCol,
  clusterDeleteRange,
  rectSum,
  insertColumnChanges,
  rectPointerPlan,
  rectSelectionCleared,
  planColumnPaste,
  columnPasteChanges,
  autoScrollBeyond,
  rectInsertBlankChanges,
  rectNumberChanges,
  sortColumnBlock,
  dedupeColumnBlock,
  columnNumberFormatter,
  columnNumberSequence,
  type ColumnNumberingOptions,
  type RectSpan,
} from './rect';
import { columnDecorRefresh, columnVirtualSpace } from './column-decor';
// 缩略图组件不再由源码编辑面自行挂接；编辑面只实现 RailParticipant.railAdapter() 提供数据。
import type { MinimapAdapter } from '../common/rail-surface';
import { cancelCmRestore, cmCaptureAnchor, cmRestoreAnchor, cmScrollToLine, cmScrollToRailRatio, cmVisibleLines, type ScrollAnchor } from '../common/scroll-anchor';
import { FindBar, buildNeedleRe, type FindRunResult } from './findbar';
import { findAllIn } from '../common/findall';
import { serializeSaveText } from '../common/text';
import { readClipboardText, writeClipboardText } from '../common/clipboard';
import { hasHighlightParser, highlightLines, loadHighlightParser, type Span } from './highlight';
import { snapshotDocument } from '../common/snapshot';
// 懒绑定再出口：app.ts 启动图不静态引 scroll-surface（携 codemirror），编辑模块就位时同步取用。
export { cmScrollSurface } from '../common/scroll-surface';

export const EDIT_LIMIT = 10 * 1024 * 1024; // CM6 文档实际上限（与编辑缓冲口径一致：10MB）

// ---- 编辑态命中三色高亮----
// @codemirror/search 的命中装饰只在「它的面板打开」时渲染（highlight() 开头 if (!panel)
// return none），本应用 FindBar 是自绘的、从不打开 CM 面板——依赖 setSearchQuery 的高亮
// 从没亮过（实测 cm-searchMatch 恒 0）。自建视口高亮器：全部命中 mark cm-searchMatch，
// 与选区重合的当前命中加 cm-searchMatch-selected（三色令牌与查看态同源，styles.css）。
/** 查询变化信号（FindBar.onHighlightAll 记录 findQuery 后派发，触发装饰重建） */
const findQueryChanged = StateEffect.define<null>();
const toggleBookmark = StateEffect.define<number>();
const bookmarkMarker = new class extends GutterMarker {
  toDOM(): HTMLElement {
    const el = document.createElement('span');
    el.className = 'cm-bookmark-marker';
    el.textContent = '•';
    return el;
  }
}();

interface FindQueryState {
  needle: string;
  opts: { caseSensitive: boolean; wholeWord: boolean; regex: boolean };
}

/** 超长单行阈值（字符数）与超长行每次扫描的命中上限 */
const MATCH_LINE_CHARS = 262_144;
const MATCH_LINE_HITS = 5000;

function buildMatchDeco(view: EditorView, q: FindQueryState | null): DecorationSet {
  if (!q) return Decoration.none;
  const marks: ReturnType<ReturnType<typeof Decoration.mark>['range']>[] = [];
  const sel = view.state.selection.main;
  const seen = new Set<number>();
  try {
    for (const range of view.visibleRanges) {
      const first = view.state.doc.lineAt(range.from).number;
      const last = view.state.doc.lineAt(range.to).number;
      for (let n = first; n <= last; n++) {
        if (seen.has(n)) continue;
        seen.add(n);
        const line = view.state.doc.line(n);
        // 超长单行不逐个出装饰（一条数 MB 的行能产出几十万个高亮区间）；其余每行至多 5000 处
        if (line.length > MATCH_LINE_CHARS) continue;
        for (const m of findAllIn(line.text, q.needle, q.opts, MATCH_LINE_HITS)) {
          if (m.to === m.from) continue;
          const from = line.from + m.from;
          const to = line.from + m.to;
          const cur = sel.from === from && sel.to === to;
          marks.push(
            Decoration.mark({ class: cur ? 'cm-searchMatch cm-searchMatch-selected' : 'cm-searchMatch' }).range(from, to)
          );
        }
      }
    }
  } catch {
    return Decoration.none;
  }
  return Decoration.set(marks, true);
}

/** 视口命中高亮器（FindBar 的「全部高亮」在编辑态的承载；闭包取宿主 EditView 的 findQuery） */
function matchHighlighter(getQuery: () => FindQueryState | null): Extension {
  return ViewPlugin.fromClass(
    class {
      decorations: DecorationSet;
      constructor(view: EditorView) {
        this.decorations = buildMatchDeco(view, getQuery());
      }
      update(u: ViewUpdate) {
        if (
          u.docChanged ||
          u.viewportChanged ||
          u.selectionSet ||
          u.transactions.some(tr => tr.effects.some(e => e.is(findQueryChanged)))
        ) {
          this.decorations = buildMatchDeco(u.view, getQuery());
        }
      }
    },
    { decorations: v => v.decorations }
  );
}

/** 不可见字符装饰构建：视口内 INVISIBLE_RE 命中字符逐段打标，
 *  悬停 title 显码位（与查看面 renderLineHtml 同一判据与文案）。 */
function buildInvisibleDeco(view: EditorView): DecorationSet {
  const marks: ReturnType<ReturnType<typeof Decoration.mark>['range']>[] = [];
  for (const { from, to } of view.visibleRanges) {
    for (let pos = from; pos < to; ) {
      const line = view.state.doc.lineAt(pos);
      const text = line.text;
      for (let i = 0; i < text.length; i++) {
        if (INVISIBLE_RE.test(text[i]!)) {
          let j = i + 1;
          while (j < text.length && INVISIBLE_RE.test(text[j]!)) j++;
          const cp = text.codePointAt(i)!.toString(16).toUpperCase().padStart(4, '0');
          marks.push(
            Decoration.mark({ class: 'cm-invisible', attributes: { title: tf('tv.invisibleChar', cp) } })
              .range(line.from + i, line.from + j)
          );
          i = j;
        }
      }
      pos = line.to + 1;
    }
  }
  return Decoration.set(marks, true);
}

/** 编辑面不可见字符高亮：与查看面 tv-invisible 同观感 */
function invisibleMarkers(): Extension {
  return ViewPlugin.fromClass(
    class {
      decorations: DecorationSet;
      constructor(view: EditorView) {
        this.decorations = buildInvisibleDeco(view);
      }
      update(u: ViewUpdate) {
        if (u.docChanged || u.viewportChanged) this.decorations = buildInvisibleDeco(u.view);
      }
    },
    { decorations: v => v.decorations }
  );
}

/** 行批处理操作集（编辑菜单「行批处理 ▸」子菜单） */
export type LineBatchOp = 'sort' | 'dedupe' | 'removeEmpty' | 'trim' | 'tabsToSpaces' | 'spacesToTabs';

export interface EditStatus {
  columnMode: boolean;
  ranges: number;
  selChars: number;
  dirty: boolean;
  /** 改写模式（状态栏「插入」灯） */
  overwrite: boolean;
  /** 主光标位置（状态栏 行/列 格） */
  line: number;
  col: number;
  /** 打开时探测的行尾主类型（状态栏编辑态行尾格）；null = 草稿 / 未知 */
  newline: string | null;
  /** 软换行开关（编辑态 lineWrapping，按标签记忆） */
  wrap: boolean;
  /** 活动矩形（视觉列口径）尺寸——状态栏「N 行 × M 列」格；null = 无矩形。零宽列光标的列数为 0。 */
  rect: { lines: number; cols: number } | null;
}

// 语言包动态加载（livepreview.ts:92-105 同款懒加载模式）：
// 语言扩展首次用到才动态 import，加载结果缓存复用；null/未知语言 → []（纯文本）。
const loadCpp = (): Promise<Extension[]> => import('@codemirror/lang-cpp').then(m => [m.cpp()]);
const LANG_LOADERS: Record<string, () => Promise<Extension[]>> = {
  JSON: () => import('@codemirror/lang-json').then(m => [m.json()]),
  JavaScript: () => import('@codemirror/lang-javascript').then(m => [m.javascript()]),
  TypeScript: () => import('@codemirror/lang-javascript').then(m => [m.javascript({ typescript: true })]),
  Markdown: () => Promise.all([import('../markdown-view/editor-language'), import('../markdown-view/code-highlight')])
    .then(([m, code]) => [m.editorMarkdown(), code.codeHighlight([])]),
  YAML: () => import('@codemirror/lang-yaml').then(m => [m.yaml()]),
  XML: () => import('@codemirror/lang-xml').then(m => [m.xml()]),
  HTML: () => import('@codemirror/lang-html').then(m => [m.html()]),
  CSS: () => import('@codemirror/lang-css').then(m => [m.css()]),
  C: loadCpp,
  'C++': loadCpp,
  Python: () => import('@codemirror/lang-python').then(m => [m.python()]),
  Rust: () => import('@codemirror/lang-rust').then(m => [m.rust()]),
  Java: () => import('@codemirror/lang-java').then(m => [m.java()]),
  SQL: () => import('@codemirror/lang-sql').then(m => [m.sql()]),
};
const langExtCache = new Map<string, Extension[]>();
function loadLangExt(language: string | null): Promise<Extension[]> {
  if (language == null) return Promise.resolve([]);
  const loader = LANG_LOADERS[language];
  if (!loader) return Promise.resolve([]);
  const cached = langExtCache.get(language);
  if (cached) return Promise.resolve(cached);
  return loader().then(exts => {
    langExtCache.set(language, exts);
    return exts;
  });
}

/** 拖拽越界自动滚动：指针超出滚动区上下边缘带时按越界距离比例滚动并回调重算矩形 */

/** 拖拽 / 键盘扩块用的文档坐标：行号（1 起）与视觉列（0 起）。 */
type Cell = { line: number; cell: number };

const isLowSurrogate = (code: number): boolean => code >= 0xdc00 && code <= 0xdfff;

/** 把行文本补到视觉列 col 所需的空格（已达到或超过该列时为空串）。 */
const padTo = (col: number, text: string): string => ' '.repeat(Math.max(0, col - visualWidth(text)));

/** 两次文本之间的净插入：公共前后缀之外的那一段；文本相同返回 null。切点落在代理对中间时退回字符边界。 */
function netInsertion(before: string, after: string): string | null {
  if (before === after) return null;
  let head = 0;
  const shared = Math.min(before.length, after.length);
  while (head < shared && before.charCodeAt(head) === after.charCodeAt(head)) head++;
  let tail = 0;
  while (tail < shared - head && before.charCodeAt(before.length - 1 - tail) === after.charCodeAt(after.length - 1 - tail)) tail++;
  const splits = (text: string, at: number): boolean => at > 0 && at < text.length && isLowSurrogate(text.charCodeAt(at));
  if (splits(before, head) || splits(after, head)) head--;
  if (tail > 0 && (splits(before, before.length - tail) || splits(after, after.length - tail))) tail--;
  return after.slice(head, after.length - tail);
}

export class EditView {
  view!: EditorView;
  private findBar: FindBar | null = null;
  /** 当前查找查询（自建视口高亮器 matchHighlighter 的数据源，onHighlightAll 记录） */
  private findQuery: FindQueryState | null = null;
  private columnMode: boolean;
  /**
   * 活动矩形（视觉列口径）。右键不得清掉；列命令读它，不事后从选区猜。
   * colEnd === colStart 是零宽的竖直多行光标；lines 存在时行不连续（Alt+点击增删过光标）；
   * cursorCols 存在时各行有自己的列光标（不等宽的粘贴或删除之后）。
   */
  private columnRect: RectSpan | null = null;
  /** 拖拽起点；x 是按下处的屏幕横坐标，用来判定「竖直拖拽」的小幅横向抖动。 */
  private dragAnchor: (Cell & { x: number }) | null = null;
  private keyboardRect: { anchor: Cell; head: Cell } | null = null;
  private cancelColumnDrag: (() => void) | null = null;
  /** 右键按下期间、拖拽中、列事务自身派发期间为真：这期间的选区变更不代表用户新选择，不作废矩形。 */
  private preserveRect = false;
  /**
   * 输入法组字期间的列会话快照（见 beginColumnComposition）。组字期间浏览器只在主光标处上字，
   * 矩形保持不动；上屏后按快照把提交文本补写到各行（见 syncColumnComposition）。
   */
  private imeColumn: { rect: RectSpan; rows: number[]; texts: Map<number, string>; mainLine: number; targets: Map<number, string> } | null = null;
  /** compositionend 已到：此后到达的文档更新都是最终提交，可以在微任务里对账。 */
  private imeEnding = false;
  private imeSyncQueued = false;
  private imeReleaseTimer: ReturnType<typeof setTimeout> | undefined;
  private overwrite = false;
  private dirty = false;
  private saveQueue: Promise<void> = Promise.resolve();
  private restoredBookmarks: number[] = [];
  private onBookmarksChange?: (path: string, bookmarks: number[]) => void;
  private locationHistory: number[] = [];
  private locationIndex = -1;
  private bookmarkState = StateField.define<readonly number[]>({
    create: state => this.restoredBookmarks.filter(n => n >= 1 && n <= state.doc.lines).map(n => state.doc.line(n).from),
    update: (positions, tr) => {
      let next = positions;
      if (tr.docChanged) next = [...new Set(positions.map(p => tr.newDoc.lineAt(tr.changes.mapPos(p, 1)).from))].sort((a, b) => a - b);
      for (const effect of tr.effects) {
        if (effect.is(toggleBookmark)) next = next.includes(effect.value)
          ? next.filter(p => p !== effect.value) : [...next, effect.value].sort((a, b) => a - b);
      }
      return next;
    },
  });
  private encoding: string;
  private path: string | null;
  private expectedDisk: { len: number; modifiedMs: number } | null = null; // null = 草稿标签
  /** 持久化路径（只读暴露；app 侧脏缓冲守卫据此判定草稿/真实文件） */
  get filePath(): string | null {
    return this.path;
  }
  private destroyed = false;
  private stopParseWarmup: (() => void) | null = null;
  /** 共享滚轮监听的卸载函数（正文与右轨同一口径；随视图销毁摘除） */
  private detachSmoothWheel: (() => void) | null = null;
  /** 打开时探测的行尾主类型（保存时回写原行尾） */
  private newline: string | null = null;
  get primaryNewline(): string | null { return this.newline; }
  /** 打开时探测到混合行尾（保存时按主行尾归一并提示）。 */
  get newlineIsMixed(): boolean { return this.newlineMixed; }
  private newlineMixed = false;
  private mixedNoticed = false;
  /** 软换行 */
  private wrapOn = false;
  /** init() 挂载用初始开关（构造参数 opts 不入 init 作用域） */
  private initShowLineNumbers = true;
  private initSelectionHl = true;
  private initInvisible = false;
  private wrapComp = new Compartment();
  /** 行号可见性（默认开可切——Compartment 动态增删 lineNumbers 扩展） */
  private lnComp = new Compartment();
  /** 选中词高亮相同词可关 */
  private selHlComp = new Compartment();
  /** 不可见字符高亮（编辑面） */
  private invisibleComp = new Compartment();
  private buffer?: EditorBuffer;
  private readOnlyControl = new ReadOnlyControl();
  get isReadOnly(): boolean { return this.readOnlyControl.enabled; }
  setReadOnly(on: boolean): void { this.readOnlyControl.set(this.view, on); this.report(); }

  constructor(
    private host: HTMLElement,
    opts: {
      path: string | null;
      /** 打开时的磁盘版本。保存时带回后端，外部改写不得被覆盖。 */
      expectedDisk?: { len: number; modifiedMs: number } | null;
      language: string | null;
      encoding: string;
      initialDoc?: string;
      buffer?: EditorBuffer;
      readOnly?: boolean;
      /** 仅承载编辑缓冲的隐藏阅读源不启动本地语法任务。 */
      syntax?: boolean;
      /** 以 initialDoc 恢复（崩溃恢复）：起始即脏 */
      startDirty?: boolean;
      /** 初始软换行（按标签记忆） */
      wrap?: boolean;
      /** 初始列模式（随设置持久化） */
      columnMode?: boolean;
      /** 列模式开关变化（工具栏、状态栏 COL 灯、Alt+C 三处入口都经 toggleColumnMode）：壳层据此写盘 */
      onColumnModeChange?: (on: boolean) => void;
      /** 初始行号可见性（缺省开） */
      showLineNumbers?: boolean;
      /** 右轨同步请求：滚动、语法解析器就位等内容或布局变化时调用；创建与拆除缩略图在壳层的右轨宿主 */
      onRailSync?: () => void;
      /** 初始选中词高亮开关（缺省开） */
      selectionHl?: boolean;
      /** 初始不可见字符高亮（缺省关） */
      invisibleOn?: boolean;
      onStatus: (s: EditStatus) => void;
      onDirtyTitle?: () => void;
      onSaveAsNeeded: (content: string) => void; // 草稿保存 / 另存
      /** 轻提示（非模态；行尾 mixed 保存提示等） */
      onFlash?: (msg: string) => void;
      /** 应用内对话框注入（不使用系统弹窗；缺省回退系统对话框） */
      onAlert?: (msg: string) => void;
      onConfirm?: (msg: string) => Promise<boolean>;
      onPrompt?: (title: string, def?: string) => Promise<string | null>;
      /** 右键菜单（app 侧统一菜单组件；不传则用浏览器默认菜单） */
      onContextMenu?: (x: number, y: number) => void;
      /** 字号（10–18，持久化值传入） */
      fontSize?: number;
      /** Ctrl+滚轮缩放回调（app 侧持久化并同步查看态） */
      onFontSize?: (n: number) => void;
      /** Markdown 源码面的 Ctrl+/：交给壳层的「源码 ⇄ 即时渲染」同一动作（不传则留给注释切换）。 */
      onToggleInstant?: () => void;
      /** 保存成功收口：真实写盘后回调 shell，由它刷新 mtime 基线/文件大小并弃掉该路径的
       *  崩溃恢复快照。必须挂在 save() 内部而不是各调用点——本视图的保存入口有三处
       *  （CM 键位 Mod-s、shell 菜单/工具栏 requestSave、脏缓冲守卫），调用点收口正是历来的漏网处：
       *  基线不刷新，2 秒轮询会把自己刚写的 mtime 当外部修改，轻则闪「已重新加载」并白读一遍盘、
       *  重则把用户这两秒内的新输入标成「外部修改」弹框。 */
      onSaved: (path: string, stat?: { len: number; modifiedMs: number }, clean?: boolean) => void;
      /** 编辑器就绪回调（CM 挂载完成；app 侧消费列模式切换/首字符补插等挂载后动作，替代定时器竞态） */
      onReady?: (view: EditView) => void;
      /** 文档变更信号（docChanged；壳层据此推进文档会话版本、脏标与源码大纲重绘） */
      onDocChange?: (update: ViewUpdate) => void;
      restoreBookmarks?: number[];
      onBookmarksChange?: (path: string, bookmarks: number[]) => void;
      /** 「列编号」参数弹窗（宿主渲染）；返回 null = 取消。缺省时 cmdNumbering 须显式传入参数。 */
      onColumnNumbering?: () => Promise<ColumnNumberingOptions | null>;
      /** 首帧定位：把该源码行（1 起）滚到视口顶，优先于缓冲携带的滚动位置与锚点。 */
      initialLine?: number;
      /** 已知的文件行尾基线（同一文档从渲染面切过来时由宿主带过来）。给出时不再为取行尾基线而读盘：
       *  与 initialDoc 一起使用，编辑器在构造的同一次任务里就绪，形态切换之间没有空白帧。 */
      fileMeta?: { newline: string | null; mixed: boolean };
    }
  ) {
    this.path = opts.path;
    this.expectedDisk = opts.expectedDisk ?? null;
    this.syntaxEnabled = opts.syntax !== false;
    this.encoding = opts.encoding;
    this.fontSize = opts.fontSize ?? 12;
    this.initShowLineNumbers = opts.showLineNumbers !== false;
    this.initSelectionHl = opts.selectionHl !== false;
    this.initInvisible = opts.invisibleOn === true;
    this.onRailSync = opts.onRailSync;
    this.onStatus = opts.onStatus;
    this.onSaveAsNeeded = opts.onSaveAsNeeded;
    this.onFlash = opts.onFlash;
    this.onAlert = opts.onAlert;
    this.onConfirm = opts.onConfirm;
    this.onPrompt = opts.onPrompt;
    this.onContextMenu = opts.onContextMenu;
    this.onFontSize = opts.onFontSize;
    this.onToggleInstant = opts.onToggleInstant;
    this.onSaved = opts.onSaved;
    this.onReady = opts.onReady;
    this.onDocChange = opts.onDocChange;
    this.onColumnNumbering = opts.onColumnNumbering;
    this.initialLine = opts.initialLine;
    this.fileMeta = opts.fileMeta;
    this.restoredBookmarks = [...new Set(opts.restoreBookmarks ?? [])].sort((a, b) => a - b);
    this.onBookmarksChange = opts.onBookmarksChange;
    this.wrapOn = !!opts.wrap;
    this.columnMode = opts.columnMode === true;
    this.onColumnModeChange = opts.onColumnModeChange;
    this.buffer = opts.buffer;
    this.newline = opts.buffer?.markdownNewline ?? null;
    this.readOnlyControl.enabled = !!opts.readOnly;
    this.dirty = opts.buffer?.dirty ?? !!opts.startDirty;
    void this.init(opts.buffer?.state.doc.toString() ?? opts.initialDoc);
  }

  private onStatus: (s: EditStatus) => void;
  private onSaveAsNeeded: (content: string) => void;
  private onColumnModeChange?: (on: boolean) => void;
  private onFlash?: (msg: string) => void;
  private onAlert?: (msg: string) => void;
  private onConfirm?: (msg: string) => Promise<boolean>;
  private onPrompt?: (title: string, def?: string) => Promise<string | null>;
  private onContextMenu?: (x: number, y: number) => void;
  private onFontSize?: (n: number) => void;
  private onToggleInstant?: () => void;
  private onRailSync?: () => void;
  private onSaved: (path: string, stat?: { len: number; modifiedMs: number }, clean?: boolean) => void;
  private onReady?: (view: EditView) => void;
  private onDocChange?: (update: ViewUpdate) => void;
  private onColumnNumbering?: () => Promise<ColumnNumberingOptions | null>;
  private initialLine?: number;
  private fileMeta?: { newline: string | null; mixed: boolean };

  private async ask(title: string, def?: string): Promise<string | null> {
    if (this.onPrompt) return this.onPrompt(title, def);
    return prompt(title, def);
  }

  private async confirmBox(msg: string): Promise<boolean> {
    if (this.onConfirm) return this.onConfirm(msg);
    return confirm(msg);
  }

  private alertBox(msg: string): void {
    if (this.onAlert) this.onAlert(msg);
    else alert(msg);
  }

  private async init(doc: string | undefined): Promise<void> {
    if (this.destroyed) return;
    let text = doc ?? '';
    if (this.path && this.fileMeta) {
      // 行尾基线已知（同一文档的渲染面带过来）：省掉这次读盘，编辑器在当前任务里同步建成
      this.newline ??= this.fileMeta.newline;
      this.newlineMixed = !!this.fileMeta.mixed;
    } else if (this.path) {
      let tooLarge = false;
      try {
        // 行尾基线：保存时按主类型回写，编辑不再静默改 LF
        const info = await textOpen(this.path);
        this.newline ??= info.newline;
        this.newlineMixed = !!info.mixed;
        tooLarge = info.len > EDIT_LIMIT;
      } catch {
        /* 探测失败不阻断编辑；保存按 LF 原样 */
      }
      if (doc === undefined) {
        // 恢复竞态：>10MB 文件在 fileSizes 就绪前会被误挂编辑面，
        // ensureFileMeta 就绪后即刻重挂流式面；尺寸已知就别发起注定超 EDIT_LIMIT 的整读。
        if (tooLarge) return;
        try {
          text = await textReadAll(this.path, this.encoding);
        } catch (err) {
          // 挂载竞态闸：恢复 >10MB 文件时 fileSizes 未就绪会先误挂编辑面，
          // 元数据就绪后 destroy 本视图重挂流式面；迟到的拒绝不得再写 host——host 即共享
          // viewarea（app.ts 传入），textContent= 会抹掉新视图 DOM 只留错误文本。
          if (this.destroyed) return;
          this.host.textContent = tf('err.readFail', errorText(err));
          return;
        }
      }
    }
    if (this.destroyed) return;
    // 统一查找栏 FindBar（替代 CM 英文搜索面板；SearchCursor 实现计数与导航）
    this.findBar = new FindBar({
      hasScope: () => !!this.columnRect && this.columnRect.colEnd > this.columnRect.colStart,
      run: (needle, opts, dir, count, jump) => this.fbRun(needle, opts, dir, count, jump),
      onHighlightAll: (needle, opts) => {
        if (!this.view) return;
        // @codemirror/search 的命中装饰只在「面板打开」时渲染（其 highlight()
        // 开头 if (!panel) return none)，ZiEdit 用自绘 FindBar 不开 CM 面板——依赖 setSearchQuery
        // 的高亮不会生效。所以用自建视口高亮器（matchHighlighter，见 extensions），此处只记查询。
        this.findQuery = needle ? { needle, opts: { ...opts } } : null;
        this.view.dispatch({ effects: findQueryChanged.of(null) });
      },
      onClosed: () => this.view?.focus(),
      // 替换行：合并进 FindBar；单次/全部替换各一次 dispatch = 单步 undo
      // 「仅选区内」勾选且矩形活动时按逐行视觉列窗口限定（同源语义）
      onReplaceNext: (needle, replacement, opts) => {
        if (!this.view) return false;
        const scope = this.findBar?.scopeEnabled ? this.columnRect : null;
        if (scope) {
          const one = this.scopedReplaceOne(needle, replacement, opts, scope);
          if (!one) return false;
          this.applyLineChanges([one]);
          return true;
        }
        // 替换「当前/下一个」命中并前进，与查找导航共用选区游标。
        const state = this.view.state;
        const docText = state.doc.toString();
        const sel = state.selection.main;
        const base = buildNeedleRe(needle, opts);
        const g = new RegExp(base.source, base.flags.includes('g') ? base.flags : base.flags + 'g');
        let target: RegExpExecArray | null = null;
        for (const m of docText.matchAll(g)) {
          if (m.index >= sel.from) {
            target = m; // 光标处/之后的首个命中（选区恰为当前命中时 m.index === sel.from，即替换当前）
            break;
          }
        }
        if (!target) {
          // 光标已越过末个命中：环绕替换第一个
          target = g.exec(docText);
        }
        if (!target) return false;
        const replaced = opts.regex ? expandReplacement(replacement, target) : replacement;
        const from = target.index;
        const to = from + target[0].length;
        // 替换后的新文本里找「替换点起的首个命中」（无则环绕首个）选中之——后续「替换」/Enter 自然步进；
        // 新文本位置与 dispatch 后文档位置一一对应；单次 dispatch = 单步撤销。
        const newText = docText.slice(0, from) + replaced + docText.slice(to);
        const g2 = new RegExp(base.source, base.flags.includes('g') ? base.flags : base.flags + 'g');
        let next: { from: number; to: number } | null = null;
        let wrapped: { from: number; to: number } | null = null;
        // 从替换后的新文本末尾起找：替换串本身就含查找词时，不能把刚写入的替换内容当成「下一处」
        const after = from + replaced.length;
        for (const mm of newText.matchAll(g2)) {
          if (mm.index >= after) {
            next = { from: mm.index, to: mm.index + mm[0].length };
            break;
          }
          if (!wrapped && mm.index + mm[0].length <= from && mm.index < from) wrapped = { from: mm.index, to: mm.index + mm[0].length };
        }
        next ??= wrapped;
        this.view.dispatch({
          changes: { from, to, insert: replaced },
          selection: next ? { anchor: next.from, head: next.to } : { anchor: from + replaced.length },
          scrollIntoView: true,
        });
        return true;
      },
      onReplaceAll: (needle, replacement, opts) => {
        if (!this.view) return 0;
        const scope = this.findBar?.scopeEnabled ? this.columnRect : null;
        if (scope) {
          const { changes, count } = this.scopedReplaceAll(needle, replacement, opts, scope);
          if (changes.length) this.applyLineChanges(changes);
          return count;
        }
        const { changes, count } = replaceDocLines(this.docLines(), { find: needle, replaceWith: replacement, ...opts });
        if (changes.length) this.applyLineChanges(changes);
        return count;
      },
    });
    this.host.appendChild(this.findBar.el);
    this.view = new EditorView({
      state: EditorState.create({
        doc: this.buffer?.state.doc ?? text,
        selection: this.buffer?.state.selection,
        extensions: [
          this.lnComp.of(this.initShowLineNumbers ? this.lineNumberExtension() : []),
          this.bookmarkState,
          gutter({
            class: 'cm-bookmarks',
            markers: view => RangeSet.of(view.state.field(this.bookmarkState).map(p => bookmarkMarker.range(p))),
            lineMarkerChange: u => u.startState.field(this.bookmarkState) !== u.state.field(this.bookmarkState),
            domEventHandlers: { mousedown: (view, line, e) => {
              if ((e as MouseEvent).button !== 0) return false;
              view.dispatch({ effects: toggleBookmark.of(line.from) });
              return true;
            } },
          }),
          foldGutter(),
          drawSelection(),
          // CM6 baseTheme 聚焦选区为 6 类选择器 #d7d4f0，应用侧单类 var(--selection) 在顺序与特异性
          // 双重必输——用户主题挂载序在 baseTheme 后，配合 !important 定向夺回（选区可见性）
          EditorView.theme({ '& .cm-selectionBackground': { backgroundColor: 'var(--selection) !important' } }),
          compositionGuard(),
          // 多选区许可——缺省 false 时 CM 把任何多 range 选区归并成
          // main range，矩形选区/多行同步输入/零宽列全部失效（列命令只因私有 columnRect 才"看起来能用"）
          EditorState.allowMultipleSelections.of(true),
          // 列选择的兜底（主路径是下面的拖拽手势，记下列宽）。只认左键，右键不得另起矩形。
          rectangularSelection({ eventFilter: e => e.button === 0 && (this.columnMode || e.altKey) }),
          crosshairCursor(),
          highlightActiveLine(),
          history(),
          bufferHistory(this.buffer),
          this.readOnlyControl.extension(),
          this.selHlComp.of(this.initSelectionHl ? highlightSelectionMatches() : []),
          // 编辑面不可见字符高亮——与查看面 renderLineHtml 同一
          // INVISIBLE_RE 判据（「同一检测底座」前端侧口径），悬停显码位。
          this.invisibleComp.of(this.initInvisible ? invisibleMarkers() : []),
          // 编辑态命中三色高亮——CM 自带 search 扩展的高亮只在它
          // 自己的面板打开时渲染，本应用 FindBar 是自绘的，故用自建视口高亮器（详见文件头）
          matchHighlighter(() => this.findQuery),
          Prec.high(keymap.of([
            { key: 'Ctrl-F2', preventDefault: true, run: () => { this.toggleBookmark(); return true; } },
            { key: 'F2', preventDefault: true, run: () => { this.nextBookmark(); return true; } },
            { key: 'Alt-ArrowLeft', preventDefault: true, run: () => { this.historyBack(); return true; } },
            { key: 'Alt-ArrowRight', preventDefault: true, run: () => { this.historyForward(); return true; } },
            { key: 'Mod-f', preventDefault: true, run: () => { this.openFindBar(); return true; } },
            { key: 'Mod-h', preventDefault: true, run: () => { this.openReplace(); return true; } },
            { key: 'Backspace', run: () => this.columnDeleteIfAny('backward') },
            { key: 'Delete', run: () => this.columnDeleteIfAny('forward') },
            { key: 'Tab', run: () => this.columnTab() },
            { key: 'Mod-v', run: () => this.pasteColumnIfApplicable() },
            // 键盘扩块：Alt+Shift+↑/↓ 覆盖 CM 默认的行复制；Alt+Shift+←/→ 与列模式（或列会话中）的 Shift+方向键同理
            { key: 'Alt-Shift-ArrowUp', preventDefault: true, run: () => { this.growColumnRect(-1); return true; } },
            { key: 'Alt-Shift-ArrowDown', preventDefault: true, run: () => { this.growColumnRect(1); return true; } },
            { key: 'Alt-Shift-ArrowLeft', preventDefault: true, run: () => { this.growColumnHorizontal(-1); return true; } },
            { key: 'Alt-Shift-ArrowRight', preventDefault: true, run: () => { this.growColumnHorizontal(1); return true; } },
            { key: 'Shift-ArrowUp', run: () => (this.columnKeys() ? (this.growColumnRect(-1), true) : false) },
            { key: 'Shift-ArrowDown', run: () => (this.columnKeys() ? (this.growColumnRect(1), true) : false) },
            { key: 'Shift-ArrowLeft', run: () => (this.columnKeys() ? (this.growColumnHorizontal(-1), true) : false) },
            { key: 'Shift-ArrowRight', run: () => (this.columnKeys() ? (this.growColumnHorizontal(1), true) : false) },
            // Escape 清矩形回单光标（无矩形放行默认）
            { key: 'Escape', run: () => this.escapeColumnRect() },
          ])),
          keymap.of([
            // Markdown 文档的 Ctrl+/ 是产品的形态切换（菜单 / 帮助同一约定）：源码面不再把它让给注释切换；
            // 非 Markdown 返回 false，继续落到 defaultKeymap 的 toggleComment。
            { key: 'Mod-/', run: () => {
              if (this.language !== 'Markdown' || !this.onToggleInstant) return false;
              this.onToggleInstant();
              return true;
            } },
            ...defaultKeymap,
            ...historyKeymap,
            ...foldKeymap,
            indentWithTab,
            { key: 'Mod-s', preventDefault: true, run: () => { void this.save(); return true; } },
            { key: 'Alt-c', preventDefault: true, run: () => { this.toggleColumnMode(); return true; } },
            { key: 'Insert', preventDefault: true, run: () => { this.toggleOverwrite(); return true; } },
            // Markdown 格式键：仅 Markdown 语言生效，其余语言放行默认行为
            { key: 'Mod-b', run: () => this.mdFormatKey('bold') },
            { key: 'Mod-i', run: () => this.mdFormatKey('italic') },
            { key: 'Mod-k', run: () => this.mdFormatKey('link') },
            { key: 'Shift-Mod-k', run: () => this.mdFormatKey('inlineCode') },
            { key: 'Mod-1', run: () => this.mdFormatKey('h1') },
            { key: 'Mod-2', run: () => this.mdFormatKey('h2') },
            { key: 'Mod-3', run: () => this.mdFormatKey('h3') },
            { key: 'Mod-4', run: () => this.mdFormatKey('h4') },
          ]),
          syntaxHighlighting(classHighlighter),
          // 矩形选区复制恒补齐（Ctrl+C 与菜单/右键输出一致）；
          // 顺带记录「列复制来源标记」（粘贴端判决用，普通复制覆盖为 false）
          EditorView.clipboardOutputFilter.of((copied, state) => {
            const r = this.columnRect ?? rectOf(state.selection.ranges.map(x => ({ from: x.from, to: x.to })), state.doc);
            // 零宽矩形按普通光标复制（复制不产生列块——空内容列复制只会产出空行块）
            const rect = r && r.colEnd > r.colStart ? r : null;
            if (!rect) {
              markRectCopy(false);
              return copied;
            }
            const out = rectText(rect, n => state.doc.line(n).text).join('\n');
            markRectCopy(true, out);
            return out;
          }),
          EditorView.domEventHandlers({
            // 按下处置统一走 rectPointerPlan（判决与理由见 rect.ts 该函数注释）
            mousedown: (e, view) => {
              const plan = rectPointerPlan(e.button, this.columnMode, e.altKey, this.columnRect != null);
              if (plan.preserve) this.holdRectUntilPointerUp();
              if (plan.preventDefault) {
                e.preventDefault();
                if (!view.hasFocus) view.focus(); // 拦下默认行为也就拦下了原生聚焦，补回来
              }
              if (plan.clear) {
                this.columnRect = null;
                this.dropColumnComposition();
                this.touchColumnDecor();
                return false;
              }
              if (plan.drag) return this.beginColumnDrag(view, e);
              return false;
            },
            // 组字期间列会话保持不动；结束后按主光标行的上屏内容对账各行（见 syncColumnComposition）
            compositionstart: (_event, view) => {
              this.beginColumnComposition(view);
              return false;
            },
            compositionend: () => {
              this.endColumnComposition();
              return false;
            },
          }),
          // 改写模式：插入点吞掉光标后一字符（行尾不吞）。多选区交给 CM，避免列输入被吞成单光标。
          EditorView.inputHandler.of((view, from, to, text) => {
            if (isComposing(view)) return false;
            if (this.columnRect && view.state.selection.ranges.length > 1 && !text.includes('\n')) {
              // 列内键入：多行列光标 / 矩形窗口上的键入落到各行同一视觉列（短行补虚拟空格）
              if (this.typeInColumn(text)) return true;
            }
            if (view.state.selection.ranges.length > 1) return false;
            if (!this.overwrite || text.includes('\n')) return false;
            if (from === to) {
              const line = view.state.doc.lineAt(from);
              if (from < line.to) to = line.from + findClusterBreak(line.text, from - line.from);
            }
            view.dispatch({ changes: { from, to, insert: text }, selection: { anchor: from + text.length }, userEvent: 'input.type' });
            return true;
          }),
          this.langComp.of([]), // 语言扩展经 applyLanguage 动态加载后精确 reconfigure
          // 行尾外虚拟列的占位（矩形窗口或列光标落在短行行尾之外时）
          columnVirtualSpace(() => this.columnRect),
          this.fontComp.of(this.fontTheme(this.fontSize)),
          this.wrapComp.of(this.wrapOn ? EditorView.lineWrapping : []),
          EditorView.updateListener.of(u => {
            if (u.docChanged) {
              this.keyboardRect = null;
              this.locationHistory = this.locationHistory.map(p => u.changes.mapPos(p, 1));
              this.dirty = true;
              this.docVer++; // 缩略图密度条重建信号
              this.mmSpanVersion++;
              this.onDocChange?.(u);
            }
            if (u.startState.field(this.bookmarkState) !== u.state.field(this.bookmarkState) && this.path) {
              this.onBookmarksChange?.(this.path, u.state.field(this.bookmarkState).map(p => u.state.doc.lineAt(p).number));
            }
            if (this.imeColumn && this.imeEnding && u.docChanged) this.queueColumnCompositionSync();
            if (u.selectionSet && rectSelectionCleared(this.preserveRect, this.dragAnchor != null || this.imeColumn != null)) {
              // 撤销 / 重做会把列命令之前的多光标选区原样送回：它仍是列会话，接住；其余情况才是用户换了选区
              this.columnRect = this.columnRect ? rectOfCursors(u.state.selection.ranges, u.state.doc) : null;
              this.keyboardRect = null;
              this.findBar?.refreshScope();
            }
            if (u.docChanged || u.selectionSet) this.report();
          }),
        ],
      }),
      parent: this.host,
    });
    this.view.dom.addEventListener('contextmenu', e => {
      this.preserveRect = false;
      if (!this.onContextMenu) return;
      e.preventDefault();
      this.onContextMenu(e.clientX, e.clientY);
    });
    // Ctrl+滚轮字号缩放（与查看态同值联动）
    this.view.dom.addEventListener(
      'wheel',
      e => {
        if (!e.ctrlKey) return;
        e.preventDefault();
        this.setFontSize(this.fontSize - Math.sign(e.deltaY));
        this.onFontSize?.(this.fontSize);
      },
      { passive: false }
    );
    // 正文滚轮与右轨共用同一口径（单格按总溢出量封顶、短促缓动）：源码编辑面整篇呈现，三种形态步调一致。
    this.detachSmoothWheel = attachSmoothWheel(this.view.scrollDOM);
    // 滚动 → 请求右轨同步（经壳层传入的同步请求，宿主按帧合并；组件本身在右轨宿主里）
    this.view.scrollDOM.addEventListener('scroll', () => this.onRailSync?.(), { passive: true });
    this.report();
    // 草稿无异步读取，会在构造期间就绪；直接传实例，调用方无需引用尚未赋值的变量。
    // 首帧定位优先于缓冲携带的位置：模式切换要落在切换前所在的源码行，而不是上次的滚动像素。
    if (!this.scrollToInitialLine()) restoreBufferScroll(this.view, this.buffer, 'source');
    this.applyLanguage();
    this.stopParseWarmup = startParseWarmup(this.view, () => !this.destroyed);
    this.onReady?.(this);
  }

  /**
   * 首帧定位：initialLine 在文档范围内时，把该行滚到视口顶并返回 true。
   * 与编辑器的构造在同一次任务里完成——先让编辑器做一次同步测量（此刻块高度还是估计值，直接读会按错误行高落点），
   * 再按实测高度写入滚动位置，不等定时器也不排帧，首帧直接落在目标行。
   * 滚动目标同时登记给编辑器：之后字体就绪、窗口变化引起的重测都按同一目标复核。
   */
  private scrollToInitialLine(): boolean {
    const view = this.view;
    const line = this.initialLine;
    if (!view || line === undefined || !Number.isFinite(line) || line < 1 || line > view.state.doc.lines) return false;
    const target = view.state.doc.line(Math.trunc(line));
    view.coordsAtPos(target.from);
    const block = view.lineBlockAt(target.from);
    const scroller = view.scrollDOM;
    scroller.scrollTop = Math.max(0, block.top + view.documentTop - scroller.getBoundingClientRect().top + scroller.scrollTop);
    view.dispatch({ effects: EditorView.scrollIntoView(target.from, { y: 'start', yMargin: 0 }) });
    return true;
  }

  private language: string | null = null;
  private syntaxEnabled = true;
  private langComp = new Compartment();
  /** 语言应用代际：快速连续切换时，仅最新一次加载完成的 reconfigure 生效 */
  private langApplySeq = 0;
  private mmParserSeq = 0;
  private fontSize: number;
  private fontComp = new Compartment();
  private fontTheme(px: number) {
    return EditorView.theme({ '&': { fontSize: `${px}px` } });
  }

  /** 设置字号（与查看态同值联动） */
  setFontSize(n: number): void {
    const v = clampFontSize(n);
    if (v === this.fontSize) return;
    this.fontSize = v;
    if (this.view) this.view.dispatch({ effects: this.fontComp.reconfigure(this.fontTheme(v)) });
  }

  /** 设置/切换语法语言（状态栏语言弹窗；视图未挂载时仅记录，挂载时生效） */
  setLanguage(l: string | null): void {
    if (this.language !== l) {
      this.mmSpanCache.clear();
      this.mmSpanLanguage = undefined;
      this.mmSpanVersion++;
      this.mmParserSeq++;
      this.onRailSync?.();
    }
    this.language = l;
    const parserSeq = ++this.mmParserSeq;
    if (l && hasHighlightParser(l)) {
      void background(loadHighlightParser(l)).then(parser => {
        if (!parser || this.destroyed || parserSeq !== this.mmParserSeq || this.language !== l) return;
        this.mmSpanCache.clear();
        this.mmSpanVersion++;
        this.onRailSync?.();
      }).catch(err => console.warn('缩略图语法高亮加载失败', l, err));
    }
    if (this.view) this.applyLanguage();
  }

  /** 异步应用当前语言：语言包动态加载完成后经 langComp 精确 reconfigure（保持高亮行为与切换语义） */
  private applyLanguage(): void {
    const language = !this.syntaxEnabled ? null : this.language === 'JSON'
      ? safeSyntaxLanguage(this.language, this.view.state.doc.iterLines()) : this.language;
    const seq = ++this.langApplySeq;
    void background(loadLangExt(language)).then(async exts => {
      // 语言包命中缓存时 then 是微任务，会和编辑器构造叠成同一次长任务。
      await yieldToBrowser();
      if (this.destroyed || seq !== this.langApplySeq) return;
      this.view.dispatch({ effects: this.langComp.reconfigure(exts) });
    });
  }

  /** Markdown 格式快捷键分发：非 Markdown 语言返回 false 放行默认行为 */
  private mdFormatKey(cmd: MdFormatCmd): boolean {
    if (this.language !== 'Markdown' || !this.view) return false;
    runMdFormat(this.view, cmd);
    return true;
  }

  /** 软换行开关：编辑态显示层折行，不改文件字节；按标签记忆由 app 层负责 */
  setWrap(on: boolean): void {
    this.wrapOn = on;
    if (this.view) {
      this.view.dispatch({ effects: this.wrapComp.reconfigure(on ? EditorView.lineWrapping : []) });
      this.report();
    }
  }

  get wrap(): boolean {
    return this.wrapOn;
  }

  /** 行号可见性（默认开可切；Compartment 增删 lineNumbers 扩展） */
  private lineNumberExtension(): Extension {
    return lineNumbers({ domEventHandlers: { mousedown: (view, block, event) => {
      const e = event as MouseEvent;
      if (e.button !== 0) return false;
      const doc = view.state.doc;
      const line = doc.lineAt(block.from);
      const origin = e.shiftKey ? doc.lineAt(view.state.selection.main.anchor) : line;
      const first = doc.line(Math.min(origin.number, line.number));
      const last = doc.line(Math.max(origin.number, line.number));
      const end = last.number < doc.lines ? last.to + 1 : last.to;
      view.dispatch({ selection: { anchor: line.number < origin.number ? end : first.from,
        head: line.number < origin.number ? first.from : end } });
      view.focus();
      e.preventDefault();
      return true;
    } } });
  }

  setLineNumbersVisible(on: boolean): void {
    if (!this.view) return;
    this.view.dispatch({ effects: this.lnComp.reconfigure(on ? this.lineNumberExtension() : []) });
  }

  /** 选中词高亮相同词开关（可关） */
  setSelectionHl(on: boolean): void {
    if (!this.view) return;
    this.view.dispatch({
      effects: this.selHlComp.reconfigure(on ? highlightSelectionMatches() : []),
    });
  }

  /** 不可见字符高亮开关（编辑面与查看面同判据） */
  setInvisibleVisible(on: boolean): void {
    if (!this.view) return;
    this.view.dispatch({
      effects: this.invisibleComp.reconfigure(on ? invisibleMarkers() : []),
    });
  }

  /** 打开统一查找栏（菜单「查找」在编辑模式的落点；
   *  可选 seed 回填——IR 切源码承载查找时 CM6 选区已随切换丢失，由 app 层带 IR 选词） */
  openFindBar(seed?: string): void {
    if (!this.findBar) return;
    if (seed) {
      this.findBar.show(seed);
      return;
    }
    const sel = this.view.state.selection.main;
    this.findBar.show(this.view.state.sliceDoc(sel.from, sel.to).slice(0, 200));
  }

  /** F3/Shift+F3：栏未开时打开（以选词回填），已开时步进 */
  findStep(dir: 1 | -1): void {
    if (!this.findBar) return;
    if (!this.findBar.visible) {
      this.openFindBar();
      return;
    }
    void this.findBar.go(dir);
  }

  /** 统一查找栏执行器（编辑态）：全文正则匹配（doc 字符串偏移 = CM 位置）+ 本地计数；
   *  「仅选区内」勾选且矩形活动时，命中限定在矩形行与逐行视觉列窗口内 */
  private async fbRun(
    needle: string,
    opts: { caseSensitive: boolean; wholeWord: boolean; regex: boolean },
    dir: 1 | -1,
    count: boolean,
    jump: boolean
  ): Promise<FindRunResult> {
    const noCounts = { total: null, before: null };
    if (!needle || !this.view) return { hit: null, counts: noCounts };
    const doc = this.view.state.doc;
    const all: Array<{ from: number; to: number }> = [];
    const scope = this.findBar?.scopeEnabled ? this.columnRect : null;
    for (let n = 1; n <= doc.lines; n++) {
      const line = doc.line(n);
      // 超长单行只取前若干处：查找计数与步进不被一条数 MB 的行拖死
      for (const m of findAllIn(line.text, needle, opts, line.length > MATCH_LINE_CHARS ? MATCH_LINE_HITS : Infinity)) {
        const from = line.from + m.from, to = line.from + m.to;
        if (!scope || this.posInRect(doc, from, to, scope)) all.push({ from, to });
      }
    }
    if (all.length === 0) return { hit: null, counts: count ? { total: 0, before: null } : noCounts };
    const sel = this.view.state.selection.main;
    let idx: number;
    if (dir === 1) {
      idx = all.findIndex(mm => mm.from >= sel.to);
      if (idx < 0) idx = 0; // 环绕回首个
    } else {
      idx = -1;
      for (let i = 0; i < all.length; i++) {
        if (all[i]!.from < sel.from) idx = i;
        else break;
      }
      if (idx < 0) idx = all.length - 1; // 环绕回末个
    }
    // 计数恒返回——all 本来就是全文扫出来的，步进（count=false）不返回计数会让
    // FindBar 的「第 N / 共 M 处」被清空（display 收到 total=null 即抹白）
    const counts = { total: all.length, before: idx };
    const mm = all[idx]!;
    if (jump) {
      this.navigateTo(mm.from, mm.to);
    }
    const line = doc.lineAt(mm.from);
    return { hit: { line: line.number, col: Array.from(line.text.slice(0, mm.from - line.from)).length + 1 }, counts };
  }

  /** 列模式开关：开启后普通拖拽即产生矩形选区（eventFilter 见 extensions），状态栏 COL 灯亮 */
  toggleColumnMode(): void {
    this.columnMode = !this.columnMode;
    if (!this.columnMode) {
      this.columnRect = null;
      this.dropColumnComposition();
      this.touchColumnDecor();
    }
    this.keyboardRect = null;
    this.syncColumnCursor();
    this.report();
    this.onColumnModeChange?.(this.columnMode);
    this.view?.focus();
  }

  /** Shift+方向键是否按列扩块：列模式开着，或手上已有列会话（Alt+拖拽 / Alt+点击建的）。 */
  private columnKeys(): boolean {
    return this.columnMode || this.columnRect != null;
  }

  /** 指针所在视觉字符格（向下取整；jsdom 等无布局环境回退按字符宽度折算）。竖直拖过同一格也有宽度 1。 */
  private cellAt(view: EditorView, e: MouseEvent): Cell | null {
    const pos = view.posAtCoords({ x: e.clientX, y: e.clientY }, false);
    if (pos == null) return null;
    const line = view.state.doc.lineAt(pos);
    const origin = view.coordsAtPos(pos);
    const w = view.defaultCharacterWidth || 8;
    const col = visualColOf(line.text, Math.max(0, pos - line.from));
    // 按 CM 命中的字符位置换算，保留软换行的逻辑列；仅行尾之外增加虚拟空格。
    const extra = origin && pos === line.to ? Math.max(0, Math.floor((e.clientX - origin.left) / w)) : 0;
    return { line: line.number, cell: col + extra };
  }

  /** 右键按住期间保留矩形：按下时置位，指针在窗口任意位置（含编辑区之外）抬起即复位。 */
  private holdRectUntilPointerUp(): void {
    this.preserveRect = true;
    const target = this.view.dom.ownerDocument.defaultView ?? window;
    const release = (): void => {
      target.removeEventListener('mouseup', release, true);
      this.preserveRect = false;
    };
    target.addEventListener('mouseup', release, true);
  }

  /**
   * 列拖拽（列模式下的普通拖拽，或任何时刻的 Alt+拖拽）。在同一视觉列上竖直拖动、横向抖动不足三分之一格时
   * 得到零宽的竖直多行光标；横向拖开才是有宽矩形。Alt+单击（没有拖出格）改为增删一个列光标。
   */
  private beginColumnDrag(view: EditorView, e: MouseEvent): boolean {
    const anchor = this.cellAt(view, e);
    if (!anchor) return false;
    this.cancelColumnDrag?.();
    this.dropColumnComposition();
    this.keyboardRect = null;
    this.dragAnchor = { ...anchor, x: e.clientX };
    e.preventDefault();
    const charWidth = view.defaultCharacterWidth || 8;
    /** 指针处的格；竖直拖动（跨行且横向抖动不足三分之一格）时列锁定在起点格上，得到零宽的列光标。 */
    const cellAt = (ev: MouseEvent): { cell: Cell; vertical: boolean } | null => {
      const cur = this.cellAt(this.view, ev);
      const start = this.dragAnchor;
      if (!cur) return null;
      const vertical = !!start && cur.line !== start.line && Math.abs(ev.clientX - start.x) < charWidth * 0.35;
      return { cell: vertical && start ? { line: cur.line, cell: start.cell } : cur, vertical };
    };
    let autoScrollRaf = 0;
    const runMove = (ev: MouseEvent): void => {
      const start = this.dragAnchor;
      if (!start || !this.view) return;
      autoScrollBeyond(this.view.scrollDOM, ev.clientY, () => (autoScrollRaf = requestAnimationFrame(() => runMove(ev))));
      const hit = cellAt(ev);
      if (!hit) return;
      const rect = rectFromCells(start, hit.cell, hit.vertical);
      if (rect) this.applyColumnRect(rect, hit.cell.line);
      else this.selectOnLine(start, hit.cell);
    };
    const move = (ev: MouseEvent): void => {
      if (!this.dragAnchor || !this.view) return;
      if (autoScrollRaf) cancelAnimationFrame(autoScrollRaf);
      runMove(ev);
    };
    const cleanup = (): void => {
      window.removeEventListener('mousemove', move);
      window.removeEventListener('mouseup', up);
      window.removeEventListener('blur', cancel);
      window.removeEventListener('pointercancel', cancel);
      if (autoScrollRaf) cancelAnimationFrame(autoScrollRaf);
      this.cancelColumnDrag = null;
    };
    // 窗口失焦、指针被系统取消（触控笔、系统手势）：拖拽半途而止，已拖出的选区原样保留
    const cancel = (): void => {
      cleanup();
      this.dragAnchor = null;
    };
    const up = (ev: MouseEvent): void => {
      const start = this.dragAnchor;
      // 指针在编辑区之外松开时取不到位置：按起点收尾
      const hit = cellAt(ev) ?? (start ? { cell: start, vertical: false } : null);
      cleanup();
      this.dragAnchor = null;
      if (!start || !hit || !this.view) return;
      const rect = rectFromCells(start, hit.cell, hit.vertical);
      if (!rect && e.altKey && !this.columnMode && hit.cell.line === start.line && hit.cell.cell === start.cell) {
        this.toggleColumnCaret(hit.cell);
        this.view.focus();
        return;
      }
      if (rect) this.applyColumnRect(rect, hit.cell.line);
      else this.selectOnLine(start, hit.cell);
      this.view.focus();
    };
    this.cancelColumnDrag = cancel;
    window.addEventListener('mousemove', move);
    window.addEventListener('mouseup', up);
    window.addEventListener('blur', cancel);
    window.addEventListener('pointercancel', cancel);
    return true;
  }

  /** 同一逻辑行按普通文本选择，不能在松手时把已拖出的选区抹成光标。 */
  private selectOnLine(a: Cell, b: Cell): void {
    this.columnRect = null;
    const line = this.view.state.doc.line(a.line);
    this.view.dispatch({ selection: {
      anchor: line.from + charAtVisualCol(line.text, a.cell),
      head: line.from + charAtVisualCol(line.text, b.cell),
    } });
    this.findBar?.refreshScope();
  }

  /**
   * Alt+点击：点击处新增一个列光标；该行已有列光标则移除。行可以不连续，各光标的列也可以不同；
   * 只剩一行时结束列会话，留一个普通光标。
   */
  private toggleColumnCaret(cell: Cell): void {
    const view = this.view;
    const doc = view.state.doc;
    const rect = this.columnRect;
    if (!rect) {
      const main = view.state.selection.main.head;
      const line = doc.lineAt(main);
      if (line.number === cell.line) return; // 点在主光标所在行：没有第二个光标可加
      this.applyColumnRect(this.caretRect([{ line: line.number, cell: visualColOf(line.text, main - line.from) }, cell]));
      return;
    }
    const rows = rectLines(rect);
    const cols = this.caretColumns(rect);
    const at = rows.indexOf(cell.line);
    if (at < 0) {
      // 有宽矩形：新行并入同一窗口；零宽列光标：新光标落在点击的列
      const lines = [...rows, cell.line].sort((a, b) => a - b);
      const next: RectSpan = rect.colEnd > rect.colStart && !rect.cursorCols
        ? { ...rect, fromLine: lines[0]!, toLine: lines[lines.length - 1]!, lines }
        : this.caretRect(rows.map((line, index) => ({ line, cell: cols[index]! })).concat({ line: cell.line, cell: cell.cell }));
      this.applyColumnRect(next, cell.line);
      return;
    }
    const rest = rows.map((line, index) => ({ line, cell: cols[index]! })).filter(({ line }) => line !== cell.line);
    if (rest.length < 2) {
      // 只剩本行一个光标：结束列会话，退回该行的普通光标（点击格即光标列）
      const target = rest[0] ?? cell;
      this.columnRect = null;
      this.keyboardRect = null;
      this.preserveRect = true;
      const line = doc.line(target.line);
      view.dispatch({ selection: { anchor: line.from + charAtVisualCol(line.text, target.cell) } });
      this.preserveRect = false;
      this.findBar?.refreshScope();
      this.report();
      return;
    }
    this.applyColumnRect(this.caretRect(rest), rest[Math.max(0, Math.min(at, rest.length - 1))]!.line);
  }

  /** 一组零宽列光标（行、视觉列）→ 矩形：列全相同用统一列，否则逐行记 cursorCols；行不连续时记 lines。 */
  private caretRect(carets: Cell[]): RectSpan {
    const sorted = [...carets].sort((a, b) => a.line - b.line);
    const lines = sorted.map(({ line }) => line);
    const cols = sorted.map(({ cell }) => cell);
    const uniform = cols.every(cell => cell === cols[0]);
    const contiguous = lines.every((line, index) => index === 0 || line === lines[index - 1]! + 1);
    const col = cols[0] ?? 0;
    return {
      fromLine: lines[0] ?? 1, toLine: lines[lines.length - 1] ?? 1, colStart: col, colEnd: col,
      ...(uniform ? {} : { cursorCols: cols }), ...(contiguous ? {} : { lines }),
    };
  }

  /** 零宽矩形各行的列光标（没有逐行记录时都是 colStart）。 */
  private caretColumns(rect: RectSpan): number[] {
    return rect.cursorCols ? [...rect.cursorCols] : rectLines(rect).map(() => rect.colStart);
  }

  /** 矩形各行在文档 doc 上的选区：零宽列光标落各行自己的列，有宽窗口覆盖 [colStart, colEnd)；短行钳到行尾。 */
  private columnSelection(rect: RectSpan, doc: Text, mainLine?: number): EditorSelection {
    const perRow = !!rect.cursorCols;
    const wide = !perRow && rect.colEnd > rect.colStart;
    const ranges: SelectionRange[] = [];
    let main = -1;
    rectLines(rect).forEach((n, index) => {
      if (n < 1 || n > doc.lines) return;
      const line = doc.line(n);
      const col = perRow ? rect.cursorCols![index]! : rect.colStart;
      const from = line.from + charAtVisualCol(line.text, col);
      const to = wide ? line.from + charAtVisualCol(line.text, rect.colEnd) : from;
      if (mainLine === n) main = ranges.length;
      ranges.push(EditorSelection.range(from, to));
    });
    return EditorSelection.create(ranges, main >= 0 ? main : ranges.length - 1);
  }

  /** 主光标所在的行是否在矩形里；不在时主 range 取末行。 */
  private mainColumnLine(rect: RectSpan): number | undefined {
    const rows = rectLines(rect);
    const main = this.view.state.doc.lineAt(this.view.state.selection.main.head).number;
    return rows.includes(main) ? main : undefined;
  }

  /** 施加矩形：各行按视觉列窗口建 range 并整体替换选区；headLine 所在行为主 range，视口外时滚入。 */
  private applyColumnRect(rect: RectSpan, headLine?: number): void {
    if (!this.view) return;
    this.keyboardRect = null;
    const selection = this.columnSelection(rect, this.view.state.doc, headLine ?? this.mainColumnLine(rect));
    if (!selection.ranges.length) {
      this.columnRect = null;
      return;
    }
    this.columnRect = rect;
    this.preserveRect = true;
    try {
      this.view.dispatch({ selection, scrollIntoView: true });
    } finally {
      this.preserveRect = false;
    }
    this.findBar?.refreshScope();
  }

  /** 测试口（edit-column.test.ts）：直接施加视觉矩形 */
  applyColumnRectForTest(rect: RectSpan): void {
    this.applyColumnRect(rect);
  }

  /** 当前矩形的行数与列宽（宿主的「列编号」弹窗用）；没有矩形为 null。 */
  columnRectSize(): { lines: number; cols: number } | null {
    const rect = this.columnRect;
    return rect ? { lines: rectLines(rect).length, cols: Math.max(0, rect.colEnd - rect.colStart) } : null;
  }

  /** 按参数生成前 count 行的列编号文本（宿主的「列编号」弹窗预览用，与实际写入同一套格式化）。 */
  columnNumberingPreview(options: ColumnNumberingOptions, count: number): string[] {
    return columnNumberSequence(options, Math.max(0, count));
  }

  /** 测试口：当前矩形逐行取文本（与列命令同源，验证「右键后列宽未丢」） */
  visualRectTextForTest(): string[] {
    return this.visualRectText();
  }

  /**
   * 键盘扩块：Alt+Shift+↑/↓ 增减矩形行数，列模式（或列会话中）的 Shift+↑/↓ 同效。
   * 无矩形时从光标处起零宽矩形（光标列 = 视觉列）。
   */
  growColumnRect(dir: 1 | -1): void {
    this.extendColumnSelection(dir, 0);
  }

  /** 横向扩块（Alt+Shift+←/→，列模式或列会话中的 Shift+←/→）：一步跨一个完整的字素簇，不停在宽字符的半格上 */
  growColumnHorizontal(dir: 1 | -1): void {
    this.extendColumnSelection(0, dir);
  }

  private extendColumnSelection(rows: number, cols: number): void {
    const view = this.view;
    if (!view) return;
    const doc = view.state.doc;
    const point = (pos: number): Cell => {
      const line = doc.lineAt(pos);
      return { line: line.number, cell: visualColOf(line.text, pos - line.from) };
    };
    const selection = view.state.selection.main;
    const r = this.columnRect;
    const previous = this.keyboardRect ?? (r ? {
      anchor: { line: r.fromLine, cell: r.colStart }, head: { line: r.toLine, cell: r.colEnd },
    } : { anchor: point(selection.anchor), head: point(selection.head) });
    const line = Math.min(doc.lines, Math.max(1, previous.head.line + rows));
    const cell = cols ? stepVisualCol(doc.line(line).text, previous.head.cell, cols > 0 ? 1 : -1) : previous.head.cell;
    const head = { line, cell: Math.max(0, cell) };
    const anchor = previous.anchor;
    this.applyColumnRect({ fromLine: Math.min(anchor.line, head.line), toLine: Math.max(anchor.line, head.line),
      colStart: Math.min(anchor.cell, head.cell), colEnd: Math.max(anchor.cell, head.cell) }, head.line);
    this.keyboardRect = { anchor, head };
  }

  /** Escape 清矩形回单光标；无矩形返回 false 放行默认行为 */
  escapeColumnRect(): boolean {
    if (!this.columnRect) return false;
    const main = this.view.state.selection.main;
    this.columnRect = null;
    this.keyboardRect = null;
    this.dropColumnComposition();
    this.preserveRect = true;
    this.view.dispatch({ selection: { anchor: main.head } });
    this.preserveRect = false;
    this.findBar?.refreshScope();
    this.report();
    return true;
  }

  /** 矩形在不经选区事务的情况下变了（单击作废、关闭列模式）：让行尾虚拟列装饰按新矩形重建。 */
  private touchColumnDecor(): void {
    if (this.view && !this.destroyed) this.view.dispatch({ effects: columnDecorRefresh.of(null) });
  }

  // ---- 输入法组字与列会话 ----

  /** 组字开始：记下列会话与各行文本。组字期间只有主光标处上字，矩形不随选区同步被清。 */
  private beginColumnComposition(view: EditorView): void {
    const rect = this.columnRect;
    if (!rect || this.isReadOnly) return;
    const doc = view.state.doc;
    const rows = rectLines(rect).filter(n => n >= 1 && n <= doc.lines);
    if (!rows.length) return;
    const mainLine = doc.lineAt(view.state.selection.main.head).number;
    clearTimeout(this.imeReleaseTimer);
    this.imeEnding = false;
    this.imeColumn = {
      rect, rows, mainLine: rows.includes(mainLine) ? mainLine : rows[0]!,
      texts: new Map(rows.map(n => [n, doc.line(n).text])),
      targets: new Map(),
    };
  }

  /** 组字结束：提交可能紧随其后才到编辑器（也可能先于本事件到达），两种次序都在微任务里对账。 */
  private endColumnComposition(): void {
    if (!this.imeColumn) return;
    this.imeEnding = true;
    this.queueColumnCompositionSync();
    clearTimeout(this.imeReleaseTimer);
    this.imeReleaseTimer = setTimeout(() => this.dropColumnComposition(), 300);
  }

  /** 组字被别的事打断（单击、重新拖拽、换模式）：放弃对账，矩形交回常规规则处置。 */
  private dropColumnComposition(): void {
    clearTimeout(this.imeReleaseTimer);
    this.imeReleaseTimer = undefined;
    this.imeColumn = null;
    this.imeEnding = false;
  }

  private queueColumnCompositionSync(): void {
    if (this.imeSyncQueued) return;
    this.imeSyncQueued = true;
    queueMicrotask(() => {
      this.imeSyncQueued = false;
      this.syncColumnComposition();
    });
  }

  /**
   * 上屏对账：主光标行相对组字开始时的净变化，就是输入法最终上屏的文本。把它按同一视觉列补写到会话的其余各行
   * （编辑器的多光标组字只镜像到各行光标的实际位置，短行不会补虚拟空格），各行收敛到上屏内容之后的新零宽列光标。
   * 对账与组字提交在历史里并成一步（同一 compose 事件），一次撤销回退整次上屏。
   */
  private syncColumnComposition(): void {
    const snap = this.imeColumn;
    const view = this.view;
    if (!snap || !view || this.destroyed) return;
    const doc = view.state.doc;
    if (snap.mainLine > doc.lines) {
      this.dropColumnComposition();
      return;
    }
    const committed = netInsertion(snap.texts.get(snap.mainLine)!, doc.line(snap.mainLine).text);
    if (committed === null) return; // 主行还没有净变化：提交晚于 compositionend，等下一次文档更新
    const { rect } = snap;
    const perRow = !!rect.cursorCols;
    const wide = !perRow && rect.colEnd > rect.colStart;
    const changes: { from: number; to: number; insert: string }[] = [];
    const carets: Cell[] = [];
    const ranges: SelectionRange[] = [];
    let main = -1;
    let offset = 0;
    snap.rows.forEach((n, index) => {
      if (n > doc.lines) return;
      const before = snap.texts.get(n)!;
      const current = doc.line(n).text;
      const col = perRow ? (rect.cursorCols?.[index] ?? rect.colStart) : rect.colStart;
      const width = visualWidth(before);
      const from = width < col ? before.length : charAtVisualCol(before, col);
      const to = wide && width >= col ? charAtVisualCol(before, rect.colEnd) : from;
      const pad = ' '.repeat(Math.max(0, col - width));
      const target = before.slice(0, from) + pad + committed + before.slice(to);
      const line = doc.line(n);
      // 该行被上屏之外的编辑改过：不动它，免得覆盖别处的内容
      const untouched = current === before || current === snap.targets.get(n)
        || netInsertion(before, current) === committed;
      if (current !== target) {
        if (n !== snap.mainLine && !untouched) return;
        changes.push({ from: line.from, to: line.to, insert: target });
      }
      snap.targets.set(n, target);
      const at = line.from + offset + from + pad.length + committed.length;
      carets.push({ line: n, cell: col + visualWidth(committed, col) });
      if (n === snap.mainLine) main = ranges.length;
      ranges.push(EditorSelection.cursor(at));
      offset += target.length - current.length;
    });
    if (!ranges.length) {
      this.dropColumnComposition();
      return;
    }
    const next = this.caretRect(carets);
    this.columnRect = next;
    this.keyboardRect = null;
    this.preserveRect = true;
    try {
      view.dispatch(changes.length
        ? { changes, selection: EditorSelection.create(ranges, Math.max(0, main)), userEvent: 'input.type.compose' }
        : { selection: EditorSelection.create(ranges, Math.max(0, main)) });
    } finally {
      this.preserveRect = false;
    }
    this.findBar?.refreshScope();
    this.report();
    // 上屏已落到各行：对账结束。之后的文档更新（紧接着的删除、继续键入）都是新的编辑，不再按快照重放
    this.dropColumnComposition();
  }

  /**
   * 视觉矩形 → 逐行 CM 变更的通用映射：
   * a/b = 该行字符窗口 [a,b)（视觉列 colStart / colEnd 映射的结果）；pad > 0 表示 colStart 超出行尾
   * （虚拟列），由 gen 决定是否前置补空格。gen 返回 null 跳过该行。
   */
  private visualChanges(
    rect: RectSpan,
    gen: (n: number, lineFrom: number, a: number, b: number, text: string, pad: number) => { from: number; to: number; insert: string } | null
  ): { from: number; to: number; insert: string }[] {
    if (!this.view || !rect) return [];
    const doc = this.view.state.doc;
    const out: { from: number; to: number; insert: string }[] = [];
    for (const n of rectLines(rect)) {
      if (n < 1 || n > doc.lines) continue;
      const line = doc.line(n);
      const w = visualWidth(line.text);
      const c =
        w < rect.colStart
          ? gen(n, line.from, line.length, line.length, line.text, rect.colStart - w)
          : gen(n, line.from, charAtVisualCol(line.text, rect.colStart), charAtVisualCol(line.text, rect.colEnd), line.text, 0);
      if (c) out.push(c);
    }
    return out;
  }

  /**
   * 对矩形各行的窗口做同一改写：content 是该行窗口的新内容（短行先补虚拟空格再写入），null 表示这一行不动。
   * 返回变更与改写后的窗口——右缘取各行新内容的最大宽度，只增不减，链式操作因此不丢选区上下文。
   */
  private rewriteColumn(
    rect: RectSpan,
    content: (n: number, text: string, a: number, b: number) => string | null
  ): { changes: { from: number; to: number; insert: string }[]; next: RectSpan } {
    const doc = this.view.state.doc;
    const changes: { from: number; to: number; insert: string }[] = [];
    let right = rect.colEnd;
    for (const n of rectLines(rect)) {
      if (n < 1 || n > doc.lines) continue;
      const line = doc.line(n);
      const width = visualWidth(line.text);
      const virtual = width < rect.colStart;
      const a = virtual ? line.text.length : charAtVisualCol(line.text, rect.colStart);
      const b = virtual ? line.text.length : charAtVisualCol(line.text, rect.colEnd);
      const next = content(n, line.text, a, b);
      if (next === null || (virtual && !next)) continue;
      right = Math.max(right, rect.colStart + visualWidth(next, rect.colStart));
      const insert = (virtual ? ' '.repeat(rect.colStart - width) : '') + next;
      if (insert !== line.text.slice(a, b)) changes.push({ from: line.from + a, to: line.from + b, insert });
    }
    return { changes, next: { ...rect, colEnd: right } };
  }

  /**
   * 列事务：变更、更新后的矩形与选区同一次派发，一步撤销；随后同步查找范围与状态栏。
   * 选区按「应用变更之后」的文档计算：先用同一份变更试算一次拿到新文档，不派发。
   */
  private commitColumn(changes: { from: number; to: number; insert: string }[], next: RectSpan, userEvent = 'column.edit'): void {
    const view = this.view;
    if (!view) return;
    const preview = view.state.update({ changes });
    this.columnRect = next;
    this.keyboardRect = null;
    this.preserveRect = true;
    try {
      view.dispatch({ changes, selection: this.columnSelection(next, preview.newDoc, this.mainColumnLine(next)), userEvent });
    } finally {
      this.preserveRect = false;
    }
    // 状态栏同步来自上面那次派发：事务显式设置了选区，更新监听必然上报一次（此时矩形已是更新后的那一个），不重复上报
    this.findBar?.refreshScope();
  }

  /**
   * 列内键入：把文本落到每个列光标 / 矩形窗口所在的视觉列。短行先补空格到该列（行尾之外是虚拟格），
   * 有宽窗口被替换。落字后折叠为零宽列光标，停在刚键入内容之后——连续键入因此逐字追加，而不是互相覆盖。
   */
  typeInColumn(text: string): boolean {
    const view = this.view;
    const rect = this.columnRect;
    if (!view || !rect || this.isReadOnly || text.includes('\n')) return false;
    const doc = view.state.doc;
    const rows = rectLines(rect);
    if (rows.length < 2) return false; // 单行光标：交给编辑器默认行为
    const perRow = !!rect.cursorCols;
    const wide = !perRow && rect.colEnd > rect.colStart;
    const changes: { from: number; to: number; insert: string }[] = [];
    const carets: Cell[] = [];
    rows.forEach((n, index) => {
      if (n < 1 || n > doc.lines) return;
      const line = doc.line(n);
      const col = perRow ? (rect.cursorCols?.[index] ?? rect.colStart) : rect.colStart;
      const virtual = visualWidth(line.text) < col;
      const from = virtual ? line.text.length : charAtVisualCol(line.text, col);
      const to = wide && !virtual ? charAtVisualCol(line.text, rect.colEnd) : from;
      changes.push({ from: line.from + from, to: line.from + to, insert: (virtual ? padTo(col, line.text) : '') + text });
      carets.push({ line: n, cell: col + visualWidth(text, col) });
    });
    this.commitColumn(changes, this.caretRect(carets), 'input.type');
    return true;
  }

  /** 多行列光标上的 Tab：在列位插入缩进单位，列光标随之右移，不破坏列选区。 */
  private columnTab(): boolean {
    const view = this.view;
    if (!view || !this.columnRect || this.isReadOnly) return false;
    if (rectLines(this.columnRect).length < 2) return false;
    return this.typeInColumn(view.state.facet(indentUnit));
  }

  /** 矩形逐行文本（视觉口径：短行按视觉宽度补齐，通用复制语义） */
  private visualRectText(): string[] {
    const rect = this.columnRect;
    if (!rect || !this.view) return [];
    return rectText(rect, n => this.view.state.doc.line(n).text);
  }

  private lineRef(n: number): { from: number; text: string } {
    const l = this.view.state.doc.line(n);
    return { from: l.from, text: l.text };
  }

  /** 范围内替换单处：矩形行 × 逐行视觉列窗口，最早命中 */
  private scopedReplaceOne(
    needle: string,
    replacement: string,
    opts: { caseSensitive: boolean; wholeWord: boolean; regex: boolean },
    rect: RectSpan
  ): { line: number; text: string } | null {
    for (const n of rectLines(rect)) {
      const { text } = this.lineRef(n);
      const a = charAtVisualCol(text, rect.colStart);
      const b = charAtVisualCol(text, rect.colEnd);
      const r = replaceInLine(text, { find: needle, replaceWith: replacement, ...opts, colStart: a + 1, colEnd: b });
      if (r) return { line: n, text: r.text };
    }
    return null;
  }

  /** 范围内全部替换 */
  private scopedReplaceAll(
    needle: string,
    replacement: string,
    opts: { caseSensitive: boolean; wholeWord: boolean; regex: boolean },
    rect: RectSpan
  ): { changes: { line: number; text: string }[]; count: number } {
    const changes: { line: number; text: string }[] = [];
    let count = 0;
    for (const n of rectLines(rect)) {
      const { text } = this.lineRef(n);
      const a = charAtVisualCol(text, rect.colStart);
      const b = charAtVisualCol(text, rect.colEnd);
      const r = replaceInLine(text, { find: needle, replaceWith: replacement, ...opts, colStart: a + 1, colEnd: b });
      if (r) {
        changes.push({ line: n, text: r.text });
        count += r.count;
      }
    }
    return { changes, count };
  }

  /** 位置区间是否落在视觉矩形内（查找范围）：行在矩形内且与该行字符窗口相交 */
  private posInRect(doc: { lineAt: (p: number) => { from: number; to: number; number: number; text: string } }, from: number, to: number, rect: RectSpan): boolean {
    const l = doc.lineAt(from);
    if (rect.lines ? !rect.lines.includes(l.number) : l.number < rect.fromLine || l.number > rect.toLine) return false;
    const a = charAtVisualCol(l.text, rect.colStart);
    const b = charAtVisualCol(l.text, rect.colEnd);
    return from < l.from + b && to > l.from + a; // 窗口相交
  }

  /** 记下的矩形优先；否则从当前选区钳回（CM 越界 range 不再整块作废） */
  private activeRect(): RectSpan | null {
    return this.columnRect ?? this.rectNow();
  }

  /**
   * 删除键在列会话上的含义：有宽矩形——不论退格还是向前删除——都是删掉窗口内容，收敛到左缘的零宽列光标；
   * 零宽列光标——退格删光标左侧的一个字素簇，向前删除删光标所在的一个字素簇，列光标保持。
   * 没有列会话时返回 false，交给编辑器默认行为。
   */
  private columnDeleteIfAny(dir: 'backward' | 'forward'): boolean {
    const rect = this.activeRect();
    if (!rect) return false;
    if (this.isReadOnly) return true; // 只读：吞掉按键，矩形与文档都不动
    if (rect.colEnd > rect.colStart && !rect.cursorCols) {
      this.cmdDelete();
      return true;
    }
    // 零宽列光标不足两行时没有「列」可删：清掉这个只剩一行的会话，放行编辑器默认的退格 / 删除
    if (!this.deleteColumnCluster(dir)) {
      this.columnRect = null;
      this.keyboardRect = null;
      this.report();
      return false;
    }
    return true;
  }

  /** 零宽列光标的退格 / 向前删除；供键位与测试直接调用。 */
  columnBackspace(): boolean {
    return this.deleteColumnCluster('backward');
  }

  columnDeleteForward(): boolean {
    return this.deleteColumnCluster('forward');
  }

  /**
   * 零宽列光标的逐行删除：退格删光标左侧一个完整字素簇并让列光标随之前移；向前删除删光标处一个字素簇，列光标不动。
   * 光标落在行尾之外的虚拟格上时没有字符可删，只把列位挪回一格；整行都在行首 / 行尾之外时该行不动作。
   */
  private deleteColumnCluster(dir: 'backward' | 'forward'): boolean {
    const view = this.view;
    const rect = this.columnRect;
    if (!view || !rect || this.isReadOnly) return false;
    const rows = rectLines(rect);
    if (rows.length < 2) return false;
    const doc = view.state.doc;
    const changes: { from: number; to: number; insert: string }[] = [];
    const carets: Cell[] = [];
    let touched = false;
    rows.forEach((n, index) => {
      if (n < 1 || n > doc.lines) return;
      const line = doc.line(n);
      const col = rect.cursorCols?.[index] ?? rect.colStart;
      const hit = clusterDeleteRange(line.text, col, dir);
      // 虚拟格上没有字符可删：只把列位挪回一格
      const retreat = !hit && dir === 'backward' && col > 0 && visualWidth(line.text) < col;
      if (hit) {
        changes.push({ from: line.from + hit.from, to: line.from + hit.to, insert: '' });
      }
      if (hit || retreat) touched = true;
      carets.push({ line: n, cell: hit ? hit.col : retreat ? col - 1 : col });
    });
    if (!touched) return true; // 各行都没有可删的内容：按键由列会话吃掉，不去做跨行合并
    this.commitColumn(changes, this.caretRect(carets), 'delete');
    return true;
  }

  /** 列模式开时编辑区 crosshair 光标反馈 */
  private syncColumnCursor(): void {
    this.host.classList.toggle('col-mode', this.columnMode);
    if (this.view) this.view.scrollDOM.classList.toggle('col-mode', this.columnMode);
  }

  /** 是否为多选区（右键"列操作"子菜单显示依据之一） */
  hasMultiSelection(): boolean {
    return !!this.view && this.view.state.selection.ranges.length > 1;
  }

  // ---- 编辑态缩略图数据（MinimapAdapter 第四次复用，CM 滚动容器+doc 行数据） ----
  private rail: MinimapAdapter | null = null;
  private docVer = 0;
  /** 编辑态缩略图着色缓存（「编辑态同享」欠账）：行号 → 语法区间；
   *  用查看态同一 highlightLines（Lezer + classHighlighter），按采样行惰性计算 */
  private mmSpanCache = new Map<number, { text: string; spans: Span[] }>();
  private mmSpanLanguage: string | null | undefined;
  private mmSpanVersion = 0;

  /** 缩略图行着色（按行文本复用；无语言返回 undefined = 单色条） */
  private mmLineSpans(n: number): Span[] | undefined {
    if (!this.view) return undefined;
    const language = this.language;
    if (this.mmSpanLanguage !== language) {
      this.mmSpanCache.clear();
      this.mmSpanLanguage = language;
    }
    const d = this.view.state.doc;
    if (n < 1 || n > d.lines) return undefined;
    const text = d.line(n).text;
    const cached = this.mmSpanCache.get(n);
    if (cached?.text === text) {
      this.mmSpanCache.delete(n);
      this.mmSpanCache.set(n, cached);
      return cached.spans;
    }
    const spans = highlightLines([text], language ?? '')[0] ?? [];
    this.mmSpanCache.set(n, { text, spans });
    if (this.mmSpanCache.size > 2048) this.mmSpanCache.delete(this.mmSpanCache.keys().next().value!);
    return spans;
  }

  /** 向右轨宿主提供数据的唯一方式：编辑器未就绪或已销毁时返回 null。
   *  源码编辑面不再自行挂接缩略图，只提供数据——创建、同步、拆除都在壳层的右轨宿主里；
   *  原有的 attach / detach / reattach 系列随之删除（切标签暂存时宿主释放，恢复时重新占有）。 */
  railAdapter(): MinimapAdapter | null {
    if (this.destroyed || !this.view) return null;
    this.rail ??= {
      scrollTop: () => this.view?.scrollDOM.scrollTop ?? 0,
      scrollHeight: () => this.view?.scrollDOM.scrollHeight ?? 1,
      clientHeight: () => this.view?.scrollDOM.clientHeight ?? 1,
      scrollTo: y => {
        if (this.view) this.view.scrollDOM.scrollTop = y;
      },
      totalLines: () => this.view?.state.doc.lines ?? 1,
      lineText: n => {
        const d = this.view?.state.doc;
        return d && n >= 1 && n <= d.lines ? d.line(n).text : undefined;
      },
      lineSpans: n => this.mmLineSpans(n),
      spansVersion: () => this.mmSpanVersion,
      cacheVersion: () => this.docVer,
      contentElement: () => this.view?.contentDOM ?? null,
      goToLine: n => {
        const v = this.view;
        if (!v) return;
        const l = v.state.doc.line(Math.min(Math.max(1, n), v.state.doc.lines));
        v.dispatch({ selection: { anchor: l.from }, scrollIntoView: true });
      },
      // 地图导航只滚动：不移光标、不动横向位置（移光标的话拖动地图会一路拖着光标走，软换行关时横向回到第 0 列）
      scrollToLine: n => { if (this.view) cmScrollToLine(this.view, n); },
      visibleLines: () => (this.view ? cmVisibleLines(this.view) : null),
      // 滑块按行坐标落位：拖动按同一坐标反算（比例 → 目标首行），滑块才始终在指针之下
      scrollToRatio: ratio => { if (this.view) cmScrollToRailRatio(this.view, ratio); },
    };
    return this.rail;
  }

  /** 当前位置锚（切标签/切形态时由 app 存入缓冲；跨形态按源码行还原） */
  captureScrollAnchor(): ScrollAnchor | undefined {
    return this.view ? cmCaptureAnchor(this.view, 'source') : undefined;
  }

  /** 暂存视图恢复显示后还原位置（隐藏期间浏览器不保留滚动偏移） */
  restoreScrollAnchor(anchor: ScrollAnchor): void {
    if (this.view && !this.destroyed) cmRestoreAnchor(this.view, anchor, 'source');
  }

  /** 列模式是否开启（列模式开时「列操作 ▸」恒可达，不依赖多选区形态） */
  isColumnModeOn(): boolean {
    return this.columnMode;
  }

  /** 已记下矩形（右键清掉 CM 选区后列命令仍要在） */
  hasColumnRect(): boolean {
    return this.columnRect != null;
  }

  /** 当前列会话的矩形（视觉列口径，没有即 null）的只读副本：colEnd === colStart 即零宽列光标。 */
  getColumnRect(): RectSpan | null {
    return this.columnRect ? { ...this.columnRect } : null;
  }

  /** 行批处理统一入口（编辑菜单"行批处理 ▸"：选区行或全文） */
  lineBatch(op: LineBatchOp): void {
    switch (op) {
      case 'sort': return this.cmdSort();
      case 'dedupe': return this.cmdDedupe();
      case 'removeEmpty': return this.cmdRemoveEmpty();
      case 'trim': return this.cmdTrim();
      case 'tabsToSpaces': return this.cmdTabsToSpaces();
      case 'spacesToTabs': return this.cmdSpacesToTabs();
    }
  }

  /** 文本批处理：选区所在行（无选区=全文）整体变换 */
  private transformLines(fn: (lines: string[]) => string[]): void {
    const { state } = this.view;
    const sel = state.selection;
    const wholeDoc = sel.ranges.length === 1 && sel.ranges[0].from === sel.ranges[0].to;
    // 用循环求端点：超大矩形选区（十万级 range）展开成参数会超出调用栈上限
    let from = wholeDoc ? 0 : Infinity;
    let to = wholeDoc ? state.doc.length : -Infinity;
    if (!wholeDoc) for (const range of sel.ranges) { from = Math.min(from, range.from); to = Math.max(to, range.to); }
    const startLine = state.doc.lineAt(from).number;
    let endLine = state.doc.lineAt(to).number;
    // 文末断行在 doc 末位产生一个幻影空行（lineAt(doc.length) 命中它）：它不是可排序内容，
    // wholeDoc 时排除（否则被排到首行）；替换范围随之收回到最后一个实有行，文末换行不进替换（不吞尾换行）。
    if (wholeDoc && endLine > startLine) {
      const last = state.doc.line(endLine);
      if (last.from === to && last.text === '') endLine -= 1;
    }
    const lines: string[] = [];
    for (let n = startLine; n <= endLine; n++) lines.push(state.doc.line(n).text);
    const text = fn(lines).join('\n');
    this.view.dispatch({
      changes: { from: state.doc.line(startLine).from, to: state.doc.line(endLine).to, insert: text },
    });
    this.view.focus();
  }

  private cmdSort(): void {
    this.transformLines(ls => [...ls].sort((a, b) => a.localeCompare(b)));
  }
  private cmdDedupe(): void {
    this.transformLines(ls => [...new Set(ls)]);
  }
  private cmdRemoveEmpty(): void {
    this.transformLines(ls => ls.filter(l => l.trim() !== ''));
  }
  private cmdTrim(): void {
    this.transformLines(ls => ls.map(l => l.replace(/\s+$/, '')));
  }
  private cmdTabsToSpaces(): void {
    this.transformLines(ls => ls.map(l => l.replace(/\t/g, '    ')));
  }
  private cmdSpacesToTabs(): void {
    this.transformLines(ls => ls.map(l => l.replace(/ {4}/g, '\t')));
  }

  private ranges(): { from: number; to: number }[] {
    const sel = this.view.state.selection;
    return sel.ranges.map(r => ({ from: r.from, to: r.to })).sort((a, b) => a.from - b.from);
  }

  /** 矩形重建（rect.ts 纯函数）：当前选区是矩形时返回 [colStart, colEnd) 跨度 */
  private rectNow() {
    return rectOf(this.ranges(), this.view.state.doc);
  }

  private report(): void {
    if (this.destroyed || !this.view) return; // 读取尚未完成（或失败）时编辑器还没建出来
    const rs = this.ranges();
    // 零复制口径：r.to - r.from 与 sliceString().length 同为 UTF-16 码元数
    let chars = 0;
    for (const r of rs) chars += r.to - r.from;
    const pos = this.view.state.selection.main.head;
    const ln = this.view.state.doc.lineAt(pos);
    this.onStatus({
      columnMode: this.columnMode,
      ranges: rs.length,
      selChars: chars,
      dirty: this.dirty,
      overwrite: this.overwrite,
      line: ln.number,
      col: pos - ln.from + 1,
      newline: this.newline,
      wrap: this.wrapOn,
      rect: this.columnRect ? { lines: rectLines(this.columnRect).length, cols: this.columnRect.colEnd - this.columnRect.colStart } : null,
    });
  }

  // ---- 列命令（视觉列口径 + 虚拟空格；公有化供右键「列操作 ▸」）----
  // 改写类命令一律先看只读：只读下立即返回，不动文档也不动选区。

  async cmdFill(): Promise<void> {
    if (this.isReadOnly || !this.view) return;
    const rect = this.columnRect;
    const asked = await this.ask(t('ed.fillText'));
    if (asked === null || this.destroyed || !this.view || this.isReadOnly) return; // 取消；空串 = 清空窗口内容
    if (rect) {
      // 矩形填充：各行窗口换成填充文本，窗口宽度随之更新；短行先补虚拟空格
      const { changes, next } = this.rewriteColumn(rect, () => asked);
      this.commitColumn(changes, next);
      this.view.focus();
      return;
    }
    if (!asked) return;
    // 无矩形：插入列——从光标行到文末，按光标的视觉列插入，短行补空格
    const pos = this.view.state.selection.main.head;
    const line = this.view.state.doc.lineAt(pos);
    const changes = insertColumnChanges(line.number, visualColOf(line.text, pos - line.from), n => this.lineRef(n), asked, this.view.state.doc.lines);
    if (changes.length) this.view.dispatch({ changes, userEvent: 'column.edit' });
    this.view.focus();
    this.report();
  }

  /**
   * 结构化列编号：各行窗口换成 start + i × step 的序号（进制、补零位数、前后缀见 ColumnNumberingOptions）。
   * 未传参数时交给宿主的参数弹窗（onColumnNumbering）；没有弹窗、取消或只读时不动作。
   */
  async cmdNumbering(opts?: ColumnNumberingOptions): Promise<void> {
    if (this.isReadOnly || !this.view) return;
    const rect = this.columnRect;
    let options: ColumnNumberingOptions | null | undefined = opts;
    if (!options) {
      if (!this.onColumnNumbering) return;
      options = await this.onColumnNumbering();
      if (!options || this.destroyed || this.isReadOnly || !this.view) return;
    }
    const format = columnNumberFormatter(options);
    if (rect) {
      let index = 0;
      // 末行是空行时不编号，也不占序号
      const { changes, next } = this.rewriteColumn(rect, (n, text) => n === rect.toLine && !text.trim() ? null : format(index++));
      this.commitColumn(changes, next);
      this.view.focus();
      return;
    }
    // 没有记下的矩形、只有零散选区：逐个选区写序号
    const changes = this.ranges().map((r, i) => ({ from: r.from, to: r.to, insert: format(i) }));
    this.view.dispatch({ changes, userEvent: 'column.edit' });
    this.view.focus();
    this.report();
  }

  cmdCase(mode: 'upper' | 'lower'): void {
    if (this.isReadOnly || !this.view) return;
    const rect = this.columnRect;
    if (rect) {
      const { changes, next } = this.rewriteColumn(rect, (_n, text, a, b) => {
        const slice = text.slice(a, b);
        return mode === 'upper' ? slice.toUpperCase() : slice.toLowerCase();
      });
      this.commitColumn(changes, next);
      this.view.focus();
      return;
    }
    const changes = this.ranges().map(r => {
      const slice = this.view.state.sliceDoc(r.from, r.to);
      return { from: r.from, to: r.to, insert: mode === 'upper' ? slice.toUpperCase() : slice.toLowerCase() };
    });
    if (changes.length) this.view.dispatch({ changes, userEvent: 'column.edit' });
    this.view.focus();
    this.report();
  }

  /** 删除矩形窗口内容（右键「删除列」与宽矩形上的删除键共用），收敛到左缘的零宽列光标。
   *  零宽列光标上没有可删的窗口：不动作、选区原样保留（逐字删除走 columnBackspace / columnDeleteForward）。 */
  cmdDelete(): void {
    if (this.isReadOnly || !this.view) return;
    const rect = this.columnRect;
    if (rect) {
      if (rect.cursorCols || rect.colEnd === rect.colStart) return;
      const changes = this.visualChanges(rect, (_n, lf, a, b, _text, pad) => pad > 0 || b <= a ? null : { from: lf + a, to: lf + b, insert: '' });
      this.commitColumn(changes, { ...rect, colEnd: rect.colStart });
      this.view.focus();
      return;
    }
    const changes = this.ranges().filter(r => r.to > r.from).map(r => ({ from: r.from, to: r.to }));
    if (changes.length) this.view.dispatch({ changes, userEvent: 'column.edit' });
    this.view.focus();
    this.report();
  }

  /** 列剪切：有宽矩形按视觉口径取矩形文本（短行补齐）；零宽列光标按普通光标复制、不删内容。 */
  async cmdCut(): Promise<void> {
    if (this.isReadOnly || !this.view) return;
    const doc = this.view.state.doc;
    const r0 = this.columnRect;
    const rect = r0 && r0.colEnd > r0.colStart ? r0 : null; // 零宽列光标：复制按普通光标，删除无操作
    let text: string;
    if (rect) {
      text = this.visualRectText().join('\n');
    } else if (r0) {
      const main = this.view.state.selection.main;
      const ln = doc.lineAt(main.head);
      text = ln.text + (ln.number < doc.lines ? '\n' : '');
    } else {
      text = this.ranges().map(r => doc.sliceString(r.from, r.to)).join('\n');
    }
    markRectCopy(!!rect, text); // 剪切与复制同补来源标记：剪切出的矩形块粘贴时才判得出列来源
    await writeClipboardText(text);
    this.cmdDelete();
  }

  /**
   * 列粘贴（语义矩阵）：判决单一函数 `planColumnPaste`（rect.ts），键位
   * Mod-v/右键粘贴/菜单粘贴同一判决——矩形活动（有宽）覆盖、零宽矩形与单光标列意图列插入、
   * 零宽×单行列位普通插入、其余普通粘贴；覆盖/列插入生成共口径（`columnPasteChanges`）：
   * 文末续行、块行数少于目标行不追加、EOL 缓冲恒 LF（CRLF 由保存侧按主行尾统一回写）、
   * 粘贴后列光标恢复与粘贴同一事务（~22）。右键「列操作 ▸ 粘贴列」传 `{ force: true }`
   * （显式列意图，不限列模式）；pasteColumnIfApplicable 判决进入时缺省 force（读剪贴板后
   * 按实际文本终判来源标记，中途其它复制自动回普通粘贴）。
   */
  async cmdPaste(opts: { force?: boolean } = {}): Promise<void> {
    if (this.isReadOnly || !this.view) return;
    const text = await readClipboardText();
    if (!text || this.destroyed || !this.view || this.isReadOnly) return;
    const st = this.view.state;
    const sel = st.selection;
    let cursor: { line: number; col: number } | null = null;
    if (sel.ranges.length === 1 && sel.main.from === sel.main.to) {
      const ln = st.doc.lineAt(sel.main.head);
      cursor = { line: ln.number, col: visualColOf(ln.text, sel.main.head - ln.from) };
    }
    const plan = planColumnPaste({
      rect: this.columnRect,
      columnMode: this.columnMode,
      cursor,
      clipText: text,
      clipIsRect: text.includes('\n') && wasRectCopy(text),
      force: opts.force,
    });
    if (plan.kind === 'overwrite' || plan.kind === 'columnInsert') {
      const res = columnPasteChanges(plan, {
        lineAt: n => {
          const l = st.doc.line(n);
          return { from: l.from, text: l.text };
        },
        totalLines: st.doc.lines,
        docLength: st.doc.length,
      });
      this.columnRect = res.rectAfter;
      this.keyboardRect = null;
      this.preserveRect = true; // 同事务改选区（列光标恢复），勿让 updateListener 清掉矩形
      this.view.dispatch({
        changes: res.changes,
        selection: EditorSelection.create(res.selection.map(r => EditorSelection.range(r.from, r.to))),
        scrollIntoView: true,
        userEvent: 'input.paste',
      });
      this.preserveRect = false;
      this.findBar?.refreshScope();
      this.view.focus();
      this.report();
      return;
    }
    if (plan.kind === 'plainAtCol') {
      // 零宽矩形 × 单行（矩阵）：列位普通单行插入（虚拟列补空格），矩形不保留
      const line = st.doc.line(plan.line);
      const w = visualWidth(line.text);
      const at = w < plan.col ? line.to : line.from + charAtVisualCol(line.text, plan.col);
      const insert = w < plan.col ? ' '.repeat(plan.col - w) + plan.text : plan.text;
      this.columnRect = null;
      this.view.dispatch({ changes: { from: at, to: at, insert }, selection: { anchor: at + insert.length }, userEvent: 'input.paste' });
      this.view.focus();
      return;
    }
    // 普通粘贴（矩阵未命中列语义）；多选区时保持既有逐光标分发（显式粘贴列入口可达的边角）
    const parts = text.split('\n');
    if (sel.ranges.length > 1) {
      const cursors = sel.ranges.map(r => r.to).sort((a, b) => a - b);
      this.view.dispatch({
        changes: cursors.map((pos, i) => ({ from: pos, insert: parts[Math.min(i, parts.length - 1)] ?? '' })),
        userEvent: 'input.paste',
      });
      this.view.focus();
      return;
    }
    this.view.dispatch(st.replaceSelection(text));
    this.view.focus();
  }

  /** 求和选区（列求和）：忽略非数字，结果闪示 + 复制；insert 时把结果写到主光标处（只读下只复制）。 */
  async cmdSum(insert = false): Promise<void> {
    if (!this.view) return;
    const cells = this.columnRect ? this.visualRectText() : this.ranges().map(r => this.view.state.sliceDoc(r.from, r.to));
    const sum = rectSum(cells);
    if (sum === null) {
      this.onFlash?.(t('ed.sumNone'));
      return;
    }
    const pretty = String(Math.round(sum * 1e6) / 1e6);
    await writeClipboardText(pretty);
    this.onFlash?.(tf('ed.sumDone', pretty)); // 「（已复制）」已在词条里，不再重复拼接
    if (insert && !this.isReadOnly && !this.destroyed && this.view) {
      const at = this.view.state.selection.main.head;
      this.columnRect = null;
      this.view.dispatch({ changes: { from: at, insert: pretty }, selection: { anchor: at + pretty.length }, userEvent: 'column.edit' });
      this.findBar?.refreshScope();
      this.view.focus();
      this.report();
    }
  }

  /** 插入矩形宽度的空列（不覆盖；短行先补到起始列）。选区右缘随之右移，把新空列一并框住。 */
  cmdInsertBlankColumn(): void {
    const rect = this.columnRect;
    if (this.isReadOnly || !rect || !this.view) return;
    const changes = rectInsertBlankChanges(rect, n => this.lineRef(n));
    this.commitColumn(changes, { ...rect, colEnd: rect.colEnd + Math.max(1, rect.colEnd - rect.colStart) });
    this.view.focus();
  }

  /** 行序变换（按列排序 / 去重）：整块行重排后矩形不再对应原来的行，选区收成块首的单光标。 */
  private transformColumnRows(transform: (lines: string[], rect: RectSpan) => string[]): void {
    const rect = this.columnRect;
    if (!rect || !this.view) return;
    const doc = this.view.state.doc;
    const rows = rectLines(rect);
    // 逐行点选出来的矩形可以不连续：只重排被框住的行却整块替换，会把中间没选的行删掉——不连续时不执行
    if (rows.some((n, index) => index > 0 && n !== rows[index - 1]! + 1)) {
      this.alertBox(t('msg.columnRectNotContiguous'));
      return;
    }
    const lines: string[] = [];
    for (const n of rows) lines.push(doc.line(n).text);
    const insert = transform(lines, rect).join('\n');
    if (insert === lines.join('\n')) {
      this.report();
      return;
    }
    const from = doc.line(rect.fromLine).from, to = doc.line(rect.toLine).to;
    this.columnRect = null;
    this.view.dispatch({ changes: { from, to, insert }, selection: { anchor: from }, userEvent: 'column.edit' });
    this.findBar?.refreshScope();
    this.view.focus();
  }

  cmdSortColumn(descending = false): void {
    if (this.isReadOnly) return;
    this.transformColumnRows((lines, r) => r.colEnd > r.colStart ? sortColumnBlock(lines, r.colStart, r.colEnd, descending) : lines);
  }

  cmdDedupeColumn(): void {
    if (this.isReadOnly) return;
    this.transformColumnRows((lines, r) => r.colEnd > r.colStart ? dedupeColumnBlock(lines, r.colStart, r.colEnd) : lines);
  }

  /** 把矩形各行补空格到窗口右缘（长行不动）；矩形保持。 */
  cmdPadColumn(): void {
    const rect = this.columnRect;
    if (this.isReadOnly || !rect || !this.view) return;
    const doc = this.view.state.doc;
    const changes: { from: number; to: number; insert: string }[] = [];
    for (const n of rectLines(rect)) {
      if (n < 1 || n > doc.lines) continue;
      const line = doc.line(n);
      const missing = rect.colEnd - visualWidth(line.text);
      if (missing > 0) changes.push({ from: line.to, to: line.to, insert: ' '.repeat(missing) });
    }
    this.commitColumn(changes, rect);
    this.view.focus();
  }

  /** 矩形窗口内完整的十进制数字统一增减（保留位数与前导零）。变宽的数字把窗口右缘撑开，窗口只增不减。 */
  cmdChangeColumnNumbers(delta: 1 | -1): void {
    const rect = this.columnRect;
    const view = this.view;
    if (this.isReadOnly || !rect || !view) return;
    const doc = view.state.doc;
    const changes = rectNumberChanges(rect, n => this.lineRef(n), delta);
    if (!changes.length) {
      this.report();
      return;
    }
    let right = rect.colEnd;
    for (const n of rectLines(rect)) {
      if (n < 1 || n > doc.lines) continue;
      const line = doc.line(n);
      const row = changes.filter(change => change.from >= line.from && change.to <= line.to);
      if (!row.length) continue;
      // 原窗口右缘随本行数字的伸缩平移
      const shift = row.reduce((sum, change) => sum + change.insert.length - (change.to - change.from), 0);
      let text = '';
      let at = line.from;
      for (const change of row) {
        text += line.text.slice(at - line.from, change.from - line.from) + change.insert;
        at = change.to;
      }
      text += line.text.slice(at - line.from);
      right = Math.max(right, visualColOf(text, charAtVisualCol(line.text, rect.colEnd) + shift));
    }
    this.commitColumn(changes, { ...rect, colEnd: right });
    this.view.focus();
  }

  /** 列对齐（左 / 中 / 右）：各行窗口内容按最宽单元对齐，不足处补空格；矩形保持。 */
  cmdAlign(mode: 'left' | 'center' | 'right'): void {
    const rect = this.columnRect;
    if (this.isReadOnly || !rect || !this.view) return;
    const cells = this.visualRectText().map(s => s.trim());
    if (!cells.length) return;
    // 窗口不因对齐而变窄：最宽单元不足原窗口宽度时，仍按原宽度铺排
    const col = rect.colStart;
    let width = Math.max(rect.colEnd - rect.colStart, 1);
    for (const cell of cells) width = Math.max(width, visualWidth(cell, col));
    let index = 0;
    const { changes, next } = this.rewriteColumn(rect, () => {
      const cell = cells[index++] ?? '';
      const rest = Math.max(0, width - visualWidth(cell, col));
      return mode === 'left' ? cell + ' '.repeat(rest)
        : mode === 'right' ? ' '.repeat(rest) + cell
        : ' '.repeat(Math.floor(rest / 2)) + cell + ' '.repeat(Math.ceil(rest / 2));
    });
    this.commitColumn(changes, next);
    this.view.focus();
  }

  save(): Promise<void> {
    const task = this.saveQueue.then(() => this.saveCurrent());
    this.saveQueue = task.catch(() => {});
    return task;
  }

  relocate(path: string, move: () => Promise<void>): Promise<void> {
    const task = this.saveQueue.then(async () => { await move(); this.path = path; });
    this.saveQueue = task.catch(() => {});
    return task;
  }

  private async saveCurrent(): Promise<void> {
    if (this.destroyed || !this.view || this.isReadOnly) return;
    if (!this.path) {
      this.onSaveAsNeeded(this.view.state.doc.toString());
      return;
    }
    const savedDoc = this.view.state.doc;
    const savedPath = this.path;
    // CM 文档以 LF 连接；仅在写盘时按打开时主行尾回写。
    const content = serializeSaveText(savedDoc.toString(), this.newline);
    if (this.newlineMixed && !this.mixedNoticed) {
      this.mixedNoticed = true;
      this.onFlash?.(t('msg.nlMixedSaved'));
    }
    try {
      const stat = await textSave(savedPath, content, this.encoding, undefined, this.expectedDisk);
      // 自己的写入也会改变磁盘基线（len/mtime）；原地刷新共享基线，避免下一次保存被冲突守卫误拒。
      if (this.expectedDisk) { this.expectedDisk.len = stat.len; this.expectedDisk.modifiedMs = stat.modifiedMs; }
      const clean = !this.destroyed && this.path === savedPath && this.view.state.doc === savedDoc;
      if (clean) this.dirty = false;
      if (!this.destroyed) this.report();
      this.onSaved(savedPath, stat, clean);
    } catch (err) {
      const failure = parseError(err);
      const msg = failure.message;
      if (failure.code === 'UNMAPPABLE') {
        // 「另存为」路径的收口在 shell 的 saveTextAs 内（同一处，见 app.ts 注释）
        if (await this.confirmBox(t('ed.unmappableAsk')) && !this.destroyed) {
          this.onSaveAsNeeded(content);
        }
      } else {
        this.alertBox(failure.code === 'EXTERNAL_CHANGED' ? t('err.saveConflict') : tf('err.saveFail', msg));
      }
    }
  }

  getContent(): string {
    return this.view?.state.doc.toString() ?? '';
  }

  /** 内容体量廉价估计（autosave sizeHint）：CM doc.length 无序列化 */
  contentSizeHint(): number {
    return this.view?.state.doc.length ?? 0;
  }

  /** 自动快照分段取值；保存本身仍使用同步快照，保持显式保存的单次事务语义。 */
  snapshotContent(): Promise<string> {
    return snapshotDocument(this.view?.state.doc ?? { length: 0, sliceString: () => '' });
  }

  contentRevision(): number {
    return this.docVer;
  }

  /** 就地格式化：整文档单次替换 = 单步撤销；内容未变返回 false */
  applyFormatted(text: string): boolean {
    if (!this.view) return false;
    const cur = this.view.state.doc.toString();
    if (cur === text) return false;
    this.view.dispatch({
      changes: { from: 0, to: cur.length, insert: text },
      selection: { anchor: 0 },
    });
    this.view.focus();
    return true;
  }

  /** 行定位（CLI `path:line` 打开即编辑路径）：光标落目标行行首并滚入视口。
   *  align='top'：目标行对齐视口顶——跨模式 / 切回标签恢复阅读位置用。默认的最小滚动在向下远跳时会把目标行
   *  停在视口底，视口顶落在约一屏之前（原生门禁 md-navigation 实测：第 561 行 → 第 522 行）。 */
  goToLine(line: number, align: 'nearest' | 'top' = 'nearest'): void {
    if (!this.view || !Number.isFinite(line)) return;
    const n = Math.max(1, Math.min(Math.trunc(line), this.view.state.doc.lines));
    const l = this.view.state.doc.line(n);
    this.navigateTo(l.from, l.from, true, align);
  }

  private navigateTo(from: number, to = from, record = true, align: 'nearest' | 'top' = 'nearest'): void {
    if (record) {
      const cur = this.view.state.selection.main.head;
      this.locationHistory = this.locationHistory.slice(0, this.locationIndex + 1);
      if (this.locationHistory[this.locationHistory.length - 1] !== cur) this.locationHistory.push(cur);
      if (this.locationHistory[this.locationHistory.length - 1] !== from) this.locationHistory.push(from);
      if (this.locationHistory.length > 100) this.locationHistory.splice(0, this.locationHistory.length - 100);
      this.locationIndex = this.locationHistory.length - 1;
    }
    this.view.dispatch(align === 'top'
      ? { selection: { anchor: from, head: to }, effects: EditorView.scrollIntoView(from, { y: 'start', yMargin: 0 }) }
      : { selection: { anchor: from, head: to }, scrollIntoView: true });
    this.view.focus();
  }

  historyBack(): void {
    if (this.locationIndex > 0) this.navigateTo(this.locationHistory[--this.locationIndex]!, undefined, false);
  }

  historyForward(): void {
    if (this.locationIndex < this.locationHistory.length - 1) this.navigateTo(this.locationHistory[++this.locationIndex]!, undefined, false);
  }

  toggleBookmark(): void {
    if (!this.view) return;
    this.view.dispatch({ effects: toggleBookmark.of(this.view.state.doc.lineAt(this.view.state.selection.main.head).from) });
  }

  nextBookmark(): void {
    if (!this.view) return;
    const marks = this.view.state.field(this.bookmarkState);
    const cur = this.view.state.selection.main.head;
    const next = marks.find(p => p > cur) ?? marks[0];
    if (next !== undefined) this.navigateTo(next);
  }

  prevBookmark(): void {
    if (!this.view) return;
    const marks = this.view.state.field(this.bookmarkState);
    const cur = this.view.state.selection.main.head;
    const prev = [...marks].reverse().find(p => p < cur) ?? marks[marks.length - 1];
    if (prev !== undefined) this.navigateTo(prev);
  }

  // ---- shell 菜单/工具栏接线入口（chrome：编辑组动作仅编辑模式可用） ----
  requestSave(): void {
    void this.save();
  }

  cmUndo(): void {
    if (this.view) void (undo(this.view) || undoSelection(this.view));
  }

  cmRedo(): void {
    if (this.view) void (redo(this.view) || redoSelection(this.view));
  }

  cmSelectAll(): void {
    if (this.view) void selectAll(this.view);
  }

  /** 注释切换（Markdown 源码里 Ctrl+/ 已让给形态切换，菜单 / 右键 / 命令面板仍走这里）。 */
  cmToggleComment(): void {
    if (this.view && !this.isReadOnly) void toggleComment(this.view);
  }

  /**
   * Mod-v / 菜单粘贴的列粘贴路由：矩形活动（有宽=覆盖、零宽=列插入/
   * 列位插入）恒拦截走 `cmdPaste` 语义矩阵；单光标 +（列模式开或来源标记弱命中）也拦截，
   * 终判在 cmdPaste 内按剪贴板实际文本比对（中途其它复制自动回普通粘贴）；其余返回 false
   * 交回 CM 原生粘贴（多选区行数匹配时自动逐行分发）。键位与右键/菜单粘贴同口径。
   */
  private pasteColumnIfApplicable(): boolean {
    if (!this.view) return false;
    if (this.columnRect) {
      void this.cmdPaste();
      return true;
    }
    const sel = this.view.state.selection;
    if (!(sel.ranges.length === 1 && sel.main.from === sel.main.to && (this.columnMode || wasRectCopy()))) return false;
    void this.cmdPaste();
    return true;
  }

  cmCopy(): void {
    if (!this.view) return;
    const r0 = this.activeRect();
    const rect = r0 && r0.colEnd > r0.colStart ? r0 : null; // 零宽矩形按普通光标复制
    let text: string;
    if (rect) {
      text = rectText(rect, n => this.view.state.doc.line(n).text).join('\n');
    } else if (r0) {
      // 零宽矩形：按普通光标复制——空选区=行复制（与 CM 原生空选区同口径，含行尾换行）
      const main = this.view.state.selection.main;
      const ln = this.view.state.doc.lineAt(main.head);
      text = ln.text + (ln.number < this.view.state.doc.lines ? '\n' : '');
    } else {
      text = this.ranges().map(r => this.view.state.doc.sliceString(r.from, r.to)).join('\n');
    }
    markRectCopy(!!rect, text); // 列复制来源标记（菜单复制不经 clipboardOutputFilter）
    if (text) void writeClipboardText(text);
  }

  cmCut(): void {
    if (!this.view) return;
    this.cmCopy();
    this.cmdDelete();
  }

  cmPaste(): void {
    if (!this.view) return;
    // 菜单/右键粘贴与键位同一判决——列模式下（或来源是矩形复制）
    // 多行剪贴板按列展开，避免菜单粘贴与键位粘贴口径分裂
    if (this.pasteColumnIfApplicable()) return;
    void readClipboardText().then(text => {
      if (!text) return;
      this.view.dispatch(
        this.view.state.replaceSelection(text)
      );
      this.view.focus();
    });
  }

  private docLines(): string[] {
    const doc = this.view.state.doc;
    const out: string[] = [];
    for (let i = 1; i <= doc.lines; i++) out.push(doc.line(i).text);
    return out;
  }

  private applyLineChanges(changes: { line: number; text: string }[]): void {
    const doc = this.view.state.doc;
    const ch = changes.map(c => {
      const l = doc.line(c.line);
      return { from: l.from, to: l.from + l.text.length, insert: c.text };
    });
    this.view.dispatch({ changes: ch });
    this.view.focus();
  }

  /** 列表批量替换：按列表顺序逐对全文档替换，返回合计次数。
   *  非法正则不静默吞掉：显式经 err.findFail 文案弹出，整个批次不执行。 */
  applyBatchReplace(src: string, base: Omit<ReplaceOpts, 'find' | 'replaceWith'>): number {
    if (base.regex) {
      for (const p of parsePairs(src)) {
        try {
          buildReplaceRegex({ ...base, find: p.find });
        } catch (e) {
          this.alertBox(tf('err.findFail', e instanceof Error ? e.message : String(e)));
          return 0;
        }
      }
    }
    let total = 0;
    for (const p of parsePairs(src)) {
      const { changes, count } = replaceDocLines(this.docLines(), {
        ...base,
        find: p.find,
        replaceWith: p.replaceWith,
      });
      if (changes.length) this.applyLineChanges(changes);
      total += count;
    }
    return total;
  }

  /** 查找替换：合并进 FindBar 替换行。
   *  列范围替换保留在「批量替换」模态（多行列表承载更复杂的选项面）。
   *  seedText：外部带入的查找词（如渲染预览 ▸ 引导切源码时接力当前词），缺省取选区。 */
  openReplace(seedText?: string): void {
    if (!this.view) return;
    let seed = seedText;
    if (seed === undefined) {
      const sel0 = this.view.state.selection.main;
      seed = this.view.state.sliceDoc(sel0.from, sel0.to).slice(0, 200);
    }
    this.findBar?.show(seed, true);
  }

  /** 改写模式开关（Insert 键或状态栏"插入"灯） */
  toggleOverwrite(): void {
    this.overwrite = !this.overwrite;
    this.report();
  }

  destroy(): void {
    this.destroyed = true;
    this.cancelColumnDrag?.();
    this.dragAnchor = null;
    this.dropColumnComposition();
    this.stopParseWarmup?.(); // 解析预热随视图卸载
    this.stopParseWarmup = null;
    // 先 hide()：摘掉 document 上的 Esc 监听、清掉未决的计数定时器（否则销毁后还会再扫一遍全文）
    this.findBar?.hide();
    this.findBar?.el.remove(); // 查找栏随视图卸载
    this.findBar = null;
    this.rail = null; // 右轨组件由壳层的右轨宿主随视图拆除销毁；这里只放下数据适配器
    if (this.view) cancelCmRestore(this.view);
    this.detachSmoothWheel?.(); // 共享滚轮监听随视图卸载
    this.detachSmoothWheel = null;
    this.view?.destroy();
  }
}
