import type { FindOptions } from '../common/ipc';
import { findAllIn } from '../common/findall';
import { FindBar, type FindRunResult } from '../text-view/findbar';
import { t, tf } from '../common/i18n';
import type { PDFDocumentProxy } from './engine';
import type { PdfTextLayerHandle } from './text-layer';

const PDF_TEXT_CACHE_PAGES = 8;
export const PDF_MATCH_LIMIT = 2_000;
const DEFAULT_PDF_FIND_OPTIONS: FindOptions = { caseSensitive: false, wholeWord: false, regex: false };

export interface PdfTextItemOffset {
  index: number;
  start: number;
  end: number;
}
export interface PdfPageTextIndex {
  pageNumber: number;
  text: string;
  offsets: readonly PdfTextItemOffset[];
  hasText: boolean;
}
export interface PdfTextMatch {
  pageNumber: number;
  start: number;
  end: number;
  firstItem: number;
  lastItem: number;
}
export interface PdfSearchState {
  total: number;
  counted: boolean;
  truncated: boolean;
  /** True only after every page was inspected and none contained usable text. */
  scanned: boolean;
  hasText: boolean;
  cancelled: boolean;
}
export interface PdfSearchStep {
  state: PdfSearchState;
  match: PdfTextMatch | null;
  index: number | null;
  range: Range | null;
}
export interface PdfSearchNavigator {
  readonly pageNumber: number;
  jumpTo(pageNumber: number): Promise<void>;
  whenTextLayerReady(pageNumber: number): Promise<PdfTextLayerHandle | null>;
}

/** Keep PDF.js item boundaries: a match may start in one span and end in another. */
export function buildPdfTextIndex(items: readonly string[], pageNumber = 1): PdfPageTextIndex {
  let text = '';
  const offsets: PdfTextItemOffset[] = [];
  items.forEach((value, index) => {
    const start = text.length;
    text += value;
    offsets.push({ index, start, end: text.length });
  });
  return { pageNumber, text, offsets, hasText: /\S/u.test(text) };
}

export function findPdfPageMatches(
  index: PdfPageTextIndex,
  needle: string,
  options: FindOptions = DEFAULT_PDF_FIND_OPTIONS,
): PdfTextMatch[] {
  if (!needle) return [];
  const matches: PdfTextMatch[] = [];
  for (const hit of findAllIn(index.text, needle, options)) {
    // A zero-width regexp has no selectable representation in a text layer.
    if (hit.from === hit.to) continue;
    let firstItem = -1;
    let lastItem = -1;
    for (const item of index.offsets) {
      if (item.end <= hit.from || item.start >= hit.to || item.end === item.start) continue;
      if (firstItem < 0) firstItem = item.index;
      lastItem = item.index;
      if (item.end >= hit.to) break;
    }
    if (firstItem >= 0) matches.push({
      pageNumber: index.pageNumber,
      start: hit.from,
      end: hit.to,
      firstItem,
      lastItem,
    });
  }
  return matches;
}

function textPoint(element: HTMLElement, offset: number): { node: Text; offset: number } | null {
  const walker = element.ownerDocument.createTreeWalker(element, 4 /* NodeFilter.SHOW_TEXT */);
  const nodes: Text[] = [];
  while (walker.nextNode()) nodes.push(walker.currentNode as Text);
  let remaining = Math.max(0, offset);
  for (const node of nodes) {
    if (remaining <= node.data.length) return { node, offset: remaining };
    remaining -= node.data.length;
  }
  const last = nodes[nodes.length - 1];
  return last ? { node: last, offset: last.data.length } : null;
}

/** Map global page offsets back to real Text nodes without modifying the PDF text layer. */
export function pdfRangeFromMatch(handle: PdfTextLayerHandle, match: PdfTextMatch): Range | null {
  const first = handle.textDivs[match.firstItem];
  const last = handle.textDivs[match.lastItem];
  if (!first || !last || !handle.element.contains(first) || !handle.element.contains(last)) return null;
  const startOffset = match.start;
  const endOffset = match.end;
  // Rebuild just the item offsets used by this handle. This also supports a
  // handle supplied by an embedder rather than by PdfSearch's own page index.
  let position = 0;
  let firstStart = 0;
  let lastStart = 0;
  for (let index = 0; index <= match.lastItem; index++) {
    const length = handle.textContentItemsStr[index]?.length ?? 0;
    if (index === match.firstItem) firstStart = position;
    if (index === match.lastItem) lastStart = position;
    position += length;
  }
  const start = textPoint(first, startOffset - firstStart);
  const end = textPoint(last, endOffset - lastStart);
  if (!start || !end) return null;
  const range = handle.element.ownerDocument.createRange();
  range.setStart(start.node, start.offset);
  range.setEnd(end.node, end.offset);
  return range;
}

function abortError(): Error {
  if (typeof DOMException === 'function') return new DOMException('PDF search aborted', 'AbortError');
  return Object.assign(new Error('PDF search aborted'), { name: 'AbortError' });
}
function isAbort(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError';
}
async function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) throw abortError();
  return new Promise<T>((resolve, reject) => {
    const abort = () => { cleanup(); reject(abortError()); };
    const cleanup = () => signal.removeEventListener('abort', abort);
    signal.addEventListener('abort', abort, { once: true });
    void promise.then(value => { cleanup(); resolve(value); }, error => { cleanup(); reject(error); });
  });
}

/** A small shared LRU for extracted text; PDF page proxies are always cleaned up. */
export class PdfPageTextCache {
  private readonly entries = new Map<number, PdfPageTextIndex>();
  private readonly pending = new Map<number, Promise<PdfPageTextIndex>>();
  private destroyed = false;
  constructor(private doc: PDFDocumentProxy, readonly capacity = PDF_TEXT_CACHE_PAGES) {
    if (!Number.isInteger(capacity) || capacity < 1) throw new Error('PDF text cache capacity must be positive');
  }
  get size(): number { return this.entries.size; }
  async get(pageNumber: number, signal: AbortSignal): Promise<PdfPageTextIndex> {
    if (this.destroyed || signal.aborted) throw abortError();
    const cached = this.entries.get(pageNumber);
    if (cached) {
      this.entries.delete(pageNumber);
      this.entries.set(pageNumber, cached);
      return cached;
    }
    let loading = this.pending.get(pageNumber);
    if (!loading) {
      loading = this.load(pageNumber).then(index => {
        if (!this.destroyed) {
          this.entries.set(pageNumber, index);
          while (this.entries.size > this.capacity) {
            const oldest = this.entries.keys().next().value as number | undefined;
            if (oldest === undefined) break;
            this.entries.delete(oldest);
          }
        }
        return index;
      });
      this.pending.set(pageNumber, loading);
      const clear = () => { if (this.pending.get(pageNumber) === loading) this.pending.delete(pageNumber); };
      void loading.then(clear, clear);
    }
    return abortable(loading, signal);
  }
  private async load(pageNumber: number): Promise<PdfPageTextIndex> {
    if (this.destroyed) throw abortError();
    const page = await this.doc.getPage(pageNumber);
    try {
      if (this.destroyed) throw abortError();
      const content = await page.getTextContent();
      const items = content.items.map(item => typeof (item as { str?: unknown }).str === 'string'
        ? (item as { str: string }).str : '');
      return buildPdfTextIndex(items, pageNumber);
    } finally {
      page.cleanup();
    }
  }
  clear(): void { this.entries.clear(); }
  destroy(): void { this.destroyed = true; this.clear(); }
}

interface Query { needle: string; options: FindOptions; key: string }
interface FullResult {
  matches: PdfTextMatch[];
  truncated: boolean;
  hasText: boolean;
  complete: boolean;
}

/** Sequential, lazy PDF search. Only extraction is cached; stale runs cannot move the selection. */
export class PdfSearch {
  readonly cache: PdfPageTextCache;
  private query: Query = { needle: '', options: DEFAULT_PDF_FIND_OPTIONS, key: '' };
  private full: FullResult | null = null;
  private current = -1;
  private lazyMatch: PdfTextMatch | null = null;
  private partialHasText = false;
  private operation: AbortController | null = null;
  private generation = 0;
  private destroyed = false;
  constructor(
    private doc: PDFDocumentProxy,
    private navigator: PdfSearchNavigator,
    readonly matchLimit = PDF_MATCH_LIMIT,
    cachePages = PDF_TEXT_CACHE_PAGES,
  ) {
    if (!Number.isInteger(matchLimit) || matchLimit < 1) throw new Error('PDF match limit must be positive');
    this.cache = new PdfPageTextCache(doc, cachePages);
  }

  cancel(): void {
    ++this.generation;
    this.operation?.abort();
    this.operation = null;
  }
  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.cancel();
    this.cache.destroy();
    this.full = null;
    this.lazyMatch = null;
  }

  private begin(needle: string, options: FindOptions): { query: Query; signal: AbortSignal; generation: number } {
    this.cancel();
    if (this.destroyed) return { query: this.query, signal: new AbortController().signal, generation: this.generation };
    const key = JSON.stringify([needle, options.caseSensitive, options.wholeWord, options.regex]);
    if (key !== this.query.key) {
      this.full = null;
      this.current = -1;
      this.lazyMatch = null;
      this.partialHasText = false;
      this.cache.clear();
    }
    const query = { needle, options: { ...options }, key }; this.query = query;
    const operation = new AbortController(); this.operation = operation;
    return { query, signal: operation.signal, generation: this.generation };
  }
  private emptyState(cancelled = false): PdfSearchState {
    return { total: this.full?.matches.length ?? 0, counted: Boolean(this.full), truncated: this.full?.truncated ?? false,
      scanned: Boolean(this.query.needle && this.full?.complete && !this.full.hasText), hasText: this.full?.hasText ?? this.partialHasText, cancelled };
  }
  private finish(operation: AbortController): void {
    if (this.operation === operation) this.operation = null;
  }

  async find(needle: string, options: FindOptions = DEFAULT_PDF_FIND_OPTIONS): Promise<PdfSearchState> {
    const { query, signal, generation } = this.begin(needle, options);
    const operation = this.operation;
    if (this.destroyed || !operation) return this.emptyState(true);
    try {
      if (!query.needle) {
        this.full = { matches: [], truncated: false, hasText: false, complete: true };
        return this.emptyState();
      }
      const matches: PdfTextMatch[] = [];
      let truncated = false;
      let hasText = false;
      for (let pageNumber = 1; pageNumber <= this.doc.numPages; pageNumber++) {
        const index = await this.cache.get(pageNumber, signal);
        hasText ||= index.hasText;
        const found = findPdfPageMatches(index, query.needle, query.options);
        const remaining = this.matchLimit - matches.length;
        if (found.length > remaining) {
          matches.push(...found.slice(0, Math.max(0, remaining)));
          truncated = true;
          break;
        }
        matches.push(...found);
      }
      if (signal.aborted || generation !== this.generation) return this.emptyState(true);
      this.partialHasText = hasText;
      // 同一查询的补计数不得抹掉步进刚确立的位置（查找条的输入防抖纯计数可能晚于回车步进完成）：
      // 懒步进命中的那一处换算成全量列表里的序号，下一次步进才接着往后走；对不上才回到未定位。
      const positioned = this.lazyMatch;
      const index = positioned
        ? matches.findIndex(match => match.pageNumber === positioned.pageNumber && match.start === positioned.start && match.end === positioned.end)
        : this.current;
      this.full = { matches, truncated, hasText, complete: !truncated };
      this.current = index >= 0 && index < matches.length ? index : -1;
      this.lazyMatch = null;
      return this.emptyState();
    } catch (error) {
      if (isAbort(error) || generation !== this.generation) return this.emptyState(true);
      throw error;
    } finally {
      if (operation) this.finish(operation);
    }
  }

  async step(
    needle: string,
    options: FindOptions = DEFAULT_PDF_FIND_OPTIONS,
    direction: 1 | -1 = 1,
  ): Promise<PdfSearchStep> {
    const { query, signal, generation } = this.begin(needle, options);
    const operation = this.operation;
    if (this.destroyed || !operation) return { state: this.emptyState(true), match: null, index: null, range: null };
    try {
      if (!query.needle) return { state: this.emptyState(), match: null, index: null, range: null };
      if (this.full) {
        const matches = this.full.matches;
        if (!matches.length) return { state: this.emptyState(), match: null, index: null, range: null };
        this.current = this.current < 0
          ? (direction === 1 ? 0 : matches.length - 1)
          : (this.current + direction + matches.length) % matches.length;
        const match = matches[this.current];
        const range = await this.reveal(match, signal);
        if (signal.aborted || generation !== this.generation) return { state: this.emptyState(true), match: null, index: null, range: null };
        return { state: this.emptyState(), match, index: this.current, range };
      }
      const match = await this.nextLazy(query, direction, signal);
      if (!match) {
        if (signal.aborted || generation !== this.generation) return { state: this.emptyState(true), match: null, index: null, range: null };
        this.full = { matches: [], truncated: false, hasText: this.partialHasText, complete: true };
        return { state: this.emptyState(), match: null, index: null, range: null };
      }
      const range = await this.reveal(match, signal);
      if (signal.aborted || generation !== this.generation) return { state: this.emptyState(true), match: null, index: null, range: null };
      this.lazyMatch = match;
      return { state: this.emptyState(), match, index: null, range };
    } catch (error) {
      if (isAbort(error) || generation !== this.generation) return { state: this.emptyState(true), match: null, index: null, range: null };
      throw error;
    } finally {
      if (operation) this.finish(operation);
    }
  }

  private async nextLazy(query: Query, direction: 1 | -1, signal: AbortSignal): Promise<PdfTextMatch | null> {
    const total = this.doc.numPages;
    if (total < 1) return null;
    const previous = this.lazyMatch;
    const initial = previous?.pageNumber ?? Math.max(1, Math.min(total, this.navigator.pageNumber || 1));
    let pageNumber = initial;
    for (let inspected = 0; inspected <= total; inspected++) {
      // With a previous match, the last pass revisits its page only for wraparound.
      if (inspected === total && !previous) break;
      const index = await this.cache.get(pageNumber, signal);
      this.partialHasText ||= index.hasText;
      const found = findPdfPageMatches(index, query.needle, query.options);
      let candidates = found;
      if (previous && pageNumber === previous.pageNumber && inspected === 0) {
        candidates = found.filter(match => direction === 1 ? match.start > previous.start : match.start < previous.start);
      }
      if (candidates.length) return direction === 1 ? candidates[0] : candidates[candidates.length - 1];
      if (inspected === total) break;
      pageNumber = ((pageNumber - 1 + direction + total) % total) + 1;
    }
    return null;
  }

  private async reveal(match: PdfTextMatch, signal: AbortSignal): Promise<Range | null> {
    if (this.navigator.pageNumber !== match.pageNumber) {
      await abortable(this.navigator.jumpTo(match.pageNumber), signal);
    }
    const handle = await abortable(this.navigator.whenTextLayerReady(match.pageNumber), signal);
    if (signal.aborted || !handle) return null;
    const range = pdfRangeFromMatch(handle, match);
    if (range) {
      const selection = handle.element.ownerDocument.getSelection();
      selection?.removeAllRanges();
      selection?.addRange(range);
      handle.textDivs[match.firstItem]?.scrollIntoView?.({ block: 'center', inline: 'nearest' });
    }
    return range;
  }

  async run(
    needle: string,
    options: FindOptions,
    direction: 1 | -1,
    _count: boolean,
    jump: boolean,
  ): Promise<FindRunResult & { state: PdfSearchState }> {
    if (!jump) {
      const state = await this.find(needle, options);
      return { hit: null, counts: { total: state.counted ? state.total : null, before: null }, state };
    }
    const result = await this.step(needle, options, direction);
    // 新查询的首次步进走懒路径（尚未全量计数）：落位后补一次计数，「第 i / N 处」才拿得到序号；
    // 补计数保留刚确立的位置（见 find）。被取消的步进不补。
    const state = !_count || result.state.counted || result.state.cancelled ? result.state : await this.find(needle, options);
    const index = result.index ?? this.currentIndex;
    return {
      hit: result.match ? { line: result.match.pageNumber, col: result.match.start + 1 } : null,
      counts: {
        total: state.counted ? state.total : null,
        before: result.match && index !== null ? index : null,
      },
      state,
    };
  }

  /** 全量计数里的当前位置；尚未计数或未定位时为 null。 */
  get currentIndex(): number | null {
    return this.full && this.current >= 0 ? this.current : null;
  }
}

/** FindBar adapter owned by PdfView; the search engine remains independently testable. */
export class PdfFindController {
  private readonly bar: FindBar;
  private readonly status: HTMLSpanElement;
  readonly search: PdfSearch;
  private destroyed = false;
  /** 同一文档的查找串行执行；关闭查找条后，排队中的旧请求不再执行。 */
  private tail: Promise<unknown> = Promise.resolve();
  private closed = 0;
  constructor(host: HTMLElement, doc: PDFDocumentProxy, navigator: PdfSearchNavigator) {
    this.search = new PdfSearch(doc, navigator);
    this.status = host.ownerDocument.createElement('span');
    this.status.className = 'fb-count pdf-find-status';
    this.status.setAttribute('role', 'status');
    this.status.hidden = true;
    this.bar = new FindBar({
      run: (needle, options, direction, count, jump) => this.enqueue(needle, options, direction, count, jump),
      onClosed: () => { ++this.closed; this.search.cancel(); this.status.hidden = true; },
    });
    this.bar.el.classList.add('pdf-find-bar');
    this.bar.el.append(this.status);
    host.prepend(this.bar.el);
  }
  /** 输入防抖的纯计数与回车步进相邻时，串行执行——纯计数不得取消进行中的步进。 */
  private enqueue(needle: string, options: FindOptions, direction: 1 | -1, count: boolean, jump: boolean): Promise<FindRunResult> {
    const epoch = this.closed;
    const task = async (): Promise<FindRunResult> => {
      if (this.destroyed || epoch !== this.closed) return { hit: null, counts: { total: null, before: null } };
      const result = await this.search.run(needle, options, direction, count, jump);
      this.showState(result.state);
      return result;
    };
    const pending = this.tail.then(task, task);
    this.tail = pending.catch(() => {});
    return pending;
  }
  get needle(): string { return this.bar.inputEl.value; }
  get visible(): boolean { return this.bar.visible; }
  show(seed = ''): void { if (!this.destroyed) this.bar.show(seed); }
  step(direction: 1 | -1): void {
    if (this.destroyed) return;
    if (!this.bar.visible) this.show();
    else if (direction === 1) this.bar.stepNext();
    else this.bar.stepPrev();
  }
  private showState(state: PdfSearchState): void {
    if (state.cancelled || this.destroyed) return;
    this.status.hidden = !(state.scanned || state.truncated);
    this.status.textContent = state.scanned
      ? t('pdf.searchNoText')
      : state.truncated
        ? tf('pdf.searchTruncated', this.search.matchLimit)
        : '';
  }
  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.search.destroy();
    this.bar.hide();
    this.bar.el.remove();
  }
}
