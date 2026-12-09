// word-count 的延后路径：顶层块很多的大文档第一次按片扫，没扫完返回 null，空闲里扫完后通知宿主。
import { afterEach, describe, expect, it, vi } from 'vitest';
import { markdownSchema } from './schema';
import { markdownWordStats } from './word-count';

const paragraph = (text: string) => markdownSchema.nodes.paragraph.create(null, markdownSchema.text(text));
/** 3200 块、每块 400 个汉字：逐块过一遍正则要几十毫秒，一次时间预算扫不完 */
const bigDoc = (tail: string) => markdownSchema.nodes.doc.create(
  null, Array.from({ length: 3200 }, (_, index) => paragraph(index === 3199 ? tail : '字'.repeat(400))),
);

afterEach(() => { vi.useRealTimers(); });

/** 只把 setTimeout 换成假时钟（测试环境没有 requestIdleCallback，模块退到定时器）：按需推进，不真等 */
function withFakeIdle() {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  /** 推进假时钟直到 done 变真：每一轮让排定的那一次扫描跑掉 */
  return async (done: () => boolean): Promise<void> => {
    for (let round = 0; !done(); round++) {
      if (round > 500) throw new Error('分片扫描不收敛');
      await vi.advanceTimersByTimeAsync(100);
    }
  };
}

describe('大文档的字数统计按片扫', () => {
  it('第一次没扫完返回 null、不通知；空闲里扫完后通知最后一次登记的回调，之后每次读取都是查表', async () => {
    const advanceIdle = withFakeIdle();
    const doc = bigDoc('尾');
    let first = 0, latest = 0;
    expect(markdownWordStats(doc, () => { first++; })).toBeNull();
    expect(markdownWordStats(doc, () => { latest++; })).toBeNull();
    expect(first + latest).toBe(0);
    await advanceIdle(() => latest > 0);
    const stats = markdownWordStats(doc)!;
    expect(stats).toMatchObject({ cjkChars: 3199 * 400 + 1, words: 3199 * 400 + 1, blocks: 3200, latinWords: 0 });
    expect(markdownWordStats(doc)).toBe(stats); // 同一个文档对象：引用相同，命中缓存
    await vi.advanceTimersByTimeAsync(500);
    expect(latest).toBe(1); // 扫完之后不再有排定的扫描
    // 日常大小的文档没有延后这一说：登记了回调也同步算完、不通知
    const small = markdownSchema.nodes.doc.create(null, [paragraph('你好 world')]);
    expect(markdownWordStats(small, () => { latest++; })).toMatchObject({ cjkChars: 2, latinWords: 1, blocks: 1 });
    expect(latest).toBe(1);
  });

  it('扫描途中文档变了：在途的作废，按新文档从头扫，结果与通知都是新文档的', async () => {
    const advanceIdle = withFakeIdle();
    const first = bigDoc('甲甲'), second = bigDoc('乙乙乙');
    expect(markdownWordStats(first, () => { throw new Error('旧文档的回调不该被通知'); })).toBeNull();
    let notified = 0;
    expect(markdownWordStats(second, () => { notified++; })).toBeNull();
    await advanceIdle(() => notified > 0);
    expect(notified).toBe(1);
    expect(markdownWordStats(second)).toMatchObject({ cjkChars: 3199 * 400 + 3, blocks: 3200 });
    expect(markdownWordStats(first)).toMatchObject({ cjkChars: 3199 * 400 + 2, blocks: 3200 }); // 没人接延后的结果：同步算完
  });
});
