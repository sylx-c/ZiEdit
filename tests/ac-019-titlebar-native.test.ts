// @vitest-environment jsdom
// 标题栏与原生窗口的同步：系统窗口标题（任务栏 / Alt+Tab / 读屏）与最大化 / 还原双态。
// 这里直接装载真实的 chrome（正常 import，嵌套的动态 import 才会落到窗口替身上）；壳层行为夹具把
// initTitlebar 换成了空实现，所以本文件不走夹具，骨架取自 index.html 的真实正文。
import { required } from './required';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const native = vi.hoisted(() => ({
  /** 当前原生窗口标题（随 setTitle 更新） */
  nativeTitle: 'ZiEdit',
  maximized: false,
  /** isMaximized() 被调用的次数（尺寸事件连发时的节流合并以此计数） */
  maximizedCalls: 0,
  /** setTitle 的下发序列 */
  titles: [] as string[],
  resized: null as null | (() => void),
  /** 为真时 title() 挂起到 releaseTitle 被调用，用来验证「读回初始标题前不下发」 */
  holdTitle: false,
  releaseTitle: null as null | (() => void),
  /** 让 title() / setTitle() / isMaximized() 以给定错误失败 */
  titleError: null as unknown,
  setTitleError: null as unknown,
  maximizedError: null as unknown,
}));
vi.mock('@tauri-apps/api/window', () => ({
  getCurrentWindow: () => ({
    onCloseRequested: async () => () => {},
    onResized: async (cb: () => void) => { native.resized = cb; return () => { native.resized = null; }; },
    isMaximized: async (): Promise<boolean> => {
      native.maximizedCalls += 1;
      if (native.maximizedError) throw native.maximizedError;
      return native.maximized;
    },
    toggleMaximize: async () => { native.maximized = !native.maximized; },
    minimize: async () => {},
    close: async () => {},
    title: async (): Promise<string> => {
      if (native.holdTitle) await new Promise<void>(resolve => { native.releaseTitle = resolve; });
      if (native.titleError) throw native.titleError;
      return native.nativeTitle;
    },
    // 与真实窗口一致：原生标题保留最后一次写入的值（页面重载不会把它复位）
    setTitle: async (value: string): Promise<void> => {
      if (native.setTitleError) throw native.setTitleError;
      native.titles.push(value);
      native.nativeTitle = value;
    },
  }),
}));
import { ICONS, initTitlebar, refreshTitlebar, RESIZE_SYNC_INTERVAL_MS, type TitlebarState } from '../src/shell/chrome';
import { setLang, t } from '../src/common/i18n';

const INDEX_BODY = required(required(/<body\b[^>]*>([\s\S]*?)<script\b/.exec(readFileSync(path.resolve('index.html'), 'utf8')))[1]);
const state = (displayName: string | null, dirty = false): TitlebarState => ({ displayName, dirty, fullPath: null });
/** 原生窗口调用经动态 import 与若干层 promise 落地：让出微任务与宏任务 */
const settleNative = async (): Promise<void> => {
  for (let i = 0; i < 6; i++) {
    for (let j = 0; j < 20; j++) await Promise.resolve();
    await new Promise<void>(resolve => setTimeout(resolve, 0));
  }
};

beforeEach(() => {
  document.body.innerHTML = INDEX_BODY;
  (window as unknown as { __TAURI_INTERNALS__: object }).__TAURI_INTERNALS__ = {};
  Object.assign(native, { nativeTitle: 'ZiEdit', maximized: false, titles: [], resized: null, holdTitle: false, releaseTitle: null, titleError: null, setTitleError: null, maximizedError: null });
  sessionStorage.clear();
});
afterEach(() => {
  document.body.replaceChildren();
  sessionStorage.clear();
  delete (window as unknown as { __TAURI_INTERNALS__?: object }).__TAURI_INTERNALS__;
  delete (window as unknown as { __ZiEditTitleRefresh?: unknown }).__ZiEditTitleRefresh;
  delete (window as unknown as { __ZiEditChromeTitles?: unknown }).__ZiEditChromeTitles;
  document.title = '';
  document.documentElement.removeAttribute('data-header-layout');
  localStorage.clear();
  setLang('zh-CN');
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('系统窗口标题同步', () => {
  it('以原生窗口的初始标题为基准（隔离构建的窗口标识不被改写），且只在变化时下发', async () => {
    native.nativeTitle = 'ZiEdit Gates';
    let current = state('a.md', true);
    initTitlebar(() => current);
    await settleNative();
    expect(document.title).toBe('ZiEdit Gates — ● a.md');
    expect(native.titles).toEqual(['ZiEdit Gates — ● a.md']);
    current = state('b.md');
    refreshTitlebar();
    refreshTitlebar(); // 重复刷新不重复下发
    await settleNative();
    expect(native.titles).toEqual(['ZiEdit Gates — ● a.md', 'ZiEdit Gates — b.md']);
    // 标题数据没变时的例行刷新（如切换语言后）不重复下发；顶栏标题区始终不显示文字
    refreshTitlebar();
    await settleNative();
    expect(required(document.getElementById('titleText')).textContent).toBe('');
    expect(native.titles).toHaveLength(2);
    current = state(null);
    refreshTitlebar();
    await settleNative();
    expect(native.titles.at(-1)).toBe('ZiEdit Gates');
  });

  it('原生标题读回之前不下发（否则会把隔离构建的窗口标识盖掉）', async () => {
    native.holdTitle = true;
    native.nativeTitle = 'ZiEdit Gates';
    let current = state('a.md');
    initTitlebar(() => current);
    await settleNative();
    expect(native.titles).toEqual([]);
    current = state('b.md');
    refreshTitlebar();
    await settleNative();
    expect(native.titles).toEqual([]);
    required(native.releaseTitle)();
    await settleNative();
    expect(native.titles).toEqual(['ZiEdit Gates — b.md']); // 读回后按最新状态补发一次
  });

  it('读不到原生标题：退回页面初始标题，同步照常工作', async () => {
    native.titleError = new Error('window.title not allowed');
    document.title = 'ZiEdit';
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    initTitlebar(() => state('a.md'));
    await settleNative();
    expect(document.title).toBe('ZiEdit — a.md');
    expect(native.titles).toEqual(['ZiEdit — a.md']);
    expect(warn).toHaveBeenCalledWith('window_title_read', 'Error: window.title not allowed');
  });

  it('某次下发失败不拖垮后续同步（权限缺失时告警可见，页面标题不受影响）', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    native.setTitleError = new Error('window.set_title not allowed');
    let current = state('a.md');
    initTitlebar(() => current);
    await settleNative();
    expect(warn).toHaveBeenCalledWith('set_title', 'Error: window.set_title not allowed');
    expect(document.title).toBe('ZiEdit — a.md');
    native.setTitleError = null;
    current = state('b.md');
    refreshTitlebar();
    await settleNative();
    expect(native.titles).toEqual(['ZiEdit — b.md']);
  });
});

describe('系统窗口标题同步与事件绑定', () => {
  it('页面重载后应用名不累积：原生标题已是上次写入的「应用名 — 文档名」时，重载后仍是「应用名 — 文档名」', async () => {
    native.nativeTitle = 'ZiEdit Gates';
    (window as unknown as { __TAURI_INTERNALS__: object }).__TAURI_INTERNALS__ = {};
    initTitlebar(() => state('a.md'));
    await settleNative();
    expect(native.nativeTitle).toBe('ZiEdit Gates — a.md');
    // 模拟页面重载：页面内状态清空，原生窗口标题与 sessionStorage 随窗口保留
    document.body.innerHTML = INDEX_BODY;
    document.title = '';
    initTitlebar(() => state('b.md'));
    await settleNative();
    expect(document.title).toBe('ZiEdit Gates — b.md');
    expect(native.titles.at(-1)).toBe('ZiEdit Gates — b.md');
    // 再重载一次同样不累积
    document.body.innerHTML = INDEX_BODY;
    document.title = '';
    initTitlebar(() => state(null));
    await settleNative();
    expect([document.title, native.nativeTitle]).toEqual(['ZiEdit Gates', 'ZiEdit Gates']);
  });

  it('基准应用名已知（重载后）时不必等原生读回：初始化即按它下发，不再等一轮往返', async () => {
    native.nativeTitle = 'ZiEdit Gates';
    (window as unknown as { __TAURI_INTERNALS__: object }).__TAURI_INTERNALS__ = {};
    initTitlebar(() => state('a.md'));
    await settleNative();
    native.holdTitle = true; // 重载后即便 title() 挂起也不该影响（不会再读）
    document.body.innerHTML = INDEX_BODY;
    document.title = '';
    native.titles.length = 0;
    initTitlebar(() => state('c.md'));
    await settleNative();
    expect(native.titles).toEqual(['ZiEdit Gates — c.md']);
    native.holdTitle = false;
  });
});

describe('最大化 / 还原双态', () => {
  it('图标、提示与无障碍名称随窗口状态切换（窗口尺寸事件与点击按钮都会同步）', async () => {
    initTitlebar(() => state(null));
    const max = required(document.getElementById('winMax'));
    /** jsdom 对「解析得到的」与「innerHTML 写入的」空元素序列化写法不同（<path></path> 对 <path/>），比对前统一 */
    const glyph = (): string => required(max.querySelector('svg')).innerHTML.replace(/>\s*<\/path>/g, '/>');
    const label = (): string => `${max.title}|${max.getAttribute('aria-label')}`;
    await settleNative();
    expect(glyph()).toBe(ICONS.winMaximize);
    expect(label()).toBe(`${t('win.max')}|${t('win.max')}`);
    expect(glyph()).not.toBe(ICONS.winRestore);

    native.maximized = true; // 双击标题栏 / 系统菜单 / 拖到屏幕边缘
    required(native.resized)();
    await settleNative();
    expect(glyph()).toBe(ICONS.winRestore);
    expect(label()).toBe(`${t('win.restore')}|${t('win.restore')}`);

    setLang('en-US'); // 语言切换保留双态
    refreshTitlebar();
    expect(label()).toBe('Restore|Restore');

    max.click(); // 点击按钮还原：窗口翻转状态，壳层随即同步
    await settleNative();
    expect(glyph()).toBe(ICONS.winMaximize);
    expect(label()).toBe('Maximize|Maximize');
  });

  it('读不到最大化状态时保持默认的最大化图标与提示，窗口按钮照常可用', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    native.maximizedError = new Error('window.is_maximized not allowed');
    initTitlebar(() => state(null));
    await settleNative();
    const max = required(document.getElementById('winMax'));
    expect(required(max.querySelector('svg')).innerHTML.replace(/>\s*<\/path>/g, '/>')).toBe(ICONS.winMaximize);
    expect(`${max.title}|${max.getAttribute('aria-label')}`).toBe(`${t('win.max')}|${t('win.max')}`);
    native.maximizedError = null;
    native.maximized = true;
    required(native.resized)(); // 之后恢复可读：状态照常跟上
    await settleNative();
    expect(max.title).toBe(t('win.restore'));
    expect(warn).not.toHaveBeenCalledWith('window_api_unavailable', expect.anything());
  });

  it('拖动调整窗口大小时尺寸事件连发：最大化状态的查询被节流合并（一段连发只查一两次），状态照常跟上', async () => {
    initTitlebar(() => state(null));
    await settleNative();
    const max = required(document.getElementById('winMax'));
    const glyph = (): string => required(max.querySelector('svg')).innerHTML.replace(/>\s*<\/path>/g, '/>');
    vi.useFakeTimers();
    const before = native.maximizedCalls;
    native.maximized = true;
    for (let i = 0; i < 40; i++) required(native.resized)(); // 一次拖动调整里的连发（每秒数十个尺寸事件）
    await vi.advanceTimersByTimeAsync(0); // 第一次尺寸事件立即同步原生状态
    expect(glyph()).toBe(ICONS.winRestore);
    await vi.advanceTimersByTimeAsync(RESIZE_SYNC_INTERVAL_MS); // 连发结束后的补查定时器到点
    expect(native.maximizedCalls - before, '修前：每个尺寸事件各查一次原生窗口').toBeLessThanOrEqual(2);
    expect(glyph()).toBe(ICONS.winRestore);
    const settledCalls = native.maximizedCalls;
    await vi.advanceTimersByTimeAsync(RESIZE_SYNC_INTERVAL_MS); // 补查完成后不再累加查询
    expect(native.maximizedCalls).toBe(settledCalls);
    expect(native.maximizedCalls - before).toBeLessThanOrEqual(2);
  });
});
