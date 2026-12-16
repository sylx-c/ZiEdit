// @vitest-environment jsdom
import { required } from './required';
import { describe, expect, it, vi } from 'vitest';
import { Minimap } from '../src/text-view/minimap';

describe('minimap 极短文档', () => {
  it('画布覆盖真实轨道首尾，重采样与主题变化不增加正文布局节点', async () => {
    const ctx = { setTransform: vi.fn(), clearRect: vi.fn(), beginPath: vi.fn(), roundRect: vi.fn(), fill: vi.fn(), fillRect: vi.fn(),
      globalAlpha: 1, globalCompositeOperation: 'source-over', fillStyle: '' };
    vi.stubGlobal('CanvasRenderingContext2D', class {});
    const getContext = vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(ctx as unknown as CanvasRenderingContext2D);
    const parent = document.createElement('div'); document.body.append(parent);
    let version = 1;
    const map = new Minimap(parent, {
      surface: { element: parent, snapshot: () => ({ version, top: 200, height: 1000, viewport: 100 }),
        scrollTo: () => {},
        overview: count => Array.from({ length: count }, () => ({ text: 'heading', kind: 'heading' })) },
      totalLines: () => 100, scrollTop: () => 0, scrollHeight: () => 1000, clientHeight: () => 100,
      scrollTo: () => {}, lineText: () => undefined,
    });
    Object.defineProperty(map.root, 'clientHeight', { value: 100 });
    Object.defineProperty(required(parent.querySelector('.mm-bars')), 'clientWidth', { value: 80 });
    try {
      map.sync();
      const canvas = required(parent.querySelector('canvas'));
      expect(canvas.height).toBe(80); expect(canvas.width).toBe(80); // 内高 = 轨高 100 − 顶部留白 10 − 底部留白 10
      expect(ctx.roundRect.mock.calls[0]?.[1]).toBe(0);
      expect(ctx.roundRect.mock.calls.at(-1)?.[1]).toBe(78);
      expect(parent.querySelectorAll('.mm-bar')).toHaveLength(0);
      version++; map.sync(); expect(parent.querySelector('canvas')).toBe(canvas);
      const calls = ctx.clearRect.mock.calls.length;
      document.documentElement.style.setProperty('--accent', '#123456');
      await vi.waitFor(() => expect(ctx.clearRect.mock.calls.length).toBeGreaterThan(calls));
      expect(ctx.fillStyle).toBe('#123456');
      expect(ctx.globalAlpha).toBe(1); expect(ctx.globalCompositeOperation).toBe('source-over');
    } finally {
      map.remove(); parent.remove(); document.documentElement.style.removeProperty('--accent');
      getContext.mockRestore(); vi.unstubAllGlobals();
    }
  });

  it('首次上屏前先启用滚动条，首绘后只采样当前内容一次，移除时撤销待绘制工作', () => {
    vi.useFakeTimers();
    const paints: Array<() => void> = [];
    const disconnect = vi.fn();
    vi.stubGlobal('PerformanceObserver', class {
      static supportedEntryTypes = ['paint'];
      constructor(callback: () => void) { paints.push(callback); }
      observe() {}
      disconnect = disconnect;
    });
    vi.stubGlobal('performance', { getEntriesByType: () => [] });
    vi.stubGlobal('CanvasRenderingContext2D', class {});
    const ctx = { setTransform: vi.fn(), clearRect: vi.fn(), beginPath: vi.fn(), fill: vi.fn(), rect: vi.fn() };
    const context = vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(ctx as unknown as CanvasRenderingContext2D);
    const parent = document.createElement('div');
    let version = 1;
    const overview = vi.fn(() => [{ text: 'body' }]);
    const create = () => {
      const map = new Minimap(parent, {
        surface: { element: parent, snapshot: () => ({ version, top: 200, height: 1000, viewport: 100 }),
          scrollTo: () => {}, overview },
        totalLines: () => 100, scrollTop: () => 200, scrollHeight: () => 1000, clientHeight: () => 100,
        scrollTo: () => {}, lineText: () => undefined,
      });
      Object.defineProperty(map.root, 'clientHeight', { value: 100 });
      map.sync();
      return map;
    };
    try {
      const map = create();
      expect(parent.querySelector<HTMLElement>('.vs-thumb')?.style.height).toBeTruthy();
      version++;
      map.sync();
      expect(overview).not.toHaveBeenCalled();
      expect(ctx.setTransform).not.toHaveBeenCalled();
      paints[0]();
      expect(overview).toHaveBeenCalledExactlyOnceWith(expect.any(Number), expect.objectContaining({ version: 2 }));
      expect(ctx.setTransform).toHaveBeenCalledOnce();
      map.remove();
      const removed = create();
      removed.remove();
      paints[1]();
      vi.runOnlyPendingTimers();
      expect(ctx.setTransform).toHaveBeenCalledOnce();
      const fallback = create();
      vi.runOnlyPendingTimers();
      expect(ctx.setTransform).toHaveBeenCalledTimes(2);
      expect(disconnect).toHaveBeenCalledTimes(3);
      fallback.remove();
    } finally {
      context.mockRestore(); vi.unstubAllGlobals(); vi.useRealTimers();
    }
  });

  it('排版采样变化只更新条纹绘制，封顶后不同长度仍复用相同外观', () => {
    const parent = document.createElement('div');
    let version = 1, length = 80;
    const minimap = new Minimap(parent, {
      surface: { element: parent, snapshot: () => ({ version, top: 0, height: 1000, viewport: 100 }),
        scrollTo: () => {},
        overview: count => Array.from({ length: count }, () => ({ text: 'x'.repeat(length), kind: 'code' })) },
      totalLines: () => 100, scrollTop: () => 0, scrollHeight: () => 1000,
      clientHeight: () => 100, scrollTo: () => {}, lineText: () => undefined,
    });
    Object.defineProperty(minimap.root, 'clientHeight', { value: 100 });
    const observer = new MutationObserver(() => {});
    try {
      minimap.sync();
      const bar = required(parent.querySelector<HTMLElement>('.mm-bar'));
      observer.observe(required(parent.querySelector('.mm-bars')), { subtree: true, childList: true, attributes: true });
      length = 120; version++; minimap.sync();
      expect(parent.querySelector('.mm-bar')).toBe(bar);
      expect(bar.style.width).toBe('100%'); expect(bar.style.transform).toBe('scaleX(0.8)');
      expect(bar.classList.contains('mc')).toBe(true);
      expect(observer.takeRecords().filter(record => record.type === 'childList')).toHaveLength(0);
      length = 300; version++; minimap.sync(); observer.takeRecords();
      length = 400; version++; minimap.sync();
      expect(observer.takeRecords()).toHaveLength(0);
      expect(bar.style.transform).toBe('scaleX(1)');
    } finally { observer.disconnect(); minimap.remove(); }
  });

  it('初次建立和高度变化时，正文采样先于右轨样式与条纹写入', () => {
    const parent = document.createElement('div');
    let version = 1;
    const observer = new MutationObserver(() => {});
    const overview = vi.fn((count: number) => {
      expect(observer.takeRecords()).toHaveLength(0);
      return Array.from({ length: count }, () => ({ text: 'body', kind: 'text' }));
    });
    const minimap = new Minimap(parent, {
      surface: { element: parent, snapshot: () => ({ version, top: version * 100, height: version * 1000, viewport: 400 }),
        scrollTo: () => {}, overview },
      totalLines: () => 100, scrollTop: () => 0, scrollHeight: () => 1000,
      clientHeight: () => 400, scrollTo: () => {}, lineText: () => undefined,
    });
    Object.defineProperty(minimap.root, 'clientHeight', { value: 600 });
    observer.observe(parent, { subtree: true, childList: true, attributes: true });
    try {
      minimap.sync(); observer.takeRecords();
      version++;
      minimap.sync();
      expect(overview).toHaveBeenCalledTimes(2);
    } finally { observer.disconnect(); minimap.remove(); }
  });

  it('条数收敛到实际行数（1 行 1 条），行数增长后按槽位采样，缩短后清除旧条目', () => {
    let total = 1;
    const lineText = vi.fn(() => 'plain text');
    const requestLines = vi.fn();
    const parent = document.createElement('div');
    const minimap = new Minimap(parent, {
      totalLines: () => total,
      scrollTop: () => 0,
      scrollHeight: () => 600,
      clientHeight: () => 600,
      scrollTo: () => {},
      lineText,
      requestLines,
      cacheVersion: () => 0,
    });
    Object.defineProperty(minimap.root, 'clientHeight', { value: 600 });
    try {
      // 先扣除尺子与底部留白，再按 3px 槽位采样。
      for (const [t, bars] of [[1, 1], [2, 2], [3, 3]] as Array<[number, number]>) {
        total = t;
        minimap.sync();
        expect(parent.querySelectorAll('.mm-bar')).toHaveLength(bars);
      }
      expect(lineText).toHaveBeenCalled(); // 短文档也真实采样（不再整体跳过）
      expect(requestLines).not.toHaveBeenCalled(); // 行文本已可取，无需预取

      total = 1000;
      minimap.sync();
      expect(parent.querySelectorAll('.mm-bar')).toHaveLength(Math.floor((600 - 10 - 10) / 3));

      total = 1;
      minimap.sync();
      expect(parent.querySelectorAll('.mm-bar')).toHaveLength(1); // 收敛回 1 条，旧条目被清除
    } finally {
      minimap.remove();
    }
  });

  // 008 FR-009：改写为纯开关语义。修前源码编辑面把菜单开关当作「手动覆盖」——点过之后短文档自动收起
  // 不再生效，直到设置被重新切换；这与「自动收起必须生效」相悖，且文本查看面没有这个行为。
  // 改写后地图是否可见只由两个设置与内容是否溢出决定（data-model.md §3 真值表）。
  it('短文档自动收起需要已排版的视口；视口排版后同步即收起，不需要再动开关', () => {
    const parent = document.createElement('div');
    let viewportHeight = 0;
    let contentHeight = 0;
    const minimap = new Minimap(parent, {
      totalLines: () => 1,
      scrollTop: () => 0,
      scrollHeight: () => contentHeight,
      clientHeight: () => viewportHeight,
      scrollTo: () => {},
      lineText: () => 'text',
    });
    try {
      minimap.setAutoHideShort(true);
      expect(minimap.root.style.display).toBe('');
      minimap.sync();
      expect(minimap.root.style.display).toBe(''); // 视口高度仍为 0：未排版，不收起
      viewportHeight = 400;
      contentHeight = 200;
      minimap.sync();
      expect(minimap.root.style.display).toBe('none'); // 内容未溢出：自动收起
    } finally {
      minimap.remove();
    }
  });

  it('短文档自动隐藏，溢出后恢复；缩略图开关与自动收起互相独立', () => {
    const parent = document.createElement('div');
    let contentHeight = 400;
    const minimap = new Minimap(parent, {
      totalLines: () => 10,
      scrollTop: () => 0,
      scrollHeight: () => contentHeight,
      clientHeight: () => 400,
      scrollTo: () => {},
      lineText: () => 'text',
    });
    try {
      minimap.setAutoHideShort(true);
      expect(minimap.root.style.display).toBe('none');
      contentHeight = 800;
      minimap.sync();
      expect(minimap.root.style.display).toBe('');
      contentHeight = 400;
      minimap.sync();
      expect(minimap.root.style.display).toBe('none');

      // 真值表第一行：开关关 → 地图与分隔条收起，滚动条保留
      minimap.setVisible(false);
      expect(minimap.root.style.display).toBe('none');
      expect(required(parent.querySelector<HTMLElement>('.mm-resize')).style.display).toBe('none');
      expect(required(parent.querySelector<HTMLElement>('.vscroll')).style.display).toBe('');
      // 开关开、自动收起开、内容未溢出：仍收起（第三行）——开关不是手动覆盖
      minimap.setVisible(true);
      expect(minimap.root.style.display).toBe('none');
      // 自动收起关：地图显示（第二行）
      minimap.setAutoHideShort(false);
      expect(minimap.root.style.display).toBe('');
    } finally {
      minimap.remove();
    }
  });

  // 008 FR-010（所有者在 clarify 阶段确认）：关闭缩略图后滚动条保留。修前三件套共用一个显隐开关，
  // 而文本查看面与源码编辑面的原生竖条按设计隐藏——关掉地图后长文档没有任何竖向滚动条。
  it('关闭缩略图后滚动条保留，并且继续同步拇指（真值表第一行）', () => {
    const parent = document.createElement('div');
    let top = 0;
    const minimap = new Minimap(parent, {
      totalLines: () => 100,
      scrollTop: () => top,
      scrollHeight: () => 1000,
      clientHeight: () => 400,
      scrollTo: () => {},
      lineText: () => 'text',
    });
    Object.defineProperty(minimap.root, 'clientHeight', { value: 600 });
    const track = required(parent.querySelector<HTMLElement>('.vscroll'));
    Object.defineProperty(track, 'clientHeight', { value: 600 });
    try {
      minimap.setVisible(false);
      expect(minimap.root.style.display).toBe('none');
      expect(track.style.display).toBe('');
      // 地图隐藏时不画条纹
      expect(parent.querySelectorAll('.mm-bar')).toHaveLength(0);
      // 拇指照常按滚动位置更新（修前 sync 在地图高度为 0 时直接返回，滚动条成了一条不动的假滚动条）
      const inner = 600 - 10 - 10;
      // 显示整篇的 40%，无论地图开关，滑块都应占实际轨道的 40%。
      const height = 0.4 * inner;
      top = 300;
      minimap.sync();
      const thumb = required(track.querySelector<HTMLElement>('.vs-thumb'));
      expect(thumb.style.height).toBe(`${height}px`);
      expect(thumb.style.top).toBe(`${10 + Math.min(1, Math.max(0, top / (1000 - 400))) * (inner - height)}px`);
    } finally {
      minimap.remove();
    }
  });

  it('短文档自动收起命中时只收起地图与分隔条，滚动条容器保留；内容未溢出时滑块不显示（真值表第三行）', () => {
    const parent = document.createElement('div');
    const minimap = new Minimap(parent, {
      totalLines: () => 1,
      scrollTop: () => 0,
      scrollHeight: () => 400,
      clientHeight: () => 400,
      scrollTo: () => {},
      lineText: () => 'text',
    });
    Object.defineProperty(minimap.root, 'clientHeight', { value: 600 });
    const track = required(parent.querySelector<HTMLElement>('.vscroll'));
    Object.defineProperty(track, 'clientHeight', { value: 600 });
    try {
      minimap.setAutoHideShort(true);
      expect(minimap.root.style.display).toBe('none');
      expect(required(parent.querySelector<HTMLElement>('.mm-resize')).style.display).toBe('none');
      expect(track.style.display).toBe('');
      const thumb = required(track.querySelector<HTMLElement>('.vs-thumb'));
      // 没有可滚动的距离：不再画一根通高的滑块
      expect(thumb.style.display).toBe('none');
    } finally {
      minimap.remove();
    }
  });

  // 008 FR-007：窗口缩放、侧栏拖宽会改变右轨自身的高度，拇指与视口框的几何要重算。
  // jsdom 没有尺寸观察，用替身。
  it('右轨自身尺寸变化后补一次同步，同一帧内合并', () => {
    const instances: ResizeObserverStub[] = [];
    class ResizeObserverStub {
      targets: Element[] = [];
      disconnect = vi.fn();
      constructor(readonly callback: ResizeObserverCallback) { instances.push(this); }
      observe(target: Element) { this.targets.push(target); }
      unobserve() {}
    }
    const frames: FrameRequestCallback[] = [];
    vi.stubGlobal('ResizeObserver', ResizeObserverStub);
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => { frames.push(callback); return frames.length; });
    vi.stubGlobal('cancelAnimationFrame', () => {});
    const parent = document.createElement('div');
    const minimap = new Minimap(parent, {
      totalLines: () => 10,
      scrollTop: () => 0,
      scrollHeight: () => 600,
      clientHeight: () => 600,
      scrollTo: () => {},
      lineText: () => 'text',
    });
    const rail = instances.find(instance => instance.targets.includes(required(parent.querySelector('.vscroll'))));
    expect(rail).toBeDefined();
    const sync = vi.spyOn(minimap, 'sync');
    try {
      required(rail).callback([], {} as ResizeObserver);
      required(rail).callback([], {} as ResizeObserver);
      expect(sync).not.toHaveBeenCalled(); // 回调本身不同步
      expect(frames).toHaveLength(1); // 两次回调合并成一帧
      required(frames.shift())(0);
      expect(sync).toHaveBeenCalledTimes(1);
    } finally {
      minimap.remove();
      vi.unstubAllGlobals();
    }
    expect(required(rail).disconnect).toHaveBeenCalledTimes(1); // remove() 断开观察
  });
});

/** 右轨几何用例的替身：jsdom 没有布局，把轨道高度与滑块的内联位置接到布局属性上。 */
interface RailOptions { sh: number; ch: number; railH: number; st?: number }
function rail({ sh, ch, railH, st = 0 }: RailOptions) {
  const parent = document.createElement('div');
  const state = { sh, ch, st };
  const writes: number[] = [];
  const map = new Minimap(parent, {
    scrollTop: () => state.st, scrollHeight: () => state.sh, clientHeight: () => state.ch,
    scrollTo: (y: number) => { state.st = Math.min(sh - ch, Math.max(0, y)); writes.push(state.st); },
    totalLines: () => 100, lineText: () => 'text',
  });
  const track = required(parent.querySelector<HTMLElement>('.vscroll'));
  const thumb = required(track.querySelector<HTMLElement>('.vs-thumb'));
  const box = required(parent.querySelector<HTMLElement>('.mm-viewport'));
  const size = { railH };
  const rect = (top: number, height: number) => ({ top, height, bottom: top + height, left: 0, right: 120, width: 120, x: 0, y: top, toJSON: () => ({}) }) as DOMRect;
  Object.defineProperty(track, 'clientHeight', { configurable: true, get: () => size.railH });
  Object.defineProperty(map.root, 'clientHeight', { configurable: true, get: () => size.railH });
  Object.defineProperty(thumb, 'offsetTop', { configurable: true, get: () => parseFloat(thumb.style.top) || 0 });
  Object.defineProperty(thumb, 'offsetHeight', { configurable: true, get: () => parseFloat(thumb.style.height) || 0 });
  map.root.getBoundingClientRect = () => rect(0, size.railH);
  thumb.getBoundingClientRect = () => rect(parseFloat(thumb.style.top) || 0, parseFloat(thumb.style.height) || 0);
  return { map, track, thumb, box, writes, state, resize: (height: number) => { size.railH = height; } };
}
const px = (value: string): number => parseFloat(value);
/** 同步一次后滑块与视口框必须同位同长 */
function aligned(r: ReturnType<typeof rail>): void {
  r.map.sync();
  expect(r.box.style.top).toBe(r.thumb.style.top);
  expect(r.box.style.height).toBe(r.thumb.style.height);
}

describe('右轨几何：滑块与视口框（独立几何预期）', () => {
  // 独立预期：轨道两端各留 10 px；框高 = 视口占全文的比例 × 可用轨高，下限取 40 px 与可用轨高 6% 的较大者（不超过轨道）；
  // 框顶 = 10 + 滚动进度 × 剩余行程。溢出不超过 1 px 按无溢出处理。
  it.each([
    // 轨高 | 内容高 | 视口高 | 滚动位置
    [600, 1000, 400, 0], [600, 1000, 400, 150], [600, 1000, 400, 600],
    [600, 100000, 600, 0], [600, 100000, 600, 99400], [600, 100000, 600, 50000],
    [1000, 100000, 600, 0], [1000, 100000, 600, 99400],
    [600, 1000, 990, 0], [600, 1000, 990, 5], [600, 1000, 990, 10],
    [600, 602, 600, 0], [600, 602, 600, 2],
    [600, 3000, 400, 0], [600, 3000, 400, 2600],
  ])('轨高 %i、内容 %i、视口 %i、位置 %i', (railH, sh, ch, st) => {
    const inner = railH - 20;
    const minBox = Math.min(inner, Math.max(40, inner * 0.06));
    const height = Math.max(minBox, (ch / sh) * inner);
    const top = 10 + Math.min(1, Math.max(0, st / (sh - ch))) * (inner - height);
    const r = rail({ sh, ch, railH, st });
    try {
      aligned(r);
      expect(px(r.box.style.top)).toBeCloseTo(top, 6);
      expect(px(r.box.style.height)).toBeCloseTo(height, 6);
      expect(px(r.box.style.height)).toBeLessThanOrEqual(inner + 1e-9); // 上限：不超过轨道
      expect(r.thumb.style.display).toBe('');
      expect(r.box.classList.contains('live')).toBe(true);
    } finally { r.map.remove(); }
  });

  it('端点：滚到顶时贴齐轨道顶端，滚到底时底边贴齐轨道底端', () => {
    const r = rail({ sh: 1000, ch: 400, railH: 600, st: 0 });
    try {
      aligned(r);
      expect(r.thumb.style.top).toBe('10px');
      r.state.st = 600; aligned(r);
      expect(px(r.thumb.style.top) + px(r.thumb.style.height)).toBeCloseTo(590, 6);
      expect(px(r.box.style.top) + px(r.box.style.height)).toBeCloseTo(590, 6);
    } finally { r.map.remove(); }
  });

  it('下限随轨道高度按比例变化：同一份超长文档在更高的轨道里框更高', () => {
    const r = rail({ sh: 100000, ch: 600, railH: 600, st: 0 });
    try {
      aligned(r); expect(px(r.box.style.height)).toBeCloseTo(40, 6);
      r.resize(1000); aligned(r); expect(px(r.box.style.height)).toBeCloseTo(58.8, 6);
      r.resize(500); aligned(r);  // 可用轨高 480：6% = 28.8，仍取 40
      expect(px(r.box.style.height)).toBeCloseTo(40, 6);
    } finally { r.map.remove(); }
  });

  it('无溢出：滑块隐藏、视口框铺满整列地图；滚动条热区与跳转入口保持可用', () => {
    const r = rail({ sh: 600, ch: 600, railH: 600 });
    try {
      aligned(r);
      expect(r.thumb.style.display).toBe('none');
      expect(r.box.style.display).toBe(''); expect(r.box.style.height).toBe(''); expect(r.box.style.top).toBe('');
      expect(r.box.classList.contains('live')).toBe(false);
      expect(r.track.style.display).toBe(''); expect(r.map.root.style.display).toBe('');
      // 热区在：轨道上滚轮放行原生、不写位置；点地图会走到滚动入口（只是没有可滚距离）
      const wheel = new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: 120 });
      r.track.dispatchEvent(wheel);
      expect(wheel.defaultPrevented).toBe(false);
      expect(r.writes).toEqual([]);
      r.map.root.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, clientY: 300 }));
      expect(r.writes).toEqual([0]);
      // 溢出量只有 1 px：仍按无溢出处理，不在「出现／消失」之间闪烁
      r.state.sh = 601; aligned(r);
      expect(r.thumb.style.display).toBe('none');
      // 内容继续变长：滑块与视口框按新几何出现，拖动立即可用
      r.state.sh = 1200; aligned(r);
      expect(r.thumb.style.display).toBe('');
      expect(px(r.thumb.style.top)).toBeCloseTo(10, 6); expect(px(r.thumb.style.height)).toBeCloseTo(290, 6);
    } finally { r.map.remove(); }
  });

  it('拖动滑块：同帧多次移动合并为一次落位，松手早于出帧立即补落位，拖出两端钳位', () => {
    // 指针逐事件同步落位在大文档上会把一次拖动拆成好几次完整换窗；现在同帧只落位一次，松手立即补上最后一次。
    vi.useFakeTimers();
    const r = rail({ sh: 1000, ch: 400, railH: 600, st: 0 });
    try {
      aligned(r);
      expect(r.thumb.style.top).toBe('10px'); expect(r.thumb.style.height).toBe('232px');
      const move = (from: number, to: number) => {
        r.thumb.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, clientY: from }));
        document.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientY: to }));
      };
      move(120, 170);
      move(120, 1120); // 同帧两次移动：只保留最后的落点
      expect(r.writes).toHaveLength(0); // 出帧之前不落位，不在同一帧里连做两次换窗
      vi.advanceTimersByTime(0);
      expect(r.writes).toEqual([600]); // 拖出底端
      move(120, -880); // 拖出顶端
      vi.advanceTimersByTime(0);
      expect(r.writes.at(-1)).toBe(0);
      // 松手早于出帧：最后一次位置立即补一个落位任务
      move(120, 170);
      document.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
      vi.advanceTimersByTime(0);
      expect(r.writes.at(-1)).toBeCloseTo(600 * (50 / 348), 9);
      document.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientY: 400 }));
      vi.advanceTimersByTime(0);
      expect(r.writes).toHaveLength(3); // 松手后不再跟随
    } finally { r.map.remove(); vi.useRealTimers(); }
  });

  it('点击轨道翻页：有约 160 ms 的减速过渡，落点为一屏的 90%；落位后滑块与视口框重新对齐', () => {
    let now = 0;
    const queue: FrameRequestCallback[] = [];
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => { queue.push(cb); return queue.length; });
    vi.stubGlobal('cancelAnimationFrame', () => { queue.length = 0; });
    const r = rail({ sh: 3000, ch: 400, railH: 600, st: 0 });
    try {
      aligned(r);
      r.track.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, clientY: 500 })); // 滑块下方
      expect(r.writes).toEqual([]); // 按下当下不跳
      const steps: number[] = [];
      for (let frame = 0; frame < 12 && queue.length; frame++) {
        now += 16; required(queue.shift())(now);
        steps.push(required(r.writes.at(-1)));
        r.map.sync();
        expect(r.box.style.top).toBe(r.thumb.style.top);
      }
      expect(r.writes.at(-1)).toBeCloseTo(360, 6);
      expect(steps.length).toBe(10);
      for (let i = 1; i < steps.length; i++) expect(steps[i]).toBeGreaterThan(steps[i - 1]);
      r.track.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, clientY: 5 })); // 滑块上方
      for (let frame = 0; frame < 12 && queue.length; frame++) { now += 16; required(queue.shift())(now); }
      expect(r.writes.at(-1)).toBeCloseTo(0, 6);
    } finally { r.map.remove(); vi.restoreAllMocks(); vi.unstubAllGlobals(); }
  });

  it('窗口缩放改变轨道高度后重新对齐：同一滚动位置按新轨高重算滑块与视口框', () => {
    const observers: Array<{ targets: Element[]; callback: ResizeObserverCallback }> = [];
    const frames: FrameRequestCallback[] = [];
    vi.stubGlobal('ResizeObserver', class { targets: Element[] = []; observe(target: Element) { this.targets.push(target); } disconnect() {} unobserve() {}
      constructor(readonly callback: ResizeObserverCallback) { observers.push(this); } });
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => { frames.push(cb); return frames.length; });
    vi.stubGlobal('cancelAnimationFrame', () => { frames.length = 0; });
    const r = rail({ sh: 100000, ch: 600, railH: 600, st: 99400 });
    try {
      aligned(r);
      expect(r.thumb.style.top).toBe('550px'); expect(r.thumb.style.height).toBe('40px');
      const observer = required(observers.find(item => item.targets.includes(r.track)));
      r.resize(1000);
      observer.callback([], {} as ResizeObserver);
      required(frames.shift())(0);
      expect(r.thumb.style.top).toBe(r.box.style.top);
      expect(px(r.thumb.style.top)).toBeCloseTo(931.2, 6);
      expect(px(r.thumb.style.height)).toBeCloseTo(58.8, 6);
      expect(px(r.thumb.style.top) + px(r.thumb.style.height)).toBeCloseTo(990, 6); // 仍贴齐新轨道底端
    } finally { r.map.remove(); vi.unstubAllGlobals(); }
  });

  it('右轨上的滚轮与正文同一口径：普通单格按总溢出量封顶、即时写入；缩放与横向手势放行', () => {
    const r = rail({ sh: 660, ch: 600, railH: 600, st: 0 });
    try {
      aligned(r);
      const wheel = (target: Element, init: WheelEventInit) => {
        const event = new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: 120, ...init });
        target.dispatchEvent(event);
        return event.defaultPrevented;
      };
      expect(wheel(r.track, {})).toBe(true); expect(r.writes).toEqual([10]);
      expect(wheel(r.map.root, { deltaY: 4 })).toBe(true); expect(r.writes.at(-1)).toBe(14);
      expect(wheel(r.track, { deltaY: -120 })).toBe(true); expect(r.writes.at(-1)).toBe(4);
      expect(wheel(r.map.root, { ctrlKey: true })).toBe(false);
      expect(wheel(r.track, { deltaX: 50, deltaY: 3 })).toBe(false);
      expect(r.writes).toHaveLength(3);
    } finally { r.map.remove(); }
  });

  it('点击地图跳转：按轨道比例定位，最后一个可点击像素行直达文末', () => {
    const r = rail({ sh: 660, ch: 600, railH: 600, st: 0 });
    try {
      aligned(r);
      r.map.root.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, clientY: 300 }));
      expect(r.writes.at(-1)).toBeCloseTo(30, 9);
      r.map.root.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, clientY: 609 }));
      expect(r.writes.at(-1)).toBe(60);
      r.map.root.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, clientY: 10 }));
      expect(r.writes.at(-1)).toBe(0);
    } finally { r.map.remove(); }
  });
});