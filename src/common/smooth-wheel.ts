import { markUserScroll } from './user-scroll';

const STEP_MS = 220;

/** 正文与右轨共用同一口径。按页输入保留翻页语义；普通滚轮在不足一屏的滚动范围内渐缓。 */
export function wheelDistance(event: WheelEvent, viewport: number, extent: number): number {
  const mode = event.deltaMode;
  if (event.ctrlKey || event.shiftKey || event.defaultPrevented || Math.abs(event.deltaX) > Math.abs(event.deltaY)) return 0;
  if (mode === 2) return event.deltaY * viewport;
  const pixels = event.deltaY * (mode === 1 ? 16 : 1);
  return Math.sign(pixels) * Math.min(Math.abs(pixels), Math.max(1, extent / 6));
}

/** 仅在整篇呈现时平滑竖向滚轮；允许子滚动面、系统缩放和减少动态效果使用原生行为。 */
export function attachSmoothWheel(scroller: HTMLElement, enabled?: () => boolean): () => void {
  let frame = 0;
  let from = 0;
  let target = 0;
  let started = 0;
  let lastWritten = -1;

  const reduced = (): boolean =>
    typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;
  const extent = (): number => Math.max(0, scroller.scrollHeight - scroller.clientHeight);

  const cancel = (): void => {
    if (frame) cancelAnimationFrame(frame);
    frame = 0;
    lastWritten = -1;
  };

  const tick = (now: number): void => {
    // 拖滚动条、点地图等外部写入优先：位置不等于上一帧写出的值就停手
    if (Math.abs(scroller.scrollTop - lastWritten) > 0.5 || (enabled && !enabled()) || reduced()) { cancel(); return; }
    const t = Math.max(0, Math.min(1, (now - started) / STEP_MS));
    const eased = 1 - (1 - t) ** 3;
    const y = from + (target - from) * eased;
    // 浏览器可能按设备像素取整；下帧与实际写入结果比较，而不是与理想浮点值比较。
    markUserScroll(scroller);
    scroller.scrollTop = y;
    lastWritten = scroller.scrollTop;
    frame = t < 1 ? requestAnimationFrame(tick) : 0;
    if (!frame) lastWritten = -1;
  };

  const onWheel = (event: WheelEvent): void => {
    if (!event.cancelable || (enabled && !enabled()) || reduced()) return;
    const max = extent();
    const delta = wheelDistance(event, scroller.clientHeight, max);
    if (!delta || max <= 0) return;
    for (let el = event.target instanceof Element ? event.target : null; el && el !== scroller; el = el.parentElement) {
      if (el.scrollHeight > el.clientHeight && (delta > 0 ? el.scrollTop < el.scrollHeight - el.clientHeight - 0.5 : el.scrollTop > 0.5)
        && /^(auto|scroll|overlay)$/.test(getComputedStyle(el).overflowY)) return;
    }
    const top = scroller.scrollTop;
    if ((delta > 0 && top >= max - 0.5) || (delta < 0 && top <= 0.5)) { cancel(); return; }
    event.preventDefault();
    // 连续同向输入保留余程，反向输入从当前位置起步，不必先抵消旧目标。
    const pending = frame && Math.abs(lastWritten - top) <= 0.5 && (target - top) * delta > 0 ? target - top : 0;
    from = lastWritten = top;
    target = Math.max(0, Math.min(max, top + pending + delta));
    started = performance.now();
    if (!frame) frame = requestAnimationFrame(tick);
  };
  const onInterrupt = (): void => cancel();

  scroller.addEventListener('wheel', onWheel, { passive: false });
  scroller.addEventListener('pointerdown', onInterrupt, { passive: true, capture: true });
  scroller.addEventListener('keydown', onInterrupt, { passive: true, capture: true });
  return () => {
    cancel();
    scroller.removeEventListener('wheel', onWheel);
    scroller.removeEventListener('pointerdown', onInterrupt, { capture: true });
    scroller.removeEventListener('keydown', onInterrupt, { capture: true });
  };
}
