// titlebar —— 窗口头部布局与标题栏（紧凑合并 / 经典独立菜单栏）与系统窗口标题同步
// 依赖方向：icons ← titlebar；标题刷新经 window 钩子，不 import 其它 chrome 子模块。

import { t } from '../common/i18n';
import type { HeaderLayoutMode } from '../common/ipc';
import { icon } from './icons';

// ── 窗口头部布局（紧凑合并标题栏 / 经典独立菜单栏） ──
// 两种布局共用 index.html 里的同一套品牌、菜单栏、标题与窗口控件，切换只改根节点属性、由样式换排布，
// 不重建任何节点——编辑区的焦点、选区与滚动因此不受影响。紧凑是出厂形态：首行 品牌 + 六个主菜单 +
// 可省略标题 + 窗口控制，次行工具栏；经典把标题栏变两行网格，菜单栏独占一行（见 workbench-refinement.css）。
const HEADER_LAYOUT_ATTR = 'data-header-layout';
/** 启动早期缓存：settingsLoad 是 IPC、晚于首次绘制；initTitlebar 先按上次应用的布局落根节点，
 *  让经典布局用户首帧就是三行。设置读回后以设置为准确认或纠正，并回写缓存。 */
const HEADER_LAYOUT_CACHE = 'ZiEdit-header-layout';

/** 规范读取（data-model HeaderLayoutMode）：缺字段 / 非法值 / 首次启动都取 compact，只有 classic 是经典。 */
export function normalizeHeaderLayout(mode: unknown): HeaderLayoutMode {
  return mode === 'classic' ? 'classic' : 'compact';
}

/** 把头部布局作用到窗口根（<html data-header-layout>），返回规范化的取值。
 *  拖动区随之切换：菜单栏只在紧凑布局下是标题栏的一部分，此时菜单上下的空白可拖动窗口；
 *  经典布局的菜单行不是标题栏，摘掉拖拽属性。菜单项与窗口按钮从不带该属性，拖拽不会拦截它们的点击。 */
export function applyHeaderLayout(mode: unknown): HeaderLayoutMode {
  const next = normalizeHeaderLayout(mode);
  document.documentElement.setAttribute(HEADER_LAYOUT_ATTR, next);
  document.getElementById('menubar')?.toggleAttribute('data-tauri-drag-region', next === 'compact');
  try {
    localStorage.setItem(HEADER_LAYOUT_CACHE, next);
  } catch {
    /* 存储不可用只影响启动早期的布局提示，设置读回后照常生效 */
  }
  refreshTitlebar(); // 两种布局的标题语序不同：切换后按新布局重排（标题栏初始化之前没有钩子，是空操作）
  return next;
}

function cachedHeaderLayout(): HeaderLayoutMode {
  try {
    return normalizeHeaderLayout(localStorage.getItem(HEADER_LAYOUT_CACHE));
  } catch {
    return 'compact';
  }
}

// ── 标题栏：标题与系统窗口标题 ──
// 紧凑布局（出厂）：拖拽区只保留品牌名 ZiEdit，不显示当前文档名（文件名由标签栏承载，避免顶栏重复）；
// 经典布局：左对齐「ZiEdit — 文档名」，品牌名紧随图标、文档名在后。系统窗口标题（任务栏 / Alt+Tab / 读屏）
// 仍恒为「应用名 — [● ]文档名」，应用名沿用窗口的初始标题。
/** 标题栏与系统窗口标题的呈现输入：displayName 为消歧后的显示名（无标签时为 null）；
 *  fullPath 是真实磁盘路径（作悬停提示；伪标签与空状态为 null）。 */
export interface TitlebarState { displayName: string | null; dirty: boolean; fullPath: string | null }

const UNSAVED_MARK = '● ';

/** 系统窗口标题：有文档为「应用名 — [● ]文档名」，无文档还原为应用名；应用名原样沿用，不写死。 */
export function windowTitleOf(base: string, state: TitlebarState): string {
  const { displayName, dirty } = state;
  return displayName === null ? base : `${base} — ${dirty ? UNSAVED_MARK : ''}${displayName}`;
}

/** 标题区的节点。全部经文本节点写入：文件名里的 &amp;、&#60;、<tag> 一律按字面量显示，不走 HTML 解析。 */
function titleNodes(layout: string | null, state: TitlebarState): Node[] {
  // 紧凑布局顶栏不显示任何文字：文件名由标签栏承载，品牌名也不再居中重复，中部只作拖拽区。
  // 经典布局仍按「ZiEdit — 文档名」展示，未保存圆点跟随文档名。
  if (layout !== 'classic') return [];
  // 标题区的子节点也要带拖拽标记：Tauri 只在事件目标自身带标记时才开始拖动 / 双击最大化
  if (state.displayName === null) { const brand = document.createElement('b'); brand.textContent = 'ZiEdit'; brand.setAttribute('data-tauri-drag-region', ''); return [brand]; }
  const brand = document.createElement('b');
  brand.textContent = 'ZiEdit';
  brand.setAttribute('data-tauri-drag-region', '');
  const doc = document.createElement('span');
  doc.className = 'titlebar-doc';
  doc.setAttribute('data-tauri-drag-region', '');
  if (state.dirty) {
    const dot = document.createElement('span');
    dot.className = 'titlebar-dot';
    dot.textContent = '●';
    dot.setAttribute('data-tauri-drag-region', '');
    doc.append(dot, ' ');
  }
  doc.append(state.displayName);
  return [brand, document.createTextNode(' — '), doc];
}

type NativeWindow = import('@tauri-apps/api/window').Window;
/** 原生窗口句柄。动态模块只加载一次并复用：标题同步、最大化状态与窗口按钮都走同一个 Promise，
 *  避免启动时对同一个模块并发发起多次 import。 */
let nativeWindowPromise: Promise<NativeWindow> | undefined;
const nativeWindow = (): Promise<NativeWindow> =>
  (nativeWindowPromise ??= import('@tauri-apps/api/window').then(module => module.getCurrentWindow()));

/** 初始化标题栏与窗口控制（纯 Web 环境降级为只更新页面标题、窗口按钮无操作）。 */
export function initTitlebar(getState: () => TitlebarState): void {
  applyHeaderLayout(cachedHeaderLayout()); // 首次绘制：早于设置 IPC，先按上次应用的布局排布
  const text = document.getElementById('titleText');
  if (!text) return;
  const inTauri = '__TAURI_INTERNALS__' in window;
  // 基准应用名：纯 Web 环境取页面初始标题；Tauri 环境以原生窗口的初始标题为准——隔离门禁构建会改写它，
  // 所以读回之前（base 为 null）不下发标题，免得把那一个标识盖掉。
  const pageTitle = document.title || 'ZiEdit'; // 先记下来：下面的 render 会改写 document.title
  // 页面重载时原生标题已经是上次写入的「应用名 — 文档名」，不能再当基准（否则每次重载多出一截）：
  // 首次读到的基准随窗口保存在 sessionStorage（重载保留、关窗即清），重载后直接复用，不必再读。
  let base: string | null = inTauri ? readStoredBaseTitle() : pageTitle;
  let lastNative = '';
  let nativeQueue: Promise<unknown> = Promise.resolve();
  const pushNative = (title: string): void => {
    if (base === null || title === lastNative) return; // 刷新很频繁：只在标题变化时下发
    lastNative = title;
    nativeQueue = nativeQueue
      .then(async () => (await nativeWindow()).setTitle(title))
      .catch(err => console.warn('set_title', String(err)));
  };
  const render = (): void => {
    const state = getState();
    const layout = document.documentElement.getAttribute(HEADER_LAYOUT_ATTR);
    text.replaceChildren(...titleNodes(layout, state));
    // 紧凑布局的标题区只显示品牌名，不再用完整路径作悬停提示（文件名不在顶栏出现）；经典布局照旧。
    text.title = layout === 'classic' ? state.fullPath ?? '' : '';
    const title = windowTitleOf(base ?? 'ZiEdit', state);
    document.title = title;
    pushNative(title);
  };
  render();
  // 由 app 在标签变化时调用（挂在 window 上避免循环依赖）
  (window as unknown as { __ZiEditTitleRefresh?: () => void }).__ZiEditTitleRefresh = render;

  // 窗口控制三键：type 与无障碍名称常驻（悬停提示被自定义气泡临时改写时不丢名称）。
  const min = document.getElementById('winMin');
  const max = document.getElementById('winMax');
  const close = document.getElementById('winClose');
  let maximized = false;
  let shownMaximized: boolean | null = null;
  const label = (button: Element | null, text: string): void => {
    if (!button) return;
    button.setAttribute('title', text);
    button.setAttribute('aria-label', text);
  };
  const applyMaximized = (): void => {
    if (!max || shownMaximized === maximized) return;
    shownMaximized = maximized;
    max.innerHTML = icon(maximized ? 'winRestore' : 'winMaximize', 's10');
  };
  const titles = (): void => {
    label(min, t('win.min'));
    label(max, t(maximized ? 'win.restore' : 'win.max'));
    label(close, t('win.close'));
    const resize = document.getElementById('sbResize');
    if (resize) resize.setAttribute('title', t('win.dragResize'));
    applyMaximized();
  };
  const syncMaximized = (): void => {
    if (!inTauri) return;
    void nativeWindow().then(win => win.isMaximized()).then(
      now => { maximized = now; titles(); },
      () => { /* 读不到最大化状态：保持当前图标，按钮功能不受影响 */ },
    );
  };
  // 尺寸事件在拖动调整大小时每秒连发数十个：逐个查询原生状态既浪费又无意义（拖动中最大化状态不变）。
  // 节流：距上次查询超过间隔才立刻查，否则只在这一段连发之后补查一次——首尾状态都准，查询次数有上限。
  const RESIZE_SYNC_INTERVAL = 120;
  let lastResizeSync = -Infinity;
  let resizeTimer: ReturnType<typeof setTimeout> | undefined;
  const syncMaximizedThrottled = (): void => {
    const wait = RESIZE_SYNC_INTERVAL - (Date.now() - lastResizeSync);
    if (wait <= 0) { lastResizeSync = Date.now(); syncMaximized(); return; }
    if (resizeTimer !== undefined) return;
    resizeTimer = setTimeout(() => { resizeTimer = undefined; lastResizeSync = Date.now(); syncMaximized(); }, wait);
  };
  const winAction = async (action: 'minimize' | 'toggleMaximize' | 'close'): Promise<void> => {
    if (!inTauri) return;
    const win = await nativeWindow();
    await win[action]();
    if (action === 'toggleMaximize') syncMaximized();
  };
  titles();
  (window as unknown as { __ZiEditChromeTitles?: () => void }).__ZiEditChromeTitles = titles;
  // 窗口控制按钮的失败不留成未处理拒绝（与本文件其余 nativeWindow 调用同一口径）
  const control = (action: 'minimize' | 'toggleMaximize' | 'close') => (): void => {
    winAction(action).catch(err => console.warn('window_action', String(err)));
  };
  min?.addEventListener('click', control('minimize'));
  max?.addEventListener('click', control('toggleMaximize'));
  close?.addEventListener('click', control('close'));
  if (inTauri) {
    void nativeWindow().then(win => {
      // 尺寸事件涵盖全部最大化 / 还原入口：双击标题栏、系统菜单、拖到屏幕边缘、点按钮。
      void win.onResized(() => syncMaximizedThrottled())
        .then(() => syncMaximized())
        .catch(err => console.warn('window_resize_listen', String(err)));
      if (base !== null) return; // 基准应用名已知（页面重载后复用）：不必再读原生标题
      void win.title().then(
        title => { base = title || 'ZiEdit'; storeBaseTitle(base); render(); },
        err => {
          console.warn('window_title_read', String(err));
          base = pageTitle; // 读不到原生标题：退回页面初始标题，标题同步照常工作（不记存，下次重载再试）
          render();
        },
      );
    }).catch(err => console.warn('window_api_unavailable', String(err)));
  }
}

/** 原生窗口初始标题（= 应用名）第一次读到后随窗口保存在这里：页面重载时原生标题已是动态标题，只能从这里取回。 */
const BASE_TITLE_KEY = 'ZiEdit-base-window-title';
function readStoredBaseTitle(): string | null {
  try {
    return sessionStorage.getItem(BASE_TITLE_KEY);
  } catch {
    return null; // 存储不可用：每次重载都重新读原生标题
  }
}
function storeBaseTitle(value: string): void {
  try {
    sessionStorage.setItem(BASE_TITLE_KEY, value);
  } catch {
    /* 存储不可用：退化为每次重载重新读原生标题 */
  }
}

export function refreshTitlebar(): void {
  (window as unknown as { __ZiEditTitleRefresh?: () => void }).__ZiEditTitleRefresh?.();
  (window as unknown as { __ZiEditChromeTitles?: () => void }).__ZiEditChromeTitles?.();
}
