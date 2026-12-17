// @vitest-environment jsdom
// 001 目录跟随高亮竞态根修回归（阶段一面4 走查 F1/F2 实锤）。
// 修前缺陷：boot 序列 store.restore 同步通知 render() → syncTreeRootToActive 的 void rebuildTree()（A）
// 与启动 5242 的 await rebuildTree()（B）并发；B 的 refresh 清空 allRows 重渲后，A 迟到的 expandInto
// 续体仍把行追加到已脱离 DOM 的锚点并推入 allRows（影子行排前）——此后 setActive/reveal 的
// allRows.find 命中游离行，.active 落在不可见元素上（可见树永不高亮，AC-20/21 断裂）。
// 修后契约：expandInto 按渲染代际弃置迟到续体；并发 render+refresh 后无影子行，setActive 命中可见行。
import { describe, expect, it, vi } from 'vitest';

/** 目录项带 path：原夹具就带它（树按根 + name 拼路径，这里只是多给一个字段） */
const ENTRIES: Array<DirEntry & { path: string }> = [
  { name: 'a.txt', isDir: false, path: 'E:\\t\\a.txt', len: 3, route: 'text', language: null, binary: false },
  { name: 'sub', isDir: true, path: 'E:\\t\\sub', len: 0, route: 'text', language: null, binary: false },
];

import type { DirEntry } from '../src/common/ipc';

vi.mock('../src/common/ipc', () => ({ listDir: vi.fn() }));

const { listDir } = await import('../src/common/ipc');
const { FileTree } = await import('../src/file-tree/tree');

describe('001 文件树并发重建竞态', () => {
  it('render 与 refresh 并发：无影子行，setActive 高亮可见行', async () => {
    const host = document.createElement('div');
    const reading = Promise.withResolvers<Array<DirEntry & { path: string }>>();
    vi.mocked(listDir).mockReturnValue(reading.promise);
    const tree = new FileTree(host, 'E:\\t', { onOpenFile: () => {} });
    const a = tree.render();   // A：挂起于 listDir（同构 boot 479 的 void rebuildTree）
    const b = tree.refresh();  // B：清 allRows 重渲（同构 boot 5242 的 await rebuildTree）
    // 等并发重建的两次目录读取都挂起，再统一释放结果
    await vi.waitFor(() => expect(listDir).toHaveBeenCalledTimes(2));
    reading.resolve(ENTRIES.map(e => ({ ...e })));
    await Promise.all([a, b]);
    // 等根与两个子项落 DOM
    await vi.waitFor(() => expect(host.querySelectorAll('.tr')).toHaveLength(3));
    const rows = [...host.querySelectorAll<HTMLElement>('.tr')];
    expect(rows.length).toBe(3); // 根 + a.txt + sub（无重复、无游离）
    tree.setActive('E:\\t\\a.txt', { reveal: true });
    const aRow = rows.find(r => r.title === 'E:\\t\\a.txt');
    expect(aRow?.classList.contains('active')).toBe(true); // 修前 .active 落在游离行，此处为 false
    expect(host.querySelectorAll('.tr.active').length).toBe(1);
  });
});
