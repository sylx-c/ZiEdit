// @vitest-environment jsdom
// 010 US2 T016：右轨协议层——模型摘要（MinimapAbstractSample）、离散请求与按快照比例跳转。
// 覆盖：采样表按全文次序排列、采样上限 400 与短文不重复铺满、空行（已知内容）与待取行（可补齐）分开画、
// 制表符按列换算、比例定位在版次变化后的处理；并锁定契约文件仍是纯类型、依赖单向。
// jsdom 没有布局：组件用例把滚动条轨道与地图的高度桩成固定值（与 minimap.test.ts 同一做法）。
import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Minimap } from '../src/text-view/minimap';
import type { MinimapAbstractSample, MinimapAdapter, ScrollLayoutSnapshot } from '../src/common/rail-surface';
import {
  MAX_SAMPLES, TAB_WIDTH, barGeometry, sampleCount, sampleLineNumbers, sortLineNumbers, summarizeLine, trackRatio,
} from '../src/common/rail-samples';

/** 轨道 600px：扣顶部留白 10 与底部留白 10 得 580，每条 3px 共 193 个槽位 */
const RAIL_H = 600;
const SLOTS = 193;
const CHAR_W = 100 / 150;

function mount(adapter: MinimapAdapter): { mm: Minimap; parent: HTMLElement; root: HTMLElement; bars: HTMLElement[] } {
  const parent = document.createElement('div');
  document.body.append(parent);
  const mm = new Minimap(parent, adapter);
  Object.defineProperty(mm.root, 'clientHeight', { value: RAIL_H, configurable: true });
  Object.defineProperty(parent.querySelector('.vscroll')!, 'clientHeight', { value: RAIL_H, configurable: true });
  mm.root.getBoundingClientRect = () => ({ top: 0, height: 400, bottom: 400, left: 0, right: 90, width: 90, x: 0, y: 0, toJSON() {} });
  return { mm, parent, root: mm.root, bars: () => [...parent.querySelectorAll<HTMLElement>('.mm-bar')] } as never;
}

const barsOf = (parent: HTMLElement): HTMLElement[] => [...parent.querySelectorAll<HTMLElement>('.mm-bar')];
const widthOf = (bar: HTMLElement): number => parseFloat(bar.style.width);

/** 离散摘要适配器：已交付的摘要放在 delivered，版本号由用例推进 */
function discreteAdapter(total: number) {
  const delivered = new Map<number, MinimapAbstractSample>();
  const state = { version: 1, height: 4000 };
  const adapter: MinimapAdapter = {
    scrollTop: () => 0, scrollHeight: () => state.height, clientHeight: () => RAIL_H, scrollTo: () => {},
    totalLines: () => total, lineText: () => undefined,
    scrollToLine: vi.fn(),
    lineSamples: vi.fn((lines: readonly number[]) => lines.map(line => delivered.get(line))),
    requestSamples: vi.fn(),
    samplesVersion: () => state.version,
  };
  return { adapter, delivered, state, requestSamples: adapter.requestSamples as ReturnType<typeof vi.fn>, lineSamples: adapter.lineSamples as ReturnType<typeof vi.fn>, scrollToLine: adapter.scrollToLine as ReturnType<typeof vi.fn> };
}

afterEach(() => { document.body.replaceChildren(); localStorage.clear(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('纯逻辑：排序、有界采样与制表符换算', () => {
  it('离散请求只提交去重升序的真实行号（非法行号丢弃）', () => {
    expect(sortLineNumbers([5, 3, 5, 1, 1, 2.5, 0, -1, NaN])).toEqual([1, 3, 5]);
    expect(sortLineNumbers([])).toEqual([]);
  });

  it('采样地址按全文次序排列：每个槽位取中点行，严格递增且落在 [1, 总行数] 内', () => {
    const lines = sampleLineNumbers(SLOTS, 1000);
    expect(lines).toHaveLength(SLOTS);
    expect(lines[0]).toBe(3);
    expect(lines.at(-1)).toBe(997);
    for (let i = 1; i < lines.length; i++) expect(lines[i]!).toBeGreaterThan(lines[i - 1]!);
  });

  it('折叠映射把多个槽位折到同一真实行时只请求一次（地址去重后仍升序）', () => {
    expect(sampleLineNumbers(4, 4, d => (d <= 2 ? 4 : d))).toEqual([3, 4]);
    expect(sampleLineNumbers(4, 4, () => 7)).toEqual([7]);
  });

  it('采样上限 400；短文只画实际行数，不重复铺满', () => {
    expect(MAX_SAMPLES).toBe(400);
    expect(sampleCount(1300, 1_000_000)).toBe(400); // 433 个槽位封顶 400
    expect(sampleCount(1300, 3)).toBe(3);
    expect(sampleCount(580, 1_000_000)).toBe(SLOTS);
    expect(sampleCount(0, 10)).toBe(1);
  });

  it('制表符按列换算：前导缩进、有效内容列数与语法段都折算到列', () => {
    expect(TAB_WIDTH).toBe(4);
    expect(summarizeLine({ line: 1, text: '    return x', revision: 1 })).toEqual({ revision: 1, address: { line: 1 }, indent: 4, cols: 8 });
    expect(summarizeLine({ line: 1, text: '\tfoo', revision: 1 })).toMatchObject({ indent: 4, cols: 3 });
    expect(summarizeLine({ line: 1, text: '\t\tfoo', revision: 1 })).toMatchObject({ indent: 8, cols: 3 });
    // 制表位按行首绝对列计：空格推到 1 / 2 / 3 列后，Tab 都推进到第 4 列
    for (const lead of [' \t', '  \t', '   \t']) expect(summarizeLine({ line: 1, text: lead + 'foo', revision: 1 }).indent, lead).toBe(4);
    expect(summarizeLine({ line: 1, text: ' \t x', revision: 1 })).toMatchObject({ indent: 5, cols: 1 });
    // 内容里的 Tab 同样按停点推进：a(1) \t→4 b(5)
    expect(summarizeLine({ line: 1, text: 'a\tb', revision: 1 })).toMatchObject({ indent: 0, cols: 5 });
    // 行尾空白与换行不计入长度
    expect(summarizeLine({ line: 1, text: 'foo   \r\n', revision: 1 })).toMatchObject({ indent: 0, cols: 3 });
  });

  it('空行是已知内容：空串与纯空白行 cols 为 0（不是待取），缩进保留', () => {
    expect(summarizeLine({ line: 1, text: '', revision: 1 })).toMatchObject({ indent: 0, cols: 0 });
    expect(summarizeLine({ line: 1, text: '  \t', revision: 1 })).toMatchObject({ indent: 4, cols: 0 });
  });

  it('语法段从字符区间换算到列区间（Tab 占的列归入它所在的段），越界段丢弃，未给分段时缺省', () => {
    // a(列 0) \t(列 1→4) b(列 4) c(列 5)：b 落在第 4 列，bc 占 4→6，Tab 本身占 1→4
    const spans = summarizeLine({ line: 1, text: 'a\tbc', revision: 1, spans: [{ from: 2, to: 3, cls: 'x' }, { from: 2, to: 4, cls: 'y' }, { from: 1, to: 2, cls: 't' }, { from: 10, to: 20, cls: 'z' }] }).spans;
    expect(spans).toEqual([{ from: 4, to: 5, cls: 'x' }, { from: 4, to: 6, cls: 'y' }, { from: 1, to: 4, cls: 't' }]);
    expect(summarizeLine({ line: 1, text: '  ab', revision: 1, spans: [{ from: 0, to: 3, cls: 'z' }] }).spans).toEqual([{ from: 0, to: 3, cls: 'z' }]);
    expect(summarizeLine({ line: 1, text: 'ab', revision: 1 }).spans).toBeUndefined();
  });

  it('条纹几何：缩进封顶 55%，长度按下限 4% 与轨道宽度钳位', () => {
    const heading = barGeometry({ indent: 8, cols: 60 });
    expect(heading.indent).toBeCloseTo(8 * CHAR_W, 10);
    expect(heading.length).toBeCloseTo(68 * CHAR_W, 10);
    expect(barGeometry({ indent: 0, cols: 1 })).toEqual({ indent: 0, length: 4 });
    expect(barGeometry({ indent: 100, cols: 10 }).length).toBeCloseTo(55 + 10 * CHAR_W, 10);
    expect(barGeometry({ indent: 0, cols: 300 }).length).toBe(100);
  });

  it('轨道像素到比例：最后一个可点击像素行映射文末 1，拖出边界钳位', () => {
    expect(trackRatio(180.5, 361)).toBeCloseTo(0.5, 10);
    expect(trackRatio(0, 361)).toBe(0);
    expect(trackRatio(360, 361)).toBe(1);
    expect(trackRatio(360.9, 361)).toBe(1);
    expect(trackRatio(-40, 361)).toBe(0);
    expect(trackRatio(500, 361)).toBe(1);
    expect(trackRatio(5, 0)).toBe(1); // 轨道退化：整条只剩最后一个像素
  });
});

describe('契约边界（宪法 III：依赖单向、契约文件零运行时）', () => {
  it('rail-surface.ts 仍是纯类型；rail-samples.ts 只从它引入类型，无运行时依赖', () => {
    const read = (path: string): string => readFileSync(path, 'utf8');
    expect(read('src/common/rail-surface.ts')).not.toMatch(/^import\b/m);
    const samples = read('src/common/rail-samples.ts');
    expect(samples).toMatch(/^import type \{[^}]*\} from '\.\/rail-surface';/m);
    expect(samples).not.toMatch(/^import\s+(?!type\b)/m);
    expect(read('src/text-view/minimap.ts')).toMatch(/^import \{[^}]*\} from '\.\.\/common\/rail-samples';/m);
  });
});

describe('组件：离散摘要适配器（流式文本 / 旧文档）', () => {
  it('首轮只提交去重升序的缺行号而不是区间；待取行画中性短条', () => {
    const d = discreteAdapter(1000);
    const { mm, parent } = mount(d.adapter);
    try {
      mm.sync();
      const expected = sampleLineNumbers(SLOTS, 1000);
      expect(d.lineSamples).toHaveBeenCalledTimes(1);
      expect(d.lineSamples).toHaveBeenCalledWith(expected);
      expect(d.requestSamples).toHaveBeenCalledTimes(1);
      expect(d.requestSamples).toHaveBeenCalledWith(expected);
      expect(expected.length).toBeLessThan(995); // 不是首尾之间的全部连续行
      const bars = barsOf(parent);
      expect(bars).toHaveLength(SLOTS);
      for (const bar of bars) {
        expect(bar.classList.contains('mm-pending')).toBe(true);
        expect(widthOf(bar)).toBe(22);
        expect(bar.childElementCount).toBe(0);
      }
    } finally { mm.remove(); }
  });

  it('批完成（版本递增）后重取：已交付行按摘要绘制，只补请求剩余缺行；静止时不重复请求', () => {
    const d = discreteAdapter(1000);
    const { mm, parent } = mount(d.adapter);
    try {
      mm.sync();
      const addresses = sampleLineNumbers(SLOTS, 1000);
      d.delivered.set(addresses[0]!, summarizeLine({ line: addresses[0]!, text: '    return x', revision: 1 }));
      d.delivered.set(addresses[1]!, summarizeLine({ line: addresses[1]!, text: '', revision: 1 }));
      d.delivered.set(addresses[2]!, { revision: 1, address: { line: addresses[2]! }, indent: 4, cols: 10, kind: 'code', spans: [{ from: 4, to: 7, cls: 'tok-keyword' }] });
      d.state.version = 2;
      mm.sync();
      const bars = barsOf(parent);
      expect(bars).toHaveLength(SLOTS);
      expect(bars.filter(bar => bar.classList.contains('mm-pending'))).toHaveLength(SLOTS - 3);
      // 制表符 / 缩进按列：4 列缩进 + 8 列内容
      expect(widthOf(bars[0]!)).toBeCloseTo(12 * CHAR_W, 8);
      expect(bars[0]!.classList.contains('mm-pending')).toBe(false);
      // 空行在对应位置画点
      expect(bars[1]!.className).toBe('mm-bar mm-empty');
      expect(widthOf(bars[1]!)).toBe(4);
      // 语义类别与语法段只用主题类名，不写内联颜色
      const code = bars[2]!;
      expect(code.className).toBe('mm-bar');
      expect(widthOf(code)).toBeCloseTo(14 * CHAR_W, 8);
      const kind = code.querySelector<HTMLElement>('.mm-seg.mc')!;
      expect(kind).not.toBeNull();
      expect(parseFloat(kind.style.left)).toBeCloseTo(4 * CHAR_W, 8);
      expect(parseFloat(kind.style.width)).toBeCloseTo(10 * CHAR_W, 8);
      const token = code.querySelector<HTMLElement>('.mm-seg.tok-keyword')!;
      expect(parseFloat(token.style.left)).toBeCloseTo(4 * CHAR_W, 8);
      expect(parseFloat(token.style.width)).toBeCloseTo(3 * CHAR_W, 8);
      for (const seg of code.querySelectorAll<HTMLElement>('.mm-seg')) {
        expect(seg.style.background).toBe('');
        expect(seg.style.color).toBe('');
      }
      expect(d.requestSamples).toHaveBeenCalledTimes(2);
      expect(d.requestSamples).toHaveBeenLastCalledWith(addresses.slice(3));
      // 静止：版本未变、缺行未变 → 不重取、不重请求
      mm.sync();
      expect(d.lineSamples).toHaveBeenCalledTimes(2);
      expect(d.requestSamples).toHaveBeenCalledTimes(2);
    } finally { mm.remove(); }
  });

  it('摘要换了文档修订即重画同一行号的条纹（旧修订不得混入）', () => {
    const d = discreteAdapter(1000);
    const { mm, parent } = mount(d.adapter);
    try {
      mm.sync();
      const [first] = sampleLineNumbers(SLOTS, 1000);
      d.delivered.set(first!, { revision: 1, address: { line: first! }, indent: 2, cols: 20 });
      d.state.version = 2;
      mm.sync();
      const bar = barsOf(parent)[0]!;
      const repaint = vi.spyOn(bar, 'replaceChildren');
      const neighbour = vi.spyOn(barsOf(parent)[1]!, 'replaceChildren');
      d.delivered.set(first!, { revision: 2, address: { line: first! }, indent: 2, cols: 20 });
      d.state.version = 3;
      mm.sync();
      expect(repaint).toHaveBeenCalledTimes(1);
      expect(neighbour).not.toHaveBeenCalled(); // 未变的待取行不重画
    } finally { mm.remove(); }
  });

  it('短文只画实际行数：1–3 行各画 1–3 条，全部已知时不发请求，空行在对应位置画点', () => {
    for (const total of [1, 2, 3]) {
      const d = discreteAdapter(total);
      for (let line = 1; line <= total; line++) d.delivered.set(line, summarizeLine({ line, text: line === 2 ? '' : 'x', revision: 1 }));
      const { mm, parent } = mount(d.adapter);
      try {
        mm.sync();
        const bars = barsOf(parent);
        expect(bars).toHaveLength(total);
        expect(d.lineSamples).toHaveBeenCalledWith(Array.from({ length: total }, (_, i) => i + 1));
        expect(d.requestSamples).not.toHaveBeenCalled();
        expect(parent.querySelector('.mm-pending')).toBeNull();
        if (total >= 2) expect(bars[1]!.className).toBe('mm-bar mm-empty');
      } finally { mm.remove(); }
    }
  });

  it('点击按比例落到真实行（只滚动不动光标）；拖出边界钳位，底边最后一个像素映射文末', () => {
    const d = discreteAdapter(1000);
    const { mm, root } = mount(d.adapter);
    try {
      mm.sync();
      root.dispatchEvent(new MouseEvent('mousedown', { clientY: 10 + 190, bubbles: true }));
      expect(d.scrollToLine).toHaveBeenLastCalledWith(500);
      root.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
      document.dispatchEvent(new MouseEvent('mouseup'));
      root.dispatchEvent(new MouseEvent('mousedown', { clientY: 10 + 379.5, bubbles: true }));
      document.dispatchEvent(new MouseEvent('mouseup'));
      expect(d.scrollToLine).toHaveBeenLastCalledWith(1000);
      root.dispatchEvent(new MouseEvent('mousedown', { clientY: -40, bubbles: true }));
      document.dispatchEvent(new MouseEvent('mouseup'));
      expect(d.scrollToLine).toHaveBeenLastCalledWith(1);
      root.dispatchEvent(new MouseEvent('mousedown', { clientY: 900, bubbles: true }));
      document.dispatchEvent(new MouseEvent('mouseup'));
      expect(d.scrollToLine).toHaveBeenLastCalledWith(1000);
    } finally { mm.remove(); }
  });

  it('拖动合并同帧：一帧内多次指针移动只跳一次并保留最后目标；松手早于出帧时立即落位', () => {
    const frames = new Map<number, FrameRequestCallback>();
    vi.stubGlobal('requestAnimationFrame', (fn: FrameRequestCallback) => { frames.set(frames.size + 1, fn); return frames.size; });
    vi.stubGlobal('cancelAnimationFrame', (id: number) => { frames.delete(id); });
    const d = discreteAdapter(1000);
    const { mm, root } = mount(d.adapter);
    try {
      root.dispatchEvent(new MouseEvent('mousedown', { clientY: 10 + 50, bubbles: true }));
      expect(d.scrollToLine).toHaveBeenCalledTimes(1);
      for (const y of [120, 160, 200]) document.dispatchEvent(new MouseEvent('mousemove', { clientY: y }));
      expect(d.scrollToLine).toHaveBeenCalledTimes(1); // 合并到下一帧
      expect(frames.size).toBe(1);
      const pending = [...frames.values()][0]!;
      frames.clear();
      pending(16);
      expect(d.scrollToLine).toHaveBeenCalledTimes(2);
      expect(d.scrollToLine).toHaveBeenLastCalledWith(Math.round(((200 - 10) / 380) * 1000));
      // 松手早于出帧：未出帧的最终目标在松手时立即落位，不再留帧
      root.dispatchEvent(new MouseEvent('mousedown', { clientY: 10 + 50, bubbles: true }));
      document.dispatchEvent(new MouseEvent('mousemove', { clientY: 240 }));
      document.dispatchEvent(new MouseEvent('mouseup'));
      expect(d.scrollToLine).toHaveBeenLastCalledWith(Math.round(((240 - 10) / 380) * 1000));
      expect(frames.size).toBe(0);
      // 松手后的移动不再驱动地图
      document.dispatchEvent(new MouseEvent('mousemove', { clientY: 300 }));
      expect(frames.size).toBe(0);
    } finally { mm.remove(); }
  });

  it('关闭地图或短文自动收起：隐藏地图与分隔条，保留滑块与上次宽度', () => {
    const d = discreteAdapter(1000);
    const { mm, parent, root } = mount(d.adapter);
    const resize = parent.querySelector<HTMLElement>('.mm-resize')!;
    const track = parent.querySelector<HTMLElement>('.vscroll')!;
    try {
      root.style.width = '120px';
      mm.sync();
      const queries = d.lineSamples.mock.calls.length;
      mm.setVisible(false);
      expect(root.style.display).toBe('none');
      expect(resize.style.display).toBe('none');
      expect(track.style.display).toBe('');
      expect(root.style.width).toBe('120px');
      mm.sync();
      expect(d.lineSamples).toHaveBeenCalledTimes(queries); // 隐藏期间不取摘要、不画条纹
      expect(d.requestSamples).toHaveBeenCalledTimes(queries); // 也不发离散请求
      mm.setVisible(true);
      expect(root.style.display).toBe('');
      expect(root.style.width).toBe('120px');
      expect(barsOf(parent)).toHaveLength(SLOTS);
      mm.setAutoHideShort(true);
      expect(root.style.display).toBe(''); // 4000 > 600：内容溢出，不收起
      d.state.height = 300;
      mm.sync();
      expect(root.style.display).toBe('none'); // 内容未溢出：自动收起
      expect(resize.style.display).toBe('none');
      expect(track.style.display).toBe('');
      expect(root.style.width).toBe('120px');
      d.state.height = 4000;
      mm.sync();
      expect(root.style.display).toBe('');
    } finally { mm.remove(); }
  });
});

describe('渲染面：按版次比例定位与抽象摘要', () => {
  function surfaceAdapter(over: Partial<MinimapAdapter['surface']> = {}) {
    const layout = { version: 1, top: 0, height: 2000, viewport: 400 };
    const snapshot = vi.fn((): ScrollLayoutSnapshot => ({ ...layout }));
    const surface = { element: document.createElement('div'), snapshot, scrollTo: vi.fn(), overview: vi.fn(() => []), ...over };
    const adapter: MinimapAdapter = {
      surface, scrollTop: () => layout.top, scrollHeight: () => layout.height, clientHeight: () => layout.viewport,
      scrollTo: surface.scrollTo, totalLines: () => 1, lineText: () => undefined,
    };
    return { adapter, layout, snapshot, surface, scrollTo: surface.scrollTo };
  }

  it('点击读取当前快照：绘制后版次已变，仍把新快照与 [0,1] 比例交给 scrollToRatio', () => {
    const s = surfaceAdapter({ scrollToRatio: vi.fn() });
    const { mm, root } = mount(s.adapter);
    try {
      mm.sync();
      s.layout.version = 3; // 绘制之后排版变化
      root.dispatchEvent(new MouseEvent('mousedown', { clientY: 10 + 190, bubbles: true }));
      document.dispatchEvent(new MouseEvent('mouseup'));
      expect(s.surface.scrollToRatio).toHaveBeenCalledWith(0.5, { version: 3, top: 0, height: 2000, viewport: 400 });
      expect(s.scrollTo).not.toHaveBeenCalled();
      root.dispatchEvent(new MouseEvent('mousedown', { clientY: 10 + 379.5, bubbles: true }));
      document.dispatchEvent(new MouseEvent('mouseup'));
      expect(s.surface.scrollToRatio).toHaveBeenLastCalledWith(1, expect.anything()); // 底边像素 → 文末
      root.dispatchEvent(new MouseEvent('mousedown', { clientY: -40, bubbles: true }));
      document.dispatchEvent(new MouseEvent('mouseup'));
      expect(s.surface.scrollToRatio).toHaveBeenLastCalledWith(0, expect.anything());
    } finally { mm.remove(); }
  });

  it('拖动时每次出帧只读一次快照并保留最后目标', () => {
    const frames = new Map<number, FrameRequestCallback>();
    vi.stubGlobal('requestAnimationFrame', (fn: FrameRequestCallback) => { frames.set(frames.size + 1, fn); return frames.size; });
    vi.stubGlobal('cancelAnimationFrame', (id: number) => { frames.delete(id); });
    const s = surfaceAdapter({ scrollToRatio: vi.fn() });
    const { mm, root } = mount(s.adapter);
    try {
      mm.sync();
      s.snapshot.mockClear();
      root.dispatchEvent(new MouseEvent('mousedown', { clientY: 100, bubbles: true }));
      for (const y of [120, 160, 200, 240]) document.dispatchEvent(new MouseEvent('mousemove', { clientY: y }));
      expect(s.snapshot).toHaveBeenCalledTimes(1); // 仅按下那一次
      const pending = [...frames.values()][0]!;
      frames.clear();
      pending(16);
      expect(s.snapshot).toHaveBeenCalledTimes(2);
      expect(s.surface.scrollToRatio).toHaveBeenLastCalledWith(((240 - 10) / 380), { version: 1, top: 0, height: 2000, viewport: 400 });
    } finally { mm.remove(); }
  });

  it('未提供 scrollToRatio 的渲染面保持像素比例定位', () => {
    const s = surfaceAdapter();
    const { mm, root } = mount(s.adapter);
    try {
      mm.sync();
      root.dispatchEvent(new MouseEvent('mousedown', { clientY: 10 + 190, bubbles: true }));
      document.dispatchEvent(new MouseEvent('mouseup'));
      expect(s.scrollTo).toHaveBeenCalledWith(0.5 * 2000 - 400 / 2);
    } finally { mm.remove(); }
  });

  it('摘要带抽象字段时按缩进 / 长度 / 语义类别绘制，不再依赖文本；空样本画点', () => {
    const s = surfaceAdapter();
    s.layout.height = 40; // 两个 20px 行 → 两条
    s.surface.overview = vi.fn(() => [
      { indent: 8, cols: 60, kind: 'heading', revision: 1, address: { block: 0 } },
      { indent: 0, cols: 0, kind: '', revision: 1, address: { block: 1 } },
    ]);
    const { mm, parent } = mount(s.adapter);
    try {
      mm.sync();
      const [heading, blank] = barsOf(parent);
      expect(barsOf(parent)).toHaveLength(2);
      expect(heading!.className).toBe('mm-bar mm-structure mh');
      const geometry = barGeometry({ indent: 8, cols: 60 });
      expect(parseFloat(heading!.style.transform.slice('scaleX('.length, -1))).toBeCloseTo(geometry.length / 100, 8);
      expect(parseFloat(heading!.style.getPropertyValue('--mm-left'))).toBeCloseTo(geometry.indent, 8);
      expect(parseFloat(heading!.style.getPropertyValue('--mm-right'))).toBeCloseTo(geometry.length, 8);
      expect(blank!.className).toBe('mm-bar mm-structure');
      expect(parseFloat(blank!.style.transform.slice('scaleX('.length, -1))).toBeCloseTo(0.04, 8);
    } finally { mm.remove(); }
  });

  it('画布路径同样按抽象字段绘制（缩进起点、有效长度与语义色叠层）', () => {
    const ctx = { setTransform: vi.fn(), clearRect: vi.fn(), beginPath: vi.fn(), roundRect: vi.fn(), fill: vi.fn(), fillRect: vi.fn(),
      globalAlpha: 1, globalCompositeOperation: 'source-over', fillStyle: '' };
    vi.stubGlobal('CanvasRenderingContext2D', class {});
    const getContext = vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(ctx as unknown as CanvasRenderingContext2D);
    const s = surfaceAdapter();
    s.layout.height = 20; // 一条
    s.surface.overview = vi.fn(() => [{ indent: 8, cols: 60, kind: 'code', revision: 1, address: { block: 0 } }]);
    const { mm, parent } = mount(s.adapter);
    Object.defineProperty(parent.querySelector('.mm-bars')!, 'clientWidth', { value: 80, configurable: true });
    try {
      mm.sync();
      expect(vi.mocked(s.surface.overview)).toHaveBeenCalledWith(1, expect.anything());
      expect(ctx.roundRect.mock.calls[0]!.slice(0, 3)).toEqual([0, 0, expect.closeTo(80 * barGeometry({ indent: 8, cols: 60 }).length / 100, 5)]);
      expect(ctx.fillRect.mock.calls[0]!.slice(0, 4)).toEqual([expect.closeTo(80 * 8 * CHAR_W / 100, 5), 0, expect.closeTo(80 * 40 / 100, 5), 2]);
      expect(parent.querySelectorAll('.mm-bar')).toHaveLength(0);
    } finally { mm.remove(); getContext.mockRestore(); }
  });
});