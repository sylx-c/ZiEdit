// CSV 选择模型：记录号为 1 基、列为 0 基；选择只保存坐标，读取时取当前逻辑值（含 overlay）。
export interface CsvCellAddress { row: number; col: number }
export interface CsvRectangle { top: number; left: number; bottom: number; right: number }

export class CsvSelection {
  private anchorCell: CsvCellAddress = { row: 1, col: 0 };
  private focusCell: CsvCellAddress = { row: 1, col: 0 };
  private wholeRow: number | null = null;

  get anchor(): CsvCellAddress { return { ...this.anchorCell }; }
  get focus(): CsvCellAddress { return { ...this.focusCell }; }
  get row(): number | null { return this.wholeRow; }
  get rectangle(): CsvRectangle {
    if (this.wholeRow !== null) return { top: this.wholeRow, bottom: this.wholeRow, left: 0, right: Number.MAX_SAFE_INTEGER };
    return {
      top: Math.min(this.anchorCell.row, this.focusCell.row), bottom: Math.max(this.anchorCell.row, this.focusCell.row),
      left: Math.min(this.anchorCell.col, this.focusCell.col), right: Math.max(this.anchorCell.col, this.focusCell.col),
    };
  }
  select(cell: CsvCellAddress, extend = false): void {
    if (!extend) this.anchorCell = { ...cell };
    this.focusCell = { ...cell };
    this.wholeRow = null;
  }
  selectRow(row: number): void {
    this.anchorCell = this.focusCell = { row, col: 0 };
    this.wholeRow = row;
  }
  clear(): void { this.select({ row: 1, col: 0 }); }
  contains(row: number, col: number): boolean {
    const rect = this.rectangle;
    return row >= rect.top && row <= rect.bottom && col >= rect.left && col <= rect.right;
  }
}

export type CsvCellReader = (row: number, col: number) => string;

/** TSV 复制保留逻辑值；字段中的 CR/LF/Tab 以 RFC 4180 引号保护，避免复制后错列。 */
export function csvClipboardField(value: string): string {
  return /["\t\r\n]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value;
}

export function rectangleTsv(rect: CsvRectangle, read: CsvCellReader, columnCount: number): string {
  const right = Math.min(rect.right, Math.max(0, columnCount - 1));
  const rows: string[] = [];
  for (let row = rect.top; row <= rect.bottom; row++) {
    const cells: string[] = [];
    for (let col = rect.left; col <= right; col++) cells.push(csvClipboardField(read(row, col)));
    rows.push(cells.join('\t'));
  }
  return rows.join('\n');
}

export function rowTsv(row: number, read: CsvCellReader, columnCount: number): string {
  return Array.from({ length: columnCount }, (_, col) => csvClipboardField(read(row, col))).join('\t');
}
