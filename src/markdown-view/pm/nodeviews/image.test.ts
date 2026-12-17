// @vitest-environment jsdom
import { required } from '../../../../tests/required';
import { afterEach, describe, expect, it } from 'vitest';
import { EditorState, NodeSelection } from 'prosemirror-state';
import { EditorView } from 'prosemirror-view';
import { Schema } from 'prosemirror-model';
import { __resetImageSizeMemoryForTest, imageNodeViewPlugin, type ImageNodeViewOptions } from './image';
import { startLazyRenders } from './render';
import { windowStatePlugin } from '../window/window-plugin';
const schema = new Schema({ nodes: {
  doc: { content: 'paragraph+' }, paragraph: { content: 'inline*', group: 'block', toDOM: () => ['p', 0] }, text: { group: 'inline' },
  image: { inline: true, group: 'inline', atom: true, attrs: { src: { default: '' }, alt: { default: '' }, title: { default: null }, width: { default: null }, height: { default: null } }, toDOM: () => ['span'] },
} });
const views: EditorView[] = [];
afterEach(() => { views.splice(0).forEach(v => { v.destroy(); }); document.body.replaceChildren(); globalThis.IntersectionObserver = undefined as unknown as typeof IntersectionObserver; __resetImageSizeMemoryForTest(); });
function mount(attrs: Record<string, unknown> = { src: 'asset://a.png', alt: 'A' }, editable = true, options: ImageNodeViewOptions = {}, plugins: unknown[] = [imageNodeViewPlugin(options as object)]) {
  const host = document.createElement('div'); document.body.append(host);
  const doc = schema.node('doc', null, [schema.node('paragraph', null, [schema.node('image', attrs)])]);
  const view = new EditorView(host, { state: EditorState.create({ schema, doc, plugins: plugins as never[] }), editable: () => editable }); views.push(view); return view;
}
describe('image NodeView', () => {
  it('renders safe image, selection and scale toolbar', () => {
    const view = mount(); const image = view.dom.querySelector('.md-image-node') as HTMLElement; const img = required(image.querySelector('img'));
    expect(img.getAttribute('src')).toBe('asset://a.png'); image.click(); expect(view.state.selection).toBeInstanceOf(NodeSelection); expect(image.classList.contains('ProseMirror-selectednode')).toBe(true);
    const button = required(image.querySelector<HTMLButtonElement>('[data-scale="50"]')); button.click(); expect(img.style.width).toBe('50%');
  });
  it('整篇呈现一个本该窗口化的文档：视口外的图片先不解析、不加载（不算加载中），接近视口 / 留块 / 显式预热时才开始；窗口化呈现照旧立即加载', () => {
    const observed = new Set<Element>();
    type Callback = (entries: Array<{ target: Element; isIntersecting: boolean }>) => void;
    let callback: Callback | undefined;
    globalThis.IntersectionObserver = class {
      constructor(cb: Callback) { callback = cb; }
      observe(target: Element) { observed.add(target); }
      unobserve(target: Element) { observed.delete(target); }
      disconnect() { observed.clear(); }
      takeRecords() { return []; }
    } as unknown as typeof IntersectionObserver;
    const resolved: string[] = [];
    const resolver = (src: string): string => { resolved.push(src); return 'http://zasset.localhost/' + encodeURIComponent(src); };
    // 整篇呈现（full）：不在视口内 → 不解析；加载态不置位
    const whole = mount({ src: 'E:/docs/pic a.png', alt: '' }, true, { resolveImage: resolver }, [windowStatePlugin({ initial: 'full' }), imageNodeViewPlugin({ resolveImage: resolver })]);
    const node = required(whole.dom.querySelector<HTMLElement>('[data-image-node]'));
    expect(resolved).toEqual([]);
    expect(node.dataset.loading).toBe('false');
    expect(required(node.querySelector('img')).hasAttribute('src')).toBe(false);
    expect(observed.has(node)).toBe(true);
    // 接近视口（相交通知）：解析并开始加载
    required(callback)([{ target: node, isIntersecting: true }]);
    expect(resolved).toEqual(['E:/docs/pic a.png']);
    expect(node.dataset.loading).toBe('true');
    expect(required(node.querySelector('img')).getAttribute('src')).toBe('http://zasset.localhost/E%3A%2Fdocs%2Fpic%20a.png');
    expect(observed.has(node)).toBe(false);
    // 源码变了（撤销上传结果等）：旧世代的迟到通知不再加载旧地址
    resolved.length = 0;
    const lazy = mount({ src: 'E:/docs/b.png', alt: '' }, true, { resolveImage: resolver }, [windowStatePlugin({ initial: 'full' }), imageNodeViewPlugin({ resolveImage: resolver })]);
    const lazyNode = required(lazy.dom.querySelector<HTMLElement>('[data-image-node]'));
    lazy.dispatch(lazy.state.tr.setNodeMarkup(1, undefined, { src: 'E:/docs/c.png', alt: '' }));
    expect(lazyNode.dataset.loading).toBe('false');
    expect(resolved).toEqual([]);
    expect(startLazyRenders(lazy.dom)).toBe(1); // 留块 / 显式预热：按新地址加载
    expect(resolved).toEqual(['E:/docs/c.png']);
    // 销毁解除观察
    const doomed = mount({ src: 'E:/docs/d.png', alt: '' }, true, { resolveImage: resolver }, [windowStatePlugin({ initial: 'full' }), imageNodeViewPlugin({ resolveImage: resolver })]);
    const doomedNode = required(doomed.dom.querySelector<HTMLElement>('[data-image-node]'));
    expect(observed.has(doomedNode)).toBe(true);
    doomed.destroy(); views.splice(views.indexOf(doomed), 1);
    expect(observed.has(doomedNode)).toBe(false);
    // 窗口化呈现：命中页面里的块本就只有视口附近，立即加载
    resolved.length = 0;
    const windowed = mount({ src: 'E:/docs/e.png', alt: '' }, true, { resolveImage: resolver }, [windowStatePlugin({ initial: 'window' }), imageNodeViewPlugin({ resolveImage: resolver })]);
    expect(resolved).toEqual(['E:/docs/e.png']);
    expect(required(windowed.dom.querySelector<HTMLElement>('[data-image-node]')).dataset.loading).toBe('true');
  });
  it('拦截危险地址；远程图片缺省拒绝，只有显式允许才加载', () => {
    const bad = mount({ src: 'javascript:alert(1)', alt: '' }); expect(bad.dom.querySelector('.md-image')?.getAttribute('src')).toBeNull();
    const denied = mount({ src: 'https://example.test/a.png', alt: '' }); expect(denied.dom.querySelector('.md-image')?.getAttribute('src')).toBeNull();
    const blocked = mount({ src: 'https://example.test/a.png', alt: '' }, true, { allowRemoteImages: false }); expect(blocked.dom.querySelector('.md-image')?.getAttribute('src')).toBeNull();
    const remote = mount({ src: 'https://example.test/a.png', alt: '' }, true, { allowRemoteImages: true }); expect(remote.dom.querySelector('.md-image')?.getAttribute('src')).toBe('https://example.test/a.png');
  });
  it('关闭远程图片：协议相对 / 反斜杠变体 / 夹换行的网络地址同样拦下，不交给加载；UNC 与盘符路径照常交给解析器', () => {
    // 这些写法在页面里都解析成 http(s)://host/x，只看 ^https? 会漏（修前落到「原样加载」那条路）
    for (const src of ['//cdn.example/p.png', '/\\cdn.example/p.png', '\\/cdn.example/p.png', 'h\nttps://cdn.example/p.png']) {
      const view = mount({ src, alt: '' }, true, { allowRemoteImages: false });
      expect(view.dom.querySelector('.md-image')?.getAttribute('src'), JSON.stringify(src)).toBeNull();
      view.destroy();
    }
    const seen: string[] = [];
    for (const src of ['\\\\nas\\share\\a.png', 'E:\\docs\\a.png', '../img/a.png']) {
      const view = mount({ src, alt: '' }, true, { allowRemoteImages: false, resolveImage: value => { seen.push(value); return null; } });
      view.destroy();
    }
    expect(seen).toEqual(['\\\\nas\\share\\a.png', 'E:\\docs\\a.png', '../img/a.png']);
  });
  it('盘符绝对路径的本地图片交给解析器（不被当成危险协议拦掉）；其它协议形态仍然拦截', () => {
    // 回归：E:/… 形似「带协议的 URL」，原先被地址校验拦掉、整张图不显示（迁移前的门禁与单测口径都是「盘符绝对路径仍授权」）
    const seen: string[] = [];
    const drive = mount({ src: 'E:/docs/pic a.png', alt: '' }, true, { resolveImage: src => { seen.push(src); return 'http://zasset.localhost/x'; } });
    expect(seen).toEqual(['E:/docs/pic a.png']);
    expect(drive.dom.querySelector('.md-image')?.getAttribute('src')).toBe('http://zasset.localhost/x');
    mount({ src: 'C:\\docs\\a.png', alt: '' }, true, { resolveImage: src => { seen.push(src); return null; } });
    expect(seen[1]).toBe('C:\\docs\\a.png');
    for (const src of ['javascript:alert(1)', 'vbscript:x', 'file:///C:/a.png', 'mailto:a@b.c', 'data:text/html,<b>x</b>']) {
      const blocked = mount({ src, alt: '' }, true, { resolveImage: () => { throw new Error('must not resolve ' + src); } });
      expect(blocked.dom.querySelector('.md-image')?.getAttribute('src'), src).toBeNull();
    }
  });
  it('节点的宽高属性被撤销后清除 <img> 上的旧尺寸（撤销上传结果 / 手工删除属性）', () => {
    const view = mount({ src: 'asset://a.png', alt: '', width: '120', height: '80' });
    const img = required(view.dom.querySelector<HTMLImageElement>('.md-image'));
    expect(img.getAttribute('width')).toBe('120'); expect(img.getAttribute('height')).toBe('80');
    view.dispatch(view.state.tr.setNodeMarkup(1, undefined, { src: 'asset://a.png', alt: '' }));
    expect(img.getAttribute('width')).toBeNull(); expect(img.getAttribute('height')).toBeNull();
  });
  it('同一地址出过图：再次挂载时图片在加载前就按本征尺寸占位（width / height 属性 + data-reserved），加载提示不占版面；出图 / 失败后撤掉占位按自然尺寸呈现', () => {
    const loaded = (img: HTMLImageElement, width: number, height: number) => {
      Object.defineProperty(img, 'naturalWidth', { configurable: true, value: width });
      Object.defineProperty(img, 'naturalHeight', { configurable: true, value: height });
      img.dispatchEvent(new Event('load'));
    };
    // 没出过图：不猜尺寸（加载态照旧只有替代文字与「加载中…」两行）
    const first = mount({ src: 'asset://pic-4.png', alt: '图片' });
    const firstImg = required(first.dom.querySelector<HTMLImageElement>('.md-image'));
    expect(firstImg.hasAttribute('width')).toBe(false); expect(firstImg.hasAttribute('height')).toBe(false);
    expect(required(first.dom.querySelector<HTMLElement>('.md-image-node')).dataset.reserved).toBeUndefined();
    loaded(firstImg, 200, 140);
    expect(firstImg.hasAttribute('width')).toBe(false); // 出图后按自然尺寸呈现，不写占位属性
    // 换窗 / 切标签后再挂载：地址解析与加载都还没发生，<img> 已按本征尺寸占位，加载提示改为覆盖定位（不占版面）
    const again = mount({ src: 'asset://pic-4.png', alt: '图片' });
    const node = required(again.dom.querySelector<HTMLElement>('.md-image-node'));
    const img = required(again.dom.querySelector<HTMLImageElement>('.md-image'));
    expect(img.getAttribute('width')).toBe('200'); expect(img.getAttribute('height')).toBe('140');
    expect(node.dataset.reserved).toBe('true');
    expect(node.dataset.loading).toBe('true');
    expect(required(node.querySelector('.md-image-status')).textContent).not.toBe(''); // 读屏与门禁口径照旧：仍在加载
    // 出图：撤掉占位，按自然尺寸呈现（记忆与实际不一致时也不受旧尺寸牵制）
    Object.defineProperty(img, 'naturalWidth', { configurable: true, value: 300 });
    Object.defineProperty(img, 'naturalHeight', { configurable: true, value: 100 });
    img.dispatchEvent(new Event('load'));
    expect(img.hasAttribute('width')).toBe(false); expect(img.hasAttribute('height')).toBe(false);
    expect(node.dataset.reserved).toBeUndefined(); expect(node.dataset.loading).toBe('false');
    // 失败：同样撤掉占位，回到替代文字 + 失败文案的呈现
    const broken = mount({ src: 'asset://pic-4.png', alt: '图片' });
    const brokenNode = required(broken.dom.querySelector<HTMLElement>('.md-image-node')), brokenImg = required(broken.dom.querySelector<HTMLImageElement>('.md-image'));
    expect(brokenImg.getAttribute('width')).toBe('300'); // 上一轮出图量到的是 300×100
    brokenImg.dispatchEvent(new Event('error'));
    expect(brokenImg.hasAttribute('width')).toBe(false); expect(brokenNode.dataset.reserved).toBeUndefined();
    expect(required(brokenNode.querySelector('.md-image-status')).textContent).not.toBe('');
    // 节点自带宽高：以作者给的为准，不借记忆占位
    const own = mount({ src: 'asset://pic-4.png', alt: '图片', width: '120', height: '80' });
    const ownImg = required(own.dom.querySelector<HTMLImageElement>('.md-image'));
    expect(ownImg.getAttribute('width')).toBe('120'); expect(ownImg.getAttribute('height')).toBe('80');
    expect(required(own.dom.querySelector<HTMLElement>('.md-image-node')).dataset.reserved).toBeUndefined();
    // 整篇呈现的惰性路径：视口外还没开始加载，占位照旧在（加载态不置位）
    globalThis.IntersectionObserver = class { observe() {} unobserve() {} disconnect() {} takeRecords() { return []; } } as unknown as typeof IntersectionObserver;
    const lazy = mount({ src: 'asset://pic-4.png', alt: '' }, true, {}, [windowStatePlugin({ initial: 'full' }), imageNodeViewPlugin({})]);
    const lazyImg = required(lazy.dom.querySelector<HTMLImageElement>('.md-image'));
    expect(lazyImg.getAttribute('width')).toBe('300'); expect(lazyImg.getAttribute('height')).toBe('100');
    expect(required(lazy.dom.querySelector<HTMLElement>('[data-image-node]')).dataset.reserved).toBe('true');
    expect(required(lazy.dom.querySelector<HTMLElement>('[data-image-node]')).dataset.loading).toBe('false');
    expect(lazyImg.hasAttribute('src')).toBe(false);
  });
  it('readonly hides and disables editing controls', () => {
    const view = mount({ src: 'asset://a.png', alt: 'A' }, false); const image = required(view.dom.querySelector('.md-image-node')) as HTMLElement; image.click();
    expect(image.dataset.editable).toBe('false'); expect(required(image.querySelector<HTMLInputElement>('.md-image-alt')).disabled).toBe(true);
  });
  it('upload result is rejected when source node moved/replaced', async () => {
    let resolve!: (value: { url: string }) => void;
    const host = document.createElement('div'); document.body.append(host);
    const doc = schema.node('doc', null, [schema.node('paragraph', null, [schema.node('image', { src: 'asset://a.png', alt: '' })])]);
    const view = new EditorView(host, { state: EditorState.create({ schema, doc, plugins: [imageNodeViewPlugin({ readImage: async () => ({ bytes: new Uint8Array([1]), mime: 'image/png', name: 'a.png' }), uploadImage: () => new Promise(r => { resolve = r; }) })] }) }); views.push(view);
    (required(view.dom.querySelector('.md-image-node')).querySelector('.md-image-upload') as HTMLButtonElement).click();
    await Promise.resolve();
    view.dispatch(view.state.tr.setNodeMarkup(1, undefined, { src: 'asset://new.png', alt: '' }));
    resolve({ url: 'asset://late.png' }); await Promise.resolve();
    expect(view.state.doc.nodeAt(1)?.attrs.src).toBe('asset://new.png');
  });
});
