// pm/reconfigure-guard.ts —— ProseMirror state.reconfigure 期间的视图级重配守卫。
// prosemirror-view 在 prevState.plugins != state.plugins 时会调用旧插件的 PluginView.destroy()，
// 且真实 EditorView.destroy() 期间 view.isDestroyed 仍为 false；常驻插件在 destroy() 入口用此守卫
// 区分「热切插件集合」与「真实视图销毁」，避免误毁窗口控制器、代码块观察器或图片注册表。
import type { EditorView } from 'prosemirror-view';

const reconfiguringViews = new WeakSet<EditorView>();

export function beginReconfigure(view: EditorView): void {
  reconfiguringViews.add(view);
}

export function endReconfigure(view: EditorView): void {
  reconfiguringViews.delete(view);
}

export function isReconfiguring(view: EditorView): boolean {
  return reconfiguringViews.has(view);
}
