// @vitest-environment jsdom
import { required } from './required';
import { readGlobalStyles } from './styles-source';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../src/common/ipc', () => ({
  compareOpen: vi.fn(),
  compareDetail: vi.fn(async () => [[], []]),
  compareSearch: vi.fn(async () => ({ matches: [], truncated: false })),
  textLines: vi.fn(async () => []),
  fileStat: vi.fn(async () => ({ modifiedMs: 0, len: 0 })),
  openFile: vi.fn(async (p: string) => ({ path: p, route: 'text', language: 'Markdown', len: 32, modifiedMs: 1 })),
  textReadAll: vi.fn(async () => ''),
  docxRevisionReport: vi.fn(async () => ({ records: [], total: 0, truncated: false })),
  xlsxOpen: vi.fn(async () => ({ sheets: [] })),
  xlsxDiff: vi.fn(async () => ({ diffs: [], groups: [] })),
  xlsxRecords: vi.fn(async () => ({ records: [], total: 0 })),
}));
vi.mock('../src/shell/chrome', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/shell/chrome')>();
  return {
    ...actual,
    overlayDialog: (_title: string, body?: HTMLElement) => {
      const d = document.createElement('div') as HTMLDivElement & { close?: () => void };
      if (body) d.append(body);
      d.close = () => d.remove();
      return d;
    },
  };
});
vi.mock('../src/shell/panels', () => ({ normalizeSaveDialog: vi.fn(), encodeConvertDialog: vi.fn() }));

import { CompareView, panePixelWidth } from '../src/compare-view/view';
import { ROW_H, ROW_PAGE, cmpFontPx } from '../src/compare-view/layout';
import { createActionRegistry, type ActionRegistryCtx } from '../src/shell/action-registry';
import { compareDetail, compareOpen, docxRevisionReport, fileStat, xlsxDiff } from '../src/common/ipc';
const appCss = readGlobalStyles();
import { errorText, t } from '../src/common/i18n';
import { yieldToBrowser } from '../src/common/yield';

/** 底部双横滚条某侧哑元的当前宽度（px） */
const dummyWidth = (side: 'a' | 'b'): number =>
  Number.parseFloat(required(host.querySelector<HTMLElement>(`.cmp-hscroll.${side} .cmp-hscroll-dummy`)).style.width);
/** 应用样式表（真实 styles.css）的顶层样式规则：按选择器文本取声明。 */
function appStyleRules(): CSSStyleRule[] {
  const style = document.createElement('style');
  style.textContent = appCss;
  document.head.append(style);
  try {
    return [...required(style.sheet).cssRules].filter((rule): rule is CSSStyleRule => rule.type === CSSRule.STYLE_RULE);
  } finally {
    style.remove();
  }
}
const meta = (path: string) => ({ path, encoding: 'UTF-8', bom: '', eol: 'LF', lines: 2, len: 8 });

/** 注册表创建时会读 ctx 的一批成员；与对比布局无关的成员一律给一个「什么都行」的替身。 */
function anything(): object {
  return new Proxy(function stub() { /* 调用也返回替身 */ }, {
    get: (_target, key) => (typeof key === 'symbol' || key === 'then' ? undefined : anything()),
    apply: () => anything(),
    construct: () => anything(),
  });
}
/** 用壳层真实动作注册表驱动对比布局，验证动作自己把偏好交给视图保存。 */
const stopPolling: Array<() => void> = [];
function compareRegistry(view: CompareView) {
  const tab = { path: 'compare://a|b', route: 'text', language: null };
  const given: Record<string, unknown> = {
    activeTab: () => tab,
    activity: {
      current: {
        instance: view,
        providers: { compare: {}, toggles: { wrap: () => view.isWrapOn(), onlyDiff: () => view.isOnlyDiffOn(), layout: () => view.currentLayout() } },
        pending: false,
      },
      pending: false,
    },
    settings: { readOnlyMode: false },
    tabLock: new Set(), modeLock: new Map(), fileSizes: new Map(),
    modeOf: () => 'edit', refreshViewCommands: vi.fn(),
    cmpView: view, store: { tabs: [], active: () => tab },
  };
  const ctx = new Proxy({
    ...given, state: given, chrome: given, docs: { store: { sizes: given.fileSizes, deleted: new Set<string>() } },
  } as Record<string, unknown>, { get: (target, key) => (key in target ? target[key as string] : anything()) }) as unknown as ActionRegistryCtx;
  const actions = createActionRegistry(ctx);
  stopPolling.push(actions.disposeExternalPoll);
  return actions.reg;
}

let host: HTMLElement;
beforeEach(() => {
  vi.clearAllMocks();
  host = document.createElement('div');
  document.body.append(host);
});
afterEach(() => {
  for (const stop of stopPolling.splice(0)) stop();
  host.remove();
});

async function mount(onJump = vi.fn()): Promise<CompareView> {
  vi.mocked(compareOpen).mockResolvedValue({
    binary: false,
    inputState: { aMtimeMs: 0, aSize: 0, bMtimeMs: 0, bSize: 0 },
    blocks: [
      { kind: 'replace', aStart: 1, aEnd: 1, bStart: 1, bEnd: 1, aw: [600], bw: [120] },
      { kind: 'equal', aStart: 2, aEnd: 40, bStart: 2, bEnd: 40 },
      { kind: 'insert', aStart: 41, aEnd: 40, bStart: 41, bEnd: 41 },
    ],
    metaA: meta('C:/a.txt'), metaB: meta('C:/b.txt'),
    encMarksA: [], encMarksB: [], degraded: false, revisions: false,
  } as never);
  const view = new CompareView(host, 'C:/a.txt', 'C:/b.txt', { onClose: vi.fn(), onStatus: vi.fn(), flash: vi.fn(), onJump });
  await yieldToBrowser();
  const scroller = required(host.querySelector<HTMLElement>('.cmp-scroller'));
  Object.defineProperty(scroller, 'clientHeight', { value: 4000, configurable: true });
  view.setFontSize(13);
  await yieldToBrowser();
  return view;
}

describe('对比视图行为', () => {
  it('单击行号跳转，单击文本不跳转，右键菜单有两项', async () => {
    const onJump = vi.fn();
    await mount(onJump);
    const line = required(host.querySelector<HTMLElement>('.cmp-ln.cmp-jump'));
    line.click();
    expect(onJump).toHaveBeenCalledWith('C:/a.txt', 1);
    const text = required(host.querySelector<HTMLElement>('.cmp-tx'));
    text.click();
    expect(onJump).toHaveBeenCalledTimes(1);
    text.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true }));
    // 右键菜单走应用统一的上下文菜单（与其余右键同一主题、键盘导航和定位）
    const menu = required(document.querySelector<HTMLElement>('.ctx-menu'));
    expect(menu, '右键应弹出上下文菜单').toBeTruthy();
    expect([...menu.querySelectorAll('.ctx-label')].map(b => b.textContent)).toEqual([t('cmp.jumpLine'), t('cmp.copyLine')]);
    expect(document.querySelector('.cmp-row-menu')).toBeNull();
  });

  it('统一视图同样单击行号跳转，单击文本不跳转', async () => {
    const onJump = vi.fn();
    const view = await mount(onJump);
    view.setLayout('unified');
    await yieldToBrowser();
    const line = required(host.querySelector<HTMLElement>('.cmp-unified .cmp-ln.cmp-jump'));
    line.click();
    expect(onJump).toHaveBeenCalledWith('C:/a.txt', 1);
    const text = required(host.querySelector<HTMLElement>('.cmp-unified .cmp-tx'));
    text.click();
    expect(onJump).toHaveBeenCalledTimes(1);
    text.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
    expect(onJump).toHaveBeenCalledTimes(2);
  });

  it('并排查找会标出 B 侧命中，不只标 A 侧', async () => {
    const view = await mount();
    const state = view as unknown as {
      findHits: Array<{ side: 'a' | 'b'; line: number }>;
      findAt: number;
      findNeedle: string;
      render: () => void;
    };
    state.findHits = [{ side: 'b', line: 1 }];
    state.findAt = 0;
    state.findNeedle = 'keep';
    state.render();
    expect(host.querySelector('.cmp-row.cmp-hit')).toBeTruthy();
    expect(host.querySelector('.cmp-row.cmp-hit-cur')).toBeTruthy();
  });

  it('折叠相同块里的查找命中会展开并滚到命中行', async () => {
    const view = await mount();
    const scroller = host.querySelector<HTMLElement>('.cmp-scroller') as HTMLElement;
    const state = view as unknown as {
      findHits: Array<{ side: 'a' | 'b'; line: number }>;
      findAt: number;
      revealFindHit: () => void;
    };
    state.findHits = [{ side: 'a', line: 20 }];
    state.findAt = 0;
    state.revealFindHit();
    await yieldToBrowser();
    expect(host.querySelector('.cmp-skip')).toBeNull();
    expect(scroller.scrollTop).toBeGreaterThan(0);
  });

  it('统一视图即使没有行宽计量也显示两侧文本', async () => {
    vi.mocked(compareDetail).mockResolvedValue([
      [{ no: 1, text: '旧行', lineCat: 'encoding', spans: [] }],
      [{ no: 1, text: '新行', lineCat: 'encoding', spans: [] }],
    ] as never);
    const view = await mount();
    view.setLayout('unified');
    // 等统一视图回填新旧文本
    await vi.waitFor(() => {
      expect(host.textContent).toContain('旧行');
      expect(host.textContent).toContain('新行');
    });
    const text = host.textContent ?? '';
    expect(text).toContain('旧行');
    expect(text).toContain('新行');
    expect(host.querySelector('.cmp-unified.cat-encoding, .cmp-unified .cat-encoding')).toBeTruthy();
  });

  it('统一视图折行纠偏量的是文本内层：多轮纠偏后行高不再逐轮增长', async () => {
    vi.mocked(compareOpen).mockResolvedValue({
      binary: false,
      inputState: { aMtimeMs: 0, aSize: 0, bMtimeMs: 0, bSize: 0 },
      blocks: [{ kind: 'replace', aStart: 1, aEnd: 1, bStart: 1, bEnd: 1 }],
      metaA: meta('C:/a.txt'), metaB: meta('C:/b.txt'),
      encMarksA: [], encMarksB: [], degraded: false, revisions: false,
    } as never);
    vi.mocked(compareDetail).mockResolvedValue([
      [{ no: 1, text: '很长的旧行', lineCat: 'content', spans: [] }],
      [{ no: 1, text: '很长的新行', lineCat: 'content', spans: [] }],
    ] as never);
    const view = new CompareView(host, 'C:/a.txt', 'C:/b.txt', { onClose: vi.fn(), onStatus: vi.fn(), flash: vi.fn() });
    await yieldToBrowser();
    const scroller = required(host.querySelector<HTMLElement>('.cmp-scroller'));
    Object.defineProperty(scroller, 'clientHeight', { value: 400, configurable: true });
    const proto = HTMLElement.prototype;
    const priorHeight = Object.getOwnPropertyDescriptor(proto, 'offsetHeight');
    const priorScroll = Object.getOwnPropertyDescriptor(proto, 'scrollHeight');
    // 模拟真实布局：文本内层的高度是内容的自然高度（不随行盒固定高度变化），
    // 文本格随行拉伸，高度等于行盒已赋值的高度。
    Object.defineProperty(proto, 'offsetHeight', {
      configurable: true,
      get() {
        const el = this as HTMLElement;
        if (el.classList?.contains('cmp-tx-in')) return 40;
        if (el.classList?.contains('cmp-tx')) {
          const row = el.closest('.cmp-row') as HTMLElement | null;
          return Number.parseFloat(row?.style.height ?? '0') || 0;
        }
        return 0;
      },
    });
    Object.defineProperty(proto, 'scrollHeight', {
      configurable: true,
      get() {
        const el = this as HTMLElement;
        if (el.classList?.contains('cmp-tx-in')) return 40;
        if (el.classList?.contains('cmp-tx')) {
          const row = el.closest('.cmp-row') as HTMLElement | null;
          return Number.parseFloat(row?.style.height ?? '0') || 0;
        }
        return 0;
      },
    });
    try {
      view.setLayout('unified');
      view.setWrap(true);
      const rowHeight = (): number => Number.parseFloat(host.querySelector<HTMLElement>('.cmp-unified')?.style.height ?? '0');
      // 等统一视图行高完成实测纠偏
      await vi.waitFor(() => expect(rowHeight()).toBeGreaterThan(20));
      const first = rowHeight();
      expect(first, '统一视图行应按文本内层自然高度纠偏').toBeGreaterThan(20);
      // 再走几轮回填（缓存命中）：纠偏每次都量同一段文字，行高不得再涨
      const rerender = view as unknown as { render: () => void };
      for (let i = 0; i < 5; i++) {
        rerender.render();
        await yieldToBrowser();
      }
      expect(rowHeight(), '重复纠偏后行高不得逐轮增长').toBe(first);
      view.destroy();
    } finally {
      if (priorHeight) Object.defineProperty(proto, 'offsetHeight', priorHeight);
      else delete (proto as unknown as { offsetHeight?: number }).offsetHeight;
      if (priorScroll) Object.defineProperty(proto, 'scrollHeight', priorScroll);
      else delete (proto as unknown as { scrollHeight?: number }).scrollHeight;
    }
  });

  it('并排对比缺行宽时按实测高度撑开，不维持单行', async () => {
    vi.mocked(compareOpen).mockResolvedValue({
      binary: false,
      inputState: { aMtimeMs: 0, aSize: 0, bMtimeMs: 0, bSize: 0 },
      blocks: [{ kind: 'replace', aStart: 1, aEnd: 1, bStart: 1, bEnd: 1 }],
      metaA: meta('C:/a.txt'), metaB: meta('C:/b.txt'),
      encMarksA: [], encMarksB: [], degraded: false, revisions: false,
    } as never);
    vi.mocked(compareDetail).mockResolvedValue([
      [{ no: 1, text: '很长的旧行', lineCat: 'content', spans: [] }],
      [{ no: 1, text: '很长的新行', lineCat: 'content', spans: [] }],
    ] as never);
    const view = new CompareView(host, 'C:/a.txt', 'C:/b.txt', { onClose: vi.fn(), onStatus: vi.fn(), flash: vi.fn() });
    await yieldToBrowser();
    const scroller = required(host.querySelector<HTMLElement>('.cmp-scroller'));
    Object.defineProperty(scroller, 'clientHeight', { value: 400, configurable: true });
    const proto = HTMLElement.prototype;
    const prior = Object.getOwnPropertyDescriptor(proto, 'scrollHeight');
    Object.defineProperty(proto, 'scrollHeight', {
      configurable: true,
      get() { return this.classList?.contains('cmp-row') ? 64 : 0; },
    });
    try {
      view.setWrap(true);
      await yieldToBrowser();
      expect(Number.parseFloat(host.querySelector<HTMLElement>('.cmp-row')?.style.height ?? '0')).toBeGreaterThan(20);
    } finally {
      if (prior) Object.defineProperty(proto, 'scrollHeight', prior);
      else delete (proto as unknown as { scrollHeight?: number }).scrollHeight;
    }
  });
  it('折行下宿主变宽变窄（停靠清单开合、侧栏收展）后按新宽度重测行高：变窄不再裁行，变宽不留旧空白', async () => {
    vi.mocked(compareOpen).mockResolvedValue({
      binary: false,
      inputState: { aMtimeMs: 0, aSize: 0, bMtimeMs: 0, bSize: 0 },
      blocks: [{ kind: 'replace', aStart: 1, aEnd: 1, bStart: 1, bEnd: 1 }],
      metaA: meta('C:/a.txt'), metaB: meta('C:/b.txt'),
      encMarksA: [], encMarksB: [], degraded: false, revisions: false,
    } as never);
    vi.mocked(compareDetail).mockResolvedValue([
      [{ no: 1, text: '很长的旧行', lineCat: 'content', spans: [] }],
      [{ no: 1, text: '很长的新行', lineCat: 'content', spans: [] }],
    ] as never);
    const view = new CompareView(host, 'C:/a.txt', 'C:/b.txt', { onClose: vi.fn(), onStatus: vi.fn(), flash: vi.fn() });
    await yieldToBrowser();
    const scroller = required(host.querySelector<HTMLElement>('.cmp-scroller'));
    Object.defineProperty(scroller, 'clientHeight', { value: 400, configurable: true });
    const proto = HTMLElement.prototype;
    const priorHeight = Object.getOwnPropertyDescriptor(proto, 'scrollHeight');
    // jsdom 不做布局：折行行需要的高度由用例给（模拟同一行在不同宽度下折出的行数）
    let needed = 64;
    Object.defineProperty(proto, 'scrollHeight', {
      configurable: true,
      get() { return this.classList?.contains('cmp-row') ? needed : 0; },
    });
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback): number => { callback(0); return 0; });
    const rowHeight = (): number => Number.parseFloat(host.querySelector<HTMLElement>('.cmp-row')?.style.height ?? '0');
    try {
      view.setWrap(true);
      await yieldToBrowser();
      expect(rowHeight()).toBe(64);
      // 停靠清单打开、宿主变窄：同一行折出的高度翻倍
      needed = 128;
      window.dispatchEvent(new Event('resize'));
      await yieldToBrowser();
      expect(rowHeight()).toBe(128);
      // 停靠清单收起、宿主变宽：旧宽度量出的 128 不再保留
      needed = 40;
      window.dispatchEvent(new Event('resize'));
      await yieldToBrowser();
      expect(rowHeight()).toBe(40);
      view.destroy();
    } finally {
      vi.unstubAllGlobals();
      if (priorHeight) Object.defineProperty(proto, 'scrollHeight', priorHeight);
      else delete (proto as unknown as { scrollHeight?: number }).scrollHeight;
    }
  });

  it('关闭折行：并排视图正文网格取滚动区可视宽（长行交给底部双横滚条，B 栏不被宽画布挤出视口）', async () => {
    vi.mocked(compareOpen).mockResolvedValue({
      binary: false,
      inputState: { aMtimeMs: 0, aSize: 0, bMtimeMs: 0, bSize: 0 },
      blocks: [{ kind: 'replace', aStart: 1, aEnd: 1, bStart: 1, bEnd: 1, aw: [20000], bw: [8000] }],
      metaA: meta('C:/a.txt'), metaB: meta('C:/b.txt'),
      encMarksA: [], encMarksB: [], degraded: false, revisions: false,
    } as never);
    const view = new CompareView(host, 'C:/a.txt', 'C:/b.txt', { onClose: vi.fn(), onStatus: vi.fn(), flash: vi.fn() });
    await yieldToBrowser();
    view.setWrap(false);
    expect(host.classList.contains('cmp-nowrap')).toBe(true);
    expect(host.classList.contains('cmp-hs-on')).toBe(true);
    // 正文网格不设整幅内容宽：块级自适应宽度 = 滚动区可视宽（占宽的原生纵向滚动条已扣除）
    expect(required(host.querySelector<HTMLElement>('.cmp-sizer')).style.width).toBe('');
    // 内容宽只写进 A/B 两条哑元：长行经底部双横滚条滚出，不被省略号截断
    expect(dummyWidth('a')).toBe(panePixelWidth(20_000));
    expect(dummyWidth('b')).toBe(panePixelWidth(8000));
    // 统一视图仍是整幅内容宽画布（两栏同宽，取两侧最大行宽的同一个值）
    view.setLayout('unified');
    expect(Number.parseFloat(required(host.querySelector<HTMLElement>('.cmp-sizer')).style.width))
      .toBe(48 + panePixelWidth(20_000) + 30 + 48 + panePixelWidth(20_000));
    view.destroy();
  });

  it('全部展开后相同块不再是折叠条，全部折叠后恢复', async () => {
    const view = await mount();
    const kinds = [...host.querySelectorAll('.cmp-block')].map(el => el.className).join('|');
    expect(kinds).toContain('equal');
    view.expandAll();
    await yieldToBrowser();
    expect(host.querySelector('.cmp-skip')).toBeNull();
    view.collapseAll();
    await yieldToBrowser();
    expect(host.querySelector('.cmp-skip')).toBeTruthy();
  });

  it('交换把两侧路径交给壳层回调', async () => {
    const view = await mount();
    const onSwap = vi.fn();
    (view as unknown as { opts: { onSwap: typeof onSwap } }).opts.onSwap = onSwap;
    view.swap();
    expect(onSwap).toHaveBeenCalledWith('C:/a.txt', 'C:/b.txt');
  });

  it('折行、统一视图和偏好回调', async () => {
    const view = await mount();
    const onPrefs = vi.fn();
    (view as unknown as { opts: { onPrefs: typeof onPrefs } }).opts.onPrefs = onPrefs;
    view.setWrap(true);
    expect(host.querySelector('.cmp-tools')).toBeTruthy();
    const reg = compareRegistry(view);
    expect([reg.get('tbcmp.side')?.checked?.(), reg.get('tbcmp.unified')?.checked?.()]).toEqual([true, false]);
    expect(reg.run('tbcmp.unified')).toBe(true);
    expect([reg.get('tbcmp.side')?.checked?.(), reg.get('tbcmp.unified')?.checked?.()]).toEqual([false, true]);
    await yieldToBrowser();
    expect(host.querySelector('.cmp-row, .cmp-unified, .cmp-block')).toBeTruthy();
    expect(onPrefs).toHaveBeenLastCalledWith({ cmpLayout: 'unified', cmpWrap: true });
    expect(reg.run('tbcmp.side')).toBe(true);
    expect([reg.get('tbcmp.side')?.checked?.(), reg.get('tbcmp.unified')?.checked?.()]).toEqual([true, false]);
    expect(onPrefs).toHaveBeenLastCalledWith({ cmpLayout: 'side', cmpWrap: true });
    expect(reg.run('tbcmp.wrap')).toBe(true);
    expect(onPrefs).toHaveBeenLastCalledWith({ cmpLayout: 'side', cmpWrap: false });
  });

  it('重建后的公开方法经转发实例生效', async () => {
    const view = await mount();
    const next = await mount();
    (view as unknown as { reloaded: CompareView }).reloaded = next;
    view.setWrap(true);
    expect((next as unknown as { wrap: boolean }).wrap).toBe(true);
  });
});

describe('输入文件改写后的「重新加载」与开关读数', () => {
  const openResult = () => ({
    binary: false,
    inputState: { aMtimeMs: 0, aSize: 0, bMtimeMs: 0, bSize: 0 },
    blocks: [
      { kind: 'replace', aStart: 1, aEnd: 1, bStart: 1, bEnd: 1, aw: [600], bw: [120] },
      { kind: 'equal', aStart: 2, aEnd: 40, bStart: 2, bEnd: 40 },
    ],
    metaA: meta('C:/a.txt'), metaB: meta('C:/b.txt'),
    encMarksA: [], encMarksB: [], degraded: false, revisions: false,
  }) as never;
  /** 轮询走 2s 定时器：用假计时器装载（微任务与帧回调一并推进），用例结束恢复真实计时器。 */
  async function mountTimed(extra: Record<string, unknown> = {}): Promise<CompareView> {
    vi.useFakeTimers();
    vi.mocked(compareOpen).mockResolvedValue(openResult());
    const view = new CompareView(host, 'C:/a.txt', 'C:/b.txt', { onClose: vi.fn(), onStatus: vi.fn(), flash: vi.fn(), ...extra });
    await vi.advanceTimersByTimeAsync(60);
    return view;
  }
  const reloadButton = (): HTMLButtonElement | undefined =>
    [...host.querySelectorAll<HTMLButtonElement>('.cmp-headline button')].find(b => b.textContent === t('cmp.inputsChanged'));
  afterEach(() => vi.useRealTimers());

  it('宿主提供了重载回调：点「重新加载」只通知宿主一次，视图不自换实例、不销毁自己', async () => {
    const onReload = vi.fn();
    const view = await mountTimed({ onReload });
    vi.mocked(fileStat).mockResolvedValue({ modifiedMs: 5, len: 9 } as never);
    await vi.advanceTimersByTimeAsync(2100);
    expect(reloadButton(), '输入变化后应出现「重新加载」').toBeTruthy();
    required(reloadButton()).click();
    expect(onReload).toHaveBeenCalledTimes(1);
    expect(host.querySelector('.cmp-scroller'), '宿主接管重载：旧实例由宿主经路由拆除，视图自己不动').not.toBeNull();
    expect(view.isWrapOn()).toBe(false);
    view.destroy();
  });

  it('未提供回调（直接构造）：自换新实例，读数与调用转发到最新实例', async () => {
    const view = await mountTimed();
    vi.mocked(fileStat).mockResolvedValue({ modifiedMs: 5, len: 9 } as never);
    await vi.advanceTimersByTimeAsync(2100);
    required(reloadButton()).click();
    await vi.advanceTimersByTimeAsync(60);
    expect(host.querySelector('.cmp-scroller'), '新实例应重新铺出滚动区').not.toBeNull();
    expect(view.isWrapOn()).toBe(false);
    view.setWrap(true);
    expect(view.isWrapOn()).toBe(true);
    // 视图内只保留壳层工具栏没有的两个动作（规范化另存 / 编码转换另存）；布局 / 折行 / 仅看差异只在壳层工具栏
    expect([...host.querySelectorAll<HTMLButtonElement>('.cmp-tools .cmp-btn')].map(b => b.textContent)).toEqual([t('act.normalize'), t('act.encSave')]);
    view.destroy();
    expect(host.querySelector('.cmp-scroller')).toBeNull();
  });

  it('折行 / 仅看差异 / 布局变化通知宿主；这些开关只在壳层工具栏，视图内不再重复一排', async () => {
    const onStateChanged = vi.fn();
    const view = await mountTimed({ onStateChanged });
    expect([view.isWrapOn(), view.isOnlyDiffOn()]).toEqual([false, true]);
    const inView = (): string[] => [...host.querySelectorAll<HTMLButtonElement>('.cmp-tools .cmp-btn')].map(b => b.textContent);
    expect(inView()).toEqual([t('act.normalize'), t('act.encSave')]);
    view.setWrap(true);
    expect([view.isWrapOn(), onStateChanged.mock.calls.length]).toEqual([true, 1]);
    view.setLayout('unified');
    expect(onStateChanged.mock.calls.length).toBe(2);
    view.setOnlyDiff(false);
    expect([view.isOnlyDiffOn(), onStateChanged.mock.calls.length]).toEqual([false, 3]);
    // 从壳层切换后，视图内没有需要跟上的布局 / 折行 / 仅看差异按钮
    expect(inView()).toEqual([t('act.normalize'), t('act.encSave')]);
    expect(host.querySelector('.cmp-tools .cmp-btn.on')).toBeNull();
    view.destroy();
  });

  it('切换布局 / 折行 / 保存偏好不触碰类别过滤行：图例与筛选片都在，视图内不再有「仅看差异」', async () => {
    const view = await mountTimed();
    const chips = (): number => host.querySelectorAll('.cmp-tools .cmp-chip').length;
    expect(chips()).toBeGreaterThan(0);
    view.setWrap(true);
    view.setLayout('unified');
    view.savePrefs();
    expect(chips(), '修前：每次切换都把整行清空，筛选片随之消失，重开标签才回来').toBeGreaterThan(0);
    expect(host.querySelector('.cmp-tools .cmp-legend-label')).toBeTruthy();
    expect(host.querySelector('.cmp-tools .cmp-legend-note')).toBeTruthy();
    expect([...host.querySelectorAll<HTMLButtonElement>('.cmp-tools .cmp-btn')].some(b => b.textContent === t('cmp.onlyDiff'))).toBe(false);
    view.destroy();
  });

  it('「仅看差异」只由壳层工具栏承载：开关经 setOnlyDiff 生效，视图内没有它的按钮', async () => {
    const view = await mountTimed();
    expect(view.isOnlyDiffOn()).toBe(true);
    view.setOnlyDiff(false);
    expect(view.isOnlyDiffOn()).toBe(false);
    expect(host.querySelector('.cmp-tools .cmp-btn.on')).toBeNull();
    view.destroy();
  });
});

describe('大块按页渲染', () => {
  it('单块 48 万行且带行宽记录时布局与横滚都不抛异常，宽度按逐值最大值求出', async () => {
    // 单侧一个差异块携带几十万行宽度记录：宽度求最大值必须逐值循环，
    // 不能把数组展开成函数参数（参数超上限会直接抛错，对比正文无法初始化）
    const aw = Array.from({ length: 480_000 }, () => 12);
    aw[479_999] = 5000;
    vi.mocked(compareOpen).mockResolvedValue({
      binary: false,
      inputState: { aMtimeMs: 0, aSize: 0, bMtimeMs: 0, bSize: 0 },
      blocks: [{ kind: 'replace', aStart: 1, aEnd: 480_000, bStart: 1, bEnd: 480_000, aw, bw: [8] }],
      metaA: meta('C:/big.log'), metaB: meta('C:/small.log'),
      encMarksA: [], encMarksB: [], degraded: true, revisions: false,
    } as never);
    const view = new CompareView(host, 'C:/big.log', 'C:/small.txt', { onClose: vi.fn(), onStatus: vi.fn(), flash: vi.fn() });
    const scroller = required(host.querySelector<HTMLElement>('.cmp-scroller'));
    Object.defineProperty(scroller, 'clientHeight', { value: 800, configurable: true });
    await yieldToBrowser();
    expect(host.querySelector('.cmp-row'), '布局应完成初始化而不抛异常').toBeTruthy();
    // 关闭折行启用双横滚：哑元宽 = 最大行宽换算 + 文本格左右内边距，同样不得抛异常
    expect(() => view.setWrap(false)).not.toThrow();
    // 并排非折行：哑元宽 = 该侧最大行宽换算 + 文本格左右内边距（A 取 aw 最大 5000，B 取 bw 的 8），
    // 正文网格不设整幅内容宽
    expect(dummyWidth('a')).toBe(panePixelWidth(5000));
    expect(dummyWidth('b')).toBe(panePixelWidth(8));
    expect(required(host.querySelector<HTMLElement>('.cmp-sizer')).style.width).toBe('');
    // 统一非折行：单栏画布取两侧最大行宽的同一个值（aw 最大 5000）
    view.setLayout('unified');
    expect(Number.parseFloat(required(host.querySelector<HTMLElement>('.cmp-sizer')).style.width))
      .toBe(48 + panePixelWidth(5000) + 30 + 48 + panePixelWidth(5000));
    view.destroy();
  });

  it('几十万行的差异块只建视口所在那一页的行，取数也只取这一页的行区间', async () => {
    vi.mocked(compareOpen).mockResolvedValue({
      binary: false,
      inputState: { aMtimeMs: 0, aSize: 0, bMtimeMs: 0, bSize: 0 },
      // 大日志与小文件对比：引擎给出一整块替换（降级），此前整块 48 万行一次建完
      blocks: [{ kind: 'replace', aStart: 1, aEnd: 480598, bStart: 1, bEnd: 4 }],
      metaA: meta('C:/big.log'), metaB: meta('C:/small.txt'),
      encMarksA: [], encMarksB: [], degraded: true, revisions: false,
    } as never);
    const view = new CompareView(host, 'C:/big.log', 'C:/small.txt', { onClose: vi.fn(), onStatus: vi.fn(), flash: vi.fn() });
    const scroller = required(host.querySelector<HTMLElement>('.cmp-scroller'));
    Object.defineProperty(scroller, 'clientHeight', { value: 800, configurable: true });
    await yieldToBrowser();
    const rows = (): number => host.querySelectorAll('.cmp-row').length;
    /** 最近一次取详  情的行区间 [A 起, A 止, B 起, B 止] */
    const lastRange = (): unknown[] => required(vi.mocked(compareDetail).mock.calls.at(-1)).slice(2, 6);
    expect(rows()).toBe(ROW_PAGE);
    expect(lastRange()).toEqual([1, 200, 1, 4]);
    // 滚到第 30 万行附近：仍只有一页的行，取数落在对应的行区间；B 侧只有 4 行，窗口落在它之外时按空窗口传
    scroller.scrollTop = 300_010 * ROW_H;
    (view as unknown as { render: () => void }).render();
    await yieldToBrowser();
    expect(rows()).toBe(ROW_PAGE);
    expect(lastRange()).toEqual([300001, 300200, 0, 0]);
    expect(host.querySelector('.cmp-row .cmp-ln')?.textContent).toBe('300001');
    view.destroy();
  });
});

describe('修订报告停靠与开关', () => {
  async function mountDocxRev(): Promise<CompareView> {
    vi.mocked(compareOpen).mockResolvedValue({
      binary: false,
      inputState: { aMtimeMs: 0, aSize: 0, bMtimeMs: 0, bSize: 0 },
      blocks: [],
      metaA: meta('C:/a.docx'), metaB: meta('C:/b.docx'),
      encMarksA: [], encMarksB: [], degraded: false, revisions: true,
      officeA: 'docx', officeB: 'docx',
    } as never);
    vi.mocked(docxRevisionReport).mockResolvedValue({
      records: [{ kind: 'ins', author: '甲', date: '2026-01-01T00:00:00Z', text: '插入' }],
      total: 1, truncated: false,
    } as never);
    const view = new CompareView(host, 'C:/a.docx', 'C:/b.docx', { onClose: vi.fn(), onStatus: vi.fn(), flash: vi.fn() });
    await yieldToBrowser();
    return view;
  }

  it('修订报告接入停靠让位，头部有关闭按钮，重复点击切换收起', async () => {
    const view = await mountDocxRev();
    const btn = required([...host.querySelectorAll('button')].find(b => b.title === t('cmp.revisionModeTitle')));
    btn.click();
    await yieldToBrowser();
    const panel = required(host.querySelector<HTMLElement>('.cmp-list'));
    expect(panel, '修订报告面板应打开').toBeTruthy();
    // 停靠让位：--cmp-dock 写在根元素上，双表对照与主视图让出右侧宽度
    expect(host.style.getPropertyValue('--cmp-dock')).toBe('360px');
    const close = required([...panel.querySelectorAll('button')].find(b => b.textContent === t('common.close')));
    expect(close, '头部应有关闭按钮').toBeTruthy();
    close.click();
    expect(host.querySelector('.cmp-list'), '关闭按钮应收起面板').toBeNull();
    expect(host.style.getPropertyValue('--cmp-dock')).toBe('0px');
    btn.click();
    await yieldToBrowser();
    expect(host.querySelector('.cmp-list'), '再次点击工具栏按钮应重新打开').toBeTruthy();
    btn.click();
    expect(host.querySelector('.cmp-list'), '重复点击应切换收起而不是叠加面板').toBeNull();
    view.destroy();
  });

  it('修订报告加载失败：只替换内容区，头部与关闭按钮保留，面板可收起且让位归零', async () => {
    const view = await mountDocxRev();
    vi.mocked(docxRevisionReport).mockRejectedValue(new Error('DOCX_REVISION_LIMIT:10000'));
    const btn = required([...host.querySelectorAll('button')].find(b => b.title === t('cmp.revisionModeTitle')));
    btn.click();
    await yieldToBrowser();
    const panel = required(host.querySelector<HTMLElement>('.cmp-list'));
    expect(panel.querySelector('.cmp-list-head'), '头部保留').toBeTruthy();
    expect(panel.textContent).toContain(errorText(new Error('DOCX_REVISION_LIMIT:10000')));
    const close = required([...panel.querySelectorAll('button')].find(b => b.textContent === t('common.close')));
    expect(close, '关闭按钮保留').toBeTruthy();
    close.click();
    expect(host.querySelector('.cmp-list')).toBeNull();
    expect(host.style.getPropertyValue('--cmp-dock')).toBe('0px');
    view.destroy();
  });

  it('混合对（docx 含修订 + xlsx）：差异清单与修订报告分别记开合——重复点击同类才收起，互相切换一次点击', async () => {
    vi.mocked(compareOpen).mockResolvedValue({
      binary: false,
      inputState: { aMtimeMs: 0, aSize: 0, bMtimeMs: 0, bSize: 0 },
      blocks: [],
      metaA: meta('C:/a.docx'), metaB: meta('C:/b.xlsx'),
      encMarksA: [], encMarksB: [], degraded: false, revisions: true,
      officeA: 'docx', officeB: 'xlsx',
    } as never);
    vi.mocked(docxRevisionReport).mockResolvedValue({
      records: [{ kind: 'ins', author: '甲', date: '2026-01-01T00:00:00Z', text: '插入' }],
      total: 1, truncated: false,
    } as never);
    vi.mocked(xlsxDiff).mockResolvedValue({
      diffs: [{ kind: 'cell', sheet: 'Sheet1', row: 2, col: 0, before: 'a', after: 'b' }],
      groups: [['Sheet1', 1]],
    } as never);
    const view = new CompareView(host, 'C:/a.docx', 'C:/b.xlsx', { onClose: vi.fn(), onStatus: vi.fn(), flash: vi.fn() });
    await yieldToBrowser();
    const listBtn = required([...host.querySelectorAll('button')].find(b => b.textContent === t('cmp.diffList')));
    const revBtn = required([...host.querySelectorAll('button')].find(b => b.title === t('cmp.revisionModeTitle')));
    const panels = (): number => host.querySelectorAll('.cmp-list').length;
    listBtn.click(); // 打开差异清单
    await yieldToBrowser();
    expect(panels()).toBe(1);
    expect(host.querySelector('.cmp-list-row.cmp-jump'), '清单条目在场').toBeTruthy();
    revBtn.click(); // 清单在场：一次点击切到修订报告
    await yieldToBrowser();
    expect(panels()).toBe(1);
    expect(host.querySelector('.cmp-list-row.cmp-jump')).toBeNull();
    expect(host.querySelector('.cmp-list-row.rev-ins'), '报告条目在场').toBeTruthy();
    revBtn.click(); // 重复点击同类（报告已开）才收起
    expect(panels()).toBe(0);
    revBtn.click(); // 再点重新打开
    await yieldToBrowser();
    expect(host.querySelector('.cmp-list-row.rev-ins')).toBeTruthy();
    listBtn.click(); // 报告在场：一次点击切到差异清单
    await yieldToBrowser();
    expect(host.querySelector('.cmp-list-row.cmp-jump')).toBeTruthy();
    listBtn.click(); // 重复点击同类收起
    expect(panels()).toBe(0);
    view.destroy();
  });
});

describe('并排非折行双栏独立横滚', () => {
  /** A 侧远宽于 B 侧时两侧哑元宽与最大行程不同；省略行宽记录时哑元只有保底宽 */
  async function mountWide(aw?: number, bw?: number): Promise<CompareView> {
    const block: Record<string, unknown> = { kind: 'replace', aStart: 1, aEnd: 1, bStart: 1, bEnd: 1 };
    if (aw != null) block.aw = [aw];
    if (bw != null) block.bw = [bw];
    vi.mocked(compareOpen).mockResolvedValue({
      binary: false,
      inputState: { aMtimeMs: 0, aSize: 0, bMtimeMs: 0, bSize: 0 },
      blocks: [block],
      metaA: meta('C:/a.txt'), metaB: meta('C:/b.txt'),
      encMarksA: [], encMarksB: [], degraded: false, revisions: false,
    } as never);
    const view = new CompareView(host, 'C:/a.txt', 'C:/b.txt', { onClose: vi.fn(), onStatus: vi.fn(), flash: vi.fn() });
    await yieldToBrowser();
    view.setWrap(false);
    expect(host.classList.contains('cmp-hs-on'), '并排非折行应启用底部双横滚条').toBe(true);
    return view;
  }
  const barOf = (side: 'a' | 'b'): HTMLElement => required(host.querySelector<HTMLElement>(`.cmp-hscroll.${side}`));
  const sxVars = (): [string, string] =>
    [host.style.getPropertyValue('--cmp-sx-a'), host.style.getPropertyValue('--cmp-sx-b')];
  /** 原生条的几何：jsdom 不做布局，按需给出滚动内容宽与可视宽（scrollLeft 的赋值读数不被浏览器钳制） */
  function setGeometry(bar: HTMLElement, scrollWidth: number, clientWidth: number): void {
    Object.defineProperty(bar, 'scrollWidth', { value: scrollWidth, configurable: true });
    Object.defineProperty(bar, 'clientWidth', { value: clientWidth, configurable: true });
  }
  /** 用户直接操作一条原生条：按下（驱动侧意图）→ 滚动 → 该条的滚动事件 */
  function userScrolls(bar: HTMLElement, left: number): void {
    bar.dispatchEvent(new Event('pointerdown'));
    bar.scrollLeft = left;
    bar.dispatchEvent(new Event('scroll'));
  }
  const positions = (barA: HTMLElement, barB: HTMLElement): [number, number] => [barA.scrollLeft, barB.scrollLeft];

  it('哑元宽按两侧最大行宽与当前字号换算（含文本格左右内边距）；拖一侧时另一侧同步并按自身最大行程钳制，回声不反推', async () => {
    const view = await mountWide(20_000, 10_000);
    expect(dummyWidth('a')).toBe(panePixelWidth(20_000, cmpFontPx(12)));
    expect(dummyWidth('b')).toBe(panePixelWidth(10_000, cmpFontPx(12)));
    // 行文本格内嵌单层平移层：由 --cmp-sx-a/b 驱动横向平移
    expect(host.querySelector('.cmp-tx.cmp-a .cmp-tx-in')).toBeTruthy();
    expect(host.querySelector('.cmp-tx.cmp-b .cmp-tx-in')).toBeTruthy();
    const barA = barOf('a');
    const barB = barOf('b');
    setGeometry(barA, 1600, 400);
    setGeometry(barB, 800, 400);
    // 用户拖 A 侧：A 落在自己最大行程内；B 同步但钳在自己的最大行程（800 - 400）
    userScrolls(barA, 1200);
    expect(sxVars()).toEqual(['1200px', '400px']);
    expect(positions(barA, barB), '两条原生条的实际位置与变量一致').toEqual([1200, 400]);
    // B 的程序化回声事件晚到：不落变量、不把 A 反推回 400
    barB.dispatchEvent(new Event('scroll'));
    expect(sxVars()).toEqual(['1200px', '400px']);
    expect(positions(barA, barB)).toEqual([1200, 400]);
    view.destroy();
    // 销毁后迟到的回声不得写回宿主（变量已随销毁移除）
    barA.dispatchEvent(new Event('scroll'));
    expect(sxVars()).toEqual(['', '']);
  });

  it('驱动侧换成 B 时同步方向随之反转，A 的回声同样不反推', async () => {
    const view = await mountWide(20_000, 10_000);
    const barA = barOf('a');
    const barB = barOf('b');
    setGeometry(barA, 1600, 400);
    setGeometry(barB, 800, 400);
    userScrolls(barB, 100);
    expect(sxVars()).toEqual(['100px', '100px']);
    expect(positions(barA, barB)).toEqual([100, 100]);
    barA.dispatchEvent(new Event('scroll'));
    expect(sxVars()).toEqual(['100px', '100px']);
    expect(positions(barA, barB)).toEqual([100, 100]);
    view.destroy();
  });

  it('哑元宽按当前文本格字号换算（行宽单位是 1/100 em），不写死每单位 8px', async () => {
    const view = await mountWide(10_000, 10_000);
    view.setFontSize(18);
    // 直接写出期望值：10,000 单位（= 100 em）× 18.5px + 文本格左右内边距 16px
    expect(cmpFontPx(18)).toBe(18.5);
    expect(dummyWidth('a')).toBe(1866);
    expect(dummyWidth('b')).toBe(1866);
    view.destroy();
  });

  it('没有行宽记录时用已渲染行的真实内容宽补足哑元：滚到底能看到最后一个字符', async () => {
    const proto = HTMLElement.prototype;
    const prior = Object.getOwnPropertyDescriptor(proto, 'scrollWidth');
    // jsdom 不做布局：把已渲染行内层平移层的真实内容宽给成 1500px
    Object.defineProperty(proto, 'scrollWidth', {
      configurable: true,
      get() { return this.classList?.contains('cmp-tx-in') ? 1500 : 0; },
    });
    try {
      const view = await mountWide(); // 无 aw / bw：估算只有保底宽
      expect(dummyWidth('a')).toBe(1516);
      expect(dummyWidth('b')).toBe(1516);
      // 窗口缩放：行程按新几何重新对齐，但实测出的 1516 不会缩回保底宽 160
      setGeometry(barOf('a'), 1516, 400);
      setGeometry(barOf('b'), 1516, 400);
      window.dispatchEvent(new Event('resize'));
      expect(dummyWidth('a')).toBe(1516);
      expect(dummyWidth('b')).toBe(1516);
      // 统一视图：整幅内容宽画布同样容纳已渲染行的实测宽（两侧文本列各 1516 + 行号与分隔 126）
      view.setLayout('unified');
      expect(required(host.querySelector<HTMLElement>('.cmp-sizer')).style.width).toBe('3158px');
      view.destroy();
    } finally {
      if (prior) Object.defineProperty(proto, 'scrollWidth', prior);
      else delete (proto as unknown as { scrollWidth?: number }).scrollWidth;
    }
  });

  it('切折行退出双横滚态：原生条位置、偏移与变量一并归零；切回后从零开始，迟到的回声不恢复旧偏移', async () => {
    const view = await mountWide(20_000, 10_000);
    const barA = barOf('a');
    const barB = barOf('b');
    setGeometry(barA, 1600, 400);
    setGeometry(barB, 800, 400);
    userScrolls(barA, 1200);
    expect(sxVars()).toEqual(['1200px', '400px']);

    view.setWrap(true);
    expect(host.classList.contains('cmp-hs-on')).toBe(false);
    expect(sxVars()).toEqual(['0px', '0px']);
    expect(positions(barA, barB), '退出活动态时两条原生条的实际位置复位').toEqual([0, 0]);
    // 非活动态期间到达的滚动事件被入口拒绝
    barA.scrollLeft = 1200;
    barA.dispatchEvent(new Event('scroll'));
    expect(sxVars()).toEqual(['0px', '0px']);

    view.setWrap(false);
    expect(host.classList.contains('cmp-hs-on')).toBe(true);
    expect(sxVars()).toEqual(['0px', '0px']);
    expect(positions(barA, barB), '重进活动态：滚动条位置向已清零的偏移字段归位').toEqual([0, 0]);
    // 重进之后才到达的迟到回声（切换途中排队的旧事件）：没有当前驱动意图，不得从旧读数恢复旧偏移
    barA.scrollLeft = 1200;
    barA.dispatchEvent(new Event('scroll'));
    barB.dispatchEvent(new Event('scroll'));
    expect(sxVars()).toEqual(['0px', '0px']);
    view.destroy();
    // 销毁移除两个变量与布局态类
    expect(sxVars()).toEqual(['', '']);
    expect(host.classList.contains('cmp-hs-on')).toBe(false);
    expect(host.classList.contains('cmp-nowrap')).toBe(false);

    // 同一宿主上销毁重建：新实例首次进入活动横滚态写回零偏移，不沿用旧变量
    const next = await mountWide(20_000, 10_000);
    expect(sxVars()).toEqual(['0px', '0px']);
    expect(positions(barOf('a'), barOf('b'))).toEqual([0, 0]);
    next.destroy();
  });

  it('窗口缩放改变横滚行程：原生条位置、偏移字段与变量按新行程重新对齐', async () => {
    const view = await mountWide(20_000, 10_000);
    const barA = barOf('a');
    const barB = barOf('b');
    setGeometry(barA, 1600, 400);
    setGeometry(barB, 800, 400);
    userScrolls(barA, 1200);
    // 窗口变宽：A 的可视宽 1400，最大行程缩到 200
    setGeometry(barA, 1600, 1400);
    window.dispatchEvent(new Event('resize'));
    expect(sxVars()).toEqual(['200px', '400px']);
    expect(positions(barA, barB)).toEqual([200, 400]);
    view.destroy();
  });

  it('宿主自己变宽变窄（收起 / 展开侧栏，没有窗口 resize）：滚动区尺寸观察走窗口缩放的同一套对齐', async () => {
    let notify: ResizeObserverCallback | undefined;
    let disconnected = 0;
    vi.stubGlobal('ResizeObserver', class {
      constructor(callback: ResizeObserverCallback) { notify = callback; }
      observe(): void {}
      unobserve(): void {}
      disconnect(): void { disconnected++; }
    });
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback): number => { callback(0); return 0; });
    try {
      const view = await mountWide(20_000, 10_000);
      expect(notify, '视图观察自己的滚动区').toBeTruthy();
      const barA = barOf('a');
      const barB = barOf('b');
      setGeometry(barA, 1600, 400);
      setGeometry(barB, 800, 400);
      userScrolls(barA, 1200);
      // 侧栏收起后宿主变宽：A 的可视宽 1400，最大行程缩到 200——不派发窗口 resize，只送尺寸观察通知
      setGeometry(barA, 1600, 1400);
      required(notify)([], {} as ResizeObserver);
      expect(sxVars()).toEqual(['200px', '400px']);
      expect(positions(barA, barB)).toEqual([200, 400]);
      view.destroy();
      expect(disconnected, '销毁后尺寸观察断开').toBe(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('统一视图退出双横滚态并保持原有单栏横滚语义', async () => {
    const view = await mountWide(20_000, 10_000);
    view.setLayout('unified');
    expect(host.classList.contains('cmp-hs-on')).toBe(false);
    expect(sxVars()).toEqual(['0px', '0px']);
    // 统一视图保持原有单栏横滚：画布宽度仍由 .cmp-sizer 撑出（长行不被裁剪）
    expect(Number.parseFloat(required(host.querySelector<HTMLElement>('.cmp-sizer')).style.width)).toBeGreaterThan(1000);
    view.setLayout('side');
    expect(host.classList.contains('cmp-hs-on')).toBe(true);
    expect(required(host.querySelector<HTMLElement>('.cmp-sizer')).style.width).toBe('');
    view.destroy();
  });

  it('正文行、列头与底部双横滚条同一套五列网格、同一左右内缩：三者的横坐标逐列对齐', () => {
    const rules = appStyleRules();
    const decl = (selector: string, prop: string): string => {
      const rule = rules.filter(item => item.selectorText === selector).at(-1);
      expect(rule, selector).toBeTruthy();
      return required(rule).style.getPropertyValue(prop);
    };
    const tracks = '48px minmax(0,1fr) 30px 48px minmax(0,1fr)';
    // 文本列 minmax(0,1fr)：不会被超长行撑宽，B 栏始终占滚动区可视宽的右半
    for (const selector of ['.cmp-row', '.cmp-cols', '.cmp-hscrolls']) {
      expect(decl(selector, 'grid-template-columns'), selector).toBe(tracks);
    }
    // 滚动区、底部双横滚条、列头让出同一右侧内缩（总览条 + 间隙 + 停靠让位）；双横滚条与列头不在滚动
    // 容器里，看不到滚动区纵向滚动条占的宽度，再补一段 --cmp-gutter 才与正文两条文本轨道逐列对齐
    const inset = 'calc(var(--cmp-map-w,12px) + 4px + var(--cmp-dock,0px))';
    const insetGutter = 'calc(var(--cmp-map-w,12px) + 4px + var(--cmp-dock,0px) + var(--cmp-gutter,0px))';
    expect(decl('.cmp-scroller', 'inset')).toBe(`var(--cmp-top,89px) ${inset} 0 0`);
    expect(decl('.cmp-hscrolls', 'right')).toBe(insetGutter);
    expect(decl('.cmp-cols', 'padding-right')).toBe(insetGutter);
    expect(decl('.cmp-cols', 'margin-right')).toBe('');
    // 两条原生条各占自己的文本列
    expect(decl('.cmp-hscroll.a', 'grid-column')).toBe('2');
    expect(decl('.cmp-hscroll.b', 'grid-column')).toBe('5');
    // 并排非折行：滚动区自己不横向滚，文本格按窗宽裁剪，由变量平移行内文本
    expect(decl('.cmp-hs-on .cmp-scroller', 'overflow-x')).toBe('hidden');
    expect(decl('.cmp-hs-on .cmp-tx', 'overflow')).toBe('hidden');
    expect(decl('.cmp-hs-on .cmp-tx', 'text-overflow')).toBe('clip');
    // 文字真的随变量横移（变量与原生条对上了、文字不动同样不行）；平移层不被压成格宽
    expect(decl('.cmp-tx.cmp-a .cmp-tx-in', 'transform')).toBe('translateX(calc(-1 * var(--cmp-sx-a,0px)))');
    expect(decl('.cmp-tx.cmp-b .cmp-tx-in', 'transform')).toBe('translateX(calc(-1 * var(--cmp-sx-b,0px)))');
    expect(decl('.cmp-nowrap .cmp-tx-in', 'min-width')).toBe('max-content');
    // 非折行的统一视图保持原有单栏横滚语义：文本格不裁剪，长行撑出滚动区的横向行程
    expect(decl('.cmp-nowrap .cmp-tx', 'overflow')).toBe('visible');
  });

  it('窄窗折行：即便后端已传回 aw/bw 估算值，仍按真实容器宽度计算并经实测纠偏，行不重叠', async () => {
    vi.mocked(compareOpen).mockResolvedValue({
      binary: false,
      inputState: { aMtimeMs: 0, aSize: 0, bMtimeMs: 0, bSize: 0 },
      // 模拟长行：aw=7200（在 80em 下只需 1 行，在 400px 窄窗单栏下会折成多行）
      blocks: [{ kind: 'replace', aStart: 1, aEnd: 1, bStart: 1, bEnd: 1, aw: [7200], bw: [800] }],
      metaA: meta('C:/a.txt'), metaB: meta('C:/b.txt'),
      encMarksA: [], encMarksB: [], degraded: false, revisions: false,
    } as never);
    vi.mocked(compareDetail).mockResolvedValue([
      [{ no: 1, text: '这是一段很长的旧行'.repeat(10), lineCat: null, spans: [{ eq: false, cat: 'content', textA: '这是一段很长的旧行'.repeat(10), textB: '短行' }] }],
      [{ no: 1, text: '短行', lineCat: null, spans: [{ eq: false, cat: 'content', textA: '这是一段很长的旧行'.repeat(10), textB: '短行' }] }],
    ] as never);
    const view = new CompareView(host, 'C:/a.txt', 'C:/b.txt', { onClose: vi.fn(), onStatus: vi.fn(), flash: vi.fn() });
    await yieldToBrowser();
    const scroller = host.querySelector<HTMLElement>('.cmp-scroller');
    expect(scroller).toBeTruthy();
    if (scroller) {
      Object.defineProperty(scroller, 'clientHeight', { value: 400, configurable: true });
      Object.defineProperty(scroller, 'clientWidth', { value: 640, configurable: true });
    }
    const proto = HTMLElement.prototype;
    const priorHeight = Object.getOwnPropertyDescriptor(proto, 'scrollHeight');
    Object.defineProperty(proto, 'scrollHeight', {
      configurable: true,
      get() { return this.classList?.contains('cmp-row') ? 110 : 0; },
    });
    try {
      view.setWrap(true);
      await yieldToBrowser();
      // 即使存在 aw/bw，仍经实测把行高纠偏到 110px，绝不锁死单行导致溢出重叠
      expect(Number.parseFloat(host.querySelector<HTMLElement>('.cmp-row')?.style.height ?? '0')).toBe(110);
      // 整行全为纯内容差异时不额外叠加 .cmp-cat.cat-content 深词块
      expect(host.querySelectorAll('.cmp-tx.cmp-a .cmp-cat.cat-content')).toHaveLength(0);
      // 关闭自动折行后必须清空实测折行高，立即回归单行高度（不留残余大空白）
      view.setWrap(false);
      await yieldToBrowser();
      expect(Number.parseFloat(host.querySelector<HTMLElement>('.cmp-row')?.style.height ?? '0')).toBe(22);
      view.destroy();
    } finally {
      if (priorHeight) Object.defineProperty(proto, 'scrollHeight', priorHeight);
      else delete (proto as unknown as { scrollHeight?: number }).scrollHeight;
    }
  });

  it('词级高亮：局部修改高亮改动词，整行全异不叠加多余词级深块', async () => {
    vi.mocked(compareOpen).mockResolvedValue({
      binary: false,
      inputState: { aMtimeMs: 0, aSize: 0, bMtimeMs: 0, bSize: 0 },
      blocks: [{ kind: 'replace', aStart: 1, aEnd: 2, bStart: 1, bEnd: 2 }],
      metaA: meta('C:/a.txt'), metaB: meta('C:/b.txt'),
      encMarksA: [], encMarksB: [], degraded: false, revisions: false,
    } as never);
    vi.mocked(compareDetail).mockResolvedValue([
      [
        { no: 1, text: 'hello old world', lineCat: null, spans: [{ eq: true, cat: null, textA: 'hello ', textB: 'hello ' }, { eq: false, cat: 'content', textA: 'old', textB: 'new' }, { eq: true, cat: null, textA: ' world', textB: ' world' }] },
        { no: 2, text: 'totally different A', lineCat: null, spans: [{ eq: false, cat: 'content', textA: 'totally different A', textB: 'totally different B' }] },
      ],
      [
        { no: 1, text: 'hello new world', lineCat: null, spans: [{ eq: true, cat: null, textA: 'hello ', textB: 'hello ' }, { eq: false, cat: 'content', textA: 'old', textB: 'new' }, { eq: true, cat: null, textA: ' world', textB: ' world' }] },
        { no: 2, text: 'totally different B', lineCat: null, spans: [{ eq: false, cat: 'content', textA: 'totally different A', textB: 'totally different B' }] },
      ],
    ] as never);
    const view = new CompareView(host, 'C:/a.txt', 'C:/b.txt', { onClose: vi.fn(), onStatus: vi.fn(), flash: vi.fn() });
    await yieldToBrowser();
    const scroller = host.querySelector<HTMLElement>('.cmp-scroller');
    expect(scroller).toBeTruthy();
    if (scroller) Object.defineProperty(scroller, 'clientHeight', { value: 400, configurable: true });
    view.setWrap(false);
    await yieldToBrowser();
    const rows = host.querySelectorAll<HTMLElement>('.cmp-row');
    expect(rows[0]?.querySelector('.cmp-tx.cmp-a .cmp-cat.cat-content')?.textContent).toBe('old');
    expect(rows[0]?.querySelector('.cmp-tx.cmp-b .cmp-cat.cat-content')?.textContent).toBe('new');
    expect(rows[1]?.querySelectorAll('.cmp-cat.cat-content')).toHaveLength(0);
    expect(rows[1]?.querySelector('.cmp-tx.cmp-a')?.textContent).toBe('totally different A');
    view.destroy();
  });

  it('词级高亮：长行偶合零星字词（差异占比 >= 75%）不叠加破碎深词块', async () => {
    vi.mocked(compareOpen).mockResolvedValue({
      binary: false,
      inputState: { aMtimeMs: 0, aSize: 0, bMtimeMs: 0, bSize: 0 },
      blocks: [{ kind: 'replace', aStart: 1, aEnd: 1, bStart: 1, bEnd: 1 }],
      metaA: meta('C:/a.txt'), metaB: meta('C:/b.txt'),
      encMarksA: [], encMarksB: [], degraded: false, revisions: false,
    } as never);
    vi.mocked(compareDetail).mockResolvedValue([
      [{
        no: 1,
        text: '这是一段完全不同的旧段落的说明文字',
        lineCat: null,
        spans: [
          { eq: false, cat: 'content', textA: '这是一段完全不同的旧段落', textB: '全新架构初始化规范' },
          { eq: true, cat: null, textA: '的', textB: '的' },
          { eq: false, cat: 'content', textA: '说明文字', textB: '实现细节' },
        ],
      }],
      [{
        no: 1,
        text: '全新架构初始化规范的实现细节',
        lineCat: null,
        spans: [
          { eq: false, cat: 'content', textA: '这是一段完全不同的旧段落', textB: '全新架构初始化规范' },
          { eq: true, cat: null, textA: '的', textB: '的' },
          { eq: false, cat: 'content', textA: '说明文字', textB: '实现细节' },
        ],
      }],
    ] as never);
    const view = new CompareView(host, 'C:/a.txt', 'C:/b.txt', { onClose: vi.fn(), onStatus: vi.fn(), flash: vi.fn() });
    await yieldToBrowser();
    const scroller = host.querySelector<HTMLElement>('.cmp-scroller');
    if (scroller) Object.defineProperty(scroller, 'clientHeight', { value: 400, configurable: true });
    view.setWrap(false);
    await yieldToBrowser();
    const row = host.querySelector<HTMLElement>('.cmp-row');
    expect(row?.querySelectorAll('.cmp-cat.cat-content')).toHaveLength(0);
    expect(row?.querySelector('.cmp-tx.cmp-a')?.textContent).toBe('这是一段完全不同的旧段落的说明文字');
    view.destroy();
  });

  it('普通双文件对比：支持双向应用目标选择、未打开目标自动建脏标签且 CSV/Office 只读禁用 (US2)', async () => {
    const { createCompareApplyHandler } = await import('../src/shell/adapters/compare-apply-controller');
    const { openFile, textReadAll } = await import('../src/common/ipc');
    vi.mocked(openFile).mockImplementation(async (p: string) => ({ path: p, route: 'text', language: 'Markdown', len: 32, modifiedMs: 1 } as never));
    vi.mocked(textReadAll).mockImplementation(async (p: string) => (p.endsWith('left.md') ? 'alpha\nbeta\n' : 'alpha\ngamma\n') as never);

    const openedTabs: Array<{ path: string; route: string; language: string | null; scroll?: number }> = [
      { path: 'compare://left.md|right.md', route: 'text', language: null, scroll: 0 },
    ];
    const activeIdx = 0;
    const recovery = new Map<string, { content: string; diskChanged: boolean }>();
    const sessions = new Map<string, { sessionId: string; revision: number }>();
    const dirtyPaths = new Set<string>();
    const replaceSource = vi.fn(async () => undefined);

    const makeCtx = () => ({
      state: {
        store: {
          tabs: openedTabs,
          get activeIndex() { return activeIdx; },
          // 未打开的目标走后台登记：只进标签栏、不激活，否则壳层会同步销毁并重建对比视图
          openInBackground: (tab: { path: string; route: string; language: string | null; scroll?: number }) => {
            openedTabs.push(tab);
          },
        },
        settings: { readOnlyMode: false, autoSaveTarget: 'off', autoSaveSec: 30 },
        tabLock: new Set<string>(),
        conflictCompareText: new Map<string, string>(),
      },
      docs: {
        store: {
          ensure: (p: string) => {
            let s = sessions.get(p);
            if (!s) { s = { sessionId: `s:${p}`, revision: 1 }; sessions.set(p, s); }
            return s;
          },
          get: (p: string) => sessions.get(p),
          getMarkdownContent: () => undefined,
          clearMarkdownContent: vi.fn(),
          buffers: new Map(),
          recovery,
          readonly: new Set<string>(),
          sizes: new Map<string, number>(),
          changed: (s: { revision: number }) => { s.revision++; },
          setDirty: (p: string, d: boolean) => { if (d) dirtyPaths.add(p); else dirtyPaths.delete(p); },
        },
        markdownKernels: { discard: vi.fn() },
        noteLoaded: vi.fn(),
        currentEncoding: vi.fn(async () => 'UTF-8'),
      },
      chrome: { setTabDirty: vi.fn() },
    }) as never;

    // 1) CSV / Office 文件对比：两侧均不可编辑，禁用合并
    const roHandler = createCompareApplyHandler({
      mode: 'files',
      compareTabPath: 'compare://a.csv|b.docx',
      leftPath: 'C:/a.csv',
      rightPath: 'C:/b.docx',
      ctx: makeCtx(),
      getCompareView: () => null,
      buildRefreshedSource: async () => null,
    });
    expect(roHandler.disabled()).toBe(true);

    // 2) 普通可编辑双文件对比：允许选择应用到右侧尚未打开的 right.md
    const handler = createCompareApplyHandler({
      mode: 'files',
      compareTabPath: 'compare://left.md|right.md',
      leftPath: 'C:/left.md',
      rightPath: 'C:/right.md',
      ctx: makeCtx(),
      getCompareView: () => ({ replaceSource } as never),
      buildRefreshedSource: async () => ({ open: vi.fn() } as never),
    });
    expect(handler.disabled()).toBe(false);
    handler.run([{ kind: 'replace', aStart: 2, aEnd: 2, bStart: 2, bEnd: 2 }], false);

    // 等待异步构建双向选择弹窗
    await vi.waitFor(() => {
      expect(document.querySelector('.cmp-apply-dir')).toBeTruthy();
    });
    const toRightRadio = required(document.querySelector<HTMLInputElement>('input[name="cmp-apply-target-side"][value="to-right"]'));
    toRightRadio.checked = true;
    toRightRadio.dispatchEvent(new Event('change', { bubbles: true }));

    // 勾选唯一差异并确认应用到未打开的右侧文档
    const itemCheckbox = required(document.querySelector<HTMLInputElement>('.rp-list input[type="checkbox"]'));
    itemCheckbox.checked = true;
    itemCheckbox.dispatchEvent(new Event('change', { bubbles: true }));
    const confirmBtn = required(document.querySelector<HTMLButtonElement>('.diff-apply-dlg .dlg-btn.primary'));
    confirmBtn.click();

    await vi.waitFor(() => {
      expect(recovery.get('C:/right.md')?.content).toBe('alpha\nbeta\n');
    });
    // 未打开的右侧文件已自动建立脏标签，而磁盘原件未覆写，当前仍停留在对比标签
    expect(openedTabs.some(t => t.path === 'C:/right.md')).toBe(true);
    expect(dirtyPaths.has('C:/right.md')).toBe(true);
    expect(activeIdx).toBe(0);
    expect(replaceSource).toHaveBeenCalledTimes(1);
    for (const el of document.querySelectorAll('.diff-apply-dlg')) el.closest('div')?.remove();
  });
});
