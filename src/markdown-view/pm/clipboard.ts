// pm/clipboard.ts —— 即时渲染的剪贴板仲裁（及其补充）。
// 读取通道（真实 WebView2 实测）：原生 paste 事件的 clipboardData——files（位图 → image/png）、
// text/html、text/plain 同步可读；异步剪贴板 API 在 WebView2 不可用（NotAllowedError / 挂起）。
// 因此壳层在 PM 面不接管 Ctrl+V，原生 paste 事件直接到这里统一仲裁：单手势至多一次插入。
// 外部 HTML 是另一信任边界：危险节点/属性整体剥离，未知标签解包为安全正文（不保留 raw）。
import type { Node as ProseMirrorNode, Schema } from 'prosemirror-model';
import { DOMParser as ProseMirrorDOMParser, Fragment, Slice } from 'prosemirror-model';
import { Plugin, type EditorState, type Transaction } from 'prosemirror-state';
import type { EditorView } from 'prosemirror-view';
import { markdownSchema as schema } from './schema';
import { parseMarkdownSafely } from './markdown-parser';
import { writeMarkdown } from './markdown-writer';
import { tableSliceToTsv } from './nodeviews/table';
import { isRemoteImageUrl } from '../local-image';
import { escapeHtml } from '../../common/escape';

export interface MarkdownClipboardOptions {
  /** 本地图片粘贴（位图 files）。返回 true 表示已处理（单次入稿，世代守卫由实现方负责）。 */
  onPasteImages?(files: File[], view: EditorView): boolean;
  /** 表格上下文里的 TSV 优先：返回 true 表示已按表格粘贴处理。 */
  onPasteTableText?(text: string, view: EditorView): boolean;
  /** 链接协议校验（缺省：http/https/mailto/相对/锚点）。 */
  validateUrl?(url: string): boolean;
  /** HTTP(S) 图片策略（与图片 NodeView 同口径）：为 false 时粘贴的远程图片节点整体剥离。回调形式跟随实时设置。 */
  allowRemoteImages?: boolean | (() => boolean);
}

/** 远程图片策略：缺省拒绝（与图片 NodeView 的缺省一致），只有显式 true 才加载。 */
function remoteImagesAllowed(options: SanitizeOptions | undefined): boolean {
  const policy = options?.allowRemoteImages;
  return typeof policy === 'function' ? policy() : policy === true;
}

/** 可保留的块级标签（其余未知块标签解包：保留子内容）。 */
const BLOCK_TAGS = new Set(['p', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'ul', 'ol', 'li', 'blockquote', 'pre', 'hr', 'div', 'section', 'article']);
/** 可保留的行内标签（其余未知行内标签解包为文本）。 */
const INLINE_TAGS = new Set(['br', 'strong', 'b', 'em', 'i', 'u', 's', 'strike', 'del', 'code', 'kbd', 'sub', 'sup', 'mark', 'a', 'span', 'img']);
/** 不保留、但按 HTML 默认是块级的标签：<dl>/<figure>/<address>…。解包时必须保住块边界——都换成行内容器的话，
 *  相邻块的文字会被 PM 拼成一行（<dl><dt>甲</dt><dd>乙</dd></dl> 粘出来是「甲乙」）。 */
const UNWRAPPED_BLOCK_TAGS = new Set([
  'address', 'aside', 'center', 'dd', 'details', 'dialog', 'dir', 'dl', 'dt', 'fieldset', 'figcaption', 'figure', 'footer',
  'header', 'hgroup', 'legend', 'main', 'menu', 'nav', 'search', 'summary',
]);
/** 连同内容整体丢弃（脚本/样式/框架/嵌入/表单控件/元信息）。 */
const DROP_TAGS = new Set(['script', 'style', 'iframe', 'object', 'embed', 'noscript', 'template', 'link', 'meta', 'title', 'head',
  'input', 'button', 'select', 'textarea', 'form', 'canvas', 'svg', 'math', 'video', 'audio', 'source', 'map', 'area', 'frame', 'frameset', 'applet']);
/** 各标签允许保留的属性白名单（逐项，不接受整段 style/class/id/data-*）。 */
const ATTRIBUTES: Record<string, readonly string[]> = {
  a: ['href', 'title'],
  img: ['src', 'alt', 'title', 'width', 'height'],
  ol: ['start'],
  li: ['value'],
  // 表格单元格不接受 colspan/rowspan：Markdown 表格是矩形的，跨格会让 writer 无法写盘（结构由 PM fixTables 规整）
};

/** 链接/图片地址协议白名单（危险协议在粘贴边界整体剥离）。 */
export function safeClipboardUrl(raw: string | null | undefined, kind: 'link' | 'image'): string | null {
  if (!raw) return null;
  const url = raw.trim();
  if (!url) return null;
  if (/^(?:javascript|vbscript|livescript|mocha|data:text\/|file:|blob:|about:|chrome:|resource:|ms-|shell:)/i.test(url.replace(/\s/g, '').split('').filter(ch => ch.charCodeAt(0) >= 32).join(''))) return null;
  if (/^data:/i.test(url)) {
    return kind === 'image' && /^data:image\/(?:png|jpe?g|gif|webp|bmp);base64,[a-z0-9+/=\s]+$/i.test(url) ? url : null;
  }
  if (/^(?:https?:|mailto:)/i.test(url) || !/^[a-z][a-z0-9+.-]*:/i.test(url) || url.startsWith('#')) return url;
  return null;
}

const isUrlText = (text: string): boolean => /^(?:https?:\/\/|mailto:)\S+$/i.test(text) && !/\s/.test(text);

/** 表格结构标签：保留（Markdown 表格 = 矩形，表头为第一行）；colgroup/col 丢弃，caption 降为普通块。 */
const TABLE_TAGS = new Set(['table', 'thead', 'tbody', 'tfoot', 'tr', 'td', 'th']);

/** 净化选项。`doc` 仅为兼容旧调用保留（结果树一律在惰性文档里构建，见 sanitizePastedHtml）。 */
export interface SanitizeOptions {
  allowRemoteImages?: boolean | (() => boolean);
}

/** 单个元素 → 净化后的新元素；返回 null 表示整体丢弃（危险节点 / 无安全地址的图片）。 */
function cleanElement(element: HTMLElement, doc: Document, options: SanitizeOptions | undefined): HTMLElement | null {
  const tag = element.tagName.toLowerCase();
  if (DROP_TAGS.has(tag) || tag === 'colgroup' || tag === 'col') return null;
  if (tag === 'caption') return doc.createElement('div');
  const known = BLOCK_TAGS.has(tag) || INLINE_TAGS.has(tag) || TABLE_TAGS.has(tag);
  if (!known) {
    // 未知标签解包为安全正文。默认块级的标签解包成块：只含行内内容（文字、图片、行内标签）的成段落，
    // 含块级子元素的保留为块容器（子块各成其段）；其余未知标签按行内解包
    if (!UNWRAPPED_BLOCK_TAGS.has(tag)) return doc.createElement('span');
    const blocks = [...element.children].some(child => {
      const name = child.tagName.toLowerCase();
      return BLOCK_TAGS.has(name) || UNWRAPPED_BLOCK_TAGS.has(name) || TABLE_TAGS.has(name) || name === 'caption';
    });
    return doc.createElement(blocks ? 'div' : 'p');
  }
  // <kbd> 原样保留：它有自己的 keyboard 标记（不是行内代码），粘贴进来后写回仍是 <kbd>
  const name = tag === 'b' ? 'strong' : tag === 'i' ? 'em' : tag === 'strike' ? 's' : tag;
  const clean = doc.createElement(name);
  for (const attribute of ATTRIBUTES[tag] ?? []) {
    const value = element.getAttribute(attribute);
    if (value === null) continue;
    if (attribute === 'href') {
      const safe = safeClipboardUrl(value, 'link');
      if (safe) clean.setAttribute('href', safe);
    } else if (attribute === 'src') {
      // 远程图片被设置关闭：节点整体剥离（先于任何 img 节点创建判定，但创建本身发生在惰性文档里）。
      // 判定含协议相对 / 反斜杠 / 夹换行等浏览器会解析成网络地址的写法，见 isRemoteImageUrl
      if (!remoteImagesAllowed(options) && isRemoteImageUrl(value)) return null;
      const safe = safeClipboardUrl(value, 'image');
      if (!safe) return null; // 无安全地址的图片整体丢弃（不以空图占位）
      clean.setAttribute('src', safe);
    } else if (attribute === 'alt' || attribute === 'title') {
      clean.setAttribute(attribute, value);
    } else if (/^\d{1,4}$/.test(value)) {
      clean.setAttribute(attribute, value); // width/height/start/value：仅 ≤4 位纯数字（受限尺寸）
    }
  }
  return clean;
}

/**
 * 外部 HTML → 安全 DOM：白名单重建（不信任任何原始属性/脚本能力）。
 * 危险节点连同内容丢弃；未知标签解包；属性逐项保留；地址经协议白名单。
 *
 * 零外网预取：解析与净化用的每一个节点都建在 DOMParser 产出的惰性文档里（不关联活动浏览上下文，
 * 带 src 的 img 不会被预取），活动 `document` 上零元素创建；返回的净化树也留在惰性文档，
 * ProseMirror 的 DOMParser 只读 DOM 结构，不要求与编辑器同文档。
 */
export function sanitizePastedHtml(html: string, options: SanitizeOptions | Document = {}): HTMLElement {
  const settings: SanitizeOptions | undefined = options instanceof Document ? undefined : options;
  const parsed = new DOMParser().parseFromString(html, 'text/html');
  const target = parsed.createElement('div');
  const copy = (source: Node, into: Node): void => {
    source.childNodes.forEach(child => {
      if (child.nodeType === Node.TEXT_NODE) {
        into.appendChild(parsed.createTextNode(child.textContent ?? ''));
        return;
      }
      if (child.nodeType !== Node.ELEMENT_NODE) return; // 注释、处理指令等丢弃
      const clean = cleanElement(child as HTMLElement, parsed, settings);
      if (!clean) return;
      copy(child, clean);
      into.appendChild(clean);
    });
  };
  copy(parsed.body, target);
  return target;
}

/** 把净化后的 HTML 解析为当前 schema 的 Slice（不合法的结构由 schema 规整）。 */
export function sliceFromHtml(html: string, options: SanitizeOptions & { schema?: Schema<string, string>; doc?: Document } = {}): Slice {
  const parser = ProseMirrorDOMParser.fromSchema(options.schema ?? schema);
  return parser.parseSlice(sanitizePastedHtml(html, options), { preserveWhitespace: true });
}

/** 顶层内容规整：零散的行内节点各自包成段落，保证块级插入时结构合法。 */
function topLevelBlocks(content: Fragment): Fragment {
  if (!content.content.some(node => node.isInline)) return content;
  const nodes: ProseMirrorNode[] = [];
  let inline: ProseMirrorNode[] = [];
  const flush = (): void => {
    if (inline.length) nodes.push(schema.nodes.paragraph.create(null, inline));
    inline = [];
  };
  content.forEach(node => {
    if (node.isInline) inline.push(node);
    else {
      flush();
      nodes.push(node);
    }
  });
  flush();
  return Fragment.fromArray(nodes);
}

// ── Markdown 源码的识别、粘贴与多格式复制 ──

/** 成对的行内定界符（**粗体**、~~删除线~~、==高亮==）：定界符两侧必须落在词边界上，算式里的星号（2**3**4）不算 Markdown。 */
const INLINE_PAIR = /(?:^|[\s([{>-])(?:\*\*[^*\s][^\n*]*?\*\*|~~[^~\s][^\n~]*?~~|==[^=\s][^\n=]*?==)(?=$|[\s.,:;!?)\]}])/;
/** 链接与图片的字面语法：[文字](地址)、![替代文字](地址)。 */
const LINK_LIKE = /!?\[[^\]\n]*\]\((?:<[^>\n]*>|[^)\s]+)(?:\s+"[^"\n]*")?\)/;
/** 行内与块级公式：右侧的 $ 后面不能紧跟数字（「$5 和 $10」是价格，不是公式）。 */
const MATH_LIKE = /\$\$[\s\S]+?\$\$|\$[^\s$][^$\n]*?\$(?!\d)/;

/**
 * 纯文本里是否带有明确的 Markdown 结构：ATX 标题、围栏代码块、引用 / 提示块、有序 / 无序 / 任务列表、
 * GFM 管道表、公式、链接 / 图片、成对的粗体 / 删除线 / 高亮。普通的多段纯文本不会被误判。
 */
export function looksLikeMarkdown(plainText: string): boolean {
  const text = plainText.replace(/\r\n?/g, '\n');
  if (!text.trim()) return false;
  if (/^ {0,3}(?:#{1,6}[ \t]+\S|```|~~~)/m.test(text)) return true;
  if (/^ {0,3}>/m.test(text)) return true;
  if (/^ {0,3}(?:[-*+][ \t]+(?:\[[ xX]\][ \t]+)?\S|\d{1,9}[.)][ \t]+\S)/m.test(text)) return true;
  if (/^[ \t]*\|.*\|[ \t]*\n[ \t]*\|?[ \t]*:?-{3,}/m.test(text)) return true;
  return MATH_LIKE.test(text) || LINK_LIKE.test(text) || INLINE_PAIR.test(text);
}

/** 把 Markdown 源码解析成可直接插入当前文档的切片；解析失败返回 null。 */
export function sliceFromMarkdown(markdown: string): Slice | null {
  const parsed = parseMarkdownSafely(markdown);
  if (!parsed.ok) return null;
  const content = topLevelBlocks(parsed.doc.content);
  return content.size ? new Slice(content, 0, 0) : null;
}

/** 解析结果是否真的带来了结构（标记、非文本节点或多个块）；与原文字面无差别时按普通文本粘贴即可。 */
function richerThanPlain(content: Fragment): boolean {
  if (content.childCount !== 1) return true;
  let richer = false;
  content.descendants(node => {
    if (!node.isText || node.marks.length) richer = true;
    return !richer;
  });
  return richer;
}

/** 事务标记：与键盘粘贴同一口径（撤销分组、粘贴截断提示等都按它识别）。 */
function pasteTransaction(view: EditorView, tr: Transaction): void {
  view.dispatch(tr.scrollIntoView().setMeta('paste', true).setMeta('uiEvent', 'paste'));
}

/**
 * 智能粘贴：纯文本是 Markdown 源码时解析成结构化内容落稿（一步插入、一步撤销），而不是把 `#`、`**` 当字面字符。
 * 只有一段行内内容（如 `**加粗**`）时并入光标所在段落，不另起段落；带块级结构时按块边界插入。
 * 返回 false 表示没有结构可转换，交给普通文本粘贴。
 */
function pasteMarkdownSource(view: EditorView, text: string): boolean {
  const slice = sliceFromMarkdown(text);
  if (!slice || !richerThanPlain(slice.content)) return false;
  const only = slice.content.childCount === 1 ? slice.content.firstChild : null;
  if (only?.type === schema.nodes.paragraph) {
    pasteTransaction(view, view.state.tr.replaceSelection(new Slice(only.content, 0, 0)));
    return true;
  }
  insertRichSlice(view, slice);
  return true;
}

/** 多行纯文本按块落稿（与编辑器的默认纯文本粘贴一致）：各行成段，首尾两行并入光标前后的文字。 */
function pastePlainText(view: EditorView, text: string): boolean {
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  const marks = view.state.selection.$from.marks();
  if (lines.length === 1) {
    pasteTransaction(view, view.state.tr.insertText(text));
    return true;
  }
  const paragraphs = Fragment.fromArray(lines.map(line => schema.nodes.paragraph.create(null, line ? schema.text(line, marks) : null)));
  pasteTransaction(view, view.state.tr.replaceSelection(new Slice(paragraphs, 1, 1)));
  return true;
}

/**
 * 右键菜单触发的粘贴（「粘贴」「粘贴为纯文本」）：菜单只拿得到剪贴板的纯文本，落稿口径与粘贴事件一致——
 * 格内多行文本留在当前格（硬换行分隔），纯文本模式原样插入，普通模式先试 Markdown 智能识别。
 */
export function pasteClipboardText(view: EditorView, text: string, plainOnly = false): boolean {
  if (!view.editable || !text) return false;
  // 格内不走 Markdown 智能识别：标题 / 列表 / 引用 / 代码块这类块级切片落进单元格后，整张表无法写回
  // （保存报错，直到撤销）。与键盘粘贴同口径：格内一律按文本落稿。
  if (insideTableCell(view.state)) {
    return /[\r\n]/.test(text) ? pasteTextLinesInCell(view, text) : pastePlainText(view, text);
  }
  if (!plainOnly && looksLikeMarkdown(text) && pasteMarkdownSource(view, text)) return true;
  return pastePlainText(view, text);
}

const TEXT_ALIGN = /^(?:left|center|right)$/;
const COLOR_VALUE = /^#[0-9a-f]{3,8}$/i;

const attribute = (name: string, value: unknown): string => ` ${name}="${escapeHtml(String(value ?? ''))}"`;

/** 行内标记的起始标签；不安全的地址或颜色使整个标记作废（返回 null），文字本身保留。 */
function markOpen(mark: ProseMirrorNode['marks'][number]): string | null {
  switch (mark.type.name) {
    case 'strong': return '<strong>';
    case 'em': return '<em>';
    case 'strikethrough': return '<del>';
    case 'code': return '<code>';
    case 'keyboard': return '<kbd>';
    case 'highlight': return '<mark>';
    case 'superscript': return '<sup>';
    case 'subscript': return '<sub>';
    case 'underline': return '<u>';
    case 'link': {
      const href = safeClipboardUrl(String(mark.attrs.href ?? ''), 'link');
      if (!href) return null;
      return `<a href="${escapeHtml(href)}"${mark.attrs.title ? attribute('title', mark.attrs.title) : ''}>`;
    }
    case 'text_color':
      return COLOR_VALUE.test(String(mark.attrs.color ?? '')) ? `<span style="color:${mark.attrs.color}">` : null;
    default: return null;
  }
}

const MARK_CLOSE: Readonly<Record<string, string>> = {
  strong: '</strong>', em: '</em>', strikethrough: '</del>', code: '</code>', keyboard: '</kbd>',
  highlight: '</mark>', superscript: '</sup>', subscript: '</sub>', underline: '</u>', link: '</a>', text_color: '</span>',
};

function wrapMarks(html: string, marks: readonly ProseMirrorNode['marks'][number][]): string {
  const pairs: Array<[string, string]> = [];
  for (const mark of marks) {
    const open = markOpen(mark);
    // 不安全的标记整体作废：起始标签与结束标签成对丢弃，文字保留。
    if (open) pairs.push([open, MARK_CLOSE[mark.type.name] ?? '']);
  }
  let out = html;
  for (let i = pairs.length - 1; i >= 0; i--) out = pairs[i][0] + out + pairs[i][1];
  return out;
}

/**
 * 文档片段 → 安全 HTML（「复制为 HTML」）。逐节点、逐属性地按白名单生成：只输出下表里的语义标签，
 * 属性只有地址、替代文字、对齐与文字颜色，且都经过校验；文字全部转义，不透传文档里的任何原始标记。
 * 公式与图表以源码形式给出（HTML 邮件与办公软件普遍不渲染它们），目录与元信息块不属于正文内容，不输出。
 */
export function serializeFragmentToSafeHtml(fragment: Fragment, _schema: Schema): string {
  const out: string[] = [];
  const render = (node: ProseMirrorNode): void => {
    if (node.isText) {
      out.push(wrapMarks(escapeHtml(node.text ?? ''), node.marks));
      return;
    }
    const attrs = node.attrs as Record<string, unknown>;
    const children = (): void => node.forEach(child => { render(child); });
    const block = (tag: string, attributes = '', inner?: [string, string]): void => {
      out.push(`<${tag}${attributes}>`);
      if (inner) out.push(`<${inner[0]}${inner[1]}>`);
      children();
      if (inner) out.push(`</${inner[0]}>`);
      out.push(`</${tag}>`);
    };
    const textAlign = typeof attrs.align === 'string' && TEXT_ALIGN.test(attrs.align) ? attribute('style', `text-align:${attrs.align}`) : '';
    switch (node.type.name) {
      case 'paragraph': block('p'); return;
      case 'heading': block(`h${Math.min(6, Math.max(1, Number(attrs.level) || 1))}`); return;
      case 'blockquote': block('blockquote'); return;
      case 'callout': {
        const title = String(attrs.title ?? '').trim();
        out.push(`<blockquote${attribute('data-callout', String(attrs.type ?? 'note').toLowerCase())}>`);
        if (title) out.push(`<p><strong>${escapeHtml(title)}</strong></p>`);
        children();
        out.push('</blockquote>');
        return;
      }
      case 'bullet_list': block('ul'); return;
      case 'ordered_list': block('ol', Number(attrs.order) > 1 ? attribute('start', attrs.order) : ''); return;
      case 'list_item': block('li'); return;
      case 'task_item': block('li', ` data-task="${attrs.checked ? 'checked' : 'unchecked'}"`); return;
      case 'code_block': block('pre', '', ['code', attrs.lang ? attribute('class', `language-${String(attrs.lang)}`) : '']); return;
      case 'horizontal_rule': out.push('<hr>'); return;
      case 'math_block': out.push(`<pre class="md-math"><code>${escapeHtml(String(attrs.source ?? ''))}</code></pre>`); return;
      case 'math_inline': out.push(`<code class="md-math">${escapeHtml(String(attrs.source ?? ''))}</code>`); return;
      case 'mermaid_block': out.push(`<pre class="md-mermaid"><code>${escapeHtml(String(attrs.source ?? ''))}</code></pre>`); return;
      case 'image': {
        const src = safeClipboardUrl(String(attrs.src ?? ''), 'image');
        if (!src) { out.push(escapeHtml(String(attrs.alt ?? ''))); return; }
        const size = (name: 'width' | 'height'): string => /^\d{1,5}$/.test(String(attrs[name] ?? '')) ? attribute(name, attrs[name]) : '';
        out.push(`<img src="${escapeHtml(src)}"${attribute('alt', attrs.alt)}${attrs.title ? attribute('title', attrs.title) : ''}${size('width')}${size('height')}>`);
        return;
      }
      case 'hard_break': out.push('<br>'); return;
      case 'footnote_ref': out.push(`<sup>${escapeHtml(String(attrs.label ?? ''))}</sup>`); return;
      case 'footnote_def':
        out.push('<section class="md-footnote">', `<p><sup>${escapeHtml(String(attrs.label ?? ''))}</sup></p>`);
        children();
        out.push('</section>');
        return;
      case 'details': block('details', attrs.open ? ' open' : ''); return;
      case 'details_summary': block('summary'); return;
      case 'html_align': block('div', textAlign); return;
      case 'table': block('table'); return;
      case 'table_row': block('tr'); return;
      case 'table_header': block('th', textAlign); return;
      case 'table_cell': block('td', textAlign); return;
      case 'raw_block': out.push(`<pre class="md-raw">${escapeHtml(node.textContent)}</pre>`); return;
      case 'raw_inline': out.push(`<code>${escapeHtml(node.textContent)}</code>`); return;
      case 'toc': case 'front_matter': return;
      default:
        // 没有可对应安全标签的节点：行内的按文字给出，块级的给一个中性的容器，不丢内容。
        if (node.isInline) out.push(escapeHtml(node.textContent));
        else block('div');
    }
  };
  fragment.forEach(node => { render(node); });
  return out.join('');
}

/** 选区的 Markdown 源码（「复制为 Markdown」）：选区内容按写入器的口径序列化，行内格式原样保留。 */
export function selectionMarkdown(view: EditorView): string {
  const { from, to } = view.state.selection;
  if (from === to) return '';
  const content = topLevelBlocks(view.state.selection.content().content);
  try {
    return writeMarkdown(schema.nodes.doc.create(null, content));
  } catch {
    return view.state.doc.textBetween(from, to, '\n\n', leafText);
  }
}

/** 原子节点的可读文字（纯文本口径）：图片取替代文字，公式取源码，硬换行成行。 */
function leafText(leaf: ProseMirrorNode): string {
  if (leaf.type === schema.nodes.hard_break) return '\n';
  if (leaf.type === schema.nodes.image) return String(leaf.attrs.alt ?? '');
  return String(leaf.attrs.source ?? leaf.textContent ?? '');
}

/** 选区的纯文本（「复制为纯文本」）：不带任何 Markdown 定界符，块之间空一行；若选区覆盖到带自定义标题的提示块，连同标题一并带出。 */
export function selectionPlainText(view: EditorView): string {
  const doc = view.state.doc;
  return view.state.selection.ranges
    .map(range => {
      const from = range.$from.pos, to = range.$to.pos;
      if (from === to) return '';
      const titles: Array<{ pos: number; title: string }> = [];
      doc.nodesBetween(from, to, (node, pos) => {
        if (node.type === schema.nodes.callout && pos >= from) {
          const title = String(node.attrs.title ?? '').trim();
          if (title) titles.push({ pos, title });
        }
        return true;
      });
      if (!titles.length) return doc.textBetween(from, to, '\n\n', leafText);
      const chunks: string[] = [];
      let cursor = from;
      for (const entry of titles) {
        if (entry.pos > cursor) {
          const before = doc.textBetween(cursor, entry.pos, '\n\n', leafText);
          if (before) chunks.push(before);
        }
        chunks.push(entry.title);
        cursor = entry.pos;
      }
      const tail = doc.textBetween(cursor, to, '\n\n', leafText);
      if (tail) chunks.push(tail);
      return chunks.join('\n\n');
    })
    .join('\n\n');
}

/** 选区的安全 HTML（「复制为 HTML」）。 */
export function selectionHtml(view: EditorView): string {
  const { from, to } = view.state.selection;
  return from === to ? '' : serializeFragmentToSafeHtml(topLevelBlocks(view.state.selection.content().content), schema);
}

/**
 * 把净化后的富文本切片插入文档（单事务）。
 * 行内切片：并入当前文本块（PM 默认语义）。
 * 块级切片：按块边界插入——PM 的 parseSlice 会把首个文本块「开放」，直接 replaceSelection 会把粘贴进来的
 * 标题并入当前段落变成普通文本（丢结构）；这里空段落整体替换、段首/段尾贴边插入、段中先拆分再插入。
 */
function insertRichSlice(view: EditorView, slice: Slice): void {
  const { selection } = view.state;
  const tr = view.state.tr;
  const content = topLevelBlocks(slice.content);
  const closed = new Slice(content, 0, 0);
  if (!selection.empty) tr.deleteSelection();
  const $pos = tr.doc.resolve(tr.mapping.map(selection.from));
  const parent = $pos.parent;
  if (!parent.isTextblock) {
    tr.replace($pos.pos, $pos.pos, closed);
  } else if (parent.content.size === 0) {
    // 空段落/空标题：整体替换，不留空行（空标题被粘贴内容替换符合「在空行粘贴」的直觉）
    tr.replaceWith($pos.before(), $pos.after(), content);
  } else if ($pos.parentOffset === 0) {
    tr.replace($pos.before(), $pos.before(), closed);
  } else if ($pos.parentOffset === parent.content.size) {
    tr.replace($pos.after(), $pos.after(), closed);
  } else {
    tr.split($pos.pos);
    // 拆分点默认映射到后半段内容起点（段落内部）；取 assoc=-1 落到前半段末尾 = 块边界，块级切片才不会被塞进段落
    const boundary = tr.mapping.map($pos.pos, -1);
    tr.replace(boundary, boundary, closed);
  }
  view.dispatch(tr.scrollIntoView().setMeta('paste', true).setMeta('uiEvent', 'paste'));
}

/** 选中文本 + 单个 URL → 成链（单事务，可一步撤销）。 */
function linkSelectionFromUrl(view: EditorView, url: string, validate: (url: string) => boolean): Transaction | null {
  const { selection } = view.state;
  if (selection.empty || !validate(url)) return null;
  const mark = schema.marks.link.create({ href: url, title: null });
  return view.state.tr.addMark(selection.from, selection.to, mark).setMeta('paste', true).setMeta('uiEvent', 'paste');
}

function insideTableCell(state: EditorState): boolean {
  for (let depth = state.selection.$from.depth; depth > 0; depth--) {
    const name = state.selection.$from.node(depth).type.name;
    if (name === 'table_cell' || name === 'table_header') return true;
  }
  return false;
}

/** 把多块内容压成单元格可容纳的单段落行内内容：块之间以硬换行分隔，块级容器（列表/引用）取其文字。 */
function flattenToInline(content: Fragment): Fragment {
  const inline: ProseMirrorNode[] = [];
  const pushInline = (node: ProseMirrorNode): void => {
    if (node.isInline) inline.push(node);
    else if (node.isTextblock) node.forEach(pushInline);
    else if (node.isBlock) node.forEach(child => { pushInline(child); });
  };
  let first = true;
  content.forEach(block => {
    if (!first) inline.push(schema.nodes.hard_break.create());
    first = false;
    pushInline(block);
  });
  return Fragment.fromArray(inline.filter(node => !node.isText || node.text));
}

/** 表格单元格内粘贴富文本：表格 → 并入当前表（TSV 路径）；其余多块内容 → 压成单段落（writer 只能写单段落格）。 */
function pasteHtmlInsideCell(view: EditorView, slice: Slice, options: MarkdownClipboardOptions): boolean {
  const tsv = tableSliceToTsv(slice);
  if (tsv && options.onPasteTableText?.(tsv, view)) return true;
  const inline = flattenToInline(slice.content);
  if (!inline.size) return false;
  view.dispatch(view.state.tr.replaceSelection(new Slice(inline, 0, 0)).scrollIntoView().setMeta('paste', true).setMeta('uiEvent', 'paste'));
  return true;
}

/**
 * 表格单元格内粘贴多行纯文本：单元格只能容纳单段落（writer 只能写单段落格），而 PM 默认会把它拆成多个段落——
 * 文档从此写不了盘。与富文本多块内容同口径：留在当前格，各非空行以硬换行分隔，不碰其它单元格。
 */
function pasteTextLinesInCell(view: EditorView, text: string): boolean {
  // 连续换行（含首尾）只是分隔：空行不产生内容；行内文字沿用插入点的标记（与 PM 默认纯文本粘贴一致）
  const lines = text.split(/(?:\r\n?|\n)+/).filter(line => line.length);
  if (!lines.length) return false;
  const marks = view.state.selection.$from.marks();
  const inline: ProseMirrorNode[] = [];
  lines.forEach((line, index) => {
    if (index) inline.push(schema.nodes.hard_break.create());
    inline.push(schema.text(line, marks));
  });
  view.dispatch(view.state.tr.replaceSelection(new Slice(Fragment.fromArray(inline), 0, 0)).scrollIntoView().setMeta('paste', true).setMeta('uiEvent', 'paste'));
  return true;
}

/**
 * 粘贴仲裁（单一入口）。返回 true = 已处理为恰好一次插入；false = 交给 PM 默认（纯文本）。
 * 顺序：位图 files → Ctrl+Shift+V 纯文本 → 选中文本贴 URL 成链 → 表格上下文 TSV → 富文本 HTML
 *       → Markdown 源码智能解析（普通块内）→ 默认。
 */
/** 粘贴事件的最小形状：lib.dom 的 ClipboardEvent 只继承 Event，shiftKey 是浏览器实现的历史扩展（Ctrl+Shift+V）。 */
export interface PasteEventLike { clipboardData: DataTransfer | null; shiftKey?: boolean }

export function handleMarkdownPaste(view: EditorView, event: PasteEventLike, options: MarkdownClipboardOptions = {}): boolean {
  if (!view.editable) return false; // 只读：PM 不会派发 paste；程序化路径另由中央事务过滤拒绝
  const data = event.clipboardData;
  if (!data) return false;
  const validate = options.validateUrl ?? ((url: string) => safeClipboardUrl(url, 'link') !== null);

  const images = [...data.files].filter(file => file.type.startsWith('image/'));
  if (images.length) return options.onPasteImages?.(images, view) ?? false;

  const inCell = insideTableCell(view.state);
  if (event.shiftKey) {
    // Ctrl+Shift+V：纯文本，交给 PM 默认。格内的多行文本例外：PM 默认会拆成多段落，单元格写不了盘
    const plain = data.getData('text/plain') ?? '';
    if (inCell && /[\r\n]/.test(plain)) return pasteTextLinesInCell(view, plain);
    return false;
  }

  const text = data.getData('text/plain') ?? '';
  if (text && isUrlText(text) && validate(text.trim())) {
    const transaction = linkSelectionFromUrl(view, text.trim(), validate);
    if (transaction) {
      view.dispatch(transaction);
      return true;
    }
  }

  const html = data.getData('text/html') ?? '';
  // 格内只有制表符才是「表格数据」的证据（Excel 等的多列复制）。A newline in an HTML clipboard's plain-text
  // fallback is a paragraph break, not evidence of TSV；剪贴板只有纯文本时，换行同样不是——记事本 / 终端里复制的
  // 多行文字若按网格处理，会从当前格起向下覆盖同列的其它单元格。单列的表格复制带 text/html，走下面的表格切片。
  if (inCell && /\t/.test(text) && options.onPasteTableText?.(text, view)) return true;
  if (html) {
    const slice = sliceFromHtml(html, { allowRemoteImages: options.allowRemoteImages });
    if (slice.content.size > 0) {
      if (inCell) return pasteHtmlInsideCell(view, slice, options);
      if (slice.content.content.every(node => node.isInline)) {
        view.dispatch(view.state.tr.replaceSelection(slice).scrollIntoView().setMeta('paste', true).setMeta('uiEvent', 'paste'));
      } else insertRichSlice(view, slice);
      return true;
    }
  }
  if (inCell) return /[\r\n]/.test(text) ? pasteTextLinesInCell(view, text) : false;
  // 纯文本是 Markdown 源码（从别处复制的标题、列表、表格、加粗…）：解析成结构化内容落稿，而不是留下一堆定界符。
  // Shift+Paste 已在前面分流为原样纯文本，走不到这里。
  if (text && looksLikeMarkdown(text) && pasteMarkdownSource(view, text)) return true;
  return false;
}

export function markdownClipboardPlugin(options: MarkdownClipboardOptions = {}): Plugin {
  return new Plugin({
    props: {
      handlePaste(view, event) {
        return handleMarkdownPaste(view, event, options);
      },
    },
  });
}
