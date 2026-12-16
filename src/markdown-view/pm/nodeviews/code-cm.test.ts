// @vitest-environment jsdom
// 代码块 CM 子实例的输入法隔离：CJK 组字期间不向宿主 PM 逐字母上行文本替换事务，
// compositionend（含保护窗口）后一次性提交整组；组字期间上下方向键选词不跳出代码块。
// 驱动方式与仓库既有组字用例同口径：contentDOM 上派发 CompositionEvent，CM 事务带 input.type.compose。
import { required } from '../../../../tests/required';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EditorView as CodeMirrorView } from '@codemirror/view';
import { mountCodeEditor, type CodeEditorHooks, type CodeEditorUpdate } from './code-cm';
import { javascript } from '@codemirror/lang-javascript';
// jsdom 没有 Range 几何：CM 的 scrollIntoView 需要这些接口存在（与 ac-018-code-nodeview 同口径）
Range.prototype.getClientRects = () => [] as unknown as DOMRectList;
Range.prototype.getBoundingClientRect = () => new DOMRect() as DOMRect;

const handles: { destroy(): void }[] = [];
afterEach(() => {
  handles.splice(0).forEach(handle => { handle.destroy(); });
  document.body.replaceChildren();
  vi.useRealTimers();
});

function fixture(code = 'const a = 1;') {
  const host = document.createElement('div');
  document.body.append(host);
  const updates: CodeEditorUpdate[] = [];
  const hooks: CodeEditorHooks = {
    onUserUpdate: update => updates.push(update),
    onEscape: vi.fn(() => true),
    onExit: vi.fn(() => true),
    onEmptyBackspace: vi.fn(() => true),
    onSelectedDelete: vi.fn(() => false),
  };
  const handle = mountCodeEditor(host, code, hooks);
  handle.setEditable(true);
  handles.push(handle);
  const cm = required(CodeMirrorView.findFromDOM(host.querySelector('.cm-content') as HTMLElement));
  return { host, updates, hooks, handle, cm };
}

function compose(cm: CodeMirrorView, from: number, to: number, insert: string): void {
  cm.dispatch({ changes: { from, to, insert }, userEvent: 'input.type.compose', scrollIntoView: true });
}

function key(cm: CodeMirrorView, key: string, extra: KeyboardEventInit = {}): void {
  cm.contentDOM.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...extra }));
}

describe('代码块 CM 子实例：输入法组字隔离', () => {
  it('组字期间不逐字母上行；compositionend 后恰好一次上行整组变更', () => {
    vi.useFakeTimers();
    // 文档 'let x = ;'：分号在下标 8，组字插入点为 8
    const { cm, updates, hooks } = fixture('let x = ;');
    cm.focus();
    handleSelection(cm, 8);
    cm.contentDOM.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
    expect(cm.compositionStarted).toBe(true);
    // 输入法逐字母推进（拼音 → 候选 → 上屏）：CM 文档每次都在变
    compose(cm, 8, 8, 'n');        // let x = n;
    compose(cm, 9, 9, 'i');        // let x = ni;
    compose(cm, 8, 10, '你好');     // let x = 你好;
    expect(updates.filter(update => update.docChanged)).toEqual([]);
    expect(hooks.onEscape).not.toHaveBeenCalled();

    cm.contentDOM.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }));
    // 保护窗口内（CM 自己的 flush 微任务之后、守卫 finish 之前）再来一次变更也归入同一组
    compose(cm, 9, 10, '好呀');    // let x = 你好呀;
    expect(updates.filter(update => update.docChanged)).toEqual([]);

    vi.runAllTimers();
    const docUpdates = updates.filter(update => update.docChanged);
    expect(docUpdates).toHaveLength(1);
    // 整组相对组字起点文档：在 8 处插入「你好呀」
    expect(docUpdates[0].changes).toEqual([{ fromA: 8, toA: 8, fromB: 8, toB: 11, inserted: '你好呀' }]);
    expect(handleDoc(cm)).toBe('let x = 你好呀;');
  });

  it('组字期间按上 / 下方向键（候选窗选词）不触发跳出代码块；组字结束后恢复', () => {
    vi.useFakeTimers();
    const { cm, hooks } = fixture('a\nb');
    cm.focus();
    handleSelection(cm, 0); // 块首：平时 ArrowUp 会请求跳出
    key(cm, 'ArrowUp');
    expect(hooks.onEscape).toHaveBeenCalledTimes(1);
    expect(hooks.onEscape).toHaveBeenLastCalledWith(-1);

    cm.contentDOM.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
    handleSelection(cm, 0);
    key(cm, 'ArrowUp');
    key(cm, 'ArrowDown');
    expect(hooks.onEscape).toHaveBeenCalledTimes(1);
    expect(cm.state.selection.main.from).toBe(0);

    cm.contentDOM.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }));
    vi.runAllTimers();
    handleSelection(cm, 0);
    // CM 自身会吞掉 compositionend 之后的第一枚 keydown（部分输入法会在组字结束瞬间补发一记杂散按键；
    // 纯 CM、无守卫同样如此）——这不是守卫造成的，第二枚起恢复正常
    key(cm, 'ArrowUp');
    key(cm, 'ArrowUp');
    expect(hooks.onEscape).toHaveBeenCalledTimes(2);
  });

  it('isBoundaryKey 在组字期间为 false（外层 PM 不会借方向键把选区移出代码块）', () => {
    vi.useFakeTimers();
    const { cm, handle } = fixture('ab');
    cm.focus();
    handleSelection(cm, 0);
    const up = new KeyboardEvent('keydown', { key: 'ArrowUp' });
    expect(handle.isBoundaryKey(up)).toBe(true);
    cm.contentDOM.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
    expect(handle.isBoundaryKey(new KeyboardEvent('keydown', { key: 'ArrowUp' }))).toBe(false);
    expect(handle.isBoundaryKey(new KeyboardEvent('keydown', { key: 'ArrowDown' }))).toBe(false);
    cm.contentDOM.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }));
    vi.runAllTimers();
    expect(handle.isBoundaryKey(new KeyboardEvent('keydown', { key: 'ArrowUp' }))).toBe(true);
  });

  it('整块选中时 Backspace / Delete 先交给宿主删整块：宿主处理后 CM 文档不动；宿主不处理时按默认删除', () => {
    const { cm, hooks } = fixture('abc');
    cm.focus();
    cm.dispatch({ selection: { anchor: 0, head: 3 } });
    vi.mocked(hooks.onSelectedDelete).mockReturnValue(true);
    key(cm, 'Backspace');
    expect(hooks.onSelectedDelete).toHaveBeenCalledTimes(1);
    expect(handleDoc(cm)).toBe('abc');
    key(cm, 'Delete');
    expect(hooks.onSelectedDelete).toHaveBeenCalledTimes(2);
    expect(handleDoc(cm)).toBe('abc');
    vi.mocked(hooks.onSelectedDelete).mockReturnValue(false);
    key(cm, 'Backspace');
    expect(handleDoc(cm)).toBe('');
  });

  it('末行行中按 ↓ / 首行行中按 ↑：光标先贴到行尾 / 行首，不请求跳出；贴着行尾 / 行首再按才跳出', () => {
    const { cm, hooks, handle } = fixture('abc');
    cm.focus();
    handleSelection(cm, 1);
    expect(handle.isBoundaryKey(new KeyboardEvent('keydown', { key: 'ArrowDown' }))).toBe(false);
    expect(handle.isBoundaryKey(new KeyboardEvent('keydown', { key: 'ArrowUp' }))).toBe(false);
    key(cm, 'ArrowDown'); // CM 默认：末行再往下 → 行尾，不请求跳出
    expect(hooks.onEscape).not.toHaveBeenCalled();
    expect(cm.state.selection.main.head).toBe(3);
    expect(handle.isBoundaryKey(new KeyboardEvent('keydown', { key: 'ArrowDown' }))).toBe(true);
    key(cm, 'ArrowDown');
    expect(hooks.onEscape).toHaveBeenLastCalledWith(1);
    key(cm, 'ArrowUp'); // CM 默认：首行再往上 → 行首，不请求跳出
    expect(hooks.onEscape).toHaveBeenCalledTimes(1);
    expect(cm.state.selection.main.head).toBe(0);
    expect(handle.isBoundaryKey(new KeyboardEvent('keydown', { key: 'ArrowUp' }))).toBe(true);
    key(cm, 'ArrowUp');
    expect(hooks.onEscape).toHaveBeenLastCalledWith(-1);
  });

  it('非组字的普通编辑照旧逐次上行（不受影响）', () => {
    const { cm, updates } = fixture('ab');
    cm.focus();
    cm.dispatch({ changes: { from: 1, insert: 'c' }, userEvent: 'input.type' });
    const docUpdates = updates.filter(update => update.docChanged);
    expect(docUpdates).toHaveLength(1);
    expect(docUpdates[0].changes).toEqual([{ fromA: 1, toA: 1, fromB: 1, toB: 2, inserted: 'c' }]);
  });
});

describe('代码块 CM 子实例：代码内回车、空块退格与跳出的单一路径', () => {
  it('Enter 始终在代码内换行：末尾连按两次留下空行、行首回车在上方插入空行，从不触发跳出', () => {
    const { cm, hooks, handle } = fixture('ab');
    handle.setEditable(true);
    handleSelection(cm, 2);
    key(cm, 'Enter');
    key(cm, 'Enter');
    expect(handleDoc(cm)).toBe('ab\n\n');
    handleSelection(cm, 0);
    key(cm, 'Enter');
    expect(handleDoc(cm)).toBe('\nab\n\n');
    expect(hooks.onExit).not.toHaveBeenCalled();
  });

  it('空代码块内 Backspace：空选区、非组字期才请求宿主删块；宿主拒绝时放行默认删除（文档本就为空，什么都不发生）', () => {
    const { cm, hooks, handle } = fixture('');
    handle.setEditable(true);
    key(cm, 'Backspace');
    expect(hooks.onEmptyBackspace).toHaveBeenCalledOnce();
    expect(handleDoc(cm)).toBe('');
    vi.mocked(hooks.onEmptyBackspace).mockReturnValue(false);
    key(cm, 'Backspace');
    expect(hooks.onEmptyBackspace).toHaveBeenCalledTimes(2);
    expect(handleDoc(cm)).toBe('');
    // 有内容或有选区：不是「空块退格」，交给默认删除
    const typed = fixture('ab');
    typed.handle.setEditable(true);
    handleSelection(typed.cm, 2);
    key(typed.cm, 'Backspace');
    expect(typed.hooks.onEmptyBackspace).not.toHaveBeenCalled();
    expect(handleDoc(typed.cm)).toBe('a');
    // 组字期间：方向键与退格归输入法，不请求删块
    typed.cm.contentDOM.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
    typed.cm.dispatch({ changes: { from: 0, to: 1, insert: '' }, userEvent: 'input.type.compose' });
    key(typed.cm, 'Backspace');
    expect(typed.hooks.onEmptyBackspace).not.toHaveBeenCalled();
  });

  it('Mod+Enter 只经 onExit 一条路径：子实例处理掉这次按键，代码不动', () => {
    const { cm, hooks, handle } = fixture('ab');
    handle.setEditable(true);
    const exit = new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true, cancelable: true });
    cm.contentDOM.dispatchEvent(exit);
    expect(hooks.onExit).toHaveBeenCalledOnce();
    expect(exit.defaultPrevented).toBe(true);
    expect(handleDoc(cm)).toBe('ab');
  });
});

function handleSelection(cm: CodeMirrorView, pos: number): void {
  cm.dispatch({ selection: { anchor: pos }, userEvent: 'select' });
}

describe('代码块 CM 子实例：着色走 classHighlighter（.tok-*），不用 CM 默认配色', () => {
  it('挂上语言包后输出 tok-* 类名（与正文编辑器、预览三态同源），没有 defaultHighlightStyle 的生成类；表面色绑定 --md-code-* 令牌', () => {
    const { cm, handle } = fixture('const a = "x"; // note');
    handle.setLanguage([javascript()]);
    const classes = [...cm.contentDOM.querySelectorAll('span[class]')].flatMap(span => [...span.classList]);
    expect(classes).toContain('tok-keyword');
    expect(classes).toContain('tok-string');
    expect(classes).toContain('tok-comment');
    expect(classes.some(name => name.startsWith('ͼ'))).toBe(false);
    const sheets = [...cm.dom.ownerDocument.querySelectorAll('style')].map(style => style.textContent ?? '').join('\n');
    expect(sheets).toContain('var(--md-code-fg)');
    expect(sheets).toContain('var(--selection)');
  });
});
function handleDoc(cm: CodeMirrorView): string { return cm.state.doc.toString(); }
