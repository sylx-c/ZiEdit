// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { attachSmoothWheel } from './smooth-wheel';

const cleanups: Array<() => void> = [];
afterEach(() => { for (const stop of cleanups.splice(0)) stop(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });
function reader(overflow: number) {
  const el = document.createElement('div');
  Object.defineProperties(el, { clientHeight: { value: 600 }, scrollHeight: { value: 600 + overflow } });
  let pending: FrameRequestCallback | undefined, time = 0;
  vi.spyOn(performance, 'now').mockImplementation(() => time);
  vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => { pending = cb; return 1; });
  vi.stubGlobal('cancelAnimationFrame', () => { pending = undefined; });
  cleanups.push(attachSmoothWheel(el));
  const wheel = (deltaY: number, options: WheelEventInit = {}, target: HTMLElement = el) => {
    const event = new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY, ...options });
    target.dispatchEvent(event); return event.defaultPrevented;
  };
  const advance = (ms: number) => { time += ms; const cb = pending; pending = undefined; cb?.(time); };
  return { el, wheel, advance };
}

describe('正文滚轮', () => {
  it.each([[60, 120, 0, 10], [6000, 120, 0, 120], [6000, 3, 1, 48], [6000, 1, 2, 600]])(
    '可滚 %i px，输入 %i（单位 %i），落点 %i', (overflow, delta, mode, expected) => {
      const r = reader(overflow); expect(r.wheel(delta, { deltaMode: mode })).toBe(true);
      r.advance(110); expect(r.el.scrollTop).toBeGreaterThan(0); expect(r.el.scrollTop).toBeLessThan(expected);
      r.advance(110); expect(r.el.scrollTop).toBe(expected);
    });
  it('连续输入再反向时从当前位置回读，外部定位优先于未执行的帧', () => {
    const r = reader(6000); r.wheel(120); r.advance(30); r.wheel(120); r.advance(16);
    const before = r.el.scrollTop; r.wheel(-8); r.advance(16); expect(r.el.scrollTop).toBeLessThan(before);
    r.el.scrollTop = 500; r.advance(250); expect(r.el.scrollTop).toBe(500);
    r.wheel(-120); r.el.scrollTop = 300; r.advance(16); expect(r.el.scrollTop).toBe(300);
  });
  it('无溢出、到边、系统缩放、横向与减少动态效果均不吃事件', () => {
    expect(reader(0).wheel(120)).toBe(false);
    const r = reader(60); expect(r.wheel(-120)).toBe(false); r.el.scrollTop = 60; expect(r.wheel(120)).toBe(false);
    r.el.scrollTop = 0; expect(r.wheel(120, { ctrlKey: true })).toBe(false);
    expect(r.wheel(2, { deltaX: 20 })).toBe(false); expect(r.wheel(120, { shiftKey: true })).toBe(false);
    vi.stubGlobal('matchMedia', () => ({ matches: true })); expect(r.wheel(120)).toBe(false);
  });
  it('内层可滚面有余量时先滚内层，到底才滚正文', () => {
    const r = reader(6000), inner = document.createElement('div'); r.el.append(inner);
    inner.style.overflowY = 'auto'; Object.defineProperties(inner, { clientHeight: { value: 80 }, scrollHeight: { value: 180 } });
    expect(r.wheel(32, {}, inner)).toBe(false); inner.scrollTop = 100;
    expect(r.wheel(32, {}, inner)).toBe(true); r.advance(240); expect(r.el.scrollTop).toBe(32);
  });
});
