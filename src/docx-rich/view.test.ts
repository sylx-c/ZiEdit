// @vitest-environment jsdom
// 富文档渲染结果的消毒回归：on* 事件属性与 javascript: 等危险链接必须被剥除。
import { describe, expect, it } from 'vitest';
import { sanitizeRenderedDom } from './view';

function render(html: string): HTMLElement {
  const host = document.createElement('div');
  host.innerHTML = html;
  sanitizeRenderedDom(host);
  return host;
}

describe('sanitizeRenderedDom', () => {
  it('移除所有元素上的 on* 事件属性', () => {
    const host = render('<p onclick="alert(1)" onmouseover="x()">正文</p>');
    expect(host.querySelector('p')?.hasAttribute('onclick')).toBe(false);
    expect(host.querySelector('p')?.hasAttribute('onmouseover')).toBe(false);
    expect(host.querySelector('p')?.textContent).toBe('正文');
  });

  it('根元素上的 on* 属性同样被移除', () => {
    const host = document.createElement('div');
    host.setAttribute('onclick', 'alert(1)');
    host.innerHTML = '<span>正文</span>';
    sanitizeRenderedDom(host);
    expect(host.hasAttribute('onclick')).toBe(false);
  });

  it('移除 javascript: 链接', () => {
    const host = render('<a href="javascript:alert(1)">链接</a><area href="JAVASCRIPT:x()">');
    expect(host.querySelector('a')?.hasAttribute('href')).toBe(false);
    expect(host.querySelector('area')?.hasAttribute('href')).toBe(false);
    expect(host.querySelector('a')?.textContent).toBe('链接');
  });

  it('移除其他危险协议并保留安全链接与相对地址', () => {
    const host = render(
      '<a href="https://example.com/a">https</a>'
      + '<a href="mailto:a@example.com">mailto</a>'
      + '<a href="#section">fragment</a>'
      + '<a href="page.html">relative</a>'
      + '<a href="file:///C:/x">file</a>'
      + '<a href="data:text/html,<script>">data</a>',
    );
    const hrefs = [...host.querySelectorAll('a')].map(a => a.getAttribute('href'));
    expect(hrefs).toEqual(['https://example.com/a', 'mailto:a@example.com', '#section', 'page.html', null, null]);
  });

  it('img 的 data: 源保留，非 data: 源移除', () => {
    const png = 'data:image/png;base64,iVBORw0KGgo=';
    const host = render(`<img src="${png}" onclick="x()"><img src="https://example.com/a.png">`);
    const [kept, dropped] = [...host.querySelectorAll('img')];
    expect(kept.getAttribute('src')).toBe(png);
    expect(kept.hasAttribute('onclick')).toBe(false);
    expect(dropped.hasAttribute('src')).toBe(false);
  });

  it('拦截新增高危元素、data:text/html、srcset、自定义 *:href 与 CSS 混淆绕过', () => {
    const host = render(
      '<video poster="https://evil.test/p.png"><source src="https://evil.test/v.mp4"></video>'
      + '<audio src="https://evil.test/a.mp3"></audio>'
      + '<base href="https://evil.test/"><meta http-equiv="refresh" content="0;url=https://evil.test">'
      + '<svg><foreignObject><p>x</p></foreignObject><animate attributeName="x:href" to="javascript:alert(1)"/><set attributeName="href"/><use href="https://evil.test/s.svg#a"/><feImage href="https://evil.test/f.png"/></svg>'
      + '<img id="badimg" src="data:text/html,<script>alert(1)</script>" srcset="https://evil.test/2x.png 2x">'
      + '<a id="custom" x:href="javascript:alert(1)" formaction="https://evil.test">x</a>'
      + '<style>'
      + '@\\69mport "https://evil.test/imp.css";'
      + '.a{background:\\75rl("https://evil.test/esc.png");}'
      + '.b{background:url/*comment*/(https://evil.test/cmt.png);}'
      + '.c{background-image:image-set(url("https://evil.test/is.png") 1x);}'
      + '.list::before{content:"\\2022";}'
      + '</style>',
    );
    expect(host.querySelectorAll('video, audio, source, base, meta, foreignObject, animate, set, use, feImage')).toHaveLength(0);
    expect(host.querySelector('#badimg')?.hasAttribute('src')).toBe(false);
    expect(host.querySelector('#badimg')?.hasAttribute('srcset')).toBe(false);
    expect(host.querySelector('#custom')?.hasAttribute('x:href')).toBe(false);
    expect(host.querySelector('#custom')?.hasAttribute('formaction')).toBe(false);
    const css = host.querySelector('style')?.textContent ?? '';
    expect(css).not.toContain('evil.test');
    expect(css).not.toMatch(/image-set/i);
    // 合法列表项目符号转义保留
    expect(css).toContain('"\\2022"');
  });
});
