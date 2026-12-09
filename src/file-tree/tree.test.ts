// 文件树纯逻辑单测（001 子 PRD 规则 25：目录跟随的路径判定）
// 多选行为（验收缺陷 D4 回归）：普通单击清多选；超额多选取最近一对
import { describe, expect, it, vi } from 'vitest';
import { FileTree, relativeToRoot, type TreeRoot } from './tree';
import { contentBinary } from '../common/ipc';

vi.mock('../common/ipc', () => ({
  listDir: async (path: string) =>
    path.endsWith('ws')
      ? [
          { name: 'a.txt', isDir: false, len: 1, route: 'text' as const, language: null, binary: false },
          { name: 'b.txt', isDir: false, len: 1, route: 'text' as const, language: null, binary: false },
          { name: 'c.txt', isDir: false, len: 1, route: 'text' as const, language: null, binary: false },
        ]
      : path.endsWith('bin')
        ? [
            { name: 'a.txt', isDir: false, len: 1, route: 'text' as const, language: null, binary: false },
            { name: 'b.exe', isDir: false, len: 9, route: 'text' as const, language: null, binary: true },
            { name: 'c.zip', isDir: false, len: 9, route: 'text' as const, language: null, binary: true },
            { name: 'sub', isDir: true, len: 0, route: 'text' as const, language: null, binary: false },
          ]
        : path.endsWith('mix')
          ? [
              { name: 'readme.txt', isDir: false, len: 4, route: 'text' as const, language: 'Text', binary: false },
              { name: 'notes.nfo', isDir: false, len: 8, route: 'text' as const, language: null, binary: false },
              { name: 'data.lkn', isDir: false, len: 1024, route: 'text' as const, language: null, binary: false },
            ]
          : [],
  // 未知扩展名嗅探桩：.lkn 内容二进制、.nfo 是文本（与真实 detect 语义一致）
  contentBinary: vi.fn(async (paths: string[]) => paths.map(p => p.endsWith('.lkn'))),
  fileStat: async () => ({ len: 0, modifiedMs: 0, isDir: false, readonly: false }),
}));

// @vitest-environment jsdom
describe('FileTree 多选（Ctrl+点击，验收缺陷 D4 回归）', () => {
  const roots: TreeRoot[] = [{ path: 'C:\\ws', label: 'ws' }];
  const rowOf = (host: HTMLElement, name: string) =>
    [...host.querySelectorAll('.tr')].find(r => r.querySelector('.tr-name')?.textContent === name) as HTMLElement;
  const ctrlClick = (el: HTMLElement) =>
    el.dispatchEvent(new MouseEvent('click', { bubbles: true, ctrlKey: true }));

  it('普通单击打开文件后多选态清空', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const onOpenFile = vi.fn();
    const onContextFile = vi.fn();
    const tree = new FileTree(host, roots, { onOpenFile, onContextFile });
    await tree.render();
    const a = rowOf(host, 'a.txt'), b = rowOf(host, 'b.txt'), c = rowOf(host, 'c.txt');
    ctrlClick(a); ctrlClick(b);
    expect(a.classList.contains('msel') && b.classList.contains('msel')).toBe(true);
    c.dispatchEvent(new MouseEvent('click', { bubbles: true })); // 普通单击打开
    expect(onOpenFile).toHaveBeenCalled();
    expect(host.querySelectorAll('.msel').length).toBe(0); // D4：多选态随动作清空
    b.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
    expect(onContextFile).toHaveBeenCalledWith(expect.any(String), expect.any(Number), expect.any(Number), undefined);
    host.remove();
  });

  it('多选 3 个后右键：比较对取最近加入的一对（插入序末两个）', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const onContextFile = vi.fn();
    const tree = new FileTree(host, roots, { onOpenFile: () => {}, onContextFile });
    await tree.render();
    const a = rowOf(host, 'a.txt'), b = rowOf(host, 'b.txt'), c = rowOf(host, 'c.txt');
    ctrlClick(a); ctrlClick(b); ctrlClick(c);
    c.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
    const sel = onContextFile.mock.calls[0]?.[3] as string[] | undefined;
    expect(sel).toEqual(['C:\\ws\\b.txt', 'C:\\ws\\c.txt']); // 末两个，非前两个
    host.remove();
  });
});

describe('FileTree 未知扩展名内容嗅探（.lkn 类：树里显示但打开是乱码，2026-11-16）', () => {
  const roots: TreeRoot[] = [{ path: 'C:\\mix', label: 'mix' }];
  const noop = () => {};
  const rowNames = (host: HTMLElement) => [...host.querySelectorAll('.tr-name')].map(n => n.textContent);

  it('默认隐藏嗅探为二进制的未知扩展名，保留文本未知扩展名与已知扩展名', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const tree = new FileTree(host, roots, { onOpenFile: noop }, { expandRoots: true });
    await tree.render();
    await new Promise(r => setTimeout(r, 0)); // 展开子目录的嗅探异步完成
    expect(rowNames(host)).toEqual(['mix', 'readme.txt', 'notes.nfo']); // data.lkn 被隐藏
    expect(vi.mocked(contentBinary).mock.calls.some(call => call[0].some(p => p.endsWith('data.lkn')))).toBe(true);
    host.remove();
  });

  it('fileTreeShowAll 开启时不嗅探、全量展示', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    vi.mocked(contentBinary).mockClear();
    const tree = new FileTree(host, roots, { onOpenFile: noop }, { expandRoots: true, showAllFiles: true });
    await tree.render();
    await new Promise(r => setTimeout(r, 0));
    expect(rowNames(host)).toEqual(['mix', 'readme.txt', 'notes.nfo', 'data.lkn']);
    expect(vi.mocked(contentBinary)).not.toHaveBeenCalled(); // 开启后不做逐文件嗅探
    host.remove();
  });
});

describe('FileTree 根目录展开策略（目录默认收起交互）', () => {
  const roots: TreeRoot[] = [{ path: 'C:\\ws', label: 'ws' }];
  const noop = () => {};
  const rows = (host: HTMLElement) => host.querySelectorAll('.tr');
  const rootGroup = (host: HTMLElement) => host.querySelector('.tr-group') as HTMLElement;
  const click = (el: HTMLElement) => el.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  const settle = () => new Promise(r => setTimeout(r, 0));

  it('expandRoots=false：新根默认收起，只渲染根行且不读取子目录', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const tree = new FileTree(host, roots, { onOpenFile: noop }, { expandRoots: false });
    await tree.render();
    expect(rows(host).length).toBe(1); // 仅根行
    expect(rootGroup(host).classList.contains('collapsed')).toBe(true);
    expect(host.querySelector('.tr-name')?.textContent).toBe('ws');
    host.remove();
  });

  it('手动展开后同根刷新保留展开状态', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const tree = new FileTree(host, roots, { onOpenFile: noop }, { expandRoots: false });
    await tree.render();
    click(rootGroup(host).querySelector(':scope > .tr') as HTMLElement); // 手动展开根
    await settle();
    expect(rows(host).length).toBeGreaterThan(1);
    await tree.refresh(roots, { expandRoots: false }); // 同根刷新（文件增删/侧栏重建）
    expect(rootGroup(host).classList.contains('collapsed')).toBe(false);
    expect(rows(host).length).toBeGreaterThan(1);
    // 手动收起后同根刷新仍保持收起
    click(rootGroup(host).querySelector(':scope > .tr') as HTMLElement);
    await settle();
    await tree.refresh(roots, { expandRoots: false });
    expect(rootGroup(host).classList.contains('collapsed')).toBe(true);
    expect(rows(host).length).toBe(1);
    host.remove();
  });

  it('换根才应用默认策略：显式展开根切换到自动跟随根后默认收起', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const tree = new FileTree(host, roots, { onOpenFile: noop }, { expandRoots: true });
    await tree.render();
    expect(rootGroup(host).classList.contains('collapsed')).toBe(false);
    await tree.refresh([{ path: 'C:\\ws', label: 'ws' }], { expandRoots: false }); // 同根：保留展开
    expect(rootGroup(host).classList.contains('collapsed')).toBe(false);
    await tree.refresh([{ path: 'C:\\other', label: 'other' }], { expandRoots: false }); // 异根：默认收起
    expect(rootGroup(host).classList.contains('collapsed')).toBe(true);
    expect(rows(host).length).toBe(1);
    host.remove();
  });

  it('显式 reveal 能展开已收起的根并定位直接子文件', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const tree = new FileTree(host, roots, { onOpenFile: noop }, { expandRoots: false });
    await tree.render();
    Element.prototype.scrollIntoView = vi.fn(); // jsdom 无布局引擎，补空实现
    const ok = await tree.reveal('C:\\ws\\a.txt');
    expect(ok).toBe(true);
    expect(rootGroup(host).classList.contains('collapsed')).toBe(false);
    const a = [...host.querySelectorAll('.tr')].find(r => r.querySelector('.tr-name')?.textContent === 'a.txt');
    expect(a?.classList.contains('active')).toBe(true);
    host.remove();
  });

  it('显式 reveal 能定位目录行', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const tree = new FileTree(host, [{ path: 'C:\\bin', label: 'bin' }], { onOpenFile: noop }, { expandRoots: true });
    await tree.render();
    Element.prototype.scrollIntoView = vi.fn();
    const ok = await tree.reveal('C:\\bin\\sub');
    expect(ok).toBe(true);
    const dir = [...host.querySelectorAll('.tr')].find(r => r.querySelector('.tr-name')?.textContent === 'sub');
    expect(dir?.classList.contains('active')).toBe(true);
    host.remove();
  });
});

describe('FileTree 二进制条目过滤（2026-11-13：默认只展示可查看格式）', () => {
  const roots: TreeRoot[] = [{ path: 'C:\\bin', label: 'bin' }];
  const noop = () => {};
  const names = (host: HTMLElement) => [...host.querySelectorAll('.tr-name')].map(n => n.textContent);

  it('默认隐藏已知二进制扩展名（exe/zip），文本与目录保留', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const tree = new FileTree(host, roots, { onOpenFile: noop });
    await tree.render();
    const shown = names(host);
    expect(shown).toContain('a.txt');
    expect(shown).toContain('sub');
    expect(shown).not.toContain('b.exe');
    expect(shown).not.toContain('c.zip');
    host.remove();
  });

  it('showAllFiles 选项全量展示', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const tree = new FileTree(host, roots, { onOpenFile: noop }, { showAllFiles: true });
    await tree.render();
    const shown = names(host);
    expect(shown).toContain('b.exe');
    expect(shown).toContain('c.zip');
    host.remove();
  });

  it('setShowAllFiles 运行时切换并保留展开状态', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const tree = new FileTree(host, roots, { onOpenFile: noop });
    await tree.render();
    await tree.setShowAllFiles(true);
    expect(names(host)).toContain('b.exe');
    await tree.setShowAllFiles(false);
    expect(names(host)).not.toContain('b.exe');
    expect(names(host)).toContain('a.txt'); // 同根重渲染不塌展开
    host.remove();
  });
});

describe('relativeToRoot', () => {
  it('直接子文件', () => {
    expect(relativeToRoot('E:\\work\\editor', 'E:\\work\\editor\\package.json'))
      .toEqual(['package.json']);
  });
  it('多级嵌套', () => {
    expect(relativeToRoot('E:\\work\\editor', 'E:\\work\\editor\\src\\shell\\app.ts'))
      .toEqual(['src', 'shell', 'app.ts']);
  });
  it('正斜杠归一化为反斜杠', () => {
    expect(relativeToRoot('E:/work/editor', 'E:/work/editor/src/app.ts'))
      .toEqual(['src', 'app.ts']);
  });
  it('Windows 不区分大小写', () => {
    expect(relativeToRoot('e:\\work\\editor', 'E:\\work\\editor\\a.txt'))
      .toEqual(['a.txt']);
  });
  it('UNC 根（\\\server\share）按 Windows 规则：反斜杠分隔、不区分大小写', () => {
    expect(relativeToRoot('\\\\srv\\share\\p', '\\\\srv\\share\\p\\a.txt')).toEqual(['a.txt']);
    expect(relativeToRoot('\\\\SRV\\Share\\P', '\\\\srv\\share\\p\\sub\\b.txt')).toEqual(['sub', 'b.txt']);
    expect(relativeToRoot('\\\\srv\\share\\p', '\\\\srv\\other\\p\\a.txt')).toBeNull();
  });
  it('不在根下返回 null', () => {
    expect(relativeToRoot('E:\\work\\editor', 'D:\\other\\a.txt')).toBeNull();
    expect(relativeToRoot('E:\\work\\editor', 'E:\\work\\editor2\\a.txt')).toBeNull();
  });
  it('盘符根', () => {
    expect(relativeToRoot('E:\\', 'E:\\a.txt')).toEqual(['a.txt']);
  });
  it('文件即根本身返回空段', () => {
    expect(relativeToRoot('E:\\work\\editor', 'E:\\work\\editor')).toEqual([]);
  });
  it('POSIX 路径保留斜杠且区分大小写', () => {
    expect(relativeToRoot('/home/u/proj', '/home/u/proj/src/a.ts')).toEqual(['src', 'a.ts']);
    expect(relativeToRoot('/home/u/proj', '/Home/u/proj/a.ts')).toBeNull();
  });
  it('根尾部分隔符不影响判定', () => {
    expect(relativeToRoot('/home/u/proj/', '/home/u/proj/a.ts')).toEqual(['a.ts']);
  });
});
