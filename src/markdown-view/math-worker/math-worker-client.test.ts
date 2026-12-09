// @vitest-environment jsdom
// 公式线程客户端（009 B 阶段 T021；contracts/math-worker-protocol.md §3）：用假 Worker 钉住协议与回退行为——
// 请求按块发、逐条交付且经规范化与清洗、同键并发只发一次、线程报缺就补量再发、超时只影响这一块、线程崩了回落主线程。
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MathWorkerClient, type MathItem, type MathResult, type MathWorkerOptions } from './math-worker-client';
import { MeasurementTable, type MetricsSnapshot } from './measurements';
// 线程入口求值时就要有 importScripts 与 postMessage：全局在下方 vi.hoisted 里先备好，这里的静态导入只负责触发求值
import './math-worker';

type Reply = Record<string, unknown>;
class FakeWorker {
  static instances: FakeWorker[] = [];
  onmessage: ((event: { data: Reply }) => void) | null = null;
  onerror: ((event: { message: string }) => void) | null = null;
  onmessageerror: (() => void) | null = null;
  posted: Array<Record<string, unknown>> = [];
  terminated = false;
  constructor() { FakeWorker.instances.push(this); }
  postMessage(message: Record<string, unknown>): void { this.posted.push(message); }
  terminate(): void { this.terminated = true; }
  reply(message: Reply): void { this.onmessage?.({ data: message }); }
}

const item = (source: string, display = false): MathItem => ({ source, display });
const flush = async (): Promise<void> => { for (let i = 0; i < 10; i++) await Promise.resolve(); };
const baseSnapshot = (version = 1, texts: Record<string, number> = {}): MetricsSnapshot => ({
  version, inline: { em: 13, ex: 6.2, containerWidth: 1e6, scale: 1, family: '' }, display: { em: 13, ex: 6.2, containerWidth: 800, scale: 1, family: '' }, texts,
});

function setup(options: { snapshot?: MetricsSnapshot; texts?: Record<string, number>; sanitize?: (html: string) => string; timeoutMs?: number } = {}) {
  FakeWorker.instances = [];
  let version = 1;
  const texts: Record<string, number> = { ...(options.texts ?? {}) };
  const measurements = {
    snapshot: vi.fn(async () => options.snapshot ?? baseSnapshot(version, texts)),
    bump: () => { version++; },
    learn: vi.fn(async (requested: Array<{ text: string; variant: string }>) => { for (const { text, variant } of requested) texts[`${variant}\u0000${text}`] = 1.5; return baseSnapshot(++version, texts); }),
  } as unknown as MeasurementTable;
  const fallback = vi.fn(async (items: readonly MathItem[]): Promise<MathResult[]> => items.map(source => ({ html: `<main>${source.source}</main>` })));
  const client = new MathWorkerClient({
    measurements, fallback, sanitize: options.sanitize ?? (html => html.replace(/<script[\s\S]*?<\/script>/g, '')),
    createWorker: () => new FakeWorker() as unknown as Worker, ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
  } as MathWorkerOptions);
  return { client, measurements, fallback, worker: (): FakeWorker => FakeWorker.instances[0]! };
}

/** 线程入口用的假 MathJax：\st 宏展开出未知文字（走线程的量宽钩子），\label 登记进文档状态，未 reset 就重复登记时产出 merror。 */
const { fake, posted, bridgeWorker } = vi.hoisted(() => {
  type Listener = ((event: { data: unknown }) => void) | null;
  const state = { labels: new Set<string>(), resets: 0 };
  const adaptor = {
    kind: (node: { kind: string }) => node.kind,
    getAttribute: (node: { attrs?: Record<string, string> }, name: string) => node.attrs?.[name],
    childNodes: (node: { children?: unknown[] }) => node.children ?? [],
    outerHTML: () => '<svg><g data-mml-node="math"></g></svg>',
    textContent: (node: { text?: string }) => node.text ?? '',
  };
  const outputJax: { measureText: ((text: string, variant: string) => { w: number; h: number; d: number }) | null } = { measureText: null };
  const fake = {
    api: {
      startup: { promise: Promise.resolve(), adaptor, document: { outputJax } },
      texReset() { state.labels.clear(); state.resets++; },
      async tex2svgPromise(source: string) {
        if (source.includes('\\st')) outputJax.measureText?.('站点', 'normal');
        const label = /\\label\{([^}]+)\}/.exec(source)?.[1];
        if (label && state.labels.has(label)) return { kind: '#document', children: [{ kind: 'merror', attrs: { 'data-mml-node': 'merror', 'data-mjx-error': `Label '${label}' multiply defined` }, text: `Label '${label}' multiply defined` }] };
        if (label) state.labels.add(label);
        return { kind: '#document', children: [{ kind: 'svg', children: [] }] };
      },
    },
    state,
  };
  const posted: Array<Record<string, unknown>> = [];
  const bridgeWorker: { onmessage: Listener; postMessage(message: Record<string, unknown>): void; terminate(): void } = {
    onmessage: null,
    postMessage(message) { posted.push(message); (globalThis.onmessage as unknown as Listener)?.({ data: message }); },
    terminate() {},
  };
  vi.stubGlobal('importScripts', () => { vi.stubGlobal('MathJax', fake.api); });
  vi.stubGlobal('postMessage', (message: unknown) => { bridgeWorker.onmessage?.({ data: message }); });
  return { fake, posted, bridgeWorker };
});

afterEach(() => { vi.useRealTimers(); });

describe('公式线程客户端', () => {
  it('把一批公式发给线程（带度量与 reset），逐条按顺序交付，产物经规范化与清洗后返回', async () => {
    const { client, worker } = setup();
    const delivered: number[] = [];
    const task = client.render([item('a+b'), item('\\int_0^1 x', true)], index => delivered.push(index));
    await flush();
    expect(worker().posted).toHaveLength(1);
    const request = worker().posted[0]!;
    expect(request.reset).toBe(true);
    expect(request.items).toEqual([item('a+b'), item('\\int_0^1 x', true)]);
    expect((request.metrics as MetricsSnapshot).version).toBe(1);
    expect((request.metrics as MetricsSnapshot).display.containerWidth).toBe(800);
    worker().reply({ id: 0, status: 'ready', initMs: 7 });
    // 线程回的写法：自闭合、属性顺序与页面不同，清洗前还有一段脚本
    worker().reply({ id: request.id, status: 'item', index: 1, svg: '<mjx-container jax="SVG" display="true"><svg xmlns="http://www.w3.org/2000/svg"><path d="M0 0"/></svg><script>x()</script></mjx-container>', ms: 3 });
    worker().reply({ id: request.id, status: 'item', index: 0, svg: '<mjx-container class="MathJax"><svg><g data-mml-node="math"><path d=""/></g></svg></mjx-container>', ms: 2 });
    worker().reply({ id: request.id, status: 'done' });
    const results = await task;
    // 逐条到达即交付：先到的先交付（线程按排完的顺序回）
    expect(delivered).toEqual([1, 0]);
    expect(results[0]!.html).toBe('<mjx-container class="MathJax"><svg><g data-mml-node="math"><path d=""></path></g></svg></mjx-container>');
    expect(results[1]!.html).toBe('<mjx-container display="true" jax="SVG"><svg xmlns="http://www.w3.org/2000/svg"><path d="M0 0"></path></svg></mjx-container>');
    expect(client.statistics()).toMatchObject({ initMs: 7, requests: 1, items: 2, needsMeasure: 0, fallbacks: 0, busyMs: 5, maxMs: 3 });
  });

  it('同键并发只发一次消息；同一度量版本下同一公式再要直接命中缓存，版本变了才再发', async () => {
    const { client, worker, measurements } = setup();
    const first = client.render([item('x^2')]);
    const second = client.render([item('x^2')]);
    await flush();
    expect(FakeWorker.instances).toHaveLength(1);
    expect(worker().posted).toHaveLength(1);
    const id = worker().posted[0]!.id;
    worker().reply({ id, status: 'item', index: 0, svg: '<mjx-container><svg/></mjx-container>' });
    worker().reply({ id, status: 'done' });
    const [a, b] = await Promise.all([first, second]);
    expect(a[0]).toEqual(b[0]);
    expect(worker().posted).toHaveLength(1);
    // 同版本：命中缓存，不发消息
    const again = await client.render([item('x^2')]);
    expect(again[0]).toEqual(a[0]);
    expect(worker().posted).toHaveLength(1);
    // 度量版本变了：缓存键不同，再发一次（不带 reset 的续排请求不在这里出现——单条请求一律 reset）
    (measurements as unknown as { bump(): void }).bump();
    const changed = client.render([item('x^2')]);
    await flush();
    expect(worker().posted).toHaveLength(2);
    expect(worker().posted[1]!.metrics).toMatchObject({ version: 2 });
    worker().reply({ id: worker().posted[1]!.id, status: 'item', index: 0, svg: '<mjx-container><svg/></mjx-container>' });
    worker().reply({ id: worker().posted[1]!.id, status: 'done' });
    await changed;
  });

  it('线程报缺文字：页面补量后从整批开头重放（带 reset、条目完整），已交付的经 skip 只重排不重发，统计记一次补量', async () => {
    const { client, worker, measurements } = setup();
    const delivered: number[] = [];
    const task = client.render([item('a'), item('\\text{速度}'), item('b')], index => delivered.push(index));
    await flush();
    const first = worker().posted[0]!;
    expect(first.skip).toBe(0);
    worker().reply({ id: first.id, status: 'item', index: 0, svg: '<mjx-container><svg/></mjx-container>' });
    worker().reply({ id: first.id, status: 'needs-measure', index: 1, texts: [{ text: '速度', variant: 'normal' }] });
    await flush(); await flush();
    expect(measurements.learn).toHaveBeenCalledWith([{ text: '速度', variant: 'normal' }]);
    expect(worker().posted).toHaveLength(2);
    const second = worker().posted[1]!;
    // 缺文字的那一条已被线程排过一遍：文档状态要从头重建，不能原地续排
    expect(second.reset).toBe(true);
    expect(second.skip).toBe(1);
    expect(second.items).toEqual([item('a'), item('\\text{速度}'), item('b')]);
    expect((second.metrics as MetricsSnapshot).texts).toEqual({ 'normal\u0000速度': 1.5 });
    expect((second.metrics as MetricsSnapshot).version).toBe(2);
    // 重放的前文不回送：序号仍是整批里的下标，从 skip 起才有应答
    worker().reply({ id: second.id, status: 'item', index: 1, svg: '<mjx-container><svg><text>速度</text></svg></mjx-container>' });
    worker().reply({ id: second.id, status: 'item', index: 2, svg: '<mjx-container><svg/></mjx-container>' });
    worker().reply({ id: second.id, status: 'done' });
    const results = await task;
    expect(delivered).toEqual([0, 1, 2]);
    expect(results.every(result => result.html?.startsWith('<mjx-container'))).toBe(true);
    expect(client.statistics().needsMeasure).toBe(1);
  });

  it('后续块报缺文字：重放请求带上前面各块与本块已交付的条目（reset、skip 指到最早没交付的那一条）', async () => {
    const { client, worker } = setup();
    const items = Array.from({ length: 10 }, (_, index) => item(`f${index}`));
    const task = client.render(items);
    await flush();
    expect(worker().posted).toHaveLength(1);
    const first = worker().posted[0]!;
    for (let index = 0; index < 8; index++) worker().reply({ id: first.id, status: 'item', index, svg: '<mjx-container><svg/></mjx-container>' });
    worker().reply({ id: first.id, status: 'done' });
    await flush();
    const second = worker().posted[1]!;
    expect(second.reset).toBe(false);
    expect(second.skip).toBe(0);
    expect((second.items as MathItem[]).map(item => item.source)).toEqual(['f8', 'f9']);
    worker().reply({ id: second.id, status: 'item', index: 0, svg: '<mjx-container><svg/></mjx-container>' });
    worker().reply({ id: second.id, status: 'needs-measure', index: 1, texts: [{ text: '末', variant: 'normal' }] });
    await flush(); await flush();
    const replay = worker().posted[2]!;
    expect(replay.reset).toBe(true);
    expect(replay.skip).toBe(9);
    expect((replay.items as MathItem[]).map(item => item.source)).toEqual(items.map(item => item.source));
    worker().reply({ id: replay.id, status: 'item', index: 9, svg: '<mjx-container><svg/></mjx-container>' });
    worker().reply({ id: replay.id, status: 'done' });
    const results = await task;
    expect(results.every(result => result.html?.startsWith('<mjx-container'))).toBe(true);
    expect(client.statistics()).toMatchObject({ requests: 3, needsMeasure: 1, fallbacks: 0 });
  });

  it('带 \\label 的公式自己就缺文字：补量后的重放不得报「标签重复定义」（客户端与线程入口联调，假 MathJax 记录标签登记）', async () => {
    posted.length = 0;
    const withWorker = new MathWorkerClient({
      measurements: { snapshot: async () => baseSnapshot(1), learn: async () => baseSnapshot(2, { 'normal\u0000站点': 1.5 }) } as unknown as MeasurementTable,
      fallback: async items => items.map(() => ({ error: 'FALLBACK' })), sanitize: (html: string) => html,
      createWorker: () => bridgeWorker as unknown as Worker,
    });
    const results = await withWorker.render([item('a', true), item('\\st \\label{eq:a}', true), item('b', true)]);
    // 首发在第二条报缺；重放从整批开头带 reset，已交付的第一条只重排不交付
    expect(posted).toHaveLength(2);
    expect(posted[0]).toMatchObject({ reset: true, skip: 0 });
    expect(posted[1]).toMatchObject({ reset: true, skip: 1 });
    expect((posted[1]!.items as MathItem[]).map(item => item.source)).toEqual(['a', '\\st \\label{eq:a}', 'b']);
    expect(fake.state.resets).toBe(2);
    expect(results.map(result => result.error ?? 'ok')).toEqual(['ok', 'ok', 'ok']);
  });

  it('报过 ready 的线程超时：只让这一块回落主线程、不终止线程；迟到的应答被忽略', async () => {
    vi.useFakeTimers();
    const { client, worker, fallback } = setup({ timeoutMs: 100 });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const task = client.render([item('slow')]);
    await flush();
    const id = worker().posted[0]!.id;
    worker().reply({ id: 0, status: 'ready', initMs: 7 }); // 线程是活的，只是这一批慢
    await vi.advanceTimersByTimeAsync(2_200);
    const results = await task;
    expect(results[0]!.html).toBe('<main>slow</main>');
    expect(fallback).toHaveBeenCalledTimes(1);
    expect(worker().terminated).toBe(false);
    expect(client.available).toBe(true);
    // 迟到的应答：等待项已清掉，直接忽略，不抛错
    worker().reply({ id, status: 'item', index: 0, svg: '<mjx-container><svg/></mjx-container>' });
    // 统计里的 lastError 是稳定错误码（展示时经 renderErrorText 映射成人话）
    expect(client.statistics()).toMatchObject({ fallbacks: 1, fallbackItems: 1, lastError: 'MATH_WORKER_TIMEOUT: 1' });
    warn.mockRestore();
  });

  it('线程从没报过 ready 就超时：判线程不可用并终止——之后的请求立即回落主线程，不再各等满一个超时', async () => {
    vi.useFakeTimers();
    const { client, worker, fallback } = setup({ timeoutMs: 100 });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const first = client.render([item('dead')]);
    await flush();
    await vi.advanceTimersByTimeAsync(2_200);
    expect((await first)[0]!.html).toBe('<main>dead</main>');
    expect(client.available).toBe(false);
    expect(worker().terminated).toBe(true);
    expect(client.statistics()).toMatchObject({ initMs: null, fallbacks: 1, fallbackItems: 1, lastError: 'MATH_WORKER_NOT_READY' });
    // 修前：线程既不 ready 也不 fatal，之后每个请求都要再等满一个超时才回落
    const later = client.render([item('later')]);
    await flush();
    expect((await later)[0]!.html).toBe('<main>later</main>');
    expect(FakeWorker.instances).toHaveLength(1);
    expect(fallback).toHaveBeenCalledTimes(2);
    warn.mockRestore();
  });

  it('线程崩了（致命错误）：这一批回落主线程，此后不再起线程，公式一律走主线程', async () => {
    const { client, worker, fallback } = setup();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const task = client.render([item('x')]);
    await flush();
    // 线程自己起不来：以 id 0 报致命错误，等待中的请求一并回落
    worker().reply({ id: 0, status: 'fatal', error: 'MathJax 起不来' });
    expect((await task)[0]!.html).toBe('<main>x</main>');
    expect(client.available).toBe(false);
    expect(worker().terminated).toBe(true);
    expect(client.statistics().lastError).toBe('MathJax 起不来');
    const later = await client.render([item('y')]);
    expect(later[0]!.html).toBe('<main>y</main>');
    expect(FakeWorker.instances).toHaveLength(1);
    expect(fallback).toHaveBeenCalledTimes(2);
    warn.mockRestore();
  });

  it('加载失败（onerror）同样回落；reset() 之后可以重新起线程', async () => {
    const { client, worker } = setup();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const task = client.render([item('x')]);
    await flush();
    worker().onerror?.({ message: 'Failed to load' });
    await task;
    expect(client.available).toBe(false);
    client.reset();
    expect(client.available).toBe(true);
    const again = client.render([item('x')]);
    await flush();
    expect(FakeWorker.instances).toHaveLength(2);
    worker().reply({ id: FakeWorker.instances[1]!.posted[0]!.id, status: 'item', index: 0, svg: '<mjx-container><svg/></mjx-container>' });
    worker().reply({ id: FakeWorker.instances[1]!.posted[0]!.id, status: 'done' });
    await again;
    warn.mockRestore();
  });

  it('超过 8 条按块发：第一块带 reset，后续块续排', async () => {
    const { client, worker } = setup();
    const items = Array.from({ length: 11 }, (_, index) => item(`f_{${index}}`));
    const task = client.render(items);
    await flush();
    expect(worker().posted[0]!.items).toHaveLength(8);
    expect(worker().posted[0]!.reset).toBe(true);
    for (let index = 0; index < 8; index++) worker().reply({ id: worker().posted[0]!.id, status: 'item', index, svg: '<mjx-container><svg/></mjx-container>' });
    worker().reply({ id: worker().posted[0]!.id, status: 'done' });
    await flush();
    expect(worker().posted).toHaveLength(2);
    expect(worker().posted[1]!.items).toHaveLength(3);
    expect(worker().posted[1]!.reset).toBe(false);
    for (let index = 0; index < 3; index++) worker().reply({ id: worker().posted[1]!.id, status: 'item', index, svg: '<mjx-container><svg/></mjx-container>' });
    worker().reply({ id: worker().posted[1]!.id, status: 'done' });
    // 逐项断言第二块的三条结果都送达：稀疏数组上的 every() 会跳过空洞，漏送也判真
    expect((await task).map(result => result?.html !== undefined)).toEqual(Array(11).fill(true));
  });

  it('多块批次里一部分命中缓存：整批交给线程（带 reset、条目完整、每条恰交付一次），不把没命中的子集当成整批的开头', async () => {
    const { client, worker, fallback } = setup();
    const answer = (request: Record<string, unknown>, tag: string): void => {
      for (const index of [0, 1, 2]) worker().reply({ id: request.id, status: 'item', index, svg: `<mjx-container data-tag="${tag}"><svg/></mjx-container>` });
      worker().reply({ id: request.id, status: 'done' });
    };
    const first = client.render([item('a'), item('b'), item('c')]);
    await flush();
    answer(worker().posted[0]!, 'first');
    await first;
    // 再排 [a, b2, c]：a、c 命中、b2 没有。修前只把 [b2] 带着 reset 发出去——编号 / 引用 / 宏从这一条从头算，
    // 与整批语义不符；错误结果还会同时进客户端键与批次键
    const delivered: number[] = [];
    const second = client.render([item('a'), item('b2'), item('c')], index => delivered.push(index));
    await flush();
    expect(worker().posted).toHaveLength(2);
    const request = worker().posted[1]!;
    expect(request.reset).toBe(true);
    expect(request.items).toEqual([item('a'), item('b2'), item('c')]);
    expect(delivered).toEqual([]); // 不先从缓存交付 a、c
    answer(request, 'second');
    const results = await second;
    expect(delivered).toEqual([0, 1, 2]);
    expect(results.every(result => result.html?.includes('data-tag="second"'))).toBe(true);
    expect(fallback).not.toHaveBeenCalled();
    // 整批全部命中：直接给缓存，不发消息
    const third = await client.render([item('a'), item('b2'), item('c')]);
    expect(third.every(result => result.html?.includes('data-tag="second"'))).toBe(true);
    expect(worker().posted).toHaveLength(2);
  });
});
