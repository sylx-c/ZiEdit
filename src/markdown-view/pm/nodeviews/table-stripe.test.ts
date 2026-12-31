// @vitest-environment jsdom
// 斑马纹同步插件（常驻组，只读渲染预览也装）：窗口关闭、表格整篇呈现时，大表格（≥ 48 行）的行也要带 data-md-row-odd——
// 窗口态的行由窗口节点视图写这个属性，整篇呈现下若没人写，开关窗口可见区就不一致（原生门禁 window 子项判负）。
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EditorState } from 'prosemirror-state';
import { EditorView, type NodeViewConstructor } from 'prosemirror-view';
import { parseMarkdown } from '../markdown-parser';
import { tableRowStripePlugin } from './table';
import { windowState, windowStateKey, windowStatePlugin } from '../window/window-plugin';

const views: EditorView[] = [];
afterEach(() => {
  views.splice(0).forEach(view => { view.destroy(); });
  document.body.replaceChildren();
});

const tableSource = (rows: number): string => {
  const lines = ['| a | b |', '| --- | --- |'];
  for (let i = 0; i < rows; i++) lines.push(`| r${i} | x |`);
  return lines.join('\n');
};

function mount(rows: number, nodeViews: Record<string, NodeViewConstructor> = {}): EditorView {
  const host = document.createElement('div');
  document.body.append(host);
  const view = new EditorView(host, { state: EditorState.create({ doc: parseMarkdown(tableSource(rows)), plugins: [tableRowStripePlugin(), windowStatePlugin({ initial: 'full' })] }), nodeViews });
  views.push(view);
  return view;
}

const rowsOf = (view: EditorView): HTMLTableRowElement[] => [...view.dom.querySelectorAll('tbody tr')] as HTMLTableRowElement[];
const stripes = (view: EditorView): Array<string | null> => rowsOf(view).map(row => row.getAttribute('data-md-row-odd'));
const byDocumentOrder = (mark: string | null, index: number): boolean => (index % 2 === 0 ? mark === '1' : mark === null);
const clearStripes = (view: EditorView): void => { rowsOf(view).forEach(row => { row.removeAttribute('data-md-row-odd'); }); };
const toggleWindow = (view: EditorView): void => { view.dispatch(view.state.tr.setMeta(windowStateKey, windowState('full', [], view.state.doc, 1))); };

describe('table row stripe plugin (full presentation)', () => {
  it('stripes a big fully-presented table by document row order, not only tables under 48 rows', () => {
    const view = mount(50);
    const marks = stripes(view);
    expect(marks).toHaveLength(51); // 表头行也在 tbody 里
    expect(marks.every(byDocumentOrder)).toBe(true);
  });

  it('re-syncs after the node views are rebuilt without a transaction (the window unmounts via setProps after its transaction)', async () => {
    vi.useFakeTimers({ toFake: ['requestAnimationFrame', 'cancelAnimationFrame'] });
    try {
      // 窗口态的行由窗口节点视图渲染；窗口卸载时 setProps({ nodeViews: undefined }) 让 PM 用默认渲染整批重建 <tr>，没有事务
      const windowedRow = () => { const dom = document.createElement('tr'); return { dom }; };
      const view = mount(6, { table_row: windowedRow });
      view.setProps({ nodeViews: undefined });
      await Promise.resolve(); // MutationObserver 回调在微任务里送达，随后它排的帧回调由假时钟推进触发
      vi.advanceTimersByTime(32);
      expect(stripes(view).every(byDocumentOrder)).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('re-syncs when the window state changes without a document change', () => {
    const view = mount(6);
    clearStripes(view);
    toggleWindow(view);
    expect(stripes(view).every(byDocumentOrder)).toBe(true);
  });

  it('leaves tables whose columns the window manages to the window node views', () => {
    const view = mount(6);
    const table = view.dom.querySelector('table');
    expect(table).toBeTruthy();
    table?.setAttribute('data-md-window-table-display', '1');
    clearStripes(view);
    toggleWindow(view);
    expect(stripes(view).every(mark => mark === null)).toBe(true);
  });
});
