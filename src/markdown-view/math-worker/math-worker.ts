// markdown-view/math-worker/math-worker —— 公式排版线程入口。
//
// 同源 classic Worker：不使用顶层 import / export（开发服务器与安装包都按 classic Worker 执行）。
// 只用 importScripts 加载随包的 MathJax 4.1.3 组件——内置组件加上游自带的「无 DOM 适配器」——路径全部写死在这里，
// 不接受文档或页面提供的任何脚本地址；字体文件由 MathJax 的加载器按包名解析，经这里给它的 require() 同步加载，
// 同样只认 /renderers/ 下随包资源的路径。
//
// 线程里没有页面：度量（字号、x 高、容器宽、缩放）与「未知文字宽度表」由页面量好随请求送来（§4）。
// 排版遇到表里没有的文字（\text{中文}、表情等要按真实字体量宽度的字符）就回 needs-measure，绝不拿估算值交付结果。
//
// 协议（§2）：页面 → 线程 { id, items: [{ source, display }], metrics: { version, em, ex, containerWidth, scale, family, texts }, reset, skip, seeds }
//                 seeds: [{ source, display }] 只随 reset 带上——整批里定义文档状态的条目（整批顺序），见下方「前向引用」
//       线程 → 页面 { id: 0, status: 'ready', initMs }                     线程起来了
//                 { id, status: 'item', index, svg | error, ms }           逐条交付，顺序与 items 一致
//                 { id, status: 'done' }                                   本批排完
//                 { id, status: 'needs-measure', index, texts: [{ text, variant }] }   从 index 起作废，页面量完宽度再发
//                 { id: 0 | id, status: 'fatal', error }                   线程起不来 / 崩了 / 请求不合法：页面回落主线程
// 整批语义（编号 / 引用 / 宏）靠 reset + 按顺序排版保证：同一次 reset 之后的请求沿用线程里的文档状态（跨请求续排）。
// 前向引用（引用出现在被引公式之前）：引用只认排版时已经登记的标签，排到它时后文的标签还没定义，会显示成问号。
// 所以带 seeds 的 reset 先预排这些状态条目（\label / \tag / AMS 编号环境 / 宏定义）拿到完整标签表，再从头排整批并把标签表带进去。
// 报缺的那一条已经用占位宽度排过一遍，它的 \label、\def 已经记进文档状态：补量后不能原地续排（\label 会报重复定义），
// 页面改为从整批开头重放——带 reset，前文经 skip 只重排不交付。
type MathMetrics = { em: number; ex: number; containerWidth: number; scale: number; family: string };
type Metrics = { version: number; inline: MathMetrics; display: MathMetrics; texts: Record<string, number> };
type Item = { source: string; display: boolean };
type RenderRequest = { id: number; items: Item[]; metrics: Metrics; reset: boolean; skip?: number; seeds?: Item[] };
/** 引擎的编号 / 标签状态：随包引擎 4.1.3 把它挂在 tex 输入器的 parseOptions 上。结构对不上（换了引擎）就不预排，退回只认后向引用。 */
interface TagState { tags: { allLabels: Record<string, unknown> }; options: { ignoreDuplicateLabels?: boolean } }

interface MathAdaptor {
  textContent(node: unknown): string | null;
  getAttribute(node: unknown, name: string): string | null;
  kind(node: object): string;
  childNodes(node: object): readonly unknown[];
  outerHTML(node: unknown): string;
}
interface MathOutput {
  unknownCache?: Map<unknown, unknown>;
  measureText(text: string, variant?: string): MeasureBox;
  measureTextNode(node: unknown): MeasureBox;
}
interface MathJaxLike {
  texReset(): void;
  tex2svgPromise(source: string, metrics?: object): Promise<unknown>;
  startup: { promise: Promise<void>; adaptor: MathAdaptor; document: { outputJax: MathOutput; inputJax?: Array<{ parseOptions?: { tags?: { allLabels?: unknown }; options?: { ignoreDuplicateLabels?: boolean } } }> } };
}
interface MeasureBox { w: number; h: number; d: number }

// classic Worker 的全局：没有类型库，按用到的几个成员声明
declare function importScripts(...urls: string[]): void;
const root = globalThis as unknown as { MathJax?: unknown; onmessage: ((event: MessageEvent<RenderRequest>) => void) | null; onerror: ((event: unknown) => void) | null; postMessage(message: unknown): void };
const BASE = '/renderers/mathjax', FONTS = '/renderers/font';
/** 单条公式源码上限，与页面主线程路径一致。 */
const MAX_SOURCE = 256 * 1024;
/** 与页面主线程同一套配置（render-service.ts loadMath）：同版本、同组件、同宏包，输出才有可比性。 */
const PACKAGES = ['base', 'ams', 'newcommand', 'configmacros', 'textmacros', 'begingroup'];
const ALLOWED = /^\/renderers\/(?:mathjax|font)\/[\w/.-]+\.js$/;

/** 宽度表（variant + 文字 → em 宽）与本次请求里表中没有的文字。 */
let widths: Record<string, number> = Object.create(null);
let missing = new Set<string>();
const keyOf = (text: string, variant: string): string => `${variant}\u0000${text}`;
const post = (message: unknown): void => { root.postMessage(message); };

/** 只认随包资源的同源路径：文档里的内容永远到不了这里，字体文件名由 MathJax 自己拼出来。 */
function loadMathAsset(url: string): void {
  if (url.includes('..') || !ALLOWED.test(url)) throw new Error(`MATH_ASSET_FORBIDDEN: ${url.slice(0, 120)}`);
  importScripts(url);
}

root.MathJax = {
  loader: { paths: { mathjax: BASE, 'mathjax-stix2': FONTS },
    load: ['input/tex-base', '[tex]/ams', '[tex]/newcommand', '[tex]/configmacros', '[tex]/textmacros', '[tex]/begingroup',
      'output/svg', 'adaptors/liteDOM'], require: loadMathAsset },
  startup: { typeset: false, adaptor: 'liteAdaptor' },
  tex: { packages: PACKAGES, tags: 'ams', inlineMath: [['\\(', '\\)']], displayMath: [['\\[', '\\]']], maxBuffer: 256 * 1024 },
  output: { font: 'mathjax-stix2', fontPath: FONTS },
  svg: { fontCache: 'none', dynamicPrefix: FONTS + '/svg/dynamic' },
};

let api: MathJaxLike;
const startedAt = performance.now();
const ready: Promise<number> = new Promise<void>((resolve, reject) => {
  try { importScripts(BASE + '/startup.js'); }
  catch (error) { reject(error); return; }
  api = root.MathJax as MathJaxLike;
  // 加载器在启动中途加载其余组件（含适配器）；适配器只在无 window 的环境里登记，线程正是这种环境
  api.startup.promise.then(() => resolve(), (error: unknown) => reject(error));
}).then(() => {
  const jax = api.startup.document.outputJax;
  // 文字宽度查表：未知文字（\text{} 里的中文、不在字体里的字符）由页面用真实字体量好送来。
  // 表里没有的记下来回 needs-measure；这里的占位值只用于把这一条排完丢掉，不会交付。
  const measure = (text: string, variant: string): MeasureBox => {
    const width = widths[keyOf(text, variant)];
    if (width === undefined) { missing.add(keyOf(text, variant)); return { w: 1, h: 0.75, d: 0.2 }; }
    return { w: width, h: 0.75, d: 0.2 };
  };
  jax.measureText = (text: string, variant = 'normal') => measure(text, variant);
  // 直接量文字节点的地方（\text{} 走这里）：内容在表里就查表，否则同样记缺
  jax.measureTextNode = (node: unknown) => {
    const adaptor = api.startup.adaptor;
    const text: string = adaptor ? String(adaptor.textContent(node) ?? '') : '';
    if (text) return measure(text, String(adaptor.getAttribute(node, 'data-variant') ?? 'normal'));
    return { w: 0, h: 0.75, d: 0.2 };
  };
  return performance.now() - startedAt;
});

ready.then(initMs => post({ id: 0, status: 'ready', initMs: Math.round(initMs * 10) / 10 }),
  (error: unknown) => post({ id: 0, status: 'fatal', error: String((error as { message?: string } | undefined)?.message ?? error).slice(0, 500) }));

/** 行间公式带 \label 而没有自己的编号写法：按 equation 环境排版，引擎才给它自动编号、标签才有号可引——引擎对 $$…$$ 一律不编号，
 *  这样的 \label 登记下来是问号，\eqref 解析不了。带 \tag、\notag / \nonumber 或已是环境的保持原样。与页面侧 priming.ts 是同一份规则。 */
const numbered = (item: Item): string => item.display && /\\label\s*\{/.test(item.source) && !/\\(?:tag\b|notag\b|nonumber\b|begin\b|end\b)/.test(item.source)
  ? `\\begin{equation}${item.source}\\end{equation}` : item.source;
const itemKey = (item: Item): string => JSON.stringify([item.source, item.display]);
const duplicateLabel = (result: { error?: string }): string | undefined => /^MATH_SYNTAX: Label '.*' multiply defined$/.exec(result.error ?? '')?.[0];

/** 排一条：源码直接交给 TeX 输入器，行间 / 行内由 display 指定（与页面主线程按定界符解析出的数学项等价），
 *  度量用页面量好的那一组（行内与行间各一组：行间按容器宽断行，行内不断）。 */
async function convert(item: Item, metrics: Metrics): Promise<{ svg?: string; error?: string }> {
  const adaptor = api.startup.adaptor;
  const set = item.display ? metrics.display : metrics.inline;
  const node = await api.tex2svgPromise(numbered(item), { display: item.display, em: set.em, ex: set.ex, containerWidth: set.containerWidth, scale: set.scale, family: set.family });
  if (!node) return { error: 'MATH_PARSE_FAILED' };
  // 适配器没有按属性取元素的方法：自己走一遍树（文字与注释节点没有子节点）
  const kinds: string[] = [];
  let merror: object | null = null;
  const walk = (current: unknown): void => {
    if (!current || typeof current !== 'object') return;
    const kind = String(adaptor.kind(current) ?? '');
    if (kind === '#text' || kind === '#comment') return;
    kinds.push(kind);
    if (!merror && adaptor.getAttribute(current, 'data-mml-node') === 'merror') merror = current;
    for (const child of adaptor.childNodes(current) ?? []) walk(child);
  };
  walk(node);
  // 语法错误：MathJax 在输出里放 merror 节点（与页面主线程路径同一判据）
  if (merror) {
    const detail = adaptor.getAttribute(merror, 'data-mjx-error') ?? adaptor.textContent(merror) ?? '';
    return { error: detail ? `MATH_SYNTAX: ${detail}` : 'MATH_SYNTAX' };
  }
  if (missing.size) return {};
  if (!kinds.includes('svg')) return { error: 'MATH_PARSE_FAILED' };
  return { svg: String(adaptor.outerHTML(node)) };
}

function tagState(): TagState | null {
  const parse = api.startup.document.inputJax?.[0]?.parseOptions;
  return parse?.tags?.allLabels && parse.options ? { tags: parse.tags as { allLabels: Record<string, unknown> }, options: parse.options } : null;
}

/** 上一次预排：状态条目没变（补量重放、同批再排）时直接复用标签表，不重复预排。 */
let priming: { key: string; labels: Record<string, unknown>; duplicates: Array<{ key: string; nth: number; error: string }> } | null = null;
/** 自上次 reset 起每条源码出现过几次：重复标签按「第几次出现」认，同文的两条只报后一条。 */
let seen = new Map<string, number>();

/** 预排状态条目，再把整份标签表带进重排后的文档状态。 */
async function prime(seeds: Item[], metrics: Metrics, state: TagState): Promise<void> {
  const key = JSON.stringify(seeds.map(itemKey));
  if (priming?.key !== key) {
    const occurrences = new Map<string, number>();
    const duplicates: Array<{ key: string; nth: number; error: string }> = [];
    for (const seed of seeds) {
      const source = itemKey(seed);
      const nth = (occurrences.get(source) ?? 0) + 1; occurrences.set(source, nth);
      missing = new Set<string>();
      // 占位宽度排一遍，产物丢弃：这里只要标签与编号
      const duplicate = duplicateLabel(await convert(seed, metrics));
      if (duplicate) duplicates.push({ key: source, nth, error: duplicate });
    }
    priming = { key, labels: { ...state.tags.allLabels }, duplicates };
  }
  api.texReset(); await api.tex2svgPromise('\\begingroupSandbox');
  if (api.startup.document.outputJax.unknownCache) api.startup.document.outputJax.unknownCache = new Map();
  // 标签表整份带进来，后文定义的标签在它之前的引用里已经可解析。带进来的标签会让整批里的 \label 都像重复定义，这一遍关掉这项检查；
  // 真正的重复标签按预排结果照旧报出（见 typeset 里的 duplicate）
  state.options.ignoreDuplicateLabels = true;
  Object.assign(state.tags.allLabels, priming.labels);
}

/** 待排的请求与「是否有一条在排」。宽度表、缺文字集合与 MathJax 文档状态都是模块级的：上一条请求的链还在 await
 *  （动态字体加载等会跨宏任务）时下一条就开工，两边会互相改写同一份状态。所以排完一条再取下一条——
 *  页面侧按 id 对应应答，哪条先回都不影响。 */
const queue: RenderRequest[] = [];
let busy = false;

async function typeset(request: RenderRequest): Promise<void> {
  const metrics = request.metrics;
  const reply = (message: Record<string, unknown>): void => post({ id: request.id, ...message });
  try {
    await ready;
    // 宽度表随请求整表换新：页面每量到新文字就递增版本号，整表送来。
    // 输出器自己带一层「未知文字」缓存（measureTextNodeWithCache）：报缺那次留下的占位值若不清掉，
    // 补量后排出来的还是占位的宽（真机：\text{速度 } = … 的宽 4.49ex → 0.49ex）。每个请求开始时清空它。
    widths = Object.create(null);
    for (const [key, value] of Object.entries(metrics.texts ?? {})) widths[key] = Number(value);
    if (api.startup.document.outputJax.unknownCache) api.startup.document.outputJax.unknownCache = new Map();
    if (request.reset) {
      seen = new Map<string, number>(); priming = null;
      const state = tagState();
      if (state) state.options.ignoreDuplicateLabels = false;
      api.texReset(); await api.tex2svgPromise('\\begingroupSandbox');
      if (state && request.seeds?.length) await prime(request.seeds, metrics, state);
    }
    // 重放的前文：只为重建线程里的文档状态（编号 / 引用 / 宏）重排，不交付、不报缺（它们的宽度上一轮已经量到）
    const skip = request.skip !== undefined && Number.isInteger(request.skip) && request.skip > 0 ? request.skip : 0;
    const started = performance.now();
    for (const [index, item] of request.items.entries()) {
      missing = new Set<string>();
      const source = itemKey(item);
      const nth = (seen.get(source) ?? 0) + 1; seen.set(source, nth);
      const duplicate = priming?.duplicates.find(entry => entry.key === source && entry.nth === nth);
      const result = duplicate ? { error: duplicate.error } : await convert(item, metrics);
      if (index < skip) continue;
      // 语法错误的公式里错误提示文字也要量宽度：那一条已按错误交付，不算缺
      if (missing.size && result.svg === undefined && result.error === undefined) {
        reply({ status: 'needs-measure', index, texts: [...missing].map(key => { const at = key.indexOf('\u0000'); return { variant: key.slice(0, at), text: key.slice(at + 1) }; }) });
        return;
      }
      reply({ status: 'item', index, ...(result.error !== undefined ? { error: result.error } : { svg: result.svg }), ms: Math.round((performance.now() - started) * 10) / 10 });
    }
    reply({ status: 'done' });
  } catch (error) {
    // 线程起不来（ready 被拒绝）或链内异常：都要上报——只拒绝 Promise 的返回值（没人接）的话，页面只能等到超时才回落
    reply({ status: 'fatal', error: String((error as { message?: string } | undefined)?.message ?? error).slice(0, 500) });
  }
}

root.onmessage = (event: MessageEvent<RenderRequest>): void => {
  const request = event.data;
  if (!request || typeof request.id !== 'number' || !Array.isArray(request.items)) return;
  const metrics = request.metrics;
  const reply = (message: Record<string, unknown>): void => post({ id: request.id, ...message });
  if (!metrics || typeof metrics.version !== 'number') { reply({ status: 'fatal', error: 'MATH_METRICS_MISSING' }); return; }
  const seeds = Array.isArray(request.seeds) ? request.seeds : [];
  if ([...request.items, ...seeds].some(item => typeof item?.source !== 'string' || item.source.length > MAX_SOURCE)) { reply({ status: 'fatal', error: 'MATH_SOURCE_TOO_LONG' }); return; }
  queue.push({ ...request, seeds });
  void (async () => {
    if (busy) return;
    busy = true;
    try {
      for (let next = queue.shift(); next; next = queue.shift()) await typeset(next);
    } finally { busy = false; }
  })();
};

root.onerror = (event: unknown): void => { post({ id: 0, status: 'fatal', error: String((event as unknown as { message?: string } | undefined)?.message ?? event).slice(0, 500) }); };
