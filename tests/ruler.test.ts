// @vitest-environment jsdom
// 列标尺 / 列标线的正文起点与失效重建：
// - 标尺 marginLeft、尺上刻痕与列标竖线共用同一起点（行号槽宽 + .cm-line 左内边距），刻痕不带补偿偏移；
// - 滚动容器与内容列的尺寸观察驱动重绘（分隔条拖拽 / 右轨开关不产生滚动事件），撤销绑定时断开；
// - 格宽缓存键含字体族：字体族变化（本地字体导入 / 启动重注册）经 updateMarkers 重测。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRuler, type RulerCtx } from '../src/shell/ruler';
import { DEFAULT_SETTINGS, type Settings } from '../src/common/ipc';

/** jsdom 没有尺寸观察器：假的实例登记表，用例直接投递回调并核对 observe / disconnect。 */
class FakeResizeObserver {
  static instances: FakeResizeObserver[] = [];
  readonly observed = new Set<Element>();
  disconnected = false;
  constructor(private readonly cb: ResizeObserverCallback) { FakeResizeObserver.instances.push(this); }
  observe(target: Element): void { this.observed.add(target); }
  unobserve(target: Element): void { this.observed.delete(target); }
  disconnect(): void { this.disconnected = true; this.observed.clear(); }
  /** 投递一批尺寸通知（ruler 只把它当「容器几何变了」的重绘信号，数值自己量）。 */
  fire(target?: Element): void {
    const t = target ?? [...this.observed][0];
    if (!t) throw new Error('假尺寸观察器没有可投递的目标');
    this.cb([{ target: t } as ResizeObserverEntry], this as unknown as ResizeObserver);
  }
}

// jsdom 的帧回调不被微任务驱动：把 rAF 换成登记表，用例内显式放帧（与 scroll-frame.test.ts 同法）。
const frames: FrameRequestCallback[] = [];
const flushFrames = (): void => { for (let next = frames.shift(); next; next = frames.shift()) next(0); };

beforeEach(() => {
  FakeResizeObserver.instances = [];
  vi.stubGlobal('ResizeObserver', FakeResizeObserver);
  vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback): number => { frames.push(cb); return frames.length; });
  vi.stubGlobal('cancelAnimationFrame', () => {});
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const rect = (width: number): DOMRect => ({ width } as DOMRect);

/** CM 源码面替身：行号槽实测宽与 .cm-line 左内边距可配（jsdom 不做布局，几何全靠显式给）。 */
function makeCmScroller(geo: { gutterWidth?: number; linePad?: number; fontSize?: string; fontFamily?: string } = {}): HTMLElement {
  const scroller = document.createElement('div');
  scroller.className = 'cm-scroller';
  const gutters = document.createElement('div');
  gutters.className = 'cm-gutters';
  gutters.getBoundingClientRect = () => rect(geo.gutterWidth ?? 0);
  const content = document.createElement('div');
  content.className = 'cm-content';
  const line = document.createElement('div');
  line.className = 'cm-line';
  if (geo.linePad !== undefined) line.style.paddingLeft = `${geo.linePad}px`;
  content.appendChild(line);
  scroller.append(gutters, content);
  if (geo.fontSize !== undefined) scroller.style.fontSize = geo.fontSize;
  if (geo.fontFamily !== undefined) scroller.style.fontFamily = geo.fontFamily;
  document.body.appendChild(scroller);
  return scroller;
}

/** 挂标尺行（与 index.html 同构）+ 注入 ctx；滚动容器由用例随时指认（活动描述的列标尺目标）。 */
function boot(settings: Partial<Settings> = {}) {
  document.body.innerHTML = '<div class="ruler"><div class="ruler-marks" id="rulerMarks"></div></div><div id="viewarea"></div>';
  const state = { scroller: null as HTMLElement | null, overlay: null as HTMLDivElement | null };
  const ctx: RulerCtx = {
    rulerTarget: () => state.scroller,
    markerScroller: () => state.scroller,
    chrome: {
      get markerOverlay() { return state.overlay; },
      set markerOverlay(value: HTMLDivElement | null) { state.overlay = value; },
      viewarea: document.getElementById('viewarea') as HTMLElement,
    } as RulerCtx['chrome'],
    state: {
    settings: { ...DEFAULT_SETTINGS, showRuler: true, showColumnMarkers: true, ...settings },
    } as RulerCtx['state'],
  };
  return { rulerUi: createRuler(ctx), state, marks: document.getElementById('rulerMarks') as HTMLElement };
}

describe('正文起点：行号槽宽 + .cm-line 左内边距', () => {
  it('标尺与列标竖线共用同一起点，尺上刻痕不再带经验偏移', () => {
    const h = boot({ columnMarkers: [88] });
    h.state.scroller = makeCmScroller({ gutterWidth: 40, linePad: 6, fontSize: '14px', fontFamily: "'JetBrains Mono', monospace" });
    h.rulerUi.applyRulerVisible(); // 绑定标尺并首绘
    h.rulerUi.updateMarkers(); // 画列标线
    // 40（行号槽）+ 6（.cm-line 左内边距）= 46：刻度条与竖线都落在正文首列
    expect(h.marks.style.marginLeft).toBe('46px');
    const guide = document.querySelector('.cm-marker-line') as HTMLElement;
    // jsdom 量不出字符宽（charW=0），竖线 x 即起点本身——起点含行内边距是这里的被测行为
    expect(guide.style.left).toBe('46px');
    // 88 列刻痕在第 9 格内 8/10 处；起点已对齐正文，不再补 +3px
    const cells = h.marks.querySelectorAll('.ruler-cell');
    const tick = cells[8].querySelector('.ruler-marker') as HTMLElement;
    expect(tick).not.toBeNull();
    // jsdom 会把 calc(0.8 * 10ch) 化简成 calc(8ch)：断言格内偏移恰为 8ch 且不再带 +3px 补偿
    expect(tick.style.left).toBe('calc(8ch)');
    expect(tick.style.left).not.toContain('3px');
  });
});

describe('容器尺寸观察', () => {
  it('尺寸回调触发重绘（不依赖滚动事件），撤销绑定时断开观察器', () => {
    const h = boot();
    const scroller = makeCmScroller({ gutterWidth: 40, linePad: 6, fontSize: '14px', fontFamily: 'monospace' });
    h.state.scroller = scroller;
    h.rulerUi.applyRulerVisible();
    const observer = FakeResizeObserver.instances[FakeResizeObserver.instances.length - 1];
    expect(observer.disconnected).toBe(false);
    // 滚动容器与内容列都在观察之列：分隔条拖拽 / 右轨开关改前者，行号槽变宽 / 滚动条出现改后者
    expect(observer.observed.has(scroller)).toBe(true);
    const content = scroller.querySelector('.cm-content') as HTMLElement;
    expect(observer.observed.has(content)).toBe(true);
    expect(h.marks.style.fontSize).toBe('14px');
    // 容器几何一变（无滚动事件）→ 一帧重绘按新值重算
    scroller.style.fontSize = '16px';
    observer.fire();
    flushFrames();
    expect(h.marks.style.fontSize).toBe('16px');
    // 目标撤销（视图切换 / 整行收起）→ 观察器断开
    h.state.scroller = null;
    h.rulerUi.applyRulerVisible();
    expect(observer.disconnected).toBe(true);
  });
});

describe('字体族失效重建', () => {
  it('字体族变化后 updateMarkers 重测格宽；同字体重算不重测', () => {
    const h = boot({ columnMarkers: [88] });
    const scroller = makeCmScroller({ gutterWidth: 40, linePad: 6, fontSize: '14px', fontFamily: 'monospace' });
    h.state.scroller = scroller;
    // 格宽探针计数：.ruler-cell 探针量宽给 80（行号槽的实测宽走元素自有覆盖，不经此原型桩）
    let probeMeasures = 0;
    const spy = vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
      if (this.classList.contains('ruler-cell')) { probeMeasures += 1; return rect(80); }
      return rect(0);
    });
    h.rulerUi.applyRulerVisible(); // 首绘：monospace|14px 入缓存，探针量宽一次
    expect(probeMeasures).toBe(1);
    // 格宽是 10ch：尺子的字体族必须跟编辑面一致，否则换成本地等宽字体后格宽不再是 10 个字符的宽度
    expect(h.marks.style.fontFamily).toBe('monospace');
    h.rulerUi.updateMarkers(); // 同一目标、同字体：缓存命中，不重测
    expect(probeMeasures).toBe(1);
    expect(h.state.overlay).not.toBeNull();
    // 字体族变化（本地字体导入 / 启动重注册后的 --mono 切换）：缓存键失效，重测格宽
    scroller.style.fontFamily = "'ZiEdit Local', monospace";
    h.rulerUi.updateMarkers();
    expect(probeMeasures).toBe(2);
    expect(h.marks.style.fontFamily).toBe('"ZiEdit Local", monospace'); // 浏览器把族名规范成双引号
    spy.mockRestore();
  });
});
