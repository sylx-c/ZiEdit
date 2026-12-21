import { describe, expect, it } from 'vitest';
import { parsePairs, replaceDocLines, replaceInLine } from './replace';

const base = { find: 'AA', replaceWith: 'BB', caseSensitive: true, wholeWord: false, regex: false };

describe('replaceInLine 基础', () => {
  it('全行替换并计数', () => {
    const r = replaceInLine('aAAbAAc', base);
    expect(r?.text).toBe('aBBbBBc');
    expect(r?.count).toBe(2);
  });
  it('大小写不敏感折叠原文保留', () => {
    const r = replaceInLine('aAa aa AA', { ...base, caseSensitive: false, find: 'aa' });
    expect(r?.text).toBe('BBa BB BB');
    expect(r?.count).toBe(3);
  });
  it('无命中返回 null', () => {
    expect(replaceInLine('xyz', base)).toBeNull();
  });
});

describe('replaceInLine 全字（与查找 / 高亮同一规则）', () => {
  it('正则 + 全字：词内出现不替换，词字符按 Unicode 判定（汉字算词字符）', () => {
    const r = replaceInLine('cat concat 目录cat cat', { find: 'cat', replaceWith: 'X', caseSensitive: true, wholeWord: true, regex: true });
    expect(r?.text).toBe('X concat 目录cat X');
    expect(r?.count).toBe(2);
  });
  it('字面量 + 全字：汉字算词字符，词内出现不替换', () => {
    const r = replaceInLine('cat 目录cat cat', { find: 'cat', replaceWith: 'X', caseSensitive: true, wholeWord: true, regex: false });
    expect(r?.text).toBe('X 目录cat X');
    expect(r?.count).toBe(2);
  });
});

describe('replaceInLine 列范围（002 规则 22）', () => {
  const line = '0123456789'; // AA 在窗口外
  it('区间内替换、区间外不动', () => {
    const r = replaceInLine('xxAAyyAAzz', { ...base, colStart: 6, colEnd: 10 });
    expect(r?.text).toBe('xxAAyyBBzz');
    expect(r?.count).toBe(1);
  });
  it('起止含端点', () => {
    const r = replaceInLine('aAbA', { ...base, find: 'Ab', replaceWith: 'X', colStart: 2, colEnd: 3 });
    expect(r?.text).toBe('aXA'); // 第 2~3 列（含）= 'Ab' 被替换
  });
  it('窗口为空/null', () => {
    expect(replaceInLine(line, { ...base, colStart: 5, colEnd: 4 })).toBeNull();
    expect(replaceInLine('', base)).toBeNull();
  });
});

describe('replaceInLine 正则与全字', () => {
  it('正则与 $1', () => {
    const r = replaceInLine('err-101 err-205', { find: 'err-(\\d+)', replaceWith: 'E$1', caseSensitive: true, wholeWord: false, regex: true });
    expect(r?.text).toBe('E101 E205');
    expect(r?.count).toBe(2);
  });
  it('全字跳过子串', () => {
    const r = replaceInLine('the theme there', { find: 'the', replaceWith: 'X', caseSensitive: true, wholeWord: true, regex: false });
    expect(r?.text).toBe('X theme there');
    expect(r?.count).toBe(1);
  });
  it('非法正则与跨端不支持的环视/反向引用显式报错（SC-001）', () => {
    expect(() => replaceInLine('a', { find: '(', replaceWith: 'x', caseSensitive: true, wholeWord: false, regex: true })).toThrow('Regex error:');
    expect(() => replaceInLine('aa', { find: '(a)\\1', replaceWith: 'x', caseSensitive: true, wholeWord: false, regex: true })).toThrow('Regex error:');
    expect(() => replaceInLine('ab', { find: 'a(?=b)', replaceWith: 'x', caseSensitive: true, wholeWord: false, regex: true })).toThrow('Regex error:');
  });
});

describe('replaceInLine 共同向量（希腊语 / İ / 扩展汉字 / 列边界）', () => {
  it('Σ/ς 归一与大小写敏感分离', () => {
    expect(replaceInLine('ΟΔΟΣ Σ', { ...base, find: 'ς', replaceWith: 'X', caseSensitive: false })).toEqual({ text: 'ΟΔΟX X', count: 2 });
    expect(replaceInLine('Σ σ ς', { ...base, find: 'σ', replaceWith: 'X', caseSensitive: false })).toEqual({ text: 'X X X', count: 3 });
    expect(replaceInLine('ΟΔΟΣ Σ', { ...base, find: 'ς', replaceWith: 'X', caseSensitive: true })).toBeNull();
  });
  it('İ 展开映射到原字符且不破坏后续字符', () => {
    expect(replaceInLine('İ i', { ...base, find: 'i', replaceWith: 'X', caseSensitive: false })).toEqual({ text: 'X X', count: 2 });
  });
  it('扩展汉字 𠮷a a 全字替换只命中最后一个 a', () => {
    expect(replaceInLine('𠮷a a', { ...base, find: 'a', replaceWith: 'X', caseSensitive: false, wholeWord: true })).toEqual({ text: '𠮷a X', count: 1 });
  });
  it('列范围只替换完整落入窗口且满足整行词边界的命中', () => {
    expect(replaceInLine('foo bar baz', { find: 'bar', replaceWith: 'X', caseSensitive: true, wholeWord: true, regex: false, colStart: 5, colEnd: 6 })).toBeNull();
    expect(replaceInLine('foo bar baz', { find: 'bar', replaceWith: 'X', caseSensitive: true, wholeWord: true, regex: false, colStart: 5, colEnd: 7 })).toEqual({ text: 'foo X baz', count: 1 });
    expect(replaceInLine('abarc', { find: 'bar', replaceWith: 'X', caseSensitive: true, wholeWord: true, regex: false, colStart: 2, colEnd: 4 })).toBeNull();
  });
});

describe('replaceInLine 字面量大小写不敏感按原文对齐', () => {
  it('折叠改变 UTF-16 长度的字符（İ）之后仍按原文偏移替换', () => {
    const r = replaceInLine('İx', { ...base, find: 'x', replaceWith: 'R', caseSensitive: false });
    expect(r?.text).toBe('İR');
    expect(r?.count).toBe(1);
  });
  it('按 Unicode 简单折叠匹配（开尔文符号 = k），命中长度取自原文', () => {
    const r = replaceInLine('a\u{212A}b', { ...base, find: 'k', replaceWith: 'K', caseSensitive: false });
    expect(r?.text).toBe('aKb');
    expect(r?.count).toBe(1);
  });
  it('全字与次数上限照旧生效', () => {
    const r = replaceInLine('ab aB ab', { ...base, find: 'ab', replaceWith: 'X', caseSensitive: false, limit: 2 });
    expect(r?.text).toBe('X X ab');
    expect(r?.count).toBe(2);
    expect(replaceInLine('theme', { ...base, find: 'the', replaceWith: 'X', caseSensitive: false, wholeWord: true })).toBeNull();
  });
});

describe('replaceInLine 替换串按原生 replace 模板语义展开', () => {
  const re = (find: string, replaceWith: string, line = 'a') =>
    replaceInLine(line, { ...base, find, replaceWith, regex: true });
  it('$10 = 一位组 + 字面数字；$$ = 字面 $', () => {
    expect(re('(a)', '$10')?.text).toBe('a0');
    expect(re('(a)', 'cost $$5')?.text).toBe('cost $5');
  });
  it('未参与的组为空串；编号超出范围时保留字面', () => {
    expect(re('(a)|(b)', '[$1$2]', 'b')?.text).toBe('[b]');
    expect(re('(a)', '$5')?.text).toBe('$5');
    expect(re('(a)', '$0')?.text).toBe('$0');
    expect(re('(?<x>a)', '<$<x>>')?.text).toBe('<a>');
    expect(re('(?<x>a)', '$<y>')?.text).toBe('');
    expect(re('(a)', '$<y>')?.text).toBe('$<y>');
    expect(re('(a)', '$01')?.text).toBe('a');
  });
  it('$& 与命中前后的片段', () => {
    expect(re('b', '[$&]', 'abc')?.text).toBe('a[b]c');
    expect(re('b', "$`|$'", 'abc')?.text).toBe('aa|cc');
  });
  it('零宽匹配按 Unicode 码点推进，不拆分非 BMP 字符', () => {
    expect(re('(?:)', '|', 'a𠮷b')).toEqual({ text: '|a|𠮷|b|', count: 4 });
  });
});

describe('replaceDocLines', () => {
  it('跨行收集变更（1-based 行号）', () => {
    const { changes, count } = replaceDocLines(['AAx', 'none', 'yAA'], base);
    expect(changes.map(c => c.line)).toEqual([1, 3]);
    expect(count).toBe(2);
    expect(changes[0].text).toBe('BBx');
  });
});

describe('parsePairs（002 规则 28）', () => {
  it('TAB 成对、空行与缺 TAB 跳过', () => {
    const pairs = parsePairs('foo\tFOO\n\nbadline\nbar\tBAR\n\t前空跳过');
    expect(pairs).toEqual([
      { find: 'foo', replaceWith: 'FOO' },
      { find: 'bar', replaceWith: 'BAR' },
    ]);
  });
  it('替换串可为空（删除语义）', () => {
    const pairs = parsePairs('del\t');
    expect(pairs).toEqual([{ find: 'del', replaceWith: '' }]);
  });
  it('列表顺序替换（后对作用前对结果）', () => {
    let lines = ['foo bar'];
    for (const p of parsePairs('foo\tbar\nbar\tbaz')) {
      lines = lines.map(l => replaceInLine(l, { ...p, caseSensitive: true, wholeWord: false, regex: false })?.text ?? l);
    }
    expect(lines[0]).toBe('baz baz');
  });
});
