// @vitest-environment jsdom
// US3 T037：即时渲染的剪贴板仲裁（contracts/markdown-editor.md §8；通道依据 research.md §R05 的 T031 实测）。
// 单一入口 handlePaste：位图 → Ctrl+Shift+V 纯文本 → 选中文本贴 URL 成链 → 表格上下文 TSV → 富文本 HTML → 默认；
// 单手势至多一次插入；外部 HTML 净化（危险节点/属性/协议剥离，未知标签解包为安全正文）；只读不插入。
// 注意：不能用 defaultPrevented 判断「是否被仲裁器接管」——PM 的默认粘贴同样会 preventDefault；
// 一律以文档结果 + history 深度 + 回调调用为证。
import { required } from './required';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EditorState, TextSelection } from 'prosemirror-state';
import { EditorView } from 'prosemirror-view';
import { history, undo, undoDepth } from 'prosemirror-history';
import type { Node as ProseMirrorNode } from 'prosemirror-model';
import { markdownSchema as schema } from '../src/markdown-view/pm/schema';
import { parseMarkdown } from '../src/markdown-view/pm/markdown-parser';
import { writeMarkdown } from '../src/markdown-view/pm/markdown-writer';
import { markdownInputPlugins } from '../src/markdown-view/pm/input-rules';
import { handleMarkdownPaste, safeClipboardUrl, sanitizePastedHtml, sliceFromHtml } from '../src/markdown-view/pm/clipboard';

interface FakeData { types: string[]; html: string; text: string; files: File[]; getData(type: string): string }
function clipboardData({ html = '', text = '', files = [] }: Partial<FakeData> = {}): FakeData {
  const types = [...(files.length ? ['Files'] : []), ...(html ? ['text/html'] : []), ...(text ? ['text/plain'] : [])];
  return { types, html, text, files, getData: (type: string) => (type === 'text/html' ? html : type === 'text/plain' ? text : '') };
}

const views: EditorView[] = [];
afterEach(() => {
  views.splice(0).forEach(view => { view.destroy(); });
  document.body.replaceChildren();
});

function mount(paragraphs: string[], options: Parameters<typeof markdownInputPlugins>[0] = {}, editable = true) {
  const host = document.createElement('div');
  document.body.append(host);
  const view = new EditorView(host, {
    state: EditorState.create({ schema, doc: schema.node('doc', null, paragraphs.map(text => schema.node('paragraph', null, text ? schema.text(text) : []))), plugins: [history(), ...markdownInputPlugins(options)] }),
    editable: () => editable,
  });
  views.push(view);
  return view;
}

function paste(view: EditorView, data: Partial<FakeData>, shiftKey = false): Event {
  const event = new Event('paste', { bubbles: true, cancelable: true });
  Object.defineProperty(event, 'clipboardData', { value: clipboardData(data) });
  Object.defineProperty(event, 'shiftKey', { value: shiftKey });
  // PM 用自己的 view.input.shiftKey 判定「粘贴为纯文本」（由其 keydown 处理器维护），而非事件的 shiftKey
  if (shiftKey) (view as unknown as { input: { shiftKey: boolean } }).input.shiftKey = true;
  view.dom.dispatchEvent(event);
  return event;
}
const textOf = (view: EditorView) => view.state.doc.textContent;
/** prosemirror-model 的 descendants 是回调式遍历（不可迭代）。 */
function nodesOf(doc: EditorView['state']['doc']): ProseMirrorNode[] { const out: ProseMirrorNode[] = []; doc.descendants((node: ProseMirrorNode) => { out.push(node); }); return out; }
const kindsOf = (view: EditorView) => view.state.doc.children.map(node => node.type.name);
const select = (view: EditorView, from: number, to = from) => view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, from, to)));

describe('富文本粘贴：净化 → 结构化内容 → 单事务可撤销', () => {
  it('段尾粘贴多块富文本：标题仍是标题（不并入当前段落），段落/列表/引用/代码块各归其位，历史里恰一步', () => {
    const view = mount(['段落一', '段落二']);
    select(view, 4); // 「段落一」末尾
    const before = view.state.doc;
    paste(view, { html: '<h2>标题</h2><p><b>粗</b> <i>斜</i> <u>下划线</u> <code>码</code></p><ul><li>一</li><li>二</li></ul><blockquote><p>引用</p></blockquote><pre><code>const a = 1;</code></pre>', text: '标题\n粗 斜 下划线 码\n一\n二\n引用\nconst a = 1;' });
    expect(kindsOf(view)).toEqual(['paragraph', 'heading', 'paragraph', 'bullet_list', 'blockquote', 'code_block', 'paragraph']);
    expect(view.state.doc.firstChild?.textContent).toBe('段落一');
    expect(view.state.doc.child(1)?.textContent).toBe('标题');
    expect(view.state.doc.child(2)?.textContent).toBe('粗 斜 下划线 码');
    expect(view.state.doc.child(2)?.child(0)?.marks.map(mark => mark.type.name)).toEqual(['strong']);
    expect(view.state.doc.child(2)?.child(2)?.marks[0]?.type.name).toBe('em');
    expect(view.state.doc.child(5)?.textContent).toBe('const a = 1;');
    expect(undoDepth(view.state)).toBe(1);
    undo(view.state, view.dispatch);
    expect(view.state.doc.eq(before)).toBe(true); // 历史撤销重建结构相等的文档
  });

  it('粘贴位置：空段落整体替换不留空行；段中先拆分；段首贴边插在前', () => {
    const empty = mount(['']);
    select(empty, 1);
    paste(empty, { html: '<h1>标题</h1><p>正文</p>' });
    expect(kindsOf(empty)).toEqual(['heading', 'paragraph']); // 空段落被替换
    const middle = mount(['前后']);
    select(middle, 2);
    paste(middle, { html: '<p>中</p>' });
    expect(middle.state.doc.children.map(node => node.textContent)).toEqual(['前', '中', '后']);
    const start = mount(['后面']);
    select(start, 1);
    paste(start, { html: '<p>前</p>' });
    expect(start.state.doc.children.map(node => node.textContent)).toEqual(['前', '后面']);
  });

  it('粘贴的 <kbd> 落为 keyboard 标记（不是行内代码）：写回仍是 <kbd>…</kbd>', () => {
    const view = mount(['甲乙']);
    select(view, 2);
    paste(view, { html: '<b>粗</b> <kbd>Ctrl</kbd>', text: '粗 Ctrl' });
    expect(textOf(view)).toBe('甲粗 Ctrl乙');
    const keys = nodesOf(view.state.doc).filter(node => node.isText && node.text === 'Ctrl');
    expect(keys[0]?.marks.map(mark => mark.type.name)).toEqual(['keyboard']);
    expect(writeMarkdown(view.state.doc)).toBe('甲**粗** <kbd>Ctrl</kbd>乙');
  });

  it('行内富文本（仅格式）并入当前文本块：mark 保留在插入点', () => {
    const view = mount(['甲乙']);
    select(view, 2);
    paste(view, { html: '<b>粗</b> <a href="https://safe.test/">链</a>', text: '粗 链' });
    expect(textOf(view)).toBe('甲粗 链乙');
    expect(view.state.doc.firstChild?.child(1)?.marks[0]?.type.name).toBe('strong');
    expect(view.state.doc.firstChild?.child(3)?.marks[0]?.attrs.href).toBe('https://safe.test/');
  });

  it('恶意载荷零残留：脚本/框架/事件属性/危险协议整体剥离，安全正文保留，未知标签解包为文本', () => {
    const view = mount(['段落一']);
    select(view, 4);
    paste(view, {
      html: '<script>window.__xss=1</script><style>p{color:red}</style><iframe src="https://evil.test"></iframe>'
        + '<img src="x.png" onerror="window.__xss=2"><img src="javascript:window.__xss=3">'
        + '<a href="javascript:window.__xss=4">危险链接</a> <a href="https://safe.test/" onclick="window.__xss=5">安全链接</a>'
        + '<p onmouseover="window.__xss=6">正文 <b>粗</b> <font color="red" size="7">旧字体</font> <marquee>跑马灯</marquee></p>'
        + '<div style="position:fixed;background:url(javascript:1)" class="x" id="y">容器</div>',
      text: '危险链接 安全链接\n正文 粗 旧字体 跑马灯\n容器',
    });
    const json = JSON.stringify(view.state.doc.toJSON());
    for (const forbidden of ['javascript:', 'onerror', '__xss', 'iframe', 'marquee', 'position:fixed', 'font', 'style']) expect(json, forbidden).not.toContain(forbidden);
    expect(textOf(view)).toContain('危险链接 安全链接');
    expect(textOf(view)).toContain('正文 粗 旧字体 跑马灯');
    expect(textOf(view)).toContain('容器');
    const links = nodesOf(view.state.doc).filter(node => node.isText && node.marks.some(mark => mark.type.name === 'link'));
    expect(links.map(node => [node.text, node.marks.find(mark => mark.type.name === 'link')?.attrs.href])).toEqual([['安全链接', 'https://safe.test/']]);
    // 相对路径图片 x.png 本身是安全地址：保留图片节点，但 onerror 等属性绝不进入文档；javascript: 图片整体丢弃
    const images = nodesOf(view.state.doc).filter(node => node.type.name === 'image');
    expect(images.map(node => node.attrs)).toEqual([{ src: 'x.png', alt: null, title: null, width: null, height: null }]);
    expect((globalThis as { __xss?: number }).__xss).toBeUndefined();
  });

  it('净化器：安全图片地址与 ≤4 位尺寸保留；data:image 位图允许、data:text/html 与超宽拒绝；事件/样式/类名/id 一律不保留', () => {
    const clean = sanitizePastedHtml('<img src="https://cdn.test/a.png" alt="图" width="120" height="60" srcset="x 2x" style="position:fixed">'
      + '<img src="data:image/png;base64,iVBORw0KGgo=" alt="内联">'
      + '<img src="data:text/html;base64,PHNjcmlwdD4=" alt="坏"><img width="99999" src="https://cdn.test/b.png" class="track" id="pic">', { allowRemoteImages: true });
    const images = [...clean.querySelectorAll('img')];
    expect(images.map(img => img.getAttribute('src'))).toEqual(['https://cdn.test/a.png', 'data:image/png;base64,iVBORw0KGgo=', 'https://cdn.test/b.png']);
    expect(images[0].getAttribute('width')).toBe('120');
    expect(images[0].getAttribute('srcset')).toBeNull();
    expect(images[0].getAttribute('style')).toBeNull();
    expect(images[2].getAttribute('width')).toBeNull();
    expect(images[2].getAttribute('class')).toBeNull();
    expect(images[2].id).toBe('');
    expect(safeClipboardUrl('mailto:a@b.c', 'link')).toBe('mailto:a@b.c');
    expect(safeClipboardUrl('../doc/x.png', 'image')).toBe('../doc/x.png');
    expect(safeClipboardUrl('#anchor', 'link')).toBe('#anchor');
    expect(safeClipboardUrl('vbscript:msgbox', 'link')).toBeNull();
    expect(safeClipboardUrl(' javascript:alert(1)', 'link')).toBeNull();
    expect(safeClipboardUrl('ftp://x/y', 'link')).toBeNull();
    expect(safeClipboardUrl('data:image/svg+xml,<svg onload=1>', 'image')).toBeNull();
  });

  it('未知块级标签解包后保住块边界：<dl>/<figure>/<address> 相邻的文字各成其段，不拼成一行；未知行内标签仍并入所在段落', () => {
    expect(sanitizePastedHtml('<dl><dt>甲</dt><dd>乙</dd></dl>').innerHTML).toBe('<div><p>甲</p><p>乙</p></div>');
    expect(sanitizePastedHtml('<figure><img src="a.png"><figcaption>图注</figcaption></figure><address>丙</address>').innerHTML)
      .toBe('<div><img src="a.png"><p>图注</p></div><p>丙</p>');
    const view = mount(['']);
    select(view, 1);
    paste(view, { html: '<dl><dt>甲</dt><dd>乙</dd></dl><figure><img src="a.png"><figcaption>图注</figcaption></figure><address>丙</address>', text: '甲\n乙\n图注\n丙' });
    // 修前：这些标签都被换成 <span>，四段文字拼成一段「甲乙图注丙」
    expect(view.state.doc.children.map(node => node.textContent)).toEqual(['甲', '乙', '', '图注', '丙']);
    expect(view.state.doc.child(2)?.firstChild?.type.name).toBe('image');
    expect(view.state.doc.child(2)?.firstChild?.attrs.src).toBe('a.png');
    // 未知行内标签（<font>/<marquee>）：仍按行内解包，并入所在段落
    const inline = mount(['']);
    select(inline, 1);
    paste(inline, { html: '<p>正文 <font color="red">旧字体</font> <marquee>跑马灯</marquee></p>' });
    expect(inline.state.doc.childCount).toBe(1);
    expect(textOf(inline)).toBe('正文 旧字体 跑马灯');
  });

  it('净化器的数字属性只保留白名单内的 width/height/start/value（≤4 位）：表格跨格属性不保留，空字符串属性照常保留', () => {
    const clean = sanitizePastedHtml('<table><tr><td colspan="2" rowspan="3">格</td></tr></table>'
      + '<ol start="3"><li value="123456">项</li></ol><p><img alt="" src="a.png" width="12345"></p>');
    const cell = required(clean.querySelector('td'));
    expect(cell.getAttribute('colspan')).toBeNull(); // Markdown 表格是矩形的：不接受 colspan/rowspan
    expect(cell.getAttribute('rowspan')).toBeNull();
    expect(cell.textContent).toBe('格');
    expect(required(clean.querySelector('ol')).getAttribute('start')).toBe('3');
    expect(required(clean.querySelector('li')).getAttribute('value')).toBeNull(); // 超过 4 位：不保留
    expect(required(clean.querySelector('img')).getAttribute('alt')).toBe(''); // 空字符串不是「没有该属性」
    expect(required(clean.querySelector('img')).getAttribute('width')).toBeNull();
  });

  it('HTML 与纯文本并存时以 HTML 为准；只有纯文本时交给 PM 默认（普通文本插入）', () => {
    const view = mount(['段落一']);
    select(view, 4);
    paste(view, { text: '纯文本' });
    expect(textOf(view)).toBe('段落一纯文本');
    expect(view.state.doc.childCount).toBe(1);
    paste(view, { html: '<p><strong>富</strong></p>', text: '富' });
    expect(kindsOf(view)).toEqual(['paragraph', 'paragraph']);
    expect(view.state.doc.lastChild?.firstChild?.marks[0]?.type.name).toBe('strong');
  });
});

describe('仲裁顺序', () => {
  it('Ctrl+Shift+V 恒为纯文本：带 HTML 也只插入纯文本、不带任何格式', () => {
    const view = mount(['段落一']);
    select(view, 4);
    paste(view, { html: '<p><b>富</b></p>', text: '富' }, true);
    expect(textOf(view)).toBe('段落一富');
    expect(view.state.doc.childCount).toBe(1);
    expect(nodesOf(view.state.doc).filter(node => node.isText).flatMap(node => node.marks.map(mark => mark.type.name))).toEqual([]);
  });

  it('选中文本 + 单个 URL → 成链（历史一步，可撤销）；无选区或非单个 URL 时按普通文本粘贴', () => {
    const view = mount(['点这里 继续']);
    select(view, 1, 4);
    paste(view, { text: 'https://example.test/doc' });
    expect(view.state.doc.firstChild?.firstChild?.marks[0]?.attrs.href).toBe('https://example.test/doc');
    expect(undoDepth(view.state)).toBe(1);
    undo(view.state, view.dispatch);
    expect(view.state.doc.firstChild?.firstChild?.marks ?? []).toEqual([]);
    select(view, 1, 4);
    paste(view, { text: 'see https://example.test' });
    expect(textOf(view)).toBe('see https://example.test 继续');
    select(view, 10, 10);
    paste(view, { text: 'javascript:alert(1)' });
    expect(textOf(view)).toContain('javascript:alert(1)'); // 普通文本原样插入（不成链），无 link mark
    expect(nodesOf(view.state.doc).every(node => !node.marks.some(mark => mark.type.name === 'link'))).toBe(true);
  });

  it('位图 → 交给图片入稿回调（恰一次），不插入文本；未提供回调则交给默认（不插入文本）', () => {
    const onPasteImages = vi.fn((_files: File[], _view: EditorView) => true);
    const view = mount(['段落一'], { clipboard: { onPasteImages } });
    select(view, 4);
    const file = new File(['x'], 'image.png', { type: 'image/png' });
    paste(view, { files: [file], text: 'image.png' });
    expect(onPasteImages).toHaveBeenCalledOnce();
    expect(onPasteImages.mock.calls[0][0]).toEqual([file]);
    expect(textOf(view)).toBe('段落一');
    const plain = mount(['段落一']);
    select(plain, 4);
    paste(plain, { files: [file] });
    expect(textOf(plain)).toBe('段落一');
  });

  it('表格单元格内粘贴含制表符的文本（TSV）→ 交给表格 TSV 处理；单元格外按普通文本', () => {
    const onPasteTableText = vi.fn((_text: string, _view: EditorView) => true);
    const view = mount(['段落一'], { clipboard: { onPasteTableText } });
    const cell = (text: string) => schema.node('table_cell', null, schema.node('paragraph', null, text ? schema.text(text) : []));
    view.dispatch(view.state.tr.insert(5, schema.node('table', null, [schema.node('table_row', null, [cell('格'), cell('')])])));
    select(view, 10); // 表在段落后（位置 5）：行 6、格 7、段落 8、文字 9..10 → 第一格「格」之后
    expect(view.state.selection.$from.node(1).type.name).toBe('table');
    paste(view, { text: 'a\tb\nc\td' });
    expect(onPasteTableText).toHaveBeenCalledOnce();
    expect(onPasteTableText.mock.calls[0][0]).toBe('a\tb\nc\td');
    expect(textOf(view)).not.toContain('a\tb'); // 未被当成普通文本插入
    select(view, 1);
    paste(view, { text: 'a\tb' });
    expect(onPasteTableText).toHaveBeenCalledOnce();
    expect(textOf(view)).toContain('a\tb');
  });

  it('只读下仲裁入口不插入（即使事件被程序化派发）', () => {
    const view = mount(['段落一'], {}, false);
    expect(handleMarkdownPaste(view, { clipboardData: clipboardData({ html: '<p>x</p>', text: 'x' }) as unknown as DataTransfer })).toBe(false);
    expect(textOf(view)).toBe('段落一');
  });
});

describe('表格单元格内的粘贴：只有表格数据才按网格填充', () => {
  const TABLE = ['| 甲 | 乙 |', '| --- | --- |', '| 1 | 2 |', '| 3 | 4 |'].join('\n');
  /** 挂载两列三行的表，光标放进第 `row` 行第 `col` 格的正文之前。 */
  function mountTable(options: Parameters<typeof markdownInputPlugins>[0] = {}, row = 1, col = 0) {
    const host = document.createElement('div');
    document.body.append(host);
    const view = new EditorView(host, {
      state: EditorState.create({ schema, doc: parseMarkdown(TABLE), plugins: [history(), ...markdownInputPlugins(options)] }),
      editable: () => true,
    });
    views.push(view);
    let pos = 2;
    const table = required(view.state.doc.firstChild);
    for (let r = 0; r < row; r++) pos += table.child(r).nodeSize;
    for (let c = 0; c < col; c++) pos += table.child(row).child(c).nodeSize;
    select(view, pos + 2);
    return view;
  }
  const markdown = (view: EditorView) => writeMarkdown(view.state.doc);
  const cellTexts = (view: EditorView) => {
    const cells: string[] = [];
    required(view.state.doc.firstChild).forEach(line => { line.forEach(cell => { cells.push(cell.textContent); }); });
    return cells;
  };

  it('格内粘贴不含制表符的多行纯文本：留在本格（行间硬换行），不按网格覆盖同列下方的单元格；单事务可撤销', () => {
    const onPasteTableText = vi.fn(() => true);
    const view = mountTable({ clipboard: { onPasteTableText } });
    const before = view.state.doc;
    paste(view, { text: '一\n二\n三' }); // 来自记事本 / 终端：只有 text/plain，没有制表符
    // 修前：按 1 列网格填充，第 2、3 行同列的「3」被覆盖成「二」「三」
    expect(onPasteTableText).not.toHaveBeenCalled();
    expect(cellTexts(view)).toEqual(['甲', '乙', '一二三1', '2', '3', '4']); // textContent 不含硬换行：行间分隔见写回结果
    expect(markdown(view)).toContain('| 一<br>二<br>三1 | 2 |');
    expect(markdown(view)).toContain('| 3 | 4 |');
    expect(undoDepth(view.state)).toBe(1);
    undo(view.state, view.dispatch);
    expect(view.state.doc.eq(before)).toBe(true);
    // 首尾与连续换行只是分隔：不留空行；单行纯文本仍交给 PM 默认
    const trailing = mountTable();
    paste(trailing, { text: '一\n\n二\n' });
    expect(cellTexts(trailing)[2]).toBe('一二1');
  });

  it('格内 Ctrl+Shift+V（纯文本）粘贴多行文本同样留在本格：修前交给 PM 默认被拆成多段落，整篇文档写不了盘', () => {
    const view = mountTable();
    paste(view, { text: '一\n二' }, true);
    expect(required(view.state.doc.firstChild).child(1).child(0).childCount).toBe(1); // 仍是单段落
    expect(cellTexts(view)[2]).toBe('一二1');
    expect(markdown(view)).toContain('| 一<br>二1 | 2 |');
  });

  it('表格数据照常按网格填充：含制表符的纯文本（TSV）；带 text/html 的单列表格（Excel 单列复制）', () => {
    const tsv = mountTable();
    paste(tsv, { text: 'a\tb\nc\td' });
    expect(cellTexts(tsv)).toEqual(['甲', '乙', 'a', 'b', 'c', 'd']);
    const excelColumn = mountTable();
    paste(excelColumn, { html: '<table><tr><td>一</td></tr><tr><td>二</td></tr><tr><td>三</td></tr></table>', text: '一\n二\n三' });
    expect(cellTexts(excelColumn)).toEqual(['甲', '乙', '一', '2', '二', '4', '三', '']);
  });
});

describe('sliceFromHtml（纯函数面）', () => {
  it('空 HTML 与纯注释 → 空 Slice；非法嵌套由 schema 规整', () => {
    expect(sliceFromHtml('').content.size).toBe(0);
    expect(sliceFromHtml('<!-- 只有注释 -->').content.size).toBe(0);
    expect(sliceFromHtml('<li>裸列表项</li><td>裸单元格</td>').content.size).toBeGreaterThan(0);
  });
});
