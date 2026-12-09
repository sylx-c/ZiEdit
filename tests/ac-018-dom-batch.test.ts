// @vitest-environment jsdom
// NodeView 异步回写的合并执行（pm/dom-batch.ts）与标题停靠点的直达查找（2026-11-24 真机 CPU profile：
// dense-2m 挂载期一半的主线程时间耗在「逐个回写 → ProseMirror 每批 flush → 强制布局读选区」，
// 滚动帧里的 currentHeadingIndex 则是「整篇重算标题 + 每个标题线性找 DOM」）。
import { afterEach, describe, expect, it, vi } from 'vitest';
import { batchDomWrite, createDomBatcher, DOM_BATCH_SLICE_MS, DOM_BATCH_THRESHOLD, DOM_BATCH_WINDOW_MS, shouldBatchDomWrites } from '../src/markdown-view/pm/dom-batch';
import { createMarkdownKernel, MarkdownSurface } from '../src/markdown-view/pm/view';
import { markdownHeadings } from '../src/markdown-view/pm/navigation';
import { captureProseAnchor } from '../src/common/prose-anchor';

describe('回写合并器', () => {
  afterEach(() => vi.useRealTimers());

  it('未启用时立即执行（小文档：强制布局本就便宜，回写时机不变）', () => {
    const batcher = createDomBatcher(false);
    const ran: number[] = [];
    batcher.add(() => ran.push(1)); batcher.add(() => ran.push(2));
    expect(ran).toEqual([1, 2]);
    expect(batcher.size).toBe(0);
  });

  it('启用时同一时间窗内的回写合并成一批，窗到才执行', () => {
    vi.useFakeTimers();
    const batcher = createDomBatcher(true);
    const ran: number[] = [];
    batcher.add(() => ran.push(1));
    vi.advanceTimersByTime(DOM_BATCH_WINDOW_MS - 5);
    batcher.add(() => ran.push(2));
    expect(ran).toEqual([]);
    expect(batcher.size).toBe(2);
    vi.advanceTimersByTime(5);
    expect(ran).toEqual([1, 2]); // 同一批里顺序执行
    expect(batcher.size).toBe(0);
    // 窗口结束后新来的回写进入下一批
    batcher.add(() => ran.push(3));
    expect(ran).toEqual([1, 2]);
    vi.advanceTimersByTime(DOM_BATCH_WINDOW_MS);
    expect(ran).toEqual([1, 2, 3]);
  });

  it('flush() 立即执行全部排队回写并取消定时器；一个回写出错不连累同批其余回写', () => {
    vi.useFakeTimers();
    const batcher = createDomBatcher(true);
    const ran: string[] = [];
    const errors: unknown[] = [];
    const onError = (event: ErrorEvent) => { errors.push(event.error); event.preventDefault(); };
    // 回写里的异常经全局 error 事件上报（门禁的错误收集器监听同一事件）：不吞掉，也不阻断同批
    window.addEventListener('error', onError);
    batcher.add(() => { ran.push('a'); });
    batcher.add(() => { throw new Error('boom'); });
    batcher.add(() => { ran.push('c'); });
    batcher.flush();
    expect(ran).toEqual(['a', 'c']);
    expect(errors).toHaveLength(1);
    expect((errors[0] as Error).message).toBe('boom');
    expect(batcher.size).toBe(0);
    vi.advanceTimersByTime(DOM_BATCH_WINDOW_MS * 2); // 定时器已取消，不会二次执行
    expect(ran).toEqual(['a', 'c']);
    window.removeEventListener('error', onError);
  });

  it('一批回写累计超过时间预算时，余下的顺延到下一个窗口；flush() 仍立即执行全部', () => {
    vi.useFakeTimers();
    // 每读一次时钟前进 (预算 + 1)ms：第一个任务之后即超预算
    let now = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => (now += DOM_BATCH_SLICE_MS + 1));
    const batcher = createDomBatcher(true);
    const ran: string[] = [];
    for (const id of ['a', 'b', 'c', 'd']) batcher.add(() => ran.push(id));
    vi.advanceTimersByTime(DOM_BATCH_WINDOW_MS);
    expect(ran).toEqual(['a']); // 滚动初期 Worker 一次返回多块着色：不挤成一个长任务
    expect(batcher.size).toBe(3);
    vi.advanceTimersByTime(DOM_BATCH_WINDOW_MS);
    expect(ran).toEqual(['a', 'b']);
    expect(batcher.size).toBe(2);
    batcher.flush();
    expect(ran).toEqual(['a', 'b', 'c', 'd']);
    expect(batcher.size).toBe(0);
  });

  it('batchDomWrite 按文档大小决定是否合并', () => {
    vi.useFakeTimers();
    const small = { state: { doc: { content: { size: DOM_BATCH_THRESHOLD - 1 } } } };
    const large = { state: { doc: { content: { size: DOM_BATCH_THRESHOLD } } } };
    expect(shouldBatchDomWrites(small.state.doc)).toBe(false);
    expect(shouldBatchDomWrites(large.state.doc)).toBe(true);
    const ran: string[] = [];
    batchDomWrite(small, () => ran.push('small'));
    expect(ran).toEqual(['small']);
    batchDomWrite(large, () => ran.push('large-1'));
    batchDomWrite(large, () => ran.push('large-2'));
    expect(ran).toEqual(['small']);
    vi.advanceTimersByTime(DOM_BATCH_WINDOW_MS);
    expect(ran).toEqual(['small', 'large-1', 'large-2']);
  });
});

describe('标题停靠点', () => {
  const mounted: MarkdownSurface[] = [];
  afterEach(() => { for (const surface of mounted) surface.destroy(); mounted.length = 0; document.body.replaceChildren(); });

  it('顶层标题按文档子节点序号直达，引用 / 列表里的标题退回逐个定位；滚动帧里的读取不再线性扫描', () => {
    const host = document.createElement('div');
    document.body.append(host);
    const source = ['# 一', '', '> ## 引用内', '', '### 三', '', '- #### 列表内', ''].join('\n');
    const kernel = createMarkdownKernel({ mode: 'md', source, write: () => '' });
    const surface = new MarkdownSurface(host, 'C:\\doc.md', kernel);
    mounted.push(surface);
    const view = kernel.view!;
    const headings = markdownHeadings(kernel.state.doc);
    expect(headings.map(heading => heading.topLevelIndex)).toEqual([0, -1, 2, -1]);
    // 直达下标取到的必须就是 ProseMirror 自己给出的节点 DOM
    const children = view.dom.children;
    expect(children[0]).toBe(view.nodeDOM(headings[0]!.position));
    expect(children[2]).toBe(view.nodeDOM(headings[2]!.position));
    const linear = vi.spyOn(view, 'nodeDOM');
    expect(Number.isInteger(surface.currentHeadingIndex())).toBe(true);
    // 一个滚动帧的读取：只有校准用的那一次线性查找（嵌套标题走同一次查找的回退路径时计入）
    expect(linear.mock.calls.length).toBeLessThan(headings.length + 1);
  });

  it('标题全在顶层时走二分：结果与全量停靠点一致，几何读取次数不随标题数增长', () => {
    const host = document.createElement('div');
    document.body.append(host);
    const count = 400;
    const source = Array.from({ length: count }, (_, i) => `## 第 ${i} 节\n\n正文 ${i}。`).join('\n\n');
    const kernel = createMarkdownKernel({ mode: 'md', source, write: () => '' });
    const surface = new MarkdownSurface(host, 'C:\\doc.md', kernel);
    mounted.push(surface);
    const view = kernel.view!;
    const linear = vi.spyOn(view, 'nodeDOM');
    const rect = vi.spyOn(Element.prototype, 'getBoundingClientRect');
    // jsdom 没有布局：所有标题顶边相同，全量停靠点全是 0，当前标题即最后一个
    const expected = captureProseAnchor(0, new Array<number>(count).fill(0), 0).heading;
    expect(surface.currentHeadingIndex()).toBe(expected);
    expect(linear.mock.calls.length).toBe(1); // 仅偏移校准
    // 二分：约 log₂(400) ≈ 9 次，另加首尾两次
    expect(rect.mock.calls.length).toBeLessThan(16);
    // 位置锚同样走二分：jsdom 里所有停靠点为 0、区块内比例为 0，锚落在最后一个标题的行上（每节 4 行，标题行 = i*4+1）
    expect(surface.sourceAnchorLine()).toBeCloseTo((count - 1) * 4 + 1, 5);
  });
});
