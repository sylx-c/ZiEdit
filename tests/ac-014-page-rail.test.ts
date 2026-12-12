// @vitest-environment jsdom
// 分页文档右侧选页小地图的壳层接线与 PDF 远跳提速。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// 远跳测试不渲染文字层：只验证测量 / 重排次数，避免引入 pdf.js 运行时。
vi.mock('../src/pdf-view/text-layer', () => ({
  PdfTextLayer: class {
    element = document.createElement('div');
    ready = Promise.resolve(null);
    cancel(): void {}
  },
}));

import { createRailHost, isPageRailParticipant } from '../src/shell/rail-host';
import { hasViewCapability } from '../src/shell/view-capabilities';
import type { MinimapAdapter, PageRailAdapter } from '../src/common/rail-surface';
import { PdfPager } from '../src/pdf-view/pager';
import { PageMinimap } from '../src/common/page-minimap';

const frames: FrameRequestCallback[] = [];
const flushFrames = (): void => { while (frames.length) frames.shift()!(0); };

function pageAdapter(pages = 5): PageRailAdapter & { jump: ReturnType<typeof vi.fn> } {
  const jump = vi.fn();
  return {
    kind: 'pages',
    pageCount: () => pages,
    currentPage: () => 1,
    jumpToPage: jump,
    jump,
  };
}

function pageView(adapter: PageRailAdapter | null): { pageRailAdapter(): PageRailAdapter | null } {
  return { pageRailAdapter: () => adapter };
}

function textView(): { railAdapter(): MinimapAdapter } {
  return {
    railAdapter: () => ({
      scrollTop: () => 0, scrollHeight: () => 1000, clientHeight: () => 400,
      scrollTo: () => {}, totalLines: () => 100, lineText: () => 'text',
    }),
  };
}

let rail: HTMLElement;
beforeEach(() => {
  frames.length = 0;
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => { frames.push(callback); return frames.length; });
  vi.stubGlobal('cancelAnimationFrame', vi.fn());
  document.body.replaceChildren();
  rail = document.createElement('div');
  rail.id = 'editorRail';
  document.body.append(rail);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('右轨双形态租约', () => {
  it('分页参与者占用 pages 租约；切到连续视图或空态即销毁且零残留', () => {
    const host = createRailHost(rail, { minimapEnabled: true, autoHideShort: false });
    const pages = pageView(pageAdapter());
    host.reconcile(pages);
    expect(host.owner()).toBe(pages);
    expect(rail.style.display).toBe('');
    expect(rail.querySelectorAll('.page-minimap')).toHaveLength(1);
    expect(rail.querySelectorAll('.minimap')).toHaveLength(0);

    host.reconcile(textView());
    expect(rail.querySelectorAll('.page-minimap')).toHaveLength(0);
    expect(rail.querySelectorAll('.minimap')).toHaveLength(1);

    host.reconcile(null);
    expect(host.owner()).toBeNull();
    expect(rail.childElementCount).toBe(0);
    expect(rail.style.display).toBe('none');
  });

  it('文档未就绪（pageRailAdapter 返回 null）时右轨隐藏，就绪后再次对账即占用', () => {
    const host = createRailHost(rail, { minimapEnabled: true, autoHideShort: false });
    let ready = false;
    const view = { pageRailAdapter: () => (ready ? pageAdapter() : null) };
    host.reconcile(view);
    expect(host.owner()).toBeNull();
    expect(rail.style.display).toBe('none');
    expect(rail.childElementCount).toBe(0);
    ready = true;
    host.reconcile(view);
    expect(host.owner()).toBe(view);
    expect(rail.style.display).toBe('');
    expect(rail.querySelectorAll('.page-minimap')).toHaveLength(1);
  });

  it('关闭缩略图开关时整轨隐藏且零宽，主视口滚动条不受影响', () => {
    const host = createRailHost(rail, { minimapEnabled: true, autoHideShort: false });
    host.reconcile(pageView(pageAdapter()));
    expect(rail.style.display).toBe('');
    host.configure({ minimapEnabled: false, autoHideShort: true });
    expect(rail.style.display).toBe('none');
    expect(rail.style.width).toBe('0px');
    expect(rail.querySelector<HTMLElement>('.page-minimap')!.style.display).toBe('none');
    host.configure({ minimapEnabled: true, autoHideShort: true });
    expect(rail.style.display).toBe('');
    expect(rail.style.width).toBe('');
    expect(rail.querySelector<HTMLElement>('.page-minimap')!.style.display).toBe('');
    // 「短文档自动收起」只作用于连续缩略图形态：分页形态单页文档仍保留页号入口。
    expect(rail.querySelectorAll('.page-minimap-card').length).toBeGreaterThan(0);
  });

  it('协议识别互不混用：分页视图不具备连续缩略图协议', () => {
    expect(isPageRailParticipant(pageView(pageAdapter()))).toBe(true);
    expect(isPageRailParticipant(textView())).toBe(false);
    expect(isPageRailParticipant({})).toBe(false);
    flushFrames();
  });
});

describe('视图能力表', () => {
  it('PDF / Word 富预览 / 幻灯片启用右轨小地图，文本与即时渲染口径不变', () => {
    for (const kind of ['pdf', 'rich', 'slides'] as const) {
      expect(hasViewCapability(kind, 'minimap'), kind).toBe(true);
    }
    expect(hasViewCapability('text', 'minimap')).toBe(true);
    expect(hasViewCapability('ir', 'minimap')).toBe(true);
    expect(hasViewCapability('image', 'minimap')).toBe(false);
    expect(hasViewCapability('csv', 'minimap')).toBe(false);
  });
});

describe('PDF 远跳提速', () => {
  it('200 页文档远跳只精测目标页，整条页流只重排一次', async () => {
    vi.stubGlobal('IntersectionObserver', class {
      observe(): void {}
      unobserve(): void {}
      disconnect(): void {}
    });
    vi.stubGlobal('ResizeObserver', class {
      observe(): void {}
      disconnect(): void {}
    });
    const cleanup = vi.fn();
    const getPage = vi.fn(async (_no: number) => ({
      rotate: 0,
      getViewport: ({ scale, rotation = 0 }: { scale: number; rotation?: number }) => ({
        width: 100 * scale, height: 200 * scale, scale, rotation, userUnit: 1,
      }),
      cleanup,
      streamTextContent: () => new ReadableStream(),
      render: () => ({ promise: Promise.resolve(), cancel: vi.fn() }),
    }));
    const flow = document.createElement('div');
    Object.defineProperty(flow, 'clientHeight', { configurable: true, value: 600 });
    document.body.append(flow);
    const pager = new PdfPager(flow, { numPages: 200, getPage } as never, new AbortController().signal);
    await pager.start();
    getPage.mockClear();
    const relayout = vi.spyOn(pager as unknown as { relayout: () => void }, 'relayout');
    await pager.jumpTo(200);
    expect(relayout).toHaveBeenCalledTimes(1);
    expect([...new Set(getPage.mock.calls.map(call => call[0]))]).toEqual([200]);
    expect(flow.querySelectorAll('.pdf-page')).toHaveLength(200);
    expect(pager.pageSizeAt(200)).toEqual({ width: 100, height: 200, rotation: 0 });
    pager.destroy();
    vi.unstubAllGlobals();
  });
});

describe('选页小地图随页宽高比重设', () => {
  it('页宽高比变化后已有卡片改用新比例重设画布', () => {
    let ratio = 0.5;
    const adapter: PageRailAdapter = {
      kind: 'pages',
      pageCount: () => 3,
      currentPage: () => 1,
      jumpToPage: vi.fn(),
      pageInfo: page => ({ page, aspectRatio: ratio }),
      renderThumbnail: vi.fn(async () => {}),
    };
    const host = document.createElement('div');
    document.body.append(host);
    const minimap = new PageMinimap(host, adapter);
    try {
      const card = host.querySelector<HTMLElement>('[data-page="1"]')!;
      const thumb = card.querySelector<HTMLElement>('.page-minimap-thumb')!;
      const canvas = card.querySelector('canvas')!;
      expect(Number(thumb.style.getPropertyValue('--page-ratio'))).toBeCloseTo(0.5, 5);
      expect(canvas.height).toBeGreaterThan(canvas.width);
      ratio = 2;
      minimap.sync();
      expect(Number(thumb.style.getPropertyValue('--page-ratio'))).toBeCloseTo(2, 5);
      expect(canvas.height).toBeLessThan(canvas.width);
      expect(card.classList.contains('has-thumb')).toBe(false);
    } finally {
      minimap.remove();
    }
  });
});
