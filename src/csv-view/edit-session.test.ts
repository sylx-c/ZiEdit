import { expect, it } from 'vitest';
import { CsvEditSession } from './edit-session';

it('restore 把此前取走的未保存修改放回覆盖层；非法记录号被忽略；恢复后仍可继续编辑并保存', () => {
  const session = new CsvEditSession('a.csv', 'UTF-8', ',', { len: 1, modifiedMs: 1 }, true);
  expect(session.dirty).toBe(false);
  const restored = session.restore([
    { recordNo: 3, cells: ['x', 'y'] },
    { recordNo: 0, cells: ['bad'] },
    { recordNo: -1, cells: ['bad'] },
    { recordNo: 1.5, cells: ['bad'] },
  ]);
  expect(restored).toBe(1);
  expect([session.dirty, session.patches, session.cellsView(3, ['a', 'b'])]).toEqual([
    true, [{ recordNo: 3, cells: ['x', 'y'] }], ['x', 'y'],
  ]);
  session.edit(4, ['c', 'd'], 0, 'changed');
  expect(session.patches.map(patch => patch.recordNo)).toEqual([3, 4]);
});

it('restore 的修改是副本：之后再改调用方手里的数组不影响会话', () => {
  const session = new CsvEditSession('a.csv', 'UTF-8', ',', { len: 1, modifiedMs: 1 }, true);
  const cells = ['x'];
  session.restore([{ recordNo: 2, cells }]);
  cells.push('late');
  expect(session.patches).toEqual([{ recordNo: 2, cells: ['x'] }]);
});
