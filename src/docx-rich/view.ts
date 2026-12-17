// docx-rich —— Word 富预览：docx-preview 渲染，失败回退文本投影。
// 模块经动态 import 挂载（app.ts 照 csv 模块模式），docx-preview 本身再动态 import
// ——仅预览模式加载，不进主 bundle。字节走 zasset 协议（照 pdf-view/engine.ts）。
// 守护：>100MiB 直接回退（与 Rust 包上限对齐）；渲染超时（20s）回退并如实提示。
import { t, tf } from '../common/i18n';
import { docxOpen, docxRevisionReport, fileStat, zassetUrl, type DocxRevisionRecord } from '../common/ipc';
import type { PageRailAdapter, PageRailItem, PageRailParticipant } from '../common/rail-surface';
import { DocxNavigation, type DocxOutlineEntry } from './navigation';
import { paginateDocxSections, type DocxPageRecord } from './paginator';

const DOCX_RICH_MAX_BYTES = 100 * 1024 * 1024;
const DOCX_RICH_RENDER_TIMEOUT_MS = 20_000;
/** 字体落定的等待上限：超时照常分页，不把渲染失败。 */
const DOCX_RICH_FONT_WAIT_MS = 2_000;

/** 字体落定后再分页：字形尺寸未定时量到的块高会按回退字体算，分页随之错位。 */
async function waitForDocumentFonts(ownerDocument: Document): Promise<void> {
  const fonts = ownerDocument.fonts as FontFaceSet | undefined;
  if (!fonts?.ready) return;
  await Promise.race([
    fonts.ready,
    new Promise<void>(resolve => setTimeout(resolve, DOCX_RICH_FONT_WAIT_MS)),
  ]);
}

interface RenderOptions {
  inWrapper: boolean;
  ignoreWidth: boolean;
  ignoreHeight: boolean;
  breakPages?: boolean;
  ignoreLastRenderedPageBreak?: boolean;
  useBase64URL?: boolean;
  renderAltChunks?: boolean;
  [key: string]: unknown;
}

/**
 * renderAsync 固定参数：内嵌图片/字体一律 data: URL（匹配 CSP 的 img-src/font-src data:，
 * 不建 blob: ObjectURL，关标签零残留）；禁用 altChunk 的 iframe srcdoc（可能拉远程内容）。
 * 同时开启 docx-preview 原生分页：带分页缓存的文档直接出多张纸，无缓存的连续正文
 * 再由 paginator 按块高度补齐。
 */
const RENDER_OPTIONS: RenderOptions = {
  inWrapper: true,
  ignoreWidth: false,
  ignoreHeight: false,
  breakPages: true,
  ignoreLastRenderedPageBreak: false,
  useBase64URL: true,
  renderAltChunks: false,
};

const XLINK_NS = 'http://www.w3.org/1999/xlink';
/** 允许交给系统浏览器的外链协议。其余（javascript: / file: / data: …）一律只拦截。 */
const EXTERNAL_PROTOCOL = /^(?:https?|mailto):/i;
/** 带协议头的 URL（scheme 判定；无 scheme 视为相对地址）。 */
const HAS_SCHEME = /^[a-z][a-z0-9+.-]*:/i;

type RenderModule = {
  renderAsync: (
    data: ArrayBuffer | Blob,
    bodyContainer: HTMLElement,
    styleContainer?: HTMLElement,
    options?: RenderOptions,
  ) => Promise<unknown>;
};

type ZoomMode = 'fit' | '100' | 'zoom';
const MIN_ZOOM = 0.25;
const MAX_ZOOM = 3;

/** docx-preview 富文档视图，布局 DOM 只渲染一次；缩放只更新包装层几何。 */
export class RichDocxView implements PageRailParticipant {
  private controller?: AbortController;
  private generation = 0;
  private destroyed = false;
  private scroll?: HTMLElement;
  private pageHost?: HTMLElement;
  private zoomHost?: HTMLElement;
  private navigation?: DocxNavigation;
  private resizeObserver?: ResizeObserver;
  private zoomMode: ZoomMode = 'fit';
  private scale = 1;
  private paper: 'theme' | 'white' = 'theme';
  private pages: DocxPageRecord[] = [];
  private currentPageIndex = 1;
  private syncScheduled = false;
  private info?: HTMLElement;
  private pageInput?: HTMLInputElement;
  private pageTotal?: HTMLElement;
  private revisions = false;
  private revOpen = false;
  private revRecords: DocxRevisionRecord[] | null = null;
  private revLoading = false;
  private revError = '';
  private revToken = 0;
  private revBar?: HTMLElement;
  private revDrawer?: HTMLElement;

  /** ReaderNavigation.onCurrent；旧 generation 销毁后不会再回调。 */
  onCurrent?: (key: string) => void;
  /** 分页完成（页数确定）后通知右轨宿主对账；每次挂载只触发一次。 */
  onRailChange?: () => void;
  /** 当前页随滚动 / 跳页变化后通知右轨同步高亮。 */
  onRailSync?: () => void;

  constructor(
    private host: HTMLElement,
    private path: string,
    private onFallbackToText: (path: string, reason: string) => void,
    private onNotice?: (msg: string) => void,
    /** 文档内 http(s)/mailto 外链交系统浏览器打开；缺省时外链只拦截不打开。 */
    private onOpenExternal?: (url: string) => void,
  ) {}

  /** 同类型改名后只换路径，已渲染的文档不重载。 */
  adoptPath(path: string): void { this.path = path; }

  async mount(): Promise<void> {
    if (this.destroyed) return;
    this.release();
    const generation = ++this.generation;
    const controller = new AbortController(); this.controller = controller;
    const wrap = document.createElement('div');
    wrap.className = 'docx-rich';
    const status = document.createElement('div');
    status.className = 'docx-rich-loading';
    status.setAttribute('role', 'status');
    status.textContent = t('docxRich.loading');
    wrap.append(status);
    this.host.replaceChildren(wrap);
    try {
      const stat = await fileStat(this.path);
      if (!this.current(generation)) return;
      if (stat.len > DOCX_RICH_MAX_BYTES) { this.fallback(tf('docxRich.tooLarge', (stat.len / 1048576).toFixed(0))); return; }
      // 安全预检必须在前端 fetch / JSZip 解压之前执行：Rust 侧 docx_open 先行执行 zip_bomb_precheck，
      // 拦截恶意压缩炸弹后再允许前端读取字节，同时复用返回的修订探测结果避免二次打开。
      const precheck = await docxOpen(this.path) as { revisions?: boolean };
      if (!this.current(generation)) return;
      const response = await fetch(zassetUrl(this.path), { signal: controller.signal });
      if (!response.ok) throw new Error('DOCX HTTP ' + response.status);
      const bytes = await response.arrayBuffer();
      if (!this.current(generation)) return;
      const mod = (await import('docx-preview')) as unknown as RenderModule;
      if (!this.current(generation)) return;
      const scroll = document.createElement('div');
      scroll.className = 'docx-rich-scroll';
      // 正文区域外壳：不随正文滚动，修订抽屉的定位容器（与正文 scroller 互为兄弟）——
      // 抽屉从后面的页打开时仍在原位可见，也不随内容滚走
      const bodyShell = document.createElement('div');
      bodyShell.className = 'docx-rich-body';
      const zoomHost = document.createElement('div');
      zoomHost.className = 'docx-rich-zoom';
      const pageHost = document.createElement('div');
      pageHost.className = 'docx-rich-pages';
      zoomHost.append(pageHost);
      scroll.append(zoomHost);
      bodyShell.append(scroll);
      // 离屏渲染与全量消毒：先在未挂入活 DOM 的 pageHost 上完成 renderAsync 与 sanitizeRenderedDom，
      // 确保文档内恶意 <style> / <img> / <link> 绝无机会在挂载瞬间发起外网请求，消毒完毕后再挂入活树。
      const timeout = new Promise<never>((_, reject) => {
        setTimeout(() => reject(new Error('DOCX_RICH_TIMEOUT')), DOCX_RICH_RENDER_TIMEOUT_MS);
      });
      const rendered = await Promise.race([
        mod.renderAsync(bytes, pageHost, undefined, RENDER_OPTIONS),
        timeout,
      ]);
      if (!this.current(generation)) return;
      this.scroll = scroll; this.zoomHost = zoomHost; this.pageHost = pageHost;
      this.clearImageFilters();
      sanitizeRenderedDom(pageHost);
      this.applyPaper();
      pageHost.addEventListener('click', this.onPageClick, { signal: this.events.signal });
      wrap.replaceChildren(bodyShell);
      // 暗色护眼配色覆写需要读取已挂载样式表的 CSSStyleSheet（style.sheet）；必须在安全消毒并挂载之后执行
      tagThemeContrastOverrides(pageHost);
      await waitForDocumentFonts(this.host.ownerDocument);
      if (!this.current(generation)) return;
      this.pages = paginateDocxSections(pageHost, rendered);
      this.currentPageIndex = 1;
      this.buildPageBar(wrap);
      scroll.addEventListener('scroll', this.onPageScroll, { passive: true, signal: this.events.signal });
      this.onRailChange?.();
      this.revisions = precheck.revisions === true;
      this.renderRevisionChrome();
      if (!this.current(generation)) return;
      this.installNavigation(generation);
      this.zoomMode = 'fit';
      this.applyZoom('fit');
      this.resizeObserver = typeof ResizeObserver !== 'undefined'
        ? new ResizeObserver(() => { if (this.zoomMode === 'fit') this.applyZoom('fit'); else this.navigation?.refreshGeometry(); })
        : undefined;
      this.resizeObserver?.observe(scroll);
      scroll.addEventListener('wheel', this.onWheel, { passive: false, signal: this.events.signal });
      this.onNotice?.(t('docxRich.scope'));
    } catch (error) {
      if (!this.current(generation)) return;
      const msg = String(error instanceof Error ? error.message : error);
      if (msg === 'DOCX_RICH_TIMEOUT') this.fallback(t('docxRich.timeout')); else this.fallback(msg);
    }
  }

  /** Current zoom state, useful to shell toolbars and tests. */
  get zoom(): { mode: ZoomMode; scale: number } { return { mode: this.zoomMode, scale: this.scale }; }
  get readerNavigation(): DocxNavigation | undefined { return this.navigation; }
  openFindBar(seed = ''): void { this.navigation?.openFindBar(seed); }
  findStep(dir: 1 | -1): void { this.navigation?.findStep(dir); }
  outline(): DocxOutlineEntry[] { return this.navigation?.outline() ?? []; }
  revealOutline(key: string | number): void { this.navigation?.revealOutline(key); }
  setZoom(scale: number, mode: ZoomMode = 'zoom'): void {
    this.zoomMode = mode;
    this.applyZoom(mode === 'fit' ? 'fit' : mode, scale);
  }
  zoom100(): void { this.setZoom(1, '100'); }
  zoomBy(factor: number): void { this.setZoom(this.scale * factor, 'zoom'); }
  get ready(): boolean { return !!this.pageHost && !this.destroyed; }

  pageCount(): number { return this.pages.length; }

  currentPage(): number {
    if (!this.pages.length) return 1;
    return Math.min(this.pages.length, Math.max(1, this.currentPageIndex));
  }

  /** 跳页：钳制到 [1, N]，按几何（含 transform: scale）精准滚到页首。 */
  jumpToPage(page: number): void {
    if (!this.scroll || !this.pages.length) return;
    const target = Math.min(this.pages.length, Math.max(1, Math.trunc(Number(page) || 1)));
    const record = this.pages[target - 1];
    const scrollRect = this.scroll.getBoundingClientRect();
    const rect = record.section.getBoundingClientRect();
    const top = Math.max(0, this.scroll.scrollTop + rect.top - scrollRect.top);
    if (typeof this.scroll.scrollTo === 'function') {
      try { this.scroll.scrollTo({ top, behavior: 'smooth' }); }
      catch { this.scroll.scrollTop = top; }
    } else this.scroll.scrollTop = top;
    this.setCurrentPage(target, true);
  }

  /** 分页完成前返回 null，宿主视为未占有右轨。 */
  pageRailAdapter(): PageRailAdapter | null {
    if (!this.pages.length) return null;
    return {
      kind: 'pages',
      pageCount: () => this.pageCount(),
      currentPage: () => this.currentPage(),
      pageInfo: (page: number): PageRailItem | undefined => {
        const record = this.pages[Math.trunc(page) - 1];
        if (!record) return undefined;
        return {
          page: record.page,
          label: record.label,
          aspectRatio: record.aspectRatio,
          previewLines: record.previewLines,
        };
      },
      jumpToPage: (page: number) => this.jumpToPage(page),
    };
  }

  fitToWindow(): void { this.setZoom(0, 'fit'); }
  toggleFitMode(): void { if (this.zoomMode === 'fit') this.zoom100(); else this.fitToWindow(); }

  /** 纸张：`theme` 跟主题，`white` 固定白纸。类加在 `.docx-rich-pages` 上。 */
  setPaper(paper: 'theme' | 'white'): void {
    this.paper = paper === 'white' ? 'white' : 'theme';
    this.applyPaper();
  }

  /** 修订抽屉。无报告时只说明原因，不回退阅读。 */
  toggleRevisions(open?: boolean): void {
    this.revOpen = open ?? !this.revOpen;
    this.ensureRevisionChrome();
    this.applyDrawer();
    if (this.revOpen) void this.loadRevisions();
    this.onRevisionsChanged?.();
  }

  /** 修订抽屉开合读数（壳层工具栏「修订明细」的选中态读它）。 */
  isRevisionsOpen(): boolean { return this.revOpen; }
  /** 抽屉开合变化时通知宿主刷新工具栏按下态（视图内的「查看修订明细」按钮也会切换抽屉）。 */
  onRevisionsChanged?: () => void;

  private readonly events = new AbortController();
  private readonly onWheel = (event: WheelEvent): void => {
    if (!event.ctrlKey && !event.metaKey) return;
    event.preventDefault();
    this.zoomBy(event.deltaY < 0 ? 1.1 : 0.9);
  };

  /** 底栏页码条：与 .pdf-info 同口径（上一页 / 页码输入 / `/ N` / 下一页）。 */
  private buildPageBar(wrap: HTMLElement): void {
    this.info?.remove();
    const total = this.pages.length;
    const info = document.createElement('div');
    info.className = 'docx-info';
    const prev = document.createElement('button');
    prev.type = 'button';
    prev.dataset.action = 'page-prev';
    prev.textContent = t('pptx.prev');
    prev.title = t('pptx.prev');
    prev.setAttribute('aria-label', t('pptx.prev'));
    prev.addEventListener('click', () => this.jumpToPage(this.currentPage() - 1), { signal: this.events.signal });
    const input = document.createElement('input');
    input.type = 'number';
    input.min = '1';
    input.max = String(total);
    input.value = '1';
    input.title = t('pdf.pageJump');
    input.setAttribute('aria-label', t('pdf.pageJump'));
    input.addEventListener('keydown', event => {
      if (event.key !== 'Enter') return;
      event.preventDefault();
      this.commitPageInput();
    }, { signal: this.events.signal });
    input.addEventListener('blur', () => this.commitPageInput(), { signal: this.events.signal });
    const span = document.createElement('span');
    span.className = 'docx-page-total';
    span.textContent = `/ ${total}`;
    const next = document.createElement('button');
    next.type = 'button';
    next.dataset.action = 'page-next';
    next.textContent = t('pptx.next');
    next.title = t('pptx.next');
    next.setAttribute('aria-label', t('pptx.next'));
    next.addEventListener('click', () => this.jumpToPage(this.currentPage() + 1), { signal: this.events.signal });
    info.append(prev, input, span, next);
    wrap.append(info);
    this.info = info;
    this.pageInput = input;
    this.pageTotal = span;
  }

  /** 回车 / 失焦提交：越界钳制到 [1, N]，输入框回显钳制后的页码。 */
  private commitPageInput(): void {
    const input = this.pageInput;
    if (!input) return;
    const value = Number(input.value);
    this.jumpToPage(Number.isFinite(value) ? value : 1);
    input.value = String(this.currentPage());
  }

  private readonly onPageScroll = (): void => {
    if (this.syncScheduled) return;
    this.syncScheduled = true;
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(() => {
        this.syncScheduled = false;
        this.syncCurrentPage();
      });
    } else {
      this.syncScheduled = false;
      this.syncCurrentPage();
    }
  };

  /** 二分查找视口中线所在页；getBoundingClientRect 已含 transform: scale，缩放后仍准确。 */
  private syncCurrentPage(): void {
    const scroll = this.scroll;
    if (!scroll || !this.pages.length) return;
    const scrollRect = scroll.getBoundingClientRect();
    const probe = scrollRect.top + (scroll.clientHeight || 0) / 2;
    let low = 0;
    let high = this.pages.length - 1;
    let found = 0;
    while (low <= high) {
      const middle = (low + high) >> 1;
      const rect = this.pages[middle].section.getBoundingClientRect();
      if (rect.top <= probe) {
        found = middle;
        low = middle + 1;
      } else {
        high = middle - 1;
      }
    }
    this.setCurrentPage(found + 1, false);
  }

  private setCurrentPage(page: number, forceSync: boolean): void {
    const count = this.pages.length;
    if (!count) return;
    const next = Math.min(count, Math.max(1, Math.trunc(page)));
    const changed = next !== this.currentPageIndex;
    this.currentPageIndex = next;
    if (this.pageInput && document.activeElement !== this.pageInput) this.pageInput.value = String(next);
    if (this.pageTotal) this.pageTotal.textContent = `/ ${count}`;
    if (changed || forceSync) this.onRailSync?.();
  }

  /**
   * 文档内 <a href> 点击委托（挂在 pageHost，随 events.signal 销毁）：
   * - `#anchor`：在文档内按 id / [name] 找书签，平滑滚入 this.scroll；不改主窗口 location.hash。
   * - http(s) / mailto：交系统浏览器；其余协议（javascript: / file: …）只拦截。
   */
  private readonly onPageClick = (event: MouseEvent): void => {
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    const target = event.target as Element | null;
    const link = target?.closest?.('a[href]') as HTMLAnchorElement | null;
    if (!link || !this.pageHost?.contains(link)) return;
    const href = (link.getAttribute('href') ?? '').trim();
    event.preventDefault();
    if (!href) return;
    if (href.startsWith('#')) {
      let name = href.slice(1);
      try { name = decodeURIComponent(name); } catch { /* 畸形的百分号序列：按原样找书签 */ }
      this.scrollToAnchor(name);
      return;
    }
    if (EXTERNAL_PROTOCOL.test(href)) this.onOpenExternal?.(href);
  };

  /** 书签按 docx-preview 实际产出查找：<span id="name">（renderBookmarkStart），兼容 [name]。 */
  private scrollToAnchor(name: string): void {
    if (!name || !this.scroll || !this.pageHost) return;
    let anchor: Element | null = null;
    try {
      anchor = this.pageHost.querySelector(`[id="${cssEscape(name)}"], [name="${cssEscape(name)}"]`);
    } catch {
      anchor = null;
    }
    if (!anchor) anchor = Array.from(this.pageHost.querySelectorAll('[id], [name]')).find(el => el.id === name || el.getAttribute('name') === name) ?? null;
    if (!anchor) return;
    const scrollRect = this.scroll.getBoundingClientRect();
    const rect = anchor.getBoundingClientRect();
    // getBoundingClientRect 已含 CSS transform（缩放后的实际几何），与大纲定位同口径。
    const top = Math.max(0, this.scroll.scrollTop + rect.top - scrollRect.top - 16);
    if (typeof this.scroll.scrollTo === 'function') {
      try { this.scroll.scrollTo({ top, behavior: 'smooth' }); }
      catch { this.scroll.scrollTop = top; }
    } else this.scroll.scrollTop = top;
  }

  private installNavigation(generation: number): void {
    if (!this.scroll || !this.pageHost || !this.zoomHost) return;
    this.navigation = new DocxNavigation(this.scroll, this.pageHost, this.zoomHost, generation);
    this.navigation.onCurrent = key => { if (!this.destroyed && generation === this.generation) this.onCurrent?.(key); };
  }

  private applyZoom(mode: ZoomMode, requested?: number): void {
    const scroll = this.scroll, pageHost = this.pageHost, zoomHost = this.zoomHost;
    if (!scroll || !pageHost || !zoomHost || this.destroyed) return;
    const anchor = this.captureAnchor(scroll, zoomHost);
    const naturalWidth = Math.max(1, pageHost.scrollWidth || pageHost.offsetWidth || scroll.clientWidth);
    const naturalHeight = Math.max(1, pageHost.scrollHeight || pageHost.offsetHeight);
    const next = mode === 'fit'
      ? Math.min(1, Math.max(MIN_ZOOM, (scroll.clientWidth - 32) / naturalWidth))
      : Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, requested ?? 1));
    this.zoomMode = mode; this.scale = Number.isFinite(next) ? next : 1;
    pageHost.style.transformOrigin = 'top center';
    pageHost.style.transform = `scale(${this.scale})`;
    zoomHost.style.width = `${Math.max(1, naturalWidth * this.scale)}px`;
    zoomHost.style.height = `${Math.max(1, naturalHeight * this.scale)}px`;
    this.restoreAnchor(scroll, zoomHost, anchor);
    this.navigation?.refreshGeometry();
  }

  private captureAnchor(scroll: HTMLElement, zoomHost: HTMLElement): { x: number; y: number } {
    return {
      x: (scroll.scrollLeft + scroll.clientWidth / 2) / Math.max(1, zoomHost.scrollWidth || zoomHost.offsetWidth),
      y: (scroll.scrollTop + scroll.clientHeight / 2) / Math.max(1, zoomHost.scrollHeight || zoomHost.offsetHeight),
    };
  }
  private restoreAnchor(scroll: HTMLElement, zoomHost: HTMLElement, anchor: { x: number; y: number }): void {
    const width = Math.max(1, zoomHost.scrollWidth || zoomHost.offsetWidth);
    const height = Math.max(1, zoomHost.scrollHeight || zoomHost.offsetHeight);
    scroll.scrollLeft = Math.max(0, anchor.x * width - scroll.clientWidth / 2);
    scroll.scrollTop = Math.max(0, anchor.y * height - scroll.clientHeight / 2);
  }

  private applyPaper(): void {
    const host = this.pageHost;
    if (!host) return;
    host.classList.toggle('paper-theme', this.paper !== 'white');
    host.classList.toggle('paper-white', this.paper === 'white');
  }

  /** 阅读滤镜不得落到图片上。库若写了内联 filter，这里清掉。 */
  private clearImageFilters(): void {
    this.pageHost?.querySelectorAll('img').forEach(img => {
      img.style.removeProperty('filter');
      img.style.removeProperty('mix-blend-mode');
    });
  }

  private renderRevisionChrome(): void {
    this.revBar?.remove();
    this.revBar = undefined;
    if (!this.revisions) {
      this.revDrawer?.remove();
      this.revDrawer = undefined;
      this.revOpen = false;
      return;
    }
    const wrap = this.host.querySelector('.docx-rich');
    if (!wrap) return;
    const bar = document.createElement('div');
    bar.className = 'docx-rev-bar';
    const badge = document.createElement('span');
    badge.className = 'docx-rev-badge';
    badge.textContent = copy('docx.revBadge', '含修订记录');
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'docx-rev-open';
    button.textContent = this.openLabel();
    button.addEventListener('click', () => this.toggleRevisions(), { signal: this.events.signal });
    bar.append(badge, button);
    wrap.prepend(bar);
    this.revBar = bar;
    this.ensureRevisionChrome();
    this.applyDrawer();
    void this.loadRevisions();
  }

  private ensureRevisionChrome(): void {
    if (this.revDrawer || !this.revisions) return;
    // 抽屉定位容器是不随正文滚动的正文区域外壳（.docx-rich-body）：
    // 与正文 scroller 互为兄弟——跳到后面的页抽屉仍在原位；页码条与修订栏
    // 都在外壳之外的普通流里，窄窗口下也不会被抽屉遮挡
    const bodyShell = this.host.querySelector('.docx-rich-body');
    if (!bodyShell) return;
    const drawer = document.createElement('aside');
    drawer.className = 'docx-rev-drawer closed';
    drawer.setAttribute('aria-label', copy('docx.revTitle', '修订明细'));
    bodyShell.appendChild(drawer);
    this.revDrawer = drawer;
    this.paintDrawer();
  }

  private applyDrawer(): void {
    const drawer = this.revDrawer;
    if (!drawer) return;
    drawer.classList.toggle('closed', !this.revOpen);
    drawer.style.display = this.revOpen ? 'block' : 'none';
    if (this.revOpen) this.paintDrawer();
  }

  private async loadRevisions(): Promise<void> {
    if (!this.revisions || this.revRecords || this.revLoading) return;
    const token = ++this.revToken;
    this.revLoading = true;
    this.revError = '';
    this.paintDrawer();
    try {
      const report = await docxRevisionReport(this.path);
      if (this.destroyed || token !== this.revToken) return;
      this.revRecords = report.records;
      this.updateOpenLabel(report.total);
    } catch (error) {
      if (this.destroyed || token !== this.revToken) return;
      this.revError = error instanceof Error ? error.message : String(error);
      this.revRecords = null;
    } finally {
      if (token === this.revToken) this.revLoading = false;
      this.paintDrawer();
    }
  }

  private openLabel(count?: number): string {
    if (count == null) return copy('docx.revOpenPending', '查看修订明细');
    return copyf('docx.revOpen', '查看修订明细 ({0})', count);
  }

  private updateOpenLabel(count: number): void {
    const button = this.revBar?.querySelector('.docx-rev-open');
    if (button) button.textContent = this.openLabel(count);
  }

  private paintDrawer(): void {
    const drawer = this.revDrawer;
    if (!drawer) return;
    drawer.replaceChildren();
    const header = document.createElement('header');
    const title = document.createElement('span');
    title.textContent = copy('docx.revTitle', '修订明细');
    const close = document.createElement('button');
    close.type = 'button';
    close.className = 'docx-rev-close';
    close.textContent = copy('docx.revClose', '关闭');
    close.addEventListener('click', () => this.toggleRevisions(false), { signal: this.events.signal });
    header.append(title, close);
    const body = document.createElement('div');
    body.className = 'docx-rev-body';
    if (this.revLoading) {
      const loading = document.createElement('p');
      loading.className = 'docx-rev-loading';
      loading.textContent = copy('docx.revLoading', '正在读取修订…');
      body.append(loading);
    } else if (this.revError) {
      const error = document.createElement('p');
      error.className = 'docx-rev-error';
      error.textContent = copyf('docx.revFail', '修订报告不可用：{0}', this.revError);
      body.append(error);
    } else if (this.revRecords && this.revRecords.length === 0) {
      const empty = document.createElement('p');
      empty.className = 'docx-rev-empty';
      empty.textContent = copy('docx.revEmpty', '无修订记录。');
      body.append(empty);
    } else {
      for (const record of this.revRecords ?? []) {
        const row = document.createElement('article');
        row.className = 'docx-rev-row';
        row.classList.add(record.kind === 'del' ? 'docx-rev-del' : 'docx-rev-ins');
        const kind = document.createElement('span');
        kind.className = 'docx-rev-kind';
        kind.textContent = record.kind === 'del'
          ? copy('docx.revDel', '删除')
          : copy('docx.revIns', '插入');
        const author = document.createElement('span');
        author.className = 'docx-rev-author';
        author.textContent = record.author;
        const date = document.createElement('time');
        date.className = 'docx-rev-date';
        date.dateTime = record.date;
        date.textContent = record.date;
        const text = document.createElement('p');
        text.className = 'docx-rev-text';
        text.textContent = record.text;
        row.append(kind, author, date, text);
        body.append(row);
      }
    }
    drawer.append(header, body);
  }

  private fallback(reason: string): void { if (!this.destroyed) this.onFallbackToText(this.path, reason); }
  private current(generation: number): boolean { return !this.destroyed && generation === this.generation; }
  private release(): void {
    this.controller?.abort(); this.controller = undefined;
    this.resizeObserver?.disconnect(); this.resizeObserver = undefined;
    this.navigation?.destroy(); this.navigation = undefined;
    this.scroll = undefined; this.pageHost = undefined; this.zoomHost = undefined;
    this.revBar = undefined; this.revDrawer = undefined;
    this.info = undefined; this.pageInput = undefined; this.pageTotal = undefined;
    this.pages = []; this.currentPageIndex = 1; this.syncScheduled = false;
    this.revisions = false; this.revOpen = false; this.revRecords = null;
    this.revLoading = false; this.revError = '';
    ++this.revToken;
  }
  destroy(): void {
    if (this.destroyed) return;
    this.release(); this.destroyed = true; ++this.generation;
    this.events.abort(); this.host.innerHTML = '';
  }
}

/** 整条删除 @import（url(...) 与字符串两种形式，含结尾分号）。 */
const CSS_IMPORT_RULE = /@import\s+(?:url\(\s*(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[^)]*)\s*\)|"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')[^;]*;?/gi;
/** url(...) 逐个判定：只放行安全非 SVG 的 data: 资源，其余（协议相对 //、http(s):、相对路径、data:image/svg）替换为 none。 */
const CSS_URL_FUNCTION = /url\(\s*(?:"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)'|([^)]*))\s*\)/gi;
const SAFE_DATA_IMAGE = /^data:image\//i;
const SAFE_CSS_DATA_URL = /^data:(?:image\/|font\/|application\/(?:font|x-font|octet-stream))/i;

function decodeCssEscapes(text: string): string {
  return text.replace(/\\([0-9a-fA-F]{1,6}[ \t\r\n\f]?|[^\r\n\f])/g, (_m, seq: string) => {
    if (/^[0-9a-fA-F]/.test(seq)) {
      const code = Number.parseInt(seq.trim(), 16);
      if (Number.isFinite(code) && code > 0 && code <= 0x10ffff) return String.fromCodePoint(code);
      return '';
    }
    return seq;
  });
}

/** 剥除注释并还原引号外 CSS 反斜杠转义（如 \75rl / @\69mport），同时保留引号内列表项目符号（如 content:"\2022"）。
 *  不变量：输出引号外零反斜杠 ⇒ 下方明文检查所见即 WebView 最终所见。因此解码出反斜杠的转义
 *  （\\、\5c…）与不构成转义的孤立反斜杠一律丢弃而非回写——回写的反斜杠会被 WebView 与后续
 *  文本重新组合解码成新转义（@\\69mport → @\69mport → @import），绕过明文关键字检查。 */
function normalizeCssForSanitize(css: string): string {
  let out = '';
  for (let i = 0; i < css.length;) {
    const ch = css.charAt(i);
    if (ch === '/' && css[i + 1] === '*') {
      const end = css.indexOf('*/', i + 2);
      i = end < 0 ? css.length : end + 2;
      continue;
    }
    if (ch === '"' || ch === "'") {
      const quote = ch;
      let j = i + 1;
      while (j < css.length) {
        if (css[j] === '\\') { j += 2; continue; }
        if (css[j] === quote) { j++; break; }
        j++;
      }
      out += css.slice(i, j);
      i = j;
      continue;
    }
    if (ch === '\\') {
      const match = /^\\([0-9a-fA-F]{1,6}[ \t\r\n\f]?|[^\r\n\f])/.exec(css.slice(i));
      if (match) {
        const decoded = decodeCssEscapes(match[0]);
        i += match[0].length;
        if (decoded !== '\\') out += decoded;
        continue;
      }
      // 反斜杠后接换行/结尾：不构成转义，同样丢弃，维持引号外零反斜杠。
      i++;
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

function stripCssFunction(css: string, nameRe: RegExp): string {
  let out = css;
  const re = new RegExp(nameRe.source, 'gi');
  for (let match = re.exec(out); match; match = re.exec(out)) {
    const start = match.index;
    let depth = 0;
    let end = start + match[0].length;
    for (let i = start + match[0].length - 1; i < out.length; i++) {
      if (out[i] === '(') depth++;
      else if (out[i] === ')' && --depth === 0) { end = i + 1; break; }
    }
    out = `${out.slice(0, start)}none${out.slice(end)}`;
    re.lastIndex = start + 4;
  }
  return out;
}

function cleanCssUrls(css: string): string {
  let clean = normalizeCssForSanitize(css);
  clean = clean.replace(CSS_IMPORT_RULE, '');
  clean = stripCssFunction(clean, /(?:-webkit-)?image-set\s*\(/gi);
  clean = stripCssFunction(clean, /expression\s*\(/gi);
  clean = clean.replace(CSS_URL_FUNCTION, (match, doubleQuoted?: string, singleQuoted?: string, bare?: string) => {
    const value = decodeCssEscapes((doubleQuoted ?? singleQuoted ?? bare ?? '').trim()).trim();
    return SAFE_CSS_DATA_URL.test(value) ? match : 'none';
  });
  return clean;
}

/** @font-face 专用判决：docx-preview 的字体表样式把文档里的字体名原样写进 `font-family`（含空格时只加引号、
 *  不转义 `;{}`），字体名里的引号 / 分号 / 花括号可以跳出声明、注入任意规则。清洗过 URL 的样式只要含
 *  @font-face，整个 style 就必须「只由 @font-face 块组成」：声明顺序固定为 font-family、src、可选 font-weight、
 *  可选 font-style；未加引号的字体名不得含空白 / 引号 / 反斜杠 / `;{}()`（允许 `宋体` 等 Unicode），引号字符串
 *  不得含反斜杠、CR/LF 或闭合引号；src 只能是清洗后的 none 或一个不带引号的 url(...)（清洗阶段已保证只剩
 *  安全 data 字体地址）；额外选择器、额外声明、第二个资源 URL、逃逸字符、未闭合结构一律移除整个 style。
 *  不含 @font-face 的样式（段落 / 主题规则）不经此判决，照旧只做 URL 清洗。返回 null 表示整个 style 移除。 */
const CSS_WS = '[ \\t\\r\\n\\f]*';
const FONT_FAMILY_VALUE = `(?:'[^'\\\\\\r\\n]*'|"[^"\\\\\\r\\n]*"|[^\\s"'\\\\;{}()]+)`;
const FONT_FACE_BLOCK = `@font-face${CSS_WS}\\{${CSS_WS}`
  + `font-family${CSS_WS}:${CSS_WS}${FONT_FAMILY_VALUE}${CSS_WS};${CSS_WS}`
  + `src${CSS_WS}:${CSS_WS}(?:none|url\\(${CSS_WS}[^"'\\s()\\\\]+${CSS_WS}\\))${CSS_WS};${CSS_WS}`
  + `(?:font-weight${CSS_WS}:${CSS_WS}(?:normal|bold|[1-9]00)${CSS_WS};${CSS_WS})?`
  + `(?:font-style${CSS_WS}:${CSS_WS}(?:normal|italic|oblique)${CSS_WS};${CSS_WS})?`
  + `${CSS_WS}\\}`;
const FONT_FACE_ONLY_STYLE = new RegExp(`^${CSS_WS}(?:${FONT_FACE_BLOCK}${CSS_WS})*$`, 'i');

function cleanFontFaceStyle(css: string): string | null {
  if (!/@font-face/i.test(css)) return css;
  return FONT_FACE_ONLY_STYLE.test(css) ? css : null;
}

const DANGEROUS_DOCX_ELEMENTS = 'link, script, iframe, object, embed, video, audio, source, base, meta, foreignObject, animate, animateMotion, animateTransform, set, use, feImage';

/**
 * 离线隔离：打开任意 .docx 零外部请求。
 * 移除可执行 / 可拉取节点，图片只留安全非 SVG 的 data:，并清掉 <style> 与内联 style 中的
 * @import、image-set、expression、CSS 反斜杠绕过与非白名单 url(...)。
 */
export function sanitizeRenderedDom(root: HTMLElement): void {
  for (const node of Array.from(root.querySelectorAll(DANGEROUS_DOCX_ELEMENTS))) node.remove();
  for (const el of Array.from(root.querySelectorAll('img, image'))) {
    el.removeAttribute('srcset');
    for (const attr of ['src', 'href', 'xlink:href']) {
      const value = el.getAttribute(attr);
      if (value != null && value !== '' && !SAFE_DATA_IMAGE.test(value.trim())) el.removeAttribute(attr);
    }
    if (el instanceof SVGElement) {
      const xlink = el.getAttributeNS(XLINK_NS, 'href');
      if (xlink && !SAFE_DATA_IMAGE.test(xlink.trim())) el.removeAttributeNS(XLINK_NS, 'href');
    }
  }
  // 事件属性与危险链接：渲染结果来自文档内容，任何 on* 处理器、srcset/formaction/poster 与 javascript: 等危险协议一律去除。
  // img/image 的 href/xlink:href 已在上面按安全 data: 白名单处理过，这里跳过以免重复判定。
  for (const el of [root, ...Array.from(root.querySelectorAll<HTMLElement & SVGElement>('*'))]) {
    for (const attr of Array.from(el.attributes)) {
      const name = attr.name.toLowerCase();
      if (name.startsWith('on') || name === 'srcset' || name === 'formaction' || name === 'poster') {
        el.removeAttribute(attr.name);
        continue;
      }
      if (el.localName === 'img' || el.localName === 'image') continue;
      if ((name === 'href' || name.endsWith(':href')) && !isSafeHref(attr.value)) {
        if (attr.namespaceURI === XLINK_NS && attr.localName === 'href') el.removeAttributeNS(XLINK_NS, 'href');
        else el.removeAttribute(attr.name);
      }
    }
  }
  for (const style of Array.from(root.querySelectorAll('style'))) {
    const css = style.textContent ?? '';
    const clean = cleanFontFaceStyle(cleanCssUrls(css));
    if (clean === null) { style.remove(); continue; }
    if (clean !== css) style.textContent = clean;
  }
  for (const el of [root, ...Array.from(root.querySelectorAll<HTMLElement>('[style]'))]) {
    const style = el.getAttribute('style');
    if (style == null) continue;
    const clean = cleanCssUrls(style);
    if (clean !== style) el.setAttribute('style', clean);
  }
}

/** 链接只放行 http(s) / mailto 与不带 scheme 的相对地址；javascript: / file: / data: 等一律拒绝。 */
function isSafeHref(value: string): boolean {
  const trimmed = value.trim();
  if (!HAS_SCHEME.test(trimmed)) return true;
  return EXTERNAL_PROTOCOL.test(trimmed);
}

/** 图片与矢量图形绝不参与暗色护眼改写（不做颜色覆写，更不做 filter / mix-blend-mode）。 */
const DOCX_GRAPHIC_SELECTOR = 'img,svg,image,canvas';

/** 只可能出现在图形里的元素名（可绘制媒体与 SVG 子元素）：选择器里出现任何一个，整条保守跳过。 */
const GRAPHIC_ELEMENT =
  /^(?:img|image|canvas|picture|video|svg|path|g|rect|circle|ellipse|line|polyline|polygon|text|tspan|textpath|use|defs|symbol|marker|pattern|clippath|mask|filter|foreignobject)$/i;

/** 不透明纯黑：只有它被改写为 --docx-ink-override；彩色、近黑但非纯黑、半透明一律不动。 */
function isOpaqueBlack(value: string): boolean {
  const c = parseInlineColor(value);
  return c != null && c[0] === 0 && c[1] === 0 && c[2] === 0 && c[3] === 1;
}

/** 选择器是否可能命中图形元素：按组合符与复杂选择器记号拆开保守判定——出现图形元素名或通配 * 即命中；
 * 函数型伪类（:is/:where/:has/:not 等）内部可能命中图形，整条保守跳过。
 * 只有类 / id / 属性的记号（如 `.shape`）从文本上分不清会不会落到图形元素上，不在这里判定：
 * 由样式表在图形子树内把改写变量还原成原值兜底（暗色护眼纸面的变量还原规则）。 */
function selectorTouchesGraphics(selector: string): boolean {
  if (/:-(?:moz|webkit)-[a-z-]*\(|:(?:is|where|has|not)\(/i.test(selector)) return true;
  for (const token of selector.split(/[\s,+>~]+/)) {
    // 去掉类 / id / 伪类 / 属性等修饰，只留元素名（或 *）
    const simple = token.replace(/[[.#:].*$/, '');
    if (simple === '*' || GRAPHIC_ELEMENT.test(simple)) return true;
  }
  return false;
}

/** 解析内联颜色声明的常用形式（#rgb/#rrggbb/rgb()/rgba()/black/white），解析不了返回 null。
 *  第 4 位是 alpha（缺省 1）：半透明与全透明色不是「中性近黑 / 近白」，绝不能被改成不透明替换色
 *  （rgba(0,0,0,0) 的隐藏文字、半透明白底都靠 alpha 原样保留）。 */
function parseInlineColor(value: string): [number, number, number, number] | null {
  const v = value.trim().toLowerCase();
  const hex = /^#([0-9a-f]{3}|[0-9a-f]{6})$/.exec(v);
  if (hex) {
    const h = hex[1];
    const s = h.length === 3 ? [...h].map(c => c + c).join('') : h;
    return [parseInt(s.slice(0, 2), 16), parseInt(s.slice(2, 4), 16), parseInt(s.slice(4, 6), 16), 1];
  }
  const rgb = /^rgba?\(\s*(\d+)[\s,]+(\d+)[\s,]+(\d+)(?:[\s,]+([\d.]+))?\s*\)$/.exec(v);
  if (rgb) return [Number(rgb[1]), Number(rgb[2]), Number(rgb[3]), rgb[4] != null ? Number(rgb[4]) : 1];
  if (v === 'black') return [0, 0, 0, 1];
  if (v === 'white') return [255, 255, 255, 1];
  return null;
}

/** 中性色判定容差：通道差值超过它的「近黑 / 近白」按彩色强调处理，不改写。 */
const NEUTRAL_SPREAD_TOLERANCE = 8;

/** 中性近黑：各通道都足够暗、通道差值在容差内，且完全不透明（半透明黑不算）。 */
function isNeutralDark([r, g, b, a]: [number, number, number, number]): boolean {
  const hi = Math.max(r, g, b);
  return a === 1 && hi <= 64 && hi - Math.min(r, g, b) <= NEUTRAL_SPREAD_TOLERANCE;
}

/** 中性近白：各通道都足够亮、通道差值在容差内，且完全不透明（半透明白底不算）。 */
function isNeutralLight([r, g, b, a]: [number, number, number, number]): boolean {
  const lo = Math.min(r, g, b);
  return a === 1 && lo >= 240 && Math.max(r, g, b) - lo <= NEUTRAL_SPREAD_TOLERANCE;
}

/** 样式表的 CSSOM 遍历改写（含 @media / @supports 与原生嵌套规则）：声明经 rule.style 逐属性处理，
 *  只动属性名恰为 color 的不透明纯黑，setProperty 带回原优先级（!important 不丢）；
 *  命中图形选择器的样式块连同它嵌套的子规则一起跳过（子规则必然也落在图形里）。返回是否发生过改写。 */
export function rewriteSheetRules(rules: CSSRuleList, insideGraphics = false): boolean {
  let changed = false;
  for (const rule of Array.from(rules)) {
    const style = (rule as CSSStyleRule).style;
    // 图形判定连同嵌套规则一起生效：父选择器命中图形时，子规则必然也落在图形里
    if (insideGraphics || (!!style && selectorTouchesGraphics((rule as CSSStyleRule).selectorText ?? ''))) continue;
    // 条件块（@media / @supports）没有自己的声明与选择器，只是往下走；带嵌套规则的样式块先递归内部规则
    const nested = (rule as CSSGroupingRule).cssRules;
    if (nested && nested.length > 0) changed = rewriteSheetRules(nested) || changed;
    if (!style) continue;
    for (let i = 0; i < style.length; i++) {
      const prop = style.item(i);
      if (prop !== 'color') continue;
      const value = style.getPropertyValue('color');
      if (!isOpaqueBlack(value)) continue;
      const priority = style.getPropertyPriority('color');
      style.setProperty('color', 'var(--docx-ink-override, #000000)', priority || undefined);
      changed = true;
    }
  }
  return changed;
}

/** 把内联声明本身改写为专用变量并保留原内联优先级：暗色护眼下由变量提亮 / 压暗，
 *  其它模式变量未定义时回落到原值，原文档样式原样恢复。 */
function overrideInlineColor(el: HTMLElement, prop: 'color' | 'background-color', varName: string): void {
  const original = el.style.getPropertyValue(prop);
  const priority = el.style.getPropertyPriority(prop);
  el.style.setProperty(prop, `var(${varName}, ${original || 'inherit'})`, priority || undefined);
}

/**
 * 暗色护眼兜底打标（只在暗色主题 + 护眼纸面的 CSS 规则里生效，本函数只落标记与变量改写）：
 * ① 注入 <style> 里属性名恰为 color 的显式纯黑声明改写为 var(--docx-ink-override, #000000)
 *    ——只在暗色护眼纸面有定义，切回原样白纸回落到纯黑；命中图形选择器的规则整条跳过；
 * ② 中性近黑内联文字改写为 var(--docx-dark-ink, 原值) 并挂 data-docx-dark-ink="1"，
 *    纯白内联背景改写为 var(--docx-light-bg, 原值) 并挂 data-docx-light-bg="1"；
 *    深色 / 浅色彩色强调（#400000、#000040、#fff0f0、亮红等）判定为非中性，原样保留。
 * 图片与矢量图形（img/svg/image/canvas）整体跳过：原色是文档内容，不参与护眼改写。
 */
export function tagThemeContrastOverrides(root: HTMLElement): void {
  for (const style of Array.from(root.querySelectorAll('style'))) {
    // 图形子树内的 <style>（如 <svg><style>）整份跳过：矢量图形的颜色是文档内容
    if (style.closest(DOCX_GRAPHIC_SELECTOR)) continue;
    // 走样式表自身的 CSSOM：注释里的花括号、content 字符串里的 “color:” 天然不会被当成声明，
    // 声明级改写保留优先级。sheet 只在元素挂进文档后存在——本函数在挂载后的渲染结果上调用。
    if (style.sheet) rewriteSheetRules(style.sheet.cssRules);
  }
  for (const el of Array.from(root.querySelectorAll<HTMLElement>('[style]'))) {
    if (el.closest(DOCX_GRAPHIC_SELECTOR)) continue;
    const fg = parseInlineColor(el.style.color ?? '');
    if (fg && isNeutralDark(fg)) {
      el.dataset.docxDarkInk = '1';
      overrideInlineColor(el, 'color', '--docx-dark-ink');
    }
    const bg = parseInlineColor(el.style.backgroundColor ?? '');
    if (bg && isNeutralLight(bg)) {
      el.dataset.docxLightBg = '1';
      overrideInlineColor(el, 'background-color', '--docx-light-bg');
    }
  }
}

function copy(key: string, fallback: string): string {
  const value = t(key);
  return value && value !== key ? value : fallback;
}

/** 书签名进 CSS 属性选择器前转义；无 CSS.escape 时退回普通引号包裹（外层 querySelector 失败还有线性兜底）。 */
function cssEscape(value: string): string {
  const escaper = (globalThis as unknown as { CSS?: { escape?: (v: string) => string } }).CSS?.escape;
  if (typeof escaper === 'function') return escaper(value);
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

function copyf(key: string, fallback: string, ...args: Array<string | number>): string {
  return copy(key, fallback).replace(/\{(\d+)\}/g, (_match, index: string) => String(args[Number(index)] ?? ''));
}

