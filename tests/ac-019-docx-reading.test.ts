// @vitest-environment jsdom
import { required } from './required';
import { readGlobalStyles } from './styles-source';
import { afterEach, describe, expect, it, vi } from 'vitest';

const ipc = vi.hoisted(() => ({
  fileStat: vi.fn(async () => ({ len: 32, modifiedMs: 1, isDir: false })),
  zassetUrl: vi.fn((path: string) => `http://zasset.localhost/${encodeURIComponent(path)}`),
  docxOpen: vi.fn(async () => ({ paraCount: 1, totalChars: 2, truncated: false, revisions: false })),
  docxRevisionReport: vi.fn(async (): Promise<DocxRevisionReport> => ({ records: [], total: 0, truncated: false })),
}));

vi.mock('../src/common/ipc', () => ipc);
vi.mock('docx-preview', () => ({
  renderAsync: async (_data: ArrayBuffer, body: HTMLElement) => {
    body.innerHTML = [
      '<div class="docx-wrapper">',
      // 注入样式：属性名恰为 color 的不透明纯黑改写；background-color / border-color /
      // text-decoration-color、命中图形选择器的规则、图形子树内的 <style> 一律原样
      '<style>',
      '/* 注释里的花括号 { 不构成规则 */',
      'p.hard-ink{color:#000000}',
      'span.soft-ink{color:rgb(0,0,0)}',
      'span.urgent{color:#000!important}',
      'p.quote::before{content:"x; color:#000; y";color:#222}',
      'div.card{background-color:#000;border-color:#000;text-decoration-color:#000;color:#000000}',
      'svg{color:#000000}',
      'p.aux svg, p.aux span{color:#000000}',
      '.any :is(p, svg){color:#000}',
      'path.tone{color:#000000}',
      '.shape-ink{color:#000}',
      '</style>',
      '<section class="docx">',
      '<p>正文</p>',
      '<p class="hard-ink">注入黑字</p>',
      '<p style="color:#111111">内联近黑文字</p>',
      '<p style="color:rgba(0,0,0,0)">隐藏文字</p>',
      '<span style="color:#c00000">红色强调文字</span>',
      '<b style="color:#400000">深红强调</b>',
      '<b style="color:#000040">深蓝强调</b>',
      '<div style="background-color:#ffffff">纯白内联底</div>',
      '<div style="background-color:rgba(255,255,255,0.5)">半透明白底</div>',
      '<b style="color:#101010!important">内联近黑重要</b>',
      '<canvas><style>.canvas-ink{color:#000}</style></canvas>',
      '<div style="background-color:#fff0f0">浅粉强调底</div>',
      '<img class="docx-img" alt="" style="filter:invert(1);mix-blend-mode:difference">',
      '<svg style="color:#000000"><style>.shape{color:#000}</style><path class="shape"></path></svg>',
      '</section></div>',
    ].join('');
  },
}));

import { RichDocxView, rewriteSheetRules } from '../src/docx-rich/view';
const appCss = readGlobalStyles();

const PATH = 'C:\\docs\\paper.docx';
import type { DocxRevisionReport } from '../src/common/ipc';

/** 注入纯黑改写后的声明值：只在暗色护眼纸面有定义的专用变量，其余纸面回落纯黑 */
const INK = 'var(--docx-ink-override, #000000)';
/** 暗色护眼下三个覆写变量在真实样式表里的定义值 */
const DARK_VARS = { '--docx-ink-override': '#d9d9d9', '--docx-dark-ink': '#d9d9d9', '--docx-light-bg': '#2b2b2b' };
const NO_VARS = { '--docx-ink-override': '', '--docx-dark-ink': '', '--docx-light-bg': '' };

function host(): HTMLElement {
  const el = document.createElement('div');
  document.body.append(el);
  return el;
}

async function mounted(revisions = false): Promise<{ view: RichDocxView; root: HTMLElement }> {
  ipc.docxOpen.mockResolvedValue({ paraCount: 1, totalChars: 2, truncated: false, revisions });
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, arrayBuffer: async () => new ArrayBuffer(8) })));
  const root = host();
  const view = new RichDocxView(root, PATH, vi.fn());
  await view.mount();
  return { view, root };
}

/** 把真实应用样式表挂进文档，在它生效期间读取（读完即摘） */
function withAppStyles<T>(read: (sheet: CSSStyleSheet) => T): T {
  const style = document.createElement('style');
  style.textContent = appCss;
  document.head.append(style);
  try {
    return read(required(style.sheet));
  } finally {
    style.remove();
  }
}
/** 应用样式表（真实 styles.css）里某选择器的声明（同名规则取最后一条胜出的） */
function appDecl(selector: string, prop: string): string {
  const rule = withAppStyles(sheet => [...sheet.cssRules]
    .filter((item): item is CSSStyleRule => item.type === CSSRule.STYLE_RULE).filter(item => item.selectorText === selector).at(-1));
  expect(rule, selector).toBeTruthy();
  return required(rule).style.getPropertyValue(prop);
}

/** 某元素上三个覆写变量的层叠取值（真实样式表生效期间读取；没有规则命中该元素时为空串）。 */
function inkVarsOn(el: Element): Record<string, string> {
  return withAppStyles(() => {
    const computed = getComputedStyle(el);
    return Object.fromEntries(Object.keys(DARK_VARS).map(name => [name, computed.getPropertyValue(name).trim()]));
  });
}

/** 声明里 `var(--x, 回退)` 的实际取值：变量在该元素上有层叠值就取它，否则回退——与浏览器计算值的规则一致
 *  （jsdom 不解析 var()，这里按同一规则求值）。 */
function resolvesTo(declaration: string, vars: Record<string, string>): string {
  const match = /^var\((--[a-z-]+),\s*(.+)\)$/.exec(declaration);
  expect(match, `声明应改写为带回退的变量：${declaration}`).toBeTruthy();
  return vars[required(required(match)[1])] || required(required(match)[2]);
}

/** 渲染结果里的注入样式表（走样式表自身的 CSSOM：产品改写的就是这份规则树） */
function injectedRules(root: HTMLElement): CSSStyleRule[] {
  const style = root.querySelector<HTMLStyleElement>('.docx-wrapper > style');
  expect(style?.sheet, '注入样式表应挂在正文里').toBeTruthy();
  return [...required(required(style).sheet).cssRules].filter((rule): rule is CSSStyleRule => rule.type === CSSRule.STYLE_RULE);
}
/** 注入样式表里某选择器的声明：[值, 优先级] */
function injected(root: HTMLElement, selector: string, prop: string): [string, string] {
  const normalize = (text: string): string => text.replace(/\s+/g, '');
  const rule = injectedRules(root).find(item => normalize(item.selectorText) === normalize(selector));
  expect(rule, selector).toBeTruthy();
  return [required(rule).style.getPropertyValue(prop), required(rule).style.getPropertyPriority(prop)];
}

afterEach(() => {
  document.body.replaceChildren();
  delete document.documentElement.dataset.tone;
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

describe('Word 纸张与修订', () => {
  it('纸张切换只改纸面类，并清掉图片滤镜', async () => {
    const { view, root } = await mounted(false);
    const pages = required(root.querySelector('.docx-rich-pages'));
    expect(pages.classList.contains('paper-theme')).toBe(true);
    view.setPaper('white');
    expect(pages.classList.contains('paper-white')).toBe(true);
    expect(pages.classList.contains('paper-theme')).toBe(false);
    view.setPaper('theme');
    expect(pages.classList.contains('paper-theme')).toBe(true);
    const img = root.querySelector('img') as HTMLImageElement;
    expect(img.style.filter).toBe('');
    expect(img.style.mixBlendMode).toBe('');
    const css = readGlobalStyles();
    for (const rule of css.split('}')) {
      const [selector, body] = rule.split('{');
      if (!selector || !body || !/docx/i.test(selector) || !/img/i.test(selector)) continue;
      expect(body).not.toMatch(/filter\s*:/);
      expect(body).not.toMatch(/mix-blend-mode\s*:/);
    }
  });

  it('无修订时不出现徽章和入口', async () => {
    const { root } = await mounted(false);
    expect(root.querySelector('.docx-rev-badge')).toBeNull();
    expect(root.querySelector('.docx-rev-open')).toBeNull();
    expect(root.querySelector('.docx-rev-drawer')).toBeNull();
    expect(ipc.docxRevisionReport).not.toHaveBeenCalled();
  });

  it('有修订时列出作者、时间和增删文本，关闭后抽屉带 closed', async () => {
    ipc.docxRevisionReport.mockResolvedValue({
      records: [
        { kind: 'ins', author: '甲', date: '2026-08-01T10:00:00Z', text: '插入一句' },
        { kind: 'del', author: '乙', date: '2026-08-02T11:00:00Z', text: '删去一句' },
      ],
      total: 2,
      truncated: false,
    });
    const { view, root } = await mounted(true);
    expect(root.querySelector('.docx-rev-badge')?.textContent).toBe('含修订记录');
    const open = root.querySelector('.docx-rev-open') as HTMLButtonElement;
    expect(open).toBeTruthy();
    await vi.waitFor(() => expect(open.textContent).toBe('查看修订明细 (2)'));
    expect(root.querySelector('.docx-rev-drawer')?.classList.contains('closed')).toBe(true);
    open.click();
    await vi.waitFor(() => expect(root.querySelector('.docx-rev-author')?.textContent).toBe('甲'));
    expect(ipc.docxRevisionReport).toHaveBeenCalledWith(PATH);
    expect(root.querySelector('.docx-rev-drawer')?.classList.contains('closed')).toBe(false);
    expect(root.querySelector('.docx-rev-date')?.textContent).toContain('2026-08-01');
    const kinds = [...root.querySelectorAll<HTMLElement>('.docx-rev-row')].map(row => (row.classList.contains('docx-rev-ins') ? 'ins' : row.classList.contains('docx-rev-del') ? 'del' : '?'));
    expect(kinds).toEqual(['ins', 'del']);
    expect(root.textContent).toContain('插入一句');
    expect(root.textContent).toContain('删除');
    expect(root.textContent).toContain('删去一句');
    expect(open.textContent).toBe('查看修订明细 (2)');
    view.toggleRevisions(false);
    expect(root.querySelector('.docx-rev-drawer')?.classList.contains('closed')).toBe(true);
    expect(root.querySelector('.docx-rich-pages p')?.textContent).toBe('正文');
  });

  it('修订报告失败时说明原因，阅读内容仍在', async () => {
    ipc.docxRevisionReport.mockRejectedValue(new Error('DOCX_REVISION_LIMIT:10000'));
    const fallback = vi.fn();
    ipc.docxOpen.mockResolvedValue({ paraCount: 1, totalChars: 2, truncated: false, revisions: true });
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, arrayBuffer: async () => new ArrayBuffer(8) })));
    const root = host();
    const view = new RichDocxView(root, PATH, fallback);
    await view.mount();
    view.toggleRevisions(true);
    await vi.waitFor(() => expect(root.querySelector('.docx-rev-error')).toBeTruthy());
    expect(root.querySelector('.docx-rev-error')?.textContent).toContain('DOCX_REVISION_LIMIT:10000');
    expect(root.querySelector('.docx-rich-pages')?.textContent).toContain('正文');
    expect(fallback).not.toHaveBeenCalled();
  });
});

describe('修订抽屉约束与暗色护眼兜底', () => {
  const css = readGlobalStyles();

  it('样式契约：覆写变量只在暗色 + 护眼纸面的规则里定义；图形规则不得用 filter / mix-blend-mode', () => {
    // 三个专用覆写变量只在暗色 + 护眼纸面的规则里定义；白纸 / 浅色护眼规则不得定义它们
    for (const line of css.split('\n').filter(l => /--docx-(dark-ink|light-bg|ink-override)\s*:/.test(l))) {
      expect(line).toContain('paper-theme');
      expect(line).toContain('[data-tone="dark"]');
    }
    // 图片零修改铁律延续：新增规则不得对 img/svg/canvas 用 filter / mix-blend-mode
    for (const rule of css.split('}')) {
      const [selector, body] = rule.split('{');
      if (!selector || !body || !/docx/i.test(selector) || !/img|svg|canvas/i.test(selector)) continue;
      expect(body).not.toMatch(/filter\s*:/);
      expect(body).not.toMatch(/mix-blend-mode\s*:/);
    }
  });

  it('修订明细的标题行、条目与增删类别有样式：抽屉用界面字号，增删配色与差异清单同一组红绿', () => {
    expect(appDecl('.docx-rev-drawer', 'font-size')).toBe('12px');
    expect(appDecl('.docx-rev-drawer header', 'position')).toBe('sticky');
    expect(appDecl('.docx-rev-row', 'border-bottom')).toContain('var(--border)');
    expect(appDecl('.docx-rev-ins .docx-rev-kind', 'color')).toBe(appDecl('.cmp-list-row.rev-ins .cmp-list-val.rev-text', 'color'));
    expect(appDecl('.docx-rev-del .docx-rev-kind', 'color')).toBe(appDecl('.cmp-list-row.rev-del .cmp-list-val.rev-text', 'color'));
  });

  it('抽屉挂在不随正文滚动的正文区域外壳里（与正文滚动容器互为兄弟）：不进入修订栏与页码条所在的区段，跳到后面的页仍在原位可关闭', async () => {
    const { view, root } = await mounted(true);
    const wrap = required(root.querySelector<HTMLElement>('.docx-rich'));
    const shell = required(wrap.querySelector<HTMLElement>('.docx-rich-body'));
    const scroll = required(wrap.querySelector<HTMLElement>('.docx-rich-scroll'));
    const drawer = required(wrap.querySelector<HTMLElement>('.docx-rev-drawer'));
    const revBar = required(wrap.querySelector<HTMLElement>('.docx-rev-bar'));
    const pageBar = required(wrap.querySelector<HTMLElement>('.docx-info'));
    // 结构：外壳是滚动容器与抽屉的共同父级；修订栏、页码条是外壳的兄弟（外壳之外的普通流）
    expect(scroll.parentElement).toBe(shell);
    expect(drawer.parentElement).toBe(shell);
    expect(scroll.contains(drawer)).toBe(false);
    expect([revBar.parentElement, pageBar.parentElement]).toEqual([wrap, wrap]);
    // 样式：抽屉绝对定位、上下贴满外壳；外壳是最近的定位祖先（滚动容器不定位，成不了抽屉的包含块）
    expect(appDecl('.docx-rich', 'display')).toBe('flex');
    expect(appDecl('.docx-rich-body', 'position')).toBe('relative');
    // 外壳在纵向弹性列里吃满修订栏与页码条之间的整段（不撑开就容不下抽屉贴满的上下沿）
    expect(appDecl('.docx-rich-body', 'flex')).toBe('1 1 0%');
    expect(appDecl('.docx-rich-scroll', 'position')).toBe('');
    expect(appDecl('.docx-rev-drawer', 'position')).toBe('absolute');
    for (const side of ['top', 'right', 'bottom']) expect(appDecl('.docx-rev-drawer', side)).toMatch(/^0(px)?$/);
    expect(appDecl('.docx-rev-drawer', 'width')).toBe('320px');
    // 几何（按上面的层叠关系推得）：纵向弹性列里，外壳占修订栏与页码条之间的整段 [r, H - p]；
    // 抽屉上下贴满外壳，与修订栏 [0, r]、页码条 [H - p, H] 的矩形不相交
    const H = 600;
    const r = 32;
    const p = 32;
    const drawerBox = { top: r, bottom: H - p };
    const intersects = (a: { top: number; bottom: number }, b: { top: number; bottom: number }): boolean =>
      a.top < b.bottom && b.top < a.bottom;
    expect(intersects(drawerBox, { top: 0, bottom: r })).toBe(false);
    expect(intersects(drawerBox, { top: H - p, bottom: H })).toBe(false);
    // 打开抽屉后跳到后面的页：正文滚动容器的滚动位置不影响外壳里的抽屉——仍在原位，可关闭
    view.toggleRevisions(true);
    expect(drawer.classList.contains('closed')).toBe(false);
    scroll.scrollTop = 4000;
    scroll.dispatchEvent(new Event('scroll'));
    expect(drawer.parentElement).toBe(shell);
    expect(drawer.classList.contains('closed')).toBe(false);
    required(drawer.querySelector<HTMLButtonElement>('.docx-rev-close')).click();
    expect(drawer.classList.contains('closed')).toBe(true);
  });

  it('注入样式只改写「属性名恰为 color 的不透明纯黑」声明：优先级保留，图形选择器与图形子树内的样式整条跳过，字符串里的 color 不是声明', async () => {
    const { root } = await mounted(false);
    expect(injected(root, 'p.hard-ink', 'color')).toEqual([INK, '']);
    expect(injected(root, 'span.soft-ink', 'color')).toEqual([INK, '']);
    // 无空格的 !important：改写后优先级不丢
    expect(injected(root, 'span.urgent', 'color')).toEqual([INK, 'important']);
    // background-color / border-color / text-decoration-color 不动，同一规则里的 color 才改
    // （纯色字面量在 CSSOM 里有两种序列化：原始十六进制或 rgb()，两种都算原样）
    const card = 'div.card';
    for (const untouched of ['background-color', 'border-color', 'text-decoration-color']) {
      expect(injected(root, card, untouched)[0]).toMatch(/^(#000(?:000)?|rgb\(0, 0, 0\))$/);
    }
    expect(injected(root, card, 'color')[0]).toBe(INK);
    // content 字符串里的 “color:” 是文档文字：字符串原样，真正的 color 声明（非纯黑）也不动
    expect(injected(root, 'p.quote::before', 'content')[0]).toBe('"x; color:#000; y"');
    expect(injected(root, 'p.quote::before', 'color')[0]).toMatch(/^(#222(?:222)?|rgb\(34, 34, 34\))$/);
    // 命中图形的选择器整条保守跳过：元素名（含 SVG 子元素）、混合选择器、函数型伪类
    for (const selector of ['svg', 'path.tone', 'p.aux svg, p.aux span', '.any :is(p, svg)']) {
      expect(injected(root, selector, 'color')[0]).toMatch(/^(#000(?:000)?|rgb\(0, 0, 0\))$/);
    }
    // 只有类名的选择器从文本上分不清会不会落到图形元素上：照常改写，由样式表在图形子树内把变量还原成原值兜底
    expect(injected(root, '.shape-ink', 'color')[0]).toBe(INK);
    // 图形子树内的 <style> 整份跳过：读样式表自身的规则树（只读 textContent 的话，规则被改写它也不会变）
    expect(root.querySelector('svg style')?.textContent).toBe('.shape{color:#000}');
    const canvasInk = root.querySelector('canvas style') as HTMLStyleElement;
    expect((required(canvasInk.sheet).cssRules[0] as CSSStyleRule).style.getPropertyValue('color')).toMatch(/^(#000(?:000)?|rgb\(0, 0, 0\))$/);
    // 内联近黑带 !important：改写成变量后优先级不丢
    const importantInk = required(root.querySelector<HTMLElement>('b[style*="important"]'));
    expect(importantInk.style.getPropertyValue('color')).toMatch(/^var\(--docx-dark-ink, /);
    expect(importantInk.style.getPropertyPriority('color')).toBe('important');
  });

  it('条件块与原生嵌套规则里的声明同样被遍历改写，优先级保留（jsdom 不展开条件块内部规则，按规则树对象验证）', () => {
    // 结构与 CSSOM 规则对象一致的最小替身（样式声明块 + 选择器 + 可选的内部规则）
    const fakeStyle = (decls: Record<string, string>, priorities: Record<string, string> = {}): CSSStyleDeclaration => {
      const names = Object.keys(decls);
      return {
        get length() { return names.length; },
        item: (i: number) => names[i] ?? '',
        getPropertyValue: (name: string) => decls[name.toLowerCase()] ?? '',
        getPropertyPriority: (name: string) => priorities[name.toLowerCase()] ?? '',
        setProperty: (name: string, value: string, priority?: string) => {
          const key = name.toLowerCase();
          if (!(key in decls)) names.push(key);
          decls[key] = value;
          if (priority) priorities[key] = priority;
        },
      } as unknown as CSSStyleDeclaration;
    };
    const inMedia = fakeStyle({ color: '#000' });
    const importantInMedia = fakeStyle({ color: '#000' }, { color: 'important' });
    const graphicInMedia = fakeStyle({ color: '#000' });
    const pathInMedia = fakeStyle({ color: '#000' });
    const coloredInMedia = fakeStyle({ color: '#123456' });
    const media = {
      cssRules: [
        { style: inMedia, selectorText: 'p.night' },
        { style: importantInMedia, selectorText: 'b.night' },
        { style: graphicInMedia, selectorText: 'svg' },
        { style: pathInMedia, selectorText: 'path' },
        { style: coloredInMedia, selectorText: 'i' },
      ],
    };
    const ownDecl = fakeStyle({ color: '#000' });
    const nestedDecl = fakeStyle({ color: 'rgb(0, 0, 0)' });
    const svgOwn = fakeStyle({ color: '#000' });
    const svgNested = fakeStyle({ color: '#000' });
    const nested = {
      style: ownDecl, selectorText: 'blockquote',
      cssRules: [{ style: nestedDecl, selectorText: 'blockquote em' }],
    };
    const svgBlock = { style: svgOwn, selectorText: 'svg', cssRules: [{ style: svgNested, selectorText: '& .shape' }] };
    const rules = [media, nested, svgBlock] as unknown as CSSRuleList;
    expect(rewriteSheetRules(rules)).toBe(true);
    expect(inMedia.getPropertyValue('color')).toBe(INK);
    expect([importantInMedia.getPropertyValue('color'), importantInMedia.getPropertyPriority('color')]).toEqual([INK, 'important']);
    expect(graphicInMedia.getPropertyValue('color')).toBe('#000');
    expect(coloredInMedia.getPropertyValue('color')).toBe('#123456');
    expect([ownDecl.getPropertyValue('color'), nestedDecl.getPropertyValue('color')]).toEqual([INK, INK]);
    expect(pathInMedia.getPropertyValue('color'), 'SVG 子元素名同样命中图形').toBe('#000');
    // 父选择器命中图形时，连同它嵌套的子规则一起跳过（子规则必然也落在图形里）
    expect([svgOwn.getPropertyValue('color'), svgNested.getPropertyValue('color')]).toEqual(['#000', '#000']);
  });

  it('暗色护眼纸面：注入黑字与内联近黑经专用变量提亮（变量取自真实样式表的层叠值）；半透明色、彩色强调与图形原样；切回白纸回落原值', async () => {
    const { view, root } = await mounted(false);
    const section = required(root.querySelector<HTMLElement>('section.docx'));
    // 内联声明已被改写成变量（原值只在回退里）：按打标属性取元素
    const darkInk = required(root.querySelector<HTMLElement>('[data-docx-dark-ink="1"]'));
    const lightBg = required(root.querySelector<HTMLElement>('[data-docx-light-bg="1"]'));
    expect(darkInk.dataset.docxDarkInk).toBe('1');
    expect(lightBg.dataset.docxLightBg).toBe('1');

    // 暗色主题 + 护眼纸面（随主题）：三个覆写变量在真实样式表的纸面容器上有定义，各声明取到提亮后的值
    document.documentElement.dataset.tone = 'dark';
    expect(inkVarsOn(section)).toEqual(DARK_VARS);
    expect(resolvesTo(injected(root, 'p.hard-ink', 'color')[0], DARK_VARS)).toBe('#d9d9d9');
    expect(resolvesTo(darkInk.style.color, DARK_VARS)).toBe('#d9d9d9');
    expect(resolvesTo(lightBg.style.backgroundColor, DARK_VARS)).toBe('#2b2b2b');

    // 半透明与全透明色不是「不透明中性色」：隐藏文字与半透明白底原样保留（改了会显形 / 变实底）
    for (const [selector, prop] of [
      ['p[style*="rgba(0,0,0,0)"]', 'color'],
      ['div[style*="rgba(255,255,255,0.5)"]', 'background-color'],
    ] as const) {
      const el = root.querySelector<HTMLElement>(selector);
      expect(el, selector).toBeTruthy();
      expect(required(el).dataset.docxDarkInk ?? required(el).dataset.docxLightBg).toBeUndefined();
      expect(required(el).style.getPropertyValue(prop)).not.toContain('var(');
    }
    // 彩色强调（亮红、深红、深蓝、浅粉）不打标、内联声明原样保留
    for (const [selector, styleDecl] of [
      ['span[style*="#c00000"]', 'color'],
      ['b[style*="#400000"]', 'color'],
      ['b[style*="#000040"]', 'color'],
      ['div[style*="#fff0f0"]', 'background-color'],
    ] as const) {
      const el = root.querySelector<HTMLElement>(selector);
      expect(el, selector).toBeTruthy();
      expect(required(el).getAttribute('data-docx-dark-ink')).toBeNull();
      expect(required(el).getAttribute('data-docx-light-bg')).toBeNull();
      expect(required(el).style.getPropertyValue(styleDecl)).toMatch(/^(#[0-9a-f]{6}|rgb\(\d+(?:, \d+){2})\)$/i);
    }
    // 图片与矢量图形零修改：不打标、滤镜被清掉、内联黑字原样
    const img = root.querySelector('img') as HTMLImageElement;
    expect(img.getAttribute('data-docx-dark-ink')).toBeNull();
    expect(img.getAttribute('data-docx-light-bg')).toBeNull();
    expect(img.style.filter).toBe('');
    const svg = required(root.querySelector('section.docx > svg'));
    expect(svg.getAttribute('data-docx-dark-ink')).toBeNull();
    expect(svg.getAttribute('style'), '矢量图形的内联黑字原样').toBe('color:#000000');
    // 图形子树内改写变量还原成原值：类 / 属性选择器分不清会不会落到图形元素上，由样式表在图形里兜底
    expect(inkVarsOn(svg)['--docx-ink-override']).toBe('#000000');
    expect(inkVarsOn(required(svg.querySelector('path')))['--docx-ink-override']).toBe('#000000');

    // 切回原样白纸：护眼类摘除、变量失配，各声明回落到改写时保留的原值
    view.setPaper('white');
    const pages = required(root.querySelector('.docx-rich-pages'));
    expect(pages.classList.contains('paper-white')).toBe(true);
    expect(pages.classList.contains('paper-theme')).toBe(false);
    expect(inkVarsOn(section)).toEqual(NO_VARS);
    expect(resolvesTo(injected(root, 'p.hard-ink', 'color')[0], NO_VARS)).toBe('#000000');
    expect(resolvesTo(darkInk.style.color, NO_VARS)).toBe('rgb(17, 17, 17)');
    expect(resolvesTo(lightBg.style.backgroundColor, NO_VARS)).toBe('rgb(255, 255, 255)');
    // 暗色护眼恢复：同一个声明重新取到提亮后的值
    view.setPaper('theme');
    expect(pages.classList.contains('paper-theme')).toBe(true);
    expect(resolvesTo(injected(root, 'p.hard-ink', 'color')[0], inkVarsOn(section))).toBe('#d9d9d9');
  });
});
