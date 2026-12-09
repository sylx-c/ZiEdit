// @vitest-environment jsdom
// 命令行 / 跳转传入 path:line 后的定位：绑定在目标标签的视图挂载完成之时，不靠固定延时。
//  - 视图已经就位（同一标签再次传入）立即定位；
//  - 挂载完成前用户已切走：这次定位作废，不在用户切回来时突然跳；
//  - 单实例转发里磁盘上不存在的路径给出明确提示。
// 整份文件只启动一次壳层（重复启动会在 document 上累积全局监听）。
// 夹具必须先于 ipc 模块导入：ipc 的替身在夹具模块里登记，顺序反了会拿到未替换的真模块。
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { shell, settle, startShell } from './shell-behavior-harness';
import { fileStat, openFile, textOpen } from '../src/common/ipc';
import { t, tf } from '../src/common/i18n';

const A = 'C:\\a.txt', B = 'C:\\b.txt';
const closeAll = (): void => { for (let i = shell.store.tabs.length - 1; i >= 0; i--) shell.store.close(i); };
const opened = (path: string): boolean => shell.store.tabs.some((tab: { path: string }) => tab.path === path);
const TEXT_OPEN = { len: 10, encoding: { name: 'UTF-8', source: 'heuristic', verified: true }, newline: 'lf', totalLines: 1, indexReady: true };

beforeAll(async () => { vi.useFakeTimers(); shell.editReadyView = true; await startShell(); });
beforeEach(() => {
  closeAll();
  vi.mocked(openFile).mockClear();
  // 源码编辑面挂载时要等编码探测（textOpen）：缺省立即返回，用例可以让它挂起来模拟「正文还在读」
  vi.mocked(textOpen).mockReset();
  vi.mocked(textOpen).mockResolvedValue(TEXT_OPEN as never);
  shell.alert.mockClear();
});
afterAll(() => { closeAll(); vi.clearAllTimers(); vi.useRealTimers(); shell.editReadyView = false; });

describe('带行号打开：挂载完成即定位', () => {
  it('视图挂载完成后定位到目标行（不推进计时器）；再次传入同一文件的新行号立即定位', async () => {
    shell.cli([`${A}:12:5`]);
    for (let i = 0; i < 20 && !shell.edit?.goToLine.mock.calls.length; i++) await settle();
    expect(openFile).toHaveBeenCalledWith(A);
    expect(shell.edit.filePath).toBe(A);
    expect(shell.edit.goToLine.mock.calls).toEqual([[12]]);
    shell.cli([`${A}:77`]);
    await settle();
    expect(shell.edit.goToLine.mock.calls).toEqual([[12], [77]]);
    // 盘符绝对路径不可能是「整串即文件名」（NTFS 不允许冒号进文件名）：不为它多查一次磁盘
    expect(vi.mocked(fileStat).mock.calls.some(call => /[\\/]a\.txt:\d/.test(String(call[0])))).toBe(false);
  });

  it('挂载完成前用户已切到别的标签：这次定位作废，之后切回去也不补跳', async () => {
    let release!: () => void;
    vi.mocked(textOpen).mockImplementation((path: string) => path === A
      ? new Promise(resolve => { release = () => resolve(TEXT_OPEN as never); }) as never
      : Promise.resolve(TEXT_OPEN as never));
    shell.cli([`${A}:12`]);
    await settle();
    expect(opened(A)).toBe(true);
    shell.cli([B]); // A 的编码探测还挂着（正文还在读）：用户已切到 B
    await settle();
    for (let i = 0; i < 20 && shell.edit?.filePath !== B; i++) await settle();
    expect(shell.edit.filePath).toBe(B);
    release();
    await settle();
    expect(shell.edit.goToLine).not.toHaveBeenCalled();
    const index = shell.store.tabs.findIndex((tab: { path: string }) => tab.path === A);
    shell.store.activate(index);
    for (let i = 0; i < 20 && shell.edit?.filePath !== A; i++) await settle();
    await settle();
    expect(shell.edit.filePath).toBe(A);
    expect(shell.edit.goToLine).not.toHaveBeenCalled();
  });

  it('整串本身就是磁盘上的文件名（类 Unix 上 notes:12 合法）：按原样打开，不拆行号', async () => {
    const literal = '/home/u/notes:12';
    // 夹具缺省把「:行」结尾的串当作不存在；这里只对这一次查询放行（整串是文件）
    vi.mocked(fileStat).mockResolvedValueOnce({ len: 10, modifiedMs: 100, isDir: false } as never);
    shell.cli([literal]);
    for (let i = 0; i < 20 && !shell.store.tabs.length; i++) await settle();
    await settle();
    expect(fileStat).toHaveBeenCalledWith(literal);
    expect(openFile).toHaveBeenLastCalledWith(literal);
    expect(openFile).not.toHaveBeenCalledWith('/home/u/notes');
    for (let i = 0; i < 10 && !shell.edit; i++) await settle();
    expect(shell.edit?.goToLine, '整串是文件名：没有行号可拆').not.toHaveBeenCalled();
  });

  it('源码编辑面的内核在挂载完成之后才就绪（真实编辑器如此：还要等编码探测与正文读取）：就绪那一刻补做定位，而不是只在挂载完成时试一次', async () => {
    shell.deferReady = true; // 内核何时就绪由本用例放行
    try {
      shell.cli([`${A}:12`]);
      for (let i = 0; i < 40 && !shell.edit; i++) await settle();
      await settle(); await settle(); await settle(); // 挂载早已完成，内核仍未就绪
      expect(shell.edit.filePath).toBe(A);
      expect(shell.pendingReady.length).toBe(1);
      expect(shell.edit.goToLine, '内核未就绪：此刻不该定位').not.toHaveBeenCalled();
      const kernelReady = shell.pendingReady.shift()!;
      shell.deferReady = false;
      kernelReady(); // 正文读回、内核建好，onReady 触发
      for (let i = 0; i < 20 && !shell.edit.goToLine.mock.calls.length; i++) await settle();
      expect(shell.edit.goToLine.mock.calls, '修前：挂载完成那一拍内核还没建好，定位请求留在表里再没人碰——带行号打开的文件停在顶部').toEqual([[12]]);
    } finally {
      shell.deferReady = false;
      shell.pendingReady.length = 0;
    }
  });
});

describe('命令行里不存在的路径', () => {
  it('单实例转发：磁盘上不存在的路径给出明确提示（按用户输入的原样列出），不建标签', async () => {
    shell.cliMissing?.(['notes\\ghost.md', 'D:\\nope.txt:12']);
    await settle();
    expect(shell.alert).toHaveBeenCalledWith(tf('cli.missingBody', 'notes\\ghost.md\nD:\\nope.txt:12'), t('cli.missingTitle'));
    expect(shell.store.tabs).toHaveLength(0);
  });

  it('存在的路径与缺失的路径一起转发：存在的照常打开，缺失的单独提示', async () => {
    shell.cli?.([B]);
    shell.cliMissing?.(['nope.csv']);
    await settle();
    expect(opened(B)).toBe(true);
    expect(opened('nope.csv')).toBe(false);
    expect(shell.alert).toHaveBeenCalledWith(tf('cli.missingBody', 'nope.csv'), t('cli.missingTitle'));
  });
});
