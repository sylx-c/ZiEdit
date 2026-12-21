// @vitest-environment jsdom
import { required } from './required';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CsvView, CSV_COPY_CHUNK, CSV_COPY_LIMIT, CSV_NOTICE_MS, type TableRecordProvider } from '../src/csv-view/table';
import { CSV_EDIT_LIMIT, CsvEditSession } from '../src/csv-view/edit-session';
import { t, tf } from '../src/common/i18n';

const mocks = vi.hoisted(() => ({ fileStat: vi.fn(), csvFind: vi.fn(), csvSavePatch: vi.fn(), invalidate: vi.fn(), copy: vi.fn() }));
vi.mock('../src/common/ipc', () => ({ fileStat: mocks.fileStat, csvFind: mocks.csvFind, csvSavePatch: mocks.csvSavePatch, textOpenMemoInvalidate: mocks.invalidate }));
vi.mock('../src/common/clipboard', () => ({ writeClipboardTextChecked: mocks.copy }));

function provider(): TableRecordProvider {
  return {
    supportsDelimiter: true, supportsSource: true, firstRowHeader: true,
    records: async (_path, from, to) => ({
      total: 60, delimiter: ',',
      records: Array.from({ length: Math.max(0, to - from + 1) }, (_, index) => {
        const no = from + index;
        return { no, cells: no === 1 ? ['name', 'value'] : [`row${no}`, no === 50 ? 'needle' : String(no)] };
      }),
    }),
  };
}
const mounted: CsvView[] = [];
afterEach(() => { mounted.splice(0).forEach(view => { view.destroy(); }); document.body.replaceChildren(); vi.clearAllMocks(); vi.useRealTimers(); });
function create(size = 100, records = provider()): { host: HTMLElement; view: CsvView } {
  mocks.fileStat.mockResolvedValue({ len: size, modifiedMs: 100, isDir: false });
  const host = document.createElement('div'); document.body.append(host);
  const view = new CsvView(host, 'doc.csv', 'UTF-8', () => {}, undefined, records);
  mounted.push(view);
  return { host, view };
}
async function mount(size = 100, records = provider()) {
  const { view } = create(size, records);
  await view.mount(); return view;
}
const cellOf = (row: number, col: number) => required(document.querySelector<HTMLElement>(`.csv-cell[data-row="${row}"][data-col="${col}"]`));
const editorOf = (row: number, col: number) => document.querySelector<HTMLTextAreaElement>(`.csv-cell[data-row="${row}"][data-col="${col}"] textarea`);
/** 双击进入编辑并输入文字，返回编辑框 */
function editCell(row: number, col: number, value: string): HTMLTextAreaElement {
  const cell = cellOf(row, col);
  cell.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
  const input = required(cell.querySelector('textarea'));
  input.value = value;
  return input;
}
const pressEnter = (input: HTMLTextAreaElement) => input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));

describe('CSV selection and editing', () => {
  it('supports rectangular selection, complete field preview and TSV copying', async () => {
    const view = await mount();
    view.selectCell(2, 0); view.selectCell(3, 1, true);
    expect(view.selectionRectangle).toEqual({ top: 2, bottom: 3, left: 0, right: 1 });
    expect(view.selectionText).toBe('row2\t2\nrow3\t3');
    const cell = required(document.querySelector<HTMLElement>('.csv-cell[data-row="2"][data-col="0"]'));
    expect(cell.title).toBe('row2');
    mocks.copy.mockResolvedValue(true);
    await view.copySelection('selection');
    expect(mocks.copy).toHaveBeenCalledWith('row2\t2\nrow3\t3');
  });

  it('drags across cells without collapsing the rectangle on pointerup/click', async () => {
    const view = await mount();
    const first = required(document.querySelector<HTMLElement>('.csv-cell[data-row="2"][data-col="0"]'));
    const last = required(document.querySelector<HTMLElement>('.csv-cell[data-row="3"][data-col="1"]'));
    first.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, button: 0, buttons: 1 }));
    last.dispatchEvent(new MouseEvent('pointermove', { bubbles: true, buttons: 1 }));
    last.dispatchEvent(new MouseEvent('pointerup', { bubbles: true, button: 0 }));
    last.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    expect(view.selectionText).toBe('row2\t2\nrow3\t3');
  });

  it('edits one cell with one undo, preserves multiline values, and saves only patches', async () => {
    const view = await mount();
    const cell = required(document.querySelector<HTMLElement>('.csv-cell[data-row="2"][data-col="1"]'));
    cell.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
    const input = required(cell.querySelector('textarea'));
    input.value = 'quoted "value"\nnext'; input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    await vi.waitFor(() => expect(view.dirty).toBe(true));
    expect(view.patches).toEqual([{ recordNo: 2, cells: ['row2', 'quoted "value"\nnext'] }]);
    view.undo(); expect(view.dirty).toBe(false);
    await vi.waitFor(() => expect(document.querySelector('.csv-cell[data-row="2"][data-col="1"] textarea')).toBeNull());
    const currentCell = required(document.querySelector<HTMLElement>('.csv-cell[data-row="2"][data-col="1"]'));
    currentCell.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
    const again = required(currentCell.querySelector('textarea'));
    again.value = 'saved'; again.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    await vi.waitFor(() => expect(view.dirty).toBe(true));
    mocks.csvSavePatch.mockResolvedValue({ len: 120, modifiedMs: 200 });
    await view.save(3);
    expect(mocks.csvSavePatch).toHaveBeenCalledWith('doc.csv', [{ recordNo: 2, cells: ['row2', 'saved'] }], {
      encodingName: 'UTF-8', expectedLen: 100, expectedModifiedMs: 100, delim: ',', backupKeep: 3, patchRevision: 3,
    });
    expect(view.dirty).toBe(false);
    expect(view.loadedDiskBaseline).toEqual({ len: 120, modifiedMs: 200 });
  });

  it('honours a changing workbench lock without losing confirmed edits', async () => {
    const view = await mount(CSV_EDIT_LIMIT);
    let locked = false;
    view.isLocked = () => locked;
    pressEnter(editCell(2, 1, 'before lock'));
    await vi.waitFor(() => expect(editorOf(2, 1)).toBeNull());
    locked = true;
    expect(view.canEdit).toBe(false);
    cellOf(3, 1).dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
    expect(editorOf(3, 1)).toBeNull();
    view.undo();
    await expect(view.save()).rejects.toThrow('CSV_EDIT_DISABLED');
    expect(mocks.csvSavePatch).not.toHaveBeenCalled();
    expect(view.patches).toEqual([{ recordNo: 2, cells: ['row2', 'before lock'] }]);
    locked = false;
    expect(view.canEdit).toBe(true);
    view.undo();
    expect(view.dirty).toBe(false);
  });

  it('keeps dirty content and baseline after a failed save', async () => {
    const view = await mount();
    const cell = required(document.querySelector<HTMLElement>('.csv-cell[data-row="2"][data-col="0"]'));
    cell.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
    const input = required(cell.querySelector('textarea')); input.value = 'changed';
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    await vi.waitFor(() => expect(view.dirty).toBe(true));
    mocks.csvSavePatch.mockRejectedValue(new Error('EXTERNAL_CHANGED'));
    await expect(view.save()).rejects.toThrow('EXTERNAL_CHANGED');
    expect(view.dirty).toBe(true);
    expect(view.loadedDiskBaseline).toEqual({ len: 100, modifiedMs: 100 });
  });

  it('enables exactly 10MiB and disables 10MiB+1; XLSX has no editing path', async () => {
    expect((await mount(CSV_EDIT_LIMIT)).canEdit).toBe(true);
    expect((await mount(CSV_EDIT_LIMIT + 1)).canEdit).toBe(false);
    const host = document.createElement('div'); document.body.append(host);
    const xlsx = new CsvView(host, 'book.xlsx', '', () => {}, undefined, {
      supportsDelimiter: false, supportsSource: false, firstRowHeader: false,
      records: async () => ({ total: 1, delimiter: '', records: [{ no: 1, cells: ['a'] }] }),
    });
    mounted.push(xlsx); await xlsx.mount(); expect(xlsx.canEdit).toBe(false);
  });
});

describe('CSV selection copy across unloaded records', () => {
  it('loads the records a selection reaches outside the cache before copying, and never copies them as blanks', async () => {
    const read = vi.fn(provider().records);
    const view = await mount(100, { ...provider(), records: read });
    view.selectCell(39, 0); view.selectCell(45, 1, true); // 41–45 不在首批 40 条里
    // 同步 getter 读不全就是 null，不拿空串冒充真实内容
    expect(view.selectionText).toBeNull();
    mocks.copy.mockResolvedValue(true);
    await expect(view.copySelection('selection')).resolves.toBe(true);
    expect(read).toHaveBeenCalledWith('doc.csv', 41, 45, ',', 'UTF-8');
    expect(mocks.copy).toHaveBeenCalledExactlyOnceWith([39, 40, 41, 42, 43, 44, 45].map(no => `row${no}\t${no}`).join('\n'));
    // 补读的记录只供本次复制、不进缓存：否则一次大复制会把可见窗口挤出 8MiB 缓存
    expect(view.selectionText).toBeNull();
  });

  it('reads a large selection in bounded chunks and continues past a provider window that only returns a prefix', async () => {
    // 后端单窗口有记录数 / 字节上限：这里每次只回前 300 条
    const read = vi.fn(async (_path: string, from: number, to: number) => ({
      total: 3000, delimiter: ',',
      records: Array.from({ length: Math.min(300, to - from + 1) }, (_, index) => ({ no: from + index, cells: [`r${from + index}`, `v${from + index}`] })),
    }));
    const view = await mount(100, { ...provider(), records: read });
    view.selectCell(2, 0); view.selectCell(3000, 1, true);
    mocks.copy.mockResolvedValue(true);
    await view.copySelection('selection');
    const windows = read.mock.calls.filter(([, from] ) => from > 1);
    expect(windows.length).toBeGreaterThan(1);
    for (const [, from, to] of windows) expect(to - from + 1).toBeLessThanOrEqual(CSV_COPY_CHUNK);
    const lines = (mocks.copy.mock.calls[0][0] as string).split('\n');
    expect(lines).toHaveLength(2999);
    expect(lines.every((line, index) => line === `r${index + 2}\tv${index + 2}`)).toBe(true);
  });

  it('loads the record for single-cell and whole-row copies of an unloaded row too', async () => {
    const read = vi.fn(provider().records);
    const view = await mount(100, { ...provider(), records: read });
    view.selectCell(45, 1);
    mocks.copy.mockResolvedValue(true);
    await view.copySelection('cell');
    expect(mocks.copy).toHaveBeenLastCalledWith('45');
    await view.copySelection('row');
    expect(mocks.copy).toHaveBeenLastCalledWith('row45\t45');
    // 矩形里的其它行缺记录，不影响只读当前格的单格复制
    read.mockClear();
    view.selectCell(39, 0); view.selectCell(45, 1, true);
    await view.copySelection('cell');
    expect(read).toHaveBeenCalledExactlyOnceWith('doc.csv', 45, 45, ',', 'UTF-8');
    expect(mocks.copy).toHaveBeenLastCalledWith('45');
  });

  it('refuses to copy, and says so in the info bar, when a record in the selection cannot be read', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const base = provider();
    const read = vi.fn(async (path: string, from: number, to: number, delim: string, encoding: string) => {
      if (from >= 41) throw new Error('EACCES');
      return base.records(path, from, to, delim, encoding);
    });
    const view = await mount(100, { ...base, records: read });
    const info = required(document.querySelector<HTMLElement>('.csv-bar span'));
    const before = info.textContent;
    view.selectCell(40, 0); view.selectCell(42, 1, true);
    await expect(view.copySelection('selection')).resolves.toBe(false);
    expect(mocks.copy).not.toHaveBeenCalled();
    expect(info.textContent).toBe(tf('err.readFail', 'EACCES')); // 错误说明取消息本身，不再带 JS 的「Error: 」前缀
    // 一次性提示：数秒后恢复原来的分隔符信息
    await vi.advanceTimersByTimeAsync(CSV_NOTICE_MS);
    expect(info.textContent).toBe(before);
  });

  it('refuses to copy when the selection exceeds the copy limit instead of freezing the view', async () => {
    const huge = 'x'.repeat(CSV_COPY_LIMIT + 1);
    const read = vi.fn(async (_path: string, from: number, to: number) => ({
      total: 60, delimiter: ',',
      records: Array.from({ length: to - from + 1 }, (_, index) => {
        const no = from + index;
        return { no, cells: no === 1 ? ['name', 'value'] : [no === 41 ? huge : `row${no}`, String(no)] };
      }),
    }));
    const view = await mount(100, { ...provider(), records: read });
    view.selectCell(40, 0); view.selectCell(41, 1, true);
    await expect(view.copySelection('selection')).resolves.toBe(false);
    expect(mocks.copy).not.toHaveBeenCalled();
    expect(required(document.querySelector<HTMLElement>('.csv-bar span')).textContent).toBe(t('action.tooLarge'));
  });
});

describe('CSV record reads', () => {
  it('renders and copies cells without copying the whole record array per cell', async () => {
    const iterate = vi.fn(Array.prototype[Symbol.iterator]);
    const counted = (): TableRecordProvider => ({
      supportsDelimiter: true, supportsSource: true, firstRowHeader: true,
      records: async (_path, from, to) => ({
        total: 60, delimiter: ',',
        records: Array.from({ length: to - from + 1 }, (_, index) => {
          const no = from + index;
          const cells = no === 1 ? ['name', 'value'] : [`row${no}`, String(no)];
          if (no !== 1) Object.defineProperty(cells, Symbol.iterator, { value: iterate });
          return { no, cells };
        }),
      }),
    });
    const view = await mount(100, counted());
    view.selectCell(2, 0); view.selectCell(2, 1, true);
    expect(view.selectionText).toBe('row2\t2');
    mocks.copy.mockResolvedValue(true);
    await view.copySelection('row');
    await view.copySelection('selection');
    // 宽表每帧数万格：逐格复制整条记录是 O(行×列²)，读值必须直接取原数组
    expect(iterate).not.toHaveBeenCalled();
  });
});

describe('CSV edit base record', () => {
  it('uses unsaved source on first mount and on later reads, keeping it dirty after undo', async () => {
    const text = 'name,value\r\n001,"源码\n值"\r\n';
    const records = vi.fn<TableRecordProvider['records']>(async (_path, _from, _to, _delim, _encoding, baseText) => ({
      total: 2, delimiter: ',',
      records: [{ no: 1, cells: ['name', 'value'] }, { no: 2, cells: ['001', baseText === text ? '源码\n值' : '磁盘'] }],
    }));
    const { view, host } = create(100, { ...provider(), records });
    await view.mount(undefined, { text, baseline: { len: 10, modifiedMs: 1 } });
    expect(mocks.fileStat).not.toHaveBeenCalled();
    expect(cellOf(2, 1).textContent).toBe('源码\n值');
    pressEnter(editCell(2, 1, '新值'));
    view.undo();
    expect(view.patches).toEqual([]);
    expect(view.dirty).toBe(true);
    view.destroy();
    host.remove();
    const remounted = create(100, { ...provider(), records });
    await remounted.view.mount(required(view.session));
    expect(records).toHaveBeenLastCalledWith('doc.csv', 1, 40, ',', 'UTF-8', text, undefined);
    expect(cellOf(2, 1).textContent).toBe('源码\n值');
  });

  it('reuses the frozen bytes after a disk change without marking the original read dirty', async () => {
    const version = {
      resolvedParent: 'folder', parentId: 'p', name: 'doc.csv', fileId: 'id', absent: false,
      len: 10, modifiedMs: 1, contentDigest: 'old', encoding: 'UTF-8', bom: '', lineEndings: 'lf',
    };
    const text = 'a,b\n001,1\n';
    const batch = { delimiter: ',', total: 2, records: [{ no: 1, cells: ['a', 'b'] }, { no: 2, cells: ['001', '1'] }] };
    const records = vi.fn<TableRecordProvider['records']>()
      .mockResolvedValueOnce({ ...batch, version, baseText: text })
      .mockRejectedValueOnce(new Error('EXTERNAL_CHANGED'))
      .mockResolvedValueOnce(batch);
    const first = create(100, { ...provider(), records });
    await first.view.mount();
    expect(first.view.dirty).toBe(false);
    expect(first.view.loadedDiskBaseline).toEqual({ len: 10, modifiedMs: 1, version });
    expect(mocks.fileStat).not.toHaveBeenCalled();
    first.view.destroy();
    first.host.remove();
    const next = create(100, { ...provider(), records });
    await next.view.mount(required(first.view.session));
    expect(records).toHaveBeenNthCalledWith(2, 'doc.csv', 1, 40, ',', 'UTF-8', undefined, version);
    expect(records).toHaveBeenNthCalledWith(3, 'doc.csv', 1, 40, ',', 'UTF-8', text, version);
    expect(cellOf(2, 0).textContent).toBe('001');
    expect(next.view.dirty).toBe(false);
  });

  it.each(['grid', 'session'])('preserves the new sibling column when editing after a save through the %s', async actor => {
    const view = await mount();
    view.selectCell(2, 1);
    pressEnter(editCell(2, 1, '已保存'));
    expect(editorOf(2, 1)).toBeNull();
    mocks.csvSavePatch.mockResolvedValueOnce({ len: 120, modifiedMs: 200 });
    if (actor === 'session') await required(view.session).save();
    else await view.save();
    pressEnter(editCell(2, 0, '修改首列'));
    expect(view.patches).toEqual([{ recordNo: 2, cells: ['修改首列', '已保存'] }]);
    view.undo();
    expect(cellOf(2, 1).textContent).toBe('已保存');
  });

  it('keeps every column in the patch after the edited row has been evicted from the cache', async () => {
    // 8MiB LRU：13–17 行与远处窗口撑满缓存，滚动后最早进入的第 2 行被淘汰
    const big: TableRecordProvider = {
      supportsDelimiter: true, supportsSource: true, firstRowHeader: true,
      records: async (_path, from, to) => ({
        total: 200, delimiter: ',',
        records: Array.from({ length: to - from + 1 }, (_, index) => {
          const no = from + index;
          const first = no >= 13 && no <= 17 ? 'x'.repeat(750_000) : no >= 98 ? 'y'.repeat(200_000) : `row${no}`;
          return { no, cells: no === 1 ? ['name', 'value'] : [first, String(no)] };
        }),
      }),
    };
    const view = await mount(100, big);
    const input = editCell(2, 0, 'changed');
    view.revealRecord(100); // 编辑框开着时滚到远处
    await vi.waitFor(() => expect(cellOf(98, 0)).not.toBeNull());
    pressEnter(input);
    // 修前：提交时才去缓存取基准，已被淘汰 → 补丁只剩 ['changed']，保存后第 2 列丢失
    await vi.waitFor(() => expect(view.patches).toEqual([{ recordNo: 2, cells: ['changed', '2'] }]));
  });

  it('refuses to build a patch when the original record is unavailable, so no column can be lost', () => {
    const session = new CsvEditSession('doc.csv', 'UTF-8', ',', { len: 10, modifiedMs: 1 }, true);
    expect(session.edit(7, [], 2, 'x')).toBe(false);
    expect(session.dirty).toBe(false);
    // 未保存修改里的记录自带整条值，不需要基准
    expect(session.edit(7, ['a', 'b', 'c'], 2, 'x')).toBe(true);
    expect(session.edit(7, [], 0, 'z')).toBe(true);
    expect(session.patches).toEqual([{ recordNo: 7, cells: ['z', 'b', 'x'] }]);
  });
});

describe('CSV save with an open cell editor', () => {
  it('commits the cell being edited before saving, so the saved patches include it', async () => {
    const view = await mount();
    editCell(2, 1, 'typed'); // 焦点还在编辑框里就按 Ctrl+S
    mocks.csvSavePatch.mockResolvedValue({ len: 120, modifiedMs: 200 });
    await view.save(3);
    expect(mocks.csvSavePatch).toHaveBeenCalledExactlyOnceWith('doc.csv', [{ recordNo: 2, cells: ['row2', 'typed'] }], {
      encodingName: 'UTF-8', expectedLen: 100, expectedModifiedMs: 100, delim: ',', backupKeep: 3, patchRevision: 1,
    });
    expect(view.dirty).toBe(false);
    expect(editorOf(2, 1)).toBeNull();
  });

  it('blocks an explicit save while composing and keeps every confirmed patch', async () => {
    const view = await mount();
    pressEnter(editCell(3, 0, 'other'));
    await vi.waitFor(() => expect(view.dirty).toBe(true));
    const input = editCell(2, 1, 'ni');
    input.dispatchEvent(new Event('compositionstart', { bubbles: true }));
    mocks.csvSavePatch.mockResolvedValue({ len: 120, modifiedMs: 200 });
    await expect(view.save()).rejects.toThrow('CSV_PENDING_INPUT');
    expect(mocks.csvSavePatch).not.toHaveBeenCalled();
    expect(view.commitPendingEdit()).toBe(false);
    expect(view.session?.pendingInput).toBe(true);
    expect(view.patches).toEqual([{ recordNo: 3, cells: ['other', '3'] }]);
    expect(view.dirty).toBe(true);
    expect(editorOf(2, 1)).toBe(input); // 编辑框与输入原样保留
    // 组合结束、回车确认后重试，前后两处一起保存。
    input.value = '你好';
    input.dispatchEvent(new Event('compositionend', { bubbles: true }));
    pressEnter(input);
    const confirmed = [{ recordNo: 3, cells: ['other', '3'] }, { recordNo: 2, cells: ['row2', '你好'] }];
    expect(view.patches).toEqual(confirmed);
    expect(view.dirty).toBe(true);
    expect(view.session?.pendingInput).toBe(false);
    await view.save();
    expect(mocks.csvSavePatch).toHaveBeenCalledExactlyOnceWith('doc.csv', confirmed, expect.anything());
    expect(view.dirty).toBe(false);
  });

  it('does not drop an Enter pressed while a save is in flight: the cell turns dirty again once the save settles', async () => {
    const view = await mount();
    pressEnter(editCell(3, 0, 'other'));
    await vi.waitFor(() => expect(view.dirty).toBe(true));
    let finish!: (stat: { len: number; modifiedMs: number }) => void;
    mocks.csvSavePatch.mockReturnValue(new Promise(resolve => { finish = resolve; }));
    const saving = view.save();
    await vi.waitFor(() => expect(mocks.csvSavePatch).toHaveBeenCalledTimes(1));
    const input = editCell(2, 1, 'zhong');
    input.dispatchEvent(new Event('compositionstart', { bubbles: true }));
    input.value = '中文';
    input.dispatchEvent(new Event('compositionend', { bubbles: true }));
    pressEnter(input); // 保存仍在途
    expect(view.patches).toEqual([{ recordNo: 3, cells: ['other', '3'] }]); // 尚未进补丁
    expect(editorOf(2, 1)).toBe(input); // 修前：提交被拒后编辑框照收，输入静默丢弃
    finish({ len: 120, modifiedMs: 200 });
    await saving;
    expect(view.patches).toEqual([{ recordNo: 2, cells: ['row2', '中文'] }]); // 保存一结束就补上
    expect(view.dirty).toBe(true);
    expect(editorOf(2, 1)).toBeNull();
  });

  it('does not close a cell the user is still typing in just because a save finishes', async () => {
    const view = await mount();
    pressEnter(editCell(3, 0, 'other'));
    await vi.waitFor(() => expect(view.dirty).toBe(true));
    let finish!: (stat: { len: number; modifiedMs: number }) => void;
    mocks.csvSavePatch.mockReturnValue(new Promise(resolve => { finish = resolve; }));
    const saving = view.save();
    await vi.waitFor(() => expect(mocks.csvSavePatch).toHaveBeenCalledTimes(1));
    const input = editCell(2, 1, 'ni');
    input.dispatchEvent(new Event('compositionstart'));
    input.value = '你好';
    input.dispatchEvent(new Event('compositionend')); // 组合结束但还在输入：没按回车、没失焦
    finish({ len: 120, modifiedMs: 200 });
    await saving;
    // 编辑框原样保留：这一格是尚未提交的输入，不是保存遗漏
    expect(editorOf(2, 1)).toBe(input);
    expect(view.dirty).toBe(false);
    expect(view.patches).toEqual([]);
  });
});

describe('CSV cell editor blurred during IME composition', () => {
  it('waits for the composition to end before committing, instead of saving half-formed text', async () => {
    const view = await mount();
    const input = editCell(2, 1, 'ni');
    input.dispatchEvent(new Event('compositionstart'));
    input.blur(); // 部分浏览器失焦先于组合结束到达
    expect(view.patches).toEqual([]); // 半截拼音没有进未保存修改
    input.value = '你好';
    input.dispatchEvent(new Event('compositionend'));
    expect(view.patches).toEqual([{ recordNo: 2, cells: ['row2', '你好'] }]);
    expect(editorOf(2, 1)).toBeNull();
  });

  it('does not guess a Chinese value from a blur timer, even if compositionend is delayed', async () => {
    vi.useFakeTimers();
    const view = await mount();
    const input = editCell(2, 1, 'ni');
    input.dispatchEvent(new Event('compositionstart'));
    input.blur();
    await vi.advanceTimersByTimeAsync(1000);
    expect(view.patches).toEqual([]);
    expect(editorOf(2, 1)).toBe(input);
    expect(view.commitPendingEdit()).toBe(false);
    input.value = '你好';
    input.dispatchEvent(new Event('compositionend'));
    expect(view.commitPendingEdit()).toBe(true);
    expect(view.patches).toEqual([{ recordNo: 2, cells: ['row2', '你好'] }]);
    expect(editorOf(2, 1)).toBeNull();
  });

  it('keeps a missing compositionend recoverable by an explicit cancellation', async () => {
    const view = await mount();
    const input = editCell(2, 1, 'ni');
    input.dispatchEvent(new Event('compositionstart'));
    input.blur();
    expect(view.commitPendingEdit()).toBe(false);
    input.focus();
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(view.commitPendingEdit()).toBe(true);
    expect(editorOf(2, 1)).toBeNull();
    expect(view.patches).toEqual([]);
  });
});

describe('CSV view detached from the document and put back (parked tab)', () => {
  it('restores unconfirmed IME text across grid disposal without accepting it', async () => {
    const first = create();
    await first.view.mount();
    const input = editCell(2, 1, 'zhong');
    input.dispatchEvent(new Event('compositionstart'));
    first.view.destroy();
    first.host.remove();
    const next = create();
    await next.view.mount(required(first.view.session));
    const restored = required(editorOf(2, 1));
    expect(restored.value).toBe('zhong');
    expect(next.view.commitPendingEdit()).toBe(false);
    expect(next.view.patches).toEqual([]);
    restored.value = '中';
    restored.dispatchEvent(new Event('compositionend'));
    pressEnter(restored);
    expect(next.view.patches).toEqual([{ recordNo: 2, cells: ['row2', '中'] }]);
  });

  it('rebuilds from the same edit session and keeps undo after disposing the old grid', async () => {
    const first = create();
    await first.view.mount();
    pressEnter(editCell(2, 1, '确认'));
    const session = required(first.view.session);
    first.view.destroy();
    first.host.remove();
    const next = create();
    await next.view.mount(session);
    expect(next.view.session).toBe(session);
    expect(cellOf(2, 1).textContent).toBe('确认');
    next.view.undo();
    expect(cellOf(2, 1).textContent).toBe('2');
    expect(next.view.dirty).toBe(false);
  });

  it('keeps the open editor and keeps copy working after the host is removed and re-attached', async () => {
    const { host, view } = create();
    await view.mount();
    const input = editCell(2, 1, 'typed');
    host.remove(); // 壳层暂存脏表格：包装层整块摘出文档，视图实例保留
    document.body.append(host); // 切回时原样放回
    pressEnter(input);
    await vi.waitFor(() => expect(view.patches).toEqual([{ recordNo: 2, cells: ['row2', 'typed'] }]));
    view.selectCell(39, 0); view.selectCell(45, 1, true);
    mocks.copy.mockResolvedValue(true);
    await expect(view.copySelection('selection')).resolves.toBe(true);
    expect(mocks.copy).toHaveBeenCalledExactlyOnceWith([39, 40, 41, 42, 43, 44, 45].map(no => `row${no}\t${no}`).join('\n'));
  });
});
