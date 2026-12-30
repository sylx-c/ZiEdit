import type { Node as MarkdownDocument } from 'prosemirror-model';
import { history, redo, undo } from 'prosemirror-history';
import { baseKeymap } from 'prosemirror-commands';
import { keymap } from 'prosemirror-keymap';
import { EditorState, Plugin, type Transaction } from 'prosemirror-state';
import { EditorView, type DirectEditorProps, type NodeViewConstructor } from 'prosemirror-view';
import { toLf } from '../../common/text';
import { beginReconfigure, endReconfigure } from './reconfigure-guard';
import { buildSourceSpans, serializeWithSourceSpans, trailingNewlineRun, type SourceSpan, type SourceSpanIndex } from './source-spans';
import { collectDocumentReferences, serializeBlock } from './markdown-writer';
import { getDocEmojiTable } from './markdown-parser';
import type { EmojiTable } from './markdown-rules';
import { reviewMarkdownWrite, semanticOutlineChunked, type MarkdownWriteReview, type ReviewUnchangedSpan } from './write-review';
import { reviewMarkdownInWorker } from './write-review-worker-client';

export type MarkdownRenderMode = 'md' | 'wysiwyg';

/** 阅读面的视口窗口控制器（pm/window）向内核自报的窄接口：形态切换时内核叫它接管或让位（D02）。 */
export interface WindowRenderHost {
  setRenderMode(mode: MarkdownRenderMode): void;
}

/**
 * 序列化 / 保存 / 切换模式边界上的瞬态视图态控制器（如行内语法就地展开）。
 * 展开把一小段行内内容临时换成源码文本：文档对象变了，但用户没有编辑——判脏要按展开前的文档算，
 * 写盘与切换模式前先收起，磁盘上永远不会出现瞬态的展开符号。
 */
export interface TransientDocController {
  /** 收起活跃展开态的事务（没有活跃态时为 null），由内核派发。 */
  collapseTransaction(state: EditorState): Transaction | null;
  /** 判脏基准：存在未编辑的展开态时返回展开前的文档；否则 null（按当前文档判）。 */
  cleanBaseDoc(state: EditorState): MarkdownDocument | null;
}

export interface MarkdownKernelOptions {
  mode: MarkdownRenderMode;
  source: string;
  doc: MarkdownDocument;
  write(doc: MarkdownDocument): string;
  inheritedDirty?: boolean;
  readOnly?: boolean;
  /** 常驻插件（md 与 wysiwyg 共享同一实例，保留 NodeView 构造器与状态）。 */
  plugins?: readonly Plugin[];
  /** 仅可编辑态挂载的插件（切入 wysiwyg 且非只读时通过 state.reconfigure 原地装入，只读态卸载）。 */
  editPlugins?: readonly Plugin[];
  viewProps?: Omit<DirectEditorProps, 'state' | 'editable' | 'dispatch_transaction'>;
  /**
   * 视口窗口：文档达到窗口化门槛时带上。nodeViews 是两态视图外壳，作为视图的直接 props 传入；
   * mountedAtStart 与窗口状态插件的初始状态同源——为真时挂载即按临时区间呈现，否则挂载是整篇呈现、切换形态时再接管。
   */
  window?: { nodeViews: Record<string, NodeViewConstructor>; mountedAtStart: boolean };
  onDocumentChange?(kernel: MarkdownKernel): void;
  onUpdate?(kernel: MarkdownKernel): void;
  onEditableChange?(editable: boolean): void;
}

export interface MarkdownSaveSnapshot {
  readonly revision: number;
  readonly doc: MarkdownDocument;
  readonly text: string;
  readonly unchangedSpans?: readonly SourceSpan[];
}

export interface VerifiedMarkdownExport {
  readonly snapshot: MarkdownSaveSnapshot;
  readonly review: MarkdownWriteReview;
}

/** Owns the rich document and history independently of its mounted DOM. */
export class MarkdownKernel {
  readonly initialText: string;
  readonly initialDoc: MarkdownDocument;
  private content: EditorState;
  private mountedView?: EditorView;
  private renderMode: MarkdownRenderMode;
  private locked: boolean;
  private disposed = false;
  private documentRevision = 0;
  private viewGeneration = 0;
  private acceptedSave?: MarkdownSaveSnapshot;
  private writerCache?: MarkdownSaveSnapshot;
  private readonly issuedSnapshots = new WeakSet<MarkdownSaveSnapshot>();
  private windowHost?: WindowRenderHost;
  /** 原文件末尾连续换行串（toLf 后）；全新草稿（空源文本）视为单个 \n。保留多个尾换行，不压一。 */
  private trailingGap: string;
  /** 延迟构建的顶层块源码跨度索引（仅编辑后需要局部保真序列化时解析一次，不拖慢打开首屏）。 */
  private spanIndex?: SourceSpanIndex;
  /** 打开文档解析时所使用的表情表快照：保证全生命周期内复核口径确定性一致，不受异步加载竞态影响。 */
  private readonly emojiTable: EmojiTable | null | undefined;
  private transient?: TransientDocController;
  private readonly guardPlugin: Plugin;
  private readonly historyPlugin: Plugin;
  private readonly basePlugins: readonly Plugin[];
  private readonly editPlugins: readonly Plugin[];
  private readonly editKeymaps: readonly Plugin[];

  constructor(private readonly options: MarkdownKernelOptions) {
    this.initialText = options.source;
    this.initialDoc = options.doc;
    this.renderMode = options.mode;
    this.locked = options.readOnly === true;
    this.trailingGap = options.source === '' ? '\n' : trailingNewlineRun(options.source);
    this.emojiTable = getDocEmojiTable(options.doc);
    this.guardPlugin = new Plugin({ filterTransaction: tr => !tr.docChanged || this.editable });
    this.historyPlugin = history();
    this.basePlugins = [...(options.plugins ?? [])];
    this.editPlugins = [...(options.editPlugins ?? [])];
    this.editKeymaps = [
      keymap({ 'Mod-z': undo, 'Shift-Mod-z': redo, 'Mod-y': redo }),
      keymap(baseKeymap),
    ];
    this.content = EditorState.create({
      doc: options.doc,
      plugins: this.activePlugins(),
    });
    if (!options.inheritedDirty) this.acceptedSave = { revision: 0, doc: this.initialDoc, text: this.initialText };
  }

  private activePlugins(): Plugin[] {
    if (this.editPlugins.length === 0) {
      return [this.guardPlugin, this.historyPlugin, ...this.basePlugins, ...this.editKeymaps];
    }
    if (!this.editable) {
      return [this.guardPlugin, this.historyPlugin, ...this.basePlugins];
    }
    return [this.guardPlugin, this.historyPlugin, ...this.editPlugins, ...this.basePlugins, ...this.editKeymaps];
  }

  get state(): EditorState { return this.content; }
  get view(): EditorView | undefined { return this.mountedView; }
  get mode(): MarkdownRenderMode { return this.renderMode; }
  /** 文档修订号：每次改文档的事务加一。保存快照记着它——与快照同号即文档一次都没变过，判脏不必整篇比对。 */
  get revision(): number { return this.documentRevision; }
  get generation(): number { return this.viewGeneration; }
  get savedRevision(): number | undefined { return this.acceptedSave?.revision; }
  get savedDoc(): MarkdownDocument | undefined { return this.acceptedSave?.doc; }
  get editable(): boolean { return !this.disposed && this.renderMode === 'wysiwyg' && !this.locked; }
  /** O(1) 快路径：保存之后文档没变过（修订号相同）必不脏；变过才按内容比对，基准是瞬态展开前的文档。 */
  get dirty(): boolean {
    const save = this.acceptedSave;
    if (!save) return true;
    if (save.revision === this.documentRevision) return false;
    return !save.doc.eq(this.transient?.cleanBaseDoc(this.content) ?? this.content.doc);
  }
  /** 原文件末尾换行特征（见 trailingGap）。保存层据此决定写盘字节，无需另行探测。 */
  get hasTrailingNewline(): boolean { return this.trailingGap.length > 0; }
  /** 两态视图外壳（文档达到窗口化门槛时才有）。 */
  get windowNodeViews(): Record<string, NodeViewConstructor> | undefined { return this.options.window?.nodeViews; }
  /** 挂载时视口窗口是否就接管（与窗口状态插件的初始状态同源）。 */
  get windowMountedAtStart(): boolean { return this.options.window?.mountedAtStart === true; }
  /** 阅读面挂好滚动容器后把窗口控制器交给内核；传 undefined 解除。 */
  attachWindowHost(host: WindowRenderHost | undefined): void { this.windowHost = host; }

  /** 挂上瞬态视图态控制器（行内语法展开等）；传 undefined 解除。 */
  attachTransientController(controller: TransientDocController | undefined): void { this.transient = controller; }

  /** 序列化、保存、切换模式或锁定之前：把活跃的瞬态展开态收起（经内核事务落地，走正常的更新链路）。 */
  private collapseTransient(): void {
    const transaction = this.transient?.collapseTransaction(this.content);
    if (transaction) this.dispatch(transaction);
  }

  setMode(mode: MarkdownRenderMode): void {
    if (this.renderMode === mode) return;
    // 展开态是可编辑形态下的瞬态视图：切走之前在还能改文档时收起
    this.collapseTransient();
    const wasEditable = this.editable;
    this.renderMode = mode;
    // 先让视口窗口接管或让位（换视图外壳会整篇重建一次），再切可编辑状态
    this.windowHost?.setRenderMode(mode);
    this.refreshEditable(wasEditable);
  }

  setReadOnly(readOnly: boolean): void {
    if (this.locked === readOnly) return;
    // 即将锁定：收起事务也受可编辑守卫约束，得在锁定前派发
    if (readOnly) this.collapseTransient();
    const wasEditable = this.editable;
    this.locked = readOnly;
    this.refreshEditable(wasEditable);
  }

  mount(host: HTMLElement): EditorView {
    if (this.disposed) throw new Error('Markdown document has been disposed');
    if (this.mountedView) throw new Error('Markdown document already has a mounted editor');
    this.viewGeneration++;
    const view = new EditorView(host, {
      ...this.options.viewProps,
      state: this.content,
      editable: () => this.editable,
      dispatchTransaction: transaction => this.dispatch(transaction),
      // 外壳放在 viewProps 之后：直接 props 里的 nodeViews 优先于各插件提供的同名构造器
      ...(this.windowMountedAtStart && this.options.window ? { nodeViews: this.options.window.nodeViews } : {}),
    });
    // 窗口化文档在 view.dom 顶部常驻数千个隐藏占位节点：EditorView.focus() 会先调原生
    // view.dom.focus() 再调 domSel.sync()；焦点从内嵌子编辑器（如代码块 CM）或外部控件切回时，
    // 浏览器在无内部选区的情况下会触发 Blink FrameSelection::SetSelection 从子索引 0 线性回扫
    // 数千占位节点（实测 8.5s 卡顿）。聚焦前先把 DOM 选区预折叠到当前 PM 选区的真实节点即可规避。
    if (this.options.window) {
      const rawFocus = view.focus.bind(view);
      view.focus = () => {
        if (view.editable && !view.hasFocus()) {
          const { head, $head } = view.state.selection;
          if ($head.parent.inlineContent && $head.parent.type.name !== 'code_block') {
            try {
              const at = view.domAtPos(head);
              const sel = view.dom.ownerDocument.getSelection();
              if (sel && at.node && at.node !== view.dom && view.dom.contains(at.node)) {
                sel.collapse(at.node, at.offset);
              }
            } catch { /* 尚未落入 DOM 时退回默认 focus */ }
          }
        }
        rawFocus();
      };
    }
    this.mountedView = view;
    return view;
  }

  private refreshEditable(wasEditable: boolean): void {
    if (this.editable === wasEditable) return;
    const view = this.mountedView;
    // 先广播 editable 变化（通知常驻 PluginView 与 NodeView 同步可编辑态），
    // 再用重配守卫包裹 state.reconfigure 原地热插拔可编辑插件，保留同一 history 撤销栈与全部 DOM/NodeView
    view?.setProps({ editable: () => this.editable });
    if (this.editPlugins.length > 0) {
      const plugins = this.activePlugins();
      if (view) {
        beginReconfigure(view);
        try {
          this.content = this.content.reconfigure({ plugins });
          view.updateState(this.content);
        } finally {
          endReconfigure(view);
        }
      } else {
        this.content = this.content.reconfigure({ plugins });
      }
    }
    this.options.onEditableChange?.(this.editable);
  }

  dispatch(transaction: Transaction): void {
    if (this.disposed) return;
    const applied = this.content.applyTransaction(transaction);
    if (!applied.transactions.length) return;
    const changes = applied.transactions.filter(tr => tr.docChanged).length;
    this.content = applied.state;
    if (changes) {
      this.documentRevision += changes;
      this.writerCache = undefined;
    }
    this.mountedView?.updateState(this.content);
    if (applied.transactions.some(transaction => transaction.scrolledIntoView)) this.scrollSelectionIntoView();
    if (changes) this.options.onDocumentChange?.(this);
    this.options.onUpdate?.(this);
  }

  /** 事务里的滚动请求在编辑器没有焦点时不会被执行：PM 只在编辑器持有 DOM 选区时才滚到选区，焦点在查找条等外部控件上时直接跳过
   *  （表现为查找命中后页面不动）。这里补一次：把选区头部滚进编辑器所在的滚动容器。编辑器有焦点时 PM 自己已经滚过，不重复。 */
  private scrollSelectionIntoView(): void {
    const view = this.mountedView;
    if (!view || view.hasFocus()) return;
    let scroller: HTMLElement | null = view.dom.parentElement;
    while (scroller && !(/auto|scroll|overlay/i.test(getComputedStyle(scroller).overflowY) || scroller.scrollHeight > scroller.clientHeight))
      scroller = scroller.parentElement;
    if (!scroller) return;
    let rect: { top: number; bottom: number };
    try { rect = view.coordsAtPos(view.state.selection.head); }
    catch { return; } // 选区无法对应到排版位置（例如尚未完成首帧排版）：不做猜测性的滚动
    const frame = scroller.getBoundingClientRect();
    const margin = 24;
    if (rect.top < frame.top + margin) scroller.scrollTop -= frame.top + margin - rect.top;
    else if (rect.bottom > frame.bottom - margin) scroller.scrollTop += rect.bottom - (frame.bottom - margin);
  }

  undo(): boolean { return this.editable && undo(this.content, tr => this.dispatch(tr)); }
  redo(): boolean { return this.editable && redo(this.content, tr => this.dispatch(tr)); }

  private ensureSourceSpans(): SourceSpanIndex {
    if (!this.spanIndex) {
      this.spanIndex = buildSourceSpans(this.initialText, this.initialDoc, 0);
    }
    return this.spanIndex;
  }

  /** Current text is serialized only at an explicit boundary. */
  getMarkdown(): string {
    return this.serializeCurrent().text;
  }

  private serializeCurrent(): { text: string; unchangedSpans?: readonly SourceSpan[] } {
    this.collapseTransient();
    const { doc } = this.content;
    const save = this.acceptedSave;
    // 与保存快照同号（文档没变过）直接用快照文本；变过的按内容比对，再退到局部保真或写入器
    if (save && (save.revision === this.documentRevision || save.doc.eq(doc))) {
      return { text: save.text, unchangedSpans: save.unchangedSpans };
    }
    if (this.initialDoc.eq(doc)) return { text: this.initialText };
    if (this.writerCache?.revision === this.revision) {
      return { text: this.writerCache.text, unchangedSpans: this.writerCache.unchangedSpans };
    }
    const isEmpty = doc.childCount === 1 && doc.firstChild?.type.name === 'paragraph' && doc.firstChild.childCount === 0;
    if (isEmpty) {
      this.writerCache = { revision: this.revision, doc, text: '' };
      return { text: '' };
    }
    const spans = this.ensureSourceSpans();
    const refs = collectDocumentReferences(doc);
    const partial = serializeWithSourceSpans(spans, doc, (node, prev, sep, first) => serializeBlock(node, prev, sep, first, refs));
    if (partial && partial.unchangedSpans.length > 0) {
      this.writerCache = { revision: this.revision, doc, text: partial.text, unchangedSpans: partial.unchangedSpans };
      return { text: partial.text, unchangedSpans: partial.unchangedSpans };
    }
    const text = this.keepTrailingNewline(this.options.write(doc));
    this.writerCache = { revision: this.revision, doc, text };
    return { text };
  }

  /**
   * 末尾换行保持：按原文件末尾连续换行串原样保留（多个尾换行不压一）；
   * 原文件无尾换行时不添加；空文本（整篇删空）不强加。
   */
  private keepTrailingNewline(text: string): string {
    if (this.trailingGap && text && !text.endsWith('\n')) return text + this.trailingGap;
    return text;
  }

  captureSave(): MarkdownSaveSnapshot {
    const serialized = this.serializeCurrent();
    const snapshot: MarkdownSaveSnapshot = Object.freeze({
      revision: this.revision,
      doc: this.content.doc,
      text: serialized.text,
      ...(serialized.unchangedSpans ? { unchangedSpans: serialized.unchangedSpans } : {}),
    });
    this.issuedSnapshots.add(snapshot);
    return snapshot;
  }

  /** 对即将写盘或切换源码的快照做独立语义与未改源段复核。 */
  reviewSave(snapshot: MarkdownSaveSnapshot): MarkdownWriteReview {
    return reviewMarkdownWrite({
      revision: snapshot.revision,
      expectedRevision: this.revision,
      candidateDoc: snapshot.doc,
      candidateText: toLf(snapshot.text),
      unchangedSpans: snapshot.unchangedSpans,
      ...(this.emojiTable !== undefined ? { emojiTable: this.emojiTable } : {}),
    });
  }

  /**
   * 统一带复核导出入口（直存、切回源码、草稿保存与自动恢复快照共用同一复核管线）。
   * 未发生实质改写（与原文或已接受保存快照完全一致）时 O(1) 放行，零额外重解析开销与误杀。
   */
  serializeVerified(): VerifiedMarkdownExport {
    const snapshot = this.captureSave();
    const save = this.acceptedSave;
    const isUneditedClean = snapshot.text === this.initialText && this.initialDoc.eq(snapshot.doc);
    const isSavedClean = save !== undefined && (save.revision === snapshot.revision || save.doc.eq(snapshot.doc))
      && snapshot.text === save.text;
    if (isUneditedClean || isSavedClean) {
      return { snapshot, review: { status: 'ok', revision: snapshot.revision, diffs: [] } };
    }
    return { snapshot, review: this.reviewSave(snapshot) };
  }

  /**
   * 大文档后台恢复快照专用的异步带复核导出：与 serializeVerified 执行完全一致的语义轮廓与未改源段校验，
   * 但将大文档的语义轮廓分片与重解析卸载到一次性后台 Worker，避免持续键入期间主线程长任务阻塞。
   */
  async serializeVerifiedAsync(): Promise<VerifiedMarkdownExport> {
    const snapshot = this.captureSave();
    const save = this.acceptedSave;
    const isUneditedClean = snapshot.text === this.initialText && this.initialDoc.eq(snapshot.doc);
    const isSavedClean = save !== undefined && (save.revision === snapshot.revision || save.doc.eq(snapshot.doc))
      && snapshot.text === save.text;
    if (isUneditedClean || isSavedClean) {
      return { snapshot, review: { status: 'ok', revision: snapshot.revision, diffs: [] } };
    }
    if (snapshot.text.length < 32_768 || typeof Worker === 'undefined') {
      return { snapshot, review: this.reviewSave(snapshot) };
    }
    const stale = (): boolean => this.disposed || this.revision !== snapshot.revision;
    const expectedLines = await semanticOutlineChunked(snapshot.doc, stale);
    if (!expectedLines || stale()) {
      return { snapshot, review: { status: 'stale', revision: snapshot.revision, reason: 'REVISION_CHANGED', diffs: [] } };
    }
    const compactSpans: ReviewUnchangedSpan[] | undefined = snapshot.unchangedSpans?.map(span => ({
      kind: span.kind,
      raw: span.raw,
      sourceRange: span.sourceRange,
      nodeRange: span.nodeRange,
    }));
    const workerReview = await reviewMarkdownInWorker({
      revision: snapshot.revision,
      candidateText: toLf(snapshot.text),
      expectedLines,
      unchangedSpans: compactSpans,
      ...(this.emojiTable !== undefined ? { emojiTable: this.emojiTable } : {}),
    });
    if (stale()) {
      return { snapshot, review: { status: 'stale', revision: snapshot.revision, reason: 'REVISION_CHANGED', diffs: [] } };
    }
    return { snapshot, review: workerReview ?? this.reviewSave(snapshot) };
  }

  /** Called after a confirmed write. A newer in-memory edit stays dirty. */
  markSaved(snapshot: MarkdownSaveSnapshot): boolean {
    if (this.disposed || !this.issuedSnapshots.delete(snapshot) || (this.savedRevision ?? -1) >= snapshot.revision) return false;
    this.acceptedSave = snapshot;
    this.options.onUpdate?.(this);
    return this.revision === snapshot.revision && !this.dirty;
  }

  unmount(): void {
    const view = this.mountedView;
    if (!view) return;
    this.mountedView = undefined;
    this.viewGeneration++;
    this.windowHost = undefined; // 视图销毁时窗口状态插件会叫控制器自行释放
    view.destroy();
  }

  destroy(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.unmount();
    this.writerCache = undefined;
    this.transient = undefined;
  }
}
