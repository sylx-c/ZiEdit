// pm/inline-reveal.ts —— 行内格式按光标展开 / 收起。
// 光标移入加粗、斜体、链接等行内片段时，就地把这一段换成它的 Markdown 源码（**重点**、[官网](地址)）供直接编辑；
// 光标移出后重新解析写回：语法合法恢复为标记，未闭合则退回普通文本。全文档同一时刻最多一个展开片段，
// 展开与收起事务不进撤销历史；未编辑过的展开态在判脏时按展开前的文档算（kernel.dirty 不变）。
// 展开 / 收起都走 appendTransaction：与触发它的事务同一轮落地，不在视图更新中途嵌套派发。
import type { MarkdownIt } from 'markdown-it';
import { closeHistory, undo, undoDepth } from 'prosemirror-history';
import { Fragment, Mark, type Node as ProseMirrorNode, type Schema } from 'prosemirror-model';
import { Decoration, DecorationSet } from 'prosemirror-view';
import { Plugin, PluginKey, TextSelection, type EditorState, type Transaction } from 'prosemirror-state';
import { Transform } from 'prosemirror-transform';
import { htmlAttributes } from './html-policy';
import { createMarkdownTokenParser } from './markdown-parser';
import type { EditorView } from 'prosemirror-view';
import { serializeMarkdown } from './markdown-writer';
import { markdownSchema } from './schema';

/** 当前展开中的片段（见 data-model.md §3）。 */
export interface ActiveInlineSpan {
  /** 展开文本在当前 doc 中的起止位置（随事务映射）。 */
  from: number;
  to: number;
  /** 展开瞬间的序列化源码串。 */
  originalMarkdown: string;
  /** 展开前的原始行内片段（未修改时直接无损还原）。 */
  originalFragment: Fragment;
  /** 展开后用户是否编辑过这段文本。 */
  dirty: boolean;
  /** 展开瞬间的撤销栈深度：编辑后收起时据此回退展开源码上的临时编辑步，再以单步可撤销事务提交最终标记。 */
  baseUndoDepth: number;
  /** 展开期间是否发生过片段之外的入栈改动（极少数并发场景下不回退，避免误撤外部改动）。 */
  externalEdit?: boolean;
}

interface PendingRevealCommit {
  from: number;
  to: number;
  originalLength: number;
  originalFragment: Fragment;
  replacement: Fragment;
  baseUndoDepth: number;
  canUnwind: boolean;
  targetSelection: { head: number; anchor: number };
  expandAfter: boolean;
}

export interface InlineRevealState {
  active: ActiveInlineSpan | null;
  pendingCommit?: PendingRevealCommit | null;
}

/** 支持就地展开的行内标记（Contract 3）。 */
const REVEAL_MARKS: ReadonlySet<string> = new Set([
  'strong', 'em', 'strikethrough', 'code', 'highlight', 'superscript', 'subscript', 'underline', 'link',
]);

/** 本插件自发事务的事务元键。 */
const REVEAL_META = 'inlineReveal';

let inlineParser: MarkdownIt | undefined;
const parser = (): MarkdownIt => (inlineParser ??= createMarkdownTokenParser());

/** markdown-it 开标记 → PM 标记名。 */
const OPEN_MARKS: Readonly<Record<string, string>> = {
  strong_open: 'strong', em_open: 'em', s_open: 'strikethrough', highlight_open: 'highlight',
  superscript_open: 'superscript', subscript_open: 'subscript',
};

/** 允许写回的行内 HTML 标签（与 schema 的 parseDOM 同口径）；其余 HTML 一律退回纯文本。 */
const HTML_MARKS: Readonly<Record<string, string>> = {
  u: 'underline', mark: 'highlight', del: 'strikethrough', s: 'strikethrough', sub: 'subscript', sup: 'superscript',
  kbd: 'keyboard', strong: 'strong', b: 'strong', em: 'em', i: 'em',
};

function popMark(marks: Mark[], name: string): boolean {
  const index = marks.map(mark => mark.type.name).lastIndexOf(name);
  if (index < 0) return false;
  marks.splice(index, 1);
  return true;
}

/** 把一段行内 Markdown 源码解析成行内节点片段；解析失败或出现行内节点之外的内容时返回 null（调用方退回纯文本）。 */
export function parseInlineMarkdown(text: string, schema: Schema = markdownSchema): Fragment | null {
  const children = parser().parseInline(text, {})[0]?.children;
  if (!children || !children.length) return null;
  const nodes: ProseMirrorNode[] = [];
  const marks: Mark[] = [];
  const active = (): readonly Mark[] => marks.reduce<readonly Mark[]>((set, mark) => mark.addToSet(set), Mark.none as readonly Mark[]);
  for (const token of children) {
    const open = OPEN_MARKS[token.type];
    if (open) { marks.push(schema.marks[open]!.create()); continue; }
    if (token.type.endsWith('_close') && popMark(marks, token.type === 'link_close' ? 'link' : OPEN_MARKS[token.type.replace(/_close$/, '_open')] ?? '')) continue;
    switch (token.type) {
      case 'text': case 'text_special':
        if (token.content) nodes.push(schema.text(token.content, active()));
        continue;
      case 'softbreak': nodes.push(schema.text('\n', active())); continue;
      case 'hardbreak': nodes.push(schema.nodes.hard_break!.create(null, null, active())); continue;
      case 'code_inline': {
        const code = schema.marks.code!.create();
        if (token.content) nodes.push(schema.text(token.content, code.addToSet(active())));
        continue;
      }
      case 'link_open': {
        const href = token.attrGet('href') ?? '';
        if (!parser().validateLink(String(href))) return null;
        const title = token.attrGet('title');
        marks.push(schema.marks.link!.create({ href: String(href), title: title == null ? null : String(title) }));
        continue;
      }
      case 'image': nodes.push(schema.nodes.image!.create({ src: token.attrGet('src') ?? '', alt: token.content, title: token.attrGet('title') }, null, active())); continue;
      case 'html_inline': {
        const raw = token.content.trim();
        const tag = /^<(\/?)([a-z][\w-]*)\s*>$/i.exec(raw);
        if (tag) {
          const name = tag[2]!.toLowerCase();
          // 无属性的 <a> 没有地址不写回；</a> 闭合 writer 以 HTML 写出的链接
          if (name === 'a') { if (tag[1] && popMark(marks, 'link')) continue; return null; }
          if (!HTML_MARKS[name]) return null;
          if (tag[1]) { if (!popMark(marks, HTML_MARKS[name]!)) return null; }
          else marks.push(schema.marks[HTML_MARKS[name]!]!.create());
          continue;
        }
        // writer 对含圆括号 / 空白 / & 的地址以 <a href> 写出：按主解析器同口径读回
        const anchor = /^<a\s/i.test(raw) ? htmlAttributes(raw, parser()) : null;
        if (anchor) {
          for (const key of anchor.keys()) if (key !== 'href' && key !== 'title') return null;
          const href = anchor.get('href') ?? '';
          if (!anchor.has('href') || !parser().validateLink(href) || marks.some(mark => mark.type === schema.marks.link)) return null;
          marks.push(schema.marks.link!.create({ href, title: anchor.get('title') ?? null }));
          continue;
        }
        if (/^<\/a\s*>$/i.test(raw)) { if (!popMark(marks, 'link')) return null; continue; }
        return null;
      }
      default:
        return null; // 行内公式、脚注等不走这条写回路径：退回纯文本，保证不丢字
    }
  }
  if (marks.length) return null;
  return Fragment.from(nodes);
}

/**
 * 把不参与配对的字面量换成等长空格：反斜杠转义、行内代码（由与开头等长的反引号串收尾）、HTML 标签、链接地址 `](…)`。
 * 代码里的 `**` `~` 括号、地址里的 `~` `^` 都是普通字符，不能当作定界符计数。
 */
function maskLiterals(text: string): string {
  let out = '';
  for (let i = 0; i < text.length;) {
    const ch = text[i]!;
    if (ch === '\\') { out += '  '; i += 2; continue; }
    if (ch === '`') {
      let run = 1;
      while (text[i + run] === '`') run++;
      let end = i + run;
      for (let at = end; at <= text.length - run; at++) {
        if (text[at] !== '`') continue;
        let length = 1;
        while (text[at + length] === '`') length++;
        if (length === run) { end = at + run; break; }
        at += length - 1;
      }
      out += ' '.repeat(end - i);
      i = end;
      continue;
    }
    if (ch === '<') {
      const tag = /^<\/?[a-z][^<>]*>/i.exec(text.slice(i))?.[0];
      if (tag) { out += ' '.repeat(tag.length); i += tag.length; continue; }
    }
    if (ch === ']' && text[i + 1] === '(') {
      let depth = 0, at = i + 1;
      for (; at < text.length; at++) {
        const next = text[at]!;
        if (next === '\\') { at++; continue; }
        if (next === '(') depth++;
        else if (next === ')' && --depth === 0) break;
      }
      if (at < text.length) { out += `]${' '.repeat(at - i)}`; i = at + 1; continue; }
    }
    out += ch;
    i++;
  }
  return out;
}

/**
 * 源码里的定界符是否成对：`**` `==` `^` `~` `` ` `` 个数为偶数，链接方括号与圆括号左右闭合（字面量不计）。
 * 未闭合的语法不重新解析（否则 `[文字](地址` 会被 linkify 之类的规则改写），直接退回普通文本。
 */
export function isClosedInlineSyntax(text: string): boolean {
  const syntax = maskLiterals(text);
  const count = (needle: string): number => syntax.split(needle).length - 1;
  // 链接目标 `](...)` 已被 maskLiterals 遮罩；若还残留 `](` 或链接起首的 `[` 未配对 `]`，说明链接未闭合。
  // 普通正文里单边圆括号/方括号（如 `**1) 第一步**`）不再误判为未闭合语法。
  const hasUnclosedLink = syntax.includes('](') || (/^\s*!?\[/.test(syntax) && count('[') !== count(']'));
  return ['**', '==', '^', '~', '`'].every(needle => count(needle) % 2 === 0) && !hasUnclosedLink;
}

/** 选区所在文档位置的行内标记片段（同一标记的连续文字节点，含 inline code 以外的全部支持标记）。 */
function spanAtCursor(state: EditorState): { from: number; to: number } | null {
  return spanAtSelection(state.selection);
}

/** 就地展开可以一并写回的伴随标记（HTML_MARKS 覆盖的行内标记）；text_color 之类无法写回的标记不在此列。 */
const REVEALABLE_EXTRA_MARKS: ReadonlySet<string> = new Set(Object.values(HTML_MARKS));

/** 该文字节点除展开标记外还带着无法写回的标记（如 text_color）：就地展开再收起会让它退化成字面标记，跳过，走对话框路径。 */
const carriesUnwritableMark = (node: ProseMirrorNode, reveal: Mark): boolean =>
  node.marks.some(candidate => !candidate.eq(reveal) && !REVEAL_MARKS.has(candidate.type.name)
    && !REVEALABLE_EXTRA_MARKS.has(candidate.type.name));

function spanAtSelection(selection: EditorState['selection']): { from: number; to: number } | null {
  if (!(selection instanceof TextSelection) || !selection.$cursor) return null;
  const $cursor = selection.$cursor;
  if (!$cursor.parent.inlineContent || $cursor.parent.type.spec.code) return null;
  // 节点边界上的 marks() 只给出两侧共有的标记：分别看前后节点
  const adjacent = $cursor.textOffset
    ? ($cursor.nodeAfter?.isText ? [$cursor.nodeAfter] : [])
    : [$cursor.nodeBefore, $cursor.nodeAfter].filter((node): node is ProseMirrorNode => Boolean(node?.isText));
  for (const node of adjacent) {
    const mark = node.marks.find(candidate => REVEAL_MARKS.has(candidate.type.name));
    if (!mark || carriesUnwritableMark(node, mark)) continue;
    const parent = $cursor.parent, start = $cursor.start();
    // 同一标记的连续文字节点并成一段；取光标所在（含两端边界）的那一段
    let run: { from: number; to: number } | null = null, hit: { from: number; to: number } | null = null;
    parent.forEach((child, offset) => {
      if (!child.isText || !child.marks.some(candidate => candidate.eq(mark)) || carriesUnwritableMark(child, mark)) { run = null; return; }
      const childFrom = start + offset, childTo = childFrom + child.nodeSize;
      run = run && run.to === childFrom ? { from: run.from, to: childTo } : { from: childFrom, to: childTo };
      if (run.from <= $cursor.pos && run.to >= $cursor.pos) hit = run;
    });
    if (hit) return hit;
  }
  return null;
}

/** 序列化一个行内片段为 Markdown 源码（走整篇 writer，口径与写盘一致）。 */
function markdownOf(fragment: Fragment, schema: Schema): string {
  const paragraph = schema.nodes.paragraph.create(null, fragment);
  const written = serializeMarkdown(schema.nodes.doc.create(null, [paragraph])).trimEnd();
  const html = /^<(mark|sup|sub)>([\s\S]*)<\/\1>$/.exec(written);
  if (!html) return written;
  const tag = html[1] ?? '', body = html[2] ?? '';
  // 只在内容满足对应 Markdown 定界符的解析前提时才折叠为 == / ^ / ~，否则保留 HTML 标签避免编辑破坏格式
  if (tag === 'sup') return /^[^\s^<>]+$/.test(body) ? `^${body}^` : written;
  if (tag === 'sub') return /^[^\s~<>]+$/.test(body) && !body.startsWith('~') ? `~${body}~` : written;
  if (tag === 'mark') {
    return body !== '' && !/^\s|\s$/.test(body) && !body.includes('==') && !body.startsWith('=') && !body.endsWith('=')
      && !/\n[ \t]*=+[ \t]*(?:\n|$)/.test(body) && !/<[^>]+>/.test(body)
      ? `==${body}==` : written;
  }
  return written;
}

/** 源码定界符的长度（开头 / 结尾），用来给 .md-inline-syntax 装饰定位。 */
export function syntaxEdges(text: string): { open: number; close: number } {
  const lead = text.length - text.trimStart().length;
  const open = /^\*+|^~+|^==|^\^+|^`+|^\[|^<(?:strong|em|del|mark|sup|sub|u|kbd|b|i|s)>|^<a\s[^<>]*>/.exec(text.slice(lead))?.[0].length ?? 0;
  const tail = text.length - text.trimEnd().length;
  const close = /\*+$|~+$|==$|\^+$|`+$|\](?:\([^)\n]*\))?$|<\/(?:strong|em|del|mark|sup|sub|u|kbd|b|i|s)>$|<\/a>$/.exec(text.slice(0, text.length - tail))?.[0].length ?? 0;
  return { open: lead + open, close: tail + close };
}

function decorationsFor(active: ActiveInlineSpan | null, doc: ProseMirrorNode): DecorationSet {
  if (!active || active.to <= active.from) return DecorationSet.empty;
  const { open, close } = syntaxEdges(doc.textBetween(active.from, active.to, '\n'));
  const decorations: Decoration[] = [];
  if (open) decorations.push(Decoration.inline(active.from, active.from + open, { class: 'md-inline-syntax' }));
  if (close) decorations.push(Decoration.inline(active.to - close, active.to, { class: 'md-inline-syntax' }));
  return DecorationSet.create(doc, decorations);
}

const isOwn = (tr: Transaction): boolean => tr.getMeta(REVEAL_META) !== undefined;

/** 在事务 tr 上把 [from, to] 的标记片段换成源码文本（baseDoc 是展开前的文档，供未编辑时判脏），光标落在源码内对应位置；不进撤销历史。 */
function expandIn(tr: Transaction, from: number, to: number, baseUndoDepth: number): boolean {
  const schema = tr.doc.type.schema;
  const $from = tr.doc.resolve(from);
  const fragment = $from.parent.content.cut(from - $from.start(), to - $from.start());
  const source = markdownOf(fragment, schema);
  if (!source) return false;
  // 替换后 PM 把落在被替换范围内的光标一律映射到插入内容末尾；展开前先记下它在片段里的偏移，展开后按偏移放回源码内
  const caretOffset = tr.selection.empty ? Math.max(0, Math.min(tr.selection.head - from, to - from)) : -1;
  tr.replaceWith(from, to, schema.text(source));
  const { open, close } = syntaxEdges(source);
  const inner = source.length - open - close;
  if (caretOffset >= 0) tr.setSelection(TextSelection.create(tr.doc, Math.max(from + open, Math.min(from + open + inner, from + open + caretOffset))));
  else tr.setSelection(TextSelection.create(tr.doc, Math.max(from + open, Math.min(from + open + inner, tr.selection.head))));
  tr.setMeta('addToHistory', false);
  tr.setMeta(REVEAL_META, { expanded: { from, to: from + source.length, originalMarkdown: source, originalFragment: fragment, dirty: false, baseUndoDepth } });
  return true;
}

/** 收起事务：未编辑按原片段无损还原且不进撤销历史；编辑过记下目标替换片段，由视图在 update 中先回退展开源码上的临时历史步、
 *  以 addToHistory:false 还原原片段，再以单条可撤销事务写入新片段——一次 Ctrl+Z 完整回到原标记且零幽灵历史步。 */
export function collapseTransaction(state: EditorState, expandAfter = false, hasView = false): Transaction | null {
  const active = inlineRevealKey.getState(state)?.active;
  if (!active) return null;
  const tr = state.tr;
  if (!active.dirty) {
    tr.replaceWith(active.from, active.to, active.originalFragment);
    if (tr.selection.empty && !(tr.selection instanceof TextSelection)) tr.setSelection(TextSelection.near(tr.doc.resolve(tr.selection.head), -1));
    tr.setMeta('addToHistory', false);
    tr.setMeta(REVEAL_META, { collapse: true });
    return tr;
  }
  const text = state.doc.textBetween(active.from, active.to, '\n');
  // 源码被清空时片段直接消失（PM 不允许空文字节点）
  const parsed = isClosedInlineSyntax(text) ? parseInlineMarkdown(text, state.schema) : null;
  const replacement = parsed ?? (text ? state.schema.text(text) : Fragment.empty);
  if (!hasView) {
    // 无视图（如 headless 序列化边界）直接落新片段，确保调用方同步拿到最新文档
    tr.replaceWith(active.from, active.to, replacement);
    if (tr.selection.empty && !(tr.selection instanceof TextSelection)) tr.setSelection(TextSelection.near(tr.doc.resolve(tr.selection.head), -1));
    tr.setMeta('addToHistory', false);
    tr.setMeta(REVEAL_META, { collapse: true });
    return tr;
  }
  // 有视图：先挂起提交，交由 plugin.view.update 同步完成「回退临时历史 → 还原原片段 → 单步提交新片段」
  const mappedSel = (() => {
    const probe = new Transform(state.doc);
    probe.replaceWith(active.from, active.to, replacement);
    return {
      anchor: probe.mapping.map(state.selection.anchor, -1),
      head: probe.mapping.map(state.selection.head, -1),
    };
  })();
  tr.setMeta('addToHistory', false);
  tr.setMeta(REVEAL_META, {
    collapse: true,
    pendingCommit: {
      from: active.from,
      to: active.to,
      originalLength: active.originalMarkdown.length,
      originalFragment: active.originalFragment,
      replacement,
      baseUndoDepth: active.baseUndoDepth,
      canUnwind: !active.externalEdit,
      targetSelection: mappedSel,
      expandAfter,
    },
  });
  return tr;
}

/** 事务的改动范围是否触及 [from, to]（边界上的插入不算：光标在片段外打的字不是对片段的编辑）。 */
function touchesSpan(tr: Transaction, active: ActiveInlineSpan): boolean {
  let from = active.from, to = active.to;
  for (const map of tr.mapping.maps) {
    map.forEach((oldStart, oldEnd) => { if (oldEnd > from && oldStart < to) return void (from = Number.POSITIVE_INFINITY); });
    if (!Number.isFinite(from)) return true;
    from = map.map(from, 1);
    to = map.map(to, -1);
  }
  return false;
}

/** 在视图上同步完成已编辑展开态的收口：回退展开源码上的临时历史 → 无历史还原原片段 → 单步可撤销提交新片段。 */
function flushPendingCommit(view: EditorView, pending: PendingRevealCommit): void {
  let from = pending.from;
  let to = pending.to;
  let unwound = false;
  if (pending.canUnwind) {
    let guard = 0;
    while (undoDepth(view.state) > pending.baseUndoDepth && guard++ < 64) {
      let dispatched = false;
      const ok = undo(view.state, tr => {
        from = tr.mapping.map(from, -1);
        to = tr.mapping.map(to, 1);
        view.dispatch(tr.setMeta(REVEAL_META, { unwinding: true }));
        dispatched = true;
      });
      if (!ok || !dispatched) break;
      unwound = true;
    }
  }
  if (unwound) to = from + pending.originalLength;
  // 还原展开态源码为原始标记片段（不进历史）
  const restoreTr = view.state.tr.replaceWith(from, to, pending.originalFragment);
  restoreTr.setMeta('addToHistory', false);
  restoreTr.setMeta(REVEAL_META, { unwinding: true });
  view.dispatch(restoreTr);
  // 以单步可撤销历史事务提交最终解析结果
  const end = from + pending.originalFragment.size;
  const commitTr = closeHistory(view.state.tr.replaceWith(from, end, pending.replacement));
  const maxPos = commitTr.doc.content.size;
  const anchor = Math.max(0, Math.min(maxPos, pending.targetSelection.anchor));
  const head = Math.max(0, Math.min(maxPos, pending.targetSelection.head));
  commitTr.setSelection(TextSelection.near(commitTr.doc.resolve(head), -1));
  if (anchor !== head) {
    try { commitTr.setSelection(TextSelection.create(commitTr.doc, anchor, head)); } catch { /* 退回折叠选区 */ }
  }
  commitTr.setMeta(REVEAL_META, { committed: true, expandAfter: pending.expandAfter });
  view.dispatch(commitTr);
  if (pending.expandAfter && view.editable && !view.composing && view.state.selection.empty) {
    const span = spanAtSelection(view.state.selection);
    if (span) {
      const expandTr = view.state.tr;
      if (expandIn(expandTr, span.from, span.to, undoDepth(view.state))) view.dispatch(expandTr);
    }
  }
}

export const inlineRevealKey = new PluginKey<InlineRevealState>('inlineReveal');

/** 内核在序列化 / 保存 / 切换模式边界上调用的窄接口（kernel.TransientDocController）。 */
export class InlineRevealController {
  /** 收起活跃展开态的事务（没有活跃态时为 null），由内核派发。 */
  collapseTransaction(state: EditorState): Transaction | null { return collapseTransaction(state); }
  /** 判脏基准：存在未编辑的展开态时返回「当前文档把展开文本换回原片段」的结果（片段之外的改动照样算进去）；否则 null。 */
  cleanBaseDoc(state: EditorState): ProseMirrorNode | null {
    const active = inlineRevealKey.getState(state)?.active;
    if (!active || active.dirty) return null;
    const restore = new Transform(state.doc);
    restore.replaceWith(active.from, active.to, active.originalFragment);
    return restore.doc;
  }
  /** 同步收起视图里的活跃展开态（没有活跃态时返回 false）。 */
  collapse(view: EditorView): boolean {
    const tr = collapseTransaction(view.state, false, true);
    if (!tr) return false;
    view.dispatch(tr);
    return true;
  }
}

export function inlineRevealPlugin(): Plugin {
  let view: EditorView | undefined;
  return new Plugin<InlineRevealState>({
    key: inlineRevealKey,
    state: {
      init: () => ({ active: null, pendingCommit: null }),
      apply(tr, current) {
        const meta = tr.getMeta(REVEAL_META);
        if (meta !== undefined) {
          const obj = meta && typeof meta === 'object' ? (meta as { expanded?: ActiveInlineSpan; pendingCommit?: PendingRevealCommit | null }) : null;
          return {
            active: obj?.expanded ? { ...obj.expanded } : null,
            pendingCommit: obj?.pendingCommit ?? null,
          };
        }
        const active = current.active;
        if (!active) return current.pendingCommit ? { active: null, pendingCommit: null } : current;
        const from = tr.mapping.map(active.from, 1), to = tr.mapping.map(active.to, -1);
        if (to <= from) return { active: null, pendingCommit: null };
        if (!tr.docChanged) return { active: { ...active, from, to }, pendingCommit: null };
        // 片段内的改动按内容判脏：撤销回原样即恢复干净（不进历史，kernel.dirty 跟着回到 false）
        const touched = touchesSpan(tr, active);
        const dirty = touched ? tr.doc.textBetween(from, to, '\n') !== active.originalMarkdown : active.dirty;
        const externalEdit = active.externalEdit || (!touched && tr.getMeta('addToHistory') !== false);
        return { active: { ...active, from, to, dirty, externalEdit }, pendingCommit: null };
      },
    },
    appendTransaction(transactions, _oldState, newState) {
      // 自己追加的事务不再派生：一轮事务链不会来回振荡
      if (!transactions.length || transactions.some(isOwn) || !view) return null;
      const state = inlineRevealKey.getState(newState);
      const active = state?.active;
      const composing = view.composing;
      const editable = view.editable && !composing;
      if (active) {
        const { head, empty } = newState.selection;
        const inside = empty && head >= active.from && head <= active.to;
        // 组字期间光标仍在片段内：保持展开、不动 DOM；其余情况（移出 / 选区 / 只读）一律收起
        if (composing && inside) return null;
        if (inside && view.editable) return null;
        const collapse = collapseTransaction(newState, editable && empty, true);
        if (!collapse || !editable || !empty) return collapse;
        // 未编辑的收起在同一个事务里直接展开新片段；已编辑的收起等视图同步提交后再展开
        if (!active.dirty) {
          const span = spanAtSelection(collapse.selection);
          if (span) expandIn(collapse, span.from, span.to, undoDepth(newState));
        }
        return collapse;
      }
      // 只响应「移动光标」的事务：打字（含输入规则转换）、切换待输入标记（Mod+B / I）后光标停在片段末尾，不立刻展开回源码
      const trigger = transactions[transactions.length - 1]!;
      if (!editable || !trigger.selectionSet || trigger.docChanged) return null;
      const span = spanAtCursor(newState);
      if (!span) return null;
      // 指针落在链接上是「操作」（链接卡 / 打开 / 右键菜单），不是要改源码：不把 <a> 换成源码文本，
      // 否则 mousedown 的选区会先拆掉锚点，随后的 click / contextmenu 再也找不到链接。
      // 键盘把光标移入链接仍照常展开；右键判别派发的选区事务同样带 pointer 元（见 MarkdownSurface.contextHitAt）。
      if (trigger.getMeta('pointer') === true
        && newState.doc.resolve(span.from).nodeAfter?.marks.some(mark => mark.type.name === 'link')) return null;
      const tr = newState.tr;
      return expandIn(tr, span.from, span.to, undoDepth(newState)) ? tr : null;
    },
    props: {
      decorations(state) { return decorationsFor(inlineRevealKey.getState(state)?.active ?? null, state.doc); },
    },
    view(editor) {
      view = editor;
      let flushing = false;
      return {
        update(currentView) {
          if (flushing) return;
          const pending = inlineRevealKey.getState(currentView.state)?.pendingCommit;
          if (!pending) return;
          flushing = true;
          try { flushPendingCommit(currentView, pending); }
          finally { flushing = false; }
        },
        destroy() { if (view === editor) view = undefined; },
      };
    },
  });
}

/** 只读 / 失焦等边界上的强制收起（宿主调用）；没有视图或没有活跃态时返回 false。 */
export function collapseInlineReveal(view: EditorView | undefined): boolean {
  return view ? new InlineRevealController().collapse(view) : false;
}
