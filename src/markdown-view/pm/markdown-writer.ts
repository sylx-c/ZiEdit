import type { Mark, Node } from 'prosemirror-model';
import {
  createMarkdownTokenParser, firstLinkifiedRange, normalizeReferenceLabel, parseMarkdownSafely,
} from './markdown-parser';
import { getEmojiTableSnapshot, isEmojiShortcodeAlias, type EmojiTable } from './markdown-rules';
import { markdownSchema } from './schema';

export interface ReferenceDefinition {
  readonly href: string;
  readonly title: string | null;
}

export type ReferenceMap = ReadonlyMap<string, ReferenceDefinition>;

function children(node: Node): Node[] {
  const result: Node[] = [];
  node.forEach(child => { result.push(child); });
  return result;
}

function attr(value: unknown): string {
  return String(value ?? '').replace(/[&"<>\n\r]/g, char => ({
    '&': '&amp;', '"': '&quot;', '<': '&lt;', '>': '&gt;', '\n': '&#10;', '\r': '&#13;',
  })[char] ?? char);
}

const REF_DEF_START_RE = /^ {0,3}\[[^\]]+\]:/;
const HTML_ENTITY_RE = /^&(?:#\d{1,7}|#x[0-9a-fA-F]{1,6}|[a-zA-Z][a-zA-Z0-9]{1,31});/;
const EMOJI_ALIAS_AT_RE = /^:([\w+-]+):/;

/** 收集文档中全部有效的引用式链接定义，供写回时按 `[text][refId]` 保真及防止裸 `[label]` 误触引用。 */
export function collectDocumentReferences(doc: Node): ReferenceMap {
  const rawDefs: string[] = [];
  doc.descendants(node => {
    if (node.type === markdownSchema.nodes.raw_block) {
      const text = node.textContent;
      if (REF_DEF_START_RE.test(text)) rawDefs.push(text);
      return false;
    }
    return true;
  });
  if (rawDefs.length === 0) return new Map();
  const env: { references?: Record<string, { href: string; title: string }> } = {};
  try {
    createMarkdownTokenParser({ emojiTable: null }).parse(rawDefs.join('\n\n'), env);
  } catch {
    return new Map();
  }
  const map = new Map<string, ReferenceDefinition>();
  if (env.references) {
    for (const [key, value] of Object.entries(env.references)) {
      map.set(key, { href: value.href, title: value.title ? value.title : null });
    }
  }
  return map;
}

interface EscapeContext {
  readonly table: boolean;
  readonly start: boolean;
  readonly end: boolean;
  readonly inHeading?: boolean;
  readonly atOffsets?: readonly number[];
  readonly colonOffsets?: readonly number[];
  readonly literalEquals?: boolean;
  readonly prevChar?: string;
  readonly nextChar?: string;
  readonly dollarCountInBlock?: number;
  readonly tildeCountInBlock?: number;
  readonly hasFollowingCloseBracket?: boolean;
  readonly refs?: ReferenceMap;
  readonly emojiTable?: EmojiTable | null;
}

function isLineStartAt(text: string, pos: number, blockStart: boolean): { atLineStart: boolean; indent: number } {
  let i = pos - 1;
  let spaces = 0;
  while (i >= 0 && text.charCodeAt(i) === 0x20 /* space */) {
    spaces++;
    i--;
  }
  if (i < 0) return { atLineStart: blockStart && spaces <= 3, indent: spaces };
  return { atLineStart: text.charCodeAt(i) === 0x0a /* \n */ && spaces <= 3, indent: spaces };
}

function isOnlyEqualsLine(text: string, pos: number, blockStart: boolean): boolean {
  const { atLineStart } = isLineStartAt(text, pos, blockStart);
  if (!atLineStart) return false;
  let i = pos;
  while (i < text.length && text[i] === '=') i++;
  while (i < text.length && (text[i] === ' ' || text[i] === '\t')) i++;
  return i === text.length || text[i] === '\n';
}

function shouldEscapeOpenBracket(text: string, at: number, ctx: EscapeContext): boolean {
  const prev = at > 0 ? text[at - 1] : (ctx.prevChar ?? '');
  const next = at + 1 < text.length ? text[at + 1] : (ctx.nextChar ?? '');
  if (prev === '!' || next === '^') return true;
  const rest = text.slice(at);
  const { atLineStart } = isLineStartAt(text, at, ctx.start);
  if (atLineStart) {
    if (/^\[TOC\][ \t]*(?:\n|$)/i.test(rest)) return true;
    if (/^\[[^\]]+\]:/.test(rest)) return true;
    if (/^\[[ xX]\](?:[ \t]|\n|$)/.test(rest)) return true;
    if (/^\[![A-Za-z][A-Za-z0-9_-]*\]/.test(rest)) return true;
  }
  // 向后查找同行内配对的 `]`，判断是否紧随 `(` / `[` 或命中当前文档的引用定义
  let depth = 0;
  let closeAt = -1;
  for (let i = at + 1; i < text.length; i++) {
    const ch = text[i];
    if (ch === '\n') break;
    if (ch === '\\') { i++; continue; }
    if (ch === '[') depth++;
    else if (ch === ']') {
      if (depth === 0) { closeAt = i; break; }
      depth--;
    }
  }
  if (closeAt >= 0) {
    const afterClose = closeAt + 1 < text.length ? text[closeAt + 1] : (ctx.nextChar ?? '');
    if (afterClose === '(' || afterClose === '[') return true;
    if (ctx.refs && ctx.refs.size > 0) {
      const label = normalizeReferenceLabel(text.slice(at + 1, closeAt));
      if (label && ctx.refs.has(label)) return true;
    }
    return false;
  }
  return ctx.hasFollowingCloseBracket === true;
}

/**
 * 上下文位置感知最小转义：
 * 普通句中非行首的 `#`、普通 `:`、`!`、`=`、`&`、`~`、单 `$`、非行首 `>`、无歧义 `[` 零多余反斜杠；
 * 仅在所处上下文确实会触发 Markdown 块/行内语法时才精确转义。
 */
function escapeText(text: string, ctx: EscapeContext): string {
  const entities = (spaces: string) => spaces.replace(/[ \t]/g, space => space === ' ' ? '&#32;' : '&#9;');
  const atOffsets = ctx.atOffsets ?? [];
  const colonOffsets = ctx.colonOffsets ?? [];
  const emojiTable = ctx.emojiTable !== undefined ? ctx.emojiTable : getEmojiTableSnapshot();
  const prevBoundary = ctx.prevChar ?? '';
  const nextBoundary = ctx.nextChar ?? '';
  const dollarCount = ctx.dollarCountInBlock ?? (text.match(/\$/g)?.length ?? 0);
  const tildeCount = ctx.tildeCountInBlock ?? (text.match(/~/g)?.length ?? 0);

  let escaped = text.replace(/[\\`*_[<>!&~^=$:#@]/g, (char: string, at: number) => {
    const prev = at > 0 ? text[at - 1] : prevBoundary;
    const next = at + 1 < text.length ? text[at + 1] : nextBoundary;
    switch (char) {
      case '\\':
      case '`':
      case '*':
      case '_':
      case '<':
      case '^':
        return `\\${char}`;
      case '@':
        return atOffsets.includes(at) ? '\\@' : '@';
      case ':': {
        if (colonOffsets.includes(at)) return '\\:';
        if (emojiTable) {
          const m = EMOJI_ALIAS_AT_RE.exec(text.slice(at));
          if (m && isEmojiShortcodeAlias(m[1], emojiTable)) return '\\:';
        }
        return ':';
      }
      case '!':
        return next === '[' ? '\\!' : '!';
      case '#': {
        const { atLineStart } = isLineStartAt(text, at, ctx.start);
        if (atLineStart) {
          let runEnd = at;
          while (runEnd < text.length && text[runEnd] === '#') runEnd++;
          const runLen = runEnd - at;
          const afterRun = runEnd < text.length ? text[runEnd] : nextBoundary;
          if (runLen <= 6 && (afterRun === '' || afterRun === ' ' || afterRun === '\t' || afterRun === '\n')) {
            return '\\#';
          }
        }
        if (ctx.inHeading) {
          const tail = text.slice(at);
          if (/^#+[ \t]*(?:\n|$)/.test(tail) && (prev === '' || prev === ' ' || prev === '\t' || prev === '#')) {
            return '\\#';
          }
        }
        return '#';
      }
      case '=': {
        if (isOnlyEqualsLine(text, at, ctx.start)) return '\\=';
        if (!ctx.literalEquals && (prev === '=' || next === '=')) return '\\=';
        return '=';
      }
      case '&':
        return HTML_ENTITY_RE.test(text.slice(at)) ? '\\&' : '&';
      case '~': {
        if (prev === '~' || next === '~') return '\\~';
        if (tildeCount >= 2 && ((prev !== '' && !/\s/.test(prev)) || (next !== '' && !/\s/.test(next)))) {
          return '\\~';
        }
        return '~';
      }
      case '$':
        return dollarCount >= 2 ? '\\$' : '$';
      case '>':
        return isLineStartAt(text, at, ctx.start).atLineStart ? '\\>' : '>';
      case '[':
        return shouldEscapeOpenBracket(text, at, ctx) ? '\\[' : '[';
      default:
        return char;
    }
  })
    .replace(/(^|\n)( {0,3})([-+]|\d{1,9}[.)])(?=\s|$)/g, (_match, line: string, indent: string, marker: string) =>
      `${line}${indent}${marker.slice(0, -1)}\\${marker.slice(-1)}`)
    .replace(/(^|\n)( {0,3})(?=---*[ \t]*(?:\n|$))/g, '$1$2\\')
    .replace(/[ \t]+(?=\n)|(?<=\n)[ \t]+/g, entities);

  if (ctx.start) escaped = escaped.replace(/^[ \t]+/, entities);
  if (ctx.end) escaped = escaped.replace(/[ \t]+$/, entities);
  // 单元格里的换行写成 <br>：各家的表格渲染都认它（数字实体只在部分实现里还原成换行）
  return ctx.table ? escaped.replace(/\|/g, '\\|').replace(/\n/g, '<br>') : escaped;
}

function codeSpan(text: string): string {
  if (text.includes('\n')) throw new Error('A code span cannot preserve a literal line break');
  const longest = Math.max(0, ...(text.match(/`+/g) ?? []).map(run => run.length));
  const fence = '`'.repeat(longest + 1);
  const padding = /^[` ]|[` ]$/.test(text) && !/^ +$/.test(text) ? ' ' : '';
  return fence + padding + text + padding + fence;
}

const markTags: Readonly<Record<string, string>> = {
  strong: 'strong', em: 'em', strikethrough: 'del', highlight: 'mark', superscript: 'sup', subscript: 'sub', underline: 'u',
  keyboard: 'kbd',
};

type MarkEdges = readonly [open: string, close: string];

function markdownTarget(url: unknown, title: unknown): string | null {
  const destination = String(url ?? '');
  if (/[\s<>()\\|&]/.test(destination)) return null;
  if (title == null) return destination;
  const caption = String(title);
  if (!destination || !caption || /["\\\r\n|&]/.test(caption)) return null;
  return `${destination} "${caption}"`;
}

/** 可用 Markdown 定界符表达的标记。em 用 `*`：星号定界符允许词内强调（CommonMark flanking），
 *  中文正文不分词、前后常无空格，用 `_` 会让「这是*重点*内容」这类常见写法被迫退回 HTML 标签；
 *  `~~` 同样按解析器（GFM strikethrough）接受词内定界。 */
const markdownMarks: Readonly<Record<string, string>> = { strong: '**', em: '*', strikethrough: '~~' };
const ALNUM_START = /^[\p{L}\p{N}]/u;
const ALNUM_END = /[\p{L}\p{N}]$/u;
const CJK_LETTER_RE = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af]/;
const CJK_PUNCT_RE = /[\u3000-\u303f\uff01-\uff0f\uff1a-\uff20\uff3b-\uff40\uff5b-\uff65\u2018\u2019\u201c\u201d\u2014\u2026]/;
const UNICODE_PUNCT_RE = /^[\p{P}\p{S}]$/u;
const WS_CHAR_RE = /^\s$/;

function firstCharOf(text: string): string {
  const cp = text.codePointAt(0);
  return cp === undefined ? ' ' : String.fromCodePoint(cp);
}

function lastCharOf(text: string): string {
  if (!text) return ' ';
  const low = text.charCodeAt(text.length - 1);
  if (text.length >= 2 && (low & 0xfc00) === 0xdc00) {
    const high = text.charCodeAt(text.length - 2);
    if ((high & 0xfc00) === 0xd800) return String.fromCodePoint(0x10000 + ((high - 0xd800) << 10) + (low - 0xdc00));
  }
  return String.fromCodePoint(low);
}

/** CommonMark 0.31 §6.2 + CJK 标点左侧翼判定（与 markdown-rules.ts scanDelims 100% 同口径）。 */
function isLeftFlanking(before: string, after: string): boolean {
  if (WS_CHAR_RE.test(after)) return false;
  const afterPunct = UNICODE_PUNCT_RE.test(after);
  if (!afterPunct || WS_CHAR_RE.test(before) || UNICODE_PUNCT_RE.test(before)) return true;
  return CJK_LETTER_RE.test(before) || CJK_PUNCT_RE.test(before) || CJK_PUNCT_RE.test(after);
}

/** CommonMark 0.31 §6.2 + CJK 标点右侧翼判定（与 markdown-rules.ts scanDelims 100% 同口径）。 */
function isRightFlanking(before: string, after: string): boolean {
  if (WS_CHAR_RE.test(before)) return false;
  const beforePunct = UNICODE_PUNCT_RE.test(before);
  if (!beforePunct || WS_CHAR_RE.test(after) || UNICODE_PUNCT_RE.test(after)) return true;
  return CJK_LETTER_RE.test(after) || CJK_PUNCT_RE.test(after) || CJK_PUNCT_RE.test(before);
}

/** 行内高亮能否用 `==` 定界写出（重解析得到同一棵树）；不满足时退回 <mark>。 */
function highlightIsDelimited(run: Node[], previous?: Node, following?: Node): boolean {
  if (!run.every(node => node.isText && !node.marks.some(other => other.type === markdownSchema.marks.code))) return false;
  const text = run.map(node => node.text ?? '').join('');
  const neighbor = (node: Node | undefined): string => (node?.isText ? node.text ?? '' : '');
  return text !== '' && !/^\s|\s$/.test(text) && !text.includes('==') && !text.startsWith('=') && !text.endsWith('=')
    && !/\n[ \t]*=+[ \t]*(?:\n|$)/.test(text)
    && !neighbor(previous).endsWith('=') && !neighbor(following).startsWith('=');
}

interface MarkEdgeOptions {
  readonly refs?: ReferenceMap;
  readonly allowPunctuationDelimiters: boolean;
  onPunctuationDelimiter?(): void;
}

function markEdges(mark: Mark, run: Node[], previous: Node | undefined, following: Node | undefined, options: MarkEdgeOptions): MarkEdges {
  const plain = run.every(node => node.isText && !node.marks.some(other => other.type === markdownSchema.marks.code));
  if (mark.type.name === 'link') {
    const labelText = run.map(node => node.text ?? '').join('');
    // 链接文本包含未配对或可能破坏 [label](url) 的方括号时，退回 <a> 保证重解析语义无损
    const hasBracketRisk = hasUnbalancedBrackets(labelText);
    const refId = typeof mark.attrs.refId === 'string' && mark.attrs.refId.length > 0 ? mark.attrs.refId : null;
    if (plain && !hasBracketRisk && refId && !/[\r\n\]]/.test(refId) && options.refs) {
      const def = options.refs.get(normalizeReferenceLabel(refId));
      const href = String(mark.attrs.href ?? '');
      const title = mark.attrs.title == null ? null : String(mark.attrs.title);
      if (def && def.href === href && (def.title ?? null) === title) {
        return ['[', `][${refId}]`];
      }
    }
    const target = markdownTarget(mark.attrs.href, mark.attrs.title);
    if (plain && target !== null && !hasBracketRisk) return ['[', `](${target})`];
    return [`<a href="${attr(mark.attrs.href)}"${mark.attrs.title == null ? '' : ` title="${attr(mark.attrs.title)}"`}>`, '</a>'];
  }
  if (mark.type === markdownSchema.marks.highlight && highlightIsDelimited(run, previous, following)) return ['==', '=='];
  const tag = mark.type === markdownSchema.marks.text_color
    ? `span style="color:${attr(mark.attrs.color)}"` : markTags[mark.type.name];
  if (!tag) throw new Error(`Cannot write Markdown mark ${mark.type.name}`);
  if (mark.type === markdownSchema.marks.text_color) return [`<${tag}>`, '</span>'];
  const delimiter = markdownMarks[mark.type.name];
  const content = run.map(node => node.text ?? '').join('');
  // 相邻字符直接以同类定界符粘连时退回 HTML 标签，避免误配
  const boundaryStar = (mark.type.name === 'strong' || mark.type.name === 'em')
    && ((previous?.isText && previous.textContent.endsWith('*')) || (following?.isText && following.textContent.startsWith('*')));
  const boundaryTilde = mark.type.name === 'strikethrough'
    && ((previous?.isText && previous.textContent.endsWith('~')) || (following?.isText && following.textContent.startsWith('~')));

  if (delimiter && plain && content !== '' && !/^\s|\s$/.test(content) && !boundaryStar && !boundaryTilde) {
    if (ALNUM_START.test(content) && ALNUM_END.test(content)) {
      return [delimiter, delimiter];
    }
    if (options.allowPunctuationDelimiters) {
      const before = previous?.isText ? lastCharOf(previous.textContent) : ' ';
      const first = firstCharOf(content);
      const last = lastCharOf(content);
      const after = following?.isText ? firstCharOf(following.textContent) : ' ';
      if (isLeftFlanking(before, first) && isRightFlanking(last, after)) {
        options.onPunctuationDelimiter?.();
        return [delimiter, delimiter];
      }
    }
  }
  return [`<${tag}>`, `</${tag}>`];
}

/** 判断文本内方括号是否未成对（或包含可能提前闭合链接/图片标签的 `]`）。 */
function hasUnbalancedBrackets(text: string): boolean {
  if (!text.includes('[') && !text.includes(']')) return false;
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '\\') { i++; continue; }
    if (ch === '[') depth++;
    else if (ch === ']') {
      depth--;
      if (depth < 0) return true;
    }
  }
  return depth !== 0;
}

function mathClose(open: string): string {
  if (open === '\\(') return '\\)';
  if (open === '\\[') return '\\]';
  return open.startsWith('\\begin{') ? open.replace('\\begin', '\\end') : open;
}

function image(node: Node, table: boolean, refs?: ReferenceMap): string {
  const { src, alt, title, width, height } = node.attrs;
  const altStr = String(alt ?? '');
  const target = markdownTarget(src, title);
  if (width == null && height == null && target !== null && !/[\r\n]/.test(altStr) && !hasUnbalancedBrackets(altStr)) {
    return `![${escapeText(altStr, { table, start: true, end: true, refs })}](${target})`;
  }
  const html = `<img src="${attr(src)}" alt="${attr(alt)}"${title == null ? '' : ` title="${attr(title)}"`}${width == null ? '' : ` width="${attr(width)}"`}${height == null ? '' : ` height="${attr(height)}"`}>`;
  return table ? html.replace(/\|/g, '\\|') : html;
}

/** 重载时 linkify 只看单个 text token；按非空白/非定界符片段判定裸邮箱与裸协议 URL。 */
const linkifySegment = /[^\s\\`*_[\]<>!&~^=$#|]+/g;

/** 裸文本里需要转义的 `@` 与协议 `:` 偏移（升序），防止普通文本重载后被 linkify 成链接。 */
function linkifyEscapes(text: string): { atOffsets: number[]; colonOffsets: number[] } {
  const atOffsets: number[] = [];
  const colonOffsets: number[] = [];
  if (!text.includes('@') && !text.includes(':')) return { atOffsets, colonOffsets };
  for (const segment of text.matchAll(linkifySegment)) {
    const piece = segment[0];
    if (!piece.includes('@') && !piece.includes(':')) continue;
    let from = 0;
    for (let range = firstLinkifiedRange(piece.slice(from)); range; range = firstLinkifiedRange(piece.slice(from))) {
      const absStart = from + range.start;
      const absEnd = from + range.end;
      const colon = piece.indexOf(':', absStart);
      const at = piece.indexOf('@', absStart);
      if (colon >= 0 && colon < absEnd && (at < 0 || colon < at)) {
        colonOffsets.push(segment.index + colon);
        from = colon + 1;
        continue;
      }
      if (at >= 0 && at < absEnd) {
        atOffsets.push(segment.index + at);
        from = at + 1;
        continue;
      }
      from = Math.max(absEnd, from + 1);
    }
  }
  return { atOffsets, colonOffsets };
}

/** 提取行内节点的最小语义签名，供单段重解析等价校验使用。 */
function inlineSemanticFingerprint(container: Node): string[] {
  const out: string[] = [];
  container.forEach(child => {
    if (child.isText) {
      const marks = child.marks.map(m => {
        if (m.type.name === 'link') return `link(${m.attrs.href ?? ''}|${m.attrs.title ?? ''})`;
        if (m.type.name === 'text_color') return `text_color(${m.attrs.color ?? ''})`;
        return m.type.name;
      }).sort().join(',');
      out.push(`T:${child.text ?? ''}[${marks}]`);
    } else if (child.type.name === 'image') {
      out.push(`I:${child.attrs.src ?? ''}|${child.attrs.alt ?? ''}|${child.attrs.title ?? ''}|${child.attrs.width ?? ''}|${child.attrs.height ?? ''}`);
    } else if (child.type.name === 'math_inline') {
      out.push(`M:${child.attrs.source ?? ''}`);
    } else if (child.type.name === 'footnote_ref') {
      out.push(`F:${child.attrs.label ?? ''}`);
    } else if (child.type.name === 'raw_inline') {
      out.push(`R:${child.textContent}`);
    } else {
      out.push(`N:${child.type.name}`);
    }
  });
  return out;
}

/** 验证单个行内块写出后经 parseMarkdown 重解析是否语义等价（仅在启用标点强调定界符时调用）。 */
function inlineReparsesEquivalently(
  node: Node,
  candidate: string,
  table: boolean,
  refs: ReferenceMap | undefined,
  emojiTable: EmojiTable | null,
): boolean {
  let refSuffix = '';
  if (refs && refs.size > 0) {
    const lines: string[] = [];
    for (const [label, def] of refs.entries()) {
      const titlePart = def.title ? ` "${def.title.replace(/"/g, '\\"')}"` : '';
      lines.push(`[${label}]: <${def.href}>${titlePart}`);
    }
    refSuffix = `\n\n${lines.join('\n')}`;
  }
  const probe = table ? `| ${candidate} |\n| --- |${refSuffix}` : `${candidate}${refSuffix}`;
  const parsed = parseMarkdownSafely(probe, { emojiTable });
  if (!parsed.ok) return false;
  let actualContainer: Node | null | undefined;
  if (table) {
    actualContainer = parsed.doc.firstChild?.firstChild?.firstChild?.firstChild;
  } else {
    actualContainer = parsed.doc.firstChild;
  }
  if (!actualContainer || actualContainer.type !== markdownSchema.nodes.paragraph) return false;
  const expected = inlineSemanticFingerprint(node);
  const actual = inlineSemanticFingerprint(actualContainer);
  return expected.length === actual.length && expected.every((item, i) => item === actual[i]);
}

interface InlinePassOptions {
  readonly table: boolean;
  readonly inHeading: boolean;
  readonly refs?: ReferenceMap;
  readonly emojiTable: EmojiTable | null;
  readonly allowPunctuationDelimiters: boolean;
}

function inlinePass(node: Node, options: InlinePassOptions): { text: string; usedPunctuationDelimiter: boolean } {
  const { table, inHeading, refs, emojiTable, allowPunctuationDelimiters } = options;
  const parts: string[] = [];
  const nodes = children(node);
  const active: { mark: Mark; edges: MarkEdges }[] = [];
  const inCell = (value: string) => table ? value.replace(/\|/g, '\\|') : value;
  let usedPunctuationDelimiter = false;

  // 统计块级裸文本中的 `$` 与 `~` 出现总数，供最小转义判断是否可能配对触发公式/下标
  let dollarCountInBlock = 0;
  let tildeCountInBlock = 0;
  for (const child of nodes) {
    if (child.isText && !child.marks.some(mark => mark.type === markdownSchema.marks.code)) {
      const value = child.text ?? '';
      for (let i = 0; i < value.length; i++) {
        const ch = value.charCodeAt(i);
        if (ch === 0x24 /* $ */) dollarCountInBlock++;
        else if (ch === 0x7e /* ~ */) tildeCountInBlock++;
      }
    } else if (child.type === markdownSchema.nodes.math_inline) {
      dollarCountInBlock += 2;
    }
  }

  // 链接内（Markdown 链接与原始 <a> 标签内都一样）的文本不会被 linkify；其余相邻文本写出后连成一段
  const bare = (candidate: Node) => candidate.isText && !candidate.marks.some(mark =>
    mark.type === markdownSchema.marks.link || mark.type === markdownSchema.marks.code);
  const atEscapes: (readonly number[] | undefined)[] = [];
  const colonEscapes: (readonly number[] | undefined)[] = [];
  for (let index = 0; index < nodes.length; index++) {
    if (!bare(nodes[index]) || atEscapes[index]) continue;
    let end = index + 1;
    while (end < nodes.length && bare(nodes[end])) end++;
    const { atOffsets, colonOffsets } = linkifyEscapes(nodes.slice(index, end).map(candidate => candidate.text).join(''));
    let base = 0;
    for (let at = index; at < end; at++) {
      const length = nodes[at].textContent.length;
      atEscapes[at] = atOffsets.filter(offset => offset >= base && offset < base + length).map(offset => offset - base);
      colonEscapes[at] = colonOffsets.filter(offset => offset >= base && offset < base + length).map(offset => offset - base);
      base += length;
    }
  }

  const peekNextWrittenChar = (index: number): string => {
    const nextNode = nodes[index + 1];
    if (!nextNode) return '';
    if (nextNode.isText) {
      const hasLink = nextNode.marks.some(m => m.type === markdownSchema.marks.link);
      if (hasLink && !nodes[index].marks.some(m => m.type === markdownSchema.marks.link)) return '[';
      return nextNode.textContent[0] ?? '';
    }
    if (nextNode.type === markdownSchema.nodes.footnote_ref) return '[';
    if (nextNode.type === markdownSchema.nodes.image) return '!';
    if (nextNode.type === markdownSchema.nodes.raw_inline) return nextNode.textContent[0] ?? '';
    return '';
  };

  const peekPrevTextChar = (index: number): string => {
    const prevNode = nodes[index - 1];
    if (!prevNode) return '';
    if (prevNode.isText) return prevNode.textContent.slice(-1);
    if (prevNode.type === markdownSchema.nodes.raw_inline) return prevNode.textContent.slice(-1);
    return '';
  };

  const hasFollowingCloseBracketAt = (index: number): boolean => {
    for (let j = index + 1; j < nodes.length; j++) {
      const candidate = nodes[j];
      if (!candidate.isText) continue;
      if (/](?:[([ ]|$)/.test(candidate.textContent)) return true;
    }
    return false;
  };

  const transition = (next: readonly Mark[], index: number) => {
    let common = 0;
    while (common < active.length && common < next.length && active[common].mark.eq(next[common])) common++;
    while (active.length > common) {
      parts.push(inCell(active[active.length - 1].edges[1]));
      active.pop();
    }
    for (let i = common; i < next.length; i++) {
      const mark = next[i];
      let end = index + 1;
      while (end < nodes.length && nodes[end].marks.some(other => other.eq(mark))) end++;
      const edges = markEdges(mark, nodes.slice(index, end), nodes[index - 1], nodes[end], {
        refs,
        allowPunctuationDelimiters,
        onPunctuationDelimiter: () => { usedPunctuationDelimiter = true; },
      });
      active.push({ mark, edges });
      parts.push(inCell(edges[0]));
    }
  };

  nodes.forEach((child, index) => {
    const code = child.marks.some(mark => mark.type === markdownSchema.marks.code);
    const next = child.marks.filter(mark => mark.type !== markdownSchema.marks.code);
    transition(next, index);
    switch (child.type.name) {
      case 'text': parts.push(code ? inCell(codeSpan(child.textContent))
        : escapeText(child.textContent, {
          table,
          start: index === 0 && next.length === 0,
          end: index === nodes.length - 1 && next.length === 0,
          inHeading,
          atOffsets: atEscapes[index],
          colonOffsets: colonEscapes[index],
          literalEquals: active.some(entry => entry.mark.type === markdownSchema.marks.highlight && entry.edges[0] === '=='),
          prevChar: peekPrevTextChar(index),
          nextChar: peekNextWrittenChar(index),
          dollarCountInBlock,
          tildeCountInBlock,
          hasFollowingCloseBracket: hasFollowingCloseBracketAt(index),
          refs,
          emojiTable,
        })); break;
      case 'hard_break': parts.push('<br>'); break;
      case 'image': parts.push(image(child, table, refs)); break;
      case 'math_inline': {
        const open = String(child.attrs.markup);
        // 行内公式不允许字面换行（否则保存重读会断开定界符），压成单空格兜底。
        const source = String(child.attrs.source).replace(/\r?\n/g, ' ');
        // 空公式：行内规则不接受空 source，任何定界写法都还原不成公式，定界符按字面文本写出。
        if (!source) {
          parts.push(escapeText(open + mathClose(open), {
            table, start: true, end: true, dollarCountInBlock: 2, refs, emojiTable,
          }));
          break;
        }
        const following = nodes[index + 1];
        const dollarRejected = open === '$' && (/^\s|\s$/.test(source)
          || (following?.isText && following.marks.length === 0 && /^\d/.test(following.textContent)));
        const delimiter = dollarRejected ? '\\(' : open;
        parts.push(inCell(delimiter + source + mathClose(delimiter)));
        break;
      }
      case 'footnote_ref': parts.push(inCell(`[^${child.attrs.label}]`)); break;
      case 'raw_inline': parts.push(inCell(child.textContent)); break;
      default: throw new Error(`Cannot write Markdown inline node ${child.type.name}`);
    }
  });
  transition([], nodes.length);
  return { text: parts.join(''), usedPunctuationDelimiter };
}

function inline(node: Node, table = false, refs?: ReferenceMap, inHeading = false): string {
  const emojiTable = getEmojiTableSnapshot();
  const firstPass = inlinePass(node, {
    table, inHeading, refs, emojiTable, allowPunctuationDelimiters: true,
  });
  if (!firstPass.usedPunctuationDelimiter) return firstPass.text;
  // 仅当使用了含标点边界的 Markdown 定界符时做单段快速重解析等价核验；若真存在语法歧义，安全回退 HTML 标签
  if (inlineReparsesEquivalently(node, firstPass.text, table, refs, emojiTable)) {
    return firstPass.text;
  }
  return inlinePass(node, {
    table, inHeading, refs, emojiTable, allowPunctuationDelimiters: false,
  }).text;
}

function prefixLines(text: string, first: string, continuation: string): string {
  return text.split('\n').map((line, index) => (index ? continuation : first) + line).join('\n');
}

function fenced(text: string, info: string, char: string, minimum: number): string {
  if (/\r|\n/.test(info)) throw new Error('Invalid multiline code info');
  let length = Math.max(3, minimum);
  for (const line of text.split('\n')) {
    const run = /^ {0,3}(`+|~+)[ \t]*$/.exec(line)?.[1];
    if (run?.startsWith(char)) length = Math.max(length, run.length + 1);
  }
  const marker = char.repeat(length);
  // Without a boundary, a leading tilde in info extends a tilde fence.
  const params = info.startsWith(char) ? ` ${info}` : info;
  return `${marker}${params}\n${text === '' ? '' : `${text}\n`}${marker}`;
}

function writeTable(node: Node, refs?: ReferenceMap): string {
  const rows = children(node).map(children);
  const header = rows[0];
  const output = (row: Node[]) => `| ${row.map(cell => {
    if (cell.attrs.colspan !== 1 || cell.attrs.rowspan !== 1 || cell.childCount !== 1 || cell.firstChild?.type !== markdownSchema.nodes.paragraph) {
      throw new Error('Markdown tables require single-paragraph cells without spans');
    }
    return inline(cell.firstChild, true, refs);
  }).join(' | ')} |`;
  if (rows.some(row => row.length !== header.length)) throw new Error('Cannot write a non-rectangular Markdown table');
  return [output(header), `| ${header.map(cell => {
    switch (cell.attrs.align) {
      case 'left': return ':---';
      case 'center': return ':---:';
      case 'right': return '---:';
      default: return '---';
    }
  }).join(' | ')} |`, ...rows.slice(1).map(output)].join('\n');
}

const isList = (node: Node | undefined): boolean => node?.type === markdownSchema.nodes.bullet_list
  || node?.type === markdownSchema.nodes.ordered_list;

/** 列表的标记字符（`-`、`.` 等）：markdown-it 只凭「列表类型 + 标记字符」判定相邻两项是否属于同一个列表。 */
function listMarker(node: Node): string {
  if (node.type === markdownSchema.nodes.ordered_list) return node.attrs.markup === ')' ? ')' : '.';
  return ['-', '*', '+'].includes(node.attrs.markup) ? String(node.attrs.markup) : '-';
}

/** 下一行起四空格缩进会被读成「续行」的块：列表（含任务列表）与脚注定义。 */
const absorbsIndent = (node: Node | undefined): boolean => isList(node) || node?.type === markdownSchema.nodes.footnote_def;

/** 相邻两个同类且同标记的列表重载后会被并成一个（CommonMark 语义）。用一行空注释隔开，保住「这是两个列表」；
 *  注释落为 raw_block 原样保留，不含正文，也不改动任何一侧的编号与松紧。 */
const listSeparator = '<!-- -->';

function blockGap(previous: Node, node: Node, separator: string): string {
  return isList(previous) && previous.type === node.type && listMarker(previous) === listMarker(node)
    ? `${separator}${listSeparator}${separator}` : separator;
}

/** 同级块序列。除块间分隔符外，只有「相邻位置才会歧义」的两处按位置改写：
 *  缩进代码块紧跟列表/脚注定义时改围栏，相邻同类列表之间加一行注释。 */
function siblingBlocks(nodes: readonly Node[], separator = '\n\n', root = false, refs?: ReferenceMap): string {
  return nodes.map((node, index) => {
    const previous = nodes[index - 1];
    return (index ? blockGap(previous, node, separator) : '') + block(node, previous, separator, root && index === 0, refs);
  }).join('');
}

function blocks(node: Node, separator = '\n\n', refs?: ReferenceMap): string {
  return siblingBlocks(children(node), separator, node.type === markdownSchema.nodes.doc, refs);
}

/** 这个块（沿引用类容器的末尾一路下探）是否以段落收尾：它后面单换行接 `---` 会被读成 Setext 二级标题。 */
function endsInParagraph(node: Node | undefined): boolean {
  for (let current = node; current; current = current.lastChild ?? undefined) {
    if (current.type === markdownSchema.nodes.paragraph) return true;
    if (current.type !== markdownSchema.nodes.blockquote && current.type !== markdownSchema.nodes.callout) return false;
  }
  return false;
}

/** 水平分隔线统一写 `---`。两处位置改用星号写法，保证重解析不变义：文档的第一块（行首的 `---` 会被当成
 *  前言 matter 的起始定界，后面的另一条分隔线正好凑成一对）；以及紧缩列表项里紧跟段落（或以段落收尾的引用）
 *  的那一条——段落后单换行接 `---` 是 Setext 二级标题。 */
function horizontalRule(previous: Node | undefined, separator: string, first: boolean): string {
  return first || (separator === '\n' && endsInParagraph(previous)) ? '***' : '---';
}

function block(node: Node, previous?: Node, separator = '\n\n', first = false, refs?: ReferenceMap): string {
  switch (node.type.name) {
    case 'paragraph': return inline(node, false, refs);
    case 'heading': {
      const level = Number(node.attrs.level);
      const content = inline(node, false, refs, true);
      return node.attrs.markup === 'setext' && content && (level === 1 || level === 2)
        ? `${content}\n${level === 1 ? '===' : '---'}` : '#'.repeat(level) + (content ? ` ${content}` : '');
    }
    case 'blockquote': return prefixLines(blocks(node, '\n\n', refs), '> ', '> ');
    case 'callout': {
      const content = blocks(node, '\n\n', refs);
      const head = `> [!${node.attrs.type}]${node.attrs.fold || ''}${node.attrs.title ? ` ${node.attrs.title}` : ''}`;
      return content ? `${head}\n${prefixLines(content, '> ', '> ')}` : head;
    }
    case 'bullet_list': case 'ordered_list': {
      const tight = node.attrs.tight === true;
      return children(node).map((item, index) => {
        const char = listMarker(node);
        const marker = node.type === markdownSchema.nodes.ordered_list ? `${Number(node.attrs.order) + index}${char}` : char;
        const task = item.type === markdownSchema.nodes.task_item ? `[${item.attrs.checked ? 'x' : ' '}] ` : '';
        return prefixLines(task + siblingBlocks(children(item), tight ? '\n' : '\n\n', false, refs), `${marker} `, ' '.repeat(marker.length + 1));
      }).join(tight ? '\n' : '\n\n');
    }
    case 'horizontal_rule': return horizontalRule(previous, separator, first);
    case 'code_block': {
      const info = String(node.attrs.lang);
      const fence = node.attrs.fence === '~' || info.includes('`') ? '~' : '`';
      const text = node.textContent;
      if (!absorbsIndent(previous) && node.attrs.markup === 'indent' && text && !/^\n|\n$/.test(text)) return prefixLines(text, '    ', '    ');
      return fenced(text, info, fence, Number(node.attrs.fenceLength));
    }
    case 'mermaid_block': return fenced(String(node.attrs.source), 'mermaid', '`', 3);
    case 'math_block': {
      let open = String(node.attrs.markup);
      let source = String(node.attrs.source);
      const closesLine = (text: string, close: string): boolean => text.split('\n').some(line => {
        const at = line.indexOf(close);
        return at >= 0 && !line.slice(at + close.length).trim();
      });
      if (open === '$$' && closesLine(source, '$$') && !closesLine(source, '\\]')) open = '\\[';
      const close = mathClose(open);
      if (closesLine(source, close)) {
        source = source.split('\n').map(line => {
          const at = line.indexOf(close);
          return at >= 0 && !line.slice(at + close.length).trim() ? `${line} %` : line;
        }).join('\n');
      }
      return `${open}\n${source ? `${source}\n` : ''}${close}`;
    }
    case 'table': return writeTable(node, refs);
    case 'footnote_def': return prefixLines(blocks(node, '\n\n', refs), `[^${node.attrs.label}]: `, '    ');
    case 'toc': return '[TOC]';
    case 'details': {
      const [firstChild, ...rest] = children(node);
      const summary = firstChild?.type === markdownSchema.nodes.details_summary;
      const content = siblingBlocks(summary ? rest : children(node), '\n\n', false, refs);
      return `<details${node.attrs.open ? ' open' : ''}>\n${summary ? `<summary>${inline(firstChild, false, refs)}</summary>\n` : ''}${content ? `${content}\n` : ''}</details>`;
    }
    case 'html_align': {
      const tag = ['center', 'div', 'p'].includes(node.attrs.tag) ? String(node.attrs.tag) : 'div';
      const align = ['left', 'center', 'right'].includes(node.attrs.align) ? String(node.attrs.align) : 'center';
      const opening = tag === 'center' ? '<center>' : `<${tag} align="${align}">`;
      return `${opening}\n${blocks(node, '\n\n', refs)}\n</${tag}>`;
    }
    case 'front_matter': return String(node.attrs.raw);
    case 'raw_block': return node.textContent;
    default: throw new Error(`Cannot write Markdown block ${node.type.name}`);
  }
}

/** 导出单块序列化供 source-spans 局部复用未改源码段落。 */
export function serializeBlock(node: Node, previous?: Node, separator = '\n\n', first = false, refs?: ReferenceMap): string {
  return block(node, previous, separator, first, refs);
}

/** Serialize an edited document. The kernel owns clean-source reuse and revision caching. */
export function serializeMarkdown(doc: Node): string {
  if (doc.type !== markdownSchema.nodes.doc) throw new Error('Expected the Markdown document root');
  const refs = collectDocumentReferences(doc);
  const result = blocks(doc, '\n\n', refs);
  if (result.includes('\r')) throw new Error('Markdown writer requires an LF document');
  return result;
}

export const writeMarkdown = serializeMarkdown;
