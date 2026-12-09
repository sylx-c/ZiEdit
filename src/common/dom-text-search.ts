import type { FindOptions } from './ipc';
import { findAllIn } from './findall';

export const DEFAULT_DOM_TEXT_MATCH_LIMIT = 2_000;
export const DEFAULT_DOM_FIND_OPTIONS: FindOptions = { caseSensitive: false, wholeWord: false, regex: false };

export interface DomTextOffset {
  node: Text;
  start: number;
  end: number;
  blockBoundary: boolean;
}
export interface DomTextIndex {
  root: HTMLElement;
  text: string;
  offsets: DomTextOffset[];
}
export interface DomTextMatch { start: number; end: number }
export interface DomTextSearchResult {
  matches: DomTextMatch[];
  truncated: boolean;
  hasText: boolean;
}
export interface DomTextSearchStep extends DomTextSearchResult {
  match: DomTextMatch;
  index: number;
  range: Range | null;
}

const BLOCKS = 'p,h1,h2,h3,h4,h5,h6,li,pre,blockquote,td,th,section,article,header,footer';

/** 一次性建立 TreeWalker 偏移表。块间补一个可搜索换行，但不伪造对应 DOM 文本节点。 */
export function buildDomTextIndex(root: HTMLElement): DomTextIndex {
  const offsets: DomTextOffset[] = [];
  const walker = root.ownerDocument.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  let text = '';
  let previousBlock: Element | null = null;
  let boundary = false;
  while (walker.nextNode()) {
    const node = walker.currentNode as Text;
    if (!node.data || node.parentElement?.closest('script,style,noscript,[data-dom-text-highlights]')) continue;
    const block = node.parentElement?.closest(BLOCKS) ?? null;
    boundary = Boolean(previousBlock && block !== previousBlock);
    if (boundary && text && !text.endsWith('\n')) text += '\n';
    previousBlock = block;
    const start = text.length;
    text += node.data;
    offsets.push({ node, start, end: text.length, blockBoundary: boundary });
  }
  return { root, text, offsets };
}

/** 把全局偏移（可跨 inline/块）映射回原始 Text 节点，不包裹、不拆分文档 DOM。 */
export function rangeFromTextOffsets(
  offsets: readonly Pick<DomTextOffset, 'node' | 'start' | 'end'>[],
  match: DomTextMatch,
  doc: Document,
): Range | null {
  let first: Pick<DomTextOffset, 'node' | 'start' | 'end'> | undefined;
  let last: typeof first;
  for (const offset of offsets) {
    if (offset.end <= match.start || offset.start >= match.end || offset.node.length === 0) continue;
    first ??= offset;
    last = offset;
    if (offset.end >= match.end) break;
  }
  if (!first || !last) return null;
  const range = doc.createRange();
  range.setStart(first.node, Math.max(0, Math.min(first.node.length, match.start - first.start)));
  range.setEnd(last.node, Math.max(0, Math.min(last.node.length, match.end - last.start)));
  return range;
}

/**
 * Range 几何覆盖层。host 可以是缩放容器外的滚动面；scroll offset 会把视口坐标
 * 换回内容坐标。只新增独立覆盖层，不改写被搜索文档。
 */
export class RangeHighlightLayer {
  readonly element: HTMLDivElement;
  private range: Range | null = null;
  private currentClass = '';
  constructor(private host: HTMLElement) {
    this.element = host.ownerDocument.createElement('div');
    this.element.className = 'dom-text-search-highlights';
    this.element.dataset.domTextHighlights = '';
    this.element.setAttribute('aria-hidden', 'true');
    // 自含基础几何/视觉样式，调用方无需把覆盖层样式耦合进具体文档 CSS。
    // host 由调用方提供定位上下文；这里不改 host 或被搜索正文的样式/DOM。
    this.element.style.cssText = 'position:absolute;left:0;top:0;pointer-events:none;z-index:4;overflow:visible';
    host.append(this.element);
  }
  show(range: Range, kind = ''): void {
    this.clear();
    this.range = range.cloneRange();
    this.currentClass = kind;
    this.paint();
  }
  refresh(): void { if (this.range) this.paint(); }
  clear(): void {
    this.range = null;
    this.currentClass = '';
    this.element.replaceChildren();
  }
  destroy(): void { this.clear(); this.element.remove(); }
  private paint(): void {
    if (!this.range) return;
    this.element.replaceChildren();
    const hostRect = this.host.getBoundingClientRect();
    const cssWidth = this.host.clientWidth || hostRect.width || 1;
    const cssHeight = this.host.clientHeight || hostRect.height || 1;
    const sx = hostRect.width / cssWidth || 1;
    const sy = hostRect.height / cssHeight || 1;
    this.element.style.width = `${Math.max(this.host.scrollWidth, this.host.clientWidth)}px`;
    this.element.style.height = `${Math.max(this.host.scrollHeight, this.host.clientHeight)}px`;
    const doc = this.host.ownerDocument;
    for (const rect of Array.from(this.range.getClientRects())) {
      if (!(rect.width || rect.height)) continue;
      const mark = doc.createElement('div');
      mark.className = `dom-text-search-highlight${this.currentClass ? ` ${this.currentClass}` : ''}`;
      mark.style.position = 'absolute';
      mark.style.pointerEvents = 'none';
      mark.style.borderRadius = '2px';
      mark.style.background = this.currentClass === 'is-current' ? 'rgba(255, 138, 0, .48)' : 'rgba(255, 213, 79, .38)';
      mark.style.left = `${(rect.left - hostRect.left) / sx + this.host.scrollLeft}px`;
      mark.style.top = `${(rect.top - hostRect.top) / sy + this.host.scrollTop}px`;
      mark.style.width = `${rect.width / sx}px`;
      mark.style.height = `${rect.height / sy}px`;
      this.element.append(mark);
    }
  }
}

/** 可复用的只读 DOM 查找状态机：查询变化归零，步进环绕，缩放仅 refresh 几何。 */
export class DomTextSearch {
  readonly index: DomTextIndex;
  readonly highlights: RangeHighlightLayer;
  private matches: DomTextMatch[] = [];
  private current = -1;
  private truncated = false;
  private hasText = false;
  private key = '';
  private destroyed = false;
  constructor(root: HTMLElement, highlightHost: HTMLElement = root, private matchLimit = DEFAULT_DOM_TEXT_MATCH_LIMIT) {
    this.index = buildDomTextIndex(root);
    this.highlights = new RangeHighlightLayer(highlightHost);
  }
  find(needle: string, opts: FindOptions = DEFAULT_DOM_FIND_OPTIONS): DomTextSearchResult {
    if (this.destroyed) return { matches: [], truncated: false, hasText: false };
    this.highlights.clear();
    this.current = -1;
    this.key = `${needle}\0${opts.caseSensitive}/${opts.wholeWord}/${opts.regex}`;
    // 只取到上限 + 1 条：整篇长文本里搜常见字会命中成千上万条，全量收集会卡住界面（每次按键同步执行）
    const found = findAllIn(this.index.text, needle, opts, this.matchLimit + 1);
    this.truncated = found.length > this.matchLimit;
    this.matches = found.slice(0, this.matchLimit).map(({ from, to }) => ({ start: from, end: to }));
    this.hasText = /\S/u.test(this.index.text);
    return this.result();
  }
  step(dir: 1 | -1): DomTextSearchStep | null {
    if (this.destroyed || !this.matches.length) return null;
    this.current = this.current < 0
      ? (dir === 1 ? 0 : this.matches.length - 1)
      : (this.current + dir + this.matches.length) % this.matches.length;
    const match = this.matches[this.current]!;
    const range = rangeFromTextOffsets(this.index.offsets, match, this.index.root.ownerDocument);
    if (range) this.highlights.show(range, 'is-current');
    return { ...this.result(), match, index: this.current, range };
  }
  refreshGeometry(): void { if (!this.destroyed) this.highlights.refresh(); }
  clear(): void { this.current = -1; this.highlights.clear(); }
  destroy(): void { if (this.destroyed) return; this.destroyed = true; this.matches = []; this.highlights.destroy(); }
  get queryKey(): string { return this.key; }
  private result(): DomTextSearchResult {
    return { matches: [...this.matches], truncated: this.truncated, hasText: this.hasText };
  }
}
