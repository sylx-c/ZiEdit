// chapters —— Markdown 章节树、分章字数、大纲编辑事务与拆并文件规划。
// 复用 sourceHeadings 同一套围栏排除规则；拖动与键盘共用同一预览与校验逻辑。
import { sourceHeadings } from './pm/markdown-parser';
import { required } from '../common/required';

export interface ChapterSection {
  readonly id: string;
  readonly revision: number;
  readonly headingPosition: number;
  readonly level: number;
  readonly title: string;
  readonly anchor: string;
  readonly parentId: string | null;
  /** UTF-16 字符半开区间 [start, end)，覆盖本标题及其全部子章正文。 */
  readonly range: readonly [start: number, end: number];
  /** 1-based 起始/结束行号（含）。 */
  readonly lineRange: readonly [startLine: number, endLine: number];
  readonly wordCount: number;
}

export interface ChapterTree {
  readonly revision: number;
  readonly frontMatter: string;
  readonly preamble: string;
  readonly sections: readonly ChapterSection[];
}

function lineStartOffsets(source: string): number[] {
  const starts = [0];
  for (let i = 0; i < source.length; i++) {
    if (source.charCodeAt(i) === 10) starts.push(i + 1);
  }
  return starts;
}

function countWords(text: string): number {
  const cjk = (text.match(/[\u4e00-\u9fff\u3400-\u4dbf]/g) ?? []).length;
  const latin = (text.replace(/[\u4e00-\u9fff\u3400-\u4dbf]/g, ' ').match(/[A-Za-z0-9_]+/g) ?? []).length;
  return cjk + latin;
}

function slugAnchor(title: string): string {
  return title.trim().toLowerCase().replace(/[^\p{L}\p{N}\s-]/gu, '').replace(/\s+/g, '-') || 'section';
}

function extractFrontMatter(source: string): { frontMatter: string; bodyStart: number } {
  if (!source.startsWith('---\n')) return { frontMatter: '', bodyStart: 0 };
  const close = source.indexOf('\n---', 4);
  if (close < 0) return { frontMatter: '', bodyStart: 0 };
  const lineEnd = source.indexOf('\n', close + 4);
  const end = lineEnd < 0 ? source.length : lineEnd + 1;
  return { frontMatter: source.slice(0, end), bodyStart: end };
}

/** 生成章节树：排除围栏内伪标题，同名标题以顺序后缀区分唯一锚点与 ID。 */
export function buildChapterTree(source: string, revision = 0): ChapterTree {
  const headings = sourceHeadings(source);
  const starts = lineStartOffsets(source);
  const { frontMatter, bodyStart } = extractFrontMatter(source);
  const anchorCounts = new Map<string, number>();
  const sections: ChapterSection[] = [];
  const stack: { id: string; level: number }[] = [];

  for (let i = 0; i < headings.length; i++) {
    const h = required(headings[i]);
    const startLine = h.line;
    const headingPos = starts[startLine - 1] ?? 0;
    // 子章结束位置：下一个同级或更高级标题行首之前
    let endLine = starts.length;
    let endPos = source.length;
    for (let j = i + 1; j < headings.length; j++) {
      if (required(headings[j]).level <= h.level) {
        endLine = required(headings[j]).line - 1;
        endPos = starts[required(headings[j]).line - 1] ?? source.length;
        break;
      }
    }
    while (stack.length > 0 && required(stack[stack.length - 1]).level >= h.level) stack.pop();
    const parentId = stack.length > 0 ? required(stack[stack.length - 1]).id : null;
    const baseAnchor = slugAnchor(h.plain);
    const seen = anchorCounts.get(baseAnchor) ?? 0;
    anchorCounts.set(baseAnchor, seen + 1);
    const anchor = seen === 0 ? baseAnchor : `${baseAnchor}-${seen + 1}`;
    const id = `sec-${startLine}-${i}`;
    const slice = source.slice(headingPos, endPos);
    sections.push({
      id,
      revision,
      headingPosition: headingPos,
      level: h.level,
      title: h.plain,
      anchor,
      parentId,
      range: [headingPos, endPos],
      lineRange: [startLine, Math.max(startLine, endLine)],
      wordCount: countWords(slice),
    });
    stack.push({ id, level: h.level });
  }

  const firstStart = sections.length > 0 ? required(sections[0]).range[0] : source.length;
  const preamble = firstStart > bodyStart ? source.slice(bodyStart, firstStart) : '';

  return { revision, frontMatter, preamble, sections };
}

export type ChapterEditAction =
  | { readonly kind: 'delete'; readonly sectionId: string }
  | { readonly kind: 'duplicate'; readonly sectionId: string }
  | { readonly kind: 'shiftLevel'; readonly sectionId: string; readonly delta: number }
  | { readonly kind: 'moveBefore'; readonly sectionId: string; readonly targetSectionId: string };

export type ChapterEditResult =
  | { readonly ok: true; readonly text: string; readonly affectedRange: readonly [number, number] }
  | { readonly ok: false; readonly reason: 'REVISION_STALE' | 'SECTION_NOT_FOUND' | 'SELF_CONTAINMENT' | 'INVALID_LEVEL' };

function adjustHeadingLevels(fragment: string, delta: number): string | null {
  let valid = true;
  const lines = fragment.split('\n');
  let inFence: { char: string; len: number } | null = null;
  const out = lines.map(line => {
    const mark = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    if (inFence) {
      if (mark && mark[0] === inFence.char && mark.length >= inFence.len && line.slice(mark.length).trim() === '') inFence = null;
      return line;
    }
    if (mark) { inFence = { char: required(mark[0]), len: mark.length }; return line; }
    const hm = /^(#{1,6})([ \t]+.*)$/.exec(line);
    if (!hm) return line;
    const next = required(hm[1]).length + delta;
    if (next < 1 || next > 6) {
      valid = false;
      return line;
    }
    return required('#'.repeat(next) + hm[2]);
  });
  return valid ? out.join('\n') : null;
}

/** 拖动与键盘共用的整章（含子章）编辑函数，阻止自包含与越界层级。 */
export function applyChapterEdit(
  source: string,
  expectedRevision: number,
  currentRevision: number,
  action: ChapterEditAction,
): ChapterEditResult {
  if (expectedRevision !== currentRevision) return { ok: false, reason: 'REVISION_STALE' };
  const tree = buildChapterTree(source, currentRevision);
  const sec = tree.sections.find(s => s.id === action.sectionId);
  if (!sec) return { ok: false, reason: 'SECTION_NOT_FOUND' };
  const [start, end] = sec.range;
  const chunk = source.slice(start, end);

  if (action.kind === 'delete') {
    return {
      ok: true,
      text: source.slice(0, start) + source.slice(end),
      affectedRange: [start, end],
    };
  }
  if (action.kind === 'duplicate') {
    const sep = chunk.endsWith('\n') ? '' : '\n\n';
    return {
      ok: true,
      text: source.slice(0, end) + sep + chunk + source.slice(end),
      affectedRange: [end, end + chunk.length + sep.length],
    };
  }
  if (action.kind === 'shiftLevel') {
    const shifted = adjustHeadingLevels(chunk, action.delta);
    if (shifted === null) return { ok: false, reason: 'INVALID_LEVEL' };
    return {
      ok: true,
      text: source.slice(0, start) + shifted + source.slice(end),
      affectedRange: [start, end],
    };
  }
  // moveBefore
  const target = tree.sections.find(s => s.id === action.targetSectionId);
  if (!target) return { ok: false, reason: 'SECTION_NOT_FOUND' };
  // 禁止将父章移入自己的子章或自身区间（自包含）
  if (target.range[0] >= start && target.range[0] < end) {
    return { ok: false, reason: 'SELF_CONTAINMENT' };
  }
  const without = source.slice(0, start) + source.slice(end);
  const insertAt = target.range[0] > start ? target.range[0] - (end - start) : target.range[0];
  return {
    ok: true,
    text: without.slice(0, insertAt) + chunk + without.slice(insertAt),
    affectedRange: [Math.min(start, insertAt), Math.max(end, insertAt + chunk.length)],
  };
}

export interface SplitFilePlan {
  readonly fileName: string;
  readonly sectionId: string;
  readonly title: string;
  readonly content: string;
  readonly conflict: boolean;
}

export interface ChapterSplitPlan {
  readonly level: number;
  readonly frontMatter: string;
  readonly files: readonly SplitFilePlan[];
  readonly duplicateFileNames: readonly string[];
}

function safeFileSlug(title: string): string {
  return title.trim().replace(/[<>:"/\\|?*\0]/g, '-').replace(/\s+/g, '-').slice(0, 64) || 'chapter';
}

/** 按指定标题层级规划拆分文件清单，前言只保留在首份文件，同名文件显式标记并自动编号。 */
export function planChapterSplit(source: string, level: number): ChapterSplitPlan {
  const tree = buildChapterTree(source);
  const targets = tree.sections.filter(s => s.level === level);
  const usedNames = new Map<string, number>();
  const duplicates: string[] = [];
  const files: SplitFilePlan[] = [];

  for (let i = 0; i < targets.length; i++) {
    const sec = required(targets[i]);
    const base = safeFileSlug(sec.title);
    const seen = usedNames.get(base.toLowerCase()) ?? 0;
    usedNames.set(base.toLowerCase(), seen + 1);
    const conflict = seen > 0;
    if (conflict) duplicates.push(base);
    const indexPrefix = String(i + 1).padStart(2, '0');
    const fileName = `${indexPrefix}-${conflict ? `${base}-${seen + 1}` : base}.md`;
    const body = source.slice(sec.range[0], sec.range[1]);
    const content = (i === 0 && tree.frontMatter ? tree.frontMatter : '') + (i === 0 && tree.preamble ? tree.preamble : '') + body;
    files.push({ fileName, sectionId: sec.id, title: sec.title, content, conflict });
  }

  return { level, frontMatter: tree.frontMatter, files, duplicateFileNames: duplicates };
}

/** 按指定顺序合并多份章节文稿：前言仅保留首次出现的一份，后续章节无丢失拼接。 */
export function planChapterMerge(inputs: readonly { readonly fileName: string; readonly content: string }[]): {
  readonly content: string;
  readonly skippedDuplicateFrontMatters: readonly string[];
} {
  let keptFrontMatter = '';
  const skippedDuplicateFrontMatters: string[] = [];
  const bodies: string[] = [];

  for (const item of inputs) {
    const { frontMatter, bodyStart } = extractFrontMatter(item.content);
    if (frontMatter) {
      if (!keptFrontMatter) {
        keptFrontMatter = frontMatter;
      } else {
        skippedDuplicateFrontMatters.push(item.fileName);
      }
    }
    const body = item.content.slice(bodyStart);
    if (body) bodies.push(body);
  }

  const joined = bodies.join('');
  return {
    content: keptFrontMatter + joined,
    skippedDuplicateFrontMatters,
  };
}
