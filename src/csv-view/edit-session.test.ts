import { afterEach, expect, it, vi } from 'vitest';
import { DocumentSessionStore } from '../shell/document-session';
import { CsvEditSession } from './edit-session';

const { materialize, save } = vi.hoisted(() => ({ materialize: vi.fn(), save: vi.fn() }));
vi.mock('../common/ipc', () => ({ csvMaterialize: materialize, csvSavePatch: save, textOpenMemoInvalidate: vi.fn() }));
afterEach(() => { vi.clearAllMocks(); });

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

it.each([',', '\t'])('用未保存的源码基线和最后确认的补丁拼装，撤销后再次取值不改写原件（%j）', async delimiter => {
  const row = (fields: string[]) => fields.join(delimiter);
  const header = row(['编号', '说明', '']) + '\r\n';
  const base = header + row(['001', '"源码\n值"', '']) + '\r\n';
  const content = header + row(['001', '"确认""值""\n下一行"', '']) + '\r\n';
  const path = delimiter === ',' ? 'a.csv' : 'a.tsv';
  const session = new CsvEditSession(path, 'UTF-8', delimiter, { len: 17, modifiedMs: 2 }, true, undefined, { text: base, dirty: true });
  const fields = ['001', '源码\n值', ''];
  expect(session.edit(2, fields, 1, '确认"值"\n下一行')).toBe(true);
  expect(session.edit(2, fields, 1, '已撤销')).toBe(true);
  session.undo(() => fields);
  materialize.mockResolvedValueOnce({ content, delimiter, encoding: 'UTF-8', patchRevision: 3 });
  expect((await session.materialize()).content).toBe(content);
  expect(materialize).toHaveBeenLastCalledWith(path, [{ recordNo: 2, cells: ['001', '确认"值"\n下一行', ''] }], {
    encodingName: 'UTF-8', expectedLen: 17, expectedModifiedMs: 2, delim: delimiter, baseText: base, patchRevision: 3,
  });
  expect(session.undoDepth).toBe(1);
  session.undo(() => fields);
  expect(session.patches).toEqual([]);
  expect(session.dirty).toBe(true);
  expect(session.patchRevision).toBe(4);
  expect(save).not.toHaveBeenCalled();
});

it('取值失败保留基线、补丁和撤销，停放后同一会话仍可继续编辑，关闭重开不复用', async () => {
  const store = new DocumentSessionStore();
  const path = 'doc.csv';
  const baseline = { len: 100, modifiedMs: 9 };
  const session = new CsvEditSession(path, 'UTF-8', ',', baseline, true);
  session.edit(2, ['001', '1'], 1, '2');
  store.csv.set(path, session);
  materialize.mockRejectedValueOnce(new Error('EXTERNAL_CHANGED'));
  await expect(session.materialize()).rejects.toThrow('EXTERNAL_CHANGED');
  expect(session.loadedDiskBaseline).toEqual(baseline);
  expect(session.patches).toEqual([{ recordNo: 2, cells: ['001', '2'] }]);
  store.rename(path, 'copy.csv');
  expect(store.csv.get('copy.csv')).toBe(session);
  expect(session.path).toBe('copy.csv');
  expect(store.csv.get('copy.csv')?.undo(() => ['001', '1'])).toEqual({ recordNo: 2, cells: ['001', '1'] });
  store.dispose('copy.csv');
  store.ensure('copy.csv');
  expect(store.csv.get('copy.csv')).toBeUndefined();
});

it('写入期间改名仍返回旧路径的实际回执，新路径保留待保存补丁和撤销', async () => {
  const session = new CsvEditSession('a.csv', 'UTF-8', ',', { len: 10, modifiedMs: 2 }, true);
  session.edit(2, ['001', '1'], 1, '2');
  const receipt = { len: 10, modifiedMs: 3, baseText: 'a,b\n001,2\n' };
  save.mockResolvedValueOnce(receipt);
  const writing = session.save();
  session.path = 'b.csv';
  await expect(writing).resolves.toEqual(receipt);
  expect(session.loadedDiskBaseline?.modifiedMs).toBe(2);
  expect(session.patches).toEqual([{ recordNo: 2, cells: ['001', '2'] }]);
  expect(session.undoDepth).toBe(1);
  expect(session.dirty).toBe(true);
});

it('写入结果无法核实时不清空补丁', async () => {
  const session = new CsvEditSession('a.csv', 'UTF-8', ',', { len: 10, modifiedMs: 2 }, true);
  session.edit(2, ['001', '1'], 1, '2');
  save.mockResolvedValueOnce({ len: -1, modifiedMs: 3 });
  expect(await session.save()).toMatchObject({ len: -1 });
  expect(session.loadedDiskBaseline?.modifiedMs).toBe(2);
  expect(session.undoDepth).toBe(1);
  expect(session.dirty).toBe(true);
});

it('原件改名后校验打开版本，保存推进基线和补丁版本，不把回执记为内容修改', async () => {
  const version = {
    resolvedParent: 'folder', parentId: 'p', name: 'a.csv', fileId: 'id', absent: false,
    len: 10, modifiedMs: 2, contentDigest: 'old', encoding: 'UTF-8', bom: '', lineEndings: 'lf',
  };
  const committed = { ...version, name: 'b.csv', modifiedMs: 3, contentDigest: 'new' };
  const session = new CsvEditSession('a.csv', 'UTF-8', ',', { len: 10, modifiedMs: 2, version }, true);
  session.edit(2, ['001', '1'], 1, '2');
  session.path = 'b.csv';
  expect(session.loadedDiskBaseline?.relocated).toBe(true);
  save.mockResolvedValueOnce({ len: 10, modifiedMs: 3, version: committed, baseText: 'a,b\n001,2\n' });
  await session.save();
  expect(save).toHaveBeenLastCalledWith('b.csv', [{ recordNo: 2, cells: ['001', '2'] }],
    expect.objectContaining({ expectedVersion: version, relocated: true, patchRevision: 1 }));
  expect(session.loadedDiskBaseline).toEqual({ len: 10, modifiedMs: 3, version: committed });
  expect(session.baseText).toBe('a,b\n001,2\n');
  expect([session.contentRevision, session.patchRevision, session.dirty]).toEqual([1, 2, false]);
});

it('组词时快照只能拼装已确认值，拒绝过期回执，原件写入必须等待确认', async () => {
  const session = new CsvEditSession('a.csv', 'UTF-8', ',', { len: 10, modifiedMs: 2 }, true);
  session.edit(2, ['001', '1'], 1, '2');
  session.pendingCell = { row: 2, col: 1, value: 'zhong', composing: true };
  materialize.mockResolvedValueOnce({ content: 'a,b\n001,2\n', patchRevision: 1, encoding: 'UTF-8', delimiter: ',' });
  expect((await session.materialize()).content).toBe('a,b\n001,2\n');
  expect(materialize).toHaveBeenLastCalledWith('a.csv', [{ recordNo: 2, cells: ['001', '2'] }],
    expect.objectContaining({ patchRevision: 1 }));
  materialize.mockResolvedValueOnce({ content: 'a,b\n001,1\n', patchRevision: 0, encoding: 'UTF-8', delimiter: ',' });
  await expect(session.materialize()).rejects.toThrow('EXTERNAL_CHANGED');
  await expect(session.save()).rejects.toThrow('CSV_PENDING_INPUT');
  expect(save).not.toHaveBeenCalled();
  expect(session.pendingInput).toBe(true);
  expect(session.dirty).toBe(true);
});

it('redoStack 对称重做，并在新编辑或保存成功后清空重做栈', async () => {
  const session = new CsvEditSession('a.csv', 'UTF-8', ',', { len: 10, modifiedMs: 2 }, true);
  const base = ['001', 'alpha'];
  expect(session.canUndo()).toBe(false);
  expect(session.canRedo()).toBe(false);

  expect(session.edit(2, base, 1, 'beta')).toBe(true);
  expect(session.edit(2, base, 1, 'gamma')).toBe(true);
  expect([session.undoDepth, session.redoDepth, session.canUndo(), session.canRedo()]).toEqual([2, 0, true, false]);

  expect(session.undo(() => base)).toEqual({ recordNo: 2, cells: ['001', 'beta'] });
  expect([session.undoDepth, session.redoDepth, session.canRedo()]).toEqual([1, 1, true]);

  expect(session.undo(() => base)).toEqual({ recordNo: 2, cells: ['001', 'alpha'] });
  expect([session.undoDepth, session.redoDepth, session.dirty]).toEqual([0, 2, false]);

  expect(session.redo(() => base)).toEqual({ recordNo: 2, cells: ['001', 'beta'] });
  expect(session.redo(() => base)).toEqual({ recordNo: 2, cells: ['001', 'gamma'] });
  expect([session.undoDepth, session.redoDepth, session.canRedo()]).toEqual([2, 0, false]);

  // 撤销后再做新编辑必须清空 redoStack
  expect(session.undo(() => base)).toEqual({ recordNo: 2, cells: ['001', 'beta'] });
  expect(session.canRedo()).toBe(true);
  expect(session.edit(2, base, 1, 'delta')).toBe(true);
  expect([session.canRedo(), session.redoDepth]).toEqual([false, 0]);

  // 保存后同时清空撤销栈和重做栈
  expect(session.undo(() => base)).toEqual({ recordNo: 2, cells: ['001', 'beta'] });
  expect(session.redoDepth).toBe(1);
  save.mockResolvedValueOnce({ len: 12, modifiedMs: 3 });
  await session.save();
  expect([session.undoDepth, session.redoDepth, session.canUndo(), session.canRedo()]).toEqual([0, 0, false, false]);
});

it('headerEditable 控制首行（recordNo=1）是否允许编辑', () => {
  const session = new CsvEditSession('a.csv', 'UTF-8', ',', { len: 10, modifiedMs: 2 }, true);
  expect(session.headerEditable).toBe(false);
  expect(session.edit(1, ['name', 'score'], 0, 'title')).toBe(false);
  expect(session.patches).toEqual([]);

  session.setHeaderEditable(true);
  expect(session.headerEditable).toBe(true);
  expect(session.edit(1, ['name', 'score'], 0, 'title')).toBe(true);
  expect(session.patches).toEqual([{ recordNo: 1, cells: ['title', 'score'] }]);
  expect(session.undo(() => ['name', 'score'])).toEqual({ recordNo: 1, cells: ['name', 'score'] });
  expect(session.redo(() => ['name', 'score'])).toEqual({ recordNo: 1, cells: ['title', 'score'] });
});
