// @vitest-environment jsdom
import { required } from './required';
import { afterEach, beforeEach, expect, it, vi, type Mock } from 'vitest';

import type { ShellEditOptions } from './shell-behavior-harness';

const bridge = vi.hoisted(() => ({
  MarkdownSurface: vi.fn(),
  surface: null as null | Record<string, unknown>,
  /** 替身大纲/锚点数据源（真实行为由 pm/navigation.test.ts 与 prose-anchor.test.ts 覆盖） */
  heads: [] as Array<{ level: number; text: string; id: string; position: number }>,
  anchorLine: undefined as number | undefined,
  currentHeading: -1,
  /** 本用例创建过的内核替身（按创建顺序；脏稿切换用例据此取内核） */
  kernels: [] as Array<{ dirty: boolean }>,
}));

/** 流式查看面替身（US1 T007 的 >10 MiB 用例会挂到它；真实窗口化由 ac-002 / ac-005 覆盖）。
 *  mountError 非空时 mount() 拒绝——挂载失败回滚用例据此注入。 */
const stream = vi.hoisted(() => ({
  views: [] as Array<{ path: string; host: HTMLElement; destroyed: boolean }>,
  mountError: null as unknown,
}));
vi.mock('../src/text-view/view', () => ({
  TextView: class {
    opts: unknown;
    path: string;
    host: HTMLElement;
    destroyed = false;
    constructor(host: HTMLElement, path: string, opts: unknown) { this.host = host; this.path = path; this.opts = opts; stream.views.push(this); }
    async mount() { if (stream.mountError) throw stream.mountError; } destroy() { this.destroyed = true; }
    setInvisibleVisible() {} setHighlightLanguage() {} setFontSize() {} setLineNumbersVisible() {}
    goToLine() {} openFindBar() {} openGotoBar() {} findStep() {} toggleFollow() {} hasRectSelection() { return false; }
    prevBookmark() {} nextBookmark() {} captureScrollAnchor() {} restoreScrollAnchor() {} railAdapter() { return null; }
  },
}));

vi.mock('../src/markdown-view/pm/view', () => ({
  /** 最小内核替身：只承载路由测试需要的模式与只读状态，真实行为由 kernel.test.ts 覆盖。 */
  createMarkdownKernel: vi.fn((options: { mode: string; source?: string; inheritedDirty?: boolean; readOnly?: boolean; onDocumentChange?: () => void; onUpdate?: (kernel: unknown) => void }) => {
    const kernel = {
      dirty: options.inheritedDirty === true,
      mode: options.mode,
      revision: 0,
      editable: options.mode === 'wysiwyg' && options.readOnly !== true,
      /** 空文档替身：壳层挂载后扫描远程图片提示时访问 kernel.state.doc */
      state: { doc: { descendants() {} } },
      /** 正文替身：初值为挂载源文本；用例经 replace() 模拟用户在 PM 面内改稿（脏稿切换用例） */
      text: typeof options.source === 'string' ? options.source : 'hello',
      getMarkdown: () => kernel.text,
      /** 模拟 PM 面内的一次编辑：换正文、置脏，并按真实内核口径通知壳层文档已变化 */
      replace: (next: string) => { kernel.text = next; kernel.dirty = true; kernel.revision += 1; options.onDocumentChange?.(); options.onUpdate?.(kernel); },
      destroy: vi.fn(),
      setMode: vi.fn((m: string) => { kernel.mode = m; kernel.editable = m === 'wysiwyg' && !kernel.readOnly; }),
      setReadOnly: vi.fn((r: boolean) => { kernel.readOnly = r; kernel.editable = kernel.mode === 'wysiwyg' && !r; }),
      readOnly: options.readOnly === true,
    };
    bridge.kernels.push(kernel);
    return kernel;
  }),
  MarkdownSurface: bridge.MarkdownSurface,
}));

import { shell, startShell, settle } from './shell-behavior-harness';
import { EditorState } from '@codemirror/state';
import { t } from '../src/common/i18n';
import { fileStat, openFile, textOpen, textSave } from '../src/common/ipc';

afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); });

/** 外壳默认把语言设为 null；这里让 .md 按真实打开路径被识别为 Markdown。 */
async function startMarkdownShell() {
  await startShell();
  vi.mocked(openFile).mockImplementation(async path => ({
    path, len: 10, modifiedMs: 100, route: 'text', binary: false,
    language: path.endsWith('.md') ? 'Markdown' : null, readonly: false,
  }));
}

beforeEach(() => {
  shell.realToolbar = false;
  shell.realMenubar = false;
  shell.EditViewImpl = null; // 脏稿切换用例会换成带 view 的源码面替身，逐例复位到夹具缺省
  // 体量边界用例会改写 openFile / textOpen / fileStat 的返回；夹具的 clearAllMocks 不复位实现，这里逐例复位到夹具缺省
  vi.mocked(textOpen).mockImplementation(async () => ({ path: '', len: 10, encoding: { name: 'UTF-8', source: 'heuristic', verified: true }, newline: 'lf', mixed: false, totalLines: 1, indexReady: true }));
  vi.mocked(fileStat).mockImplementation(async () => ({ len: 10, modifiedMs: 100, isDir: false }));
  bridge.surface = null;
  bridge.kernels.length = 0;
  stream.views.length = 0;
  stream.mountError = null;
  bridge.heads = [];
  bridge.anchorLine = undefined;
  bridge.currentHeading = -1;
  bridge.MarkdownSurface.mockReset();
  bridge.MarkdownSurface.mockImplementation(function (this: unknown, _host: HTMLElement, path: string, kernel: { dirty: boolean; editable: boolean; getMarkdown(): string; setMode(m: string): void; setReadOnly(r: boolean): void }) {
    const surface = {
      path, kernel,
      get isDirty() { return kernel.dirty; },
      get isReadOnly() { return !kernel.editable; },
      get needle() { return ''; },
      getContent: () => kernel.getMarkdown(),
      headings: () => bridge.heads,
      sourceAnchorLine: () => bridge.anchorLine,
      scrollToSourceLine: vi.fn(),
      currentHeadingIndex: () => bridge.currentHeading,
      scrollToHeading: vi.fn(),
      setMode: vi.fn((m: string) => kernel.setMode(m)),
      setReadOnly: vi.fn((r: boolean) => kernel.setReadOnly(r)),
      openFindBar: vi.fn(),
      findStep: vi.fn(),
      destroy: vi.fn(),
    };
    bridge.surface = surface;
    return surface;
  });
});


it('Markdown 文件默认进入渲染预览（严格只读），状态栏模式格列出三形态且无分屏', async () => {
  vi.useFakeTimers();
  await startMarkdownShell();
  shell.cli(['C:\\doc.md']);
  await settleDeep();
  expect(shell.getMode()).toBe('md');
  expect(surface()?.isReadOnly).toBe(true);
  const mode = required([...document.querySelectorAll<HTMLElement>('.st-cell')].find(el => el.getAttribute('aria-label') === t('st.tip.mode')));
  expect(mode).toBeTruthy();
  mode.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  const labels = ctxLabels(document);
  for (const key of ['act.mdSource', 'act.mdPreview', 'act.mdWysiwyg']) {
    expect(labels.some(x => x.includes(t(key)))).toBe(true);
  }
  // 分屏已退役：菜单与字典都不得回潮（词条 act.mdSplit 等已删除，按字面查任何分屏/split 命名）
  expect(labels.some(x => /分屏|split/i.test(x))).toBe(false);
  expect(t('act.mdSplit')).toBe('act.mdSplit');
});

it('三种形态共用同一文档与内核：渲染预览下壳层不接管 Ctrl+V，形态原地切换，锁定状态随只读开关变化', async () => {
  vi.useFakeTimers();
  await startMarkdownShell();
  shell.cli(['C:\\doc.md']);
  await settleDeep();
  // 壳层的 Ctrl+V 粘贴动作只服务源码面：PM 两形态必须把原生 paste 事件留给内核仲裁
  //（被壳层 preventDefault 就拿不到 text/html 与位图 files）
  expect(shell.actions.isEnabled('edit.paste')).toBe(false);
  shell.actions.run('view.mdSource');
  await settleDeep();
  expect(shell.actions.isEnabled('edit.paste')).toBe(true);
  shell.actions.run('view.mdPreview');
  await settleDeep();
  expect(shell.actions.isEnabled('edit.paste')).toBe(false);
  expect(shell.flash.mock.calls.map(call => String(call[0]))).toEqual([]);
  expect(bridge.surface).not.toBeNull();
  const first = required(bridge.surface);
  shell.actions.run('view.mdWysiwyg');
  await settleDeep();
  expect(bridge.surface).toBe(first);
  expect(first.setMode).toHaveBeenLastCalledWith('wysiwyg');
  shell.actions.run('view.readOnly');
  await settleDeep();
  expect(first.setReadOnly).toHaveBeenLastCalledWith(true);
  shell.actions.run('view.readOnly');
  await settleDeep();
  expect(first.setReadOnly).toHaveBeenLastCalledWith(false);
});

it('只读渲染预览下保存动作不可用，源码模式恢复', async () => {
  vi.useFakeTimers();
  await startMarkdownShell();
  shell.cli(['C:\\doc.md']);
  await settleDeep();
  expect(shell.getMode()).toBe('md');
  expect(shell.actions.isEnabled('file.save')).toBe(false);
  expect(textSave).not.toHaveBeenCalled();
  shell.actions.run('view.mdSource');
  await settleDeep();
  expect(shell.getMode()).toBe('edit');
});

it('状态栏模式格：渲染预览=琥珀只读锁；源码/即时渲染=编辑态；全局只读时即时渲染显示「只读」并带锁标', async () => {
  vi.useFakeTimers();
  await startMarkdownShell();
  shell.cli(['C:\\doc.md']);
  await settleDeep();
  const modeCell = () => required(document.querySelector<HTMLElement>('.st-cell.mode-cell'));
  const state = () => ({ text: modeCell().textContent, editing: modeCell().classList.contains('editing'), preview: modeCell().classList.contains('preview') });
  // 打开即渲染预览：严格只读——模式名「渲染预览」，以琥珀锁标（preview 态）表明只读
  expect(state()).toEqual({ text: t('act.mdPreview'), editing: false, preview: true });
  shell.actions.run('view.mdSource');
  await settleDeep();
  expect(state()).toEqual({ text: t('st.md.source'), editing: true, preview: false });
  shell.actions.run('view.mdPreview');
  await settleDeep();
  expect(state()).toEqual({ text: t('act.mdPreview'), editing: false, preview: true });
  shell.actions.run('view.mdWysiwyg');
  await settleDeep();
  expect(state()).toEqual({ text: t('st.mode.wysiwyg'), editing: true, preview: false });
  // 全局只读：即时渲染仍是当前模式，但显示「只读」并换成锁标
  shell.actions.run('view.readOnly');
  await settleDeep();
  expect(state()).toEqual({ text: t('status.readonly'), editing: false, preview: true });
  // 渲染预览下全局只读不重复改写模式名（它本就是只读形态）
  shell.actions.run('view.mdPreview');
  await settleDeep();
  expect(state()).toEqual({ text: t('act.mdPreview'), editing: false, preview: true });
  shell.actions.run('view.readOnly');
  await settleDeep();
  shell.actions.run('view.mdWysiwyg');
  await settleDeep();
  expect(state()).toEqual({ text: t('st.mode.wysiwyg'), editing: true, preview: false });
  // 命令面板里的 Markdown 条目：三种形态加两个沉浸写作开关
  const palette = shell.actions.all().map((def: { id: string }) => def.id).filter((id: string) => id.startsWith('view.md'));
  expect(palette.sort()).toEqual(['view.mdFocusMode', 'view.mdPreview', 'view.mdSource', 'view.mdTypewriterMode', 'view.mdWysiwyg']);
  modeCell().dispatchEvent(new MouseEvent('click', { bubbles: true }));
  const labels = ctxLabels(document);
  expect(labels.filter(x => x.includes(t('act.mdSource')) || x.includes(t('act.mdPreview')) || x.includes(t('act.mdWysiwyg')))).toHaveLength(3);
});

// ═══════════════════════ 顶部三态分段 / 形态入口 / 体量边界 / 脏稿切换 / 失败恢复 / 全局只读 ═══════════════════════
// 契约：工具栏中段在 #toolbar .toolbar-context；Markdown 下的三态分段为
// .seg > button[data-action="tbmd.preview" | "tbmd.ir" | "tbmd.source"]，按下态用 aria-pressed="true"，
// 与当前形态一一对应；不可用项 = 类 disabled + aria-disabled="true" + title「名称 · 原因文案」，不设原生 disabled。
// 断言按契约与真实架构写：PM 面跨形态不驻留是既定设计（面可重建、内核复用、内容/脏标/撤销随内核），
// 不断言「同一个面实例」。取不到节点时先 expect(...).toBeTruthy() 再使用，保证红是断言红而非夹具 TypeError。

const MiB = 1024 * 1024;
const MD = 'C:\\doc.md';
type Kernel = { dirty: boolean; editable: boolean; mode: string; text: string; getMarkdown(): string; replace(next: string): void };
type Surface = { path: string; kernel: Kernel; isReadOnly: boolean; isDirty: boolean; getContent(): string; destroy: Mock<() => void>; setReadOnly: Mock<(r: boolean) => void> };

/** 让较长的异步挂载链（动态 import、重挂、模式格/菜单栏重建）跑完：只用微任务轮。
 *  用例一律 vi.useFakeTimers()：boot 会登记 2s 的外部变更轮询且从不清理，真实计时器下前几例的
 *  轮询会在后几例里醒来，用「现在的 fileStat 桩」去重载旧启动的标签（改写 shell.edit / flash）。 */
async function settleDeep() {
  for (let i = 0; i < 3; i++) await settle();
}
const surface = () => bridge.surface as unknown as Surface | null;

/** 工具栏中段按钮；seg=true 时按契约限定为 .seg 的直接子按钮 */
function contextButton(action: string, seg = false): HTMLElement | null {
  return document.querySelector<HTMLElement>(`#toolbar .toolbar-context ${seg ? '.seg > ' : ''}button[data-action="${action}"]`);
}
function need(el: HTMLElement | null, what: string): HTMLElement {
  expect(el, `工具栏中段缺少 ${what}`).toBeTruthy();
  return required(el);
}
const SEG = ['tbmd.source', 'tbmd.preview', 'tbmd.ir'] as const;
const segActions = () => [...document.querySelectorAll<HTMLButtonElement>('#toolbar .toolbar-context .seg > button[data-action]')].map(b => b.dataset.action);
/** 三态分段的按下态：[tbmd.source, tbmd.preview, tbmd.ir] */
const segState = () => SEG.map(action => need(contextButton(action, true), `三态分段按钮 ${action}`).getAttribute('aria-pressed'));
function clickSeg(action: string) { need(contextButton(action, true), `三态分段按钮 ${action}`).click(); }

const triplet = () => [t('act.mdSource'), t('act.mdPreview'), t('act.mdWysiwyg')];
const ctxLabels = (root: ParentNode) => [...root.querySelectorAll<HTMLElement>('.ctx-label')].map(el => el.textContent ?? '');
const ctxRows = (root: HTMLElement) => [...root.children].filter((el): el is HTMLElement => el instanceof HTMLElement && el.classList.contains('ctx-action'));

/** 状态栏模式格菜单（真实点击路径：popupAbove → mdModeMenuItems） */
function openModeCellMenu(): HTMLElement {
  const cell = [...document.querySelectorAll<HTMLElement>('.st-cell')].find(el => el.getAttribute('aria-label') === t('st.tip.mode'));
  expect(cell, '状态栏缺少模式格').toBeTruthy();
  required(cell).dispatchEvent(new MouseEvent('click', { bubbles: true }));
  const menu = document.querySelector<HTMLElement>('.ctx-menu');
  expect(menu, '点击模式格没有弹出菜单').toBeTruthy();
  return required(menu);
}
function pickCtx(root: ParentNode, label: string) {
  const row = [...root.querySelectorAll<HTMLElement>('.ctx-action')].find(el => el.querySelector('.ctx-label')?.textContent === label);
  expect(row, `菜单缺少可点的「${label}」`).toBeTruthy();
  expect(required(row).getAttribute('aria-disabled'), `菜单项「${label}」被置灰`).toBe('false');
  required(row).click();
}

/** 真实菜单栏：打开顶栏菜单 → 悬停子菜单父项 → 取子菜单 */
function openMenubarMenu(label: string): HTMLElement {
  const item = [...document.querySelectorAll<HTMLElement>('#menubar .menu-item')].find(el => el.getAttribute('aria-label') === label);
  expect(item, `菜单栏缺少「${label}」`).toBeTruthy();
  required(item).click();
  return required(item);
}
function menubarSub(item: HTMLElement, label: string): HTMLElement {
  const parent = [...item.querySelectorAll<HTMLElement>('.menu-action.has-sub')].find(el => el.querySelector('.ma-label')?.textContent === label);
  expect(parent, `菜单缺少子菜单「${label}」`).toBeTruthy();
  required(parent).dispatchEvent(new MouseEvent('mouseenter'));
  const sub = required(parent).querySelector<HTMLElement>('.sub');
  expect(sub, `子菜单「${label}」没有展开`).toBeTruthy();
  return required(sub);
}
function pickMenubar(sub: HTMLElement, label: string) {
  const row = [...sub.querySelectorAll<HTMLElement>('.menu-action')].find(el => el.querySelector('.ma-label')?.textContent === label);
  expect(row, `子菜单缺少「${label}」`).toBeTruthy();
  expect(required(row).classList.contains('disabled'), `子菜单项「${label}」被置灰`).toBe(false);
  required(row).click();
}

/** 源码编辑面右键：源码面把右键交给壳层 editViewMenu（view-router 以 opts.onContextMenu 接线）——与真实右键同一回调。
 *  夹具的源码面替身没有列模式查询方法，这里按真实 EditView 的「无列选区」口径补上。 */
function openEditorContextMenu(): HTMLElement {
  expect(shell.getMode(), '编辑器右键入口只存在于源码面').toBe('edit');
  const edit = shell.edit;
  expect(edit?.opts?.onContextMenu, '源码面替身没有接线 onContextMenu').toBeTypeOf('function');
  // 夹具的 ShellEditOptions 以索引签名承载扩展回调，运行时存在（上方已断言），这里收窄到壳层接线的三参以内调用口径
  const onContextMenu = edit.opts.onContextMenu as (x: number, y: number) => void;
  for (const [name, fn] of [['hasMultiSelection', () => false], ['isColumnModeOn', () => false], ['hasColumnRect', () => false]] as const) {
    if (typeof edit[name] !== 'function') edit[name] = fn;
  }
  onContextMenu(10, 10);
  const menu = document.querySelector<HTMLElement>('.ctx-menu');
  expect(menu, '编辑器右键没有弹出菜单').toBeTruthy();
  return required(menu);
}

/** 以指定字节数打开 Markdown。三个桩同一 len：openFile 喂工具栏/菜单判决，textOpen 是 PM 挂载前的复核，
 *  fileStat 供标签激活时的外部变更核对——它若仍回夹具缺省的 10 B，render() 的 checkExternal 会判定
 *  「文件已变」并用 10 B 重载，体量判决随即失真。 */
async function openSizedMarkdown(len: number) {
  vi.useFakeTimers();
  await startMarkdownShell();
  vi.mocked(openFile).mockImplementation(async path => ({ path, len, modifiedMs: 100, route: 'text', language: 'Markdown', readonly: false, binary: false }));
  vi.mocked(textOpen).mockImplementation(async () => ({ path: '', len, encoding: { name: 'UTF-8', source: 'heuristic', verified: true }, newline: 'lf', mixed: false, totalLines: 1, indexReady: true }));
  vi.mocked(fileStat).mockImplementation(async () => ({ len, modifiedMs: 100, isDir: false }));
  shell.cli([MD]);
  await settleDeep();
}

const FORMAT_BUTTONS = ['tbmd.headings', 'tbmd.bold', 'tbmd.italic', 'tbmd.strike', 'tbmd.inlineCode', 'tbmd.codeBlock', 'tbmd.link', 'tbmd.table'];

it('顶部三态分段「源码 | 预览 | 即时」：打开即「预览」按下；「源码」= 回源码，「即时」进即时渲染，「预览」原地切回渲染预览；渲染预览下格式组置灰', async () => {
  vi.useFakeTimers();
  shell.realToolbar = true;
  await startMarkdownShell();
  shell.cli([MD]);
  await settleDeep();
  expect(shell.getMode()).toBe('md');
  expect(segActions()).toEqual(['tbmd.source', 'tbmd.preview', 'tbmd.ir']);
  expect([...document.querySelectorAll('#toolbar .toolbar-context .seg > button')].map(b => b.textContent)).toEqual([t('tb.mdSource'), t('tb.mdPreview'), t('tb.mdWysiwyg')]);
  expect(segState()).toEqual(['false', 'true', 'false']);
  // 渲染预览下格式组全部禁用，title 说明「当前文档为只读」；禁用态不用原生 disabled（保留悬停原因）
  for (const id of FORMAT_BUTTONS) {
    const b = need(contextButton(id), `格式钮 ${id}`);
    expect(b.classList.contains('disabled'), id).toBe(true);
    expect(b.getAttribute('aria-disabled'), id).toBe('true');
    expect(b.title, id).toContain(t('action.readOnly'));
  }

  // 点「源码」→ 回源码
  clickSeg('tbmd.source'); await settleDeep();
  expect(shell.getMode()).toBe('edit');
  expect(segState()).toEqual(['true', 'false', 'false']);

  // 点「即时」→ 即时渲染（可编辑）
  clickSeg('tbmd.ir'); await settleDeep();
  expect(shell.getMode()).toBe('wysiwyg');
  expect(surface()?.isReadOnly).toBe(false);
  expect(segState()).toEqual(['false', 'false', 'true']);

  // 点「预览」→ 渲染预览：同一面原地切换，严格只读（形态而非会话级标签锁）
  const rendered = surface();
  clickSeg('tbmd.preview'); await settleDeep();
  expect(shell.getMode()).toBe('md');
  expect(surface()).toBe(rendered);
  expect(surface()?.isReadOnly).toBe(true);
  expect(shell.tabLock?.has(MD)).toBe(false);
  expect(segState()).toEqual(['false', 'true', 'false']);

  // 再点「源码」：切回源码
  clickSeg('tbmd.source'); await settleDeep();
  expect(shell.getMode()).toBe('edit');
  expect(segState()).toEqual(['true', 'false', 'false']);
});

it('形态切换的两个菜单入口——状态栏模式格与「视图 ▸ Markdown」子菜单——都列出 源码视图 / 渲染预览 / 即时渲染且都能切入；编辑器右键不再有形态切换项', async () => {
  vi.useFakeTimers();
  shell.realMenubar = true;
  await startMarkdownShell();
  shell.cli([MD]);
  await settleDeep();
  expect(shell.getMode()).toBe('md');

  // ① 「视图 ▸ Markdown」子菜单：结构定义（app.ts 导出的 buildMenus）与真实菜单栏 DOM 是同一份清单
  //   （app.ts 在 startShell 之前求值会丢失 __zieditTest 桥，所以只能启动后再取模块）
  const { buildMenus } = await import('../src/shell/app');
  const viewMenu = buildMenus(() => []).find(m => m.label === 'menu.viewF');
  expect(viewMenu, 'buildMenus 缺少视图菜单').toBeTruthy();
  const mdEntry = required(viewMenu).entries().find(e => e.label === 'menu.markdown');
  expect(mdEntry, '视图菜单缺少「Markdown」子菜单').toBeTruthy();
  const childActions = required(required(mdEntry).children)().map(e => e.action).filter(Boolean);
  expect(childActions.slice(0, 3)).toEqual(['view.mdSource', 'view.mdPreview', 'view.mdWysiwyg']);
  // 形态之后是两个沉浸写作开关（不占工具栏）
  expect(childActions.slice(3)).toEqual(['view.mdFocusMode', 'view.mdTypewriterMode']);
  const sub = menubarSub(openMenubarMenu(t('menu.viewF')), t('menu.markdown'));
  // 三种形态并成一行内联组：组内用短签（源码 / 预览 / 即时），组名不占 .ma-label
  expect(sub.querySelectorAll('.menu-group')).toHaveLength(1);
  const menuLabels = [...sub.querySelectorAll('.ma-label')].map(el => el.textContent);
  expect(menuLabels.slice(0, 3)).toEqual([t('tb.mdSource'), t('tb.mdPreview'), t('tb.mdWysiwyg')]);
  expect(menuLabels.slice(3)).toEqual([t('act.mdFocusMode'), t('act.mdTypewriterMode')]);
  pickMenubar(sub, t('tb.mdWysiwyg')); await settleDeep();
  expect(shell.getMode()).toBe('wysiwyg');
  expect(surface()?.isReadOnly).toBe(false);

  // ② 状态栏模式格菜单
  shell.actions.run('view.mdSource'); await settleDeep();
  const cellMenu = openModeCellMenu();
  expect(ctxLabels(cellMenu)).toEqual(triplet());
  pickCtx(cellMenu, t('act.mdWysiwyg')); await settleDeep();
  expect(shell.getMode()).toBe('wysiwyg');

  // ③ 源码编辑面右键：纯粹的文本 / 代码编辑菜单——没有「Markdown 模式 ▸」，也没有任何形态切换项与排版子菜单
  shell.actions.run('view.mdSource'); await settleDeep();
  const editMenu = openEditorContextMenu();
  const parents = [...editMenu.querySelectorAll<HTMLElement>('.ctx-parent')].map(el => el.querySelector('.ctx-label')?.textContent ?? '');
  expect(parents.some(label => /Markdown/i.test(label))).toBe(false);
  expect(parents).not.toContain(t('ctx.paragraph'));
  expect(parents).not.toContain(t('ctx.format'));
  const all = ctxLabels(editMenu).join(' / ');
  for (const label of triplet()) expect(all.includes(label), `源码右键不应出现形态项「${label}」`).toBe(false);
});

it('体量边界：恰好 4 MiB 仍可进渲染预览与即时渲染（打开即渲染预览），三态分段三项全可用', async () => {
  shell.realToolbar = true;
  await openSizedMarkdown(4 * MiB);
  expect(shell.getMode()).toBe('md');
  expect(shell.actions.isEnabled('view.mdPreview')).toBe(true);
  expect(shell.actions.isEnabled('view.mdWysiwyg')).toBe(true);
  expect([...required(required(contextButton('tbmd.preview', true)).parentElement).querySelectorAll('button[aria-disabled="true"]')]).toEqual([]);
  clickSeg('tbmd.ir'); await settleDeep();
  expect(shell.getMode()).toBe('wysiwyg');
  expect(shell.tabLock?.has(MD)).toBe(false);
  expect(surface()?.isReadOnly).toBe(false);
});

it.each([[4 * MiB + 1], [9 * MiB]])('体量边界：%i 字节——超过渲染上限时打开即源码，「预览」「即时」置灰并说明 action.tooLarge，点置灰项不动作', async (len) => {
  shell.realToolbar = true;
  await openSizedMarkdown(len);
  expect(shell.getMode()).toBe('edit');
  expect(shell.actions.availability('view.mdPreview')).toEqual({ enabled: false, reasonKey: 'action.tooLarge' });
  expect(shell.actions.availability('view.mdWysiwyg')).toEqual({ enabled: false, reasonKey: 'action.tooLarge' });
  expect(shell.actions.title('view.mdWysiwyg')).toContain(t('action.tooLarge'));
  // 状态栏模式格：三项照常列出（置灰项可在名称后附原因），源码可选，另两项置灰
  const menu = openModeCellMenu();
  const labels = ctxLabels(menu);
  expect(labels.map((label, i) => label.startsWith(triplet()[i])), labels.join(' / ')).toEqual([true, true, true]);
  expect(ctxRows(menu).map(row => row.getAttribute('aria-disabled'))).toEqual(['false', 'true', 'true']);
  (menu as HTMLElement & { close(): void }).close();

  // 三态分段：「预览」「即时」置灰并说明体量超限（不用原生 disabled，悬停原因可见），「源码」按下
  for (const action of ['tbmd.preview', 'tbmd.ir']) {
    const button = need(contextButton(action, true), `三态分段按钮 ${action}`);
    expect(button.classList.contains('disabled'), action).toBe(true);
    expect(button.getAttribute('aria-disabled'), action).toBe('true');
    expect(button.hasAttribute('disabled'), action).toBe(false);
    expect(button.title, action).toContain(t('action.tooLarge'));
    button.click();
  }
  await settleDeep();
  expect(shell.getMode()).toBe('edit');
  expect(shell.tabLock?.has(MD)).toBe(false);
  expect(surface()).toBeNull();
  expect(segState()).toEqual(['true', 'false', 'false']);
});

it('体量边界：11 MiB 进入流式查看——「编辑」禁用并说明 action.tooLarge，三个渲染 / 源码形态入口全部不可用', async () => {
  shell.realToolbar = true;
  await openSizedMarkdown(11 * MiB);
  expect(shell.getMode()).toBe('view');
  expect(stream.views.map(v => v.path)).toEqual([MD]);
  expect(shell.actions.availability('view.tabEdit')).toEqual({ enabled: false, reasonKey: 'action.tooLarge' });
  expect(need(contextButton('view.tabEdit', true), '两态分段按钮 view.tabEdit').title).toContain(t('action.tooLarge'));
  expect(need(contextButton('view.tabEdit', true), '两态分段按钮 view.tabEdit').getAttribute('aria-disabled')).toBe('true');
  expect(shell.actions.isEnabled('view.mdPreview')).toBe(false);
  expect(shell.actions.isEnabled('view.mdWysiwyg')).toBe(false);
});

it('流式查看面挂载失败：实例销毁、活动登记清空、宿主摘除并提示打开失败', async () => {
  stream.mountError = new Error('stream mount boom');
  await openSizedMarkdown(11 * MiB);
  expect(stream.views).toHaveLength(1);
  expect(stream.views[0].destroyed).toBe(true);
  expect(stream.views[0].host.isConnected).toBe(false);
  expect(shell.activity?.liveCount).toBe(0);
  expect(shell.flash).toHaveBeenCalledWith(expect.stringContaining('stream mount boom'));
});

it('脏稿切换：即时渲染里的新内容与脏标 → 点「源码」切源码，源码面收到该 Markdown 为 initialDoc 且 startDirty', async () => {
  vi.useFakeTimers();
  shell.realToolbar = true;
  await startMarkdownShell();
  shell.cli([MD]);
  await settleDeep();
  shell.actions.run('view.mdWysiwyg'); await settleDeep();
  const edited = '# 改过\n\n新 **粗体**';
  required(surface()).kernel.replace(edited);
  await settle();
  clickSeg('tbmd.source'); await settleDeep();
  expect(shell.getMode()).toBe('edit');
  expect(shell.edit.opts.initialDoc).toBe(edited);
  expect(shell.edit.opts.startDirty).toBe(true);
});

/** 带真实 EditorState 的源码面替身（脏稿切换用例）：离开源码形态时路由才会按「缓冲即权威」把编辑缓冲
 *  存进会话（snapshotEditorBufferState 要的是真 Text / state.field，伪对象会在 EditorState.create 处抛错），
 *  回 PM 形态时新内核以缓冲为源文本。dirty 随 opts.startDirty，并按真实 EditView 口径经 onStatus 上报。 */
class BufferedEditView {
  filePath: string | null; opts: ShellEditOptions; destroyed = false; dirty = false; readOnly = false;
  view = { state: EditorState.create({ doc: '' }), scrollDOM: { scrollTop: 0 }, requestMeasure() {} };
  constructor(_host: unknown, opts: ShellEditOptions) {
    this.filePath = opts.path; this.opts = opts;
    this.dirty = opts.startDirty === true;
    this.view.state = EditorState.create({ doc: opts.initialDoc ?? '' });
    queueMicrotask(() => opts.onReady?.());
    queueMicrotask(() => opts.onStatus?.({ dirty: this.dirty, line: 1, col: 1 }));
  }
  get primaryNewline() { return 'LF'; }
  destroy = vi.fn(() => { this.destroyed = true; });
  focus() {} setFontSize() {} setWrap() {} setLanguage() {} goToLine() {}
  setReadOnly = vi.fn((r: boolean) => { this.readOnly = r; });
  openFindBar() {} openReplace() {} captureScrollAnchor() {} restoreScrollAnchor() {}
  getContent() { return this.view.state.doc.toString(); }
  snapshotContent = vi.fn(async () => this.getContent());
  contentRevision() { return 0; } contentSizeHint() { return 7; }
  async save() { return true; }
  railAdapter() {
    return this.destroyed ? null
      : { scrollTop: () => 0, scrollHeight: () => 2000, clientHeight: () => 600, scrollTo() {}, totalLines: () => 100, lineText: () => 'text' };
  }
}

it('脏稿切换：即时渲染内改稿 →「预览」原地切预览（同一面）→「源码」源码面拿到改后文本且脏 →「预览」回预览（面重建）内容与脏标仍在 → 模式格选即时渲染，内容仍在且内核可编辑', async () => {
  vi.useFakeTimers();
  shell.realToolbar = true;
  shell.EditViewImpl = BufferedEditView;
  await startMarkdownShell();
  shell.cli([MD]);
  await settleDeep();
  shell.actions.run('view.mdWysiwyg'); await settleDeep();
  const first = required(surface());
  const edited = '# 改过\n\n新 **粗体**';
  first.kernel.replace(edited);
  await settle();
  // 同一标签原地换形态：面与内核都是同一个
  clickSeg('tbmd.preview'); await settleDeep();
  expect(shell.getMode()).toBe('md');
  expect(surface()).toBe(first);
  expect(first.isDirty).toBe(true);
  // 「源码」= 解锁并切源码：源码面以 PM 内容为 initialDoc，脏标随行
  clickSeg('tbmd.source'); await settleDeep();
  expect(shell.getMode()).toBe('edit');
  expect(shell.edit).toBeInstanceOf(BufferedEditView);
  expect(shell.edit.opts.initialDoc).toBe(edited);
  expect(shell.edit.opts.startDirty).toBe(true);
  // 源码 →「预览」：PM 面不跨形态驻留（面重建），但缓冲即权威——新内核的文本与脏标来自源码缓冲
  clickSeg('tbmd.preview'); await settleDeep();
  expect(shell.getMode()).toBe('md');
  expect(surface()?.getContent()).toBe(edited);
  expect(surface()?.isDirty).toBe(true);
  expect(surface()?.isReadOnly).toBe(true);
  // 经模式格选即时渲染：原地回到可编辑形态，内容仍在
  pickCtx(openModeCellMenu(), t('act.mdWysiwyg')); await settleDeep();
  expect(shell.getMode()).toBe('wysiwyg');
  expect(surface()?.getContent()).toBe(edited);
  expect(surface()?.isDirty).toBe(true);
  expect(surface()?.isReadOnly).toBe(false);
  expect(surface()?.kernel.editable).toBe(true);
  expect(segState()).toEqual(['false', 'false', 'true']);
});

it('切换失败可恢复：getMarkdown 抛错 → 留在即时渲染、flash 带错误信息、同一内核被复用（内容/脏标不变、可编辑）；恢复后再切成功', async () => {
  vi.useFakeTimers();
  shell.realToolbar = true;
  await startMarkdownShell();
  shell.cli([MD]);
  await settleDeep();
  shell.actions.run('view.mdWysiwyg'); await settleDeep();
  const kernel = required(surface()).kernel;
  const edited = '# 改过\n\n新 **粗体**';
  kernel.replace(edited);
  await settle();
  expect(bridge.kernels).toHaveLength(1);
  const good = kernel.getMarkdown;
  kernel.getMarkdown = () => { throw new Error('E-999 序列化失败'); };
  shell.flash.mockClear();
  clickSeg('tbmd.source');
  // 失败后回到即时渲染：面重建（异步挂载链比成功路径多一跳），等工具栏按新面刷新
  await vi.waitFor(() => expect(segState()).toEqual(['false', 'false', 'true']), { timeout: 3000 });
  expect(shell.getMode()).toBe('wysiwyg');
  expect(shell.flash.mock.calls.map(call => String(call[0])).some(msg => msg.includes('E-999'))).toBe(true);
  // 面允许重建（PM 面跨形态不驻留），内核必须复用：没有再建内核，面持有的是失败前的同一内核，模型完好
  expect(bridge.kernels).toHaveLength(1);
  expect(surface()?.kernel).toBe(kernel);
  expect(kernel.dirty).toBe(true);
  expect(kernel.editable).toBe(true);
  expect(kernel.mode).toBe('wysiwyg');
  expect(surface()?.isDirty).toBe(true);
  expect(surface()?.isReadOnly).toBe(false);
  expect(segState()).toEqual(['false', 'false', 'true']);
  kernel.getMarkdown = good;
  expect(surface()?.getContent()).toBe(edited);
  // 恢复后再次切换成功：源码面拿到的是同一份内容与脏标
  clickSeg('tbmd.source'); await settleDeep();
  expect(shell.getMode()).toBe('edit');
  expect(shell.edit.opts.initialDoc).toBe(edited);
  expect(shell.edit.opts.startDirty).toBe(true);
});

it('全局只读：「即时」入口禁用并说明 action.globalReadOnly，格式钮禁用；渲染预览与源码仍可进入（只读阅读），关闭后恢复；带标签锁的渲染预览经模式格选即时渲染即解锁可编辑', async () => {
  vi.useFakeTimers();
  shell.realToolbar = true;
  await startMarkdownShell();
  shell.cli([MD]);
  await settleDeep();
  expect(shell.getMode()).toBe('md');
  shell.actions.run('view.readOnly'); await settle(); // 开
  expect(shell.actions.availability('view.mdWysiwyg')).toEqual({ enabled: false, reasonKey: 'action.globalReadOnly' });
  expect(shell.actions.availability('tbmd.ir')).toEqual({ enabled: false, reasonKey: 'action.globalReadOnly' });
  const irButton = need(contextButton('tbmd.ir', true), '三态分段按钮 tbmd.ir');
  expect(irButton.classList.contains('disabled')).toBe(true);
  expect(irButton.getAttribute('aria-disabled')).toBe('true');
  expect(irButton.title).toContain(t('action.globalReadOnly'));
  expect(shell.actions.availability('tbmd.bold').enabled).toBe(false);
  expect(need(contextButton('tbmd.bold'), '格式钮 tbmd.bold').getAttribute('aria-disabled')).toBe('true');
  // 渲染预览与源码视图是只读阅读形态：全局只读下仍可进入
  expect(shell.actions.isEnabled('tbmd.preview')).toBe(true);
  expect(shell.actions.isEnabled('tbmd.source')).toBe(true);
  expect(shell.actions.isEnabled('view.mdPreview')).toBe(true);
  shell.actions.run('view.mdPreview'); await settleDeep();
  expect(shell.getMode()).toBe('md');
  expect(shell.actions.isEnabled('tbmd.bold')).toBe(false);

  shell.actions.run('view.readOnly'); await settle(); // 关：恢复可用
  expect(shell.actions.isEnabled('tbmd.source')).toBe(true);
  expect(shell.actions.isEnabled('tbmd.ir')).toBe(true);

  // 带标签锁的渲染预览：这里直接注入会话级标签锁并让 PM 内核按 applyTabLock 口径转只读，等同会话内既有的锁。
  shell.tabLock.add(MD);
  required(surface()).setReadOnly(true);
  expect(required(surface()).isReadOnly).toBe(true);
  const locked = surface();
  pickCtx(openModeCellMenu(), t('act.mdWysiwyg')); await settleDeep();
  expect(shell.getMode()).toBe('wysiwyg');
  expect(shell.tabLock?.has(MD)).toBe(false);
  expect(surface()).toBe(locked);
  expect(required(surface()).isReadOnly).toBe(false);
  expect(required(surface()).kernel.editable).toBe(true);
  expect(segState()).toEqual(['false', 'false', 'true']);
  expect(shell.actions.isEnabled('tbmd.bold')).toBe(true);
});
