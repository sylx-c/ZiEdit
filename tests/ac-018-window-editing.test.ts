// @vitest-environment jsdom
// 即时渲染（wysiwyg）的按需可编辑视图（009 C 阶段）：真实内核 + 真实阅读面，版面用公共夹具的假几何驱动。
// 页面里窗口外的块是不带 contentDOM 的空占位，选区落不进去。这里钉住的是：
// ① 达到门槛的文档在即时渲染下同样窗口化，形态切换只改可编辑态、不整篇重建；
// ② 选区（程序化 / 方向键 / 点击合并占位 / 撤销重做 / 粘贴）落到窗口外的块上时，在同一轮更新里先呈现再落选区；
// ③ 输入法组字期间不换窗；④ 窗口始终有界、文档模型不受影响、跨窗口复制取自文档模型。
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AllSelection, TextSelection } from 'prosemirror-state';
import type { EditorView } from 'prosemirror-view';
import type { Node as ProseMirrorNode } from 'prosemirror-model';
import { setWindowEditingEnabled } from '../src/markdown-view/pm/window/window-policy';
import { topBlockIndexAt, windowStateKey, type BlockRange } from '../src/markdown-view/pm/window/window-plugin';
import { MORE_CLASS } from '../src/markdown-view/pm/window/placeholder';
import { __columnMeasureStatsForTest, __forgetColumnWidthsForTest, WINDOW_COLGROUP_ATTR } from '../src/markdown-view/pm/window/table-columns';
import {
  BLOCK_PX, SLOT_PX, childrenOf, flush, isOffWindow, isPlaceholder, open, paragraphs,
} from './helpers/pm-window-harness';

afterEach(() => { setWindowEditingEnabled(false); });

/** 第 index 个顶层块的内容起点。 */
const blockStart = (doc: ProseMirrorNode, index: number): number => {
  let at = 0;
  for (let i = 0; i < index; i++) at += doc.child(i).nodeSize;
  return at + 1;
};
/** 第 index 块内第 offset 个字符处的空选区（默认块首）。 */
const caret = (doc: ProseMirrorNode, index: number, offset = 0): TextSelection => TextSelection.create(doc, blockStart(doc, index) + offset);
const key = (view: { dom: HTMLElement }, init: KeyboardEventInit): void => {
  view.dom.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init }));
};
/** 白盒读取阅读面上的窗口控制器（私有字段；block-window.test.ts 与门禁同样经 surface.window 读取）。 */
const windowOf = (surface: { windowStats(): unknown }): { windowRanges: readonly BlockRange[] } | null =>
  (surface as unknown as { window: { windowRanges: readonly BlockRange[] } | null }).window;
/** 插件状态里呈现的顶层块序号（不等控制器的微任务）。 */
const presentedTop = (view: { state: { doc: ProseMirrorNode } }): number[] => {
  const ranges = windowStateKey.getState(view.state as never)?.ranges ?? [];
  const indexes: number[] = [];
  for (const range of ranges) {
    if (range.parent !== -1) continue;
    for (let index = range.first; index < range.last; index++) indexes.push(index);
  }
  return indexes;
};
/** 视口顶之下第一个真实块（按假版面算）。 */
function layoutTopBlock(scroller: HTMLElement, view: EditorView): number {
  const top = scroller.scrollTop;
  let y = 0;
  for (const element of childrenOf(view)) {
    const height = element.hidden ? 0 : element.getBoundingClientRect().height + (isOffWindow(element) ? 0 : SLOT_PX - BLOCK_PX);
    if (height > 0 && y + height > top) return childrenOf(view).indexOf(element);
    y += height;
  }
  return -1;
}

describe('即时渲染的按需可编辑视图', () => {
  it('达到门槛的文档在即时渲染下挂载即窗口化：真实块有界、其余是不建子结构的占位，可编辑，文档模型完整', async () => {
    setWindowEditingEnabled(true);
    const { surface, kernel, view } = await open(paragraphs(400), 'wysiwyg');
    expect(kernel.editable).toBe(true);
    const stats = surface.windowStats()!;
    expect(stats.active).toBe(true);
    const children = childrenOf(view);
    expect(children).toHaveLength(400);
    const live = children.filter(element => !isOffWindow(element));
    expect(live).toHaveLength(stats.presented);
    expect(live.length).toBeGreaterThan(10);
    expect(live.length).toBeLessThan(140);
    expect(children.filter(isPlaceholder).every(element => element.hidden && element.childElementCount === 0)).toBe(true);
    expect(surface.getContent()).toBe(paragraphs(400));
  });

  it('程序化选区落到窗口外的块：同一轮更新里先呈现再落选区，选区仍是文本选区、位置可解析，窗口仍有界', async () => {
    setWindowEditingEnabled(true);
    const { surface, view } = await open(paragraphs(400), 'wysiwyg');
    const doc = view.state.doc;
    expect(isOffWindow(childrenOf(view)[351]!)).toBe(true);
    const target = blockStart(doc, 351) + 3;
    view.dispatch(view.state.tr.setSelection(TextSelection.create(doc, target)));
    // 不等微任务：这一轮更新的末尾，插件状态已含这一块，目标块已是真实结构
    expect(presentedTop(view)).toContain(351);
    const block = childrenOf(view)[351]!;
    expect(isOffWindow(block)).toBe(false);
    expect(block.textContent).toBe('Marker-351 paragraph text.');
    expect(view.state.selection).toBeInstanceOf(TextSelection);
    expect(view.state.selection.empty).toBe(true);
    expect(view.state.selection.head).toBe(target);
    // 页面位置可解析：选区头对应的 DOM 位置就在这一块里
    expect(block.contains(view.domAtPos(target).node)).toBe(true);
    await flush();
    // 控制器随后把它登记为钉住的区间；窗口仍然有界；这次换入被计时
    const stats = surface.windowStats()!;
    expect(stats.active).toBe(true);
    expect(stats.presented).toBeLessThan(140);
    expect(windowOf(surface)!.windowRanges.some(range => range.parent < 0 && range.first <= 351 && 351 < range.last)).toBe(true);
    expect(view.state.selection.head).toBe(target);
    expect(stats.apply.materializes).toBeGreaterThanOrEqual(1);
    expect(stats.apply.materializeMs).toBeGreaterThanOrEqual(0);
    // 没有为它换窗：主区间没挪（视口在文首）
    expect(windowOf(surface)!.windowRanges.find(range => range.parent < 0)!.first).toBe(0);
  });

  it('跨窗口的范围选区：两端真实呈现、中间仍是占位；复制取自文档模型、与原文一致', async () => {
    setWindowEditingEnabled(true);
    const { surface, view } = await open(paragraphs(400), 'wysiwyg');
    const doc = view.state.doc;
    const from = blockStart(doc, 100), to = blockStart(doc, 339) + 10; // 339 是段落（340 是只有 4 个字符的标题）
    view.dispatch(view.state.tr.setSelection(TextSelection.create(doc, from, to)));
    const presented = presentedTop(view);
    expect(presented).toContain(100);
    expect(presented).toContain(339);
    const children = childrenOf(view);
    expect(isOffWindow(children[100]!)).toBe(false);
    expect(isOffWindow(children[339]!)).toBe(false);
    expect(children.slice(0, 100).filter(isOffWindow).length).toBeGreaterThan(50);
    expect(surface.copySelectionText()).toBe(doc.textBetween(from, to, '\n\n'));
    expect(view.state.selection.from).toBe(from);
    expect(view.state.selection.to).toBe(to);
  });

  it('方向键越出窗口：先把光标所在块的下 / 上邻块呈现出来，浏览器随后把插入点移过去', async () => {
    setWindowEditingEnabled(true);
    const { surface, view, scroller } = await open(paragraphs(400), 'wysiwyg');
    const doc = view.state.doc;
    // 视口停在文档中部：窗口上下都有窗口外的块
    scroller.scrollTop = 150 * SLOT_PX;
    await flush();
    const main = windowOf(surface)!.windowRanges.find(range => range.parent < 0)!;
    const last = main.last - 1, first = main.first;
    expect(first).toBeGreaterThan(0);
    expect(isOffWindow(childrenOf(view)[last + 1]!)).toBe(true);
    view.dispatch(view.state.tr.setSelection(caret(doc, last, doc.child(last).content.size)));
    key(view, { key: 'ArrowDown' });
    expect(isOffWindow(childrenOf(view)[last + 1]!)).toBe(false);
    expect(surface.windowStats()!.presented).toBeLessThan(140);
    expect(isOffWindow(childrenOf(view)[first - 1]!)).toBe(true);
    view.dispatch(view.state.tr.setSelection(caret(doc, first)));
    key(view, { key: 'ArrowUp' });
    expect(isOffWindow(childrenOf(view)[first - 1]!)).toBe(false);
    // 两块都是钉住呈现的：主区间没挪
    const after = windowOf(surface)!.windowRanges.find(range => range.parent < 0)!;
    expect([after.first, after.last]).toEqual([main.first, main.last]);
  });

  it('点击落在合并占位上：按指针所在的文档位置把那一块呈现出来，光标落到指针处', async () => {
    setWindowEditingEnabled(true);
    const { surface, view } = await open(paragraphs(400), 'wysiwyg');
    const children = childrenOf(view);
    const spacer = children.find(element => element.querySelector(`.${MORE_CLASS}-after`))!;
    expect(spacer).toBeDefined();
    const rect = spacer.getBoundingClientRect();
    const y = rect.top + 40, x = rect.left + 40;
    const main = windowOf(surface)!.windowRanges.find(range => range.parent < 0)!;
    // jsdom 没有命中测试（夹具的估算高度与假版面坐标也不是同一套）：命中结果取此刻刚被钉住呈现的那一块
    view.posAtCoords = () => {
      const pinned = presentedTop(view).filter(index => index >= main.last);
      return pinned.length ? { pos: blockStart(view.state.doc, pinned[0]!) + 2, inside: -1 } : null;
    };
    spacer.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, clientX: x, clientY: y }));
    expect(view.state.selection.empty).toBe(true); // 按下时不落选区
    expect(presentedTop(view).filter(index => index >= main.last)).toEqual([]);
    spacer.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, clientX: x, clientY: y }));
    const head = view.state.selection.head;
    const index = topBlockIndexAt(view.state.doc, head);
    expect(index).toBeGreaterThanOrEqual(main.last);
    expect(isOffWindow(childrenOf(view)[index]!)).toBe(false);
    expect(view.state.selection).toBeInstanceOf(TextSelection);
    expect(view.state.selection.empty).toBe(true);
    expect(surface.windowStats()!.presented).toBeLessThan(140);
  });

  it('输入法组字期间不换窗：组字中的视口哪怕已滚出窗口也不换，组字结束后补上', async () => {
    setWindowEditingEnabled(true);
    const { surface, view, scroller } = await open(paragraphs(400), 'wysiwyg');
    const rangesOf = () => windowOf(surface)!.windowRanges.map(range => `${range.parent}:${range.first}..${range.last}`).join(' ');
    
    view.dispatch(view.state.tr.setSelection(caret(view.state.doc, 1, 2)));
    const settled = rangesOf();
    view.dom.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true, data: '' }));
    expect(view.composing).toBe(true);
    scroller.scrollTop = 12000;
    await flush();
    expect(rangesOf()).toBe(settled);
    view.dom.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '中' }));
    expect(view.composing).toBe(false);
    // 等组字结束后的换窗离开原范围。
    await vi.waitFor(() => expect(rangesOf()).not.toBe(settled));
    await flush();
    expect(rangesOf()).not.toBe(settled);
    expect(layoutTopBlock(scroller, view)).toBeLessThan(windowOf(surface)!.windowRanges.find(range => range.parent < 0)!.last);
  });

  it('形态切换只改可编辑态、不整篇重建：渲染预览与即时渲染来回切换，窗口仍在、页面里的块是同一批元素', async () => {
    setWindowEditingEnabled(true);
    const { surface, kernel, view } = await open(paragraphs(400), 'md');
    const before = childrenOf(view);
    expect(surface.windowStats()?.active).toBe(true);
    kernel.setMode('wysiwyg');
    expect(kernel.editable).toBe(true);
    expect(surface.windowStats()?.active).toBe(true);
    expect(childrenOf(view).every((element, index) => element === before[index])).toBe(true);
    kernel.setMode('md');
    expect(kernel.editable).toBe(false);
    expect(surface.windowStats()?.active).toBe(true);
    expect(childrenOf(view).every((element, index) => element === before[index])).toBe(true);
    expect(surface.getContent()).toBe(paragraphs(400));
  });

  it('开关关闭时即时渲染让位回整篇的默认渲染，再打开重新接管；开关关着时新建的即时渲染文档是整篇呈现', async () => {
    setWindowEditingEnabled(true);
    const { surface, kernel, view } = await open(paragraphs(400), 'wysiwyg');
    expect(surface.windowStats()?.active).toBe(true);
    expect(surface.setWindowEditingEnabled(false)).toBe(true);
    expect(surface.windowStats()?.active).toBe(false);
    expect(kernel.view!.dom).toBe(view.dom);
    expect(childrenOf(view).some(isOffWindow)).toBe(false);
    expect(surface.setWindowEditingEnabled(true)).toBe(true);
    await flush();
    expect(surface.windowStats()?.active).toBe(true);
    expect(childrenOf(view).filter(isOffWindow).length).toBeGreaterThan(260);
    setWindowEditingEnabled(false);
    const whole = await open(paragraphs(400), 'wysiwyg');
    expect(whole.surface.windowStats()?.active).toBe(false);
    expect(childrenOf(whole.view).some(isOffWindow)).toBe(false);
  });

  it('跨窗口删除与粘贴：删除后选区塌缩处真实呈现，粘贴进远处的新文字连同所在块在页面里', async () => {
    setWindowEditingEnabled(true);
    const { surface, view } = await open(paragraphs(400), 'wysiwyg');
    const doc = view.state.doc;
    const from = blockStart(doc, 100), to = blockStart(doc, 140);
    view.dispatch(view.state.tr.setSelection(TextSelection.create(doc, from, to)));
    view.dispatch(view.state.tr.deleteSelection());
    const afterDelete = view.state.doc;
    expect(afterDelete.childCount).toBe(360);
    const textOf = (node: ProseMirrorNode, from: number, to: number): string => {
      let text = '';
      for (let index = from; index < to; index++) text += node.child(index).textContent;
      return text;
    };
    expect(afterDelete.textContent).toBe(textOf(doc, 0, 100) + textOf(doc, 140, 400));
    expect(view.state.selection.empty).toBe(true);
    expect(view.state.selection.head).toBe(from);
    expect(isOffWindow(childrenOf(view)[100]!)).toBe(false);
    expect(childrenOf(view)[100]!.textContent).toBe('H140'); // 紧接删除处的是第 140 块（标题）
    // 第 300 块是标题（只有 4 个字符），选第 301 块（段落）
    const anchor = blockStart(afterDelete, 301) + 5;
    view.dispatch(view.state.tr.setSelection(TextSelection.create(afterDelete, anchor)));
    expect(isOffWindow(childrenOf(view)[301]!)).toBe(false);
    // 真实的粘贴事件（纯文本、带一个新段落；jsdom 没有 DataTransfer，按既有剪贴板用例的做法伪造剪贴板数据）：
    // 新段落落在选区处，选区头随之进到这一新块——它必须在页面里
    const text = '粘贴进来的文字\n\n粘贴出的新段落';
    const paste = new Event('paste', { bubbles: true, cancelable: true }) as ClipboardEvent;
    Object.defineProperty(paste, 'clipboardData', { value: { types: ['text/plain'], files: [], getData: (type: string) => type === 'text/plain' ? text : '' } });
    view.dom.dispatchEvent(paste);
    await flush();
    expect(view.state.doc.textContent).toContain('粘贴出的新段落');
    const head = topBlockIndexAt(view.state.doc, view.state.selection.head);
    expect(isOffWindow(childrenOf(view)[head]!)).toBe(false);
    expect(childrenOf(view)[head]!.textContent?.startsWith('粘贴出的新段落')).toBe(true); // 新段落接在光标所在段落的后半截之前
    expect(surface.windowStats()!.presented).toBeLessThan(140);
  });

  it('撤销 / 重做（批量删 40 块）：文档复原、撤销恢复出的选区两端仍真实呈现，视口顶还是原来在读的块', async () => {
    setWindowEditingEnabled(true);
    const { surface, kernel, view, scroller } = await open(paragraphs(400), 'wysiwyg');
    const doc = view.state.doc, text = doc.textContent;
    const from = blockStart(doc, 100), to = blockStart(doc, 140);
    view.dispatch(view.state.tr.setSelection(TextSelection.create(doc, from, to)));
    view.dispatch(view.state.tr.deleteSelection());
    const afterDelete = view.state.doc, readingDelete = layoutTopBlock(scroller, view);
    expect(kernel.undo()).toBe(true);
    expect(view.state.doc.textContent).toBe(text);
    const restored = view.state.selection;
    expect(restored.empty).toBe(false);
    expect(restored.from).toBe(from);
    expect(restored.to).toBe(to);
    for (const pos of [restored.anchor, restored.head]) {
      expect(isOffWindow(childrenOf(view)[topBlockIndexAt(view.state.doc, pos)!]!)).toBe(false);
    }
    expect(kernel.redo()).toBe(true);
    expect(view.state.doc.textContent).toBe(afterDelete.textContent);
    expect(surface.windowStats()!.presented).toBeLessThan(140);
    expect(Math.abs(layoutTopBlock(scroller, view) - readingDelete)).toBeLessThanOrEqual(2);
  });

  it('窗口落在文末时全选删除：文档骤缩后不再拿过期区间量测（不抛错），窗口跟着回到仅剩的一块，再粘贴一大段照常有界跟随', async () => {
    setWindowEditingEnabled(true);
    const { surface, view, scroller } = await open(paragraphs(400), 'wysiwyg');
    scroller.scrollTop = 380 * SLOT_PX;
    await flush();
    expect(layoutTopBlock(scroller, view)).toBeGreaterThanOrEqual(370); // 主区间远在文档后半
    const doc = view.state.doc;
    view.dispatch(view.state.tr.setSelection(new AllSelection(doc)));
    view.dispatch(view.state.tr.deleteSelection());
    await flush();
    // 修前：控制器留着的旧主区间 [380, 400) 越过新文档的块数，量测时 doc.child() 越界抛错，此后每次对齐都在同一处抛
    expect(view.state.doc.childCount).toBe(1);
    expect(surface.windowStats()!.presented).toBe(1);
    expect(surface.windowStats()!.presented + surface.windowStats()!.placeholders).toBe(1);
    expect(isOffWindow(childrenOf(view)[0]!)).toBe(false);
    // 粘贴回一大段：窗口仍有界、视口顶的块真实呈现
    const text = Array.from({ length: 160 }, (_, index) => `粘贴段落 ${index}`).join('\n\n');
    const paste = new Event('paste', { bubbles: true, cancelable: true }) as ClipboardEvent;
    Object.defineProperty(paste, 'clipboardData', { value: { types: ['text/plain'], files: [], getData: (type: string) => type === 'text/plain' ? text : '' } });
    view.dom.dispatchEvent(paste);
    await flush();
    const stats = surface.windowStats()!;
    expect(stats.presented).toBeGreaterThan(10);
    expect(stats.presented).toBeLessThan(140);
    expect(stats.presented + stats.placeholders).toBe(view.state.doc.childCount);
    scroller.scrollTop = 100 * SLOT_PX;
    await flush();
    const top = layoutTopBlock(scroller, view);
    expect(top).toBeGreaterThan(90);
    expect(isOffWindow(childrenOf(view)[top]!)).toBe(false);
  });

  it('Ctrl+End / Ctrl+Home 在即时渲染里整篇跳到文末 / 文首：目标块真实呈现，选区落在最后 / 第一块里', async () => {
    setWindowEditingEnabled(true);
    const { surface, view, scroller } = await open(paragraphs(400), 'wysiwyg');
    key(view, { key: 'End', ctrlKey: true });
    await flush();
    const last = view.state.doc.childCount - 1;
    expect(topBlockIndexAt(view.state.doc, view.state.selection.head)).toBe(last);
    expect(isOffWindow(childrenOf(view)[last]!)).toBe(false);
    expect(scroller.scrollTop).toBeGreaterThanOrEqual(400 * SLOT_PX - 300 - BLOCK_PX);
    expect(surface.windowStats()!.presented).toBeLessThan(140);
    key(view, { key: 'Home', ctrlKey: true });
    await flush();
    expect(topBlockIndexAt(view.state.doc, view.state.selection.head)).toBe(0);
    expect(scroller.scrollTop).toBeLessThanOrEqual(BLOCK_PX);
  });

  it('带二级窗口的大表格：选区落到窗口外的行，该行连同邻域一并呈现，表里其余行仍是占位', async () => {
    setWindowEditingEnabled(true);
    const rows = Array.from({ length: 120 }, (_, i) => `| row-${i} | value ${i} |`);
    const source = paragraphs(300) + '| Index | Value |\n| --- | --- |\n' + rows.join('\n') + '\n\n' + paragraphs(20);
    const { surface, view } = await open(source, 'wysiwyg');
    let at = -1;
    view.state.doc.descendants((node, pos) => { if (at < 0 && node.isText && node.text === 'row-110') at = pos; return at < 0; });
    expect(at).toBeGreaterThan(0);
    view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, at)));
    const cell = view.domAtPos(at).node.parentElement!.closest('td')!;
    expect(cell.classList.contains('md-window-ph')).toBe(false);
    expect(cell.textContent).toContain('row-110');
    expect(cell.closest('table')!.querySelectorAll('tr.md-window-ph').length).toBeGreaterThan(0);
    const state = windowStateKey.getState(view.state as never)!;
    const parent = state.ranges.find(range => range.parent >= 0)!;
    expect(parent.first).toBeLessThanOrEqual(110);
    expect(parent.last).toBeGreaterThan(110);
    await flush();
    const controller = windowOf(surface)!.windowRanges.find(range => range.parent >= 0)!;
    expect(controller.first).toBeLessThanOrEqual(110);
    expect(controller.last).toBeGreaterThan(110);
  });

  it('大表格即时渲染编辑态零重排：未突破列最大权重打字时重测次数为 0，突破极值时仅扩宽该列', async () => {
    setWindowEditingEnabled(true);
    __forgetColumnWidthsForTest();
    // 320 行大表格，列 0 最长「long-key-0001」（权重 13），列 1 最长「baseline-value-0001」（权重 19）
    const rows = Array.from({ length: 320 }, (_, i) =>
      i === 200
        ? '| long-key-0001 | baseline-value-0001 |'
        : `| k${i} | v${i} |`,
    );
    const source = '| Key | Value |\n| --- | --- |\n' + rows.join('\n') + '\n';
    const { surface, view } = await open(source, 'wysiwyg');
    await flush();
    const tableEl = childrenOf(view)[0] as HTMLTableElement;
    expect(tableEl.tagName).toBe('TABLE');
    const colWidths = () => [...tableEl.querySelectorAll(`colgroup[${WINDOW_COLGROUP_ATTR}="1"] col`)].map(col => parseFloat((col as HTMLElement).style.width));
    const beforeWidths = colWidths();
    expect(beforeWidths).toEqual(['long-key-0001'.length * 5 + 20, 'baseline-value-0001'.length * 5 + 20]);
    const initialMeasurements = __columnMeasureStatsForTest().measurements;
    expect(initialMeasurements).toBe(1);

    // 在第 2 行列 0（原内容 "k1"）连续打字 8 个字符，总权重仍 <= 13（未突破列 0 最大视觉权重）
    const findTextPos = (needle: string): number => {
      let found = -1;
      view.state.doc.descendants((node, pos) => {
        if (found < 0 && node.isText && node.text === needle) found = pos + needle.length;
        return found < 0;
      });
      return found;
    };
    const editPos = findTextPos('k1');
    expect(editPos).toBeGreaterThan(0);
    for (let step = 0; step < 8; step++) {
      view.dispatch(view.state.tr.insertText('a', editPos + step));
      await flush();
    }
    // 未突破该列最大视觉权重：列宽 DOM 重测次数增量必须为 0，列宽保持不动
    expect(__columnMeasureStatsForTest().measurements - initialMeasurements).toBe(0);
    expect(colWidths()).toEqual(beforeWidths);

    // 接着在同一单元格输入超长文本，突破列 0 最大视觉权重（13）
    const extra = '-exceeds-column-max-weight';
    view.dispatch(view.state.tr.insertText(extra, editPos + 8));
    await flush();
    expect(__columnMeasureStatsForTest().measurements - initialMeasurements).toBe(1);
    const afterWidths = colWidths();
    expect(afterWidths[0]).toBeGreaterThan(beforeWidths[0]);
    // 列 1 未变动，保持原宽度不抖动
    expect(afterWidths[1]).toBe(beforeWidths[1]);
    expect(surface.windowStats()?.active).toBe(true);
  });
});
