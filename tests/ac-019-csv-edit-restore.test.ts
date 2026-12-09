// @vitest-environment jsdom
// 脏表格视图被淘汰时未保存的单元格修改不能丢：修改可以取走（pendingEdits），视图重建后恢复（restoreEdits），
// 恢复的仍是可保存的真实修改。
import { expect, it, vi } from 'vitest';
const mock = vi.hoisted(() => ({
  records: vi.fn(),
  fileStat: vi.fn(async () => ({ len: 20, modifiedMs: 100, isDir: false })),
  save: vi.fn(async () => ({ len: 30, modifiedMs: 200 })),
  invalidate: vi.fn(),
}));
vi.mock('../src/common/ipc', () => ({
  csvRecords: mock.records, fileStat: mock.fileStat, csvSavePatch: mock.save, textOpenMemoInvalidate: mock.invalidate,
}));
import { CsvView } from '../src/csv-view/table';

const tick = () => new Promise(resolve => setTimeout(resolve, 0));
const rowsOf = (host: HTMLElement): string[][] =>
  [...host.querySelectorAll('.csv-row')].map(row => [...row.querySelectorAll('.csv-cell')].map(cell => cell.textContent));

it('取走的修改在视图重建后恢复：脏标回来、界面显示修改值，保存时把恢复的修改写出去', async () => {
  mock.records.mockImplementation(async () => ({
    records: [{ no: 1, cells: ['name', 'value'] }, { no: 2, cells: ['one', '1'] }, { no: 3, cells: ['two', '2'] }], total: 3, delimiter: ',',
  }));
  const firstHost = document.createElement('div');
  const first = new CsvView(firstHost, 'edit.csv', 'UTF-8', () => {});
  await first.mount();
  const onDirtyChange = vi.fn();
  first.onDirtyChange = onDirtyChange;
  expect([first.dirty, first.pendingEdits()]).toEqual([false, []]);

  expect(first.restoreEdits([{ recordNo: 3, cells: ['two', 'EDITED'] }]), '接住了：调用方不必再保管').toBe(true);
  await tick();
  expect([first.dirty, onDirtyChange.mock.calls.length]).toEqual([true, 1]);
  expect(first.pendingEdits()).toEqual([{ recordNo: 3, cells: ['two', 'EDITED'] }]);
  expect(rowsOf(firstHost)).toEqual([['one', '1'], ['two', 'EDITED']]);

  // 暂存实例被淘汰：修改取走后实例销毁；之后视图重建
  const edits = first.pendingEdits();
  first.destroy();
  const secondHost = document.createElement('div');
  const second = new CsvView(secondHost, 'edit.csv', 'UTF-8', () => {});
  await second.mount();
  expect([second.dirty, rowsOf(secondHost)]).toEqual([false, [['one', '1'], ['two', '2']]]);
  expect(second.restoreEdits(edits)).toBe(true);
  await tick();
  expect([second.dirty, second.pendingEdits(), rowsOf(secondHost)]).toEqual([true, edits, [['one', '1'], ['two', 'EDITED']]]);

  mock.save.mockClear();
  await second.save();
  expect(mock.save).toHaveBeenCalledWith('edit.csv', edits, expect.objectContaining({ encodingName: 'UTF-8', delim: ',' }));
  expect(second.dirty).toBe(false);
  second.destroy();
});

it('只读表格（取不到磁盘基线）不恢复修改；没有修改时恢复是空操作', async () => {
  mock.records.mockImplementation(async () => ({ records: [{ no: 1, cells: ['a'] }, { no: 2, cells: ['x'] }], total: 2, delimiter: ',' }));
  mock.fileStat.mockRejectedValueOnce(new Error('stat failed'));
  const host = document.createElement('div');
  const view = new CsvView(host, 'ro.csv', 'UTF-8', () => {});
  await view.mount();
  const onDirtyChange = vi.fn();
  view.onDirtyChange = onDirtyChange;
  expect(view.canEdit).toBe(false);
  // 接不住时如实返回 false：修改还在调用方手里，由它继续保管（不能当作已经恢复而丢掉）
  expect(view.restoreEdits([{ recordNo: 2, cells: ['CHANGED'] }])).toBe(false);
  expect(view.restoreEdits([]), '没有修改：调用方不必保管').toBe(true);
  await tick();
  expect([view.dirty, onDirtyChange.mock.calls.length, view.pendingEdits(), rowsOf(host)]).toEqual([false, 0, [], [['x']]]);
  view.destroy();
});
