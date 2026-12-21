// @vitest-environment jsdom
import { required } from './required';
import { describe, expect, it, vi } from 'vitest';
import { EditorState } from '@codemirror/state';
import { findAllIn } from '../src/common/findall';
import { EditView } from '../src/text-view/edit';
import { FindBar, buildNeedleRe } from '../src/text-view/findbar';

const opts = { caseSensitive: true, wholeWord: false, regex: false };
describe('002 查找 Rust 黄金向量', () => {
  it.each([
    ['error code err-101', 'err', true, [11]],
    ['an error here', 'error', true, [3]],
    ['errors here', 'error', true, []],
    ['err_code', 'err', true, []],
    ['plain find', 'find', false, [6]],
    ['err err err', 'err', false, [0, 4, 8]],
  ] as const)('%s', (text, needle, wholeWord, expected) => {
    expect(findAllIn(text, needle, { ...opts, wholeWord }).map(m => m.from)).toEqual(expected);
  });
  it('1:1 折叠快速路径与偏移表口径一致：代理对整体命中、相邻匹配、列号与全字边界', () => {
    const o = { ...opts, caseSensitive: false };
    // 有大小写映射的增补平面字符（Deseret 大写 → 小写）：必须整对命中，偏移覆盖两个码元
    expect(findAllIn('𐐀x𐐀', '𐐨', o)).toEqual([{ from: 0, to: 2, col: 1 }, { from: 3, to: 5, col: 3 }]);
    // 紧邻增补平面字符的普通匹配不受影响
    expect(findAllIn('😀ab😀AB', 'ab', o).map(m => [m.from, m.to])).toEqual([[2, 4], [6, 8]]);
    expect(findAllIn('😀😀', '😀', o).map(m => [m.from, m.to])).toEqual([[0, 2], [2, 4]]);
    // 全字边界在折叠串上判定：表情不算词字符
    expect(findAllIn('😀ab cd', 'ab', { ...o, wholeWord: true }).map(m => [m.from, m.col])).toEqual([[2, 2]]);
    // 展开路径（İ）照旧逐字符建表：折叠后下标映射回原串（İ = i + 上点，带上点的针才能命中，终点落在原串的 1 个码元）
    expect(findAllIn('İab İab', 'i̇ab', o).map(m => [m.from, m.to])).toEqual([[0, 3], [4, 7]]);
    expect(findAllIn('İab', 'iab', o)).toEqual([]);
    // 词尾 Σ 与 ς 统一逐码点折叠为 σ（SC-001）：ΟΔΟΣ Σ 搜 ς 命中 [3,4)、[5,6)，Σ σ ς 搜 σ 命中三处。
    expect(findAllIn('ΟΔΟΣ Σ', '\u03bf\u03b4\u03bf\u03c3 \u03c3', o).map(m => [m.from, m.to, m.col])).toEqual([[0, 6, 1]]);
    expect(findAllIn('ΟΔΟΣ Σ', '\u03c2', o).map(m => [m.from, m.to])).toEqual([[3, 4], [5, 6]]);
    expect(findAllIn('Σ σ ς', '\u03c3', o).map(m => [m.from, m.to])).toEqual([[0, 1], [2, 3], [4, 5]]);
    expect(findAllIn('ΟΔΟΣ', 'ΟΔΟΣ', o).map(m => [m.from, m.to])).toEqual([[0, 4]]);
    expect(findAllIn('ΟΔΟΣ Σ', '\u03c2', opts)).toEqual([]);
    // İ i 搜 i 命中 [0,1)、[2,3)；𠮷a a 全字搜 a 只命中最后一个 a
    expect(findAllIn('İ i', 'i', o).map(m => [m.from, m.to])).toEqual([[0, 1], [2, 3]]);
    expect(findAllIn('𠮷a a', 'a', { ...o, wholeWord: true }).map(m => [m.from, m.to])).toEqual([[4, 5]]);
    // 大小写敏感同样走 1:1：原串即折叠串
    expect(findAllIn('😀X😀x', 'x', opts).map(m => [m.from, m.to])).toEqual([[5, 6]]);
    // 上限：快速路径同样到数即停、不数列号
    expect(findAllIn('ab ab ab', 'AB', { ...o }, 2)).toEqual([{ from: 0, to: 2, col: 0 }, { from: 3, to: 5, col: 0 }]);
  });

  it('大小写逐字符折叠与展开映射', () => {
    const o = { ...opts, caseSensitive: false };
    expect(findAllIn('Err eRR', 'err', o).map(m => m.from)).toEqual([0, 4]);
    expect(findAllIn('İı', 'ı', o).map(m => m.from)).toEqual([1]);
    expect(findAllIn('aİbİc', 'i', o).map(m => m.from)).toEqual([1, 3]);
    expect(findAllIn('ΣΣ', 'σσ', o).map(m => m.from)).toEqual([0]);
  });
  it('正则全字组合与中文边界', () => {
    expect(findAllIn('error err err_1 err-2', 'err', { ...opts, regex: true, wholeWord: true }).map(m => m.from)).toEqual([6, 16]);
    expect(findAllIn('中文 文 文_ 文-字', '文', { ...opts, regex: true, wholeWord: true }).map(m => m.col)).toEqual([4, 9]);
    expect(findAllIn('😀x', 'x', opts)[0]).toEqual({ from: 2, to: 3, col: 2 });
  });
  it('非法正则与跨端不支持的环视/反向引用显式报错不退化', () => {
    expect(() => findAllIn('[', '[', { ...opts, regex: true })).toThrow('Regex error:');
    expect(() => buildNeedleRe('[', { ...opts, regex: true })).toThrow('Regex error:');
    expect(() => buildNeedleRe('(?=a)a', { ...opts, regex: true })).toThrow('Regex error:');
    expect(() => buildNeedleRe('(a)\\1', { ...opts, regex: true })).toThrow('Regex error:');
    expect(() => buildNeedleRe('\\(\?=a\\)', { ...opts, regex: true })).not.toThrow();
  });
  it('编辑 fbRun 实例直调：字符列、行内正则、错误与导航', async () => {
    const edit: { view: { state: EditorState }; navigateTo: () => void; fbRun: import('../src/text-view/findbar').FindBarCfg['run'] } = Object.create(EditView.prototype);
    edit.view = { state: EditorState.create({ doc: '😀x\nerror err err_1 err-2' }) };
    edit.navigateTo = vi.fn();
    expect((await edit.fbRun('x', opts, 1, true, true)).hit).toEqual({ line: 1, col: 2 });
    expect((await edit.fbRun('err', { ...opts, wholeWord: true, regex: true }, 1, true, false)).counts.total).toBe(2);
    await expect(edit.fbRun('[', { ...opts, regex: true }, 1, true, false)).rejects.toThrow('Regex error:');
    const bar = new FindBar({ run: (...args) => edit.fbRun(...args) });
    bar.inputEl.value = '[';
    bar['opts'].regex = true;
    await bar.go(1);
    expect(required(bar.el.querySelector('.fb-count')).textContent).toContain('Regex error:');
    bar.hide();
  });
});
