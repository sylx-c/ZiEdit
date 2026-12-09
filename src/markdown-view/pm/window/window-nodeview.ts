// pm/window/window-nodeview.ts —— 两态视图外壳（D02；即时渲染的按需视图在此之上扩展，见 C 阶段）。
// 把整篇文档同时建在页面里是密集大文档卡顿的根源。这里给窗口管的块类型换上一个外壳：在窗口里时按真实结构呈现
// （已有 NodeView 的块原样委托，其余按节点自己的 toDOM 渲染并带 contentDOM，DOM 与整篇呈现完全相同）；
// 在窗口外时只剩一个空占位，不建子结构。窗口标记来自 window-plugin.ts 的装饰（顶层块：整段一条行内装饰，落在块的内部装饰里；
// 二级窗口的子块：一块一条节点装饰），标记一变，外壳的 update() 返回 false，
// 由 ProseMirror 在原位置重建——位置始终准确（文档模型不变），只有呈现随窗口进出。
import { DOMSerializer, type DOMOutputSpec, type Node as ProseMirrorNode } from 'prosemirror-model';
import type { EditorView, NodeView, NodeViewConstructor } from 'prosemirror-view';
import { createPlaceholder } from './placeholder';
import { isWindowManaged, LIVE_ATTRS, topBlockIndexAt, topBlockSpan } from './window-plugin';

/** ProseMirror 传给 NodeView 的装饰来源：装饰数组，或由若干来源合成的组，或一个装饰集。 */
type DecorationSource = unknown;

/**
 * 这一份装饰里是否带着窗口标记：只看装饰的属性表是不是那个共享的空对象（按身份，不比内容）。
 * 来源可以是装饰数组（节点自己的外部装饰）、装饰组（若干来源合成）、装饰集（块的内部装饰——
 * 顶层块的标记是盖住整段窗口的那条行内装饰，经 ProseMirror 的 forChild 落进每个被盖住的块的内部装饰）。
 */
export function isPresented(source: DecorationSource): boolean {
  if (!source) return false;
  if (Array.isArray(source)) {
    for (const decoration of source) {
      if ((decoration as { type?: { attrs?: unknown } } | null)?.type?.attrs === LIVE_ATTRS) return true;
    }
    return false;
  }
  const members = (source as { members?: readonly unknown[] }).members;
  if (Array.isArray(members)) return members.some(isPresented);
  const find = (source as { find?: () => unknown }).find;
  return typeof find === 'function' ? isPresented(find.call(source)) : false;
}

/**
 * 这一块此刻是否该让位给占位：没带窗口标记，且归某个窗口管（窗口化关着时任何块都不归窗口管）。
 * 顶层块的标记看内部装饰（整段一条的行内装饰）或自己的节点装饰（叶子块）；二级窗口的子块只认自己的节点装饰——父容器被盖住时
 * 那条行内装饰同样会落进它的内部装饰，但它在不在二级窗口里要由自己的那条决定。
 */
function shouldPlaceholder(view: EditorView, getPos: () => number | undefined, decorations: DecorationSource, innerDecorations?: DecorationSource): boolean {
  const pos = getPos();
  if (typeof pos !== 'number' || !isWindowManaged(view.state, pos)) return false;
  const topLevel = topBlockSpan(view.state.doc, topBlockIndexAt(view.state.doc, pos))?.from === pos;
  return topLevel ? !isPresented(decorations) && !isPresented(innerDecorations) : !isPresented(decorations);
}

/** 占位态：空元素，PM 的 DOM 变更一律忽略（高度、显示与否由窗口控制器直接改它的 style）。 */
class PlaceholderNodeView implements NodeView {
  private node: ProseMirrorNode;
  readonly dom: HTMLElement;

  constructor(node: ProseMirrorNode, private readonly editor: EditorView, private readonly getPos: () => number | undefined) {
    this.node = node;
    this.dom = createPlaceholder(editor.dom.ownerDocument, node);
  }

  update(next: ProseMirrorNode, decorations?: DecorationSource, innerDecorations?: DecorationSource): boolean {
    // 仍该是占位才复用；要换回真实视图时返回 false，由 PM 原位重建
    if (next.type !== this.node.type || !shouldPlaceholder(this.editor, this.getPos, decorations, innerDecorations)) return false;
    this.node = next;
    return true;
  }

  ignoreMutation(): boolean { return true; }
}

/** PM 自己渲染默认视图时就是这一次调用（多传节点属性，供 toDOM 取用）；类型声明落后于运行时，这里按实际签名调用。 */
const renderDefault = DOMSerializer.renderSpec as unknown as (
  document: Document, spec: DOMOutputSpec, options: null, attrs: Record<string, unknown>,
) => { dom: Node; contentDOM?: HTMLElement | null };

/** 真实态（默认渲染）：与 PM 自己的默认渲染走同一个 renderSpec 调用，DOM 完全相同；类型或标记变了才重建。 */
function defaultLive(initial: ProseMirrorNode, view: EditorView, getPos: () => number | undefined): NodeView {
  let node = initial;
  const spec = node.type.spec.toDOM;
  if (!spec) throw new Error(`Block node ${node.type.name} has no toDOM`);
  const { dom, contentDOM } = renderDefault(document, spec.call(node.type.spec, node), null, node.attrs);
  const live: NodeView = {
    // 块节点的 toDOM 产出的根一律是元素
    dom: dom as HTMLElement,
    update(next, decorations, innerDecorations) {
      if (shouldPlaceholder(view, getPos, decorations, innerDecorations) || !next.sameMarkup(node)) return false;
      node = next;
      return true;
    },
  };
  if (contentDOM) live.contentDOM = contentDOM;
  return live;
}

/** 真实态（已有 NodeView）：全部方法原样委托，只在 update 前多看一眼窗口标记。 */
function wrappedLive(inner: NodeView, initial: ProseMirrorNode, view: EditorView, getPos: () => number | undefined): NodeView {
  let node = initial;
  const live: NodeView = {
    dom: inner.dom,
    update(next, decorations, innerDecorations) {
      if (shouldPlaceholder(view, getPos, decorations, innerDecorations)) return false;
      if (inner.update) {
        if (!inner.update(next, decorations, innerDecorations)) return false;
      } else if (!next.sameMarkup(node)) return false;
      node = next;
      return true;
    },
  };
  if (inner.contentDOM) live.contentDOM = inner.contentDOM;
  if (inner.ignoreMutation) live.ignoreMutation = mutation => inner.ignoreMutation!(mutation);
  if (inner.stopEvent) live.stopEvent = event => inner.stopEvent!(event);
  if (inner.selectNode) live.selectNode = () => inner.selectNode!();
  if (inner.deselectNode) live.deselectNode = () => inner.deselectNode!();
  if (inner.setSelection) live.setSelection = (anchor, head, root) => inner.setSelection!(anchor, head, root);
  if (inner.destroy) live.destroy = () => inner.destroy!();
  return live;
}

/** 文档可以直接包含的块：顶层窗口管的类型。 */
export const TOP_LEVEL_WINDOW_TYPES: readonly string[] = Object.freeze([
  'paragraph', 'heading', 'blockquote', 'callout', 'bullet_list', 'ordered_list', 'code_block', 'horizontal_rule',
  'math_block', 'mermaid_block', 'front_matter', 'footnote_def', 'toc', 'details', 'html_align', 'table', 'raw_block',
]);

/** 顶层容器的直接子块：巨型单块（大表格、长列表）的二级窗口管的类型。 */
export const CHILD_WINDOW_TYPES: readonly string[] = Object.freeze(['table_row', 'list_item', 'task_item']);

export interface WindowNodeViewsOptions {
  /** 要包一层的块类型。 */
  types: readonly string[];
  /** 这些类型已有的 NodeView 构造器（代码块、公式、图表）：真实态原样委托。 */
  inner?: Readonly<Record<string, NodeViewConstructor>>;
}

/**
 * 生成窗口外壳的 nodeViews 表（作为 EditorView 的直接 props 传入——直接 props 优先于各插件提供的同名 NodeView）。
 * 不归窗口管的节点（小列表的项、引用里的段落、行内节点）外壳一律按真实结构呈现。
 */
export function windowedNodeViews(options: WindowNodeViewsOptions): Record<string, NodeViewConstructor> {
  const result: Record<string, NodeViewConstructor> = {};
  for (const type of options.types) {
    const inner = options.inner?.[type];
    result[type] = (node, view, getPos, outerDeco, innerDeco) => {
      if (shouldPlaceholder(view, getPos, outerDeco, innerDeco)) return new PlaceholderNodeView(node, view, getPos);
      return inner ? wrappedLive(inner(node, view, getPos, outerDeco, innerDeco as never), node, view, getPos)        : defaultLive(node, view, getPos);
    };
  }
  return result;
}
