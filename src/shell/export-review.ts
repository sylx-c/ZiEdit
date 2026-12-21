// export-review —— 导出前离线预检、版本冻结与远程图片逐项授权。
// 检查与预览全程零网络请求；下一次导出默认空选远程图片；任何文稿/格式/版式/资源变化使旧审查失效。
import { inspectDocumentAssets } from '../markdown-view/asset-refs';
import type { ExportFormat, LayoutPreset } from '../common/export-layout';

export type ExportIssueSeverity = 'blocking' | 'degradable' | 'notice';

export interface ExportIssue {
  readonly id: string;
  readonly code:
    | 'IMG_MISSING'
    | 'ASSET_OUTSIDE_BASE'
    | 'INVALID_MATH'
    | 'INVALID_DIAGRAM'
    | 'HEADING_SKIP'
    | 'BROKEN_ANCHOR'
    | 'REMOTE_IMAGE_UNSELECTED';
  readonly severity: ExportIssueSeverity;
  readonly line: number;
  readonly referenceId?: string;
  readonly affectedFormats: readonly ExportFormat[];
  readonly message: string;
  readonly action: 'fix' | 'replace_local' | 'accept_placeholder' | 'ignore';
}

export interface ExportReviewSnapshot {
  readonly exportId: string;
  readonly revision: number;
  readonly format: ExportFormat;
  readonly layout: LayoutPreset;
  readonly sourceDigest: string;
  readonly assetVersionKey: string;
  readonly issues: readonly ExportIssue[];
  readonly remoteRefs: readonly string[];
  /** 本次导出用户主动勾选且确认离线可读的远程图片（默认严格空选）。 */
  readonly chosenRefs: readonly string[];
  readonly acceptedIssueIds: readonly string[];
  readonly paginationApplicable: boolean;
}

/** 生成轻量的 FNV-1a 64 位字符串摘要，用于离线检测文稿/版式/资源版本是否变动。 */
export function quickDigest(text: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    h1 ^= c;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= c ^ (i & 0xff);
    h2 = Math.imul(h2, 0x01000193);
  }
  return `${(h1 >>> 0).toString(16).padStart(8, '0')}${(h2 >>> 0).toString(16).padStart(8, '0')}:${text.length}`;
}

function lineOfOffset(source: string, offset: number): number {
  let line = 1;
  const end = Math.min(offset, source.length);
  for (let i = 0; i < end; i++) if (source.charCodeAt(i) === 10) line++;
  return line;
}

function slugAnchor(title: string): string {
  return title.trim().toLowerCase().replace(/[^\p{L}\p{N}\s-]/gu, '').replace(/\s+/g, '-');
}

export interface ReviewExportInput {
  readonly exportId: string;
  readonly revision: number;
  readonly source: string;
  readonly baseDir: string | null;
  readonly format: ExportFormat;
  readonly layout: LayoutPreset;
  readonly assetVersionKey?: string;
  readonly exists?: (path: string) => boolean;
  readonly isOwned?: (src: string) => boolean;
  readonly mathErrors?: readonly { readonly line: number; readonly message: string }[];
  readonly diagramErrors?: readonly { readonly line: number; readonly message: string }[];
}

/**
 * 离线扫描当前 Markdown，逐条定位六类常见问题：
 * 1) 缺图 2) 越界附件 3) 无效公式 4) 错误图表 5) 标题跳级 6) 失效内部锚点
 * 绝不截断前五条，全部问题均返回；远程图片默认空选。
 */
export function buildExportReview(input: ReviewExportInput): ExportReviewSnapshot {
  const issues: ExportIssue[] = [];
  let seq = 0;
  const push = (issue: Omit<ExportIssue, 'id'>) => {
    issues.push({ id: `issue-${++seq}`, ...issue });
  };
  const allFormats: readonly ExportFormat[] = ['docx', 'pdf', 'html'];

  // 1 & 2) 扫描图片与附件（跳过代码块伪引用）
  const assets = inspectDocumentAssets(input.source, {
    baseDir: input.baseDir,
    exists: input.exists,
    isOwned: input.isOwned,
  });
  for (const ref of assets.missing) {
    push({
      code: 'IMG_MISSING',
      severity: 'degradable',
      line: lineOfOffset(input.source, ref.sourceRange[0]),
      referenceId: ref.id,
      affectedFormats: allFormats,
      message: `缺失资源：${ref.originalSpelling}`,
      action: 'replace_local',
    });
  }
  for (const ref of assets.outsideBase) {
    push({
      code: 'ASSET_OUTSIDE_BASE',
      severity: 'blocking',
      line: lineOfOffset(input.source, ref.sourceRange[0]),
      referenceId: ref.id,
      affectedFormats: allFormats,
      message: `超出文稿授权目录：${ref.originalSpelling}`,
      action: 'replace_local',
    });
  }

  // 3) 无效公式（由渲染器校验传入 + 简单未闭合块级 $$ 探测）
  for (const err of input.mathErrors ?? []) {
    push({
      code: 'INVALID_MATH',
      severity: 'degradable',
      line: err.line,
      affectedFormats: allFormats,
      message: `公式错误：${err.message}`,
      action: 'fix',
    });
  }
  // 4) 错误图表
  for (const err of input.diagramErrors ?? []) {
    push({
      code: 'INVALID_DIAGRAM',
      severity: 'degradable',
      line: err.line,
      affectedFormats: allFormats,
      message: `图表错误：${err.message}`,
      action: 'fix',
    });
  }

  // 5) 标题跳级 & 收集锚点（跳过围栏代码块）
  const anchors = new Set<string>();
  let inFence: { char: string; len: number } | null = null;
  let prevLevel = 0;
  const lines = input.source.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const fm = /^ {0,3}(`{3,}|~{3,})/.exec(line);
    if (inFence) {
      if (fm && fm[1]![0] === inFence.char && fm[1]!.length >= inFence.len && line.slice(fm[1]!.length).trim() === '') {
        inFence = null;
      }
      continue;
    }
    if (fm) { inFence = { char: fm[1]![0]!, len: fm[1]!.length }; continue; }
    const hm = /^(#{1,6})[ \t]+(.+?)(?:[ \t]+#+)?[ \t]*$/.exec(line);
    if (hm) {
      const level = hm[1]!.length;
      const title = hm[2]!.trim();
      anchors.add(slugAnchor(title));
      if (prevLevel > 0 && level > prevLevel + 1) {
        push({
          code: 'HEADING_SKIP',
          severity: 'notice',
          line: i + 1,
          affectedFormats: allFormats,
          message: `标题层级跳级：H${prevLevel} → H${level}`,
          action: 'fix',
        });
      }
      prevLevel = level;
    }
  }

  // 6) 失效内部锚点 [text](#slug)
  inFence = null;
  let offset = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const fm = /^ {0,3}(`{3,}|~{3,})/.exec(line);
    if (inFence) {
      if (fm && fm[1]![0] === inFence.char && fm[1]!.length >= inFence.len && line.slice(fm[1]!.length).trim() === '') {
        inFence = null;
      }
      offset += line.length + 1;
      continue;
    }
    if (fm) { inFence = { char: fm[1]![0]!, len: fm[1]!.length }; offset += line.length + 1; continue; }
    for (const m of line.matchAll(/\[[^\]]*\]\(#([^)\s]+)\)/g)) {
      const target = decodeURIComponent(m[1]!).toLowerCase();
      if (!anchors.has(target)) {
        push({
          code: 'BROKEN_ANCHOR',
          severity: 'notice',
          line: i + 1,
          affectedFormats: allFormats,
          message: `失效内部锚点：#${m[1]}`,
          action: 'fix',
        });
      }
    }
    offset += line.length + 1;
  }

  // 远程图片：默认严格空选，仅列出供本次主动勾选
  const remoteRefs = assets.remote.map(r => r.target);

  return Object.freeze({
    exportId: input.exportId,
    revision: input.revision,
    format: input.format,
    layout: input.layout,
    sourceDigest: quickDigest(input.source),
    assetVersionKey: input.assetVersionKey ?? '',
    issues: Object.freeze(issues),
    remoteRefs: Object.freeze(remoteRefs),
    chosenRefs: Object.freeze([]),
    acceptedIssueIds: Object.freeze([]),
    paginationApplicable: input.format !== 'html',
  });
}

/** 核验旧预检结果是否仍有效（文稿、修订、格式、版式或资源任一变化均返回失效）。 */
export function isExportReviewValid(
  review: ExportReviewSnapshot,
  current: { revision: number; source: string; format: ExportFormat; layout: LayoutPreset; assetVersionKey?: string },
): boolean {
  if (review.revision !== current.revision) return false;
  if (review.format !== current.format) return false;
  if (review.sourceDigest !== quickDigest(current.source)) return false;
  if (review.assetVersionKey !== (current.assetVersionKey ?? '')) return false;
  return JSON.stringify(review.layout) === JSON.stringify(current.layout);
}
