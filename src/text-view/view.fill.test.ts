// @vitest-environment jsdom
// 补取行后重绘回归：滚动超过 overscan 视窗时，渲染键的其他部分不变，
// 行缓存补齐（cacheVersion 递增）后 fillWindow 的渲染不得被键短路跳过
import { describe, expect, it } from 'vitest';
import { TextView } from './view';

function fixture() {
  const view = new TextView(document.createElement('div'), 'app.log', {
    onStatus: () => {}, onScrollPersist: () => {}, onBookmarksChange: () => {}, restoreScroll: 0,
  });
  const inner = view as unknown as {
    buildDom: () => void;
    scroller: HTMLDivElement;
    viewport: HTMLElement;
    totalLines: number;
    indexing: boolean;
    dispCount: number;
    lines: { set: (n: number, text: string) => void; has: (n: number) => boolean };
    cacheVersion: number;
    render: () => void;
    fillWindow: () => Promise<void>;
  };
  inner.buildDom();
  inner.totalLines = 200;
  inner.indexing = false;
  Object.defineProperty(inner.scroller, 'clientHeight', { get: () => 600 });
  Object.defineProperty(inner.scroller, 'scrollHeight', { get: () => 200 * 19.2 });
  return { view, inner };
}

describe('fillWindow 补取后的重绘', () => {
  it('渲染键未变但行缓存到位时，空白占位行随 cacheVersion 重绘为实际内容', async () => {
    const { view, inner } = fixture();
    // 先渲染：视口 1..72 行全部缺行 → 空白占位行（滚动跳过 overscan 后的真实中间态）
    inner.render();
    const before = inner.viewport.textContent ?? '';
    expect(before).not.toContain('L50');
    // 补取完成：行入缓存并递增 cacheVersion（fillWindow / 采样路径的实际副作用）
    for (let n = 1; n <= 72; n++) inner.lines.set(n, `L${n}`);
    inner.cacheVersion++;
    await inner.fillWindow();
    expect(inner.viewport.textContent).toContain('L50');
    view.destroy();
  });
});
