// 幻灯片卡片视图。图片走 data: URL，不改内容安全策略。
import { pptxMedia, pptxSlides, type FindOptions, type PptxDeck, type PptxSlide } from '../common/ipc';
import { findAllIn } from '../common/findall';
import { pptxLimitLabel, t as $t } from '../common/i18n';
import { FindBar } from '../text-view/findbar';
import type { PageRailAdapter, PageRailItem } from '../common/rail-surface';

const ZOOM_MIN = 0.5;
const ZOOM_MAX = 2;
const ZOOM_STEP = 0.1;
const IMAGE_BUDGET = 64 * 1024 * 1024;
const PRELOAD_PX = 600;
const MEDIA_LIMIT = 16 * 1024 * 1024;

/** 包内条目扩展名到 MIME 的映射（字节头无法识别时的回退）。 */
const EXT_MIME: Record<string, string> = {
  png: 'image/png', jpeg: 'image/jpeg', jpg: 'image/jpeg', gif: 'image/gif',
  webp: 'image/webp', bmp: 'image/bmp', emf: 'image/emf', wmf: 'image/wmf',
};

function entryMime(entry: string): string | null {
  return EXT_MIME[entry.slice(entry.lastIndexOf('.') + 1).toLowerCase()] ?? null;
}

/** 字节头嗅探图片格式：docx/pptx 包内媒体扩展名常不可信，按实际内容判定 MIME。 */
export function sniffMediaMime(base64: string): string | null {
  const bytes = decodeBase64Prefix(base64, 48);
  if (bytes.length >= 4 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return 'image/png';
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (bytes.length >= 6 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38) return 'image/gif';
  if (bytes.length >= 12 && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46
    && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) return 'image/webp';
  if (bytes.length >= 2 && bytes[0] === 0x42 && bytes[1] === 0x4d) return 'image/bmp';
  // EMF 头：EMR_HEADER 记录 + 偏移 40 处的签名 " EMF"
  if (bytes.length >= 44 && bytes[0] === 0x01 && bytes[40] === 0x20 && bytes[41] === 0x45 && bytes[42] === 0x4d && bytes[43] === 0x46) return 'image/emf';
  return null;
}

/** 解码 base64 前缀（补齐到 4 的倍数）；无效输入返回已能解出的部分或空数组。 */
function decodeBase64Prefix(base64: string, byteCount: number): Uint8Array {
  const chars = Math.min(base64.length, Math.ceil((byteCount * 4) / 3) + 4);
  let chunk = base64.slice(0, chars).replace(/[^A-Za-z0-9+/=]/g, '');
  chunk = chunk.slice(0, chunk.length - (chunk.length % 4));
  if (!chunk) return new Uint8Array(0);
  try {
    const binary = atob(chunk);
    const out = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
    return out;
  } catch {
    return new Uint8Array(0);
  }
}

export interface PptxViewOpts {
  flash(msg: string): void;
  onFallback(path: string, reason: unknown): void;
}

export class PptxView {
  zoom = 1;
  page = 1;
  private host: HTMLElement;
  private path: string;
  private opts: PptxViewOpts;
  private root: HTMLElement | null = null;
  private cards: HTMLElement | null = null;
  private deck: PptxDeck | null = null;
  private notesCollapsed = false;
  private imageCache = new Map<string, { url: string; bytes: number }>();
  private imageBytes = 0;
  private imageObserver: IntersectionObserver | null = null;
  private findHits: HTMLElement[] = [];
  private findIndex = -1;
  private findBar: FindBar | null = null;
  private findKey = '';
  private cancelled = false;
  private destroyed = false;
  private loadToken = 0;
  onCurrent?: (key: string | number) => void;
  onNavigationChange?: () => void;
  /** 分页文档右轨：幻灯片就绪后请求对账；当前页变化时请求右轨同步。 */
  onRailChange?: () => void;
  onRailSync?: () => void;
  /** 稳定适配器：重挂后仍从 this.deck / this.page 读取当前状态，宿主无需重建组件。 */
  private pageRail?: PageRailAdapter;

  constructor(host: HTMLElement, path: string, opts: PptxViewOpts) {
    this.host = host;
    this.path = path;
    this.opts = opts;
  }

  async mount(): Promise<void> {
    const token = ++this.loadToken;
    this.cancelled = false;
    this.host.replaceChildren();
    const loading = document.createElement('div');
    loading.className = 'pptx-loading';
    loading.setAttribute('role', 'status');
    loading.textContent = $t('pptx.loading');
    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.className = 'pptx-cancel';
    cancel.dataset.action = 'cancel';
    cancel.textContent = $t('pptx.cancel');
    cancel.addEventListener('click', () => this.cancel(token));
    loading.append(cancel);
    this.host.append(loading);
    try {
      const deck = await pptxSlides(this.path);
      if (this.destroyed || this.cancelled || token !== this.loadToken) return;
      this.deck = deck;
      this.render(deck);
    } catch (err) {
      if (this.destroyed || this.cancelled || token !== this.loadToken) return;
      this.host.replaceChildren();
      this.opts.onFallback(this.path, err);
    }
  }

  destroy(): void {
    this.destroyed = true;
    this.loadToken++;
    // 查找栏在 document 上挂着捕获阶段的键盘监听，只有 hide() 会摘掉它
    this.findBar?.hide();
    this.findBar = null;
    this.imageObserver?.disconnect();
    this.imageObserver = null;
    this.imageCache.clear();
    this.imageBytes = 0;
    this.host.replaceChildren();
  }

  setFontSize(fs: number): void {
    this.root?.style.setProperty('--pptx-fs', `${fs}px`);
  }

  openFindBar(seed = ''): void {
    if (!this.deck || !this.cards || !this.root) return;
    if (!this.findBar) {
      this.findBar = new FindBar({
        run: async (needle, opts, dir, _count, jump) => {
          const key = `${needle}\0${opts.caseSensitive}/${opts.wholeWord}/${opts.regex}`;
          if (key !== this.findKey) {
            this.paintFind(needle, opts);
            this.findKey = key;
            this.findIndex = -1;
          }
          if (jump && this.findHits.length) {
            this.findIndex = this.findIndex < 0
              ? (dir === 1 ? 0 : this.findHits.length - 1)
              : (this.findIndex + dir + this.findHits.length) % this.findHits.length;
            this.markCurrentHit();
          }
          return {
            hit: this.findIndex >= 0 ? { line: this.findIndex + 1, col: 0 } : null,
            counts: { total: this.findHits.length, before: this.findIndex >= 0 ? this.findIndex : null },
          };
        },
      });
      this.root.prepend(this.findBar.el);
    }
    this.findBar.show(seed);
  }

  private paintFind(needle: string, opts: FindOptions): void {
    this.clearHits();
    if (!needle || !this.cards) return;
    // 复用全软件统一的匹配器 findAllIn：正则带全局标志并正确越过零长命中，字面量按原字符折叠且保留
    // UTF-16 偏移。不能拿 buildFindRegex 的结果直接做 exec 循环——那个正则不带 g，有一处命中就永远
    // 返回同一处，循环不结束，内存一直涨到进程崩溃（真实使用中在幻灯片视图查找任何能命中的词都会卡死）。
    const rangesOf = (text: string): Array<{ from: number; to: number }> => {
      try {
        return findAllIn(text, needle, opts);
      } catch {
        return []; // 非法正则：不高亮，与查找条的报错口径一致
      }
    };
    this.cards.querySelectorAll<HTMLElement>('.pptx-card-title, .pptx-card-sub, .pptx-bullet, .pptx-notes p, .pptx-table td').forEach(el => {
      const text = el.textContent ?? '';
      const parts: Array<string | HTMLElement> = [];
      let cursor = 0;
      for (const { from, to } of rangesOf(text)) {
        if (to <= from) continue; // 零长命中（如 `x*`）不画空标记
        const mark = document.createElement('mark');
        mark.className = 'pptx-find-hit';
        mark.dataset.findHit = '1';
        mark.textContent = text.slice(from, to);
        parts.push(text.slice(cursor, from), mark);
        this.findHits.push(mark);
        cursor = to;
      }
      if (!parts.length) return;
      parts.push(text.slice(cursor));
      el.textContent = '';
      el.append(...parts);
    });
  }

  findStep(direction: 1 | -1): void {
    if (!this.findHits.length) return;
    this.findIndex = (this.findIndex + direction + this.findHits.length) % this.findHits.length;
    this.markCurrentHit();
  }

  outline(): Array<{ key: number; name: string; level: number }> {
    return (this.deck?.slides ?? []).map((slide, index) => ({
      key: index,
      name: this.outlineName(slide),
      level: 0,
    }));
  }

  revealOutline(key: string | number): void {
    const index = Number(key);
    if (Number.isFinite(index)) this.reveal(index);
  }

  private cancel(token: number): void {
    if (token !== this.loadToken) return;
    this.cancelled = true;
    this.loadToken++;
    this.host.replaceChildren();
  }

  private render(deck: PptxDeck): void {
    this.host.replaceChildren();
    const root = document.createElement('div');
    root.className = 'pptx-view';
    root.dataset.zoom = String(this.zoom);
    const cards = document.createElement('div');
    cards.className = 'pptx-cards';
    deck.slides.forEach((slide, index) => { cards.append(this.card(slide, index)); });
    const pager = this.pager(deck.slides.length);
    root.append(cards, pager);
    root.addEventListener('wheel', event => {
      if (!event.ctrlKey) return;
      event.preventDefault();
      this.setZoom(this.zoom + (event.deltaY < 0 ? ZOOM_STEP : -ZOOM_STEP));
    }, { passive: false });
    this.root = root;
    this.cards = cards;
    this.host.append(root);
    cards.addEventListener('scroll', () => this.syncPageFromScroll(), { passive: true });
    this.watchImages();
    this.onNavigationChange?.();
    this.onRailChange?.();
    // 同一实例重挂时宿主沿用原租约，补一次同步刷新页数 / 当前页。
    this.onRailSync?.();
  }

  private card(slide: PptxSlide, index: number): HTMLElement {
    const card = document.createElement('article');
    card.className = 'pptx-card' + (slide.hidden ? ' hidden-slide' : '');
    if (slide.hidden) {
      const badge = document.createElement('span');
      badge.className = 'pptx-hidden';
      badge.textContent = $t('pptx.hidden');
      card.append(badge);
    }
    card.dataset.slide = String(slide.no);
    card.dataset.index = String(index);
    card.style.aspectRatio = `${this.deck?.slideW || 16} / ${this.deck?.slideH || 9}`;
    const title = document.createElement('h2');
    title.className = 'pptx-card-title';
    title.textContent = slide.title;
    const sub = document.createElement('p');
    sub.className = 'pptx-card-sub';
    sub.textContent = slide.subtitle;
    card.append(title, sub);
    if (slide.bullets.length) {
      const list = document.createElement('ul');
      list.className = 'pptx-bullets';
      for (const bullet of slide.bullets) {
        const item = document.createElement('li');
        item.className = 'pptx-bullet';
        item.dataset.level = String(bullet.level);
        item.textContent = bullet.text;
        list.append(item);
      }
      card.append(list);
    }
    if (slide.table) {
      const table = document.createElement('table');
      table.className = 'pptx-table';
      for (const row of slide.table) {
        const tr = document.createElement('tr');
        for (const cell of row) {
          const td = document.createElement('td');
          td.textContent = cell;
          tr.append(td);
        }
        table.append(tr);
      }
      card.append(table);
    }
    for (const image of slide.images) {
      const fig = document.createElement('figure');
      const oversized = image.bytes > MEDIA_LIMIT;
      const unsupported = !image.mime;
      fig.className = oversized || unsupported ? 'pptx-img-missing' : 'pptx-img';
      fig.dataset.entry = image.entry;
      if (oversized) fig.textContent = $t('pptx.imageLimit');
      else if (unsupported) fig.textContent = $t('pptx.imageUnsupported');
      card.append(fig);
    }
    if (slide.notes) {
      const notes = document.createElement('section');
      notes.className = 'pptx-notes' + (this.notesCollapsed ? ' collapsed' : '');
      const toggle = document.createElement('button');
      toggle.type = 'button';
      toggle.className = 'pptx-notes-toggle';
      toggle.textContent = $t('pptx.notes');
      toggle.addEventListener('click', () => {
        this.notesCollapsed = !this.notesCollapsed;
        this.root?.querySelectorAll('.pptx-notes').forEach(el => { el.classList.toggle('collapsed', this.notesCollapsed); });
      });
      const body = document.createElement('p');
      body.textContent = slide.notes;
      notes.append(toggle, body);
      card.append(notes);
    }
    if (slide.limits.length) {
      const limit = document.createElement('div');
      limit.className = 'pptx-limit';
      limit.textContent = slide.limits.map(pptxLimitLabel).join(', ');
      card.append(limit);
    }
    return card;
  }

  private pager(count: number): HTMLElement {
    const bar = document.createElement('div');
    bar.className = 'pptx-pager';
    const prev = document.createElement('button');
    prev.type = 'button';
    prev.textContent = $t('pptx.prev');
    prev.addEventListener('click', () => this.step(-1));
    const input = document.createElement('input');
    input.className = 'pptx-page-input';
    input.type = 'number';
    input.min = '1';
    input.max = String(count);
    input.value = '1';
    input.addEventListener('change', () => this.reveal(Number(input.value) - 1));
    input.addEventListener('keydown', event => {
      if (event.key === 'Enter') this.reveal(Number(input.value) - 1);
    });
    const next = document.createElement('button');
    next.type = 'button';
    next.textContent = $t('pptx.next');
    next.addEventListener('click', () => this.step(1));
    bar.append(prev, input, next);
    bar.addEventListener('keydown', event => {
      if (event.target === input) return;
      if (event.key === 'ArrowLeft') { event.preventDefault(); this.step(-1); }
      if (event.key === 'ArrowRight') { event.preventDefault(); this.step(1); }
    });
    return bar;
  }

  get ready(): boolean { return this.deck !== null && !this.destroyed; }

  /** 分页文档右轨协议：幻灯片未就绪前返回 null（宿主视为未占有，渲染完成后再对账）。 */
  pageRailAdapter(): PageRailAdapter | null {
    if (!this.deck || this.destroyed) return null;
    this.pageRail ??= {
      kind: 'pages',
      pageCount: () => this.deck?.slides.length ?? 0,
      currentPage: () => Math.min(this.deck?.slides.length ?? 1, Math.max(1, this.page)),
      pageInfo: (page: number): PageRailItem | undefined => {
        const deck = this.deck;
        const slide = deck?.slides[Math.trunc(page) - 1];
        if (!deck || !slide) return undefined;
        const ratio = deck.slideW > 0 && deck.slideH > 0 ? deck.slideW / deck.slideH : 16 / 9;
        const previewLines = slide.bullets.slice(0, 6).map((bullet, index) =>
          bullet.level > 0 ? 0.56 : Math.max(0.35, 0.92 - index * 0.06));
        return { page: slide.no, label: slide.title || undefined, aspectRatio: ratio, previewLines };
      },
      jumpToPage: (page: number) => {
        const count = this.deck?.slides.length ?? 0;
        if (count) this.reveal(Math.min(count, Math.max(1, Math.trunc(page))) - 1);
      },
    }; return this.pageRail;
  }

  stepPage(delta: 1 | -1): void {
    this.step(delta);
  }

  private step(delta: number): void {
    if (!this.deck) return;
    this.reveal(Math.min(this.deck.slides.length - 1, Math.max(0, this.page - 1 + delta)));
  }

  private reveal(index: number): void {
    const card = this.cards?.querySelector<HTMLElement>(`[data-index="${index}"]`);
    if (!card) return;
    card.scrollIntoView({ block: 'start' });
    if (this.markCurrent(index)) this.onRailSync?.();
  }

  /** 滚动卡片列表时，以视口顶边所在的那张幻灯片更新当前页；只改状态，不再滚动。 */
  private syncPageFromScroll(): void {
    const cards = this.cards;
    if (!cards || !this.deck) return;
    const elements = Array.from(cards.querySelectorAll<HTMLElement>('.pptx-card'));
    if (!elements.length) return;
    // 最后一张卡片常常滚不到容器顶边：短文档里把列表拉到底，它仍停在半屏，视口顶边之上
    // 还是上一张。此时按「顶边所在卡片」算会把页码改回上一页——跳页后页码随即回退正是
    // 这条路径。列表已触底就按最后一张计。
    const atBottom = cards.scrollHeight > cards.clientHeight
      && cards.scrollTop + cards.clientHeight >= cards.scrollHeight - 1;
    let index = atBottom ? elements.length - 1 : 0;
    if (!atBottom) {
      // 以滚动容器的内容盒上沿为基准（扣掉边框与内边距）：卡片贴到内容区顶部时，
      // 它是落在这个内边距之后，而不是与容器边框盒上沿重合。
      const style = getComputedStyle(cards);
      const top = cards.getBoundingClientRect().top + cards.clientTop + (Number.parseFloat(style.paddingTop) || 0);
      for (let at = 0; at < elements.length; at++) {
        if (elements[at].getBoundingClientRect().top - top <= 1) index = at;
      }
    }
    if (this.markCurrent(index)) this.onRailSync?.();
  }

  /** 把第 index 张卡片标成当前页并同步页码框 / 右轨；返回页码是否真的变了。 */
  private markCurrent(index: number): boolean {
    const changed = index + 1 !== this.page;
    this.cards?.querySelectorAll('.pptx-card').forEach(el => {
      el.classList.remove('is-current');
      el.removeAttribute('aria-current');
    });
    const card = this.cards?.querySelector<HTMLElement>(`[data-index="${index}"]`);
    if (card) {
      card.classList.add('is-current');
      card.setAttribute('aria-current', 'true');
    }
    this.page = index + 1;
    const input = this.root?.querySelector<HTMLInputElement>('.pptx-page-input');
    if (input) input.value = String(this.page);
    if (changed) this.onCurrent?.(index);
    return changed;
  }

  setZoom(next: number): void {
    this.zoom = Math.round(Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, next)) * 10) / 10;
    if (this.root) this.root.dataset.zoom = String(this.zoom);
    this.cards?.querySelectorAll<HTMLElement>('.pptx-card').forEach(card => {
      card.style.width = `${Math.round(this.zoom * 100)}%`;
    });
  }

  private watchImages(): void {
    if (!this.cards || typeof IntersectionObserver === 'undefined') return;
    this.imageObserver = new IntersectionObserver(entries => {
      for (const entry of entries) {
        const fig = entry.target as HTMLElement;
        const name = fig.dataset.entry;
        if (!name) continue;
        if (entry.isIntersecting) void this.loadImage(fig, name);
        else this.releaseImage(fig, name);
      }
    }, { root: this.cards, rootMargin: `${PRELOAD_PX}px` });
    this.cards.querySelectorAll('.pptx-img').forEach(fig => { this.imageObserver?.observe(fig); });
  }

  private async loadImage(fig: HTMLElement, entry: string): Promise<void> {
    const cached = this.imageCache.get(entry);
    if (cached) {
      this.paint(fig, cached.url);
      return;
    }
    const token = this.loadToken;
    try {
      const data = await pptxMedia(this.path, entry);
      if (this.destroyed || token !== this.loadToken) return;
      const bytes = Math.ceil(data.length * 0.75);
      while (this.imageBytes + bytes > IMAGE_BUDGET && this.imageCache.size) {
        const entry = this.imageCache.entries().next();
        if (entry.done) break;
        const [oldest, dropped] = entry.value;
        this.imageBytes -= dropped.bytes;
        this.imageCache.delete(oldest);
        this.cards?.querySelectorAll<HTMLImageElement>(`img[data-entry="${CSS.escape(oldest)}"]`).forEach(img => { img.remove(); });
      }
      const mime = sniffMediaMime(data) ?? entryMime(entry);
      if (!mime) {
        fig.className = 'pptx-img-missing';
        fig.textContent = $t('pptx.imageMissing');
        return;
      }
      const url = `data:${mime};base64,${data}`;
      this.imageCache.set(entry, { url, bytes });
      this.imageBytes += bytes;
      this.paint(fig, url);
    } catch {
      if (this.destroyed || token !== this.loadToken) return;
      fig.className = 'pptx-img-missing';
      fig.textContent = $t('pptx.imageMissing');
    }
  }

  private releaseImage(fig: HTMLElement, entry: string): void {
    fig.querySelector('img')?.remove();
    if (this.cards?.querySelector(`img[data-entry="${CSS.escape(entry)}"]`)) return;
    const dropped = this.imageCache.get(entry);
    if (!dropped) return;
    this.imageBytes -= dropped.bytes;
    this.imageCache.delete(entry);
  }

  private paint(fig: HTMLElement, url: string): void {
    fig.textContent = '';
    const img = document.createElement('img');
    img.dataset.entry = fig.dataset.entry ?? '';
    img.src = url;
    img.alt = '';
    fig.append(img);
  }

  private clearHits(): void {
    this.cards?.querySelectorAll('mark.pptx-find-hit').forEach(mark => {
      const parent = mark.parentElement;
      if (!parent) return;
      parent.replaceChildren(parent.textContent ?? '');
    });
    this.findHits = [];
    this.findIndex = -1;
  }

  private markCurrentHit(): void {
    this.findHits.forEach(hit => { hit.classList.remove('is-current'); });
    const current = this.findHits[this.findIndex];
    if (!current) return;
    current.classList.add('is-current');
    const card = current.closest('.pptx-card') as HTMLElement | null;
    if (card && typeof card.scrollIntoView === 'function') card.scrollIntoView({ block: 'nearest' });
  }

  private outlineName(slide: PptxSlide): string {
    const base = slide.title ? $t('pptx.outlineTitled').replace('{n}', String(slide.no)).replace('{title}', slide.title) : $t('pptx.outlinePage').replace('{n}', String(slide.no));
    return slide.hidden ? `${base} ${$t('pptx.hidden')}` : base;
  }
}
