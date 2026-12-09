import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { INITIAL_COLUMN_MAX, INITIAL_COLUMN_MIN, TableColumnWidths } from '../src/csv-view/columns';

describe('CSV column sizing', () => {
  it('clamps initial widths, resizes by pointer, and fits visible content on double click', () => {
    const widths = new TableColumnWidths();
    widths.ensure(2, ['short', 'a very long heading'], [['x', 'y'.repeat(2000)]], 13);
    expect(widths.get(0)).toBeGreaterThanOrEqual(INITIAL_COLUMN_MIN);
    expect(widths.get(1)).toBeLessThanOrEqual(INITIAL_COLUMN_MAX);
    expect(widths.resize(0, 200)).toBe(200);
    expect(widths.get(0)).toBe(200);
    expect(widths.fit(0, 'short', [['a much longer visible value']], 13)).toBeGreaterThan(INITIAL_COLUMN_MIN);
    expect(widths.resize(0, 1)).toBe(24);
  });

  it('uses per-column widths instead of the retired fixed 180px cell rule', () => {
    const css = readFileSync('src/styles.css', 'utf8');
    const rule = /\.csv-cell\{([^}]*)\}/.exec(css)?.[1] ?? '';
    expect(rule).toContain('width:var(--csv-cell-width,64px)');
    expect(rule).not.toContain('width:180px');
  });
});
