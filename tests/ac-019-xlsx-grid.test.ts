// @vitest-environment jsdom
// 007 US2：工作簿网格只在记录提供器不支持分隔符时出现。
// 挂真实 CsvView；工作簿与 CSV 都用假 provider，不依赖 xlsxFind IPC。
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CsvRecordsResult } from '../src/common/ipc';
import { CsvView, type TableFindResult, type TableRecordProvider } from '../src/csv-view/table';

const csvFind = vi.fn(async (..._args: unknown[]) => {
  throw new Error('workbook find must not call csvFind');
});

vi.mock('../src/common/ipc', () => ({
  csvFind: (...args: unknown[]) => csvFind(...args),
  fileStat: async () => ({ len: 32, modifiedMs: 0 }),
}));

const ROWS = 16;

function workbookRecords(): CsvRecordsResult {
  const records = Array.from({ length: ROWS }, (_, index) => {
    const no = index + 1;
    const cells = [
      no === 3 ? '2024-01-01' : String(no * 10),
      no === 14 ? 'keep-me' : 'label',
      no === 1 ? '=A1*2' : 'note',
    ];
    const record: CsvRecordsResult['records'][number] & { f?: number[] } = { no, cells };
    if (no === 1) record.f = [2];
    return record;
  });
  return { records, total: records.length, delimiter: '' };
}

function workbookProvider(find: TableRecordProvider['find']): TableRecordProvider {
  return {
    supportsDelimiter: false,
    supportsSource: false,
    firstRowHeader: false,
    records: async () => workbookRecords(),
    find,
  };
}

function csvProvider(): TableRecordProvider {
  return {
    supportsDelimiter: true,
    supportsSource: true,
    firstRowHeader: true,
    records: async () => ({
      records: [
        { no: 1, cells: ['h1', 'h2'] },
        { no: 2, cells: ['a', 'b'] },
      ],
      total: 2,
      delimiter: ',',
    }),
  };
}

function mountWorkbook(find: TableRecordProvider['find'] = async () => ({ matches: [], truncated: false, scanned: 0 })): CsvView {
  const host = document.createElement('div');
  document.body.appendChild(host);
  return new CsvView(host, '/mock/book.xlsx', '', () => {}, undefined, workbookProvider(find));
}

afterEach(() => {
  document.body.innerHTML = '';
  csvFind.mockClear();
});

describe('007 US2 工作簿网格', () => {
  it('标签、行号、坐标框、表头横移与不变量只出现在工作簿模式', async () => {
    const onPick = vi.fn();
    const view = mountWorkbook();
    const host = (view as unknown as { host: HTMLElement }).host;
    await view.mount();
    view.setSheetBar(['Alpha', 'Beta', 'Gamma'], 1, onPick);

    const tabs = [...host.querySelectorAll<HTMLButtonElement>('.csv-tab')];
    expect(tabs.map(tab => tab.textContent)).toEqual(['Alpha', 'Beta', 'Gamma']);
    expect(host.querySelector('.csv-tab.active')).toBe(tabs[1]);
    expect(host.querySelector('.csv-tabs')).not.toBeNull();
    expect(host.querySelector('.csv-bar .csv-tab')).toBeNull();

    tabs[1].focus();
    tabs[1].dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    expect(document.activeElement).toBe(tabs[2]);
    expect(onPick).not.toHaveBeenCalled();
    expect(host.querySelector('.csv-tab.active')).toBe(tabs[1]);
    tabs[2].dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    expect(onPick).toHaveBeenCalledWith(2);
    tabs[0].click();
    expect(onPick).toHaveBeenCalledWith(0);

    const gutter = host.querySelector<HTMLElement>('.csv-gutter');
    expect(gutter?.getAttribute('data-no')).toBe('1');
    expect(gutter?.textContent).toBe('');
    expect(gutter?.childNodes).toHaveLength(0);
    expect(gutter?.classList.contains('csv-cell')).toBe(false);
    expect(gutter?.hasAttribute('data-row')).toBe(false);
    expect(gutter?.hasAttribute('data-col')).toBe(false);

    const header = host.querySelector('.csv-header')!;
    const corner = host.querySelector('.csv-corner')!;
    expect(header.textContent).toBe('ABC');
    expect(header.contains(corner)).toBe(false);
    expect(corner.textContent).toBe('');
    expect(corner.matches('.csv-cell, [data-row], [data-col]')).toBe(false);
    expect(host.querySelector('.csv-header-inner')).not.toBeNull();

    const bar = host.querySelector('.csv-bar')!;
    const spans = [...bar.querySelectorAll('span')];
    expect(bar.firstElementChild?.tagName).toBe('BUTTON');
    expect(bar.querySelectorAll('button')).toHaveLength(1);
    expect(spans[0].classList.contains('csv-namebox')).toBe(false);
    expect(host.querySelector('.csv-namebox')).toBe(spans.at(-1));
    expect(host.querySelector('.csv-namebox')?.textContent).toBe('A1');

    const row = host.querySelector('.csv-row')!;
    const cellText = [...row.querySelectorAll('.csv-cell')].map(cell => cell.textContent).join('');
    expect(row.textContent).toBe(cellText);
    expect(row.textContent).toBe('10label=A1*2');
    const scroller = host.querySelector('.csv-scroller')!;
    expect(scroller.firstElementChild?.contains(row)).toBe(true);

    view.selectCell(14, 1);
    expect(host.querySelector('.csv-namebox')?.textContent).toBe('B14');

    scroller.scrollLeft = 80;
    scroller.dispatchEvent(new Event('scroll'));
    expect(host.querySelector<HTMLElement>('.csv-header-inner')?.style.transform).toBe('translateX(-80px)');

    const numeric = [...host.querySelectorAll('.csv-row .csv-cell.csv-num')];
    expect(numeric.length).toBeGreaterThan(0);
    expect(numeric.every(cell => cell.getAttribute('data-col') === '0')).toBe(true);
    const formula = host.querySelector('.csv-cell.csv-formula');
    expect(formula?.getAttribute('data-col')).toBe('2');
    expect(formula?.querySelector('.csv-formula-sign')?.textContent).toBe('=');
    expect(formula?.textContent).toBe('=A1*2');

    scroller.scrollTop = 48;
    const pos = view.getScrollPos();
    expect(pos).toEqual({ top: 48, left: 80 });
    view.destroy();

    const restored = mountWorkbook();
    await restored.mount();
    restored.restoreScroll(pos);
    expect(restored.getScrollPos()).toEqual(pos);
    restored.destroy();
  });

  it('工作簿查找走 provider.find，并把截断写进信息栏', async () => {
    const found: TableFindResult = {
      matches: [{ row: 14, col: 1 }],
      truncated: true,
      scanned: ROWS,
    };
    const find = vi.fn(async () => found);
    const view = mountWorkbook(find);
    const host = (view as unknown as { host: HTMLElement }).host;
    await view.mount();
    view.openFindBar('keep');
    view.findStep(1);
    await vi.waitFor(() => expect(host.querySelector('.csv-namebox')?.textContent).toBe('B14'));
    expect(find).toHaveBeenCalled();
    expect(csvFind).not.toHaveBeenCalled();
    expect(host.querySelector('.csv-bar span')?.textContent).toContain('查找结果已达上限');
    const selected = host.querySelector('.csv-cell.csv-selected');
    expect(selected?.getAttribute('data-row')).toBe('14');
    expect(selected?.getAttribute('data-col')).toBe('1');
    view.destroy();
  });

  it('查找命中列在视口右侧时横向滚入，已可见的列不推动滚动', async () => {
    const view = mountWorkbook(async () => ({
      matches: [{ row: 2, col: 8 }],
      truncated: false,
      scanned: 1,
    }));
    const host = (view as unknown as { host: HTMLElement }).host;
    await view.mount();
    const scroller = host.querySelector<HTMLElement>('.csv-scroller')!;
    Object.defineProperty(scroller, 'clientWidth', { value: 200, configurable: true });
    scroller.scrollLeft = 0;
    view.revealRecord(2, 8);
    expect(scroller.scrollLeft).toBeGreaterThan(0);
    const parked = scroller.scrollLeft;
    view.revealRecord(2, 8);
    expect(scroller.scrollLeft).toBe(parked);
    view.destroy();
  });

  it('CSV 不出现工作簿网格，setSheetBar 也不画标签', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const view = new CsvView(host, '/mock/a.csv', 'UTF-8', () => {}, undefined, csvProvider());
    await view.mount();
    view.setSheetBar(['Sheet1'], 0, () => {});
    expect(host.querySelector('.csv-tabs, .csv-gutter, .csv-corner, .csv-namebox, .csv-num, .csv-formula, .csv-header-inner')).toBeNull();
    expect(host.querySelector('.csv-header')?.textContent).toBe('h1h2');
    expect(host.querySelector('.csv-row')?.textContent).toBe('ab');
    expect(host.querySelector('.csv-bar')?.firstElementChild?.tagName).toBe('BUTTON');
    expect(host.querySelector('.csv-bar span')?.classList.contains('csv-namebox')).toBe(false);
    view.destroy();
  });
});

describe('工作簿信息栏不展示分隔符', () => {
  function mountWith(records: () => CsvRecordsResult): { view: CsvView; host: HTMLElement } {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const provider: TableRecordProvider = {
      supportsDelimiter: false,
      supportsSource: false,
      firstRowHeader: false,
      records: async () => records(),
      find: async () => ({ matches: [], truncated: false, scanned: 0 }),
    };
    const view = new CsvView(host, '/mock/book.xlsx', '', () => {}, undefined, provider);
    return { view, host };
  }

  it('多列工作表只报列数，切换到单列表与空表后依然不出现分隔符或空引号', async () => {
    const first = mountWith(workbookRecords);
    await first.view.mount();
    const info = first.host.querySelector('.csv-bar > span')!;
    expect(info.textContent).toBe('3 列');
    expect(info.textContent).not.toMatch(/分隔符|""/);
    first.view.destroy();

    const single = mountWith(() => ({
      records: [{ no: 1, cells: ['only'] }], total: 1, delimiter: '',
    }));
    await single.view.mount();
    expect(single.host.querySelector('.csv-bar > span')?.textContent).toBe('1 列');
    single.view.destroy();

    const empty = mountWith(() => ({ records: [], total: 0, delimiter: '' }));
    await empty.view.mount();
    const emptyInfo = empty.host.querySelector('.csv-bar > span')?.textContent ?? '';
    expect(emptyInfo).not.toMatch(/分隔符|""/);
    expect(emptyInfo.length).toBeGreaterThan(0);
    empty.view.destroy();
  });

  it('纯文本分隔符表格照旧展示分隔符与列数', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const view = new CsvView(host, '/mock/data.csv', '', () => {}, undefined, csvProvider());
    await view.mount();
    expect(host.querySelector('.csv-bar > span')?.textContent).toBe('分隔符 "," · 2 列');
    view.destroy();
  });
});
