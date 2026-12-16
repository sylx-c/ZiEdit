import type { PDFDocumentProxy, PDFPageProxy, RenderTask } from './engine';
import { PdfTextLayer, type PdfTextLayerHandle } from './text-layer';
import { CANVAS_BUDGET_BYTES, clampScale } from './guard';
import { t } from '../common/i18n';

export interface PageSize { width: number; height: number }
export function pageLayout(pages: readonly PageSize[], scale: number, rotation: number): (PageSize & { top: number })[] {
  let top = 0;
  return pages.map(page => {
    const width = (rotation % 180 ? page.height : page.width) * scale;
    const height = (rotation % 180 ? page.width : page.height) * scale;
    const result = { width, height, top }; top += height + 24; return result;
  });
}
interface Candidate extends PageSize { id: number; distance: number }
/** 在排队前一次性为可见/预渲染/在途画布分配预算；远页先降采样。 */
export function canvasPlan(pages: readonly Candidate[], scale: number, dpr: number, budget = CANVAS_BUDGET_BYTES) {
  const sorted = [...pages].sort((a, b) => a.distance - b.distance);
  const weights = sorted.map((_, i) => 1 / (1 + Math.floor(i / 6)));
  const weightSum = weights.reduce((a, b) => a + b, 0);
  return sorted.map((page, i) => {
    const share = budget * weights[i] / weightSum;
    const density = Math.min(dpr / (1 + Math.floor(i / 6)), Math.sqrt(share / (4 * page.width * page.height)) / scale);
    const renderScale = clampScale(page.width, page.height, scale, density) * density;
    return { id: page.id, width: Math.floor(page.width * renderScale), height: Math.floor(page.height * renderScale), dpr: renderScale / scale };
  });
}
interface Measured extends PageSize {
  rotation: number;
  element: HTMLDivElement;
  /** 远跳时同步建立的估算占位：尺寸由已测邻页推算，滚到附近再精测回填。 */
  estimated?: boolean;
}
interface Raster {
  canvas: HTMLCanvasElement;
  task: RenderTask;
  key: string;
  retirement?: Promise<void>;
}
interface Slot {
  page: PDFPageProxy;
  text: PdfTextLayer;
  layoutKey: string;
  textDpr: number;
  raster?: Raster;
}

export class PdfPager {
  private pages: Measured[] = [];
  private slots = new Map<number, Slot>();
  private retiring = new Set<Promise<void>>();
  private candidates = new Set<number>();
  private jumpCandidate?: number;
  private jumpScrollTop = 0;
  private observer: IntersectionObserver;
  private resizeObserver: ResizeObserver;
  private flow: HTMLDivElement;
  private progress: HTMLDivElement;
  private cancelButton: HTMLButtonElement;
  private disposed = false;
  private measuring?: Promise<void>;
  /** 远跳精测目标页期间为真：阻止滚动触发的批量追加抢占同一页。 */
  private jumping = false;
  /** 远跳后待精测回填的估算页（1-based 页码）。 */
  private estimated = new Set<number>();
  private measureGeneration = 0;
  private renderGeneration = 0;
  /** 每次跳页一个世代：等待目标页期间用户自行滚动即作废这次跳页的定位写入。 */
  private jumpGeneration = 0;
  private queue: Promise<void> = Promise.resolve();
  private rotation = 0;
  private scale = 1;
  private mode: 'fit' | '100' | 'zoom' = 'fit';
  private dpr = window.devicePixelRatio || 1;
  private viewportWidth = 0;
  private layout: ReturnType<typeof pageLayout> = [];
  private abort = () => this.destroy();
  onChange?: () => void;
  onError?: (error: unknown) => void;
  get documentProxy(): PDFDocumentProxy { return this.doc; }
  get measuredPages() { return this.pages.length; }
  get displayScale() { return this.scale; }
  get displayMode() { return this.mode; }
  get pageNumber() {
    return this.centerAnchor().id;
  }
  constructor(private scroll: HTMLElement, private doc: PDFDocumentProxy, private signal: AbortSignal) {
    this.flow = document.createElement('div'); this.flow.className = 'pdf-flow';
    this.progress = document.createElement('div'); this.progress.className = 'pdf-measuring'; this.progress.setAttribute('role', 'status');
    this.cancelButton = document.createElement('button'); this.cancelButton.type = 'button';
    this.cancelButton.textContent = t('pdf.cancelMeasure'); this.cancelButton.title = t('pdf.cancelMeasure');
    this.cancelButton.setAttribute('aria-label', t('pdf.cancelMeasure'));
    this.cancelButton.addEventListener('click', () => { ++this.measureGeneration; }, { signal });
    scroll.append(this.flow, this.progress, this.cancelButton);
    this.observer = new IntersectionObserver(entries => {
      for (const entry of entries) {
        const id = Number((entry.target as HTMLElement).dataset.page);
        if (this.jumpCandidate === id) this.jumpCandidate = undefined;
        if (entry.isIntersecting) this.candidates.add(id); else this.candidates.delete(id);
      }
      this.schedule();
      // 首批页不足以填满高视口时也必须继续测量，不能等待不存在的滚动事件；
      // 追加完成后若页流里还有远跳估算页，顺带回填视口附近。
      if (this.candidates.has(this.pages.length)) {
        void this.measureMore(8).then(() => {
          if (this.estimated.size) return this.fillEstimated();
        }).catch(error => this.onError?.(error));
      }
    }, { root: scroll, rootMargin: `${Math.max(scroll.clientHeight, 600)}px 0px` });
    this.resizeObserver = new ResizeObserver(entries => {
      this.viewportWidth = entries[0]?.contentRect.width ?? scroll.clientWidth;
      this.relayout();
    });
    this.resizeObserver.observe(scroll);
    scroll.addEventListener('scroll', () => {
      // 非本次跳页定位造成的滚动：作废仍在等待的跳页，避免它的 scrollTop 写入夺走用户位置。
      if (this.jumpScrollTop !== scroll.scrollTop) { this.jumpCandidate = undefined; ++this.jumpGeneration; }
      this.onChange?.(); this.schedule();
      if (scroll.scrollTop + scroll.clientHeight * 2 >= scroll.scrollHeight) {
        void this.measureMore(8).then(() => {
          if (this.estimated.size) return this.fillEstimated();
        }).catch(error => this.onError?.(error));
      } else if (this.measuring && !this.jumping) {
        // 用户离开页流尾部时放弃批内迟到测量；远跳也可通过滚动取消。
        ++this.measureGeneration;
      }
      // 远跳留下的估算页滚进视口即回填真实尺寸（按中心锚点补偿，视觉位置不跳）。
      if (this.estimated.size) void this.fillEstimated().catch(error => this.onError?.(error));
    }, { passive: true, signal });
    signal.addEventListener('abort', this.abort, { once: true });
  }
  async start(): Promise<void> { await this.measureMore(5); }
  /** 每次最多 8 页，只有实测尺寸才追加；远跳按批推进并允许用户取消。 */
  async measureMore(count: number): Promise<void> {
    if (this.measuring) return this.measuring;
    if (this.disposed || this.jumping || this.pages.length >= this.doc.numPages) return;
    const generation = this.measureGeneration;
    const run = async () => {
      const end = Math.min(this.doc.numPages, this.pages.length + Math.min(8, count));
      this.cancelButton.hidden = false;
      while (!this.disposed && generation === this.measureGeneration && this.pages.length < end) {
        const id = this.pages.length + 1;
        const page = await this.doc.getPage(id);
        if (this.disposed || generation !== this.measureGeneration) { page.cleanup(); break; }
        const viewport = page.getViewport({ scale: 1 });
        const element = this.pageElement(id);
        this.pages.push({ width: viewport.width, height: viewport.height, rotation: page.rotate, element });
        this.flow.append(element); this.observer.observe(element); page.cleanup();
        this.progress.textContent = `${t('pdf.measuring')} ${id}/${this.doc.numPages}`;
      }
      // 批末单次重排：逐页调用会把整条页流的样式写入放大成 N 次。
      if (!this.disposed) this.relayout();
      if (!this.disposed) {
        this.progress.hidden = this.pages.length >= this.doc.numPages;
        this.cancelButton.hidden = true;
      }
    };
    this.measuring = run();
    try { await this.measuring; } finally { this.measuring = undefined; }
  }
  async jumpTo(id: number): Promise<void> {
    id = Math.max(1, Math.min(this.doc.numPages, Math.trunc(id) || 1));
    const jump = ++this.jumpGeneration;
    let generation = this.measureGeneration;
    // 快跳：未测中间页同步建立估算占位，只精测目标页一次、重排一次，然后立即定位。
    // 其余占位页在滚到视口附近时由 fillEstimated 逐页回填并补偿锚点。
    if (this.pages.length < id || this.estimated.has(id)) {
      // 先作废在途测量批次：它的迟到结果不能追加到刚建立的占位流末尾。
      generation = ++this.measureGeneration;
      this.jumping = true;
      try {
        if (this.pages.length < id) {
          const estimate = this.estimateSize();
          while (this.pages.length < id - 1) {
            const page = this.pages.length + 1;
            const element = this.pageElement(page);
            this.pages.push({ width: estimate.width, height: estimate.height, rotation: estimate.rotation, element, estimated: true });
            this.estimated.add(page);
            this.flow.append(element); this.observer.observe(element);
          }
        }
        const target = await this.doc.getPage(id);
        if (this.disposed || generation !== this.measureGeneration) { target.cleanup(); return; }
        const viewport = target.getViewport({ scale: 1 });
        const measured = this.pages[id - 1];
        if (measured) {
          measured.width = viewport.width; measured.height = viewport.height; measured.rotation = target.rotate;
          delete measured.estimated;
          this.estimated.delete(id);
        } else {
          const element = this.pageElement(id);
          this.pages.push({ width: viewport.width, height: viewport.height, rotation: target.rotate, element });
          this.flow.append(element); this.observer.observe(element);
        }
        target.cleanup();
        this.relayout(false);
        this.progress.hidden = this.pages.length >= this.doc.numPages;
        this.cancelButton.hidden = true;
      } finally {
        this.jumping = false;
      }
    }
    if (this.disposed || generation !== this.measureGeneration || jump !== this.jumpGeneration) return;
    const page = this.layout[id - 1];
    if (!page) return;
    this.scroll.scrollTop = page.top;
    this.jumpScrollTop = this.scroll.scrollTop;
    this.jumpCandidate = id;
    this.schedule();
  }

  /** 第 page 页的基准尺寸与用户旋转（远跳估算、选页小地图宽高比与微缩绘制共用）。
   *  基准尺寸来自 getViewport({scale:1})，已含页面原生 /Rotate；这里只再报用户旋转，原生旋转不重复计算。 */
  pageSizeAt(page: number): (PageSize & { rotation: number }) | undefined {
    const measured = this.pages[Math.trunc(page) - 1];
    if (!measured) return undefined;
    return { width: measured.width, height: measured.height, rotation: this.rotation };
  }

  /** 远跳估算：取最近最多 3 个已精测页的均值；尚无实测页时按 A4 竖版兜底。 */
  private estimateSize(): { width: number; height: number; rotation: number } {
    const sample = this.pages.filter(page => !page.estimated).slice(-3);
    if (!sample.length) return { width: 612, height: 792, rotation: 0 };
    const width = sample.reduce((sum, page) => sum + page.width, 0) / sample.length;
    const height = sample.reduce((sum, page) => sum + page.height, 0) / sample.length;
    return { width, height, rotation: sample[sample.length - 1].rotation };
  }

  /** 视口附近的估算页逐页精测；改动后按跳前中心锚点补偿，用户看到的位置不跳。 */
  private async fillEstimated(): Promise<void> {
    if (this.measuring || this.disposed || !this.estimated.size) return;
    const generation = this.measureGeneration;
    const anchor = this.centerAnchor();
    const margin = Math.max(this.scroll.clientHeight, 600);
    const top = this.scroll.scrollTop - margin;
    const bottom = this.scroll.scrollTop + this.scroll.clientHeight + margin;
    const targets: number[] = [];
    this.layout.forEach((size, index) => {
      if (targets.length >= 4) return;
      const page = index + 1;
      if (this.estimated.has(page) && size.top + size.height >= top && size.top <= bottom) targets.push(page);
    });
    if (!targets.length) return;
    const run = async () => {
      let changed = false;
      for (const page of targets) {
        if (this.disposed || generation !== this.measureGeneration) break;
        const proxy = await this.doc.getPage(page);
        if (this.disposed || generation !== this.measureGeneration) { proxy.cleanup(); break; }
        const viewport = proxy.getViewport({ scale: 1 });
        const measured = this.pages[page - 1];
        if (measured) {
          measured.width = viewport.width; measured.height = viewport.height; measured.rotation = proxy.rotate;
          delete measured.estimated;
          changed = true;
        }
        this.estimated.delete(page);
        proxy.cleanup();
      }
      if (changed && !this.disposed) this.relayout(anchor);
    };
    this.measuring = run();
    try { await this.measuring; } finally { this.measuring = undefined; }
  }

  /** 微缩缩略图：让路主视口渲染队列，按画布尺寸缩放绘制；signal 中止后不再写入。 */
  async renderThumbnail(page: number, canvas: HTMLCanvasElement, signal: AbortSignal): Promise<void> {
    if (this.disposed || signal.aborted) return;
    const pending = this.queue;
    await pending.catch(() => {});
    if (this.disposed || signal.aborted) return;
    const proxy = await this.doc.getPage(page);
    if (this.disposed || signal.aborted) { proxy.cleanup(); return; }
    const rotation = (proxy.rotate + this.rotation) % 360;
    const base = proxy.getViewport({ scale: 1, rotation });
    const scale = Math.min(canvas.width / base.width, canvas.height / base.height);
    if (!(scale > 0)) { proxy.cleanup(); return; }
    const task = proxy.render({ canvas, viewport: proxy.getViewport({ scale, rotation }), background: 'rgb(255,255,255)' });
    const onAbort = (): void => { task.cancel(); };
    signal.addEventListener('abort', onAbort, { once: true });
    try {
      await task.promise;
      // 绘制成功的页不再需要 pdf.js 的操作符缓存；与主视口复用同一代理时 cleanup 只在未挂载时安全。
      if (!this.slots.has(page)) proxy.cleanup();
    } catch {
      // 取消（RenderingCancelledException）或绘制失败：保留纸卡骨架，不向上抛。
    } finally {
      signal.removeEventListener('abort', onAbort);
    }
  }
  /** After jumpTo, resolve the mounted text runs for the current page geometry. */
  async whenTextLayerReady(id: number): Promise<PdfTextLayerHandle | null> {
    while (!this.disposed) {
      const queue = this.queue;
      await queue;
      const slot = this.slots.get(id);
      if (slot) {
        const result = await slot.text.ready;
        return !this.disposed && this.slots.get(id) === slot ? result : null;
      }
      if (queue === this.queue) break;
    }
    return null;
  }
  private centerAnchor() {
    const center = this.scroll.scrollTop + this.scroll.clientHeight / 2;
    const found = this.layout.findIndex(page => center < page.top + page.height + 24);
    const index = found < 0 ? Math.max(0, this.layout.length - 1) : found;
    const page = this.layout[index];
    return { id: index + 1, fraction: page ? (center - page.top) / page.height : 0 };
  }
  private relayout(keepAnchor: boolean | { id: number; fraction: number } = true): void {
    if (this.disposed) return;
    const anchor = typeof keepAnchor === 'object' ? keepAnchor : keepAnchor ? this.centerAnchor() : null;
    if (this.mode === 'fit' && this.pages.length) {
      const widest = this.pages.reduce((max, p) => Math.max(max, this.rotation % 180 ? p.height : p.width), 0);
      const width = this.viewportWidth || this.scroll.clientWidth;
      if (width > 48) this.scale = Math.min(1, (width - 48) / widest);
    }
    this.layout = pageLayout(this.pages, this.scale, this.rotation);
    this.layout.forEach((size, index) => {
      const element = this.pages[index].element;
      element.style.width = `${size.width}px`; element.style.height = `${size.height}px`;
    });
    if (anchor && this.layout[anchor.id - 1]) {
      const page = this.layout[anchor.id - 1];
      this.scroll.scrollTop = Math.max(0, page.top + page.height * anchor.fraction - this.scroll.clientHeight / 2);
    }
    this.schedule(); this.onChange?.();
  }
  setZoom(scale: number, mode: 'fit' | '100' | 'zoom' = 'zoom'): void {
    this.mode = mode; this.scale = Math.max(0.1, Math.min(8, scale)); this.relayout();
  }
  rotate(delta: 1 | -1): void { this.rotation = (this.rotation + delta * 90 + 360) % 360; this.relayout(); }
  refreshDpr(): void {
    const dpr = window.devicePixelRatio || 1;
    if (dpr !== this.dpr) { this.dpr = dpr; this.schedule(); }
  }
  private get layoutKey(): string { return `${this.scale}:${this.rotation}`; }

  private pageElement(id: number): HTMLDivElement {
    const element = document.createElement('div');
    element.className = 'pdf-page';
    element.dataset.page = String(id);
    return element;
  }

  private schedule(): void {
    if (this.disposed) return;
    for (const [id, slot] of this.slots) {
      const wanted = id === this.jumpCandidate || this.candidates.has(id);
      if (!wanted || slot.layoutKey !== this.layoutKey) this.release(id, slot);
    }
    const generation = ++this.renderGeneration;
    this.queue = this.queue.then(() => this.render(generation)).catch(error => {
      if (!this.disposed && generation === this.renderGeneration) this.onError?.(error);
    });
  }

  private releaseRaster(raster: Raster): Promise<void> {
    if (raster.retirement) return raster.retirement;
    raster.canvas.remove();
    raster.task.cancel();
    raster.retirement = raster.task.promise.catch(() => {}).then(() => {
      raster.canvas.width = 0;
      raster.canvas.height = 0;
    }); return raster.retirement;
  }

  private release(id: number, slot: Slot): void {
    this.slots.delete(id);
    slot.text.cancel();
    const rasterDone = slot.raster && this.releaseRaster(slot.raster);
    // Reclaim the PDF page only once both tasks settle. A subsequent render may
    // receive the same cached PDFPageProxy, so wait before allocating again.
    const done = Promise.all([slot.text.ready, rasterDone]).then(() => { slot.page.cleanup(); });
    this.retiring.add(done);
    void done.then(() => this.retiring.delete(done), () => this.retiring.delete(done));
  }

  private async render(generation: number): Promise<void> {
    const current = () => !this.disposed && generation === this.renderGeneration;
    if (!current()) return;
    await Promise.all(this.retiring);
    if (!current()) return;
    const center = this.scroll.scrollTop + this.scroll.clientHeight / 2;
    const wanted = new Set(this.candidates);
    if (this.jumpCandidate !== undefined) wanted.add(this.jumpCandidate);
    const plan = canvasPlan([...wanted].map(id => {
      const page = this.layout[id - 1];
      return { id, width: page.width / this.scale, height: page.height / this.scale, distance: Math.abs(page.top + page.height / 2 - center) };
    }), this.scale, this.dpr);
    const rasterKeys = new Map(plan.map(item => [item.id, `${item.width}:${item.height}`]));
    // Free changed bitmaps before allocating replacements so the combined plan
    // stays inside the existing canvas budget, including in-flight renders.
    const retired: Promise<void>[] = [];
    for (const [id, slot] of this.slots) {
      if (slot.raster && slot.raster.key !== rasterKeys.get(id)) retired.push(this.releaseRaster(slot.raster));
    }
    await Promise.all(retired);
    for (const item of plan) {
      if (!current()) return;
      if (item.width < 1 || item.height < 1) continue;
      const measured = this.pages[item.id - 1];
      const rotation = (measured.rotation + this.rotation) % 360;
      let slot = this.slots.get(item.id);
      const page = slot?.page ?? await this.doc.getPage(item.id);
      if (!current()) { if (!slot) page.cleanup(); return; }
      const cssViewport = page.getViewport({ scale: this.scale, rotation });
      if (!slot) {
        const text = new PdfTextLayer(page, cssViewport, measured.element);
        slot = { page, text, layoutKey: this.layoutKey, textDpr: this.dpr };
        this.slots.set(item.id, slot);
      } else if (slot.textDpr !== this.dpr) {
        slot.textDpr = this.dpr;
        void slot.text.refreshDpr(cssViewport).catch(() => {});
      }
      const key = rasterKeys.get(item.id);
      if (key === undefined) throw new Error("Missing PDF raster key");
      if (slot.raster?.key === key && !slot.raster.retirement) continue;
      const canvas = document.createElement('canvas');
      canvas.width = item.width;
      canvas.height = item.height;
      canvas.style.width = `${cssViewport.width}px`;
      canvas.style.height = `${cssViewport.height}px`;
      const viewport = page.getViewport({ scale: this.scale * item.dpr, rotation });
      try {
        // Normalize integer bitmap rounding before CSS stretches it to the page box.
        const transform = [canvas.width / viewport.width, 0, 0, canvas.height / viewport.height, 0, 0];
        const task = page.render({ canvas, viewport, transform, background: 'rgb(255,255,255)' });
        const raster: Raster = { canvas, task, key };
        slot.raster = raster;
        measured.element.prepend(canvas);
        void task.promise.catch(error => {
          if (!raster.retirement && !this.disposed && error?.name !== 'RenderingCancelledException') this.onError?.(error);
        });
      } catch (error) { this.release(item.id, slot); throw error; }
    }
  }
  destroy(): void {
    if (this.disposed) return;
    this.disposed = true; ++this.measureGeneration; ++this.renderGeneration;
    this.signal.removeEventListener('abort', this.abort);
    this.observer.disconnect(); this.resizeObserver.disconnect();
    for (const [id, slot] of this.slots) this.release(id, slot);
    this.flow.remove(); this.progress.remove(); this.cancelButton.remove();
  }
}
