// markdown-view/pm/window/table-columns —— 大表格二级窗口的有界样本列宽计算与 <colgroup> 固定列宽锁定。
//
// 6,501 行大表格若一次构建整表隐藏 DOM 同步重排，会带来 ~260ms 主线程长任务阻塞；
// 改用纯内存极值样本行选取器 selectRepresentativeRows(tableNode)：
//   1. 零 DOM 分配遍历 ProseMirror 表格节点内存树，固定纳入首屏前 64 行，
//      并为每一列追踪视觉字符加权长度（CJK/全角计 2、ASCII 计 1、内联代码/公式加固定权重）最长的 Top-8 行；
//   2. 去重排序并严格封顶 ≤ 128 行，在隐藏测量宿主中仅构建这 ≤ 128 行样本 DOM（保留真实行内格式标签）一次排版测得列宽；
//   3. 对活动表格通过 <colgroup><col style="width: ...px"> + table-layout: fixed 锁定列宽，不再逐行逐单元格写内联 width；
//   4. 缓存 BoundedTableColumnLayout（含 colMaxWeights）：即时渲染在单元格内打字未突破该列最大视觉权重时，
//      跳过 DOM 测量（重测次数 = 0）；仅突破极值或容器宽度/字号变化时才重测并平滑扩宽该列。
import type { DOMOutputSpec, Node as ProseMirrorNode, Schema } from 'prosemirror-model';
import { DOMSerializer } from 'prosemirror-model';
import { evictOldest } from '../../../common/cache';

/** 固定纳入样本的首屏行数上限。 */
export const SAMPLE_HEAD_ROWS = 64;
/** 每一列追踪的视觉字符加权长度最长极值行数。 */
export const SAMPLE_TOP_PER_COL = 8;
/** 单次列宽测量样本表的最大行数硬上限。 */
export const SAMPLE_MAX_ROWS = 128;

/** <colgroup> 的专属识别属性：只管理并清理窗口控制器自己挂载的列宽定义。 */
export const WINDOW_COLGROUP_ATTR = 'data-md-window-colgroup';
const WINDOW_TABLE_DISPLAY_ATTR = 'data-md-window-table-display';

/** 大表格有界列宽布局状态（data-model.md §5 BoundedTableColumnLayout）。 */
export interface BoundedTableColumnLayout {
  readonly tableKey: string;
  readonly sampleRowIndices: number[];
  readonly colWidthsPx: number[];
  readonly colMaxWeights: number[];
  readonly columnCount: number;
  readonly availableWidthPx: number;
  readonly contentWidthPx: number;
  readonly fontSizePx: number;
  /** 最近一次对应此列宽布局的表格节点，供编辑态 O(变更行数) 增量比对。 */
  readonly container: ProseMirrorNode;
}

export interface TableColumnAnalysis {
  readonly sampleRowIndices: number[];
  readonly colMaxWeights: number[];
  readonly columnCount: number;
}

export interface TableColumnDeltaResult {
  readonly needsRemeasure: boolean;
  readonly breachedColumns: number[];
}

interface CachedColumnWidths {
  readonly widths: number[];
  readonly colMaxWeights: number[];
  readonly sampleRowIndices: number[];
  readonly columnCount: number;
}

/** 按「表格内容/极值签名 + 阅读栏宽度 + 字号 + 表的实际宽度」记住量过的列宽。 */
const CACHE_ENTRIES = 16;
const cache = new Map<string, CachedColumnWidths>();
const serializers = new WeakMap<Schema, DOMSerializer>();

/** 测试与诊断观测：最近一次实际构建隐藏测量样本表时的 DOM 行数与累计测量次数。 */
let lastMeasuredSampleRowCount = 0;
let totalDomMeasurements = 0;

function serializerFor(schema: Schema): DOMSerializer {
  let instance = serializers.get(schema);
  if (!instance) {
    instance = DOMSerializer.fromSchema(schema);
    serializers.set(schema, instance);
  }
  return instance;
}

/** 判断码点是否为 CJK / 全角等宽字符（视觉宽度计 2）。 */
function isWideCodePoint(code: number): boolean {
  return (code >= 0x1100 && code <= 0x115f)
    || (code >= 0x2e80 && code <= 0x303e)
    || (code >= 0x3041 && code <= 0x33ff)
    || (code >= 0x3400 && code <= 0x4dbf)
    || (code >= 0x4e00 && code <= 0xa4cf)
    || (code >= 0xac00 && code <= 0xd7a3)
    || (code >= 0xf900 && code <= 0xfaff)
    || (code >= 0xfe10 && code <= 0xfe19)
    || (code >= 0xfe30 && code <= 0xfe6f)
    || (code >= 0xff00 && code <= 0xff60)
    || (code >= 0xffe0 && code <= 0xffe6)
    || (code >= 0x20000 && code <= 0x2fffd)
    || (code >= 0x30000 && code <= 0x3fffd);
}

/**
 * 纯内存计算单个单元格的视觉字符加权长度（零 DOM 分配）：
 * - CJK / 全角字符计 2，其余 ASCII / 窄字符计 1；
 * - 内联代码（code / keyboard mark）每段加固定权重 4（对应等宽字体与水平内边距）；
 * - 行内公式（math_inline）按源码长度加固定权重；图片、脚注引用等原子内联节点加固定权重。
 */
export function cellVisualWeight(cell: ProseMirrorNode): number {
  let weight = 0;
  const walk = (node: ProseMirrorNode): void => {
    if (node.isText) {
      const text = node.text ?? '';
      let textWeight = 0;
      for (let i = 0; i < text.length; i++) {
        const code = text.codePointAt(i) ?? 0;
        if (code > 0xffff) i++;
        textWeight += isWideCodePoint(code) ? 2 : 1;
      }
      if (node.marks.some(mark => mark.type.name === 'code' || mark.type.name === 'keyboard')) {
        textWeight += 4;
      }
      weight += textWeight;
      return;
    }
    const name = node.type.name;
    if (name === 'math_inline') {
      const source = String(node.attrs.source ?? '');
      weight += Math.max(8, Math.ceil(source.length * 1.2) + 6);
      return;
    }
    if (name === 'image') {
      weight += Math.max(12, String(node.attrs.alt ?? '').length + 6);
      return;
    }
    if (name === 'footnote_ref') {
      weight += String(node.attrs.label ?? '').length + 4;
      return;
    }
    if (name === 'raw_inline') {
      weight += node.textContent.length + 4;
      return;
    }
    for (let index = 0; index < node.childCount; index++) walk(node.child(index));
  };
  walk(cell);
  return weight;
}

interface TopEntry {
  row: number;
  weight: number;
}

/** 维护单列 Top-K 降序列表（容量 ≤ SAMPLE_TOP_PER_COL，纯内存 O(K) 插入）。 */
function recordColumnTop(list: TopEntry[], row: number, weight: number): void {
  const limit = SAMPLE_TOP_PER_COL;
  if (list.length === limit && weight <= list[limit - 1].weight) return;
  let insertAt = list.length;
  while (insertAt > 0 && weight > list[insertAt - 1].weight) insertAt--;
  if (insertAt >= limit) return;
  list.splice(insertAt, 0, { row, weight });
  if (list.length > limit) list.pop();
}

/**
 * 一次纯内存扫描同时计算：
 * - 代表性样本行索引（首屏前 64 行 ∪ 每列视觉权重 Top-8 行，去重排序并严格封顶 ≤ 128 行）；
 * - 每列全表最大视觉权重 colMaxWeights；
 * - 表格列数 columnCount。
 */
export function analyzeTableColumns(tableNode: ProseMirrorNode): TableColumnAnalysis {
  const rowCount = tableNode.childCount;
  if (!rowCount) return { sampleRowIndices: [], colMaxWeights: [], columnCount: 0 };

  const colMaxWeights: number[] = [];
  const colTopRows: TopEntry[][] = [];

  for (let rowIndex = 0; rowIndex < rowCount; rowIndex++) {
    const row = tableNode.child(rowIndex);
    let col = 0;
    for (let cellIndex = 0; cellIndex < row.childCount; cellIndex++) {
      const cell = row.child(cellIndex);
      const span = Math.max(1, Number(cell.attrs.colspan) || 1);
      if (span === 1) {
        const weight = cellVisualWeight(cell);
        if (col >= colMaxWeights.length) {
          colMaxWeights[col] = weight;
          colTopRows[col] = [{ row: rowIndex, weight }];
        } else {
          if (weight > colMaxWeights[col]) colMaxWeights[col] = weight;
          recordColumnTop(colTopRows[col], rowIndex, weight);
        }
      } else {
        for (let offset = 0; offset < span; offset++) {
          const target = col + offset;
          if (target >= colMaxWeights.length) {
            colMaxWeights[target] = 0;
            colTopRows[target] = [];
          }
        }
      }
      col += span;
    }
  }

  const selected = new Set<number>();
  const headLimit = Math.min(SAMPLE_HEAD_ROWS, rowCount);
  for (let i = 0; i < headLimit; i++) selected.add(i);

  // 按名次轮询各列 Top-8（先取每列第 1 长，再取每列第 2 长……），
  // 即使超宽多列表格触发 128 行硬封顶，也保证每一列的绝对最长极值行优先入选。
  outer: for (let rank = 0; rank < SAMPLE_TOP_PER_COL; rank++) {
    for (let col = 0; col < colTopRows.length; col++) {
      const entry = colTopRows[col]?.[rank];
      if (!entry) continue;
      selected.add(entry.row);
      if (selected.size >= SAMPLE_MAX_ROWS) break outer;
    }
  }

  const sampleRowIndices = [...selected].sort((a, b) => a - b);
  return { sampleRowIndices, colMaxWeights, columnCount: colMaxWeights.length };
}

/**
 * 纯内存极值样本行选取器：遍历 ProseMirror 表格节点内存树（零 DOM 分配），
 * 固定纳入首屏前 64 行，并为每一列追踪视觉字符加权长度最长的 Top-8 行索引，
 * 去重排序后严格封顶 ≤ 128 行。
 */
export function selectRepresentativeRows(tableNode: ProseMirrorNode): number[] {
  return analyzeTableColumns(tableNode).sampleRowIndices;
}

/** 构造基于列数与各列最大视觉权重的表格列宽签名。 */
export function buildTableColumnKey(columnCount: number, colMaxWeights: readonly number[]): string {
  return `cols:${columnCount}|weights:${colMaxWeights.join(',')}`;
}

/**
 * 编辑态增量判定（O(变更行数) 纯内存比对）：
 * 利用 ProseMirror 节点不可变性，O(1) 跳过引用未变的表格行；仅检查被编辑/新增行中的变更单元格。
 * 若所有变更单元格视觉权重均未突破 colMaxWeights[col] 且列数未变，返回 needsRemeasure: false（零重排、零重测）。
 */
export function checkTableColumnDelta(
  previous: ProseMirrorNode,
  next: ProseMirrorNode,
  layout: BoundedTableColumnLayout,
): TableColumnDeltaResult {
  if (previous === next) return { needsRemeasure: false, breachedColumns: [] };
  if (next.childCount === 0) return { needsRemeasure: true, breachedColumns: [] };

  const prevCount = previous.childCount;
  const nextCount = next.childCount;
  let prefix = 0;
  while (prefix < prevCount && prefix < nextCount && previous.child(prefix) === next.child(prefix)) prefix++;
  let suffix = 0;
  while (
    suffix < prevCount - prefix
    && suffix < nextCount - prefix
    && previous.child(prevCount - 1 - suffix) === next.child(nextCount - 1 - suffix)
  ) suffix++;

  const breached = new Set<number>();
  const changedEnd = nextCount - suffix;
  for (let rowIndex = prefix; rowIndex < changedEnd; rowIndex++) {
    const nextRow = next.child(rowIndex);
    const prevRow = prevCount === nextCount && rowIndex < prevCount ? previous.child(rowIndex) : null;
    let col = 0;
    for (let cellIndex = 0; cellIndex < nextRow.childCount; cellIndex++) {
      const nextCell = nextRow.child(cellIndex);
      const span = Math.max(1, Number(nextCell.attrs.colspan) || 1);
      if (col + span > layout.columnCount) return { needsRemeasure: true, breachedColumns: [...breached] };
      if (span === 1) {
        const sameCell = prevRow !== null && cellIndex < prevRow.childCount && prevRow.child(cellIndex) === nextCell;
        if (!sameCell) {
          const weight = cellVisualWeight(nextCell);
          if (weight > (layout.colMaxWeights[col] ?? 0)) breached.add(col);
        }
      }
      col += span;
    }
    if (col !== layout.columnCount) return { needsRemeasure: true, breachedColumns: [...breached] };
  }

  return { needsRemeasure: breached.size > 0, breachedColumns: [...breached].sort((a, b) => a - b) };
}

/** 节点按 schema 的 toDOM 生成空元素（属性原样，不建内容）。 */
function shell(node: ProseMirrorNode, fallback: string): HTMLElement {
  const spec: DOMOutputSpec | undefined = node.type.spec.toDOM?.(node);
  if (!spec) return document.createElement(fallback);
  return DOMSerializer.renderSpec(document, spec).dom as HTMLElement;
}

/** 仅用有界代表性样本行构建隐藏测量表，保留单元格内 <code>/<strong> 等真实行内标签结构。 */
function buildSampleTable(container: ProseMirrorNode, rowIndices: readonly number[]): HTMLTableElement {
  const table = document.createElement('table');
  const body = document.createElement('tbody');
  const serializer = serializerFor(container.type.schema);
  const limited = rowIndices.length > SAMPLE_MAX_ROWS ? rowIndices.slice(0, SAMPLE_MAX_ROWS) : rowIndices;
  for (const rowIndex of limited) {
    if (rowIndex < 0 || rowIndex >= container.childCount) continue;
    const row = container.child(rowIndex);
    const tr = shell(row, 'tr');
    for (let cellIndex = 0; cellIndex < row.childCount; cellIndex++) {
      const cell = row.child(cellIndex);
      const td = shell(cell, 'td');
      td.append(serializer.serializeFragment(cell.content, { document }));
      tr.append(td);
    }
    body.append(tr);
  }
  table.append(body);
  return table;
}

/**
 * 量一张表在当前可用宽度下的列宽（边框盒，CSS px）。
 * 严禁构建超过 128 行的隐藏测量 DOM：仅渲染 selectRepresentativeRows 选出的 ≤ 128 行样本并保留真实行内标签。
 * @param live 页面里这张表的元素：量它的宽度作为隐形表的可用宽度
 * @param host 隐形表的宿主：放在阅读栏的排版环境里（同一套 .md-prose 样式），不占版面
 * @param analysis 可选预扫描结果（避免重复遍历内存树）
 */
export function measureColumnWidths(
  container: ProseMirrorNode,
  live: HTMLElement,
  host: HTMLElement,
  analysis?: TableColumnAnalysis,
): number[] {
  if (!container.childCount) return [];
  // 可用宽度量不到（表格块此刻是不进布局的隐藏占位）：不量——按 0 宽量出来的是各列的最小内容宽，记进记忆就一直用错
  const available = live.getBoundingClientRect().width;
  if (!(available > 0)) return [];
  const { sampleRowIndices } = analysis ?? analyzeTableColumns(container);
  if (!sampleRowIndices.length) return [];

  host.style.width = `${available}px`;
  const table = buildSampleTable(container, sampleRowIndices);
  lastMeasuredSampleRowCount = table.rows.length;
  totalDomMeasurements += 1;
  host.append(table);

  const widths: number[] = [];
  // 在真实浏览器中，同一表格所有无跨列行的第 col 列宽完全相同；在无表格布局引擎的 jsdom 夹具中，
  // 遍历 ≤ 128 行样本取各列最大单元格宽才能真实反映该列极值样本的宽度。
  for (const row of table.rows) {
    if ([...row.cells].some(cell => (cell.colSpan || 1) > 1)) continue;
    let column = 0;
    for (const cell of row.cells) {
      const cellWidth = cell.getBoundingClientRect().width;
      widths[column] = Math.max(widths[column] ?? 0, cellWidth);
      column += 1;
    }
  }
  if (!widths.length && table.rows[0]) {
    let column = 0;
    for (const cell of table.rows[0].cells) {
      widths[column] = cell.getBoundingClientRect().width;
      column += cell.colSpan || 1;
    }
  }
  host.replaceChildren();
  return widths;
}

/** 同一个排版环境里量过的列宽（没有就返回 undefined；调用方量完用 rememberColumnWidths 记下）。 */
export function knownColumnWidths(key: string): number[] | undefined {
  const hit = cache.get(key);
  if (hit) { cache.delete(key); cache.set(key, hit); }
  return hit?.widths;
}

/** 查询完整缓存记录（含 colMaxWeights 与样本索引）。 */
export function knownBoundedColumnLayout(key: string): CachedColumnWidths | undefined {
  const hit = cache.get(key);
  if (hit) { cache.delete(key); cache.set(key, hit); }
  return hit;
}

export function rememberColumnWidths(
  key: string,
  widths: number[],
  meta?: { colMaxWeights: number[]; sampleRowIndices: number[]; columnCount: number },
): void {
  const entry: CachedColumnWidths = {
    widths: [...widths],
    colMaxWeights: meta ? [...meta.colMaxWeights] : [],
    sampleRowIndices: meta ? [...meta.sampleRowIndices] : [],
    columnCount: meta?.columnCount ?? widths.length,
  };
  cache.set(key, entry);
  while (cache.size > CACHE_ENTRIES) evictOldest(cache);
}

/** 查找由窗口控制器挂载的专属 <colgroup>。 */
function findWindowColgroup(table: HTMLTableElement): HTMLTableColElement | null {
  for (const child of Array.from(table.children)) {
    if (child.tagName === 'COLGROUP' && child.getAttribute(WINDOW_COLGROUP_ATTR) === '1') {
      return child as HTMLTableColElement;
    }
  }
  return null;
}

/**
 * 对活动表格通过 <colgroup><col style="width: ...px"> + table-layout: fixed 锁定列宽，
 * 避免逐行逐单元格写内联 width 触发大规模样式重算。返回是否有 DOM 改动。
 */
export function lockTableColumns(
  table: HTMLTableElement,
  widths: readonly number[],
  availableWidthPx = 0,
): boolean {
  if (!widths.length) return false;
  let changed = false;
  let colgroup = findWindowColgroup(table);
  if (!colgroup) {
    colgroup = table.ownerDocument.createElement('colgroup');
    colgroup.setAttribute(WINDOW_COLGROUP_ATTR, '1');
    table.insertBefore(colgroup, table.firstChild);
    changed = true;
  } else if (colgroup !== table.firstElementChild) {
    table.insertBefore(colgroup, table.firstChild);
    changed = true;
  }

  const existingCols = Array.from(colgroup.children).filter((child): child is HTMLTableColElement => child.tagName === 'COL');
  if (existingCols.length !== widths.length) {
    const fragment = table.ownerDocument.createDocumentFragment();
    for (const width of widths) {
      const col = table.ownerDocument.createElement('col');
      col.style.width = `${width}px`;
      fragment.append(col);
    }
    colgroup.replaceChildren(fragment);
    changed = true;
  } else {
    for (let index = 0; index < widths.length; index++) {
      const px = `${widths[index]}px`;
      if (existingCols[index].style.width !== px) {
        existingCols[index].style.width = px;
        changed = true;
      }
    }
  }

  if (table.style.tableLayout !== 'fixed') {
    table.style.tableLayout = 'fixed';
    changed = true;
  }

  // 真机 CSS（styles.css）将 .md-prose table 设为 display: block 且 tbody 为 display: table 以承接超宽横滚；
  // 常规不超宽表格切换为 display: table + tbody display: table-row-group 使 <colgroup> 原生生效于 table-layout: fixed，
  // 超宽表格则保留 display: block 横滚能力并同步 tbody 宽度。
  const tbody = table.tBodies[0] ?? null;
  if (tbody && typeof getComputedStyle === 'function') {
    const totalWidth = widths.reduce((sum, width) => sum + width, 0);
    const fitsContainer = availableWidthPx > 0 && totalWidth <= availableWidthPx + 1;
    const isManagedDisplay = table.getAttribute(WINDOW_TABLE_DISPLAY_ATTR) === '1';
    const computedDisplay = getComputedStyle(table).display;
    if (fitsContainer && (computedDisplay === 'block' || isManagedDisplay)) {
      if (table.style.display !== 'table') { table.style.display = 'table'; changed = true; }
      if (tbody.style.display !== 'table-row-group') { tbody.style.display = 'table-row-group'; changed = true; }
      if (tbody.style.width) { tbody.style.removeProperty('width'); changed = true; }
      if (!isManagedDisplay) table.setAttribute(WINDOW_TABLE_DISPLAY_ATTR, '1');
    } else if (!fitsContainer && isManagedDisplay) {
      table.removeAttribute(WINDOW_TABLE_DISPLAY_ATTR);
      table.style.removeProperty('display');
      tbody.style.removeProperty('display');
      const totalPx = `${totalWidth}px`;
      if (tbody.style.width !== totalPx) tbody.style.width = totalPx;
      changed = true;
    }
  }

  return changed;
}

/** 回到整篇呈现前撤掉 <colgroup> 与固定列宽：整篇呈现交回自动布局。 */
export function unlockTableColumns(table: HTMLTableElement): void {
  const colgroup = findWindowColgroup(table);
  if (colgroup) colgroup.remove();
  if (table.style.tableLayout) table.style.removeProperty('table-layout');
  const tbody = table.tBodies[0] ?? null;
  if (table.getAttribute(WINDOW_TABLE_DISPLAY_ATTR) === '1') {
    table.removeAttribute(WINDOW_TABLE_DISPLAY_ATTR);
    table.style.removeProperty('display');
    tbody?.style.removeProperty('display');
  }
  if (tbody?.style.width) tbody.style.removeProperty('width');
}

/**
 * 兼容导出：按行写单元格内联宽（已由 lockTableColumns 的 <colgroup> 替代，不再在滚动热路径逐行调用）。
 */
export function lockRowWidths(row: Element, widths: readonly number[]): boolean {
  const cells = row instanceof HTMLTableRowElement ? row.cells : undefined;
  if (!cells?.length) return false;
  let column = 0;
  let changed = false;
  for (const cell of Array.from(cells)) {
    const span = cell.colSpan || 1;
    const width = widths[column];
    if (span === 1 && width !== undefined) {
      const px = `${width}px`;
      if (cell.style.width !== px || cell.style.boxSizing !== 'border-box') {
        cell.style.boxSizing = 'border-box';
        cell.style.width = px;
        changed = true;
      }
    }
    column += span;
  }
  return changed;
}

/** 兼容导出：清除逐单元格内联宽。 */
export function unlockRowWidths(row: Element): void {
  const cells = row instanceof HTMLTableRowElement ? row.cells : undefined;
  if (!cells) return;
  for (const cell of Array.from(cells)) {
    if (cell.style.width || cell.style.boxSizing) {
      cell.style.removeProperty('width');
      cell.style.removeProperty('box-sizing');
    }
  }
}

/** 测试钩子：清空列宽记忆与测量统计。 */
export function __forgetColumnWidthsForTest(): void {
  cache.clear();
  lastMeasuredSampleRowCount = 0;
  totalDomMeasurements = 0;
}

/** 测试钩子：读取最近一次实际测量样本表的 DOM 行数与累计 DOM 测量次数。 */
export function __columnMeasureStatsForTest(): { lastSampleRows: number; measurements: number } {
  return { lastSampleRows: lastMeasuredSampleRowCount, measurements: totalDomMeasurements };
}
