// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../src/common/ipc', () => ({
  compareOpen: vi.fn(),
  compareDetail: vi.fn(async () => [[], []]),
  compareSearch: vi.fn(async () => ({ matches: [], truncated: false })),
  textLines: vi.fn(async () => []),
  fileStat: vi.fn(async () => ({ modifiedMs: 0, len: 0 })),
  xlsxOpen: vi.fn(async () => ({ sheets: [] })),
  xlsxDiff: vi.fn(async () => ({ diffs: [] })),
}));
vi.mock('../src/shell/chrome', () => ({ overlayDialog: () => document.createElement('div') }));
vi.mock('../src/shell/panels', () => ({ normalizeSaveDialog: vi.fn(), encodeConvertDialog: vi.fn() }));

import { CompareView } from '../src/compare-view/view';
import { compareOpen, xlsxDiff, xlsxOpen } from '../src/common/ipc';
import { t } from '../src/common/i18n';

const tick = (ms = 30) => new Promise(resolve => setTimeout(resolve, ms));

let host: HTMLElement;
beforeEach(() => {
  vi.clearAllMocks();
  host = document.createElement('div');
  document.body.append(host);
});
afterEach(() => host.remove());

async function mount(width: number): Promise<CompareView> {
  Object.defineProperty(host, 'clientWidth', { value: width, configurable: true });
  vi.mocked(compareOpen).mockResolvedValue({
    binary: false,
    inputState: { aMtimeMs: 0, aSize: 0, bMtimeMs: 0, bSize: 0 },
    blocks: [{ kind: 'replace', aStart: 1, aEnd: 1, bStart: 1, bEnd: 1 }],
    metaA: { path: 'C:/a.xlsx', encoding: 'UTF-8', bom: '', eol: 'LF', lines: 1, len: 1 },
    metaB: { path: 'C:/b.xlsx', encoding: 'UTF-8', bom: '', eol: 'LF', lines: 1, len: 1 },
    encMarksA: [], encMarksB: [], degraded: false, revisions: false,
  } as never);
  const view = new CompareView(host, 'C:/a.xlsx', 'C:/b.xlsx', { onClose: vi.fn(), onStatus: vi.fn(), flash: vi.fn() });
  await tick();
  return view;
}

describe('007 工作簿对比停靠', () => {
  it('宽窗口让出 360px，窄窗口恢复全宽', async () => {
    const view = await mount(1200);
    view.setDiffListDocked(true);
    expect(host.style.getPropertyValue('--cmp-dock')).toBe('360px');
    expect(host.querySelector('.cmp-dock')).toBeTruthy();
    Object.defineProperty(host, 'clientWidth', { value: 700 });
    window.dispatchEvent(new Event('resize'));
    expect(host.style.getPropertyValue('--cmp-dock')).toBe('0px');
    expect(host.querySelector('.cmp-list')).toBeTruthy();
  });

  it('停靠清单可聚焦，showSheet 记住目标表', async () => {
    const view = await mount(1200);
    view.setDiffListDocked(true);
    const dock = host.querySelector<HTMLElement>('.cmp-dock')!;
    expect(dock.tabIndex).toBeGreaterThanOrEqual(0);
    view.showSheet(2);
    expect((view as unknown as { sheet: number }).sheet).toBe(2);
  });

  it('差异清单条目可用键盘触发', async () => {
    vi.mocked(compareOpen).mockResolvedValue({
      binary: false,
      inputState: { aMtimeMs: 0, aSize: 0, bMtimeMs: 0, bSize: 0 },
      blocks: [],
      metaA: { path: 'C:/a.xlsx', encoding: 'UTF-8', bom: '', eol: 'LF', lines: 1, len: 1 },
      metaB: { path: 'C:/b.xlsx', encoding: 'UTF-8', bom: '', eol: 'LF', lines: 1, len: 1 },
      encMarksA: [], encMarksB: [], degraded: false, revisions: false,
      officeA: 'xlsx', officeB: 'xlsx',
    } as never);
    vi.mocked(xlsxDiff).mockResolvedValue({
      diffs: [{ kind: 'cell', sheet: 'Sheet1', row: 2, col: 0, before: 'a', after: 'b' }],
      groups: [['Sheet1', 1]],
    } as never);
    const view = new CompareView(host, 'C:/a.xlsx', 'C:/b.xlsx', { onClose: vi.fn(), onStatus: vi.fn(), flash: vi.fn() });
    await tick();
    const button = [...host.querySelectorAll('button')].find(item => item.textContent === t('cmp.diffList'));
    button?.click();
    await tick();
    const row = host.querySelector<HTMLElement>('.cmp-list-row.cmp-jump')!;
    expect(row.tabIndex).toBe(0);
    expect(row.getAttribute('role')).toBe('button');
    row.focus();
    const key = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
    row.dispatchEvent(key);
    expect(key.defaultPrevented).toBe(true);
    view.destroy();
  });

  it('差异清单按钮随面板开合刷新按下态', async () => {
    vi.mocked(compareOpen).mockResolvedValue({
      binary: false,
      inputState: { aMtimeMs: 0, aSize: 0, bMtimeMs: 0, bSize: 0 },
      blocks: [],
      metaA: { path: 'C:/a.xlsx', encoding: 'UTF-8', bom: '', eol: 'LF', lines: 1, len: 1 },
      metaB: { path: 'C:/b.xlsx', encoding: 'UTF-8', bom: '', eol: 'LF', lines: 1, len: 1 },
      encMarksA: [], encMarksB: [], degraded: false, revisions: false,
      officeA: 'xlsx', officeB: 'xlsx',
    } as never);
    vi.mocked(xlsxDiff).mockResolvedValue({ diffs: [], groups: [] } as never);
    const view = new CompareView(host, 'C:/a.xlsx', 'C:/b.xlsx', { onClose: vi.fn(), onStatus: vi.fn(), flash: vi.fn() });
    await tick();
    const button = [...host.querySelectorAll('button')].find(item => item.textContent === t('cmp.diffList'))!;
    expect(button.classList.contains('on')).toBe(false);
    button.click();
    expect(button.classList.contains('on')).toBe(true);
    button.click();
    expect(button.classList.contains('on')).toBe(false);
    view.setDiffListDocked(true);
    expect(button.classList.contains('on')).toBe(true);
    expect(host.querySelector('.cmp-list')).toBeTruthy();
    view.destroy();
  });

  it('showSheet 会切换已打开的双表对照', async () => {
    vi.mocked(compareOpen).mockResolvedValue({
      binary: false,
      inputState: { aMtimeMs: 0, aSize: 0, bMtimeMs: 0, bSize: 0 },
      blocks: [],
      metaA: { path: 'C:/a.xlsx', encoding: 'UTF-8', bom: '', eol: 'LF', lines: 1, len: 1 },
      metaB: { path: 'C:/b.xlsx', encoding: 'UTF-8', bom: '', eol: 'LF', lines: 1, len: 1 },
      encMarksA: [], encMarksB: [], degraded: false, revisions: false,
      officeA: 'xlsx', officeB: 'xlsx',
    } as never);
    vi.mocked(xlsxOpen).mockResolvedValue({ sheets: [{ name: 'One', rows: 1 }, { name: 'Two', rows: 1 }] } as never);
    vi.mocked(xlsxDiff).mockResolvedValue({ diffs: [], groups: [] } as never);
    const view = new CompareView(host, 'C:/a.xlsx', 'C:/b.xlsx', { onClose: vi.fn(), onStatus: vi.fn(), flash: vi.fn() });
    await tick();
    [...host.querySelectorAll('button')].find(item => item.textContent === t('cmp.diffList'))?.click();
    await tick();
    [...host.querySelectorAll('button')].find(item => item.textContent === t('cmp.duo'))?.click();
    await tick();
    view.showSheet(1);
    await tick();
    expect(host.querySelector('.cmp-duo-sheet.on')?.textContent).toContain('Two');
    view.destroy();
  });
});
