// @vitest-environment jsdom
// 校验 CSV 视图内排序/筛选/清除视图/导出当前视图操作条与投影分页渲染。
import { afterEach, describe, expect, it, vi } from 'vitest';
import { required } from './required';
import { CsvView, type TableRecordProvider } from '../src/csv-view/table';
import { overlayDialog } from '../src/shell/dialogs';
import { tf } from '../src/common/i18n';

const mocks = vi.hoisted(() => ({
  fileStat: vi.fn(),
  csvProject: vi.fn(),
  csvProjectPage: vi.fn(),
  csvExportView: vi.fn(),
}));

vi.mock('../src/common/ipc', () => ({
  fileStat: mocks.fileStat,
  csvProject: mocks.csvProject,
  csvProjectPage: mocks.csvProjectPage,
  csvExportView: mocks.csvExportView,
}));

function csvProvider(): TableRecordProvider {
  return {
    supportsDelimiter: true,
    supportsSource: true,
    firstRowHeader: true,
    records: async () => ({
      total: 3,
      delimiter: ',',
      records: [
        { no: 1, cells: ['name', 'score'] },
        { no: 2, cells: ['alice', '10'] },
        { no: 3, cells: ['bob', '20'] },
      ],
    }),
  };
}

function workbookProvider(): TableRecordProvider {
  return {
    supportsDelimiter: false,
    supportsSource: false,
    firstRowHeader: false,
    records: async () => ({
      total: 2,
      delimiter: '',
      records: [
        { no: 1, cells: ['A', 'B'] },
        { no: 2, cells: ['1', '2'] },
      ],
    }),
  };
}

const views: CsvView[] = [];
afterEach(() => {
  views.splice(0).forEach(v => { v.destroy(); });
  document.body.replaceChildren();
  vi.clearAllMocks();
});

describe('CSV 投影操作条', () => {
  it('CSV 模式打开排序/筛选弹窗并应用投影分页，清除后恢复原表摘要', async () => {
    mocks.fileStat.mockResolvedValue({ len: 64, modifiedMs: 100 });
    mocks.csvProject.mockResolvedValueOnce({
      viewId: 'proj-1',
      baseKey: 'doc.csv:64',
      patchRevision: 0,
      hasHeader: true,
      total: 2,
      matched: 1,
      complete: true,
      header: { no: 1, cells: ['name', 'score'] },
      rowOrderPreview: [3],
    });
    mocks.csvProjectPage.mockResolvedValueOnce({
      viewId: 'proj-1',
      patchRevision: 0,
      total: 2,
      matched: 1,
      complete: true,
      records: [{ no: 3, cells: ['bob', '20'] }],
    });

    const host = document.createElement('div');
    document.body.appendChild(host);
    const view = new CsvView(host, 'doc.csv', 'UTF-8', () => {}, undefined, csvProvider());
    view.openOverlayDialog = overlayDialog;
    views.push(view);
    await view.mount();

    const btn = host.querySelector<HTMLButtonElement>('.csv-proj-btn');
    expect(btn).not.toBeNull();
    expect(host.querySelector<HTMLButtonElement>('.csv-proj-clear')?.hidden).toBe(true);
    expect(host.querySelector<HTMLButtonElement>('.csv-proj-export')?.hidden).toBe(true);

    required(btn).click();
    const dlg = document.querySelector('.csv-proj-dlg');
    expect(dlg).not.toBeNull();
    const selects = required(dlg).querySelectorAll('select');
    const opSel = selects[3] as HTMLSelectElement;
    opSel.value = 'contains';
    const valInput = required(dlg).querySelector('input[type="text"]') as HTMLInputElement;
    valInput.value = 'bob';
    (required(dlg).querySelector('.dlg-btn.primary') as HTMLButtonElement).click();

    await vi.waitFor(() => expect(mocks.csvProject).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(mocks.csvProjectPage).toHaveBeenCalledTimes(1));
    expect(host.querySelector('.csv-bar > span')?.textContent).toBe(tf('csv.projectionInfo', 1, 2));
    expect(host.querySelector<HTMLButtonElement>('.csv-proj-clear')?.hidden).toBe(false);
    expect(host.querySelector<HTMLButtonElement>('.csv-proj-export')?.hidden).toBe(false);
    expect(host.querySelector('.csv-cell[data-row="3"][data-col="0"]')?.textContent).toBe('bob');

    required(host.querySelector<HTMLButtonElement>('.csv-proj-clear')).click();
    expect(host.querySelector<HTMLButtonElement>('.csv-proj-clear')?.hidden).toBe(true);
    expect(host.querySelector('.csv-bar > span')?.textContent).toContain('2');
  });

  it('Excel 工作簿模式不显示排序/筛选投影按钮', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const view = new CsvView(host, 'book.xlsx', '', () => {}, undefined, workbookProvider());
    view.openOverlayDialog = overlayDialog;
    views.push(view);
    await view.mount();
    expect(host.querySelector('.csv-proj-btn')).toBeNull();
    expect(host.querySelector('.csv-proj-clear')).toBeNull();
    expect(host.querySelector('.csv-proj-export')).toBeNull();
  });
});
