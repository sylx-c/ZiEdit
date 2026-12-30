// csv-view —— CSV 表格视图：表头网格 + 虚拟滚动
// 数据层改走 Rust 记录级解析（csv_records），引号内嵌换行不再拆碎记录
// ipc 用静态 import：动态 import 与其他模块的静态 import
// 并存时构建期恒报 INEFFECTIVE_DYNAMIC_IMPORT，动态化无收益
import { readClipboardText, writeClipboardTextChecked } from '../common/clipboard';
import { parseError } from '../common/errors';
import { clampFontSize } from '../common/fontSize';
import { errorText, t, tf } from '../common/i18n';
import type { CsvRecordsResult } from '../common/ipc';
import * as ipc from '../common/ipc';
import { required } from '../common/required';
import { FindBar, type FindRunResult } from '../text-view/findbar';
import { TableColumnWidths } from './columns';
import { CSV_EDIT_LIMIT, type CsvDiskBaseline, CsvEditSession } from './edit-session';
import {
  type CsvProjectionFormValues,
  type CsvProjectionPageRecord,
  type CsvProjectionState,
  openCsvProjectionDialog,
} from './projection-dialog';
import { type CsvCellAddress, type CsvCellReader, type CsvRectangle, CsvSelection, rectangleTsv, rowTsv } from './selection';

const tr = (k: string, fb: string): string => {
  const v = t(k);
  return v === k ? fb : v;
};

export const CSV_ROW_HEIGHT = 24;

// 每帧最多补 16 列，避免宽表一次创建数万格阻塞标签切换。
export const CSV_COLUMN_BATCH = 16;
/** 选区跨到未加载记录时，复制按此片长补读（不超过后端单窗口上限），大选区不会一次占住读取通道。 */
export const CSV_COPY_CHUNK = 1000;
/** 复制文本上限（UTF-16 码元）：10MiB 以内的可编辑文件可整表复制；再大明确失败，而不是拖死界面。 */
export const CSV_COPY_LIMIT = 16 * 1024 * 1024;
/** 信息栏一次性提示（复制失败等）的停留时长。 */
export const CSV_NOTICE_MS = 4000;
export function renderColumnBatches(total: number, render: (from: number, to: number) => void,
  active: () => boolean = () => true): void {
  let from = 0;
  const step = () => {
    if (!active()) return;
    const to = Math.min(total, from + CSV_COLUMN_BATCH);
    render(from, to);
    from = to;
    if (from < total) requestAnimationFrame(step);
  };
  step();
}

/** 记录提供器的可选检索。工作簿返回 `{ row, col }`（1 基记录号 / 0 基列号）；CSV 维持 `{ recordNo, col }`。 */
export interface TableFindMatch { row?: number; recordNo?: number; col: number }
export interface TableFindResult {
  matches: TableFindMatch[];
  truncated: boolean;
  scanned: number;
}
export interface TableRecordProvider {
  readonly supportsDelimiter: boolean;
  readonly supportsSource: boolean;
  readonly firstRowHeader: boolean;
  records(path: string, from: number, to: number, delim: string, encoding: string, baseText?: string, expectedVersion?: ipc.FileVersion): Promise<CsvRecordsResult>;
  /** 给出时表格查找走它（工作簿）；缺省维持 CSV 的分隔符查找。 */
  find?(path: string, needle: string, opts: ipc.CsvFindOptions): Promise<TableFindResult>;
}
export interface CsvContextAction { id: 'cell' | 'selection' | 'row' | 'paste'; label: string; run: () => void }
type CopyKind = 'cell' | 'selection' | 'row';
/** 一次复制的范围：定格于调用瞬间的矩形与当前格，以及它涉及的记录行（1 基、闭区间）。 */
interface CopyRange { rect: CsvRectangle; focus: CsvCellAddress; top: number; bottom: number }
const csvRecordProvider: TableRecordProvider = {
  supportsDelimiter: true,
  supportsSource: true,
  firstRowHeader: true,
  records: (...args) => ipc.csvRecords(...args),
};
/** 父代理在 ipc.ts 粘贴 `xlsxFind` 之前，经此取可选封装，避免本模块直接改共享 IPC 文件。 */
type XlsxFindFn = (
  path: string, sheet: number, needle: string, opts: ipc.CsvFindOptions,
) => Promise<TableFindResult>;

/** xlsx 家族记录源（formulas 开关——true 时有公式的格显示 "=公式"）。签名保持 (sheet, formulas)。 */
export function xlsxRecordProvider(sheet = 0, formulas = false): TableRecordProvider {
  return {
    supportsDelimiter: false,
    supportsSource: false,
    firstRowHeader: false,
    records: async (path, from, to) => ({ ...await ipc.xlsxRecords(path, sheet, from, to, formulas), delimiter: '' }),
    find: (path, needle, opts) => {
      const xlsxFind = (ipc as typeof ipc & { xlsxFind?: XlsxFindFn }).xlsxFind;
      if (!xlsxFind) return Promise.reject(new Error('xlsxFind unavailable'));
      return xlsxFind(path, sheet, needle, opts);
    },
  };
}

/** 列字母（1 基），与工作簿表头同一规则：A…Z, AA… */
export function columnLabel(index: number): string {
  let label = '';
  let n = index + 1;
  while (n > 0) {
    n--;
    label = String.fromCharCode(65 + (n % 26)) + label;
    n = Math.floor(n / 26);
  }
  return label;
}

const NUM_RE = /^[+-]?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?(?:[eE][+-]?\d+)?%?$/;
const DATE_RE = /^(?:\d{4}[-/.]\d{1,2}[-/.]\d{1,2}|\d{1,2}[-/.]\d{1,2}[-/.]\d{2,4})(?:[ T]\d{1,2}:\d{2}(?::\d{2})?)?$|^\d{1,2}:\d{2}(?::\d{2})?$/;

/** 字号基准：settings.fontSize 出厂 12（此时表格继承 body 13px，观感锚点） */
const CSV_BASE_FS = 12;

/** 行高随字号派生（CSV 行高派生；基准 24px@fs12，取整） */
export function csvRowHeight(fs: number): number {
  return Math.round((CSV_ROW_HEIGHT * fs) / CSV_BASE_FS);
}

/** 表格正文字号（继承 body 13px@fs12：+1 偏移，出厂观感不变；styles.css 不动，行内覆盖） */
export function csvFontPx(fs: number): number {
  return fs + 1;
}

/** 单行 CSV 解析（带引号支持，纯函数供单测） */
export function parseCsvLine(line: string, delim: string): string[] {
  const out: string[] = [];
  let cur = '';
  let inQ = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (inQ) {
      if (c === '"') {
        if (line[i + 1] === '"') {
          cur += '"';
          i++;
        } else inQ = false;
      } else cur += c;
    } else if (c === '"') {
      inQ = true;
    } else if (c === delim) {
      out.push(cur);
      cur = '';
    } else cur += c;
  }
  out.push(cur);
  return out;
}

export function sniffDelim(header: string): string {
  const counts: Array<[string, number]> = [',', ';', '\t'].map(d => [d, parseCsvLine(header, d).length - 1]);
  counts.sort((a, b) => b[1] - a[1]);
  return counts[0][1] > 0 ? counts[0][0] : ',';
}

export class CsvView {
  private scroller!: HTMLDivElement;
  private sizer!: HTMLDivElement;
  private body!: HTMLDivElement;
  private header: string[] = [];
  private delim = ',';
  /** 用户经工具栏「分隔符」显式选择的分隔符：嗅探只是初始猜测，
   *  重挂载（setDelim → mount）时显式选择必须压过嗅探，否则选了永远被弹回。 */
  private delimOverride: string | null = null;
  private total = 0;
  /** 渲染列数（边界表：列数不齐按最大列数渲染缺位为空；随滚动单调扩列不回缩，防表头/网格跳动） */
  private maxCols = 0;
  private renderedKey = '';
  /** 字号消费：行高/虚拟滚动随 fs 重派生；mount 前调用仅记录，挂载时生效 */
  private fontSize = CSV_BASE_FS;
  private rowH = CSV_ROW_HEIGHT;
  private headerRow: HTMLDivElement | null = null;
  private renderFn: (() => Promise<void>) | null = null;
  private generation = 0;
  private readonly columnWidths = new TableColumnWidths();
  private readonly selection = new CsvSelection();
  private editSession?: CsvEditSession;
  private cache?: Map<number, string[]>;
  private unsubscribeSaved?: () => void;
  private findBar?: FindBar;
  private findResult?: ipc.CsvFindResult;
  private findIndex = -1;
  private findKey = '';
  private draggingSelection = false;
  private draggedSelection = false;
  /** 进入编辑时定格基准记录，未确认值由会话保管，提交意愿仅用于保存回执后的续交。 */
  private editing?: {
    input: HTMLTextAreaElement; pending: NonNullable<CsvEditSession['pendingCell']>;
    base: string[]; commitWanted: boolean;
  };
  /** 工具栏信息文字（分隔符 · 列数），复制失败等一次性提示也写在这里 */
  private info?: HTMLSpanElement;
  private reapplyProjBtn?: HTMLButtonElement;
  private clearProjBtn?: HTMLButtonElement;
  private exportProjBtn?: HTMLButtonElement;
  private headerLockInput?: HTMLInputElement;
  private rawTotal = 0;
  private projection?: CsvProjectionState;
  private projDialog?: HTMLElement & { close(): void };
  private noticeTimer?: ReturnType<typeof setTimeout>;
  /** 工作簿模式：记录提供器不支持分隔符。网格（行号/标签/坐标框）只在此时出现。 */
  private get workbook(): boolean { return !this.provider.supportsDelimiter; }
  /** 信息栏摘要：工作簿类格式（不存在分隔符）只报列数；纯文本分隔符表格报分隔符与列数。 */
  private infoText(): string {
    if (this.projection) {
      const base = tf('csv.projectionInfo', this.projection.matched, this.projection.total);
      return this.projection.staleOrder
        ? `${base} · ${tr('csv.projectionStaleOrder', 'Order needs refresh')}`
        : base;
    }
    return this.workbook
      ? tf('csv.workbookInfo', this.maxCols)
      : tf('csv.info', this.delim === '\t' ? 'Tab' : this.delim, this.maxCols);
  }
  private sheetBar?: HTMLElement;
  private namebox?: HTMLElement;
  private corner?: HTMLElement; // 左上角格，挂上后由样式固定，不参与文本读取
  private headerInner?: HTMLElement;
  private sheetNames: string[] = [];
  private activeSheet = 0;
  private onPickSheet?: (index: number) => void;
  /** 记录号 → 公式列下标。显示值模式或旧后端不带 `f` 时为空，公式高亮自然不出现。 */
  private formulaCols = new Map<number, ReadonlySet<number>>();
  private numericCols = new Set<number>();
  /** 壳层右键菜单适配；未提供时使用内置复制动作。 */
  onContextMenu?: (event: MouseEvent, actions: CsvContextAction[]) => void;
  /** 壳层弹窗适配：排序 / 筛选对话框经共享 overlayDialog 打开，Esc、关闭钮、遮罩点击与焦点恢复和其它弹窗同一套；未接入壳层时不开。 */
  openOverlayDialog?: (title: string, body: HTMLElement, onClose: () => void) => HTMLElement & { close(): void };
  onDirtyChange?: () => void;

  constructor(
    private host: HTMLElement,
    private path: string,
    private encoding: string,
    private onBack: () => void,
    delimiter?: string,
    private provider: TableRecordProvider = csvRecordProvider
  ) {
    this.delimOverride = delimiter ?? null;
  }

  get session(): CsvEditSession | undefined { return this.editSession; }
  get dirty(): boolean { return this.editSession?.dirty ?? false; }
  get projectionState(): Readonly<CsvProjectionState> | undefined { return this.projection; }
  get headerEditable(): boolean { return this.editSession?.headerEditable ?? false; }
  setHeaderEditable(editable: boolean): void {
    if (this.editSession) this.editSession.setHeaderEditable(editable);
    if (this.headerLockInput) this.headerLockInput.checked = !editable;
  }
  canUndo(): boolean { return this.canEdit && (this.editSession?.canUndo() ?? false); }
  canRedo(): boolean { return this.canEdit && (this.editSession?.canRedo() ?? false); }
  /** 暂存期间也可能改变的工作台锁，与记录基线是否可编辑分开。 */
  isLocked?: () => boolean;
  get canEdit(): boolean { return !this.isLocked?.() && this.editSession?.canEdit === true; }
  setReadOnly(locked: boolean): void {
    if (this.editing) this.editing.input.readOnly = locked;
  }
  /** 当前未保存的单元格修改（跨标签暂存的实例被淘汰前取走，由壳层保管到视图重建）。 */
  pendingEdits(): ipc.CsvRecordPatch[] { return this.editSession?.patches ?? []; }
  /** 恢复此前被淘汰的暂存实例留下的未保存单元格修改（壳层在 mount 之后调用）：
   *  修改回到编辑会话的覆盖层并照常显示、照常保存；撤销栈不重建。
   *  返回调用方是否可以不再保管这些修改：接住了（或本来就没有修改）为 true；表格此刻不可编辑（只读、
   *  超过大小上限）接不住为 false——修改还在调用方手里，不能当作已经恢复而丢掉。 */
  restoreEdits(patches: readonly ipc.CsvRecordPatch[]): boolean {
    if (!patches.length) return true;
    if (!this.editSession?.canEdit) return false;
    if (!this.editSession.restore(patches)) return false;
    this.renderedKey = '';
    this.onDirtyChange?.();
    void this.renderFn?.().then(() => this.paintSelection());
    return true;
  }
  /** 选区 TSV（同步只读版）。选区里有本地没有的记录时为 null——不拿空串冒充真实内容；
   *  要完整文本走 copySelection（会按需补读）。 */
  get selectionText(): string | null { return this.cachedText('selection'); }
  get selectionRectangle() { return this.selection.rectangle; }
  get loadedDiskBaseline() { return this.editSession?.loadedDiskBaseline ?? null; }
  get patches() { return this.editSession?.patches ?? []; }

  /** 只有未写回的源码需要随窗口传全文，磁盘窗口绑定首次读取的版本。 */
  private records(from: number, to: number, delim: string, session?: CsvEditSession, source?: { text: string; baseline: CsvDiskBaseline | null }): Promise<CsvRecordsResult> {
    const baseline = source ? source.baseline : session?.loadedDiskBaseline;
    const version = baseline?.version;
    const text = source?.text ?? (session?.sourceDirty || baseline?.relocated ? session?.baseText : undefined);
    if (text === undefined && !version) return this.provider.records(this.path, from, to, delim, this.encoding);
    const frozen = session?.baseText;
    const path = this.path;
    const request = this.provider.records(path, from, to, delim, this.encoding, text, version);
    if (text !== undefined || frozen === undefined) return request;
    return request.catch((error: unknown) => {
      // 磁盘缓存被逐出且原件已外改，沿用首次读取时冻结的内容，绝不拼接两个版本。
      if (parseError(error).code !== 'EXTERNAL_CHANGED') throw error;
      return this.provider.records(path, from, to, delim, this.encoding, frozen, version);
    });
  }

  private projectionRecord(row: number): CsvProjectionPageRecord | undefined {
    if (!this.projection) return undefined;
    for (const rec of this.projection.pageCache.values()) {
      if (rec.no === row) return rec;
    }
    return undefined;
  }

  private resolveBaseCells(row: number): readonly string[] | undefined {
    if (this.provider.firstRowHeader && row === 1) return this.header;
    return this.cache?.get(row) ?? this.projectionRecord(row)?.baseCells;
  }

  private isRowEditable(row: number): boolean {
    if (row < 1) return false;
    if (this.provider.firstRowHeader && row === 1) return this.editSession?.headerEditable === true;
    return true;
  }

  /** extra：复制时补读、尚未进缓存的记录（只供本次复制）。 */
  private readCell(row: number, col: number, extra?: ReadonlyMap<number, string[]>): string {
    if (this.provider.firstRowHeader && row === 1) {
      return (this.editSession?.cellsView(1, this.header) ?? this.header)[col] ?? '';
    }
    const base = this.cache?.get(row) ?? this.projectionRecord(row)?.baseCells ?? extra?.get(row) ?? [];
    // 只读取值、不拷贝整条记录：宽表每帧数万格，逐格复制记录数组是 O(行×列²)
    return (this.editSession?.cellsView(row, base) ?? base)[col] ?? '';
  }

  /** 该行的完整值是否已在本地（表头 / 未保存修改 / 缓存 / 投影页缓存）。 */
  private hasRecord(row: number): boolean {
    if (this.provider.firstRowHeader && row === 1) return true;
    return !!this.editSession?.has(row) || !!this.cache?.has(row) || !!this.projectionRecord(row);
  }

  selectCell(row: number, col: number, extend = false): void {
    this.selection.select({ row, col }, extend);
    this.paintSelection();
    this.paintNamebox();
  }

  selectRow(row: number): void {
    this.selection.selectRow(row);
    this.paintSelection();
    this.paintNamebox();
  }

  private paintSelection(): void {
    this.host.querySelectorAll<HTMLElement>('.csv-cell[data-row]').forEach(cell => {
      const selected = this.selection.contains(Number(cell.dataset.row), Number(cell.dataset.col));
      cell.classList.toggle('csv-selected', selected);
      if (selected) cell.setAttribute('aria-selected', 'true'); else cell.removeAttribute('aria-selected');
    });
  }

  /** 复制单元格 / 选区 TSV / 整行。记录读不全时返回 false 并在信息栏提示，不以空串顶替真实内容。 */
  copySelection(kind: CopyKind = 'selection'): Promise<boolean> {
    const range = this.copyRange(kind);
    const cached = this.cachedText(kind, range);
    return cached === null ? this.copyAfterLoad(kind, range) : writeClipboardTextChecked(cached);
  }

  /** 复制范围取调用瞬间的选择：区域复制 = 矩形全部行；单格 / 整行 = 当前格所在行。 */
  private copyRange(kind: CopyKind): CopyRange {
    const rect = this.selection.rectangle;
    const focus = this.selection.focus;
    return kind === 'selection' ? { rect, focus, top: rect.top, bottom: rect.bottom } : { rect, focus, top: focus.row, bottom: focus.row };
  }

  /** 三种复制范围共用的文本拼装；读取端由调用方给（缓存直读，或补读后的合并读取）。 */
  private textOf(kind: CopyKind, rect: CsvRectangle, focus: CsvCellAddress, read: CsvCellReader): string {
    if (kind === 'cell') return read(focus.row, focus.col);
    if (kind === 'row') return rowTsv(focus.row, read, this.maxCols);
    return rectangleTsv(rect, read, this.maxCols);
  }

  /** 只用本地已有的记录拼文本；范围内有未加载的记录时返回 null。 */
  private cachedText(kind: CopyKind, range = this.copyRange(kind)): string | null {
    for (let row = range.top; row <= range.bottom; row++) if (!this.hasRecord(row)) return null;
    return this.textOf(kind, range.rect, range.focus, (row, col) => this.readCell(row, col));
  }

  /** 选区跨到未加载的记录：补读后再拼（缓存只含首批与滚过的窗口，直接读会把其余行读成空白）。 */
  private async copyAfterLoad(kind: CopyKind, range: CopyRange): Promise<boolean> {
    const extra = await this.loadRows(range.top, range.bottom);
    return extra !== null && writeClipboardTextChecked(this.textOf(kind, range.rect, range.focus, (row, col) => this.readCell(row, col, extra)));
  }

  /** 补读 [top, bottom] 里本地没有的记录；只供本次复制，不进缓存（不挤掉可见窗口）。
   *  分片读取；读失败、记录已不在或超出复制上限时提示并返回 null——绝不以空串顶替。 */
  private async loadRows(top: number, bottom: number): Promise<Map<number, string[]> | null> {
    const generation = this.generation;
    const loaded = new Map<number, string[]>();
    let chars = 0;
    let row = top;
    while (row <= bottom) {
      if (this.hasRecord(row)) { row++; continue; }
      let got: CsvRecordsResult;
      try {
        got = await this.records(row, Math.min(row + CSV_COPY_CHUNK - 1, bottom), this.delim, this.editSession);
      } catch (error) {
        if (generation === this.generation) this.notice(tf('err.readFail', errorText(error)));
        return null;
      }
      if (generation !== this.generation) return null; // 等待期间视图已销毁或重挂：没有可提示的界面了
      const last = got.records[got.records.length - 1];
      // 后端单窗口有记录数/字节上限，可能只回前一段：从最后一条的下一行接着读；一条都没有即记录已不在
      if (!last) {
        this.notice(tf('err.readFail', `CSV_RECORD_MISSING:${row}`));
        return null;
      }
      for (const record of got.records) {
        loaded.set(record.no, record.cells);
        chars += record.cells.reduce((n, value) => n + value.length, 0);
      }
      if (chars > CSV_COPY_LIMIT) { this.notice(t('action.tooLarge')); return null; }
      row = Math.max(row + 1, last.no + 1);
    }
    return loaded;
  }

  /** 信息栏一次性提示（复制失败等），数秒后恢复原文字；期间被渲染改写过则不动。 */
  private notice(text: string): void {
    const info = this.info;
    if (!info) return;
    const previous = info.textContent;
    info.textContent = text;
    clearTimeout(this.noticeTimer);
    this.noticeTimer = setTimeout(() => {
      this.noticeTimer = undefined;
      if (info.textContent === text) info.textContent = previous;
    }, CSV_NOTICE_MS);
  }

  private contextActions(): CsvContextAction[] {
    const actions: CsvContextAction[] = (['cell', 'selection', 'row'] as const).map(id => ({
      id, label: t(`csv.copy${id === 'cell' ? 'Cell' : id === 'selection' ? 'Selection' : 'Row'}`),
      run: () => { void this.copySelection(id); },
    }));
    if (this.canEdit && this.isRowEditable(this.selection.focus.row)) {
      actions.push({
        id: 'paste',
        label: tr('csv.pasteCell', 'Paste into cell'),
        run: () => { void this.pasteCell(); },
      });
    }
    return actions;
  }

  private readonly gridPointerDown = (event: PointerEvent): void => {
    const cell = (event.target as HTMLElement).closest<HTMLDivElement>('.csv-cell[data-row]');
    if (!cell || event.button !== 0 || this.editing) return;
    this.draggingSelection = true; this.draggedSelection = false;
    this.selectCell(Number(cell.dataset.row), Number(cell.dataset.col), event.shiftKey);
    event.preventDefault();
  };
  private readonly gridPointerMove = (event: PointerEvent): void => {
    if (!this.draggingSelection || !(event.buttons & 1)) return;
    const cell = (event.target as HTMLElement).closest<HTMLDivElement>('.csv-cell[data-row]');
    if (!cell) return;
    this.draggedSelection = true;
    this.selectCell(Number(cell.dataset.row), Number(cell.dataset.col), true);
  };
  private readonly gridPointerUp = (): void => {
    this.draggingSelection = false;
  };
  private readonly gridClick = (event: MouseEvent): void => {
    if (this.draggedSelection) { this.draggedSelection = false; return; }
    const cell = (event.target as HTMLElement).closest<HTMLDivElement>('.csv-cell[data-row]');
    if (!cell || this.editing) return;
    this.selectCell(Number(cell.dataset.row), Number(cell.dataset.col), event.shiftKey);
    this.scroller.focus({ preventScroll: true });
  };
  private readonly gridDoubleClick = (event: MouseEvent): void => {
    const cell = (event.target as HTMLElement).closest<HTMLDivElement>('.csv-cell[data-row]');
    if (cell) this.beginEdit(Number(cell.dataset.row), Number(cell.dataset.col));
  };
  private readonly gridContextMenu = (event: MouseEvent): void => {
    const cell = (event.target as HTMLElement).closest<HTMLDivElement>('.csv-cell[data-row]');
    if (!cell) return;
    event.preventDefault();
    this.selectCell(Number(cell.dataset.row), Number(cell.dataset.col), event.shiftKey);
    const actions = this.contextActions();
    if (this.onContextMenu) this.onContextMenu(event, actions);
    else void this.copySelection('selection');
  };
  private readonly gridKeyDown = (event: KeyboardEvent): void => {
    // Enter 提交时编辑框已经移除，原事件仍会冒泡，不能在选中格上再次打开输入框。
    if (event.target instanceof HTMLTextAreaElement || event.isComposing) return;
    const mod = event.ctrlKey || event.metaKey;
    const key = event.key.toLowerCase();
    if (mod && key === 'c') {
      event.preventDefault(); void this.copySelection(); return;
    }
    if (mod && key === 'v') {
      event.preventDefault(); void this.pasteCell(); return;
    }
    if (mod && (key === 'y' || (key === 'z' && event.shiftKey))) {
      event.preventDefault(); this.redo(); return;
    }
    if (mod && key === 'z') {
      event.preventDefault(); this.undo(); return;
    }
    if (event.key === 'F2' || event.key === 'Enter') {
      event.preventDefault(); this.beginEdit(this.selection.focus.row, this.selection.focus.col); return;
    }
    if (event.key === 'Escape') { this.cancelEdit(); return; }
    if (event.key === ' ' && event.shiftKey) { event.preventDefault(); this.selectRow(this.selection.focus.row); }
  };

  private bindGrid(headerRow: HTMLDivElement): void {
    this.scroller.tabIndex = 0;
    this.scroller.addEventListener('pointerdown', this.gridPointerDown);
    this.scroller.addEventListener('pointermove', this.gridPointerMove);
    this.scroller.addEventListener('pointerup', this.gridPointerUp);
    this.scroller.addEventListener('pointercancel', this.gridPointerUp);
    this.scroller.addEventListener('click', this.gridClick);
    this.scroller.addEventListener('dblclick', this.gridDoubleClick);
    this.scroller.addEventListener('contextmenu', this.gridContextMenu);
    this.scroller.addEventListener('keydown', this.gridKeyDown);
    headerRow.addEventListener('click', this.gridClick);
    headerRow.addEventListener('dblclick', this.gridDoubleClick);
    headerRow.addEventListener('contextmenu', this.gridContextMenu);
  }

  /** 查找定位也走同一选择模型；不可见记录先滚动，再由虚拟渲染补齐。 */
  revealRecord(recordNo: number, col = 0): void {
    this.selectCell(recordNo, col);
    const first = this.provider.firstRowHeader ? 2 : 1;
    this.scroller.scrollTop = Math.max(0, (recordNo - first) * this.rowH);
    this.scrollColumnIntoView(col);
    this.renderedKey = '';
    void this.renderFn?.().then(() => this.paintSelection());
  }

  /** 命中列在横向视口外时滚入；已可见则不动，避免查找把已对准的列推走。 */
  private scrollColumnIntoView(col: number): void {
    const gutter = 48;
    let left = gutter;
    for (let c = 0; c < col; c++) left += this.columnWidths.get(c);
    const width = this.columnWidths.get(col);
    const viewLeft = this.scroller.scrollLeft + gutter;
    const viewRight = this.scroller.scrollLeft + this.scroller.clientWidth;
    if (left < viewLeft) this.scroller.scrollLeft = Math.max(0, left - gutter);
    else if (left + width > viewRight) {
      this.scroller.scrollLeft = Math.max(0, left + width - this.scroller.clientWidth);
    }
    this.syncHeaderScroll();
  }

  openFindBar(seed = ''): void { this.findBar?.show(seed); }
  findStep(direction: 1 | -1): void {
    if (!this.findBar) return;
    if (!this.findBar.visible) this.findBar.show();
    else if (direction === 1) this.findBar.stepNext(); else this.findBar.stepPrev();
  }

  private async runFind(needle: string, opts: ipc.FindOptions, dir: 1 | -1, jump: boolean): Promise<FindRunResult> {
    const providerFind = this.provider.find;
    if (!this.editSession || (!this.provider.supportsDelimiter && !providerFind)) {
      return { hit: null, counts: { total: 0, before: null } };
    }
    const key = JSON.stringify([needle, opts, this.provider.supportsDelimiter ? this.editSession.patchRevision : this.activeSheet]);
    if (key !== this.findKey) {
      const query = { ...opts, delim: this.delim, encodingName: this.encoding };
      if (providerFind) {
        const found = await providerFind(this.path, needle, query);
        this.findResult = {
          matches: found.matches.map(match => ({ recordNo: match.recordNo ?? match.row ?? 0, col: match.col })),
          truncated: found.truncated,
          scanned: found.scanned,
        };
      } else {
        this.findResult = await ipc.csvFind(this.path, needle, {
          ...query, baseText: this.editSession.baseText, expectedVersion: this.loadedDiskBaseline?.version,
        }, this.editSession.patches);
      }
      this.findKey = key; this.findIndex = -1;
      if (this.findResult.truncated && this.info) {
        const base = this.infoText();
        this.info.textContent = `${base} · ${t('cmp.searchTruncated')}`;
      }
    }
    const result = this.findResult ?? { matches: [], truncated: false, scanned: 0 };
    if (jump && result.matches.length) {
      this.findIndex = this.findIndex < 0 ? (dir === 1 ? 0 : result.matches.length - 1)
        : (this.findIndex + dir + result.matches.length) % result.matches.length;
      const match = result.matches[this.findIndex];
      this.revealRecord(match.recordNo, match.col);
      return { hit: { line: match.recordNo, col: match.col }, counts: { total: result.matches.length, before: this.findIndex } };
    }
    return { hit: null, counts: { total: result.matches.length, before: null } };
  }

  private beginEdit(row: number, col: number, resume = false): void {
    const session = this.editSession;
    if (!session || this.editing || !this.isRowEditable(row)) return;
    if (!resume && (session.pendingInput || this.isLocked?.() || (!session.canEdit && !session.isSaving))) return;
    const cell = this.host.querySelector<HTMLDivElement>(`.csv-cell[data-row="${row}"][data-col="${col}"]`);
    const base = this.resolveBaseCells(row);
    // 基准记录在进入编辑时定格：缓存是 8MiB LRU，编辑期间滚动会把这一行淘汰，提交时再取就是
    // 空基准——补丁只剩被编辑的这一列，保存后该记录其余字段全丢。投影激活时可从投影页缓存直接取远端行基准。
    if (!cell || !base) return;
    const input = document.createElement('textarea');
    const pending = session.pendingCell ?? { row, col, value: this.readCell(row, col), composing: false };
    session.pendingCell = pending;
    input.className = 'csv-cell-editor'; input.value = pending.value;
    input.readOnly = !!this.isLocked?.();
    input.setAttribute('aria-label', t('csv.editCell'));
    cell.replaceChildren(input); cell.classList.add('csv-editing');
    const editing = { input, pending, base: session.cellsFor(row, base), commitWanted: false };
    this.editing = editing;
    input.focus(); input.select();
    // 输入法组合中的文字不是最终值：组合期间不提交（保存、失焦都等组合结束），否则半截拼音 / 候选词会被写进文件
    input.addEventListener('input', () => { if (this.editing === editing) pending.value = input.value; });
    input.addEventListener('compositionstart', () => { if (this.editing === editing) pending.composing = true; });
    input.addEventListener('compositionend', () => {
      if (this.editing !== editing) return;
      pending.composing = false;
      pending.value = input.value;
      // 失焦先于组合结束的浏览器：失焦那次提交被组合挡下，这里补上
      if (document.activeElement !== input) this.commitEdit();
    });
    input.addEventListener('keydown', event => {
      if (this.editing !== editing || event.isComposing) return;
      if (event.key === 'Escape') { event.preventDefault(); this.cancelEdit(); }
      else if (event.key === 'Enter' && !event.shiftKey) { event.preventDefault(); this.commitEdit(); }
    });
    input.addEventListener('blur', () => {
      if (this.editing !== editing) return;
      pending.value = input.value;
      if (!pending.composing) this.commitEdit();
    });
  }

  /** 主动保存、关闭或换来源前由壳层检查。失焦计时器不能代替输入法确认。 */
  commitPendingEdit(): boolean {
    if (this.commitEdit()) return true;
    this.notice(t('csv.pendingInput'));
    return false;
  }

  /** 刷新表头行单元文字（首行解锁编辑或撤销/重做后原地更新，保留列宽拖拽手柄）。 */
  private refreshHeaderCells(): void {
    if (!this.headerRow || !this.provider.firstRowHeader) return;
    const container = this.headerInner ?? this.headerRow;
    container.querySelectorAll<HTMLDivElement>('.csv-cell[data-row="1"]').forEach(cell => {
      const col = Number(cell.dataset.col);
      if (!Number.isInteger(col)) return;
      const value = this.readCell(1, col);
      cell.title = value;
      const grip = cell.querySelector('.csv-col-grip');
      cell.replaceChildren(document.createTextNode(value), ...(grip ? [grip] : []));
    });
  }

  /** 补丁变动后原地同步投影页缓存与界面：保持 scrollTop 与当前投影列表不清空，并标记 staleOrder。 */
  private syncAfterMutation(recordNo: number): void {
    if (this.projection) {
      for (const rec of this.projection.pageCache.values()) {
        if (rec.no !== recordNo) continue;
        rec.cells = this.editSession ? [...this.editSession.cellsView(recordNo, rec.baseCells)] : [...rec.baseCells];
      }
      if (this.projection.sort !== undefined || this.projection.filters.length > 0) {
        this.projection.staleOrder = true;
      }
      if (this.reapplyProjBtn) this.reapplyProjBtn.hidden = !this.projection.staleOrder;
      if (this.info) this.info.textContent = this.infoText();
    }
    if (recordNo === 1) this.refreshHeaderCells();
    this.renderedKey = '';
    this.onDirtyChange?.();
    void this.renderFn?.().then(() => this.paintSelection());
  }

  /** 提交正在编辑的单元格；返回编辑框是否已收起。
   *  输入法组合中、或保存进行中时返回 false 并原样保留编辑框与输入（不丢、不截断）：
   *  组合结束后照常由 Enter / 失焦提交；保存期间挡下的提交记下，保存一结束就补上。 */
  private commitEdit(): boolean {
    const editing = this.editing;
    if (!editing || !this.editSession) return !this.editSession?.pendingInput;
    if (editing.pending !== this.editSession.pendingCell) return false;
    const { row, col, composing } = editing.pending;
    editing.pending.value = editing.input.value;
    if (composing) return false;
    if (!this.canEdit) { editing.commitWanted = true; return false; }
    const unchanged = (this.editSession.cellsView(row, editing.base)[col] ?? '') === editing.input.value;
    if (!unchanged && !this.editSession.edit(row, editing.base, col, editing.input.value)) return false;
    this.editSession.pendingCell = undefined;
    this.editing = undefined;
    if (unchanged) {
      if (row === 1) this.refreshHeaderCells();
      this.renderedKey = '';
      this.onDirtyChange?.();
      void this.renderFn?.().then(() => this.paintSelection());
    } else {
      this.syncAfterMutation(row);
    }
    return true;
  }
  private cancelEdit(): void {
    const editing = this.editing;
    if (!editing) return;
    if (this.editSession?.pendingCell === editing.pending) this.editSession.pendingCell = undefined;
    this.editing = undefined;
    if (editing.pending.row === 1) this.refreshHeaderCells();
    this.renderedKey = '';
    void this.renderFn?.();
  }
  undo(): boolean {
    if (!this.editSession || !this.canEdit || this.editing?.pending.composing) return false;
    this.cancelEdit();
    const patched = this.editSession.undo(row => this.resolveBaseCells(row) ?? []);
    if (!patched) return false;
    this.syncAfterMutation(patched.recordNo);
    return true;
  }
  redo(): boolean {
    if (!this.editSession || !this.canEdit || this.editing?.pending.composing) return false;
    this.cancelEdit();
    const patched = this.editSession.redo(row => this.resolveBaseCells(row) ?? []);
    if (!patched) return false;
    this.syncAfterMutation(patched.recordNo);
    return true;
  }
  async pasteCell(text?: string): Promise<boolean> {
    const session = this.editSession;
    if (!session || !this.canEdit || this.editing?.pending.composing) return false;
    const { row, col } = this.selection.focus;
    if (!this.isRowEditable(row)) return false;
    // 单元格只接收单个值：从 Excel 等复制单格时剪贴板文本带一个尾随换行，去掉；
    // 仍含制表符或换行的是多格表格内容，整块塞进一格会写出一个带引号的多行字段，明确拒绝
    const raw = text !== undefined ? text : await readClipboardText();
    if (text === undefined && raw.length === 0) return false;
    const value = raw.replace(/\n$/, '');
    if (/[\t\n]/.test(value)) {
      this.notice(t('csv.pasteMultiCellUnsupported'));
      return false;
    }
    if (this.editing) this.cancelEdit();
    let base = this.resolveBaseCells(row);
    if (!base) {
      const loaded = await this.loadRows(row, row);
      base = loaded?.get(row);
    }
    if (!base) return false;
    if (!session.edit(row, base, col, value)) return false;
    this.syncAfterMutation(row);
    return true;
  }
  paste(text?: string): Promise<boolean> {
    return this.pasteCell(text);
  }

  async save(backupKeep?: number) {
    if (!this.editSession) return null;
    if (this.isLocked?.()) throw new Error('CSV_EDIT_DISABLED');
    if (!this.commitPendingEdit()) throw new Error('CSV_PENDING_INPUT');
    try { return await this.editSession.save(backupKeep); }
    finally {
      // 保存期间按 Enter / 失焦被挡下的提交现在补上：这一格重新变脏，而不是静默丢弃
      if (this.editing?.commitWanted) this.commitEdit();
      this.onDirtyChange?.();
    }
  }

  /** 同类型改名后只换路径，已渲染的表格不重读。 */
  adoptPath(path: string): void {
    this.path = path;
    if (this.editSession) this.editSession.path = path;
  }

  async mount(session?: CsvEditSession, source?: { text: string; baseline: CsvDiskBaseline | null }): Promise<void> {
    if (session && session.path !== this.path) throw new Error('EXTERNAL_CHANGED');
    if (session) this.encoding = session.encoding;
    this.unsubscribeSaved?.();
    const generation = ++this.generation;
    this.findKey = '';
    this.findResult = undefined;
    this.findBar?.hide(); this.findBar?.el.remove(); this.findBar = undefined;
    this.host.innerHTML = '';
    const bar = document.createElement('div');
    bar.className = 'csv-bar';
    const back = document.createElement('button');
    back.textContent = t('csv.backToSource');
    back.addEventListener('click', () => { if (this.commitPendingEdit()) this.onBack(); });
    back.hidden = !this.provider.supportsSource;
    const info = document.createElement('span');
    this.info = info;
    bar.append(back, info);
    if (this.provider.supportsDelimiter) {
      const sortFilterBtn = document.createElement('button');
      sortFilterBtn.type = 'button';
      sortFilterBtn.className = 'csv-proj-btn';
      sortFilterBtn.textContent = t('csv.sortFilter');
      sortFilterBtn.addEventListener('click', () => this.openProjectionDialog());
      const reapplyBtn = document.createElement('button');
      reapplyBtn.type = 'button';
      reapplyBtn.className = 'csv-proj-reapply';
      reapplyBtn.textContent = tr('csv.reapplyView', 'Reapply');
      reapplyBtn.hidden = !this.projection?.staleOrder;
      reapplyBtn.addEventListener('click', () => { void this.reapplyProjection(); });
      const clearBtn = document.createElement('button');
      clearBtn.type = 'button';
      clearBtn.className = 'csv-proj-clear';
      clearBtn.textContent = t('csv.clearProjection');
      clearBtn.hidden = !this.projection;
      clearBtn.addEventListener('click', () => this.clearProjection());
      const exportBtn = document.createElement('button');
      exportBtn.type = 'button';
      exportBtn.className = 'csv-proj-export';
      exportBtn.textContent = t('csv.exportView');
      exportBtn.hidden = !this.projection;
      exportBtn.addEventListener('click', () => { void this.exportCurrentProjection(); });
      const headerLockLab = document.createElement('label');
      headerLockLab.className = 'tv-bar-cb csv-header-lock';
      const headerLockInput = document.createElement('input');
      headerLockInput.type = 'checkbox';
      headerLockInput.className = 'csv-header-toggle';
      headerLockInput.checked = this.provider.firstRowHeader;
      headerLockInput.addEventListener('change', () => {
        this.setHeaderEditable(!headerLockInput.checked);
      });
      headerLockLab.append(headerLockInput, document.createTextNode(tr('csv.hasHeader', 'First row as header')));
      this.reapplyProjBtn = reapplyBtn;
      this.clearProjBtn = clearBtn;
      this.exportProjBtn = exportBtn;
      this.headerLockInput = headerLockInput;
      bar.append(sortFilterBtn, reapplyBtn, clearBtn, exportBtn, headerLockLab);
    }
    this.host.appendChild(bar);

    const wrap = document.createElement('div');
    wrap.className = 'csv-wrap';
    this.scroller = document.createElement('div');
    this.scroller.className = 'csv-scroller';
    this.scroller.setAttribute('role', 'grid');
    this.scroller.setAttribute('aria-label', t('csv.table'));
    // 字号落表格正文（行内覆盖 body 继承；出厂 fs12 → 13px 观感不变）；
    // 重挂（setDelim）路径同样经过这里，显式字号不被重挂弹回
    this.scroller.style.fontSize = `${csvFontPx(this.fontSize)}px`;
    this.sizer = document.createElement('div');
    this.body = document.createElement('div');
    this.sizer.appendChild(this.body);
    this.scroller.appendChild(this.sizer);
    wrap.appendChild(this.scroller);
    this.host.appendChild(wrap);
    if (this.workbook) this.host.classList.add('csv-workbook');
    else this.host.classList.remove('csv-workbook');

    // Rust 按完整首记录识别，表头引号内换行不能被首物理行截断。
    const delimiter = session && session !== this.editSession ? session.delimiter : this.delimOverride ?? '';
    const firstBatch = await this.records(1, 40, delimiter, session, source).catch(err => {
      const parsed = parseError(err);
      info.textContent = parsed.code === 'TOO_LARGE' ? t('csv.tooLarge') : tf('err.readFail', errorText(err));
      return null;
    });
    if (generation !== this.generation || !firstBatch) return;
    const version = firstBatch.version;
    let baseline: CsvDiskBaseline | null = source ? source.baseline : version
      ? { len: version.len, modifiedMs: version.modifiedMs, version } : null;
    if (!session && !source && !version && this.provider.supportsDelimiter) {
      // 纯记录提供器的旧测试/嵌入方可能没有 stat 适配；真实 CSV 路径失败时保持只读。
      try {
        const { len, modifiedMs } = await ipc.fileStat(this.path);
        baseline = { len, modifiedMs };
      } catch { baseline = null; }
    }
    if (generation !== this.generation) return;
    this.delim = firstBatch.delimiter;
    if (session) {
      this.editSession = session;
      session.delimiter = this.delim;
    } else {
      const text = source?.text ?? firstBatch.baseText;
      const editable = this.provider.supportsDelimiter && (baseline ? baseline.len <= CSV_EDIT_LIMIT : !!source);
      this.editSession = new CsvEditSession(this.path, this.encoding, this.delim, baseline, editable, undefined,
        text === undefined ? undefined : { text, dirty: !!source }, !this.provider.firstRowHeader);
    }
    if (this.headerLockInput) this.headerLockInput.checked = !this.editSession.headerEditable;
    if (!firstBatch.records.length) {
      info.textContent = t(this.workbook ? 'csv.emptySheet' : 'csv.empty');
      return;
    }
    this.cache = new Map<number, string[]>();
    this.numericSeen.clear();
    this.numericTainted.clear();
    this.numericCols.clear();
    this.findBar = new FindBar({ run: (needle, opts, dir, _count, jump) => this.runFind(needle, opts, dir, jump) });
    this.findBar.el.classList.add('csv-find');
    this.host.querySelector('.csv-bar')?.after(this.findBar.el);
    this.header = this.provider.firstRowHeader ? firstBatch.records[0].cells :
      Array.from({ length: Math.max(...firstBatch.records.map(r => r.cells.length)) }, (_, i) => columnLabel(i));
    this.total = Math.max(firstBatch.total, 1);
    this.rawTotal = this.total;
    this.maxCols = this.header.length;
    info.textContent = this.infoText();
    const headerRow = document.createElement('div');
    headerRow.className = 'csv-header';
    headerRow.setAttribute('role', 'row');
    headerRow.setAttribute('aria-rowindex', '1');
    headerRow.style.fontSize = `${csvFontPx(this.fontSize)}px`;
    this.headerRow = headerRow;
    if (this.workbook) {
      const inner = document.createElement('div');
      inner.className = 'csv-header-inner';
      headerRow.appendChild(inner);
      this.headerInner = inner;
      const corner = document.createElement('div');
      corner.className = 'csv-corner';
      corner.setAttribute('aria-hidden', 'true');
      wrap.insertBefore(corner, this.scroller);
      this.corner = corner;
      this.corner.dataset.role = 'corner';
      const namebox = document.createElement('span');
      namebox.className = 'csv-namebox';
      bar.appendChild(namebox);
      this.namebox = namebox;
      this.paintNamebox();
    }
    wrap.insertBefore(headerRow, this.scroller);
    if (this.sheetNames.length) this.paintSheetBar();
    this.bindGrid(headerRow);
    this.columnWidths.ensure(this.maxCols, this.header, firstBatch.records.map(record => record.cells), csvFontPx(this.fontSize));

    this.sizer.style.height = `${(this.total + 1) * this.rowH}px`;
    const cache = this.cache;
    const sizes = new Map<number, number>();
    let cacheBytes = 0;
    const cacheRecord = (no: number, cells: string[]) => {
      cacheBytes -= sizes.get(no) ?? 0;
      cache.delete(no);
      cache.set(no, cells);
      const bytes = cells.reduce((n, value) => n + value.length * 2, 0);
      sizes.set(no, bytes);
      cacheBytes += bytes;
      while (cacheBytes > 8 * 1024 * 1024 && cache.size > 1) {
        const first = cache.keys().next();
        if (first.done) break;
        const oldest = first.value;
        cacheBytes -= sizes.get(oldest) ?? 0;
        cache.delete(oldest);
        sizes.delete(oldest);
      }
    };
    this.unsubscribeSaved = this.editSession.onSaved(patches => {
      for (const { recordNo, cells } of patches) {
        if (recordNo === 1 && this.provider.firstRowHeader) this.header = [...cells];
        if (cache.has(recordNo)) cacheRecord(recordNo, cells);
        if (this.projection) {
          for (const rec of this.projection.pageCache.values()) {
            if (rec.no === recordNo) {
              rec.baseCells = [...cells];
              rec.cells = [...cells];
            }
          }
        }
      }
    });
    const firstRecord = this.provider.firstRowHeader ? 2 : 1;
    // 行 DOM 复用池：key = 记录号；每次 mount 私有（与 cache 同生命周期）
    const rowPool = new Map<number, HTMLDivElement>();
    this.formulaCols.clear();
    const rememberRecord = (record: ipc.CsvRecord) => {
      if (record.no < firstRecord) return;
      cacheRecord(record.no, record.cells);
      const formulaCols = (record as ipc.CsvRecord & { f?: number[] }).f;
      if (this.workbook && formulaCols?.length) this.formulaCols.set(record.no, new Set(formulaCols));
    };
    for (const r of firstBatch.records) rememberRecord(r);
    let renderVersion = 0;
    const render = async () => {
      if (generation !== this.generation || this.editing?.pending.composing) return;
      const from = Math.max(firstRecord, Math.min(this.total, Math.floor(this.scroller.scrollTop / this.rowH)));
      const visible = Math.ceil(this.scroller.clientHeight / this.rowH) + 10;
      const to = Math.min(this.total, from + visible);
      const key = `${from}-${to}`;
      if (key === this.renderedKey) return;
      this.renderedKey = key;
      const version = ++renderVersion;
      if (this.projection) {
        const proj = this.projection;
        const offset = Math.max(0, from - firstRecord);
        const count = Math.max(0, to - from + 1);
        const needFetch = (() => {
          for (let i = 0; i < count; i++) if (!proj.pageCache.has(offset + i)) return true;
          return false;
        })();
        if (needFetch) {
          try {
            const page = await ipc.csvProjectPage(proj.viewId, proj.patchRevision, offset, Math.max(1, count));
            if (generation !== this.generation || version !== renderVersion || this.projection !== proj) return;
            for (let i = 0; i < page.records.length; i++) {
              const raw = required(page.records[i]);
              const baseCells = [...raw.cells];
              const effective = this.editSession ? [...this.editSession.cellsView(raw.no, baseCells)] : [...baseCells];
              proj.pageCache.set(offset + i, { no: raw.no, cells: effective, baseCells });
            }
          } catch (error) {
            if (generation !== this.generation || version !== renderVersion) return;
            if (parseError(error).code === 'CSV_PROJECTION_STALE') {
              this.clearProjection(true);
              return;
            }
            this.renderedKey = '';
            info.textContent = tf('err.readFail', errorText(error));
            this.body.replaceChildren();
            return;
          }
        }
        const cols = this.maxCols;
        const frag = document.createDocumentFragment();
        const ariaBase = proj.hasHeader ? 2 : 1;
        for (let i = 0; i < count; i++) {
          const rec = proj.pageCache.get(offset + i);
          if (!rec) break;
          const row = document.createElement('div');
          row.className = 'csv-row';
          row.setAttribute('role', 'row');
          row.setAttribute('aria-rowindex', String(offset + i + ariaBase));
          row.style.height = `${this.rowH}px`;
          row.style.lineHeight = `${this.rowH}px`;
          row.style.top = `${i * this.rowH}px`;
          const liveCells = this.editSession?.cellsView(rec.no, rec.baseCells) ?? rec.cells;
          for (let c = 0; c < cols; c++) {
            const cell = document.createElement('div');
            cell.className = 'csv-cell';
            cell.dataset.row = String(rec.no);
            cell.dataset.col = String(c);
            cell.style.width = `${this.columnWidths.get(c)}px`;
            cell.setAttribute('role', 'gridcell');
            const val = liveCells[c] ?? '';
            cell.textContent = val;
            cell.title = val;
            cell.classList.toggle('csv-selected', this.selection.contains(rec.no, c));
            row.appendChild(cell);
          }
          frag.appendChild(row);
        }
        this.body.style.transform = `translateY(${(from - firstRecord) * this.rowH}px)`;
        this.body.replaceChildren(frag);
        this.refreshHeaderCells();
        this.paintSelection();
        if (info) info.textContent = this.infoText();
        return;
      }
      const missing: number[] = [];
      for (let n = from; n <= to; n++) if (!cache.has(n)) missing.push(n);
      if (missing.length) {
        try {
          const got = await this.records(missing[0], missing[missing.length - 1], this.delim, this.editSession);
          if (generation !== this.generation || version !== renderVersion) return;
          for (const r of got.records) rememberRecord(r);
          if (got.total !== this.total) {
            this.total = got.total;
            this.sizer.style.height = `${(this.total + 1) * this.rowH}px`;
          }
          info.textContent = got.records.length && got.records[got.records.length - 1].no < missing[missing.length - 1]
            ? t('csv.windowLimited')
            : this.infoText();
        } catch (error) {
          if (generation !== this.generation || version !== renderVersion) return;
          this.renderedKey = '';
          info.textContent = tf('err.readFail', errorText(error));
          this.body.replaceChildren();
          return;
        }
      }
      //  边界表：列数不齐按当前窗口最大列数渲染（表头补空、窄行缺位为空）；
      // maxCols 单调扩列——滚出更宽行后再滚回不缩列，避免表头/网格反复跳动
      let windowCols = this.maxCols;
      for (let n = from; n <= to; n++) { const cs = cache.get(n); if (cs && cs.length > windowCols) windowCols = cs.length; }
      if (windowCols > this.maxCols) {
        this.maxCols = windowCols;
        if (this.workbook) {
          for (let i = this.header.length; i < windowCols; i++) this.header.push(columnLabel(i));
        }
        info.textContent = this.infoText();
      }
      const cols = this.maxCols;
      // 行 DOM 复用池：按记录号 key 复用行元素，窗口平移时只更新
      // className/textContent（列结构稳定，格子增删到 cols 即可），不再整窗 createElement
      const frag = document.createDocumentFragment();
      const pending: Array<{ row: HTMLDivElement; cells: string[]; no: number }> = [];
      const keep = new Set<number>();
      for (let n = from; n <= to; n++) {
        const cells = cache.get(n);
        if (!cells) break;
        keep.add(n);
        let row = rowPool.get(n);
        if (!row) {
          row = document.createElement('div');
          rowPool.set(n, row);
        }
        // xlsx 口径（firstRowHeader=false）：逻辑首记录即用户可见表头——按表头观感呈现（designer S2）
        row.className = n === firstRecord && !this.provider.firstRowHeader ? 'csv-row csv-first' : 'csv-row';
        row.setAttribute('role', 'row');
        row.setAttribute('aria-rowindex', String(this.provider.firstRowHeader ? n : n + 1));
        // 行内覆盖 styles.css 24px 基准（行高随字号派生）
        row.style.height = `${this.rowH}px`;
        row.style.lineHeight = `${this.rowH}px`;
        // (BUG-1 修复) absolute 兄弟的静态位假设在 Chromium 不成立；
        // 显式 top 定位，每次复用按窗口内偏移重设，窗口起点由 body 的 translateY 处理。
        row.style.top = `${(n - from) * this.rowH}px`;
        row.replaceChildren();
        pending.push({ row, cells, no: n });
        frag.appendChild(row);
      }
      this.body.style.transform = `translateY(${(from - firstRecord) * this.rowH}px)`;
      this.body.replaceChildren(frag);
      if (this.workbook) this.recomputeNumeric(pending.map(item => item.cells));
      (this.headerInner ?? headerRow).replaceChildren();
      this.columnWidths.ensure(cols, this.header, pending.map(item => item.cells), csvFontPx(this.fontSize));
      if (this.workbook) {
        const width = this.rowWidth(cols);
        this.sizer.style.minWidth = `${width}px`;
        for (const item of pending) {
          item.row.style.width = `${width}px`;
          item.row.style.right = 'auto';
        }
      }
      renderColumnBatches(cols, (start, end) => {
        for (const item of [{ row: headerRow, cells: this.header, no: 1 }, ...pending]) {
          const { row, no } = item;
          const header = row === headerRow;
          const batch = document.createDocumentFragment();
          if (this.workbook && start === 0 && !header && !row.querySelector('.csv-gutter')) {
            const gutter = document.createElement('div');
            gutter.className = 'csv-gutter';
            gutter.dataset.no = String(no);
            gutter.setAttribute('aria-hidden', 'true');
            row.insertBefore(gutter, row.firstChild);
          }
          for (let c = start; c < end; c++) {
            const cell = document.createElement('div');
            cell.className = 'csv-cell';
            if (this.workbook && !header && this.numericCols.has(c)) cell.classList.add('csv-num');
            cell.dataset.row = String(header ? 1 : no);
            cell.dataset.col = String(c);
            cell.style.width = `${this.columnWidths.get(c)}px`;
            cell.setAttribute('role', header ? 'columnheader' : 'gridcell');
            const value = header ? (this.provider.firstRowHeader ? this.readCell(1, c) : item.cells[c] ?? '') : this.readCell(no, c);
            if (this.workbook && !header && this.formulaCols.get(no)?.has(c)) {
              cell.classList.add('csv-formula');
              const sign = document.createElement('span');
              sign.className = 'csv-formula-sign';
              sign.textContent = value.startsWith('=') ? '=' : '';
              cell.append(sign, document.createTextNode(value.startsWith('=') ? value.slice(1) : value));
            } else {
              cell.textContent = value;
            }
            cell.title = value;
            cell.classList.toggle('csv-selected', this.selection.contains(header ? 1 : no, c));
            if (header) {
              const grip = document.createElement('span');
              grip.className = 'csv-col-grip'; grip.setAttribute('aria-hidden', 'true');
              grip.addEventListener('mousedown', event => {
                event.preventDefault(); event.stopPropagation();
                const startX = event.clientX; const initial = this.columnWidths.get(c);
                const move = (moveEvent: MouseEvent) => {
                  this.columnWidths.resize(c, initial + moveEvent.clientX - startX);
                  this.host.querySelectorAll<HTMLElement>(`.csv-cell[data-col="${c}"]`).forEach(target => { target.style.width = `${this.columnWidths.get(c)}px`; });
                };
                const up = () => {
                  document.removeEventListener('mousemove', move); document.removeEventListener('mouseup', up);
                };
                document.addEventListener('mousemove', move); document.addEventListener('mouseup', up, { once: true });
              });
              grip.addEventListener('dblclick', event => {
                event.preventDefault(); event.stopPropagation();
                this.columnWidths.fit(c, this.header[c] ?? '', pending.map(rowItem => rowItem.cells), csvFontPx(this.fontSize));
                this.host.querySelectorAll<HTMLElement>(`.csv-cell[data-col="${c}"]`).forEach(target => { target.style.width = `${this.columnWidths.get(c)}px`; });
              });
              cell.append(grip);
            }
            batch.appendChild(cell);
          }
          (header ? this.headerInner ?? headerRow : row).appendChild(batch);
        }
        this.paintSelection();
      }, () => generation === this.generation && version === renderVersion);
      // 池有界：远端旧行淘汰（插入序最旧优先），上限约两窗口
      const poolCap = Math.max(keep.size * 2, 64);
      if (rowPool.size > poolCap) {
        for (const key of rowPool.keys()) {
          if (rowPool.size <= poolCap) break;
          if (!keep.has(key)) rowPool.delete(key);
        }
      }
    };
    // 滚动 rAF 节流：帧内首个 scroll 事件立即渲染（保交互即时性），
    // 同帧后续事件合并为帧尾一次补渲染——连续滚动时每帧至多两次 render 调用
    // （render 自带 renderedKey 去重，窗口未变即空转返回）。
    let scrollRenderQueued = false;
    let scrollRenderPending = false;
    const renderFromScroll = () => {
      if (scrollRenderQueued) {
        scrollRenderPending = true;
        return;
      }
      scrollRenderQueued = true;
      void render();
      requestAnimationFrame(() => {
        scrollRenderQueued = false;
        if (scrollRenderPending) {
          scrollRenderPending = false;
          renderFromScroll();
        }
      });
    };
    this.scroller.addEventListener('scroll', () => {
      this.syncHeaderScroll();
      renderFromScroll();
    }, { passive: true });
    // 重挂路径（setDelim）会重建 body，renderedKey 必须一并失效——
    // 否则重挂后首个 render() 命中旧 key 直接跳过，表格只剩表头没有数据行
    this.renderedKey = '';
    // setFontSize 经此引用触发重渲染（render 是挂载点局部闭包，持 cache）
    this.renderFn = render;
    const pending = session?.pendingCell;
    if (pending) this.scroller.scrollTop = Math.max(0, (pending.row - firstRecord) * this.rowH);
    await render();
    if (generation !== this.generation) return;
    if (pending) this.beginEdit(pending.row, pending.col, true);
    else this.applyPendingScroll();
  }

  destroy(): void {
    this.generation++;
    // 编辑框随宿主移出 DOM 时不派发 blur：不主动提交，正在输入的这一格就丢了
    this.commitEdit();
    this.projDialog?.close();
    this.projDialog = undefined;
    this.projection = undefined;
    this.reapplyProjBtn = undefined;
    this.clearProjBtn = undefined;
    this.exportProjBtn = undefined;
    this.headerLockInput = undefined;
    this.renderFn = null;
    this.unsubscribeSaved?.();
    this.unsubscribeSaved = undefined;
    this.editing = undefined;
    clearTimeout(this.noticeTimer);
    this.info = undefined;
    this.findBar?.hide(); this.findBar?.el.remove(); this.findBar = undefined;
  }

  private clearProjection(stale = false): void {
    this.projection = undefined;
    this.total = this.rawTotal;
    if (this.reapplyProjBtn) this.reapplyProjBtn.hidden = true;
    if (this.clearProjBtn) this.clearProjBtn.hidden = true;
    if (this.exportProjBtn) this.exportProjBtn.hidden = true;
    if (this.sizer) this.sizer.style.height = `${(this.total + 1) * this.rowH}px`;
    if (this.scroller) this.scroller.scrollTop = 0;
    this.renderedKey = '';
    if (this.info) this.info.textContent = this.infoText();
    if (stale) this.notice(t('csv.projectionStale'));
    void this.renderFn?.();
  }

  private async exportCurrentProjection(): Promise<void> {
    let proj = this.projection;
    if (!proj) return;
    if (proj.staleOrder) {
      const refreshed = await this.reapplyProjection();
      if (!refreshed || !this.projection) return;
      proj = this.projection;
    }
    try {
      const { save: saveDialog } = await import('@tauri-apps/plugin-dialog');
      const dot = this.path.lastIndexOf('.');
      const defaultPath = dot > 0 ? `${this.path.slice(0, dot)}-view${this.path.slice(dot)}` : `${this.path}-view.csv`;
      const target = await saveDialog({ defaultPath });
      if (!target) return;
      const count = await ipc.csvExportView(proj.viewId, proj.patchRevision, target, this.path, proj.hasHeader, false);
      this.notice(tf('csv.exportViewDone', count, target));
    } catch (error) {
      this.notice(tf('err.saveAsFail', errorText(error)));
    }
  }

  private async applyProjection(values: CsvProjectionFormValues): Promise<boolean> {
    const session = this.editSession;
    if (!session) return true;
    this.setHeaderEditable(!values.hasHeader);
    if (!values.sort && values.filters.length === 0) {
      this.clearProjection();
      return true;
    }
    try {
      const summary = await ipc.csvProject({
        path: this.path,
        encodingName: this.encoding,
        delim: this.delim,
        hasHeader: values.hasHeader,
        sort: values.sort,
        filters: values.filters,
        patchRevision: session.patchRevision,
        baseText: session.baseText,
        expectedVersion: session.loadedDiskBaseline?.version,
        overlay: session.patches,
      });
      this.projection = {
        viewId: summary.viewId,
        patchRevision: summary.patchRevision,
        total: summary.total,
        matched: summary.matched,
        filterColumn: values.filterColumn,
        filterOp: values.filterOp,
        filterValue: values.filterValue,
        filterMin: values.filterMin,
        filterMax: values.filterMax,
        sortColumn: values.sortColumn,
        sortDir: values.sortDir,
        sortKind: values.sortKind,
        hasHeader: summary.hasHeader,
        staleOrder: false,
        sort: values.sort,
        filters: values.filters,
        pageCache: new Map(),
      };
      const headerOffset = summary.hasHeader ? 1 : 0;
      this.total = summary.matched + headerOffset;
      this.sizer.style.height = `${(this.total + 1) * this.rowH}px`;
      this.scroller.scrollTop = 0;
      if (this.reapplyProjBtn) this.reapplyProjBtn.hidden = true;
      if (this.clearProjBtn) this.clearProjBtn.hidden = false;
      if (this.exportProjBtn) this.exportProjBtn.hidden = false;
      this.renderedKey = '';
      if (this.info) this.info.textContent = this.infoText();
      void this.renderFn?.();
      return true;
    } catch (error) {
      this.notice(tf('err.readFail', errorText(error)));
      return false;
    }
  }

  private reapplyProjection(): Promise<boolean> {
    const proj = this.projection;
    if (!proj) return Promise.resolve(false);
    return this.applyProjection({
      filterColumn: proj.filterColumn,
      filterOp: proj.filterOp,
      filterValue: proj.filterValue,
      filterMin: proj.filterMin,
      filterMax: proj.filterMax,
      sortColumn: proj.sortColumn,
      sortDir: proj.sortDir,
      sortKind: proj.sortKind,
      hasHeader: proj.hasHeader,
      sort: proj.sort,
      filters: proj.filters,
    });
  }

  private openProjectionDialog(): void {
    if (!this.editSession || !this.openOverlayDialog) return;
    this.projDialog?.close();
    const active = this.projection;
    const mask = openCsvProjectionDialog({
      headers: this.header,
      colCount: Math.max(1, this.maxCols),
      columnLabel,
      initial: active
        ? {
          filterColumn: active.filterColumn,
          filterOp: active.filterOp,
          filterValue: active.filterValue,
          filterMin: active.filterMin,
          filterMax: active.filterMax,
          sortColumn: active.sortColumn,
          sortDir: active.sortDir,
          sortKind: active.sortKind,
          hasHeader: active.hasHeader,
        }
        : { hasHeader: !this.headerEditable },
      openOverlayDialog: this.openOverlayDialog,
      onApply: values => this.applyProjection(values),
      onClose: () => {
        if (this.projDialog === mask) this.projDialog = undefined;
      },
    });
    this.projDialog = mask;
  }

  /** 当前分隔符（工具栏「分隔符 ▾」显示用） */
  get delimiter(): string {
    return this.delim;
  }

  get supportsDelimiter(): boolean { return this.provider.supportsDelimiter; }

  /** 工作簿底部标签栏。路由层在每次重挂载后调用；方向键在标签间移动，Enter / Space / 点击触发切换。 */
  setSheetBar(names: readonly string[], active: number, onPick: (index: number) => void): void {
    this.sheetNames = [...names];
    this.activeSheet = Math.max(0, Math.min(active, Math.max(0, names.length - 1)));
    this.onPickSheet = onPick;
    if (this.workbook) this.paintSheetBar();
  }

  getScrollPos(): { top: number; left: number } {
    return { top: this.scroller?.scrollTop ?? 0, left: this.scroller?.scrollLeft ?? 0 };
  }

  /** 重建后恢复该工作表离开时的滚动位置。未挂载时记下，挂载完成后再落。 */
  restoreScroll(pos: { top: number; left: number }): void {
    this.pendingScroll = {
      top: Number.isFinite(pos.top) ? Math.max(0, pos.top) : 0,
      left: Number.isFinite(pos.left) ? Math.max(0, pos.left) : 0,
    };
    this.applyPendingScroll();
  }

  private pendingScroll?: { top: number; left: number };

  private applyPendingScroll(): void {
    if (!this.scroller || !this.pendingScroll) return;
    this.scroller.scrollTop = this.pendingScroll.top;
    this.scroller.scrollLeft = this.pendingScroll.left;
    this.syncHeaderScroll();
    this.pendingScroll = undefined;
    this.renderedKey = '';
    void this.renderFn?.();
  }

  private syncHeaderScroll(): void {
    if (this.headerInner && this.scroller) this.headerInner.style.transform = `translateX(${-this.scroller.scrollLeft}px)`;
  }

  private paintNamebox(): void {
    if (!this.namebox || !this.workbook) return;
    const focus = this.selection.focus;
    this.namebox.textContent = `${columnLabel(focus.col)}${focus.row}`;
  }

  private rowWidth(cols: number): number {
    let width = 48;
    for (let c = 0; c < cols; c++) width += this.columnWidths.get(c);
    return width;
  }

  /** 已见过非空格子的列 / 已见过非数值格子的列：数值列判定对每个格子只做一次。 */
  private numericSeen = new Set<number>();
  private numericTainted = new Set<number>();

  /** 数值列 = 已加载的非空格子全是数值 / 日期。只看本次渲染窗口：滚动时不再每次重扫整个缓存 × 列
   *  （缓存可到 8MiB 文本，逐格跑正则会让滚动卡顿）；见过的非数值格子把该列永久排除，结论与全量扫描一致。 */
  private recomputeNumeric(rows: readonly string[][]): void {
    for (const cells of rows) {
      for (let c = 0; c < cells.length; c++) {
        if (this.numericTainted.has(c)) continue;
        const text = cells[c]?.trim() ?? '';
        if (!text) continue;
        this.numericSeen.add(c);
        if (!NUM_RE.test(text) && !DATE_RE.test(text)) this.numericTainted.add(c);
      }
    }
    this.numericCols.clear();
    for (const c of this.numericSeen) if (!this.numericTainted.has(c)) this.numericCols.add(c);
  }

  private paintSheetBar(): void {
    this.sheetBar?.remove();
    if (!this.sheetNames.length || !this.host) return;
    const bar = document.createElement('div');
    bar.className = 'csv-tabs';
    bar.setAttribute('role', 'tablist');
    bar.addEventListener('keydown', event => {
      const buttons = [...bar.querySelectorAll<HTMLButtonElement>('.csv-tab')];
      const current = buttons.indexOf(document.activeElement as HTMLButtonElement);
      if (current < 0) return;
      let next = current;
      if (event.key === 'ArrowRight' || event.key === 'ArrowDown') next = (current + 1) % buttons.length;
      else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') next = (current - 1 + buttons.length) % buttons.length;
      else if (event.key === 'Home') next = 0;
      else if (event.key === 'End') next = buttons.length - 1;
      else if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        this.pickSheet(current);
        return;
      } else return;
      event.preventDefault();
      buttons[next]?.focus();
      buttons.forEach((button, index) => { button.tabIndex = index === next ? 0 : -1; });
    });
    this.sheetNames.forEach((name, index) => {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'csv-tab';
      button.textContent = name;
      button.setAttribute('role', 'tab');
      button.tabIndex = index === this.activeSheet ? 0 : -1;
      button.setAttribute('aria-selected', String(index === this.activeSheet));
      if (index === this.activeSheet) button.classList.add('active');
      button.addEventListener('click', () => this.pickSheet(index));
      bar.appendChild(button);
    });
    const wrap = this.host.querySelector('.csv-wrap');
    (wrap ?? this.host).appendChild(bar);
    this.sheetBar = bar;
    bar.querySelector<HTMLButtonElement>('.csv-tab.active')?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
  }

  private pickSheet(index: number): void {
    if (index === this.activeSheet) return;
    this.onPickSheet?.(index);
  }

  /** 切换分隔符并整表重析 */
  setDelim(delim: string): void {
    if (!this.supportsDelimiter) return;
    if (!this.commitPendingEdit() || this.dirty || this.editSession?.isSaving) return;
    // 先记显式选择再重挂——不能只写 this.delim，mount() 开头的嗅探会把它盖回去，
    // 「分隔符▾」点什么都弹回嗅探值（实测逗号文件选分号后表头/列数纹丝不动）。
    this.delimOverride = delim;
    if (delim === this.delim) return;
    void this.mount(this.editSession);
  }

  /** 设置字号（CSV 行高派生）。
   *  行高/虚拟滚动（from/visible/translateY/sizer 总高）全部按新行高重算并重渲染；
   *  首可见记录号保持。幂等：重复同值调用无副作用；mount 前调用仅记录，挂载时生效。 */
  setFontSize(fs: number): void {
    const v = clampFontSize(fs);
    if (v === this.fontSize) return;
    const oldRowH = this.rowH;
    this.fontSize = v;
    this.rowH = csvRowHeight(v);
    if (!this.scroller) return; // 未挂载：mount 会按 this.fontSize/this.rowH 落地
    const firstRec = Math.floor(this.scroller.scrollTop / oldRowH);
    this.scroller.style.fontSize = `${csvFontPx(v)}px`;
    if (this.headerRow) this.headerRow.style.fontSize = `${csvFontPx(v)}px`;
    this.sizer.style.height = `${(this.total + 1) * this.rowH}px`;
    this.scroller.scrollTop = firstRec * this.rowH;
    this.renderedKey = ''; // 行内行高已变：即便 from/to 区间同值也必须重建行
    void this.renderFn?.();
  }
}
