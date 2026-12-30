import { t, tf } from '../common/i18n';
import { fileStat, openWithDefault } from '../common/ipc';
import { shouldGuardFile, shouldWarnPages } from './guard';
import { destroyOnce, loadPdfBytes, openDocument } from './engine';
import type { PDFDocumentLoadingTask } from './engine';
import { PdfPager } from './pager';
import { PdfFindController } from './find';
import { flattenPdfOutline, loadPdfOutline, PdfOutlinePanel, type PdfOutlineNode, type PdfOutlineRow } from './outline';
import type { PageRailAdapter, PageRailItem } from '../common/rail-surface';

// 子视图只拥有本地 DOM，不写全局状态栏。
export class PdfView {
  private wrap?: HTMLDivElement;
  private controller?: AbortController;
  private generation = 0;
  private destroyed = false;
  private loadingTask?: PDFDocumentLoadingTask;
  private pager?: PdfPager;
  private pageInput?: HTMLInputElement;
  private percentage?: HTMLButtonElement;
  private pageTotal?: HTMLSpanElement;
  private dprMedia?: MediaQueryList;
  private find?: PdfFindController;
  private findHost?: HTMLDivElement;
  private outlineNodes: PdfOutlineNode[] = [];
  /** ReaderNavigation callbacks; no DOM references cross the shell boundary. */
  onCurrent?: (pageNumber: number) => void;
  onNavigationChange?: () => void;
  /** 分页文档右轨：文档就绪后请求对账；当前页变化时请求右轨同步。 */
  onRailChange?: () => void;
  onRailSync?: () => void;
  private railPage = 1;
  /** 稳定的适配器对象：重载（重试）后仍经 this.pager 读新文档，宿主无需重建组件。 */
  private pageRail?: PageRailAdapter;
  private dprChanged = () => { this.pager?.refreshDpr(); this.watchDpr(); };
  constructor(private host: HTMLElement, private path: string, private onFallbackToText?: (path: string) => void) {}

  /** 同类型改名后只换路径，已打开的页面不重载。 */
  adoptPath(path: string): void {
    this.path = path;
  }

  async mount(): Promise<void> {
    if (this.destroyed) return;
    const hadPager = !!this.pager;
    this.release();
    // 旧页流已销毁：右轨先释放，重载后按新文档重新占有，避免旧选页小地图跨文档残留。
    if (hadPager) this.onRailChange?.();
    const generation = ++this.generation;
    const controller = new AbortController(); this.controller = controller;
    const wrap = document.createElement('div'); this.wrap = wrap;
    wrap.className = 'pdf-view';
    const status = document.createElement('div'); status.className = 'pdf-loading';
    status.setAttribute('role', 'status'); status.textContent = t('pdf.loading'); wrap.append(status);
    this.host.replaceChildren(wrap);
    try {
      const stat = await fileStat(this.path);
      if (!this.current(generation)) return;
      if (shouldGuardFile(stat.len)) { this.showGuard(stat.len); return; }
      const bytes = await loadPdfBytes(this.path, controller.signal);
      if (!this.current(generation)) return;
      const opened = await openDocument(bytes, controller.signal);
      if (!this.current(generation)) {
        void destroyOnce(opened.loadingTask).catch(() => {});
        return;
      }
      this.loadingTask = opened.loadingTask;
      const scroll = document.createElement('div'); scroll.className = 'pdf-scroll';
      scroll.tabIndex = 0; scroll.setAttribute('aria-label', 'PDF');
      wrap.replaceChildren(scroll);
      this.pager = new PdfPager(scroll, opened.doc, controller.signal);
      // Keep the find bar out of the scroll area: pages stay the only scrollable content,
      // and the page-number input keeps its place ahead of the find box in tab order.
      const findHost = document.createElement('div'); this.findHost = findHost; findHost.className = 'pdf-find-host';
      this.find = new PdfFindController(findHost, opened.doc, this.pager);
      // The outline is auxiliary: a slow or malformed outline must never delay the first page.
      void loadPdfOutline(opened.doc).then(nodes => {
        if (!this.current(generation)) return;
        this.outlineNodes = nodes;
        this.onNavigationChange?.();
      }).catch(() => { /* an unreadable outline simply leaves the panel empty */ });
      this.pager.onError = () => { if (this.current(generation)) this.showError(t('pdf.loadFail')); };
      this.buildInfo(opened.doc.numPages);
      this.pager.onChange = () => {
        const page = this.pager?.pageNumber ?? 1;
        this.updateInfo(); this.onCurrent?.(page);
        if (page !== this.railPage) { this.railPage = page; this.onRailSync?.(); }
      };
      scroll.addEventListener('wheel', event => {
        if (!(event.ctrlKey || event.metaKey)) return;
        event.preventDefault(); this.zoomBy(event.deltaY < 0 ? 1.25 : 0.8);
      }, { passive: false, signal: controller.signal });
      scroll.addEventListener('dblclick', event => {
        if (!(event.target instanceof Element && event.target.closest('.pdf-text-layer > span'))) this.toggleFitMode();
      }, { signal: controller.signal });
      scroll.addEventListener('keydown', event => {
        const selection = scroll.ownerDocument.getSelection();
        if ((event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === 'c' &&
            selection?.anchorNode && !selection.isCollapsed && scroll.contains(selection.anchorNode)) {
          // Keep native clipboard selection handling inside the PDF scroll view.
          event.stopPropagation();
          return;
        }
        const delta: Record<string, number> = { ArrowDown: 40, ArrowUp: -40, PageDown: scroll.clientHeight, PageUp: -scroll.clientHeight };
        if (event.key in delta) { event.preventDefault(); scroll.scrollTop += delta[event.key]; }
        if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
          event.preventDefault(); scroll.scrollLeft += event.key === 'ArrowLeft' ? -40 : 40;
        }
        if (event.key === 'Home') { event.preventDefault(); scroll.scrollTop = 0; }
        if (event.key === 'End') { event.preventDefault(); void this.pager?.jumpTo(opened.doc.numPages).catch(() => {}); }
      }, { signal: controller.signal });
      window.addEventListener('resize', this.dprChanged, { signal: controller.signal });
      this.watchDpr();
      await this.pager.start();
      if (!this.current(generation)) return;
      // 首批页已测：此刻 pageRailAdapter() 才可用，请求右轨对账挂上选页小地图。
      this.onRailChange?.();
      // 同一实例重载时宿主沿用原租约（占有者不变），补一次同步让页数 / 当前页刷新。
      this.onRailSync?.();
    } catch (error) {
      if (!this.current(generation)) return;
      const encrypted = error instanceof Error && error.name === 'PasswordException';
      this.showError(encrypted ? t('pdf.encrypted') : t('pdf.loadFail'), encrypted);
    }
  }
  get documentProxy() { return this.pager?.documentProxy; }
  async jumpTo(id: number): Promise<void> { await this.pager?.jumpTo(id); this.onRailSync?.(); }

  /** 分页文档右轨协议：文档就绪前返回 null（宿主视为未占有，挂载完成后再对账）。 */
  pageRailAdapter(): PageRailAdapter | null {
    const pager = this.pager;
    if (!pager || this.destroyed || pager.measuredPages === 0) return null;
    this.pageRail ??= {
      kind: 'pages',
      pageCount: () => this.pager?.documentProxy.numPages ?? 0,
      currentPage: () => this.pager?.pageNumber ?? 1,
      pageInfo: (page: number): PageRailItem | undefined => {
        const size = this.pager?.pageSizeAt(page);
        if (!size) return undefined;
        const swapped = size.rotation % 180 !== 0;
        const width = swapped ? size.height : size.width;
        const height = swapped ? size.width : size.height;
        return { page, aspectRatio: height > 0 ? width / height : undefined };
      },
      thumbnailVersion: () => this.pager?.pageSizeAt(1)?.rotation ?? 0,
      jumpToPage: (page: number) => { void this.jumpTo(page); },
      renderThumbnail: (page, canvas, signal) => this.pager?.renderThumbnail(page, canvas, signal) ?? Promise.resolve(),
    }; return this.pageRail;
  }
  async whenTextLayerReady(id: number) { return await this.pager?.whenTextLayerReady(id) ?? null; }
  /** Shell-facing navigation; the sidebar consumes rows without reaching into pdf.js. */
  openFindBar(seed = ''): void { this.find?.show(seed); }
  findStep(direction: 1 | -1): void { this.find?.step(direction); }
  outline(): Array<{ key: number; name: string; level: number }> {
    return flattenPdfOutline(this.outlineNodes).map((row, key) => ({ key, name: row.name, level: row.level }));
  }
  outlineRows(): PdfOutlineRow[] { return flattenPdfOutline(this.outlineNodes); }
  async revealOutline(key: string | number): Promise<void> {
    const target = flattenPdfOutline(this.outlineNodes)[Number(key)]?.node.pageNumber;
    if (target != null) await this.jumpTo(target);
  }
  mountOutline(host: HTMLElement): PdfOutlinePanel | undefined {
    host.replaceChildren();
    if (!this.outlineNodes.length) {
      const empty = host.ownerDocument.createElement('div');
      empty.className = 'pdf-outline-empty'; empty.setAttribute('role', 'status'); empty.textContent = t('outline.empty');
      host.append(empty);
      return undefined;
    }
    return new PdfOutlinePanel(host, this.outlineNodes, node => {
      if (node.pageNumber != null) void this.jumpTo(node.pageNumber);
    });
  }
  get displayMode() { return this.pager?.displayMode ?? 'fit'; }
  zoomBy(factor: number): void { if (this.pager) this.pager.setZoom(this.pager.displayScale * factor); }
  get ready(): boolean { return !!this.pager && !this.destroyed; }

  fitToWindow(): void { this.pager?.setZoom(1, 'fit'); }
  zoom100(): void { this.pager?.setZoom(1, '100'); }
  toggleFitMode(): void { if (this.displayMode === 'fit') this.zoom100(); else this.fitToWindow(); }
  rotate(delta: 1 | -1): void { this.pager?.rotate(delta); this.onRailSync?.(); }
  private watchDpr(): void {
    this.dprMedia?.removeEventListener('change', this.dprChanged);
    if (typeof window.matchMedia !== 'function') return;
    this.dprMedia = window.matchMedia(`(resolution: ${window.devicePixelRatio || 1}dppx)`);
    this.dprMedia.addEventListener('change', this.dprChanged);
  }
  private buildInfo(total: number): void {
    if (!this.wrap || !this.controller || !this.findHost) return;
    const generation = this.generation;
    const info = document.createElement('div'); info.className = 'pdf-info';
    this.percentage = this.button(t('pdf.fit'), 'fit', () => this.toggleFitMode());
    const input = document.createElement('input'); this.pageInput = input; input.type = 'number'; input.min = '1'; input.max = String(total); input.value = '1';
    input.title = t('pdf.pageJump'); input.setAttribute('aria-label', t('pdf.pageJump'));
    input.addEventListener('keydown', event => {
      if (event.key === 'Enter') void this.pager?.jumpTo(Number(input.value)).catch(() => {
        if (this.current(generation)) this.showError(t('pdf.loadFail'));
      });
    }, { signal: this.controller.signal });
    this.pageTotal = document.createElement('span'); this.pageTotal.textContent = `/ ${total}`;
    const control = (label: string, symbol: string, action: string, callback: () => void) => {
      const button = this.button(label, action, callback); button.textContent = symbol; return button;
    };
    info.append(control(t('pdf.rotateL'), '⟲', 'rotate-left', () => this.rotate(-1)),
      control(t('pdf.zoomOut'), '−', 'zoom-out', () => this.zoomBy(0.8)), this.percentage,
      control(t('pdf.zoomIn'), '+', 'zoom-in', () => this.zoomBy(1.25)),
      control(t('pdf.rotateR'), '⟳', 'rotate-right', () => this.rotate(1)), input, this.pageTotal);
    if (shouldWarnPages(total)) {
      const warning = document.createElement('span'); warning.className = 'pdf-warning'; warning.textContent = t('pdf.manyPages'); info.append(warning);
    }
    this.wrap.append(this.findHost, info); this.updateInfo();
  }
  private updateInfo(): void {
    if (!this.pager || !this.percentage || !this.pageInput) return;
    // 控件不重建，重排、缩放与 DPR 重绘都不移除焦点元素。
    this.percentage.textContent = this.displayMode === 'fit' ? t('pdf.fit') : `${Math.round(this.pager.displayScale * 100)}%`;
    if (document.activeElement !== this.pageInput) this.pageInput.value = String(this.pager.pageNumber);
  }
  private current(generation: number): boolean { return !this.destroyed && this.generation === generation; }
  private button(text: string, action: string, callback: () => void): HTMLButtonElement {
    if (!this.controller) throw new Error('PDF controls require a mounted view');
    const button = document.createElement('button'); button.type = 'button'; button.textContent = text;
    button.title = text; button.setAttribute('aria-label', text); button.dataset.action = action;
    button.addEventListener('click', callback, { signal: this.controller.signal }); return button;
  }
  private showError(reason: string, encrypted = false): void {
    const generation = this.generation;
    const hadPager = !!this.pager;
    this.pager?.destroy(); this.pager = undefined;
    if (hadPager) this.onRailChange?.(); // 页流已销毁：右轨不再展示旧页项
    if (this.loadingTask) { void destroyOnce(this.loadingTask).catch(() => {}); this.loadingTask = undefined; }
    const box = document.createElement('div'); box.className = 'pdf-err'; box.setAttribute('role', 'alert');
    const title = document.createElement('p'); title.textContent = reason;
    const note = document.createElement('p'); note.textContent = t(encrypted ? 'pdf.encryptedNote' : 'pdf.fallbackNote');
    box.append(title, note,
      this.button(t('pdf.retry'), 'retry', () => { void this.mount(); }),
      this.button(t('pdf.fallbackText'), 'fallback', () => this.onFallbackToText?.(this.path)),
      this.button(t('pdf.openSystem'), 'system', () => {
        void openWithDefault(this.path).catch(() => { if (this.current(generation)) title.textContent = t('pdf.systemFail'); });
      }));
    this.wrap?.replaceChildren(box);
  }
  private showGuard(size: number): void {
    const generation = this.generation;
    // 渲染型加载没有渐进安全档，不提供「仍要加载」。
    const box = document.createElement('div'); box.className = 'pdf-guard'; box.setAttribute('role', 'alert');
    const title = document.createElement('h3'); title.textContent = t('pdf.guardTitle');
    const description = document.createElement('p'); description.textContent = tf('pdf.guardDesc', (size / 1024 / 1024).toFixed(1));
    const fallback = this.button(t('pdf.fallbackText'), 'fallback', () => {}); fallback.disabled = true;
    const note = document.createElement('p'); note.textContent = t('pdf.tooLargeForText');
    fallback.title = t('pdf.tooLargeForText');
    box.append(title, description, fallback, note, this.button(t('pdf.openSystem'), 'system', () => {
      void openWithDefault(this.path).catch(() => { if (this.current(generation)) description.textContent = t('pdf.systemFail'); });
    })); this.wrap?.replaceChildren(box);
  }
  private release(): void {
    this.dprMedia?.removeEventListener('change', this.dprChanged); this.dprMedia = undefined;
    this.find?.destroy(); this.find = undefined; this.findHost = undefined;
    this.outlineNodes = [];
    this.pager?.destroy(); this.pager = undefined;
    this.controller?.abort();
    if (this.loadingTask) { void destroyOnce(this.loadingTask).catch(() => {}); this.loadingTask = undefined; }
  }
  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true; ++this.generation; this.release(); this.wrap?.remove();
  }
}
