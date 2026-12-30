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

describe('compare-apply-controller: 冲突对比同步存活 MarkdownKernel 与连续叠加取回 (US2)', () => {
  it('syncTargetDocumentMemory 同步更新存活可编辑 MarkdownKernel、清空温内核缓存且支持 Ctrl+Z 一步撤销', async () => {
    const { MarkdownKernel } = await import('../src/markdown-view/pm/kernel');
    const { parseMarkdown } = await import('../src/markdown-view/pm/markdown-parser');
    const { serializeMarkdown } = await import('../src/markdown-view/pm/markdown-writer');
    const { syncTargetDocumentMemory } = await import('../src/shell/adapters/compare-apply-controller');

    const targetPath = 'C:\\docs\\note.md';
    const initialSource = 'line1-local\n\nline2-local\n';
    const kernel = new MarkdownKernel({
      source: initialSource,
      doc: parseMarkdown(initialSource),
      write: serializeMarkdown,
      mode: 'wysiwyg',
      readOnly: false,
    });
    const discard = vi.fn();
    const setDirty = vi.fn();
    const setTabDirty = vi.fn();
    const changed = vi.fn();
    const session = { sessionId: 'sess-1', revision: 1 };

    const ctx = {
      state: {
        store: {
          tabs: [{ path: targetPath, route: 'text', language: 'Markdown', scroll: 0 }],
          activeIndex: 0,
          open: vi.fn(),
          activate: vi.fn(),
        },
        settings: {},
        tabLock: new Set<string>(),
        conflictCompareText: new Map<string, string>(),
      },
      docs: {
        store: {
          ensure: () => session,
          get: () => session,
          getMarkdownContent: (p: string) => (p === targetPath ? { kind: 'rich', kernel } : undefined),
          clearMarkdownContent: vi.fn(),
          buffers: new Map(),
          recovery: new Map(),
          readonly: new Set<string>(),
          sizes: new Map<string, number>(),
          changed,
          setDirty,
        },
        markdownKernels: { discard },
        noteLoaded: vi.fn(),
        currentEncoding: vi.fn(async () => 'UTF-8'),
      },
      chrome: { setTabDirty },
    } as never;

    // 第一次局部取回
    await syncTargetDocumentMemory(ctx, targetPath, 'line1-disk\n\nline2-local\n');
    expect(kernel.getMarkdown()).toContain('line1-disk');
    expect(kernel.getMarkdown()).toContain('line2-local');
    expect(discard).toHaveBeenCalledWith(targetPath);
    expect(setDirty).toHaveBeenCalledWith(targetPath, true);
    expect(setTabDirty).toHaveBeenCalledWith(targetPath, true);

    // 同一会话内连续第二次叠加取回（不得覆盖第一次结果）
    await syncTargetDocumentMemory(ctx, targetPath, 'line1-disk\n\nline2-disk\n');
    expect(kernel.getMarkdown()).toContain('line1-disk');
    expect(kernel.getMarkdown()).toContain('line2-disk');

    // 一步撤销回到第一次取回后的状态，再撤销一步回到最初本地内容
    expect(kernel.undo()).toBe(true);
    expect(kernel.getMarkdown()).toContain('line1-disk');
    expect(kernel.getMarkdown()).toContain('line2-local');

    expect(kernel.undo()).toBe(true);
    expect(kernel.getMarkdown()).toContain('line1-local');
    expect(kernel.getMarkdown()).toContain('line2-local');
    kernel.destroy();
  });
});
