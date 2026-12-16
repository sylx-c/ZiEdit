// @vitest-environment jsdom
// 008 US3 补充：超过 10 MiB 的流式查看面（TextView）只向右轨宿主提供数据，不再自行构造缩略图
//（FR-011「所有文本类形态始终有滚动条」、FR-019「连续文本呈现的视图默认使用右轨」）。
// 规格核对时记下：四种文本类形态里只有这一种此前没有自动化用例。
// jsdom 没有布局：挂一个真实的滚动容器元素，内部字段用替身（与 ac-005-stream-rect 同一做法）。
import { required } from './required';
import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LinesCache, type SparseSampleBatch, TextView } from '../src/text-view/view';
import { MAX_SAMPLES, sampleLineNumbers, summarizeLine } from '../src/common/rail-samples';
import { onTextIndex, textLineSegment, textLines, textOpen, type TextLine } from '../src/common/ipc';

// 010 T014/T017：稀疏采样只经后端的行读取与超长行片段两条命令，这里替换成可记录、可延迟的替身。
vi.mock('../src/common/ipc', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/common/ipc')>();
  return { ...actual, textLines: vi.fn(), textLineSegment: vi.fn(), textOpen: vi.fn(), onTextIndex: vi.fn() };
});

interface Inner {
  scroller: HTMLDivElement;
  lines: Map<number, string>;
  totalLines: number;
  /** 显示行(0基)→真实行(1基)；null 表示未折叠。dispCount 是由它派生的只读 getter。 */
  dispLines: number[] | null;
  cacheVersion: number;
  hlLang: string | null;
  hlVer: number;
  reportStatus: () => void;
  scheduleScrollReport: () => void;
}

function fixture() {
  const onRailSync = vi.fn();
  const view = new TextView(document.createElement('div'), 'large.log', {
    onStatus: () => {}, onScrollPersist: () => {}, restoreScroll: 0, onRailSync,
  });
  const inner = view as unknown as Inner;
  inner.scroller = document.createElement('div');
  inner.lines = new Map([[1, 'alpha'], [2, 'beta']]);
  inner.totalLines = 10000;
  inner.dispLines = null;
  inner.cacheVersion = 3;
  inner.hlLang = null;
  inner.hlVer = 0;
  inner.reportStatus = vi.fn(); // 状态上报不在本用例范围
  return { view, inner, onRailSync };
}

describe('流式查看面只提供右轨数据', () => {
  it('railAdapter 交出滚动容器的位置与内容，视图存续期间复用同一个适配器，销毁后不再提供', () => {
    const { view, inner } = fixture();
    const adapter = view.railAdapter();
    expect(adapter).not.toBeNull();
    expect(view.railAdapter()).toBe(adapter);
    inner.scroller.scrollTop = 120;
    Object.defineProperties(inner.scroller, {
      scrollHeight: { value: 4000, configurable: true },
      clientHeight: { value: 600, configurable: true },
    });
    expect(required(adapter).scrollTop()).toBe(120);
    expect(required(adapter).scrollHeight()).toBe(4000);
    expect(required(adapter).clientHeight()).toBe(600);
    required(adapter).scrollTo(900);
    expect(inner.scroller.scrollTop).toBe(900);
    expect(required(adapter).totalLines()).toBe(10000);
    expect(required(adapter).lineText(1)).toBe('alpha');
    expect(required(adapter).lineText(9)).toBeUndefined();
    expect(required(required(adapter).cacheVersion)()).toBe(3);
    expect(required(required(adapter).spansVersion)()).toBe(0); // 没有语法高亮时不按分段版本重建
    // 折叠后的显示行 → 真实行号映射（dispLines 里存的就是 1 基真实行号，直接取用）
    inner.dispLines = [4, 8, 11];
    expect(required(adapter).totalLines()).toBe(3);
    expect(required(required(adapter).realLineOf)(1)).toBe(4);
    expect(required(required(adapter).realLineOf)(2)).toBe(8);
    view.destroy();
    expect(view.railAdapter()).toBeNull();
  });

  it('滚动上报合并到一帧后经 onRailSync 请求右轨同步，查看面自己不碰缩略图', () => {
    const { view, inner, onRailSync } = fixture();
    const frames: FrameRequestCallback[] = [];
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => { frames.push(callback); return frames.length; });
    vi.stubGlobal('cancelAnimationFrame', vi.fn());
    try {
      inner.scheduleScrollReport();
      inner.scheduleScrollReport();
      expect(frames).toHaveLength(1); // 两次上报合并成一帧
      expect(onRailSync).not.toHaveBeenCalled();
      required(frames.shift())(0);
      expect(inner.reportStatus).toHaveBeenCalledTimes(1);
      expect(onRailSync).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllGlobals();
      view.destroy();
    }
  });

  it('源码编辑面与文本查看面都不再引入缩略图组件（组件只由右轨宿主创建）', () => {
    for (const file of ['view', 'edit']) {
      const source = readFileSync(`src/text-view/${file}.ts`, 'utf8');
      expect(source, file).not.toMatch(/^import\s+(?!\s*type\b)[^\n]*from\s+'\.\.\/?minimap'/m);
      expect(source, file).toMatch(/railAdapter\(\): MinimapAdapter \| null/);
    }
  });
});

// ---- 010 T014：超过五十万行文件的稀疏采样（离散请求、摘要缓存与租约）----
// 流式查看面把地图实际需要的行号去重后小批读取：原文缓存可淘汰而摘要仍能绘图；
// 批完成即递增摘要版本并请求右轨同步；租约变化后旧批的迟到结果一律拒收。

interface SparseInner {
  scroller: HTMLDivElement;
  lines: LinesCache;
  totalLines: number;
  dispLines: number[] | null;
  mmSamples: SparseSampleBatch;
  sampleTimer: ReturnType<typeof setTimeout> | null;
  readsBusy: number;
  encoding: string;
  size: number;
  render: () => void;
  updateSizer: () => void;
  fill: () => Promise<void>;
}

interface ReadCall {
  path: string;
  from: number;
  to: number;
  encoding: string | undefined;
  resolve: (lines: TextLine[]) => void;
  reject: (err: unknown) => void;
}

const TEXT = (no: number): string => `${' '.repeat(no % 5)}row-${no} ${'x'.repeat(no % 23)}`;
const PAD = (s: string): string => s.padEnd(30, 'p');
const range = (from: number, text: (no: number) => string = TEXT, to = from): TextLine[] =>
  Array.from({ length: to - from + 1 }, (_, i) => ({ no: from + i, text: text(from + i) }));

function sparse(path: string, totalLines: number, budgetBytes = 32 * 1024 * 1024) {
  const onRailSync = vi.fn();
  const view = new TextView(document.createElement('div'), path, {
    onStatus: () => {}, onScrollPersist: () => {}, restoreScroll: 0, onRailSync,
  });
  const inner = view as unknown as SparseInner;
  inner.scroller = document.createElement('div');
  inner.lines = new LinesCache(budgetBytes);
  inner.totalLines = totalLines;
  inner.dispLines = null;
  inner.encoding = 'UTF-8';
  inner.render = vi.fn(); // jsdom 无布局：采样链路不绘制
  return { view, inner, onRailSync, adapter: required(view.railAdapter()) };
}

/** 立即落定的行读取替身，并记录每次实际请求 */
function instantSource(text: (no: number) => string = TEXT) {
  const calls: Array<{ path: string; from: number; to: number; encoding: string | undefined }> = [];
  vi.mocked(textLines).mockImplementation(async (path, from, to, encoding) => {
    calls.push({ path, from, to, encoding });
    return range(from, text, to);
  });
  return calls;
}

/** 可逐个决定的行读取替身：测试按需落定或拒绝每一次请求 */
function deferredSource() {
  const calls: ReadCall[] = [];
  vi.mocked(textLines).mockImplementation((path, from, to, encoding) => new Promise<TextLine[]>((resolve, reject) => {
    calls.push({ path, from, to, encoding, resolve, reject });
  }));
  return calls;
}

/** 让已派发的读取链路与微任务落定 */
async function microtasks(ticks = 400): Promise<void> {
  for (let i = 0; i < ticks; i++) await Promise.resolve();
}
/** 推进批间让出定时器直到队列为空 */
async function settle(inner: SparseInner, rounds = 100): Promise<void> {
  for (let i = 0; i < rounds && (inner.mmSamples.pending.size || inner.mmSamples.inFlight.size || inner.sampleTimer != null); i++) {
    await vi.advanceTimersByTimeAsync(200);
    await microtasks();
  }
}

describe('流式查看面的稀疏采样（010 FR-012）', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.mocked(textLines).mockReset();
    vi.mocked(textLineSegment).mockReset();
    vi.mocked(textOpen).mockReset();
    vi.mocked(onTextIndex).mockReset();
    vi.restoreAllMocks();
  });

  it('超过五十万行、>10 MiB：实际请求集合等于地图缺行——去重、逐行、不展开区间，命中行缓存直接读', async () => {
    vi.useFakeTimers();
    const total = 600_000;
    const { inner, adapter } = sparse('huge.log', total);
    inner.size = 12 * 1024 * 1024;
    const wanted = sampleLineNumbers(MAX_SAMPLES, total); // 地图本轮实际需要的 400 个真实行号
    expect(wanted).toHaveLength(MAX_SAMPLES);
    const [hit, ...rest] = wanted;
    inner.lines.set(hit, TEXT(hit)); // 视口已缓存的行：直接出摘要，不发请求
    const calls = instantSource();
    expect(required(adapter.lineSamples)(wanted).every(s => s === undefined)).toBe(true); // 只读：取摘要不触发读取
    expect(calls).toHaveLength(0);

    required(adapter.requestSamples)(wanted);
    required(adapter.requestSamples)(wanted); // 组件重取同一缺行集合：不重复入队
    expect(required(adapter.lineSamples)([hit])[0]).toEqual(summarizeLine({ line: hit, text: TEXT(hit), revision: 0 }));
    await settle(inner);

    expect(calls.map(c => c.from)).toEqual(rest); // 每个缺行恰好一次
    expect(calls.every(c => c.to === c.from && c.path === 'huge.log')).toBe(true); // 全是单行请求，没有区间
    expect(required(adapter.samplesVersion)()).toBe(1 + Math.ceil(rest.length / 24)); // 命中缓存一次 + 每批交付递增一次
    const samples = required(adapter.lineSamples)(wanted);
    expect(samples.map(s => s?.address.line)).toEqual(wanted);
    expect(samples.every(s => required(s).revision === 0)).toBe(true); // 同一张采样表只含同一修订
    for (const n of [rest[0], rest[199], rest[398]]) {
      expect(samples[wanted.indexOf(n)]).toEqual(summarizeLine({ line: n, text: TEXT(n), revision: 0 }));
    }
    expect(inner.mmSamples.pending.size + inner.mmSamples.inFlight.size).toBe(0);
  });

  it('短文的紧邻行合并成一个区间请求，每个缺行只读一次', async () => {
    vi.useFakeTimers();
    const { inner, adapter } = sparse('small.log', 300);
    const calls = instantSource();
    required(adapter.requestSamples)([40, 10, 12, 41, 11]);
    await settle(inner);
    expect(calls.map(c => [c.from, c.to])).toEqual([[10, 12], [40, 41]]);
    expect(required(adapter.lineSamples)([10, 11, 12, 40, 41]).map(s => s?.address.line)).toEqual([10, 11, 12, 40, 41]);
    expect(calls).toHaveLength(2);
  });

  it('静止时批完成即重绘：每批交付递增摘要版本并请求右轨同步，不依赖滚动', async () => {
    vi.useFakeTimers();
    const { inner, adapter, onRailSync } = sparse('still.log', 600_000);
    const wanted = sampleLineNumbers(MAX_SAMPLES, 600_000);
    instantSource();
    required(adapter.requestSamples)(wanted);
    await vi.advanceTimersByTimeAsync(0); // 首批 24 个请求落定；批间让出计时器尚未到点
    await microtasks();
    expect(required(adapter.samplesVersion)()).toBe(1);
    expect(onRailSync).toHaveBeenCalledTimes(1);
    expect(required(adapter.lineSamples)(wanted.slice(0, 24)).every(Boolean)).toBe(true);
    expect(required(adapter.lineSamples)(wanted.slice(24, 25))[0]).toBeUndefined();
    await settle(inner);
    expect(required(adapter.samplesVersion)()).toBe(17); // 400 行按每批 24 个请求分 17 批
    expect(onRailSync).toHaveBeenCalledTimes(17);
    expect(required(adapter.lineSamples)(wanted).every(Boolean)).toBe(true);
  });

  it('预算耗尽后可续：行缓存满时不拒收也不清空待取，原文淘汰后摘要仍能绘图', async () => {
    vi.useFakeTimers();
    const { inner, adapter, onRailSync } = sparse('wide.log', 600_000, 150); // 预算 150 字节
    for (const n of [1, 2, 3, 4, 5]) inner.lines.set(n, PAD(`v${n}`)); // 视口行已把预算占满
    expect(inner.lines.hasBudget()).toBe(false);
    const calls = instantSource(no => PAD(`L${no}`));
    required(adapter.requestSamples)([50, 60, 70]);
    await settle(inner);
    expect(calls.map(c => c.from)).toEqual([50, 60, 70]);
    const samples = required(adapter.lineSamples)([50, 60, 70]);
    expect(samples.map(s => s?.address.line)).toEqual([50, 60, 70]);
    expect(required(samples[2]).cols).toBe(30); // 摘要在，条纹照画
    expect(inner.lines.has(70)).toBe(false); // 远离视口的原文按预算淘汰
    expect(inner.mmSamples.pending.size).toBe(0); // 待取没有被清空
    expect(required(adapter.samplesVersion)()).toBe(1);
    expect(onRailSync).toHaveBeenCalledTimes(1);
    required(adapter.requestSamples)([80, 90]); // 预算仍满：下一次有效请求照常服务
    await settle(inner);
    expect(calls.map(c => c.from)).toEqual([50, 60, 70, 80, 90]);
    expect(required(adapter.lineSamples)([80, 90]).every(Boolean)).toBe(true);
    expect(inner.lines.has(1)).toBe(true); // 视口行保留
  });

  it('换文件后迟到结果拒收：在途行退回待取并按新路径重取', async () => {
    vi.useFakeTimers();
    const { view, inner, adapter, onRailSync } = sparse('a.log', 600_000);
    const reads = deferredSource();
    required(adapter.requestSamples)([5, 9]);
    await vi.advanceTimersByTimeAsync(0);
    await microtasks(20);
    expect(reads.map(r => [r.path, r.from])).toEqual([['a.log', 5]]);
    view.adoptPath('b.log'); // 换文件：新租约
    await vi.advanceTimersByTimeAsync(0);
    await microtasks(20);
    expect(reads.map(r => [r.path, r.from])).toEqual([['a.log', 5], ['b.log', 5]]);
    reads[1].resolve([{ no: 5, text: 'from-b' }]);
    await microtasks(20);
    reads[2].resolve([{ no: 9, text: 'nine' }]);
    await microtasks();
    reads[0].resolve([{ no: 5, text: 'from-a-late-result' }]); // 旧租约的迟到结果
    await microtasks();
    expect(reads.map(r => [r.path, r.from])).toEqual([['a.log', 5], ['b.log', 5], ['b.log', 9]]);
    expect(required(adapter.lineSamples)([5, 9]).map(s => s?.cols)).toEqual([6, 4]);
    expect(required(adapter.samplesVersion)()).toBe(1);
    expect(onRailSync).toHaveBeenCalledTimes(1);
    expect(inner.mmSamples.inFlight.size + inner.mmSamples.pending.size).toBe(0);
  });

  it('换编码：旧代次在途作废、摘要清空，新代次按新编码重取', async () => {
    vi.useFakeTimers();
    const { view, inner, adapter } = sparse('enc.log', 600_000);
    const reads = deferredSource();
    required(adapter.requestSamples)([5]);
    await vi.advanceTimersByTimeAsync(0);
    await microtasks(20);
    reads[0].resolve(range(5));
    await microtasks();
    expect(required(adapter.lineSamples)([5])[0]?.revision).toBe(0);
    required(adapter.requestSamples)([9]);
    await vi.advanceTimersByTimeAsync(0);
    await microtasks(20);
    expect(reads.map(r => r.encoding)).toEqual(['UTF-8', 'UTF-8']);
    inner.fill = vi.fn(); // 视口重填与撑高滚动区不在本用例范围（替身没有布局元素）
    inner.updateSizer = vi.fn();
    vi.mocked(textOpen).mockResolvedValue({
      path: 'enc.log', len: 1, encoding: { name: 'GBK', source: 'heuristic', verified: false },
      newline: 'lf', mixed: false, totalLines: 600_000, indexReady: true,
    });
    view.setEncoding('GBK');
    await microtasks(20);
    reads[1].resolve(range(9)); // 旧代次的在途结果
    await microtasks();
    expect(required(adapter.lineSamples)([5, 9]).every(s => s === undefined)).toBe(true);
    expect(required(adapter.samplesVersion)()).toBe(2); // 一次交付 + 一次作废
    required(adapter.requestSamples)([5, 9]);
    await vi.advanceTimersByTimeAsync(0);
    await microtasks(20);
    expect(reads.slice(2).map(r => [r.path, r.from, r.encoding])).toEqual([['enc.log', 5, 'GBK']]); // 同批内顺序读取
    reads[2].resolve(range(5));
    await microtasks(20);
    expect(reads[3] && [reads[3].path, reads[3].from, reads[3].encoding]).toEqual(['enc.log', 9, 'GBK']);
    reads[3].resolve(range(9));
    await microtasks();
    expect(required(adapter.lineSamples)([5, 9]).map(s => s?.revision)).toEqual([1, 1]);
    expect(inner.fill).toHaveBeenCalledTimes(1);
  });

  it('索引进行中只排队不派发；索引进度使在途作废并清空旧摘要', async () => {
    vi.useFakeTimers();
    const handlers: Array<(e: { path: string; totalLines?: number; error?: string }) => void> = [];
    vi.mocked(onTextIndex).mockImplementation(async handler => { handlers.push(handler); return () => {}; });
    vi.mocked(textOpen).mockResolvedValue({
      path: 'idx.log', len: 12 * 1024 * 1024, encoding: { name: 'UTF-8', source: 'heuristic', verified: false },
      newline: 'lf', mixed: false, totalLines: 0, indexReady: false,
    });
    const view = new TextView(document.createElement('div'), 'idx.log', {
      onStatus: () => {}, onScrollPersist: () => {}, restoreScroll: 0, onRailSync: vi.fn(),
    });
    await view.mount();
    const inner = view as unknown as SparseInner;
    inner.render = vi.fn();
    const adapter = required(view.railAdapter());
    const reads = deferredSource();
    required(adapter.requestSamples)([1]); // 索引未就绪时地图只问第 1 行
    await vi.advanceTimersByTimeAsync(500);
    expect(reads).toHaveLength(0); // 让出：不派发

    handlers[0]({ path: 'idx.log', totalLines: 600_000 }); // 索引就绪：租约与修订递增，旧行号的排队作废
    await vi.advanceTimersByTimeAsync(0);
    await microtasks(20);
    expect(reads.map(r => [r.from, r.to])).toEqual([[1, 40]]); // 视口填充先行
    required(adapter.requestSamples)([1, 5000]); // 组件发现摘要版本变化后重取
    await vi.advanceTimersByTimeAsync(500);
    expect(reads).toHaveLength(1); // 填充仍在途：采样继续让路
    reads[0].resolve(range(1, TEXT, 40));
    await microtasks(20);
    await vi.advanceTimersByTimeAsync(0);
    await microtasks(20);
    expect(reads.map(r => [r.from, r.to])).toEqual([[1, 40], [5000, 5000]]); // 第 1 行已随视口进入行缓存：直接出摘要，不发请求
    expect(required(adapter.lineSamples)([1])[0]?.revision).toBe(1);
    reads[1].resolve(range(5000));
    await microtasks();

    required(adapter.requestSamples)([6000]);
    await vi.advanceTimersByTimeAsync(0);
    await microtasks(20);
    expect(reads[2]?.from).toBe(6000);
    handlers[0]({ path: 'idx.log', totalLines: 600_001 }); // 追加写入：行数变化
    await vi.advanceTimersByTimeAsync(0);
    await microtasks(20);
    expect(reads[3] && [reads[3].from, reads[3].to]).toEqual([1, 40]); // 行缓存清空后的视口重填
    reads[2].resolve(range(6000)); // 旧代次的在途结果
    await microtasks();
    expect(required(adapter.lineSamples)([1, 5000, 6000]).every(s => s === undefined)).toBe(true); // 迟到结果与旧摘要都不保留
    expect(inner.mmSamples.inFlight.size).toBe(0);
    view.destroy();
  });

  it('视口读取优先：填充进行中不派发采样，填充完成后才发', async () => {
    vi.useFakeTimers();
    const { inner, adapter } = sparse('busy.log', 600_000);
    const reads = deferredSource();
    const filling = inner.fill(); // 视口填充：窗口读取在途
    required(adapter.requestSamples)([1000]);
    await vi.advanceTimersByTimeAsync(500);
    await microtasks();
    expect(reads.map(r => [r.from, r.to])).toEqual([[1, 40]]);
    reads[0].resolve(range(1, TEXT, 40));
    await filling;
    await vi.advanceTimersByTimeAsync(0);
    await microtasks(20);
    expect(reads.map(r => [r.from, r.to])).toEqual([[1, 40], [1000, 1000]]);
    reads[1].resolve(range(1000));
    await microtasks();
    expect(required(adapter.lineSamples)([1000])[0]?.address.line).toBe(1000);
  });

  it('读取错误可观测、留在缺行态，下一次有效请求再重试；索引未就绪退回待取', async () => {
    vi.useFakeTimers();
    const { inner, adapter, onRailSync } = sparse('err.log', 600_000);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const reads = deferredSource();
    required(adapter.requestSamples)([5, 9]);
    await vi.advanceTimersByTimeAsync(0);
    await microtasks(20);
    reads[0].reject(new Error('EIO'));
    await microtasks(20);
    reads[1].resolve(range(9));
    await microtasks();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0])).toContain('5');
    expect(required(adapter.lineSamples)([5])[0]).toBeUndefined(); // 缺行：画中性短条
    expect(required(adapter.lineSamples)([9])[0]?.address.line).toBe(9);
    expect(inner.mmSamples.inFlight.size + inner.mmSamples.pending.size).toBe(0);
    required(adapter.requestSamples)([5]); // 下一次有效请求
    await vi.advanceTimersByTimeAsync(0);
    await microtasks(20);
    expect(reads[2]?.from).toBe(5);
    reads[2].resolve(range(5));
    await microtasks();
    expect(required(adapter.lineSamples)([5])[0]?.address.line).toBe(5);

    required(adapter.requestSamples)([20, 21]);
    await vi.advanceTimersByTimeAsync(0);
    await microtasks(20);
    reads[3].reject(new Error('INDEXING')); // 索引未就绪：不是失败
    await microtasks();
    expect(inner.mmSamples.pending).toEqual(new Set([20, 21]));
    expect(warn).toHaveBeenCalledTimes(1);
    expect(onRailSync).toHaveBeenCalledTimes(2);
    required(adapter.requestSamples)([20, 21]);
    await vi.advanceTimersByTimeAsync(0);
    await microtasks(20);
    expect(reads.slice(4).map(r => [r.from, r.to])).toEqual([[20, 21]]);
  });

  it('超长行：区间过大按半拆分，单行超窗改读有界片段出摘要，不污染视口长行状态', async () => {
    vi.useFakeTimers();
    const { inner, adapter } = sparse('json.log', 1);
    inner.size = 12 * 1024 * 1024;
    const calls: Array<{ from: number; to: number }> = [];
    vi.mocked(textLines).mockImplementation(async (_path, from, to) => {
      calls.push({ from, to });
      if (to > from) throw new Error('LINE_WINDOW_TOO_LARGE:4MiB');
      if (from === 2 || from === 4) throw new Error('LINE_WINDOW_TOO_LARGE:4MiB');
      return range(from, TEXT);
    });
    vi.mocked(textLineSegment).mockImplementation(async (_path, line) => ({
      no: line, offset: 0, nextOffset: 4096, totalBytes: 3 * 1024 * 1024, text: `  ${'x'.repeat(4094)}`,
    }));
    required(adapter.requestSamples)([1, 2, 3, 4]);
    await settle(inner);
    expect(calls).toEqual([{ from: 1, to: 4 }, { from: 1, to: 2 }, { from: 1, to: 1 }, { from: 2, to: 2 }, { from: 3, to: 4 }, { from: 3, to: 3 }, { from: 4, to: 4 }]);
    expect(vi.mocked(textLineSegment).mock.calls.map(c => [c[1], c[3]])).toEqual([[2, 4096], [4, 4096]]);
    expect(required(adapter.lineSamples)([1, 3]).map(s => s?.address.line)).toEqual([1, 3]);
    expect(required(adapter.lineSamples)([2])[0]).toMatchObject({ indent: 2, cols: 4094, revision: 0 });
    expect(inner.lines.has(2)).toBe(false); // 片段不进入行缓存
    expect(required(adapter.samplesVersion)()).toBe(1);
  });
});
