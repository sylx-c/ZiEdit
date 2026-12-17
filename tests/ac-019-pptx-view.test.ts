// @vitest-environment jsdom
// T007 [US1] 幻灯片视图行为测试。挂真实 PptxView（src/pptx-view/view.ts，由实现代理按契约创建），
// 模拟 IPC pptxSlides / pptxMedia。视图模块尚未落地时，本文件应因缺模块而失败，而不是语法错误。
import { required } from './required';
import { readGlobalStyles } from './styles-source';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const ipc = vi.hoisted(() => ({
  pptxSlides: vi.fn(),
  pptxMedia: vi.fn(),
}));

vi.mock('../src/common/ipc', () => ({
  pptxSlides: ipc.pptxSlides,
  pptxMedia: ipc.pptxMedia,
}));

import { PptxView } from '../src/pptx-view/view';
const appCss = readGlobalStyles();

const PATH = 'C:\\decks\\brief.pptx';
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

interface Bullet { level: number; text: string }
interface ImageRef { entry: string; mime: string; w: number; h: number; bytes: number }
interface Slide {
  no: number;
  title: string;
  subtitle: string;
  hidden: boolean;
  bullets: Bullet[];
  table: string[][] | null;
  images: ImageRef[];
  notes: string;
  limits: string[];
}

const near: ImageRef = { entry: 'ppt/media/near.png', mime: 'image/png', w: 8, h: 8, bytes: 68 };
const far: ImageRef = { entry: 'ppt/media/far.png', mime: 'image/png', w: 32, h: 16, bytes: 120 };
const over: ImageRef = { entry: 'ppt/media/over.png', mime: 'image/png', w: 0, h: 0, bytes: 17 * 1024 * 1024 };
const bad: ImageRef = { entry: 'ppt/media/logo.emf', mime: '', w: 0, h: 0, bytes: 40 };

function slide(partial: Partial<Slide> & Pick<Slide, 'no'>): Slide {
  return {
    title: '',
    subtitle: '',
    hidden: false,
    bullets: [],
    table: null,
    images: [],
    notes: '',
    limits: [],
    ...partial,
  };
}

function sampleDeck() {
  return {
    slideW: 12192000,
    slideH: 6858000,
    orderedBy: 'presentation' as const,
    limits: [],
    slides: [
      slide({
        no: 1,
        title: '开场',
        subtitle: '季度回顾',
        bullets: [
          { level: 0, text: '目标' },
          { level: 1, text: '增长' },
          { level: 2, text: '留存' },
        ],
        notes: '先讲背景，再讲数字。',
      }),
      slide({
        no: 2,
        title: '数据',
        table: [['指标', '数值'], ['活跃', '12']],
        images: [near],
        limits: ['PPTX_BULLETS_LIMIT'],
      }),
      slide({
        no: 3,
        title: '',
        images: [far, over, bad],
        notes: '备用页备注',
      }),
      slide({ no: 4, title: '附录', hidden: true, notes: '隐藏页也有备注' }),
    ],
  };
}

function card(host: HTMLElement, no: number): HTMLElement {
  const found = host.querySelector(`.pptx-card[data-slide="${no}"]`);
  expect(found, `缺少 .pptx-card[data-slide="${no}"]`).not.toBeNull();
  return found as HTMLElement;
}

/** jsdom 无布局：给卡片与图片钉一个可预测的几何，供视口前 600px 判定。 */
function pinLayout(host: HTMLElement): void {
  const cards = host.querySelector('.pptx-cards') as HTMLElement | null;
  if (cards) {
    Object.defineProperty(cards, 'clientHeight', { configurable: true, value: 400 });
    Object.defineProperty(cards, 'scrollTop', { configurable: true, writable: true, value: 0 });
    cards.getBoundingClientRect = () => ({
      x: 0, y: 0, top: 0, left: 0, right: 800, bottom: 400, width: 800, height: 400, toJSON() { return {}; },
    });
  }
  host.querySelectorAll<HTMLElement>('.pptx-card').forEach(el => {
    const no = Number(el.dataset.slide);
    const top = (no - 1) * 900;
    el.getBoundingClientRect = () => ({
      x: 0, y: top, top, left: 0, right: 640, bottom: top + 360, width: 640, height: 360, toJSON() { return {}; },
    });
    Object.defineProperty(el, 'offsetTop', { configurable: true, value: top });
    Object.defineProperty(el, 'offsetHeight', { configurable: true, value: 360 });
  });
  host.querySelectorAll<HTMLElement>('.pptx-img, .pptx-img-missing').forEach(el => {
    const owner = el.closest('.pptx-card') as HTMLElement | null;
    const top = owner ? Number(owner.dataset.slide) - 1 : 0;
    const y = top * 900 + 40;
    el.getBoundingClientRect = () => ({
      x: 0, y, top: y, left: 0, right: 80, bottom: y + 40, width: 80, height: 40, toJSON() { return {}; },
    });
  });
}

class FakeObserver {
  static instances: FakeObserver[] = [];
  readonly targets = new Set<Element>();
  constructor(readonly callback: IntersectionObserverCallback, readonly options?: IntersectionObserverInit) {
    FakeObserver.instances.push(this);
  }
  observe(target: Element): void { this.targets.add(target); }
  unobserve(target: Element): void { this.targets.delete(target); }
  disconnect(): void { this.targets.clear(); }
  takeRecords(): IntersectionObserverEntry[] { return []; }
  /** 只把进入视口前 600px 的图片标为相交，模拟 FR-077 的取用门槛。 */
  flush(): void {
    const rootMargin = this.options?.rootMargin ?? '';
    const lookahead = /(-?\d+(?:\.\d+)?)px/.exec(rootMargin);
    const margin = lookahead ? Math.abs(Number(lookahead[1])) : 0;
    const entries = [...this.targets].map(target => {
      const top = target.getBoundingClientRect().top;
      return {
        target,
        isIntersecting: top < 400 + margin,
        intersectionRatio: top < 400 + margin ? 1 : 0,
        boundingClientRect: target.getBoundingClientRect(),
        intersectionRect: target.getBoundingClientRect(),
        rootBounds: null,
        time: 0,
      } as IntersectionObserverEntry;
    });
    this.callback(entries, this as unknown as IntersectionObserver);
  }
}

async function mountView(opts?: {
  deck?: ReturnType<typeof sampleDeck> | Promise<ReturnType<typeof sampleDeck>>;
  onFallback?: (path: string, reason: unknown) => void;
}): Promise<{ host: HTMLDivElement; view: PptxView; flash: ReturnType<typeof vi.fn>; onFallback: ReturnType<typeof vi.fn> }> {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const flash = vi.fn();
  const onFallback = vi.fn(opts?.onFallback ?? (() => {}));
  if (opts?.deck instanceof Promise) ipc.pptxSlides.mockReturnValueOnce(opts.deck);
  else ipc.pptxSlides.mockResolvedValueOnce(opts?.deck ?? sampleDeck());
  const view = new PptxView(host, PATH, { flash, onFallback });
  await view.mount();
  pinLayout(host);
  FakeObserver.instances.forEach(observer => { observer.flush(); });
  await Promise.resolve();
  return { host, view, flash, onFallback };
}

beforeEach(() => {
  FakeObserver.instances = [];
  if (typeof Element.prototype.scrollIntoView !== 'function') {
    Element.prototype.scrollIntoView = function scrollIntoView() { /* jsdom 无布局 */ };
  }
  vi.stubGlobal('IntersectionObserver', FakeObserver);
  vi.stubGlobal('ResizeObserver', class {
    observe(): void {}
    unobserve(): void {}
    disconnect(): void {}
  });
  ipc.pptxMedia.mockImplementation(async (_path: string, entry: string) => {
    if (entry === over.entry) throw new Error('PPTX_MEDIA_LIMIT:16MiB');
    if (entry === bad.entry) throw new Error('PPTX_MEDIA_UNSUPPORTED');
    return PNG;
  });
});

afterEach(() => {
  document.body.replaceChildren();
  vi.clearAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('T007 幻灯片卡片 DOM 钩子', () => {
  it('渲染契约 §6 的卡片、标题、要点、表格、图片、备注、翻页与触限钩子', async () => {
    const { host, view } = await mountView();
    const root = host.querySelector('.pptx-view');
    expect(root).not.toBeNull();
    expect(host.querySelector('.pptx-cards')).not.toBeNull();
    expect(host.querySelectorAll('.pptx-card')).toHaveLength(4);

    const first = card(host, 1);
    expect(first.querySelector('.pptx-card-title')?.textContent).toContain('开场');
    expect(first.querySelector('.pptx-card-sub')?.textContent).toContain('季度回顾');
    expect(first.querySelector('.pptx-bullets')).not.toBeNull();
    const levels = [...first.querySelectorAll('.pptx-bullet')].map(el => (el as HTMLElement).dataset.level);
    expect(levels).toEqual(['0', '1', '2']);
    expect(first.querySelector('.pptx-notes')?.textContent).toContain('先讲背景');
    expect(first.querySelector('.pptx-notes-toggle')).not.toBeNull();

    const second = card(host, 2);
    const table = second.querySelector('.pptx-table');
    expect(table?.textContent).toContain('指标');
    expect(table?.textContent).toContain('活跃');
    expect(second.querySelector('.pptx-limit, .pptx-view .pptx-limit, .pptx-card .pptx-limit') ?? host.querySelector('.pptx-limit')).not.toBeNull();
    expect(host.textContent).toMatch(/PPTX_BULLETS_LIMIT|要点/);

    expect(host.querySelector('.pptx-pager')).not.toBeNull();
    expect(host.querySelector('.pptx-page-input')).not.toBeNull();
    expect(host.querySelector('.pptx-img, .pptx-img-missing')).not.toBeNull();
    view.destroy();
  });

  it('隐藏页带 .hidden-slide，大纲名称为「第 N 页 · 标题」或「第 N 页」，隐藏页附「已隐藏」', async () => {
    const { host, view } = await mountView();
    expect(card(host, 4).classList.contains('hidden-slide')).toBe(true);
    expect(card(host, 1).classList.contains('hidden-slide')).toBe(false);
    const outline = view.outline();
    expect(outline.map(entry => entry.key)).toEqual([0, 1, 2, 3]);
    expect(outline.map(entry => entry.name)).toEqual([
      '第 1 页 · 开场',
      '第 2 页 · 数据',
      '第 3 页',
      '第 4 页 · 附录 已隐藏',
    ]);
    expect(outline[3].name.endsWith('已隐藏')).toBe(true);
    view.destroy();
  });
});

describe('T007 备注折叠跨翻页保持', () => {
  it('备注默认展开，折叠后加 .collapsed，翻页后仍保持', async () => {
    const { host, view } = await mountView();
    const notes = () => card(host, 1).querySelector('.pptx-notes') as HTMLElement;
    expect(notes().classList.contains('collapsed')).toBe(false);
    const toggle = card(host, 1).querySelector('.pptx-notes-toggle') as HTMLButtonElement;
    expect(toggle.tabIndex).toBeGreaterThanOrEqual(0);
    toggle.click();
    expect(notes().classList.contains('collapsed')).toBe(true);

    const input = host.querySelector('.pptx-page-input') as HTMLInputElement;
    input.value = '3';
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    await vi.waitFor(() => {
      const current = host.querySelector('.pptx-card.is-current, .pptx-card[aria-current="true"], .pptx-card.pptx-card-current');
      expect(current?.getAttribute('data-slide') ?? host.querySelector('.pptx-pager')?.textContent).toMatch(/3/);
    });

    expect(notes().classList.contains('collapsed')).toBe(true);
    const next = host.querySelector('.pptx-pager button:last-of-type') as HTMLButtonElement;
    next.click();
    expect(card(host, 4).classList.contains('is-current')).toBe(true);
    expect(required(card(host, 4).querySelector('.pptx-notes')).classList.contains('collapsed')).toBe(true);
    expect(notes().classList.contains('collapsed')).toBe(true);
    view.destroy();
  });
});

describe('T007 缩放 0.5–2.0 步长 0.1', () => {
  function readZoom(host: HTMLElement): number {
    const root = host.querySelector('.pptx-view') as HTMLElement;
    const marked = root.dataset.zoom
      ?? host.querySelector<HTMLElement>('[data-zoom]')?.dataset.zoom
      ?? '';
    if (marked) return Number(marked);
    const styled = root.style.getPropertyValue('--pptx-zoom') || root.style.zoom;
    if (styled) return Number.parseFloat(styled);
    const transform = (host.querySelector('.pptx-cards') as HTMLElement | null)?.style.transform ?? '';
    const scale = /scale\(([\d.]+)\)/.exec(transform);
    expect(scale, '缩放应写到 data-zoom、--pptx-zoom 或 style.transform').not.toBeNull();
    return Number(required(scale)[1]);
  }

  it('默认 1，Ctrl+滚轮按 0.1 步进并钳在 0.5–2.0', async () => {
    const { host, view } = await mountView();
    expect(readZoom(host)).toBeCloseTo(1, 5);
    const target = (host.querySelector('.pptx-cards') ?? host.querySelector('.pptx-view')) as HTMLElement;
    const wheel = (deltaY: number) => {
      const event = new WheelEvent('wheel', { deltaY, ctrlKey: true, bubbles: true, cancelable: true });
      target.dispatchEvent(event);
      return event;
    };
    expect(wheel(-1).defaultPrevented).toBe(true);
    expect(readZoom(host)).toBeCloseTo(1.1, 5);
    for (let i = 0; i < 20; i++) wheel(-1);
    expect(readZoom(host)).toBeCloseTo(2, 5);
    expect(readZoom(host)).toBeLessThanOrEqual(2);
    for (let i = 0; i < 30; i++) wheel(1);
    expect(readZoom(host)).toBeCloseTo(0.5, 5);
    expect(readZoom(host)).toBeGreaterThanOrEqual(0.5);
    view.setFontSize(16);
    expect(readZoom(host)).toBeCloseTo(0.5, 5);
    view.destroy();
  });
});

describe('T007 大纲定位与翻页键盘', () => {
  it('revealOutline 把目标卡片滚进容器', async () => {
    const { host, view } = await mountView();
    const cards = host.querySelector('.pptx-cards') as HTMLElement;
    const target = card(host, 4);
    const scrolled = vi.fn();
    target.scrollIntoView = scrolled;
    view.revealOutline(3);
    view.revealOutline('3');
    const moved = cards.scrollTop > 0 || scrolled.mock.calls.length > 0
      || target.classList.contains('is-current');
    expect(moved).toBe(true);
    view.destroy();
  });

  it('翻页控件可键盘聚焦并触发', async () => {
    const { host, view } = await mountView();
    const pager = required(host.querySelector('.pptx-pager'));
    const controls = [...pager.querySelectorAll<HTMLElement>('button, [role="button"], input')];
    expect(controls.length).toBeGreaterThan(0);
    for (const control of controls) {
      expect(control.tabIndex, `${control.className || control.tagName} 必须可聚焦`).toBeGreaterThanOrEqual(0);
      expect(control.getAttribute('tabindex')).not.toBe('-1');
    }
    const input = host.querySelector('.pptx-page-input') as HTMLInputElement;
    input.focus();
    expect(document.activeElement).toBe(input);
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    expect(input.value).toBe('1');
    input.value = '2';
    const enter = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
    input.dispatchEvent(enter);
    await vi.waitFor(() => {
      const current = host.querySelector('.pptx-card.is-current, .pptx-card[aria-current="true"]');
      expect(current?.getAttribute('data-slide')).toBe('2');
    });
    expect(view.page).toBe(2);
    view.destroy();
  });
});

describe('卡片滚动同步当前页', () => {
  it('滚过一张幻灯片后页码跟着视口更新并通知右轨', async () => {
    const { host, view } = await mountView();
    const sync = vi.fn();
    view.onRailSync = sync;
    const cards = host.querySelector('.pptx-cards') as HTMLElement;
    host.querySelectorAll<HTMLElement>('.pptx-card').forEach(el => {
      const top = (Number(el.dataset.slide) - 1) * 900 - 900;
      el.getBoundingClientRect = () => ({
        x: 0, y: top, top, left: 0, right: 640, bottom: top + 360, width: 640, height: 360, toJSON() { return {}; },
      });
    });
    cards.dispatchEvent(new Event('scroll'));
    expect(view.page).toBe(2);
    expect((host.querySelector('.pptx-page-input') as HTMLInputElement).value).toBe('2');
    expect(card(host, 2).classList.contains('is-current')).toBe(true);
    expect(card(host, 1).classList.contains('is-current')).toBe(false);
    expect(sync).toHaveBeenCalled();
    view.destroy();
  });

  it('列表触底时即使末张卡片停在半屏也按最后一页计（跳页后页码不回退）', async () => {
    const deck = sampleDeck();
    const { host, view } = await mountView({ deck: { ...deck, slides: deck.slides.slice(0, 2) } });
    const cards = host.querySelector('.pptx-cards') as HTMLElement;
    Object.defineProperty(cards, 'clientHeight', { configurable: true, value: 400 });
    Object.defineProperty(cards, 'scrollHeight', { configurable: true, value: 1000 });
    Object.defineProperty(cards, 'scrollTop', { configurable: true, writable: true, value: 600 });
    // 触底后第 2 张仍停在视口上沿之下：旧逻辑会把它判成第 1 页。
    host.querySelectorAll<HTMLElement>('.pptx-card').forEach(el => {
      const top = el.dataset.slide === '1' ? -600 : 40;
      el.getBoundingClientRect = () => ({
        x: 0, y: top, top, left: 0, right: 640, bottom: top + 360, width: 640, height: 360, toJSON() { return {}; },
      });
    });
    cards.dispatchEvent(new Event('scroll'));
    expect(view.page).toBe(2);
    expect(card(host, 2).classList.contains('is-current')).toBe(true);
    view.destroy();
  });

  it('窄版心卡片贴到内容区上沿时页码不回退（容器上沿扣掉内边距）', async () => {
    const deck = sampleDeck();
    const { host, view } = await mountView({ deck: { ...deck, slides: deck.slides.slice(0, 2) } });
    const cards = host.querySelector('.pptx-cards') as HTMLElement;
    cards.style.paddingTop = '24px';
    Object.defineProperty(cards, 'clientHeight', { configurable: true, value: 400 });
    Object.defineProperty(cards, 'scrollHeight', { configurable: true, value: 1000 });
    Object.defineProperty(cards, 'scrollTop', { configurable: true, writable: true, value: 300 });
    // 列表未触底，第 2 张卡片正好停在 24px 内边距之后：旧逻辑拿边框盒上沿比，差 24 > 1 会判回第 1 页。
    host.querySelectorAll<HTMLElement>('.pptx-card').forEach(el => {
      const top = el.dataset.slide === '1' ? -300 : 24;
      el.getBoundingClientRect = () => ({
        x: 0, y: top, top, left: 0, right: 640, bottom: top + 360, width: 640, height: 360, toJSON() { return {}; },
      });
    });
    cards.dispatchEvent(new Event('scroll'));
    expect(view.page).toBe(2);
    expect(card(host, 2).classList.contains('is-current')).toBe(true);
    view.destroy();
  });
});

describe('T007 查找命中高亮', () => {
  it('openFindBar 后命中文字被高亮，findStep 可移动', async () => {
    const { host, view } = await mountView();
    view.openFindBar('增长');
    await vi.waitFor(() => {
      const hit = host.querySelector('mark, .find-hit, .pptx-find-hit, [data-find-hit]');
      expect(hit?.textContent ?? '').toContain('增长');
    });
    view.openFindBar('讲');
    await vi.waitFor(() => expect(host.querySelectorAll('.pptx-find-hit').length).toBe(2));
    const currentFlags = () => [...host.querySelectorAll('.pptx-find-hit')].map(el => el.classList.contains('is-current'));
    view.findStep(1);
    expect(currentFlags()).toEqual([true, false]);
    view.findStep(1);
    expect(currentFlags()).toEqual([false, true]);
    view.findStep(-1);
    expect(currentFlags()).toEqual([true, false]);
    view.destroy();
  });

  // 回归锁：修前拿不带 g 的正则做 exec 循环，有一处命中就永远返回同一处——本用例连同一元素里的第一处
  // 都走不到，进程内存耗尽崩溃（整份文件只剩 6 项能跑完）。真实使用中在幻灯片视图查找会卡死。
  it('同一元素里的多处命中都被标出，文字逐字保留', async () => {
    const { host, view } = await mountView();
    view.openFindBar('讲'); // 备注「先讲背景，再讲数字。」里有两处
    await vi.waitFor(() => expect(host.querySelectorAll('.pptx-find-hit').length).toBeGreaterThanOrEqual(2));
    const marks = [...host.querySelectorAll('.pptx-find-hit')];
    expect(marks.map(mark => mark.textContent)).toEqual(['讲', '讲']);
    const notes = required(host.querySelector('.pptx-notes p'));
    expect(notes.textContent).toBe('先讲背景，再讲数字。');
    view.destroy();
  });

  it('正则模式复用统一匹配器：零长命中不画空标记，也不会卡住', async () => {
    const { host, view } = await mountView();
    (view as unknown as { paintFind(needle: string, opts: Record<string, boolean>): void }).paintFind('讲*', { caseSensitive: false, wholeWord: false, regex: true });
    const marks = [...host.querySelectorAll('.pptx-find-hit')];
    expect(marks.map(mark => mark.textContent)).toEqual(['讲', '讲']);
    expect(required(host.querySelector('.pptx-notes p')).textContent).toBe('先讲背景，再讲数字。');
    // 非法正则不高亮，也不抛出
    (view as unknown as { paintFind(needle: string, opts: Record<string, boolean>): void }).paintFind('(', { caseSensitive: false, wholeWord: false, regex: true });
    expect(host.querySelectorAll('.pptx-find-hit')).toHaveLength(0);
    view.destroy();
  });
});

describe('T007 加载、取消与失败回退', () => {
  it('pptxSlides 永不 resolve 时显示加载且可取消，取消后无半成品', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    ipc.pptxSlides.mockImplementation(() => new Promise(() => {}));
    const view = new PptxView(host, PATH, { flash: vi.fn(), onFallback: vi.fn() });
    const mounting = view.mount();
    mounting.catch(() => {});
    await vi.waitFor(() => expect(host.querySelector('[role="status"], .pptx-loading')).not.toBeNull());
    const cancel = host.querySelector('[data-action="cancel"], .pptx-cancel, button') as HTMLButtonElement;
    expect(cancel, '加载态必须提供可触发的取消控件').not.toBeNull();
    cancel.click();
    expect(host.querySelector('.pptx-loading, .pptx-card')).toBeNull();
    view.destroy();
    vi.useFakeTimers();
    // 保留原 30ms 观察窗：取消并销毁后不得再补建任何卡片。
    await vi.advanceTimersByTimeAsync(30);
    expect(host.querySelector('.pptx-card')).toBeNull();
    expect(host.querySelector('.pptx-card-title, .pptx-table, .pptx-img')).toBeNull();
    expect(host.textContent ?? '').not.toContain('开场');
  });

  it('提取失败调用 onFallback，且不留下卡片', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const reason = new Error('OOXML_PACKAGE_LIMIT:100MiB');
    ipc.pptxSlides.mockRejectedValueOnce(reason);
    const onFallback = vi.fn();
    const view = new PptxView(host, PATH, { flash: vi.fn(), onFallback });
    await view.mount();
    expect(onFallback).toHaveBeenCalledWith(PATH, expect.anything());
    const passed = onFallback.mock.calls[0]?.[1];
    expect(String(passed instanceof Error ? passed.message : passed)).toContain('OOXML_PACKAGE_LIMIT:100MiB');
    expect(host.querySelector('.pptx-card')).toBeNull();
    view.destroy();
  });
});

describe('T007 图片按需取用与占位', () => {
  it('未进入视口前 600px 不调用 pptxMedia；超限或不支持类型显示 .pptx-img-missing', async () => {
    const { host, view } = await mountView();
    const entries = ipc.pptxMedia.mock.calls.map(call => call[1]);
    expect(entries).toContain(near.entry);
    expect(entries).not.toContain(far.entry);
    const missing = [...host.querySelectorAll('.pptx-img-missing')];
    expect(missing.length).toBeGreaterThanOrEqual(2);
    const reasons = missing.map(el => el.textContent ?? '').join('\n');
    expect(reasons).toMatch(/PPTX_MEDIA_LIMIT:16MiB|16\s?MiB|超限/);
    expect(reasons).toMatch(/PPTX_MEDIA_UNSUPPORTED|不支持/);
    expect(card(host, 1).textContent).toContain('开场');
    view.destroy();
    expect(ipc.pptxMedia.mock.calls.map(call => call[1])).not.toContain(far.entry);
  });
});

describe('幻灯片卡片阴影', () => {
  it('旧内核的回退成立：基础阴影是不含变量的声明，带 color-mix() 的抬升阴影只在 @supports 条件块里', () => {
    const style = document.createElement('style');
    style.textContent = appCss;
    document.head.append(style);
    try {
      const rules = [...required(style.sheet).cssRules];
      const base = required(rules.filter((rule): rule is CSSStyleRule => (rule as CSSStyleRule).selectorText === '.pptx-card').at(-1));
      expect(base.style.getPropertyValue('box-shadow')).toBe('var(--shadow-sm)');
      const grouped = rules.filter((rule): rule is CSSGroupingRule => 'cssRules' in rule);
      const lifted = grouped.flatMap(group => Array.from(group.cssRules, rule => rule as CSSStyleRule)).filter(rule => rule.selectorText === '.pptx-card');
      expect(lifted).toHaveLength(1);
      // 抬升阴影的声明原文：jsdom 的声明解析不认 color-mix()，从规则上读不到值，按原文核对
      expect(appCss).toMatch(/@supports \(box-shadow:[^{]*color-mix\([^)]*\)\)\{\.pptx-card\{box-shadow:[^}]*color-mix\(/);
    } finally {
      style.remove();
    }
  });
});
