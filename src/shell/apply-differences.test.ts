import { describe, expect, it, vi } from 'vitest';
import { applySelectedDifferences, buildLineDiffPreview, equalBlocksHold } from './apply-differences';
import { validateSelection, type ChangeSourceRef } from '../common/change-preview';

const curRef: ChangeSourceRef = {
  path: 'C:\\notes.md',
  origin: 'memory',
  versionKey: 's1:e0:r3:w1',
  sessionId: 1,
  pathEpoch: 0,
  revision: 3,
  saveEpoch: 1,
};
const diskRef: ChangeSourceRef = {
  path: 'C:\\notes.md',
  origin: 'disk',
  versionKey: 'len:12:digest:abc',
  digest: 'abc',
};

describe('US9 局部差异恢复（apply-differences）', () => {
  it('只取回选中的中间段落，未选前后段落逐字保留', async () => {
    const currentText = 'line1-edited\nline2-edited\nline3-edited\n';
    const referenceText = 'line1-disk\nline2-disk\nline3-disk\n';
    const preview = buildLineDiffPreview({
      previewId: 'pv-1',
      currentText,
      referenceText,
      blocks: [
        { kind: 'replace', aStart: 1, aEnd: 1, bStart: 1, bEnd: 1 },
        { kind: 'replace', aStart: 2, aEnd: 2, bStart: 2, bEnd: 2 },
        { kind: 'replace', aStart: 3, aEnd: 3, bStart: 3, bEnd: 3 },
      ],
      currentRef: curRef,
      referenceRef: diskRef,
    });
    expect(preview.items).toHaveLength(3);
    const applyTransaction = vi.fn();
    const res = await applySelectedDifferences({
      preview,
      selectedIds: ['diff-2'],
      currentText,
      currentRefs: { 'memory:C:\\notes.md': curRef, 'disk:C:\\notes.md': diskRef },
      autoSaveTarget: 'sidecar',
      applyTransaction,
    });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.nextText).toBe('line1-edited\nline2-disk\nline3-edited\n');
      expect(res.count).toBe(1);
      expect(res.autosaveNoticeShown).toBe(false);
    }
    expect(applyTransaction).toHaveBeenCalledOnce();
    expect(applyTransaction).toHaveBeenCalledWith('line1-edited\nline2-disk\nline3-edited\n', 1);
  });

  it('开启自动直写时先提示确认，拒绝零改动，确认期间版本过期则拦截', async () => {
    const currentText = 'a\nb\n';
    const referenceText = 'a\nB\n';
    const preview = buildLineDiffPreview({
      previewId: 'pv-2',
      currentText,
      referenceText,
      blocks: [{ kind: 'replace', aStart: 2, aEnd: 2, bStart: 2, bEnd: 2 }],
      currentRef: curRef,
      referenceRef: diskRef,
    });
    const applyTransaction = vi.fn();
    const denied = await applySelectedDifferences({
      preview,
      selectedIds: ['diff-1'],
      currentText,
      currentRefs: { 'memory:C:\\notes.md': curRef, 'disk:C:\\notes.md': diskRef },
      autoSaveTarget: 'file',
      autoSaveSec: 5,
      confirmDirectAutosave: async () => false,
      applyTransaction,
    });
    expect(denied).toEqual({ ok: false, reason: 'CANCELLED' });
    expect(applyTransaction).not.toHaveBeenCalled();

    const refs: Record<string, ChangeSourceRef> = {
      'memory:C:\\notes.md': curRef,
      'disk:C:\\notes.md': diskRef,
    };
    const staleAfterNotice = await applySelectedDifferences({
      preview,
      selectedIds: ['diff-1'],
      currentText,
      currentRefs: refs,
      autoSaveTarget: 'file',
      autoSaveSec: 5,
      confirmDirectAutosave: async () => {
        refs['disk:C:\\notes.md'] = { ...diskRef, versionKey: 'len:12:digest:changed', digest: 'changed' };
        return true;
      },
      applyTransaction,
    });
    expect(staleAfterNotice).toEqual({ ok: false, reason: 'PREVIEW_STALE' });
    expect(applyTransaction).not.toHaveBeenCalled();
  });

  it('CSV/TSV 只读比较、降级比较与只读目标禁止应用，重叠区间被拒', () => {
    const tablePreview = buildLineDiffPreview({
      previewId: 'pv-tbl',
      currentText: 'a,1\n',
      referenceText: 'a,2\n',
      blocks: [{ kind: 'replace', aStart: 1, aEnd: 1, bStart: 1, bEnd: 1 }],
      currentRef: curRef,
      referenceRef: diskRef,
      isTable: true,
    });
    expect(tablePreview.targetPolicy).toBe('readonly');
    expect(validateSelection(tablePreview, ['diff-1'], {
      'memory:C:\\notes.md': curRef, 'disk:C:\\notes.md': diskRef,
    })).toEqual({ ok: false, reason: 'TABLE_COMPARE_ONLY' });

    const degradedPreview = buildLineDiffPreview({
      previewId: 'pv-deg',
      currentText: 'a\n',
      referenceText: 'b\n',
      blocks: [{ kind: 'replace', aStart: 1, aEnd: 1, bStart: 1, bEnd: 1 }],
      currentRef: curRef,
      referenceRef: diskRef,
      degraded: true,
    });
    expect(validateSelection(degradedPreview, ['diff-1'], {
      'memory:C:\\notes.md': curRef, 'disk:C:\\notes.md': diskRef,
    })).toEqual({ ok: false, reason: 'PREVIEW_DEGRADED' });

    const overlap = validateSelection({
      previewId: 'pv-ov',
      direction: 'applyReplace',
      sourceRefs: [curRef],
      items: [
        { id: '1', filePath: curRef.path, from: 0, to: 4, beforeText: 'abcd', afterText: 'X', selectable: true },
        { id: '2', filePath: curRef.path, from: 2, to: 5, beforeText: 'cde', afterText: 'Y', selectable: true },
      ],
      selectedIds: ['1', '2'],
      targetPolicy: 'singleDoc',
    }, ['1', '2'], { 'memory:C:\\notes.md': curRef });
    expect(overlap).toEqual({ ok: false, reason: 'OVERLAPPING_RANGE' });
  });

  it('equalBlocksHold：相同块在两侧文本里必须真的相同，对比基准错位即判过期', () => {
    const blocks = [
      { kind: 'equal', aStart: 1, aEnd: 1, bStart: 1, bEnd: 1 },
      { kind: 'replace', aStart: 2, aEnd: 2, bStart: 2, bEnd: 2 },
      { kind: 'equal', aStart: 3, aEnd: 3, bStart: 3, bEnd: 3 },
    ] as const;
    expect(equalBlocksHold('head\nold\ntail\n', 'head\nnew\ntail\n', blocks)).toBe(true);
    // 目标侧最新内容与对比视图里的文本不一致（视图被重建或基准未刷新）：第 3 行不再相同，必须拒绝取回
    expect(equalBlocksHold('head\nold\nmoved\n', 'head\nnew\ntail\n', blocks)).toBe(false);
    // 行数对不上的"相同块"同样视为过期
    expect(equalBlocksHold('head\nold\ntail\n', 'head\nnew\ntail\nx\n', [{ kind: 'equal', aStart: 3, aEnd: 3, bStart: 3, bEnd: 4 } as const])).toBe(false);
    // 没有相同块时无从核对，按未过期放行
    expect(equalBlocksHold('a\n', 'b\n', [{ kind: 'replace', aStart: 1, aEnd: 1, bStart: 1, bEnd: 1 } as const])).toBe(true);
  });
});
