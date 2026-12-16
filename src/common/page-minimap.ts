// page-minimap —— 分页文档（PDF / Word 富预览 / 演示文稿）的右侧选页小地图。
// 固定槽高虚拟滚动池：无论文档 1 页还是 500 页，常驻 DOM 卡片数都不超过 MAX_CARDS；
// 列表本身是高度 = 页数 × 槽高的占位块，卡片绝对定位，只保留可见窗口（含上下 overscan）。
// 内容分级：PDF 卡片在滚停防抖 120ms 后经并发=1 的低优先级队列按需绘制 90px 微缩 Canvas
// （LRU 24 张、每任务独立 AbortController、离开窗口即取消）；Word / 幻灯片卡片只用
// aspectRatio + previewLines 画纯 CSS 版式骨架，零 Canvas 内存。
// 交互：点击卡片跳页；列表聚焦时 ↑/↓/Home/End 选页；当前页高亮并自动滚入可见区，
// 用户手动滚轮 / 拖动 / 键盘浏览后 600ms 内不反抢其滚动位置。
// 生命周期对齐 Minimap：sync 刷新几何与高亮，setVisible 只隐藏内容，remove 释放全部监听与在途任务。
import { t, tf } from './i18n';
import type { PageRailAdapter, PageRailItem, RailWidget } from './rail-surface';

/** 固定槽高（像素）：虚拟窗口、卡片步进与占位块高度共用同一刻度。 */
export const PAGE_MINIMAP_SLOT = 148;
/** 可见窗口上下各多留的卡片数（不参与缩略图请求）。 */
const OVERSCAN = 2;
/** 任意时刻常驻 DOM 的卡片上限（性能契约）。 */
const MAX_CARDS = 20;
/** 微缩缩略图的目标绘制宽度（画布像素）。 */
const THUMB_WIDTH = 90;
/** 滚停后开始绘制缩略图的防抖时长。 */
const THUMB_DEBOUNCE_MS = 120;
/** 用户手动滚动小地图后的保护锁。 */
const MANUAL_LOCK_MS = 600;
/** 已绘制画布的 LRU 上限。 */
const THUMB_CACHE_MAX = 24;

function clampPage(page: number, count: number): number {
  if (!Number.isFinite(page)) return 1;
  return Math.min(Math.max(1, Math.trunc(page)), Math.max(1, count));
}

/** 没有 pageInfo 时的默认纸卡骨架：模拟标题与正文行宽。 */
const DEFAULT_LINES = [0.82, 0.64, 0.9, 0.72, 0.5] as const;

export class PageMinimap implements RailWidget {
  readonly root: HTMLElement;
  private spacer: HTMLElement;
  private cards = new Map<number, HTMLElement>();
  private count = 0;
  private current = 1;
  private shown = true;
  private lockUntil = 0;
  private thumbTimer: number | null = null;
  private idleHandle: number | null = null;
  private idleIsIdleCallback = false;
  private queue: Array<{ page: number; controller: AbortController }> = [];
  private inflight: { page: number; controller: AbortController } | null = null;
  private cache = new Map<number, { canvas: HTMLCanvasElement; ratio: number; version: string }>();
  private resizeObserver: ResizeObserver | null = null;
  private readonly events = new AbortController();
  private dragPage = 0;

  constructor(private rail: HTMLElement, private adapter: PageRailAdapter) {
    this.root = document.createElement('div');
    this.root.className = 'page-minimap';
    this.root.tabIndex = 0;
    this.root.setAttribute('role', 'listbox');
    this.root.setAttribute('aria-label', t('pageRail.list'));
    this.spacer = document.createElement('div');
    this.spacer.className = 'page-minimap-spacer';
    this.root.append(this.spacer);
    this.rail.append(this.root);

    const signal = this.events.signal;
    this.root.addEventListener('scroll', () => {
      if (!this.shown) return;
      this.windowCards();
      this.armThumbnails();
    }, { passive: true, signal });
    // 手动浏览：滚轮 / 拖动 / 键盘选页都上保护锁，当前页变化不反抢滚动位置。
    this.root.addEventListener('wheel', () => this.lock(), { passive: true, signal });
    this.root.addEventListener('pointerdown', event => {
      this.lock();
      const card = (event.target as Element | null)?.closest('.page-minimap-card');
      this.dragPage = card ? Number((card as HTMLElement).dataset.page) : 0;
    }, { signal });
    this.root.addEventListener('pointermove', event => {
      if (!this.dragPage || !(event.buttons & 1)) return;
      const card = (event.target as Element | null)?.closest('.page-minimap-card');
      const page = card ? Number((card as HTMLElement).dataset.page) : 0;
      if (!page || page === this.dragPage) return;
      this.dragPage = page;
      this.activate(page);
    }, { signal });
    const endDrag = (): void => { this.dragPage = 0; };
    this.root.addEventListener('pointerup', endDrag, { signal });
    this.root.addEventListener('pointercancel', endDrag, { signal });
    this.root.addEventListener('keydown', event => this.onKey(event), { signal });
    if (typeof ResizeObserver !== 'undefined') {
      this.resizeObserver = new ResizeObserver(() => { if (this.shown) this.windowCards(); });
      this.resizeObserver.observe(this.root);
    }
    this.sync();
  }

  /** 宿主按帧合并调用：页数 / 当前页 / 几何变化都从这里进入。 */
  sync(): void {
    if (!this.shown) return;
    const count = Math.max(0, Math.trunc(this.adapter.pageCount()) || 0);
    if (count !== this.count) {
      this.count = count;
      this.spacer.style.height = `${count * PAGE_MINIMAP_SLOT}px`;
      if (this.current > count) this.current = clampPage(this.current, count);
    }
    this.current = clampPage(this.adapter.currentPage(), this.count);
    // 旋转等几何变化后先淘汰旧宽高比 / 旧版式的位图，再建卡，避免新卡贴回旧方向的缩略图。
    this.pruneStaleCache();
    this.windowCards();
    this.refreshStaleCards();
    this.applyCurrent();
    if (!this.locked()) this.reveal(this.current);
    this.armThumbnails();
  }

  setVisible(visible: boolean): void {
    this.shown = visible;
    this.root.style.display = visible ? '' : 'none';
    if (!visible) {
      this.clearThumbTimer();
      this.abortAll();
    } else {
      this.sync();
    }
  }

  /** 分页小地图不参与「短文档自动收起」：单页文档也保留页号与跳页入口。 */
  setAutoHideShort(short: boolean): void { void short; }

  remove(): void {
    this.clearThumbTimer();
    this.cancelIdle();
    this.abortAll();
    this.queue = [];
    this.resizeObserver?.disconnect();
    this.resizeObserver = null;
    this.events.abort();
    this.cards.clear();
    this.cache.clear();
    this.root.remove();
  }

  /** 当前页高亮：只改已在窗口内的卡片（窗口外卡片本就不该存在）。 */
  private applyCurrent(): void {
    for (const [page, card] of this.cards) {
      const active = page === this.current;
      if (card.classList.contains('is-current') !== active) card.classList.toggle('is-current', active);
      if (active) card.setAttribute('aria-selected', 'true'); else card.removeAttribute('aria-selected');
    }
  }

  /** 可见窗口（含 overscan）重建卡片池；移出窗口的卡片立即取消其缩略图任务。 */
  private windowCards(): void {
    if (!this.shown || !this.count) {
      for (const page of [...this.cards.keys()]) this.dropCard(page);
      return;
    }
    const height = this.root.clientHeight;
    const perScreen = Math.max(1, Math.ceil(height / PAGE_MINIMAP_SLOT));
    const size = Math.min(MAX_CARDS, perScreen + OVERSCAN * 2);
    const first = Math.floor(this.root.scrollTop / PAGE_MINIMAP_SLOT);
    const start = Math.min(Math.max(0, first - OVERSCAN), Math.max(0, this.count - size));
    const end = Math.min(this.count, start + size);
    for (const page of [...this.cards.keys()]) {
      if (page < start + 1 || page > end) this.dropCard(page);
    }
    for (let page = start + 1; page <= end; page++) {
      if (!this.cards.has(page)) this.addCard(page);
    }
  }

  private dropCard(page: number): void {
    const card = this.cards.get(page);
    if (!card) return;
    this.abortPage(page);
    card.remove();
    this.cards.delete(page);
  }

  private addCard(page: number): void {
    const card = document.createElement('div');
    card.className = 'page-minimap-card';
    card.dataset.page = String(page);
    card.setAttribute('role', 'option');
    card.style.top = `${(page - 1) * PAGE_MINIMAP_SLOT}px`;
    card.style.height = `${PAGE_MINIMAP_SLOT - 10}px`;
    const info = this.adapter.pageInfo?.(page);
    const ratio = this.ratioOf(info);
    const thumb = document.createElement('div');
    thumb.className = 'page-minimap-thumb';
    thumb.style.setProperty('--page-ratio', String(ratio));
    thumb.append(this.lines(info));
    if (this.adapter.renderThumbnail) {
      const canvas = document.createElement('canvas');
      canvas.className = 'page-minimap-canvas';
      canvas.width = THUMB_WIDTH;
      canvas.height = Math.max(1, Math.round(THUMB_WIDTH / ratio));
      thumb.append(canvas);
      const cached = this.cache.get(page);
      if (cached) this.blit(cached.canvas, canvas, card, cached.version);
    }
    const no = document.createElement('span');
    no.className = 'page-minimap-no';
    no.textContent = tf('pageRail.page', page);
    card.append(thumb, no);
    if (info?.label) {
      card.classList.add('has-label');
      const label = document.createElement('span');
      label.className = 'page-minimap-label';
      label.textContent = info.label;
      label.title = info.label;
      card.append(label);
    }
    card.addEventListener('click', event => {
      event.preventDefault();
      this.activate(page);
    }, { signal: this.events.signal });
    this.spacer.append(card);
    this.cards.set(page, card);
  }

  private ratioOf(info: PageRailItem | undefined): number {
    return info?.aspectRatio && Number.isFinite(info.aspectRatio) && info.aspectRatio > 0 ? info.aspectRatio : Math.SQRT1_2;
  }

  /** 缩略图的版式版本：视图报告的用户旋转等；视图不报告时恒为 0。 */
  private thumbVersion(): string { return String(this.adapter.thumbnailVersion?.() ?? 0); }

  /** 缓存位图按绘制时的宽高比与版式版本记账；旋转后二者任一变了就淘汰，避免贴回旧方向的缩略图。 */
  private pruneStaleCache(): void {
    const pageInfo = this.adapter.pageInfo;
    const version = this.thumbVersion();
    for (const [page, entry] of this.cache) {
      if (entry.version !== version || (pageInfo && Math.abs(entry.ratio - this.ratioOf(pageInfo(page))) > 1e-6)) this.cache.delete(page);
    }
  }

  /**
   * 窗口内卡片跟随新的页宽高比重设画布；版式版本变了（如旋转 180°，宽高比不变）则作废已贴的缩略图。
   * 两者都作废该页的缓存与在途绘制，随后的缩略图请求按新版本重画。
   */
  private refreshStaleCards(): void {
    const version = this.thumbVersion();
    for (const [page, card] of this.cards) {
      const thumb = card.querySelector<HTMLElement>('.page-minimap-thumb');
      const canvas = thumb?.querySelector<HTMLCanvasElement>('.page-minimap-canvas');
      if (!thumb || !canvas) continue;
      const ratio = this.ratioOf(this.adapter.pageInfo?.(page));
      const reratio = !!this.adapter.pageInfo && Math.abs(Number(thumb.style.getPropertyValue('--page-ratio')) - ratio) > 1e-6;
      const repainted = card.classList.contains('has-thumb') && card.dataset.thumbVersion !== version;
      if (!reratio && !repainted) continue;
      this.abortPage(page);
      if (reratio) {
        thumb.style.setProperty('--page-ratio', String(ratio));
        canvas.width = THUMB_WIDTH;
        canvas.height = Math.max(1, Math.round(THUMB_WIDTH / ratio));
      }
      this.cache.delete(page);
      card.classList.remove('has-thumb');
    }
  }

  /** 纯 CSS 版式骨架：有 previewLines 用真实行宽比，否则按格式给默认纸卡。 */
  private lines(info: PageRailItem | undefined): HTMLElement {
    const host = document.createElement('span');
    host.className = 'page-minimap-lines';
    const widths = info?.previewLines?.length
      ? info.previewLines.slice(0, 6)
      : DEFAULT_LINES;
    for (const width of widths) {
      const line = document.createElement('span');
      line.className = 'page-minimap-line';
      const pct = Math.min(1, Math.max(0.2, Number(width) || 0.2));
      line.style.width = `${Math.round(pct * 100)}%`;
      host.append(line);
    }
    return host;
  }

  private activate(page: number): void {
    const target = clampPage(page, this.count);
    this.current = target;
    this.applyCurrent();
    this.reveal(target, true);
    void this.adapter.jumpToPage(target);
  }

  private onKey(event: KeyboardEvent): void {
    let target: number;
    switch (event.key) {
      case 'ArrowDown': target = this.current + 1; break;
      case 'ArrowUp': target = this.current - 1; break;
      case 'Home': target = 1; break;
      case 'End': target = this.count; break;
      default: return;
    }
    event.preventDefault();
    this.lock();
    this.activate(target);
  }

  private lock(): void { this.lockUntil = Date.now() + MANUAL_LOCK_MS; }
  private locked(): boolean { return Date.now() < this.lockUntil; }

  /** 把当前页滚入可见区；force 为真时（用户选页）不受保护锁限制。 */
  private reveal(page: number, force = false): void {
    if (!force && this.locked()) return;
    const height = this.root.clientHeight;
    if (height <= 0) return;
    const top = (page - 1) * PAGE_MINIMAP_SLOT;
    const bottom = top + PAGE_MINIMAP_SLOT;
    if (top < this.root.scrollTop) this.root.scrollTop = top;
    else if (bottom > this.root.scrollTop + height) this.root.scrollTop = bottom - height;
    this.windowCards();
    this.applyCurrent();
  }

  // ---- 缩略图队列（仅实现 renderThumbnail 的适配器，即 PDF）----
  private armThumbnails(): void {
    if (!this.shown || !this.adapter.renderThumbnail) return;
    this.clearThumbTimer();
    this.thumbTimer = window.setTimeout(() => {
      this.thumbTimer = null;
      this.requestVisibleThumbnails();
    }, THUMB_DEBOUNCE_MS);
  }

  /** 只请求真正可见（不含 overscan）且尚无缓存的卡片；滚出可见区的排队任务立即取消。 */
  private requestVisibleThumbnails(): void {
    if (!this.shown || !this.adapter.renderThumbnail || !this.count) return;
    const height = this.root.clientHeight;
    const first = Math.floor(this.root.scrollTop / PAGE_MINIMAP_SLOT) + 1;
    const last = Math.min(this.count, Math.ceil((this.root.scrollTop + height) / PAGE_MINIMAP_SLOT));
    const wanted = new Set<number>();
    for (let page = Math.max(1, first); page <= last; page++) wanted.add(page);
    for (const job of [...this.queue]) {
      if (!wanted.has(job.page)) {
        job.controller.abort();
        this.queue = this.queue.filter(item => item !== job);
      }
    }
    if (this.inflight && !wanted.has(this.inflight.page)) this.inflight.controller.abort();
    for (const page of wanted) {
      if (this.cache.has(page) || this.isQueued(page) || this.inflight?.page === page) continue;
      const card = this.cards.get(page);
      if (!card?.querySelector('.page-minimap-canvas')) continue;
      this.queue.push({ page, controller: new AbortController() });
    }
    this.schedulePump();
  }

  private isQueued(page: number): boolean { return this.queue.some(job => job.page === page); }

  private schedulePump(): void {
    if (this.idleHandle !== null) return;
    if (typeof window.requestIdleCallback === 'function') {
      this.idleIsIdleCallback = true;
      this.idleHandle = window.requestIdleCallback(() => { this.idleHandle = null; this.pump(); }, { timeout: 200 });
    } else {
      // 没有 requestIdleCallback 的运行时退到 0ms 定时器：仍排在当前绘制与用户输入之后。
      this.idleIsIdleCallback = false;
      this.idleHandle = window.setTimeout(() => { this.idleHandle = null; this.pump(); }, 0);
    }
  }

  private cancelIdle(): void {
    if (this.idleHandle === null) return;
    if (this.idleIsIdleCallback) window.cancelIdleCallback(this.idleHandle);
    else clearTimeout(this.idleHandle);
    this.idleHandle = null;
  }

  /** 并发=1：一次只跑一个任务，完成后让出再取下一个。 */
  private pump(): void {
    this.idleHandle = null;
    if (!this.shown || this.inflight || !this.adapter.renderThumbnail) return;
    const job = this.queue.shift();
    if (!job) return;
    if (job.controller.signal.aborted) { this.schedulePump(); return; }
    const card = this.cards.get(job.page);
    const canvas = card?.querySelector<HTMLCanvasElement>('canvas') ?? null;
    if (!card || !canvas) { this.schedulePump(); return; }
    this.inflight = job;
    const version = this.thumbVersion();
    let task: Promise<void>;
    try {
      task = Promise.resolve(this.adapter.renderThumbnail(job.page, canvas, job.controller.signal));
    } catch {
      task = Promise.resolve();
    }
    task.then(() => {
      if (job.controller.signal.aborted || this.cards.get(job.page) !== card) return;
      // 绘制期间版式又变了（例如连续旋转）：这一张已是旧方向，不贴，再排一次请求按新版本重画
      if (version !== this.thumbVersion()) { this.armThumbnails(); return; }
      card.dataset.thumbVersion = version;
      card.classList.add('has-thumb');
      const ratio = Number(card.querySelector<HTMLElement>('.page-minimap-thumb')?.style.getPropertyValue('--page-ratio'));
      this.remember(job.page, canvas, Number.isFinite(ratio) && ratio > 0 ? ratio : Math.SQRT1_2, version);
    }).catch(() => { /* 取消或绘制失败：保留纸卡骨架 */ }).finally(() => {
      if (this.inflight === job) this.inflight = null;
      if (this.shown) this.schedulePump();
    });
  }

  /** 已绘制的画布进 LRU；卡片被回收后再次进入窗口直接贴回，不重复渲染。 */
  private remember(page: number, canvas: HTMLCanvasElement, ratio: number, version: string): void {
    const copy = document.createElement('canvas');
    copy.width = canvas.width;
    copy.height = canvas.height;
    const context = copy.getContext('2d');
    if (!context) return;
    try { context.drawImage(canvas, 0, 0); } catch { return; }
    this.cache.delete(page);
    this.cache.set(page, { canvas: copy, ratio, version });
    while (this.cache.size > THUMB_CACHE_MAX) {
      const oldest = this.cache.keys().next().value;
      if (oldest === undefined) break;
      this.cache.delete(oldest);
    }
  }

  private blit(source: HTMLCanvasElement, target: HTMLCanvasElement, card: HTMLElement, version: string): void {
    target.width = source.width;
    target.height = source.height;
    const context = target.getContext('2d');
    if (!context) return;
    try { context.drawImage(source, 0, 0); } catch { /* 画布复制失败时保留骨架 */ }
    card.dataset.thumbVersion = version;
    card.classList.add('has-thumb');
  }

  private abortPage(page: number): void {
    for (const job of this.queue) if (job.page === page) job.controller.abort();
    this.queue = this.queue.filter(job => job.page !== page);
    if (this.inflight?.page === page) this.inflight.controller.abort();
  }

  private abortAll(): void {
    for (const job of this.queue) job.controller.abort();
    this.queue = [];
    this.inflight?.controller.abort();
  }

  private clearThumbTimer(): void {
    if (this.thumbTimer === null) return;
    clearTimeout(this.thumbTimer);
    this.thumbTimer = null;
  }
}
