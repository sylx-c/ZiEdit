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
});
