// prose-view —— 旧版 Word 阅读版式。段落窗口走既有 docxLines，大纲走 legacy_outline。
// 不静态引用 src/shell/*。legacyOutline 由主代理登记到 ipc 后自动走导出，此前直接 invoke。
// 右轨：视图只实现 RailParticipant.railAdapter() 提供数据，创建、同步、拆除都在壳层的右轨宿主。
// 段落即行：摘要来自有界提取的段落序列（阅读窗口内的直接取，窗口外的经离散请求小批补取，不进阅读窗口）；
// 滚动几何用实际段落排版刻度——已排版段落量真实顶边，未加载段落按平均节距估算，地图落点与视口框共用这一刻度。
import { invoke } from '@tauri-apps/api/core';
import { DEFAULT_DOM_FIND_OPTIONS, DomTextSearch } from '../common/dom-text-search';
import { errorText, t } from '../common/i18n';
import { docxLines, fileStat, type FindOptions } from '../common/ipc';
import { pollingPaused, TRAY_RESTORED } from '../common/webview-idle';
import { summarizeLine } from '../common/rail-samples';
import type { MinimapAbstractSample, MinimapAdapter, OverviewSample, RailScrollSurface, ScrollLayoutSnapshot } from '../common/rail-surface';
import { FindBar, type FindRunResult } from '../text-view/findbar';

export interface ProseHeading {
  line: number;
  level: number;
  text: string;
}

export interface ProseOutline {
  headings: ProseHeading[];
  source: string;
  truncated: boolean;
}

export interface ProseViewOpts {
  flash(msg: string): void;
  onFallback(path: string, reason: unknown): void;
  onCurrent?(key: number): void;
  onNavigationChange?(): void;
  /** 右轨同步请求：滚动、内容或排版变化时调用，由壳层转给右轨宿主（按帧合并）。缺省不同步。 */
  onRailSync?(): void;
}

const WINDOW = 80;
const POLL_MS = 1000;
/** 右轨跳转的补窗步长：远距离定位少跑几轮往返（后端单次仍受行窗与字节上限约束） */
const JUMP_WINDOW = 512;
/** 离散采样一批最多发出的请求数（与文本查看面同一口径） */
const SAMPLE_BATCH_REQUESTS = 24;
/** 采样批间让出时长：给视口读取让路 */
const SAMPLE_YIELD_MS = 50;

/** 排版刻度表：已排版段落的真实顶边 + 未加载段落的估算节距 → 文档刻度总高 */
interface ParagraphLayout {
  /** 第 i 项是段落 i + 1 的顶边（内容坐标） */
  tops: number[];
  pitch: number;
  height: number;
}

/** 居中阅读栏。查找、大纲、跳转都挂在本视图上，不依赖壳层静态导入。 */
export class ProseView {
  private destroyed = false;
  private generation = 0;
  /** .prose-view：样式表里的滚动容器（height:100%; overflow:auto），右轨的滚动几何读它 */
  private root?: HTMLElement;
  /** .prose-scroll：内容盒，随段落填充增高（右轨宿主观察它补同步） */
  private scroller?: HTMLElement;
  private col?: HTMLElement;
  private emptyNote?: HTMLElement;
  private findBar?: FindBar;
  private search?: DomTextSearch;
  private searchKey = '';
  private needle = '';
  private lines = new Map<number, string>();
  private headings: ProseHeading[] = [];
  private headingAt = new Map<number, ProseHeading>();
  private outlineTruncatedFlag = false;
  /** 只为缩略图采样读取的段落（不进阅读窗口） */
  private sampleText = new Map<number, string>();
  private sampleCache = new Map<number, MinimapAbstractSample>();
  private samplePending = new Set<number>();
  private sampleTimer = 0;
  /** 文档修订：换文档 / 重载后递增，摘要随之作废 */
  private revision = 0;
  /** 摘要版本：每批采样交付后递增（组件据此重取重画） */
  private sampleVersion = 0;
  /** 排版版次：段落集合 / 字号变化时递增，纯滚动不递增 */
  private layoutVersion = 0;
  private layoutCache: { key: string; table: ParagraphLayout } | null = null;
  private rail?: MinimapAdapter;
  private loadedTo = 0;
  private total = 0;
  private fontSize = 16;
  private filling = false;
  private pollTimer = 0;
  private pendingReveal: Promise<void> = Promise.resolve();
  /** 最近一次轮询失败的提示文本（同一条不重复提示；轮询成功后复位） */
  private pollError: string | undefined;
  private seen = { len: -1, modifiedMs: -1 };
  private readonly events = new AbortController();

  onCurrent?: (key: number) => void;
  onNavigationChange?: () => void;

  constructor(
    private host: HTMLElement,
    private path: string,
    private opts: ProseViewOpts,
  ) {
    this.onCurrent = opts.onCurrent;
    this.onNavigationChange = opts.onNavigationChange;
  }

  async mount(): Promise<void> {
    if (this.destroyed) return;
    this.release();
    const generation = ++this.generation;
    this.host.replaceChildren();
    const root = document.createElement('div');
    root.className = 'prose-view';
    const scroller = document.createElement('div');
    scroller.className = 'prose-scroll';
    const col = document.createElement('div');
    col.className = 'prose-col';
    const loading = document.createElement('p');
    loading.className = 'prose-loading';
    loading.textContent = copy('prose.loading', '正在载入文档…');
    col.append(loading);
    scroller.append(col);
    root.append(scroller);
    this.host.append(root);
    this.root = root;
    this.scroller = scroller;
    this.col = col;
    this.applyFont();
    this.ensureFindBar();
    // 样式表把 .prose-view 设为滚动容器；scroll 事件不冒泡，监听必须挂在它上面才会触发
    root.addEventListener('scroll', () => void this.onScroll(), { passive: true, signal: this.events.signal });
    try {
      const stat = await fileStat(this.path);
      if (!this.current(generation)) return;
      this.seen = { len: stat.len, modifiedMs: stat.modifiedMs };
      await this.ensureThrough(1, generation);
      if (!this.current(generation)) return;
      await this.loadOutline(generation);
      if (!this.current(generation)) return;
      this.paint();
      this.startPoll();
    } catch (error) {
      if (!this.current(generation)) return;
      this.opts.onFallback(this.path, error);
    }
  }

  destroy(): void {
    if (this.destroyed) return;
    this.release();
    this.destroyed = true;
    ++this.generation;
    this.events.abort();
    this.host.replaceChildren();
  }

  setFontSize(fontSize: number): void {
    if (!Number.isFinite(fontSize) || fontSize <= 0) return;
    this.fontSize = fontSize;
    this.applyFont();
    ++this.layoutVersion; // 段落高度随字号变化：排版刻度作废
    this.opts.onRailSync?.();
  }

  openFindBar(seed = ''): void {
    this.ensureFindBar();
    this.findBar?.show(seed);
    const needle = seed || this.findBar?.inputEl.value || '';
    if (needle) this.runFind(needle, 1, true);
  }

  findStep(direction: 1 | -1): void {
    const needle = this.findBar?.inputEl.value || this.needle;
    if (!needle) return;
    this.runFind(needle, direction, true);
  }

  outline(): Array<{ key: number; name: string; level: number }> {
    return this.headings.map(heading => ({ key: heading.line, name: heading.text, level: heading.level }));
  }

  /** 串行执行一次定位；失败时提示并让链条继续——一次失败（取行被拒）不能让之后的大纲 / 右轨定位全部失效。 */
  private queueReveal(line: number, jump = false): void {
    this.pendingReveal = this.pendingReveal
      .then(() => this.reveal(line, jump))
      .catch(err => {
        if (!this.destroyed) this.opts.flash(errorText(err));
      });
  }

  revealOutline(key: string | number): void {
    const line = Number(key);
    if (!Number.isFinite(line) || line < 1) return;
    this.queueReveal(line);
  }

  /** 大纲超出上限被截断（提示保留给宿主；截断只作用于大纲，不截投影）。 */
  outlineTruncated(): boolean {
    return this.outlineTruncatedFlag;
  }

  /** 向右轨宿主提供数据的唯一方式：已销毁、未挂载或首窗尚未就绪（含回退到文本投影）时返回 null。 */
  railAdapter(): MinimapAdapter | null {
    if (this.destroyed || !this.root || !this.scroller || this.total <= 0) return null;
    this.rail ??= this.createRailAdapter(this.root); return this.rail;
  }

  private createRailAdapter(root: HTMLElement): MinimapAdapter {
    const surface: RailScrollSurface = {
      element: root,
      snapshot: () => this.snapshot(),
      scrollTo: y => this.scrollToOffset(y),
      overview: (count, layout) => this.overview(count, layout),
      // 比例 → 文档刻度位置 → 段落：与视口框共用同一份刻度表
      scrollToRatio: (ratio, layout) => void this.revealAt(ratio * layout.height),
    };
    return {
      surface,
      scrollTop: () => root.scrollTop,
      // 文档刻度总高（含未加载段落的估算）：「短文档自动收起」按全文判断，而不是只看已加载的一窗
      scrollHeight: () => this.layoutTable().height,
      clientHeight: () => root.clientHeight,
      scrollTo: y => this.scrollToOffset(y),
      totalLines: () => this.total,
      lineText: n => this.textOf(n),
      lineSamples: lines => lines.map(n => this.sampleOf(n)),
      requestSamples: lines => this.requestSamples(lines),
      samplesVersion: () => this.sampleVersion,
      // 渲染面路径的重绘键含 cacheVersion：采样交付后组件据此重取 overview
      cacheVersion: () => this.sampleVersion,
      scrollToLine: line => void this.reveal(line, true),
      contentElement: () => this.scroller ?? null,
    };
  }

  private snapshot(): ScrollLayoutSnapshot {
    const root = this.root;
    if (!root || this.destroyed) return { version: this.layoutVersion, top: 0, height: 0, viewport: 0 };
    return { version: this.layoutVersion, top: root.scrollTop, height: this.layoutTable().height, viewport: root.clientHeight };
  }

  /** 排版刻度表：量已排版段落的真实顶边；版次或可用宽度未变时复用。不写页面。 */
  private layoutTable(): ParagraphLayout {
    const root = this.root, scroller = this.scroller;
    if (!root || !scroller) return { tops: [], pitch: 0, height: 0 };
    const key = `${this.layoutVersion}|${root.clientWidth}`;
    if (this.layoutCache?.key === key) return this.layoutCache.table;
    const origin = scroller.getBoundingClientRect().top;
    const tops = [...(this.col?.querySelectorAll<HTMLElement>('.prose-p') ?? [])]
      .map(node => node.getBoundingClientRect().top - origin);
    const last = tops.length - 1;
    const pitch = last > 0 ? (tops[last] - tops[0]) / last : Math.max(1, scroller.offsetHeight - (tops[0] ?? 0));
    const height = last >= 0 ? tops[last] + pitch * Math.max(1, this.total - last) : pitch * this.total;
    const table = { tops, pitch, height };
    this.layoutCache = { key, table };
    return table;
  }

  /** 文档刻度位置 → 段落号（1-based）：已排版范围内二分反查真实顶边，其后按节距估算。 */
  private paragraphAt(y: number, table: ParagraphLayout): number {
    const tops = table.tops;
    const clamp = (line: number): number => Math.min(Math.max(1, this.total), line);
    const last = tops.length - 1;
    if (last < 0) return clamp(1 + Math.floor(y / table.pitch));
    if (y < tops[0]) return 1;
    if (y >= tops[last]) return clamp(last + 1 + Math.floor((y - tops[last]) / table.pitch));
    let lo = 0, hi = last;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (tops[mid] <= y) lo = mid; else hi = mid - 1;
    }
    return lo + 1;
  }

  /** 结构采样：各槽位中点按同一刻度落到段落，摘要来自段落数据；待取段落只登记请求，不写页面。 */
  private overview(count: number, layout: ScrollLayoutSnapshot): OverviewSample[] {
    const table = this.layoutTable();
    const out: OverviewSample[] = [];
    const missing: number[] = [];
    for (let i = 0; i < count; i++) {
      const line = this.paragraphAt(((i + 0.5) / count) * layout.height, table);
      const sample = this.sampleOf(line);
      if (sample) {
        out.push({ text: this.textOf(line) ?? '', kind: sample.kind, indent: sample.indent, cols: sample.cols, revision: sample.revision, address: sample.address });
      } else {
        out.push({ indent: 0, cols: 0, address: { line } });
        missing.push(line);
      }
    }
    if (missing.length) this.requestSamples(missing);
    return out;
  }

  /** 文档刻度下的滚动位置：已排版范围内直接写；超出时按段落换算补窗后再落位。 */
  private scrollToOffset(y: number): void {
    const root = this.root;
    if (!root || this.destroyed) return;
    const top = Math.max(0, y);
    if (top <= root.scrollHeight - root.clientHeight) root.scrollTop = top;
    else void this.revealAt(top);
  }

  private revealAt(y: number): void {
    const line = this.paragraphAt(y, this.layoutTable());
    this.queueReveal(line, true);
  }

  private textOf(line: number): string | undefined {
    return this.lines.get(line) ?? this.sampleText.get(line);
  }

  /** 段落摘要（与组件同一口径）：标题段按大纲标注类别，空段是已知样本（换段保留）。 */
  private sampleOf(line: number): MinimapAbstractSample | undefined {
    if (!(line >= 1) || line > this.total) return undefined;
    let sample = this.sampleCache.get(line);
    if (!sample) {
      const text = this.textOf(line);
      if (text === undefined) return undefined;
      sample = summarizeLine({ line, text, revision: this.revision, kind: this.headingAt.has(line) ? 'heading' : 'text' });
      this.sampleCache.set(line, sample);
    }
    return sample;
  }

  /** 离散请求：只为窗口外且尚无摘要的段落排队；命中阅读窗口的直接出摘要，不发请求。 */
  private requestSamples(lines: readonly number[]): void {
    if (this.destroyed) return;
    let added = false;
    for (const line of lines) {
      if (!Number.isInteger(line) || line < 1 || line > this.total || this.textOf(line) !== undefined) continue;
      if (!this.samplePending.has(line)) {
        this.samplePending.add(line);
        added = true;
      }
    }
    if (added) this.scheduleSampleTick(0);
  }

  private scheduleSampleTick(delay: number): void {
    if (this.destroyed || this.sampleTimer || !this.samplePending.size) return;
    this.sampleTimer = window.setTimeout(() => {
      this.sampleTimer = 0;
      void this.sampleTick();
    }, delay);
  }

  /** 一批：最多 24 个请求、只合并相邻段落；批完成递增摘要版本并通知宿主，批间让出视口读取。
   *  读取错误可观测并留缺行态，下一次有效请求再试；挂载 / 重载代次已变的迟到结果拒收。 */
  private async sampleTick(): Promise<void> {
    const generation = this.generation;
    const work = [...this.samplePending].sort((a, b) => a - b).slice(0, SAMPLE_BATCH_REQUESTS);
    const runs: Array<{ from: number; to: number }> = [];
    for (const line of work) {
      const last = runs[runs.length - 1];
      if (last && line === last.to + 1) last.to = line;
      else runs.push({ from: line, to: line });
    }
    let delivered = 0;
    for (const { from, to } of runs) {
      if (this.destroyed || generation !== this.generation) return;
      for (let line = from; line <= to; line++) this.samplePending.delete(line);
      try {
        const result = await docxLines(this.path, from, to);
        if (this.destroyed || generation !== this.generation) return;
        for (const row of result.lines) if (!this.lines.has(row.no)) this.sampleText.set(row.no, row.text);
        delivered += result.lines.length;
      } catch (error) {
        console.warn('旧文档缩略图采样读取失败', from, to, error);
      }
    }
    if (delivered) {
      ++this.sampleVersion;
      this.opts.onRailSync?.();
    }
    this.scheduleSampleTick(SAMPLE_YIELD_MS);
  }

  /** 测试与宿主等待跳转补齐窗口。 */
  settled(): Promise<void> {
    return this.pendingReveal ?? Promise.resolve();
  }

  /** 跳到段落并对齐到视口顶端。右轨跳转（jump）多补一窗并放大步长：目标之后要有内容才能贴顶。 */
  private async reveal(line: number, jump = false): Promise<void> {
    const generation = this.generation;
    await this.ensureThrough(line + (jump ? WINDOW : 0), generation, jump ? JUMP_WINDOW : WINDOW);
    if (!this.current(generation)) return;
    this.paint();
    const root = this.root, scroller = this.scroller;
    const target = this.col?.querySelector<HTMLElement>(`[data-line="${line}"]`);
    if (root && scroller && target) {
      // 内容坐标下的段落顶边 = 段落与内容盒的视口差；超出可滚范围由浏览器夹取（文末即贴底）
      root.scrollTop += target.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
    }
    this.onCurrent?.(line);
  }

  private async ensureThrough(line: number, generation: number, chunk = WINDOW): Promise<void> {
    const target = Math.max(1, line);
    while (this.current(generation) && this.loadedTo < target && (this.total === 0 || this.loadedTo < this.total)) {
      const from = this.loadedTo + 1;
      const to = from + chunk - 1;
      const result = await docxLines(this.path, from, to);
      if (!this.current(generation)) return;
      this.total = result.total;
      for (const row of result.lines) this.lines.set(row.no, row.text);
      const reached = result.lines.reduce((max, row) => Math.max(max, row.no), from - 1);
      const advanced = Math.max(reached, Math.min(to, result.total || to));
      if (advanced <= this.loadedTo) break;
      this.loadedTo = advanced;
      if (this.loadedTo >= this.total) break;
    }
  }

  private async onScroll(): Promise<void> {
    this.opts.onRailSync?.(); // 纯滚动：拇指与视口框随位置更新（宿主按帧合并）
    const scroller = this.root;
    if (!scroller || this.filling || this.loadedTo >= this.total) return;
    if (scroller.scrollTop + scroller.clientHeight < scroller.scrollHeight - 240) return;
    this.filling = true;
    try {
      await this.ensureThrough(this.loadedTo + WINDOW, this.generation);
      this.paint();
    } finally {
      this.filling = false;
    }
  }

  private async loadOutline(generation: number): Promise<void> {
    try {
      const outline = await loadLegacyOutline(this.path);
      if (!this.current(generation)) return;
      this.headings = outline.headings.filter(heading => heading.line > 0 && heading.level >= 1 && heading.level <= 6);
      this.outlineTruncatedFlag = outline.truncated === true;
    } catch (error) {
      if (!this.current(generation)) return;
      this.headings = [];
      this.outlineTruncatedFlag = false;
      this.opts.flash(errorText(error));
    }
    this.headingAt = new Map(this.headings.map(heading => [heading.line, heading]));
    this.sampleCache.clear(); // 段落类别随标题表变化
    this.onNavigationChange?.();
  }

  private paint(): void {
    const col = this.col;
    if (!col) return;
    const loading = col.querySelector('.prose-loading');
    loading?.remove();
    const ordered = [...this.lines.entries()].sort((a, b) => a[0] - b[0]);
    const headingAt = this.headingAt;
    const existing = new Map<number, HTMLElement>();
    col.querySelectorAll<HTMLElement>('.prose-p').forEach(node => {
      existing.set(Number(node.dataset.line), node);
    });
    const fragment = document.createDocumentFragment();
    for (const [no, text] of ordered) {
      let node = existing.get(no);
      if (!node) {
        node = document.createElement('p');
        node.className = 'prose-p';
        node.dataset.line = String(no);
        node.style.margin = '0 0 0.8em';
        node.style.lineHeight = '1.7';
      }
      const heading = headingAt.get(no);
      node.classList.toggle('prose-h', Boolean(heading));
      if (heading) node.dataset.level = String(heading.level);
      else delete node.dataset.level;
      if (node.textContent !== text) node.textContent = text;
      fragment.append(node);
    }
    this.emptyNote?.remove();
    if (this.headings.length === 0) {
      const note = document.createElement('p');
      note.className = 'prose-empty';
      note.textContent = copy('prose.emptyOutline', '本文没有可识别的章节标题');
      fragment.prepend(note);
      this.emptyNote = note;
    } else {
      this.emptyNote = undefined;
    }
    col.replaceChildren(fragment);
    this.applyFont();
    this.search?.destroy();
    this.search = undefined;
    this.searchKey = '';
    ++this.layoutVersion; // 段落集合变化：排版刻度作废
    this.opts.onRailSync?.();
  }

  private applyFont(): void {
    const col = this.col;
    if (!col) return;
    // 查找高亮层以本栏为宿主做绝对定位：栏自身成为包含块，高亮才会随栏滚动、居中时也不偏移
    col.style.position = 'relative';
    col.style.maxWidth = '800px';
    col.style.margin = '0 auto';
    col.style.fontSize = `${this.fontSize}px`;
    col.style.lineHeight = `${Math.round(this.fontSize * 1.7)}px`;
    col.style.setProperty('--prose-fs', `${this.fontSize}px`);
    const scale = [1.6, 1.4, 1.25, 1.12, 1.05, 1];
    col.querySelectorAll<HTMLElement>('.prose-h').forEach(node => {
      const level = Number(node.dataset.level) || 1;
      node.style.fontSize = `${scale[Math.min(scale.length, Math.max(1, level)) - 1]}em`;
    });
  }

  private ensureFindBar(): void {
    if (this.findBar || !this.root) return;
    const bar = new FindBar({
      run: async (needle, opts, dir, _count, jump): Promise<FindRunResult> => {
        const step = this.runFind(needle, dir, jump, opts);
        return {
          hit: step ? { line: step.line, col: 0 } : null,
          counts: { total: step?.total ?? 0, before: step?.index ?? null },
        };
      },
    });
    this.root.prepend(bar.el);
    this.findBar = bar;
  }

  private runFind(needle: string, dir: 1 | -1, jump: boolean, opts: FindOptions = DEFAULT_DOM_FIND_OPTIONS): { line: number; index: number; total: number } | null {
    if (!this.col || !needle) return null;
    this.needle = needle;
    const key = `${needle}\0${opts.caseSensitive}/${opts.wholeWord}/${opts.regex}`;
    if (!this.search || this.searchKey !== key) {
      this.col.querySelectorAll('.prose-find-current').forEach(node => { node.classList.remove('prose-find-current'); });
      this.search?.destroy();
      this.search = new DomTextSearch(this.col);
      this.search.find(needle, opts);
      this.searchKey = key;
    }
    if (!jump) return null;
    let step: ReturnType<DomTextSearch['step']> = null;
    try {
      step = this.search.step(dir);
    } catch {
      step = null;
    }
    const node = step?.range?.startContainer;
    const hostNode = node instanceof Element ? node : node?.parentElement;
    const located = hostNode?.closest('.prose-p')
      ?? this.paragraphContaining(needle, opts, dir);
    this.col.querySelectorAll('.prose-find-current').forEach(item => { item.classList.remove('prose-find-current'); });
    located?.classList.add('prose-find-current');
    if (!step && !located) return null;
    if (!step) {
      return { line: Number(located?.getAttribute('data-line') ?? 0), index: 0, total: 1 };
    }
    return { line: Number(located?.getAttribute('data-line') ?? 0), index: step.index, total: step.matches.length };
  }

  private paragraphContaining(needle: string, opts: FindOptions, dir: 1 | -1): HTMLElement | undefined {
    const nodes = [...(this.col?.querySelectorAll<HTMLElement>('.prose-p') ?? [])];
    const ordered = dir === 1 ? nodes : nodes.reverse();
    const current = ordered.findIndex(node => node.classList.contains('prose-find-current'));
    const start = current >= 0 ? current + 1 : 0;
    const matches = (text: string) => {
      if (opts.regex) {
        try { return new RegExp(needle, opts.caseSensitive ? '' : 'i').test(text); } catch { return false; }
      }
      return opts.caseSensitive ? text.includes(needle) : text.toLowerCase().includes(needle.toLowerCase());
    };
    return ordered.slice(start).find(node => matches(node.textContent ?? ''))
      ?? ordered.find(node => matches(node.textContent ?? ''));
  }

  private pollInFlight = false;

  private readonly pollWhenVisible = () => {
    void this.poll();
  };

  private startPoll(): void {
    this.pollTimer = window.setInterval(this.pollWhenVisible, POLL_MS);
    document.addEventListener('visibilitychange', this.pollWhenVisible, { signal: this.events.signal });
    document.addEventListener(TRAY_RESTORED, this.pollWhenVisible, { signal: this.events.signal });
  }

  private async poll(): Promise<void> {
    if (this.destroyed || this.pollInFlight || pollingPaused()) return;
    this.pollInFlight = true;
    try {
      const stat = await fileStat(this.path);
      this.pollError = undefined;
      if (stat.len === this.seen.len && stat.modifiedMs === this.seen.modifiedMs) return;
      this.seen = { len: stat.len, modifiedMs: stat.modifiedMs };
      await this.reload();
    } catch (error) {
      // 文件被删 / 改名期间每秒都会失败：同一条错误只提示一次，不盖掉别的状态栏提示
      const message = errorText(error);
      if (message === this.pollError) return;
      this.pollError = message;
      this.opts.flash(message);
    } finally {
      this.pollInFlight = false;
    }
  }

  private async reload(): Promise<void> {
    const generation = ++this.generation;
    this.lines.clear();
    this.headings = [];
    this.loadedTo = 0;
    this.total = 0;
    ++this.revision;
    ++this.sampleVersion;
    this.sampleText.clear();
    this.sampleCache.clear();
    this.samplePending.clear();
    try {
      await this.ensureThrough(1, generation);
      if (!this.current(generation)) return;
      await this.loadOutline(generation);
      if (!this.current(generation)) return;
      this.paint();
    } catch (error) {
      if (!this.current(generation)) return;
      this.opts.onFallback(this.path, error);
    }
  }

  private release(): void {
    document.removeEventListener('visibilitychange', this.pollWhenVisible);
    document.removeEventListener(TRAY_RESTORED, this.pollWhenVisible);
    if (this.pollTimer) window.clearInterval(this.pollTimer);
    this.pollTimer = 0;
    this.findBar?.hide();
    this.findBar = undefined;
    this.search?.destroy();
    this.search = undefined;
    this.lines.clear();
    this.headings = [];
    this.headingAt.clear();
    this.outlineTruncatedFlag = false;
    this.loadedTo = 0;
    this.total = 0;
    // 右轨：适配器随之作废（宿主对账后释放）；采样定时器与缓存清零，不留全局监听
    if (this.sampleTimer) window.clearTimeout(this.sampleTimer);
    this.sampleTimer = 0;
    this.sampleText.clear();
    this.sampleCache.clear();
    this.samplePending.clear();
    ++this.revision;
    ++this.sampleVersion;
    this.layoutCache = null;
    this.rail = undefined;
    this.root = undefined;
    this.scroller = undefined;
    this.col = undefined;
  }

  private current(generation: number): boolean {
    return !this.destroyed && generation === this.generation;
  }
}

function copy(key: string, fallback: string): string {
  const value = t(key);
  return value && value !== key ? value : fallback;
}

async function loadLegacyOutline(path: string): Promise<ProseOutline> {
  return invoke<ProseOutline>('legacy_outline', { path });
}
