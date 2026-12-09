// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const ipc = vi.hoisted(() => ({
  compareSnapshotOpen: vi.fn(),
  compareSnapshotDetail: vi.fn(),
  compareSnapshotLines: vi.fn(),
  compareSnapshotClose: vi.fn(async () => undefined),
  compareOpen: vi.fn(),
  compareDetail: vi.fn(),
  compareSnapshotDetailMock: vi.fn(),
}));

vi.mock('../src/common/ipc', async importOriginal => {
  const original = await importOriginal<typeof import('../src/common/ipc')>();
  return { ...original, ...ipc };
});

import { pathCompareSource, snapshotCompareSource } from '../src/compare-view/source';

const block = { aStart: 3, aEnd: 5, bStart: 3, bEnd: 5 };
const labels = { a: '当前编辑', b: '磁盘快照' };

beforeEach(() => {
  vi.clearAllMocks();
  ipc.compareSnapshotClose.mockResolvedValue(undefined);
});
afterEach(() => vi.restoreAllMocks());

describe('snapshotCompareSource', () => {
  it('freezes both sides at open and reads every later window from the frozen session', async () => {
    ipc.compareSnapshotOpen.mockResolvedValue({
      sessionId: 's1', binary: false, degraded: false, pdfUnsupported: false, blocks: [],
      metaA: { path: '', label: '当前编辑', encoding: 'UTF-8', bom: '-', eol: '-', lines: 5, len: 20 },
      metaB: { path: 'C:\\a.md', label: '磁盘快照', encoding: 'UTF-8', bom: 'none', eol: 'LF', lines: 5, len: 20 },
    });
    ipc.compareSnapshotLines.mockResolvedValue({ lines: [{ no: 3, text: 'frozen' }], total: 5 });
    ipc.compareSnapshotDetail.mockResolvedValue([[{ no: 4, text: 'edited' }], [{ no: 4, text: 'disk' }]]);
    const source = snapshotCompareSource('edited', 'C:\\a.md', labels);

    await source.open();
    expect(ipc.compareSnapshotOpen).toHaveBeenCalledWith('edited', 'C:\\a.md', { aLabel: '当前编辑', bLabel: '磁盘快照' });
    expect(await source.equalLines(block, 'a')).toEqual({ lines: [{ no: 3, text: 'frozen' }], total: 5 });
    expect(ipc.compareSnapshotLines).toHaveBeenCalledWith('s1', 'a', 3, 5);
    const [a, b] = await source.detail(block);
    expect(a.map(line => line.text)).toEqual(['edited']);
    expect(b.map(line => line.text)).toEqual(['disk']);
    // 文本行没有码点级分类：补成等值内容，而不是伪报成某种差异。
    expect(a[0]).toMatchObject({ lineCat: null, spans: [{ cat: 'content', eq: true }] });
  });

  it('disables jumping and input polling because nothing on disk can be followed', async () => {
    ipc.compareSnapshotOpen.mockResolvedValue({
      sessionId: 's2', binary: false, degraded: false, pdfUnsupported: false, blocks: [],
      metaA: { path: '', label: '', encoding: '', bom: '-', eol: '-', lines: 0, len: 0 },
      metaB: { path: 'C:\\a.md', label: '', encoding: '', bom: '-', eol: '-', lines: 0, len: 0 },
    });
    const source = snapshotCompareSource('x', 'C:\\a.md', labels);
    await source.open();
    expect(source.canJump).toBe(false);
    expect(source.pollsInputs).toBe(false);
    // 内存侧没有可写路径、也没有字节层：规范化/编码另存不可用，BOM 等徽标不与磁盘侧比较
    expect(source.canApply).toBe(false);
    expect(source.bytesA).toBe(false);
    expect(await source.inputState()).toBeNull();
  });

  it('releases the server session exactly once on dispose, and never before open', async () => {
    const source = snapshotCompareSource('x', 'C:\\a.md', labels);
    source.dispose();
    expect(ipc.compareSnapshotClose).not.toHaveBeenCalled();
    ipc.compareSnapshotOpen.mockResolvedValue({
      sessionId: 's3', binary: false, degraded: false, pdfUnsupported: false, blocks: [],
      metaA: { path: '', label: '', encoding: '', bom: '-', eol: '-', lines: 0, len: 0 },
      metaB: { path: 'C:\\a.md', label: '', encoding: '', bom: '-', eol: '-', lines: 0, len: 0 },
    });
    await source.open();
    source.dispose();
    source.dispose();
    expect(ipc.compareSnapshotClose).toHaveBeenCalledTimes(1);
    expect(ipc.compareSnapshotClose).toHaveBeenCalledWith('s3');
  });

  it('closes a session that arrives after dispose ran while open was still in flight, exactly once', async () => {
    let resolveOpen!: (value: unknown) => void;
    ipc.compareSnapshotOpen.mockReturnValue(new Promise(resolve => { resolveOpen = resolve; }));
    const source = snapshotCompareSource('x', 'C:\\a.md', labels);
    const opening = source.open();
    source.dispose(); // 会话号还没回来：此刻没有可关的
    expect(ipc.compareSnapshotClose).not.toHaveBeenCalled();
    resolveOpen({
      sessionId: 's4', binary: false, degraded: false, pdfUnsupported: false, blocks: [],
      metaA: { path: '', label: '', encoding: '', bom: '-', eol: '-', lines: 0, len: 0 },
      metaB: { path: 'C:\\a.md', label: '', encoding: '', bom: '-', eol: '-', lines: 0, len: 0 },
    });
    await expect(opening).rejects.toThrow('cmp.snapshotClosed');
    expect(ipc.compareSnapshotClose).toHaveBeenCalledExactlyOnceWith('s4');
    source.dispose(); // 重复销毁不会二次关闭
    expect(ipc.compareSnapshotClose).toHaveBeenCalledTimes(1);
    // 迟到的会话没有被留下来继续用
    await expect(source.detail(block)).rejects.toThrow('cmp.snapshotClosed');
  });
});

describe('pathCompareSource', () => {
  it('keeps the disk-backed behaviour: jumpable, polled, and read by path', async () => {
    ipc.compareOpen.mockResolvedValue({
      binary: false, inputState: { aMtimeMs: 1, aSize: 1, bMtimeMs: 1, bSize: 1 }, blocks: [],
      metaA: { path: 'C:\\a' }, metaB: { path: 'C:\\b' }, encMarksA: [], encMarksB: [], degraded: false,
      officeA: null, officeB: null, revisions: false, pdfUnsupported: false,
    });
    ipc.compareDetail.mockResolvedValue([[{ no: 1, text: 'a' }], [{ no: 1, text: 'b' }]]);
    const source = pathCompareSource({ pathA: 'C:\\a', pathB: 'C:\\b', formula: true, extended: false });
    await source.open();
    expect(source.canJump).toBe(true);
    expect(source.pollsInputs).toBe(true);
    expect(source.canApply).toBe(true);
    expect(source.bytesA).toBe(true);
    await source.detail(block);
    expect(ipc.compareDetail).toHaveBeenCalledWith('C:\\a', 'C:\\b', 3, 5, 3, 5, true, false);
  });
});
