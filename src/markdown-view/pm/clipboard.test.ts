// @vitest-environment jsdom
// 粘贴净化零外网预取：净化用的节点一律在 DOMParser 产出的惰性文档里创建（活动 document 上零 img 节点），
// 且关闭远程图片时 http(s) 图片节点整体剥离。行为断言以文档结果 + Markdown 写回为证。
import { required } from '../../../tests/required';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EditorState, TextSelection } from 'prosemirror-state';
import { EditorView } from 'prosemirror-view';
import { markdownSchema as schema } from './schema';
import { writeMarkdown } from './markdown-writer';
import { markdownInputPlugins } from './input-rules';
import { sanitizePastedHtml, sliceFromHtml } from './clipboard';

interface FakeData { types: string[]; html: string; text: string; files: File[]; getData(type: string): string }
function clipboardData({ html = '', text = '', files = [] }: Partial<FakeData> = {}): FakeData {
  const types = [...(files.length ? ['Files'] : []), ...(html ? ['text/html'] : []), ...(text ? ['text/plain'] : [])];
  return { types, html, text, files, getData: (type: string) => (type === 'text/html' ? html : type === 'text/plain' ? text : '') };
}

const views: EditorView[] = [];
afterEach(() => {
  views.splice(0).forEach(view => { view.destroy(); });
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

/** 记录活动 document 上所有 createElement 调用的标签名。 */
function spyAllCreation(): string[] {
  const tags: string[] = [];
  const original = document.createElement.bind(document);
  vi.spyOn(document, 'createElement').mockImplementation(((tagName: string, options?: ElementCreationOptions) => {
    tags.push(tagName.toLowerCase());
    return original(tagName, options);
  }) as typeof document.createElement);
  return tags;
}

function mount(paragraphs: string[], options: Parameters<typeof markdownInputPlugins>[0] = {}) {
  const host = document.createElement('div');
  document.body.append(host);
  const view = new EditorView(host, {
    state: EditorState.create({ schema, doc: schema.node('doc', null, paragraphs.map(text => schema.node('paragraph', null, text ? schema.text(text) : []))), plugins: markdownInputPlugins(options) }),
  });
  views.push(view);
  return view;
}

function paste(view: EditorView, data: Partial<FakeData>): void {
  const event = new Event('paste', { bubbles: true, cancelable: true });
  Object.defineProperty(event, 'clipboardData', { value: clipboardData(data) });
  view.dom.dispatchEvent(event);
}

/**
 * 在活动 document 上统计 img / image 元素的创建（净化器若在活动文档里建远程图节点即被捕获）。
 * 同时记录每个活动文档 img 被赋予过的 src（属性赋值与 setAttribute 两条路径）。
 */
function spyImageCreation(): { count: () => number; remoteSrcs: () => string[] } {
  const created: HTMLImageElement[] = [];
  const srcs: string[] = [];
  const original = document.createElement.bind(document);
  vi.spyOn(document, 'createElement').mockImplementation(((tagName: string, options?: ElementCreationOptions) => {
    const el = original(tagName, options);
    if (/^(img|image)$/i.test(tagName)) created.push(el as HTMLImageElement);
    return el;
  }) as typeof document.createElement);
  const proto = HTMLImageElement.prototype;
  const descriptor = required(Object.getOwnPropertyDescriptor(proto, 'src'));
  const originalSet = required(descriptor.set);
  vi.spyOn(proto, 'src', 'set').mockImplementation(function (this: HTMLImageElement, value: string) {
    srcs.push(String(value));
    originalSet.call(this, value);
  });
  const originalSetAttribute = Element.prototype.setAttribute;
  vi.spyOn(Element.prototype, 'setAttribute').mockImplementation(function (this: Element, name: string, value: string) {
    if (this instanceof HTMLImageElement && name.toLowerCase() === 'src') srcs.push(String(value));
    return originalSetAttribute.call(this, name, value);
  });
  return {
    count: () => created.length,
    remoteSrcs: () => srcs.filter(src => /^https?:/i.test(src)),
  };
}

const REMOTE_HTML = '<p>前文</p><p><img src="https://cdn.example.test/track.png" alt="远程图"> 后文 <img src="data:image/png;base64,iVBORw0KGgo=" alt="内联"></p>';

describe('粘贴净化不在活动文档创建图片节点', () => {
  it('sanitizePastedHtml：活动 document 上零 img 创建，净化树整体落在惰性文档且内容等价', () => {
    const spy = spyImageCreation();
    const clean = sanitizePastedHtml(REMOTE_HTML, { allowRemoteImages: true });
    expect(spy.count()).toBe(0);
    // 净化树不关联活动浏览上下文：即使带 src 也不会触发预取；ProseMirror 解析只读 DOM 结构，不要求同文档
    expect(clean.ownerDocument).not.toBe(document);
    expect(clean.ownerDocument.defaultView).toBeNull();
    expect([...clean.querySelectorAll('img')].map(img => img.getAttribute('src')))
      .toEqual(['https://cdn.example.test/track.png', 'data:image/png;base64,iVBORw0KGgo=']);
    expect(clean.querySelectorAll('img')[0].ownerDocument).toBe(clean.ownerDocument);
  });

  it('sanitizePastedHtml 全程不在活动 document 创建任何元素（含容器/文本/段落）', () => {
    const tags = spyAllCreation();
    sanitizePastedHtml('<div><h2>标题</h2><p><b>粗</b><img src="https://x.test/a.png" alt=""></p><ul><li>项</li></ul></div><dl><dt>甲</dt><dd>乙</dd></dl>');
    expect(tags).toEqual([]);
  });

  it('关闭远程图片：活动 document 零 img 创建，且远程 http(s) 图片节点整体剥离，内联 data: 图保留', () => {
    const spy = spyImageCreation();
    const clean = sanitizePastedHtml(REMOTE_HTML, { allowRemoteImages: false });
    expect(spy.count()).toBe(0);
    const srcs = [...clean.querySelectorAll('img')].map(img => img.getAttribute('src'));
    expect(srcs).toEqual(['data:image/png;base64,iVBORw0KGgo=']);
    expect(clean.textContent).toContain('前文');
    expect(clean.textContent).toContain('后文');
  });

  it('远程图片缺省拒绝：未显式开启时远程 http(s) 图片整体剥离、内联 data: 图保留；显式开启后照旧保留', () => {
    spyImageCreation();
    const denied = sanitizePastedHtml(REMOTE_HTML);
    expect([...denied.querySelectorAll('img')].map(img => img.getAttribute('src'))).toEqual(['data:image/png;base64,iVBORw0KGgo=']);
    const clean = sanitizePastedHtml(REMOTE_HTML, { allowRemoteImages: true });
    expect([...clean.querySelectorAll('img')].map(img => img.getAttribute('src'))).toEqual(['https://cdn.example.test/track.png', 'data:image/png;base64,iVBORw0KGgo=']);
  });

  it('关闭远程图片只剥 http(s)：相对路径与 data: 位图不受影响', () => {
    const clean = sanitizePastedHtml('<p><img src="../img/a.png" alt="相对"><img src="data:image/gif;base64,R0lGODlh" alt="gif"><img src="http://x.test/b.png" alt="远程"></p>', { allowRemoteImages: false });
    expect([...clean.querySelectorAll('img')].map(img => img.getAttribute('src'))).toEqual(['../img/a.png', 'data:image/gif;base64,R0lGODlh']);
  });

  it('关闭远程图片：浏览器会按网络地址解析的写法同样剥离（协议相对、反斜杠变体、地址里夹制表换行）；UNC 与相对路径保留', () => {
    // `//host/x`、`/\host/x`、`\/host/x` 在页面里都解析成 http(s)://host/x；`h\nttps:` 去掉换行就是 https:
    for (const src of ['//cdn.example/p.png', '/\\cdn.example/p.png', '\\/cdn.example/p.png', '///cdn.example/p.png', 'h\nttps://cdn.example/p.png', 'ht\ttps://cdn.example/p.png', '\u0001https://cdn.example/p.png']) {
      const clean = sanitizePastedHtml(`<p><img src="${src}" alt="x"> 后文</p>`, { allowRemoteImages: false });
      expect(clean.querySelector('img'), JSON.stringify(src)).toBeNull();
      expect(clean.textContent).toContain('后文');
    }
    // 反斜杠开头的 \\server\share 是 UNC 本地路径，与相对路径一样保留（走本地图片那条授权链）
    for (const src of ['\\\\nas\\share\\a.png', '../img/a.png', 'images/b.png']) {
      const clean = sanitizePastedHtml(`<p><img src="${src}" alt="x"></p>`, { allowRemoteImages: false });
      expect(clean.querySelector('img')?.getAttribute('src'), src).toBe(src);
    }
    // 显式打开远程图片时这些写法照旧保留
    expect(sanitizePastedHtml('<p><img src="//cdn.example/p.png" alt=""></p>', { allowRemoteImages: true }).querySelector('img')).not.toBeNull();
  });

  it('回调形式 allowRemoteImages 与图片 NodeView 同口径：按实时设置判定', () => {
    let allowed = false;
    const clean = sanitizePastedHtml('<img src="https://x.test/a.png" alt="">', { allowRemoteImages: () => allowed });
    expect(clean.querySelector('img')).toBeNull();
    allowed = true;
    const again = sanitizePastedHtml('<img src="https://x.test/a.png" alt="">', { allowRemoteImages: () => allowed });
    expect(again.querySelector('img')?.getAttribute('src')).toBe('https://x.test/a.png');
  });
});

describe('粘贴到即时渲染文档', () => {
  it('关闭远程图片：粘贴含外网 <img> 的富文本，活动 document 上从未出现带远程 src 的图片，写回 Markdown 不含远程图', () => {
    const view = mount([''], { clipboard: { allowRemoteImages: false } });
    view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, 1)));
    const spy = spyImageCreation();
    paste(view, { html: REMOTE_HTML, text: '前文\n 后文' });
    // 净化器零活动文档 img；幸存的内联 data: 图由图片 NodeView 在活动文档建 <img>（无网络），远程 src 一次都没被赋过
    expect(spy.remoteSrcs()).toEqual([]);
    const md = writeMarkdown(view.state.doc);
    expect(md).not.toContain('https://cdn.example.test/track.png');
    expect(md).toContain('前文');
    expect(md).toContain('后文');
    expect(md).toContain('![内联](data:image/png;base64,iVBORw0KGgo=)');
  });

  it('打开远程图片：粘贴后图片节点照旧进入文档', () => {
    const view = mount([''], { clipboard: { allowRemoteImages: true } });
    view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, 1)));
    paste(view, { html: REMOTE_HTML, text: '前文\n 后文' });
    const md = writeMarkdown(view.state.doc);
    expect(md).toContain('![远程图](https://cdn.example.test/track.png)');
  });

  it('sliceFromHtml 关闭远程图片时切片内无 image 节点', () => {
    const slice = sliceFromHtml('<p><img src="https://x.test/a.png" alt=""><img src="data:image/png;base64,iVBORw0KGgo=" alt="ok"></p>', { allowRemoteImages: false });
    const srcs: unknown[] = [];
    slice.content.descendants(node => { if (node.type.name === 'image') srcs.push(node.attrs.src); });
    expect(srcs).toEqual(['data:image/png;base64,iVBORw0KGgo=']);
  });
});
