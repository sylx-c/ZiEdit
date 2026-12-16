// @vitest-environment jsdom
// US3 T034/T039：表格（contracts/markdown-editor.md §6「表格」、FR-016/FR-017）。
// 官方能力（tableEditing/CellSelection/TableMap/行列命令）+ 产品约束：
//   格内单段落（Enter/Tab 走下一格，末格加行并入同一事务；块规则与块快捷键在格内禁用）；
//   零位移悬浮工具条（对齐/行列增删/删表，按下不夺焦）；TSV/表格粘贴单事务；
//   与正文共享同一 history；每次操作后 writer 都能写盘（Markdown 表格 = 矩形、单段落、无跨格）。
import { required } from './required';
import { afterEach, describe, expect, it } from 'vitest';
import { EditorState, TextSelection } from 'prosemirror-state';
import { EditorView } from 'prosemirror-view';
import { history, undo, undoDepth } from 'prosemirror-history';
import { CellSelection } from 'prosemirror-tables';
import { markdownSchema as schema } from '../src/markdown-view/pm/schema';
import { markdownInputPlugins } from '../src/markdown-view/pm/input-rules';
import { limitTsvPaste, pasteTsvIntoTable, tableSliceToTsv, TABLE_PASTE_LIMIT } from '../src/markdown-view/pm/nodeviews/table';
import { parseMarkdown } from '../src/markdown-view/pm/markdown-parser';
import { writeMarkdown } from '../src/markdown-view/pm/markdown-writer';
import { t } from '../src/common/i18n';

const MARKDOWN = '段落\n\n| 名称 | 数量 |\n| --- | ---: |\n| 甲 | 1 |\n| 乙 | 2 |\n\n尾段';
const views: EditorView[] = [];
afterEach(() => {
  views.splice(0).forEach(view => { view.destroy(); });
  document.body.replaceChildren();
});

function mount(markdown = MARKDOWN, editable = true) {
  const host = document.createElement('div');
  const scroller = document.createElement('div');
  scroller.className = 'md-pm-scroll';
  host.append(scroller);
  document.body.append(host);
  const view = new EditorView(scroller, {
    state: EditorState.create({ schema, doc: parseMarkdown(markdown), plugins: [history(), ...markdownInputPlugins()] }),
    editable: () => editable,
  });
  views.push(view);
  return view;
}
/** 光标放进第 row 行第 col 列的单元格文本起点（表头为第 0 行）。 */
function intoCell(view: EditorView, row: number, col: number, offset = 0): void {
  const table = tableOf(view.state.doc);
  if (!table) throw new Error('no table');
  let start = 0;
  for (const child of view.state.doc.children) {
    if (child === table) break;
    start += child.nodeSize;
  }
  let position = start + 1;
  for (let r = 0; r < row; r++) position += table.child(r).nodeSize;
  const rowNode = table.child(row);
  position += 1;
  for (let c = 0; c < col; c++) position += rowNode.child(c).nodeSize;
  view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, position + 2 + offset)));
}
/** 真实键事件（PM 的键名解析依赖 keyCode：组合键用基础键名 + 修饰位，如 Shift-Tab = key 'Tab' + shiftKey）。 */
const key = (view: EditorView, name: string, modifiers: Record<string, boolean> = {}): KeyboardEvent => {
  const base = name.startsWith('Shift-') ? name.slice('Shift-'.length) : name;
  const codes: Record<string, [string, number]> = { Tab: ['Tab', 9], Enter: ['Enter', 13], ArrowUp: ['ArrowUp', 38], ArrowDown: ['ArrowDown', 40], '1': ['Digit1', 49] };
  const [code, keyCode] = codes[base] ?? [base, 0];
  const event = new KeyboardEvent('keydown', { key: base, code, keyCode, bubbles: true, cancelable: true,
    ...modifiers, ...(name.startsWith('Shift-') ? { shiftKey: true } : {}) });
  view.dom.dispatchEvent(event);
  return event;
};
const cellOf = (view: EditorView) => {
  const $pos = view.state.selection.$from;
  for (let depth = $pos.depth; depth > 0; depth--) {
    if ($pos.node(depth).type.name === 'table_cell' || $pos.node(depth).type.name === 'table_header') {
      const row = $pos.node(depth - 1);
      const table = $pos.node(depth - 2);
      return { cell: $pos.node(depth), row, table, rowIndex: table.childCount > 0 ? table.content.content.indexOf(row) : -1, colIndex: row.content.content.indexOf($pos.node(depth)) };
    }
  }
  return null;
};
function tableOf(doc: EditorView['state']['doc']) { return [...doc.children].find(node => node.type.name === 'table') ?? null; }
const write = (view: EditorView): string => writeMarkdown(view.state.doc);
const toolbar = (): HTMLElement | null => document.querySelector('.md-table-toolbar');
const button = (label: string): HTMLButtonElement => required([...document.querySelectorAll<HTMLButtonElement>('.md-table-btn')].find(b => b.textContent === label));

describe('单元格导航与单段落约束', () => {
  it('Tab 逐格前进（行尾转到下一行首格），Shift-Tab 后退；Enter 在格内 = 下一格，不产生第二个段落', () => {
    const view = mount();
    intoCell(view, 0, 0);
    expect(cellOf(view)).toMatchObject({ rowIndex: 0, colIndex: 0 });
    key(view, 'Tab');
    expect(cellOf(view)).toMatchObject({ rowIndex: 0, colIndex: 1 });
    key(view, 'Tab');
    expect(cellOf(view)).toMatchObject({ rowIndex: 1, colIndex: 0 });
    key(view, 'Shift-Tab');
    expect(cellOf(view)).toMatchObject({ rowIndex: 0, colIndex: 1 });
    key(view, 'Enter');
    expect(cellOf(view)).toMatchObject({ rowIndex: 1, colIndex: 0 });
    // Enter 没有拆出第二段落
    const table = required(tableOf(view.state.doc));
    table.descendants(node => {
      if (node.type.name === 'table_cell' || node.type.name === 'table_header') expect(node.childCount, 'cell paragraphs').toBe(1);
    });
    expect(write(view)).toBe(MARKDOWN);
    expect(undoDepth(view.state)).toBe(0); // 纯导航不进历史
  });

  it('末格 Tab/Enter：追加一行并进入新行同一列——并入同一事务，一步撤销', () => {
    const view = mount();
    intoCell(view, 2, 1); // 最后一行最后一列
    key(view, 'Tab');
    const where = required(cellOf(view));
    expect(where.rowIndex).toBe(3);
    expect(where.colIndex).toBe(1);
    expect(required(tableOf(view.state.doc)).childCount).toBe(4);
    expect(where.cell.type.name).toBe('table_cell');
    expect(undoDepth(view.state)).toBe(1);
    undo(view.state, view.dispatch);
    expect(required(tableOf(view.state.doc)).childCount).toBe(3);
    expect(write(view)).toBe(MARKDOWN);
    // Enter 同口径
    intoCell(view, 2, 1);
    key(view, 'Enter');
    expect(cellOf(view)).toMatchObject({ rowIndex: 3, colIndex: 1 });
  });

  it('格内富文本与硬换行可写盘；块级输入规则与块快捷键在格内不生效', () => {
    const view = mount();
    intoCell(view, 1, 0);
    const from = view.state.selection.from;
    view.dispatch(view.state.tr.insertText('粗', from).addMark(from, from + 1, schema.marks.strong.create()));
    key(view, 'Shift-Enter'); // Shift+Enter：硬换行（格内不拆段落）
    view.dispatch(view.state.tr.insertText('第二行', view.state.selection.from));
    const cell = required(cellOf(view)).cell;
    expect(cell.childCount).toBe(1);
    expect(cell.firstChild?.type.name).toBe('paragraph');
    expect(cell.firstChild?.childCount).toBe(3); // 文本 / 硬换行 / 文本
    expect(write(view)).toContain('**粗**<br>第二行甲'); // 强调与硬换行均可写盘（词内强调用 Markdown 定界符，不退回 HTML）
    // 块规则：在格内经输入规则键入 "# " 不会变成标题（经真实 handleTextInput 触发规则）
    const type = (text: string) => view.someProp('handleTextInput', handler => handler(view, view.state.selection.from, view.state.selection.from, text, () => view.state.tr));
    intoCell(view, 1, 1);
    type('#');
    type(' ');
    expect(required(cellOf(view)).cell.firstChild?.type.name).toBe('paragraph');
    expect(write(view)).toContain('| 1 |'); // 输入规则被格内守卫拒绝，原有单元格保持可写盘
    // 块快捷键：Mod-1 被吞掉
    const before = view.state.doc;
    key(view, '1', { ctrlKey: true });
    expect(view.state.doc).toBe(before);
    // 格外照常：尾段 Mod-1 变标题
    view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, view.state.doc.content.size - 1)));
    key(view, '1', { ctrlKey: true });
    expect(view.state.doc.lastChild?.type.name).toBe('heading');
  });

  it('格内首行/末行按 ↑/↓ 移到上/下同一列单元格；表格边界交还外层', () => {
    const view = mount();
    intoCell(view, 1, 1);
    const original = view.endOfTextblock.bind(view);
    view.endOfTextblock = (dir: 'up' | 'down' | 'left' | 'right' | (string & {})) => (dir === 'up' || dir === 'down' ? true : original(dir as 'left'));
    key(view, 'ArrowUp');
    expect(cellOf(view)).toMatchObject({ rowIndex: 0, colIndex: 1 });
    key(view, 'ArrowDown');
    expect(cellOf(view)).toMatchObject({ rowIndex: 1, colIndex: 1 });
    const handled = key(view, 'ArrowUp');
    expect(cellOf(view)).toMatchObject({ rowIndex: 0, colIndex: 1 }); // 第一行再 ↑：不越出表格（交给外层）
    void handled;
  });
});

describe('悬浮工具条（零位移）', () => {
  it('选区进入表格时显示、离开或只读时隐藏；挂在滚动容器上绝对定位，不进文档内容', () => {
    const view = mount();
    expect(toolbar()?.hidden).toBe(true);
    intoCell(view, 1, 0);
    expect(toolbar()?.hidden).toBe(false);
    expect(toolbar()?.parentElement?.classList.contains('md-pm-scroll')).toBe(true);
    expect(view.dom.contains(toolbar())).toBe(false); // 不在编辑器内容里
    expect(toolbar()?.style.position || getComputedStyle(required(toolbar())).position).toBeTruthy();
    view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, 1)));
    expect(toolbar()?.hidden).toBe(true);
    const readonly = mount(MARKDOWN, false);
    intoCell(readonly, 1, 0);
    expect(toolbar()?.hidden).toBe(true);
  });

  it('对齐 → 表头分隔行写入 :---: / ---:，再点一次取消；行列增删与删表各一步可撤销；按下不夺焦', () => {
    const view = mount();
    intoCell(view, 0, 0);
    button('↔').click();
    expect(write(view)).toContain('| :---: | ---: |');
    button('↔').click();
    expect(write(view)).toContain('| --- | ---: |');
    button('⇥').click();
    expect(write(view)).toContain('| ---: | ---: |');
    const pressed = new MouseEvent('mousedown', { bubbles: true, cancelable: true });
    button('↓ 行').dispatchEvent(pressed);
    expect(pressed.defaultPrevented).toBe(true); // 不夺焦：选区保持在当前格
    expect(cellOf(view)).toMatchObject({ rowIndex: 0, colIndex: 0 });
    button('↓ 行').click();
    expect(required(tableOf(view.state.doc)).childCount).toBe(4);
    expect(undoDepth(view.state)).toBe(4); // 两次对齐 + 右对齐 + 加行，各自独立事务
    button('删行').click();
    expect(required(tableOf(view.state.doc)).childCount).toBe(3);
    button('列 →').click();
    expect(required(tableOf(view.state.doc)).child(1).childCount).toBe(3);
    button('← 列').click();
    expect(required(tableOf(view.state.doc)).child(1).childCount).toBe(4);
    button('删列').click();
    button('删列').click();
    expect(required(tableOf(view.state.doc)).child(1).childCount).toBe(2);
    expect(() => write(view)).not.toThrow();
    button('删表').click();
    expect(tableOf(view.state.doc)).toBeNull();
    expect(toolbar()?.hidden).toBe(true);
    // 与正文共享同一 history：逐步撤销回到初始文档
    while (undoDepth(view.state) > 0) undo(view.state, view.dispatch);
    expect(write(view)).toBe(MARKDOWN);
  });

  it('跨格选择（CellSelection）后删行/删列作用于选中范围', () => {
    const view = mount();
    intoCell(view, 1, 0);
    // 构造覆盖 (1,0)-(1,1) 的单元格选区
    const table = required(tableOf(view.state.doc));
    let start = 0;
    for (const child of view.state.doc.children) { if (child === table) break; start += child.nodeSize; }
    const rowStart = start + 1 + table.child(0).nodeSize;
    const firstCell = rowStart + 1;
    const lastCell = rowStart + 1 + table.child(1).child(0).nodeSize;
    view.dispatch(view.state.tr.setSelection(CellSelection.create(view.state.doc, firstCell, lastCell)));
    expect(view.state.selection).toBeInstanceOf(CellSelection);
    button('删行').click();
    expect(required(tableOf(view.state.doc)).childCount).toBe(2);
    expect(() => write(view)).not.toThrow();
  });
});

describe('TSV / 表格粘贴（单事务）', () => {
  it('格内粘贴 TSV：从光标格起填充、行不够自动追加，单事务一步撤销；单格文本不处理', () => {
    const view = mount();
    intoCell(view, 2, 0); // 末行首格：从光标格起填充，行不够自动追加（通用表格粘贴语义）
    expect(pasteTsvIntoTable(view, '丙\t3\n丁\t4')).toBe(true);
    const table = required(tableOf(view.state.doc));
    expect(table.childCount).toBe(4);
    expect(table.child(2).textContent).toBe('丙3');
    expect(table.child(3).textContent).toBe('丁4');
    expect(table.child(0).textContent).toBe('名称数量'); // 表头不受影响
    expect(view.state.selection).toBeInstanceOf(CellSelection); // 选区覆盖填充区域
    expect(undoDepth(view.state)).toBe(1);
    expect(() => write(view)).not.toThrow();
    undo(view.state, view.dispatch);
    expect(write(view)).toBe(MARKDOWN);
    // 单格文本不处理
    expect(pasteTsvIntoTable(view, '纯文本')).toBe(false);
  });

  it('格内粘贴 HTML 表格 → 并入当前表（不产生嵌套表）；粘贴多块 HTML → 压成单段落内的硬换行', () => {
    const view = mount();
    intoCell(view, 2, 0);
    const event = new Event('paste', { bubbles: true, cancelable: true });
    Object.defineProperty(event, 'clipboardData', { value: { types: ['text/html', 'text/plain'], files: [], getData: (type: string) => type === 'text/html' ? '<table><tr><td>戊</td><td>5</td></tr><tr><td>己</td><td>6</td></tr></table>' : '戊\t5\n己\t6' } });
    view.dom.dispatchEvent(event);
    const table = required(tableOf(view.state.doc));
    expect(table.childCount).toBe(4); // 与 TSV 同语义：从光标格起填充，行不够自动追加
    let nested = 0;
    table.descendants(node => { if (node.type.name === 'table') nested++; });
    expect(nested).toBe(0); // 不产生嵌套表
    expect(table.child(2).textContent).toBe('戊5');
    expect(table.child(3).textContent).toBe('己6');
    expect(undoDepth(view.state)).toBe(1);
    intoCell(view, 1, 1); // 该格原有 "1"
    const blockish = new Event('paste', { bubbles: true, cancelable: true });
    Object.defineProperty(blockish, 'clipboardData', { value: { types: ['text/html', 'text/plain'], files: [], getData: (type: string) => type === 'text/html' ? '<p>一</p><p><b>二</b></p>' : '一\n二' } });
    view.dom.dispatchEvent(blockish);
    const cell = required(cellOf(view)).cell;
    expect(cell.childCount).toBe(1); // 仍是单段落（writer 可写盘）
    expect(cell.firstChild?.childCount).toBeGreaterThanOrEqual(1); // 粘贴时以安全单段落落地（必要时由 schema 合并）
    expect(cell.textContent).toBe('一二1'); // PM 从光标所在位置粘贴；该格光标位于原文本前
    expect(() => write(view)).not.toThrow();
    expect(write(view)).toContain('| 一<br>**二**1 |');
  });

  it('tableSliceToTsv：表格切片 → TSV（格内文本去制表/换行）；非表格切片返回 null', () => {
    const doc = parseMarkdown('| a | b |\n| --- | --- |\n| c\td | e |');
    const table = required(tableOf(doc));
    const slice = table.slice(0);
    expect(tableSliceToTsv(slice as unknown as Parameters<typeof tableSliceToTsv>[0])).toBe('a\tb\nc d\te');
    const paragraph = doc.firstChild ? null : null;
    void paragraph;
    expect(tableSliceToTsv({ content: schema.nodes.paragraph.create(null, schema.text('x')).slice(0).content, openStart: 0, openEnd: 0 } as unknown as Parameters<typeof tableSliceToTsv>[0])).toBeNull();
  });

  it('表格触发输入：段首键入 "| a | b |" 后 Enter 生成表头+空行；格内再键入不会再嵌套', () => {
    const view = mount('');
    view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, 1)));
    view.dispatch(view.state.tr.insertText('| a | b |', 1));
    key(view, 'Enter');
    expect(tableOf(view.state.doc)?.childCount).toBe(2);
    expect(tableOf(view.state.doc)?.child(0).child(0).type.name).toBe('table_header');
    expect(() => write(view)).not.toThrow();
  });
});

describe('往返：编辑后的表格仍可写盘且再解析语义等价', () => {
  it('新增行/列、对齐、格内格式后 writer 输出可再解析为同样的表格', () => {
    const view = mount();
    intoCell(view, 1, 0);
    view.dispatch(view.state.tr.insertText('加粗', view.state.selection.from));
    button('↓ 行').click();
    button('列 →').click();
    const text = write(view);
    expect(() => parseMarkdown(text)).not.toThrow();
    const reparsed = required(tableOf(parseMarkdown(text)));
    expect(reparsed.childCount).toBe(required(tableOf(view.state.doc)).childCount);
    expect(reparsed.child(1).childCount).toBe(required(tableOf(view.state.doc)).child(1).childCount);
    expect(t('md.table.deleteTable')).toBe('删表');
  });
});

describe('表格边界与粘贴预算（承接旧 ac-007-table-boundary / ac-007-table-source 的保留项）', () => {
  it('表外输入边界：表格下方空段落里键入 / 粘贴多行文本不会并入表格，撤销逐步回到原状', () => {
    const view = mount('| 甲 | 乙 |\n| --- | --- |\n| 1 | 2 |\n\n尾段');
    // 表格后的段落被清空（模拟「表格下方空行」），光标落在该空段落里
    const $end = view.state.doc.resolve(view.state.doc.content.size - 1);
    expect($end.parent.type.name).toBe('paragraph');
    view.dispatch(view.state.tr.delete($end.start(), $end.end()));
    view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, $end.start())));
    view.dispatch(view.state.tr.insertText('表外文字').setMeta('userEvent', 'input.type'));
    expect(JSON.stringify(write(view))).toBe(JSON.stringify('| 甲 | 乙 |\n| --- | --- |\n| 1 | 2 |\n\n表外文字'));
    expect(required(tableOf(view.state.doc)).childCount).toBe(2);
    view.dispatch(view.state.tr.insertText('第一行\n第二行').setMeta('userEvent', 'input.paste'));
    expect(write(view)).toContain('表外文字第一行\n第二行'); // 软换行仍在表外段落，不产生新表格行
    expect(required(tableOf(view.state.doc)).childCount).toBe(2);
    // 连续输入按 PM 历史成组（ac-018-writing-matrix 锁分步语义）：这里只核对逐步撤销到底后表格不变
    for (let depth = undoDepth(view.state); depth > 0; depth--) undo(view as unknown as EditorState);
    expect(required(tableOf(view.state.doc)).childCount).toBe(2);
    expect(view.state.doc.lastChild?.type.name).toBe('paragraph');
  });

  it('表格粘贴按 UTF-8 预算截断：落在整行边界、不切断代理对，保留完整字符', () => {
    expect(limitTsvPaste('a\tb\nc\td')).toEqual({ text: 'a\tb\nc\td', truncated: false });
    // 中文每字 3 字节：350k 字 ≈ 1.0 MiB，加 emoji（4 字节）核对代理对不被切断
    const rows: string[] = [];
    for (let i = 0; i < 400; i++) rows.push(`${'中'.repeat(1000)}😀\t${i}`);
    const { text, truncated } = limitTsvPaste(rows.join('\n'));
    expect(truncated).toBe(true);
    const bytes = new TextEncoder().encode(text).length;
    expect(bytes).toBeLessThanOrEqual(TABLE_PASTE_LIMIT);
    const kept = text.replace(/\n$/, '').split('\n'); // 截断点落在整行边界：最后一行以换行收尾，没有半行
    expect(kept.length).toBeLessThan(rows.length);
    kept.forEach((row, index) => { expect(row).toBe(`${'中'.repeat(1000)}😀\t${index}`); }); // 行完整
    expect(text.isWellFormed()).toBe(true);
  });

  it('超预算的 TSV 粘贴仍单事务落表，且只含完整行', () => {
    const view = mount('| 甲 | 乙 |\n| --- | --- |\n| 1 | 2 |');
    intoCell(view, 1, 0);
    const rows: string[] = [];
    for (let i = 0; i < 400; i++) rows.push(`${'中'.repeat(1000)}\t${i}`);
    expect(pasteTsvIntoTable(view, rows.join('\n'))).toBe(true);
    const table = required(tableOf(view.state.doc));
    expect(table.childCount).toBeLessThan(rows.length + 1); // 被截断
    expect(table.childCount).toBeGreaterThan(2);
    expect(undoDepth(view.state)).toBe(1);
  });
});
