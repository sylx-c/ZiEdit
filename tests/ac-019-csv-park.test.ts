// @vitest-environment jsdom
// 脏表格视图的跨标签暂存有上限（4）：超出时最早暂存的实例被淘汰，但它的未保存修改先取走保管，
// 切回时恢复到重建的视图——不丢数据。关闭表格标签时释放后端的记录偏移表（csv_close）。
// 整份文件只启动一次壳层（重复启动会在 document 上累积全局监听）。
import { required } from './required';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { EditorState } from '@codemirror/state';
import type { CsvView } from '../src/csv-view/table';

type TableDouble = {
  path: string; dirty: boolean; destroyed: boolean; onDirtyChange?: () => void;
  edits: Array<{ recordNo: number; cells: string[] }>;
};

const csv = vi.hoisted(() => ({ views: [] as Array<TableDouble>, rejectRestore: false, real: false, current: undefined as CsvView | undefined }));
vi.mock('../src/csv-view/table', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/csv-view/table')>();
  class RealView extends actual.CsvView {
    constructor(...args: ConstructorParameters<typeof actual.CsvView>) {
      super(...args);
      csv.current = this;
    }
  }
  const parked = {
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
  return { ...actual, get CsvView() { return csv.real ? RealView : parked.CsvView; } };
});
// 表格模块经真实模块图加载：先在任何假计时器之前预热模块缓存
await import('../src/csv-view/table');

import { shell, settle, startShell, clickText } from './shell-behavior-harness';
import { csvClose, csvMaterialize, csvRecords, csvSavePatch, openFile, recoveryDiscard, recoverySnapshot, textOpen, textSave } from '../src/common/ipc';
import type { OpenedInfo } from '../src/common/ipc';
import { t, tf } from '../src/common/i18n';

const CSV = (n: number): string => `C:\\t${n}.csv`;
const TXT = 'C:\\a.txt';
const info = (path: string): OpenedInfo =>
  ({ path, len: 10, modifiedMs: 100, route: 'text', language: path.endsWith('.csv') ? 'CSV' : path.endsWith('.tsv') ? 'TSV' : null, readonly: false, binary: false }) as OpenedInfo;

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
  vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
  vi.mocked(openFile).mockImplementation(async path => info(path));
  await startShell();
});
beforeEach(() => {
  vi.mocked(csvClose).mockClear();
  csv.views.length = 0;
});
afterAll(() => {
  for (let i = shell.store.tabs.length - 1; i >= 0; i--) shell.store.close(i);
  vi.useRealTimers();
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

describe('真实表格会话的定时保存和快照', () => {
  const patches = [{ recordNo: 2, cells: ['a', '2'] }];
  const schedule = (autoSaveSec: number, autoSaveTarget: 'sidecar' | 'file') =>
    shell.setSettings({ ...shell.getSettings(), autoSaveSec, autoSaveTarget });
  async function edit(path: string): Promise<CsvView> {
    shell.cli([path]);
    await settleUntil(() => shell.store.active()?.path === path && csv.current?.canEdit === true, '表格应可编辑');
    const view = required(csv.current);
    expect(view.restoreEdits(patches)).toBe(true);
    await settle();
    expect(view.dirty).toBe(true);
    return view;
  }

  async function confirmedSource(path: string, copyFormat?: { encoding: string; bom: string }) {
    const delimiter = path.endsWith('.tsv') ? '\t' : ',';
    const { encoding, bom } = copyFormat ?? { encoding: 'UTF-8', bom: '' };
    const header = copyFormat ? 'v\n列' : 'v';
    const before = `k${delimiter}${copyFormat ? '"v\n列"' : 'v'}\r\na${delimiter}1\r\n`;
    const content = before.replace('1', '2');
    const version = { resolvedParent: 'work', parentId: 'root', name: path.slice(3), fileId: 'id',
      absent: false, len: 10, modifiedMs: 100, contentDigest: 'first', encoding, bom, lineEndings: copyFormat ? 'mixed' : 'CRLF' };
    if (copyFormat) {
      vi.mocked(csvMaterialize).mockImplementation(async (_path, edits, opts) => ({
        content: before.replace('1', required(required(edits[0]).cells[1])), delimiter,
        encoding: opts.encodingName, patchRevision: opts.patchRevision ?? 0,
      }));
    }
    vi.mocked(csvRecords).mockResolvedValueOnce({
      records: [{ no: 1, cells: ['k', header] }, { no: 2, cells: ['a', '1'] }], total: 2,
      delimiter, version, baseText: before,
    });
    await vi.mocked(textOpen).withImplementation(async () => ({
      path, len: 10, encoding: { name: encoding, source: bom ? 'bom' : 'heuristic', verified: true },
      newline: 'crlf', mixed: !!copyFormat, totalLines: copyFormat ? 3 : 2, indexReady: true,
    }), async () => { await edit(path); });
    shell.actions.run('tbcsv.source');
    await settleUntil(() => shell.edit?.filePath === path, '未保存的表格应可切到源码');
    const source = shell.edit;
    expect(source.opts.initialDoc).toBe(content);
    expect(source.opts.startDirty).toBe(true);
    // 用真实的 CM 文档归一化行尾，源码快照只提供 LF，写盘另按主行尾回写。
    const mountState = (state: EditorState) => {
      source.view = { state, scrollDOM: { scrollTop: 0 }, requestMeasure: vi.fn() };
      Object.assign(source, { primaryNewline: 'crlf', getContent: () => state.doc.toString() });
      source.snapshotContent.mockResolvedValue(state.doc.toString());
      source.dirty = true;
      source.opts.onStatus({ dirty: true, line: 1, col: 1 });
    };
    const state = EditorState.create({ doc: source.opts.initialDoc });
    mountState(state);
    vi.mocked(recoverySnapshot).mockClear();
    return { content, version, delimiter, source, state, mountState };
  }

  beforeEach(() => {
    csv.real = true;
    csv.current = undefined;
    schedule(0, 'sidecar');
    vi.mocked(csvRecords).mockImplementation(async path => ({
      records: [{ no: 1, cells: ['k', 'v'] }, { no: 2, cells: ['a', '1'] }],
      total: 2, delimiter: path.endsWith('.tsv') ? '\t' : ',',
    }));
    vi.mocked(csvMaterialize).mockImplementation(async (_path, edits, opts) => {
      const delimiter = opts.delim ?? ',';
      const cells = required(edits.find(edit => edit.recordNo === 2)).cells;
      const content = `k${delimiter}v\r\n${cells.join(delimiter)}\r\n`;
      return { content, delimiter, encoding: opts.encodingName, patchRevision: opts.patchRevision ?? 0 };
    });
    vi.mocked(csvSavePatch).mockClear().mockResolvedValue({ len: 10, modifiedMs: 200 });
    vi.mocked(recoverySnapshot).mockClear().mockResolvedValue({ skipped: false, evicted: 0 });
    vi.mocked(recoveryDiscard).mockClear();
    vi.mocked(textSave).mockClear();
    shell.flash.mockClear();
    shell.alert.mockClear();
  });
  afterEach(() => {
    schedule(0, 'sidecar');
    csv.real = false;
  });

  it('间隔为零时两个目标均停写，重新启用后快照包含停放再恢复的 TSV 最新值', async () => {
    const path = 'C:\\timed.tsv';
    const view = await edit(path);
    await openText();
    await activate(path);
    expect(view.pendingEdits()).toEqual(patches);
    await vi.advanceTimersByTimeAsync(30_000);
    schedule(0, 'file');
    await vi.advanceTimersByTimeAsync(30_000);
    expect(recoverySnapshot).not.toHaveBeenCalled();
    expect(csvSavePatch).not.toHaveBeenCalled();
    schedule(1, 'sidecar');
    await vi.advanceTimersByTimeAsync(3000);
    expect(recoverySnapshot).toHaveBeenCalledWith(path, 'k\tv\r\na\t2\r\n', 100, 10, false,
      { kind: 'table', encoding: 'UTF-8', delimiter: '\t', lineEndings: 'crlf' });
    expect(view.dirty).toBe(true);
    expect(csvSavePatch).not.toHaveBeenCalled();
    expect(textSave).not.toHaveBeenCalled();
  });

  it('开启旁路保护后表格停放即保存完整正文和原件版本，切回仍可编辑', async () => {
    const path = CSV(65);
    const version = { resolvedParent: 'work', parentId: 'root', name: 't65.csv', fileId: 'id',
      absent: false, len: 10, modifiedMs: 100, contentDigest: 'first', encoding: 'UTF-8', bom: '', lineEndings: 'CRLF' };
    vi.mocked(csvRecords).mockResolvedValueOnce({
      records: [{ no: 1, cells: ['k', 'v'] }, { no: 2, cells: ['a', '1'] }], total: 2,
      delimiter: ',', version, baseText: 'k,v\r\na,1\r\n',
    });
    const view = await edit(path);
    schedule(15, 'sidecar');
    await openText();
    expect(recoverySnapshot).toHaveBeenCalledWith(path, 'k,v\r\na,2\r\n', 100, 10, false,
      { kind: 'table', encoding: 'UTF-8', delimiter: ',', lineEndings: 'crlf', baseVersion: version });
    expect(csvSavePatch).not.toHaveBeenCalled();
    expect(textSave).not.toHaveBeenCalled();
    await activate(path);
    expect(view.pendingEdits()).toEqual(patches);
    expect(view.canEdit).toBe(true);
  });

  it('明确直写时只保存已确认的补丁，成功后清除脏标及旧快照', async () => {
    const path = CSV(61);
    const view = await edit(path);
    schedule(1, 'file');
    await vi.advanceTimersByTimeAsync(3000);
    expect(csvSavePatch).toHaveBeenCalledWith(path, patches, expect.objectContaining({ expectedLen: 10, expectedModifiedMs: 100 }));
    expect(view.dirty).toBe(false);
    expect(recoveryDiscard).toHaveBeenCalledWith([path]);
    expect(shell.flash).toHaveBeenCalledWith(t('msg.autoSaved'));
    expect(textSave).not.toHaveBeenCalled();
  });

  it('定时直写不强制确认输入法候选，快照仍能保护上一次确认值', async () => {
    const path = CSV(63);
    const view = await edit(path);
    required(document.querySelector('.csv-row .csv-cell[data-row="2"][data-col="1"]'))
      .dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
    const input = required(document.querySelector<HTMLTextAreaElement>('.csv-cell-editor'));
    input.dispatchEvent(new CompositionEvent('compositionstart'));
    input.value = 'san';
    input.dispatchEvent(new Event('input'));
    schedule(1, 'file');
    await vi.advanceTimersByTimeAsync(3000);
    expect(csvSavePatch).not.toHaveBeenCalled();
    expect(recoverySnapshot).toHaveBeenCalledWith(path, 'k,v\r\na,2\r\n', 100, 10, false, expect.objectContaining({ kind: 'table' }));
    expect(view.session?.pendingCell?.value).toBe('san');
    input.value = '三';
    input.dispatchEvent(new CompositionEvent('compositionend'));
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));
    await vi.advanceTimersByTimeAsync(3000);
    expect(csvSavePatch).toHaveBeenCalledWith(path, [{ recordNo: 2, cells: ['a', '三'] }], expect.anything());
    expect(view.dirty).toBe(false);
  });

  it('在途快照返回前关闭自动保存，旧心跳不再写入', async () => {
    const path = CSV(64);
    const view = await edit(path);
    let finish!: () => void;
    vi.mocked(csvMaterialize).mockImplementationOnce(async (_path, _edits, opts) => {
      await new Promise<void>(resolve => { finish = resolve; });
      return { content: 'k,v\r\na,2\r\n', encoding: 'UTF-8', delimiter: ',', patchRevision: opts.patchRevision ?? 0 };
    });
    schedule(1, 'sidecar');
    await vi.advanceTimersByTimeAsync(3000);
    schedule(0, 'sidecar');
    finish();
    await settle();
    expect(recoverySnapshot).not.toHaveBeenCalled();
    expect(view.dirty).toBe(true);
  });

  it('外部冲突时保留修改和前次可用快照，不报自动保存成功', async () => {
    const path = CSV(62);
    const view = await edit(path);
    schedule(1, 'sidecar');
    await vi.advanceTimersByTimeAsync(3000);
    expect(recoverySnapshot).toHaveBeenCalledWith(path, 'k,v\r\na,2\r\n', 100, 10, false, expect.objectContaining({ kind: 'table' }));
    vi.mocked(csvSavePatch).mockRejectedValueOnce(new Error('EXTERNAL_CHANGED'));
    schedule(1, 'file');
    await vi.advanceTimersByTimeAsync(3000);
    expect(csvSavePatch).toHaveBeenCalledTimes(1);
    expect(view.pendingEdits()).toEqual(patches);
    expect(view.dirty).toBe(true);
    expect(shell.alert).toHaveBeenCalled();
    expect(shell.flash).not.toHaveBeenCalledWith(t('msg.autoSaved'));
    expect(recoveryDiscard).not.toHaveBeenCalledWith([path]);
    expect(textSave).not.toHaveBeenCalled();
  });

  it.each([['定时', CSV(66)], ['切走', 'C:\\t67.tsv']])('表格转源码后未改正文，%s快照保留行尾、格式和原件版本', async (reason, path) => {
    const { content, delimiter, version } = await confirmedSource(path);
    schedule(1, 'sidecar');
    if (reason === '定时') await vi.advanceTimersByTimeAsync(3000);
    else await openText();
    await settle();
    expect(vi.mocked(recoverySnapshot).mock.calls.filter(([key]) => key === path).at(-1)).toEqual([
      path, content, 100, 10, false,
      { kind: 'table', encoding: 'UTF-8', delimiter, lineEndings: 'crlf', baseVersion: version },
    ]);
    expect(csvSavePatch).not.toHaveBeenCalled();
    expect(textSave).not.toHaveBeenCalled();
  });

  it('源码未改且表格取值失败时保留已写入的快照，恢复后重试', async () => {
    const path = CSV(71);
    const { source } = await confirmedSource(path);
    schedule(1, 'sidecar');
    await vi.advanceTimersByTimeAsync(3000);
    const previous = required(vi.mocked(recoverySnapshot).mock.calls.at(-1));
    expect(previous[5]?.kind).toBe('table');
    vi.mocked(csvMaterialize).mockRejectedValueOnce(new Error('CSV_EDIT_DISABLED'));
    await vi.advanceTimersByTimeAsync(1500);
    expect(recoverySnapshot).toHaveBeenCalledTimes(1);
    expect(recoveryDiscard).not.toHaveBeenCalledWith([path]);
    expect(source.snapshotContent).not.toHaveBeenCalled();
    expect(shell.flash).toHaveBeenCalledWith(tf('snapshot.failed', t('backend.csvEditDisabled')));
    await vi.advanceTimersByTimeAsync(3000);
    expect(vi.mocked(recoverySnapshot).mock.calls).toEqual([previous, previous]);
  });

  it.each(['sidecar', 'file'] as const)('表格转源码后未改正文，间隔为零时切签不触发 %s 写入', async target => {
    await confirmedSource(CSV(target === 'sidecar' ? 69 : 70));
    schedule(0, target);
    await openText();
    expect(recoverySnapshot).not.toHaveBeenCalled();
    expect(csvSavePatch).not.toHaveBeenCalled();
    expect(textSave).not.toHaveBeenCalled();
  });

  it('实际修改源码后仍取最新 LF 文本快照，回到表格按原主行尾传入正文', async () => {
    const path = CSV(68);
    const { state, source, mountState } = await confirmedSource(path);
    const changed = state.update({ changes: { from: 6, to: 7, insert: '3' } });
    source.opts.onDocChange?.(changed);
    mountState(changed.state);
    schedule(1, 'sidecar');
    await vi.advanceTimersByTimeAsync(3000);
    const expected = [path, 'k,v\na,3\n', 100, 10, false];
    expect(vi.mocked(recoverySnapshot).mock.calls.at(-1)).toEqual(expected);
    vi.mocked(recoverySnapshot).mockClear();
    vi.mocked(csvRecords).mockClear();
    shell.actions.run('tbcsv.table');
    await settleUntil(() => vi.mocked(csvRecords).mock.calls.some(([key]) => key === path), '应按源码重建表格');
    expect(vi.mocked(recoverySnapshot).mock.calls.at(-1)).toEqual(expected);
    expect(vi.mocked(csvRecords).mock.calls.find(([key]) => key === path)?.[5]).toBe('k,v\r\na,3\r\n');
    expect(csvSavePatch).not.toHaveBeenCalled();
    expect(textSave).not.toHaveBeenCalled();
  });

  it.each([
    [CSV(72), 'UTF-16LE', 'UTF-16LE', false],
    ['C:\\t73.tsv', 'GBK', '', false],
    [CSV(74), 'UTF-16LE', 'UTF-16LE', true],
    ['C:\\t75.tsv', 'GBK', '', true],
  ] as const)('源码另存 %s 保持 %s 和 BOM「%s」，已修改源码 %s', async (path, encoding, bom, edited) => {
    const { state, source, mountState, content } = await confirmedSource(path, { encoding, bom });
    expect(source.opts.encoding).toBe(encoding);
    if (edited) {
      const at = state.doc.toString().lastIndexOf('2');
      const changed = state.update({ changes: { from: at, to: at + 1, insert: '3' } });
      source.opts.onDocChange?.(changed);
      mountState(changed.state);
    }
    shell.saveDialog.mockResolvedValueOnce(path);
    expect(shell.actions.run('file.saveAs')).toBe(true);
    await settleUntil(() => shell.flash.mock.calls.some(([message]) => message === t('backend.sameFile')), '另存应拒绝原件路径');
    expect(textSave).not.toHaveBeenCalled();
    vi.mocked(csvMaterialize).mockClear();
    const target = path.replace('.', '-copy.');
    shell.saveDialog.mockResolvedValueOnce(target);
    expect(shell.actions.run('file.saveAs')).toBe(true);
    await settleUntil(() => vi.mocked(textSave).mock.calls.length > 0, '应写入副本');
    const expected = edited ? content.replace('2', '3').replace(/\r?\n/g, '\r\n') : content;
    expect(textSave).toHaveBeenCalledWith(target, expected, encoding, undefined, expect.anything(), path, bom);
    expect(csvMaterialize).toHaveBeenCalledTimes(edited ? 0 : 1);
    expect(csvSavePatch).not.toHaveBeenCalled();
    expect(shell.store.active()?.path).toBe(path);
    expect(source.dirty).toBe(true);
    expect(document.querySelector('.tab-dot')).not.toBeNull();
  });
});
