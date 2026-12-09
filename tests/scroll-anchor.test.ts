// @vitest-environment jsdom
// 跨形态位置锚 + 缩略图导航回归锁（2026-10-30 滚动整改）。
// 修前：切形态/切标签按像素 scrollTop 还原（三种形态行高不同，像素无对应关系）；
// 缩略图点击走 goToLine（移动光标 + 横向回到第 0 列），视口框按像素比例、条纹按行比例，两者错位。
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EditorState } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { cmCaptureAnchor, cmRestoreAnchor, cmRestoreEffect, cmScrollToRailRatio, cmVisibleLines, notifyCmRestoreLayout } from '../src/common/scroll-anchor';
import { markUserScroll } from '../src/common/user-scroll';
import { Minimap, type MinimapAdapter } from '../src/text-view/minimap';

afterEach(() => document.body.replaceChildren());

describe('cmRestoreEffect：同形态用快照，跨形态按源码行', () => {
  const view = (): EditorView => new EditorView({
    parent: document.body,
    state: EditorState.create({ doc: Array.from({ length: 50 }, (_, i) => `line ${i + 1}`).join('\n') }),
  });

  it('同 surface 原样交回 CM6 快照（含横向位置的精确还原）', () => {
    const v = view();
    const anchor = cmCaptureAnchor(v, 'source')!;
    expect(anchor.snapshot).toBeDefined();
    expect(cmRestoreEffect(v, anchor, 'source')).toBe(anchor.snapshot);
    v.destroy();
  });

  it('跨 surface 不用像素快照，改为把锚行滚到视口顶', () => {
    const v = view();
    const snapshot = v.scrollSnapshot();
    const effect = cmRestoreEffect(v, { line: 20.6, surface: 'ir', snapshot }, 'source');
    expect(effect).not.toBe(snapshot);
    // 目标是第 20 行行首（小数部分=块内比例，向下取整到所在行）
    const target = (effect.value as { range: { head: number } }).range.head;
    expect(target).toBe(v.state.doc.line(20).from);
    v.destroy();
  });

  it('锚行越界时夹到文档范围内', () => {
    const v = view();
    const effect = cmRestoreEffect(v, { line: 999, surface: 'preview' }, 'ir');
    expect((effect.value as { range: { head: number } }).range.head).toBe(v.state.doc.line(50).from);
    v.destroy();
  });
});

describe('跨形态恢复多行块的源码位置', () => {
  afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

  function setup() {
    const frames = new Map<number, FrameRequestCallback>();
    let nextFrame = 0;
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => { const id = ++nextFrame; frames.set(id, cb); return id; });
    vi.stubGlobal('cancelAnimationFrame', (id: number) => frames.delete(id));
    const scroller = document.createElement('div'); document.body.append(scroller);
    Object.defineProperty(scroller, 'clientHeight', { value: 200 });
    scroller.scrollLeft = 42;
    vi.spyOn(scroller, 'getBoundingClientRect').mockReturnValue({ top: 10 } as DOMRect);
    const state = EditorState.create({ doc: Array.from({ length: 12 }, (_, i) => `line ${i + 1}`).join('\n') });
    let measure: { read: (view: EditorView) => number | null; write: (top: number | null, view: EditorView) => void } | undefined;
    const view = { dom: scroller, scrollDOM: scroller, state, get documentTop() { return 10 - scroller.scrollTop; }, dispatch: vi.fn(),
      lineBlockAt: () => ({ from: state.doc.line(4).from, to: state.doc.line(7).to, top: 100, height: 80 }),
      requestMeasure: (request: typeof measure) => { measure = request; } } as unknown as EditorView;
    const next = () => { const batch = [...frames]; frames.clear(); for (const [, callback] of batch) callback(0); };
    return { view, scroller, next, frames, deliver: () => { const request = measure!; request.write(request.read(view), view); } };
  }

  it('目标位于多行表格时按块内比例恢复且不移动光标或横向位置', () => {
    const { view, scroller, next, deliver } = setup();
    const selection = view.state.selection;
    cmRestoreAnchor(view, { line: 6, surface: 'source' }, 'ir');
    next(); next(); deliver();
    expect(scroller.scrollTop).toBeCloseTo(140);
    expect(scroller.scrollLeft).toBe(42);
    expect(view.state.selection).toBe(selection);
  });

  it('同形态没有像素快照时仍按块内比例恢复', () => {
    const { view, scroller, next, deliver } = setup();
    cmRestoreAnchor(view, { line: 6, surface: 'ir' }, 'ir');
    next(); next(); deliver();
    expect(scroller.scrollTop).toBeCloseTo(140);
  });

  it('等待块装饰和连续布局更新结束后恢复；静定后终检一次，漂移时再校正（有界）', () => {
    vi.useFakeTimers();
    const { view, scroller, next, frames, deliver } = setup();
    let ready = false;
    cmRestoreAnchor(view, { line: 6, surface: 'source' }, 'ir', { ready: () => ready });
    vi.advanceTimersByTime(250); next(); next(); deliver();
    expect(scroller.scrollTop).toBe(0); // 目标仍是尚未替换的源码行
    ready = true; notifyCmRestoreLayout(view);
    vi.advanceTimersByTime(200); notifyCmRestoreLayout(view);
    vi.advanceTimersByTime(249);
    expect(frames.size).toBe(0); // 新布局推迟旧测量
    vi.advanceTimersByTime(1); next(); next(); deliver();
    expect(scroller.scrollTop).toBeCloseTo(140);
    // 写入后终检（400ms）——位置未再漂移则终止，不再响应布局通知。
    vi.advanceTimersByTime(400); next(); next(); deliver();
    expect(scroller.scrollTop).toBeCloseTo(140);
    notifyCmRestoreLayout(view); vi.advanceTimersByTime(250);
    expect(frames.size).toBe(0); // 已终止
  });

  it('等待布局时新用户输入取消旧恢复', () => {
    vi.useFakeTimers();
    const { view, scroller, frames } = setup();
    cmRestoreAnchor(view, { line: 6, surface: 'source' }, 'ir', { ready: () => true });
    vi.advanceTimersByTime(200);
    scroller.dispatchEvent(new WheelEvent('wheel'));
    notifyCmRestoreLayout(view); vi.advanceTimersByTime(1000);
    expect(frames.size).toBe(0);
    expect(scroller.scrollTop).toBe(0);
  });

  it('读取之后出现新布局时不得提交过期测量', () => {
    vi.useFakeTimers();
    const { view, scroller, next, deliver } = setup();
    cmRestoreAnchor(view, { line: 6, surface: 'source' }, 'ir', { ready: () => true });
    vi.advanceTimersByTime(250); next(); next();
    notifyCmRestoreLayout(view); deliver();
    expect(scroller.scrollTop).toBe(0);
    vi.advanceTimersByTime(250); next(); next(); deliver();
    expect(scroller.scrollTop).toBeCloseTo(140);
  });

  it('用户滚动或地图导航后取消等待中的旧恢复', () => {
    const first = setup();
    cmRestoreAnchor(first.view, { line: 6, surface: 'source' }, 'ir');
    first.scroller.dispatchEvent(new WheelEvent('wheel'));
    expect(first.frames.size).toBe(0);
    expect(first.scroller.scrollTop).toBe(0);

    const second = setup();
    cmRestoreAnchor(second.view, { line: 6, surface: 'source' }, 'ir');
    second.next(); second.next();
    markUserScroll(second.scroller);
    second.deliver();
    expect(second.scroller.scrollTop).toBe(0);
  });
});

describe('缩略图导航', () => {
  function minimap(over: Partial<MinimapAdapter>): { mm: Minimap; root: HTMLElement; parent: HTMLElement } {
    const parent = document.createElement('div');
    document.body.append(parent);
    const mm = new Minimap(parent, {
      scrollTop: () => 0, scrollHeight: () => 4000, clientHeight: () => 400, scrollTo: () => {},
      totalLines: () => 100, lineText: () => 'text', cacheVersion: () => 0, ...over,
    });
    for (const el of [mm.root, parent.querySelector('.vscroll')!]) {
      Object.defineProperty(el, 'clientHeight', { value: 410, configurable: true });
    }
    mm.root.getBoundingClientRect = () => ({ top: 0, height: 400, bottom: 400, left: 0, right: 90, width: 90, x: 0, y: 0, toJSON() {} });
    return { mm, root: mm.root, parent };
  }

  it('点击地图只滚动：优先 scrollToLine，不走移动光标的 goToLine', () => {
    const scrollToLine = vi.fn(), goToLine = vi.fn();
    const { mm, root } = minimap({ scrollToLine, goToLine });
    root.dispatchEvent(new MouseEvent('mousedown', { clientY: 10 + (400 - 10 - 10) / 2, bubbles: true }));
    document.dispatchEvent(new MouseEvent('mouseup'));
    expect(scrollToLine).toHaveBeenCalledWith(50);
    expect(goToLine).not.toHaveBeenCalled();
    mm.remove();
  });

  it('视口框按行坐标画（渲染类视图像素与行不成比例），滑块与视口框同位置同长度', () => {
    // 像素上在顶部（scrollTop=0），但视野里是第 51~61 行（例如上方是大量折叠/块件）：
    // 连续行坐标下底边在第 62 行位置，可见 11 行
    const { mm, parent } = minimap({ visibleLines: () => ({ first: 51, last: 62 }) });
    mm.sync();
    const box = parent.querySelector<HTMLElement>('.mm-viewport')!;
    const thumb = parent.querySelector<HTMLElement>('.vs-thumb')!;
    const inner = 410 - 10 - 10;
    expect(parseFloat(box.style.top)).toBeCloseTo(10 + (50 / 89) * (inner - (11 / 100) * inner));
    expect(parseFloat(box.style.height)).toBeCloseTo((11 / 100) * inner);
    expect(parseFloat(thumb.style.top)).toBeCloseTo(parseFloat(box.style.top));
    expect(parseFloat(thumb.style.height)).toBeCloseTo(parseFloat(box.style.height));
    mm.remove();
  });

  it('按行比例不足下限时视口框抬到下限，落位进度不跟着失真', () => {
    // 100 行的文档，视野里是第 21~29 行：按比例只有 9%（35px），被下限抬到 40px；位置仍按首行进度算
    const { mm, parent } = minimap({ visibleLines: () => ({ first: 21, last: 30 }) });
    mm.sync();
    const box = parent.querySelector<HTMLElement>('.mm-viewport')!;
    const inner = 410 - 10 - 10;
    expect(parseFloat(box.style.top)).toBeCloseTo(10 + (20 / 91) * (inner - 40));
    expect(parseFloat(box.style.height)).toBeCloseTo(40);
    mm.remove();
  });

  it('视口框受最小高度限制时，滚到文末仍与滑块一起贴齐轨道底端', () => {
    // 100 行的文档，视野里是最后 9 行（底边在末行底边 = 第 101 行位置）：按比例框应占 9%，实际被下限抬到 40px；落位仍必须到底
    const { mm, parent } = minimap({ visibleLines: () => ({ first: 92, last: 101 }) });
    mm.sync();
    const box = parent.querySelector<HTMLElement>('.mm-viewport')!;
    const thumb = parent.querySelector<HTMLElement>('.vs-thumb')!;
    const inner = 410 - 10 - 10;
    expect(parseFloat(box.style.top) + parseFloat(box.style.height)).toBeCloseTo(10 + inner);
    expect(parseFloat(thumb.style.top)).toBeCloseTo(parseFloat(box.style.top));
    mm.remove();
  });

  it('滚动条拖动按实时总高换算（拖动途中内容高度纠正不再让滑块与鼠标脱节）', async () => {
    let height = 4000;
    const scrollTo = vi.fn();
    const { mm, parent } = minimap({ scrollHeight: () => height, scrollTo });
    mm.sync();
    const thumb = parent.querySelector<HTMLElement>('.vs-thumb')!;
    Object.defineProperty(thumb, 'offsetTop', { value: 10, configurable: true });
    Object.defineProperty(thumb, 'offsetHeight', { value: 40, configurable: true });
    thumb.dispatchEvent(new MouseEvent('mousedown', { clientY: 50, bubbles: true }));
    height = 8000; // 拖动途中实测高度翻倍
    const range = 410 - 10 - 10 - 40;
    document.dispatchEvent(new MouseEvent('mousemove', { clientY: 50 + range / 2 }));
    document.dispatchEvent(new MouseEvent('mouseup'));
    await new Promise(r => setTimeout(r, 0)); // 落位放在独立的定时器任务里：同一帧只落位一次
    expect(scrollTo).toHaveBeenLastCalledWith((8000 - 400) / 2);
    mm.remove();
  });

  it('行坐标适配器拖动滑块：把轨道比例交给适配器反算，不再按像素比例换算', async () => {
    const scrollTo = vi.fn(), scrollToRatio = vi.fn();
    const { mm, parent } = minimap({ visibleLines: () => ({ first: 51, last: 62 }), scrollTo, scrollToRatio });
    mm.sync();
    const thumb = parent.querySelector<HTMLElement>('.vs-thumb')!;
    Object.defineProperty(thumb, 'offsetTop', { value: 10, configurable: true });
    Object.defineProperty(thumb, 'offsetHeight', { value: 40, configurable: true });
    thumb.dispatchEvent(new MouseEvent('mousedown', { clientY: 50, bubbles: true }));
    const range = 410 - 10 - 10 - 40;
    document.dispatchEvent(new MouseEvent('mousemove', { clientY: 50 + range / 4 }));
    document.dispatchEvent(new MouseEvent('mouseup'));
    await new Promise(r => setTimeout(r, 0)); // 落位放在独立的定时器任务里：同一帧只落位一次
    expect(scrollToRatio).toHaveBeenLastCalledWith(0.25);
    expect(scrollTo).not.toHaveBeenCalled();
    mm.remove();
  });

  it('滚轮按 deltaMode 换算（按行上报的设备不再一格只滚 3px）', () => {
    const scrollTo = vi.fn();
    const { mm, root } = minimap({ scrollTo });
    root.dispatchEvent(new WheelEvent('wheel', { deltaY: 3, deltaMode: 1, cancelable: true }));
    expect(scrollTo).toHaveBeenLastCalledWith(48);
    mm.remove();
  });

  it('轨道翻页用短时平滑，滚轮与拖动保持即时响应；卸载取消未完成的帧', () => {
    const now = vi.spyOn(performance, 'now').mockReturnValue(0);
    const frames = new Map<number, FrameRequestCallback>();
    vi.stubGlobal('requestAnimationFrame', (fn: FrameRequestCallback) => { frames.set(frames.size + 1, fn); return frames.size; });
    vi.stubGlobal('cancelAnimationFrame', (id: number) => { frames.delete(id); });
    const scrollTo = vi.fn();
    const { mm, parent, root } = minimap({ scrollTo });
    const rail = parent.querySelector<HTMLElement>('.vscroll')!;
    rail.dispatchEvent(new MouseEvent('mousedown', { clientY: 350, bubbles: true }));
    expect(scrollTo).not.toHaveBeenCalled();
    expect(frames.size).toBe(1);
    for (const [id, fn] of [...frames]) { frames.delete(id); fn(16); }
    expect(scrollTo).toHaveBeenCalled();
    root.dispatchEvent(new WheelEvent('wheel', { deltaY: 3, deltaMode: 1, cancelable: true }));
    expect(scrollTo).toHaveBeenLastCalledWith(48);
    expect(frames.size).toBe(0);
    mm.remove();
    now.mockRestore();
    vi.unstubAllGlobals();
  });

  it('帧时间早于事件时间不产生反向跳动；外部滚动立即取消动画', () => {
    const now = vi.spyOn(performance, 'now').mockReturnValue(108);
    const frames = new Map<number, FrameRequestCallback>();
    vi.stubGlobal('requestAnimationFrame', (fn: FrameRequestCallback) => { frames.set(frames.size + 1, fn); return frames.size; });
    vi.stubGlobal('cancelAnimationFrame', (id: number) => { frames.delete(id); });
    let y = 1000;
    const { mm, parent } = minimap({ scrollTo: value => { y = value; }, scrollTop: () => y });
    const rail = parent.querySelector<HTMLElement>('.vscroll')!;
    rail.dispatchEvent(new MouseEvent('mousedown', { clientY: 350, bubbles: true }));
    for (const [id, fn] of [...frames]) { frames.delete(id); fn(100); }
    expect(y).toBe(1000);
    now.mockReturnValue(140);
    for (const [id, fn] of [...frames]) { frames.delete(id); fn(140); }
    expect(y).toBeGreaterThan(1000);
    y = 1100;
    for (const [id, fn] of [...frames]) { frames.delete(id); fn(156); }
    expect(y).toBe(1100);
    expect(frames.size).toBe(0);
    mm.remove();
    now.mockRestore();
    vi.unstubAllGlobals();
  });
});

describe('cmScrollToRailRatio：滑块拖动与视口框落位互为逆运算', () => {
  // jsdom 没有布局：用等高行的假高度图顶替 CM 的测量（46 行 × 16.8px，视口 693px，底部留白 24px）
  const LINES = 46, LINE = 16.8, VIEWPORT = 693;
  function fakeView(): EditorView {
    const line = (n: number) => ({ number: n, from: (n - 1) * 10, to: n * 10 - 1 });
    const at = (pos: number) => line(Math.min(LINES, Math.floor(pos / 10) + 1));
    const block = (n: number) => ({ from: (n - 1) * 10, to: n * 10 - 1, top: (n - 1) * LINE, height: LINE });
    const scrollDOM = {
      clientHeight: VIEWPORT, scrollHeight: 797, top: 0,
      getBoundingClientRect: () => ({ top: 0 }),
      get scrollTop() { return this.top; },
      set scrollTop(y: number) { this.top = Math.max(0, Math.min(y, this.scrollHeight - this.clientHeight)); },
    };
    return {
      state: { doc: { lines: LINES, lineAt: at, line } }, scrollDOM,
      get documentTop() { return -scrollDOM.top; },
      lineBlockAt: (pos: number) => block(at(pos).number),
      lineBlockAtHeight: (h: number) => block(Math.max(1, Math.min(LINES, Math.floor(Math.max(0, h) / LINE) + 1))),
    } as unknown as EditorView;
  }
  const progress = (view: EditorView): number => {
    const { first, last } = cmVisibleLines(view);
    return Math.min(1, (Math.min(LINES, Math.max(1, first)) - 1) / Math.max(1e-6, LINES - (last - first)));
  };

  it('任一比例拖过去，视口框落位进度都回到同一比例', () => {
    const view = fakeView();
    // 首行从 1 走到末行底边贴住视口底，共 (46 - 41.25) 行
    for (const ratio of [0, 0.25, 0.5, 0.9, 0.999]) {
      cmScrollToRailRatio(view, ratio);
      expect(view.scrollDOM.scrollTop).toBeCloseTo(ratio * (LINES - VIEWPORT / LINE) * LINE, 6);
      expect(progress(view)).toBeCloseTo(ratio, 6);
    }
  });

  it('从贴底位置（只剩底部留白可滚）往回拖，量到的仍是视口真正的行数', () => {
    const view = fakeView();
    view.scrollDOM.scrollTop = 104;
    expect(progress(view)).toBe(1);
    cmScrollToRailRatio(view, 0.5);
    expect(progress(view)).toBeCloseTo(0.5, 6);
  });

  it('比例 1 直接滚到可滚末端，视口框贴底', () => {
    const view = fakeView();
    cmScrollToRailRatio(view, 1);
    expect(view.scrollDOM.scrollTop).toBe(797 - VIEWPORT);
    expect(progress(view)).toBe(1);
  });

  it('末行只露出一部分时 last 取到小数（此前被夹到总行数，末行还没露全视口框就贴底）', () => {
    const view = fakeView();
    view.scrollDOM.scrollTop = 70;
    expect(cmVisibleLines(view).last).toBeCloseTo(46 + 7 / 16.8, 6);
    expect(progress(view)).toBeLessThan(1);
  });
});