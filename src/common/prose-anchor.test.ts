// PM 富文本侧语义锚（跨内核位置语言）的纯几何契约：capture ⇄ top 互逆、首标题前只有比例、
// 末标题区块延伸到底、标题越界退回比例、短文档归零。
import { describe, expect, it } from 'vitest';
import { captureProseAnchor, proseAnchorTop } from './prose-anchor';

describe('prose-anchor：渲染面语义锚', () => {
  const stops = [120, 600, 1500, 2400];
  const extent = 3000;

  it('视口顶落在任一位置：记录标题序号与区块内比例，逆运算回到同一位置', () => {
    for (const top of [0, 60, 121, 300, 900, 2450, 3000]) {
      const anchor = captureProseAnchor(top, stops, extent);
      expect(proseAnchorTop(anchor, stops, extent), `top=${top}`).toBeCloseTo(top, 6);
    }
  });

  it('首个标题之前只有整体比例，不带标题序号', () => {
    expect(captureProseAnchor(0, stops, extent)).toEqual({ heading: -1, fraction: 0, ratio: 0 });
    expect(captureProseAnchor(60, stops, extent)).toMatchObject({ heading: -1, ratio: 0.02 });
    expect(captureProseAnchor(120, stops, extent).heading).toBe(0);
    expect(captureProseAnchor(121, stops, extent).heading).toBe(0); // 1px 容差：贴着标题顶不算进入下一区
  });

  it('末个标题的区块延伸到内容底部（可滚动终点）', () => {
    expect(captureProseAnchor(2700, stops, extent)).toMatchObject({ heading: 3, fraction: 0.5 });
    expect(proseAnchorTop({ heading: 3, fraction: 0.5, ratio: 0 }, stops, extent)).toBe(2700);
  });

  it('标题序号越界（文档已变/标题被删）时退回整体比例，不抛错', () => {
    expect(proseAnchorTop({ heading: 7, fraction: 0.4, ratio: 0.25 }, stops, extent)).toBeCloseTo(750);
    expect(proseAnchorTop({ heading: -1, fraction: 0, ratio: 0.5 }, [], 0)).toBe(0);
    expect(proseAnchorTop({ heading: -1, fraction: 0, ratio: 2 }, [], 1000)).toBe(1000); // 比例钳制
  });

  it('比例按可滚动高度钳制；无可滚动高度（短文档）时一切归零', () => {
    expect(captureProseAnchor(9999, [5000], 1000).ratio).toBe(1);
    expect(captureProseAnchor(0, [10], 0)).toEqual({ heading: -1, fraction: 0, ratio: 0 });
    expect(proseAnchorTop({ heading: 0, fraction: 1, ratio: 1 }, [10], 0)).toBe(10);
  });

  it('scroll-anchor 再导出同一实现（跨形态位置语言一事一处）', async () => {
    const reexported = await import('./scroll-anchor');
    expect(reexported.captureProseAnchor).toBe(captureProseAnchor);
    expect(reexported.proseAnchorTop).toBe(proseAnchorTop);
  });
});
