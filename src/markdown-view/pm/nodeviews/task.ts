// pm/nodeviews/task.ts —— 任务列表项（task_item）的 NodeView：在项内文字之前挂一枚真实的复选框。
// 文档里只有节点的 checked 属性是持久的，复选框是它的投影：单击派发一个事务翻转 checked（可一步撤销）；
// 只读的渲染预览里复选框禁用。项内的段落照旧由 ProseMirror 渲染（contentDOM）。
import { closeHistory } from 'prosemirror-history';
import type { Node as ProseMirrorNode } from 'prosemirror-model';
import type { EditorView, NodeView, NodeViewConstructor } from 'prosemirror-view';
import { trackStructureNode } from './structure';
import { t } from '../../../common/i18n';

class TaskItemNodeView implements NodeView {
  readonly dom: HTMLLIElement;
  readonly contentDOM: HTMLElement;
  private readonly check: HTMLInputElement;
  private readonly listeners = new AbortController();
  private readonly untrack: () => void;
  private node: ProseMirrorNode;

  constructor(node: ProseMirrorNode, private readonly view: EditorView, private readonly getPos: () => number | undefined) {
    const document = view.dom.ownerDocument;
    this.node = node;
    this.dom = document.createElement('li');
    this.dom.className = 'md-task-item';
    // 复选框不在 contentDOM 里：ProseMirror 只观察项内的正文，复选框的变化全部来自事务
    this.check = document.createElement('input');
    this.check.type = 'checkbox';
    this.check.className = 'md-task-check';
    this.check.title = t('md.taskToggle');
    // 按下不夺焦：正文里的选区保持原样，点完接着打字不丢位置
    this.check.addEventListener('mousedown', event => event.preventDefault(), { signal: this.listeners.signal });
    this.check.addEventListener('change', () => this.toggle(), { signal: this.listeners.signal });
    this.contentDOM = document.createElement('div');
    this.contentDOM.className = 'md-task-body';
    this.dom.append(this.check, this.contentDOM);
    this.sync();
    this.syncEditable(view.editable);
    this.untrack = trackStructureNode(view, { syncEditable: editable => this.syncEditable(editable) });
  }

  update(next: ProseMirrorNode): boolean {
    if (next.type !== this.node.type) return false;
    this.node = next;
    this.sync();
    return true;
  }

  /** 复选框与属性随节点走；读屏名称就是任务文字。 */
  private sync(): void {
    const checked = this.node.attrs.checked === true;
    this.dom.dataset.task = checked ? 'checked' : 'unchecked';
    if (this.check.checked !== checked) this.check.checked = checked;
    this.check.setAttribute('aria-label', this.node.textContent.trim() || t('md.taskToggle'));
  }

  /** 可编辑态由整篇视图决定（形态切换只改视图属性，不重建节点）：只读时禁用复选框。 */
  private syncEditable(editable: boolean): void {
    this.check.disabled = !editable;
    this.dom.dataset.editable = String(editable);
  }

  private toggle(): void {
    const checked = this.check.checked;
    const position = this.getPos();
    const editable = this.view.editable && typeof position === 'number';
    if (editable) {
      // 每次点击自成一个撤销步，不与相邻的点击并成一组
      this.view.dispatch(closeHistory(this.view.state.tr.setNodeMarkup(position, undefined, { ...this.node.attrs, checked })));
    }
    if (this.check.checked !== (this.node.attrs.checked === true)) this.sync();
  }

  /** 复选框上的事件（点击、空格、回车）由复选框自己处理，不改动正文选区；撤销 / 重做 / 保存仍交还外层。 */
  stopEvent(event: Event): boolean {
    if (!this.check.contains(event.target as Node | null)) return false;
    if (event.type === 'keydown') {
      const keyEvent = event as KeyboardEvent;
      const key = keyEvent.key.toLowerCase();
      return !((keyEvent.ctrlKey || keyEvent.metaKey) && (key === 'z' || key === 'y' || key === 's'));
    }
    return true;
  }

  /** 复选框与本视图写到项上的属性不是文档内容的变化，ProseMirror 不必回读。 */
  ignoreMutation(mutation: { target: Node }): boolean {
    return mutation.target === this.dom || this.check.contains(mutation.target as Node | null);
  }

  destroy(): void {
    this.untrack();
    this.listeners.abort();
  }
}

export function createTaskItemNodeView(): NodeViewConstructor {
  return (node, view, getPos) => new TaskItemNodeView(node, view, getPos);
}
