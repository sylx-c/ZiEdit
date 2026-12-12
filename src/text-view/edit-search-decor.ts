// edit-search-decor —— 编辑态查找命中高亮与矩形范围替换（纯函数/装饰层）。
// @codemirror/search 的命中装饰只在「它的面板打开」时渲染（highlight() 开头 if (!panel)
// return none），本应用 FindBar 是自绘的、从不打开 CM 面板——依赖 setSearchQuery 的高亮
// 从没亮过（实测 cm-searchMatch 恒 0）。自建视口高亮器：全部命中 mark cm-searchMatch，
// 与选区重合的当前命中加 cm-searchMatch-selected（三色令牌与查看态同源，styles.css）。
import { StateEffect, type Extension, type Range } from '@codemirror/state';
import { Decoration, type DecorationSet, type EditorView, ViewPlugin, type ViewUpdate } from '@codemirror/view';
import { findAllIn } from '../common/findall';
import { rectLines, charAtVisualCol, type RectSpan } from './rect';
import { replaceInLine } from './replace';

/** 查询变化信号（FindBar.onHighlightAll 记录 findQuery 后派发，触发装饰重建） */
export const findQueryChanged = StateEffect.define<null>();

export interface FindQueryState {
  needle: string;
  opts: { caseSensitive: boolean; wholeWord: boolean; regex: boolean };
}

/** 超长单行阈值（字符数）与超长行每次扫描的命中上限 */
export const MATCH_LINE_CHARS = 262_144;
export const MATCH_LINE_HITS = 5000;

function buildMatchDeco(view: EditorView, q: FindQueryState | null): DecorationSet {
  if (!q) return Decoration.none;
  const marks: Range<Decoration>[] = [];
  const sel = view.state.selection.main;
  const seen = new Set<number>();
  try {
    for (const range of view.visibleRanges) {
      const first = view.state.doc.lineAt(range.from).number;
      const last = view.state.doc.lineAt(range.to).number;
      for (let n = first; n <= last; n++) {
        if (seen.has(n)) continue;
        seen.add(n);
        const line = view.state.doc.line(n);
        // 超长单行不逐个出装饰（一条数 MB 的行能产出几十万个高亮区间）；其余每行至多 5000 处
        if (line.length > MATCH_LINE_CHARS) continue;
        for (const m of findAllIn(line.text, q.needle, q.opts, MATCH_LINE_HITS)) {
          if (m.to === m.from) continue;
          const from = line.from + m.from;
          const to = line.from + m.to;
          const cur = sel.from === from && sel.to === to;
          marks.push(
            Decoration.mark({ class: cur ? 'cm-searchMatch cm-searchMatch-selected' : 'cm-searchMatch' }).range(from, to)
          );
        }
      }
    }
  } catch {
    return Decoration.none;
  }
  return Decoration.set(marks, true);
}

/** 视口命中高亮器（FindBar 的「全部高亮」在编辑态的承载；闭包取宿主 EditView 的 findQuery） */
export function matchHighlighter(getQuery: () => FindQueryState | null): Extension {
  return ViewPlugin.fromClass(
    class {
      decorations: DecorationSet;
      constructor(view: EditorView) {
        this.decorations = buildMatchDeco(view, getQuery());
      }
      update(u: ViewUpdate) {
        if (
          u.docChanged ||
          u.viewportChanged ||
          u.selectionSet ||
          u.transactions.some(tr => tr.effects.some(e => e.is(findQueryChanged)))
        ) {
          this.decorations = buildMatchDeco(u.view, getQuery());
        }
      }
    },
    { decorations: v => v.decorations }
  );
}

export type LineRef = { from: number; text: string };
export type FindOpts = { caseSensitive: boolean; wholeWord: boolean; regex: boolean };

/** 范围内替换单处：矩形行 × 逐行视觉列窗口，最早命中 */
export function scopedReplaceOne(
  lineAt: (n: number) => LineRef,
  needle: string,
  replacement: string,
  opts: FindOpts,
  rect: RectSpan
): { line: number; text: string } | null {
  for (const n of rectLines(rect)) {
    const { text } = lineAt(n);
    const a = charAtVisualCol(text, rect.colStart);
    const b = charAtVisualCol(text, rect.colEnd);
    const r = replaceInLine(text, { find: needle, replaceWith: replacement, ...opts, colStart: a + 1, colEnd: b });
    if (r) return { line: n, text: r.text };
  }
  return null;
}

/** 范围内全部替换 */
export function scopedReplaceAll(
  lineAt: (n: number) => LineRef,
  needle: string,
  replacement: string,
  opts: FindOpts,
  rect: RectSpan
): { changes: { line: number; text: string }[]; count: number } {
  const changes: { line: number; text: string }[] = [];
  let count = 0;
  for (const n of rectLines(rect)) {
    const { text } = lineAt(n);
    const a = charAtVisualCol(text, rect.colStart);
    const b = charAtVisualCol(text, rect.colEnd);
    const r = replaceInLine(text, { find: needle, replaceWith: replacement, ...opts, colStart: a + 1, colEnd: b });
    if (r) {
      changes.push({ line: n, text: r.text });
      count += r.count;
    }
  }
  return { changes, count };
}

/** 位置区间是否落在视觉矩形内（查找范围）：行在矩形内且与该行字符窗口相交 */
export function posInRect(
  doc: { lineAt: (p: number) => { from: number; to: number; number: number; text: string } },
  from: number,
  to: number,
  rect: RectSpan
): boolean {
  const l = doc.lineAt(from);
  if (rect.lines ? !rect.lines.includes(l.number) : l.number < rect.fromLine || l.number > rect.toLine) return false;
  const a = charAtVisualCol(l.text, rect.colStart);
  const b = charAtVisualCol(l.text, rect.colEnd);
  return from < l.from + b && to > l.from + a; // 窗口相交
}
