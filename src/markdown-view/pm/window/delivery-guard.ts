// pm/window/delivery-guard.ts —— 异步交付保护。
// 代码着色、图片地址、公式与图表都是异步到的。块离开窗口时它的视图被 ProseMirror 销毁、DOM 被摘下；
// 迟到的结果若仍写进去，轻则落在已摘下的节点上白费功夫，重则让渲染进程出错（旧实现栽过这里）。
// 各 NodeView 写回前除了核对自身的世代，再过这一关：块仍在编辑器里，且不在占位内。
import type { EditorView } from 'prosemirror-view';
import { PLACEHOLDER_CLASS } from './placeholder';

/** 曾经挂在编辑器里的节点。NodeView 构造期间（同步解析地址时）PM 还没把它的 DOM 挂进去，不能因此判成「已离开」。 */
const attached = new WeakSet<Node>();

/**
 * 节点可以接收结果：它从没被摘下，且从它到编辑器根的路径上没有占位（占位不进布局，里面的东西读者看不到）。
 * 「曾经挂在编辑器里、现在被摘下」即块离开了视口窗口。脱离文档的宿主与测试环境里没有窗口可离开。
 */
export function blockPresented(view: EditorView, dom: Node | null | undefined): boolean {
  if (!dom) return false;
  if (dom.isConnected && view.dom.contains(dom)) attached.add(dom);
  else if (attached.has(dom) && !dom.isConnected) return false;
  for (let node: Node | null = dom; node && node !== view.dom; node = node.parentNode) {
    if (node.nodeType !== 1) continue;
    const element = node as HTMLElement;
    if (element.hidden || element.classList.contains(PLACEHOLDER_CLASS)) return false;
  }
  return true;
}
