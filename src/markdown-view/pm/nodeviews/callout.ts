// pm/nodeviews/callout.ts —— 提示块（callout）的 NodeView：独立的标题行（几何图标 + 彩色的类型名或自定义标题）、
// 左侧强调色条、正文区，以及可折叠提示块标题行末尾的折叠按钮。类型属性决定配色与图标；
// 正文照旧由 ProseMirror 渲染（contentDOM），标题行不进文档内容。
// 图标是自绘的简单几何线条（圆、三角、八边形、灯泡轮廓），只用 currentColor，随类型配色取色。
import type { Node as ProseMirrorNode } from 'prosemirror-model';
import type { EditorView, NodeView, NodeViewConstructor } from 'prosemirror-view';
import type { CalloutType } from '../markdown-rules';
import { t } from '../../../common/i18n';

const CALLOUT_TYPES: readonly CalloutType[] = ['NOTE', 'TIP', 'IMPORTANT', 'WARNING', 'CAUTION'];

/** 类型名的规范形式：大写；缺失或不合法时按 NOTE。可以是五种高频类型之外的任意合法名。 */
export function calloutNameOf(value: unknown): string {
  const name = String(value ?? '').toUpperCase();
  return /^[A-Z][A-Z0-9_-]*$/.test(name) ? name : 'NOTE';
}

/** 常见扩展类型 → 五种高频类型（图标与配色沿用归入的那一类）。 */
const EXTENDED_KINDS: Readonly<Record<string, CalloutType>> = {
  INFO: 'NOTE', ABSTRACT: 'NOTE', SUMMARY: 'NOTE', QUOTE: 'NOTE', CITE: 'NOTE', EXAMPLE: 'NOTE', SNIPPET: 'NOTE',
  SUCCESS: 'TIP', DONE: 'TIP', CHECK: 'TIP', TODO: 'TIP', HELP: 'TIP', HINT: 'TIP',
  QUESTION: 'IMPORTANT', FAQ: 'IMPORTANT', PIN: 'IMPORTANT',
  WARN: 'WARNING', ATTENTION: 'WARNING', HAZARD: 'WARNING',
  BUG: 'CAUTION', ERROR: 'CAUTION', FAILURE: 'CAUTION', FAIL: 'CAUTION', DANGER: 'CAUTION',
};

/** 类型归属的高频类型（图标与配色的来源）；不认识的类型按 NOTE。 */
export function calloutTypeOf(value: unknown): CalloutType {
  const name = calloutNameOf(value);
  return (CALLOUT_TYPES as readonly string[]).includes(name) ? (name as CalloutType) : EXTENDED_KINDS[name] ?? 'NOTE';
}

/** 高频类型之外没有专门文案：类型名按首字母大写的词形显示（SUCCESS → Success）。 */
export function calloutDisplayName(type: string): string {
  return type.charAt(0) + type.slice(1).toLowerCase();
}

const ICONS: Readonly<Record<CalloutType, string>> = {
  NOTE: '<circle cx="8" cy="8" r="6.25" fill="none" stroke="currentColor" stroke-width="1.4"/>'
    + '<path d="M8 7.3v3.5" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/>'
    + '<circle cx="8" cy="4.9" r=".9" fill="currentColor"/>',
  TIP: '<path d="M5.9 10.7a4.3 4.3 0 1 1 4.2 0c-.5.35-.75.8-.75 1.3H6.65c0-.5-.25-.95-.75-1.3z" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round"/>'
    + '<path d="M6.7 13.7h2.6" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/>',
  IMPORTANT: '<circle cx="8" cy="8" r="6.25" fill="none" stroke="currentColor" stroke-width="1.4"/>'
    + '<path d="M8 4.6v4.3" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/>'
    + '<circle cx="8" cy="11.4" r=".9" fill="currentColor"/>',
  WARNING: '<path d="M8 2.5 14.3 13.2H1.7z" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round"/>'
    + '<path d="M8 6.4v3" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/>'
    + '<circle cx="8" cy="11.4" r=".85" fill="currentColor"/>',
  CAUTION: '<path d="M5.4 1.9h5.2l3.5 3.5v5.2l-3.5 3.5H5.4l-3.5-3.5V5.4z" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round"/>'
    + '<path d="M8 4.9v3.7" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/>'
    + '<circle cx="8" cy="11.1" r=".85" fill="currentColor"/>',
};

/** 类型名（卡片标题行里的彩色文字）：提示块命令的菜单文案另有一组键（mdformat.ts 的命令清单）。 */
const LABEL_KEYS: Readonly<Record<CalloutType, string>> = {
  NOTE: 'md.calloutNOTELabel', TIP: 'md.calloutTIPLabel', IMPORTANT: 'md.calloutIMPORTANTLabel', WARNING: 'md.calloutWARNINGLabel', CAUTION: 'md.calloutCAUTIONLabel',
};

/** 折叠标记是否有效：'+' 默认展开、'-' 默认折叠，其余（含空串）不可折叠。 */
const foldMark = (value: unknown): string => (value === '+' || value === '-' ? value : '');

class CalloutNodeView implements NodeView {
  readonly dom: HTMLElement;
  readonly contentDOM: HTMLElement;
  private readonly icon: HTMLElement;
  private readonly label: HTMLElement;
  private readonly kind: HTMLElement;
  private readonly foldButton: HTMLButtonElement;
  private readonly nodeType: ProseMirrorNode['type'];
  private type: string;
  private title: string;
  private fold: string;
  private folded: boolean;

  constructor(node: ProseMirrorNode, view: EditorView) {
    const document = view.dom.ownerDocument;
    this.nodeType = node.type;
    this.type = calloutNameOf(node.attrs.type);
    this.title = String(node.attrs.title ?? '');
    this.fold = foldMark(node.attrs.fold);
    this.folded = this.fold === '-';
    this.dom = document.createElement('blockquote');
    this.dom.className = 'md-callout';
    this.dom.setAttribute('data-callout', this.type.toLowerCase());

    const title = document.createElement('div');
    title.className = 'md-callout-title';
    title.contentEditable = 'false';
    this.icon = document.createElement('span');
    this.icon.className = 'md-callout-icon';
    this.icon.setAttribute('aria-hidden', 'true');
    // 图形画在 SVG 命名空间里：线条直接写进 HTML 容器只会生成不渲染的未知元素
    this.icon.innerHTML = '<svg viewBox="0 0 16 16" focusable="false"></svg>';
    this.label = document.createElement('span');
    this.label.className = 'md-callout-label';
    this.kind = document.createElement('span');
    this.kind.className = 'md-callout-kind';
    // 折叠按钮是原生 button：Tab 可达，回车与空格触发 click；只切换本视图的展示态，不派发任何事务
    this.foldButton = document.createElement('button');
    this.foldButton.type = 'button';
    this.foldButton.className = 'md-callout-fold';
    this.foldButton.innerHTML = '<svg viewBox="0 0 16 16" focusable="false" aria-hidden="true"><path d="M4 6l4 4 4-4" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>';
    this.foldButton.addEventListener('click', () => {
      this.folded = !this.folded;
      this.applyFold();
    });
    title.append(this.icon, this.label, this.kind, this.foldButton);

    this.contentDOM = document.createElement('div');
    this.contentDOM.className = 'md-callout-body';
    this.dom.append(title, this.contentDOM);
    this.paint();
  }

  update(next: ProseMirrorNode): boolean {
    if (next.type !== this.nodeType) return false;
    const type = calloutNameOf(next.attrs.type);
    const title = String(next.attrs.title ?? '');
    const fold = foldMark(next.attrs.fold);
    if (type !== this.type || title !== this.title || fold !== this.fold) {
      this.type = type;
      this.title = title;
      // 折叠标记变了（文档层面的改动）：展示态回到标记所指的初始状态
      if (fold !== this.fold) {
        this.fold = fold;
        this.folded = fold === '-';
      }
      this.paint();
    }
    return true;
  }

  /** 图标、标题文字与折叠按钮随属性走：属性没变时同一个视图继续沿用，不重建正文区。 */
  private paint(): void {
    this.dom.setAttribute('data-callout', this.type.toLowerCase());
    const glyph = this.icon.firstElementChild;
    const kind = calloutTypeOf(this.type);
    if (glyph) glyph.innerHTML = ICONS[kind];
    const custom = this.title !== '';
    this.label.textContent = custom ? this.title : ((CALLOUT_TYPES as readonly string[]).includes(this.type) ? t(LABEL_KEYS[kind]) : calloutDisplayName(this.type));
    this.label.classList.toggle('is-custom', custom);
    // 自定义标题占了标题位：类型名降为一枚小字标签跟在后面，类型仍一目了然
    this.kind.textContent = custom ? calloutDisplayName(this.type) : '';
    this.foldButton.hidden = this.fold === '';
    this.applyFold();
  }

  /** 展示态只落在本视图的 DOM 上：正文区被隐藏而非移除，文档与选区都不受影响，也不会置脏。 */
  private applyFold(): void {
    this.dom.classList.toggle('md-callout-folded', this.folded && this.fold !== '');
    this.foldButton.setAttribute('aria-expanded', this.folded ? 'false' : 'true');
    const caption = t(this.folded ? 'md.calloutUnfold' : 'md.calloutFold');
    this.foldButton.setAttribute('aria-label', caption);
    this.foldButton.title = caption;
  }

  /** 标题行是本视图自己的 DOM：它的变化不是文档内容的变化，ProseMirror 只观察正文区。 */
  ignoreMutation(mutation: { target: Node }): boolean { return !this.contentDOM.contains(mutation.target as Node | null); }
}

export function createCalloutNodeView(): NodeViewConstructor {
  return (node, view) => new CalloutNodeView(node, view);
}
