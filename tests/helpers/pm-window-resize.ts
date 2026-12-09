// tests/helpers/pm-window-resize.ts —— jsdom 没有尺寸观察器：装一个假的，拿到回调，用来模拟「图片加载、公式出图之后块变高」。
// 与 pm-window-harness.ts 同属窗口集成测试的夹具；用完调 restore() 还回全局（测试的 finally 里）。
export interface FakeResizeEntry {
  target: Element;
  borderBoxSize?: Array<{ blockSize: number }>;
  contentRect?: { height: number };
}

export function installResizeObserver(): { resized(entries: FakeResizeEntry[]): void; restore(): void } {
  const globals = globalThis as { ResizeObserver?: unknown };
  const realObserver = globals.ResizeObserver;
  let callback: ((entries: FakeResizeEntry[]) => void) | undefined;
  globals.ResizeObserver = class {
    constructor(created: (entries: FakeResizeEntry[]) => void) { callback = created; }
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  return {
    /** 投递一批尺寸通知（控制器只把它当「这一块可能变了高」的信号，数值自己量）。 */
    resized(entries: FakeResizeEntry[]): void {
      if (!callback) throw new Error('假尺寸观察器还没被窗口控制器接上');
      callback(entries);
    },
    restore(): void {
      if (realObserver === undefined) delete globals.ResizeObserver; else globals.ResizeObserver = realObserver;
    },
  };
}
