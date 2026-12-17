// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../src/common/ipc', () => ({
  compareOpen: vi.fn(),
  compareDetail: vi.fn(async () => [[], []]),
  compareSearch: vi.fn(async () => ({ matches: [{ side: 'a', line: 4 }], truncated: false })),
  textLines: vi.fn(async () => []),
  fileStat: vi.fn(async () => ({ modifiedMs: 0, len: 0 })),
  xlsxOpen: vi.fn(async () => ({ sheets: [], truncated: false })),
  xlsxRecords: vi.fn(async () => ({ records: [], total: 0 })),
  xlsxDiff: vi.fn(async () => ({ diffs: [], groups: [] })),
  docxRevisionReport: vi.fn(async () => ({ records: [], total: 0, truncated: false })),
}));
vi.mock('../src/shell/chrome', () => ({ overlayDialog: () => document.createElement('div') }));
vi.mock('../src/shell/panels', () => ({ normalizeSaveDialog: vi.fn(), encodeConvertDialog: vi.fn() }));

import { CompareView } from '../src/compare-view/view';
import { compareOpen, compareSearch } from '../src/common/ipc';
import { t } from '../src/common/i18n';
import { yieldToBrowser } from '../src/common/yield';

let host: HTMLElement;
beforeEach(() => {
  vi.clearAllMocks();
  host = document.createElement('div');
  document.body.append(host);
});
afterEach(() => host.remove());

describe('007 对比查找', () => {
  it('折叠块里的命中会展开并高亮，关闭后恢复折叠', async () => {
    vi.mocked(compareOpen).mockResolvedValue({
      binary: false,
      inputState: { aMtimeMs: 0, aSize: 0, bMtimeMs: 0, bSize: 0 },
      blocks: [{ kind: 'equal', aStart: 1, aEnd: 8, bStart: 1, bEnd: 8 }],
      metaA: { path: 'C:/a.txt', encoding: 'UTF-8', bom: '', eol: 'LF', lines: 8, len: 8 },
      metaB: { path: 'C:/b.txt', encoding: 'UTF-8', bom: '', eol: 'LF', lines: 8, len: 8 },
      encMarksA: [], encMarksB: [], degraded: false, revisions: false,
    } as never);
    const view = new CompareView(host, 'C:/a.txt', 'C:/b.txt', { onClose: vi.fn(), onStatus: vi.fn(), flash: vi.fn() });
    await yieldToBrowser();
    const scroller = host.querySelector<HTMLElement>('.cmp-scroller')!;
    Object.defineProperty(scroller, 'clientHeight', { value: 600, configurable: true });
    view.setFontSize(12);
    await yieldToBrowser();
    expect(host.querySelector('.cmp-skip')).toBeTruthy();
    view.openFindBar('hit');
    // 等折叠块中的命中完成回填
    await vi.waitFor(() => {
      expect(compareSearch).toHaveBeenCalled();
      expect(host.querySelector('.cmp-hit')).toBeTruthy();
    });
    expect(compareSearch).toHaveBeenCalled();
    expect(host.querySelector('.cmp-hit')).toBeTruthy();
    view.findStep(1);
    expect(host.querySelector('.cmp-hit-cur')).toBeTruthy();
    host.querySelector<HTMLElement>('.tv-bar')?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    await yieldToBrowser();
    expect(host.querySelector('.cmp-skip')).toBeTruthy();
  });
it('回车逐个前进到下一处命中，查找条按命中回报计数（不显示「未找到」）', async () => {
    vi.mocked(compareSearch).mockResolvedValue({ matches: [{ side: 'a', line: 2 }, { side: 'a', line: 6 }], truncated: false } as never);
    vi.mocked(compareOpen).mockResolvedValue({
      binary: false,
      inputState: { aMtimeMs: 0, aSize: 0, bMtimeMs: 0, bSize: 0 },
      blocks: [{ kind: 'equal', aStart: 1, aEnd: 8, bStart: 1, bEnd: 8 }],
      metaA: { path: 'C:/a.txt', encoding: 'UTF-8', bom: '', eol: 'LF', lines: 8, len: 8 },
      metaB: { path: 'C:/b.txt', encoding: 'UTF-8', bom: '', eol: 'LF', lines: 8, len: 8 },
      encMarksA: [], encMarksB: [], degraded: false, revisions: false,
    } as never);
    const view = new CompareView(host, 'C:/a.txt', 'C:/b.txt', { onClose: vi.fn(), onStatus: vi.fn(), flash: vi.fn() });
    await yieldToBrowser();
    const scroller = host.querySelector<HTMLElement>('.cmp-scroller')!;
    Object.defineProperty(scroller, 'clientHeight', { value: 600, configurable: true });
    view.setFontSize(12);
    await yieldToBrowser();
    view.openFindBar('hit');
    // 等首处命中成为当前项
    await vi.waitFor(() => expect(host.querySelector('.cmp-hit-cur')).toBeTruthy());
    const bar = host.querySelector<HTMLElement>('.tv-bar')!;
    const input = bar.querySelector<HTMLInputElement>('.tv-bar-input')!;
    expect(bar.textContent).not.toContain(t('tv.notFoundBar'));
    // 打开查找栏即落在第一处（第 2 行）；回车应前进到第二处（第 6 行），再回车环绕回第一处
    const opened = scroller.scrollTop;
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));
    // 等下一处命中滚动到位
    await vi.waitFor(() => expect(scroller.scrollTop).toBeGreaterThan(opened));
    expect(scroller.scrollTop).toBeGreaterThan(opened);
    expect(host.querySelector('.cmp-hit-cur')).toBeTruthy();
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));
    // 等环绕回首处命中
    await vi.waitFor(() => expect(scroller.scrollTop).toBe(opened));
    expect(scroller.scrollTop).toBe(opened);
    expect(bar.textContent).not.toContain(t('tv.notFoundBar'));
  });
});
