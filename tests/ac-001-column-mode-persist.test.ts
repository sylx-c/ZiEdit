// @vitest-environment jsdom
// 列模式持久化回归锁：列模式是随设置持久化的全局开关。编辑面以持久化的初始值构造；
// 工具栏动作、状态栏 COL 灯与 Alt+C 键位三处入口都经 toggleColumnMode，开关变化必须通知壳层写盘。
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EditView } from '../src/text-view/edit';

const views: EditView[] = [];
afterEach(() => {
  while (views.length) views.pop()!.destroy(); // 每视图恰销毁一次
  document.body.replaceChildren();
});

/** 构造真 EditView（草稿路径，无 IPC 依赖）并等待 CM 挂载完成。 */
async function makeView(columnMode?: boolean) {
  const { promise: gate, resolve: ready } = Promise.withResolvers<void>();
  const changed = vi.fn();
  const view = new EditView(document.body.appendChild(document.createElement('div')), {
    path: null,
    language: null,
    encoding: 'UTF-8',
    initialDoc: 'alpha\nbeta\n',
    columnMode,
    onColumnModeChange: changed,
    onStatus: () => {},
    onSaveAsNeeded: () => {},
    onSaved: () => {},
    onReady: () => ready(),
    onConfirm: () => Promise.resolve(true),
    onAlert: () => {},
  });
  views.push(view);
  await gate;
  return { view, changed };
}

describe('列模式：以持久化值构造，开关变化通知壳层', () => {
  it('缺省关闭；以开启值构造时直接进入列模式，构造本身不触发写盘通知', async () => {
    expect((await makeView()).view.isColumnModeOn()).toBe(false);
    const { view, changed } = await makeView(true);
    expect(view.isColumnModeOn()).toBe(true);
    expect(changed).not.toHaveBeenCalled();
  });

  it('工具栏动作与状态栏 COL 灯共用的开关：每次切换都把新状态交给壳层', async () => {
    const { view, changed } = await makeView();
    view.toggleColumnMode();
    expect(view.isColumnModeOn()).toBe(true);
    view.toggleColumnMode();
    expect(view.isColumnModeOn()).toBe(false);
    expect(changed.mock.calls.map(call => call[0])).toEqual([true, false]);
  });

  it('Alt+C 键位走同一个开关：按键后同样通知壳层', async () => {
    const { view, changed } = await makeView();
    view.view.contentDOM.dispatchEvent(new KeyboardEvent('keydown', { key: 'c', altKey: true, bubbles: true, cancelable: true }));
    expect(view.isColumnModeOn()).toBe(true);
    expect(changed.mock.calls.map(call => call[0])).toEqual([true]);
  });
});
