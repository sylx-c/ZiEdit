// text-stats 的分片扫描：大文本的字数在状态栏按片推进，结果必须与一次扫完整篇逐项相同。
import { describe, expect, it } from 'vitest';
import {
  createSourceStatsSource, scanSourceSlice, sourceScanDone, sourceScanStats, sourceWordStats, startSourceScan, textWordStats,
} from './text-stats';

/** 一次成篇的口径（块数 = 非空行数），作为分片扫描的参照 */
function wholeTextCounts(text: string): { cjk: number; latin: number; spaces: number; blocks: number } {
  if (!text) return { cjk: 0, latin: 0, spaces: 0, blocks: 0 };
  let blocks = 0;
  for (const line of text.split('\n')) if (line.trim()) blocks++;
  const whole = textWordStats(text, blocks);
  return { cjk: whole.cjkChars, latin: whole.latinWords, spaces: text.length - whole.charsNoSpaces, blocks };
}

function seeded(seed: number): () => number {
  let state = seed >>> 0;
  return () => { state = (state * 1664525 + 1013904223) >>> 0; return state / 4294967296; };
}

/** 覆盖接缝会遇到的一切：拉丁词、数字、中日韩文字（含增补平面）、各种空白、成对与不成对的换行、组合字符 */
const PIECES = [
  'abc', 'Word', '中文', '日本語', '한국어', '12', '3rd', 'x1', 'a', ' ', '  ', '\t', '\n', '\n\n', ' \n', '。', '「', '𝟘', '𠀋', '😀',
  'e\u0301', ' café', 'naïve', '', '­', '\u00a0', '\r', 'end\n', '\nstart', 'a\n', '\na', ' \t', 'b  ',
];

function sliced(text: string, size: number) {
  const scan = startSourceScan(text);
  let guard = 0;
  while (!sourceScanDone(scan)) {
    scanSourceSlice(scan, size);
    if (++guard > 100000) throw new Error('分片扫描不收敛');
  }
  return sourceScanStats(scan);
}

describe('源码文本的分片扫描', () => {
  it('随机文本配各种片长：各项计数与一次扫完整篇相同', () => {
    const random = seeded(20261206);
    let cases = 0;
    for (let round = 0; round < 300; round++) {
      const length = Math.floor(random() * 60);
      let text = '';
      for (let i = 0; i < length; i++) text += PIECES[Math.floor(random() * PIECES.length)];
      const want = wholeTextCounts(text);
      for (const size of [1, 2, 3, 5, 8, 13, 64, 1024]) {
        const got = sliced(text, size);
        expect([round, size, got.cjkChars, got.latinWords, got.charsWithSpaces - got.charsNoSpaces, got.blocks])
          .toEqual([round, size, want.cjk, want.latin, want.spaces, want.blocks]);
        cases++;
      }
    }
    expect(cases).toBe(2400);
  });

  it('接缝不拆代理对：增补平面的字符逐个计入', () => {
    const text = '𠀋'.repeat(300) + '𠀋';
    expect(sliced(text, 7).cjkChars).toBe(301);
    expect(sliced('𝟘'.repeat(50), 3).latinWords).toBe(1); // 接缝两侧都是词字符：并成一个词
  });

  it('接缝两侧都是拉丁词字符时只算一个词；一行被接缝分开时只算一行', () => {
    const text = 'alpha beta\ngamma delta\n\n第三行';
    const whole = sourceWordStats(text);
    expect(whole).toMatchObject({ latinWords: 4, cjkChars: 3, blocks: 3 });
    for (const size of [1, 4, 10, 11, 12, 17, 40]) expect(sliced(text, size)).toEqual(whole);
  });

  it('超过一片的文本要分几次调度才算完：没算完沿用旧值，算完换成新值并通知一次', () => {
    let text = 'a'.repeat(10);
    let revision = 1;
    const queued: Array<() => void> = [];
    let updates = 0;
    const source = createSourceStatsSource({
      getText: () => text, revision: () => revision, syncMaxChars: 100, sliceBudgetMs: 0, // 每次调度只扫一片
      onUpdate: () => { updates++; },
      schedule: callback => { queued.push(callback); return queued.length; },
      cancel: ticket => { queued.splice((ticket as number) - 1, 1); },
    });
    expect(source.stats().charsWithSpaces).toBe(10);
    text = '词 word \n'.repeat(40000); // 32 万码元：五片
    revision = 2;
    expect(source.stats().charsWithSpaces).toBe(10); // 旧值
    expect(queued).toHaveLength(1);
    const expected = sourceWordStats(text);
    let rounds = 0;
    while (source.stats().charsWithSpaces !== expected.charsWithSpaces) {
      expect(queued).toHaveLength(1); // 没算完：始终恰有下一次调度
      queued.shift()!();
      rounds++;
    }
    expect(rounds).toBe(5);
    expect(updates).toBe(1);
    expect(source.stats()).toEqual(expected);
    expect(queued).toHaveLength(0);
  });

  it('分片重算途中版本又变：按最新版本重算，不采用旧版本的半程结果', () => {
    let text = 'a'.repeat(5000);
    let revision = 1;
    const queued: Array<() => void> = [];
    const source = createSourceStatsSource({
      getText: () => text, revision: () => revision, syncMaxChars: 100, sliceBudgetMs: 0,
      schedule: callback => { queued.push(callback); return queued.length; },
      cancel: ticket => { queued.splice((ticket as number) - 1, 1); },
    });
    source.stats();
    expect(queued).toHaveLength(1);
    queued.shift()!(); // 第一轮：5000 码元一片算完
    expect(source.stats().charsWithSpaces).toBe(5000);
    text = 'b'.repeat(70000); // 两片
    revision = 2;
    source.stats();
    expect(queued).toHaveLength(1);
    queued.shift()!(); // 第一片
    expect(queued).toHaveLength(1);
    text = 'c'.repeat(30000); // 途中换版本
    revision = 3;
    expect(source.stats().charsWithSpaces).toBe(5000); // 半程结果不上屏
    expect(queued).toHaveLength(1);
    while (queued.length) queued.shift()!();
    expect(source.stats().charsWithSpaces).toBe(30000);
  });
});
