// 布局环境、块高度估算与分批校准。共享状态每个窗口只创建一份。
import type { Node as ProseMirrorNode } from 'prosemirror-model';
import { DEFAULT_LAYOUT, HeightMemory, blockKey, blockMarginsEm, collapsedGapPx, estimateBlockHeight, tocHeightEstimate, type LayoutContext } from './height-memory';
import { SlotTable } from './layout-table';
import { isChildContainer, OVERSCAN_PX } from './window-policy';
import { userScrolledRecently } from '../../../common/user-scroll';
import { topBlockIndexAt, windowStateKey, type BlockRange } from './window-plugin';
import { markdownHeadings } from '../navigation';
import { SYNC_REESTIMATE_LIMIT, REESTIMATE_BATCH, REESTIMATE_MIN_BATCHES, REESTIMATE_BUDGET_MS, REESTIMATE_MAX_RESTARTS, REESTIMATE_IDLE_MS, REFRAME_EXTRA_BLOCKS, type ReadingAnchor, type BlockAddress, type SubWindow, type BlockWindowApplyStats, mainRange, type WindowContext } from './window-types';

export abstract class WindowCalibration {
  protected readonly memory: HeightMemory;
  protected table = new SlotTable(0);
  /** 各块的内容指纹（高度记忆的键）：用到才算（见 keyOf），整表新建时不逐块计算 */
  protected keys: Array<string | undefined> = [];
  protected doc?: ProseMirrorNode;
  protected readonly subs = new Map<number, SubWindow>();
  protected ranges: readonly BlockRange[] = [];
  protected generation = 0;
  protected layout: LayoutContext = { ...DEFAULT_LAYOUT };
  protected origin = 0;
  protected active = false;
  /** 该形态本该窗口化（渲染预览且开关开着）：只差一个有版面的宿主。 */
  protected wanted = false;
  protected mounted = false;
  /** 文档变过、变过的块还没实测：下一次对齐窗口前先量。 */
  protected dirtyMeasure = false;
  /** 尺寸观察器正盯着的块（强引用，离开窗口时解除）。 */
  protected readonly liveElements = new Set<Element>();
  /** 上一次量顶层块时在页面里的那些块元素：换窗途中据此分辨「一直在窗口里的块变高 / 变矮」和「刚随换窗挂上来的块」（见 measureTop）。 */
  protected measuredTop = new Set<Element>();
  /** 此刻在窗口里、异步内容还没到位的顶层块（见 noteSettled）：离开窗口时高度退回估算。 */
  protected readonly pending = new Set<number>();
  /**
   * 按地址落位时目标块还没到位（图片还在加载、公式 / 图表还没出图）：块序号与落位那一刻的输入序号。
   * 落点地址是在内容到位的版面上记下的，目标块到位、高度变了时视口顶落在它里面的深度占比不变（见 compensationShare）；
   * 读者一滚动、换了导航或块数变了就作废。
   */
  protected landedUnsettled = { index: -1, input: -1 };
  /** 离开窗口时留 在页面里等出图的块：块序号 → 到期时刻（见 holdUnsettled）。 */
  protected readonly holds = new Map<number, number>();
  protected holdTimer: ReturnType<typeof setTimeout> | undefined;
  /** 上面的定时器是为多久之后设的：决定要不要为更早的到期重设。 */
  protected holdTimerDelay: number | undefined;
  /** 输入法组字期间有对齐请求被压下：组字结束（compositionend）后补一次。 */
  protected compositionPending = false;
  /** 组字期间发起的比例跳转（地图点击 / 拖动）：组字结束后再落位（见 revealAddress）。 */
  protected pendingAddress: BlockAddress | 'end' | null = null;
  /** 控制器自己记的组字状态（compositionstart → compositionend）：不依赖 view.composing（见构造函数）。 */
  protected composing = false;
  /** 最近一次按需换入（选区 / 点击落到窗口外的块）的起点：从追加事务到随后的对齐落定，整段主线程耗时。 */
  protected materializeStartedAt = 0;
  protected applyStat: BlockWindowApplyStats = { lastMs: 0, lastKind: 'swap', pins: 0, swaps: 0, maxPinMs: 0, maxSwapMs: 0, materializeMs: 0, maxMaterializeMs: 0, materializes: 0 };
  /** 各块类型的估算校准系数：实测高度槽 ÷ 估算高度槽的滑动平均（见 measure）。 */
  protected readonly calibration = new Map<string, number>();
  /** 上一次重估全篇时各类型用的校准系数：系数相对它偏了 2% 以上才再重估（见 calibrate）。 */
  protected readonly reestimated = new Map<string, number>();
  protected calibrationDirty = false;
  /** 分批重估的游标（见 reestimate / stepReestimate）：-1 表示没有进行中的重估。 */
  protected reestimateCursor = -1;
  /** 在途这一轮开始时的系数快照：收尾时据此判断途中是否真的漂了（见 stepReestimate）。 */
  protected reestimateSnapshot: Map<string, number> | null = null;
  /** 本轮因途中系数漂移而连续重来的次数（有上限）。 */
  protected reestimateRestarts = 0;
  /** 分批重估的起跑次数（每轮 +1）：门禁据此区分「同一轮内的滚动总高变化」与「重估收敛带来的变化」。 */
  protected reestimateRuns = 0;
  /** 等读者停手的起跑定时器（见 reestimate）。 */
  protected reestimateTimer: ReturnType<typeof setTimeout> | undefined;
  protected disposed = false;
  protected scheduled = false;
  protected applying = false;
  /** 当前这条微任务对齐链里换窗的次数与是否已报告（见 scheduleSync 的保险丝）。 */
  protected syncChain = 0;
  protected syncChainReported = false;
  /** 换窗振荡熔断：最近 SWAP_WINDOW_MS 内各次滚动换窗的时刻（只按时刻过期，任何事件都不清零，见 admitSwap）。 */
  protected swapTimestamps: number[] = [];
  /** 熔断冷却截止时刻（performance.now 口径）；0 表示没在冷却。 */
  protected swapCooldownUntil = 0;
  /** 熔断累计触发次数（门禁与排障核对用）。 */
  protected swapBreaks = 0;
  protected swapResumeTimer: ReturnType<typeof setTimeout> | undefined;
  /** 文档改动后采用的区间越出了像素预算（窗口里粘贴一大段）：下一次对齐按视口重新框定一次。 */
  protected reframe = false;
  protected spacers: HTMLElement[] = [];
  /** 各合并占位按布局表应有的高度（写入时记下算法，核对时按此刻的表重算，见 spacerConsistency）。 */
  protected readonly spacerTargets = new WeakMap<HTMLElement, () => number>();
  /** 窗口上下两端的合并占位（各自带着「载入」入口）；没有则为 null。 */
  protected topSpacer: HTMLElement | null = null;
  protected bottomSpacer: HTMLElement | null = null;
  /** 阅读锚点（ReadingAnchor）：此刻要保持的阅读位置——free / target / anchored / endPinned。 */
  protected anchor: ReadingAnchor = { mode: 'free', generation: 0, index: -1, offset: 0, viewportTop: 0, input: 0 };
  /** 布局代次：排版环境变了、发起了新的导航、停用或重挂时前进。排好的帧回调与定时器带着排它们时的代次，对不上就是旧回调，作废。 */
  protected epoch = 0;
  /** 这一轮 sync 是否由滚动事件触发（见构造函数里的监听）：只有滚动触发的迟滞换窗才推迟到帧后（见 WindowAnchor.align）。 */
  protected scrollDriven = false;
  /** 排版代次：只在排版环境变了、布局表整表重建时前进（见 relayout）。等起跑的重估定时器按它判旧——程序化的导航（落点、恢复锚点）不推迟重估，真实滚轮另有停手判定。 */
  protected relayoutEpoch = 0;
  /** 布局表在换窗之外变了（延迟到位的高度、校准重估、文档改动）：合并占位还没按新表重写，下一次提交时一并补（见 commitTable）。 */
  protected layoutDirty = false;
  /** 本次换窗里 measureTop 为「视口顶之上的块变了高」补过的滚动量：参照物补偿要把它扣掉（见 apply）。 */
  protected measureShift = 0;
  /**
   * 换窗途中暂缓补滚动的二级窗口容器（表格、长列表）：记下换窗前量的高度，占位行对齐之后（见 settleContainers）再判。
   * 合并占位行对齐会让容器的真实高度变动一两个排版单位；而竖跨十几万像素的容器，矩形高度读数按设备像素取整——
   * 真实只差一个单位，读数就差整整一个设备像素。100% 缩放下一个设备像素正是 1px，撞上「变了 ≥1px 才补」的门槛：
   * 对齐前补一次、对齐后读数回到原值却不回滚，表格里每换一次窗内容就下移 1px（真机 single-table-400k）。
   */
  protected deferredContainers: Array<{ index: number; known: number; share: number }> = [];
  /** 贴底时自己写下的滚动位置：滚动事件带来的位置与它不同，就是用户或别的跳转在滚（见 sync）。 */
  protected pinnedTop = -1;
  /** 各块类型实测到的外边距（px）：没量过的块按它补间隙。 */
  protected readonly margins = new Map<string, { top: number; bottom: number }>();
  protected firstMarginTop = 0;
  protected lastMarginBottom = 0;
  protected readonly listeners = new AbortController();
  protected resizeObserver?: ResizeObserver;
  /** 根元素上的字号观察器：销毁时断开，否则每个用过的阅读面都留着一只，之后每次改字号空跑一遍。 */
  protected styleObserver?: MutationObserver;
  protected readonly observed = new WeakMap<Element, { parent: number; index: number }>();
  /** 量表格列宽用的隐形表宿主（见 lockColumns）；销毁时摘掉。 */
  protected columnHost: HTMLElement | null = null;

  constructor(
    protected readonly view: WindowContext['view'],
    protected readonly scroller: WindowContext['scroller'],
    protected readonly nodeViews: WindowContext['nodeViews'],
    protected readonly options: WindowContext['options'] = {},
  ) {
    this.memory = options.memory ?? sharedHeightMemory();
    this.scroller.addEventListener('scroll', () => {
      this.scrollDriven = true;
      try { this.sync(); } finally { this.scrollDriven = false; }
    }, { passive: true, signal: this.listeners.signal });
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
  protected spliceTable(previous: ProseMirrorNode | undefined, doc: ProseMirrorNode): { prefix: number; delta: number } {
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
  protected observedIndexShift(prefix: number, delta: number): void {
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
  protected locateBlock(node: ProseMirrorNode): number {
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
  protected clampRanges(): void {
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

  // ── 内部：布局环境与估算 ───────────────────────────────────────────────────────────────────────────────

  protected readLayout(): void {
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
  protected keyOf(index: number): string {
    if (!this.doc) throw new Error('Cannot measure a block before attaching its document');
    this.keys[index] ??= blockKey(this.doc.child(index));
    return this.keys[index];
  }

  /**
   * 没量过的块的高度槽：估算高度乘上该类型的校准系数，间隙按学到的（或样式表默认的）外边距折叠；
   * 改动后的块先查高度记忆（undo 回到量过的内容就直接用实测高度）。
   * 整表新建（reuseRemembered 为假）时不查：记忆至多两千条，逐块算指纹去查几乎全是白算。
   */
  protected writeEstimate(index: number, reuseRemembered = true): void {
    const doc = this.doc;
    if (!doc) return;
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
  protected estimateOf(node: ProseMirrorNode): number {
    if (node.type.name !== 'toc') return estimateBlockHeight(node, this.layout);
    const headings = this.doc ? markdownHeadings(this.doc).length : 0;
    return tocHeightEstimate(headings, this.layout, this.scroller.clientHeight);
  }

  /** 按块类型更新估算校准系数（实测高度 ÷ 估算高度的滑动平均，夹在 0.2–5 倍之间）。 */
  protected calibrate(type: string, ratio: number): void {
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
  protected reestimate(): void {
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
  protected pauseReestimate(): void {
    if (this.reestimateCursor < 0) return;
    this.reestimateCursor = -1;
    this.reestimateSnapshot = null;
    this.reestimateRestarts = 0;
    this.reestimate(); // 游标已复位：重新等停手
  }

  /** 作废在途的（含等起跑的）分批重估（停用、重排、文档重建）：待处理标记一并作废，已排的帧回调见游标为 -1 自然退出。 */
  protected cancelReestimate(): void {
    if (this.reestimateTimer !== undefined) { clearTimeout(this.reestimateTimer); this.reestimateTimer = undefined; }
    this.reestimateCursor = -1;
    this.reestimateSnapshot = null;
    this.reestimateRestarts = 0;
    this.calibrationDirty = false;
  }

  /** 排一帧跑下一批；帧回调带着排它时的布局代次，对不上就是旧回调（见 stepReestimate）。 */
  protected scheduleReestimateStep(): void {
    const epoch = this.epoch;
    requestAnimationFrame(() => { if (!this.disposed) this.stepReestimate(epoch); });
  }

  /** 一次做完的重估（小文档与首次进入时用）：与分批路径的收敛结果完全一致。 */
  protected reestimateAll(): void {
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
  protected stepReestimate(epoch: number): void {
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
  protected learnMargins(element: HTMLElement | null, type: string): { top: number; bottom: number } {
    if (!element) return { top: 0, bottom: 0 };
    const style = getComputedStyle(element);
    const margins = { top: parseFloat(style.marginTop) || 0, bottom: parseFloat(style.marginBottom) || 0 };
    this.margins.set(type, margins);
    return margins;
  }

  protected marginTopEstimate(type: string, measured?: number): number {
    if (measured !== undefined) return measured;
    return this.margins.get(type)?.top ?? blockMarginsEm(type)[0] * this.layout.fontSizePx;
  }

  protected marginBottomEstimate(type: string): number {
    return this.margins.get(type)?.bottom ?? blockMarginsEm(type)[1] * this.layout.fontSizePx;
  }
  // 由上层协调器实现的跨层操作。
  abstract sync(): void;
  protected abstract commitTable(): void;
  protected abstract remapAnchor(previous: ProseMirrorNode, doc: ProseMirrorNode): void;
  abstract scheduleSync(): void;
  abstract revealAddress(target: BlockAddress | 'end'): void;
  abstract relayout(): void;
  protected abstract releaseHolds(): void;
  protected abstract rebuildSub(sub: SubWindow, container: ProseMirrorNode): void;
  protected abstract resized(entries: ResizeObserverEntry[]): void;
  protected abstract stopObserving(element: Element): void;

}

let shared: HeightMemory | undefined;
/** 高度记忆按页面共享：同一篇文档重挂（切标签、切形态）时，呈现过的块直接用上次的实测高度。 */
export function sharedHeightMemory(): HeightMemory {
  shared ??= new HeightMemory(); return shared;
}
