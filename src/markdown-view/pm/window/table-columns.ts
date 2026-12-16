// markdown-view/pm/window/table-columns —— 大表格二级窗口的列宽锁定。
//
// 表格按自动布局定列宽，且样式把表宽设成 100%：多余空间按整张表全部行的内容分配。
// 二级窗口把窗口外的行换成不建子结构的占位后，参与定列宽的只剩窗口里那几行，列宽跟着变。
// 分块各排一遍再取最大也不等于整表一次排版（真机 6501 行、表宽 764px：前 400 行 112.14/651.06，
// 整表 110.1/653.1，与关闭窗口的自动布局一致）。所以隐形表一次放入全部行。
//
// 单元格的标签与属性照节点原样（schema 的 toDOM），内容换成纯文字，放进阅读栏的排版环境里量。
// 量出的宽度写进窗口里各真实单元格的 width：自动布局下指定宽不小于内容宽时就按指定宽，列宽从此与
// 哪些行在页面里无关，和整篇呈现逐像素一致。
import { evictOldest } from '../../../common/cache';
import type { Node as ProseMirrorNode, DOMOutputSpec } from 'prosemirror-model';
import { DOMSerializer } from 'prosemirror-model';

/** 按「表格内容指纹 + 阅读栏宽度 + 字号 + 表的实际宽度」记住量过的列宽：同一张表在同一个排版环境里再开二级窗口不必重量。 */
const CACHE_ENTRIES = 16;
const cache = new Map<string, number[]>();

/** 节点按 schema 的 toDOM 生成空元素（属性原样，不建内容）。 */
function shell(node: ProseMirrorNode, fallback: string): HTMLElement {
  const spec: DOMOutputSpec | undefined = node.type.spec.toDOM?.(node);
  if (!spec) return document.createElement(fallback);
  return DOMSerializer.renderSpec(document, spec).dom as HTMLElement;
}

function chunkTable(container: ProseMirrorNode, from: number, to: number): HTMLTableElement {
  const table = document.createElement('table'), body = document.createElement('tbody');
  for (let index = from; index < to; index++) {
    const row = container.child(index), tr = shell(row, 'tr');
    row.forEach(cell => { const td = shell(cell, 'td'); td.textContent = cell.textContent; tr.append(td); });
    body.append(tr);
  }
  table.append(body);
  return table;
}

/**
 * 量一张表在当前可用宽度下的列宽（边框盒，CSS px）。整表一次排版，与关闭窗口后的自动布局同一结果。
 * @param live 页面里这张表的元素（二级窗口已把它带进页面）：量它的宽度作为隐形表的可用宽度
 * @param host 隐形表的宿主：放在阅读栏的排版环境里（同一套 .md-prose 样式），不占版面
 */
export function measureColumnWidths(container: ProseMirrorNode, live: HTMLElement, host: HTMLElement): number[] {
  if (!container.childCount) return [];
  // 可用宽度量不到（表格块此刻是不进布局的隐藏占位）：不量——按 0 宽量出来的是各列的最小内容宽，记进记忆就一直用错
  const available = live.getBoundingClientRect().width;
  if (!(available > 0)) return [];
  host.style.width = `${available}px`;
  // 整表一次排版。width:100% 的自动布局按全部行分配多余空间，分块再取最大与整篇呈现不是同一组列宽。
  const table = chunkTable(container, 0, container.childCount);
  host.append(table);
  const widths: number[] = [];
  // 同一张表里非跨列行的列宽相同：取第一个没有跨列的行。跨列单元格的宽度是若干列之和，不能当成单列宽。
  for (const row of table.rows) {
    if ([...row.cells].some(cell => (cell.colSpan || 1) > 1)) continue;
    let column = 0;
    for (const cell of row.cells) {
      widths[column] = cell.getBoundingClientRect().width;
      column += 1;
    }
    break;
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
  return hit;
}

export function rememberColumnWidths(key: string, widths: number[]): void {
  cache.set(key, widths);
  while (cache.size > CACHE_ENTRIES) evictOldest(cache);
}

/** 测试钩子：清空列宽记忆。 */
export function __forgetColumnWidthsForTest(): void {
  cache.clear();
}

/**
 * 把量到的列宽写进一行里真实呈现的单元格（跨列为 1 的）。宽按边框盒给（与量到的一致）。
 * 返回是否有改动。
 */
export function lockRowWidths(row: Element, widths: readonly number[]): boolean {
  const cells = row instanceof HTMLTableRowElement ? row.cells : undefined;
  if (!cells?.length) return false;
  let column = 0, changed = false;
  for (const cell of Array.from(cells)) {
    const span = cell.colSpan || 1;
    const width = widths[column];
    if (span === 1 && width !== undefined) {
      const px = `${width}px`;
      if (cell.style.width !== px || cell.style.boxSizing !== 'border-box') { cell.style.boxSizing = 'border-box'; cell.style.width = px; changed = true; }
    }
    column += span;
  }
  return changed;
}

/** 整篇呈现前撤掉列宽：整篇呈现时自动布局自己给出同样的宽度。 */
export function unlockRowWidths(row: Element): void {
  const cells = row instanceof HTMLTableRowElement ? row.cells : undefined;
  if (!cells) return;
  for (const cell of Array.from(cells)) if (cell.style.width || cell.style.boxSizing) { cell.style.removeProperty('width'); cell.style.removeProperty('box-sizing'); }
}
