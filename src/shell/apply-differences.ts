// apply-differences —— 从冻结比较会话只取回选中段落到当前可编辑文本 / Markdown 源码。
// CSV/TSV 仅允许比较；局部恢复本身不写盘、也不暂停原有自动保存或关闭时保存。
import { required } from '../common/required';
import {
  applyItemsToText,
  createChangePreview,
  validateSelection,
  type ChangePreview,
  type ChangePreviewItem,
  type ChangeSourceRef,
} from '../common/change-preview';
import { t as $t } from '../common/i18n';

export interface DiffBlockSpan {
  readonly kind: 'equal' | 'replace' | 'insert' | 'delete';
  /** 1 基闭区间（空侧 end < start），A 为当前编辑，B 为参考基准（磁盘 / 历史）。 */
  readonly aStart: number;
  readonly aEnd: number;
  readonly bStart: number;
  readonly bEnd: number;
}

function lineStartOffsets(text: string): number[] {
  const starts = [0];
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '\n') starts.push(i + 1);
  }
  return starts;
}

function rangeForLines(text: string, starts: number[], fromLine: number, toLine: number): { from: number; to: number } {
  const count = starts.length;
  if (toLine < fromLine) {
    const lineIdx = Math.max(0, Math.min(count, fromLine - 1));
    const at = lineIdx >= count ? text.length : required(starts[lineIdx]);
    return { from: at, to: at };
  }
  const sIdx = Math.max(0, fromLine - 1);
  const eIdx = toLine;
  const from = sIdx >= count ? text.length : required(starts[sIdx]);
  const to = eIdx >= count ? text.length : required(starts[eIdx]);
  return { from, to };
}

export function buildLineDiffPreview(params: {
  previewId: string;
  currentText: string;
  referenceText: string;
  blocks: readonly DiffBlockSpan[];
  currentRef: ChangeSourceRef;
  referenceRef: ChangeSourceRef;
  readOnly?: boolean;
  isTable?: boolean;
  degraded?: boolean;
}): ChangePreview {
  const targetPolicy = params.readOnly || params.isTable || params.degraded ? 'readonly' : 'singleDoc';
  const reason = params.degraded
    ? 'PREVIEW_DEGRADED'
    : params.isTable
      ? 'TABLE_COMPARE_ONLY'
      : params.readOnly
        ? 'TARGET_READONLY'
        : undefined;
  const aStarts = lineStartOffsets(params.currentText);
  const bStarts = lineStartOffsets(params.referenceText);
  const items: ChangePreviewItem[] = [];
  let seq = 0;
  for (const b of params.blocks) {
    if (b.kind === 'equal') continue;
    const aRange = rangeForLines(params.currentText, aStarts, b.aStart, b.aEnd);
    const bRange = rangeForLines(params.referenceText, bStarts, b.bStart, b.bEnd);
    items.push({
      id: `diff-${++seq}`,
      filePath: params.currentRef.path,
      from: aRange.from,
      to: aRange.to,
      line: Math.max(1, b.aStart),
      col: 1,
      beforeText: params.currentText.slice(aRange.from, aRange.to),
      afterText: params.referenceText.slice(bRange.from, bRange.to),
      selectable: targetPolicy === 'singleDoc',
      ...(reason ? { reason } : {}),
    });
  }
  return createChangePreview({
    previewId: params.previewId,
    direction: 'toCurrent',
    sourceRefs: [params.currentRef, params.referenceRef],
    items,
    selectedIds: [],
    targetPolicy,
    degraded: params.degraded,
    reason,
  });
}

/** 差异块与两侧文本是否仍然对得上：所有「相同」块在两侧文本里的行区间内容必须一致。
 *  对比视图被重建或基准未刷新时，块里的行号会与最新文本错位，继续取回会把文本写到错误位置。 */
export function equalBlocksHold(
  currentText: string,
  referenceText: string,
  blocks: readonly DiffBlockSpan[],
): boolean {
  const aStarts = lineStartOffsets(currentText);
  const bStarts = lineStartOffsets(referenceText);
  return blocks.every(b => {
    if (b.kind !== 'equal') return true;
    const a = rangeForLines(currentText, aStarts, b.aStart, b.aEnd);
    const r = rangeForLines(referenceText, bStarts, b.bStart, b.bEnd);
    return currentText.slice(a.from, a.to) === referenceText.slice(r.from, r.to);
  });
}

export interface ApplyDifferencesOptions {
  preview: ChangePreview;
  selectedIds: readonly string[];
  currentText: string;
  currentRefs: Readonly<Record<string, ChangeSourceRef | undefined>>;
  autoSaveTarget?: 'sidecar' | 'file';
  autoSaveSec?: number;
  confirmDirectAutosave?: () => Promise<boolean>;
  /** 单次事务写入目标编辑器（可一次撤销）；本函数自身绝不写盘。 */
  applyTransaction: (nextText: string, count: number) => void;
}

export async function applySelectedDifferences(
  opts: ApplyDifferencesOptions,
): Promise<{ ok: true; nextText: string; count: number; autosaveNoticeShown: boolean } | { ok: false; reason: string }> {
  const checked = validateSelection(opts.preview, opts.selectedIds, opts.currentRefs);
  if (!checked.ok) return checked;
  const computed = applyItemsToText(opts.currentText, checked.items);
  if (!computed.ok) return computed;

  let autosaveNoticeShown = false;
  if (opts.autoSaveTarget === 'file' && (opts.autoSaveSec ?? 0) > 0) {
    autosaveNoticeShown = true;
    const notice = $t('diff.autosaveNotice');
    const allowed = opts.confirmDirectAutosave ? await opts.confirmDirectAutosave() : Boolean(notice);
    if (!allowed) return { ok: false, reason: 'CANCELLED' };
    // 等待确认期间若外部或编辑器状态变化，须重新校验。
    const rechecked = validateSelection(opts.preview, opts.selectedIds, opts.currentRefs);
    if (!rechecked.ok) return rechecked;
  }
  opts.applyTransaction(computed.text, computed.count);
  return { ok: true, nextText: computed.text, count: computed.count, autosaveNoticeShown };
}
