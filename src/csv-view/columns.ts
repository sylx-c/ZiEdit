export const INITIAL_COLUMN_MIN = 64;
export const INITIAL_COLUMN_MAX = 420;
export const RESIZED_COLUMN_MIN = 24;
// 两侧各 8px padding、1px 边线，并为表头拖拽柄留余量。
const CELL_CHROME_PX = 24;

type SampleRows = readonly (readonly string[])[];
type MeasureText = (text: string, isHeader: boolean) => number;

/** 文本以单行呈现。初始估算一旦达到上限就跳出，避免扫描超长字段。 */
function estimateText(text: string, fontPx: number, limit = Infinity): number {
  let units = 0;
  let space = false;
  for (const char of text) {
    if (/[ \t\r\n\f]/.test(char)) {
      space = units > 0;
      continue;
    }
    if (/\p{Mark}/u.test(char) || char === '\u200d') continue;
    if (space) units += 0.3;
    space = false;
    const code = char.codePointAt(0)!;
    units += code >= 0x2e80 ? 1 : /[MW@%]/.test(char) ? 0.9 : /[ilI.,'!:|]/.test(char) ? 0.3 : 0.58;
    if (units * fontPx >= limit) return limit;
  }
  return units * fontPx;
}

/** 以列位置为键的视图会话状态。重挂和窗口切换继续使用同一个实例。 */
export class TableColumnWidths {
  private readonly widths: number[] = [];

  ensure(columnCount: number, header: readonly string[], sampleRows: SampleRows, fontPx: number): void {
    const limit = INITIAL_COLUMN_MAX - CELL_CHROME_PX;
    for (let column = this.widths.length; column < columnCount; column++) {
      let longest = estimateText(header[column] ?? '', fontPx, limit);
      for (const row of sampleRows) {
        if (longest >= limit) break;
        longest = Math.max(longest, estimateText(row[column] ?? '', fontPx, limit));
      }
      this.widths.push(Math.max(INITIAL_COLUMN_MIN, Math.ceil(longest + CELL_CHROME_PX)));
    }
  }

  get(column: number): number {
    return this.widths[column] ?? INITIAL_COLUMN_MIN;
  }

  resize(column: number, widthPx: number): number {
    if (column < 0 || column >= this.widths.length || !Number.isFinite(widthPx)) return this.get(column);
    const width = Math.max(RESIZED_COLUMN_MIN, Math.round(widthPx));
    this.widths[column] = width;
    return width;
  }

  fit(column: number, header: string, visibleRows: SampleRows, fontPx: number, measureText?: MeasureText): number {
    const measure = (text: string, isHeader: boolean) => measureText
      ? measureText(text.replace(/[ \t\r\n\f]+/g, ' ').replace(/^ | $/g, ''), isHeader)
      : estimateText(text, fontPx);
    let longest = measure(header, true);
    for (const row of visibleRows) {
      const text = row[column];
      if (text) longest = Math.max(longest, measure(text, false));
    }
    return this.resize(column, Math.ceil(longest + CELL_CHROME_PX));
  }
}
