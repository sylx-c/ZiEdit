// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildDomTextIndex, DomTextSearch, rangeFromTextOffsets } from '../src/common/dom-text-search';
import { findAllIn } from '../src/common/findall';
import { DocxNavigation } from '../src/docx-rich/navigation';
import { RichDocxView } from '../src/docx-rich/view';
import { readerNavigationOf } from '../src/shell/reader-navigation';

// jsdom implements Range offsets but not layout; native WebView supplies both methods.
if (!Range.prototype.getClientRects) Object.defineProperty(Range.prototype, 'getClientRects', {
  configurable: true,
  value: () => [{ left: 10, top: 20, right: 110, bottom: 36, width: 100, height: 16 }],
});
if (!Range.prototype.getBoundingClientRect) Object.defineProperty(Range.prototype, 'getBoundingClientRect', {
  configurable: true,
  value: () => ({ left: 10, top: 20, right: 110, bottom: 36, width: 100, height: 16 }),
});

function fixture() {
  const scroll = document.createElement('div');
  Object.defineProperty(scroll, 'clientWidth', { value: 640, configurable: true });
  Object.defineProperty(scroll, 'clientHeight', { value: 480, configurable: true });
  const root = document.createElement('div');
  root.innerHTML = '<h1>Chapter <em>One</em></h1><p>needle in <strong>two</strong> inline nodes</p><h2>Chapter Two</h2>';
  const highlights = document.createElement('div');
  scroll.append(root, highlights);
  document.body.append(scroll);
  return { scroll, root, highlights };
}

afterEach(() => document.body.replaceChildren());

describe('ReaderNavigation and DOCX zoom', () => {
  it('adapts page/outline keys without exposing DOM references', () => {
    const view = {
      openFindBar: vi.fn(), findStep: vi.fn(),
      outlineRows: () => [{ name: 'Chapter', level: 1 }],
      revealOutline: vi.fn(),
    };
    const adapter = readerNavigationOf(view)!;
    expect(adapter.supportsOutline).toBe(true);
    expect(adapter.navigation.outline()).toEqual([{ key: 0, name: 'Chapter', level: 1 }]);
    adapter.navigation.revealOutline(0);
    expect(view.revealOutline).toHaveBeenCalledWith(0);
  });

  it('zooms the wrapper without rerendering and preserves the center anchor', () => {
    const host = document.createElement('div'); document.body.append(host);
    const view = new RichDocxView(host, 'doc.docx', () => {});
    const scroll = document.createElement('div');
    Object.defineProperty(scroll, 'clientWidth', { value: 800 });
    Object.defineProperty(scroll, 'clientHeight', { value: 600 });
    const zoomHost = document.createElement('div');
    const pageHost = document.createElement('div');
    Object.defineProperty(pageHost, 'scrollWidth', { value: 400 });
    Object.defineProperty(pageHost, 'scrollHeight', { value: 800 });
    zoomHost.append(pageHost); scroll.append(zoomHost); host.append(scroll);
    Object.assign(view as unknown as { scroll: HTMLElement; pageHost: HTMLElement; zoomHost: HTMLElement }, { scroll, pageHost, zoomHost });
    scroll.scrollTop = 100; scroll.scrollLeft = 40;
    view.setZoom(0.5);
    expect(view.zoom).toEqual({ mode: 'zoom', scale: 0.5 });
    expect(pageHost.style.transform).toBe('scale(0.5)');
    expect(zoomHost.style.width).toBe('200px');
    view.zoom100();
    expect(view.zoom.scale).toBe(1);
    expect(zoomHost.style.height).toBe('800px');
    view.destroy();
    expect(host.innerHTML).toBe('');
  });
});

describe('DOCX DOM navigation', () => {
  it('builds TreeWalker offsets and maps a cross-inline match without rewriting DOM', () => {
    const { root } = fixture();
    const before = root.innerHTML;
    const index = buildDomTextIndex(root);
    expect(index.text).toContain('needle in two inline nodes');
    const start = index.text.indexOf('in two');
    const range = rangeFromTextOffsets(index.offsets, { start, end: start + 6 }, document);
    expect(range?.toString()).toBe('in two');
    expect(root.innerHTML).toBe(before);
  });

  it('searches across inline nodes, exposes geometry refresh, and clears on destroy', () => {
    const { root, highlights } = fixture();
    const search = new DomTextSearch(root, highlights);
    expect(search.find('needle in two')).toMatchObject({ hasText: true, truncated: false });
    const step = search.step(1);
    expect(step?.range?.toString()).toBe('needle in two');
    expect(highlights.querySelectorAll('[data-dom-text-highlights]').length).toBe(1);
    expect(highlights.querySelectorAll('.dom-text-search-highlight').length).toBe(1);
    search.refreshGeometry();
    expect(highlights.querySelectorAll('.dom-text-search-highlight').length).toBe(1);
    search.destroy();
    expect(search.step(1)).toBeNull();
    expect(highlights.childElementCount).toBe(0);
  });

  it('extracts only semantic headings and reports current outline item with rAF throttling', () => {
    const { scroll, root, highlights } = fixture();
    const current: string[] = [];
    const nav = new DocxNavigation(scroll, root, highlights, 7);
    nav.onCurrent = key => current.push(key);
    const outline = nav.outline();
    expect(outline.map(item => [item.level, item.name])).toEqual([
      [1, 'Chapter One'], [2, 'Chapter Two'],
    ]);
    expect(nav.outline().every(item => item.key.includes('docx-heading-7-'))).toBe(true);
    nav.revealOutline(outline[1]!.key);
    expect(current.at(-1)).toBe(outline[1]!.key);
    nav.destroy();
    expect(nav.outline()).toEqual([]);
  });

  it('does not invoke stale current callbacks after destruction', async () => {
    const { scroll, root, highlights } = fixture();
    const cb = vi.fn();
    const nav = new DocxNavigation(scroll, root, highlights, 8);
    nav.onCurrent = cb;
    nav.destroy();
    // 构造函数里登记的帧回调约 16ms 后才触发：等它真正跑过再断言，否则按时序恒成立
    await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
    expect(cb).not.toHaveBeenCalled();
  });

  it('reports a real empty outline for body text without semantic headings', () => {
    const { scroll, root, highlights } = fixture();
    root.innerHTML = '<p><strong>Not a heading</strong> only</p>';
    const nav = new DocxNavigation(scroll, root, highlights, 9);
    expect(nav.outline()).toEqual([]);
    expect(nav.textAvailable).toBe(true);
    nav.destroy();
  });
});

describe('DOM 文本查找的命中上限', () => {
  it('长文本里搜常见字：到上限即停并标 truncated，耗时不随命中总数线性增长', () => {
    const root = document.createElement('div');
    document.body.append(root);
    // 对照组：同样约 30 万字符，但 e 只出现在开头（1300 处，到不了上限）。两者折叠全文的成本相同，
    // 差的只有「命中总数」——用同一进程里先后两次耗时之比来判定，与 runner 快慢无关
    //（固定毫秒预算在托管 macOS runner 上同样的代码要跑 1 秒以上，快机器只要几十毫秒）。
    const timed = (text: string) => {
      root.textContent = text;
      const search = new DomTextSearch(root, root, 2000);
      const started = performance.now();
      const result = search.find('e');
      return { ms: performance.now() - started, result };
    };
    const sparse = timed('the quick brown fox '.repeat(1300) + 'quick brown fox '.repeat(14100));
    const dense = timed('the quick brown fox '.repeat(15000));
    expect(sparse.result.truncated).toBe(false);
    expect(dense.result.truncated).toBe(true);
    expect(dense.result.matches.length).toBe(2000);
    expect(dense.result.matches[0]).toEqual({ start: 2, end: 3 });
    // 全量收集要为十几万条命中各数一遍列号（审查实测 20 秒以上）；带上限后只收前 2001 条，
    // 密集文本的耗时应与稀疏文本同量级（留 4 倍与 100ms 余量给同机抖动）
    expect(dense.ms).toBeLessThan(sparse.ms * 4 + 100);
  });
  it('findAllIn：带上限时到数即停且不数列号；不带上限时行为不变（仍给出列号）', () => {
    const line = 'ab ab ab ab';
    const opts = { caseSensitive: true, wholeWord: false, regex: false };
    expect(findAllIn(line, 'ab', opts, 2)).toEqual([{ from: 0, to: 2, col: 0 }, { from: 3, to: 5, col: 0 }]);
    expect(findAllIn(line, 'ab', opts).map(match => match.col)).toEqual([1, 4, 7, 10]);
    expect(findAllIn(line, 'a.', { ...opts, regex: true }, 2)).toHaveLength(2);
    expect(findAllIn(line, 'ab', { ...opts, wholeWord: true }, 2)).toHaveLength(2);
  });
});
