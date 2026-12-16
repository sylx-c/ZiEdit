// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ShellEditOptions } from '../../tests/shell-behavior-harness';
import { ViewActivity, ViewHostRegistry, ViewParking } from './view-lifecycle';

// ---- 真实路由集成用的替身：Word 富预览的挂载由用例决定何时完成 ----
const rich = vi.hoisted(() => ({
  mounts: [] as Array<() => void>,
  made: [] as Array<{ path: string; destroy: ReturnType<typeof vi.fn> }>,
}));
vi.mock('../docx-rich/view', () => ({
  RichDocxView: class {
    destroy = vi.fn(() => { this.host.remove(); });
    constructor(public host: HTMLElement, public path: string) { rich.made.push(this); }
    setPaper(): void { /* 纸张设置由壳层下发，替身不关心 */ }
    mount(): Promise<void> { return new Promise<void>(resolve => { rich.mounts.push(resolve); }); }
  },
}));
const slides = vi.hoisted(() => ({ made: [] as Array<{ destroy: ReturnType<typeof vi.fn> }>, mounts: [] as Array<() => void> }));
vi.mock('../pptx-view/view', () => ({
  /** 幻灯片替身：挂载由用例放行，destroy 记录调用次数。 */
  PptxView: class {
    destroy = vi.fn();
    constructor(_host: HTMLElement, _path: string) { slides.made.push(this); }
    mount(): Promise<void> { return new Promise<void>(resolve => { slides.mounts.push(resolve); }); }
  },
}));
import { shell, settle, startShell } from '../../tests/shell-behavior-harness';
import { fileStat, openFile, textRefresh } from '../common/ipc';

describe('视图生命周期', () => {
  it('宿主与视图绑定，独立创建', () => {
    const parent = document.createElement('div');
    const registry = new ViewHostRegistry();
    const view = {};
    const host = registry.create(parent);
    registry.register(view, host);
    expect(registry.get(view)).toBe(host);
    expect(host.className).toBe('view-host');
  });
  it('暂存采用 LRU，超限时只销毁最旧项', () => {
    const destroy = vi.fn();
    const parking = new ViewParking<{ key: string; host: HTMLElement; view: { destroy(): void } }>(2, destroy);
    for (const key of ['a', 'b', 'c']) parking.put(key, { key, view: { destroy() {} }, host: document.createElement('div') });
    expect(parking.get('a')).toBeUndefined();
    expect(destroy).toHaveBeenCalledOnce();
    expect(parking.get('b')).toBeDefined();
    expect(parking.get('c')).toBeDefined();
  });
  it('delete 只删除一次，不重复销毁', () => {
    const entry = { key: 'a', view: { destroy: vi.fn() }, host: document.createElement('div') };
    const parking = new ViewParking<typeof entry>(2, item => item.view.destroy());
    parking.put('a', entry);
    parking.delete('a');
    expect(entry.view.destroy).toHaveBeenCalledOnce();
    expect(parking.get('a')).toBeUndefined();
  });
});

/** 单元层夹具：代次由测试推进；每个实例记录 release / park / resume 的调用次数。 */
function activityHarness() {
  let epoch = 1;
  const activity = new ViewActivity<object>(() => epoch);
  const open = (tabKey: string) => {
    const hooks = { release: vi.fn(), park: vi.fn(), resume: vi.fn() };
    const entry = activity.open({ tabKey, instance: {}, epoch, hooks });
    return { entry, hooks };
  };
  return { activity, open, advance: () => { epoch += 1; } };
}

describe('活动视图的单一所有权', () => {
  it('迟到挂载不得接管：旧代次实例激活被拒并只释放自身，当前实例不受波及', () => {
    const h = activityHarness();
    const late = h.open('a#text#edit');      // 代次 1 开始挂载，尚未完成
    h.advance();                             // 用户已切到别的标签
    const fresh = h.open('b#text#edit');     // 代次 2
    expect(h.activity.activate(fresh.entry)).toBe(true);
    expect(h.activity.activate(late.entry)).toBe(false);
    expect(late.hooks.release).toHaveBeenCalledOnce();
    expect(late.entry.phase).toBe('disposed');
    expect(h.activity.current).toBe(fresh.entry);
    expect(fresh.hooks.release).not.toHaveBeenCalled();
    // 已释放的实例再被激活或释放：没有任何副作用
    expect(h.activity.activate(late.entry)).toBe(false);
    h.activity.release(late.entry);
    expect(late.hooks.release).toHaveBeenCalledOnce();
  });

  it('快速切标签：同一时刻只有一个活动实例，释放非活动实例不波及活动实例', () => {
    const h = activityHarness();
    const first = h.open('a#text#edit');
    expect(h.activity.activate(first.entry)).toBe(true);
    expect(h.activity.activate(first.entry)).toBe(true); // 同一实例重复激活幂等
    h.advance();
    const second = h.open('b#text#edit');
    expect(h.activity.activate(second.entry)).toBe(true);
    expect(h.activity.current).toBe(second.entry);
    h.activity.release(first.entry);
    expect(first.hooks.release).toHaveBeenCalledOnce();
    expect(h.activity.isCurrent(second.entry)).toBe(true);
    expect(second.hooks.release).not.toHaveBeenCalled();
    expect(h.activity.activate(second.entry)).toBe(true);
  });

  it('暂存撤销活动、恢复必须持当前代次：旧代次的恢复请求被拒并只释放自身', () => {
    const h = activityHarness();
    const view = h.open('a#text#edit');
    h.activity.activate(view.entry);
    expect(h.activity.park(view.entry)).toBe(true);
    expect(view.hooks.park).toHaveBeenCalledOnce();
    expect(view.entry.phase).toBe('parked');
    expect(h.activity.current).toBeNull();
    expect(h.activity.isCurrent(view.entry)).toBe(false);
    h.advance();
    expect(h.activity.reactivate(view.entry)).toBe(true);
    expect(view.entry.epoch).toBe(2);
    expect(view.entry.phase).toBe('active');
    expect(view.hooks.resume).toHaveBeenCalledOnce();
    expect(h.activity.isCurrent(view.entry)).toBe(true);
    // 第二次代次推进后的迟到恢复（带着发起时记下的旧代次）：拒绝并释放
    h.activity.park(view.entry);
    h.advance();
    expect(h.activity.reactivate(view.entry, view.entry.epoch)).toBe(false);
    expect(view.hooks.release).toHaveBeenCalledOnce();
    expect(h.activity.current).toBeNull();
  });

  it('关闭与淘汰各释放一次：重复 release 与 releaseAll 不重复销毁，已暂存的实例不被 releaseAll 波及', () => {
    const h = activityHarness();
    const active = h.open('a#text#edit');
    const mounting = h.open('b#text#edit');
    const parked = h.open('c#text#edit');
    // 先暂存 parked、最后激活 active：让 active 在 releaseAll 时仍是当前实例，
    // 「当前实例由 releaseAll 释放」才是被这条断言检验的东西（否则它被前一次激活顶替时已释放）
    h.activity.activate(parked.entry);
    h.activity.park(parked.entry);
    h.activity.activate(active.entry);
    h.activity.releaseAll();
    expect(active.hooks.release).toHaveBeenCalledOnce();
    expect(mounting.hooks.release).toHaveBeenCalledOnce();
    expect(parked.hooks.release).not.toHaveBeenCalled();
    expect(h.activity.current).toBeNull();
    h.activity.releaseAll();
    h.activity.release(active.entry);
    expect(active.hooks.release).toHaveBeenCalledOnce();
    expect(mounting.hooks.release).toHaveBeenCalledOnce();
    h.activity.release(parked.entry);
    expect(parked.hooks.release).toHaveBeenCalledOnce();
  });
});

describe('真实路由：迟到挂载与暂存恢复的所有权', () => {
  beforeEach(() => {
    rich.mounts.length = 0; rich.made.length = 0; slides.mounts.length = 0; slides.made.length = 0; shell.EditViewImpl = null;
    vi.useFakeTimers();
    vi.mocked(fileStat).mockImplementation(async () => ({ len: 10, modifiedMs: 100, isDir: false }));
    vi.mocked(textRefresh).mockImplementation(async () => ({ len: 10, changed: false }));
  });
  afterEach(() => { shell.EditViewImpl = null; vi.clearAllTimers(); vi.useRealTimers(); });

  async function startWithRoutes(): Promise<void> {
    await startShell();
    vi.mocked(openFile).mockImplementation(async path => path.endsWith('.docx')
      ? { path, len: 10, modifiedMs: 100, route: 'rich' as const, language: 'Docx', readonly: false, binary: false }
      : path.endsWith('.pptx')
        ? { path, len: 10, modifiedMs: 100, route: 'slides' as const, language: 'Pptx', readonly: false, binary: false }
        : { path, len: 10, modifiedMs: 100, route: 'text' as const, language: null, readonly: false, binary: false });
  }
  const index = (path: string): number => shell.store.tabs.findIndex((tab: { path: string }) => tab.path === path);

  it('Word 标签挂载未完成时切走：迟到实例只释放一次，不提前接管壳层，也不波及新标签', async () => {
    await startWithRoutes();
    shell.cli(['C:\\doc.docx']);
    await vi.waitFor(() => expect(rich.made).toHaveLength(1));
    // 挂载尚未完成：未就绪的实例不是壳层的活动视图，Word 专属动作保持禁用
    expect(shell.actions.isEnabled('tbdocx.paper')).toBe(false);
    shell.cli(['C:\\note.txt']);
    await settle();
    expect(rich.made[0].destroy).toHaveBeenCalledTimes(1);
    rich.mounts[0](); // 迟到的挂载此时才完成
    await settle();
    expect(rich.made[0].destroy).toHaveBeenCalledTimes(1);
    expect(shell.edit).toBeTruthy();
    expect(shell.actions.isEnabled('tbdocx.paper')).toBe(false);
  });

  it('Word 标签挂载完成后才成为活动视图：中段动作可用、左段不可用项说明只读，关闭释放一次', async () => {
    await startWithRoutes();
    shell.cli(['C:\\doc.docx']);
    await vi.waitFor(() => expect(rich.mounts).toHaveLength(1));
    rich.mounts[0]();
    await settle();
    expect(shell.actions.isEnabled('tbdocx.paper')).toBe(true);
    expect(shell.actions.availability('edit.paste')).toEqual({ enabled: false, reasonKey: 'action.readOnly' });
    shell.store.close(index('C:\\doc.docx'));
    await settle();
    expect(rich.made[0].destroy).toHaveBeenCalledTimes(1);
    expect(shell.actions.isEnabled('tbdocx.paper')).toBe(false);
  });

  it('幻灯片标签挂载未完成时切走：不提前接管壳层，迟到实例只释放一次，也不波及新标签', async () => {
    await startWithRoutes();
    shell.cli(['C:\\deck.pptx']);
    await vi.waitFor(() => expect(slides.made).toHaveLength(1));
    expect(shell.actions.isEnabled('tbpptx.next')).toBe(false);
    shell.cli(['C:\\note.txt']);
    await settle();
    expect(slides.made[0].destroy).toHaveBeenCalledTimes(1);
    slides.mounts[0](); // 迟到的挂载此时才完成
    await settle();
    expect(slides.made[0].destroy).toHaveBeenCalledTimes(1);
    expect(shell.edit?.filePath).toBe('C:\\note.txt');
    expect(shell.actions.isEnabled('tbpptx.next')).toBe(false);
  });

  it('源码面切走暂存不销毁、切回原样恢复、关闭只释放一次；暂存池超限时最旧的一项只释放一次', async () => {
    const doc = { length: 10 };
    const made: Array<{ filePath: string | null; destroy: ReturnType<typeof vi.fn> }> = [];
    shell.EditViewImpl = class {
      filePath: string | null; opts: ShellEditOptions; destroyed = false;
      view = { state: { doc }, scrollDOM: { scrollTop: 0 }, requestMeasure() {} };
      constructor(_host: unknown, opts: ShellEditOptions) { this.filePath = opts.path; this.opts = opts; made.push(this); }
      destroy = vi.fn(() => { this.destroyed = true; });
      focus() {} setFontSize() {} setWrap() {} setReadOnly() {} setLanguage() {} goToLine() {}
      openFindBar() {} openReplace() {} captureScrollAnchor() {} restoreScrollAnchor() {}
      getContent() { return 'edited'; }
      snapshotContent = vi.fn(async () => 'edited');
      contentRevision() { return 0; }
      contentSizeHint() { return 7; }
      railAdapter() {
        return this.destroyed ? null
          : { scrollTop: () => 0, scrollHeight: () => 2000, clientHeight: () => 600, scrollTo() {}, totalLines: () => 100, lineText: () => 'text' };
      }
    };
    await startShell();
    for (const name of ['a', 'b', 'c', 'd', 'e', 'f']) {
      shell.store.open({ path: 'C:\\' + name + '.txt', route: 'text', language: null, scroll: 0 });
      await settle();
    }
    expect(made).toHaveLength(6);
    // 暂存池上限 4：a 到 f 依次打开后，a 被淘汰（只释放一次），b–e 暂存，f 活动
    expect(made.map(view => view.destroy.mock.calls.length)).toEqual([1, 0, 0, 0, 0, 0]);
    // 切回 e：f 入池成为第 5 项，最旧的 b 被淘汰（只释放一次）；e 原样恢复，不新建实例
    shell.store.activate(index('C:\\e.txt'));
    await settle();
    expect(made).toHaveLength(6);
    expect(made[1].destroy).toHaveBeenCalledTimes(1);
    expect(made[4].destroy).not.toHaveBeenCalled();
    expect(made[5].destroy).not.toHaveBeenCalled();
    shell.store.close(shell.store.tabs.findIndex((tab: { path: string }) => tab.path === 'C:\\e.txt'));
    await settle();
    expect(made[4].destroy).toHaveBeenCalledTimes(1);
    // 再切回 d：仍是暂存池里的原实例
    shell.store.activate(index('C:\\d.txt'));
    await settle();
    expect(made).toHaveLength(6);
    expect(made[3].destroy).not.toHaveBeenCalled();
  });
});
