// @vitest-environment jsdom
// Word 富预览安全契约：渲染参数（data: 内嵌、禁 altChunk）、剥离外部图片引用、
// 页内锚点滚动、外链委托、危险协议拦截，以及销毁后监听器随之移除。
import { afterEach, describe, expect, it, vi } from 'vitest';

const ipc = vi.hoisted(() => ({
  fileStat: vi.fn(async () => ({ len: 32, modifiedMs: 1, isDir: false })),
  zassetUrl: vi.fn((path: string) => `http://zasset.localhost/${encodeURIComponent(path)}`),
  docxOpen: vi.fn(async () => ({ paraCount: 1, totalChars: 2, truncated: false, revisions: false })),
  docxRevisionReport: vi.fn(async () => ({ records: [], total: 0, truncated: false })),
}));

const preview = vi.hoisted(() => ({ renderAsync: vi.fn() }));

vi.mock('../src/common/ipc', () => ipc);
vi.mock('docx-preview', () => ({ renderAsync: preview.renderAsync }));

import { RichDocxView } from '../src/docx-rich/view';

const PATH = 'C:\\docs\\links.docx';

function host(): HTMLElement {
  const el = document.createElement('div');
  document.body.append(el);
  return el;
}

/**
 * 按 docx-preview 0.4.1 实际产出的 DOM 形状伪造渲染结果：
 * - renderBookmarkStart → <span id="{name}">
 * - renderHyperlink → <a href="{rel.target}">，带 w:anchor 时追加 "#{anchor}"
 * - renderImage → <img src>；VML/SVG 图片 → <image href>
 */
const RENDERED = `
<div class="docx-wrapper"><section class="docx">
  <p><a id="lnk-anchor" href="#_Toc1">页内目录</a>
     <a id="lnk-https" href="https://example.com/page?a=1">外站</a>
     <a id="lnk-http" href="http://example.com">http 外站</a>
     <a id="lnk-mail" href="mailto:reader@example.com">邮件</a>
     <a id="lnk-js" href="javascript:alert(1)">脚本</a>
     <a id="lnk-file" href="file:///C:/Windows/win.ini">本地文件</a>
     <a id="lnk-ext-anchor" href="https://example.com/doc#_Toc1">外站带锚</a>
     <a id="lnk-empty" href="">空链接</a></p>
  <h1><span id="_Toc1">一、标题</span></h1>
  <p><span id="named-bookmark" name="named-bookmark">命名书签</span></p>
  <img id="img-data" alt="" src="data:image/png;base64,iVBORw0KGgo=">
  <img id="img-http" alt="" src="https://evil.example/track.png">
  <img id="img-blob" alt="" src="blob:zasset-localhost/1234-5678">
  <img id="img-none" alt="">
  <svg><image id="img-svg-data" href="data:image/svg+xml;base64,PHN2Zz4="></image>
       <image id="img-svg-http" href="https://evil.example/v.svg"></image></svg>
  <svg><image id="img-svg-xlink" xlink:href="https://evil.example/x.svg" href="https://evil.example/x2.svg"></image></svg>
</section></div>`;

async function mounted(onOpenExternal?: (url: string) => void): Promise<{ view: RichDocxView; root: HTMLElement }> {
  preview.renderAsync.mockImplementation(async (_data: ArrayBuffer, body: HTMLElement) => {
    body.innerHTML = RENDERED;
  });
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, arrayBuffer: async () => new ArrayBuffer(8) })));
  const root = host();
  const view = new RichDocxView(root, PATH, vi.fn(), undefined, onOpenExternal);
  await view.mount();
  return { view, root };
}

function stubScroller(root: HTMLElement): { scrollTo: ReturnType<typeof vi.fn> } {
  const scroll = root.querySelector('.docx-rich-scroll') as HTMLElement;
  // JSDOM 未实现 Element.scrollTo；按 navigation.ts 同口径打桩（含 getBoundingClientRect 的零几何）。
  const scrollTo = vi.fn();
  scroll.scrollTo = scrollTo;
  return { scrollTo };
}

function click(id: string): { event: MouseEvent; link: HTMLAnchorElement } {
  const link = document.getElementById(id) as HTMLAnchorElement;
  const event = new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 });
  link.dispatchEvent(event);
  return { event, link };
}

afterEach(() => {
  document.body.replaceChildren();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

describe('Word 富预览渲染参数与离线隔离', () => {
  it('renderAsync 开启原生分页与 data: 内嵌并禁用 altChunk，且恰好为契约七项', async () => {
    await mounted();
    expect(preview.renderAsync).toHaveBeenCalledTimes(1);
    const options = preview.renderAsync.mock.calls[0][3] as Record<string, unknown>;
    expect(options).toEqual({ inWrapper: true, ignoreWidth: false, ignoreHeight: false, breakPages: true, ignoreLastRenderedPageBreak: false, useBase64URL: true, renderAltChunks: false });
  });

  it('渲染后所有 img / image 只剩 data: 或空引用，外部 http(s) 与 blob: 一律剥离', async () => {
    const { root } = await mounted();
    const src = (id: string) => (document.getElementById(id) as HTMLImageElement).getAttribute('src');
    const href = (id: string) => document.getElementById(id)!.getAttribute('href');
    expect(src('img-data')).toBe('data:image/png;base64,iVBORw0KGgo=');
    expect(src('img-http')).toBeNull();
    expect(src('img-blob')).toBeNull();
    expect(src('img-none')).toBeNull();
    expect(href('img-svg-data')).toBe('data:image/svg+xml;base64,PHN2Zz4=');
    expect(href('img-svg-http')).toBeNull();
    expect(document.getElementById('img-svg-xlink')!.getAttribute('href')).toBeNull();
    expect(document.getElementById('img-svg-xlink')!.getAttributeNS('http://www.w3.org/1999/xlink', 'href')).toBeNull();
    for (const el of root.querySelectorAll('img, image')) {
      for (const attr of Array.from(el.attributes)) {
        if (attr.name === 'src' || attr.name === 'href' || attr.name === 'xlink:href') {
          expect(attr.value === '' || attr.value.startsWith('data:')).toBe(true);
        }
      }
    }
  });

  it('剥离只动引用属性，不动 alt / 尺寸等其它属性', async () => {
    await mounted();
    const img = document.getElementById('img-http') as HTMLImageElement;
    expect(img.getAttribute('alt')).toBe('');
    expect(img.getAttribute('id')).toBe('img-http');
  });
});

describe('Word 富预览超链接点击委托', () => {
  it('#anchor 链接：preventDefault、平滑滚到书签 id，且不改 window.location.hash', async () => {
    const { root } = await mounted();
    const before = window.location.hash;
    const { scrollTo } = stubScroller(root);
    const { event } = click('lnk-anchor');
    expect(event.defaultPrevented).toBe(true);
    expect(scrollTo).toHaveBeenCalledTimes(1);
    const arg = scrollTo.mock.calls[0][0] as ScrollToOptions;
    expect(arg.behavior).toBe('smooth');
    expect(typeof arg.top).toBe('number');
    expect(window.location.hash).toBe(before);
  });

  it('#anchor 链接：书签只有 name 属性时也能定位', async () => {
    const { root } = await mounted();
    const { scrollTo } = stubScroller(root);
    const link = document.getElementById('lnk-anchor') as HTMLAnchorElement;
    link.setAttribute('href', '#named-bookmark');
    const event = new MouseEvent('click', { bubbles: true, cancelable: true });
    link.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
    expect(scrollTo).toHaveBeenCalledTimes(1);
  });

  it('#anchor 目标不存在：仍 preventDefault，不改 hash，不抛错', async () => {
    await mounted();
    const before = window.location.hash;
    const link = document.getElementById('lnk-anchor') as HTMLAnchorElement;
    link.setAttribute('href', '#no-such-anchor');
    const event = new MouseEvent('click', { bubbles: true, cancelable: true });
    expect(() => link.dispatchEvent(event)).not.toThrow();
    expect(event.defaultPrevented).toBe(true);
    expect(window.location.hash).toBe(before);
  });

  it('https: / http: / mailto: 链接：preventDefault 并把 URL 交给外链回调', async () => {
    const opened: string[] = [];
    await mounted(url => opened.push(url));
    for (const id of ['lnk-https', 'lnk-http', 'lnk-mail']) {
      const { event } = click(id);
      expect(event.defaultPrevented).toBe(true);
    }
    expect(opened).toEqual(['https://example.com/page?a=1', 'http://example.com', 'mailto:reader@example.com']);
  });

  it('外链带 #anchor 时按外链整体交给回调，不做页内滚动', async () => {
    const opened: string[] = [];
    const { root } = await mounted(url => opened.push(url));
    const { scrollTo } = stubScroller(root);
    const { event } = click('lnk-ext-anchor');
    expect(event.defaultPrevented).toBe(true);
    expect(opened).toEqual(['https://example.com/doc#_Toc1']);
    expect(scrollTo).not.toHaveBeenCalled();
  });

  it('未提供外链回调时：外链仍 preventDefault，只是不打开', async () => {
    await mounted();
    const { event } = click('lnk-https');
    expect(event.defaultPrevented).toBe(true);
  });

  it('javascript: / file: 链接在渲染时剥掉地址；空链接 preventDefault；均绝不传给回调', async () => {
    const opened: string[] = [];
    await mounted(url => opened.push(url));
    // 危险协议的 href 已被清理函数整属性移除：不再是链接，点击既不导航也不触发回调
    for (const id of ['lnk-js', 'lnk-file']) {
      const { event, link } = click(id);
      expect(link.hasAttribute('href')).toBe(false);
      expect(event.defaultPrevented).toBe(false);
    }
    expect(click('lnk-empty').event.defaultPrevented).toBe(true);
    expect(opened).toEqual([]);
  });

  it('destroy 后点击委托不再生效', async () => {
    const { root, view } = await mounted();
    const pageHost = root.querySelector('.docx-rich-pages') as HTMLElement;
    const events = (view as unknown as { events: AbortController }).events;
    view.destroy();
    expect(events.signal.aborted).toBe(true);
    const link = document.createElement('a');
    link.href = 'javascript:alert(1)';
    link.textContent = 'x';
    pageHost.append(link);
    const event = new MouseEvent('click', { bubbles: true, cancelable: true });
    link.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(false);
  });
});
