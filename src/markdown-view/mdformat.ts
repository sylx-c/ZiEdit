// markdown-view/mdformat —— CM6 侧 Markdown 格式命令（自研）。
// 纯函数 applyFormat：输入文档与选区集合，输出变更与光标（不触碰 EditorView，可单测）；
// runMdFormat 薄封装：单次 dispatch = Ctrl+Z 单步撤销。多 range（列模式矩形选区）按序累计偏移。
// 命令清单与类型是源码面和即时渲染面共用的：两面的菜单与工具栏都取同一份清单（见 md-commands），执行各走各的内核。
import { EditorSelection, type EditorState, type ChangeSpec, type Line, type Text } from '@codemirror/state';
import { isolateHistory } from '@codemirror/commands';
import type { EditorView } from '@codemirror/view';
import { overlayDialog } from '../shell/chrome';
import { t } from '../common/i18n';
import type { CalloutType } from './pm/markdown-rules';
import type { MdFormatCmd } from './md-commands';

/** 格式命令清单与类型见 md-commands（源码面与即时渲染面共用的一张表，不依赖编辑器内核）；
 *  这里原样再导出，既有调用方不变。 */
export { MD_INLINE_COMMANDS, MD_BLOCK_COMMANDS } from './md-commands';
export type { MdFormatCmd } from './md-commands';

/** 单条格式命令的输出（绝对坐标，应用到输入 doc 后的光标位置） */
export interface MdFormatResult {
  changes: ChangeSpec[];
  selection: { anchor: number; head: number }[];
}

/** 源码与即时渲染共用链接对话框；异步期间文档变化则拒绝过期坐标。 */
export function editMarkdownLink(view: EditorView, allowed: () => boolean): void {
  const doc = view.state.doc, range = view.state.selection.main;
  const body = document.createElement('div'); body.className = 'ov-body';
  const label = document.createElement('input'), url = document.createElement('input');
  label.value = doc.sliceString(range.from, range.to);
  for (const [name, input] of [[t('md.linkText'), label], [t('md.linkAddress'), url]] as const) {
    input.classList.add('dlg-input'); // 与其余弹窗的输入框同一外观
    input.setAttribute('aria-label', name);
    const row = document.createElement('label'); row.textContent = name; row.append(input); body.append(row);
  }
  const submit = document.createElement('button'); submit.className = 'dlg-btn primary'; submit.textContent = t('common.ok');
  const actions = document.createElement('div'); actions.className = 'ov-row'; actions.append(submit); body.append(actions);
  const mask = overlayDialog(t('md.link'), body, () => {});
  const insert = (): void => {
    if (!url.value.trim() || !allowed() || view.state.doc !== doc) return;
    const address = url.value.trim().replace(/[\s<>]/g, char => encodeURIComponent(char));
    const text = (label.value || url.value.trim()).replace(/[\\[\]]/g, '\\$&').replace(/\r?\n/g, ' ');
    const markdown = `[${text}](<${address}>)`;
    mask.close();
    view.dispatch({ changes: { from: range.from, to: range.to, insert: markdown }, selection: { anchor: range.from + markdown.length },
      userEvent: 'input.format', annotations: isolateHistory.of('full') });
    view.focus();
  };
  submit.addEventListener('click', insert);
  body.addEventListener('keydown', e => { if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); insert(); } });
  document.body.append(mask);
}

/** 包裹类的定界符：开与闭可以不等长（下划线没有 Markdown 定界符，用 HTML 标签）。 */
const WRAP: Partial<Record<MdFormatCmd, readonly [string, string]>> = {
  bold: ['**', '**'],
  italic: ['*', '*'],
  strike: ['~~', '~~'],
  inlineCode: ['`', '`'],
  underline: ['<u>', '</u>'],
  highlight: ['==', '=='],
  superscript: ['^', '^'],
  subscript: ['~', '~'],
};

const LINE_PREFIX: Partial<Record<MdFormatCmd, string>> = {
  paragraph: '',
  h1: '# ',
  h2: '## ',
  h3: '### ',
  h4: '#### ',
  h5: '##### ',
  h6: '###### ',
  quote: '> ',
  ul: '- ',
  ol: '1. ',
  task: '- [ ] ',
};

// 行首既有前缀（标题/引用/三列表互斥：应用任一行前缀命令先剥掉全部既有前缀）
// 组1为至多3空格缩进（CommonMark 顶层块允许的缩进；嵌套列表项的层级缩进不得被剥掉）
const ANY_PREFIX = /^( {0,3})(#{1,6} +|> ?|[-*+] \[[ x]\] +|[-*+] +|\d+\. +)/;
const LINE_INDENT = /^ {0,3}/;
const ATX_LINE = /^( {0,3})(#{1,6})( +|$)/;
/** 块前后需要隔出的空行：插入的块与上下文各空一行，上一行 / 下一行已有空行时不重复补。 */
const BLOCK_GAP = '\n\n';

/** 插入类命令的块级隔离：前导空串表示不需要前导换行，否则为插入块之前的空行。 */
function gapBefore(doc: Text, from: number): { text: string; left: Line } {
  const left = doc.lineAt(from);
  if (from === 0) return { text: '', left };
  return { text: from > left.from ? BLOCK_GAP : left.number > 1 && doc.line(left.number - 1).text.trim() ? '\n' : '', left };
}
function gapAfter(doc: Text, to: number, right: Line): string {
  if (to < right.to) return BLOCK_GAP;
  return right.number < doc.lines && doc.line(right.number + 1).text.trim() ? '\n' : '';
}

/** 拆出行首缩进与前缀之后的正文；无前缀时 lead 为空、body 为整行 */
function splitPrefix(line: string): { lead: string; body: string } {
  const match = ANY_PREFIX.exec(line);
  if (!match) return { lead: '', body: line };
  return { lead: match[1], body: line.slice(match[0].length) };
}

function isCmdPrefix(cmd: MdFormatCmd, line: string): boolean {
  const rest = line.slice(LINE_INDENT.exec(line)?.[0].length ?? 0);
  const heading = /^h([1-6])$/.exec(cmd);
  switch (true) {
    case heading !== null: {
      const prefix = LINE_PREFIX[cmd];
      return prefix !== undefined && rest.startsWith(prefix) && !rest.startsWith(prefix + '#');
    }
    case cmd === 'quote': return /^> ?/.test(rest);
    case cmd === 'ul': return /^[-*+] (?!\[[ x]\] )/.test(rest);
    case cmd === 'ol': return /^\d+\. /.test(rest);
    case cmd === 'task': return /^[-*+] \[[ x]\] /.test(rest);
    default: return false;
  }
}

/** 选区覆盖的行号范围（选区末尾恰在下一行行首时不算那一行）。 */
function coveredLines(doc: Text, from: number, to: number): { first: number; last: number } {
  return { first: doc.lineAt(from).number, last: doc.lineAt(Math.max(from, to - (to > from ? 1 : 0))).number };
}

/**
 * 标题的升降级（源码面）：覆盖到的 ATX 标题行按级别改写井号数——普通段落升为一级标题，一级标题不能再升；
 * 六级标题再降为普通段落（只认空选区或单行内的选区：多行选区只改其中已有的标题，不把段落拆成多个标题）。
 * 返回新的行文本（没变的行不在表里）。
 */
function relevelHeadings(doc: Text, from: number, to: number, cmd: 'promoteHeading' | 'demoteHeading'): Map<number, string> {
  const { first, last } = coveredLines(doc, from, to);
  const single = first === last;
  const promote = cmd === 'promoteHeading';
  const result = new Map<number, string>();
  for (let n = first; n <= last; n++) {
    const text = doc.line(n).text;
    const match = ATX_LINE.exec(text);
    if (match) {
      let level = match[2].length + (promote ? -1 : 1);
      if (level < 1) continue; // 一级标题不能再升
      if (level > 6) level = 0; // 六级标题再降为普通段落
      result.set(n, level === 0 ? match[1] + text.slice(match[0].length) : match[1] + '#'.repeat(level) + match[3] + text.slice(match[0].length));
    } else if (single && promote && text.trim()) result.set(n, '# ' + text);
  }
  return result;
}

/** 提示块（源码面）：覆盖的行整体写成一层的提示块——首行 `> [!类型]`，其余行 `> `；已是该类型时再按一次解除，换类型只替换首行标记并保留折叠标记与自定义标题。 */
function calloutLines(doc: Text, from: number, to: number, type: CalloutType): { first: number; lines: Map<number, string>; caret: number } | null {
  const { first, last } = coveredLines(doc, from, to);
  const ANY = /^>\s*\[!([A-Za-z][A-Za-z0-9_-]*)\]([+-])?[ \t]*/i;
  const firstText = doc.line(first).text;
  const existing = ANY.exec(firstText);
  const removing = !!existing && (existing[1] ?? '').toUpperCase() === type;
  const fold = existing?.[2] ?? '';
  const body = (text: string): string => text.replace(/^>\s?/, '');
  const lines = new Map<number, string>();
  for (let n = first; n <= last; n++) {
    const raw = doc.line(n).text;
    // 首行已有提示块标记：先剥掉旧标记，再替换（换类型）或解除（同类型）
    const text = n === first && existing ? firstText.slice(existing[0].length) : body(raw);
    const next = removing ? text : (n === first ? `> [!${type}]${fold}` : '>') + (text ? ` ${text}` : '');
    if (next !== raw) lines.set(n, next);
  }
  const head = removing ? '' : (first === last && firstText === '' ? `> [!${type}] ` : `> [!${type}]${fold}`);
  // 光标落在首行标记之后，但不能越过首行实际文本（空行插入时标记后没有多余空格）
  return { first, lines, caret: Math.min(head.length, (lines.get(first) ?? firstText).length) };
}

/**
 * 源码面的「清除格式」：去掉文字上的行内标记——强调、行内代码、高亮、上下标、下划线标签，链接退回锚文本。
 * 反复应用到不再变化为止（嵌套的标记逐层剥开）。与原文本相同即无需清除。
 */
export function stripInlineMarkup(text: string): string {
  let out = text;
  for (let pass = 0; pass < 12; pass++) {
    const next = out
      .replace(/(\*\*|__|~~|==)(?=\S)([\s\S]+?\S)\1/g, '$2')
      .replace(/(?<![\w*])\*(?=\S)([^*\n]+?\S)\*(?!\*)/g, '$1')
      .replace(/(?<![\w_])_(?=\S)([^_\n]+?\S)_(?![\w_])/g, '$1')
      .replace(/`([^`\n]+)`/g, '$1')
      .replace(/\^([^^\s]+)\^/g, '$1')
      .replace(/~([^~\s]+)~/g, '$1')
      .replace(/<\/?(?:u|mark|sup|sub)>/gi, '')
      .replace(/\[([^\]\n]*)\]\((?:[^()\s]|\([^()\n]*\))*\)/g, '$1');
    if (next === out) break;
    out = next;
  }
  return out;
}

/**
 * 对 doc 的 ranges（按 from 升序、互不重叠）应用格式命令。
 * 包裹类：已包裹→去除；空选区→成对定界符光标居中；有选区→包裹并保持选中文本。
 * 标题类（行前缀）：逐行 toggle；升降级按行改写井号数。
 * 行前缀类：选区覆盖行逐行 toggle；既有其他前缀先剥（互斥）；ol 对选中行 1..n 重编号；提示块整段写成一层引用。
 * 插入类：模板插入（空选区光标落于待填位置），上下与原有正文隔开空行。
 */
export function applyFormat(doc: Text, ranges: { from: number; to: number }[], cmd: MdFormatCmd): MdFormatResult {
  const changes: ChangeSpec[] = []; // 均为输入 doc 原始坐标（CM6 变更集合同时应用）
  const selection: { anchor: number; head: number }[] = []; // 均为应用变更后的坐标
  let off = 0; // 前序变更的累计偏移：原始坐标 → 变更后坐标

  const delimiters = WRAP[cmd];
  if (delimiters !== undefined) {
    for (const r of ranges) {
      const sel = doc.sliceString(r.from, r.to);
      // ^…^ / ~…~ 的解析器不接受空白：这类选区改用 HTML 上下标标签（与即时渲染的序列化同口径）
      const [open, close] = (cmd === 'superscript' || cmd === 'subscript') && /\s/.test(sel)
        ? (cmd === 'superscript' ? ['<sup>', '</sup>'] as const : ['<sub>', '</sub>'] as const)
        : delimiters;
      // 单字符定界符不得把双字符定界符截成两半（对「**粗体**」按斜体不是「已斜体」）
      const doubled = open.length === 1 && sel.startsWith(open + open) && sel.endsWith(close + close);
      const wrapped = !doubled && sel.length >= open.length + close.length && sel.startsWith(open) && sel.endsWith(close);
      const before = r.from >= open.length ? doc.sliceString(r.from - open.length, r.from) : '';
      const after = r.to + close.length <= doc.length ? doc.sliceString(r.to, r.to + close.length) : '';
      const span = open.length + close.length;
      if (wrapped) {
        // 已包裹 → 去除定界符，选中原文本
        changes.push({ from: r.from, to: r.from + open.length, insert: '' });
        changes.push({ from: r.to - close.length, to: r.to, insert: '' });
        selection.push({ anchor: r.from + off, head: r.to + off - span });
        off -= span;
      } else if (before === open && after === close) {
        // 选区外侧紧贴定界符 → 去掉它们
        changes.push({ from: r.from - open.length, to: r.from, insert: '' });
        changes.push({ from: r.to, to: r.to + close.length, insert: '' });
        selection.push({ anchor: r.from + off - open.length, head: r.to + off - open.length });
        off -= span;
      } else if (r.from === r.to) {
        // 空选区 → 成对定界符，光标居中
        changes.push({ from: r.from, to: r.to, insert: open + close });
        selection.push({ anchor: r.from + off + open.length, head: r.from + off + open.length });
        off += span;
      } else {
        // 跨行选区：按行分别包裹（CommonMark 行内标记不可跨块——整段单一包裹会与围栏/列表
        // 等块级结构交叠成非法嵌套）；围栏代码内的行不包（代码内无行内语义，标记即字面文本）。
        // 行内段取该行选区交集中首尾非空白字符之间的部分（行首 ** 紧跟空格不构成强调）。
        const firstLine = doc.lineAt(r.from);
        const lastLine = doc.lineAt(r.to);
        if (firstLine.number === lastLine.number) {
          const lead = sel.length - sel.trimStart().length, trail = sel.length - sel.trimEnd().length;
          const text = sel.trim();
          if (!text) { selection.push({ anchor: r.from + off, head: r.to + off }); continue; }
          changes.push({ from: r.from + lead, to: r.to - trail, insert: open + text + close });
          selection.push({ anchor: r.from + off + lead + open.length, head: r.to + off - trail + open.length });
          off += span;
        } else {
          // 围栏状态：从文档头扫到选区首行（仅记录 ``` / ~~~ 围栏开关，性能可接受）
          let inFence = false;
          for (let n = 1; n < firstLine.number; n++) {
            const m = /^\s{0,3}(`{3,}|~{3,})/.exec(doc.line(n).text);
            if (m) inFence = !inFence;
          }
          let firstAnchor = -1, lastHead = -1;
          for (let n = firstLine.number; n <= lastLine.number; n++) {
            const line = doc.line(n);
            const m = /^\s{0,3}(`{3,}|~{3,})/.exec(line.text);
            if (m) { inFence = !inFence; continue; } // 围栏行本身不动
            if (inFence) continue; // 代码内容行：字面保留
            const segFrom = Math.max(r.from, line.from);
            const segTo = Math.min(r.to, line.to);
            const seg = doc.sliceString(segFrom, segTo);
            const lead = seg.length - seg.trimStart().length;
            const trail = seg.length - seg.trimEnd().length;
            const text = seg.trim();
            if (!text) continue; // 空白行不包
            const from = segFrom + lead, to = segTo - trail;
            changes.push({ from, to, insert: open + text + close });
            if (firstAnchor < 0) firstAnchor = from + off + open.length;
            lastHead = to + off + open.length;
            off += span;
          }
          if (lastHead >= 0) selection.push({ anchor: firstAnchor, head: lastHead });
          else selection.push({ anchor: r.from + off, head: r.from + off });
        }
      }
    }
    return { changes, selection };
  }

  if (cmd === 'clearFormat') {
    for (const r of ranges) {
      // 空选区：清除光标所在整行的行内标记
      const line = doc.lineAt(r.from);
      const from = r.from === r.to ? line.from : r.from, to = r.from === r.to ? line.to : r.to;
      const text = stripInlineMarkup(doc.sliceString(from, to));
      if (text === doc.sliceString(from, to)) continue;
      changes.push({ from, to, insert: text });
      selection.push({ anchor: from + off, head: from + off + text.length });
      off += text.length - (to - from);
    }
    if (!selection.length) selection.push({ anchor: ranges[0]?.from ?? 0, head: ranges[0]?.to ?? 0 });
    return { changes, selection };
  }

  if (cmd === 'promoteHeading' || cmd === 'demoteHeading') {
    for (const r of ranges) {
      const lines = relevelHeadings(doc, r.from, r.to, cmd);
      if (!lines.size) continue;
      for (const [n, next] of lines) {
        const line = doc.line(n), old = ATX_LINE.exec(line.text);
        const nextPrefix = ATX_LINE.exec(next)?.[0].length ?? 0;
        // 选区端点落在正文里时跟着前缀长度的变化走；落在前缀里时贴到正文起点
        const textAt = old ? old[0].length : 0;
        const map = (pos: number): number => {
          if (doc.lineAt(pos).number !== n) return pos + off;
          const at = pos - line.from;
          return line.from + off + (at >= textAt ? Math.max(at + nextPrefix - textAt, nextPrefix) : nextPrefix);
        };
        changes.push({ from: line.from, to: line.to, insert: next });
        selection.push({ anchor: map(r.from), head: map(r.to) });
        off += next.length - line.text.length;
      }
    }
    if (!selection.length) selection.push({ anchor: ranges[0]?.from ?? 0, head: ranges[0]?.to ?? 0 });
    return { changes, selection };
  }

  if (cmd === 'callout' || cmd.startsWith('callout:')) {
    const type: CalloutType = cmd === 'callout' ? 'NOTE' : cmd.slice('callout:'.length) as CalloutType;
    for (const r of ranges) {
      const plan = calloutLines(doc, r.from, r.to, type);
      if (!plan) continue;
      let caret = -1;
      for (const [n, next] of plan.lines) {
        const line = doc.line(n);
        if (n === plan.first) caret = line.from + off + plan.caret;
        changes.push({ from: line.from, to: line.to, insert: next });
        off += next.length - line.text.length;
      }
      if (caret >= 0) selection.push({ anchor: caret, head: caret });
    }
    if (!selection.length) selection.push({ anchor: ranges[0]?.from ?? 0, head: ranges[0]?.to ?? 0 });
    return { changes, selection };
  }

  const prefix = LINE_PREFIX[cmd];
  if (prefix !== undefined) {
    let olNum = 0; // ol 重编号计数（选中行 1..n）
    const edited = new Map<number, { from: number; removed: number; added: number; length: number }>();
    for (const r of ranges) {
      const { first, last } = coveredLines(doc, r.from, r.to);
      for (let n = first; n <= last; n++) {
        if (edited.has(n)) continue;
        const line = doc.line(n);
        const raw = line.text;
        const was = isCmdPrefix(cmd, raw);
        const p = cmd === 'ol' && !was ? `${++olNum}. ` : prefix;
        const { lead, body } = splitPrefix(raw), added = was ? '' : p;
        // 空列表不能紧邻普通段落，否则 '-' 会成为Setext下划线，'1.'不能中断段落。
        const separate = !was && !body.trim() && ['ul', 'ol', 'task'].includes(cmd) && n > 1
          // 只有上一行是「同一种列表」才接着排：无序项下面接有序（或反过来）是另一张表，仍要空行隔开，
          // 否则空列表项不能中断段落，'1.' 会被并进上一项的文字里
          && doc.line(n - 1).text.trim()
          && !(cmd === 'ol' ? /^\s*\d+[.)]\s/ : /^\s*[-+*]\s/).test(doc.line(n - 1).text) ? '\n' : '';
        const next = separate + lead + added + body;
        edited.set(n, { from: line.from + off + separate.length, removed: raw.length - body.length, added: lead.length + added.length, length: body.length });
        changes.push({ from: line.from, to: line.to, insert: next });
        off += next.length - raw.length;
      }
      const map = (pos: number): number => {
        const line = doc.lineAt(pos), entry = edited.get(line.number);
        if (!entry) return pos + off; // 选区末尾恰在下一行行首。
        return entry.from + entry.added + Math.min(entry.length, Math.max(0, pos - line.from - entry.removed));
      };
      selection.push({ anchor: map(r.from), head: map(r.to) });
    }
    if (!selection.length) selection.push({ anchor: ranges[0]?.from ?? 0, head: ranges[0]?.to ?? 0 });
    return { changes, selection };
  }

  // 插入类
  for (const r of ranges) {
    let insert = '';
    let anchor = 0;
    let head = 0;
    if (cmd === 'codeBlock') {
      const sel = doc.sliceString(r.from, r.to);
      const left = doc.lineAt(r.from), right = doc.lineAt(r.to);
      const lead = /^(\s*(?:>\s*)+|\s*(?:[-+*]|\d+[.)])\s+)/.exec(left.text)?.[0] ?? '';
      const continuation = lead.includes('>') ? lead : lead.replace(/\S/g, ' ');
      const before = r.from > left.from ? '\n' + continuation : '';
      const after = r.to < right.to ? '\n' + continuation : '';
      let longest = 2;
      for (const run of sel.matchAll(/`+/g)) longest = Math.max(longest, run[0].length);
      const fence = '`'.repeat(longest + 1);
      if (sel) {
        insert = before + fence + '\n' + continuation + sel.replace(/\n/g, '\n' + continuation) + '\n' + continuation + fence + after;
        anchor = head = r.from + off + before.length + fence.length + 1 + continuation.length;
      } else {
        insert = before + fence + '\n' + continuation + '\n' + continuation + fence + after;
        anchor = head = r.from + off + before.length + fence.length + 1 + continuation.length;
      }
    } else if (cmd === 'hr') {
      insert = '\n\n---\n\n';
      anchor = head = r.from + off + insert.length;
    } else if (cmd === 'mathBlock') {
      // 选中的文字作为公式源码；$$ 独占一行，上下与正文隔开空行，光标落在公式体内（空公式时即两行 $$ 之间）
      const source = doc.sliceString(r.from, r.to).trim();
      const before = gapBefore(doc, r.from).text, after = gapAfter(doc, r.to, doc.lineAt(r.to));
      insert = before + '$$\n' + source + '\n$$' + after;
      anchor = head = r.from + off + before.length + 3 + source.length;
    } else if (cmd === 'toc') {
      const before = gapBefore(doc, r.from).text, after = gapAfter(doc, r.to, doc.lineAt(r.to));
      insert = before + '[TOC]' + after;
      anchor = head = r.from + off + before.length + 5;
    } else if (cmd === 'link') {
      const sel = doc.sliceString(r.from, r.to);
      insert = `[${sel || ''}](url)`;
      anchor = r.from + off + sel.length + 3; // 选中 url 占位符，直接键入替换
      head = anchor + 3;
    } else {
      // table：3×3 GFM 模板，光标落在首格内容起点（与链接选中 url 占位同一"待填位置"模式）。
      // 块级隔离：表格上下以空行分隔，否则相邻正文会被 GFM 宽松解析并入表格。
      const before = gapBefore(doc, r.from).text, after = gapAfter(doc, r.to, doc.lineAt(r.to));
      insert = before + t('md.tableTemplate') + after;
      anchor = head = r.from + off + before.length + 2; // '| ' 之后 = 首格「列1」起点
    }
    changes.push({ from: r.from, to: r.to, insert });
    selection.push({ anchor, head });
    off += insert.length - (r.to - r.from);
  }
  return { changes, selection };
}

/** 应用格式命令到 CM6 编辑器（单次 dispatch = 单步撤销） */
export function runMdFormat(view: { state: EditorState; dispatch: (spec: object) => void }, cmd: MdFormatCmd): void {
  const ranges = view.state.selection.ranges.map(r => ({ from: r.from, to: r.to }));
  const { changes, selection } = applyFormat(view.state.doc, ranges, cmd);
  if (!changes.length) return;
  const sel = EditorSelection.create(
    selection.map(s => EditorSelection.range(s.anchor, s.head)),
    0
  );
  view.dispatch({ changes, selection: sel, userEvent: 'input.format', annotations: isolateHistory.of('full') });
}
