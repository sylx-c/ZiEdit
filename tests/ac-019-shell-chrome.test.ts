// @vitest-environment jsdom
// 窗口头部经「实际头部 DOM」的契约：单行合并标题栏（品牌 / 六个主菜单 / 窗口控制同在一行，工具栏紧随其后），
// 顶栏不显示当前文档名，系统窗口标题恒带文档名；历史配置里的双行布局与其余已下线的视觉开关读入即忽略。
// 三段：① index.html 的真实骨架 × 真实构建器（initTitlebar / buildMenubar）；
//      ② 壳层启动夹具（历史配置兼容、外观菜单、设置面板、保存失败反馈、焦点与选区）；
//      ③ 设置写入的串行落盘（ipc）。
import { required } from './required';
import { readGlobalStyles } from './styles-source';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { shell, startShell, settle, tabNames } from './shell-behavior-harness';
import { settingsLoad, settingsSave } from '../src/common/ipc';
import { setLang, t, tf } from '../src/common/i18n';
import type { MenuDef } from '../src/shell/menubar-toolbar';
import type { TitlebarState } from '../src/shell/titlebar';

const read = (rel: string): string => readFileSync(path.resolve(rel), 'utf8');
const INDEX_HTML = read('index.html');
const HTML_TAG = required(required(/<html\b[^>]*>/.exec(INDEX_HTML))[0]);
/** index.html 的 body（不含入口脚本）：直接装载真实骨架，不另造一份结构 */
const INDEX_BODY = required(required(/<body\b[^>]*>([\s\S]*?)<script\b/.exec(INDEX_HTML))[1]);
const REFINEMENT_CSS = read('src/shell/workbench-refinement.css');
const BASE_CSS = readGlobalStyles();
const LAYOUT_ATTR = 'data-header-layout';
const DRAG_ATTR = 'data-tauri-drag-region';
const root = (): HTMLElement => document.documentElement;
/** styles.css 的单条规则正文（如 .titlebar-text{...}） */
const baseRule = (selector: string): string => required(required(new RegExp('\\' + selector + '\\{([^}]*)\\}').exec(BASE_CSS))[1]);
const rect = (top: number, bottom: number, left = 12, right = 60): DOMRect =>
  ({ top, bottom, left, right, width: right - left, height: bottom - top, x: left, y: top, toJSON() {} }) as DOMRect;
afterEach(() => {
  document.body.replaceChildren();
  root().removeAttribute(LAYOUT_ATTR);
  localStorage.clear();
  setLang('zh-CN');
  shell.invoke.mockImplementation(async () => null);
  // 标题栏把刷新钩子挂在 window 上：清掉，免得下一个用例刷新标题时调到上一个用例的闭包
  delete (window as unknown as { __ZiEditTitleRefresh?: unknown }).__ZiEditTitleRefresh;
  delete (window as unknown as { __ZiEditChromeTitles?: unknown }).__ZiEditChromeTitles;
  document.title = '';
});

// ───────── ① 真实骨架 × 真实构建器 ─────────
describe('头部骨架：一行放下品牌、菜单与窗口控件', () => {
  let chrome: typeof import('../src/shell/chrome');
  let ctl: ReturnType<typeof chrome.buildMenubar> | null = null;
  const mount = (): HTMLElement => {
    document.body.innerHTML = INDEX_BODY;
    return required(document.getElementById('menubar'));
  };
  beforeAll(async () => { chrome = await vi.importActual<typeof import('../src/shell/chrome')>('../src/shell/chrome'); });
  afterEach(() => { ctl?.dispose(); ctl = null; });

  it('index.html：只有一种头部排布（根节点不带布局属性）；菜单栏挂在标题栏内、独立菜单行消失；依次为 品牌 / 菜单栏 / 标题 / 窗口控制，工具栏紧随其后', () => {
    expect(HTML_TAG).not.toMatch(/data-header-layout/);
    expect(INDEX_BODY).not.toMatch(/class="menubar"/);
    const menubar = mount();
    const bar = required(menubar.parentElement);
    expect(bar.classList.contains('titlebar')).toBe(true);
    expect([...bar.children].map(el => el.id || el.className)).toEqual(['titlebar-icon', 'menubar', 'titleText', 'win-controls']);
    expect(bar.nextElementSibling?.id).toBe('toolbar');
    // 三件头各只有一份
    expect(document.querySelectorAll('#menubar, #titleText, .win-controls')).toHaveLength(3);
    expect([...bar.querySelectorAll('.win-ctrl')].map(b => b.id)).toEqual(['winMin', 'winMax', 'winClose']);
    expect(baseRule('.titlebar')).toMatch(/height:32px/);
  });

  it('双行布局不再有任何承载：首帧引导脚本已删除，两份样式表里没有按布局属性分支的规则', () => {
    expect(existsSync(path.resolve('public/boot-header-layout.js'))).toBe(false);
    expect(INDEX_HTML).not.toContain('boot-header-layout');
    expect(BASE_CSS).not.toMatch(/data-header-layout/);
    expect(REFINEMENT_CSS).not.toMatch(/data-header-layout/);
  });

  it('拖动区只在标题栏空白：标题栏 / 品牌 / 标题 / 菜单栏容器带拖拽属性；菜单项与窗口按钮不带，内层不接收指针事件', () => {
    const menubar = mount();
    const bar = required(menubar.parentElement);
    for (const el of [bar, required(bar.querySelector('.titlebar-icon')), required(document.getElementById('titleText'))]) {
      expect(el.hasAttribute(DRAG_ATTR), el.className || el.id).toBe(true);
    }
    expect(menubar.hasAttribute(DRAG_ATTR)).toBe(true);
    ctl = chrome.buildMenubar(menubar, MENUS, new chrome.ActionRegistry());
    for (const el of menubar.querySelectorAll('.menu-item')) expect(el.hasAttribute(DRAG_ATTR)).toBe(false);
    for (const el of bar.querySelectorAll('.win-ctrl')) expect(el.hasAttribute(DRAG_ATTR)).toBe(false);
    expect(BASE_CSS).toContain('.titlebar-icon *, .titlebar-text *{pointer-events:none}');
  });

  it('窄窗优先省略标题：菜单栏与窗口控制不收缩，标题弹性、可缩到 0 且超长省略', () => {
    expect(baseRule('.titlebar-menus')).toMatch(/flex-shrink:0/);
    expect(baseRule('.win-controls')).toMatch(/flex-shrink:0/);
    const text = baseRule('.titlebar-text');
    expect(text).toMatch(/flex:1;min-width:0/);
    expect(text).toMatch(/overflow:hidden;text-overflow:ellipsis/);
  });

  const state = (displayName: string | null, dirty = false, fullPath: string | null = null): TitlebarState => ({ displayName, dirty, fullPath });
  const titleText = (): string => required(document.getElementById('titleText')).textContent ?? '';
  const titleParts = (): { brand: string | null; doc: string | null } => {
    const title = required(document.getElementById('titleText'));
    return { brand: title.querySelector(':scope > b')?.textContent ?? null, doc: title.querySelector('.titlebar-doc')?.textContent ?? null };
  };

  it('顶栏不显示任何文字（文档名与品牌名都不显示，文件名由标签栏承载），系统标题照常带文档名', () => {
    mount();
    chrome.initTitlebar(() => state('笔记.md'));
    expect(titleParts()).toEqual({ brand: null, doc: null });
    expect(titleText()).toBe('');
    expect(baseRule('.titlebar-text')).toMatch(/text-align:\s*center/);
    // 拖拽属性只在容器上；标题内层不接收指针事件（双击最大化照常落到容器）
    const title = required(document.getElementById('titleText'));
    expect(title.hasAttribute(DRAG_ATTR)).toBe(true);
    expect([...title.querySelectorAll('*')].some(el => el.hasAttribute(DRAG_ATTR))).toBe(false);
    expect(document.title).toBe('ZiEdit — 笔记.md');
  });

  it('旧页面缓存在标题区留下的文字（早期双行布局的「应用名 — 文档名」）在初始化时清空，不设悬停路径', () => {
    mount();
    const title = required(document.getElementById('titleText'));
    const brand = document.createElement('b');
    brand.textContent = 'ZiEdit';
    title.append(brand, ' — 旧笔记.md');
    title.title = 'C:\\docs\\旧笔记.md';
    chrome.initTitlebar(() => state('旧笔记.md', false, 'C:\\docs\\旧笔记.md'));
    expect(titleText()).toBe('');
    expect(title.childElementCount).toBe(0);
    expect(title.title).toBe('');
    expect(title.hasAttribute(DRAG_ATTR)).toBe(true);
  });

  it('文件名里的 &amp;、&#60;、<tag>、<script> 只进系统标题：顶栏不生成任何元素，也不把完整路径作悬停提示', () => {
    const name = 'a&amp;b &#60; <tag> <script>x</script>.md';
    mount();
    let current = state(name, false, `C:\\docs\\${name}`);
    chrome.initTitlebar(() => current);
    const title = required(document.getElementById('titleText'));
    expect(titleText()).toBe('');
    expect(title.title).toBe('');
    expect(title.querySelectorAll('tag, script')).toHaveLength(0);
    expect(document.title).toBe(`ZiEdit — ${name}`);
    current = state('草稿'); // 伪标签：没有磁盘路径
    chrome.refreshTitlebar();
    expect(document.title).toBe('ZiEdit — 草稿');
    expect(titleText()).toBe('');
  });

  it('未保存圆点：顶栏不出现，系统标题始终带脏标记并随脏态刷新', () => {
    mount();
    let current = state('a.md', true);
    chrome.initTitlebar(() => current);
    expect(titleText()).toBe('');
    expect(document.querySelector('#titleText .titlebar-dot')).toBeNull();
    expect(document.title).toBe('ZiEdit — ● a.md');
    current = state('a.md');
    chrome.refreshTitlebar();
    expect(titleText()).toBe('');
    expect(document.title).toBe('ZiEdit — a.md');
  });

  it('空状态：顶栏留空、悬停提示为空，系统标题还原为应用名', () => {
    mount();
    chrome.initTitlebar(() => state(null));
    expect(titleParts()).toEqual({ brand: null, doc: null });
    expect(required(document.getElementById('titleText')).title).toBe('');
    expect(document.title).toBe('ZiEdit');
  });

  it('纯 Web 环境：以页面初始标题为基准（Tauri 环境的原生窗口同步见 ac-019-titlebar-native）', () => {
    mount();
    document.title = 'ZiEdit Dev';
    chrome.initTitlebar(() => state('a.md'));
    expect(document.title).toBe('ZiEdit Dev — a.md');
  });

  it('窗口控制贴齐右上角：标题栏右内边距为 0，关闭键是最右一个节点', () => {
    expect(baseRule('.titlebar')).toMatch(/padding:0 0 0 12px/);
    mount();
    const controls = required(document.querySelector<HTMLElement>('.win-controls'));
    expect(required(controls.parentElement).lastElementChild).toBe(controls);
    expect([...controls.children].map(el => el.id)).toEqual(['winMin', 'winMax', 'winClose']);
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

  it('窗口控件与分隔条的提示取自 i18n，并随语言切换更新', () => {
    mount();
    chrome.initTitlebar(() => state(null));
    const of = (id: string): string | null => required(document.getElementById(id)).getAttribute('title');
    expect([of('winMin'), of('winMax'), of('winClose'), of('sbResize')]).toEqual([t('win.min'), t('win.max'), t('win.close'), t('win.dragResize')]);
    setLang('en-US');
    chrome.refreshTitlebar();
    expect([of('winMin'), of('winMax'), of('winClose'), of('sbResize')]).toEqual(['Minimize', 'Maximize', 'Close', 'Drag to resize']);
  });

  it('菜单弹层：紧贴菜单项下沿、左对齐，子菜单向右展开，Escape 收起', () => {
    const menubar = mount();
    ctl = chrome.buildMenubar(menubar, MENUS, new chrome.ActionRegistry());
    const view = menubar.children[3] as HTMLElement;
    const dropdown = required(view.querySelector<HTMLElement>(':scope > .menu-dropdown'));
    view.getBoundingClientRect = () => rect(0, 32);
    view.click();
    expect(view.getAttribute('aria-expanded')).toBe('true');
    expect(dropdown.style.position).toBe('fixed');
    expect(dropdown.style.top).toBe('35px');
    expect(dropdown.style.left).toBe('12px');
    const appearance = required(dropdown.querySelector<HTMLElement>('.menu-action.has-sub'));
    appearance.getBoundingClientRect = () => rect(70, 98, 16, 248);
    appearance.dispatchEvent(new MouseEvent('mouseenter'));
    expect(required(appearance.querySelector<HTMLElement>(':scope > .menu-dropdown.sub')).style.left).toBe('244px');
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(view.getAttribute('aria-expanded')).toBe('false');
  });

  it('助记键：六个主菜单标注 Alt+F/E/S/V/T/H，两种语言下都是同一批节点', () => {
    const menubar = mount();
    ctl = chrome.buildMenubar(menubar, MENUS, new chrome.ActionRegistry());
    const expectMnemonics = (): void => {
      const items = [...menubar.querySelectorAll<HTMLElement>('.menu-item')];
      expect(items.map(el => el.getAttribute('aria-keyshortcuts'))).toEqual(['Alt+F', 'Alt+E', 'Alt+S', 'Alt+V', 'Alt+T', 'Alt+H']);
      expect(items.map(el => el.title)).toEqual(items.map(el => el.getAttribute('aria-keyshortcuts')));
      expect(items[3].getAttribute('aria-label')).toBe(t('menu.viewF'));
    };
    expectMnemonics();
    setLang('en-US'); // 英文标签不带括号助记符，仍须回退到固定助记键
    ctl.dispose();
    menubar.innerHTML = ''; // 与语言切换时的 mountChrome 同口径：就地重建，节点是同一批标签
    ctl = chrome.buildMenubar(menubar, MENUS, new chrome.ActionRegistry());
    expectMnemonics();
  });
});

// ───────── ② 壳层启动：历史配置兼容与外观入口 ─────────
describe('壳层：历史配置兼容、「视图 → 外观」与设置面板', () => {
  beforeEach(async () => {
    shell.realMenubar = true;
    shell.realToolbar = false;
    vi.mocked(settingsLoad).mockResolvedValue({});
    await startShell();
  });

  const openMenubarMenu = (label: string): HTMLElement => {
    const item = [...document.querySelectorAll<HTMLElement>('#menubar .menu-item')].find(el => el.getAttribute('aria-label') === label);
    expect(item, `菜单栏缺少「${label}」`).toBeTruthy();
    required(item).click();
    return required(item);
  };
  const menubarSub = (item: HTMLElement, label: string): HTMLElement => {
    const parent = [...item.querySelectorAll<HTMLElement>('.menu-action.has-sub')].find(el => el.querySelector('.ma-label')?.textContent === label);
    expect(parent, `菜单缺少子菜单「${label}」`).toBeTruthy();
    required(parent).dispatchEvent(new MouseEvent('mouseenter'));
    return required(required(parent).querySelector<HTMLElement>(':scope > .menu-dropdown.sub'));
  };
  const control = (sub: HTMLElement, id: string): HTMLElement => {
    const el = sub.querySelector<HTMLElement>(`.menu-action[data-action="${id}"]`);
    expect(el, `子菜单缺少控件「${id}」`).toBeTruthy();
    return required(el);
  };
  const openAppearance = (): HTMLElement => menubarSub(openMenubarMenu(t('menu.viewF')), t('menu.appearance'));
  /** 夹具的文件树替身缺少 setShowAllFiles（真实 FileTree 有）；设置面板的保存回调会经过它，补上空实现。 */
  const settingsMask = (): HTMLElement => {
    if (shell.tree && typeof shell.tree.setShowAllFiles !== 'function') shell.tree.setShowAllFiles = async () => {};
    return required(document.querySelector<HTMLElement>('.settings-mask'));
  };
  const saveSettings = (): void => {
    const mask = settingsMask();
    required(mask.querySelector<HTMLButtonElement>('button[type=submit]')).click();
  };
  /** 历史配置：早期版本的双行标题栏与四项视觉开关（已下线），外加几项仍然有效的偏好——含列标尺与列标线的设置。 */
  const LEGACY = {
    theme: 'black', fontSize: 13, cmpLayout: 'unified', docxPaper: 'white',
    headerLayout: 'classic', tintedToolbarIcons: true, uiDensity: 'comfortable', sidebarTabs: 'all',
    mdTableHeaderDark: true, columnMarkers: [80, 120], showRuler: false,
  };
  const RETIRED_KEYS = ['headerLayout', 'tintedToolbarIcons', 'uiDensity', 'sidebarTabs', 'mdTableHeaderDark', 'mdTableHeaderDarkMigrated'];
  const savedPayloads = (): Array<Record<string, unknown>> => vi.mocked(settingsSave).mock.calls.map(call => call[0] as Record<string, unknown>);

  it('历史配置里的已下线字段读入即丢弃：启动不报错，有效偏好保留，之后的每次落盘都不再带上它们', async () => {
    vi.mocked(settingsLoad).mockResolvedValue(LEGACY as never);
    await startShell();
    const current = shell.getSettings() as Record<string, unknown>;
    expect(current).toMatchObject({ theme: 'black', fontSize: 13, cmpLayout: 'unified', docxPaper: 'white' });
    // 列标尺与列标线的设置是「视图」菜单里两个可选开关的读数，原样保留
    expect(current).toMatchObject({ columnMarkers: [80, 120], showRuler: false });
    for (const key of RETIRED_KEYS) expect(current).not.toHaveProperty(key);
    // 界面只有一种出厂形态：根节点不带布局属性与密度类名
    expect(root().hasAttribute(LAYOUT_ATTR)).toBe(false);
    expect(root().classList.contains('ui-comfortable')).toBe(false);
    // 任何一次落盘（启动迁移或用户保存）都不把旧字段写回磁盘
    vi.mocked(settingsSave).mockClear();
    shell.runAction('tools.settings');
    await vi.waitFor(() => expect(document.querySelector('.settings-mask')).toBeTruthy());
    const mask = settingsMask();
    saveSettings();
    expect(savedPayloads().length).toBeGreaterThan(0);
    for (const payload of savedPayloads()) {
      expect(payload).toMatchObject({ theme: 'black', docxPaper: 'white', columnMarkers: [80, 120], showRuler: false });
      for (const key of RETIRED_KEYS) expect(payload).not.toHaveProperty(key);
    }
    expect(mask.isConnected).toBe(false);
  });

  it('已下线的入口不再注册：书签步进、日志尾随台、双行标题栏单选都不在动作表里；列标尺与列标线改为「视图」菜单里的开关', () => {
    for (const id of ['nav.prevBookmark', 'nav.nextBookmark', 'view.tailboard', 'view.headerLayoutCompact', 'view.headerLayoutClassic']) {
      expect(shell.actions.get(id), id).toBeUndefined();
    }
    for (const id of ['view.toggleRuler', 'view.toggleColumnMarkers']) expect(shell.actions.get(id), id).toBeDefined();
  });

  it('外观子菜单仍是二级：主题之后是字号与字体，没有头部布局单选，无三级级联', async () => {
    const { buildMenus } = await import('../src/shell/app');
    const viewMenu = required(buildMenus(() => []).find(m => m.label === 'menu.viewF'));
    const appearance = required(viewMenu.entries().find(e => e.label === 'menu.appearance'));
    expect(required(appearance.children)().map(c => c.action)).toEqual([
      'view.theme',
      'view.zoomIn', 'view.zoomOut', 'view.zoomReset',
      'tools.importFont', 'tools.fontReset',
    ]);
    expect(required(appearance.children)().some(c => c.children)).toBe(false);
  });

  it('「视图 → 外观」同类动作并成一行：主题 / 字号 / 字体三组（标签列对齐），字号不平铺三行', () => {
    const sub = openAppearance();
    const groups = [...sub.querySelectorAll<HTMLElement>('.menu-group')];
    expect(groups.map(g => g.querySelector('.ma-group-label')?.textContent)).toEqual([
      t('menu.groupTheme'), t('menu.groupFontSize'), t('menu.groupFont'),
    ]);
    expect(groups[0].querySelector<HTMLElement>('.menu-action')?.dataset.action).toBe('view.theme');
    expect([...groups[1].querySelectorAll<HTMLElement>('.menu-action')].map(el => el.dataset.action))
      .toEqual(['view.zoomOut', 'view.zoomReset', 'view.zoomIn']);
    // 三项都只在组行里（主题也是「组名 + 更换按钮」的一行），标签列与另外两行对齐
    expect([...sub.children].filter(el => el.classList.contains('menu-action'))).toHaveLength(0);
    expect(sub.querySelectorAll('.menu-sep')).toHaveLength(0);
    for (const id of ['view.zoomIn', 'view.zoomOut', 'view.zoomReset']) {
      expect(sub.querySelectorAll(`[data-action="${id}"]`)).toHaveLength(1);
      expect(sub.querySelector(`.menu-group [data-action="${id}"]`)).toBeTruthy();
    }
    // 组内控件不显示快捷键列；出厂字号下重置置灰
    expect(sub.querySelectorAll('.menu-group .ma-shortcut')).toHaveLength(0);
    expect(control(groups[1], 'view.zoomReset').getAttribute('aria-disabled')).toBe('true');
  });

  it('设置面板：不再有已下线的开关；主题下拉框读同一份设置，保存后立即生效并写盘；与菜单入口读数一致', async () => {
    vi.mocked(settingsLoad).mockResolvedValue({ theme: 'black', docxPaper: 'white' } as never);
    await startShell();
    shell.runAction('tools.settings');
    await vi.waitFor(() => expect(document.querySelector('.settings-mask')).toBeTruthy());
    const mask = settingsMask();
    for (const name of ['headerLayout', 'uiDensity', 'sidebarTabs', 'tintedToolbarIcons', 'mdTableHeaderDark', 'docxPaper']) {
      expect(mask.querySelector(`[name="${name}"]`), `设置面板不应再有 ${name}`).toBeNull();
    }
    expect(mask.querySelector('[name="columnMarkers"]')).toBeNull(); // 列标线输入框已精简移除，内置默认 80,120 配合视图菜单开关
    expect(mask.textContent).not.toContain(t('set.docxPaper')); // Word 纸张只在 DOCX 视图活动态的上下文里切换
    const select = required(mask.querySelector<HTMLSelectElement>('select[name="theme"]'));
    expect(select.value).toBe('black');
    expect(select.labels?.[0]?.textContent).toBe(t('set.theme'));
    select.value = 'graphite';
    saveSettings();
    expect(mask.isConnected).toBe(false);
    expect(shell.getSettings().theme).toBe('graphite');
    expect(shell.getSettings().docxPaper).toBe('white'); // 面板没有的偏好原样保留
    expect(root().classList.contains('th-graphite')).toBe(true);
    expect(savedPayloads().at(-1)).toMatchObject({ theme: 'graphite', docxPaper: 'white' });
    shell.runAction('tools.settings');
    await vi.waitFor(() => expect(document.querySelector('select[name="theme"]')).toBeTruthy());
    expect(required(document.querySelector<HTMLSelectElement>('select[name="theme"]')).value).toBe('graphite');
  });

  it('保存失败显式提示：界面已切换、内存设置已更新，状态栏给出带错误码的提示；之后的保存不受影响', async () => {
    vi.mocked(settingsSave).mockRejectedValueOnce(new Error('EACCES'));
    shell.runAction('tools.settings');
    await vi.waitFor(() => expect(document.querySelector('.settings-mask')).toBeTruthy());
    const mask = settingsMask();
    required(mask.querySelector<HTMLSelectElement>('select[name="theme"]')).value = 'pine';
    saveSettings();
    await settle();
    expect(mask.isConnected).toBe(false);
    expect(shell.getSettings().theme).toBe('pine');
    expect(root().classList.contains('th-pine')).toBe(true);
    expect(shell.flash).toHaveBeenCalledWith(tf('err.settingsSaveFail', 'EACCES'));
    expect(tf('err.settingsSaveFail', 'EACCES')).toMatch(/^\[E1011\] /);
    shell.runAction('tools.settings');
    await vi.waitFor(() => expect(document.querySelector('.settings-mask')).toBeTruthy());
    required(settingsMask().querySelector<HTMLSelectElement>('select[name="theme"]')).value = 'paper';
    saveSettings();
    await settle();
    expect(shell.getSettings().theme).toBe('paper');
    expect(savedPayloads().at(-1)).toMatchObject({ theme: 'paper' });
  });

  it('焦点：设置面板关闭后归还焦点；从菜单发起的操作收起菜单时同样归还', async () => {
    const cm = document.createElement('div');
    cm.className = 'cm-content';
    cm.setAttribute('contenteditable', 'true');
    cm.tabIndex = 0;
    cm.textContent = 'hello world';
    const editor = document.createElement('div');
    editor.className = 'cm-editor';
    editor.appendChild(cm);
    const viewarea = required(document.getElementById('viewarea'));
    viewarea.appendChild(editor);
    cm.focus();
    const range = document.createRange();
    range.setStart(required(cm.firstChild), 6);
    range.setEnd(required(cm.firstChild), 11);
    /** jsdom 的 Selection.toString() 不返回选中文本：直接读选区里的 Range */
    const selectedText = (): string => {
      const selection = required(window.getSelection());
      return selection.rangeCount ? String(selection.getRangeAt(0)) : '';
    };
    const selection = required(window.getSelection());
    selection.removeAllRanges();
    selection.addRange(range);
    expect(selectedText()).toBe('world');

    // 从键盘打开菜单（Alt+V）再收起：关闭菜单时把焦点还给编辑区
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'v', code: 'KeyV', altKey: true, bubbles: true, cancelable: true }));
    const viewItem = required(document.querySelector<HTMLElement>('#menubar .menu-item[aria-expanded="true"]'));
    expect(viewItem.getAttribute('aria-label')).toBe(t('menu.viewF'));
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(viewItem.getAttribute('aria-expanded')).toBe('false');
    expect(document.activeElement).toBe(cm);

    // 设置面板：保存即关闭并归还焦点，编辑区节点原样
    shell.runAction('tools.settings');
    await vi.waitFor(() => expect(document.querySelector('.settings-mask')).toBeTruthy());
    const mask = settingsMask();
    required(mask.querySelector<HTMLSelectElement>('select[name="theme"]')).value = 'graphite';
    saveSettings();
    expect(document.activeElement).toBe(cm);
    expect(cm.parentElement).toBe(editor);
    expect(viewarea.firstElementChild).toBe(editor);
  });

  it('标题与标签栏同源：同名标签附父目录、真实文件给完整路径；脏态一变就刷新标题（不必等下一次整体渲染）', async () => {
    const { initTitlebar, refreshTitlebar } = await import('../src/shell/chrome');
    shell.cli(['C:\\a\\config.json', 'C:\\b\\config.json']);
    await settle();
    expect(tabNames()).toEqual(['config.json (a)', 'config.json (b)']);
    const source = required(vi.mocked(initTitlebar).mock.calls.at(-1))[0] as () => TitlebarState;
    const active = (): string => required(document.querySelector('.tab.active .tab-name')).textContent ?? '';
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
    document.querySelectorAll<HTMLElement>('.tab')[0].click();
    await settle();
    expect(source()).toEqual({ displayName: 'config.json (a)', dirty: false, fullPath: 'C:\\a\\config.json' });
    // 改名：标题跟着新文件名走，同名消歧随之解除
    document.querySelectorAll<HTMLElement>('.tab')[1].click();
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
    expect(ipc.DEFAULT_SETTINGS).not.toHaveProperty('headerLayout');
    const pending: Array<(value: unknown) => void> = [];
    shell.invoke.mockImplementation(() => new Promise(resolve => { pending.push(resolve); }) as never);
    const writes = [
      ipc.settingsSave({ theme: 'black', cmpLayout: 'unified' }),
      ipc.settingsSave({ theme: 'graphite', cmpLayout: 'unified' }),
      ipc.settingsSave({ theme: 'black', cmpLayout: 'unified' }),
    ];
    /** 排队写入经微任务推进；每一拍只放行一次落盘 */
    const flush = async (): Promise<void> => { for (let i = 0; i < 6; i++) await Promise.resolve(); };
    expect(shell.invoke).not.toHaveBeenCalled(); // 同步阶段不发 IPC
    await flush();
    expect(shell.invoke).toHaveBeenCalledTimes(1);
    required(pending.shift())(null); // 第一次落盘完成，第二次才发出
    await flush();
    expect(shell.invoke).toHaveBeenCalledTimes(2);
    required(pending.shift())(null);
    await flush();
    expect(shell.invoke).toHaveBeenCalledTimes(3);
    for (const done of pending.splice(0)) done(null);
    await Promise.all(writes);
    expect(shell.invoke.mock.calls.map(call => call[0])).toEqual(['settings_save', 'settings_save', 'settings_save']);
    expect(shell.invoke.mock.calls.map(call => (call[1] as { settings: Record<string, unknown> }).settings.theme)).toEqual(['black', 'graphite', 'black']);
    expect(shell.invoke.mock.calls[2][1]).toEqual({ settings: { theme: 'black', cmpLayout: 'unified' } });
  });

  it('一次失败向调用方返回错误，后续写入照常排队', async () => {
    const ipc = await vi.importActual<typeof import('../src/common/ipc')>('../src/common/ipc');
    shell.invoke.mockRejectedValueOnce(new Error('disk full'));
    const first = ipc.settingsSave({ theme: 'black' });
    const second = ipc.settingsSave({ theme: 'paper' });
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
