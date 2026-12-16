// @vitest-environment jsdom
/// <reference types="vite/client" />
// US3 T032/T039：代码块 NodeView（contracts/markdown-editor.md §6、research.md §R07）。
// PM 的 code_block 是唯一持久数据源；NodeView 没有 contentDOM；CM 子实例懒挂、无独立历史/查找/保存；
// CM 变更即时映射为单个 PM 事务（实时 getPos、updating 防回环）；只读保留选择复制、禁改语言与内容。
import { required } from './required';
import { readGlobalStyles } from './styles-source';
import { afterEach, describe, expect, it, vi, type Mock } from 'vitest';
import { EditorState, TextSelection } from 'prosemirror-state';
import { EditorView } from 'prosemirror-view';
import { EditorView as CodeMirrorView } from '@codemirror/view';
import type { Node as ProseMirrorNode } from 'prosemirror-model';
import { markdownSchema as schema } from '../src/markdown-view/pm/schema';
import { codeBlockCopyText, codeBlockPlugin, CodeBlockNodeView, codeChunkLineCount, codeChunkRanges, CODE_CHUNK_OFFSCREEN_CLASS, highlightedFragment, normalizeCodeLanguage, type CodeNodeViewOptions } from '../src/markdown-view/pm/nodeviews/code';
import type { CodeEditorHandle, CodeEditorHooks } from '../src/markdown-view/pm/nodeviews/code-cm';
import { codeLanguageExtensions, mountCodeEditor, workerLanguageExtensions } from '../src/markdown-view/pm/nodeviews/code-cm';
import { __pendingCodeWorkerRequestsForTest, __resetCodeWorkerClientForTest, WORKER_REPLY_TIMEOUT_MS } from '../src/markdown-view/code-worker-client';
import type { CodeToken } from '../src/markdown-view/code-tokens';
import { EditorState as CodeMirrorState } from '@codemirror/state';
import { t } from '../src/common/i18n';
import CODE_STYLES from '../src/markdown-view/pm/styles.css?raw';
const SHELL_STYLES = readGlobalStyles();
import { codeLanguage } from '../src/markdown-view/code-tokens';

const p = (text: string) => schema.node('paragraph', null, schema.text(text));
const code = (text: string, lang = 'ts') => schema.node('code_block', { lang }, text ? schema.text(text) : undefined);
const flush = async (): Promise<void> => { for (let i = 0; i < 6; i++) await Promise.resolve(); };
// jsdom 没有 hit-testing / Range 几何：PM 的指针处理与 scrollIntoView 需要这些接口存在
Object.defineProperty(document, 'elementFromPoint', { value: () => null, configurable: true });
Range.prototype.getClientRects = () => [] as unknown as DOMRectList;
Range.prototype.getBoundingClientRect = () => new DOMRect() as DOMRect;

interface FakeHandle extends CodeEditorHandle {
  text: string;
  destroyed: boolean;
  applied: Array<{ from: number; to: number; insert: string }>;
  selections: Array<[number, number]>;
  languages: Array<readonly unknown[]>;
  focus: Mock<(point?: { x: number; y: number }) => void>;
  setSelection: Mock<(anchor: number, head: number) => void>;
  applyChanges: Mock<(changes: ReadonlyArray<{ from: number; to: number; insert: string }>) => void>;
  setEditable: Mock<(editable: boolean) => void>;
  setLanguage: Mock<(extensions: readonly unknown[]) => void>;
  isBoundaryKey: Mock<(event: KeyboardEvent) => boolean>;
  destroy: Mock<() => void>;
}
function fakeHandle(text: string): FakeHandle {
  const handle: FakeHandle = {
    text, destroyed: false, applied: [], selections: [], languages: [],
    focus: vi.fn<(point?: { x: number; y: number }) => void>(),
    setSelection: vi.fn<(anchor: number, head: number) => void>((anchor, head) => { handle.selections.push([anchor, head]); }),
    applyChanges: vi.fn<(changes: ReadonlyArray<{ from: number; to: number; insert: string }>) => void>((changes) => {
      for (const change of changes) handle.text = handle.text.slice(0, change.from) + change.insert + handle.text.slice(change.to);
      handle.applied.push(...changes);
    }),
    setEditable: vi.fn<(editable: boolean) => void>(),
    setLanguage: vi.fn<(extensions: readonly unknown[]) => void>((extensions) => { handle.languages.push(extensions); }),
    isBoundaryKey: vi.fn<(event: KeyboardEvent) => boolean>(() => false),
    destroy: vi.fn<() => void>(() => { handle.destroyed = true; }),
    docText: () => handle.text,
  };
  return handle;
}

const mounted: EditorView[] = [];
afterEach(() => {
  mounted.splice(0).forEach(view => { view.destroy(); });
  document.body.replaceChildren();
  vi.unstubAllGlobals();
  __resetCodeWorkerClientForTest();
  vi.restoreAllMocks();
});

/** 真实 PM 视图 + 代码块 NodeView 插件；CM 子实例以替身句柄替代（真实桥接另测）。 */
function mount(doc: ProseMirrorNode, opts: { editable?: boolean } & CodeNodeViewOptions = {}) {
  const host = document.createElement('div');
  document.body.append(host);
  const hooks: CodeEditorHooks[] = [];
  const handles: FakeHandle[] = [];
  const mountEditor = vi.fn((_host: HTMLElement, text: string, hooks_: CodeEditorHooks) => {
    hooks.push(hooks_);
    const handle = fakeHandle(text);
    handles.push(handle);
    return handle;
  });
  const view = new EditorView(host, {
    state: EditorState.create({
      schema,
      doc,
      plugins: [codeBlockPlugin({ mountEditor, loadLanguage: async () => [], ...opts })],
    }),
    editable: () => opts.editable !== false,
  });
  mounted.push(view);
  const node = () => required(view.state.doc.nodeAt(CODE_POS));
  const nodeDom = () => view.nodeDOM(CODE_POS) as HTMLElement;
  /** PM 把 NodeView 实例挂在 desc.spec 上（CustomNodeViewDesc）。 */
  const nodeView = () => required((view as unknown as { docView: { children: Array<{ spec?: unknown }> } }).docView.children
    .map(child => child.spec).find((item): item is CodeBlockNodeView => item instanceof CodeBlockNodeView));
  return { view, host, hooks, handles, mountEditor, node, nodeDom, nodeView };
}

const CODE_POS = 8; // paragraph 'before' 节点占 0..8（nodeSize 8），code_block 自 8 起
const doc = () => schema.node('doc', null, [p('before'), code('const a = 1;\nconst b = 2;', 'ts'), p('after')]);

describe('代码块 NodeView：只读阅读面', () => {
  it('静态 <pre> 承载代码文本，可选可复制；点击不挂 CM，语言不可改', () => {
    const { nodeDom } = mount(doc(), { editable: false });
    const dom = nodeDom();
    expect(dom.classList.contains('is-readonly')).toBe(true);
    expect(dom.querySelector('.md-code-static')?.textContent).toBe('const a = 1;\nconst b = 2;');
    expect((dom.querySelector('.md-code-language') as HTMLInputElement).readOnly).toBe(true);
    expect((dom.querySelector('.md-code-language') as HTMLInputElement).value).toBe('ts');
    // 工具条是控件不是内容：复制按钮与警示标的文字不进选区（拖选跨过代码块时曾把「复制」带进「复制选区」的文本）
    for (const selector of ['.md-code-copy', '.md-code-editor-error']) {
      expect((dom.querySelector(selector) as HTMLElement).style.userSelect).toBe('none');
    }
    required(dom.querySelector('.md-code-editor-host')).dispatchEvent(new MouseEvent('mousedown', { bubbles: true, clientX: 3, clientY: 4 }));
    expect(dom.querySelector('.cm-editor')).toBeNull();
  });

  it('一键复制：取值只来自 PM 节点文本（不从 DOM），已终止围栏以行尾结束；成功/失败如实反馈', async () => {
    const copyText = vi.fn(async (_text: string) => true);
    const { nodeDom, mountEditor } = mount(doc(), { editable: false, copyText, highlight: async () => [] });
    const button = required(nodeDom().querySelector<HTMLButtonElement>('.md-code-copy'));
    expect(button.textContent).toBe(t('md.code.copy'));
    button.click();
    await flush();
    expect(copyText).toHaveBeenCalledExactlyOnceWith('const a = 1;\nconst b = 2;\n');
    expect(button.dataset.copyState).toBe('copied');
    expect(button.textContent).toBe(t('md.code.copied'));
    expect(mountEditor).not.toHaveBeenCalled();
    // 失败：返回 false 与抛错都如实标记，不伪报成功
    copyText.mockResolvedValueOnce(false);
    button.click();
    await flush();
    expect(button.dataset.copyState).toBe('error');
    expect(button.textContent).toBe(t('md.code.copyFailed'));
    copyText.mockRejectedValueOnce(new Error('clipboard busy'));
    button.click();
    await flush();
    expect(button.dataset.copyState).toBe('error');
  });

  it('codeBlockCopyText：空块为空串；已含行尾不重复追加', () => {
    expect(codeBlockCopyText(code(''))).toBe('');
    expect(codeBlockCopyText(code('x\n'))).toBe('x\n');
    expect(codeBlockCopyText(code('x'))).toBe('x\n');
  });

  it('复制按钮仍在右上工具条，语言控件全部在右下底栏；复制值只有代码、不含控件文字', async () => {
    const copyText = vi.fn(async (_text: string) => true);
    const { nodeDom } = mount(doc(), { editable: false, copyText, highlight: async () => [] });
    const card = nodeDom();
    const toolbar = required(card.querySelector<HTMLElement>('.md-code-toolbar'));
    const footer = required(card.querySelector<HTMLElement>('.md-code-footer'));
    // 文档流顺序：卡片（边框盒内是右上悬浮条 → 代码宿主）→ 卡片下方的右下底栏（在边框盒与横向滚动条之外）
    expect([...card.children].map(child => child.className)).toEqual(['md-code-box', 'md-code-footer']);
    expect([...required(card.firstElementChild).children].map(child => child.className)).toEqual(['md-code-toolbar', 'md-code-editor-host']);
    expect(toolbar.querySelector('.md-code-copy')).not.toBeNull();
    expect(toolbar.querySelector('.md-code-language, .md-code-lang-menu')).toBeNull();
    expect(footer.querySelector('.md-code-language')).not.toBeNull();
    expect(footer.querySelector('.md-code-lang-menu')).not.toBeNull();
    expect(footer.contentEditable).toBe('false');
    required(toolbar.querySelector<HTMLButtonElement>('.md-code-copy')).click();
    await flush();
    expect(copyText).toHaveBeenCalledExactlyOnceWith('const a = 1;\nconst b = 2;\n');
    const copied = copyText.mock.calls[0][0];
    expect(copied).not.toContain(t('md.code.copy'));
    expect(copied).not.toContain('ts');
  });

  it('末尾换行只写 data-trailing-nl 属性补行：静态 textContent 不增字符，文本更新后属性同步', () => {
    const { view, nodeDom, node } = mount(schema.node('doc', null, [p('before'), code('a\nb\n')]), { editable: false, highlight: async () => [] });
    const pre = required(nodeDom().querySelector<HTMLElement>('.md-code-static'));
    expect(pre.dataset.trailingNl).toBe('1');
    expect(pre.textContent).toBe('a\nb\n');
    expect(pre.textContent).toHaveLength(4);
    view.dispatch(view.state.tr.replaceWith(CODE_POS + 1, CODE_POS + 1 + node().content.size, schema.text('a\nb')));
    expect(pre.dataset.trailingNl).toBeUndefined();
    expect(pre.textContent).toBe('a\nb');
  });

  /** 解析 pm/styles.css 原文里的样式规则：jsdom 不解析 var()/calc() 的计算值，这里核对声明本身。 */
  function styleRules(): CSSStyleRule[] {
    const style = document.createElement('style');
    style.textContent = CODE_STYLES;
    document.head.append(style);
    try {
      return [...required(style.sheet).cssRules].filter((rule): rule is CSSStyleRule => rule.type === CSSRule.STYLE_RULE);
    } finally {
      style.remove();
    }
  }

  it('双态几何同源：静态 <pre> 与内嵌 CM 由同一组令牌驱动，空块与尾换行只加样式钩子', () => {
    const rules = styleRules();
    const ruleOf = (selector: string): CSSStyleRule => {
      const found = rules.filter(rule => rule.selectorText.split(',').map(part => part.trim()).includes(selector)).at(-1);
      expect(found, selector).toBeTruthy();
      return required(found);
    };
    const prose = ruleOf('.md-prose').style;
    expect(prose.getPropertyValue('--md-code-fs')).toContain('var(--md-fs-pm,15px)');
    expect(prose.getPropertyValue('--md-code-fs')).toContain('13/15');
    // jsdom 的样式表解析不展开 @supports 块：基础规则里是给不支持 round() 的渲染内核的回退值，
    // 整像素锁定写在紧随其后的 @supports 块里，从样式原文核对。
    expect(prose.getPropertyValue('--md-code-lh')).toContain('calc(var(--md-code-fs)');
    expect(CODE_STYLES).toMatch(
      /@supports \(height:round\(nearest,1px,1px\)\)\{\s*\.md-prose\{--md-code-lh:round\(nearest,calc\(var\(--md-code-fs\) \* 1\.6\),1px\)\}/,
    );
    expect(prose.getPropertyValue('--md-code-py')).toBe('14px');
    expect(prose.getPropertyValue('--md-code-px')).toBe('16px');
    expect(prose.getPropertyValue('--md-code-pr')).toBe('68px');
    expect(prose.getPropertyValue('--md-code-footer-h')).toBe('24px');
    const staticFont = ruleOf('.md-prose .md-code-static').style;
    expect(staticFont.fontFamily).toBe('var(--mono)');
    expect(staticFont.fontSize).toBe('var(--md-code-fs)');
    expect(staticFont.lineHeight).toBe('var(--md-code-lh)');
    const staticBox = ruleOf('.md-code-static').style;
    expect(staticBox.minHeight).toBe('calc(var(--md-code-lh) + var(--md-code-py) * 2)');
    expect(staticBox.scrollbarWidth).toBe('thin');
    const scroller = ruleOf('.md-prose .md-code-editor-host .cm-scroller').style;
    expect(scroller.padding).toBe('var(--md-code-py) var(--md-code-pr) var(--md-code-py) var(--md-code-px)');
    expect(scroller.padding).toBe(staticBox.padding); // 两态同一串令牌：字号/行高/内边距逐项相等由构造保证
    expect(scroller.fontSize).toBe('var(--md-code-fs)');
    expect(scroller.lineHeight).toBe('var(--md-code-lh)');
    expect(scroller.scrollbarWidth).toBe('thin');
    expect(scroller.overflowX).toBe('auto');
    expect(scroller.overflowY).toBe('hidden');
    expect(ruleOf('.md-prose .md-code-editor-host .cm-content').style.padding).toBe('0px');
    expect(ruleOf('.md-prose .md-code-editor-host .cm-line').style.padding).toBe('0px');
    expect(ruleOf('.md-prose .md-code-editor-host .cm-line').style.lineHeight).toBe('var(--md-code-lh)');
    expect(ruleOf('.md-prose .md-code-editor-host .cm-editor').style.height).toBe('auto');
    expect(ruleOf('.md-code-static[data-trailing-nl="1"]::after').style.getPropertyValue('content')).toContain('\u200b');
    expect(ruleOf('.md-code-toolbar').style.userSelect).toBe('none');
    expect(ruleOf('.md-code-footer').style.height).toBe('var(--md-code-footer-h)');
    expect(ruleOf('.md-code-footer').style.userSelect).toBe('none');
    expect(ruleOf('.md-code-lang-menu.is-above').style.bottom).toBe('calc(100% + 4px)');
    expect(ruleOf('.md-code-node.is-lang-open').style.zIndex).toBe('10');
  });

  it('外部内容变化：未挂 CM 时同步静态文本', () => {
    const { view, nodeDom, node } = mount(doc(), { editable: false });
    view.dispatch(view.state.tr.replaceWith(CODE_POS + 1, CODE_POS + 1 + node().content.size, schema.text('changed')));
    expect(nodeDom().querySelector('.md-code-static')?.textContent).toBe('changed');
  });

  it('静态 <pre> 的离线着色：语言按高亮器口径归一（sh → bash），token 只变成带 class 的 span 文本节点，源码不拼 HTML', async () => {
    const highlight = vi.fn(async (_language: string, _source: string): Promise<readonly CodeToken[]> =>
      [{ from: 0, to: 4, classes: 'hljs-built_in' }, { from: 5, to: 12, classes: 'hljs-string' }, { from: 2, to: 999, classes: 'hljs-bad' }]);
    const { nodeDom } = mount(schema.node('doc', null, [p('before'), code('echo "$HOME"', 'sh')]), { editable: false, highlight });
    await flush();
    expect(highlight).toHaveBeenCalledExactlyOnceWith(
      'bash',
      'echo "$HOME"',
      expect.objectContaining({ priority: 'visible', signal: expect.any(AbortSignal) }),
    );
    const pre = required(nodeDom().querySelector('.md-code-static'));
    expect(pre.textContent).toBe('echo "$HOME"'); // 文本逐字不变
    expect([...pre.querySelectorAll('code > span')].map(span => [span.className, span.textContent])).toEqual([
      ['hljs-built_in', 'echo'], ['hljs-string', '"$HOME"'],
    ]); // 越界 token 被忽略
    expect(pre.querySelector('img, script')).toBeNull();
  });

  it('迟到的着色结果不落到已变化的文本 / 已换的语言 / 已销毁的节点上；纯文本语言不请求', async () => {
    const replies: Array<(tokens: readonly CodeToken[]) => void> = [];
    const highlight = vi.fn(() => new Promise<readonly CodeToken[]>(resolve => { replies.push(resolve); }));
    const { view, nodeDom, node } = mount(schema.node('doc', null, [p('before'), code('echo a', 'bash')]), { editable: false, highlight });
    await flush();
    expect(highlight).toHaveBeenCalledTimes(1);
    view.dispatch(view.state.tr.replaceWith(CODE_POS + 1, CODE_POS + 1 + node().content.size, schema.text('echo b')));
    await flush();
    expect(highlight).toHaveBeenCalledTimes(2); // 新文本重新请求
    replies[0]([{ from: 0, to: 4, classes: 'hljs-built_in' }]); // 旧结果迟到
    await flush();
    expect(nodeDom().querySelector('.md-code-static code > span')).toBeNull();
    replies[1]([{ from: 0, to: 4, classes: 'hljs-built_in' }]);
    await flush();
    expect(nodeDom().querySelector('.md-code-static code > span')?.textContent).toBe('echo');
    // 换成纯文本语言：清空着色且不再请求
    view.dispatch(view.state.tr.setNodeMarkup(CODE_POS, undefined, { lang: 'text' }));
    await flush();
    expect(nodeDom().querySelector('.md-code-static code > span')).toBeNull();
    expect(highlight).toHaveBeenCalledTimes(2);
  });

  it('codeChunkRanges：按行切块、块尾换行留在块内；不足一块与末尾无换行都逐字覆盖', () => {
    expect(codeChunkRanges('a\nb\nc', 2)).toEqual([[0, 4], [4, 5]]);
    expect(codeChunkRanges('a\nb\n', 2)).toEqual([[0, 4]]);
    expect(codeChunkRanges('abc', 200)).toEqual([[0, 3]]);
    expect(codeChunkRanges('', 200)).toEqual([]);
  });

  it('codeChunkLineCount：块尾换行结束最后一行、不另起空行；空行与无换行的末块都算一行', () => {
    const text = 'a\nb\n\n c\nd';
    expect(codeChunkLineCount(text, 0, 4)).toBe(2); // "a\nb\n"
    expect(codeChunkLineCount(text, 4, text.length)).toBe(3); // "\n c\nd"：空行、 c、d
    expect(codeChunkLineCount(text, 4, 5)).toBe(1); // 单独一个换行是一个空行
    expect(codeChunkLineCount('abc', 0, 3)).toBe(1);
    expect(codeChunkLineCount('a\nb\nc', 0, 5)).toBe(codeChunkRanges('a\nb\nc', 2).reduce((sum, [from, to]) => sum + codeChunkLineCount('a\nb\nc', from, to), 0)); // 各块行数之和 = 整段行数
  });

  it('highlightedFragment：token 截到 [from, to) 与前一个 token 的终点，间隙是纯文本，拼起来逐字等于原文', () => {
    const fragment = highlightedFragment(document, 'abcdefghij',
      [{ from: 1, to: 3, classes: 'a' }, { from: 2, to: 6, classes: 'b' }, { from: 9, to: 40, classes: 'c' }], 1, 9);
    expect([...fragment.childNodes].map(node => [node.nodeName, node.textContent])).toEqual([['SPAN', 'bc'], ['SPAN', 'def'], ['#text', 'ghi']]);
  });

  /** 大代码块夹具：每行一个关键字与一个字符串，行数超过一块（200 行）且总长超过小块上限（8KiB）。 */
  function largeCode(lines: number) {
    let text = '';
    const tokens: CodeToken[] = [];
    for (let line = 0; line < lines; line++) {
      const start = text.length;
      text += `const v${line} = 's${line}';\n`;
      const open = text.indexOf("'", start);
      tokens.push({ from: start, to: start + 5, classes: 'hljs-keyword' }, { from: open, to: text.indexOf("'", open + 1) + 1, classes: 'hljs-string' });
    }
    return { text, tokens };
  }
  const frames = async (count: number): Promise<void> => {
    for (let frame = 0; frame < count; frame++) await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
  };

  it('大代码块：先按行分块放纯文本，着色只落在视口内的分块——视口外保持单个文本节点，无障碍节点不随代码体积增长', async () => {
    const { text, tokens } = largeCode(450);
    const window: { range: [number, number] | null } = { range: [0, 1] };
    const highlight = vi.fn(async () => tokens);
    const { nodeDom } = mount(schema.node('doc', null, [p('before'), code(text, 'js')]), { editable: false, highlight, measureWindow: () => window.range });
    await flush();
    const pre = required(nodeDom().querySelector('.md-code-static'));
    const chunks = () => [...pre.querySelectorAll<HTMLElement>('code > .md-code-chunk')];
    const keywordCount = (chunk: HTMLElement) => chunk.querySelectorAll('.hljs-keyword').length;
    expect(highlight).toHaveBeenCalledTimes(1);
    expect(chunks()).toHaveLength(3); // 450 行 = 200 + 200 + 50
    expect(chunks().map(chunk => chunk.textContent).join('')).toBe(text);
    expect(pre.textContent).toBe(text); // 选择、复制与 update() 的文本比较不受分块影响
    expect(chunks().map(keywordCount)).toEqual([200, 200, 0]);
    expect(chunks()[2].childElementCount).toBe(0);
    expect(pre.querySelectorAll('span:not(.md-code-chunk)').length).toBeLessThan(tokens.length); // 没有整块铺满
  });

  it('大代码块的视口窗口：新进入视口的分块着色，离开的分块还原成纯文本——滚过整块后节点数不累积', async () => {
    const { text, tokens } = largeCode(450);
    const window: { range: [number, number] | null } = { range: [0, 1] };
    const { nodeDom } = mount(schema.node('doc', null, [p('before'), code(text, 'js')]), { editable: false, highlight: async () => tokens, measureWindow: () => window.range });
    await flush();
    const pre = required(nodeDom().querySelector('.md-code-static'));
    const chunks = () => [...pre.querySelectorAll<HTMLElement>('code > .md-code-chunk')];
    const keywordCount = (chunk: HTMLElement) => chunk.querySelectorAll('.hljs-keyword').length;
    expect(chunks().map(keywordCount)).toEqual([200, 200, 0]);
    window.range = [2, 2];
    document.dispatchEvent(new Event('scroll'));
    await frames(3);
    expect(chunks().map(keywordCount)).toEqual([0, 0, 50]); // 第三块 50 行
    expect(chunks()[0].childElementCount).toBe(0);
    expect(pre.textContent).toBe(text);
    // 整块滚出视口：已着色的分块全部还原
    window.range = null;
    document.dispatchEvent(new Event('scroll'));
    await frames(3);
    expect(chunks().map(keywordCount)).toEqual([0, 0, 0]);
  });

  it('大代码块的排版窗口：分块从离屏起步（不排版、占位高度 = 行数 × 行高、文本留在 DOM），进入窗口亮出、离开收回；选区端点所在的分块保持排版', async () => {
    const { text, tokens } = largeCode(450);
    const window: { range: [number, number] | null } = { range: null };
    // jsdom 没有排版：静态区的 line-height 计算值给定（真机为 13px × 1.6）
    const real = globalThis.getComputedStyle.bind(globalThis);
    vi.spyOn(globalThis, 'getComputedStyle').mockImplementation(element => element.classList.contains('md-code-static')
      ? { lineHeight: '20.8px' } as CSSStyleDeclaration : real(element));
    const { nodeDom } = mount(schema.node('doc', null, [p('before'), code(text, 'js')]), { editable: false, highlight: async () => tokens, measureWindow: () => window.range });
    await flush();
    const pre = required(nodeDom().querySelector('.md-code-static'));
    const chunks = () => [...pre.querySelectorAll<HTMLElement>('code > .md-code-chunk')];
    const offscreen = () => chunks().map(chunk => chunk.classList.contains(CODE_CHUNK_OFFSCREEN_CLASS));
    const heights = () => chunks().map(chunk => chunk.style.height);
    const keywordCount = (chunk: HTMLElement) => chunk.querySelectorAll('.hljs-keyword').length;
    const keywordCounts = () => chunks().map(keywordCount);
    // 整块不在视口里：三块都不排版，占位高度 200 / 200 / 50 行 × 20.8px；文本仍在 DOM 里，逐字等于原文
    expect(offscreen()).toEqual([true, true, true]);
    expect(heights()).toEqual(['4160px', '4160px', '1040px']);
    expect(chunks().every(chunk => chunk.childElementCount === 0)).toBe(true);
    expect(pre.textContent).toBe(text);
    // 着色窗口 [0, 1]：排版窗口多留一块，三块都排版；只有窗口里的两块着色
    window.range = [0, 1];
    document.dispatchEvent(new Event('scroll'));
    await frames(3);
    expect(offscreen()).toEqual([false, false, false]);
    expect(heights()).toEqual(['', '', '']);
    expect(keywordCounts()).toEqual([200, 200, 0]);
    // 窗口移到末块：第 0 块出了排版窗口——先还原成单个文本节点再停掉排版；第 1 块在排版窗口内、着色窗口外，保持纯文本
    window.range = [2, 2];
    document.dispatchEvent(new Event('scroll'));
    await frames(3);
    expect(offscreen()).toEqual([true, false, false]);
    expect(heights()[0]).toBe('4160px');
    expect(chunks()[0].childElementCount).toBe(0);
    expect(keywordCounts()).toEqual([0, 0, 50]);
    // 选区端点落在第 1 块里：窗口整个离开后它也不收走（收走就画不出选区），其余分块照常离屏
    required(document.getSelection()).collapse(chunks()[1].firstChild, 3);
    window.range = null;
    document.dispatchEvent(new Event('scroll'));
    await frames(3);
    expect(offscreen()).toEqual([true, false, true]);
    expect(keywordCounts()).toEqual([0, 0, 0]);
    // 选区撤掉后再滚一次：钉住的分块收回
    required(document.getSelection()).removeAllRanges();
    document.dispatchEvent(new Event('selectionchange'));
    await frames(3);
    expect(offscreen()).toEqual([true, true, true]);
    expect(heights()).toEqual(['4160px', '4160px', '1040px']);
    expect(pre.textContent).toBe(text);
  });

  it('节点视图在脱离文档的片段里构造时取不到行高（计算样式里没有作者样式）：挂进文档后的第一次窗口计算补上占位高度并亮出视口附近的分块', async () => {
    const { text, tokens } = largeCode(450);
    const window: { range: [number, number] | null } = { range: [0, 1] };
    const real = globalThis.getComputedStyle.bind(globalThis);
    // Chromium 实测：没挂进文档的元素 getComputedStyle 返回空串；挂上之后才有 13px × 1.6
    vi.spyOn(globalThis, 'getComputedStyle').mockImplementation(element => element.isConnected && element.classList.contains('md-code-static')
      ? { lineHeight: '20.8px' } as CSSStyleDeclaration : real(element));
    // ProseMirror 先在脱离文档的片段里建好整棵视图再挂上去：构造时 host 还不在文档里（没挂上就没有几何，量不出窗口）
    const host = document.createElement('div');
    const view = new EditorView(host, {
      state: EditorState.create({
        schema,
        doc: schema.node('doc', null, [p('before'), code(text, 'js')]),
        plugins: [codeBlockPlugin({ highlight: async () => tokens, measureWindow: () => host.isConnected ? window.range : null })],
      }),
      editable: () => false,
    });
    mounted.push(view);
    const chunks = () => [...view.dom.querySelectorAll<HTMLElement>('code > .md-code-chunk')];
    const keywordCounts = () => chunks().map(chunk => chunk.querySelectorAll('.hljs-keyword').length);
    expect(chunks()).toHaveLength(3);
    expect(chunks().every(chunk => chunk.classList.contains(CODE_CHUNK_OFFSCREEN_CLASS) && chunk.style.height === '')).toBe(true);
    document.body.append(host);
    document.dispatchEvent(new Event('scroll'));
    await frames(3);
    // 真机复现过的缺陷：分块没有占位高度时全塌成 0，量不出窗口、永远亮不出来
    expect(chunks().map(chunk => chunk.classList.contains(CODE_CHUNK_OFFSCREEN_CLASS))).toEqual([false, false, false]);
    expect(keywordCounts()).toEqual([200, 200, 0]);
    // 整块滚出视口：收回的分块带着补上的占位高度
    window.range = null;
    document.dispatchEvent(new Event('scroll'));
    await frames(3);
    expect(chunks().map(chunk => chunk.classList.contains(CODE_CHUNK_OFFSCREEN_CLASS))).toEqual([true, true, true]);
    expect(chunks().map(chunk => chunk.style.height)).toEqual(['4160px', '4160px', '1040px']);
  });

  it('大代码块：选区所在的分块不被改写（替换文本节点会丢选区），选区离开后才还原', async () => {
    const { text, tokens } = largeCode(450);
    const window: { range: [number, number] | null } = { range: [0, 1] };
    const { nodeDom } = mount(schema.node('doc', null, [p('before'), code(text, 'js')]), { editable: false, highlight: async () => tokens, measureWindow: () => window.range });
    await flush();
    const pre = required(nodeDom().querySelector('.md-code-static'));
    const chunks = () => [...pre.querySelectorAll<HTMLElement>('code > .md-code-chunk')];
    const keywordCount = (chunk: HTMLElement) => chunk.querySelectorAll('.hljs-keyword').length;
    const selection = required(document.getSelection());
    selection.collapse(required(required(required(chunks()[0]).querySelector('.hljs-keyword')).firstChild), 1);
    window.range = [2, 2];
    document.dispatchEvent(new Event('scroll'));
    await frames(4);
    expect(chunks().map(keywordCount)).toEqual([200, 0, 50]); // 选区钉住第 0 块，第 1 块照常还原
    selection.removeAllRanges();
    document.dispatchEvent(new Event('selectionchange'));
    await frames(3);
    expect(chunks().map(keywordCount)).toEqual([0, 0, 50]);
  });

  it('大代码块：单块超过小块上限（超长行）时保持纯文本——着色后的节点数没有保证', async () => {
    const text = 'x'.repeat(9000) + '\n' + 'const a = 1;\n'.repeat(250);
    const tokens: CodeToken[] = [];
    for (let line = 0; line < 250; line++) tokens.push({ from: 9001 + line * 13, to: 9006 + line * 13, classes: 'hljs-keyword' });
    const { nodeDom } = mount(schema.node('doc', null, [p('before'), code(text, 'js')]), { editable: false, highlight: async () => tokens, measureWindow: () => [0, 1] });
    await flush();
    await frames(2);
    const pre = required(nodeDom().querySelector('.md-code-static'));
    const chunks = [...pre.querySelectorAll<HTMLElement>('code > .md-code-chunk')];
    // 分块同时受行数与字符数约束：超长行自成一块（纯文本），其后按 200 行一块
    expect(chunks).toHaveLength(3);
    expect(chunks.map(chunk => chunk.querySelectorAll('.hljs-keyword').length)).toEqual([0, 200, 0]);
    expect(pre.textContent).toBe(text);
  });

  it('大代码块文本被改写：分块回到纯文本，旧结果迟到不落入，新结果到达后重新点亮视口', async () => {
    const first = largeCode(450), second = largeCode(451);
    const replies: Array<(tokens: readonly CodeToken[]) => void> = [];
    const highlight = vi.fn(() => new Promise<readonly CodeToken[]>(resolve => { replies.push(resolve); }));
    const { view, nodeDom, node } = mount(schema.node('doc', null, [p('before'), code(first.text, 'js')]), { editable: false, highlight, measureWindow: () => [0, 1] });
    await flush();
    expect(replies).toHaveLength(1);
    view.dispatch(view.state.tr.replaceWith(CODE_POS + 1, CODE_POS + 1 + node().content.size, schema.text(second.text)));
    await flush();
    expect(replies).toHaveLength(2);
    const pre = required(nodeDom().querySelector('.md-code-static'));
    const keywordCount = () => pre.querySelectorAll('.hljs-keyword').length;
    replies[0](first.tokens); // 旧结果迟到
    await flush();
    await frames(2);
    expect(keywordCount()).toBe(0);
    expect(pre.textContent).toBe(second.text);
    replies[1](second.tokens);
    await flush();
    expect(keywordCount()).toBe(400); // 新结果的视口内两块已着色
    expect(pre.textContent).toBe(second.text);
  });
});

describe('代码块 NodeView：可编辑交互', () => {
  it('首次点击才懒挂 CM（单实例），载入后按真实可编辑状态重配并落到点击处', async () => {
    const { nodeDom, mountEditor, handles, hooks } = mount(doc());
    const host = required(nodeDom().querySelector<HTMLElement>('.md-code-editor-host'));
    host.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, clientX: 10, clientY: 20 }));
    host.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, clientX: 11, clientY: 21 }));
    await flush();
    expect(mountEditor).toHaveBeenCalledOnce();
    expect(handles[0].setEditable).toHaveBeenCalledWith(true);
    expect(handles[0].focus).toHaveBeenCalledWith({ x: 10, y: 20 });
    expect(nodeDom().querySelector('.md-code-static')?.getAttribute('style')).toContain('display: none');
    expect(hooks[0]).toBeTruthy();
  });

  it('CM 内的用户编辑 → 恰好一个 PM 事务：内容按 contentStart 偏移映射，选区随动', async () => {
    const { view, hooks, handles, node } = mount(doc());
    nodeViewClick(view);
    await flush();
    // 同一事务里的两处编辑（CM ChangeSet：按位置排序、互不重叠；fromA/toA 为旧文档坐标，fromB/toB 为新文档坐标）
    hooks[0].onUserUpdate({
      docChanged: true,
      changes: [
        { fromA: 6, toA: 7, fromB: 6, toB: 8, inserted: 'AB' },
        { fromA: 12, toA: 12, fromB: 13, toB: 14, inserted: '!' },
      ],
      selection: { from: 14, to: 14 },
    });
    expect(node().textContent).toBe('const AB = 1;!\nconst b = 2;'); // 旧位置 12 = ';' 之后、换行之前
    expect(view.state.selection.from).toBe(CODE_POS + 1 + 14);
    // 回环防护：PM 派发引发的 update() 不再向 CM 回写相同内容
    expect(handles[0].applyChanges).not.toHaveBeenCalled();
  });

  it('只读下任何来自 CM 的文档变更都被丢弃；选区变化照常上行', async () => {
    const { view, hooks, node } = mount(doc(), { editable: true });
    nodeViewClick(view);
    await flush();
    view.setProps({ editable: () => false });
    hooks[0].onUserUpdate({ docChanged: true, changes: [{ fromA: 0, toA: 1, fromB: 0, toB: 1, inserted: 'X' }], selection: { from: 1, to: 1 } });
    expect(node().textContent).toBe('const a = 1;\nconst b = 2;');
    hooks[0].onUserUpdate({ docChanged: false, changes: [], selection: { from: 2, to: 5 } });
    expect(view.state.selection.from).toBe(CODE_POS + 1 + 2);
    expect(view.state.selection.to).toBe(CODE_POS + 1 + 5);
  });

  it('editable 切换（setProps，无文档更新）经插件视图广播到已挂的 CM', async () => {
    const { view, handles } = mount(doc());
    nodeViewClick(view);
    await flush();
    expect(handles[0].setEditable).toHaveBeenLastCalledWith(true);
    view.setProps({ editable: () => false });
    expect(handles[0].setEditable).toHaveBeenLastCalledWith(false);
    view.setProps({ editable: () => true });
    expect(handles[0].setEditable).toHaveBeenLastCalledWith(true);
  });

  it('语言仅 wysiwyg 可改：提交派发 setNodeMarkup；只读下改写被还原', async () => {
    const { view, nodeDom } = mount(doc());
    const input = required(nodeDom().querySelector<HTMLInputElement>('.md-code-language'));
    input.value = 'python';
    input.dispatchEvent(new Event('change', { bubbles: true }));
    expect(required(view.state.doc.nodeAt(CODE_POS)).attrs.lang).toBe('python');
    view.setProps({ editable: () => false });
    input.value = 'rust';
    input.dispatchEvent(new Event('change', { bubbles: true }));
    expect(required(view.state.doc.nodeAt(CODE_POS)).attrs.lang).toBe('python');
    expect(input.value).toBe('python');
    // 未变化不派发
    view.setProps({ editable: () => true });
    const before = view.state;
    input.dispatchEvent(new Event('change', { bubbles: true }));
    expect(view.state).toBe(before);
  });

  it('语言切换后给已挂 CM 重配扩展；迟到的语言包不写入已销毁/已换代的实例', async () => {
    let release!: (extensions: unknown[]) => void;
    const loadLanguage = vi.fn(() => new Promise<readonly unknown[]>(resolve => { release = resolve; }));
    const { view, handles, nodeDom } = mount(doc(), { loadLanguage });
    nodeViewClick(view);
    await flush();
    expect(loadLanguage).toHaveBeenCalledWith('TypeScript');
    const input = required(nodeDom().querySelector<HTMLInputElement>('.md-code-language'));
    input.value = 'py';
    input.dispatchEvent(new Event('change', { bubbles: true }));
    expect(loadLanguage).toHaveBeenLastCalledWith('Python');
    view.destroy();
    release([{ name: 'late' }]);
    await flush();
    expect(handles[0].setLanguage).not.toHaveBeenCalledWith([{ name: 'late' }]);
    expect(handles[0].destroy).toHaveBeenCalledOnce();
  });

  it('PM 选区进入代码块 → 子实例未就位时记住选区，载入后落位并聚焦', async () => {
    const { view, handles } = mount(doc());
    view.focus(); // PM 只在编辑器拥有焦点时才向 NodeView 下发选区（editorOwnsSelection）
    view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, CODE_POS + 3, CODE_POS + 5)));
    await flush();
    expect(handles).toHaveLength(1);
    expect(handles[0].setSelection).toHaveBeenCalledWith(2, 4);
    expect(handles[0].focus).toHaveBeenCalled();
  });

  it('外层修改代码文本：对已挂 CM 做最小差异同步（保留内部选区）', async () => {
    const { view, handles } = mount(doc());
    nodeViewClick(view);
    await flush();
    view.dispatch(view.state.tr.insertText('!', CODE_POS + 1 + 10));
    expect(handles[0].applied).toEqual([{ from: 10, to: 10, insert: '!' }]);
    expect(handles[0].text).toBe('const a = !1;\nconst b = 2;');
    handles[0].applied.length = 0;
    view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, 1)));
    expect(handles[0].applied).toEqual([]);
  });

  it('边界方向键与 Mod+Enter：光标在块首/块尾时把选区移到外层；块内按键不交给 PM', async () => {
    const { view, hooks, handles, nodeDom, node, nodeView } = mount(doc());
    nodeViewClick(view);
    await flush();
    const instance = nodeView();
    const target = required(nodeDom().querySelector<HTMLElement>('.md-code-static'));
    // stopEvent 以事件 target 判定归属：必须在真实 DOM 上派发（脱离 DOM 的合成事件 target 为 null）
    const verdict = (element: HTMLElement, event: Event): boolean => {
      let result: boolean | undefined;
      element.addEventListener(event.type, e => { result = instance.stopEvent(e); }, { once: true });
      element.dispatchEvent(event);
      return required(result);
    };
    // Mod+Z / Mod+S：外层统一处理（不双执行）；Mod+Enter 在子实例挂上后由 CM 键位经 onExit 单一路径处理，不再放给外层
    for (const key of ['z', 's']) {
      expect(verdict(target, new KeyboardEvent('keydown', { key, ctrlKey: true, bubbles: true })), key).toBe(false);
    }
    expect(verdict(target, new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true }))).toBe(true);
    handles[0].isBoundaryKey.mockReturnValue(true);
    expect(verdict(target, new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }))).toBe(false); // 块边界：交给外层
    handles[0].isBoundaryKey.mockReturnValue(false);
    expect(verdict(target, new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }))).toBe(true); // 块内移动：CM 自己处理
    expect(verdict(target, new KeyboardEvent('keydown', { key: 'a', bubbles: true }))).toBe(true);
    expect(verdict(view.dom, new MouseEvent('mousedown', { bubbles: true }))).toBe(false); // 组件外的事件不拦
    expect(instance.ignoreMutation({ target } as unknown as MutationRecord)).toBe(true);
    expect(instance.ignoreMutation({ target: view.dom } as unknown as MutationRecord)).toBe(false);
    // 逃逸：块首 ← 落到前一段落的末尾（节点边界不是合法光标位，Selection.near 取最近文本位置）
    expect(hooks[0].onEscape(-1)).toBe(true);
    expect(view.state.selection.from).toBe(7);
    expect(view.state.selection.$head.parent.type.name).toBe('paragraph');
    expect(hooks[0].onEscape(1)).toBe(true);
    expect(view.state.selection.from).toBe(CODE_POS + node().nodeSize + 1);
    expect(view.state.selection.$head.parent.type.name).toBe('paragraph');
    // 只读下不逃逸（只读面没有 CM 焦点语义）
    view.setProps({ editable: () => false });
    expect(hooks[0].onEscape(-1)).toBe(false);
    // Mod+Enter 从代码末行跳出：后方出现新段落
    view.setProps({ editable: () => true });
    view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, CODE_POS + 21)));
    expect(hooks[0].onExit()).toBe(true);
    expect(view.state.selection.$head.parent.type.name).toBe('paragraph');
    expect(view.state.doc.childCount).toBe(4);
  });

  it('外层方向键桥：段落末尾 ↓ 把选区送入紧随的代码块', async () => {
    const { view, handles } = mount(doc());
    // jsdom 没有 Range 几何：直接判定「光标已在文本块末尾」，只验证桥本身
    view.endOfTextblock = () => true;
    view.focus();
    view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, 6)));
    const handled = view.someProp('handleKeyDown', handler => handler(view, new KeyboardEvent('keydown', { key: 'ArrowDown' })));
    expect(handled).toBe(true);
    expect(view.state.selection.$head.parent.type.name).toBe('code_block');
    await flush();
    expect(handles[0].setSelection).toHaveBeenCalled();
  });

  it('销毁：作废迟到的子实例与语言包，不挂到已销毁的节点上', async () => {
    let release!: (handle: CodeEditorHandle) => void;
    const pending = new Promise<CodeEditorHandle>(resolve => { release = resolve; });
    const late = fakeHandle('late');
    const { view, nodeDom } = mount(doc(), { mountEditor: () => pending });
    const dom = nodeDom();
    required(dom.querySelector('.md-code-editor-host')).dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
    view.destroy();
    release(late);
    await flush();
    expect(late.destroy).toHaveBeenCalledOnce();
    expect(late.setEditable).not.toHaveBeenCalled();
    expect(dom.isConnected).toBe(false);
  });

  it('子编辑器加载失败不静默：块标出错误状态并上报宿主；选区移入不再反复重载，点击才重试；重试成功后清除错误状态', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const failure = new Error('chunk missing');
    const onEditorError = vi.fn();
    let fail = true;
    const mountEditor = vi.fn(() => fail ? Promise.reject(failure) : Promise.resolve(fakeHandle('late')));
    const { nodeDom, view } = mount(doc(), { mountEditor, onEditorError });
    const dom = nodeDom();
    const host = required(dom.querySelector<HTMLElement>('.md-code-editor-host'));
    host.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, clientX: 3, clientY: 4 }));
    await flush();
    expect(onEditorError).toHaveBeenCalledExactlyOnceWith(failure, view);
    expect(dom.dataset.editorError).toBe('true');
    const mark = required(dom.querySelector<HTMLElement>('.md-code-editor-error'));
    expect(mark.hidden).toBe(false);
    expect(mark.textContent).toBe(t('action.unavailable'));
    expect(mark.title).toBe('chunk missing');
    expect(warn).toHaveBeenCalledOnce();
    // 代码仍以静态方式呈现（可选可复制），不因加载失败而丢失
    expect(dom.querySelector('.md-code-static')?.textContent).toBe('const a = 1;\nconst b = 2;');
    // 选区移入：不再一次次重载同一个失败的模块，也不再重复上报
    view.focus();
    view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, CODE_POS + 3)));
    view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, CODE_POS + 5)));
    await flush();
    expect(mountEditor).toHaveBeenCalledOnce();
    expect(onEditorError).toHaveBeenCalledOnce();
    expect(warn).toHaveBeenCalledOnce();
    expect(dom.dataset.editorError).toBe('true');
    // 用户的显式点击才重试；成功后清除错误状态
    fail = false;
    host.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, clientX: 3, clientY: 4 }));
    await flush();
    expect(mountEditor).toHaveBeenCalledTimes(2);
    expect(dom.dataset.editorError).toBeUndefined();
    expect(mark.hidden).toBe(true);
    expect(dom.querySelector('.md-code-static')?.getAttribute('style')).toContain('display: none');
  });

  it('子实例加载失败发生在节点销毁之后：不标记、不上报', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const onEditorError = vi.fn();
    let reject!: (error: Error) => void;
    const { view, nodeDom } = mount(doc(), { mountEditor: () => new Promise<CodeEditorHandle>((_resolve, fail) => { reject = fail; }), onEditorError });
    const dom = nodeDom();
    required(dom.querySelector('.md-code-editor-host')).dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
    await Promise.resolve(); // 子实例的创建排在微任务里：等它发起后再销毁节点
    expect(reject).toBeTypeOf('function');
    view.destroy();
    reject(new Error('late failure'));
    await flush();
    expect(onEditorError).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
  });

  it('normalizeCodeLanguage：语言名撞上 Object 原型属性时不把继承来的函数当语言名；别名与规范名照常', () => {
    for (const name of ['constructor', 'toString', 'valueOf', 'hasOwnProperty', '__proto__', '__defineGetter__']) {
      expect(normalizeCodeLanguage(name), name).toBe('');
    }
    expect(normalizeCodeLanguage('TS')).toBe('TypeScript');
    expect(normalizeCodeLanguage('  py ')).toBe('Python');
    expect(normalizeCodeLanguage('Python')).toBe('Python');
    expect(normalizeCodeLanguage('bash')).toBe(''); // 无 CM 语言包：交离线 Worker 着色
    expect(normalizeCodeLanguage('')).toBe('');
    expect(normalizeCodeLanguage(null)).toBe('');
  });

  it('codeLanguageExtensions：未登记的语言名（含原型属性名）解析为空扩展，不抛错', async () => {
    await expect(codeLanguageExtensions('constructor')).resolves.toEqual([]);
    await expect(codeLanguageExtensions('nope')).resolves.toEqual([]);
  });
});

function nodeViewClick(view: EditorView): void {
  required((view.nodeDOM(CODE_POS) as HTMLElement).querySelector<HTMLElement>('.md-code-editor-host'))
    .dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
}

describe('真实 CM 子实例桥接（code-cm）', () => {
  function mountCm(text = 'abc') {
    const host = document.createElement('div');
    document.body.append(host);
    const hooks: CodeEditorHooks = { onUserUpdate: vi.fn(), onEscape: vi.fn(() => true), onExit: vi.fn(() => true), onEmptyBackspace: vi.fn(() => false), onSelectedDelete: vi.fn(() => false) };
    const handle = mountCodeEditor(host, text, hooks);
    const cm = required(CodeMirrorView.findFromDOM(host.querySelector('.cm-content') as HTMLElement));
    return { host, hooks, handle, cm };
  }

  it('初始只读；用户编辑（有焦点、非回环）上行一条变更记录；程序化派发不上行', () => {
    const { hooks, handle, cm } = mountCm();
    expect(cm.state.readOnly).toBe(true);
    handle.setEditable(true);
    expect(cm.state.readOnly).toBe(false);
    handle.focus();
    expect(document.activeElement).toBe(cm.contentDOM);
    cm.dispatch({ changes: { from: 3, insert: 'd' }, selection: { anchor: 4 } });
    expect(hooks.onUserUpdate).toHaveBeenCalledExactlyOnceWith({
      docChanged: true, changes: [{ fromA: 3, toA: 3, fromB: 3, toB: 4, inserted: 'd' }], selection: { from: 4, to: 4 },
    });
    vi.mocked(hooks.onUserUpdate).mockClear();
    handle.setSelection(0, 2);
    handle.applyChanges([{ from: 0, to: 1, insert: 'A' }]);
    handle.setLanguage([]);
    expect(hooks.onUserUpdate).not.toHaveBeenCalled();
    expect(handle.docText()).toBe('Abcd'); // abc + 用户插入的 d，再把 a 换成 A
    handle.destroy();
  });

  it('块边界方向键与 Mod+Enter 交给外层；块内按键由 CM 处理', () => {
    const { host, hooks, handle, cm } = mountCm('ab\ncd');
    handle.setEditable(true);
    handle.focus();
    handle.setSelection(1, 1);
    // 第一行行内：左右与下都不是边界；上面没有行，但 ↑ 先把光标送到行首，贴着行首再按才是边界
    for (const key of ['ArrowLeft', 'ArrowRight', 'ArrowDown', 'ArrowUp']) {
      expect(handle.isBoundaryKey(new KeyboardEvent('keydown', { key })), key).toBe(false);
    }
    handle.setSelection(0, 0);
    expect(handle.isBoundaryKey(new KeyboardEvent('keydown', { key: 'ArrowUp' }))).toBe(true);
    handle.setSelection(0, 0);
    expect(handle.isBoundaryKey(new KeyboardEvent('keydown', { key: 'ArrowLeft' }))).toBe(true);
    expect(handle.isBoundaryKey(new KeyboardEvent('keydown', { key: 'ArrowUp' }))).toBe(true);
    expect(handle.isBoundaryKey(new KeyboardEvent('keydown', { key: 'ArrowDown' }))).toBe(false); // 下面还有一行
    const left = new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true, cancelable: true });
    cm.contentDOM.dispatchEvent(left);
    expect(hooks.onEscape).toHaveBeenCalledWith(-1);
    expect(left.defaultPrevented).toBe(true);
    vi.mocked(hooks.onEscape).mockClear();
    handle.setSelection(1, 1);
    const inner = new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true });
    cm.contentDOM.dispatchEvent(inner);
    expect(hooks.onEscape).not.toHaveBeenCalled();
    const exit = new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true, cancelable: true });
    cm.contentDOM.dispatchEvent(exit);
    expect(hooks.onExit).toHaveBeenCalledOnce();
    handle.destroy();
    expect(host.querySelector('.cm-editor')).toBeNull();
  });
});

describe('离线着色：无 CM 语言包的语言复用随包 highlight.js Worker（bash / go / kotlin…）', () => {
  /** 假 Worker：按请求 id 回一段固定的 token（协议与 code-worker.ts 相同）。 */
  function fakeWorker(tokens: CodeToken[]) {
    const requests: Array<{ id: number; language: string; source: string }> = [];
    vi.stubGlobal('Worker', class {
      onmessage: ((event: { data: unknown }) => void) | null = null;
      onerror: (() => void) | null = null;
      postMessage = (message: { id: number; language: string; source: string }): void => {
        requests.push(message);
        queueMicrotask(() => this.onmessage?.({ data: { id: message.id, tokens: tokens.filter(token => token.to <= message.source.length) } }));
      };
      terminate = vi.fn();
    });
    __resetCodeWorkerClientForTest();
    return requests;
  }

  it('连续输入只排队最后一版，销毁时撤销未发出的着色', async () => {
    const requests = fakeWorker([]);
    const view = new CodeMirrorView({
      state: CodeMirrorState.create({ doc: 'a', extensions: [workerLanguageExtensions('bash')] }),
      parent: document.body,
    });
    try {
      for (const insert of ['b', 'c', 'd']) view.dispatch({ changes: { from: view.state.doc.length, insert } });
      await flush();
      expect(requests.map(r => r.source)).toEqual(['a', 'ab', 'abcd']);
      for (const insert of ['e', 'f', 'g']) view.dispatch({ changes: { from: view.state.doc.length, insert } });
    } finally { view.destroy(); }
    await flush();
    expect(requests.map(r => r.source)).not.toContain('abcdefg');
  });

  it('合并请求中高优先级监听者撤销后，仍按存活监听者的优先级出队', async () => {
    const requests = fakeWorker([]);
    const { workerCodeTokens } = await import('../src/markdown-view/code-worker-client');
    const abort = new AbortController();
    const pending = [
      workerCodeTokens('go', 'a'), workerCodeTokens('go', 'b'),
      workerCodeTokens('go', 'background', { priority: 'prefetch' }),
      workerCodeTokens('go', 'background', { priority: 'editor', signal: abort.signal }),
      workerCodeTokens('go', 'visible'),
    ];
    abort.abort();
    await Promise.all(pending);
    expect(requests.map(r => r.source)).toEqual(['a', 'b', 'visible', 'background']);
  });

  it('可编辑代码块遇到无 CM 语言包的语言：走 fallback 扩展（同一 setLanguage 入口）', async () => {
    const loadLanguage = vi.fn(async () => []);
    const loadFallbackLanguage = vi.fn(async (language: string) => [{ id: `worker:${language}` }]);
    const { nodeDom, handles } = mount(schema.node('doc', null, [p('before'), code('echo hi', 'bash')]), { loadLanguage, loadFallbackLanguage, highlight: async () => [] });
    required(nodeDom().querySelector('.md-code-editor-host')).dispatchEvent(new MouseEvent('mousedown', { bubbles: true, clientX: 3, clientY: 4 }));
    await flush();
    expect(loadFallbackLanguage).toHaveBeenCalledExactlyOnceWith('bash');
    expect(loadLanguage).not.toHaveBeenCalled();
    expect(handles[0].languages.at(-1)).toEqual([{ id: 'worker:bash' }]);
  });

  it('workerLanguageExtensions：装饰按 UTF-16 范围落在 CM 文档上；编辑后旧着色随文本映射、新结果到达后替换；销毁后迟到结果不派发', async () => {
    const requests = fakeWorker([{ from: 0, to: 4, classes: 'hljs-built_in' }]);
    const host = document.createElement('div');
    document.body.append(host);
    const view = new CodeMirrorView({
      state: CodeMirrorState.create({ doc: 'echo "$HOME"', extensions: [workerLanguageExtensions('bash')] }),
      parent: host,
    });
    mounted.push(view as unknown as EditorView);
    await flush();
    expect(requests.map(request => [request.language, request.source])).toEqual([['bash', 'echo "$HOME"']]);
    const span = () => view.contentDOM.querySelector('.hljs-built_in');
    expect(span()?.textContent).toBe('echo');
    // 编辑：先按变更映射旧装饰，再以新内容重取
    view.dispatch({ changes: { from: 0, insert: '>' } });
    expect(span()?.textContent).toBe('echo'); // 映射后仍在
    await flush();
    expect(requests.at(-1)?.source).toBe('>echo "$HOME"');
    expect(view.contentDOM.textContent).toBe('>echo "$HOME"');
    const before = requests.length;
    view.dispatch({ selection: { anchor: 1 } }); // 仅移动光标：不重取
    await flush();
    expect(requests.length).toBe(before);
    view.destroy();
    view.dispatch({ changes: { from: 0, insert: 'x' } }); // 已销毁的视图：不抛、不再请求
    expect(requests.length).toBe(before);
  });

  it('共享客户端：同一语言 + 内容的并发请求只发一次并缓存；超长 / 空输入不请求；Worker 加载失败按无高亮呈现且不再重试', async () => {
    const { workerCodeTokens, WORKER_HIGHLIGHT_MAX_CHARS } = await import('../src/markdown-view/code-worker-client');
    const requests = fakeWorker([{ from: 0, to: 4, classes: 'hljs-keyword' }]);
    const first = workerCodeTokens('go', 'func main() {}');
    const second = workerCodeTokens('go', 'func main() {}'); // 在途合并
    expect(await first).toEqual([{ from: 0, to: 4, classes: 'hljs-keyword' }]);
    expect(await second).toBe(await first); // 命中缓存返回同一数组
    expect(requests.length).toBe(1);
    expect(await workerCodeTokens('go', 'x'.repeat(WORKER_HIGHLIGHT_MAX_CHARS + 1))).toEqual([]);
    expect(await workerCodeTokens('', 'x')).toEqual([]);
    expect(await workerCodeTokens('go', '')).toEqual([]);
    expect(requests.length).toBe(1);
    // Worker 资源加载失败（onerror）：在途请求解析为空，之后不再尝试创建 Worker
    vi.stubGlobal('Worker', class {
      onmessage = null; onerror: (() => void) | null = null;
      postMessage = vi.fn(); terminate = vi.fn();
      constructor() { queueMicrotask(() => this.onerror?.()); }
    });
    __resetCodeWorkerClientForTest();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      expect(await workerCodeTokens('go', 'other')).toEqual([]);
        expect(await workerCodeTokens('go', 'another')).toEqual([]);
        expect(warn).toHaveBeenCalledOnce();
    } finally { warn.mockRestore(); }
  });

  it('Worker 请求不永久悬挂：postMessage 抛错时立即清掉等待项并按无高亮解析，后续请求照常发出', async () => {
    const { workerCodeTokens } = await import('../src/markdown-view/code-worker-client');
    const sent: unknown[] = [];
    let calls = 0;
    vi.stubGlobal('Worker', class {
      onmessage: ((event: { data: unknown }) => void) | null = null;
      onerror: (() => void) | null = null;
      terminate = vi.fn();
      postMessage = (message: unknown): void => {
        if (++calls === 1) throw new Error('clone failed'); // 首次发送就失败
        sent.push(message);
      };
    });
    __resetCodeWorkerClientForTest();
    expect(await workerCodeTokens('go', 'a')).toEqual([]);
    // 修前：等待项留在表里，等一个永远不会来的应答
    expect(__pendingCodeWorkerRequestsForTest()).toBe(0);
    void workerCodeTokens('go', 'b'); // 这一条正常发出；替身不应答，留到 afterEach 清理
    expect(sent).toHaveLength(1);
    expect(__pendingCodeWorkerRequestsForTest()).toBe(1); // 表里只有这条在等应答的请求
  });

  it('应答超时：到期按无高亮解析并清掉等待项与在途项（迟到的应答被忽略），之后同一内容会重新请求；不终止 Worker', async () => {
    const { workerCodeTokens } = await import('../src/markdown-view/code-worker-client');
    vi.useFakeTimers();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const requests: Array<{ id: number }> = [];
      const worker: { instance?: { onmessage: ((event: { data: unknown }) => void) | null; terminate: ReturnType<typeof vi.fn> } } = {};
      vi.stubGlobal('Worker', class {
        onmessage: ((event: { data: unknown }) => void) | null = null;
        onerror: (() => void) | null = null;
        terminate = vi.fn();
        constructor() { worker.instance = this; }
        postMessage = (message: { id: number }) => { requests.push(message); }; // 永不应答
      });
      __resetCodeWorkerClientForTest();
      const pending = workerCodeTokens('go', 'slow');
      let settled = false;
      void pending.then(() => { settled = true; });
      await vi.advanceTimersByTimeAsync(WORKER_REPLY_TIMEOUT_MS - 1);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(await pending).toEqual([]);
      expect(warn).toHaveBeenCalledOnce();
      expect(__pendingCodeWorkerRequestsForTest()).toBe(0);
      expect(required(worker.instance).terminate).not.toHaveBeenCalled();
      // 在途项已清：同一内容再次请求会重新发出，而不是跟着那条悬挂的旧请求
      const again = workerCodeTokens('go', 'slow');
      expect(requests).toHaveLength(2);
      required(worker.instance).onmessage?.({ data: { id: requests[0].id, tokens: [{ from: 0, to: 2, classes: 'late' }] } }); // 旧请求迟到的应答：忽略
      await vi.advanceTimersByTimeAsync(WORKER_REPLY_TIMEOUT_MS);
      expect(await again).toEqual([]);
      expect(warn).toHaveBeenCalledTimes(2);
    } finally { warn.mockRestore(); vi.useRealTimers(); }
  });

  it('Worker 主线程优先级限流队列（MAX_INFLIGHT=2、editor > visible > prefetch）与 AbortSignal 取消摘除', async () => {
    const sent: Array<{ id: number; language: string; source: string }> = [];
    const worker: { instance?: { onmessage: ((event: { data: unknown }) => void) | null; terminate: Mock } } = {};
    vi.stubGlobal('Worker', class {
      onmessage: ((event: { data: unknown }) => void) | null = null;
      onerror: ((event: unknown) => void) | null = null;
      terminate = vi.fn();
      constructor() { worker.instance = this; }
      postMessage = (message: { id: number; language: string; source: string }) => { sent.push(message); };
    });
    const { workerCodeTokens, MAX_INFLIGHT } = await import('../src/markdown-view/code-worker-client');
    __resetCodeWorkerClientForTest();
    expect(MAX_INFLIGHT).toBe(2);

    const p1 = workerCodeTokens('js', 'const a = 1;', { priority: 'visible' });
    const p2 = workerCodeTokens('js', 'const b = 2;', { priority: 'visible' });
    const abortCancelled = new AbortController();
    const pPrefetchCancel = workerCodeTokens('js', 'const c = 3;', { priority: 'prefetch', signal: abortCancelled.signal });
    const pPrefetchKeep = workerCodeTokens('js', 'const d = 4;', { priority: 'prefetch' });
    const pEditor = workerCodeTokens('js', 'const e = 5;', { priority: 'editor' });

    // 同时在途不得超过 MAX_INFLIGHT = 2
    expect(sent).toHaveLength(2);
    expect(sent.map(m => m.source)).toEqual(['const a = 1;', 'const b = 2;']);

    // 取消尚未发出的请求：立即摘除，不发往 Worker
    abortCancelled.abort();
    expect(await pPrefetchCancel).toEqual([]);

    // 完成第一条在途请求后，高优先级 editor 必须抢先于 prefetch 出队
    required(worker.instance).onmessage?.({ data: { id: sent[0].id, tokens: [{ from: 0, to: 5, classes: 'hljs-keyword' }] } });
    expect(await p1).toEqual([{ from: 0, to: 5, classes: 'hljs-keyword' }]);
    expect(sent).toHaveLength(3);
    expect(sent[2].source).toBe('const e = 5;');

    // 完成第二条在途请求后，只剩未被取消的 prefetch 出队（被取消的 c 永远不发送）
    required(worker.instance).onmessage?.({ data: { id: sent[1].id, tokens: [] } });
    expect(await p2).toEqual([]);
    expect(sent).toHaveLength(4);
    expect(sent[3].source).toBe('const d = 4;');
    expect(sent.some(m => m.source === 'const c = 3;')).toBe(false);

    // 清尾
    required(worker.instance).onmessage?.({ data: { id: sent[2].id, tokens: [{ from: 0, to: 5, classes: 'hljs-keyword' }] } });
    required(worker.instance).onmessage?.({ data: { id: sent[3].id, tokens: [] } });
    expect(await pEditor).toEqual([{ from: 0, to: 5, classes: 'hljs-keyword' }]);
    expect(await pPrefetchKeep).toEqual([]);
    expect(__pendingCodeWorkerRequestsForTest()).toBe(0);
  });

  it.each(['drag', 'click', 'cancel'])('高亮先于首次鼠标移动到达，保留按下的文字节点并在选择结束后恢复着色 %s', async kind => {
    const { nodeDom } = mount(schema.node('doc', null, [p('before'), code('const alpha = 1;')]), {
      editable: false, highlight: async () => [{ from: 0, to: 5, classes: 'hljs-keyword' }],
    });
    const pre = required(nodeDom().querySelector('.md-code-static'));
    const text = required(pre.firstChild);
    const selection = required(document.getSelection());
    pre.dispatchEvent(new MouseEvent('mousedown', { button: 0, bubbles: true }));
    selection.collapse(text, 6);
    await flush();
    expect(pre.firstChild).toBe(text);
    if (kind === 'drag') selection.extend(text, 11);
    document.dispatchEvent(new MouseEvent(kind === 'cancel' ? 'pointercancel' : 'mouseup'));
    await flush();
    if (kind === 'drag') {
      expect(pre.firstChild).toBe(text);
      expect(selection.toString()).toBe('alpha');
    } else {
      expect(pre.querySelector('code > span')?.textContent).toBe('const');
    }
    selection.removeAllRanges();
    document.dispatchEvent(new Event('selectionchange'));
    await flush();
    expect(pre.querySelector('code > span')?.textContent).toBe('const');
  });

  it('小代码块选区重叠时延后回写着色，释放选区后自动补齐高亮；文本更新会取消过期请求', async () => {
    const replies: Array<{ resolve: (tokens: readonly CodeToken[]) => void; signal?: AbortSignal }> = [];
    const highlight = vi.fn((_lang: string, _src: string, opts?: { signal?: AbortSignal }) =>
      new Promise<readonly CodeToken[]>(resolve => { replies.push({ resolve, signal: opts?.signal }); }));
    const { view, nodeDom, node } = mount(schema.node('doc', null, [p('before'), code('const alpha = 1;', 'ts')]), { editable: false, highlight });
    await flush();
    expect(replies).toHaveLength(1);
    const pre = required(nodeDom().querySelector<HTMLElement>('.md-code-static'));
    const textNode = required(pre.firstChild);

    // 在静态代码块内建立活动选区
    const range = document.createRange();
    range.setStart(textNode, 0);
    range.setEnd(textNode, 5);
    const sel = required(document.getSelection());
    sel.removeAllRanges();
    sel.addRange(range);

    // 高亮结果到达：由于选区与代码块重叠，严禁 replaceChildren 破坏当前文本节点
    replies[0].resolve([{ from: 0, to: 5, classes: 'hljs-keyword' }]);
    await flush();
    expect(pre.firstChild).toBe(textNode);
    expect(pre.querySelector('code > span')).toBeNull();
    expect(sel.toString()).toBe('const');

    // 释放选区并触发 selectionchange：自动补齐着色
    sel.removeAllRanges();
    document.dispatchEvent(new Event('selectionchange'));
    await flush();
    expect(pre.querySelectorAll('code > span').length).toBe(1);
    expect(pre.querySelector('code > span')?.textContent).toBe('const');

    // 文档更新或节点销毁触发前一次在途请求 signal.abort()
    view.dispatch(view.state.tr.replaceWith(CODE_POS + 1, CODE_POS + 1 + node().content.size, schema.text('const beta = 2;')));
    await flush();
    expect(replies).toHaveLength(2);
    expect(replies[1].signal?.aborted).toBe(false);
    view.destroy();
    expect(replies[1].signal?.aborted).toBe(true);
  });

  it('大代码块有界跨分片选区保护：小跨度保护中间分片，跨代码块全选不触发全量 onscreen 膨胀', async () => {
    // 构造 24 个分片的大代码块（每片约 200 行，> 8KB）
    const lines = Array.from({ length: 4800 }, (_, i) => `const line_${i} = ${i};`);
    const bigText = lines.join('\n');
    let visible: [number, number] | null = [0, 1];
    const highlight = vi.fn(async () => [{ from: 0, to: 5, classes: 'hljs-keyword' }]);
    const { nodeDom } = mount(schema.node('doc', null, [p('before'), code(bigText, 'ts')]), {
      editable: false,
      highlight,
      measureWindow: () => visible,
    });
    await flush();
    const pre = required(nodeDom().querySelector<HTMLElement>('.md-code-static'));
    const chunkEls = [...pre.querySelectorAll<HTMLElement>('.md-code-chunk')];
    expect(chunkEls.length).toBeGreaterThanOrEqual(20);

    // 场景 1：选区起止端点均在代码块内，跨度为 3 片（<= 16），中间分片受保护不被回收
    const sel = required(document.getSelection());
    const rSmall = document.createRange();
    rSmall.setStart(required(required(chunkEls[2]).firstChild), 0);
    rSmall.setEnd(required(required(chunkEls[5]).firstChild), 5);
    sel.removeAllRanges();
    sel.addRange(rSmall);
    visible = [10, 11];
    document.dispatchEvent(new Event('selectionchange'));
    await new Promise(resolve => requestAnimationFrame(() => resolve(undefined)));
    for (let idx = 2; idx <= 5; idx++) {
      expect(chunkEls[idx].classList.contains(CODE_CHUNK_OFFSCREEN_CLASS), `chunk ${idx}`).toBe(false);
    }

    // 场景 2：跨度超 16 片（模拟大跨度或全选），只保留端点分片，中间离屏分片不展开膨胀
    const rHuge = document.createRange();
    rHuge.setStart(required(required(chunkEls[0]).firstChild), 0);
    rHuge.setEnd(required(required(chunkEls[chunkEls.length - 1]).firstChild), 5);
    sel.removeAllRanges();
    sel.addRange(rHuge);
    visible = [10, 11];
    document.dispatchEvent(new Event('selectionchange'));
    await new Promise(resolve => requestAnimationFrame(() => resolve(undefined)));
    expect(chunkEls[0].classList.contains(CODE_CHUNK_OFFSCREEN_CLASS)).toBe(false);
    expect(chunkEls[chunkEls.length - 1].classList.contains(CODE_CHUNK_OFFSCREEN_CLASS)).toBe(false);
    expect(chunkEls[4].classList.contains(CODE_CHUNK_OFFSCREEN_CLASS)).toBe(true);
    sel.removeAllRanges();
  });
});

// ── 代码块语法高亮：静态 <pre>（.hljs-*）与聚焦编辑（.tok-*）同一套经典配色 ──

describe('代码块语法高亮：沿用经典的 GitHub 风格配色，静态与编辑同一套语义', () => {
  /** 样式表里的规则：去掉注释后逐条取「选择器列表 → 声明」。 */
  function rules(css: string): Array<{ selectors: string[]; body: string }> {
    const out: Array<{ selectors: string[]; body: string }> = [];
    for (const match of css.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
      const [, selectorText, body] = match;
      if (selectorText === undefined || body === undefined) continue;
      out.push({ selectors: selectorText.split(',').map(selector => selector.trim()), body });
    }
    return out;
  }
  const shell = rules(SHELL_STYLES);
  const declaration = (body: string, property: string): string | undefined =>
    body.split(';').map(part => part.trim()).find(part => part.startsWith(`${property}:`))?.slice(property.length + 1).trim();
  /** 某个类选择器（限定在 .md-prose / .cm-content 之内）声明的属性值 */
  const valueFor = (list: typeof shell, selector: string, property: string): string | undefined => {
    for (const rule of list) {
      if (rule.selectors.some(candidate => candidate === selector || candidate.endsWith(` ${selector}`))) {
        const value = declaration(rule.body, property);
        if (value !== undefined) return value;
      }
    }
    return undefined;
  };
  /** 根变量别名：--tok-keyword → --syn-kw */
  const aliasOf = (token: string): string => {
    const root = shell.find(rule => rule.selectors.includes(':root'));
    const value = root ? declaration(root.body, token) : undefined;
    return value?.replace(/^var\(|\)$/g, '') ?? token;
  };
  /** 取 var(...) 里的变量名 */
  const varName = (value: string): string => value.replace(/^var\(|\)$/g, '');
  /** 编辑态某个 .tok-* 类最终落到哪个 --syn-* / --fg 令牌（经 :root 的 --tok-* 别名解析） */
  const tokenOfTok = (selector: string): string => aliasOf(varName(valueFor(shell, selector, 'color') ?? ''));
  /** 某套皮肤里一个令牌的原始取值 */
  const themeToken = (theme: string, token: string): string => {
    const body = new RegExp(`\\.th-${theme}\\{([^}]*)`).exec(SHELL_STYLES)?.[1] ?? '';
    const value = new RegExp(`${token}:([^;]+);`).exec(body)?.[1];
    if (!value) throw new Error(`${theme} 缺少 ${token}`);
    return value.trim();
  };

  it('静态与编辑取同一个语义令牌：关键字、字符串、数字、函数、类型、属性、宏、注释', () => {
    const pairs: Array<[string, string, string]> = [
      ['hljs-keyword', 'tok-keyword', '--syn-kw'], ['hljs-string', 'tok-string', '--syn-str'],
      ['hljs-number', 'tok-number', '--syn-num'], ['hljs-title', 'tok-function', '--syn-fn'],
      ['hljs-type', 'tok-typeName', '--syn-ty'], ['hljs-attr', 'tok-propertyName', '--syn-ty'],
      ['hljs-name', 'tok-tagName', '--syn-fn'], ['hljs-meta', 'tok-meta', '--syn-fn'],
      ['hljs-comment', 'tok-comment', '--syn-cm'],
    ];
    for (const [statics, editing, token] of pairs) {
      expect(valueFor(shell, `.${statics}`, 'color'), statics).toBe(`var(${token})`);
      expect(tokenOfTok(`.${editing}`), editing).toBe(token);
    }
  });

  it('经典配色的归属：参数、变量、属性名与类型同用类型蓝，内置函数与宏同函数紫，内置变量归关键字', () => {
    for (const cls of ['hljs-params', 'hljs-variable', 'hljs-property', 'hljs-attribute', 'hljs-subst', 'hljs-template-variable', 'hljs-selector-class']) {
      expect(valueFor(shell, `.${cls}`, 'color'), cls).toBe('var(--syn-ty)');
    }
    for (const cls of ['hljs-built_in', 'hljs-function', 'hljs-section']) {
      expect(valueFor(shell, `.${cls}`, 'color'), cls).toBe('var(--syn-fn)');
    }
    expect(valueFor(shell, '.hljs-built_in', 'color')).toBe('var(--syn-fn)');
    expect(valueFor(shell, '.hljs-variable.language_', 'color')).toBe('var(--syn-kw)');
    expect(valueFor(shell, '.hljs-literal', 'color')).toBe('var(--syn-kw)');
    // 标签本身与操作符不染色，标点用次要文字色
    for (const cls of ['hljs-tag', 'hljs-operator']) expect(valueFor(shell, `.${cls}`, 'color'), cls).toBe('var(--fg)');
    expect(valueFor(shell, '.hljs-punctuation', 'color')).toBe('var(--muted)');
    expect(tokenOfTok('.tok-variableName')).toBe('--fg');
    expect(tokenOfTok('.tok-operator')).toBe('--fg');
  });

  it('注释在两种形态下都是正体（不额外加斜体）', () => {
    expect(valueFor(shell, '.hljs-comment', 'font-style')).toBeUndefined();
    expect(valueFor(shell, '.tok-comment', 'font-style')).toBeUndefined();
  });

  it('经典配色的取值：关键字红、字符串藏蓝、数字与类型蓝、函数紫、注释灰；浅色系数字与类型同色，深色系数字另成琥珀', () => {
    expect(themeToken('paper', '--syn-kw')).toBe('oklch(0.566 0.185 20.502)');
    expect(themeToken('paper', '--syn-str')).toBe('oklch(0.311 0.101 255.87)');
    expect(themeToken('paper', '--syn-fn')).toBe('oklch(0.502 0.188 294.988)');
    expect(themeToken('paper', '--syn-ty')).toBe('oklch(0.495 0.18 257.601)');
    expect(themeToken('paper', '--syn-num')).toBe(themeToken('paper', '--syn-ty'));
    expect(themeToken('paper', '--syn-cm')).toBe('oklch(0.541 0.019 250.982)');
    for (const theme of ['warm', 'classic']) {
      expect(themeToken(theme, '--syn-num'), theme).toBe(themeToken(theme, '--syn-ty'));
      // 冷锋蓝 / 复古白沿用同一组色相，只为各自的底色微调明度
      for (const token of ['--syn-kw', '--syn-str', '--syn-fn', '--syn-ty']) {
        expect(themeToken(theme, token).split(' ').slice(1), `${theme} ${token}`).toEqual(themeToken('paper', token).split(' ').slice(1));
      }
    }
    for (const theme of ['graphite', 'black', 'pine']) expect(themeToken(theme, '--syn-num'), theme).not.toBe(themeToken(theme, '--syn-ty'));
  });

  it('代码块底色沿用 1.0.1：简洁白、曜石黑与松烟不被重设计带走', () => {
    expect(themeToken('paper', '--md-code-bg')).toBe('oklch(0.979 0 0)');
    expect(themeToken('black', '--md-code-bg')).toBe('oklch(0.206 0.006 285.871)');
    expect(themeToken('pine', '--md-code-bg')).toBe('oklch(0.256 0.007 48.427)');
  });

  it('围栏语言别名归一化：常见别名落到规范语言名，静态预览与聚焦编辑按同一个名字找语法', () => {
    const cases: Array<[string, string]> = [
      ['sh', 'bash'], ['shell', 'bash'], ['zsh', 'bash'], ['tsx', 'typescript'], ['jsx', 'javascript'],
      ['jsonc', 'json'], ['yml', 'yaml'], ['ps1', 'powershell'], ['pwsh', 'powershell'], ['rs', 'rust'], ['py', 'python'],
    ];
    for (const [alias, canonical] of cases) expect(codeLanguage(alias), alias).toBe(canonical);
    expect(codeLanguage('  Python  ')).toBe('python');
    expect(codeLanguage('TypeScript title="示例"')).toBe('typescript'); // 只看信息串的第一个词
    expect(codeLanguage('')).toBe('');
    expect(codeLanguage('constructor')).toBe('constructor'); // 归一化表按自有属性查，不捡原型上的成员
  });
});
