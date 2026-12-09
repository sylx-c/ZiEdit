// @vitest-environment jsdom
// 日志尾随台回归：行计数与列表一致、截短 / 轮换后重新对齐、轮询不重入且移除后的迟到结果作废
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TextLine } from '../common/ipc';

const ipc = vi.hoisted(() => ({
  textRefresh: vi.fn(),
  textOpen: vi.fn(),
  textLines: vi.fn(),
}));
vi.mock('../common/ipc', () => ipc);

import { TailBoard, type TailStatus } from './tailboard';

/** 可外部了结的承诺（lib ES2020 没有 Promise.withResolvers） */
function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

const LOG = 'logs/app.log';
const INTERVAL_MS = 60_000;
const line = (no: number, text: string): TextLine => ({ no, text });
const range = (from: number, to: number): number[] =>
  Array.from({ length: Math.max(0, to - from + 1) }, (_, i) => from + i);
const opened = (path: string, totalLines: number, indexReady = true) => ({
  path, len: 0, encoding: { name: 'UTF-8', source: 'heuristic', verified: true },
  newline: 'lf', mixed: false, totalLines, indexReady,
});
const linesOf = (mark: string) => async (_p: string, from: number, to: number): Promise<TextLine[]> =>
  range(from, to).map(n => line(n, `${mark}${n}`));
/** 列表快照：每行取 `行号:文本` */
const rowTexts = (host: HTMLElement): string[] =>
  [...host.querySelectorAll('.tb-row')].map(r => `${r.querySelector('.tb-src-no')?.textContent}:${r.lastElementChild?.textContent}`);

let host: HTMLElement;
let current: TailBoard | undefined;
let lastStatus: TailStatus | undefined;

function start(): TailBoard {
  host = document.createElement('div');
  document.body.appendChild(host);
  const board = new TailBoard(host, {
    onPick: async () => null,
    intervalMs: INTERVAL_MS,
    onStatus: s => { lastStatus = s; },
  });
  current = board;
  return board;
}
const removeOnlyChip = (): void => { (host.querySelector('.tb-chip button') as HTMLButtonElement).click(); };

beforeEach(() => {
  vi.useFakeTimers();
  for (const fn of [ipc.textRefresh, ipc.textOpen, ipc.textLines]) fn.mockReset();
  lastStatus = undefined;
});
afterEach(() => {
  current?.destroy();
  current = undefined;
  document.body.innerHTML = '';
  vi.useRealTimers();
});

describe('TailBoard', () => {
  it('移除来源后行计数随之归零，后续来源的追加不会被误裁剪', async () => {
    ipc.textRefresh.mockResolvedValue({ changed: false });
    ipc.textOpen.mockImplementation(async (path: string) => opened(path, 3));
    ipc.textLines.mockImplementation(linesOf('a'));
    const board = start();
    board.addSource(LOG);
    await vi.waitFor(() => expect(rowTexts(host)).toEqual(['1:a1', '2:a2', '3:a3']));
    expect(lastStatus).toEqual({ sources: 1, rows: 3 });
    removeOnlyChip();
    expect(rowTexts(host)).toEqual([]);
    expect(lastStatus).toEqual({ sources: 0, rows: 0 });
    ipc.textLines.mockImplementation(linesOf('b'));
    board.addSource('logs/other.log');
    await vi.waitFor(() => expect(rowTexts(host)).toEqual(['1:b1', '2:b2', '3:b3']));
    expect(lastStatus).toEqual({ sources: 1, rows: 3 });
  });

  it('文件被截短 / 轮换（索引已就绪、行数变少）时清掉旧行并从头重新对齐', async () => {
    ipc.textRefresh.mockResolvedValue({ changed: false });
    ipc.textOpen.mockResolvedValue(opened(LOG, 3));
    ipc.textLines.mockImplementation(linesOf('old'));
    const board = start();
    board.addSource(LOG);
    await vi.waitFor(() => expect(rowTexts(host)).toEqual(['1:old1', '2:old2', '3:old3']));
    ipc.textRefresh.mockResolvedValue({ changed: true });
    ipc.textOpen.mockResolvedValue(opened(LOG, 2));
    ipc.textLines.mockImplementation(linesOf('new'));
    await vi.advanceTimersByTimeAsync(INTERVAL_MS);
    await vi.waitFor(() => expect(rowTexts(host)).toEqual(['1:new1', '2:new2']));
    expect(lastStatus).toEqual({ sources: 1, rows: 2 });
  });

  it('行数未涨而索引仍在重建时不当作截短：旧行保持原样', async () => {
    ipc.textRefresh.mockResolvedValue({ changed: false });
    ipc.textOpen.mockResolvedValue(opened(LOG, 3));
    ipc.textLines.mockImplementation(linesOf('old'));
    const board = start();
    board.addSource(LOG);
    await vi.waitFor(() => expect(rowTexts(host)).toHaveLength(3));
    ipc.textRefresh.mockResolvedValue({ changed: true });
    ipc.textOpen.mockResolvedValue(opened(LOG, 0, false));
    await vi.advanceTimersByTimeAsync(INTERVAL_MS);
    await vi.waitFor(() => expect(ipc.textOpen).toHaveBeenCalledTimes(2));
    expect(rowTexts(host)).toEqual(['1:old1', '2:old2', '3:old3']);
  });

  it('轮询不重入：一轮未完成的轮询期间再次触发不重复追加同一批行', async () => {
    const gate = deferred<TextLine[]>();
    ipc.textRefresh.mockResolvedValue({ changed: false });
    ipc.textOpen.mockResolvedValue(opened(LOG, 2));
    ipc.textLines.mockImplementation(() => gate.promise);
    const board = start();
    board.addSource(LOG);
    await vi.waitFor(() => expect(ipc.textLines).toHaveBeenCalledTimes(1));
    await vi.advanceTimersByTimeAsync(INTERVAL_MS);
    gate.resolve([line(1, 'x1'), line(2, 'x2')]);
    await gate.promise;
    expect(rowTexts(host)).toEqual(['1:x1', '2:x2']);
    expect(ipc.textLines).toHaveBeenCalledTimes(1);
    expect(lastStatus).toEqual({ sources: 1, rows: 2 });
  });

  it('来源在轮询途中被移除：迟到的结果不再落到列表上', async () => {
    const gate = deferred<TextLine[]>();
    ipc.textRefresh.mockResolvedValue({ changed: false });
    ipc.textOpen.mockResolvedValue(opened(LOG, 2));
    ipc.textLines.mockImplementation(() => gate.promise);
    const board = start();
    board.addSource(LOG);
    await vi.waitFor(() => expect(ipc.textLines).toHaveBeenCalledTimes(1));
    removeOnlyChip();
    gate.resolve([line(1, 'late1'), line(2, 'late2')]);
    await gate.promise;
    expect(rowTexts(host)).toEqual([]);
    expect(lastStatus).toEqual({ sources: 0, rows: 0 });
  });
});

describe('TailBoard 跳批读取', () => {
  it('轮询间隔内新增超过 TAIL_FETCH：只发一次行读取并取尾部区间', async () => {
    ipc.textRefresh.mockResolvedValue({ changed: false });
    ipc.textOpen.mockResolvedValue(opened(LOG, 3));
    ipc.textLines.mockImplementation(linesOf('a'));
    const board = start();
    board.addSource(LOG);
    await vi.waitFor(() => expect(rowTexts(host)).toHaveLength(3));
    // 一次新增 200 行（> TAIL_FETCH=60）
    ipc.textRefresh.mockResolvedValue({ changed: true });
    ipc.textOpen.mockResolvedValue(opened(LOG, 203));
    const ranges: Array<[number, number]> = [];
    ipc.textLines.mockImplementation(async (_p: string, from: number, to: number): Promise<TextLine[]> => {
      ranges.push([from, to]);
      return range(from, to).map(n => line(n, `t${n}`));
    });
    await vi.advanceTimersByTimeAsync(INTERVAL_MS);
    await vi.waitFor(() => expect(rowTexts(host).some(r => r.endsWith('t203'))).toBe(true));
    expect(ranges).toHaveLength(1);
    expect(ranges[0]).toEqual([203 - 60 + 1, 203]);
    // 行号对齐：只保留尾部一批
    expect(rowTexts(host)).toHaveLength(60 + 3);
  });
});
