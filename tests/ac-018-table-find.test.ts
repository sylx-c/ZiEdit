// @vitest-environment jsdom
import { required } from './required';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CsvView, type TableRecordProvider } from '../src/csv-view/table';

const mocks = vi.hoisted(() => ({ fileStat: vi.fn(), csvFind: vi.fn(), csvSavePatch: vi.fn() }));
vi.mock('../src/common/ipc', () => ({ fileStat: mocks.fileStat, csvFind: mocks.csvFind, csvSavePatch: mocks.csvSavePatch, textOpenMemoInvalidate: vi.fn() }));
vi.mock('../src/common/clipboard', () => ({ writeClipboardTextChecked: vi.fn(async () => true) }));

const provider: TableRecordProvider = {
  supportsDelimiter: true, supportsSource: true, firstRowHeader: true,
  records: async (_path, from, to) => ({
    total: 60, delimiter: ',',
    records: Array.from({ length: to - from + 1 }, (_, i) => {
      const no = from + i;
      return { no, cells: no === 1 ? ['h1', 'h2'] : [`r${no}`, no === 50 ? 'target' : 'ordinary'] };
    }),
  }),
};
const views: CsvView[] = [];
afterEach(() => { views.splice(0).forEach(view => { view.destroy(); }); document.body.replaceChildren(); vi.clearAllMocks(); });

describe('CSV full-record find', () => {
  it('searches all records, reveals an off-screen match and highlights its cell', async () => {
    mocks.fileStat.mockResolvedValue({ len: 100, modifiedMs: 1, isDir: false });
    mocks.csvFind.mockResolvedValue({ matches: [{ recordNo: 50, col: 1 }], truncated: false, scanned: 60 });
    const host = document.createElement('div'); document.body.append(host);
    const view = new CsvView(host, 'doc.csv', 'UTF-8', () => {}, undefined, provider);
    views.push(view); await view.mount();
    view.openFindBar('target'); view.findStep(1);
    await vi.waitFor(() => expect(mocks.csvFind).toHaveBeenCalled());
    await vi.waitFor(() => expect(view.selectionRectangle.top).toBe(50));
    expect(mocks.csvFind.mock.calls[0][0]).toBe('doc.csv');
    expect(mocks.csvFind.mock.calls[0][1]).toBe('target');
    expect(host.querySelector('.csv-cell[data-row="50"][data-col="1"]')?.classList.contains('csv-selected')).toBe(true);
  });

  it('passes the current overlay to search and reports bounded results', async () => {
    mocks.fileStat.mockResolvedValue({ len: 100, modifiedMs: 1, isDir: false });
    mocks.csvFind.mockResolvedValue({ matches: [], truncated: true, scanned: 2 });
    const host = document.createElement('div'); document.body.append(host);
    const view = new CsvView(host, 'doc.csv', 'UTF-8', () => {}, undefined, provider);
    views.push(view); await view.mount();
    const cell = required(host.querySelector<HTMLElement>('.csv-cell[data-row="2"][data-col="1"]'));
    cell.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
    const input = required(cell.querySelector('textarea')); input.value = 'overlay';
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    await vi.waitFor(() => expect(view.dirty).toBe(true));
    view.openFindBar('overlay'); view.findStep(1);
    await vi.waitFor(() => expect(mocks.csvFind).toHaveBeenCalled());
    expect(mocks.csvFind.mock.calls[0][3]).toEqual([{ recordNo: 2, cells: ['r2', 'overlay'] }]);
    expect(view.selectionRectangle.top).toBe(1);
  });
});
