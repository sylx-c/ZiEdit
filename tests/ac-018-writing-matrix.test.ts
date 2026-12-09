// @vitest-environment jsdom
// T039：US3 写作矩阵 + T038 统一 history/save 闭环。
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EditorState, TextSelection } from 'prosemirror-state';
import { EditorView } from 'prosemirror-view';
import { history, undoDepth } from 'prosemirror-history';
import { markdownSchema as schema } from '../src/markdown-view/pm/schema';
import { markdownInputPlugins } from '../src/markdown-view/pm/input-rules';
import { parseMarkdown } from '../src/markdown-view/pm/markdown-parser';
import { writeMarkdown } from '../src/markdown-view/pm/markdown-writer';
import { MarkdownKernel } from '../src/markdown-view/pm/kernel';

const source = '# 标题\n\n| A | B |\n| --- | --- |\n| 1 | 2 |\n\n```js\nconst x = 1;\n```';
const views: EditorView[] = [];
const kernels: MarkdownKernel[] = [];
afterEach(() => { views.splice(0).forEach(v => v.destroy()); kernels.splice(0).forEach(k => k.destroy()); document.body.replaceChildren(); });
function mount() {
  const host = document.createElement('div');
  document.body.append(host);
  const kernel = new MarkdownKernel({ mode: 'wysiwyg', source, doc: parseMarkdown(source), write: writeMarkdown, plugins: markdownInputPlugins() });
  kernels.push(kernel);
  const view = kernel.mount(host); views.push(view); return { kernel, view };
}
function tableStart(doc: EditorState['doc']): number { let p = 0; for (const n of doc.children) { if (n.type.name === 'table') return p; p += n.nodeSize; } return -1; }

describe('结构键位与 IME 守卫', () => {
  it('正文 Mod-1/0 可用，表格格内吞掉，Shift+Enter 保持单段落', () => {
    const { view } = mount();
    const table = tableStart(view.state.doc); expect(table).toBeGreaterThan(0);
    view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, table + 4)));
    const event = new KeyboardEvent('keydown', { key: '1', code: 'Digit1', keyCode: 49, ctrlKey: true, bubbles: true, cancelable: true });
    view.dom.dispatchEvent(event);
    expect(view.state.selection.$from.parent.type.name).toBe('paragraph');
    expect(view.state.doc.textContent).toContain('1');
    const before = view.state.doc;
    const modEnter = new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, ctrlKey: true, bubbles: true, cancelable: true });
    view.dom.dispatchEvent(modEnter);
    expect(view.state.doc).toBe(before);
    const hard = new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, shiftKey: true, bubbles: true, cancelable: true });
    view.dom.dispatchEvent(hard);
    expect(['table_cell', 'table_header']).toContain(view.state.selection.$from.node(-1).type.name);
  });
  it('IME composing/229 不触发结构键位，也不重复输入规则', () => {
    const { view } = mount();
    view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, 1)));
    const before = view.state.doc;
    const event = new KeyboardEvent('keydown', { key: '1', code: 'Digit1', keyCode: 229, ctrlKey: true, isComposing: true, bubbles: true, cancelable: true });
    view.dom.dispatchEvent(event);
    expect(view.state.doc).toBe(before);
    expect(event.defaultPrevented).toBe(false);
  });
  it('组合输入期间的全局快捷键不派发（壳层动作注册表守卫，兼容 keyCode 229）', async () => {
    // 承接旧 ac-007-ime「组合键不派发全局命令」：统一 PM 面下同一守卫仍由壳层 ActionRegistry 承担
    const { ActionRegistry } = await import('../src/shell/chrome');
    const registry = new ActionRegistry(); const run = vi.fn();
    registry.add({ id: 'save', label: 'Save', group: 'file', shortcut: 'Ctrl+S', run });
    expect(registry.dispatch(new KeyboardEvent('keydown', { key: 's', ctrlKey: true, isComposing: true }))).toBe(false);
    expect(registry.dispatch(new KeyboardEvent('keydown', { key: 's', ctrlKey: true, keyCode: 229 }))).toBe(false);
    expect(run).not.toHaveBeenCalled();
  });
});

describe('统一 history / save', () => {
  it('正文与表格连续编辑共享一条 history，undo 逐步回到 savedDoc/clean', () => {
    const { kernel, view } = mount();
    const saved = kernel.captureSave();
    view.dispatch(view.state.tr.insertText('X', 2));
    const table = tableStart(view.state.doc); view.dispatch(view.state.tr.insertText('Y', table + 4));
    expect(kernel.dirty).toBe(true);
    expect(kernel.undo()).toBe(true);
    expect(kernel.dirty).toBe(true);
    expect(kernel.undo()).toBe(true);
    expect(kernel.state.doc.eq(saved.doc)).toBe(true);
    expect(kernel.dirty).toBe(false); // undo 回到已确认 savedDoc 即恢复 clean
    expect(kernel.markSaved(saved)).toBe(false); // 初始已确认基线不可重复推进
    expect(kernel.dirty).toBe(false);
    expect(undoDepth(kernel.state)).toBe(0);
  });
  it('不失焦保存读取 PM 当前文档；保存期间新编辑不清脏', async () => {
    const { kernel, view } = mount();
    view.dispatch(view.state.tr.insertText('X', 2));
    const first = kernel.captureSave();
    const writing = Promise.resolve(first);
    view.dispatch(view.state.tr.insertText('Y', 3));
    await writing;
    expect(kernel.dirty).toBe(true);
    expect(first.text).toContain('X');
    expect(first.text).not.toContain('Y');
    expect(kernel.getMarkdown()).toContain('XY');
  });
});
