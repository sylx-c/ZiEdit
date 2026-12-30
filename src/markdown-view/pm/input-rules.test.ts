// @vitest-environment jsdom
import { required } from '../../../tests/required';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { history, redo, undo } from 'prosemirror-history';
import { EditorState, NodeSelection, TextSelection } from 'prosemirror-state';
import { EditorView } from 'prosemirror-view';
import type { Node as ProseMirrorNode } from 'prosemirror-model';
import { markdownInputPlugins, type MarkdownInputOptions } from './input-rules';
import { markdownSchema as schema } from './schema';
import { runTableContextAction } from './nodeviews/table';

Range.prototype.getClientRects = () => [] as unknown as DOMRectList;
Range.prototype.getBoundingClientRect = () => new DOMRect() as DOMRect;

const views: EditorView[] = [];
afterEach(() => {
  views.splice(0).forEach(view => { view.destroy(); });
  document.body.replaceChildren();
  vi.useRealTimers();
});

function editor(text = '', options?: MarkdownInputOptions, block = 'paragraph') {
  const doc = schema.node('doc', null, [schema.node(block, null, text ? schema.text(text) : undefined)]);
  const host = document.body.appendChild(document.createElement('div'));
  const view = new EditorView(host, {
    state: EditorState.create({ doc, selection: TextSelection.create(doc, text.length + 1),
      plugins: [...markdownInputPlugins(options), history()] }),
    handleScrollToSelection: () => true,
  });
  views.push(view);
  return view;
}

function type(view: EditorView, text: string) {
  for (const char of text) {
    const { from, to } = view.state.selection;
    const insert = () => view.state.tr.insertText(char, from, to);
    if (!view.someProp('handleTextInput', run => run(view, from, to, char, insert))) view.dispatch(insert());
  }
}

function key(view: EditorView, key: string, flags?: KeyboardEventInit) {
  const event = new KeyboardEvent('keydown', { key, cancelable: true, bubbles: true, ...flags });
  view.dom.dispatchEvent(event);
  return event.defaultPrevented;
}

const top = (view: EditorView) => required(view.state.doc.firstChild);
const cursor = (view: EditorView) => view.state.selection.$from;
const select = (view: EditorView, from: number, to = from) =>
  view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, from, to)));

describe('Markdown input rules', () => {
  it.each([1, 2, 3, 4, 5, 6])('creates heading level %s with a text caret', level => {
    const view = editor();
    type(view, '#'.repeat(level) + ' ');
    expect(top(view).type).toBe(schema.nodes.heading);
    expect(top(view).attrs.level).toBe(level);
    type(view, '标题');
    expect(top(view).textContent).toBe('标题');
  });

  it.each([
    ['- ', 'bullet_list', 'list_item', '-'], ['* ', 'bullet_list', 'list_item', '*'],
    ['+ ', 'bullet_list', 'list_item', '+'], ['1. ', 'ordered_list', 'list_item', '.'],
    ['- [ ] ', 'bullet_list', 'task_item', '-'], ['- [x] ', 'bullet_list', 'task_item', '-'],
    ['- [X] ', 'bullet_list', 'task_item', '-'],
  ])('creates %s structurally with character-by-character input', (input, list, item, markup) => {
    const view = editor();
    type(view, input);
    expect(top(view).type.name).toBe(list);
    expect(top(view).attrs.markup).toBe(markup);
    expect(required(top(view).firstChild).type.name).toBe(item);
    if (item === 'task_item') expect(required(top(view).firstChild).attrs.checked).toBe(/x/i.test(input));
    type(view, '内容');
    expect(top(view).textContent).toBe('内容');
  });

  it('wraps a blockquote and preserves text after the cursor', () => {
    const view = editor('suffix');
    select(view, 1);
    type(view, '> ');
    expect(top(view).type).toBe(schema.nodes.blockquote);
    expect(top(view).textContent).toBe('suffix');
    expect(cursor(view).parentOffset).toBe(0);
  });

  // 语言名按离线目录归一（ts → typescript）；没登记的语言名原样保留
  it.each([['```ts', '`', 'typescript'], ['```py', '`', 'python'], ['```mydsl', '`', 'mydsl'], ['~~~', '~', '']])('creates a writable code block for %s + Enter', (input, fence, lang) => {
    const view = editor();
    type(view, input);
    expect(key(view, 'Enter')).toBe(true);
    expect(top(view).type).toBe(schema.nodes.code_block);
    expect(top(view).attrs).toMatchObject({ fence, lang, fenceLength: 3 });
    type(view, '**x**');
    expect(top(view).firstChild?.marks).toEqual([]);
    expect(key(view, 'Enter')).toBe(true);
    expect(key(view, 'Tab')).toBe(true);
    expect(top(view).textContent).toBe('**x**\n    ');
    expect(key(view, 'Enter', { ctrlKey: true })).toBe(true);
    expect(cursor(view).parent.type).toBe(schema.nodes.paragraph);
  });

  it.each([['---', 'horizontal_rule'], ['***', 'horizontal_rule'], ['___', 'horizontal_rule'], ['$$', 'math_block']])(
    'creates %s + Enter as an atom with a reachable paragraph', (input, block) => {
      const view = editor();
      type(view, input);
      expect(key(view, 'Enter')).toBe(true);
      expect(top(view).type.name).toBe(block);
      expect(cursor(view).parent.type).toBe(schema.nodes.paragraph);
      expect(view.state.doc.lastChild).toBe(cursor(view).parent);
    },
  );

  it('turns a pipe-delimited header into a table and focuses its first cell', () => {
    const view = editor();
    type(view, '| 一 | 二 |');
    expect(key(view, 'Enter')).toBe(true);
    expect(top(view).type).toBe(schema.nodes.table);
    expect(top(view).childCount).toBe(2);
    expect(top(view).firstChild?.childCount).toBe(2);
    expect(cursor(view).parent.textContent).toBe('一');
    expect(cursor(view).parentOffset).toBe(0);
  });

  it('preserves header formatting and escaped pipes when creating a table', () => {
    const view = editor();
    type(view, '| **甲** | 乙\\|丙 |');
    expect(key(view, 'Enter')).toBe(true);
    const header = required(top(view).firstChild);
    expect(header.child(0).textContent).toBe('甲');
    expect(header.child(0).firstChild?.firstChild?.marks[0]?.type).toBe(schema.marks.strong);
    expect(header.child(1).textContent).toBe('乙|丙');
  });

  it('does not replay an IME rule after the user moves to a different paragraph', () => {
    vi.useFakeTimers();
    const view = editor('**甲**');
    view.dispatch(view.state.tr.insert(view.state.doc.content.size, schema.node('paragraph', null, schema.text('**乙**'))));
    view.dom.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
    view.dom.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }));
    select(view, view.state.doc.content.size - 1);
    vi.runAllTimers();
    expect(view.state.doc.lastChild?.textContent).toBe('**乙**');
  });

  it('版本号只数非组合事务：带 composition 元数据的事务不推版本（延迟规则照常补跑），普通事务才推', () => {
    vi.useFakeTimers();
    // 版本号插件的键是 markdownInputPlugins() 内部新建的，按键名前缀找到插件后读它的状态
    const version = (view: EditorView): number =>
      // Plugin 的 key 在类型上是内部属性：按运行时形状读键名（不改变被测行为）
      required(view.state.plugins.find(plugin => String((plugin as unknown as { key?: string }).key ?? '').startsWith('markdownInputVersion$'))).getState(view.state) as number;
    const composed = editor('**文*');
    composed.dom.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
    type(composed, '*');
    composed.dom.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }));
    // PM 给组合期的 DOM 变更打 composition 元数据（prosemirror-view readDOMChange）：这不是用户离开，版本号不动
    const before = version(composed);
    composed.dispatch(composed.state.tr.insertText('!', 1, 1).setMeta('composition', 1));
    expect(version(composed)).toBe(before);
    vi.runAllTimers();
    expect(top(composed).textContent).toBe('!文');
    expect(top(composed).lastChild?.marks[0]?.type).toBe(schema.marks.strong); // 延迟规则照常补跑
    // 普通文档事务（没有该元数据）推版本：组合结束后文档已被另一次操作改过，不再补跑规则
    const plain = editor('**文*');
    plain.dom.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
    type(plain, '*');
    plain.dom.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }));
    const plainBefore = version(plain);
    plain.dispatch(plain.state.tr.insertText('!', 1, 1));
    expect(version(plain)).toBe(plainBefore + 1);
    vi.runAllTimers();
    expect(top(plain).textContent).toBe('!**文**');
  });


  it.each([
    ['**', 'strong'], ['*', 'em'], ['~~', 'strikethrough'], ['`', 'code'],
    ['==', 'highlight'], ['^', 'superscript'], ['~', 'subscript'],
  ])('converts %s closure to %s without extending the mark when typing', (marker, mark) => {
    const view = editor();
    type(view, `${marker}文字${marker}!`);
    expect(top(view).child(0).text).toBe('文字');
    expect(top(view).child(0).marks[0]?.type.name).toBe(mark);
    expect(top(view).child(1).text).toBe('!');
    expect(top(view).child(1).marks).toEqual([]);
  });

  it('converts inline math to an atom with source and an accessible caret after it', () => {
    const view = editor();
    type(view, '$x + y$!');
    expect(top(view).firstChild?.type).toBe(schema.nodes.math_inline);
    expect(top(view).firstChild?.attrs.source).toBe('x + y');
    expect(top(view).lastChild?.text).toBe('!');
  });

  it('keeps escaped delimiters and code-marked text literal', () => {
    const view = editor();
    type(view, '\\**literal**');
    expect(top(view).textContent).toBe('\\**literal**');
    expect(top(view).firstChild?.marks).toEqual([]);
    view.dispatch(view.state.tr.addStoredMark(schema.marks.code.create()));
    type(view, ' ~~code~~');
    expect(top(view).lastChild?.text).toBe(' ~~code~~');
    expect(top(view).lastChild?.marks.map(mark => mark.type.name)).toEqual(['code']);
  });

  it('lets immediate Backspace undo the rule and preserves regular history undo/redo', () => {
    const view = editor('#');
    type(view, ' ');
    expect(key(view, 'Backspace')).toBe(true);
    expect(top(view).type).toBe(schema.nodes.paragraph);
    expect(top(view).textContent).toBe('# ');
    const second = editor('---');
    expect(key(second, 'Enter')).toBe(true);
    expect(undo(second.state, second.dispatch)).toBe(true);
    expect(top(second).textContent).toBe('---');
    expect(redo(second.state, second.dispatch)).toBe(true);
    expect(top(second).type).toBe(schema.nodes.horizontal_rule);
  });

  it('handles structural list exit, indentation and heading Backspace', () => {
    const view = editor();
    type(view, '- 第一项');
    expect(key(view, 'Enter')).toBe(true);
    type(view, '第二项');
    expect(key(view, 'Tab')).toBe(true);
    expect(top(view).childCount).toBe(1);
    expect(key(view, 'Tab', { shiftKey: true })).toBe(true);
    expect(top(view).childCount).toBe(2);
    expect(key(view, 'Enter')).toBe(true);
    expect(key(view, 'Enter')).toBe(true);
    expect(cursor(view).depth).toBe(1);
    expect(cursor(view).parent.type).toBe(schema.nodes.paragraph);
    const heading = editor('heading', undefined, 'heading');
    select(heading, 1);
    expect(key(heading, 'Backspace')).toBe(true);
    expect(top(heading).type).toBe(schema.nodes.paragraph);
  });

  it('handles shortcuts and declines unconfigured callbacks', () => {
    const onToggleSource = vi.fn();
    const onEditLink = vi.fn();
    const view = editor('字', { onToggleSource, onEditLink });
    select(view, 1, 2);
    for (const [shortcut, name] of [['b', 'strong'], ['i', 'em'], ['u', 'underline']]) {
      expect(key(view, shortcut, { ctrlKey: true })).toBe(true);
      expect(top(view).firstChild?.marks.some(mark => mark.type.name === name)).toBe(true);
    }
    expect(key(view, 'K', { ctrlKey: true, shiftKey: true })).toBe(true);
    expect(top(view).firstChild?.marks.some(mark => mark.type === schema.marks.code)).toBe(true);
    expect(key(view, 'k', { ctrlKey: true })).toBe(true);
    expect(key(view, '/', { ctrlKey: true })).toBe(true);
    expect(onEditLink).toHaveBeenCalledExactlyOnceWith(view);
    expect(onToggleSource).toHaveBeenCalledExactlyOnceWith(view);
    expect(key(view, '6', { ctrlKey: true })).toBe(true);
    expect(top(view).attrs.level).toBe(6);
    expect(key(view, '0', { ctrlKey: true })).toBe(false);
    expect(key(view, '0', { ctrlKey: true, shiftKey: true })).toBe(true);
    expect(top(view).type).toBe(schema.nodes.paragraph);
    expect(key(editor(), 'k', { ctrlKey: true })).toBe(false);
  });

  it('defers IME conversion and guards composing and 229 keyboard events', () => {
    vi.useFakeTimers();
    const onToggleSource = vi.fn();
    const view = editor('**文*', { onToggleSource });
    view.dom.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
    expect(view.composing).toBe(true);
    type(view, '*');
    expect(top(view).textContent).toBe('**文**');
    view.dom.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }));
    vi.runAllTimers();
    expect(top(view).textContent).toBe('文');
    expect(top(view).firstChild?.marks[0]?.type.name).toBe('strong');
    expect(key(view, '/', { ctrlKey: true, isComposing: true })).toBe(false);
    const handler = view.someProp('handleKeyDown');
    const event = new KeyboardEvent('keydown', { key: '/', ctrlKey: true, keyCode: 229 });
    expect(handler?.(view, event)).toBe(false);
    expect(onToggleSource).not.toHaveBeenCalled();
  });
});

describe('块级规则的空格兼容（真机 U+00A0 回归）', () => {
  // 真机实证：contenteditable 的文本节点里空格常以非断行空格（U+00A0）存储，
  // 普通空格正则匹配不到，规则在真机上静默失效。回归锁：两种空格都必须触发。
  it.each([
    ['- ', 'bullet_list'], ['-\u00A0', 'bullet_list'],
    ['# ', 'heading'], ['#\u00A0', 'heading'],
    ['> ', 'blockquote'], ['>\u00A0', 'blockquote'],
    ['1. ', 'ordered_list'], ['1.\u00A0', 'ordered_list'],
  ])('输入 %s（含普通空格或 U+00A0）产生 %s', (input, expected) => {
    const view = editor();
    type(view, input);
    expect(required(view.state.doc.firstChild).type.name).toBe(expected);
  });
});

describe('块级生命周期：容器块 / 原子块 / 表格的逃逸与可撤销删除', () => {
  const n = schema.nodes;
  const p = (text = '') => n.paragraph.create(null, text ? schema.text(text) : undefined);
  const quote = (text = '') => n.blockquote.create(null, p(text));
  const callout = (text = '') => n.callout.create(null, p(text));
  const hr = () => n.horizontal_rule.create();
  const toc = () => n.toc.create();
  const math = () => n.math_block.create({ source: 'x^2' });
  const mermaid = () => n.mermaid_block.create({ source: 'graph TD; A-->B' });
  const front = () => n.front_matter.create({ raw: 'title: t' });
  const table = () => n.table.create(null, [
    n.table_row.create(null, n.table_header.create(null, p('h'))),
    n.table_row.create(null, n.table_cell.create(null, p('c'))),
  ]);

  function build(blocks: ProseMirrorNode[], pos: number, editable = true) {
    const doc = schema.node('doc', null, blocks);
    const host = document.body.appendChild(document.createElement('div'));
    const view = new EditorView(host, {
      state: EditorState.create({ doc, selection: TextSelection.create(doc, pos), plugins: [...markdownInputPlugins(), history()] }),
      editable: () => editable, handleScrollToSelection: () => true,
    });
    views.push(view);
    return view;
  }
  const types = (view: EditorView) => { const out: string[] = []; view.state.doc.forEach(child => { out.push(child.type.name); }); return out; };
  /** 第 index 个顶层块的起始位置；末尾块再往后就是一个文字块的末尾。 */
  const startOf = (doc: ProseMirrorNode, index: number) => { let pos = 0; for (let i = 0; i < index; i++) pos += doc.child(i).nodeSize; return pos; };

  it('文末引用块：末尾 ↓ / 任意位置 Mod+Enter 在引用下方补段落并落进去；一步撤销复原', () => {
    const original = [p('a'), quote('q')];
    const doc = schema.node('doc', null, original);
    const view = build(original, doc.content.size - 2);
    expect(key(view, 'ArrowDown')).toBe(true);
    expect(types(view)).toEqual(['paragraph', 'blockquote', 'paragraph']);
    expect(view.state.selection.$from.parent.textContent).toBe('');
    expect(view.state.selection.head).toBe(doc.content.size + 1);
    undo(view.state, view.dispatch);
    expect(view.state.doc.eq(doc)).toBe(true);
    select(view, 5); // 引用内段落的开头（「q」之前）
    expect(key(view, 'Enter', { ctrlKey: true })).toBe(true);
    expect(types(view)).toEqual(['paragraph', 'blockquote', 'paragraph']);
    expect(view.state.selection.head).toBe(doc.content.size + 1);
  });

  it('文首提示块：开头 ↑ 在提示块上方补段落；上面已有文字块时交给默认的光标移动', () => {
    const view = build([callout('c'), p('a')], 2);
    expect(key(view, 'ArrowUp')).toBe(true);
    expect(types(view)).toEqual(['paragraph', 'callout', 'paragraph']);
    expect(view.state.selection.head).toBe(1);
    const plain = build([p('x'), callout('c')], 4 + 1);
    expect(key(plain, 'ArrowUp')).toBe(false);
    expect(types(plain)).toEqual(['paragraph', 'callout']);
  });

  it('原子块之后的段落开头 ↑：在文首补段落；有 front matter 时补在它之后', () => {
    const view = build([hr(), p('a')], 2);
    expect(key(view, 'ArrowUp')).toBe(true);
    expect(types(view)).toEqual(['paragraph', 'horizontal_rule', 'paragraph']);
    expect(view.state.selection.head).toBe(1);
    const withFront = build([front(), hr(), p('a')], 1 + 1 + 1);
    expect(key(withFront, 'ArrowUp')).toBe(true);
    expect(types(withFront)).toEqual(['front_matter', 'paragraph', 'horizontal_rule', 'paragraph']);
    expect(withFront.state.selection.head).toBe(2);
    // 上面有普通段落：不插入
    const normal = build([p('x'), hr(), p('a')], 3 + 1 + 1);
    expect(key(normal, 'ArrowUp')).toBe(false);
    expect(types(normal)).toEqual(['paragraph', 'horizontal_rule', 'paragraph']);
  });

  it('原子块之前的段落末尾 ↓ / Mod+Enter：在文末补段落；文末普通段落不动', () => {
    const view = build([p('a'), hr()], 2);
    expect(key(view, 'ArrowDown')).toBe(true);
    expect(types(view)).toEqual(['paragraph', 'horizontal_rule', 'paragraph']);
    expect(view.state.selection.head).toBe(view.state.doc.content.size - 1);
    const last = build([p('a'), hr(), p('b')], 2);
    expect(key(last, 'ArrowDown')).toBe(false);
    expect(types(last)).toEqual(['paragraph', 'horizontal_rule', 'paragraph']);
    expect(key(last, 'Enter', { ctrlKey: true })).toBe(false); // 后面还有普通段落：不插入，交给 baseKeymap（本测试夹具未装）
    expect(types(last)).toEqual(['paragraph', 'horizontal_rule', 'paragraph']);
  });

  it.each([
    ['horizontal_rule', hr], ['toc', toc], ['math_block', math], ['mermaid_block', mermaid], ['front_matter', front],
  ])('整块选中的 %s：Backspace / Delete 换成空段落、光标落进去；一步撤销复原', (_name, make) => {
    const original = [p('a'), make(), p('b')];
    const doc = schema.node('doc', null, original);
    const view = build(original, 1);
    view.dispatch(view.state.tr.setSelection(NodeSelection.create(view.state.doc, 3)));
    expect(key(view, 'Backspace')).toBe(true);
    expect(types(view)).toEqual(['paragraph', 'paragraph', 'paragraph']);
    expect(view.state.selection.$from.parent.type).toBe(n.paragraph);
    expect(view.state.selection.$from.parentOffset).toBe(0);
    undo(view.state, view.dispatch);
    expect(view.state.doc.eq(doc)).toBe(true);
    view.dispatch(view.state.tr.setSelection(NodeSelection.create(view.state.doc, 3)));
    expect(key(view, 'Delete')).toBe(true);
    expect(types(view)).toEqual(['paragraph', 'paragraph', 'paragraph']);
  });

  it('文档只剩一个原子块：删除后留一个空段落，可以接着打字；只读面不删', () => {
    const view = build([hr()], 0);
    view.dispatch(view.state.tr.setSelection(NodeSelection.create(view.state.doc, 0)));
    expect(key(view, 'Delete')).toBe(true);
    expect(types(view)).toEqual(['paragraph']);
    expect(view.state.selection.head).toBe(1);
    type(view, '可继续');
    expect(required(view.state.doc.firstChild).textContent).toBe('可继续');
    const readonly = build([hr(), p('b')], 0, false);
    readonly.dispatch(readonly.state.tr.setSelection(NodeSelection.create(readonly.state.doc, 0)));
    expect(key(readonly, 'Backspace')).toBe(false);
    expect(types(readonly)).toEqual(['horizontal_rule', 'paragraph']);
  });

  it('空引用块 / 空提示块里 Backspace：整块换成空段落，光标落进去；一步撤销复原', () => {
    const original = [p('a'), quote()];
    const doc = schema.node('doc', null, original);
    const view = build(original, 3 + 2);
    expect(key(view, 'Backspace')).toBe(true);
    expect(types(view)).toEqual(['paragraph', 'paragraph']);
    expect(view.state.selection.head).toBe(4);
    undo(view.state, view.dispatch);
    expect(view.state.doc.eq(doc)).toBe(true);
    const calloutView = build([callout()], 2);
    expect(key(calloutView, 'Backspace')).toBe(true);
    expect(types(calloutView)).toEqual(['paragraph']);
  });

  it('表格：末行末尾 ↓ 在表格下方补段落、首行开头 ↑ 在上方补段落（front matter 之后）；格内 Mod+Enter 落到表格下方的段落', () => {
    const original = [p('a'), table()];
    const doc = schema.node('doc', null, original);
    const view = build(original, 0);
    view.endOfTextblock = () => true;
    const tableStart = startOf(doc, 1);
    // 首行文字起点 tableStart + 4，末行（第二行）文字末尾 tableStart + 1 + 7 + 1 + 1 + 1 + 1
    select(view, tableStart + 12);
    expect(key(view, 'ArrowDown')).toBe(true);
    expect(types(view)).toEqual(['paragraph', 'table', 'paragraph']);
    expect(view.state.selection.$from.parent.type).toBe(n.paragraph);
    expect(view.state.selection.head).toBe(doc.content.size + 1);
    undo(view.state, view.dispatch);
    expect(view.state.doc.eq(doc)).toBe(true);
    select(view, tableStart + 12);
    expect(key(view, 'Enter', { ctrlKey: true })).toBe(true);
    expect(types(view)).toEqual(['paragraph', 'table', 'paragraph']);
    // 首行开头 ↑：表格是文首块 → 上方补段落；有 front matter → 补在其后；上面是普通段落 → 交给默认移动
    const first = build([table(), p('a')], 4);
    first.endOfTextblock = () => true;
    expect(key(first, 'ArrowUp')).toBe(true);
    expect(types(first)).toEqual(['paragraph', 'table', 'paragraph']);
    expect(first.state.selection.head).toBe(1);
    const withFront = build([front(), table(), p('a')], 2 + 4);
    withFront.endOfTextblock = () => true;
    expect(key(withFront, 'ArrowUp')).toBe(true);
    expect(types(withFront)).toEqual(['front_matter', 'paragraph', 'table', 'paragraph']);
    expect(withFront.state.selection.head).toBe(2);
    const normal = build([p('x'), table(), p('a')], 3 + 4);
    normal.endOfTextblock = () => true;
    expect(types(normal)).toEqual(['paragraph', 'table', 'paragraph']); // 上面是普通段落：不插入，光标上移到它
  });

  it('删掉文档里唯一的表：留一个空段落、光标落进去；一步撤销复原', () => {
    const original = [table()];
    const doc = schema.node('doc', null, original);
    const view = build(original, 4);
    expect(runTableContextAction(view, 'deleteTable')).toBe(true);
    expect(types(view)).toEqual(['paragraph']);
    expect(view.state.selection.head).toBe(1);
    undo(view.state, view.dispatch);
    expect(view.state.doc.eq(doc)).toBe(true);
  });
});
