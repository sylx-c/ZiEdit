// source-spans —— 顶层块源码跨度与局部保真序列化。
// 目标：只改一个标题或少数块时，未改动的块、引用定义、空行间隙与文件末尾多个换行均逐字复用原文。
import type { Token } from 'markdown-it';
import { required } from '../../common/required';
import type { Node } from 'prosemirror-model';
import { createMarkdownTokenParser, getDocTopBlockMaps, toMarkdownLf } from './markdown-parser';

export interface SourceSpan {
  readonly revision: number;
  readonly sourceRange: readonly [start: number, end: number];
  readonly nodeRange: readonly [from: number, to: number];
  readonly kind: string;
  readonly leadingGap: string;
  readonly raw: string;
  readonly lineEnds: readonly string[];
  readonly dependencies: readonly string[];
  readonly node: Node;
}

export interface SourceSpanIndex {
  readonly revision: number;
  readonly lfSource: string;
  readonly spans: readonly SourceSpan[];
  readonly trailingGap: string;
  readonly usable: boolean;
}

/** 计算每一行行首在 lf 文本中的 UTF-16 偏移。 */
function lineStarts(lf: string): number[] {
  const starts = [0];
  for (let i = 0; i < lf.length; i++) {
    if (lf.charCodeAt(i) === 10) starts.push(i + 1);
  }
  return starts;
}

/** 从原文区间提取全部换行符序列，用于 CRLF/CR/LF 核对。 */
function extractLineEnds(raw: string): string[] {
  const ends: string[] = [];
  for (let i = 0; i < raw.length; i++) {
    const ch = raw.charCodeAt(i);
    if (ch === 13) {
      if (raw.charCodeAt(i + 1) === 10) {
        ends.push('\r\n');
        i++;
      } else {
        ends.push('\r');
      }
    } else if (ch === 10) {
      ends.push('\n');
    }
  }
  return ends;
}

/** 提取原文末尾连续的换行串（保留多尾换行特征；无尾换行返回空串）。 */
export function trailingNewlineRun(source: string): string {
  const lf = toMarkdownLf(source);
  let i = lf.length;
  while (i > 0 && lf.charCodeAt(i - 1) === 10) i--;
  return lf.slice(i);
}

/** 判断节点是否包含引用定义或脚注定义依赖标签。 */
function extractDependencies(kind: string, raw: string): string[] {
  const deps: string[] = [];
  if (kind === 'footnote_def') {
    const m = /^\[\^([^\]]+)\]:/.exec(raw);
    if (m) deps.push(`fn:${m[1]}`);
  } else if (kind === 'raw_block') {
    const m = /^ {0,3}\[([^\]]+)\]:/.exec(raw);
    if (m) deps.push(`ref:${m[1].toLowerCase().trim()}`);
  }
  return deps;
}

/**
 * 构建顶层块源码跨度索引。
 * 若 token.map 与 PM 文档顶层节点数不一致（如空文档或特殊折叠块），标记 usable=false，调用方安全退回整篇写出。
 */
export function buildSourceSpans(source: string, doc: Node, revision = 0): SourceSpanIndex {
  const lf = toMarkdownLf(source);
  const emptyTrail = trailingNewlineRun(source);
  if (lf === '' || doc.childCount === 0) {
    return { revision, lfSource: lf, spans: [], trailingGap: emptyTrail, usable: false };
  }
  const cachedMaps = getDocTopBlockMaps(doc);
  let maps: readonly (readonly [number, number])[];
  if (cachedMaps && cachedMaps.length === doc.childCount) {
    maps = cachedMaps;
  } else {
    const md = createMarkdownTokenParser();
    let tokens: Token[];
    try {
      tokens = md.parse(lf, {});
    } catch {
      return { revision, lfSource: lf, spans: [], trailingGap: emptyTrail, usable: false };
    }

    const parsedMaps: [number, number][] = [];
    let depth = 0;
    for (let i = 0; i < tokens.length; i++) {
      const tok = required(tokens[i]);
      if (tok.nesting === 1) {
        if (depth === 0) {
          if (!tok.map) {
            return { revision, lfSource: lf, spans: [], trailingGap: emptyTrail, usable: false };
          }
          parsedMaps.push([tok.map[0], tok.map[1]]);
        }
        depth++;
      } else if (tok.nesting === -1) {
        depth--;
      } else if (depth === 0) {
        if (!tok.map) {
          return { revision, lfSource: lf, spans: [], trailingGap: emptyTrail, usable: false };
        }
        parsedMaps.push([tok.map[0], tok.map[1]]);
      }
    }

    if (parsedMaps.length !== doc.childCount) {
      return { revision, lfSource: lf, spans: [], trailingGap: emptyTrail, usable: false };
    }
    maps = parsedMaps;
  }

  const starts = lineStarts(lf);
  const totalLines = starts.length;
  const lineStartOffset = (line: number): number => (line >= totalLines ? lf.length : required(starts[line]));
  const lineEndOffset = (endLine: number): number => {
    if (endLine <= 0) return 0;
    const after = lineStartOffset(endLine);
    return after > 0 && lf.charCodeAt(after - 1) === 10 ? after - 1 : after;
  };

  const spans: SourceSpan[] = [];
  let prevEnd = 0;
  let docPos = 0;
  for (let i = 0; i < maps.length; i++) {
    const [sLine, eLine] = required(maps[i]);
    const rawStart = lineStartOffset(sLine);
    const rawEnd = Math.max(rawStart, lineEndOffset(eLine));
    if (rawStart < prevEnd) {
      return { revision, lfSource: lf, spans: [], trailingGap: emptyTrail, usable: false };
    }
    const child = doc.child(i);
    const raw = lf.slice(rawStart, rawEnd);
    const leadingGap = lf.slice(prevEnd, rawStart);
    spans.push({
      revision,
      sourceRange: [rawStart, rawEnd],
      nodeRange: [docPos, docPos + child.nodeSize],
      kind: child.type.name,
      leadingGap,
      raw,
      lineEnds: extractLineEnds(raw),
      dependencies: extractDependencies(child.type.name, raw),
      node: child,
    });
    prevEnd = rawEnd;
    docPos += child.nodeSize;
  }

  return {
    revision,
    lfSource: lf,
    spans,
    trailingGap: lf.slice(prevEnd),
    usable: true,
  };
}

const isListNode = (node: Node | undefined): boolean =>
  node?.type.name === 'bullet_list' || node?.type.name === 'ordered_list';

const isRefOrFootnote = (span: SourceSpan | undefined): boolean =>
  span !== undefined && span.dependencies.length > 0;

const REF_DEF_LINE_RE = /^ {0,3}\[[^\]]+\]:/;

const isRefOrFootnoteNode = (node: Node): boolean =>
  node.type.name === 'footnote_def'
  || (node.type.name === 'raw_block' && REF_DEF_LINE_RE.test(node.textContent));

interface BlockAnchor {
  readonly oldIdx: number;
  readonly newIdx: number;
}

const MAX_LCS_WINDOW = 2000;
const MAX_LCS_CELLS = 4_000_000;

/** 轻量顶层块指纹：先按指纹快速过滤，命中后再调 `node.eq()` 严格判等。 */
function blockFingerprint(node: Node): string {
  const sample = node.textContent.length <= 64
    ? node.textContent
    : `${node.textContent.slice(0, 32)}\u0000${node.textContent.slice(-32)}`;
  return `${node.type.name}:${node.nodeSize}:${sample}`;
}

/**
 * 超大窗口（>2000 块）安全回退：按唯一指纹求 O(m + n) 单调锚点链，避免 O(N^2) 内存与耗时。
 */
function computeChunkedFallbackAnchors(
  spans: readonly SourceSpan[],
  oldStart: number,
  oldEnd: number,
  currentDoc: Node,
  newStart: number,
  newEnd: number,
  oldFp: readonly string[],
  newFp: readonly string[],
): BlockAnchor[] {
  const oldUnique = new Map<string, number>();
  for (let i = oldStart; i < oldEnd; i++) {
    const fp = required(oldFp[i - oldStart]);
    oldUnique.set(fp, oldUnique.has(fp) ? -1 : i);
  }
  const anchors: BlockAnchor[] = [];
  let lastOld = oldStart - 1;
  for (let j = newStart; j < newEnd; j++) {
    const fp = required(newFp[j - newStart]);
    const oldIdx = oldUnique.get(fp);
    if (oldIdx !== undefined && oldIdx > lastOld && required(spans[oldIdx]).node.eq(currentDoc.child(j))) {
      anchors.push({ oldIdx, newIdx: j });
      lastOld = oldIdx;
    }
  }
  return anchors;
}

/**
 * 对中间变化窗口计算基于 `span.node.eq(currentNode)` 的顶层块最长公共子序列（LCS）锚点链。
 */
function computeMiddleLcsAnchors(
  spans: readonly SourceSpan[],
  oldStart: number,
  oldEnd: number,
  currentDoc: Node,
  newStart: number,
  newEnd: number,
): BlockAnchor[] {
  const m = oldEnd - oldStart;
  const n = newEnd - newStart;
  if (m <= 0 || n <= 0) return [];

  const oldFp: string[] = new Array<string>(m);
  const newFp: string[] = new Array<string>(n);
  for (let i = 0; i < m; i++) oldFp[i] = blockFingerprint(required(spans[oldStart + i]).node);
  for (let j = 0; j < n; j++) newFp[j] = blockFingerprint(currentDoc.child(newStart + j));

  if (m > MAX_LCS_WINDOW || n > MAX_LCS_WINDOW || m * n > MAX_LCS_CELLS) {
    return computeChunkedFallbackAnchors(spans, oldStart, oldEnd, currentDoc, newStart, newEnd, oldFp, newFp);
  }

  const cols = n + 1;
  const dp = new Int32Array((m + 1) * cols);
  // 逆向填充 LCS 长度表；指纹一致时才执行 ProseMirror 节点深比对
  for (let i = m - 1; i >= 0; i--) {
    const oFp = oldFp[i];
    const oNode = required(spans[oldStart + i]).node;
    const rowBase = i * cols;
    const nextRowBase = (i + 1) * cols;
    for (let j = n - 1; j >= 0; j--) {
      if (oFp === newFp[j] && oNode.eq(currentDoc.child(newStart + j))) {
        dp[rowBase + j] = dp[nextRowBase + j + 1] + 1;
      } else {
        const down = dp[nextRowBase + j];
        const right = dp[rowBase + j + 1];
        dp[rowBase + j] = Math.max(down, right);
      }
    }
  }

  if (dp[0] === 0) return [];

  const anchors: BlockAnchor[] = [];
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (oldFp[i] === newFp[j] && required(spans[oldStart + i]).node.eq(currentDoc.child(newStart + j))) {
      anchors.push({ oldIdx: oldStart + i, newIdx: newStart + j });
      i++;
      j++;
    } else if (dp[(i + 1) * cols + j] >= dp[i * cols + j + 1]) {
      i++;
    } else {
      j++;
    }
  }
  return anchors;
}

/** 判断相邻两块之间是否存在跨块语法粘连歧义（列表合并或缩进代码块被列表/脚注吸收）。 */
function hasPairBoundaryAmbiguity(left: Node | undefined, right: Node | undefined): boolean {
  if (isListNode(left) && isListNode(right)) return true;
  if ((isListNode(left) || left?.type.name === 'footnote_def')
    && right?.type.name === 'code_block' && right.attrs.markup === 'indent') {
    return true;
  }
  return false;
}

/**
 * 局部保真序列化（块级 LCS 多段锚点对齐）：
 * 先剥离公共前缀与后缀，再对中间窗口求顶层块 LCS 锚点链；
 * 夹在多处分散修改之间的全部未改段落、表格原列宽空格、连续空行、Mermaid、Callout、Details 等均原字节复用 `leadingGap + raw`。
 * 遇到引用/脚注定义变更或跨块语法歧义时安全收敛或回退 null 交整篇写出器处理。
 */
export function serializeWithSourceSpans(
  index: SourceSpanIndex,
  currentDoc: Node,
  writeBlock: (node: Node, previous: Node | undefined, separator: string, first: boolean) => string,
): { text: string; unchangedSpans: SourceSpan[]; changedRange: [number, number] } | null {
  if (!index.usable) return null;
  const oldCount = index.spans.length;
  const newCount = currentDoc.childCount;
  if (newCount === 0) return null;

  // 1) 剥离公共前缀
  let prefix = 0;
  while (prefix < oldCount && prefix < newCount && required(index.spans[prefix]).node.eq(currentDoc.child(prefix))) {
    prefix++;
  }
  if (prefix === oldCount && prefix === newCount) {
    return { text: index.lfSource, unchangedSpans: [...index.spans], changedRange: [0, 0] };
  }

  // 2) 剥离公共后缀
  let suffix = 0;
  while (
    suffix < oldCount - prefix
    && suffix < newCount - prefix
    && required(index.spans[oldCount - 1 - suffix]).node.eq(currentDoc.child(newCount - 1 - suffix))
  ) {
    suffix++;
  }

  const oldMidEnd = oldCount - suffix;
  const newMidEnd = newCount - suffix;

  // 3) 对中间变化窗口求块级 LCS 锚点链
  const midAnchors = computeMiddleLcsAnchors(index.spans, prefix, oldMidEnd, currentDoc, prefix, newMidEnd);

  let anchors: BlockAnchor[] = [];
  for (let i = 0; i < prefix; i++) anchors.push({ oldIdx: i, newIdx: i });
  anchors.push(...midAnchors);
  for (let k = 0; k < suffix; k++) anchors.push({ oldIdx: oldMidEnd + k, newIdx: newMidEnd + k });

  // 4) 首块分隔线保护：原首块变动后新首块若是 horizontal_rule（--- 会与后续 --- 凑成 front_matter），保守回退整篇写出
  if (currentDoc.child(0).type.name === 'horizontal_rule'
    && !(anchors.length > 0 && anchors[0].oldIdx === 0 && anchors[0].newIdx === 0)) {
    return null;
  }

  // 5) 边界歧义收敛：检查每个变更段与左右锚点边界，移除存在列表合并/缩进代码吸收歧义的边界锚点（直至稳定）
  let changed = true;
  while (changed && anchors.length > 0) {
    changed = false;
    const dropAnchorIdx = new Set<number>();
    let prevOld = -1;
    let prevNew = -1;
    for (let a = 0; a <= anchors.length; a++) {
      const anchor = a < anchors.length ? anchors[a] : undefined;
      const nextOld = anchor ? anchor.oldIdx : oldCount;
      const nextNew = anchor ? anchor.newIdx : newCount;
      const oldGapLen = nextOld - prevOld - 1;
      const newGapLen = nextNew - prevNew - 1;
      if (oldGapLen > 0 || newGapLen > 0) {
        // 变更段内部有相邻列表时，交整篇写出器插入防合并注释 `<!-- -->`
        for (let j = prevNew + 1; j + 1 < nextNew; j++) {
          if (hasPairBoundaryAmbiguity(currentDoc.child(j), currentDoc.child(j + 1))) return null;
        }
        if (prevNew >= 0 && newGapLen > 0 && hasPairBoundaryAmbiguity(currentDoc.child(prevNew), currentDoc.child(prevNew + 1))) {
          dropAnchorIdx.add(a - 1);
        }
        if (anchor && newGapLen > 0 && hasPairBoundaryAmbiguity(currentDoc.child(nextNew - 1), currentDoc.child(nextNew))) {
          dropAnchorIdx.add(a);
        }
        if (prevNew >= 0 && anchor && newGapLen === 0 && hasPairBoundaryAmbiguity(currentDoc.child(prevNew), currentDoc.child(nextNew))) {
          dropAnchorIdx.add(a);
        }
      }
      prevOld = nextOld;
      prevNew = nextNew;
    }
    if (dropAnchorIdx.size > 0) {
      anchors = anchors.filter((_, idx) => !dropAnchorIdx.has(idx));
      changed = true;
    }
  }

  if (anchors.length === 0) return null;

  // 6) 跨块依赖保护：若任何被删改（未在锚点中）的旧块或新块涉及引用定义或脚注定义，交整篇写出与复核处理
  const matchedOld = new Set<number>(anchors.map(a => a.oldIdx));
  const matchedNew = new Set<number>(anchors.map(a => a.newIdx));
  for (let i = 0; i < oldCount; i++) {
    if (!matchedOld.has(i) && isRefOrFootnote(index.spans[i])) return null;
  }
  for (let j = 0; j < newCount; j++) {
    if (!matchedNew.has(j) && isRefOrFootnoteNode(currentDoc.child(j))) return null;
  }

  // 7) 按锚点链多段拼接输出，精确复用所有未改锚点块的 `leadingGap + raw` 与文末 `trailingGap`
  const parts: string[] = [];
  const unchangedSpans: SourceSpan[] = [];
  let emittedAny = false;
  let prevOld = -1;
  let prevNew = -1;
  let firstChangedNew = -1;
  let lastChangedNewEnd = -1;

  const emitChangedSegment = (oldSegStart: number, oldSegEnd: number, newSegStart: number, newSegEnd: number): void => {
    if (newSegEnd <= newSegStart) return;
    if (firstChangedNew < 0) firstChangedNew = newSegStart;
    lastChangedNewEnd = newSegEnd;

    let segGap = '';
    if (!emittedAny) {
      segGap = oldSegStart < oldSegEnd && oldSegStart < oldCount ? required(index.spans[oldSegStart]).leadingGap : '';
    } else if (oldSegStart < oldSegEnd && oldSegStart < oldCount) {
      segGap = required(index.spans[oldSegStart]).leadingGap || '\n\n';
    } else {
      segGap = '\n\n';
    }

    const out: string[] = [];
    for (let j = newSegStart; j < newSegEnd; j++) {
      const node = currentDoc.child(j);
      const prev = j > 0 ? currentDoc.child(j - 1) : undefined;
      out.push(writeBlock(node, prev, '\n\n', j === 0));
    }
    parts.push(segGap, out.join('\n\n'));
    emittedAny = true;
  };

  for (const anchor of anchors) {
    emitChangedSegment(prevOld + 1, anchor.oldIdx, prevNew + 1, anchor.newIdx);
    const span = required(index.spans[anchor.oldIdx]);
    let gap: string;
    if (!emittedAny) {
      gap = anchor.oldIdx === 0 ? span.leadingGap : '';
    } else {
      gap = span.leadingGap === '' ? '\n\n' : span.leadingGap;
    }
    parts.push(gap, span.raw);
    unchangedSpans.push(span);
    emittedAny = true;
    prevOld = anchor.oldIdx;
    prevNew = anchor.newIdx;
  }

  emitChangedSegment(prevOld + 1, oldCount, prevNew + 1, newCount);
  parts.push(index.trailingGap);

  return {
    text: parts.join(''),
    unchangedSpans,
    changedRange: firstChangedNew < 0 ? [prefix, newMidEnd] : [firstChangedNew, lastChangedNewEnd],
  };
}
