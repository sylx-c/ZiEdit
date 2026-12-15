// @vitest-environment jsdom
// Word 富预览分页（渲染级）：页码条、滚动联动、越界钳制、右轨选页协议、
// 分页完成通知，以及 sanitizeRenderedDom 的零外网负面验证。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const ipc = vi.hoisted(() => ({
  fileStat: vi.fn(async () => ({ len: 32, modifiedMs: 1, isDir: false })),
  zassetUrl: vi.fn((path: string) => `http://zasset.localhost/${encodeURIComponent(path)}`),
  docxOpen: vi.fn(async () => ({ paraCount: 1, totalChars: 2, truncated: false, revisions: false })),
  docxRevisionReport: vi.fn(async () => ({ records: [], total: 0, truncated: false })),
}));

const preview = vi.hoisted(() => ({ renderAsync: vi.fn() }));

vi.mock('../src/common/ipc', () => ipc);
vi.mock('docx-preview', () => ({ renderAsync: preview.renderAsync }));

import { RichDocxView, sanitizeRenderedDom } from '../src/docx-rich/view';
import { paginateDocxSections } from '../src/docx-rich/paginator';

const PATH = 'C:\\docs\\contract.docx';
const PAGE_HEIGHT = 1122.5;
const PAGE_GAP = 20;

const RENDERED = '<div class="docx-wrapper"><section class="docx"><article>'
  + '<h1>合同标题</h1><p>第一段正文。</p><p>第二段正文。</p>'
  + '</article></section></div>';

function rect(width: number, height: number, top = 0): DOMRect {
  return {
    width,
    height,
    top,
    left: 0,
    right: width,
    bottom: top + height,
    x: 0,
    y: top,
    toJSON: () => ({}),
  } as DOMRect;
}

function box(el: Element, width: number, height: number, top = 0): void {
  Object.defineProperty(el, 'getBoundingClientRect', { configurable: true, value: () => rect(width, height, top) });
}

function host(): HTMLElement {
  const el = document.createElement('div');
  document.body.append(el);
  return el;
}

async function mounted(configure?: (view: RichDocxView) => void): Promise<{ view: RichDocxView; root: HTMLElement }> {
  preview.renderAsync.mockImplementation(async (_data: ArrayBuffer, body: HTMLElement) => {
    body.innerHTML = RENDERED;
    const section = body.querySelector('section.docx') as HTMLElement;
    box(section, 794, PAGE_HEIGHT);
    for (const block of Array.from(body.querySelectorAll('article > *'))) box(block, 600, 1000);
  });
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, arrayBuffer: async () => new ArrayBuffer(8) })));
  const root = host();
  const view = new RichDocxView(root, PATH, vi.fn());
  configure?.(view);
  await view.mount();
  return { view, root };
}

/** 按页序伪造几何：页顶随 scrollTop 移动，视口高 600。 */
function layout(root: HTMLElement, scroll: HTMLElement): void {
  Object.defineProperty(scroll, 'clientHeight', { configurable: true, value: 600 });
  Object.defineProperty(scroll, 'scrollTop', { configurable: true, writable: true, value: 0 });
  box(scroll, 800, 600);
  const sections = Array.from(root.querySelectorAll<HTMLElement>('section.docx'));
  for (let index = 0; index < sections.length; index++) {
    const top = PAGE_GAP + index * (PAGE_HEIGHT + PAGE_GAP);
    Object.defineProperty(sections[index], 'getBoundingClientRect', {
      configurable: true,
      value: () => rect(794, PAGE_HEIGHT, top - scroll.scrollTop),
    });
  }
}

beforeEach(() => {
  // 同步 rAF：滚动后立即可断言页码。
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
    callback(0);
    return 1;
  });
});

afterEach(() => {
  document.body.replaceChildren();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

describe('Word 富预览分页与页码浏览', () => {
  it('按页切开并显示 1 / N，滚动时页码条与当前页同步', async () => {
    const { view, root } = await mounted();
    const scroll = root.querySelector('.docx-rich-scroll') as HTMLElement;
    layout(root, scroll);

    const input = root.querySelector<HTMLInputElement>('.docx-info input') as HTMLInputElement;
    const total = root.querySelector('.docx-page-total') as HTMLElement;
    expect(root.querySelectorAll('section.docx')).toHaveLength(3);
    expect(input).not.toBeNull();
    expect(total.textContent).toBe('/ 3');
    expect(input.value).toBe('1');
    expect(view.currentPage()).toBe(1);
    // 大纲建立在最终分页 DOM 上。
    expect(view.outline().map(entry => entry.name)).toContain('合同标题');

    scroll.scrollTop = PAGE_HEIGHT + PAGE_GAP;
    scroll.dispatchEvent(new Event('scroll'));
    expect(view.currentPage()).toBe(2);
    expect(input.value).toBe('2');
  });

  it('回车提交越界页码时钳制到末页并回显', async () => {
    const { view, root } = await mounted();
    const scroll = root.querySelector('.docx-rich-scroll') as HTMLElement;
    layout(root, scroll);
    const input = root.querySelector<HTMLInputElement>('.docx-info input') as HTMLInputElement;

    input.value = '99';
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));

    expect(view.currentPage()).toBe(3);
    expect(input.value).toBe('3');
  });

  it('jumpToPage 双向钳制并通知右轨同步', async () => {
    const sync = vi.fn();
    const { view, root } = await mounted(candidate => { candidate.onRailSync = sync; });
    layout(root, root.querySelector('.docx-rich-scroll') as HTMLElement);

    view.jumpToPage(0);
    expect(view.currentPage()).toBe(1);
    expect(sync).toHaveBeenCalledTimes(1);

    view.jumpToPage(999);
    expect(view.currentPage()).toBe(3);
    expect(sync).toHaveBeenCalledTimes(2);
  });

  it('分页完成后 onRailChange 只触发一次', async () => {
    const change = vi.fn();
    await mounted(candidate => { candidate.onRailChange = change; });
    expect(change).toHaveBeenCalledTimes(1);
  });

  it('pageRailAdapter 渲染前为 null，渲染后提供页数 / 当前页 / 页摘要 / 跳页', async () => {
    const pending = new RichDocxView(host(), PATH, vi.fn());
    expect(pending.pageRailAdapter()).toBeNull();

    const { view } = await mounted();
    const adapter = view.pageRailAdapter();
    expect(adapter).not.toBeNull();
    expect(adapter!.kind).toBe('pages');
    expect(adapter!.pageCount()).toBe(3);
    expect(adapter!.currentPage()).toBe(1);

    const info = adapter!.pageInfo?.(1);
    expect(info?.page).toBe(1);
    expect(info?.aspectRatio).toBeGreaterThan(0);
    expect(info?.previewLines?.length).toBeGreaterThan(0);
    for (const ratio of info!.previewLines ?? []) expect(ratio).toBeGreaterThanOrEqual(0.2);
    for (const ratio of info!.previewLines ?? []) expect(ratio).toBeLessThanOrEqual(1);
    expect(adapter!.pageInfo?.(4)).toBeUndefined();

    adapter!.jumpToPage(2);
    expect(adapter!.currentPage()).toBe(2);
  });
});

describe('Word 富预览按块步长分页', () => {
  function pageHost(inner: string): HTMLElement {
    const host = document.createElement('div');
    host.innerHTML = inner;
    document.body.append(host);
    return host;
  }

  it('按相邻块顶边步长判断换页，而不是逐块边框盒相加', () => {
    const root = pageHost('<section class="docx" style="min-height:1122.5px"><article>'
      + '<p id="first">甲</p><p id="second">乙</p></article></section>');
    const section = root.querySelector('section.docx') as HTMLElement;
    box(section, 794, PAGE_HEIGHT);
    const first = root.querySelector('#first') as HTMLElement;
    const second = root.querySelector('#second') as HTMLElement;
    // 边框盒 800 + 100 没有超过预算；顶边步长 1090 加上第二块就超了。
    box(first, 600, 800, 0);
    box(second, 600, 100, 1090);
    const pages = paginateDocxSections(root);
    expect(pages).toHaveLength(2);
    expect(pages[0].section.textContent).toBe('甲');
    expect(pages[1].section.textContent).toBe('乙');
  });

  it('跨页表格的续表重复表头行，表头行高度计入本页已用高度', () => {
    const root = pageHost('<section class="docx" style="min-height:1122.5px"><article>'
      + '<table><tr data-docx-header="1"><td>表头</td></tr>'
      + '<tr><td>第一行</td></tr><tr><td>第二行</td></tr></table>'
      + '</article></section>');
    const section = root.querySelector('section.docx') as HTMLElement;
    box(section, 794, PAGE_HEIGHT);
    const table = root.querySelector('table') as HTMLElement;
    box(table, 600, 1300, 0);
    const rows = Array.from(table.querySelectorAll('tr'));
    box(rows[0], 600, 100, 0);
    box(rows[1], 600, 600, 100);
    box(rows[2], 600, 600, 700);

    const pages = paginateDocxSections(root);
    expect(pages).toHaveLength(2);
    const continued = pages[1].section.querySelector('table') as HTMLElement;
    expect(continued.querySelector('tr[data-docx-header="1"]')?.textContent).toBe('表头');
    expect(continued.textContent).toContain('第二行');
    expect(continued.textContent).not.toContain('第一行');
  });

  it('模型表头行落到 DOM；模型与 DOM 行数不一致的表整张跳过', () => {
    const root = pageHost('<section class="docx" style="min-height:1122.5px"><article>'
      + '<table id="matched"><tr><td>头</td></tr><tr><td>身</td></tr></table>'
      + '<table id="mismatch"><tr><td>甲</td></tr><tr><td>乙</td></tr></table>'
      + '</article></section>');
    const model = {
      documentPart: {
        body: {
          type: 'document',
          children: [
            { type: 'table', children: [{ type: 'row', isHeader: true }, { type: 'row' }] },
            { type: 'table', children: [{ type: 'row', isHeader: true }] },
          ],
        },
      },
    };
    paginateDocxSections(root, model);
    const matched = Array.from(root.querySelectorAll('#matched tr'));
    expect(matched[0].getAttribute('data-docx-header')).toBe('1');
    expect(matched[1].getAttribute('data-docx-header')).toBeNull();
    expect(root.querySelector('#mismatch [data-docx-header]')).toBeNull();
  });

  it('没有 document.fonts 时字体落定等待是空操作，照常完成分页', async () => {
    Object.defineProperty(document, 'fonts', { configurable: true, value: undefined });
    try {
      expect(document.fonts).toBeUndefined();
      const { view } = await mounted();
      expect(view.pageCount()).toBe(3);
    } finally {
      delete (document as unknown as Record<string, unknown>).fonts;
    }
  });
});

describe('Word 富预览离线净化', () => {
  it('移除外链样式 / 脚本 / 框架与全部非 data: URL，保留 data: 图与内联颜色', () => {
    const root = document.createElement('div');
    root.innerHTML = '<style>@import url(https://evil.example/a.css);'
      + ' .x{background:url(https://evil.example/b.png)}'
      + ' .ok{background:url(data:image/png;base64,AAAA)}'
      + ' .c{color:#123456}</style>'
      + '<p style="background:url(https://evil.example/t.png);color:#ff0000">文字</p>'
      + '<link rel="stylesheet" href="https://evil.example/a.css">'
      + '<img id="net" src="https://evil.example/x.png">'
      + '<img id="inline" src="data:image/png;base64,AAAA">'
      + '<iframe src="https://evil.example/frame"></iframe>'
      + '<script>window.injected = true</script>'
      + '<object data="https://evil.example/o"></object>'
      + '<embed src="https://evil.example/e">';

    sanitizeRenderedDom(root);

    expect(root.querySelectorAll('link, script, iframe, object, embed')).toHaveLength(0);
    expect(root.innerHTML).not.toContain('evil.example');
    expect((root.querySelector('#net') as HTMLImageElement).getAttribute('src')).toBeNull();
    expect((root.querySelector('#inline') as HTMLImageElement).getAttribute('src')).toBe('data:image/png;base64,AAAA');
    const styled = root.querySelector('p') as HTMLElement;
    expect(styled.style.color).toBe('rgb(255, 0, 0)');
    expect(styled.getAttribute('style')).not.toMatch(/url\(/i);
    const css = root.querySelector('style')?.textContent ?? '';
    expect(css).not.toMatch(/@import/i);
    expect(css).not.toMatch(/url\(\s*['"]?(?!data:)/i);
    expect(css).toContain('data:image/png;base64,AAAA');
    expect(css).toContain('#123456');
  });

  it('双反斜杠转义不再双重解码成活语法：解码出反斜杠的转义被丢弃，引号外零反斜杠', () => {
    const root = document.createElement('div');
    const style = document.createElement('style');
    // 文档可构造的绕过：净化器解码一次得 @\69mport / \75rl( / e\78pression(，WebView 再解码即成活 @import / url( / expression(。
    style.textContent = '@\\\\69mport url(https://evil.example/a.css);'
      + '.x{background:\\\\75rl(https://evil.example/b.png)}'
      + '.y{width:e\\\\78pression(alert(1))}'
      + '.z{font-family:\\\\9ED1}'
      + '.c{color:#123456}';
    const p = document.createElement('p');
    p.setAttribute('style', 'background:\\\\75rl(https://evil.example/f.png);color:green');
    root.append(style, p);

    sanitizeRenderedDom(root);

    const css = style.textContent ?? '';
    expect(css).not.toContain('\\');
    expect(css).not.toMatch(/@import/i);
    expect(css).not.toMatch(/url\(/i);
    expect(css).not.toMatch(/expression\(/i);
    expect(css).toContain('#123456');
    const inline = p.getAttribute('style') ?? '';
    expect(inline).not.toContain('\\');
    expect(inline).not.toMatch(/url\(/i);
    expect(inline).toContain('color:green');
  });

  it('单层转义照常还原后拦截（@\\69mport / \\75rl / \\65xpression），良性转义按同一策略保留', () => {
    const root = document.createElement('div');
    const style = document.createElement('style');
    style.textContent = '@\\69mport url(https://evil.example/c.css);'
      + '.p{background:\\75rl(https://evil.example/d.png)}'
      + '.q{width:\\65xpression(alert(1))}'
      + '.r{font-family:\\9ED1\\4F53}'
      + '.s{content:"\\2022 "}';
    root.append(style);

    sanitizeRenderedDom(root);

    const css = style.textContent ?? '';
    expect(css).toBe('.p{background:none}.q{width:none}.r{font-family:黑体}.s{content:"\\2022 "}');
  });

  it('docxOpen 预检先于 fetch/renderAsync 执行，且 renderAsync 在未挂入活 DOM 的离屏节点上完成后再消毒挂载', async () => {
    const order: string[] = [];
    let connectedDuringRender: boolean | null = null;
    ipc.docxOpen.mockImplementationOnce(async () => {
      order.push('docxOpen');
      return { paraCount: 1, totalChars: 2, truncated: false, revisions: false };
    });
    vi.stubGlobal('fetch', vi.fn(async () => {
      order.push('fetch');
      return { ok: true, arrayBuffer: async () => new ArrayBuffer(8) };
    }));
    preview.renderAsync.mockImplementationOnce(async (_data: ArrayBuffer, body: HTMLElement) => {
      order.push('renderAsync');
      connectedDuringRender = body.isConnected;
      body.innerHTML = RENDERED + '<style>.bad{background:url(https://evil.example/leak.png)}</style>';
      const section = body.querySelector('section.docx') as HTMLElement;
      box(section, 794, PAGE_HEIGHT);
      for (const block of Array.from(body.querySelectorAll('article > *'))) box(block, 600, 1000);
    });
    const root = host();
    const view = new RichDocxView(root, PATH, vi.fn());
    await view.mount();
    expect(order).toEqual(['docxOpen', 'fetch', 'renderAsync']);
    expect(connectedDuringRender).toBe(false);
    expect(root.innerHTML).not.toContain('evil.example');
    view.destroy();
    root.remove();
  });

  it('docxOpen 报压缩炸弹时直接降级，绝不调用 fetch 或 docx-preview', async () => {
    ipc.docxOpen.mockRejectedValueOnce(new Error('OOXML_ZIP_BOMB_LIMIT:total:512MiB'));
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    preview.renderAsync.mockClear();
    const fallback = vi.fn();
    const root = host();
    const view = new RichDocxView(root, PATH, fallback);
    await view.mount();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(preview.renderAsync).not.toHaveBeenCalled();
    expect(fallback).toHaveBeenCalledWith(PATH, expect.stringContaining('OOXML_ZIP_BOMB_LIMIT'));
    view.destroy();
    root.remove();
  });
});
