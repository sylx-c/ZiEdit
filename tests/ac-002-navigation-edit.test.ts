// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import { EditView } from '../src/text-view/edit';
import { EditorView } from '@codemirror/view';
import { EditorState, type StateEffect, type TransactionSpec } from '@codemirror/state';
import { trackImageTarget } from '../src/markdown-view/imagehost';

vi.mock('../src/common/ipc', () => ({
  textOpen: async () => ({ newline: 'lf', mixed: false }),
  textReadAll: async () => '',
  textSave: async () => {},
}));
Range.prototype.getClientRects = () => [] as unknown as DOMRectList;

async function editor(bookmarks: number[] = []) {
  const saved: number[][] = [];
  let ready!: () => void;
  const gate = new Promise<void>(resolve => { ready = resolve; });
  const v = new EditView(document.createElement('div'), {
    path: 'audit.txt', language: null, encoding: 'UTF-8',
    initialDoc: Array.from({ length: 50 }, (_, n) => `line ${n + 1}`).join('\n'),
    restoreBookmarks: bookmarks, onBookmarksChange: (_, values) => saved.push(values),
    onStatus: () => {}, onSaveAsNeeded: () => {}, onSaved: () => {}, onReady: ready,
  });
  await gate;
  return { v, saved, line: () => v.view.state.doc.lineAt(v.view.state.selection.main.head).number };
}

describe('002 编辑面导航回归', () => {
  it('草稿同步就绪时直接收到可用实例，不依赖构造赋值后的闭包', () => {
    let received: EditView | undefined;
    const v = new EditView(document.createElement('div'), {
      path: null, initialDoc: '草稿', language: null, encoding: 'UTF-8',
      onStatus: () => {}, onSaveAsNeeded: () => {}, onSaved: () => {},
      onReady: view => { received = view; view.goToLine(1); },
    });
    expect(received).toBe(v);
    expect(received?.view.state.doc.toString()).toBe('草稿');
    v.destroy();
  });
  it('销毁后复用宿主不会触发旧右键和滚轮监听', async () => {
    const host = document.createElement('div');
    const menu = vi.fn();
    const font = vi.fn();
    let ready!: () => void;
    const gate = new Promise<void>(resolve => { ready = resolve; });
    const view = new EditView(host, {
      path: 'old.txt', initialDoc: 'old', language: null, encoding: 'UTF-8',
      onStatus: () => {}, onSaveAsNeeded: () => {}, onSaved: () => {}, onReady: ready,
      onContextMenu: menu, onFontSize: font,
    });
    await gate;
    view.view.dom.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true }));
    expect(menu).toHaveBeenCalledTimes(1);
    view.destroy();
    host.replaceChildren(document.createElement('div'));
    host.firstElementChild!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true }));
    host.firstElementChild!.dispatchEvent(new WheelEvent('wheel', { bubbles: true, ctrlKey: true, deltaY: 100 }));
    expect(menu).toHaveBeenCalledTimes(1);
    expect(font).not.toHaveBeenCalled();
  });
  it('书签随插入映射，下一书签环绕并持久化', async () => {
    const { v, saved, line } = await editor([10, 30]);
    v.goToLine(15);
    v.nextBookmark();
    expect(line()).toBe(30);
    v.view.dispatch({ changes: { from: 0, insert: 'new\n' } });
    expect(saved[saved.length - 1]).toEqual([11, 31]);
    v.nextBookmark();
    expect(line()).toBe(11);
    v.toggleBookmark();
    expect(saved[saved.length - 1]).toEqual([31]);
    v.destroy();
  });
  it('跳行前后退、编辑位置映射和分支历史', async () => {
    const { v, line } = await editor();
    v.goToLine(10);
    v.goToLine(40);
    v.historyBack();
    expect(line()).toBe(10);
    v.view.dispatch({ changes: { from: 0, insert: 'new\n' } });
    v.historyForward();
    expect(line()).toBe(41);
    v.historyBack();
    v.goToLine(20);
    v.historyForward();
    expect(line()).toBe(20);
    v.historyBack();
    expect(line()).toBe(11);
    v.destroy();
  });
  it('恢复阅读位置的跳行（align=top）用「对齐视口顶」的滚动效果，光标落点不变；默认跳行仍是滚入视口', async () => {
    // 2026-11-24 原生门禁 md-navigation 实测：预览 → 源码时阅读位置漂了约一屏（第 561 行 → 第 522 行）——
    // 默认的 scrollIntoView 是最小滚动，向下远跳时目标行停在视口底。jsdom 没有布局，这里核对派发出的事务规格。
    const { v, line } = await editor();
    const specs: TransactionSpec[] = [];
    const dispatch = v.view.dispatch.bind(v.view);
    // 记录派发规格：替身与原 dispatch 同签名（含重载），只在原调用之外留存首个规格
    v.view.dispatch = ((...args: Parameters<typeof dispatch>) => { specs.push(args[0] as TransactionSpec); dispatch(...args); }) as typeof v.view.dispatch;
    v.goToLine(12);
    v.goToLine(20, 'top');
    expect(line()).toBe(20);
    expect(specs[0]!.scrollIntoView).toBe(true);
    const top = specs[1]!;
    expect(top.scrollIntoView).toBeUndefined();
    expect(top.selection).toMatchObject({ anchor: v.view.state.doc.line(20).from });
    const reference = EditorView.scrollIntoView(0, { y: 'start', yMargin: 0 });
    const effects = (Array.isArray(top.effects) ? top.effects : [top.effects]) as StateEffect<never>[];
    // StateEffect 实例的效果类型标识（type）在公开类型声明里不可见，但运行时存在：in 收窄后读取，只比较标识同一性
    const typeIdOf = (effect: object): unknown => ('type' in effect ? effect.type : undefined);
    const effect = effects.find(item => typeIdOf(item) === typeIdOf(reference));
    expect(effect).toBeTruthy();
    // 除目标位置（range）外，滚动模式与边距须与「对齐视口顶、不留边距」一致
    const strip = (value: unknown): string => {
      if (typeof value !== 'object' || value === null) return String(value); // 非对象读数原样比较（实际值恒为对象）
      return JSON.stringify(Object.fromEntries(Object.entries(value).filter(([key]) => key !== 'range')));
    };
    expect(strip(effect!.value)).toBe(strip(reference.value));
    v.destroy();
  });
});

describe('009 异步图片目标', () => {
  it('上传期间前部输入后仍替换原引用，目标被改写则失效', () => {
    const view = new EditorView({ state: EditorState.create({ doc: 'abc image.png xyz' }) });
    const target = trackImageTarget(view, 4, 13);
    view.dispatch({ changes: { from: 0, insert: 'prefix ' } });
    expect(target.range()).toEqual({ from: 11, to: 20 });
    view.dispatch({ changes: { from: 12, to: 13, insert: 'Q' } });
    expect(target.range()).toBeNull();
    target.dispose();
    view.destroy();
  });
  it('切换文档销毁视图后不能回填，空插入点随继续输入向后映射', () => {
    const view = new EditorView({ state: EditorState.create({ doc: 'abc' }) });
    const target = trackImageTarget(view, 3);
    view.dispatch({ changes: { from: 3, insert: 'def' } });
    expect(target.range()).toEqual({ from: 6, to: 6 });
    view.destroy();
    expect(target.range()).toBeNull();
    target.dispose();
  });
});

describe('Markdown 源码 Ctrl+/ 让给形态切换', () => {
  async function mount(language: string, onToggleInstant: () => void): Promise<EditView> {
    const host = document.createElement('div');
    document.body.append(host);
    const { promise, resolve } = Promise.withResolvers<void>();
    const v = new EditView(host, {
      path: 'C:\\doc.md', language: null, encoding: 'UTF-8', initialDoc: 'alpha',
      onStatus: () => {}, onSaveAsNeeded: () => {}, onSaved: () => {}, onReady: () => resolve(), onToggleInstant,
    });
    await promise;
    v.setLanguage(language); // 壳层在构造后设置语言（见 view-router 的 ev.setLanguage）
    return v;
  }
  const pressCtrlSlash = (v: EditView): void => {
    v.view.contentDOM.dispatchEvent(new KeyboardEvent('keydown', { key: '/', code: 'Slash', ctrlKey: true, bubbles: true, cancelable: true }));
  };
  it('Markdown：Ctrl+/ 走形态切换，不把行改成注释', async () => {
    const toggle = vi.fn();
    const v = await mount('Markdown', toggle);
    pressCtrlSlash(v);
    expect(toggle).toHaveBeenCalledTimes(1);
    expect(v.view.state.doc.toString()).toBe('alpha');
    v.destroy();
  });
  it('其它语言：Ctrl+/ 仍是注释切换（不调用形态切换）', async () => {
    const toggle = vi.fn();
    const v = await mount('TypeScript', toggle);
    // 注释切换由语言包提供 commentTokens：等它就位再按键（loadLangExt 异步挂载）
    await vi.waitFor(() => expect(v.view.state.languageDataAt('commentTokens', 0).length).toBeGreaterThan(0));
    pressCtrlSlash(v);
    expect(toggle).not.toHaveBeenCalled();
    expect(v.view.state.doc.toString()).toBe('// alpha');
    v.destroy();
  });
});
