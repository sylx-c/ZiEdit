// markdown-view/math-worker/math-worker-client —— 公式线程的页面一侧客户端。
//
// 职责：起线程（同源 classic Worker，入口 math-worker.ts）；把一批公式按块发给线程并逐条交付；线程报缺文字时补量后从整批开头重放；
// 线程起不来 / 崩了 / 超时 / 请求不合法时回落主线程并计数。主线程路径（render-service 的 renderMathOnMainThread）
// 是唯一的回落实现，线程只是快路径——任何情况下公式都能出来。
// 安全：线程回的 SVG 先规范化、再与主线程直出走同一条清洗（cleanRenderHtml）才进 DOM；线程只加载随包资源（入口里写死）。
import { type MeasurementTable, type MetricsSnapshot } from './measurements';
import { normalizeMathSvg } from './normalize';
import { definesState } from './priming';

export type MathResult = { html: string; error?: undefined } | { html?: undefined; error: string };
export interface MathItem { source: string; display: boolean }
export interface MathWorkerStats {
  /** 线程初始化耗时（ms，线程自己报的）；没起来为 null。 */
  initMs: number | null;
  /** 发给线程的请求数与公式条数。 */
  requests: number; items: number;
  /** 线程报缺、页面补量的次数。 */
  needsMeasure: number;
  /** 回落主线程的次数与条数（线程不可用 / 超时 / 致命错误）。 */
  fallbacks: number; fallbackItems: number;
  /** 线程排版的累计与单条最大耗时（ms，线程报的）。 */
  busyMs: number; maxMs: number;
  lastError: string | null;
}
type Reply =
  | { id: number; status: 'ready'; initMs: number }
  | { id: number; status: 'item'; index: number; svg?: string; error?: string; ms?: number }
  | { id: number; status: 'done' }
  | { id: number; status: 'needs-measure'; index: number; texts: { text: string; variant: string }[] }
  | { id: number; status: 'fatal'; error: string };
interface Job { timer: ReturnType<typeof setTimeout>; onItem: (offset: number, result: MathResult) => void; settle(outcome: Outcome): void }
type Outcome =
  | { kind: 'done' }
  | { kind: 'measured'; from: number; snapshot: Promise<MetricsSnapshot> }
  | { kind: 'fallback' };
type Deliver = (index: number, result: MathResult) => void;

/** 每个请求的公式条数：编号 / 引用 / 宏要整批续排，按块发只是为了让超时只影响一块。 */
const CHUNK = 8;
/** 单个请求等待上限：起步 10 秒（含线程冷启动），之后每条 2 秒。到期只让这一块回落，不终止线程——
 *  除非线程从没报过 ready（见 request 的超时回调）：那样的线程判不可用，之后的请求立即回落。 */
const TIMEOUT_BASE_MS = 10_000, TIMEOUT_PER_ITEM_MS = 2_000;
/** 结果缓存上限（按字符数估）：键 + 产物。 */
const CACHE_CHARS = 8 * 1024 * 1024;
const CACHE_ENTRIES = 256;
/** 协议事件环（排障用）：最近的请求 / 应答摘要。 */
const TRACE_EVENTS = 60;

export interface MathWorkerOptions {
  measurements: MeasurementTable;
  /** 回落：主线程排版同一批公式（从整批的开头排，编号才对得上）。 */
  fallback: (items: readonly MathItem[]) => Promise<MathResult[]>;
  /** 产物进 DOM 前的清洗（与主线程直出同一个函数）。 */
  sanitize: (html: string) => string;
  /** 创建线程（测试可替换；返回 null 表示这个环境没有 Worker）。 */
  createWorker?: () => Worker | null;
  timeoutMs?: number;
}

export class MathWorkerClient {
  private worker: Worker | null = null;
  private failed = false;
  private sequence = 0;
  /** 在途请求：每个请求各自记着逐条交付给谁（应答按 id 找到对应的请求，不靠「当前请求」这种单槽）。 */
  private readonly jobs = new Map<number, Job>();
  private readonly stats: MathWorkerStats = { initMs: null, requests: 0, items: 0, needsMeasure: 0, fallbacks: 0, fallbackItems: 0, busyMs: 0, maxMs: 0, lastError: null };
  private readonly cache = new Map<string, MathResult>();
  private cacheChars = 0;
  /** 在途的批次（同键并发合并，见 render）。 */
  private readonly inflight = new Map<string, Promise<MathResult[]>>();
  private readonly trace: string[] = [];

  constructor(private readonly options: MathWorkerOptions) {}

  statistics(): MathWorkerStats { return { ...this.stats }; }
  /** 最近的协议事件（排障）：「→ 请求」「← 应答」摘要，最多 60 条。 */
  debugTrace(): string[] { return [...this.trace]; }
  private note(event: string): void { this.trace.push(`${Math.round(performance.now())} ${event}`); if (this.trace.length > TRACE_EVENTS) this.trace.shift(); }

  /** 线程还能用吗（环境里有 Worker、且没有不可恢复的失败）。 */
  get available(): boolean { return !this.failed && (this.options.createWorker ? true : typeof Worker !== 'undefined'); }

  /** 丢掉线程与等待项（开关关闭、测试钩子）。之后再用会重新起线程。 */
  reset(): void {
    for (const job of this.jobs.values()) { clearTimeout(job.timer); job.settle({ kind: 'fallback' }); }
    this.jobs.clear(); this.inflight.clear();
    this.worker?.terminate(); this.worker = null; this.failed = false;
  }

  /**
   * 排一批公式：逐条交付（deliver 的序号是这批里的下标），返回全部结果。
   * 第一块带 reset（整批语义：编号 / 引用 / 宏从这一批开头算），后续块续排。
   * 线程报缺文字：补量后从整批开头重放（带 reset 重建线程里的文档状态），已交付的条目只重排不重发，从最早没交付的那一条起恢复交付。
   * 线程不可用 / 超时 / 致命错误：整批回落主线程（主线程从这一批开头排，编号才对得上），已交付的保留。
   */
  async render(items: readonly MathItem[], deliver?: Deliver, reset = true): Promise<MathResult[]> {
    const results: MathResult[] = new Array(items.length);
    if (!items.length) return results;
    let snapshot = await this.options.measurements.snapshot();
    const hits: Array<{ index: number; key: string; result: MathResult }> = [], misses: number[] = [];
    for (const [index, item] of items.entries()) {
      const key = cacheKey(item, snapshot.version);
      const hit = this.cache.get(key);
      if (hit) hits.push({ index, key, result: hit }); else misses.push(index);
    }
    const deliverHits = (): void => {
      for (const { index, key, result } of hits) { this.cache.delete(key); this.cache.set(key, result); results[index] = result; deliver?.(index, result); }
    };
    if (!misses.length) { deliverHits(); return results; }
    // 按条缓存只对单条请求成立（页面侧每次只排一条）。一批里一部分命中、一部分没命中时，不能只把没命中的子集带着整批的
    // reset 发给线程：编号 / 引用 / 宏要从这一批的开头算，子集会从头编起、\ref 成 ??、前文的 \newcommand 未定义，
    // 而且错误结果同时进客户端键与批次键长期留存。多块批次要么整体命中，要么整体交给线程（线程侧按条缓存）。
    const whole = hits.length > 0;
    if (!whole) deliverHits();
    const todo = whole ? items.map((_, index) => index) : misses;
    // 同键在途合并：同一批（或同一条）公式并发请求只发一次消息——交付只给发起方，跟随方等它结束后从缓存取
    const jobKey = `${snapshot.version}|${reset ? 1 : 0}|${JSON.stringify(todo.map(index => items[index]))}`;
    const running = this.inflight.get(jobKey);
    if (running) { await running.catch(() => {}); return this.render(items, deliver, false); }
    // 前向引用要先有完整标签表：整批里定义文档状态的条目随 reset 请求一并送去，线程先预排它们（见 priming.ts）
    const task = this.run(items, results, todo, snapshot, reset, items.filter(item => definesState(item.source)), deliver);
    this.inflight.set(jobKey, task);
    try { return await task; } finally { this.inflight.delete(jobKey); }
  }

  private async run(items: readonly MathItem[], results: MathResult[], todo: number[], snapshot: MetricsSnapshot, reset: boolean, seeds: MathItem[], deliver: Deliver | undefined): Promise<MathResult[]> {
    let replay = false; // 线程报缺之后：请求从整批开头重放
    for (let base = 0, attempt = 0; base < todo.length; base += CHUNK) {
      const chunk = todo.slice(base, base + CHUNK);
      let from = 0; // 本块里从这条起交付（块内下标）
      for (attempt = 0; from < chunk.length;) {
        if (++attempt > 32) throw new Error('MATH_WIDTH_RETRY');
        // 平时只发本块；重放时连同本块之前的前文一起发：线程里补量前的文档状态已被缺文字的那一条污染（\label、\def 已登记），
        // 必须 reset 后从头排，前文与本块里已交付的条目经 skip 只重排、不交付
        const lead = replay ? todo.slice(0, base) : [];
        const order = [...lead, ...chunk];
        const skip = lead.length + from;
        const outcome = await this.request(order.map(index => items[index]!), snapshot, replay || (reset && base === 0), skip, seeds, (at, result) => {
          const index = order[at];
          if (index === undefined) return; // 应答里的序号越界：当它没到
          results[index] = result;
          this.remember(cacheKey(items[index]!, snapshot.version), result);
          deliver?.(index, result);
        });
        if (outcome.kind === 'fallback') {
          // 整批回落主线程：只补还没交付的（两边都从这一批开头排，编号一致）。回落把整批都补齐了——
          // 不在这里结束的话，后面每一块都会再等一个超时、再整批重排一次
          await this.fallback(items, results, deliver);
          return results;
        }
        if (outcome.kind === 'measured') {
          this.stats.needsMeasure++;
          snapshot = await outcome.snapshot;
          // 从最早没交付的那一条起恢复交付（线程报的缺文字位置之前若还有没到的，也从最早没到的那条起）
          const undelivered = chunk.findIndex(index => !results[index]);
          from = undelivered < 0 ? chunk.length : Math.min(undelivered, Math.max(0, outcome.from - lead.length));
          replay = true;
          continue;
        }
        from = chunk.length;
      }
      replay = false;
    }
    return results;
  }

  private async fallback(items: readonly MathItem[], results: MathResult[], deliver: Deliver | undefined): Promise<void> {
    this.stats.fallbacks++; this.stats.fallbackItems += items.filter((_, index) => !results[index]).length;
    const whole = await this.options.fallback(items);
    for (const [index, result] of whole.entries()) if (!results[index] && result) { results[index] = result; deliver?.(index, result); }
  }

  /** 发一个请求，逐条交付（onItem 的序号是本次请求条目的下标），等到 done / needs-measure / 超时 / 致命错误。超时与致命错误按回落处理（不抛）。 */
  private request(items: readonly MathItem[], snapshot: MetricsSnapshot, reset: boolean, skip: number, seeds: readonly MathItem[], onItem: (at: number, result: MathResult) => void): Promise<Outcome> {
    if (!this.available) return Promise.resolve({ kind: 'fallback' });
    const worker = this.spawn();
    if (!worker) return Promise.resolve({ kind: 'fallback' });
    this.stats.requests++; this.stats.items += items.length;
    return new Promise<Outcome>(resolve => {
      const id = ++this.sequence;
      const settle = (outcome: Outcome): void => { this.jobs.delete(id); clearTimeout(timer); resolve(outcome); };
      const timer = setTimeout(() => {
        this.stats.lastError = `MATH_WORKER_TIMEOUT: ${items.length}`;
        this.note(`#${id} timeout → fallback`);
        settle({ kind: 'fallback' });
        // 线程从没报过 ready 就超时：它多半根本没起来（被挂起、加载卡住）。只让这一块回落的话，之后每个请求都要再等满
        // 一个超时才回落——这种情况判线程不可用并终止；报过 ready 的线程超时仍只影响这一块、不终止（见上方常量的口径）。
        if (this.stats.initMs === null) this.fail('MATH_WORKER_NOT_READY');
      }, (this.options.timeoutMs ?? TIMEOUT_BASE_MS) + TIMEOUT_PER_ITEM_MS * (items.length + (reset ? seeds.length : 0)));
      this.jobs.set(id, { timer, onItem, settle });
      this.note(`→ #${id} ${items.length - skip} item${reset ? ' reset' : ''}${reset && seeds.length ? ` seeds ${seeds.length}` : ''}${skip ? ` skip ${skip}` : ''}: ${items[skip]!.source.slice(0, 40)}`);
      try { worker.postMessage({ id, items, metrics: snapshot, reset, skip, ...(reset && seeds.length ? { seeds } : {}) }); }
      catch (error) { this.fail(error instanceof Error ? error.message : String(error)); settle({ kind: 'fallback' }); }
    });
  }

  private receive(reply: Reply): void {
    // 线程是随包的同源代码，但应答结构不设防：坏消息抛在 onmessage 里没人接，请求只能等到超时
    if (!reply || typeof reply !== 'object') return;
    if (reply.id === 0) { if (reply.status === 'ready') { this.stats.initMs = reply.initMs; this.note(`← ready ${reply.initMs}ms`); } else if (reply.status === 'fatal') this.fail(reply.error); return; }
    const job = this.jobs.get(reply.id);
    // 等待项已因超时清掉：迟到的应答直接忽略（那一线程请求作废，结果已由主线程补上）
    if (!job) { this.note(`← #${reply.id} ${reply.status} (stale, ignored)`); return; }
    if (reply.status === 'fatal') { this.stats.lastError = reply.error; this.note(`← #${reply.id} fatal ${reply.error.slice(0, 60)}`); job.settle({ kind: 'fallback' }); return; }
    if (reply.status === 'item') {
      if (!Number.isInteger(reply.index) || reply.index < 0) return;
      if (reply.ms !== undefined) { this.stats.busyMs += reply.ms; this.stats.maxMs = Math.max(this.stats.maxMs, reply.ms); }
      this.note(`← #${reply.id} item ${reply.index}${reply.error !== undefined ? ' error' : ''}`);
      job.onItem(reply.index, reply.error !== undefined ? { error: reply.error } : { html: this.options.sanitize(normalizeMathSvg(reply.svg ?? '')) });
      return;
    }
    if (reply.status === 'done') { this.note(`← #${reply.id} done`); job.settle({ kind: 'done' }); return; }
    if (reply.status !== 'needs-measure') return;
    // 缺文字宽度：页面补量；补完由发请求的一方从整批开头重放（见 run）
    const texts = Array.isArray(reply.texts) ? reply.texts : [];
    this.note(`← #${reply.id} needs-measure @${reply.index} ${texts.map(text => text.text).join(',').slice(0, 40)}`);
    job.settle({ kind: 'measured', from: reply.index, snapshot: this.options.measurements.learn(texts) });
  }

  private spawn(): Worker | null {
    if (this.worker) return this.worker;
    try {
      const created = this.options.createWorker ? this.options.createWorker() : new Worker(new URL('./math-worker.ts', import.meta.url));
      if (!created) { this.fail('MATH_NO_WORKER'); return null; }
      created.onmessage = event => this.receive(event.data as Reply);
      created.onerror = event => this.fail(event.message ? `MATH_WORKER_LOAD_FAILED: ${event.message}` : 'MATH_WORKER_LOAD_FAILED');
      created.onmessageerror = () => this.fail('MATH_WORKER_MESSAGE');
      this.worker = created;
      this.note('worker spawned');
      return created;
    } catch (error) {
      this.fail(error instanceof Error ? error.message : String(error));
      return null;
    }
  }

  private fail(reason: string): void {
    if (this.failed) return;
    this.failed = true;
    this.stats.lastError = reason.slice(0, 500);
    this.note(`fail: ${reason.slice(0, 80)}`);
    for (const job of this.jobs.values()) { clearTimeout(job.timer); job.settle({ kind: 'fallback' }); }
    this.jobs.clear(); this.inflight.clear();
    this.worker?.terminate(); this.worker = null;
    console.warn('Markdown math worker unavailable:', reason);
  }

  private remember(key: string, result: MathResult): void {
    const size = key.length + (result.html?.length ?? result.error?.length ?? 0);
    if (size > CACHE_CHARS) return;
    // 同一键再写入：先把旧条目占的字数扣掉，否则计数单向漂移、越涨越快地触发淘汰
    const previous = this.cache.get(key);
    if (previous) this.cacheChars -= key.length + (previous.html?.length ?? previous.error?.length ?? 0);
    this.cache.set(key, result); this.cacheChars += size;
    while (this.cache.size > CACHE_ENTRIES || this.cacheChars > CACHE_CHARS) {
      const oldest = this.cache.keys().next().value;
      if (oldest === undefined) break;
      const hit = this.cache.get(oldest); this.cacheChars -= oldest.length + (hit?.html?.length ?? hit?.error?.length ?? 0); this.cache.delete(oldest);
      if (this.cache.size === 0) { this.cacheChars = 0; break; }
    }
    if (this.cacheChars < 0) this.cacheChars = 0;
  }
}

/** 缓存键：度量版本（字号 / 栏宽 / 宽度表）+ 行间行内 + 源码。 */
function cacheKey(item: MathItem, version: number): string { return `${version}|${item.display ? 1 : 0}|${item.source}`; }
