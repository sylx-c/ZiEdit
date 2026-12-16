// markdown-view/math-worker/measurements —— 页面一侧的度量与文字宽度表。
//
// 公式线程里没有页面：字号（em）、x 高（ex）、容器宽、缩放这些度量由页面用 MathJax 自己的量法量好送过去，
// 线程排出来的 SVG 才与页面直出逐像素一致（度量差一点，缩放比例就差一点）。
// 「未知文字」（\text{} 里的中文、不在字体里的字符）的宽度按真实字体量，记进宽度表：线程报缺（needs-measure）时补量。
// 字号 / 栏宽 / 字体族变了就重新量，版本号递增——缓存的键带上它，旧度量下的结果不会被复用。
export interface MathMetrics { em: number; ex: number; containerWidth: number; scale: number; family: string }
export interface MetricsSnapshot { version: number; inline: MathMetrics; display: MathMetrics; texts: Record<string, number> }
export interface TextRef { text: string; variant: string }
/** 一条待排公式：源码与行内 / 行间显示模式。客户端与预排规则共用，定义在这个无依赖的叶子模块里，两边都只向下依赖。 */
export interface MathItem { source: string; display: boolean }

export interface MathJaxLike {
  startup: { promise: Promise<void>; document?: { outputJax?: OutputJaxLike } };
  getMetricsFor?(element: HTMLElement, display: boolean): MathMetrics;
  tex2svgPromise?(source: string, metrics: object): Promise<HTMLElement>;
}
/** 输出器量文字节点的尺子（自带测试容器，排版之外也能用）：{ w } 以 em 计。挂在 startup.document 上。 */
export interface OutputJaxLike { measureTextNode(node: Element): { w: number } }

export const textKey = (text: string, variant: string): string => `${variant}\u0000${text}`;

/** 把一段文字塞进 \text{}：TeX 的特殊字符按同字形的转义写法放回去，量出的宽度与原文一致。 */
function textArgument(text: string): string {
  return text.replace(/[\\{}#$%&_^~]/g, char => ({ '\\': '\\textbackslash{}', '{': '\\{', '}': '\\}', '#': '\\#', '$': '\\$', '%': '\\%', '&': '\\&', _: '\\_', '^': '\\textasciicircum{}', '~': '\\textasciitilde{}' })[char] ?? char);
}

/** 排版环境的指纹：字号设置、窗口宽度（行间公式按栏宽断行）、字体族。任一项变了度量就得重量。 */
export function environmentSignature(): string {
  return [getComputedStyle(document.documentElement).getPropertyValue('--md-fs-pm'), window.innerWidth, getComputedStyle(document.body).fontFamily].join('|');
}

/** 文字变体 → 排版时套上的文字命令（textmacros 包，页面与线程同一套）：\text{} 的内容默认是 normal 体，
 *  bold / italic 等变体要按各自的字体量宽。没有对应命令的变体（数学斜体等）不会出现在未知文字上，按 normal 量。 */
const VARIANT_WRAPPERS: Readonly<Record<string, readonly [string, string]>> = {
  bold: ['\\textbf{', '}'],
  italic: ['\\textit{', '}'],
  'bold-italic': ['\\textbf{\\textit{', '}}'],
  'sans-serif': ['\\textsf{', '}'],
  monospace: ['\\texttt{', '}'],
};

export class MeasurementTable {
  /** 版本号：每量一次新的排版环境或新的文字就递增；线程请求与结果缓存的键都带上它。 */
  private version = 0;
  private readonly texts = new Map<string, number>();
  private inline?: MathMetrics;
  private display?: MathMetrics;
  private signatureValue: string | undefined;
  private measuring?: Promise<MetricsSnapshot>;
  private readonly refresh: () => void = () => this.refreshSignature();

  constructor(private readonly options: { load: () => Promise<MathJaxLike>; environment?: () => string; host?: () => HTMLElement }) {
    // 环境在量测之外也会变（改字号、缩放窗口）：命中缓存的公式不走量测，指纹要是只在首次量测时算一次，
    // 改字号后已缓存的行间公式会一直按旧栏宽断行，直到出现一条没缓存的公式才触发重量。在已知的变化点刷新指纹。
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      window.addEventListener('resize', this.refresh);
      if (typeof MutationObserver !== 'undefined' && document.documentElement) {
        this.observer = new MutationObserver(this.refresh);
        // 宿主改字号就是改根元素上的字号变量（style）；主题切换改 class / data-tone
        this.observer.observe(document.documentElement, { attributes: true, attributeFilter: ['style', 'class', 'data-tone'] });
      }
    }
  }

  private observer?: MutationObserver;

  get metricsVersion(): number { return this.version; }

  /** 排版环境的指纹（字号设置 / 栏宽 / 字体族）：结果缓存的键带上它，环境变了旧结果才作废。量过之后用记下的值
   *  （节点构造时逐条读计算样式会反复强制样式重算），窗口尺寸 / 根元素属性变化时刷新（见 refreshSignature）。 */
  signature(): string { return this.signatureValue ?? this.refreshSignature(); }

  /** 环境可能变了（调用方或监听器获知的时刻）：现算指纹；与记下的不同就作废量测，下一次 snapshot 重量。返回当前指纹。 */
  refreshSignature(): string {
    const signature = (this.options.environment ?? environmentSignature)();
    if (this.signatureValue !== undefined && signature !== this.signatureValue) this.invalidate();
    this.signatureValue = signature;
    return signature;
  }

  /** 不再监听环境变化（销毁时调用；应用里这张表是单例，一般用不到）。 */
  dispose(): void {
    if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') window.removeEventListener('resize', this.refresh);
    this.observer?.disconnect();
    this.observer = undefined;
  }

  /** 此刻的快照（没量过就先量）。并发调用共享同一次测量。 */
  snapshot(): Promise<MetricsSnapshot> {
    this.measuring ??= this.measure().finally(() => { this.measuring = undefined; }); return this.measuring;
  }

  /** 已量过的快照（同步；没量过返回 null）：缓存键用版本号时不必等测量。 */
  known(): MetricsSnapshot | null {
    return this.inline && this.display ? this.snapshotOf() : null;
  }

  /** 线程报了表里没有的文字：页面用主线程的 MathJax 按真实字体量，记进表；版本号只在确实量到新文字时递增。
   *  量法：把这段文字当成一条 \text{} 行间公式在主线程排出来（用同一组度量），取输出里的 <text> 节点，
   *  交给输出器自己的 measureTextNode（它自带测试容器）——与线程输出时要查的尺子是同一把。
   *  不能直接调输出器的 measureText：它要读「正在排的那个数学项」的度量，排版之外调用会抛错
   * （真机：Cannot read properties of undefined (reading 'metrics')）。 */
  async learn(texts: readonly TextRef[], metrics: MathMetrics = this.display ?? FALLBACK_METRICS): Promise<MetricsSnapshot> {
    const api = await this.options.load();
    let changed = false;
    for (const { text, variant } of texts) {
      const key = textKey(text, variant);
      if (this.texts.has(key) || !text) continue;
      const measure = api.startup.document?.outputJax?.measureTextNode?.bind(api.startup.document.outputJax);
      // 按变体量：bold / italic 等变体的文字排成对应字体再量，与线程输出时查的是同一把尺子、同一个体
      const width = api.tex2svgPromise && measure ? await measureUnknownText(api.tex2svgPromise, measure, text, variant, metrics) : 0;
      if (width > 0) { this.texts.set(key, width); changed = true; }
    }
    if (changed) this.version++;
    return this.snapshotOf();
  }

  /** 排障：已学到的文字宽度（键 = variant + 文字）。 */
  debugTexts(): Record<string, number> { return Object.fromEntries(this.texts); }

  /** 排版环境变了（调用方已知道）：下一次 snapshot 重新量。 */
  invalidate(): void {
    this.inline = undefined; this.display = undefined;
  }

  private async measure(): Promise<MetricsSnapshot> {
    const api = await this.options.load();
    this.refreshSignature();
    if (!this.inline || !this.display || !api.getMetricsFor) {
      // 与主线程排版同一个量法：量测台挂在 body 下（页面直出时公式就是在这样的量测台里排版的）
      const stage = document.createElement('div'); stage.className = 'md-render-stage';
      (this.options.host ?? (() => document.body))().append(stage);
      try {
        const inline = api.getMetricsFor?.(stage, false), display = api.getMetricsFor?.(stage, true);
        if (inline && display) { this.inline = inline; this.display = display; }
        else { this.inline ??= FALLBACK_METRICS; this.display ??= { ...FALLBACK_METRICS, containerWidth: stage.clientWidth || 1e6 }; }
      } finally { stage.remove(); }
      this.version++;
    }
    return this.snapshotOf();
  }

  private snapshotOf(): MetricsSnapshot {
    return { version: this.version, inline: this.inline ?? FALLBACK_METRICS, display: this.display ?? FALLBACK_METRICS,
      texts: Object.fromEntries(this.texts) };
  }
}

/** 没有可用度量时的兜底（测试环境、MathJax 起不来）：字号 16、x 高按字体参数估。 */
const FALLBACK_METRICS: MathMetrics = { em: 16, ex: 7, containerWidth: 1e6, scale: 1, family: '' };

/** 在主线程排一条 \text{文字}（按变体套上对应的文字命令），把输出里的 <text> 节点交给输出器的 measureTextNode（em 宽）；
 *  排不出来按 0 记（线程会再报缺）。 */
async function measureUnknownText(typeset: NonNullable<MathJaxLike['tex2svgPromise']>, measure: OutputJaxLike['measureTextNode'], text: string, variant: string, metrics: MathMetrics): Promise<number> {
  try {
    const [open, close] = VARIANT_WRAPPERS[variant] ?? ['', ''];
    const container = await typeset(`${open}\\text{${textArgument(text)}}${close}`, { display: true, em: metrics.em, ex: metrics.ex, containerWidth: metrics.containerWidth, scale: metrics.scale, family: metrics.family });
    const node = container.querySelector('text');
    container.remove();
    const width = node ? measure(node.cloneNode(true) as Element).w : 0;
    return Number.isFinite(width) && width > 0 ? width : 0;
  } catch (error) {
    console.warn('Markdown unknown text width unavailable:', error);
    return 0;
  }
}
