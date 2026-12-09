// @vitest-environment jsdom
// 渲染预览（整篇呈现）里「源码行 → 滚动位置」的两种折算：
// - content（带行号打开 / 跳转到源码行）：比例落在区块内容上，目标行之后的第一个块贴近视口顶。
//   按可滚动高度折算会让它离视口顶「比例 × 视口高」那么远——文档只有开头一个标题、目标在末尾附近时
//   低出大半个视口（2026-11-30 实机：doc.md:59 的目标块离视口顶 291px）。
// - anchor（缺省；切回标签 / 换形态后按锚点行还原位置）：与阅读位置锚互为逆运算，还原不漂移。
import { afterEach, describe, expect, it } from 'vitest';
import { createMarkdownKernel, MarkdownSurface } from '../src/markdown-view/pm/view';

const mounted: MarkdownSurface[] = [];
afterEach(() => {
  for (const surface of mounted.splice(0)) surface.destroy();
  document.body.replaceChildren();
});
const flush = async (): Promise<void> => {
  for (let i = 0; i < 40; i++) await Promise.resolve();
  await new Promise<void>(resolve => setTimeout(resolve, 0));
};
const rect = (top: number) => ({ top, bottom: top, left: 0, right: 0, width: 0, height: 0, x: 0, y: top, toJSON: () => ({}) }) as DOMRect;

/** 挂一份小文档（不窗口化），滚动容器给确定的假几何：内容总高 5000px、视口 500px、可滚动 4500px。 */
async function mountWholeDocument(): Promise<{ surface: MarkdownSurface; scroller: HTMLElement; lines: number }> {
  const source = '# 手册\n\n' + Array.from({ length: 40 }, (_, i) => `row ${i + 1}\n\n`).join('');
  const host = document.createElement('div');
  document.body.append(host);
  const kernel = createMarkdownKernel({ mode: 'md', source, write: () => '' });
  const surface = new MarkdownSurface(host, 'C:\\doc.md', kernel);
  mounted.push(surface);
  await flush();
  expect(surface.windowStats()?.active, '小文档不窗口化，走整篇呈现的折算').not.toBe(true);
  const scroller = host.querySelector('.md-pm-scroll') as HTMLElement;
  Object.defineProperty(scroller, 'scrollHeight', { configurable: true, get: () => 5000 });
  Object.defineProperty(scroller, 'clientHeight', { configurable: true, get: () => 500 });
  // jsdom 没有排版：容器固定在视口 100px 处，标题随内容滚动（内容偏移 0）——标题停靠点因此恒为 0
  scroller.getBoundingClientRect = () => rect(100);
  (kernel.view!.dom.children[0] as HTMLElement).getBoundingClientRect = () => rect(100 - scroller.scrollTop);
  return { surface, scroller, lines: source.split('\n').length }; // 与阅读面的行数口径一致：换行数 + 1
}

describe('渲染预览：按源码行定位', () => {
  it('带行号定位（content）：落点按内容总高折算，目标行之后的第一个块贴近视口顶', async () => {
    const { surface, scroller, lines } = await mountWholeDocument();
    for (const line of [10, 30, 60, 82]) {
      scroller.scrollTop = 0;
      surface.scrollToSourceLine(line, 'content');
      // 首个标题在第 1 行，其后直到文末是同一个区块：比例 =（行 − 1）/ 总行数，按内容总高折算，再按可滚动范围截断
      expect(scroller.scrollTop, `line ${line}`).toBeCloseTo(Math.min(((line - 1) / lines) * 5000, 4500), 0);
    }
  });

  it('按锚点行还原位置（缺省 anchor）：与阅读位置锚互为逆运算，离开时的位置回来时不漂移', async () => {
    const { surface, scroller } = await mountWholeDocument();
    for (const top of [0, 1200, 3000, 4500]) {
      scroller.scrollTop = top;
      const anchorLine = surface.sourceAnchorLine()!;
      scroller.scrollTop = 0;
      surface.scrollToSourceLine(anchorLine);
      expect(scroller.scrollTop, `restore from ${top}`).toBeCloseTo(top, 0);
      // 同一个行号按 content 折算会落到更靠下的位置（多出「比例 × 视口高」）：还原位置不能用它
      scroller.scrollTop = 0;
      surface.scrollToSourceLine(anchorLine, 'content');
      expect(scroller.scrollTop, `content mapping from ${top}`).toBeCloseTo(Math.min((top / 4500) * 5000, 4500), 0);
    }
  });
});
