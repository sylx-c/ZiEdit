// edit-column-commands —— 列命令（视觉列口径 + 虚拟空格；公有化供右键「列操作 ▸」与菜单）：
// 填充、结构化编号、大小写、删除、剪切/粘贴/求和、插空列、按列排序去重、补齐、编号增减、对齐，
// 以及删除键 / 粘贴键在列会话上的路由判决。
// 改写类命令一律先看只读：只读下立即返回，不动文档也不动选区。
// 宿主（EditView）经 ColumnCommandsHost 注入回调；列会话状态经 ColumnSession 读写，不反向引用 edit.ts。
import { EditorSelection } from '@codemirror/state';
import type { EditorView } from '@codemirror/view';
import { t, tf } from '../common/i18n';
import { readClipboardText, writeClipboardText } from '../common/clipboard';
import {
  columnNumberFormatter,
  columnPasteChanges,
  dedupeColumnBlock,
  charAtVisualCol,
  insertColumnChanges,
  planColumnPaste,
  rectInsertBlankChanges,
  rectLines,
  rectNumberChanges,
  rectSum,
  sortColumnBlock,
  visualColOf,
  visualWidth,
  wasRectCopy,
  type ColumnNumberingOptions,
  type RectSpan,
} from './rect';
import type { ColumnSession } from './edit-column-session';

/** 列命令对宿主的回调注入面：取视图/状态、选区与矩形判决、对话框与状态栏通知。 */
export interface ColumnCommandsHost {
  /** 当前编辑器视图；未挂载或已销毁时为 null */
  view: EditorView | null;
  /** 列会话（矩形 / 列模式 / 列事务的唯一持有者） */
  session: ColumnSession;
  isReadOnly(): boolean;
  isDestroyed(): boolean;
  /** 当前选区 ranges（按 from 排序） */
  ranges(): { from: number; to: number }[];
  /** 记下的矩形优先；否则从当前选区钳回（CM 越界 range 不再整块作废） */
  activeRect(): RectSpan | null;
  /** 应用内警示框（不连续矩形等提示） */
  alert(msg: string): void;
  /** 非模态轻提示（求和结果等） */
  flash(msg: string): void;
  /** 填充文本询问；null = 取消 */
  askFillText(): Promise<string | null>;
  /** 「列编号」参数弹窗（宿主渲染）；null = 取消 */
  askColumnNumbering(): Promise<ColumnNumberingOptions | null>;
  refreshFindScope(): void;
  report(): void;
}

export class ColumnCommands {
  constructor(private readonly h: ColumnCommandsHost) {}

  private get session(): ColumnSession {
    return this.h.session;
  }

  async cmdFill(): Promise<void> {
    if (this.h.isReadOnly() || !this.h.view) return;
    const rect = this.session.columnRect;
    const asked = await this.h.askFillText();
    if (asked === null || this.h.isDestroyed() || !this.h.view || this.h.isReadOnly()) return; // 取消；空串 = 清空窗口内容
    if (rect) {
      // 矩形填充：各行窗口换成填充文本，窗口宽度随之更新；短行先补虚拟空格
      const { changes, next } = this.session.rewriteColumn(rect, () => asked);
      this.session.commitColumn(changes, next);
      this.h.view.focus();
      return;
    }
    if (!asked) return;
    // 无矩形：插入列——从光标行到文末，按光标的视觉列插入，短行补空格
    const view = this.h.view;
    const pos = view.state.selection.main.head;
    const line = view.state.doc.lineAt(pos);
    const changes = insertColumnChanges(line.number, visualColOf(line.text, pos - line.from), n => this.session.lineRef(n), asked, view.state.doc.lines);
    if (changes.length) view.dispatch({ changes, userEvent: 'column.edit' });
    view.focus();
    this.h.report();
  }

  /**
   * 结构化列编号：各行窗口换成 start + i × step 的序号（进制、补零位数、前后缀见 ColumnNumberingOptions）。
   * 未传参数时交给宿主的参数弹窗（askColumnNumbering）；没有弹窗、取消或只读时不动作。
   */
  async cmdNumbering(opts?: ColumnNumberingOptions): Promise<void> {
    if (this.h.isReadOnly() || !this.h.view) return;
    const rect = this.session.columnRect;
    let options: ColumnNumberingOptions | null | undefined = opts;
    if (!options) {
      options = await this.h.askColumnNumbering();
      if (!options || this.h.isDestroyed() || this.h.isReadOnly() || !this.h.view) return;
    }
    const format = columnNumberFormatter(options);
    if (rect) {
      let index = 0;
      // 末行是空行时不编号，也不占序号
      const { changes, next } = this.session.rewriteColumn(rect, (n, text) => n === rect.toLine && !text.trim() ? null : format(index++));
      this.session.commitColumn(changes, next);
      this.h.view.focus();
      return;
    }
    // 没有记下的矩形、只有零散选区：逐个选区写序号
    const changes = this.h.ranges().map((r, i) => ({ from: r.from, to: r.to, insert: format(i) }));
    this.h.view.dispatch({ changes, userEvent: 'column.edit' });
    this.h.view.focus();
    this.h.report();
  }

  cmdCase(mode: 'upper' | 'lower'): void {
    if (this.h.isReadOnly() || !this.h.view) return;
    const rect = this.session.columnRect;
    if (rect) {
      const { changes, next } = this.session.rewriteColumn(rect, (_n, text, a, b) => {
        const slice = text.slice(a, b);
        return mode === 'upper' ? slice.toUpperCase() : slice.toLowerCase();
      });
      this.session.commitColumn(changes, next);
      this.h.view.focus();
      return;
    }
    const changes = this.h.ranges().map(r => {
      const slice = this.h.view!.state.sliceDoc(r.from, r.to);
      return { from: r.from, to: r.to, insert: mode === 'upper' ? slice.toUpperCase() : slice.toLowerCase() };
    });
    if (changes.length) this.h.view.dispatch({ changes, userEvent: 'column.edit' });
    this.h.view.focus();
    this.h.report();
  }

  /** 删除矩形窗口内容（右键「删除列」与宽矩形上的删除键共用），收敛到左缘的零宽列光标。
   *  零宽列光标上没有可删的窗口：不动作、选区原样保留（逐字删除走退格 / 向前删除）。 */
  cmdDelete(): void {
    if (this.h.isReadOnly() || !this.h.view) return;
    const rect = this.session.columnRect;
    if (rect) {
      if (rect.cursorCols || rect.colEnd === rect.colStart) return;
      const changes = this.session.visualChanges(rect, (_n, lf, a, b, _text, pad) => pad > 0 || b <= a ? null : { from: lf + a, to: lf + b, insert: '' });
      this.session.commitColumn(changes, { ...rect, colEnd: rect.colStart });
      this.h.view.focus();
      return;
    }
    const changes = this.h.ranges().filter(r => r.to > r.from).map(r => ({ from: r.from, to: r.to }));
    if (changes.length) this.h.view.dispatch({ changes, userEvent: 'column.edit' });
    this.h.view.focus();
    this.h.report();
  }

  /**
   * 列粘贴（语义矩阵）：判决单一函数 `planColumnPaste`（rect.ts），键位
   * Mod-v/右键粘贴/菜单粘贴同一判决——矩形活动（有宽）覆盖、零宽矩形与单光标列意图列插入、
   * 零宽×单行列位普通插入、其余普通粘贴；覆盖/列插入生成共口径（`columnPasteChanges`）：
   * 文末续行、块行数少于目标行不追加、EOL 缓冲恒 LF（CRLF 由保存侧按主行尾统一回写）、
   * 粘贴后列光标恢复与粘贴同一事务（一次撤销整体回退）。右键「列操作 ▸ 粘贴列」传 `{ force: true }`
   * （显式列意图，不限列模式）；粘贴键路由判决进入时缺省 force（读剪贴板后
   * 按实际文本终判来源标记，中途其它复制自动回普通粘贴）。
   */
  async cmdPaste(opts: { force?: boolean } = {}): Promise<void> {
    if (this.h.isReadOnly() || !this.h.view) return;
    const text = await readClipboardText();
    if (!text || this.h.isDestroyed() || !this.h.view || this.h.isReadOnly()) return;
    const view = this.h.view;
    const st = view.state;
    const sel = st.selection;
    let cursor: { line: number; col: number } | null = null;
    if (sel.ranges.length === 1 && sel.main.from === sel.main.to) {
      const ln = st.doc.lineAt(sel.main.head);
      cursor = { line: ln.number, col: visualColOf(ln.text, sel.main.head - ln.from) };
    }
    const plan = planColumnPaste({
      rect: this.session.columnRect,
      columnMode: this.session.columnMode,
      cursor,
      clipText: text,
      clipIsRect: text.includes('\n') && wasRectCopy(text),
      force: opts.force,
    });
    if (plan.kind === 'overwrite' || plan.kind === 'columnInsert') {
      const res = columnPasteChanges(plan, {
        lineAt: n => {
          const l = st.doc.line(n);
          return { from: l.from, text: l.text };
        },
        totalLines: st.doc.lines,
        docLength: st.doc.length,
      });
      this.session.columnRect = res.rectAfter;
      this.session.keyboardRect = null;
      this.session.preserveRect = true; // 同事务改选区（列光标恢复），勿让 updateListener 清掉矩形
      view.dispatch({
        changes: res.changes,
        selection: EditorSelection.create(res.selection.map(r => EditorSelection.range(r.from, r.to))),
        scrollIntoView: true,
        userEvent: 'input.paste',
      });
      this.session.preserveRect = false;
      this.h.refreshFindScope();
      view.focus();
      this.h.report();
      return;
    }
    if (plan.kind === 'plainAtCol') {
      // 零宽矩形 × 单行（矩阵）：列位普通单行插入（虚拟列补空格），矩形不保留
      const line = st.doc.line(plan.line);
      const w = visualWidth(line.text);
      const at = w < plan.col ? line.to : line.from + charAtVisualCol(line.text, plan.col);
      const insert = w < plan.col ? ' '.repeat(plan.col - w) + plan.text : plan.text;
      this.session.columnRect = null;
      view.dispatch({ changes: { from: at, to: at, insert }, selection: { anchor: at + insert.length }, userEvent: 'input.paste' });
      view.focus();
      return;
    }
    // 普通粘贴（矩阵未命中列语义）；多选区时保持既有逐光标分发（显式粘贴列入口可达的边角）
    const parts = text.split('\n');
    if (sel.ranges.length > 1) {
      const cursors = sel.ranges.map(r => r.to).sort((a, b) => a - b);
      view.dispatch({
        changes: cursors.map((pos, i) => ({ from: pos, insert: parts[Math.min(i, parts.length - 1)] ?? '' })),
        userEvent: 'input.paste',
      });
      view.focus();
      return;
    }
    view.dispatch(st.replaceSelection(text));
    view.focus();
  }

  /** 求和选区（列求和）：忽略非数字，结果闪示 + 复制；insert 时把结果写到主光标处（只读下只复制）。 */
  async cmdSum(insert = false): Promise<void> {
    if (!this.h.view) return;
    const cells = this.session.columnRect
      ? this.session.visualRectText()
      : this.h.ranges().map(r => this.h.view!.state.sliceDoc(r.from, r.to));
    const sum = rectSum(cells);
    if (sum === null) {
      this.h.flash(t('ed.sumNone'));
      return;
    }
    const pretty = String(Math.round(sum * 1e6) / 1e6);
    await writeClipboardText(pretty);
    this.h.flash(tf('ed.sumDone', pretty)); // 「（已复制）」已在词条里，不再重复拼接
    if (insert && !this.h.isReadOnly() && !this.h.isDestroyed() && this.h.view) {
      const at = this.h.view.state.selection.main.head;
      this.session.columnRect = null;
      this.h.view.dispatch({ changes: { from: at, insert: pretty }, selection: { anchor: at + pretty.length }, userEvent: 'column.edit' });
      this.h.refreshFindScope();
      this.h.view.focus();
      this.h.report();
    }
  }

  /** 插入矩形宽度的空列（不覆盖；短行先补到起始列）。选区右缘随之右移，把新空列一并框住。 */
  cmdInsertBlankColumn(): void {
    const rect = this.session.columnRect;
    if (this.h.isReadOnly() || !rect || !this.h.view) return;
    const changes = rectInsertBlankChanges(rect, n => this.session.lineRef(n));
    this.session.commitColumn(changes, { ...rect, colEnd: rect.colEnd + Math.max(1, rect.colEnd - rect.colStart) });
    this.h.view.focus();
  }

  /** 行序变换（按列排序 / 去重）：整块行重排后矩形不再对应原来的行，选区收成块首的单光标。 */
  private transformColumnRows(transform: (lines: string[], rect: RectSpan) => string[]): void {
    const rect = this.session.columnRect;
    const view = this.h.view;
    if (!rect || !view) return;
    const doc = view.state.doc;
    const rows = rectLines(rect);
    // 逐行点选出来的矩形可以不连续：只重排被框住的行却整块替换，会把中间没选的行删掉——不连续时不执行
    if (rows.some((n, index) => index > 0 && n !== rows[index - 1]! + 1)) {
      this.h.alert(t('msg.columnRectNotContiguous'));
      return;
    }
    const lines: string[] = [];
    for (const n of rows) lines.push(doc.line(n).text);
    const insert = transform(lines, rect).join('\n');
    if (insert === lines.join('\n')) {
      this.h.report();
      return;
    }
    const from = doc.line(rect.fromLine).from, to = doc.line(rect.toLine).to;
    this.session.columnRect = null;
    view.dispatch({ changes: { from, to, insert }, selection: { anchor: from }, userEvent: 'column.edit' });
    this.h.refreshFindScope();
    view.focus();
  }

  cmdSortColumn(descending = false): void {
    if (this.h.isReadOnly()) return;
    this.transformColumnRows((lines, r) => r.colEnd > r.colStart ? sortColumnBlock(lines, r.colStart, r.colEnd, descending) : lines);
  }

  cmdDedupeColumn(): void {
    if (this.h.isReadOnly()) return;
    this.transformColumnRows((lines, r) => r.colEnd > r.colStart ? dedupeColumnBlock(lines, r.colStart, r.colEnd) : lines);
  }

  /** 把矩形各行补空格到窗口右缘（长行不动）；矩形保持。 */
  cmdPadColumn(): void {
    const rect = this.session.columnRect;
    if (this.h.isReadOnly() || !rect || !this.h.view) return;
    const doc = this.h.view.state.doc;
    const changes: { from: number; to: number; insert: string }[] = [];
    for (const n of rectLines(rect)) {
      if (n < 1 || n > doc.lines) continue;
      const line = doc.line(n);
      const missing = rect.colEnd - visualWidth(line.text);
      if (missing > 0) changes.push({ from: line.to, to: line.to, insert: ' '.repeat(missing) });
    }
    this.session.commitColumn(changes, rect);
    this.h.view.focus();
  }

  /** 矩形窗口内完整的十进制数字统一增减（保留位数与前导零）。变宽的数字把窗口右缘撑开，窗口只增不减。 */
  cmdChangeColumnNumbers(delta: 1 | -1): void {
    const rect = this.session.columnRect;
    const view = this.h.view;
    if (this.h.isReadOnly() || !rect || !view) return;
    const doc = view.state.doc;
    const changes = rectNumberChanges(rect, n => this.session.lineRef(n), delta);
    if (!changes.length) {
      this.h.report();
      return;
    }
    let right = rect.colEnd;
    for (const n of rectLines(rect)) {
      if (n < 1 || n > doc.lines) continue;
      const line = doc.line(n);
      const row = changes.filter(change => change.from >= line.from && change.to <= line.to);
      if (!row.length) continue;
      // 原窗口右缘随本行数字的伸缩平移
      const shift = row.reduce((sum, change) => sum + change.insert.length - (change.to - change.from), 0);
      let text = '';
      let at = line.from;
      for (const change of row) {
        text += line.text.slice(at - line.from, change.from - line.from) + change.insert;
        at = change.to;
      }
      text += line.text.slice(at - line.from);
      right = Math.max(right, visualColOf(text, charAtVisualCol(line.text, rect.colEnd) + shift));
    }
    this.session.commitColumn(changes, { ...rect, colEnd: right });
    view.focus();
  }

  /** 列对齐（左 / 中 / 右）：各行窗口内容按最宽单元对齐，不足处补空格；矩形保持。 */
  cmdAlign(mode: 'left' | 'center' | 'right'): void {
    const rect = this.session.columnRect;
    if (this.h.isReadOnly() || !rect || !this.h.view) return;
    const cells = this.session.visualRectText().map(s => s.trim());
    if (!cells.length) return;
    // 窗口不因对齐而变窄：最宽单元不足原窗口宽度时，仍按原宽度铺排
    const col = rect.colStart;
    let width = Math.max(rect.colEnd - rect.colStart, 1);
    for (const cell of cells) width = Math.max(width, visualWidth(cell, col));
    let index = 0;
    const { changes, next } = this.session.rewriteColumn(rect, () => {
      const cell = cells[index++] ?? '';
      const rest = Math.max(0, width - visualWidth(cell, col));
      return mode === 'left' ? cell + ' '.repeat(rest)
        : mode === 'right' ? ' '.repeat(rest) + cell
        : ' '.repeat(Math.floor(rest / 2)) + cell + ' '.repeat(Math.ceil(rest / 2));
    });
    this.session.commitColumn(changes, next);
    this.h.view.focus();
  }

  /**
   * 删除键在列会话上的含义：有宽矩形——不论退格还是向前删除——都是删掉窗口内容，收敛到左缘的零宽列光标；
   * 零宽列光标——退格删光标左侧的一个字素簇，向前删除删光标所在的一个字素簇，列光标保持。
   * 没有列会话时返回 false，交给编辑器默认行为。
   */
  columnDeleteIfAny(dir: 'backward' | 'forward'): boolean {
    const rect = this.h.activeRect();
    if (!rect) return false;
    if (this.h.isReadOnly()) return true; // 只读：吞掉按键，矩形与文档都不动
    if (rect.colEnd > rect.colStart && !rect.cursorCols) {
      this.cmdDelete();
      return true;
    }
    // 零宽列光标不足两行时没有「列」可删：清掉这个只剩一行的会话，放行编辑器默认的退格 / 删除
    if (!this.session.deleteColumnCluster(dir)) {
      this.session.columnRect = null;
      this.session.keyboardRect = null;
      this.h.report();
      return false;
    }
    return true;
  }

  /**
   * Mod-v / 菜单粘贴的列粘贴路由：矩形活动（有宽=覆盖、零宽=列插入/
   * 列位插入）恒拦截走 `cmdPaste` 语义矩阵；单光标 +（列模式开或来源标记弱命中）也拦截，
   * 终判在 cmdPaste 内按剪贴板实际文本比对（中途其它复制自动回普通粘贴）；其余返回 false
   * 交回 CM 原生粘贴（多选区行数匹配时自动逐行分发）。键位与右键/菜单粘贴同口径。
   */
  pasteColumnIfApplicable(): boolean {
    if (!this.h.view) return false;
    if (this.session.columnRect) {
      void this.cmdPaste();
      return true;
    }
    const sel = this.h.view.state.selection;
    if (!(sel.ranges.length === 1 && sel.main.from === sel.main.to && (this.session.columnMode || wasRectCopy()))) return false;
    void this.cmdPaste();
    return true;
  }
}
