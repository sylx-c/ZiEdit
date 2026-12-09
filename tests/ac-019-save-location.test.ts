import { describe, expect, it } from 'vitest';
import { joinPath } from '../src/common/paths';
import { resolveNewDocSaveDir, type SaveLocationInput } from '../src/common/save-location';

const base: SaveLocationInput = {
  mode: 'current',
  customDir: 'D:\\fixed',
  activePath: 'D:\\work\\note.txt',
  treeRoot: 'D:\\tree',
  docsDir: 'C:\\Users\\me\\Documents',
  homeDir: 'C:\\Users\\me',
};

function probe(usable: string[]) {
  return { isUsableDir: async (path: string) => usable.includes(path) };
}

describe('007 新建文档保存目录', () => {
  it('按判定次序解析，探测出错按不可用继续', async () => {
    expect((await resolveNewDocSaveDir({ ...base, mode: 'system' }, probe([]))).dir).toBeNull();
    expect((await resolveNewDocSaveDir({ ...base, mode: 'custom' }, probe(['D:\\fixed']))).source).toBe('custom');
    const fallen = await resolveNewDocSaveDir({ ...base, mode: 'custom' }, probe(['D:\\work']));
    expect(fallen).toMatchObject({ dir: 'D:\\work', source: 'active', fallbackFrom: 'custom' });
    expect((await resolveNewDocSaveDir({ ...base, activePath: null }, probe(['D:\\tree']))).source).toBe('tree');
    expect((await resolveNewDocSaveDir({ ...base, activePath: null, treeRoot: null }, probe(['C:\\Users\\me\\Documents']))).source).toBe('docs');
    expect((await resolveNewDocSaveDir({ ...base, activePath: null, treeRoot: null, docsDir: null }, probe(['C:\\Users\\me']))).source).toBe('home');
    const throwing = { isUsableDir: async () => { throw new Error('meta'); } };
    const failed = await resolveNewDocSaveDir(base, throwing);
    expect(failed.dir).toBeNull();
    expect(failed.reason).toBe('probe-failed');
  });

  it('按目录自身分隔符拼接', () => {
    expect(joinPath('D:\\docs', 'a.txt')).toBe('D:\\docs\\a.txt');
    expect(joinPath('/tmp/docs/', 'a.txt')).toBe('/tmp/docs/a.txt');
  });
});
