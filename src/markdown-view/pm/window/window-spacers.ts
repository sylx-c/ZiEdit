// 按视口选择区间、更新窗口占位与子像素对齐。
import type { Node as ProseMirrorNode } from 'prosemirror-model';
import type { EditorState } from 'prosemirror-state';
import { rangeCovers, windowRangeFor, type WindowQuery } from './layout-table';
import { bottomSpacerHeight, clearSpacer, PLACEHOLDER_CLASS, setLoadControl, setSpacer, setSpacerUnits, spacerUnitCount } from './placeholder';
import { layoutUnitPx, snapToLayout } from './layout-unit';
import { tf } from '../../../common/i18n';
import { cancelIrFrame, requestIrFrame } from '../../../common/render-queue';
import { isChildContainer, PROVISIONAL_VIEWPORT_PX } from './window-policy';
import { childStarts, topBlockIndexAt, topBlockSpan, windowStateKey, type BlockRange } from './window-plugin';
import { startLazyRenders } from '../nodeviews/render';
import { HOLD_SETTLE_MS, HOLD_MAX_BLOCKS, mainRange, mergeAdjacent } from './window-types';
import { WindowMeasurement, hasPendingContent, hasUnsettledContent } from './window-measurement';

export abstract class WindowSpacers extends WindowMeasurement {

  // ── 内部：区间计算 ─────────────────────────────────────────────────────────────────────────────────────

  /**
   * 视口查询。origin 是「坐标原点」相对滚动内容顶边的偏移：顶层用阅读栏上内边距（第 0 块顶边），
   * 二级窗口用容器自己的顶边——子块表的位置是相对容器顶边的，得换到同一个坐标系。
   */
  protected viewport(origin: number = this.origin, overscanPx: number = this.overscanPx): WindowQuery {
    return {
      scrollTop: this.scroller.scrollTop, viewportHeight: this.scroller.clientHeight || PROVISIONAL_VIEWPORT_PX,
      origin, overscanPx,
    };
  }

  /**
   * 选区两端所在的顶层块（去重）：选区跨窗口时两端必须留在页面里，否则浏览器会丢掉落在占位上的那一端。
   * 即时渲染里持有光标的块（空选区）同样钉住：页面选区落不进占位——按需视图的追加事务刚把它呈现出来，
   * 随后的对齐不能又把它换出去（真机 / jsdom 实测：程序化落点后微任务里块又成了占位）。
   * 渲染预览里读者点出的光标也一样：占位不进布局，页面选区留在上面会在下一次选区变化时被浏览器挪到窗口边缘，
   * 随后的 Shift+点击就从窗口边缘起选而不是从点过的那一段起选。没点过正文（页面选区不在编辑器里）时不钉。
   */
  protected pinnedIndexes(): number[] {
    const selection = this.view.state.selection, doc = this.doc;
    if (!doc) return [];
    if (selection.empty) {
      if (this.view.editable) return [topBlockIndexAt(doc, selection.head)];
      const page = this.view.dom.ownerDocument.getSelection();
      return page && this.view.dom.contains(page.anchorNode) ? [topBlockIndexAt(doc, selection.head)] : [];
    }
    return [...new Set([selection.anchor, selection.head].map(pos => topBlockIndexAt(doc, pos)))];
  }

  /**
   * 该呈现的区间：主区间覆盖视口加余量；选区两端所在的块各自成一段单块区间（钉住）；带二级窗口的容器各带一段子块区间。
   * 同一层的第一个区间是主区间，其余是钉住的块。主区间始终排在最前。overscanPx 缺省是完整余量；对齐的迟滞检查传较小的余量。
   */
  protected desiredRanges(overscanPx: number = this.overscanPx): BlockRange[] {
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
        const parent = childStarts(doc)[pinned];
        const at = topBlockIndexAt(doc, selection.anchor) === pinned ? selection.anchor : selection.head;
        ranges.push(this.childRangeFor(parent, node, topBlockIndexAt(node, at - parent - 1)));
      }
    }
    this.holdUnsettled(first, last, ranges);
    for (let index = first; index < last; index++) {
      const node = doc.child(index);
      if (isChildContainer(node)) ranges.push(...this.childRange(childStarts(doc)[index], node, index, overscanPx));
    }
    return ranges;
  }

  /**
   * 要离开主区间、异步内容却还没到位的块（公式 / 图表还没出图、图片还在加载）先留在页面里：立刻发出它的渲染请求，
   * 等到位（尺寸通知把真实高度写回布局表）后下一次对齐再换出去；最多留 HOLD_SETTLE_MS，到时还没到位就按估算记账放走。
   * 已留的块回到主区间里、到位了、到期了，都不再留。
   */
  protected holdUnsettled(first: number, last: number, ranges: BlockRange[]): void {
    const now = performance.now();
    for (const [index, until] of this.holds) {
      const element = this.blockElement(index);
      const settled = !element?.isConnected || element.classList.contains(PLACEHOLDER_CLASS) || !hasUnsettledContent(element);
      if (index >= first && index < last || settled) { this.holds.delete(index); if (settled && element?.isConnected) this.settleReleased(index, element); continue; }
      if (until <= now) { this.holds.delete(index); if (hasPendingContent(element)) this.forgetPending([index]); continue; }
      ranges.push({ parent: -1, first: index, last: index + 1 });
    }
    const current = mainRange(this.ranges, -1);
    if (!current) { this.ensureHoldTimer(); return; }
    for (let index = current.first; index < current.last; index++) {
      if (index >= first && index < last || this.holds.has(index) || this.holds.size >= HOLD_MAX_BLOCKS) continue;
      if (ranges.some(range => range.parent < 0 && range.first <= index && index < range.last)) continue;
      const element = this.blockElement(index);
      if (!element?.isConnected || element.classList.contains(PLACEHOLDER_CLASS) || !hasUnsettledContent(element)) continue;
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
  protected ensureHoldTimer(): void {
    let next = Infinity;
    for (const until of this.holds.values()) next = Math.min(next, until);
    if (!Number.isFinite(next)) {
      if (this.holdTimer !== undefined) { clearTimeout(this.holdTimer); this.holdTimer = undefined; this.holdTimerDelay = undefined; }
      return;
    }
    const delay = Math.max(0, next - performance.now()) + 50;
    if (this.holdTimer !== undefined && this.holdTimerDelay !== undefined && this.holdTimerDelay <= delay) return;
    clearTimeout(this.holdTimer);
    this.holdTimerDelay = delay;
    this.holdTimer = setTimeout(() => { this.holdTimer = undefined; this.holdTimerDelay = undefined; this.scheduleSync(); }, delay);
  }

  /** 二级窗口的子块区间（第一段是主区间，其余是选区钉住的行 / 项）：覆盖视口加余量。容器顶边 = 前面各块的高度槽之和。 */
  protected childRange(parent: number, container: ProseMirrorNode, index: number, overscanPx: number = this.overscanPx): BlockRange[] {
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
  protected ensureAround(index: number, position?: number): void {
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
      const parent = childStarts(doc)[at];
      // 目标所在的容器：目标行连同它的邻域随这次换窗一起呈现（比例跳转、查找落进大表格 / 长列表深处时，行不必先撤掉再换回来）
      ranges.push(at === index && position !== undefined ? this.childRangeFor(parent, node, this.childRow(parent, node, position)) : { parent, first: 0, last: 0 });
    }
    this.apply(ranges);
  }

  /** 模型位置落在容器 container（文档位置 parent）里的直接子块序号。 */
  protected childRow(parent: number, container: ProseMirrorNode, position: number): number {
    return topBlockIndexAt(container, position - parent - 1);
  }

  /** 没给模型位置、目标不是带二级窗口的容器、或它所在的行已在页面里：邻域不必重算。 */
  protected childPresented(index: number, position: number | undefined): boolean {
    const doc = this.doc;
    if (position === undefined || !doc) return true;
    const node = doc.child(index);
    if (!isChildContainer(node)) return true;
    const parent = childStarts(doc)[index];
    const row = this.childRow(parent, node, position);
    return this.ranges.some(range => range.parent === parent && row >= range.first && row < range.last);
  }

  /** 目标在带二级窗口的容器里：把它所在的子块及「一屏加余量」的邻域呈现出来。 */
  protected ensureChildAround(index: number, position: number): void {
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
  protected childRangeFor(parent: number, container: ProseMirrorNode, row: number, lockColumns = true): BlockRange {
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
  protected blockRangesFor(doc: ProseMirrorNode, index: number, position: number | undefined, fraction: number, current: readonly BlockRange[], lockColumns = true): BlockRange[] {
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
    if (value?.mode !== 'window' || !this.active) return null;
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
  protected coversViewport(range: BlockRange): boolean {
    return rangeCovers([range.first, range.last], windowRangeFor(this.table, this.viewport(this.origin, 0)));
  }

  /** 结束首绘前的列宽推迟：挂上渲染队列连排两帧，保证挂载那一帧的出图排在前面；之后 updateSpacers 回到 lockColumns 补量。 */
  protected scheduleColumnMeasure(): void {
    if (this.columnMeasureFrame !== undefined) return;
    this.columnMeasureFrame = requestIrFrame(() => {
      this.columnMeasureFrame = requestIrFrame(() => {
        this.columnMeasureFrame = undefined;
        this.deferColumnMeasure = false;
        this.updateSpacers();
      });
    });
  }

  /** 窗口停用或销毁时撤掉还没触发的补量。 */
  protected cancelColumnMeasure(): void {
    if (this.columnMeasureFrame !== undefined) cancelIrFrame(this.columnMeasureFrame);
    this.columnMeasureFrame = undefined;
    this.deferColumnMeasure = false;
  }

  /** 读写窗口两端的合并占位：上方撑到窗口首块顶边，下方撑满窗口末块之后的高度。 */
  protected updateSpacers(): void {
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
  protected liveRuns(parent: number): BlockRange[] {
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
  protected gapHeight(parent: number, covered: number, first: number, firstMarginTop: number): number {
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
  protected stopObserving(element: Element): void {
    if (!this.observed.delete(element)) return;
    this.liveElements.delete(element);
    this.resizeObserver?.unobserve(element);
  }

  /** 保留上一轮还有效的合并占位（还在页面里、仍是占位）：登记进本轮名单并请求一次受控对齐；无效返回 null。 */
  protected keepSpacer(element: HTMLElement | null, next: HTMLElement[]): HTMLElement | null {
    if (!element?.isConnected || !element.classList.contains(PLACEHOLDER_CLASS)) return null;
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
  protected writeSpacers(): void {
    const doc = this.doc;
    if (!doc) return;
    // 页面按插件状态的区间呈现，控制器区间只会落后于它（刚才的派发在追加事务里又物化了选区所在的块）：
    // 先采用状态里的区间，下面每一个占位目标才都是窗口外的占位
    const presented = windowStateKey.getState(this.view.state);
    if (presented?.mode === 'window') {
      const same = presented.ranges.length === this.ranges.length
        && presented.ranges.every((range, index) => { const have = this.ranges[index]; return have.parent === range.parent && have.first === range.first && have.last === range.last; });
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
      const afterMain = order > 0 && holdsMain(runs[order - 1]);
      if (run.first > covered) {
        const element = this.blockElement(run.first - 1);
        // 只有占位才撑得了高度：目标是真实块（控制器区间与页面呈现瞬时不一致）就不碰它，保留上一轮还有效的占位
        if (element?.classList.contains(PLACEHOLDER_CLASS)) {
          this.stopObserving(element);
          const coveredAt = covered, leadType = doc.child(run.first).type.name;
          this.writeSpacer(element, () => this.gapHeight(-1, coveredAt, run.first, isMain ? this.firstMarginTop : this.marginTopEstimate(leadType)));
          if (isMain) {
            setLoadControl(element, 'before', tf('md.window.loadBefore', run.first), () => this.loadAdjacent('before'));
            this.topSpacer = element;
          } else if (afterMain) {
            // 主区间后面还有被钉住的块：主区间与它之间的空隙里放「载入后面的内容」
            setLoadControl(element, 'after', tf('md.window.loadAfter', doc.childCount - runs[order - 1].last), () => this.loadAdjacent('after'));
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
  protected writeSpacer(element: HTMLElement, target: () => number): void {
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
  protected alignSubSpacers(): void {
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
      if (sub.bottomSpacer?.isConnected) {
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
  protected alignTopSpacer(): void {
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
  // 由上层协调器实现的跨层操作。
  abstract loadAdjacent(side: 'before' | 'after'): void;
  protected abstract apply(ranges: BlockRange[]): void;

}
