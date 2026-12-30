// titlebar —— 单行合并标题栏与系统窗口标题同步
// 依赖方向：icons ← titlebar；标题刷新经模块级回调注册，不在 window 挂载全局私有属性。

import { t } from '../common/i18n';
import { icon } from './icons';

// ── 窗口头部布局 ──
// 1.0 起恒为单行合并标题栏：首行 品牌 + 六个主菜单 + 窗口控制，次行工具栏；菜单栏整段是拖拽区，
// 顶栏标题区不放文字、也不设悬停路径。历史 settings.json 里的 headerLayout（含 'classic'）读入即丢弃
// （见 common/ipc.ts 的退役键清单），这里没有任何布局分支。

// ── 标题栏：标题与系统窗口标题 ──
// 拖拽区只保留品牌名 ZiEdit 与主菜单，不显示当前文档名（文件名由标签栏承载，避免顶栏重复）；
// 系统窗口标题（任务栏 / Alt+Tab / 读屏）恒为「应用名 — [● ]文档名」，应用名沿用窗口的初始标题。
/** 标题栏与系统窗口标题的呈现输入：displayName 为消歧后的显示名（无标签时为 null）；
 *  fullPath 是真实磁盘路径；伪标签与空状态为 null。 */
export interface TitlebarState { displayName: string | null; dirty: boolean; fullPath: string | null }

export const RESIZE_SYNC_INTERVAL_MS = 120;

const UNSAVED_MARK = '● ';

let titleRefreshCallback: (() => void) | null = null;
let chromeTitlesCallback: (() => void) | null = null;
let unlistenResized: (() => void) | null = null;
let titlebarInitEpoch = 0;

/** 卸载当前标题栏的模块级回调与窗口尺寸监听（单测或重复初始化时调用）。 */
export function disposeTitlebar(): void {
  titlebarInitEpoch++;
  titleRefreshCallback = null;
  chromeTitlesCallback = null;
  const unlisten = unlistenResized;
  unlistenResized = null;
  unlisten?.();
}

/** 系统窗口标题：有文档为「应用名 — [● ]文档名」，无文档还原为应用名；应用名原样沿用，不写死。 */
export function windowTitleOf(base: string, state: TitlebarState): string {
  const { displayName, dirty } = state;
  return displayName === null ? base : `${base} — ${dirty ? UNSAVED_MARK : ''}${displayName}`;
}

type NativeWindow = import('@tauri-apps/api/window').Window;
/** 原生窗口句柄。动态模块只加载一次并复用：标题同步、最大化状态与窗口按钮都走同一个 Promise，
 *  避免启动时对同一个模块并发发起多次 import。 */
let nativeWindowPromise: Promise<NativeWindow> | undefined;
const nativeWindow = (): Promise<NativeWindow> =>
  (nativeWindowPromise ??= import('@tauri-apps/api/window').then(module => module.getCurrentWindow()));

/** 初始化标题栏与窗口控制（纯 Web 环境降级为只更新页面标题、窗口按钮无操作）。 */
export function initTitlebar(getState: () => TitlebarState): void {
  const text = document.getElementById('titleText');
  if (!text) return;
  disposeTitlebar();
  const epoch = titlebarInitEpoch;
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
    // 顶栏标题区不显示文字、不设悬停路径：文件名由标签栏承载，未保存态由标签圆点与系统标题承载。
    // 清空仍是幂等的一次写入：标题区在静态骨架里可能带着旧页面缓存留下的内容。
    text.replaceChildren();
    if (text.title) text.title = '';
    const title = windowTitleOf(base ?? 'ZiEdit', state);
    document.title = title;
    pushNative(title);
  };
  render();
  titleRefreshCallback = render;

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
    if (!inTauri || epoch !== titlebarInitEpoch) return;
    void nativeWindow().then(win => win.isMaximized()).then(
      now => {
        if (epoch !== titlebarInitEpoch) return;
        maximized = now;
        titles();
      },
      () => { /* 读不到最大化状态：保持当前图标，按钮功能不受影响 */ },
    );
  };
  // 尺寸事件在拖动调整大小时每秒连发数十个：逐个查询原生状态既浪费又无意义（拖动中最大化状态不变）。
  // 节流：距上次查询超过间隔才立刻查，否则只在这一段连发之后补查一次——首尾状态都准，查询次数有上限。
  let lastResizeSync = -Infinity;
  let resizeTimer: ReturnType<typeof setTimeout> | undefined;
  const syncMaximizedThrottled = (): void => {
    const wait = RESIZE_SYNC_INTERVAL_MS - (Date.now() - lastResizeSync);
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
  chromeTitlesCallback = titles;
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
        .then(unlisten => {
          if (epoch !== titlebarInitEpoch) {
            unlisten();
            return;
          }
          unlistenResized = unlisten;
          syncMaximized();
        })
        .catch(err => console.warn('window_resize_listen', String(err)));
      if (base !== null) return; // 基准应用名已知（页面重载后复用）：不必再读原生标题
      void win.title().then(
        title => {
          if (epoch !== titlebarInitEpoch) return;
          base = title || 'ZiEdit';
          storeBaseTitle(base);
          render();
        },
        err => {
          if (epoch !== titlebarInitEpoch) return;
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
  titleRefreshCallback?.();
  chromeTitlesCallback?.();
}
