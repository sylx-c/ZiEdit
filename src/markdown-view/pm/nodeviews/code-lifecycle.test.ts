// @vitest-environment jsdom
// 代码块的完整编辑生命周期：语言自动补全、文末 / 文首逃逸、三途径删除与单步撤销。
// 真实 PM 视图 + 代码块 NodeView 插件；CM 子实例以替身句柄替代（子实例自身的键位在 code-cm.test.ts 另测）。
import { required } from '../../../../tests/required';
import { afterEach, describe, expect, it, vi, type Mock } from 'vitest';
import { history, undo, undoDepth } from 'prosemirror-history';
import { EditorState, NodeSelection, TextSelection } from 'prosemirror-state';
import { EditorView } from 'prosemirror-view';
import type { Node as ProseMirrorNode } from 'prosemirror-model';
import { markdownSchema as schema } from '../schema';
import { codeBlockPlugin, deleteCodeBlockAt, exitCodeBlockBelow, CodeBlockNodeView, type CodeNodeViewOptions } from './code';
import type { CodeEditorHandle, CodeEditorHooks } from './code-cm';

const p = (text = '') => schema.node('paragraph', null, text ? schema.text(text) : undefined);
const code = (text = '', lang = '') => schema.node('code_block', { lang, fence: '`', fenceLength: 3 }, text ? schema.text(text) : undefined);
const hr = () => schema.node('horizontal_rule');
const flush = async (): Promise<void> => { for (let i = 0; i < 6; i++) await Promise.resolve(); };
// jsdom 没有 Range 几何：PM 的指针处理需要这些接口存在
Range.prototype.getClientRects = () => [] as unknown as DOMRectList;
Range.prototype.getBoundingClientRect = () => new DOMRect() as DOMRect;

/** 替身子实例：记录宿主交给它的选区 / 焦点，文本按最小差异同步。 */
interface FakeHandle extends CodeEditorHandle {
  text: string;
  focus: Mock<(point?: { x: number; y: number }) => void>;
}
function fakeHandle(text: string): FakeHandle {
  const handle: FakeHandle = {
    text,
    focus: vi.fn<(point?: { x: number; y: number }) => void>(),
    setSelection: vi.fn(),
    applyChanges: vi.fn((changes: ReadonlyArray<{ from: number; to: number; insert: string }>) => {
      for (const change of changes) handle.text = handle.text.slice(0, change.from) + change.insert + handle.text.slice(change.to);
    }),
    setEditable: vi.fn(), setLanguage: vi.fn(), isBoundaryKey: vi.fn(() => false), destroy: vi.fn(),
    docText: () => handle.text,
  };
  return handle;
}

const mounted: EditorView[] = [];
afterEach(() => {
  mounted.splice(0).forEach(view => { view.destroy(); });
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

function mount(blocks: ProseMirrorNode | ProseMirrorNode[], options: { editable?: boolean } & CodeNodeViewOptions = {}) {
  const host = document.createElement('div');
  document.body.append(host);
  const hooks: CodeEditorHooks[] = [];
  const handles: FakeHandle[] = [];
  const mountEditor = (_editorHost: HTMLElement, text: string, editorHooks: CodeEditorHooks): CodeEditorHandle => {
    hooks.push(editorHooks);
    const handle = fakeHandle(text);
    handles.push(handle);
    return handle;
  };
  const view = new EditorView(host, {
    state: EditorState.create({ schema, doc: Array.isArray(blocks) ? schema.node('doc', null, blocks) : blocks.type === schema.nodes.doc ? blocks : schema.node('doc', null, [blocks]), plugins: [history(), codeBlockPlugin({ mountEditor, loadLanguage: async () => [], ...options })] }),
    editable: () => options.editable !== false,
  });
  mounted.push(view);
  /** 第 index 个代码块的文档位置。 */
  const codePos = (index = 0): number => {
    let at = 0, seen = 0;
    for (let i = 0; i < view.state.doc.childCount; i++) {
      if (view.state.doc.child(i).type === schema.nodes.code_block) { if (seen === index) return at; seen++; }
      at += view.state.doc.child(i).nodeSize;
    }
    return -1;
  };
  const nodeDom = (index = 0): HTMLElement => view.nodeDOM(codePos(index)) as HTMLElement;
  const languageInput = (index = 0): HTMLInputElement => nodeDom(index).querySelector('.md-code-language') as HTMLInputElement;
  const menu = (index = 0): HTMLElement => nodeDom(index).querySelector('.md-code-lang-menu') as HTMLElement;
  /** 候选行：展示名:规范名。 */
  const candidates = (index = 0): string[] => [...menu(index).querySelectorAll('[role="option"]')]
    .map(option => `${required(option.querySelector('.md-code-lang-option-label')).textContent}:${required(option.querySelector('.md-code-lang-option-id')).textContent}`);
  const activeOption = (index = 0): string | null => menu(index).querySelector('[role="option"].is-active')?.querySelector('.md-code-lang-option-id')?.textContent ?? null;
  /** 用户点击代码卡片：按需挂上子实例（真实路径是动态 import，这里落到替身）。 */
  const loadEditor = async (index = 0): Promise<void> => {
    required(nodeDom(index).querySelector('.md-code-editor-host')).dispatchEvent(new MouseEvent('mousedown', { bubbles: true, clientX: 3, clientY: 4 }));
    await flush();
  };
  const keyOn = (input: HTMLElement, key: string, flags: KeyboardEventInit = {}): KeyboardEvent => {
    const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...flags });
    input.dispatchEvent(event);
    return event;
  };
  const type = (input: HTMLInputElement, text: string): void => {
    input.value = text;
    input.dispatchEvent(new Event('input', { bubbles: true }));
  };
  return { view, host, hooks, handles, codePos, nodeDom, languageInput, menu, candidates, activeOption, loadEditor, keyOn, type };
}

const blockTypes = (view: EditorView): string[] => Array.from({ length: view.state.doc.childCount }, (_, index) => view.state.doc.child(index).type.name);
const caretBlock = (view: EditorView): { type: string; offset: number } => ({ type: view.state.selection.$head.parent.type.name, offset: view.state.selection.$head.parentOffset });
/** PM 把 NodeView 实例挂在 desc.spec 上（CustomNodeViewDesc）：取第 index 个代码块的实例。 */
function nodeViewOf(view: EditorView, index = 0): CodeBlockNodeView {
  return (view as unknown as { docView: { children: Array<{ spec?: unknown }> } }).docView.children
    .map(child => child.spec).filter((item): item is CodeBlockNodeView => item instanceof CodeBlockNodeView)[index];
}

describe('语言自动补全下拉', () => {
  it('聚焦语言框即按目录给出候选；键入前缀实时过滤并按匹配优先级排序；上下方向键循环移动高亮项', () => {
    const { languageInput, menu, candidates, activeOption, keyOn, type } = mount(code('x', 'js'));
    expect(menu().hidden).toBe(true);
    languageInput().dispatchEvent(new FocusEvent('focus'));
    expect(menu().hidden).toBe(false);
    expect(languageInput().getAttribute('aria-expanded')).toBe('true');
    expect(languageInput().getAttribute('role')).toBe('combobox');
    expect(languageInput().getAttribute('aria-controls')).toBe(menu().id);
    expect(menu().getAttribute('role')).toBe('listbox');
    // 当前值 js 的匹配排在最前；清空后常见语言排在前面
    expect(candidates()[0]).toBe('JavaScript:javascript');
    expect(activeOption()).toBe('javascript');
    type(languageInput(), '');
    expect(candidates().length).toBe(12);
    expect(candidates()[0]).toBe('Bash / Shell:bash'); // 常见语言按名称序
    type(languageInput(), 'py');
    expect(candidates()[0]).toBe('Python:python');
    type(languageInput(), 'yml');
    expect(candidates()[0]).toBe('YAML:yaml');
    // 精确命中排在子串命中之前
    type(languageInput(), 'c');
    const ranked = candidates();
    expect(ranked[0]).toBe('C / C++:cpp');
    keyOn(languageInput(), 'ArrowDown');
    expect(activeOption()).toBe(ranked[1].split(':')[1]);
    keyOn(languageInput(), 'ArrowUp');
    keyOn(languageInput(), 'ArrowUp');
    expect(activeOption()).toBe(ranked[ranked.length - 1].split(':')[1]); // 从首项向上翻到末项
    expect(languageInput().getAttribute('aria-activedescendant')).toBe(required(menu().querySelector('[role="option"].is-active')).id);
  });

  it('Enter / Tab 确认高亮项：写入规范语言名、下拉收起、焦点交回代码编辑区', async () => {
    const { view, languageInput, menu, keyOn, type, handles, codePos } = mount(code('print(1)', ''));
    languageInput().dispatchEvent(new FocusEvent('focus'));
    type(languageInput(), 'py');
    expect(keyOn(languageInput(), 'Enter').defaultPrevented).toBe(true);
    expect(required(view.state.doc.nodeAt(codePos())).attrs.lang).toBe('python');
    expect(menu().hidden).toBe(true);
    expect(languageInput().value).toBe('python');
    expect(languageInput().getAttribute('aria-expanded')).toBe('false');
    expect(required(view.state.doc.nodeAt(codePos())).textContent).toBe('print(1)');
    // 子实例按需挂上并拿到焦点
    await flush();
    expect(handles.length).toBe(1);
    expect(handles[0].focus).toHaveBeenCalled();
    // 再改一次：Tab 确认，别名归一
    languageInput().dispatchEvent(new FocusEvent('focus'));
    type(languageInput(), 'yml');
    keyOn(languageInput(), 'Tab');
    expect(required(view.state.doc.nodeAt(codePos())).attrs.lang).toBe('yaml');
    expect(menu().hidden).toBe(true);
  });

  it('无匹配时 Enter 原样提交自定义语言名；清空后 Enter 回到纯文本；Esc 恢复原值并收起', () => {
    const { view, languageInput, menu, keyOn, type, codePos } = mount(code('x', 'bash'));
    languageInput().dispatchEvent(new FocusEvent('focus'));
    type(languageInput(), 'mydsl');
    expect(menu().hidden).toBe(false);
    expect(menu().querySelector('.md-code-lang-hint')?.textContent).toBeTruthy();
    expect(menu().querySelectorAll('[role="option"]').length).toBe(0);
    keyOn(languageInput(), 'Enter');
    expect(required(view.state.doc.nodeAt(codePos())).attrs.lang).toBe('mydsl');
    expect(menu().hidden).toBe(true);
    languageInput().dispatchEvent(new FocusEvent('focus'));
    type(languageInput(), '');
    keyOn(languageInput(), 'Enter');
    expect(required(view.state.doc.nodeAt(codePos())).attrs.lang).toBe('');
    languageInput().dispatchEvent(new FocusEvent('focus'));
    type(languageInput(), 'rust');
    expect(keyOn(languageInput(), 'Escape').defaultPrevented).toBe(true);
    expect(required(view.state.doc.nodeAt(codePos())).attrs.lang).toBe('');
    expect(languageInput().value).toBe('');
    expect(menu().hidden).toBe(true);
  });

  it('输入法组字期间不拦截方向键与回车：下拉照旧开着、不提交、不关闭', () => {
    const { view, languageInput, menu, keyOn, type, activeOption, codePos } = mount(code('x', ''));
    languageInput().dispatchEvent(new FocusEvent('focus'));
    type(languageInput(), 'p');
    const before = activeOption();
    for (const key of ['ArrowDown', 'Enter', 'Escape', 'Tab']) {
      expect(keyOn(languageInput(), key, { isComposing: true }).defaultPrevented).toBe(false);
    }
    // 部分WebView 组字期只报 keyCode 229、不置 isComposing：同样不拦截
    for (const key of ['Enter', 'Escape']) {
      expect(keyOn(languageInput(), key, { keyCode: 229 }).defaultPrevented).toBe(false);
    }
    expect(menu().hidden).toBe(false);
    expect(activeOption()).toBe(before);
    expect(required(view.state.doc.nodeAt(codePos())).attrs.lang).toBe('');
  });

  it('鼠标：候选行上按下不夺走焦点，点击即提交', () => {
    const { view, languageInput, menu, codePos } = mount(code('x', ''));
    languageInput().dispatchEvent(new FocusEvent('focus'));
    const target = menu().querySelectorAll<HTMLElement>('[role="option"]')[2];
    const down = new MouseEvent('mousedown', { bubbles: true, cancelable: true });
    target.dispatchEvent(down);
    expect(down.defaultPrevented).toBe(true);
    target.click();
    expect(required(view.state.doc.nodeAt(codePos())).attrs.lang).toBe(required(target.querySelector('.md-code-lang-option-id')).textContent);
    expect(menu().hidden).toBe(true);
  });

  it('只读预览永不打开下拉（聚焦也不开）；可编辑态失焦即收起', () => {
    const { view, languageInput, menu, type, keyOn, handles, codePos } = mount(code('x', 'js'), { editable: false });
    languageInput().dispatchEvent(new FocusEvent('focus'));
    type(languageInput(), 'py');
    expect(menu().hidden).toBe(true);
    expect(required(view.state.doc.nodeAt(codePos())).attrs.lang).toBe('js');
    // 只读面语言框回车 / 退出键不会按需挂上子编辑器（只读是静态面）
    keyOn(languageInput(), 'Enter');
    keyOn(languageInput(), 'Escape');
    expect(handles.length).toBe(0);
    view.setProps({ editable: () => true });
    languageInput().dispatchEvent(new FocusEvent('focus'));
    expect(menu().hidden).toBe(false);
    languageInput().dispatchEvent(new FocusEvent('blur'));
    expect(menu().hidden).toBe(true);
  });
});

describe('文末 / 文首与块间逃逸', () => {
  it('文末代码块：末行 ↓ / 末位 →（onEscape(+1)）在后方补空段落并落进去（此前会被弹回代码块内部）；单步撤销', async () => {
    const { view, hooks, loadEditor, codePos } = mount(schema.node('doc', null, [p('intro'), code('a\nb', 'js')]));
    await loadEditor();
    expect(hooks[0].onEscape(1)).toBe(true);
    expect(blockTypes(view)).toEqual(['paragraph', 'code_block', 'paragraph']);
    expect(caretBlock(view)).toEqual({ type: 'paragraph', offset: 0 });
    expect(required(view.state.doc.lastChild).textContent).toBe('');
    expect(hooks.length).toBe(1); // 没有为新段落再挂子实例
    expect(undoDepth(view.state)).toBe(1);
    undo(view.state, view.dispatch);
    expect(blockTypes(view)).toEqual(['paragraph', 'code_block']);
    expect(codePos()).toBe(7);
  });

  it('文首代码块：首行 ↑（onEscape(-1)）在前方补空段落并落进去', async () => {
    const { view, hooks, loadEditor } = mount(schema.node('doc', null, [code('x', 'js'), p('after')]));
    await loadEditor();
    expect(hooks[0].onEscape(-1)).toBe(true);
    expect(blockTypes(view)).toEqual(['paragraph', 'code_block', 'paragraph']);
    expect(caretBlock(view)).toEqual({ type: 'paragraph', offset: 0 });
    expect(required(view.state.doc.firstChild).textContent).toBe('');
  });

  it('相邻块：块首 ↑ 落入前方块末尾、块尾 ↓ 落入后方块（不另起段落）；Mod+Enter 在两个代码块之间插入段落并落进去', async () => {
    const { view, hooks, loadEditor, codePos } = mount(schema.node('doc', null, [p('before'), code('x', 'js'), code('y', 'py')]));
    await loadEditor();
    expect(hooks[0].onEscape(-1)).toBe(true);
    expect(caretBlock(view)).toEqual({ type: 'paragraph', offset: 6 });
    expect(hooks[0].onEscape(1)).toBe(true);
    expect(view.state.selection.$head.parent.type.name).toBe('code_block');
    expect(view.state.selection.$head.start() - 1).toBe(codePos(1));
    expect(blockTypes(view)).toEqual(['paragraph', 'code_block', 'code_block']);
    expect(hooks[0].onExit()).toBe(true);
    expect(blockTypes(view)).toEqual(['paragraph', 'code_block', 'paragraph', 'code_block']);
    expect(caretBlock(view)).toEqual({ type: 'paragraph', offset: 0 });
  });

  it('Mod+Enter：后方紧跟空段落时直接落进去，不再多出一个空段；子实例没挂上时走外层键位也是同一条路', async () => {
    const { view, hooks, loadEditor } = mount(schema.node('doc', null, [code('x', 'js'), p('')]));
    await loadEditor();
    expect(hooks[0].onExit()).toBe(true);
    expect(blockTypes(view)).toEqual(['code_block', 'paragraph']);
    expect(caretBlock(view)).toEqual({ type: 'paragraph', offset: 0 });
    const bare = mount(schema.node('doc', null, [code('x', 'js'), p('after')]));
    bare.view.dispatch(bare.view.state.tr.setSelection(TextSelection.create(bare.view.state.doc, 2)));
    expect(exitCodeBlockBelow(bare.view, 0)).toBe(true);
    expect(blockTypes(bare.view)).toEqual(['code_block', 'paragraph', 'paragraph']);
    expect(caretBlock(bare.view)).toEqual({ type: 'paragraph', offset: 0 });
  });

  it('只读面不逃逸、不跳出', async () => {
    const { view, hooks, loadEditor } = mount(code('x', 'js'));
    await loadEditor();
    view.setProps({ editable: () => false });
    expect(hooks[0].onEscape(1)).toBe(false);
    expect(hooks[0].onEscape(-1)).toBe(false);
    expect(hooks[0].onExit()).toBe(false);
    expect(blockTypes(view)).toEqual(['code_block']);
  });
});

describe('三途径删除与单步撤销', () => {
  it('空代码块内 Backspace：整块换成空段落、光标落进去；撤销一步复原', async () => {
    const { view, hooks, loadEditor, codePos } = mount(schema.node('doc', null, [p('before'), code('', 'js'), p('after')]));
    await loadEditor();
    expect(hooks[0].onEmptyBackspace()).toBe(true);
    expect(blockTypes(view)).toEqual(['paragraph', 'paragraph', 'paragraph']);
    expect(caretBlock(view)).toEqual({ type: 'paragraph', offset: 0 });
    undo(view.state, view.dispatch);
    expect(blockTypes(view)).toEqual(['paragraph', 'code_block', 'paragraph']);
    expect(required(view.state.doc.nodeAt(codePos())).attrs.lang).toBe('js');
  });

  it('有内容的代码块：空块退格请求被拒绝（由子编辑器自己删字符）', async () => {
    const { hooks, loadEditor } = mount(code('abc', 'js'));
    await loadEditor();
    expect(hooks[0].onEmptyBackspace()).toBe(false);
  });

  it('整块选中时子编辑器转来的删除请求（onSelectedDelete）：删掉整块换成空段落、光标落进去；非整块选中时拒绝', async () => {
    const { view, hooks, loadEditor, codePos } = mount(schema.node('doc', null, [p('before'), code('abc', 'js'), p('after')]));
    await loadEditor();
    expect(hooks[0].onSelectedDelete()).toBe(false);
    expect(blockTypes(view)).toEqual(['paragraph', 'code_block', 'paragraph']);
    view.dispatch(view.state.tr.setSelection(NodeSelection.create(view.state.doc, codePos())));
    expect(hooks[0].onSelectedDelete()).toBe(true);
    expect(blockTypes(view)).toEqual(['paragraph', 'paragraph', 'paragraph']);
    expect(caretBlock(view)).toEqual({ type: 'paragraph', offset: 0 });
    undo(view.state, view.dispatch);
    expect(blockTypes(view)).toEqual(['paragraph', 'code_block', 'paragraph']);
    expect(required(view.state.doc.nodeAt(codePos())).textContent).toBe('abc');
  });

  it('整块选中（NodeSelection）后 Backspace / Delete：删掉整块（换成空段落）；文档只剩它时保留可编辑的空段落', () => {
    const { view, codePos, nodeDom } = mount(schema.node('doc', null, [p('before'), code('abc', 'js'), p('after')]));
    view.focus();
    view.dispatch(view.state.tr.setSelection(NodeSelection.create(view.state.doc, codePos())));
    expect(nodeDom().classList.contains('ProseMirror-selectednode')).toBe(true);
    expect(view.state.doc.childCount).toBe(3);
    view.dom.dispatchEvent(new KeyboardEvent('keydown', { key: 'Backspace', bubbles: true, cancelable: true }));
    expect(blockTypes(view)).toEqual(['paragraph', 'paragraph', 'paragraph']);
    expect(caretBlock(view)).toEqual({ type: 'paragraph', offset: 0 });
    undo(view.state, view.dispatch);
    expect(blockTypes(view)).toEqual(['paragraph', 'code_block', 'paragraph']);
    expect(required(view.state.doc.nodeAt(codePos())).textContent).toBe('abc');
    // 只剩一个代码块：删掉后留一个空段落，光标在里面可以接着打字
    view.dispatch(view.state.tr.delete(0, codePos()));
    view.dispatch(view.state.tr.delete(required(view.state.doc.firstChild).nodeSize, view.state.doc.content.size));
    expect(blockTypes(view)).toEqual(['code_block']);
    view.dispatch(view.state.tr.setSelection(NodeSelection.create(view.state.doc, 0)));
    view.dom.dispatchEvent(new KeyboardEvent('keydown', { key: 'Delete', bubbles: true, cancelable: true }));
    expect(blockTypes(view)).toEqual(['paragraph']);
    expect(caretBlock(view)).toEqual({ type: 'paragraph', offset: 0 });
    view.dispatch(view.state.tr.insertText('可继续输入', 1));
    expect(required(view.state.doc.firstChild).textContent).toBe('可继续输入');
  });

  it('整块选中时按下事件交给外层（stopEvent 放行 Backspace / Delete），普通按键仍由子编辑器处理；子实例挂上后 Mod+Enter 由它单独处理', async () => {
    const { view, loadEditor, nodeDom, codePos } = mount(code('abc', 'js'));
    await loadEditor();
    const instance = nodeViewOf(view);
    view.dispatch(view.state.tr.setSelection(NodeSelection.create(view.state.doc, codePos())));
    const target = required(nodeDom().querySelector('.md-code-static'));
    // stopEvent 以事件 target 判定归属：必须在真实 DOM 上派发（脱离 DOM 的合成事件 target 为 null）
    const verdict = (event: Event): boolean => {
      let result: boolean | undefined;
      target.addEventListener(event.type, e => { result = instance.stopEvent(e); }, { once: true });
      target.dispatchEvent(event);
      return required(result);
    };
    // 事件不冒泡：只问 stopEvent 的判定，不让 PM 的键位真的处理这次按键
    expect(verdict(new KeyboardEvent('keydown', { key: 'Backspace' }))).toBe(false);
    expect(verdict(new KeyboardEvent('keydown', { key: 'Delete' }))).toBe(false);
    expect(verdict(new KeyboardEvent('keydown', { key: 'a' }))).toBe(true);
    expect(verdict(new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true }))).toBe(true);
  });

  it('子实例没挂上时 Mod+Enter 交给外层（外层键位走同一条跳出路径）', () => {
    const { view, nodeDom } = mount(code('abc', 'js'));
    const instance = nodeViewOf(view);
    const target = required(nodeDom().querySelector('.md-code-static'));
    let result: boolean | undefined;
    target.addEventListener('keydown', event => { result = instance.stopEvent(event); }, { once: true });
    target.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true }));
    expect(result).toBe(false);
  });

  it('右键「删除代码块」：有内容的块也换成空段落、光标落进去；撤销一步完整复原（内容与语言）', () => {
    const { view, codePos } = mount(schema.node('doc', null, [p('before'), code('const a = 1;', 'js'), p('after')]));
    expect(deleteCodeBlockAt(view, codePos())).toBe(true);
    expect(blockTypes(view)).toEqual(['paragraph', 'paragraph', 'paragraph']);
    expect(caretBlock(view)).toEqual({ type: 'paragraph', offset: 0 });
    undo(view.state, view.dispatch);
    expect(blockTypes(view)).toEqual(['paragraph', 'code_block', 'paragraph']);
    expect(required(view.state.doc.nodeAt(codePos())).textContent).toBe('const a = 1;');
    expect(required(view.state.doc.nodeAt(codePos())).attrs.lang).toBe('js');
  });

  it('删除：紧跟空段落时直接删块、光标落进那个空段落（不留两个空段）；文档只剩它时换成空段落；只读面不删', () => {
    const only = mount(code('x', 'js'));
    expect(deleteCodeBlockAt(only.view, 0)).toBe(true);
    expect(blockTypes(only.view)).toEqual(['paragraph']);
    expect(caretBlock(only.view)).toEqual({ type: 'paragraph', offset: 0 });
    const followed = mount([p('a'), code('x', 'js'), p(''), hr()]);
    expect(deleteCodeBlockAt(followed.view, followed.codePos())).toBe(true);
    expect(blockTypes(followed.view)).toEqual(['paragraph', 'paragraph', 'horizontal_rule']);
    expect(caretBlock(followed.view)).toEqual({ type: 'paragraph', offset: 0 });
    const readonly = mount([p('a'), code('x', 'js'), p('')], { editable: false });
    expect(deleteCodeBlockAt(readonly.view, readonly.codePos())).toBe(false);
    expect(blockTypes(readonly.view)).toEqual(['paragraph', 'code_block', 'paragraph']);
  });
});

describe('右下底栏与双态切换几何', () => {
  it('语言框与候选列表在右下底栏，右上工具条只留复制与错误标', () => {
    const { nodeDom } = mount(code('x', 'js'), { editable: false, highlight: async () => [] });
    const card = nodeDom();
    const toolbar = required(card.querySelector<HTMLElement>('.md-code-toolbar'));
    const footer = required(card.querySelector<HTMLElement>('.md-code-footer'));
    // 文档流顺序：卡片（边框盒内是右上悬浮条 → 代码宿主）→ 卡片下方的右下底栏（在边框盒与横向滚动条之外）
    expect([...card.children].map(child => child.className)).toEqual(['md-code-box', 'md-code-footer']);
    expect([...required(card.firstElementChild).children].map(child => child.className)).toEqual(['md-code-toolbar', 'md-code-editor-host']);
    expect(toolbar.querySelector('.md-code-copy')).not.toBeNull();
    expect(toolbar.querySelector('.md-code-editor-error')).not.toBeNull();
    expect(toolbar.querySelector('.md-code-language')).toBeNull();
    expect(toolbar.querySelector('.md-code-lang-menu')).toBeNull();
    expect(footer.contentEditable).toBe('false');
    expect(footer.style.userSelect).toBe('none');
    expect(footer.querySelector('.md-code-lang-anchor > .md-code-language')).not.toBeNull();
    expect(footer.querySelector('.md-code-lang-anchor > .md-code-lang-menu')).not.toBeNull();
  });

  it('候选列表靠近视口底边时向上展开、高度钳制到 [96, 260]，滚动与缩放后重算；收起后清掉方向态', () => {
    const harness = mount(code('x', 'js'), { highlight: async () => [] });
    harness.view.dom.classList.add('md-pm-scroll');
    const rect = (top: number, height: number): DOMRect => new DOMRect(0, top, 320, height);
    const geometry = { viewport: rect(0, 740), anchor: rect(700, 20), menu: rect(0, 300) };
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
      if (this.classList.contains('md-pm-scroll')) return geometry.viewport;
      if (this.classList.contains('md-code-lang-anchor')) return geometry.anchor;
      if (this.classList.contains('md-code-lang-menu')) return geometry.menu;
      return rect(0, 0);
    });
    const menu = harness.menu();
    harness.languageInput().dispatchEvent(new FocusEvent('focus'));
    expect(harness.nodeDom().classList.contains('is-lang-open')).toBe(true);
    expect(menu.classList.contains('is-above')).toBe(true);
    expect(menu.style.maxHeight).toBe('260px'); // 上方 696px：钳到上限
    // 视口变矮：下方仍放不下、上方更宽裕，按新空间重算上限
    geometry.viewport = rect(0, 200);
    geometry.anchor = rect(150, 20);
    document.dispatchEvent(new Event('scroll'));
    expect(menu.classList.contains('is-above')).toBe(true);
    expect(menu.style.maxHeight).toBe('146px');
    // 挪到视口中部：下方放得下，改回向下展开
    geometry.viewport = rect(0, 740);
    geometry.anchor = rect(100, 20);
    window.dispatchEvent(new Event('resize'));
    expect(menu.classList.contains('is-above')).toBe(false);
    expect(menu.style.maxHeight).toBe('260px');
    // 极窄空间：下限 96px，不把候选列表压没
    geometry.viewport = rect(0, 100);
    geometry.anchor = rect(80, 20);
    document.dispatchEvent(new Event('scroll'));
    expect(menu.classList.contains('is-above')).toBe(true);
    expect(menu.style.maxHeight).toBe('96px');
    harness.languageInput().dispatchEvent(new FocusEvent('blur'));
    expect(menu.classList.contains('is-above')).toBe(false);
    expect(menu.style.maxHeight).toBe('');
  });

  it('双态切换保持横向滚动位置：静态 → 编辑落在原处，编辑 → 静态把位置交回去', async () => {
    let scroller: HTMLElement | undefined;
    const mountEditor = (host: HTMLElement, text: string): CodeEditorHandle => {
      const handle = fakeHandle(text);
      const element = document.createElement('div');
      element.className = 'cm-scroller';
      host.append(element);
      scroller = element;
      return handle;
    };
    const { view, nodeDom } = mount(code('const longLine = 1;', 'js'), { mountEditor, highlight: async () => [] });
    const pre = required(nodeDom().querySelector<HTMLElement>('.md-code-static'));
    pre.scrollLeft = 120;
    required(nodeDom().querySelector('.md-code-editor-host')).dispatchEvent(new MouseEvent('mousedown', { bubbles: true, clientX: 3, clientY: 4 }));
    await flush();
    expect(required(scroller).scrollLeft).toBe(120);
    // 反向：编辑态滚得更远，节点销毁后同一块重建仍停在原处（分块窗口换出再换入不跳回行首）
    required(scroller).scrollLeft = 240;
    const block = view.state.doc.child(0);
    view.destroy();
    const rebuilt = mount(block, { highlight: async () => [] });
    const rebuiltPre = required(rebuilt.nodeDom().querySelector<HTMLElement>('.md-code-static'));
    expect(rebuiltPre.scrollLeft).toBe(240);
  });
});

describe('子实例变更上行', () => {
  it('三行选区 Tab 缩进：逐行插入的两格缩进都写进正确位置（多处变更的偏移逐条对齐）', async () => {
    const { view, hooks, loadEditor, codePos } = mount(code('a\nb\nc', 'js'));
    await loadEditor();
    // CM 的 indentMore 对三行选区逐行产生一条变更；fromB/toB 是新文档坐标，依次比 fromA/toA 右移 2、4 格
    hooks[0].onUserUpdate({
      docChanged: true,
      changes: [
        { fromA: 0, toA: 0, fromB: 0, toB: 2, inserted: '  ' },
        { fromA: 2, toA: 2, fromB: 4, toB: 6, inserted: '  ' },
        { fromA: 4, toA: 4, fromB: 8, toB: 10, inserted: '  ' },
      ],
      selection: { from: 0, to: 9 },
    });
    expect(required(view.state.doc.nodeAt(codePos())).textContent).toBe('  a\n  b\n  c');
  });

  it('子实例尚未加载时 setSelection 立刻把浏览器 DOM 选区折叠进静态代码块，避免留在外层大子索引处', () => {
    const { view, nodeDom } = mount([p('before'), code('', 'js')], {
      mountEditor: () => new Promise(() => {}),
    });
    const instance = nodeViewOf(view);
    const staticCode = required(nodeDom().querySelector<HTMLElement>('.md-code-static'));
    const domSel = required(document.getSelection());
    domSel.collapse(view.dom, 0);
    instance.setSelection(0, 0, document);
    expect(domSel.anchorNode).toBe(staticCode);
    expect(domSel.anchorOffset).toBe(0);
  });
});
