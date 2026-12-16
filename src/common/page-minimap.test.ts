// @vitest-environment jsdom
// 选页小地图组件：虚拟化窗口、点击 / 键盘选页、当前页高亮与保护锁、PDF 缩略图队列。
import { required } from '../../tests/required';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PAGE_MINIMAP_SLOT, PageMinimap } from './page-minimap';
import type { PageRailAdapter } from './rail-surface';

/** 基础适配器：pageInfo 按需给摘要，缩略图能力由用例决定。 */
function adapterOf(pages: number, extra: Partial<PageRailAdapter> = {}): PageRailAdapter & { jump: ReturnType<typeof vi.fn> } {
  const jump = vi.fn();
  const adapter: PageRailAdapter & { jump: ReturnType<typeof vi.fn> } = {
    kind: 'pages',
    pageCount: () => pages,
    currentPage: () => current,
    jumpToPage: jump,
    jump,
    ...extra,
  };
  return adapter;
}

let current = 1;
let rail: HTMLElement;

function mount(adapter: PageRailAdapter, height = 300): PageMinimap {
  rail = document.createElement('div');
  document.body.append(rail);
  const minimap = new PageMinimap(rail, adapter);
  Object.defineProperty(minimap.root, 'clientHeight', { configurable: true, value: height });
  minimap.sync();
  return minimap;
}

/** 触发滚停防抖并让低优先级泵把当前任务队列跑到等待 adapter 为止。 */
async function pumpOnce(): Promise<void> {
  await vi.advanceTimersByTimeAsync(120);
  await vi.runAllTimersAsync();
}
/** 已完成的缩略图任务让出后，泵继续取下一个。 */
async function resumePump(): Promise<void> {
  await Promise.resolve();
  await vi.runAllTimersAsync();
}

beforeEach(() => {
  current = 1;
  document.body.replaceChildren();
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('虚拟化窗口', () => {
  it('200 页文档常驻卡片不超过 20，占位高度等于页数 × 槽高', () => {
    const minimap = mount(adapterOf(200));
    try {
      expect(minimap.root.querySelectorAll('.page-minimap-card').length).toBeLessThanOrEqual(20);
      expect(required(minimap.root.querySelector<HTMLElement>('.page-minimap-spacer')).style.height)
        .toBe(`${200 * PAGE_MINIMAP_SLOT}px`);
      for (const offset of [0, 60, 140, 199]) {
        minimap.root.scrollTop = offset * PAGE_MINIMAP_SLOT;
        minimap.root.dispatchEvent(new Event('scroll'));
        const cards = minimap.root.querySelectorAll<HTMLElement>('.page-minimap-card');
        expect(cards.length).toBeLessThanOrEqual(20);
        const hits = [...cards].filter(card => Number(card.dataset.page) === offset + 1);
        expect(hits.length, `第 ${offset + 1} 页应落在窗口内`).toBe(1);
      }
    } finally {
      minimap.remove();
    }
  });

  it('单页文档也保留页号卡片与占位高度', () => {
    const minimap = mount(adapterOf(1));
    try {
      expect(minimap.root.querySelectorAll('.page-minimap-card')).toHaveLength(1);
      expect(required(minimap.root.querySelector<HTMLElement>('.page-minimap-spacer')).style.height)
        .toBe(`${PAGE_MINIMAP_SLOT}px`);
    } finally {
      minimap.remove();
    }
  });
});

describe('选页交互', () => {
  it('点击卡片把该页码交给适配器并立即高亮', () => {
    const adapter = adapterOf(200);
    const minimap = mount(adapter);
    try {
      const card = required(minimap.root.querySelector<HTMLElement>('[data-page="3"]'));
      card.click();
      expect(adapter.jump).toHaveBeenCalledWith(3);
      expect(card.classList.contains('is-current')).toBe(true);
    } finally {
      minimap.remove();
    }
  });

  it('↑/↓/Home/End 在聚焦的列表上选页', () => {
    const adapter = adapterOf(200);
    const minimap = mount(adapter);
    try {
      const key = (name: string): void => {
        minimap.root.dispatchEvent(new KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true }));
      };
      key('ArrowDown');
      key('ArrowDown');
      key('ArrowUp');
      key('Home');
      key('End');
      expect(adapter.jump.mock.calls.map(call => call[0])).toEqual([2, 3, 2, 1, 200]);
    } finally {
      minimap.remove();
    }
  });

  it('当前页变化即移动高亮并把该页滚入可见区', () => {
    const adapter = adapterOf(200);
    const minimap = mount(adapter);
    try {
      current = 150;
      minimap.sync();
      const card = minimap.root.querySelector<HTMLElement>('[data-page="150"]');
      expect(card).not.toBeNull();
      expect(required(card).classList.contains('is-current')).toBe(true);
      expect(minimap.root.scrollTop).toBeGreaterThan(0);
      expect(minimap.root.querySelectorAll('.page-minimap-card.is-current')).toHaveLength(1);
    } finally {
      minimap.remove();
    }
  });

  it('用户滚轮浏览后 600ms 内不反抢滚动位置，之后恢复跟随', () => {
    vi.useFakeTimers();
    const adapter = adapterOf(200);
    const minimap = mount(adapter);
    try {
      minimap.root.dispatchEvent(new WheelEvent('wheel'));
      current = 150;
      minimap.sync();
      expect(minimap.root.scrollTop).toBe(0);
      vi.advanceTimersByTime(600);
      minimap.sync();
      expect(minimap.root.scrollTop).toBeGreaterThan(0);
      expect(required(minimap.root.querySelector('[data-page="150"]')).classList.contains('is-current')).toBe(true);
    } finally {
      minimap.remove();
    }
  });
});

describe('缩略图', () => {
  function pendingAdapter(pages: number) {
    const calls: Array<{ page: number; signal: AbortSignal; resolve: () => void }> = [];
    let active = 0;
    let maxActive = 0;
    const renderThumbnail = vi.fn((page: number, _canvas: HTMLCanvasElement, signal: AbortSignal) => {
      active++;
      maxActive = Math.max(maxActive, active);
      const task = new Promise<void>(resolve => {
        calls.push({ page, signal, resolve: () => { active--; resolve(); } });
      });
      return task;
    });
    const adapter = adapterOf(pages, { renderThumbnail });
    return { adapter, calls, maxActive: () => maxActive };
  }

  it('滚停 120ms 后才绘制、只请求可见卡片、并发恒为 1', async () => {
    vi.useFakeTimers();
    const { adapter, calls, maxActive } = pendingAdapter(200);
    const minimap = mount(adapter);
    try {
      expect(calls).toHaveLength(0);
      await pumpOnce();
      expect(calls.map(call => call.page)).toEqual([1]);
      // 第一张未完成前不再启动第二张
      await vi.advanceTimersByTimeAsync(500);
      await vi.runAllTimersAsync();
      expect(calls.map(call => call.page)).toEqual([1]);
      calls[0].resolve();
      await resumePump();
      expect(calls.map(call => call.page)).toEqual([1, 2]);
      calls[1].resolve();
      await resumePump();
      expect(calls.map(call => call.page)).toEqual([1, 2, 3]);
      calls[2].resolve();
      await resumePump();
      // 300px 视口只覆盖前 3 张卡片；overscan 卡片不请求缩略图
      expect(calls.map(call => call.page)).toEqual([1, 2, 3]);
      expect(maxActive()).toBe(1);
      expect(required(minimap.root.querySelector('[data-page="1"]')).classList.contains('has-thumb')).toBe(true);
    } finally {
      minimap.remove();
    }
  });

  it('版式版本变化（如旋转 180°，宽高比不变）即作废已绘制的缩略图并重画', async () => {
    vi.useFakeTimers();
    let version = 0;
    const { adapter, calls } = pendingAdapter(200);
    adapter.thumbnailVersion = () => version;
    const minimap = mount(adapter);
    try {
      await pumpOnce();
      calls[0].resolve();
      await resumePump();
      calls[1].resolve();
      await resumePump();
      calls[2].resolve();
      await resumePump();
      const first = required(minimap.root.querySelector<HTMLElement>('[data-page="1"]'));
      expect(first.classList.contains('has-thumb')).toBe(true);
      expect(first.dataset.thumbVersion).toBe('0');
      version = 180;
      minimap.sync();
      expect(first.classList.contains('has-thumb')).toBe(false);
      await pumpOnce();
      expect(calls.filter(call => call.page === 1)).toHaveLength(2);
    } finally {
      minimap.remove();
    }
  });

  it('卡片离开窗口即取消在途任务，新窗口只请求新的可见页', async () => {
    vi.useFakeTimers();
    const { adapter, calls } = pendingAdapter(200);
    const minimap = mount(adapter);
    try {
      await pumpOnce();
      expect(calls).toHaveLength(1);
      const first = calls[0];
      minimap.root.scrollTop = 100 * PAGE_MINIMAP_SLOT;
      minimap.root.dispatchEvent(new Event('scroll'));
      expect(first.signal.aborted).toBe(true);
      first.resolve();
      await resumePump();
      await pumpOnce();
      expect(calls).toHaveLength(2);
      expect(calls[1].page).toBeGreaterThanOrEqual(101);
      expect(calls[1].page).toBeLessThanOrEqual(103);
      expect(calls[1].signal.aborted).toBe(false);
    } finally {
      minimap.remove();
    }
  });

  it('卸载会中止在途缩略图并清空右轨', async () => {
    vi.useFakeTimers();
    const { adapter, calls } = pendingAdapter(10);
    const minimap = mount(adapter);
    await pumpOnce();
    expect(calls).toHaveLength(1);
    minimap.remove();
    expect(calls[0].signal.aborted).toBe(true);
    expect(rail.childElementCount).toBe(0);
  });
});

describe('Word / 幻灯片纯 CSS 骨架', () => {
  it('没有 renderThumbnail 时不建画布，按 previewLines 与宽高比画骨架', () => {
    const adapter = adapterOf(5, {
      pageInfo: page => ({ page, aspectRatio: 16 / 9, previewLines: [0.9, 0.6, 0.4] }),
    });
    const minimap = mount(adapter);
    try {
      const card = required(minimap.root.querySelector<HTMLElement>('[data-page="1"]'));
      expect(card.querySelector('.page-minimap-canvas')).toBeNull();
      expect(card.querySelectorAll('.page-minimap-line')).toHaveLength(3);
      const thumb = required(card.querySelector<HTMLElement>('.page-minimap-thumb'));
      expect(Number(thumb.style.getPropertyValue('--page-ratio'))).toBeCloseTo(16 / 9, 5);
    } finally {
      minimap.remove();
    }
  });

  it('带页摘要标签时给卡片挂 has-label 并设置 title 悬停提示，DOM 顺序为缩略图 → 页码 → 标签', () => {
    const adapter = adapterOf(2, {
      pageInfo: page => ({ page, label: `章节标题 ${page}`, aspectRatio: Math.SQRT1_2, previewLines: [0.8, 0.5] }),
    });
    const minimap = mount(adapter);
    try {
      const card = required(minimap.root.querySelector<HTMLElement>('[data-page="1"]'));
      expect(card.classList.contains('has-label')).toBe(true);
      expect([...card.children].map(el => el.className)).toEqual([
        'page-minimap-thumb',
        'page-minimap-no',
        'page-minimap-label',
      ]);
      expect(required(card.querySelector<HTMLElement>('.page-minimap-label')).title).toBe('章节标题 1');
    } finally {
      minimap.remove();
    }
  });
});

describe('显隐', () => {
  it('setVisible(false) 隐藏内容，恢复后重新同步', () => {
    const minimap = mount(adapterOf(10));
    try {
      minimap.setVisible(false);
      expect(minimap.root.style.display).toBe('none');
      minimap.setVisible(true);
      expect(minimap.root.style.display).toBe('');
      expect(minimap.root.querySelectorAll('.page-minimap-card').length).toBeGreaterThan(0);
    } finally {
      minimap.remove();
    }
  });
});
