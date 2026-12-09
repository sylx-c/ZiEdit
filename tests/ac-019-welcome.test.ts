// @vitest-environment jsdom
// US1 T006：空态纯背景（007 欢迎面板退役；contracts/workbench.md 空态）。
// 无标签时不再画品牌 / 卡片 / 最近列表：#viewarea 没有任何子节点；打开入口留在工具栏与菜单。
// 夹具 shell.realToolbar = true：空态入口用真实工具栏按钮核对。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { shell, settle, startShell } from './shell-behavior-harness';
import { openFile, recentList } from '../src/common/ipc';
import type { OpenedInfo } from '../src/common/ipc';

const A = 'C:\\a.txt';
const viewarea = (): HTMLElement => document.getElementById('viewarea')!;
/** 欢迎面板曾有的节点（品牌 / 卡片 / 最近列表）：空态与关空后都不得再出现。 */
const WELCOME = '.view-empty, .welcome, .welcome-brand, .welcome-cards, .welcome-card, .welcome-recent, .welcome-recent-item';
const openInfo = (path: string): OpenedInfo => ({ path, len: 10, modifiedMs: 100, route: 'text', language: null, readonly: false, binary: false });

/** 纯空白：没有任何子节点（元素与文本都算），也没有欢迎面板残留。 */
function expectBlank(): void {
  expect(viewarea().childNodes, '#viewarea 应无任何子节点').toHaveLength(0);
  expect(viewarea().textContent).toBe('');
  expect(document.querySelector(WELCOME), '不应残留欢迎面板节点').toBeNull();
}

beforeEach(() => {
  shell.realToolbar = true;
  vi.mocked(openFile).mockImplementation(async path => openInfo(path));
  vi.mocked(recentList).mockResolvedValue([]);
});

afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
});

async function boot(): Promise<void> {
  vi.useFakeTimers();
  await startShell();
  await settle();
}

describe('007 空态：纯背景', () => {
  it('无标签时 #viewarea 没有任何子节点：纯背景，无品牌、无卡片、无最近列表', async () => {
    await boot();
    expect(shell.store.tabs).toHaveLength(0);
    expectBlank();
  });

  it('打开入口保留：新建 / 打开 / 比较在空态可用（工具栏按钮在位且不置灰，新建真能开出草稿）；文件菜单仍有「打开文件夹」', async () => {
    await boot();
    expectBlank();
    for (const id of ['file.newDraft', 'file.openFile', 'file.compare']) {
      expect(shell.actions.availability(id), id).toEqual({ enabled: true });
      const button = document.querySelector<HTMLButtonElement>(`#toolbar [data-action="${id}"]`);
      expect(button, `缺工具栏按钮 ${id}`).not.toBeNull();
      expect(button!.classList.contains('disabled'), `${id} 不应置灰`).toBe(false);
      expect(button!.hasAttribute('aria-disabled'), `${id} 不应 aria-disabled`).toBe(false);
    }
    // 打开文件夹不再在工具栏，但仍在文件菜单（菜单结构由 app.ts 的 buildMenus 单一给出）
    const { buildMenus } = await import('../src/shell/app');
    const fileMenu = buildMenus(() => []).find(menu => menu.label === 'menu.fileF');
    expect(fileMenu, '缺文件菜单').toBeTruthy();
    expect(fileMenu!.entries().filter(entry => entry.action === 'file.openFolder')).toHaveLength(1);
    // 新建走真实动作：开出草稿标签，视图区随之不再空白
    expect(shell.actions.run('file.newDraft')).toBe(true);
    await settle();
    expect(shell.store.tabs).toHaveLength(1);
    expect(shell.store.active()!.path.startsWith('draft://')).toBe(true);
    expect(viewarea().childNodes.length).toBeGreaterThan(0);
  });

  it('有最近文件也不再渲染最近列表：视图区仍是纯空白', async () => {
    vi.mocked(recentList).mockResolvedValue([{ path: A, isDir: false }, { path: 'C:\\docs', isDir: true }]);
    await boot();
    await settle();
    expect(recentList).toHaveBeenCalled(); // 最近数据照常读取（侧栏「最近」页签与菜单仍用），只是不进视图区
    expectBlank();
  });

  it('关闭最后一个标签后回到同样的纯空白：没有欢迎面板，工具栏也没有中段', async () => {
    await boot();
    shell.cli([A]);
    await settle();
    expect(shell.store.active()?.path).toBe(A);
    expect(viewarea().childNodes.length).toBeGreaterThan(0);
    expect(document.querySelector('#toolbar .toolbar-context')).not.toBeNull();
    expect(shell.actions.run('file.closeTab')).toBe(true);
    await settle();
    expect(shell.store.tabs).toHaveLength(0);
    expectBlank();
    expect(document.querySelector('#toolbar .toolbar-context')).toBeNull();
    for (const id of ['file.newDraft', 'file.openFile', 'file.compare']) expect(shell.actions.availability(id), id).toEqual({ enabled: true });
  });
});
