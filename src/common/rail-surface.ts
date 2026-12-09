// 右轨契约类型（右轨为界面自带能力）。
// 右轨是界面自带的常设能力：视图只实现 RailParticipant.railAdapter() 向右轨宿主提供滚动数据，
// 不实现即不使用右轨——没有名单。本文件是契约的单一出处，纯类型、零运行时依赖，
// 供缩略图组件、文本查看面、源码编辑面、Markdown 渲染面与右轨宿主共用。
// 类型依赖必须单向：scroll-surface.ts 引用本文件，不得反向（宪法 III 禁止新增循环依赖）。
// 排序、有界采样、制表符换算与比例钳位等运行时逻辑放在 ./rail-samples（它只从这里引入类型）。

/** 语法分段（字符区间 + tok-* 类名），与 highlight.ts 的 Span 同构 */
export interface MmSpan {
  from: number;
  to: number;
  cls: string;
}

/** 排版快照：地图、视口框、滑块共用一份 起也是比例跳转的刻度（导航契约的 NavigationSnapshot）。
 *  version 在文档内容变动、字体 / 宽度 / 折叠 / 排版变化时递增——条纹、视口框与落点索引随之失效；
 *  纯滚动只更新 top，不递增（V1）。同一次同步里样本、视口框与跳转都读同一版刻度。 */
export interface ScrollLayoutSnapshot {
  /** 文档结构或内容总高变化时递增；仅滚动时不递增（V1） */
  version: number;
  top: number;
  height: number;
  viewport: number;
}

/** 语义类别：条纹着色键，颜色一律取主题变量——heading → --accent，code → --syn-cm，
 *  list / table / image → --syn-ty，text 与 ''（非文本块）为单色。 */
export type MinimapSampleKind = 'heading' | 'code' | 'list' | 'table' | 'image' | 'text' | '';

/** 文档地址：行地址视图（源码 / 流式文本 / 旧文档段落）填 line；渲染面填 block / sub / pos。 */
export interface MinimapAddress {
  /** 1-based 真实行号（折叠视图给的是真实行，不是显示行） */
  line?: number;
  /** 顶层块序号（0-based，如渲染面的顶层文档节点） */
  block?: number;
  /** 块内子块序号（0-based：列表项 / 表格行 / 代码行） */
  sub?: number;
  /** 文档模型内的位置（如渲染面文档偏移），是换窗与真实偏移定位的入参 */
  pos?: number;
}

/** 全局缩略图抽象样本：与屏幕是否挂载无关的文档纵向采样单元；原文缓存淘汰后仍能绘图。
 *  采样表按全文次序排列；缺行（待取）由适配器返回 undefined 表达，空行是 cols 为 0 的已知样本。 */
export interface MinimapAbstractSample {
  /** 所属文档修订：换文件、换编码、文档事务后变化；同一张采样表只含同一修订的样本 */
  revision: number;
  address: MinimapAddress;
  /** 可见缩进列：前导空白按制表位换算（Tab 推进到下一个 4 列停点），在折叠空白之前计算 */
  indent: number;
  /** 有效内容列数：缩进之外的内容折算到列，行尾空白不计；空行与纯空白行为 0 */
  cols: number;
  kind?: MinimapSampleKind;
  /** 语法段：列区间 [from, to) + tok-* 类名（自行首起算，制表符已换算），与编辑区同源；无高亮时缺省 */
  spans?: MmSpan[];
}

/** 结构采样的一条：count 在 1 到 400 之间，返回长度必须等于 count（V3）。
 *  起可附带抽象字段：给出 indent 与 cols 时组件按字段绘制，不再从 text 推导缩进与长度。 */
export interface OverviewSample {
  /** 采样文本：未给 indent / cols 时组件据此推导缩进（前导空白）与长度（字符数） */
  text?: string;
  kind?: string;
  width?: number;
  /** 所属文档修订（同 MinimapAbstractSample.revision） */
  revision?: number;
  address?: MinimapAddress;
  /** 可见缩进列（同 MinimapAbstractSample.indent） */
  indent?: number;
  /** 有效内容列数（同 MinimapAbstractSample.cols） */
  cols?: number;
}

/** 渲染面协议：滚动容器 + 排版快照 + 定位 + 结构采样。
 *  overview() 在组件写入任何样式之前被调用，实现里不得写页面（V2）；
 *  scrollTo() 的入参非负，超出可滚范围时由浏览器夹取（V4）。 */
export interface RailScrollSurface {
  readonly element: HTMLElement;
  snapshot(): ScrollLayoutSnapshot;
  scrollTo(top: number): void;
  overview(count: number, snapshot: ScrollLayoutSnapshot): OverviewSample[];
  /** 按版次比例定位：ratio ∈ [0,1]，1 表示文末（贴底保持）；snapshot 是组件在跳转当刻读到的排版快照
   *  （版次可能已比绘制时新）。实现按该版刻度反查块 / 子块 / 块内偏移，先换入窗口再写真实偏移；
   *  版次已变时按 snapshot 重建布局表后映射。缺省时组件退化为按像素比例 scrollTo。 */
  scrollToRatio?(ratio: number, snapshot: ScrollLayoutSnapshot): void;
}

export interface MinimapAdapter {
  /** 渲染面：地图、视口框、滑块共用排版快照；源码保持原行采样协议（surface 缺省）。 */
  surface?: RailScrollSurface;
  scrollTop(): number;
  scrollHeight(): number;
  clientHeight(): number;
  scrollTo(y: number): void;
  totalLines(): number;
  /** 显示行号（1-based，含折叠语义）→ 真实行号；缺省恒等 */
  realLineOf?(dispLine: number): number;
  /** 已缓存的行文本（无则 undefined） */
  lineText(realLine: number): string | undefined;
  /** 已缓存行的语法分段（无高亮/未缓存时 undefined） */
  lineSpans?(realLine: number): MmSpan[] | undefined;
  /** 采样行未缓存时由视图分批预取（红线合规：小窗口逐行）。
   *  起是旧区间协议：适配器给出 lineSamples 时组件不再调用它。 */
  requestLines?(from: number, to: number): void;
  /** 点击定位到真实行（走 goToLine 行锚点）；缺省退化为 scrollTo 像素比例 */
  goToLine?(realLine: number): void;
  /** 只滚动不动光标：把真实行滚到视口中央（优先于 goToLine——地图是导航，不是编辑） */
  scrollToLine?(realLine: number): void;
  /** 源码行采样适配器的显示行区间：first / last 是视口顶边、底边所在的行位置（1 起，可含小数，
   *  last 最大到 总行数+1），可见行数 = last - first；surface 存在时统一按排版像素。 */
  visibleLines?(): { first: number; last: number } | null;
  /** 行坐标适配器的滑块拖动：把轨道比例 [0,1] 换算成滚动位置，须是 visibleLines 落位的逆运算
   *  （视口框按行坐标落位、不按像素比例，缺省换算会让滑块离开指针）；缺省按像素比例换算。 */
  scrollToRatio?(ratio: number): void;
  /** 行缓存版本（变化时才重建密度条；缺省每次重建） */
  cacheVersion?(): number;
  /** 语法分段版本（高亮窗口变化时重建分段着色；缺省 0） */
  spansVersion?(): number;
  /** 滚动内容盒元素：延迟渲染会在没有 scroll 事件的情况下改变内容高度，依赖它补一次重同步；
   *  缺省不监听（纯文本视图高度稳定，fill 路径自带 sync）。返回滚动内容的根元素（V5）。 */
  contentElement?(): HTMLElement | null;
  /** 离散摘要：按真实行号批量取当前已知的摘要，返回与入参等长同序；尚未取到的位置为 undefined（待取）。
   *  只读缓存、不写页面；原文缓存淘汰后摘要仍应返回（缺行是可补齐状态，空行是已知内容）。
   *  给出时组件走离散路径，不再调用 lineText / lineSpans / requestLines。 */
  lineSamples?(lines: readonly number[]): Array<MinimapAbstractSample | undefined>;
  /** 离散请求：lines 是地图本轮实际需要的真实行号（已去重升序，最多 400 个），不再给区间。
   *  适配器按待取 / 在途 / 已有去重后小批读取，批间让出视口读取；读取错误可观测，下一有效请求可重试。
   *  组件只在缺行集合或摘要版本变化时再次调用。 */
  requestSamples?(lines: readonly number[]): void;
  /** 摘要版本（批完成失效通知）：每批摘要交付、文档修订变化或摘要淘汰后递增，并请求右轨同步；
   *  组件发现变化即重取摘要重画。缺省沿用 cacheVersion。 */
  samplesVersion?(): number;
}

/** 视图向右轨宿主提供数据的唯一方式。返回 null 表示此刻不提供（尚未就绪），宿主视为未占有。 */
export interface RailParticipant { railAdapter(): MinimapAdapter | null }

// ---- 分页文档右轨（选页小地图）契约 ----
// 与上面的连续滚动缩略图严格解耦：分页视图（PDF / Word 富预览 / 演示文稿）实现 PageRailParticipant.pageRailAdapter()，
// 方法名与 railAdapter() 不同——壳层的滚动帧来源识别只认 railAdapter()，不会把分页视图误当连续面；
// 右轨宿主按租约形态（minimap | pages）分别挂缩略图或选页小地图，两种组件共用 RailWidget 生命周期。

/** 逻辑页（1-based）在选页小地图中的一项。 */
export interface PageRailItem {
  /** 1-based 页码 */
  page: number;
  /** 可选页摘要标签（如页首标题 / 幻灯片标题） */
  label?: string;
  /** 宽高比 width / height（A4 ≈ 0.707，16:9 ≈ 1.778） */
  aspectRatio?: number;
  /** 轻量版式骨架行宽比（0.2–1.0），供 Word / 演示文稿纯 CSS 微缩预览 */
  previewLines?: readonly number[];
}

/** 分页视图向右轨宿主提供数据的唯一方式：页数、当前页、跳页，可选的页摘要与按需缩略图绘制。 */
export interface PageRailAdapter {
  readonly kind: 'pages';
  pageCount(): number;
  currentPage(): number;
  pageInfo?(page: number): PageRailItem | undefined;
  /** 钳制与定位由视图负责：入参超出 [1, pageCount()] 时视图自行钳到边界。 */
  jumpToPage(page: number): void | Promise<void>;
  /** 把第 page 页绘制到给定画布（微缩，宽度由组件决定）；signal 中止后不得再写画布。 */
  renderThumbnail?(page: number, canvas: HTMLCanvasElement, signal: AbortSignal): Promise<void>;
  /** 缩略图的版式版本（例如用户旋转的角度）：与缓存记账的不同，已绘制的缩略图整页作废、按新版本重画。 */
  thumbnailVersion?(): number | string;
}

/** 分页视图协议：返回 null 表示此刻不提供（尚未渲染完成），宿主视为未占有，渲染完成后再次对账。 */
export interface PageRailParticipant { pageRailAdapter(): PageRailAdapter | null }

/** 右轨组件的统一生命周期：缩略图与选页小地图同构，宿主只认这四个入口。 */
export interface RailWidget {
  /** 按适配器当前几何刷新；宿主按帧合并调用 */
  sync(): void;
  /** 应用「缩略图」开关（关闭时组件隐藏自身内容） */
  setVisible(visible: boolean): void;
  /** 应用「短文档自动收起缩略图」开关（分页小地图可忽略） */
  setAutoHideShort(short: boolean): void;
  /** 销毁：解除全部监听与尺寸观察、清空 DOM，之后不可再用 */
  remove(): void;
}
