// @vitest-environment jsdom
// CSV 纯逻辑与 US8/T045 表格交互单测（对称重做、首行解锁编辑、单元格粘贴、独立筛选+排序回显、投影远端行原地编辑、ARIA）
import { afterEach, describe, expect, it, vi } from 'vitest';
import { overlayDialog } from '../shell/dialogs';
import { CsvView, parseCsvLine, sniffDelim, type TableRecordProvider } from './table';

const mocks = vi.hoisted(() => ({
  fileStat: vi.fn(),
  csvProject: vi.fn(),
  csvProjectPage: vi.fn(),
  csvExportView: vi.fn(),
  readClipboardText: vi.fn(),
  writeClipboardTextChecked: vi.fn(),
}));

vi.mock('../common/ipc', () => ({
  fileStat: mocks.fileStat,
  csvProject: mocks.csvProject,
  csvProjectPage: mocks.csvProjectPage,
  csvExportView: mocks.csvExportView,
}));

vi.mock('../common/clipboard', () => ({
  readClipboardText: mocks.readClipboardText,
  writeClipboardTextChecked: mocks.writeClipboardTextChecked,
}));

const mountedViews: CsvView[] = [];
afterEach(() => {
  for (const v of mountedViews.splice(0)) v.destroy();
  document.body.replaceChildren();
  vi.clearAllMocks();
});

function makeProvider(total = 600): TableRecordProvider {
  return {
    supportsDelimiter: true,
    supportsSource: true,
    firstRowHeader: true,
    records: async (_path, from, to) => ({
      total,
      delimiter: ',',
      records: Array.from({ length: Math.max(0, to - from + 1) }, (_, idx) => {
        const no = from + idx;
        return { no, cells: no === 1 ? ['name', 'score'] : [`user-${no}`, String(no * 10)] };
      }),
    }),
  };
}

describe('parseCsvLine', () => {
  it('基本逗号分隔', () => {
    expect(parseCsvLine('a,b,c', ',')).toEqual(['a', 'b', 'c']);
  });
  it('引号内的分隔符不拆分', () => {
    expect(parseCsvLine('"a,1",b', ',')).toEqual(['a,1', 'b']);
  });
  it('双引号转义', () => {
    expect(parseCsvLine('"x""y",z', ',')).toEqual(['x"y', 'z']);
  });
  it('尾随空单元格', () => {
    expect(parseCsvLine('a,,c', ',')).toEqual(['a', '', 'c']);
  });
  it('制表符分隔', () => {
    expect(parseCsvLine('a\tb', '\t')).toEqual(['a', 'b']);
  });
});

describe('sniffDelim', () => {
  it('逗号最多则选逗号', () => {
    expect(sniffDelim('a,b,c,d')).toBe(',');
  });
  it('分号胜出', () => {
    expect(sniffDelim('a;b;c')).toBe(';');
  });
  it('无分隔符回退逗号', () => {
    expect(sniffDelim('abc')).toBe(',');
  });
});

describe('CSV 投影参数与前导零保留', () => {
  it('parseCsvLine 保留 001 前导零、空值、引号与跨行字段', () => {
    expect(parseCsvLine('001,,"a\nb"', ',')).toEqual(['001', '', 'a\nb']);
    expect(parseCsvLine('002\t\t"x\ty"', '\t')).toEqual(['002', '', 'x\ty']);
  });
});

describe('CSV US8 交互与 T045 ARIA', () => {
  it('提供完整 ARIA 角色（row / columnheader / gridcell / aria-rowindex）', async () => {
    mocks.fileStat.mockResolvedValue({ len: 1024, modifiedMs: 100 });
    const host = document.createElement('div');
    document.body.appendChild(host);
    const view = new CsvView(host, 'aria.csv', 'UTF-8', () => {}, undefined, makeProvider(10));
    mountedViews.push(view);
    await view.mount();

    const header = host.querySelector<HTMLDivElement>('.csv-header');
    expect(header?.getAttribute('role')).toBe('row');
    expect(header?.getAttribute('aria-rowindex')).toBe('1');
    const headerCells = Array.from(host.querySelectorAll<HTMLDivElement>('.csv-header .csv-cell'));
    expect(headerCells.length).toBe(2);
    for (const hc of headerCells) expect(hc.getAttribute('role')).toBe('columnheader');

    const rows = Array.from(host.querySelectorAll<HTMLDivElement>('.csv-row'));
    expect(rows.length).toBeGreaterThan(2);
    expect(rows[0]?.getAttribute('role')).toBe('row');
    expect(rows[0]?.getAttribute('aria-rowindex')).toBe('2');
    expect(rows[1]?.getAttribute('aria-rowindex')).toBe('3');
    expect(rows[0]?.querySelector('.csv-cell')?.getAttribute('role')).toBe('gridcell');
  });

  it('解锁首行后可双击编辑第一行，并支持对称 undo/redo 与单元格粘贴（API / 快捷键 / 右键动作）', async () => {
    mocks.fileStat.mockResolvedValue({ len: 1024, modifiedMs: 100 });
    const host = document.createElement('div');
    document.body.appendChild(host);
    const view = new CsvView(host, 'edit.csv', 'UTF-8', () => {}, undefined, makeProvider(20));
    mountedViews.push(view);
    await view.mount();

    // 默认表头锁定，双击第 1 行不打开编辑器
    const hCell = host.querySelector<HTMLDivElement>('.csv-header .csv-cell[data-row="1"][data-col="0"]');
    hCell?.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
    expect(hCell?.querySelector('textarea')).toBeNull();

    // 取消勾选“首行作为表头”解锁首行
    const toggle = host.querySelector<HTMLInputElement>('.csv-header-toggle');
    expect(toggle?.checked).toBe(true);
    if (toggle) {
      toggle.checked = false;
      toggle.dispatchEvent(new Event('change'));
    }
    expect(view.headerEditable).toBe(true);

    // 双击第 1 行编辑并提交
    hCell?.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
    const hInput = hCell?.querySelector<HTMLTextAreaElement>('textarea');
    expect(hInput).not.toBeNull();
    if (hInput) {
      hInput.value = 'full_name';
      hInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    }
    await vi.waitFor(() => expect(host.querySelector('.csv-header .csv-cell[data-row="1"][data-col="0"]')?.textContent).toBe('full_name'));
    expect(view.patches).toEqual([{ recordNo: 1, cells: ['full_name', 'score'] }]);
    expect(view.canUndo()).toBe(true);
    expect(view.canRedo()).toBe(false);

    // 撤销与重做
    expect(view.undo()).toBe(true);
    expect(view.canRedo()).toBe(true);
    await vi.waitFor(() => expect(host.querySelector('.csv-header .csv-cell[data-row="1"][data-col="0"]')?.textContent).toBe('name'));
    expect(view.redo()).toBe(true);
    await vi.waitFor(() => expect(host.querySelector('.csv-header .csv-cell[data-row="1"][data-col="0"]')?.textContent).toBe('full_name'));

    // Ctrl+V 粘贴到普通单元格 + 右键 paste 动作
    view.selectCell(2, 1);
    mocks.readClipboardText.mockResolvedValueOnce('999');
    const scroller = host.querySelector<HTMLDivElement>('.csv-scroller');
    scroller?.dispatchEvent(new KeyboardEvent('keydown', { key: 'v', ctrlKey: true, bubbles: true }));
    await vi.waitFor(() => expect(host.querySelector('.csv-cell[data-row="2"][data-col="1"]')?.textContent).toBe('999'));

    const capturedActions: Array<{ id: string; run: () => void }> = [];
    view.onContextMenu = (_ev, actions) => {
      capturedActions.push(...actions);
    };
    host.querySelector('.csv-cell[data-row="2"][data-col="0"]')?.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true }));
    const pasteAction = capturedActions.find(a => a.id === 'paste');
    expect(pasteAction).toBeDefined();
    mocks.readClipboardText.mockResolvedValueOnce('pasted-user');
    pasteAction?.run();
    await vi.waitFor(() => expect(host.querySelector('.csv-cell[data-row="2"][data-col="0"]')?.textContent).toBe('pasted-user'));
  });

  it('筛选列与排序列相互独立且重开弹窗完整回显；投影态原地编辑远端未缓存行不清空不跳行', async () => {
    mocks.fileStat.mockResolvedValue({ len: 4096, modifiedMs: 100 });
    mocks.csvProject.mockResolvedValueOnce({
      viewId: 'proj-dual',
      baseKey: 'doc.csv:4096',
      patchRevision: 0,
      hasHeader: true,
      total: 599,
      matched: 50,
      complete: true,
      header: { no: 1, cells: ['name', 'score'] },
      rowOrderPreview: [500],
    });
    // 远端第 500 行不在首批 1..40 基础缓存中
    mocks.csvProjectPage.mockImplementation(async (_viewId: string, _rev: number, offset: number, limit: number) => ({
      viewId: 'proj-dual',
      patchRevision: 0,
      total: 599,
      matched: 50,
      complete: true,
      records: Array.from({ length: Math.min(limit, 50 - offset) }, (_, i) => {
        const recNo = 500 + offset + i;
        return { no: recNo, cells: [`user-${recNo}`, String(recNo * 10)] };
      }),
    }));

    const host = document.createElement('div');
    document.body.appendChild(host);
    const view = new CsvView(host, 'doc.csv', 'UTF-8', () => {}, undefined, makeProvider(600));
    view.openOverlayDialog = overlayDialog;
    mountedViews.push(view);
    await view.mount();

    // 打开投影弹窗：按列 A (0) 筛选 contains 'user-5'，同时按列 B (1) 降序数值排序
    host.querySelector<HTMLButtonElement>('.csv-proj-btn')?.click();
    const dlg = document.querySelector<HTMLElement>('.csv-proj-dlg');
    expect(dlg).not.toBeNull();
    const sortCol = dlg?.querySelector<HTMLSelectElement>('select[data-role="sort-col"]');
    const sortDir = dlg?.querySelector<HTMLSelectElement>('select[data-role="sort-dir"]');
    const sortKind = dlg?.querySelector<HTMLSelectElement>('select[data-role="sort-kind"]');
    const filterOp = dlg?.querySelector<HTMLSelectElement>('select[data-role="filter-op"]');
    const filterCol = dlg?.querySelector<HTMLSelectElement>('select[data-role="filter-col"]');
    const filterVal = dlg?.querySelector<HTMLInputElement>('input[data-role="filter-value"]');

    if (sortCol) sortCol.value = '1';
    if (sortDir) sortDir.value = 'desc';
    if (sortKind) sortKind.value = 'numeric';
    if (filterOp) filterOp.value = 'contains';
    if (filterCol) filterCol.value = '0';
    if (filterVal) filterVal.value = 'user-5';
    dlg?.querySelector<HTMLButtonElement>('.dlg-btn.primary')?.click();

    await vi.waitFor(() => expect(mocks.csvProject).toHaveBeenCalledTimes(1));
    expect(mocks.csvProject).toHaveBeenCalledWith(expect.objectContaining({
      hasHeader: true,
      sort: { col: 1, kind: 'numeric', dir: 'desc' },
      filters: [{ col: 0, op: 'contains', value: 'user-5' }],
    }));

    await vi.waitFor(() => expect(host.querySelector('.csv-cell[data-row="500"][data-col="0"]')?.textContent).toBe('user-500'));

    // 验证重开弹窗完整回显当前筛选列、排序列、方向、值与 hasHeader
    host.querySelector<HTMLButtonElement>('.csv-proj-btn')?.click();
    const reopened = document.querySelector<HTMLElement>('.csv-proj-dlg');
    expect(reopened?.querySelector<HTMLSelectElement>('select[data-role="sort-col"]')?.value).toBe('1');
    expect(reopened?.querySelector<HTMLSelectElement>('select[data-role="sort-dir"]')?.value).toBe('desc');
    expect(reopened?.querySelector<HTMLSelectElement>('select[data-role="sort-kind"]')?.value).toBe('numeric');
    expect(reopened?.querySelector<HTMLSelectElement>('select[data-role="filter-col"]')?.value).toBe('0');
    expect(reopened?.querySelector<HTMLSelectElement>('select[data-role="filter-op"]')?.value).toBe('contains');
    expect(reopened?.querySelector<HTMLInputElement>('input[data-role="filter-value"]')?.value).toBe('user-5');
    expect(reopened?.querySelector<HTMLInputElement>('input[data-role="has-header"]')?.checked).toBe(true);
    reopened?.querySelector<HTMLButtonElement>('.dlg-btn:not(.primary)')?.click();

    // 滚动到投影中间位置并原地编辑远端第 510 行
    const scroller = host.querySelector<HTMLDivElement>('.csv-scroller');
    if (scroller) {
      scroller.scrollTop = 240;
      scroller.dispatchEvent(new Event('scroll'));
    }
    await vi.waitFor(() => expect(host.querySelector('.csv-cell[data-row="510"][data-col="1"]')?.textContent).toBe('5100'));

    const remoteCell = host.querySelector<HTMLDivElement>('.csv-cell[data-row="510"][data-col="1"]');
    expect(remoteCell?.parentElement?.getAttribute('role')).toBe('row');
    expect(remoteCell?.parentElement?.getAttribute('aria-rowindex')).toBeTruthy();
    remoteCell?.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
    const editor = remoteCell?.querySelector<HTMLTextAreaElement>('textarea');
    expect(editor).not.toBeNull();
    if (editor) {
      editor.value = '9999';
      editor.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    }

    await vi.waitFor(() => expect(host.querySelector('.csv-cell[data-row="510"][data-col="1"]')?.textContent).toBe('9999'));
    // 投影未被清空、scrollTop 保持 240 不跳行、staleOrder 标记为 true
    expect(view.projectionState).toBeDefined();
    expect(view.projectionState?.staleOrder).toBe(true);
    expect(scroller?.scrollTop).toBe(240);
    expect(host.querySelector<HTMLButtonElement>('.csv-proj-reapply')?.hidden).toBe(false);
    expect(view.patches).toEqual([{ recordNo: 510, cells: ['user-510', '9999'] }]);

    // 远端投影行撤销与重做同样保留投影和滚动位置
    expect(view.undo()).toBe(true);
    await vi.waitFor(() => expect(host.querySelector('.csv-cell[data-row="510"][data-col="1"]')?.textContent).toBe('5100'));
    expect(scroller?.scrollTop).toBe(240);
    expect(view.projectionState).toBeDefined();

    expect(view.redo()).toBe(true);
    await vi.waitFor(() => expect(host.querySelector('.csv-cell[data-row="510"][data-col="1"]')?.textContent).toBe('9999'));
    expect(scroller?.scrollTop).toBe(240);
  });
});
