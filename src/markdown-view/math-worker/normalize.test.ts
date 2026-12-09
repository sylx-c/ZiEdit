// 公式输出的规范化（009 B 阶段；contracts/math-worker-protocol.md §3.1）：
// 线程与页面写法的四类只影响字符串的差异——自闭合标签、属性顺序、CSS 零值与数字写法、转义——归一成同一种写法。
import { describe, expect, it } from 'vitest';
import { normalizeMathSvg } from './normalize';

/** 页面直出的一段公式：起始标签加结束标签，属性按 MathJax 的顺序，样式里的零值带单位（页面经 CSSOM 重新序列化）。 */
const page = '<mjx-container class="MathJax" jax="SVG" display="true"><svg style="vertical-align: -0.566ex; width: 0px" xmlns="http://www.w3.org/2000/svg" width="26.816ex" height="2.262ex" role="img" focusable="false" viewBox="0 -750 11845.6 1000"><g stroke="currentColor" fill="currentColor" stroke-width="0" transform="scale(1,-1)"><g data-mml-node="mtext"><path d="M1 2 L3 4"></path><rect x="1" y="2" width="3.50px" height="2ex" style="fill: #000000"></rect></g></g></svg></mjx-container>';
/** 线程里的适配器序列化同一段公式：自闭合标签，属性另一种顺序，样式串原样保留（零值不带单位）。 */
const thread = '<mjx-container display="true" jax="SVG" class="MathJax"><svg width="26.816ex" height="2.262ex" viewBox="0 -750 11845.6 1000" focusable="false" role="img" xmlns="http://www.w3.org/2000/svg" style="vertical-align:-.566ex;width:0"><g transform="scale(1,-1)" stroke-width="0" fill="currentColor" stroke="currentColor"><g data-mml-node="mtext"><path d="M1 2 L3 4"/><rect style="fill:#000000" height="2ex" width="3.50px" y="2" x="1"/></g></g></svg></mjx-container>';

describe('公式输出的规范化', () => {
  it('四类写法差异归一：线程输出与页面直出规范化后逐字相同', () => {
    const normalized = normalizeMathSvg(thread);
    expect(normalized).toBe(normalizeMathSvg(page));
    // 没有自闭合写法：结束标签是「</名字>」，自闭合的「/>」前面只会是引号或空白
    expect(normalized).not.toMatch(/["\s]\/>/);
    expect(normalized).toContain('style="vertical-align:-0.566ex;width:0"');
  });

  it('自闭合标签写成起始标签加结束标签', () => {
    expect(normalizeMathSvg('<path d="M0 0"/>')).toBe('<path d="M0 0"></path>');
    expect(normalizeMathSvg('<path d="M0 0" />')).toBe('<path d="M0 0"></path>');
    expect(normalizeMathSvg('<g></g>')).toBe('<g></g>');
    // 嵌套结构不变：自闭合的与「起始加结束」写法相同
    expect(normalizeMathSvg('<g><path d="M0 0"/><t>a</t></g>')).toBe('<g><path d="M0 0"></path><t>a</t></g>');
    expect(normalizeMathSvg('<g><path d="M0 0"></path><t>a</t></g>')).toBe('<g><path d="M0 0"></path><t>a</t></g>');
  });

  it('起始标签里的属性按名字排序', () => {
    expect(normalizeMathSvg('<g stroke="currentColor" fill="currentColor" data-mml-node="mi"></g>'))
      .toBe('<g data-mml-node="mi" fill="currentColor" stroke="currentColor"></g>');
    expect(normalizeMathSvg('<g fill="b" stroke="a"></g>')).toBe(normalizeMathSvg('<g stroke="a" fill="b"></g>'));
  });

  it('样式里的零值不带单位，数字写法统一（前导零、尾随零、省略的整数位）', () => {
    expect(normalizeMathSvg('<svg style="width: 0px; height: 13.50px; margin-top: -.5ex; stroke-width: 0em"></svg>'))
      .toBe('<svg style="width:0;height:13.5px;margin-top:-0.5ex;stroke-width:0"></svg>');
  });

  it('样式里不是长度的数字原样保留：颜色、标识符；非样式属性只排序、不改写', () => {
    expect(normalizeMathSvg('<svg style="fill: #000000; opacity: 0.50; font-family: Foo1, Bar2" width="3.50px" transform="scale(1,-1)"></svg>'))
      .toBe('<svg style="fill:#000000;opacity:0.5;font-family:Foo1, Bar2" transform="scale(1,-1)" width="3.50px"></svg>');
  });

  it('文本与属性值里的转义统一：还原成字符后按同一种写法重新转义', () => {
    expect(normalizeMathSvg('<t>a &lt; b &amp; c &gt; d&nbsp;e</t>')).toBe('<t>a &lt; b &amp; c &gt; d&nbsp;e</t>');
    expect(normalizeMathSvg('<t>a < b & c > d\u00a0e</t>')).toBe('<t>a &lt; b &amp; c &gt; d&nbsp;e</t>');
    expect(normalizeMathSvg('<t>&#8203;&#x1D4AE;</t>')).toBe(`<t>\u200b${String.fromCodePoint(0x1d4ae)}</t>`);
    // 文本本身就是「&lt;」这几个字符：还原的是一层转义，重新转义后仍是字面的「&lt;」
    expect(normalizeMathSvg('<t>&amp;lt;</t>')).toBe('<t>&amp;lt;</t>');
    expect(normalizeMathSvg('<i title="a&amp;b">x</i>')).toBe('<i title="a&amp;b">x</i>');
    expect(normalizeMathSvg('<i title="a&b"></i>')).toBe('<i title="a&amp;b"></i>');
    expect(normalizeMathSvg('<i title="a&amp;b">x</i>')).toBe(normalizeMathSvg('<i title="a&b">x</i>'));
  });

  it('规范化是幂等的；没有标签的文本只做转义', () => {
    for (const sample of [page, thread, '<t>x &lt; y</t>', '<t>&amp;lt;</t>', 'a < b']) {
      const once = normalizeMathSvg(sample);
      expect(normalizeMathSvg(once)).toBe(once);
    }
    expect(normalizeMathSvg('a < b & c')).toBe('a &lt; b &amp; c');
    expect(normalizeMathSvg('')).toBe('');
  });
});
