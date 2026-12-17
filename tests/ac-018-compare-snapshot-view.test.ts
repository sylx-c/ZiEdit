// @vitest-environment jsdom
// US2 T028：CompareView 的快照源形态——同一套 UI 承载「当前编辑 vs 磁盘快照」，
// 内存侧禁用路径跳转/应用写入/轮询/字节徽标，头部标注两侧身份（contracts/workbench.md §2、
// data-model.md §5）。磁盘路径对比的行为在同文件作对照锁，确保抽象没有改变既有口径。
import { required } from './required';
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../src/common/ipc', () => ({
  compareSnapshotOpen: vi.fn(),
  compareSnapshotDetail: vi.fn(async () => [[], []]),
  compareSnapshotLines: vi.fn(async () => ({ lines: [], total: 0 })),
  compareSnapshotClose: vi.fn(async () => undefined),
  compareOpen: vi.fn(),
  compareDetail: vi.fn(async () => [[], []]),
  textLines: vi.fn(async () => []),
  xlsxOpen: vi.fn(async () => ({ sheets: [], truncated: false })),
  xlsxRecords: vi.fn(async () => ({ records: [], total: 0 })),
  xlsxDiff: vi.fn(async () => ({ diffs: [], groups: [] })),
  docxRevisionReport: vi.fn(async () => ({ records: [], total: 0, truncated: false })),
}));
vi.mock('../src/shell/chrome', () => ({ overlayDialog: () => document.createElement('div') }));
vi.mock('../src/shell/panels', () => ({ normalizeSaveDialog: vi.fn(), encodeConvertDialog: vi.fn() }));

import { CompareView } from '../src/compare-view/view';
import { snapshotCompareSource, type CompareSource } from '../src/compare-view/source';
import { compareOpen, compareSnapshotClose, compareSnapshotOpen, type CmpSearchOpts, type CmpSearchResult, type SnapshotOpenResult } from '../src/common/ipc';
import { t } from '../src/common/i18n';
import { yieldToBrowser } from '../src/common/yield';
const labels = { a: t('cmp.currentEdit'), b: t('cmp.diskSnapshot') };
const blocks = [
  { kind: 'replace' as const, aStart: 1, aEnd: 1, bStart: 1, bEnd: 1 },
  { kind: 'equal' as const, aStart: 2, aEnd: 6, bStart: 2, bEnd: 6 },
  { kind: 'insert' as const, aStart: 7, aEnd: 6, bStart: 7, bEnd: 7 },
];
const metaA = { path: '', label: labels.a, encoding: 'UTF-8', bom: '', eol: '-', lines: 6, len: 20 };
const metaB = { path: 'C:\\a.md', label: labels.b, encoding: 'UTF-8', bom: 'UTF-8', eol: 'CRLF', lines: 7, len: 25 };

/** jsdom 无布局：钉住视口高，虚拟滚动才会铺出行（跳转样式挂在行格上） */
function pinViewport(host: HTMLElement): void {
  const scroller = required(host.querySelector<HTMLElement>('.cmp-scroller'));
  let st = 0;
  Object.defineProperty(scroller, 'clientHeight', { value: 600, configurable: true });
  Object.defineProperty(scroller, 'scrollTop', { get: () => st, set: (v: number) => (st = v), configurable: true });
}
const buttonByText = (host: HTMLElement, text: string): HTMLButtonElement =>
  required([...host.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent === text));

let host: HTMLElement;
beforeEach(() => {
  vi.clearAllMocks();
  host = document.createElement('div');
  document.body.append(host);
});
afterEach(() => { host.remove(); });

describe('冻结快照会话（当前编辑 vs 磁盘快照）', () => {
  async function mountSnapshot(): Promise<CompareView> {
    vi.mocked(compareSnapshotOpen).mockResolvedValue({ sessionId: 's1', binary: false, degraded: false, pdfUnsupported: false, blocks, metaA, metaB });
    const view = new CompareView(host, '', 'C:\\a.md', { onClose: vi.fn(), onStatus: vi.fn(), flash: vi.fn(), onJump: vi.fn() },
      false, false, snapshotCompareSource('edited', 'C:\\a.md', labels));
    await yieldToBrowser();
    pinViewport(host);
    view.setFontSize(12); // 同值重设也走一次布局重排（与字号接线用例同一触发方式）
    await yieldToBrowser();
    return view;
  }

  it('头部标注两侧身份；内存侧无字节层：不显示编码/BOM/EOL，磁盘侧带 BOM 不误报「BOM 差异」', async () => {
    const view = await mountSnapshot();
    expect(compareSnapshotOpen).toHaveBeenCalledWith('edited', 'C:\\a.md', { aLabel: labels.a, bLabel: labels.b });
    expect([...host.querySelectorAll('.cmp-side-label')].map(el => el.textContent)).toEqual([labels.a, labels.b]);
    const dims = [...host.querySelectorAll('.cmp-meta-dim')].map(el => el.textContent ?? '');
    expect(dims[0]).not.toMatch(/BOM|EOL|UTF-8/);
    expect(dims[0]).toContain(t('cmp.lines').replace('{0}', '6'));
    expect(dims[1]).toContain('UTF-8');
    expect(host.querySelector('.cmp-bom-badge')).toBeNull();
    expect(host.textContent).not.toContain('BOM:-');
    view.destroy();
  });

  it('规范化另存 / 编码转换另存作用于 A 侧磁盘文件：内存侧没有，两个入口禁用', async () => {
    const view = await mountSnapshot();
    expect(buttonByText(host, t('act.normalize')).disabled).toBe(true);
    expect(buttonByText(host, t('act.encSave')).disabled).toBe(true);
    view.destroy();
  });

  it('行不可跳转（内存侧没有可打开的路径），关闭即释放快照会话', async () => {
    const view = await mountSnapshot();
    expect(host.querySelector('.cmp-jump')).toBeNull();
    view.destroy();
    // 等快照会话关闭
    await vi.waitFor(() => expect(compareSnapshotClose).toHaveBeenCalledExactlyOnceWith('s1'));
    expect(compareSnapshotClose).toHaveBeenCalledExactlyOnceWith('s1');
  });

  it('open 在途时视图被销毁：迟到的快照会话仍被关闭，且只关一次', async () => {
    let resolveOpen!: (value: SnapshotOpenResult) => void;
    vi.mocked(compareSnapshotOpen).mockReturnValue(new Promise(resolve => { resolveOpen = resolve; }));
    const view = new CompareView(host, '', 'C:\\a.md', { onClose: vi.fn(), onStatus: vi.fn(), flash: vi.fn(), onJump: vi.fn() },
      false, false, snapshotCompareSource('edited', 'C:\\a.md', labels));
    view.destroy(); // 会话号还没回来：dispose 那一刻拿不到可关的会话
    expect(compareSnapshotClose).not.toHaveBeenCalled();
    resolveOpen({ sessionId: 'late', binary: false, degraded: false, pdfUnsupported: false, blocks, metaA, metaB });
    // 等迟到会话被释放
    await vi.waitFor(() => expect(compareSnapshotClose).toHaveBeenCalledExactlyOnceWith('late'));
    expect(compareSnapshotClose).toHaveBeenCalledExactlyOnceWith('late');
    view.destroy();
    await yieldToBrowser();
    expect(compareSnapshotClose).toHaveBeenCalledTimes(1);
    expect(host.textContent).toBe(''); // 迟到的结果不会把已销毁的视图画回来
  });

  it('查找竞态：慢的旧查询晚到不覆盖新结果；查询拒绝不成为未处理拒绝并提示；销毁后晚到的结果不落', async () => {
    vi.mocked(compareSnapshotOpen).mockResolvedValue({ sessionId: 's1', binary: false, degraded: false, pdfUnsupported: false, blocks, metaA, metaB });
    const pending: Array<{ needle: string; resolve: (value: CmpSearchResult) => void; reject: (reason: unknown) => void }> = [];
    const search = (needle: string) => new Promise<CmpSearchResult>((resolve, reject) => { pending.push({ needle, resolve, reject }); });
    const base = snapshotCompareSource('edited', 'C:\\a.md', labels);
    const source = Object.assign(Object.create(base) as CompareSource, { search });
    const flash = vi.fn();
    const view = new CompareView(host, '', 'C:\\a.md', { onClose: vi.fn(), onStatus: vi.fn(), flash, onJump: vi.fn() }, false, false, source);
    await yieldToBrowser();
    pinViewport(host);
    const run = (needle: string) => (view as unknown as { runSearch(n: string, o: CmpSearchOpts): Promise<boolean> }).runSearch(needle, { caseSensitive: false, wholeWord: false, regex: false });
    const hits = () => (view as unknown as { findHits: unknown[] }).findHits;
    // A 慢、B 快：B 先落，A 晚到不得覆盖
    const a = run('a');
    const b = run('b');
    expect(pending.map(p => p.needle)).toEqual(['a', 'b']);
    pending[1].resolve({ matches: [{ side: 'b', line: 5 }], truncated: false });
    expect(await b).toBe(true);
    const bHits = hits();
    pending[0].resolve({ matches: [{ side: 'a', line: 1 }], truncated: false });
    expect(await a).toBe(false);
    expect(hits()).toBe(bHits);
    // 拒绝：提示一次，不成为未处理拒绝（否则 vitest 会把它记为未处理错误）
    const c = run('c');
    pending[2].reject(new Error('search exploded'));
    expect(await c).toBe(false);
    expect(flash).toHaveBeenCalledOnce();
    expect(hits()).toEqual([]);
    // 销毁后晚到的结果不落
    const d = run('d');
    view.destroy();
    pending[3].resolve({ matches: [{ side: 'a', line: 3 }], truncated: false });
    expect(await d).toBe(false);
    expect(hits()).toEqual([]);
  });
});

describe('磁盘路径对比（对照）', () => {
  it('写入向导可用、BOM 差异照常出徽标、行可跳转——抽象未改变既有口径', async () => {
    vi.mocked(compareOpen).mockResolvedValue({
      binary: false, inputState: { aMtimeMs: 1, aSize: 1, bMtimeMs: 1, bSize: 1 }, blocks,
      metaA: { path: 'C:\\a.md', encoding: 'UTF-8', bom: '', lines: 6, len: 20 },
      metaB: { path: 'C:\\b.md', encoding: 'UTF-8', bom: 'UTF-8', lines: 7, len: 25 },
      encMarksA: [], encMarksB: [], degraded: false, officeA: null, officeB: null, revisions: false, pdfUnsupported: false,
    });
    const onJump = vi.fn();
    const view = new CompareView(host, 'C:\\a.md', 'C:\\b.md', { onClose: vi.fn(), onStatus: vi.fn(), flash: vi.fn(), onJump });
    await yieldToBrowser();
    pinViewport(host);
    view.setFontSize(12);
    await yieldToBrowser();
    expect(host.querySelector('.cmp-side-label')).toBeNull();
    expect(host.querySelector('.cmp-bom-badge')).not.toBeNull();
    expect(buttonByText(host, t('act.normalize')).disabled).toBe(false);
    expect(buttonByText(host, t('act.encSave')).disabled).toBe(false);
    expect(host.querySelector('.cmp-jump')).not.toBeNull();
    expect(compareSnapshotOpen).not.toHaveBeenCalled();
    view.destroy();
  });

  it('冻结快照对比沿用并写回折行偏好', () => {
    const src = readFileSync('src/shell/adapters/compare-table-adapters.ts', 'utf8');
    const snapshot = src.slice(src.indexOf('function mountConflict('), src.indexOf('function mountCompare('));
    expect(snapshot).toContain('onPrefs');
    expect(snapshot).toContain('cv.setWrap(ctx.state.settings.cmpWrap !== false)');
    const disk = src.slice(src.indexOf('function mountCompare('), src.indexOf('function mountTable('));
    expect(disk).toContain("ctx.state.store.setRoute(path, 'text', { lock: true })");
  });
});
