import type { Node as MarkdownDocument } from 'prosemirror-model';
import { TextSelection } from 'prosemirror-state';
import type { EditorView } from 'prosemirror-view';
import { FindBar } from '../../text-view/findbar';
import { findAllIn } from '../../common/findall';
import type { FindRunResult } from '../../text-view/findbar';
import type { FindOptions } from '../../common/ipc';
export { applyChapterEdit, buildChapterTree, planChapterMerge, planChapterSplit } from '../chapters';

export interface MarkdownHeading {
  readonly level: number;
  readonly text: string;
  readonly id: string;
  readonly position: number;
  /** 文档直接子节点中的序号：顶层标题的 DOM 可按它在 view.dom.children 里的位置直达（嵌在列表 / 引用里的标题为 -1）。 */
  readonly topLevelIndex: number;
}

// PM 文档不可变：同一份文档的标题表只算一次。标题提取要遍历整篇文档，而调用方很多
// （状态栏位置格与大纲当前项在每个滚动帧读取；侧栏大纲、链接锚点跳转也读），
// 不缓存时大文档每次滚动都要把全文走一遍（真机 profile）。
const headingCache = new WeakMap<MarkdownDocument, readonly MarkdownHeading[]>();

type SubtreeHeading = { level: number; text: string; node: MarkdownDocument; offset: number };

/** 子树里的标题（offset 相对该子树起点）。PM 节点不可变、未改动的子树在事务后保持同一对象，
 *  因此每次编辑只需重扫真正变过的那几棵子树，而不是整篇。 */
const subtreeCache = new WeakMap<MarkdownDocument, readonly SubtreeHeading[]>();
const HEADING_ID_STRIP = /[^\p{L}\p{N}_\s-]/gu, HEADING_ID_SPACES = /\s+/g;
/** 标题节点 → 锚点 id 的前缀：小写、去掉字母数字与下划线连字符以外的字符、空白折成连字符。按节点缓存，读到 id 才算。 */
const idBases = new WeakMap<MarkdownDocument, string>();
function headingIdBase(node: MarkdownDocument): string {
  let base = idBases.get(node);
  if (base === undefined) {
    base = node.textContent.trim().toLowerCase().replace(HEADING_ID_STRIP, '').trim().replace(HEADING_ID_SPACES, '-') || 'heading';
    idBases.set(node, base);
  }
  return base;
}
function scanSubtree(node: MarkdownDocument): readonly SubtreeHeading[] {
  const cached = subtreeCache.get(node);
  if (cached) return cached;
  const out: SubtreeHeading[] = [];
  if (node.type.name === 'heading') {
    const text = node.textContent.trim();
    if (text) out.push({ level: Number(node.attrs.level), text, node, offset: 0 });
  } else {
    node.forEach((child, offset) => {
      for (const h of scanSubtree(child)) out.push({ ...h, offset: offset + 1 + h.offset });
    });
  }
  subtreeCache.set(node, out);
  return out;
}

/** 每个顶层块里有哪些标题（没有标题的块是空数组），按文档对象缓存。下一次文档变化时，没动过的前缀与后缀块原样搬用，
 *  只重扫中间变过的块：PM 节点不可变，按身份就对得出来。 */
const blocksCache = new WeakMap<MarkdownDocument, readonly (readonly SubtreeHeading[])[]>();
let lastDoc: MarkdownDocument | undefined;

/** 一份文档的 id 解析表：已算出的 id 是标题序号的前缀段——同名标题的序号后缀取决于它前面所有标题，读到第 k 个时把 0..k 一次算齐 */
type IdTable = { sources: readonly SubtreeHeading[]; resolved: string[]; used: Set<string> };
function tableId(table: IdTable, index: number): string {
  for (let k = table.resolved.length; k <= index; k++) {
    const base = headingIdBase(table.sources[k]!.node);
    let id = base;
    for (let suffix = 1; table.used.has(id); suffix++) id = `${base}-${suffix}`;
    table.used.add(id);
    table.resolved.push(id);
  }
  return table.resolved[index]!;
}

/** 标题条目。id 用到才算：带 Unicode 属性的正则按标题数花时间（标题上万的文档每次文档变化都是上百毫秒），
 *  而状态栏位置、大纲与锚点换算只用得到序号和位置；真正读 id 的只有页内锚点跳转这类低频入口。 */
class HeadingEntry implements MarkdownHeading {
  constructor(readonly level: number, readonly text: string, readonly position: number, readonly topLevelIndex: number, private readonly at: number, private readonly table: IdTable) {}
  get id(): string { return tableId(this.table, this.at); }
}

export function markdownHeadings(doc: MarkdownDocument): readonly MarkdownHeading[] {
  const cached = headingCache.get(doc);
  if (cached) return cached;
  const count = doc.childCount;
  const perBlock: (readonly SubtreeHeading[])[] = new Array(count);
  const previous = lastDoc;
  let start = 0, end = count;
  if (previous && previous !== doc) {
    const old = blocksCache.get(previous), before = previous.childCount;
    if (old) {
      while (start < before && start < count && previous.child(start) === doc.child(start)) start++;
      let suffix = 0;
      while (suffix < before - start && suffix < count - start && previous.child(before - 1 - suffix) === doc.child(count - 1 - suffix)) suffix++;
      for (let i = 0; i < start; i++) perBlock[i] = old[i]!;
      for (let i = 0; i < suffix; i++) perBlock[count - 1 - i] = old[before - 1 - i]!;
      end = count - suffix;
    }
  }
  for (let i = start; i < end; i++) perBlock[i] = scanSubtree(doc.child(i));
  blocksCache.set(doc, perBlock);
  lastDoc = doc;
  // 条目按需创建：状态栏位置与锚点换算每个事务都来读这张表，但只用到长度与各标题所在的块。标题上万的文档
  // 每次文档变化都建一遍全部条目，就是每敲一个字几万个对象；条目本身等真有人按下标取时再建。
  const sources: SubtreeHeading[] = [], positions: number[] = [], topLevel: number[] = [];
  for (let index = 0, offset = 0; index < count; index++) {
    const block = doc.child(index), found = perBlock[index]!;
    for (const h of found) {
      sources.push(h);
      positions.push(offset + h.offset);
      // 顶层序号只给文档的直接子节点（嵌在列表 / 引用里的标题为 -1）
      topLevel.push(h.node === block ? index : -1);
    }
    offset += block.nodeSize;
  }
  const table: IdTable = { sources, resolved: [], used: new Set() };
  // 底层数组先用 null 占满：数组方法对「空位」不做读取，占位条目必须都是实在的元素
  const entries: (MarkdownHeading | null)[] = new Array<MarkdownHeading | null>(sources.length).fill(null);
  const list = new Proxy(entries, {
    get(target, key, receiver) {
      if (typeof key === 'string') {
        const at = Number(key);
        if (Number.isInteger(at) && String(at) === key && at >= 0 && at < target.length && target[at] === null) {
          target[at] = new HeadingEntry(sources[at]!.level, sources[at]!.text, positions[at]!, topLevel[at]!, at, table);
        }
      }
      const value = Reflect.get(target, key, receiver);
      // 数组方法要以代理为 this：方法里的下标访问才会经过这里
      return typeof value === 'function' ? value.bind(receiver) : value;
    },
  }) as readonly MarkdownHeading[];
  headingCache.set(doc, list);
  return list;
}

export { sourceHeadings } from './markdown-parser';

interface MarkdownMatch { from: number; to: number; block: number; column: number }

export function* findMarkdownText(doc: MarkdownDocument, needle: string, opts: FindOptions): IterableIterator<MarkdownMatch> {
  if (!needle) return;
  // 先校验表达式，避免空文档吞掉非法正则错误。
  findAllIn('', needle, opts);
  yield* scan(doc, -1, { block: 0 });

  function* scan(node: MarkdownDocument, position: number, cursor: { block: number }): IterableIterator<MarkdownMatch> {
    if (node.isTextblock) {
      const block = ++cursor.block;
      // Every non-text node occupies one or more PM positions, even when it has no searchable text.
      let text = '';
      node.forEach(child => {
        text += child.isText ? child.text ?? '' : child.type.name === 'hard_break' ? '\n' : '\ufffc'.repeat(child.nodeSize);
      });
      for (const match of findAllIn(text, needle, opts)) {
        if (match.to === match.from) continue;
        if (text.slice(match.from, match.to).includes('\ufffc')) continue;
        const from = position + 1 + match.from;
        yield { from, to: position + 1 + match.to, block, column: match.col };
      }
      return;
    }
    if (node.type.name === 'callout') {
      const title = String(node.attrs.title ?? '');
      if (title) {
        const block = ++cursor.block;
        for (const match of findAllIn(title, needle, opts)) {
          if (match.to === match.from) continue;
          // 提示块自定义标题存于节点属性，无独立文本偏移：落点指向块首，由跳转侧用 TextSelection.near 安全定位。
          yield { from: position + 1, to: position + 1, block, column: match.col };
        }
      }
    }
    let offset = position + 1;
    for (let i = 0; i < node.childCount; i++) {
      const child = node.child(i);
      yield* scan(child, offset, cursor);
      offset += child.nodeSize;
    }
  }
}

export interface MarkdownFindOptions {
  /** 跳转前先把目标位置呈现出来（视口窗口：命中在窗口外时先换窗，再设选区与滚动）。 */
  reveal?(position: number): void;
}

export class MarkdownFind {
  private readonly bar: FindBar;
  /** 当前命中：文档位置，以及同一位置上的第几处（提示块标题的多个命中落在同一个零宽位置，靠它区分先后）。 */
  private current = -1;
  private currentColumn = 0;
  private query = '';
  private indexedDoc?: MarkdownDocument;

  constructor(private readonly view: EditorView, host: HTMLElement, onRequestReplace?: () => void, private readonly options: MarkdownFindOptions = {}) {
    this.bar = new FindBar({
      run: async (needle, opts, direction, _count, jump) => this.run(needle, opts, direction, jump),
      onRequestReplace,
    });
    host.prepend(this.bar.el);
  }

  get needle(): string { return this.bar.inputEl.value; }
  show(seed = ''): void { this.bar.show(seed); }
  step(direction: 1 | -1): void {
    if (!this.bar.visible) this.show();
    else if (direction === 1) this.bar.stepNext();
    else this.bar.stepPrev();
  }
  destroy(): void { this.bar.hide(); this.bar.el.remove(); }

  private run(needle: string, options: FindOptions, direction: 1 | -1, jump: boolean): FindRunResult {
    const { state } = this.view;
    const query = JSON.stringify([needle, options]);
    if (query !== this.query || this.indexedDoc !== state.doc) {
      this.query = query;
      this.indexedDoc = state.doc;
      this.current = -1;
      this.currentColumn = 0;
    }
    let first: MarkdownMatch | undefined;
    let last: MarkdownMatch | undefined;
    let chosen: MarkdownMatch | undefined;
    let total = 0;
    let before = 0;
    for (const match of findMarkdownText(state.doc, needle, options)) {
      first ??= match;
      last = match;
      const after = match.from > this.current || (match.from === this.current && match.column > this.currentColumn);
      const beforeCurrent = match.from < this.current || (match.from === this.current && match.column < this.currentColumn);
      if (direction === 1 ? !chosen && after : this.current < 0 || beforeCurrent) {
        chosen = match;
        before = total;
      }
      total++;
    }
    if (!chosen) {
      chosen = direction === 1 ? first : last;
      before = direction === 1 ? 0 : total - 1;
    }
    if (jump && chosen) {
      this.current = chosen.from;
      this.currentColumn = chosen.column;
      // 命中在视口窗口外：先换窗把命中处呈现出来，再设选区——选区落进占位上会被浏览器丢掉。
      // 换窗会派发事务，选区事务必须从换窗之后的最新状态建（换窗不改文档，命中位置不变）。
      this.options.reveal?.(chosen.from);
      this.options.reveal?.(chosen.to);
      const current = this.view.state;
      const selection = chosen.from === chosen.to
        ? TextSelection.near(current.doc.resolve(chosen.from), 1)
        : TextSelection.create(current.doc, chosen.from, chosen.to);
      this.view.dispatch(current.tr.setSelection(selection).scrollIntoView());
    }
    return { hit: chosen ? { line: chosen.block, col: chosen.column } : null, counts: { total, before: chosen ? before : null } };
  }
}
