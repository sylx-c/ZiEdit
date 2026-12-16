// @vitest-environment jsdom
// 组合格式（承接旧 ac-007-format-combo 的 IR 用例，载体换成统一 PM 内核）：空选区连按 bold+italic 后输入得到粗斜体；
// 待输入态再按一次同一格式取消该格式；已生效格式内叠加；末尾按格式键退出该格式；全部取消后输入为纯文本。
import { required } from './required';
import { afterEach, describe, expect, it } from 'vitest';
import { TextSelection } from 'prosemirror-state';
import type { Node as ProseMirrorNode } from 'prosemirror-model';
import { markdownInputPlugins } from '../src/markdown-view/pm/input-rules';
import { parseMarkdown } from '../src/markdown-view/pm/markdown-parser';
import { writeMarkdown } from '../src/markdown-view/pm/markdown-writer';
import { MarkdownKernel } from '../src/markdown-view/pm/kernel';
import { runMarkdownFormat } from '../src/markdown-view/pm/format';
import type { MdFormatCmd } from '../src/markdown-view/mdformat';

const kernels: MarkdownKernel[] = [];
afterEach(() => { kernels.splice(0).forEach(kernel => { kernel.destroy(); }); document.body.replaceChildren(); });

function mount(source: string) {
  const host = document.createElement('div');
  document.body.append(host);
  const kernel = new MarkdownKernel({ mode: 'wysiwyg', source, doc: parseMarkdown(source), write: writeMarkdown, plugins: markdownInputPlugins() });
  kernels.push(kernel);
  const view = kernel.mount(host);
  // 光标落到正文末尾（空选区）
  view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, view.state.doc.content.size - 1)));
  return { kernel, view };
}
const fmt = (view: MarkdownKernel['view'], cmd: MdFormatCmd): boolean => runMarkdownFormat(required(view), cmd);
const type = (view: MarkdownKernel['view'], text: string): void => required(view).dispatch(required(view).state.tr.insertText(text).setMeta('userEvent', 'input.type'));
/** 文档正文（去掉首尾结构）序列化后的 Markdown。
 *  空源文本 = 全新草稿：序列化按通用文本惯例带末尾换行（末尾换行保持契约），故 mount('') 的用例期望值以 \n 结尾。 */
const md = (kernel: MarkdownKernel): string => kernel.getMarkdown();
/** 结构摘要：逐文本节点的「文字 + 标记名（排序）」——标记在节点上的存储顺序不影响语义。 */
const shape = (doc: ProseMirrorNode): unknown[] => {
  const out: unknown[] = [];
  doc.descendants(node => { if (node.isText) out.push([node.text, node.marks.map(mark => mark.type.name).sort()]); return true; });
  return out;
};

describe('组合格式：待输入态与已生效格式的叠加/取消', () => {
  it('空选区连按粗体+斜体后输入，得到粗斜体且无模板残留', () => {
    const { kernel, view } = mount('正文');
    expect(fmt(view, 'bold')).toBe(true);
    expect(fmt(view, 'italic')).toBe(true);
    type(view, '粗斜');
    expect(md(kernel)).toBe('正文***粗斜***');
  });
  it('待输入态再按一次同一格式取消该格式，其余保留', () => {
    const { kernel, view } = mount('');
    fmt(view, 'bold'); fmt(view, 'italic'); fmt(view, 'bold');
    type(view, 'x');
    expect(md(kernel)).toBe('*x*\n');
  });it('已生效粗体末尾按斜体：后续输入为粗斜体（已输入内容不回溯改写）', () => {
    const { kernel, view } = mount('');
    fmt(view, 'bold');
    type(view, 'abc');
    expect(md(kernel)).toBe('**abc**\n');
    fmt(view, 'italic');
    type(view, 'd');
    expect(md(kernel)).toBe('**abc*d***\n'); // d 同时带粗体与斜体；写出的 Markdown 重解析后结构相同
    expect(shape(parseMarkdown(md(kernel)))).toEqual(shape(view.state.doc));
  });
  it('粗斜体末尾按粗体退出粗体，后续输入仅斜体，已输入内容不被解除', () => {
    const { kernel, view } = mount('');
    fmt(view, 'bold'); fmt(view, 'italic');
    type(view, 'abc');
    expect(md(kernel)).toBe('***abc***\n');
    fmt(view, 'bold');
    expect(md(kernel)).toBe('***abc***\n'); // 不改已输入内容
    type(view, 'd');
    expect(md(kernel)).toBe('***abc****d*\n');
    expect(shape(parseMarkdown(md(kernel)))).toEqual(shape(view.state.doc));
    // 撤销归统一 history（ac-018-writing-matrix 锁）：连续输入按 PM 历史成组，这里不单独断言
  });
  it('粗体+删除线组合嵌套定界符', () => {
    const { kernel, view } = mount('');
    fmt(view, 'bold'); fmt(view, 'strike');
    type(view, 's');
    expect(md(kernel)).toBe('**~~s~~**\n');
  });
  it('待输入态全部取消后输入为纯文本', () => {
    const { kernel, view } = mount('');
    fmt(view, 'bold'); fmt(view, 'italic'); fmt(view, 'italic'); fmt(view, 'bold');
    type(view, 'plain');
    expect(md(kernel)).toBe('plain\n');
  });
});
