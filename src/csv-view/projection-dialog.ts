// CSV 排序/筛选投影配置对话框：独立配置「排序列 + 方向/类型」与「筛选方式 + 筛选列 + 条件值」，
// 每次打开按当前生效的 CsvProjectionState 完整回显。
import { t } from '../common/i18n';
import type * as ipc from '../common/ipc';

const tr = (k: string, fb: string): string => {
  const v = t(k);
  return v === k ? fb : v;
};

export type CsvFilterOp = 'none' | 'eq' | 'contains' | 'empty' | 'numericRange';
export type CsvSortDir = 'none' | 'asc' | 'desc';

export interface CsvProjectionPageRecord {
  no: number;
  cells: string[];
  /** 后端原始基准行（未叠加本地补丁），用于远端行撤销时还原基准值。 */
  baseCells: string[];
}

export interface CsvProjectionState {
  viewId: string;
  patchRevision: number;
  total: number;
  matched: number;
  filterColumn: number | null;
  filterOp: CsvFilterOp;
  filterValue: string;
  filterMin: string;
  filterMax: string;
  sortColumn: number | null;
  sortDir: CsvSortDir;
  sortKind: 'text' | 'numeric';
  hasHeader: boolean;
  staleOrder: boolean;
  sort?: ipc.CsvSortSpec;
  filters: ipc.CsvFilterCondition[];
  pageCache: Map<number, CsvProjectionPageRecord>;
}

export interface CsvProjectionFormValues {
  filterColumn: number | null;
  filterOp: CsvFilterOp;
  filterValue: string;
  filterMin: string;
  filterMax: string;
  sortColumn: number | null;
  sortDir: CsvSortDir;
  sortKind: 'text' | 'numeric';
  hasHeader: boolean;
  sort?: ipc.CsvSortSpec;
  filters: ipc.CsvFilterCondition[];
}

export interface CsvProjectionDialogOptions {
  headers: readonly string[];
  colCount: number;
  columnLabel: (index: number) => string;
  initial: Partial<CsvProjectionFormValues>;
  openOverlayDialog: (title: string, body: HTMLElement, onClose: () => void) => HTMLElement & { close(): void };
  onApply: (values: CsvProjectionFormValues) => Promise<boolean>;
  onClose: () => void;
}

function makeColumnSelect(headers: readonly string[], colCount: number, columnLabel: (i: number) => string, role: string): HTMLSelectElement {
  const select = document.createElement('select');
  select.className = 'dlg-input';
  select.dataset.role = role;
  const total = Math.max(1, colCount);
  for (let c = 0; c < total; c++) {
    const option = document.createElement('option');
    option.value = String(c);
    option.textContent = headers[c] ? `${columnLabel(c)}: ${headers[c]}` : columnLabel(c);
    select.appendChild(option);
  }
  return select;
}

function makeField(label: string, control: HTMLElement): HTMLLabelElement {
  const field = document.createElement('label');
  field.className = 'form-field';
  const caption = document.createElement('span');
  caption.textContent = label;
  control.setAttribute('aria-label', label);
  field.append(caption, control);
  return field;
}

export function openCsvProjectionDialog(opts: CsvProjectionDialogOptions): HTMLElement & { close(): void } {
  const body = document.createElement('div');
  body.className = 'ov-body dlg-form csv-proj-dlg';

  const sortColSel = makeColumnSelect(opts.headers, opts.colCount, opts.columnLabel, 'sort-col');
  const sortDirSel = document.createElement('select');
  sortDirSel.className = 'dlg-input';
  sortDirSel.dataset.role = 'sort-dir';
  for (const [val, label] of [['none', t('csv.sortNone')], ['asc', t('csv.sortAsc')], ['desc', t('csv.sortDesc')]] as const) {
    const option = document.createElement('option');
    option.value = val;
    option.textContent = label;
    sortDirSel.appendChild(option);
  }
  const sortKindSel = document.createElement('select');
  sortKindSel.className = 'dlg-input';
  sortKindSel.dataset.role = 'sort-kind';
  for (const [val, label] of [['text', t('csv.sortText')], ['numeric', t('csv.sortNumeric')]] as const) {
    const option = document.createElement('option');
    option.value = val;
    option.textContent = label;
    sortKindSel.appendChild(option);
  }

  const filterOpSel = document.createElement('select');
  filterOpSel.className = 'dlg-input';
  filterOpSel.dataset.role = 'filter-op';
  for (const [val, label] of [
    ['none', t('csv.filterNone')],
    ['contains', t('csv.filterContains')],
    ['eq', t('csv.filterEq')],
    ['empty', t('csv.filterEmpty')],
    ['numericRange', t('csv.filterRange')],
  ] as const) {
    const option = document.createElement('option');
    option.value = val;
    option.textContent = label;
    filterOpSel.appendChild(option);
  }
  const filterColSel = makeColumnSelect(opts.headers, opts.colCount, opts.columnLabel, 'filter-col');

  const valInput = document.createElement('input');
  valInput.className = 'dlg-input';
  valInput.type = 'text';
  valInput.dataset.role = 'filter-value';
  const minInput = document.createElement('input');
  minInput.className = 'dlg-input';
  minInput.type = 'number';
  minInput.dataset.role = 'filter-min';
  const maxInput = document.createElement('input');
  maxInput.className = 'dlg-input';
  maxInput.type = 'number';
  maxInput.dataset.role = 'filter-max';

  const hasHeaderLab = document.createElement('label');
  hasHeaderLab.className = 'tv-bar-cb';
  const hasHeaderCb = document.createElement('input');
  hasHeaderCb.type = 'checkbox';
  hasHeaderCb.dataset.role = 'has-header';
  hasHeaderCb.checked = opts.initial.hasHeader ?? true;
  hasHeaderLab.append(hasHeaderCb, document.createTextNode(tr('csv.hasHeader', 'First row as header')));

  // 回显当前生效的筛选/排序条件
  const clampedCol = (col: number | null | undefined): string => {
    const idx = col ?? 0;
    const maxIdx = Math.max(0, Math.max(1, opts.colCount) - 1);
    return String(Math.max(0, Math.min(maxIdx, idx)));
  };
  sortColSel.value = clampedCol(opts.initial.sortColumn);
  sortDirSel.value = opts.initial.sortDir ?? 'none';
  sortKindSel.value = opts.initial.sortKind ?? 'text';
  filterOpSel.value = opts.initial.filterOp ?? 'none';
  filterColSel.value = clampedCol(opts.initial.filterColumn);
  valInput.value = opts.initial.filterValue ?? '';
  minInput.value = opts.initial.filterMin ?? '';
  maxInput.value = opts.initial.filterMax ?? '';

  const row = document.createElement('div');
  row.className = 'ov-row';
  const cancelBtn = document.createElement('button');
  cancelBtn.type = 'button';
  cancelBtn.className = 'dlg-btn';
  cancelBtn.textContent = t('common.cancel');
  const applyBtn = document.createElement('button');
  applyBtn.type = 'button';
  applyBtn.className = 'dlg-btn primary';
  applyBtn.textContent = t('csv.applyView');
  row.append(cancelBtn, applyBtn);

  body.append(
    makeField(tr('csv.sortColumn', 'Sort column'), sortColSel),
    makeField(t('csv.sortDir'), sortDirSel),
    makeField(t('csv.sortKind'), sortKindSel),
    makeField(t('csv.filterOp'), filterOpSel),
    makeField(tr('csv.filterColumn', 'Filter column'), filterColSel),
    makeField(t('csv.filterValue'), valInput),
    makeField(t('csv.filterMin'), minInput),
    makeField(t('csv.filterMax'), maxInput),
    hasHeaderLab,
    row,
  );

  const mask = opts.openOverlayDialog(t('csv.sortFilter'), body, opts.onClose);
  const close = (): void => mask.close();
  cancelBtn.addEventListener('click', close);
  applyBtn.addEventListener('click', () => {
    const sortCol = Number(sortColSel.value) || 0;
    const sortDir = sortDirSel.value as CsvSortDir;
    const sortKind = sortKindSel.value as 'text' | 'numeric';
    const sort: ipc.CsvSortSpec | undefined = sortDir === 'none'
      ? undefined
      : { col: sortCol, kind: sortKind, dir: sortDir };

    const filterCol = Number(filterColSel.value) || 0;
    const filterOp = filterOpSel.value as CsvFilterOp;
    const filters: ipc.CsvFilterCondition[] = [];
    if (filterOp === 'eq' || filterOp === 'contains') {
      filters.push({ col: filterCol, op: filterOp, value: valInput.value });
    } else if (filterOp === 'empty') {
      filters.push({ col: filterCol, op: 'empty' });
    } else if (filterOp === 'numericRange') {
      filters.push({
        col: filterCol,
        op: 'numericRange',
        ...(minInput.value.trim() ? { min: Number(minInput.value) } : {}),
        ...(maxInput.value.trim() ? { max: Number(maxInput.value) } : {}),
      });
    }

    const values: CsvProjectionFormValues = {
      filterColumn: filterOp === 'none' ? null : filterCol,
      filterOp,
      filterValue: valInput.value,
      filterMin: minInput.value,
      filterMax: maxInput.value,
      sortColumn: sortDir === 'none' ? null : sortCol,
      sortDir,
      sortKind,
      hasHeader: hasHeaderCb.checked,
      sort,
      filters,
    };
    applyBtn.disabled = true;
    void opts.onApply(values).then(ok => {
      if (ok) close();
      else applyBtn.disabled = false;
    }).catch(() => {
      applyBtn.disabled = false;
    });
  });

  document.body.appendChild(mask);
  return mask;
}
