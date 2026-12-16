// @vitest-environment jsdom
// 008 Foundational T005：右轨宿主的对账判定、销毁、设置、同步合并与空操作
//（contracts/rail-host.md §4、§7；data-model.md §1 的对账判定表与不变量 I1–I5）。
// 宿主的 sync 按 rAF 合并；这里把 requestAnimationFrame 换成可手动放帧的替身。
import { required } from './required';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Minimap } from '../src/text-view/minimap';
import { createRailHost, isRailParticipant, type RailHost } from '../src/shell/rail-host';
import type { MinimapAdapter, RailParticipant } from '../src/common/rail-surface';

const frames: FrameRequestCallback[] = [];
const flush = (): void => { while (frames.length) required(frames.shift())(0); };

function adapter(): MinimapAdapter {
  return {
    scrollTop: () => 0, scrollHeight: () => 1000, clientHeight: () => 400,
    scrollTo: () => {}, totalLines: () => 100, lineText: () => 'text',
  };
}

/** 实现视图协议的参与者。adapterOf 给函数时每次调用重新取值，用来模拟「尚未就绪 → 就绪」。 */
function participant(adapterOf: MinimapAdapter | null | (() => MinimapAdapter | null) = adapter()): RailParticipant {
  return { railAdapter: () => (typeof adapterOf === 'function' ? adapterOf() : adapterOf) };
}

let rail: HTMLElement;
let host: RailHost;
beforeEach(() => {
  frames.length = 0;
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => { frames.push(callback); return frames.length; });
  vi.stubGlobal('cancelAnimationFrame', vi.fn());
  document.body.innerHTML = '';
  rail = document.createElement('div');
  rail.id = 'editorRail';
  document.body.append(rail);
  host = createRailHost(rail, { minimapEnabled: true, autoHideShort: false });
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe('对账判定表（data-model.md §1）', () => {
  it('无参与者：释放，右轨隐藏', () => {
    host.claim(participant(), adapter());
    expect(host.owner()).not.toBeNull();
    host.reconcile(null);
    expect(host.owner()).toBeNull();
    expect(rail.style.display).toBe('none');
    expect(rail.childElementCount).toBe(0);
  });

  it('不实现协议的对象一律视为不使用右轨——这是例外的唯一表达方式，没有名单', () => {
    host.claim(participant(), adapter());
    for (const stranger of [{}, { path: 'a.csv', route: 'text' }, document.createElement('div'), undefined, null]) {
      host.reconcile(stranger);
      expect(host.owner()).toBeNull();
      expect(rail.style.display).toBe('none');
    }
    expect(isRailParticipant({ railAdapter: () => null })).toBe(true);
    expect(isRailParticipant({})).toBe(false);
  });

  it('参与者尚未就绪（railAdapter 返回 null）：释放；就绪后再次对账即占有', () => {
    let ready = false;
    const view = participant(() => (ready ? adapter() : null));
    host.reconcile(view);
    expect(host.owner()).toBeNull();
    expect(rail.style.display).toBe('none');
    ready = true;
    host.reconcile(view);
    expect(host.owner()).toBe(view);
    expect(rail.style.display).toBe('');
    expect(rail.querySelectorAll('.vscroll')).toHaveLength(1);
  });

  it('已是占有者：不动作，不重建组件（I5：占有关系只在 reconcile 时改变）', () => {
    const view = participant();
    const remove = vi.spyOn(Minimap.prototype, 'remove');
    host.reconcile(view);
    const track = rail.querySelector('.vscroll');
    host.sync(); flush();
    host.reconcile(view);
    host.reconcile(view);
    expect(host.owner()).toBe(view);
    expect(rail.querySelector('.vscroll')).toBe(track);
    expect(remove).not.toHaveBeenCalled();
    expect(rail.querySelectorAll('.vscroll')).toHaveLength(1);
  });

  it('不是占有者：释放旧占有者并重新占有，同一时刻至多一个租约（I1）', () => {
    const first = participant();
    const second = participant();
    const remove = vi.spyOn(Minimap.prototype, 'remove');
    host.claim(first, adapter());
    host.reconcile(second);
    expect(remove).toHaveBeenCalledTimes(1);
    expect(host.owner()).toBe(second);
    expect(rail.querySelectorAll('.vscroll')).toHaveLength(1);
    expect(rail.querySelectorAll('.minimap')).toHaveLength(1);
  });
});

describe('租约与不变量', () => {
  it('release 对非占有者不动作；不带参与者时释放当前占有者', () => {
    const owner = participant();
    const remove = vi.spyOn(Minimap.prototype, 'remove');
    host.claim(owner, adapter());
    host.release(participant());
    expect(remove).not.toHaveBeenCalled();
    expect(host.owner()).toBe(owner);
    expect(rail.style.display).toBe('');
    host.release();
    expect(remove).toHaveBeenCalledTimes(1);
    expect(host.owner()).toBeNull();
    expect(rail.style.display).toBe('none');
  });

  it('释放即销毁组件：document 级监听与尺寸观察一并卸载（I4）', () => {
    const observers: Array<{ disconnect: ReturnType<typeof vi.fn> }> = [];
    vi.stubGlobal('ResizeObserver', class {
      disconnect = vi.fn();
      constructor() { observers.push(this); }
      observe() {}
      unobserve() {}
    });
    const add = vi.spyOn(document, 'addEventListener');
    const removeListener = vi.spyOn(document, 'removeEventListener');
    host.claim(participant(), adapter());
    const added = add.mock.calls.map(call => call[0]).filter(type => type === 'mousemove' || type === 'mouseup').length;
    expect(added).toBeGreaterThan(0);
    expect(observers.length).toBeGreaterThan(0);
    host.release();
    const removed = removeListener.mock.calls.map(call => call[0]).filter(type => type === 'mousemove' || type === 'mouseup');
    expect(removed).toHaveLength(added);
    for (const observer of observers) expect(observer.disconnect).toHaveBeenCalled();
    expect(rail.childElementCount).toBe(0);
  });

  it('容器显隐只随占有变化（I2、I3）：未占有即隐藏，同步与设置都不碰显隐', () => {
    expect(rail.style.display).toBe('none'); // 尚未占有
    host.claim(participant(), adapter());
    expect(rail.style.display).toBe('');
    host.configure({ minimapEnabled: false, autoHideShort: true });
    host.sync(); flush();
    host.sync(); flush();
    expect(rail.style.display).toBe('');
    host.release();
    expect(rail.style.display).toBe('none');
    host.sync(); flush();
    host.configure({ minimapEnabled: true, autoHideShort: false });
    expect(rail.style.display).toBe('none');
  });

  it('configure 对当前租约生效，并被后续 claim 采用', () => {
    host.claim(participant(), adapter());
    host.configure({ minimapEnabled: false, autoHideShort: true });
    expect(required(rail.querySelector<HTMLElement>('.minimap')).style.display).toBe('none');
    expect(required(rail.querySelector<HTMLElement>('.vscroll')).style.display).toBe('');
    host.release();
    host.claim(participant(), adapter());
    expect(required(rail.querySelector<HTMLElement>('.minimap')).style.display).toBe('none'); // 新组件沿用设置
    host.configure({ minimapEnabled: true, autoHideShort: false });
    expect(required(rail.querySelector<HTMLElement>('.minimap')).style.display).toBe('');
  });

  it('首挂与配置变化均一次性应用显隐和短文档偏好，禁用时不会先画一遍地图', () => {
    host.configure({ minimapEnabled: false, autoHideShort: true });
    const sync = vi.spyOn(Minimap.prototype, 'sync');
    host.claim(participant(), adapter());
    expect(sync).toHaveBeenCalledOnce();
    expect(rail.querySelector<HTMLElement>('.minimap')?.style.display).toBe('none');
    host.configure({ minimapEnabled: true, autoHideShort: false });
    expect(sync).toHaveBeenCalledTimes(2);
    expect(rail.querySelector<HTMLElement>('.minimap')?.style.display).toBe('');
  });

  it('同一帧多次 sync 只同步一次', () => {
    host.claim(participant(), adapter());
    const sync = vi.spyOn(Minimap.prototype, 'sync');
    host.sync(); host.sync(); host.sync();
    expect(sync).not.toHaveBeenCalled();
    expect(frames).toHaveLength(1);
    flush();
    expect(sync).toHaveBeenCalledTimes(1);
  });

  it('释放后不再执行已排队的同步', () => {
    host.claim(participant(), adapter());
    const sync = vi.spyOn(Minimap.prototype, 'sync');
    host.sync();
    host.release();
    flush();
    expect(sync).not.toHaveBeenCalled();
  });
});

// 008 US3 T024：缩略图宽度记忆的回归锁。宽度记忆改由「每次占有重建组件」承载之后才有意义——
// 修前源码编辑面靠 attach / detach 在暂存与恢复之间保留同一个组件实例，宽度随实例留在内存里。
describe('缩略图宽度的记忆（FR-006）', () => {
  it('第二次占有的组件沿用拖动分隔条后保存的宽度；双击分隔条后恢复默认宽度并清除记忆', () => {
    localStorage.removeItem('ZiEdit-mm-w');
    try {
      host.claim(participant(), adapter());
      // 松手时保存的是地图的实际宽度（offsetWidth）；jsdom 没有布局，用跟随内联宽度的替身（缺省 64）
      Object.defineProperty(required(rail.querySelector('.minimap')), 'offsetWidth', { get: () => 64, configurable: true });
      const map = required(rail.querySelector<HTMLElement>('.minimap'));
      Object.defineProperty(map, 'offsetWidth', { get: () => Number.parseInt(map.style.width) || 64, configurable: true });
      // 起点 64，向左拖 64 像素 → 128
      required(rail.querySelector<HTMLElement>('.mm-resize')).dispatchEvent(new MouseEvent('mousedown', { clientX: 300, bubbles: true }));
      document.dispatchEvent(new MouseEvent('mousemove', { clientX: 236 }));
      document.dispatchEvent(new MouseEvent('mouseup'));
      expect(required(rail.querySelector<HTMLElement>('.minimap')).style.width).toBe('128px');
      expect(localStorage.getItem('ZiEdit-mm-w')).toBe('128');
      host.release();
      host.claim(participant(), adapter());
      expect(required(rail.querySelector<HTMLElement>('.minimap')).style.width).toBe('128px');
      required(rail.querySelector<HTMLElement>('.mm-resize')).dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
      expect(required(rail.querySelector<HTMLElement>('.minimap')).style.width).toBe('');
      expect(localStorage.getItem('ZiEdit-mm-w')).toBe('');
    } finally {
      host.release();
      localStorage.removeItem('ZiEdit-mm-w');
    }
  });
});

describe('容器缺失', () => {
  it('RailHost.rail 缺失时全部操作为空操作', () => {
    const bare = createRailHost(null, { minimapEnabled: true, autoHideShort: false });
    const view = participant();
    expect(() => {
      bare.claim(view, adapter());
      bare.reconcile(view);
      bare.sync();
      bare.configure({ minimapEnabled: false, autoHideShort: true });
      bare.release();
      bare.release(view);
    }).not.toThrow();
    expect(bare.owner()).toBeNull();
    flush();
  });
});
