// @vitest-environment jsdom
// 008 US1 T011 / 010 US2 T013：Markdown 渲染面的右轨适配器（contracts/navigation.md；data-model.md 的 MinimapAbstractSample 与 NavigationSnapshot）。
// 用真实内核在 jsdom 挂载；jsdom 没有排版：页面几何一律用元素替身模拟，布局表刻度用真实的 SlotTable 模拟窗口控制器登记的块高。
import { required } from './required';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TextSelection } from 'prosemirror-state';

const userScroll = vi.hoisted(() => ({ markUserScroll: vi.fn() }));
vi.mock('../src/common/user-scroll', async importOriginal => ({
  ...(await importOriginal<typeof import('../src/common/user-scroll')>()),
  markUserScroll: userScroll.markUserScroll,
}));

import { createMarkdownKernel, MarkdownSurface } from '../src/markdown-view/pm/view';
import type { MarkdownKernel } from '../src/markdown-view/pm/kernel';
import { SlotTable } from '../src/markdown-view/pm/window/layout-table';
import { barGeometry } from '../src/common/rail-samples';
import type { OverviewSample, ScrollLayoutSnapshot } from '../src/common/rail-surface';
import {
  MAX_ROWS_PER_BLOCK, TEXT_LIMIT, buildRailRows, createPmRailAdapter, type PmRailLayout, type PmRailRow, type PmRailTarget,
} from '../src/markdown-view/pm/rail-adapter';

const kernels: MarkdownKernel[] = [];
afterEach(() => {
  kernels.splice(0).forEach(kernel => { kernel.destroy(); });
  document.body.replaceChildren();
  vi.restoreAllMocks();
  userScroll.markUserScroll.mockClear();
});

const rect = (top: number, height: number): DOMRect =>
  ({ top, height, bottom: top + height, left: 0, right: 800, width: 800, x: 0, y: top, toJSON: () => ({}) }) as DOMRect;

/** 真实内核 + 真实渲染面；滚动容器的几何用属性替身，可随时改。 */
function mount(source: string, mode: 'md' | 'wysiwyg' = 'md', metrics = { height: 1000, viewport: 200, width: 800 }) {
  const host = document.createElement('div');
  document.body.append(host);
  const kernel = createMarkdownKernel({ mode, source });
  kernels.push(kernel);
  const surface = new MarkdownSurface(host, 'C:\\doc.md', kernel);
  const scroller = required(host.querySelector<HTMLElement>('.md-pm-scroll'));
  const scroll = { top: 0, ...metrics };
  Object.defineProperties(scroller, {
    scrollHeight: { get: () => scroll.height, configurable: true },
    clientHeight: { get: () => scroll.viewport, configurable: true },
    clientWidth: { get: () => scroll.width, configurable: true },
    scrollTop: { get: () => scroll.top, set: (value: number) => { scroll.top = value; }, configurable: true },
  });
  vi.spyOn(scroller, 'getBoundingClientRect').mockReturnValue(rect(0, scroll.viewport));
  const adapter = surface.railAdapter();
  if (!adapter?.surface) throw new Error('渲染面应提供带 surface 的适配器');
  return { host, kernel, surface, scroller, scroll, view: required(kernel.view), adapter, rail: adapter.surface };
}

/** 给一组元素确定的排版：按顺序各占 step 高，自 contentTop 起。返回每个元素的几何读取替身。 */
function layout(elements: Element[], step: number, contentTop = 0): ReturnType<typeof vi.fn>[] {
  return elements.map((el, index) => {
    const read = vi.fn(() => rect(contentTop + index * step, step));
    Object.defineProperty(el, 'getBoundingClientRect', { value: read, configurable: true });
    return read;
  });
}

/** 布局表刻度：用真实的 SlotTable 模拟窗口控制器登记的各块高度与间隙（末块无间隙）。 */
function tableLayout(heights: number[], gap = 0) {
  const table = new SlotTable(heights.length);
  heights.forEach((height, index) => { table.set(index, height, gap); });
  const layout: PmRailLayout = { isActive: true, blockTop: index => table.prefix(index), blockHeight: index => table.height(index) };
  return { table, layout, total: table.total() };
}

/** 第 index 个顶层块之前的位置（文档位置）：前面各块 nodeSize 之和，nodeSize 已含开、闭位置。 */
function blockStart(doc: MarkdownKernel['state']['doc'], index: number): number {
  let pos = 0;
  for (let i = 0; i < index; i++) pos += doc.child(i).nodeSize;
  return pos;
}

/** 样本的可比形式：类别、缩进列、内容列 */
const shape = (samples: OverviewSample[]) => samples.map(sample => [sample.kind ?? '', sample.indent, sample.cols]);

/** 以布局表为刻度的适配器；快照高度取布局表总高（与滚动容器替身的 1000 无关：刻度只认快照）。 */
function mountTable(source: string, heights: number[], gap = 0, mode: 'md' | 'wysiwyg' = 'md') {
  const ctx = mount(source, mode);
  const { table, layout, total } = tableLayout(heights, gap);
  const offscreen = createPmRailAdapter(ctx.scroller, ctx.kernel, layout);
  const snapshot = (height = total) => ({ version: ctx.rail.snapshot().version, top: 0, height, viewport: 200 });
  return { ...ctx, table, offscreen, snapshot };
}

describe('离屏 DOM 没有文字时以模型与布局表取样（010 US2）', () => {
  const SOURCE = [
    '# 标题', '', '- 一级甲', '  - 二级乙', '', '- 丙丙丙', '',
    '```js', '\tconst    a = 1;  ', 'console.log(a + b);', '```', '',
    '| a | b |', '|---|---|', '| 1 | 2 |', '',
    '正文 一段。',
  ].join('\n');
  const ROW_PX = 50;
  /** 各顶层块的行数：标题 1、列表 3（一级、二级、一级）、代码 2、表格 2、正文 1 */
  const HEIGHTS = [1, 3, 2, 2, 1].map(rows => rows * ROW_PX);

  /** 离屏：页面里只剩不带文字的占位，结构与文字只能来自文档模型。 */
  function mountOffscreen() {
    const ctx = mountTable(SOURCE, HEIGHTS);
    const placeholders = [...ctx.view.dom.children].map(() => document.createElement('div'));
    ctx.view.dom.replaceChildren(...placeholders);
    expect(ctx.view.dom.textContent).toBe('');
    return ctx;
  }

  it('首中末真实行的缩进、相对长度与语义颜色取自模型；短文条纹数等于真实行数且一一对应', () => {
    const { offscreen, snapshot, kernel } = mountOffscreen();
    const samples = required(offscreen.surface).overview(9, snapshot());
    expect(samples).toHaveLength(9);
    expect(shape(samples)).toEqual([
      ['heading', 0, 2],
      ['list', 4, 3], ['list', 8, 3], ['list', 4, 3], // 列表项按嵌套深度缩进，每级 4 列
      ['code', 4, 15], ['code', 0, 19], // 制表符折成 4 列缩进；多空格与行尾空白按原文计算；第 2 行更长
      ['table', 0, 3], ['table', 0, 3],
      ['text', 0, 6],
    ]);
    // 地址：顶层块、块内子块与文档位置（代码第 2 行 = 块内容起点 + 第 2 行的字符偏移）
    // 行起点按模型独立推算：块级行取块内容起点，子块行取子块节点位置，代码行取行首
    const doc = kernel.state.doc;
    const start = (index: number) => blockStart(doc, index) + 1;
    const item0 = doc.child(1).child(0);
    expect(samples.map(sample => sample.address && [sample.address.block, sample.address.sub, sample.address.pos])).toEqual([
      [0, 0, start(0)],
      [1, 0, start(1) + 1], [1, 0, start(1) + 1 + item0.child(0).nodeSize + 1], [1, 1, start(1) + item0.nodeSize + 1],
      [2, 0, start(2)], [2, 1, start(2) + doc.child(2).textContent.indexOf('console')],
      [3, 0, start(3)], [3, 1, start(3) + doc.child(3).child(0).nodeSize],
      [4, 0, start(4)],
    ]);
    const [first, , , , middle, , , , last] = samples;
    expect(first).toMatchObject({ kind: 'heading', indent: 0, cols: 2, revision: kernel.revision });
    expect(middle).toMatchObject({ kind: 'code', indent: 4, cols: 15 });
    expect(samples[5].cols).toBeGreaterThan(required(required(middle).cols));
    expect(last).toMatchObject({ kind: 'text', indent: 0, cols: 6 });
    // 短文条纹数：9 条就是 9 个真实行，按全文次序、不重复、不缺
    const positions = samples.map(sample => sample.address?.pos);
    expect(new Set(positions).size).toBe(9);
    expect(positions).toEqual([...positions].sort((a, b) => required(a) - required(b)));
    expect(samples.every(sample => sample.revision === kernel.revision)).toBe(true);
  });

  it('刻度只认快照：版次变了按新的布局表反查', () => {
    const { offscreen, snapshot, table, scroll } = mountOffscreen();
    // 4 条：两条落在列表（一级、丙）、一条代码第 2 行、一条表格第 2 行
    expect(shape(required(offscreen.surface).overview(4, snapshot()))).toEqual([['list', 4, 3], ['list', 4, 3], ['code', 0, 19], ['table', 0, 3]]);
    const before = snapshot().version;
    table.set(0, 250, 0); // 首块变高：布局表更新
    scroll.height = 1234; // 内容总高变化 → 快照版次递增
    expect(snapshot().version).toBe(before + 1);
    expect(shape(required(offscreen.surface).overview(4, snapshot(table.total())))).toEqual([['heading', 0, 2], ['heading', 0, 2], ['code', 4, 15], ['table', 0, 3]]);
  });

  it('布局表刻度的原点是阅读栏上内边距：首个块之前的留白返回空行', () => {
    const { kernel, scroller, view, rail } = mount('A\n\nB');
    view.dom.style.paddingTop = '60px';
    const { layout, total } = tableLayout([100, 100]);
    const adapter = createPmRailAdapter(scroller, kernel, layout);
    const samples = required(adapter.surface).overview(4, { version: rail.snapshot().version, top: 0, height: 60 + total, viewport: 200 });
    expect(shape(samples)).toEqual([['', 0, 0], ['text', 0, 1], ['text', 0, 1], ['text', 0, 1]]);
    expect(samples[0].address).toBeUndefined();
    expect(samples[1].address).toMatchObject({ block: 0, pos: 1 });
    expect(samples[3].address).toMatchObject({ block: 1, pos: 4 });
  });

  it('文档事务后修订递增，样本随之更新', () => {
    const { offscreen, snapshot, view } = mountTable(SOURCE, HEIGHTS, 0, 'wysiwyg');
    const samples = required(offscreen.surface).overview(9, snapshot());
    view.dispatch(view.state.tr.insertText('!', 2)); // 标题「标题」中间 → 「标!题」
    const next = required(offscreen.surface).overview(9, snapshot());
    expect(next[0]).toMatchObject({ kind: 'heading', cols: 3, revision: 1 });
    expect(next.slice(1).map(sample => sample.cols)).toEqual(samples.slice(1).map(sample => sample.cols));
  });

  it('长代码块有界提取：每块至多 MAX_ROWS_PER_BLOCK 行（等距、首尾行必取）、每行至多 TEXT_LIMIT 字符', () => {
    const lines = Array.from({ length: 600 }, (_, index) => (index === 6 ? 'x'.repeat(2000) : `line ${index}`));
    const source = '```\n' + lines.join('\n') + '\n```\n\n尾';
    const rows = buildRailRows(required(createMarkdownKernel({ mode: 'md', source }).state.doc.firstChild));
    expect(rows).toHaveLength(MAX_ROWS_PER_BLOCK);
    for (const row of rows) {
      expect(row.kind).toBe('code');
      expect(row.text.length).toBeLessThanOrEqual(TEXT_LIMIT);
    }
    expect(rows[0].offset).toBe(0);
    expect(rows[1].text).toBe('line 2'); // 600 行取 400：第 k 行对应原第 floor((k + 0.5) × 1.5) 行
    expect(rows[4].text).toHaveLength(TEXT_LIMIT); // 原第 6 行有 2000 字符
    expect(rows[MAX_ROWS_PER_BLOCK - 1].text).toBe('line 599');
    // 经采样面：超长行封顶满宽，不再随长度增长
    const { offscreen, snapshot } = mountTable(source, [600 * 20, 20]);
    const samples = required(offscreen.surface).overview(MAX_ROWS_PER_BLOCK, snapshot());
    expect(shape(samples).slice(0, 3)).toEqual([['code', 0, 6], ['code', 0, 6], ['code', 0, 6]]);
    expect(samples[4].cols).toBe(TEXT_LIMIT);
    expect(samples[4].indent).toBe(0); // overview 产出必带缩进列（类型上的可选是给采样入口的），几何换算按实际产出断言
    expect(barGeometry({ indent: required(samples[4].indent), cols: required(samples[4].cols) })).toEqual(barGeometry({ indent: 0, cols: 2000 }));
    expect(shape(samples).slice(-1)).toEqual([['text', 0, 1]]);
  });

  it('行摘要以节点为键只提取一次：再采样不重读，未变的节点沿用缓存，只有变更的分支重新提取', () => {
    const { kernel, view, offscreen, snapshot } = mountTable('```\nfoo\n```\n\n```\nbar\n```\n\n尾', [100, 100, 100], 0, 'wysiwyg');
    // 只数第一个代码块（事务前后是同一个节点对象）被读了几次原文
    const stable = required(kernel.state.doc.firstChild);
    const read = required(required(Object.getOwnPropertyDescriptor(Object.getPrototypeOf(stable) as object, 'textContent')).get);
    let reads = 0;
    Object.defineProperty(stable, 'textContent', { configurable: true, get: () => { reads++; return read.call(stable); } });
    expect(shape(required(offscreen.surface).overview(3, snapshot()))).toEqual([['code', 0, 3], ['code', 0, 3], ['text', 0, 1]]);
    expect(reads).toBe(1);
    required(offscreen.surface).overview(3, snapshot());
    expect(reads).toBe(1); // 再采样不重读
    view.dispatch(view.state.tr.insertText('!', 7)); // 第二个代码块 → !bar
    expect(shape(required(offscreen.surface).overview(3, snapshot()))).toEqual([['code', 0, 3], ['code', 0, 4], ['text', 0, 1]]);
    expect(reads).toBe(1); // 未变的代码块沿用缓存；变更的代码块按新节点重新提取（上面第 2 条已变）
  });

  it('布局表由未激活转为激活：快照版次递增，刻度从页面几何切到布局表', () => {
    const { kernel, scroller, view } = mount('# A\n\nB');
    layout([...view.dom.children], 300);
    const { layout: table } = tableLayout([100, 300]);
    const state = { active: false };
    const layoutReader: PmRailLayout = { get isActive() { return state.active; }, blockTop: table.blockTop, blockHeight: table.blockHeight };
    const adapter = createPmRailAdapter(scroller, kernel, layoutReader);
    const snapshot = (height: number) => ({ version: required(adapter.surface).snapshot().version, top: 0, height, viewport: 200 });
    expect(shape(required(adapter.surface).overview(4, snapshot(600)))).toEqual([['heading', 0, 1], ['heading', 0, 1], ['text', 0, 1], ['text', 0, 1]]);
    const before = snapshot(600).version;
    state.active = true;
    expect(snapshot(400).version).toBe(before + 1);
    expect(shape(required(adapter.surface).overview(4, snapshot(400)))).toEqual([['heading', 0, 1], ['text', 0, 1], ['text', 0, 1], ['text', 0, 1]]);
  });
});

const SOURCE = [
  '# 标题一', '', '![图](a.png)', '', '正文一段。', '',
  '```js', 'console.log(1)', '```', '',
  '- 一', '- 二', '', '1. 三', '2. 四', '',
  '| a | b |', '|---|---|', '| 1 | 2 |', '',
  '$$x^2$$', '', '---', '', '> 引用',
].join('\n');

describe('文档节点到结构行的展开（data-model.md §4）', () => {
  it('映射表逐行成立：标题、图片段落、正文、代码分行、列表按项、表格按行、空文本块与其余容器', () => {
    const { kernel } = mount(SOURCE);
    const doc = kernel.state.doc;
    expect(doc.childCount).toBe(10);
    const rows: PmRailRow[][] = [];
    for (let i = 0; i < doc.childCount; i++) rows.push(buildRailRows(doc.child(i)));
    expect(rows.map(block => block.map(row => `${row.kind}:${row.depth}:${row.sub}`).join(' '))).toEqual([
      'heading:0:0', 'image:0:0', 'text:0:0', 'code:0:0',
      'list:1:0 list:1:1', 'list:1:0 list:1:1', // 两个列表各展开到直接子项
      'table:0:0 table:0:1', ':0:0', ':0:0', // 表格两行；公式块与分隔线：空文本短条
      'text:0:0', // 引用：其余容器块各算一条
    ]);
    expect(rows[1][0].text).toBe('[image]'); // 图片段落保留结构标记
    expect(rows[3][0].text).toBe('console.log(1)');
    expect(rows[4].map(row => row.text)).toEqual(['一', '二']);
    expect(rows[6].map(row => row.text)).toEqual(['a b', '1 2']);
    expect(rows[7][0].text).toBe('');
  });

  it('嵌套列表：项内段落一行一级缩进，嵌套项再深一级并沿用所属项的子块序号', () => {
    const { kernel } = mount('- 甲\n\n  - 乙\n\n    1. 丙\n\n- 丁');
    const rows = buildRailRows(required(kernel.state.doc.firstChild));
    expect(rows.map(row => [row.kind, row.depth, row.sub, row.text])).toEqual([
      ['list', 1, 0, '甲'], ['list', 2, 0, '乙'], ['list', 3, 0, '丙'], ['list', 1, 1, '丁'],
    ]);
  });
});

describe('快照与版本键', () => {
  it('文档对象、内容总高、可视宽任一变化才递增；仅滚动与只改选区的事务不递增（V1）', () => {
    const { rail, scroll, view } = mount('# A\n\nB', 'wysiwyg');
    const first = rail.snapshot().version;
    scroll.top = 120;
    expect(rail.snapshot().version).toBe(first);
    expect(rail.snapshot().top).toBe(120);
    scroll.height = 1400;
    expect(rail.snapshot().version).toBe(first + 1);
    scroll.width = 600;
    expect(rail.snapshot().version).toBe(first + 2);
    scroll.top = 0;
    view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, 4))); // 落在正文段落之内
    expect(rail.snapshot().version).toBe(first + 2);
    view.dispatch(view.state.tr.insertText('x', 4));
    expect(rail.snapshot().version).toBe(first + 3);
  });
});

describe('结构采样（整篇呈现：页面几何刻度）', () => {
  it('按排版高度二分：命中的块与采样高度一致，长度等于 count，每个块至多读一次几何（V3）', () => {
    const { rail, view, kernel } = mount('# A\n\nB\n\nC\n\nD');
    const blocks = [...view.dom.children] as HTMLElement[];
    expect(blocks).toHaveLength(4);
    const reads = layout(blocks, 250);
    const samples = rail.overview(8, rail.snapshot());
    expect(samples).toHaveLength(8);
    expect(shape(samples)).toEqual([['heading', 0, 1], ['heading', 0, 1], ['text', 0, 1], ['text', 0, 1], ['text', 0, 1], ['text', 0, 1], ['text', 0, 1], ['text', 0, 1]]);
    expect(samples.map(sample => sample.address?.block)).toEqual([0, 0, 1, 1, 2, 2, 3, 3]);
    expect(samples[0].address).toMatchObject({ block: 0, sub: 0, pos: blockStart(kernel.state.doc, 0) + 1 });
    for (const read of reads) expect(read.mock.calls.length).toBeLessThanOrEqual(1);
  });

  it('采样点落在首个块之前的留白时返回空行', () => {
    const { rail, view, scroll } = mount('A');
    layout([...view.dom.children], 100, 400); // 正文从 400px 才开始（顶部留白）
    scroll.height = 500;
    const samples = rail.overview(4, rail.snapshot());
    expect(shape(samples)).toEqual([['', 0, 0], ['', 0, 0], ['', 0, 0], ['text', 0, 1]]);
    expect(samples.slice(0, 3).every(sample => sample.address === undefined)).toBe(true);
  });

  it('图片条目固定为结构标记 [image]，空文本块返回空行', () => {
    const { rail, view } = mount('![图](a.png)\n\n$$x^2$$');
    layout([...view.dom.children], 500);
    const samples = rail.overview(2, rail.snapshot());
    expect(samples[0]).toMatchObject({ indent: 0, cols: 7, kind: 'image', address: { block: 0, sub: 0, pos: 1 } });
    expect(samples[1]).toMatchObject({ indent: 0, cols: 0, address: { block: 1, sub: 0, pos: 4 } });
    expect(samples[1].kind ?? '').toBe('');
  });

  it('列表项的采样带一级缩进（每级 4 列）：条纹起点反映缩进层级（FR-004）', () => {
    const { rail, view, scroll } = mount('- 一\n- 二\n\n正文');
    const [list, paragraph] = view.dom.children;
    layout([list, paragraph], 100); // 列表（两项各 50px）与段落各 100px
    scroll.height = 200;
    const samples = rail.overview(4, rail.snapshot());
    expect(shape(samples)).toEqual([['list', 4, 1], ['list', 4, 1], ['text', 0, 2], ['text', 0, 2]]);
    expect(samples[0].address).toMatchObject({ block: 0, sub: 0 });
    expect(samples[1].address).toMatchObject({ block: 0, sub: 1 });
  });

  it('长段落有界提取：内容列数封顶在提取上限，条纹封顶满宽', () => {
    const { rail, view } = mount('abcdefghij'.repeat(30)); // 300 字符，只提取前 240
    layout([...view.dom.children], 1000);
    const [sample] = rail.overview(1, rail.snapshot());
    expect(sample.cols).toBe(TEXT_LIMIT);
    expect(sample.indent).toBe(0); // overview 产出必带缩进列，几何换算按实际产出断言
    expect(barGeometry({ indent: required(sample.indent), cols: required(sample.cols) })).toEqual(barGeometry({ indent: 0, cols: 2000 }));
  });

  it('摘要只取自文档模型：页面文字改了不变，文档事务后才更新', () => {
    const { rail, view, scroll } = mount('# A\n\nBBBB', 'wysiwyg');
    layout([...view.dom.children], 100);
    scroll.height = 200;
    expect(shape(rail.overview(2, rail.snapshot()))).toEqual([['heading', 0, 1], ['text', 0, 4]]);
    // 只改页面文字、不动文档：换版本后采样不变
    (view.dom.children[1] as HTMLElement).textContent = 'CHANGED';
    scroll.height = 300;
    expect(shape(rail.overview(3, rail.snapshot()))).toEqual([['heading', 0, 1], ['text', 0, 4], ['text', 0, 4]]);
    view.dispatch(view.state.tr.insertText('X', 8));
    expect(shape(rail.overview(3, rail.snapshot()))).toEqual([['heading', 0, 1], ['text', 0, 5], ['text', 0, 5]]);
  });

  it('调用过程不写页面（V2）', () => {
    const { rail, view, host } = mount('# A\n\nB\n\nC');
    layout([...view.dom.children], 100);
    const observer = new MutationObserver(() => {});
    observer.observe(host, { subtree: true, childList: true, attributes: true, characterData: true });
    try {
      rail.snapshot();
      rail.overview(5, rail.snapshot());
      expect(observer.takeRecords()).toHaveLength(0);
    } finally { observer.disconnect(); }
  });

  it('探测不到首个顶层块时没有刻度，采样全部返回空行且不报错', () => {
    const { rail, view, scroll } = mount('# A\n\nB');
    layout([...view.dom.children], 100);
    expect(rail.overview(3, rail.snapshot()).some(sample => sample.cols)).toBe(true);
    vi.spyOn(view, 'nodeDOM').mockReturnValue(null);
    scroll.height = 900; // 换版本，迫使重建刻度
    const samples = rail.overview(3, rail.snapshot());
    expect(samples).toHaveLength(3);
    expect(samples.every(sample => sample.indent === 0 && sample.cols === 0 && sample.address === undefined)).toBe(true);
  });
});

describe('适配器字段与定位', () => {
  it('scrollTop / scrollHeight / clientHeight / scrollTo 取滚动容器的同名属性；totalLines 恒为 1，lineText 恒为 undefined', () => {
    const { adapter, scroller, view, scroll } = mount('# A');
    expect(required(adapter.surface).element).toBe(scroller);
    expect(adapter.scrollTop()).toBe(0);
    expect(adapter.scrollHeight()).toBe(1000);
    expect(adapter.clientHeight()).toBe(200);
    expect(adapter.totalLines()).toBe(1);
    expect(adapter.lineText(1)).toBeUndefined();
    expect(required(adapter.contentElement)()).toBe(view.dom);
    scroll.top = 40;
    expect(adapter.scrollTop()).toBe(40);
  });

  it('scrollTo 先登记用户意图滚动，再写滚动位置，且不为负（V4）', () => {
    const { adapter, scroller, scroll } = mount('# A');
    let marked = false;
    userScroll.markUserScroll.mockImplementation(() => { marked = true; });
    Object.defineProperty(scroller, 'scrollTop', {
      get: () => scroll.top,
      set: (value: number) => { expect(marked, '登记必须先于写 scrollTop').toBe(true); scroll.top = value; },
      configurable: true,
    });
    adapter.scrollTo(-50);
    expect(scroll.top).toBe(0);
    adapter.scrollTo(300);
    expect(scroll.top).toBe(300);
    expect(userScroll.markUserScroll).toHaveBeenCalledWith(scroller);
  });

  it('MarkdownSurface.railAdapter：已销毁或内核未挂载时返回 null，否则委托适配器', () => {
    const { surface, scroller, kernel } = mount('# A');
    const adapter = surface.railAdapter();
    expect(adapter?.surface?.element).toBe(scroller);
    expect(surface.railAdapter()).toBe(adapter); // 同一个适配器，原地切换形态不必重新占有
    kernel.unmount();
    expect(surface.railAdapter()).toBeNull();
    surface.destroy();
    expect(surface.railAdapter()).toBeNull();
  });
});

describe('独立工厂', () => {
  it('createPmRailAdapter 直接由滚动容器与内核构造，内核未挂载时采样为空行', () => {
    const kernel = createMarkdownKernel({ mode: 'md', source: 'A' });
    kernels.push(kernel);
    const scroller = document.createElement('div');
    const adapter = createPmRailAdapter(scroller, kernel);
    expect(required(adapter.surface).overview(2, { version: 0, top: 0, height: 100, viewport: 100 })).toEqual([{ indent: 0, cols: 0 }, { indent: 0, cols: 0 }]);
  });
});

// 010 US2 T020：按比例定位（contracts/navigation.md「点击、拖动与迟到的排版」第 1、2 步）。
// 组件把当前快照与 [0,1] 比例交给 scrollToRatio；适配器用绘制时的刻度反查模型地址，交给窗口控制器同步落位（窗口的替身记下落点）。
describe('按比例定位（scrollToRatio）', () => {
  /** 顶层块：标题 1 行、代码 3 行、列表 2 项、正文 1 行；各块高度（px） */
  const SOURCE = ['# 标题', '', '```', 'a', 'b', 'c', '```', '', '- 甲', '- 乙', '', '正文'].join('\n');
  const HEIGHTS = [100, 300, 200, 100]; // 总高 700：标题 0–100、代码 100–400、列表 400–600、正文 600–700

  /** 布局表刻度 + 记下落点的窗口替身；快照版次取自同一个适配器。 */
  function mountNavigable(source = SOURCE, heights = HEIGHTS, gap = 0) {
    const ctx = mount(source);
    const { table, layout } = tableLayout(heights, gap);
    const revealAddress = vi.fn<(target: PmRailTarget) => void>();
    const adapter = createPmRailAdapter(ctx.scroller, ctx.kernel, { ...layout, revealAddress });
    const snapshot = (height = table.total()): ScrollLayoutSnapshot => ({ ...required(adapter.surface).snapshot(), top: 0, height, viewport: 200 });
    return { ...ctx, table, adapter, revealAddress, snapshot };
  }
  /** 第 index 个顶层块内容起点的文档位置 */
  const contentStart = (kernel: MarkdownKernel, index: number): number => blockStart(kernel.state.doc, index) + 1;

  it('比例 × 快照高度 → 块序号与块内比例 → 子块行地址与块内偏移，一次交给窗口同步落位；落位前先登记用户意图', () => {
    const { adapter, revealAddress, snapshot, kernel, scroller } = mountNavigable();
    const code = kernel.state.doc.child(1).textContent; // 'a\nb\nc'
    const item = kernel.state.doc.child(2).child(0);
    let marked = false;
    Object.defineProperty(scroller, 'scrollTop', { get: () => 0, set: () => { expect(marked, '登记必须先于落位').toBe(true); }, configurable: true });
    userScroll.markUserScroll.mockImplementation(() => { marked = true; });
    /** 最后一次落点：块序号与文档位置精确相等，块内偏移按像素（浮点误差以内）。
     *  落到「文末」哨兵时显式失败：它没有块地址，后续的 offset 断言无从谈起。 */
    const lastTarget = (): Exclude<PmRailTarget, 'end'> => {
      const target = required(revealAddress.mock.lastCall)[0];
      if (target === 'end') expect.unreachable('落点不应是文末哨兵');
      return target;
    };
    // 0.5 → y = 350：代码块（100–400）内 250/300 → 第 3 行 c（行首偏移 4）；块内偏移 250px
    required(required(adapter.surface).scrollToRatio)(0.5, snapshot());
    expect(lastTarget()).toMatchObject({ index: 1, position: contentStart(kernel, 1) + code.indexOf('c') });
    expect(lastTarget().offset).toBeCloseTo(250, 6);
    // 列表（400–600）：y = 450 → 第 1 项；y = 550 → 第 2 项（列表项按比例近似，地址取项的内容起点）
    required(required(adapter.surface).scrollToRatio)(450 / 700, snapshot());
    expect(lastTarget()).toMatchObject({ index: 2, position: contentStart(kernel, 2) + 1 });
    expect(lastTarget().offset).toBeCloseTo(50, 6);
    required(required(adapter.surface).scrollToRatio)(550 / 700, snapshot());
    expect(lastTarget()).toMatchObject({ index: 2, position: contentStart(kernel, 2) + item.nodeSize + 1 });
    expect(lastTarget().offset).toBeCloseTo(150, 6);
    // 正文（600–700）：y = 650
    required(required(adapter.surface).scrollToRatio)(650 / 700, snapshot());
    expect(lastTarget()).toMatchObject({ index: 3, position: contentStart(kernel, 3) });
    expect(lastTarget().offset).toBeCloseTo(50, 6);
    expect(revealAddress).toHaveBeenCalledTimes(4);
    expect(marked).toBe(true);
  });

  it('块间空隙归下一块：比例落在上一块底边之后的空隙里，落点是下一块的顶边', () => {
    const { adapter, revealAddress, snapshot, kernel } = mountNavigable(SOURCE, HEIGHTS, 20); // 槽高 = 块高 + 20
    // y = 110：标题（0–100）之后的空隙 → 代码块（120 起）顶边
    required(required(adapter.surface).scrollToRatio)(110 / snapshot().height, snapshot());
    expect(required(revealAddress.mock.lastCall)[0]).toEqual({ index: 1, position: contentStart(kernel, 1), offset: 0 });
  });

  it('触到底边：比例 1 交给窗口文末（贴底保持）；拖出边界钳位——超过 1 同样到文末，负比例到文首，非数不落位', () => {
    const { adapter, revealAddress, snapshot, kernel } = mountNavigable();
    required(required(adapter.surface).scrollToRatio)(1, snapshot());
    required(required(adapter.surface).scrollToRatio)(1.75, snapshot());
    expect(revealAddress.mock.calls.map(call => call[0])).toEqual(['end', 'end']);
    required(required(adapter.surface).scrollToRatio)(-0.5, snapshot());
    expect(required(revealAddress.mock.lastCall)[0]).toEqual({ index: 0, position: contentStart(kernel, 0), offset: 0 });
    required(required(adapter.surface).scrollToRatio)(Number.NaN, snapshot());
    expect(revealAddress).toHaveBeenCalledTimes(3);
  });

  it('按像素滚到可滚动范围的最底：交给窗口呈现文末并贴底（窗口外的高度是估的，按像素落底会离文末差出估算误差）；没到底照旧按像素滚动', () => {
    const { adapter, revealAddress, scroll } = mountNavigable();
    const extent = 1000 - 200; // 滚动容器替身：总高 1000、视口 200
    adapter.scrollTo(extent - 1);
    expect(scroll.top).toBe(extent - 1);
    adapter.scrollTo(extent); // 滚动条拇指拖到轨道末端
    expect(revealAddress.mock.calls.map(call => call[0])).toEqual(['end']);
    adapter.scrollTo(extent + 500); // 滚轮越过了文末
    expect(revealAddress.mock.calls.map(call => call[0])).toEqual(['end', 'end']);
    expect(scroll.top).toBe(extent - 1); // 贴底由窗口控制器落位，这里不再写滚动位置
    expect(userScroll.markUserScroll).toHaveBeenCalledTimes(3);
    // 窗口没接管（整篇呈现）：没有贴底可交，照旧按像素写滚动位置
    const ctx = mount('# A');
    const reveal = vi.fn<(target: PmRailTarget) => void>();
    const plain = createPmRailAdapter(ctx.scroller, ctx.kernel, { isActive: false, blockTop: () => 0, blockHeight: () => 0, revealAddress: reveal });
    plain.scrollTo(800);
    expect(ctx.scroll.top).toBe(800);
    expect(reveal).not.toHaveBeenCalled();
  });

  it('版次变了按当前快照重新映射：地图按旧刻度画过，跳转当刻布局表已变，落点按新表算', () => {
    const { adapter, revealAddress, snapshot, table, scroll, kernel } = mountNavigable();
    const drawn = snapshot();
    expect(shape(required(adapter.surface).overview(4, drawn))).toEqual([['heading', 0, 2], ['code', 0, 1], ['list', 4, 1], ['text', 0, 2]]);
    table.set(0, 300, 0); // 首块变高：布局表更新
    scroll.height = 1234; // 内容总高变化 → 快照版次递增
    const current = snapshot(900); // 新总高 300 + 300 + 200 + 100
    expect(current.version).toBe(drawn.version + 1);
    // 新刻度：y = 450 落在代码块（300–600）内 150/300 = 0.5 → 第 2 行 b、偏移 150；旧刻度会落到代码块底边之外（第 3 行、偏移 300）
    required(required(adapter.surface).scrollToRatio)(0.5, current);
    expect(required(revealAddress.mock.lastCall)[0]).toEqual({ index: 1, position: contentStart(kernel, 1) + 2, offset: 150 });
  });

  it('排版代次进版本键：文档与总高都没变，窗口控制器重排之后快照版次递增（条纹、落点随之失效）', () => {
    const { kernel, scroller } = mount('# A\n\nB');
    const { layout } = tableLayout([100, 100]);
    const state = { epoch: 0 };
    const adapter = createPmRailAdapter(scroller, kernel, { ...layout, get layoutEpoch() { return state.epoch; } });
    const before = required(adapter.surface).snapshot().version;
    expect(required(adapter.surface).snapshot().version).toBe(before); // 只读一次不递增
    state.epoch = 1;
    expect(required(adapter.surface).snapshot().version).toBe(before + 1);
  });

  it('窗口没接管（短文整篇呈现）时按像素自然滚动到比例位置，到底边滚到可滚动范围的最底，同样钳位并先登记用户意图', () => {
    const { rail, scroller, scroll } = mount('# A\n\nB');
    expect(rail.scrollToRatio).toBeTypeOf('function');
    let marked = false;
    userScroll.markUserScroll.mockImplementation(() => { marked = true; });
    Object.defineProperty(scroller, 'scrollTop', { get: () => scroll.top, set: (value: number) => { expect(marked, '登记必须先于写 scrollTop').toBe(true); scroll.top = value; }, configurable: true });
    const snapshot: ScrollLayoutSnapshot = { ...rail.snapshot(), top: 0, height: 1000, viewport: 200 };
    required(rail.scrollToRatio)(0.5, snapshot);
    expect(scroll.top).toBe(500);
    required(rail.scrollToRatio)(1, snapshot);
    required(rail.scrollToRatio)(1.2, snapshot);
    expect(scroll.top).toBe(800); // 1000 − 200：可滚动范围的最底
    required(rail.scrollToRatio)(-1, snapshot);
    expect(scroll.top).toBe(0);
    expect(userScroll.markUserScroll).toHaveBeenCalledWith(scroller);
  });
});
