// rect —— 矩形选区纯函数（列复制 / 剪切 / 编号的矩形重建与短行补齐）。
// 从 CodeMirror / EditView 抽出为纯函数，便于在无 DOM 的环境里单测。
// 列一律是视觉列：CJK / 全角占 2 格，Tab 推进到下一个 4 列边界，独立成簇的零宽字符不占格。
import { convertEol } from '../common/text';
import { findClusterBreak } from '@codemirror/state';

export interface RangePos {
  from: number;
  to: number;
}

/** 行定位最小接口（CodeMirror Text 满足；测试用字符串数组实现）。 */
export interface RectDoc {
  lineAt(pos: number): { number: number; from: number; to: number; text: string };
}

export interface RectSpan {
  /** 首行与末行（1 起）。行可以不连续，见 lines。 */
  fromLine: number;
  toLine: number;
  /** 起始视觉列（0 起）。 */
  colStart: number;
  /** 右缘视觉列（不含）。等于 colStart 即零宽列光标。 */
  colEnd: number;
  /** 各行独立的列光标（与 rectLines 的行序一一对应）；缺省时各行共用 [colStart, colEnd) 窗口。 */
  cursorCols?: number[];
  /** 显式行表（Alt+点击增删光标后行不连续时才有）；缺省为 fromLine..toLine 的连续区间。 */
  lines?: readonly number[];
}

/** 矩形覆盖的行（升序；增删过光标的矩形可以不连续）。 */
export function rectLines(rect: RectSpan): number[] {
  if (rect.lines) return [...rect.lines];
  const out: number[] = [];
  for (let n = rect.fromLine; n <= rect.toLine; n++) out.push(n);
  return out;
}

/**
 * 多选区推回矩形：至少两个 range、每个 range 落在单行内、行连续、至少一个非空选区时，
 * 返回它们公共的视觉列窗口 [colStart, colEnd)；其余情况不是矩形，返回 null。
 * 空选区不参与列推算——短行上的 range 被钳在行尾，拿它算会把真实起点拉低。
 */
export function rectOf(ranges: RangePos[], doc: RectDoc): RectSpan | null {
  const rs = [...ranges].sort((a, b) => a.from - b.from);
  if (rs.length < 2) return null;
  let fromLine = 0;
  let toLine = 0;
  let colStart = Infinity;
  let colEnd = -1;
  let solid = 0;
  for (const r of rs) {
    const l = doc.lineAt(r.from);
    if (r.from < l.from || r.from > l.to) return null;
    // CM 在短行行尾会把 range 伸进下一行；钳回本行，不因此否定整块矩形
    const to = Math.min(r.to, l.to);
    if (fromLine && l.number !== toLine + 1) return null;
    if (!fromLine) fromLine = l.number;
    toLine = l.number;
    if (to > r.from) {
      solid++;
      // 与拖拽路径同一口径：列按本行文本换算成视觉列（CJK 占 2 格）
      colStart = Math.min(colStart, visualColOf(l.text, r.from - l.from));
      colEnd = Math.max(colEnd, visualColOf(l.text, to - l.from));
    }
  }
  if (!solid || colEnd < 0) return null;
  return { fromLine, toLine, colStart, colEnd };
}

/**
 * 选区推回列会话（撤销 / 重做会把列命令之前的多光标选区原样送回，它仍是列会话，应当接住）：
 * 每个 range 都落在单行内且各在一行时返回矩形——有宽 range 给出窗口，全为零宽时取各行光标里
 * 最靠右的视觉列作列光标（短行上的光标被钳在行尾，不代表真实列位）。其余情况返回 null。
 */
export function rectOfCursors(ranges: readonly RangePos[], doc: RectDoc): RectSpan | null {
  const rs = [...ranges].sort((a, b) => a.from - b.from);
  if (rs.length < 2) return null;
  const lines: number[] = [];
  let colStart = Infinity;
  let colEnd = -1;
  let caret = -1;
  for (const r of rs) {
    const l = doc.lineAt(r.from);
    if (r.from < l.from || r.to > l.to || r.to < r.from) return null;
    if (lines.length && l.number <= lines[lines.length - 1]) return null; // 同一行两个 range 不是列
    lines.push(l.number);
    if (r.to > r.from) {
      colStart = Math.min(colStart, visualColOf(l.text, r.from - l.from));
      colEnd = Math.max(colEnd, visualColOf(l.text, r.to - l.from));
    } else {
      caret = Math.max(caret, visualColOf(l.text, r.from - l.from));
    }
  }
  if (colEnd < 0) {
    if (caret < 0) return null;
    colStart = colEnd = caret;
  } else if (colEnd <= colStart) return null;
  const contiguous = lines.every((n, i) => i === 0 || n === lines[i - 1] + 1);
  return { fromLine: lines[0], toLine: lines[lines.length - 1], colStart, colEnd, ...(contiguous ? {} : { lines }) };
}

/** 矩形逐行文本：按视觉列窗口切出，短行补空格到 colEnd（与列粘贴的补齐对称）。 */
export function rectText(rect: RectSpan, getLine: (n: number) => string): string[] {
  const out: string[] = [];
  const width = rect.colEnd - rect.colStart;
  for (const n of rectLines(rect)) {
    const text = getLine(n);
    const a = charAtVisualCol(text, rect.colStart);
    const b = charAtVisualCol(text, rect.colEnd);
    const cut = text.slice(Math.min(a, b), Math.max(a, b));
    const missing = width - visualWidth(cut, rect.colStart);
    out.push(missing > 0 ? cut + ' '.repeat(missing) : cut);
  }
  return out;
}

/** 两次点击的字符格合成矩形。同一行返回 null（交给普通选区）。右缘含终点所在格。 */
export function rectFromCells(a: { line: number; cell: number }, b: { line: number; cell: number }, allowZeroWidth = false): RectSpan | null {
  if (a.line === b.line) return null;
  return rectSpanOfCells(a, b, allowZeroWidth);
}

/**
 * 视觉格端点合成半开矩形，包含右端点格（编辑面与流式查看面同源）。
 * allowZeroWidth：两个端点在不同行且落在同一格时得到零宽的竖直多行光标；缺省仍是宽度 1 的矩形。
 */
export function rectSpanOfCells(a: { line: number; cell: number }, b: { line: number; cell: number }, allowZeroWidth = false): RectSpan {
  const zeroWidth = allowZeroWidth && a.line !== b.line && a.cell === b.cell;
  return {
    fromLine: Math.min(a.line, b.line),
    toLine: Math.max(a.line, b.line),
    colStart: Math.min(a.cell, b.cell),
    colEnd: zeroWidth ? a.cell : Math.max(a.cell, b.cell) + 1,
  };
}

/** 矩形窗口落在本行行尾之外的格数（没有则 0）：这些格没有字符，只能靠占位画出高亮。 */
export function rectVirtualCells(lineText: string, rect: RectSpan): number {
  const width = visualWidth(lineText);
  return width >= rect.colEnd ? 0 : rect.colEnd - Math.max(width, rect.colStart);
}

export interface RectLine {
  from: number;
  text: string;
}

/** Stable whole-row transforms keyed by the selected visual-column window. */
export function sortColumnBlock(lines: string[], colStart: number, colEnd: number, descending = false): string[] {
  const key = (line: string) => line.slice(charAtVisualCol(line, colStart), charAtVisualCol(line, colEnd));
  return lines.map((line, index) => ({ line, index, key: key(line) })).sort((a, b) =>
    (a.key < b.key ? -1 : a.key > b.key ? 1 : 0) * (descending ? -1 : 1) || a.index - b.index
  ).map(row => row.line);
}

export function dedupeColumnBlock(lines: string[], colStart: number, colEnd: number): string[] {
  const seen = new Set<string>();
  return lines.filter(line => {
    const key = line.slice(charAtVisualCol(line, colStart), charAtVisualCol(line, colEnd));
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** Pad short rows to the selected right edge, never truncate existing text. */
export function padColumnBlock(lines: string[], colEnd: number): string[] {
  return lines.map(line => line + ' '.repeat(Math.max(0, colEnd - visualWidth(line))));
}

/** 按显示行数组构造 RectDoc（单测辅助：行偏移按 \n 累计） */
export function docOfLines(lines: string[]): RectDoc {
  const offs: number[] = [];
  let pos = 0;
  for (const l of lines) {
    offs.push(pos);
    pos += l.length + 1;
  }
  const lineAt = (p: number): { number: number; from: number; to: number; text: string } => {
    let lo = 0;
    let hi = offs.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (offs[mid] <= p) lo = mid;
      else hi = mid - 1;
    }
    const from = offs[lo];
    return { number: lo + 1, from, to: from + lines[lo].length, text: lines[lo] };
  };
  return { lineAt };
}

/**
 * 鼠标按下时对矩形的处置（编辑面与查看面共用同一判决）。
 *
 * 为什么右键要 `preventDefault`：编辑面是 contenteditable，右键 mousedown 的浏览器默认行为
 * 会把原生选区重置到点击点；这条变更被 CM 的 DOMObserver 异步回灌，等它落地时保留位早已复位，
 * 矩形就被当成「用户新选择」清掉。拦住默认行为即从源头不产生这条变更。
 */
export interface RectPointerPlan {
  /** 左键 + 列模式/Alt：交由调用方开始列拖拽 */
  drag: boolean;
  /** 这一轮指针交互期间置保留位：选区变更不得作废矩形 */
  preserve: boolean;
  /** 阻止浏览器默认行为（右键落在矩形上时拦下原生选区重置） */
  preventDefault: boolean;
  /** 立即作废矩形（左键普通点击） */
  clear: boolean;
}

/** 按键 / 修饰键 / 当前矩形 → 处置方案（其余按键如中键一律不碰矩形） */
export function rectPointerPlan(button: number, columnMode: boolean, altKey: boolean, hasRect: boolean): RectPointerPlan {
  if (button === 2) return { drag: false, preserve: true, preventDefault: hasRect, clear: false };
  if (button !== 0) return { drag: false, preserve: false, preventDefault: false, clear: false };
  if (columnMode || altKey) return { drag: true, preserve: false, preventDefault: false, clear: false };
  return { drag: false, preserve: false, preventDefault: false, clear: true };
}

/** 选区变更是否作废矩形：拖拽中或保留窗口内不作废 */
export function rectSelectionCleared(preserve: boolean, dragging: boolean): boolean {
  return !preserve && !dragging;
}

// ── 视觉列（CJK 占 2 格，矩形按视觉格对齐） ──

/** 独立成簇时不占格的字符：双向控制、零宽空格与连接符、变体选择符、词连接符、BOM。 */
const ZERO_WIDTH = /[\u180E\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\uFEFF]/u;

/**
 * 字符的视觉宽度（CJK / 全角 = 2，Tab 推进到 4 的倍数，独立成簇的零宽字符 = 0，其余 1）。
 * 非 Tab 簇的宽与列无关，按簇字符串记忆化：列操作对整块逐行反复测宽，同一字符重复命中。
 */
const clusterWidthCache = new Map<string, number>();
function charW(ch: string | undefined, col = 0): number {
  if (!ch) return 0;
  if (ch === '\t') return 4 - col % 4;
  const first = ch.codePointAt(0) ?? 0;
  if (ch.length === 1 && (ZERO_WIDTH.test(ch) || (first >= 0xfe00 && first <= 0xfe0f))) return 0;
  if (ch.length === 2 && first >= 0xe0100 && first <= 0xe01ef) return 0;
  const hit = clusterWidthCache.get(ch);
  if (hit !== undefined) return hit;
  const c = first;
  // CJK 统一表意 / 扩展 / 兼容、全角标点、假名、谚文与竖排标点形式（东亚区块按 2 格）
  const wide = /\p{Extended_Pictographic}|\p{Regional_Indicator}/u.test(ch)
    || (c >= 0x1100 && (c <= 0x115f || (c >= 0x2e80 && c <= 0xa4cf) || (c >= 0xac00 && c <= 0xd7a3) || (c >= 0xf900 && c <= 0xfaff) || (c >= 0xfe10 && c <= 0xfe19) || (c >= 0xfe30 && c <= 0xfe6f) || (c >= 0xff00 && c <= 0xff60) || (c >= 0xffe0 && c <= 0xffe6) || (c >= 0x20000 && c <= 0x3fffd)));
  const w = wide ? 2 : 1;
  if (clusterWidthCache.size >= 4096) clusterWidthCache.clear();
  clusterWidthCache.set(ch, w);
  return w;
}

/** 字符索引 → 视觉列（起点 0；按该行前缀累计宽度） */
export function visualColOf(text: string, charIndex: number): number {
  let v = 0;
  const n = Math.min(charIndex, text.length);
  for (let i = 0; i < n;) {
    const end = findClusterBreak(text, i);
    if (end > n) break;
    v += charW(text.slice(i, end), v);
    i = end;
  }
  return v;
}

/** 视觉列 → 字符索引（半格归左字符；超行尾钳到 length） */
export function charAtVisualCol(text: string, vcol: number): number {
  let v = 0;
  for (let i = 0; i < text.length;) {
    const end = findClusterBreak(text, i);
    const w = charW(text.slice(i, end), v);
    if (v + w > vcol) return i;
    v += w;
    i = end;
  }
  return text.length;
}

/** 行的视觉宽度；startCol 为切片起始列（切片以 Tab 开头时宽度取决于它落在哪个停驻位） */
export function visualWidth(text: string, startCol = 0): number {
  let col = startCol;
  for (let i = 0; i < text.length;) {
    const end = findClusterBreak(text, i);
    col += charW(text.slice(i, end), col);
    i = end;
  }
  return col - startCol;
}

/**
 * 从视觉列 col 沿方向走一步，落点是下一个完整的字素簇边界：跨过 2 格的宽字符时直接到它的另一侧，
 * 不会停在半个字符上；行尾之外是虚拟空格，逐格走。
 */
export function stepVisualCol(lineText: string, col: number, dir: -1 | 1): number {
  const starts: number[] = [];
  let end = 0;
  for (let i = 0; i < lineText.length;) {
    const next = findClusterBreak(lineText, i);
    const w = charW(lineText.slice(i, next), end);
    if (w > 0) starts.push(end);
    end += w;
    i = next;
  }
  if (dir > 0) {
    for (const start of starts) if (start > col) return start;
    return end > col ? end : col + 1;
  }
  if (col > end) return col - 1;
  let bound = 0;
  for (const start of starts) if (start < col) bound = start;
  return bound;
}

/**
 * 零宽列光标的删除：本行应删掉的字符区间与删除后光标所在的视觉列。
 * 行尾之外（虚拟格）与行首退格没有字符可删，返回 null，由调用方只挪动列位或不动作。
 * 光标停在宽字符中间的半格上时，前后删除都以这个宽字符为对象——半格不是独立的可删单位。
 */
export function clusterDeleteRange(
  lineText: string,
  col: number,
  dir: 'backward' | 'forward'
): { from: number; to: number; col: number } | null {
  if (col > visualWidth(lineText)) return null;
  const at = charAtVisualCol(lineText, col);
  const atCol = visualColOf(lineText, at);
  const next = at < lineText.length ? findClusterBreak(lineText, at) : at;
  if (next > at && atCol < col) return { from: at, to: next, col: atCol };
  if (dir === 'forward') return next > at ? { from: at, to: next, col } : null;
  if (at === 0) return null;
  const from = findClusterBreak(lineText, at, false);
  return { from, to: at, col: visualColOf(lineText, from) };
}

// ── 求和 / 对齐 / 编号 / 无矩形插入（列编辑常用件） ──

/** 矩形求和：忽略非数字片段（每行提取全部数字求和）；无任何数字返回 null */
export function rectSum(cells: string[]): number | null {
  let sum: number | null = null;
  for (const c of cells) {
    for (const m of c.matchAll(/-?\d+(?:\.\d+)?/g)) {
      const n = Number(m[0]);
      if (Number.isFinite(n)) sum = (sum ?? 0) + n;
    }
  }
  return sum;
}

/** 无矩形时的插入列：从起始行到文末，在视觉列 col 插入 text，短行先补空格到该列。 */
export function insertColumnChanges(
  fromLine: number,
  col: number,
  getLine: (n: number) => RectLine,
  text: string,
  totalLines: number
): { from: number; to: number; insert: string }[] {
  const out: { from: number; to: number; insert: string }[] = [];
  for (let n = fromLine; n <= totalLines; n++) {
    const l = getLine(n);
    const width = visualWidth(l.text);
    if (width >= col) {
      const at = l.from + charAtVisualCol(l.text, col);
      out.push({ from: at, to: at, insert: text });
    } else {
      const end = l.from + l.text.length;
      out.push({ from: end, to: end, insert: ' '.repeat(col - width) + text });
    }
  }
  return out;
}

/** 最近一次复制是否来自矩形选区（列粘贴判决的「来源标记」）。
 *  剪贴板系统无元数据，只能用应用内标记 + 普通复制自然覆盖；标记跨视图实例存活
 *  （查看面 Alt+拖拽矩形复制 → 点进编辑面粘贴正要靠它）。除布尔标记外还记下复制文本：
 *  粘贴时与剪贴板实际内容比对——中途发生了其它复制（含浏览器原生 Ctrl+C）时文本必不相等，
 *  标记自动失效，杜绝把普通多行文本误按列展开。 */
let lastRectCopyText: string | null = null;
export function markRectCopy(v: boolean, text = ''): void {
  lastRectCopyText = v ? text : null;
}
export function wasRectCopy(clipText?: string): boolean {
  if (lastRectCopyText == null) return false;
  if (clipText == null) return true;
  // 比对前同口径归一行尾：复制端恒 LF，平台剪贴板可能自行转成 CRLF 再转回
  return convertEol(clipText, '\n') === convertEol(lastRectCopyText, '\n');
}

// ── 列粘贴语义矩阵（判决与生成都是纯函数） ──

/** 列粘贴判决输入（原始事实，无编辑器依赖；cursor 仅在唯一 range 且空选区时给） */
export interface ColumnPasteInput {
  rect: RectSpan | null;                         // 活动矩形（colEnd===colStart 为零宽=列光标）
  columnMode: boolean;
  cursor: { line: number; col: number } | null;  // 单光标（视觉列）；多选区为 null
  clipText: string;                              // 已归一 LF 的剪贴板文本
  clipIsRect: boolean;                           // 来源标记命中（wasRectCopy(clipText)）
  force?: boolean;                               // 右键「列操作 ▸ 粘贴列」显式列意图（单光标免判决直列插入）
}

/** 判决结果：overwrite=矩形窗口覆盖；columnInsert=列插入（不删字符）；plainAtCol=零宽×单行的列位普通插入；normal=普通粘贴 */
export type ColumnPastePlan =
  | { kind: 'overwrite'; rect: RectSpan; parts: string[] }
  | { kind: 'columnInsert'; fromLine: number; col: number; parts: string[] }
  | { kind: 'plainAtCol'; line: number; col: number; text: string }
  | { kind: 'normal' };

/**
 * 列粘贴语义矩阵（Mod-v / 右键粘贴 / 菜单粘贴同一入口）：
 * - 矩形活动（有宽）恒覆盖（剪贴板来源不敏感；单行按一行块，只动首行）；
 * - 零宽矩形（列光标）：多行列插入（不删字符）、单行列位普通插入；
 * - 单光标 +（列模式开或来源标记命中或显式列意图）且多行 → 列插入（从光标行起）；
 * - 其余（含多选区无矩形、单行、标记中途失效）→ 普通粘贴。
 */
export function planColumnPaste(inp: ColumnPasteInput): ColumnPastePlan {
  const parts = inp.clipText.split('\n');
  const multi = parts.length > 1;
  const rect = inp.rect;
  if (rect && rect.colEnd > rect.colStart) return { kind: 'overwrite', rect, parts };
  if (rect) {
    if (multi) return { kind: 'columnInsert', fromLine: rect.fromLine, col: rect.colStart, parts };
    return { kind: 'plainAtCol', line: rect.fromLine, col: rect.colStart, text: inp.clipText };
  }
  if (inp.cursor && multi && (inp.columnMode || inp.clipIsRect || inp.force)) {
    return { kind: 'columnInsert', fromLine: inp.cursor.line, col: inp.cursor.col, parts };
  }
  return { kind: 'normal' };
}

/** 列粘贴执行结果：changes 对当前文档；selection 是粘贴后各行内容末尾的零宽列光标（新文档坐标，
 *  与 changes 同一事务派发，一步撤销）；rectAfter 是恢复的列光标（cursorCols 逐行记内容末尾，不向最长行补齐）。 */
export interface ColumnPasteResult {
  changes: { from: number; to: number; insert: string }[];
  selection: { from: number; to: number }[];
  rectAfter: RectSpan | null;
}

/**
 * 覆盖 / 列插入两义的变更生成（视觉列口径）：
 * - 覆盖：矩形行内先删 [colStart,colEnd) 视觉窗口再插入（colStart 超行尾 = 虚拟列补空格）；
 *   块行数超出矩形行时，超出的行按同列插入延伸（删除只发生在矩形内）；
 * - 列插入：逐行在列位纯插入（不删字符；短行 / 虚拟列补空格到列位）；
 * - 块行数超出文档末行 → 文末续行（'\n' 前导 + 补空格对齐列位；末行无尾换行不强加）；
 *   块行数少于目标行数 → 只动块内行（不重复末行、不追加行）；
 * - 缓冲内部恒 '\n'（CRLF 文档由保存侧按主行尾统一回写；剪贴板行尾已在读侧归一）。
 */
export function columnPasteChanges(
  plan: Extract<ColumnPastePlan, { kind: 'overwrite' | 'columnInsert' }>,
  ctx: { lineAt: (n: number) => RectLine; totalLines: number; docLength: number }
): ColumnPasteResult {
  const overwrite = plan.kind === 'overwrite';
  const firstLine = overwrite ? plan.rect.fromLine : plan.fromLine;
  const colStart = overwrite ? plan.rect.colStart : plan.col;
  const colEnd = overwrite ? plan.rect.colEnd : colStart;
  const parts = plan.parts;
  // 覆盖目标按矩形真实行号取（Alt+点击增删过光标后行可不连续），列位按每行自己的光标列；
  // 块行数超出矩形行时从矩形末行起连续延伸（只插入不删除），块行数少于矩形行时只动块内行。
  const rectRows = overwrite ? rectLines(plan.rect) : [];
  const perRow = overwrite && !!plan.rect.cursorCols;
  const targetLine = (i: number): number => {
    if (!overwrite) return firstLine + i;
    return i < rectRows.length ? rectRows[i] : (rectRows[rectRows.length - 1] ?? firstLine) + (i - rectRows.length + 1);
  };
  const targetEnd = parts.length ? targetLine(parts.length - 1) : firstLine - 1; // 块驱动的目标末行
  const inDoc = Math.min(targetEnd, ctx.totalLines);   // 文档内可落的末行
  const changes: { from: number; to: number; insert: string }[] = [];
  const widths: number[] = [];                         // 逐块行粘贴内容视觉宽（列光标右缘用）
  for (let i = 0; i < parts.length && targetLine(i) <= inDoc; i++) {
    const line = ctx.lineAt(targetLine(i));
    const part = parts[i];
    // 逐行光标列（零宽矩形，索引随矩形行 i < rectRows.length）；缺省或矩形外的延伸行共用 colStart
    const cs = perRow && i < rectRows.length ? plan.rect.cursorCols?.[i] ?? colStart : colStart;
    const ce = perRow ? cs : colEnd;
    widths.push(visualWidth(part, cs));
    const w = visualWidth(line.text);
    if (w < cs) {
      // 虚拟列（含列插入短行）：行尾补空格到列位再插入
      const at = line.from + line.text.length;
      changes.push({ from: at, to: at, insert: ' '.repeat(cs - w) + part });
    } else if (overwrite && i < rectRows.length) {
      // 覆盖：矩形行内删 [colStart,colEnd) 视觉窗口再插入
      const a = charAtVisualCol(line.text, cs);
      const b = charAtVisualCol(line.text, ce);
      changes.push({ from: line.from + a, to: line.from + b, insert: part });
    } else {
      // 列插入（或覆盖块超出矩形行的延伸行）：列位纯插入，不删字符
      const a = charAtVisualCol(line.text, cs);
      changes.push({ from: line.from + a, to: line.from + a, insert: part });
    }
  }
  // 文末续行：块行数超出文档末行（并入同一 change → 整块一步撤销）
  let tailSegs: string[] = [];
  if (targetEnd > ctx.totalLines) {
    const extraFrom = parts.findIndex((_, i) => targetLine(i) > inDoc);
    const placed = extraFrom < 0 ? parts.length : extraFrom;
    tailSegs = parts.slice(placed).map(p => '\n' + ' '.repeat(colStart) + p);
    for (let i = placed; i < parts.length; i++) widths.push(visualWidth(parts[i], colStart));
    changes.push({ from: ctx.docLength, to: ctx.docLength, insert: tailSegs.join('') });
  }
  // 列光标恢复：按变更偏移换算新文档坐标，逐行落在该行粘贴内容末尾
  const selection: { from: number; to: number }[] = [];
  let off = 0;
  const rowChanges = tailSegs.length ? changes.slice(0, -1) : changes;
  for (const c of rowChanges) {
    selection.push({ from: c.from + off + c.insert.length, to: c.from + off + c.insert.length });
    off += c.insert.length - (c.to - c.from);
  }
  if (tailSegs.length) {
    const t = changes[changes.length - 1];
    let pos = t.from + off;
    for (const seg of tailSegs) {
      pos += seg.length;
      selection.push({ from: pos, to: pos });
    }
  }
  const cursorCols = widths.map(w => colStart + w);
  const rightCol = cursorCols[0] ?? colStart;
  const targetRows = parts.map((_, i) => targetLine(i));
  const contiguous = targetRows.every((n, i) => i === 0 || n === targetRows[i - 1] + 1);
  return {
    changes, selection,
    rectAfter: {
      fromLine: targetRows[0] ?? firstLine, toLine: targetRows[targetRows.length - 1] ?? firstLine,
      colStart: rightCol, colEnd: rightCol, cursorCols,
      ...(contiguous ? {} : { lines: targetRows }),
    },
  };
}

/** 两面共用：按边缘带越界距离滚动；调用方负责 rAF 续选。 */
export function autoScrollBeyond(scroller: HTMLElement, clientY: number, onScrolled: () => void): void {
  const r = scroller.getBoundingClientRect();
  if (r.bottom <= r.top) return;
  const margin = Math.min(28, (r.bottom - r.top) / 2);
  const over = clientY < r.top + margin ? clientY - r.top - margin
    : clientY > r.bottom - margin ? clientY - r.bottom + margin : 0;
  if (!over) return;
  const before = scroller.scrollTop;
  scroller.scrollTop += Math.round(over / 3);
  if (scroller.scrollTop !== before) onScrolled();
}

/** 插入矩形宽度的空列，不覆盖；短行先补到视觉起始列。 */
export function rectInsertBlankChanges(rect: RectSpan, getLine: (n: number) => RectLine) {
  const changes: { from: number; to: number; insert: string }[] = [];
  const width = Math.max(1, rect.colEnd - rect.colStart);
  for (const n of rectLines(rect)) {
    const line = getLine(n);
    const at = line.from + charAtVisualCol(line.text, rect.colStart);
    changes.push({ from: at, to: at, insert: ' '.repeat(Math.max(0, rect.colStart - visualWidth(line.text)) + width) });
  }
  return changes;
}

/** 矩形内完整十进制数字统一增减，定点 BigInt 保精度、位数与前导零。 */
export function rectNumberChanges(rect: RectSpan, getLine: (n: number) => RectLine, delta: 1 | -1) {
  const changes: { from: number; to: number; insert: string }[] = [];
  for (const n of rectLines(rect)) {
    const line = getLine(n);
    const a = charAtVisualCol(line.text, rect.colStart), b = charAtVisualCol(line.text, rect.colEnd);
    for (const m of line.text.matchAll(/[+-]?\d+(?:\.\d+)?/g)) {
      const at = m.index;
      if (at < a || at + m[0].length > b) continue;
      const [integer, fraction = ''] = m[0].replace(/^[+-]/, '').split('.');
      const scale = 10n ** BigInt(fraction.length);
      const magnitude = BigInt(integer + fraction);
      const value = (m[0][0] === '-' ? -magnitude : magnitude) + BigInt(delta) * scale;
      const sign = value < 0n ? '-' : m[0][0] === '+' ? '+' : '';
      const digits = (value < 0n ? -value : value).toString().padStart(integer.length + fraction.length, '0');
      const insert = sign + (fraction.length ? digits.slice(0, -fraction.length) + '.' + digits.slice(-fraction.length) : digits);
      changes.push({ from: line.from + at, to: line.from + at + m[0].length, insert });
    }
  }
  return changes;
}

// ── 结构化列编号 ──

export type ColumnNumberingRadix = 10 | 16 | 8 | 2;

/** 「列编号」的参数：起始值、步长、补零位数、进制与前后缀。 */
export interface ColumnNumberingOptions {
  /** 起始值（整数，可为负）。 */
  start: number;
  /** 步长（整数，可为负或 0）。 */
  step: number;
  /** 最少位数，不足时左侧补 0（0–16）。 */
  minDigits: number;
  /** 进制：十进制 / 十六进制（大写）/ 八进制 / 二进制。 */
  radix: ColumnNumberingRadix;
  /** 编号前缀。 */
  prefix: string;
  /** 编号后缀。 */
  suffix: string;
}

export const DEFAULT_COLUMN_NUMBERING: ColumnNumberingOptions = { start: 1, step: 1, minDigits: 0, radix: 10, prefix: '', suffix: '' };

const MIN_DIGITS_LIMIT = 16;
const AFFIX_LIMIT = 32;

function integerOf(value: unknown, fallback: number): number {
  if (typeof value === 'number' && Number.isSafeInteger(value)) return value;
  if (typeof value === 'bigint' && value >= BigInt(Number.MIN_SAFE_INTEGER) && value <= BigInt(Number.MAX_SAFE_INTEGER)) return Number(value);
  if (typeof value === 'string' && /^[+-]?\d+$/.test(value.trim())) return integerOf(BigInt(value.trim()), fallback);
  return fallback;
}

/** 把弹窗或外部传入的任意值收口为合法的列编号参数：非法项回默认值，绝不抛错。 */
export function normalizeColumnNumbering(raw?: Partial<ColumnNumberingOptions> | null): ColumnNumberingOptions {
  if (!raw || typeof raw !== 'object') return { ...DEFAULT_COLUMN_NUMBERING };
  const minDigits = typeof raw.minDigits === 'number' && Number.isFinite(raw.minDigits)
    ? Math.min(MIN_DIGITS_LIMIT, Math.max(0, Math.trunc(raw.minDigits))) : DEFAULT_COLUMN_NUMBERING.minDigits;
  const radix: ColumnNumberingRadix = raw.radix === 16 || raw.radix === 8 || raw.radix === 2 ? raw.radix : 10;
  return {
    start: integerOf(raw.start, DEFAULT_COLUMN_NUMBERING.start),
    step: integerOf(raw.step, DEFAULT_COLUMN_NUMBERING.step),
    minDigits,
    radix,
    prefix: Array.from(String(raw.prefix ?? '')).slice(0, AFFIX_LIMIT).join(''),
    suffix: Array.from(String(raw.suffix ?? '')).slice(0, AFFIX_LIMIT).join(''),
  };
}

/**
 * 序号 → 文本：按进制输出（十六进制大写），不足 minDigits 位时左侧补 0，再接前后缀。
 * 位数按整个数字文本计（含负号），与 printf 的 %03d 同口径：-5 补 3 位得 -05，负号永远在最前。
 * 入参可以是 bigint（保精度）或 number；非有限或非整数的 number 按向零取整处理，结果里不会出现 NaN。
 */
export function formatColumnNumber(value: bigint | number, opts: ColumnNumberingOptions): string {
  const o = normalizeColumnNumbering(opts);
  return prefixNumber(o, bigIntOf(value));
}

function bigIntOf(value: bigint | number): bigint {
  if (typeof value === 'bigint') return value;
  if (!Number.isFinite(value)) return 0n;
  try {
    return BigInt(Math.trunc(value));
  } catch {
    return 0n;
  }
}

function prefixNumber(o: ColumnNumberingOptions, value: bigint): string {
  const sign = value < 0n ? '-' : '';
  const digits = (value < 0n ? -value : value).toString(o.radix).toUpperCase().padStart(Math.max(0, o.minDigits - sign.length), '0');
  return o.prefix + sign + digits + o.suffix;
}

/** 生成按行递增的编号序列：第 i 行 = start + i × step。 */
export function columnNumberFormatter(opts: ColumnNumberingOptions): (index: number) => string {
  const o = normalizeColumnNumbering(opts);
  const start = BigInt(o.start);
  const step = BigInt(o.step);
  return index => prefixNumber(o, start + BigInt(index) * step);
}

export function columnNumberSequence(opts: ColumnNumberingOptions, count: number): string[] {
  const format = columnNumberFormatter(opts);
  return Array.from({ length: Math.max(0, count) }, (_, index) => format(index));
}
