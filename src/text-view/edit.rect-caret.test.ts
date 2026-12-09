// @vitest-environment jsdom
// 列光标与批量替换回归：单行矩形 Alt+单击退回普通光标不抛错；
// 批量替换的非法正则显式报错，不再静默 0 替换
import { describe, expect, it } from 'vitest';
import { EditView } from './edit';
import type { RectSpan } from './rect';

/** 可外部了结的承诺（lib ES2020 没有 Promise.withResolvers） */
function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

function makeEdit(doc: string): { ev: EditView; alerts: string[]; ready: Promise<EditView> } {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const { promise: ready, resolve: onReady } = deferred<EditView>();
  const alerts: string[] = [];
  const ev = new EditView(host, {
    path: null,
    language: null,
    encoding: 'UTF-8',
    initialDoc: doc,
    syntax: false,
    onStatus: () => {},
    onSaveAsNeeded: () => {},
    onSaved: () => {},
    onAlert: (m: string) => alerts.push(m),
    onReady,
  });
  return { ev, alerts, ready };
}

/** 私有成员测试通道（与 view.tail-find.test.ts 同一做法） */
function inner(ev: EditView): {
  toggleColumnCaret: (cell: { line: number; cell: number }) => void;
  applyBatchReplace: (src: string, base: { regex: boolean; caseSensitive: boolean; wholeWord: boolean }) => number;
  columnRect: RectSpan | null;
} {
  return ev as unknown as {
    toggleColumnCaret: (cell: { line: number; cell: number }) => void;
    applyBatchReplace: (src: string, base: { regex: boolean; caseSensitive: boolean; wholeWord: boolean }) => number;
    columnRect: RectSpan | null;
  };
}

describe('toggleColumnCaret（单行矩形 Alt+单击）', () => {
  it('单行矩形 Alt+点自己的行：不抛错，结束列会话并退回该行的普通光标', async () => {
    const { ev, ready } = makeEdit('abcdef');
    await ready;
    const t = inner(ev);
    t.columnRect = { fromLine: 1, toLine: 1, colStart: 2, colEnd: 2 };
    expect(() => t.toggleColumnCaret({ line: 1, cell: 4 })).not.toThrow();
    expect(t.columnRect).toBeNull();
    expect(ev.view.state.selection.main.anchor).toBe(4);
    ev.destroy();
  });

  it('多行矩形 Alt+点其中一行：该行光标被移除，矩形保留其余行', async () => {
    const { ev, ready } = makeEdit('abc\ndef\nghi');
    await ready;
    const t = inner(ev);
    t.columnRect = { fromLine: 1, toLine: 3, colStart: 1, colEnd: 1 };
    t.toggleColumnCaret({ line: 2, cell: 1 });
    expect(t.columnRect).not.toBeNull();
    expect(ev.view.state.selection.ranges.length).toBe(2);
    ev.destroy();
  });
});

describe('applyBatchReplace（非法正则回报）', () => {
  it('非法正则经 err.findFail 弹出提示，整批不执行', async () => {
    const { ev, alerts, ready } = makeEdit('foo bar');
    await ready;
    const n = inner(ev).applyBatchReplace('a(\tX', { regex: true, caseSensitive: false, wholeWord: false });
    expect(n).toBe(0);
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatch(/查找失败|Search failed/);
    expect(ev.view.state.doc.toString()).toBe('foo bar');
    ev.destroy();
  });

  it('合法正则批量替换照常执行', async () => {
    const { ev, ready } = makeEdit('foo bar');
    await ready;
    const n = inner(ev).applyBatchReplace('o\t0', { regex: true, caseSensitive: false, wholeWord: false });
    expect(n).toBe(2);
    expect(ev.view.state.doc.toString()).toBe('f00 bar');
    ev.destroy();
  });
});
