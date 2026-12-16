// @vitest-environment jsdom
// 脏表格视图的跨标签暂存有上限（4）：超出时最早暂存的实例被淘汰，但它的未保存修改先取走保管，
// 切回时恢复到重建的视图——不丢数据。关闭表格标签时释放后端的记录偏移表（csv_close）。
// 整份文件只启动一次壳层（重复启动会在 document 上累积全局监听）。
import { required } from './required';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

type TableDouble = {
  path: string; dirty: boolean; destroyed: boolean; onDirtyChange?: () => void;
  edits: Array<{ recordNo: number; cells: string[] }>;
};

const csv = vi.hoisted(() => ({ views: [] as Array<TableDouble>, rejectRestore: false }));
vi.mock('../src/csv-view/table', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/csv-view/table')>();
  return { ...actual,
    /** 表格替身：只承载脏标与未保存修改（取走 / 恢复），真实行为由表格视图自身的测试覆盖。 */
    CsvView: class {
      commitPendingEdit(): void { /* 假视图没有编辑框 */ }
      dirty = false;
      canEdit = true;
      delimiter = ',';
      edits: Array<{ recordNo: number; cells: string[] }> = [];
      onDirtyChange?: () => void;
      destroyed = false;
      constructor(public host: HTMLElement, public path: string) { csv.views.push(this); }
      async mount(): Promise<void> { /* 立即就绪 */ }
      setFontSize(): void {}
      setDelim(): void {}
      openFindBar(): void {}
      findStep(): void {}
      pendingEdits(): Array<{ recordNo: number; cells: string[] }> { return this.edits; }
      /** 恢复被淘汰实例留下的修改，返回是否接住；用例置 rejectRestore 模拟「文件已不可编辑、重建的表格接不住」。 */
      restoreEdits(patches: Array<{ recordNo: number; cells: string[] }>): boolean {
        if (csv.rejectRestore) return false;
        this.edits = patches;
        this.dirty = patches.length > 0;
        this.onDirtyChange?.();
        return true;
      }
      adoptPath(path: string): void { this.path = path; }
      destroy(): void { this.destroyed = true; this.host.remove(); }
    },
  };
});
// 表格模块经真实模块图加载：先在任何假计时器之前预热模块缓存
await import('../src/csv-view/table');

import { shell, settle, startShell, clickText } from './shell-behavior-harness';
import { csvClose, openFile } from '../src/common/ipc';
import type { OpenedInfo } from '../src/common/ipc';
import { t, tf } from '../src/common/i18n';

const CSV = (n: number): string => `C:\\t${n}.csv`;
const TXT = 'C:\\a.txt';
const info = (path: string): OpenedInfo =>
  ({ path, len: 10, modifiedMs: 100, route: 'text', language: path.endsWith('.csv') ? 'CSV' : null, readonly: false, binary: false }) as OpenedInfo;

async function settleUntil(ready: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 100 && !ready(); i++) await settle();
  expect(ready(), what).toBe(true);
  await settle();
}
const activeCsv = (path: string): TableDouble | undefined => csv.views.find(view => view.path === path && !view.destroyed);
/** 打开一个表格标签并让它变脏（未保存的修改只存在于视图实例里）。 */
async function openDirty(path: string, mark: number): Promise<TableDouble> {
  shell.cli([path]);
  await settleUntil(() => shell.store.active()?.path === path && activeCsv(path) !== undefined, `${path} 的表格视图应就位`);
  const view = required(activeCsv(path));
  view.edits = [{ recordNo: mark, cells: [`edit-${mark}`] }];
  view.dirty = true;
  view.onDirtyChange?.();
  await settle();
  return view;
}
const closeCalls = (): string[] => vi.mocked(csvClose).mock.calls.map(call => call[0]);
/** 打开一个文本标签并切过去（让脏表格暂存到后台）。 */
async function openText(): Promise<void> {
  shell.cli([TXT]);
  await settleUntil(() => shell.store.active()?.path === TXT, '应切到文本标签');
  await settle();
}
const activate = async (path: string): Promise<void> => {
  shell.store.activate(shell.store.tabs.findIndex((tab: { path: string }) => tab.path === path));
  await settleUntil(() => shell.store.active()?.path === path, `应切到 ${path}`);
};
/** 经标签右键菜单改名（真实入口：上下文菜单 → 重命名 → 输入框）。 */
async function renameTab(name: string, value: string): Promise<void> {
  const tab = [...document.querySelectorAll('.tab')].find(node => node.querySelector('.tab-name')?.textContent === name);
  if (!(tab instanceof HTMLElement)) throw new Error(`Missing tab ${name}`);
  tab.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true }));
  clickText('.ctx-menu > div', t('ctx.rename'));
  await vi.waitFor(() => expect(document.querySelector('.dlg-input')).toBeTruthy());
  required(document.querySelector<HTMLInputElement>('.dlg-input')).value = value;
  clickText('.dlg-btn', t('common.ok'));
  await settle();
}

beforeAll(async () => {
  vi.mocked(openFile).mockImplementation(async path => info(path));
  await startShell();
});
beforeEach(() => {
  vi.mocked(csvClose).mockClear();
  csv.views.length = 0;
});
afterAll(() => {
  for (let i = shell.store.tabs.length - 1; i >= 0; i--) shell.store.close(i);
});

describe('脏表格暂存：上限 4，淘汰不丢修改', () => {
  it('第 5 个脏表格入队时淘汰最早的实例并释放其偏移表；切回时修改恢复到重建的视图', async () => {
    const first = await openDirty(CSV(1), 1);
    for (const n of [2, 3, 4, 5]) await openDirty(CSV(n), n);
    expect(first.destroyed, '只暂存了 4 个时不应淘汰').toBe(false);
    expect(closeCalls()).toEqual([]);

    shell.cli([TXT]); // 离开第 5 个脏表格：暂存数到 5，超出上限
    await settleUntil(() => shell.store.active()?.path === TXT, '应切到文本标签');
    expect(first.destroyed, '最早暂存的实例应被淘汰').toBe(true);
    expect(csv.views.filter(view => !view.destroyed && view.dirty).length, '其余 4 个脏表格原样暂存').toBe(4);
    expect(closeCalls()).toEqual([CSV(1)]);

    // 切回被淘汰的标签：重建视图并恢复未保存的修改
    const index = shell.store.tabs.findIndex(tab => tab.path === CSV(1));
    shell.store.activate(index);
    await settleUntil(() => activeCsv(CSV(1)) !== undefined && activeCsv(CSV(1)) !== first, '应重建表格视图');
    const rebuilt = required(activeCsv(CSV(1)));
    expect([rebuilt.dirty, rebuilt.edits]).toEqual([true, [{ recordNo: 1, cells: ['edit-1'] }]]);
    expect(document.querySelector('.tab.active .tab-dot'), '标签上的未保存圆点应回来').not.toBeNull();
  });

  it('关闭表格标签时释放后端偏移表；关闭非表格标签不调用', async () => {
    await openDirty(CSV(11), 11);
    const index = shell.store.tabs.findIndex(tab => tab.path === CSV(11));
    vi.mocked(csvClose).mockClear();
    shell.store.close(index);
    await settle();
    expect(closeCalls()).toEqual([CSV(11)]);
    shell.cli([TXT]);
    await settleUntil(() => shell.store.active()?.path === TXT, '应切到文本标签');
    const textIndex = shell.store.tabs.findIndex(tab => tab.path === TXT);
    vi.mocked(csvClose).mockClear();
    shell.store.close(textIndex);
    await settle();
    expect(closeCalls()).toEqual([]);
  });

  it('带行号打开表格文件：表格形态没有「行」的概念，这次定位当场作废——之后切到源码不突然跳转', async () => {
    shell.editReadyView = true; // 源码面替身立即就绪
    try {
      const path = CSV(21);
      shell.cli([`${path}:50`]);
      await settleUntil(() => shell.store.active()?.path === path && activeCsv(path) !== undefined, '表格视图应就位');
      await settle();
      shell.actions.run('tbcsv.source');
      await settleUntil(() => shell.edit?.filePath === path, '切到源码后编辑面应就位');
      await settle();
      await settle();
      expect(shell.edit.goToLine, '修前：定位请求一直留着，切到源码的瞬间跳到第 50 行').not.toHaveBeenCalled();
    } finally {
      shell.editReadyView = false;
    }
  });

  it('后台暂存的脏表格随改名走：改名后切回，原实例原样恢复，未保存的修改还在', async () => {
    const view = await openDirty(CSV(31), 31);
    await openText(); // 脏表格暂存到后台
    await renameTab('t31.csv', 'renamed31.csv');
    const renamed = 'C:\\renamed31.csv';
    expect(shell.store.tabs.map((tab: { path: string }) => tab.path)).toContain(renamed);
    await activate(renamed);
    await settleUntil(() => activeCsv(renamed) !== undefined, '改名后的表格视图应就位');
    expect(activeCsv(renamed), '修前：暂存实例没跟着改名走，被释放后重建为干净表格').toBe(view);
    expect([view.destroyed, view.dirty, view.edits]).toEqual([false, true, [{ recordNo: 31, cells: ['edit-31'] }]]);
  });

  it('重建的表格接不住被淘汰实例的修改时：修改继续由程序保管并提示，关标签不会被当成已保存；接得住时恢复', async () => {
    const first = await openDirty(CSV(41), 41);
    for (const n of [42, 43, 44, 45]) await openDirty(CSV(n), n);
    await openText(); // 第 5 个脏表格入队：最早暂存的 41 被淘汰，修改由壳层保管
    expect(first.destroyed).toBe(true);
    shell.setSettings({ ...shell.getSettings(), closeAutoSave: true }); // 关标签 = 先保存再关
    csv.rejectRestore = true; // 文件已不可编辑：重建的表格接不住
    try {
      await activate(CSV(41));
      await settleUntil(() => activeCsv(CSV(41)) !== undefined, '重建的表格视图应就位');
      await settle();
      expect(shell.flash.mock.calls.map(call => String(call[0])).join('\n')).toContain(tf('csv.editsHeld', 1));
      shell.actions.run('file.closeTab');
      await settle();
      await settle();
      expect(shell.store.tabs.some((tab: { path: string }) => tab.path === CSV(41)), '修前：视图不脏即被当成已保存，标签静默关闭，修改丢失').toBe(true);
      // 恢复可编辑后：切走再切回，修改回到视图
      csv.rejectRestore = false;
      await activate(CSV(45));
      await activate(CSV(41));
      await settleUntil(() => activeCsv(CSV(41))?.dirty === true, '切回后修改恢复');
      expect(required(activeCsv(CSV(41))).edits).toEqual([{ recordNo: 41, cells: ['edit-41'] }]);
    } finally {
      csv.rejectRestore = false;
      shell.setSettings({ ...shell.getSettings(), closeAutoSave: false });
    }
  });
});
