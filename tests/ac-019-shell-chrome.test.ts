// @vitest-environment jsdom
// 010 US3 T032：窗口头部双布局经「实际头部 DOM」的契约（spec FR-008 / FR-009 / SC-002；contracts/workbench.md「顶部与侧栏」）。
// 同时补上 007 T059 的结构回归：一体化标题菜单栏（独立菜单行消失）、品牌与文件名内层不接收指针事件、
// 窗口控件与分隔条提示取自 i18n 并随语言切换更新、「视图 → 外观」为二级菜单。
// 三段：① index.html 的真实骨架 × 真实构建器（initTitlebar / applyHeaderLayout / buildMenubar）；
//      ② 壳层启动夹具（首次绘制、两个偏好入口、快速连切、保存失败反馈、焦点与选区）；
//      ③ 设置写入的串行落盘（ipc）。
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { shell, startShell, settle, tabNames } from './shell-behavior-harness';
import { settingsLoad, settingsSave } from '../src/common/ipc';
import { dict, setLang, t, tf } from '../src/common/i18n';
import type { MenuDef } from '../src/shell/menubar-toolbar';
import type { TitlebarState } from '../src/shell/titlebar';

const read = (rel: string): string => readFileSync(path.resolve(rel), 'utf8');
const INDEX_HTML = read('index.html');
const HTML_TAG = /<html\b[^>]*>/.exec(INDEX_HTML)![0]!;
/** index.html 的 body（不含入口脚本）：直接装载真实骨架，不另造一份结构 */
const INDEX_BODY = /<body\b[^>]*>([\s\S]*?)<script\b/.exec(INDEX_HTML)![1]!;
const REFINEMENT_CSS = read('src/shell/workbench-refinement.css');
const BASE_CSS = read('src/styles.css');
const LAYOUT_ATTR = 'data-header-layout';
const DRAG_ATTR = 'data-tauri-drag-region';
const root = (): HTMLElement => document.documentElement;
const layout = (): string | null => root().getAttribute(LAYOUT_ATTR);
/** styles.css 的单条规则正文（如 .titlebar-text{...}） */
const baseRule = (selector: string): string => new RegExp('\\' + selector + '\\{([^}]*)\\}').exec(BASE_CSS)![1]!;
const rect = (top: number, bottom: number, left = 12, right = 60): DOMRect =>
  ({ top, bottom, left, right, width: right - left, height: bottom - top, x: left, y: top, toJSON() {} }) as DOMRect;
afterEach(() => {
  document.body.replaceChildren();
  root().removeAttribute(LAYOUT_ATTR);
  localStorage.clear();
  setLang('zh-CN');
  shell.invoke.mockImplementation(async () => null);
  // 标题栏把刷新钩子挂在 window 上：清掉，免得下一个用例切换布局时调到上一个用例的闭包
  delete (window as unknown as { __ZiEditTitleRefresh?: unknown }).__ZiEditTitleRefresh;
  delete (window as unknown as { __ZiEditChromeTitles?: unknown }).__ZiEditChromeTitles;
  document.title = '';
});

// ───────── ① 真实骨架 × 真实构建器 ─────────
describe('头部骨架：一套菜单、标题与窗口控件，两种排布', () => {
  let chrome: typeof import('../src/shell/chrome');
  let ctl: ReturnType<typeof chrome.buildMenubar> | null = null;
  const mount = (): HTMLElement => {
    document.body.innerHTML = INDEX_BODY;
    root().setAttribute(LAYOUT_ATTR, new RegExp(LAYOUT_ATTR + '="([^"]*)"').exec(HTML_TAG)![1]!);
    return document.getElementById('menubar')!;
  };
  beforeAll(async () => { chrome = await vi.importActual<typeof import('../src/shell/chrome')>('../src/shell/chrome'); });
  afterEach(() => { ctl?.dispose(); ctl = null; });

  it('index.html：<html> 静态默认 compact；菜单栏挂在标题栏内、独立菜单行消失；依次为 品牌 / 菜单栏 / 标题 / 窗口控制，工具栏紧随其后', () => {
    expect(HTML_TAG).toMatch(/data-header-layout="compact"/);
    expect(INDEX_BODY).not.toMatch(/class="menubar"/);
    const menubar = mount();
    const bar = menubar.parentElement!;
    expect(bar.classList.contains('titlebar')).toBe(true);
    expect([...bar.children].map(el => el.id || el.className)).toEqual(['titlebar-icon', 'menubar', 'titleText', 'win-controls']);
    expect(bar.nextElementSibling?.id).toBe('toolbar');
    // 三件头各只有一份：两种布局共用，不建第二份
    expect(document.querySelectorAll('#menubar, #titleText, .win-controls')).toHaveLength(3);
    expect([...bar.querySelectorAll('.win-ctrl')].map(b => b.id)).toEqual(['winMin', 'winMax', 'winClose']);
    expect(baseRule('.titlebar')).toMatch(/height:32px/);
  });

  it('拖动区只在标题栏空白：标题栏 / 品牌 / 标题 / （紧凑下的）菜单栏容器带拖拽属性；菜单项与窗口按钮不带，内层不接收指针事件', () => {
    const menubar = mount();
    const bar = menubar.parentElement!;
    for (const el of [bar, bar.querySelector('.titlebar-icon')!, document.getElementById('titleText')!]) {
      expect(el.hasAttribute(DRAG_ATTR), el.className || el.id).toBe(true);
    }
    expect(menubar.hasAttribute(DRAG_ATTR)).toBe(true); // 静态默认即紧凑
    ctl = chrome.buildMenubar(menubar, MENUS, new chrome.ActionRegistry());
    for (const el of menubar.querySelectorAll('.menu-item')) expect(el.hasAttribute(DRAG_ATTR)).toBe(false);
    for (const el of bar.querySelectorAll('.win-ctrl')) expect(el.hasAttribute(DRAG_ATTR)).toBe(false);
    expect(BASE_CSS).toContain('.titlebar-icon *, .titlebar-text *{pointer-events:none}');
  });

  it('规范读取：缺字段 / 非法值取 compact，只有 classic 是经典', () => {
    expect(chrome.normalizeHeaderLayout(undefined)).toBe('compact');
    expect(chrome.normalizeHeaderLayout(null)).toBe('compact');
    expect(chrome.normalizeHeaderLayout('compact')).toBe('compact');
    expect(chrome.normalizeHeaderLayout('classic')).toBe('classic');
    for (const bad of ['dense', '', 'CLASSIC', 1, true, {}]) expect(chrome.normalizeHeaderLayout(bad)).toBe('compact');
  });

  it('默认排列：无属性 / 非法值 → 根节点 compact，菜单栏留在标题栏行内并可拖动空白', () => {
    const menubar = mount();
    root().removeAttribute(LAYOUT_ATTR);
    expect(chrome.applyHeaderLayout(undefined)).toBe('compact');
    expect(layout()).toBe('compact');
    expect(menubar.hasAttribute(DRAG_ATTR)).toBe(true);
    expect(menubar.parentElement!.classList.contains('titlebar')).toBe(true);
    expect(chrome.applyHeaderLayout('dense')).toBe('compact');
    expect(layout()).toBe('compact');
  });

  it('经典排列：根节点切到 classic，同一批节点原地换排布（不重建菜单 / 标题 / 窗口控件），菜单行摘掉拖拽属性', () => {
    const menubar = mount();
    ctl = chrome.buildMenubar(menubar, MENUS, new chrome.ActionRegistry());
    const items = [...menubar.children];
    const title = document.getElementById('titleText')!;
    const controls = document.querySelector<HTMLElement>('.win-controls')!;
    const buttons = [...controls.children];
    chrome.applyHeaderLayout('classic');
    expect(layout()).toBe('classic');
    expect(document.getElementById('menubar')).toBe(menubar);
    expect([...menubar.children]).toEqual(items);
    expect(document.getElementById('titleText')).toBe(title);
    expect(document.querySelector('.win-controls')).toBe(controls);
    expect([...controls.children]).toEqual(buttons);
    expect(menubar.hasAttribute(DRAG_ATTR)).toBe(false);
    for (const el of [menubar.parentElement!, menubar.parentElement!.querySelector('.titlebar-icon')!, title]) {
      expect(el.hasAttribute(DRAG_ATTR)).toBe(true);
    }
    // 切回紧凑：属性原样恢复
    chrome.applyHeaderLayout('compact');
    expect(menubar.hasAttribute(DRAG_ATTR)).toBe(true);
  });

  it('经典三行由样式切换：标题栏变两行网格（品牌 | 标题 | 窗口控制，菜单栏通栏），标题列可缩到 0；紧凑不另加规则', () => {
    const block = /html\[data-header-layout=['"]classic['"]\]\s+\.titlebar\s*\{([^}]*)\}/.exec(REFINEMENT_CSS)?.[1];
    expect(block, '缺少经典布局的 .titlebar 规则').toBeTruthy();
    expect(block).toMatch(/display:\s*grid/);
    expect(block).toMatch(/grid-template-columns:\s*auto minmax\(0,\s*1fr\) auto/);
    expect(block).toMatch(/grid-template-rows:\s*32px 32px/);
    expect(block).toMatch(/grid-template-areas:\s*['"]icon title controls['"]\s*['"]menus menus menus['"]/);
    for (const [selector, area] of [['.titlebar-icon', 'icon'], ['.titlebar-text', 'title'], ['.win-controls', 'controls'], ['.titlebar-menus', 'menus']] as const) {
      const rule = new RegExp('html\\[data-header-layout=[\'"]classic[\'"]\\]\\s+' + selector + '\\s*\\{([^}]*)\\}').exec(REFINEMENT_CSS)?.[1];
      expect(rule, `缺少 ${selector} 的经典布局规则`).toMatch(new RegExp('grid-area:\\s*' + area + '\\b'));
    }
    // 经典规则全部以 classic 为前缀：紧凑布局沿用 styles.css 的既有排布
    const scoped = REFINEMENT_CSS.match(/data-header-layout=['"]([a-z]+)['"]/g) ?? [];
    expect(scoped.length).toBeGreaterThan(0);
    expect(scoped.every(s => s.includes('classic'))).toBe(true);
  });

  it('窄窗优先省略标题：菜单栏与窗口控制不收缩，标题弹性、可缩到 0 且超长省略（两种布局同一口径）', () => {
    expect(baseRule('.titlebar-menus')).toMatch(/flex-shrink:0/);
    expect(baseRule('.win-controls')).toMatch(/flex-shrink:0/);
    const text = baseRule('.titlebar-text');
    expect(text).toMatch(/flex:1;min-width:0/);
    expect(text).toMatch(/overflow:hidden;text-overflow:ellipsis/);
    expect(REFINEMENT_CSS).toMatch(/grid-template-columns:\s*auto minmax\(0,\s*1fr\) auto/);
  });

  const state = (displayName: string | null, dirty = false, fullPath: string | null = null): TitlebarState => ({ displayName, dirty, fullPath });
  const titleText = (): string => document.getElementById('titleText')!.textContent ?? '';
  const titleParts = (): { brand: string | null; doc: string | null } => {
    const title = document.getElementById('titleText')!;
    return { brand: title.querySelector(':scope > b')?.textContent ?? null, doc: title.querySelector('.titlebar-doc')?.textContent ?? null };
  };
  const classicRule = (selector: string): string => new RegExp('html\\[data-header-layout=[\'"]classic[\'"]\\]\\s+' + selector + '\\s*\\{([^}]*)\\}').exec(REFINEMENT_CSS)![1]!;

  it('经典布局：品牌名紧随图标、文档名在后（ZiEdit — 文档名），标题左对齐', () => {
    mount();
    chrome.applyHeaderLayout('classic');
    chrome.initTitlebar(() => state('笔记.md'));
    expect(titleParts()).toEqual({ brand: 'ZiEdit', doc: '笔记.md' });
    expect(titleText()).toBe('ZiEdit — 笔记.md');
    expect(classicRule('.titlebar-text')).toMatch(/text-align:\s*left/);
  });

  it('紧凑布局：拖拽区不显示任何文字（文档名与品牌名都不显示，文件名由标签栏承载）', () => {
    mount();
    chrome.initTitlebar(() => state('笔记.md'));
    expect(titleParts()).toEqual({ brand: null, doc: null });
    expect(titleText()).toBe('');
    expect(baseRule('.titlebar-text')).toMatch(/text-align:\s*center/);
    // 拖拽属性只在容器上；标题内层不接收指针事件（双击最大化照常落到容器）
    const title = document.getElementById('titleText')!;
    expect(title.hasAttribute(DRAG_ATTR)).toBe(true);
    expect([...title.querySelectorAll('*')].some(el => el.hasAttribute(DRAG_ATTR))).toBe(false);
  });

  it('切换布局：同一份标题数据按新语序原地重排（节点仍是同一个）；系统标题不随布局变化', () => {
    mount();
    const title = document.getElementById('titleText')!;
    chrome.initTitlebar(() => state('a.md', true, 'C:\\docs\\a.md'));
    expect(titleText()).toBe('');
    chrome.applyHeaderLayout('classic');
    expect(titleText()).toBe('ZiEdit — ● a.md');
    chrome.applyHeaderLayout('compact');
    expect(titleText()).toBe('');
    expect(document.getElementById('titleText')).toBe(title);
    expect(document.title).toBe('ZiEdit — ● a.md');
  });

  it('空状态：紧凑布局留空，经典布局只显示 ZiEdit；系统标题还原为应用名，悬停提示为空', () => {
    mount();
    chrome.initTitlebar(() => state(null));
    for (const mode of ['compact', 'classic']) {
      chrome.applyHeaderLayout(mode);
      expect(titleParts(), mode).toEqual({ brand: mode === 'classic' ? 'ZiEdit' : null, doc: null });
      expect(document.getElementById('titleText')!.title).toBe('');
    }
    expect(document.title).toBe('ZiEdit');
  });

  it('文件名按纯文本字面量显示：&amp;、&#60;、<tag>、<script> 不被当成实体或标签', () => {
    const name = 'a&amp;b &#60; <tag> <script>x</script>.md';
    mount();
    let current = state(name, false, `C:\\docs\\${name}`);
    chrome.initTitlebar(() => current);
    const title = document.getElementById('titleText')!;
    // 紧凑布局不展示文档名，也不把完整路径作悬停提示
    expect(titleText()).toBe('');
    expect(title.title).toBe('');
    chrome.applyHeaderLayout('classic');
    expect(titleText()).toBe(`ZiEdit — ${name}`);
    expect(title.querySelectorAll('tag, script')).toHaveLength(0);
    expect(title.title).toBe(`C:\\docs\\${name}`);
    current = state('草稿'); // 伪标签：没有磁盘路径，悬停提示清空
    chrome.refreshTitlebar();
    expect(title.title).toBe('');
  });

  it('未保存圆点：紧凑布局不在顶栏出现，经典布局前置在文档名前；系统标题始终带脏标记', () => {
    mount();
    let current = state('a.md', true);
    chrome.initTitlebar(() => current);
    expect(titleText()).toBe('');
    expect(document.querySelector('#titleText .titlebar-dot')).toBeNull();
    expect(document.title).toBe('ZiEdit — ● a.md');
    chrome.applyHeaderLayout('classic');
    expect(titleText()).toBe('ZiEdit — ● a.md');
    expect(document.querySelector('#titleText .titlebar-dot')!.textContent).toBe('●');
    current = state('a.md');
    chrome.refreshTitlebar();
    expect(titleText()).toBe('ZiEdit — a.md');
    expect(document.querySelector('#titleText .titlebar-dot')).toBeNull();
    expect(document.title).toBe('ZiEdit — a.md');
  });

  it('纯 Web 环境：以页面初始标题为基准（Tauri 环境的原生窗口同步见 ac-019-titlebar-native）', () => {
    mount();
    document.title = 'ZiEdit Dev';
    chrome.initTitlebar(() => state('a.md'));
    expect(document.title).toBe('ZiEdit Dev — a.md');
  });

  it('窗口控制贴齐右上角：标题栏右内边距为 0、经典布局整体无内边距；关闭键是最右一个节点（两种布局共用同一批节点，切换零位移）', () => {
    expect(baseRule('.titlebar')).toMatch(/padding:0 0 0 12px/);
    expect(classicRule('.titlebar')).toMatch(/padding:\s*0\s*;/);
    mount();
    const controls = document.querySelector<HTMLElement>('.win-controls')!;
    expect(controls.parentElement!.lastElementChild).toBe(controls);
    expect([...controls.children].map(el => el.id)).toEqual(['winMin', 'winMax', 'winClose']);
    const before = controls.children[0]!.getBoundingClientRect(); // jsdom 无排版：锁住的是「同一批节点 + 右缘无内边距」这两个几何前提
    chrome.applyHeaderLayout('classic');
    expect(document.querySelector('.win-controls')).toBe(controls);
    expect(controls.children[0]!.getBoundingClientRect()).toEqual(before);
  });

  it('窗口三键：type=button，无障碍名称与提示同源，并随语言切换更新', () => {
    mount();
    chrome.initTitlebar(() => state(null));
    const buttons = [...document.querySelectorAll<HTMLButtonElement>('.win-ctrl')];
    expect(buttons.map(b => [b.id, b.type])).toEqual([['winMin', 'button'], ['winMax', 'button'], ['winClose', 'button']]);
    const labels = (): string[] => buttons.map(b => `${b.title}|${b.getAttribute('aria-label')}`);
    expect(labels()).toEqual([t('win.min'), t('win.max'), t('win.close')].map(text => `${text}|${text}`));
    setLang('en-US');
    chrome.refreshTitlebar();
    expect(labels()).toEqual(['Minimize|Minimize', 'Maximize|Maximize', 'Close|Close']);
  });

  it('窗口控件与分隔条的提示取自 i18n，并随语言切换更新（007 T059 回归）', () => {
    mount();
    chrome.initTitlebar(() => state(null));
    const of = (id: string): string | null => document.getElementById(id)!.getAttribute('title');
    expect([of('winMin'), of('winMax'), of('winClose'), of('sbResize')]).toEqual([t('win.min'), t('win.max'), t('win.close'), t('win.dragResize')]);
    setLang('en-US');
    chrome.refreshTitlebar();
    expect([of('winMin'), of('winMax'), of('winClose'), of('sbResize')]).toEqual([dict('en-US')['win.min'], 'Maximize', 'Close', dict('en-US')['win.dragResize']]);
  });

  it('首次绘制早于设置读取：initTitlebar 先按上次应用的布局落根节点，没有记录时取 compact', () => {
    mount();
    chrome.initTitlebar(() => state(null));
    expect(layout()).toBe('compact');
    chrome.applyHeaderLayout('classic');
    root().setAttribute(LAYOUT_ATTR, 'compact'); // 模拟静态首帧
    document.body.innerHTML = INDEX_BODY;
    chrome.initTitlebar(() => state(null));
    expect(layout()).toBe('classic');
  });

  it('菜单弹层：两种布局下都紧贴菜单项下沿、左对齐，子菜单向右展开', () => {
    const menubar = mount();
    ctl = chrome.buildMenubar(menubar, MENUS, new chrome.ActionRegistry());
    const view = menubar.children[3] as HTMLElement;
    const dropdown = view.querySelector<HTMLElement>(':scope > .menu-dropdown')!;
    // 紧凑：菜单在首行（0–32）
    view.getBoundingClientRect = () => rect(0, 32);
    view.click();
    expect(view.getAttribute('aria-expanded')).toBe('true');
    expect(dropdown.style.position).toBe('fixed');
    expect(dropdown.style.top).toBe('35px');
    expect(dropdown.style.left).toBe('12px');
    const appearance = dropdown.querySelector<HTMLElement>('.menu-action.has-sub')!;
    appearance.getBoundingClientRect = () => rect(70, 98, 16, 248);
    appearance.dispatchEvent(new MouseEvent('mouseenter'));
    expect(appearance.querySelector<HTMLElement>(':scope > .menu-dropdown.sub')!.style.left).toBe('244px');
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(view.getAttribute('aria-expanded')).toBe('false');
    // 经典：菜单在第二行（32–64）
    chrome.applyHeaderLayout('classic');
    view.getBoundingClientRect = () => rect(32, 64);
    view.click();
    expect(dropdown.style.top).toBe('67px');
    expect(dropdown.style.left).toBe('12px');
  });

  it('助记键：六个主菜单标注 Alt+F/E/S/V/T/H，两种布局、两种语言下都是同一批节点', () => {
    const menubar = mount();
    ctl = chrome.buildMenubar(menubar, MENUS, new chrome.ActionRegistry());
    const expectMnemonics = (): void => {
      const items = [...menubar.querySelectorAll<HTMLElement>('.menu-item')];
      expect(items.map(el => el.getAttribute('aria-keyshortcuts'))).toEqual(['Alt+F', 'Alt+E', 'Alt+S', 'Alt+V', 'Alt+T', 'Alt+H']);
      expect(items.map(el => el.title)).toEqual(items.map(el => el.getAttribute('aria-keyshortcuts')));
      expect(items[3]!.getAttribute('aria-label')).toBe(t('menu.viewF'));
    };
    expectMnemonics();
    chrome.applyHeaderLayout('classic');
    expectMnemonics();
    setLang('en-US'); // 英文标签不带括号助记符，仍须回退到固定助记键
    ctl.dispose();
    menubar.innerHTML = ''; // 与语言切换时的 mountChrome 同口径：就地重建，节点是同一批标签
    ctl = chrome.buildMenubar(menubar, MENUS, new chrome.ActionRegistry());
    expect(layout()).toBe('classic'); // 重建菜单栏（语言切换）不动布局
    expectMnemonics();
  });
});

// ───────── ② 壳层启动：首次绘制与两个偏好入口 ─────────
describe('壳层：首次绘制、「视图 → 外观」与设置面板两个入口', () => {
  beforeEach(async () => {
    shell.realMenubar = true;
    shell.realToolbar = false;
    vi.mocked(settingsLoad).mockResolvedValue({});
    await startShell();
  });

  const openMenubarMenu = (label: string): HTMLElement => {
    const item = [...document.querySelectorAll<HTMLElement>('#menubar .menu-item')].find(el => el.getAttribute('aria-label') === label);
    expect(item, `菜单栏缺少「${label}」`).toBeTruthy();
    item!.click();
    return item!;
  };
  const menubarSub = (item: HTMLElement, label: string): HTMLElement => {
    const parent = [...item.querySelectorAll<HTMLElement>('.menu-action.has-sub')].find(el => el.querySelector('.ma-label')?.textContent === label);
    expect(parent, `菜单缺少子菜单「${label}」`).toBeTruthy();
    parent!.dispatchEvent(new MouseEvent('mouseenter'));
    return parent!.querySelector<HTMLElement>(':scope > .menu-dropdown.sub')!;
  };
  const control = (sub: HTMLElement, id: string): HTMLElement => {
    const el = sub.querySelector<HTMLElement>(`.menu-action[data-action="${id}"]`);
    expect(el, `子菜单缺少控件「${id}」`).toBeTruthy();
    return el!;
  };
  const openAppearance = (): HTMLElement => menubarSub(openMenubarMenu(t('menu.viewF')), t('menu.appearance'));
  const checkStates = (): (string | null)[] => {
    const sub = openAppearance();
    return [control(sub, 'view.headerLayoutCompact'), control(sub, 'view.headerLayoutClassic')].map(el => el.getAttribute('aria-checked'));
  };
  const savedLayouts = (): unknown[] => vi.mocked(settingsSave).mock.calls.map(call => (call[0] as Record<string, unknown>).headerLayout);
  /** 夹具的文件树替身缺少 setShowAllFiles（真实 FileTree 有）；设置面板的保存回调会经过它，补上空实现。 */
  const settingsMask = (): HTMLElement => {
    if (shell.tree && typeof shell.tree.setShowAllFiles !== 'function') shell.tree.setShowAllFiles = async () => {};
    return document.querySelector<HTMLElement>('.settings-mask')!;
  };
  const saveSettings = (): void => {
    const mask = settingsMask();
    mask.querySelector<HTMLButtonElement>('button[type=submit]')!.click();
  };

  it.each([
    ['首次启动（缺字段）', 'compact', {}],
    ['已保存经典', 'classic', { headerLayout: 'classic' }],
    ['非法字符串', 'compact', { headerLayout: 'dense' }],
    ['非法类型', 'compact', { headerLayout: 1 }],
    ['空值', 'compact', { headerLayout: null }],
  ])('首次绘制：%s → 根节点 %s', async (_label, expected, loaded) => {
    vi.mocked(settingsLoad).mockResolvedValue(loaded as never);
    await startShell();
    expect(layout()).toBe(expected);
    expect(shell.getSettings().headerLayout).toBe(expected);
  });

  it('「视图 → 外观」：两项单选随设置打勾；选经典后立即切换、菜单节点原地不动，并连同其余设置字段写盘', async () => {
    vi.mocked(settingsLoad).mockResolvedValue({ theme: 'black', fontSize: 13, cmpLayout: 'unified' } as never);
    await startShell();
    const menubar = document.getElementById('menubar')!;
    const items = [...menubar.children];
    expect(checkStates()).toEqual(['true', 'false']);
    expect(layout()).toBe('compact');
    const sub = openAppearance();
    expect(control(sub, 'view.headerLayoutCompact').getAttribute('role')).toBe('menuitemcheckbox');
    control(sub, 'view.headerLayoutClassic').click();
    expect(layout()).toBe('classic');
    expect(shell.getSettings().headerLayout).toBe('classic');
    expect([...menubar.children]).toEqual(items); // 不重建菜单栏
    expect(savedLayouts().at(-1)).toBe('classic');
    expect(vi.mocked(settingsSave).mock.calls.at(-1)![0]).toMatchObject({ theme: 'black', fontSize: 13, cmpLayout: 'unified' });
    expect(checkStates()).toEqual(['false', 'true']);
  });

  it('外观子菜单仍是二级：主题之后是两项头部布局，再接字号与字体，无三级级联；四行同构、行间无分隔线', async () => {
    const { buildMenus } = await import('../src/shell/app');
    const viewMenu = buildMenus(() => []).find(m => m.label === 'menu.viewF')!;
    const appearance = viewMenu.entries().find(e => e.label === 'menu.appearance')!;
    expect(appearance.children!().map(c => c.action)).toEqual([
      'view.theme',
      'view.headerLayoutCompact', 'view.headerLayoutClassic',
      'view.zoomIn', 'view.zoomOut', 'view.zoomReset',
      'tools.importFont', 'tools.fontReset',
    ]);
    expect(appearance.children!().some(c => c.children)).toBe(false);
  });

  it('「视图 → 外观」同类动作并成一行：主题 / 标题栏 / 字号 / 字体四组（标签列对齐），字号不再平铺三行', async () => {
    const sub = openAppearance();
    const groups = [...sub.querySelectorAll<HTMLElement>('.menu-group')];
    expect(groups.map(g => g.querySelector('.ma-group-label')?.textContent)).toEqual([
      t('menu.groupTheme'), t('menu.groupTitleBar'), t('menu.groupFontSize'), t('menu.groupFont'),
    ]);
    expect(groups[0]!.querySelector<HTMLElement>('.menu-action')?.dataset.action).toBe('view.theme');
    expect([...groups[2]!.querySelectorAll<HTMLElement>('.menu-action')].map(el => el.dataset.action))
      .toEqual(['view.zoomOut', 'view.zoomReset', 'view.zoomIn']);
    // 四项都只在组行里（主题也是「组名 + 更换按钮」的一行），标签列与另外三行对齐
    expect([...sub.children].filter(el => el.classList.contains('menu-action'))).toHaveLength(0);
    expect(sub.querySelectorAll('.menu-sep')).toHaveLength(0);
    for (const id of ['view.zoomIn', 'view.zoomOut', 'view.zoomReset']) {
      expect(sub.querySelectorAll(`[data-action="${id}"]`)).toHaveLength(1);
      expect(sub.querySelector(`.menu-group [data-action="${id}"]`)).toBeTruthy();
    }
    // 组内控件不显示快捷键列；出厂字号下重置置灰
    expect(sub.querySelectorAll('.menu-group .ma-shortcut')).toHaveLength(0);
    expect(control(groups[2]!, 'view.zoomReset').getAttribute('aria-disabled')).toBe('true');
  });

  it('设置面板：下拉框读同一份设置，保存后立即生效并写盘；两个入口来回切换读数一致', async () => {
    shell.runAction('tools.settings');
    const mask = settingsMask();
    const select = mask.querySelector<HTMLSelectElement>('select[name="headerLayout"]')!;
    expect(select.value).toBe('compact');
    expect([...select.options].map(o => [o.value, o.textContent])).toEqual([['compact', t('act.headerLayoutCompact')], ['classic', t('act.headerLayoutClassic')]]);
    expect(select.labels?.[0]?.textContent).toBe(t('set.headerLayout'));
    select.value = 'classic';
    saveSettings();
    expect(layout()).toBe('classic');
    expect(mask.isConnected).toBe(false);
    expect(shell.getSettings().headerLayout).toBe('classic');
    expect(savedLayouts().at(-1)).toBe('classic');
    // 回到菜单入口切回紧凑，再打开设置面板：读数跟着同一份设置走
    control(openAppearance(), 'view.headerLayoutCompact').click();
    expect(layout()).toBe('compact');
    shell.runAction('tools.settings');
    expect(document.querySelector<HTMLSelectElement>('select[name="headerLayout"]')!.value).toBe('compact');
  });

  it('快速连切：三次选择按序写盘，以最后一次为准', async () => {
    shell.runAction('view.headerLayoutClassic');
    shell.runAction('view.headerLayoutCompact');
    shell.runAction('view.headerLayoutClassic');
    expect(layout()).toBe('classic');
    expect(shell.getSettings().headerLayout).toBe('classic');
    expect(savedLayouts()).toEqual(['classic', 'compact', 'classic']);
    expect(checkStates()).toEqual(['false', 'true']);
    // 点已选中项：不重复写盘
    const before = savedLayouts().length;
    shell.runAction('view.headerLayoutClassic');
    expect(savedLayouts()).toHaveLength(before);
  });

  it('保存失败显式提示：界面已切换、内存设置已更新，状态栏给出带错误码的提示；之后的保存不受影响', async () => {
    vi.mocked(settingsSave).mockRejectedValueOnce(new Error('EACCES'));
    shell.runAction('view.headerLayoutClassic');
    await settle();
    expect(layout()).toBe('classic');
    expect(shell.getSettings().headerLayout).toBe('classic');
    expect(shell.flash).toHaveBeenCalledWith(tf('err.settingsSaveFail', 'EACCES'));
    expect(tf('err.settingsSaveFail', 'EACCES')).toMatch(/^\[E1011\] /);
    shell.runAction('view.headerLayoutCompact');
    await settle();
    expect(layout()).toBe('compact');
  });

  it('焦点：焦点在编辑区时切换维持选区；从菜单发起则依关闭菜单逻辑归还焦点，设置面板关闭后同样归还', () => {
    const cm = document.createElement('div');
    cm.className = 'cm-content';
    cm.setAttribute('contenteditable', 'true');
    cm.tabIndex = 0;
    cm.textContent = 'hello world';
    const editor = document.createElement('div');
    editor.className = 'cm-editor';
    editor.appendChild(cm);
    const viewarea = document.getElementById('viewarea')!;
    viewarea.appendChild(editor);
    cm.focus();
    const range = document.createRange();
    range.setStart(cm.firstChild!, 6);
    range.setEnd(cm.firstChild!, 11);
    /** jsdom 的 Selection.toString() 不返回选中文本：直接读选区里的 Range */
    const selectedText = (): string => {
      const selection = window.getSelection()!;
      return selection.rangeCount ? String(selection.getRangeAt(0)) : '';
    };
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
    expect(selectedText()).toBe('world');

    // 焦点留在编辑区时切换：只改根节点属性，编辑器节点、焦点与选区原样不动
    shell.runAction('view.headerLayoutClassic');
    expect(layout()).toBe('classic');
    expect(document.activeElement).toBe(cm);
    expect(selectedText()).toBe('world');
    expect(window.getSelection()!.anchorOffset).toBe(6);
    expect(cm.parentElement).toBe(editor);
    expect(viewarea.firstElementChild).toBe(editor);

    // 从菜单发起（Alt+V → 外观 → 另一项）：关闭菜单时把焦点还给编辑区
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'v', code: 'KeyV', altKey: true, bubbles: true, cancelable: true }));
    const viewItem = document.querySelector<HTMLElement>('#menubar .menu-item[aria-expanded="true"]')!;
    expect(viewItem.getAttribute('aria-label')).toBe(t('menu.viewF'));
    control(menubarSub(viewItem, t('menu.appearance')), 'view.headerLayoutCompact').click();
    expect(layout()).toBe('compact');
    expect(document.activeElement).toBe(cm);

    // 设置面板：保存即关闭并归还焦点
    shell.runAction('tools.settings');
    const mask = settingsMask();
    mask.querySelector<HTMLSelectElement>('select[name="headerLayout"]')!.value = 'classic';
    saveSettings();
    expect(layout()).toBe('classic');
    expect(document.activeElement).toBe(cm);
  });

  it('标题与标签栏同源：同名标签附父目录、真实文件给完整路径；脏态一变就刷新标题（不必等下一次整体渲染）', async () => {
    const { initTitlebar, refreshTitlebar } = await import('../src/shell/chrome');
    shell.cli(['C:\\a\\config.json', 'C:\\b\\config.json']);
    await settle();
    expect(tabNames()).toEqual(['config.json (a)', 'config.json (b)']);
    const source = vi.mocked(initTitlebar).mock.calls.at(-1)![0] as () => TitlebarState;
    const active = (): string => document.querySelector('.tab.active .tab-name')!.textContent ?? '';
    expect(active()).toBe('config.json (b)');
    expect(source()).toEqual({ displayName: 'config.json (b)', dirty: false, fullPath: 'C:\\b\\config.json' });
    vi.mocked(refreshTitlebar).mockClear();
    shell.edit.opts.onStatus({ dirty: true, line: 1, col: 1 });
    await settle();
    expect(source()).toEqual({ displayName: 'config.json (b)', dirty: true, fullPath: 'C:\\b\\config.json' });
    expect(refreshTitlebar).toHaveBeenCalled();
    shell.edit.opts.onStatus({ dirty: false, line: 1, col: 1 });
    await settle();
    expect(source()).toEqual({ displayName: 'config.json (b)', dirty: false, fullPath: 'C:\\b\\config.json' });
    // 切到第一个标签：标题数据跟着活动标签走
    document.querySelectorAll<HTMLElement>('.tab')[0]!.click();
    await settle();
    expect(source()).toEqual({ displayName: 'config.json (a)', dirty: false, fullPath: 'C:\\a\\config.json' });
    // 改名：标题跟着新文件名走，同名消歧随之解除
    document.querySelectorAll<HTMLElement>('.tab')[1]!.click();
    await settle();
    expect(source()?.displayName).toBe('config.json (b)');
    shell.store.renamePath('C:\\b\\config.json', 'C:\\b\\renamed.json');
    await settle();
    expect(tabNames()).toEqual(['config.json', 'renamed.json']);
    expect(source()).toEqual({ displayName: 'renamed.json', dirty: false, fullPath: 'C:\\b\\renamed.json' });
  });
});

// ───────── ③ 设置写入：串行落盘 ─────────
describe('ipc：设置快速连切按序落盘，失败不阻塞后续', () => {
  beforeEach(() => { shell.invoke.mockClear(); });
  it('第二次写入等待第一次完成；磁盘最终值与最后一次选择一致；快照原样透传（保留其余字段）', async () => {
    const ipc = await vi.importActual<typeof import('../src/common/ipc')>('../src/common/ipc');
    expect(ipc.DEFAULT_SETTINGS.headerLayout).toBe('compact');
    const pending: Array<(value: unknown) => void> = [];
    shell.invoke.mockImplementation(() => new Promise(resolve => { pending.push(resolve); }) as never);
    const writes = [
      ipc.settingsSave({ headerLayout: 'classic', theme: 'black' }),
      ipc.settingsSave({ headerLayout: 'compact', theme: 'black' }),
      ipc.settingsSave({ headerLayout: 'classic', theme: 'black' }),
    ];
    /** 排队写入经微任务推进；每一拍只放行一次落盘 */
    const flush = async (): Promise<void> => { for (let i = 0; i < 6; i++) await Promise.resolve(); };
    expect(shell.invoke).not.toHaveBeenCalled(); // 同步阶段不发 IPC
    await flush();
    expect(shell.invoke).toHaveBeenCalledTimes(1);
    pending.shift()!(null); // 第一次落盘完成，第二次才发出
    await flush();
    expect(shell.invoke).toHaveBeenCalledTimes(2);
    pending.shift()!(null);
    await flush();
    expect(shell.invoke).toHaveBeenCalledTimes(3);
    for (const done of pending.splice(0)) done(null);
    await Promise.all(writes);
    expect(shell.invoke.mock.calls.map(call => call[0])).toEqual(['settings_save', 'settings_save', 'settings_save']);
    expect(shell.invoke.mock.calls.map(call => (call[1] as { settings: Record<string, unknown> }).settings.headerLayout)).toEqual(['classic', 'compact', 'classic']);
    expect(shell.invoke.mock.calls[2]![1]).toEqual({ settings: { headerLayout: 'classic', theme: 'black' } });
  });

  it('一次失败向调用方返回错误，后续写入照常排队', async () => {
    const ipc = await vi.importActual<typeof import('../src/common/ipc')>('../src/common/ipc');
    shell.invoke.mockRejectedValueOnce(new Error('disk full'));
    const first = ipc.settingsSave({ headerLayout: 'classic' });
    const second = ipc.settingsSave({ headerLayout: 'compact' });
    await expect(first).rejects.toThrow('disk full');
    await second;
    expect(shell.invoke).toHaveBeenCalledTimes(2);
  });
});

/** 与 app.ts 六个主菜单同序同标签的最小菜单定义（弹层定位与助记键只看菜单栏节点） */
const MENUS: MenuDef[] = ['menu.fileF', 'menu.editF', 'menu.searchF', 'menu.viewF', 'menu.toolsF', 'menu.helpF'].map(label => ({
  label,
  entries: () => (label === 'menu.viewF'
    ? [{ action: 'view.toggleTree' }, { label: 'menu.appearance', children: () => [{ action: 'view.theme' }, { sep: true }, { action: 'view.zoomIn' }] }]
    : []),
}));

// 010：首帧绘制之前落布局——原生实测里经典用户冷启动会先见一帧紧凑（根节点出厂属性是 compact，
// 而壳层脚本要到首帧之后才执行）。引导脚本必须是同源外联（页面 CSP 的 script-src 只有 'self'）且在样式表之前。
describe('首帧前的头部布局引导脚本', () => {
  const boot = readFileSync(path.resolve('public/boot-header-layout.js'), 'utf8');
  const html = readFileSync(path.resolve('index.html'), 'utf8');

  it('以同源外联脚本在样式表之前加载，不用内联脚本', () => {
    const tag = html.indexOf('src="/boot-header-layout.js"');
    expect(tag).toBeGreaterThan(0);
    expect(tag).toBeLessThan(html.indexOf('<link rel="stylesheet"'));
    expect(html).not.toMatch(/<script(?![^>]*src=)[^>]*>[^<]*\S/); // 没有带内容的内联 script
  });

  it('与壳层读写同一个缓存键', () => {
    const titlebarSource = readFileSync(path.resolve('src/shell/titlebar.ts'), 'utf8');
    const key = /const HEADER_LAYOUT_CACHE = '([^']+)'/.exec(titlebarSource)![1];
    expect(boot).toContain(`'${key}'`);
  });

  it('缓存为经典时在任何绘制之前把根节点置为经典；其它取值一律保持出厂的紧凑布局', () => {
    const root = document.documentElement;
    root.setAttribute('data-header-layout', 'compact');
    localStorage.setItem('ZiEdit-header-layout', 'classic');
    new Function(boot)();
    expect(root.getAttribute('data-header-layout')).toBe('classic');
    for (const value of ['bogus', 'compact', '']) {
      root.setAttribute('data-header-layout', 'compact');
      localStorage.setItem('ZiEdit-header-layout', value);
      new Function(boot)();
      expect(root.getAttribute('data-header-layout')).toBe('compact');
    }
    localStorage.removeItem('ZiEdit-header-layout');
  });

  it('缓存为经典时在首帧前摘掉菜单栏的拖拽属性（经典布局的菜单行不是标题栏）；其它取值保留', () => {
    document.body.innerHTML = INDEX_BODY;
    const menubar = document.getElementById('menubar')!;
    expect(menubar.hasAttribute(DRAG_ATTR)).toBe(true); // 静态骨架按出厂的紧凑布局书写
    localStorage.setItem('ZiEdit-header-layout', 'classic');
    new Function(boot)();
    document.dispatchEvent(new Event('DOMContentLoaded')); // 脚本在 <head> 执行时正文未解析，须等文档就绪
    expect(menubar.hasAttribute(DRAG_ATTR)).toBe(false);
    for (const value of ['bogus', 'compact', '']) {
      menubar.setAttribute(DRAG_ATTR, '');
      localStorage.setItem('ZiEdit-header-layout', value);
      new Function(boot)();
      document.dispatchEvent(new Event('DOMContentLoaded'));
      expect(menubar.hasAttribute(DRAG_ATTR), value).toBe(true);
    }
    localStorage.removeItem('ZiEdit-header-layout');
  });
});
