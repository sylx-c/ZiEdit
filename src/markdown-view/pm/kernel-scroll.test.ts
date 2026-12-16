// @vitest-environment jsdom
// 内核对事务滚动请求的兜底：编辑器没有焦点时（焦点在查找条等外部控件上）PM 不执行滚到选区，内核补一次显式滚动。
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Schema } from 'prosemirror-model';
import { TextSelection } from 'prosemirror-state';
import { MarkdownKernel } from './kernel';

const schema = new Schema({
  nodes: { doc: { content: 'paragraph+' }, paragraph: { content: 'text*', toDOM: () => ['p', 0] }, text: {} },
});
const kernels: MarkdownKernel[] = [];
afterEach(() => { kernels.splice(0).forEach(kernel => { kernel.destroy(); }); document.body.replaceChildren(); vi.restoreAllMocks(); });

function fixture() {
  const doc = schema.node('doc', null, [schema.node('paragraph', null, [schema.text('first')]), schema.node('paragraph', null, [schema.text('second')])]);
  const kernel = new MarkdownKernel({ mode: 'wysiwyg', source: 'first\n\nsecond\n', doc, write: () => '' });
  kernels.push(kernel);
  // 滚动容器（纵向可滚）包着编辑器；外面再套一层「查找条」输入框承载焦点
  const scroller = document.createElement('div');
  scroller.style.overflowY = 'auto';
  const input = document.createElement('input');
  document.body.append(scroller, input);
  const view = kernel.mount(scroller);
  input.focus();
  // jsdom 没有排版：给容器与目标位置一个确定的几何
  vi.spyOn(scroller, 'getBoundingClientRect').mockReturnValue({ top: 100, bottom: 500, left: 0, right: 400, width: 400, height: 400, x: 0, y: 100, toJSON: () => ({}) } as DOMRect);
  return { kernel, scroller, input, view };
}

describe('MarkdownKernel 事务滚动请求', () => {
  it('编辑器没有焦点时：带 scrollIntoView 的事务把选区滚进滚动容器', () => {
    const { kernel, scroller, view } = fixture();
    expect(view.hasFocus()).toBe(false); // 前提：焦点在编辑器之外（查找条）
    vi.spyOn(view, 'coordsAtPos').mockReturnValue({ top: 2000, bottom: 2020, left: 0, right: 40 } as DOMRect);
    const target = kernel.state.doc.content.size - 3;
    view.dispatch(view.state.tr.setSelection(TextSelection.create(kernel.state.doc, target)).scrollIntoView());
    // 目标下缘 2020 超出可视下缘（500 - 24）：容器向下滚 2020 - 476 = 1544
    expect(scroller.scrollTop).toBe(1544);
  });

  it('选区已在可视范围内时不滚动；事务不带滚动请求时也不滚动', () => {
    const { kernel, scroller, view } = fixture();
    const coords = vi.spyOn(view, 'coordsAtPos').mockReturnValue({ top: 200, bottom: 220, left: 0, right: 40 } as DOMRect);
    view.dispatch(view.state.tr.setSelection(TextSelection.create(kernel.state.doc, 3)).scrollIntoView());
    expect(scroller.scrollTop).toBe(0);
    coords.mockReturnValue({ top: 2000, bottom: 2020, left: 0, right: 40 } as DOMRect);
    view.dispatch(view.state.tr.setSelection(TextSelection.create(kernel.state.doc, 3)));
    expect(scroller.scrollTop).toBe(0);
  });
});
