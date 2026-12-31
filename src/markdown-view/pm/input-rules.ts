import { chainCommands, exitCode, liftEmptyBlock, newlineInCode, setBlockType, splitBlock, toggleMark } from 'prosemirror-commands';
import { closeHistory } from 'prosemirror-history';
import { InputRule, inputRules, undoInputRule } from 'prosemirror-inputrules';
import { keydownHandler } from 'prosemirror-keymap';
import { Fragment, type MarkType, type Node as PMNode, type NodeType, type Attrs } from 'prosemirror-model';
import { liftListItem, sinkListItem, splitListItem } from 'prosemirror-schema-list';
import { NodeSelection, Plugin, PluginKey, TextSelection, type Command, type EditorState, type Transaction } from 'prosemirror-state';
import { canJoin, findWrapping } from 'prosemirror-transform';
import type { EditorView } from 'prosemirror-view';
import { markdownSchema as schema } from './schema';
import { createMarkdownTokenParser } from './markdown-parser';
import { codeBlockPlugin, exitCodeBlockBelow, type CodeNodeViewOptions } from './nodeviews/code';
import { canonicalCodeLanguage } from './nodeviews/code-language-catalog';
import { markdownClipboardPlugin, type MarkdownClipboardOptions } from './clipboard';
import { markdownTablePlugins, pasteTsvIntoTable, tableEditingPlugin, tableRowStripePlugin } from './nodeviews/table';
import { renderNodeViewPlugin } from './nodeviews/render';
import { imageNodeViewPlugin, type ImageNodeViewOptions } from './nodeviews/image';
import { createCalloutNodeView } from './nodeviews/callout';
import { createDetailsNodeView } from './nodeviews/details';
import { createFrontMatterNodeView } from './nodeviews/front-matter';
import { createTaskItemNodeView } from './nodeviews/task';
import { createTocNodeView } from './nodeviews/toc';
import { firstLabeledNode, forgetStructureNodes, notifyStructureDocument, notifyStructureEditable, revealNodeAt } from './nodeviews/structure';
import { writingModesPlugin } from './writing-modes';
import { inlineRevealPlugin } from './inline-reveal';
import { fenceSuggestPlugin } from './fence-suggest';
import { isReconfiguring } from './reconfigure-guard';

const { nodes, marks } = schema;
const listItems = [nodes.list_item, nodes.task_item];
const outsideCode = { inCodeMark: false } as const;

export interface MarkdownInputOptions {
  /** Return false to let the next handler try the shortcut. */
  onToggleSource?: (view: EditorView) => boolean | undefined;
  onEditLink?: (view: EditorView) => boolean | undefined;
  /** 剪贴板仲裁（pm/clipboard.ts）：图片入稿 / 表格 TSV / 链接校验。 */
  clipboard?: MarkdownClipboardOptions;
  /** 图片 NodeView 与实时远程图策略。 */
  images?: ImageNodeViewOptions;
  /** 代码块 NodeView（子编辑器加载失败的上报等）。 */
  code?: CodeNodeViewOptions;
}

function replaceBlock(tr: Transaction, pos: number, replacement: PMNode | PMNode[], caret: number) {
  const $pos = tr.doc.resolve(pos);
  const original = $pos.nodeAfter;
  if (!original) return null;
  const content = Fragment.from(replacement);
  if (!$pos.parent.canReplace($pos.index(), $pos.index() + 1, content)) return null;
  tr.replaceWith(pos, pos + original.nodeSize, content);
  return tr.setSelection(TextSelection.create(tr.doc, caret));
}

function paragraphRule(pattern: RegExp, handler: (tr: Transaction, match: RegExpMatchArray, start: number) => Transaction | null) {
  return new InputRule(pattern, (state, match, start, end) => {
    const $start = state.doc.resolve(start);
    // 表格单元格必须保持单段落（writer 只能序列化单段落单元格）：块级规则在格内不触发
    if (inTable($start)) return null;
    if ($start.parent.type !== nodes.paragraph || $start.parentOffset !== 0 || !$start.sameParent(state.doc.resolve(end))) return null;
    return handler(state.tr.delete(start, end), match, start);
  }, outsideCode);
}

function wrapParagraph(tr: Transaction, start: number, type: NodeType, attrs?: Attrs) {
  const $start = tr.doc.resolve(start);
  const range = $start.blockRange();
  const wrapping = range && findWrapping(range, type, attrs);
  if (!range || !wrapping) return null;
  tr.wrap(range, wrapping);
  tr.setSelection(TextSelection.create(tr.doc, tr.mapping.map(start)));
  const boundary = tr.doc.resolve(range.start);
  const before = boundary.nodeBefore;
  if (before?.type === type && canJoin(tr.doc, boundary.pos) &&
      (type === nodes.ordered_list
        ? before.attrs.order + before.childCount === attrs?.order && before.attrs.markup === attrs?.markup
        : type !== nodes.bullet_list || before.attrs.markup === attrs?.markup)) {
    tr.join(boundary.pos);
  }
  return tr;
}

function taskItem(tr: Transaction, start: number, checked: boolean, fullMarker: boolean) {
  const $start = tr.doc.resolve(start);
  if ($start.depth >= 3 && $start.node(-1).type === nodes.list_item &&
      $start.index(-1) === 0 && $start.node(-2).type === nodes.bullet_list && $start.node(-2).attrs.markup === '-') {
    const itemPos = $start.before(-1);
    tr.setNodeMarkup(itemPos, nodes.task_item, { checked });
    return tr.setSelection(TextSelection.create(tr.doc, start));
  }
  if (!fullMarker) return null;
  const pos = $start.before();
  const item = nodes.task_item.create({ checked }, $start.parent);
  return replaceBlock(tr, pos, nodes.bullet_list.create(null, item), pos + 3);
}

function insideCode(state: EditorState, from: number, to: number): boolean {
  if (state.storedMarks?.some(mark => mark.type.spec.code)) return true;
  const $from = state.doc.resolve(from);
  if ($from.marks().some(mark => mark.type.spec.code)) return true;
  let code = false;
  state.doc.nodesBetween(from, to, node => {
    if (node.type.spec.code || node.marks.some(mark => mark.type.spec.code)) code = true;
  });
  return code;
}

function inlineRule(marker: string, mark?: MarkType, wordBoundary = false) {
  const escaped = marker.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const char = escaped[0] === '\\' ? escaped.slice(0, 2) : escaped[0];
  // A single delimiter must not match the suffix of a double delimiter.
  // Keep the grammar local to one uninterrupted text run.
  // 下划线系的定界符不能紧跟在字母、数字或它自己之后（CommonMark：词内不构成强调）——否则 file_name_ 这类
  // 标识符在输入途中就会被改成斜体。星号没有这个限制。
  const opening = wordBoundary ? `(?<![\\p{L}\\p{N}${char}])` : `(?<!${char})`;
  // 必须带 u 标志：没有它 \p{L} 只是字面量 p，上面的回溯条件形同虚设
  const pattern = new RegExp(`${opening}${escaped}([^${char}\ufffc\n]+)${escaped}$`, 'u');
  return new InputRule(pattern, (state, match, start, end, typed) => {
    const $start = state.doc.resolve(start);
    if (!$start.parent.isTextblock || !$start.sameParent(state.doc.resolve(end)) ||
        (mark && !$start.parent.type.allowsMarkType(mark)) || insideCode(state, start, end)) return null;
    const prefix = $start.parent.textBetween(Math.max(0, $start.parentOffset - 500), $start.parentOffset, '', '\ufffc');
    const body = match[1];
    const escapedEnd = (value: string) => ((value.match(/\\+$/)?.[0].length ?? 0) % 2) !== 0;
    if (escapedEnd(prefix) || escapedEnd(body) || !body.trim() ||
        (mark !== marks.code && body.trim() !== body)) return null;

    const tr = state.tr;
    if (!mark) {
      if (!$start.parent.type.contentMatch.matchType(nodes.math_inline)) return null;
      tr.replaceWith(start, end, nodes.math_inline.create({ source: body }));
      return tr.setSelection(TextSelection.create(tr.doc, start + 1));
    }

    if (typed) tr.insertText(typed, start + match[0].length - typed.length, end);
    const bodyStart = start + marker.length;
    const bodyEnd = bodyStart + body.length;
    tr.delete(bodyEnd, bodyEnd + marker.length).delete(start, bodyStart);
    tr.addMark(start, start + body.length, mark.create());
    return tr.setSelection(TextSelection.create(tr.doc, start + body.length))
      .setStoredMarks((state.storedMarks ?? $start.marks()).filter(existing => existing.type !== mark));
  }, outsideCode);
}

/** 地址是否会被解析器接受（与保存后重新打开同一口径：脚本协议、file: 等不认）。解析器只建一次。 */
let linkValidator: ((url: string) => boolean) | undefined;
const acceptableAddress = (address: string): boolean => {
  linkValidator ??= createMarkdownTokenParser().validateLink;
  return linkValidator(address);
};

/** 行内的链接与图片规则的前置条件：光标在同一个文字块里，且不在代码里。 */
function inlineTargetOk(state: EditorState, start: number, end: number): boolean {
  const $start = state.doc.resolve(start);
  return $start.parent.isTextblock && $start.sameParent(state.doc.resolve(end)) && !insideCode(state, start, end);
}

/** 键入右括号收尾 `[文字](地址)` 或 `[文字](地址 "标题")`：文字成链，定界符、地址与标题从正文里拿掉（进链接属性），光标落在链接之后。 */
const linkRule = new InputRule(/\[([^\]\n]+)\]\(([^()\s]+)(?:[ \t]+"([^"\n]*)")?\)$/, (state, match, start, end, typed) => {
  if (!inlineTargetOk(state, start, end) || !acceptableAddress(match[2])) return null;
  const $start = state.doc.resolve(start);
  const href = match[2], text = match[1];
  const tr = state.tr;
  if (typed) tr.insertText(typed, start + match[0].length - typed.length, end);
  const textEnd = start + 1 + text.length;
  // 先删右边的「](地址 "标题")」整段再删左边的「[」：左边的位置不受右边删除的影响
  tr.delete(textEnd, start + match[0].length).delete(start, start + 1);
  const link = marks.link.create({ href, title: match[3] ?? null });
  tr.addMark(start, start + text.length, link);
  return tr.setSelection(TextSelection.create(tr.doc, start + text.length))
    .setStoredMarks((state.storedMarks ?? $start.marks()).filter(existing => existing.type !== link.type));
}, outsideCode);

/** 键入右括号收尾 `![说明](地址 "标题")`：整段写法换成图片节点（地址与标题进节点属性），光标落在图片之后。 */
const imageRule = new InputRule(/!\[([^\]\n]*)\]\(([^()\s]+)(?:[ \t]+"([^"\n]*)")?\)$/, (state, match, start, end, typed) => {
  const $start = state.doc.resolve(start);
  if (!inlineTargetOk(state, start, end) || !$start.parent.type.contentMatch.matchType(nodes.image) || !acceptableAddress(match[2])) return null;
  const tr = state.tr;
  if (typed) tr.insertText(typed, start + match[0].length - typed.length, end);
  const image = nodes.image.create({ src: match[2], alt: match[1] ?? '', title: match[3] ?? null });
  tr.replaceWith(start, start + match[0].length, image);
  return tr.setSelection(TextSelection.create(tr.doc, start + image.nodeSize));
}, outsideCode);

const CALLOUT_MARKER = String.raw`\[!([A-Za-z][A-Za-z0-9_-]*)\]([+-])?`;
const SPACE_CLASS = '[ \\u00A0\\u2000-\\u200A]';

// 块级规则的空格兼容 U+00A0：contenteditable 的文本节点里空格常以非断行空格存储（真机实证，
// Input.insertText 与浏览器默认行为都会这样），普通空格正则匹配不到，规则会在真机上静默失效。
const rules = [
  paragraphRule(/^(#{1,6})[ \u00A0]$/, (tr, match, start) => {
    const $start = tr.doc.resolve(start);
    return replaceBlock(tr, $start.before(), nodes.heading.create({ level: match[1].length }, $start.parent.content), start);
  }),
  paragraphRule(/^(-[ \u00A0])?\[([ xX])\][ \u00A0]$/, (tr, match, start) => taskItem(tr, start, match[2] !== ' ' && match[2] !== '\u00A0', Boolean(match[1]))),
  paragraphRule(/^([-+*])[ \u00A0]$/, (tr, match, start) => wrapParagraph(tr, start, nodes.bullet_list, { markup: match[1] })),
  paragraphRule(/^(\d{1,9})([.)])[ \u00A0]$/, (tr, match, start) => wrapParagraph(tr, start, nodes.ordered_list, { order: Number(match[1]), markup: match[2] })),
  paragraphRule(/^>[ \u00A0]$/, (tr, _match, start) => wrapParagraph(tr, start, nodes.blockquote)),
  // 提示块：段落里键入「> [!类型] 」或「> [!类型]- 」整段换成提示块，后面的文字接着写在提示块里
  paragraphRule(new RegExp(`^>${SPACE_CLASS}*${CALLOUT_MARKER}${SPACE_CLASS}$`, 'i'), (tr, match, start) => {
    const $start = tr.doc.resolve(start);
    return replaceBlock(tr, $start.before(), nodes.callout.create({
      type: match[1].toUpperCase(), fold: match[2] ?? '', title: '',
    }, nodes.paragraph.create(null, $start.parent.content)), start + 1);
  }),
  // 已在引用里（「> 」先一步成了引用）：在它的第一段开头键入「[!类型] 」或「[!类型]- 」，整段引用变成提示块
  new InputRule(new RegExp(`^${CALLOUT_MARKER}${SPACE_CLASS}$`, 'i'), (state, match, start, end) => {
    const $start = state.doc.resolve(start);
    if ($start.parentOffset !== 0 || $start.depth < 2 || inTable($start) || !inlineTargetOk(state, start, end)) return null;
    if ($start.node(-1).type !== nodes.blockquote || $start.index(-1) !== 0) return null;
    const tr = state.tr.delete(start, end).setNodeMarkup($start.before(-1), nodes.callout, {
      type: match[1].toUpperCase(), fold: match[2] ?? '', title: '',
    });
    return tr.setSelection(TextSelection.create(tr.doc, start));
  }, outsideCode),
  inlineRule('**', marks.strong), inlineRule('*', marks.em),
  inlineRule('__', marks.strong, true), inlineRule('_', marks.em, true),
  inlineRule('~~', marks.strikethrough), inlineRule('~', marks.subscript),
  inlineRule('`', marks.code), inlineRule('==', marks.highlight),
  inlineRule('^', marks.superscript), inlineRule('$'),
  imageRule, linkRule, // 图片在前：![替代](地址) 的后半段本身就是一条链接写法
];

function tableFor(paragraph: PMNode, line: string) {
  if (!/^\|.*\|$/.test(line)) return null;
  const header: PMNode[] = [];
  let start = 1;
  let backslashes = 0;
  let escapes: number[] = [];
  for (let i = start; i < line.length; i++) {
    const char = line[i];
    if (char === '|' && backslashes % 2) {
      escapes.push(i - 1);
    } else if (char === '|') {
      const column = line.slice(start, i);
      const from = start + column.length - column.trimStart().length;
      const to = start + column.trimEnd().length;
      let content = Fragment.empty;
      if (from < to) {
        let offset = from;
        for (const escapePos of escapes) {
          content = content.append(paragraph.content.cut(offset, escapePos));
          offset = escapePos + 1;
        }
        content = content.append(paragraph.content.cut(offset, to));
      }
      header.push(nodes.table_header.create(null, nodes.paragraph.create(null, content)));
      start = i + 1;
      escapes = [];
    }
    backslashes = char === '\\' ? backslashes + 1 : 0;
  }
  if (start !== line.length || header.length < 2) return null;
  const body = header.map(() => nodes.table_cell.createAndFill());
  if (!body.every(cell => cell !== null)) return null;
  return nodes.table.create(null, [nodes.table_row.create(null, header), nodes.table_row.create(null, body)]);
}

const convertOnEnter: Command = (state, dispatch) => {
  const { $from, empty } = state.selection;
  if (!empty || $from.parent.type !== nodes.paragraph || $from.parentOffset !== $from.parent.content.size ||
      insideCode(state, $from.start(), $from.end()) || inTable($from)) return false; // 格内 Enter 由表格键位承载，不做块级转换
  const line = $from.parent.textBetween(0, $from.parentOffset, '', '\ufffc');
  if (line.includes('\ufffc')) return false;
  const fence = /^(`{3,}|~{3,})[ \t]*([^`~\s]*)[ \t]*$/.exec(line);
  const pos = $from.before();
  let tr: Transaction | null;
  if (fence) {
    // 常见别名归一成规范语言名（py → python、yml → yaml、mmd → mermaid……），没登记的语言名原样保留
    const lang = canonicalCodeLanguage(fence[2]) ?? fence[2];
    if (/^mermaid$/i.test(lang)) {
      const atom = nodes.mermaid_block.create({ source: '' });
      tr = replaceBlock(state.tr, pos, [atom, nodes.paragraph.create()], pos + atom.nodeSize + 1);
    } else {
      tr = replaceBlock(state.tr, pos, nodes.code_block.create({ fence: fence[1][0], fenceLength: fence[1].length, lang }), pos + 1);
    }
  } else if (/^\[toc\]$/i.test(line)) {
    // 目录：[TOC] 回车后换成目录块，后面留一个空段落给光标
    const toc = nodes.toc.create();
    tr = replaceBlock(state.tr, pos, [toc, nodes.paragraph.create()], pos + toc.nodeSize + 1);
  } else if (line === '---' || line === '***' || line === '___' || line === '$$') {
    const atom = (line === '$$' ? nodes.math_block : nodes.horizontal_rule).create();
    tr = replaceBlock(state.tr, pos, [atom, nodes.paragraph.create()], pos + atom.nodeSize + 1);
  } else {
    const table = tableFor($from.parent, line);
    if (!table) return false;
    tr = replaceBlock(state.tr, pos, table, pos + 4);
  }
  if (!tr) return false;
  dispatch?.(closeHistory(tr).scrollIntoView());
  return true;
};

function inTable($pos: EditorState['selection']['$from']) {
  for (let depth = $pos.depth; depth > 0; depth--) {
    if ($pos.node(depth).type === nodes.table) return true;
  }
  return false;
}

const emptyListItem: Command = (state, dispatch) => {
  const { $from, empty } = state.selection;
  return empty && $from.depth >= 3 && listItems.includes($from.node(-1).type) && !$from.parent.content.size &&
    $from.node(-1).childCount === 1 && liftListItem(listItems)(state, dispatch);
};

const headingAtStart: Command = (state, dispatch, view) => {
  const { $from, empty } = state.selection;
  return empty && $from.parent.type === nodes.heading && $from.parentOffset === 0 && setBlockType(nodes.paragraph)(state, dispatch, view);
};

const headingAtEnd: Command = (state, dispatch) => {
  const { $from, $to } = state.selection;
  if ($from.parent.type !== nodes.heading || !$from.sameParent($to) || $to.parentOffset !== $to.parent.content.size ||
      !$from.node(-1).canReplaceWith($from.indexAfter(-1), $from.indexAfter(-1), nodes.paragraph)) return false;
  const tr = state.tr.deleteSelection();
  const pos = tr.selection.$from.after();
  tr.insert(pos, nodes.paragraph.create());
  dispatch?.(tr.setSelection(TextSelection.create(tr.doc, pos + 1)).scrollIntoView());
  return true;
};

const hardBreak: Command = (state, dispatch) => {
  const { $from, $to } = state.selection;
  if (!(state.selection instanceof TextSelection) || !$from.sameParent($to) || !$from.parent.isTextblock ||
      !$from.parent.type.contentMatch.matchType(nodes.hard_break)) return false;
  dispatch?.(state.tr.replaceSelectionWith(nodes.hard_break.create(), false).scrollIntoView());
  return true;
};

const exitCodeAtBottom: Command = (state, dispatch, view) => {
  const { $from, empty } = state.selection;
  return empty && $from.parent.type === nodes.code_block && !$from.parent.textContent.slice($from.parentOffset).includes('\n') &&
    exitCode(state, dispatch, view);
};

const indentCode: Command = (state, dispatch) => {
  const { $from, $to } = state.selection;
  if ($from.parent.type !== nodes.code_block || !$from.sameParent($to)) return false;
  dispatch?.(state.tr.insertText('    ').scrollIntoView());
  return true;
};

function listIndent(command: Command): Command {
  return (state, dispatch) => !inTable(state.selection.$from) && !state.selection.$from.parent.type.spec.code && command(state, dispatch);
}
/** Mod+Enter 在代码块里：与子编辑器挂上时同一条路（跳出到下方段落）；其余块照旧 exitCode。 */
const exitCodeBelow: Command = (state, dispatch, view) => {
  const { $from } = state.selection;
  if (!view || $from.depth < 1 || $from.parent.type !== nodes.code_block) return exitCode(state, dispatch, view);
  return exitCodeBlockBelow(view, $from.before());
};

/** 原子块：整块选中后删除即换成空段落；↑/↓ 到头时在其外侧补段落。front_matter 只向下逃逸（它永远在文首）。 */
const ATOM_BLOCKS = [nodes.horizontal_rule, nodes.toc, nodes.math_block, nodes.mermaid_block, nodes.front_matter, nodes.raw_block];
/** 容器块：光标在其首（末）个文字块的开头（结尾）再按 ↑/↓（或任意位置 Mod+Enter）时在外侧补段落。 */
const WRAPPER_BLOCKS = [nodes.blockquote, nodes.callout, nodes.details, nodes.html_align];
const atomLike = (node: PMNode | undefined): boolean => Boolean(node && (node.isAtom || ATOM_BLOCKS.includes(node.type)));

/** 光标所在顶层块及其是否处在「首文字块开头 / 末文字块结尾」；不在文字块、代码块或表格里时为 null。 */
function topLevelAt(state: EditorState, edge: 'start' | 'end'): { index: number; node: PMNode; atEdge: boolean } | null {
  const { $from, empty } = state.selection;
  if (!empty || !$from.parent.isTextblock || $from.parent.type.spec.code || inTable($from) || $from.depth < 1) return null;
  const index = $from.index(0);
  let atEdge = edge === 'start' ? $from.parentOffset === 0 : $from.parentOffset === $from.parent.content.size;
  for (let depth = 1; atEdge && depth < $from.depth; depth++) {
    const parent = $from.node(depth), child = $from.index(depth);
    if (edge === 'start' ? child !== 0 : child !== parent.childCount - 1) atEdge = false;
  }
  return { index, node: $from.node(0).child(index), atEdge };
}

function insertParagraphAt(state: EditorState, pos: number, dispatch: (tr: Transaction) => void): void {
  const tr = state.tr.insert(pos, nodes.paragraph.create());
  dispatch(closeHistory(tr).setSelection(TextSelection.create(tr.doc, pos + 1)).scrollIntoView());
}

/** ↑：所在顶层块的开头、上面只有原子块（或没有块）→ 在文首（front matter 之后）补段落；上面有可落光标的文字块时交给默认移动。 */
const exitBlockAbove: Command = (state, dispatch) => {
  const info = topLevelAt(state, 'start');
  if (!info?.atEdge) return false;
  const doc = state.doc;
  const wrapper = WRAPPER_BLOCKS.includes(info.node.type);
  if (info.index === 0 && !wrapper) return false; // 文首普通段落：交给默认的光标移动
  let pos = 0;
  for (let i = 0; i < info.index; i++) {
    const child = doc.child(i);
    if (!atomLike(child)) return false;
    if (child.type === nodes.front_matter) pos += child.nodeSize;
  }
  if (!dispatch) return true;
  insertParagraphAt(state, pos, dispatch);
  return true;
};

/** ↓ / Mod+Enter：所在顶层块（容器块；Mod+Enter 任意位置）的末尾、下面只有原子块（或没有块）→ 在其后补段落（顶层段落补在文末）；文末普通段落交给默认移动。 */
const exitBlockBelow = (anywhere: boolean): Command => (state, dispatch) => {
  const info = topLevelAt(state, 'end');
  if (!info || (!anywhere && !info.atEdge)) return false;
  const doc = state.doc;
  const wrapper = WRAPPER_BLOCKS.includes(info.node.type);
  const last = info.index === doc.childCount - 1;
  if (last && !wrapper) return false;
  for (let i = info.index + 1; i < doc.childCount; i++) if (!atomLike(doc.child(i))) return false;
  let pos = 0;
  if (wrapper) for (let i = 0; i <= info.index; i++) pos += doc.child(i).nodeSize;
  else pos = doc.content.size;
  if (!dispatch) return true;
  insertParagraphAt(state, pos, dispatch);
  return true;
};

/** 整块选中的原子块（分隔线 / 目录 / 公式 / 图表 / 元信息 / 原始块）：Backspace / Delete 换成空段落，一步撤销。 */
const deleteSelectedBlock: Command = (state, dispatch) => {
  const selection = state.selection;
  if (!(selection instanceof NodeSelection) || !ATOM_BLOCKS.includes(selection.node.type)) return false;
  if (!dispatch) return true;
  const tr = closeHistory(state.tr.replaceWith(selection.from, selection.to, nodes.paragraph.create()));
  dispatch(tr.setSelection(TextSelection.create(tr.doc, selection.from + 1)).scrollIntoView());
  return true;
};

/** 空容器块（只剩一个空段落的引用 / 提示块…）里 Backspace：整块换成空段落，一步撤销。 */
const deleteEmptyWrapper: Command = (state, dispatch) => {
  const { $from, empty } = state.selection;
  if (!empty || $from.depth < 2 || $from.parent.content.size || $from.node(-1).childCount !== 1 || !WRAPPER_BLOCKS.includes($from.node(-1).type)) return false;
  if (!dispatch) return true;
  const pos = $from.before(-1);
  const tr = closeHistory(state.tr.replaceWith(pos, pos + $from.node(-1).nodeSize, nodes.paragraph.create()));
  dispatch(tr.setSelection(TextSelection.create(tr.doc, pos + 1)).scrollIntoView());
  return true;
};

function keyboard(options: MarkdownInputOptions) {
  const callback = (run?: (view: EditorView) => boolean | undefined): Command => (_state, _dispatch, view) =>
    Boolean(run && view && run(view) !== false);
  return keydownHandler({
    Backspace: chainCommands(undoInputRule, headingAtStart, emptyListItem, deleteSelectedBlock, deleteEmptyWrapper),
    Delete: deleteSelectedBlock,
    Enter: chainCommands(newlineInCode, convertOnEnter, emptyListItem, splitListItem(listItems, { checked: false }), headingAtEnd, liftEmptyBlock, splitBlock),
    'Shift-Enter': chainCommands(newlineInCode, hardBreak),
    Tab: chainCommands(indentCode, listIndent(sinkListItem(listItems))),
    'Shift-Tab': listIndent(liftListItem(listItems)),
    'Mod-Enter': chainCommands(exitCodeBelow, exitBlockBelow(true), exitBlockBelow(false)),
    ArrowUp: exitBlockAbove,
    ArrowDown: chainCommands(exitBlockBelow(false), exitCodeAtBottom),
    'Mod-b': toggleMark(marks.strong),
    'Mod-i': toggleMark(marks.em),
    'Mod-u': toggleMark(marks.underline),
    'Mod-K': toggleMark(marks.code),
    'Shift-Mod-k': toggleMark(marks.code),
    'Mod-k': callback(options.onEditLink),
    'Mod-/': callback(options.onToggleSource),
    'Shift-Mod-0': setBlockType(nodes.paragraph),
    'Shift-Mod-)': setBlockType(nodes.paragraph),
    ...Object.fromEntries([1, 2, 3, 4, 5, 6].map(level => [`Mod-${level}`, setBlockType(nodes.heading, { level })])),
  });
}

const composingKey = (view: EditorView, event: KeyboardEvent) =>
  view.composing || event.isComposing || event.keyCode === 229;

/**
 * 结构视图插件：注册目录、任务项、Front Matter、Callout 四个 NodeView，并把整篇视图的可编辑态与文档变化通知它们
 * （ProseMirror 只在节点自身变化时才调用 NodeView.update，见 nodeviews/structure.ts）；同时接管脚注的文内跳转。
 * 文档窗口化时这些类型的 NodeView 由视图外壳包一层后使用，登记与通知照旧经这里。
 */
function structurePlugin(): Plugin {
  return new Plugin({
    props: {
      // 只读面没有可编辑焦点。跳过编辑器的模拟拖选，让浏览器保留原生选区和 Shift 扩选。
      handleDOMEvents: { mousedown: (view, event) => !view.editable && event.button === 0 },
      nodeViews: { toc: createTocNodeView(), task_item: createTaskItemNodeView(), front_matter: createFrontMatterNodeView(), callout: createCalloutNodeView(), details: createDetailsNodeView() },
    },
    view(view) {
      const listeners = new AbortController();
      const signal = listeners.signal;
      let editable = view.editable, doc = view.state.doc;
      // 引用与返回标记只做跳转：按下不夺焦，也不让编辑器把选区挪过去
      const footnoteControl = (event: Event): Element | null => {
        const target = event.target as Element | null;
        const control = target?.closest?.('[data-footnote-ref],[data-footnote-back]') as Element | null;
        return control && view.dom.contains(control) ? control : null;
      };
      const jump = (control: Element): void => {
        // 引用 → 同标签的脚注定义；返回标记 → 正文里第一个同标签的引用
        const back = control.hasAttribute('data-footnote-back');
        const label = control.getAttribute(back ? 'data-footnote-back' : 'data-footnote-ref') ?? '';
        const position = firstLabeledNode(view.state.doc, back ? 'footnote_ref' : 'footnote_def', label);
        if (position >= 0) revealNodeAt(view, position);
      };
      view.dom.addEventListener('mousedown', event => {
        if (!footnoteControl(event)) return;
        event.preventDefault();
        event.stopPropagation();
      }, { capture: true, signal });
      view.dom.addEventListener('click', event => {
        const control = footnoteControl(event);
        if (!control) return;
        event.preventDefault();
        event.stopPropagation();
        jump(control);
      }, { capture: true, signal });
      view.dom.addEventListener('keydown', event => {
        if (event.key !== 'Enter' && event.key !== ' ') return;
        const control = footnoteControl(event);
        if (!control || control.hasAttribute('data-footnote-back')) return; // 返回标记是按钮：回车 / 空格走它自己的 click
        event.preventDefault();
        event.stopPropagation();
        jump(control);
      }, { capture: true, signal });
      return {
        update(current) {
          if (current.editable !== editable) { editable = current.editable; notifyStructureEditable(current, editable); }
          if (current.state.doc !== doc) { doc = current.state.doc; notifyStructureDocument(current); }
        },
        destroy() {
          listeners.abort();
          if (!isReconfiguring(view)) forgetStructureNodes(view);
        },
      };
    },
  });
}

/** 常驻插件组：md 与 wysiwyg 共享同一实例，维持全部 NodeView 构造器与结构/写作模式状态。 */
export function markdownBasePlugins(options: MarkdownInputOptions = {}): Plugin[] {
  return [
    structurePlugin(),
    codeBlockPlugin(options.code),
    renderNodeViewPlugin(),
    imageNodeViewPlugin(options.images),
    writingModesPlugin(),
    // 斑马纹是渲染关注点，不是编辑能力：只读渲染预览里窗口关闭后的整篇呈现也要同步，所以放在常驻组
    tableRowStripePlugin(),
  ];
}

/** 仅可编辑插件组：只在 editable === true 时经 state.reconfigure 装入，避免只读态挂载表格框选/工具条与输入规则。 */
export function markdownEditPlugins(options: MarkdownInputOptions = {}): Plugin[] {
  const input = inputRules({ rules });
  const version = new PluginKey<number>('markdownInputVersion');
  const handleText = input.props.handleTextInput;
  if (!handleText) throw new Error('Missing Markdown input rule handler');
  const pending = new WeakMap<EditorView, ReturnType<typeof setTimeout>>();
  const cancel = (view: EditorView) => {
    clearTimeout(pending.get(view));
    pending.delete(view);
  };
  input.props.handleTextInput = (view, from, to, text, deflt) =>
    view.editable && handleText.call(input, view, from, to, text, deflt);
  input.props.handleDOMEvents = {
    compositionstart: view => { cancel(view); return false; },
    compositionend: view => {
      cancel(view);
      if (!view.editable || !view.composing) return false;
      const composingVersion = version.getState(view.state);
      pending.set(view, setTimeout(() => {
        pending.delete(view);
        if (view.isDestroyed || !view.editable || view.composing || version.getState(view.state) !== composingVersion) return;
        const selection = view.state.selection;
        if (selection instanceof TextSelection && selection.$cursor) {
          const { pos } = selection.$cursor;
          handleText.call(input, view, pos, pos, '', () => view.state.tr);
        }
      }));
      return false;
    },
  };
  const handleKey = keyboard(options);
  // 粘贴仲裁默认接线：表格上下文的 TSV/表格粘贴由 pm/nodeviews/table.ts 承载（宿主可覆盖）
  const clipboard: MarkdownClipboardOptions = { onPasteTableText: (text, view) => pasteTsvIntoTable(view, text), ...options.clipboard };
  // 表格插件与围栏语言预选先于通用输入键位：菜单打开时 ↑/↓/Enter/Tab/Esc 由预选框优先仲裁（IME 组合期一律放行）
  return [
    ...markdownTablePlugins(),
    fenceSuggestPlugin(),
    new Plugin({
      key: version,
      state: {
        init: () => 0,
        apply: (tr, current) => tr.getMeta('composition') === undefined &&
          (tr.docChanged || tr.selectionSet || tr.storedMarksSet) ? current + 1 : current,
      },
      props: {
        // Stop PM keymaps during composition without cancelling the browser/IME event.
        handleDOMEvents: { keydown: (view, event) => composingKey(view, event) },
        handleKeyDown: (view, event) => view.editable && !composingKey(view, event) && handleKey(view, event),
      },
      view: view => ({ destroy: () => cancel(view) }),
    }),
    input,
    inlineRevealPlugin(),
    markdownClipboardPlugin(clipboard),
    tableEditingPlugin(),
  ];
}

/** 向后兼容聚合导出：返回常驻组与可编辑组并集。Install ahead of baseKeymap. History and mode transitions belong to the host. */
export function markdownInputPlugins(options: MarkdownInputOptions = {}): Plugin[] {
  return [...markdownEditPlugins(options), ...markdownBasePlugins(options)];
}
