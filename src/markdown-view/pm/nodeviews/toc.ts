// pm/nodeviews/toc.ts —— [TOC] 的 NodeView：按全文标题生成层级目录，点击条目跳到对应标题。
// toc 是原子节点，自身不带内容；条目取自文档里的标题（与侧栏大纲同一份标题表，按文档缓存）。
// 标题在别处增删改后由结构插件通知本视图重建（见 structure.ts），本节点自己不变也会跟着更新。
import type { Node as ProseMirrorNode } from 'prosemirror-model';
import { TextSelection } from 'prosemirror-state';
import type { EditorView, NodeView, NodeViewConstructor } from 'prosemirror-view';
import { markdownHeadings, type MarkdownHeading } from '../navigation';
import { TOC_ENTRY_CAP } from '../window/height-memory';
import { revealNodeAt, trackStructureNode } from './structure';
import { t, tf } from '../../../common/i18n';

export interface TocNodeViewOptions {
  /** 点击条目时的跳转（宿主覆盖）。序号与 markdownHeadings 同序；缺省把光标落到该标题并平滑滚过去。 */
  onNavigate?: (index: number) => void;
}

/**
 * 把标题写成一棵层级列表，直接填进目录自己的根列表（root 的子项即各顶级标题）：
 * 标题级别决定嵌套深度，跳级的标题只比上一条深一级（h1 之后直接出现 h3 时仍是两层）。
 */
function fillList(root: HTMLUListElement, headings: readonly MarkdownHeading[]): void {
  const document = root.ownerDocument;
  root.replaceChildren();
  const stack: Array<{ list: HTMLUListElement; level: number }> = [{ list: root, level: 0 }];
  for (const [index, heading] of headings.slice(0, TOC_ENTRY_CAP).entries()) {
    // 回到不比它深的最近一层：级别相等或更浅的标题是那一层的兄弟
    while (stack.length > 1 && heading.level <= stack[stack.length - 1]!.level) stack.pop();
    let top = stack[stack.length - 1]!;
    if (heading.level > top.level) {
      // 更深一级：挂到上一条目之下。上一级还没有条目时（文档以二级标题起头）留在当前列表，只记下层级
      const parentItem = top.list.lastElementChild;
      if (parentItem) {
        const nested = document.createElement('ul');
        nested.className = 'md-toc-list';
        parentItem.appendChild(nested);
        top = { list: nested, level: heading.level };
        stack.push(top);
      } else top.level = heading.level;
    }
    const item = document.createElement('li');
    item.className = 'md-toc-item';
    item.dataset.level = String(heading.level);
    const link = document.createElement('button');
    link.type = 'button';
    link.className = 'md-toc-link';
    link.dataset.heading = String(index);
    link.textContent = heading.text;
    link.title = heading.text;
    item.append(link);
    top.list.append(item);
  }
}

class TocNodeView implements NodeView {
  readonly dom: HTMLElement;
  private readonly list: HTMLUListElement;
  private readonly more: HTMLElement;
  private readonly listeners = new AbortController();
  private readonly untrack: () => void;
  private node: ProseMirrorNode;
  /** 上次建目录时的标题表（层级与文字）：变了才重建。 */
  private signature = '';

  constructor(node: ProseMirrorNode, private readonly view: EditorView, _getPos: (() => number | undefined) | undefined, private readonly options: TocNodeViewOptions) {
    const document = view.dom.ownerDocument;
    this.node = node;
    this.dom = document.createElement('nav');
    this.dom.className = 'md-toc';
    this.dom.setAttribute('data-toc', '');
    this.dom.setAttribute('aria-label', t('md.toc'));
    this.dom.contentEditable = 'false';
    this.list = document.createElement('ul');
    this.list.className = 'md-toc-list';
    this.more = document.createElement('p');
    this.more.className = 'md-toc-more';
    this.more.hidden = true;
    this.dom.append(this.list, this.more);
    // 按下不夺焦：正文里的选区保持原样，点目录只做跳转
    this.dom.addEventListener('mousedown', event => event.preventDefault(), { signal: this.listeners.signal });
    this.dom.addEventListener('click', this.onClick, { signal: this.listeners.signal });
    this.sync();
    this.untrack = trackStructureNode(view, { syncDocument: () => this.sync() });
  }

  private readonly onClick = (event: MouseEvent): void => {
    const target = event.target as Element | null;
    const link = target?.closest?.('.md-toc-link') as HTMLElement | null;
    if (!link || !this.dom.contains(link)) return;
    const index = Number(link.dataset.heading);
    if (Number.isInteger(index) && index >= 0) this.navigate(index);
  };

  update(next: ProseMirrorNode): boolean {
    if (next.type !== this.node.type) return false;
    this.node = next;
    this.sync();
    return true;
  }

  /** 按当前文档的标题重建目录。只在层级或文字变化时动 DOM：在目录之前输入会改标题的位置，目录不必重建。 */
  private sync(): void {
    const headings = markdownHeadings(this.view.state.doc);
    let signature = String(headings.length);
    for (let index = 0; index < Math.min(headings.length, TOC_ENTRY_CAP); index++) {
      signature += `\n${headings[index]!.level}:${headings[index]!.text}`;
    }
    if (signature === this.signature) return;
    this.signature = signature;
    if (headings.length) fillList(this.list, headings);
    else {
      const empty = this.dom.ownerDocument.createElement('li');
      empty.className = 'md-toc-empty';
      empty.textContent = t('md.tocEmpty');
      this.list.replaceChildren(empty);
    }
    const hidden = headings.length - TOC_ENTRY_CAP;
    this.more.textContent = hidden > 0 ? tf('md.tocMore', hidden) : '';
    this.more.hidden = !(hidden > 0);
  }

  private navigate(index: number): void {
    if (this.options.onNavigate) { this.options.onNavigate(index); return; }
    const doc = this.view.state.doc;
    const heading = markdownHeadings(doc)[index];
    if (!heading) return;
    // 光标落到标题文字的起点：键盘与读屏从目标处继续；跳转后的滚动由目录自己平滑完成
    const selection = TextSelection.near(doc.resolve(Math.min(doc.content.size, heading.position + 1)));
    if (!this.view.state.selection.eq(selection)) this.view.dispatch(this.view.state.tr.setSelection(selection));
    revealNodeAt(this.view, heading.position, 'start');
  }

  stopEvent(event: Event): boolean {
    const target = event.target as Node | null;
    if (!this.dom.contains(target)) return false;
    if (event.type === 'keydown') {
      const keyEvent = event as KeyboardEvent;
      const key = keyEvent.key.toLowerCase();
      // 撤销 / 重做 / 保存交还外层，其余按键由目录自己处理（回车跳转），不改动正文选区
      return !((keyEvent.ctrlKey || keyEvent.metaKey) && (key === 'z' || key === 'y' || key === 's'));
    }
    return true;
  }

  /** 目录的 DOM 由本视图维护（标题变了才重建），ProseMirror 不必观察它。 */
  ignoreMutation(): boolean { return true; }

  destroy(): void {
    this.untrack();
    this.listeners.abort();
    this.dom.replaceChildren();
  }
}

export function createTocNodeView(options: TocNodeViewOptions = {}): NodeViewConstructor {
  return (node, view) => new TocNodeView(node, view, undefined, options);
}
