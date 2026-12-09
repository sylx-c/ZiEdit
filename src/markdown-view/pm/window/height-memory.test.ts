// @vitest-environment jsdom
// 视口窗口的高度记忆（009 A 阶段）：块身份、按类型估算、实测优先与 LRU 淘汰。
// 窗口外的块不在页面里，它该占多高全靠这里——估得离谱只影响滚动条比例与落点预估（落点由控制器呈现后实测校正），
// 但「同一内容必须认得出自己量过的高度」「排版环境一变旧读数必须作废」是不能错的。
import { describe, expect, it } from 'vitest';
import type { Mark } from 'prosemirror-model';
import { markdownSchema as schema } from '../schema';
import {
  DEFAULT_LAYOUT, HEIGHT_MEMORY_ENTRIES, HeightMemory, blockKey, blockMarginsEm, collapsedGapPx, estimateBlockHeight, noteRenderedKindHeight,
  renderedKindHeight, textWidthEm, type LayoutContext,
} from './height-memory';

const paragraph = (text: string, marks: Array<Mark> = []) => (text ? schema.nodes.paragraph.create(null, [schema.text(text, marks)]) : schema.nodes.paragraph.create());
const layout = (contentWidthPx: number, fontSizePx = 10): LayoutContext => ({ fontSizePx, lineHeight: 1.7, contentWidthPx });

describe('字符宽度估算', () => {
  it('拉丁与数字按 0.55em，中日韩按 1em，emoji（代理对）按一个字符计', () => {
    expect(textWidthEm('abc')).toBeCloseTo(1.65, 10);
    expect(textWidthEm('中文')).toBe(2);
    expect(textWidthEm('😀')).toBe(1.25);
    expect(textWidthEm('')).toBe(0);
  });
});

describe('块身份（data-model.md HeightMemory.key）', () => {
  it('同类型同内容同属性 → 同一身份；内容、属性、行内标记任一不同 → 不同身份', () => {
    expect(blockKey(paragraph('同一段'))).toBe(blockKey(paragraph('同一段')));
    expect(blockKey(paragraph('甲'))).not.toBe(blockKey(paragraph('乙')));
    const h2 = schema.nodes.heading.create({ level: 2 }, [schema.text('标题')]), h3 = schema.nodes.heading.create({ level: 3 }, [schema.text('标题')]);
    expect(blockKey(h2)).not.toBe(blockKey(h3));
    expect(blockKey(paragraph('粗体', [schema.marks.strong.create()]))).not.toBe(blockKey(paragraph('粗体')));
    expect(blockKey(schema.nodes.code_block.create({ lang: 'js' }, [schema.text('x = 1')]))).not.toBe(blockKey(schema.nodes.code_block.create({ lang: 'ts' }, [schema.text('x = 1')])));
  });

  it('不含屏幕位置：同一段落在文档的不同序号上，身份不变；类型参与身份', () => {
    const a = paragraph('甲'), b = paragraph('乙');
    const first = schema.nodes.doc.create(null, [a, b]), second = schema.nodes.doc.create(null, [b, a]);
    expect(blockKey(first.child(1))).toBe(blockKey(second.child(0)));
    expect(blockKey(paragraph('标题'))).not.toBe(blockKey(schema.nodes.heading.create({ level: 1 }, [schema.text('标题')])));
  });
});

describe('按类型估算高度（data-model.md HeightMemory.estimated）', () => {
  it('段落按栏宽折行；硬换行另起一行', () => {
    const wide = layout(1000);
    expect(estimateBlockHeight(paragraph('hello world'), wide)).toBeCloseTo(17, 10);
    expect(estimateBlockHeight(paragraph('a'.repeat(40)), layout(200))).toBeCloseTo(34, 10); // 22em ÷ 20em = 2 行
    expect(estimateBlockHeight(schema.nodes.paragraph.create(null, [schema.text('ab'), schema.nodes.hard_break.create(), schema.text('cd')]), wide)).toBeCloseTo(34, 10);
  });

  it('代码按行数（正文号派生整像素行高 + 上下内边距 28 + 底栏 24）；公式按源码行数（1.6em）', () => {
    const code = (text: string) => schema.nodes.code_block.create({ lang: 'js' }, text ? [schema.text(text)] : []);
    const standard = layout(1000, 15); // 产品默认正文 15px → 整像素行高 21px
    expect(estimateBlockHeight(code('a\nb\nc'), standard)).toBeCloseTo(3 * 21 + 28 + 24, 10);
    expect(estimateBlockHeight(code(''), standard)).toBe(21 + 28 + 24);
    expect(estimateBlockHeight(schema.nodes.math_block.create({ source: 'a\nb' }), layout(1000))).toBeCloseTo(32, 10);
  });

  it('图表：同类量到过出图高度就按它估（与加载态占位同一把尺），没有样本按源码行数 × 1.6em；非正数样本不记', () => {
    const diagram = (source: string) => schema.nodes.mermaid_block.create({ source });
    const context = layout(1000);
    expect(renderedKindHeight('mermaid')).toBeUndefined();
    expect(estimateBlockHeight(diagram('flowchart TD\nA-->B\nB-->C'), context)).toBeCloseTo(3 * 10 * 1.6, 10);
    noteRenderedKindHeight('mermaid', 0); noteRenderedKindHeight('mermaid', Number.NaN);
    expect(estimateBlockHeight(diagram('flowchart TD\nA-->B\nB-->C'), context)).toBeCloseTo(48, 10);
    // 第一张出图的图表成为同类没呈现过的块的估算；之后是滑动平均
    noteRenderedKindHeight('mermaid', 1300);
    expect(estimateBlockHeight(diagram('sequenceDiagram\nA->>B: hi'), context)).toBeCloseTo(1300, 10);
    noteRenderedKindHeight('mermaid', 500);
    expect(estimateBlockHeight(diagram('x'), context)).toBeCloseTo(1300 * 0.8 + 500 * 0.2, 10);
  });

  it('表格按行列：每行取最高的格；图片按宽高比缩到栏宽以内', () => {
    const cell = () => schema.nodes.table_cell.create(null, paragraph('a'));
    const row = () => schema.nodes.table_row.create(null, [cell(), cell()]);
    const node = schema.nodes.table.create(null, [row(), row(), row()]);
    expect(estimateBlockHeight(node, layout(1000))).toBeCloseTo(3 * (1 * 10 * 1.7 + 14), 10);
    const image = (width: string, height: string) => schema.nodes.paragraph.create(null, [schema.nodes.image.create({ src: 'a.png', alt: '', width, height })]);
    expect(estimateBlockHeight(image('200', '100'), layout(100))).toBeCloseTo(50, 10);
    expect(estimateBlockHeight(image('40', '20'), layout(100))).toBeCloseTo(20, 10);
    // 没有宽高属性：估不出，按一行文字计，等实测
    expect(estimateBlockHeight(image('', ''), layout(100))).toBeCloseTo(17, 10);
  });

  it('标题按级别放大、行高 1.3；默认排版环境是 15px / 1.7 / 704px', () => {
    expect(DEFAULT_LAYOUT).toEqual({ fontSizePx: 15, lineHeight: 1.7, contentWidthPx: 704 });
    expect(estimateBlockHeight(schema.nodes.heading.create({ level: 1 }, [schema.text('T')]), layout(1000))).toBeCloseTo(26, 10);
    expect(estimateBlockHeight(schema.nodes.heading.create({ level: 6 }, [schema.text('T')]), layout(1000))).toBeCloseTo(12.35, 10);
  });
});

describe('高度记忆（data-model.md HeightMemory）', () => {
  it('实测优先于估算；读过的条目算最近使用', () => {
    const memory = new HeightMemory(2), node = paragraph('一段足够长的正文，用来让估算高度与实测高度明显不同。'.repeat(3));
    const key = blockKey(node), estimated = estimateBlockHeight(node);
    expect(memory.height(node)).toBe(estimated);
    memory.remember(key, 999);
    expect(memory.height(node)).toBe(999);
    memory.remember(blockKey(paragraph('乙')), 10);
    memory.get(key); // 甲被重新读了一次：乙成了最久未用
    memory.remember(blockKey(paragraph('丙')), 20);
    expect(memory.get(blockKey(paragraph('乙')))).toBeUndefined();
    expect(memory.get(key)).toBe(999);
  });

  it('默认上限 2,048 条；排版环境变了实测值整体作废', () => {
    expect(HEIGHT_MEMORY_ENTRIES).toBe(2048);
    expect(new HeightMemory().size).toBe(0);
    const memory = new HeightMemory(), node = paragraph('正文'), key = blockKey(node);
    memory.remember(key, 480);
    memory.invalidate();
    expect(memory.has(key)).toBe(false);
    expect(memory.height(node)).toBe(estimateBlockHeight(node));
  });

  it('非有限或负的读数不记——那是没排版的元素，不是高度；上限必须是正数', () => {
    const memory = new HeightMemory(), key = blockKey(paragraph('x'));
    memory.remember(key, 30);
    for (const bad of [NaN, Infinity, -1]) memory.remember(key, bad);
    expect(memory.get(key)).toBe(30);
    expect(memory.size).toBe(1);
    expect(() => new HeightMemory(0)).toThrow();
  });
});

describe('块之间的间隙', () => {
  it('相邻块的外边距折叠取较大者；类型外边距表与样式阶梯一致，未知类型按段落计', () => {
    expect(collapsedGapPx(9, 21)).toBe(21);
    expect(collapsedGapPx(14, 9)).toBe(14);
    expect(blockMarginsEm('paragraph')).toEqual([0.6, 0.6]);
    expect(blockMarginsEm('heading')).toEqual([1.4, 0.6]);
    expect(blockMarginsEm('list_item')).toEqual([0.2, 0.2]);
    expect(blockMarginsEm('never-seen-type')).toEqual(blockMarginsEm('paragraph'));
  });
});
