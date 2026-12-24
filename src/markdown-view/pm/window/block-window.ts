// pm/window/block-window.ts —— 视口窗口控制器（D02 BlockWindow）。
// 文档模型保持完整，页面只呈现视口附近的块：窗口外的块是空占位，窗口上下各由一个合并占位撑住滚动条。
// 职责：① 按视口与余量算出该呈现哪些块（layout-table.ts）；② 换窗——经 PM 事务改窗口标记，PM 原位重建视图外壳；
// ③ 同一任务内完成「写占位高度 → 摘旧内容 → 插新内容 → 校正滚动位置」；
// ④ 把呈现过的块的实测高度写回布局表与高度记忆；⑤ 跳转：先呈现、再实测、再校正，落点不依赖估算（§3.2）。
// 只动呈现：保存、查找、大纲、撤销、序列化都照旧从文档模型取值。
import { clearSpacer, MORE_CLASS, PLACEHOLDER_CLASS, refocusLoadControl, scrollCompensation, setSpacerUnits, spacerUnitCount } from './placeholder';
import { layoutUnitPx } from './layout-unit';
import { isWindowEditingEnabled, isWindowingEnabled } from './window-policy';
import { childStarts, topBlockIndexAt, windowState, windowStateKey, type BlockRange } from './window-plugin';
import { SYNC_CHAIN_MAX_APPLIES, SWAP_WINDOW_MS, SWAP_MAX_PER_WINDOW, SWAP_COOLDOWN_MS, onlyAddsRanges, type BlockWindowStats, SPACER_DRIFT_TOLERANCE_PX, mainRange } from './window-types';
import { WindowAnchor } from './window-anchor';

export { isWindowingEnabled } from './window-policy';
export { mainRange, mergeAdjacent, onlyAddsRanges, type BlockWindowApplyStats, type BlockWindowStats, type BlockAddress, type ReadingAnchor, type ReadingAnchorMode } from './window-types';
export { sharedHeightMemory } from './window-calibration';

export class BlockWindow extends WindowAnchor {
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
  protected spacerConsistency(): { count: number; mismatched: number; maxDrift: number } {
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
    // 这一轮挂载的首次出图不等整表列宽：先出图，头两帧过后结束推迟并补量（见 lockColumns / scheduleColumnMeasure）
    this.deferColumnMeasure = true;
    this.scheduleColumnMeasure();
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
    this.cancelColumnMeasure();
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
  protected unmount(): void {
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
      const parent = childStarts(doc)[index];
      if (!this.ranges.some(range => range.parent === parent)) continue;
      const container = doc.child(index), starts = childStarts(container);
      for (let child = 0; child < container.childCount; child++) {
        const childFrom = parent + 1 + starts[child], childTo = parent + 1 + starts[child + 1];
        if (childFrom < to && childTo > from && !presented(parent, child)) return true;
      }
    }
    return false;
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
    this.cancelColumnMeasure();
    this.liveElements.clear();
    this.measuredTop.clear(); // 同理：不留对已摘下的块的强引用
    for (const element of this.spacers) clearSpacer(element);
    this.spacers = [];
    this.columnHost?.remove();
    this.columnHost = null;
    this.releaseHolds();
  }

  // ── 内部：换窗 ───────────────────────────────────────────────────────────────────────────────────────

  /**
   * 换窗振荡熔断（滑动时间窗）：任意 SWAP_WINDOW_MS 内最多 SWAP_MAX_PER_WINDOW 次滚动换窗。超限进入 SWAP_COOLDOWN_MS 冷却并报告，
   * 冷却期满补一次对齐。按真实时刻计：scroll、尺寸通知、组字结束都清不掉它——跨帧振荡靠的正是「每来一个事件计数归零」。
   * 熔断时清空时间窗：冷却后的第一次换窗不再撞上过期前的旧计数；振荡若仍在，就再攒满一个时间窗、再熔断一次——有界地慢下来，而不是冻住。
   * 返回这次换窗是否放行。
   */
  protected admitSwap(now: number): boolean {
    if (now < this.swapCooldownUntil) return false;
    const stamps = this.swapTimestamps;
    while (stamps.length && now - stamps[0] > SWAP_WINDOW_MS) stamps.shift();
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
  protected apply(ranges: BlockRange[]): void {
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
  protected noteApply(ms: number, additive: boolean): void {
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

  protected pushRanges(): void {
    this.view.dispatch(this.view.state.tr.setMeta(windowStateKey, windowState('window', this.ranges, this.view.state.doc, this.generation)));
  }
}
