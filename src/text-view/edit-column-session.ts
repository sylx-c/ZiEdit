// edit-column-session —— 列编辑会话：矩形拖拽 / 列光标 / 键盘扩块 / 输入法组字对账，
// 以及列会话共用的核心工具（caretRect、columnSelection、commitColumn 等）。
// 列选择在 CodeMirror 6 之上实现；Alt+拖拽任何时候产生矩形选区；列模式开启后普通拖拽也矩形化。
// 宿主（EditView）经 ColumnSessionHost 注入回调：子模块不反向引用 edit.ts。
import { EditorSelection, type SelectionRange, type Text } from '@codemirror/state';
import type { EditorView } from '@codemirror/view';
import { indentUnit } from '@codemirror/language';
import { columnDecorRefresh } from './column-decor';
import {
  autoScrollBeyond,
  charAtVisualCol,
  clusterDeleteRange,
  rectFromCells,
  rectLines,
  rectText,
  stepVisualCol,
  visualColOf,
  visualWidth,
  type RectSpan,
} from './rect';

/** 拖拽 / 键盘扩块用的文档坐标：行号（1 起）与视觉列（0 起）。 */
export type Cell = { line: number; cell: number };

/** 列会话对宿主的回调注入面：取编辑器视图与只读/销毁状态，通知查找范围与状态栏刷新。 */
export interface ColumnSessionHost {
  /** 当前编辑器视图；未挂载（初始化读取中）或已销毁时为 null */
  view: EditorView | null;
  /** 宿主根元素（列模式 crosshair 光标类挂这里） */
  hostEl: HTMLElement;
  isReadOnly(): boolean;
  isDestroyed(): boolean;
  /** 查找栏「仅选区内」范围随矩形变化刷新 */
  refreshFindScope(): void;
  /** 状态栏上报（选区/矩形/列模式变化后） */
  report(): void;
}

const isLowSurrogate = (code: number): boolean => code >= 0xdc00 && code <= 0xdfff;

/** 把行文本补到视觉列 col 所需的空格（已达到或超过该列时为空串）。 */
const padTo = (col: number, text: string): string => ' '.repeat(Math.max(0, col - visualWidth(text)));

/** 两次文本之间的净插入：公共前后缀之外的那一段；文本相同返回 null。切点落在代理对中间时退回字符边界。 */
function netInsertion(before: string, after: string): string | null {
  if (before === after) return null;
  let head = 0;
  const shared = Math.min(before.length, after.length);
  while (head < shared && before.charCodeAt(head) === after.charCodeAt(head)) head++;
  let tail = 0;
  while (tail < shared - head && before.charCodeAt(before.length - 1 - tail) === after.charCodeAt(after.length - 1 - tail)) tail++;
  const splits = (text: string, at: number): boolean => at > 0 && at < text.length && isLowSurrogate(text.charCodeAt(at));
  if (splits(before, head) || splits(after, head)) head--;
  if (tail > 0 && (splits(before, before.length - tail) || splits(after, after.length - tail))) tail--;
  return after.slice(head, after.length - tail);
}

export class ColumnSession {
  columnMode = false;
  /**
   * 活动矩形（视觉列口径）。右键不得清掉；列命令读它，不事后从选区猜。
   * colEnd === colStart 是零宽的竖直多行光标；lines 存在时行不连续（Alt+点击增删过光标）；
   * cursorCols 存在时各行有自己的列光标（不等宽的粘贴或删除之后）。
   */
  columnRect: RectSpan | null = null;
  /** 拖拽起点；x 是按下处的屏幕横坐标，用来判定「竖直拖拽」的小幅横向抖动。 */
  dragAnchor: (Cell & { x: number }) | null = null;
  keyboardRect: { anchor: Cell; head: Cell } | null = null;
  cancelColumnDrag: (() => void) | null = null;
  /** 右键按下期间、拖拽中、列事务自身派发期间为真：这期间的选区变更不代表用户新选择，不作废矩形。 */
  preserveRect = false;
  /**
   * 输入法组字期间的列会话快照（见 beginColumnComposition）。组字期间浏览器只在主光标处上字，
   * 矩形保持不动；上屏后按快照把提交文本补写到各行（见 syncColumnComposition）。
   */
  imeColumn: { rect: RectSpan; rows: number[]; texts: Map<number, string>; mainLine: number; targets: Map<number, string> } | null = null;
  /** compositionend 已到：此后到达的文档更新都是最终提交，可以在微任务里对账。 */
  imeEnding = false;
  imeSyncQueued = false;
  imeReleaseTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(private readonly h: ColumnSessionHost) {}

  /** 销毁收尾：终止未决拖拽与组字会话。 */
  dispose(): void {
    this.cancelColumnDrag?.();
    this.dragAnchor = null;
    this.dropColumnComposition();
  }

  /** Shift+方向键是否按列扩块：列模式开着，或手上已有列会话（Alt+拖拽 / Alt+点击建的）。 */
  columnKeys(): boolean {
    return this.columnMode || this.columnRect != null;
  }

  /** 指针所在视觉字符格（向下取整；jsdom 等无布局环境回退按字符宽度折算）。竖直拖过同一格也有宽度 1。 */
  cellAt(view: EditorView, e: MouseEvent): Cell | null {
    const pos = view.posAtCoords({ x: e.clientX, y: e.clientY }, false);
    if (pos == null) return null;
    const line = view.state.doc.lineAt(pos);
    const origin = view.coordsAtPos(pos);
    const w = view.defaultCharacterWidth || 8;
    const col = visualColOf(line.text, Math.max(0, pos - line.from));
    // 按 CM 命中的字符位置换算，保留软换行的逻辑列；仅行尾之外增加虚拟空格。
    const extra = origin && pos === line.to ? Math.max(0, Math.floor((e.clientX - origin.left) / w)) : 0;
    return { line: line.number, cell: col + extra };
  }

  /** 右键按住期间保留矩形：按下时置位，指针在窗口任意位置（含编辑区之外）抬起即复位。 */
  holdRectUntilPointerUp(): void {
    this.preserveRect = true;
    const target = this.h.view?.dom.ownerDocument.defaultView ?? window;
    const release = (): void => {
      target.removeEventListener('mouseup', release, true);
      this.preserveRect = false;
    };
    target.addEventListener('mouseup', release, true);
  }

  /**
   * 列拖拽（列模式下的普通拖拽，或任何时刻的 Alt+拖拽）。在同一视觉列上竖直拖动、横向抖动不足三分之一格时
   * 得到零宽的竖直多行光标；横向拖开才是有宽矩形。Alt+单击（没有拖出格）改为增删一个列光标。
   */
  beginColumnDrag(view: EditorView, e: MouseEvent): boolean {
    const anchor = this.cellAt(view, e);
    if (!anchor) return false;
    this.cancelColumnDrag?.();
    this.dropColumnComposition();
    this.keyboardRect = null;
    this.dragAnchor = { ...anchor, x: e.clientX };
    e.preventDefault();
    const charWidth = view.defaultCharacterWidth || 8;
    /** 指针处的格；竖直拖动（跨行且横向抖动不足三分之一格）时列锁定在起点格上，得到零宽的列光标。 */
    const cellAt = (ev: MouseEvent): { cell: Cell; vertical: boolean } | null => {
      const cur = this.cellAt(this.h.view!, ev);
      const start = this.dragAnchor;
      if (!cur) return null;
      const vertical = !!start && cur.line !== start.line && Math.abs(ev.clientX - start.x) < charWidth * 0.35;
      return { cell: vertical && start ? { line: cur.line, cell: start.cell } : cur, vertical };
    };
    let autoScrollRaf = 0;
    const runMove = (ev: MouseEvent): void => {
      const start = this.dragAnchor;
      if (!start || !this.h.view) return;
      autoScrollBeyond(this.h.view.scrollDOM, ev.clientY, () => (autoScrollRaf = requestAnimationFrame(() => runMove(ev))));
      const hit = cellAt(ev);
      if (!hit) return;
      const rect = rectFromCells(start, hit.cell, hit.vertical);
      if (rect) this.applyColumnRect(rect, hit.cell.line);
      else this.selectOnLine(start, hit.cell);
    };
    const move = (ev: MouseEvent): void => {
      if (!this.dragAnchor || !this.h.view) return;
      if (autoScrollRaf) cancelAnimationFrame(autoScrollRaf);
      runMove(ev);
    };
    const cleanup = (): void => {
      window.removeEventListener('mousemove', move);
      window.removeEventListener('mouseup', up);
      window.removeEventListener('blur', cancel);
      window.removeEventListener('pointercancel', cancel);
      if (autoScrollRaf) cancelAnimationFrame(autoScrollRaf);
      this.cancelColumnDrag = null;
    };
    // 窗口失焦、指针被系统取消（触控笔、系统手势）：拖拽半途而止，已拖出的选区原样保留
    const cancel = (): void => {
      cleanup();
      this.dragAnchor = null;
    };
    const up = (ev: MouseEvent): void => {
      const start = this.dragAnchor;
      // 指针在编辑区之外松开时取不到位置：按起点收尾
      const hit = cellAt(ev) ?? (start ? { cell: start, vertical: false } : null);
      cleanup();
      this.dragAnchor = null;
      if (!start || !hit || !this.h.view) return;
      const rect = rectFromCells(start, hit.cell, hit.vertical);
      if (!rect && e.altKey && !this.columnMode && hit.cell.line === start.line && hit.cell.cell === start.cell) {
        this.toggleColumnCaret(hit.cell);
        this.h.view.focus();
        return;
      }
      if (rect) this.applyColumnRect(rect, hit.cell.line);
      else this.selectOnLine(start, hit.cell);
      this.h.view.focus();
    };
    this.cancelColumnDrag = cancel;
    window.addEventListener('mousemove', move);
    window.addEventListener('mouseup', up);
    window.addEventListener('blur', cancel);
    window.addEventListener('pointercancel', cancel);
    return true;
  }

  /** 同一逻辑行按普通文本选择，不能在松手时把已拖出的选区抹成光标。 */
  selectOnLine(a: Cell, b: Cell): void {
    const view = this.h.view;
    if (!view) return;
    this.columnRect = null;
    const line = view.state.doc.line(a.line);
    view.dispatch({ selection: {
      anchor: line.from + charAtVisualCol(line.text, a.cell),
      head: line.from + charAtVisualCol(line.text, b.cell),
    } });
    this.h.refreshFindScope();
  }

  /**
   * Alt+点击：点击处新增一个列光标；该行已有列光标则移除。行可以不连续，各光标的列也可以不同；
   * 只剩一行时结束列会话，留一个普通光标。
   */
  toggleColumnCaret(cell: Cell): void {
    const view = this.h.view;
    if (!view) return;
    const doc = view.state.doc;
    const rect = this.columnRect;
    if (!rect) {
      const main = view.state.selection.main.head;
      const line = doc.lineAt(main);
      if (line.number === cell.line) return; // 点在主光标所在行：没有第二个光标可加
      this.applyColumnRect(this.caretRect([{ line: line.number, cell: visualColOf(line.text, main - line.from) }, cell]));
      return;
    }
    const rows = rectLines(rect);
    const cols = this.caretColumns(rect);
    const at = rows.indexOf(cell.line);
    if (at < 0) {
      // 有宽矩形：新行并入同一窗口；零宽列光标：新光标落在点击的列
      const lines = [...rows, cell.line].sort((a, b) => a - b);
      const next: RectSpan = rect.colEnd > rect.colStart && !rect.cursorCols
        ? { ...rect, fromLine: lines[0]!, toLine: lines[lines.length - 1]!, lines }
        : this.caretRect(rows.map((line, index) => ({ line, cell: cols[index]! })).concat({ line: cell.line, cell: cell.cell }));
      this.applyColumnRect(next, cell.line);
      return;
    }
    const rest = rows.map((line, index) => ({ line, cell: cols[index]! })).filter(({ line }) => line !== cell.line);
    if (rest.length < 2) {
      // 只剩本行一个光标：结束列会话，退回该行的普通光标（点击格即光标列）
      const target = rest[0] ?? cell;
      this.columnRect = null;
      this.keyboardRect = null;
      this.preserveRect = true;
      const line = doc.line(target.line);
      view.dispatch({ selection: { anchor: line.from + charAtVisualCol(line.text, target.cell) } });
      this.preserveRect = false;
      this.h.refreshFindScope();
      this.h.report();
      return;
    }
    this.applyColumnRect(this.caretRect(rest), rest[Math.max(0, Math.min(at, rest.length - 1))]!.line);
  }

  /** 一组零宽列光标（行、视觉列）→ 矩形：列全相同用统一列，否则逐行记 cursorCols；行不连续时记 lines。 */
  caretRect(carets: Cell[]): RectSpan {
    const sorted = [...carets].sort((a, b) => a.line - b.line);
    const lines = sorted.map(({ line }) => line);
    const cols = sorted.map(({ cell }) => cell);
    const uniform = cols.every(cell => cell === cols[0]);
    const contiguous = lines.every((line, index) => index === 0 || line === lines[index - 1]! + 1);
    const col = cols[0] ?? 0;
    return {
      fromLine: lines[0] ?? 1, toLine: lines[lines.length - 1] ?? 1, colStart: col, colEnd: col,
      ...(uniform ? {} : { cursorCols: cols }), ...(contiguous ? {} : { lines }),
    };
  }

  /** 零宽矩形各行的列光标（没有逐行记录时都是 colStart）。 */
  caretColumns(rect: RectSpan): number[] {
    return rect.cursorCols ? [...rect.cursorCols] : rectLines(rect).map(() => rect.colStart);
  }

  /** 矩形各行在文档 doc 上的选区：零宽列光标落各行自己的列，有宽窗口覆盖 [colStart, colEnd)；短行钳到行尾。 */
  columnSelection(rect: RectSpan, doc: Text, mainLine?: number): EditorSelection {
    const perRow = !!rect.cursorCols;
    const wide = !perRow && rect.colEnd > rect.colStart;
    const ranges: SelectionRange[] = [];
    let main = -1;
    rectLines(rect).forEach((n, index) => {
      if (n < 1 || n > doc.lines) return;
      const line = doc.line(n);
      const col = perRow ? rect.cursorCols![index]! : rect.colStart;
      const from = line.from + charAtVisualCol(line.text, col);
      const to = wide ? line.from + charAtVisualCol(line.text, rect.colEnd) : from;
      if (mainLine === n) main = ranges.length;
      ranges.push(EditorSelection.range(from, to));
    });
    return EditorSelection.create(ranges, main >= 0 ? main : ranges.length - 1);
  }

  /** 主光标所在的行是否在矩形里；不在时主 range 取末行。 */
  mainColumnLine(rect: RectSpan): number | undefined {
    const view = this.h.view;
    if (!view) return undefined;
    const rows = rectLines(rect);
    const main = view.state.doc.lineAt(view.state.selection.main.head).number;
    return rows.includes(main) ? main : undefined;
  }

  /** 施加矩形：各行按视觉列窗口建 range 并整体替换选区；headLine 所在行为主 range，视口外时滚入。 */
  applyColumnRect(rect: RectSpan, headLine?: number): void {
    const view = this.h.view;
    if (!view) return;
    this.keyboardRect = null;
    const selection = this.columnSelection(rect, view.state.doc, headLine ?? this.mainColumnLine(rect));
    if (!selection.ranges.length) {
      this.columnRect = null;
      return;
    }
    this.columnRect = rect;
    this.preserveRect = true;
    try {
      view.dispatch({ selection, scrollIntoView: true });
    } finally {
      this.preserveRect = false;
    }
    this.h.refreshFindScope();
  }

  /**
   * 键盘扩块：Alt+Shift+↑/↓ 增减矩形行数，列模式（或列会话中）的 Shift+↑/↓ 同效。
   * 无矩形时从光标处起零宽矩形（光标列 = 视觉列）。
   */
  growColumnRect(dir: 1 | -1): void {
    this.extendColumnSelection(dir, 0);
  }

  /** 横向扩块（Alt+Shift+←/→，列模式或列会话中的 Shift+←/→）：一步跨一个完整的字素簇，不停在宽字符的半格上 */
  growColumnHorizontal(dir: 1 | -1): void {
    this.extendColumnSelection(0, dir);
  }

  private extendColumnSelection(rows: number, cols: number): void {
    const view = this.h.view;
    if (!view) return;
    const doc = view.state.doc;
    const point = (pos: number): Cell => {
      const line = doc.lineAt(pos);
      return { line: line.number, cell: visualColOf(line.text, pos - line.from) };
    };
    const selection = view.state.selection.main;
    const r = this.columnRect;
    const previous = this.keyboardRect ?? (r ? {
      anchor: { line: r.fromLine, cell: r.colStart }, head: { line: r.toLine, cell: r.colEnd },
    } : { anchor: point(selection.anchor), head: point(selection.head) });
    const line = Math.min(doc.lines, Math.max(1, previous.head.line + rows));
    const cell = cols ? stepVisualCol(doc.line(line).text, previous.head.cell, cols > 0 ? 1 : -1) : previous.head.cell;
    const head = { line, cell: Math.max(0, cell) };
    const anchor = previous.anchor;
    this.applyColumnRect({ fromLine: Math.min(anchor.line, head.line), toLine: Math.max(anchor.line, head.line),
      colStart: Math.min(anchor.cell, head.cell), colEnd: Math.max(anchor.cell, head.cell) }, head.line);
    this.keyboardRect = { anchor, head };
  }

  /** Escape 清矩形回单光标；无矩形返回 false 放行默认行为 */
  escapeColumnRect(): boolean {
    const view = this.h.view;
    if (!this.columnRect || !view) return false;
    const main = view.state.selection.main;
    this.columnRect = null;
    this.keyboardRect = null;
    this.dropColumnComposition();
    this.preserveRect = true;
    view.dispatch({ selection: { anchor: main.head } });
    this.preserveRect = false;
    this.h.refreshFindScope();
    this.h.report();
    return true;
  }

  /** 矩形在不经选区事务的情况下变了（单击作废、关闭列模式）：让行尾虚拟列装饰按新矩形重建。 */
  touchColumnDecor(): void {
    if (this.h.view && !this.h.isDestroyed()) this.h.view.dispatch({ effects: columnDecorRefresh.of(null) });
  }

  // ---- 输入法组字与列会话 ----

  /** 组字开始：记下列会话与各行文本。组字期间只有主光标处上字，矩形不随选区同步被清。 */
  beginColumnComposition(view: EditorView): void {
    const rect = this.columnRect;
    if (!rect || this.h.isReadOnly()) return;
    const doc = view.state.doc;
    const rows = rectLines(rect).filter(n => n >= 1 && n <= doc.lines);
    if (!rows.length) return;
    const mainLine = doc.lineAt(view.state.selection.main.head).number;
    clearTimeout(this.imeReleaseTimer);
    this.imeEnding = false;
    this.imeColumn = {
      rect, rows, mainLine: rows.includes(mainLine) ? mainLine : rows[0]!,
      texts: new Map(rows.map(n => [n, doc.line(n).text])),
      targets: new Map(),
    };
  }

  /** 组字结束：提交可能紧随其后才到编辑器（也可能先于本事件到达），两种次序都在微任务里对账。 */
  endColumnComposition(): void {
    if (!this.imeColumn) return;
    this.imeEnding = true;
    this.queueColumnCompositionSync();
    clearTimeout(this.imeReleaseTimer);
    this.imeReleaseTimer = setTimeout(() => this.dropColumnComposition(), 300);
  }

  /** 组字被别的事打断（单击、重新拖拽、换模式）：放弃对账，矩形交回常规规则处置。 */
  dropColumnComposition(): void {
    clearTimeout(this.imeReleaseTimer);
    this.imeReleaseTimer = undefined;
    this.imeColumn = null;
    this.imeEnding = false;
  }

  queueColumnCompositionSync(): void {
    if (this.imeSyncQueued) return;
    this.imeSyncQueued = true;
    queueMicrotask(() => {
      this.imeSyncQueued = false;
      this.syncColumnComposition();
    });
  }

  /**
   * 上屏对账：主光标行相对组字开始时的净变化，就是输入法最终上屏的文本。把它按同一视觉列补写到会话的其余各行
   * （编辑器的多光标组字只镜像到各行光标的实际位置，短行不会补虚拟空格），各行收敛到上屏内容之后的新零宽列光标。
   * 对账与组字提交在历史里并成一步（同一 compose 事件），一次撤销回退整次上屏。
   */
  syncColumnComposition(): void {
    const snap = this.imeColumn;
    const view = this.h.view;
    if (!snap || !view || this.h.isDestroyed()) return;
    const doc = view.state.doc;
    if (snap.mainLine > doc.lines) {
      this.dropColumnComposition();
      return;
    }
    const committed = netInsertion(snap.texts.get(snap.mainLine)!, doc.line(snap.mainLine).text);
    if (committed === null) return; // 主行还没有净变化：提交晚于 compositionend，等下一次文档更新
    const { rect } = snap;
    const perRow = !!rect.cursorCols;
    const wide = !perRow && rect.colEnd > rect.colStart;
    const changes: { from: number; to: number; insert: string }[] = [];
    const carets: Cell[] = [];
    const ranges: SelectionRange[] = [];
    let main = -1;
    let offset = 0;
    snap.rows.forEach((n, index) => {
      if (n > doc.lines) return;
      const before = snap.texts.get(n)!;
      const current = doc.line(n).text;
      const col = perRow ? (rect.cursorCols?.[index] ?? rect.colStart) : rect.colStart;
      const width = visualWidth(before);
      const from = width < col ? before.length : charAtVisualCol(before, col);
      const to = wide && width >= col ? charAtVisualCol(before, rect.colEnd) : from;
      const pad = ' '.repeat(Math.max(0, col - width));
      const target = before.slice(0, from) + pad + committed + before.slice(to);
      const line = doc.line(n);
      // 该行被上屏之外的编辑改过：不动它，免得覆盖别处的内容
      const untouched = current === before || current === snap.targets.get(n)
        || netInsertion(before, current) === committed;
      if (current !== target) {
        if (n !== snap.mainLine && !untouched) return;
        changes.push({ from: line.from, to: line.to, insert: target });
      }
      snap.targets.set(n, target);
      const at = line.from + offset + from + pad.length + committed.length;
      carets.push({ line: n, cell: col + visualWidth(committed, col) });
      if (n === snap.mainLine) main = ranges.length;
      ranges.push(EditorSelection.cursor(at));
      offset += target.length - current.length;
    });
    if (!ranges.length) {
      this.dropColumnComposition();
      return;
    }
    const next = this.caretRect(carets);
    this.columnRect = next;
    this.keyboardRect = null;
    this.preserveRect = true;
    try {
      view.dispatch(changes.length
        ? { changes, selection: EditorSelection.create(ranges, Math.max(0, main)), userEvent: 'input.type.compose' }
        : { selection: EditorSelection.create(ranges, Math.max(0, main)) });
    } finally {
      this.preserveRect = false;
    }
    this.h.refreshFindScope();
    this.h.report();
    // 上屏已落到各行：对账结束。之后的文档更新（紧接着的删除、继续键入）都是新的编辑，不再按快照重放
    this.dropColumnComposition();
  }

  /**
   * 视觉矩形 → 逐行 CM 变更的通用映射：
   * a/b = 该行字符窗口 [a,b)（视觉列 colStart / colEnd 映射的结果）；pad > 0 表示 colStart 超出行尾
   * （虚拟列），由 gen 决定是否前置补空格。gen 返回 null 跳过该行。
   */
  visualChanges(
    rect: RectSpan,
    gen: (n: number, lineFrom: number, a: number, b: number, text: string, pad: number) => { from: number; to: number; insert: string } | null
  ): { from: number; to: number; insert: string }[] {
    const view = this.h.view;
    if (!view || !rect) return [];
    const doc = view.state.doc;
    const out: { from: number; to: number; insert: string }[] = [];
    for (const n of rectLines(rect)) {
      if (n < 1 || n > doc.lines) continue;
      const line = doc.line(n);
      const w = visualWidth(line.text);
      const c =
        w < rect.colStart
          ? gen(n, line.from, line.length, line.length, line.text, rect.colStart - w)
          : gen(n, line.from, charAtVisualCol(line.text, rect.colStart), charAtVisualCol(line.text, rect.colEnd), line.text, 0);
      if (c) out.push(c);
    }
    return out;
  }

  /**
   * 对矩形各行的窗口做同一改写：content 是该行窗口的新内容（短行先补虚拟空格再写入），null 表示这一行不动。
   * 返回变更与改写后的窗口——右缘取各行新内容的最大宽度，只增不减，链式操作因此不丢选区上下文。
   */
  rewriteColumn(
    rect: RectSpan,
    content: (n: number, text: string, a: number, b: number) => string | null
  ): { changes: { from: number; to: number; insert: string }[]; next: RectSpan } {
    const doc = this.h.view!.state.doc;
    const changes: { from: number; to: number; insert: string }[] = [];
    let right = rect.colEnd;
    for (const n of rectLines(rect)) {
      if (n < 1 || n > doc.lines) continue;
      const line = doc.line(n);
      const width = visualWidth(line.text);
      const virtual = width < rect.colStart;
      const a = virtual ? line.text.length : charAtVisualCol(line.text, rect.colStart);
      const b = virtual ? line.text.length : charAtVisualCol(line.text, rect.colEnd);
      const next = content(n, line.text, a, b);
      if (next === null || (virtual && !next)) continue;
      right = Math.max(right, rect.colStart + visualWidth(next, rect.colStart));
      const insert = (virtual ? ' '.repeat(rect.colStart - width) : '') + next;
      if (insert !== line.text.slice(a, b)) changes.push({ from: line.from + a, to: line.from + b, insert });
    }
    return { changes, next: { ...rect, colEnd: right } };
  }

  /**
   * 列事务：变更、更新后的矩形与选区同一次派发，一步撤销；随后同步查找范围与状态栏。
   * 选区按「应用变更之后」的文档计算：先用同一份变更试算一次拿到新文档，不派发。
   */
  commitColumn(changes: { from: number; to: number; insert: string }[], next: RectSpan, userEvent = 'column.edit'): void {
    const view = this.h.view;
    if (!view) return;
    const preview = view.state.update({ changes });
    this.columnRect = next;
    this.keyboardRect = null;
    this.preserveRect = true;
    try {
      view.dispatch({ changes, selection: this.columnSelection(next, preview.newDoc, this.mainColumnLine(next)), userEvent });
    } finally {
      this.preserveRect = false;
    }
    // 状态栏同步来自上面那次派发：事务显式设置了选区，更新监听必然上报一次（此时矩形已是更新后的那一个），不重复上报
    this.h.refreshFindScope();
  }

  /**
   * 列内键入：把文本落到每个列光标 / 矩形窗口所在的视觉列。短行先补空格到该列（行尾之外是虚拟格），
   * 有宽窗口被替换。落字后折叠为零宽列光标，停在刚键入内容之后——连续键入因此逐字追加，而不是互相覆盖。
   */
  typeInColumn(text: string): boolean {
    const view = this.h.view;
    const rect = this.columnRect;
    if (!view || !rect || this.h.isReadOnly() || text.includes('\n')) return false;
    const doc = view.state.doc;
    const rows = rectLines(rect);
    if (rows.length < 2) return false; // 单行光标：交给编辑器默认行为
    const perRow = !!rect.cursorCols;
    const wide = !perRow && rect.colEnd > rect.colStart;
    const changes: { from: number; to: number; insert: string }[] = [];
    const carets: Cell[] = [];
    rows.forEach((n, index) => {
      if (n < 1 || n > doc.lines) return;
      const line = doc.line(n);
      const col = perRow ? (rect.cursorCols?.[index] ?? rect.colStart) : rect.colStart;
      const virtual = visualWidth(line.text) < col;
      const from = virtual ? line.text.length : charAtVisualCol(line.text, col);
      const to = wide && !virtual ? charAtVisualCol(line.text, rect.colEnd) : from;
      changes.push({ from: line.from + from, to: line.from + to, insert: (virtual ? padTo(col, line.text) : '') + text });
      carets.push({ line: n, cell: col + visualWidth(text, col) });
    });
    this.commitColumn(changes, this.caretRect(carets), 'input.type');
    return true;
  }

  /** 多行列光标上的 Tab：在列位插入缩进单位，列光标随之右移，不破坏列选区。 */
  columnTab(): boolean {
    const view = this.h.view;
    if (!view || !this.columnRect || this.h.isReadOnly()) return false;
    if (rectLines(this.columnRect).length < 2) return false;
    return this.typeInColumn(view.state.facet(indentUnit));
  }

  /** 零宽列光标的逐行删除：退格删光标左侧一个完整字素簇并让列光标随之前移；向前删除删光标处一个字素簇，列光标不动。
   *  光标落在行尾之外的虚拟格上时没有字符可删，只把列位挪回一格；整行都在行首 / 行尾之外时该行不动作。
   *  返回 false = 没有列会话可删（调用方放行编辑器默认行为）。 */
  deleteColumnCluster(dir: 'backward' | 'forward'): boolean {
    const view = this.h.view;
    const rect = this.columnRect;
    if (!view || !rect || this.h.isReadOnly()) return false;
    const rows = rectLines(rect);
    if (rows.length < 2) return false;
    const doc = view.state.doc;
    const changes: { from: number; to: number; insert: string }[] = [];
    const carets: Cell[] = [];
    let touched = false;
    rows.forEach((n, index) => {
      if (n < 1 || n > doc.lines) return;
      const line = doc.line(n);
      const col = rect.cursorCols?.[index] ?? rect.colStart;
      const hit = clusterDeleteRange(line.text, col, dir);
      // 虚拟格上没有字符可删：只把列位挪回一格
      const retreat = !hit && dir === 'backward' && col > 0 && visualWidth(line.text) < col;
      if (hit) {
        changes.push({ from: line.from + hit.from, to: line.from + hit.to, insert: '' });
      }
      if (hit || retreat) touched = true;
      carets.push({ line: n, cell: hit ? hit.col : retreat ? col - 1 : col });
    });
    if (!touched) return true; // 各行都没有可删的内容：按键由列会话吃掉，不去做跨行合并
    this.commitColumn(changes, this.caretRect(carets), 'delete');
    return true;
  }

  /** 矩形逐行文本（视觉口径：短行按视觉宽度补齐，通用复制语义） */
  visualRectText(): string[] {
    const view = this.h.view;
    const rect = this.columnRect;
    if (!rect || !view) return [];
    return rectText(rect, n => view.state.doc.line(n).text);
  }

  lineRef(n: number): { from: number; text: string } {
    const l = this.h.view!.state.doc.line(n);
    return { from: l.from, text: l.text };
  }

  /** 列模式开时编辑区 crosshair 光标反馈 */
  syncColumnCursor(): void {
    this.h.hostEl.classList.toggle('col-mode', this.columnMode);
    if (this.h.view) this.h.view.scrollDOM.classList.toggle('col-mode', this.columnMode);
  }
}
