// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { mountOutlineRows, type OutlineRow, type OutlineRowsCtl } from '../src/shell/outline';

/** 行高与 outline.ts 的 rowHeight 一致；视口高取 20 行。jsdom 没有布局，滚动几何由用例给定。 */
const ROW = 24;
const VIEWPORT = 20 * ROW;
/** 第 index 个标题的起始行（每 10 行一个标题）。 */
const lineOf = (index: number): number => index * 10 + 1;
/** 保活落点：高亮行顶减去视口上三分之一。 */
const restAt = (index: number): number => index * ROW - VIEWPORT / 3;

function mount(): { scroller: HTMLElement; host: HTMLElement; ctl: OutlineRowsCtl } {
  const scroller = document.createElement('div');
  scroller.className = 'sidebar-body';
  Object.defineProperty(scroller, 'clientHeight', { value: VIEWPORT });
  const host = document.createElement('div');
  scroller.append(host);
  document.body.append(scroller);
  const rows: OutlineRow[] = Array.from({ length: 2000 }, (_, i) => ({ line: lineOf(i), name: `H${i}` }));
  return { scroller, host, ctl: mountOutlineRows(host, rows, () => {}) };
}

afterEach(() => {
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

it('高亮项滚出侧栏可视区：把侧栏滚到让它落在可视区上三分之一处；仍在可视区时不滚；不经 scrollIntoView', async () => {
  const intoView = vi.fn();
  const original = Element.prototype.scrollIntoView;
  Element.prototype.scrollIntoView = intoView;
  try {
    const { scroller, host, ctl } = mount();
    // 第 15 个标题在首屏 20 行内：侧栏不滚
    ctl.setCurrent(lineOf(15));
    expect(scroller.scrollTop).toBe(0);
    // 第 600 个标题滚出可视区：落到上三分之一处
    ctl.setCurrent(lineOf(600));
    expect(scroller.scrollTop).toBe(restAt(600));
    // 回到靠前的标题：行顶已在可视区上方
    ctl.setCurrent(lineOf(10));
    expect(scroller.scrollTop).toBe(restAt(10));
    // 第 11 个标题仍在可视区 [80, 560) 内：不滚；高亮随帧落到它身上
    ctl.setCurrent(lineOf(11));
    expect(scroller.scrollTop).toBe(restAt(10));
    const painted = Promise.withResolvers<void>();
    requestAnimationFrame(() => painted.resolve());
    await painted.promise;
    expect(host.querySelector<HTMLElement>('.sym-item.cur')?.dataset.line).toBe(String(lineOf(11)));
    expect(intoView).not.toHaveBeenCalled();
    ctl.dispose();
  } finally {
    Element.prototype.scrollIntoView = original;
  }
});

it('用户刚手动滚动过侧栏：冷却期内不抢滚动，期满恢复保活', () => {
  const now = vi.spyOn(performance, 'now').mockReturnValue(10_000);
  const { scroller, ctl } = mount();
  ctl.setCurrent(lineOf(600));
  expect(scroller.scrollTop).toBe(restAt(600));
  // 用户把侧栏滚回顶部
  scroller.scrollTop = 0;
  scroller.dispatchEvent(new WheelEvent('wheel'));
  now.mockReturnValue(10_000 + 799);
  ctl.setCurrent(lineOf(900));
  expect(scroller.scrollTop).toBe(0);
  now.mockReturnValue(10_000 + 800);
  ctl.setCurrent(lineOf(700));
  expect(scroller.scrollTop).toBe(restAt(700));
  ctl.dispose();
});
