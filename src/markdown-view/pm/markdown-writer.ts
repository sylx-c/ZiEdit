import type { Mark, Node } from 'prosemirror-model';
import { firstLinkifiedRange } from './markdown-parser';
import { markdownSchema } from './schema';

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

function escapeText(text: string, table: boolean, start = true, end = true, atOffsets: readonly number[] = [], literalEquals = false): string {
  const entities = (spaces: string) => spaces.replace(/[ \t]/g, space => space === ' ' ? '&#32;' : '&#9;');
  // `]` 不转义：`\[……\]` 会被行内公式规则读成展示公式，带方括号的普通文字一经保存再读就成了公式节点；
  // 只转义 `[` 已足以让链接 / 引用 / 脚注语法无法成形
  // 命中邮箱的 `@`（按原文本偏移）一并转义：裸邮箱重载时会被 linkify 成链接，
  // `\@` 让前后各成一个独立的 text token，就不再被识别成邮箱
  // literalEquals：已经落在 `==…==` 定界符之内时，单个等号不必再转义（定界符由写回规则自己把关）
  let escaped = text.replace(/[\\`*_[<>!&~^=$:#@]/g, (char: string, at: number) =>
    ((char === '=' && literalEquals) || (char === '@' && !atOffsets.includes(at))) ? char : `\\${char}`)
    .replace(/(^|\n)( {0,3})([-+]|\d{1,9}[.)])(?=\s|$)/g, (_match, line, indent, marker: string) =>
      line + indent + marker.slice(0, -1) + '\\' + marker.slice(-1))
    .replace(/(^|\n)( {0,3})(?=---*[ \t]*(?:\n|$))/g, '$1$2\\')
    .replace(/[ \t]+(?=\n)|(?<=\n)[ \t]+/g, entities);
  if (start) escaped = escaped.replace(/^[ \t]+/, entities);
  if (end) escaped = escaped.replace(/[ \t]+$/, entities);
  // 单元格里的换行写成 <br>：各家的表格渲染都认它（数字实体只在部分实现里还原成换行）
  return table ? escaped.replace(/\|/g, '\\|').replace(/\n/g, '<br>') : escaped;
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
/** 下划线系定界符不允许词内强调：外侧紧邻字母数字时改用 HTML，保证重解析语义不变（当前无此定界符，保留判据）。 */
const needsNeighborRoom = (delimiter: string): boolean => delimiter.includes('_');
const ALNUM_START = /^[\p{L}\p{N}]/u, ALNUM_END = /[\p{L}\p{N}]$/u;
const ROOM_BEFORE = /[\s\p{P}]$/u, ROOM_AFTER = /^[\s\p{P}]/u;

/** 行内高亮能否用 `==` 定界写出（重解析得到同一棵树）；不满足时退回 <mark>。
 *  与解析规则同一口径：内容非空、首尾不是空白、不含 `==`；另加两条防粘连：自身不以 `=` 开头或结尾，
 *  且相邻文本不与它用 `=` 相接（否则定界符会和邻接的等号并成更长的一串，换一处断开）。 */
function highlightIsDelimited(run: Node[], previous?: Node, following?: Node): boolean {
  if (!run.every(node => node.isText && !node.marks.some(other => other.type === markdownSchema.marks.code))) return false;
  const text = run.map(node => node.text ?? '').join('');
  const neighbor = (node: Node | undefined): string => (node?.isText ? node.text ?? '' : '');
  return text !== '' && !/^\s|\s$/.test(text) && !text.includes('==') && !text.startsWith('=') && !text.endsWith('=')
    && !/\n[ \t]*=+[ \t]*(?:\n|$)/.test(text)
    && !neighbor(previous).endsWith('=') && !neighbor(following).startsWith('=');
}

function markEdges(mark: Mark, run: Node[], previous?: Node, following?: Node): MarkEdges {
  const plain = run.every(node => node.isText && !node.marks.some(other => other.type === markdownSchema.marks.code));
  if (mark.type.name === 'link') {
    const target = markdownTarget(mark.attrs.href, mark.attrs.title);
    const labelText = run.map(node => node.text ?? '').join('');
    // 链接文本包含未配对或可能破坏 [label](url) 的方括号时，退回 <a> 保证重解析语义无损
    const hasBracketRisk = hasUnbalancedBrackets(labelText);
    if (plain && target !== null && !hasBracketRisk) return ['[', `](${target})`];
    return [`<a href="${attr(mark.attrs.href)}"${mark.attrs.title == null ? '' : ` title="${attr(mark.attrs.title)}"`}>`, '</a>'];
  }
  if (mark.type === markdownSchema.marks.highlight && highlightIsDelimited(run, previous, following)) return ['==', '=='];
  const tag = mark.type === markdownSchema.marks.text_color
    ? `span style="color:${attr(mark.attrs.color)}"` : markTags[mark.type.name];
  if (!tag) throw new Error(`Cannot write Markdown mark ${mark.type.name}`);
  if (mark.type === markdownSchema.marks.text_color) return [`<${tag}>`, '</span>'];
  const delimiter = markdownMarks[mark.type.name];
  const first = run[0]?.text ?? '';
  const last = run[run.length - 1]?.text ?? '';
  const neighborAllowsDelimiter = (node: Node | undefined, preceding: boolean): boolean => !node
    || (node.isText && (preceding ? ROOM_BEFORE : ROOM_AFTER).test(node.textContent));
  // 相邻字符直接以同类定界符粘连时退回 HTML 标签，避免误配
  const boundaryStar = (mark.type.name === 'strong' || mark.type.name === 'em')
    && ((previous?.isText && previous.textContent.endsWith('*')) || (following?.isText && following.textContent.startsWith('*')));
  const boundaryTilde = mark.type.name === 'strikethrough'
    && ((previous?.isText && previous.textContent.endsWith('~')) || (following?.isText && following.textContent.startsWith('~')));
  if (delimiter && plain && ALNUM_START.test(first) && ALNUM_END.test(last)
    && !boundaryStar && !boundaryTilde
    && (!needsNeighborRoom(delimiter) || (neighborAllowsDelimiter(previous, true) && neighborAllowsDelimiter(following, false)))) {
    return [delimiter, delimiter];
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

function image(node: Node, table: boolean): string {
  const { src, alt, title, width, height } = node.attrs;
  const altStr = String(alt ?? '');
  const target = markdownTarget(src, title);
  if (width == null && height == null && target !== null && !/[\r\n]/.test(altStr) && !hasUnbalancedBrackets(altStr)) {
    return `![${escapeText(altStr, table)}](${target})`;
  }
  const html = `<img src="${attr(src)}" alt="${attr(alt)}"${title == null ? '' : ` title="${attr(title)}"`}${width == null ? '' : ` width="${attr(width)}"`}${height == null ? '' : ` height="${attr(height)}"`}>`;
  return table ? html.replace(/\|/g, '\\|') : html;
}

/** 重载时 linkify 只看单个 text token；写出时被转义的字符与空白都会把它切开，所以按不含这些分隔字符的片段判定。 */
const linkifySegment = /[^\s\\`*_[\]<>!&~^=$:#|]+/g;

/** 裸文本里需要转义的 `@` 偏移（升序）。逐个 `@` 推进：转义一处之后，它后面的部分还可能再命中
 *  一个邮箱（`a@b.co@c.de`），所以每一步都从上一个 `@` 之后重新判定。 */
function emailEscapes(text: string): number[] {
  const offsets: number[] = [];
  if (!text.includes('@')) return offsets;
  for (const segment of text.matchAll(linkifySegment)) {
    const piece = segment[0];
    // 转义只落在 `@` 上：不含 `@` 的片段（长正文里的绝大多数）不必过 linkify
    if (!piece.includes('@')) continue;
    let from = 0;
    for (let range = firstLinkifiedRange(piece.slice(from)); range; range = firstLinkifiedRange(piece.slice(from))) {
      const at = piece.indexOf('@', from + range.start);
      // 命中的是不含 `@` 的带协议 URL：`:` 已被 escapeText 转义，重载时不会被 linkify
      if (at < 0 || at >= from + range.end) { from += Math.max(range.end, 1); continue; }
      offsets.push(segment.index + at);
      from = at + 1;
    }
  }
  return offsets;
}

function inline(node: Node, table = false): string {
  const parts: string[] = [];
  const nodes = children(node);
  const active: { mark: Mark; edges: MarkEdges }[] = [];
  const inCell = (value: string) => table ? value.replace(/\|/g, '\\|') : value;
  // 链接内（Markdown 链接与原始 <a> 标签内都一样）的文本不会被 linkify；其余相邻文本写出后连成一段，
  // 邮箱可能跨节点，所以按连续段判定哪些 `@` 需要转义
  const bare = (candidate: Node) => candidate.isText && !candidate.marks.some(mark =>
    mark.type === markdownSchema.marks.link || mark.type === markdownSchema.marks.code);
  const atEscapes: (readonly number[] | undefined)[] = [];
  for (let index = 0; index < nodes.length; index++) {
    if (!bare(nodes[index]) || atEscapes[index]) continue;
    let end = index + 1;
    while (end < nodes.length && bare(nodes[end])) end++;
    const offsets = emailEscapes(nodes.slice(index, end).map(candidate => candidate.text).join(''));
    let base = 0;
    for (let at = index; at < end; at++) {
      const length = nodes[at].textContent.length;
      atEscapes[at] = offsets.filter(offset => offset >= base && offset < base + length).map(offset => offset - base);
      base += length;
    }
  }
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
      const edges = markEdges(mark, nodes.slice(index, end), nodes[index - 1], nodes[end]);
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
        : escapeText(child.textContent, table, index === 0 && next.length === 0, index === nodes.length - 1 && next.length === 0, atEscapes[index],
          active.some(entry => entry.mark.type === markdownSchema.marks.highlight && entry.edges[0] === '=='))); break;
      case 'hard_break': parts.push('<br>'); break;
      case 'image': parts.push(image(child, table)); break;
      case 'math_inline': {
        const open = String(child.attrs.markup);
        // 行内公式不允许字面换行（否则保存重读会断开定界符），压成单空格兜底。
        const source = String(child.attrs.source).replace(/\r?\n/g, ' ');
        // 空公式：行内规则不接受空 source，任何定界写法都还原不成公式，定界符按字面文本写出。
        // 不能直接写 `$$`：它独占一行时会被读成未闭合的块级公式开头，吞掉后面的内容。
        if (!source) { parts.push(escapeText(open + mathClose(open), table)); break; }
        // `$x$` 后面紧跟数字时解析器不认 `$` 定界（要和「$5 和 $10」这类货币写法区分），首尾带空白的
        // source 同理。这两种情况改用 `\(...\)`，公式节点不丢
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
  return parts.join('');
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

function writeTable(node: Node): string {
  const rows = children(node).map(children);
  const header = rows[0];
  const output = (row: Node[]) => `| ${row.map(cell => {
    if (cell.attrs.colspan !== 1 || cell.attrs.rowspan !== 1 || cell.childCount !== 1 || cell.firstChild?.type !== markdownSchema.nodes.paragraph) {
      throw new Error('Markdown tables require single-paragraph cells without spans');
    }
    return inline(cell.firstChild, true);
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
function siblingBlocks(nodes: readonly Node[], separator = '\n\n', root = false): string {
  return nodes.map((node, index) => {
    const previous = nodes[index - 1];
    return (index ? blockGap(previous, node, separator) : '') + block(node, previous, separator, root && index === 0);
  }).join('');
}

function blocks(node: Node, separator = '\n\n'): string {
  return siblingBlocks(children(node), separator, node.type === markdownSchema.nodes.doc);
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

function block(node: Node, previous?: Node, separator = '\n\n', first = false): string {
  switch (node.type.name) {
    case 'paragraph': return inline(node);
    case 'heading': {
      const level = Number(node.attrs.level);
      const content = inline(node);
      return node.attrs.markup === 'setext' && content && (level === 1 || level === 2)
        ? `${content}\n${level === 1 ? '===' : '---'}` : '#'.repeat(level) + (content ? ` ${content}` : '');
    }
    case 'blockquote': return prefixLines(blocks(node), '> ', '> ');
    case 'callout': {
      const content = blocks(node);
      const head = `> [!${node.attrs.type}]${node.attrs.fold || ''}${node.attrs.title ? ` ${node.attrs.title}` : ''}`;
      return content ? `${head}\n${prefixLines(content, '> ', '> ')}` : head;
    }
    case 'bullet_list': case 'ordered_list': {
      const tight = node.attrs.tight === true;
      return children(node).map((item, index) => {
        const char = listMarker(node);
        const marker = node.type === markdownSchema.nodes.ordered_list ? `${Number(node.attrs.order) + index}${char}` : char;
        const task = item.type === markdownSchema.nodes.task_item ? `[${item.attrs.checked ? 'x' : ' '}] ` : '';
        return prefixLines(task + siblingBlocks(children(item), tight ? '\n' : '\n\n'), `${marker} `, ' '.repeat(marker.length + 1));
      }).join(tight ? '\n' : '\n\n');
    }
    case 'horizontal_rule': return horizontalRule(previous, separator, first);
    case 'code_block': {
      const info = String(node.attrs.lang);
      const fence = node.attrs.fence === '~' || info.includes('`') ? '~' : '`';
      const text = node.textContent;
      // 缩进代码块紧跟列表或脚注定义时不能保持缩进形式：四空格缩进会被读成它们的续行段落，
      // 代码块退化成普通文字。只有这种位置上才改写为围栏，其余位置的缩进形式原样保留。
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
      // 正文里若包含与当前块级闭合定界符撞车的行（如在 `$$` 块里手写了 `$$`），优先换用 `\[...\]` 保持源码零改写；
      // 若仍撞车，在撞车行尾补 TeX 空注释 `%`，防止重解析提前闭合。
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
    case 'table': return writeTable(node);
    case 'footnote_def': return prefixLines(blocks(node), `[^${node.attrs.label}]: `, '    ');
    case 'toc': return '[TOC]';
    case 'details': {
      const [first, ...rest] = children(node);
      const summary = first?.type === markdownSchema.nodes.details_summary;
      const content = siblingBlocks(summary ? rest : children(node));
      return `<details${node.attrs.open ? ' open' : ''}>\n${summary ? `<summary>${inline(first)}</summary>\n` : ''}${content ? `${content}\n` : ''}</details>`;
    }
    case 'html_align': {
      const tag = ['center', 'div', 'p'].includes(node.attrs.tag) ? String(node.attrs.tag) : 'div';
      const align = ['left', 'center', 'right'].includes(node.attrs.align) ? String(node.attrs.align) : 'center';
      const opening = tag === 'center' ? '<center>' : `<${tag} align="${align}">`;
      return `${opening}\n${blocks(node)}\n</${tag}>`;
    }
    case 'front_matter': return String(node.attrs.raw);
    case 'raw_block': return node.textContent;
    default: throw new Error(`Cannot write Markdown block ${node.type.name}`);
  }
}

/** 导出单块序列化供 source-spans 局部复用未改源码段落。 */
export function serializeBlock(node: Node, previous?: Node, separator = '\n\n', first = false): string {
  return block(node, previous, separator, first);
}

/** Serialize an edited document. The kernel owns clean-source reuse and revision caching. */
export function serializeMarkdown(doc: Node): string {
  if (doc.type !== markdownSchema.nodes.doc) throw new Error('Expected the Markdown document root');
  const result = blocks(doc);
  if (result.includes('\r')) throw new Error('Markdown writer requires an LF document');
  return result;
}

export const writeMarkdown = serializeMarkdown;
