import { parseError } from '../common/errors';
// edit —— CM6 编辑缓冲（列选择与折叠的载体）。
// 列选择在 CodeMirror 6 之上实现；查看路径（大文件）仍走 TextView（Alt+拖拽矩形复制）。
// Alt+拖拽任何时候产生矩形选区；列模式开启后普通拖拽也矩形化；
// 列命令收进编辑右键「列操作」子菜单，行批处理进编辑菜单「行批处理」子菜单。
import { bufferHistory, ReadOnlyControl, restoreBufferScroll } from '../common/cm-editor-buffer';
import type { EditorBuffer } from '../common/editor-buffer';
// 伴生再出口：壳层（view-router 停靠缓冲快照）经 loadEdit() 的伴生绑定取用，不得静态 import cm-editor-buffer
export { snapshotEditorBufferState } from '../common/cm-editor-buffer';
import { startParseWarmup } from '../common/parse-warmup';
import { background } from '../common/background';
import { yieldToBrowser } from '../common/yield';
import { safeSyntaxLanguage } from './language-guard';
import { compositionGuard, isComposing } from '../common/composition';
import { attachSmoothWheel } from '../common/smooth-wheel';
import { Compartment, EditorState, Prec, StateEffect, StateField, RangeSet, findClusterBreak, type Extension } from '@codemirror/state';
import { EditorView, keymap, lineNumbers, gutter, GutterMarker, drawSelection, rectangularSelection, crosshairCursor, highlightActiveLine, ViewPlugin, Decoration, type DecorationSet, type ViewUpdate } from '@codemirror/view';
import { defaultKeymap, history, historyKeymap, indentWithTab, redo, redoSelection, selectAll, toggleComment, undo, undoSelection } from '@codemirror/commands';
import { foldGutter, foldKeymap, syntaxHighlighting } from '@codemirror/language';
import { classHighlighter } from '@lezer/highlight';
import { highlightSelectionMatches } from '@codemirror/search';
import { textReadAll, textSave, textOpen } from '../common/ipc';
import { errorText, t, tf } from '../common/i18n';
import { clampFontSize } from '../common/fontSize';
import { INVISIBLE_RE } from './view';
import { runMdFormat, type MdFormatCmd } from '../markdown-view/mdformat';
import { buildReplaceRegex, expandReplacement, parsePairs, replaceDocLines, type ReplaceOpts } from './replace';
import {
  markRectCopy,
  rectOf,
  rectOfCursors,
  rectLines,
  rectPointerPlan,
  rectSelectionCleared,
  rectText,
  columnNumberSequence,
  type ColumnNumberingOptions,
  type RectSpan,
} from './rect';
import { columnVirtualSpace } from './column-decor';
// 缩略图组件不再由源码编辑面自行挂接；编辑面只实现 RailParticipant.railAdapter() 提供数据。
import type { MinimapAdapter } from '../common/rail-surface';
import { cancelCmRestore, cmCaptureAnchor, cmRestoreAnchor, cmScrollToLine, cmScrollToRailRatio, cmVisibleLines, type ScrollAnchor } from '../common/scroll-anchor';
import { FindBar, buildNeedleRe, type FindRunResult } from './findbar';
import { findAllIn } from '../common/findall';
import { serializeSaveText } from '../common/text';
import { readClipboardText, writeClipboardText } from '../common/clipboard';
import { hasHighlightParser, highlightLines, loadHighlightParser, type Span } from './highlight';
import { snapshotDocument } from '../common/snapshot';
import { ColumnSession } from './edit-column-session';
import { ColumnCommands } from './edit-column-commands';
import { findQueryChanged, matchHighlighter, MATCH_LINE_CHARS, MATCH_LINE_HITS, posInRect, scopedReplaceAll, scopedReplaceOne, type FindQueryState } from './edit-search-decor';
// 懒绑定再出口：app.ts 启动图不静态引 scroll-surface（携 codemirror），编辑模块就位时同步取用。
export { cmScrollSurface } from '../common/scroll-surface';

export const EDIT_LIMIT = 10 * 1024 * 1024; // CM6 文档实际上限（与编辑缓冲口径一致：10MB）

const toggleBookmark = StateEffect.define<number>();
const bookmarkMarker = new class extends GutterMarker {
  toDOM(): HTMLElement {
    const el = document.createElement('span');
    el.className = 'cm-bookmark-marker';
    el.textContent = '•';
    return el;
  }
}();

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

export class EditView {
  view!: EditorView;
  private findBar: FindBar | null = null;
  /** 当前查找查询（自建视口高亮器 matchHighlighter 的数据源，onHighlightAll 记录） */
  private findQuery: FindQueryState | null = null;
  /** 列编辑会话（矩形 / 列光标 / 拖拽 / 输入法对账；状态与手势在本模块，改写命令在 ColumnCommands） */
  private colSession: ColumnSession;
  /** 列命令（右键「列操作 ▸」/菜单/键位的改写与粘贴路由） */
  private colCmds: ColumnCommands;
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
    this.onColumnModeChange = opts.onColumnModeChange;
    this.buffer = opts.buffer;
    this.newline = opts.buffer?.markdownNewline ?? null;
    this.readOnlyControl.enabled = !!opts.readOnly;
    this.dirty = opts.buffer?.dirty ?? !!opts.startDirty;
    const self = this;
    this.colSession = new ColumnSession({
      get view() { return self.view ?? null; },
      hostEl: this.host,
      isReadOnly: () => this.readOnlyControl.enabled,
      isDestroyed: () => this.destroyed,
      refreshFindScope: () => this.findBar?.refreshScope(),
      report: () => this.report(),
    });
    this.colSession.columnMode = opts.columnMode === true;
    this.colCmds = new ColumnCommands({
      get view() { return self.view ?? null; },
      session: this.colSession,
      isReadOnly: () => this.readOnlyControl.enabled,
      isDestroyed: () => this.destroyed,
      ranges: () => this.ranges(),
      activeRect: () => this.activeRect(),
      alert: msg => this.alertBox(msg),
      flash: msg => this.onFlash?.(msg),
      askFillText: () => this.ask(t('ed.fillText')),
      askColumnNumbering: () => this.onColumnNumbering?.() ?? Promise.resolve(null),
      refreshFindScope: () => this.findBar?.refreshScope(),
      report: () => this.report(),
    });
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
      hasScope: () => !!this.colSession.columnRect && this.colSession.columnRect.colEnd > this.colSession.columnRect.colStart,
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
        const scope = this.findBar?.scopeEnabled ? this.colSession.columnRect : null;
        if (scope) {
          const one = scopedReplaceOne(n => this.colSession.lineRef(n), needle, replacement, opts, scope);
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
        const scope = this.findBar?.scopeEnabled ? this.colSession.columnRect : null;
        if (scope) {
          const { changes, count } = scopedReplaceAll(n => this.colSession.lineRef(n), needle, replacement, opts, scope);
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
          rectangularSelection({ eventFilter: e => e.button === 0 && (this.colSession.columnMode || e.altKey) }),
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
            { key: 'Backspace', run: () => this.colCmds.columnDeleteIfAny('backward') },
            { key: 'Delete', run: () => this.colCmds.columnDeleteIfAny('forward') },
            { key: 'Tab', run: () => this.colSession.columnTab() },
            { key: 'Mod-v', run: () => this.colCmds.pasteColumnIfApplicable() },
            // 键盘扩块：Alt+Shift+↑/↓ 覆盖 CM 默认的行复制；Alt+Shift+←/→ 与列模式（或列会话中）的 Shift+方向键同理
            { key: 'Alt-Shift-ArrowUp', preventDefault: true, run: () => { this.colSession.growColumnRect(-1); return true; } },
            { key: 'Alt-Shift-ArrowDown', preventDefault: true, run: () => { this.colSession.growColumnRect(1); return true; } },
            { key: 'Alt-Shift-ArrowLeft', preventDefault: true, run: () => { this.colSession.growColumnHorizontal(-1); return true; } },
            { key: 'Alt-Shift-ArrowRight', preventDefault: true, run: () => { this.colSession.growColumnHorizontal(1); return true; } },
            { key: 'Shift-ArrowUp', run: () => (this.colSession.columnKeys() ? (this.colSession.growColumnRect(-1), true) : false) },
            { key: 'Shift-ArrowDown', run: () => (this.colSession.columnKeys() ? (this.colSession.growColumnRect(1), true) : false) },
            { key: 'Shift-ArrowLeft', run: () => (this.colSession.columnKeys() ? (this.colSession.growColumnHorizontal(-1), true) : false) },
            { key: 'Shift-ArrowRight', run: () => (this.colSession.columnKeys() ? (this.colSession.growColumnHorizontal(1), true) : false) },
            // Escape 清矩形回单光标（无矩形放行默认）
            { key: 'Escape', run: () => this.colSession.escapeColumnRect() },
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
            const r = this.colSession.columnRect ?? rectOf(state.selection.ranges.map(x => ({ from: x.from, to: x.to })), state.doc);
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
              const plan = rectPointerPlan(e.button, this.colSession.columnMode, e.altKey, this.colSession.columnRect != null);
              if (plan.preserve) this.colSession.holdRectUntilPointerUp();
              if (plan.preventDefault) {
                e.preventDefault();
                if (!view.hasFocus) view.focus(); // 拦下默认行为也就拦下了原生聚焦，补回来
              }
              if (plan.clear) {
                this.colSession.columnRect = null;
                this.colSession.dropColumnComposition();
                this.colSession.touchColumnDecor();
                return false;
              }
              if (plan.drag) return this.colSession.beginColumnDrag(view, e);
              return false;
            },
            // 组字期间列会话保持不动；结束后按主光标行的上屏内容对账各行（见 syncColumnComposition）
            compositionstart: (_event, view) => {
              this.colSession.beginColumnComposition(view);
              return false;
            },
            compositionend: () => {
              this.colSession.endColumnComposition();
              return false;
            },
          }),
          // 改写模式：插入点吞掉光标后一字符（行尾不吞）。多选区交给 CM，避免列输入被吞成单光标。
          EditorView.inputHandler.of((view, from, to, text) => {
            if (isComposing(view)) return false;
            if (this.colSession.columnRect && view.state.selection.ranges.length > 1 && !text.includes('\n')) {
              // 列内键入：多行列光标 / 矩形窗口上的键入落到各行同一视觉列（短行补虚拟空格）
              if (this.colSession.typeInColumn(text)) return true;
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
          columnVirtualSpace(() => this.colSession.columnRect),
          this.fontComp.of(this.fontTheme(this.fontSize)),
          this.wrapComp.of(this.wrapOn ? EditorView.lineWrapping : []),
          EditorView.updateListener.of(u => {
            if (u.docChanged) {
              this.colSession.keyboardRect = null;
              this.locationHistory = this.locationHistory.map(p => u.changes.mapPos(p, 1));
              this.dirty = true;
              this.docVer++; // 缩略图密度条重建信号
              this.mmSpanVersion++;
              this.onDocChange?.(u);
            }
            if (u.startState.field(this.bookmarkState) !== u.state.field(this.bookmarkState) && this.path) {
              this.onBookmarksChange?.(this.path, u.state.field(this.bookmarkState).map(p => u.state.doc.lineAt(p).number));
            }
            if (this.colSession.imeColumn && this.colSession.imeEnding && u.docChanged) this.colSession.queueColumnCompositionSync();
            if (u.selectionSet && rectSelectionCleared(this.colSession.preserveRect, this.colSession.dragAnchor != null || this.colSession.imeColumn != null)) {
              // 撤销 / 重做会把列命令之前的多光标选区原样送回：它仍是列会话，接住；其余情况才是用户换了选区
              this.colSession.columnRect = this.colSession.columnRect ? rectOfCursors(u.state.selection.ranges, u.state.doc) : null;
              this.colSession.keyboardRect = null;
              this.findBar?.refreshScope();
            }
            if (u.docChanged || u.selectionSet) this.report();
          }),
        ],
      }),
      parent: this.host,
    });
    this.view.dom.addEventListener('contextmenu', e => {
      this.colSession.preserveRect = false;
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
    const scope = this.findBar?.scopeEnabled ? this.colSession.columnRect : null;
    for (let n = 1; n <= doc.lines; n++) {
      const line = doc.line(n);
      // 超长单行只取前若干处：查找计数与步进不被一条数 MB 的行拖死
      for (const m of findAllIn(line.text, needle, opts, line.length > MATCH_LINE_CHARS ? MATCH_LINE_HITS : Infinity)) {
        const from = line.from + m.from, to = line.from + m.to;
        if (!scope || posInRect(doc, from, to, scope)) all.push({ from, to });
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
    this.colSession.columnMode = !this.colSession.columnMode;
    if (!this.colSession.columnMode) {
      this.colSession.columnRect = null;
      this.colSession.dropColumnComposition();
      this.colSession.touchColumnDecor();
    }
    this.colSession.keyboardRect = null;
    this.colSession.syncColumnCursor();
    this.report();
    this.onColumnModeChange?.(this.colSession.columnMode);
    this.view?.focus();
  }

  /** 记下的矩形优先；否则从当前选区钳回（CM 越界 range 不再整块作废） */
  private activeRect(): RectSpan | null {
    return this.colSession.columnRect ?? this.rectNow();
  }

  /** 测试口（edit-column.test.ts）：直接施加视觉矩形 */
  applyColumnRectForTest(rect: RectSpan): void {
    this.colSession.applyColumnRect(rect);
  }

  /** 当前矩形的行数与列宽（宿主的「列编号」弹窗用）；没有矩形为 null。 */
  columnRectSize(): { lines: number; cols: number } | null {
    const rect = this.colSession.columnRect;
    return rect ? { lines: rectLines(rect).length, cols: Math.max(0, rect.colEnd - rect.colStart) } : null;
  }

  /** 按参数生成前 count 行的列编号文本（宿主的「列编号」弹窗预览用，与实际写入同一套格式化）。 */
  columnNumberingPreview(options: ColumnNumberingOptions, count: number): string[] {
    return columnNumberSequence(options, Math.max(0, count));
  }

  /** 测试口：当前矩形逐行取文本（与列命令同源，验证「右键后列宽未丢」） */
  visualRectTextForTest(): string[] {
    return this.colSession.visualRectText();
  }

  /**
   * 键盘扩块：Alt+Shift+↑/↓ 增减矩形行数，列模式（或列会话中）的 Shift+↑/↓ 同效。
   * 无矩形时从光标处起零宽矩形（光标列 = 视觉列）。
   */
  growColumnRect(dir: 1 | -1): void {
    this.colSession.growColumnRect(dir);
  }

  /** 横向扩块（Alt+Shift+←/→）：一步跨一个完整的字素簇，不停在宽字符的半格上 */
  growColumnHorizontal(dir: 1 | -1): void {
    this.colSession.growColumnHorizontal(dir);
  }

  /** Escape 清矩形回单光标；无矩形返回 false 放行默认行为 */
  escapeColumnRect(): boolean {
    return this.colSession.escapeColumnRect();
  }

  /**
   * 删除键在列会话上的含义：有宽矩形删掉窗口内容；零宽列光标按字素簇逐行删。
   * 没有列会话时返回 false，交给编辑器默认行为（判决在 edit-column-commands）。
   */
  columnBackspace(): boolean {
    return this.colSession.deleteColumnCluster('backward');
  }

  columnDeleteForward(): boolean {
    return this.colSession.deleteColumnCluster('forward');
  }

  /**
   * 列内键入：把文本落到每个列光标 / 矩形窗口所在的视觉列（改写实现在 edit-column-session）。
   */
  typeInColumn(text: string): boolean {
    return this.colSession.typeInColumn(text);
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
    return this.colSession.columnMode;
  }

  /** 已记下矩形（右键清掉 CM 选区后列命令仍要在） */
  hasColumnRect(): boolean {
    return this.colSession.columnRect != null;
  }

  /** 当前列会话的矩形（视觉列口径，没有即 null）的只读副本：colEnd === colStart 即零宽列光标。 */
  getColumnRect(): RectSpan | null {
    return this.colSession.columnRect ? { ...this.colSession.columnRect } : null;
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
      columnMode: this.colSession.columnMode,
      ranges: rs.length,
      selChars: chars,
      dirty: this.dirty,
      overwrite: this.overwrite,
      line: ln.number,
      col: pos - ln.from + 1,
      newline: this.newline,
      wrap: this.wrapOn,
      rect: this.colSession.columnRect ? { lines: rectLines(this.colSession.columnRect).length, cols: this.colSession.columnRect.colEnd - this.colSession.columnRect.colStart } : null,
    });
  }

  // ---- 列命令（视觉列口径 + 虚拟空格；公有化供右键「列操作 ▸」，改写实现在 edit-column-commands）----

  cmdFill(): Promise<void> {
    return this.colCmds.cmdFill();
  }

  cmdNumbering(opts?: ColumnNumberingOptions): Promise<void> {
    return this.colCmds.cmdNumbering(opts);
  }

  cmdCase(mode: 'upper' | 'lower'): void {
    this.colCmds.cmdCase(mode);
  }

  /** 删除矩形窗口内容（右键「删除列」与宽矩形上的删除键共用） */
  cmdDelete(): void {
    this.colCmds.cmdDelete();
  }

  /** 列剪切：有宽矩形按视觉口径取矩形文本（短行补齐）；零宽列光标按普通光标复制、不删内容。 */
  async cmdCut(): Promise<void> {
    if (this.isReadOnly || !this.view) return;
    const doc = this.view.state.doc;
    const r0 = this.colSession.columnRect;
    const rect = r0 && r0.colEnd > r0.colStart ? r0 : null; // 零宽列光标：复制按普通光标，删除无操作
    let text: string;
    if (rect) {
      text = this.colSession.visualRectText().join('\n');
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

  /** 列粘贴（语义矩阵判决见 rect.ts planColumnPaste） */
  cmdPaste(opts: { force?: boolean } = {}): Promise<void> {
    return this.colCmds.cmdPaste(opts);
  }

  /** 求和选区（列求和）：忽略非数字，结果闪示 + 复制；insert 时把结果写到主光标处 */
  cmdSum(insert = false): Promise<void> {
    return this.colCmds.cmdSum(insert);
  }

  cmdInsertBlankColumn(): void {
    this.colCmds.cmdInsertBlankColumn();
  }

  cmdSortColumn(descending = false): void {
    this.colCmds.cmdSortColumn(descending);
  }

  cmdDedupeColumn(): void {
    this.colCmds.cmdDedupeColumn();
  }

  cmdPadColumn(): void {
    this.colCmds.cmdPadColumn();
  }

  cmdChangeColumnNumbers(delta: 1 | -1): void {
    this.colCmds.cmdChangeColumnNumbers(delta);
  }

  cmdAlign(mode: 'left' | 'center' | 'right'): void {
    this.colCmds.cmdAlign(mode);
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
    if (this.colCmds.pasteColumnIfApplicable()) return;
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
