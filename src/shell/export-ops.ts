import { isSourceView } from './view-capabilities';
// export-ops —— Markdown 导出（DOCX / PDF）按需模块：仅在用户触发导出时动态加载。

import { exportMarkdownDocx, exportMarkdownHtml, exportMarkdownPdf, revealInDir, textReadAll, type ExportResult } from '../common/ipc';
import { DEFAULT_LAYOUT_PRESET, type ExportFormat, type LayoutPreset } from '../common/export-layout';
import { buildExportReview } from './export-review';
import { errorText, getLang, t as $t, tf as $tf } from '../common/i18n';
import { dirOf, isRealFilePath, joinPath } from '../common/paths';
import { dlgAlert, flash, overlayDialog, type OverlayMask } from './chrome';
import type { DocumentSession } from './document-session';
import type { FileOpsCtx } from './file-ops';

/** 导出告警（后端 `CODE:明细`）→ 文案；未知代码原样保留（不丢信息）。 */
const EXPORT_WARNING_KEYS: Record<string, string> = {
  IMG_MISSING: 'export.warn.imgMissing',
  IMG_FORBIDDEN: 'export.warn.imgForbidden',
  IMG_TOO_LARGE: 'export.warn.imgTooLarge',
  IMG_UNSUPPORTED: 'export.warn.imgUnsupported',
  IMG_DECODE: 'export.warn.imgDecode',
  IMG_CACHE_MISS: 'export.warn.imgCacheMiss',
};
const EXPORT_WARNING_RE = /^([A-Z_]+):([\s\S]*)$/;
export function exportWarningText(warning: string): string {
  const match = EXPORT_WARNING_RE.exec(warning);
  const key = match ? EXPORT_WARNING_KEYS[match[1]] : undefined;
  return match && key ? $tf(key, match[2] ?? '') : warning;
}

/** 导出完成：目标路径 + 「在资源管理器中显示」；有安全跳过项时列出（最多 5 条）。 */
function exportDoneDialog(target: string, result: ExportResult): void {
  const body = document.createElement('div');
  body.className = 'ov-body';
  const p = document.createElement('p');
  p.textContent = $tf('export.doneBody', target);
  body.appendChild(p);
  if (result.warnings.length > 0) {
    const head = document.createElement('p');
    head.textContent = $tf('export.warnings', result.warnings.length);
    const list = document.createElement('ul');
    list.className = 'export-warnings';
    for (const warning of result.warnings.slice(0, 5)) {
      const li = document.createElement('li');
      li.textContent = exportWarningText(warning);
      list.appendChild(li);
    }
    if (result.warnings.length > 5) {
      const more = document.createElement('li');
      more.textContent = $tf('export.moreWarnings', result.warnings.length - 5);
      list.appendChild(more);
    }
    body.append(head, list);
  }
  const row = document.createElement('div');
  row.style.cssText = 'display:flex;gap:8px;justify-content:flex-end;margin-top:14px;flex-wrap:wrap';
  let mask: OverlayMask | null = null;
  const mk = (label: string, primary: boolean, fn: () => void) => {
    const b = document.createElement('button');
    b.className = 'dlg-btn' + (primary ? ' primary' : '');
    b.textContent = label;
    b.addEventListener('click', () => {
      mask?.close();
      fn();
    });
    row.appendChild(b);
  };
  mk($t('ctx.revealInExplorer'), true, () => { void revealInDir(target).catch(err => flash($tf('err.openSysFail', errorText(err)))); });
  mk($t('common.close'), false, () => void 0);
  body.appendChild(row);
  mask = overlayDialog($t('export.doneTitle'), body, () => void 0);
  document.body.appendChild(mask);
}

async function readMarkdownSource(
  ctx: FileOpsCtx,
  path: string,
  session: DocumentSession,
): Promise<{ source: string; stem: string; real: boolean } | null> {
  const current = () => ctx.docs.store.get(path) === session;
  if (!current()) return null;
  const real = isRealFilePath(path);
  const stem = real
    ? (path.split(/[\\/]/).pop() ?? '').replace(/\.[^.]+$/, '') || 'untitled'
    : ctx.docs.draftSaveName(path, 'md').replace(/\.md$/, '');
  const live = ctx.state.activeTab()?.path === path && isSourceView(ctx.state.currentView) ? ctx.state.currentView.getContent() : undefined;
  const content = ctx.docs.store.getMarkdownContent(path);
  let source = live
    ?? (content?.kind === 'source' ? content.buffer.state.sliceDoc() : undefined)
    ?? (content?.kind === 'rich' ? content.kernel.getMarkdown() : undefined);
  if (source === undefined) {
    if (!real) {
      dlgAlert($tf('export.fail', path), $t('export.failTitle'));
      return null;
    }
    try {
      const encoding = await ctx.docs.currentEncoding(path);
      if (!current()) return null;
      source = await textReadAll(path, encoding);
      if (!current()) return null;
    } catch (error) {
      dlgAlert($tf('export.fail', errorText(error)), $t('export.failTitle'));
      return null;
    }
  }
  return { source, stem, real };
}

export async function runExportMarkdown(
  ctx: FileOpsCtx,
  kind: ExportFormat,
  path: string,
  session: DocumentSession,
  opts: { layout?: LayoutPreset; sourceOverride?: string } = {},
): Promise<boolean> {
  // 允许切到其他标签，但改名或关闭后同路径重开都不能接管这次导出。
  const current = () => ctx.docs.store.get(path) === session;
  if (!current()) return false;
  const real = isRealFilePath(path);
  const stem = real
    ? (path.split(/[\\/]/).pop() ?? '').replace(/\.[^.]+$/, '') || 'untitled'
    : ctx.docs.draftSaveName(path, 'md').replace(/\.md$/, '');
  const ext = kind;
  const defaultPath = real ? joinPath(dirOf(path), `${stem}.${ext}`) : `${stem}.${ext}`;
  let target: string | null;
  try {
    const { save: saveDialog } = await import('@tauri-apps/plugin-dialog');
    if (!current()) return false;
    target = await saveDialog({ defaultPath });
  } catch (error) {
    dlgAlert($tf('err.saveAsFail', errorText(error)));
    return false;
  }
  if (!target || !current()) return false;
  flash($t('export.preparing'));
  const mods = await Promise.all([
    import('../markdown-view/export-ir'),
    import('../markdown-view/export-figures'),
  ]).catch(error => {
    dlgAlert($tf('export.fail', errorText(error)), $t('export.failTitle'));
    return null;
  });
  if (!mods || !current()) return false;
  const [irMod, figMod] = mods;
  try {
    let source = opts.sourceOverride;
    if (source === undefined) {
      const loaded = await readMarkdownSource(ctx, path, session);
      if (!loaded || !current()) return false;
      source = loaded.source;
    }
    const { ensureEmojiTable, hasEmojiShortcode } = await import('../markdown-view/pm/markdown-rules');
    if (hasEmojiShortcode(source)) await ensureEmojiTable(source).catch(() => undefined);
    // 导出前离线扫描标题跳级与失效锚点（零网络请求）
    const review = buildExportReview({
      exportId: `${session.sessionId}-${Date.now()}`,
      revision: session.revision,
      source,
      baseDir: real ? dirOf(path) : null,
      format: kind,
      layout: opts.layout ?? DEFAULT_LAYOUT_PRESET,
    });
    let ir = await irMod.buildExportIr(source, { title: stem, docPath: real ? path : null, renderFigures: figMod.createExportFigureRenderer() });
    if (kind === 'docx') ir = await figMod.rasterizeIrForDocx(ir);
    ir.language = getLang();
    const sender = kind === 'docx' ? exportMarkdownDocx : kind === 'pdf' ? exportMarkdownPdf : exportMarkdownHtml;
    const result = await sender(ir, target);
    const notices = review.issues.filter(i => i.code === 'HEADING_SKIP' || i.code === 'BROKEN_ANCHOR').map(i => i.message);
    exportDoneDialog(target, notices.length ? { ...result, warnings: [...result.warnings, ...notices] } : result);
    return true;
  } catch (err) {
    dlgAlert(err instanceof irMod.ExportIrTooLargeError ? $t('export.tooLarge') : $tf('export.fail', errorText(err)), $t('export.failTitle'));
    return false;
  }
}

export async function runExportMarkdownReview(
  ctx: FileOpsCtx,
  path: string,
  session: DocumentSession,
  initialFormat: ExportFormat = 'html',
): Promise<boolean> {
  const loaded = await readMarkdownSource(ctx, path, session);
  if (!loaded) return false;
  const { openExportReviewDialog } = await import('./workflow-dialogs');
  return new Promise<boolean>(resolve => {
    let confirmed = false;
    openExportReviewDialog({
      source: loaded.source,
      baseDir: loaded.real ? dirOf(path) : null,
      revision: session.revision,
      format: initialFormat,
      allowFormatSelect: true,
      onConfirm: ({ format, layout }) => {
        confirmed = true;
        void runExportMarkdown(ctx, format, path, session, { layout, sourceOverride: loaded.source }).then(resolve, () => resolve(false));
      },
    });
    // 若对话框被取消关闭则不再挂起；监听节点移出只做兜底不抢占 confirm 回调。
    const obs = new MutationObserver(() => {
      if (!document.querySelector('.export-review-dlg')) {
        obs.disconnect();
        if (!confirmed) resolve(false);
      }
    });
    obs.observe(document.body, { childList: true });
  });
}
