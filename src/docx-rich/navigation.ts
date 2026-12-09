import { DomTextSearch, type DomTextSearchResult } from '../common/dom-text-search';
import type { FindOptions } from '../common/ipc';
import { FindBar, type FindRunResult } from '../text-view/findbar';

export interface DocxOutlineEntry {
  key: string;
  name: string;
  level: number;
}

interface OutlineTarget extends DocxOutlineEntry {
  element: HTMLElement;
}

const EMPTY_RESULT: DomTextSearchResult = { matches: [], truncated: false, hasText: false };

/** 仅接受语义标题与 docx-preview 已验证的 Heading1–Heading6 样式类。 */
function semanticHeadingLevel(element: HTMLElement): number | null {
  const native = /^H([1-6])$/.exec(element.tagName);
  if (native) return Number(native[1]);
  for (const name of element.classList) {
    // docx-preview processStyleName() 会把 styleId 小写，并把空格/点转为 '-';
    // 同时接受契约样本中的 docx_Heading1 大小写形态，但不推断加粗、字号或自定义样式。
    const match = /^docx_heading-?([1-6])$/i.exec(name);
    if (match) return Number(match[1]);
  }
  return null;
}

/** DOCX 本地导航。正文索引与标题节点只读，高亮覆盖层挂在独立 flow 宿主上。 */
export class DocxNavigation {
  readonly search: DomTextSearch;
  private readonly bar: FindBar;
  private readonly events = new AbortController();
  private targets: OutlineTarget[] = [];
  private frame = 0;
  private lastCurrent = '';
  private lastQuery = '';
  private lastResult: DomTextSearchResult = EMPTY_RESULT;
  private destroyed = false;

  /** ReaderNavigation.onCurrent；旧 generation 销毁后不会再回调。 */
  onCurrent?: (key: string) => void;

  constructor(
    private readonly scroll: HTMLElement,
    root: HTMLElement,
    highlightHost: HTMLElement,
    readonly generation: number,
  ) {
    this.search = new DomTextSearch(root, highlightHost);
    this.lastResult = { ...EMPTY_RESULT, hasText: /\S/u.test(this.search.index.text) };
    this.targets = this.readOutline(root);
    this.bar = new FindBar({
      run: async (needle, opts, dir, _count, jump) => this.run(needle, opts, dir, jump),
      onClosed: () => {
        this.search.clear();
        this.lastQuery = '';
        this.lastResult = { ...EMPTY_RESULT, hasText: /\S/u.test(this.search.index.text) };
        if (!this.destroyed) {
          try { this.scroll.focus({ preventScroll: true }); } catch { this.scroll.focus(); }
        }
      },
    });
    this.bar.el.classList.add('docx-rich-find');
    this.bar.el.dataset.docxFind = '';
    scroll.parentElement?.insertBefore(this.bar.el, scroll);
    scroll.addEventListener('scroll', () => this.scheduleCurrent(), { passive: true, signal: this.events.signal });
    this.scheduleCurrent();
  }

  openFindBar(seed = ''): void {
    if (!this.destroyed) this.bar.show(seed);
  }

  findStep(dir: 1 | -1): void {
    if (this.destroyed) return;
    if (!this.bar.visible) this.openFindBar();
    else if (dir === 1) this.bar.stepNext();
    else this.bar.stepPrev();
  }

  outline(): DocxOutlineEntry[] {
    return this.targets.map(({ key, name, level }) => ({ key, name, level }));
  }

  revealOutline(key: string | number): void {
    if (this.destroyed) return;
    const target = this.targets.find(item => item.key === String(key));
    if (!target) return;
    const scrollRect = this.scroll.getBoundingClientRect();
    const rect = target.element.getBoundingClientRect();
    // getBoundingClientRect 已包含 CSS transform，因此这里直接使用缩放后的实际几何。
    const top = Math.max(0, this.scroll.scrollTop + rect.top - scrollRect.top - 16);
    if (typeof this.scroll.scrollTo === 'function') {
      try { this.scroll.scrollTo({ top, behavior: 'smooth' }); }
      catch { this.scroll.scrollTop = top; }
    } else this.scroll.scrollTop = top;
    this.lastCurrent = target.key;
    this.onCurrent?.(target.key);
    this.scheduleCurrent();
  }

  /** 缩放/布局变化只重取同一 Range 的客户端矩形，文本偏移表保持原对象。 */
  refreshGeometry(): void {
    if (this.destroyed) return;
    this.search.refreshGeometry();
    this.scheduleCurrent();
  }

  get textAvailable(): boolean { return /\S/u.test(this.search.index.text); }
  get matchCount(): number { return this.lastResult.matches.length; }
  get matchesTruncated(): boolean { return this.lastResult.truncated; }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.events.abort();
    this.cancelFrame();
    this.bar.hide();
    this.bar.el.remove();
    this.search.destroy();
    this.targets = [];
    this.onCurrent = undefined;
  }

  private readOutline(root: HTMLElement): OutlineTarget[] {
    const result: OutlineTarget[] = [];
    for (const element of root.querySelectorAll<HTMLElement>('h1,h2,h3,h4,h5,h6,[class]')) {
      const level = semanticHeadingLevel(element);
      if (!level) continue;
      const name = (element.textContent ?? '').replace(/\s+/gu, ' ').trim();
      if (!name) continue;
      // key 仅在本次 generation 内映射节点；不向正文写 id/data 属性。
      result.push({ key: `docx-heading-${this.generation}-${result.length}`, name, level, element });
    }
    return result;
  }

  private async run(needle: string, opts: FindOptions, dir: 1 | -1, jump: boolean): Promise<FindRunResult> {
    if (this.destroyed) return { hit: null, counts: { total: 0, before: null } };
    const query = JSON.stringify([needle, opts.caseSensitive, opts.wholeWord, opts.regex]);
    if (query !== this.lastQuery) {
      this.lastResult = this.search.find(needle, opts);
      this.lastQuery = query;
    }
    let hit: FindRunResult['hit'] = null;
    let before: number | null = null;
    if (jump && needle) {
      const step = this.search.step(dir);
      if (step) {
        hit = { line: 0, col: step.match.start };
        before = step.index;
        if (step.range) this.revealRange(step.range);
      }
    }
    this.bar.el.dataset.textEmpty = String(!this.lastResult.hasText);
    this.bar.el.dataset.truncated = String(this.lastResult.truncated);
    return { hit, counts: { total: this.lastResult.matches.length, before } };
  }

  private revealRange(range: Range): void {
    if (this.destroyed) return;
    const scrollRect = this.scroll.getBoundingClientRect();
    const rect = range.getBoundingClientRect();
    if (rect.width || rect.height) {
      this.scroll.scrollTop = Math.max(0,
        this.scroll.scrollTop + rect.top - scrollRect.top - (this.scroll.clientHeight - rect.height) / 2);
      this.scroll.scrollLeft = Math.max(0,
        this.scroll.scrollLeft + rect.left - scrollRect.left - (this.scroll.clientWidth - rect.width) / 2);
      return;
    }
    const element = range.startContainer.parentElement;
    element?.scrollIntoView?.({ block: 'center' });
  }

  private scheduleCurrent(): void {
    if (this.destroyed || this.frame) return;
    const win = this.scroll.ownerDocument.defaultView;
    const callback = () => {
      this.frame = 0;
      if (!this.destroyed) this.updateCurrent();
    };
    if (win?.requestAnimationFrame) this.frame = win.requestAnimationFrame(callback);
    else this.frame = setTimeout(callback, 0) as unknown as number;
  }

  private cancelFrame(): void {
    if (!this.frame) return;
    const win = this.scroll.ownerDocument.defaultView;
    if (win?.cancelAnimationFrame) win.cancelAnimationFrame(this.frame);
    else clearTimeout(this.frame);
    this.frame = 0;
  }

  private updateCurrent(): void {
    if (!this.targets.length) return;
    const scrollRect = this.scroll.getBoundingClientRect();
    let current: OutlineTarget | undefined;
    for (const target of this.targets) {
      if (target.element.getBoundingClientRect().top - scrollRect.top <= 48) current = target;
      else break;
    }
    // 首屏标题尚未越过顶部阈值时仍给出可见首项，不伪造空白当前态。
    current ??= this.targets[0];
    if (current.key === this.lastCurrent) return;
    this.lastCurrent = current.key;
    this.onCurrent?.(current.key);
  }
}
