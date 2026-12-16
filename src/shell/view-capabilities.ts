/** 当前视图能力：菜单/工具栏/快捷键的启用与执行共用的轻量判决。
 *  这里只识别结构能力，不包含具体实例；app.ts 的动作执行仍持有具体视图。 */
export type ViewKind = 'text' | 'edit' | 'ir' | 'preview' | 'csv' | 'compare' | 'image' | 'pdf' | 'rich' | 'slides' | 'prose' | 'none' | 'markdown' | 'conflict-compare' | 'rich-docx';
export type ViewCapability = 'edit' | 'sourceEdit' | 'find' | 'replace' | 'goto' | 'minimap' | 'save' | 'format';

// 视图键只有末尾的路由和模式是固定字段，路径本身也可以包含 #。
export function viewPath(key: string): string {
  return key.replace(/#[^#]*#[^#]*$/, '');
}

const COMMON: Readonly<Record<ViewCapability, boolean>> = {
  edit: false, sourceEdit: false, find: false, replace: false, goto: false, minimap: false, save: false, format: false,
};
const BY_KIND: Readonly<Record<ViewKind, Readonly<Record<ViewCapability, boolean>>>> = {
  markdown: { ...COMMON, find: true, goto: true }, 'conflict-compare': { ...COMMON, find: true }, 'rich-docx': { ...COMMON, minimap: true },
  text: { ...COMMON, find: true, goto: true, minimap: true },
  edit: { ...COMMON, edit: true, sourceEdit: true, find: true, replace: true, goto: true, minimap: true, save: true },
  ir: { ...COMMON, edit: true, find: true, replace: true, goto: true, minimap: true, save: true, format: true },
  preview: { ...COMMON, find: true, goto: true },
  csv: { ...COMMON, find: true, save: true }, compare: { ...COMMON, find: true }, image: { ...COMMON }, pdf: { ...COMMON, minimap: true }, rich: { ...COMMON, minimap: true }, slides: { ...COMMON, find: true, goto: true, minimap: true }, prose: { ...COMMON, find: true, goto: true }, none: COMMON,
};

export function viewCapabilities(kind: ViewKind, options: { markdown?: boolean; preview?: boolean } = {}): Readonly<Record<ViewCapability, boolean>> {
  const base = BY_KIND[kind];
  if (!options.markdown || kind !== 'edit') return base;
  return { ...base, format: !options.preview, edit: !options.preview, sourceEdit: !options.preview, replace: !options.preview };
}

export function hasViewCapability(kind: ViewKind, capability: ViewCapability, options: { markdown?: boolean; preview?: boolean } = {}): boolean {
  return viewCapabilities(kind, options)[capability];
}

// ---- 活动实例接入描述（数据模型的 WorkbenchViewContract）----
// 一次挂载持有一份描述：标签键、实例身份、挂载代次与各能力提供者。壳层的菜单、工具栏、
// 快捷键与状态栏都从「当前活动的那一份」读取能力，缺省的提供者即不可用并带本地化原因。
// 生命周期由 view-lifecycle 的登记表推进：挂载中 → 活动 →（暂存 ↔ 活动）→ 已释放。

/** 工具栏中段的一项：与 chrome 的 ToolbarItem 同构（结构类型，两个模块互不依赖）。 */
export type ViewContextItem = { action: string } | 'sep' | { seg: string[] };

export type ViewPhase = 'mounting' | 'active' | 'parked' | 'disposed';

/** 编辑控制：能否改动文档内容——改写类动作（编辑、粘贴、保存等）的总闸。 */
export interface ViewEditProvider {
  canEdit: boolean;
  /** 不可编辑时的本地化原因键；缺省按「当前文档为只读」。 */
  reasonKey?: string;
}
/** 对比视图：冻结快照（当前编辑 vs 磁盘）不能交换两侧。 */
export interface ViewCompareProvider { frozen: boolean }
export interface ViewZoomProvider { get: () => number; set: (size: number) => void }
/** 右轨参与者：由 rail-host 按既有协议读取几何与适配器；为空即不占有右轨。 */
export interface ViewRailProvider { participant: object | null }
/** 列标尺：等宽文本的滚动容器；为空即隐藏标尺整行。 */
export interface ViewRulerProvider { target: HTMLElement | null }
/** 跨标签暂存：暂存时撤销活动监听，恢复时重绑。 */
export interface ViewParkingProvider { park: () => void; resume: () => void }
/** 工具栏双态开关的读数（自动折行 / 仅看差异 / 修订抽屉等）：选中态与取反切换都读活动描述的当前值，
 *  不认具体视图类；视图没有提供的开关一律按关闭处理。 */
export interface ViewToggleProvider {
  wrap?: () => boolean;
  onlyDiff?: () => boolean;
  revisions?: () => boolean;
  /** 并排 / 统一分段：当前布局。 */
  layout?: () => 'side' | 'unified';
}

export interface WorkbenchViewProviders {
  source?: import('../text-view/edit').EditView;
  streamText?: import('../text-view/view').TextView;
  table?: import('../csv-view/table').CsvView;
  paper?: Pick<import('../docx-rich/view').RichDocxView, 'setPaper'>;
  /** 工具栏中段。每次读取现算，动作与状态始终读同一份描述；缺省即无中段。 */
  context?: () => ViewContextItem[];
  edit?: ViewEditProvider;
  compare?: ViewCompareProvider;
  zoom?: ViewZoomProvider;
  rail?: ViewRailProvider;
  ruler?: ViewRulerProvider;
  parking?: ViewParkingProvider;
  toggles?: ViewToggleProvider;
}

export interface WorkbenchViewContract<T extends object = object> {
  readonly kind: ViewKind;
  /** 视图键：路径#路由#形态，与壳层的渲染键同源。 */
  readonly tabKey: string;
  readonly instance: T;
  /** 当前所属挂载代次：等于壳层当前代次时才能接管为活动实例（暂存恢复时换新代次）。 */
  epoch: number;
  readonly phase: ViewPhase;
  readonly released: boolean;
  readonly providers: WorkbenchViewProviders;
}

// 视图切换时旧实例可能已暂存，按实例读取登记的能力，避免误用新标签的活动描述。
const entries = new WeakMap<object, WorkbenchViewContract>();

export function trackView(entry: WorkbenchViewContract): void {
  entries.set(entry.instance, entry);
}

function registered(view: object | null | undefined): WorkbenchViewContract | undefined {
  const entry = view && entries.get(view);
  return entry && !entry.released ? entry : undefined;
}

export function isSourceView(view: object | null | undefined): view is import('../text-view/edit').EditView {
  return !!view && registered(view)?.providers.source === view;
}

export function isStreamView(view: object | null | undefined): view is import('../text-view/view').TextView {
  return !!view && registered(view)?.providers.streamText === view;
}

export function isTableView(view: object | null | undefined): view is import('../csv-view/table').CsvView {
  return !!view && registered(view)?.providers.table === view;
}

export function isProseView(view: object | null | undefined): view is import('../prose-view/view').ProseView {
  return registered(view)?.kind === 'prose';
}

export function paperOf(view: object | null | undefined) {
  return registered(view)?.providers.paper;
}

export type ProviderState = { enabled: boolean; reasonKey?: string };

/** 能力缺省规则：没有提供者即不可用；提供者给出原因键时用它，否则回落到「当前视图不支持此操作」。 */
export function providerState(provider: { enabled: boolean; reasonKey?: string } | undefined | null): ProviderState {
  if (!provider) return { enabled: false, reasonKey: 'action.unsupported' };
  if (provider.enabled) return { enabled: true };
  return { enabled: false, reasonKey: provider.reasonKey ?? 'action.unsupported' };
}

/** 改写类动作的可用性：读活动描述的编辑提供者；只读视图说明「当前文档为只读」。 */
export function editState(contract: WorkbenchViewContract | null | undefined): ProviderState {
  const edit = contract?.providers.edit;
  return providerState(edit && { enabled: edit.canEdit, reasonKey: edit.reasonKey ?? 'action.readOnly' });
}

/** 工具栏中段的固定清单：视图侧的活动描述与壳层的回落判定共用同一份，不各写一遍。 */
export const compareContext = (): ViewContextItem[] => [
  { seg: ['tbcmp.side', 'tbcmp.unified'] }, { action: 'tbcmp.wrap' }, { action: 'tbcmp.onlyDiff' },
  { action: 'tbcmp.swap' }, { action: 'tbcmp.expandAll' }, { action: 'tbcmp.collapseAll' },
];
export const richDocxContext = (): ViewContextItem[] => [
  { seg: ['view.richDocx', 'view.text'] }, { action: 'tbdocx.fit' }, { action: 'tbdocx.100' },
  { action: 'tbdocx.zoomOut' }, { action: 'tbdocx.zoomIn' }, { action: 'tbdocx.paper' }, { action: 'tbdocx.revisions' },
];
export const textContext = (): ViewContextItem[] => [
  { seg: ['view.tabEdit', 'view.tabLock'] }, { action: 'edit.column' }, { action: 'edit.format' }, { action: 'view.wrap' }, { action: 'view.font' },
];
// 查找统一由左段常驻按钮、菜单与 Ctrl+F 提供：中段清单不再重复挂「查找」（视图自带的查找入口
// 由阅读导航适配识别，与是否列在中段无关）。
/** 旧文档阅读面：只读段落，工具栏中段只留阅读字号——源码面的编辑 / 锁定、列模式、格式化与折行
 *  与它无关，不再作为置灰按钮错配地出现在阅读面的工具栏上。 */
export const proseContext = (): ViewContextItem[] => [{ action: 'view.font' }];
/** CSV/TSV 表格（源码态走源码描述）：源码 | 表格切换与分隔符。 */
export const csvContext = (): ViewContextItem[] => [
  { seg: ['tbcsv.source', 'tbcsv.table'] }, { action: 'tbcsv.delim' },
];
/** Excel 工作簿：只读，公式显示开关。 */
export const xlsxContext = (): ViewContextItem[] => [{ action: 'tbxlsx.formula' }];
/** PDF：适配 / 原始 / 相对缩放 / 旋转（阅读缩放是它自己的相对缩放，不是字号偏好）。 */
export const pdfContext = (): ViewContextItem[] => [
  { action: 'tbpdf.fit' }, { action: 'tbpdf.100' }, { action: 'tbpdf.zoomOut' }, { action: 'tbpdf.zoomIn' },
  { action: 'tbpdf.rotL' }, { action: 'tbpdf.rotR' },
];
/** 图片：适配 / 原始 / 相对缩放 / 旋转 / 复制。 */
export const imageContext = (): ViewContextItem[] => [
  { action: 'tbimg.fit' }, { action: 'tbimg.100' }, { action: 'tbimg.zoomOut' }, { action: 'tbimg.zoomIn' },
  { action: 'tbimg.rotL' }, { action: 'tbimg.rotR' }, { action: 'tbimg.copy' },
];
/** 幻灯片：幻灯片 | 文本后备切换、翻页与相对缩放。 */
export const slidesContext = (): ViewContextItem[] => [
  { seg: ['view.slides', 'view.pptxText'] }, { action: 'tbpptx.prev' }, { action: 'tbpptx.next' }, { action: 'tbpptx.zoomOut' }, { action: 'tbpptx.zoomIn' },
];
/** Markdown 源码面与渲染面的中段：紧凑三态分段「源码 | 预览 | 即时」直达三种形态，加常驻格式组。
 *  渲染预览沿用同一清单——格式按钮留位置灰（只读面不可排版）。分段、状态栏模式格、视图菜单与 Ctrl+/ 读同一组形态判决。 */
export const markdownContext = (): ViewContextItem[] => [
  { seg: ['tbmd.source', 'tbmd.preview', 'tbmd.ir'] },
  { action: 'tbmd.headings' },
  { action: 'tbmd.bold' }, { action: 'tbmd.italic' }, { action: 'tbmd.strike' },
  { action: 'tbmd.inlineCode' }, { action: 'tbmd.codeBlock' },
  { action: 'tbmd.link' }, { action: 'tbmd.table' },
  { action: 'view.font' },
];

// ---- 滚动帧分发者----
// 同一活动滚动容器只有一个帧分发者：滚动事件只标脏并申请一帧；帧内集中读一次
// scrollTop / scrollHeight / 视口高 / 窗口范围 / 当前标题几何，再把同一份快照分发给
// 状态栏、大纲与右轨各自写入。消费者不自行再排帧，避免同一指标一帧内重复测量。
// 暂存、卸载、重挂时由壳层换源（setSource(null)）并解除旧来源的监听，帧票据随释放取消。

/** 一帧内读取一次的滚动快照。 */
export interface ScrollFrameSnapshot {
  /** 分发帧号：同一帧内多次事件共用同一个号。 */
  frame: number;
  scrollTop: number;
  scrollHeight: number;
  viewport: number;
  /** 窗口化渲染面当前挂载的顶层块范围；非窗口面为 null。 */
  range: { from: number; to: number } | null;
  /** 当前阅读位置所在的标题序号；没有标题树 / 非阅读面为 -1。 */
  heading: number;
}

/** 活动视图提供的帧内几何来源：一次 snapshot() 即一次完整读取。 */
export interface ScrollFrameSource {
  snapshot(): Omit<ScrollFrameSnapshot, 'frame'>;
}

export type ScrollFrameSink = (snapshot: ScrollFrameSnapshot) => void;

export interface ScrollFrames {
  /** 换源：活动容器变化（挂载 / 暂存 / 卸载）时调用；null 表示当前没有可读容器。 */
  setSource(source: ScrollFrameSource | null): void;
  /** 事件标脏：同一帧内多次调用只分发一次。 */
  request(): void;
  /** 帧内同步刷新入口（测试与门禁可手动放帧）。 */
  flush(): void;
  subscribe(sink: ScrollFrameSink): () => void;
  /** 已分发帧数。 */
  readonly frameCount: number;
  readonly pending: boolean;
  readonly subscriberCount: number;
  /** 当前是否绑定了可读容器（没有来源时旧票据不写任何视图）。 */
  readonly hasSource: boolean;
  /** 释放：取消已排队的帧票据并清空来源（订阅者由壳层自行解除）。 */
  dispose(): void;
}

/** 默认排帧：浏览器用 rAF；没有 rAF 的环境（部分测试）退到微任务。 */
function defaultSchedule(callback: () => void): number {
  if (typeof requestAnimationFrame === 'function') return requestAnimationFrame(() => callback());
  return setTimeout(callback, 0) as unknown as number;
}
function defaultCancel(ticket: number): void {
  if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(ticket);
  else clearTimeout(ticket as unknown as ReturnType<typeof setTimeout>);
}

export function createScrollFrames(
  schedule: (callback: () => void) => number = defaultSchedule,
  cancel: (ticket: number) => void = defaultCancel,
  /** 测试桥环境：同步事件后先用微任务落一次，避免 jsdom 的帧回调不被微任务链驱动（生产恒为 false）。 */
  eagerMicrotask = false,
): ScrollFrames {
  let source: ScrollFrameSource | null = null;
  let ticket = 0;
  let frameCount = 0;
  let dirty = false;
  const sinks = new Set<ScrollFrameSink>();
  const flush = (): void => {
    ticket = 0;
    if (!dirty) return;
    dirty = false;
    // 没有几何来源（暂存 / 挂载中 / 替身未提供整帧入口）时给一份空快照：消费者自行回落到
    // 各自的同步读取，但帧号仍按一次分发记账，旧票据不会写入具体视图的几何。
    const snap = source ? source.snapshot() : { scrollTop: 0, scrollHeight: 0, viewport: 0, range: null, heading: -1 };
    frameCount += 1;
    const frame: ScrollFrameSnapshot = { frame: frameCount, ...snap };
    for (const sink of [...sinks]) sink(frame);
  };
  return {
    setSource(next) { source = next; },
    request() {
      const first = !dirty;
      dirty = true;
      if (!ticket) ticket = schedule(flush);
      if (eagerMicrotask && first) queueMicrotask(flush);
    },
    flush() {
      if (ticket) { cancel(ticket); ticket = 0; }
      flush();
    },
    subscribe(sink) {
      sinks.add(sink);
      return () => { sinks.delete(sink); };
    },
    get frameCount() { return frameCount; },
    get pending() { return ticket !== 0 || dirty; },
    get subscriberCount() { return sinks.size; },
    get hasSource() { return source !== null; },
    dispose() {
      if (ticket) { cancel(ticket); ticket = 0; }
      dirty = false;
      source = null;
      sinks.clear();
    },
  };
}

// ---- 字号基准映射----
// 与 PM 面 --md-fs-pm = 15 × 偏好 / 12 同一先例：视图有自己的基准字号，设置里的
// 偏好值（10–18，出厂 12）按「基准 × 偏好 / 12」映射，出厂偏好不改默认外观。
const DEFAULT_BASE_FONT = 12;
/** 旧文档阅读面与幻灯片以 16px 为出厂正文观感（CSS 基准），其余面以偏好值本身为字号。 */
const READING_BASE_FONT = 16;

/** 视图的基准字号：阅读面 / 幻灯片 16px，其余 12px（与设置偏好同刻度）。结构识别，不认具体视图类。 */
export function viewBaseFont(view: unknown): number {
  if (!view || (typeof view !== 'object' && typeof view !== 'function')) return DEFAULT_BASE_FONT;
  const candidate = view as { stepPage?: unknown; outlineTruncated?: unknown };
  return typeof candidate.stepPage === 'function' || typeof candidate.outlineTruncated === 'function'
    ? READING_BASE_FONT
    : DEFAULT_BASE_FONT;
}

/** 基准映射：出厂偏好 12 时等于基准字号，其余按比例线性缩放。 */
export function mappedFontSize(base: number, preference: number): number {
  return (base * preference) / 12;
}

/** 把字号偏好落到一个具体视图：视图基准 × 偏好 / 12（默认偏好 12 即出厂外观，不改变读数）。
 *  只认结构上的 setFontSize 入口，不认具体视图类。 */
export function applyViewFontSize(view: unknown, preference: number): void {
  if (!view || (typeof view !== 'object' && typeof view !== 'function')) return;
  const target = view as { setFontSize?: (size: number) => void };
  if (typeof target.setFontSize !== 'function') return;
  target.setFontSize(mappedFontSize(viewBaseFont(view), preference));
}

/** 活动描述是否把某个动作列入工具栏中段：中段清单就是该视图支持的动作集。 */
export function contextState(contract: WorkbenchViewContract | null | undefined, actionId: string): ProviderState {
  const context = contract?.providers.context?.();
  if (!context) return { enabled: false, reasonKey: 'action.unsupported' };
  const listed = context.some(item => typeof item === 'object' && ('action' in item ? item.action === actionId : item.seg.includes(actionId)));
  return listed ? { enabled: true } : { enabled: false, reasonKey: 'action.unsupported' };
}
