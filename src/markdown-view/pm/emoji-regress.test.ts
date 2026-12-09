// PM 解析器的 Emoji / BOM 回归（承接旧 render-correctness.test.ts 的 MD-04 字符集回归锁与 BOM 用例；
// 其余 GFM 构造对照见 grammar-matrix 与 ac-018-security）。
import { describe, expect, it } from 'vitest';
import { parseMarkdown } from './markdown-parser';
import emojiTable from '../unicode-emojis.json';

const text = (source: string): string => parseMarkdown(source).textContent;

describe('Emoji 别名（MD-04）', () => {
  it('含 + / 连字符的别名替换为字符，未知别名与空别名保持字面', () => {
    const out = text(':+1: :-1: :hand_with_index_finger_and_thumb-crossed: :flag-sark: :smile: :+no_such: ::');
    for (const ch of ['👍', '👎', '🫰', '🇨🇶', '😄']) expect(out).toContain(ch);
    expect(out).toContain(':+no_such:');
    expect(out).toContain('::');
  });

  it('全量别名表都能被识别（字符集回归锁：没有任何别名退化为字面）', () => {
    const bad = Object.keys(emojiTable).filter(alias => text(`:${alias}:`).includes(`:${alias}:`));
    expect(bad).toEqual([]);
  });

  it('表格分隔行 ：-: / :---: 不被误判为 Emoji；行内代码里的别名不替换', () => {
    const table = '| a | b |\n| --- | :---: |\n| x | y |';
    expect(parseMarkdown(table).firstChild?.type.name).toBe('table');
    expect(text(table)).not.toMatch(/👍|😄/);
    expect(text('`:smile:`')).toBe(':smile:');
  });
});

describe('输入归一', () => {
  it('前导 BOM 剥离后标题正常解析（BOM 不进正文）', () => {
    const out = text('\uFEFF# 标题\n\n正文\n');
    expect(out.startsWith('标题')).toBe(true);
    expect(out).not.toContain('\uFEFF');
  });
});
