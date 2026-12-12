// @vitest-environment jsdom
// US1 AC2 / US4：统一 PM 面的链接路由（承接旧 IR / 静态预览的 routeLinkHref 口径，test-baseline「链接与安全导航」保留项）。
// - DOM 里的链接是惰性描述（<a data-md-link>，不带 href）：点击永不触发 WebView 导航，目标一律取自 PM 文档里的 link 标记；
// - 页内锚点 / 相对 .md：两种形态单击即打开；外链：渲染预览单击交系统浏览器，即时渲染单击出链接卡、Ctrl/Cmd+单击直开；
// - 不支持的目标不导航；「编辑地址」写回文档一步撤销，危险协议被拒。
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createMarkdownKernel, MarkdownSurface } from '../src/markdown-view/pm/view';
import type { MarkdownKernel } from '../src/markdown-view/pm/kernel';
import { classifyLink, isAcceptableLinkAddress, linkActionFor } from '../src/markdown-view/pm/links';
import type { MarkdownContextHit, MarkdownLinkDraft } from '../src/markdown-view/pm/view';
import { TextSelection } from 'prosemirror-state';

/** 让对话框确认后的异步写回跑完。 */
const flushPromises = async (): Promise<void> => { for (let i = 0; i < 6; i++) await Promise.resolve(); };
import { t } from '../src/common/i18n';

const source = [
  '# 标题',
  '',
  '[外链](https://example.com/a?x=1) 与 [相对文档](./sub/other.md#sec) 与 [锚点](#标题) 与 [附件](./file.zip)',
  '',
  '第二段',
].join('\n');

const mounted: MarkdownSurface[] = [];
// jsdom 无布局：锚点跳转经 scrollIntoView（无实现则抛未捕获异常）
Element.prototype.scrollIntoView = Element.prototype.scrollIntoView ?? (() => undefined);
afterEach(() => {
  for (const surface of mounted) surface.destroy();
  mounted.length = 0;
  document.body.innerHTML = '';
  vi.restoreAllMocks();
});

function mount(mode: 'md' | 'wysiwyg') {
  const host = document.createElement('div');
  document.body.append(host);
  const kernel = createMarkdownKernel({ mode, source });
  const surface = new MarkdownSurface(host, 'C:\\doc.md', kernel);
  mounted.push(surface);
  const callbacks = { external: vi.fn(), markdown: vi.fn(), unsupported: vi.fn(), edit: vi.fn(async (_initial: MarkdownLinkDraft): Promise<MarkdownLinkDraft | null> => null), notice: vi.fn() };
  surface.onOpenExternal = callbacks.external;
  surface.onOpenMarkdown = callbacks.markdown;
  surface.onUnsupportedLink = callbacks.unsupported;
  surface.onEditLink = callbacks.edit;
  surface.onLinkNotice = callbacks.notice;
  const anchors = [...host.querySelectorAll('a[data-md-link]')] as HTMLAnchorElement[];
  return { host, kernel, surface, callbacks, anchors };
}

function click(target: Element, init: MouseEventInit = {}): MouseEvent {
  const event = new MouseEvent('click', { bubbles: true, cancelable: true, ...init });
  target.dispatchEvent(event);
  return event;
}

describe('链接目标分类与判决（纯函数）', () => {
  it('分类：锚点 / 外链 / 相对 .md / 其余；危险协议永不成为路由目标', () => {
    expect(classifyLink('#%E6%A0%87%E9%A2%98')).toEqual({ kind: 'anchor', id: '标题' });
    expect(classifyLink('https://example.com/a')).toEqual({ kind: 'external', url: 'https://example.com/a' });
    expect(classifyLink('mailto:a@b.c')).toEqual({ kind: 'external', url: 'mailto:a@b.c' });
    expect(classifyLink('./sub/other.md#sec')).toEqual({ kind: 'markdown', href: './sub/other.md' });
    expect(classifyLink('./file.zip')).toEqual({ kind: 'unsupported', href: './file.zip' });
    expect(classifyLink('javascript:alert(1)')).toEqual({ kind: 'unsupported', href: 'javascript:alert(1)' });
    expect(classifyLink('   ')).toBeNull();
  });

  it('判决：锚点与 .md 单击即开；外链在预览单击开、在即时渲染 Ctrl 开 / 单击出卡；不支持目标预览下不动作', () => {
    const anchor = classifyLink('#a')!, external = classifyLink('https://x.test')!, md = classifyLink('./a.md')!, zip = classifyLink('./a.zip')!;
    for (const interactive of [false, true]) for (const ctrl of [false, true]) {
      expect(linkActionFor(anchor, { interactive, ctrl })).toBe('open');
      expect(linkActionFor(md, { interactive, ctrl })).toBe('open');
    }
    expect(linkActionFor(external, { interactive: false, ctrl: false })).toBe('open');
    expect(linkActionFor(external, { interactive: true, ctrl: false })).toBe('card');
    expect(linkActionFor(external, { interactive: true, ctrl: true })).toBe('open');
    expect(linkActionFor(zip, { interactive: false, ctrl: false })).toBe('ignore');
    expect(linkActionFor(zip, { interactive: true, ctrl: false })).toBe('card');
  });

  it('编辑地址：空串与脚本协议拒绝，相对路径仍是合法链接', () => {
    expect(isAcceptableLinkAddress('https://x.test')).toBe(true);
    expect(isAcceptableLinkAddress('./images/a.png')).toBe(true);
    expect(isAcceptableLinkAddress('')).toBe(false);
    expect(isAcceptableLinkAddress('javascript:alert(1)')).toBe(false);
    expect(isAcceptableLinkAddress('data:text/html,x')).toBe(false);
  });
});

describe('渲染预览（只读）：单击即安全跳转，WebView 永不导航', () => {
  it('DOM 里的链接不带 href（惰性描述），点击被接管且默认行为被阻止', () => {
    const { anchors } = mount('md');
    expect(anchors).toHaveLength(4);
    for (const a of anchors) expect(a.hasAttribute('href')).toBe(false);
    const event = click(anchors[0]!);
    expect(event.defaultPrevented).toBe(true);
  });

  it('外链 → 系统浏览器；相对 .md → 以文档目录为基点的新标签（已去掉 fragment）；锚点 → 页内滚到标题', () => {
    const { surface, callbacks, anchors } = mount('md');
    click(anchors[0]!);
    expect(callbacks.external).toHaveBeenCalledExactlyOnceWith('https://example.com/a?x=1');
    click(anchors[1]!);
    expect(callbacks.markdown).toHaveBeenCalledExactlyOnceWith('./sub/other.md');
    const spy = vi.spyOn(surface, 'scrollToHeading');
    click(anchors[2]!);
    expect(spy).toHaveBeenCalledWith(0); // 「#标题」→ 第一个标题
    expect(callbacks.unsupported).not.toHaveBeenCalled();
    expect(callbacks.external).toHaveBeenCalledTimes(1);
  });

  it('不支持的目标（非 .md 相对引用）不导航，交宿主提示', () => {
    const { callbacks, anchors } = mount('md');
    const event = click(anchors[3]!);
    expect(event.defaultPrevented).toBe(true);
    expect(callbacks.unsupported).toHaveBeenCalledExactlyOnceWith('./file.zip');
    expect(callbacks.external).not.toHaveBeenCalled();
    expect(callbacks.markdown).not.toHaveBeenCalled();
  });
});

describe('即时渲染：单击出链接卡，Ctrl/Cmd+单击直开', () => {
  it('Ctrl+单击外链直接打开，不出卡', () => {
    const { host, callbacks, anchors } = mount('wysiwyg');
    click(anchors[0]!, { ctrlKey: true });
    expect(callbacks.external).toHaveBeenCalledExactlyOnceWith('https://example.com/a?x=1');
    expect(host.querySelector('.md-link-card')).toBeNull();
  });

  it('单击外链出卡：显示地址，打开 / 编辑地址 / 复制地址 / 取消；点「打开」恰路由一次', () => {
    const { host, callbacks, anchors } = mount('wysiwyg');
    click(anchors[0]!);
    const card = host.querySelector<HTMLElement>('.md-link-card')!;
    expect(card).not.toBeNull();
    expect(card.querySelector('.md-link-card-url')?.textContent).toBe('https://example.com/a?x=1');
    const labels = [...card.querySelectorAll('button')].map(b => b.textContent);
    expect(labels).toEqual([t('md.linkOpen'), t('md.linkEdit'), t('md.linkCopy'), t('common.cancel')]);
    expect(callbacks.external).not.toHaveBeenCalled(); // 出卡不等于打开
    click(card.querySelectorAll('button')[0]!);
    expect(callbacks.external).toHaveBeenCalledExactlyOnceWith('https://example.com/a?x=1');
    expect(host.querySelector('.md-link-card')).toBeNull(); // 打开后收起
  });

  it('复制地址走共享剪贴板通道（失败有提示）；取消收起且不路由', async () => {
    const { host, callbacks, anchors } = mount('wysiwyg');
    click(anchors[0]!);
    const card = host.querySelector<HTMLElement>('.md-link-card')!;
    const original = navigator.clipboard;
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    try {
      click(card.querySelectorAll('button')[2]!);
      await Promise.resolve();
      expect(writeText).toHaveBeenCalledWith('https://example.com/a?x=1');
    } finally {
      Object.defineProperty(navigator, 'clipboard', { value: original, configurable: true });
    }
    click(card.querySelectorAll('button')[3]!);
    expect(host.querySelector('.md-link-card')).toBeNull();
    expect(callbacks.external).not.toHaveBeenCalled();
    expect(callbacks.notice).not.toHaveBeenCalled();
  });

  it('编辑地址：新地址写回该链接的全部文本（跨格式节点），一步撤销；取消或危险地址不改文档', async () => {
    const { host, kernel, callbacks, anchors } = mount('wysiwyg');
    click(anchors[0]!);
    const card = host.querySelector<HTMLElement>('.md-link-card')!;
    callbacks.edit.mockResolvedValueOnce({ text: '外链', href: 'https://edited.test/x' });
    click(card.querySelectorAll('button')[1]!);
    await flushPromises();
    // 对话框带回链接文字与当前地址；确认后整段链接文字换成新文字，地址换成新地址
    expect(callbacks.edit).toHaveBeenCalledWith({ text: '外链', href: 'https://example.com/a?x=1' });
    const hrefs: string[] = [];
    kernel.state.doc.descendants(node => {
      if (node.isText) for (const mark of node.marks) if (mark.type.name === 'link') hrefs.push(mark.attrs.href as string);
      return true;
    });
    // 锚点地址按 markdown-it 规范化保存（非 ASCII 百分号编码），路由时再解码成标题 id
    expect(hrefs).toEqual(['https://edited.test/x', './sub/other.md#sec', '#%E6%A0%87%E9%A2%98', './file.zip']);
    expect(kernel.revision).toBe(1);
    expect(kernel.undo()).toBe(true);
    expect(kernel.state.doc).toEqual(kernel.initialDoc); // 一步回到改写前
    const revisionAfterUndo = kernel.revision; // 撤销也是一次 docChanged：revision 单调递增，不回退
    // 取消：不改文档（改写后视图重绘了链接 DOM，重新取锚点）
    click(host.querySelectorAll('a[data-md-link]')[0]!);
    click(host.querySelector('.md-link-card')!.querySelectorAll('button')[1]!);
    await flushPromises();
    expect(kernel.revision).toBe(revisionAfterUndo);
    expect(kernel.state.doc).toEqual(kernel.initialDoc);
    // 危险地址：拒绝并提示，不改文档
    click(host.querySelectorAll('a[data-md-link]')[0]!);
    callbacks.edit.mockResolvedValueOnce({ text: '外链', href: 'javascript:alert(1)' });
    click(host.querySelector('.md-link-card')!.querySelectorAll('button')[1]!);
    await flushPromises();
    expect(kernel.revision).toBe(revisionAfterUndo);
    expect(kernel.state.doc).toEqual(kernel.initialDoc);
    expect(callbacks.notice).toHaveBeenCalledWith(t('md.linkAddressInvalid'));
  });

  it('不支持的目标出卡但不出「打开」；相对 .md 与锚点单击直接打开（不出卡）', () => {
    const { host, callbacks, anchors } = mount('wysiwyg');
    click(anchors[3]!);
    const card = host.querySelector<HTMLElement>('.md-link-card')!;
    expect([...card.querySelectorAll('button')].map(b => b.textContent)).toEqual([t('md.linkEdit'), t('md.linkCopy'), t('common.cancel')]);
    click(anchors[1]!);
    expect(callbacks.markdown).toHaveBeenCalledExactlyOnceWith('./sub/other.md');
    click(anchors[2]!);
    expect(host.querySelector('.md-link-card')).toBeNull();
  });

  it('点在卡外收起；按下不触发路由（路由只认 click）', () => {
    const { host, callbacks, anchors } = mount('wysiwyg');
    click(anchors[0]!);
    expect(host.querySelector('.md-link-card')).not.toBeNull();
    host.querySelector('.md-prose')!.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
    expect(host.querySelector('.md-link-card')).toBeNull();
    expect(callbacks.external).not.toHaveBeenCalled();
  });

  it('链接卡挂在滚动容器内：卡上按钮的点击不会被文档链接守卫吞掉（capture 阶段排除卡片自身）', async () => {
    const { host, callbacks, anchors } = mount('wysiwyg');
    click(anchors[0]!);
    const card = host.querySelector<HTMLElement>('.md-link-card')!;
    // 链接卡位于 .md-pm-scroll 内；其按钮 click 会冒泡经过同一个 capture 监听器
    expect(card.closest('.md-pm-scroll')).not.toBeNull();
    const open = [...card.querySelectorAll('button')].find(b => b.textContent === t('md.linkOpen'))!;
    open.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    expect(callbacks.external).toHaveBeenCalledExactlyOnceWith('https://example.com/a?x=1');
    expect(host.querySelector('.md-link-card')).toBeNull();
  });
});

describe('链接命中与地址解析（2026-11-24 代码审查修复）', () => {
  function mountSource(mode: 'md' | 'wysiwyg', md: string) {
    const host = document.createElement('div');
    document.body.append(host);
    const kernel = createMarkdownKernel({ mode, source: md });
    const surface = new MarkdownSurface(host, 'C:\\doc.md', kernel);
    mounted.push(surface);
    const callbacks = { external: vi.fn(), markdown: vi.fn(), unsupported: vi.fn(), edit: vi.fn(async (_initial: MarkdownLinkDraft): Promise<MarkdownLinkDraft | null> => null), notice: vi.fn() };
    surface.onOpenExternal = callbacks.external;
    surface.onOpenMarkdown = callbacks.markdown;
    surface.onUnsupportedLink = callbacks.unsupported;
    surface.onEditLink = callbacks.edit;
    surface.onLinkNotice = callbacks.notice;
    const anchors = [...host.querySelectorAll('a[data-md-link]')] as HTMLAnchorElement[];
    return { host, kernel, surface, callbacks, anchors };
  }
  const linkHrefs = (kernel: MarkdownKernel): string[] => {
    const hrefs: string[] = [];
    kernel.state.doc.descendants(node => {
      if (node.isText) for (const mark of node.marks) if (mark.type.name === 'link') hrefs.push(mark.attrs.href as string);
      return true;
    });
    return hrefs;
  };

  it('分类：相对 .md 地址还原百分号编码；盘符 / 根相对 / UNC（含编码后的反斜杠）不成为路由目标', () => {
    expect(classifyLink('%E7%AC%94%E8%AE%B0.md')).toEqual({ kind: 'markdown', href: '笔记.md' });
    expect(classifyLink('./a%20b.md?x=1#y')).toEqual({ kind: 'markdown', href: './a b.md' });
    expect(classifyLink('100%25.md')).toEqual({ kind: 'markdown', href: '100%.md' });
    expect(classifyLink('bad%E7%ZZ.md')).toEqual({ kind: 'markdown', href: 'bad%E7%ZZ.md' }); // 非法编码按字面
    for (const href of ['C:\\x\\a.md', 'C:/x/a.md', '/root/a.md', '//server/share/a.md', '\\\\server\\share\\a.md', '%5C%5Cserver%5Cshare%5Ca.md', '//server/a.md#x']) {
      expect(classifyLink(href), href).toMatchObject({ kind: 'unsupported' });
    }
  });

  it('危险协议判定不受前导控制字符影响', () => {
    for (const href of ['\u0001javascript:alert(1)', 'java\tscript:alert(1)', 'JAVASCRIPT:alert(1)']) {
      expect(classifyLink(href), href).toMatchObject({ kind: 'unsupported' });
      expect(isAcceptableLinkAddress(href), href).toBe(false);
    }
    expect(isAcceptableLinkAddress('https://x.test')).toBe(true);
  });

  it('单字符链接文字（脚注引用等）：只读面单击即路由，不再点不开', () => {
    const { surface, callbacks, anchors } = mountSource('md', '# 标题\n\n[1](https://a.test/1)[2](https://b.test/2) 与 [→](#%E6%A0%87%E9%A2%98)\n');
    expect(anchors.map(a => a.textContent)).toEqual(['1', '2', '→']);
    const spy = vi.spyOn(surface, 'scrollToHeading');
    click(anchors[0]!); click(anchors[1]!); click(anchors[2]!);
    expect(callbacks.external.mock.calls).toEqual([['https://a.test/1'], ['https://b.test/2']]);
    expect(spy).toHaveBeenCalledWith(0);
  });

  it('链接文字后紧跟图片节点：链接仍可路由', () => {
    const { callbacks, anchors } = mountSource('md', '[图](https://g.test/7)![替代](x.png)\n');
    click(anchors[0]!);
    expect(callbacks.external).toHaveBeenCalledExactlyOnceWith('https://g.test/7');
  });

  it('紧挨着的两个链接互不合并：编辑第一个的地址不动第二个', async () => {
    const { host, kernel, callbacks, anchors } = mountSource('wysiwyg', '[甲乙](https://a.test/1)[丙丁](https://b.test/2)\n');
    click(anchors[0]!);
    const card = host.querySelector<HTMLElement>('.md-link-card')!;
    expect(card.querySelector('.md-link-card-url')?.textContent).toBe('https://a.test/1');
    callbacks.edit.mockResolvedValueOnce({ text: '甲乙', href: 'https://edited.test/x' });
    click(card.querySelectorAll('button')[1]!);
    await flushPromises();
    expect(linkHrefs(kernel)).toEqual(['https://edited.test/x', 'https://b.test/2']);
  });

  it('相对 .md 地址先还原百分号编码再交给宿主（中文文件名）', () => {
    const { callbacks, anchors } = mountSource('md', '[笔记](笔记.md) 与 [带空格](./my%20doc.md#sec)\n');
    click(anchors[0]!); click(anchors[1]!);
    expect(callbacks.markdown.mock.calls).toEqual([['笔记.md'], ['./my doc.md']]);
  });

  it('阅读面 / 即时渲染面一律接管右键：无菜单项、未挂菜单回调时也不漏出 WebView2 浏览器菜单（表情符号 / 书写方向）', () => {
    // 2026-11-30 所有者试用实证：即时渲染空白段落上右键（无选区、非代码块、草稿）→ 壳层无菜单项直接 return →
    // 全局守卫对 contentEditable 刻意放行（保留输入框粘贴菜单）→ Edge 原生菜单漏出。阅读面自己必须 preventDefault。
    for (const mode of ['md', 'wysiwyg'] as const) {
      const { host, surface } = mountSource(mode, '段落一\n\n段落二\n\n');
      surface.onContextMenu = undefined; // 最不利情形：壳层未挂菜单回调
      const prose = host.querySelector('.md-prose')!;
      if (mode === 'wysiwyg') expect(prose.getAttribute('contenteditable')).toBe('true'); // 复现漏出的前提：目标是可编辑区，全局守卫会放行
      const event = new MouseEvent('contextmenu', { bubbles: true, cancelable: true });
      prose.dispatchEvent(event);
      expect(event.defaultPrevented, mode).toBe(true);
      // 挂了回调时照常转发（选区 / 代码块取值），且仍已接管默认行为
      const requested = vi.fn();
      surface.onContextMenu = requested;
      const second = new MouseEvent('contextmenu', { bubbles: true, cancelable: true });
      prose.dispatchEvent(second);
      expect(second.defaultPrevented).toBe(true);
      expect(requested).toHaveBeenCalledTimes(1);
    }
  });

  it('右键「复制代码块」写剪贴板失败时给提示（不再静默）', async () => {
    const { host, surface, callbacks } = mountSource('wysiwyg', '```js\nconst text = 1;\n```\n');
    const requested = vi.fn();
    surface.onContextMenu = requested;
    const codeNode = host.querySelector('.md-code-node')!;
    codeNode.querySelector('.md-code-static')!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
    expect(requested).toHaveBeenCalledTimes(1);
    // 落点判别给出这个代码块（位置、语言、代码全文）；菜单项把「复制代码块」交回表面执行
    const hit = requested.mock.calls[0]![1] as MarkdownContextHit;
    expect(hit.mode).toBe('wysiwyg');
    expect(hit.codeBlock).toMatchObject({ lang: 'js', text: 'const text = 1;' });
    const original = navigator.clipboard;
    Object.defineProperty(navigator, 'clipboard', { value: { writeText: vi.fn().mockRejectedValue(new Error('denied')) }, configurable: true });
    try {
      await expect(surface.execContextAction('copyCode')).resolves.toBe(false);
      expect(callbacks.notice).toHaveBeenCalledWith(t('md.copyFail'));
    } finally {
      Object.defineProperty(navigator, 'clipboard', { value: original, configurable: true });
    }
  });

  it('盘符 / 根 / UNC 的 .md 地址：不交给宿主打开，按不支持目标处理', () => {
    const sources = ['[a](C:/x/a.md)', '[b](//server/share/a.md)', '[c](\\\\server\\share\\a.md)', '[d](/root/a.md)'];
    const { callbacks, anchors } = mountSource('md', sources.join(' ') + '\n');
    expect(anchors).toHaveLength(sources.length);
    for (const anchor of anchors) click(anchor);
    expect(callbacks.markdown).not.toHaveBeenCalled();
    expect(callbacks.unsupported).toHaveBeenCalledTimes(sources.length);
  });
});

describe('链接文字以行内节点开头', () => {
  it('[`代码`](…)、[**粗体** 说明](…)：链接的首个子节点不是文本节点时，单击仍然打开', () => {
    const host = document.createElement('div');
    document.body.append(host);
    const kernel = createMarkdownKernel({ mode: 'md', source: '[`代码`](https://code.test/a)\n\n[**粗体** 说明](https://bold.test/b)' });
    const surface = new MarkdownSurface(host, 'C:\\doc.md', kernel);
    mounted.push(surface);
    const external = vi.fn();
    surface.onOpenExternal = external;
    // 每个锚点各路由一次：不因链接文字以行内节点开头而落空
    const anchors = [...host.querySelectorAll('a[data-md-link]')];
    expect(anchors.length).toBeGreaterThanOrEqual(2);
    for (const anchor of anchors) click(anchor);
    expect(external).toHaveBeenCalledTimes(anchors.length);
  });
});

describe('就地展开态下的链接卡', () => {
  it('单字链接：光标移入后链接文字已展开为源码（<a> 不在），「编辑地址」仍带出原文字与地址', async () => {
    const host = document.createElement('div');
    document.body.append(host);
    const kernel = createMarkdownKernel({ mode: 'wysiwyg', source: '[点](https://example.com/one) 与后文\n' });
    const surface = new MarkdownSurface(host, 'C:\\doc.md', kernel);
    mounted.push(surface);
    const edit = vi.fn(async () => null);
    surface.onEditLink = edit;
    const anchor = host.querySelector('a[data-md-link]')!;
    click(anchor);
    const card = host.querySelector<HTMLElement>('.md-link-card')!;
    expect(card).not.toBeNull();
    // 出卡后光标落进链接 → 就地展开：整段换成源码文本，<a> 元素消失
    const view = kernel.view!;
    view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, 2)));
    expect(host.querySelector('a[data-md-link]')).toBeNull();
    click(card.querySelectorAll('button')[1]!);
    await flushPromises();
    expect(edit).toHaveBeenCalledWith({ text: '点', href: 'https://example.com/one' });
  });

  it('指针按下链接不拆锚点：mousedown（pointer 元选区）之后的 click 仍能弹出链接卡', () => {
    const host = document.createElement('div');
    document.body.append(host);
    const kernel = createMarkdownKernel({ mode: 'wysiwyg', source: '[站点](https://example.com/two) 与后文\n' });
    const surface = new MarkdownSurface(host, 'C:\\doc.md', kernel);
    mounted.push(surface);
    // PM 处理鼠标按下时以 pointer 元派发选区事务：光标虽落进链接，但不得展开成源码
    const view = kernel.view!;
    view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, 2)).setMeta('pointer', true));
    const anchor = host.querySelector<HTMLElement>('a[data-md-link]');
    expect(anchor).not.toBeNull();
    click(anchor!);
    expect(host.querySelector('.md-link-card')?.textContent).toContain('https://example.com/two');
  });

  it('右键落在链接上：判别前移动光标不触发展开，链接命中仍可用于右键项', () => {
    const host = document.createElement('div');
    document.body.append(host);
    const kernel = createMarkdownKernel({ mode: 'wysiwyg', source: '[站点](https://example.com/ctx) 与后文\n' });
    const surface = new MarkdownSurface(host, 'C:\\doc.md', kernel);
    mounted.push(surface);
    const view = kernel.view!;
    const anchor = host.querySelector<HTMLElement>('a[data-md-link]')!;
    const pos = view.posAtDOM(anchor.firstChild!, 1);
    vi.spyOn(view, 'posAtCoords').mockReturnValue({ pos, inside: -1 });
    const hit = surface.contextHitAt(0, 0, anchor);
    expect(hit.link).toMatchObject({ href: 'https://example.com/ctx', canOpen: true });
    expect(host.querySelector('a[data-md-link]')).not.toBeNull();
  });
});
