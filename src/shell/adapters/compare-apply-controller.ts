// compare-apply-controller —— 冲突对比、历史快照对比与普通双文件对比的统一双向局部取回控制器
// 核心不变量：
// 1. 仅更新目标可编辑文本/Markdown 的内存缓冲（含存活的 MarkdownKernel 单步可撤销事务），绝不直接覆写磁盘。
// 2. 普通双文件对比支持双向选择（应用到左侧 / 应用到右侧），未打开的目标自动创建未保存标签写入内存；
//    CSV/TSV 与 Office 文档恒定只读，不允许从对比页合并改写。
// 3. 每次局部应用成功后立即刷新可变对比基准并原地重算差异，支持同一会话内连续多次叠加取回。
import { fileStat, openFile, textReadAll, type TabState } from '../../common/ipc';
import { toLf } from '../../common/text';
import { errorText, t as $t, tf as $tf } from '../../common/i18n';
import { dlgAlert, flash, overlayDialog, type OverlayMask } from '../chrome';
import type { MountRequest } from '../view-router';
import type { CompareView } from '../../compare-view/view';
import type { CompareSource } from '../../compare-view/source';
import type { ViewBlock } from '../../compare-view/layout';
import type { DiffBlockSpan } from '../apply-differences';

export interface EditableSideTarget {
  path: string;
  label: string;
  editable: boolean;
  reason?: string;
}

export interface CompareApplyContext {
  mode: 'conflict' | 'history' | 'files';
  leftTarget?: EditableSideTarget;
  rightTarget?: EditableSideTarget;
  activeDirection: 'to-left' | 'to-right';
  leftText: string;
  rightText: string;
}

const READONLY_TABLE_OR_OFFICE_EXT = /\.(?:csv|tsv|xlsx|xlsm|xls|xlsb|ods|docx|docm|doc|dotx|dotm|odt|wps|pptx|ppt|pdf|png|jpe?g|gif|webp|bmp|svg|ico|avif|tiff?)$/i;
const MAX_EDITABLE_BYTES = 10 * 1024 * 1024;

function isTableOrOfficeTab(tab: TabState | undefined, path: string): boolean {
  if (tab && (tab.route !== 'text' || tab.language === 'CSV' || tab.language === 'TSV' || tab.language === 'Xlsx')) {
    return true;
  }
  return READONLY_TABLE_OR_OFFICE_EXT.test(path);
}

function baseName(path: string): string {
  const normalized = path.replace(/\\/g, '/');
  return normalized.split('/').pop() || path;
}

function labelWithFallback(key: string, fallback: string): string {
  const value = $t(key);
  return value && value !== key ? value : fallback;
}

function flipBlocksForRightTarget(blocks: readonly DiffBlockSpan[]): DiffBlockSpan[] {
  return blocks.map(b => ({
    kind: b.kind === 'insert' ? 'delete' : b.kind === 'delete' ? 'insert' : b.kind,
    aStart: b.bStart,
    aEnd: b.bEnd,
    bStart: b.aStart,
    bEnd: b.aEnd,
  }));
}

function toDiffSpans(blocks: readonly ViewBlock[]): DiffBlockSpan[] {
  return blocks.map(b => ({
    kind: b.kind === 'equal' || b.kind === 'insert' || b.kind === 'delete' ? b.kind : 'replace',
    aStart: b.aStart,
    aEnd: b.aEnd,
    bStart: b.bStart,
    bEnd: b.bEnd,
  }));
}

/** 同步将局部取回的新正文写入目标文档内存缓冲（含存活或缓存的 MarkdownKernel 单步可撤销同步），不写磁盘。 */
export async function syncTargetDocumentMemory(
  ctx: MountRequest['runtime']['ctx'],
  targetPath: string,
  nextText: string,
): Promise<void> {
  const existingTab = ctx.state.store.tabs.find(item => item.path === targetPath);
  if (!existingTab) {
    // 未打开的目标自动在标签栏建立未保存编辑标签（保持当前对比标签激活，仅写入内存缓冲，绝不改写磁盘）
    let info: Awaited<ReturnType<typeof openFile>> | null = null;
    try {
      info = await openFile(targetPath);
    } catch {
      info = null;
    }
    const language = info?.language ?? (/\.(?:md|markdown|mdown|mkd)$/i.test(targetPath) ? 'Markdown' : null);
    // 后台登记：不能走会激活标签的 open()，否则壳层同步销毁并重建对比视图，取回后的基准刷新会落空
    ctx.state.store.openInBackground({
      path: targetPath,
      route: 'text',
      language,
      scroll: 0,
    });
    if (info) {
      ctx.docs.noteLoaded(targetPath, { len: info.len, modifiedMs: info.modifiedMs });
    }
  }

  const session = ctx.docs.store.ensure(targetPath);
  const mdContent = ctx.docs.store.getMarkdownContent(targetPath);
  if (mdContent?.kind === 'rich') {
    const kernel = mdContent.kernel;
    if (kernel.editable) {
      // 单步可撤销 ProseMirror 事务替换文档内容：切回即时渲染标签立即呈现新内容且 Ctrl+Z 一步撤销
      const { parseMarkdown } = await import('../../markdown-view/pm/markdown-parser');
      const { closeHistory } = await import('prosemirror-history');
      const nextDoc = parseMarkdown(toLf(nextText));
      const tr = closeHistory(kernel.state.tr.replaceWith(0, kernel.state.doc.content.size, nextDoc.content));
      kernel.dispatch(tr);
      ctx.docs.store.changed(session);
      ctx.docs.store.setDirty(targetPath, true);
      ctx.chrome.setTabDirty(targetPath, true);
      ctx.docs.markdownKernels.discard(targetPath);
      return;
    }
    // 只读预览内核无法直接派发编辑事务：销毁旧预览内核，将结果落入恢复缓冲待切入可编辑态加载
    ctx.docs.store.clearMarkdownContent(targetPath);
  }

  // 若温内核缓存持有旧快照，必须作废，防止切回渲染面复活取回前的旧内容
  ctx.docs.markdownKernels.discard(targetPath);

  const buf = ctx.docs.store.buffers.get(targetPath);
  if (buf) {
    const nextState = buf.state.update({
      changes: { from: 0, to: buf.state.doc.length, insert: nextText },
    }).state;
    ctx.docs.store.buffers.set(targetPath, { ...buf, state: nextState, dirty: true });
    ctx.docs.store.changed(session);
    ctx.docs.store.setDirty(targetPath, true);
    ctx.chrome.setTabDirty(targetPath, true);
    return;
  }

  ctx.docs.store.recovery.set(targetPath, {
    content: nextText,
    diskChanged: false,
  });
  ctx.docs.store.changed(session);
  ctx.docs.store.setDirty(targetPath, true);
  ctx.chrome.setTabDirty(targetPath, true);
}

/** 读取目标侧当前最新内存文本（优先存活 MarkdownKernel / 源码缓冲 / 恢复缓冲，未打开时回退读取磁盘）。 */
async function readLatestSideText(
  ctx: MountRequest['runtime']['ctx'],
  path: string,
  fallbackText?: string,
): Promise<string> {
  const mdContent = ctx.docs.store.getMarkdownContent(path);
  if (mdContent?.kind === 'rich') {
    return mdContent.kernel.getMarkdown();
  }
  const buf = ctx.docs.store.buffers.get(path);
  if (buf) return buf.state.sliceDoc();
  const rec = ctx.docs.store.recovery.get(path);
  if (rec) return rec.content;
  if (fallbackText !== undefined) return fallbackText;
  const encoding = await ctx.docs.currentEncoding(path).catch(() => 'UTF-8');
  return textReadAll(path, encoding);
}

function evaluateSideEditable(
  ctx: MountRequest['runtime']['ctx'],
  compareTabPath: string,
  path: string,
  label: string,
): EditableSideTarget {
  const tab = ctx.state.store.tabs.find(item => item.path === path);
  if (isTableOrOfficeTab(tab, path)) {
    return { path, label, editable: false, reason: $t('action.unsupported') };
  }
  const readOnly = ctx.state.settings.readOnlyMode === true
    || ctx.state.tabLock.has(compareTabPath)
    || ctx.state.tabLock.has(path)
    || ctx.docs.store.readonly.has(path);
  if (readOnly) {
    return { path, label, editable: false, reason: $t('action.readOnly') };
  }
  const knownSize = ctx.docs.store.sizes.get(path);
  if (knownSize !== undefined && knownSize > MAX_EDITABLE_BYTES) {
    return { path, label, editable: false, reason: $t('action.unsupported') };
  }
  return { path, label, editable: true };
}

export interface CompareApplyControllerOpts {
  mode: 'conflict' | 'history' | 'files';
  compareTabPath: string;
  leftPath: string;
  rightPath: string;
  initialLeftText?: string;
  labels?: { a: string; b: string };
  ctx: MountRequest['runtime']['ctx'];
  getCompareView: () => CompareView | null;
  buildRefreshedSource: (nextLeftText: string, nextRightText: string) => Promise<CompareSource | null>;
}

/** 创建可复用的对比局部差异取回处理器（供 mountConflict 与 mountCompare 共用）。 */
export function createCompareApplyHandler(opts: CompareApplyControllerOpts) {
  const { ctx, mode, compareTabPath, leftPath, rightPath } = opts;
  const state: CompareApplyContext = {
    mode,
    activeDirection: 'to-left',
    leftText: opts.initialLeftText ?? '',
    rightText: '',
  };

  const evaluateTargets = (): {
    left: EditableSideTarget;
    right: EditableSideTarget;
    anyEditable: boolean;
    reason: string;
  } => {
    const left = evaluateSideEditable(ctx, compareTabPath, leftPath, opts.labels?.a ?? baseName(leftPath));
    const right = mode === 'files'
      ? evaluateSideEditable(ctx, compareTabPath, rightPath, opts.labels?.b ?? baseName(rightPath))
      : { path: rightPath, label: opts.labels?.b ?? baseName(rightPath), editable: false, reason: $t('action.readOnly') };
    state.leftTarget = left;
    state.rightTarget = right;
    const anyEditable = left.editable || right.editable;
    const reason = left.reason ?? right.reason ?? $t('action.unavailable');
    return { left, right, anyEditable, reason };
  };

  return {
    disabled: (): boolean => !evaluateTargets().anyEditable,
    reason: (): string => evaluateTargets().reason,
    run: (blocks: ViewBlock[], degraded: boolean): void => {
      const verdict = evaluateTargets();
      if (!verdict.anyEditable) {
        if (verdict.reason) flash(verdict.reason);
        return;
      }
      void (async () => {
        try {
          if (mode === 'files') {
            // 对未打开的目标检查真实文件体积不超过编辑上限
            for (const target of [verdict.left, verdict.right]) {
              if (!target.editable) continue;
              const stat = await fileStat(target.path).catch(() => null);
              if (stat && stat.len > MAX_EDITABLE_BYTES) {
                target.editable = false;
                target.reason = $t('action.unsupported');
              }
            }
            if (!verdict.left.editable && !verdict.right.editable) {
              flash(verdict.left.reason ?? verdict.right.reason ?? $t('action.unsupported'));
              return;
            }
          }

          const latestLeft = mode === 'files'
            ? await readLatestSideText(ctx, leftPath)
            : (ctx.state.conflictCompareText.get(compareTabPath) ?? state.leftText);
          const latestRight = mode === 'files'
            ? await readLatestSideText(ctx, rightPath)
            : await (async () => {
                const enc = await ctx.docs.currentEncoding(rightPath).catch(() => 'UTF-8');
                return textReadAll(rightPath, enc);
              })();
          state.leftText = latestLeft;
          state.rightText = latestRight;

          const { applySelectedDifferences, buildLineDiffPreview, equalBlocksHold } = await import('../apply-differences');
          const rawSpans = toDiffSpans(blocks);
          // 差异块来自对比视图的输入；目标侧最新内容与视图里的文本不一致时（视图被重建或基准未刷新）
          // 行号就对不上，取回会把文本写到错位位置：按「相同块两侧必须相等」核对，不一致即拒绝
          if (!equalBlocksHold(latestLeft, latestRight, rawSpans)) {
            flash($t('cmp.applyStale'));
            return;
          }
          let direction: 'to-left' | 'to-right' = verdict.left.editable ? 'to-left' : 'to-right';
          state.activeDirection = direction;

          const body = document.createElement('div');
          body.className = 'ov-body diff-apply-dlg';

          let selected = new Set<string>();
          let currentPreview: ReturnType<typeof buildLineDiffPreview> | null = null;
          let activeTargetPath = leftPath;
          let activeCurrentText = state.leftText;
          let activeCurrentRefKey = '';
          let activeReferenceRefKey = '';
          let activeReferenceRef: { path: string; origin: 'memory' | 'disk'; versionKey: string } | null = null;

          const list = document.createElement('div');
          list.className = 'rp-list';

          const okBtn = document.createElement('button');
          okBtn.type = 'button';
          okBtn.className = 'dlg-btn primary';
          okBtn.textContent = $t('common.confirm');

          const rebuildList = (): void => {
            selected = new Set<string>();
            list.replaceChildren();
            const toLeft = direction === 'to-left';
            activeTargetPath = toLeft ? leftPath : rightPath;
            const referencePath = toLeft ? rightPath : leftPath;
            activeCurrentText = toLeft ? state.leftText : state.rightText;
            const referenceText = toLeft ? state.rightText : state.leftText;
            const spans = toLeft ? rawSpans : flipBlocksForRightTarget(rawSpans);

            const session = ctx.docs.store.ensure(activeTargetPath);
            const currentRef = {
              path: activeTargetPath,
              origin: 'memory' as const,
              versionKey: `rev:${session.revision}`,
              sessionId: session.sessionId,
              revision: session.revision,
            };
            const referenceRef = {
              path: referencePath,
              origin: 'disk' as const,
              versionKey: `len:${referenceText.length}`,
            };
            activeCurrentRefKey = `${currentRef.origin}:${currentRef.path}`;
            activeReferenceRefKey = `${referenceRef.origin}:${referenceRef.path}`;
            activeReferenceRef = referenceRef;

            currentPreview = buildLineDiffPreview({
              previewId: `diff-apply-${Date.now()}-${direction}`,
              currentText: activeCurrentText,
              referenceText,
              blocks: spans,
              currentRef,
              referenceRef,
              readOnly: false,
              isTable: false,
              degraded,
            });

            for (const item of currentPreview.items) {
              const label = document.createElement('label');
              label.className = 'rp-item';
              const cb = document.createElement('input');
              cb.type = 'checkbox';
              cb.disabled = !item.selectable;
              cb.addEventListener('change', () => {
                if (cb.checked) selected.add(item.id);
                else selected.delete(item.id);
              });
              const span = document.createElement('span');
              span.textContent = `L${item.line ?? '?'}: ${item.beforeText.slice(0, 48)} → ${item.afterText.slice(0, 48)}`;
              label.append(cb, span);
              list.appendChild(label);
            }
            okBtn.disabled = currentPreview.targetPolicy === 'readonly' || currentPreview.items.length === 0;
          };

          // 普通双文件对比且两侧均可编辑时提供双向目标切换控件
          if (mode === 'files' && (verdict.left.editable || verdict.right.editable)) {
            const dirRow = document.createElement('div');
            dirRow.className = 'cmp-apply-dir';
            dirRow.style.cssText = 'display:flex;gap:12px;align-items:center;margin-bottom:10px;flex-wrap:wrap';
            const makeRadio = (value: 'to-left' | 'to-right', text: string, enabled: boolean) => {
              const lbl = document.createElement('label');
              lbl.style.cssText = 'display:inline-flex;gap:6px;align-items:center;cursor:pointer';
              const input = document.createElement('input');
              input.type = 'radio';
              input.name = 'cmp-apply-target-side';
              input.value = value;
              input.checked = direction === value;
              input.disabled = !enabled;
              input.addEventListener('change', () => {
                if (!input.checked) return;
                direction = value;
                state.activeDirection = value;
                rebuildList();
              });
              const txt = document.createElement('span');
              txt.textContent = text;
              lbl.append(input, txt);
              return lbl;
            };
            dirRow.append(
              makeRadio('to-left', `${labelWithFallback('cmp.applyToLeft', '应用到左侧')}: ${verdict.left.label}`, verdict.left.editable),
              makeRadio('to-right', `${labelWithFallback('cmp.applyToRight', '应用到右侧')}: ${verdict.right.label}`, verdict.right.editable),
            );
            body.appendChild(dirRow);
          }

          rebuildList();

          const row = document.createElement('div');
          row.className = 'ov-row';
          row.style.cssText = 'display:flex;gap:8px;justify-content:flex-end;margin-top:12px';
          const cancelBtn = document.createElement('button');
          cancelBtn.type = 'button';
          cancelBtn.className = 'dlg-btn';
          cancelBtn.textContent = $t('common.cancel');
          row.append(cancelBtn, okBtn);
          body.append(list, row);

          let mask: OverlayMask | null = null;
          cancelBtn.addEventListener('click', () => mask?.close());
          okBtn.addEventListener('click', () => {
            if (!currentPreview || !activeReferenceRef) return;
            const preview = currentPreview;
            const refSnap = activeReferenceRef;
            const targetPath = activeTargetPath;
            const baseText = activeCurrentText;
            const toLeft = direction === 'to-left';
            let appliedText: string | null = null;
            let appliedCount = 0;

            void applySelectedDifferences({
              preview,
              selectedIds: Array.from(selected),
              currentText: baseText,
              currentRefs: {
                [activeCurrentRefKey]: (() => {
                  const cur = ctx.docs.store.get(targetPath);
                  if (!cur) return undefined;
                  return {
                    path: targetPath,
                    origin: 'memory',
                    versionKey: `rev:${cur.revision}`,
                    sessionId: cur.sessionId,
                    revision: cur.revision,
                  };
                })(),
                [activeReferenceRefKey]: refSnap,
              },
              autoSaveTarget: ctx.state.settings.autoSaveTarget,
              autoSaveSec: ctx.state.settings.autoSaveSec,
              applyTransaction: (nextText, count) => {
                appliedText = nextText;
                appliedCount = count;
              },
            }).then(async res => {
              if (!res.ok) {
                if (res.reason !== 'CANCELLED') dlgAlert(errorText(res.reason));
                return;
              }
              if (appliedText === null) return;
              await syncTargetDocumentMemory(ctx, targetPath, appliedText);
              if (toLeft) {
                state.leftText = appliedText;
                if (mode !== 'files') ctx.state.conflictCompareText.set(compareTabPath, appliedText);
              } else {
                state.rightText = appliedText;
              }
              mask?.close();
              flash($tf('cmp.applyDone', appliedCount));
              // 原地刷新对比视图基准，使连续第二次勾选取回在本次结果之上累加生效
              const nextSource = await opts.buildRefreshedSource(state.leftText, state.rightText);
              // 以当前活着的对比实例为准：挂载闭包里的旧实例若已被销毁，刷新会静默落空
              const cv = ctx.state.cmpView ?? opts.getCompareView();
              if (nextSource && cv) {
                await cv.replaceSource(nextSource);
              }
            }).catch(err => {
              dlgAlert(errorText(err));
            });
          });

          mask = overlayDialog($t('cmp.applySelected'), body, () => void 0);
          document.body.appendChild(mask);
        } catch (err) {
          dlgAlert(errorText(err));
        }
      })();
    },
  };
}
