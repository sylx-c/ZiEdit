// @vitest-environment jsdom
// 两态视图外壳、窗口状态插件与交付保护（009 A 阶段）。
// 外壳在窗口里时必须与 ProseMirror 自己的默认渲染一字不差（可见区逐像素一致的前提），在窗口外只剩空占位；
// 标记变化由 PM 原位重建完成，位置始终准确。这里用一套极小的 schema 把这些机制单独钉住。
import { required } from '../../../../tests/required';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Schema, type Node as ProseMirrorNode } from 'prosemirror-model';
import { EditorState, TextSelection } from 'prosemirror-state';
import { EditorView, type NodeViewConstructor } from 'prosemirror-view';
import { markdownSchema } from '../schema';
import { blockPresented } from './delivery-guard';
import { PLACEHOLDER_CLASS } from './placeholder';
import { CHILD_WINDOW_TYPES, TOP_LEVEL_WINDOW_TYPES, isPresented, windowedNodeViews } from './window-nodeview';
import {
  buildWindowDecorations, isWindowManaged, topBlockIndexAt, topBlockSpan, windowState, windowStateKey, windowStatePlugin, type BlockRange,
} from './window-plugin';

const schema = new Schema({
  nodes: {
    doc: { content: 'block+' },
    paragraph: { content: 'text*', group: 'block', toDOM: () => ['p', 0] },
    heading: { content: 'text*', group: 'block', attrs: { level: { default: 1 } }, toDOM: node => [`h${node.attrs.level}`, 0] },
    // 容器类型名取真实的 blockquote：二级窗口只认得策略表里的容器类型
    blockquote: { content: 'block+', group: 'block', toDOM: () => ['blockquote', 0] },    note: { group: 'block', atom: true, toDOM: () => ['div', { 'data-note': '' }] },
    text: {},
  },
});
const p = (text: string) => schema.nodes.paragraph.create(null, text ? [schema.text(text)] : []);
const h = (level: number, text: string) => schema.nodes.heading.create({ level }, [schema.text(text)]);
const quote = (...children: ProseMirrorNode[]) => schema.nodes.blockquote.create(null, children);
const note = () => schema.nodes.note.create();
const docOf = (...children: ProseMirrorNode[]) => schema.nodes.doc.create(null, children);

const views: EditorView[] = [];
afterEach(() => { views.splice(0).forEach(view => { view.destroy(); }); document.body.replaceChildren(); });

const TYPES = ['paragraph', 'heading', 'blockquote', 'note'];

/**
 * 挂一个带外壳与窗口状态插件的视图。插件从 window 起步（小文档的临时区间就是全部），再经事务设区间——
 * 与真实应用同一路径：外壳挂载时按窗口标记呈现，区间变化时 PM 原位重建。
 */
function mount(doc: ProseMirrorNode, options: { ranges?: BlockRange[]; inner?: Record<string, NodeViewConstructor>; wrapped?: boolean } = {}) {
  const host = document.createElement('div');
  document.body.append(host);
  const view = new EditorView(host, {
    state: EditorState.create({ schema, doc, plugins: options.wrapped === false ? [] : [windowStatePlugin({ initial: 'window' })] }),
    ...(options.wrapped === false ? {} : { nodeViews: windowedNodeViews({ types: TYPES, inner: options.inner }) }),
  });
  views.push(view);
  if (options.ranges) setRanges(view, options.ranges);
  return view;
}

function setRanges(view: EditorView, ranges: BlockRange[]): void {
  view.dispatch(view.state.tr.setMeta(windowStateKey, windowState('window', ranges, view.state.doc, (windowStateKey.getState(view.state)?.generation ?? 0) + 1)));
}

const children = (view: EditorView) => [...view.dom.children] as HTMLElement[];
const isPlaceholder = (element: Element) => element.classList.contains(PLACEHOLDER_CLASS) && (element as HTMLElement).hidden && element.childElementCount === 0;

describe('两态视图外壳：窗口内与默认渲染一字不差', () => {
  it('全部在窗口里时，DOM 与不带外壳的视图逐字节相同，块上没有任何多余属性', () => {
    const doc = docOf(p('甲'), h(2, '乙'), quote(p('内层')), note(), p('丙'));
    const plain = mount(doc, { wrapped: false }), windowed = mount(doc, { ranges: [{ parent: -1, first: 0, last: 5 }] });
    expect(windowed.dom.innerHTML).toBe(plain.dom.innerHTML);
    // 逐块核对属性名：窗口标记不给任何块添属性
    const plainChildren = children(plain);
    children(windowed).forEach((element, index) => { expect(element.getAttributeNames()).toEqual(plainChildren[index].getAttributeNames()); });
  });

  it('窗口外只剩空占位（不建子结构）；窗口内的块按真实结构呈现', () => {
    const view = mount(docOf(p('甲'), h(2, '乙'), p('丙')), { ranges: [{ parent: -1, first: 1, last: 2 }] });
    const [first, second, third] = children(view);
    expect(isPlaceholder(first)).toBe(true);
    expect(second.outerHTML).toBe('<h2>乙</h2>');
    expect(isPlaceholder(third)).toBe(true);
    // 文档模型不受影响：位置与内容照旧
    expect(view.state.doc.childCount).toBe(3);
    expect(view.state.doc.textContent).toBe('甲乙丙');
  });

  it('窗口标记只认那个共享的空属性表：装饰不给 DOM 添属性', () => {
    const doc = docOf(p('a'), p('b'));
    const decorations = buildWindowDecorations(doc, [{ parent: -1, first: 1, last: 2 }]);
    const found = decorations.find() as unknown as Array<{ from: number; to: number; type: { attrs: unknown } }>;
    expect(found).toHaveLength(1);
    expect(found[0].from).toBe(required(topBlockSpan(doc, 1)).from);
    expect(found[0].to).toBe(required(topBlockSpan(doc, 1)).to);
    expect(found[0].type.attrs).toEqual({});
    expect(isPresented(found)).toBe(true);
    expect(isPresented([])).toBe(false);
    expect(isPresented(undefined)).toBe(false);
    expect(isPresented({ members: [[], found] })).toBe(true);
  });

  it('顶层区间只出一条行内装饰，叶子块另加一条节点装饰：条数不随块数涨，窗口里的块照常呈现、DOM 不变', () => {
    const doc = docOf(p('a'), p('b'), h(2, 'c'), note(), p('d'), p('e'));
    const view = mount(doc, { ranges: [{ parent: -1, first: 1, last: 5 }] });
    const found = required(windowStateKey.getState(view.state)).decorations.find() as unknown as Array<{ from: number; to: number; inline: boolean; type: { attrs: unknown } }>;
    // 一条行内装饰盖住第 1–4 块；原子块（叶子）拿不到内部装饰，自己再带一条节点装饰
    expect(found).toHaveLength(2);
    expect(found.filter(decoration => decoration.inline).map(decoration => [decoration.from, decoration.to])).toEqual([[required(topBlockSpan(doc, 1)).from, required(topBlockSpan(doc, 4)).to]]);
    expect(found.filter(decoration => !decoration.inline).map(decoration => [decoration.from, decoration.to])).toEqual([[required(topBlockSpan(doc, 3)).from, required(topBlockSpan(doc, 3)).to]]);
    expect(found.every(decoration => decoration.type.attrs === (found[0].type.attrs))).toBe(true);
    expect(children(view).map(isPlaceholder)).toEqual([true, false, false, false, false, true]);
    expect(children(view)[1].outerHTML).toBe('<p>b</p>');
    expect(children(view)[2].outerHTML).toBe('<h2>c</h2>');
    expect(children(view)[3].outerHTML).toBe('<div data-note=""></div>');
    // 装饰集本身也认得出窗口标记（外壳从块的内部装饰里读）
    expect(isPresented(required(windowStateKey.getState(view.state)).decorations)).toBe(true);
    expect(isPresented(windowState('window', [], doc, 0).decorations)).toBe(false);
  });
});

describe('换窗：标记一变，PM 原位重建', () => {
  it('窗口里的空文本块也真实呈现：没有内容可承接行内标记时由节点装饰换入', () => {
    const view = mount(docOf(p('甲'), p(''), p('丙')), { ranges: [{ parent: -1, first: 1, last: 2 }] });
    expect(children(view).map(isPlaceholder)).toEqual([true, false, true]);
    expect(children(view)[1].tagName).toBe('P');
    expect(isPlaceholder(children(view)[1])).toBe(false);
    setRanges(view, [{ parent: -1, first: 0, last: 1 }]);
    expect(isPlaceholder(children(view)[1])).toBe(true);
    setRanges(view, [{ parent: -1, first: 1, last: 2 }]);
    expect(children(view)[1].tagName).toBe('P');
    expect(isPlaceholder(children(view)[1])).toBe(false);
  });

  it('窗口挪动后：离开窗口的块变占位，进入窗口的块变真实结构，块的顺序与个数不变', () => {
    const view = mount(docOf(p('甲'), h(2, '乙'), p('丙')), { ranges: [{ parent: -1, first: 1, last: 2 }] });
    const before = children(view);
    setRanges(view, [{ parent: -1, first: 2, last: 3 }]);
    const after = children(view);
    expect(after).toHaveLength(3);
    expect(isPlaceholder(after[0])).toBe(true);
    expect(isPlaceholder(after[1])).toBe(true);
    expect(after[2].outerHTML).toBe('<p>丙</p>');
    expect(after[1]).not.toBe(before[1]); // 重建过，不是同一个元素
    expect(windowStateKey.getState(view.state)?.generation).toBe(2);
    // 挪回去：同一个位置又是真实结构
    setRanges(view, [{ parent: -1, first: 1, last: 2 }]);
    expect(children(view)[1].outerHTML).toBe('<h2>乙</h2>');
  });

  it('窗口内的块原地更新，不重建 DOM；标记类型变了才重建，且仍是真实结构', () => {
    const view = mount(docOf(p('甲'), p('乙丙')), { ranges: [{ parent: -1, first: 1, last: 2 }] });
    const element = children(view)[1];
    view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, 5)).insertText('插入'));
    expect(children(view)[1]).toBe(element);
    expect(element.textContent).toBe('乙插入丙');
    expect(isPlaceholder(element)).toBe(false);
    setRanges(view, [{ parent: -1, first: 0, last: 2 }]);
    expect(children(view)[1]).toBe(element); // 本来就在窗口里，不必重建
    setRanges(view, [{ parent: -1, first: 0, last: 1 }]);
    expect(isPlaceholder(children(view)[1])).toBe(true);
  });

  it('整篇呈现（窗口状态为 full）时外壳一律按真实结构呈现', () => {
    const view = mount(docOf(p('甲'), p('乙')));
    view.dispatch(view.state.tr.setMeta(windowStateKey, windowState('full', [], view.state.doc, 1)));
    expect(children(view).map(element => element.outerHTML)).toEqual(['<p>甲</p>', '<p>乙</p>']);
    expect(isWindowManaged(view.state, 0)).toBe(false);
  });
});

describe('不归窗口管的节点按真实结构呈现', () => {
  it('容器里的块：容器没有二级窗口时，里外都是真实结构', () => {
    const view = mount(docOf(quote(p('一'), p('二')), p('外')), { ranges: [{ parent: -1, first: 0, last: 2 }] });
    expect(view.dom.innerHTML).toBe('<blockquote><p>一</p><p>二</p></blockquote><p>外</p>');
    expect(isWindowManaged(view.state, 0)).toBe(true);
    expect(isWindowManaged(view.state, 1)).toBe(false);
  });

  it('二级窗口：容器的直接子块按子区间呈现；选中的子块归窗口管', () => {
    // 子块够多的容器才有二级窗口；它的子块从创建起就带着窗口标记（初始区间覆盖全部子块），之后按区间收窄
    const items = Array.from({ length: 50 }, (_, index) => p(`第 ${index} 项`));
    const container = quote(...items);
    const view = mount(docOf(container, p('外')), { ranges: [{ parent: -1, first: 0, last: 2 }, { parent: 0, first: 1, last: 3 }] });
    const inner = [...required(view.dom.firstElementChild).children] as HTMLElement[];
    expect(inner).toHaveLength(50);
    expect(isPlaceholder(inner[0])).toBe(true);
    expect(inner[1].outerHTML).toBe('<p>第 1 项</p>');
    expect(inner[2].outerHTML).toBe('<p>第 2 项</p>');
    expect(isPlaceholder(inner[3])).toBe(true);
    expect(isPlaceholder(inner[49])).toBe(true);
    expect(isWindowManaged(view.state, 1)).toBe(true);
    expect(isWindowManaged(view.state, 1 + p('第 0 项').nodeSize)).toBe(true);
    // 容器自己归顶层窗口；它的位置区间是整块
    expect(topBlockIndexAt(view.state.doc, 5)).toBe(0);
    expect(topBlockSpan(view.state.doc, 0)).toEqual({ from: 0, to: container.nodeSize });
  });
});

describe('已有 NodeView 的块：真实态原样委托', () => {
  function countingNote() {
    const counts = { created: 0, destroyed: 0, stopped: 0, mutationsIgnored: 0 };
    const createNoteView: NodeViewConstructor = () => {
      counts.created++;
      const dom = document.createElement('div');
      dom.className = 'note-view';
      return {
        dom,
        stopEvent: () => { counts.stopped++; return true; },
        ignoreMutation: () => { counts.mutationsIgnored++; return true; },
        destroy: () => { counts.destroyed++; },
      };
    };
    return { counts, inner: { note: createNoteView } };
  }

  it('窗口里时用内层视图，方法全部委托；离开窗口时内层被销毁，回来时重建', () => {
    const { counts, inner } = countingNote();
    const view = mount(docOf(p('甲'), note(), p('丙')), { ranges: [{ parent: -1, first: 0, last: 3 }], inner });
    expect(counts.created).toBe(1);
    expect(children(view)[1].className).toBe('note-view');
    expect(isPresented(required(windowStateKey.getState(view.state)).decorations.find())).toBe(true);
    setRanges(view, [{ parent: -1, first: 0, last: 1 }]);
    expect(isPlaceholder(children(view)[1])).toBe(true);
    expect(counts.destroyed).toBe(1);
    setRanges(view, [{ parent: -1, first: 1, last: 3 }]);
    expect(children(view)[1].className).toBe('note-view');
    expect(counts.created).toBe(2);
  });
});

describe('文档变化时窗口区间按位置跟随', () => {
  it('在窗口之前插入一块：原窗口里的块跟着后移，仍是窗口里的', () => {
    const view = mount(docOf(p('甲'), p('乙'), p('丙')), { ranges: [{ parent: -1, first: 1, last: 2 }] });
    view.dispatch(view.state.tr.insert(0, p('新')));
    const state = required(windowStateKey.getState(view.state));
    expect(state.ranges).toEqual([{ parent: -1, first: 2, last: 3 }]);
    expect(children(view).map(element => isPlaceholder(element))).toEqual([true, true, false, true]);
    expect(state.decorations.find()).toHaveLength(1);
  });

  it('在窗口末块里输入：窗口不变；删掉窗口里的块：区间随之收拢，不越界', () => {
    const view = mount(docOf(p('甲'), p('乙丙'), p('丁')), { ranges: [{ parent: -1, first: 1, last: 2 }] });
    view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, 5)).insertText('!'));
    expect(required(windowStateKey.getState(view.state)).ranges).toEqual([{ parent: -1, first: 1, last: 2 }]);
    view.dispatch(view.state.tr.delete(3, 3 + p('乙!丙').nodeSize));
    const state = required(windowStateKey.getState(view.state));
    expect(state.ranges).toEqual([{ parent: -1, first: 1, last: 2 }]);
    expect(view.state.doc.childCount).toBe(2);
  });
});

describe('类型清单与真实 schema 对得上', () => {
  it('Markdown 文档可以直接包含的块都在顶层窗口的类型表里；表格行与列表项在二级窗口的类型表里', () => {
    const topLevel = Object.values(markdownSchema.nodes).filter(type => (type.spec.group ?? '').split(/\s+/).includes('block')).map(type => type.name).sort();
    expect(topLevel.every(name => TOP_LEVEL_WINDOW_TYPES.includes(name))).toBe(true);
    expect(['table_row', 'list_item', 'task_item'].every(name => CHILD_WINDOW_TYPES.includes(name))).toBe(true);
  });
});

describe('异步交付保护（contracts/responsive-surface.md §7）', () => {
  it('挂在编辑器里的节点可以接收结果；曾经挂上、后被摘下的不行；从没挂上的（构造期间）不拦', () => {
    const view = mount(docOf(p('甲')), { wrapped: false });
    const paragraph = required(view.dom.querySelector('p'));
    expect(blockPresented(view, paragraph)).toBe(true);
    const fresh = document.createElement('span');
    expect(blockPresented(view, fresh)).toBe(true);
    expect(blockPresented(view, null)).toBe(false);
    paragraph.remove();
    expect(blockPresented(view, paragraph)).toBe(false);
  });

  it('在占位里（不进布局）的节点不算在窗口里', () => {
    const view = mount(docOf(p('甲')), { wrapped: false });
    const holder = document.createElement('div');
    holder.className = PLACEHOLDER_CLASS;
    holder.hidden = true;
    view.dom.append(holder);
    const inside = document.createElement('span');
    holder.append(inside);
    expect(blockPresented(view, inside)).toBe(false);
    expect(blockPresented(view, holder)).toBe(false);
  });
});

describe('挂载开销', () => {
  it('顶层块很多的文档：外壳判定不逐块解析位置（逐块 resolve 是线性扫描，整篇就是平方级，四万块要卡三十多秒）', () => {
    const count = 4000;
    const doc = docOf(...Array.from({ length: count }, (_, index) => index % 2 ? p(`段 ${index}`) : h(2, `标题 ${index}`)));
    const resolve = vi.spyOn(doc, 'resolve');
    const view = mount(doc);
    expect(children(view)).toHaveLength(count);
    expect(resolve.mock.calls.length).toBeLessThan(10);
  });
});
