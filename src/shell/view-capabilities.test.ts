// @vitest-environment jsdom
import { required } from '../../tests/required';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ShellEditOptions } from '../../tests/shell-behavior-harness';
type FallbackOptions = { onFallback(path: string, error: Error): void };
type KernelDouble = { mode: string; dirty: boolean; editable: boolean; getMarkdown(): string; destroy(): void; setMode(mode: string): void; setReadOnly(value: boolean): void };
import { compareContext, csvContext, editState, imageContext, pdfContext, proseContext, slidesContext, hasViewCapability, markdownContext, providerState, textContext, viewCapabilities, xlsxContext, type WorkbenchViewContract } from './view-capabilities';

describe('视图能力是启用与执行的共同契约', () => {
  it('源码、即时渲染、流式查看分别开放真实可执行能力', () => {
    expect(hasViewCapability('edit', 'edit')).toBe(true);
    expect(hasViewCapability('ir', 'format')).toBe(true);
    expect(hasViewCapability('ir', 'sourceEdit')).toBe(false);
    expect(hasViewCapability('image', 'edit')).toBe(false);
  });
  it('渲染预览不暴露隐藏源缓冲的编辑能力', () => {
    const caps = viewCapabilities('edit', { markdown: true, preview: true });
    expect(caps.edit).toBe(false);
    expect(caps.replace).toBe(false);
    expect(caps.sourceEdit).toBe(false);
    expect(caps.format).toBe(false);
    expect(caps.find).toBe(true);
  });
  it('源码 Markdown 才开放格式，普通源码不错误点亮', () => {
    expect(hasViewCapability('edit', 'format', { markdown: true })).toBe(true);
    expect(hasViewCapability('edit', 'format')).toBe(false);
  });
});

describe('活动描述的提供者缺省规则', () => {
  const contract = (providers: WorkbenchViewContract['providers']): WorkbenchViewContract =>
    ({ kind: 'edit', tabKey: 'a#text#edit', instance: {}, epoch: 1, phase: 'active', released: false, providers });

  it('没有提供者就是不可用，原因回落到「当前视图不支持此操作」', () => {
    expect(providerState(undefined)).toEqual({ enabled: false, reasonKey: 'action.unsupported' });
    expect(providerState(null)).toEqual({ enabled: false, reasonKey: 'action.unsupported' });
    expect(editState(null)).toEqual({ enabled: false, reasonKey: 'action.unsupported' });
    expect(editState(contract({}))).toEqual({ enabled: false, reasonKey: 'action.unsupported' });
  });
  it('改写类动作读编辑提供者：可改即启用，只读视图说明「当前文档为只读」，也可给出自己的原因', () => {
    expect(editState(contract({ edit: { canEdit: true } }))).toEqual({ enabled: true });
    expect(editState(contract({ edit: { canEdit: false } }))).toEqual({ enabled: false, reasonKey: 'action.readOnly' });
    expect(editState(contract({ edit: { canEdit: false, reasonKey: 'view.conflictFrozen' } }))).toEqual({ enabled: false, reasonKey: 'view.conflictFrozen' });
  });
});

// ---- 工作台矩阵（contracts/workbench.md 的表）：真实路由 → 活动描述 ----
// 逐行经真实壳层打开：断言落在活动描述（编辑锁、格式动作、字号、标尺、右轨、暂存）与它驱动的壳层行为
// （动作可用性及其原因、状态栏模式名）。视图模块用替身，挂载完成时机由用例控制。
import { shell, settle, startShell } from '../../tests/shell-behavior-harness';
import { settingsSave } from '../common/ipc';
import { fileStat, openFile, textRefresh, xlsxOpen, type OpenedInfo } from '../common/ipc';
import { t } from '../common/i18n';

/** 流式查看面替身：滚动容器、右轨数据与字号入口照真实接口；mount 由用例放行。 */
const tv = vi.hoisted(() => ({ made: [] as Array<{ path: string; fontSizes: number[]; destroy: ReturnType<typeof vi.fn>; scroller: HTMLElement }>, mounts: [] as Array<() => void> }));
vi.mock('../text-view/view', () => ({
  TextView: class {
    destroyed = false;
    fontSizes: number[] = [];
    scroller = document.createElement('div');
    destroy = vi.fn(() => { this.destroyed = true; });
    constructor(_host: HTMLElement, public path: string) { tv.made.push(this); }
    get scrollEl(): HTMLElement { return this.scroller; }
    mount(): Promise<void> { return new Promise<void>(resolve => { tv.mounts.push(resolve); }); }
    setFontSize(n: number): void { this.fontSizes.push(n); }
    railAdapter() {
      return this.destroyed ? null
        : { scrollTop: () => 0, scrollHeight: () => 2000, clientHeight: () => 600, scrollTo() {}, totalLines: () => 100, lineText: () => 'text' };
    }
    setInvisibleVisible() {} setHighlight() {} setHighlightLanguage() {}
    openFindBar() {} findStep() {} openGotoBar() {}
  },
}));

const BIG = 20 * 1024 * 1024;
/** 路由桩按扩展名给出（与原生 kind_detect 的默认路由一致）。 */
const openInfo = (path: string): OpenedInfo => {
  const ext = required(path.split('.').pop()).toLowerCase();
  const route = { log: 'text', txt: 'text', md: 'text', csv: 'text', doc: 'prose', docx: 'rich', pptx: 'slides', pdf: 'pdf', png: 'image', xlsx: 'text' }[ext] ?? 'text';
  const language = { log: 'Log', md: 'Markdown', csv: 'CSV', doc: 'Doc', docx: 'Docx', pptx: 'Pptx', pdf: 'Pdf', xlsx: 'Xlsx' }[ext] ?? null;
  return { path, len: ext === 'log' ? BIG : 10, modifiedMs: 100, route, language, readonly: false, binary: false } as OpenedInfo;
};
const bridge = shell;
/** 壳层测试骨架不含标尺行：按 index.html 的位置（视口行之上）补上。 */
const RULER = '<div class="ruler"><div class="ruler-marks" id="rulerMarks"></div></div>';
async function bootWithRail(): Promise<void> {
  await startShell({ rail: true });
  required(document.getElementById('editorBody')).insertAdjacentHTML('beforebegin', RULER);
}
const current = (): WorkbenchViewContract | null => bridge.activity?.current ?? null;
const actionsOf = (ids: string[]): Record<string, unknown> => Object.fromEntries(ids.map(id => [id, shell.actions.availability(id)]));
const modeCell = (): string => document.querySelector('#statusbar .mode-cell')?.textContent ?? '';
async function settleUntil(ready: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 100 && !ready(); i++) await settle();
  expect(ready(), what).toBe(true);
  await settle();
}

/** 源码编辑面替身：滚动容器即列标尺 / 列标线的目标；右轨与字号入口照真实接口。返回它的滚动容器。 */
function useSourceDouble(): HTMLElement {
  const scroller = document.createElement('div');
  shell.EditViewImpl = class {
    filePath: string | null; destroyed = false;
    view = { state: { doc: { length: 10 } }, scrollDOM: scroller };
    fontSizes: number[] = [];
    constructor(_host: unknown, opts: ShellEditOptions) { this.filePath = opts.path; }
    destroy = vi.fn(() => { this.destroyed = true; });
    focus() {} setWrap() {} setReadOnly() {} setLanguage() {} goToLine() {} openFindBar() {} openReplace() {} findStep() {}
    toggleColumnMode() {} toggleOverwrite() {}
    captureScrollAnchor() {} restoreScrollAnchor() {} getContent() { return 'edited'; }
    setFontSize(n: number) { this.fontSizes.push(n); }
    snapshotContent = vi.fn(async () => 'edited'); contentRevision() { return 0; } contentSizeHint() { return 7; }
    railAdapter() { return this.destroyed ? null : { scrollTop: () => 0, scrollHeight: () => 2000, clientHeight: () => 600, scrollTo() {}, totalLines: () => 100, lineText: () => 'text' }; }
  };
  return scroller;
}

describe('工作台矩阵：真实路由 → 活动描述', () => {
  it('空态：没有文档能力——无中段、无字号/标尺/右轨，改写类动作说明「请先打开文件」', async () => {
    await bootWithRail();
    const empty = current();
    expect(empty?.tabKey).toBe('');
    expect(empty?.providers.context?.()).toEqual([]);
    expect(editState(empty)).toEqual({ enabled: false, reasonKey: 'action.noDocument' });
    expect(empty?.providers.zoom).toBeUndefined();
    expect(bridge.getRailOwner()).toBeNull();
    expect(bridge.getRulerTarget()).toBeNull();
    expect(actionsOf(['edit.paste', 'find.goto'])).toEqual({
      'edit.paste': { enabled: false, reasonKey: 'action.noDocument' }, 'find.goto': { enabled: false, reasonKey: 'action.noDocument' },
    });
  });

  it('源码（文本 / 代码）：可编辑随标签锁，中段无格式组，查找 / 跳行 / 字号，列标尺指向编辑器滚动容器，右轨归源码面', async () => {
    const scroller = useSourceDouble();
    await bootWithRail();
    shell.cli(['C:\\note.txt']);
    await settleUntil(() => bridge.activity?.current?.tabKey === 'C:\\note.txt#text#edit', '源码面应成为活动视图');
    const source = required(current());
    expect(source.phase).toBe('active');
    expect(editState(source)).toEqual({ enabled: true });
    expect(source.providers.context?.()).toEqual(textContext());
    expect(source.providers.context?.().some(item => typeof item === 'object' && 'action' in item && item.action.startsWith('tbmd.'))).toBe(false);
    expect(actionsOf(['edit.paste', 'find.find', 'find.replace', 'find.goto', 'tbmd.bold'])).toEqual({
      'edit.paste': { enabled: true }, 'find.find': { enabled: true }, 'find.replace': { enabled: true }, 'find.goto': { enabled: true },
      'tbmd.bold': { enabled: false, reasonKey: 'action.unsupported' },
    });
    // 字号：读偏好、写入经同一入口落到当前视图并持久化
    expect(source.providers.zoom?.get()).toBe(12);
    required(source.providers.zoom).set(14);
    expect(shell.edit.fontSizes).toEqual([14]);
    expect(bridge.getSettings().fontSize).toBe(14);
    // 右轨与列标尺：标尺指向编辑器的滚动容器
    expect(bridge.getRailOwner()).toEqual({ kind: 'source', path: 'C:\\note.txt' });
    expect(bridge.getRulerTarget()).toBe(scroller);
    expect(modeCell()).toBe(t('st.mode.edit'));
    // 标签锁：编辑锁实时跟随；全局只读同理
    shell.actions.run('view.tabLock');
    await settle();
    expect(editState(current())).toEqual({ enabled: false, reasonKey: 'action.readOnly' });
    expect(actionsOf(['edit.paste'])).toEqual({ 'edit.paste': { enabled: false, reasonKey: 'action.readOnly' } });
  });

  it('流式大文本：只读、查找 / 跳行 / 字号，列标尺指向查看面滚动容器，右轨归查看面；挂载完成前不接管', async () => {
    await bootWithRail();
    shell.cli(['C:\\app.log']);
    await settleUntil(() => tv.made.length === 1, '查看面应已构造');
    // 挂载中：未就绪的实例只是登记在册（pending），不是活动视图——标尺不绑、动作按挂载锁说明「忙」
    expect(current()).toBeNull();
    expect(bridge.getRulerTarget()).toBeNull();
    expect(bridge.activity?.pending?.tabKey).toBe('C:\\app.log#text#view');
    tv.mounts[0]();
    await settleUntil(() => current()?.tabKey === 'C:\\app.log#text#view', '查看面挂载完成后应接管');
    const stream = required(current());
    expect(stream.instance).toBe(tv.made[0]);
    expect(editState(stream)).toEqual({ enabled: false, reasonKey: 'action.readOnly' });
    // 改写类动作读编辑提供者（只读原因）；粘贴的可用性仍按路由判定，统一消费提供者留给 T045
    expect(actionsOf(['edit.undo', 'find.find', 'find.goto'])).toEqual({
      'edit.undo': { enabled: false, reasonKey: 'action.readOnly' }, 'find.find': { enabled: true }, 'find.goto': { enabled: true },
    });
    expect(stream.providers.zoom?.get()).toBe(12);
    required(stream.providers.zoom).set(13);
    expect(tv.made[0].fontSizes).toEqual([13]);
    expect(bridge.getRailOwner()).toEqual({ kind: 'text', path: 'C:\\app.log' });
    expect(bridge.getRulerTarget()).toBe(tv.made[0].scroller);
    expect(modeCell()).toBe(t('st.mode.text'));
    // 流式面不暂存：切走即释放一次，标尺与右轨随之收起
    shell.cli(['C:\\note.txt']);
    await settleUntil(() => bridge.activity?.current?.tabKey === 'C:\\note.txt#text#edit', '切到源码标签');
    expect(tv.made[0].destroy).toHaveBeenCalledTimes(1);
    expect(bridge.getRulerTarget()).not.toBe(tv.made[0].scroller);
    expect(bridge.getRailOwner()).toEqual({ kind: 'source', path: 'C:\\note.txt' });
  });

  it('列标尺与列标线是「视图」菜单里的可选开关：只在等宽文本视图里可切，开关状态落盘并立即生效', async () => {
    await bootWithRail();
    // 空态：没有等宽列目标，两个开关都不可点
    expect(actionsOf(['view.toggleRuler', 'view.toggleColumnMarkers'])).toMatchObject({
      'view.toggleRuler': { enabled: false }, 'view.toggleColumnMarkers': { enabled: false },
    });
    // 最近一次落盘的设置载荷（ipc.settingsSave 在测试骨架里是记录调用的替身）
    const lastSaved = (): Record<string, unknown> => {
      const calls = vi.mocked(settingsSave).mock.calls;
      return calls[calls.length - 1]?.[0] as Record<string, unknown>;
    };
    const scroller = useSourceDouble();
    shell.cli(['C:\\note.txt']);
    await settleUntil(() => bridge.activity?.current?.tabKey === 'C:\\note.txt#text#edit', '源码面应成为活动视图');
    expect(actionsOf(['view.toggleRuler', 'view.toggleColumnMarkers'])).toMatchObject({
      'view.toggleRuler': { enabled: true }, 'view.toggleColumnMarkers': { enabled: true },
    });
    const ruler = required(document.querySelector<HTMLElement>('.ruler'));
    expect(bridge.getRulerTarget()).toBe(scroller);
    // 列标尺出厂显示：关掉即整行收起并写盘，再打开恢复
    expect(ruler.style.display).toBe('');
    shell.actions.run('view.toggleRuler');
    expect(ruler.style.display).toBe('none');
    expect(bridge.getSettings().showRuler).toBe(false);
    await settle(); // 写盘经保存队列异步发出
    expect(lastSaved()).toMatchObject({ showRuler: false });
    shell.actions.run('view.toggleRuler');
    expect(ruler.style.display).toBe('');
    // 列标线出厂不画（没配列位）：第一次打开给一组常用列位并画出竖线；关掉后列位保留，再打开沿用
    expect(document.querySelector('.cm-marker-line')).toBeNull();
    shell.actions.run('view.toggleColumnMarkers');
    expect(bridge.getSettings()).toMatchObject({ showColumnMarkers: true, columnMarkers: [80, 120] });
    expect(document.querySelectorAll('.cm-marker-line').length).toBe(2);
    await settle(); // 写盘经保存队列异步发出
    expect(lastSaved()).toMatchObject({ showColumnMarkers: true, columnMarkers: [80, 120] });
    shell.actions.run('view.toggleColumnMarkers');
    expect(document.querySelector('.cm-marker-line')).toBeNull();
    expect(bridge.getSettings()).toMatchObject({ showColumnMarkers: false, columnMarkers: [80, 120] });
  });
});

/** 旧文档阅读面替身：实现阅读导航与右轨协议，字号入口照真实接口；mount 由用例放行。 */
const prose = vi.hoisted(() => ({ made: [] as Array<{ path: string; fontSizes: number[]; destroy: ReturnType<typeof vi.fn>; opts: FallbackOptions; openFindBar: ReturnType<typeof vi.fn> }>, mounts: [] as Array<() => void> }));
vi.mock('../prose-view/view', () => ({
  ProseView: class {
    destroyed = false;
    fontSizes: number[] = [];
    destroy = vi.fn(() => { this.destroyed = true; });
    constructor(public host: HTMLElement, public path: string, public opts: FallbackOptions) { prose.made.push(this); }
    mount(): Promise<void> { return new Promise<void>(resolve => { prose.mounts.push(resolve); }); }
    setFontSize(n: number): void { this.fontSizes.push(n); }
    openFindBar = vi.fn(); findStep = vi.fn();
    outline() { return []; } revealOutline() {} settled() { return Promise.resolve(); }
    railAdapter() {
      return this.destroyed ? null
        : { scrollTop: () => 0, scrollHeight: () => 2000, clientHeight: () => 600, scrollTo() {}, totalLines: () => 100, lineText: () => 'text' };
    }
  },
}));

// 矩阵用例共用：假定时器（壳层的延时任务不外溢）、按扩展名的路由桩，以及每例重置的替身记录。
beforeEach(() => {
  vi.useFakeTimers();
  tv.made.length = 0; tv.mounts.length = 0; prose.made.length = 0; prose.mounts.length = 0;
  csv.made.length = 0; csv.mounts.length = 0;
  pdf.made.length = 0; pdf.mounts.length = 0; img.made.length = 0; img.mounts.length = 0;
  pptx.made.length = 0; pptx.mounts.length = 0;
  cmp.made.length = 0; pm.surface = null; pm.kernel = null;
  shell.EditViewImpl = null; shell.deferReady = false; shell.pendingReady.length = 0;
  vi.mocked(openFile).mockImplementation(async path => openInfo(path));
  // 外部修改巡检用的元数据与刷新探测：与打开时的体量一致、未变化
  vi.mocked(fileStat).mockImplementation(async path => ({ len: openInfo(path).len, modifiedMs: 100, isDir: false }));
  vi.mocked(textRefresh).mockImplementation(async path => ({ len: openInfo(path).len, changed: false }));
});
afterEach(() => { shell.EditViewImpl = null; vi.clearAllTimers(); vi.useRealTimers(); });

describe('工作台矩阵：旧文档阅读版式', () => {
  it('只读段落：查找与段落定位、阅读字号，有右轨；不暂存，切走释放一次；文本后备按实际挂载面处理', async () => {
    await bootWithRail();
    shell.cli(['C:\\old.doc']);
    await settleUntil(() => prose.made.length === 1, '阅读面应已构造');
    expect(bridge.activity?.pending?.tabKey).toBe('C:\\old.doc#prose#view');
    expect(bridge.getRailOwner()).toBeNull();
    expect(bridge.getRulerTarget()).toBeNull();
    prose.mounts[0]();
    await settleUntil(() => current()?.tabKey === 'C:\\old.doc#prose#view', '阅读面挂载完成后应接管');
    const reader = required(current());
    expect(reader.instance).toBe(prose.made[0]);
    expect(editState(reader)).toEqual({ enabled: false, reasonKey: 'action.readOnly' });
    // 阅读面的工具栏中段只留阅读字号：编辑 / 锁定 / 列模式 / 格式化 / 折行不再错配地置灰出现
    expect(reader.providers.context?.()).toEqual(proseContext());
    expect(JSON.stringify(reader.providers.context?.())).not.toMatch(/tabEdit|edit\.column|edit\.format|view\.wrap/);
    expect(reader.providers.parking).toBeUndefined();
    // 改写类动作（含格式组）读编辑提供者：只读面说明「当前文档为只读」；查找经阅读导航可用
    expect(actionsOf(['edit.undo', 'find.find', 'tbmd.bold'])).toEqual({
      'edit.undo': { enabled: false, reasonKey: 'action.readOnly' }, 'find.find': { enabled: true }, 'tbmd.bold': { enabled: false, reasonKey: 'action.readOnly' },
    });
    shell.actions.run('find.find');
    expect(prose.made[0].openFindBar).toHaveBeenCalledOnce();
    required(reader.providers.zoom).set(18);
    expect(prose.made[0].fontSizes).toEqual([18]);
    expect(bridge.getRailOwner()).toEqual({ kind: 'prose', path: 'C:\\old.doc' });
    // 不暂存：切走释放一次，切回是新实例
    shell.cli(['C:\\note.txt']);
    await settleUntil(() => current()?.tabKey === 'C:\\note.txt#text#edit', '切到源码标签');
    expect(prose.made[0].destroy).toHaveBeenCalledTimes(1);
    expect(bridge.getRailOwner()).toEqual({ kind: 'source', path: 'C:\\note.txt' });
    shell.store.activate(shell.store.tabs.findIndex((tab: { path: string }) => tab.path === 'C:\\old.doc'));
    await settleUntil(() => prose.made.length === 2, '切回应重新挂载阅读面');
    prose.mounts[1]();
    await settleUntil(() => current()?.tabKey === 'C:\\old.doc#prose#view', '阅读面再次接管');
    expect(prose.made[0].destroy).toHaveBeenCalledTimes(1);
    expect(prose.made[1].destroy).not.toHaveBeenCalled();
  });

  it('阅读面加载失败回退文本投影：描述换成实际挂载的源码面（格式后备态）', async () => {
    await bootWithRail();
    shell.cli(['C:\\old.doc']);
    await settleUntil(() => prose.made.length === 1, '阅读面应已构造');
    // 阅读面在挂载中报回退：路由切文本投影，mount 随即收尾（释放挂载锁），源码面按缓冲重挂
    prose.made[0].opts.onFallback('C:\\old.doc', new Error('extract failed'));
    prose.mounts[0]();
    await settleUntil(() => current()?.tabKey === 'C:\\old.doc#text#edit', '回退后应由源码面接管');
    expect(shell.store.active()?.route).toBe('text');
    expect(prose.made[0].destroy).toHaveBeenCalledTimes(1);
    expect(required(current()).providers.context?.()).toEqual(textContext());
    expect(editState(current())).toEqual({ enabled: true });
  });
});

/** 表格视图替身：真实模块图（分隔符嗅探等纯函数照旧），只换 CsvView——挂载由用例放行，脏标与可编辑性由用例设置。 */
const csv = vi.hoisted(() => ({ made: [] as Array<{ dirty: boolean; canEdit: boolean; fontSizes: number[]; destroy(): void }>, mounts: [] as Array<() => void> }));
vi.mock('../csv-view/table', async importOriginal => {
  const actual = await importOriginal<typeof import('../csv-view/table')>();
  return { ...actual,
    CsvView: class {
      commitPendingEdit(): void { /* 假视图没有编辑框 */ }
      destroyed = false; dirty = false; canEdit = true; fontSizes: number[] = [];
      destroy = vi.fn(() => { this.destroyed = true; });
      constructor(public host: HTMLElement, public path: string) { csv.made.push(this); }
      mount(): Promise<void> { return new Promise<void>(resolve => { csv.mounts.push(resolve); }); }
      setFontSize(n: number): void { this.fontSizes.push(n); }
      openFindBar() {} findStep() {}
      // 工作簿（xlsx）挂载链会用到：工作表栏与按表记忆的滚动位置
      setSheetBar() {} getScrollPos() { return { top: 0, left: 0 }; } restoreScroll() {}
    },
  };
});

// 表格模块经真实模块图加载（替身只换 CsvView 类）：首次加载要等真实计时器，而 startShell 之后是假计时器，
// 先在任何假计时器之前预热模块缓存。
await import('../csv-view/table');

describe('工作台矩阵：CSV/TSV 表格与 Excel', () => {
  it('路径含 # 的脏表格切换标签后仍能恢复原实例', async () => {
    await bootWithRail();
    const path = 'C:\\a#b\\data#1.csv';
    shell.cli([path]);
    await settleUntil(() => csv.made.length === 1, '表格应已构造');
    csv.mounts[0]();
    await settleUntil(() => current()?.instance === csv.made[0], '表格挂载完成');
    csv.made[0].dirty = true;
    shell.cli(['C:\\note.txt']);
    await settleUntil(() => current()?.tabKey === 'C:\\note.txt#text#edit', '切到源码标签');
    expect(csv.made[0].destroy).not.toHaveBeenCalled();
    shell.store.activate(shell.store.tabs.findIndex(tab => tab.path === path));
    await settleUntil(() => current()?.instance === csv.made[0], '切回原脏表格');
    expect(csv.made[0].dirty).toBe(true);
  });

  it('CSV 表格：按原能力可编辑，源码/表格切换与分隔符、表格查找、网格字号；无右轨；脏表格切走暂存、切回原样恢复、关闭只释放一次', async () => {
    await bootWithRail();
    shell.cli(['C:\\data.csv']);
    await settleUntil(() => csv.made.length === 1, '表格应已构造');
    expect(bridge.activity?.pending?.tabKey).toBe('C:\\data.csv#text#csv');
    csv.mounts[0]();
    await settleUntil(() => current()?.tabKey === 'C:\\data.csv#text#csv', '表格挂载完成后应接管');
    const table = required(current());
    expect(table.instance).toBe(csv.made[0]);
    expect(editState(table)).toEqual({ enabled: true });
    expect(table.providers.context?.()).toEqual(csvContext());
    expect(table.providers.rail).toBeUndefined();
    expect(table.providers.parking).toBeUndefined(); // 暂存边界由壳层按「脏才暂存」裁决，不承诺给视图
    expect(actionsOf(['find.find'])).toEqual({ 'find.find': { enabled: true } }); // 粘贴等改写动作的可用性统一读编辑提供者留给 T045
    required(table.providers.zoom).set(14);
    expect(csv.made[0].fontSizes.slice(-1)[0]).toBe(14); // 挂载时先带上保存值 12，再随偏好派发
    expect(bridge.getRailOwner()).toBeNull();
    expect(bridge.getRulerTarget()).toBeNull();
    expect(modeCell()).toBe(t('st.mode.csv'));
    // 源码态走源码描述
    shell.actions.run('tbcsv.source');
    await settleUntil(() => current()?.tabKey === 'C:\\data.csv#text#edit', '切到源码态');
    expect(required(current()).providers.context?.()).toEqual(textContext());
    expect(csv.made[0].destroy).toHaveBeenCalledTimes(1);
    // 脏表格切走：暂存不销毁，壳层没有活动表格；切回原实例恢复为新代次的活动实例
    shell.actions.run('tbcsv.table');
    await settleUntil(() => csv.made.length === 2, '应重新挂载表格');
    csv.mounts[1]();
    await settleUntil(() => current()?.tabKey === 'C:\\data.csv#text#csv', '表格应再次接管');
    csv.made[1].dirty = true;
    const before = required(current());
    shell.cli(['C:\\note.txt']);
    await settleUntil(() => current()?.tabKey === 'C:\\note.txt#text#edit', '切到源码标签');
    expect(csv.made[1].destroy).not.toHaveBeenCalled();
    // 010 US5：脏表格暂存走活动登记表 park——描述进入 parked（保留实例），不是释放
    expect(before.released).toBe(false);
    expect(before.phase).toBe('parked');
    shell.store.activate(shell.store.tabs.findIndex((tab: { path: string }) => tab.path === 'C:\\data.csv'));
    await settleUntil(() => current()?.tabKey === 'C:\\data.csv#text#csv', '切回表格');
    expect(required(current()).instance).toBe(csv.made[1]);
    expect(required(current()).phase).toBe('active');
    expect(csv.made[1].destroy).not.toHaveBeenCalled();
    shell.store.close(shell.store.tabs.findIndex((tab: { path: string }) => tab.path === 'C:\\data.csv'));
    await settle();
    expect(csv.made[1].destroy).toHaveBeenCalledTimes(1);
    expect(current()?.tabKey).toBe('C:\\note.txt#text#edit');
  });

  it('Excel：只读、公式开关与表格查找；无右轨；公式开关原地重挂时旧表只释放一次', async () => {
    vi.mocked(xlsxOpen).mockResolvedValue({ sheets: [{ name: '首表', rows: 2 }], truncated: false } as never);
    await bootWithRail();
    shell.cli(['C:\\book.xlsx']);
    await settleUntil(() => csv.made.length === 1, '工作簿表格应已构造');
    csv.made[0].canEdit = false; // 工作簿记录提供者不支持编辑（真实 CsvView 据此判定）
    csv.mounts[0]();
    await settleUntil(() => current()?.tabKey === 'C:\\book.xlsx#text#csv', '工作簿表格挂载完成后应接管');
    const book = required(current());
    expect(editState(book)).toEqual({ enabled: false, reasonKey: 'action.readOnly' });
    expect(book.providers.context?.()).toEqual(xlsxContext());
    expect(book.providers.zoom?.get()).toBe(12);
    expect(bridge.getRailOwner()).toBeNull();
    expect(bridge.getRulerTarget()).toBeNull();
    shell.actions.run('tbxlsx.formula');
    await settleUntil(() => csv.made.length === 2, '公式开关应原地重挂');
    expect(csv.made[0].destroy).toHaveBeenCalledTimes(1);
    csv.mounts[1]();
    await settleUntil(() => current()?.instance === csv.made[1], '新表应接管');
    expect(csv.made[0].destroy).toHaveBeenCalledTimes(1);
  });
});

/** PDF 与图片替身：保留各自的阅读缩放入口（相对缩放，不是字号）与阅读导航；mount 由用例放行。 */
const pdf = vi.hoisted(() => ({ made: [] as Array<{ fitToWindow(): void; openFindBar(): void; fallback(path: string): void; destroy(): void }>, mounts: [] as Array<() => void> }));
vi.mock('../pdf-view/view', () => ({
  PdfView: class {
    destroyed = false;
    destroy = vi.fn(() => { this.destroyed = true; });
    constructor(public host: HTMLElement, public path: string, public fallback: (path: string) => void) { pdf.made.push(this); }
    mount(): Promise<void> { return new Promise<void>(resolve => { pdf.mounts.push(resolve); }); }
    get ready() { return true; }
    fitToWindow = vi.fn(); zoom100 = vi.fn(); zoomBy = vi.fn(); rotate = vi.fn();
    openFindBar = vi.fn(); findStep = vi.fn(); outline() { return []; } revealOutline() {}
  },
}));
const img = vi.hoisted(() => ({ made: [] as Array<{ rotate(angle: number): void; destroy(): void }>, mounts: [] as Array<() => void> }));
vi.mock('../image-view/view', () => ({
  ImageView: class {
    destroyed = false;
    destroy = vi.fn(() => { this.destroyed = true; });
    constructor(public host: HTMLElement, public path: string) { img.made.push(this); }
    mount(): Promise<void> { return new Promise<void>(resolve => { img.mounts.push(resolve); }); }
    get ready() { return true; }
    fitToWindow = vi.fn(); zoom100 = vi.fn(); zoomBy = vi.fn(); rotate = vi.fn(); copyImage = vi.fn();
  },
}));

describe('工作台矩阵：PDF 与图片', () => {
  it('PDF：只读状态、自己的阅读导航与相对缩放（不是字号）；无右轨；挂载完成前不接管；切走释放一次；文本后备按实际挂载面处理', async () => {
    await bootWithRail();
    shell.cli(['C:\\doc.pdf']);
    await settleUntil(() => pdf.made.length === 1, 'PDF 视图应已构造');
    // 挂载中：未就绪的实例不是活动视图——修前 currentView 已写入，PDF 专属动作会提前点亮
    expect(current()).toBeNull();
    expect(actionsOf(['tbpdf.fit'])).toEqual({ 'tbpdf.fit': { enabled: false, reasonKey: 'action.busy' } });
    pdf.mounts[0]();
    await settleUntil(() => current()?.tabKey === 'C:\\doc.pdf#pdf#view', 'PDF 挂载完成后应接管');
    const reader = required(current());
    expect(reader.instance).toBe(pdf.made[0]);
    expect(editState(reader)).toEqual({ enabled: false, reasonKey: 'action.readOnly' });
    expect(reader.providers.context?.()).toEqual(pdfContext());
    expect(reader.providers.zoom).toBeUndefined(); // 阅读缩放是它自己的相对缩放动作，不是字号偏好
    expect(reader.providers.rail).toBeUndefined();
    expect(reader.providers.parking).toBeUndefined();
    expect(actionsOf(['tbpdf.fit', 'find.find', 'edit.undo'])).toEqual({
      'tbpdf.fit': { enabled: true }, 'find.find': { enabled: true }, 'edit.undo': { enabled: false, reasonKey: 'action.readOnly' },
    });
    shell.actions.run('tbpdf.fit');
    shell.actions.run('find.find');
    expect(pdf.made[0].fitToWindow).toHaveBeenCalledOnce();
    expect(pdf.made[0].openFindBar).toHaveBeenCalledOnce();
    expect(bridge.getRailOwner()).toBeNull();
    expect(bridge.getRulerTarget()).toBeNull();
    // 切走释放一次
    shell.cli(['C:\\note.txt']);
    await settleUntil(() => current()?.tabKey === 'C:\\note.txt#text#edit', '切到源码标签');
    expect(pdf.made[0].destroy).toHaveBeenCalledTimes(1);
    expect(actionsOf(['tbpdf.fit'])).toEqual({ 'tbpdf.fit': { enabled: false, reasonKey: 'action.unsupported' } });
  });

  it('PDF 回退文本投影：描述换成实际挂载的流式面（语言 Pdf 的只读投影，格式后备态）', async () => {
    await bootWithRail();
    shell.cli(['C:\\doc.pdf']);
    await settleUntil(() => pdf.made.length === 1, 'PDF 视图应已构造');
    pdf.mounts[0]();
    await settleUntil(() => current()?.tabKey === 'C:\\doc.pdf#pdf#view', 'PDF 挂载完成后应接管');
    pdf.made[0].fallback('C:\\doc.pdf');
    await settleUntil(() => tv.made.length === 1, '回退后应挂流式查看面');
    expect(shell.store.active()?.route).toBe('text');
    expect(pdf.made[0].destroy).toHaveBeenCalledTimes(1);
    tv.mounts[0]();
    await settleUntil(() => current()?.tabKey === 'C:\\doc.pdf#text#view', '流式面应接管');
    expect(required(current()).providers.context?.()).toEqual(textContext());
    expect(editState(current())).toEqual({ enabled: false, reasonKey: 'action.readOnly' });
  });

  it('图片：只读状态与图像动作（适配 / 原始 / 缩放 / 旋转）；无字号、无右轨；挂载完成前不接管；切走释放一次', async () => {
    await bootWithRail();
    shell.cli(['C:\\pic.png']);
    await settleUntil(() => img.made.length === 1, '图片视图应已构造');
    expect(current()).toBeNull(); // 挂载完成前不接管：图片动作的可用性读活动描述（T045）
    expect(actionsOf(['tbimg.rotL'])).toEqual({ 'tbimg.rotL': { enabled: false, reasonKey: 'action.busy' } });
    shell.actions.run('tbimg.rotL');
    expect(img.made[0].rotate).not.toHaveBeenCalled();
    img.mounts[0]();
    await settleUntil(() => current()?.tabKey === 'C:\\pic.png#image#view', '图片挂载完成后应接管');
    const image = required(current());
    expect(image.instance).toBe(img.made[0]);
    expect(editState(image)).toEqual({ enabled: false, reasonKey: 'action.readOnly' });
    expect(image.providers.context?.()).toEqual(imageContext());
    expect(image.providers.zoom).toBeUndefined();
    expect(image.providers.rail).toBeUndefined();
    expect(actionsOf(['tbimg.rotL', 'edit.undo'])).toEqual({ 'tbimg.rotL': { enabled: true }, 'edit.undo': { enabled: false, reasonKey: 'action.readOnly' } });
    shell.actions.run('tbimg.rotL');
    expect(img.made[0].rotate).toHaveBeenCalledWith(-1);
    shell.cli(['C:\\note.txt']);
    await settleUntil(() => current()?.tabKey === 'C:\\note.txt#text#edit', '切到源码标签');
    expect(img.made[0].destroy).toHaveBeenCalledTimes(1);
  });
});

/** 幻灯片替身：翻页 / 缩放 / 字号与查找入口照真实接口；mount 由用例放行。 */
const pptx = vi.hoisted(() => ({ made: [] as Array<{ opts: FallbackOptions; setFontSize(value: number): void; setZoom(value: number): void; destroy(): void }>, mounts: [] as Array<() => void> }));
vi.mock('../pptx-view/view', () => ({
  PptxView: class {
    destroyed = false;
    zoom = 1;
    destroy = vi.fn(() => { this.destroyed = true; });
    constructor(public host: HTMLElement, public path: string, public opts: FallbackOptions) { pptx.made.push(this); }
    mount(): Promise<void> { return new Promise<void>(resolve => { pptx.mounts.push(resolve); }); }
    get ready() { return !this.destroyed; }
    stepPage = vi.fn(); setZoom = vi.fn(); setFontSize = vi.fn();
    openFindBar = vi.fn(); findStep = vi.fn(); outline() { return []; } revealOutline() {}
  },
}));

describe('工作台矩阵：PPTX 幻灯片', () => {
  it('翻页 / 缩放 / 查找与字号偏好；只读、无右轨；挂载完成前不接管；文本后备按实际挂载面处理', async () => {
    await bootWithRail();
    shell.cli(['C:\\deck.pptx']);
    await settleUntil(() => pptx.made.length === 1, '幻灯片视图应已构造');
    expect(bridge.activity?.pending?.tabKey).toBe('C:\\deck.pptx#slides#view');
    expect(current()).toBeNull();
    expect(actionsOf(['tbpptx.next'])).toEqual({ 'tbpptx.next': { enabled: false, reasonKey: 'action.busy' } });
    pptx.mounts[0]();
    await settleUntil(() => current()?.tabKey === 'C:\\deck.pptx#slides#view', '幻灯片挂载完成后应接管');
    const slides = required(current());
    expect(slides.instance).toBe(pptx.made[0]);
    expect(editState(slides)).toEqual({ enabled: false, reasonKey: 'action.readOnly' });
    expect(slides.providers.context?.()).toEqual(slidesContext());
    expect(slides.providers.zoom?.get()).toBe(12);
    required(slides.providers.zoom).set(15);
    expect(pptx.made[0].setFontSize).toHaveBeenCalledWith(15);
    expect(pptx.made[0].setZoom).not.toHaveBeenCalled(); // 幻灯片的相对缩放是中段动作，不走字号
    expect(slides.providers.rail).toBeUndefined();
    expect(actionsOf(['tbpptx.next', 'find.find', 'edit.undo'])).toEqual({
      'tbpptx.next': { enabled: true }, 'find.find': { enabled: true }, 'edit.undo': { enabled: false, reasonKey: 'action.readOnly' },
    });
    expect(bridge.getRailOwner()).toBeNull();
    expect(bridge.getRulerTarget()).toBeNull();
    // 文本后备：幻灯片面在挂载中报回退 → 流式查看面（语言 Pptx 的只读投影）接管，描述随之更换
    pptx.made[0].opts.onFallback('C:\\deck.pptx', new Error('limit'));
    pptx.mounts[0]();
    await settleUntil(() => tv.made.length === 1, '回退后应挂流式查看面');
    expect(pptx.made[0].destroy).toHaveBeenCalledTimes(1);
    tv.mounts[0]();
    await settleUntil(() => current()?.tabKey === 'C:\\deck.pptx#text#view', '流式面应接管');
    expect(required(current()).providers.context?.()).toEqual(textContext());
    expect(actionsOf(['tbpptx.next'])).toEqual({ 'tbpptx.next': { enabled: false, reasonKey: 'action.unsupported' } });
  });
});

/** 对比视图替身：记录 setFontSize / swap 与 destroy。 */
const cmp = vi.hoisted(() => ({ made: [] as Array<{ fontSizes: number[]; swap: ReturnType<typeof vi.fn>; destroy: ReturnType<typeof vi.fn> }> }));
vi.mock('../compare-view/view', () => ({
  CompareView: class {
    fontSizes: number[] = [];
    swap = vi.fn();
    destroy = vi.fn();
    constructor(_host: HTMLElement, _a: string, _b: string) { cmp.made.push(this); }
    setLayout() {} setWrap() {} setOnlyDiff() {} expandAll() {} collapseAll() {} stepDiff() {}
    // 双态开关读数与偏好保存出口（真实视图的同名方法；壳层工具栏的选中态读它）
    isWrapOn() { return false; }
    isOnlyDiffOn() { return true; }
    savePrefs() {}
    diffCount() { return 0; }
    setFontSize(n: number) { this.fontSizes.push(n); }
  },
}));

/** PM 内核与渲染面替身：只承载形态与只读状态（真实行为由 pm/kernel 测试覆盖）；渲染面实现右轨协议。 */
const pm = vi.hoisted(() => ({ scroll: { top: 0, height: 2000, viewport: 600 }, surface: null as null | { destroy(): void }, kernel: null as null | KernelDouble }));
vi.mock('../markdown-view/pm/view', () => ({
  createMarkdownKernel: vi.fn((options: { mode: string; readOnly?: boolean }) => {
    const kernel = {
      dirty: false, mode: options.mode, revision: 0, editable: options.mode === 'wysiwyg' && options.readOnly !== true,
      getMarkdown: () => 'hello', destroy: vi.fn(),
      setMode: vi.fn((m: string) => { kernel.mode = m; kernel.editable = m === 'wysiwyg'; }), setReadOnly: vi.fn(),
      /** 空文档替身：壳层挂载后扫描远程图片提示时访问 kernel.state.doc */
      state: { doc: { descendants() {} } },
    };
    pm.kernel = kernel;
    return kernel;
  }),
  MarkdownSurface: class {
    onScroll: null | (() => void) = null;
    constructor(_host: unknown, public path: string, public kernel: KernelDouble) { pm.surface = this; }
    get isDirty() { return this.kernel.dirty; }
    get isReadOnly() { return !this.kernel.editable; }
    get needle() { return ''; }
    getContent() { return this.kernel.getMarkdown(); } sourceAnchorLine() { return 1; } scrollToSourceLine() {}
    headings() { return []; } currentHeadingIndex() { return -1; } scrollToHeading() { return false; }
    setMode = vi.fn((m: string) => this.kernel.setMode(m)); setReadOnly = vi.fn((r: boolean) => this.kernel.setReadOnly(r));
    openFindBar = vi.fn(); findStep = vi.fn(); outline() { return []; } revealOutline() {}
    runFormat() { return true; }
    destroy = vi.fn();
    railAdapter() {
      return { scrollTop: () => pm.scroll.top, scrollHeight: () => pm.scroll.height, clientHeight: () => pm.scroll.viewport, scrollTo() {}, totalLines: () => 1, lineText: () => undefined };
    }
  },
}));

const COMPARE = 'compare://' + encodeURIComponent('C:\\a.txt') + '|' + encodeURIComponent('C:\\b.txt');
async function mdMode(action: 'view.mdSource' | 'view.mdPreview' | 'view.mdWysiwyg'): Promise<void> {
  expect(shell.actions.run(action), action + ' 应可执行').toBe(true);
  const mode = action === 'view.mdPreview' ? 'md' : action === 'view.mdSource' ? 'edit' : 'wysiwyg';
  await settleUntil(() => !!pm.surface && current()?.tabKey === 'C:\\doc.md#text#' + mode, '应切到 ' + mode);
}

describe('工作台矩阵：Markdown 预览 / 即时渲染', () => {
  it('同一 PM 文档：渲染预览只读、格式组留位置灰并说明只读、不可替换；即时渲染按可写性格式化、可替换；两者查找 / 字号 / 右轨', async () => {
    await bootWithRail();
    shell.cli(['C:\\doc.md']);
    // 已有 Markdown 文件出厂默认进渲染预览；这个用例从源码面出发走完三种形态，先显式切到源码
    await settleUntil(() => current()?.tabKey === 'C:\\doc.md#text#md', 'Markdown 应以渲染预览打开');
    await mdMode('view.mdSource');
    // 源码（Markdown）：格式组按锁启用
    expect(required(current()).providers.context?.()).toEqual(markdownContext());
    expect(actionsOf(['tbmd.bold', 'edit.paste'])).toEqual({ 'tbmd.bold': { enabled: true }, 'edit.paste': { enabled: true } });
    await mdMode('view.mdPreview');
    const preview = required(current());
    expect(preview.tabKey).toBe('C:\\doc.md#text#md');
    expect(editState(preview)).toEqual({ enabled: false, reasonKey: 'action.readOnly' });
    expect(preview.providers.context?.()).toEqual(markdownContext()); // 同一份中段：格式钮留位
    expect(preview.providers.parking).toBeUndefined();
    expect(actionsOf(['tbmd.bold', 'find.find', 'find.replace'])).toEqual({
      'tbmd.bold': { enabled: false, reasonKey: 'action.readOnly' }, 'find.find': { enabled: true }, 'find.replace': { enabled: false, reasonKey: 'action.readOnly' },
    });
    expect(preview.providers.zoom?.get()).toBe(12);
    required(preview.providers.zoom).set(13);
    expect(bridge.getSettings().fontSize).toBe(13);
    expect(bridge.getRailOwner()).toEqual({ kind: 'pm', path: 'C:\\doc.md' });
    await mdMode('view.mdWysiwyg');
    const live = required(current());
    expect(live.tabKey).toBe('C:\\doc.md#text#wysiwyg');
    expect(editState(live)).toEqual({ enabled: true });
    expect(actionsOf(['tbmd.bold', 'find.replace'])).toEqual({ 'tbmd.bold': { enabled: true }, 'find.replace': { enabled: true } });
    expect(bridge.getRailOwner()).toEqual({ kind: 'pm', path: 'C:\\doc.md' });
    // 渲染面不暂存：切走释放一次
    const surface = required(pm.surface);
    shell.cli(['C:\\note.txt']);
    await settleUntil(() => current()?.tabKey === 'C:\\note.txt#text#edit', '切到源码标签');
    expect(surface.destroy).toHaveBeenCalledTimes(1);
  });
});

describe('工作台矩阵：磁盘对比与冲突快照（虚拟标签）', () => {
  const CHANGED = { len: 12, modifiedMs: 150, isDir: false };
  async function openDiskAndConflict(): Promise<void> {
    await bootWithRail();
    shell.cli(['C:\\a.txt']);
    await settleUntil(() => current()?.tabKey === 'C:\\a.txt#text#edit', '源码面应接管');
    shell.edit.opts.onStatus({ dirty: true, line: 1, col: 1 });
    vi.mocked(fileStat).mockResolvedValue(CHANGED);
    vi.mocked(textRefresh).mockResolvedValue({ len: CHANGED.len, changed: true });
    window.dispatchEvent(new Event('focus'));
    await settleUntil(() => !!document.querySelector('#conflictSlot .conflict-bar'), '应出现冲突条');
    required(document.querySelector<HTMLElement>('#conflictSlot .conflict-compare')).click();
    await settleUntil(() => (current()?.tabKey ?? '').startsWith('compare-conflict://') && cmp.made.length === 1, '应打开冲突快照对比');
  }

  it('磁盘双文件对比：同一对比上下文、可交换、只读、视图字号；无右轨；切走释放一次', async () => {
    await bootWithRail();
    shell.store.open({ path: COMPARE, route: 'text', language: null, scroll: 0 });
    await settleUntil(() => current()?.tabKey === COMPARE + '#text#edit', '对比应挂上'); // 键与渲染键同源：伪标签的形态按文本标签推导
    const diff = required(current());
    expect(cmp.made).toHaveLength(1);
    expect(diff.providers.context?.()).toEqual(compareContext());
    expect(diff.providers.compare?.frozen).toBe(false);
    expect(editState(diff)).toEqual({ enabled: false, reasonKey: 'action.readOnly' });
    expect(actionsOf(['tbcmp.swap', 'edit.undo'])).toEqual({ 'tbcmp.swap': { enabled: true }, 'edit.undo': { enabled: false, reasonKey: 'action.readOnly' } });
    required(diff.providers.zoom).set(14);
    expect(cmp.made[0].fontSizes[cmp.made[0].fontSizes.length - 1]).toBe(14);
    expect(bridge.getRailOwner()).toBeNull();
    expect(bridge.getRulerTarget()).toBeNull();
    expect(modeCell()).toBe(t('st.mode.compare'));
    shell.cli(['C:\\note.txt']);
    await settleUntil(() => current()?.tabKey === 'C:\\note.txt#text#edit', '切到源码标签');
    expect(cmp.made[0].destroy).toHaveBeenCalledTimes(1);
  });

  it('冲突快照对比：冻结快照禁用交换并说明原因，其余同一份对比上下文', async () => {
    await openDiskAndConflict();
    const frozen = required(current());
    expect(frozen.providers.compare?.frozen).toBe(true);
    expect(frozen.providers.context?.()).toEqual(compareContext());
    expect(actionsOf(['tbcmp.swap', 'tbcmp.side'])).toEqual({ 'tbcmp.swap': { enabled: false, reasonKey: 'action.frozenSnapshot' }, 'tbcmp.side': { enabled: true } });
    expect(bridge.getRailOwner()).toBeNull();
    expect(bridge.getRulerTarget()).toBeNull();
  });
});

describe('工作台矩阵：草稿（虚拟标签）', () => {
  it('草稿伪标签：恒可编辑的源码描述，右轨随源码面', async () => {
    await bootWithRail();
    shell.actions.run('file.newDraft');
    await settleUntil(() => (current()?.tabKey ?? '').startsWith('draft://'), '草稿应打开');
    const draft = required(current());
    expect(draft.tabKey).toMatch(/^draft:\/\/[^#]+#text#edit$/);
    expect(editState(draft)).toEqual({ enabled: true });
    expect(draft.providers.context?.()).toEqual(textContext());
    expect(bridge.getRailOwner()).toEqual({ kind: 'source', path: draft.tabKey.split('#')[0] });
  });
});
