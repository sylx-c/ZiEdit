import { describe, expect, it } from 'vitest';
import { ROW_H, advanceUnits, layoutBlocks, pageWindow, toViewBlocks, unifiedRowCount, unifiedRowAt, unifiedRows, wrappedLines, type ViewBlock } from '../src/compare-view/layout';
import type { CmpBlock } from '../src/common/ipc';

const blk = (partial: Partial<CmpBlock> & Pick<CmpBlock, 'kind'>): ViewBlock => ({
  aStart: 1, aEnd: 1, bStart: 1, bEnd: 1, ...partial,
});

describe('007 对比布局纯函数', () => {
  it('不传选项时输出与现状一致，不带折行字段', () => {
    const blocks = toViewBlocks([
      { kind: 'equal', aStart: 1, aEnd: 5, bStart: 1, bEnd: 5 },
      { kind: 'replace', aStart: 6, aEnd: 6, bStart: 6, bEnd: 6 },
    ]);
    const got = layoutBlocks(blocks, true, new Set());
    expect(got.map(d => ({ top: d.top, height: d.height, rows: d.rows }))).toEqual([
      { top: 0, height: 24, rows: 1 },
      { top: 24, height: ROW_H, rows: 1 },
    ]);
    expect(got[1].rowTops).toBeUndefined();
  });

  it('折行按前进宽度计算，栏宽不大于 0 时不折', () => {
    expect(wrappedLines(600, 4)).toBe(2);
    expect(wrappedLines(100, 0)).toBe(1);
    expect(advanceUnits('ab')).toBe(120);
    expect(advanceUnits('中')).toBe(100);
  });

  it('统一视图把替换块的 A 行放在 B 行上面', () => {
    const block = blk({ kind: 'replace', aStart: 3, aEnd: 4, bStart: 8, bEnd: 8 });
    expect(unifiedRows(block)).toEqual([
      { side: 'a', no: 3, pair: 0 },
      { side: 'b', no: 8, pair: 0 },
      { side: 'a', no: 4, pair: 1 },
    ]);
    const got = layoutBlocks([block], false, new Set(), ROW_H, 24, {
      mode: 'unified', wrap: false, paneEm: 40,
      widths: () => ({ aw: [100, 100], bw: [100] }),
    });
    expect(got[0].rows).toBe(3);
    expect(got[0].lineCounts).toEqual([1, 1, 1]);
  });

  it('实测高度覆盖估算，全部展开时不再折叠相等块', () => {
    const equal = blk({ kind: 'equal', aStart: 1, aEnd: 6, bStart: 1, bEnd: 6 });
    const folded = layoutBlocks([equal], true, new Set());
    expect(folded[0].rows).toBe(1);
    const opened = layoutBlocks([equal], true, new Set(), ROW_H, 24, {
      mode: 'side', wrap: false, paneEm: 40, widths: () => null, expandAll: true,
      overrides: () => 48,
    });
    expect(opened[0].rows).toBe(6);
    expect(opened[0].rowHs).toEqual([48, 48, 48, 48, 48, 48]);
  });

  it('统一视图按下标取行与整份行表逐行一致（替换两侧不等长、单侧为空、删除、插入）', () => {
    const cases = [
      blk({ kind: 'replace', aStart: 3, aEnd: 9, bStart: 20, bEnd: 23 }),
      blk({ kind: 'replace', aStart: 3, aEnd: 4, bStart: 20, bEnd: 30 }),
      blk({ kind: 'replace', aStart: 0, aEnd: 0, bStart: 20, bEnd: 22 }),
      blk({ kind: 'delete', aStart: 5, aEnd: 8, bStart: 0, bEnd: 0 }),
      blk({ kind: 'insert', aStart: 0, aEnd: 0, bStart: 5, bEnd: 8 }),
    ];
    for (const block of cases) {
      const table = unifiedRows(block);
      expect(table.length).toBe(unifiedRowCount(block));
      expect(table.map((_row, index) => unifiedRowAt(block, index))).toEqual(table);
      expect(unifiedRowAt(block, table.length)).toBeNull();
    }
  });

  it('大块按页取行：等高行与变高行都只给出覆盖视口的整页，不越界、不给空页', () => {
    const big = blk({ kind: 'replace', aStart: 1, aEnd: 1005, bStart: 1, bEnd: 1005 });
    const flat = { blk: big, idx: 0, top: 1000, height: 1005 * ROW_H, rows: 1005 };
    // 视口在块前：从第一页起
    expect(pageWindow(flat, 0, 800, ROW_H)).toEqual([0, 200]);
    // 看到第 450–490 行：只给第 3 页
    expect(pageWindow(flat, 1000 + 450 * ROW_H, 800, ROW_H)).toEqual([400, 200]);
    // 视口跨页（第 390–430 行）：两页一起给
    expect(pageWindow(flat, 1000 + 390 * ROW_H, 800, ROW_H)).toEqual([200, 400]);
    // 文末最后半页；视口落在块的下边界时同样是这一页
    expect(pageWindow(flat, 1000 + 1002 * ROW_H, 800, ROW_H)).toEqual([1000, 5]);
    expect(pageWindow(flat, 1000 + 1005 * ROW_H, 800, ROW_H)).toEqual([1000, 5]);
    // 变高行（前 10 行各占两行高）：按前缀和找到同一页
    const [tall] = layoutBlocks([big], true, new Set(), ROW_H, 24, {
      mode: 'side', wrap: true, paneEm: 40, widths: () => null, overrides: (_idx, row) => (row < 10 ? 40 : null),
    });
    expect(pageWindow(tall!, 10 * 40 + 390 * ROW_H, 800, ROW_H)).toEqual([400, 200]);
  });
});
