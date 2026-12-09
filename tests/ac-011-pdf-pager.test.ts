// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const text = vi.hoisted(() => ({ render: vi.fn(), update: vi.fn(), cancel: vi.fn() }));
vi.mock('pdfjs-dist/legacy/build/pdf.mjs', () => ({ TextLayer: class {
  textDivs = [document.createElement('span')];
  textContentItemsStr = ['PDF正文'];
  constructor(private options: { container: HTMLElement; viewport: { rotation: number } }) {
    options.container.dataset.mainRotation = String(options.viewport.rotation);
    this.textDivs[0]!.textContent = this.textContentItemsStr[0]!;
  }
  render() { return text.render(this.options, this.textDivs[0]); }
  update(options: unknown) { text.update(options); }
  cancel() { text.cancel(); }
} }));

const originalDpr = Object.getOwnPropertyDescriptor(window, 'devicePixelRatio')!;
beforeEach(() => {
  vi.resetAllMocks();
  text.render.mockImplementation(async (options: { container: HTMLElement }, span: HTMLSpanElement) => options.container.append(span));
  Object.defineProperty(window, 'devicePixelRatio', { configurable: true, value: 1 });
});
afterEach(() => Object.defineProperty(window, 'devicePixelRatio', originalDpr));
import { PdfPager, pageLayout, canvasPlan } from '../src/pdf-view/pager';
import { CANVAS_BUDGET_BYTES } from '../src/pdf-view/guard';

it('混合尺寸和原生旋转后的基准尺寸，用户旋转再交换', () => {
  expect(pageLayout([{ width: 100, height: 200 }, { width: 300, height: 100 }], 2, 90))
    .toEqual([{ width: 400, height: 200, top: 0 }, { width: 200, height: 600, top: 224 }]);
});
it('可见、预渲染、在途统一预算，近页优先且 >6 页降采样', () => {
  const pages = Array.from({ length: 12 }, (_, n) => ({ id: n + 1, width: 4000, height: 4000, distance: n }));
  const plan = canvasPlan(pages, 8, 3);
  expect(plan.reduce((sum, p) => sum + p.width * p.height * 4, 0)).toBeLessThanOrEqual(CANVAS_BUDGET_BYTES);
  expect(plan[0]!.dpr).toBeGreaterThanOrEqual(plan[11]!.dpr);
  expect(plan.filter(p => p.dpr === 3).length).toBeLessThanOrEqual(6);
});
function setup() {
  const cleanup = vi.fn(); const cancel = vi.fn();
  const render = vi.fn((_options: { viewport: { scale: number; rotation: number } }) => ({ promise: Promise.resolve(), cancel }));
  const streamTextContent = vi.fn(() => new ReadableStream());
  const getPage = vi.fn(async () => ({ rotate: 90, getViewport: ({ scale, rotation = 90 }: { scale: number; rotation?: number }) =>
    ({ width: (rotation % 180 ? 200 : 100) * scale, height: (rotation % 180 ? 100 : 200) * scale, scale, rotation, userUnit: 1 }),
    cleanup, streamTextContent, render }));
  const flow = document.createElement('div'); document.body.replaceChildren(flow);
  let intersect!: IntersectionObserverCallback;
  vi.stubGlobal('IntersectionObserver', class { constructor(callback: IntersectionObserverCallback) { intersect = callback; } observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  return { flow, cleanup, getPage, cancel, render, streamTextContent, intersect: (id: number, isIntersecting: boolean) => intersect([{ target: flow.querySelector(`[data-page="${id}"]`)!, isIntersecting } as IntersectionObserverEntry], {} as IntersectionObserver) };
}
it('首批有界、仅已测量页出现；离场清理解码缓存', async () => {
  const { flow, getPage, cleanup } = setup();
  const pager = new PdfPager(flow, { numPages: 3000, getPage } as never, new AbortController().signal);
  await pager.start();
  expect(getPage).toHaveBeenCalledTimes(5);
  expect(flow.querySelectorAll('.pdf-page')).toHaveLength(5);
  expect(cleanup).toHaveBeenCalledTimes(5);
  pager.destroy(); vi.unstubAllGlobals();
});
it('每批最多8，取消后迟到尺寸不追加、不渲染', async () => {
  const { flow, getPage } = setup();
  let finish!: (page: unknown) => void;
  getPage.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }) as never);
  const ctrl = new AbortController();
  const pager = new PdfPager(flow, { numPages: 3000, getPage } as never, ctrl.signal);
  const mounting = pager.start(); ctrl.abort(); pager.destroy();
  finish({ cleanup: vi.fn(), getViewport: () => ({ width: 100, height: 200 }) }); await mounting;
  expect(flow.querySelectorAll('.pdf-page')).toHaveLength(0); vi.unstubAllGlobals();
});
it('可见页渲染；离场 cancel/cleanup/释放 canvas；DPR 变化触发重新渲染', async () => {
  const { flow, getPage, cleanup, intersect, cancel } = setup();
  const pager = new PdfPager(flow, { numPages: 3000, getPage } as never, new AbortController().signal);
  await pager.start(); intersect(1, true);
  await vi.waitFor(() => expect(flow.querySelector('canvas')).not.toBeNull());
  const first = flow.querySelector('canvas')!; expect(first.width).toBeGreaterThan(0);
  Object.defineProperty(window, 'devicePixelRatio', { configurable: true, value: 2 }); pager.refreshDpr();
  await vi.waitFor(() => expect(flow.querySelector('canvas')).not.toBe(first));
  expect(first.width).toBe(0); expect(cancel).toHaveBeenCalled();
  const second = flow.querySelector('canvas')!;
  expect(second.width).toBe(400);
  intersect(1, false);
  await vi.waitFor(() => expect(flow.querySelector('canvas')).toBeNull());
  await vi.waitFor(() => expect(cleanup.mock.calls.length).toBeGreaterThan(5));
  expect(second.width).toBe(0);
  pager.destroy(); vi.unstubAllGlobals();
});
it('Ctrl 缩放使用的页中心锚数学与旋转布局保持', async () => {
  const { flow, getPage } = setup();
  Object.defineProperty(flow, 'clientHeight', { configurable: true, value: 100 });
  const pager = new PdfPager(flow, { numPages: 5, getPage } as never, new AbortController().signal);
  await pager.start(); flow.scrollTop = 124; // 第2页中心上方，旋转后基准高度100。
  pager.setZoom(2); expect(flow.scrollTop).toBe(274); // 旧中心174: 第2页中点50，缩放后224+100-50。
  pager.rotate(1); expect((flow.querySelector('.pdf-page') as HTMLElement).style.height).toBe('400px');
  pager.destroy(); vi.unstubAllGlobals();
});
it('DPR 重绘保留字层节点和选区，旋转后重新使用无 DPR 的 viewport', async () => {
  const { flow, getPage, intersect, render, streamTextContent } = setup();
  const pager = new PdfPager(flow, { numPages: 5, getPage } as never, new AbortController().signal);
  await pager.start(); intersect(1, true);
  const first = (await pager.whenTextLayerReady(1))!;
  const selection = document.getSelection()!;
  selection.selectAllChildren(first.textDivs[0]!);
  expect(first.element.style.width).toBe('100px');
  expect(first.element.style.height).toBe('200px');
  expect(first.element.dataset.mainRotation).toBe('90');
  Object.defineProperty(window, 'devicePixelRatio', { configurable: true, value: 2 });
  pager.refreshDpr();
  expect(await pager.whenTextLayerReady(1)).toBe(first);
  expect(selection.toString()).toBe('PDF正文');
  expect(text.update).toHaveBeenCalledWith({ viewport: expect.objectContaining({ rotation: 90, scale: 1 }) });
  expect(streamTextContent).toHaveBeenCalledTimes(1);
  expect(render.mock.lastCall![0].viewport).toMatchObject({ rotation: 90, scale: 2 });
  const canvas = flow.querySelector('canvas')!;
  expect(canvas.style.width).toBe('200px');
  expect(canvas.style.height).toBe('100px');
  pager.rotate(1);
  const rotated = (await pager.whenTextLayerReady(1))!;
  expect(rotated.element.dataset.mainRotation).toBe('180');
  expect(render.mock.lastCall![0].viewport).toMatchObject({ rotation: 180, scale: 2 });
  expect(first.element.isConnected).toBe(false);
  expect(text.cancel).toHaveBeenCalledTimes(1);
  pager.destroy(); vi.unstubAllGlobals();
});

it.each(['zoom', 'leave', 'destroy'] as const)('在途 canvas 与文本任务同时取消并隔离迟到结果（%s）', async reason => {
  const { flow, getPage, intersect, render, cancel, cleanup } = setup();
  const raster = Promise.withResolvers<void>();
  const layer = Promise.withResolvers<void>();
  render.mockReturnValueOnce({ promise: raster.promise, cancel });
  text.render.mockImplementationOnce(async (options: { container: HTMLElement }, span: HTMLElement) => {
    await layer.promise;
    options.container.append(span);
  });
  const pager = new PdfPager(flow, { numPages: 5, getPage } as never, new AbortController().signal);
  await pager.start(); intersect(1, true);
  await vi.waitFor(() => expect(text.render).toHaveBeenCalledTimes(1));
  const stale = pager.whenTextLayerReady(1);
  await Promise.resolve();
  const old = flow.querySelector('.pdf-text-layer')!;
  if (reason === 'zoom') pager.setZoom(1.25);
  else if (reason === 'leave') intersect(1, false);
  else pager.destroy();
  expect(cancel).toHaveBeenCalledTimes(1);
  expect(text.cancel).toHaveBeenCalledTimes(1);
  expect(old.isConnected).toBe(false);
  raster.resolve();
  expect(cleanup).toHaveBeenCalledTimes(5);
  layer.resolve();
  expect(await stale).toBeNull();
  await vi.waitFor(() => expect(cleanup).toHaveBeenCalledTimes(6));
  const current = await pager.whenTextLayerReady(1);
  if (reason === 'zoom') expect(current!.element.style.width).toBe('125px');
  else expect(current).toBeNull();
  pager.destroy(); vi.unstubAllGlobals();
});

it('远跳测量按批最多8，取消按钮能停止后续批，不出现未测页', async () => {
  const { flow, getPage } = setup();
  const pager = new PdfPager(flow, { numPages: 3000, getPage } as never, new AbortController().signal);
  await pager.start();
  const jumping = pager.jumpTo(3000);
  await vi.waitFor(() => expect(getPage.mock.calls.length).toBeGreaterThan(5));
  (flow.querySelector('button') as HTMLButtonElement).click(); await jumping;
  expect(getPage.mock.calls.length).toBeLessThan(3000);
  expect(flow.querySelectorAll('.pdf-page').length).toBe(pager.measuredPages);
  pager.destroy(); vi.unstubAllGlobals();
});

it('缩略图合成页原生旋转与用户旋转，pageSizeAt 只报用户旋转', async () => {
  const { flow, getPage, render } = setup();
  const pager = new PdfPager(flow, { numPages: 3, getPage } as never, new AbortController().signal);
  await pager.start();
  expect(pager.pageSizeAt(1)).toEqual({ width: 200, height: 100, rotation: 0 });
  pager.rotate(1);
  expect(pager.pageSizeAt(1)).toEqual({ width: 200, height: 100, rotation: 90 });
  const canvas = document.createElement('canvas'); canvas.width = 90; canvas.height = 180;
  await pager.renderThumbnail(1, canvas, new AbortController().signal);
  expect(render.mock.lastCall![0].viewport).toMatchObject({ rotation: 180, scale: 0.9 });
  pager.destroy(); vi.unstubAllGlobals();
});

it('等待目标页期间用户滚动即作废跳页定位，迟到的 scrollTop 不覆盖用户位置', async () => {
  const { flow, getPage } = setup();
  let finish!: (page: unknown) => void;
  const pager = new PdfPager(flow, { numPages: 12, getPage } as never, new AbortController().signal);
  await pager.start();
  getPage.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }) as never);
  const jumping = pager.jumpTo(10);
  await vi.waitFor(() => expect(getPage).toHaveBeenCalledTimes(6));
  flow.scrollTop = 50;
  flow.dispatchEvent(new Event('scroll'));
  finish({
    rotate: 0,
    getViewport: ({ scale }: { scale: number }) => ({ width: 100 * scale, height: 200 * scale }),
    cleanup: vi.fn(),
    streamTextContent: () => new ReadableStream(),
    render: () => ({ promise: Promise.resolve(), cancel: vi.fn() }),
  });
  await jumping;
  expect(flow.scrollTop).toBe(50);
  pager.destroy(); vi.unstubAllGlobals();
});
