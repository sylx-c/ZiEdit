// column-decor —— 列模式的行尾外虚拟列装饰。
// 矩形窗口或列光标落在短行行尾之外时，那些位置在文档里没有字符，编辑器画不出选区背景与光标。
// 这里只给可见视口内、确实短于目标的行在行尾挂一个等宽占位：有宽窗口补出高亮块，零宽列光标补出竖线。
// 纯呈现：装饰不在文档里、不进事务、不参与撤销；矩形由 EditView 持有，变化时经 columnDecorRefresh 通知。
import { StateEffect, type Extension, type Text } from '@codemirror/state';
import { Decoration, EditorView, ViewPlugin, WidgetType, type DecorationSet, type ViewUpdate } from '@codemirror/view';
import { rectVirtualCells, rectLines, visualWidth, type RectSpan } from './rect';

/** 矩形在不经选区事务的情况下变了（单击作废、关闭列模式）：让装饰按新矩形重建。 */
export const columnDecorRefresh = StateEffect.define<null>();

/** 行尾之外需要补出的占位：offset 是行尾到占位起点的格数，cells 是高亮块的宽度（格），caret 表示它是零宽列光标。 */
export interface VirtualColumnSpan {
  offset: number;
  cells: number;
  caret: boolean;
}

/**
 * 某一行在矩形里需要的行尾占位；该行足够长（不需要占位）时返回 null。
 * index 是该行在 rectLines 里的序号（各行独立列光标时按它取列位）。
 */
export function virtualColumnSpan(lineText: string, rect: RectSpan, index: number): VirtualColumnSpan | null {
  const width = visualWidth(lineText);
  const perRow = !!rect.cursorCols;
  const col = perRow ? (rect.cursorCols![index] ?? rect.colStart) : rect.colStart;
  if (perRow || rect.colEnd === rect.colStart) {
    return width >= col ? null : { offset: col - width, cells: 0, caret: true };
  }
  const cells = rectVirtualCells(lineText, rect);
  return cells > 0 ? { offset: Math.max(0, col - width), cells, caret: false } : null;
}

/** 行尾占位：宽度按字符格数折算（defaultCharacterWidth），高度取默认行高，不撑高所在行。 */
class VirtualColumnWidget extends WidgetType {
  constructor(readonly span: VirtualColumnSpan, readonly ch: number, readonly lineHeight: number) {
    super();
  }

  eq(other: VirtualColumnWidget): boolean {
    return other.span.caret === this.span.caret && other.span.cells === this.span.cells
      && other.span.offset === this.span.offset && other.ch === this.ch && other.lineHeight === this.lineHeight;
  }

  toDOM(): HTMLElement {
    const el = document.createElement('span');
    el.className = this.span.caret ? 'cm-col-caret' : 'cm-col-virtual';
    el.style.marginLeft = `${this.span.offset * this.ch}px`;
    el.style.width = `${this.span.caret ? 0 : this.span.cells * this.ch}px`;
    el.style.height = `${this.lineHeight}px`;
    el.setAttribute('aria-hidden', 'true');
    return el;
  }

  ignoreEvent(): boolean {
    return true;
  }
}

/** 矩形行里与可见区间（文档位置，非行号）有交集的行：行区间与视口区间有交集才算可见。 */
export function visibleRectRows(doc: Text, rows: number[], ranges: readonly { from: number; to: number }[]): { n: number; index: number }[] {
  const out: { n: number; index: number }[] = [];
  for (const { from, to } of ranges) {
    // 先按可见行号区间过滤，再取行：不在视口内的矩形行不逐个 doc.line()
    const first = doc.lineAt(Math.max(0, Math.min(from, doc.length))).number;
    const last = doc.lineAt(Math.max(0, Math.min(to, doc.length))).number;
    for (let index = 0; index < rows.length; index++) {
      const n = rows[index]!;
      if (n < first || n > last || out.some(row => row.n === n)) continue;
      const line = doc.line(n);
      if (line.to < from || line.from > to) continue;
      out.push({ n, index });
    }
  }
  return out;
}

/** 只对可见视口内的行生成装饰：不遍历文档，视口外的短行滚入时再补。 */
function buildDecorations(view: EditorView, rect: RectSpan | null): DecorationSet {
  if (!rect) return Decoration.none;
  const doc = view.state.doc;
  const ch = view.defaultCharacterWidth;
  const lineHeight = view.defaultLineHeight;
  const found: { from: number; span: VirtualColumnSpan }[] = [];
  for (const { n, index } of visibleRectRows(doc, rectLines(rect), view.visibleRanges)) {
    const line = doc.line(n);
    const span = virtualColumnSpan(line.text, rect, index);
    if (span) found.push({ from: line.to, span });
  }
  if (!found.length) return Decoration.none;
  return Decoration.set(found.map(({ from, span }) =>
    Decoration.widget({ widget: new VirtualColumnWidget(span, ch, lineHeight), side: 1 }).range(from)), true);
}

/** 列模式的行尾外虚拟列装饰；getRect 读 EditView 当前的活动矩形（没有即 null）。 */
export function columnVirtualSpace(getRect: () => RectSpan | null): Extension {
  return ViewPlugin.fromClass(
    class {
      decorations: DecorationSet;
      constructor(view: EditorView) {
        this.decorations = buildDecorations(view, getRect());
      }
      update(u: ViewUpdate) {
        if (u.docChanged || u.viewportChanged || u.selectionSet || u.geometryChanged
          || u.transactions.some(tr => tr.effects.some(effect => effect.is(columnDecorRefresh)))) {
          this.decorations = buildDecorations(u.view, getRect());
        }
      }
    },
    { decorations: plugin => plugin.decorations },
  );
}
