import { describe, expect, it } from 'vitest';
import {
  cleanLines,
  dedupeLinesKeepFirst,
  extractDuplicateLines,
  reverseLines,
  sortLinesNatural,
  transformDelimitedColumns,
} from '../src/text-view/transform';

describe('US14 文本清洗、自然排序、去重与列操作', () => {
  it('按开关清洗全半角、中英文间距、隐藏字符、行首尾空白与空行', () => {
    const src = '  Ｈｅｌｌｏ世界\u200b  \n\n  测试123项  \n';
    expect(cleanLines(src, {
      stripControlChars: true,
      widthMode: 'toHalf',
      addCjkLatinSpace: true,
      trimLineEdges: true,
      removeEmptyLines: true,
    })).toBe('Hello 世界\n测试 123 项\n');
  });

  it('自然排序将第 2 行排在第 10 行前，去重保留首次，每组重复只提一次', () => {
    const src = 'item-10\nitem-2\nitem-2\nitem-10\nitem-3\n';
    expect(sortLinesNatural(src)).toBe('item-2\nitem-2\nitem-3\nitem-10\nitem-10\n');
    expect(dedupeLinesKeepFirst(src)).toEqual({
      text: 'item-10\nitem-2\nitem-3\n',
      removedCount: 2,
    });
    expect(extractDuplicateLines(src)).toBe('item-10\nitem-2');
    expect(reverseLines('a\nb\nc\n')).toBe('c\nb\na\n');
  });

  it('列提取、交换与删除区分空列、缺列与空白行，缺列保留原行并报告', () => {
    const src = 'a,b,c\nd,,f\n\nonlyone\n';
    const ex = transformDelimitedColumns(src, ',', { kind: 'extract', col: 2 });
    expect(ex.text).toBe('b\n\n\nonlyone\n');
    expect(ex.skippedLines).toEqual([
      { line: 3, reason: 'empty' },
      { line: 4, reason: 'missing_column' },
    ]);
    const sw = transformDelimitedColumns('x,y,z\n', ',', { kind: 'swap', colA: 1, colB: 3 });
    expect(sw.text).toBe('z,y,x\n');
    const del = transformDelimitedColumns('x,y,z\n', ',', { kind: 'delete', col: 2 });
    expect(del.text).toBe('x,z\n');
  });
});
