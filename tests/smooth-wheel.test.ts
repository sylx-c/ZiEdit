// @vitest-environment jsdom
// 正文滚轮的单格位移、累加与中断（US1：FR-001 / FR-002 / FR-003）。
// 期望值一律按规格独立手算，不从实现反推：
//   单格上限 = max(总溢出量 ÷ 6, 最小可表示单位)；位移 = min(输入请求, 单格上限, 该方向到端点的余量)；
//   无溢出不拦截、不放大原请求、端点只夹紧一次；动画约四分之一秒的减速曲线。
import { afterEach, describe, expect, it, vi } from 'vitest';
import { attachSmoothWheel } from '../src/common/smooth-wheel';
import { EditView } from '../src/text-view/edit';

vi.mock('../src/common/ipc', () => ({
  textOpen: async () => ({ newline: 'lf', mixed: false }),
  textReadAll: async () => '',
  textSave: async () => {},
}));
Range.prototype.getClientRects = () => [] as unknown as DOMRectList;

const cleanups: Array<() => void> = [];
afterEach(() => { for (const stop of cleanups.splice(0)) stop(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });


/** 替身滚动容器的旋钮：最小可表示单位、实际可达的终点、视口高 */
type ReaderOptions = { unit?: number; reach?: number; viewport?: number };

/** 替身滚动容器：视口固定 600。scrollTop 只能落在最小可表示单位 unit 的整数倍上，并被夹到容器实际可达的终点 reach
 *  （上报的 scrollHeight − clientHeight 经整数取整，可以与 reach 差不足 1 px）。帧时钟固定 16 ms 一帧。 */
function reader(overflow: number, { unit = 1, reach = overflow, viewport = 600 }: ReaderOptions = {}) {
  const el = document.createElement('div');
  Object.defineProperties(el, { clientHeight: { value: viewport }, scrollHeight: { value: viewport + overflow } });
  let top = 0, now = 0, seq = 0;
  const queue: Array<{ at: number; id: number; run: (now: number) => void }> = [];
  const scrolls: number[] = []; // 每一次真正改变位置后的落点：用来断言没有回跳、没有原地抖动
  Object.defineProperty(el, 'scrollTop', {
    configurable: true,
    get: () => top,
    set: (value: number) => {
      const next = Math.min(reach, Math.max(0, Math.round(value / unit) * unit));
      if (next !== top) { top = next; scrolls.push(next); }
    },
  });
  vi.spyOn(performance, 'now').mockImplementation(() => now);
  vi.stubGlobal('requestAnimationFrame', (run: (now: number) => void) => { queue.push({ at: now + 16, id: ++seq, run }); return seq; });
  vi.stubGlobal('cancelAnimationFrame', (id: number) => { const index = queue.findIndex(frame => frame.id === id); if (index >= 0) queue.splice(index, 1); });
  cleanups.push(attachSmoothWheel(el));
  const wheel = (deltaY: number, init: WheelEventInit = {}, target: Element = el) => {
    const event = new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY, ...init });
    target.dispatchEvent(event);
    return event.defaultPrevented; // true = 应用接管
  };
  /** 推进 ms（逐帧执行），返回每帧之后的位置轨迹 */
  const advance = (ms: number): number[] => {
    const trace: number[] = [];
    const end = now + ms;
    for (;;) {
      queue.sort((a, b) => a.at - b.at);
      const frame = queue[0];
      if (!frame || frame.at > end) break;
      now = frame.at; queue.shift(); frame.run(now);
      trace.push(top);
    }
    now = end;
    return trace;
  };
  return {
    el, wheel, advance, scrolls,
    place: (y: number) => { el.scrollTop = y; },
    get top() { return top; },
    get queued() { return queue.length; },
  };
}

describe('普通单格：取输入、单格上限、方向余量三者的最小值', () => {
  it.each([
    // 起点 | 输入 | 落点 | 说明
    [0, 120, 10, '顶端向下：60 px 溢出封顶 10'],
    [0, 10, 10, '输入恰为上限'],
    [0, 4, 4, '小于上限的输入不放大'],
    [0, 1000, 10, '超大输入仍只走 10'],
    [30, 120, 40, '中段向下走 10'],
    [30, -120, 20, '中段向上走 10'],
    [20, 120, 30, '向下余量 40：走 10'],
    [56, 120, 60, '向下余量 4：只走 4'],
    [4, -120, 0, '向上余量 4：只走 4'],
    [60, -120, 50, '底端向上走 10'],
  ])('溢出 60 px，从 %i 输入 %i → 落点 %i（%s）', (start, delta, expected) => {
    const r = reader(60); r.place(start);
    expect(r.wheel(delta)).toBe(true);
    const trace = r.advance(300);
    expect(trace.at(-1)).toBe(expected);
    // 途中不越过落点、不来回：整段轨迹夹在起点与落点之间
    const low = Math.min(start, expected), high = Math.max(start, expected);
    expect(trace.every(position => position >= low && position <= high)).toBe(true);
  });

  it('约四分之一秒完成，逐帧位移递减（减速），到位后不再写入', () => {
    const r = reader(6000);
    expect(r.wheel(120)).toBe(true);
    const trace = r.advance(400);
    expect(trace[0]).toBeGreaterThan(0);
    expect(trace[0]).toBeLessThan(120);
    expect(trace).toHaveLength(14); // 第 14 帧（224 ms）走完曲线后不再排帧
    expect(trace.at(-1)).toBe(120);
    expect(r.scrolls.at(-1)).toBe(120);
    let previous = Infinity;
    for (let i = 0; i < trace.length; i++) {
      const step = (trace[i] ?? 0) - (trace[i - 1] ?? 0);
      expect(step).toBeLessThanOrEqual(previous + 1e-9);
      previous = step;
    }
    expect(r.queued).toBe(0);
  });

  it.each([[120, 120], [40, 40], [1, 1], [100000, 1000]])('长文档不放大也不无谓压缩原请求：输入 %i → %i', (delta, expected) => {
    const r = reader(6000);
    expect(r.wheel(delta)).toBe(true);
    expect(r.advance(300).at(-1)).toBe(expected);
  });

  it('按行输入每行 16 px，短文档仍受单格上限约束', () => {
    const r = reader(60);
    expect(r.wheel(3, { deltaMode: 1 })).toBe(true);
    expect(r.advance(300).at(-1)).toBe(10);
    const long = reader(6000);
    expect(long.wheel(3, { deltaMode: 1 })).toBe(true);
    expect(long.advance(300).at(-1)).toBe(48);
  });

  it('按页输入保留翻页语义：一页 = 视口高，不套单格上限，只在端点夹紧一次', () => {
    const r = reader(6000);
    expect(r.wheel(1, { deltaMode: 2 })).toBe(true);
    expect(r.advance(300).at(-1)).toBe(600);
    expect(r.wheel(-1, { deltaMode: 2 })).toBe(true);
    expect(r.advance(300).at(-1)).toBe(0);
    const short = reader(60);
    expect(short.wheel(1, { deltaMode: 2 })).toBe(true);
    expect(short.advance(300).at(-1)).toBe(60);
  });
});

describe('无溢出与临界溢出', () => {
  it('无溢出：三种输入都不接管、不排帧、不写入', () => {
    const r = reader(0);
    expect(r.wheel(120)).toBe(false);
    expect(r.wheel(-120)).toBe(false);
    expect(r.wheel(3, { deltaMode: 1 })).toBe(false);
    expect(r.wheel(1, { deltaMode: 2 })).toBe(false);
    expect(r.queued).toBe(0);
    expect(r.scrolls).toEqual([]);
    expect(r.top).toBe(0);
  });

  // 引擎实测（audit/evidence/env-probe/scroll-unit.json，WebView2 158）：scrollTop 只表示整数 CSS px，设备像素比 0.25–3 都一样，
  // 所以本运行时的最小可表示单位就是 1 px——「一个可表示单位」即溢出 1 px。
  it('只溢出 1 px（一个可表示单位）：足量输入一格到端点，到底后放行原生；反向同理；不抖动', () => {
    const r = reader(1);
    expect(r.wheel(120)).toBe(true);
    expect(r.advance(300).at(-1)).toBe(1);
    expect(r.wheel(120)).toBe(false); // 已在底端：容器不能再向下滚，交给原生
    expect(r.queued).toBe(0);
    expect(r.wheel(-120)).toBe(true);
    expect(r.advance(300).at(-1)).toBe(0);
    expect(r.wheel(-120)).toBe(false);
    expect(r.scrolls).toEqual([1, 0]);
  });

  it('只溢出 2 px：每格走 1 px，两格到底；到底与到顶后都放行原生', () => {
    const r = reader(2);
    expect(r.wheel(120)).toBe(true);
    expect(r.advance(300).at(-1)).toBe(1);
    expect(r.wheel(120)).toBe(true);
    expect(r.advance(300).at(-1)).toBe(2);
    expect(r.wheel(120)).toBe(false);
    expect(r.wheel(-120)).toBe(true);
    expect(r.advance(300).at(-1)).toBe(1);
    expect(r.wheel(-120)).toBe(true);
    expect(r.advance(300).at(-1)).toBe(0);
    expect(r.wheel(-120)).toBe(false);
    expect(r.scrolls).toEqual([1, 2, 1, 0]);
  });
});

describe('连续输入与中断（FR-002）', () => {
  it('同向连续输入在余程上累加：两格 120 最终停在 240，不是 120 也不是 120 + 剩余的一部分', () => {
    const r = reader(6000);
    expect(r.wheel(120)).toBe(true);
    const mid = r.advance(110).at(-1)!;
    expect(mid).toBeGreaterThan(60); expect(mid).toBeLessThan(120); // 第一格还在途
    expect(r.wheel(120)).toBe(true);
    expect(r.advance(300).at(-1)).toBe(240);
  });

  it('动画中反向：从当前位置直接起步，落点 = 当前 − 输入', () => {
    const r = reader(6000);
    expect(r.wheel(300)).toBe(true);
    const current = r.advance(110).at(-1)!;
    expect(current).toBeGreaterThan(150); expect(current).toBeLessThan(300);
    expect(r.wheel(-120)).toBe(true);
    const trace = r.advance(300);
    expect(trace[0]).toBeLessThan(current); // 不先把旧目标走完
    expect(trace.at(-1)).toBe(current - 120);
  });

  it('高频触控板输入：30 格 × 12 px 逐帧到达，位移总量恰为输入总量，不堆积也不超速', () => {
    const r = reader(6000);
    const seen: Array<{ input: number; position: number }> = [];
    for (let notch = 1; notch <= 30; notch++) {
      expect(r.wheel(12)).toBe(true);
      const frames = r.advance(16);
      expect(frames).toHaveLength(1); // 每个输入只推进一帧，动画不排队
      for (const position of frames) seen.push({ input: notch * 12, position });
    }
    r.advance(400);
    expect(r.top).toBe(360);
    for (let i = 1; i < seen.length; i++) {
      expect(seen[i]!.position).toBeGreaterThanOrEqual(seen[i - 1]!.position); // 单调
    }
    for (const { input, position } of seen) expect(position).toBeLessThanOrEqual(input); // 不越滚越快
  });

  it('动画中被外部定位（拖滚动条 / 点击地图）：立即停手，以外部位置为准', () => {
    const r = reader(6000);
    expect(r.wheel(120)).toBe(true);
    r.advance(64);
    r.place(500);
    expect(r.advance(300).at(-1)).toBe(500);
    expect(r.queued).toBe(0);
    expect(r.scrolls.at(-1)).toBe(500);
  });

  it('动画中按下指针或按键：动画立即停止，不再写入', () => {
    const pointer = reader(6000);
    expect(pointer.wheel(120)).toBe(true);
    const paused = pointer.advance(48).at(-1)!;
    pointer.el.dispatchEvent(new Event('pointerdown', { bubbles: true }));
    expect(pointer.queued).toBe(0);
    pointer.advance(300);
    expect(pointer.top).toBe(paused);

    const key = reader(6000);
    expect(key.wheel(120)).toBe(true);
    const stopped = key.advance(48).at(-1)!;
    key.el.dispatchEvent(new KeyboardEvent('keydown', { key: 'PageDown', bubbles: true }));
    expect(key.queued).toBe(0);
    key.advance(300);
    expect(key.top).toBe(stopped);
  });

  it('动画中失去接管条件（切到分段呈现）：下一帧即停手', () => {
    let whole = true;
    const el = document.createElement('div');
    Object.defineProperties(el, { clientHeight: { value: 600 }, scrollHeight: { value: 6600 } });
    let top = 0;
    Object.defineProperty(el, 'scrollTop', { configurable: true, get: () => top, set: (value: number) => { top = value; } });
    let now = 0;
    const queue: Array<(now: number) => void> = [];
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    vi.stubGlobal('requestAnimationFrame', (run: (now: number) => void) => { queue.push(run); return queue.length; });
    vi.stubGlobal('cancelAnimationFrame', () => { queue.length = 0; });
    cleanups.push(attachSmoothWheel(el, () => whole));
    el.dispatchEvent(new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: 120 }));
    queue.shift()!(16); now = 16;
    const paused = top;
    whole = false;
    now = 32; queue.shift()?.(32);
    expect(top).toBe(paused);
    expect(queue).toHaveLength(0);
  });
});

describe('保持原生行为的输入（FR-003）', () => {
  it('Ctrl+滚轮（缩放）、Shift+滚轮、横向与零位移都不接管', () => {
    const r = reader(6000);
    expect(r.wheel(120, { ctrlKey: true })).toBe(false);
    expect(r.wheel(120, { shiftKey: true })).toBe(false);
    expect(r.wheel(2, { deltaX: 20 })).toBe(false);
    expect(r.wheel(0)).toBe(false);
    expect(r.scrolls).toEqual([]);
    expect(r.queued).toBe(0);
  });

  it('已被下层处理过的滚轮事件不再接管', () => {
    const r = reader(6000);
    const event = new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: 120 });
    event.preventDefault();
    r.el.dispatchEvent(event);
    expect(r.queued).toBe(0);
  });

  it('系统「减少动态效果」开启时不拦截、不排帧、不写位置', () => {
    vi.stubGlobal('matchMedia', () => ({ matches: true }));
    const r = reader(6000);
    expect(r.wheel(120)).toBe(false);
    expect(r.queued).toBe(0);
    expect(r.scrolls).toEqual([]);
  });

  it('光标在还能继续滚的内层滚动区上：内层先滚；内层到边后才轮到正文', () => {
    const r = reader(6000);
    const inner = document.createElement('div');
    r.el.append(inner);
    inner.style.overflowY = 'auto';
    Object.defineProperties(inner, { clientHeight: { value: 80 }, scrollHeight: { value: 180 } });
    expect(r.wheel(32, {}, inner)).toBe(false);
    inner.scrollTop = 100;
    expect(r.wheel(32, {}, inner)).toBe(true);
    expect(r.advance(300).at(-1)).toBe(32);
    // 反向：内层已不在顶，仍归内层
    r.place(0);
    expect(r.wheel(-32, {}, inner)).toBe(false);
  });
});

describe('源码编辑面：正文滚轮与右轨同一口径（三种形态一致）', () => {
  it('溢出 60 px 时正文一格走 10 px 并被接管；视图销毁后监听随之摘除', () => {
    const view = new EditView(document.createElement('div'), {
      path: null, initialDoc: 'first\nsecond\nthird', language: null, encoding: 'UTF-8',
      onStatus: () => {}, onSaveAsNeeded: () => {}, onSaved: () => {},
    });
    const scroller = view.view.scrollDOM;
    let top = 0, now = 0;
    const queue: FrameRequestCallback[] = [];
    Object.defineProperties(scroller, {
      clientHeight: { configurable: true, get: () => 600 },
      scrollHeight: { configurable: true, get: () => 660 },
      scrollTop: { configurable: true, get: () => top, set: (y: number) => { top = Math.min(60, Math.max(0, Math.round(y))); } },
    });
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => { queue.push(cb); return queue.length; });
    vi.stubGlobal('cancelAnimationFrame', () => { queue.length = 0; });
    try {
      const wheel = () => {
        const event = new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: 120 });
        scroller.dispatchEvent(event);
        return event.defaultPrevented;
      };
      expect(wheel()).toBe(true);
      while (queue.length) { now += 16; queue.shift()!(now); }
      expect(top).toBe(10); // 与右轨滚轮相同：60 px 溢出封顶 10 px
      expect(wheel()).toBe(true);
      view.destroy();
      expect(wheel()).toBe(false);
      expect(queue).toHaveLength(0);
    } finally { view.destroy(); }
  });
});
