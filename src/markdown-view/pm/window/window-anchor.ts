// 阅读锚点、导航落位和滚动补偿。
import type { Node as ProseMirrorNode } from 'prosemirror-model';
import { PLACEHOLDER_CLASS, scrollCompensation } from './placeholder';
import { snapToLayout } from './layout-unit';
import { userScrollVersion } from '../../../common/user-scroll';
import { topBlockIndexAt, topBlockSpan, type BlockRange } from './window-plugin';
import { LANDING_PASSES, ALIGN_PASSES, SWAP_SLACK_PX, scrollStepPx, type ReadingAnchor, type BlockAddress, mainRange, rangesCover } from './window-types';
import { hasUnsettledContent } from './window-measurement';
import { WindowSpacers } from './window-spacers';
import { isScrollSwapDeferralEnabled } from './window-policy';

export abstract class WindowAnchor extends WindowSpacers {

  private scrollSwapFrame: number | undefined;
  private scrollSwapTimer: ReturnType<typeof setTimeout> | undefined;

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
  protected rememberReading(force = false): void {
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
  protected hasPendingResize(): boolean {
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
  protected freeAnchor(): ReadingAnchor {
    return { mode: 'free', generation: this.epoch, index: -1, offset: 0, viewportTop: 0, input: userScrollVersion(this.scroller) };
  }

  /** 版面一致时视口顶在读的地址：top 是这一块此刻相对视口顶的真实位置（缺省按块内偏移折算）。 */
  protected anchoredAt(index: number, offset: number, top = -offset): ReadingAnchor {
    return { mode: 'anchored', generation: this.epoch, index, offset, viewportTop: top, input: userScrollVersion(this.scroller) };
  }

  /** 贴底：视口顶此刻在读的地址照记，恢复时只看底边。 */
  protected pinnedAnchor(): ReadingAnchor {
    const address = this.addressAtTop();
    const last = Math.max(0, (this.doc?.childCount ?? 1) - 1);
    return { mode: 'endPinned', generation: this.epoch, index: address?.index ?? last, offset: address?.offset ?? 0, viewportTop: address ? address.top : 0, input: userScrollVersion(this.scroller) };
  }

  /** 贴底结束（位置被别人挪动、新的导航）：回到 free，视口落定后再记此刻在读的地址。 */
  protected releaseAnchor(): void {
    this.anchor = this.freeAnchor();
  }

  /**
   * 程序化的滚动补偿（留块到位、延迟高度）：贴底中只保持底边——相对挪动会让随后的滚动事件把贴底当成别人在滚而结束；
   * 真机上的 scroll 事件晚一帧派发，那时贴底已经结束、视口也离开了文末。
   */
  protected compensate(delta: number): void {
    if (this.anchor.mode === 'endPinned') { this.stickToEnd(); return; }
    this.scrollBy(delta);
  }
  /**
   * 按物理像素网格写滚动位置。引擎把 scrollTop 量化到设备像素（dpr 1.25 时 0.8 CSS px 一档），
   * 读回来的位置与写进去的分数值不等：一次补偿留下的残差会在随后的分批重估里被再补一次，
   * 真机实测表现为落定 400 ms 之后一次约 1.2 px 的瞬时偏移（用户看不见，但「停手后位移 ≤1 px」的判据会超限）。
   * 写入前把目标位置吸附到最近一格，补偿量正负一致、不引入半格残差。
   */
  protected scrollBy(delta: number): void {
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
  protected commitTable(): void {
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
  protected remapAnchor(previous: ProseMirrorNode, doc: ProseMirrorNode): void {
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
  protected align(): void {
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
      if (this.scrollDriven && isScrollSwapDeferralEnabled()) { this.deferScrollSwap(); return; }
      this.apply(desired);
    }
  }

  /**
   * 滚动触发的迟滞换窗排到当前帧渲染之后：帧回调里再排一个 0ms 定时器，确保落在这一帧的提交与绘制之后、以独立任务执行。
   * 带着排它时的布局代次：期间重排或发起了新的导航，这一笔就作废（重排与导航自己会对齐）。
   */
  protected deferScrollSwap(): void {
    if (this.scrollSwapFrame !== undefined || this.scrollSwapTimer !== undefined) return;
    const epoch = this.epoch;
    this.scrollSwapFrame = requestAnimationFrame(() => {
      this.scrollSwapFrame = undefined;
      this.scrollSwapTimer = setTimeout(() => {
        this.scrollSwapTimer = undefined;
        if (this.disposed || !this.active || epoch !== this.epoch) return;
        this.sync();
      }, 0);
    });
  }

  protected cancelScrollSwap(): void {
    if (this.scrollSwapFrame !== undefined) { cancelAnimationFrame(this.scrollSwapFrame); this.scrollSwapFrame = undefined; }
    if (this.scrollSwapTimer !== undefined) { clearTimeout(this.scrollSwapTimer); this.scrollSwapTimer = undefined; }
  }

  /** 现有区间里的某个顶层块不在任何目标区间里了（留到出图的块已经到位或到期）。
   *  只看主区间之外的独立单块区间（留块、钉住块）：主区间自己的首尾随滚动位置微调是常态，
   *  若也按「立刻换出」处理，换窗里的参照物补偿一改滚动位置，下一轮主区间又变、又立刻换——来回摆动不收敛
   *  （真机：隐藏表格后向上滚，每笔滚轮触发 3–4 次换窗、位置抖 150–200px，第 13 笔主线程卡死两分钟）。 */
  protected staleRanges(desired: readonly BlockRange[]): boolean {
    const main = mainRange(this.ranges, -1);
    return this.ranges.some(have => have.parent < 0 && have !== main
      && !desired.some(want => want.parent === have.parent && want.first <= have.first && have.last <= want.last));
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

  protected stickToEnd(): void {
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
  refreshOrigin(): boolean {
    if (this.disposed) return false;
    const previous = this.origin;
    this.origin = parseFloat(getComputedStyle(this.view.dom).paddingTop) || 0;
    if (this.origin === previous) return this.active;
    this.relayoutEpoch++;
    if (!this.active) return false;
    this.adjustForOrigin(previous);
    this.updateSpacers();
    return true;
  }

  /** 把滚动位置放回 top（不超出换窗后的可滚动范围）。 */
  protected keepScroll(top: number): void {
    const limit = Math.max(0, this.scroller.scrollHeight - this.scroller.clientHeight);
    this.scroller.scrollTop = Math.max(0, Math.min(limit, top));
  }

  /** 坐标原点（阅读栏的上内边距）变了：内容坐标不变，滚动位置平移同样的量，视口顶对着的块也就不动。 */
  protected adjustForOrigin(previous: number): void {
    const delta = this.origin - previous;
    if (delta && this.active) this.keepScroll(this.scroller.scrollTop + delta);
  }


  /**
   * 整篇呈现时视口顶或其下的第一块（start 挂外壳前的参照物）：按块序号记，重建后按序号再找。
   * 视口顶落在首块之前的留白里时没有这样的块，退而记滚动位置本身。
   */
  protected topReference(): { index: number; top: number } | { scrollTop: number } | null {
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
  protected restoreReference(anchor: { index: number; top: number } | { scrollTop: number } | null): void {
    if (!anchor) return;
    if ('scrollTop' in anchor) { this.keepScroll(anchor.scrollTop); return; }
    const element = this.blockElement(anchor.index);
    const rect = element?.getBoundingClientRect();
    if (!element || !rect || element.classList.contains(PLACEHOLDER_CLASS)) { this.sync(); return; }
    this.scroller.scrollTop += rect.top - anchor.top;
  }

  /**
   * 参照物：换窗前后都在页面里、位于视口顶或其下的第一块。它的顶边位移就是内容的位移。
   * 视口整屏落在尚未呈现的区域时没有这样的块（返回 null）。
   * 记的是「怎么再找到它」（按序号取此刻页面里的那一块）而不是元素：同一事务里前面的顶层块换成占位时，
   * ProseMirror 可能把后面的容器整段重建，行元素全换成新的，而内容与位置没变。
   */
  protected reference(ranges: readonly BlockRange[]): { resolve: () => HTMLElement | null; top: number } | null {
    const current = mainRange(this.ranges, -1), next = mainRange(ranges, -1), doc = this.doc;
    if (!current || !next || !doc) return null;
    const scrollerTop = this.scroller.getBoundingClientRect().top;
    for (let index = Math.max(current.first, next.first); index < Math.min(current.last, next.last); index++) {
      const element = this.blockElement(index);
      const rect = element?.getBoundingClientRect();
      if (!element || element.classList.contains(PLACEHOLDER_CLASS) || !rect || !(rect.height > 0) || rect.bottom <= scrollerTop) continue;
      // 视口顶落在大容器（表格 / 长列表）里面：参照物改取视口顶下的第一行 / 项。容器自己的顶边在视口上方，
      // 行级的换窗挪不动它，纠正不了换窗途中被钳下去的滚动位置
      const span = topBlockSpan(doc, index);
      const row = span && this.childReference(span.from, ranges, scrollerTop);
      if (row) return row;
      const block = index;
      return { resolve: () => this.blockElement(block), top: rect.top };
    }
    return null;
  }

  /** 子窗口的参照物：换窗前后都在页面里、位于视口顶或其下的第一行 / 项；容器没有二级窗口时为 null。 */
  protected childReference(parent: number, ranges: readonly BlockRange[], scrollerTop: number): { resolve: () => HTMLElement | null; top: number } | null {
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
  // 由上层协调器实现的跨层操作。
  abstract addressAtTop(): { index: number; offset: number; height: number; top: number } | null;

}
