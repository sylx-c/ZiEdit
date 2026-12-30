// write-review —— 写出前独立语义与原文保真复核。
// 目标：在覆盖原件或切回源码之前重解析候选源码，确保未编辑原文未被重写且语义结构与关键属性未发生意外漂移。
import type { Mark, Node } from 'prosemirror-model';
import { getDocEmojiTable, parseMarkdownSafely } from './markdown-parser';
import type { EmojiTable } from './markdown-rules';
import type { SourceSpan } from './source-spans';

export type WriteReviewStatus = 'ok' | 'stale' | 'unexpected_change';

/** 结构化写回复核问题码，供调用方与双语界面按码精准渲染，不依赖自然语言子串匹配。 */
export type WriteReviewIssueCode =
  | 'REVISION_CHANGED'
  | 'REPARSE_FAILED'
  | 'SEMANTIC_DRIFT'
  | 'UNCHANGED_SPAN_MODIFIED'
  | 'UNCHANGED_SPAN_ORDER_BROKEN';

export interface WriteReviewDiff {
  readonly kind: 'reparse_failed' | 'semantic_drift' | 'unchanged_span_modified';
  readonly code: WriteReviewIssueCode;
  readonly message: string;
  readonly expected?: string;
  readonly actual?: string;
  readonly line?: number;
}

export interface MarkdownWriteReview {
  readonly status: WriteReviewStatus;
  readonly revision: number;
  readonly reason?: WriteReviewIssueCode;
  readonly diffs: readonly WriteReviewDiff[];
}

export interface ReviewUnchangedSpan {
  readonly kind: string;
  readonly raw: string;
  readonly sourceRange: readonly [start: number, end: number];
  readonly nodeRange: readonly [from: number, to: number];
}

export interface ReviewAgainstOutlineInput {
  readonly revision: number;
  readonly candidateText: string;
  readonly expectedLines: readonly string[];
  readonly unchangedSpans?: readonly ReviewUnchangedSpan[];
  readonly emojiTable?: EmojiTable | null;
}

export interface ReviewMarkdownWriteInput {
  readonly revision: number;
  readonly expectedRevision?: number;
  readonly candidateDoc: Node;
  readonly candidateText: string;
  readonly unchangedSpans?: readonly SourceSpan[];
  /** 指定与候选文档解析时一致的表情表快照，消除异步加载竞态导致的误报。 */
  readonly emojiTable?: EmojiTable | null;
}

function summarizeMark(mark: Mark): string {
  if (mark.type.name === 'link') {
    const title = mark.attrs.title == null ? '' : String(mark.attrs.title);
    return `link(${mark.attrs.href ?? ''}|title=${title})`;
  }
  if (mark.type.name === 'text_color') {
    return `text_color(${mark.attrs.color ?? ''})`;
  }
  return mark.type.name;
}

function summarizeMarks(marks: readonly Mark[]): string {
  if (marks.length === 0) return '';
  return `[${marks.map(summarizeMark).sort().join(',')}]`;
}

function lineNumberAt(text: string, offset: number): number {
  let line = 1;
  const end = Math.min(offset, text.length);
  for (let i = 0; i < end; i++) {
    if (text.charCodeAt(i) === 10) line++;
  }
  return line;
}

function appendSemanticOutlineNode(child: Node, depth: number, out: string[]): void {
  if (child.type.name === 'raw_block' && child.textContent.trim() === '<!-- -->') return;
  let label = child.type.name;
  if (child.isText) {
    label = `"${child.text}"${summarizeMarks(child.marks)}`;
  } else if (child.type.name === 'heading') {
    label = `heading(${child.attrs.level})`;
  } else if (child.type.name === 'image') {
    const title = child.attrs.title == null ? '' : String(child.attrs.title);
    const width = child.attrs.width == null ? '' : String(child.attrs.width);
    const height = child.attrs.height == null ? '' : String(child.attrs.height);
    label = `image(${child.attrs.src ?? ''}|${child.attrs.alt ?? ''}|title=${title}|w=${width}|h=${height})${summarizeMarks(child.marks)}`;
  } else if (child.type.name === 'math_inline' || child.type.name === 'math_block') {
    label = `${child.type.name}(${child.attrs.source ?? ''})`;
  } else if (child.type.name === 'mermaid_block') {
    label = `mermaid_block(${child.attrs.source ?? ''})`;
  } else if (child.type.name === 'front_matter') {
    label = `front_matter(${child.attrs.raw ?? ''})`;
  } else if (child.type.name === 'callout') {
    label = `callout(${child.attrs.type ?? ''}|${child.attrs.fold ?? ''}|${child.attrs.title ?? ''})`;
  } else if (child.type.name === 'details') {
    label = `details(open=${child.attrs.open ? '1' : '0'})`;
  } else if (child.type.name === 'table_cell' || child.type.name === 'table_header') {
    label = `${child.type.name}(align=${child.attrs.align ?? ''})`;
  } else if (child.type.name === 'html_align') {
    label = `html_align(${child.attrs.tag ?? ''}|${child.attrs.align ?? ''})`;
  } else if (child.type.name === 'code_block') {
    label = `code_block(${child.attrs.lang ?? ''}|${child.textContent})`;
  } else if (child.type.name === 'bullet_list' || child.type.name === 'ordered_list') {
    const start = child.type.name === 'ordered_list' ? `,order=${child.attrs.order}` : '';
    label = `${child.type.name}(${child.attrs.markup ?? ''}${start})`;
  } else if (child.type.name === 'task_item') {
    label = `task_item(${child.attrs.checked ? 'x' : ' '})`;
  } else if (child.type.name === 'footnote_ref' || child.type.name === 'footnote_def') {
    label = `${child.type.name}(${child.attrs.label ?? ''})`;
  } else if (child.type.name === 'raw_block' || child.type.name === 'raw_inline') {
    label = `${child.type.name}(${child.textContent})`;
  }
  out.push(`${'  '.repeat(depth)}${label}`);
  if (child.isBlock && !child.isAtom) semanticOutline(child, depth + 1, out);
}

/** 规范化文档结构轮廓用于重解析等价核查（覆盖全部块与行内关键语义属性；忽略列表防合并空注释与松紧推导差异）。 */
export function semanticOutline(node: Node, depth = 0, out: string[] = []): string[] {
  node.forEach(child => { appendSemanticOutlineNode(child, depth, out); });
  return out;
}

/** 分片计算顶层文档语义轮廓，每片控制在 6ms 内并让出事件循环，供后台恢复快照零阻塞使用。 */
export async function semanticOutlineChunked(
  doc: Node,
  shouldAbort?: () => boolean,
  sliceBudgetMs = 6,
): Promise<string[] | null> {
  const out: string[] = [];
  let sliceStart = performance.now();
  for (let i = 0; i < doc.childCount; i++) {
    if (shouldAbort?.()) return null;
    appendSemanticOutlineNode(doc.child(i), 0, out);
    if (i + 1 < doc.childCount && performance.now() - sliceStart >= sliceBudgetMs) {
      await new Promise<void>(resolve => setTimeout(resolve, 0));
      if (shouldAbort?.()) return null;
      sliceStart = performance.now();
    }
  }
  return out;
}

/**
 * 基于已生成的期望语义轮廓复核候选 Markdown 文本（主线程同步复核与后台 Worker 共用唯一实现）。
 */
export function reviewCandidateTextAgainstOutline(input: ReviewAgainstOutlineInput): MarkdownWriteReview {
  const parseOptions = 'emojiTable' in input && input.emojiTable !== undefined
    ? { emojiTable: input.emojiTable }
    : undefined;
  const reparsed = parseMarkdownSafely(input.candidateText, parseOptions);
  if (!reparsed.ok) {
    return {
      status: 'unexpected_change',
      revision: input.revision,
      reason: 'REPARSE_FAILED',
      diffs: [{
        kind: 'reparse_failed',
        code: 'REPARSE_FAILED',
        message: reparsed.error.message,
      }],
    };
  }

  const diffs: WriteReviewDiff[] = [];
  const expectedLines = input.expectedLines;
  const actualLines = semanticOutline(reparsed.doc);
  if (expectedLines.length !== actualLines.length || expectedLines.some((line, i) => line !== actualLines[i])) {
    const firstDiff = expectedLines.findIndex((line, i) => line !== actualLines[i]);
    const at = firstDiff >= 0 ? firstDiff : Math.min(expectedLines.length, actualLines.length);
    diffs.push({
      kind: 'semantic_drift',
      code: 'SEMANTIC_DRIFT',
      message: `Semantic structure changed at outline entry ${at + 1}`,
      expected: expectedLines[at] ?? '<end>',
      actual: actualLines[at] ?? '<end>',
    });
  }

  if (input.unchangedSpans && input.unchangedSpans.length > 0) {
    let prevSourceEnd = -1;
    let prevNodeEnd = -1;
    let cursor = 0;
    for (const span of input.unchangedSpans) {
      if (span.sourceRange[0] < prevSourceEnd || span.nodeRange[0] < prevNodeEnd) {
        diffs.push({
          kind: 'unchanged_span_modified',
          code: 'UNCHANGED_SPAN_ORDER_BROKEN',
          message: `Unchanged ${span.kind} span order is not monotonic`,
          expected: span.raw.slice(0, 160),
        });
        break;
      }
      prevSourceEnd = span.sourceRange[1];
      prevNodeEnd = span.nodeRange[1];
      if (!span.raw) continue;
      const found = input.candidateText.indexOf(span.raw, cursor);
      if (found < 0) {
        diffs.push({
          kind: 'unchanged_span_modified',
          code: 'UNCHANGED_SPAN_MODIFIED',
          message: `Unchanged ${span.kind} span was unexpectedly rewritten`,
          expected: span.raw.slice(0, 160),
          line: lineNumberAt(input.candidateText, cursor),
        });
        break;
      }
      cursor = found + span.raw.length;
    }
  }

  const first = diffs[0];
  if (first) {
    return {
      status: 'unexpected_change',
      revision: input.revision,
      reason: first.code,
      diffs,
    };
  }

  return { status: 'ok', revision: input.revision, diffs: [] };
}

/**
 * 独立复核候选 Markdown 源码是否安全可写：
 * 1) 修订一致性；
 * 2) 重解析必须成功（与候选文档使用同一确定性表情表快照）；
 * 3) 重解析后的完整语义轮廓与候选文档一致；
 * 4) 声明为未改动的源段自身位置单调递增，且仍按先后顺序逐字出现在候选文本中。
 */
export function reviewMarkdownWrite(input: ReviewMarkdownWriteInput): MarkdownWriteReview {
  if (input.expectedRevision !== undefined && input.expectedRevision !== input.revision) {
    return {
      status: 'stale',
      revision: input.revision,
      reason: 'REVISION_CHANGED',
      diffs: [],
    };
  }

  const boundEmoji = 'emojiTable' in input ? input.emojiTable : getDocEmojiTable(input.candidateDoc);
  return reviewCandidateTextAgainstOutline({
    revision: input.revision,
    candidateText: input.candidateText,
    expectedLines: semanticOutline(input.candidateDoc),
    unchangedSpans: input.unchangedSpans,
    ...(boundEmoji !== undefined ? { emojiTable: boundEmoji } : {}),
  });
}
