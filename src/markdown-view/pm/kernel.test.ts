// @vitest-environment jsdom
import { required } from '../../../tests/required';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Schema } from 'prosemirror-model';
import { Plugin, TextSelection, type EditorState } from 'prosemirror-state';
import { MarkdownKernel, type MarkdownKernelOptions, type TransientDocController } from './kernel';
import { childrenOf, open } from '../../../tests/helpers/pm-window-harness';

const schema = new Schema({
  nodes: { doc: { content: 'paragraph+' }, paragraph: { content: 'text*', toDOM: () => ['p', 0] }, text: {} },
});
const makeDoc = (text: string) => schema.node('doc', null, [schema.node('paragraph', null, text ? [schema.text(text)] : [])]);
const kernels: MarkdownKernel[] = [];
afterEach(() => {
  kernels.splice(0).forEach(kernel => { kernel.destroy(); });
  document.body.replaceChildren();
});
function makeKernel(options: Partial<MarkdownKernelOptions> = {}) {
  const write = vi.fn((doc: ReturnType<typeof makeDoc>) => doc.textContent);
  const kernel = new MarkdownKernel({ mode: 'wysiwyg', source: 'text\r\n', doc: makeDoc('text'), write, ...options });
  kernels.push(kernel);
  return { kernel, write };
}

function host() {
  const element = document.createElement('div');
  document.body.append(element);
  return element;
}

describe('MarkdownKernel', () => {
  it('shares view, DOM, document and history across mode changes', () => {
    const onEditableChange = vi.fn();
    const { kernel, write } = makeKernel({ onEditableChange });
    const view = kernel.mount(host());
    const body = view.dom.firstChild;
    view.dispatch(view.state.tr.insertText('a', 2));
    const state = kernel.state;
    const generation = kernel.generation;
    kernel.setMode('md');
    expect(kernel.view).toBe(view);
    expect(view.dom.firstChild).toBe(body);
    expect(kernel.state).toBe(state);
    expect(kernel.generation).toBe(generation);
    expect(view.editable).toBe(false);
    expect(kernel.undo()).toBe(false);
    kernel.setMode('wysiwyg');
    expect(view.editable).toBe(true);
    expect(onEditableChange.mock.calls).toEqual([[false], [true]]);
    kernel.unmount(); // Avoid relying on jsdom geometry during history scroll restoration.
    expect(kernel.undo()).toBe(true);
    expect(kernel.dirty).toBe(false);
    expect(kernel.getMarkdown()).toBe('text\r\n');
    expect(write).not.toHaveBeenCalled();
  });

  it('rejects document changes from both callers and appendTransaction while allowing selection', () => {
    const appendEdit = new Plugin({ appendTransaction: (transactions, _before, after) =>
      transactions.some(tr => tr.getMeta('try-edit')) ? after.tr.insertText('blocked', 1) : null });
    const { kernel } = makeKernel({ mode: 'md', plugins: [appendEdit] });
    const view = kernel.mount(host());
    view.dispatch(kernel.state.tr.insertText('blocked', 1));
    view.dispatch(kernel.state.tr.setSelection(TextSelection.create(kernel.state.doc, 2)).setMeta('try-edit', true));
    expect(kernel.state.selection.from).toBe(2);
    expect(kernel.state.doc.textContent).toBe('text');
    expect(kernel.revision).toBe(0);
    kernel.setReadOnly(true);
    kernel.setMode('wysiwyg');
    expect(view.editable).toBe(false);
  });

  it('caches writer results and keeps edits made during a save dirty', () => {
    const { kernel, write } = makeKernel();
    expect(kernel.getMarkdown()).toBe('text\r\n');
    kernel.dispatch(kernel.state.tr.insertText('1', 5));
    const saving = kernel.captureSave();
    // 原文本 'text\r\n' 带末尾换行：编辑后序列化保持恰好一个末尾 \n（LF，行尾由保存层转换）
    expect(kernel.getMarkdown()).toBe('text1\n');
    expect(write).toHaveBeenCalledOnce();
    kernel.dispatch(kernel.state.tr.insertText('2', 6));
    expect(kernel.markSaved(saving)).toBe(false);
    expect(kernel.dirty).toBe(true);
    expect(kernel.savedRevision).toBe(saving.revision);
    const latest = kernel.captureSave();
    expect(latest.text).toBe('text12\n');
    expect(kernel.markSaved(latest)).toBe(true);
    expect(kernel.markSaved(saving)).toBe(false);
    expect(kernel.dirty).toBe(false);
  });

  it('preserves inherited dirty content and keeps history through view disposal', () => {
    const { kernel, write } = makeKernel({ inheritedDirty: true });
    const view = kernel.mount(host());
    const generation = kernel.generation;
    kernel.unmount();
    expect(view.isDestroyed).toBe(true);
    expect(kernel.generation).toBeGreaterThan(generation);
    expect(kernel.dirty).toBe(true);
    expect(kernel.captureSave().text).toBe('text\r\n');
    expect(write).not.toHaveBeenCalled();
    expect(kernel.markSaved(kernel.captureSave())).toBe(true);
    kernel.destroy();
    expect(() => kernel.mount(host())).toThrow();
  });

  it('dirty 的修订号快路径：保存之后只移动光标不触碰内容比对；文档变了才按内容比对（基准取瞬态控制器）', () => {
    const { kernel } = makeKernel();
    const view = kernel.mount(host());
    kernel.dispatch(kernel.state.tr.insertText('1', 5));
    expect(kernel.markSaved(kernel.captureSave())).toBe(true);
    const cleanBaseDoc = vi.fn((state: EditorState) => state.doc);
    kernel.attachTransientController({ collapseTransaction: () => null, cleanBaseDoc });
    // 每次方向键都会读一次 dirty：修订号没变就不该走到内容比对这一步
    for (let i = 0; i < 5; i++) view.dispatch(view.state.tr.setSelection(TextSelection.create(kernel.state.doc, 2)));
    expect(kernel.dirty).toBe(false);
    expect(kernel.getMarkdown()).toBe('text1\n');
    expect(cleanBaseDoc).not.toHaveBeenCalled();
    kernel.dispatch(kernel.state.tr.insertText('2', 6));
    expect(kernel.dirty).toBe(true);
    expect(cleanBaseDoc).toHaveBeenCalled();
  });

  it('瞬态展开态：判脏按展开前的文档算，序列化、保存、切换模式与锁定之前先收起', () => {
    const { kernel } = makeKernel();
    kernel.mount(host());
    const saved = kernel.state.doc;
    const collapse = vi.fn((state: EditorState) => state.tr.insertText('!', 5));
    const cleanBaseDoc = vi.fn(() => saved);
    kernel.attachTransientController({ collapseTransaction: collapse, cleanBaseDoc } satisfies TransientDocController);
    // 模拟一次「展开」：文档对象变了（修订号前进），但用户没有编辑——基准仍是保存时的文档
    kernel.dispatch(kernel.state.tr.insertText('x', 4));
    expect(kernel.revision).toBe(1);
    expect(kernel.dirty).toBe(false);
    expect(cleanBaseDoc).toHaveBeenCalled();
    kernel.getMarkdown();
    expect(collapse).toHaveBeenCalledOnce();
    expect(kernel.revision).toBe(2);
    collapse.mockClear();
    kernel.captureSave();
    expect(collapse).toHaveBeenCalled();
    collapse.mockClear();
    kernel.setMode('md');
    expect(collapse).toHaveBeenCalled();
    expect(kernel.view?.editable).toBe(false);
    kernel.setMode('wysiwyg');
    collapse.mockClear();
    kernel.setReadOnly(true);
    expect(collapse).toHaveBeenCalled();
    // 解除控制器后按当前文档判脏
    kernel.attachTransientController(undefined);
    expect(kernel.dirty).toBe(true);
  });
});

describe('右轨适配器：顶层块的文档地址', () => {
  it('中后段块的地址按前面各块 nodeSize 累加：每块多加 1 会让第 10 块之后的样本地址落进下一块', async () => {
    const source = Array.from({ length: 30 }, (_, index) => `P${index}\n\n`).join('');
    const { surface, view, kernel } = await open(source);
    const rail = required(required(surface.railAdapter()).surface);
    const samples = rail.overview(60, rail.snapshot());
    const doc = kernel.state.doc;
    const starts: number[] = [];
    let at = 0;
    for (let index = 0; index < doc.childCount; index++) { starts.push(at); at += doc.child(index).nodeSize; }
    const addressed = samples.map(sample => sample.address).filter(address => address !== undefined);
    expect(addressed.length).toBeGreaterThan(20);
    expect(new Set(addressed.map(address => address.block)).size).toBeGreaterThan(20);
    for (const { block, pos } of addressed) {
      if (block === undefined) throw new Error("Missing block for minimap address");
      // 段落行地址 = 块内容起点（块之前的位置 + 1）
      expect(pos).toBe(starts[block] + 1);
      expect(required(childrenOf(view)[block]).textContent).toBe(`P${block}`);
    }
    // 末块：地址恰在最后一段的文字之前（文档总长减去末块自己的开、闭位置，再加 1），而不是越过文档末尾
    const last = addressed[addressed.length - 1];
    expect(last.block).toBe(29);
    expect(last.pos).toBe(doc.content.size - doc.child(29).nodeSize + 1);
  });
});
