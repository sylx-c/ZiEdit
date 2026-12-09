// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../src/common/ipc', () => ({
  compareOpen: vi.fn(),
  compareDetail: vi.fn(async () => [[], []]),
  compareSearch: vi.fn(async () => ({ matches: [], truncated: false })),
  textLines: vi.fn(async () => []),
  fileStat: vi.fn(async () => ({ modifiedMs: 0, len: 0 })),
}));
vi.mock('../src/shell/chrome', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/shell/chrome')>();
  return { ...actual, overlayDialog: () => document.createElement('div') };
});
vi.mock('../src/shell/panels', () => ({ normalizeSaveDialog: vi.fn(), encodeConvertDialog: vi.fn() }));

import { CompareView } from '../src/compare-view/view';
import { ROW_H, ROW_PAGE } from '../src/compare-view/layout';
import { createActionRegistry, type ActionRegistryCtx } from '../src/shell/action-registry';
import { compareDetail, compareOpen, fileStat } from '../src/common/ipc';
import { t } from '../src/common/i18n';

const tick = (ms = 30) => new Promise(resolve => setTimeout(resolve, ms));
const meta = (path: string) => ({ path, encoding: 'UTF-8', bom: '', eol: 'LF', lines: 2, len: 8 });

/** 注册表创建时会读 ctx 的一批成员；与对比布局无关的成员一律给一个「什么都行」的替身。 */
function anything(): unknown {
  return new Proxy(function stub() { /* 调用也返回替身 */ }, {
    get: (_target, key) => (typeof key === 'symbol' || key === 'then' ? undefined : anything()),
    apply: () => anything(),
    construct: () => anything(),
  });
}
/** 用壳层真实动作注册表驱动对比布局，验证动作自己把偏好交给视图保存。 */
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
  const ctx = new Proxy(given, { get: (target, key) => (key in target ? target[key as string] : anything()) }) as unknown as ActionRegistryCtx;
  return createActionRegistry(ctx).reg;
}

let host: HTMLElement;
beforeEach(() => {
  vi.clearAllMocks();
  host = document.createElement('div');
  document.body.append(host);
});
afterEach(() => host.remove());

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
  await tick();
  const scroller = host.querySelector<HTMLElement>('.cmp-scroller')!;
  Object.defineProperty(scroller, 'clientHeight', { value: 4000, configurable: true });
  view.setFontSize(13);
  await tick();
  return view;
}

describe('007 对比视图行为', () => {
  it('单击行号跳转，单击文本不跳转，右键菜单有两项', async () => {
    const onJump = vi.fn();
    await mount(onJump);
    const line = host.querySelector<HTMLElement>('.cmp-ln.cmp-jump')!;
    line.click();
    expect(onJump).toHaveBeenCalledWith('C:/a.txt', 1);
    const text = host.querySelector<HTMLElement>('.cmp-tx')!;
    text.click();
    expect(onJump).toHaveBeenCalledTimes(1);
    text.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true }));
    // 右键菜单走应用统一的上下文菜单（与其余右键同一主题、键盘导航和定位）
    const menu = document.querySelector<HTMLElement>('.ctx-menu')!;
    expect(menu, '右键应弹出上下文菜单').toBeTruthy();
    expect([...menu.querySelectorAll('.ctx-label')].map(b => b.textContent)).toEqual([t('cmp.jumpLine'), t('cmp.copyLine')]);
    expect(document.querySelector('.cmp-row-menu')).toBeNull();
  });

  it('统一视图同样单击行号跳转，单击文本不跳转', async () => {
    const onJump = vi.fn();
    const view = await mount(onJump);
    view.setLayout('unified');
    await tick();
    const line = host.querySelector<HTMLElement>('.cmp-unified .cmp-ln.cmp-jump')!;
    line.click();
    expect(onJump).toHaveBeenCalledWith('C:/a.txt', 1);
    const text = host.querySelector<HTMLElement>('.cmp-unified .cmp-tx')!;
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
    const scroller = host.querySelector<HTMLElement>('.cmp-scroller')!;
    const state = view as unknown as {
      findHits: Array<{ side: 'a' | 'b'; line: number }>;
      findAt: number;
      revealFindHit: () => void;
    };
    state.findHits = [{ side: 'a', line: 20 }];
    state.findAt = 0;
    state.revealFindHit();
    await tick();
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
    await tick(80);
    const text = host.textContent ?? '';
    expect(text).toContain('旧行');
    expect(text).toContain('新行');
    expect(host.querySelector('.cmp-unified.cat-encoding, .cmp-unified .cat-encoding')).toBeTruthy();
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
    await tick();
    const scroller = host.querySelector<HTMLElement>('.cmp-scroller')!;
    Object.defineProperty(scroller, 'clientHeight', { value: 400, configurable: true });
    const proto = HTMLElement.prototype;
    const prior = Object.getOwnPropertyDescriptor(proto, 'scrollHeight');
    Object.defineProperty(proto, 'scrollHeight', {
      configurable: true,
      get() { return this.classList?.contains('cmp-row') ? 64 : 0; },
    });
    try {
      view.setWrap(true);
      await tick();
      expect(Number.parseFloat(host.querySelector<HTMLElement>('.cmp-row')?.style.height ?? '0')).toBeGreaterThan(20);
    } finally {
      if (prior) Object.defineProperty(proto, 'scrollHeight', prior);
      else delete (proto as unknown as { scrollHeight?: number }).scrollHeight;
    }
  });

  it('关闭折行时画布按最大行宽撑开，长行不被省略号截断', async () => {
    vi.mocked(compareOpen).mockResolvedValue({
      binary: false,
      inputState: { aMtimeMs: 0, aSize: 0, bMtimeMs: 0, bSize: 0 },
      blocks: [{ kind: 'replace', aStart: 1, aEnd: 1, bStart: 1, bEnd: 1, aw: [20000], bw: [8000] }],
      metaA: meta('C:/a.txt'), metaB: meta('C:/b.txt'),
      encMarksA: [], encMarksB: [], degraded: false, revisions: false,
    } as never);
    const view = new CompareView(host, 'C:/a.txt', 'C:/b.txt', { onClose: vi.fn(), onStatus: vi.fn(), flash: vi.fn() });
    await tick();
    view.setWrap(false);
    const sizer = host.querySelector<HTMLElement>('.cmp-sizer')!;
    expect(host.classList.contains('cmp-nowrap')).toBe(true);
    expect(Number.parseFloat(sizer.style.width)).toBeGreaterThan(1000);
  });

  it('全部展开后相同块不再是折叠条，全部折叠后恢复', async () => {
    const view = await mount();
    const kinds = [...host.querySelectorAll('.cmp-block')].map(el => el.className).join('|');
    expect(kinds).toContain('equal');
    view.expandAll();
    await tick();
    expect(host.querySelector('.cmp-skip')).toBeNull();
    view.collapseAll();
    await tick();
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
    await tick();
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
    reloadButton()!.click();
    expect(onReload).toHaveBeenCalledTimes(1);
    expect(host.querySelector('.cmp-scroller'), '宿主接管重载：旧实例由宿主经路由拆除，视图自己不动').not.toBeNull();
    expect(view.isWrapOn()).toBe(false);
    view.destroy();
  });

  it('未提供回调（直接构造）：自换新实例，读数与调用转发到最新实例', async () => {
    const view = await mountTimed();
    vi.mocked(fileStat).mockResolvedValue({ modifiedMs: 5, len: 9 } as never);
    await vi.advanceTimersByTimeAsync(2100);
    reloadButton()!.click();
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
    const scroller = host.querySelector<HTMLElement>('.cmp-scroller')!;
    Object.defineProperty(scroller, 'clientHeight', { value: 800, configurable: true });
    await tick();
    const rows = (): number => host.querySelectorAll('.cmp-row').length;
    /** 最近一次取详情的行区间 [A 起, A 止, B 起, B 止] */
    const lastRange = (): number[] => vi.mocked(compareDetail).mock.calls.at(-1)!.slice(2, 6);
    expect(rows()).toBe(ROW_PAGE);
    expect(lastRange()).toEqual([1, 200, 1, 4]);
    // 滚到第 30 万行附近：仍只有一页的行，取数落在对应的行区间；B 侧只有 4 行，窗口落在它之外时按空窗口传
    scroller.scrollTop = 300_010 * ROW_H;
    (view as unknown as { render: () => void }).render();
    await tick();
    expect(rows()).toBe(ROW_PAGE);
    expect(lastRange()).toEqual([300001, 300200, 0, 0]);
    expect(host.querySelector('.cmp-row .cmp-ln')?.textContent).toBe('300001');
    view.destroy();
  });
});
