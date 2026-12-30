// @vitest-environment jsdom
// pm/window/block-window.test.ts —— 窗口控制器里的纯函数（009 A 阶段），以及阅读锚点（010 T021；data-model.md ReadingAnchor）。
// 锚点用例走真实内核 + 真实阅读面，版面用公共夹具的假几何驱动（tests/helpers/pm-window-harness.ts）。
// 钉住的是契约里的行为（contracts/navigation.md「迟到的排版」第 3、4 步，FR-014）：延迟到达的高度、校准重估与留块到位
// 都按有效锚点补偿一次；贴底只保持底边，直到读者主动滚向别处；文档编辑按事务映射锚点，删了目标就锚到存活的邻块；
// 新的导航使旧回调作废。夹具的滚动容器写 scrollTop 会同步派发 scroll 事件——比真机更严：自补的滚动事件当场就要不被当成别人在滚。
import { describe, expect, it, vi } from 'vitest';
import { EditorState, Plugin, TextSelection } from 'prosemirror-state';
import { Schema } from 'prosemirror-model';
import { EditorView } from 'prosemirror-view';
import { undoDepth } from 'prosemirror-history';
import { mergeAdjacent, onlyAddsRanges, type ReadingAnchor } from './block-window';
import { SlotTable } from './layout-table';
import { APPEND_PASS_MAX, attachWindowHost, windowStateKey, windowStatePlugin, type BlockRange, type WindowHost } from './window-plugin';
import type { MarkdownSurface } from '../view';
import { setScrollSwapDeferralEnabled, setWindowEditingEnabled } from './window-policy';
import { required } from '../../../../tests/required';
import { __columnMeasureStatsForTest, __forgetColumnWidthsForTest, measureColumnWidths, SAMPLE_HEAD_ROWS, SAMPLE_MAX_ROWS, selectRepresentativeRows } from './table-columns';
import { ensureRenderService, renderNodeViewPlugin } from '../nodeviews/render';
import { markdownSchema } from '../schema';
import { markdownWordStats, requestMarkdownWordStats } from '../word-count';
import { markUserScroll } from '../../../common/user-scroll';
import {
  BLOCK_PX, GAP_PX, ROW_PX, SLOT_PX, VIEWPORT_PX, SCROLLER_TOP, childrenOf, flush, isOffWindow, isSpacer, open, paragraphs, heightOverrides,
} from '../../../../tests/helpers/pm-window-harness';
import { installResizeObserver } from '../../../../tests/helpers/pm-window-resize';

describe('真实呈现的各段', () => {
  it('重叠或首尾相接的区间并成一段：留到出图的块落在主区间里或紧挨着时，不多出一段', () => {
    const range = (first: number, last: number) => ({ parent: -1, first, last });
    // 留到出图的块在主区间里（迟滞检查按较小余量登记过）
    expect(mergeAdjacent([range(15, 55), range(34, 35)])).toEqual([range(15, 55)]);
    // 紧挨主区间末尾的留块：并成一段
    expect(mergeAdjacent([range(15, 40), range(40, 41)])).toEqual([range(15, 41)]);
    // 与主区间隔着空隙的留块：自成一段，空隙由合并占位撑
    expect(mergeAdjacent([range(15, 40), range(60, 61)])).toEqual([range(15, 40), range(60, 61)]);
    // 选区钉住的块在前
    expect(mergeAdjacent([range(3, 4), range(15, 40)])).toEqual([range(3, 4), range(15, 40)]);
    // 被包住的区间
    expect(mergeAdjacent([range(10, 50), range(12, 20), range(20, 30)])).toEqual([range(10, 50)]);
    expect(mergeAdjacent([])).toEqual([]);
  });
});

/** 控制器里用例要读的状态（门禁同样经 surface.window 读取）。 */
interface WindowInternals {
  readingAnchor: ReadingAnchor;
  windowRanges: readonly BlockRange[];
  blockHeight(index: number): number;
  /** 第 index 块顶边在布局表里的位置；传块数即全表总高。 */
  blockTop(index: number): number;
  windowGeneration: number;
  stats(): { apply: { swaps: number }; spacers: { count: number; mismatched: number; maxDrift: number } };
  calibration: Map<string, number>;
  reestimateCursor: number;
  memory: { invalidate(): void };
  calibrate(type: string, ratio: number): void;
  reestimate(): void;
  revealEnd(): void;
  scrollToBlock(index: number, offset?: number): boolean;
  relayout(): void;
  /** 布局表与「合并占位待重写」标记：用例直接改一块的登记高度再提交，模拟一批重估改了窗口外的高度。 */
  table: { height(index: number): number; heightMeasured(index: number): boolean; gap(index: number): number; set(index: number, height: number, gap: number): void };
  layoutDirty: boolean;
  commitTable(): void;
  rememberReading(force?: boolean): void;
}
const internals = (surface: { windowStats(): unknown }): WindowInternals => (surface as unknown as { window: WindowInternals }).window;
/** 分批重估的空闲延迟（与 block-window.ts 的 REESTIMATE_IDLE_MS 同值）。 */
const REESTIMATE_IDLE_MS = 400;
/** 万块级文档走分批重估：等读者停手才起跑、批次之间让帧，这里用假定时器与假帧驱动到收敛。 */
const useBatchedTimers = (): void => {
  vi.useFakeTimers({ toFake: ['requestAnimationFrame', 'cancelAnimationFrame', 'setTimeout', 'clearTimeout', 'performance'] });
};
/** 块顶相对视口顶的位置（px；负数表示在视口上方）。 */
const topOf = (element: Element): number => element.getBoundingClientRect().top - SCROLLER_TOP;
/**
 * 引擎把滚动位置取整到物理像素（设备像素比例 1.25 时一步 0.8px）：给夹具的滚动容器套一层同样的取整——
 * 写下去的值先取整再交给夹具（夹具的几何与滚动事件照旧由它自己算）。
 */
const snapScroll = (scroller: HTMLElement, step = 0.8): (() => void) => {
  const desc = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollTop')!;
  Object.defineProperty(scroller, 'scrollTop', { configurable: true, enumerable: true,
    get(this: HTMLElement) { return desc.get!.call(this); },
    set(this: HTMLElement, value: number) { desc.set!.call(this, Math.round(value / step) * step); } });
  return () => { delete (scroller as { scrollTop?: unknown }).scrollTop; };
};

describe('阅读锚点：误差一个量化步内不重记', () => {
  it('分批重估把内容挪了恰好一步（锚点记的位置比实际低 1px）：锚点不跟着漂，内容被拉回锚点位置', async () => {
    // 真机（2026-11-29）：dpr 1.25 时一步 0.8px，分批重估每帧把内容挪一步；旧逻辑在误差 ≥ 一步时把锚点重记为
    // 漂移后的位置，锚点跟着漂、没有任何一帧把内容拉回——停手后位移 1.2px。这里 dpr=1、一步=1px。
    const { surface, scroller } = await open(paragraphs(400));
    const window_ = internals(surface) as unknown as {
      readingAnchor: ReadingAnchor; anchor: ReadingAnchor; rememberReading(force?: boolean): void;
      addressAtTop(): { index: number; offset: number; top: number } | null;
    };
    scroller.scrollTop = 200 * SLOT_PX + 20;
    await flush();
    expect(window_.readingAnchor).toMatchObject({ mode: 'anchored', index: 200 });
    const at = window_.addressAtTop()!;
    // 模拟漂移：锚点记的位置比此刻实际位置低 1px（内容被挪高了一步）
    window_.anchor = { ...window_.readingAnchor, viewportTop: at.top + 1 };
    const before = scroller.scrollTop;
    window_.rememberReading();
    // 锚点没有被重记成漂移后的位置
    expect(window_.readingAnchor.index).toBe(at.index);
    expect(window_.readingAnchor.viewportTop).toBeCloseTo(at.top + 1, 6);
    // 内容被纠回锚点位置：滚动位置减 1，视口顶在读的地址回到锚点记的位置
    expect(scroller.scrollTop - before).toBeCloseTo(-1, 6);
    expect(window_.addressAtTop()!.top).toBeCloseTo(at.top + 1, 6);
  });

  it('量化残差把锚块推过视口顶边界：仍按原块纠回，不把下一整块接受成新阅读位置', async () => {
    // 真机 run #8：落点的锚块底边只剩约 1px；分批重估的量化残差把它推到视口顶之上后，
    // addressAtTop 改取下一块，旧逻辑随即重记锚点，之后每批残差都被吸收成新的漂移。
    const { surface, scroller, view } = await open(paragraphs(400));
    const window_ = internals(surface) as unknown as {
      readingAnchor: ReadingAnchor; anchor: ReadingAnchor; rememberReading(force?: boolean): void;
      addressAtTop(): { index: number; offset: number; top: number } | null;
    };
    const restore = snapScroll(scroller, 1);
    try {
      scroller.scrollTop = 200 * SLOT_PX + BLOCK_PX - 1;
      await flush();
      const anchor = childrenOf(view)[200]!;
      expect(window_.readingAnchor).toMatchObject({ mode: 'anchored', index: 200 });
      const initialTop = topOf(anchor);
      expect(initialTop).toBeCloseTo(-(BLOCK_PX - 1), 1);
      const before = scroller.scrollTop;
      // 只挪一个物理像素：原块底边恰好到视口顶。夹具的滚动事件会同步走一遍产品对齐，
      // 因而这里同时覆盖「地址查询已改报下一块」与随后显式记读两条入口。
      scroller.scrollTop = before + 1;
      window_.rememberReading();
      expect(window_.readingAnchor).toMatchObject({ mode: 'anchored', index: 200 });
      expect(window_.readingAnchor.viewportTop).toBeCloseTo(initialTop, 6);
      expect(scroller.scrollTop).toBeCloseTo(before, 6);
      expect(topOf(anchor)).toBeCloseTo(initialTop, 6);
    } finally { restore(); }
  });
});

describe('阅读锚点：延迟到达的高度', () => {
  it('尺寸补偿前的同步不把图片造成的瞬态大位移记成新锚点：无新输入时仍等原块补偿', async () => {
    const observer = installResizeObserver();
    try {
      const { surface, scroller, view } = await open(paragraphs(400));
      const window_ = internals(surface);
      scroller.scrollTop = 200 * SLOT_PX + 20;
      await flush();
      expect(window_.readingAnchor).toMatchObject({ mode: 'anchored', index: 200 });
      const children = childrenOf(view), anchor = children[200]!, before = scroller.scrollTop;
      // 图片在视口顶之上先长高，ResizeObserver 尚未补偿；插件的同步却先到了。
      heightOverrides.set(children[198]!, BLOCK_PX + 80);
      window_.rememberReading();
      // 输入版本没有变化：这不是读者滚动，不能把地址查询此刻命中的别的块接受成新锚点。
      expect(window_.readingAnchor).toMatchObject({ mode: 'anchored', index: 200 });
      expect(window_.readingAnchor.viewportTop).toBeCloseTo(-20, 1);
      expect(scroller.scrollTop).toBe(before);
      observer.resized([{ target: children[198]! }]);
      await flush();
      expect(window_.readingAnchor).toMatchObject({ mode: 'anchored', index: 200 });
      expect(topOf(anchor)).toBeCloseTo(-20, 1);
      expect(scroller.scrollTop).toBeCloseTo(before + 80, 1);
      // 相反，确有新输入的大位移必须照常接管，不能被「等待补偿」误锁住。
      markUserScroll(scroller);
      scroller.scrollTop += 2 * SLOT_PX;
      await flush();
      expect(window_.readingAnchor).toMatchObject({ mode: 'anchored', index: 202 });
      expect(topOf(childrenOf(view)[202]!)).toBeCloseTo(-20, 1);
    } finally { observer.restore(); }
  });

  it('一批尺寸通知先把布局表更新完、再按锚点补偿一次：跨着视口顶的块出图变高、上面的块变矮，视口顶在读的还是那一块，其下内容不动', async () => {
    const observer = installResizeObserver();
    try {
      const { surface, scroller, view } = await open(paragraphs(400));
      const window_ = internals(surface);
      scroller.scrollTop = 200 * SLOT_PX + 20;
      await flush();
      // 版面一致：视口顶在读第 200 块、块内 20px
      expect(window_.readingAnchor).toMatchObject({ mode: 'anchored', index: 200 });
      expect(window_.readingAnchor.offset).toBeCloseTo(20, 2);
      expect(window_.readingAnchor.viewportTop).toBeCloseTo(-20, 2);
      const children = childrenOf(view);
      expect(topOf(children[200]!)).toBeCloseTo(-20, 2);
      const before = scroller.scrollTop, belowTop = topOf(children[201]!);
      // 同一批通知：跨着视口顶的第 200 块出图变高 40，它上面的第 198 块变矮 15
      heightOverrides.set(children[200]!, BLOCK_PX + 40);
      heightOverrides.set(children[198]!, BLOCK_PX - 15);
      observer.resized([{ target: children[200]! }, { target: children[198]! }]);
      await flush();
      // 布局表已是新高度；第 200 块的底边保持原位（变高的 40 与上面变矮的 15 各补一次，合成一次），第 201 块不动
      expect(window_.blockHeight(200)).toBe(BLOCK_PX + 40);
      expect(window_.blockHeight(198)).toBe(BLOCK_PX - 15);
      expect(scroller.scrollTop).toBeCloseTo(before + 25, 6);
      expect(topOf(children[201]!)).toBeCloseTo(belowTop, 6);
      // 补偿之后锚点仍是这一块：块内位置随块变高而下移（底边不动）
      expect(window_.readingAnchor).toMatchObject({ mode: 'anchored', index: 200 });
      expect(window_.readingAnchor!.offset).toBeCloseTo(60, 2);
    } finally { observer.restore(); }
  });

  it('跨着视口顶的块还没出图（源码占位比成图高）、出图后变矮：按地址落位——视口顶落在这一块里的深度占比不变，不整段补也不整段不补；上面已到位的块变矮照常补', async () => {
    const observer = installResizeObserver();
    try {
      const { surface, scroller, view } = await open(paragraphs(400));
      const window_ = internals(surface);
      scroller.scrollTop = 200 * SLOT_PX;
      await flush();
      const straddling = childrenOf(view)[200]!, above = childrenOf(view)[198]!;
      // 两块里各有一条还没出图的公式：源码占位比成图高（此刻分别量到 120 与 100），记成未到位的加载态高度
      const placeholder = (block: HTMLElement, height: number): HTMLSpanElement => {
        const pending = document.createElement('span'); pending.className = 'md-render-preview'; pending.dataset.renderState = 'pending';
        block.append(pending); heightOverrides.set(block, height);
        return pending;
      };
      const pendingTop = placeholder(straddling, 120), pendingAbove = placeholder(above, 100);
      observer.resized([{ target: straddling }, { target: above }]);
      await flush();
      expect(window_.blockHeight(200)).toBe(120);
      expect(window_.blockHeight(198)).toBe(100);
      // 按地址落位（切换渲染面恢复阅读位置走的就是它）：视口顶落在第 200 块顶边之下 28px
      expect(window_.scrollToBlock(200, 28)).toBe(true);
      await flush();
      expect(topOf(straddling)).toBeCloseTo(-28, 1);
      expect(window_.readingAnchor).toMatchObject({ mode: 'anchored', index: 200 });
      expect(window_.readingAnchor.offset).toBeCloseTo(28, 1);
      const before = scroller.scrollTop, belowTop = topOf(childrenOf(view)[201]!);
      expect(belowTop).toBeGreaterThan(90);
      // 出图：两块都收到成图的高度（第 200 块只剩 20，比视口顶落在块内的深度还小）
      pendingTop.remove(); pendingAbove.remove();
      heightOverrides.set(straddling, 20); heightOverrides.set(above, BLOCK_PX);
      observer.resized([{ target: straddling }, { target: above }]);
      await flush();
      expect(window_.blockHeight(200)).toBe(20);
      expect(window_.blockHeight(198)).toBe(BLOCK_PX);
      // 地址说的是「视口顶在这一块的几分之几处」（28 / 120）：出图收成 20 之后还是这个占比——块顶在视口顶上方约 4.67px；
      // 上面那一块变矮的 60 照常整段补进滚动位置
      expect(topOf(straddling)).toBeCloseTo(-28 * 20 / 120, 1);
      expect(scroller.scrollTop).toBeCloseTo(before - 60 - (120 - 20) * 28 / 120, 1);
      expect(topOf(childrenOf(view)[201]!)).toBeCloseTo(belowTop - 100 + (120 - 20) * 28 / 120, 1);
      // 对照：已出图的块跨着视口顶变了高（变回 40、再矮 10）：照旧按「其下内容不动」补
      heightOverrides.set(straddling, BLOCK_PX);
      observer.resized([{ target: straddling }]);
      await flush();
      heightOverrides.set(straddling, BLOCK_PX - 10);
      observer.resized([{ target: straddling }]);
      await flush();
      expect(topOf(childrenOf(view)[201]!)).toBeCloseTo(belowTop - 100 + (120 - 20) * 28 / 120, 1);
      expect(topOf(straddling)).toBeCloseTo(-28 * 20 / 120 - 10, 1);
    } finally { observer.restore(); }
  });

  it('落位目标块还没到位、但读者随后滚了一下：它到位时照旧按「其下内容不动」补，落位时的地址不再优待', async () => {
    const observer = installResizeObserver();
    try {
      const { surface, scroller, view } = await open(paragraphs(400));
      const window_ = internals(surface);
      scroller.scrollTop = 200 * SLOT_PX;
      await flush();
      const straddling = childrenOf(view)[200]!;
      const pending = document.createElement('span'); pending.className = 'md-render-preview'; pending.dataset.renderState = 'pending';
      straddling.append(pending); heightOverrides.set(straddling, 120);
      observer.resized([{ target: straddling }]);
      await flush();
      expect(window_.scrollToBlock(200, 28)).toBe(true);
      expect(topOf(straddling)).toBeCloseTo(-28, 1);
      // 读者滚了 10px（输入序号前进）：目标块仍跨着视口顶
      markUserScroll(scroller);
      scroller.scrollTop += 10;
      await flush();
      expect(topOf(straddling)).toBeCloseTo(-38, 1);
      const belowTop = topOf(childrenOf(view)[201]!);
      // 到位：变回 40。按通用规则补 80——这一块的底边与它下面的内容不动，块顶落到视口顶之下 42px
      pending.remove();
      heightOverrides.set(straddling, BLOCK_PX);
      observer.resized([{ target: straddling }]);
      await flush();
      expect(topOf(childrenOf(view)[201]!)).toBeCloseTo(belowTop, 1);
      expect(topOf(straddling)).toBeCloseTo(42, 1);
    } finally { observer.restore(); }
  });

  it('分批重估每批同时重写合并占位并按锚点补偿一次：视口顶在读的块不动，滚动条总长随布局表走，不引来二次换窗', async () => {
    useBatchedTimers();
    try {
      const { surface, scroller, view, layout } = await open(paragraphs(2400));
      const window_ = internals(surface);
      // 高度记忆按「块内容 + 版式」跨阅读面共享：前面的用例用 heightOverrides 量到过同文段落的别的高度，
      // 会把这里换窗对齐用的布局表带偏 25px。本用例考察的是「按系数重估」这条路，从干净的记忆起步。
      window_.memory.invalidate();
      /** 先让等起跑的定时器到点，再逐帧推进到在途的分批重估收敛。 */
      const settle = async (): Promise<void> => {
        await vi.advanceTimersByTimeAsync(REESTIMATE_IDLE_MS + 20); await flush();
        for (let frame = 0; frame < 600 && window_.reestimateCursor >= 0; frame++) { await vi.advanceTimersByTimeAsync(20); await flush(); }
        expect(window_.reestimateCursor).toBe(-1);
      };
      await settle();
      scroller.scrollTop = 600 * SLOT_PX + 15;
      await flush();
      await settle();
      const anchor = childrenOf(view)[600]!;
      expect(topOf(anchor)).toBeCloseTo(-15, 1);
      const swaps = window_.stats().apply.swaps;
      // 从没进过窗口的块按新系数重估（系数抬到上限，估高约 25px × 2.2）：上方合并占位随之一批批变高
      window_.memory.invalidate();
      window_.calibrate('paragraph', 5);
      window_.reestimate();
      await vi.advanceTimersByTimeAsync(REESTIMATE_IDLE_MS + 20); await flush();
      expect(window_.reestimateCursor).toBeGreaterThan(0);
      let batches = 0;
      for (let frame = 0; frame < 600 && window_.reestimateCursor >= 0; frame++) {
        await vi.advanceTimersByTimeAsync(20); await flush();
        batches++;
        // 每一批之后：读的还是第 600 块、块内 15px（漂移不超过 1px）；滚动条总高与布局表一致
        expect(layout.topIndex(scroller)).toBe(600);
        expect(Math.abs(topOf(anchor) + 15)).toBeLessThanOrEqual(1);
        expect(Math.abs(scroller.scrollHeight - window_.blockTop(2400))).toBeLessThanOrEqual(GAP_PX);
      }
      expect(batches).toBeGreaterThan(3);
      // 没量过的块确实按新系数重写了；全程没有换窗（布局表与占位一致，随后的对齐不必再换一次）
      expect(window_.blockHeight(501)).toBeGreaterThan(BLOCK_PX + 10);
      expect(window_.stats().apply.swaps).toBe(swaps);
      expect(window_.readingAnchor).toMatchObject({ mode: 'anchored', index: 600 });
    } finally { vi.useRealTimers(); }
  });
});

describe('阅读锚点：取整残差与估算差', () => {
  it('十批重估各留下零点几像素的取整残差：锚点按视口顶那一块的真实位置闭环纠回，停手后不漂', async () => {
    const { surface, scroller, view } = await open(paragraphs(400));
    const window_ = internals(surface);
    const restore = snapScroll(scroller);
    try {
      scroller.scrollTop = 200 * SLOT_PX + 15;
      await flush();
      const anchor = childrenOf(view)[200]!;
      // 引擎取整后视口顶在第 200 块内 15.2px
      expect(topOf(anchor)).toBeCloseTo(-15.2, 2);
      // 十批重估：上方合并占位每批长高 517.73px，补偿写下去被引擎取整成 517.6px，每批留下 0.13px 残差
      for (let batch = 0; batch < 10; batch++) {
        window_.table.set(100 + batch, BLOCK_PX + 517.73, window_.table.gap(100 + batch));
        window_.layoutDirty = true;
        // 只改表、没重写占位：窗口外的占位还停在旧表上，一致性核对必须报出来
        expect(window_.stats().spacers.mismatched).toBeGreaterThan(0);
        window_.commitTable();
        await flush();
        expect(window_.stats().spacers).toMatchObject({ count: 2, mismatched: 0 });
        // 残差不满半个物理像素时纠不进去（写下去还是取整回原处），满半格就纠：读的始终是第 200 块、块内 15px（差不超过一个物理像素）
        expect(window_.readingAnchor).toMatchObject({ mode: 'anchored', index: 200 });
        expect(Math.abs(topOf(anchor) + 15.2)).toBeLessThanOrEqual(0.8);
      }
      expect(Math.abs(window_.readingAnchor.offset - 15.2)).toBeLessThanOrEqual(0.1);
      // 此后一次到位的延迟高度（图片出图）照旧按同一锚点补：眼前内容不动
      const before = topOf(anchor);
      heightOverrides.set(childrenOf(view)[150]!, BLOCK_PX + 30);
      window_.table.set(150, BLOCK_PX + 30, window_.table.gap(150));
      window_.layoutDirty = true;
      window_.commitTable();
      await flush();
      expect(Math.abs(topOf(anchor) - before)).toBeLessThanOrEqual(0.8);
    } finally { restore(); }
  });

  it('向上滚进没呈现过的区域：刚进窗口的块按估算差补一次（视口下的参照块不动），不补两次', async () => {
    // 第 230 块是一段长文：估算约 400px，夹具里实际 40px；它从没进过窗口，布局表里只有估算
    const long = '长'.repeat(400);
    const doc = Array.from({ length: 400 }, (_, index) => (index === 230 ? long + '\n\n' : index % 10 === 0 ? `## H${index}\n\n` : `Marker-${index} paragraph text.\n\n`)).join('');
    const { surface, scroller, view } = await open(doc);
    const window_ = internals(surface);
    expect(window_.scrollToBlock(300, 0)).toBe(true);
    await flush();
    expect(window_.table.height(230)).toBeGreaterThan(300); // 估算在，实测没有
    // 向上滚：新窗口从第 200 块起，参照块是换窗前后都在页面里的第 264 块——换窗前它在视口顶之下这么远（按旧表撑的占位）
    const target = 238 * SLOT_PX, heldTop = window_.blockTop(264) - target, inflation = window_.blockTop(264) - 264 * SLOT_PX;
    scroller.scrollTop = target;
    await flush();
    const children = childrenOf(view);
    expect(window_.table.height(230)).toBe(BLOCK_PX); // 进窗口就量准
    // 估算差在参照物的位移里已经补过一次：参照块还在原处，滚动位置只让出被估算撑多的那一段
    expect(Math.abs(topOf(children[264]!) - heldTop)).toBeLessThanOrEqual(1);
    expect(Math.abs(scroller.scrollTop - (target - inflation))).toBeLessThanOrEqual(1);
    expect(topOf(children[window_.readingAnchor.index]!)).toBeGreaterThanOrEqual(-1);
  });

  it('换窗途中刚挂上来的块与布局表的高度差不在这里补（参照物补偿已补那一次）；一直在窗口里的块变高照旧补', async () => {
    const { surface, scroller, view, layout } = await open(paragraphs(400));
    const window_ = internals(surface) as unknown as {
      apply(ranges: unknown): void; desiredRanges(): unknown; measureShift: number; table: { height(index: number): number };
      measuredTop: Set<Element>;
    };
    scroller.scrollTop = 200 * SLOT_PX; await flush();
    const anchorIndex = layout.topIndex(scroller);
    const block = childrenOf(view)[anchorIndex - 5] as HTMLElement, settled = window_.table.height(anchorIndex - 5);
    expect(window_.measuredTop.has(block)).toBe(true);
    // 对照：一直在窗口里的块比布局表高 25px——当场补
    heightOverrides.set(block, settled + 25);
    window_.apply(window_.desiredRanges());
    await flush();
    expect(window_.measureShift).toBe(25);
    // 刚随换窗挂上来的块（上一次量顶层块时还不在页面里）：重新呈现的图片段落先按「加载中」提示量到、比布局表高 25px。
    // 布局表记的是它上一次到位的高度，此刻的差是换窗本身带来的位移，参照物补偿按「挂上前记的位置」比，已经补过那一次
    heightOverrides.set(block, settled);
    window_.apply(window_.desiredRanges());
    await flush();
    heightOverrides.set(block, settled + 25);
    window_.measuredTop.delete(block);
    const before = scroller.scrollTop;
    window_.apply(window_.desiredRanges());
    await flush();
    expect(window_.measureShift).toBe(0);
    expect(scroller.scrollTop).toBeCloseTo(before, 6);
    expect(window_.measuredTop.has(block)).toBe(true);
  });
});

describe('阅读锚点：贴底', () => {
  it('贴底时延迟高度到达只保持底边：自补的滚动事件不结束贴底；读者滚走之后贴底结束，之后的高度变化保持眼前内容', async () => {
    const observer = installResizeObserver();
    try {
      const { surface, scroller, view, layout } = await open(paragraphs(400));
      const window_ = internals(surface);
      const gap = (): number => scroller.scrollHeight - VIEWPORT_PX - scroller.scrollTop;
      scroller.scrollTop = 10000;
      await flush();
      window_.revealEnd();
      await flush();
      expect(gap()).toBe(0);
      expect(window_.readingAnchor?.mode).toBe('endPinned');
      // 一批：视口顶之上的一块变高 200、视口里的末块变高 80——底边都还贴着文末
      let children = childrenOf(view);
      const above = children.filter(element => !isOffWindow(element) && element.getBoundingClientRect().bottom <= SCROLLER_TOP).pop()!;
      heightOverrides.set(above, BLOCK_PX + 200);
      heightOverrides.set(children[399]!, BLOCK_PX + 80);
      observer.resized([{ target: above }, { target: children[399]! }]);
      await flush();
      expect(gap()).toBe(0);
      expect(window_.readingAnchor?.mode).toBe('endPinned');
      // 读者滚轮向上 100px：贴底同步结束，锚到此刻在读的位置
      scroller.dispatchEvent(new Event('wheel'));
      scroller.scrollTop -= 100;
      await flush();
      expect(window_.readingAnchor?.mode).toBe('anchored');
      // 之后再有延迟高度：眼前内容不动，不再贴底（文末仍在视口底边之下 100px）
      children = childrenOf(view);
      const visible = children[layout.topIndex(scroller)]!, visibleTop = topOf(visible);
      const grown = children.filter(element => !isOffWindow(element) && element !== visible && element.getBoundingClientRect().bottom <= SCROLLER_TOP).pop()!;
      heightOverrides.set(grown, BLOCK_PX + 60);
      observer.resized([{ target: grown }]);
      await flush();
      expect(topOf(visible)).toBeCloseTo(visibleTop, 6);
      expect(gap()).toBe(100);
    } finally { observer.restore(); }
  });


  it('贴底期间上方块高收缩、浏览器把滚动位置钳到新的最底：不当作读者滚走，贴底保持；随后视口内的长高照常补偿', async () => {
    const observer = installResizeObserver();
    try {
      const { surface, scroller, view } = await open(paragraphs(400));
      const window_ = internals(surface);
      const gap = (): number => scroller.scrollHeight - VIEWPORT_PX - scroller.scrollTop;
      scroller.scrollTop = 10000;
      await flush();
      window_.revealEnd();
      await flush();
      expect(window_.readingAnchor?.mode).toBe('endPinned');
      // 视口顶之上的一块变矮 60：总高缩小。真实浏览器在下一次排版就把滚动位置钳到新的最底（jsdom 不做钳位，这里如实模拟），
      // 随后的 scroll 事件到达时位置已与登记值不同
      let children = childrenOf(view);
      const above = children.filter(element => !isOffWindow(element) && element.getBoundingClientRect().bottom <= SCROLLER_TOP).pop()!;
      heightOverrides.set(above, BLOCK_PX - 60);
      observer.resized([{ target: above }]);
      scroller.scrollTop = scroller.scrollHeight - VIEWPORT_PX;
      await flush();
      expect(window_.readingAnchor?.mode).toBe('endPinned');
      expect(gap()).toBe(0);
      // 随后视口里的末块长高 80：仍贴底——不解除贴底，这次长高才会被补偿
      children = childrenOf(view);
      heightOverrides.set(children[399]!, BLOCK_PX + 80);
      observer.resized([{ target: children[399]! }]);
      await flush();
      expect(window_.readingAnchor?.mode).toBe('endPinned');
      expect(gap()).toBe(0);
      // 对照：读者真的滚走 100px，贴底同步结束
      scroller.dispatchEvent(new Event('wheel'));
      scroller.scrollTop -= 100;
      await flush();
      expect(window_.readingAnchor?.mode).toBe('anchored');
    } finally { observer.restore(); }
  });

  it('贴底期间分批重估：每一批都重新贴底，估算收缩也不把视口拉离文末', async () => {
    useBatchedTimers();
    try {
      const { surface, scroller } = await open(paragraphs(2400));
      const window_ = internals(surface);
      const settle = async (): Promise<void> => {
        await vi.advanceTimersByTimeAsync(REESTIMATE_IDLE_MS + 20); await flush();
        for (let frame = 0; frame < 600 && window_.reestimateCursor >= 0; frame++) { await vi.advanceTimersByTimeAsync(20); await flush(); }
        expect(window_.reestimateCursor).toBe(-1);
      };
      await settle();
      window_.revealEnd();
      await flush();
      const gap = (): number => scroller.scrollHeight - VIEWPORT_PX - scroller.scrollTop;
      expect(gap()).toBe(0);
      // 系数压到下限：没量过的块估得更矮，上方合并占位一批批收缩
      window_.memory.invalidate();
      window_.calibrate('paragraph', 0.2);
      window_.reestimate();
      await vi.advanceTimersByTimeAsync(REESTIMATE_IDLE_MS + 20); await flush();
      let batches = 0;
      for (let frame = 0; frame < 600 && window_.reestimateCursor >= 0; frame++) {
        await vi.advanceTimersByTimeAsync(20); await flush();
        batches++;
        expect(gap()).toBe(0);
        expect(window_.readingAnchor?.mode).toBe('endPinned');
      }
      expect(batches).toBeGreaterThan(3);
    } finally { vi.useRealTimers(); }
  });

  it('贴底之后，先前留着等出图的块到期到位（旧的到期回调）：不挪视口、不结束贴底', async () => {
    const observer = installResizeObserver();
    try {
      const { surface, scroller, view } = await open(paragraphs(400));
      const window_ = internals(surface);
      const gap = (): number => scroller.scrollHeight - VIEWPORT_PX - scroller.scrollTop;
      const block = (): HTMLElement => childrenOf(view)[251]!;
      // 第 251 块里有一条还没出图的公式，此刻的加载态高 80
      scroller.scrollTop = 251 * SLOT_PX - 200; await flush();
      const pending = document.createElement('span'); pending.className = 'md-render-preview'; pending.dataset.renderState = 'pending';
      block().append(pending);
      heightOverrides.set(block(), 80);
      observer.resized([{ target: block() }]);
      await flush();
      expect(window_.blockHeight(251)).toBe(80);
      // 滚远：它被留着等出图（到期检查已排）；随后读者跳到文末（贴底）
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
      scroller.scrollTop = 9000; await flush();
      expect(isOffWindow(block())).toBe(false);
      window_.revealEnd();
      await flush();
      expect(gap()).toBe(0);
      // 出图了、高度回到 40，到期检查把它换出窗口：块在视口顶之上变了高
      pending.remove();
      heightOverrides.set(block(), 40);
      await vi.advanceTimersByTimeAsync(1700); await flush();
      expect(isOffWindow(block())).toBe(true);
      expect(window_.blockHeight(251)).toBe(40);
      expect(window_.readingAnchor?.mode).toBe('endPinned');
      expect(gap()).toBe(0);
    } finally { vi.useRealTimers(); observer.restore(); }
  });
});

describe('阅读锚点：陈旧回调与文档编辑', () => {
  it('陈旧回调：排好的重估帧在新的导航之后作废，不按旧位置补偿；停手后从头重估，落点不动', async () => {
    useBatchedTimers();
    try {
      const { surface, scroller, view } = await open(paragraphs(2400));
      const window_ = internals(surface);
      const settle = async (): Promise<void> => {
        await vi.advanceTimersByTimeAsync(REESTIMATE_IDLE_MS + 20); await flush();
        for (let frame = 0; frame < 600 && window_.reestimateCursor >= 0; frame++) { await vi.advanceTimersByTimeAsync(20); await flush(); }
        expect(window_.reestimateCursor).toBe(-1);
      };
      await settle();
      scroller.scrollTop = 600 * SLOT_PX + 15;
      await flush();
      await settle();
      // 起跑、第一批跑完，下一批的帧已经排好
      window_.memory.invalidate();
      window_.calibrate('paragraph', 5);
      window_.reestimate();
      await vi.advanceTimersByTimeAsync(REESTIMATE_IDLE_MS + 20); await flush();
      expect(window_.reestimateCursor).toBeGreaterThan(0);
      // 新的地图操作：跳到第 2300 块（落点先呈现、再按实测几何滚到位）
      expect(window_.scrollToBlock(2300, 0)).toBe(true);
      await flush();
      const landed = childrenOf(view)[2300]!;
      const untouched = window_.blockHeight(501); // 旧这一轮只写到了第 400 块：501 还没动
      expect(Math.abs(topOf(landed))).toBeLessThanOrEqual(1);
      expect(window_.readingAnchor).toMatchObject({ mode: 'anchored', index: 2300 });
      // 旧帧到点：作废（不拿旧位置补偿），等停手再从头来
      await vi.advanceTimersByTimeAsync(20); await flush();
      expect(window_.reestimateCursor).toBe(-1);
      expect(Math.abs(topOf(landed))).toBeLessThanOrEqual(1);
      expect(window_.blockHeight(501)).toBe(untouched);
      // 停手后一轮从头做完：落点不动，布局表与合并占位一致
      await settle();
      expect(Math.abs(topOf(landed))).toBeLessThanOrEqual(1);
      expect(Math.abs(scroller.scrollHeight - window_.blockTop(2400))).toBeLessThanOrEqual(GAP_PX);
    } finally { vi.useRealTimers(); }
  });

  it('目标删除：锚点按事务映射——上方删块跟着前移，锚点块被删就锚到顶上来的邻块，原地改写仍是它；同一任务里重排按映射后的地址放回', async () => {
    setWindowEditingEnabled(true); // 可编辑形态才会真的改文档（渲染预览是只读的）
    try {
      const { surface, scroller, view, layout } = await open(paragraphs(400), 'wysiwyg');
      const window_ = internals(surface);
      const blockStart = (doc: { child(index: number): { nodeSize: number } }, index: number): number => {
        let at = 0;
        for (let i = 0; i < index; i++) at += doc.child(i).nodeSize;
        return at + 1;
      };
      scroller.scrollTop = 100 * SLOT_PX + 15;
      await flush();
      expect(window_.readingAnchor).toMatchObject({ mode: 'anchored', index: 100 });
      expect(window_.readingAnchor.offset).toBeCloseTo(15, 2);
      // 上方删掉两块：同一块前移到第 98 块，块内位置不变
      let doc = view.state.doc;
      const offset = window_.readingAnchor.offset;
      view.dispatch(view.state.tr.delete(blockStart(doc, 20), blockStart(doc, 22)));
      expect(window_.readingAnchor).toMatchObject({ mode: 'anchored', index: 98 });
      expect(window_.readingAnchor.offset).toBe(offset);
      // 原地改写锚点块（在里面输入）：还是同一位置上的那一块
      doc = view.state.doc;
      view.dispatch(view.state.tr.insertText('x', blockStart(doc, 98)));
      expect(window_.readingAnchor).toMatchObject({ mode: 'anchored', index: 98 });
      expect(window_.readingAnchor.offset).toBe(offset);
      // 删掉第 296–300 块（视口顶在读的第 300 块在内）：第 301 块顶上来，锚到它、块内位置归零
      await flush();
      scroller.scrollTop = 300 * SLOT_PX + 15;
      await flush();
      expect(window_.readingAnchor).toMatchObject({ mode: 'anchored', index: 300 });
      expect(window_.readingAnchor.offset).toBeCloseTo(15, 2);
      doc = view.state.doc;
      view.dispatch(view.state.tr.delete(blockStart(doc, 296), blockStart(doc, 301)));
      // 控制器在文档更新的同一轮里映射锚点，不等随后的对齐
      expect(window_.readingAnchor).toMatchObject({ mode: 'anchored', index: 296, offset: 0 });
      // 排版环境此刻变了（同一任务里）：按映射后的地址放回——视口顶是顶上来的第 301 块（现第 296 块），不是停在旧序号上的别的块
      layout.setScale(1.25);
      window_.relayout();
      await flush();
      const children = childrenOf(view);
      // 标记号 = 原序号 + 2：本用例前半段删过第 20–21 块，原第 301 块的文本是 Marker-303
      expect(children[296]!.textContent).toBe('Marker-303 paragraph text.');
      expect(Math.abs(topOf(children[296]!))).toBeLessThanOrEqual(1);
    } finally { setWindowEditingEnabled(false); }
  });
});

/** 比例导航的落点核对（contracts/navigation.md「点击、拖动与迟到的排版」第 1、2 步，FR-013）。
 * 比例按窗口布局表的刻度取（地图就是按这张表画的：点在哪一条纹就落到哪一块），落点是否准按夹具的真实几何量
 *（目标块真在页面里、块顶相对视口顶的 CSS 像素、视口里的占位），不经被测的适配器。 */
describe('比例导航：模型地址同步落位', () => {
  const COUNT = 400;
  type View = NonNullable<MarkdownSurface['kernel']['view']>;
  /** 与视口相交的顶层子元素里的占位（普通占位或合并占位），记类名与它相对视口顶的位置。 */
  const placeholdersInView = (view: View): string[] => childrenOf(view).filter(element => {
    const rect = element.getBoundingClientRect();
    return isOffWindow(element) && rect.height > 0 && rect.bottom > SCROLLER_TOP && rect.top < SCROLLER_TOP + VIEWPORT_PX;
  }).map(element => `${element.className}@${Math.round(element.getBoundingClientRect().top - SCROLLER_TOP)}`);
  /** 夹具里第 index 块的文字（序号是 10 的倍数时是标题）。 */
  const textOf = (index: number): string => index % 10 === 0 ? `H${index}` : `Marker-${index} paragraph text.`;
  /** 布局表里纵向位置 y 落在哪一块：最后一个顶边不晚于 y 的块（与地图的反查同一规则）。 */
  const tableIndexAt = (surface: MarkdownSurface, y: number): number => {
    let index = 0;
    while (index + 1 < COUNT && internals(surface).blockTop(index + 1) <= y) index++;
    return index;
  };
  /** 打开文档并取渲染面；ratioTo 给出落在第 index 块顶边以下 offset 像素的比例。 */
  const openRail = async (mode: 'md' | 'wysiwyg' = 'md') => {
    const ctx = await open(paragraphs(COUNT), mode);
    const found = ctx.surface.railAdapter()?.surface;
    if (!found?.scrollToRatio) throw new Error('渲染面应提供按比例定位');
    const rail: typeof found = found;
    const scrollToRatio = found.scrollToRatio!.bind(found) as (ratio: number, snapshot: ReturnType<typeof rail.snapshot>) => void;
    const ratioTo = (index: number, offset = 0): number => (internals(ctx.surface).blockTop(index) + offset) / rail.snapshot().height;
    return { ...ctx, rail, scrollToRatio, ratioTo };
  };

  it('从顶部跳到中段：落位在输入处理的同一任务内完成——不等微任务、不等帧，目标块已真实呈现且块顶在视口顶，视口里没有占位', async () => {
    const { surface, scroller, view, layout, rail, scrollToRatio, ratioTo } = await openRail();
    expect(layout.topIndex(scroller)).toBe(0);
    // 比例 0.5 → 快照高度的一半：地图此刻按布局表画的条纹落在中段（约第 200 块）——取那一块顶边对应的比例
    const snapshot = rail.snapshot();
    const index = tableIndexAt(surface, snapshot.height / 2);
    expect(Math.abs(index - 200)).toBeLessThanOrEqual(10);
    expect(ratioTo(index)).toBeCloseTo(0.5, 2);
    scrollToRatio(ratioTo(index), snapshot);
    let children = childrenOf(view);
    expect(isOffWindow(children[index]!)).toBe(false);
    expect(children[index]!.textContent).toBe(textOf(index));
    expect(topOf(children[index]!)).toBeCloseTo(0, 1);
    expect(placeholdersInView(view)).toEqual([]);
    expect(layout.topIndex(scroller)).toBe(index);
    expect(layout.offsetInTop(scroller)).toBeLessThanOrEqual(1);
    // 随后的对齐（微任务里的 sync）不挪动落点；真实块数仍有界
    await flush();
    children = childrenOf(view);
    expect(isOffWindow(children[index]!)).toBe(false);
    expect(topOf(children[index]!)).toBeCloseTo(0, 1);
    expect(placeholdersInView(view)).toEqual([]);
    expect(surface.windowStats()!.presented).toBeLessThan(120);
  });

  it('块内偏移按真实高度定位：比例落在块顶以下 20px，块顶就在视口顶上方 20px（视口顶在读的还是这一块）', async () => {
    const { surface, scroller, view, layout, rail, scrollToRatio, ratioTo } = await openRail();
    const index = tableIndexAt(surface, rail.snapshot().height / 2);
    scrollToRatio(ratioTo(index, 20), rail.snapshot());
    expect(topOf(childrenOf(view)[index]!)).toBeCloseTo(-20, 1);
    expect(layout.topIndex(scroller)).toBe(index);
    expect(layout.offsetInTop(scroller)).toBeCloseTo(20, 1);
    await flush();
    expect(topOf(childrenOf(view)[index]!)).toBeCloseTo(-20, 1);
    expect(placeholdersInView(view)).toEqual([]);
  });

  it('触到底边：比例 1 落到文末并贴底保持——滚动位置到底、末块完整在视口里、视口里没有占位；拖出边界钳位，负比例到文首', async () => {
    const { surface, scroller, view, layout, rail, scrollToRatio } = await openRail();
    const gap = (): number => scroller.scrollHeight - VIEWPORT_PX - scroller.scrollTop;
    scrollToRatio(1, rail.snapshot());
    expect(gap()).toBeLessThanOrEqual(1);
    expect(internals(surface).readingAnchor.mode).toBe('endPinned');
    const last = childrenOf(view)[COUNT - 1]!;
    expect(isOffWindow(last)).toBe(false);
    expect(last.textContent).toBe(textOf(COUNT - 1));
    expect(topOf(last) + BLOCK_PX).toBeLessThanOrEqual(VIEWPORT_PX);
    expect(placeholdersInView(view)).toEqual([]);
    // 拖出底边：超过 1 的比例同样到文末；拖出顶边：负比例钳到文首
    scroller.scrollTop = 100 * SLOT_PX;
    await flush();
    scrollToRatio(1.75, rail.snapshot());
    expect(gap()).toBeLessThanOrEqual(1);
    expect(internals(surface).readingAnchor.mode).toBe('endPinned');
    scrollToRatio(-0.5, rail.snapshot());
    expect(scroller.scrollTop).toBe(0);
    expect(layout.topIndex(scroller)).toBe(0);
    expect(topOf(childrenOf(view)[0]!)).toBeCloseTo(0, 1);
  });

  it('跳转只动呈现：选区、撤销栈与键盘焦点原样保留，选区所在的块照旧钉在页面里', async () => {
    setWindowEditingEnabled(true);
    try {
      const { surface, view, scrollToRatio, ratioTo, rail } = await openRail('wysiwyg');
      const doc = view.state.doc;
      let at = 0;
      for (let i = 0; i < 5; i++) at += doc.child(i).nodeSize + 1;
      const from = at + 1 + 'Marker-5'.length, to = from + ' paragraph'.length; // 第 5 块里的「 paragraph」
      view.dispatch(view.state.tr.setSelection(TextSelection.create(doc, from, to)));
      const depth = undoDepth(view.state);
      const focused = view.dom.ownerDocument.activeElement;
      const index = tableIndexAt(surface, rail.snapshot().height * 0.75);
      scrollToRatio(ratioTo(index), rail.snapshot());
      await flush();
      expect(view.state.selection).toBeInstanceOf(TextSelection);
      expect([view.state.selection.from, view.state.selection.head]).toEqual([from, to]);
      expect(undoDepth(view.state)).toBe(depth);
      expect(view.dom.ownerDocument.activeElement).toBe(focused);
      expect(isOffWindow(childrenOf(view)[5]!)).toBe(false);
      expect(topOf(childrenOf(view)[index]!)).toBeCloseTo(0, 1);
      expect(placeholdersInView(view)).toEqual([]);
    } finally { setWindowEditingEnabled(false); }
  });

  it('渲染预览里读者点出的光标：滚远后它所在的块照旧留在页面里（Shift+点击的起点不被挪到窗口边缘）；页面选区不在编辑器里时不钉', async () => {
    const { surface, view, scrollToRatio, ratioTo, rail } = await openRail('md');
    expect(view.editable).toBe(false);
    const doc = view.state.doc;
    let at = 0;
    for (let i = 0; i < 5; i++) at += doc.child(i).nodeSize + 1;
    const page = view.dom.ownerDocument.getSelection();
    const caret = childrenOf(view)[5]?.firstChild;
    if (!page || !caret) throw new Error('光标宿主缺失');
    page.collapse(caret, 0);
    view.dispatch(view.state.tr.setSelection(TextSelection.create(doc, at + 1)));
    const index = tableIndexAt(surface, rail.snapshot().height * 0.75);
    scrollToRatio(ratioTo(index), rail.snapshot());
    await flush();
    expect(isOffWindow(childrenOf(view)[5] ?? document.createElement('div'))).toBe(false);
    // 没点过正文（页面选区不在编辑器里）：空选区不钉块，滚远后照常换成占位
    page.collapse(document.body, 0);
    const farther = tableIndexAt(surface, rail.snapshot().height * 0.9);
    scrollToRatio(ratioTo(farther), rail.snapshot());
    await flush();
    expect(isOffWindow(childrenOf(view)[5] ?? document.createElement('div'))).toBe(true);
  });

  it('输入法组字期间不被打断：组字中的比例跳转不换窗、不挪视口，组字结束后再落位', async () => {
    setWindowEditingEnabled(true);
    try {
      const { surface, view, scroller, layout, scrollToRatio, ratioTo, rail } = await openRail('wysiwyg');
      const caretAt = (index: number): number => {
        let at = 0;
        for (let i = 0; i < index; i++) at += view.state.doc.child(i).nodeSize + 1;
        return at + 1;
      };
      view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, caretAt(1))));
      const index = tableIndexAt(surface, rail.snapshot().height / 2);
      const generation = surface.windowStats()!.generation;
      view.dom.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true, data: '' }));
      scrollToRatio(ratioTo(index), rail.snapshot());
      expect(surface.windowStats()!.generation).toBe(generation);
      expect(scroller.scrollTop).toBe(0);
      expect(isOffWindow(childrenOf(view)[index]!)).toBe(true);
      expect(isOffWindow(childrenOf(view)[1]!)).toBe(false); // 组字中的块还在页面里
      const settledTopIndex = layout.topIndex(scroller);
      view.dom.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '中' }));
      // 等组合结束后的延迟落位离开旧窗口位置，再核对目标块。
      await vi.waitFor(() => expect(layout.topIndex(scroller)).not.toBe(settledTopIndex));
      await flush();
      expect(layout.topIndex(scroller)).toBe(index);
      expect(topOf(childrenOf(view)[index]!)).toBeCloseTo(0, 1);
      expect(placeholdersInView(view)).toEqual([]);
    } finally { setWindowEditingEnabled(false); }
  });

  it('绘制后版次变了（窗口里的块出图变高、内容总高随之变化）：按当前快照重新映射，落点是新刻度下的同一比例', async () => {
    const observer = installResizeObserver();
    try {
      const { surface, view, scroller, layout, rail, scrollToRatio, ratioTo } = await openRail();
      const drawn = rail.snapshot(); // 地图按这一版刻度画
      expect(rail.overview(20, drawn).length).toBe(20);
      const topsBefore = Array.from({ length: COUNT }, (_, i) => internals(surface).blockTop(i));
      // 视口里的第 2 块出图变高 860px：布局表与内容总高随之变化，快照版次递增
      heightOverrides.set(childrenOf(view)[2]!, BLOCK_PX + 860);
      observer.resized([{ target: childrenOf(view)[2]! }]);
      await flush();
      const current = rail.snapshot();
      expect(current.version).toBe(drawn.version + 1);
      // 高度的一半：旧刻度（绘制时缓存的块顶）与新刻度指向不同的块——差出变高的那 860px；同一比例按新快照落到新刻度的那一块
      const y = current.height / 2;
      const index = tableIndexAt(surface, y);
      let stale = 0;
      while (stale + 1 < COUNT && topsBefore[stale + 1]! <= y) stale++;
      expect(Math.abs(index - 200)).toBeLessThanOrEqual(10);
      expect(stale - index).toBeGreaterThanOrEqual(15);
      scrollToRatio(ratioTo(index), current);
      expect(ratioTo(index)).toBeCloseTo(0.5, 2);
      expect(layout.topIndex(scroller)).toBe(index);
      expect(topOf(childrenOf(view)[index]!)).toBeCloseTo(0, 1);
      expect(placeholdersInView(view)).toEqual([]);
    } finally { observer.restore(); }
  });
});

/** 换窗振荡熔断的冷却时长（与 block-window.ts 的 SWAP_COOLDOWN_MS 同值）。 */
const SWAP_COOLDOWN_MS = 250;
/** 第 index 个顶层块之前的位置（文档位置）：前面各块 nodeSize 之和。 */
function blockStart(doc: MarkdownKernelDoc, index: number): number {
  let at = 0;
  for (let i = 0; i < index; i++) at += doc.child(i).nodeSize;
  return at;
}
type MarkdownKernelDoc = NonNullable<MarkdownSurface['kernel']['state']['doc']>;
/** 中段代码块下方的分段场景：320 块，第 150 块是代码块、其后一段说明文字（光标落点），每 10 块一个标题。 */
function midDocWithCode(): string {
  return Array.from({ length: 320 }, (_, index) => {
    if (index === 150) return '```js\nconsole.log(1);\n```\n\n';
    if (index === 151) return '说明段落：代码块下方的文字。\n\n';
    return index % 10 === 0 ? `## H${index}\n\n` : `Marker-${index} paragraph text.\n\n`;
  }).join('');
}
/** 控制器里熔断与观察表的读口（门禁同样经 surface.window 读取）。 */
interface OscillationInternals {
  oscillationGuard: { recent: readonly number[]; cooling: boolean; breaks: number };
  observed: WeakMap<Element, { parent: number; index: number }>;
  apply(ranges: BlockRange[]): void;
}
const oscillation = (surface: { windowStats(): unknown }): WindowInternals & OscillationInternals =>
  (surface as unknown as { window: WindowInternals & OscillationInternals }).window;

describe('块数变化的增量建表', () => {
  it('前后没动过的块继承实测高度、间隙与「量过」标志，中间新出现的块留空待估', () => {
    const prev = new SlotTable(5);
    prev.set(0, 40, 10, true); prev.set(1, 41, 10); prev.set(2, 42, 10, true); prev.set(3, 43, 11); prev.set(4, 44, 0);
    prev.markHeightMeasured(0); prev.markHeightMeasured(2); prev.markHeightMeasured(4);
    // 在第 2 块前插入一块：前缀 2、后缀 3
    const next = SlotTable.spliceCopy(prev, 2, 3, 6);
    expect(next.count).toBe(6);
    expect([next.height(0), next.gap(0), next.heightMeasured(0), next.gapMeasured(0)]).toEqual([40, 10, true, true]);
    expect([next.height(1), next.gap(1), next.heightMeasured(1)]).toEqual([41, 10, false]);
    expect([next.height(2), next.gap(2), next.heightMeasured(2)]).toEqual([0, 0, false]);
    expect([next.height(3), next.gap(3), next.heightMeasured(3), next.gapMeasured(3)]).toEqual([42, 10, true, true]);
    expect([next.height(4), next.gap(4)]).toEqual([43, 11]);
    expect([next.height(5), next.gap(5), next.heightMeasured(5)]).toEqual([44, 0, true]);
    expect(next.prefix(3)).toBe(50 + 51);
    expect(next.total()).toBe(50 + 51 + 52 + 54 + 44);
    // 删块：前缀 1、后缀 1，总块数 3
    const removed = SlotTable.spliceCopy(prev, 1, 1, 3);
    expect([removed.height(0), removed.height(1), removed.height(2), removed.gap(2)]).toEqual([40, 0, 44, 0]);
    expect(removed.heightMeasured(2)).toBe(true);
  });
});

describe('中段代码块下方连续分段：不卡死、不塌陷', () => {
  it('30 次回车 + 输入 + 撤销：控制器区间与页面呈现一致、下方合并占位不塌陷、未变块保留实测高度、无振荡熔断', async () => {
    setWindowEditingEnabled(true);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const { surface, kernel, view, scroller } = await open(midDocWithCode(), 'wysiwyg');
      const window_ = oscillation(surface);
      // 滚到中段：代码块与其后的说明段落在视口里，光标落在说明段落末尾
      scroller.scrollTop = 148 * SLOT_PX;
      await flush();
      expect(isOffWindow(childrenOf(view)[150]!)).toBe(false);
      expect(isOffWindow(childrenOf(view)[151]!)).toBe(false);
      const measuredBefore = Array.from({ length: 150 }, (_, index) => [window_.table.height(index), window_.table.heightMeasured(index)] as const);
      let doc = view.state.doc;
      view.dispatch(view.state.tr.setSelection(TextSelection.create(doc, blockStart(doc, 151) + doc.child(151).nodeSize - 1)));
      for (let round = 0; round < 30; round++) {
        // 回车分段（不带 scrollIntoView：jsdom 没有选区几何，滚动定位在这里只会引入噪声）；光标落进新段落
        const caret = view.state.selection.head;
        const split = view.state.tr.split(caret);
        split.setSelection(TextSelection.create(split.doc, caret + 2));
        view.dispatch(split);
        await flush();
        const text = `新段落 ${round}`;
        view.dispatch(view.state.tr.insertText(text, view.state.selection.head));
        await flush();
        if (round % 5 === 4) { kernel.undo(); await flush(); kernel.redo(); await flush(); }
        doc = view.state.doc;
        // 控制器手里的区间就是页面呈现的区间（插件状态），不窄一截
        expect(window_.windowRanges).toEqual(windowStateKey.getState(view.state)!.ranges);
        // 窗口之后紧挨的那一块是撑高度的合并占位：滚动条总高与布局表一致，不塌陷
        // 光标所在的块若在主区间之外会自成一段（钉住）：撑高度的是最后一段之后紧挨的那一块
        const topLevel = windowStateKey.getState(view.state)!.ranges.filter(range => range.parent < 0);
        expect(isSpacer(childrenOf(view)[topLevel[topLevel.length - 1]!.last]!)).toBe(true);
        expect(Math.abs(scroller.scrollHeight - window_.blockTop(doc.childCount))).toBeLessThanOrEqual(GAP_PX);
        // 读的还是中段：代码块仍在窗口里，没被甩到别处
        expect(isOffWindow(childrenOf(view)[150]!)).toBe(false);
      }
      // 性能判据由实机门禁把关：tests/gates/gate-md-window-editing.mjs ⑥ 对同一场景断言回车处理
      // p95 ≤ 50ms（ENTER_RESPONSE_P95_MS）且峰值 < 200ms（ENTER_RESPONSE_PEAK_MS）；这里只锁确定性行为。
      expect(window_.oscillationGuard.breaks).toBe(0);
      expect(warn).not.toHaveBeenCalled();
      // 没动过的前缀：实测高度与「量过」标志原样保留（不再整表作废）
      const measured = measuredBefore.map(([height, wasMeasured], index) => [index, height, wasMeasured] as const).filter(([, , wasMeasured]) => wasMeasured);
      expect(measured.length).toBeGreaterThan(20);
      measured.forEach(([index, height]) => {
        expect(window_.table.height(index)).toBe(height);
        expect(window_.table.heightMeasured(index)).toBe(true);
      });
      expect(doc.childCount).toBe(350);
      expect(surface.getContent()).toContain('新段落 29');
    } finally { warn.mockRestore(); setWindowEditingEnabled(false); }
  });

  it('分段后尺寸观察器的块序号跟着平移：变高的块写进它自己的槽位、按真实位置补滚动位置，不串到邻块', async () => {
    const observer = installResizeObserver();
    setWindowEditingEnabled(true);
    try {
      const { surface, view, scroller } = await open(paragraphs(400), 'wysiwyg');
      const window_ = oscillation(surface);
      scroller.scrollTop = 105 * SLOT_PX + 10;
      await flush();
      expect(window_.readingAnchor).toMatchObject({ mode: 'anchored', index: 105 });
      const shifted = childrenOf(view)[110]!;
      expect(window_.observed.get(shifted)?.index).toBe(110);
      // 在第 108 块末尾回车（视口顶之下插入一块）：其后的块序号全部 +1，原第 110 块现在是第 111 块；视口顶之上没动，读的还是第 105 块
      const doc = view.state.doc;
      view.dispatch(view.state.tr.split(blockStart(doc, 108) + doc.child(108).nodeSize - 1));
      await flush();
      expect(childrenOf(view)[111]).toBe(shifted);
      expect(window_.observed.get(shifted)?.index).toBe(111);
      expect(window_.readingAnchor).toMatchObject({ mode: 'anchored', index: 105 });
      // 第 104 块（视口顶之上）变高 30：高度写进第 104 槽，滚动位置跟着补 30，视口顶在读的还是第 105 块
      const grown = childrenOf(view)[104]!, before = scroller.scrollTop;
      heightOverrides.set(grown, BLOCK_PX + 30);
      observer.resized([{ target: grown }]);
      await flush();
      expect(window_.blockHeight(104)).toBe(BLOCK_PX + 30);
      expect(window_.blockHeight(105)).toBe(BLOCK_PX);
      expect(scroller.scrollTop - before).toBeCloseTo(30, 6);
      expect(topOf(childrenOf(view)[105]!)).toBeCloseTo(-10, 2);
      // 平移过的块自己变高：写进它的新槽位（111），不串到别的块
      heightOverrides.set(shifted, BLOCK_PX + 5);
      observer.resized([{ target: shifted }]);
      await flush();
      expect(window_.blockHeight(111)).toBe(BLOCK_PX + 5);
      expect(window_.blockHeight(110)).toBe(BLOCK_PX);
      expect(window_.blockHeight(112)).toBe(BLOCK_PX);
    } finally { observer.restore(); setWindowEditingEnabled(false); }
  });

  it('选区物化的追加事务有递归硬上限：别的插件每见一次物化就追加一笔、控制器永远有要补的区间，同一条根事务上窗口插件最多追加 4 轮', () => {
    const schema = new Schema({
      nodes: { doc: { content: 'paragraph+' }, paragraph: { content: 'text*', toDOM: () => ['p', 0] }, text: {} },
    });
    const doc = schema.node('doc', null, Array.from({ length: 400 }, () => schema.node('paragraph')));
    let asks = 0;
    const host: WindowHost = {
      trackDocument() {}, scheduleSync() {}, destroy() {},
      isEditable: () => true,
      selectionRanges: () => { asks++; return [{ parent: -1, first: 300, last: 301 }]; },
    };
    // 乒乓源：每见到窗口插件追加的事务就跟着追加一笔——没有上限，两个插件互相触发就是 applyTransaction 的死循环
    const echo = new Plugin({
      appendTransaction: (transactions, _oldState, newState) =>
        transactions.some(tr => tr.getMeta(windowStateKey)) ? newState.tr.setMeta('echo', true) : null,
    });
    const state = EditorState.create({ doc, plugins: [windowStatePlugin({ initial: 'window' }), echo] });
    const mount = document.createElement('div');
    document.body.append(mount);
    const view = new EditorView(mount, { state });
    try {
      attachWindowHost(view, host);
      view.dispatch(view.state.tr.insertText('x', 1));
      expect(asks).toBe(APPEND_PASS_MAX);
      expect(windowStateKey.getState(view.state)!.appendPass).toBe(APPEND_PASS_MAX);
      // 新的根事务：轮次归零，物化照常再来一轮
      view.dispatch(view.state.tr.insertText('y', 2));
      expect(asks).toBe(APPEND_PASS_MAX * 2);
      expect(windowStateKey.getState(view.state)!.appendPass).toBe(APPEND_PASS_MAX);
    } finally { view.destroy(); mount.remove(); }
  });

  it('换窗分类：顶层区间不变、只有表格子窗口区间来回换，也算滚动换窗（熔断看得见）', () => {
    const top: BlockRange = { parent: -1, first: 5, last: 12 };
    const rows: BlockRange = { parent: 10, first: 0, last: 40 };
    expect(onlyAddsRanges([top, rows], [top, { parent: 10, first: 0, last: 60 }])).toBe(true); // 子区间只增：按需换入
    expect(onlyAddsRanges([top, rows], [top, { parent: 10, first: 40, last: 80 }])).toBe(false); // 子区间挪走：滚动换窗
    expect(onlyAddsRanges([top, rows], [top])).toBe(false); // 子区间被撤掉
    expect(onlyAddsRanges([top], [{ parent: -1, first: 5, last: 20 }])).toBe(true);
    expect(onlyAddsRanges([{ parent: -1, first: 0, last: 20 }], [{ parent: -1, first: 30, last: 50 }])).toBe(false);
  });

  it('换窗振荡熔断：500ms 内滚动换窗超过 24 次就进入冷却并报告，冷却中不换窗；冷却期满补一次对齐，之后照常换窗', async () => {
    useBatchedTimers();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const { surface } = await open(paragraphs(400));
      const window_ = oscillation(surface);
      const swaps = (): number => surface.windowStats()!.apply.swaps;
      const initial = swaps();
      const alternate = (step: number): BlockRange[] => [{ parent: -1, first: step % 2 ? 100 : 110, last: step % 2 ? 150 : 160 }];
      // 挂载时的首次换窗也在时间窗内：剩下的额度是 24 减去已有的
      const budget = 24 - window_.oscillationGuard.recent.length;
      expect(budget).toBeGreaterThan(0);
      for (let step = 0; step < budget; step++) window_.apply(alternate(step));
      expect(swaps() - initial).toBe(budget);
      expect(window_.oscillationGuard.recent.length).toBe(24);
      window_.apply(alternate(budget));
      expect(swaps() - initial).toBe(budget);
      expect(window_.oscillationGuard.cooling).toBe(true);
      expect(window_.oscillationGuard.breaks).toBe(1);
      expect(warn).toHaveBeenCalledOnce();
      expect(String(warn.mock.calls[0]![0])).toContain('暂停换窗');
      // 冷却中：对齐直接返回，不换窗、不重复报告
      window_.apply(alternate(budget + 1));
      expect(swaps() - initial).toBe(budget);
      expect(warn).toHaveBeenCalledOnce();
      // 冷却期满：排好的补对齐跑过，冷却结束，换窗恢复
      await vi.advanceTimersByTimeAsync(SWAP_COOLDOWN_MS + 20);
      await flush();
      expect(window_.oscillationGuard.cooling).toBe(false);
      window_.apply(alternate(budget + 2));
      // 冷却期满那次补对齐本身是一次换窗（当前区间不盖视口），加上这次手动换窗
      expect(swaps() - initial).toBe(budget + 2);
    } finally { warn.mockRestore(); vi.useRealTimers(); }
  });

  it('滚动触发的迟滞换窗推迟到当前帧之后：scroll 事件里不换窗，帧后的任务才换；选区触发的换窗照旧立即执行', async () => {
    // 真机 dense-500k（60Hz、合成滚动）：换窗 11–18ms 跟处理滚轮的主帧挤在一起，下一主帧整拍迟到，滚轮响应 p95 54–68ms 超出 50ms 预算。
    useBatchedTimers();
    try {
      const { surface, scroller, view } = await open(paragraphs(400));
      setScrollSwapDeferralEnabled(true);
      const window_ = internals(surface);
      const pluginRanges = (): readonly BlockRange[] => required(windowStateKey.getState(view.state)).ranges;
      const swaps = (): number => required(surface.windowStats()).apply.swaps;
      const before = required(pluginRanges()[0]);
      expect(before.first).toBe(0);
      // 滚过迟滞余量（600px）：窗口该换了；syncSpy 钉住"scroll 事件里只直跑一次、帧后只补一次"（去重守卫）
      const syncSpy = vi.spyOn(window_ as unknown as { sync: () => void }, 'sync');
      scroller.scrollTop = 20 * SLOT_PX;
      await flush();
      // scroll 事件里没换：控制器与插件里的区间都原样
      expect(pluginRanges()[0]).toEqual(before);
      expect(window_.windowRanges[0]).toEqual(before);
      // 紧接着再滚一笔（同样需要换窗）：已排期的帧回调不重复排，scroll 事件里也只各直跑一次
      scroller.scrollTop = 40 * SLOT_PX;
      await flush();
      expect(syncSpy).toHaveBeenCalledTimes(2);
      // 帧回调之后的任务里补跑一次 sync 完成换窗，换窗后的链式对齐再直跑一次：恰好两次，多出来就是重复排程
      await vi.advanceTimersByTimeAsync(40);
      await flush();
      expect(syncSpy).toHaveBeenCalledTimes(4);
      syncSpy.mockRestore();
      // 窗口按新视口加完整余量重新框定，两处区间一致
      const after = required(pluginRanges()[0]);
      expect(after.first).toBeGreaterThan(before.first);
      expect(after.last).toBeGreaterThan(before.last);
      expect(window_.windowRanges[0]).toEqual(after);
      // 又滚出去很远：滚动换窗仍排在帧后，此刻目标块还不在页面里
      scroller.scrollTop = 300 * SLOT_PX;
      await flush();
      expect(isOffWindow(required(childrenOf(view)[300]))).toBe(true);
      // 同一时刻选区钉住那一块：选区触发的对齐不等帧，立即把它换进来
      const doc = view.state.doc;
      view.dispatch(view.state.tr.setSelection(TextSelection.create(doc, blockStart(doc, 300) + 1)));
      await flush();
      expect(isOffWindow(required(childrenOf(view)[300]))).toBe(false);
      // 帧后那次补对齐照常跑完，不重复换窗：区间仍一致、换窗计数只多这一笔钉入
      const swapsBefore = swaps();
      await vi.advanceTimersByTimeAsync(40);
      await flush();
      expect(window_.windowRanges).toEqual(pluginRanges());
      expect(swaps()).toBeLessThanOrEqual(swapsBefore + 1);
    } finally { setScrollSwapDeferralEnabled(false); vi.useRealTimers(); }
  });
});

describe('换窗途中带二级窗口的容器', () => {
  // 真机 single-table-400k（100% 缩放）：合并占位行对齐让表格的真实高度只差一个排版单位，而竖跨十几万像素的表格
  // 高度读数按设备像素取整——对齐前读数高出整整 1px、对齐后回到原值。旧逻辑在对齐前按「变了 ≥1px」补了滚动，
  // 对齐后不回滚，表格里每换一次窗内容就下移 1px。
  const corpus = (): string => paragraphs(20) + '\n| a | b |\n| --- | --- |\n'
    + Array.from({ length: 300 }, (_, row) => `| r${row} | x |`).join('\n') + '\n\n' + paragraphs(20);
  /**
   * 让表格的矩形读数模拟设备像素取整：换窗途中量顶层块的那一步（占位行对齐之前）高度多报 preAlign 像素，
   * 其余时刻多报 rest 像素。返回的函数撤销这次替换。
   */
  const quantize = (surface: unknown, preAlign: number, rest: number): (() => void) => {
    const controller = (surface as { window: { measureTop(deferContainers?: boolean): void; alignSubSpacers(): void } }).window;
    const table = document.querySelector('.md-prose > table')!;
    const rect = Element.prototype.getBoundingClientRect;
    let extra = rest;
    Object.defineProperty(table, 'getBoundingClientRect', { configurable: true, value() {
      const base = rect.call(this);
      return { ...base, height: base.height + extra, bottom: base.bottom + extra } as DOMRect;
    } });
    const measure = controller.measureTop, align = controller.alignSubSpacers;
    controller.measureTop = function (this: unknown, deferContainers?: boolean) { extra = preAlign; measure.call(this, deferContainers); };
    controller.alignSubSpacers = function (this: unknown) { extra = rest; align.call(this); };
    return () => {
      delete (table as { getBoundingClientRect?: unknown }).getBoundingClientRect;
      controller.measureTop = measure; controller.alignSubSpacers = align;
    };
  };

  it('对齐前读数高 1px、对齐后回到原值：不补滚动', async () => {
    const { surface, scroller } = await open(corpus());
    const window_ = internals(surface);
    // 先在表格里换一次窗：表格量过、占位行对齐过
    scroller.scrollTop = 1000 + 120 * ROW_PX; await flush();
    const known = window_.table.height(20);
    expect(window_.table.heightMeasured(20)).toBe(true);
    const requested = 1000 + 200 * ROW_PX;
    const restore = quantize(surface, 1, 0);
    try {
      scroller.scrollTop = requested; await flush();
      expect(window_.table.height(20)).toBe(known);
      expect(scroller.scrollTop).toBeCloseTo(requested, 6);
    } finally { restore(); }
  });

  it('窗口里的行真的高了 1px：对齐之后照常补一次滚动', async () => {
    const { surface, scroller } = await open(corpus());
    const window_ = internals(surface);
    scroller.scrollTop = 1000 + 120 * ROW_PX; await flush();
    const known = window_.table.height(20);
    const requested = 1000 + 200 * ROW_PX;
    // 第 160 行在两次换窗的窗口里都留着：它出图高了 1px
    const row = [...document.querySelectorAll('.md-prose > table tr')].find(element => element.textContent?.includes('r160'))!;
    heightOverrides.set(row, ROW_PX + 1);
    scroller.scrollTop = requested; await flush();
    expect(window_.table.height(20)).toBe(known + 1);
    expect(scroller.scrollTop).toBeCloseTo(requested + 1, 6);
  });
});

describe('US6：6,501 行大表格 O(1) 有界抽样列宽、300 公式单一主题观察器与字数统计按实例隔离', () => {
  it('6,501 行大表格 selectRepresentativeRows 与 measureColumnWidths：样本 DOM 行数恒 ≤ 128，保留行内标签并覆盖远端极值行', () => {
    __forgetColumnWidthsForTest();
    const { table, table_row: tableRow, table_header: tableHeader, table_cell: tableCell, paragraph, math_inline: mathInline } = markdownSchema.nodes;
    const codeMark = markdownSchema.marks.code.create();
    const strongMark = markdownSchema.marks.strong.create();
    const rows = [
      tableRow.create(null, [
        tableHeader.create(null, paragraph.create(null, markdownSchema.text('ColA'))),
        tableHeader.create(null, paragraph.create(null, markdownSchema.text('ColB'))),
        tableHeader.create(null, paragraph.create(null, markdownSchema.text('ColC'))),
      ]),
    ];
    for (let i = 1; i < 6501; i++) {
      if (i === 5123) {
        rows.push(tableRow.create(null, [
          tableCell.create(null, paragraph.create(null, [markdownSchema.text('very-long-code-token-5123', [codeMark])])),
          tableCell.create(null, paragraph.create(null, [markdownSchema.text('重点：', [strongMark]), markdownSchema.text('中文长单元格内容'.repeat(4))])),
          tableCell.create(null, paragraph.create(null, [mathInline.create({ source: '\\sum_{i=1}^{n} x_i^2 + y_i^2' })])),
        ]));
      } else {
        rows.push(tableRow.create(null, [
          tableCell.create(null, paragraph.create(null, markdownSchema.text(`r${i}`))),
          tableCell.create(null, paragraph.create(null, markdownSchema.text(`v${i % 50}`))),
          tableCell.create(null, paragraph.create(null, markdownSchema.text('x'))),
        ]));
      }
    }
    const tableNode = table.create(null, rows);
    expect(tableNode.childCount).toBe(6501);

    const sample = selectRepresentativeRows(tableNode);
    expect(sample.length).toBeLessThanOrEqual(SAMPLE_MAX_ROWS);
    // 首屏前 64 行全部纳入
    for (let i = 0; i < SAMPLE_HEAD_ROWS; i++) expect(sample).toContain(i);
    // 位于第 5,123 行的极值长行必须被选入样本
    expect(sample).toContain(5123);
    // 有序且无重复
    expect(new Set(sample).size).toBe(sample.length);
    for (let i = 1; i < sample.length; i++) expect(sample[i]).toBeGreaterThan(sample[i - 1]);

    // 验证隐藏测量宿主中实际创建的样本 DOM 行数 ≤ 128 且保留 <code> / <strong> 真实行内标签结构
    const live = document.createElement('table');
    const host = document.createElement('div');
    document.body.append(live, host);
    let capturedHtml = '';
    const originalAppend = host.append.bind(host);
    host.append = (...nodes: (string | Node)[]) => {
      originalAppend(...nodes);
      const sampleTable = host.querySelector('table');
      if (sampleTable) capturedHtml = sampleTable.innerHTML;
    };
    vi.spyOn(live, 'getBoundingClientRect').mockReturnValue({ width: 764, height: 300, top: 0, left: 0, right: 764, bottom: 300, x: 0, y: 0, toJSON: () => ({}) } as DOMRect);
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this === live) return { width: 764, height: 300, top: 0, left: 0, right: 764, bottom: 300, x: 0, y: 0, toJSON: () => ({}) } as DOMRect;
      if (this.tagName === 'TD' || this.tagName === 'TH') {
        const w = (this.textContent?.length ?? 0) * 6 + 20;
        return { width: w, height: 28, top: 0, left: 0, right: w, bottom: 28, x: 0, y: 0, toJSON: () => ({}) } as DOMRect;
      }
      return { width: 0, height: 0, top: 0, left: 0, right: 0, bottom: 0, x: 0, y: 0, toJSON: () => ({}) } as DOMRect;
    });
    try {
      const widths = measureColumnWidths(tableNode, live, host);
      expect(widths).toHaveLength(3);
      expect(__columnMeasureStatsForTest().lastSampleRows).toBeLessThanOrEqual(SAMPLE_MAX_ROWS);
      expect(__columnMeasureStatsForTest().lastSampleRows).toBe(sample.length);
      expect(capturedHtml).toContain('<code>very-long-code-token-5123</code>');
      expect(capturedHtml).toContain('<strong>重点：</strong>');
    } finally {
      live.remove();
      host.remove();
      vi.restoreAllMocks();
    }
  });

  it('300 个公式节点共享单一 document.documentElement 主题 MutationObserver，且普通正文打字为 O(1) 不触发公式交叉引用重排', async () => {
    await ensureRenderService();
    const OriginalMutationObserver = globalThis.MutationObserver;
    const activeRootObservers = new Set<object>();
    let totalRootObserveCalls = 0;

    class CountingMutationObserver {
      private readonly real: MutationObserver;
      constructor(cb: MutationCallback) {
        this.real = new OriginalMutationObserver(cb);
      }
      observe(target: Node, options?: MutationObserverInit): void {
        if (target === document.documentElement && options?.attributeFilter?.includes('data-tone')) {
          activeRootObservers.add(this);
          totalRootObserveCalls += 1;
        }
        this.real.observe(target, options);
      }
      disconnect(): void {
        activeRootObservers.delete(this);
        this.real.disconnect();
      }
      takeRecords(): MutationRecord[] { return this.real.takeRecords(); }
    }

    globalThis.MutationObserver = CountingMutationObserver as unknown as typeof MutationObserver;
    const renderCalls: Array<{ editor: string; source: string; dark: boolean }> = [];
    const makeRender = (editor: string) => async (block: { source: string }, _ctx: unknown, dark: boolean) => {
      renderCalls.push({ editor, source: block.source, dark });
      return { html: `<svg data-src="${block.source}"></svg>` };
    };
    const hostA = document.createElement('div');
    const hostB = document.createElement('div');
    document.body.append(hostA, hostB);
    const { doc, paragraph, math_block: mathBlock } = markdownSchema.nodes;
    const nodesA = [
      paragraph.create(null, markdownSchema.text('普通正文段落')),
      mathBlock.create({ source: 'a = b \\label{eq-a}', display: true }),
      mathBlock.create({ source: '\\eqref{eq-a}', display: true }),
      ...Array.from({ length: 298 }, (_, i) => mathBlock.create({ source: `x_${i} = ${i}`, display: true })),
    ];
    const docA = doc.create(null, nodesA);
    const docB = doc.create(null, [
      mathBlock.create({ source: 'y = z \\label{eq-b}', display: true }),
      mathBlock.create({ source: '\\eqref{eq-b}', display: true }),
    ]);
    let viewA: EditorView | undefined;
    let viewB: EditorView | undefined;
    try {
      viewA = new EditorView(hostA, {
        state: EditorState.create({ doc: docA, plugins: [renderNodeViewPlugin({ render: makeRender('A') })] }),
        editable: () => true,
      });
      viewB = new EditorView(hostB, {
        state: EditorState.create({ doc: docB, plugins: [renderNodeViewPlugin({ render: makeRender('B') })] }),
        editable: () => true,
      });
      await vi.waitFor(() => expect(renderCalls.filter(c => c.editor === 'A').length).toBe(300));
      await vi.waitFor(() => expect(renderCalls.filter(c => c.editor === 'B').length).toBe(2));
      // 300 + 2 个公式节点挂载在 document.documentElement 上的主题 MutationObserver 实例数恒为 1
      expect(activeRootObservers.size).toBe(1);
      expect(totalRootObserveCalls).toBe(1);

      // 在编辑器 A 的普通正文段落打字：不触发任何公式重排（O(1) 空操作）
      renderCalls.length = 0;
      viewA.dispatch(viewA.state.tr.insertText('新增文字', 1));
      await flush();
      expect(renderCalls).toHaveLength(0);

      // 编辑编辑器 A 中含 \label 的公式：只刷新编辑器 A 内的公式，绝不串扰编辑器 B
      const labelPos = viewA.state.doc.child(0).nodeSize;
      viewA.dispatch(viewA.state.tr.setNodeMarkup(labelPos, undefined, { source: 'a = b + 1 \\label{eq-a}', display: true }));
      await vi.waitFor(() => expect(renderCalls.some(c => c.editor === 'A' && c.source === '\\eqref{eq-a}')).toBe(true));
      expect(renderCalls.some(c => c.editor === 'B')).toBe(false);
    } finally {
      viewA?.destroy();
      viewB?.destroy();
      hostA.remove();
      hostB.remove();
      // 所有公式节点销毁后自动 disconnect 释放单一主题观察器
      expect(activeRootObservers.size).toBe(0);
      globalThis.MutationObserver = OriginalMutationObserver;
    }
  });

  it('word-count 按实例作用域与独立句柄隔离：多标签大文档并行异步统计互不丢弃完成回调', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const makeBigDoc = (marker: string) => markdownSchema.nodes.doc.create(
        null,
        Array.from({ length: 3200 }, (_, i) =>
          markdownSchema.nodes.paragraph.create(null, markdownSchema.text(i === 3199 ? marker : '字'.repeat(400))),
        ),
      );
      const docA = makeBigDoc('甲');
      const docB = makeBigDoc('乙乙');
      const tabA = { id: 'tab-a' };
      const tabB = { id: 'tab-b' };

      let readyA = 0;
      let readyB = 0;
      expect(markdownWordStats(docA, () => { readyA++; }, tabA)).toBeNull();
      expect(markdownWordStats(docB, () => { readyB++; }, tabB)).toBeNull();
      for (let round = 0; round < 500 && (readyA === 0 || readyB === 0); round++) {
        await vi.advanceTimersByTimeAsync(100);
      }
      expect(readyA).toBe(1);
      expect(readyB).toBe(1);
      expect(markdownWordStats(docA, undefined, tabA)?.cjkChars).toBe(3199 * 400 + 1);
      expect(markdownWordStats(docB, undefined, tabB)?.cjkChars).toBe(3199 * 400 + 2);

      // 独立句柄模式：两个并行文档互不干扰，取消其中一个不影响另一个完成
      const docC = makeBigDoc('丙丙丙');
      const docD = makeBigDoc('丁丁丁丁');
      let gotC = 0;
      let gotD = 0;
      const reqC = requestMarkdownWordStats(docC, () => { gotC++; });
      const reqD = requestMarkdownWordStats(docD, () => { gotD++; });
      expect(reqC.stats).toBeNull();
      expect(reqD.stats).toBeNull();
      reqC.handle?.cancel();
      for (let round = 0; round < 500 && gotD === 0; round++) {
        await vi.advanceTimersByTimeAsync(100);
      }
      expect(gotC).toBe(0);
      expect(gotD).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
