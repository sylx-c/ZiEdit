// @vitest-environment jsdom
import { expect, it, vi } from 'vitest';
const mock = vi.hoisted(() => ({
  search: vi.fn(), cancel: vi.fn(), save: vi.fn(), choose: vi.fn(), unlisten: vi.fn(),
  searchOpen: vi.fn(), searchNext: vi.fn(), searchCancel: vi.fn(), clipboard: vi.fn(),
}));
vi.mock('../src/common/ipc', () => ({
  findInFiles: mock.search, findCancel: mock.cancel, textSave: mock.save,
  searchOpen: mock.searchOpen, searchNext: mock.searchNext, searchCancel: mock.searchCancel,
  textTargetVersion: async () => ({ absent: true, len: 0, modifiedMs: 0, name: 'results.txt' }),
}));
vi.mock('../src/common/clipboard', () => ({ writeClipboardText: mock.clipboard }));
vi.mock('@tauri-apps/api/event', () => ({ listen: async () => mock.unlisten }));
vi.mock('@tauri-apps/plugin-dialog', () => ({ save: mock.choose }));
import { createSearchResultsPanel, findInFilesPanel } from '../src/shell/panels';
import { SearchSession } from '../src/shell/search-session';
import { t } from '../src/common/i18n';

const tick = () => new Promise(resolve => setTimeout(resolve, 0));
it('取消后保留部分结果与限制，导出完整状态和查询条件', async () => {
  let finish!: (value: unknown) => void;
  mock.search.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
  mock.cancel.mockResolvedValue(undefined);
  mock.choose.mockResolvedValue('results.txt');
  mock.save.mockResolvedValue({ len: 120, modifiedMs: 1 });
  const open = vi.fn();
  const panel = findInFilesPanel('root', open);
  panel.querySelector<HTMLInputElement>('.fif-needle')!.value = 'cat';
  panel.querySelector<HTMLInputElement>('.fif-glob')!.value = '*.txt';
  const buttons = Array.from(panel.querySelectorAll('button'));
  buttons.find(btn => btn.textContent === t('fif.search'))!.click();
  await tick();
  expect(mock.search).toHaveBeenCalledWith('root', 'cat', expect.anything(), expect.any(String), '*.txt', true);
  buttons.find(btn => btn.textContent === t('common.cancel'))!.click();
  expect(mock.cancel).toHaveBeenCalledWith(mock.search.mock.calls.at(-1)![3]);
  finish({ files: [{ path: 'a.txt', hits: [{ line: 3, col: 2, text: 'cat' }] }], scanned: 8, skipped: [{ path: 'b.bin', reason: 'binary' }], skippedCount: 1, cancelled: true, limits: ['hits-per-file:50'] });
  await tick();
  expect(panel.querySelector('.fif-status')!.textContent).toContain(t('fif.cancelled'));
  expect(panel.querySelector('.fif-status')!.textContent).toContain(t('fif.incomplete'));
  panel.querySelector<HTMLElement>('.fif-hit')!.click();
  expect(open).toHaveBeenCalledWith('a.txt', 3);
  buttons.find(btn => btn.textContent === t('fif.export'))!.click();
  await tick();
  expect(mock.save).toHaveBeenCalledWith('results.txt', expect.stringContaining('a.txt:3:2: cat'), 'UTF-8', 0, {
    len: 0, modifiedMs: 0, version: { absent: true, len: 0, modifiedMs: 0, name: 'results.txt' },
  });
  expect(mock.save.mock.calls.at(-1)![1]).toContain('*.txt');
  expect(mock.unlisten).toHaveBeenCalled();
  panel.dispose();
  panel.remove();
});

it('遵守 .gitignore：默认勾选，取消勾选后按全量搜索', async () => {
  mock.search.mockResolvedValue({ files: [], scanned: 0, skipped: [], skippedCount: 0, limits: [], cancelled: false });
  const panel = findInFilesPanel('root', () => {});
  const boxes = Array.from(panel.querySelectorAll<HTMLInputElement>('label.tv-bar-cb input[type="checkbox"]'));
  const git = boxes[boxes.length - 1]!;
  expect(git.title).toBe(t('fif.respectGitignoreTip'));
  expect(git.checked).toBe(true);
  panel.querySelector<HTMLInputElement>('.fif-needle')!.value = 'cat';
  const run = async () => {
    Array.from(panel.querySelectorAll('button')).find(btn => btn.textContent === t('fif.search'))!.click();
    await tick();
  };
  await run();
  expect(mock.search.mock.calls.at(-1)!.slice(4)).toEqual(['*', true]);
  git.checked = false;
  await run();
  expect(mock.search.mock.calls.at(-1)!.slice(4)).toEqual(['*', false]);
  panel.dispose();
  panel.remove();
});

it('关闭面板后取消后台任务，迟到结果不再修改面板', async () => {
  let finish!: (value: unknown) => void;
  mock.search.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
  const panel = findInFilesPanel('root', () => {});
  panel.querySelector<HTMLInputElement>('.fif-needle')!.value = 'cat';
  Array.from(panel.querySelectorAll('button')).find(btn => btn.textContent === t('fif.search'))!.click();
  await tick();
  panel.dispose();
  const before = panel.querySelector('.fif-result')!.textContent;
  finish({ files: [], scanned: 8, skipped: [], skippedCount: 0, limits: [], cancelled: true });
  await tick();
  expect(panel.querySelector('.fif-result')!.textContent).toBe(before);
  expect(mock.cancel).toHaveBeenCalled();
});

it('分页搜索面板支持三批续取、收起恢复、迟到请求拒绝、来源标注、勾选复制导出与取消不完整标记', async () => {
  mock.searchOpen.mockReset();
  mock.searchNext.mockReset();
  mock.searchCancel.mockReset();
  mock.save.mockReset();
  mock.clipboard.mockReset();
  mock.choose.mockResolvedValue('paged-results.txt');
  mock.save.mockResolvedValue({ len: 100, modifiedMs: 1 });
  mock.searchCancel.mockResolvedValue(true);

  const session = new SearchSession();
  const open = vi.fn();
  const panel = createSearchResultsPanel({
    root: 'root',
    session,
    getSources: () => [{ path: 'draft://1', origin: 'memory', content: 'hit one\nhit two' }],
    onOpen: open,
  });
  document.body.appendChild(panel);

  // 第 1 批
  mock.searchOpen.mockImplementationOnce(async req => ({
    queryId: req.queryId, generation: req.generation,
    hits: [{ path: 'draft://1', origin: 'memory', line: 1, col: 1, fromByte: 0, toByte: 3, matchText: 'hit', context: 'hit 1' }],
    skipped: [{ path: 'skip.bin', reason: 'binary' }], skippedCount: 1,
    filesScanned: 2, filesMatched: 1, linesMatched: 1, hitsMatched: 1,
    limits: [], complete: false, cancelled: false, expired: false,
    cursor: { token: 1, fileIndex: 0, lineNo: 1, hitInLine: 1 },
  }));
  panel.querySelector<HTMLInputElement>('.fif-needle')!.value = 'hit';
  const btn = (label: string) => Array.from(panel.querySelectorAll('button')).find(b => b.textContent === label)!;
  btn(t('fif.search')).click();
  await tick();
  expect(panel.querySelector('.fif-filehead')!.textContent).toContain(t('fif.originMemory'));
  expect(panel.querySelector('.fif-skipped')!.textContent).toContain('skip.bin');

  // 收起并模拟滚动位置保存与恢复
  const resEl = panel.querySelector<HTMLElement>('.fif-result')!;
  resEl.scrollTop = 42;
  panel.hide();
  expect(panel.hidden).toBe(true);
  panel.restore();
  expect(panel.hidden).toBe(false);
  expect(resEl.scrollTop).toBe(42);

  // 第 2 批与第 3 批续取
  mock.searchNext.mockImplementationOnce(async (queryId, generation) => ({
    queryId, generation,
    hits: [{ path: 'draft://1', origin: 'memory', line: 1, col: 5, fromByte: 4, toByte: 7, matchText: 'hit', context: 'hit 2' }],
    skipped: [], skippedCount: 1,
    filesScanned: 2, filesMatched: 1, linesMatched: 1, hitsMatched: 2,
    limits: [], complete: false, cancelled: false, expired: false,
    cursor: { token: 2, fileIndex: 0, lineNo: 1, hitInLine: 2 },
  }));
  btn(t('fif.loadMore')).click();
  await tick();
  expect(panel.querySelectorAll('.fif-hit').length).toBe(2);

  mock.searchNext.mockImplementationOnce(async (queryId, generation) => ({
    queryId, generation,
    hits: [{ path: 'draft://1', origin: 'memory', line: 2, col: 1, fromByte: 8, toByte: 11, matchText: 'hit', context: 'hit 3' }],
    skipped: [], skippedCount: 1,
    filesScanned: 2, filesMatched: 1, linesMatched: 2, hitsMatched: 3,
    limits: [], complete: true, cancelled: false, expired: false,
    cursor: null,
  }));
  btn(t('fif.loadMore')).click();
  await tick();
  expect(panel.querySelectorAll('.fif-hit').length).toBe(3);

  // 勾选第 2 条并复制/导出
  panel.querySelectorAll<HTMLInputElement>('.fif-hit input[type="checkbox"]')[1]!.click();
  btn(t('fif.copySelected')).click();
  await tick();
  expect(mock.clipboard).toHaveBeenCalledWith(expect.stringContaining('[memory] draft://1:1:5: hit 2'));
  panel.querySelectorAll<HTMLElement>('.fif-hit')[1]!.click();
  expect(open).toHaveBeenCalledWith('draft://1', 1);

  // 新查询发起后旧请求的晚到回执被拒绝
  let lateResolve!: (value: unknown) => void;
  mock.searchOpen.mockImplementationOnce(() => new Promise(resolve => { lateResolve = resolve; }));
  const oldGen = session.current!.generation;
  const oldQuery = session.current!.queryId;
  btn(t('fif.search')).click();
  await tick();
  btn(t('common.cancel')).click();
  await tick();
  expect(mock.searchCancel).toHaveBeenCalled();
  lateResolve({
    queryId: oldQuery, generation: oldGen,
    hits: [{ path: 'stale.txt', origin: 'disk', line: 9, col: 1, fromByte: 0, toByte: 3, matchText: 'hit', context: 'STALE' }],
    skipped: [], skippedCount: 0,
    filesScanned: 1, filesMatched: 1, linesMatched: 1, hitsMatched: 1,
    limits: [], complete: true, cancelled: false, expired: false, cursor: null,
  });
  await tick();
  expect(panel.querySelector('.fif-result')!.textContent).not.toContain('STALE');

  // 取消后导出带 incomplete=true 标记；清空历史不写盘
  const exported = session.formatExport();
  expect(exported).toContain('cancelled=true');
  expect(exported).toContain('incomplete=true');
  expect(session.recent.length).toBeGreaterThan(0);
  btn(t('fif.clearHistory')).click();
  expect(session.recent.length).toBe(0);
  expect(mock.save).not.toHaveBeenCalled();

  panel.dispose();
  panel.remove();
});
