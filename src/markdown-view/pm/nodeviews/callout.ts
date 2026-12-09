// pm/nodeviews/callout.ts —— 提示块（callout）的 NodeView：独立的标题行（几何图标 + 彩色的类型名）、
// 左侧强调色条与正文区。类型属性决定配色与图标；正文照旧由 ProseMirror 渲染（contentDOM），标题行不进文档内容。
// 图标是自绘的简单几何线条（圆、三角、八边形、灯泡轮廓），只用 currentColor，随类型配色取色。
import type { Node as ProseMirrorNode } from 'prosemirror-model';
import type { EditorView, NodeView, NodeViewConstructor } from 'prosemirror-view';
import type { CalloutType } from '../markdown-rules';
import { t } from '../../../common/i18n';

const CALLOUT_TYPES: readonly CalloutType[] = ['NOTE', 'TIP', 'IMPORTANT', 'WARNING', 'CAUTION'];

/** 节点属性里的类型（大小写不敏感）；不在五种之内的回落为 NOTE。 */
export function calloutTypeOf(value: unknown): CalloutType {
  const type = String(value ?? '').toUpperCase() as CalloutType;
  return CALLOUT_TYPES.includes(type) ? type : 'NOTE';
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

class CalloutNodeView implements NodeView {
  readonly dom: HTMLElement;
  readonly contentDOM: HTMLElement;
  private readonly icon: HTMLElement;
  private readonly label: HTMLElement;
  private readonly nodeType: ProseMirrorNode['type'];
  private type: CalloutType;

  constructor(node: ProseMirrorNode, view: EditorView) {
    const document = view.dom.ownerDocument;
    this.nodeType = node.type;
    this.type = calloutTypeOf(node.attrs.type);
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
    title.append(this.icon, this.label);

    this.contentDOM = document.createElement('div');
    this.contentDOM.className = 'md-callout-body';
    this.dom.append(title, this.contentDOM);
    this.paint();
  }

  update(next: ProseMirrorNode): boolean {
    if (next.type !== this.nodeType) return false;
    const type = calloutTypeOf(next.attrs.type);
    if (type !== this.type) { this.type = type; this.paint(); }
    return true;
  }

  /** 图标与类型名随类型属性走：类型没变时同一个视图继续沿用，不重建正文区。 */
  private paint(): void {
    this.dom.setAttribute('data-callout', this.type.toLowerCase());
    const glyph = this.icon.firstElementChild;
    if (glyph) glyph.innerHTML = ICONS[this.type];
    this.label.textContent = t(LABEL_KEYS[this.type]);
  }

  /** 标题行是本视图自己的 DOM：它的变化不是文档内容的变化，ProseMirror 只观察正文区。 */
  ignoreMutation(mutation: { target: Node }): boolean { return !this.contentDOM.contains(mutation.target as Node | null); }
}

export function createCalloutNodeView(): NodeViewConstructor {
  return (node, view) => new CalloutNodeView(node, view);
}
