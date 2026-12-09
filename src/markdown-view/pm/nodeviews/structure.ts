// pm/nodeviews/structure.ts —— 文档结构视图的公共件：登记表与文内跳转，只被各 NodeView 与注册它的插件引用。
//
// 目录、任务项、Front Matter 的呈现不只取决于自己的节点：
//   · 任务复选框与 Front Matter 随整篇视图的可编辑态变化（形态切换、标签锁、全局只读都只改视图属性，不重建节点）；
//   · 目录取自全文标题，标题在别处增删改时它也要跟着变。
// ProseMirror 只在节点自身变化时才调用 NodeView.update，所以这些视图把自己登记在这里，
// 由注册它们的插件在每次视图更新后统一通知（见 input-rules.ts 的结构插件）。本模块不依赖任何 NodeView，依赖保持单向。
import type { Node as ProseMirrorNode } from 'prosemirror-model';
import type { EditorView } from 'prosemirror-view';
import { windowHostOf } from '../window/window-plugin';

/** 结构视图关心的两类变化。 */
export interface StructureNodeHooks {
  /** 整篇视图的可编辑态变了：形态切换、标签锁、全局只读。 */
  syncEditable?(editable: boolean): void;
  /** 文档变了，本节点没变但它的呈现依赖全文（如目录依赖全部标题）。 */
  syncDocument?(view: EditorView): void;
}

const registry = new WeakMap<EditorView, Set<StructureNodeHooks>>();

/** 登记一个结构视图，返回注销函数（视图销毁时调用）。同一个钩子重复登记只算一次。 */
export function trackStructureNode(view: EditorView, hooks: StructureNodeHooks): () => void {
  const set = registry.get(view) ?? new Set<StructureNodeHooks>();
  set.add(hooks);
  registry.set(view, set);
  return () => {
    set.delete(hooks);
    if (!set.size && registry.get(view) === set) registry.delete(view);
  };
}

/** 整篇视图的可编辑态变了：通知全部已登记的视图。 */
export function notifyStructureEditable(view: EditorView, editable: boolean): void {
  for (const hooks of registry.get(view) ?? []) hooks.syncEditable?.(editable);
}

/** 文档变了：通知全部已登记的视图重新读取全文。 */
export function notifyStructureDocument(view: EditorView): void {
  for (const hooks of registry.get(view) ?? []) hooks.syncDocument?.(view);
}

/** 视图销毁：登记表随之清空。 */
export function forgetStructureNodes(view: EditorView): void {
  registry.delete(view);
}

/** 文档里第一个带该标签的节点的位置（脚注引用 / 定义按标签配对）；找不到为 -1。 */
export function firstLabeledNode(doc: ProseMirrorNode, typeName: string, label: string): number {
  let found = -1;
  doc.descendants((node, position) => {
    if (found >= 0) return false;
    if (node.type.name === typeName && String(node.attrs.label ?? '') === label) { found = position; return false; }
    return true;
  });
  return found;
}

/**
 * 把 position 处的节点滚进视口：目标块在视口窗口外时先请窗口控制器把它呈现出来（此刻 DOM 里才有它），
 * 再平滑滚到视口中部。文档没有窗口化、或环境不支持平滑滚动时退到直接定位。
 */
export function revealNodeAt(view: EditorView, position: number, block: ScrollLogicalPosition = 'center'): void {
  windowHostOf(view)?.revealPosition?.(position);
  const element = view.nodeDOM(position);
  if (element?.nodeType !== 1) return;
  const target = element as Element;
  if (typeof target.scrollIntoView !== 'function') return;
  try { target.scrollIntoView({ block, behavior: 'smooth' }); } catch { target.scrollIntoView({ block }); }
}
