// pm/nodeviews/details.ts —— <details> 折叠块的 NodeView：
// 外层包一层 div.md-details-wrap 并挂一枚独立的切换按钮（不在 contentDOM 内），原生 <details> 作为 contentDOM：
//   · <summary> 仍是 <details> 的直接子节点，闭合态由浏览器原生保留标题、隐藏正文；
//   · 可编辑态下点击切换按钮派发 setNodeMarkup 更新 node.attrs.open（可撤销、随保存写回 <details open>），
//     点击 <summary> 时阻止原生折合以便安心放置光标与编辑标题文本；
//   · 只读预览态下点击按钮或 <summary> 只切换本地展示态，不改动文档。
import type { Node as ProseMirrorNode } from 'prosemirror-model';
import type { EditorView, NodeView, NodeViewConstructor, ViewMutationRecord } from 'prosemirror-view';
import { t } from '../../../common/i18n';
import { trackStructureNode } from './structure';

class DetailsNodeView implements NodeView {
  readonly dom: HTMLElement;
  readonly contentDOM: HTMLDetailsElement;
  private readonly toggleButton: HTMLButtonElement;
  private readonly listeners = new AbortController();
  private readonly untrack: () => void;
  private node: ProseMirrorNode;
  private localOpen: boolean;

  constructor(
    node: ProseMirrorNode,
    private readonly view: EditorView,
    private readonly getPos: () => number | undefined,
  ) {
    this.node = node;
    this.localOpen = Boolean(node.attrs.open);
    const document = view.dom.ownerDocument;

    this.dom = document.createElement('div');
    this.dom.className = 'md-details-wrap';

    this.toggleButton = document.createElement('button');
    this.toggleButton.type = 'button';
    this.toggleButton.className = 'md-details-toggle';
    this.toggleButton.contentEditable = 'false';
    this.toggleButton.innerHTML = '<svg class="md-details-chevron" viewBox="0 0 16 16" focusable="false" aria-hidden="true"><path d="M4 6l4 4 4-4" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>';
    this.toggleButton.addEventListener('mousedown', event => {
      event.preventDefault();
    }, { signal: this.listeners.signal });
    this.toggleButton.addEventListener('click', event => {
      event.preventDefault();
      event.stopPropagation();
      this.toggle();
    }, { signal: this.listeners.signal });

    this.contentDOM = document.createElement('details');
    this.contentDOM.className = 'md-details';
    this.contentDOM.addEventListener('click', event => {
      const target = event.target as Element | null;
      const summary = target?.closest?.('summary');
      if (!summary || summary.parentElement !== this.contentDOM) return;
      // 无论只读还是可编辑都接管原生 <summary> 点击：可编辑态避免点标题改字时意外折叠，
      // 只读态走统一 toggle 以同步按钮 aria-expanded 与箭头旋转。
      event.preventDefault();
      if (!this.view.editable) this.toggle();
    }, { signal: this.listeners.signal });

    this.dom.append(this.toggleButton, this.contentDOM);
    this.applyOpen(this.localOpen);
    this.untrack = trackStructureNode(view, {
      syncEditable: editable => {
        if (editable) this.applyOpen(Boolean(this.node.attrs.open));
      },
    });
  }

  private applyOpen(open: boolean): void {
    this.localOpen = open;
    this.contentDOM.open = open;
    if (open) this.contentDOM.setAttribute('open', '');
    else this.contentDOM.removeAttribute('open');
    this.dom.dataset.open = open ? 'true' : 'false';
    this.toggleButton.setAttribute('aria-expanded', open ? 'true' : 'false');
    const label = t(open ? 'md.calloutFold' : 'md.calloutUnfold');
    this.toggleButton.title = label;
    this.toggleButton.setAttribute('aria-label', label);
  }

  private toggle(): void {
    const nextOpen = !this.localOpen;
    if (this.view.editable) {
      const pos = this.getPos();
      if (typeof pos === 'number') {
        this.view.dispatch(this.view.state.tr.setNodeMarkup(pos, undefined, { ...this.node.attrs, open: nextOpen }));
        return;
      }
    }
    this.applyOpen(nextOpen);
  }

  update(next: ProseMirrorNode): boolean {
    if (next.type !== this.node.type) return false;
    const openChanged = Boolean(next.attrs.open) !== Boolean(this.node.attrs.open);
    this.node = next;
    if (openChanged || this.view.editable) this.applyOpen(Boolean(next.attrs.open));
    return true;
  }

  stopEvent(event: Event): boolean {
    const target = event.target as Node | null;
    return !!target && (target === this.toggleButton || this.toggleButton.contains(target));
  }

  ignoreMutation(mutation: ViewMutationRecord): boolean {
    const target = mutation.target as Node | null;
    if (!target) return false;
    if (target === this.toggleButton || this.toggleButton.contains(target)) return true;
    return mutation.type === 'attributes' && (target === this.dom || target === this.contentDOM);
  }

  destroy(): void {
    this.untrack();
    this.listeners.abort();
  }
}

export function createDetailsNodeView(): NodeViewConstructor {
  return (node, view, getPos) => new DetailsNodeView(node, view, getPos);
}
