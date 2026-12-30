import { evictOldest } from '../common/cache';
import { renderErrorText } from '../common/i18n';
import { cancelIrFrame, requestIrFrame } from '../common/render-queue';
import { type MathItem, type MathResult, MathWorkerClient, type MathWorkerStats } from './math-worker/math-worker-client';
import { environmentSignature, type MathMetrics, MeasurementTable, type OutputJaxLike } from './math-worker/measurements';
import { definesState, duplicateIn, itemKey, numberedSource, Occurrences, type Priming, primeState, type TagState } from './math-worker/priming';
import { noteRenderedKindHeight, renderedKindHeight } from './pm/window/height-memory';
import type { RenderBlock } from './render-model';

export type RenderResult = { html: string; error?: undefined } | { html?: undefined; error: string };
interface MathJaxApi {
  startup: { promise: Promise<void>; document?: { outputJax?: OutputJaxLike; inputJax?: Array<{ parseOptions?: { tags?: { allLabels?: unknown }; options?: { ignoreDuplicateLabels?: boolean } } }> } };
  texReset(): void;
  typesetPromise(elements: HTMLElement[]): Promise<void>;
  typesetClear(elements: HTMLElement[]): void;
  /** 页面一侧给公式线程量度量 / 量文字宽度用（startup 之后才有）。 */
  getMetricsFor?(element: HTMLElement, display: boolean): MathMetrics;
  tex2svgPromise(source: string, metrics?: object): Promise<HTMLElement>;
}
type MathWindow = Window & { MathJax?: MathJaxApi | Record<string, unknown> };
const mathWindow = (): MathWindow => window as MathWindow;
const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error)).slice(0, 500);
/** 错误码带上渲染器给出的原因（MathJax 的 data-mjx-error 等）；没有原因就只有错误码。 */
const withDetail = (code: string, detail: string | null | undefined): string => detail ? `${code}: ${detail}` : code;
const CSS_COMMENT = /\/\*[\s\S]*?\*\//g;
const CSS_KEYWORD = /@import|expression\(|-moz-binding|behavior\s*:|image-set\(|\\/i;
const hasUnsafeUrl = (text: string): boolean =>
  [...text.matchAll(/url\(\s*(['"]?)(.*?)\1\s*\)/gi)].some(match => !match[2].trim().startsWith('#'));
const unsafeCss = (text: string): boolean => {
  // 先剥除 CSS 注释，再拦截反斜杠转义（如 \75rl）、image-set、@import、expression 及任何非局部片段 url()
  const cleaned = text.replace(CSS_COMMENT, '');
  return CSS_KEYWORD.test(cleaned) || hasUnsafeUrl(cleaned);
};
/** 任意属性的值：只按「不取外部资源、不执行」判。公式源码、路径数据等属性值里的反斜杠不是 CSS 转义，
 *  只有按样式表解析的 style 属性才把反斜杠当转义拦（见 unsafeCss）。 */
const unsafeAttributeValue = (name: string, text: string): boolean =>
  /@import|expression\(|-moz-binding|behavior\s*:|image-set\(/i.test(text) || hasUnsafeUrl(text) || (name === 'style' && unsafeCss(text));
let mathLoader: Promise<MathJaxApi> | undefined;
let mermaidLoader: Promise<typeof import('mermaid')['default']> | undefined;
/** 渲染队列：任务串行入队；导出队列给每个任务一个等待上限，超时后队列尾不再被挂起的任务占住。 */
interface RenderQueue {
  tail: Promise<unknown>;
  readonly releaseMs?: number;
}
interface RenderPipeline {
  readonly math: RenderQueue;
  readonly diagram: RenderQueue;
  /** 进行中的公式批次（按队列隔离：导出不会加入阅读面的在途作业）。 */
  readonly mathJobs: Map<string, Promise<RenderResult>[]>;
}
const readingPipeline: RenderPipeline = {
  math: { tail: Promise.resolve() },
  diagram: { tail: Promise.resolve() },
  mathJobs: new Map(),
};
/** 导出队列的单任务等待上限：超时后下一张图立即开跑，不等挂起的任务（任务本身无法中断）。 */
const EXPORT_QUEUE_RELEASE_MS = 10_000;
const exportPipeline: RenderPipeline = {
  math: { tail: Promise.resolve(), releaseMs: EXPORT_QUEUE_RELEASE_MS },
  diagram: { tail: Promise.resolve(), releaseMs: EXPORT_QUEUE_RELEASE_MS },
  mathJobs: new Map(),
};
function limitedWait(settled: Promise<unknown>, ms: number): Promise<unknown> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<void>(resolve => { timer = setTimeout(resolve, ms); });
  return Promise.race([settled, limit]).finally(() => { clearTimeout(timer); });
}
function advanceQueue(queue: RenderQueue, settled: Promise<unknown>): void {
  queue.tail = queue.releaseMs === undefined ? settled : limitedWait(settled, queue.releaseMs);
}
function enqueue<T>(queue: RenderQueue, work: () => Promise<T>, after?: () => Promise<void>): Promise<T> {
  const task = queue.tail.then(work);
  const settled = task.then(() => undefined, () => undefined);
  advanceQueue(queue, after ? settled.then(after) : settled);
  return task;
}
let nextId = 0;
/** 公式分片大小：无编号文档按片 typeset + 空闲让出主线程（避免残余长任务） */
const MATH_SLICE = 4;
/** 需要整批语义的公式特征：编号/引用/AMS 编号环境/宏定义（跨公式状态，处理顺序影响结果） */
const MATH_BATCH_FEATURE = /\\(?:eq)?ref\s*\{|\\label\s*\{|\\begin\{(?:equation|align|gather|multline|flalign|alignat)\*?\}|\\(?:newcommand|renewcommand|providecommand|def|DeclareMathOperator)\b/;
/** 公式与阅读面水合也经应用队列，让当前视口装饰先提交。 */
const yieldIdle = (): Promise<void> => new Promise(resolve => { requestIrFrame(resolve, true); });

function localScript(path: string): Promise<void> {
  const url = new URL(path, location.href);
  if (url.origin !== location.origin || !/^\/renderers\/(?:mathjax|font)\/[\w/.-]+\.js$/.test(url.pathname)
    || url.search || url.hash) return Promise.reject(new Error('RENDER_LOCAL_ONLY'));
  return new Promise((resolve, reject) => {
    const script = document.createElement('script'); script.src = url.href;
    script.onload = () => { script.remove(); resolve(); };
    script.onerror = () => { script.remove(); reject(new Error(`RENDER_MATH_ASSET_FAILED: ${url.pathname}`)); };
    document.head.append(script);
  });
}

/** 加载失败不缓存：清空记忆让下次挂载重试（否则一次失败即永久拒绝，公式/图表到重启前都不出来）。 */
function retryable<T>(task: Promise<T>, reset: () => void): Promise<T> {
  return task.catch((error: unknown) => { reset(); throw error; });
}

function loadMath(): Promise<MathJaxApi> {
  mathLoader ??= retryable((async () => {
    mathWindow().MathJax = {
      loader: { paths: { mathjax: '/renderers/mathjax', 'mathjax-stix2': '/renderers/font' },
        load: ['input/tex-base', '[tex]/ams', '[tex]/newcommand', '[tex]/configmacros', '[tex]/textmacros', '[tex]/begingroup',
          'output/svg'], require: localScript },
      startup: { typeset: false },
      tex: { packages: ['base', 'ams', 'newcommand', 'configmacros', 'textmacros', 'begingroup'], tags: 'ams',
        inlineMath: [['\\(', '\\)']], displayMath: [['\\[', '\\]']], maxBuffer: 256 * 1024 },
      output: { font: 'mathjax-stix2', fontPath: '/renderers/font' },
      svg: { fontCache: 'none', dynamicPrefix: '/renderers/font/svg/dynamic' },
    };
    await localScript('/renderers/mathjax/startup.js');
    const api = mathWindow().MathJax as MathJaxApi;
    await api.startup.promise;
    // 初始化字体/输出器可能已用掉整片时间，首批公式不能在同一微任务链继续排版。
    await yieldIdle();
    return api;
  })(), () => { mathLoader = undefined; }); return mathLoader;
}

function loadMermaid(): Promise<typeof import('mermaid')['default']> {
  // 原生 module 入口使开发服务器与安装包使用相同资源路径，不经过 Vite 的 public import 改写。
  mermaidLoader ??= retryable(new Promise<typeof import('mermaid')['default']>((resolve, reject) => {
    const script = document.createElement('script'); script.type = 'module'; script.src = '/renderers/mermaid/loader.mjs';
    const loaded = (event: Event): void => { script.remove(); resolve((event as CustomEvent<typeof import('mermaid')['default']>).detail); };
    window.addEventListener('ZiEdit-mermaid-loaded', loaded, { once: true });
    script.onerror = () => { window.removeEventListener('ZiEdit-mermaid-loaded', loaded); script.remove(); reject(new Error('RENDER_DIAGRAM_ASSET_FAILED')); };
    document.head.append(script);
  }), () => { mermaidLoader = undefined; }); return mermaidLoader;
}

/** 渲染库就绪（超时计时只从库可用后开始：库加载耗时不算渲染超时）。 */
function libraryReady(kind: RenderBlock['kind']): Promise<unknown> {
  return kind === 'mermaid' ? loadMermaid() : loadMath();
}

/** 产物不含可执行节点、外部资源或事件处理器；保留 SVG 的局部字形和标记引用。 */
export function cleanRenderHtml(html: string): string {
  const root = document.createElement('template'); root.innerHTML = html;
  root.content.querySelectorAll('script,foreignObject,iframe,object,embed,image,img,audio,video,link,style,animate,animateMotion,set')
    .forEach(node => { node.remove(); });
  for (const element of root.content.querySelectorAll('*')) {
    for (const attribute of [...element.attributes]) {
      const name = attribute.name.toLowerCase(), value = attribute.value.trim();
      if (name.startsWith('on') || name === 'src' || name === 'srcset' || name === 'formaction'
        || ((name === 'href' || name === 'xlink:href') && !value.startsWith('#'))
        || unsafeAttributeValue(name, value)) element.removeAttribute(attribute.name);
    }
  }
  return root.innerHTML;
}

const cache = new Map<string, { results: RenderResult[]; bytes: number }>();
const pending = new Map<string, Promise<RenderResult[]>>();
let cachedBytes = 0;

function cacheResults(key: string, results: RenderResult[], bytes: number): void {
  cachedBytes -= cache.get(key)?.bytes ?? 0;
  cache.delete(key);
  cache.set(key, { results, bytes });
  cachedBytes += bytes;
  while (cache.size > CACHE_ENTRIES || cachedBytes > CACHE_BYTES) {
    const oldest = cache.entries().next();
    if (oldest.done) break;
    const [id, entry] = oldest.value;
    cachedBytes -= entry.bytes;
    cache.delete(id);
  }
}
const CACHE_BYTES = 4 * 1024 * 1024, CACHE_ENTRIES = 128;
function memo(key: string, work: () => Promise<RenderResult[]>): Promise<RenderResult[]> {
  const hit = cache.get(key);
  if (hit) { cache.delete(key); cache.set(key, hit); return Promise.resolve(hit.results); }
  const running = pending.get(key); if (running) return running;
  let transient = false;
  const task = work().catch((error): RenderResult[] => { transient = true; return [{ error: errorText(error) }]; }).then(results => {
    // 抛错（库加载失败等）属瞬时失败，不入缓存——否则同一公式在淘汰前一直显示错误；语法错误是确定结果，照常缓存。
    if (transient) { pending.delete(key); return results; }
    const bytes = 2 * (key.length + results.reduce((size, result) => size + (result.html?.length ?? result.error?.length ?? 0), 0));
    if (bytes <= CACHE_BYTES) {
      cacheResults(key, results, bytes);
    }
    pending.delete(key); return results;
  });
  pending.set(key, task); return task;
}

/**
 * 主线程排版：与公式线程同一套调用——每条源码直接交给 TeX 输入器（行间 / 行内由 display 指定），度量用同一份快照，
 * 逐条交付。两条路径的输出才逐字节可比（门禁：四主题逐像素一致）。
 * 此前的做法是把源码包上定界符放进量测台让 FindTeX 扫描：定界符扫描有自己的配对规则，`\frac{` 这种未闭合的源码
 * 根本不被当成公式，错误提示成了「公式未能完成解析」；直接交给 TeX 输入器则给出 MathJax 的精确错误（Missing close brace）。
 */
async function renderMathOnMainThread(blocks: readonly RenderBlock[], deliver?: (index: number, result: RenderResult) => void): Promise<RenderResult[]> {
  const api = await loadMath();
  const snapshot = await mathMeasurements().snapshot();
  // Sandbox 同时隔离宏与标签；编号 / 引用 / 宏的整批语义靠 texReset + 按顺序排版保证（与线程同一做法）
  const reopen = async (): Promise<void> => { api.texReset(); await api.tex2svgPromise('\\begingroupSandbox'); };
  const state = mathTagState(api);
  const seeds = blocks.filter(block => definesState(block.source));
  if (state) state.options.ignoreDuplicateLabels = false;
  await reopen();
  // 前向引用要先有完整标签表：预排整批里的状态条目，再把标签表带进重排后的文档状态（与线程 prime 同一做法，见 priming.ts）
  const priming: Priming | null = state && seeds.length ? await primeState(seeds, state, reopen,
    seed => typesetOnMainThread(api, numberedSource(seed), seed.display, seed.display ? snapshot.display : snapshot.inline)) : null;
  const results: RenderResult[] = new Array(blocks.length);
  const seen = new Occurrences();
  let sliceStart = performance.now();
  for (const [index, block] of blocks.entries()) {
    const metrics = block.display ? snapshot.display : snapshot.inline;
    const duplicate = duplicateIn(priming, itemKey(block), seen.next(itemKey(block)));
    results[index] = duplicate ? { error: duplicate } : await typesetOnMainThread(api, numberedSource(block), block.display, metrics);
    deliver?.(index, results[index]);
    // 按时间预算分片、空闲让出主线程——公式密集文档不再冻结输入（无跨公式状态时公式外观与处理顺序无关）
    if ((index + 1) % MATH_SLICE === 0 && performance.now() - sliceStart >= 8) {
      await yieldIdle();
      sliceStart = performance.now();
    }
  }
  return results;
}

/** 引擎的编号 / 标签状态：随包引擎 4.1.3 把它挂在 tex 输入器的 parseOptions 上。结构对不上（换了引擎）就不预排，退回只认后向引用。 */
function mathTagState(api: MathJaxApi): TagState | null {
  const parse = api.startup.document?.inputJax?.[0]?.parseOptions;
  return parse?.tags?.allLabels && parse.options ? { tags: parse.tags as { allLabels: Record<string, unknown> }, options: parse.options } : null;
}

/** 排一条。 */
async function typesetOnMainThread(api: MathJaxApi, source: string, display: boolean, metrics: MathMetrics): Promise<RenderResult> {
  const node = await api.tex2svgPromise(source, { display, em: metrics.em, ex: metrics.ex, containerWidth: metrics.containerWidth, scale: metrics.scale, family: metrics.family });
  try {
    const error = node.querySelector('[data-mml-node="merror"]');
    if (error) return { error: withDetail('MATH_SYNTAX', error.getAttribute('data-mjx-error') ?? error.textContent ?? '') };
    if (!node.querySelector('svg')) return { error: 'MATH_PARSE_FAILED' };
    return { html: cleanRenderHtml(node.outerHTML) };
  } finally { node.remove(); }
}

// ── 公式线程────────────────────────────────────────
// 排版在同源后台线程里做，主线程只量度量与未知文字的宽度；线程不可用 / 超时 / 出错时回落上面这条主线程路径。
// 主线程路径保持原样，是唯一的回落实现——任何情况下公式都能出来。

let measurements: MeasurementTable | undefined;
let mathClient: MathWorkerClient | undefined;
let mathWorkerEnabled = true;

/** 页面一侧的度量与宽度表：量法用主线程 MathJax 自己的（与页面直出同一把尺）。 */
function mathMeasurements(): MeasurementTable {
  measurements ??= new MeasurementTable({ load: loadMath }); return measurements;
}

function mathWorker(): MathWorkerClient {
  mathClient ??= new MathWorkerClient({
    measurements: mathMeasurements(),
    // 回落不经队列：此刻就在公式队列的任务里，再排队会等自己。整批从开头排，已由线程交付的条目由客户端保留
    fallback: items => renderMathOnMainThread(items as readonly RenderBlock[]),
    sanitize: cleanRenderHtml,
  }); return mathClient;
}

/** 缓存键里的度量版本（字号 / 栏宽变了结果就不同）与排版路径（线程 / 主线程）：两种路径的结果在门禁里要能各自取到。还没量过时版本为 0。 */
const mathCacheTag = (): string => `${measurements?.signature() ?? environmentSignature()}|${mathWorkerEnabled ? 'w' : 'm'}`;

/** 总开关（对比与排障用）：关闭后公式一律走主线程。 */
export function setMathWorkerEnabled(enabled: boolean): void {
  mathWorkerEnabled = enabled;
  if (!enabled) mathClient?.reset();
}

/** 公式线程的运行统计（门禁与测试用）；线程还没用过时为 null。 */
export function mathWorkerStatistics(): MathWorkerStats | null { return mathClient?.statistics() ?? null; }
/** 最近的协议事件（排障用）。 */
export function mathWorkerTrace(): string[] { return mathClient?.debugTrace() ?? []; }

/** 排障：公式缓存在途项（键的前 80 个字符）、线程在途请求数、已学到的文字宽度表。 */
export function __mathDebugState(): { cache: number; pending: string[]; jobs: number; inflight: number; texts: Record<string, number> } {
  return { cache: cache.size, pending: [...pending.keys()].map(key => key.slice(0, 80)), jobs: mathClient ? (mathClient as unknown as { jobs: Map<number, unknown> }).jobs.size : 0, inflight: mathClient ? (mathClient as unknown as { inflight: Map<string, unknown> }).inflight.size : 0,
    texts: measurements ? measurements.debugTexts() : {} };
}

/** 上一次 renderMath 是否在主线程排版（回落）：公式队列据此决定要不要让出一帧——线程排出时主线程没干活，不必让。 */
let lastMathOnMainThread = false;

async function renderMath(blocks: readonly RenderBlock[], deliver?: (index: number, result: RenderResult) => void): Promise<RenderResult[]> {
  const items: MathItem[] = blocks.map(block => ({ source: block.source, display: block.display }));
  const client = mathWorkerEnabled ? mathWorker() : undefined;
  if (client?.available) { lastMathOnMainThread = false; return client.render(items, deliver as ((index: number, result: MathResult) => void) | undefined) as Promise<RenderResult[]>; }
  lastMathOnMainThread = true;
  return renderMathOnMainThread(blocks, deliver);
}

const MERMAID_DANGEROUS_TAG = 'a|animate|animatemotion|audio|base|body|embed|feimage|foreignobject|form|frame|frameset|head|html|iframe|image|img|input|link|marquee|math|meta|object|portal|script|set|source|style|svg|template|textarea|title|use|video|xmp';
const MERMAID_SAFE_GENERIC_RE = new RegExp(`(?<=[A-Za-z0-9_])<(?!\\/?(?:${MERMAID_DANGEROUS_TAG})\\b)[A-Za-z][A-Za-z0-9_,\\s?]*>`, 'gi');

export function diagramSourceError(source: string): string | null {
  // 文档配置（%%{...}%% 或含非 title 键的 YAML 头）与图标/图片/点击回调可在生成 SVG 前触发资源加载或脚本，必须在进入库前拒绝。
  let body = source;
  const frontMatter = /^\s*---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(body);
  if (frontMatter) {
    const yamlLines = (frontMatter[1] ?? '').split(/\r?\n/).map(line => line.trim()).filter(line => line && !line.startsWith('#'));
    // 仅放行纯 title 声明（不含 config / theme / security / icon / url / HTML 标签），其余 YAML 前置配置一律拒绝。
    if (!yamlLines.length || yamlLines.some(line => !/^title\s*:\s*[^<>]*$/i.test(line))) return 'MERMAID_UNSUPPORTED';
    body = body.slice(frontMatter[0].length);
  } else if (/^\s*---(?:\r?\n|$)/.test(body)) {
    return 'MERMAID_UNSUPPORTED';
  }
  if (/%%\s*\{|^\s*click\s|\b(?:img|icon)\s*:|!\[[^\]]*\]\s*\(|(?:javascript|vbscript)\s*:/im.test(body))
    return 'MERMAID_UNSUPPORTED';
  // 放行 Mermaid 合法换行 <br>/<br/>、UML 构造型 <<interface>> 以及无属性且非 HTML/SVG 危险标签的泛型 List<String>；
  // 其余任何 HTML/SVG 标签或注释仍严格拒绝。
  const scrubbed = body
    .replace(/<br\s*\/?>/gi, ' ')
    .replace(/<<[A-Za-z][\w\s-]*>>/g, ' ')
    .replace(MERMAID_SAFE_GENERIC_RE, ' ');
  if (/<[!/]?[a-z]/im.test(scrubbed)) return 'MERMAID_UNSUPPORTED';
  return null;
}

async function renderDiagram(source: string, dark: boolean): Promise<RenderResult[]> {
  const invalid = diagramSourceError(source); if (invalid) return [{ error: invalid }];
  const mermaid = await loadMermaid();
  mermaid.initialize({ startOnLoad: false, securityLevel: 'strict', theme: dark ? 'dark' : 'default',
    htmlLabels: false, flowchart: { htmlLabels: false }, suppressErrorRendering: true,
    maxTextSize: 256 * 1024, maxEdges: 2000,
    secure: ['secure', 'securityLevel', 'startOnLoad', 'maxTextSize', 'maxEdges', 'htmlLabels', 'flowchart', 'theme', 'themeCSS'] });
  const stage = document.createElement('div'); stage.className = 'md-render-stage'; document.body.append(stage);
  try {
    // 语法错误是确定结果：按结果返回（而不是抛出），memo 才会缓存它；否则坏图表每次重新挂载
    // 都要在主线程再空转一帧并失败地解析一遍。库没加载成功仍然往上抛（那才是瞬态故障）
    let svg: string;
    try {
      ({ svg } = await mermaid.render(`ZiEdit-diagram-${++nextId}`, source, stage));
    } catch (error) {
      return [{ error: errorText(error) }];
    }
    // 保留库生成的安全样式，先过滤外部 url，再作为独立样式表随 SVG 保存。
    const template = document.createElement('template'); template.innerHTML = svg;
    const styles = [...template.content.querySelectorAll('style')].map(style => style.textContent ?? '').join('\n');
    const safeStyles = unsafeCss(styles) ? '' : styles;
    const clean = cleanRenderHtml(svg);
    const result = document.createElement('template'); result.innerHTML = clean;
    if (safeStyles) { const style = document.createElementNS('http://www.w3.org/2000/svg', 'style'); style.textContent = safeStyles;
      result.content.querySelector('svg')?.prepend(style); }
    return [{ html: result.innerHTML }];
  } finally { stage.remove(); }
}

/** 三面共享的渲染上下文：整篇公式摘要与跨公式特征按块表引用世代缓存（引用索引换代极少，
 * 指纹门控），块表本身懒物化——仅真正发起整批渲染时才按映射重排一次。
 * 摘要不含位置：正文键入只移动偏移不改变公式内容，件相等与挂载签名均按世代凭据比较。 */
export interface RenderContext {
  /** `[[source, display], ...]` 的 JSON 文本：挂载签名与件相等比较共用的世代凭据。 */
  readonly mathDigest: string;
  /** 块表是否含跨公式状态特征（编号/引用/宏）。 */
  readonly mathBatch: boolean;
  /** 物化映射后的上下文块表：每实例至多一次，重复消费共享同一数组。 */
  readonly resolve: () => readonly RenderBlock[];
}
const contextGenerations = new WeakMap<readonly RenderBlock[], { digest: string; batch: boolean }>();
/** 渲染上下文热路径观测（测试断言用）：摘要世代计算数 / 块表物化数。 */
const renderContextCounters = { digestComputations: 0, materializations: 0 };

export function createRenderContext(blocks: readonly RenderBlock[], mapPos: (position: number) => number = position => position): RenderContext {
  let generation = contextGenerations.get(blocks);
  if (!generation) {
    const math = blocks.filter(item => item.kind === 'math');
    generation = { digest: JSON.stringify(math.map(item => [item.source, item.display])),
      batch: math.some(item => MATH_BATCH_FEATURE.test(item.source)) };
    contextGenerations.set(blocks, generation);
    renderContextCounters.digestComputations++;
  }
  let materialized: readonly RenderBlock[] | undefined;
  return {
    mathDigest: generation.digest,
    mathBatch: generation.batch,
    resolve: () => {
      if (!materialized) {
        renderContextCounters.materializations++;
        materialized = blocks.map(item => ({ ...item, from: mapPos(item.from), to: mapPos(item.to) }));
      }
      return materialized;
    },
  };
}

/** 已有确定结果的同步查询（不发起渲染、不物化整批块表）：滚动经过已渲染过的公式/图表时
 *  直接出图，不再先退回源码加载态再换回（高度两次跳变）。整批语义的公式不走此路径。 */
export function cachedRender(block: RenderBlock, context: RenderContext, dark: boolean): RenderResult | undefined {
  if (block.source.length > 256 * 1024) return undefined;
  const key = block.kind === 'mermaid' ? JSON.stringify(['mermaid', dark, block.source])
    : !context.mathBatch && !MATH_BATCH_FEATURE.test(block.source) ? JSON.stringify(['math', block.source, block.display, mathCacheTag()]) : null;
  // 缓存里只有确定结果（成功或语法错误）；瞬时失败不入缓存（见 memo），可放心同步交付。
  const hit = key ? cache.get(key) : undefined;
  if (!key || !hit?.results[0]) return undefined;
  cache.delete(key); cache.set(key, hit);
  return hit.results[0];
}

/** 三面共享请求；公式键包含整篇公式顺序，普通正文修改不会重新计算编号。 */
export function requestRender(block: RenderBlock, context: RenderContext, dark: boolean): Promise<RenderResult> {
  return requestRenderOn(readingPipeline, block, context, dark);
}

/** 导出专用请求：走独立队列，不占住阅读面的公式 / 图表队列。 */
export function requestExportRender(block: RenderBlock, context: RenderContext, dark: boolean): Promise<RenderResult> {
  return requestRenderOn(exportPipeline, block, context, dark);
}

function requestRenderOn(pipeline: RenderPipeline, block: RenderBlock, context: RenderContext, dark: boolean): Promise<RenderResult> {
  if (block.source.length > 256 * 1024) return Promise.resolve({ error: 'RENDER_SOURCE_TOO_LARGE' });
  if (block.kind === 'mermaid') {
    const key = JSON.stringify(['mermaid', dark, block.source]);
    // 图表留在主线程排版：一次只排一张；开排前等一个没有待处理输入的空闲帧（用户正在滚轮 / 敲键时让路），
    // 排完再让一帧给下一张——几十张图的文档里不会连成一条长任务。
    return memo(key, () => enqueue(pipeline.diagram,
      () => yieldIdle().then(() => renderDiagram(block.source, dark)), () => yieldIdle()))
      .then(results => results[0]);
  }
  // 无跨公式状态（编号/引用/宏）时逐块渲染：特征按世代缓存加当前块即时检测，不为探测物化整表；
  // 块装饰按视口挂载，队列里只有可见公式，不存在整篇积压。含跨公式状态时保持整批语义
  // （键含整篇公式顺序，编号一致），此时才物化块表。
  if (!context.mathBatch && !MATH_BATCH_FEATURE.test(block.source)) {
    const single = JSON.stringify(['math', block.source, block.display, mathCacheTag()]);
    return memo(single, () => enqueue(pipeline.math, () => renderMath([block]), () => {
      // 队尾空闲让出——单块路径整链微任务连续推进（slots≤MATH_SLICE 无内部让出），
      // 数千公式的水合队列把主线程占满数分钟；每任务间让一次输入/帧机会。
      // 线程排出时主线程没干活，不让：一帧一条公式的速度赶不上换窗，离开窗口的块等不到出图（真机：留块 1.5 秒内只出了几十条）。
      const idle = lastMathOnMainThread; lastMathOnMainThread = false; return idle ? yieldIdle() : Promise.resolve();
    })).then(results => results[0] ?? { error: 'RENDER_EMPTY_RESULT' });
  }
  const math = context.resolve().filter(item => item.kind === 'math');
  let index = math.findIndex(item => item.from === block.from && item.to === block.to);
  if (index < 0) {
    // 编辑中的公式与索引映射范围不一致时，按包含关系换掉旧条目，避免整批键里出现重复公式。
    const containing = math.findIndex(item => item.from <= block.from && item.to >= block.to);
    if (containing >= 0) { math[containing] = block; index = containing; }
    else { math.push(block); math.sort((a, b) => a.from - b.from); index = math.indexOf(block); }
  }
  else math[index] = block;
  const key = JSON.stringify(['math', math.map(item => [item.source, item.display]), mathCacheTag()]);
  return memoMath(pipeline, key, math, index);
}

function memoMath(pipeline: RenderPipeline, key: string, math: readonly RenderBlock[], index: number): Promise<RenderResult> {
  const hit = cache.get(key);
  if (hit) { cache.delete(key); cache.set(key, hit); return Promise.resolve(hit.results[index] ?? hit.results[0]); }
  let job = pipeline.mathJobs.get(key);
  if (!job) {
    const resolves: Array<(result: RenderResult) => void> = [];
    job = math.map(() => new Promise<RenderResult>(resolve => { resolves.push(resolve); }));
    pipeline.mathJobs.set(key, job);
    let transient = false;
    const task = pipeline.math.tail
      .then(() => renderMath(math, (i, result) => resolves[i]?.(result)))
      .catch((error): RenderResult[] => { transient = true; return math.map(() => ({ error: errorText(error) })); })
      .then(results => {
        // 整批结束后未交付的槽位（异常中断）兜底交付，缓存沿用统一上限策略；瞬时失败不入缓存。
        results.forEach((result, i) => { resolves[i]?.(result); });
        if (transient) { pipeline.mathJobs.delete(key); return; }
        const bytes = 2 * (key.length + results.reduce((size, result) => size + (result.html?.length ?? result.error?.length ?? 0), 0));
        if (bytes <= CACHE_BYTES) {
          cacheResults(key, results, bytes);
        }
        pipeline.mathJobs.delete(key);
      });
    advanceQueue(pipeline.math, task.then(() => {}, () => {}).then(() => yieldIdle())); // 队尾空闲让出（同单块路径）
  }
  return job[index];
}

/** 渲染库就绪后单个挂载的等待上限（超时仅提示，结果迟到仍会替换）。 */
const RENDER_TIMEOUT_MS = 10_000;

/** 挂载身份：决定已渲染的目标能否原样复用。无跨公式状态时公式只依赖自身源码——
 *  签名不能恒含整篇公式摘要，否则改任一公式会让整屏公式退回源码再重渲（闪烁）；整篇摘要只在整批语义下参与。 */
export function renderMountKey(block: RenderBlock, context: RenderContext): string {
  const batch = block.kind === 'math' && (context.mathBatch || MATH_BATCH_FEATURE.test(block.source));
  return JSON.stringify([block.kind, block.source, block.display, batch ? context.mathDigest : null]);
}

/** 已渲染块的实测高度（按挂载身份 + 正文字号）：CM6 估计离屏块高度、滚动期占位、加载期预留都用它，
 *  使「估计→实件」换件时高度不变；只记实测值，不猜。图表没有同内容的记录时借同类图表的平均出图高度
 *  （与视口窗口的估算同一把尺，见 pm/window/height-memory 的 renderedKindHeight）。 */
const renderHeights = new Map<string, number>();
const RENDER_HEIGHT_ENTRIES = 2048;
const heightKey = (block: RenderBlock, context: RenderContext): string =>
  `${renderMountKey(block, context)}|${document.documentElement.style.getPropertyValue('--md-fs-pm')}`;
export function rememberedRenderHeight(block: RenderBlock, context: RenderContext): number | undefined {
  if (!block.display) return undefined;
  return renderHeights.get(heightKey(block, context)) ?? (block.kind === 'mermaid' ? renderedKindHeight('mermaid') : undefined);
}
export function rememberRenderHeight(block: RenderBlock, context: RenderContext, height: number): void {
  if (!block.display || !(height > 0)) return;
  const key = heightKey(block, context);
  renderHeights.delete(key); renderHeights.set(key, height);
  if (renderHeights.size > RENDER_HEIGHT_ENTRIES) evictOldest(renderHeights);
  if (block.kind === 'mermaid') noteRenderedKindHeight('mermaid', height);
}

const mounted = new WeakMap<HTMLElement, object>();
const renderSignatures = new WeakMap<HTMLElement, string>();
const themeMounts = new WeakMap<HTMLElement, { refresh(dark: boolean): void }>();
const themeListeners = new Set<(dark: boolean) => void>();
let activeThemeMountCount = 0;
let themeObserver: MutationObserver | undefined;

function ensureThemeObserver(): void {
  if (themeObserver || typeof MutationObserver === 'undefined') return;
  const root = document.documentElement;
  if (!root) return;
  themeObserver = new MutationObserver(() => {
    const dark = root.dataset.tone === 'dark';
    if (activeThemeMountCount > 0) {
      document.querySelectorAll<HTMLElement>('.md-render-target[data-render-kind="mermaid"]').forEach(target => {
        themeMounts.get(target)?.refresh(dark);
      });
    }
    for (const listener of [...themeListeners]) listener(dark);
  });
  themeObserver.observe(root, { attributes: true, attributeFilter: ['data-tone'] });
}

function releaseThemeObserverIfIdle(): void {
  if (themeListeners.size === 0 && activeThemeMountCount === 0 && themeObserver) {
    themeObserver.disconnect();
    themeObserver = undefined;
  }
}

/**
 * 进程级单一主题变更订阅：所有公式/图表渲染节点共享同一个挂在 document.documentElement 上的 MutationObserver。
 * 当全部订阅者退订后自动 disconnect 释放观察器实例。
 */
export function onThemeToneChange(listener: (dark: boolean) => void): () => void {
  themeListeners.add(listener);
  ensureThemeObserver();
  let active = true;
  return () => {
    if (!active) return;
    active = false;
    themeListeners.delete(listener);
    releaseThemeObserverIfIdle();
  };
}

/** 成功产物上屏（Mermaid 副本需独立 ID）：异步交付与缓存同步出图共用。 */
export function applyRenderHtml(target: HTMLElement, block: RenderBlock, html: string): void {
  target.innerHTML = html; target.dataset.renderState = 'ready';
  if (block.kind !== 'mermaid') return;
  // 同图可在文档中重复出现；缓存副本必须拥有独立的 marker、样式与可访问名称 ID。
  const ids = new Map<string, string>();
  const prefix = `ZiEdit-copy-${++nextId}-`;
  for (const element of target.querySelectorAll('[id]')) { const id = element.id; ids.set(id, prefix + id); element.id = prefix + id; }
  const fragment = (value: string): string => value.replace(/#([\w:.-]+)/g, (match, id: string) => ids.has(id) ? `#${ids.get(id)}` : match);
  for (const element of target.querySelectorAll('*')) {
    for (const attr of [...element.attributes]) if (attr.name !== 'id') element.setAttribute(attr.name,
      attr.name === 'aria-labelledby' || attr.name === 'aria-describedby'
        ? attr.value.split(/\s+/).map(id => ids.get(id) ?? id).join(' ') : fragment(attr.value));
    if (element.tagName.toLowerCase() === 'style') element.textContent = fragment(element.textContent ?? '');
  }
}

/** 只替换独立派生节点，调用方负责版本/位置/生命周期与组合输入守卫。 */
export function mountRender(target: HTMLElement, block: RenderBlock, context: RenderContext, dark: boolean,
  current: () => boolean = () => true, updated?: (heightDelta?: number) => void, hold: () => boolean = () => false,
  busy: () => boolean = () => false): () => void {
  activeThemeMountCount += 1;
  ensureThemeObserver();
  let tone = dark;
  let cancel = mountAtTheme(target, block, context, tone, current, updated, hold, busy);
  const subscription = { refresh(next: boolean): void {
    if (tone === next || !current()) return;
    tone = next; cancel(); cancel = mountAtTheme(target, block, context, tone, current, updated, hold, busy);
  } };
  themeMounts.set(target, subscription);
  let disposed = false;
  return () => {
    if (disposed) return;
    disposed = true;
    if (themeMounts.get(target) === subscription) themeMounts.delete(target);
    cancel();
    activeThemeMountCount = Math.max(0, activeThemeMountCount - 1);
    releaseThemeObserverIfIdle();
  };
}

function mountAtTheme(target: HTMLElement, block: RenderBlock, context: RenderContext, dark: boolean,
  current: () => boolean, updated: ((heightDelta?: number) => void) | undefined, hold: () => boolean, busy: () => boolean): () => void {
  const version = {}; mounted.set(target, version);
  const signature = renderMountKey(block, context) + (dark ? '|dark' : '|light');
  if (renderSignatures.get(target) === signature && target.dataset.renderState === 'ready') {
    target.dataset.renderDone = '1'; // 真机门禁的「水合平台」等待位（缓存复用即视为已完成）
    return () => { if (mounted.get(target) === version) mounted.delete(target); };
  }
  renderSignatures.set(target, signature);
  const source = document.createElement('code'); source.textContent = block.source;
  target.classList.add('md-render-target');
  target.dataset.renderKind = block.kind;
  target.dataset.renderDisplay = block.display ? '1' : '0';
  const ready = cachedRender(block, context, dark);
  if (ready) {
    if (ready.html !== undefined) applyRenderHtml(target, block, ready.html);
    else {
      const message = document.createElement('span'); message.className = 'md-render-error';
      message.textContent = renderErrorText(block.kind === 'math' ? 'math' : 'diagram', ready.error);
      target.replaceChildren(source, message); target.dataset.renderState = 'error';
    }
    target.dataset.renderDone = '1';
    updated?.();
    return () => { if (mounted.get(target) === version) mounted.delete(target); };
  }
  target.replaceChildren(source); target.dataset.renderState = 'loading';
  delete target.dataset.renderDone;
  updated?.();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let settled = false;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  let deliveryFrame = 0;
  const live = (): boolean => mounted.get(target) === version && current();
  const showError = (error: string): void => {
    const message = document.createElement('span'); message.className = 'md-render-error';
    message.textContent = renderErrorText(block.kind === 'math' ? 'math' : 'diagram', error);
    target.replaceChildren(source, message); target.dataset.renderState = 'error';
  };
  const deliver = (result: RenderResult): void => {
    if (settled || !live()) return;
    if (hold()) { timer = setTimeout(() => scheduleDelivery(result), 30); return; }
    settled = true;
    clearTimeout(timeout);
    // 同步捕获出图前后高度差并传宿主——宿主在同任务内补偿滚动，
    // 不产生中间渲染帧（停稳门禁逐帧采样，经 requestMeasure 延后会录到瞬态漂移）。
    const before = target.getBoundingClientRect().height;
    if (result.error !== undefined) {
      showError(result.error);
    } else {
      applyRenderHtml(target, block, result.html);
    }
    const delta = target.getBoundingClientRect().height - before;
    target.dataset.renderDone = '1'; // 成功/失败均视为水合完成（平台判据只看完成，不看成败）
    updated?.(delta);
  };
  const scheduleDelivery = (result: RenderResult): void => {
    if (!live()) return;
    // 库排版与 DOM 交付/锚定各占一个任务；相同请求的多个目标也不得在
    // 一条 Promise 链里连续写布局。真正提交时仍检查世代、输入与组合状态。
    deliveryFrame = requestIrFrame(() => { deliveryFrame = 0; deliver(result); }, true);
  };
  // busy：宿主正在被用户连续滚动——排版（MathJax 单次可达数十毫秒）推迟到停手，滚动中不出长帧；
  // 加载态已按估计高度预留，推迟不改变布局。
  const start = (): void => {
    if (!live()) return;
    if (busy()) { timer = setTimeout(start, 120); return; }
    void requestRender(block, context, dark).then(scheduleDelivery, error => scheduleDelivery({ error: errorText(error) }));
    // 超时只从渲染库就绪后计时（库冷加载在 WebView2 可达 10s+，不能挂载即计时，否则排队公式全部误报超时）；
    // 超时只是提示，不终结挂载——迟到的结果照常替换提示。
    void libraryReady(block.kind).then(() => {
      if (settled || !live()) return;
      timeout = setTimeout(() => {
        if (settled || !live()) return;
        showError('RENDER_TIMEOUT');
        target.dataset.renderDone = '1';
        updated?.();
      }, RENDER_TIMEOUT_MS);
    }, () => {});
  };
  timer = setTimeout(start, 80);
  return () => { clearTimeout(timer); clearTimeout(timeout); cancelIrFrame(deliveryFrame); if (mounted.get(target) === version) mounted.delete(target); };
}
