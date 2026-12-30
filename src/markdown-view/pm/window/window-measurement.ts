// 可见块、表格列宽与异步内容的实测。
import type { Node as ProseMirrorNode } from 'prosemirror-model';
import { userScrollVersion } from '../../../common/user-scroll';
import { blockKey, collapsedGapPx, estimateBlockHeight } from './height-memory';
import { SlotTable } from './layout-table';
import { snapScrollOffset, snapToLayout } from './layout-unit';
import { PLACEHOLDER_CLASS } from './placeholder';
import {
  analyzeTableColumns,
  type BoundedTableColumnLayout,
  buildTableColumnKey,
  checkTableColumnDelta,
  knownBoundedColumnLayout,
  lockTableColumns,
  measureColumnWidths,
  rememberColumnWidths,
  unlockTableColumns,
} from './table-columns';
import { WindowCalibration } from './window-calibration';
import { type BlockRange, childStarts, topBlockIndexAt, topBlockSpan } from './window-plugin';
import { isChildContainer } from './window-policy';
import { mainRange, type SubWindow } from './window-types';

/** 暂停 ProseMirror 的 DOMObserver 再写入表格 <colgroup>/样式，避免误触发整表结构重解析。 */
function withDomObserverStopped(view: unknown, work: () => void): void {
  const observer = (view as { domObserver?: { stopped?: (fn: () => void) => void } }).domObserver;
  if (typeof observer?.stopped === 'function') observer.stopped(work);
  else work();
}

export abstract class WindowMeasurement extends WindowCalibration {
  /** 各表格二级窗口的有界列宽缓存（含 colMaxWeights），用于编辑态零重排增量判定。 */
  protected readonly columnLayouts = new WeakMap<SubWindow, BoundedTableColumnLayout>();
  /** 列宽已失效（突破某列最大权重、列数变化或排版环境变化）、待重测的表格二级窗口集合。 */
  protected readonly dirtyColumnSubs = new WeakSet<SubWindow>();
  /** 累计表格列宽重测次数（测试与性能诊断读取）。 */
  protected tableColumnRemeasureCount = 0;

  /** 容器的二级窗口（没有就按记忆与估算建一张子块表）。lockColumns 为假时不读页面、不锁表格列宽（只读路径用）。 */
  protected subwindow(parent: number, container: ProseMirrorNode, lockColumns = true): SubWindow {
    let sub = this.subs.get(parent);
    if (sub && sub.container !== container) {
      // 同一位置上的容器变了（表格 / 列表被编辑、增删行）：按新容器重建；
      // 表格编辑未突破列最大权重时 dirtyColumnSubs 不置位，完全跳过 lockColumns DOM 测量。
      this.rebuildSub(sub, container);
      if (lockColumns && container.type.name === 'table' && (!sub.columns.length || this.dirtyColumnSubs.has(sub))) {
        this.lockColumns(sub);
        this.applyTableColumnWidths(sub);
      }
    } else if (sub && lockColumns && container.type.name === 'table' && this.dirtyColumnSubs.has(sub)) {
      // trackDocument 先行调用了 rebuildSub 并发现突破了列最大权重：在此触发单次重测并即时更新 <colgroup>。
      this.lockColumns(sub);
      this.applyTableColumnWidths(sub);
    }
    if (!sub) {
      sub = { parent, container, table: new SlotTable(container.childCount), range: [0, 0], factor: 1, columns: [], lockedWidth: 0, topSpacer: null, bottomSpacer: null };
      this.rebuildSub(sub, container);
      if (lockColumns && container.type.name === 'table') {
        this.lockColumns(sub);
        this.applyTableColumnWidths(sub);
      }
      this.subs.set(parent, sub);
    }
    return sub;
  }

  /**
   * 表格的二级窗口：用有界样本（首屏 64 行 ∪ 每列 Top-8，封顶 ≤ 128 行）算出各列宽度，
   * 通过 <colgroup><col> + table-layout: fixed 锁定列宽（见 table-columns.ts）。
   * 这一步也会在换窗**之前**被调到（算目标区间、按需换入时）：那时表格块还是不进布局的隐藏占位，量不到可用宽度——
   * 不量、不写进记忆（按 0 宽量出来的是各列的最小内容宽，记下就一直用错），等它在页面里真实呈现后由 updateSpacers 补量。
   */
  protected lockColumns(sub: SubWindow): void {
    const live = this.view.nodeDOM(sub.parent);
    if (live?.nodeType !== 1) { sub.columns = []; return; }
    const liveEl = live as HTMLElement;
    if (liveEl.hidden || liveEl.classList.contains(PLACEHOLDER_CLASS)) { sub.columns = []; return; }
    // 缓存键必须含表格此刻的实际宽度：阅读栏宽度不变时，垂直滚动条出现会把表收窄一两像素。
    const liveWidth = liveEl.getBoundingClientRect().width;
    if (!(liveWidth > 0)) { sub.columns = []; return; }

    const existing = this.columnLayouts.get(sub);
    const envUnchanged = existing !== undefined
      && existing.contentWidthPx === this.layout.contentWidthPx
      && existing.fontSizePx === this.layout.fontSizePx
      && Math.abs(existing.availableWidthPx - liveWidth) < 0.5;
    if (existing && envUnchanged && !this.dirtyColumnSubs.has(sub) && sub.columns.length) {
      return;
    }

    sub.lockedWidth = liveWidth;
    const key = `${blockKey(sub.container)}|${Math.round(this.layout.contentWidthPx * 100)}|${Math.round(this.layout.fontSizePx * 100)}|${Math.round(liveWidth * 100)}`;
    const cached = knownBoundedColumnLayout(key);
    if (cached) {
      const colMaxWeights = cached.colMaxWeights.length
        ? cached.colMaxWeights
        : analyzeTableColumns(sub.container).colMaxWeights;
      const sampleRowIndices = cached.sampleRowIndices;
      const columnCount = cached.columnCount || cached.widths.length;
      sub.columns = [...cached.widths];
      this.columnLayouts.set(sub, {
        tableKey: buildTableColumnKey(columnCount, colMaxWeights),
        sampleRowIndices: [...sampleRowIndices],
        colWidthsPx: [...cached.widths],
        colMaxWeights: [...colMaxWeights],
        columnCount,
        availableWidthPx: liveWidth,
        contentWidthPx: this.layout.contentWidthPx,
        fontSizePx: this.layout.fontSizePx,
        container: sub.container,
      });
      this.dirtyColumnSubs.delete(sub);
      return;
    }

    if (!this.columnHost) {
      // 隐形表的宿主：与阅读栏同一套样式（字号、字体、表格样式），不占版面、不进辅助树
      this.columnHost = document.createElement('div');
      this.columnHost.className = 'md-prose';
      this.columnHost.setAttribute('aria-hidden', 'true');
      this.columnHost.contentEditable = 'false';
      this.columnHost.style.cssText = 'position:absolute;left:0;top:0;visibility:hidden;pointer-events:none;margin:0;padding:0;border:0;box-sizing:content-box;contain:layout style';
      this.scroller.append(this.columnHost);
    }

    const analysis = analyzeTableColumns(sub.container);
    const measured = measureColumnWidths(sub.container, liveEl, this.columnHost, analysis);
    if (!measured.length) { sub.columns = []; return; }

    // 同一排版环境下的编辑态增量扩宽：保留未突破列的既有宽度，仅平滑扩宽突破列（不抖动）。
    const widths = existing && envUnchanged && measured.length === existing.colWidthsPx.length
      ? measured.map((width, col) => Math.max(width, existing.colWidthsPx[col] ?? 0))
      : measured;

    this.tableColumnRemeasureCount += 1;
    rememberColumnWidths(key, widths, {
      colMaxWeights: analysis.colMaxWeights,
      sampleRowIndices: analysis.sampleRowIndices,
      columnCount: analysis.columnCount,
    });
    sub.columns = widths;
    this.columnLayouts.set(sub, {
      tableKey: buildTableColumnKey(analysis.columnCount, analysis.colMaxWeights),
      sampleRowIndices: analysis.sampleRowIndices,
      colWidthsPx: [...widths],
      colMaxWeights: analysis.colMaxWeights,
      columnCount: analysis.columnCount,
      availableWidthPx: liveWidth,
      contentWidthPx: this.layout.contentWidthPx,
      fontSizePx: this.layout.fontSizePx,
      container: sub.container,
    });
    this.dirtyColumnSubs.delete(sub);
  }

  /**
   * 留到出图的块到位了、要换出去之前，把它此刻的高度先量进布局表。到位的那一刻块变了高（加载提示撤掉、公式出图），
   * 尺寸通知要到本帧排版之后才派发；若先换窗，块已成了占位，通知找不到对应项就被丢掉，布局表里留着加载态的高度——
   * 比真实高度差 20px，合并占位撑错，换窗补偿随之反向（真机 a25 early-input：视口内容挪 25px）。
   */
  protected settleReleased(index: number, element: Element): void {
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
  protected releaseHolds(): void {
    if (this.holdTimer !== undefined) { clearTimeout(this.holdTimer); this.holdTimer = undefined; this.holdTimerDelay = undefined; }
    this.holds.clear();
  }

  /** 将单个表格的锁定量测列宽通过 <colgroup> + table-layout: fixed 写入活动表格。 */
  protected applyTableColumnWidths(sub: SubWindow): void {
    if (!sub.columns.length || sub.container.type.name !== 'table') return;
    const live = this.view.nodeDOM(sub.parent);
    if (live?.nodeType !== 1) return;
    const element = live as HTMLElement;
    if (element.tagName !== 'TABLE' || element.hidden || element.classList.contains(PLACEHOLDER_CLASS)) return;
    withDomObserverStopped(this.view, () => {
      lockTableColumns(element as HTMLTableElement, sub.columns, sub.lockedWidth);
    });
  }

  /** 把锁定的列宽通过 <colgroup> + table-layout: fixed 写进各活动表格（换窗、挂载后各调一次，零逐行遍历）。 */
  protected applyColumnWidths(): void {
    for (const sub of this.subs.values()) this.applyTableColumnWidths(sub);
  }

  /** 回到整篇呈现前撤掉 <colgroup> 与固定列宽：整篇呈现时自动布局自己给出同样的宽度。 */
  protected unlockColumns(): void {
    withDomObserverStopped(this.view, () => {
      for (const sub of this.subs.values()) {
        if (sub.container.type.name !== 'table') continue;
        const live = this.view.nodeDOM(sub.parent);
        if (live && live.nodeType === 1 && (live as HTMLElement).tagName === 'TABLE') {
          unlockTableColumns(live as HTMLTableElement);
        }
      }
    });
  }

  protected rebuildSub(sub: SubWindow, container: ProseMirrorNode): void {
    const previous = sub.container;
    sub.container = container;
    sub.table = new SlotTable(container.childCount);
    // 表格行的边框在行盒里，行间没有间隙；列表项之间是折叠后的 0.2em。没量过的行乘上该容器的校准系数
    const gap = container.type.name === 'table' ? 0 : 0.2 * this.layout.fontSizePx;
    for (let index = 0; index < container.childCount; index++) {
      const child = container.child(index);
      const remembered = this.memory.get(blockKey(child));
      sub.table.set(index, remembered ?? estimateBlockHeight(child, this.layout) * sub.factor, index === container.childCount - 1 ? 0 : gap);
    }

    if (container.type.name !== 'table') {
      this.columnLayouts.delete(sub);
      this.dirtyColumnSubs.delete(sub);
      return;
    }

    const existing = this.columnLayouts.get(sub);
    if (!existing) return;
    // 排版环境变化（容器宽度或字号变动）：标记需重测
    if (existing.contentWidthPx !== this.layout.contentWidthPx || existing.fontSizePx !== this.layout.fontSizePx) {
      this.dirtyColumnSubs.add(sub);
      return;
    }
    // 编辑态增量判定：仅检查变更行/单元格是否突破 colMaxWeights；未突破则保持既有列宽、跳过重测
    const delta = checkTableColumnDelta(previous, container, existing);
    if (delta.needsRemeasure) {
      this.dirtyColumnSubs.add(sub);
    } else {
      this.columnLayouts.set(sub, { ...existing, container });
    }
  }

  /** 从页面里收一遍实测高度：此刻在页面里的块（整篇呈现时是全部）一次量完。 */
  protected harvest(): void {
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
  protected base(): number {
    return this.scroller.getBoundingClientRect().top - snapScrollOffset(this.scroller.scrollTop) + this.origin;
  }

  protected blockElement(index: number): HTMLElement | null {
    const doc = this.doc;
    if (!doc) return null;
    const children = this.view.dom.children;
    if (children.length === doc.childCount) return (children[index] as HTMLElement | null) ?? null;
    const span = topBlockSpan(doc, index);
    const node = span ? this.view.nodeDOM(span.from) : null;
    return node?.nodeType === 1 ? node as HTMLElement : null;
  }

  protected childElement(parent: number, index: number): HTMLElement | null {
    const container = this.doc?.nodeAt(parent);
    if (!container) return null;
    const node = this.view.nodeDOM(parent + 1 + childStarts(container)[index]);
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
  protected measure(containers = true): void {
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
  protected learnEdges(): void {
    const doc = this.doc, top = mainRange(this.ranges, -1);
    if (!doc || !top) return;
    const first = this.blockElement(top.first), last = top.last > top.first ? this.blockElement(top.last - 1) : null;
    this.firstMarginTop = first ? this.learnMargins(first, doc.child(top.first).type.name).top : 0;
    this.lastMarginBottom = last ? this.learnMargins(last, doc.child(top.last - 1).type.name).bottom : 0;
  }

  /** 量窗口里的顶层块。合并占位已撑好高度时才调用：容器的总高要等它的行都撑开才是准的。 */
  protected measureTop(deferContainers = false): void {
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
      this.lastMarginBottom = this.learnMargins(this.blockElement(previous), doc.child(previous).type.name).bottom;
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
  protected isSubContainer(index: number): boolean {
    const doc = this.doc;
    if (!doc) return false;
    for (const parent of this.subs.keys()) if (doc.resolve(parent).index() === index) return true;
    return false;
  }

  /**
   * 合并占位行对齐之后，补判换窗途中暂缓的容器（见 measureTop）：对齐后的状态与换窗前记的是同类状态，
   * 高度差就是内容的真实变化（行里的图片到位、公式出图），按同一规则补滚动；只剩取整噪声的不补。
   */
  protected settleContainers(): void {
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

  protected measureChildren(range: BlockRange): void {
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
  protected observe(element: Element, parent: number, index: number): void {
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
  protected noteSettled(element: Element, index: number, height: number): void {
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
  protected forgetPending(leaving: Iterable<number>): void {
    for (const index of leaving) {
      if (!this.pending.delete(index)) continue;
      const settled = this.memory.get(this.keyOf(index));
      if (settled !== undefined) this.table.set(index, settled, this.table.gap(index));
    }
  }

  /** 离开窗口的块不再盯：尺寸观察器对被观察的元素是强引用，不解除会让摘下的 DOM 迟迟不回收。 */
  protected pruneObserved(): void {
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
  protected resized(entries: ResizeObserverEntry[]): void {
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
  protected landedOnUnsettled(index: number): boolean {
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
  protected compensationShare(top: number, before: number, landed: boolean, viewportTop: number): number {
    if (!(top < viewportTop - 0.5) || !(before > 0)) return 0;
    const depth = viewportTop - top;
    if (!landed || depth >= before - 0.5) return 1;
    return Math.max(0, depth / before);
  }
  // 由上层协调器实现的跨层操作。
  abstract start(options: { mounted: boolean }): void;
  protected abstract rememberReading(force?: boolean): void;
  protected abstract compensate(delta: number): void;
  protected abstract stickToEnd(): void;
  protected abstract liveRuns(parent: number): BlockRange[];

}
/**
 * 这一块里的图片还没到位（还在加载，或加载提示还没撤）：此刻的高度是加载态的，不是它的真实高度。
 * 只看图片——图片进了页面就加载，与离视口多远无关，整篇呈现时同一位置的图片早已到位；
 * 公式 / 图表只在视口附近才出图，离视口远的块在整篇呈现里同样是「预留高度」的未出图状态，
 * 窗口里量到的预留高度正是该保留的值。
 */
export function hasPendingContent(element: Element): boolean {
  if (element.querySelector('.md-image-status:not(:empty)')) return true;
  for (const image of element.querySelectorAll('img')) if (!(image as HTMLImageElement).complete) return true;
  return false;
}

/** 这一块里还有没到位的异步内容：图片还在加载，或公式 / 图表还没出图、正在出图（留它到出图，见 holdUnsettled）。 */
export function hasUnsettledContent(element: Element): boolean {
  if (hasPendingContent(element)) return true;
  return !!element.querySelector('.md-render-preview[data-render-state="pending"],.md-render-preview[data-render-state="loading"]');
}
