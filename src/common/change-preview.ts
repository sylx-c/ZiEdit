// change-preview —— 单文档局部恢复与单/跨文件批量替换共用的冻结差异预览与选区校验。

import { required } from './required';

export type ChangeOrigin = 'memory' | 'disk' | 'history';

export interface ChangeSourceRef {
  readonly path: string;
  readonly origin: ChangeOrigin;
  readonly versionKey: string;
  readonly sessionId?: number;
  readonly pathEpoch?: number;
  readonly revision?: number;
  readonly saveEpoch?: number;
  readonly digest?: string;
}

export interface ChangePreviewItem {
  readonly id: string;
  readonly filePath: string;
  /** UTF-16 半开区间 [from, to)，相对应用目标原文。 */
  readonly from: number;
  readonly to: number;
  readonly line?: number;
  readonly col?: number;
  readonly beforeText: string;
  readonly afterText: string;
  readonly selectable: boolean;
  readonly reason?: string;
}

export type ChangeTargetPolicy = 'singleDoc' | 'multiFile' | 'readonly';

export interface ChangePreview {
  readonly previewId: string;
  readonly direction: 'toCurrent' | 'applyReplace';
  readonly sourceRefs: readonly ChangeSourceRef[];
  readonly items: readonly ChangePreviewItem[];
  readonly selectedIds: readonly string[];
  readonly targetPolicy: ChangeTargetPolicy;
  readonly degraded?: boolean;
  readonly reason?: string;
}

export type SelectionValidation =
  | { readonly ok: true; readonly items: readonly ChangePreviewItem[] }
  | { readonly ok: false; readonly reason: string };

export function createChangePreview(input: {
  previewId: string;
  direction: ChangePreview['direction'];
  sourceRefs: readonly ChangeSourceRef[];
  items: readonly ChangePreviewItem[];
  selectedIds?: readonly string[];
  targetPolicy: ChangeTargetPolicy;
  degraded?: boolean;
  reason?: string;
}): ChangePreview {
  return Object.freeze({
    previewId: input.previewId,
    direction: input.direction,
    sourceRefs: Object.freeze(input.sourceRefs.map(r => Object.freeze({ ...r }))),
    items: Object.freeze(input.items.map(i => Object.freeze({ ...i }))),
    selectedIds: Object.freeze([...(input.selectedIds ?? input.items.filter(i => i.selectable).map(i => i.id))]),
    targetPolicy: input.targetPolicy,
    ...(input.degraded ? { degraded: true } : {}),
    ...(input.reason ? { reason: input.reason } : {}),
  });
}

export function sameSourceRef(expected: ChangeSourceRef, current: ChangeSourceRef | undefined): boolean {
  if (!current) return false;
  return expected.path === current.path
    && expected.origin === current.origin
    && expected.versionKey === current.versionKey
    && expected.sessionId === current.sessionId
    && expected.pathEpoch === current.pathEpoch
    && expected.revision === current.revision
    && expected.saveEpoch === current.saveEpoch
    && expected.digest === current.digest;
}

/**
 * 校验选中差异项：
 * 1) 非降级、非只读；
 * 2) 全部来源引用与发起时完全一致；
 * 3) 选中项均存在且可选择；
 * 4) 同一文件内选中的 [from, to) 半开区间互不重叠。
 * 通过时按文件内 from 降序返回，供调用方从后向前单次事务应用。
 */
export function validateSelection(
  preview: ChangePreview,
  selectedIds: readonly string[],
  currentRefs: Readonly<Record<string, ChangeSourceRef | undefined>>,
): SelectionValidation {
  if (preview.degraded) return { ok: false, reason: preview.reason ?? 'PREVIEW_DEGRADED' };
  if (preview.targetPolicy === 'readonly') return { ok: false, reason: preview.reason ?? 'TARGET_READONLY' };
  for (const ref of preview.sourceRefs) {
    const key = `${ref.origin}:${ref.path}`;
    const cur = currentRefs[key] ?? currentRefs[ref.path];
    if (!sameSourceRef(ref, cur)) return { ok: false, reason: 'PREVIEW_STALE' };
  }
  const byId = new Map(preview.items.map(item => [item.id, item]));
  const picked: ChangePreviewItem[] = [];
  const seen = new Set<string>();
  for (const id of selectedIds) {
    if (seen.has(id)) continue;
    seen.add(id);
    const item = byId.get(id);
    if (!item) return { ok: false, reason: 'ITEM_NOT_FOUND' };
    if (!item.selectable) return { ok: false, reason: item.reason ?? 'ITEM_UNSELECTABLE' };
    picked.push(item);
  }
  if (picked.length === 0) return { ok: false, reason: 'NO_SELECTION' };

  const byFile = new Map<string, ChangePreviewItem[]>();
  for (const item of picked) {
    if (item.from < 0 || item.to < item.from) return { ok: false, reason: 'INVALID_RANGE' };
    const list = byFile.get(item.filePath) ?? [];
    list.push(item);
    byFile.set(item.filePath, list);
  }
  const ordered: ChangePreviewItem[] = [];
  for (const list of byFile.values()) {
    list.sort((a, b) => a.from - b.from || a.to - b.to);
    for (let i = 1; i < list.length; i++) {
      const prev = required(list[i - 1]);
      const cur = required(list[i]);
      // 允许不重叠的相邻零宽，拒绝任何区间交叉或同一零宽重复插入
      if (prev.to > cur.from || (prev.from === prev.to && cur.from === cur.to && prev.from === cur.from)) {
        return { ok: false, reason: 'OVERLAPPING_RANGE' };
      }
    }
    for (let i = list.length - 1; i >= 0; i--) ordered.push(required(list[i]));
  }
  return { ok: true, items: ordered };
}

/** 复核原文片段后由后向前单次重建文本（不改动未选区域）。 */
export function applyItemsToText(
  text: string,
  items: readonly ChangePreviewItem[],
): { ok: true; text: string; count: number } | { ok: false; reason: string } {
  const ordered = [...items].sort((a, b) => b.from - a.from || b.to - a.to);
  for (let i = 1; i < ordered.length; i++) {
    const later = required(ordered[i - 1]);
    const earlier = required(ordered[i]);
    if (earlier.to > later.from) return { ok: false, reason: 'OVERLAPPING_RANGE' };
  }
  let out = text;
  for (const item of ordered) {
    if (item.to > out.length || out.slice(item.from, item.to) !== item.beforeText) {
      return { ok: false, reason: 'TEXT_MISMATCH' };
    }
    out = out.slice(0, item.from) + item.afterText + out.slice(item.to);
  }
  return { ok: true, text: out, count: ordered.length };
}
