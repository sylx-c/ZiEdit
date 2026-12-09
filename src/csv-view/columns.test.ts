import { describe, expect, it, vi } from 'vitest';
import { TableColumnWidths } from './columns';

describe('TableColumnWidths', () => {
  it('用表头与首屏样本估宽，并将初始列宽钳制在 64–420px', () => {
    const widths = new TableColumnWidths();
    widths.ensure(4, ['ID', '表头含有较长说明', '', 'Body'], [
      ['1', '短', 'W'.repeat(1000), 'sample text'],
      ['2', '短', '', 'sample text is longer'],
    ], 13);

    expect(widths.get(0)).toBe(64);
    expect(widths.get(1)).toBeGreaterThan(64);
    expect(widths.get(1)).toBeLessThan(420);
    expect(widths.get(2)).toBe(420);
    expect(widths.get(3)).toBeGreaterThan(100);
    expect(widths.get(3)).toBeLessThan(420);
  });

  it('重挂或遇到更宽的 ragged 行时保留已有列宽，只初始化新增列', () => {
    const widths = new TableColumnWidths();
    widths.ensure(2, ['a', 'b'], [['first sample', 'b']], 13);
    const firstWidth = widths.get(0);
    expect(widths.resize(1, 480)).toBe(480);

    widths.ensure(1, ['a'], [['a'.repeat(1000)]], 17);
    widths.ensure(3, ['a', 'b'], [['a'.repeat(1000), 'b', '新增的较长字段']], 17);

    expect(widths.get(0)).toBe(firstWidth);
    expect(widths.get(1)).toBe(480);
    expect(widths.get(2)).toBeGreaterThan(64);
  });

  it('适宽只测目标列的表头和传入的可见行，可将列宽调到初始上限之外', () => {
    const widths = new TableColumnWidths();
    const longest = 'visible'.repeat(20);
    widths.ensure(2, ['a', 'b'], [['offscreen'.repeat(100), 'b']], 13);
    const measureText = vi.fn((text: string, _isHeader: boolean) => text.length * 4);

    const fitted = widths.fit(0, 'header', [['short', 'other column'], [], [longest]], 13, measureText);

    expect(measureText.mock.calls).toEqual([['header', true], ['short', false], [longest, false]]);
    expect(fitted).toBeGreaterThan(420);
    expect(widths.get(0)).toBe(fitted);
    expect(widths.get(1)).toBe(64);

    expect(widths.fit(0, 'a', [['short']], 13)).toBeLessThan(100);
  });
});
