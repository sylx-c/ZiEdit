// @vitest-environment jsdom
// US1 T006：工具栏真实挂载契约（007「工具栏按视图切换」+ 010 活动描述）。
// 夹具 shell.realToolbar = true 让 #toolbar 走真实 buildToolbar；这里只看真实 DOM 与真实动作注册表：
// 左段恒定清单、着色比较、右端两项、各状态中段、禁用态与原因、两类对比的执行落点、侧栏头部。
// 图片 / PDF / 幻灯片 / 表格的中段全部来自活动描述：这里打开真实视图替身，断言真实 DOM 的图标次序与可用性。
import { required } from './required';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type KernelDouble = { mode: string; dirty: boolean; editable: boolean; getMarkdown(): string; destroy(): void; setMode(mode: string): void; setReadOnly(value: boolean): void };
type ToolbarView = { calls: string[] };
type ToolbarCompare = ToolbarView & { opts: unknown; wrap: boolean; onlyDiff: boolean; layout: string; destroyed: boolean };
import { EditorState } from '@codemirror/state';
import { history, undo } from '@codemirror/commands';

// ── 轻替身（真实渲染由各视图模块自己的测试覆盖） ──
const rich = vi.hoisted(() => ({ views: [] as Array<ToolbarView & { path: string; revisionsOpen: boolean }>, ready: true }));
vi.mock('../src/docx-rich/view', () => ({
  /** Word 富预览替身：mount 立即 resolve、ready 由用例控制、destroy 记录、setPaper 空实现，缩放入口记录调用。 */
  RichDocxView: class {
    destroyed = false;
    calls: string[] = [];
    constructor(public host: HTMLElement, public path: string) { rich.views.push(this); }
    get ready() { return rich.ready; }
    /** 修订抽屉开合（真实视图的同名读数；壳层工具栏的选中态读它） */
    revisionsOpen = false;
    async mount(): Promise<void> { /* 立即就绪 */ }
    setPaper(): void { /* 纸张外观由 docx-rich 自身的测试覆盖 */ }
    fitToWindow(): void { this.calls.push('fit'); }
    zoom100(): void { this.calls.push('100'); }
    zoomBy(factor: number): void { this.calls.push(`zoom:${factor}`); }
    toggleRevisions(): void { this.calls.push('revisions'); this.revisionsOpen = !this.revisionsOpen; }
    isRevisionsOpen(): boolean { return this.revisionsOpen; }
    destroy(): void { this.destroyed = true; this.host.remove(); }
  },
}));

const cmp = vi.hoisted(() => ({ views: [] as Array<ToolbarCompare> }));
vi.mock('../src/compare-view/view', () => ({
  /** 对比视图替身：记录 setLayout / setWrap / setOnlyDiff / setFontSize / destroy 与 diffCount，其余按钮入口也记录调用。 */
  CompareView: class {
    destroyed = false;
    calls: string[] = [];
    constructor(public host: HTMLElement, public a: string, public b: string, public opts: unknown, public _formula: boolean, public _extended: boolean, public source: unknown) { cmp.views.push(this); }
    /** 双态读数（真实视图的同名方法）：出厂不折行、仅看差异；壳层挂载后按保存的偏好写入 */
    wrap = false;
    onlyDiff = true;
    layout: 'side' | 'unified' = 'side';
    setLayout(layout: 'side' | 'unified'): void { this.calls.push(`layout:${layout}`); this.layout = layout; }
    setWrap(on: boolean): void { this.calls.push(`wrap:${on}`); this.wrap = on; }
    setOnlyDiff(on: boolean): void { this.calls.push(`onlyDiff:${on}`); this.onlyDiff = on; }
    isWrapOn(): boolean { return this.wrap; }
    isOnlyDiffOn(): boolean { return this.onlyDiff; }
    currentLayout(): 'side' | 'unified' { return this.layout; }
    savePrefs(): void { /* 偏好保存由对比视图自身的测试覆盖 */ }
    // 阅读导航入口（真实视图的同名方法）：对比自带的查找由此被识别为可用
    openFindBar(): void { this.calls.push('find'); }
    findStep(): void {}
    setFontSize(fs: number): void { this.calls.push(`font:${fs}`); }
    swap(): void { this.calls.push('swap'); }
    expandAll(): void { this.calls.push('expandAll'); }
    collapseAll(): void { this.calls.push('collapseAll'); }
    diffCount(): number { return 0; }
    stepDiff(): void { /* 差异步进由对比视图自身的测试覆盖 */ }
    destroy(): void { this.destroyed = true; this.calls.push('destroy'); }
  },
}));

const img = vi.hoisted(() => ({ views: [] as Array<ToolbarView> }));
vi.mock('../src/image-view/view', () => ({
  /** 图片替身：图像动作记录调用，就绪即 true。 */
  ImageView: class {
    calls: string[] = [];
    displayMode = 'fit';
    constructor(public host: HTMLElement, public path: string) { img.views.push(this); }
    get ready() { return true; }
    async mount(): Promise<void> { /* 立即就绪 */ }
    fitToWindow(): void { this.calls.push('fit'); this.displayMode = 'fit'; }
    zoom100(): void { this.calls.push('100'); this.displayMode = '100'; }
    zoomBy(f: number): void { this.calls.push('zoom:' + f); }
    rotate(d: number): void { this.calls.push('rot:' + d); }
    copyImage(): void { this.calls.push('copy'); }
    destroy(): void { this.host.remove(); }
  },
}));

const pdf = vi.hoisted(() => ({ views: [] as Array<ToolbarView> }));
vi.mock('../src/pdf-view/view', () => ({
  /** PDF 替身：保留阅读导航与相对缩放入口。 */
  PdfView: class {
    calls: string[] = [];
    constructor(public host: HTMLElement, public path: string, public fallback: (path: string) => void) { pdf.views.push(this); }
    get ready() { return true; }
    async mount(): Promise<void> { /* 立即就绪 */ }
    fitToWindow(): void { this.calls.push('fit'); }
    zoom100(): void { this.calls.push('100'); }
    zoomBy(f: number): void { this.calls.push('zoom:' + f); }
    rotate(d: number): void { this.calls.push('rot:' + d); }
    openFindBar(): void { this.calls.push('find'); }
    findStep(): void {}
    outline() { return []; }
    revealOutline(): void {}
    destroy(): void { this.host.remove(); }
  },
}));

const pptx = vi.hoisted(() => ({ views: [] as Array<ToolbarView> }));
vi.mock('../src/pptx-view/view', () => ({
  /** 幻灯片替身：翻页 / 相对缩放 / 字号入口与真实接口一致。 */
  PptxView: class {
    calls: string[] = [];
    zoom = 1;
    opts: unknown;
    constructor(public host: HTMLElement, public path: string, opts: unknown) { this.opts = opts; pptx.views.push(this); }
    get ready() { return true; }
    async mount(): Promise<void> { /* 立即就绪 */ }
    stepPage(d: number): void { this.calls.push('page:' + d); }
    setZoom(z: number): void { this.calls.push('zoom:' + z); this.zoom = z; }
    setFontSize(n: number): void { this.calls.push('font:' + n); }
    openFindBar(): void { this.calls.push('find'); }
    findStep(): void {}
    outline() { return []; }
    revealOutline(): void {}
    destroy(): void { this.host.remove(); }
  },
}));

const csv = vi.hoisted(() => ({ views: [] as Array<ToolbarView & { delimiter: string }> }));
vi.mock('../src/csv-view/table', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/csv-view/table')>();
  return { ...actual,
    CsvView: class {
      commitPendingEdit(): void { /* 假视图没有编辑框 */ }
      calls: string[] = [];
      canEdit = true; dirty = false; delimiter = ',';
      fontSizes: number[] = [];
      constructor(public host: HTMLElement, public path: string) { csv.views.push(this); }
      async mount(): Promise<void> { /* 立即就绪 */ }
      setFontSize(n: number): void { this.fontSizes.push(n); }
      setDelim(d: string): void { this.delimiter = d; }
      openFindBar(): void { this.calls.push('find'); }
      findStep(): void {}
      destroy(): void { this.host.remove(); }
    },
  };
});

// 表格模块经真实模块图加载（替身只换 CsvView 类）：首次加载要等真实计时器，而 boot 之后是假计时器，
// 先在任何假计时器之前预热模块缓存（与 view-capabilities.test.ts 同一口径）。
await import('../src/csv-view/table');

const pm = vi.hoisted(() => ({ kernel: null as KernelDouble | null, text: 'hello' }));
vi.mock('../src/markdown-view/pm/view', () => ({
  /** 内核替身：只承载形态与只读状态（真实行为由 pm/kernel 测试覆盖）。 */
  createMarkdownKernel: vi.fn((options: { mode: string }) => {
    const kernel = {
      dirty: false, mode: options.mode, revision: 0, editable: options.mode === 'wysiwyg',
      getMarkdown: () => pm.text, destroy: vi.fn(),
      // 渲染预览与即时渲染原地互切只改可编辑态（与真实内核同口径）
      setMode: vi.fn((mode: string) => { kernel.mode = mode; kernel.editable = mode === 'wysiwyg'; }),
      setReadOnly: vi.fn(),
      /** 空文档替身：壳层挂载后扫描远程图片提示时访问 kernel.state.doc */
      state: { doc: { descendants() {} } },
    };
    pm.kernel = kernel;
    return kernel;
  }),
  MarkdownSurface: class {
    constructor(_host: unknown, public path: string, public kernel: unknown) {}
    get isDirty() { return (this.kernel as { dirty: boolean }).dirty; }
    get isReadOnly() { return !(this.kernel as { editable: boolean }).editable; }
    get needle() { return ''; }
    getContent() { return (this.kernel as { getMarkdown(): string }).getMarkdown(); }
    sourceAnchorLine() { return 1; }
    scrollToSourceLine(): void {}
    headings() { return []; }
    currentHeadingIndex() { return -1; }
    scrollToHeading() { return false; }
    setMode = vi.fn((mode: string) => (this.kernel as { setMode(m: string): void }).setMode(mode));
    setReadOnly = vi.fn(); openFindBar = vi.fn(); findStep = vi.fn(); destroy = vi.fn();
  },
}));

import { shell, settle, startShell } from './shell-behavior-harness';
import { open as openDialog } from '@tauri-apps/plugin-dialog';
import { fileStat, openFile, textReadAll, textRefresh } from '../src/common/ipc';
import type { OpenedInfo } from '../src/common/ipc';
import { CONFLICT_COMPARE_PREFIX } from '../src/common/tab-title';
import { t } from '../src/common/i18n';

// ── 契约清单（`|` 即 span.tb-sep；seg(a,b) 即分段控件内的两个按钮） ──
/** 左段：任何窗口状态（空态、txt、Markdown 三形态、只读 docx、两类对比）下完全相同。 */
const LEFT = [
  'file.newDraft', 'file.openFile', '|',
  'file.save', 'file.saveAs', 'file.compare', '|',
  'edit.undo', 'edit.redo', '|',
  'edit.cut', 'edit.copy', 'edit.paste', '|',
  'find.find', 'find.replace', 'find.goto',
];
/** 右端恒为命令面板与主题。 */
const RIGHT = ['tools.palette', 'view.theme'];
const TXT_CONTEXT = ['seg(view.tabEdit,view.tabLock)', 'edit.column', 'edit.format', 'view.wrap', 'view.font'];
/** Markdown 三形态同一份中段：开头是「源码 | 预览 | 即时」三态分段。 */
const MD_CONTEXT = ['seg(tbmd.source,tbmd.preview,tbmd.ir)', 'tbmd.headings', 'tbmd.bold', 'tbmd.italic', 'tbmd.strike', 'tbmd.inlineCode', 'tbmd.codeBlock', 'tbmd.link', 'tbmd.table', 'view.font'];
const DOCX_CONTEXT = ['seg(view.richDocx,view.text)', 'tbdocx.fit', 'tbdocx.100', 'tbdocx.zoomOut', 'tbdocx.zoomIn', 'tbdocx.paper', 'tbdocx.revisions'];
/** 普通对比与冲突快照对比同一份中段。 */
const CMP_CONTEXT = ['seg(tbcmp.side,tbcmp.unified)', 'tbcmp.wrap', 'tbcmp.onlyDiff', 'tbcmp.swap', 'tbcmp.expandAll', 'tbcmp.collapseAll'];
/** 图片 / PDF / 幻灯片 / 表格的中段（与各视图活动描述的清单同一份）。
 *  查找统一由左段常驻按钮、菜单与 Ctrl+F 提供：中段不再重复挂「查找」。 */
const IMG_CONTEXT = ['tbimg.fit', 'tbimg.100', 'tbimg.zoomOut', 'tbimg.zoomIn', 'tbimg.rotL', 'tbimg.rotR', 'tbimg.copy'];
const PDF_CONTEXT = ['tbpdf.fit', 'tbpdf.100', 'tbpdf.zoomOut', 'tbpdf.zoomIn', 'tbpdf.rotL', 'tbpdf.rotR'];
const PPTX_CONTEXT = ['seg(view.slides,view.pptxText)', 'tbpptx.prev', 'tbpptx.next', 'tbpptx.zoomOut', 'tbpptx.zoomIn'];
const CSV_CONTEXT = ['seg(tbcsv.source,tbcsv.table)', 'tbcsv.delim'];
const TBMD = ['tbmd.headings', 'tbmd.bold', 'tbmd.italic', 'tbmd.strike', 'tbmd.inlineCode', 'tbmd.codeBlock', 'tbmd.link', 'tbmd.table'];
const TBCMP = ['tbcmp.side', 'tbcmp.unified', 'tbcmp.wrap', 'tbcmp.onlyDiff', 'tbcmp.swap', 'tbcmp.expandAll', 'tbcmp.collapseAll'];
/** 只读 docx 下置灰且原因为「当前文档为只读」的左段动作。 */
const DOCX_READONLY = ['file.save', 'edit.undo', 'edit.redo', 'edit.cut', 'edit.paste', 'find.replace'];

const A = 'C:\\a.txt', B = 'C:\\b.txt', C = 'C:\\c.txt', MD = 'C:\\doc.md', DOCX = 'C:\\doc.docx';
const PNG = 'C:\\pic.png', PDF = 'C:\\doc.pdf', PPTX = 'C:\\deck.pptx', CSVF = 'C:\\data.csv';
const COMPARE = 'compare://' + encodeURIComponent(A) + '|' + encodeURIComponent(B);
const conflictPath = (disk: string): string => CONFLICT_COMPARE_PREFIX + encodeURIComponent(disk);
const ORIGINAL = { len: 10, modifiedMs: 100, isDir: false };
const CHANGED = { len: 12, modifiedMs: 150, isDir: false };

/** 路由桩按扩展名给出：.md → text + Markdown；.docx → rich + Docx；其余 → text。 */
const openInfo = (path: string): OpenedInfo => {
  const ext = required(path.split('.').pop()).toLowerCase();
  const route = ({ docx: 'rich', png: 'image', pdf: 'pdf', pptx: 'slides' } as Record<string, string>)[ext] ?? 'text';
  const language = ({ md: 'Markdown', docx: 'Docx', pptx: 'Pptx', pdf: 'Pdf', csv: 'CSV' } as Record<string, string>)[ext] ?? null;
  return { path, len: 10, modifiedMs: 100, route, language, readonly: false, binary: false } as OpenedInfo;
};

// ── DOM 读数 ──
const toolbar = (): HTMLElement => required(document.querySelector<HTMLElement>('#toolbar'));
const part = (cls: string): HTMLElement | null => toolbar().querySelector<HTMLElement>(`.${cls}`);
const button = (action: string, scope: ParentNode = toolbar()): HTMLButtonElement | null =>
  scope.querySelector<HTMLButtonElement>(`[data-action="${action}"]`);
/** 把一段工具栏的直接子节点写成签名：按钮记 data-action，分隔线记 |，分段记 seg(a,b)；出现未知节点直接报错。 */
function signature(group: Element): string[] {
  return [...group.children].map(el => {
    if (el.classList.contains('tb-sep')) return '|';
    if (el.classList.contains('seg')) {
      return `seg(${[...el.querySelectorAll<HTMLButtonElement>('button[data-action]')].map(b => b.dataset.action).join(',')})`;
    }
    if (el instanceof HTMLButtonElement && el.dataset.action) return el.dataset.action;
    throw new Error(`工具栏段内出现未知节点：<${el.tagName.toLowerCase()} class="${el.className}">`);
  });
}
const dataActions = (scope: Element): (string | undefined)[] =>
  [...scope.querySelectorAll<HTMLElement>('[data-action]')].map(el => el.dataset.action);
/** 恒定部分：左段清单与右端两项（任何窗口状态下调用都应成立）。 */
function expectConstantSegments(): void {
  const left = part('toolbar-left'), right = part('toolbar-right');
  expect(left, '#toolbar 缺 .toolbar-left').not.toBeNull();
  expect(right, '#toolbar 缺 .toolbar-right').not.toBeNull();
  expect(signature(required(left))).toEqual(LEFT);
  expect(dataActions(required(right))).toEqual(RIGHT);
}
function expectContext(expected: string[] | null): void {
  const context = part('toolbar-context');
  if (expected === null) { expect(context, '空态不应有中段').toBeNull(); return; }
  expect(context, '#toolbar 缺 .toolbar-context').not.toBeNull();
  expect(signature(required(context))).toEqual(expected);
}
const pressed = (action: string): string | null => button(action)?.getAttribute('aria-pressed') ?? null;
const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** 禁用态口径一（按钮）：类 disabled + aria-disabled="true"，title 为「标签 · 原因文案」。 */
function expectDisabled(action: string, labelKey: string, reasonKey: string): void {
  const b = button(action);
  expect(b, `缺工具栏按钮 ${action}`).not.toBeNull();
  expect(required(b).classList.contains('disabled'), `${action} 应有 disabled 类`).toBe(true);
  expect(required(b).getAttribute('aria-disabled'), `${action} 应 aria-disabled`).toBe('true');
  expect(required(b).title, `${action} title 应以标签开头`).toMatch(new RegExp(`^${escapeRe(t(labelKey))}`));
  expect(required(b).title, `${action} title 应为「标签 · 原因」`).toMatch(/ · /);
  expect(required(b).title, `${action} title 应含原因文案`).toContain(t(reasonKey));
}
/** 可用口径（动作注册表 + 按钮）：availability 为启用，按钮不置灰、无 aria-disabled。 */
function expectEnabled(action: string): void {
  const b = button(action);
  expect(b, `缺工具栏按钮 ${action}`).not.toBeNull();
  expect(shell.actions.availability(action), `${action} 应可用`).toEqual({ enabled: true });
  expect(required(b).classList.contains('disabled'), `${action} 不应置灰`).toBe(false);
  expect(required(b).hasAttribute('aria-disabled'), `${action} 不应 aria-disabled`).toBe(false);
}

// ── 壳层与状态 ──
let removeFocusListeners: (() => void) | undefined;
/** 启动壳层（真实工具栏）。动作注册表的窗口 focus 监听不随壳层销毁：截下来在用例末尾摘除，避免串到别的用例。 */
async function boot(): Promise<void> {
  vi.useFakeTimers();
  const listeners: EventListenerOrEventListenerObject[] = [];
  const add = window.addEventListener.bind(window);
  const spy = vi.spyOn(window, 'addEventListener').mockImplementation((type, listener, options) => {
    if (type === 'focus' && listener) listeners.push(listener);
    add(type, listener, options);
  });
  try { await startShell(); } finally {
    spy.mockRestore();
    removeFocusListeners = () => listeners.forEach(listener => { window.removeEventListener('focus', listener); });
  }
  await settle();
}
async function settleUntil(ready: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 100 && !ready(); i++) await settle();
  expect(ready(), what).toBe(true);
  await settle();
}
/** 经 CLI 打开路径（与 file.openFile 同一入口）；源码面等到该路径的编辑面就位。 */
async function open(path: string): Promise<void> {
  shell.cli([path]);
  await settleUntil(() => shell.store.active()?.path === path, `应打开 ${path}`);
  if (openInfo(path).route === 'text' && openInfo(path).language === null) {
    await settleUntil(() => shell.edit?.filePath === path && shell.edit.destroyed !== true, `${path} 的源码编辑面应就位`);
  }
}
/** 普通对比标签：compare://A|B（两个路径各自由 encodeURIComponent 编码）。 */
async function openCompare(): Promise<ToolbarCompare> {
  const before = cmp.views.length;
  shell.store.open({ path: COMPARE, route: 'text', language: null, scroll: 0 });
  await settleUntil(() => cmp.views.length > before && shell.actions.isEnabled('tbcmp.side'), '普通对比应挂上');
  return required(cmp.views.at(-1));
}
/** 脏标签遇外部修改 → 冲突条「对比差异」→ 冻结快照对比标签（桩与步骤同 ac-018-external-conflict）。 */
async function openConflictCompare(disk: string): Promise<ToolbarCompare> {
  await open(disk);
  shell.edit.opts.onStatus({ dirty: true, line: 1, col: 1 });
  vi.mocked(fileStat).mockResolvedValue(CHANGED);
  vi.mocked(textRefresh).mockResolvedValue({ len: CHANGED.len, changed: true });
  window.dispatchEvent(new Event('focus'));
  await settleUntil(() => !!document.querySelector('#conflictSlot .conflict-bar'), '应出现冲突条');
  const before = cmp.views.length;
  required(document.querySelector<HTMLElement>('#conflictSlot .conflict-compare')).click();
  await settleUntil(() => shell.store.active()?.path === conflictPath(disk) && cmp.views.length > before && shell.actions.isEnabled('tbcmp.side'), '应打开冲突快照对比标签');
  return required(cmp.views.at(-1));
}
async function mdMode(action: 'view.mdSource' | 'view.mdPreview' | 'view.mdWysiwyg', mode: 'md' | 'wysiwyg' | 'edit'): Promise<void> {
  expect(shell.actions.run(action), `${action} 应可执行`).toBe(true);
  await settleUntil(() => shell.getMode() === mode && (mode !== 'md' || !!shell.getMarkdownSurface()), `应切到 ${mode}`);
}
/** 按钮调用记录：用例在点击前清空记录，挂载期的布局 / 换行 / 字号早已写入；销毁不属于按钮调用，单列排除。 */
const buttonCalls = (view: ToolbarView): string[] => view.calls.filter((c: string) => c !== 'destroy');
beforeEach(() => {
  rich.views.length = 0;
  rich.ready = true;
  cmp.views.length = 0;
  img.views.length = 0;
  pdf.views.length = 0;
  pptx.views.length = 0;
  csv.views.length = 0;
  pm.kernel = null;
  pm.text = 'hello';
  shell.realToolbar = true;
  vi.mocked(openFile).mockImplementation(async path => openInfo(path));
  vi.mocked(fileStat).mockResolvedValue(ORIGINAL);
  vi.mocked(textReadAll).mockResolvedValue('hello');
  vi.mocked(textRefresh).mockResolvedValue({ len: ORIGINAL.len, changed: false });
  shell.confirm.mockReset();
});

afterEach(() => {
  removeFocusListeners?.();
  removeFocusListeners = undefined;
  vi.clearAllTimers();
  vi.useRealTimers();
});

describe('007/010 工具栏：真实挂载的 DOM 契约', () => {
  it('左段清单与右端两项在空态、txt、只读 docx、两类对比下逐项相同；「比较文件」带色紧跟「另存为」', async () => {
    await boot();
    expectConstantSegments();
    expectContext(null);
    const compare = required(button('file.compare'));
    expect(compare.classList.contains('tinted'), 'file.compare 应带 tinted').toBe(true);
    expect([...compare.classList].some(cls => /^t-(blue|violet|teal|amber|green|slate)$/.test(cls)), 'file.compare 应带一个 t-* 着色类').toBe(true);
    const left = signature(required(part('toolbar-left')));
    expect(left.indexOf('file.compare')).toBe(left.indexOf('file.saveAs') + 1);

    await open(A);
    expectConstantSegments();
    await open(DOCX);
    await settleUntil(() => shell.actions.isEnabled('tbdocx.fit'), 'Word 富预览应挂上');
    expectConstantSegments();
    await openCompare();
    expectConstantSegments();
    await openConflictCompare(C);
    expectConstantSegments();
  });

  it('空态：左段仍是完整清单但没有中段；新建 / 打开 / 比较可用，保存与撤销置灰并说明「请先打开文件」', async () => {
    await boot();
    expectConstantSegments();
    expectContext(null);
    for (const id of ['file.newDraft', 'file.openFile', 'file.compare']) expectEnabled(id);
    expect(shell.actions.availability('file.save')).toEqual({ enabled: false, reasonKey: 'action.noDocument' });
    expectDisabled('file.save', 'act.save', 'action.noDocument');
    expectDisabled('edit.undo', 'act.undo', 'action.noDocument');
  });

  it('txt：中段为「编辑 | 只读」分段 + 列模式 + 格式化 + 换行 + 字号，编辑态「编辑」按下', async () => {
    await boot();
    await open(A);
    expectConstantSegments();
    expectContext(TXT_CONTEXT);
    expect(pressed('view.tabEdit')).toBe('true');
    expect(pressed('view.tabLock')).toBe('false');
    // 非 Markdown 文本没有三态分段；view.md* 形态动作也不以按钮形式进工具栏
    expect(toolbar().querySelector('[data-action^="view.md"]')).toBeNull();
    expect(toolbar().querySelector('[data-action^="tbmd."]')).toBeNull();
  });

  /** 三态分段的按下态：[tbmd.preview, tbmd.ir, tbmd.source]，与当前形态一一对应。 */
  const segPressed = (): (string | null)[] => (['tbmd.preview', 'tbmd.ir', 'tbmd.source'] as const).map(id => pressed(id));
  /** 打开 Markdown：已有文件出厂默认进渲染预览（PM 面挂上是异步的，等到面就位）。 */
  async function openMarkdown(): Promise<void> {
    await open(MD);
    await settleUntil(() => shell.getMode() === 'md' && !!shell.getMarkdownSurface(), 'Markdown 应以渲染预览打开');
  }

  it('Markdown 源码：中段为三态分段 + 格式组 + 字号；「源码」按下，格式钮可用', async () => {
    await boot();
    await openMarkdown();
    await mdMode('view.mdSource', 'edit');
    expectConstantSegments();
    expectContext(MD_CONTEXT);
    expect(segPressed()).toEqual(['false', 'false', 'true']);
    // 三个分段按钮显示短标签（源码 / 预览 / 即时），都有可见文字
    expect([...required(part('toolbar-context')).querySelectorAll<HTMLButtonElement>('.seg > button')].map(b => b.textContent))
      .toEqual([t('tb.mdSource'), t('tb.mdPreview'), t('tb.mdWysiwyg')]);
    expect(toolbar().querySelector('[data-action^="view.md"]')).toBeNull();
    for (const id of TBMD) expectEnabled(id);
  });

  it('Markdown 即时渲染：同一份中段，「即时」按下，格式钮可用', async () => {
    await boot();
    await openMarkdown();
    await mdMode('view.mdWysiwyg', 'wysiwyg');
    expectConstantSegments();
    expectContext(MD_CONTEXT);
    expect(segPressed()).toEqual(['false', 'true', 'false']);
    expect(toolbar().querySelector('[data-action^="view.md"]')).toBeNull();
    for (const id of TBMD) expectEnabled(id);
  });

  it('Markdown 渲染预览（出厂默认）：同一份中段，「预览」按下；格式钮全部置灰，原因为「当前文档为只读」', async () => {
    await boot();
    await openMarkdown();
    expectConstantSegments();
    expectContext(MD_CONTEXT);
    expect(segPressed()).toEqual(['true', 'false', 'false']);
    expect(toolbar().querySelector('[data-action^="view.md"]')).toBeNull();
    // 口径一（动作注册表）：格式钮说明的是只读而非「不支持」
    expect(shell.actions.availability('tbmd.bold')).toEqual({ enabled: false, reasonKey: 'action.readOnly' });
    // 口径二（按钮）：全部格式钮置灰且 title 带只读原因
    for (const id of TBMD) {
      const b = required(button(id));
      expect(b, `缺格式钮 ${id}`).toBeTruthy();
      expect(b.classList.contains('disabled'), `${id} 应置灰`).toBe(true);
      expect(b.title, `${id} title 应含只读原因`).toContain(t('action.readOnly'));
    }
    expectDisabled('tbmd.bold', 'md.bold', 'action.readOnly');
    expectDisabled('tbmd.headings', 'md.headingBtn', 'action.readOnly');
  });

  it('只读 docx：中段为「富预览 | 文本」分段 + Word 七钮；保存/撤销/重做/剪切/粘贴/替换置灰原因为只读，新建/打开可用', async () => {
    await boot();
    await open(DOCX);
    await settleUntil(() => shell.actions.isEnabled('tbdocx.fit'), 'Word 富预览应挂上');
    expectConstantSegments();
    expectContext(DOCX_CONTEXT);
    expect(required(rich.views.at(-1)).path).toBe(DOCX);
    // 口径一（动作注册表）：六个改写类动作全部因只读不可用
    for (const id of DOCX_READONLY) expect(shell.actions.availability(id), id).toEqual({ enabled: false, reasonKey: 'action.readOnly' });
    // 口径二（按钮）：置灰态与 title 文案
    for (const [id, label] of [['file.save', 'act.save'], ['edit.paste', 'act.paste'], ['find.replace', 'act.replace']] as const) {
      expectDisabled(id, label, 'action.readOnly');
    }
    for (const id of ['file.newDraft', 'file.openFile']) expectEnabled(id);
    for (const id of ['tbdocx.fit', 'tbdocx.100', 'tbdocx.zoomOut', 'tbdocx.zoomIn', 'tbdocx.paper', 'tbdocx.revisions']) expectEnabled(id);
  });

  it('普通对比：七个对比动作都执行在活动实例上；切走再切回后落在新实例，旧实例不再接收', async () => {
    await boot();
    const first = await openCompare();
    expectContext(CMP_CONTEXT);
    for (const id of TBCMP) expectEnabled(id);
    const index = shell.store.tabs.findIndex((tab: { path: string }) => tab.path === COMPARE);
    await open(A); // 切走：对比实例随标签离屏
    shell.store.activate(index);
    await settleUntil(() => cmp.views.length > 1 && shell.actions.isEnabled('tbcmp.side'), '切回后对比应重新挂上');
    const active = required(cmp.views.at(-1));
    expect(active).not.toBe(first);
    expect(shell.actions.availability('tbcmp.swap')).toEqual({ enabled: true });

    first.calls.length = 0;
    active.calls.length = 0;
    for (const id of TBCMP) required(button(id)).click();
    // 挂载时壳层按保存的偏好开了折行（出厂开）、仅看差异出厂开：双态开关点一下是「取反」而不是写死 true
    expect(buttonCalls(active)).toEqual(['layout:side', 'layout:unified', 'wrap:false', 'onlyDiff:false', 'swap', 'expandAll', 'collapseAll']);
    expect(buttonCalls(first)).toEqual([]);
  });

  /** 中段可见性不变量：每枚按钮都有可见图标或非空文本；左段常驻的动作不得在中段再出现一次。 */
  function expectContextVisibleAndDistinct(): void {
    const context = part('toolbar-context');
    if (!context) return;
    const leftActions = new Set(dataActions(required(part('toolbar-left'))));
    for (const b of context.querySelectorAll<HTMLButtonElement>('button.tb')) {
      const id = required(b.dataset.action);
      const hasGlyph = b.querySelector('svg.ic') !== null;
      const hasText = (b.textContent ?? '').replace('▾', '').trim() !== '';
      expect(hasGlyph || hasText, `${id} 既没有图标也没有文字（空白隐形按钮）`).toBe(true);
      expect(leftActions.has(id), `${id} 与左段常驻按钮重复`).toBe(false);
    }
    // 全工具栏每个动作至多一枚按钮：查找只在左段
    const all = dataActions(toolbar());
    expect(new Set(all).size, '工具栏出现重复动作').toBe(all.length);
    expect(all.filter(id => id === 'find.find')).toEqual(['find.find']);
  }

  it('全视图中段可见性：每枚按钮都有图标或文字，且不与左段常驻按钮重复（没有第二个「查找」）', async () => {
    await boot();
    expectContextVisibleAndDistinct(); // 空态无中段
    await open(A);
    expectContextVisibleAndDistinct();
    await openMarkdown();
    expectContextVisibleAndDistinct();
    await mdMode('view.mdWysiwyg', 'wysiwyg');
    expectContextVisibleAndDistinct();
    await mdMode('view.mdSource', 'edit');
    expectContextVisibleAndDistinct();
    for (const [path, ready] of [
      [PNG, () => shell.actions.isEnabled('tbimg.rotL')],
      [PDF, () => shell.actions.isEnabled('tbpdf.rotL')],
      [DOCX, () => shell.actions.isEnabled('tbdocx.revisions')],
      [PPTX, () => shell.actions.isEnabled('tbpptx.next')],
      [CSVF, () => shell.actions.isEnabled('tbcsv.delim')],
    ] as const) {
      await open(path);
      await settleUntil(ready, `${path} 的视图应接管`);
      expectContextVisibleAndDistinct();
    }
    await openCompare();
    expectContextVisibleAndDistinct();
    await openConflictCompare(C);
    expectContextVisibleAndDistinct();
  });

  it('表格 / PDF / 幻灯片：查找仍可用，但只由左段常驻按钮提供，点击落到各自视图', async () => {
    await boot();
    for (const [path, ready] of [
      [CSVF, () => shell.actions.isEnabled('tbcsv.delim')],
      [PDF, () => shell.actions.isEnabled('tbpdf.rotL')],
      [PPTX, () => shell.actions.isEnabled('tbpptx.next')],
    ] as const) {
      await open(path);
      await settleUntil(ready, `${path} 的视图应接管`);
      expectEnabled('find.find');
      expect(required(part('toolbar-context')).querySelector('[data-action="find.find"]'), `${path} 中段不应再有查找`).toBeNull();
    }
    required(pptx.views.at(-1)).calls.length = 0;
    required(button('find.find')).click();
    expect(required(pptx.views.at(-1)).calls).toEqual(['find']);
  });

  it('对比双态开关可双向切换并带选中态：自动折行 / 仅看差异读活动实例的当前值', async () => {
    await boot();
    const view = await openCompare();
    expect([pressed('tbcmp.wrap'), pressed('tbcmp.onlyDiff')]).toEqual(['true', 'true']); // 折行跟随保存的偏好（出厂开），仅看差异出厂开
    required(button('tbcmp.wrap')).click();
    expect([view.wrap, pressed('tbcmp.wrap')]).toEqual([false, 'false']);
    expect(required(button('tbcmp.wrap')).classList.contains('toggle-on')).toBe(false);
    required(button('tbcmp.wrap')).click();
    expect([view.wrap, pressed('tbcmp.wrap')]).toEqual([true, 'true']);
    expect(required(button('tbcmp.wrap')).classList.contains('toggle-on')).toBe(true);
    required(button('tbcmp.onlyDiff')).click();
    expect([view.onlyDiff, pressed('tbcmp.onlyDiff')]).toEqual([false, 'false']);
    required(button('tbcmp.onlyDiff')).click();
    expect([view.onlyDiff, pressed('tbcmp.onlyDiff')]).toEqual([true, 'true']);
  });

  it('对比并排 / 统一分段带按下态：切换后选中态跟随当前布局', async () => {
    await boot();
    const view = await openCompare();
    expect([pressed('tbcmp.side'), pressed('tbcmp.unified')]).toEqual(['true', 'false']);
    required(button('tbcmp.unified')).click();
    expect([view.layout, pressed('tbcmp.side'), pressed('tbcmp.unified')]).toEqual(['unified', 'false', 'true']);
    required(button('tbcmp.side')).click();
    expect([view.layout, pressed('tbcmp.side'), pressed('tbcmp.unified')]).toEqual(['side', 'true', 'false']);
  });

  it('对比输入文件被改写 →「重新加载」：经壳层原地重挂，工具栏动作、字号缩放与查找都落到新实例，「仅看差异」的选择带过去', async () => {
    await boot();
    const first = await openCompare();
    required(button('tbcmp.onlyDiff')).click(); // 关掉仅看差异（它不是持久化偏好，重载后要跟着走）
    expect(first.onlyDiff).toBe(false);
    first.calls.length = 0;
    // 视图头部「重新加载」按钮的回调（CompareView.opts.onReload）
    (first.opts as { onReload: () => void }).onReload();
    await settleUntil(() => cmp.views.at(-1) !== first && shell.actions.isEnabled('tbcmp.side'), '应经壳层路由重挂出新的对比实例');
    const next = required(cmp.views.at(-1));
    expect(first.calls, '旧实例由壳层拆除（不再靠转发苟活）').toEqual(['destroy']);
    expect([next.onlyDiff, next.wrap], '仅看差异带过去；折行仍读保存的偏好').toEqual([false, true]);
    expect(pressed('tbcmp.onlyDiff')).toBe('false');

    next.calls.length = 0;
    for (const id of ['tbcmp.expandAll', 'tbcmp.collapseAll', 'tbcmp.unified']) required(button(id)).click();
    expect(buttonCalls(next)).toEqual(['expandAll', 'collapseAll', 'layout:unified']);
    expect(buttonCalls(first)).toEqual([]);

    const size = shell.getSettings().fontSize ?? 12;
    next.calls.length = 0;
    expect(shell.actions.run('view.zoomIn'), '字号缩放应可用').toBe(true);
    expect(next.calls).toEqual([`font:${size + 1}`]);

    next.calls.length = 0;
    expect(shell.actions.run('find.find'), '对比查找应可用').toBe(true);
    expect(next.calls).toEqual(['find']);
    expect(shell.store.active()?.path).toBe(COMPARE);
  });

  it('Word 双态开关：纸张外观与修订明细可双向切换并带选中态', async () => {
    await boot();
    await open(DOCX);
    await settleUntil(() => shell.actions.isEnabled('tbdocx.revisions'), 'Word 富预览应挂上');
    const view = required(rich.views.at(-1));
    expect([pressed('tbdocx.paper'), pressed('tbdocx.revisions')]).toEqual(['false', 'false']);
    required(button('tbdocx.paper')).click();
    expect([shell.getSettings().docxPaper, pressed('tbdocx.paper')]).toEqual(['white', 'true']);
    required(button('tbdocx.paper')).click();
    expect([shell.getSettings().docxPaper, pressed('tbdocx.paper')]).toEqual(['theme', 'false']);
    required(button('tbdocx.revisions')).click();
    expect([view.revisionsOpen, pressed('tbdocx.revisions')]).toEqual([true, 'true']);
    required(button('tbdocx.revisions')).click();
    expect([view.revisionsOpen, pressed('tbdocx.revisions')]).toEqual([false, 'false']);
  });

  it('冲突快照对比：交换置灰并说明「冲突快照为冻结对比」，其余对比动作可用；点击不落到实例，其余动作落在活动实例', async () => {
    await boot();
    const view = await openConflictCompare(C);
    expectConstantSegments();
    expectContext(CMP_CONTEXT);
    expect(shell.actions.availability('tbcmp.swap')).toEqual({ enabled: false, reasonKey: 'action.frozenSnapshot' });
    expectDisabled('tbcmp.swap', 'cmp.swap', 'action.frozenSnapshot');
    for (const id of TBCMP.filter(id => id !== 'tbcmp.swap')) expectEnabled(id);

    view.calls.length = 0;
    required(button('tbcmp.swap')).click();
    expect(shell.actions.run('tbcmp.swap'), '冻结快照下 run 应被守卫拒绝').toBe(false);
    required(button('tbcmp.unified')).click();
    required(button('tbcmp.expandAll')).click();
    expect(buttonCalls(view)).toEqual(['layout:unified', 'expandAll']);
  });

  it('侧栏头部直接依次为 标题 / 返回上级 / 折叠 / 关闭；没有文件动作组与「⋯」折叠菜单；树动作仍注册可用', async () => {
    await boot();
    const checkHead = (): void => {
      const head = document.querySelector<HTMLElement>('#sidebar .panel-head');
      expect(head, '缺侧栏头部').not.toBeNull();
      const kids = [...required(head).children] as HTMLElement[];
      expect(kids, '头部直接子元素应恰为四个').toHaveLength(4);
      expect(kids[0].classList.contains('panel-title'), '第一个应为标题').toBe(true);
      expect(kids.slice(1).every(el => el.tagName === 'BUTTON'), '其余三个应为按钮').toBe(true);
      expect(kids[1].classList.contains('pa-up'), '第二个应为返回上级').toBe(true);
      expect(kids[2].classList.contains('pa-collapse'), '第三个应为折叠').toBe(true);
      expect(kids[3].title, '第四个应为关闭按钮').toBe(t('sidebar.close'));
      // 树根为盘符根 / 空态：不能上行 → 返回上级按钮隐藏
      expect((kids[1] as HTMLElement).style.display, '不可上行时 .pa-up 应 display:none').toBe('none');
      expect(document.querySelector('#sidebar .pa-file-actions, #sidebar .pa-overflow, #sidebar .pa-overflow-menu')).toBeNull();
    };
    checkHead(); // 空态
    await open(A);
    checkHead(); // 打开 C:\\a.txt：树根是盘符根，仍不可上行
    for (const id of ['tree.newFile', 'tree.newFolder', 'tree.refresh']) {
      expect(shell.actions.get(id), `${id} 应仍注册`).toBeTruthy();
      expect(shell.actions.availability(id), `${id} 应可用`).toEqual({ enabled: true });
    }
  });

  it('侧栏 ↑：打开文件夹的根上关闭它回到无根，进入其子目录时先返回上级', async () => {
    await boot();
    const bridge = shell as unknown as { getTreeRoot: () => { root: string | null; explicit: boolean } };
    const upBtn = required(document.querySelector<HTMLButtonElement>('#sidebar .pa-up'));

    vi.mocked(openDialog).mockResolvedValueOnce('E:\\ws');
    expect(shell.actions.run('file.openFolder')).toBe(true);
    await settleUntil(() => bridge.getTreeRoot().root === 'E:\\ws', '打开文件夹应设置显式树根');
    expect(bridge.getTreeRoot().explicit).toBe(true);
    expect(upBtn.style.display).not.toBe('none');
    expect(upBtn.title).toBe(t('sidebar.closeRoot'));

    // 从打开的文件夹进入子目录（树/路径框通道）：↑ 仍先返回上级，不关闭
    (shell.tree.opts.onOpenPath as (path: string, viaPathBox: boolean) => void)('E:\\ws\\sub', true);
    await settleUntil(() => bridge.getTreeRoot().root === 'E:\\ws\\sub', '应把根换到子目录');
    expect(upBtn.title).toBe(t('sidebar.upRoot'));
    upBtn.click();
    await settleUntil(() => bridge.getTreeRoot().root === 'E:\\ws', '↑ 应先回到打开的文件夹');
    expect(upBtn.title).toBe(t('sidebar.closeRoot'));

    // 当前根就是打开的文件夹：↑ 关闭它，根回到无标签时的空态
    upBtn.click();
    await settleUntil(() => bridge.getTreeRoot().root === null, '↑ 应关闭打开的文件夹');
    expect(bridge.getTreeRoot().explicit).toBe(false);
    expect(upBtn.style.display).toBe('none');
  });

  it('图片：打开后中段为图像动作组（真实 DOM 次序），按钮可用且执行落在活动实例；切走即消失', async () => {
    await boot();
    await open(PNG);
    await settleUntil(() => shell.actions.isEnabled('tbimg.rotL'), '图片视图应接管');
    expectContext(IMG_CONTEXT);
    for (const id of IMG_CONTEXT) expectEnabled(id);
    required(button('tbimg.rotL')).click();
    expect(required(img.views.at(-1)).calls).toEqual(['rot:-1']);
    await open(A);
    await settleUntil(() => shell.actions.isEnabled('edit.undo') !== true, '已切到源码标签');
    expect(button('tbimg.rotL')).toBeNull();
  });

  it('PDF：中段为阅读缩放/旋转与查找；旋转按钮可用，挂在 PDF 自己的动作上（不是字号）', async () => {
    await boot();
    await open(PDF);
    await settleUntil(() => shell.actions.isEnabled('tbpdf.rotL'), 'PDF 视图应接管');
    expectContext(PDF_CONTEXT);
    for (const id of PDF_CONTEXT) expectEnabled(id);
    required(button('tbpdf.rotR')).click();
    expect(required(pdf.views.at(-1)).calls).toEqual(['rot:1']);
  });

  it('幻灯片：中段为「幻灯片 | 文本」分段 + 翻页与相对缩放；翻页可用，字号走活动描述的 zoom', async () => {
    await boot();
    await open(PPTX);
    await settleUntil(() => shell.actions.isEnabled('tbpptx.next'), '幻灯片视图应接管');
    expectContext(PPTX_CONTEXT);
    for (const id of ['tbpptx.prev', 'tbpptx.next', 'tbpptx.zoomOut', 'tbpptx.zoomIn']) expectEnabled(id);
    required(button('tbpptx.next')).click();
    expect(required(pptx.views.at(-1)).calls).toEqual(['page:1']);
    expect(shell.actions.isEnabled('view.zoomIn'), '幻灯片支持字号偏好').toBe(true);
  });

  it('CSV 表格：中段为源码/表格切换、分隔符与表格查找；delim 弹层可用，表格查找可用', async () => {
    await boot();
    await open(CSVF);
    await settleUntil(() => shell.actions.isEnabled('tbcsv.delim'), '表格视图应接管');
    expectContext(CSV_CONTEXT);
    expectEnabled('tbcsv.delim');
    expectEnabled('find.find');
    expect(shell.actions.isEnabled('tbcsv.table')).toBe(true);
    required(button('tbcsv.delim')).click();
    const semi = [...document.querySelectorAll<HTMLElement>('.ctx-menu [role="menuitem"]')].find(el => (el.textContent ?? '').includes(';'));
    expect(semi, '分隔符弹层应列出分号项').toBeTruthy();
    required(semi).click();
    expect(required(csv.views.at(-1)).delimiter).toBe(';');
    required(csv.views.at(-1)).calls.length = 0;
    required(button('find.find')).click();
    expect(required(csv.views.at(-1)).calls).toEqual(['find']);
  });
  it('源码编辑面的编辑状态一变，左段撤销 / 重做跟着读新状态（不再停在挂载那一刻的置灰态）', async () => {
    await boot();
    await open(A);
    const undoButton = () => required(button('edit.undo'));
    const redoButton = () => required(button('edit.redo'));
    expect(undoButton().classList.contains('disabled')).toBe(true);
    // 替身带一份真实的编辑器历史：一次键入之后撤销可用。
    // 撤销深度读的函数随伴生模块异步装载（动态 import，假定时器驱动不了）：让出真实宏任务，等它能读出这份历史的深度
    vi.useRealTimers();
    const yieldMacrotask = (): Promise<void> => { const { promise, resolve } = Promise.withResolvers<void>(); setTimeout(resolve, 0); return promise; };
    const typed = EditorState.create({ doc: 'abc', extensions: [history()] }).update({ changes: { from: 3, insert: 'x' } }).state;
    shell.edit.view = { state: typed };
    for (let i = 0; i < 200 && !shell.actions.availability('edit.undo').enabled; i++) await yieldMacrotask();
    expect(shell.actions.availability('edit.undo'), '伴生模块装载后应能读出历史深度').toEqual({ enabled: true });
    // 上报编辑状态之前，按钮仍停在挂载那一刻的置灰态；上报之后才跟着读新状态
    expect(undoButton().classList.contains('disabled')).toBe(true);
    shell.edit.opts.onStatus({ dirty: true, line: 1, col: 1 });
    await settleUntil(() => !undoButton().classList.contains('disabled'), '键入后「撤销」应变为可用');
    expectEnabled('edit.undo');
    expect(redoButton().classList.contains('disabled'), '尚无可重做').toBe(true);
    // 撤回到起点：撤销置灰、重做可用
    let undone: EditorState | null = null;
    undo({ state: typed, dispatch: tr => { undone = tr.state; } });
    if (!undone) throw new Error('undo 没有产生新状态');
    shell.edit.view = { state: undone };
    shell.edit.opts.onStatus({ dirty: false, line: 1, col: 1 });
    await settleUntil(() => !redoButton().classList.contains('disabled'), '撤回后「重做」应变为可用');
    expectEnabled('edit.redo');
    expect(undoButton().classList.contains('disabled'), '撤回到起点后「撤销」应置灰').toBe(true);
  });
});
