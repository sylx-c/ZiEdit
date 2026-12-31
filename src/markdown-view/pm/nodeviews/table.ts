// pm/nodeviews/table.ts —— 表格：键位、悬浮工具条与粘贴仲裁。
// ProseMirror 官方能力：tableNodes / tableEditing / CellSelection / TableMap / 行列命令。
// 产品约束：
//   · 单元格保持「单段落」：Enter/Tab 走下一格，末格加行并入同一事务；块级输入规则与块命令在格内禁用
//     （writer 只能序列化单段落、无跨格、矩形的表格，编辑器必须保证文档始终可写盘）。
//   · 零位移悬浮工具条：绝对定位覆盖层，不占文档流；对齐（当前对齐高亮）、行列的增删与移动、复制为 Markdown、删表；
//     每个动作自成一个撤销步，与正文共享同一 PM history。右键菜单经 runTableContextAction 走同一批命令。
//   · TSV / 表格粘贴落为单事务。
import {
  addColumnAfter, addColumnBefore, addRow, addRowAfter, addRowBefore, cellAround, deleteColumn,
  deleteRow, deleteTable, goToNextCell, isInTable, nextCell, selectedRect, tableEditing,
  __insertCells as insertCells,
} from 'prosemirror-tables';
import { keymap } from 'prosemirror-keymap';
import { closeHistory } from 'prosemirror-history';
import { Plugin, Selection, TextSelection, type Command, type EditorState, type Transaction } from 'prosemirror-state';
import type { EditorView } from 'prosemirror-view';
import { Fragment, type Node as ProseMirrorNode, type ResolvedPos, type Slice } from 'prosemirror-model';
import { markdownSchema as schema } from '../schema';
import { writeMarkdown } from '../markdown-writer';
import { writeClipboardTextChecked } from '../../../common/clipboard';
import { t } from '../../../common/i18n';
import { SPACER_CLASS } from '../window/placeholder';
import { windowStateKey } from '../window/window-plugin';

const nodes = schema.nodes;

const isComposing = (view: EditorView, event: KeyboardEvent): boolean =>
  view.composing || event.isComposing || event.keyCode === 229;

/** 表格内容里第 row 行之前各行的总长度（行在表格内容里的偏移）。 */
function rowsBefore(table: ProseMirrorNode, row: number): number {
  let offset = 0;
  for (let i = 0; i < row && i < table.childCount; i++) offset += table.child(i).nodeSize;
  return offset;
}

/** 一行里第 column 个单元格之前各单元格的总长度（单元格在行内容里的偏移）。 */
function cellsBefore(row: ProseMirrorNode, column: number): number {
  let offset = 0;
  for (let i = 0; i < column && i < row.childCount; i++) offset += row.child(i).nodeSize;
  return offset;
}

/** 某行之前的位置（row = 行数时即表格末尾）。 */
function rowPosition(table: ProseMirrorNode, tableStart: number, row: number): number {
  return tableStart + rowsBefore(table, row);
}

/** 新行里第 `column` 列单元格的文本起点。 */
function cellTextPosition(table: ProseMirrorNode, tableStart: number, row: number, column: number): number {
  return rowPosition(table, tableStart, row) + 1 + cellsBefore(table.child(row), column) + 2; // 进单元格、进段落
}

/** Tab / Enter：下一格；末格 → 追加一行并进入新行同一列（单事务，可一步撤销）。 */
const nextCellOrAddRow: Command = (state, dispatch) => {
  if (!isInTable(state)) return false;
  const rect = selectedRect(state);
  const lastCell = rect.bottom === rect.map.height && rect.right === rect.map.width;
  if (!lastCell) return goToNextCell(1)(state, dispatch);
  if (!dispatch) return true;
  const tr = addRow(state.tr, rect, rect.map.height);
  const table = tr.doc.nodeAt(rect.tableStart - 1);
  if (!table) return false;
  const target = cellTextPosition(table, rect.tableStart, rect.map.height, rect.left);
  tr.setSelection(Selection.near(tr.doc.resolve(target), 1));
  dispatch(tr.scrollIntoView());
  return true;
};

/** 光标在格内首行/末行再按 ↑/↓：移到上/下同一列的单元格；表格边界交还外层。 */
const moveBetweenCells = (direction: -1 | 1): Command => (state, dispatch, view) => {
  if (!view || !isInTable(state)) return false;
  if (!view.endOfTextblock(direction < 0 ? 'up' : 'down')) return false;
  const cell = cellAround(state.selection.$from);
  const target = cell && nextCell(cell, 'vert', direction);
  if (target) {
    dispatch?.(state.tr.setSelection(Selection.near(state.doc.resolve(target.pos + 2), direction)).scrollIntoView());
    return true;
  }
  // 表格边界：外侧没有可落光标的文字块时在表格上方 / 下方补段落并落进去
  return exitTableEdge(direction)(state, dispatch, view);
};

/** ↓/↑ 出表格：表格上方（下方）只有原子块或根本没有块时，补一个空段落；上方补在 front matter 之后。 */
const exitTableEdge = (direction: -1 | 1): Command => (state, dispatch, view) => {
  if (!isInTable(state) || (view && !view.endOfTextblock(direction < 0 ? 'up' : 'down'))) return false;
  const rect = selectedRect(state);
  const doc = state.doc;
  let index = -1;
  doc.forEach((_child, _at, i) => { if (_child === rect.table) index = i; });
  if (index < 0) return false;
  let pos: number;
  if (direction > 0) {
    for (let i = index + 1; i < doc.childCount; i++) if (!doc.child(i).isAtom) return false;
    pos = doc.content.size;
  } else {
    pos = 0;
    for (let i = 0; i < index; i++) {
      const child = doc.child(i);
      if (!child.isAtom) return false;
      if (child.type === nodes.front_matter) pos += child.nodeSize;
    }
  }
  if (!dispatch) return true;
  const tr = closeHistory(state.tr.insert(pos, nodes.paragraph.create()));
  dispatch(tr.setSelection(TextSelection.create(tr.doc, pos + 1)).scrollIntoView());
  return true;
};

/** 格内 Mod+Enter（末行）：表格后面已有空段落就直接落进去，否则在表格下方补一个空段落；其余行交给后续键位。 */
const exitTableBelow: Command = (state, dispatch) => {
  if (!isInTable(state)) return false;
  const rect = selectedRect(state);
  if (rect.bottom !== rect.map.height) return false;
  const end = rect.tableStart - 1 + rect.table.nodeSize; // tableStart 是表格内容起点（表格外壳之后）
  if (!dispatch) return true;
  const after = state.doc.resolve(end).nodeAfter;
  const reuse = after?.type === nodes.paragraph && !after.content.size;
  const tr = closeHistory(reuse ? state.tr.setSelection(TextSelection.create(state.doc, end + 1)) : state.tr.insert(end, nodes.paragraph.create()));
  if (!reuse) tr.setSelection(TextSelection.create(tr.doc, end + 1));
  dispatch(tr.scrollIntoView());
  return true;
};

/** 格内吞掉块级快捷键（handled 但不做任何事）；格外不拦。 */
const swallowInCells: Command = state => isInTable(state);

export function tableKeymap(): Plugin {
  const tableKeys = keymap({
    Tab: nextCellOrAddRow,
    Enter: nextCellOrAddRow,
    'Shift-Tab': goToNextCell(-1),
    ArrowUp: moveBetweenCells(-1),
    ArrowDown: moveBetweenCells(1),
    'Mod-Enter': exitTableBelow,
    // 块级转换键位在格内吞掉（否则 Mod-1 会把单元格段落改成标题 → writer 无法序列化）；格外原样放行
    'Shift-Mod-0': swallowInCells,
    'Shift-Mod-)': swallowInCells,
    ...Object.fromEntries([1, 2, 3, 4, 5, 6].map(level => [`Mod-${level}`, swallowInCells])),
  });
  const handleKeyDown = tableKeys.props.handleKeyDown?.bind(tableKeys);
  return new Plugin({
    props: {
      handleKeyDown: (view, event) => !isComposing(view, event) && (handleKeyDown?.(view, event) ?? false),
    },
  });
}

// ── 对齐、行列移动与右键菜单命令 ──

type Alignment = 'left' | 'center' | 'right';

/** 右键菜单可下发的表格动作：对齐、插行插列、移动行列、删行删列、删表。 */
export type TableContextAction = 'alignLeft' | 'alignCenter' | 'alignRight' | 'rowAbove' | 'rowBelow' | 'colLeft' | 'colRight'
  | 'moveRowUp' | 'moveRowDown' | 'moveColLeft' | 'moveColRight' | 'deleteRow' | 'deleteCol' | 'deleteTable';

const ALIGN_VALUES: Readonly<Record<'alignLeft' | 'alignCenter' | 'alignRight', Alignment>> = { alignLeft: 'left', alignCenter: 'center', alignRight: 'right' };

/** 选区覆盖的各列里全部单元格（按文档位置去重）。 */
function columnCells(state: EditorState): Array<{ pos: number; node: ProseMirrorNode }> {
  const rect = selectedRect(state);
  const seen = new Set<number>();
  const cells: Array<{ pos: number; node: ProseMirrorNode }> = [];
  for (let row = 0; row < rect.map.height; row++) {
    for (let col = rect.left; col < rect.right; col++) {
      const offset = rect.map.map[row * rect.map.width + col];
      const node = offset === undefined ? null : rect.table.nodeAt(offset);
      if (!node || seen.has(offset!)) continue;
      seen.add(offset!);
      cells.push({ pos: rect.tableStart + offset!, node });
    }
  }
  return cells;
}

/**
 * 选区覆盖的各列的对齐，取表头行：Markdown 里对齐是列的属性，写出时只取表头单元格，表头即代表整列；
 * 覆盖的列表头对齐不一致（或都没设）时为 null。只看表头一行——格内每敲一键都要重算它，不能扫全表。
 */
export function columnAlignment(state: EditorState): Alignment | null {
  const rect = selectedRect(state);
  if (!rect.table.firstChild) return null;
  let align: Alignment | null = null;
  for (let col = rect.left; col < rect.right; col++) {
    const offset = rect.map.map[col];
    const cell = offset === undefined ? null : rect.table.nodeAt(offset);
    const value = (cell?.attrs.align ?? null) as Alignment | null;
    if (col === rect.left) align = value;
    else if (value !== align) return null;
  }
  return align;
}

/**
 * 整列对齐。对齐是列的属性：写出时取表头单元格写成分隔行，读回时作用于整列——只改当前格的话，
 * 保存再打开就会变回整列同对齐。所以这里作用于选区覆盖的每一列；这些列已全部是该对齐时再点一次取消。
 */
function alignCommand(value: Alignment): Command {
  return (state, dispatch) => {
    if (!dispatch) return isInTable(state);
    const cells = columnCells(state);
    if (!cells.length) return false;
    const next = cells.every(cell => cell.node.attrs.align === value) ? null : value;
    const tr = state.tr;
    for (const cell of cells) tr.setNodeMarkup(cell.pos, undefined, { ...cell.node.attrs, align: next });
    dispatch(closeHistory(tr));
    return true;
  };
}

/** 表格里的文本选区按位移跟随被移动的内容；选区不是普通文本选区（或位移后落不进单元格里的文字）时不改动它。 */
function keepTextSelection(state: EditorState, tr: Transaction, shiftOf: (position: number) => number): void {
  const selection = state.selection;
  if (!(selection instanceof TextSelection)) return;
  const $from = tr.doc.resolve(shiftOf(selection.from)), $to = tr.doc.resolve(shiftOf(selection.to));
  const insideCell = ($pos: ResolvedPos): boolean => {
    for (let depth = $pos.depth; depth > 0; depth--) {
      if ($pos.node(depth).type === nodes.table_cell || $pos.node(depth).type === nodes.table_header) return true;
    }
    return false;
  };
  if (!$from.parent.inlineContent || !$to.parent.inlineContent || !insideCell($from) || !insideCell($to)) return;
  tr.setSelection(TextSelection.between($from, $to));
}

/**
 * 选区覆盖的行整体上移 / 下移一行。搬的是邻行：把它删掉再插到选中行的另一侧——单元格节点原样移动，
 * 格内内容、列对齐都不变。表头必须留在第一行：表头行不动，第一数据行之上也没有可换位的行。
 * 移动的结果仍是一个矩形、单段落格的表格（writer 可写盘），单事务、可一步撤销。
 */
function moveRowCommand(direction: -1 | 1): Command {
  return (state, dispatch) => {
    if (!isInTable(state)) return false;
    const rect = selectedRect(state);
    const table = rect.table;
    const neighbour = direction < 0 ? rect.top - 1 : rect.bottom;
    if (neighbour < 1 || neighbour >= table.childCount) return false;
    if (!dispatch) return true;
    const neighbourRow = table.child(neighbour);
    const size = neighbourRow.nodeSize;
    const from = rowPosition(table, rect.tableStart, neighbour);
    const tr = state.tr.delete(from, from + size);
    if (direction < 0) {
      // 向上：邻行原本在选中行之前。删掉后选中行上移了一个邻行的长度，邻行要插到选中行的下面
      //（插回原处等于没动）；选中行里的内容与选区都随之上移
      let selectedSize = 0;
      for (let row = rect.top; row < rect.bottom; row++) selectedSize += table.child(row).nodeSize;
      tr.insert(from + selectedSize, neighbourRow);
      keepTextSelection(state, tr, position => position - size);
    } else {
      // 向下：邻行（在选中行之后）插到选中行之前，选中行整体下移一个邻行的长度
      tr.insert(rowPosition(table, rect.tableStart, rect.top), neighbourRow);
      keepTextSelection(state, tr, position => position + size);
    }
    dispatch(closeHistory(tr));
    return true;
  };
}

/** 位置所在行在表格里的序号（不在表格行里为 -1）。 */
function rowIndexOf($pos: ResolvedPos): number {
  for (let depth = $pos.depth; depth > 0; depth--) {
    if ($pos.node(depth).type === nodes.table_row) return $pos.index(depth - 1);
  }
  return -1;
}

/**
 * 选区覆盖的列整体左移 / 右移一列，逐行搬动该行的邻列单元格。自下而上处理：下面各行的改动不影响上面各行的位置。
 * 与移动行一样：向左时选中列左移一个邻列单元格的长度，向右时右移一个邻列单元格的长度，选区跟着内容走。
 * 有跨行 / 跨列的单元格时不执行（Markdown 表格是矩形，没有跨格）。
 */
function moveColumnCommand(direction: -1 | 1): Command {
  return (state, dispatch) => {
    if (!isInTable(state)) return false;
    const rect = selectedRect(state);
    const table = rect.table;
    const { left, right } = rect;
    const neighbour = direction < 0 ? left - 1 : right;
    if (neighbour < 0 || neighbour >= rect.map.width) return false;
    const plain = table.childCount === rect.map.height && table.children.every(row =>
      row.childCount === rect.map.width && row.children.every(cell => cell.attrs.colspan === 1 && cell.attrs.rowspan === 1));
    if (!plain) return false;
    if (!dispatch) return true;
    const tr = state.tr;
    for (let row = table.childCount - 1; row >= 0; row--) {
      const rowNode = table.child(row);
      const rowStart = rowPosition(table, rect.tableStart, row);
      const cellAt = (column: number): number => rowStart + 1 + cellsBefore(rowNode, column);
      const size = rowNode.child(neighbour).nodeSize;
      const from = cellAt(neighbour);
      tr.delete(from, from + size);
      // 向左：邻列单元格插回选中列之后（删掉之后选中列左移了一个邻列的长度）；向右：插到选中列之前
      tr.insert(direction < 0 ? from + cellsBefore(rowNode, right) - cellsBefore(rowNode, left) : cellAt(left), rowNode.child(neighbour));
    }
    // 每行的邻列单元格长度可能不同：选区两端各按自己所在行的邻列长度位移
    //（向左：邻列在左侧被删掉，选中列左移；向右：邻列插到选中列之前，选中列右移）
    const neighbourSizeAt = (position: number): number => {
      const row = rowIndexOf(state.doc.resolve(position));
      return row >= 0 ? table.child(row).child(neighbour).nodeSize : 0;
    };
    keepTextSelection(state, tr, position => position + (direction < 0 ? -neighbourSizeAt(position) : neighbourSizeAt(position)));
    dispatch(closeHistory(tr));
    return true;
  };
}

/** 位置所在的表格；紧贴表格前后的位置也算。不在表格里为 null。start 是表格内容的起点。 */
export function tableAround(doc: EditorState['doc'], position: number): { node: ProseMirrorNode; start: number } | null {
  const $pos = doc.resolve(Math.max(0, Math.min(doc.content.size, position)));
  for (let depth = $pos.depth; depth > 0; depth--) {
    if ($pos.node(depth).type === nodes.table) return { node: $pos.node(depth), start: $pos.start(depth) };
  }
  for (const side of ['nodeAfter', 'nodeBefore'] as const) {
    const node = $pos[side];
    if (node?.type !== nodes.table) continue;
    return { node, start: side === 'nodeAfter' ? $pos.pos + 1 : $pos.pos - node.nodeSize + 1 };
  }
  return null;
}

/** 包含位置 pos 的表格的 GFM Markdown；不在表格里（或表格当前写不出来）时为 null。 */
export function tableMarkdownAt(state: EditorState, pos: number): string | null {
  const found = tableAround(state.doc, pos);
  if (!found) return null;
  try { return writeMarkdown(schema.nodes.doc.create(null, found.node)); } catch { return null; }
}

/** 维持 Markdown 表格语义：首行恒为 table_header，其余行恒为 table_cell，并保留对齐属性。 */
function normalizeTableHeaderRow(tr: Transaction, tablePos: number): void {
  const table = tr.doc.nodeAt(tablePos);
  if (!table || table.type !== nodes.table) return;
  let rowPos = tablePos + 1;
  for (let r = 0; r < table.childCount; r++) {
    const row = table.child(r);
    const expected = r === 0 ? nodes.table_header : nodes.table_cell;
    let cellPos = rowPos + 1;
    for (let c = 0; c < row.childCount; c++) {
      const cell = row.child(c);
      if (cell.type !== expected) {
        // 新插在表头之上的行若缺失 align，继承当前列其余行的对齐属性
        let align = cell.attrs.align;
        if (align == null && r === 0 && table.childCount > 1 && c < table.child(1).childCount) {
          align = table.child(1).child(c).attrs.align;
        }
        tr.setNodeMarkup(cellPos, expected, { ...cell.attrs, align });
      }
      cellPos += cell.nodeSize;
    }
    rowPos += row.nodeSize;
  }
}

const safeAddRowBefore: Command = (state, dispatch) => {
  if (!isInTable(state)) return false;
  const tableStart = selectedRect(state).tableStart;
  return addRowBefore(state, dispatch ? tr => {
    const mapped = tr.mapping.map(tableStart - 1);
    normalizeTableHeaderRow(tr, mapped);
    dispatch(tr);
  } : undefined);
};

const safeDeleteRow: Command = (state, dispatch) => {
  if (!isInTable(state)) return false;
  const tableStart = selectedRect(state).tableStart;
  return deleteRow(state, dispatch ? tr => {
    if (!tr.doc.content.size) {
      tr.insert(0, nodes.paragraph.create());
      tr.setSelection(TextSelection.create(tr.doc, 1));
    } else {
      const mapped = tr.mapping.map(tableStart - 1);
      normalizeTableHeaderRow(tr, mapped);
    }
    dispatch(tr);
  } : undefined);
};

/** 删掉文档里唯一的表时留一个空段落（文档不能为空），光标落进去。 */
const safeDeleteTable: Command = (state, dispatch) => deleteTable(state, dispatch ? tr => {
  if (!tr.doc.content.size) {
    tr.insert(0, nodes.paragraph.create());
    tr.setSelection(TextSelection.create(tr.doc, 1));
  }
  dispatch(tr);
} : undefined);

type RowColumnCommand = 'addRowBefore' | 'addRowAfter' | 'addColumnBefore' | 'addColumnAfter';
const rowColumnCommands: Record<RowColumnCommand, Command> = {
  addRowBefore: safeAddRowBefore, addRowAfter, addColumnBefore, addColumnAfter,
};

const contextCommands: Readonly<Record<Exclude<TableContextAction, 'alignLeft' | 'alignCenter' | 'alignRight'>, Command>> = {
  rowAbove: rowColumnCommands.addRowBefore, rowBelow: rowColumnCommands.addRowAfter,
  colLeft: rowColumnCommands.addColumnBefore, colRight: rowColumnCommands.addColumnAfter,
  moveRowUp: moveRowCommand(-1), moveRowDown: moveRowCommand(1), moveColLeft: moveColumnCommand(-1), moveColRight: moveColumnCommand(1),
  deleteRow: safeDeleteRow, deleteCol: deleteColumn, deleteTable: safeDeleteTable,
};

/**
 * 右键菜单的表格动作：作用于当前选区所在的格 / 行 / 列（菜单打开前宿主已把选区移到右键点中的格）。
 * 不在表格里、当前不可编辑、或动作在此处无意义（第一数据行不能再上移、只剩一行时删行等）时返回 false。
 * 每个动作是一个撤销步。
 */
export function runTableContextAction(view: EditorView, action: TableContextAction): boolean {
  if (!view.editable || !isInTable(view.state)) return false;
  const command = action in ALIGN_VALUES ? alignCommand(ALIGN_VALUES[action as keyof typeof ALIGN_VALUES])
    : contextCommands[action as keyof typeof contextCommands];
  return command(view.state, tr => view.dispatch(closeHistory(tr)), view);
}

/** 「插入表格」的行列上限：再大的表格请粘贴进来。 */
const TABLE_MAX_ROWS = 100, TABLE_MAX_COLS = 50;

/**
 * 在当前选区处插入 rows × cols 的空表格：rows 含表头（首行是表头，其余是数据行），行列数各夹在 1 与上限之间。
 * 光标在空段落时表格取代它（表格在文末时后面补一个空段落）；光标在不可拆分块（如 <details><summary>）内时落在该块之后，
 * 避免撕裂父容器；否则在光标处把当前段落拆开。光标落进左上角的表头格。
 * 不可编辑、或选区已经在表格里时返回 false（表格不能嵌套）。
 */
export function insertTable(view: EditorView, rows: number, cols: number): boolean {
  if (!view.editable || isInTable(view.state)) return false;
  const rowCount = Math.min(TABLE_MAX_ROWS, Math.max(1, Math.floor(rows) || 1));
  const colCount = Math.min(TABLE_MAX_COLS, Math.max(1, Math.floor(cols) || 1));
  const header = (): ProseMirrorNode => nodes.table_header.create(null, nodes.paragraph.create());
  const cell = (): ProseMirrorNode => nodes.table_cell.create(null, nodes.paragraph.create());
  const table = nodes.table.create(null, Array.from({ length: rowCount }, (_, row) =>
    nodes.table_row.create(null, Array.from({ length: colCount }, () => (row ? cell() : header())))));
  const { $from, empty } = view.state.selection;
  const tr = view.state.tr;
  let at: number;
  const parentContainer = $from.depth > 0 ? $from.node(-1) : null;
  const parentIndex = $from.depth > 0 ? $from.index(-1) : 0;
  if (empty && $from.parent.type === nodes.paragraph && !$from.parent.content.size
    && parentContainer?.canReplaceWith(parentIndex, parentIndex + 1, nodes.table)) {
    // 空段落：表格取而代之；它在文末（或后面不是可落的文字块）时补一个空段落
    at = $from.before();
    tr.replaceWith(at, at + $from.parent.nodeSize, table);
    if (!tr.doc.nodeAt(at + table.nodeSize)?.isTextblock) tr.insert(at + table.nodeSize, nodes.paragraph.create());
  } else if ($from.parent.isTextblock && parentContainer
    && ($from.parent.type === nodes.details_summary || !parentContainer.canReplaceWith(parentIndex + 1, parentIndex + 1, $from.parent.type))) {
    // 不可拆分或必须排首位的文字块（如 <details><summary>）：紧随该块之后落位，避免撕裂外层容器
    if (!parentContainer.canReplaceWith(parentIndex + 1, parentIndex + 1, nodes.table)) return false;
    at = $from.after();
    tr.insert(at, table);
  } else {
    at = $from.pos;
    tr.insert(at, table);
  }
  // 用 near 解析表头段落而不是写死偏移：光标不在空段落里时表格会被插到段落中间或之前，at + 4 落在单元格节点上
  tr.setSelection(TextSelection.near(tr.doc.resolve(at + 4), 1)).scrollIntoView(); // 进表格、进行、进单元格、进段落
  view.dispatch(closeHistory(tr));
  view.focus();
  return true;
}

// ── 悬浮工具条 ──

type Dispatch = (transaction: Transaction) => void;
type Run = (view: EditorView, dispatch: Dispatch) => void;
type ToolbarAction =
  | { kind: 'button'; label: string; title: string; align?: Alignment; copy?: boolean; run: Run }
  | { kind: 'sep' };

const runCommand = (command: Command): Run => (view, dispatch) => { command(view.state, dispatch, view); };

/** 工具条的按钮与分隔：对齐、行、列、复制与删表四组。对齐三枚带 align，点亮状态随当前列走。 */
function toolbarActions(): ToolbarAction[] {
  const text = (title: string, command: Command): ToolbarAction => ({ kind: 'button', label: title, title, run: runCommand(command) });
  return [
    { kind: 'button', label: '⇤', title: t('md.table.alignLeft'), align: 'left', run: runCommand(alignCommand('left')) },
    { kind: 'button', label: '↔', title: t('md.table.alignCenter'), align: 'center', run: runCommand(alignCommand('center')) },
    { kind: 'button', label: '⇥', title: t('md.table.alignRight'), align: 'right', run: runCommand(alignCommand('right')) },
    { kind: 'sep' },
    text(t('md.table.rowAbove'), rowColumnCommands.addRowBefore),
    text(t('md.table.rowBelow'), rowColumnCommands.addRowAfter),
    { kind: 'button', label: '↑↑', title: t('md.table.moveRowUp'), run: runCommand(moveRowCommand(-1)) },
    { kind: 'button', label: '↓↓', title: t('md.table.moveRowDown'), run: runCommand(moveRowCommand(1)) },
    text(t('md.table.deleteRow'), safeDeleteRow),
    { kind: 'sep' },
    text(t('md.table.colLeft'), rowColumnCommands.addColumnBefore),
    text(t('md.table.colRight'), rowColumnCommands.addColumnAfter),
    { kind: 'button', label: '←←', title: t('md.table.moveColLeft'), run: runCommand(moveColumnCommand(-1)) },
    { kind: 'button', label: '→→', title: t('md.table.moveColRight'), run: runCommand(moveColumnCommand(1)) },
    text(t('md.table.deleteCol'), deleteColumn),
    { kind: 'sep' },
    { kind: 'button', label: t('md.table.copyShort'), title: t('md.table.copyMarkdown'), copy: true, run: () => {} },
    text(t('md.table.deleteTable'), safeDeleteTable),
  ];
}

/** 复制当前表格的 Markdown：写入剪贴板；成功 / 失败在按钮上短暂标出（与代码块的复制同一口径）。 */
function copyTable(view: EditorView, button: HTMLButtonElement): void {
  const text = tableMarkdownAt(view.state, view.state.selection.from);
  if (text === null) return;
  void writeClipboardTextChecked(text).then(ok => {
    button.dataset.copyState = ok ? 'copied' : 'error';
    setTimeout(() => { delete button.dataset.copyState; }, 1500);
  });
}

/** 工具条挂在滚动容器上（绝对定位，不占文档流 → 零位移）。 */
export function tableToolbarPlugin(): Plugin {
  return new Plugin({
    view(view) {
      const scroller = view.dom.closest<HTMLElement>('.md-pm-scroll') ?? view.dom.parentElement ?? view.dom;
      const document = view.dom.ownerDocument;
      const el = document.createElement('div');
      el.className = 'md-table-toolbar';
      el.contentEditable = 'false';
      el.hidden = true;
      // 每个工具条动作是独立的一步撤销：PM 历史默认把 500ms 内的连续事务并成一组，这里显式闭合分组
      const dispatch: Dispatch = transaction => view.dispatch(closeHistory(transaction));
      const alignButtons = new Map<Alignment, HTMLButtonElement>();
      for (const action of toolbarActions()) {
        if (action.kind === 'sep') { el.append(document.createElement('span')); continue; }
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'md-table-btn';
        button.textContent = action.label;
        button.title = action.title;
        button.setAttribute('aria-label', action.title);
        if (action.align) { alignButtons.set(action.align, button); button.setAttribute('aria-pressed', 'false'); }
        // 按下不夺焦：编辑器选区保持，命令作用于当前格/选区
        button.addEventListener('mousedown', event => event.preventDefault());
        button.addEventListener('click', () => { if (action.copy) copyTable(view, button); else action.run(view, dispatch); });
        el.append(button);
      }
      scroller.append(el);
      const place = (state: EditorState): void => {
        const show = view.editable && isInTable(state);
        el.hidden = !show;
        if (!show) return;
        // 当前列的对齐：三向对齐里与之一致的按钮点亮，对齐不一致（或没设）时都不亮
        const align = columnAlignment(state);
        for (const [value, button] of alignButtons) {
          const active = value === align;
          button.setAttribute('aria-pressed', String(active));
          button.classList.toggle('is-active', active);
        }
        const rect = selectedRect(state);
        const dom = view.nodeDOM(rect.tableStart - 1);
        const scrollerBox = scroller.getBoundingClientRect();
        if (!(dom instanceof HTMLElement)) {
          el.hidden = true;
          return;
        }
        const box = dom.getBoundingClientRect();
        const top = box.top - scrollerBox.top + scroller.scrollTop;
        // 表格上方放得下就放上方，否则放表格下方
        const above = top >= 34;
        el.classList.toggle('below', !above);
        el.style.top = `${above ? top - 30 : top + box.height + 4}px`;
        el.style.left = `${Math.max(0, box.left - scrollerBox.left + scroller.scrollLeft)}px`;
      };
      place(view.state);
      return {
        // PluginView.update(view, prevState)：第二个参数是前一个状态，定位必须读 view.state
        update: (current: EditorView) => place(current.state),
        destroy: () => el.remove(),
      };
    },
  });
}

// ── TSV / 表格粘贴 ──

/** 表格切片 → TSV 文本（格内粘贴表格时并入当前表，避免嵌套表）。 */
export function tableSliceToTsv(slice: Slice): string | null {
  const rows: string[][] = [];
  slice.content.descendants((node: ProseMirrorNode) => {
    if (node.type.name === 'table_row') {
      const cells: string[] = [];
      node.forEach(cell => {
        const text = cell.textContent.replace(/\t|\n/g, ' ').trim();
        cells.push(text);
      });
      rows.push(cells);
      return false;
    }
    if (node.type.name === 'table') return true;
    return false;
  });
  return rows.length ? rows.map(cells => cells.join('\t')).join('\n') : null;
}

/** 表格粘贴预算（UTF-8 1 MiB，与旧 IR 表格粘贴同口径）：超限的尾部按整行丢弃，不产生半行，也不切断代理对。 */
export const TABLE_PASTE_LIMIT = 1024 * 1024;

export function limitTsvPaste(text: string): { text: string; truncated: boolean } {
  if (text.length <= TABLE_PASTE_LIMIT / 3) return { text, truncated: false };
  let bytes = 0, end = 0, lastRowEnd = 0;
  for (const char of text) { // 按码点迭代：代理对不会被切断
    const point = char.codePointAt(0)!;
    const size = point <= 0x7f ? 1 : point <= 0x7ff ? 2 : char.length === 2 ? 4 : 3;
    if (bytes + size > TABLE_PASTE_LIMIT) break;
    bytes += size;
    end += char.length;
    if (char === '\n') lastRowEnd = end;
  }
  // 整行边界；首行即超限时退到预算内（至少保留可见的一部分，而不是整次粘贴无响应）
  const cut = lastRowEnd || end;
  return { text: text.slice(0, cut), truncated: true };
}

/**
 * 把 TSV 文本按单元格区域填入当前表格（单事务，通用表格粘贴语义）：从光标所在格起逐格填充，
 * 行/列不够时由官方 insertCells 自动扩展；选区落为覆盖填充区域的 CellSelection。
 * 与官方表格粘贴（handlePaste）同一语义，表格内外行为一致。单格文本（无制表/换行）不处理，交给普通粘贴。
 * 输入受 TABLE_PASTE_LIMIT 预算约束：巨型剪贴板内容按整行截断后再建表，主线程不被一次粘贴拖死。
 */
export function pasteTsvIntoTable(view: EditorView, text: string): boolean {
  const state = view.state;
  if (!view.editable || !isInTable(state) || !/\t|\n/.test(text.trim())) return false;
  const rect = selectedRect(state);
  const { text: bounded, truncated } = limitTsvPaste(text);
  const lines = bounded.replace(/\r\n?/g, '\n').replace(/\n$/, '').split('\n');
  const split = lines.map(line => line.split('\t'));
  // 不用展开传参：十余万行时参数个数超出调用栈上限，直接抛 RangeError
  const width = split.reduce((max, cells) => Math.max(max, cells.length), 1);
  const area = {
    width,
    height: split.length,
    rows: split.map(cells => Fragment.fromArray(Array.from({ length: width }, (_, column) => {
      const content = cells[column] ?? '';
      return nodes.table_cell.create(null, nodes.paragraph.create(null, content ? schema.text(content) : []));
    }))),
  };
  insertCells(state, (transaction: Transaction) => {
    if (truncated) transaction.setMeta('pasteTruncated', true);
    view.dispatch(transaction.scrollIntoView().setMeta('paste', true).setMeta('uiEvent', 'paste'));
  }, rect.tableStart, rect, area);
  return true;
}

/** 非窗口化表格的斑马纹同步插件（常驻，只读渲染预览也要装——视口窗口关掉后的整篇呈现靠它补斑马纹）：与窗口化的表格共用 `data-md-row-odd="1"`，零 `:nth-child` 样式重算开销。
 *  窗口化时行由窗口节点视图按文档行序写属性；窗口关闭、表格整篇呈现时行回到 PM 默认渲染，没人写这个属性——
 *  大表格（≥ 48 行）在整篇呈现下会丢掉斑马纹，与窗口态可见区不一致。这里按文档行序补齐：带占位行（仍在窗口化）或
 *  由窗口托管列宽的表格跳过，其余表格不论行数都同步；窗口状态变化（开 / 关 / 换窗）时也同步一次。 */
export function tableRowStripePlugin(): Plugin {
  const syncSmallTables = (view: EditorView): void => {
    const apply = (): void => {
      const tables = view.dom.querySelectorAll('table');
      for (const table of tables) {
        if (table.getAttribute('data-md-window-table-display') === '1') continue;
        const body = table.tBodies[0];
        if (!body || body.querySelector(`.${SPACER_CLASS}`)) continue;
        for (let i = 0; i < body.rows.length; i++) {
          const row = body.rows[i];
          if (i % 2 === 0) {
            if (row.getAttribute('data-md-row-odd') !== '1') row.setAttribute('data-md-row-odd', '1');
          } else if (row.hasAttribute('data-md-row-odd')) {
            row.removeAttribute('data-md-row-odd');
          }
        }
      }
    };
    const observer = (view as unknown as { domObserver?: { stopped?: (fn: () => void) => void } }).domObserver;
    if (typeof observer?.stopped === 'function') observer.stopped(apply);
    else apply();
  };
  return new Plugin({
    view(editorView) {
      syncSmallTables(editorView);
      // 行元素被整批重建时属性随之丢失（窗口卸载在事务之后才 setProps 重建节点视图、重配插件等），事务里的同步赶不上：
      // 盯着表格结构的 DOM 变化补一次，帧内合并，只在结构真变了时才付行数代价。
      let frame = 0;
      const schedule = (): void => {
        if (frame) return;
        frame = requestAnimationFrame(() => { frame = 0; syncSmallTables(editorView); });
      };
      const mutations = new MutationObserver(records => {
        if (records.some(record => record.addedNodes.length || record.removedNodes.length)) schedule();
      });
      mutations.observe(editorView.dom, { childList: true, subtree: true });
      return {
        update(view, prevState) {
          if (!view.state.doc.eq(prevState.doc) || windowStateKey.getState(view.state) !== windowStateKey.getState(prevState)) syncSmallTables(view);
        },
        destroy() {
          if (frame) cancelAnimationFrame(frame);
          mutations.disconnect();
        },
      };
    },
  });
}

/** 键位与工具条：先于输入规则与粘贴仲裁安装。 */
export function markdownTablePlugins(): Plugin[] {
  return [tableKeymap(), tableToolbarPlugin()];
}

/** 官方 tableEditing（拖选成 CellSelection、fixTables 规整、格选区删除键、官方表格粘贴）。
 *  放在插件序列末尾：键位与粘贴先由本模块的仲裁器处理，官方处理只兜底。 */
export function tableEditingPlugin(): Plugin {
  return tableEditing();
}