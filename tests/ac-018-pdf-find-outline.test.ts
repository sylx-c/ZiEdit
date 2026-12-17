// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { flattenPdfOutline, loadPdfOutline, resolvePdfDestination } from '../src/pdf-view/outline';
import { PdfFindController, PdfSearch, buildPdfTextIndex, findPdfPageMatches, PDF_MATCH_LIMIT } from '../src/pdf-view/find';
import { t, tf } from '../src/common/i18n';
import type { PdfTextLayerHandle } from '../src/pdf-view/text-layer';
import type { PDFDocumentProxy } from '../src/pdf-view/engine';
import { FIND_COUNT_DEBOUNCE_MS } from '../src/text-view/findbar';

const options = { caseSensitive: false, wholeWord: false, regex: false };

type OutlineItem = { title?: string; url?: string | null; dest?: unknown; items?: OutlineItem[] };

/** A three-page document: two text pages with a match spanning items, then a scanned page. */
function searchFixture(pages: string[][], matchLimit = PDF_MATCH_LIMIT) {
  const doc = {
    numPages: pages.length,
    getPage: vi.fn(async (n: number) => ({
      getViewport: () => ({ width: 100, height: 200 }),
      getTextContent: async () => ({ items: pages[n - 1]!.map(str => ({ str, width: 1, height: 1, transform: [1, 0, 0, 1, 0, 0], hasEOL: false })) }),
      cleanup: () => {},
    })),
  } as unknown as PDFDocumentProxy;
  const visited: number[] = [];
  const navigator = {
    get pageNumber() { return visited.at(-1) ?? 1; },
    jumpTo: vi.fn(async (n: number) => { visited.push(n); }),
    whenTextLayerReady: vi.fn(async (n: number) => {
      const element = document.createElement('div');
      const textDivs = pages[n - 1]!.map(text => { const span = document.createElement('span'); span.textContent = text; element.append(span); return span; });
      return { element, textDivs, textContentItemsStr: pages[n - 1]! } as PdfTextLayerHandle;
    }),
  };
  const search = new PdfSearch(doc, navigator, matchLimit, 8);
  return { search, navigator, visited };
}

afterEach(() => vi.clearAllMocks());

function doc(outline: OutlineItem[], named: Record<string, unknown[]> = {}) {
  return {
    numPages: 3,
    getOutline: vi.fn(async () => outline),
    getDestination: vi.fn(async (name: string) => named[name] ?? null),
    getPageIndex: vi.fn(async (ref: { num: number }) => ref.num - 1),
  } as unknown as Parameters<typeof loadPdfOutline>[0];
}

afterEach(() => vi.clearAllMocks());

describe('resolvePdfDestination', () => {
  it('resolves numeric, reference and named page targets to one-based pages', async () => {
    const pdf = doc([], { appendix: [{ num: 3, gen: 0 }, 'XYZ'], second: [{ num: 2, gen: 0 }, 'XYZ'] });
    expect(await resolvePdfDestination(pdf, [1, 'XYZ'])).toBe(2);
    expect(await resolvePdfDestination(pdf, [{ num: 2, gen: 0 }, 'XYZ'])).toBe(2);
    expect(await resolvePdfDestination(pdf, 'appendix')).toBe(3);
    expect(await resolvePdfDestination(pdf, 'second')).toBe(2);
  });

  it('rejects out-of-range, malformed and external targets instead of guessing', async () => {
    const pdf = doc([]);
    expect(await resolvePdfDestination(pdf, [3, 'XYZ'])).toBeNull();
    expect(await resolvePdfDestination(pdf, [{ num: 9, gen: 0 }])).toBeNull();
    expect(await resolvePdfDestination(pdf, 'missing')).toBeNull();
    expect(await resolvePdfDestination(pdf, null)).toBeNull();
    expect(await resolvePdfDestination(pdf, 'https://example.com')).toBeNull();
  });
});

describe('loadPdfOutline', () => {
  it('keeps the full hierarchy and marks unreachable rows without dropping them', async () => {
    const tree = await loadPdfOutline(doc([
      { title: 'Chapter', dest: [0], items: [{ title: 'Section', dest: [1] }] },
      { title: 'Link', url: 'https://example.com', dest: null, items: [] },
      { title: 'Broken', dest: [42], items: [] },
    ]));
    expect(tree.map(node => [node.title, node.pageNumber, node.kind])).toEqual([
      ['Chapter', 1, 'page'], ['Link', null, 'external'], ['Broken', null, 'invalid'],
    ]);
    expect(tree[0]!.children[0]).toMatchObject({ title: 'Section', pageNumber: 2, level: 2 });
  });

  it('flattens in document order and disables only non-navigable rows', async () => {
    const rows = flattenPdfOutline([
      { title: 'A', level: 1, pageNumber: 1, kind: 'page', children: [
        { title: 'A.1', level: 2, pageNumber: 2, kind: 'page', children: [] },
        { title: 'A.2', level: 2, pageNumber: null, kind: 'invalid', children: [] },
      ] },
    ]);
    expect(rows.map(row => [row.name, row.level, row.enabled])).toEqual([['A', 1, true], ['A.1', 2, true], ['A.2', 2, false]]);
  });
});

describe('PdfSearch', () => {
  it('finds a match spanning two text items and waits for the target page before selecting it', async () => {
    const { search, navigator } = searchFixture([['read', 'er'], ['nothing here'], ['']]);
    const step = await search.step('reader', options, 1);
    expect(step.match).toMatchObject({ pageNumber: 1, firstItem: 0, lastItem: 1 });
    expect(step.range?.toString()).toBe('reader');
    expect(navigator.whenTextLayerReady).toHaveBeenCalledWith(1);
  });

  it('steps forward and backward across pages and wraps around', async () => {
    const { search } = searchFixture([['alpha'], ['beta'], ['alpha']]);
    expect((await search.step('alpha', options, 1)).match?.pageNumber).toBe(1);
    expect((await search.step('alpha', options, 1)).match?.pageNumber).toBe(3);
    expect((await search.step('alpha', options, 1)).match?.pageNumber).toBe(1);
    expect((await search.step('alpha', options, -1)).match?.pageNumber).toBe(3);
  });

  it('reports a scanned document as having no text rather than zero matches', async () => {
    const { search } = searchFixture([[''], ['']]);
    const state = await search.find('anything', options);
    expect(state).toMatchObject({ scanned: true, hasText: false, total: 0, counted: true });
  });

  it('keeps only a bounded number of matches and says so', async () => {
    const { search } = searchFixture([['ab ab ab ab']], 3);
    const state = await search.find('ab', options);
    expect(state.total).toBe(3);
    expect(state.truncated).toBe(true);
    expect(findPdfPageMatches(buildPdfTextIndex(['ab ab ab ab']), 'ab')).toHaveLength(4);
  });

  it('ignores a stale run that finishes after the query changed', async () => {
    const { search, navigator } = searchFixture([['alpha'], ['beta'], ['gamma']]);
    const slow = search.step('gamma', options, 1);
    const fast = await search.step('alpha', options, 1);
    expect(fast.match?.pageNumber).toBe(1);
    // 过期的那一轮自己必须落空：不跳页、不留下命中、不占用当前位置
    const stale = await slow;
    expect(stale.match).toBeNull();
    expect(stale.state.cancelled).toBe(true);
    expect(navigator.jumpTo).not.toHaveBeenCalledWith(3);
    expect(search.currentIndex).toBeNull();
    expect((await search.step('alpha', options, 1)).match?.pageNumber).toBe(1);
  });

  it('keeps the position a lazy step established when the full count lands afterwards', async () => {
    const { search } = searchFixture([['alpha'], ['beta'], ['alpha']]);
    expect((await search.step('alpha', options, 1)).index).toBeNull(); // 懒步进：尚未全量计数
    expect((await search.find('alpha', options)).total).toBe(2);
    expect(search.currentIndex).toBe(0);
    expect((await search.step('alpha', options, 1)).index).toBe(1); // 接着往后走，而不是回到第 1 处
  });

  it('reports the ordinal on the first step of a new query by completing the count after it lands', async () => {
    const { search } = searchFixture([['alpha'], ['beta'], ['alpha']]);
    expect((await search.run('alpha', options, 1, true, true)).counts).toEqual({ total: 2, before: 0 });
    expect((await search.run('alpha', options, 1, false, true)).counts).toEqual({ total: 2, before: 1 });
  });
});

describe('PdfFindController（输入防抖与回车相邻，2026-11-24 原生门禁 formats 实测暴露）', () => {
  function controllerFixture(pages: string[][]) {
    const doc = {
      numPages: pages.length,
      getPage: vi.fn(async (n: number) => ({
        getViewport: () => ({ width: 100, height: 200 }),
        getTextContent: async () => ({ items: pages[n - 1]!.map(str => ({ str, width: 1, height: 1, transform: [1, 0, 0, 1, 0, 0], hasEOL: false })) }),
        cleanup: () => {},
      })),
    } as unknown as PDFDocumentProxy;
    let current = 1;
    const navigator = {
      get pageNumber() { return current; },
      jumpTo: vi.fn(async (n: number) => { current = n; }),
      whenTextLayerReady: vi.fn(async (n: number) => {
        const element = document.createElement('div');
        const textDivs = pages[n - 1]!.map(text => { const span = document.createElement('span'); span.textContent = text; element.append(span); return span; });
        document.body.append(element); // 选区只能落在文档内的节点上
        return { element, textDivs, textContentItemsStr: pages[n - 1]! } as PdfTextLayerHandle;
      }),
    };
    const host = document.createElement('div'); document.body.append(host);
    const controller = new PdfFindController(host, doc, navigator);
    controller.show();
    return { controller, host, navigator };
  }
  const countText = (host: HTMLElement) => host.querySelector('.pdf-find-bar .fb-count:not(.pdf-find-status)')!.textContent;
  const type = (host: HTMLElement, text: string) => {
    const input = host.querySelector<HTMLInputElement>('.pdf-find-bar .tv-bar-input')!;
    input.value = text; input.dispatchEvent(new Event('input', { bubbles: true }));
  };
  afterEach(() => { document.body.innerHTML = ''; vi.useRealTimers(); });

  it('输入后立即步进：显示「第 1 / 2 处」，迟到的不跳转计数不覆盖；再次步进前进到第 2 处', async () => {
    const { controller, host } = controllerFixture([['reader-marker alpha'], ['nothing'], ['reader-marker gamma']]);
    vi.useFakeTimers();
    type(host, 'reader-marker');
    void controller.step(1); // 防抖计数尚未触发
    await vi.waitFor(() => expect(countText(host)).toBe(tf('fb.count', 1, 2)), { timeout: 3000 });
    // 前进到计数防抖点，让迟到的纯计数完成。
    await vi.advanceTimersByTimeAsync(FIND_COUNT_DEBOUNCE_MS);
    expect(countText(host)).toBe(tf('fb.count', 1, 2));
    void controller.step(1);
    await vi.waitFor(() => expect(countText(host)).toBe(tf('fb.count', 2, 2)), { timeout: 3000 });
    expect(host.textContent).not.toContain(t('tv.notFoundBar'));
    controller.destroy();
  });

  it('防抖的纯计数不取消进行中的步进', async () => {
    const { controller, host, navigator } = controllerFixture([['reader-marker alpha'], ['nothing'], ['reader-marker gamma']]);
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const ready = navigator.whenTextLayerReady.getMockImplementation()!;
    navigator.whenTextLayerReady.mockImplementationOnce(async (n: number) => { await gate; return ready(n); });
    vi.useFakeTimers();
    type(host, 'reader-marker');
    void controller.step(1);
    // 纯计数在受门控的步进之后入队。
    await vi.advanceTimersByTimeAsync(FIND_COUNT_DEBOUNCE_MS);
    release();
    await vi.waitFor(() => expect(countText(host)).toBe(tf('fb.count', 1, 2)), { timeout: 3000 });
    expect(getSelection(), '步进落位需要窗口选区').toBeTruthy(); // 步进没有被纯计数取消，落位成功
    expect(getSelection()!.toString()).toBe('reader-marker');
    expect(host.textContent).not.toContain(t('tv.notFoundBar'));
    controller.destroy();
  });
});