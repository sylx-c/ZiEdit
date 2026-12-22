// asset-refs —— Markdown 文档图片、附件与引用定义扫描及受控迁移规划。
// 严格跳过围栏代码块与行内代码中的伪引用；不发起任何网络请求，不越界修改未引用或共享文件。
import { isRemoteImageUrl, localImagePath, joinRelPath } from './local-image';
import { required } from '../common/required';

export type AssetKind = 'image' | 'attachment' | 'reference';
export type AssetState = 'local' | 'remote' | 'data' | 'owned' | 'missing' | 'outside_base' | 'invalid';

export interface AssetRef {
  readonly id: string;
  readonly kind: AssetKind;
  readonly originalSpelling: string;
  readonly target: string;
  readonly sourceRange: readonly [start: number, end: number];
  readonly baseDir: string | null;
  readonly resolvedPath: string | null;
  readonly state: AssetState;
  readonly label?: string;
}

export interface InspectAssetsOptions {
  readonly baseDir: string | null;
  readonly isOwned?: (src: string) => boolean;
  readonly exists?: (path: string) => boolean;
  readonly bytesOf?: (path: string) => number | undefined;
}

export interface AssetInspectionReport {
  readonly baseDir: string | null;
  readonly refs: readonly AssetRef[];
  readonly uniqueLocalPaths: readonly string[];
  readonly totalBytes: number;
  readonly missing: readonly AssetRef[];
  readonly remote: readonly AssetRef[];
  readonly outsideBase: readonly AssetRef[];
}

export type ConflictStrategy = 'rename' | 'reuse' | 'skip';

export interface PlannedAssetMove {
  readonly ref: AssetRef;
  readonly sourcePath: string;
  readonly targetPath: string;
  readonly newRelativeTarget: string;
  readonly rewriteRange: readonly [start: number, end: number];
  readonly conflict: boolean;
  readonly action: 'copy' | 'reuse' | 'skip';
  readonly reason?: string;
}

export interface AssetMovePlan {
  readonly targetBaseDir: string;
  readonly assetsDir: string;
  readonly moves: readonly PlannedAssetMove[];
  readonly blocked: readonly { readonly ref: AssetRef; readonly reason: string }[];
}

/** 扫描并标记围栏代码块行区间，确保代码中的伪图片/伪链接不被当作真实资源引用。 */
function fencedLineRanges(source: string): [number, number][] {
  const ranges: [number, number][] = [];
  let offset = 0;
  let fence: { char: string; len: number; start: number } | null = null;
  while (offset <= source.length) {
    const nl = source.indexOf('\n', offset);
    const end = nl === -1 ? source.length : nl;
    const line = source.slice(offset, end);
    const mark = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    if (fence) {
      if (mark && mark[0] === fence.char && mark.length >= fence.len && line.slice(mark.length).trim() === '') {
        ranges.push([fence.start, end]);
        fence = null;
      }
    } else if (mark) {
      fence = { char: required(mark[0]), len: mark.length, start: offset };
    }
    if (nl === -1) break;
    offset = nl + 1;
  }
  if (fence) ranges.push([fence.start, source.length]);
  return ranges;
}

/** 扫描行内代码 span 区间。 */
function inlineCodeRanges(source: string, excluded: readonly [number, number][]): [number, number][] {
  const ranges: [number, number][] = [];
  const inExcluded = (pos: number): boolean => excluded.some(([a, b]) => pos >= a && pos < b);
  let i = 0;
  while (i < source.length) {
    if (source.charCodeAt(i) !== 96 || inExcluded(i)) { i++; continue; }
    let run = 0;
    while (i + run < source.length && source.charCodeAt(i + run) === 96) run++;
    const fence = '`'.repeat(run);
    const close = source.indexOf(fence, i + run);
    if (close > i + run) {
      // 确保闭合长度精确匹配（简单保护）
      ranges.push([i, close + run]);
      i = close + run;
    } else {
      i += run;
    }
  }
  return ranges;
}

function insideAny(pos: number, ranges: readonly [number, number][]): boolean {
  for (const [a, b] of ranges) {
    if (pos >= a && pos < b) return true;
  }
  return false;
}

function normPath(p: string): string {
  return p.replace(/\\/g, '/').replace(/\/+$/, '');
}

function isInsideBase(resolved: string, baseDir: string): boolean {
  const r = normPath(resolved).toLowerCase();
  const b = normPath(baseDir).toLowerCase();
  return r === b || r.startsWith(b + '/');
}

function isAttachmentExt(target: string): boolean {
  const clean = target.split(/[?#]/)[0] ?? '';
  return /\.(png|jpe?g|gif|webp|svg|bmp|ico|pdf|docx?|xlsx?|pptx?|zip|csv|tsv|txt|mp3|mp4|wav|avif)$/i.test(clean);
}

/**
 * 扫描 Markdown 源码中的图片、附件链接与引用定义。
 * 拒绝伪造代码块引用；按实际文件去重统计字节占用。
 */
export function inspectDocumentAssets(source: string, opts: InspectAssetsOptions): AssetInspectionReport {
  const fenced = fencedLineRanges(source);
  const code = inlineCodeRanges(source, fenced);
  const skip = [...fenced, ...code];
  const refs: AssetRef[] = [];
  let seq = 0;

  const classify = (rawTarget: string): { state: AssetState; resolved: string | null } => {
    const trimmed = rawTarget.trim().replace(/^<|>$/g, '');
    if (!trimmed) return { state: 'invalid', resolved: null };
    if (/^data:/i.test(trimmed)) return { state: 'data', resolved: null };
    if (isRemoteImageUrl(trimmed)) {
      return { state: opts.isOwned?.(trimmed) ? 'owned' : 'remote', resolved: null };
    }
    if (/^(mailto:|tel:|#|javascript:)/i.test(trimmed)) return { state: 'invalid', resolved: null };
    if (!opts.baseDir) return { state: 'outside_base', resolved: null };
    const resolved = localImagePath(trimmed, opts.baseDir);
    if (!resolved) return { state: 'invalid', resolved: null };
    if (!isInsideBase(resolved, opts.baseDir)) {
      return { state: 'outside_base', resolved };
    }
    if (opts.exists && !opts.exists(resolved)) return { state: 'missing', resolved };
    return { state: 'local', resolved };
  };

  // 1) 行内图片 ![alt](target "title")
  const imgRe = /!\[([^\]]*)\]\(([^)\s]+)(?:\s+["'][^"']*["'])?\)/g;
  for (const m of source.matchAll(imgRe)) {
    const start = m.index;
    if (insideAny(start, skip)) continue;
    const rawTarget = required(m[2]);
    const targetStart = start + m[0].indexOf(rawTarget);
    const { state, resolved } = classify(rawTarget);
    refs.push({
      id: `asset-${++seq}`,
      kind: 'image',
      originalSpelling: rawTarget,
      target: rawTarget,
      sourceRange: [targetStart, targetStart + rawTarget.length],
      baseDir: opts.baseDir,
      resolvedPath: resolved,
      state,
      label: m[1],
    });
  }

  // 2) 引用式定义 [label]: target
  const defRe = /^ {0,3}\[([^\]^][^\]]*)\]:[ \t]*(\S+)/gm;
  for (const m of source.matchAll(defRe)) {
    const start = m.index;
    if (insideAny(start, skip)) continue;
    const rawTarget = required(m[2]);
    const targetStart = start + m[0].lastIndexOf(rawTarget);
    const { state, resolved } = classify(rawTarget);
    if (state === 'invalid') continue;
    refs.push({
      id: `asset-${++seq}`,
      kind: 'reference',
      originalSpelling: rawTarget,
      target: rawTarget,
      sourceRange: [targetStart, targetStart + rawTarget.length],
      baseDir: opts.baseDir,
      resolvedPath: resolved,
      state,
      label: m[1],
    });
  }

  // 3) 本地附件链接 [text](target)（排除图片前缀 ! 和纯锚点/网页）
  const linkRe = /(?<!!)\[([^\]]*)\]\(([^)\s]+)(?:\s+["'][^"']*["'])?\)/g;
  for (const m of source.matchAll(linkRe)) {
    const start = m.index;
    if (insideAny(start, skip)) continue;
    const rawTarget = required(m[2]);
    if (isRemoteImageUrl(rawTarget) || /^(mailto:|tel:|#|\.md($|[?#]))/i.test(rawTarget) || /\.md($|[?#])/i.test(rawTarget)) {
      continue;
    }
    if (!isAttachmentExt(rawTarget)) continue;
    const targetStart = start + m[0].indexOf(rawTarget);
    const { state, resolved } = classify(rawTarget);
    refs.push({
      id: `asset-${++seq}`,
      kind: 'attachment',
      originalSpelling: rawTarget,
      target: rawTarget,
      sourceRange: [targetStart, targetStart + rawTarget.length],
      baseDir: opts.baseDir,
      resolvedPath: resolved,
      state,
      label: m[1],
    });
  }

  const seenPaths = new Set<string>();
  const uniqueLocalPaths: string[] = [];
  let totalBytes = 0;
  for (const ref of refs) {
    if (!ref.resolvedPath || ref.state === 'missing' || ref.state === 'invalid') continue;
    const key = normPath(ref.resolvedPath).toLowerCase();
    if (seenPaths.has(key)) continue;
    seenPaths.add(key);
    uniqueLocalPaths.push(ref.resolvedPath);
    const size = opts.bytesOf?.(ref.resolvedPath);
    if (typeof size === 'number' && size > 0) totalBytes += size;
  }

  return {
    baseDir: opts.baseDir,
    refs,
    uniqueLocalPaths,
    totalBytes,
    missing: refs.filter(r => r.state === 'missing'),
    remote: refs.filter(r => r.state === 'remote'),
    outsideBase: refs.filter(r => r.state === 'outside_base'),
  };
}

function fileNameOf(p: string): string {
  const idx = Math.max(p.lastIndexOf('/'), p.lastIndexOf('\\'));
  return idx >= 0 ? p.slice(idx + 1) : p;
}

function addSuffix(name: string, n: number): string {
  const dot = name.lastIndexOf('.');
  return dot > 0 ? `${name.slice(0, dot)}-${n}${name.slice(dot)}` : `${name}-${n}`;
}

/**
 * 计算资源跟随文稿迁移/另存到受控 `assets/` 目录的预览计划。
 * - 重名异内容按冲突策略处理（rename/reuse/skip）；
 * - 越界资源须显式传 allowOutsideIds 才纳入复制，否则列为 blocked；
 * - 不直接改动磁盘或原引用。
 */
export function prepareAssetMovePlan(
  refs: readonly AssetRef[],
  targetBaseDir: string,
  opts?: {
    assetsFolder?: string;
    conflictStrategy?: ConflictStrategy;
    existingTargets?: ReadonlySet<string>;
    sameContent?: (src: string, target: string) => boolean;
    allowOutsideIds?: ReadonlySet<string>;
  },
): AssetMovePlan {
  const assetsFolder = opts?.assetsFolder ?? 'assets';
  const assetsDir = joinRelPath(targetBaseDir, assetsFolder);
  const strategy = opts?.conflictStrategy ?? 'rename';
  const occupied = new Set<string>(Array.from(opts?.existingTargets ?? [], p => normPath(p).toLowerCase()));
  const moves: PlannedAssetMove[] = [];
  const blocked: { ref: AssetRef; reason: string }[] = [];

  for (const ref of refs) {
    if (ref.state === 'remote' || ref.state === 'owned' || ref.state === 'data') continue;
    if (ref.state === 'missing' || ref.state === 'invalid' || !ref.resolvedPath) {
      blocked.push({ ref, reason: ref.state === 'missing' ? 'ASSET_MISSING' : 'ASSET_INVALID' });
      continue;
    }
    if (ref.state === 'outside_base' && !opts?.allowOutsideIds?.has(ref.id)) {
      blocked.push({ ref, reason: 'OUTSIDE_BASE_CONFIRM_REQUIRED' });
      continue;
    }

    const baseName = fileNameOf(ref.resolvedPath);
    let finalName = baseName;
    let targetPath = joinRelPath(assetsDir, finalName);
    let conflict = occupied.has(normPath(targetPath).toLowerCase());
    let action: PlannedAssetMove['action'] = 'copy';
    let reason: string | undefined;

    if (conflict) {
      if (opts?.sameContent?.(ref.resolvedPath, targetPath)) {
        action = 'reuse';
      } else if (strategy === 'skip') {
        action = 'skip';
        reason = 'NAME_CONFLICT_SKIPPED';
      } else if (strategy === 'reuse') {
        action = 'reuse';
        reason = 'NAME_CONFLICT_REUSED';
      } else {
        let seq = 2;
        while (occupied.has(normPath(joinRelPath(assetsDir, addSuffix(baseName, seq))).toLowerCase())) seq++;
        finalName = addSuffix(baseName, seq);
        targetPath = joinRelPath(assetsDir, finalName);
        conflict = true;
      }
    }

    if (action !== 'skip') occupied.add(normPath(targetPath).toLowerCase());
    moves.push({
      ref,
      sourcePath: ref.resolvedPath,
      targetPath,
      newRelativeTarget: `./${assetsFolder}/${finalName}`,
      rewriteRange: ref.sourceRange,
      conflict,
      action,
      ...(reason ? { reason } : {}),
    });
  }

  return { targetBaseDir, assetsDir, moves, blocked };
}

/** 按重算后的相对路径从后向前改写源码引用区间（只动已确认的 move）。 */
export function applyAssetRewrites(source: string, moves: readonly PlannedAssetMove[]): string {
  const ordered = moves
    .filter(m => m.action !== 'skip')
    .sort((a, b) => b.rewriteRange[0] - a.rewriteRange[0]);
  let out = source;
  for (const m of ordered) {
    const [from, to] = m.rewriteRange;
    out = out.slice(0, from) + m.newRelativeTarget + out.slice(to);
  }
  return out;
}

export interface CommitAssetMoveResult {
  readonly text: string;
  readonly succeeded: readonly PlannedAssetMove[];
  readonly skipped: readonly PlannedAssetMove[];
  readonly failed: readonly { readonly move: PlannedAssetMove; readonly error: string }[];
  readonly blocked: readonly { readonly ref: AssetRef; readonly reason: string }[];
}

/**
 * 提交已预览的资源迁移计划：
 * - 逐项复制并调用 verify 复核；
 * - 仅对复制或复用成功的项改写源码引用，绝不生成指向失败资源的链接；
 * - 绝不自动删除未引用、共享或来源不明的文件；
 * - 部分失败逐项报告。
 */
export async function commitAssetMovePlan(
  source: string,
  plan: AssetMovePlan,
  ops: {
    copy: (sourcePath: string, targetPath: string) => Promise<void>;
    verify?: (sourcePath: string, targetPath: string) => Promise<boolean>;
  },
): Promise<CommitAssetMoveResult> {
  const succeeded: PlannedAssetMove[] = [];
  const skipped: PlannedAssetMove[] = [];
  const failed: { move: PlannedAssetMove; error: string }[] = [];

  for (const move of plan.moves) {
    if (move.action === 'skip') {
      skipped.push(move);
      continue;
    }
    if (move.action === 'reuse') {
      if (ops.verify && !(await ops.verify(move.sourcePath, move.targetPath))) {
        failed.push({ move, error: 'VERIFY_FAILED' });
        continue;
      }
      succeeded.push(move);
      continue;
    }
    try {
      await ops.copy(move.sourcePath, move.targetPath);
      if (ops.verify && !(await ops.verify(move.sourcePath, move.targetPath))) {
        failed.push({ move, error: 'VERIFY_FAILED' });
        continue;
      }
      succeeded.push(move);
    } catch (err) {
      failed.push({ move, error: err instanceof Error ? err.message : String(err) });
    }
  }

  return {
    text: succeeded.length > 0 ? applyAssetRewrites(source, succeeded) : source,
    succeeded,
    skipped,
    failed,
    blocked: plan.blocked,
  };
}

export interface ChapterLinkRewriteResult {
  readonly text: string;
  readonly rewritten: readonly { readonly from: string; readonly to: string }[];
  readonly ambiguous: readonly { readonly target: string; readonly reason: string }[];
}

/**
 * 拆分章节后按新目录层级重算唯一可判定的相对资源链接与跨章锚点：
 * - 严格跳过围栏代码块与行内代码；
 * - 唯一匹配目标章的 `#anchor` 重写为 `targetFile#anchor`；
 * - 存在同名多章歧义的锚点不静默改写，逐条报告进 ambiguous。
 */
export function rewriteChapterLinksForSplit(
  source: string,
  currentFile: string,
  anchorToFiles: Readonly<Record<string, readonly string[]>>,
): ChapterLinkRewriteResult {
  const fenced = fencedLineRanges(source);
  const code = inlineCodeRanges(source, fenced);
  const skip = [...fenced, ...code];
  const rewritten: { from: string; to: string }[] = [];
  const ambiguous: { target: string; reason: string }[] = [];
  const replacements: { start: number; end: number; next: string }[] = [];

  for (const m of source.matchAll(/(?<!!)\[([^\]]*)\]\(#([^)\s]+)\)/g)) {
    const start = m.index;
    if (insideAny(start, skip)) continue;
    const slug = required(m[2]);
    const candidates = anchorToFiles[slug] ?? anchorToFiles[slug.toLowerCase()];
    if (!candidates || candidates.length === 0) continue;
    if (candidates.length > 1) {
      ambiguous.push({ target: `#${slug}`, reason: `AMBIGUOUS_ANCHOR:${candidates.join(',')}` });
      continue;
    }
    const targetFile = required(candidates[0]);
    if (targetFile === currentFile) continue;
    const rawStart = start + m[0].indexOf(`#${slug}`);
    const next = `./${targetFile}#${slug}`;
    replacements.push({ start: rawStart, end: rawStart + slug.length + 1, next });
    rewritten.push({ from: `#${slug}`, to: next });
  }

  replacements.sort((a, b) => b.start - a.start);
  let out = source;
  for (const r of replacements) {
    out = out.slice(0, r.start) + r.next + out.slice(r.end);
  }
  return { text: out, rewritten, ambiguous };
}
