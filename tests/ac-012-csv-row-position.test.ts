// @vitest-environment jsdom
import { expect, it, vi } from 'vitest';
import { CSV_ROW_HEIGHT, CsvView, type TableRecordProvider } from '../src/csv-view/table';
import { overlayDialog } from '../src/shell/dialogs';
import { required } from './required';

const mocks = vi.hoisted(() => ({
  fileStat: vi.fn(),
  csvProject: vi.fn(),
  csvProjectPage: vi.fn(),
}));

vi.mock('../src/common/ipc', () => ({
  fileStat: mocks.fileStat,
  csvProject: mocks.csvProject,
  csvProjectPage: mocks.csvProjectPage,
}));

it.each([true, false])('行按窗口内偏移定位，滚动复用时重设 top 并保持 ARIA 语义（firstRowHeader=%s）', async firstRowHeader => {
  mocks.fileStat.mockResolvedValue({ len: 256, modifiedMs: 100 });
  const records = Array.from({ length: 20 }, (_, i) => ({ no: i + 1, cells: [`row-${i + 1}`] }));
  const provider: TableRecordProvider = {
    supportsDelimiter: true,
    supportsSource: true,
    firstRowHeader,
    records: async (_path, from, to) => ({
      records: records.filter(r => r.no >= from && r.no <= to),
      total: records.length,
      delimiter: ',',
    }),
  };
  const host = document.createElement('div');
  document.body.appendChild(host);
  const view = new CsvView(host, 'small.csv', 'UTF-8', () => {}, undefined, provider);
  try {
    await view.mount();
    const header = required(host.querySelector<HTMLDivElement>('.csv-header'));
    expect(header.getAttribute('role')).toBe('row');
    expect(header.querySelector('.csv-cell')?.getAttribute('role')).toBe('columnheader');

    const rows = () => Array.from(host.querySelectorAll<HTMLDivElement>('.csv-row'));
    const expectOffsets = () => {
      expect(rows().length).toBeGreaterThan(2);
      expect(rows().map(row => row.style.top)).toEqual(rows().map((_, i) => `${i * CSV_ROW_HEIGHT}px`));
      for (const r of rows()) {
        expect(r.getAttribute('role')).toBe('row');
        expect(Number(r.getAttribute('aria-rowindex'))).toBeGreaterThan(0);
      }
    };
    expectOffsets();
    const firstRecord = firstRowHeader ? 2 : 1;
    const reused = required(rows().find(row => row.textContent === 'row-5'));
    expect(reused.style.top).toBe(`${(5 - firstRecord) * CSV_ROW_HEIGHT}px`);
    const body = required(reused.parentElement);
    expect(body.style.transform).toBe('translateY(0px)');

    const scroller = required(host.querySelector<HTMLDivElement>('.csv-scroller'));
    scroller.scrollTop = 5 * CSV_ROW_HEIGHT;
    scroller.dispatchEvent(new Event('scroll'));
    expectOffsets();
    expect(rows()[0]).toBe(reused);
    expect(reused.style.top).toBe('0px');
    expect(body.style.transform).toBe(`translateY(${(5 - firstRecord) * CSV_ROW_HEIGHT}px)`);
  } finally {
    view.destroy();
    host.remove();
  }
});

it('投影视图滚动后原地编辑远端行保持 scrollTop 与行位置不跳动', async () => {
  mocks.fileStat.mockResolvedValue({ len: 2048, modifiedMs: 100 });
  mocks.csvProject.mockResolvedValueOnce({
    viewId: 'proj-pos',
    baseKey: 'pos.csv:2048',
    patchRevision: 0,
    hasHeader: true,
    total: 100,
    matched: 40,
    complete: true,
    header: { no: 1, cells: ['colA', 'colB'] },
    rowOrderPreview: [60],
  });
  mocks.csvProjectPage.mockImplementation(async (_viewId: string, _rev: number, offset: number, limit: number) => ({
    viewId: 'proj-pos',
    patchRevision: 0,
    total: 100,
    matched: 40,
    complete: true,
    records: Array.from({ length: Math.min(limit, 40 - offset) }, (_, i) => {
      const no = 60 + offset + i;
      return { no, cells: [`k-${no}`, `v-${no}`] };
    }),
  }));

  const provider: TableRecordProvider = {
    supportsDelimiter: true,
    supportsSource: true,
    firstRowHeader: true,
    records: async (_path, from, to) => ({
      total: 101,
      delimiter: ',',
      records: Array.from({ length: Math.max(0, to - from + 1) }, (_, i) => {
        const no = from + i;
        return { no, cells: no === 1 ? ['colA', 'colB'] : [`k-${no}`, `v-${no}`] };
      }),
    }),
  };

  const host = document.createElement('div');
  document.body.appendChild(host);
  const view = new CsvView(host, 'pos.csv', 'UTF-8', () => {}, undefined, provider);
  view.openOverlayDialog = overlayDialog;
  try {
    await view.mount();
    required(host.querySelector<HTMLButtonElement>('.csv-proj-btn')).click();
    const dlg = required(document.querySelector<HTMLElement>('.csv-proj-dlg'));
    const sortDir = required(dlg.querySelector<HTMLSelectElement>('select[data-role="sort-dir"]'));
    sortDir.value = 'asc';
    required(dlg.querySelector<HTMLButtonElement>('.dlg-btn.primary')).click();

    await vi.waitFor(() => expect(host.querySelector('.csv-cell[data-row="60"][data-col="0"]')?.textContent).toBe('k-60'));

    const scroller = required(host.querySelector<HTMLDivElement>('.csv-scroller'));
    scroller.scrollTop = 6 * CSV_ROW_HEIGHT;
    scroller.dispatchEvent(new Event('scroll'));
    await vi.waitFor(() => expect(host.querySelector('.csv-cell[data-row="66"][data-col="1"]')?.textContent).toBe('v-66'));

    const cell = required(host.querySelector<HTMLDivElement>('.csv-cell[data-row="66"][data-col="1"]'));
    cell.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
    const input = required(cell.querySelector<HTMLTextAreaElement>('textarea'));
    input.value = 'v-66-edited';
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));

    await vi.waitFor(() => expect(host.querySelector('.csv-cell[data-row="66"][data-col="1"]')?.textContent).toBe('v-66-edited'));
    expect(scroller.scrollTop).toBe(6 * CSV_ROW_HEIGHT);
    expect(view.projectionState?.staleOrder).toBe(true);
  } finally {
    view.destroy();
    host.remove();
  }
});
