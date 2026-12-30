// pm/nodeviews/code-cm.ts —— 代码块 NodeView 的 CodeMirror 子实例。
// 只有当用户进入可编辑代码块、或光标移入其中时才随动态 import 进入内存：只读阅读面始终只挂
// 静态 <pre>（见 code.ts），不加载 CodeMirror——两套编辑内核按需互斥加载（ac-perf3 契约）。
// 本模块只负责 CM 的创建与事件翻译；持久内容权威始终是外层 PM 的 code_block 节点。
// 这里没有 CM 历史、查找、保存：撤销/保存/查找由外层 PM 统一承担。
import { hasOwnKey } from '../../../common/has-own-key';
import { defaultKeymap, indentWithTab, insertNewlineAndIndent, toggleComment } from '@codemirror/commands';
import { syntaxHighlighting } from '@codemirror/language';
import { classHighlighter } from '@lezer/highlight';
import { type ChangeSet, Compartment, EditorState as CodeMirrorState, StateEffect, StateField, type Extension } from '@codemirror/state';
import { Decoration, drawSelection, EditorView, keymap, ViewPlugin, type DecorationSet, type ViewUpdate } from '@codemirror/view';
import { compositionGuard, isComposing } from '../../../common/composition';
import { workerCodeTokens, WORKER_HIGHLIGHT_MAX_CHARS } from '../../code-worker-client';
import type { CodeToken } from '../../code-tokens';

/** 一次用户变更的逐条记录（坐标为 CM 文档内 UTF-16 偏移）。 */
export interface CodeEditorChange { fromA: number; toA: number; fromB: number; toB: number; inserted: string }

/** 用户在 CM 内的编辑或选区变化（已剔除程序化回写与失焦更新）。 */
export interface CodeEditorUpdate {
  docChanged: boolean;
  changes: CodeEditorChange[];
  selection: { from: number; to: number };
}

export interface CodeEditorHooks {
  /** 用户编辑/选区变化 → 外层映射为恰好一个 PM 事务。 */
  onUserUpdate(update: CodeEditorUpdate): void;
  /** 光标在块首/块尾再按方向键：请求把选区移到外层（返回是否已处理）。 */
  onEscape(direction: -1 | 1): boolean;
  /** Mod+Enter：请求跳出代码块到后方段落（返回是否已处理）。 */
  onExit(): boolean;
  /** 空代码块、空选区、非组字期按 Backspace：请求删除空代码块并落回普通段落（返回是否已处理）。 */
  onEmptyBackspace(): boolean;
  /** 外层整块选中（NodeSelection 选中本块）时按 Backspace / Delete：请求宿主删整块（返回是否已处理；未处理则按 CM 默认删除）。 */
  onSelectedDelete(): boolean;
}

/** 外层 NodeView 需要的全部能力；方法均为程序化派发，不回传给外层。 */
export interface CodeEditorHandle {
  /** CM 文档当前文本（外层据此做最小差异同步；代码块很短，成本可忽略）。 */
  docText(): string;
  focus(point?: { x: number; y: number }): void;
  setSelection(anchor: number, head: number): void;
  applyChanges(changes: ReadonlyArray<{ from: number; to: number; insert: string }>): void;
  setEditable(editable: boolean): void;
  /** 语言扩展（由 codeLanguageExtensions 产出；类型在此收窄，外层无需依赖 CM 类型）。 */
  setLanguage(extensions: readonly unknown[]): void;
  /** 无修饰方向键且光标正位于块边界：该事件应交给外层 PM。 */
  isBoundaryKey(event: KeyboardEvent): boolean;
  destroy(): void;
}

type DispatchSpec = Parameters<EditorView['dispatch']>[1];

const editableExtensions = (editable: boolean): Extension[] => [
  CodeMirrorState.readOnly.of(!editable),
  EditorView.editable.of(editable),
];

/** 与源码编辑器同一批懒加载语言包；键与 code.ts 的 CODE_LANGUAGES 一一对应。 */
const loadCpp = (): Promise<Extension[]> => import('@codemirror/lang-cpp').then(module => [module.cpp()]);
export const CODE_LANGUAGE_LOADERS: Record<string, () => Promise<Extension[]>> = {
  JSON: () => import('@codemirror/lang-json').then(module => [module.json()]),
  JavaScript: () => import('@codemirror/lang-javascript').then(module => [module.javascript()]),
  JSX: () => import('@codemirror/lang-javascript').then(module => [module.javascript({ jsx: true })]),
  TypeScript: () => import('@codemirror/lang-javascript').then(module => [module.javascript({ typescript: true })]),
  TSX: () => import('@codemirror/lang-javascript').then(module => [module.javascript({ typescript: true, jsx: true })]),
  Markdown: () => Promise.all([import('../../editor-language'), import('../../code-highlight')])
    .then(([language, highlight]) => [language.editorMarkdown(), highlight.codeHighlight([])]),
  YAML: () => import('@codemirror/lang-yaml').then(module => [module.yaml()]),
  XML: () => import('@codemirror/lang-xml').then(module => [module.xml()]),
  HTML: () => import('@codemirror/lang-html').then(module => [module.html()]),
  CSS: () => import('@codemirror/lang-css').then(module => [module.css()]),
  C: loadCpp,
  'C++': loadCpp,
  Python: () => import('@codemirror/lang-python').then(module => [module.python()]),
  Rust: () => import('@codemirror/lang-rust').then(module => [module.rust()]),
  Java: () => import('@codemirror/lang-java').then(module => [module.java()]),
  SQL: () => import('@codemirror/lang-sql').then(module => [module.sql()]),
};

/** 按语言名取 CM 扩展；同一语言的包只加载一次（缓存）；未知/纯文本语言返回空。 */
export function codeLanguageExtensions(language: string): Promise<Extension[]> {
  // 自有属性才算已登记的加载器：语言名撞上 Object 原型属性（constructor…）时不能把继承来的函数当加载器调用
  const loader = hasOwnKey(CODE_LANGUAGE_LOADERS, language) ? CODE_LANGUAGE_LOADERS[language] : undefined;
  if (!loader) return Promise.resolve([]);
  const cached = languageCache.get(language);
  if (cached) return Promise.resolve(cached);
  const pending = languagePending.get(language);
  if (pending) return pending;
  const request = loader().then(extensions => {
    languageCache.set(language, extensions);
    return extensions;
  }).finally(() => languagePending.delete(language));
  languagePending.set(language, request);
  return request;
}
const languageCache = new Map<string, Extension[]>();
const languagePending = new Map<string, Promise<Extension[]>>();

/**
 * 无 CM 语言包的语言（bash / go / kotlin…）：着色交给共享离线 Worker（随包 highlight.js）。
 * 装饰是 CM 文档上的瞬态呈现：按内容键请求，迟到结果不落到已变化的文档上；编辑期间沿用映射后的旧着色，
 * 新结果到达后整体替换。每次调用产生独立的 field/effect 身份——换语言即重配置，旧着色随之清空。
 */
export function workerLanguageExtensions(language: string): Extension {
  const setTokens = StateEffect.define<readonly CodeToken[]>();
  const decorations = StateField.define<DecorationSet>({
    create: () => Decoration.none,
    update(value, transaction) {
      for (const effect of transaction.effects) {
        if (!effect.is(setTokens)) continue;
        const ranges = [];
        for (const token of effect.value) ranges.push(Decoration.mark({ class: token.classes }).range(token.from, token.to));
        return Decoration.set(ranges, true);
      }
      return transaction.docChanged ? value.map(transaction.changes) : value;
    },
  });
  return [
    decorations,
    EditorView.decorations.from(decorations),
    ViewPlugin.fromClass(class {
      private pending?: AbortController;
      constructor(view: EditorView) { this.request(view); }
      update(update: ViewUpdate) { if (update.docChanged) this.request(update.view); }
      destroy() { this.pending?.abort(); }
      private request(view: EditorView): void {
        this.pending?.abort();
        const doc = view.state.doc; // 身份比较：文档未变才落装饰
        if (doc.length > WORKER_HIGHLIGHT_MAX_CHARS) return;
        const request = new AbortController();
        this.pending = request;
        void workerCodeTokens(language, doc.toString(), { priority: 'editor', signal: request.signal }).then(tokens => {
          if (request.signal.aborted || view.state.doc !== doc) return;
          this.pending = undefined;
          view.dispatch({ effects: setTokens.of(tokens) });
        });
      }
    }),
  ];
}

/** 在宿主内创建 CM 子实例。程序化派发（选区/内容/可编辑/语言）不会触发 onUserUpdate。 */
export function mountCodeEditor(host: HTMLElement, code: string, hooks: CodeEditorHooks): CodeEditorHandle {
  const editableCompartment = new Compartment();
  const languageCompartment = new Compartment();
  let internal = false;
  /**
   * 输入法隔离：组字期间（含 compositionend 后、CM 最后一次 compose flush 与守卫 finish 之间的保护窗口）
   * 文本变更不上行，按 CM ChangeSet 复合累积；守卫结算后一次性把整组（相对组字起点文档）交给宿主。
   * 组字期间方向键归输入法候选窗：既不请求跳出代码块，也不对外层报告块边界。
   */
  let composed: ChangeSet | undefined;
  const programmatic = (spec: DispatchSpec): void => {
    internal = true;
    try {
      cm.dispatch(spec);
    } finally {
      internal = false;
    }
  };
  /** 光标（无选区）是否位于块边界：行首/行尾按整行判断，左右按字符判断。组字期间恒为否。 */
  const atBoundary = (unit: 'line' | 'char', direction: -1 | 1): boolean => {
    if (isComposing(cm)) return false;
    const main = cm.state.selection.main;
    if (!main.empty) return false;
    const line = unit === 'line' ? cm.state.doc.lineAt(main.head) : null;
    // 上下方向键：光标先贴到行首 / 行尾（CM 默认行为）；已在首行行首 / 末行行尾时才交给外层跳出
    if (line && main.head !== (direction < 0 ? line.from : line.to)) return false;
    return direction < 0 ? (line?.from ?? main.from) <= 0 : (line?.to ?? main.to) >= cm.state.doc.length;
  };
  const escapeAtBoundary = (unit: 'line' | 'char', direction: -1 | 1): boolean => atBoundary(unit, direction) && hooks.onEscape(direction);
  /** 空代码块、空选区、非组字期按 Backspace：交给宿主删掉整个空块；其余情况放行给默认的删除。 */
  const emptyBackspace = (): boolean => !isComposing(cm) && cm.state.doc.length === 0 && cm.state.selection.main.empty && hooks.onEmptyBackspace();
  /** 整块选中时的 Backspace / Delete：先于 CM 默认删除交给宿主删整块——CM 若先吃掉按键，只会删光内容并吞掉事件，外层再也删不了块。 */
  const selectedDelete = (): boolean => !isComposing(cm) && hooks.onSelectedDelete();
  /** 组字结束（守卫结算）：整组变更合并为一次上行。 */
  const flushComposition = (): void => {
    const pending = composed;
    composed = undefined;
    if (!pending || pending.empty) return;
    const changes: CodeEditorChange[] = [];
    pending.iterChanges((fromA, toA, fromB, toB, inserted) => {
      changes.push({ fromA, toA, fromB, toB, inserted: inserted.toString() });
    });
    const main = cm.state.selection.main;
    hooks.onUserUpdate({ docChanged: true, changes, selection: { from: main.from, to: main.to } });
  };

  const cm = new EditorView({
    parent: host,
    doc: code,
    extensions: [
      // 先以只读建实例：外层挂好后立即按真实可编辑状态重配
      editableCompartment.of(editableExtensions(false)),
      languageCompartment.of([]),
      // 输入法守卫：组字期 keydown 不冒泡到应用键位；compositionend 后延时结算（在 CM 的 compose flush 之后）
      compositionGuard(undefined, flushComposition),
      keymap.of([
        // 代码块内 Enter 永远是代码内换行：排在最前，任何语言包都不能把它改成别的（空行照留、不自动跳出）
        { key: 'Enter', run: insertNewlineAndIndent },
        { key: 'ArrowUp', run: () => escapeAtBoundary('line', -1) },
        { key: 'ArrowLeft', run: () => escapeAtBoundary('char', -1) },
        { key: 'ArrowDown', run: () => escapeAtBoundary('line', 1) },
        { key: 'ArrowRight', run: () => escapeAtBoundary('char', 1) },
        { key: 'Mod-Enter', run: () => hooks.onExit() },
        // 内嵌代码块内 Mod+/ 切换当前代码行注释，绝不冒泡到外层触发 Markdown 视图形态切换
        {
          key: 'Mod-/',
          run: view => {
            if (!view.state.readOnly) toggleComment(view);
            return true;
          },
        },
        { key: 'Backspace', run: selectedDelete },
        { key: 'Delete', run: selectedDelete },
        { key: 'Backspace', run: emptyBackspace },
        ...defaultKeymap,
        indentWithTab,
      ]),
      drawSelection(),
      // 着色走 classHighlighter（.tok-* → --syn-* 令牌）：与正文编辑器、预览 .hljs-* 三态同源，不用 CM 默认的固定配色
      syntaxHighlighting(classHighlighter),
      EditorView.theme({
        '&': { maxWidth: '100%', color: 'var(--md-code-fg)' },
        '.cm-scroller': { overflowX: 'auto' },
        '&.cm-focused .cm-selectionBackground, .cm-selectionBackground, .cm-content ::selection': { backgroundColor: 'var(--selection)' },
      }),
      EditorView.updateListener.of(update => {
        // 回环（外层→CM）与失焦更新不上行；只读下任何文档变更都是越权，直接丢弃
        if (internal || !cm.hasFocus) return;
        if (update.docChanged && cm.state.readOnly) return;
        if (!update.docChanged && !update.selectionSet) return;
        // 组字期间（含保护窗口）：变更按 CM ChangeSet 复合累积，不上行文本也不上行选区（候选窗会移动 CM 内选区）
        if (isComposing(cm)) {
          if (update.docChanged) composed = composed ? composed.compose(update.changes) : update.changes;
          return;
        }
        const changes: CodeEditorChange[] = [];
        update.changes.iterChanges((fromA, toA, fromB, toB, inserted) => {
          changes.push({ fromA, toA, fromB, toB, inserted: inserted.toString() });
        });
        const main = update.state.selection.main;
        hooks.onUserUpdate({ docChanged: update.docChanged, changes, selection: { from: main.from, to: main.to } });
      }),
    ],
  });

  // 阻止内嵌代码块内的 Mod+/ 继续冒泡到 ProseMirror 与壳层全局快捷键（避免误切源码/即时渲染形态）
  cm.dom.addEventListener('keydown', event => {
    if (isComposing(cm)) return;
    if ((event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && (event.key === '/' || event.code === 'Slash')) {
      event.stopPropagation();
    }
  });

  return {
    docText: () => cm.state.doc.toString(),
    focus(point) {
      // 真实指针：尽量落到点击处（几何可用时）
      if (point && (point.x || point.y)) {
        const position = cm.posAtCoords({ x: point.x, y: point.y });
        if (position != null) programmatic({ selection: { anchor: position } });
      }
      cm.focus();
    },
    setSelection(anchor, head) {
      const limit = cm.state.doc.length;
      const clamp = (value: number) => Math.max(0, Math.min(value, limit));
      programmatic({ selection: { anchor: clamp(anchor), head: clamp(head) } });
    },
    applyChanges(changes) {
      programmatic({ changes: changes.map(change => ({ from: change.from, to: change.to, insert: change.insert })) });
    },
    setEditable(editable) {
      programmatic({ effects: editableCompartment.reconfigure(editableExtensions(editable)) });
    },
    setLanguage(extensions) {
      programmatic({ effects: languageCompartment.reconfigure(extensions as Extension[]) });
    },
    isBoundaryKey(event) {
      if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return false;
      if (isComposing(cm)) return false; // 组字期方向键归输入法候选窗，外层不得借此把选区移出代码块
      const main = cm.state.selection.main;
      if (!main.empty) return false;
      switch (event.key) {
        case 'ArrowLeft': return main.from === 0;
        case 'ArrowRight': return main.to === cm.state.doc.length;
        case 'ArrowUp': { const line = cm.state.doc.lineAt(main.head); return main.head === line.from && line.from === 0; }
        case 'ArrowDown': { const line = cm.state.doc.lineAt(main.head); return main.head === line.to && line.to === cm.state.doc.length; }
        default: return false;
      }
    },
    destroy() { cm.destroy(); },
  };
}
