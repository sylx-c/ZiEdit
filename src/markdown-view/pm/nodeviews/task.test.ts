// @vitest-environment jsdom
import { required } from '../../../../tests/required';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EditorState, TextSelection } from 'prosemirror-state';
import { EditorView, type NodeViewConstructor } from 'prosemirror-view';
import { history, undo, undoDepth } from 'prosemirror-history';
import { splitListItem } from 'prosemirror-schema-list';
import { markdownSchema as schema } from '../schema';
import { parseMarkdown } from '../markdown-parser';
import { markdownInputPlugins } from '../input-rules';
import { createTaskItemNodeView } from './task';
import { writeMarkdown } from '../markdown-writer';
import { CHILD_WINDOW_TYPES, TOP_LEVEL_WINDOW_TYPES, windowedNodeViews } from '../window/window-nodeview';
import { PLACEHOLDER_CLASS } from '../window/placeholder';
import { windowState, windowStateKey, windowStatePlugin, type BlockRange } from '../window/window-plugin';

const SOURCE = '- [ ] 买牛奶\n- [x] 写周报\n- 普通项目\n';
const views: EditorView[] = [];
afterEach(() => {
  views.splice(0).forEach(view => { view.destroy(); });
  document.body.replaceChildren();
  vi.useRealTimers();
});

function mount(source = SOURCE, editable = true) {
  const host = document.createElement('div');
  document.body.append(host);
  const view = new EditorView(host, {
    state: EditorState.create({ schema, doc: parseMarkdown(source), plugins: [...markdownInputPlugins(), history()] }),
    editable: () => editable,
  });
  views.push(view);
  const items = () => [...view.dom.querySelectorAll<HTMLLIElement>('li[data-task]')];
  const checks = () => [...view.dom.querySelectorAll<HTMLInputElement>('.md-task-check')];
  return { view, items, checks };
}
/** 真实的复选框点击：浏览器先翻转 checked 再派发 change。 */
const click = (check: HTMLInputElement): void => {
  check.checked = !check.checked;
  check.dispatchEvent(new Event('change', { bubbles: true }));
};

describe('任务项的复选框 NodeView', () => {
  it('每个任务项带一枚真实复选框，项内段落照旧由编辑器渲染；读屏名称就是任务文字', () => {
    const { items, checks, view } = mount();
    expect(items().map(item => [item.dataset.task, item.querySelector(':scope > .md-task-body')?.textContent])).toEqual([
      ['unchecked', '买牛奶'], ['checked', '写周报'],
    ]);
    expect(checks().map(check => [check.type, check.checked, check.disabled, check.getAttribute('aria-label')])).toEqual([
      ['checkbox', false, false, '买牛奶'], ['checkbox', true, false, '写周报'],
    ]);
    expect(view.dom.querySelectorAll('li:not([data-task]) .md-task-check')).toHaveLength(0); // 普通列表项没有复选框
    expect(view.dom.querySelector('li:not([data-task])')?.textContent).toBe('普通项目');
  });

  it('单击切换勾选：一个事务、自成一个撤销步；连续点两次是两步', () => {
    vi.useFakeTimers();
    const { view, checks, items } = mount();
    const first = required(view.state.doc.firstChild);
    click(checks()[0]);
    expect(required(required(view.state.doc.firstChild).firstChild).attrs.checked).toBe(true);
    expect(items()[0].dataset.task).toBe('checked');
    expect(checks()[0].checked).toBe(true);
    click(checks()[1]);
    expect(required(view.state.doc.firstChild).child(1).attrs.checked).toBe(false);
    expect(undoDepth(view.state)).toBe(2); // 500ms 内的两次点击没有被并成一组
    expect(writeMarkdown(view.state.doc)).toBe('- [x] 买牛奶\n- [ ] 写周报\n- 普通项目'); // 写入器不输出末尾换行（由保存层按原文件补）
    undo(view.state, view.dispatch);
    expect(required(view.state.doc.firstChild).child(1).attrs.checked).toBe(true);
    expect(checks()[1].checked).toBe(true);
    undo(view.state, view.dispatch);
    expect(required(view.state.doc.firstChild).eq(first)).toBe(true);
    expect(checks()[0].checked).toBe(false);
  });

  it('按下不夺焦：正文里的选区与焦点保持原样；复选框上的按键不改动正文选区', () => {
    const { view, checks } = mount();
    view.focus();
    view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, 10, 12)));
    const selection = view.state.selection;
    const pressed = new MouseEvent('mousedown', { bubbles: true, cancelable: true });
    checks()[0].dispatchEvent(pressed);
    expect(pressed.defaultPrevented).toBe(true);
    expect(view.hasFocus()).toBe(true);
    expect(view.state.selection.eq(selection)).toBe(true);
    // 在视图描述树里找到任务项 NodeView 的那一节（带 stopEvent 的描述）
    const findDesc = (desc: unknown): { spec?: { stopEvent?(event: Event): boolean } } | null => {
      const node = desc as { spec?: { stopEvent?(event: Event): boolean }; children?: unknown[] } | null;
      if (!node) return null;
      if (node.spec?.stopEvent) return node;
      for (const child of node.children ?? []) { const found = findDesc(child); if (found) return found; }
      return null;
    };
    const desc = required(findDesc((view as unknown as { docView: unknown }).docView));
    const keyOn = (init: KeyboardEventInit): KeyboardEvent => {
      const event = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init });
      Object.defineProperty(event, 'target', { value: checks()[0] });
      return event;
    };
    const nodeView = required(required(desc).spec);
    const stopEvent = (event: KeyboardEvent): boolean => required(nodeView.stopEvent).call(nodeView, event);
    expect(stopEvent(keyOn({ key: ' ' }))).toBe(true); // 空格 / 回车 / 方向键由复选框自己处理
    expect(stopEvent(keyOn({ key: 'z', ctrlKey: true }))).toBe(false); // 撤销 / 重做 / 保存交还外层
    expect(stopEvent(new KeyboardEvent('keydown', { key: 'a' }))).toBe(false); // 任务项之外的事件不拦
  });

  it('只读的渲染预览：复选框禁用，强行翻转也不改文档；形态切换时随整篇视图的可编辑态同步', () => {
    const readonly = mount(SOURCE, false);
    expect(readonly.checks().every(check => check.disabled)).toBe(true);
    const doc = readonly.view.state.doc;
    click(readonly.checks()[0]);
    expect(readonly.view.state.doc).toBe(doc);
    expect(readonly.checks()[0].checked).toBe(false);
    // 原地切成可编辑（只改视图属性，不重建节点）：复选框解禁；再切回只读：重新禁用
    readonly.view.setProps({ editable: () => true });
    expect(readonly.checks().every(check => !check.disabled)).toBe(true);
    click(readonly.checks()[0]);
    expect(required(required(readonly.view.state.doc.firstChild).firstChild).attrs.checked).toBe(true);
    readonly.view.setProps({ editable: () => false });
    expect(readonly.checks().every(check => check.disabled)).toBe(true);
  });

  it('在正文里编辑任务文字、回车增删任务项时复选框跟随节点；撤销后同步', () => {
    const { view, checks, items } = mount();
    view.dispatch(view.state.tr.insertText('两份', 4)); // 「买」之后
    expect(checks()[0].getAttribute('aria-label')).toBe('买两份牛奶');
    // 第二项末尾回车：按编辑器的回车命令（splitListItem，新项恒为未勾选）拆出一个新任务项
    const list = required(view.state.doc.firstChild);
    const at = 1 + list.child(0).nodeSize + 1 + 1 + list.child(1).child(0).content.size; // 「写周报」之后
    expect(view.state.doc.nodeAt(at - 1)?.type.name).toBe('text');
    view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, at)));
    splitListItem([schema.nodes.list_item, schema.nodes.task_item], { checked: false })(
      view.state, tr => view.dispatch(tr), view,
    );
    expect(items()).toHaveLength(3);
    // 新任务项接在「写周报」之后，未勾选（即便它前面那一项是已勾选的）；原项的勾选状态不变
    expect(checks().map(check => check.checked)).toEqual([false, true, false]);
    expect(writeMarkdown(view.state.doc)).toBe('- [ ] 买两份牛奶\n- [x] 写周报\n- [ ] \n- 普通项目');
    // 撤销回车：新项消失，剩下两枚复选框的状态与撤销前一致
    undo(view.state, view.dispatch);
    expect(items()).toHaveLength(2);
    expect(checks().map(check => check.checked)).toEqual([false, true]);
  });
});

describe('窗口化文档里的任务项', () => {
  it('视口窗口的外壳包着同一个 NodeView：在窗口里时是带复选框的真实结构，窗口外只剩空占位', () => {
    const host = document.createElement('div');
    document.body.append(host);
    const types = [...new Set([...TOP_LEVEL_WINDOW_TYPES, ...CHILD_WINDOW_TYPES])];
    const view = new EditorView(host, {
      state: EditorState.create({
        schema, doc: parseMarkdown(SOURCE + '\n\n段落'),
        plugins: [...markdownInputPlugins(), windowStatePlugin({ initial: 'window' })],
      }),
      nodeViews: windowedNodeViews({ types, inner: { task_item: createTaskItemNodeView() as NodeViewConstructor } }),
    });
    views.push(view);
    const setRanges = (ranges: BlockRange[]): void => view.dispatch(view.state.tr.setMeta(windowStateKey, windowState('window', ranges, view.state.doc, 1)));
    setRanges([{ parent: -1, first: 0, last: 1 }]);
    const checks = [...view.dom.querySelectorAll<HTMLInputElement>('.md-task-check')];
    expect(checks).toHaveLength(2); // 两个任务项各一枚复选框，普通列表项没有
    expect(checks[1].checked).toBe(true);
    // 列表整块离开窗口：占位，没有复选框
    setRanges([{ parent: -1, first: 1, last: 2 }]);
    expect(view.dom.querySelector('.md-task-check')).toBeNull();
    expect(required(view.dom.firstElementChild).classList.contains(PLACEHOLDER_CLASS)).toBe(true);
    setRanges([{ parent: -1, first: 0, last: 2 }]);
    expect(view.dom.querySelectorAll('.md-task-check')).toHaveLength(2);
  });
});
