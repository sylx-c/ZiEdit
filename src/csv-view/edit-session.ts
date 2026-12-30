// CSV/TSV 按逻辑记录编辑。源码基线、确认后的覆盖层和撤销栈都属于文档，不依附网格 DOM。
import type { DiskBaseline } from '../common/editor-buffer';
import type { CsvRecordPatch, CsvSavePatchOptions, SaveStat } from '../common/ipc';
import { csvMaterialize, csvSavePatch, textOpenMemoInvalidate } from '../common/ipc';
import { writeReceipt } from '../common/operation-state';

export { EDIT_LIMIT as CSV_EDIT_LIMIT } from '../common/mode';
export type CsvDiskBaseline = DiskBaseline;
interface UndoEntry { before: CsvRecordPatch | null; after: CsvRecordPatch }
function copyBaseline(value: CsvDiskBaseline | null): CsvDiskBaseline | null {
  return value && { ...value, ...(value.version && { version: { ...value.version } }) };
}

export class CsvEditSession {
  private readonly overlay = new Map<number, string[]>();
  private readonly undoStack: UndoEntry[] = [];
  private readonly redoStack: UndoEntry[] = [];
  private _headerEditable: boolean;
  private baseline: CsvDiskBaseline | null;
  private saving = false;
  private revision = 0;
  private contentChanges = 0;
  private pathEpoch = 0;
  private readonly saved = new Set<(patches: readonly CsvRecordPatch[]) => void>();
  /** 未确认值仅供被淘汰的网格恢复编辑框，绝不进入 patches 和序列化内容。 */
  pendingCell?: { row: number; col: number; value: string; composing: boolean };

  constructor(
    private currentPath: string,
    readonly encoding: string,
    public delimiter: string,
    baseline: CsvDiskBaseline | null,
    readonly editable: boolean,
    private readonly savePatch?: typeof csvSavePatch,
    private source?: { text: string; dirty: boolean },
    headerEditable = false,
  ) {
    this.baseline = copyBaseline(baseline);
    if (source) this.source = { ...source };
    this._headerEditable = headerEditable;
  }

  get path(): string { return this.currentPath; }
  set path(value: string) {
    if (value === this.currentPath) return;
    this.currentPath = value;
    this.pathEpoch++;
    if (this.baseline?.version) this.baseline.relocated = true;
  }
  get baseText(): string | undefined { return this.source?.text; }
  get sourceDirty(): boolean { return this.source?.dirty === true; }
  get dirty(): boolean { return this.sourceDirty || this.overlay.size > 0; }
  get pendingInput(): boolean { return this.pendingCell !== undefined; }
  get patchRevision(): number { return this.revision; }
  /** 保存推进补丁基线，不应产生一次文档内容修改。 */
  get contentRevision(): number { return this.contentChanges; }
  private changed(): void { this.revision++; this.contentChanges++; }
  /** 后台保存也从会话发起。已挂载和停放的网格都要同步更新缓存。 */
  onSaved(update: (patches: readonly CsvRecordPatch[]) => void): () => void {
    this.saved.add(update);
    return () => { this.saved.delete(update); };
  }
  get canEdit(): boolean { return this.editable && !!(this.baseline || this.source) && !this.saving; }
  get isSaving(): boolean { return this.saving; }
  get loadedDiskBaseline(): CsvDiskBaseline | null { return copyBaseline(this.baseline); }
  get headerEditable(): boolean { return this._headerEditable; }
  set headerEditable(value: boolean) { this._headerEditable = value; }
  setHeaderEditable(value: boolean): void { this._headerEditable = value; }
  get undoDepth(): number { return this.undoStack.length; }
  get redoDepth(): number { return this.redoStack.length; }
  canUndo(): boolean { return !this.saving && this.undoStack.length > 0; }
  canRedo(): boolean { return !this.saving && this.redoStack.length > 0; }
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
  /** 导入旧补丁快照。常规重挂复用会话，保留完整撤销栈。 */
  restore(patches: readonly CsvRecordPatch[]): number {
    if (!this.canEdit) return 0;
    let restored = 0;
    for (const { recordNo, cells } of patches) {
      if (!Number.isInteger(recordNo) || recordNo < 1 || !Array.isArray(cells)) continue;
      this.overlay.set(recordNo, [...cells]);
      restored += 1;
    }
    if (restored) {
      this.redoStack.length = 0;
      this.changed();
    }
    return restored;
  }
  edit(recordNo: number, base: readonly string[], col: number, value: string): boolean {
    if (!this.canEdit || !Number.isInteger(recordNo) || recordNo < 1 || col < 0 || !Number.isInteger(col)) return false;
    if (recordNo === 1 && !this._headerEditable) return false;
    // 没有基准记录（未保存修改里也没有这一行）时拒绝：真实记录至少一个单元（空行解析为 [""]），
    // length 0 只可能是调用方没拿到原始行——放行会生成只含被编辑列的补丁，保存后其余字段全丢。
    if (base.length === 0 && !this.overlay.has(recordNo)) return false;
    const before = this.overlay.get(recordNo);
    const cells = this.cellsFor(recordNo, base);
    while (cells.length <= col) cells.push('');
    if (cells[col] === value) return false;
    cells[col] = value;
    this.undoStack.push({ before: before ? { recordNo, cells: [...before] } : null, after: { recordNo, cells: [...cells] } });
    this.redoStack.length = 0;
    this.overlay.set(recordNo, cells);
    this.changed();
    return true;
  }
  undo(baseFor: (recordNo: number) => readonly string[]): CsvRecordPatch | null {
    if (this.saving) return null;
    const entry = this.undoStack.pop();
    if (!entry) return null;
    if (entry.before) this.overlay.set(entry.before.recordNo, [...entry.before.cells]);
    else this.overlay.delete(entry.after.recordNo);
    this.redoStack.push(entry);
    this.changed();
    const { recordNo } = entry.after;
    return { recordNo, cells: [...(this.overlay.get(recordNo) ?? baseFor(recordNo))] };
  }
  redo(baseFor?: (recordNo: number) => readonly string[]): CsvRecordPatch | null {
    if (this.saving) return null;
    const entry = this.redoStack.pop();
    if (!entry) return null;
    this.overlay.set(entry.after.recordNo, [...entry.after.cells]);
    this.undoStack.push(entry);
    this.changed();
    const { recordNo } = entry.after;
    return { recordNo, cells: [...(this.overlay.get(recordNo) ?? baseFor?.(recordNo) ?? [])] };
  }
  private options(write = false): CsvSavePatchOptions {
    const baseline = this.loadedDiskBaseline;
    if (!baseline && !this.source) throw new Error('CSV_EDIT_DISABLED');
    return {
      encodingName: this.encoding || 'UTF-8', delim: this.delimiter,
      expectedLen: baseline?.len ?? 0, expectedModifiedMs: baseline?.modifiedMs ?? 0,
      ...(baseline?.version && { expectedVersion: baseline.version }),
      ...(baseline?.relocated && { relocated: true }),
      // 写回磁盘基线时使用原始字节，避免把未改动的旧编码区间重新编码。
      ...(this.source && (!write || this.source.dirty) && { baseText: this.source.text }),
      patchRevision: this.revision,
    };
  }
  /** 在发起时冻结基线与补丁。快照允许取最后确认值，主动写入另行检查 pendingInput。 */
  async materialize() {
    const options = this.options();
    const result = await csvMaterialize(this.path, this.patches, options);
    if (result.patchRevision !== options.patchRevision) throw new Error('EXTERNAL_CHANGED');
    return result;
  }
  async save(backupKeep?: number): Promise<SaveStat | null> {
    if (this.pendingInput) throw new Error('CSV_PENDING_INPUT');
    if (!this.dirty) return null;
    if (!this.canEdit || !this.baseline) throw new Error('CSV_EDIT_DISABLED');
    const path = this.path;
    const epoch = this.pathEpoch;
    const options = this.options(true);
    const patches = this.patches;
    this.saving = true;
    try {
      const save = this.savePatch ?? csvSavePatch;
      const stat = await save(path, patches, { ...options, backupKeep });
      textOpenMemoInvalidate(path);
      if (this.pathEpoch !== epoch || !writeReceipt(stat, true).applyToSession) return stat;
      this.baseline = copyBaseline({ len: stat.len, modifiedMs: stat.modifiedMs, ...(stat.version && { version: stat.version }) });
      this.source = stat.baseText !== undefined ? { text: stat.baseText, dirty: false } : undefined;
      this.overlay.clear();
      this.undoStack.length = 0;
      this.redoStack.length = 0;
      this.revision++;
      for (const update of this.saved) update(patches);
      return stat;
    } finally { this.saving = false; }
  }
}
