// pm/window/block-window.ts —— 视口窗口控制器（D02 BlockWindow）。
// 文档模型保持完整，页面只呈现视口附近的块：窗口外的块是空占位，窗口上下各由一个合并占位撑住滚动条。
// 职责：① 按视口与余量算出该呈现哪些块（layout-table.ts）；② 换窗——经 PM 事务改窗口标记，PM 原位重建视图外壳；
// ③ 同一任务内完成「写占位高度 → 摘旧内容 → 插新内容 → 校正滚动位置」；
// ④ 把呈现过的块的实测高度写回布局表与高度记忆；⑤ 跳转：先呈现、再实测、再校正，落点不依赖估算（§3.2）。
// 只动呈现：保存、查找、大纲、撤销、序列化都照旧从文档模型取值。
import type { Node as ProseMirrorNode } from 'prosemirror-model';
import type { EditorState } from 'prosemirror-state';
import type { EditorView } from 'prosemirror-view';
import {
  DEFAULT_LAYOUT, HeightMemory, blockKey, blockMarginsEm, collapsedGapPx, estimateBlockHeight, tocHeightEstimate, type LayoutContext,
} from './height-memory';
import { SlotTable, rangeCovers, windowRangeFor, type WindowQuery } from './layout-table';
import { bottomSpacerHeight, clearSpacer, MORE_CLASS, PLACEHOLDER_CLASS, refocusLoadControl, scrollCompensation, setLoadControl, setSpacer, setSpacerUnits, spacerUnitCount } from './placeholder';
import { layoutUnitPx, snapScrollOffset, snapToLayout } from './layout-unit';
import { knownColumnWidths, lockRowWidths, measureColumnWidths, rememberColumnWidths, unlockRowWidths } from './table-columns';
import { tf } from '../../../common/i18n';
import { isChildContainer, isWindowEditingEnabled, OVERSCAN_PX, PROVISIONAL_VIEWPORT_PX } from './window-policy';
import { userScrollVersion, userScrolledRecently } from '../../../common/user-scroll';
import { childStarts, topBlockIndexAt, topBlockSpan, windowState, windowStateKey, type BlockRange } from './window-plugin';
import { startLazyRenders } from '../nodeviews/render';
import { markdownHeadings } from '../navigation';

/** 跳转落位最多的校正轮数：每轮都会把新进入窗口的块量准，正常 1–2 轮收敛。 */
const LANDING_PASSES = 4;
/** 窗口对齐（见 align）最多的轮数：窗口外的块高度是估的，量准一轮才能算准下一轮。 */
const ALIGN_PASSES = 4;
/**
 * 迟滞余量（px）：按完整余量算的区间没被现有窗口盖住时，只要「视口 + 这段余量」还盖着就不换窗，
 * 等余量真的用到只剩这么多再换（换出来的新窗口仍带完整余量）。真机 dense-500k：没有它时 27 笔滚轮换了 22 次窗、
 * 每次约 12ms 全在滚动事件里；有了它约每 6 笔换一次。
 */
const SWAP_SLACK_PX = 600;
/**
 * 异步内容没到位的块离开窗口时，留它在页面里最多这么久（px 之外的量：毫秒），让公式出图、图片加载完，
 * 量到它真正的高度再换出去（实测回填后误差为 0）。
 * 整篇呈现时视口附近的公式都出了图；窗口里离开前没来得及出图的块若按「预留高度」记账，滚动条总长就与整篇呈现差出一截
 *（真机 mixed-100k 差 122px、dense-500k 差数千像素）。
 */
const HOLD_SETTLE_MS = 1500;
/** 同时留着的块数上限：窗口里真实块的总高度仍有界。一次换窗可能放出几十个带公式的块，留少了它们就在出图前被换成占位。 */
const HOLD_MAX_BLOCKS = 64;
/** 块数不超过它的文档一次做完高度重估；更大的文档分批（见 reestimate）。 */
const SYNC_REESTIMATE_LIMIT = 2000;
/** 分批重估每批至多处理的块数；单批还受时间预算约束（见 REESTIMATE_BUDGET_MS），逐块估算贵时提前让帧。 */
const REESTIMATE_BATCH = 400;
/** 一轮重估至少分成的批数：更大的文档按比例放大每批（见 stepReestimate）。每一批都要把布局表提交到页面一次
 *  （重写合并占位、按锚点补偿，各要一次强制排版）：七万块的文档按 400 块一批要提交一百八十次，重估一轮的耗时
 *  一多半花在排版上（真机：拖到文末后停手，排版占了一成的主线程时间）。 */
const REESTIMATE_MIN_BATCHES = 20;
/** 单批的时间预算（ms）：重估只在读者停手后起跑，一批连同提交控制在二十毫秒上下，滚动与换入照常跟手。 */
const REESTIMATE_BUDGET_MS = 12;
/** 一轮重估因途中系数漂移而连续重来的次数上限：异构块的实测比例若来回摆，不能让重估无限重启。 */
const REESTIMATE_MAX_RESTARTS = 4;
/** 读者停手多久后分批重估才起跑（ms）：连续滚动 / 落点期间不动布局表（每次改高度都要补滚动位置，见 reestimate）。 */
const REESTIMATE_IDLE_MS = 400;

/** 一条微任务对齐链里最多换多少次窗（见 scheduleSync）：正常几步就收敛；超过视为振荡，停掉这条链。 */
const SYNC_CHAIN_MAX_APPLIES = 32;

/**
 * 换窗振荡熔断（滑动时间窗）：任意 SWAP_WINDOW_MS 内最多换 SWAP_MAX_PER_WINDOW 次滚动换窗，超过就进入 SWAP_COOLDOWN_MS 冷却并报告。
 * 上面那条保险丝只在一条微任务链里计数，scroll 与尺寸通知一插进来就归零——跨帧的「换窗 → 改滚动位置 → scroll → 再换窗」
 * 振荡永远熔不断，整页锁死。时间窗按真实时刻计，任何事件都清不掉它。
 */
const SWAP_WINDOW_MS = 500;
const SWAP_MAX_PER_WINDOW = 24;
const SWAP_COOLDOWN_MS = 250;

/**
 * 只增不减的换窗：原有的每个区间（含表格 / 列表的子窗口区间）都仍被同一父容器下的新区间盖着，是「钉住 / 按需换入」；
 * 否则是滚动换窗。子窗口区间单独换（在大表格里滚动时顶层区间可以不变）同样算滚动换窗——振荡熔断必须看得见它。
 */
export function onlyAddsRanges(previous: readonly BlockRange[], next: readonly BlockRange[]): boolean {
  return previous.every(have => next.some(range => range.parent === have.parent && range.first <= have.first && range.last >= have.last));
}

/**
 * 文档改动采用的区间比改动前宽出这么多块就重新框定：窗口里粘贴一大段时映射把新块全算进区间，真实块数不能没有上界。
 * 回车分段、退格合并只差一两块，不值得为此换一次窗。
 */
const REFRAME_EXTRA_BLOCKS = 32;

/**
 * 滚动位置的取整单位（px）：引擎把滚动位置取整到物理像素（设备像素比例 1.25 时是 0.8px；比例读不到时按 1）。
 * 程序化写下去的补偿与真实的内容位移差出的零头就是由此而来的，锚点保持按它分辨「取整残差」与「真的挪了」（见 rememberReading）。
 */
function scrollStepPx(): number {
  const ratio = globalThis.devicePixelRatio;
  return Number.isFinite(ratio) && ratio > 0 ? 1 / ratio : 1;
}

/**
 * 阅读锚点的状态（ReadingAnchor）：free 没有要保持的位置；target 跳转落点中；anchored 版面一致时视口顶在读的地址；
 * endPinned 贴底（文末锚点是特例：不记块内位置，只保持视口底边贴着文档底边）。free → target → anchored / endPinned。
 */
export type ReadingAnchorMode = 'free' | 'target' | 'anchored' | 'endPinned';

/** 阅读锚点：异步校准、延迟到位的高度、留块到期都按它把阅读位置放回去，一次提交只补偿一次。 */
export interface ReadingAnchor {
  mode: ReadingAnchorMode;
  /** 当前代次：建立锚点时控制器的布局代次（见 BlockWindow.epoch）。换窗之外改了排版环境、发起了新的导航，代次前进，旧回调手里的锚点随之过期。 */
  generation: number;
  /** 目标块（顶层块序号）与块内位置（px）：视口顶在块内多深。free 时为 -1 / 0。 */
  index: number;
  offset: number;
  /** 视口偏移：目标块顶边相对视口顶的位置（px，负数表示在视口上方），与块内位置互为相反数。 */
  viewportTop: number;
  /** 用户输入序号：建立锚点时滚动容器的输入版本（common/user-scroll）。其后有新的滚轮、触摸、导航键或地图操作，锚点让位给读者。 */
  input: number;
}

/**
 * 模型地址的落点（比例跳转交给控制器的入参）：顶层块序号、定子块的文档位置（带二级窗口的容器里是目标所在的行 / 项）
 * 与块内偏移（px，视口顶在块内多深）。
 */
export interface BlockAddress {
  index: number;
  position: number;
  offset: number;
}

interface SubWindow {
  parent: number;
  container: ProseMirrorNode;
  table: SlotTable;
  range: [number, number];
  /** 该容器的行 / 项的估算校准系数（实测高度 ÷ 估算高度的滑动平均）。 */
  factor: number;
  /** 表格：锁定的列宽（边框盒，px），见 table-columns.ts；非表格或还没量出时为空。 */
  columns: number[];
  /** 锁定列宽时这张表的实际宽度（px）。滚动条出现后表变窄，与此差超过半像素就重量。 */
  lockedWidth: number;
  /** 二级窗口两端的合并占位行 / 项（对位用）。 */
  topSpacer: HTMLElement | null;
  bottomSpacer: HTMLElement | null;
}

/** 窗口的总体开关：关闭后回到整篇呈现，用于对比与排障。 */
let windowingEnabled = true;
export function isWindowingEnabled(): boolean { return windowingEnabled; }

/**
 * 换窗与按需换入的主线程耗时（门禁指标：单次块换入 ≤ 8ms 帧预算）。
 * apply：控制器自己发起的换窗 / 钉住（ProseMirror 建节点视图的更新就在其中）——只增不减的记作 pin，否则记作 swap；
 * materialize：由选区追加事务触发的换入——从追加事务起（随后的视图更新建好真实结构）到对齐落定的整段耗时。
 */
export interface BlockWindowApplyStats {
  lastMs: number;
  lastKind: 'pin' | 'swap';
  pins: number;
  swaps: number;
  maxPinMs: number;
  maxSwapMs: number;
  materializeMs: number;
  maxMaterializeMs: number;
  materializes: number;
}
/** 窗口状态（只读）：stats() 的返回形状，门禁与排障核对用。 */
export interface BlockWindowStats {
  presented: number;
  placeholders: number;
  generation: number;
  active: boolean;
  apply: BlockWindowApplyStats;
  oscillation: { breaks: number; cooling: boolean };
  /** 分批重估的在途状态（门禁等收敛用）。 */
  reestimate: { cursor: number; pending: boolean; dirty: boolean; runs: number; settled: boolean };
  /** 窗口外各合并占位此刻写着的高度与按当前布局表应有的高度之差（px）：记下算法的占位数、差超过容差的个数、最大差。 */
  spacers: { count: number; mismatched: number; maxDrift: number };
}

/** 合并占位与布局表允许的差（px）：占位按单位写入、对位时按残差整格挪动，都远在它之下；超过它就是占位没按表写（塌陷或停在旧表上）。 */
const SPACER_DRIFT_TOLERANCE_PX = 1;

export class BlockWindow {
  private readonly memory: HeightMemory;
  private table = new SlotTable(0);
  /** 各块的内容指纹（高度记忆的键）：用到才算（见 keyOf），整表新建时不逐块计算 */
  private keys: Array<string | undefined> = [];
  private doc?: ProseMirrorNode;
  private readonly subs = new Map<number, SubWindow>();
  private ranges: readonly BlockRange[] = [];
  private generation = 0;
  private layout: LayoutContext = { ...DEFAULT_LAYOUT };
  private origin = 0;
  private active = false;
  /** 该形态本该窗口化（渲染预览且开关开着）：只差一个有版面的宿主。 */
  private wanted = false;
  private mounted = false;
  /** 文档变过、变过的块还没实测：下一次对齐窗口前先量。 */
  private dirtyMeasure = false;
  /** 尺寸观察器正盯着的块（强引用，离开窗口时解除）。 */
  private readonly liveElements = new Set<Element>();
  /** 上一次量顶层块时在页面里的那些块元素：换窗途中据此分辨「一直在窗口里的块变高 / 变矮」和「刚随换窗挂上来的块」（见 measureTop）。 */
  private measuredTop = new Set<Element>();
  /** 此刻在窗口里、异步内容还没到位的顶层块（见 noteSettled）：离开窗口时高度退回估算。 */
  private readonly pending = new Set<number>();
  /**
   * 按地址落位时目标块还没到位（图片还在加载、公式 / 图表还没出图）：块序号与落位那一刻的输入序号。
   * 落点地址是在内容到位的版面上记下的，目标块到位、高度变了时视口顶落在它里面的深度占比不变（见 compensationShare）；
   * 读者一滚动、换了导航或块数变了就作废。
   */
  private landedUnsettled = { index: -1, input: -1 };
  /** 离开窗口时留 在页面里等出图的块：块序号 → 到期时刻（见 holdUnsettled）。 */
  private readonly holds = new Map<number, number>();
  private holdTimer: ReturnType<typeof setTimeout> | undefined;
  /** 上面的定时器是为多久之后设的：决定要不要为更早的到期重设。 */
  private holdTimerDelay: number | undefined;
  /** 输入法组字期间有对齐请求被压下：组字结束（compositionend）后补一次。 */
  private compositionPending = false;
  /** 组字期间发起的比例跳转（地图点击 / 拖动）：组字结束后再落位（见 revealAddress）。 */
  private pendingAddress: BlockAddress | 'end' | null = null;
  /** 控制器自己记的组字状态（compositionstart → compositionend）：不依赖 view.composing（见构造函数）。 */
  private composing = false;
  /** 最近一次按需换入（选区 / 点击落到窗口外的块）的起点：从追加事务到随后的对齐落定，整段主线程耗时。 */
  private materializeStartedAt = 0;
  private applyStat: BlockWindowApplyStats = { lastMs: 0, lastKind: 'swap', pins: 0, swaps: 0, maxPinMs: 0, maxSwapMs: 0, materializeMs: 0, maxMaterializeMs: 0, materializes: 0 };
  /** 各块类型的估算校准系数：实测高度槽 ÷ 估算高度槽的滑动平均（见 measure）。 */
  private readonly calibration = new Map<string, number>();
  /** 上一次重估全篇时各类型用的校准系数：系数相对它偏了 2% 以上才再重估（见 calibrate）。 */
  private readonly reestimated = new Map<string, number>();
  private calibrationDirty = false;
  /** 分批重估的游标（见 reestimate / stepReestimate）：-1 表示没有进行中的重估。 */
  private reestimateCursor = -1;
  /** 在途这一轮开始时的系数快照：收尾时据此判断途中是否真的漂了（见 stepReestimate）。 */
  private reestimateSnapshot: Map<string, number> | null = null;
  /** 本轮因途中系数漂移而连续重来的次数（有上限）。 */
  private reestimateRestarts = 0;
  /** 分批重估的起跑次数（每轮 +1）：门禁据此区分「同一轮内的滚动总高变化」与「重估收敛带来的变化」。 */
  private reestimateRuns = 0;
  /** 等读者停手的起跑定时器（见 reestimate）。 */
  private reestimateTimer: ReturnType<typeof setTimeout> | undefined;
  private disposed = false;
  private scheduled = false;
  private applying = false;
  /** 当前这条微任务对齐链里换窗的次数与是否已报告（见 scheduleSync 的保险丝）。 */
  private syncChain = 0;
  private syncChainReported = false;
  /** 换窗振荡熔断：最近 SWAP_WINDOW_MS 内各次滚动换窗的时刻（只按时刻过期，任何事件都不清零，见 admitSwap）。 */
  private swapTimestamps: number[] = [];
  /** 熔断冷却截止时刻（performance.now 口径）；0 表示没在冷却。 */
  private swapCooldownUntil = 0;
  /** 熔断累计触发次数（门禁与排障核对用）。 */
  private swapBreaks = 0;
  private swapResumeTimer: ReturnType<typeof setTimeout> | undefined;
  /** 文档改动后采用的区间越出了像素预算（窗口里粘贴一大段）：下一次对齐按视口重新框定一次。 */
  private reframe = false;
  private spacers: HTMLElement[] = [];
  /** 各合并占位按布局表应有的高度（写入时记下算法，核对时按此刻的表重算，见 spacerConsistency）。 */
  private readonly spacerTargets = new WeakMap<HTMLElement, () => number>();
  /** 窗口上下两端的合并占位（各自带着「载入」入口）；没有则为 null。 */
  private topSpacer: HTMLElement | null = null;
  private bottomSpacer: HTMLElement | null = null;
  /** 阅读锚点（ReadingAnchor）：此刻要保持的阅读位置——free / target / anchored / endPinned。 */
  private anchor: ReadingAnchor = { mode: 'free', generation: 0, index: -1, offset: 0, viewportTop: 0, input: 0 };
  /** 布局代次：排版环境变了、发起了新的导航、停用或重挂时前进。排好的帧回调与定时器带着排它们时的代次，对不上就是旧回调，作废。 */
  private epoch = 0;
  /** 排版代次：只在排版环境变了、布局表整表重建时前进（见 relayout）。等起跑的重估定时器按它判旧——程序化的导航（落点、恢复锚点）不推迟重估，真实滚轮另有停手判定。 */
  private relayoutEpoch = 0;
  /** 布局表在换窗之外变了（延迟到位的高度、校准重估、文档改动）：合并占位还没按新表重写，下一次提交时一并补（见 commitTable）。 */
  private layoutDirty = false;
  /** 本次换窗里 measureTop 为「视口顶之上的块变了高」补过的滚动量：参照物补偿要把它扣掉（见 apply）。 */
  private measureShift = 0;
  /**
   * 换窗途中暂缓补滚动的二级窗口容器（表格、长列表）：记下换窗前量的高度，占位行对齐之后（见 settleContainers）再判。
   * 合并占位行对齐会让容器的真实高度变动一两个排版单位；而竖跨十几万像素的容器，矩形高度读数按设备像素取整——
   * 真实只差一个单位，读数就差整整一个设备像素。100% 缩放下一个设备像素正是 1px，撞上「变了 ≥1px 才补」的门槛：
   * 对齐前补一次、对齐后读数回到原值却不回滚，表格里每换一次窗内容就下移 1px（真机 single-table-400k）。
   */
  private deferredContainers: Array<{ index: number; known: number; share: number }> = [];
  /** 贴底时自己写下的滚动位置：滚动事件带来的位置与它不同，就是用户或别的跳转在滚（见 sync）。 */
  private pinnedTop = -1;
  /** 各块类型实测到的外边距（px）：没量过的块按它补间隙。 */
  private readonly margins = new Map<string, { top: number; bottom: number }>();
  private firstMarginTop = 0;
  private lastMarginBottom = 0;
  private readonly listeners = new AbortController();
  private resizeObserver?: ResizeObserver;
  /** 根元素上的字号观察器：销毁时断开，否则每个用过的阅读面都留着一只，之后每次改字号空跑一遍。 */
  private styleObserver?: MutationObserver;
  private readonly observed = new WeakMap<Element, { parent: number; index: number }>();
  /** 量表格列宽用的隐形表宿主（见 lockColumns）；销毁时摘掉。 */
  private columnHost: HTMLElement | null = null;

  constructor(
    private readonly view: EditorView,
    private readonly scroller: HTMLElement,
    private readonly nodeViews: Record<string, unknown>,
    private readonly options: { overscanPx?: number; memory?: HeightMemory } = {},
  ) {
    this.memory = options.memory ?? sharedHeightMemory();
    this.scroller.addEventListener('scroll', () => this.sync(), { passive: true, signal: this.listeners.signal });
    if (typeof ResizeObserver !== 'undefined') {
      this.resizeObserver = new ResizeObserver(entries => this.resized(entries));
      this.resizeObserver.observe(this.scroller);
    }
    // 字号设置变化会改写根元素上的 CSS 变量：块高随之全变，实测值必须作废。
    if (typeof MutationObserver !== 'undefined' && view.dom.ownerDocument.documentElement) {
      this.styleObserver = new MutationObserver(() => this.relayout());
      this.styleObserver.observe(view.dom.ownerDocument.documentElement, { attributes: true, attributeFilter: ['style'] });
    }
    // 输入法组字期间不换窗（见 sync）：控制器自己跟踪组合事件，不依赖 ProseMirror 的内部状态
    //（CDP 仲裁的 IME 场景里组字文本已进文档、而 view.composing 仍报 false——只靠它会让组字中的块被换出重建、上屏丢字）。
    // 组字结束后把压下的对齐补上；稍等片刻再对齐，避开浏览器收尾组字的最后几次 DOM 变动。
    view.dom.addEventListener('compositionstart', () => { this.composing = true; }, { signal: this.listeners.signal });
    view.dom.addEventListener('compositionend', () => {
      this.composing = false;
      const address = this.pendingAddress;
      if (!this.compositionPending && !address) return;
      this.pendingAddress = null;
      this.compositionPending = false;
      // 压下的比例跳转先落位（落位自带一次对齐），再补上压着的对齐
      setTimeout(() => { if (address) this.revealAddress(address); this.scheduleSync(); }, 50);
    }, { signal: this.listeners.signal });
  }

  /** 视口上下各保留的余量（px）。 */
  get overscanPx(): number { return this.options.overscanPx ?? OVERSCAN_PX; }
  get isActive(): boolean { return this.active; }
  get windowGeneration(): number { return this.generation; }
  /** 当前呈现区间（只读副本），供门禁与排障核对。 */
  get windowRanges(): readonly BlockRange[] { return this.ranges; }
  /** 换窗振荡熔断的状态（只读）：最近一个时间窗内的换窗时刻、是否在冷却、累计触发次数。 */
  get oscillationGuard(): { recent: readonly number[]; cooling: boolean; breaks: number } {
    return { recent: [...this.swapTimestamps], cooling: performance.now() < this.swapCooldownUntil, breaks: this.swapBreaks };
  }
  /** 当前阅读锚点（只读副本）：门禁与排障核对用。 */
  get readingAnchor(): ReadingAnchor { return { ...this.anchor }; }
  /** 排版代次（只读）：只随排版环境变化（字号、宽度）前进，换窗不前进——渲染面快照的版本键用它判「刻度已变」。 */
  get layoutEpoch(): number { return this.relayoutEpoch; }
  /** 两态视图外壳是否挂在视图上（形态切换时不整篇重建的依据）。 */
  get isMounted(): boolean { return this.mounted; }

  /** 窗口里的真实块数与占位块数（真实块 = 主区间 + 选区钉住的块）；换窗 / 按需换入的主线程耗时统计；分批重估的在途状态（门禁等收敛用）；
   *  合并占位与布局表的一致性。 */
  stats(): BlockWindowStats {
    const presented = this.ranges.filter(range => range.parent < 0).reduce((sum, range) => sum + Math.max(0, range.last - range.first), 0);
    const pending = this.reestimateTimer !== undefined;
    return { presented, placeholders: Math.max(0, (this.doc?.childCount ?? 0) - presented), generation: this.generation, active: this.active, apply: this.applyStat,
      oscillation: { breaks: this.swapBreaks, cooling: performance.now() < this.swapCooldownUntil },
      reestimate: { cursor: this.reestimateCursor, pending, dirty: this.calibrationDirty, runs: this.reestimateRuns,
        settled: this.reestimateCursor < 0 && !pending && !this.calibrationDirty },
      spacers: this.spacerConsistency() };
  }

  /**
   * 窗口外的合并占位撑着滚动条总长：每个占位此刻写着的高度必须等于按当前布局表它该有的高度。
   * 只比写着的值、不量版面：行占位自带边框，边框盒本来就比写进去的高出一两个像素。门禁在读者停手、重估收敛后核对——
   * 总高会随重估收敛增减上千像素，拿总高的绝对下界判「塌陷」必误报，占位与表不一致才是塌陷本身。
   */
  private spacerConsistency(): { count: number; mismatched: number; maxDrift: number } {
    const unit = layoutUnitPx();
    let count = 0, mismatched = 0, maxDrift = 0;
    for (const element of this.spacers) {
      const target = this.spacerTargets.get(element);
      if (!target) continue;
      const drift = Math.abs(spacerUnitCount(element) * unit - target());
      count++;
      if (drift > SPACER_DRIFT_TOLERANCE_PX) mismatched++;
      if (drift > maxDrift) maxDrift = drift;
    }
    return { count, mismatched, maxDrift };
  }

  /**
   * 开始窗口化。外壳已在视图上（挂载时就按临时区间呈现）时只做实测与对齐；
   * 视图是整篇默认渲染时（从别的形态切来）先收一遍实测高度，再挂外壳按真实视口收拢——只整篇重建这一次。
   * 没有版面的宿主（脱离文档、尚未显示的窗口、测试环境）视口量不出来，窗口化无从谈起：保持整篇呈现，等有了版面再接管。
   */
  start(options: { mounted: boolean }): void {
    if (this.disposed || this.active) return;
    this.wanted = true;
    this.mounted = options.mounted;
    if (!(this.scroller.clientHeight > 0)) { this.unmount(); return; }
    this.readLayout();
    this.active = true;
    // 新的一轮：此前（停用期间）记下的锚点与排好的回调一并作废
    this.epoch++;
    this.anchor = this.freeAnchor();
    // 滚动位置的保持全部由本控制器负责：原生滚动锚定要到下一帧的排版才调整，和换窗时同一任务内的补偿叠加会补两次
    //（真机实测锚点跳转偏 518px）。关掉它；图片 / 公式加载引起的高度变化由尺寸观察自己补偿（见 resized）。
    this.scroller.style.overflowAnchor = 'none';
    // 滚动容器可被程序化聚焦（不进 Tab 顺序）：载入入口读到头之后焦点有处可留
    this.scroller.tabIndex = -1;
    this.trackDocument(this.view.state.doc);
    this.harvest();
    if (!this.mounted) {
      // 窗口标记先落进状态，再挂外壳：PM 整篇重建时按标记决定每块是真实结构还是占位
      this.ranges = this.desiredRanges();
      this.pushRanges();
      // 整篇重建会把滚动位置清掉（从即时渲染切回渲染预览就走这条路，真机实测行号 1576 → 139）。
      // 重建前整篇都在页面上：记下视口顶或其下的第一块及其顶边，重建后按它把位置放回去——
      // 与 apply() 的「参照物位移 = 滚动补偿」同一口径，否则下面的 align() 会按归零的视口把窗口换到文首。
      const anchor = this.topReference();
      this.mounted = true;
      this.view.setProps({ nodeViews: this.nodeViews as never });
      this.measure(false);
      this.updateSpacers();
      this.restoreReference(anchor);
      this.align();
      this.rememberReading();
      return;
    }
    const state = windowStateKey.getState(this.view.state);
    this.ranges = state?.mode === 'window' ? state.ranges : [];
    // 合并占位还没撑起高度：先只量不依赖占位的部分；容器高度等收拢后占位撑好再补量
    this.measure(false);
    this.dirtyMeasure = false;
    // 挂载时的临时区间是按估算给的，通常比真实视口需要的宽：立刻按真实视口收拢，再按实测核一轮
    this.apply(this.desiredRanges());
    this.align();
    this.rememberReading();
  }

  /** 停止窗口化，回到整篇的默认渲染（窗口关闭，或该形态不窗口化）。 */
  stop(): void {
    this.wanted = false;
    if (this.disposed || !this.active) return;
    this.active = false;
    this.unmount();
  }

  /**
   * 内核在形态切换时调用。两种形态共用同一文档与内核：渲染预览由窗口接管；即时渲染在按需视图开关开着时同样由窗口接管——
   * 外壳已在视图上，切换只改可编辑态、不整篇重建（此前每切到即时渲染一次就把整篇内容建进页面，密集文档阻塞近一分钟）。
   * 开关关着时即时渲染让位回整篇的默认渲染（对照用）；从整篇切回窗口化照旧只整篇重建这一次。
   */
  setRenderMode(mode: 'md' | 'wysiwyg'): void {
    const wanted = mode === 'md' ? isWindowingEnabled() : isWindowEditingEnabled();
    if (!wanted) { this.stop(); return; }
    if (this.active) return;
    this.start({ mounted: this.mounted });
  }

  /** 第 index 块当前登记的高度（px，实测或估算）：位置锚换算块内偏移用。 */
  blockHeight(index: number): number { return this.table.height(index); }

  /** 第 index 块顶边在文档里的位置（px，按布局表；窗口里的块是量准的）：门禁按内容对位时用。 */
  blockTop(index: number): number { return this.table.prefix(index); }

  /**
   * 门禁按内容对位用：把上方合并占位挪 px 像素（对齐到引擎的最小单位）。
   * 窗口外各块的高度是估的，窗口首块的位置与整篇呈现差出的零头，脚本写滚动位置补不了（浏览器把它量化到物理像素）；
   * 这里照差多少补多少，窗口里的块与整篇呈现才落在同一屏幕坐标上。只动占位的高度、不改布局表：下一次对齐照表复原。
   * 读者路径不会走到这里。没有上方合并占位（窗口从文首起）时无事可做。
   */
  shiftTopSpacer(px: number): boolean {
    const spacer = this.topSpacer;
    if (this.disposed || !spacer || !spacer.isConnected || !Number.isFinite(px)) return false;
    const units = Math.round(px / layoutUnitPx());
    if (!units) return false;
    setSpacerUnits(spacer, Math.max(0, spacerUnitCount(spacer) + units));
    return true;
  }

  /**
   * 读屏 / 键盘用户的按需载入（「辅助工具读取」）：把合并占位那一侧的
   * 下一批内容换进窗口，并把视口挪过去——「后面」从窗口后的第一块读起，「前面」读到先前窗口第一块为止。
   * 焦点原本在载入入口上时，交给同一侧新的入口：连续按 Tab / 回车能一段一段读下去。
   */
  loadAdjacent(side: 'before' | 'after'): void {
    const doc = this.doc, top = mainRange(this.ranges, -1);
    if (this.disposed || !this.active || !doc || !top) return;
    // 读者的主动导航：旧的锚点 / 贴底与排好的回调作废，视口落定后再记新的
    this.epoch++;
    this.anchor = this.freeAnchor();
    const active = this.scroller.ownerDocument.activeElement;
    const keepFocus = !!active && active.closest(`.${MORE_CLASS}`) !== null;
    if (side === 'after') {
      if (top.last >= doc.childCount) return;
      this.scrollToBlock(top.last);
    } else {
      if (top.first <= 0) return;
      const index = top.first - 1;
      this.ensureAround(index);
      const rect = this.blockElement(index)?.getBoundingClientRect();
      if (!rect) return;
      this.scroller.scrollTop += rect.bottom - this.scroller.getBoundingClientRect().bottom;
      this.sync();
    }
    if (keepFocus) {
      const next = (side === 'after' ? this.bottomSpacer : this.topSpacer)?.querySelector<HTMLElement>(`.${MORE_CLASS}`) ?? null;
      // 那一侧已经读到头、没有入口了：焦点留在阅读面上（滚动容器可聚焦），键盘继续可用
      if (next) refocusLoadControl(next);
      else this.scroller.focus({ preventScroll: true });
    }
  }

  /** 摘掉外壳，回到整篇的默认渲染。先把窗口状态置回 full（外壳原样复用，不重建），再让 PM 用默认渲染整篇重建一次——不先展开占位。 */
  private unmount(): void {
    this.epoch++;
    this.anchor = this.freeAnchor();
    // 整篇呈现不再按布局表排版：待补的合并占位重写一并作废
    this.layoutDirty = false;
    this.scroller.style.overflowAnchor = '';
    this.scroller.removeAttribute('tabindex');
    this.unlockColumns();
    if (this.mounted) {
      this.mounted = false;
      this.view.dispatch(this.view.state.tr.setMeta(windowStateKey, windowState('full', [], this.view.state.doc, ++this.generation)));
      this.view.setProps({ nodeViews: undefined });
    }
    for (const element of this.spacers) clearSpacer(element);
    this.spacers = [];
    this.ranges = [];
    // 整篇呈现不再按布局表排版：在途的分批重估若继续，会按估算差值平白改滚动位置
    this.cancelReestimate();
    for (const element of this.liveElements) this.resizeObserver?.unobserve(element);
    this.liveElements.clear();
    this.measuredTop.clear(); // 同理：不留对已摘下的块的强引用
    this.releaseHolds();
  }

  /** 文档变了：布局表按新文档更新（未变的块保留实测值）。变过的块先按记忆或估算登记，下一次对齐窗口前再实测。 */
  trackDocument(doc: ProseMirrorNode): void {
    if (doc === this.doc) return;
    const previous = this.doc;
    this.doc = doc;
    this.dirtyMeasure = true;
    this.layoutDirty = true;
    if (previous) this.remapAnchor(previous, doc);
    if (!previous || previous.childCount !== doc.childCount) {
      const { prefix, delta } = this.spliceTable(previous, doc);
      this.observedIndexShift(prefix, delta);
      // 块数变了（插入、删除、粘贴）：留块、未到位名单、在途的分批重估和手里的区间都按块序号记账，对不上新文档了——
      // 留块放开、名单清空、重估作废（新表已按当前系数写好）、区间收进新文档。
      this.releaseHolds();
      this.pending.clear();
      this.landedUnsettled.index = -1;
      this.cancelReestimate();
      this.clampRanges();
    } else {
      for (let index = 0; index < doc.childCount; index++) {
        if (doc.child(index) !== previous.child(index)) {
          this.writeEstimate(index);
          // 这一块与它前一块的间隙都牵涉到它的外边距：量过的值作废
          this.table.forgetGap(index);
          this.table.forgetGap(index - 1);
        }
      }
    }
    // 二级窗口的容器：还是同一个节点、只是上方的增删把它挪了位置，就按身份跟着挪（表与实测行高原样保留）；
    // 这个位置上换了别的容器（表格 / 列表被编辑）：按新容器重建；不再是带二级窗口的容器：旧位置的表作废，下次按需重建（行高有记忆兜底）
    const movedSubs: Array<[number, SubWindow]> = [];
    for (const [parent, sub] of this.subs) {
      if (doc.nodeAt(parent) === sub.container) continue;
      const moved = this.locateBlock(sub.container);
      if (moved >= 0) { this.subs.delete(parent); sub.parent = moved; movedSubs.push([moved, sub]); continue; }
      const container = doc.nodeAt(parent);
      if (!container || !isChildContainer(container)) { this.subs.delete(parent); continue; }
      this.rebuildSub(sub, container);
    }
    for (const [parent, sub] of movedSubs) this.subs.set(parent, sub);
  }

  /**
   * 块数变了：布局表按「没动过的前缀 / 后缀」增量重建（SlotTable.spliceCopy），只给新出现的块写估算；
   * 返回没动过的前缀块数与块数的变化量。PM 节点不可变：没被改动的前后两段在新文档里仍是同一批对象，按身份就认得出来。
   * 此前块数一变就整表重建、全部实测值作废、逐块重估——每敲一个回车就是一次全篇扫描。
   */
  private spliceTable(previous: ProseMirrorNode | undefined, doc: ProseMirrorNode): { prefix: number; delta: number } {
    const count = doc.childCount;
    if (!previous) {
      this.table = new SlotTable(count);
      this.keys = [];
      for (let index = 0; index < count; index++) this.writeEstimate(index, false);
      return { prefix: 0, delta: count };
    }
    const before = previous.childCount;
    let prefix = 0;
    while (prefix < before && prefix < count && previous.child(prefix) === doc.child(prefix)) prefix++;
    let suffix = 0;
    while (suffix < before - prefix && suffix < count - prefix && previous.child(before - 1 - suffix) === doc.child(count - 1 - suffix)) suffix++;
    this.table = SlotTable.spliceCopy(this.table, prefix, suffix, count);
    this.keys = [...this.keys.slice(0, prefix), ...new Array<string>(count - prefix - suffix), ...this.keys.slice(before - suffix)];
    for (let index = prefix; index < count - suffix; index++) this.writeEstimate(index);
    // 前缀末块之后换了别的块：两者之间的间隙按外边距折叠规则重估（量过的值牵涉的是旧邻块）
    if (prefix > 0 && prefix < count) {
      this.table.forgetGap(prefix - 1);
      this.table.set(prefix - 1, this.table.height(prefix - 1),
        collapsedGapPx(this.marginBottomEstimate(doc.child(prefix - 1).type.name), this.marginTopEstimate(doc.child(prefix).type.name)));
    }
    return { prefix, delta: count - before };
  }

  /**
   * 块数变了：尺寸观察器盯着的顶层块的序号跟着平移。在观元素按旧序号记账，上方的增删把它们挪了位——
   * 不平移的话随后的尺寸通知会把高度写进错误的槽位、并按错位的「顶边在视口顶之上」判定去改滚动位置，与滚动监听互相触发。
   * 页面子元素与文档块一一对应时按身份核对（元素就在 children[旧序号 + 变化量] 处，原地改写的块仍在原序号处）；
   * 对不上或越界的解除观察，进窗口时再登记。前缀里没动过的块不受影响。
   */
  private observedIndexShift(prefix: number, delta: number): void {
    const doc = this.doc;
    if (!delta || !doc) return;
    const children = this.view.dom.children;
    const aligned = children.length === doc.childCount;
    for (const element of this.liveElements) {
      const where = this.observed.get(element);
      if (!where || where.parent >= 0 || where.index < prefix) continue;
      const index = aligned && children[where.index + delta] === element ? where.index + delta
        : aligned && children[where.index] === element ? where.index : -1;
      if (index < 0 || index >= doc.childCount) { this.stopObserving(element); continue; }
      where.index = index;
    }
  }

  /** 按节点身份找它此刻的文档位置（块之前的位置；没被改动的块在新文档里仍是同一对象）；找不到为 -1。 */
  private locateBlock(node: ProseMirrorNode): number {
    const doc = this.doc;
    if (!doc) return -1;
    let at = 0;
    for (let index = 0; index < doc.childCount; index++) {
      const child = doc.child(index);
      if (child === node) return at;
      at += child.nodeSize;
    }
    return -1;
  }

  /**
   * 把手里的区间收进新文档。窗口状态插件在文档变化时已按事务把区间端点映射到新文档（window-plugin.ts 的 remapRange），
   * 页面也是按它呈现的：这里照它采用。只按块数钳位不够——上方或窗口里删掉几块，区间整体前移，控制器却还拿旧序号量测，
   * 会把合并占位当成块量进布局表，随后的对齐把窗口换错、补偿把视口甩开（二次错位换窗）。
   * 插件不在窗口态（整篇呈现）时退回按块数钳位：全选删除、整段删除之后旧区间可能整个落在文档之外——
   * 拿它去量测会越界抛错（doc.child），而且 dirtyMeasure 留着，此后每次对齐都在同一处抛、窗口不再跟随视口。
   * 空掉的区间丢弃；主区间没了就退到光标所在的块（文档至少有一块）。
   */
  private clampRanges(): void {
    const doc = this.doc;
    if (!doc) { this.ranges = []; return; }
    const mapped = windowStateKey.getState(this.view.state);
    if (mapped?.mode === 'window') {
      // 照映射后的区间采用，不截窄：页面就是按它呈现的。此前按映射前的宽度截回，控制器区间比插件状态（也就是页面）窄一块——
      // 随后按控制器区间去写下方合并占位，目标是已呈现的真实块而不是占位，写不进去、旧的又被撤掉，滚动条总高瞬间塌陷数千像素，
      // 浏览器钳制滚动位置、触发滚动、换窗、再塌——整页锁死（在代码块下方按回车分段即触发）。
      const adopted = mapped.ranges.filter(range => range.last > range.first);
      const top = mainRange(adopted, -1), before = mainRange(this.ranges, -1);
      if (top) {
        this.ranges = adopted;
        // 窗口里一次插入多块（如粘贴一大段）：下一次对齐按视口重新框定
        this.reframe = !!before && top.last - top.first > before.last - before.first + REFRAME_EXTRA_BLOCKS;
        return;
      }
      // 主区间被删空：退到下面按块数钳位的口径（落到光标所在的块）
    }
    const count = doc.childCount;
    const clamped: BlockRange[] = [];
    for (const range of this.ranges) {
      if (range.parent >= 0) continue;
      const first = Math.min(range.first, count), last = Math.min(range.last, count);
      if (last > first) clamped.push({ parent: -1, first, last });
    }
    if (!clamped.length && count > 0) {
      const index = Math.max(0, Math.min(topBlockIndexAt(doc, this.view.state.selection.head), count - 1));
      clamped.push({ parent: -1, first: index, last: index + 1 });
    }
    this.ranges = clamped;
  }

  /** 文档位置 pos 所在顶层块的序号。 */
  blockIndexAt(pos: number): number {
    return this.doc ? topBlockIndexAt(this.doc, pos) : 0;
  }

  /**
   * 视口顶的块地址：顶层块序号 + 块内偏移（px）。读的是页面里真实的几何，不经估算——
   * 窗口外的块高度是估的，从文档顶累加会有误差；窗口里的块都是量准的。
   * top 是这一块顶边相对视口顶的位置（px）：跨着视口顶时与 −offset 互为相反数；视口顶落在块间间隙里时 offset 记 0、
   * top 是正的（块顶还在视口顶之下）——锚点保持按它核位置（见 rememberReading）。
   */
  addressAtTop(): { index: number; offset: number; height: number; top: number } | null {
    const top = mainRange(this.ranges, -1);
    if (!this.active || !top) return null;
    const base = this.base();
    const viewportTop = this.scroller.scrollTop - this.origin;
    for (let index = top.first; index < top.last; index++) {
      const rect = this.blockElement(index)?.getBoundingClientRect();
      if (!rect || !(rect.height > 0)) continue;
      const y = rect.top - base;
      if (y + rect.height > viewportTop + 0.5) return { index, offset: Math.max(0, viewportTop - y), height: rect.height, top: y - viewportTop };
    }
    return null;
  }

  /**
   * 选区 [from, to) 是否碰到不在页面里的内容：窗口外的块，或带二级窗口的容器里窗口外的行 / 项。
   * 页面选区的文本会跳过它们——这种选区的「复制选区」要改从文档模型取文本（见 MarkdownSurface.copySelectionText）。
   */
  selectionSpansHidden(from: number, to: number): boolean {
    const doc = this.doc;
    if (!doc || !this.active || from >= to) return false;
    const presented = (parent: number, index: number): boolean =>
      this.ranges.some(range => range.parent === parent && index >= range.first && index < range.last);
    const first = topBlockIndexAt(doc, from), last = topBlockIndexAt(doc, to - 1);
    for (let index = first; index <= last; index++) {
      if (!presented(-1, index)) return true;
      const parent = topBlockSpan(doc, index)!.from;
      if (!this.ranges.some(range => range.parent === parent)) continue;
      const container = doc.child(index), starts = childStarts(container);
      for (let child = 0; child < container.childCount; child++) {
        const childFrom = parent + 1 + starts[child]!, childTo = parent + 1 + starts[child + 1]!;
        if (childFrom < to && childTo > from && !presented(parent, child)) return true;
      }
    }
    return false;
  }

  /**
   * 窗口对齐到当前视口（滚动、尺寸变化、文档或选区变化后调用）。
   * 带迟滞：现有区间还盖着「视口加余量」就不动 DOM，等余量用掉一部分、盖不住了才换窗——
   * 否则每滚过一个块边界都要换一次窗。
   */
  sync(): void {
    if (this.disposed || !this.active || this.applying) return;
    this.scheduled = false;
    // 输入法正在组字：这一轮不换窗——ProseMirror 正往组字的块里回写，此刻重建 DOM 会让组字断裂；组字结束后补一次（见构造函数）
    if (this.view.composing || this.composing) { this.compositionPending = true; return; }
    // 贴底期间位置被挪动（用户滚动、别的跳转）：贴底结束，之后按参照块保持内容不动。
    // 自己写的滚动位置不算（stickToEnd 先登记再写，见 compensate）：程序化补偿引发的 scroll 事件不得自我取消。
    // 位置仍停在滚动范围的最底也不算：上方块高的修正让总高缩小时，浏览器在排版时就把滚动位置钳到新的最底——
    // 那不是别人在滚。只重新登记、继续贴底；解除的话，随后视口内的长高就无人补偿
    //（真机：点地图到末端后停手，末块一度离视口底 303px、锚点位移 399px）。
    if (this.anchor.mode === 'endPinned') {
      const max = Math.max(0, this.scroller.scrollHeight - this.scroller.clientHeight);
      if (Math.abs(this.scroller.scrollTop - this.pinnedTop) > 0.5) {
        if (Math.abs(this.scroller.scrollTop - max) <= 1) this.pinnedTop = this.scroller.scrollTop;
        else this.releaseAnchor();
      }
    }
    this.align();
    // 对齐没换窗、布局表却在换窗之外变过（文档改动、一次做完的重估）：合并占位此刻按新表重写并补偿
    if (this.layoutDirty) this.commitTable();
    this.rememberReading();
  }

  /**
   * 记下视口顶在读的地址（anchored）：此刻版面是一致的（滚动、换窗、尺寸补偿都已落定）。读不到（视口整屏落在尚未呈现的区域）就保留上一次的。
   * 落点中（target）与贴底（endPinned）由各自的入口定锚点，不在这里改写；落定后由入口强制记一次（force）。
   *
   * 锚点的保持是闭环的：锚块还在页面里、位置只差不到一个物理像素，就不改写锚点，按它此刻的真实位置把差值纠回去。
   * 此前每次对齐都按此刻的几何重记，补偿的取整残差被一次次吸收进锚点：引擎把滚动位置取整到物理像素（设备像素比例 1.25 时是 0.8px），
   * 每批校准重估的补偿都留下零点几像素，十几批下来视口顶在读的内容漂出 1–2px（真机：点地图到中段后停手，位移 2.32px）。
   * 残差把只剩一线可见的锚块推到视口顶之外时也一样：地址查询虽已改报下一块，仍先按原块纠回，不能把边界跨过误认成读者滚动。
   * 图片 / 公式晚到长高时，插件同步可能先于尺寸补偿看到几十像素的瞬态位移：还有未入表的尺寸变化就保留原锚点等补偿，不把这一刻记成新位置。
   * 位置差超过一个物理像素加判据余量且没有待补偿的尺寸变化、或锚块已换出页面：那才是新的阅读位置，按此刻在读的地址记。
   */
  private rememberReading(force = false): void {
    const mode = this.anchor.mode;
    if (!force && (mode === 'endPinned' || mode === 'target')) return;
    const anchor = this.anchor;
    if (!force && mode === 'anchored') {
      const element = this.blockElement(anchor.index);
      const rect = element?.getBoundingClientRect();
      if (element && rect && rect.height > 0 && !element.classList.contains(PLACEHOLDER_CLASS)) {
        const error = rect.top - this.scroller.getBoundingClientRect().top - anchor.viewportTop;
        const step = scrollStepPx();
        // 误差在「一个量化步 + 判据余量」以内：这是补偿取整留下的残差，锚点不动，按真实位置纠回去。
        // 不足半格的差写下去也是原地踏步（引擎照样取整回来），不写——布局读数的 1/64 噪声不会被当成位置；
        // 半格及以上写回，让引擎进一格。两种情况都不重记锚点。
        if (Math.abs(error) <= step + 1) { if (Math.abs(error) >= step / 2) this.scroller.scrollTop += error; return; }
        // 超过余量且页面里还有没写回布局表的尺寸变化：这是晚到内容先把版面挪了、尺寸补偿尚未到的瞬态。
        // 保留原锚点等 resized / commitTable 补偿；此刻改记会把补偿前后的两个地址都变成漂移（真机 late-image）。
        // 没有待补偿变化的普通大跳转、以及锚块自身长高的场景不在这里截住。
        if (this.hasPendingResize()) return;
      }
    }
    const address = this.addressAtTop();
    if (!address) { if (mode === 'target') this.anchor = this.freeAnchor(); return; }
    this.anchor = this.anchoredAt(address.index, address.offset, address.top);
  }

  /** 页面里是否有尚未写回布局表的尺寸变化（只在补偿前的大位移分支里调用，避免平常滚动重复量整窗）。 */
  private hasPendingResize(): boolean {
    for (const element of this.liveElements) {
      const where = this.observed.get(element);
      if (!where || !element.isConnected || (element as HTMLElement).hidden || element.classList.contains(PLACEHOLDER_CLASS)) continue;
      const table = where.parent < 0 ? this.table : this.subs.get(where.parent)?.table;
      if (!table) continue;
      const before = table.height(where.index);
      const height = snapToLayout(element.getBoundingClientRect().height);
      if (before > 0 && height > 0 && height !== before) return true;
    }
    return false;
  }

  /** 没有要保持的位置。 */
  private freeAnchor(): ReadingAnchor {
    return { mode: 'free', generation: this.epoch, index: -1, offset: 0, viewportTop: 0, input: userScrollVersion(this.scroller) };
  }

  /** 版面一致时视口顶在读的地址：top 是这一块此刻相对视口顶的真实位置（缺省按块内偏移折算）。 */
  private anchoredAt(index: number, offset: number, top = -offset): ReadingAnchor {
    return { mode: 'anchored', generation: this.epoch, index, offset, viewportTop: top, input: userScrollVersion(this.scroller) };
  }

  /** 贴底：视口顶此刻在读的地址照记，恢复时只看底边。 */
  private pinnedAnchor(): ReadingAnchor {
    const address = this.addressAtTop();
    const last = Math.max(0, (this.doc?.childCount ?? 1) - 1);
    return { mode: 'endPinned', generation: this.epoch, index: address?.index ?? last, offset: address?.offset ?? 0, viewportTop: address ? address.top : 0, input: userScrollVersion(this.scroller) };
  }

  /** 贴底结束（位置被别人挪动、新的导航）：回到 free，视口落定后再记此刻在读的地址。 */
  private releaseAnchor(): void {
    this.anchor = this.freeAnchor();
  }

  /**
   * 程序化的滚动补偿（留块到位、延迟高度）：贴底中只保持底边——相对挪动会让随后的滚动事件把贴底当成别人在滚而结束；
   * 真机上的 scroll 事件晚一帧派发，那时贴底已经结束、视口也离开了文末。
   */
  private compensate(delta: number): void {
    if (this.anchor.mode === 'endPinned') { this.stickToEnd(); return; }
    this.scrollBy(delta);
  }
  /**
   * 按物理像素网格写滚动位置。引擎把 scrollTop 量化到设备像素（dpr 1.25 时 0.8 CSS px 一档），
   * 读回来的位置与写进去的分数值不等：一次补偿留下的残差会在随后的分批重估里被再补一次，
   * 真机实测表现为落定 400 ms 之后一次约 1.2 px 的瞬时偏移（用户看不见，但「停手后位移 ≤1 px」的判据会超限）。
   * 写入前把目标位置吸附到最近一格，补偿量正负一致、不引入半格残差。
   */
  private scrollBy(delta: number): void {
    if (!delta) return;
    const dpr = this.scroller.ownerDocument.defaultView?.devicePixelRatio || 1;
    const unit = 1 / dpr;
    this.scroller.scrollTop = Math.round((this.scroller.scrollTop + delta) / unit) * unit;
  }

  /**
   * 布局表在换窗之外变了：同一任务里按新表重写合并占位，再按有效锚点补偿一次（ReadingAnchor「异步校准一次提交布局与占位」）。
   * 只改表不重写占位：滚动条总长与窗口里的位置停在旧表上，按表差补的滚动位置反而把读者眼前的内容挪走
   *（真机万块文档一轮分批重估漂移上千像素，直到下一次换窗才突然对齐）。布局表与真实占位各补一次同样挪走内容：这里只按占位
   * 撑开前后参照物的位移补这一次。贴底中只保持底边。
   */
  private commitTable(): void {
    if (this.disposed || !this.active || !this.layoutDirty) return;
    this.layoutDirty = false;
    if (!this.doc || !mainRange(this.ranges, -1)) return;
    if (this.anchor.mode === 'endPinned') { this.writeSpacers(); this.alignTopSpacer(); this.stickToEnd(); return; }
    // 参照物：换窗前后都在页面里、位于视口顶或其下的第一块（与 apply 同一口径）——它的顶边位移就是内容的位移
    const reference = this.reference(this.ranges);
    const before = reference?.resolve()?.getBoundingClientRect().top;
    this.writeSpacers();
    this.alignTopSpacer();
    const after = reference?.resolve()?.getBoundingClientRect().top;
    const delta = scrollCompensation(before, after);
    if (delta) this.scroller.scrollTop += delta;
    // 补偿按参照物量、引擎又把滚动位置取整到物理像素：再按锚点块的真实位置核一次，残差不留给下一批去累加
    this.rememberReading();
  }

  /**
   * 文档变了：锚点的块地址跟着映射（ReadingAnchor「换文档修订时取消或映射」）。PM 节点不可变——没被改动的块在新文档里
   * 仍是同一个对象，按身份找它的新序号，等价于按事务映射块地址。目标被删或原地改写时由编辑意图接管：锚到同一序号上顶上来的那一块
   *（删块后其后的块前移；原地改写就是改写后的块），是删块就把块内位置归零。贴底不记块内位置，不必映射。
   */
  private remapAnchor(previous: ProseMirrorNode, doc: ProseMirrorNode): void {
    const anchor = this.anchor;
    if (anchor.mode !== 'anchored' && anchor.mode !== 'target') return;
    const index = anchor.index;
    const old = index >= 0 && index < previous.childCount ? previous.child(index) : null;
    if (!old) { this.anchor = this.freeAnchor(); return; }
    if (doc.childCount === previous.childCount && doc.child(index) === old) return; // 这一块没动
    /** 按节点身份在新文档里找序号：PM 节点不可变，没被改动的块在新文档里仍是同一个对象。 */
    const locate = (node: ProseMirrorNode | null | undefined): number => {
      if (!node) return -1;
      for (let at = 0; at < doc.childCount; at++) if (doc.child(at) === node) return at;
      return -1;
    };
    const same = locate(old);
    if (same >= 0) { anchor.index = same; return; } // 上方删块 / 插块：同一块前移或后移，块内位置不变
    // 锚点块自己的位置上换了别的节点：前后邻块都没挪就是原地改写（在里面输入），视口顶的位置与块内位置照旧
    const beforeHolds = index === 0 || locate(previous.child(index - 1)) === index - 1;
    const afterHolds = index + 1 >= previous.childCount || locate(previous.child(index + 1)) === index + 1;
    if (beforeHolds && afterHolds) return;
    // 删块（锚点块连同前后的块一起被删）：锚到顶上来的那一块——原第 index+1 块顶到视口顶，块内位置归零。
    // 事务的删除边界若落在邻块里面，PM 会把邻块换成内容相同的新节点，按身份找不到；删除不改变其后存活块的相邻关系，
    // 由后面第一个还活着的旧块（原第 after 块 ↔ 新第 at 块）倒推：原第 index+1 块落在 at − (after − index − 1)。
    for (let after = index + 1; after < previous.childCount; after++) {
      const at = locate(previous.child(after));
      if (at < 0) continue;
      anchor.index = Math.max(0, at - (after - index - 1)); anchor.offset = 0; anchor.viewportTop = 0;
      return;
    }
    // 后面没有存活的块（文末被删空）：落到最后一块的块顶
    const last = doc.childCount - 1;
    if (last >= 0) { anchor.index = last; anchor.offset = 0; anchor.viewportTop = 0; return; }
    this.anchor = this.freeAnchor();
  }

  /**
   * 反复对齐直到窗口盖住视口加余量（见 align）。每次换窗都把新进入窗口的块量准并写回布局表，
   * 所以下一轮按真实高度算出的区间才是可信的；估算与实际差得越多，需要的轮数越多。
   */
  private align(): void {
    // 熔断冷却中不换窗：冷却期满由 admitSwap 排好的补对齐再来
    if (performance.now() < this.swapCooldownUntil) return;
    for (let pass = 0; pass < ALIGN_PASSES; pass++) {
      const desired = this.desiredRanges();
      // 现有区间里有目标区间不再包含的顶层块（留到出图的块已经到位或到期）：不等迟滞，立刻换窗把它换出去
      if (this.staleRanges(desired)) { this.apply(desired); continue; }
      // 文档改动采用的区间越出了像素预算（窗口里粘贴一大段），或占位目标与页面呈现不一致被保留：按视口重新框定一次，之后照常迟滞
      if (this.reframe) { this.reframe = false; this.apply(desired); continue; }
      if (rangesCover(this.ranges, desired)) return;
      // 迟滞：完整余量的区间没被盖住时，再看「视口 + 迟滞余量」（被选区钉住的块照旧必须立刻在页面里）——
      // 还盖着就先不动 DOM，等余量真的用到只剩迟滞余量再换。钉住的块或二级窗口的行有变化的，照常立刻换。
      if (rangesCover(this.ranges, this.desiredRanges(SWAP_SLACK_PX))) return;
      this.apply(desired);
    }
  }

  /** 现有区间里的某个顶层块不在任何目标区间里了（留到出图的块已经到位或到期）。
   *  只看主区间之外的独立单块区间（留块、钉住块）：主区间自己的首尾随滚动位置微调是常态，
   *  若也按「立刻换出」处理，换窗里的参照物补偿一改滚动位置，下一轮主区间又变、又立刻换——来回摆动不收敛
   *  （真机：隐藏表格后向上滚，每笔滚轮触发 3–4 次换窗、位置抖 150–200px，第 13 笔主线程卡死两分钟）。 */
  private staleRanges(desired: readonly BlockRange[]): boolean {
    const main = mainRange(this.ranges, -1);
    return this.ranges.some(have => have.parent < 0 && have !== main
      && !desired.some(want => want.parent === have.parent && want.first <= have.first && have.last <= want.last));
  }

  /**
   * 把对齐排进微任务：视图更新进行中不能派发事务。
   * 换窗 → 派发 → 插件更新 → 这里再排对齐 → 对齐再换窗，是跨微任务的一条链；对齐自己每一轮至多 ALIGN_PASSES 次，
   * 跨微任务没有上界——收敛全靠迟滞，一旦出现振荡就是整页冻结。这里加一道保险丝：一条链里换窗超过
   * SYNC_CHAIN_MAX_APPLIES 次就停掉这条链并报告，等下一次读者操作（滚动、缩放、选区）再对齐。
   * 链的起点是换窗之外触发的对齐请求（滚动、尺寸通知、选区、跳转），从那里重新计数。
   */
  scheduleSync(): void {
    if (this.disposed || !this.active) return;
    // 计数在「已排过」的判断之前：同一条对齐链里的每一次换窗都要计入，否则一轮对齐里的多次换窗只算一次
    if (this.applying) {
      this.syncChain++;
      if (this.syncChain > SYNC_CHAIN_MAX_APPLIES) {
        if (!this.syncChainReported) {
          this.syncChainReported = true;
          console.warn(`Markdown 阅读面：视口窗口在一条对齐链里换了 ${this.syncChain} 次仍未收敛，已停下；滚动或调整窗口后重新对齐`);
        }
        return;
      }
    } else {
      this.syncChain = 0;
      this.syncChainReported = false;
    }
    if (this.scheduled) return;
    this.scheduled = true;
    queueMicrotask(() => this.sync());
  }

  /**
   * 呈现 position 所在的块及其邻域（跳转、查找、大纲、页内锚点用：目标在窗口外时先换窗）。返回所在的顶层块序号。
   * 目标在带二级窗口的容器里时，连同它所在的子块一起呈现。
   */
  revealPosition(position: number): number {
    const doc = this.doc;
    if (!doc || !this.active) return 0;
    // 新的导航（地图、查找、大纲）：旧的锚点 / 贴底与排好的回调作废；视口落定后由随后的对齐记下新的
    this.epoch++;
    this.landedUnsettled.index = -1;
    this.anchor = this.freeAnchor();
    const index = topBlockIndexAt(doc, position);
    this.ensureAround(index, position);
    this.ensureChildAround(index, position);
    return index;
  }

  /**
   * 跳到文末（Ctrl+End）：呈现文末的块，视口底边贴到文档底边，并保持贴底。
   * 窗口外的块高度起初是估的，跳过去换窗时才量准：按「视口顶的参照块不动」补偿，视口离文末就会差出
   * 一段估算误差（真机实测 124px，再按一次才到底）。贴底期间每次换窗、每个块的高度修正之后都重新贴底，
   * 直到用户滚动或别的跳转挪动了位置。
   */
  revealEnd(): void {
    const doc = this.doc;
    if (!doc || !this.active) return;
    this.revealPosition(doc.content.size - 1);
    this.anchor = this.pinnedAnchor();
    this.stickToEnd();
    this.align();
  }

  private stickToEnd(): void {
    // 先登记目标位置再写：滚动事件若是同步派发的，sync 不会把这一次当成别人在滚而结束贴底
    this.pinnedTop = Math.max(0, this.scroller.scrollHeight - this.scroller.clientHeight);
    this.scroller.scrollTop = this.scroller.scrollHeight;
    this.pinnedTop = this.scroller.scrollTop;
  }

  /**
   * 按模型地址落位（地图 / 缩略图的比例跳转「点击、拖动与迟到的排版」第 2 步）：
   * 同一次任务里先换入目标块与它所在的子块，再按真实偏移把块顶滚到视口顶——交互处理结束后的第一次绘制
   * 就已有目标正文，不落在合并占位上；文末走 revealEnd（贴底并保持）。只动呈现：选区、焦点与撤销栈原样。
   * 输入法组字期间不换窗（同 sync）：组字中的块被换出重建会让上屏丢字，记下目标，组字结束后再落位。
   */
  revealAddress(target: BlockAddress | 'end'): void {
    if (this.disposed || !this.active) return;
    if (this.view.composing || this.composing) { this.pendingAddress = target; return; }
    if (target === 'end') { this.revealEnd(); return; }
    this.scrollToBlock(target.index, target.offset, target.position);
  }

  /**
   * 把第 index 块的顶边（加 offset 像素）滚到视口顶，落点不依赖估算：先呈现，再按实测几何滚动，
   * 新进入窗口的块量准后再核一轮，直到块的位置不再变。
   * 给了 position（目标在块内的模型位置）：目标在带二级窗口的容器里时，落定途中它所在的行一直在页面里（见 ensureAround）。
   */
  scrollToBlock(index: number, offset = 0, position?: number): boolean {
    const doc = this.doc;
    if (!doc || !this.active || !(index >= 0 && index < doc.childCount)) return false;
    // offset 与 addressAtTop 同一口径：块顶在视口顶上方多少像素（块顶在视口顶下方则为负，被钳成 0）。
    // 落点：块顶放到视口顶上方 offset 处 → scrollTop += (rect.top − scrollerTop) + offset。
    // 此前写的是 rect.top − base() + offset，而 base() 已含 origin（阅读栏上内边距），等于多减了一次 origin：
    // 从别处跳到同一块时落点比首次低一个阅读栏上内边距（真机 32px；标题滚到贴近视口顶后切回就被挪动这么多）。
    const fromTop = Math.max(0, offset);
    // 新的导航：旧的锚点 / 贴底与排好的回调作废，锚点先是这个落点（target）——落定途中对齐引发的记读不把它改写成半路的地址
    this.epoch++;
    this.anchor = { mode: 'target', generation: this.epoch, index, offset: fromTop, viewportTop: -fromTop, input: userScrollVersion(this.scroller) };
    const scrollerTop = this.scroller.getBoundingClientRect().top;
    try {
      for (let pass = 0; pass < LANDING_PASSES; pass++) {
        this.ensureAround(index, position);
        const element = this.blockElement(index);
        const rect = element?.getBoundingClientRect();
        if (!element || !rect) return false;
        this.scroller.scrollTop = Math.max(0, rect.top - scrollerTop + this.scroller.scrollTop + fromTop);
        this.sync();
        if (Math.abs(element.getBoundingClientRect().top - scrollerTop + fromTop) < 1) return true;
      }
      return true;
    } finally {
      // 落定（或落不下去）：记下此刻视口顶在读的地址
      this.rememberReading(true);
      // 目标块此刻还没到位：记下它，到位后视口顶落在它里面的深度占比不变（见 compensationShare）
      const element = this.blockElement(index);
      this.landedUnsettled = { index: element?.isConnected && hasUnsettledContent(element) ? index : -1, input: userScrollVersion(this.scroller) };
    }
  }

  /**
   * 阅读栏的上内边距变了之后由宿主调用（写作模式开关留白）。内边距是内容坐标的原点：重读它、把滚动位置平移同样的量
   * （视口顶对着的块不动），再按新原点重摆合并占位，并推进排版代次——右轨的刻度按它判断原点已变。
   * 文档没在窗口化时只记下新原点，接管时自然按它计算。
   */
  refreshOrigin(): void {
    if (this.disposed) return;
    const previous = this.origin;
    this.origin = parseFloat(getComputedStyle(this.view.dom).paddingTop) || 0;
    if (this.origin === previous) return;
    this.relayoutEpoch++;
    if (!this.active) return;
    this.adjustForOrigin(previous);
    this.updateSpacers();
  }

  /**
   * 排版环境变了（窗口宽度、字号）：实测值作废，全部按新环境重估，再对齐一次。
   * 阅读位置按「重排前视口顶在读的块」放回去：窗口化时原生滚动锚定是关着的（见 start），而重排后窗口外各块按新环境重估、
   * 上方合并占位随之改写——不补的话，长文档深处的读者会被甩开成千上万像素。重排后的几何已经变了，此刻再量「视口顶是哪一块」
   * 量到的是漂移之后的结果，所以用的是 sync / resized 里持续记下的上一次读数；贴底时照旧贴底。
   * 只有内边距变了（留白随窗口高度变化的写作模式）时不触发整表重估，平移滚动位置即可。
   */
  relayout(): void {
    if (this.disposed || !this.active) return;
    const before = this.layout, origin = this.origin;
    this.readLayout();
    if (before.fontSizePx === this.layout.fontSizePx && before.contentWidthPx === this.layout.contentWidthPx) {
      this.adjustForOrigin(origin);
      this.scheduleSync(); return;
    }
    const anchor = this.anchor; // 重排前记下的读数（见 rememberReading）
    this.epoch++; // 排版环境变了：排好的帧回调与定时器作废
    this.relayoutEpoch++;
    this.releaseHolds();
    this.memory.invalidate();
    this.margins.clear();
    this.calibration.clear();
    this.reestimated.clear();
    // 在途的分批重估作废：它的批次拿的是旧环境的系数与旧表，继续跑会让前半篇停在旧系数上
    this.cancelReestimate();
    const doc = this.doc;
    if (doc) { this.doc = undefined; this.trackDocument(doc); }
    for (const sub of this.subs.values()) { this.rebuildSub(sub, sub.container); if (sub.container.type.name === 'table') this.lockColumns(sub); }
    this.measure();
    this.updateSpacers();
    if (this.anchor.mode === 'endPinned') { this.stickToEnd(); this.sync(); return; }
    // 先呈现再按实测几何滚动（新进入窗口的块量准后再核一轮）：目标块此刻应在页面里；换窗途中参照物补偿照常保护眼前的内容。
    // 锚点按文档映射过（见 remapAnchor）；free（新的导航刚发生、视口还没落定）时没有可恢复的地址，按当前滚动位置对齐即可
    if ((anchor.mode === 'anchored' || anchor.mode === 'target') && this.scrollToBlock(anchor.index, anchor.offset)) return;
    this.sync();
  }

  destroy(): void {
    this.disposed = true;
    this.scroller.style.overflowAnchor = '';
    this.listeners.abort();
    this.cancelReestimate();
    clearTimeout(this.swapResumeTimer);
    this.resizeObserver?.disconnect();
    this.styleObserver?.disconnect();
    this.liveElements.clear();
    this.measuredTop.clear(); // 同理：不留对已摘下的块的强引用
    for (const element of this.spacers) clearSpacer(element);
    this.spacers = [];
    this.columnHost?.remove();
    this.columnHost = null;
    this.releaseHolds();
  }

  // ── 内部：区间计算 ─────────────────────────────────────────────────────────────────────────────────────

  /**
   * 视口查询。origin 是「坐标原点」相对滚动内容顶边的偏移：顶层用阅读栏上内边距（第 0 块顶边），
   * 二级窗口用容器自己的顶边——子块表的位置是相对容器顶边的，得换到同一个坐标系。
   */
  private viewport(origin: number = this.origin, overscanPx: number = this.overscanPx): WindowQuery {
    return {
      scrollTop: this.scroller.scrollTop, viewportHeight: this.scroller.clientHeight || PROVISIONAL_VIEWPORT_PX,
      origin, overscanPx,
    };
  }

  /**
   * 选区两端所在的顶层块（去重）：选区跨窗口时两端必须留在页面里，否则浏览器会丢掉落在占位上的那一端。
   * 即时渲染里持有光标的块（空选区）同样钉住：页面选区落不进占位——按需视图的追加事务刚把它呈现出来，
   * 随后的对齐不能又把它换出去（真机 / jsdom 实测：程序化落点后微任务里块又成了占位）。
   */
  private pinnedIndexes(): number[] {
    const selection = this.view.state.selection, doc = this.doc;
    if (!doc) return [];
    if (selection.empty) return this.view.editable ? [topBlockIndexAt(doc, selection.head)] : [];
    return [...new Set([selection.anchor, selection.head].map(pos => topBlockIndexAt(doc, pos)))];
  }

  /**
   * 该呈现的区间：主区间覆盖视口加余量；选区两端所在的块各自成一段单块区间（钉住）；带二级窗口的容器各带一段子块区间。
   * 同一层的第一个区间是主区间，其余是钉住的块。主区间始终排在最前。overscanPx 缺省是完整余量；对齐的迟滞检查传较小的余量。
   */
  private desiredRanges(overscanPx: number = this.overscanPx): BlockRange[] {
    const doc = this.doc;
    if (!doc) return [];
    this.trackDocument(doc);
    if (this.dirtyMeasure) { this.measure(); this.dirtyMeasure = false; }
    const [first, last] = windowRangeFor(this.table, this.viewport(this.origin, overscanPx));
    const ranges: BlockRange[] = [{ parent: -1, first, last }];
    const selection = this.view.state.selection;
    // 钉住的块不并入主区间：否则跨度大的选区（乃至全选）会把中间的块全部呈现，真实块数就没了上限
    for (const pinned of this.pinnedIndexes()) {
      if (pinned >= first && pinned < last) continue;
      if (ranges.some(range => range.parent < 0 && range.first <= pinned && pinned < range.last)) continue;
      ranges.push({ parent: -1, first: pinned, last: pinned + 1 });
      // 钉住的是带二级窗口的容器（大表格、长列表）：选区所在的行连同邻域一并呈现
      const node = doc.child(pinned);
      if (isChildContainer(node)) {
        const span = topBlockSpan(doc, pinned)!;
        const at = topBlockIndexAt(doc, selection.anchor) === pinned ? selection.anchor : selection.head;
        ranges.push(this.childRangeFor(span.from, node, topBlockIndexAt(node, at - span.from - 1)));
      }
    }
    this.holdUnsettled(first, last, ranges);
    for (let index = first; index < last; index++) {
      const node = doc.child(index);
      if (isChildContainer(node)) ranges.push(...this.childRange(topBlockSpan(doc, index)!.from, node, index, overscanPx));
    }
    return ranges;
  }

  /**
   * 要离开主区间、异步内容却还没到位的块（公式 / 图表还没出图、图片还在加载）先留在页面里：立刻发出它的渲染请求，
   * 等到位（尺寸通知把真实高度写回布局表）后下一次对齐再换出去；最多留 HOLD_SETTLE_MS，到时还没到位就按估算记账放走。
   * 已留的块回到主区间里、到位了、到期了，都不再留。
   */
  private holdUnsettled(first: number, last: number, ranges: BlockRange[]): void {
    const now = performance.now();
    for (const [index, until] of this.holds) {
      const element = this.blockElement(index);
      const settled = !element || !element.isConnected || element.classList.contains(PLACEHOLDER_CLASS) || !hasUnsettledContent(element);
      if (index >= first && index < last || settled) { this.holds.delete(index); if (settled && element?.isConnected) this.settleReleased(index, element); continue; }
      if (until <= now) { this.holds.delete(index); if (hasPendingContent(element!)) this.forgetPending([index]); continue; }
      ranges.push({ parent: -1, first: index, last: index + 1 });
    }
    const current = mainRange(this.ranges, -1);
    if (!current) { this.ensureHoldTimer(); return; }
    for (let index = current.first; index < current.last; index++) {
      if (index >= first && index < last || this.holds.has(index) || this.holds.size >= HOLD_MAX_BLOCKS) continue;
      if (ranges.some(range => range.parent < 0 && range.first <= index && index < range.last)) continue;
      const element = this.blockElement(index);
      if (!element || !element.isConnected || element.classList.contains(PLACEHOLDER_CLASS) || !hasUnsettledContent(element)) continue;
      this.holds.set(index, now + HOLD_SETTLE_MS);
      startLazyRenders(element);
      ranges.push({ parent: -1, first: index, last: index + 1 });
    }
    this.ensureHoldTimer();
  }

  /**
   * 替仍被留着的块安排最近的一次到期检查。留块是陆续加入的，各批到期时刻不同：只在第一批时设一次定时器的话，
   * 到点那次检查里后来加入的还没到期，之后却再没有人替它们安排检查——只要读者不滚动，它们就一直留在页面里
   *（真机 mermaid-100k：挂载时窗口连收三次，后两批留块过了 4 秒还在）。已有的定时器不为更晚的到点服务时才重设。
   */
  private ensureHoldTimer(): void {
    let next = Infinity;
    for (const until of this.holds.values()) next = Math.min(next, until);
    if (!Number.isFinite(next)) {
      if (this.holdTimer !== undefined) { clearTimeout(this.holdTimer); this.holdTimer = undefined; this.holdTimerDelay = undefined; }
      return;
    }
    const delay = Math.max(0, next - performance.now()) + 50;
    if (this.holdTimer !== undefined && this.holdTimerDelay! <= delay) return;
    clearTimeout(this.holdTimer);
    this.holdTimerDelay = delay;
    this.holdTimer = setTimeout(() => { this.holdTimer = undefined; this.holdTimerDelay = undefined; this.scheduleSync(); }, delay);
  }

  /** 二级窗口的子块区间（第一段是主区间，其余是选区钉住的行 / 项）：覆盖视口加余量。容器顶边 = 前面各块的高度槽之和。 */
  private childRange(parent: number, container: ProseMirrorNode, index: number, overscanPx: number = this.overscanPx): BlockRange[] {
    const sub = this.subwindow(parent, container);
    const [first, last] = windowRangeFor(sub.table, this.viewport(this.origin + this.table.prefix(index), overscanPx));
    const ranges: BlockRange[] = [{ parent, first, last }];
    const selection = this.view.state.selection;
    for (const pos of [selection.anchor, selection.head]) {
      if (pos <= parent || pos >= parent + container.nodeSize) continue;
      const row = topBlockIndexAt(container, pos - parent - 1);
      if (row >= first && row < last) continue;
      if (!ranges.some(range => range.first <= row && row < range.last)) ranges.push({ parent, first: row, last: row + 1 });
    }
    return ranges;
  }

  /**
   * 呈现第 index 块及「一屏加余量」的邻域。当前区间已经盖住它、并且还盖着视口时什么都不做
   *（给了 position 时还要目标所在的行已在页面里）。
   * 邻域里的二级窗口容器先只登记一个空区间（子块全是占位）：目标所在的行（给了 position）随同一次换窗呈现，
   * 其余的等视口落定后由 sync() 按视口收窄——不为一次跳转把整张大表的行都建出来。
   */
  private ensureAround(index: number, position?: number): void {
    const doc = this.doc;
    if (!doc) return;
    const current = mainRange(this.ranges, -1);
    if (current && current.first <= index && index < current.last && this.coversViewport(current) && this.childPresented(index, position)) return;
    const budget = (this.scroller.clientHeight || PROVISIONAL_VIEWPORT_PX) + this.overscanPx;
    let first = index, last = Math.min(doc.childCount, index + 1), above = 0, below = 0;
    while (first > 0 && above < budget) { first--; above += this.table.slot(first); }
    while (last < doc.childCount && below < budget) { below += this.table.slot(last); last++; }
    // 选区钉住的顶层块照旧带着；邻域里的二级窗口容器先只登记一个空区间（子块全是占位）：目标所在的行由
    // ensureChildAround 按需呈现，其余的等视口落定后由 sync() 按视口收窄——不为一次跳转把整张大表的行都建出来。
    const ranges: BlockRange[] = [{ parent: -1, first, last }, ...this.ranges.filter((range, order) => order > 0 && range.parent < 0)];
    for (let at = first; at < last; at++) {
      const node = doc.child(at);
      if (!isChildContainer(node)) continue;
      const parent = topBlockSpan(doc, at)!.from;
      // 目标所在的容器：目标行连同它的邻域随这次换窗一起呈现（比例跳转、查找落进大表格 / 长列表深处时，行不必先撤掉再换回来）
      ranges.push(at === index && position !== undefined ? this.childRangeFor(parent, node, this.childRow(parent, node, position)) : { parent, first: 0, last: 0 });
    }
    this.apply(ranges);
  }

  /** 模型位置落在容器 container（文档位置 parent）里的直接子块序号。 */
  private childRow(parent: number, container: ProseMirrorNode, position: number): number {
    return topBlockIndexAt(container, position - parent - 1);
  }

  /** 没给模型位置、目标不是带二级窗口的容器、或它所在的行已在页面里：邻域不必重算。 */
  private childPresented(index: number, position: number | undefined): boolean {
    const doc = this.doc;
    if (position === undefined || !doc) return true;
    const node = doc.child(index);
    if (!isChildContainer(node)) return true;
    const parent = topBlockSpan(doc, index)!.from;
    const row = this.childRow(parent, node, position);
    return this.ranges.some(range => range.parent === parent && row >= range.first && row < range.last);
  }

  /** 目标在带二级窗口的容器里：把它所在的子块及「一屏加余量」的邻域呈现出来。 */
  private ensureChildAround(index: number, position: number): void {
    const doc = this.doc;
    if (!doc) return;
    const span = topBlockSpan(doc, index), node = doc.child(index);
    if (!span || !isChildContainer(node)) return;
    const parent = span.from;
    const row = topBlockIndexAt(node, position - parent - 1);
    const range = this.childRangeFor(parent, node, row);
    const current = mainRange(this.ranges, parent);
    if (current && current.first <= range.first && current.last >= range.last) return;
    const ranges = this.ranges.filter(item => item.parent !== parent);
    ranges.push(range);
    this.apply(ranges);
  }

  /**
   * 二级窗口里包含第 row 行 / 项的呈现区间：上下各带到「一屏加余量」为止（高度按该容器的子块表）。
   * lockColumns 为假时不碰页面（只按记忆与估算建子块表，不锁列宽）——事务应用途中（视图还是旧状态）只走这条只读路。
   */
  private childRangeFor(parent: number, container: ProseMirrorNode, row: number, lockColumns = true): BlockRange {
    const sub = this.subwindow(parent, container, lockColumns);
    const at = Math.max(0, Math.min(container.childCount - 1, row));
    const budget = (this.scroller.clientHeight || PROVISIONAL_VIEWPORT_PX) + this.overscanPx;
    let first = at, last = Math.min(container.childCount, at + 1), above = 0, below = 0;
    while (first > 0 && above < budget) { first--; above += sub.table.slot(first); }
    while (last < container.childCount && below < budget) { below += sub.table.slot(last); last++; }
    return { parent, first, last };
  }

  /**
   * 即时渲染的按需视图（C 阶段）：选区两端 / 点击 / 方向键落到窗口外的块上时，把那一块作为钉住的区间呈现出来——
   * 主区间不动、视口不挪。带二级窗口的容器连同指针 / 选区所在的行（给了 position）或按块内比例取的行（给了 fraction）一并呈现。
   * 返回是否有事可做：这一块连同它所在的行本来就在页面里则什么都不做。
   */
  presentBlock(index: number, position?: number, fraction = 0): boolean {
    const doc = this.doc;
    if (!doc || !this.active || !(index >= 0 && index < doc.childCount)) return false;
    const extra = this.blockRangesFor(doc, index, position, fraction, this.ranges);
    if (!extra.length) return false;
    // 同一容器的二级区间只留新的；顶层区间只增不减（主区间照旧排最前）
    const ranges = this.ranges.filter(range => range.parent < 0 || !extra.some(add => add.parent === range.parent));
    this.apply([...ranges, ...extra]);
    return true;
  }

  /** 呈现第 index 块（及其所在的行 / 项）还缺的区间；不缺则为空。current 是此刻的呈现区间。 */
  private blockRangesFor(doc: ProseMirrorNode, index: number, position: number | undefined, fraction: number, current: readonly BlockRange[], lockColumns = true): BlockRange[] {
    const span = topBlockSpan(doc, index);
    if (!span) return [];
    const presented = (parent: number, at: number): boolean => current.some(range => range.parent === parent && range.first <= at && at < range.last);
    const node = doc.child(index), extra: BlockRange[] = [];
    if (!presented(-1, index)) extra.push({ parent: -1, first: index, last: index + 1 });
    if (isChildContainer(node)) {
      const parent = span.from;
      const row = position !== undefined ? topBlockIndexAt(node, position - parent - 1)
        : Math.max(0, Math.min(node.childCount - 1, Math.floor(fraction * node.childCount)));
      if (!presented(parent, row)) extra.push(this.childRangeFor(parent, node, row, lockColumns));
    }
    return extra;
  }

  /**
   * 选区两端的块不在页面里时，给出要补上的区间（即时渲染的按需视图）。窗口状态插件据此在同一轮更新里追加事务：
   * ProseMirror 先建好真实结构再画选区——选区落进占位时页面选区写不进去，随后的 selectionchange 又会把它拉回原处，
   * 表现为方向键越不出窗口、查找 / 大纲落点后光标不动、撤销重做后选区丢失。没有要补的返回 null。
   */
  /** 选区物化只在可编辑形态做（见窗口状态插件的 appendTransaction）。 */
  isEditable(): boolean { return this.view.editable; }

  /**
   * 严格只读：在事务应用途中被调用（此时视图还是旧状态，页面尚未按新文档重建），只读文档与插件状态——
   * 不读页面几何、不建隐形表、不锁列宽（表格列宽由随后的换窗在 updateSpacers 里补锁）。
   */
  selectionRanges(state: EditorState): BlockRange[] | null {
    const value = windowStateKey.getState(state), doc = state.doc;
    if (!value || value.mode !== 'window' || !this.active) return null;
    const selection = state.selection;
    const positions = selection.empty ? [selection.head] : [selection.anchor, selection.head];
    const extra: BlockRange[] = [];
    let current: readonly BlockRange[] = value.ranges;
    for (const position of positions) {
      const index = topBlockIndexAt(doc, position);
      if (!(index >= 0 && index < doc.childCount)) continue;
      const add = this.blockRangesFor(doc, index, position, 0, current, false);
      if (add.length) { extra.push(...add); current = [...current, ...add]; }
    }
    return extra.length ? extra : null;
  }

  /** 方向键越出窗口：先把光标所在块的前 / 后一块呈现出来，浏览器随后把插入点移过去（那一块此刻已在页面里）。 */
  presentAdjacent(pos: number, side: 'before' | 'after'): boolean {
    const doc = this.doc;
    if (!doc || !this.active) return false;
    const index = topBlockIndexAt(doc, pos) + (side === 'after' ? 1 : -1);
    if (!(index >= 0 && index < doc.childCount)) return false;
    return this.presentBlock(index);
  }

  /**
   * 指针（屏幕坐标）落在合并占位上：按它在文档里的位置找到那一块并呈现出来，再返回此刻指针处的文档位置（调用方据此落选区）。
   * 合并占位就是读者此刻看到的内容——点哪儿，光标就落到呈现出来的那一块上的对应位置。
   */
  presentAtPoint(x: number, y: number): number | null {
    if (!this.active || !this.doc) return null;
    const box = this.scroller.getBoundingClientRect();
    const offset = Math.max(0, this.scroller.scrollTop - this.origin + (y - box.top));
    const index = this.table.indexAt(offset);
    if (!(index >= 0 && index < this.doc.childCount)) return null;
    const top = this.table.prefix(index), slot = this.table.slot(index);
    this.presentBlock(index, undefined, slot > 0 ? (offset - top) / slot : 0);
    return this.view.posAtCoords({ left: x, top: y })?.pos ?? null;
  }

  /** 选区追加事务触发的换入从此刻起计时：到随后的对齐落定为止（见 noteApply），门禁据此刻度单次块换入耗时。 */
  noteMaterializeStart(): void { this.materializeStartedAt = performance.now(); this.pauseReestimate(); }

  /** 区间是否仍盖着当前视口（跳转后视口已挪走时不算）。 */
  private coversViewport(range: BlockRange): boolean {
    return rangeCovers([range.first, range.last], windowRangeFor(this.table, this.viewport(this.origin, 0)));
  }

  /** 容器的二级窗口（没有就按记忆与估算建一张子块表）。lockColumns 为假时不读页面、不锁表格列宽（只读路径用）。 */
  private subwindow(parent: number, container: ProseMirrorNode, lockColumns = true): SubWindow {
    let sub = this.subs.get(parent);
    if (sub && sub.container !== container) {
      // 同一位置上的容器变了（表格 / 列表被编辑、增删行）：按新容器重建；行高有记忆兜底
      this.rebuildSub(sub, container);
      if (lockColumns && container.type.name === 'table') this.lockColumns(sub);
    }
    if (!sub) {
      sub = { parent, container, table: new SlotTable(container.childCount), range: [0, 0], factor: 1, columns: [], lockedWidth: 0, topSpacer: null, bottomSpacer: null };
      this.rebuildSub(sub, container);
      if (lockColumns && container.type.name === 'table') this.lockColumns(sub);
      this.subs.set(parent, sub);
    }
    return sub;
  }

  /**
   * 表格的二级窗口：让引擎按整张表的内容算出各列宽度，写进窗口里各真实单元格（见 table-columns.ts）。
   * 自动布局下，窗口外的行换成占位后参与定列宽的只剩窗口里那几行，列宽会变；锁上之后与整篇呈现一致。
   * 这一步也会在换窗**之前**被调到（算目标区间、按需换入时）：那时表格块还是不进布局的隐藏占位，量不到可用宽度——
   * 不量、不写进记忆（按 0 宽量出来的是各列的最小内容宽，记下就一直用错），等它在页面里真实呈现后由 updateSpacers 补量。
   */
  private lockColumns(sub: SubWindow): void {
    const live = this.view.nodeDOM(sub.parent);
    if (!live || live.nodeType !== 1) { sub.columns = []; return; }
    if ((live as HTMLElement).hidden || (live as HTMLElement).classList.contains(PLACEHOLDER_CLASS)) { sub.columns = []; return; }
    // 缓存键必须含表格此刻的实际宽度：阅读栏宽度不变时，垂直滚动条出现会把表收窄一两像素，
    // 滚动条出现前量到的列宽若被复用，第二列文本会相对整篇呈现偏出亚像素，逐像素比对失败。
    const liveWidth = (live as HTMLElement).getBoundingClientRect().width;
    if (!(liveWidth > 0)) { sub.columns = []; return; }
    sub.lockedWidth = liveWidth;
    const key = `${blockKey(sub.container)}|${Math.round(this.layout.contentWidthPx * 100)}|${Math.round(this.layout.fontSizePx * 100)}|${Math.round(liveWidth * 100)}`;
    let widths = knownColumnWidths(key);
    if (!widths) {
      if (!this.columnHost) {
        // 隐形表的宿主：与阅读栏同一套样式（字号、字体、表格样式），不占版面、不进辅助树
        this.columnHost = document.createElement('div');
        this.columnHost.className = 'md-prose';
        this.columnHost.setAttribute('aria-hidden', 'true');
        this.columnHost.contentEditable = 'false';
        this.columnHost.style.cssText = 'position:absolute;left:0;top:0;visibility:hidden;pointer-events:none;margin:0;padding:0;border:0;box-sizing:content-box;contain:layout style';
        this.scroller.append(this.columnHost);
      }
      widths = measureColumnWidths(sub.container, live as HTMLElement, this.columnHost);
      if (!widths.length) { sub.columns = []; return; }
      rememberColumnWidths(key, widths);
    }
    sub.columns = widths;
  }

  /**
   * 留到出图的块到位了、要换出去之前，把它此刻的高度先量进布局表。到位的那一刻块变了高（加载提示撤掉、公式出图），
   * 尺寸通知要到本帧排版之后才派发；若先换窗，块已成了占位，通知找不到对应项就被丢掉，布局表里留着加载态的高度——
   * 比真实高度差 20px，合并占位撑错，换窗补偿随之反向（真机 a25 early-input：视口内容挪 25px）。
   */
  private settleReleased(index: number, element: Element): void {
    const rect = element.getBoundingClientRect();
    if (!(rect.height > 0)) return;
    const height = snapToLayout(rect.height, rect.top - this.base());
    const before = this.table.height(index);
    this.table.set(index, height, this.table.gap(index));
    this.table.markHeightMeasured(index);
    const landed = this.landedOnUnsettled(index);
    this.noteSettled(element, index, height);
    // 块在视口顶之上且此刻变矮 / 变高了：版面已经动了，尺寸通知一来看到布局表已是新值就不会再补——
    // 补偿得在这里做（与 resized() 同一规则，见 compensationShare）
    const share = height !== before && before > 0 ? this.compensationShare(rect.top, before, landed, this.scroller.getBoundingClientRect().top) : 0;
    if (share) this.compensate((height - before) * share);
  }

  /** 不再留任何块（回到整篇呈现、销毁、排版环境变了）：到期定时器一并清掉。 */
  private releaseHolds(): void {
    if (this.holdTimer !== undefined) { clearTimeout(this.holdTimer); this.holdTimer = undefined; this.holdTimerDelay = undefined; }
    this.holds.clear();
  }

  /** 把锁定的列宽写进各二级窗口里真实呈现的行（换窗、挂载后各调一次）。 */
  private applyColumnWidths(): void {
    for (const sub of this.subs.values()) {
      if (!sub.columns.length) continue;
      for (const run of this.liveRuns(sub.parent)) {
        for (let index = run.first; index < run.last; index++) {
          const row = this.childElement(sub.parent, index);
          if (row && !row.classList.contains(PLACEHOLDER_CLASS)) lockRowWidths(row, sub.columns);
        }
      }
    }
  }

  /** 回到整篇呈现前撤掉列宽：整篇呈现时自动布局自己给出同样的宽度。 */
  private unlockColumns(): void {
    for (const sub of this.subs.values()) {
      if (!sub.columns.length) continue;
      for (const run of this.liveRuns(sub.parent)) for (let index = run.first; index < run.last; index++) {
        const row = this.childElement(sub.parent, index);
        if (row) unlockRowWidths(row);
      }
    }
  }

  private rebuildSub(sub: SubWindow, container: ProseMirrorNode): void {
    sub.container = container;
    sub.table = new SlotTable(container.childCount);
    // 表格行的边框在行盒里，行间没有间隙；列表项之间是折叠后的 0.2em。没量过的行乘上该容器的校准系数
    const gap = container.type.name === 'table' ? 0 : 0.2 * this.layout.fontSizePx;
    for (let index = 0; index < container.childCount; index++) {
      const child = container.child(index);
      const remembered = this.memory.get(blockKey(child));
      sub.table.set(index, remembered ?? estimateBlockHeight(child, this.layout) * sub.factor, index === container.childCount - 1 ? 0 : gap);
    }
  }

  // ── 内部：换窗 ───────────────────────────────────────────────────────────────────────────────────────

  /**
   * 换窗振荡熔断（滑动时间窗）：任意 SWAP_WINDOW_MS 内最多 SWAP_MAX_PER_WINDOW 次滚动换窗。超限进入 SWAP_COOLDOWN_MS 冷却并报告，
   * 冷却期满补一次对齐。按真实时刻计：scroll、尺寸通知、组字结束都清不掉它——跨帧振荡靠的正是「每来一个事件计数归零」。
   * 熔断时清空时间窗：冷却后的第一次换窗不再撞上过期前的旧计数；振荡若仍在，就再攒满一个时间窗、再熔断一次——有界地慢下来，而不是冻住。
   * 返回这次换窗是否放行。
   */
  private admitSwap(now: number): boolean {
    if (now < this.swapCooldownUntil) return false;
    const stamps = this.swapTimestamps;
    while (stamps.length && now - stamps[0]! > SWAP_WINDOW_MS) stamps.shift();
    if (stamps.length >= SWAP_MAX_PER_WINDOW) {
      const burst = stamps.length;
      stamps.length = 0;
      this.swapCooldownUntil = now + SWAP_COOLDOWN_MS;
      this.swapBreaks++;
      console.warn(`Markdown 阅读面：视口窗口在 ${SWAP_WINDOW_MS}ms 内换了 ${burst} 次仍在换，已暂停换窗 ${SWAP_COOLDOWN_MS}ms；冷却后重新对齐`);
      clearTimeout(this.swapResumeTimer);
      this.swapResumeTimer = setTimeout(() => { this.swapResumeTimer = undefined; this.scheduleSync(); }, SWAP_COOLDOWN_MS + 1);
      return false;
    }
    stamps.push(now);
    return true;
  }

  /**
   * 换窗：同一任务内完成标记更新、实测回填、占位高度与滚动校正，中间不让出（不让一帧画出中间状态）。
   * 换窗途中有一瞬间旧合并占位已经摘下、新占位还没撑起高度：这时的文档比原来矮得多，中间一次强制排版
   *（量高度就会触发）会把滚动位置钳到很低的地方。所以换窗后必须按参照物或原滚动位置把它放回去。
   */
  private apply(ranges: BlockRange[]): void {
    if (this.disposed || !this.active) return;
    const startedAt = performance.now();
    const additive = onlyAddsRanges(this.ranges, ranges);
    // 滚动换窗过密（跨帧振荡）：熔断；钉住 / 按需换入随用户操作而来，不计
    if (!additive && !this.admitSwap(startedAt)) return;
    this.applying = true;
    try {
      const reference = this.reference(ranges);
      const intended = this.scroller.scrollTop;
      // 换出窗口的顶层块里还有没到位的异步内容的：高度退回估算（见 noteSettled）
      const previousTop = mainRange(this.ranges, -1);
      const leaving: number[] = [];
      if (previousTop) for (let index = previousTop.first; index < previousTop.last; index++) if (!ranges.some(range => range.parent < 0 && range.first <= index && index < range.last)) leaving.push(index);
      for (const range of this.ranges) if (range.parent < 0 && range !== previousTop && !ranges.some(next => next.parent < 0 && next.first <= range.first && range.first < next.last)) leaving.push(range.first);
      this.forgetPending(leaving);
      this.generation++;
      this.ranges = ranges;
      this.pushRanges();
      if (!this.mounted) {
        this.mounted = true;
        this.view.setProps({ nodeViews: this.nodeViews as never });
      }
      // 先量不依赖合并占位的部分；容器高度等占位撑好再补量（updateSpacers 里）
      this.measure(false);
      // 先把合并占位的高度写到位，再量参照物：占位还是旧高度时量到的位移只是中间状态，照它补偿会多补一次
      this.measureShift = 0;
      this.updateSpacers();
      // 贴底中：文末在哪儿，视口底边就跟到哪儿（上方块高的修正不改变「在文末」这件事）
      if (this.anchor.mode === 'endPinned') { this.stickToEnd(); return; }
      // 内容在视口里挪了多少，滚动位置跟着挪多少：读者眼前的内容不动（§3.4）。
      // 量窗口里的块时若已为「视口顶之上的块变矮 / 变高」补过滚动位置（measureShift），那部分不是换窗造成的，按补过之后的位置比
      const target = reference?.resolve();
      const after = target?.isConnected && !target.classList.contains(PLACEHOLDER_CLASS) ? target.getBoundingClientRect().top : null;
      const delta = scrollCompensation(reference?.top === undefined ? undefined : reference.top - this.measureShift, after);
      if (delta) this.scrollBy(delta);
      // 没有参照物（视口整屏落在换窗前尚未呈现的区域，或参照的那一块被换出了窗口）：那一屏本来就没有内容可保持，保持滚动位置本身
      else if (after === null) this.keepScroll(intended + this.measureShift);
    } finally {
      this.applying = false;
      this.noteApply(performance.now() - startedAt, additive);
    }
  }

  /** 记下这次换窗 / 换入的耗时；若它是选区追加事务触发的换入，连同之前的视图更新一起计（materialize）。 */
  private noteApply(ms: number, additive: boolean): void {
    const stat = this.applyStat;
    stat.lastMs = Math.round(ms * 100) / 100;
    stat.lastKind = additive ? 'pin' : 'swap';
    if (additive) { stat.pins++; stat.maxPinMs = Math.max(stat.maxPinMs, stat.lastMs); }
    else { stat.swaps++; stat.maxSwapMs = Math.max(stat.maxSwapMs, stat.lastMs); }
    // 起点超过半秒就不认：中途压着没对齐（组字等）的那次不算是换入耗时
    if (this.materializeStartedAt && performance.now() - this.materializeStartedAt < 500) {
      stat.materializeMs = Math.round((performance.now() - this.materializeStartedAt) * 100) / 100;
      stat.maxMaterializeMs = Math.max(stat.maxMaterializeMs, stat.materializeMs);
      stat.materializes++;
    }
    this.materializeStartedAt = 0;
  }

  /** 把滚动位置放回 top（不超出换窗后的可滚动范围）。 */
  private keepScroll(top: number): void {
    const limit = Math.max(0, this.scroller.scrollHeight - this.scroller.clientHeight);
    this.scroller.scrollTop = Math.max(0, Math.min(limit, top));
  }

  /** 坐标原点（阅读栏的上内边距）变了：内容坐标不变，滚动位置平移同样的量，视口顶对着的块也就不动。 */
  private adjustForOrigin(previous: number): void {
    const delta = this.origin - previous;
    if (delta && this.active) this.keepScroll(this.scroller.scrollTop + delta);
  }


  /**
   * 整篇呈现时视口顶或其下的第一块（start 挂外壳前的参照物）：按块序号记，重建后按序号再找。
   * 视口顶落在首块之前的留白里时没有这样的块，退而记滚动位置本身。
   */
  private topReference(): { index: number; top: number } | { scrollTop: number } | null {
    const doc = this.doc;
    if (!doc) return null;
    const scrollerTop = this.scroller.getBoundingClientRect().top;
    const children = this.view.dom.children;
    if (children.length !== doc.childCount) return { scrollTop: this.scroller.scrollTop };
    for (let index = 0; index < doc.childCount; index++) {
      const rect = (children[index] as HTMLElement | undefined)?.getBoundingClientRect();
      if (!rect || !(rect.height > 0) || rect.bottom <= scrollerTop) continue;
      return { index, top: rect.top };
    }
    return { scrollTop: this.scroller.scrollTop };
  }

  /** 把 topReference 记下的位置放回去：目标块此刻应是真实结构（desiredRanges 刚按原视口算过窗口）。 */
  private restoreReference(anchor: { index: number; top: number } | { scrollTop: number } | null): void {
    if (!anchor) return;
    if ('scrollTop' in anchor) { this.keepScroll(anchor.scrollTop); return; }
    const element = this.blockElement(anchor.index);
    const rect = element?.getBoundingClientRect();
    if (!element || !rect || element.classList.contains(PLACEHOLDER_CLASS)) { this.sync(); return; }
    this.scroller.scrollTop += rect.top - anchor.top;
  }

  private pushRanges(): void {
    this.view.dispatch(this.view.state.tr.setMeta(windowStateKey, windowState('window', this.ranges, this.view.state.doc, this.generation)));
  }

  /**
   * 参照物：换窗前后都在页面里、位于视口顶或其下的第一块。它的顶边位移就是内容的位移。
   * 视口整屏落在尚未呈现的区域时没有这样的块（返回 null）。
   * 记的是「怎么再找到它」（按序号取此刻页面里的那一块）而不是元素：同一事务里前面的顶层块换成占位时，
   * ProseMirror 可能把后面的容器整段重建，行元素全换成新的，而内容与位置没变。
   */
  private reference(ranges: readonly BlockRange[]): { resolve: () => HTMLElement | null; top: number } | null {
    const current = mainRange(this.ranges, -1), next = mainRange(ranges, -1), doc = this.doc;
    if (!current || !next || !doc) return null;
    const scrollerTop = this.scroller.getBoundingClientRect().top;
    for (let index = Math.max(current.first, next.first); index < Math.min(current.last, next.last); index++) {
      const element = this.blockElement(index);
      const rect = element?.getBoundingClientRect();
      if (!element || element.classList.contains(PLACEHOLDER_CLASS) || !rect || !(rect.height > 0) || rect.bottom <= scrollerTop) continue;
      // 视口顶落在大容器（表格 / 长列表）里面：参照物改取视口顶下的第一行 / 项。容器自己的顶边在视口上方，
      // 行级的换窗挪不动它，纠正不了换窗途中被钳下去的滚动位置
      const span = topBlockSpan(doc, index)!;
      const row = this.childReference(span.from, ranges, scrollerTop);
      if (row) return row;
      const block = index;
      return { resolve: () => this.blockElement(block), top: rect.top };
    }
    return null;
  }

  /** 子窗口的参照物：换窗前后都在页面里、位于视口顶或其下的第一行 / 项；容器没有二级窗口时为 null。 */
  private childReference(parent: number, ranges: readonly BlockRange[], scrollerTop: number): { resolve: () => HTMLElement | null; top: number } | null {
    const current = mainRange(this.ranges, parent), next = mainRange(ranges, parent);
    if (!current || !next) return null;
    for (let index = Math.max(current.first, next.first); index < Math.min(current.last, next.last); index++) {
      const element = this.childElement(parent, index);
      const rect = element?.getBoundingClientRect();
      if (!element || element.classList.contains(PLACEHOLDER_CLASS) || !rect || !(rect.height > 0) || rect.bottom <= scrollerTop) continue;
      const row = index;
      return { resolve: () => this.childElement(parent, row), top: rect.top };
    }
    return null;
  }

  /** 从页面里收一遍实测高度：此刻在页面里的块（整篇呈现时是全部）一次量完。 */
  private harvest(): void {
    const doc = this.doc;
    if (!doc) return;
    const children = this.view.dom.children;
    if (children.length !== doc.childCount) return;
    const base = this.base();
    let last = -1, lastTop = 0, lastHeight = 0;
    for (let index = 0; index < doc.childCount; index++) {
      const element = children[index] as HTMLElement;
      // 占位（含合并占位）不是真实块：它的高度不代表这一块
      if (element.classList.contains(PLACEHOLDER_CLASS)) continue;
      const rect = element.getBoundingClientRect();
      if (!(rect.height > 0)) continue;
      const y = rect.top - base;
      const height = snapToLayout(rect.height, y);
      const adjacent = last >= 0 && last === index - 1;
      // 前一块的间隙要到下一块才量得到：只有紧挨着的两块之间才是它的间隙，隔着占位的两块各记各的实测高度
      if (last >= 0) this.table.set(last, lastHeight, adjacent ? snapToLayout(Math.max(0, y - lastTop - lastHeight), y) : this.table.gap(last), adjacent);
      else this.table.set(index, height, this.table.gap(index));
      this.table.markHeightMeasured(index);
      if (!hasPendingContent(element)) this.memory.remember(this.keyOf(index), height);
      last = index; lastTop = y; lastHeight = height;
    }
    // 最后一块后面没有下一块来触发写回：补上它的实测高度（否则它一直停在估算值上，而高度记忆里已经有了它，重估也会跳过它）；
    // 它的间隙按外边距折叠规则估（与 measureTop 同一口径）
    if (last >= 0) {
      const next = last + 1 < doc.childCount ? doc.child(last + 1) : undefined;
      const bottom = this.learnMargins(children[last] as HTMLElement, doc.child(last).type.name).bottom;
      this.table.set(last, lastHeight, next ? collapsedGapPx(bottom, this.marginTopEstimate(next.type.name)) : 0);
    }
  }

  // ── 内部：实测与占位 ───────────────────────────────────────────────────────────────────────────────────

  /** 屏幕坐标换算基准：块的内容坐标（第 0 块顶边为 0）= rect.top − base。 */
  private base(): number {
    return this.scroller.getBoundingClientRect().top - snapScrollOffset(this.scroller.scrollTop) + this.origin;
  }

  private blockElement(index: number): HTMLElement | null {
    const doc = this.doc;
    if (!doc) return null;
    const children = this.view.dom.children;
    if (children.length === doc.childCount) return (children[index] as HTMLElement | null) ?? null;
    const span = topBlockSpan(doc, index);
    const node = span ? this.view.nodeDOM(span.from) : null;
    return node?.nodeType === 1 ? node as HTMLElement : null;
  }

  private childElement(parent: number, index: number): HTMLElement | null {
    const container = this.doc?.nodeAt(parent);
    if (!container) return null;
    const node = this.view.nodeDOM(parent + 1 + childStarts(container)[index]!);
    return node?.nodeType === 1 ? node as HTMLElement : null;
  }

  /**
   * 量窗口里的块（主区间与钉住的块）：高度写回布局表与高度记忆，相邻块的间隙按实测；窗口两端的间隙按外边距折叠规则补。
   * 每量到一块，就把「实测高度 ÷ 估算高度」按块类型记成校准系数：同一篇里同类块的估算偏差方向一致，
   * 量过一批之后，还没呈现过的块的估算跟着缩放，滚动条比例与落点预估才靠得住。
   * containers 为假时只量不依赖合并占位的部分（行高、首末块的外边距）：换窗途中合并占位还没撑起高度，
   * 这时量大容器（表格、长列表）量到的是塌陷的瞬态高度——写进布局表，下一轮对齐就把窗口算到文档另一头去了
   *（真机实测：大表格里查找跳转后的第一笔滚轮，窗口先跳到文末又跳回来，内容挪了 14px）。
   * 容器高度在占位撑好之后补量（见 updateSpacers）。
   */
  private measure(containers = true): void {
    const doc = this.doc, top = mainRange(this.ranges, -1);
    if (!doc || !top) return;
    this.trackDocument(doc);
    for (const range of this.ranges) {
      if (range.parent >= 0) this.measureChildren(range);
    }
    if (containers) this.measureTop();
    else this.learnEdges();
    // 待处理标记由 reestimate 自己管：同步路径做完才清，分批进行中留着、收敛前按最新系数重跑
    if (containers && this.calibrationDirty) this.reestimate();
    this.pruneObserved();
  }

  /** 首块与末块的外边距（读计算样式，不依赖版面）：撑合并占位要用。 */
  private learnEdges(): void {
    const doc = this.doc, top = mainRange(this.ranges, -1);
    if (!doc || !top) return;
    const first = this.blockElement(top.first), last = top.last > top.first ? this.blockElement(top.last - 1) : null;
    this.firstMarginTop = first ? this.learnMargins(first, doc.child(top.first).type.name).top : 0;
    this.lastMarginBottom = last ? this.learnMargins(last, doc.child(top.last - 1).type.name).bottom : 0;
  }

  /** 量窗口里的顶层块。合并占位已撑好高度时才调用：容器的总高要等它的行都撑开才是准的。 */
  private measureTop(deferContainers = false): void {
    const doc = this.doc, top = mainRange(this.ranges, -1);
    if (!doc || !top) return;
    let base = this.base();
    const viewportTop = this.scroller.getBoundingClientRect().top;
    const deferred = this.deferredContainers;
    deferred.length = 0;
    let previous = -1, previousTop = 0, previousHeight = 0;
    const mounted: Element[] = [];
    for (const range of this.ranges) {
      if (range.parent >= 0) continue;
      // 主区间在最前；钉住的块各自独立，不和别的块连着量间隙
      if (range !== top) previous = -1;
      for (let index = range.first; index < range.last; index++) {
        const element = this.blockElement(index);
        const rect = element?.getBoundingClientRect();
        if (!element || !rect || !(rect.height > 0)) continue;
        mounted.push(element);
        const y = rect.top - base;
        const height = snapToLayout(rect.height, y);
        // 紧挨着的两块：前一块的间隙按实测（实测值对齐到引擎的最小单位，见 layout-unit.ts）
        if (previous >= 0 && previous === index - 1) {
          this.table.set(previous, previousHeight, snapToLayout(Math.max(0, y - previousTop - previousHeight), y), true);
        }
        // 这一块是不是落位时还没到位的目标块（noteSettled 会在它到位时注销，得在它之前读）
        const known = this.table.height(index), knownMeasured = this.table.heightMeasured(index), landed = this.landedOnUnsettled(index);
        this.table.set(index, height, this.table.gap(index));
        this.table.markHeightMeasured(index);
        this.noteSettled(element, index, height);
        // 换窗（apply）途中：视口顶之上的块在同一任务里已经变了高（图片加载提示撤掉、公式出图），版面已经动了；
        // 这里把新高度记进布局表之后，随后的尺寸通知看到的是「没变」就不再补——补偿得在这里做（与 resized() 同一规则），
        // apply 的参照物补偿按 measureShift 扣掉它。start() 挂外壳前记的参照物已经是变高之后的位置，不补。
        // 只认此前量过的块：没量过的块刚随换窗进页面，它的估算差已经算在参照物的位移里（参照物补偿会补那一次），
        // 这里再补一次就是补两次——向上滚进没呈现过的区域时，视口内容按「估算差」整段跳走（jsdom：一块估高 400、实高 40，跳 360px）。
        // 别的入口不等对齐，照旧当场补；暂缓的条目只由同一次 updateSpacers 处理，不会留到下一次。
        // 补多少按 compensationShare（落位时没到位的目标块按视口顶落在它里面的深度占比）。
        // 刚随换窗挂上来的块也不在此列（上一次量顶层块时它还不在页面里）：它此刻的高度与布局表的差是换窗本身带来的位移，
        // 重新呈现的图片段落先出「加载中」提示、比到位时高，这里补了，参照物补偿按同一版面再补一次，提示撤掉后只撤回一次，
        // 净多出一段滚动位置（真机 dense-500k：三块各多 25.5px，向上滚一格只走了 41px）。
        // 一直在窗口里的块在同一任务里变高 / 变矮（图片加载提示撤掉、公式出图）照旧当场补。
        if (this.applying && knownMeasured && Math.abs(height - known) >= 1 && known > 0 && this.measuredTop.has(element)) {
          const share = this.compensationShare(rect.top, known, landed, viewportTop);
          if (share) {
            if (deferContainers && this.subs.size && this.isSubContainer(index)) deferred.push({ index, known, share });
            else { this.scroller.scrollTop += (height - known) * share; this.measureShift += (height - known) * share; base = this.base(); }
          }
        }
        this.observe(element, -1, index);
        const estimate = this.estimateOf(doc.child(index));
        if (estimate > 0) this.calibrate(doc.child(index).type.name, height / estimate);
        if (index === top.first) this.firstMarginTop = this.learnMargins(element, doc.child(index).type.name).top;
        previous = index; previousTop = y; previousHeight = height;
      }
    }
    this.measuredTop = new Set(mounted);
    if (previous >= 0) {
      this.lastMarginBottom = this.learnMargins(this.blockElement(previous)!, doc.child(previous).type.name).bottom;
      const next = previous + 1 < doc.childCount ? doc.child(previous + 1) : undefined;
      this.table.set(previous, previousHeight, next ? collapsedGapPx(this.lastMarginBottom, this.marginTopEstimate(next.type.name)) : 0);
    }
    if (top.first > 0 && top.first < doc.childCount) {
      const before = doc.child(top.first - 1), after = doc.child(top.first);
      this.table.set(top.first - 1, this.table.height(top.first - 1),
        collapsedGapPx(this.marginBottomEstimate(before.type.name), this.marginTopEstimate(after.type.name, this.firstMarginTop)));
    }
    if (this.calibrationDirty) this.reestimate();
    this.pruneObserved();
  }

  /** 第 index 个顶层块是不是带二级窗口的容器（表格、长列表）。 */
  private isSubContainer(index: number): boolean {
    const doc = this.doc;
    if (!doc) return false;
    for (const parent of this.subs.keys()) if (doc.resolve(parent).index() === index) return true;
    return false;
  }

  /**
   * 合并占位行对齐之后，补判换窗途中暂缓的容器（见 measureTop）：对齐后的状态与换窗前记的是同类状态，
   * 高度差就是内容的真实变化（行里的图片到位、公式出图），按同一规则补滚动；只剩取整噪声的不补。
   */
  private settleContainers(): void {
    const doc = this.doc, pending = this.deferredContainers;
    if (!doc || !pending.length) return;
    for (const { index, known, share } of pending) {
      const element = this.blockElement(index), rect = element?.getBoundingClientRect();
      if (!element || !rect || !(rect.height > 0)) continue;
      const height = snapToLayout(rect.height, rect.top - this.base());
      this.table.set(index, height, this.table.gap(index));
      this.table.markHeightMeasured(index);
      this.noteSettled(element, index, height);
      if (Math.abs(height - known) < 1 || !share) continue;
      this.scroller.scrollTop += (height - known) * share;
      this.measureShift += (height - known) * share;
    }
    pending.length = 0;
  }

  private measureChildren(range: BlockRange): void {
    const container = this.doc?.nodeAt(range.parent);
    if (!container || !isChildContainer(container) || !(range.last > range.first)) return;
    const sub = this.subwindow(range.parent, container);
    if (range === mainRange(this.ranges, range.parent)) sub.range = [range.first, range.last];
    const base = this.base();
    for (let index = range.first; index < range.last; index++) {
      const element = this.childElement(range.parent, index);
      const rect = element?.getBoundingClientRect();
      if (!element || !rect || !(rect.height > 0)) continue;
      const height = snapToLayout(rect.height, rect.top - base);

      sub.table.set(index, height, sub.table.gap(index));
      sub.table.markHeightMeasured(index);
      if (!hasPendingContent(element)) this.memory.remember(blockKey(container.child(index)), height);
      // 行 / 项的高度各有内容，高度记忆帮不上没见过的行；按容器记一个校准系数
      const estimate = estimateBlockHeight(container.child(index), this.layout);
      if (estimate > 0) sub.factor = sub.factor * 0.8 + Math.min(5, Math.max(0.2, height / estimate)) * 0.2;
      this.observe(element, range.parent, index);
    }
  }

  /** 盯住一个在窗口里的块的尺寸（图片加载、公式出图会改它的高度）。 */
  private observe(element: Element, parent: number, index: number): void {
    if (!this.resizeObserver) return;
    const known = this.observed.get(element);
    if (known?.parent === parent && known.index === index) return;
    this.observed.set(element, { parent, index });
    this.liveElements.add(element);
    this.resizeObserver.observe(element);
  }

  /**
   * 记下顶层块的实测高度（布局表已写入）：只有异步内容都到位的块才把高度记进高度记忆。
   * 图片还在加载、公式或图表还没出图的块，此刻的高度是加载态的（真机 dense-500k：图片段落「加载中…」45.8 px，
   * 出图失败后 25.5 px）——记进记忆就成了这一块此后的「实测值」，它离开窗口后合并占位一直按它撑，滚动条总长
   * 与整篇呈现差出一截（要求实测回填后误差为 0）。这些块记进「未到位」名单，
   * 离开窗口时高度退回估算，下次呈现并到位后再量。
   */
  private noteSettled(element: Element, index: number, height: number): void {
    if (hasPendingContent(element)) { this.pending.add(index); return; }
    this.pending.delete(index);
    this.memory.remember(this.keyOf(index), height);
    // 落位时还没到位的目标块到位了：按地址留在它里面的优待到此为止
    if (index === this.landedUnsettled.index && !hasUnsettledContent(element)) this.landedUnsettled.index = -1;
  }

  /**
   * 离开窗口的块若还有没到位的异步内容：同一内容此前量到过到位高度的，用它；没量过的保留此刻量到的加载态高度——
   * 图片出图失败后的高度（一行正文 + 一行「加载失败」）与加载态相同，按纯文字估成一行反而差 20px
   *（真机 dense-500k：551 个图片块，整篇呈现 46.19px，估算 25.5px）。加载态高度不进高度记忆（见 noteSettled）。
   */
  private forgetPending(leaving: Iterable<number>): void {
    for (const index of leaving) {
      if (!this.pending.delete(index)) continue;
      const settled = this.memory.get(this.keyOf(index));
      if (settled !== undefined) this.table.set(index, settled, this.table.gap(index));
    }
  }

  /** 离开窗口的块不再盯：尺寸观察器对被观察的元素是强引用，不解除会让摘下的 DOM 迟迟不回收。 */
  private pruneObserved(): void {
    if (!this.resizeObserver || !this.liveElements.size) return;
    for (const element of this.liveElements) {
      if (element.isConnected && !((element as HTMLElement).hidden)) continue;
      this.stopObserving(element);
    }
  }

  /**
   * 窗口里的块自己变了高度（图片加载、公式出图）：布局表跟上，下次换窗与跳转仍按真实高度算。
   * 块的顶边在视口顶之上时，其下内容挪了多少，滚动位置就补多少——读者眼前的不动
   *（原生滚动锚定已关，见 start）。尺寸观察的回调在排版之后、绘制之前，补偿落在同一帧。
   */
  private resized(entries: ResizeObserverEntry[]): void {
    if (this.disposed) return;
    // 先前因为没有版面而没接管的：容器一有尺寸就来接管
    if (!this.active) { if (this.wanted && this.scroller.clientHeight > 0) this.start({ mounted: false }); return; }
    let resizedScroller = false;
    const viewportTop = this.scroller.getBoundingClientRect().top;
    // 先把这一批里高度真的变了的条目收齐（高度与布局表都取变化后的值），判定位置时再按文档顺序还原变化前的顶边。
    // 刚换入窗口的新块在首次 observe 后会立刻收到一次初始 ResizeObserver 回调，高度与刚量完的布局表相等：跳过它们，
    // 且排序按布局表整数序号 (topIndex, childIndex) 做 O(1) 比较——不用 compareDocumentPosition（十万兄弟节点下是 O(N) 链表遍历，单次回调耗 30–54ms）。
    const doc = this.doc;
    const changed: Array<{ entry: ResizeObserverEntry; parent: number; index: number; topIndex: number; childIndex: number; table: SlotTable; before: number; height: number; landed: boolean }> = [];
    for (const entry of entries) {
      if (entry.target === this.scroller) { resizedScroller = true; continue; }
      const where = this.observed.get(entry.target);
      // 离开窗口的块（占位，含合并占位）的尺寸不代表这一块
      if (!where || !entry.target.isConnected || entry.target.classList.contains(PLACEHOLDER_CLASS)) continue;
      // 通知只当「这一块的尺寸可能变了」的信号，数值自己量：通知里带的大小在引擎里是按 CSS 像素的 1/64 向下取整过的
      //（缩放过的环境里比真实高度矮不到 1/64px：标题矮 1/160、代码块矮 3/320），写进布局表就是系统性的负偏差，
      // 几百块累计 0.08px——窗口里的内容比整篇呈现高出一丁点，离半像素近的文字行挪动 1 个设备像素（四主题截图逐像素比对失手）。
      const height = snapToLayout(entry.target.getBoundingClientRect().height);
      if (!(height > 0)) continue;
      const table = where.parent < 0 ? this.table : this.subs.get(where.parent)?.table;
      if (!table) continue;
      const before = table.height(where.index);
      if (height === before) {
        if (where.parent < 0 && (this.pending.has(where.index) || this.landedOnUnsettled(where.index))) this.noteSettled(entry.target, where.index, height);
        continue;
      }
      const topIndex = where.parent < 0 ? where.index : (doc ? topBlockIndexAt(doc, where.parent) : -1);
      const childIndex = where.parent < 0 ? -1 : where.index;
      changed.push({ entry, parent: where.parent, index: where.index, topIndex, childIndex, table, before, height, landed: where.parent < 0 && this.landedOnUnsettled(where.index) });
    }
    if (!changed.length) {
      if (resizedScroller) this.relayout();
      return;
    }
    // 同一批里各块的位置都是「这一批全部变完之后」量到的：上面几块一起变矮，会把本来在视口里的块拉到视口顶之上，
    // 只按通知到达时的位置判就会把它当成「视口顶之上的块」多补一次（真机：一屏里多个公式块同时收起，阅读位置漂 80–94px）。
    // 按文档顺序累加前面各块的高度变化，还原出这一块变化前的顶边再判；补多少仍按变化量合计、一批只补一次。
    if (changed.length > 1) {
      changed.sort((a, b) => a.topIndex - b.topIndex || a.childIndex - b.childIndex);
    }
    // 容器块与它里面的行 / 项同在一批、且容器自己的高度确实变了：变化已经含了行 / 项的，只按容器补一次
    //（否则同一段版面补两遍）。容器高度没变（行有增有减相抵）时行 / 项仍要自己算。
    const covered = (item: { parent: number; index: number }): boolean =>
      item.parent >= 0 && changed.some(other => other.parent < 0 && other.index === item.parent
        && other.before > 0 && other.height !== other.before);
    // 视口顶之上的块在这一批里变高 / 变矮的合计：一批只补一次（见 compensate）
    let shift = 0;
    // 文档顺序在它之前的块已经让后面的内容挪了多少：用它把通知到达时的顶边还原成变化前的
    let earlier = 0;
    for (const item of changed) {
      const { entry, parent, index, table, before, height, landed } = item;
      table.set(index, height, table.gap(index));
      table.markHeightMeasured(index);
      // 异步内容到位后的高度才是这一块的真实高度：记进高度记忆（顶层的），下次呈现直接用上
      if (parent < 0) this.noteSettled(entry.target, index, height);
      const delta = height - before;
      if (!delta || !before || covered(item)) continue;
      const rect = entry.target.getBoundingClientRect();
      // 这一块的顶边在变化前就在视口顶之上（整块在上面，或者跨着视口顶）：它下面的内容才是读者正在读的，块高了或矮了多少，
      // 滚动位置就跟多少。原生滚动锚定已关（见 start），这里按它的锚点规则办——以视口顶之下开始的第一块为锚；
      // 只认「整块都在视口上面」会让跨着视口顶的图片出图（加载提示那一行撤掉）时，下面的内容跳一行（真机实测 20px）。
      // 顶边在视口里的块变了高，它下面的内容照常跟着挪——那是版面本身在变，不是位置被带走。
      // 按地址落位时还没到位的目标块按视口顶落在它里面的深度占比，见 compensationShare。
      shift += delta * this.compensationShare(rect.top - earlier, before, landed, viewportTop);
      earlier += delta;
    }
    // 贴底中只保持底边（相对挪动会让随后的滚动事件把贴底当成别人在滚而结束）；
    // 否则一批只补一次：按视口顶之上块高变化的合计。余量交给锚点纠偏（rememberReading）——两层各自量化会叠加成漂移
    if (this.anchor.mode === 'endPinned') this.stickToEnd();
    else if (shift) this.scroller.scrollTop += shift;
    if (resizedScroller) { this.relayout(); return; }
    this.rememberReading();
  }

  /** 这一轮尺寸变化还记不记「落位时没到位的目标块」：读者滚过、换了导航或块数变了就不记（见 landedUnsettled）。 */
  private landedOnUnsettled(index: number): boolean {
    return this.landedUnsettled.index === index && this.landedUnsettled.input === userScrollVersion(this.scroller);
  }

  /**
   * 视口顶之上的一块变了高，它的高度变化有几成要补进滚动位置（尺寸通知、换窗途中补量、暂缓的容器、留块到位共用这一条规则）。
   * top、before 是这一块变化前的顶边（视口坐标）与高度。
   * 顶边在视口里的块返回 0：它下面的内容照常跟着挪——那是版面本身在变，不是位置被带走。
   * 顶边在视口顶之上（整块在上面，或者跨着视口顶）返回 1：它下面的内容才是读者正在读的，块高了或矮了多少，滚动位置就跟多少。
   * 按地址落位时还没到位、此刻跨着视口顶的目标块（见 landedUnsettled）例外，返回视口顶落在这一块里的深度占比：
   * 落点地址是在内容到位的版面上记下的（跳转前的位置、切换渲染面之前那一面显示的都是到位之后的样子），
   * 落位时这一块还是源码占位、加载提示，高度不是内容的高度；地址说的是「视口顶在这一块的几分之几处」，
   * 内容到位、高度变了就按同一个占比放。整段补或者整段不补都会把视口顶带离这个地址——
   * 切换渲染面落位之后，行内公式的源码占位（约 120px）出图收成一行（约 25px）：整段补时视口顶被带向上面的块（真机漂约 4 行），
   * 不补时越过这一块的底边落到下一块（真机漂约 3 行）。
   */
  private compensationShare(top: number, before: number, landed: boolean, viewportTop: number): number {
    if (!(top < viewportTop - 0.5) || !(before > 0)) return 0;
    const depth = viewportTop - top;
    if (!landed || depth >= before - 0.5) return 1;
    return Math.max(0, depth / before);
  }

  /** 读写窗口两端的合并占位：上方撑到窗口首块顶边，下方撑满窗口末块之后的高度。 */
  private updateSpacers(): void {
    if (!this.doc || !mainRange(this.ranges, -1)) return;
    this.writeSpacers();
    // 占位撑好之后容器的高度才是准的：补量窗口里的顶层块
    this.measureTop(true);
    // 量过窗口里的块，窗口外各块的估算跟着校准（见 calibrate / reestimate）：合并占位按校准后的估算重写一遍
    this.writeSpacers();
    // 再把首块对回它在整篇呈现时的位置
    this.alignTopSpacer();
    // 二级窗口：行 / 项的占位同样对位（合并占位行自己的边框盒与目标差出的零头），列宽锁进真实行
    this.alignSubSpacers();
    // 对齐之后再判容器的高度的真实变化（对齐前的读数不作数，见 settleContainers）
    this.settleContainers();
    // 表格是刚从占位换进窗口的：换窗前量不到可用宽度，现在它真实呈现了，补量一次
    for (const [parent, sub] of this.subs) {
      if (sub.container.type.name !== 'table' || !this.doc?.nodeAt(parent)) continue;
      const live = this.view.nodeDOM(parent);
      const width = live && live.nodeType === 1 ? (live as HTMLElement).getBoundingClientRect().width : 0;
      // 滚动条出现、侧栏收起都会在阅读栏宽度不变时把表收窄：只在建窗口时量一次会把收窄前的列宽一直用下去
      if (!(width > 0) || (sub.columns.length && Math.abs(width - sub.lockedWidth) < 0.5)) continue;
      this.lockColumns(sub);
    }
    this.applyColumnWidths();
    this.layoutDirty = false;
  }

  /**
   * 同一层里真实呈现的各段（按起点排序、互不相接）：主区间与被选区钉住的块 / 行、留到出图的块。
   * 重叠或相接的区间先并成一段——留到出图的块可能与主区间重叠（迟滞检查按较小余量算时会这样登记），
   * 不并的话末段之后「紧挨的那一块」其实还在主区间里，是真实块。钉住的块自成一段时，两段之间空着的块由一个合并占位撑起。
   */
  private liveRuns(parent: number): BlockRange[] {
    const sorted = this.ranges
      .filter(range => range.parent === parent && range.last > range.first)
      .map(range => ({ parent, first: range.first, last: range.last }))
      .sort((a, b) => a.first - b.first || b.last - a.last);
    return mergeAdjacent(sorted);
  }

  /**
   * 空隙的合并占位高度：撑起 [covered, first) 这些不在页面里的块（占位落在紧挨 first 的那一块上）。
   * 前面没有真实块时，就是到 first 为止的高度减去 first 自己的上外边距。前面有真实块 L 时占位接在 L 之后：
   * 整篇呈现时 L 与 first 之间是 L 的下外边距、中间各块的高度槽、first 的上外边距；占位自己不带外边距，差额补进高度。
   */
  private gapHeight(parent: number, covered: number, first: number, firstMarginTop: number): number {
    const table = parent < 0 ? this.table : this.subs.get(parent)?.table;
    const container = parent < 0 ? this.doc : this.doc?.nodeAt(parent);
    if (!table || !container || !(first < container.childCount + 1)) return 0;
    // 行 / 项之间没有外边距（表格行的边框在行盒里，列表项之间的间隙在布局表的间隙槽里）：占位就是中间各槽之和
    if (parent >= 0) return Math.max(0, table.prefix(first) - table.prefix(covered));
    if (covered <= 0) return Math.max(0, table.prefix(first) - Math.max(0, firstMarginTop));
    const previous = container.child(covered - 1);
    return Math.max(0, table.prefix(first) - table.prefix(covered) + table.gap(covered - 1)
      - this.marginBottomEstimate(previous.type.name) - Math.max(0, firstMarginTop));
  }

  /** 不再盯一个块的尺寸：它成了合并占位，接下来的尺寸通知报的是占位的高度，不是这一块的。 */
  private stopObserving(element: Element): void {
    if (!this.observed.delete(element)) return;
    this.liveElements.delete(element);
    this.resizeObserver?.unobserve(element);
  }

  /** 保留上一轮还有效的合并占位（还在页面里、仍是占位）：登记进本轮名单并请求一次受控对齐；无效返回 null。 */
  private keepSpacer(element: HTMLElement | null, next: HTMLElement[]): HTMLElement | null {
    if (!element || !element.isConnected || !element.classList.contains(PLACEHOLDER_CLASS)) return null;
    if (!next.includes(element)) next.push(element);
    this.reframe = true;
    return element;
  }

  /**
   * 按真实呈现的各段摆合并占位。每个空隙（两段之间、首段之前、末段之后）各由一个占位撑起，
   * 占位落在空隙里紧挨后一段（或紧挨前一段）的那一块上——它一定在窗口外：在窗口里的话两段就相连了。
   * 曾经的做法把「主区间前一块」直接当占位，选区钉住的块恰好在那儿时，一个真实段落被撑成几千像素并写进布局表，
   * 之后窗口越算越窄、视口一片空白（真机实测：主区间塌成两块）。
   */
  private writeSpacers(): void {
    const doc = this.doc;
    if (!doc) return;
    // 页面按插件状态的区间呈现，控制器区间只会落后于它（刚才的派发在追加事务里又物化了选区所在的块）：
    // 先采用状态里的区间，下面每一个占位目标才都是窗口外的占位
    const presented = windowStateKey.getState(this.view.state);
    if (presented?.mode === 'window') {
      const same = presented.ranges.length === this.ranges.length
        && presented.ranges.every((range, index) => { const have = this.ranges[index]!; return have.parent === range.parent && have.first === range.first && have.last === range.last; });
      if (!same) this.ranges = presented.ranges.filter(range => range.last > range.first);
    }
    const top = mainRange(this.ranges, -1);
    if (!top) return;
    const next: HTMLElement[] = [];
    const keptTop = this.topSpacer, keptBottom = this.bottomSpacer;
    this.topSpacer = null; this.bottomSpacer = null;
    const runs = this.liveRuns(-1);
    // 留到出图的块可能与主区间并成一段：入口按「这一段是否包含主区间」判定，不按首尾是否恰好相等——
    // 否则留块一贴上来，两端的「载入」入口一起消失，读屏 / 键盘用户正是一段一段按入口读的，恰在此时断链
    const holdsMain = (run: BlockRange): boolean => run.first <= top.first && run.last >= top.last;
    let covered = 0;
    runs.forEach((run, order) => {
      const isMain = holdsMain(run);
      const afterMain = order > 0 && holdsMain(runs[order - 1]!);
      if (run.first > covered) {
        const element = this.blockElement(run.first - 1);
        // 只有占位才撑得了高度：目标是真实块（控制器区间与页面呈现瞬时不一致）就不碰它，保留上一轮还有效的占位
        if (element && element.classList.contains(PLACEHOLDER_CLASS)) {
          this.stopObserving(element);
          const coveredAt = covered, leadType = doc.child(run.first).type.name;
          this.writeSpacer(element, () => this.gapHeight(-1, coveredAt, run.first, isMain ? this.firstMarginTop : this.marginTopEstimate(leadType)));
          if (isMain) {
            setLoadControl(element, 'before', tf('md.window.loadBefore', run.first), () => this.loadAdjacent('before'));
            this.topSpacer = element;
          } else if (afterMain) {
            // 主区间后面还有被钉住的块：主区间与它之间的空隙里放「载入后面的内容」
            setLoadControl(element, 'after', tf('md.window.loadAfter', doc.childCount - runs[order - 1]!.last), () => this.loadAdjacent('after'));
            this.bottomSpacer = element;
          }
          next.push(element);
        } else {
          const kept = this.keepSpacer(isMain ? keptTop : afterMain ? keptBottom : null, next);
          if (kept) { if (isMain) this.topSpacer = kept; else this.bottomSpacer = kept; }
        }
      }
      covered = run.last;
    });
    const last = runs[runs.length - 1];
    if (last && last.last < doc.childCount) {
      const element = this.blockElement(last.last), after = doc.child(last.last);
      if (element && after && element.classList.contains(PLACEHOLDER_CLASS)) {
        this.stopObserving(element);
        const previousType = doc.child(last.last - 1).type.name;
        this.writeSpacer(element, () => bottomSpacerHeight(this.table.total() - this.table.prefix(last.last),
          this.marginBottomEstimate(previousType), this.marginTopEstimate(after.type.name)));
        if (holdsMain(last)) {
          setLoadControl(element, 'after', tf('md.window.loadAfter', doc.childCount - last.last), () => this.loadAdjacent('after'));
          this.bottomSpacer = element;
        }
        next.push(element);
      } else {
        // 下方合并占位撑着窗口之后整段文档的高度：目标是真实块时保留上一轮那个还有效的，滚动条总高绝不塌陷
        const kept = this.keepSpacer(keptBottom, next);
        if (kept) this.bottomSpacer = kept;
      }
    }
    for (const parent of new Set(this.ranges.map(range => range.parent))) {
      if (parent < 0) continue;
      const container = this.doc?.nodeAt(parent);
      if (!container) continue;
      const sub = this.subwindow(parent, container);
      sub.topSpacer = null; sub.bottomSpacer = null;
      const subRuns = this.liveRuns(parent);
      let subCovered = 0;
      for (const run of subRuns) {
        if (run.first <= subCovered) { subCovered = run.last; continue; }
        const element = this.childElement(parent, run.first - 1), coveredAt = subCovered;
        if (element) { this.stopObserving(element); this.writeSpacer(element, () => this.gapHeight(parent, coveredAt, run.first, 0)); sub.topSpacer = element; next.push(element); }
        subCovered = run.last;
      }
      const subLast = subRuns[subRuns.length - 1];
      if (subLast && subLast.last < container.childCount) {
        const element = this.childElement(parent, subLast.last);
        if (element) { this.stopObserving(element); this.writeSpacer(element, () => sub.table.total() - sub.table.prefix(subLast.last)); sub.bottomSpacer = element; next.push(element); }
      }
    }
    for (const element of this.spacers) if (!next.includes(element)) clearSpacer(element);
    this.spacers = next;
  }

  /** 把一个占位设成合并占位，并记下它按布局表应有的高度（核对用，见 spacerConsistency）。 */
  private writeSpacer(element: HTMLElement, target: () => number): void {
    setSpacer(element, target());
    this.spacerTargets.set(element, target);
  }

  /**
   * 二级窗口两端的合并占位行 / 项对位：行 / 项的占位带自己的边框（折叠边框表格里上下各半个），撑出来的边框盒比
   * 写进去的高度多出一两个像素，几千行累起来滚动条总长就与整篇呈现差出一截（真机 single-table-400k 差 8px）。
   * 上端占位按「窗口首行顶边 = 整篇呈现里它的位置」对（与 alignTopSpacer 同一做法，量到为准）；
   * 下端占位按它自己撑出的边框盒对目标高度。对位造成的父块净高变化直接由占位单位数写回主布局表：
   * 上面已经量过对位前的父块，不能再为登记最终几何把整窗重扫一遍。
   */
  private alignSubSpacers(): void {
    const doc = this.doc;
    if (!doc) return;
    for (const sub of this.subs.values()) {
      const top = mainRange(this.ranges, sub.parent);
      if (!top) continue;
      const parentIndex = doc.resolve(sub.parent).index();
      const topUnits = sub.topSpacer ? spacerUnitCount(sub.topSpacer) : 0;
      const bottomUnits = sub.bottomSpacer ? spacerUnitCount(sub.bottomSpacer) : 0;
      const base = this.base(), unit = layoutUnitPx();
      if (sub.topSpacer && top.first > 0) {
        const first = this.childElement(sub.parent, top.first), spacer = sub.topSpacer;
        const table = this.view.nodeDOM(sub.parent);
        const tableElement = table && table.nodeType === 1 ? table as HTMLElement : null;
        if (first && spacer.isConnected && tableElement) {
          // 表的内容起点在第 0 行的顶边：折叠边框表格的边框盒比第一行高出半个单元格边框（真机 single-table-400k：0.5px，
          // 不补这半个像素，窗口里的每一行都比整篇呈现高 0.5px，文字抗锯齿随之不同）。
          // 半个边框量数据格：从整张表里取第一个 th / td 会命中上端占位行的单元格，它不带边框，量出 0。
          const cell = first.querySelector('th,td'), placeholder = cell?.closest(`.${PLACEHOLDER_CLASS}`) ?? null;
          const half = cell && !placeholder ? (parseFloat(getComputedStyle(cell).borderTopWidth) || 0) / 2 : 0;
          // 表格块的顶边取自主布局表（与主窗口首块同一算法），不读它的矩形：离视口十几万像素时矩形读数是单精度的，
          // 间隔 0.03 px，一个排版单位的差读不出来，目标位置随之偏一格（真机 single-table-400k：窗口里的行整体高 0.0125px）
          const target = this.table.prefix(doc.resolve(sub.parent).index()) + half + sub.table.prefix(top.first);
          const residual = (): number => first.getBoundingClientRect().top - base - target;
          let error = residual();
          for (let pass = 0; pass < 4 && Math.abs(error) >= unit * 0.5; pass++) {
            const before = spacerUnitCount(spacer), shift = -Math.round(error / unit);
            if (!shift) break;
            setSpacerUnits(spacer, before + shift);
            const next = residual();
            if (Math.abs(next) >= Math.abs(error)) { setSpacerUnits(spacer, before); break; }
            error = next;
          }
        }
      }
      if (sub.bottomSpacer && sub.bottomSpacer.isConnected) {
        // 下端：按整张表的高对。整篇呈现时表格的边框盒 = 各行之和 + 上下各半个折叠边框；末行换成占位后
        // 表的下边线由占位行补上（样式见 styles.css），占位行的高度按「表的实际边框盒 − 应有高度」整格校正
        const table = this.view.nodeDOM(sub.parent);
        if (table && table.nodeType === 1) {
          const realCell = (table as HTMLElement).querySelector(`th:not(.md-window-ph *),td:not(.md-window-ph *)`) ?? (table as HTMLElement).querySelector('th,td');
          const border = realCell && !realCell.closest(`.${PLACEHOLDER_CLASS}`) ? parseFloat(getComputedStyle(realCell).borderBottomWidth) || 0 : 0;
          const delta = sub.table.total() + border - (table as HTMLElement).getBoundingClientRect().height;
          if (Math.abs(delta) >= unit * 0.5) setSpacerUnits(sub.bottomSpacer, spacerUnitCount(sub.bottomSpacer) + Math.round(delta / unit));
        }
      }
      const shift = ((sub.topSpacer ? spacerUnitCount(sub.topSpacer) - topUnits : 0)
        + (sub.bottomSpacer ? spacerUnitCount(sub.bottomSpacer) - bottomUnits : 0)) * unit;
      if (!shift) continue;
      // 每次 setSpacerUnits 都让父块边框盒增减同样的排版单位；含被退回的尝试在内，只认最终单位数与入口时的差。
      // SlotTable.set 同步 Fenwick 前缀和。这里只登记几何、不补滚动：位置已由 apply / start 的参照物保持；
      // 若留到 RO 才登记，它会把这次自己的占位对位误当成上方内容伸缩，把表顶上方的大表格回拉一个物理像素。
      const height = snapToLayout(this.table.height(parentIndex) + shift, this.table.prefix(parentIndex));
      this.table.set(parentIndex, height, this.table.gap(parentIndex));
      this.table.markHeightMeasured(parentIndex);
      const element = this.blockElement(parentIndex);
      if (element) this.noteSettled(element, parentIndex, height);
    }
  }

  /**
   * 把窗口首块的顶边对到它在整篇呈现时的位置（布局表里的前缀和）。
   * 合并占位的高度与首块的上外边距在排版引擎里各自取整到最小单位，两者之和可能与目标差出一两个单位——
   * 窗口里的内容因此与整篇呈现差出这一丁点，离半像素近的文字行就会挪动 1 个设备像素（四主题截图逐像素比对失手）。
   * 真实的排版量都落在栅格上，残差也是整几个单位：按残差把占位挪同样的格数，量到为准（正常一轮即中）。
   * 残差不足半格是读数的单精度噪声，不是真实偏差：换哪一档都只会更差，不动。
   */
  private alignTopSpacer(): void {
    const top = mainRange(this.ranges, -1), spacer = this.topSpacer;
    const first = top && top.first > 0 && spacer ? this.blockElement(top.first) : null;
    if (!top || !spacer || !first) return;
    const target = this.table.prefix(top.first);
    const base = this.base();
    /** 窗口首块顶边相对目标的残差（px）：正数表示比整篇呈现低。基准在轮次之间不变（同一任务内）。 */
    const residual = (): number => first.getBoundingClientRect().top - base - target;
    const unit = layoutUnitPx();
    let error = residual();
    for (let pass = 0; pass < 4 && Math.abs(error) >= unit * 0.5; pass++) {
      const before = spacerUnitCount(spacer);
      const shift = -Math.round(error / unit);
      if (!shift) break;
      setSpacerUnits(spacer, before + shift);
      const next = residual();
      // 没有变好就退回：残差不是整格的差（例如首块自己有变换），再挪也挪不准
      if (Math.abs(next) >= Math.abs(error)) { setSpacerUnits(spacer, before); break; }
      error = next;
    }
  }

  // ── 内部：布局环境与估算 ───────────────────────────────────────────────────────────────────────────────

  private readLayout(): void {
    const style = getComputedStyle(this.view.dom);
    const fontSizePx = parseFloat(style.fontSize) || DEFAULT_LAYOUT.fontSizePx;
    const lineHeightPx = parseFloat(style.lineHeight);
    const width = this.view.dom.clientWidth - (parseFloat(style.paddingLeft) || 0) - (parseFloat(style.paddingRight) || 0);
    this.layout = {
      fontSizePx,
      lineHeight: Number.isFinite(lineHeightPx) && lineHeightPx > 0 ? lineHeightPx / fontSizePx : DEFAULT_LAYOUT.lineHeight,
      contentWidthPx: width > 0 ? width : DEFAULT_LAYOUT.contentWidthPx,
    };
    this.origin = parseFloat(style.paddingTop) || 0;
  }

  /** 第 index 块的内容指纹：记实测高度、查高度记忆时才算。逐块都算，七万块的文档一次建表就是上百毫秒。 */
  private keyOf(index: number): string {
    return (this.keys[index] ??= blockKey(this.doc!.child(index)));
  }

  /**
   * 没量过的块的高度槽：估算高度乘上该类型的校准系数，间隙按学到的（或样式表默认的）外边距折叠；
   * 改动后的块先查高度记忆（undo 回到量过的内容就直接用实测高度）。
   * 整表新建（reuseRemembered 为假）时不查：记忆至多两千条，逐块算指纹去查几乎全是白算。
   */
  private writeEstimate(index: number, reuseRemembered = true): void {
    const doc = this.doc!;
    const node = doc.child(index), next = index + 1 < doc.childCount ? doc.child(index + 1) : undefined;
    const remembered = reuseRemembered ? this.memory.get(this.keyOf(index)) : undefined;
    if (!reuseRemembered) this.keys[index] = undefined;
    const gap = next ? collapsedGapPx(this.marginBottomEstimate(node.type.name), this.marginTopEstimate(next.type.name)) : 0;
    this.table.set(index, remembered ?? this.estimateOf(node) * (this.calibration.get(node.type.name) ?? 1), gap);
    this.table.unmarkHeightMeasured(index); // 估算：之后量到了再标
  }

  /**
   * 一块的估算高度（用于还没量过的块）。绝大多数块只看节点自身；目录块的高度取决于全文的标题数，
   * 单独按标题数估（目录限高、可滚动，按视口高度封顶）。
   */
  private estimateOf(node: ProseMirrorNode): number {
    if (node.type.name !== 'toc') return estimateBlockHeight(node, this.layout);
    const headings = this.doc ? markdownHeadings(this.doc).length : 0;
    return tocHeightEstimate(headings, this.layout, this.scroller.clientHeight);
  }

  /** 按块类型更新估算校准系数（实测高度 ÷ 估算高度的滑动平均，夹在 0.2–5 倍之间）。 */
  private calibrate(type: string, ratio: number): void {
    if (!(ratio > 0 && Number.isFinite(ratio))) return;
    const clamped = Math.min(5, Math.max(0.2, ratio)), before = this.calibration.get(type);
    const after = before === undefined ? clamped : before * 0.8 + clamped * 0.2;
    this.calibration.set(type, after);
    // 相对「上一次重估全篇时用的系数」偏了 2% 以上才再重估。滑动平均每量一块都动一点，拿相邻两次相比，
    // 几乎每换一次窗都要把没量过的块全篇重估一遍（真机 dense-500k：每次换窗 6ms，占换窗耗时的一半）。
    if (before === undefined || Math.abs(after / (this.reestimated.get(type) ?? before) - 1) > 0.02) this.calibrationDirty = true;
  }

  /**
   * 校准系数变了：没量过的块里类型系数确实变了的重估（量过的块留着实测值）；二级窗口的估算跟着重来。
   *
   * 万块级的密集文档一次全量重估要一秒多（真机 dense-4m 实测 1,299ms 全花在逐块估算上），会把
   * 「滚动停手后校准更新」拖成一条秒级长任务，所以这类文档分批做：记下类型快照与游标，批次之间让出一帧。
   * 小文档（含全部单测夹具）照旧一次做完——分批只为万块级文档，不同步异步化既有行为。
   */
  private reestimate(): void {
    const doc = this.doc;
    if (!doc) return;
    if (doc.childCount <= SYNC_REESTIMATE_LIMIT) { this.reestimateAll(); this.calibrationDirty = false; return; }
    // 重估进行中再次触发：只记待处理，不重入（批次间的 scrollTop 调整可能再次设置 calibrationDirty）
    if (this.reestimateCursor >= 0) { this.calibrationDirty = true; return; }
    this.calibrationDirty = false;
    // 等读者停手再起跑：异构块的实测比例会让校准系数随每一个新窗口摆动超过 2%，读者连续滚动 / 落点时几乎每次量测都要重估；
    // 而每批改高度都得补滚动位置，紧随其后的对齐又可能再换一次窗（真机：落点换窗 11ms 之后 12ms 又一次 21ms 的重排换窗）。
    // 每次新的校准变化都把起跑时间往后推，停手 REESTIMATE_IDLE_MS 后一轮做完；期间读者一有动作（落点、滚轮、触摸）就先停下。
    if (this.reestimateTimer !== undefined) clearTimeout(this.reestimateTimer);
    const layoutEpoch = this.relayoutEpoch;
    this.reestimateTimer = setTimeout(() => {
      this.reestimateTimer = undefined;
      if (this.disposed || !this.active || this.reestimateCursor >= 0) return;
      // 排定时器之后排版环境又变了（整表重建）：这是旧回调，不按旧局面起跑，等停手后再从头来；读者还在滚 likewise 往后推
      if (layoutEpoch !== this.relayoutEpoch || userScrolledRecently(this.scroller, REESTIMATE_IDLE_MS)) { this.reestimate(); return; }
      this.reestimateSnapshot = new Map(this.calibration);
      this.reestimateRestarts = 0;
      this.reestimateCursor = 0;
      this.reestimateRuns++;
      // 每一批（含第一批）都只在动画帧里跑：换窗（apply）的计时之内不跑重估
      this.scheduleReestimateStep();
    }, REESTIMATE_IDLE_MS);
  }

  /** 读者动起来了（落点、滚轮）：在途的分批重估先停下，等下一次停手再从头来——它的逐批保位与读者的操作叠在一起会引来二次换窗。 */
  private pauseReestimate(): void {
    if (this.reestimateCursor < 0) return;
    this.reestimateCursor = -1;
    this.reestimateSnapshot = null;
    this.reestimateRestarts = 0;
    this.reestimate(); // 游标已复位：重新等停手
  }

  /** 作废在途的（含等起跑的）分批重估（停用、重排、文档重建）：待处理标记一并作废，已排的帧回调见游标为 -1 自然退出。 */
  private cancelReestimate(): void {
    if (this.reestimateTimer !== undefined) { clearTimeout(this.reestimateTimer); this.reestimateTimer = undefined; }
    this.reestimateCursor = -1;
    this.reestimateSnapshot = null;
    this.reestimateRestarts = 0;
    this.calibrationDirty = false;
  }

  /** 排一帧跑下一批；帧回调带着排它时的布局代次，对不上就是旧回调（见 stepReestimate）。 */
  private scheduleReestimateStep(): void {
    const epoch = this.epoch;
    requestAnimationFrame(() => { if (!this.disposed) this.stepReestimate(epoch); });
  }

  /** 一次做完的重估（小文档与首次进入时用）：与分批路径的收敛结果完全一致。 */
  private reestimateAll(): void {
    const doc = this.doc;
    if (!doc) return;
    for (let index = 0; index < doc.childCount; index++) {
      if (this.table.heightMeasured(index)) continue;
      const type = doc.child(index).type.name, factor = this.calibration.get(type);
      if (factor === this.reestimated.get(type)) continue;
      this.writeEstimate(index);
    }
    for (const [type, factor] of this.calibration) this.reestimated.set(type, factor);
    for (const sub of this.subs.values()) this.rebuildSub(sub, sub.container);
    this.layoutDirty = true; // 没量过的块换了估算：合并占位要按新表重写（换窗里紧随其后就写，否则下一次提交时补）
  }

  /**
   * 处理一批重估（至多 REESTIMATE_BATCH 块、约 REESTIMATE_BUDGET_MS），未完则让出一帧继续。只在动画帧里被调用。
   * epoch 是排这一帧时的布局代次：之后有了新的导航 / 重排，这是旧回调——停下这一轮（见 pauseReestimate），等停手再从头来，
   * 不拿旧局面的表差去补滚动位置。
   */
  private stepReestimate(epoch: number): void {
    const doc = this.doc;
    if (!doc || this.disposed || this.reestimateCursor < 0) return;
    if (epoch !== this.epoch) { this.pauseReestimate(); return; }
    if (userScrolledRecently(this.scroller, REESTIMATE_IDLE_MS)) { this.pauseReestimate(); return; } // 批次之间读者动了：停下，等下次停手
    const started = performance.now();
    const cursor = this.reestimateCursor;
    // 每批至少让一轮分成 REESTIMATE_MIN_BATCHES 批：大文档按比例放大每批，提交到页面的次数才不会随块数线性涨
    const limit = Math.min(doc.childCount, cursor + Math.max(REESTIMATE_BATCH, Math.ceil(doc.childCount / REESTIMATE_MIN_BATCHES)));
    let end = cursor;
    for (; end < limit && (end === cursor || performance.now() - started < REESTIMATE_BUDGET_MS); end++) {
      if (this.table.heightMeasured(end)) continue;
      const type = doc.child(end).type.name;
      // 与一次做完的路径同一口径：系数相对「上一次写入估算时用的系数」变了才重写。拿批次开始时的系数快照来比，
      // 触发这次重估的变化早在批次开始前就已发生，结果一块都不会重写，收敛时却把新系数记成「已应用」
      if (this.calibration.get(type) === this.reestimated.get(type)) continue;
      this.writeEstimate(end);
    }
    this.reestimateCursor = end;
    // 这一批改了布局表：同一任务里重写合并占位、按锚点补偿一次（见 commitTable）。只按表差补滚动位置是错的——
    // 占位没重写之前页面根本没动，补出去的滚动位置只会把视口眼前的内容挪走（真机万块文档一轮下来漂移上千像素）
    this.layoutDirty = true;
    this.commitTable();
    if (end < doc.childCount) { this.scheduleReestimateStep(); return; }
    // 途中系数相对本轮开始时又漂了 2% 以上（或冒出新的块类型）：前半批是按旧系数判过的，不能记成「已应用」——按最新系数从头再过一遍
    //（重写是幂等的）。连续重来的次数设上限：异构块的实测比例若来回摆，不能让重估无限重启
    const snapshot = this.reestimateSnapshot;
    const drifted = this.reestimateRestarts < REESTIMATE_MAX_RESTARTS
      && [...this.calibration].some(([type, factor]) => { const was = snapshot?.get(type); return was === undefined || Math.abs(factor / was - 1) > 0.02; });
    if (drifted) {
      this.reestimateRestarts++;
      this.reestimateSnapshot = new Map(this.calibration);
      this.reestimateCursor = 0;
      this.scheduleReestimateStep();
      return;
    }
    this.reestimateCursor = -1;
    this.reestimateSnapshot = null;
    // 收敛：记下新系数、重建二级窗口，再请求一次对齐
    for (const [type, factor] of this.calibration) this.reestimated.set(type, factor);
    for (const sub of this.subs.values()) this.rebuildSub(sub, sub.container);
    this.scheduleSync();
  }

  /** 读一块的上下外边距（px），并按类型记下来给没量过的块用。 */
  private learnMargins(element: HTMLElement | null, type: string): { top: number; bottom: number } {
    if (!element) return { top: 0, bottom: 0 };
    const style = getComputedStyle(element);
    const margins = { top: parseFloat(style.marginTop) || 0, bottom: parseFloat(style.marginBottom) || 0 };
    this.margins.set(type, margins);
    return margins;
  }

  private marginTopEstimate(type: string, measured?: number): number {
    if (measured !== undefined) return measured;
    return this.margins.get(type)?.top ?? blockMarginsEm(type)[0] * this.layout.fontSizePx;
  }

  private marginBottomEstimate(type: string): number {
    return this.margins.get(type)?.bottom ?? blockMarginsEm(type)[1] * this.layout.fontSizePx;
  }
}

/** 某一层的第一个区间是它的主区间（其余是选区钉住的块）。 */
export function mainRange(ranges: readonly BlockRange[], parent: number): BlockRange | undefined {
  return ranges.find(range => range.parent === parent);
}

/** 把已按起点排好序、同层的区间并成互不相接的几段：重叠或首尾相接的并成一段（留到出图的块与主区间重叠时用）。 */
export function mergeAdjacent(sorted: readonly BlockRange[]): BlockRange[] {
  const merged: BlockRange[] = [];
  for (const range of sorted) {
    const last = merged[merged.length - 1];
    if (last && range.first <= last.last) last.last = Math.max(last.last, range.last);
    else merged.push({ ...range });
  }
  return merged;
}

/**
 * 这一块里的图片还没到位（还在加载，或加载提示还没撤）：此刻的高度是加载态的，不是它的真实高度。
 * 只看图片——图片进了页面就加载，与离视口多远无关，整篇呈现时同一位置的图片早已到位；
 * 公式 / 图表只在视口附近才出图，离视口远的块在整篇呈现里同样是「预留高度」的未出图状态，
 * 窗口里量到的预留高度正是该保留的值。
 */
function hasPendingContent(element: Element): boolean {
  if (element.querySelector('.md-image-status:not(:empty)')) return true;
  for (const image of element.querySelectorAll('img')) if (!(image as HTMLImageElement).complete) return true;
  return false;
}

/** 这一块里还有没到位的异步内容：图片还在加载，或公式 / 图表还没出图、正在出图（留它到出图，见 holdUnsettled）。 */
function hasUnsettledContent(element: Element): boolean {
  if (hasPendingContent(element)) return true;
  return !!element.querySelector('.md-render-preview[data-render-state="pending"],.md-render-preview[data-render-state="loading"]');
}

/** 目标里的每个区间，现有区间里都有同层的一段盖住它（钉住的块各算各的）。 */
function rangesCover(current: readonly BlockRange[], desired: readonly BlockRange[]): boolean {
  return desired.every(want => current.some(have => have.parent === want.parent && rangeCovers([have.first, have.last], [want.first, want.last])));
}

let shared: HeightMemory | undefined;
/** 高度记忆按页面共享：同一篇文档重挂（切标签、切形态）时，呈现过的块直接用上次的实测高度。 */
export function sharedHeightMemory(): HeightMemory {
  return shared ??= new HeightMemory();
}
