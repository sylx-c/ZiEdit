// source-spans —— 顶层块源码跨度与局部保真序列化。
// 目标：只改一个标题或少数块时，未改动的块、引用定义、空行间隙与文件末尾多个换行均逐字复用原文。
import type { Token } from 'markdown-it';
import { required } from '../../common/required';
import type { Node } from 'prosemirror-model';
import { createMarkdownTokenParser, toMarkdownLf } from './markdown-parser';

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
  const md = createMarkdownTokenParser();
  let tokens: Token[];
  try {
    tokens = md.parse(lf, {});
  } catch {
    return { revision, lfSource: lf, spans: [], trailingGap: emptyTrail, usable: false };
  }

  const maps: [number, number][] = [];
  let depth = 0;
  for (let i = 0; i < tokens.length; i++) {
    const tok = required(tokens[i]);
    if (tok.nesting === 1) {
      if (depth === 0) {
        if (!tok.map) {
          return { revision, lfSource: lf, spans: [], trailingGap: emptyTrail, usable: false };
        }
        maps.push([tok.map[0], tok.map[1]]);
      }
      depth++;
    } else if (tok.nesting === -1) {
      depth--;
    } else if (depth === 0) {
      if (!tok.map) {
        return { revision, lfSource: lf, spans: [], trailingGap: emptyTrail, usable: false };
      }
      maps.push([tok.map[0], tok.map[1]]);
    }
  }

  if (maps.length !== doc.childCount) {
    return { revision, lfSource: lf, spans: [], trailingGap: emptyTrail, usable: false };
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

/**
 * 局部保真序列化：保留未改动顶层块的 raw、leadingGap 与文件末尾 trailingGap。
 * 遇到引用/脚注定义变更或相邻列表/缩进代码块歧义时，自动回退 null 交整篇写出器处理。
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

  // 前缀匹配
  let prefix = 0;
  while (prefix < oldCount && prefix < newCount && required(index.spans[prefix]).node.eq(currentDoc.child(prefix))) {
    prefix++;
  }
  // 完全相同直接复用原文
  if (prefix === oldCount && prefix === newCount) {
    return { text: index.lfSource, unchangedSpans: [...index.spans], changedRange: [0, 0] };
  }

  // 后缀匹配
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

  // 若变更区涉及引用定义或脚注定义，交整篇写出与 review 核查，避免遗漏跨块依赖
  for (let i = prefix; i < oldMidEnd; i++) {
    if (isRefOrFootnote(index.spans[i])) return null;
  }
  for (let i = prefix; i < newMidEnd; i++) {
    const t = currentDoc.child(i).type.name;
    if (t === 'footnote_def') return null;
  }

  // 若变更区边界紧邻列表/缩进代码块/分隔线（首块），保守退回整篇写出处理跨块语法歧义
  const checkBoundaryAmbiguity = (left: Node | undefined, right: Node | undefined, atStart: boolean): boolean => {
    if (atStart && right?.type.name === 'horizontal_rule') return true;
    if (isListNode(left) && isListNode(right)) return true;
    if ((isListNode(left) || left?.type.name === 'footnote_def') && right?.type.name === 'code_block' && right.attrs.markup === 'indent') {
      return true;
    }
    return false;
  };
  if (prefix > 0 && newMidEnd > prefix && checkBoundaryAmbiguity(currentDoc.child(prefix - 1), currentDoc.child(prefix), false)) {
    return null;
  }
  if (suffix > 0 && newMidEnd > prefix && checkBoundaryAmbiguity(currentDoc.child(newMidEnd - 1), currentDoc.child(newMidEnd), false)) {
    return null;
  }
  if (prefix === 0 && newCount > 0 && currentDoc.child(0).type.name === 'horizontal_rule') {
    return null;
  }
  if (prefix > 0 && newMidEnd === prefix && suffix > 0 && checkBoundaryAmbiguity(currentDoc.child(prefix - 1), currentDoc.child(newMidEnd), false)) {
    return null;
  }

  const parts: string[] = [];
  const unchangedSpans: SourceSpan[] = [];
  for (let i = 0; i < prefix; i++) {
    const span = required(index.spans[i]);
    parts.push(span.leadingGap, span.raw);
    unchangedSpans.push(span);
  }

  // 变更区前导间隙：尽量复用原位置首块的 leadingGap
  const midGap = prefix < oldCount ? required(index.spans[prefix]).leadingGap : (prefix > 0 ? '\n\n' : '');
  const midOut: string[] = [];
  for (let i = prefix; i < newMidEnd; i++) {
    const node = currentDoc.child(i);
    const prev = i > 0 ? currentDoc.child(i - 1) : undefined;
    midOut.push(writeBlock(node, prev, '\n\n', i === 0));
  }
  if (midOut.length > 0) {
    parts.push(midGap, midOut.join('\n\n'));
  }

  for (let i = oldMidEnd; i < oldCount; i++) {
    const span = required(index.spans[i]);
    // 若中间被删空且当前是后缀首块、位于文档开头，则不带前导空行；
    // 若前面刚插入新块而原后缀首块曾是文档首块（leadingGap 为空），必须补块间空行。
    let gap = (prefix === 0 && midOut.length === 0 && i === oldMidEnd) ? '' : span.leadingGap;
    if (i === oldMidEnd && midOut.length > 0 && gap === '') gap = '\n\n';
    parts.push(gap, span.raw);
    unchangedSpans.push(span);
  }

  parts.push(index.trailingGap);
  return {
    text: parts.join(''),
    unchangedSpans,
    changedRange: [prefix, newMidEnd],
  };
}
