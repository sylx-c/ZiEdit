// @vitest-environment jsdom
import { required } from '../../../../tests/required';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EditorState } from 'prosemirror-state';
import { EditorView } from 'prosemirror-view';
import { markdownSchema as schema } from '../schema';
import { parseMarkdown } from '../markdown-parser';
import { markdownInputPlugins } from '../input-rules';
import { createTocNodeView } from './toc';
import { markdownHeadings } from '../navigation';
import { TOC_ENTRY_CAP, blockKey, estimateBlockHeight, tocHeightEstimate, HeightMemory, DEFAULT_LAYOUT } from '../window/height-memory';
import { buildRailRows } from '../rail-adapter';
import { attachWindowHost } from '../window/window-plugin';

const SOURCE = ['# 一', '', '## 一点', '', '### 一甲', '', '正文段落', '', '#### 跳级的四级', '', '# 二', '', '## 二点', '', '[TOC]', '', '尾段'].join('\n');

const views: EditorView[] = [];
// jsdom 没有布局：锚点跳转经 scrollIntoView（无实现则补一个空实现， Spy 才挂得上）
Element.prototype.scrollIntoView = Element.prototype.scrollIntoView ?? (() => undefined);
afterEach(() => {
  views.splice(0).forEach(view => { view.destroy(); });
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

function mount(source = SOURCE, editable = true) {
  const host = document.createElement('div');
  const scroller = document.createElement('div');
  scroller.className = 'md-pm-scroll';
  host.append(scroller);
  document.body.append(host);
  const view = new EditorView(scroller, {
    state: EditorState.create({ schema, doc: parseMarkdown(source), plugins: markdownInputPlugins() }),
    editable: () => editable,
  });
  views.push(view);
  return { view, scroller, nav: () => required(view.dom.querySelector<HTMLElement>('nav.md-toc[data-toc]')), links: () => [...view.dom.querySelectorAll<HTMLButtonElement>('.md-toc-link')] };
}
const topItems = (nav: HTMLElement) => [...nav.querySelectorAll(':scope > .md-toc-list > .md-toc-item')] as HTMLElement[];
const childItems = (item: HTMLElement) => [...item.querySelectorAll(':scope > .md-toc-list > .md-toc-item')] as HTMLElement[];
const ownLink = (item: Element) => required(item.querySelector(':scope > .md-toc-link')).textContent;

describe('[TOC] 的 NodeView：按全文标题生成层级目录', () => {
  it('条目按标题顺序排列，嵌套深度跟随标题级别（跳级的标题只比上一条深一级）', () => {
    const { view, nav, links } = mount();
    expect(nav().getAttribute('aria-label')).toBeTruthy();
    expect(links().map(link => link.textContent)).toEqual(['一', '一点', '一甲', '跳级的四级', '二', '二点']);
    const top = topItems(nav());
    expect(top.map(ownLink)).toEqual(['一', '二']);
    expect(top.map(item => item.dataset.level)).toEqual(['1', '1']);
    const second = childItems(top[0]);
    expect(second.map(ownLink)).toEqual(['一点']);
    expect(second[0].dataset.level).toBe('2');
    const third = childItems(second[0]);
    expect(third.map(ownLink)).toEqual(['一甲']);
    expect(third[0].dataset.level).toBe('3');
    const fourth = childItems(third[0]);
    expect(fourth.map(ownLink)).toEqual(['跳级的四级']);
    expect(fourth[0].dataset.level).toBe('4');
    expect(childItems(top[1]).map(ownLink)).toEqual(['二点']);
    // 目录是原子节点：条目是目录自己的 DOM（不在任何标题里），文档内容不因目录多出文字
    expect(links().every(link => !link.closest('h1,h2,h3,h4,h5,h6') && link.closest('nav.md-toc') !== null)).toBe(true);
    expect(view.state.doc.textContent.split('一甲')).toHaveLength(2);
  });

  it('跳级的标题（h1 之后直接是 h3）只比上一条深一级；回到更浅的级别时是那一层的兄弟', () => {
    const { nav, links } = mount('# 一\n\n### 一甲\n\n## 一点\n\n# 二\n\n[TOC]\n');
    expect(links().map(link => link.textContent)).toEqual(['一', '一甲', '一点', '二']);
    const top = topItems(nav());
    expect(top.map(ownLink)).toEqual(['一', '二']);
    // h3 紧跟 h1：嵌在「一」之下一层；随后的 h2 与它同层（而不是跑回顶层或再深一层）
    expect([...top[0].querySelectorAll(':scope > .md-toc-list > .md-toc-item')].map(ownLink)).toEqual(['一甲', '一点']);
  });

  it('标题在别处增删改后目录跟着更新；标题只是挪了位置（在它前面插入段落）时不重建 DOM', () => {
    const { view, links, nav } = mount();
    const first = markdownHeadings(view.state.doc)[0];
    const before = links()[0];
    // 在第一个标题之前插入一个段落：标题的文字与级别不变，只是位置后移——目录不必重建
    view.dispatch(view.state.tr.insert(0, schema.nodes.paragraph.create(null, schema.text('前言'))));
    const shifted = markdownHeadings(view.state.doc)[0];
    expect(shifted.text).toBe(first.text);
    expect(shifted.position).toBeGreaterThan(first.position);
    expect(links()[0]).toBe(before);
    expect(topItems(nav())).toHaveLength(2);
    // 改标题文字：条目换成新的
    view.dispatch(view.state.tr.insertText('改', shifted.position + 1));
    expect(links()[0].textContent).toBe('改一');
    expect(links()[0]).not.toBe(before);
    // 删掉最后一个标题所在的块
    const beforeDelete = markdownHeadings(view.state.doc);
    const last = beforeDelete[beforeDelete.length - 1];
    view.dispatch(view.state.tr.delete(last.position - 1, last.position + required(view.state.doc.nodeAt(last.position)).nodeSize));
    expect(links().map(link => link.textContent)).toEqual(['改一', '一点', '一甲', '跳级的四级', '二']);
    // 末尾新增一个三级标题：接在「二」之下
    view.dispatch(view.state.tr.insert(view.state.doc.content.size, schema.nodes.heading.create({ level: 3 }, schema.text('新标题'))));
    expect(links()[links().length - 1].textContent).toBe('新标题');
    const tops = topItems(nav());
    expect(tops.map(ownLink)).toEqual(['改一', '二']);
    expect(childItems(tops[1]).map(ownLink)).toEqual(['新标题']);
  });

  it('点击条目：光标落到对应标题、标题平滑滚到视口顶；按下不夺焦', () => {
    const scrolled: Array<[Element, ScrollIntoViewOptions | undefined]> = [];
    vi.spyOn(Element.prototype, 'scrollIntoView').mockImplementation(function (this: Element, arg?: boolean | ScrollIntoViewOptions) {
      scrolled.push([this, typeof arg === 'object' ? arg : undefined]);
    });
    const { view, links } = mount();
    const docBefore = view.state.doc;
    const second = links()[4]; // 「二」
    const pressed = new MouseEvent('mousedown', { bubbles: true, cancelable: true });
    second.dispatchEvent(pressed);
    expect(pressed.defaultPrevented).toBe(true);
    second.click();
    const heading = markdownHeadings(docBefore)[4];
    expect(heading.text).toBe('二');
    expect(view.state.selection.from).toBe(heading.position + 1);
    expect(scrolled).toHaveLength(1);
    expect(scrolled[0][0]).toBe(view.nodeDOM(heading.position));
    expect(scrolled[0][1]).toMatchObject({ block: 'start', behavior: 'smooth' });
    expect(view.state.doc).toBe(docBefore); // 跳转不改文档
  });

  it('文档窗口化时：目标块先经窗口控制器呈现，再滚动', () => {
    vi.spyOn(Element.prototype, 'scrollIntoView').mockImplementation(() => {});
    const { view, links } = mount();
    const host = { trackDocument: vi.fn(), scheduleSync: vi.fn(), destroy: vi.fn(), revealPosition: vi.fn(() => 0) };
    attachWindowHost(view, host);
    const heading = markdownHeadings(view.state.doc)[1];
    links()[1].click();
    expect(host.revealPosition).toHaveBeenCalledExactlyOnceWith(heading.position);
    attachWindowHost(view, null);
  });

  it('宿主可用 onNavigate 接管跳转；只读的渲染预览里目录照样可点', () => {
    const onNavigate = vi.fn();
    const host = document.createElement('div');
    document.body.append(host);
    const view = new EditorView(host, {
      state: EditorState.create({ schema, doc: parseMarkdown('[TOC]\n\n# 甲\n\n## 乙\n'), plugins: markdownInputPlugins() }),
      nodeViews: { toc: createTocNodeView({ onNavigate }) }, // 直接属性里的构造器优先于插件提供的
      editable: () => false,
    });
    views.push(view);
    const links = [...view.dom.querySelectorAll<HTMLButtonElement>('.md-toc-link')];
    expect(links.map(link => link.textContent)).toEqual(['甲', '乙']);
    links[1].click();
    expect(onNavigate).toHaveBeenCalledExactlyOnceWith(1);
    expect(view.dom.querySelector('nav.md-toc')).not.toBeNull();
  });

  it('没有标题时给出空提示；标题超过上限时只列出前一部分并注明余量', () => {
    const empty = mount('[TOC]\n\n只有正文');
    expect(empty.nav().querySelector('.md-toc-empty')?.textContent).toBeTruthy();
    expect(empty.links()).toHaveLength(0);
    const many = Array.from({ length: TOC_ENTRY_CAP + 7 }, (_, index) => `## 标题 ${index + 1}`).join('\n\n');
    const capped = mount(`[TOC]\n\n${many}`);
    expect(capped.links()).toHaveLength(TOC_ENTRY_CAP);
    const more = required(capped.nav().querySelector<HTMLElement>('.md-toc-more'));
    expect(more.hidden).toBe(false);
    expect(more.textContent).toContain(String(7));
  });
});

describe('目录块的高度记忆', () => {
  it('目录不进跨文档高度缓存：键固定、实测值写不进去也读不出来；占位高度按标题数估算并按视口高度封顶', () => {
    const tocA = required(parseMarkdown('[TOC]\n\n# 甲').firstChild);
    const tocB = required(parseMarkdown('[TOC]\n\n# 一\n\n## 二\n\n# 三').firstChild);
    expect(blockKey(tocA)).toBe(blockKey(tocB));
    const memory = new HeightMemory();
    memory.remember(blockKey(tocA), 480);
    expect(memory.get(blockKey(tocA))).toBeUndefined();
    expect(memory.has(blockKey(tocA))).toBe(false);
    expect(memory.size).toBe(0);
    // 纯节点估算（看不到全文）保持 0：窗口控制器单独按标题数估
    expect(estimateBlockHeight(tocA)).toBe(0);
    const line = DEFAULT_LAYOUT.fontSizePx * DEFAULT_LAYOUT.lineHeight;
    // 没有标题时目录是一行空提示：仍按一行估
    expect(tocHeightEstimate(0, DEFAULT_LAYOUT, 800)).toBeCloseTo(line + 18, 6);
    expect(tocHeightEstimate(3, DEFAULT_LAYOUT, 800)).toBeCloseTo(3 * line + 18, 6);
    expect(tocHeightEstimate(TOC_ENTRY_CAP + 999, DEFAULT_LAYOUT, 800)).toBe(400); // 视口一半封顶
    expect(tocHeightEstimate(3, DEFAULT_LAYOUT, 0)).toBeCloseTo(3 * line + 18, 6); // 量不到视口时按内容
    // 右轨采样：目录按正文行计（不再是「无字可读」的空块）
    expect(required(buildRailRows(tocA)[0]).kind).toBe('text');
  });
});
