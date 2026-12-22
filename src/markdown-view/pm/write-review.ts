// write-review —— 写出前独立语义与原文保真复核。
// 目标：在覆盖原件之前重解析候选源码，确保未编辑原文未被重写且语义结构未发生意外漂移。
import type { Node } from 'prosemirror-model';
import { parseMarkdownSafely } from './markdown-parser';
import type { SourceSpan } from './source-spans';

export type WriteReviewStatus = 'ok' | 'stale' | 'unexpected_change';

export interface WriteReviewDiff {
  readonly kind: 'reparse_failed' | 'semantic_drift' | 'unchanged_span_modified';
  readonly message: string;
  readonly expected?: string;
  readonly actual?: string;
  readonly line?: number;
}

export interface MarkdownWriteReview {
  readonly status: WriteReviewStatus;
  readonly revision: number;
  readonly reason?: string;
  readonly diffs: readonly WriteReviewDiff[];
}

export interface ReviewMarkdownWriteInput {
  readonly revision: number;
  readonly expectedRevision?: number;
  readonly candidateDoc: Node;
  readonly candidateText: string;
  readonly unchangedSpans?: readonly SourceSpan[];
}

/** 规范化文档结构轮廓用于重解析等价核查（忽略列表防合并空注释与松紧推导差异）。 */
function semanticOutline(node: Node, depth = 0, out: string[] = []): string[] {
  node.forEach(child => {
    if (child.type.name === 'raw_block' && child.textContent.trim() === '<!-- -->') return;
    let label = child.type.name;
    if (child.isText) {
      const marks = child.marks.map(m => `${m.type.name}${m.attrs.href ? `(${m.attrs.href})` : ''}`).sort().join(',');
      label = `"${child.text}"${marks ? `[${marks}]` : ''}`;
    } else if (child.type.name === 'heading') {
      label = `heading(${child.attrs.level})`;
    } else if (child.type.name === 'image') {
      label = `image(${child.attrs.src ?? ''}|${child.attrs.alt ?? ''})`;
    } else if (child.type.name === 'math_inline' || child.type.name === 'math_block') {
      label = `${child.type.name}(${child.attrs.source ?? ''})`;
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
  });
  return out;
}

/**
 * 独立复核候选 Markdown 源码是否安全可写：
 * 1) 修订一致性；
 * 2) 重解析必须成功；
 * 3) 重解析后的语义轮廓与候选文档一致；
 * 4) 声明为未改动的源段必须仍逐字出现在候选文本中（按先后顺序匹配）。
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

  const reparsed = parseMarkdownSafely(input.candidateText);
  if (!reparsed.ok) {
    return {
      status: 'unexpected_change',
      revision: input.revision,
      reason: 'REPARSE_FAILED',
      diffs: [{
        kind: 'reparse_failed',
        message: reparsed.error.message,
      }],
    };
  }

  const diffs: WriteReviewDiff[] = [];
  const expectedLines = semanticOutline(input.candidateDoc);
  const actualLines = semanticOutline(reparsed.doc);
  if (expectedLines.length !== actualLines.length || expectedLines.some((line, i) => line !== actualLines[i])) {
    const firstDiff = expectedLines.findIndex((line, i) => line !== actualLines[i]);
    const at = firstDiff >= 0 ? firstDiff : Math.min(expectedLines.length, actualLines.length);
    diffs.push({
      kind: 'semantic_drift',
      message: `Semantic structure changed at outline entry ${at + 1}`,
      expected: expectedLines[at] ?? '<end>',
      actual: actualLines[at] ?? '<end>',
    });
  }

  if (input.unchangedSpans && input.unchangedSpans.length > 0) {
    let cursor = 0;
    for (const span of input.unchangedSpans) {
      if (!span.raw) continue;
      const found = input.candidateText.indexOf(span.raw, cursor);
      if (found < 0) {
        diffs.push({
          kind: 'unchanged_span_modified',
          message: `Unchanged ${span.kind} span was unexpectedly rewritten`,
          expected: span.raw.slice(0, 160),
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
      reason: first.kind.toUpperCase(),
      diffs,
    };
  }

  return { status: 'ok', revision: input.revision, diffs: [] };
}
