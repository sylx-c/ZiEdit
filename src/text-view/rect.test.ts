import { describe, expect, it } from 'vitest';
import {
  charAtVisualCol,
  clusterDeleteRange,
  columnNumberFormatter,
  columnNumberSequence,
  columnPasteChanges,
  DEFAULT_COLUMN_NUMBERING,
  docOfLines,
  formatColumnNumber,
  insertColumnChanges,
  normalizeColumnNumbering,
  rectFromCells,
  rectLines,
  rectOf,
  rectOfCursors,
  rectSpanOfCells,
  rectText,
  rectVirtualCells,
  stepVisualCol,
  visualColOf,
  visualWidth,
} from './rect';

const DOC = docOfLines(['12', '34', '5678']);
const cp = String.fromCodePoint;

describe('rectOf（矩形重建）', () => {
  it('三行选区推回矩形 [colStart, colEnd)', () => {
    // 第 1-3 行各选 1 个字符（"1/3/5"）：行 1 列 0 起
    const r = rectOf(
      [
        { from: 0, to: 1 },
        { from: 3, to: 4 },
        { from: 6, to: 7 },
      ],
      DOC
    );
    expect(r).toEqual({ fromLine: 1, toLine: 3, colStart: 0, colEnd: 1 });
  });
  it('短行空选区（钳到行尾）不参与列推算', () => {
    // 行 3 选 [7,9)（"78"），行 1/2 只到行尾后的空选区在 col 2 → 视为短行退化
    const r = rectOf(
      [
        { from: 2, to: 2 },
        { from: 5, to: 5 },
        { from: 7, to: 9 },
      ],
      DOC
    );
    expect(r).toEqual({ fromLine: 1, toLine: 3, colStart: 1, colEnd: 3 });
  });
  it('行不连续 → null', () => {
    expect(rectOf([{ from: 0, to: 1 }, { from: 6, to: 7 }], DOC)).toBeNull();
  });
  it('真跨行且行不连续 → null', () => {
    expect(rectOf([{ from: 0, to: 4 }, { from: 6, to: 7 }], DOC)).toBeNull();
  });
  it('CM 短行越界 range 钳回本行后仍是矩形', () => {
    // 12 / 34 / 56；每行 to 伸进下一行 1 个位置
    const lines = ['12', '34', '56'];
    const doc = docOfLines(lines);
    const r = rectOf(
      [
        { from: 0, to: 3 },
        { from: 3, to: 6 },
        { from: 6, to: 8 },
      ],
      doc
    );
    expect(r).toEqual({ fromLine: 1, toLine: 3, colStart: 0, colEnd: 2 });
    expect(rectText(r!, n => lines[n - 1]!)).toEqual(['12', '34', '56']);
  });
  it('单个 range → null（非矩形）', () => {
    expect(rectOf([{ from: 0, to: 2 }], DOC)).toBeNull();
  });
});

describe('rectOfCursors（选区推回列会话）', () => {
  it('全零宽光标：列取各行里最靠右的视觉列——短行上的光标被钳在行尾，不代表真实列位', () => {
    // 行 1「abcd」光标在列 3；行 2「x」被钳在行尾（列 1）
    const doc = docOfLines(['abcd', 'x']);
    expect(rectOfCursors([{ from: 3, to: 3 }, { from: 6, to: 6 }], doc)).toEqual({ fromLine: 1, toLine: 2, colStart: 3, colEnd: 3 });
  });
  it('有宽选区给出公共窗口', () => {
    const doc = docOfLines(['abcd', 'efgh']);
    expect(rectOfCursors([{ from: 1, to: 3 }, { from: 6, to: 8 }], doc)).toEqual({ fromLine: 1, toLine: 2, colStart: 1, colEnd: 3 });
  });
  it('行不连续的零宽光标带显式行表', () => {
    const doc = docOfLines(['a', 'b', 'c']);
    expect(rectOfCursors([{ from: 0, to: 0 }, { from: 4, to: 4 }], doc)).toEqual({ fromLine: 1, toLine: 3, colStart: 0, colEnd: 0, lines: [1, 3] });
  });
  it('同一行两个 range、跨行 range 或单个 range 都不是列', () => {
    const doc = docOfLines(['abcd', 'efgh']);
    expect(rectOfCursors([{ from: 1, to: 1 }, { from: 3, to: 3 }], doc)).toBeNull();
    expect(rectOfCursors([{ from: 2, to: 6 }, { from: 7, to: 7 }], doc)).toBeNull();
    expect(rectOfCursors([{ from: 1, to: 1 }], doc)).toBeNull();
  });
});

describe('矩形行表与端点合成', () => {
  it('rectLines：缺省是连续区间，显式行表原样返回（可升序可跳跃）', () => {
    expect(rectLines({ fromLine: 2, toLine: 5, colStart: 0, colEnd: 1 })).toEqual([2, 3, 4, 5]);
    expect(rectLines({ fromLine: 1, toLine: 5, colStart: 0, colEnd: 1, lines: [1, 3, 5] })).toEqual([1, 3, 5]);
  });
  it('竖直拖过同一格得到宽度 1 的矩形', () => {
    expect(rectFromCells({ line: 1, cell: 0 }, { line: 3, cell: 0 })).toEqual({ fromLine: 1, toLine: 3, colStart: 0, colEnd: 1 });
  });
  it('同一行不是列矩形', () => {
    expect(rectFromCells({ line: 2, cell: 0 }, { line: 2, cell: 3 })).toBeNull();
  });
  it('不同行同一格：显式要求时才是零宽的竖直多行光标；缺省与跨格都是半开矩形并含右端点格', () => {
    expect(rectSpanOfCells({ line: 1, cell: 4 }, { line: 3, cell: 4 }, true)).toEqual({ fromLine: 1, toLine: 3, colStart: 4, colEnd: 4 });
    expect(rectSpanOfCells({ line: 1, cell: 4 }, { line: 3, cell: 4 })).toEqual({ fromLine: 1, toLine: 3, colStart: 4, colEnd: 5 });
    expect(rectSpanOfCells({ line: 3, cell: 6 }, { line: 1, cell: 4 })).toEqual({ fromLine: 1, toLine: 3, colStart: 4, colEnd: 7 });
    expect(rectSpanOfCells({ line: 1, cell: 2 }, { line: 1, cell: 2 }, true)).toEqual({ fromLine: 1, toLine: 1, colStart: 2, colEnd: 3 });
  });
  it('rectVirtualCells：窗口落在本行行尾之外的格数', () => {
    const rect = { fromLine: 1, toLine: 3, colStart: 2, colEnd: 6 };
    expect(rectVirtualCells('abcdefgh', rect)).toBe(0);
    expect(rectVirtualCells('abcd', rect)).toBe(2);
    expect(rectVirtualCells('x', rect)).toBe(4);
    expect(rectVirtualCells('中', rect)).toBe(4);
  });
});

describe('rectText（视觉列切片，短行补齐到 colEnd）', () => {
  it('用户示例："12/34" 框选第 1 列 → "1\\n3"', () => {
    const lines = ['12', '34'];
    const doc2 = docOfLines(lines);
    const r = rectOf([{ from: 0, to: 1 }, { from: 3, to: 4 }], doc2)!;
    expect(rectText(r, n => lines[n - 1]!)).toEqual(['1', '3']);
  });
  it('短行补空格对齐', () => {
    const lines = ['ab', 'cdef', 'x'];
    expect(rectText({ fromLine: 1, toLine: 3, colStart: 1, colEnd: 3 }, n => lines[n - 1]!)).toEqual(['b ', 'de', '  ']);
  });
  it('整行落在窗口之外时按窗口宽度补空格；零宽窗口得到空串', () => {
    expect(rectText({ fromLine: 1, toLine: 1, colStart: 2, colEnd: 4 }, () => 'x')).toEqual(['  ']);
    expect(rectText({ fromLine: 1, toLine: 1, colStart: 3, colEnd: 3 }, () => 'abcd')).toEqual(['']);
  });
  it('窗口以 Tab 开头时，短行的补齐按 Tab 的实际停驻位算', () => {
    // '\ta'：Tab 占 [0,4)、a 占 [4,5)；窗口 [2,7) 里有 2 格落在行尾之外
    expect(rectText({ fromLine: 1, toLine: 1, colStart: 2, colEnd: 7 }, () => '\ta')).toEqual(['\ta  ']);
  });
  it('行不连续时逐行取文本', () => {
    expect(rectText({ fromLine: 1, toLine: 3, colStart: 0, colEnd: 1, lines: [1, 3] }, n => (n === 1 ? 'ab' : 'cd'))).toEqual(['a', 'c']);
  });
});

describe('视觉列（CJK 占 2 格，Tab 对齐 4 列，零宽字符不占格）', () => {
  it('竖排标点形式（U+FE10–U+FE19）按 2 格', () => {
    for (let code = 0xfe10; code <= 0xfe19; code++) expect(visualWidth(cp(code))).toBe(2);
    expect(visualColOf(cp(0xfe11) + 'ab', 1)).toBe(2);
  });
  it('独立成簇的零宽字符占 0 格，附着在可见字符上时不改变该字符的宽度', () => {
    const zwsp = cp(0x200b), zwj = cp(0x200d), bom = cp(0xfeff), variation = cp(0xfe0f);
    expect(visualWidth(zwsp)).toBe(0);
    expect(visualWidth('a' + zwsp + 'b')).toBe(2);
    expect(visualWidth(bom + 'ab')).toBe(2);
    expect(visualWidth('a' + zwj)).toBe(1);
    expect(visualWidth(cp(0x1f600) + variation)).toBe(2);
  });
  it('常见汉字占 2 格，不被误当作零宽字符', () => {
    for (const ch of ['中', '文', '愜', '行']) expect(visualWidth(ch)).toBe(2);
    expect(visualColOf('愜' + 'ab', 1)).toBe(2);
  });
  it('Tab 推进到下一个 4 列停驻位', () => {
    expect(visualWidth('\t')).toBe(4);
    expect(visualWidth('a\t')).toBe(4);
    expect(visualWidth('ab\t')).toBe(4);
    expect(visualWidth('abc\t')).toBe(4);
    expect(visualWidth('abcd\t')).toBe(8);
    expect(visualColOf('\tab', 1)).toBe(4);
    expect(visualWidth('\t', 2)).toBe(2); // 从第 2 列起的 Tab 只占 2 格
  });
  it('visualColOf / charAtVisualCol 互逆', () => {
    expect(visualColOf('中文a', 1)).toBe(2);
    expect(visualColOf('中文a', 3)).toBe(5);
    expect(charAtVisualCol('中文a', 1)).toBe(0); // 半格归左字符
    expect(charAtVisualCol('中文a', 2)).toBe(1);
    expect(charAtVisualCol('中文a', 99)).toBe(3); // 超行尾钳到末尾
  });
});

describe('stepVisualCol（一步跨一个完整字素簇）', () => {
  it('跨过 2 格宽字符时直接到它的另一侧，不停在半格上', () => {
    expect(stepVisualCol('中文ab', 0, 1)).toBe(2);
    expect(stepVisualCol('中文ab', 1, 1)).toBe(2);
    expect(stepVisualCol('中文ab', 2, 1)).toBe(4);
    expect(stepVisualCol('中文ab', 4, -1)).toBe(2);
    expect(stepVisualCol('中文ab', 3, -1)).toBe(2);
    expect(stepVisualCol('中文ab', 2, -1)).toBe(0);
    expect(stepVisualCol('中文ab', 0, -1)).toBe(0);
  });
  it('ASCII 逐格；行尾之外是虚拟空格', () => {
    expect(stepVisualCol('abc', 1, 1)).toBe(2);
    expect(stepVisualCol('abc', 1, -1)).toBe(0);
    expect(stepVisualCol('abc', 3, 1)).toBe(4);
    expect(stepVisualCol('abc', 6, 1)).toBe(7);
    expect(stepVisualCol('abc', 6, -1)).toBe(5);
    expect(stepVisualCol('abc', 4, -1)).toBe(3);
    expect(stepVisualCol('', 0, 1)).toBe(1);
  });
  it('零宽簇不成为落点：至少前进 / 后退一格', () => {
    const text = 'a' + cp(0x200b) + 'b';
    expect(stepVisualCol(text, 1, 1)).toBe(2);
    expect(stepVisualCol(text, 2, -1)).toBe(1);
  });
  it('Tab 内部的半格直接跨到停驻位', () => {
    expect(stepVisualCol('\tab', 2, 1)).toBe(4);
    expect(stepVisualCol('\tab', 3, -1)).toBe(0);
  });
});

describe('clusterDeleteRange（零宽列光标的逐行删除）', () => {
  const wide = '中文ab';
  it('退格删光标左侧一个字素簇，列位随之前移', () => {
    expect(clusterDeleteRange('abcd', 2, 'backward')).toEqual({ from: 1, to: 2, col: 1 });
    expect(clusterDeleteRange(wide, 4, 'backward')).toEqual({ from: 1, to: 2, col: 2 }); // 「文」占 2 格
  });
  it('向前删除删光标处一个字素簇，列位不动', () => {
    expect(clusterDeleteRange('abcd', 2, 'forward')).toEqual({ from: 2, to: 3, col: 2 });
    expect(clusterDeleteRange(wide, 2, 'forward')).toEqual({ from: 1, to: 2, col: 2 });
  });
  it('光标停在宽字符中间的半格：前后删除都以这个宽字符为对象', () => {
    expect(clusterDeleteRange(wide, 1, 'backward')).toEqual({ from: 0, to: 1, col: 0 });
    expect(clusterDeleteRange(wide, 1, 'forward')).toEqual({ from: 0, to: 1, col: 0 });
  });
  it('行首退格、行尾之外的虚拟格、行尾向前删除都无字符可删', () => {
    expect(clusterDeleteRange('abcd', 0, 'backward')).toBeNull();
    expect(clusterDeleteRange('abcd', 4, 'forward')).toBeNull();
    expect(clusterDeleteRange('ab', 5, 'backward')).toBeNull();
    expect(clusterDeleteRange('ab', 5, 'forward')).toBeNull();
    expect(clusterDeleteRange('', 0, 'backward')).toBeNull();
  });
  it('组合字符按整个簇删除（e + 组合重音是一个簇）；行尾退格删最后一个簇', () => {
    const text = 'e' + cp(0x0301) + 'b';
    expect(clusterDeleteRange(text, 1, 'backward')).toEqual({ from: 0, to: 2, col: 0 });
    expect(clusterDeleteRange(text, 2, 'backward')).toEqual({ from: 2, to: 3, col: 1 });
  });
});

describe('insertColumnChanges（无矩形时按视觉列插入，短行补空格）', () => {
  it('从起始行到文末，按视觉列插入（短行补空格）', () => {
    const lines = ['ab', '', 'abcdef'];
    const ch = insertColumnChanges(2, 3, n => ({ from: n === 2 ? 3 : 4, text: lines[n - 1]! }), 'X', 3);
    // 行 2（空）补 3 空格 + X；行 3 在第 3 列前插入 X
    expect(ch).toEqual([
      { from: 3, to: 3, insert: '   X' },
      { from: 7, to: 7, insert: 'X' },
    ]);
  });
  it('CJK 与 Tab 行按视觉列落位', () => {
    // 行 1「中ab」：视觉列 4 在「中」之后；行 2「\tab」：视觉列 4 在 Tab 之后
    const lines = ['中ab', '\tab', 'x'];
    // 行 1「中ab」宽 4：视觉列 4 在行尾；行 2「\tab」：视觉列 4 在 Tab 之后；行 3 短行补 3 空格
    const ch = insertColumnChanges(1, 4, n => ({ from: [0, 5, 10][n - 1]!, text: lines[n - 1]! }), 'Z', 3);
    expect(ch).toEqual([
      { from: 3, to: 3, insert: 'Z' },
      { from: 6, to: 6, insert: 'Z' },
      { from: 11, to: 11, insert: '   Z' },
    ]);
  });
});

describe('结构化列编号', () => {
  it('负数补零时负号在最前（-5 补 3 位 → -05）', () => {
    expect(formatColumnNumber(-5, { ...DEFAULT_COLUMN_NUMBERING, minDigits: 3 })).toBe('-05');
    expect(formatColumnNumber(-5, { ...DEFAULT_COLUMN_NUMBERING, minDigits: 3, prefix: 'No.', suffix: ')' })).toBe('No.-05)');
    expect(formatColumnNumber(-1234, { ...DEFAULT_COLUMN_NUMBERING, minDigits: 3 })).toBe('-1234');
    expect(formatColumnNumber(0, { ...DEFAULT_COLUMN_NUMBERING, minDigits: 2 })).toBe('00');
  });
  it('进制：十六进制大写、八进制、二进制', () => {
    const pad = { ...DEFAULT_COLUMN_NUMBERING, minDigits: 4 };
    expect(formatColumnNumber(254, { ...pad, radix: 16 })).toBe('00FE');
    expect(formatColumnNumber(10, { ...pad, radix: 8 })).toBe('0012');
    expect(formatColumnNumber(5, { ...pad, radix: 2 })).toBe('0101');
    expect(formatColumnNumber(10, { ...pad, radix: 10 })).toBe('0010');
  });
  it('任何数值输入都不产生 NaN / undefined', () => {
    const opts = { ...DEFAULT_COLUMN_NUMBERING, minDigits: 3 };
    expect(formatColumnNumber(Number.NaN, opts)).toBe('000');
    expect(formatColumnNumber(Number.POSITIVE_INFINITY, opts)).toBe('000');
    expect(formatColumnNumber(1.9, opts)).toBe('001');
    expect(formatColumnNumber(-0.5, opts)).toBe('000');
    expect(formatColumnNumber(2n ** 70n, opts)).toMatch(/^[1-9][0-9]+$/); // bigint 保精度
    const out = columnNumberSequence({ ...opts, start: -5, step: 2 }, 4);
    expect(out).toEqual(['-05', '-03', '-01', '001']);
    for (const text of out) expect(text).not.toMatch(/NaN|undefined/);
  });
  it('序列按 start + i × step 生成，步长可为负或 0', () => {
    expect(columnNumberSequence({ ...DEFAULT_COLUMN_NUMBERING, start: 10, step: -3 }, 4)).toEqual(['10', '7', '4', '1']);
    expect(columnNumberSequence({ ...DEFAULT_COLUMN_NUMBERING, start: 7, step: 0 }, 3)).toEqual(['7', '7', '7']);
    expect(columnNumberFormatter({ ...DEFAULT_COLUMN_NUMBERING, start: 3, step: 5 })(2)).toBe('13');
    expect(columnNumberSequence(DEFAULT_COLUMN_NUMBERING, 0)).toEqual([]);
  });
  it('normalizeColumnNumbering：非法项回默认，位数夹在 0–16，前后缀最长 32 字符', () => {
    expect(normalizeColumnNumbering(null)).toEqual(DEFAULT_COLUMN_NUMBERING);
    expect(normalizeColumnNumbering({})).toEqual(DEFAULT_COLUMN_NUMBERING);
    expect(normalizeColumnNumbering({ start: 1.5, step: Number.NaN, minDigits: 99, radix: 7 as 10, prefix: 'x'.repeat(40) })).toEqual({
      ...DEFAULT_COLUMN_NUMBERING, minDigits: 16, radix: 10, prefix: 'x'.repeat(32),
    });
    expect(normalizeColumnNumbering({ minDigits: -4, radix: 16 })).toEqual({ ...DEFAULT_COLUMN_NUMBERING, minDigits: 0, radix: 16 });
  });
});

describe('columnPasteChanges（覆盖粘贴：不连续行矩形）', () => {
  const doc = docOfLines(['aaaa', 'bbbb', 'cccc', 'dddd']);
  const ctx = {
    lineAt: (n: number) => {
      const l = doc.lineAt(0);
      void l;
      // 逐行 from：'aaaa\nbbbb\ncccc\ndddd'
      const from = [0, 5, 10, 15][n - 1]!;
      return { from, text: ['aaaa', 'bbbb', 'cccc', 'dddd'][n - 1]! };
    },
    totalLines: 4,
    docLength: 19,
  };
  it('行不连续（lines=[1,3]）时只覆盖矩形内的行，中间行不被触碰', () => {
    const plan = {
      kind: 'overwrite' as const,
      rect: { fromLine: 1, toLine: 3, colStart: 0, colEnd: 2, lines: [1, 3] },
      parts: ['X', 'Y'],
    };
    const r = columnPasteChanges(plan, ctx);
    expect(r.changes).toEqual([
      { from: 0, to: 2, insert: 'X' },
      { from: 10, to: 12, insert: 'Y' },
    ]);
    // 行 2 的区间 [5, 9) 不在任何变更范围内（中间行不被触碰）
    for (const c of r.changes) {
      expect(c.from >= 9 || c.to <= 5).toBe(true);
    }
  });
  it('逐行光标列（cursorCols）各行取自己的列', () => {
    const plan = {
      kind: 'overwrite' as const,
      rect: { fromLine: 1, toLine: 3, colStart: 0, colEnd: 0, cursorCols: [1, 2], lines: [1, 3] },
      parts: ['Z', 'W'],
    };
    const r = columnPasteChanges(plan, ctx);
    // 行 1 在视觉列 1 插入 Z；行 3 在视觉列 2 插入 W；均为零宽（不删字符）
    expect(r.changes).toEqual([
      { from: 1, to: 1, insert: 'Z' },
      { from: 12, to: 12, insert: 'W' },
    ]);
  });
});
