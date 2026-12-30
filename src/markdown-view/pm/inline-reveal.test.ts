// @vitest-environment jsdom
// 行内语法按光标展开 / 收起：九种行内标记、移入移出、改定界符与地址、未闭合回退、嵌套、组字守卫、
// 未编辑不标脏且不进撤销栈、方向键线性穿越、只读抑制、序列化前强制收起、大文档只与片段长度相关。
import { required } from '../../../tests/required';
import { afterEach, describe, expect, it } from 'vitest';
import { history, redo, undo, undoDepth } from 'prosemirror-history';
import { EditorState, TextSelection } from 'prosemirror-state';
import { EditorView } from 'prosemirror-view';
import { InlineRevealController, inlineRevealKey, inlineRevealPlugin, isClosedInlineSyntax, parseInlineMarkdown, syntaxEdges } from './inline-reveal';
import { parseMarkdown } from './markdown-parser';
import { serializeMarkdown } from './markdown-writer';
import { markdownSchema as schema } from './schema';
import { MarkdownKernel } from './kernel';

Range.prototype.getClientRects = () => [] as unknown as DOMRectList;
Range.prototype.getBoundingClientRect = () => new DOMRect() as DOMRect;

const views: EditorView[] = [];
const kernels: MarkdownKernel[] = [];
afterEach(() => {
  views.splice(0).forEach(view => { view.destroy(); });
  kernels.splice(0).forEach(kernel => { kernel.destroy(); });
  document.body.replaceChildren();
});

function mount(source: string, editable = true) {
  const doc = parseMarkdown(source);
  const host = document.createElement('div');
  document.body.append(host);
  const view = new EditorView(host, {
    state: EditorState.create({ doc, plugins: [history(), inlineRevealPlugin()] }),
    editable: () => editable,
  });
  views.push(view);
  return { view, doc, source };
}

function mountKernel(source: string) {
  const doc = parseMarkdown(source);
  const kernel = new MarkdownKernel({ mode: 'wysiwyg', source, doc, write: serializeMarkdown, plugins: [inlineRevealPlugin()] });
  kernel.attachTransientController(new InlineRevealController());
  kernels.push(kernel);
  const host = document.createElement('div');
  document.body.append(host);
  const view = kernel.mount(host);
  views.push(view);
  return { kernel, view, doc };
}

const activeOf = (view: EditorView) => required(inlineRevealKey.getState(view.state)).active;

function caret(view: EditorView, pos: number): void {
  view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, pos)));
}

/** 文档里第一处包含 needle 的文字节点内的起止位置。 */
function findText(view: EditorView, needle: string): { from: number; to: number } {
  let found: { from: number; to: number } | null = null;
  view.state.doc.descendants((node, pos) => {
    if (found) return false;
    if (!node.isTextblock) return true;
    const at = node.textBetween(0, node.content.size, '\ufffc').indexOf(needle);
    if (at >= 0) found = { from: pos + 1 + at, to: pos + 1 + at + needle.length };
    return false;
  });
  if (!found) throw new Error(`text not found: ${needle}`);
  return found;
}

const paragraphText = (view: EditorView) => required(view.state.doc.firstChild).textContent;

describe('inlineRevealPlugin：九种行内标记移入展开、移出无损收起', () => {
  const cases: Array<[string, string, string]> = [
    ['strong', '**重点**', '**重点**'],
    ['em', '*斜体*', '*斜体*'],
    ['strikethrough', '~~删除~~', '~~删除~~'],
    ['code', '`代码`', '`代码`'],
    ['highlight', '==高亮==', '==高亮=='],
    ['superscript', '^上标^', '^上标^'],
    ['subscript', '~下标~', '~下标~'],
    ['underline', '<u>下划</u>', '<u>下划</u>'],
    ['link', '[官网](https://example.com)', '[官网](https://example.com)'],
  ];
  for (const [name, markdown, source] of cases) {
    it(`${name}：光标移入显示源码与定界符装饰，移出后文档与原文档完全相等、撤销栈零新增`, () => {
      const { view, doc } = mount(`前 ${markdown} 后`);
      const inner = findText(view, required({ strong: '重点', em: '斜体', strikethrough: '删除', code: '代码', highlight: '高亮', superscript: '上标', subscript: '下标', underline: '下划', link: '官网' }[name]));
      caret(view, inner.from + 1);
      const active = activeOf(view);
      expect(active).not.toBeNull();
      expect(view.state.doc.textBetween(required(active).from, required(active).to, '\n')).toBe(source);
      expect(required(active).dirty).toBe(false);
      expect(view.state.doc.childCount).toBe(1);
      expect(view.dom.querySelector('.md-inline-syntax')).not.toBeNull();
      expect(paragraphText(view)).toBe(`前 ${source} 后`);
      // 移出：首字符之前
      caret(view, 1);
      expect(activeOf(view)).toBeNull();
      expect(view.state.doc.eq(doc)).toBe(true);
      expect(undoDepth(view.state)).toBe(0);
      expect(view.dom.querySelector('.md-inline-syntax')).toBeNull();
    });
  }

  it('移出方向不限：移到片段之后同样收起；片段边界上的光标仍算在片段内', () => {
    const { view, doc } = mount('前 **重点** 后');
    const inner = findText(view, '重点');
    caret(view, inner.from + 1);
    expect(activeOf(view)).not.toBeNull();
    caret(view, required(activeOf(view)).to); // 展开文本末尾
    expect(activeOf(view)).not.toBeNull();
    caret(view, required(view.state.doc.firstChild).content.size); // 「后」之前
    expect(activeOf(view)).toBeNull();
    expect(view.state.doc.eq(doc)).toBe(true);
  });

  it('嵌套：外层标记整体展开（含内层源码），移出后逐节点还原', () => {
    const { view, doc } = mount('**粗 *斜*** 尾');
    const inner = findText(view, '斜');
    caret(view, inner.from + 1);
    const active = required(activeOf(view));
    expect(active).not.toBeNull();
    expect(view.state.doc.textBetween(active.from, active.to, '\n')).toBe('**粗 *斜***');
    caret(view, required(view.state.doc.firstChild).content.size);
    expect(view.state.doc.eq(doc)).toBe(true);
  });

  it('方向键线性穿越：从一个片段直接移到另一个片段，旧片段收起、新片段展开，文档其余部分不动', () => {
    const { view, doc } = mount('**一** 中 **二** 尾');
    const one = findText(view, '一');
    caret(view, one.from + 1);
    expect(view.state.doc.textBetween(required(activeOf(view)).from, required(activeOf(view)).to, '\n')).toBe('**一**');
    caret(view, findText(view, '二').from); // 第一个片段展开后第二个片段整体后移，按当前文档定位
    const active = required(activeOf(view));
    expect(active).not.toBeNull();
    expect(view.state.doc.textBetween(active.from, active.to, '\n')).toBe('**二**');
    expect(paragraphText(view)).toBe('一 中 **二** 尾');
    caret(view, required(view.state.doc.firstChild).content.size);
    expect(view.state.doc.eq(doc)).toBe(true);
    expect(undoDepth(view.state)).toBe(0);
  });

  it('非空选区（拖选 / 双击选词）不展开也不维持展开', () => {
    const { view, doc } = mount('前 **重点** 后');
    const inner = findText(view, '重点');
    view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, inner.from, inner.to)));
    expect(activeOf(view)).toBeNull();
    caret(view, inner.from + 1);
    expect(activeOf(view)).not.toBeNull();
    const active = required(activeOf(view));
    view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, active.from + 2, active.from + 4)));
    expect(activeOf(view)).toBeNull();
    expect(view.state.doc.eq(doc)).toBe(true);
  });
});

describe('inlineRevealPlugin：就地编辑源码', () => {
  it('改地址：移出后链接按新地址重新渲染，文字不变', () => {
    const { view } = mount('前 [官网](https://example.com) 后');
    const inner = findText(view, '官网');
    caret(view, inner.from + 1);
    const active = required(activeOf(view));
    const text = view.state.doc.textBetween(active.from, active.to, '\n');
    const at = text.indexOf('example.com');
    view.dispatch(view.state.tr.replaceWith(active.from + at, active.from + at + 'example.com'.length, schema.text('example.org')));
    expect(required(activeOf(view)).dirty).toBe(true);
    caret(view, 1);
    expect(activeOf(view)).toBeNull();
    const link = findText(view, '官网');
    expect(view.state.doc.resolve(link.from + 1).marks().map(mark => [mark.type.name, mark.attrs.href])).toEqual([['link', 'https://example.org']]);
    expect(undoDepth(view.state)).toBe(1);
    expect(serializeMarkdown(view.state.doc)).toContain('[官网](https://example.org)');
  });

  it('改文字：移出后仍是加粗，新文字生效', () => {
    const { view } = mount('前 **重点** 后');
    const inner = findText(view, '重点');
    caret(view, inner.from + 1);
    const active = required(activeOf(view));
    view.dispatch(view.state.tr.insertText('新', active.from + 2));
    caret(view, 1);
    const bold = findText(view, '新重点');
    expect(view.state.doc.resolve(bold.from + 1).marks().map(mark => mark.type.name)).toEqual(['strong']);
  });

  it('去掉定界符后移出：不再成对 → 安全退回普通文本，零丢字，写出时按字面转义', () => {
    const { view } = mount('前 **重点** 后');
    const inner = findText(view, '重点');
    caret(view, inner.from + 1);
    const active = required(activeOf(view));
    view.dispatch(view.state.tr.delete(active.to - 1, active.to));
    expect(required(activeOf(view)).dirty).toBe(true);
    caret(view, 1);
    expect(paragraphText(view)).toBe('前 **重点* 后');
    expect(findText(view, '前 **重点* 后').to).toBeGreaterThan(0);
    expect(serializeMarkdown(view.state.doc)).toBe('前 \\*\\*重点\\* 后');
  });

  it('未闭合的链接写法不会被 linkify 改写：按普通文本保留', () => {
    const { view } = mount('前 [官网](https://example.com) 后');
    const inner = findText(view, '官网');
    caret(view, inner.from + 1);
    const active = required(activeOf(view));
    view.dispatch(view.state.tr.delete(active.to - 1, active.to));
    caret(view, 1);
    expect(paragraphText(view)).toBe('前 [官网](https://example.com 后');
    const text = findText(view, '[官网](https://example.com 后');
    expect(view.state.doc.resolve(text.from + 1).marks().map(mark => mark.type.name)).toEqual([]);
  });

  it('在展开的片段里撤销回原样：片段回到未编辑态，移出后文档与原文档相等', () => {
    const { view, doc } = mount('前 **重点** 后');
    const inner = findText(view, '重点');
    caret(view, inner.from + 1);
    const active = required(activeOf(view));
    view.dispatch(view.state.tr.insertText('新', active.from + 2));
    expect(required(activeOf(view)).dirty).toBe(true);
    undo(view.state, view.dispatch);
    expect(required(activeOf(view)).dirty).toBe(false);
    expect(undoDepth(view.state)).toBe(0);
    caret(view, 1);
    expect(view.state.doc.eq(doc)).toBe(true);
  });

  it('整个片段被删掉：活跃态随之清空，不残留、不报错', () => {
    const { view } = mount('前 **重点** 后');
    const inner = findText(view, '重点');
    caret(view, inner.from + 1);
    const active = required(activeOf(view));
    view.dispatch(view.state.tr.delete(active.from, active.to));
    expect(activeOf(view)).toBeNull();
    expect(paragraphText(view)).toBe('前  后');
  });
});

describe('inlineRevealPlugin：组字、只读与边界收起', () => {
  it('输入法组字期间移入不展开；已展开时组字内的改动保持展开，组字结束移出后按源码写回', () => {
    const { view } = mount('前 **重点** 后');
    const inner = findText(view, '重点');
    const input = (view as unknown as { input: { composing: boolean } }).input;
    input.composing = true;
    caret(view, inner.from + 1);
    expect(activeOf(view)).toBeNull();
    input.composing = false;
    caret(view, inner.from + 2);
    const active = required(activeOf(view));
    expect(active).not.toBeNull();
    input.composing = true;
    view.dispatch(view.state.tr.insertText('字', active.from + 2));
    expect(activeOf(view)).not.toBeNull();
    input.composing = false;
    caret(view, 1);
    expect(activeOf(view)).toBeNull();
    expect(findText(view, '字重点').to).toBeGreaterThan(0);
    expect(view.state.doc.resolve(findText(view, '字重点').from + 1).marks().map(mark => mark.type.name)).toEqual(['strong']);
  });

  it('只读视图永不展开', () => {
    const { view } = mount('前 **重点** 后', false);
    const inner = findText(view, '重点');
    caret(view, inner.from + 1);
    expect(activeOf(view)).toBeNull();
  });

  it('代码块内不展开', () => {
    const { view } = mount('```md\n**不是加粗**\n```\n');
    const text = findText(view, '**不是加粗**');
    caret(view, text.from + 3);
    expect(activeOf(view)).toBeNull();
  });

  it('视图失去可编辑态后移出立即收起', () => {
    const { view, doc } = mount('前 **重点** 后');
    const inner = findText(view, '重点');
    caret(view, inner.from + 1);
    expect(activeOf(view)).not.toBeNull();
    view.setProps({ editable: () => false });
    caret(view, 1);
    expect(activeOf(view)).toBeNull();
    expect(view.state.doc.eq(doc)).toBe(true);
  });
});

describe('InlineRevealController 与内核：判脏、序列化、切模式、锁定', () => {
  it('移入移出未编辑：kernel.dirty 保持 false、修订号变化但不标脏、撤销栈零新增', () => {
    const { kernel, view, doc } = mountKernel('前 **重点** 后\n');
    expect(kernel.dirty).toBe(false);
    const inner = findText(view, '重点');
    caret(view, inner.from + 1);
    expect(activeOf(view)).not.toBeNull();
    expect(view.state.doc.eq(doc)).toBe(false);
    expect(kernel.dirty).toBe(false);
    expect(undoDepth(view.state)).toBe(0);
    caret(view, 1);
    expect(view.state.doc.eq(doc)).toBe(true);
    expect(kernel.dirty).toBe(false);
  });

  it('序列化前强制收起：getMarkdown / captureSave 输出干净源码，展开态不落盘', () => {
    const { kernel, view, doc } = mountKernel('前 **重点** 后\n');
    const inner = findText(view, '重点');
    caret(view, inner.from + 1);
    expect(activeOf(view)).not.toBeNull();
    expect(kernel.getMarkdown()).toBe('前 **重点** 后\n');
    expect(activeOf(view)).toBeNull();
    expect(view.state.doc.eq(doc)).toBe(true);
    caret(view, inner.from + 1);
    const snapshot = kernel.captureSave();
    expect(snapshot.text).toBe('前 **重点** 后\n');
    expect(activeOf(view)).toBeNull();
    expect(kernel.markSaved(snapshot)).toBe(true);
    expect(kernel.dirty).toBe(false);
  });

  it('未编辑的展开态下，片段之外、不动选区的改动（如勾选任务项）照样标脏', () => {
    const { kernel, view } = mountKernel('前 **重点** 后\n');
    const inner = findText(view, '重点');
    caret(view, inner.from + 1);
    const active = required(activeOf(view));
    expect(kernel.dirty).toBe(false);
    // 段末追加一个字：不触及片段、选区不动
    view.dispatch(view.state.tr.insertText('!', 1 + required(view.state.doc.firstChild).content.size));
    expect(view.state.selection.head).toBe(active.from + 2 + 1);
    expect(required(activeOf(view)).dirty).toBe(false);
    expect(kernel.dirty).toBe(true);
    caret(view, 1);
    expect(activeOf(view)).toBeNull();
    expect(kernel.dirty).toBe(true);
    expect(kernel.getMarkdown()).toBe('前 **重点** 后!\n'); // 行尾独立 ! 后不接 [，按位置感知最小转义不再加多余反斜杠
  });

  it('编辑过的片段：移出后按内容判脏，序列化含新内容', () => {
    const { kernel, view } = mountKernel('前 **重点** 后\n');
    const inner = findText(view, '重点');
    caret(view, inner.from + 1);
    const active = required(activeOf(view));
    view.dispatch(view.state.tr.insertText('新', active.from + 2));
    expect(kernel.dirty).toBe(true);
    caret(view, 1);
    expect(activeOf(view)).toBeNull();
    expect(kernel.dirty).toBe(true);
    expect(kernel.getMarkdown()).toBe('前 **新重点** 后\n');
  });

  it('切换渲染模式 / 只读锁定：展开态先收起', () => {
    const { kernel, view, doc } = mountKernel('前 **重点** 后\n');
    const inner = findText(view, '重点');
    caret(view, inner.from + 1);
    kernel.setMode('md');
    expect(activeOf(view)).toBeNull();
    expect(view.state.doc.eq(doc)).toBe(true);
    kernel.setMode('wysiwyg');
    caret(view, inner.from + 1);
    expect(activeOf(view)).not.toBeNull();
    kernel.setReadOnly(true);
    expect(activeOf(view)).toBeNull();
    expect(view.state.doc.eq(doc)).toBe(true);
  });

  it('controller.collapse 同步收起视图里的活跃片段；没有活跃态时返回 false', () => {
    const { view } = mount('前 **重点** 后');
    const controller = new InlineRevealController();
    expect(controller.collapse(view)).toBe(false);
    const inner = findText(view, '重点');
    caret(view, inner.from + 1);
    expect(controller.collapse(view)).toBe(true);
    expect(activeOf(view)).toBeNull();
    expect(controller.cleanBaseDoc(view.state)).toBeNull();
  });
});

describe('inline-reveal 纯函数', () => {
  it('syntaxEdges：定界符长度（开头 / 结尾）', () => {
    expect(syntaxEdges('**重点**')).toEqual({ open: 2, close: 2 });
    expect(syntaxEdges('[官网](https://a.b)')).toEqual({ open: 1, close: 14 });
    expect(syntaxEdges('<u>下划</u>')).toEqual({ open: 3, close: 4 });
    expect(syntaxEdges('普通')).toEqual({ open: 0, close: 0 });
  });

  it('isClosedInlineSyntax：成对定界符与括号闭合', () => {
    expect(isClosedInlineSyntax('**重点**')).toBe(true);
    expect(isClosedInlineSyntax('**重点*')).toBe(false);
    expect(isClosedInlineSyntax('[官网](https://a.b)')).toBe(true);
    expect(isClosedInlineSyntax('[官网](https://a.b')).toBe(false);
    expect(isClosedInlineSyntax('`代码` **粗**')).toBe(true);
    expect(isClosedInlineSyntax('\\* 转义 \\*')).toBe(true);
    // 字面量不计：行内代码、链接地址、HTML 标签里的定界符与括号
    expect(isClosedInlineSyntax('`a ** b ( ~ c`')).toBe(true);
    expect(isClosedInlineSyntax('[维基](https://a.b/Foo_(bar)~x)')).toBe(true);
    expect(isClosedInlineSyntax('<a href="https://a.b/(~x)">维基</a>')).toBe(true);
    expect(isClosedInlineSyntax('`未闭合 **')).toBe(false);
  });

  it('parseInlineMarkdown：合法源码 → 行内片段；不支持的节点 → null', () => {
    const link = parseInlineMarkdown('[官网](https://example.com "标题")');
    expect(required(link).textBetween(0, required(link).size, ' ')).toBe('官网');
    expect(required(required(link).firstChild).marks.map(mark => [mark.type.name, mark.attrs.title])).toEqual([['link', '标题']]);
    expect(required(required(parseInlineMarkdown('==高亮==')).firstChild).marks.map(mark => mark.type.name)).toEqual(['highlight']);
    expect(required(required(parseInlineMarkdown('<u>下划</u>')).firstChild).marks.map(mark => mark.type.name)).toEqual(['underline']);
    expect(parseInlineMarkdown('$x$')).toBeNull();
    expect(parseInlineMarkdown('<script>x</script>')).toBeNull();
    expect(parseInlineMarkdown('')).toBeNull();
  });
});

describe('inlineRevealPlugin：大文档开销只与片段长度相关', () => {
  it('4000 段文档末尾的加粗片段：展开 + 收起远低于整篇序列化耗时，文档其余部分不动', () => {
    const paragraphs = Array.from({ length: 4000 }, (_, index) => `第 ${index} 段普通文字，足够长以便与片段区分。`).join('\n\n');
    const { view, doc } = mount(`${paragraphs}\n\n前 **重点** 后`);
    const inner = findText(view, '重点');
    const started = performance.now();
    caret(view, inner.from + 1);
    expect(activeOf(view)).not.toBeNull();
    caret(view, inner.from - 1);
    const elapsed = performance.now() - started;
    expect(view.state.doc.eq(doc)).toBe(true);
    const active = activeOf(view);
    expect(active).toBeNull();
    expect(elapsed).toBeLessThan(400);
  });
});

describe('inlineRevealPlugin：写回边界——跨软换行、代码内字面定界符、HTML 锚点、展开后的光标位置', () => {
  /** 在展开文本的末尾（收尾定界符之前）插入一段文字，模拟就地编辑。 */
  function typeAtRevealEnd(view: EditorView, text: string): void {
    const active = activeOf(view);
    if (!active) throw new Error('no active span');
    const { close } = syntaxEdges(view.state.doc.textBetween(active.from, active.to, '\n'));
    view.dispatch(view.state.tr.insertText(text, active.to - close));
  }

  /** 包含 needle 的文字节点的标记（名称 + 链接地址）。 */
  function marksOfText(view: EditorView, needle: string): Array<[string, unknown]> {
    let found: Array<[string, unknown]> | null = null;
    view.state.doc.descendants(node => {
      if (found) return false;
      if (node.isText && node.text?.includes(needle)) found = node.marks.map(mark => [mark.type.name, mark.attrs.href]);
      return !found;
    });
    if (!found) throw new Error(`text not found: ${needle}`);
    return found;
  }

  it('跨软换行的加粗：编辑后换行与标记都保留', () => {
    const { view } = mount('前 **第一行\n第二行** 后');
    const inner = findText(view, '第一行');
    caret(view, inner.from + 1);
    expect(view.state.doc.textBetween(required(activeOf(view)).from, required(activeOf(view)).to, '\n')).toBe('**第一行\n第二行**');
    typeAtRevealEnd(view, 'x');
    caret(view, 1);
    expect(activeOf(view)).toBeNull();
    expect(paragraphText(view)).toBe('前 第一行\n第二行x 后');
    expect(marksOfText(view, '第一行')).toEqual([['strong', undefined]]);
    expect(marksOfText(view, '第二行x')).toEqual([['strong', undefined]]);
  });

  it('展开文本被整体删空：收起不抛错，片段消失、撤销栈零新增', () => {
    const { view } = mount('前 **重点** 后');
    const inner = findText(view, '重点');
    caret(view, inner.from + 1);
    const active = required(activeOf(view));
    view.dispatch(view.state.tr.delete(active.from, active.to));
    caret(view, 1);
    expect(activeOf(view)).toBeNull();
    expect(paragraphText(view)).toBe('前  后');
    expect(undoDepth(view.state)).toBe(1); // 用户自己的删除可撤销；展开 / 收起不占撤销栈
  });

  it('行内代码里的字面定界符与括号：编辑后代码标记保留', () => {
    const { view } = mount('前 `a ** b ( ~ c` 后');
    const inner = findText(view, 'a ** b ( ~ c');
    caret(view, inner.from + 1);
    typeAtRevealEnd(view, 'x');
    caret(view, 1);
    expect(paragraphText(view)).toBe('前 a ** b ( ~ cx 后');
    expect(marksOfText(view, 'a ** b ( ~ cx')).toEqual([['code', undefined]]);
  });

  it('地址含圆括号的链接（writer 以 <a href> 写出）：编辑文字后链接与地址保留', () => {
    const href = 'https://en.wikipedia.org/wiki/Foo_(bar)';
    const { view } = mount(`前 [维基](${href}) 后`);
    const inner = findText(view, '维基');
    caret(view, inner.from + 1);
    expect(view.state.doc.textBetween(required(activeOf(view)).from, required(activeOf(view)).to, '\n')).toBe(`<a href="${href}">维基</a>`);
    typeAtRevealEnd(view, 'x');
    caret(view, 1);
    expect(paragraphText(view)).toBe('前 维基x 后');
    expect(marksOfText(view, '维基x')).toEqual([['link', href]]);
  });

  it('地址含 ~ 与圆括号的 Markdown 链接：编辑后链接与地址保留', () => {
    const href = 'http://a.b/~user(x)';
    const { view } = mount(`前 [页](${href}) 后`);
    const inner = findText(view, '页');
    caret(view, inner.from + 1);
    typeAtRevealEnd(view, 'x');
    caret(view, 1);
    expect(paragraphText(view)).toBe('前 页x 后');
    expect(marksOfText(view, '页x')).toEqual([['link', href]]);
  });

  it('syntaxEdges：<a href> 形式的链接按标签长度计定界', () => {
    const open = '<a href="https://a.b/(c)">';
    expect(syntaxEdges(`${open}维基</a>`)).toEqual({ open: open.length, close: 4 });
  });

  it('展开保持光标的相对位置：片段中间与开头都落在源码内对应处', () => {
    const { view } = mount('前 **重点内容** 后');
    const inner = findText(view, '重点内容');
    caret(view, inner.from + 2);
    expect(view.state.selection.head).toBe(required(activeOf(view)).from + 2 + 2);
    caret(view, 1);
    caret(view, inner.from);
    expect(view.state.selection.head).toBe(required(activeOf(view)).from + 2);
  });
});

describe('inlineRevealPlugin：伴随标记的可写性闸', () => {
  it('展开标记带着无法写回的伴随标记（text_color）：跳过就地展开，不产生展开态', () => {
    // writer 会把 text_color 写成 <span style="color:…">，但 parseInlineMarkdown 只读回无属性标签：
    // 就地展开再收起会让颜色退化成字面标签，必须整段跳过。
    const { view } = mount('<span style="color:red">前 **重点** 后</span>');
    const inner = findText(view, '重点');
    caret(view, inner.from + 1);
    expect(activeOf(view)).toBeNull();
    expect(view.dom.querySelector('.md-inline-syntax')).toBeNull();
    // 移出同样无事发生，文档保持原样
    caret(view, 1);
    expect(activeOf(view)).toBeNull();
  });

  it('展开标记带着可写回的伴随标记（underline）：照常就地展开；未编辑移出无损还原', () => {
    const { view, doc } = mount('前 **<u>重点</u>** 后');
    const inner = findText(view, '重点');
    caret(view, inner.from + 1);
    const active = activeOf(view);
    expect(active).not.toBeNull();
    expect(view.state.doc.textBetween(required(active).from, required(active).to, '\n')).toBe('**<u>重点</u>**');
    caret(view, 1); // 移到片段之前，触发收起（移到紧邻处会被同一事务再展开，见「片段边界」用例）
    expect(activeOf(view)).toBeNull();
    expect(view.state.doc.eq(doc)).toBe(true);
    expect(undoDepth(view.state)).toBe(0);
  });

  it('行内代码与链接就地编辑收起后：一次撤销回到原标记、一次重做回到编辑后标记，不破坏前序历史', () => {
    const { view, doc } = mount('Inline `codeMark` and a [cardLinkText](https://example.com/card) here.\n\n```ts\nconst line = 1;\n```\n');
    const code = findText(view, 'codeMark');
    caret(view, code.to);
    const activeCode = required(activeOf(view));
    view.dispatch(view.state.tr.insertText('PASTED', activeCode.to - 1));
    caret(view, 1);
    expect(serializeMarkdown(view.state.doc)).toContain('`codeMarkPASTED`');
    expect(undo(view.state, tr => view.dispatch(tr))).toBe(true);
    expect(serializeMarkdown(view.state.doc)).toBe(serializeMarkdown(doc));
    expect(redo(view.state, tr => view.dispatch(tr))).toBe(true);
    expect(serializeMarkdown(view.state.doc)).toContain('`codeMarkPASTED`');

    const link = findText(view, 'cardLinkText');
    caret(view, link.to);
    const activeLink = required(activeOf(view));
    const labelEnd = activeLink.from + 1 + 'cardLinkText'.length;
    view.dispatch(view.state.tr.insertText('PASTED', labelEnd));
    caret(view, 1);
    expect(serializeMarkdown(view.state.doc)).toContain('[cardLinkTextPASTED](https://example.com/card)');
    expect(undo(view.state, tr => view.dispatch(tr))).toBe(true);
    expect(serializeMarkdown(view.state.doc)).toContain('[cardLinkText](https://example.com/card)');
    expect(serializeMarkdown(view.state.doc)).toContain('`codeMarkPASTED`');
    expect(redo(view.state, tr => view.dispatch(tr))).toBe(true);
    expect(serializeMarkdown(view.state.doc)).toContain('[cardLinkTextPASTED](https://example.com/card)');
    // 连续撤销回到初始文档，代码块内容完好无损
    for (let i = 0; i < 5 && undoDepth(view.state) > 0; i++) undo(view.state, tr => view.dispatch(tr));
    expect(serializeMarkdown(view.state.doc)).toBe(serializeMarkdown(doc));
  });
});
