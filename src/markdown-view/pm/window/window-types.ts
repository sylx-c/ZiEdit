import type { EditorView } from 'prosemirror-view';
import type { Node as ProseMirrorNode } from 'prosemirror-model';
import type { HeightMemory } from './height-memory';
import { type SlotTable, rangeCovers } from './layout-table';
import type { BlockRange } from './window-plugin';

/** 跳转落位最多的校正轮数：每轮都会把新进入窗口的块量准，正常 1–2 轮收敛。 */
export const LANDING_PASSES = 4;
/** 窗口对齐（见 align）最多的轮数：窗口外的块高度是估的，量准一轮才能算准下一轮。 */
export const ALIGN_PASSES = 4;
/**
 * 迟滞余量（px）：按完整余量算的区间没被现有窗口盖住时，只要「视口 + 这段余量」还盖着就不换窗，
 * 等余量真的用到只剩这么多再换（换出来的新窗口仍带完整余量）。真机 dense-500k：没有它时 27 笔滚轮换了 22 次窗、
 * 每次约 12ms 全在滚动事件里；有了它约每 6 笔换一次。
 */
export const SWAP_SLACK_PX = 600;
/**
 * 异步内容没到位的块离开窗口时，留它在页面里最多这么久（px 之外的量：毫秒），让公式出图、图片加载完，
 * 量到它真正的高度再换出去（实测回填后误差为 0）。
 * 整篇呈现时视口附近的公式都出了图；窗口里离开前没来得及出图的块若按「预留高度」记账，滚动条总长就与整篇呈现差出一截
 *（真机 mixed-100k 差 122px、dense-500k 差数千像素）。
 */
export const HOLD_SETTLE_MS = 1500;
/** 同时留着的块数上限：窗口里真实块的总高度仍有界。一次换窗可能放出几十个带公式的块，留少了它们就在出图前被换成占位。 */
export const HOLD_MAX_BLOCKS = 64;
/** 块数不超过它的文档一次做完高度重估；更大的文档分批（见 reestimate）。 */
export const SYNC_REESTIMATE_LIMIT = 2000;
/** 分批重估每批至多处理的块数；单批还受时间预算约束（见 REESTIMATE_BUDGET_MS），逐块估算贵时提前让帧。 */
export const REESTIMATE_BATCH = 400;
/** 一轮重估至少分成的批数：更大的文档按比例放大每批（见 stepReestimate）。每一批都要把布局表提交到页面一次
 *  （重写合并占位、按锚点补偿，各要一次强制排版）：七万块的文档按 400 块一批要提交一百八十次，重估一轮的耗时
 *  一多半花在排版上（真机：拖到文末后停手，排版占了一成的主线程时间）。 */
export const REESTIMATE_MIN_BATCHES = 20;
/** 单批的时间预算（ms）：重估只在读者停手后起跑，一批连同提交控制在二十毫秒上下，滚动与换入照常跟手。 */
export const REESTIMATE_BUDGET_MS = 12;
/** 一轮重估因途中系数漂移而连续重来的次数上限：异构块的实测比例若来回摆，不能让重估无限重启。 */
export const REESTIMATE_MAX_RESTARTS = 4;
/** 读者停手多久后分批重估才起跑（ms）：连续滚动 / 落点期间不动布局表（每次改高度都要补滚动位置，见 reestimate）。 */
export const REESTIMATE_IDLE_MS = 400;

/** 一条微任务对齐链里最多换多少次窗（见 scheduleSync）：正常几步就收敛；超过视为振荡，停掉这条链。 */
export const SYNC_CHAIN_MAX_APPLIES = 32;

/**
 * 换窗振荡熔断（滑动时间窗）：任意 SWAP_WINDOW_MS 内最多换 SWAP_MAX_PER_WINDOW 次滚动换窗，超过就进入 SWAP_COOLDOWN_MS 冷却并报告。
 * 上面那条保险丝只在一条微任务链里计数，scroll 与尺寸通知一插进来就归零——跨帧的「换窗 → 改滚动位置 → scroll → 再换窗」
 * 振荡永远熔不断，整页锁死。时间窗按真实时刻计，任何事件都清不掉它。
 */
export const SWAP_WINDOW_MS = 500;
export const SWAP_MAX_PER_WINDOW = 24;
export const SWAP_COOLDOWN_MS = 250;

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
export const REFRAME_EXTRA_BLOCKS = 32;

/**
 * 滚动位置的取整单位（px）：引擎把滚动位置取整到物理像素（设备像素比例 1.25 时是 0.8px；比例读不到时按 1）。
 * 程序化写下去的补偿与真实的内容位移差出的零头就是由此而来的，锚点保持按它分辨「取整残差」与「真的挪了」（见 rememberReading）。
 */
export function scrollStepPx(): number {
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

export interface SubWindow {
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
export const SPACER_DRIFT_TOLERANCE_PX = 1;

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

/** 目标里的每个区间，现有区间里都有同层的一段盖住它（钉住的块各算各的）。 */
export function rangesCover(current: readonly BlockRange[], desired: readonly BlockRange[]): boolean {
  return desired.every(want => current.some(have => have.parent === want.parent && rangeCovers([have.first, have.last], [want.first, want.last])));
}

/** 窗口构造选项。各层共享同一实例内的布局表、文档代次和高度记忆。 */
export interface WindowContext {
  readonly view: EditorView;
  readonly scroller: HTMLElement;
  readonly nodeViews: Record<string, unknown>;
  readonly options: { overscanPx?: number; memory?: HeightMemory };
}
