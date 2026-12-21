import { hasOwnKey } from '../../common/has-own-key';
import type { MarkdownIt, StateBlock, StateInline, Token } from 'markdown-it';
import { safeHtmlAlignOpening } from './html-policy';

/** 表情短码模式：按需预判是否需要动态加载 52 KB 的 unicode-emojis.json。 */
export const EMOJI_SHORTCODE_RE = /:[\w+-]+:/;

let emojis: Readonly<Record<string, string>> = {};
let emojiLoaded = false;
let emojiLoading: Promise<void> | null = null;

/** 文本是否包含可能的表情短码（如 :smile:）。 */
export function hasEmojiShortcode(source: string): boolean {
  return source.includes(':') && EMOJI_SHORTCODE_RE.test(source);
}

/**
 * 按需加载离线表情映射表；提供 source 时仅在文本包含短码时触发加载。
 * 失败时自动清除在途 Promise 允许后续重试，不永久停留在空表态。
 */
export function ensureEmojiTable(source?: string): Promise<void> {
  if (emojiLoaded) return Promise.resolve();
  if (source !== undefined && !hasEmojiShortcode(source)) return Promise.resolve();
  if (!emojiLoading) {
    emojiLoading = import('../unicode-emojis.json')
      .then(mod => {
        emojis = (mod.default ?? mod) as Readonly<Record<string, string>>;
        emojiLoaded = true;
      })
      .catch(error => {
        emojiLoading = null;
        throw error;
      });
  }
  return emojiLoading;
}

const calloutTypes = ['NOTE', 'TIP', 'IMPORTANT', 'WARNING', 'CAUTION'] as const;
export type CalloutType = typeof calloutTypes[number];

/** 围栏代码块跟踪：返回「这一行是否在围栏内」。\`\`\` / ~~~ 开栏后，直到同字符、长度不短于开栏且独占一行的闭栏为止，
 *  行里的标记都只是代码，块级规则（details / html_align）不得把它们当成闭合标记。 */
function fenceTracker(): (text: string) => boolean {
  let fence: { char: string; length: number } | null = null;
  return (text) => {
    const run = /^(`{3,}|~{3,})/.exec(text);
    if (fence) {
      if (run && run[1][0] === fence.char && run[1].length >= fence.length && text.slice(run[1].length).trim() === '') fence = null;
      return true;
    }
    if (run) { fence = { char: run[1][0], length: run[1].length }; return true; }
    return false;
  };
}
function lineText(state: StateBlock, line: number): string {
  return state.src.slice(state.bMarks[line] + state.tShift[line], state.eMarks[line]);
}

function rawLines(state: StateBlock, start: number, end: number, throughEof = false): string {
  const keepLastLf = throughEof && state.level === 0 && state.eMarks[end - 1] === state.src.length - 1
    && state.src.endsWith('\n');
  return state.getLines(start, end, state.blkIndent, keepLastLf);
}

function frontMatter(state: StateBlock, startLine: number, endLine: number, silent: boolean): boolean {
  if (startLine !== 0 || state.level !== 0 || state.blkIndent !== 0 || lineText(state, startLine).trim() !== '---') return false;
  let close = -1;
  for (let line = startLine + 1; line < endLine; line++) {
    const text = lineText(state, line).trim();
    if (text === '---' || text === '...') { close = line; break; }
  }
  if (close < 0) return false;
  if (!silent) {
    const token = state.push('front_matter', '', 0);
    token.map = [startLine, close + 1];
    token.content = rawLines(state, startLine, close + 1);
  }
  state.line = close + 1;
  return true;
}

function toc(state: StateBlock, startLine: number, _endLine: number, silent: boolean): boolean {
  if (!/^\[TOC\]$/i.test(lineText(state, startLine).trim())) return false;
  if (!silent) state.push('toc', '', 0).map = [startLine, startLine + 1];
  state.line = startLine + 1;
  return true;
}

type DelimitedBlock = { source: string; close: number; markup: string };
function delimitedBlock(state: StateBlock, startLine: number, endLine: number): DelimitedBlock | null {
  const first = lineText(state, startLine);
  let opening = '';
  let closing = '';
  let environment = '';
  let initial = '';
  if (first.startsWith('$$')) {
    opening = closing = '$$'; initial = first.slice(2);
  } else if (first.startsWith('\\[')) {
    opening = '\\['; closing = '\\]'; initial = first.slice(2);
  } else {
    const match = /^\\begin\{([^}]+)\}(.*)$/.exec(first);
    if (!match) return null;
    environment = match[1];
    opening = `\\begin{${environment}}`;
    closing = `\\end{${environment}}`;
    initial = match[2] ?? '';
  }
  const initialClose = initial.indexOf(closing);
  if (initialClose >= 0 && !initial.slice(initialClose + closing.length).trim()) {
    return { source: initial.slice(0, initialClose), close: startLine, markup: opening };
  }
  // 同行闭合后还有正文（`$$x$$ and more`）：这是行内写法，交回段落按行内规则解析。
  // 进入多行扫描的话，后面任意一行独占的闭合定界符都会被配对过来，把中间的正文全吃进公式。
  if (initialClose >= 0) return null;
  const lines = initial ? [initial] : [];
  for (let line = startLine + 1; line < endLine; line++) {
    if (!state.isEmpty(line) && state.sCount[line] < state.blkIndent) break;
    const text = rawLines(state, line, line + 1);
    const at = text.indexOf(closing);
    if (at >= 0 && !text.slice(at + closing.length).trim()) {
      if (text.slice(0, at)) lines.push(text.slice(0, at));
      return { source: lines.join('\n'), close: line, markup: opening };
    }
    lines.push(text);
  }
  // 开标记行自带正文却找不到闭合（`$$ 5 fee`、`\[1\] Smith` 这类普通文本）：不按未闭合块处理，
  // 否则从这一行起到容器末尾全被吞成 raw_block。只有定界符独占一行的未闭合块才保留为不透明源码（见 mathBlock）。
  if (initial.trim()) return null;
  return { source: '', close: -1, markup: opening };
}

function mathBlock(state: StateBlock, startLine: number, endLine: number, silent: boolean): boolean {
  const parsed = delimitedBlock(state, startLine, endLine);
  if (!parsed || state.sCount[startLine] - state.blkIndent >= 4) return false;
  if (silent) return true;
  if (parsed.close < 0) {
    // An opening math fence without its closer is opaque source, not an empty formula.
    let next = startLine + 1;
    while (next < endLine && (state.isEmpty(next) || state.sCount[next] >= state.blkIndent)) next++;
    const token = state.push('raw_block', '', 0);
    token.map = [startLine, next];
    token.content = rawLines(state, startLine, next, true);
    state.line = next;
    return true;
  }
  if (!silent) {
    const token = state.push('math_block', '', 0);
    token.map = [startLine, parsed.close + 1];
    token.content = parsed.source;
    token.markup = parsed.markup;
  }
  state.line = parsed.close + 1;
  return true;
}

function footnoteDefinition(state: StateBlock, startLine: number, endLine: number, silent: boolean): boolean {
  const match = /^\[\^([^\]]+)\]:[ \t]*(.*)$/.exec(lineText(state, startLine));
  if (!match) return false;
  let next = startLine + 1;
  const body = [match[2] ?? ''];
  while (next < endLine) {
    if (state.isEmpty(next)) {
      let following = next + 1;
      while (following < endLine && state.isEmpty(following)) following++;
      if (following >= endLine || state.sCount[following] - state.blkIndent < 4) break;
      body.push(''); next++; continue;
    }
    if (state.sCount[next] - state.blkIndent < 4) break;
    // 列表等嵌套块里的脚注续行要一并剥去外层容器缩进（blkIndent + 4），否则每保存一次多出 4 个空格。
    const targetIndent = state.blkIndent + 4;
    let pos = state.bMarks[next];
    let col = 0;
    const max = state.eMarks[next];
    while (pos < max && col < targetIndent) {
      const ch = state.src.charCodeAt(pos);
      if (ch === 0x09) col += 4 - (col % 4);
      else if (ch === 0x20) col++;
      else break;
      pos++;
    }
    const extraSpaces = col > targetIndent ? ' '.repeat(col - targetIndent) : '';
    body.push(extraSpaces + state.src.slice(pos, max));
    next++;
  }
  if (!silent) {
    const open = state.push('footnote_def_open', '', 1);
    open.map = [startLine, next]; open.meta = { label: match[1] };
    const nested: Token[] = [];
    state.md.block.parse(body.join('\n'), state.md, state.env, nested);
    for (const token of nested) { token.level += state.level; state.tokens.push(token); }
    state.push('footnote_def_close', '', -1);
  }
  state.line = next;
  return true;
}

function details(state: StateBlock, startLine: number, endLine: number, silent: boolean): boolean {
  // 开标记独占一行是多行写法；开标记行还可以自带 <summary>，乃至整块自带闭合的单行写法
  // `<details><summary>详情</summary>内容</details>`（白名单块级；否则会落成 raw）
  const opening = /^<details(?:[ \t]+(open))?[ \t]*>(.*)$/i.exec(lineText(state, startLine).trim());
  if (!opening) return false;
  const inlineSummary = /^<summary>([\s\S]*)<\/summary>(.*)$/i.exec(opening[2] ?? '');
  const tail = inlineSummary ? inlineSummary[2] ?? '' : opening[2] ?? '';
  const selfClosed = /^(.*)<\/details>$/i.exec(tail);
  // 开标记行上还有别的正文却没有闭合：不是可识别的写法，保留为 raw
  if (!selfClosed && tail) return false;
  let close = startLine;
  if (!selfClosed) {
    let depth = 1;
    close = -1;
    const inFence = fenceTracker();
    for (let line = startLine + 1; line < endLine; line++) {
      const text = lineText(state, line).trim();
      if (inFence(text)) continue; // 围栏代码块里的 </details> 只是代码
      // 行内自带闭合的嵌套单行写法自成一块，不改变外层深度
      if (/^<details(?:\s[^>]*)?>/i.test(text) && !/<\/details>$/i.test(text)) depth++;
      if (/^<\/details>$/i.test(text) && --depth === 0) { close = line; break; }
    }
    // 没有独占一行的 </details>（含开标记独占一行的未闭合写法）：不按 details 处理，交回 html_block 原样保留
    if (close < 0) return false;
  }
  if (silent) return true;
  const token = state.push('details_open', 'details', 1);
  token.map = [startLine, close + 1]; token.meta = { open: Boolean(opening[1]) };
  const pushInline = (kind: 'details_summary' | 'paragraph', tag: string, content: string): void => {
    state.push(`${kind}_open`, tag, 1);
    const inline = state.push('inline', '', 0);
    inline.content = content; inline.children = [];
    state.push(`${kind}_close`, tag, -1);
  };
  // summary 取开标记行上的；开标记独占一行时才是下一行整行的 <summary>…</summary>（两种写法不会同时成立）
  let summaryText: string | null = inlineSummary ? inlineSummary[1] ?? '' : null;
  let bodyStart = startLine + 1;
  if (summaryText === null && bodyStart < close) {
    const next = /^<summary>([\s\S]*)<\/summary>$/i.exec(lineText(state, bodyStart).trim());
    if (next) { summaryText = next[1] ?? ''; bodyStart++; }
  }
  if (summaryText !== null) pushInline('details_summary', 'summary', summaryText);
  if (selfClosed) pushInline('paragraph', 'p', selfClosed[1]?.trim() ?? ''); // 单行写法的正文是行内内容
  else if (bodyStart < close) state.md.block.tokenize(state, bodyStart, close);
  else pushInline('paragraph', 'p', '');
  state.push('details_close', 'details', -1);
  state.line = close + 1;
  return true;
}

function alignedHtml(state: StateBlock, startLine: number, endLine: number, silent: boolean): boolean {
  const first = lineText(state, startLine).trim();
  let opening = safeHtmlAlignOpening(first, state.md);
  let closeLine = startLine;
  let body = '';
  const oneLine = /^(<(?:center|div|p)\b[^>]*>)([\s\S]*)<\/(center|div|p)>$/i.exec(first);
  if (oneLine) {
    opening = safeHtmlAlignOpening(oneLine[1], state.md);
    if (!opening || opening.tag !== oneLine[3].toLowerCase()) return false;
    body = oneLine[2] ?? '';
  } else {
    const match = /^(<(?:center|div|p)\b[^>]*>)$/i.exec(first);
    if (!match) return false;
    opening = safeHtmlAlignOpening(match[1], state.md);
    if (!opening) return false;
    const close = `</${opening.tag}>`;
    let depth = 1;
    closeLine = -1;
    const lines: string[] = [];
    const inFence = fenceTracker();
    for (let line = startLine + 1; line < endLine; line++) {
      const text = lineText(state, line);
      const trimmed = text.trim().toLowerCase();
      if (inFence(trimmed)) { lines.push(rawLines(state, line, line + 1)); continue; } // 围栏代码块里的闭合标记只是代码
      if (new RegExp(`^<${opening.tag}\\b[^>]*>$`, 'i').test(trimmed)) depth++;
      if (trimmed === close && --depth === 0) { closeLine = line; break; }
      lines.push(rawLines(state, line, line + 1));
    }
    if (closeLine < 0) return false;
    body = lines.join('\n');
  }
  if (silent) return true;
  const token = state.push('html_align_open', '', 1);
  token.map = [startLine, closeLine + 1];
  token.meta = { tag: opening.tag, align: opening.align };
  const nested: Token[] = [];
  state.md.block.parse(body, state.md, state.env, nested);
  for (const child of nested) { child.level += state.level; state.tokens.push(child); }
  state.push('html_align_close', '', -1);
  state.line = closeLine + 1;
  return true;
}

function precededByUnescapedDollar(src: string, pos: number): boolean {
  if (pos <= 0 || src[pos - 1] !== '$') return false;
  let slashes = 0;
  for (let i = pos - 2; i >= 0 && src[i] === '\\'; i--) slashes++;
  return slashes % 2 === 0;
}

function mathInline(state: StateInline, silent: boolean): boolean {
  const firstChar = state.src.charCodeAt(state.pos);
  if (firstChar !== 0x24 /* $ */ && firstChar !== 0x5c /* \ */) return false;
  const rest = state.src.slice(state.pos, state.posMax);
  let opening = '';
  let closing = '';
  if (rest.startsWith('$$')) { opening = closing = '$$'; }
  else if (rest.startsWith('$')) {
    // 紧跟在未闭合未转义 `$$` 之后的第二个 `$` 不得再拆成单 `$` 定界符。
    if (precededByUnescapedDollar(state.src, state.pos)) return false;
    opening = closing = '$';
  }
  else if (rest.startsWith('\\(')) { opening = '\\('; closing = '\\)'; }
  else if (rest.startsWith('\\[')) { opening = '\\['; closing = '\\]'; }
  else return false;
  let at = opening.length;
  while (at < rest.length) {
    if (rest[at] === '\n') return false;
    if (rest.startsWith(closing, at)) break;
    if (rest[at] === '\\') { at += 2; continue; }
    at++;
  }
  if (at >= rest.length || at === opening.length) return false;
  const source = rest.slice(opening.length, at);
  if (opening === '$' && (/^\s|\s$/.test(source) || /^\d/.test(rest.slice(at + 1)))) return false;
  if (!silent) {
    const token = state.push('math_inline', '', 0);
    token.content = source; token.markup = opening;
    token.meta = { display: opening !== '$' && opening !== '\\(' };
  }
  state.pos += at + closing.length;
  return true;
}

function footnoteRef(state: StateInline, silent: boolean): boolean {
  if (state.src.charCodeAt(state.pos) !== 0x5b /* [ */ || state.src.charCodeAt(state.pos + 1) !== 0x5e /* ^ */) return false;
  const match = /^\[\^([^\]\n]+)\]/.exec(state.src.slice(state.pos, state.posMax));
  if (!match) return false;
  if (!silent) state.push('footnote_ref', '', 0).content = match[1];
  state.pos += match[0].length;
  return true;
}

function emoji(state: StateInline, silent: boolean): boolean {
  if (!emojiLoaded || state.src.charCodeAt(state.pos) !== 0x3a /* : */) return false;
  const match = /^:([\w+-]+):/.exec(state.src.slice(state.pos, state.posMax));
  // 自有属性才算别名：constructor / toString / __proto__ 等原型属性不得变成表情文字写回文件
  const value = match && hasOwnKey(emojis, match[1]) ? emojis[match[1]] : undefined;
  if (!match || !value) return false;
  if (!silent) state.push('text', '', 0).content = value;
  state.pos += match[0].length;
  return true;
}

/** 行内样式的定界符 → 标记类型名（`==` 高亮、`^` 上标、`~` 下标）。 */
const styledTags: Readonly<Record<string, string>> = { '==': 'highlight', '^': 'superscript', '~': 'subscript' };

function styledInline(state: StateInline, silent: boolean): boolean {
  const firstChar = state.src.charCodeAt(state.pos);
  if (firstChar !== 0x3d /* = */ && firstChar !== 0x5e /* ^ */ && firstChar !== 0x7e /* ~ */) return false;
  const rest = state.src.slice(state.pos, state.posMax);
  // 高亮内容不得跨过「==」：否则同一行的两处高亮会并成一处（a== ==b）。
  // 内容允许空格（==marked text==），但首尾不能是空白、不能包含 ==、不能为空。
  // 不能用 [^=\s] 排除一切空白，否则含空格的高亮（==marked text==）无法解析。
  const match = /^(==)((?!\s)(?:[^=]|=(?!=))*?(?<!\s))==/.exec(rest)
    ?? /^(\^)([^\s^]+)\^/.exec(rest)
    ?? /^(~)([^\s~]+)~(?!~)/.exec(rest);
  if (!match?.[2] || (match[1] === '~' && rest.startsWith('~~'))) return false;
  if (silent) { state.pos += match[0].length; return true; }
  const tag = styledTags[match[1]];
  const outerPos = state.pos, outerMax = state.posMax;
  state.push(`${tag}_open`, '', 1);
  state.pos = outerPos + match[1].length;
  state.posMax = state.pos + match[2].length;
  state.md.inline.tokenize(state);
  state.pos = outerPos + match[0].length; state.posMax = outerMax;
  state.push(`${tag}_close`, '', -1);
  return true;
}

/** Install source-preserving semantic rules. No rule emits rendered HTML. */
export function configureMarkdownTokens(md: MarkdownIt): MarkdownIt {
  md.block.ruler.enable('lheading', true);
  md.core.ruler.disable('strip_references', true);
  md.block.ruler.before('table', 'ziedit_front_matter', frontMatter);
  md.block.ruler.before('table', 'ziedit_math_block', mathBlock);
  md.block.ruler.before('reference', 'ziedit_footnote_def', footnoteDefinition);
  md.block.ruler.before('paragraph', 'ziedit_toc', toc, { alt: ['paragraph', 'reference', 'blockquote', 'list'] });
  md.block.ruler.before('html_block', 'ziedit_details', details, { alt: ['paragraph', 'reference', 'blockquote', 'list'] });
  md.block.ruler.before('html_block', 'ziedit_html_align', alignedHtml, { alt: ['paragraph', 'reference', 'blockquote', 'list'] });

  const reference = md.block.ruler.__rules__.find(rule => rule.name === 'reference')?.fn;
  if (!reference) throw new Error('markdown-it reference rule is unavailable');
  md.block.ruler.at('reference', (state, startLine, endLine, silent) => {
    const matched = reference(state, startLine, endLine, silent);
    if (matched && !silent) {
      const last = state.tokens[state.tokens.length - 1];
      const token = last?.type === 'reference_definition' && last.map?.[0] === startLine
        ? last : state.push('reference_definition', '', 0);
      token.map = [startLine, state.line];
      token.content = rawLines(state, startLine, state.line);
    }
    return matched;
  });

  const fence = md.block.ruler.__rules__.find(rule => rule.name === 'fence')?.fn;
  if (!fence) throw new Error('Missing Markdown rule fence');
  md.block.ruler.at('fence', (state, startLine, endLine, silent) => {
    const matched = fence(state, startLine, endLine, silent);
    if (matched && !silent) {
      const token = state.tokens[state.tokens.length - 1];
      const last = state.line - 1;
      const text = lineText(state, last).trimEnd();
      const closed = last > startLine && state.sCount[last] - state.blkIndent < 4
        && text.startsWith(token.markup) && [...text].every(char => char === token.markup[0]);
      if (!closed) token.meta = { unclosed: true, raw: rawLines(state, startLine, state.line, true) };
    }
    return matched;
  }, { alt: ['paragraph', 'reference', 'blockquote', 'list'] });

  const htmlBlock = md.block.ruler.__rules__.find(rule => rule.name === 'html_block')?.fn;
  if (!htmlBlock) throw new Error('Missing Markdown rule html_block');
  md.block.ruler.at('html_block', (state, startLine, endLine, silent) => {
    const matched = htmlBlock(state, startLine, endLine, silent);
    if (matched && !silent) state.tokens[state.tokens.length - 1].meta = { raw: rawLines(state, startLine, state.line) };
    return matched;
  }, { alt: ['paragraph', 'reference', 'blockquote'] });

  const htmlInline = md.inline.ruler.__rules__.find(rule => rule.name === 'html_inline')?.fn;
  if (!htmlInline) throw new Error('Missing Markdown rule html_inline');
  md.inline.ruler.at('html_inline', (state, silent) => {
    const start = state.pos;
    const matched = htmlInline(state, silent);
    if (matched && !silent) state.tokens[state.tokens.length - 1].meta = { start, end: state.pos };
    return matched;
  });

  md.inline.ruler.before('escape', 'ziedit_math_inline', mathInline);
  md.inline.ruler.before('link', 'ziedit_footnote_ref', footnoteRef);
  md.inline.ruler.before('emphasis', 'ziedit_emoji', emoji);
  md.inline.ruler.before('strikethrough', 'ziedit_styled_inline', styledInline);
  return md;
}

/** 提示块标记：类型名（规范化为大写，可以是五种高频类型之外的任意合法名）、折叠标记（'' / '+' / '-'）、
 *  自定义标题（省略为空串）与标记行之后的正文。 */
export interface CalloutMarker {
  type: string;
  fold: string;
  title: string;
  rest: string;
}

/** 引用块首段首行的提示块标记：`[!类型]`、可选的折叠标记与同一行上的自定义标题。 */
const CALLOUT_HEAD = /^\[!([A-Za-z][A-Za-z0-9_-]*)\]([+-])?(?:[ \t]+([^\n]*))?(?:\n|$)/;

export function getCalloutMarker(content: string): CalloutMarker | null {
  const match = CALLOUT_HEAD.exec(content);
  if (!match) return null;
  return {
    type: match[1].toUpperCase(),
    fold: match[2] ?? '',
    title: (match[3] ?? '').trimEnd(),
    rest: content.slice(match[0].length),
  };
}

export function getTaskMarker(content: string): { checked: boolean; rest: string } | null {
  const match = /^\[([ xX])\](?:[ \t]+|$)/.exec(content);
  return match ? { checked: match[1].toLowerCase() === 'x', rest: content.slice(match[0].length) } : null;
}

export function tokenAttr(token: Token, name: string): string | null {
  const value = token.attrGet(name);
  return value === null || value === undefined ? null : String(value);
}
