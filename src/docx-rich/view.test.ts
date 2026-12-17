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

/** docx-preview styleToString 的真实序列化：`选择器 {\r\n  属性: 值;\r\n}\r\n`；字体名含空格时 encloseFontFamily 只加单引号 */
function docxPreviewFontFace(family: string, src = 'url(data:font/woff;base64,AA==)', extra = ''): string {
  return `@font-face {\r\n  font-family: ${family};\r\n  src: ${src};\r\n${extra}}\r\n`;
}

describe('@font-face 专用判决', () => {
  it('恶意字体名突破声明注入规则：未加引号（无空格）与加引号（含空格、字体名内嵌引号）两种写法都移除整个 style', () => {
    const injection = ';}body{position:fixed;top:0;left:0;width:100%;height:100%;background:red;z-index:9999;';
    const host = render(
      // 无空格的字体名不加引号：分号 / 花括号直接落在声明外
      `<style>${docxPreviewFontFace(`x${injection}`)}</style>`
      // 含空格的字体名被 encloseFontFamily 包进单引号，但字体名内部的单引号会提前闭合字符串
      + `<style>${docxPreviewFontFace(`'a b'${injection}zz'`)}</style>`
      // 注释吞掉后续结构（未闭合）同样不得放行
      + `<style>${docxPreviewFontFace('x;}body{position:fixed;/*')}</style>`,
    );
    expect(host.querySelector('style')).toBeNull();
    expect(host.innerHTML).not.toMatch(/position:\s*fixed/i);
    expect(host.textContent).not.toContain('@font-face');
  });

  it('远程字体地址变为 none 且块保留；合法 data 字体、宋体 与 bold/italic 描述符按 docx-preview 真实 CRLF 空白逐字节保留', () => {
    const remote = docxPreviewFontFace("'Remote Font'", 'url(https://evil.test/f.woff)');
    const legit = docxPreviewFontFace('宋体', 'url(data:font/woff;base64,AA==)', '  font-weight: bold;\r\n  font-style: italic;\r\n');
    const twoBlocks = docxPreviewFontFace("'Times New Roman'") + docxPreviewFontFace('Arial');
    // 直接写 textContent（不经 innerHTML）：HTML 解析会把 CRLF 归一成 LF，这里要核对的正是 docx-preview 的真实序列化
    const host = document.createElement('div');
    for (const css of [remote, legit, twoBlocks]) {
      const style = document.createElement('style');
      style.textContent = css;
      host.append(style);
    }
    sanitizeRenderedDom(host);
    const styles = [...host.querySelectorAll('style')].map(style => style.textContent);
    expect(styles).toHaveLength(3);
    expect(styles[0]).toBe(docxPreviewFontFace("'Remote Font'", 'none'));
    expect(styles[1]).toBe(legit);
    expect(styles[2]).toBe(twoBlocks);
    expect(host.textContent).not.toContain('evil.test');
  });

  it.each([
    ['声明顺序颠倒（font-weight 先于 src）', '@font-face {\r\n  font-family: A;\r\n  font-weight: bold;\r\n  src: none;\r\n}\r\n'],
    ['额外声明 font-display', docxPreviewFontFace('A', undefined, '  font-display: block;\r\n')],
    ['src 里第二个资源 URL', docxPreviewFontFace('A', 'url(data:font/woff;base64,AA==) url(data:font/woff;base64,BB==)')],
    ['带引号的 src 地址', docxPreviewFontFace('A', 'url("data:font/woff;base64,AA==")')],
    ['引号字符串里的反斜杠转义', docxPreviewFontFace("'a\\27 b'")],
    ['font-face 之后追加选择器', `${docxPreviewFontFace('A')}.docx p{color:red}`],
    ['未闭合的块', '@font-face {\r\n  font-family: A;\r\n  src: none;\r\n'],
    ['非法 font-weight 值', docxPreviewFontFace('A', undefined, '  font-weight: 700px;\r\n')],
  ])('%s：整个 style 移除', (_label, css) => {
    const host = render(`<style>${css}</style><style>.docx p{color:red}</style>`);
    expect(host.querySelectorAll('style')).toHaveLength(1);
    expect(host.querySelector('style')?.textContent).toBe('.docx p{color:red}');
  });

  it('不含 @font-face 的普通样式不经此判决（含多声明、任意顺序）', () => {
    const css = '.docx p{margin:0;font-weight:bold;line-height:1.5}';
    expect(render(`<style>${css}</style>`).querySelector('style')?.textContent).toBe(css);
  });
});
