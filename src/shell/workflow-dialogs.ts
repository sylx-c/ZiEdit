// workflow-dialogs —— 可复用的单文档替换预览、远程图三态授权、资源清单、文本清洗、章节拆分与导出审查对话框。
import {
  applyItemsToText,
  validateSelection,
  type ChangePreview,
  type ChangeSourceRef,
} from '../common/change-preview';
import { BUILTIN_LAYOUT_PRESETS, DEFAULT_LAYOUT_PRESET, type ExportFormat, type LayoutPreset } from '../common/export-layout';
import { t, tf } from '../common/i18n';
import type { AssetInspectionReport } from '../markdown-view/asset-refs';
import { planChapterSplit, type ChapterSplitPlan } from '../markdown-view/chapters';
import { buildReplacePreview, type ReplaceOpts } from '../text-view/replace';
import {
  cleanLines,
  dedupeLinesKeepFirst,
  extractDuplicateLines,
  reverseLines,
  sortLinesNatural,
} from '../text-view/transform';
import type { RemoteImageDecision } from './adapters/remote-image-prompt';
import { overlayDialog, type OverlayMask } from './chrome';
import { buildExportReview, type ExportReviewSnapshot } from './export-review';

function mkBtn(label: string, primary: boolean, onClick: () => void): HTMLButtonElement {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'dlg-btn' + (primary ? ' primary' : '');
  btn.textContent = label;
  btn.addEventListener('click', onClick);
  return btn;
}

function mkActions(...buttons: HTMLButtonElement[]): HTMLDivElement {
  const row = document.createElement('div');
  row.className = 'ov-row';
  row.style.cssText = 'display:flex;gap:8px;justify-content:flex-end;margin-top:12px;flex-wrap:wrap';
  row.append(...buttons);
  return row;
}

/** 1) 单文档逐项勾选替换差异预览：取消零变化，应用走单次验证重建结果。 */
export function openReplacePreviewDialog(input: {
  text: string;
  sourceRef: ChangeSourceRef;
  opts: ReplaceOpts & { previewId: string; readOnly?: boolean };
  getCurrentRef: () => ChangeSourceRef | undefined;
  onApply: (nextText: string, count: number) => void;
}): OverlayMask {
  const preview: ChangePreview = buildReplacePreview(input.text, input.sourceRef, input.opts);
  const selected = new Set(preview.selectedIds);
  const body = document.createElement('div');
  body.className = 'ov-body replace-preview-dlg';
  const status = document.createElement('div');
  status.className = 'dlg-status';
  status.setAttribute('role', 'status');
  status.textContent = `${selected.size}/${preview.items.length}`;
  const list = document.createElement('div');
  list.className = 'rp-list';
  for (const item of preview.items) {
    const label = document.createElement('label');
    label.className = 'rp-item';
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.checked = selected.has(item.id);
    cb.disabled = !item.selectable;
    cb.addEventListener('change', () => {
      if (cb.checked) selected.add(item.id);
      else selected.delete(item.id);
      status.textContent = `${selected.size}/${preview.items.length}`;
    });
    const text = document.createElement('span');
    text.textContent = `L${item.line ?? '?'}: ${item.beforeText} → ${item.afterText}`;
    label.append(cb, text);
    list.appendChild(label);
  }
  let mask: OverlayMask | null = null;
  const applyBtn = mkBtn(t('common.confirm'), true, () => {
    const checked = validateSelection(preview, Array.from(selected), {
      [`${input.sourceRef.origin}:${input.sourceRef.path}`]: input.getCurrentRef(),
    });
    if (!checked.ok) {
      status.textContent = checked.reason;
      return;
    }
    const computed = applyItemsToText(input.text, checked.items);
    if (!computed.ok) {
      status.textContent = computed.reason;
      return;
    }
    input.onApply(computed.text, computed.count);
    mask?.close();
  });
  applyBtn.disabled = preview.targetPolicy === 'readonly' || preview.items.length === 0;
  const cancelBtn = mkBtn(t('common.cancel'), false, () => mask?.close());
  body.append(status, list, mkActions(cancelBtn, applyBtn));
  mask = overlayDialog(t('act.replace'), body, () => void 0);
  document.body.appendChild(mask);
  return mask;
}

/** 2) 远程图片三态授权对话框：继续阻止 / 仅本次打开 / 始终允许。 */
export function openRemoteImageDecisionDialog(message: string, title = t('md.remoteImagesTitle')): Promise<RemoteImageDecision> {
  return new Promise(resolve => {
    let settled = false;
    let mask: OverlayMask | null = null;
    const finish = (decision: RemoteImageDecision) => {
      if (settled) return;
      settled = true;
      resolve(decision);
      mask?.close();
    };
    const body = document.createElement('div');
    body.className = 'ov-body remote-img-dlg';
    const p = document.createElement('p');
    p.textContent = message;
    body.append(
      p,
      mkActions(
        mkBtn(t('md.remoteBlock'), false, () => finish('block')),
        mkBtn(t('md.remoteOnce'), false, () => finish('session')),
        mkBtn(t('md.remoteAlways'), true, () => finish('always')),
      ),
    );
    mask = overlayDialog(title, body, () => finish('block'));
    document.body.appendChild(mask);
  });
}

/** 3) 文档图片与附件清单对话框（展示缺失、越界、外部图与去重占用）。 */
export function openAssetInventoryDialog(report: AssetInspectionReport): OverlayMask {
  const body = document.createElement('div');
  body.className = 'ov-body asset-inventory-dlg';
  const summary = document.createElement('div');
  summary.className = 'dlg-status';
  summary.setAttribute('role', 'status');
  summary.textContent = `${report.uniqueLocalPaths.length} · ${report.totalBytes} B · !${report.missing.length + report.outsideBase.length}`;
  const list = document.createElement('ul');
  list.className = 'asset-list';
  for (const ref of report.refs) {
    const li = document.createElement('li');
    li.textContent = `[${ref.state}] ${ref.originalSpelling}`;
    list.appendChild(li);
  }
  let mask: OverlayMask | null = null;
  body.append(summary, list, mkActions(mkBtn(t('common.close'), false, () => mask?.close())));
  mask = overlayDialog(t('wf.assetsTitle'), body, () => void 0);
  document.body.appendChild(mask);
  return mask;
}

export type QuickTransformOp = 'clean' | 'sortNatural' | 'dedupe' | 'duplicates' | 'reverse';

/** 4) 文本清洗与行变换预览对话框：取消零变化，应用仅触发一次结果回调。 */
export function openTextTransformDialog(
  text: string,
  opts: { readOnly?: boolean; onApply?: (nextText: string) => void },
): OverlayMask {
  const body = document.createElement('div');
  body.className = 'ov-body text-transform-dlg';
  const sel = document.createElement('select');
  for (const [val, label] of [
    ['clean', t('wf.transformClean')],
    ['sortNatural', t('wf.transformSort')],
    ['dedupe', t('wf.transformDedupe')],
    ['duplicates', t('wf.transformDupes')],
    ['reverse', t('wf.transformReverse')],
  ] as const) {
    const o = document.createElement('option');
    o.value = val;
    o.textContent = label;
    sel.appendChild(o);
  }
  const preview = document.createElement('textarea');
  preview.readOnly = true;
  preview.rows = 8;
  const compute = (): string => {
    switch (sel.value as QuickTransformOp) {
      case 'sortNatural': return sortLinesNatural(text);
      case 'dedupe': return dedupeLinesKeepFirst(text).text;
      case 'duplicates': return extractDuplicateLines(text);
      case 'reverse': return reverseLines(text);
      default:
        return cleanLines(text, {
          stripControlChars: true,
          trimLineEdges: true,
          removeEmptyLines: true,
          widthMode: 'toHalf',
          addCjkLatinSpace: true,
        });
    }
  };
  preview.value = compute();
  sel.addEventListener('change', () => { preview.value = compute(); });

  let mask: OverlayMask | null = null;
  const applyBtn = mkBtn(t('common.confirm'), true, () => {
    opts.onApply?.(compute());
    mask?.close();
  });
  applyBtn.disabled = opts.readOnly === true || !opts.onApply;
  body.append(sel, preview, mkActions(mkBtn(t('common.cancel'), false, () => mask?.close()), applyBtn));
  mask = overlayDialog(t('wf.transformTitle'), body, () => void 0);
  document.body.appendChild(mask);
  return mask;
}

/** 5) Markdown 按章节拆分预览对话框（列出文件名、冲突与前言保留位置）。 */
export function openChapterSplitDialog(
  source: string,
  level: number,
  onConfirm?: (plan: ChapterSplitPlan) => void,
): OverlayMask {
  const plan = planChapterSplit(source, level);
  const body = document.createElement('div');
  body.className = 'ov-body chapter-split-dlg';
  const list = document.createElement('ul');
  if (plan.files.length === 0) {
    const empty = document.createElement('li');
    empty.textContent = t('chapter.empty');
    list.appendChild(empty);
  } else {
    for (const f of plan.files) {
      const li = document.createElement('li');
      li.textContent = `${f.fileName} · ${f.title}${f.conflict ? ' (!)' : ''}`;
      list.appendChild(li);
    }
  }
  let mask: OverlayMask | null = null;
  const confirmBtn = mkBtn(t('common.confirm'), true, () => {
    onConfirm?.(plan);
    mask?.close();
  });
  confirmBtn.disabled = plan.files.length === 0;
  body.append(list, mkActions(mkBtn(t('common.cancel'), false, () => mask?.close()), confirmBtn));
  mask = overlayDialog(tf('wf.chapterTitle', level), body, () => void 0);
  document.body.appendChild(mask);
  return mask;
}

/** 6) 导出前离线审查与排版预设对话框（远程图片默认严格空选）。 */
export function openExportReviewDialog(input: {
  source: string;
  baseDir: string | null;
  revision: number;
  format: ExportFormat;
  allowFormatSelect?: boolean;
  onConfirm: (result: { format: ExportFormat; review: ExportReviewSnapshot; layout: LayoutPreset; chosenRemoteRefs: string[] }) => void;
}): OverlayMask {
  let format: ExportFormat = input.format;
  let layout: LayoutPreset = DEFAULT_LAYOUT_PRESET;
  const chosenRemote = new Set<string>();
  const body = document.createElement('div');
  body.className = 'ov-body export-review-dlg';
  const controls = document.createElement('div');
  controls.style.cssText = 'display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin-bottom:8px';
  const formatSel = document.createElement('select');
  if (input.allowFormatSelect) {
    for (const fmt of ['html', 'docx', 'pdf'] as const) {
      const o = document.createElement('option');
      o.value = fmt;
      o.textContent = fmt.toUpperCase();
      formatSel.appendChild(o);
    }
    formatSel.value = format;
    const fmtLabel = document.createElement('label');
    fmtLabel.style.cssText = 'display:flex;gap:4px;align-items:center';
    fmtLabel.append(document.createTextNode(t('wf.exportFormat')), formatSel);
    controls.appendChild(fmtLabel);
  }
  const presetSel = document.createElement('select');
  for (const p of BUILTIN_LAYOUT_PRESETS) {
    const o = document.createElement('option');
    o.value = p.presetId;
    o.textContent = p.name;
    presetSel.appendChild(o);
  }
  const presetLabel = document.createElement('label');
  presetLabel.style.cssText = 'display:flex;gap:4px;align-items:center';
  presetLabel.append(document.createTextNode(t('wf.exportLayout')), presetSel);
  controls.appendChild(presetLabel);
  const issuesEl = document.createElement('ul');
  issuesEl.className = 'er-issues';
  const remotesEl = document.createElement('div');
  remotesEl.className = 'er-remotes';
  const rebuild = () => buildExportReview({
    exportId: `exp-${Date.now()}`,
    revision: input.revision,
    source: input.source,
    baseDir: input.baseDir,
    format,
    layout,
  });
  let review = rebuild();
  const render = () => {
    issuesEl.replaceChildren();
    if (review.issues.length === 0) {
      const li = document.createElement('li');
      li.textContent = t('wf.exportNoIssues');
      issuesEl.appendChild(li);
    } else {
      for (const issue of review.issues) {
        const li = document.createElement('li');
        li.textContent = `[${issue.severity}] L${issue.line}: ${issue.message}`;
        issuesEl.appendChild(li);
      }
    }
    remotesEl.replaceChildren();
    if (review.remoteRefs.length > 0) {
      const note = document.createElement('div');
      note.textContent = t('wf.exportRemoteNote');
      remotesEl.appendChild(note);
      for (const url of review.remoteRefs) {
        const label = document.createElement('label');
        label.style.cssText = 'display:flex;gap:6px;align-items:center';
        const cb = document.createElement('input');
        cb.type = 'checkbox';
        cb.checked = chosenRemote.has(url); // 默认严格空选
        cb.addEventListener('change', () => {
          if (cb.checked) chosenRemote.add(url);
          else chosenRemote.delete(url);
        });
        label.append(cb, document.createTextNode(url));
        remotesEl.appendChild(label);
      }
    }
  };
  formatSel.addEventListener('change', () => {
    format = formatSel.value as ExportFormat;
    review = rebuild();
    render();
  });
  presetSel.addEventListener('change', () => {
    layout = BUILTIN_LAYOUT_PRESETS.find(p => p.presetId === presetSel.value) ?? DEFAULT_LAYOUT_PRESET;
    review = rebuild();
    render();
  });
  render();
  let mask: OverlayMask | null = null;
  const confirmBtn = mkBtn(t('common.confirm'), true, () => {
    input.onConfirm({ format, review, layout, chosenRemoteRefs: Array.from(chosenRemote) });
    mask?.close();
  });
  body.append(controls, issuesEl, remotesEl, mkActions(mkBtn(t('common.cancel'), false, () => mask?.close()), confirmBtn));
  mask = overlayDialog(tf('wf.exportReviewTitle', format.toUpperCase()), body, () => void 0);
  document.body.appendChild(mask);
  return mask;
}
