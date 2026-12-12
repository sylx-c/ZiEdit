// @vitest-environment jsdom
// 列模式引擎回归：连续键入、输入法上屏、零宽列光标的退格 / 向前删除、中英混排与 Tab 的视觉列对齐、
// 行尾外虚拟列占位、Alt+点击、竖直零宽拖拽、键盘扩选、Tab 列位插入、链式操作保留选区、
// 结构化列编号、只读保护，以及流式查看面的矩形选区与首帧行定位。
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EditorState } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { history, undo } from '@codemirror/commands';
import { indentUnit } from '@codemirror/language';
import { snapshotEditorBufferState } from '../src/common/cm-editor-buffer';
import { EditView, type EditStatus } from '../src/text-view/edit';
import { TextView, renderLineHtml, LINE_HEIGHT } from '../src/text-view/view';
import { visibleRectRows, virtualColumnSpan } from '../src/text-view/column-decor';
import type { EditorBuffer } from '../src/common/editor-buffer';
import type { ColumnNumberingOptions, RectSpan } from '../src/text-view/rect';

// jsdom 没有布局：列选区会把目标滚入视口，CM 的测量路径需要这两个接口存在
Range.prototype.getClientRects = () => [] as unknown as DOMRectList;
Range.prototype.getBoundingClientRect = () => new DOMRect() as DOMRect;

const views: EditView[] = [];
afterEach(() => {
  views.splice(0).forEach(view => {
    if (!(view as unknown as { destroyed: boolean }).destroyed) view.destroy();
  });
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

interface MakeOptions {
  prompt?: string;
  onStatus?: (status: EditStatus) => void;
  buffer?: EditorBuffer;
  onColumnNumbering?: () => Promise<ColumnNumberingOptions | null>;
  initialLine?: number;
  readOnly?: boolean;
}

interface Made {
  view: EditView;
  /** 编辑器就绪那一刻的滚动位置：首帧行定位必须在此之前完成。 */
  scrollTopAtReady: number | undefined;
  /** 宿主输入框桩：没有指定 prompt 时，被调用即说明弹了一个不该弹的输入框。 */
  prompt: ReturnType<typeof vi.fn>;
}

const UNSOLICITED_PROMPT = '这个输入框不应被弹出';

/** 构造真 EditView（草稿路径，无 IPC 依赖）；等待 CM 挂载完成。 */
async function makeView(doc: string, opts: MakeOptions = {}): Promise<Made> {
  let ready!: () => void;
  const gate = new Promise<void>(resolve => (ready = resolve));
  const atReady: { value: number | undefined } = { value: undefined };
  const prompt = vi.fn(async () => opts.prompt ?? UNSOLICITED_PROMPT);
  const view = new EditView(document.body.appendChild(document.createElement('div')), {
    path: null,
    language: null,
    encoding: 'UTF-8',
    initialDoc: doc,
    buffer: opts.buffer,
    readOnly: opts.readOnly,
    initialLine: opts.initialLine,
    onStatus: opts.onStatus ?? (() => {}),
    onSaveAsNeeded: () => {},
    onSaved: () => {},
    // 草稿路径没有异步读取：编辑器在构造期间就绪，onReady 早于 `view` 赋值——用回调自带的实例
    onReady: self => {
      atReady.value = self.view!.scrollDOM.scrollTop;
      ready();
    },
    onPrompt: opts.prompt != null ? () => Promise.resolve(opts.prompt!) : prompt,
    onConfirm: () => Promise.resolve(true),
    onAlert: () => {},
    onColumnNumbering: opts.onColumnNumbering,
  });
  views.push(view);
  await gate;
  return { view, scrollTopAtReady: atReady.value, prompt };
}

const doc = (view: EditView): string => view.view.state.doc.toString();
const lines = (view: EditView): string[] => Array.from({ length: view.view.state.doc.lines }, (_, index) => view.view.state.doc.line(index + 1).text);
/** 各 range 的落点：行号 × 1000 + 行内偏移。 */
const carets = (view: EditView): number[] => {
  const text = view.view.state.doc;
  return view.view.state.selection.ranges.map(range => {
    const line = text.lineAt(range.from);
    return line.number * 1000 + (range.from - line.from);
  });
};
const selectedTexts = (view: EditView): string[] => {
  const text = view.view.state.doc;
  return view.view.state.selection.ranges.map(range => text.sliceString(range.from, range.to).trimEnd());
};

/** 经编辑器的输入处理链键入（与真实键入同一条路径）。返回是否被列会话吃掉。 */
function type(view: EditView, text: string): boolean {
  const { from, to } = view.view.state.selection.main;
  return view.view.state.facet(EditorView.inputHandler)
    .some(handler => handler(view.view, from, to, text, () => view.view.state.update(view.view.state.replaceSelection(text))));
}

function key(view: EditView, name: string, extra: KeyboardEventInit = {}): void {
  view.view.contentDOM.dispatchEvent(new KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true, ...extra }));
}

function caret(view: EditView, line: number, col: number): void {
  const target = view.view.state.doc.line(line);
  view.view.dispatch({ selection: { anchor: target.from + Math.min(col, target.length) } });
}

/** jsdom 没有布局：把指针坐标映射成「每行 20px 高、每字符 10px 宽」的等宽网格。 */
function mockGeometry(view: EditView): { at: (line: number, col: number) => { x: number; y: number } } {
  vi.spyOn(view.view, 'posAtCoords').mockImplementation(coords => {
    const text = view.view.state.doc;
    const index = Math.max(0, Math.min(text.lines - 1, Math.floor(coords.y / 20)));
    const line = text.line(index + 1);
    return line.from + Math.max(0, Math.min(line.length, Math.round(coords.x / 10)));
  });
  vi.spyOn(view.view, 'coordsAtPos').mockImplementation(pos => {
    const line = view.view.state.doc.lineAt(pos);
    return { left: (pos - line.from) * 10, right: (pos - line.from) * 10, top: (line.number - 1) * 20, bottom: line.number * 20 };
  });
  return { at: (line, col) => ({ x: col * 10, y: (line - 1) * 20 + 4 }) };
}

function pointer(target: EventTarget, type: string, point: { x: number; y: number }, extra: MouseEventInit = {}): void {
  target.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, button: 0, clientX: point.x, clientY: point.y, ...extra }));
}

/** 模拟输入法在主光标处上屏：CM 把 DOM 变更换算成带 compose 标记的事务（组字期间与提交时都是）。 */
function composeCommit(view: EditView, changes: Record<string, unknown> | Record<string, unknown>[]): void {
  view.view.dispatch({ changes: changes as never, userEvent: 'input.type.compose', scrollIntoView: true });
}

const compose = (view: EditView, type: 'compositionstart' | 'compositionend'): void => {
  view.view.contentDOM.dispatchEvent(new CompositionEvent(type, { bubbles: true }));
};

/** 排空微任务：列会话的组字对账排在微任务里。 */
const settled = async (): Promise<void> => {
  for (let round = 0; round < 8; round++) await Promise.resolve();
};

const flush = (ms = 0): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

describe('连续多字符输入：键入后折叠为零宽列光标', () => {
  it('零宽竖直光标上连续键入 a、b、c：每行在对应视觉列逐字追加，短行自动补空格', async () => {
    const { view } = await makeView('abcd\nx\n中');
    view.applyColumnRectForTest({ fromLine: 1, toLine: 3, colStart: 2, colEnd: 2 });
    expect(type(view, 'a')).toBe(true);
    expect(lines(view)).toEqual(['abacd', 'x a', '中a']);
    expect(type(view, 'b')).toBe(true);
    expect(type(view, 'c')).toBe(true);
    // 后一键入接在前一键入之后，而不是把前一字覆盖掉
    expect(lines(view)).toEqual(['ababccd', 'x abc', '中abc']);
    // 列光标停在刚键入内容之后：视觉列 5
    expect(view.getColumnRect()).toEqual({ fromLine: 1, toLine: 3, colStart: 5, colEnd: 5 });
    expect(carets(view)).toEqual([1005, 2005, 3004]);
    expect(view.view.state.selection.ranges.every(range => range.empty)).toBe(true);
  });

  it('有宽矩形上键入：替换窗口后同样折叠为零宽列光标，继续键入逐字追加', async () => {
    const { view } = await makeView('abcd\nxy');
    view.applyColumnRectForTest({ fromLine: 1, toLine: 2, colStart: 1, colEnd: 3 });
    expect(type(view, '中')).toBe(true);
    expect(lines(view)).toEqual(['a中d', 'x中']);
    expect(type(view, 'Z')).toBe(true);
    expect(type(view, 'W')).toBe(true);
    expect(lines(view)).toEqual(['a中ZWd', 'x中ZW']);
    expect(view.visualRectTextForTest()).toEqual(['', '']);
    expect(view.getColumnRect()).toEqual({ fromLine: 1, toLine: 2, colStart: 5, colEnd: 5 });
  });

  it('宽字符键入按它的实际宽度推进列光标（中 = 2 格）', async () => {
    const { view } = await makeView('abcd\nabcd');
    view.applyColumnRectForTest({ fromLine: 1, toLine: 2, colStart: 1, colEnd: 1 });
    expect(type(view, '你')).toBe(true);
    expect(view.getColumnRect()).toEqual({ fromLine: 1, toLine: 2, colStart: 3, colEnd: 3 });
    expect(type(view, '好')).toBe(true);
    expect(lines(view)).toEqual(['a你好bcd', 'a你好bcd']);
  });

  it('一次连续键入是一步撤销', async () => {
    const { view } = await makeView('abcd\nx');
    view.applyColumnRectForTest({ fromLine: 1, toLine: 2, colStart: 2, colEnd: 2 });
    type(view, 'a');
    type(view, 'b');
    type(view, 'c');
    expect(lines(view)).toEqual(['ababccd', 'x abc']);
    undo(view.view);
    expect(doc(view)).toBe('abcd\nx');
  });

  it('键入含换行的文本不走列会话；单行光标不受影响', async () => {
    const { view } = await makeView('abcd\nxy');
    view.applyColumnRectForTest({ fromLine: 1, toLine: 2, colStart: 2, colEnd: 2 });
    expect(view.typeInColumn('a\nb')).toBe(false);
    caret(view, 1, 2);
    expect(view.typeInColumn('Q')).toBe(false);
    expect(doc(view)).toBe('abcd\nxy');
  });
});

describe('输入法上屏：提交文本按视觉列写到每一行，一步撤销', () => {
  const SOURCE = 'abcd\nx\n中文行';

  it('组字提交晚于 compositionend 到达：对账补齐短行的虚拟空格，列光标落在上屏内容之后', async () => {
    const { view } = await makeView(SOURCE);
    view.applyColumnRectForTest({ fromLine: 1, toLine: 3, colStart: 2, colEnd: 2 });
    compose(view, 'compositionstart');
    // 组字期间主行已被浏览器写入：列会话保持，不被选区同步清掉
    composeCommit(view, { from: 2, to: 2, insert: '你好' });
    expect(view.hasColumnRect()).toBe(true);
    compose(view, 'compositionend');
    composeCommit(view, { from: 4, to: 4, insert: '呀' }); // 最终提交随 compositionend 之后的事务到达
    await settled();
    expect(lines(view)).toEqual(['ab你好呀cd', 'x 你好呀', '中你好呀文行']);
    expect(view.getColumnRect()).toEqual({ fromLine: 1, toLine: 3, colStart: 8, colEnd: 8 });
    expect(carets(view)).toEqual([1005, 2005, 3004]);
    undo(view.view);
    expect(doc(view)).toBe(SOURCE);
  });

  it('组字提交先于 compositionend 到达（另一种事件次序）', async () => {
    const { view } = await makeView(SOURCE);
    view.applyColumnRectForTest({ fromLine: 1, toLine: 3, colStart: 2, colEnd: 2 });
    compose(view, 'compositionstart');
    composeCommit(view, { from: 2, to: 2, insert: '你好' });
    compose(view, 'compositionend');
    await settled();
    expect(lines(view)).toEqual(['ab你好cd', 'x 你好', '中你好文行']);
    expect(carets(view)).toEqual([1004, 2004, 3003]);
    undo(view.view);
    expect(doc(view)).toBe(SOURCE);
  });

  it('CM 把组字镜像到各行光标（短行缺虚拟空格）时，对账只补差额', async () => {
    const { view } = await makeView(SOURCE);
    view.applyColumnRectForTest({ fromLine: 1, toLine: 3, colStart: 2, colEnd: 2 });
    compose(view, 'compositionstart');
    // 与 CM 的多光标组字同形：各行在自己的光标处原样插入（第 2 行的光标被钳在行尾，没有补空格）
    composeCommit(view, [
      { from: 2, to: 2, insert: '你好' },
      { from: 6, to: 6, insert: '你好' },
      { from: 8, to: 8, insert: '你好' },
    ]);
    expect(lines(view)).toEqual(['ab你好cd', 'x你好', '中你好文行']);
    expect(view.hasColumnRect()).toBe(true);
    compose(view, 'compositionend');
    await settled();
    expect(lines(view)).toEqual(['ab你好cd', 'x 你好', '中你好文行']);
    undo(view.view);
    expect(doc(view)).toBe(SOURCE);
  });

  it('真实 DOM 变更经 CM 自己的组字管线：各行收敛到同一视觉列', async () => {
    const { view } = await makeView(SOURCE);
    view.applyColumnRectForTest({ fromLine: 1, toLine: 3, colStart: 2, colEnd: 2 });
    view.view.focus();
    compose(view, 'compositionstart');
    // 浏览器把组字文本写进主光标所在的文本节点，CM 的 DOM 观察器把它换算成事务
    const firstLine = view.view.contentDOM.querySelector('.cm-line')!;
    (firstLine.firstChild as Text).nodeValue = 'ab你好cd';
    // 等条件而不是等固定时长：CM 的 DOM 观察器何时把变更换算成事务取决于宿主负载
    await vi.waitFor(() => expect(view.view.state.doc.line(1).text).toBe('ab你好cd'));
    compose(view, 'compositionend');
    await vi.waitFor(() => expect(lines(view)).toEqual(['ab你好cd', 'x 你好', '中你好文行']));
    expect(view.getColumnRect()?.colStart).toBe(6);
    undo(view.view);
    expect(doc(view)).toBe(SOURCE);
  });

  it('撤销后列会话仍在：多光标选区被原样接住，继续键入仍按列落字', async () => {
    const { view } = await makeView('abcd\nxy\nzzzz');
    view.applyColumnRectForTest({ fromLine: 1, toLine: 3, colStart: 2, colEnd: 2 });
    type(view, 'Q');
    undo(view.view);
    expect(doc(view)).toBe('abcd\nxy\nzzzz');
    expect(view.getColumnRect()).toEqual({ fromLine: 1, toLine: 3, colStart: 2, colEnd: 2 });
    type(view, 'R');
    expect(lines(view)).toEqual(['abRcd', 'xyR', 'zzRzz']);
  });
});

describe('零宽列光标的 Backspace / Delete', () => {
  it('Backspace：每行删掉光标左侧一个字素簇，列光标随之前移并保持激活', async () => {
    const { view } = await makeView('abcd\nxyzw\nqrst');
    view.applyColumnRectForTest({ fromLine: 1, toLine: 3, colStart: 2, colEnd: 2 });
    key(view, 'Backspace');
    expect(lines(view)).toEqual(['acd', 'xzw', 'qst']);
    expect(view.getColumnRect()).toEqual({ fromLine: 1, toLine: 3, colStart: 1, colEnd: 1 });
    key(view, 'Backspace');
    expect(lines(view)).toEqual(['cd', 'zw', 'st']);
    expect(view.getColumnRect()).toEqual({ fromLine: 1, toLine: 3, colStart: 0, colEnd: 0 });
    // 各行都在行首：按键被列会话吃掉，不去做跨行合并
    key(view, 'Backspace');
    expect(doc(view)).toBe('cd\nzw\nst');
    expect(view.view.state.doc.lines).toBe(3);
    expect(view.hasColumnRect()).toBe(true);
    undo(view.view);
    undo(view.view);
    expect(doc(view)).toBe('abcd\nxyzw\nqrst');
  });

  it('Delete：每行删掉光标处一个字素簇，列位不动', async () => {
    const { view } = await makeView('abcd\nxyzw\nqrst');
    view.applyColumnRectForTest({ fromLine: 1, toLine: 3, colStart: 2, colEnd: 2 });
    key(view, 'Delete');
    expect(lines(view)).toEqual(['abd', 'xyw', 'qrt']);
    expect(view.getColumnRect()).toEqual({ fromLine: 1, toLine: 3, colStart: 2, colEnd: 2 });
    key(view, 'Delete');
    expect(lines(view)).toEqual(['ab', 'xy', 'qr']);
    key(view, 'Delete'); // 行尾之外：无字符可删，列光标不动
    expect(lines(view)).toEqual(['ab', 'xy', 'qr']);
    expect(view.hasColumnRect()).toBe(true);
    undo(view.view);
    undo(view.view);
    expect(doc(view)).toBe('abcd\nxyzw\nqrst');
  });

  it('中文双宽字符整个删除；中英混排的各行删除宽度不同时，列光标逐行独立', async () => {
    const { view } = await makeView('ab中文\nabcdxy\n中文ab');
    view.applyColumnRectForTest({ fromLine: 1, toLine: 3, colStart: 4, colEnd: 4 });
    key(view, 'Backspace');
    // 视觉列 4 在各行落在不同的字符边界上：第 1 行「ab中文」里是「中」之后（a、b 各 1 格 + 中 2 格），退格删掉「中」→ 列 2；
    // 第 2 行「abcdxy」里是 d 之后，删掉 d → 列 3；第 3 行「中文ab」里是「文」之后，删掉「文」→ 列 2
    expect(lines(view)).toEqual(['ab文', 'abcxy', '中ab']);
    expect(view.getColumnRect()).toMatchObject({ fromLine: 1, toLine: 3, cursorCols: [2, 3, 2] });
    type(view, 'Z');
    // 各行光标在自己的列位上续打，不向最靠右的列补齐
    expect(lines(view)).toEqual(['abZ文', 'abcZxy', '中Zab']);
  });

  it('光标停在宽字符半格上：前后删除都以这个宽字符为对象', async () => {
    const { view } = await makeView('中文\n中文');
    view.applyColumnRectForTest({ fromLine: 1, toLine: 2, colStart: 1, colEnd: 1 });
    key(view, 'Backspace');
    expect(lines(view)).toEqual(['文', '文']);
    expect(view.getColumnRect()).toEqual({ fromLine: 1, toLine: 2, colStart: 0, colEnd: 0 });
  });

  it('行尾之外的虚拟格：Backspace 只把列位挪回一格，不删真实字符', async () => {
    const { view } = await makeView('ab\nx\n');
    view.applyColumnRectForTest({ fromLine: 1, toLine: 3, colStart: 4, colEnd: 4 });
    key(view, 'Backspace');
    expect(view.getColumnRect()).toEqual({ fromLine: 1, toLine: 3, colStart: 3, colEnd: 3 });
    key(view, 'Backspace');
    expect(view.getColumnRect()).toEqual({ fromLine: 1, toLine: 3, colStart: 2, colEnd: 2 });
    expect(doc(view)).toBe('ab\nx\n');
    // 列 2：第 1 行「ab」此刻正好在行尾，退格删掉 b；第 2、3 行还在虚拟格里，只挪列位
    key(view, 'Backspace');
    expect(lines(view)).toEqual(['a', 'x', '']);
    expect(view.getColumnRect()).toEqual({ fromLine: 1, toLine: 3, colStart: 1, colEnd: 1 });
    key(view, 'Backspace');
    expect(lines(view)).toEqual(['', '', '']);
    expect(view.getColumnRect()).toEqual({ fromLine: 1, toLine: 3, colStart: 0, colEnd: 0 });
    undo(view.view);
    expect(doc(view)).toBe('ab\nx\n');
  });

  it('有宽矩形上：Backspace 与 Delete 都删掉窗口内容，收敛到左缘的零宽列光标', async () => {
    const { view } = await makeView('abcd\nwxyz');
    view.applyColumnRectForTest({ fromLine: 1, toLine: 2, colStart: 1, colEnd: 3 });
    key(view, 'Backspace');
    expect(lines(view)).toEqual(['ad', 'wz']);
    expect(view.getColumnRect()).toEqual({ fromLine: 1, toLine: 2, colStart: 1, colEnd: 1 });
    type(view, 'Q');
    expect(lines(view)).toEqual(['aQd', 'wQz']);
    view.applyColumnRectForTest({ fromLine: 1, toLine: 2, colStart: 1, colEnd: 2 });
    key(view, 'Delete');
    expect(lines(view)).toEqual(['ad', 'wz']);
    expect(view.getColumnRect()).toEqual({ fromLine: 1, toLine: 2, colStart: 1, colEnd: 1 });
  });

  it('右键「删除列」（cmdDelete）在零宽列光标上无副作用：文档与选区原样', async () => {
    const { view } = await makeView('12\n34\n56');
    view.applyColumnRectForTest({ fromLine: 1, toLine: 3, colStart: 1, colEnd: 1 });
    const before = view.view.state.selection;
    view.cmdDelete();
    expect(doc(view)).toBe('12\n34\n56');
    expect(view.view.state.selection.eq(before)).toBe(true);
    expect(view.hasColumnRect()).toBe(true);
  });

  it('没有列会话时删除键交回编辑器默认行为', async () => {
    const { view } = await makeView('ab\ncd');
    caret(view, 2, 1);
    key(view, 'Backspace');
    expect(doc(view)).toBe('ab\nd');
    caret(view, 2, 0);
    key(view, 'Backspace');
    expect(doc(view)).toBe('abd'); // 行首退格：与上一行合并（编辑器默认行为）
  });
});

describe('中英文混排、全角标点与 Tab 的视觉列对齐', () => {
  it('矩形窗口落在各行的同一视觉列：中文行按 2 格、Tab 行按 4 列停驻位换算', async () => {
    const { view } = await makeView('abcdef\n中文行!\n\tabcd');
    view.applyColumnRectForTest({ fromLine: 1, toLine: 3, colStart: 4, colEnd: 6 });
    expect(view.visualRectTextForTest()).toEqual(['ef', '行', 'ab']);
    expect(view.view.state.selection.ranges.map(range => [range.from, range.to])).toEqual([[4, 6], [9, 10], [13, 15]]);
  });

  it('列输入在含 Tab 与中文的行上按视觉列落位', async () => {
    const { view } = await makeView('\tabc\n中中中\nxy');
    view.applyColumnRectForTest({ fromLine: 1, toLine: 3, colStart: 6, colEnd: 6 });
    type(view, 'Z');
    // 第 1 行 Tab 占 4 格：视觉列 6 在 b 之后；第 2 行「中中中」占 6 格：行尾；第 3 行短行补 4 空格
    expect(lines(view)).toEqual(['\tabZc', '中中中Z', 'xy    Z']);
    expect(view.getColumnRect()).toEqual({ fromLine: 1, toLine: 3, colStart: 7, colEnd: 7 });
  });

  it('竖排标点形式（U+FE10–U+FE19）按 2 格；独立零宽字符不占格', async () => {
    const mark = String.fromCodePoint(0xfe11);
    const zero = String.fromCodePoint(0x200b);
    const { view } = await makeView(`ab${mark}cd\nab${zero}cd`);
    view.applyColumnRectForTest({ fromLine: 1, toLine: 2, colStart: 4, colEnd: 6 });
    // 第 1 行：a b ﹑(2 格) 之后是 cd；第 2 行零宽空格不占格，cd 在视觉列 2–4，窗口 [4,6) 落在行尾之外
    expect(view.visualRectTextForTest()).toEqual(['cd', '  ']);
  });

  it('复制读同一视觉窗口（切片以 Tab 起始时按它的实际停驻位补齐）', async () => {
    const { view } = await makeView('\ta\nbcdef');
    view.applyColumnRectForTest({ fromLine: 1, toLine: 2, colStart: 2, colEnd: 6 });
    const written: string[] = [];
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async (text: string) => { written.push(text); } } });
    view.cmCopy();
    await flush();
    // 第 1 行：Tab 占 [0,4)，从第 2 格起切到行尾只有 3 格，补 1 空格；第 2 行：def 后补 1 空格
    expect(written).toEqual(['\ta \ndef ']);
  });
});

describe('行尾外虚拟列占位', () => {
  it('virtualColumnSpan：短行给出偏移与宽度，足够长的行不需要占位', () => {
    const wide: RectSpan = { fromLine: 1, toLine: 3, colStart: 2, colEnd: 6 };
    expect(virtualColumnSpan('abcdefgh', wide, 0)).toBeNull();
    expect(virtualColumnSpan('abcd', wide, 1)).toEqual({ offset: 0, cells: 2, caret: false });
    expect(virtualColumnSpan('x', wide, 2)).toEqual({ offset: 1, cells: 4, caret: false });
    const caretRect: RectSpan = { fromLine: 1, toLine: 2, colStart: 5, colEnd: 5 };
    expect(virtualColumnSpan('abcdef', caretRect, 0)).toBeNull();
    expect(virtualColumnSpan('ab', caretRect, 1)).toEqual({ offset: 3, cells: 0, caret: true });
    const perRow: RectSpan = { fromLine: 1, toLine: 2, colStart: 5, colEnd: 5, cursorCols: [5, 2] };
    expect(virtualColumnSpan('ab', perRow, 0)).toEqual({ offset: 3, cells: 0, caret: true });
    expect(virtualColumnSpan('ab', perRow, 1)).toBeNull();
  });

  it('矩形落在短行行尾之外：可见行尾挂上虚拟列高亮；矩形清掉即撤', async () => {
    const { view } = await makeView('abcdefgh\nab\nx\nabcdefgh');
    view.applyColumnRectForTest({ fromLine: 1, toLine: 4, colStart: 4, colEnd: 6 });
    const rowLines = view.view.dom.querySelectorAll('.cm-line');
    expect(rowLines[0]!.querySelector('.cm-col-virtual')).toBeNull();
    expect(rowLines[1]!.querySelector('.cm-col-virtual')).not.toBeNull(); // 缺 2 格
    expect(rowLines[2]!.querySelector('.cm-col-virtual')).not.toBeNull(); // 行尾之外 2 格
    expect(rowLines[3]!.querySelector('.cm-col-virtual')).toBeNull();
    expect(view.view.dom.querySelectorAll('.cm-col-virtual')).toHaveLength(2);
    expect(view.view.dom.querySelectorAll('.cm-col-caret')).toHaveLength(0);
    // 普通左键单击作废矩形：占位随之撤下（即便这次点击没有改动选区）
    const geometry = mockGeometry(view);
    pointer(view.view.contentDOM, 'mousedown', geometry.at(1, 0));
    expect(view.hasColumnRect()).toBe(false);
    expect(view.view.dom.querySelectorAll('.cm-col-virtual, .cm-col-caret')).toHaveLength(0);
  });

  it('零宽列光标落在短行行尾之外：该行行尾补出竖直列光标', async () => {
    const { view } = await makeView('abcdefgh\nab\nx');
    view.applyColumnRectForTest({ fromLine: 1, toLine: 3, colStart: 4, colEnd: 4 });
    expect(view.view.dom.querySelectorAll('.cm-col-caret')).toHaveLength(2);
    expect(view.view.dom.querySelectorAll('.cm-col-virtual')).toHaveLength(0);
    type(view, 'Z');
    // 补齐之后各行都够长，不再需要占位
    expect(lines(view)).toEqual(['abcdZefgh', 'ab  Z', 'x   Z']);
    expect(view.view.dom.querySelectorAll('.cm-col-caret')).toHaveLength(0);
  });
});

describe('Alt+点击增删光标与竖直零宽拖拽', () => {
  it('Alt+单击在点击处加一个列光标（行可以不连续），再点一次移除', async () => {
    const { view } = await makeView('alpha\nbeta\ngamma\ndelta');
    caret(view, 1, 2);
    const geometry = mockGeometry(view);
    const click = (line: number, col: number): void => {
      pointer(view.view.contentDOM, 'mousedown', geometry.at(line, col), { altKey: true });
      pointer(window, 'mouseup', geometry.at(line, col), { altKey: true });
    };
    click(3, 2);
    expect(view.getColumnRect()).toEqual({ fromLine: 1, toLine: 3, colStart: 2, colEnd: 2, lines: [1, 3] });
    expect(carets(view)).toEqual([1002, 3002]);
    type(view, 'X');
    expect(lines(view)).toEqual(['alXpha', 'beta', 'gaXmma', 'delta']);
    click(4, 1);
    // 键入 X 之后第 1、3 行的列光标已推进到列 3
    expect(view.getColumnRect()).toMatchObject({ lines: [1, 3, 4], cursorCols: [3, 3, 1] });
    click(3, 2); // 移除第 3 行
    expect(view.getColumnRect()).toMatchObject({ lines: [1, 4], cursorCols: [3, 1] });
    click(4, 1); // 只剩一行：结束列会话，留一个普通光标
    expect(view.hasColumnRect()).toBe(false);
    expect(view.view.state.selection.ranges).toHaveLength(1);
    expect(carets(view)).toEqual([1003]);
  });

  it('Alt+单击有宽矩形之外的行：新行并入同一窗口', async () => {
    const { view } = await makeView('alpha\nbeta\ndelta\ngamma');
    view.applyColumnRectForTest({ fromLine: 1, toLine: 2, colStart: 1, colEnd: 3 });
    const geometry = mockGeometry(view);
    pointer(view.view.contentDOM, 'mousedown', geometry.at(4, 1), { altKey: true });
    pointer(window, 'mouseup', geometry.at(4, 1), { altKey: true });
    expect(view.getColumnRect()).toEqual({ fromLine: 1, toLine: 4, colStart: 1, colEnd: 3, lines: [1, 2, 4] });
    expect(view.view.state.selection.ranges.map(range => [range.from, range.to])).toEqual([[1, 3], [7, 9], [18, 20]]);
    type(view, '中');
    // 第 1、2 行的有宽窗口 [1, 3) 被替换成一个「中」；第 4 行是列 1 上的零宽列光标，直接插入
    expect(lines(view)).toEqual(['a中ha', 'b中a', 'delta', 'g中ma']);
  });

  it('在同一视觉列上竖直拖拽：横向抖动不足三分之一格时得到零宽列光标；拖开才是有宽矩形', async () => {
    const { view } = await makeView('alpha\nbeta\ngamma');
    const geometry = mockGeometry(view);
    const start = geometry.at(1, 2);
    const below = geometry.at(3, 2);
    pointer(view.view.contentDOM, 'mousedown', start, { altKey: true });
    pointer(window, 'mousemove', { x: start.x + 1, y: below.y });
    pointer(window, 'mouseup', { x: start.x + 1, y: below.y });
    expect(view.getColumnRect()).toEqual({ fromLine: 1, toLine: 3, colStart: 2, colEnd: 2 });
    type(view, 'Q');
    expect(lines(view)).toEqual(['alQpha', 'beQta', 'gaQmma']);

    const wide = geometry.at(1, 2);
    const end = geometry.at(2, 4);
    pointer(view.view.contentDOM, 'mousedown', wide, { altKey: true });
    pointer(window, 'mousemove', end);
    pointer(window, 'mouseup', end);
    // 右缘含终点所在格（与流式查看面同源）：拖到第 4 格，窗口是 [2, 5)
    expect(view.getColumnRect()).toEqual({ fromLine: 1, toLine: 2, colStart: 2, colEnd: 5 });
    expect(view.visualRectTextForTest()).toEqual(['Qph', 'Qta']); // 前半段已在列 2 键入了 Q
  });

  it('同一行上的 Alt 拖拽仍是普通文本选择', async () => {
    const { view } = await makeView('alpha bravo');
    const geometry = mockGeometry(view);
    pointer(view.view.contentDOM, 'mousedown', geometry.at(1, 2), { altKey: true });
    pointer(window, 'mousemove', geometry.at(1, 7));
    pointer(window, 'mouseup', geometry.at(1, 7));
    expect(view.hasColumnRect()).toBe(false);
    expect(view.view.state.sliceDoc(view.view.state.selection.main.from, view.view.state.selection.main.to)).toBe('pha b');
  });
});

describe('键盘扩选与 Tab 列位插入', () => {
  it('Alt+Shift+←/→ 跨过 2 格宽字符，不停在半格上；Shift+方向键在列会话里同样扩选', async () => {
    const { view } = await makeView('中文ab\nx');
    caret(view, 1, 0);
    key(view, 'ArrowRight', { altKey: true, shiftKey: true });
    expect(view.view.state.sliceDoc(view.view.state.selection.main.from, view.view.state.selection.main.to)).toBe('中');
    key(view, 'ArrowRight', { shiftKey: true });
    expect(view.view.state.sliceDoc(view.view.state.selection.main.from, view.view.state.selection.main.to)).toBe('中文');
    key(view, 'ArrowDown', { altKey: true, shiftKey: true });
    expect(view.view.state.selection.ranges).toHaveLength(2);
    key(view, 'ArrowLeft', { shiftKey: true });
    expect(view.getColumnRect()).toEqual({ fromLine: 1, toLine: 2, colStart: 0, colEnd: 3 });
  });

  it('水平扩选跨过 Tab 的停驻位，行尾之外逐格走', async () => {
    const { view } = await makeView('\tabc');
    caret(view, 1, 1);
    view.growColumnHorizontal(1);
    expect(view.view.state.selection.main.from).toBe(1);
    expect(view.view.state.selection.main.to).toBe(2);
    caret(view, 1, 0);
    view.growColumnHorizontal(1);
    view.growColumnHorizontal(1);
    // 第 2 次扩展直接从 Tab 的另一侧（视觉列 4）走到 5，不停在 Tab 内部
    expect(view.view.state.selection.main.from).toBe(0);
    expect(view.view.state.selection.main.to).toBe(2);
  });

  it('Tab：每个列光标处插入缩进单位，列光标右移、列会话不丢', async () => {
    const { view } = await makeView('abcd\nx\n中');
    const indent = view.view.state.facet(indentUnit);
    expect(indent.length).toBeGreaterThan(0);
    view.applyColumnRectForTest({ fromLine: 1, toLine: 3, colStart: 2, colEnd: 2 });
    key(view, 'Tab');
    // 短行先补到列 2（「中」占 2 格，已在列 2 上）；插入的是编辑器的缩进单位（与普通 Tab 相同）
    expect(lines(view)).toEqual([`ab${indent}cd`, `x ${indent}`, `中${indent}`]);
    expect(view.getColumnRect()).toEqual({ fromLine: 1, toLine: 3, colStart: 2 + indent.length, colEnd: 2 + indent.length });
    type(view, 'a');
    expect(lines(view)).toEqual([`ab${indent}acd`, `x ${indent}a`, `中${indent}a`]);
    undo(view.view);
    undo(view.view);
    expect(doc(view)).toBe('abcd\nx\n中');
  });

  it('没有列会话时 Tab 仍是编辑器默认的缩进', async () => {
    const { view } = await makeView('ab');
    caret(view, 1, 0);
    key(view, 'Tab');
    expect(doc(view)).toBe(`${view.view.state.facet(indentUnit)}ab`);
  });

  it('Escape 清掉列会话回单光标', async () => {
    const { view } = await makeView('ab\ncd');
    view.applyColumnRectForTest({ fromLine: 1, toLine: 2, colStart: 1, colEnd: 1 });
    key(view, 'Escape');
    expect(view.hasColumnRect()).toBe(false);
    expect(view.view.state.selection.ranges).toHaveLength(1);
  });
});

describe('链式列操作保留选区并同步状态栏', () => {
  it('右对齐 → 数值 +1：每一步之后矩形与选区都还在，且对准更新后的窗口', async () => {
    const statuses: EditStatus[] = [];
    const { view } = await makeView('v 9\nv 99\nv 999', { onStatus: status => statuses.push(status) });
    view.applyColumnRectForTest({ fromLine: 1, toLine: 3, colStart: 2, colEnd: 6 });
    const expectKept = (cells: string[], colEnd: number): void => {
      expect(view.hasColumnRect()).toBe(true);
      expect(selectedTexts(view)).toEqual(cells);
      expect(view.getColumnRect()).toMatchObject({ fromLine: 1, toLine: 3, colStart: 2, colEnd });
      expect(statuses.at(-1)?.rect).toEqual({ lines: 3, cols: colEnd - 2 });
    };
    view.cmdAlign('right');
    // 窗口 [2, 6) 共 4 格，数字靠右贴着第 5 格（colEnd 之前）；第 1 格的空格在窗口之外，原样保留
    expect(lines(view)).toEqual(['v    9', 'v   99', 'v  999']);
    expectKept(['   9', '  99', ' 999'], 6);
    view.cmdChangeColumnNumbers(1);
    expect(lines(view)).toEqual(['v    10', 'v   100', 'v  1000']);
    // 9 → 10 多出一位：窗口右缘随之右展到 7，把撑宽后的数字整个框住（只增不减）
    expectKept(['   10', '  100', ' 1000'], 7);
    undo(view.view);
    undo(view.view);
    expect(doc(view)).toBe('v 9\nv 99\nv 999');
  });

  it('转大写与补齐之后选区照旧；数值增减让窗口只增不减', async () => {
    const { view } = await makeView('x 9\nx 99\nx 9999');
    // 窗口 [2, 6) 把三个数字都完整框住（只增减完整落在窗口内的数字）
    view.applyColumnRectForTest({ fromLine: 1, toLine: 3, colStart: 2, colEnd: 6 });
    view.cmdChangeColumnNumbers(1);
    expect(lines(view)).toEqual(['x 10', 'x 100', 'x 10000']);
    // 9999 → 10000 多出一位，越过原右缘 6：窗口右展到 7，只增不减
    expect(view.getColumnRect()).toEqual({ fromLine: 1, toLine: 3, colStart: 2, colEnd: 7 });
    expect(selectedTexts(view)).toEqual(['10', '100', '10000']);
    // 窗口里只有半个数字时不动作：9999 的末位在窗口之外
    undo(view.view);
    view.applyColumnRectForTest({ fromLine: 1, toLine: 3, colStart: 2, colEnd: 5 });
    view.cmdChangeColumnNumbers(1);
    expect(lines(view)).toEqual(['x 10', 'x 100', 'x 9999']);
    expect(view.getColumnRect()).toEqual({ fromLine: 1, toLine: 3, colStart: 2, colEnd: 5 });
    undo(view.view);
    view.applyColumnRectForTest({ fromLine: 1, toLine: 3, colStart: 2, colEnd: 6 });
    view.cmdChangeColumnNumbers(1);
    view.cmdPadColumn();
    expect(view.hasColumnRect()).toBe(true);
    expect(view.getColumnRect()?.colEnd).toBe(7);
    expect(lines(view)).toEqual(['x 10   ', 'x 100  ', 'x 10000']); // 短行补到第 7 格
  });

  it('对齐不收缩列宽：最宽单元窄于原窗口时仍按原宽度铺排', async () => {
    const { view } = await makeView('a  \nb  \ncccc');
    view.applyColumnRectForTest({ fromLine: 1, toLine: 3, colStart: 0, colEnd: 4 });
    view.cmdAlign('left');
    expect(lines(view)).toEqual(['a   ', 'b   ', 'cccc']);
    expect(view.getColumnRect()).toEqual({ fromLine: 1, toLine: 3, colStart: 0, colEnd: 4 });
    view.cmdAlign('center');
    expect(lines(view)).toEqual([' a  ', ' b  ', 'cccc']);
    view.cmdAlign('right');
    expect(lines(view)).toEqual(['   a', '   b', 'cccc']);
  });

  it('转大小写：窗口内的字母改写，窗口保持', async () => {
    const { view } = await makeView('v a\nv bb\nv ccc');
    view.applyColumnRectForTest({ fromLine: 1, toLine: 3, colStart: 2, colEnd: 6 });
    view.cmdAlign('right');
    expect(lines(view)).toEqual(['v    a', 'v   bb', 'v  ccc']);
    view.cmdCase('upper');
    expect(lines(view)).toEqual(['v    A', 'v   BB', 'v  CCC']);
    expect(view.getColumnRect()).toEqual({ fromLine: 1, toLine: 3, colStart: 2, colEnd: 6 });
    undo(view.view);
    undo(view.view);
    expect(doc(view)).toBe('v a\nv bb\nv ccc');
  });

  it('插入空列后选区右缘把新空列一并框住；补齐与填充同样保留选区', async () => {
    const { view } = await makeView('abcd\nx', { prompt: '####' });
    view.applyColumnRectForTest({ fromLine: 1, toLine: 2, colStart: 2, colEnd: 4 });
    view.cmdInsertBlankColumn();
    expect(lines(view)).toEqual(['ab  cd', 'x   ']);
    expect(view.getColumnRect()).toEqual({ fromLine: 1, toLine: 2, colStart: 2, colEnd: 6 });
    view.cmdPadColumn();
    expect(lines(view)).toEqual(['ab  cd', 'x     ']);
    await view.cmdFill();
    // 填充把各行的窗口 [2, 6) 换成填充文本（第 2 行先补到列 2）；窗口宽度随填充文本更新
    expect(lines(view)).toEqual(['ab####', 'x ####']);
    expect(view.getColumnRect()).toEqual({ fromLine: 1, toLine: 2, colStart: 2, colEnd: 6 });
    view.cmdChangeColumnNumbers(-1); // 窗口里没有数字：不改文档，选区照旧
    expect(view.hasColumnRect()).toBe(true);
    expect(doc(view)).toBe('ab####\nx ####');
  });

  it('无变更的命令也同步状态栏，且不清选区', async () => {
    const statuses: EditStatus[] = [];
    const { view } = await makeView('ab\ncd', { onStatus: status => statuses.push(status) });
    view.applyColumnRectForTest({ fromLine: 1, toLine: 2, colStart: 1, colEnd: 1 });
    const before = statuses.length;
    view.cmdCase('upper');
    expect(statuses.length).toBe(before + 1);
    expect(statuses.at(-1)?.rect).toEqual({ lines: 2, cols: 0 });
    expect(view.hasColumnRect()).toBe(true);
    expect(view.view.state.selection.ranges).toHaveLength(2);
  });

  it('无矩形时 cmdFill 按光标的视觉列插入：中文与 Tab 行不错位', async () => {
    const first = await makeView('中文ab\nx\n\tab', { prompt: 'Z' });
    const line = first.view.view.state.doc.line(1);
    first.view.view.dispatch({ selection: { anchor: line.from + 1 } }); // 「中」之后 = 视觉列 2
    await first.view.cmdFill();
    // Tab 行：视觉列 2 落在 Tab（占 0–4 格）之前
    expect(lines(first.view)).toEqual(['中Z文ab', 'x Z', 'Z\tab']);
    first.view.destroy();
    const second = await makeView('\tab\n中', { prompt: 'Y' });
    const tabLine = second.view.view.state.doc.line(1);
    second.view.view.dispatch({ selection: { anchor: tabLine.from + 1 } }); // Tab 之后 = 视觉列 4
    await second.view.cmdFill();
    expect(lines(second.view)).toEqual(['\tYab', '中  Y']);
  });
});

describe('结构化列编号', () => {
  it('起始值、步长、补零、进制、前后缀；负数补零负号在最前', async () => {
    const { view } = await makeView('a\nb\nc\nd');
    view.applyColumnRectForTest({ fromLine: 1, toLine: 4, colStart: 0, colEnd: 1 });
    await view.cmdNumbering({ start: -5, step: 3, minDigits: 4, radix: 10, prefix: '#', suffix: '.' });
    expect(lines(view)).toEqual(['#-005.', '#-002.', '#0001.', '#0004.']);
    view.cmUndo();
    expect(doc(view)).toBe('a\nb\nc\nd');
    view.applyColumnRectForTest({ fromLine: 1, toLine: 3, colStart: 0, colEnd: 1 });
    await view.cmdNumbering({ start: 250, step: 1, minDigits: 3, radix: 16, prefix: '', suffix: 'h' });
    expect(lines(view)).toEqual(['0FAh', '0FBh', '0FCh', 'd']);
    view.cmUndo();
    expect(doc(view)).toBe('a\nb\nc\nd');
  });

  it('非法参数绝不产生 NaN：非整数与缺项都回落到合法输入', async () => {
    const { view } = await makeView('a\nb\nc');
    view.applyColumnRectForTest({ fromLine: 1, toLine: 3, colStart: 0, colEnd: 1 });
    await view.cmdNumbering({ start: Number.NaN, step: 1.5, minDigits: 2, radix: 10, prefix: '', suffix: '' });
    expect(lines(view)).toEqual(['01', '02', '03']);
    await view.cmdNumbering({ start: -5, step: 1, minDigits: 3, radix: 10, prefix: '', suffix: '' });
    expect(lines(view)).toEqual(['-05', '-04', '-03']);
    expect(doc(view)).not.toMatch(/NaN|undefined/);
  });

  it('末行是空行时不编号，也不占序号', async () => {
    const { view } = await makeView('aaaa\nbbbb\n  ');
    view.applyColumnRectForTest({ fromLine: 1, toLine: 3, colStart: 0, colEnd: 4 });
    await view.cmdNumbering({ start: 14, step: 1, minDigits: 3, radix: 16, prefix: '', suffix: '' });
    expect(lines(view)).toEqual(['00E', '00F', '  ']); // 十六进制用大写字母
  });

  it('未传参数时交给宿主弹窗：返回参数即生效，取消或没有弹窗则不动作', async () => {
    const asked = vi.fn(async (): Promise<ColumnNumberingOptions | null> => ({ start: 7, step: 0, minDigits: 2, radix: 10, prefix: 'n', suffix: '' }));
    const { view } = await makeView('a\nb', { onColumnNumbering: asked });
    view.applyColumnRectForTest({ fromLine: 1, toLine: 2, colStart: 0, colEnd: 1 });
    await view.cmdNumbering();
    expect(asked).toHaveBeenCalledTimes(1);
    expect(lines(view)).toEqual(['n07', 'n07']);
    view.cmUndo();
    expect(doc(view)).toBe('a\nb');
    view.applyColumnRectForTest({ fromLine: 1, toLine: 2, colStart: 0, colEnd: 1 });
    asked.mockImplementation(async () => null); // 取消
    await view.cmdNumbering();
    expect(doc(view)).toBe('a\nb');
    view.destroy();
    const bare = await makeView('a\nb');
    bare.view.applyColumnRectForTest({ fromLine: 1, toLine: 2, colStart: 0, colEnd: 1 });
    await bare.view.cmdNumbering(); // 没有弹窗、也没有参数
    expect(doc(bare.view)).toBe('a\nb');
    expect(bare.prompt).not.toHaveBeenCalled();
  });
});

describe('只读保护：列命令立即返回，不动文档也不破坏选区', () => {
  it('改写类列命令在只读下一律不动作、不弹窗', async () => {
    const asked = vi.fn(async (): Promise<ColumnNumberingOptions | null> => ({ start: 1, step: 1, minDigits: 1, radix: 10, prefix: '', suffix: '' }));
    const { view, prompt } = await makeView('abcd\nx', { readOnly: true, onColumnNumbering: asked });
    view.applyColumnRectForTest({ fromLine: 1, toLine: 2, colStart: 1, colEnd: 3 });
    const before = doc(view);
    const selection = view.view.state.selection;
    expect(view.isReadOnly).toBe(true);
    expect(type(view, 'Z')).toBe(false);
    view.columnBackspace();
    view.columnDeleteForward();
    view.cmdDelete();
    view.cmdCase('upper');
    view.cmdChangeColumnNumbers(1);
    view.cmdInsertBlankColumn();
    view.cmdPadColumn();
    view.cmdAlign('left');
    await view.cmdNumbering();
    await view.cmdFill();
    await view.cmdPaste();
    await view.cmdCut();
    expect(prompt).not.toHaveBeenCalled();
    expect(asked).not.toHaveBeenCalled();
    expect(doc(view)).toBe(before);
    expect(view.view.state.selection.eq(selection)).toBe(true);
    expect(view.getColumnRect()).toEqual({ fromLine: 1, toLine: 2, colStart: 1, colEnd: 3 });
  });

  it('只读下 Tab 与删除键不改动文档', async () => {
    const { view } = await makeView('abcd\nx', { readOnly: true });
    view.applyColumnRectForTest({ fromLine: 1, toLine: 2, colStart: 2, colEnd: 2 });
    key(view, 'Tab');
    key(view, 'Backspace');
    key(view, 'Delete');
    expect(doc(view)).toBe('abcd\nx');
    expect(view.hasColumnRect()).toBe(true);
  });
});

// ---- 流式查看面（TextView）----

interface StreamFixture {
  view: TextView;
  inner: {
    scroller: HTMLDivElement; bar: HTMLDivElement; charW: number; totalLines: number;
    lines: Map<number, string>; dispLines: number[] | null;
    render: () => void; onMouseDown: (event: MouseEvent) => void;
    fetchLines: (path: string, from: number, to: number, encoding: string) => Promise<Array<{ no: number; text: string }>>;
    rectSel: { lineA: number; colA: number; lineB: number; colB: number } | null;
    rectDragging: boolean; rectDragCleanup: (() => void) | null;
  };
  mouse: (type: string, line: number, col: number, altKey?: boolean) => MouseEvent;
}

function fixture(cached: Array<[number, string]> = [[1, 'abcdef'], [2, 'xy'], [3, '123456']]): StreamFixture {
  const view = new TextView(document.createElement('div'), 'large.log', {
    onStatus: () => {}, onScrollPersist: () => {}, onBookmarksChange: () => {}, restoreScroll: 0,
  });
  const inner = view as unknown as StreamFixture['inner'];
  inner.scroller = document.createElement('div');
  inner.bar = document.createElement('div');
  inner.charW = 10;
  inner.totalLines = 10000;
  inner.lines = new Map(cached);
  inner.dispLines = null;
  inner.render = vi.fn(); // jsdom 无布局：仅隔离绘制，指针 / 视觉列 / 复制仍走真实链路
  vi.spyOn(inner.scroller, 'getBoundingClientRect').mockReturnValue({ top: 0, bottom: 100, left: 0 } as DOMRect);
  const mouse = (type: string, line: number, col: number, altKey = true): MouseEvent => new MouseEvent(type, {
    clientX: 62 + col * 10 + 2, clientY: (line - 1) * LINE_HEIGHT + 2, button: 0, altKey,
  });
  return { view, inner, mouse };
}

const drag = (fx: StreamFixture, from: [number, number], to: [number, number]): void => {
  fx.inner.onMouseDown(fx.mouse('mousedown', from[0], from[1]));
  document.dispatchEvent(fx.mouse('mousemove', to[0], to[1]));
  document.dispatchEvent(fx.mouse('mouseup', to[0], to[1]));
};

describe('流式查看面的矩形选区', () => {
  it('关闭行号后矩形列位不再多减一个行号栏宽度', () => {
    const fx = fixture();
    // 同一个横坐标：行号栏宽 46px（10px 一格 ≈ 4.6 格），关行号后对应的列应比开着时靠右
    const down = (x: number): number => {
      fx.inner.onMouseDown(new MouseEvent('mousedown', { clientX: x, clientY: 2, button: 0, altKey: true }));
      const col = fx.inner.rectSel!.colA;
      document.dispatchEvent(new MouseEvent('mouseup'));
      return col;
    };
    fx.view.setLineNumbersVisible(true);
    expect(down(62 + 5 * 10)).toBe(5);
    fx.view.setLineNumbersVisible(false);
    expect(down(62 + 5 * 10)).toBe(9);
    fx.view.destroy();
  });

  it('复制矩形：批中间未缓存的行逐行回源补读，不再按空串补空格', async () => {
    const fx = fixture([[1, 'abcdef'], [3, '123456']]);
    const fetched: Array<[number, number]> = [];
    vi.spyOn(fx.inner, 'fetchLines').mockImplementation(async (_path, from, to) => {
      fetched.push([from, to]);
      return from <= 2 && to >= 2 ? [{ no: 2, text: 'xy' }] : [];
    });
    drag(fx, [1, 1], [3, 5]);
    expect(await fx.view.rectCopyText()).toBe('bcdef\ny    \n23456');
    expect(fetched).toEqual([[2, 3]]);
    fx.view.destroy();
  });

  it('复制矩形：折叠态下只取显示出来的行', async () => {
    const fx = fixture([[1, 'abcdef'], [2, 'hidden'], [3, 'shown']]);
    fx.inner.dispLines = [1, 3];
    drag(fx, [1, 1], [3, 4]);
    // 右缘含终点所在格：窗口 [1, 5)
    expect(await fx.view.rectCopyText()).toBe('bcde\nhown');
    fx.view.destroy();
  });

  it('复制矩形：切片以 Tab 起始时按它的实际停驻位补齐', async () => {
    const fx = fixture([[1, '\ta'], [2, 'bbbb']]);
    drag(fx, [1, 2], [2, 5]);
    // 窗口 [2,6)：第 1 行的 Tab 占 [0,4)，窗口起点落在它内部——切片从这个 Tab 起（与编辑面同口径），
    // Tab 在第 2 格上只占 2 格，连同 a 共 3 格，补 1 空格；第 2 行 bb 后补 2 空格
    expect(await fx.view.rectCopyText()).toBe('\ta \nbb  ');
    fx.view.destroy();
  });

  it('行尾之外的虚拟格在行内容里补出高亮', () => {
    expect(renderLineHtml('ab', undefined, undefined, false, [{ from: 2, to: 2 }], undefined, 3)).toBe('ab<span class="tv-rect tv-virtual">   </span>');
    expect(renderLineHtml('abcd', undefined, undefined, false, [{ from: 1, to: 4 }], undefined, 2)).toBe('a<span class="tv-rect">bcd</span><span class="tv-rect tv-virtual">  </span>');
    expect(renderLineHtml('abcd', undefined, undefined, false, [{ from: 1, to: 3 }])).toBe('a<span class="tv-rect">bc</span>d');
  });

  it('视图销毁时解除拖拽挂在 document / window 上的监听', () => {
    const fx = fixture();
    fx.inner.onMouseDown(fx.mouse('mousedown', 1, 1));
    document.dispatchEvent(fx.mouse('mousemove', 2, 3));
    expect(fx.inner.rectDragCleanup).not.toBeNull();
    const removed: string[] = [];
    const docRemove = vi.spyOn(document, 'removeEventListener');
    const winRemove = vi.spyOn(window, 'removeEventListener');
    fx.view.destroy();
    for (const call of [...docRemove.mock.calls, ...winRemove.mock.calls]) removed.push(call[0] as string);
    expect(removed).toEqual(expect.arrayContaining(['mousemove', 'mouseup', 'blur', 'pointercancel']));
    expect(fx.inner.rectDragCleanup).toBeNull();
    // 收尾之后的移动不再改选区，也不再抛错
    document.dispatchEvent(fx.mouse('mousemove', 1, 1));
    expect(fx.view.rectSize).toEqual({ lines: 2, cols: 3 });
  });

  it('窗口失焦或指针被取消：拖拽半途收尾，已框出的选区保留', () => {
    const fx = fixture();
    fx.inner.onMouseDown(fx.mouse('mousedown', 1, 1));
    document.dispatchEvent(fx.mouse('mousemove', 3, 5));
    window.dispatchEvent(new Event('blur'));
    expect(fx.view.hasRectSelection()).toBe(true);
    expect(fx.inner.rectDragging).toBe(false);
    expect(fx.inner.rectDragCleanup).toBeNull();
    document.dispatchEvent(fx.mouse('mousemove', 1, 1));
    expect(fx.view.rectSize).toEqual({ lines: 3, cols: 5 });
    fx.view.destroy();
  });
});

describe('首帧行定位（initialLine）', () => {
  /** 每行 10 个字符、20px 高：第 n 行的块顶 = (n - 1) × 20；文档顶在屏幕纵坐标 100。 */
  const geometry = (): void => {
    vi.spyOn(EditorView.prototype, 'lineBlockAt').mockImplementation(function (this: EditorView, pos) {
      const index = Math.floor(pos / 10);
      // lineBlockAt 的替身只造得出 BlockInfo 的几何字段：经 unknown 送进真实的返回类型槽
      return { from: index * 10, to: index * 10 + 10, height: 20, top: index * 20, bottom: index * 20 + 20, type: 1, blockWidget: null } as unknown as ReturnType<EditorView['lineBlockAt']>;
    });
    vi.spyOn(EditorView.prototype, 'documentTop', 'get').mockReturnValue(100);
  };

  it('把目标行滚到视口顶，与编辑器构造同一次任务完成（onReady 之前已落位），优先于缓冲携带的位置', async () => {
    geometry();
    const buffer = { state: snapshotEditorBufferState(EditorState.create({ doc: Array.from({ length: 30 }, (_, index) => `line-${String(index).padStart(4, '0')}`).join('\n'), extensions: [history()] })), dirty: false, scrollTop: 777 } as EditorBuffer;
    const { view, scrollTopAtReady } = await makeView('', { buffer, initialLine: 5 });
    expect(scrollTopAtReady).toBe(4 * 20 + 100);
    expect(view.view.scrollDOM.scrollTop).toBe(180);
  });

  it('行号越界或缺省时沿用缓冲携带的位置', async () => {
    geometry();
    const buffer = { state: snapshotEditorBufferState(EditorState.create({ doc: 'a\nb\nc', extensions: [history()] })), dirty: false, scrollTop: 777 } as EditorBuffer;
    const beyond = await makeView('', { buffer, initialLine: 99 });
    expect(beyond.scrollTopAtReady).toBe(777);
    beyond.view.destroy();
    const plain = await makeView('', { buffer });
    expect(plain.scrollTopAtReady).toBe(777);
  });

  it('只滚动、不改光标与文档', async () => {
    geometry();
    const text = 'abcdefghij\nklmnopqrst\nuvwxyz0123';
    const buffer = { state: snapshotEditorBufferState(EditorState.create({ doc: text, extensions: [history()] })), dirty: false, scrollTop: 0 } as EditorBuffer;
    const { view } = await makeView('', { buffer, initialLine: 3 });
    expect(view.view.state.selection.main.head).toBe(0);
    expect(doc(view)).toBe(text);
  });
});

// ---- 评审回归：可见性按文档位置、单行列会话放行默认删除、组字对账结束后不重放 ----
describe('列模式补充回归', () => {
  it('虚拟列装饰：可见性按文档位置判定，长文档里远于首屏的行也能补出占位', () => {
    const state = EditorState.create({ doc: Array.from({ length: 300 }, (_, i) => `line ${i + 1}`).join('\n') });
    const rows = [150, 151, 152, 153, 154, 155];
    expect(visibleRectRows(state.doc, rows, [{ from: 0, to: state.doc.length }]).map(r => r.n)).toEqual(rows);
    const middle = visibleRectRows(state.doc, rows, [{ from: state.doc.line(152).from, to: state.doc.line(153).to }]);
    expect(middle.map(r => r.n)).toEqual([152, 153]);
    expect(visibleRectRows(state.doc, rows, [{ from: 0, to: state.doc.line(20).to }])).toEqual([]);
    expect(visibleRectRows(state.doc, [0, 999], [{ from: 0, to: state.doc.length }])).toEqual([]);
  });

  it('只剩一行的零宽列会话：退格放行默认删除，列会话随之结束', async () => {
    const { view } = await makeView('abcd\nx');
    view.applyColumnRectForTest({ fromLine: 1, toLine: 1, colStart: 2, colEnd: 2 });
    key(view, 'Backspace');
    expect(doc(view)).toBe('acd\nx');
    expect(view.hasColumnRect()).toBe(false);
  });

  it('组字对账完成后，主行紧接着的删除不会被快照重放回退', async () => {
    const { view } = await makeView('abcd\nx\n中文行');
    view.applyColumnRectForTest({ fromLine: 1, toLine: 3, colStart: 2, colEnd: 2 });
    compose(view, 'compositionstart');
    composeCommit(view, { from: 2, to: 2, insert: '你好' });
    compose(view, 'compositionend');
    await settled();
    expect(lines(view)).toEqual(['ab你好cd', 'x 你好', '中你好文行']);
    view.view.dispatch({ changes: { from: 4, to: 5 }, userEvent: 'delete.character.forward' });
    await settled();
    expect(lines(view)).toEqual(['ab你好d', 'x 你好', '中你好文行']);
  });
});
