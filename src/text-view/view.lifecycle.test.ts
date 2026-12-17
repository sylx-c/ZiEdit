// @vitest-environment jsdom
// 挂载 / 销毁竞态回归：onTextIndex 的 await 期间视图被销毁时监听必须立即卸载；
// destroy 与编辑面同口径清掉查找栏（含未决的计数定时器）
import { describe, expect, it, vi } from 'vitest';

const ipc = vi.hoisted(() => ({
  onTextIndex: vi.fn(),
  textOpen: vi.fn(),
  textLines: vi.fn(),
}));
vi.mock('../common/ipc', () => ipc);

import { errorText, t, tf } from '../common/i18n';
import { TextView } from './view';

const requiredScroller = (view: TextView): HTMLElement => {
  const el = view.scrollEl;
  if (!(el instanceof HTMLElement)) throw new Error('scroller not built');
  return el;
};

/** 可外部了结的承诺（lib ES2020 没有 Promise.withResolvers） */
function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

function make(): { view: TextView; inner: { findBar: { el: HTMLElement; hide: () => void } } } {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const view = new TextView(host, 'app.log', {
    onStatus: () => {}, onScrollPersist: () => {}, restoreScroll: 0,
  });
  const inner = view as unknown as { findBar: { el: HTMLElement; hide: () => void } };
  return { view, inner };
}

describe('mount 期间销毁', () => {
  it('onTextIndex 未决时销毁：监听被卸载，mount 提前返回', async () => {
    const { promise, resolve } = deferred<() => void>();
    ipc.onTextIndex.mockReturnValueOnce(promise);
    const { view } = make();
    const mounting = view.mount();
    view.destroy();
    const unlisten = vi.fn();
    resolve(unlisten);
    await mounting;
    expect(unlisten).toHaveBeenCalledTimes(1);
    // 销毁后重卸载不重复（unlisten 已置空）
  });
});

describe('可访问性', () => {
  it('滚动容器标记为 document 区域并以「文本视图」命名', async () => {
    ipc.onTextIndex.mockReturnValue(() => {});
    const { view } = make();
    await view.mount();
    const scroller = requiredScroller(view);
    expect(scroller.getAttribute('role')).toBe('document');
    expect(scroller.getAttribute('aria-label')).toBe(t('act.textView'));
  });
});

describe('打开失败', () => {
  it('textOpen 拒绝：视口显示本地化的打开失败说明，状态照常上报，不调度填充', async () => {
    ipc.onTextIndex.mockReturnValue(() => {});
    ipc.textOpen.mockRejectedValueOnce(new Error('nope'));
    const onStatus = vi.fn();
    const host = document.createElement('div');
    document.body.appendChild(host);
    const view = new TextView(host, 'missing.log', { onStatus, onScrollPersist: () => {}, restoreScroll: 0 });
    const inner = view as unknown as { viewport: HTMLElement; scheduleFill: () => void; fill(): Promise<void> };
    const scheduleFill = vi.spyOn(inner, 'scheduleFill');
    const fill = vi.spyOn(inner, 'fill');
    await view.mount();
    expect(inner.viewport.textContent).toBe(tf('err.openFail', errorText(new Error('nope'))));
    expect(onStatus).toHaveBeenCalledTimes(1);
    expect(scheduleFill).not.toHaveBeenCalled();
    expect(fill).not.toHaveBeenCalled();
  });
});

describe('destroy 清理查找栏', () => {
  it('挂载后销毁：查找栏隐藏且元素随视图摘除', async () => {
    ipc.onTextIndex.mockReturnValue(() => {});
    ipc.textOpen.mockResolvedValue({
      len: 0, encoding: { name: 'UTF-8', source: 'heuristic', verified: true },
      newline: 'lf', mixed: false, totalLines: 3, indexReady: true,
    });
    ipc.textLines.mockResolvedValue([]);
    const { view, inner } = make();
    const mounting = view.mount();
    await vi.waitFor(() => expect(inner.findBar).toBeDefined());
    const hide = vi.spyOn(inner.findBar, 'hide');
    await mounting;
    expect(document.contains(inner.findBar.el)).toBe(true);
    view.destroy();
    expect(hide).toHaveBeenCalled();
    expect(document.contains(inner.findBar.el)).toBe(false);
  });

  it('未挂载即销毁（早期放弃的视图）不抛错', () => {
    const { view } = make();
    expect(() => view.destroy()).not.toThrow();
  });
});
