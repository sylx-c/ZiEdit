import MarkdownItConstructor, { type Env, type MarkdownIt, type Token } from 'markdown-it';
import { Fragment, type Node, Mark, type MarkType, type NodeType } from 'prosemirror-model';
import { markdownSchema } from './schema';
import {
  configureMarkdownTokens, getCalloutMarker, getEmojiTableSnapshot, getTaskMarker, tokenAttr,
  type ConfigureMarkdownOptions, type EmojiTable,
} from './markdown-rules';
import { htmlAttributes, safeHtmlColorStyle, safeHtmlImageAttributes } from './html-policy';
import { toLf } from '../../common/text';

export interface MarkdownParseSuccess { ok: true; doc: Node; source: string }
export interface MarkdownParseFailure { ok: false; source: string; error: Error }
export type MarkdownParseResult = MarkdownParseSuccess | MarkdownParseFailure;

export type MarkdownParseOptions = ConfigureMarkdownOptions;

/** 与 markdown-it 一致的引用标签归一化（折叠空白并转大写）。 */
export function normalizeReferenceLabel(label: string): string {
  return label.trim().replace(/\s+/g, ' ').toUpperCase();
}

/** A dedicated parser: it deliberately does not inherit the legacy Setext-disabled singleton. */
export function createMarkdownTokenParser(options?: MarkdownParseOptions): MarkdownIt {
  return configureMarkdownTokens(new MarkdownItConstructor({ html: true, linkify: true, typographer: false }), options);
}

let sharedParser: MarkdownIt | undefined;

/** writer 用：文本里第一个会被 linkify 识别的区间（裸邮箱等）。与解析共用同一套解析器配置，
 *  保证写出时的判定与重载时实际发生的识别是同一口径，而不是两处各写一套邮箱规则。 */
export function firstLinkifiedRange(text: string): { start: number; end: number } | null {
  if (!sharedParser) sharedParser = createMarkdownTokenParser();
  const match = sharedParser.linkify.match(text)?.[0];
  return match ? { start: match.index, end: match.lastIndex } : null;
}

/** 渲染输入契约（与源码编辑面同一归一口径，common/text.ts toLf）：剥离前导 BOM + CRLF/CR → LF。
 *  前导 BOM 会让首行的 ATX 标题 / 表格判定失效；文件解码层正常会剥离它，这里兜住草稿、恢复快照、
 *  剪贴板等绕过文件解码的入口（旧渲染入口的同一契约，随管线退役迁到 PM 解析入口）。 */
export function toMarkdownLf(source: string): string {
  return toLf(source);
}

class DocumentBuilder {
  private readonly frames: { type: NodeType; attrs: Record<string, unknown> | null; content: Node[] }[] = [];
  readonly marks: { mark: Mark; origin: 'md' | 'html' }[] = [];
  /** 当前所在的表格单元格层数：单元格里的文本换行要折成硬换行节点（见 text）。 */
  cellDepth = 0;

  pushMark(mark: Mark, origin: 'md' | 'html'): void {
    this.marks.push({ mark, origin });
  }
  popMark(type: MarkType, origin: 'md' | 'html'): boolean {
    for (let i = this.marks.length - 1; i >= 0; i--) {
      const entry = this.marks[i];
      if (entry && entry.origin === origin && entry.mark.type === type) {
        this.marks.splice(i, 1);
        return true;
      }
    }
    return false;
  }
  hasMark(type: MarkType): boolean {
    return this.marks.some(entry => entry.mark.type === type);
  }

  constructor() { this.frames.push({ type: markdownSchema.nodes.doc, attrs: null, content: [] }); }
  get current(): NodeType { return this.frames[this.frames.length - 1].type; }

  open(type: NodeType, attrs: Record<string, unknown> | null = null): void {
    this.frames.push({ type, attrs, content: [] });
  }

  close(type: NodeType): Node {
    const frame = this.frames[this.frames.length - 1];
    if (!frame || frame.type !== type) throw new Error(`Unbalanced Markdown token: expected ${frame?.type.name ?? 'none'}, got ${type.name}`);
    this.frames.pop();
    if (frame.content.length === 0 && type !== markdownSchema.nodes.paragraph && type !== markdownSchema.nodes.details_summary) {
      if (type.validContent(Fragment.from(markdownSchema.nodes.paragraph.create()))) frame.content.push(markdownSchema.nodes.paragraph.create());
    }
    const node = type.createAndFill(frame.attrs, frame.content);
    if (!node) throw new Error(`Invalid ${type.name} content produced by Markdown tokens`);
    this.add(node);
    return node;
  }

  discard(type: NodeType): void {
    if (this.current !== type) throw new Error(`Cannot discard ${type.name}`);
    this.frames.pop();
  }

  add(node: Node): void { this.frames[this.frames.length - 1].content.push(node); }
  /** 表格单元格里的文本换行（`&#10;` 一类实体）折成硬换行节点：单元格写回时统一用 `<br>`，重解析得到同一棵树。 */
  text(content: string): void {
    if (!content) return;
    if (this.cellDepth > 0 && content.includes('\n')) {
      content.split('\n').forEach((part, index) => {
        if (index) this.add(markdownSchema.nodes.hard_break.create(null, null, this.activeMarks()));
        if (part) this.add(markdownSchema.text(part, this.activeMarks()));
      });
      return;
    }
    this.add(markdownSchema.text(content, this.activeMarks()));
  }
  activeMarks(): readonly Mark[] {
    return this.marks.reduce<readonly Mark[]>((active, entry) => entry.mark.addToSet(active), Mark.none);
  }
  finish(): Node {
    if (this.frames.length !== 1) throw new Error(`Unclosed Markdown node: ${this.current.name}`);
    const content = this.frames[0].content.length ? this.frames[0].content : [markdownSchema.nodes.paragraph.create()];
    const doc = markdownSchema.nodes.doc.createAndFill(null, content);
    if (!doc) throw new Error('Markdown parser produced an invalid document');
    doc.check();
    return doc;
  }
}

function matchingClose(tokens: Token[], start: number): number {
  const open = tokens[start];
  let depth = 0;
  for (let i = start; i < tokens.length; i++) {
    if (tokens[i].type === open.type) depth++;
    if (tokens[i].type === open.type.replace(/_open$/, '_close') && --depth === 0) return i;
  }
  throw new Error(`Missing closing token for ${open.type}`);
}

function firstParagraph(tokens: Token[], start: number): Token | undefined {
  return tokens[start + 1]?.type === 'paragraph_open' && tokens[start + 2]?.type === 'inline'
    ? tokens[start + 2] : undefined;
}

function isListLoose(tokens: Token[], start: number, end: number): boolean {
  const level = tokens[start].level + 2;
  for (let i = start + 1; i < end; i++) {
    const token = tokens[i];
    if (token.level === level && token.type === 'paragraph_open' && !token.hidden) return true;
  }
  return false;
}

function rawBlock(builder: DocumentBuilder, raw: string): void {
  builder.add(markdownSchema.nodes.raw_block.create(null, raw ? markdownSchema.text(raw) : null));
}
function rawInline(builder: DocumentBuilder, raw: string): void {
  builder.add(markdownSchema.nodes.raw_inline.create(null, raw ? markdownSchema.text(raw) : null));
}

const htmlMarks: Record<string, string> = {
  u: 'underline', mark: 'highlight', del: 'strikethrough', s: 'strikethrough',
  sub: 'subscript', sup: 'superscript', code: 'code', kbd: 'keyboard', strong: 'strong', b: 'strong', em: 'em', i: 'em',
};

function safeHtmlImage(builder: DocumentBuilder, source: string, md: MarkdownIt): boolean {
  if (!/^<img\s/i.test(source)) return false;
  const attrs = htmlAttributes(source, md);
  const image = attrs && safeHtmlImageAttributes(attrs, md);
  if (!image) return false;
  builder.add(markdownSchema.nodes.image.create(image, null, builder.activeMarks()));
  return true;
}

function convertHtmlInline(builder: DocumentBuilder, token: Token, md: MarkdownIt): boolean {
  const source = token.content;
  if (/^<br\s*\/?>$/i.test(source)) { builder.add(markdownSchema.nodes.hard_break.create(null, null, builder.activeMarks())); return true; }
  if (safeHtmlImage(builder, source, md)) return true;
  const span = /^<span\s/i.test(source) ? htmlAttributes(source, md) : null;
  if (span) {
    if (span.size !== 1 || !span.has('style')) return false;
    const color = safeHtmlColorStyle(span.get('style') ?? '');
    if (!color) return false;
    builder.pushMark(markdownSchema.marks.text_color.create({ color }), 'html');
    return true;
  }
  if (/^<\/span\s*>$/i.test(source)) {
    if (builder.popMark(markdownSchema.marks.text_color, 'html')) return true;
  }
  const open = /^<([a-z][\w]*)\s*>$/i.exec(source);
  if (open) {
    const name = open[1].toLowerCase();
    if (htmlMarks[name]) {
      const type = markdownSchema.marks[htmlMarks[name]];
      builder.pushMark(type.create(), 'html');
      return true;
    }
  }
  const close = /^<\/([a-z][\w]*)\s*>$/i.exec(source);
  if (close) {
    const markName = htmlMarks[close[1].toLowerCase()];
    const type = markName ? markdownSchema.marks[markName] : undefined;
    if (type && builder.popMark(type, 'html')) return true;
  }
  const anchor = /^<a\s/i.test(source) ? htmlAttributes(source, md) : null;
  if (anchor) {
    for (const key of anchor.keys()) if (!['href', 'title'].includes(key)) return false;
    const href = anchor.get('href') ?? '';
    if (!anchor.has('href') || !md.validateLink(href) || builder.hasMark(markdownSchema.marks.link)) return false;
    builder.pushMark(markdownSchema.marks.link.create({ href, title: anchor.get('title') ?? null }), 'html');
    return true;
  }
  if (/^<\/a\s*>$/i.test(source)) {
    if (builder.popMark(markdownSchema.marks.link, 'html')) return true;
  }
  return false;
}

function plainAlt(tokens: Token[]): string {
  return tokens.map(token => token.children ? plainAlt(token.children)
    : token.type === 'softbreak' || token.type === 'hardbreak' ? '\n' : token.content).join('');
}

function convertInlineToken(builder: DocumentBuilder, token: Token, md: MarkdownIt): void {
  const simpleMark: Record<string, MarkType | undefined> = {
    strong_open: markdownSchema.marks.strong, em_open: markdownSchema.marks.em,
    s_open: markdownSchema.marks.strikethrough, highlight_open: markdownSchema.marks.highlight,
    superscript_open: markdownSchema.marks.superscript, subscript_open: markdownSchema.marks.subscript,
  };
  const openingMark = simpleMark[token.type];
  if (openingMark) { builder.pushMark(openingMark.create(), 'md'); return; }
  if (token.type.endsWith('_close')) {
    const openType = token.type.replace(/_close$/, '_open');
    const type = simpleMark[openType]
      ?? (openType === 'link_open' ? markdownSchema.marks.link : undefined);
    if (type) {
      if (!builder.popMark(type, 'md')) throw new Error(`Unbalanced inline mark token ${token.type}`);
      return;
    }
  }
  switch (token.type) {
    case 'text': case 'text_special': builder.text(token.content); return;
    case 'softbreak': builder.text('\n'); return;
    case 'hardbreak': builder.add(markdownSchema.nodes.hard_break.create(null, null, builder.activeMarks())); return;
    case 'code_inline': {
      const code = markdownSchema.marks.code.create();
      if (token.content) builder.add(markdownSchema.text(token.content, code.addToSet(builder.activeMarks()))); return;
    }
    case 'link_open': {
      const href = tokenAttr(token, 'href') ?? '';
      if (!md.validateLink(href)) throw new Error('Unsafe link rejected by markdown-it');
      const refId = typeof token.meta?.refId === 'string' && token.meta.refId.length > 0
        ? token.meta.refId
        : typeof token.meta?.label === 'string' && token.meta.label.length > 0
          ? token.meta.label
          : null;
      builder.pushMark(markdownSchema.marks.link.create({ href, title: tokenAttr(token, 'title'), refId }), 'md'); return;
    }
    case 'image': builder.add(markdownSchema.nodes.image.create({
      src: tokenAttr(token, 'src') ?? '', alt: plainAlt(token.children ?? []),
      title: tokenAttr(token, 'title'),
    }, null, builder.activeMarks())); return;
    case 'math_inline': builder.add(markdownSchema.nodes.math_inline.create({
      source: token.content, display: token.meta?.display === true, markup: token.markup || '$',
    })); return;
    case 'footnote_ref': builder.add(markdownSchema.nodes.footnote_ref.create({ label: token.content })); return;
    default:
      if (token.content || token.markup) { rawInline(builder, token.content || token.markup); return; }
      throw new Error(`Unknown inline token without source: ${token.type}`);
  }
}

const voidHtml = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr']);

function convertInline(builder: DocumentBuilder, source: string, children: Token[], md: MarkdownIt): void {
  const htmlClosers = new Map<number, number>();
  const htmlStarts = new Map<string, number[]>();
  children.forEach((token, index) => {
    if (token.type !== 'html_inline') return;
    const match = /^<(\/?)([a-z][\w:-]*)\b/i.exec(token.content);
    const name = match?.[2]?.toLowerCase();
    if (!name || voidHtml.has(name) || token.content.endsWith('/>')) return;
    const starts = htmlStarts.get(name) ?? [];
    if (match?.[1]) {
      const start = starts.pop();
      if (start !== undefined) htmlClosers.set(start, index);
    } else starts.push(index);
    htmlStarts.set(name, starts);
  });

  for (let index = 0; index < children.length; index++) {
    const child = children[index];
    if (child.type !== 'html_inline') { convertInlineToken(builder, child, md); continue; }
    const opening = /^<([a-z][\w:-]*)\b/i.exec(child.content)?.[1]?.toLowerCase();
    const paired = opening && !voidHtml.has(opening) && !child.content.endsWith('/>');
    const close = htmlClosers.get(index);
    if ((!paired || close !== undefined) && convertHtmlInline(builder, child, md)) continue;
    if (paired && typeof child.meta?.start === 'number') {
      const end = close === undefined ? source.length : children[close].meta?.end;
      if (typeof end === 'number') {
        rawInline(builder, source.slice(child.meta.start, end));
        index = close ?? children.length;
        continue;
      }
    }
    rawInline(builder, child.content);
  }
  builder.marks.length = 0;
}

function blockRawSource(token: Token, lines: string[]): string {
  if (token.map) return lines.slice(token.map[0], token.map[1]).join('\n');
  if (token.content) return token.content.replace(/\n$/, '');
  throw new Error(`Unknown block token without source map: ${token.type}`);
}

function convertTokens(source: string, tokens: Token[], md: MarkdownIt, env: Env): Node {
  const builder = new DocumentBuilder();
  const lines = source.split('\n');
  const inlineOverrides = new Map<Token, string>();
  let quoteDepth = 0;

  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    switch (token.type) {
      case 'paragraph_open': builder.open(markdownSchema.nodes.paragraph); continue;
      case 'heading_open': builder.open(markdownSchema.nodes.heading, {
        level: Number(token.tag.slice(1)), markup: token.markup === '=' || token.markup === '-' ? 'setext' : 'atx',
      }); continue;
      case 'blockquote_open': {
        quoteDepth++;
        const inline = firstParagraph(tokens, i);
        const marker = inline ? getCalloutMarker(inline.content) : null;
        if (inline && marker) {
          builder.open(markdownSchema.nodes.callout, { type: marker.type, fold: marker.fold, title: marker.title });
          // 标记行独占首段（后面紧跟空行或其他块，如列表/代码块）且提示块还有后续块时，跳过这个空壳首段，
          // 避免渲染出多余的开头空段落（> [!NOTE] Title\n>\n> Body 与 > [!TIP] Steps\n> - one）。
          if (marker.rest === '' && tokens[i + 3]?.type === 'paragraph_close'
            && tokens[i + 4] && tokens[i + 4]?.type !== 'blockquote_close') {
            i += 3;
          } else {
            inlineOverrides.set(inline, marker.rest);
          }
        } else builder.open(markdownSchema.nodes.blockquote, { depth: quoteDepth });
        continue;
      }
      case 'bullet_list_open': case 'ordered_list_open': {
        const end = matchingClose(tokens, i);
        if (token.type === 'bullet_list_open') builder.open(markdownSchema.nodes.bullet_list, {
          tight: !isListLoose(tokens, i, end), markup: token.markup || '-',
        });
        else builder.open(markdownSchema.nodes.ordered_list, {
          tight: !isListLoose(tokens, i, end), order: Number(tokenAttr(token, 'start') ?? 1), markup: token.markup || '.',
        });
        continue;
      }
      case 'list_item_open': {
        const inline = firstParagraph(tokens, i);
        const task = inline ? getTaskMarker(inline.content) : null;
        if (inline && task) inlineOverrides.set(inline, task.rest);
        builder.open(task ? markdownSchema.nodes.task_item : markdownSchema.nodes.list_item, task ? { checked: task.checked } : null);
        continue;
      }
      case 'table_open': builder.open(markdownSchema.nodes.table); continue;
      case 'tr_open': builder.open(markdownSchema.nodes.table_row); continue;
      case 'th_open': case 'td_open': {
        const style = tokenAttr(token, 'style') ?? '';
        const align = /text-align:\s*(left|center|right)/.exec(style)?.[1] ?? null;
        builder.open(token.type === 'th_open' ? markdownSchema.nodes.table_header : markdownSchema.nodes.table_cell, { align });
        builder.cellDepth++;
        builder.open(markdownSchema.nodes.paragraph);
        continue;
      }
      case 'details_open': builder.open(markdownSchema.nodes.details, { open: token.meta?.open === true }); continue;
      case 'details_summary_open': builder.open(markdownSchema.nodes.details_summary); continue;
      case 'html_align_open': builder.open(markdownSchema.nodes.html_align, { tag: token.meta?.tag ?? 'div', align: token.meta?.align ?? 'center' }); continue;
      case 'footnote_def_open': builder.open(markdownSchema.nodes.footnote_def, { label: token.meta?.label ?? '' }); continue;
      case 'thead_open': case 'tbody_open': continue;
      case 'paragraph_close': builder.close(markdownSchema.nodes.paragraph); continue;
      case 'heading_close': builder.close(markdownSchema.nodes.heading); continue;
      case 'blockquote_close': quoteDepth--; builder.close(builder.current === markdownSchema.nodes.callout ? markdownSchema.nodes.callout : markdownSchema.nodes.blockquote); continue;
      case 'bullet_list_close': builder.close(markdownSchema.nodes.bullet_list); continue;
      case 'ordered_list_close': builder.close(markdownSchema.nodes.ordered_list); continue;
      case 'list_item_close': builder.close(builder.current === markdownSchema.nodes.task_item ? markdownSchema.nodes.task_item : markdownSchema.nodes.list_item); continue;
      case 'table_close': builder.close(markdownSchema.nodes.table); continue;
      case 'tr_close': builder.close(markdownSchema.nodes.table_row); continue;
      case 'th_close': case 'td_close':
        builder.cellDepth--;
        builder.close(markdownSchema.nodes.paragraph);
        builder.close(token.type === 'th_close' ? markdownSchema.nodes.table_header : markdownSchema.nodes.table_cell);
        continue;
      case 'thead_close': case 'tbody_close': continue;
      case 'details_close': builder.close(markdownSchema.nodes.details); continue;
      case 'details_summary_close': builder.close(markdownSchema.nodes.details_summary); continue;
      case 'html_align_close': builder.close(markdownSchema.nodes.html_align); continue;
      case 'footnote_def_close': builder.close(markdownSchema.nodes.footnote_def); continue;
      case 'inline': {
        const override = inlineOverrides.get(token);
        const children = override === undefined ? token.children : md.parseInline(override, env)[0]?.children;
        convertInline(builder, override ?? token.content, children ?? [], md);
        continue;
      }
      case 'fence': case 'code_block': {
        if (token.meta?.unclosed === true && typeof token.meta.raw === 'string') { rawBlock(builder, token.meta.raw); continue; }
        const content = token.content.replace(/\n$/, '');
        if (token.type === 'fence' && /^mermaid(?:\s|$)/i.test(token.info.trim())) {
          builder.add(markdownSchema.nodes.mermaid_block.create({ source: content }));
        } else builder.add(markdownSchema.nodes.code_block.create({
          lang: token.info, fence: token.markup?.[0] === '~' ? '~' : '`',
          fenceLength: Math.max(3, token.markup?.length || 3), markup: token.type === 'fence' ? 'fence' : 'indent',
        }, content ? markdownSchema.text(content) : null));
        continue;
      }
      case 'hr': builder.add(markdownSchema.nodes.horizontal_rule.create()); continue;
      case 'math_block': builder.add(markdownSchema.nodes.math_block.create({ source: token.content, display: true, markup: token.markup || '$$' })); continue;
      case 'front_matter': builder.add(markdownSchema.nodes.front_matter.create({ raw: token.content })); continue;
      case 'reference_definition': case 'raw_block': rawBlock(builder, token.content); continue;
      case 'html_block': {
        const raw = typeof token.meta?.raw === 'string' ? token.meta.raw : blockRawSource(token, lines);
        if (/^<hr\s*\/?>$/i.test(raw.trim())) builder.add(markdownSchema.nodes.horizontal_rule.create());
        else if (/^<br\s*\/?>$/i.test(raw.trim())) {
          builder.add(markdownSchema.nodes.paragraph.create(null, markdownSchema.nodes.hard_break.create()));
        } else if (/^<img\s[^\n]*>$/i.test(raw.trim())) {
          builder.open(markdownSchema.nodes.paragraph);
          if (safeHtmlImage(builder, raw.trim(), md)) builder.close(markdownSchema.nodes.paragraph);
          else { builder.discard(markdownSchema.nodes.paragraph); rawBlock(builder, raw); }
        } else rawBlock(builder, raw);
        continue;
      }
      case 'toc': builder.add(markdownSchema.nodes.toc.create()); continue;
      default: {
        if (token.block) {
          const end = token.nesting === 1 ? matchingClose(tokens, i) : i;
          rawBlock(builder, blockRawSource(token, lines));
          i = end;
          continue;
        }
        throw new Error(`Unexpected inline token at block level: ${token.type}`);
      }
    }
  }
  return builder.finish();
}

/** 记录每份解析产出文档当时所使用的表情表快照，确保后续写回复核使用同一确定性词表。 */
const docEmojiTables = new WeakMap<Node, EmojiTable | null>();

export function getDocEmojiTable(doc: Node): EmojiTable | null | undefined {
  return docEmojiTables.has(doc) ? docEmojiTables.get(doc) : undefined;
}

/** 提取顶层块 token 的源码行号区间；若任一顶层 token 缺 map 则返回 null。 */
function topBlockMapsOfTokens(tokens: Token[]): readonly (readonly [number, number])[] | null {
  const maps: [number, number][] = [];
  let depth = 0;
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (!tok) return null;
    if (tok.nesting === 1) {
      if (depth === 0) {
        if (!tok.map) return null;
        maps.push([tok.map[0], tok.map[1]]);
      }
      depth++;
    } else if (tok.nesting === -1) {
      depth--;
    } else if (depth === 0) {
      if (!tok.map) return null;
      maps.push([tok.map[0], tok.map[1]]);
    }
  }
  return maps;
}

/** 缓存初始解析得到的顶层块行号区间，避免首次保存或恢复快照时对同一原文重复整篇 tokenize。 */
const parsedTopBlockMaps = new WeakMap<Node, readonly (readonly [number, number])[]>();

export function getDocTopBlockMaps(doc: Node): readonly (readonly [number, number])[] | undefined {
  return parsedTopBlockMaps.get(doc);
}

/** Parse to PM or throw; callers that cannot handle rich content must retain their source buffer. */
export function parseMarkdown(source: string, options?: MarkdownParseOptions): Node {
  const lf = toMarkdownLf(source);
  const emojiTable = options && 'emojiTable' in options ? (options.emojiTable ?? null) : getEmojiTableSnapshot();
  const md = createMarkdownTokenParser({ emojiTable });
  const env = {};
  const tokens = md.parse(lf, env);
  const doc = convertTokens(lf, tokens, md, env);
  docEmojiTables.set(doc, emojiTable);
  parsedHeadings.set(doc, sourceHeadingsOfTokens(tokens));
  const maps = topBlockMapsOfTokens(tokens);
  if (maps && maps.length === doc.childCount) parsedTopBlockMaps.set(doc, maps);
  return doc;
}

/** Non-destructive entry point for the future kernel/source-mode boundary. */
export function parseMarkdownSafely(source: string, options?: MarkdownParseOptions): MarkdownParseResult {
  const lf = toMarkdownLf(source);
  try { return { ok: true, doc: parseMarkdown(lf, options), source: lf }; }
  catch (error) { return { ok: false, source: lf, error: error instanceof Error ? error : new Error(String(error)) }; }
}

export interface SourceHeading {
  readonly level: number;
  /** 标题的 Markdown 源文本（未剥行内标记） */
  readonly text: string;
  /** 标题在源文中的行号（1 起） */
  readonly line: number;
  /** 剥去行内标记后的纯文本（侧栏大纲条目用；空壳标题不产出条目，故恒非空） */
  readonly plain: string;
}

/** 由 markdown-it 的 token 取标题行号：与 PM 文档同一份解析口径（`token.map`），
 *  产出的序号与 `markdownHeadings(parseMarkdown(text))` 逐项对齐——「空标题」按同一口径判定
 *  （PM 标题的 textContent 只收文本与行内码，纯图片/纯 HTML 的标题两边都不计入）。 */
function sourceHeadingsOfTokens(tokens: Token[]): SourceHeading[] {
  const headings: SourceHeading[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (token.type !== 'heading_open') continue;
    const inline = tokens[i + 1];
    let plain = '';
    for (const child of inline?.children ?? []) {
      if (child.type === 'text' || child.type === 'code_inline') plain += child.content;
      else if (child.type === 'softbreak' || child.type === 'hardbreak') plain += ' ';
    }
    if (!plain.trim()) continue;
    headings.push({ level: Number(token.tag.slice(1)), text: (inline?.content ?? '').trim(), line: (token.map?.[0] ?? 0) + 1, plain: plain.replace(/\s+/g, ' ').trim() });
  }
  return headings;
}

/** parseMarkdown 产出的文档对应的标题行号表：按文档对象取。 */
const parsedHeadings = new WeakMap<Node, SourceHeading[]>();

let lastSource: string | undefined, lastSourceHeadings: SourceHeading[] = [];

/**
 * 源码行 ↔ 标题序号 ↔ 渲染面标题停靠点：跨内核的位置锚靠这张表换算。
 * 同一份文本只解析一次：内核对未改动的文档返回同一个字符串（`MarkdownKernel.getMarkdown` 的缓存），
 * 而状态栏在每个滚动帧都经它换算阅读行——dense-500k 每次解析约 10ms，滚动时全花在帧里。
 */
export function sourceHeadings(markdown: string): SourceHeading[] {
  if (markdown === lastSource) return lastSourceHeadings;
  const headings = sourceHeadingsOfTokens(createMarkdownTokenParser().parse(markdown, {}));
  lastSource = markdown;
  lastSourceHeadings = headings;
  return headings;
}

/**
 * 把「这份文本解析出的文档」登记为 sourceHeadings 的缓存：加载文档的那一次解析已经见过全部标题，
 * 之后对同一份文本的查询（切形态时换算阅读位置）不再整篇重解析——4 MiB 的文档重解析一次是几百毫秒的整帧卡顿。
 * 登记的是单份缓存：别的文本查询过之后就失效，退回按需解析。
 */
export function rememberSourceHeadings(source: string, doc: Node): void {
  const headings = parsedHeadings.get(doc);
  if (headings === undefined) return;
  lastSource = source;
  lastSourceHeadings = headings;
}
