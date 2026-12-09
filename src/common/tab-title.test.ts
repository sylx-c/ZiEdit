import { expect, it } from 'vitest';
import { tabShownName } from './tab-title';

const tabs = (...paths: string[]): { path: string }[] => paths.map(path => ({ path }));

it('真实文件与其他已打开标签同名时附父目录（标签栏与窗口标题同源）', () => {
  const open = tabs('C:\\a\\config.json', 'C:\\b\\config.json', 'C:\\a\\readme.md', '/home/u/x/notes.md', '/home/u/y/notes.md');
  expect(open.map(tab => tabShownName(tab, open))).toEqual([
    'config.json (a)', 'config.json (b)', 'readme.md', 'notes.md (x)', 'notes.md (y)',
  ]);
});

it('只剩一个同名标签时恢复原名（关掉另一个后重新计算）', () => {
  const first = { path: 'C:\\a\\config.json' };
  const second = { path: 'C:\\b\\config.json' };
  expect(tabShownName(first, [first, second])).toBe('config.json (a)');
  expect(tabShownName(first, [first])).toBe('config.json');
});

it('盘符根 / 文件系统根下的同名文件用所在根消歧；取不到任何父目录时不留空括号', () => {
  const drives = tabs('C:\\a.txt', 'D:\\a.txt');
  expect(drives.map(tab => tabShownName(tab, drives))).toEqual(['a.txt (C:)', 'a.txt (D:)']);
  const posix = tabs('/a.txt', '/x/a.txt');
  expect(posix.map(tab => tabShownName(tab, posix))).toEqual(['a.txt', 'a.txt (x)']);
});

it('伪标签（对比 / 草稿 / 尾随台）不参与同名消歧，保持各自的可读显示名', () => {
  const pair = (a: string, b: string): string => `compare://${encodeURIComponent(a)}|${encodeURIComponent(b)}`;
  const open = tabs(pair('C:\\a\\x.md', 'C:\\a\\y.md'), pair('C:\\b\\x.md', 'C:\\b\\y.md'), 'tail://', 'draft://1');
  const shown = open.map(tab => tabShownName(tab, open));
  expect(shown[0]).toBe('x.md ↔ y.md');
  expect(shown[1]).toBe('x.md ↔ y.md');
  expect(shown.slice(2)).not.toContain('');
  for (const name of shown) expect(name).not.toMatch(/\s\([^()]*\)$/);
});
