import { setBlockType, toggleMark, wrapIn } from 'prosemirror-commands';
import { wrapInList } from 'prosemirror-schema-list';
import { Fragment, Slice, type Node as ProseMirrorNode, type ResolvedPos } from 'prosemirror-model';
import { TextSelection, type Command, type EditorState } from 'prosemirror-state';
import { EditorView } from 'prosemirror-view';
import { canJoin, findWrapping } from 'prosemirror-transform';
import type { CalloutType } from './markdown-rules';
import type { MdFormatCmd } from '../mdformat';
import { markdownSchema as schema } from './schema';
import { writeMarkdown } from './markdown-writer';
import { calloutNameOf } from './nodeviews/callout';
import { insertTable } from './nodeviews/table';

/** 选区所在文字块的标题级别：普通段落为 0，其它文字块（代码块等）为 -1。 */
function headingLevel(state: EditorState): number {
  const { $from } = state.selection;
  if ($from.parent.type === schema.nodes.heading) return Number($from.parent.attrs.level);
  return $from.parent.type === schema.nodes.paragraph ? 0 : -1;
}

/** 选中范围内的纯文字（同一文字块内）；跨块或没有选区时为空串。 */
function selectedText(state: EditorState): string {
  const { $from, $to, empty } = state.selection;
  return empty || !$from.sameParent($to) || !$from.parent.isTextblock ? '' : state.doc.textBetween($from.pos, $to.pos, '\n').trim();
}

/**
 * 提示块命令（按类型）：普通段落包成该类型的提示块；已在提示块里时改类型，类型相同再按一次解除；
 * 选区整段落在引用里时，这一层引用直接变成提示块（内容原样），不往外面再套一层引用。
 */
function calloutCommand(type: CalloutType): Command {
  return (state, dispatch) => {
    const { $from, $to } = state.selection;
    for (let depth = $from.depth; depth > 0; depth--) {
      const current = $from.node(depth);
      if (current.type !== schema.nodes.callout) continue;
      if (!dispatch) return true;
      const at = $from.before(depth);
      // 按类型名本身比较：扩展类型（如 SUCCESS）上选 NOTE 是「改成 NOTE」，不是「再按一次解除」
      if (calloutNameOf(current.attrs.type) !== type) {
        dispatch(state.tr.setNodeMarkup(at, undefined, { ...current.attrs, type }).scrollIntoView());
        return true;
      }
      // 解除：内容原样提到提示块所在的位置（放不下时不动文档）。自定义标题不是正文，解除前先落成一段正文，不随属性一起丢掉
      const inner: ProseMirrorNode[] = [];
      if (String(current.attrs.title ?? '') !== '') inner.push(schema.nodes.paragraph.create(null, schema.text(String(current.attrs.title))));
      for (let index = 0; index < current.childCount; index++) inner.push(current.child(index));
      const tr = state.tr.replaceWith(at, at + current.nodeSize, inner);
      if (tr.docChanged) dispatch(tr.scrollIntoView());
      return tr.docChanged;
    }
    for (let depth = $from.depth; depth > 0; depth--) {
      if ($from.node(depth).type !== schema.nodes.blockquote) continue;
      const start = $from.before(depth), end = $from.after(depth);
      if ($to.pos <= start || $to.pos >= end) break; // 选区伸出了这一层引用：按普通内容处理
      if (!dispatch) return true;
      dispatch(state.tr.setNodeMarkup(start, schema.nodes.callout, { type }).scrollIntoView());
      return true;
    }
    const range = $from.blockRange($to);
    if (!range) return false;
    const wrapping = findWrapping(range, schema.nodes.callout, { type });
    if (!wrapping) return false;
    dispatch?.(state.tr.wrap(range, wrapping).scrollIntoView());
    return true;
  };
}

/** 会改变块结构的命令。表格单元格内一律不执行（见 inTableCell）。 */
const blockCommands: ReadonlySet<MdFormatCmd> = new Set<MdFormatCmd>([
  'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'promoteHeading', 'demoteHeading', 'quote', 'ul', 'ol', 'task', 'codeBlock', 'hr', 'table',
  'mathBlock', 'toc', 'callout', 'callout:NOTE', 'callout:TIP', 'callout:IMPORTANT', 'callout:WARNING', 'callout:CAUTION',
]);

/** 表格单元格必须保持单段落：格内出现任何别的块（引用 / 列表 / 代码块 / 标题 / 分隔线 / 嵌套表）都会把表格撕裂，
 *  writer 抛错——整篇文档从此存不了盘，直到用户手动撤销。键盘路径由表格键位拦截，这里是工具栏 / 右键菜单的同一道闸。 */
function inTableCell($from: ResolvedPos): boolean {
  for (let depth = $from.depth; depth > 0; depth--)
    if ($from.node(depth).type === schema.nodes.table_cell || $from.node(depth).type === schema.nodes.table_header) return true;
  return false;
}

/** 原子节点的 Markdown 写法（图片 / 公式 / 脚注引用 / 分隔线…）：写不出来时退回它的文字。 */
function atomSource(node: ProseMirrorNode): string {
  try {
    return writeMarkdown(schema.nodes.doc.create(null, node.isInline ? schema.nodes.paragraph.create(null, node) : node));
  } catch {
    return node.textContent;
  }
}

/**
 * 选区内容的代码文本：文字原样（代码块里不做 Markdown 转义——反斜杠是字面量），硬换行成行，块与块之间以换行分隔；
 * 图片 / 公式 / 脚注引用这类原子取其 Markdown 写法——转成代码块不丢内容。
 */
function selectedCodeText(doc: ProseMirrorNode, from: number, to: number): string {
  let text = '';
  doc.nodesBetween(from, to, (node, pos) => {
    if (node.isText) text += node.text!.slice(Math.max(from, pos) - pos, to - pos);
    else if (node.type === schema.nodes.hard_break) text += '\n';
    else if (node.isLeaf) text += node.isInline ? atomSource(node) : `${text && !text.endsWith('\n') ? '\n' : ''}${atomSource(node)}\n`;
    else if (node.isBlock && text && !text.endsWith('\n')) text += '\n';
    return true;
  });
  return text;
}

/**
 * 块的落位：返回把选区换成 node 的事务和它在结果文档里的位置；落位处结构不合法时返回 null（调用方不执行）。
 * 选区起点 / 终点落在文本块中间时，先从该处把文本块拆开（先拆靠后的终点），选区内容随即独占整块，整块换成这个块；
 * 贴着块首 / 块尾时不拆，块落在该块之前 / 之后——前后都不会留下空的段落或标题。
 */
function placeBlock(state: EditorState, node: ProseMirrorNode): { tr: EditorState['tr']; at: number } | null {
  const { $from, $to, empty } = state.selection;
  const tr = state.tr;
  const inside = ($pos: ResolvedPos): boolean => $pos.parentOffset > 0 && $pos.parentOffset < $pos.parent.content.size;
  // 能否从这个位置把所在文本块一分为二：父节点得容得下紧随其后的另一个同类块（<details> 的 summary 就容不下）
  const splittable = ($pos: ResolvedPos): boolean => inside($pos)
    && $pos.node(-1).canReplaceWith($pos.index(-1) + 1, $pos.index(-1) + 1, $pos.parent.type);
  const textblocks = $from.parent.isTextblock && $to.parent.isTextblock;
  if (textblocks) {
    if (!empty && splittable($to)) tr.split($to.pos);
    if (splittable($from)) tr.split($from.pos);
  }
  // 端点所在的块边界：贴块首是块之前，贴块尾或拆开处是块之后。拆不开的位置仍落在文本块内部，下面的落位校验会判为放不下
  const edge = ($pos: ResolvedPos): number => {
    const pos = tr.mapping.map($pos.pos, -1);
    return $pos.parentOffset === 0 ? pos - 1 : pos + 1;
  };
  const from = textblocks ? edge($from) : $from.pos;
  // 空选区只是一个插入点；唯一例外是光标所在的空文本块——块直接取代它，不留空段落
  const to = textblocks ? (empty ? ($from.parent.content.size ? from : from + 2) : edge($to)) : $to.pos;
  const placeable = (lo: number, hi: number): boolean => {
    const container = (pos: number): { parent: ProseMirrorNode; index: number } => {
      const $pos = tr.doc.resolve(pos);
      return { parent: $pos.depth ? $pos.parent : $pos.node(0), index: $pos.index() };
    };
    const start = container(lo), end = container(hi);
    return start.parent === end.parent && start.parent.canReplaceWith(start.index, end.index, node.type);
  };
  if (!placeable(from, to)) {
    // 块之前放不下块（<details> 的 summary 必须排第一）：空选区改落在该文本块之后
    if (!empty || !textblocks) return null;
    const after = tr.mapping.map($from.after());
    if (!placeable(after, after)) return null;
    tr.replace(after, after, new Slice(Fragment.from(node), 0, 0));
    return { tr, at: after };
  }
  tr.replace(from, to, new Slice(Fragment.from(node), 0, 0));
  return { tr, at: from };
}

/** PM equivalents of the source editor's format actions; each action is one undo step. */
export function runMarkdownFormat(view: EditorView, command: MdFormatCmd): boolean {
  if (!view.editable) return false;
  const { state } = view;
  if (blockCommands.has(command) && inTableCell(state.selection.$from)) return false;
  const apply = (run: (state: EditorView['state'], dispatch: (tr: EditorView['state']['tr']) => void) => boolean): boolean => {
    const result = run(state, tr => view.dispatch(tr));
    if (result) view.focus();
    return result;
  };
  // 原子块（公式块、目录）：按 placeBlock 落位后，后面没有可落笔的文字块时补一个空段落，光标放进去
  const placeAtom = (node: ProseMirrorNode): boolean => apply((current, dispatch) => {
    const placed = placeBlock(current, node);
    if (!placed) return false;
    const end = placed.at + node.nodeSize;
    if (!placed.tr.doc.nodeAt(end)?.isTextblock) placed.tr.insert(end, schema.nodes.paragraph.create());
    dispatch(placed.tr.setSelection(TextSelection.near(placed.tr.doc.resolve(Math.min(placed.tr.doc.content.size, end + 1)), 1)).scrollIntoView());
    return true;
  });
  switch (command) {
    case 'bold': return apply(toggleMark(schema.marks.strong));
    case 'italic': return apply(toggleMark(schema.marks.em));
    case 'strike': return apply(toggleMark(schema.marks.strikethrough));
    case 'underline': return apply(toggleMark(schema.marks.underline));
    case 'highlight': return apply(toggleMark(schema.marks.highlight));
    case 'superscript': return apply(toggleMark(schema.marks.superscript));
    case 'subscript': return apply(toggleMark(schema.marks.subscript));
    case 'inlineCode': return apply(toggleMark(schema.marks.code));
    case 'clearFormat': return apply((current, dispatch) => {
      const { $from, $to, empty } = current.selection;
      // 没有选区：清掉待输入的格式，接着输入的是纯文字。本来就无格式可清时不算执行
      if (empty) {
        if (current.storedMarks === null && !$from.marks().length) return false;
        dispatch(current.tr.setStoredMarks([]));
        return true;
      }
      // 选区里的全部行内标记一并去掉（链接退回纯文字；图片、公式这类行内原子原样保留）
      const tr = current.tr.removeMark($from.pos, $to.pos);
      if (!tr.docChanged) return false;
      dispatch(tr);
      return true;
    });
    case 'h1': return apply(setBlockType(schema.nodes.heading, { level: 1 }));
    case 'h2': return apply(setBlockType(schema.nodes.heading, { level: 2 }));
    case 'h3': return apply(setBlockType(schema.nodes.heading, { level: 3 }));
    case 'h4': return apply(setBlockType(schema.nodes.heading, { level: 4 }));
    case 'h5': return apply(setBlockType(schema.nodes.heading, { level: 5 }));
    case 'h6': return apply(setBlockType(schema.nodes.heading, { level: 6 }));
    case 'paragraph': return apply(setBlockType(schema.nodes.paragraph));
    // 升降标题级别：普通段落升为一级标题，一级标题不能再升；六级标题再降为普通段落
    case 'promoteHeading': {
      const level = headingLevel(state);
      return level > 0 ? level > 1 && apply(setBlockType(schema.nodes.heading, { level: level - 1 }))
        : level === 0 && apply(setBlockType(schema.nodes.heading, { level: 1 }));
    }
    case 'demoteHeading': {
      const level = headingLevel(state);
      return level === 6 ? apply(setBlockType(schema.nodes.paragraph))
        : level > 0 && apply(setBlockType(schema.nodes.heading, { level: level + 1 }));
    }
    case 'quote': return apply(wrapIn(schema.nodes.blockquote));
    case 'ul': return apply(wrapInList(schema.nodes.bullet_list));
    case 'ol': return apply(wrapInList(schema.nodes.ordered_list));
    // 任务列表：不在列表里时把当前块包成一个任务项（紧邻的同标记无序列表接在前面）；已在列表项里时切换它是不是任务项
    case 'task': return apply((current, dispatch) => {
      const { $from, $to } = current.selection;
      for (let depth = $from.depth; depth > 0; depth--) {
        const item = $from.node(depth);
        if (item.type !== schema.nodes.list_item && item.type !== schema.nodes.task_item) continue;
        const toTask = item.type === schema.nodes.list_item;
        dispatch(current.tr.setNodeMarkup($from.before(depth), toTask ? schema.nodes.task_item : schema.nodes.list_item, toTask ? { checked: false } : null).scrollIntoView());
        return true;
      }
      const range = $from.blockRange($to);
      const wrapping = range ? findWrapping(range, schema.nodes.task_item) : null; // 包成「无序列表 > 任务项」
      if (!range || !wrapping) return false;
      const tr = current.tr.wrap(range, wrapping);
      const boundary = Math.max(0, range.start - 1);
      const before = tr.doc.resolve(boundary).nodeBefore;
      // markdown-it 只凭「列表类型 + 标记字符」判定相邻两项是否同属一个列表：同标记才并进去，不同标记保持两个列表
      if (before?.type === schema.nodes.bullet_list && before.attrs.markup === '-' && canJoin(tr.doc, boundary)) tr.join(boundary);
      dispatch(tr.scrollIntoView());
      return true;
    });
    case 'codeBlock': return apply((current, dispatch) => {
      const { $from, $to } = current.selection;
      const selected = selectedCodeText(current.doc, $from.pos, $to.pos);
      const node = schema.nodes.code_block.create(null, selected ? schema.text(selected) : null);
      // 落位处结构不合法（<summary> 里选了文字：块放不进 summary）就不执行——否则会留下一份写不了盘的文档
      const placed = placeBlock(current, node);
      if (!placed) return false;
      dispatch(placed.tr.setSelection(TextSelection.create(placed.tr.doc, placed.at + 1)).scrollIntoView());
      return true;
    });
    // 数学公式块：选中的文字作为公式源码；公式块是原子，点它才展开源码框
    case 'mathBlock': return placeAtom(schema.nodes.math_block.create({ source: selectedText(state) }));
    case 'toc': return placeAtom(schema.nodes.toc.create());
    case 'callout': return apply(calloutCommand('NOTE'));
    case 'callout:NOTE': return apply(calloutCommand('NOTE'));
    case 'callout:TIP': return apply(calloutCommand('TIP'));
    case 'callout:IMPORTANT': return apply(calloutCommand('IMPORTANT'));
    case 'callout:WARNING': return apply(calloutCommand('WARNING'));
    case 'callout:CAUTION': return apply(calloutCommand('CAUTION'));
    case 'hr': return apply((current, dispatch) => {
      const { $from } = current.selection;
      const tr = current.tr.insert($from.pos, Fragment.from(schema.nodes.horizontal_rule.create()));
      dispatch(tr.scrollIntoView());
      return true;
    });
    // 缺省的 2 × 2 表格：首行表头，光标落进左上角的表头格（行列数可指定时走 insertTable）
    case 'table': return insertTable(view, 2, 2);
    case 'link': return false; // 链接的编辑由宿主对话框负责（Ctrl+K / 右键菜单）。
    default: return false;
  }
}
