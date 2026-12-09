// CSV/TSV 有界编辑会话：overlay 是唯一未保存内容权威，原始记录只作基线。
import type { CsvRecordPatch, SaveStat } from '../common/ipc';
import { csvSavePatch, textOpenMemoInvalidate } from '../common/ipc';

export const CSV_EDIT_LIMIT = 10 * 1024 * 1024;
export interface CsvDiskBaseline { len: number; modifiedMs: number }
interface UndoEntry { before: CsvRecordPatch | null; after: CsvRecordPatch }

export class CsvEditSession {
  private readonly overlay = new Map<number, string[]>();
  private readonly undoStack: UndoEntry[] = [];
  private baseline: CsvDiskBaseline | null;
  private saving = false;

  constructor(
    public path: string,
    readonly encoding: string,
    readonly delimiter: string,
    baseline: CsvDiskBaseline | null,
    readonly editable: boolean,
    private readonly savePatch?: typeof csvSavePatch,
  ) { this.baseline = baseline ? { ...baseline } : null; }

  get dirty(): boolean { return this.overlay.size > 0; }
  get canEdit(): boolean { return this.editable && this.baseline !== null && !this.saving; }
  get isSaving(): boolean { return this.saving; }
  get loadedDiskBaseline(): CsvDiskBaseline | null { return this.baseline ? { ...this.baseline } : null; }
  get undoDepth(): number { return this.undoStack.length; }
  get patches(): CsvRecordPatch[] {
    return [...this.overlay].map(([recordNo, cells]) => ({ recordNo, cells: [...cells] }));
  }
  /** 只读取值（渲染、复制）：有未保存修改取修改，否则取基准记录本身；不拷贝整条记录。
   *  返回值只读，调用方不得就地改——需要可变副本走 cellsFor。 */
  cellsView(recordNo: number, base: readonly string[]): readonly string[] {
    return this.overlay.get(recordNo) ?? base;
  }
  cellsFor(recordNo: number, base: readonly string[]): string[] {
    return [...this.cellsView(recordNo, base)];
  }
  /** 该记录是否有完整的本地值（未保存修改自带整条记录）；缓存有无由调用方判断。 */
  has(recordNo: number): boolean { return this.overlay.has(recordNo); }
  /** 把此前取走的未保存修改（patches 的快照）放回覆盖层，返回恢复的条数。
   *  暂存的视图实例被淘汰时修改由壳层保管，视图重建后经此恢复——修改只存在于覆盖层，
   *  实例销毁前不取走就会丢。只回到覆盖层，不重建撤销栈；记录号非法的条目忽略。 */
  restore(patches: readonly CsvRecordPatch[]): number {
    let restored = 0;
    for (const { recordNo, cells } of patches) {
      if (!Number.isInteger(recordNo) || recordNo < 1 || !Array.isArray(cells)) continue;
      this.overlay.set(recordNo, [...cells]);
      restored += 1;
    }
    return restored;
  }
  edit(recordNo: number, base: readonly string[], col: number, value: string): boolean {
    if (!this.canEdit || recordNo < 1 || col < 0 || !Number.isInteger(col)) return false;
    // 没有基准记录（未保存修改里也没有这一行）时拒绝：真实记录至少一个单元（空行解析为 [""]），
    // length 0 只可能是调用方没拿到原始行——放行会生成只含被编辑列的补丁，保存后其余字段全丢。
    if (base.length === 0 && !this.overlay.has(recordNo)) return false;
    const before = this.overlay.get(recordNo);
    const cells = this.cellsFor(recordNo, base);
    while (cells.length <= col) cells.push('');
    if (cells[col] === value) return false;
    cells[col] = value;
    this.undoStack.push({ before: before ? { recordNo, cells: [...before] } : null, after: { recordNo, cells: [...cells] } });
    this.overlay.set(recordNo, cells);
    return true;
  }
  undo(baseFor: (recordNo: number) => readonly string[]): CsvRecordPatch | null {
    if (this.saving) return null;
    const entry = this.undoStack.pop();
    if (!entry) return null;
    if (entry.before) this.overlay.set(entry.before.recordNo, [...entry.before.cells]);
    else this.overlay.delete(entry.after.recordNo);
    // 让调用方以同一基准重绘；返回撤销后仍存在的记录，删除时返回原始记录。
    return this.overlay.get(entry.after.recordNo)
      ? { recordNo: entry.after.recordNo, cells: [...this.overlay.get(entry.after.recordNo)!] }
      : { recordNo: entry.after.recordNo, cells: [...baseFor(entry.after.recordNo)] };
  }
  async save(backupKeep?: number): Promise<SaveStat | null> {
    if (!this.dirty) return null;
    if (!this.canEdit || !this.baseline) throw new Error('CSV_EDIT_DISABLED');
    const expected = { ...this.baseline };
    this.saving = true;
    try {
      const save = this.savePatch ?? csvSavePatch;
      const stat = await save(this.path, this.patches, {
        encodingName: this.encoding || 'UTF-8', expectedLen: expected.len, expectedModifiedMs: expected.modifiedMs,
        delim: this.delimiter, backupKeep,
      });
      this.baseline = { len: stat.len, modifiedMs: stat.modifiedMs };
      this.overlay.clear();
      this.undoStack.length = 0;
      textOpenMemoInvalidate(this.path);
      return stat;
    } finally { this.saving = false; }
  }
}
