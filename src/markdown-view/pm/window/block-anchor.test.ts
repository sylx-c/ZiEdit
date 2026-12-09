// @vitest-environment jsdom
// 窗口化文档的阅读位置锚（009 A 阶段）：按顶层块序号表达，与标题桥互换。
import { describe, expect, it } from 'vitest';
import { anchorAtBlockPosition, blockPosition, blockPositionForLine } from './block-anchor';
import { captureProseAnchor, proseAnchorTop } from '../../../common/prose-anchor';

const blocks = [0, 10, 30];

describe('块地址与块序号坐标', () => {
  it('块内偏移折成块高的一部分，夹在本块之内；量不到高度的块落在块首', () => {
    expect(blockPosition({ index: 5, offset: 10, height: 40 })).toBe(5.25);
    expect(blockPosition({ index: 5, offset: 999, height: 40 })).toBe(5.999);
    expect(blockPosition({ index: 5, offset: 30, height: 0 })).toBe(5);
    expect(blockPosition(null)).toBeNull();
  });
});

describe('块序号坐标 ↔ 语义锚', () => {
  it('落在哪个标题区块、区块内按块序号比例', () => {
    expect(anchorAtBlockPosition(20, 60, blocks, 0.3)).toEqual({ heading: 1, fraction: 0.5, ratio: 0.3 });
  });

  it('首个标题之前是「标题 −1」；没有标题时只留整体比例', () => {
    expect(anchorAtBlockPosition(2, 60, [10, 30], 0.1)).toEqual({ heading: -1, fraction: 0, ratio: 0.1 });
    expect(anchorAtBlockPosition(2, 60, [], 0.1)).toEqual({ heading: -1, fraction: 0, ratio: 0.1 });
  });

  it('与像素口径的锚结构相同：标题区块内的比例、整体比例都在 0–1', () => {
    const ratio = 0.42;
    expect(anchorAtBlockPosition(35.5, 60, blocks, ratio)).toEqual({ heading: 2, fraction: 5.5 / 30, ratio });
    // 整篇呈现的同一位置：末个标题的区块延伸到可滚动终点（60），30–60 里的 35.5
    expect(captureProseAnchor(35.5, [0, 10, 30], 60)).toEqual({ heading: 2, fraction: 5.5 / 30, ratio: 35.5 / 60 });
    expect(proseAnchorTop({ heading: 2, fraction: 5.5 / 30, ratio: 0 }, [0, 10, 30], 60)).toBeCloseTo(35.5, 10);
  });
});

describe('源码行 ↔ 块序号坐标（标题桥）', () => {
  const source = [{ line: 1 }, { line: 41 }, { line: 161 }];
  const headingBlocks = [0, 10, 40], count = 100, lines = 400;

  it('先按源码行折到标题区块内，再按块序号摊到该区块', () => {
    expect(blockPositionForLine(1, source, headingBlocks, count, lines)).toBe(0);
    expect(blockPositionForLine(21, source, headingBlocks, count, lines)).toBe(5);
    expect(blockPositionForLine(41, source, headingBlocks, count, lines)).toBe(10);
    expect(blockPositionForLine(161, source, headingBlocks, count, lines)).toBe(40);
    // 末个标题的区块延伸到文档末：源码行到 401、块到 100
    expect(blockPositionForLine(300, source, headingBlocks, count, lines)).toBeCloseTo(40 + (139 / 240) * 60, 10);
  });

  it('没有标题时按整体比例；首行落在第 0 块', () => {
    expect(blockPositionForLine(1, [], [], count, lines)).toBe(0);
    expect(blockPositionForLine(201, [], [], count, lines)).toBeCloseTo((200 / 399) * 99, 10);
    expect(blockPositionForLine(400, [], [], count, lines)).toBe(99);
  });
});
