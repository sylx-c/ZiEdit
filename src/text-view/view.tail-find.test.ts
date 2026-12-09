// @vitest-environment jsdom
// 日志跟随：用户上翻查看历史时不被索引事件拽回底部，滚回底部后恢复贴底；
// 查找高亮：大小写不敏感时命中区间落在原文上
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TextView } from './view';

function fixture() {
  const view = new TextView(document.createElement('div'), 'app.log', {
    onStatus: () => {}, onScrollPersist: () => {}, onBookmarksChange: () => {}, restoreScroll: 0,
  });
  // jsdom 无布局：几何量按固定值供给；绘制与填充 / 上报调度与贴底判定无关，换成空实现
  let contentHeight = 10_000;
  const inner = view as unknown as {
    scroller: HTMLDivElement; sizer: HTMLDivElement;
    render: () => void; scheduleFill: () => void; scheduleScrollReport: () => void;
    onScroll: () => void; syncFollow: () => void;
    lineFindRanges: (text: string) => Array<{ from: number; to: number }>;
  };
  inner.scroller = document.createElement('div');
  inner.sizer = document.createElement('div');
  Object.defineProperty(inner.sizer, 'clientHeight', { get: () => contentHeight });
  Object.defineProperty(inner.scroller, 'clientHeight', { get: () => 600 });
  Object.defineProperty(inner.scroller, 'scrollHeight', { get: () => contentHeight });
  inner.render = () => {};
  inner.scheduleFill = () => {};
  inner.scheduleScrollReport = () => {};
  return { view, inner, grow: (height: number): void => { contentHeight = height; } };
}

afterEach(() => vi.useRealTimers());

describe('日志跟随贴底', () => {
  it('开启即贴底；上翻后索引事件不再拽回底部；滚回底部后恢复', () => {
    vi.useFakeTimers();
    const { view, inner, grow } = fixture();
    view.toggleFollow();
    expect(inner.scroller.scrollTop).toBe(10_000);
    inner.scroller.scrollTop = 8_000;
    inner.onScroll();
    grow(12_000);
    inner.syncFollow();
    expect(inner.scroller.scrollTop).toBe(8_000);
    inner.scroller.scrollTop = 12_000 - 600;
    inner.onScroll();
    grow(14_000);
    inner.syncFollow();
    expect(inner.scroller.scrollTop).toBe(14_000);
    view.destroy();
  });
});

describe('查找高亮偏移', () => {
  it('大小写不敏感时命中区间落在原文上（折叠改变长度的字符之后不错位）', () => {
    const { view, inner } = fixture();
    view.setFindNeedle('x', false);
    expect(inner.lineFindRanges('İx')).toEqual([{ from: 1, to: 2 }]);
    view.setFindNeedle('İ', false);
    expect(inner.lineFindRanges('aİb')).toEqual([{ from: 1, to: 2 }]);
    view.setFindNeedle('', false);
    expect(inner.lineFindRanges('İx')).toEqual([]);
    view.destroy();
  });
});
