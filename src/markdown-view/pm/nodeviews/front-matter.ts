// pm/nodeviews/front-matter.ts —— YAML Front Matter 的 NodeView。
// 文档里只有节点的 raw 属性是持久的（连同首尾的 --- 行原样保存，空行与注释不丢）。这里把它呈现成一张元信息卡片：
// 渲染预览里默认折叠成一行摘要，点开看原文；即时渲染里点原文就地改成等宽文本域编辑，失焦或确认时把文本写回 raw。
import { closeHistory } from 'prosemirror-history';
import type { Node as ProseMirrorNode } from 'prosemirror-model';
import { TextSelection } from 'prosemirror-state';
import type { EditorView, NodeView, NodeViewConstructor } from 'prosemirror-view';
import { markdownSchema as schema } from '../schema';
import { trackStructureNode } from './structure';
import { t, tf } from '../../../common/i18n';

/** 元信息的顶层键（按出现顺序）：只用于摘要行，不解析取值，也不校验 YAML 的写法。 */
function topLevelKeys(raw: string): string[] {
  const keys: string[] = [];
  for (const line of raw.split('\n')) {
    const match = /^([A-Za-z_][\w.-]*)\s*:/.exec(line);
    if (match) keys.push(match[1]);
  }
  return keys;
}

/**
 * 编辑结果的规整：统一行尾、去掉末尾空白；首尾的分隔行（--- 与 --- / ...）是 Front Matter 的结构，
 * 编辑时漏掉了就补上——否则保存后它不再是 Front Matter，会被读成分隔线加正文。全部删空返回空串（节点随之移除）。
 */
export function normalizeFrontMatter(value: string): string {
  let text = value.replace(/\r\n?/g, '\n').replace(/\s+$/, '');
  if (!text) return '';
  if (!/^---[ \t]*$/.test(text.split('\n')[0])) text = `---\n${text}`;
  const lines = text.split('\n');
  if (lines.length < 2 || !/^(?:---|\.\.\.)[ \t]*$/.test(lines[lines.length - 1])) text += '\n---';
  return text;
}

class FrontMatterNodeView implements NodeView {
  readonly dom: HTMLElement;
  private readonly toggle: HTMLButtonElement;
  private readonly summary: HTMLElement;
  private readonly source: HTMLPreElement;
  private readonly input: HTMLTextAreaElement;
  private readonly listeners = new AbortController();
  private readonly untrack: () => void;
  private node: ProseMirrorNode;
  /** 折叠是这张卡片自己的瞬时状态（不进文档）：仅在首次构造时按初始可编辑态设默认折叠，后续切换模式保持用户当前状态。 */
  private collapsed: boolean;
  private editable: boolean;
  private editing = false;
  private disposed = false;

  constructor(node: ProseMirrorNode, private readonly view: EditorView, private readonly getPos: () => number | undefined) {
    const document = view.dom.ownerDocument;
    this.node = node;
    this.editable = view.editable;
    this.collapsed = !view.editable;
    this.dom = document.createElement('section');
    this.dom.className = 'md-front-matter';
    this.dom.setAttribute('data-front-matter', '');
    this.dom.contentEditable = 'false';

    this.toggle = document.createElement('button');
    this.toggle.type = 'button';
    this.toggle.className = 'md-front-matter-toggle';
    this.toggle.title = t('md.frontMatterToggle');
    const chevron = document.createElement('span');
    chevron.className = 'md-front-matter-chevron';
    chevron.setAttribute('aria-hidden', 'true');
    const label = document.createElement('span');
    label.className = 'md-front-matter-label';
    label.textContent = t('md.frontMatterLabel');
    this.summary = document.createElement('span');
    this.summary.className = 'md-front-matter-summary';
    this.toggle.append(chevron, label, this.summary);
    // 按下不夺焦：正文里的选区保持原样
    this.toggle.addEventListener('mousedown', event => event.preventDefault(), { signal: this.listeners.signal });
    this.toggle.addEventListener('click', () => { this.collapsed = !this.collapsed; this.render(); }, { signal: this.listeners.signal });

    this.source = document.createElement('pre');
    this.source.className = 'md-front-matter-source';
    this.source.addEventListener('click', () => { if (this.view.editable) this.openEditor(); }, { signal: this.listeners.signal });
    this.source.addEventListener('keydown', event => {
      if (this.view.editable && (event.key === 'Enter' || event.key === ' ')) { event.preventDefault(); this.openEditor(); }
    }, { signal: this.listeners.signal });

    this.input = document.createElement('textarea');
    this.input.className = 'md-front-matter-input';
    this.input.spellcheck = false;
    this.input.setAttribute('aria-label', t('md.frontMatterInput'));
    this.input.addEventListener('input', () => this.autosize(), { signal: this.listeners.signal });
    this.input.addEventListener('keydown', event => this.onKey(event), { signal: this.listeners.signal });
    this.input.addEventListener('blur', event => {
      const next = event.relatedTarget as Node | null;
      // 焦点仍在卡片里（点到了卡片上的别处）不算离开
      if (!next || !this.dom.contains(next)) this.commit();
    }, { signal: this.listeners.signal });

    this.dom.append(this.toggle, this.source, this.input);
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

  /** 原文、摘要随节点走；正在编辑时文档里的原文被别处改了（撤销、外部重载），编辑框跟着换成新值。 */
  private sync(): void {
    const raw = String(this.node.attrs.raw ?? '');
    this.dom.setAttribute('data-raw', raw);
    if (this.source.textContent !== raw) this.source.textContent = raw;
    if (this.editing && this.input.value !== raw) this.input.value = raw;
    const keys = topLevelKeys(raw);
    const shown = keys.slice(0, 3).join(' · ') + (keys.length > 3 ? ' · …' : '');
    const text = tf('md.frontMatterItems', keys.length) + (shown ? ` · ${shown}` : '');
    if (this.summary.textContent !== text) this.summary.textContent = text;
    this.render();
  }

  /** 可编辑态由整篇视图决定（形态切换只改视图属性，不重建节点）：切只读时收起编辑框，保留当前折叠/展开状态避免顶偏正文。 */
  private syncEditable(editable: boolean): void {
    const was = this.editable;
    this.editable = editable;
    this.dom.dataset.editable = String(editable);
    this.source.tabIndex = editable ? 0 : -1;
    if (was !== editable && !editable && this.editing) this.closeEditor();
    this.render();
  }

  private render(): void {
    this.dom.dataset.collapsed = String(this.collapsed && !this.editing);
    this.toggle.setAttribute('aria-expanded', String(!this.collapsed && !this.editing));
    this.source.hidden = this.collapsed || this.editing;
    this.input.hidden = !this.editing;
    this.source.title = this.view.editable ? t('md.frontMatterEdit') : '';
  }

  private openEditor(): void {
    if (this.editing || this.disposed) return;
    this.editing = true;
    this.dom.classList.add('is-editing');
    this.input.value = String(this.node.attrs.raw ?? '');
    this.autosize();
    this.render();
    this.input.focus();
    this.input.setSelectionRange(0, 0);
  }

  /** 关闭编辑框（不提交）。 */
  private closeEditor(): void {
    if (!this.editing) return;
    this.editing = false;
    this.dom.classList.remove('is-editing');
    this.input.value = '';
    this.render();
  }

  private commit(): void {
    if (!this.editing) return;
    const raw = normalizeFrontMatter(this.input.value);
    this.closeEditor();
    const position = this.getPos();
    if (raw === String(this.node.attrs.raw ?? '') || !this.view.editable || typeof position !== 'number') return;
    const tr = this.view.state.tr;
    // 全部删空：移除元信息块。它已是文档里唯一的一块时留一个空段落接住光标；
    // 前后还有别的块时只移除它自己——不留空段落，否则保存后文件开头多出空行
    if (!raw) {
      const after = position + this.node.nodeSize;
      if (tr.doc.childCount <= 1) tr.replaceWith(position, after, schema.nodes.paragraph.create());
      else tr.delete(position, after);
      tr.setSelection(TextSelection.near(tr.doc.resolve(Math.min(tr.doc.content.size, position + 1))));
    } else tr.setNodeMarkup(position, undefined, { ...this.node.attrs, raw });
    // 每次提交自成一个撤销步
    this.view.dispatch(closeHistory(tr));
    this.view.focus();
  }

  private onKey(event: KeyboardEvent): void {
    if (event.isComposing) return;
    if (event.key === 'Escape') { event.preventDefault(); this.closeEditor(); this.view.focus(); return; }
    if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) { event.preventDefault(); this.commit(); }
  }

  /** 文本域高度随内容走（下限三行，上限见样式；超出后在框内滚动）。 */
  private autosize(): void {
    this.input.style.height = '0px';
    this.input.style.height = `${Math.max(this.input.scrollHeight, 54)}px`;
  }

  /** 卡片上的事件（折叠、编辑、按键）由卡片自己处理，不改动正文选区；撤销 / 重做 / 保存仍交还外层。 */
  stopEvent(event: Event): boolean {
    const target = event.target as Node | null;
    if (!this.dom.contains(target)) return false;
    if (event.type === 'keydown') {
      const keyEvent = event as KeyboardEvent;
      const key = keyEvent.key.toLowerCase();
      // 保存交还外层之前先提交编辑框里的最新值，否则序列化的是上一次的 attrs.raw
      if ((keyEvent.ctrlKey || keyEvent.metaKey) && key === 's') this.commit();
      return !((keyEvent.ctrlKey || keyEvent.metaKey) && (key === 'z' || key === 'y' || key === 's'));
    }
    return true;
  }

  /** 节点是原子：卡片里的 DOM 变化（折叠、编辑框）都不是文档内容的变化。 */
  ignoreMutation(mutation: { target: Node }): boolean { return this.dom.contains(mutation.target as Node | null); }

  destroy(): void {
    this.disposed = true;
    this.untrack();
    this.listeners.abort();
  }
}

export function createFrontMatterNodeView(): NodeViewConstructor {
  return (node, view, getPos) => new FrontMatterNodeView(node, view, getPos);
}
