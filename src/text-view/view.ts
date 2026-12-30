// text-view —— 虚拟滚动文本视图
// 自绘滚动模型：总高 = 行数 × 行高；可视窗口 ± overscan 按需请求行区间。
// Lezer 窗口级语法高亮、书签（Ctrl+F2/F2）、位置历史（Alt+←/→）、
//      Ctrl+滚轮缩放、日志跟随（轮询 text_refresh）、正则查找。

import { evictOldest } from '../common/cache';
import { parseError } from '../common/errors';
import { escapeHtml } from '../common/escape';
import { findAllIn } from '../common/findall';
import { clampFontSize } from '../common/fontSize';
import { errorText, t, tf } from '../common/i18n';
import {
  docxLines,
  docxOpen,
  type FindOptions,
  onTextIndex,
  pdfLines,
  pdfOpen,
  textFind,
  textLineSegment,
  textLines,
  textOpen,
  textRefresh,
} from '../common/ipc';
import { EDIT_LIMIT } from '../common/mode';
import { MAX_SAMPLES, sortLineNumbers, summarizeLine } from '../common/rail-samples';
// 缩略图组件不再由文本查看面构造；查看面只实现 RailParticipant.railAdapter() 提供数据。
// 离散采样协议类型与纯逻辑（排序去重、行摘要）出自 common，依赖单向。
import type { MinimapAbstractSample, MinimapAdapter } from '../common/rail-surface';
import { FindBar, type FindRunResult } from './findbar';
import { getParser, hasHighlight, hasHighlightParser, highlightLines, loadHighlightParser, type Span } from './highlight';
import { autoScrollBeyond, charAtVisualCol, markRectCopy, type RectSpan, rectPointerPlan, rectSpanOfCells, rectVirtualCells, visualWidth } from './rect';

const tr = (k: string, fb: string): string => {
  const v = t(k);
  return v === k ? fb : v;
};

export const LINE_HEIGHT = 19.2; // 12px × 1.6 行高
const OVERSCAN = 20;
const FETCH_BATCH = 300;
const FOLLOW_POLL_MS = 1200;
const HISTORY_MAX = 100;
const LONG_LINE_SEGMENT_BYTES = 256 * 1024;
/** 稀疏采样：一批最多 24 个请求（沿用既有预取批量），只把紧邻的真实需要行合并成区间 */
const SAMPLE_BATCH_REQUESTS = 24;
/** 每批读取的字节上限：到达即结束本批，余下区间退回待取，下一批续取 */
const SAMPLE_BATCH_BYTES = 4 * 1024 * 1024;
/** 批间让出：给视口读取与输入留出执行权 */
const SAMPLE_YIELD_MS = 50;
/** 超长单行只读开头一小段即可定缩进与列数（列数在地图上封顶满宽） */
const SAMPLE_SEGMENT_BYTES = 4096;
/** 摘要缓存容量（每图样本上限的倍数）：超出按最早交付淘汰 */
const SAMPLE_CACHE_MAX = 4 * MAX_SAMPLES;

interface LongLineState {
  offset: number;
  nextOffset: number | null;
  totalBytes: number;
  text: string;
}

/** 单行内容物：内容签名的输入，也是行节点重建的原料 */
interface RowContent {
  heading: boolean;
  rowClass: string;
  lnClass: string;
  lnText: string;
  lnTitle: string;
  txHtml: string;
  controlsTitle: string;
  longPrev: boolean;
  longNext: boolean;
}

export interface TextViewStatus {
  rect: { lines: number; cols: number } | null;
  encoding: string;
  encodingSource: string;
  newline: string;
  size: number;
  totalLines: number;
  visibleLine: number;
  indexing: boolean;
  follow: boolean;
  highlighted: boolean;
  /** 当前生效的高亮语言名（未启用为 null） */
  language: string | null;
}

/** 可视行区间（纯函数，供单测） */
export function visibleRange(scrollTop: number, viewportH: number, totalLines: number): { from: number; to: number } {
  const total = Math.max(1, totalLines);
  const from = Math.min(Math.max(1, Math.floor(scrollTop / LINE_HEIGHT) - OVERSCAN + 1), total);
  const visible = Math.ceil(viewportH / LINE_HEIGHT) + OVERSCAN * 2;
  const to = Math.min(total, from + visible - 1);
  return { from, to };
}

/** 行内容签名：FNV-1a + 长度乘子双 32 位口径；行复用凭据，覆盖行 DOM 的全部输入，碰撞概率可忽略。 */
function lineSignature(parts: string[]): string {
  let h1 = 0x811c9dc5, h2 = 0x9e3779b9;
  for (const part of parts) {
    for (let i = 0; i < part.length; i++) {
      const c = part.charCodeAt(i);
      h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
      h2 = Math.imul(h2 + c, 31) >>> 0;
    }
    h1 = Math.imul(h1 ^ 0x1f, 0x01000193) >>> 0;
    h2 = Math.imul(h2 + part.length, 0x85ebca6b) >>> 0;
  }
  return h1.toString(36) + '.' + h2.toString(36);
}

/** 不可见字符（零宽/控制/RTL；与共享判定口径） */
export function isInvisible(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return (code < 32 && code !== 9 && code !== 10 && code !== 13)
    || code === 127 || /[\u200B-\u200F\u2060\u202A-\u202E\u2066-\u2069\uFEFF]/.test(ch);
}

/** 后端命中列（1 起、按码点计）→ 本行文本上的 UTF-16 偏移（renderLineHtml 的字符区间按码元算）；越界钳到行尾。 */
export function hitColToUtf16Offset(text: string, col: number): number {
  if (col <= 1) return 0;
  let units = 0;
  let remaining = col - 1;
  for (const ch of text) {
    if (remaining <= 0) break;
    remaining--;
    units += ch.length;
  }
  return units;
}

const ZERO_WIDTH_RE = /[\u200B-\u200F\u2060\uFEFF]/;

/** 行文本 + 语法区间 + 查找命中区间 + 矩形选区区间 → 安全 HTML（命中段优先着色，字符级；
 *  markInvisible 时零宽 / 控制符标出并给出替代符）。
 *  virtualCells：矩形选区落在本行行尾之外的格数——那里没有字符，补一段等宽空格把高亮接上。 */
export function renderLineHtml(
  text: string,
  spans?: Span[],
  findRanges?: Array<{ from: number; to: number }>,
  markInvisible = false,
  selRanges?: Array<{ from: number; to: number }>,
  curFindFrom?: number,
  virtualCells = 0
): string {
  const tail = virtualCells > 0 ? `<span class="tv-rect tv-virtual">${escapeHtml(' '.repeat(virtualCells))}</span>` : '';
  if ((!spans || spans.length === 0) && (!findRanges || findRanges.length === 0) && !markInvisible && (!selRanges || selRanges.length === 0)) {
    return escapeHtml(text) + tail;
  }
  const n = text.length;
  const cls = new Array<string | null>(n).fill(null);
  if (spans) {
    for (const s of spans) {
      for (let i = s.from; i < s.to && i < n; i++) cls[i] = s.cls;
    }
  }
  if (findRanges) {
    // 三色：命中词强色；当前命中（curFindFrom 起的那一段）第三色
    for (const r of findRanges) {
      const cur = curFindFrom != null && r.from === curFindFrom;
      for (let i = Math.max(0, r.from); i < r.to && i < n; i++) cls[i] = cur ? 'tv-hit-c current' : 'tv-hit-c';
    }
  }
  if (selRanges) {
    for (const r of selRanges) {
      for (let i = Math.max(0, r.from); i < r.to && i < n; i++) cls[i] = 'tv-rect';
    }
  }
  let out = '';
  let i = 0;
  while (i < n) {
    if (markInvisible && isInvisible(text[i])) {
      let j = i + 1;
      while (j < n && isInvisible(text[j])) j++;
      const run = text.slice(i, j);
      const shown = [...run].map(c => (ZERO_WIDTH_RE.test(c) ? '·' : c === '\t' ? c : '·')).join('');
      const cp = (run.codePointAt(0) ?? run.charCodeAt(0)).toString(16).toUpperCase().padStart(4, '0');
      out += `<span class="tv-invisible" title="${tf('tv.invisibleChar', cp)}">${escapeHtml(shown)}</span>`;
      i = j;
      continue;
    }
    const c = cls[i];
    let j = i + 1;
    while (j < n && cls[j] === c && !(markInvisible && isInvisible(text[j]))) j++;
    const seg = escapeHtml(text.slice(i, j));
    out += c ? `<span class="${c}">${seg}</span>` : seg;
    i = j;
  }
  return out + tail;
}

/** 查看态行缓存：缓存必须有界——只增不减的 Map 会让长会话的内存持续上涨，且缩略图
 *  预取会按行数采样整文件——1GB/22 万长行文件浏览即把全文搬进 JS 字符串，内存无界。
 *  本类按**字节预算**管理：set 记账，超预算按「离视口最远」淘汰（视口行随取随回填）；
 *  缩略图走稀疏采样（SparseSampleBatch）：只读地图实际需要的行、每批后按预算淘汰原文而保留摘要，不会因预算停手留下永久短条。 */
export class LinesCache {
  private map = new Map<number, string>();
  private bytes = 0;
  constructor(private budgetBytes: number) {}
  get size(): number { return this.map.size; }
  get usedBytes(): number { return this.bytes; }
  /** 预算是否还有余量（只作观测量；视口填充不受此限，稀疏采样按批自行淘汰） */
  hasBudget(): boolean { return this.bytes < this.budgetBytes; }
  has(n: number): boolean { return this.map.has(n); }
  get(n: number): string | undefined { return this.map.get(n); }
  set(n: number, text: string): void {
    const prev = this.map.get(n);
    if (prev !== undefined) this.bytes -= prev.length;
    this.map.set(n, text);
    this.bytes += text.length;
  }
  delete(n: number): void {
    const prev = this.map.get(n);
    if (prev !== undefined) { this.map.delete(n); this.bytes -= prev.length; }
  }
  clear(): void { this.map.clear(); this.bytes = 0; }
  /** 超预算时按离 center 最远淘汰到 80% 预算（返回是否发生了淘汰，供 cacheVersion 递增） */
  trimToBudget(center: number): boolean {
    if (this.bytes <= this.budgetBytes) return false;
    const target = Math.floor(this.budgetBytes * 0.8);
    // 距离每键只算一次（修饰-排序-去修饰）：原比较器在 O(n log n) 次比较里反复 Math.abs，
    // 大缓存超预算时排序开销显著；预计算后比较器只读字段。淘汰序与「离视口最远」口径不变。
    const byFar = [...this.map.keys()]
      .map(k => ({ k, d: Math.abs(k - center) }))
      .sort((a, b) => b.d - a.d);
    for (const { k } of byFar) {
      if (this.bytes <= target) break;
      this.delete(k);
    }
    return true;
  }
}

/** 闭区间 [from, to] 内的全部行号 */
function lineSpan(from: number, to: number): number[] {
  return Array.from({ length: to - from + 1 }, (_, i) => from + i);
}

/** 稀疏采样批：三个互斥的真实行号集合按状态转移流转——
 *  pending（待取）→ 派发时移入 inFlight（在途）→ 收齐有效结果移入 cached（已有摘要）。
 *  租约标识「哪一份文档」：换文件、换编码、索引进度都递增，旧租约的在途结果一律拒收；
 *  文档版本写进每条摘要，同一张采样表只含同一修订。读取失败只移出在途、不入摘要，
 *  该行保持缺行态，下一次有效请求再入待取。 */
export class SparseSampleBatch {
  pending = new Set<number>();
  inFlight = new Set<number>();
  cached = new Map<number, MinimapAbstractSample>();
  lease = 0;
  revision = 0;
  /** 摘要版本：批交付、修订变化或摘要淘汰时递增，组件据此重取重画 */
  version = 0;
  constructor(private capacity: number) {}

  /** 去重入队：已有摘要、在途或已待取的行跳过，不再被需要的待取行剔除。
   *  resolve 给出时先问行缓存——命中的直接出摘要（不发请求）。返回命中数。 */
  enqueue(lines: Iterable<number>, resolve?: (line: number) => MinimapAbstractSample | undefined): number {
    const wanted = new Set(sortLineNumbers(lines));
    for (const n of this.pending) if (!wanted.has(n)) this.pending.delete(n);
    let hits = 0;
    for (const n of wanted) {
      if (this.cached.has(n) || this.inFlight.has(n) || this.pending.has(n)) continue;
      const sample = resolve?.(n);
      if (sample) {
        this.remember(n, sample);
        hits++;
      } else {
        this.pending.add(n);
      }
    }
    return hits;
  }

  /** 派发前先问行缓存：排队期间视口已读入的行直接出摘要，省掉读取。返回命中数。 */
  absorb(resolve: (line: number) => MinimapAbstractSample | undefined): number {
    let hits = 0;
    for (const n of this.pending) {
      const sample = resolve(n);
      if (sample) {
        this.pending.delete(n);
        this.remember(n, sample);
        hits++;
      }
    }
    return hits;
  }

  /** 派发：按升序取待取行，只把紧邻行合并成区间，最多 maxRequests 个请求 */
  take(maxRequests: number): Array<{ from: number; to: number }> {
    const ranges: Array<{ from: number; to: number }> = [];
    for (const n of [...this.pending].sort((a, b) => a - b)) {
      const last = ranges[ranges.length - 1];
      if (last && last.to + 1 === n) last.to = n;
      else {
        if (ranges.length >= maxRequests) break;
        ranges.push({ from: n, to: n });
      }
      this.pending.delete(n);
      this.inFlight.add(n);
    }
    return ranges;
  }

  /** 交付：租约一致才写回（过期批拒收），只收在途行。返回写入条数。 */
  deliver(lease: number, samples: Iterable<MinimapAbstractSample>): number {
    if (lease !== this.lease) return 0;
    let count = 0;
    for (const sample of samples) {
      const line = sample.address.line;
      if (line === undefined || !this.inFlight.delete(line)) continue;
      this.remember(line, sample);
      count++;
    }
    return count;
  }

  /** 退回待取（索引未就绪等瞬态，不是失败） */
  requeue(lease: number, lines: Iterable<number>): void {
    if (lease !== this.lease) return;
    for (const n of lines) if (this.inFlight.delete(n)) this.pending.add(n);
  }

  /** 放弃（读取失败）：移出在途且不入摘要，等下一次有效请求 */
  fail(lease: number, lines: Iterable<number>): void {
    if (lease !== this.lease) return;
    for (const n of lines) this.inFlight.delete(n);
  }

  /** 换路径：租约递增，在途退回待取（按新路径重取），已有摘要保留 */
  repath(): void {
    this.lease++;
    for (const n of this.inFlight) this.pending.add(n);
    this.inFlight.clear();
  }

  /** 换编码 / 索进行数变化：租约与文档版本递增，三集合清空 */
  invalidate(): void {
    this.lease++;
    this.revision++;
    this.pending.clear();
    this.inFlight.clear();
    this.cached.clear();
    this.version++;
  }

  /** 高亮语言变化：摘要按新语言重出语法段，队列照旧 */
  resample(): void {
    this.revision++;
    this.cached.clear();
    this.version++;
  }

  private remember(line: number, sample: MinimapAbstractSample): void {
    this.cached.delete(line);
    this.cached.set(line, sample);
    while (this.cached.size > this.capacity) {
      evictOldest(this.cached);
      this.version++; // 摘要淘汰后递增
    }
  }
}

export class TextView {
  private fetchLines: typeof textLines = (path, from, to, encoding) => this.opts.language === 'Docx' || this.opts.language === 'Pptx'
    ? docxLines(path, from, to).then(result => result.lines)
    : this.opts.language === 'Pdf' ? pdfLines(path, from, to).then(result => result.lines)
    : textLines(path, from, to, encoding);
  private host: HTMLElement;
  private path: string;
  private scroller!: HTMLDivElement;
  private sizer!: HTMLDivElement;
  private viewport!: HTMLDivElement;
  private largeBar!: HTMLDivElement;
  private largeBarMsg!: HTMLSpanElement;
  private bar!: HTMLDivElement; // 跳转行栏（查找已并入统一查找栏 FindBar）
  private barInput!: HTMLInputElement;
  private barMode: 'goto' | null = null;
  private findBar!: FindBar;
  private findCurHit: number | null = null; // 最近命中行（前进/后退的游标基准）

  private lines = new LinesCache(32 * 1024 * 1024); // -04：32MB 字节预算（原裸 Map 无界）
  private longLines = new Map<number, LongLineState>();
  private longLineVersion = 0;
  private totalLines = 0;
  private encoding = '';
  private encodingSource = '';
  private encodingRevision = 0;
  private newline = '';
  private size = 0;
  private indexing = false;
  private hlLang: string | null = null;
  private hlCacheKey = '';
  private hlSpanMap: Map<number, Span[]> | null = null;
  private hlLoadLang: string | null = null;
  private hlLoadSeq = 0;
  /** 滚动上报 rAF 句柄（每帧至多一次 reportStatus + 右轨同步请求） */
  private scrollReportRaf = 0;
  private history: number[] = [];
  private hIndex = -1;
  private follow = false;
  /** 用户仍停在文档尾部（未上翻）：为真时跟随模式才把视图贴到底部 */
  private followPinned = true;
  private followTimer: ReturnType<typeof setInterval> | null = null;
  private fontSize: number; // 默认 12px / 行高 1.6（持久化）
  private renderedKey = '';
  private filling = false;
  private pendingFill = false;
  private lastReportedScroll = 0;
  private unlisten?: () => void;
  private destroyed = false;
  /** 行缓存版本（缩略图据此判断密度条是否需要重建，避免滚动路径全量重画） */
  private cacheVersion = 0;

  // ---- Markdown 标题折叠（≤2 万行启用）----
  private headings = new Map<number, number>(); // 真实行 → 标题层级
  private folded = new Set<number>();
  private dispLines: number[] | null = null; // 显示行(0基) → 真实行(1基)；null=未折叠模式
  private foldReady = false;

  private get foldEligible(): boolean {
    return this.opts.language === 'Markdown' && this.totalLines > 0 && this.totalLines <= 20000 && !this.indexing;
  }
  private get dispCount(): number {
    return this.dispLines ? this.dispLines.length : this.totalLines;
  }
  private realOfDisp(disp0: number): number {
    if (!this.dispLines) return disp0 + 1;
    return this.dispLines[Math.min(Math.max(0, disp0), this.dispLines.length - 1)] ?? disp0 + 1;
  }
  private dispOfReal(real: number): number {
    if (!this.dispLines) return real - 1;
    let lo = 0;
    let hi = this.dispLines.length - 1;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (this.dispLines[mid] < real) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }

  private async ensureFoldMap(): Promise<void> {
    if (!this.foldEligible || this.foldReady) return;
    const BATCH = 5000;
    for (let from = 1; from <= this.totalLines;) {
      try {
        const got = await this.fetchLines(this.path, from, Math.min(this.totalLines, from + BATCH - 1), this.encoding);
        if (!got.length) return;
        for (const l of got) {
          const m = l.text.match(/^(#{1,6})\s+\S/);
          if (m) this.headings.set(l.no, m[1].length);
        }
        from = got[got.length - 1].no + 1;
      } catch {
        return; // 索引变化等情况放弃本轮
      }
    }
    this.foldReady = true;
    this.rebuildDisp();
  }

  private foldScheduled = false;
  /** 折叠地图后台构建（性能：原先 Markdown 首屏前同步全量读 ≤2 万行，改首屏后 idle 构建再补渲染） */
  private scheduleFoldMap(): void {
    if (!this.foldEligible || this.foldReady || this.foldScheduled) return;
    this.foldScheduled = true;
    const idle = (cb: () => void): void => {
      if (typeof requestIdleCallback === 'function') requestIdleCallback(cb, { timeout: 1500 });
      else setTimeout(cb, 250);
    };
    idle(() => {
      this.foldScheduled = false;
      if (this.destroyed) return;
      void this.ensureFoldMap().then(() => {
        if (this.destroyed) return;
        this.updateSizer();
        this.scheduleFill();
        this.reportStatus();
      });
    });
  }

  private rebuildDisp(): void {
    if (!this.foldReady || this.folded.size === 0) {
      this.dispLines = null;
      return;
    }
    const disp: number[] = [];
    let skippingUntilLevel = 0;
    for (let n = 1; n <= this.totalLines; n++) {
      const lvl = this.headings.get(n);
      if (skippingUntilLevel > 0) {
        if (lvl && lvl <= skippingUntilLevel) {
          skippingUntilLevel = 0;
        } else {
          continue;
        }
      }
      disp.push(n);
      if (this.folded.has(n) && lvl) skippingUntilLevel = lvl;
    }
    this.dispLines = disp;
  }

  private toggleFold(line: number): void {
    if (!this.headings.has(line)) return;
    if (this.folded.has(line)) this.folded.delete(line);
    else this.folded.add(line);
    this.rebuildDisp();
    this.updateSizer();
    this.scheduleFill();
    this.reportStatus();
  }

  constructor(
    host: HTMLElement,
    path: string,
    private opts: {
      onStatus: (s: TextViewStatus) => void;
      onScrollPersist: (path: string, scrollTop: number) => void;
      restoreScroll: number;
      language?: string | null;
      /** 右轨同步请求：滚动与填充完成时调用；创建与拆除缩略图在壳层的右轨宿主 */
      onRailSync?: () => void;
      /** 行号可见性（缺省开可切；与编辑面一致） */
      showLineNumbers?: boolean;
      /** 字号（10–18，持久化值传入） */
      fontSize?: number;
      /** Ctrl+滚轮缩放回调（app 侧持久化并同步编辑态） */
      onFontSize?: (n: number) => void;
      /** 右键上下文菜单（app 侧实现；缺省用 webview 默认菜单） */
      onContextMenu?: (x: number, y: number, line: number) => void;
      /** 提取边界提示（OOXML/PDF 超限/丢弃内容说明，app 侧接 flash；视图不反向依赖 shell） */
      onNotice?: (msg: string) => void;
      /** 超 10 MiB 流式大文件顶部“提取 / 拆分此文件…”直达回调；未传时派发 ziedit:open-text-job 自定义事件 */
      onOpenTextJob?: (path: string) => void;
    }
  ) {
    this.host = host;
    this.path = path;
    this.fontSize = opts.fontSize ?? 12;
    this.showLn = opts.showLineNumbers !== false;
  }

  /** 同类型改名后只换路径，不重读文件；在途的采样批按新租约重取，迟到结果拒收。 */
  adoptPath(path: string): void {
    this.path = path;
    this.mmSamples.repath();
    this.scheduleSampleFetch();
  }

  /** 右轨数据适配器：首次被问到时建立并复用 */
  private rail: MinimapAdapter | null = null;
  private invisibleOn = false;
  private showLn = true;

  // ---- 查看态矩形选区（Alt+拖拽框选竖块复制，任意大小文件可用；列是视觉列）----
  private rectSel: { lineA: number; colA: number; lineB: number; colB: number } | null = null;
  private rectDragging = false;
  /** 进行中的矩形拖拽挂在 document / window 上的监听；松手、失焦、指针取消或视图销毁时解除。 */
  private rectDragCleanup: (() => void) | null = null;
  private charW = 0; // 等宽字符像素宽（随字号缓存）
  private gutterW = 0; // 行号栏宽（--gutter-w 为静态令牌）：懒读缓存，拖拽 posAt 不再每次 getComputedStyle

  /** 当前是否存在矩形选区（右键「复制矩形选区」显示依据） */
  hasRectSelection(): boolean {
    return this.rectSel != null;
  }

  get rectSize(): { lines: number; cols: number } | null {
    const r = this.rectSel;
    return r ? { lines: Math.abs(r.lineB - r.lineA) + 1, cols: Math.abs(r.colB - r.colA) + 1 } : null;
  }

  /** 当前矩形（视觉列窗口）。 */
  private rectSpan(): RectSpan | null {
    const r = this.rectSel;
    return r ? rectSpanOfCells({ line: r.lineA, cell: r.colA }, { line: r.lineB, cell: r.colB }) : null;
  }

  /** 矩形覆盖的行：折叠态下只含显示出来的行——被折叠藏起的行不在读者框选的范围里。 */
  private rectLinesBetween(fromLine: number, toLine: number): number[] {
    const out: number[] = [];
    const shown = this.dispLines ? new Set(this.dispLines) : null;
    for (let n = fromLine; n <= toLine; n++) {
      if (!shown || shown.has(n)) out.push(n);
    }
    return out;
  }

  /** 矩形选区补齐文本（短行补空格，与编辑态列复制同口径）。未缓存的行逐行回源补读。 */
  async rectCopyText(): Promise<string | null> {
    const rect = this.rectSpan();
    if (!rect) return null;
    const { colStart, colEnd } = rect;
    const rows = this.rectLinesBetween(rect.fromLine, rect.toLine);
    const last = rows[rows.length - 1] ?? rect.fromLine;
    // 逐行检查缓存：只看每批的首尾会漏掉批中间没缓存的行，复制出来就是一串空格
    for (const n of rows) {
      if (this.lines.has(n)) continue;
      try {
        const got = await this.fetchLines(this.path, n, Math.min(last, n + FETCH_BATCH - 1), this.encoding);
        for (const l of got) this.lines.set(l.no, l.text);
        this.cacheVersion++;
      } catch (err) {
        // 超长单行走有界分段通道（与视口填充同口径）；其余失败留待循环后按「是否有行缺失」
        // 统一判定——取不到的行不能当空行复制出去（静默的错误数据）
        if (parseError(err).code !== 'LINE_WINDOW_TOO_LARGE') continue;
        // 有界分段只保证取到行首一段；框选范围落在后续分段里时取不全，不能拿行首内容冒充
        const seg = await this.fetchLongLine(n, 0);
        if (!seg || seg.nextOffset != null) {
          this.opts.onNotice?.(tf('err.readFail', t('msg.rectCopyIncomplete')));
          return null;
        }
      }
    }
    if (rows.some(n => !this.lines.has(n))) {
      // 矩形复制要么完整要么不做：索引重建中 / 读取失败 / 分段也取不到 → 明确提示，不写剪贴板
      this.opts.onNotice?.(tf('err.readFail', t('msg.rectCopyIncomplete')));
      return null;
    }
    const out: string[] = [];
    for (const n of rows) {
      const text = this.lines.get(n) ?? '';
      // colStart / colEnd 是像素格（视觉列）——按本行文本映射字符边界再切，短行按视觉宽补齐
      const a = charAtVisualCol(text, colStart);
      const b = charAtVisualCol(text, colEnd);
      const cut = text.slice(Math.min(a, b), Math.max(a, b));
      const missing = colEnd - colStart - visualWidth(cut, colStart);
      out.push(missing > 0 ? cut + ' '.repeat(missing) : cut);
    }
    const joined = out.join('\n');
    markRectCopy(true, joined); // 查看态矩形复制同样记来源标记（跨视图存活）
    return joined;
  }

  private clearRectSelection(): void {
    if (!this.rectSel) return;
    this.rectSel = null;
    this.render(true);
    this.reportStatus();
  }

  private measureCharW(): number {
    if (this.charW > 0) return this.charW;
    const span = document.createElement('span');
    span.style.cssText = `position:absolute;visibility:hidden;white-space:pre;font:${getComputedStyle(this.scroller).font}`;
    span.textContent = '0'.repeat(50);
    this.scroller.appendChild(span);
    this.charW = span.getBoundingClientRect().width / 50 || 7.2;
    span.remove();
    return this.charW;
  }

  /** 鼠标坐标 →（真实行, 视觉列）：y 按行高；x 减去行号栏（只在行号显示时才占位）与文本内边距后按字符宽取整。 */
  private posAt(ev: MouseEvent): { line: number; col: number } {
    const r = this.scroller.getBoundingClientRect();
    const disp = Math.max(0, Math.floor((ev.clientY - r.top + this.scroller.scrollTop) / LINE_HEIGHT));
    const line = this.realOfDisp(disp);
    if (this.showLn && !this.gutterW) this.gutterW = parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--gutter-w')) || 46;
    const gutterW = this.showLn ? this.gutterW : 0;
    const x = ev.clientX - r.left + this.scroller.scrollLeft - gutterW - 16; // 16 = .tv-tx padding-left
    const col = Math.max(0, Math.floor(x / this.measureCharW()));
    return { line, col };
  }

  private onMouseDown(ev: MouseEvent): void {
    // 按下处置统一走 rectPointerPlan（判决见 rect.ts）：右键要留着矩形给「复制矩形选区」入口——
    // 不区分按键的话，右键按下先清矩形，随后构建菜单时矩形已不在，该入口在查看态永不出现
    const plan = rectPointerPlan(ev.button, false, ev.altKey, this.rectSel != null);
    if (plan.drag) {
      // Alt+拖拽：矩形选区（阻止原生文本选择）
      ev.preventDefault();
      const p = this.posAt(ev);
      this.rectSel = { lineA: p.line, colA: p.col, lineB: p.line, colB: p.col };
      this.rectDragging = true;
      this.render(true);
      this.reportStatus();
      let raf = 0;
      const onMove = (e2: MouseEvent): void => {
        cancelAnimationFrame(raf);
        if (!this.rectDragging) return;
        const q = this.posAt(e2);
        if (this.rectSel) {
          this.rectSel.lineB = q.line;
          this.rectSel.colB = q.col;
          this.render(true);
          this.reportStatus();
        }
        autoScrollBeyond(this.scroller, e2.clientY, () => {
          raf = requestAnimationFrame(() => onMove(e2));
        });
      };
      const release = (): void => {
        document.removeEventListener('mousemove', onMove);
        document.removeEventListener('mouseup', onUp);
        window.removeEventListener('blur', cancel);
        window.removeEventListener('pointercancel', cancel);
        this.rectDragCleanup = null;
      };
      const onUp = (): void => {
        cancelAnimationFrame(raf);
        this.rectDragging = false;
        if (this.rectSel && this.rectSel.lineA === this.rectSel.lineB && this.rectSel.colA === this.rectSel.colB) {
          this.clearRectSelection();
        }
        release();
      };
      // 窗口失焦、指针被系统取消：拖拽半途而止，已框出的选区原样保留
      const cancel = (): void => {
        cancelAnimationFrame(raf);
        this.rectDragging = false;
        release();
      };
      this.rectDragCleanup = release;
      document.addEventListener('mousemove', onMove);
      document.addEventListener('mouseup', onUp);
      window.addEventListener('blur', cancel);
      window.addEventListener('pointercancel', cancel);
    } else if (plan.clear && this.rectSel) {
      this.clearRectSelection();
    }
  }

  /** 向右轨宿主提供数据的唯一方式：查看面已销毁时返回 null。
   *  文本查看面不再自行构造缩略图，只提供数据——创建、同步、拆除都在壳层的右轨宿主里。 */
  railAdapter(): MinimapAdapter | null {
    if (this.destroyed) return null;
    this.rail ??= {
      scrollTop: () => this.scroller.scrollTop,
      scrollHeight: () => this.scroller.scrollHeight,
      clientHeight: () => this.scroller.clientHeight,
      scrollTo: y => (this.scroller.scrollTop = y),
      totalLines: () => this.dispCount || this.totalLines,
      realLineOf: d => (this.dispLines ? (this.dispLines[d - 1] ?? d) : d),
      lineText: n => this.lines.get(n),
      lineSpans: n => (this.hlLang ? this.mmLineSpans(n) : undefined),
      // 离散协议：摘要只读缓存；组件只在缺行集合或摘要版本变化时再次请求
      lineSamples: lines => lines.map(n => this.mmSamples.cached.get(n)),
      requestSamples: lines => this.mmRequestSamples(lines),
      samplesVersion: () => this.mmSamples.version,
      goToLine: line => void this.goToLine(line, undefined, false),
      cacheVersion: () => this.cacheVersion,
      spansVersion: () => (this.hlLang ? this.hlVer : 0),
    };
    return this.rail;
  }

  /** 不可见字符高亮开关 */
  setInvisibleVisible(v: boolean): void {
    this.invisibleOn = v;
    this.render(true);
  }

  /** 行号可见性开关：关时行号元素逐行隐藏（CSS .tv-noln 同口径） */
  setLineNumbersVisible(v: boolean): void {
    this.showLn = v;
    this.render(true);
  }

  async mount(): Promise<void> {
    this.buildDom();
    if (this.opts.language !== 'Docx' && this.opts.language !== 'Pdf' && this.opts.language !== 'Pptx') {
      const unlisten = await onTextIndex(e => {
      if (e.path !== this.path || this.destroyed) return;
      if (e.error) {
        // 索引构建失败不静默：退出 indexing 态并提示，用户可重载重试
        this.indexing = false;
        this.updateSizer();
        this.reportStatus();
        return;
      }
      this.totalLines = e.totalLines ?? this.totalLines;
      this.indexing = false;
        // 索引（重）建成：行缓存一律作废。行数没变不代表内容没变——日志轮换成同样行数、
        // 或先追加后截回原行数时，旧行文本已经不属于当前文件；折叠地图与采样随之失效
        this.lines.clear();
        this.longLines.clear();
        this.longLineVersion++;
        this.cacheVersion++;
        this.hlCacheKey = '';
        this.foldReady = false;
        this.headings.clear();
        this.folded.clear();
        this.dispLines = null;
        this.mmSamples.invalidate(); // 按旧内容取的采样作废：在途拒收、摘要清空
      this.updateSizer();
      this.syncFollow();
      this.scheduleFill();
      this.reportStatus();
      this.scheduleSampleFetch(); // 索引期间排队的采样行：视口填充完成后派发
    });
      // await 期间视图被销毁：监听立即卸载，不再继续挂载
      if (this.destroyed) {
        unlisten();
        return;
      }
      this.unlisten = unlisten;
    }
    try {
      if (this.opts.language === 'Docx' || this.opts.language === 'Pdf' || this.opts.language === 'Pptx') {
        const info = await (this.opts.language === 'Pdf' ? pdfOpen : docxOpen)(this.path);
        this.totalLines = info.paraCount;
        this.size = info.totalChars;
        this.encoding = 'UTF-8';
        this.indexing = false;
        this.updateSizer();
        // 提取边界提示：Word 说明正文-only 提取范围；超限再追加部分显示警告（PDF 文本层为既定非目标，仅超限提示）
        if (this.opts.onNotice) {
          const parts: string[] = [];
          if (this.opts.language === 'Docx') parts.push(t('ooxml.docxScope'));
          if (this.opts.language === 'Pptx') parts.push(t('ooxml.pptxScope'));
          if (info.truncated) parts.push(t('ooxml.truncated'));
          if (parts.length) this.opts.onNotice(parts.join(' '));
        }
      } else {
      const info = await textOpen(this.path);
      this.size = info.len;
      this.encoding = info.encoding.name;
      this.encodingSource = info.encoding.source;
      this.newline = info.newline;
      this.updateLargeBar();
      if (info.indexReady) {
        this.totalLines = info.totalLines;
        this.indexing = false;
      } else {
        this.indexing = true;
      }
      this.setupHighlight(this.opts.language ?? null);
      // 打开即知总行数（indexReady）的文件也要立即撑高滚动区：
      // 不能只靠 text-index 事件路径调 updateSizer，否则 ≤8MB 文件的 sizer 不会设置，滚动被钳制在首屏
      this.updateSizer();
      }
    } catch (err) {
      this.viewport.textContent = tf('err.openFail', errorText(err));
      if (!this.destroyed) this.reportStatus();
      return;
    }
    if (this.destroyed) return; // 打开期间视图已被销毁（登记表释放）：不再上报状态、不填充
    this.reportStatus();
    if (this.opts.restoreScroll > 0) {
      this.scroller.scrollTop = this.opts.restoreScroll;
    }
    // 缩略图：组件由壳层的右轨宿主在挂载完成后经 railAdapter() 创建
    await this.fill();
    this.reportStatus();
    this.scroller.addEventListener('scroll', () => this.onScroll(), { passive: true });
    this.scroller.addEventListener('keydown', e => this.onKey(e));
    // 监听必须是 passive：非 passive 的滚轮监听会让每一笔滚轮先派发到主线程再决定滚不滚，合成器线程的即时滚动就没了。
    // Ctrl+滚轮没有浏览器默认动作可拦（宿主已关闭 WebView2 的缩放控制），字号缩放不需要 preventDefault。
    this.scroller.addEventListener('wheel', e => this.onWheel(e), { passive: true });
    this.scroller.addEventListener('mousedown', e => this.onMouseDown(e));
    this.scroller.addEventListener('contextmenu', e => {
      if (!this.opts.onContextMenu) return;
      e.preventDefault();
      this.opts.onContextMenu(e.clientX, e.clientY, this.currentLine());
    });
    this.scroller.tabIndex = 0;
  }

  /** 语言名 → 高亮启用（在首次 fill 前，树/打开信息到位后调用） */
  private setupHighlight(language: string | null): void {
    this.hlLang = hasHighlight(language, this.size) ? language : null;
  }

  /** 状态栏"语法高亮"组合格：开/关纯文本 */
  setHighlight(on: boolean): void {
    const lang = this.opts.language ?? null;
    this.hlLang = on && hasHighlight(lang, this.size) ? lang : null;
    this.hlSpanMap = null;
    this.hlCacheKey = '';
    this.renderedKey = '';
    this.mmSpanCache.clear();
    this.mmSamples.resample();
    void this.fill();
    this.reportStatus();
  }

  /**
   * 手动指定高亮语言（状态栏语言选择弹窗）。
   * @param lang 语言名；null=跟随扩展名自动探测；''=纯文本
   */
  setHighlightLanguage(lang: string | null | 'auto'): void {
    if (lang === null || lang === 'auto') {
      this.setupHighlight(this.opts.language ?? null);
    } else if (lang === '') {
      this.hlLang = null;
    } else {
      this.hlLang = hasHighlight(lang, this.size) ? lang : null;
    }
    this.hlSpanMap = null;
    this.hlCacheKey = '';
    this.renderedKey = '';
    this.mmSpanCache.clear();
    this.mmSamples.resample();
    void this.fill();
    this.reportStatus();
  }

  /** 滚动容器（供列标记覆盖层同步横向滚动） */
  get scrollEl(): HTMLDivElement {
    return this.scroller;
  }

  destroy(): void {
    this.destroyed = true;
    this.stopFollow();
    if (this.scrollReportRaf) cancelAnimationFrame(this.scrollReportRaf);
    this.scrollReportRaf = 0;
    if (this.sampleTimer) clearTimeout(this.sampleTimer);
    this.sampleTimer = null;
    // 与编辑面同一处置：先 hide()（摘掉 document 的 Esc 监听、清掉未决的计数定时器）再摘元素；
    // buildDom 之前放弃的视图没有查找栏
    this.findBar?.hide();
    this.findBar?.el.remove();
    this.mmSamples.invalidate();
    this.unlisten?.();
    this.rectDragCleanup?.(); // 拖拽半途被销毁：解除挂在 document / window 上的监听
    this.rectDragCleanup = null;
    this.rail = null; // 右轨组件由壳层的右轨宿主随视图拆除销毁；这里只放下数据适配器
  }

  private buildDom(): void {
    this.host.innerHTML = '';
    this.scroller = document.createElement('div');
    this.scroller.className = 'tv-scroller';
    // 可访问性：滚动容器是一个文档区域，读屏软件按「文本视图」称呼它（复用视图菜单的语言键，不另造文案）
    this.scroller.setAttribute('role', 'document');
    this.scroller.setAttribute('aria-label', t('act.textView'));
    this.scroller.style.setProperty('--tv-fs', `${this.fontSize}px`);
    this.sizer = document.createElement('div');
    this.sizer.className = 'tv-sizer';
    this.viewport = document.createElement('div');
    this.viewport.className = 'tv-viewport';
    this.sizer.appendChild(this.viewport);
    this.scroller.appendChild(this.sizer);

    // 超 10 MiB 流式大文件常驻顶部辅助条：说明当前只读状态并提供提取/拆分直达按钮
    this.largeBar = document.createElement('div');
    this.largeBar.className = 'tv-large-bar';
    this.largeBar.setAttribute('role', 'region');
    this.largeBar.setAttribute('aria-label', tr('tv.largeFileBar', 'Large file read-only helper'));
    this.largeBar.style.cssText = 'position:absolute;top:0;left:0;right:0;height:36px;box-sizing:border-box;display:none;align-items:center;gap:10px;padding:0 12px;background:var(--chrome);border-bottom:1px solid var(--border);font-size:12px;color:var(--muted);z-index:4';
    this.largeBar.hidden = true;
    this.largeBarMsg = document.createElement('span');
    this.largeBarMsg.className = 'tv-large-bar-msg';
    const jobBtn = document.createElement('button');
    jobBtn.type = 'button';
    jobBtn.className = 'dlg-btn tv-large-job-btn';
    jobBtn.textContent = tr('tv.largeFileJobBtn', 'Extract / Split this file…');
    jobBtn.addEventListener('click', () => {
      if (this.opts.onOpenTextJob) {
        this.opts.onOpenTextJob(this.path);
      } else {
        this.host.dispatchEvent(new CustomEvent('ziedit:open-text-job', { bubbles: true, detail: { path: this.path } }));
      }
    });
    this.largeBar.append(this.largeBarMsg, jobBtn);

    // 统一查找栏 FindBar：Rust 计数（第 N/共 M 处）+ 全部高亮三色；
    // 流式查看面无替换（FindBar 不传 onRequestReplace 即隐藏 ▸）
    this.findBar = new FindBar({
      run: (needle, opts, dir, count, jump) => this.runFind(needle, opts, dir, count, jump),
      onHighlightAll: (needle, opts) => this.setFindNeedle(needle, opts.caseSensitive, opts),
      onClosed: () => this.scroller.focus(),
    });

    // 跳转行栏（goto 专用）
    this.bar = document.createElement('div');
    this.bar.className = 'tv-bar';
    this.bar.style.display = 'none';
    this.barInput = document.createElement('input');
    this.barInput.className = 'tv-bar-input';
    this.barInput.placeholder = t('tv.gotoPlaceholder');
    this.bar.appendChild(this.barInput);
    this.barInput.addEventListener('keydown', e => {
      e.stopPropagation();
      if (e.key === 'Enter') void this.barAction();
      if (e.key === 'Escape') this.hideBar();
    });

    this.host.append(this.largeBar, this.findBar.el, this.bar, this.scroller);
  }

  private updateLargeBar(): void {
    if (!this.largeBar) return;
    const isLargeText = this.opts.language !== 'Docx' && this.opts.language !== 'Pdf' && this.opts.language !== 'Pptx' && this.size > EDIT_LIMIT;
    this.largeBar.hidden = !isLargeText;
    this.largeBar.style.display = isLargeText ? 'flex' : 'none';
    if (isLargeText) {
      this.largeBarMsg.textContent = tf('edit.tooLarge', (this.size / 1048576).toFixed(1));
      this.scroller.style.top = '36px';
      this.bar.style.top = '36px';
      this.findBar.el.style.top = '36px';
    } else {
      this.scroller.style.top = '';
      this.bar.style.top = '';
      this.findBar.el.style.top = '';
    }
  }

  private async barAction(): Promise<void> {
    const v = this.barInput.value.trim();
    if (this.barMode === 'goto') {
      const n = parseInt(v, 10);
      if (Number.isFinite(n) && n >= 1) await this.goToLine(n, undefined, true);
      this.hideBar();
    }
  }

  /** 统一查找栏执行器（查看态）：Rust text_find，环绕由本层实现；计数仅在正向扫描时请求 */
  private async runFind(
    needle: string,
    opts: FindOptions,
    dir: 1 | -1,
    count: boolean,
    jump: boolean
  ): Promise<FindRunResult> {
    const noCounts = { total: null, before: null };
    if (!needle || this.opts.language === 'Docx' || this.opts.language === 'Pdf' || this.opts.language === 'Pptx') return { hit: null, counts: noCounts };
    try {
      const base = this.findCurHit ?? this.currentLine();
      // 游标：同一行支持双向续查（正向从当前列+1，反向严格早于当前列）；未命中过则以当前行为基准。
      let r = dir === 1
        ? await textFind(this.path, needle, opts, base, count, false, this.findCurHit != null ? (this.findCurCol ?? 0) + 1 : undefined)
        : await textFind(this.path, needle, opts, this.findCurHit != null ? base : base + 1, false, true, this.findCurHit != null ? this.findCurCol ?? 1 : undefined);
      if (!r.hit) {
        // 环绕：正向回文件头；反向取全文最后一个（超大 from_line）
        r = dir === 1
          ? await textFind(this.path, needle, opts, 1, false, false)
          : await textFind(this.path, needle, opts, Number.MAX_SAFE_INTEGER, false, true);
      }
      if (!r.hit) return { hit: null, counts: r.total != null ? r : noCounts };
      this.findCurHit = r.hit.line;
      this.findCurCol = r.hit.col;
      if (jump) await this.goToLine(r.hit.line, r.hit.col, false);
      return { hit: r.hit, counts: r.total != null ? r : noCounts };
    } catch {
      // INDEXING / 读取失败等：不跳转不计数
      return { hit: null, counts: noCounts };
    }
  }

  private showBar(mode: 'goto'): void {
    this.barMode = mode;
    this.bar.style.display = 'flex';
    this.barInput.value = '';
    this.barInput.focus();
  }

  private hideBar(): void {
    this.barMode = null;
    this.bar.style.display = 'none';
    this.scroller.focus();
  }

  /** shell 菜单/工具栏接线入口（chrome：查找与跳转动作）；seed=选词回填（IR Ctrl+F） */
  openFindBar(seed = ''): void {
    this.findCurHit = null;
    this.findCurCol = null;
    this.findBar.show(seed);
  }

  /** F3/Shift+F3：栏未开时先打开（不自动跳，无词可跳），已开时步进 */
  findStep(dir: 1 | -1): void {
    if (!this.findBar.visible) {
      this.openFindBar();
      return;
    }
    void this.findBar.go(dir);
  }

  openGotoBar(): void {
    this.showBar('goto');
  }

  private onKey(e: KeyboardEvent): void {
    if (e.ctrlKey && (e.key === 'f' || e.key === 'F')) {
      e.preventDefault();
      this.openFindBar();
    } else if (e.ctrlKey && (e.key === 'g' || e.key === 'G')) {
      e.preventDefault();
      this.showBar('goto');
    } else if (e.altKey && e.key === 'ArrowLeft') {
      e.preventDefault();
      this.historyBack();
    } else if (e.altKey && e.key === 'ArrowRight') {
      e.preventDefault();
      this.historyForward();
    } else if (e.key === 'Escape') {
      if (this.rectSel) this.clearRectSelection();
      this.hideBar();
    }
    // 流式查看面不可编辑：不提供 Alt+C 进列模式与键入即编辑入口
  }

  /** 当前查找词（字符级命中高亮：命中行弱底 + 词强色 + 当前第三色；沿用正则/全字/折叠口径） */
  setFindNeedle(needle: string, caseSensitive: boolean, opts?: Partial<FindOptions>): void {
    this.findNeedle = needle;
    this.findOpts = {
      caseSensitive,
      wholeWord: opts?.wholeWord ?? false,
      regex: opts?.regex ?? false,
    };
    if (!needle) {
      this.findCurHit = null;
      this.findCurCol = null;
    }
    this.render(true);
  }

  private findNeedle = '';
  private findOpts: FindOptions = { caseSensitive: false, wholeWord: false, regex: false };
  /** 当前命中列（runFind 命中时记录，renderLineHtml 标 current 第三色） */
  private findCurCol: number | null = null;

  private lineFindRanges(text: string): Array<{ from: number; to: number }> {
    if (!this.findNeedle) return [];
    try {
      return findAllIn(text, this.findNeedle, this.findOpts, 5000)
        .filter(m => m.to > m.from)
        .map(m => ({ from: m.from, to: m.to }));
    } catch {
      return [];
    }
  }

  /** 行 n 落在矩形选区内的字符区间（钳到行内实际长度）。列是 posAt 给出的像素格（视觉列），
   *  按本行文本映射到字符边界——直接当字符索引用的话，CJK 行的高亮相对拖拽轨迹右移错位。 */
  private lineRectRanges(n: number, text: string, rect: RectSpan): Array<{ from: number; to: number }> {
    if (n < rect.fromLine || n > rect.toLine) return [];
    const a = charAtVisualCol(text, rect.colStart);
    const b = charAtVisualCol(text, rect.colEnd);
    return a < b ? [{ from: a, to: b }] : [];
  }

  /** 行 n 在矩形选区内、落在行尾之外的格数：那里没有字符可标，由行尾占位补出高亮。 */
  private lineVirtualCells(n: number, text: string, rect: RectSpan): number {
    return n < rect.fromLine || n > rect.toLine ? 0 : rectVirtualCells(text, rect);
  }

  private onWheel(e: WheelEvent): void {
    if (!e.ctrlKey) return;
    const next = clampFontSize(this.fontSize - Math.sign(e.deltaY));
    if (next !== this.fontSize) {
      this.setFontSize(next);
      this.opts.onFontSize?.(next);
    }
  }

  /** 设置字号（菜单/设置入口；滚轮路径经 onWheel 后也走这里保持一致） */
  setFontSize(n: number): void {
    const v = clampFontSize(n);
    if (v === this.fontSize) return;
    this.fontSize = v;
    this.charW = 0; // 字号变化后重测字符宽（矩形选区列定位用）
    this.gutterW = 0; // 与 charW 同步失效，根样式若变下次 posAt 重读
    this.scroller?.style.setProperty('--tv-fs', `${v}px`);
    this.render(true);
  }

  // ---- 位置历史----
  private pushHistory(line: number): void {
    this.history = this.history.slice(0, this.hIndex + 1);
    if (this.history[this.history.length - 1] !== line) {
      this.history.push(line);
      if (this.history.length > HISTORY_MAX) this.history.shift();
      this.hIndex = this.history.length - 1;
    }
  }

  private historyBack(): void {
    if (this.hIndex > 0) {
      this.hIndex -= 1;
      void this.goToLine(this.history[this.hIndex], undefined, false);
    }
  }

  private historyForward(): void {
    if (this.hIndex < this.history.length - 1) {
      this.hIndex += 1;
      void this.goToLine(this.history[this.hIndex], undefined, false);
    }
  }

  // ---- 日志跟随（tail -f 语义）----
  toggleFollow(): void {
    if (this.opts.language === 'Docx' || this.opts.language === 'Pdf' || this.opts.language === 'Pptx') return;
    if (this.follow) {
      this.stopFollow();
    } else {
      this.follow = true;
      // 开启即贴底并置位「停在尾部」：跟随只在用户未上翻时生效（见 syncFollow）
      this.followPinned = true;
      this.scroller.scrollTop = this.scroller.scrollHeight;
      this.followTimer = setInterval(() => void this.followTick(), FOLLOW_POLL_MS);
      void this.followTick();
    }
    this.reportStatus();
  }

  /** 视口是否停在文档尾部（容差两行） */
  private atTail(): boolean {
    return this.scroller.scrollTop + this.scroller.clientHeight >= this.sizer.clientHeight - LINE_HEIGHT * 2;
  }

  /** 跟随模式的贴底：用户上翻查看历史时不被索引事件拽回底部，滚回底部即恢复 */
  private syncFollow(): void {
    if (this.follow && this.followPinned) this.scroller.scrollTop = this.sizer.clientHeight;
  }

  private stopFollow(): void {
    this.follow = false;
    if (this.followTimer) {
      clearInterval(this.followTimer);
      this.followTimer = null;
    }
  }

  private async followTick(): Promise<void> {
    if (this.destroyed) return;
    try {
      const r = await textRefresh(this.path);
      if (r.changed) {
        this.size = r.len;
        this.updateLargeBar();
        this.indexing = true;
        this.reportStatus();
      }
    } catch {
      /* 文件暂时不可读：跳过本轮 */
    }
  }

  private currentLine(): number {
    return this.realOfDisp(Math.floor(this.scroller.scrollTop / LINE_HEIGHT));
  }

  async goToLine(line: number, _col?: number, record = false): Promise<void> {
    const clamped = Math.max(1, line);
    if (record) this.pushHistory(this.currentLine());
    await this.ensureFoldMap();
    if (this.foldEligible && !this.foldReady) await this.ensureFoldMap();
    await this.fillAround(clamped);
    const disp = this.dispOfReal(clamped);
    this.scroller.scrollTop = Math.max(0, disp * LINE_HEIGHT - this.scroller.clientHeight / 3);
    this.render(true);
    this.reportStatus();
  }

  private updateSizer(): void {
    const est = this.indexing ? Math.max(1, Math.floor(this.size / 80)) : this.dispCount;
    this.sizer.style.height = `${Math.max(1, est) * LINE_HEIGHT}px`;
  }

  private onScroll(): void {
    this.followPinned = this.atTail();
    this.scheduleFill();
    this.scheduleScrollReport();
    if (Math.abs(this.scroller.scrollTop - this.lastReportedScroll) > 200) {
      this.lastReportedScroll = this.scroller.scrollTop;
      this.opts.onScrollPersist(this.path, this.scroller.scrollTop);
    }
  }

  /** 滚动上报 rAF 合并：scroll 事件每帧至多触发一次
   *  reportStatus + 右轨同步请求；scheduleFill 自带 filling/pending 调度机制，不在此动。 */
  private scheduleScrollReport(): void {
    if (this.scrollReportRaf) return;
    this.scrollReportRaf = requestAnimationFrame(() => {
      this.scrollReportRaf = 0;
      if (this.destroyed) return;
      this.reportStatus();
      this.opts.onRailSync?.();
    });
  }

  private scheduleFill(): void {
    if (this.filling) {
      this.pendingFill = true;
      return;
    }
    this.filling = true;
    void this.fill().finally(() => {
      this.filling = false;
      if (this.pendingFill) {
        this.pendingFill = false;
        this.scheduleFill();
      }
    });
  }

  /** 视口填充入口：进行中计数让稀疏采样让路（视口读取优先），结束后补调度排队中的采样行。 */
  private async fill(): Promise<void> {
    this.readsBusy++;
    try {
      await this.fillWindow();
    } finally {
      if (--this.readsBusy === 0) this.scheduleSampleFetch();
    }
  }

  private async fillWindow(): Promise<void> {
    const revision = this.encodingRevision;
    // 折叠地图不阻塞首屏（性能：idle 构建，完成后补一次 sizer/fill）
    if (this.foldEligible && !this.foldReady) this.scheduleFoldMap();
    const { from, to } = visibleRange(
      this.scroller.scrollTop,
      this.scroller.clientHeight,
      this.indexing ? Math.max(1, Math.floor(this.size / 80)) : this.dispCount
    );
    if (this.indexing) return;
    // 显示窗口 → 真实行集合（折叠时是离散子集）
    const realLines: number[] = [];
    for (let d = from - 1; d <= to - 1; d++) {
      const real = this.realOfDisp(d);
      if (realLines[realLines.length - 1] !== real) realLines.push(real);
    }
    const missing: Array<[number, number]> = [];
    let start = 0;
    for (const n of realLines) {
      if (!this.lines.has(n)) {
        if (!start) start = n;
      } else if (start) {
        missing.push([start, n - 1]);
        start = 0;
      }
    }
    if (start) missing.push([start, realLines[realLines.length - 1]]);
    for (const [a, b] of missing) {
      for (let x = a; x <= b;) {
        const hi = Math.min(b, x + FETCH_BATCH - 1);
        try {
          const got = await this.fetchLines(this.path, x, hi, this.encoding);
          if (this.destroyed || revision !== this.encodingRevision) return;
          if (!got.length) break;
          for (const l of got) this.lines.set(l.no, l.text);
          x = got[got.length - 1].no + 1;
          if (this.lines.trimToBudget(this.currentLine())) this.cacheVersion++;
          this.cacheVersion++;
        } catch (err) {
          if (this.destroyed || revision !== this.encodingRevision) return;
          const code = parseError(err).code;
          if (code === 'INDEXING') return;
          if (code === 'LINE_WINDOW_TOO_LARGE') {
            const segment = await this.fetchLongLine(x, 0, revision);
            if (segment) {
              x++;
              continue;
            }
            // 片段取回因销毁 / 代次过期被丢弃：这不是读取失败，不再覆写错误文案
            if (this.destroyed || revision !== this.encodingRevision) return;
          }
          this.viewport.textContent = tf('err.readFail', errorText(err));
          return;
        }
      }
    }
    this.render();
  }

  private async fillAround(line: number): Promise<void> {
    if (this.lines.has(line) || this.longLines.has(line)) return;
    const revision = this.encodingRevision;
    try {
      const got = await this.fetchLines(this.path, Math.max(1, line - 40), line + 40, this.encoding);
      if (this.destroyed || revision !== this.encodingRevision) return;
      for (const l of got) this.lines.set(l.no, l.text);
      this.cacheVersion++;
    } catch (err) {
      if (parseError(err).code === 'LINE_WINDOW_TOO_LARGE') await this.fetchLongLine(line, 0, revision);
      /* 索引中则忽略 */
    }
  }

  /** 加载超长单行的一个有界片段；行号仍保持真实行号，片段只改变行内横向内容。 */
  private async fetchLongLine(line: number, offset: number, revision = this.encodingRevision): Promise<LongLineState | null> {
    try {
      const got = await textLineSegment(this.path, line, offset, LONG_LINE_SEGMENT_BYTES, this.encoding);
      if (this.destroyed || revision !== this.encodingRevision) return null;
      const state: LongLineState = {
        offset: got.offset,
        nextOffset: got.nextOffset,
        totalBytes: got.totalBytes,
        text: got.text,
      };
      this.longLines.delete(line);
      this.longLines.set(line, state);
      // 保留少量最近片段，防止反复跳转时单独的长行缓存绕过总预算。
      while (this.longLines.size > 8) evictOldest(this.longLines);
      this.lines.set(line, state.text);
      if (this.lines.trimToBudget(this.currentLine())) this.cacheVersion++;
      this.longLineVersion++;
      this.cacheVersion++;
      this.render(true);
      return state;
    } catch {
      return null;
    }
  }

  /** 手动切换编码（覆盖自动结果，清缓存重取） */
  setEncoding(name: string): void {
    if (this.opts.language === 'Docx' || this.opts.language === 'Pdf' || this.opts.language === 'Pptx') return;
    const revision = ++this.encodingRevision;
    this.encoding = name;
    this.encodingSource = 'manual';
    this.lines.clear();
    this.mmSamples.invalidate(); // 编码代次：旧代次在途作废、摘要清空
    this.longLines.clear();
    this.longLineVersion++;
    this.cacheVersion++;
    this.hlCacheKey = '';
    this.indexing = true;
    this.foldReady = false;
    this.headings.clear();
    this.folded.clear();
    this.dispLines = null;
    void textOpen(this.path, name).then(info => {
      if (this.destroyed || revision !== this.encodingRevision) return;
      this.totalLines = info.totalLines;
      this.newline = info.newline;
      this.indexing = !info.indexReady;
      this.updateSizer();
      this.reportStatus();
      void this.fill();
    }).catch(error => {
      if (this.destroyed || revision !== this.encodingRevision) return;
      this.indexing = false;
      this.viewport.textContent = tf('err.readFail', errorText(error));
      this.reportStatus();
    });
    this.reportStatus();
  }

  // ---- 稀疏采样：有界稀疏队列 + 紧凑摘要缓存 ----
  // 原先按首末缺行合成区间预取：超过五十万行直接放弃，行缓存预算届满后永久短条。
  // 现在只按地图实际需要的行号去重后小批读取；原文进行缓存受预算淘汰，摘要另行保留，地图总能画满。
  private mmSamples = new SparseSampleBatch(SAMPLE_CACHE_MAX);
  private sampleTimer: ReturnType<typeof setTimeout> | null = null;
  private readsBusy = 0;

  /** 命中行缓存直接出摘要（不发请求） */
  private mmSampleFromCache(line: number): MinimapAbstractSample | undefined {
    const text = this.lines.get(line);
    return text === undefined ? undefined : this.mmSummarize(line, text);
  }

  /** 离散请求：命中行缓存的直接出摘要，其余去重入队；索引中或视口读取进行中只排队不派发。 */
  private mmRequestSamples(lines: readonly number[]): void {
    if (this.destroyed) return;
    if (this.mmSamples.enqueue(lines, n => this.mmSampleFromCache(n))) {
      this.mmSamples.version++;
      this.opts.onRailSync?.();
    }
    this.scheduleSampleFetch();
  }

  /** 调度一批派发；已有计时器或无待取行时不重复。返回是否排上了。 */
  private scheduleSampleFetch(delay = 0): boolean {
    if (this.destroyed || this.sampleTimer != null || this.mmSamples.pending.size === 0) return false;
    this.sampleTimer = setTimeout(() => {
      this.sampleTimer = null;
      void this.mmFetchTick();
    }, delay);
    return true;
  }

  /** 派发一批：≤24 个请求、只合并紧邻行；批完成递增摘要版本并通知宿主重绘，批间让出执行权。 */
  private async mmFetchTick(): Promise<void> {
    // 让出视口：索引未就绪或视口读取进行中都不派发，分别由索引事件与填充完成点重新调度
    if (this.destroyed || this.indexing || this.readsBusy > 0) return;
    const lease = this.mmSamples.lease;
    let delivered = this.mmSamples.absorb(n => this.mmSampleFromCache(n)); // 排队期间视口已读入的行
    const work = this.mmSamples.take(SAMPLE_BATCH_REQUESTS);
    let bytes = 0;
    while (work.length) {
      const span = work.shift();
      if (!span) break;
      const { from, to } = span;
      if (this.destroyed || lease !== this.mmSamples.lease) return; // 过期批：不再派发
      if (bytes >= SAMPLE_BATCH_BYTES) { // 本批字节预算用尽：余下区间退回待取，下一批续取
        this.mmSamples.requeue(lease, lineSpan(from, to));
        continue;
      }
      try {
        const got = await this.fetchLines(this.path, from, to, this.encoding);
        if (this.destroyed || lease !== this.mmSamples.lease) return; // 迟到结果：拒收
        const back = new Set(got.map(l => l.no));
        for (const l of got) this.lines.set(l.no, l.text);
        bytes += got.reduce((sum, l) => sum + l.text.length, 0);
        delivered += this.mmSamples.deliver(lease, got.map(l => this.mmSummarize(l.no, l.text)));
        this.mmSamples.fail(lease, lineSpan(from, to).filter(n => !back.has(n))); // 文件截断等：读不到的行保持缺行态
      } catch (err) {
        if (this.destroyed || lease !== this.mmSamples.lease) return;
        const code = parseError(err).code;
        if (code === 'INDEXING') { // 索引未就绪：不是失败，退回待取等索引事件
          this.mmSamples.requeue(lease, this.mmSamples.inFlight);
          return;
        }
        if (code === 'LINE_WINDOW_TOO_LARGE') {
          if (to > from) { // 合并区间超出后端行窗：对半拆开再试
            const mid = (from + to) >> 1;
            work.unshift({ from, to: mid }, { from: mid + 1, to });
            continue;
          }
          const sample = await this.mmSegmentSample(from, lease);
          if (sample) delivered += this.mmSamples.deliver(lease, [sample]);
          continue;
        }
        this.mmSamples.fail(lease, lineSpan(from, to)); // 可观测的读取失败：留缺行态，下一次有效请求重试
        console.warn('缩略图采样行读取失败', from, to, err);
      }
    }
    if (delivered) { // 批完成：静止时同样重绘
      this.mmSamples.version++;
      this.opts.onRailSync?.();
    }
    if (this.lines.trimToBudget(this.currentLine())) this.cacheVersion++;
    this.scheduleSampleFetch(SAMPLE_YIELD_MS);
  }

  /** 单行超出后端行窗：只读开头一段即可定缩进与列数；片段不进行缓存，不碰视口长行状态。 */
  private async mmSegmentSample(line: number, lease: number): Promise<MinimapAbstractSample | undefined> {
    try {
      const got = await textLineSegment(this.path, line, 0, SAMPLE_SEGMENT_BYTES, this.encoding);
      if (this.destroyed || lease !== this.mmSamples.lease) return undefined;
      return summarizeLine({ line, text: got.text, revision: this.mmSamples.revision });
    } catch (err) {
      if (this.destroyed || lease !== this.mmSamples.lease) return undefined;
      this.mmSamples.fail(lease, [line]);
      console.warn('缩略图采样行读取失败', line, line, err);
      return undefined;
    }
  }

  /** 行摘要（与组件同一口径）：开启语法高亮时附带语法段。须在原文进入行缓存之后调用。 */
  private mmSummarize(line: number, text: string): MinimapAbstractSample {
    return summarizeLine({ line, text, revision: this.mmSamples.revision, spans: this.hlLang ? this.mmLineSpans(line) : undefined });
  }

  /** 小地图采样行按需着色：屏外行无 hlSpanMap 数据——单行补算并 LRU 缓存;
   *  语言关闭时调用方短路;语言包已预热,单行解析成本可忽略。语言/开关切换由失效点清缓存。 */
  private mmSpanCache = new Map<number, { text: string; spans: Span[] }>();
  private mmLineSpans(n: number): Span[] | undefined {
    const hit = this.hlSpanMap?.get(n);
    if (hit) return hit;
    const text = this.lines.get(n);
    if (text == null) return undefined;
    const c = this.mmSpanCache.get(n);
    if (c && c.text === text) return c.spans;
    const spans = highlightLines([text], this.hlLang as string)[0] ?? [];
    this.mmSpanCache.set(n, { text, spans });
    if (this.mmSpanCache.size > 2048) evictOldest(this.mmSpanCache);
    return spans;
  }

  private render(force = false): void {
    // 每次渲染对齐 sizer 高度（与 totalLines/dispCount 恒同步，避免跳行/滚动被钳制）
    this.updateSizer();
    const { from, to } = visibleRange(
      this.scroller.scrollTop,
      this.scroller.clientHeight,
      Math.max(1, this.dispCount)
    );
    // cacheVersion 进键：滚动超过 overscan 后补取的行到达时键的其他部分不变，
    // 缺行时的空白占位行须随缓存到位重绘（行级签名 diff 使这次重画仍只重建变化行）
    const key = `${from}-${to}-${this.totalLines}-${this.encoding}-${this.fontSize}-${this.folded.size}-${this.longLineVersion}-${this.cacheVersion}`;
    if (!force && key === this.renderedKey) return;
    this.renderedKey = key;
    const realWindow: number[] = [];
    for (let d = from - 1; d <= to - 1; d++) {
      const real = this.realOfDisp(d);
      if (realWindow[realWindow.length - 1] !== real) realWindow.push(real);
    }
    this.updateHighlight(realWindow);
    this.opts.onRailSync?.();
    this.viewport.style.transform = `translateY(${(from - 1) * LINE_HEIGHT}px)`;
    // 行+签名复用：先算内容签名，仅对变化行重建，滚动/续写不再整视口重挂；
    // 折叠地图、长行缓存与 cacheVersion 失效语义不变（签名覆盖行 DOM 的全部输入）。
    const rows = Array.from(this.viewport.children) as HTMLElement[];
    let cursor = 0;
    for (const n of realWindow) {
      const long = this.longLines.get(n);
      const text = long?.text ?? this.lines.get(n) ?? '';
      const content = this.rowContent(n, text, long);
      const sig = lineSignature([String(n), content.rowClass, content.lnClass, content.lnText, content.lnTitle,
        String(this.showLn), content.txHtml, content.controlsTitle, String(content.longPrev), String(content.longNext)]);
      while (cursor < rows.length && Number(rows[cursor].dataset.line) < n) rows[cursor++].remove();
      const current = rows[cursor];
      if (current && Number(current.dataset.line) === n) {
        if (current.dataset.sig !== sig) {
          const fresh = this.buildRow(n, long, content, sig);
          current.replaceWith(fresh);
          rows[cursor] = fresh;
        }
        cursor++;
        continue;
      }
      const row = this.buildRow(n, long, content, sig);
      if (current) {
        current.before(row);
        rows.splice(cursor, 0, row);
      } else {
        this.viewport.append(row);
        rows.push(row);
      }
      cursor++;
    }
    while (cursor < rows.length) rows[cursor++].remove();
  }

  /** 行内容物（纯字符串，无 DOM）：内容签名的输入，也是行节点重建的原料。 */
  private rowContent(n: number, text: string, long: LongLineState | undefined): RowContent {
    const findRanges = this.findNeedle ? this.lineFindRanges(text) : undefined;
    const heading = this.headings.has(n);
    const rect = this.rectSel ? this.rectSpan() : null;
    return {
      heading,
      rowClass: 'tv-row' + (long ? ' tv-long' : '') + (findRanges && findRanges.length > 0 ? ' hit' : ''),
      lnClass: 'tv-ln' + (heading ? ' foldable' : ''),
      lnText: (heading ? (this.folded.has(n) ? '▸' : '▾') : '') + String(n),
      lnTitle: heading ? t('tv.foldToggle') : '',
      txHtml: renderLineHtml(
        text,
        this.hlLang ? this.hlSpanMap?.get(n) : undefined,
        findRanges,
        this.invisibleOn,
        rect ? this.lineRectRanges(n, text, rect) : undefined,
        this.findNeedle && this.findCurHit === n && this.findCurCol != null
          ? hitColToUtf16Offset(text, this.findCurCol)
          : undefined,
        rect ? this.lineVirtualCells(n, text, rect) : 0
      ),
      controlsTitle: long ? `${long.offset}-${Math.min(long.totalBytes, long.offset + text.length)} / ${long.totalBytes}` : '',
      longPrev: !!long && long.offset > 0,
      longNext: !!long && long.nextOffset !== null,
    };
  }

  /** 按内容物重建单行节点（仅签名不同或行缺失时到达）。 */
  private buildRow(n: number, long: LongLineState | undefined, content: RowContent, sig: string): HTMLElement {
    const row = document.createElement('div');
    row.className = content.rowClass;
    const ln = document.createElement('span');
    ln.className = content.lnClass;
    ln.textContent = content.lnText;
    ln.title = content.lnTitle;
    if (content.heading) ln.addEventListener('click', () => this.toggleFold(n));
    const tx = document.createElement('span');
    tx.className = 'tv-tx';
    tx.innerHTML = content.txHtml;
    // 行号可关——关时藏行号元素（CSS .tv-noln），文本占满行
    if (!this.showLn) ln.style.display = 'none';
    row.append(ln, tx);
    if (long) {
      const controls = document.createElement('span');
      controls.className = 'tv-long-controls';
      controls.title = content.controlsTitle;
      if (content.longPrev) {
        const prev = document.createElement('button');
        prev.type = 'button';
        prev.className = 'tv-long-btn';
        prev.textContent = '‹';
        prev.title = t('tv.longPrev');
        prev.setAttribute('aria-label', t('tv.longPrev'));
        prev.addEventListener('click', e => {
          e.stopPropagation();
          void this.fetchLongLine(n, Math.max(0, long.offset - LONG_LINE_SEGMENT_BYTES));
        });
        controls.appendChild(prev);
      }
      const nextOffset = long.nextOffset;
      if (content.longNext && nextOffset != null) {
        const next = document.createElement('button');
        next.type = 'button';
        next.className = 'tv-long-btn';
        next.textContent = '›';
        next.title = t('tv.longNext');
        next.setAttribute('aria-label', t('tv.longNext'));
        next.addEventListener('click', e => {
          e.stopPropagation();
          void this.fetchLongLine(n, nextOffset);
        });
        controls.appendChild(next);
      }
      row.appendChild(controls);
    }
    row.dataset.line = String(n);
    row.dataset.sig = sig;
    return row;
  }

  /** 窗口级高亮（降级路径：可视区接管，Lezer 解析窗口文本；按行映射支持折叠空洞） */
  private hlVer = 0;
  private updateHighlight(realWindow: number[]): void {
    if (!this.hlLang) {
      this.hlLoadSeq++;
      this.hlLoadLang = null;
      this.hlSpanMap = null;
      return;
    }
    const language = this.hlLang;
    const key = `${language}|${realWindow.join('-')}`;
    if (key === this.hlCacheKey) return;
    if (hasHighlightParser(language) && !getParser(language)) {
      this.hlSpanMap = null;
      this.hlCacheKey = key;
      if (this.hlLoadLang !== language) {
        const seq = ++this.hlLoadSeq;
        this.hlLoadLang = language;
        void loadHighlightParser(language).then(parser => {
          if (this.hlLoadSeq !== seq) return;
          this.hlLoadLang = null;
          if (!parser || this.destroyed || this.hlLang !== language) return;
          this.hlCacheKey = '';
          this.renderedKey = '';
          void this.fill();
        }).catch(err => {
          if (this.hlLoadSeq !== seq) return;
          this.hlLoadLang = null;
          this.hlCacheKey = '';
          this.renderedKey = '';
          console.warn('语法高亮语言加载失败', language, err);
        });
      }
      return;
    }
    this.hlLoadSeq++;
    this.hlLoadLang = null;
    const texts = realWindow.map(n => this.lines.get(n) ?? '');
    const spansArr = highlightLines(texts, language);
    this.hlSpanMap = new Map(realWindow.map((n, i) => [n, spansArr[i]]));
    this.hlCacheKey = key;
    this.hlVer++; // 缩略图分段重建信号
  }

  private reportStatus(): void {
    this.opts.onStatus({
      rect: this.rectSize,
      encoding: this.encoding,
      encodingSource: this.encodingSource,
      newline: this.newline,
      size: this.size,
      totalLines: this.totalLines,
      visibleLine: this.currentLine(),
      indexing: this.indexing,
      follow: this.follow,
      highlighted: !!this.hlLang,
      language: this.hlLang,
    });
  }

  /** 行缓存版本（缩略图增量刷新依据） */
  get linesVersion(): number {
    return this.cacheVersion;
  }
}
