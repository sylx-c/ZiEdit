// @vitest-environment jsdom
// Markdown 编辑体验对齐（US3）的集成契约：全部经真实的内核与渲染面（ProseMirror 文档 + 应用自己的 NodeView）验证，
// 每一项都落到「界面上的动作 → 文档 → 写回的 Markdown」这条链上，并保证没有改动的文档一字不差地写回。
// 覆盖：目录、任务列表、表格（对齐 / 移动 / 增删）、提示块、脚注双向跳转、可编辑的 Front Matter、
// 公式与图表的实时预览、输入规则、智能粘贴、安全的高格式复制、专注 / 打字机模式、字数统计弹层、往返保真。
import { required } from './required';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Node as PMNode } from 'prosemirror-model';
import { TextSelection, type EditorState } from 'prosemirror-state';
import type { EditorView } from 'prosemirror-view';
import { createMarkdownKernel, MarkdownSurface } from '../src/markdown-view/pm/view';
import { parseMarkdown } from '../src/markdown-view/pm/markdown-parser';
import { serializeMarkdown } from '../src/markdown-view/pm/markdown-writer';
import { looksLikeMarkdown, pasteClipboardText, selectionHtml } from '../src/markdown-view/pm/clipboard';
import { toggleWordCountPopover, refreshWordCountPopover } from '../src/shell/chrome';
import { t } from '../src/common/i18n';

// 公式 / 图表的排版引擎体量大且离线加载：这里换成可控的替身（合法源码给出一段标记，非法源码给出错误）
vi.mock('../src/markdown-view/render-service', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/markdown-view/render-service')>();
  return {
    ...actual,
    cachedRender: () => undefined,
    requestRender: vi.fn(async (block: { kind: string; source: string }) => {
      if (/\\error/.test(block.source)) return { error: `syntax error in ${block.kind}` };
      const escapeMarkup = (text: string): string => text.replace(/[&<>]/g, char => (required({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[char])));
      return { html: `<div class="fake-render" data-kind="${block.kind}">${escapeMarkup(block.source)}</div>` };
    }),
  };
});

Range.prototype.getClientRects = Range.prototype.getClientRects ?? (() => [] as unknown as DOMRectList);
// jsdom 没有布局：事务里的 scrollToSelection 会量光标所在文字的范围矩形，给零矩形（量不出位置就不滚）
const ZERO_RECT = { top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0, x: 0, y: 0, toJSON: () => ({}) } as DOMRect;
Range.prototype.getBoundingClientRect = Range.prototype.getBoundingClientRect ?? (() => ZERO_RECT);
const scrollIntoView = vi.fn();
Element.prototype.scrollIntoView = scrollIntoView as unknown as Element['scrollIntoView'];

const mounted: Array<{ surface: MarkdownSurface }> = [];
afterEach(() => {
  for (const { surface } of mounted) surface.destroy();
  mounted.length = 0;
  document.body.replaceChildren();
  scrollIntoView.mockClear();
  vi.restoreAllMocks();
});

function mount(source: string, mode: 'md' | 'wysiwyg' = 'wysiwyg') {
  const host = document.createElement('div');
  document.body.append(host);
  // createMarkdownKernel 固定用 writeMarkdown 落盘，调用方传不传 write 都不会生效：不传，别让类型检查误以为它在被测
  const kernel = createMarkdownKernel({ mode, source });
  const surface = new MarkdownSurface(host, 'C:\\doc.md', kernel);
  mounted.push({ surface });
  const view = required(kernel.view);
  return { host, kernel, surface, view };
}
type Doc = EditorState['doc'];
/** 第 nth 个（从 0 起）指定类型的节点及其文档位置。 */
function nodeAt(doc: Doc, name: string, nth = 0): { node: PMNode; pos: number } {
  let seen = 0;
  let found: { node: PMNode; pos: number } | undefined;
  doc.descendants((node, pos) => {
    if (found) return false;
    if (node.type.name !== name) return true;
    if (seen++ === nth) { found = { node, pos }; return false; }
    return true;
  });
  if (!found) throw new Error(`文档里没有第 ${nth} 个 ${name} 节点`);
  return found;
}
const typesOf = (doc: Doc): string[] => { const names: string[] = []; doc.descendants(node => { names.push(node.type.name); return true; }); return names; };
/** 把光标放进某个块的开头（块内容第一个字符之后）。 */
function caretIn(view: EditorView, name: string, nth = 0): void {
  const { pos } = nodeAt(view.state.doc, name, nth);
  view.focus();
  // near：容器块（引用、列表项、提示块）落到它里面第一个文字块的起点，文字块就是自己的起点
  view.dispatch(view.state.tr.setSelection(TextSelection.near(view.state.doc.resolve(Math.min(view.state.doc.content.size, pos + 1)))));
  expect(view.state.selection.$from.parent.isTextblock).toBe(true);
}
/** 走输入规则键入文字，一次一个字符（与真实键入同一条路径：先问 handleTextInput，没人接才直接插入）。
 *  逐字符是必要的：行内规则只在收尾定界符刚键入的那一刻触发，整串一次送入就错过了。 */
function type(view: EditorView, text: string): void {
  view.focus();
  for (const char of text) {
    let handled = false;
    view.someProp('handleTextInput', handler => {
      handled = Boolean(handler(view, view.state.selection.from, view.state.selection.to, char, () => view.state.tr.insertText(char)));
      return handled;
    });
    if (!handled) view.dispatch(view.state.tr.insertText(char));
  }
}
/** 按一个键（经编辑器的键位处理）。返回是否被处理。 */
function press(view: EditorView, key: string, init: KeyboardEventInit = {}): boolean {
  let handled = false;
  view.someProp('handleKeyDown', handler => { handled = Boolean(handler(view, new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init }))); return handled; });
  return handled;
}
const click = (target: Element, init: MouseEventInit = {}): MouseEvent => {
  const event = new MouseEvent('click', { bubbles: true, cancelable: true, ...init });
  target.dispatchEvent(event);
  return event;
};
const q = <T extends Element = HTMLElement>(root: ParentNode, selector: string): T => {
  const found = root.querySelector<T>(selector);
  expect(found, `应有 ${selector}`).not.toBeNull();
  return required(found);
};

// ── 目录 ──

describe('目录 [TOC]', () => {
  const source = ['[TOC]', '', '# 一', '', '## 一点一', '', '### 很深', '', '## 一点二', '', '# 二', '', '正文'].join('\n');

  it('渲染成按层级嵌套的目录；点击条目把光标送到对应标题并滚过去；没有改动时原样写回', () => {
    const { host, view, kernel } = mount(source, 'md');
    const toc = q(host, 'nav.md-toc[data-toc]');
    const links = [...toc.querySelectorAll<HTMLButtonElement>('.md-toc-link')];
    expect(links.map(link => link.textContent)).toEqual(['一', '一点一', '很深', '一点二', '二']);
    // 层级：一级标题是根列表的直接子项；二级挂在「一」之下；跳级的三级只比上一条深一级
    expect([...toc.querySelectorAll<HTMLLIElement>(':scope > ul.md-toc-list > li')].map(item => item.dataset.level)).toEqual(['1', '1']);
    expect(required(required(required(required(required(links[1]).closest('li')).closest('ul')).closest('li')).querySelector(':scope > .md-toc-link')).textContent).toBe('一');
    expect(required(required(required(required(links[2]).closest('ul')).closest('li')).querySelector(':scope > .md-toc-link')).textContent).toBe('一点一');
    expect(required(required(links[2]).closest('li')).dataset.level).toBe('3');
    // 目录自己不是可编辑内容：读屏名称齐全
    expect(toc.getAttribute('aria-label')).toBe(t('md.toc'));
    expect(toc.contentEditable).toBe('false');
    expect(kernel.getMarkdown()).toBe(source);

    scrollIntoView.mockClear();
    click(links[3]); // 「一点二」
    expect(scrollIntoView).toHaveBeenCalledTimes(1);
    const { pos } = nodeAt(view.state.doc, 'heading', 3);
    expect(scrollIntoView.mock.instances[0]).toBe(view.nodeDOM(pos));
    expect(view.state.selection.from).toBeGreaterThan(pos);
    expect(view.state.selection.from).toBeLessThanOrEqual(pos + nodeAt(view.state.doc, 'heading', 3).node.nodeSize);
    click(links[0]);
    expect(view.state.selection.from).toBe(nodeAt(view.state.doc, 'heading', 0).pos + 1);
  });

  it('标题增删改后目录随之更新（目录节点自己没变）；文档没有标题时给出空态', () => {
    const { host, view } = mount(source);
    const toc = q(host, 'nav.md-toc');
    // 改标题文字
    const heading = nodeAt(view.state.doc, 'heading', 1);
    view.dispatch(view.state.tr.insertText('改', heading.pos + 1));
    expect([...toc.querySelectorAll('.md-toc-link')].map(link => link.textContent)).toEqual(['一', '改一点一', '很深', '一点二', '二']);
    // 在目录之前插入内容：标题的位置都变了，但标题表（层级与文字）没变——目录不重建
    const listAfterRename = toc.querySelector('ul.md-toc-list');
    view.dispatch(view.state.tr.insertText('  ', 0));
    expect(toc.querySelector('ul.md-toc-list')).toBe(listAfterRename);
    expect([...toc.querySelectorAll('.md-toc-link')].map(link => link.textContent)).toEqual(['一', '改一点一', '很深', '一点二', '二']);
    // 删掉全部标题：空态
    for (let index = 4; index >= 0; index--) {
      const target = nodeAt(view.state.doc, 'heading', index);
      view.dispatch(view.state.tr.delete(target.pos, target.pos + target.node.nodeSize));
    }
    expect(toc.querySelector('.md-toc-link')).toBeNull();
    expect(toc.querySelector('.md-toc-empty')?.textContent).toBe(t('md.tocEmpty'));
  });

  it('输入规则：段落里键入 [toc] 回车换成目录块，后面留一个空段落给光标', () => {
    const { view } = mount('');
    type(view, '[toc]');
    expect(view.state.doc.firstChild?.type.name).toBe('paragraph');
    expect(press(view, 'Enter')).toBe(true);
    expect([view.state.doc.child(0)?.type.name, view.state.doc.child(1)?.type.name]).toEqual(['toc', 'paragraph']);
    expect(view.state.selection.$from.parent.type.name).toBe('paragraph');
  });
});

// ── 任务列表 ──

describe('任务列表', () => {
  const source = '- [ ] 买菜\n- [x] 做饭\n- 普通项';

  it('单击复选框翻转完成状态并写回 Markdown；撤销一步复原；redo 再翻回去', () => {
    const { host, view, kernel } = mount(source);
    const items = [...host.querySelectorAll<HTMLLIElement>('li.md-task-item')];
    expect(items.map(item => item.dataset.task)).toEqual(['unchecked', 'checked']);
    const boxes = items.map(item => q<HTMLInputElement>(item, 'input.md-task-check'));
    expect(boxes.map(box => box.checked)).toEqual([false, true]);
    expect(boxes[0].disabled).toBe(false);
    expect(required(required(items[1]).querySelector('.md-task-body')).textContent).toBe('做饭'); // 项内正文照旧可编辑
    click(boxes[0]);
    expect(boxes[0].checked).toBe(true);
    expect(items[0].dataset.task).toBe('checked');
    expect(kernel.getMarkdown()).toBe('- [x] 买菜\n- [x] 做饭\n- 普通项');
    click(boxes[1]);
    expect(kernel.getMarkdown()).toBe('- [x] 买菜\n- [ ] 做饭\n- 普通项');
    // 两次点击是两个撤销步
    view.focus();
    press(view, 'z', { ctrlKey: true });
    expect(kernel.getMarkdown()).toBe('- [x] 买菜\n- [x] 做饭\n- 普通项');
    press(view, 'z', { ctrlKey: true });
    expect(kernel.getMarkdown()).toBe(source);
    press(view, 'y', { ctrlKey: true });
    expect(kernel.getMarkdown()).toBe('- [x] 买菜\n- [x] 做饭\n- 普通项');
    // 读屏名称是任务文字
    expect(boxes[1].getAttribute('aria-label')).toBe('做饭');
  });

  it('渲染预览里复选框禁用（只读面不改文档）；切到即时渲染后同一个复选框变为可用', () => {
    const { host, kernel } = mount(source, 'md');
    const box = q<HTMLInputElement>(host, 'li.md-task-item input.md-task-check');
    expect(box.disabled).toBe(true);
    click(box);
    expect(kernel.getMarkdown()).toBe(source);
    kernel.setMode('wysiwyg');
    expect(box.disabled).toBe(false);
    expect(q(host, 'li.md-task-item').dataset.editable).toBe('true');
  });

  it('输入规则：键入「- [ ] 」得到任务项，「- [x] 」直接是已完成', () => {
    const { view } = mount('');
    type(view, '- [ ] ');
    expect(view.state.doc.firstChild?.type.name).toBe('bullet_list');
    expect(nodeAt(view.state.doc, 'task_item').node.attrs.checked).toBe(false);
    const second = mount('');
    type(second.view, '- [x] ');
    expect(nodeAt(second.view.state.doc, 'task_item').node.attrs.checked).toBe(true);
  });
});

// ── 表格 ──

describe('表格：对齐、移动、增删与复制（右键菜单的动作经表面回到编辑器）', () => {
  const source = ['| 甲 | 乙 | 丙 |', '| --- | ---: | --- |', '| 1 | 2 | 3 |', '| 4 | 5 | 6 |'].join('\n');
  /** 把光标放进第 row 行（含表头行）、第 col 列的单元格里。 */
  function caretInCell(view: EditorView, row: number, col: number): HTMLElement {
    const { pos } = nodeAt(view.state.doc, 'table');
    const table = required(view.state.doc.nodeAt(pos));
    const cell = table.child(row).child(col);
    let offset = pos + 1;
    for (let r = 0; r < row; r++) offset += table.child(r).nodeSize;
    offset += 1; // 进入行
    for (let c = 0; c < col; c++) offset += table.child(row).child(c).nodeSize;
    view.focus();
    view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, offset + 2))); // +1 进单元格，+1 进段落
    expect(view.state.selection.$from.parent.textContent).toBe(cell.textContent);
    return required(view.nodeDOM(offset)) as HTMLElement;
  }

  it('落点判别：单元格内 → inTable 与该列的对齐方式；表格外 → 不是表格', () => {
    // 只读面按 DOM 选区判别落点（可编辑面还会先按坐标把选区落到点击处，无布局的测试环境量不出坐标）
    const { surface, host } = mount(source + '\n\n表后的段落', 'md');
    const place = (container: Element): void => {
      const range = document.createRange();
      range.selectNodeContents(container.tagName === 'P' ? container : q(container, 'p'));
      const selection = required(window.getSelection());
      selection.removeAllRanges();
      selection.addRange(range);
    };
    const cells = [...host.querySelectorAll('table tr:nth-child(2) > *')];
    place(cells[1]);
    const hit = surface.contextHitAt(0, 0, cells[1]);
    expect(hit).toMatchObject({ mode: 'md', inTable: true, tableAlign: 'right', codeBlock: null, image: null, link: null });
    expect(hit.hasSelection).toBe(true); // 判别时读屏上的选区（复制类动作据此决定可用）
    place(cells[2]);
    expect(surface.contextHitAt(0, 0, cells[2]).tableAlign).toBeNull(); // 「丙」列没有指定对齐
    place(required([...host.querySelectorAll('p')].at(-1))); // 表格之后的那一段
    expect(surface.contextHitAt(0, 0).inTable).toBe(false);
    required(window.getSelection()).removeAllRanges();
  });

  it('列对齐写回分隔行；插行插列、移动行列、删行删列删表都落进 Markdown', () => {
    const { surface } = mount(source);
    const view = required(surface.kernel.view);
    const md = (): string => surface.kernel.getMarkdown();
    const head = '| 甲 | 乙 | 丙 |\n| --- | ---: | --- |\n';
    // 移动行列之后光标仍停在原来的那一格内容上（选区跟着内容走）
    const caretText = (): string => view.state.selection.$from.parent.textContent;
    // —— 列对齐作用于光标所在的那一列，写回分隔行 ——
    caretInCell(view, 1, 1);
    surface.execContextAction({ table: 'alignLeft' });
    expect(md()).toBe('| 甲 | 乙 | 丙 |\n| --- | :--- | --- |\n| 1 | 2 | 3 |\n| 4 | 5 | 6 |');
    surface.execContextAction({ table: 'alignCenter' });
    expect(md()).toBe('| 甲 | 乙 | 丙 |\n| --- | :---: | --- |\n| 1 | 2 | 3 |\n| 4 | 5 | 6 |');
    surface.execContextAction({ table: 'alignRight' }); // 回到原样
    expect(md()).toBe(source);
    // —— 行：下方插行；行移动（空行也是数据行，数据行不会越过表头）——
    surface.execContextAction({ table: 'rowBelow' }); // 光标在「1 2 3」行 → 它的下面
    expect(md()).toBe(head + '| 1 | 2 | 3 |\n|  |  |  |\n| 4 | 5 | 6 |');
    caretInCell(view, 1, 1);
    surface.execContextAction({ table: 'moveRowDown' });
    expect(md()).toBe(head + '|  |  |  |\n| 1 | 2 | 3 |\n| 4 | 5 | 6 |');
    expect(caretText()).toBe('2');
    caretInCell(view, 3, 0);
    surface.execContextAction({ table: 'moveRowUp' });
    expect(md()).toBe(head + '|  |  |  |\n| 4 | 5 | 6 |\n| 1 | 2 | 3 |');
    expect(caretText()).toBe('4');
    caretInCell(view, 1, 0); // 第一数据行
    surface.execContextAction({ table: 'moveRowUp' });
    expect(md()).toBe(head + '|  |  |  |\n| 4 | 5 | 6 |\n| 1 | 2 | 3 |'); // 表头之上无处可去
    caretInCell(view, 0, 0); // 表头行同样不动
    surface.execContextAction({ table: 'moveRowUp' });
    expect(md()).toBe(head + '|  |  |  |\n| 4 | 5 | 6 |\n| 1 | 2 | 3 |');
    // —— 列：左侧插列、左移、右侧插列、删列 ——
    caretInCell(view, 2, 1);
    surface.execContextAction({ table: 'colLeft' });
    expect(md()).toBe('| 甲 |  | 乙 | 丙 |\n| --- | --- | ---: | --- |\n|  |  |  |  |\n| 4 |  | 5 | 6 |\n| 1 |  | 2 | 3 |');
    caretInCell(view, 2, 2);
    surface.execContextAction({ table: 'moveColLeft' }); // 「乙」列连同它的对齐一起左移
    expect(md()).toBe('| 甲 | 乙 |  | 丙 |\n| --- | ---: | --- | --- |\n|  |  |  |  |\n| 4 | 5 |  | 6 |\n| 1 | 2 |  | 3 |');
    expect(caretText()).toBe('5');
    surface.execContextAction({ table: 'colRight' });
    expect(md()).toBe('| 甲 | 乙 |  |  | 丙 |\n| --- | ---: | --- | --- | --- |\n|  |  |  |  |  |\n| 4 | 5 |  |  | 6 |\n| 1 | 2 |  |  | 3 |');
    caretInCell(view, 3, 3);
    surface.execContextAction({ table: 'deleteCol' });
    expect(md()).toBe('| 甲 | 乙 |  | 丙 |\n| --- | ---: | --- | --- |\n|  |  |  |  |\n| 4 | 5 |  | 6 |\n| 1 | 2 |  | 3 |');
    caretInCell(view, 2, 0);
    surface.execContextAction({ table: 'colRight' }); // 右侧插列：光标留在原来的那一格
    expect(md()).toBe('| 甲 |  | 乙 |  | 丙 |\n| --- | --- | ---: | --- | --- |\n|  |  |  |  |  |\n| 4 |  | 5 |  | 6 |\n| 1 |  | 2 |  | 3 |');
    expect(caretText()).toBe('4');
    caretInCell(view, 3, 1); // 刚插进来的空列
    surface.execContextAction({ table: 'deleteCol' });
    expect(md()).toBe('| 甲 | 乙 |  | 丙 |\n| --- | ---: | --- | --- |\n|  |  |  |  |\n| 4 | 5 |  | 6 |\n| 1 | 2 |  | 3 |');
    // —— 删行、删表 ——
    caretInCell(view, 3, 0);
    surface.execContextAction({ table: 'deleteRow' });
    expect(md()).toBe('| 甲 | 乙 |  | 丙 |\n| --- | ---: | --- | --- |\n|  |  |  |  |\n| 4 | 5 |  | 6 |');
    caretInCell(view, 1, 1);
    surface.execContextAction({ table: 'deleteTable' });
    expect(md()).not.toContain('| 甲');
    expect(typesOf(view.state.doc)).not.toContain('table');
  });

  it('复制表格为 Markdown：走应用的统一剪贴板通道；只读的渲染预览里照样可复制，改写类动作一律无效', async () => {
    const { setClipboardWriteSink } = await import('../src/common/clipboard');
    const copied: string[] = [];
    setClipboardWriteSink(async text => { copied.push(text); return true; });
    try {
      const editable = mount(source);
      const cell = caretInCell(required(editable.kernel.view), 0, 0);
      expect(editable.surface.contextHitAt(0, 0, cell).inTable).toBe(true);
      expect(await editable.surface.execContextAction('copyTable')).toBe(true);
      expect(copied).toEqual([source]);
      const preview = mount(source, 'md');
      // 只读面按 DOM 选区判别落点：把选区放进第一格
      const firstCell = q(preview.host, 'table td, table th');
      const range = document.createRange();
      range.selectNodeContents(q(firstCell, 'p'));
      const selection = required(window.getSelection());
      selection.removeAllRanges();
      selection.addRange(range);
      expect(preview.surface.contextHitAt(0, 0, firstCell).inTable).toBe(true);
      expect(await preview.surface.execContextAction('copyTable')).toBe(true);
      expect(copied.at(-1)).toBe(source);
      selection.removeAllRanges();
      for (const action of ['alignLeft', 'rowAbove', 'colRight', 'moveRowDown', 'deleteRow', 'deleteTable'] as const) {
        expect(preview.surface.execContextAction({ table: action })).toBe(false);
      }
      expect(preview.kernel.getMarkdown()).toBe(source);
    } finally { setClipboardWriteSink(undefined); }
  });
});

// ── 提示块 ──

describe('提示块（Callout）', () => {
  const label = (type: string): string => t(`md.callout${type}Label`);

  it('按类型着色并带类型名与自绘图标；正文照旧可编辑；没有改动时原样写回', () => {
    const source = '> [!WARNING]\n> 注意事项\n>\n> 第二段\n\n正文';
    const { host, kernel } = mount(source);
    const callout = q(host, 'blockquote.md-callout[data-callout="warning"]');
    expect(q(callout, '.md-callout-label').textContent).toBe(label('WARNING'));
    const glyph = q<SVGSVGElement>(callout, '.md-callout-icon svg');
    expect(glyph.namespaceURI).toBe('http://www.w3.org/2000/svg'); // 线条必须画在 SVG 命名空间里才渲染得出来
    expect(glyph.getAttribute('viewBox')).toBe('0 0 16 16');
    expect(glyph.firstElementChild).not.toBeNull();
    expect(required(glyph.querySelector('path, circle')).namespaceURI).toBe('http://www.w3.org/2000/svg');
    expect(q(callout, '.md-callout-title').contentEditable).toBe('false'); // 标题行不进文档内容
    expect(q(callout, '.md-callout-body').textContent).toContain('注意事项');
    expect(kernel.getMarkdown()).toBe(source);
  });

  it('五种类型两两互转：换类型只重画标题与配色，正文区的 DOM 不重建', () => {
    const { host, surface } = mount('> [!NOTE]\n> 内容');
    const view = required(surface.kernel.view);
    const callout = q(host, 'blockquote.md-callout');
    const body = q(callout, '.md-callout-body');
    caretIn(view, 'callout');
    for (const type of ['TIP', 'IMPORTANT', 'WARNING', 'CAUTION', 'NOTE'] as const) {
      expect(surface.execContextAction({ format: `callout:${type}` })).toBe(true);
      expect(callout.getAttribute('data-callout')).toBe(type.toLowerCase());
      expect(q(callout, '.md-callout-label').textContent).toBe(label(type));
      expect(q(callout, '.md-callout-body')).toBe(body);
      expect(surface.kernel.getMarkdown()).toBe(`> [!${type}]\n> 内容`);
    }
  });

  it('普通段落 → 提示块 →（再按同类型）回到普通段落；引用 → 指定类型的提示块', () => {
    const { surface } = mount('一段正文\n\n> 引用');
    const view = required(surface.kernel.view);
    caretIn(view, 'paragraph', 0);
    expect(surface.execContextAction({ format: 'callout:TIP' })).toBe(true);
    expect(surface.kernel.getMarkdown()).toBe('> [!TIP]\n> 一段正文\n\n> 引用');
    expect(surface.execContextAction({ format: 'callout:TIP' })).toBe(true); // 再按一次解除
    expect(surface.kernel.getMarkdown()).toBe('一段正文\n\n> 引用');
    caretIn(view, 'blockquote'); // 引用里的段落：这一层引用直接变成提示块，不往外套
    surface.execContextAction({ format: 'callout:IMPORTANT' });
    expect(surface.kernel.getMarkdown()).toBe('一段正文\n\n> [!IMPORTANT]\n> 引用');
  });

  it('输入规则：段落里键入「> [!tip] 」整段变成提示块；已在引用里时键入「[!note] 」把引用变成提示块', () => {
    const first = mount('');
    type(first.view, '> [!tip] ');
    expect(first.view.state.doc.firstChild?.type.name).toBe('callout');
    expect(first.view.state.doc.firstChild?.attrs.type).toBe('TIP');
    type(first.view, '写在提示块里');
    expect(first.kernel.getMarkdown()).toBe('> [!TIP]\n> 写在提示块里\n'); // 新文档以换行结尾
    const second = mount('');
    type(second.view, '> ');
    expect(second.view.state.doc.firstChild?.type.name).toBe('blockquote');
    type(second.view, '[!note] ');
    expect(second.view.state.doc.firstChild?.type.name).toBe('callout');
    expect(second.view.state.doc.firstChild?.attrs.type).toBe('NOTE');
  });
});

// ── 脚注 ──

describe('脚注：引用与定义双向跳转', () => {
  const source = '正文里有一个引用[^1]，还有[^note]。\n\n[^1]: 第一条脚注\n\n[^note]: 第二条脚注';

  it('引用与返回标记是可聚焦的控件；点击互相跳到对方的节点，不改动正文选区', () => {
    const { host, view, kernel } = mount(source, 'md');
    const refs = [...host.querySelectorAll<HTMLElement>('sup[data-footnote-ref]')];
    expect(refs.map(ref => [ref.getAttribute('data-footnote-ref'), ref.getAttribute('role'), ref.tabIndex])).toEqual([['1', 'link', 0], ['note', 'link', 0]]);
    expect(refs.map(ref => ref.textContent)).toEqual(['[1]', '[note]']); // 读屏与肉眼看到的就是脚注标记本身
    const backs = [...host.querySelectorAll<HTMLButtonElement>('button.md-footnote-back[data-footnote-back]')];
    expect(backs.map(back => back.getAttribute('data-footnote-back'))).toEqual(['1', 'note']);
    expect(kernel.getMarkdown()).toBe(source);

    view.focus();
    view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, 1)));
    const selectionBefore = view.state.selection.from;
    const refPos = nodeAt(view.state.doc, 'footnote_ref', 1).pos;
    const defPos = nodeAt(view.state.doc, 'footnote_def', 1).pos;
    scrollIntoView.mockClear();
    click(refs[1]);
    expect(scrollIntoView).toHaveBeenCalledTimes(1);
    expect(scrollIntoView.mock.instances[0]).toBe(view.nodeDOM(defPos)); // 引用 → 同标签的定义
    expect(view.state.selection.from).toBe(selectionBefore); // 按下不夺焦：正文选区原样
    scrollIntoView.mockClear();
    click(backs[1]);
    expect(scrollIntoView).toHaveBeenCalledTimes(1);
    expect(scrollIntoView.mock.instances[0]).toBe(view.nodeDOM(refPos)); // 返回标记 → 正文里的引用
    // 键盘：焦点在引用上按回车 / 空格同样跳转
    scrollIntoView.mockClear();
    const keydown = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
    refs[0].dispatchEvent(keydown);
    expect(keydown.defaultPrevented).toBe(true);
    expect(scrollIntoView).toHaveBeenCalledTimes(1);
    expect(scrollIntoView.mock.instances[0]).toBe(view.nodeDOM(nodeAt(view.state.doc, 'footnote_def', 0).pos));
    // 引用自己不是链接：不带 href，点击不会触发导航
    expect(host.querySelectorAll('sup[data-footnote-ref] a, sup[data-footnote-ref][href]')).toHaveLength(0);
  });
});

// ── Front Matter ──

describe('可编辑的 Front Matter', () => {
  const source = '---\ntitle: 示例文档\ntags: [a, b]\n# 一行注释\n---\n\n# 标题\n\n正文';
  const card = (host: HTMLElement): HTMLElement => q(host, 'section.md-front-matter[data-front-matter]');

  it('渲染预览：默认折叠成一行摘要（顶层键），点开看原文；只读面不改文档', () => {
    const { host, kernel } = mount(source, 'md');
    const front = card(host);
    expect(front.dataset.editable).toBe('false');
    expect(front.dataset.collapsed).toBe('true');
    expect(front.getAttribute('data-raw')).toBe('---\ntitle: 示例文档\ntags: [a, b]\n# 一行注释\n---'); // 连同首尾的分隔行原样保存
    expect(q(front, '.md-front-matter-summary').textContent).toContain('title · tags');
    expect(q(front, '.md-front-matter-source').hidden).toBe(true);
    expect(q(front, '.md-front-matter-toggle').getAttribute('aria-expanded')).toBe('false');
    click(q(front, '.md-front-matter-toggle'));
    expect(front.dataset.collapsed).toBe('false');
    expect(q(front, 'pre.md-front-matter-source').textContent).toBe('---\ntitle: 示例文档\ntags: [a, b]\n# 一行注释\n---');
    expect(q(front, '.md-front-matter-source').hidden).toBe(false);
    click(q(front, '.md-front-matter-source')); // 只读：点了也不进编辑
    expect(front.querySelector<HTMLElement>('textarea.md-front-matter-input')?.hidden).not.toBe(false);
    expect(kernel.getMarkdown()).toBe(source);
  });

  it('即时渲染：点原文就地改成文本域；失焦或 Ctrl+Enter 写回（一步撤销），Esc 放弃', () => {
    const { host, view, kernel } = mount(source);
    const front = card(host);
    expect(front.dataset.editable).toBe('true');
    expect(front.dataset.collapsed).toBe('false'); // 可编辑形态默认展开
    expect(q(front, '.md-front-matter-source').hidden).toBe(false);
    click(q(front, '.md-front-matter-source'));
    const textarea = q<HTMLTextAreaElement>(front, 'textarea.md-front-matter-input');
    expect(textarea.hidden).toBe(false);
    expect(document.activeElement).toBe(textarea);
    expect(textarea.value).toBe('---\ntitle: 示例文档\ntags: [a, b]\n# 一行注释\n---');
    expect(front.classList.contains('is-editing')).toBe(true);
    // Esc：放弃本次修改
    textarea.value = 'title: 不会生效';
    textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    expect(textarea.hidden).toBe(true);
    expect(front.getAttribute('data-raw')).toBe('---\ntitle: 示例文档\ntags: [a, b]\n# 一行注释\n---');
    expect(kernel.getMarkdown()).toBe(source);
    // 失焦：提交
    click(q(front, '.md-front-matter-source'));
    const editor = q<HTMLTextAreaElement>(front, 'textarea.md-front-matter-input');
    editor.value = '---\ntitle: 改过的标题\ntags: [a, b]\n# 一行注释\n---';
    editor.dispatchEvent(new Event('input', { bubbles: true }));
    editor.dispatchEvent(new FocusEvent('blur', { relatedTarget: null }));
    expect(front.classList.contains('is-editing')).toBe(false);
    expect(q(front, 'pre.md-front-matter-source').textContent).toBe('---\ntitle: 改过的标题\ntags: [a, b]\n# 一行注释\n---');
    expect(kernel.getMarkdown()).toBe(source.replace('示例文档', '改过的标题'));
    expect(q(front, '.md-front-matter-summary').textContent).toContain('title · tags');
    // 撤销一步回到原样
    press(view, 'z', { ctrlKey: true });
    expect(kernel.getMarkdown()).toBe(source);
    // Ctrl+Enter：提交；漏掉首尾分隔行时自动补上
    click(q(front, '.md-front-matter-source'));
    const again = q<HTMLTextAreaElement>(front, 'textarea.md-front-matter-input');
    again.value = 'draft: true';
    again.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true, cancelable: true }));
    expect(kernel.getMarkdown()).toBe('---\ndraft: true\n---\n\n# 标题\n\n正文');
  });

  it('全部删空后提交：元信息块随之移除，正文不受影响', () => {
    const { host, view, kernel } = mount(source);
    const front = card(host);
    click(q(front, '.md-front-matter-source'));
    const editor = q<HTMLTextAreaElement>(front, 'textarea.md-front-matter-input');
    editor.value = '   ';
    editor.dispatchEvent(new Event('blur'));
    expect(typesOf(view.state.doc)).not.toContain('front_matter');
    expect(host.querySelector('.md-front-matter')).toBeNull();
    expect(kernel.getMarkdown()).toBe('# 标题\n\n正文');
    expect(q(host, 'h1').textContent).toBe('标题');
  });
});

// ── 公式与图表的实时预览 ──

describe('公式与图表：编辑源码时预览实时更新，出错有提示', () => {
  const source = ['段落，行内 $x_i$ 公式。', '', '$$', 'x^2 + y^2 = z^2', '$$', '', '```mermaid', 'graph LR', '  A --> B', '```', ''].join('\n');
  const ready = (preview: HTMLElement): void => { expect(preview.dataset.renderState).toBe('ready'); };
  const BLOCK_MATH = '.md-render-node[data-render-kind="math"][data-render-display="1"]'; // 行内公式的种类同为 math
  const edit = (textarea: HTMLTextAreaElement, value: string): void => {
    textarea.value = value;
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
  };

  it('块级公式：点预览进入编辑，源码框与预览同时可见；每敲一键源码同步进文档，预览停手后更新；失焦收起并写回 Markdown', async () => {
    const { host, view, kernel } = mount(source);
    const math = q(host, BLOCK_MATH);
    const preview = q<HTMLElement>(math, '.md-render-preview');
    await vi.waitFor(() => ready(preview));
    expect(preview.querySelector('.fake-render')?.textContent).toBe('x^2 + y^2 = z^2');
    const textarea = q<HTMLTextAreaElement>(math, 'textarea.md-render-source');
    expect(textarea.hidden).toBe(true); // 平时只见成图
    click(preview);
    expect(math.classList.contains('is-editing')).toBe(true);
    expect(textarea.hidden).toBe(false);
    expect(document.activeElement).toBe(textarea);
    expect(textarea.value).toBe('x^2 + y^2 = z^2');
    expect(preview.hidden).toBe(false); // 编辑期间预览留在源码框下面
    expect(required(math.querySelector('.md-render-source')).compareDocumentPosition(preview) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    edit(textarea, 'a^2 + b^2 = c^2');
    expect(nodeAt(view.state.doc, 'math_block').node.attrs.source).toBe('a^2 + b^2 = c^2'); // 源码同步进文档
    expect(preview.querySelector('.fake-render')?.textContent).toBe('x^2 + y^2 = z^2'); // 防抖窗口内还是上一版成图
    await vi.waitFor(() => expect(preview.querySelector('.fake-render')?.textContent).toBe('a^2 + b^2 = c^2'));
    expect(required(math.querySelector('.md-render-issue')).hasAttribute('hidden')).toBe(true);
    textarea.dispatchEvent(new FocusEvent('blur', { relatedTarget: null }));
    expect(math.classList.contains('is-editing')).toBe(false);
    expect(textarea.hidden).toBe(true);
    expect(kernel.getMarkdown()).toContain('$$\na^2 + b^2 = c^2\n$$');
  });

  it('语法错误：编辑时上一次的成图留着，错误只出现在提示条里；改对后提示消失', async () => {
    const { host, view } = mount(source);
    const math = q(host, BLOCK_MATH);
    const preview = q<HTMLElement>(math, '.md-render-preview');
    await vi.waitFor(() => ready(preview));
    const textarea = q<HTMLTextAreaElement>(math, 'textarea.md-render-source');
    click(preview);
    const issue = q<HTMLElement>(math, '.md-render-issue');
    expect(issue.getAttribute('role')).toBe('status');
    edit(textarea, '\\error');
    expect(nodeAt(view.state.doc, 'math_block').node.attrs.source).toBe('\\error');
    await vi.waitFor(() => expect(issue.hidden).toBe(false));
    expect(math.classList.contains('has-issue')).toBe(true);
    expect(issue.textContent).toContain('syntax error in math');
    expect(preview.querySelector('.fake-render')?.textContent).toBe('x^2 + y^2 = z^2'); // 不退回源码占位
    edit(textarea, 'c^2');
    await vi.waitFor(() => expect(issue.hidden).toBe(true));
    expect(math.classList.contains('has-issue')).toBe(false);
    expect(preview.querySelector('.fake-render')?.textContent).toBe('c^2');
  });

  it('打开时就排不出来的公式：预览区显示源码与错误文案（读屏可读），不留空白', async () => {
    const { host } = mount('$$\n\\error\n$$');
    const math = q(host, BLOCK_MATH);
    const preview = q<HTMLElement>(math, '.md-render-preview');
    await vi.waitFor(() => expect(preview.dataset.renderState).toBe('error'));
    expect(q(preview, 'code').textContent).toBe('\\error');
    expect(q(preview, '.md-render-error').textContent).toContain('syntax error in math');
    expect(q<HTMLElement>(math, '.md-render-issue').hidden).toBe(true); // 没进编辑态：错误只在预览区里报告
  });

  it('图表同理（防抖稍长）；行内公式点开是贴身的小卡片；渲染预览里点了不进编辑', async () => {
    const { host } = mount(source);
    const diagram = q(host, '.md-render-node[data-render-kind="mermaid"]');
    const preview = q<HTMLElement>(diagram, '.md-render-preview');
    await vi.waitFor(() => ready(preview));
    click(preview);
    const textarea = q<HTMLTextAreaElement>(diagram, 'textarea.md-render-source');
    expect(textarea.hidden).toBe(false);
    edit(textarea, 'graph LR\n  A --> C');
    await vi.waitFor(() => expect(preview.querySelector('.fake-render')?.textContent).toBe('graph LR\n  A --> C'), { timeout: 2000 });
    // 行内公式
    const inline = q(host, '.md-render-node[data-render-display="0"]');
    const card = q<HTMLElement>(inline, '.md-math-card');
    expect(card.hidden).toBe(true);
    click(q(inline, '.md-render-preview'));
    expect(card.hidden).toBe(false);
    expect(document.activeElement).toBe(q(inline, 'textarea.md-render-source'));
    // 只读的渲染预览：成图照常出，点了不进编辑
    const readonly = mount(source, 'md');
    const readonlyMath = q(readonly.host, BLOCK_MATH);
    expect(readonlyMath.dataset.editable).toBe('false');
    await vi.waitFor(() => ready(q<HTMLElement>(readonlyMath, '.md-render-preview')));
    click(q(readonlyMath, '.md-render-preview'));
    expect(readonlyMath.classList.contains('is-editing')).toBe(false);
    expect(q<HTMLTextAreaElement>(readonlyMath, 'textarea.md-render-source').hidden).toBe(true);
  });
});

// ── 输入规则 ──

describe('输入规则', () => {
  it('块级：# 空格 → 标题；- / * / + → 无序列表；1. → 有序列表；> → 引用；> [!类型] → 提示块；- [ ] → 任务', () => {
    const cases: Array<[string, string, string]> = [
      ['### ', 'heading', ''], ['#### ', 'heading', ''], ['- ', 'bullet_list', ''], ['* ', 'bullet_list', ''], ['+ ', 'bullet_list', ''],
      ['1. ', 'ordered_list', ''], ['42) ', 'ordered_list', ''], ['> ', 'blockquote', ''],
      // 两种定界符各归各：1) 之后接着 2) 才并入同一张表
      ['1) ', 'ordered_list', ''],
      ['> [!warning] ', 'callout', 'WARNING'], ['> [!CAUTION] ', 'callout', 'CAUTION'],
      ['- [ ] ', 'task_item', ''], ['- [x] ', 'task_item', ''],
    ];
    for (const [typed, typeName, attr] of cases) {
      const { view } = mount('');
      type(view, typed);
      const found = nodeAt(view.state.doc, typeName);
      expect(found.node.type.name, typed).toBe(typeName);
      if (attr) expect(found.node.attrs.type, typed).toBe(attr);
      if (typeName === 'heading') expect(found.node.attrs.level, typed).toBe(typed.trim().length);
      if (typeName === 'ordered_list') expect(found.node.attrs.markup, typed).toBe(typed.trim().endsWith(')') ? ')' : '.');
      if (typeName === 'task_item') expect(found.node.attrs.checked, typed).toBe(typed === '- [x] ');
      expect(view.state.doc.textContent, typed).toBe(''); // 定界符不留成文字
      expect(view.state.doc.firstChild?.type.name, typed).toBe(typeName === 'task_item' ? 'bullet_list' : typeName); // 定界符所在的那一段已被整块替换
    }
  });

  it('回车转换：``` 代码块、[toc] 目录、--- / *** 分隔线、$$ 公式块、|甲|乙| 一行成表', () => {
    const fence = mount('');
    type(fence.view, '```js'); press(fence.view, 'Enter');
    expect(nodeAt(fence.view.state.doc, 'code_block').node.attrs.lang).toBe('javascript'); // 常见别名归一成规范语言名
    const tilde = mount('');
    type(tilde.view, '~~~~'); press(tilde.view, 'Enter');
    expect(nodeAt(tilde.view.state.doc, 'code_block').node.attrs.fence).toBe('~');
    for (const line of ['---', '***', '___']) {
      const hr = mount('');
      type(hr.view, line); press(hr.view, 'Enter');
      expect(typesOf(hr.view.state.doc), line).toEqual(['horizontal_rule', 'paragraph']);
      expect(hr.view.state.selection.$from.parent.type.name).toBe('paragraph');
    }
    const toc = mount('');
    type(toc.view, '[TOC]'); press(toc.view, 'Enter');
    expect(typesOf(toc.view.state.doc)).toEqual(['toc', 'paragraph']);
    const math = mount('');
    type(math.view, '$$'); press(math.view, 'Enter');
    expect(typesOf(math.view.state.doc)).toEqual(['math_block', 'paragraph']);
    const table = mount('');
    type(table.view, '|甲|乙|'); press(table.view, 'Enter');
    const grid = nodeAt(table.view.state.doc, 'table').node;
    expect([grid.childCount, grid.child(0).childCount]).toEqual([2, 2]);
    expect(grid.child(0).child(0).type.name).toBe('table_header');
    expect(grid.child(0).child(1).textContent).toBe('乙');
    expect(grid.child(1).child(0).type.name).toBe('table_cell');
    // 表格行里没有第二列不算表：原样留在段落里
    const notTable = mount('');
    type(notTable.view, '|只有一列|'); press(notTable.view, 'Enter');
    expect(typesOf(notTable.view.state.doc)).not.toContain('table');
  });

  it('行内：**粗** *斜* __粗__ _斜_ ~~删~~ ~下标~ `码` ==亮== ^上标^ $公式$ [文字](地址) ![替代](图)', () => {
    const marks: Array<[string, string]> = [['**', 'strong'], ['*', 'em'], ['__', 'strong'], ['_', 'em'], ['~~', 'strikethrough'], ['==', 'highlight']];
    for (const [delimiter, mark] of marks) {
      const { view } = mount('');
      type(view, `${delimiter}字${delimiter}`);
      const paragraph = nodeAt(view.state.doc, 'paragraph').node;
      expect(paragraph.textContent, delimiter).toBe('字');
      expect(required(paragraph.firstChild).marks.map(item => item.type.name), delimiter).toContain(mark);
    }
    const sub = mount(''); type(sub.view, 'H~2~O');
    expect(nodeAt(sub.view.state.doc, 'paragraph').node.child(1).marks.map(mark => mark.type.name)).toContain('subscript');
    expect(nodeAt(sub.view.state.doc, 'paragraph').node.textContent).toBe('H2O');
    const sup = mount(''); type(sup.view, 'x^2^');
    expect(nodeAt(sup.view.state.doc, 'paragraph').node.child(1).marks.map(mark => mark.type.name)).toContain('superscript');
    const code = mount(''); type(code.view, '`码`');
    expect(required(nodeAt(code.view.state.doc, 'paragraph').node.firstChild).marks.map(mark => mark.type.name)).toContain('code');
    const math = mount(''); type(math.view, '行内 $a+b$ 公式');
    expect(nodeAt(math.view.state.doc, 'math_inline').node.attrs.source).toBe('a+b');
    expect(math.view.state.doc.textContent).toBe('行内  公式'); // 公式前后的空格各留一个
    const link = mount(''); type(link.view, '[文字](https://example.com/a)');
    const linkText = required(nodeAt(link.view.state.doc, 'paragraph').node.firstChild);
    expect(linkText.text).toBe('文字');
    expect(linkText.marks.find(mark => mark.type.name === 'link')?.attrs.href).toBe('https://example.com/a');
    const image = mount(''); type(image.view, '![替代](./images/a.png)');
    expect(nodeAt(image.view.state.doc, 'image').node.attrs).toMatchObject({ src: './images/a.png', alt: '替代' });
    const titled = mount(''); type(titled.view, '[文字](https://example.com "标题")');
    expect(required(nodeAt(titled.view.state.doc, 'paragraph').node.firstChild).marks.find(mark => mark.type.name === 'link')?.attrs.title).toBe('标题');
  });

  it('下划线系的定界符不拆词：file_name_ 这类标识符在输入途中不会被改成斜体', () => {
    const { view, kernel } = mount('');
    type(view, 'file_name_ 和 snake_case_word');
    expect(nodeAt(view.state.doc, 'paragraph').node.textContent).toBe('file_name_ 和 snake_case_word');
    expect(typesOf(view.state.doc)).not.toContain('em');
    // 写回时下划线被转义成 \_（写出来也不会被别的解析器读成斜体）；再读回来文字不变
    const written = kernel.getMarkdown();
    expect(written).toBe('file\\_name\\_ 和 snake\\_case\\_word\n');
    expect(parseMarkdown(written).textContent).toBe('file_name_ 和 snake_case_word');
    expect(serializeMarkdown(parseMarkdown(written))).toBe(written.trimEnd()); // 末尾换行是内核按「新文档以换行结尾」补的
  });

  it('退格：刚由规则变出来的块一键还原成输入的文字；标题行首退格降为段落；空列表项退格跳出列表', () => {
    const undoRule = mount('');
    type(undoRule.view, '# ');
    expect(nodeAt(undoRule.view.state.doc, 'heading').node.attrs.level).toBe(1);
    press(undoRule.view, 'Backspace');
    expect(nodeAt(undoRule.view.state.doc, 'paragraph').node.textContent).toBe('# ');
    const heading = mount('# 标题');
    caretIn(heading.view, 'heading');
    press(heading.view, 'Backspace');
    expect(nodeAt(heading.view.state.doc, 'paragraph').node.textContent).toBe('标题');
    const list = mount('- 一\n- ');
    caretIn(list.view, 'paragraph', 1);
    press(list.view, 'Backspace');
    expect(list.view.state.doc.children.map(node => node.type.name)).toEqual(['bullet_list', 'paragraph']); // 空项跳出列表成为段落
    expect(list.kernel.getMarkdown()).toBe('- 一\n\n');
  });
});

// ── 智能粘贴 ──

interface FakeData { types: string[]; getData(type: string): string; files: File[] }
function paste(view: EditorView, data: { text?: string; html?: string }, shiftKey = false): Event {
  const text = data.text ?? '', html = data.html ?? '';
  const clipboardData: FakeData = {
    types: [...(html ? ['text/html'] : []), ...(text ? ['text/plain'] : [])], files: [],
    getData: (type: string) => (type === 'text/html' ? html : type === 'text/plain' ? text : ''),
  };
  const event = new Event('paste', { bubbles: true, cancelable: true });
  Object.defineProperty(event, 'clipboardData', { value: clipboardData });
  Object.defineProperty(event, 'shiftKey', { value: shiftKey });
  if (shiftKey) (view as unknown as { input: { shiftKey: boolean } }).input.shiftKey = true;
  view.dom.dispatchEvent(event);
  return event;
}

describe('智能粘贴', () => {
  it('纯文本是 Markdown 源码（标题、列表、表格、引用）→ 解析成结构落稿，不留一堆定界符；历史里一步', () => {
    const { view } = mount('光标在这里');
    caretIn(view, 'paragraph');
    view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, 6)));
    paste(view, { text: '# 标题\n\n- 一\n- 二\n\n> [!tip]\n> 提示\n\n| 甲 | 乙 |\n| --- | --- |\n| 1 | 2 |' }); // 标记独占一行才是提示块（与 GitHub 一致）
    const kinds = typesOf(view.state.doc);
    for (const kind of ['heading', 'bullet_list', 'callout', 'table']) expect(kinds, kind).toContain(kind);
    expect(view.state.doc.textContent).not.toMatch(/#|\||^\n- /);
    expect(nodeAt(view.state.doc, 'table').node.child(1).child(1).textContent).toBe('2');
    press(view, 'z', { ctrlKey: true });
    expect(view.state.doc.textContent).toBe('光标在这里');
  });

  it('普通多段纯文本不是 Markdown：原样成段，不被误判', () => {
    expect(looksLikeMarkdown('今天天气不错。\n\n下午开会，记得带电脑。')).toBe(false);
    expect(looksLikeMarkdown('a < b and 3 > 2, price 1.5 and file_v2')).toBe(false);
    for (const text of ['# 标题', '- 项', '1. 项', '> 引用', '| a | b |\n| --- | --- |', '```', '**粗**', '[链](https://a.b)', '$x_1$']) {
      expect(looksLikeMarkdown(text), text).toBe(true);
    }
    const { view } = mount('');
    paste(view, { text: '今天天气不错。\n\n下午开会，记得带电脑。' });
    expect(view.state.doc.childCount).toBe(2);
    expect(view.state.doc.child(0).textContent).toBe('今天天气不错。');
    expect(view.state.doc.child(1).textContent).toBe('下午开会，记得带电脑。');
  });

  it('Shift+粘贴（粘贴为纯文本）：Markdown 源码原样落成文字，不解析', () => {
    const { view } = mount('');
    paste(view, { text: '# 标题\n\n- 一' }, true);
    expect(view.state.doc.children.map(node => node.type.name)).toEqual(['paragraph', 'paragraph']); // 与编辑器的默认纯文本粘贴一致
    expect([...view.state.doc.children].map(node => node.textContent)).toEqual(['# 标题', '- 一']);
    const plain = mount('');
    expect(pasteClipboardText(plain.view, '# 不是标题', true)).toBe(true);
    expect(plain.view.state.doc.children.map(node => node.type.name)).toEqual(['paragraph']);
    expect(plain.view.state.doc.textContent).toBe('# 不是标题');
  });

  it('外部 HTML：脚本、事件属性、javascript: 链接一律剥离，安全正文与格式保留', () => {
    const { view, host } = mount('');
    paste(view, { html: '<h2>标题</h2><p><b>粗</b> <i>斜</i> <code>码</code> <a href="https://example.com">好链</a>'
      + '<a href="javascript:alert(1)">坏链</a><script>alert(1)</script><img src="x" onerror="alert(1)"><span onclick="x()">点我</span></p>' });
    expect(view.state.doc.child(0).type.name).toBe('heading');
    expect(view.state.doc.textContent).toBe('标题粗 斜 码 好链坏链点我');
    expect(host.querySelector('script, [onerror], [onclick], a[href^="javascript"]')).toBeNull();
    const paragraph = nodeAt(view.state.doc, 'paragraph').node;
    const links: string[] = [];
    paragraph.descendants(node => { if (node.isText) for (const mark of node.marks) if (mark.type.name === 'link') links.push(String(mark.attrs.href)); return true; });
    expect(links).toEqual(['https://example.com']);
    expect(paragraph.firstChild?.marks.map(mark => mark.type.name)).toContain('strong');
  });

  it('选中文字时粘贴一个网址 → 变成链接；只读的渲染预览里粘贴不落稿', () => {
    const { view } = mount('去这里看看');
    view.focus();
    view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, 1, 4))); // 选中「去这里」
    paste(view, { text: 'https://example.com/page' });
    const text = required(nodeAt(view.state.doc, 'paragraph').node.firstChild);
    expect(text.text).toBe('去这里');
    expect(text.marks.find(mark => mark.type.name === 'link')?.attrs.href).toBe('https://example.com/page');
    const readonly = mount('原文', 'md');
    paste(readonly.view, { text: '# 改动' });
    expect(readonly.kernel.getMarkdown()).toBe('原文');
  });
});

// ── 安全的高格式复制 ──

vi.mock('@tauri-apps/plugin-clipboard-manager', () => ({ writeText: vi.fn(async () => undefined), readText: vi.fn(async () => ''), writeHtml: vi.fn(async () => undefined) }));

describe('复制为 HTML：给富文本目标保留格式，且永远是安全的标记', () => {
  const source = ['# 标题', '', '**粗体**、*斜体*、`a < b & c`、[链接](https://example.com/x?y=1&z=2 "标题")', '', '- 一', '- 二'].join('\n');

  it('选中内容的高格式：标题、加粗、斜体、代码、链接都在；文字被转义；没有任何脚本、事件属性或危险协议', () => {
    const { view } = mount(source);
    view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, 0, view.state.doc.content.size - 2)));
    const html = selectionHtml(view);
    expect(html).toContain('<h1');
    expect(html).toContain('标题');
    expect(html).toContain('<strong>粗体</strong>');
    expect(html).toContain('<em>斜体</em>');
    expect(html).toContain('<code>a &lt; b &amp; c</code>');
    expect(html).toContain('href="https://example.com/x?y=1&amp;z=2"');
    expect(html).toContain('<li');
    expect(html).not.toMatch(/<script|onerror|onclick|javascript:/i);
  });

  it('「复制为 HTML」经应用的统一剪贴板通道：HTML 与纯文本回退一起交给原生通道；「复制」同样带 HTML', async () => {
    const { writeHtml, writeText } = await import('@tauri-apps/plugin-clipboard-manager');
    // 剪贴板插件探测 window.__TAURI_INTERNALS__：替身装上才走真实通道；finally 里删掉，别污染后面的用例
    const internals = window as unknown as { __TAURI_INTERNALS__?: object };
    internals.__TAURI_INTERNALS__ = {};
    try {
      const { surface, view } = mount(source);
      view.focus();
      view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, 1, 3)));
      expect(await surface.copyAsHtml()).toBe(true);
      expect(writeHtml).toHaveBeenCalledTimes(1);
      const [html, plain] = vi.mocked(writeHtml).mock.calls[0];
      expect(html).toContain('<h1>标题</h1>');
      // 「复制为 HTML」的纯文本回退就是 HTML 源码本身：贴进纯文本目标得到的仍是用户要的 HTML
      expect(plain).toBe(html);
      vi.mocked(writeHtml).mockClear();
      // 选中段落开头的「粗体」（标题占 0–3，段落开标记在 4，文字从 5 起）
      view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, 5, 7)));
      expect(await surface.execContextAction('copy')).toBe(true); // 「复制」同样带 HTML
      expect(vi.mocked(writeHtml).mock.calls[0][0]).toContain('<strong>粗体</strong>');
      expect(vi.mocked(writeHtml).mock.calls[0][1]).toBe('粗体');
      vi.mocked(writeText).mockClear();
      expect(await surface.copyAsMarkdown()).toBe(true); // 「复制为 Markdown」走纯文本通道
      expect(required(vi.mocked(writeText).mock.calls.at(-1))[0]).toBe('**粗体**');
      expect(await surface.copyAsPlainText()).toBe(true);
      expect(required(vi.mocked(writeText).mock.calls.at(-1))[0]).toBe('粗体');
    } finally { delete internals.__TAURI_INTERNALS__; }
  });
});

// ── 专注模式与打字机模式 ──

describe('专注模式与打字机模式', () => {
  const source = '# 标题\n\n段落一\n\n段落二\n\n段落三';

  it('专注模式：只有选区所在的块保持不淡，其余块由样式淡化；光标换块时标记跟着走；关掉即清除', () => {
    const { surface, view, host } = mount(source);
    expect(view.dom.classList.contains('md-focus-mode')).toBe(false);
    surface.setFocusMode(true);
    expect(view.dom.classList.contains('md-focus-mode')).toBe(true);
    const active = (): string[] => [...host.querySelectorAll('.md-focus-active')].map(el => el.textContent);
    caretIn(view, 'paragraph', 0);
    expect(active()).toEqual(['段落一']);
    caretIn(view, 'paragraph', 1);
    expect(active()).toEqual(['段落二']); // 标记只在一处
    caretIn(view, 'paragraph', 2);
    expect(active()).toEqual(['段落三']); // 之前只有第一个块能被标上（位置累计多加了 1）
    caretIn(view, 'heading');
    expect(active()).toEqual(['标题']);
    // 跨块选区：被选中的几块都不淡
    const second = nodeAt(view.state.doc, 'paragraph', 1).pos;
    const thirdEnd = nodeAt(view.state.doc, 'paragraph', 2).pos + 4;
    view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, second + 1, thirdEnd)));
    expect(active()).toEqual(['段落二', '段落三']);
    // 开关是一个不改文档的事务：不进撤销历史
    press(view, 'z', { ctrlKey: true });
    expect(nodeAt(view.state.doc, 'heading').node.textContent).toBe('标题');
    expect(view.dom.classList.contains('md-focus-mode')).toBe(true);
    surface.setFocusMode(false);
    expect(view.dom.classList.contains('md-focus-mode')).toBe(false);
    expect(host.querySelector('.md-focus-active')).toBeNull();
  });

  it('渲染预览里开关只是被记住（只读面不淡化）；切到即时渲染后生效', () => {
    const { surface, view, kernel, host } = mount(source, 'md');
    surface.setFocusMode(true);
    expect(view.dom.classList.contains('md-focus-mode')).toBe(false); // 淡化样式只挂在 .md-focus-mode 之下：预览里看不出任何变化
    kernel.setMode('wysiwyg');
    expect(view.dom.classList.contains('md-focus-mode')).toBe(true);
    expect([...host.querySelectorAll('.md-focus-active')].map(el => el.textContent)).toEqual(['标题']);
  });

  it('预览挂载时不量写作留白，首次开启时才从应用样式后的实际值计算位移', () => {
    const computed = window.getComputedStyle;
    const pads: string[] = [];
    const measure = vi.spyOn(window, 'getComputedStyle').mockImplementation((el, pseudo) => {
      const style = computed(el, pseudo);
      if (!el.classList.contains('ProseMirror')) return style;
      return new Proxy(style, {
        get(target, prop) {
          if (prop !== 'paddingTop') return Reflect.get(target, prop);
          const value = el.classList.contains('md-typewriter') ? '360px' : el.classList.contains('md-prose') ? '32px' : '0px';
          pads.push(value);
          return value;
        },
      });
    });
    try {
      const { host, surface, kernel } = mount(source, 'md');
      expect(pads).toEqual([]);
      kernel.setMode('wysiwyg');
      const scroller = required(host.querySelector<HTMLElement>('.md-pm-scroll'));
      Object.defineProperty(scroller, 'scrollHeight', { value: 2400, configurable: true });
      Object.defineProperty(scroller, 'clientHeight', { value: 600, configurable: true });
      scroller.scrollTop = 200;
      surface.setTypewriterMode(true);
      expect(scroller.scrollTop).toBe(528);
      surface.setTypewriterMode(false);
      expect(scroller.scrollTop).toBe(200);
    } finally { measure.mockRestore(); }
  });

  it('打字机模式：开启后编辑把光标行送到视口中部，关闭后不再滚；同样只对可编辑形态生效', async () => {
    const { surface, view, kernel, host } = mount(source);
    const scroller = host.querySelector<HTMLElement>('.md-pm-scroll') ?? view.dom;
    expect(view.dom.classList.contains('md-typewriter')).toBe(false);
    // 给出确定的几何：视口高 600，光标行在 120px 处（中线应在 300px）→ 上移 180px
    const originalRects = Range.prototype.getClientRects;
    let caretTop = 120;
    Range.prototype.getClientRects = function (this: Range) { return (this.collapsed ? [{ top: caretTop, left: 0, right: 40, bottom: caretTop + 20, width: 40, height: 20 }] : []) as unknown as DOMRectList; };
    scroller.getBoundingClientRect = () => ({ top: 0, left: 0, right: 800, bottom: 600, width: 800, height: 600, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect;
    Object.defineProperty(scroller, 'scrollHeight', { configurable: true, get: () => 3000 });
    Object.defineProperty(scroller, 'clientHeight', { configurable: true, get: () => 600 });
    const scrollTo = vi.fn();
    Object.defineProperty(scroller, 'scrollTo', { configurable: true, writable: true, value: scrollTo });
    /** 过两帧：rAF 排程的贴中若已排上会在这两帧内执行，之后即可断言「没有排上」 */
    const frames = () => new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => done())));
    try {
      caretIn(view, 'paragraph', 1);
      type(view, '加');
      await frames(); // 打字机贴中按 rAF 排程：过两帧即「没有排上」，不凭固定时长判断
      expect(scrollTo).not.toHaveBeenCalled(); // 没开打字机模式：输入不滚
      surface.setTypewriterMode(true);
      expect(view.dom.classList.contains('md-typewriter')).toBe(true);
      // 贴中是 rAF 排程：等条件而不是等固定时长（宿主负载下 60ms 内未必出帧）
      await vi.waitFor(() => expect(scrollTo).toHaveBeenCalled()); // 一开就把当前行送到中部
      scrollTo.mockClear();
      caretTop = 260;
      type(view, '再');
      await vi.waitFor(() => expect(scrollTo).toHaveBeenCalled());
      expect(scrollTo.mock.calls[0][0]).toMatchObject({ top: 0, behavior: 'smooth' }); // 260+10-300 = -30 → 停在顶部
      scrollTo.mockClear();
      caretTop = 120;
      view.dispatch(view.state.tr.insertText('又'));
      await vi.waitFor(() => expect(scrollTo).toHaveBeenCalled());
      expect(scrollTo.mock.calls[0][0]).toMatchObject({ top: 0, behavior: 'smooth' });
      surface.setTypewriterMode(false);
      expect(view.dom.classList.contains('md-typewriter')).toBe(false);
      scrollTo.mockClear();
      type(view, '字');
      await frames();
      expect(scrollTo).not.toHaveBeenCalled();
      void kernel;
    } finally { Range.prototype.getClientRects = originalRects; }
  });
});

// ── 字数统计弹层 ──

describe('字数统计弹层', () => {
  const stats = { cjkChars: 4, latinWords: 2, words: 6, charsWithSpaces: 17, charsNoSpaces: 13, blocks: 2, readingMinutes: 1 };
  const values = (pop: Element): Record<string, string> => Object.fromEntries(
    [...pop.querySelectorAll('.wc-row')].map(row => [required(required(row.querySelector('.wc-label')).textContent), required(required(row.querySelector('.wc-value')).textContent)]));

  it('逐项给出字词数与字符数；统计变了就地刷新（弹层不重建）；再点一次收起', () => {
    const anchor = document.createElement('button'); document.body.append(anchor);
    toggleWordCountPopover(anchor, stats, t('wc.title'));
    const pop = q(document, '.wc-pop[role="dialog"]');
    expect(pop.getAttribute('aria-label')).toBe(t('wc.title'));
    expect(q(pop, '.wc-title').textContent).toBe(t('wc.title'));
    expect(values(pop)).toEqual({
      [t('wc.words')]: '6', [t('wc.cjkChars')]: '4', [t('wc.latinWords')]: '2',
      [t('wc.charsWithSpaces')]: '17', [t('wc.charsNoSpaces')]: '13', [t('wc.blocks')]: '2',
    });
    expect(q(pop, '.wc-reading').textContent).toBe(t('wc.reading').replace('{0}', '1'));
    refreshWordCountPopover({ ...stats, words: 1234, readingMinutes: 3, blocks: 9 });
    expect(document.querySelector('.wc-pop')).toBe(pop); // 同一个弹层
    expect(values(pop)[t('wc.words')]).toBe('1,234');
    expect(values(pop)[t('wc.blocks')]).toBe('9');
    expect(q(pop, '.wc-reading').textContent).toBe(t('wc.reading').replace('{0}', '3'));
    refreshWordCountPopover(null); // 没有统计可显示时保持原值
    expect(values(pop)[t('wc.words')]).toBe('1,234');
    toggleWordCountPopover(anchor, stats, t('wc.title'));
    expect(document.querySelector('.wc-pop')).toBeNull();
  });

  it('Esc、点弹层与触发格之外、窗口缩放都会收起；点弹层内部不收起；空文档不显示阅读时长', () => {
    const anchor = document.createElement('button'); document.body.append(anchor);
    toggleWordCountPopover(anchor, { ...stats, words: 0, readingMinutes: 0 }, t('wc.title'));
    const pop = q(document, '.wc-pop');
    expect(q(pop, '.wc-reading').textContent).toBe('');
    click(pop);
    expect(pop.isConnected).toBe(true);
    const escapeKey = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    document.dispatchEvent(escapeKey);
    expect(pop.isConnected).toBe(false);
    toggleWordCountPopover(anchor, stats, t('wc.title'));
    const second = q(document, '.wc-pop');
    document.body.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
    expect(second.isConnected).toBe(false);
    toggleWordCountPopover(anchor, stats, t('wc.title'));
    const third = q(document, '.wc-pop');
    window.dispatchEvent(new Event('resize'));
    expect(third.isConnected).toBe(false);
  });
});

// ── 往返保真 ──

describe('往返保真：零语法丢失、零静默破坏', () => {
  /** 规范写法的语料：解析 → 写回逐字节等于原文。 */
  const canonical: Record<string, string> = {
    '标题与行内格式': '# 一级\n\n**粗** *斜* ~~删~~ `码` ==亮== x<sup>2</sup> H<sub>2</sub>O <u>下划线</u>',
    '列表与任务': '- [ ] 待办\n- [x] 完成\n  - 嵌套\n\n1. 一\n2. 二\n\n10) 项',
    '提示块': '> [!NOTE]\n> 提示一\n> 提示二\n\n> [!CAUTION]\n> 危险',
    '表格对齐': '| 左 | 中 | 右 | 缺 |\n| :--- | :---: | ---: | --- |\n| 1 | 2 | 3 | 4 |\n| a \\| b | c | d | e |',
    '代码': '```ts\nconst a = 1;\n```\n\n~~~~\n带波浪\n~~~~\n\n    缩进代码\n\n行内 `a` 与 ``b ` c``',
    '公式与图表': '$$\na + b\n$$\n\n行内 $x_1$ 与 \\(y\\)\n\n```mermaid\ngraph LR\n  A --> B\n```',
    '目录、脚注与 Front Matter': '---\ntitle: 示例\ntags: [a, b]\n# 注释\n---\n\n[TOC]\n\n# 标题\n\n正文[^1] 与[^note]。\n\n[^1]: 第一条\n\n[^note]: 第二条',
    '链接、图片与分隔线': '[文字](https://example.com/a?b=1 "标题") ![替代文字](./images/a.png "图题")\n\n---',
    '折叠与原始块': '<details open>\n<summary>**摘要**</summary>\n正文\n</details>\n\n<div class="x" data-n="1">**原样** &amp;</div>\n\n<!-- 注释 -->',
  };
  /** 同样内容的各种写法（下划线强调、等号高亮、反斜杠硬换行、自动链接、CRLF…）：文档模型必须一字不差地保住。 */
  const variants: Record<string, string> = {
    ...canonical,
    '下划线系与等号系定界符': '正文 **粗** __粗__ _斜_ ~~删~~ ==亮== ^上标^ ~下标~',
    '嵌套引用与空行': '> 引用\n>\n> > 深一层\n>\n> 末行',
    '不同定界符的相邻列表': '+ 加号\n* 星号\n\n1) 一\n2) 二',
    '反斜杠括号的公式': '\\[ x \\]\n\n\\(y\\)',
    '多段脚注': '正文[^1]。\n\n[^1]: 第一条\n\n    续段',
    '自动链接与引用式链接': '<https://auto.link/>\n\n[参考][key]\n\n[key]: https://example.com/ref "引用标题"',
    '硬换行与 CRLF': '第一行  \n第二行\\\n第三行\r\n第四行',
    '表情简写、另一种分隔线与带格式的替代文字': ':smile:\n\n---\n\n![替代 *文字*](./a.png)',
  };

  it('规范写法：解析 → 写回 === 原文（逐字节）；挂成即时渲染面不动它，写回仍是原文', () => {
    for (const [name, text] of Object.entries(canonical)) {
      expect(serializeMarkdown(parseMarkdown(text)), name).toBe(text);
      const { kernel } = mount(text);
      expect(kernel.getMarkdown(), name).toBe(text);
    }
  });

  it('各种写法：写回后再解析，文档模型与解析原文所得一字不差（换成等价定界符不算丢失）；写出的文本稳定', () => {
    for (const [name, text] of Object.entries(variants)) {
      const model = parseMarkdown(text);
      const written = serializeMarkdown(model);
      const again = parseMarkdown(written);
      expect(again.eq(model), name).toBe(true);
      expect(serializeMarkdown(again), name).toBe(written); // 存两次不漂移
    }
  });

  it('改动之后再保存：写出的文本重新解析，得到的文档与内存里的文档一字不差（存得下、读得回）；存两次不漂移', () => {
    for (const [name, text] of Object.entries(variants)) {
      const { view, kernel } = mount(text);
      // 在全文第一个文字块的末尾补一个字
      const $caret = TextSelection.near(view.state.doc.resolve(1), 1).$from;
      view.dispatch(view.state.tr.insertText('字', $caret.end()));
      expect(view.state.doc.textContent.startsWith('字') || view.state.doc.textContent.includes('字'), name).toBe(true);
      const written = kernel.getMarkdown(); // 文档变了：这一次是 writer 现写出来的
      expect(parseMarkdown(written).eq(view.state.doc), name).toBe(true);
      expect(written, name).toBe(serializeMarkdown(view.state.doc) + (kernel.hasTrailingNewline ? '\n' : ''));
      // 撤销之后写回的又是原文
      press(view, 'z', { ctrlKey: true });
      expect(kernel.getMarkdown(), name).toBe(text);
    }
  });
});

// ── 扩展提示块：自定义标题与折叠 ──

describe('扩展提示块（自定义标题与折叠）', () => {
  const calloutOf = (host: HTMLElement): HTMLElement => q(host, '.md-callout');

  it('自定义标题显示在标题行并带类型名小标签；扩展类型按语义归入五类配色，高频五类仍是本地化文案', () => {
    const custom = calloutOf(mount('> [!SUCCESS] 发布完成\n> 正文').host);
    expect(custom.getAttribute('data-callout')).toBe('success');
    expect(q(custom, '.md-callout-label').textContent).toBe('发布完成');
    expect(q(custom, '.md-callout-label').classList.contains('is-custom')).toBe(true);
    expect(q(custom, '.md-callout-kind').textContent).toBe('Success');
    const plain = calloutOf(mount('> [!QUESTION]\n> 正文').host);
    expect(q(plain, '.md-callout-label').textContent).toBe('Question');
    expect(q(plain, '.md-callout-kind').textContent).toBe('');
    expect(q(calloutOf(mount('> [!TIP]\n> 正文').host), '.md-callout-label').textContent).toBe(t('md.calloutTIPLabel'));
  });

  it('折叠标记带出折叠按钮：默认折叠的初始收起；点击只切换展示，文档不置脏、写回不变', () => {
    const source = '> [!NOTE]- 收起的提示\n> 正文';
    const { host, kernel } = mount(source);
    const callout = calloutOf(host);
    const button = q<HTMLButtonElement>(callout, '.md-callout-fold');
    expect(kernel.dirty).toBe(false);
    expect(callout.classList.contains('md-callout-folded')).toBe(true);
    expect(button.getAttribute('aria-expanded')).toBe('false');
    expect(button.getAttribute('aria-label')).toBe(t('md.calloutUnfold'));
    button.click();
    expect(callout.classList.contains('md-callout-folded')).toBe(false);
    expect(button.getAttribute('aria-expanded')).toBe('true');
    expect(button.getAttribute('aria-label')).toBe(t('md.calloutFold'));
    button.click();
    expect(callout.classList.contains('md-callout-folded')).toBe(true);
    expect(kernel.dirty).toBe(false);
    expect(kernel.getMarkdown()).toBe(source);
    // 正文区只是被隐藏，仍是同一个节点（选区与内容不受影响）
    expect(q(callout, '.md-callout-body').isConnected).toBe(true);
    // 默认展开（+）的初始是展开；没有折叠标记时不显示按钮
    expect(calloutOf(mount('> [!NOTE]+ 展开\n> 正文').host).classList.contains('md-callout-folded')).toBe(false);
    expect(q<HTMLButtonElement>(calloutOf(mount('> [!NOTE]\n> 正文').host), '.md-callout-fold').hidden).toBe(true);
  });

  it('切换类型时保留已有的自定义标题与折叠属性；扩展类型上选高频类型是改类型，类型相同再按一次才解除', () => {
    const { surface, view } = mount('> [!SUCCESS]+ 发布完成\n> 正文');
    caretIn(view, 'callout');
    expect(surface.execContextAction({ format: 'callout:TIP' })).toBe(true);
    expect(surface.kernel.getMarkdown()).toBe('> [!TIP]+ 发布完成\n> 正文');
    surface.execContextAction({ format: 'callout:NOTE' });
    expect(surface.kernel.getMarkdown()).toBe('> [!NOTE]+ 发布完成\n> 正文');
    surface.execContextAction({ format: 'callout:NOTE' });
    expect(surface.kernel.getMarkdown()).toBe('发布完成\n\n正文');
  });

  it('文档里的折叠标记变了，展示态跟着回到标记所指的初始状态', () => {
    const { view, host } = mount('> [!NOTE]+ 展开\n> 正文');
    const callout = calloutOf(host);
    q<HTMLButtonElement>(callout, '.md-callout-fold').click();
    expect(callout.classList.contains('md-callout-folded')).toBe(true); // 只是展示上的收起
    const { pos, node } = nodeAt(view.state.doc, 'callout');
    view.dispatch(view.state.tr.setNodeMarkup(pos, undefined, { ...node.attrs, fold: '-' }));
    expect(callout.classList.contains('md-callout-folded')).toBe(true);
    expect(q(callout, '.md-callout-title')).toBeTruthy();
    view.dispatch(view.state.tr.setNodeMarkup(pos, undefined, { ...node.attrs, fold: '+' }));
    expect(callout.classList.contains('md-callout-folded')).toBe(false); // 标记改成默认展开：展示态复位
  });

  it('正文里改标题不丢自定义标题；改写后的文档再打开仍是同一个提示块', () => {
    const { surface, view } = mount('> [!IMPORTANT] 注意\n> 正文');
    caretIn(view, 'callout');
    surface.execContextAction({ format: 'callout:WARNING' });
    const text = surface.kernel.getMarkdown();
    expect(text).toBe('> [!WARNING] 注意\n> 正文');
    expect(mount(text).kernel.getMarkdown()).toBe(text);
  });
});

// ── 只读预览与即时渲染插件热分离、零跳动与状态保持回归 ──

describe('只读预览表格自然选区、插件热插拔与模式切换零跳动', () => {
  const richDoc = [
    '---',
    'title: 切换稳定性样本',
    'tags: [perf, ux]',
    '---',
    '',
    '# 标题一',
    '',
    '第一段正文内容用于测试只读与即时渲染切换。',
    '',
    '| 列 A | 列 B |',
    '| --- | --- |',
    '| 单元格一 | 单元格二 |',
    '| 单元格三 | 单元格四 |',
    '',
    '末段正文内容。',
  ].join('\n');

  it('预览代码块右键复制只含所选字符，保留高亮标签内的端点', async () => {
    const { writeHtml } = await import('@tauri-apps/plugin-clipboard-manager');
    vi.stubGlobal('__TAURI_INTERNALS__', {});
    try {
      const { surface, view } = mount('~~~ts\nconst selectedText = 1;\n~~~', 'md');
      const pre = required(view.dom.querySelector('.md-code-static'));
      const token = document.createElement('span');
      token.textContent = 'const';
      pre.replaceChildren(token, ' selectedText = 1;');
      const selection = required(document.getSelection());
      selection.setBaseAndExtent(required(token.firstChild), 2, required(pre.lastChild), 9);
      const hit = surface.contextHitAt(0, 0, token);
      expect(hit.hasSelection).toBe(true);
      expect(hit.codeBlock?.text).toBe('const selectedText = 1;');
      expect(await surface.execContextAction('copy')).toBe(true);
      const [html, plain] = required(vi.mocked(writeHtml).mock.calls.at(-1));
      expect(plain).toBe('nst selected');
      expect(html).toContain('nst selected');
      expect(html).not.toContain('selectedText');
      expect(surface.copySelectionText()).toBe(plain);
      expect(view.state.doc.textContent).toBe('const selectedText = 1;');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('预览中左键按下保留原生选择，切回编辑后仍交给编辑器定位', () => {
    const { view, surface } = mount(richDoc, 'md');
    const locate = vi.spyOn(view, 'posAtCoords').mockReturnValue(null);
    const press = (selector: string) => {
      const target = required(view.dom.querySelector(selector));
      const event = new MouseEvent('mousedown', { button: 0, cancelable: true, bubbles: true });
      target.dispatchEvent(event);
      expect(event.defaultPrevented).toBe(false);
    };
    press('p');
    press('td');
    expect(locate).not.toHaveBeenCalled();
    surface.setMode('wysiwyg');
    press('p');
    expect(locate).toHaveBeenCalled();
    surface.setMode('md');
    locate.mockClear();
    press('p');
    expect(locate).not.toHaveBeenCalled();
  });

  it('只读 md 态不挂载 tableEditing 与 tableToolbar；切入 wysiwyg 原地激活且保留同一 DOM 与撤销栈', () => {
    const { host, kernel, surface, view } = mount(richDoc, 'md');
    const firstDomChild = view.dom.firstChild;
    expect(view.editable).toBe(false);
    // 只读态下不挂载 prosemirror-tables 的 selecting/tableEditing 插件，也不挂表格编辑浮条
    expect(view.state.plugins.some(p => String((p as { key?: string }).key ?? '').includes('selectingCells'))).toBe(false);
    expect(host.querySelector('.md-table-toolbar')).toBeNull();

    // 原地切入 wysiwyg：不重建 EditorView 与既有节点，自动激活表格编辑插件
    surface.setMode('wysiwyg');
    expect(kernel.view).toBe(view);
    expect(view.editable).toBe(true);
    expect(view.dom.firstChild).toBe(firstDomChild);
    expect(view.state.plugins.some(p => String((p as { key?: string }).key ?? '').includes('selectingCells'))).toBe(true);

    // 编辑正文后切回 md 再切回 wysiwyg，撤销栈完整保留
    caretIn(view, 'paragraph', 0);
    view.dispatch(view.state.tr.insertText('新增', view.state.selection.from));
    expect(kernel.getMarkdown()).toContain('新增');
    surface.setMode('md');
    expect(view.editable).toBe(false);
    expect(view.state.plugins.some(p => String((p as { key?: string }).key ?? '').includes('selectingCells'))).toBe(false);
    surface.setMode('wysiwyg');
    expect(view.editable).toBe(true);
    expect(surface.canUndo()).toBe(true);
    expect(surface.undo()).toBe(true);
    expect(kernel.getMarkdown()).toBe(richDoc);
  });

  it('YAML 元信息卡片在 md ↔ wysiwyg 切换时保持用户当前折叠/展开态，不强行展开顶偏正文', () => {
    const { host, surface } = mount(richDoc, 'md');
    const front = required(host.querySelector<HTMLElement>('.md-front-matter'));
    expect(front.dataset.collapsed).toBe('true');

    // 从只读切入即时渲染：仍保持折叠态
    surface.setMode('wysiwyg');
    expect(front.dataset.collapsed).toBe('true');

    // 手动展开后再切回只读预览：保持展开态
    required(front.querySelector<HTMLButtonElement>('.md-front-matter-toggle')).click();
    expect(front.dataset.collapsed).toBe('false');
    surface.setMode('md');
    expect(front.dataset.collapsed).toBe('false');
  });

  it('切入即时渲染严禁自动聚焦（keep-blurred），并保持滚动位置位移 <= 2px', () => {
    const { host, surface, view } = mount(richDoc, 'md');
    const scroller = required(host.querySelector<HTMLElement>('.md-pm-scroll'));
    Object.defineProperty(scroller, 'scrollHeight', { value: 2400, configurable: true });
    Object.defineProperty(scroller, 'clientHeight', { value: 600, configurable: true });
    scroller.scrollTop = 420;
    const focusSpy = vi.spyOn(view, 'focus');

    surface.setMode('wysiwyg');
    expect(focusSpy).not.toHaveBeenCalled();
    expect(view.hasFocus()).toBe(false);
    expect(Math.abs(scroller.scrollTop - 420)).toBeLessThanOrEqual(2);
  });

  it('非窗口化常规文档开启打字机模式时，md ↔ wysiwyg 切换自动补偿 .md-typewriter 上内边距差值', () => {
    const { host, surface, view } = mount(richDoc, 'md');
    const scroller = required(host.querySelector<HTMLElement>('.md-pm-scroll'));
    Object.defineProperty(scroller, 'scrollHeight', { value: 2400, configurable: true });
    Object.defineProperty(scroller, 'clientHeight', { value: 600, configurable: true });
    const origGetComputedStyle = window.getComputedStyle.bind(window);
    vi.spyOn(window, 'getComputedStyle').mockImplementation((el: Element, pseudo?: string | null) => {
      const style = origGetComputedStyle(el, pseudo);
      if (el === view.dom) {
        return new Proxy(style, {
          get(target, prop) {
            if (prop === 'paddingTop') return el.classList.contains('md-typewriter') ? '360px' : '32px';
            const value = Reflect.get(target, prop);
            return typeof value === 'function' ? value.bind(target) : value;
          },
        });
      }
      return style;
    });

    surface.setTypewriterMode(true);
    scroller.scrollTop = 200;
    surface.setMode('wysiwyg');
    // paddingTop 由 32px 变为 360px（+328px），非窗口化文档直接按差值补偿至 528px
    expect(Math.abs(scroller.scrollTop - 528)).toBeLessThanOrEqual(2);

    surface.setMode('md');
    // 切回只读预览 paddingTop 回到 32px（-328px），scrollTop 精准还原至 200px
    expect(Math.abs(scroller.scrollTop - 200)).toBeLessThanOrEqual(2);
  });
});
