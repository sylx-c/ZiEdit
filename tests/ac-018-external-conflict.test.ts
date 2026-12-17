// @vitest-environment jsdom
// US2 T026/T028/T030：脏标签遇外部修改——冲突条三动作矩阵
//（contracts/workbench.md §2、data-model.md §4/§5）。底线：内存编辑绝不被静默覆盖。
import { required } from './required';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { CompareSource } from '../src/compare-view/source';
type KernelDouble = { mode: string; dirty: boolean; editable: boolean; getMarkdown(): string; destroy(): void; setMode(mode: string): void; setReadOnly(value: boolean): void };
type KernelOptions = { mode: string; source: string; inheritedDirty?: boolean; onUpdate(kernel: KernelDouble): void };
type ConflictTable = { path: string; dirty: boolean; destroyed: boolean; onDirtyChange?: () => void };

const cmp = vi.hoisted(() => ({ views: [] as Array<{ b: string; source: CompareSource; destroyed: boolean; destroy(): void }> }));

vi.mock('../src/compare-view/view', () => ({
  /** 对比视图替身：只记录数据源与销毁（快照会话经 source.dispose 释放）；渲染归 008 系列测试。
   *  setLayout / setWrap 是真实类的公开方法，挂载分支挂上后会立即调用——替身必须带上，
   *  否则挂载链在那里抛出未处理异常，视图不会被登记为当前视图，后面的断言全是空跑。 */
  CompareView: class {
    constructor(_host: unknown, public a: string, public b: string, public opts: unknown, public _formula: boolean, public _extended: boolean, public source: CompareSource) {
      cmp.views.push(this);
    }
    destroyed = false;
    destroy() { this.destroyed = true; this.source.dispose(); }
    setFontSize() {} setLayout() {} setWrap() {} diffCount() { return 0; } stepDiff() {}
  },
}));

const pm = vi.hoisted(() => ({
  kernelOptions: null as null | KernelOptions,
  kernel: null as null | KernelDouble,
  text: 'hello',
}));

vi.mock('../src/markdown-view/pm/view', () => ({
  /** 内核替身：只承载脏标与取文本（真实行为由 kernel.test.ts 覆盖）。 */
  createMarkdownKernel: vi.fn((options: KernelOptions) => {
    const kernel = {
      dirty: false, mode: options.mode, revision: 0, editable: options.mode === 'wysiwyg',
      getMarkdown: () => pm.text,
      destroy: vi.fn(), setMode: vi.fn(), setReadOnly: vi.fn(),
      /** 空文档替身：壳层挂载后扫描远程图片提示时访问 kernel.state.doc */
      state: { doc: { descendants() {} } },
    };
    pm.kernel = kernel;
    pm.kernelOptions = options;
    return kernel;
  }),
  MarkdownSurface: class {
    /** 与真实签名同序：(host, path, kernel, onRequestReplace?) */
    constructor(_host: unknown, public path: string, public kernel: unknown) {}
    get isDirty() { return (this.kernel as { dirty: boolean }).dirty; }
    get isReadOnly() { return !(this.kernel as { editable: boolean }).editable; }
    get needle() { return ''; }
    getContent() { return (this.kernel as { getMarkdown(): string }).getMarkdown(); }
    // 壳层离开/回到 PM 面时经标题桥换算位置锚（替身给固定值，真实换算见 pm/navigation.test.ts）
    sourceAnchorLine() { return 1; }
    scrollToSourceLine() {}
    headings() { return []; }
    currentHeadingIndex() { return -1; }
    scrollToHeading() { return false; }
    setMode = vi.fn(); setReadOnly = vi.fn(); openFindBar = vi.fn(); findStep = vi.fn(); destroy = vi.fn();
  },
}));

const csv = vi.hoisted(() => ({ views: [] as Array<ConflictTable> }));

vi.mock('../src/csv-view/table', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/csv-view/table')>();
  return { ...actual,
    /** 表格替身：只承载脏标、挂载与销毁（单元格编辑本身由 csv-view 的测试覆盖）。 */
    CsvView: class {
      commitPendingEdit(): void { /* 假视图没有编辑框 */ }
      onDirtyChange?: () => void; dirty = false; destroyed = false; delimiter = ','; canEdit = true;
      constructor(public host: HTMLElement, public path: string) { csv.views.push(this); }
      async mount() {}
      destroy() { this.destroyed = true; this.host.remove(); }
      setFontSize() {} setDelim() {}
    },
  };
});

import { shell, startShell, settle, tabNames, clickText } from './shell-behavior-harness';
import type { ShellEditDouble } from './shell-behavior-harness';
import {
  compareSnapshotClose, compareSnapshotOpen, fileStat, openFile, recoveryDiscard, recoverySnapshot,
  textReadAll, textRefresh, textSave,
} from '../src/common/ipc';
import type { OpenedInfo } from '../src/common/ipc';
import { CONFLICT_COMPARE_PREFIX, isConflictCompare, tabDisplayName } from '../src/common/tab-title';
import { isRealFilePath, isVirtualTab } from '../src/common/paths';
import { t } from '../src/common/i18n';

const original = { len: 10, modifiedMs: 100, isDir: false };
const changed = { len: 12, modifiedMs: 150, isDir: false };
const a = 'C:\\a.txt';
const doc = 'C:\\doc.md';
const focus = () => window.dispatchEvent(new Event('focus'));
let removeFocusListeners: (() => void) | undefined;

const bar = (): HTMLElement | null => document.querySelector<HTMLElement>('#conflictSlot .conflict-bar');
const button = (cls: string): HTMLButtonElement => required(required(bar()).querySelector<HTMLButtonElement>(`.${cls}`));
const extModCell = (): HTMLElement | undefined =>
  [...document.querySelectorAll<HTMLElement>('.st-cell')].find(el => el.classList.contains('ext-mod'));

beforeEach(() => {
  cmp.views.length = 0;
  csv.views.length = 0;
  pm.kernel = null;
  pm.kernelOptions = null;
  pm.text = 'hello';
  vi.mocked(recoverySnapshot).mockReset().mockResolvedValue({ skipped: false, evicted: 0 });
});

afterEach(() => {
  shell.confirm.mockReset();
  removeFocusListeners?.();
  removeFocusListeners = undefined;
  vi.mocked(fileStat).mockReset().mockResolvedValue(original);
  vi.mocked(textReadAll).mockReset().mockResolvedValue('hello');
  vi.mocked(textRefresh).mockReset();
  vi.mocked(compareSnapshotOpen).mockReset();
  vi.mocked(compareSnapshotClose).mockReset().mockResolvedValue(undefined);
  vi.clearAllTimers();
  vi.useRealTimers();
});

async function start(...paths: string[]) {
  vi.useFakeTimers();
  const listeners: EventListenerOrEventListenerObject[] = [];
  const add = window.addEventListener.bind(window);
  const spy = vi.spyOn(window, 'addEventListener').mockImplementation((type, listener, options) => {
    if (type === 'focus' && listener) listeners.push(listener);
    add(type, listener, options);
  });
  try {
    await startShell();
  } finally {
    spy.mockRestore();
    removeFocusListeners = () => listeners.forEach(listener => { window.removeEventListener('focus', listener); });
  }
  shell.cli(paths);
  await settle();
  vi.mocked(fileStat).mockClear().mockResolvedValue(original);
  vi.mocked(textReadAll).mockClear().mockResolvedValue('hello');
  vi.mocked(textRefresh).mockClear().mockResolvedValue({ len: changed.len, changed: true });
}

/** 脏源码标签遇外部修改 → 冲突条就位。 */
async function conflicting() {
  await start(a);
  const view = shell.edit;
  view.opts.onStatus({ dirty: true, line: 1, col: 1 });
  vi.mocked(fileStat).mockResolvedValue(changed);
  focus();
  await settle();
  expect(bar()).not.toBeNull();
  vi.mocked(textReadAll).mockClear(); // 冲突条展示前的可读性探测不计入后续断言
  return view;
}

describe('冲突条：出现与不覆盖', () => {
  it('脏标签遇外部修改：编辑器顶部出现非模态冲突条，内存内容与已读基线原样保留', async () => {
    const view = await conflicting();
    const first = required(bar());
    expect(first.dataset.conflictPath).toBe(a);
    expect(first.getAttribute('role')).toBe('status');
    expect(first.textContent).toContain(t('conflict.title'));
    // 占文档流的编辑器列首位（不是浮层、不遮正文），状态栏提示格与之同源
    expect(first.parentElement?.id).toBe('conflictSlot');
    expect(extModCell()).toBeTruthy();
    expect([...first.querySelectorAll('button')].map(b => b.textContent)).toEqual([
      t('conflict.keep'), t('conflict.reload'), t('conflict.compare'),
    ]);
    expect(shell.edit).toBe(view);
    expect(textReadAll).not.toHaveBeenCalled();
    expect(view.opts.expectedDisk).toEqual({ len: original.len, modifiedMs: original.modifiedMs });
  });

  it('同一磁盘版本的重复探测不替换按钮；磁盘连续变化仍不覆盖内存、不重复建条', async () => {
    const view = await conflicting();
    const first = bar();
    focus(); focus();
    await settle();
    await vi.advanceTimersByTimeAsync(4000);
    await settle();
    expect(bar()).toBe(first);
    vi.mocked(fileStat).mockResolvedValue({ ...changed, modifiedMs: 180 });
    focus();
    await settle();
    await vi.advanceTimersByTimeAsync(2000);
    await settle();
    expect(bar()).toBe(first);
    expect(shell.edit).toBe(view);
    expect(textReadAll).not.toHaveBeenCalled();
  });

  it('磁盘版拒读时冲突条不提供重载／比较，只保留「保留当前编辑」并如实说明', async () => {
    await start(a);
    const view = shell.edit;
    view.opts.onStatus({ dirty: true, line: 1, col: 1 });
    vi.mocked(fileStat).mockResolvedValue(changed);
    // 展示前的可读性探测读取失败：磁盘版不可读 → 不给「点击后才失败」的按钮
    vi.mocked(textReadAll).mockRejectedValueOnce(new Error('access denied'));
    focus();
    await settle();
    expect(bar()).not.toBeNull();
    vi.mocked(textReadAll).mockClear(); // 冲突条展示前的可读性探测不计入后续断言
    expect([...required(bar()).querySelectorAll('button')].map(b => b.textContent)).toEqual([t('conflict.keep')]);
    expect(required(bar()).querySelector('.conflict-note')?.textContent).toBe(t('conflict.diskUnreadable'));
    // 「保留当前编辑」仍按原语义工作：内存、脏标与已读基线原样保留
    button('conflict-keep').click();
    await settle();
    expect(bar()).toBeNull();
    expect(document.querySelector('.tab-dot')).not.toBeNull();
    expect(view.opts.expectedDisk).toEqual({ len: original.len, modifiedMs: original.modifiedMs });
    expect(textReadAll).not.toHaveBeenCalled();
  });

  it('切到别的标签时冲突条离屏，切回原样挂回', async () => {
    await conflicting();
    const first = bar();
    shell.cli(['C:\\b.txt']);
    await settle();
    expect(bar()).toBeNull();
    shell.store.activate(0);
    await settle();
    expect(bar()).toBe(first);
  });

  it('保存成功即解除冲突：冲突条与提示格一并撤下', async () => {
    const view = await conflicting();
    await view.save();
    await settle();
    expect(bar()).toBeNull();
    expect(extModCell()).toBeUndefined();
    expect(shell.edit).toBe(view);
  });

  it('冲突未解时保存被磁盘基线拒绝：内容保持未保存，冲突条仍在', async () => {
    const view = await conflicting();
    vi.mocked(textSave).mockRejectedValueOnce(new Error('EXTERNAL_CHANGED'));
    await expect(view.save()).rejects.toThrow('EXTERNAL_CHANGED');
    await settle();
    expect(bar()).not.toBeNull();
    vi.mocked(textReadAll).mockClear(); // 冲突条展示前的可读性探测不计入后续断言
    expect(extModCell()).toBeTruthy();
    expect(document.querySelector('.tab-dot')).not.toBeNull();
    expect(shell.edit).toBe(view);
    expect(view.opts.expectedDisk).toEqual({ len: original.len, modifiedMs: original.modifiedMs });
  });

  it('后台脏标签的外部修改在激活时才探测：不提前动它的基线，切过去即见冲突条', async () => {
    await start(a);
    const view = shell.edit;
    view.opts.onStatus({ dirty: true, line: 1, col: 1 });
    shell.cli(['C:\\b.txt']);
    await settle();
    expect(shell.edit.filePath).toBe('C:\\b.txt');
    vi.mocked(fileStat).mockImplementation(async path => path === a ? changed : original);
    focus();
    await vi.advanceTimersByTimeAsync(4000);
    await settle();
    // 前台是 b：a 的冲突既不提示也不改基线
    expect(bar()).toBeNull();
    expect(view.opts.expectedDisk?.modifiedMs).toBe(original.modifiedMs);
    expect(textReadAll).not.toHaveBeenCalledWith(a, 'UTF-8');
    shell.store.activate(0);
    await settle();
    expect(bar()).not.toBeNull();
    vi.mocked(textReadAll).mockClear(); // 冲突条展示前的可读性探测不计入后续断言
    expect(required(bar()).dataset.conflictPath).toBe(a);
    expect(textReadAll).not.toHaveBeenCalledWith(a, 'UTF-8');
  });
});

describe('冲突条：「保留当前编辑」', () => {
  it('移除冲突条；内存/脏标/已读基线不变；同一磁盘版本不再打扰，再次变化重新提示', async () => {
    const view = await conflicting();
    button('conflict-keep').click();
    await settle();
    expect(bar()).toBeNull();
    expect(extModCell()).toBeUndefined();
    expect(shell.edit).toBe(view);
    expect(document.querySelector('.tab-dot')).not.toBeNull(); // 仍是未保存状态
    expect(view.opts.expectedDisk).toEqual({ len: original.len, modifiedMs: original.modifiedMs });
    expect(textReadAll).not.toHaveBeenCalled();
    focus();
    await settle();
    await vi.advanceTimersByTimeAsync(4000);
    await settle();
    expect(bar()).toBeNull();
    vi.mocked(fileStat).mockResolvedValue({ ...changed, modifiedMs: 180 });
    focus();
    await settle();
    expect(bar()).not.toBeNull();
    vi.mocked(textReadAll).mockClear(); // 冲突条展示前的可读性探测不计入后续断言
  });

  it('状态栏提示格的「忽略」与冲突条同一条路径', async () => {
    await conflicting();
    required(extModCell()).dispatchEvent(new MouseEvent('click', { bubbles: true }));
    clickText('.ctx-menu > div', t('msg.fileChangedIgnore'));
    await settle();
    expect(bar()).toBeNull();
    expect(extModCell()).toBeUndefined();
  });
});

describe('冲突条：「重新加载磁盘版」', () => {
  it('先为当前编辑写恢复快照，快照成功后才读取磁盘；快照保留，基线随新内容推进', async () => {
    const view = await conflicting();
    let finish!: () => void;
    vi.mocked(recoverySnapshot).mockReturnValueOnce(new Promise(resolve => {
      finish = () => resolve({ skipped: false, evicted: 0 });
    }));
    button('conflict-reload').click();
    await settle();
    expect(recoverySnapshot).toHaveBeenCalledOnce();
    expect(vi.mocked(recoverySnapshot).mock.calls[0]?.[0]).toBe(a);
    expect(vi.mocked(recoverySnapshot).mock.calls[0]?.[1]).toBe(view.getContent());
    expect(textReadAll).not.toHaveBeenCalled(); // 快照未落盘前绝不读盘替换
    finish();
    await settle();
    expect(textReadAll).toHaveBeenCalledExactlyOnceWith(a, 'UTF-8');
    expect(shell.edit).not.toBe(view);
    expect(shell.edit.opts.initialDoc).toBe('hello');
    expect(shell.edit.opts.expectedDisk).toEqual({ len: changed.len, modifiedMs: changed.modifiedMs });
    expect(shell.edit.opts.startDirty).toBe(false);
    // 刚写的快照正是用户事后找回内容的唯一途径：重载不得弃掉它（区别于 F5 的确认丢弃）
    expect(recoveryDiscard).not.toHaveBeenCalled();
    expect(bar()).toBeNull();
    expect(extModCell()).toBeUndefined();
  });

  it('快照写入失败：提示并中止，不读盘、内容与冲突条原样保留', async () => {
    const view = await conflicting();
    vi.mocked(recoverySnapshot).mockRejectedValueOnce(new Error('disk full'));
    button('conflict-reload').click();
    await settle();
    expect(shell.flash).toHaveBeenCalledWith(t('conflict.snapshotFailed'));
    expect(textReadAll).not.toHaveBeenCalled();
    expect(shell.edit).toBe(view);
    expect(bar()).not.toBeNull();
    vi.mocked(textReadAll).mockClear(); // 冲突条展示前的可读性探测不计入后续断言
    expect(extModCell()).toBeTruthy();
    expect(view.opts.expectedDisk?.modifiedMs).toBe(original.modifiedMs);
  });

  it('快照超限被跳过同样视为未保住：中止，不把跳过当成已恢复', async () => {
    const view = await conflicting();
    vi.mocked(recoverySnapshot).mockResolvedValueOnce({ skipped: true, evicted: 0 });
    button('conflict-reload').click();
    await settle();
    expect(shell.flash).toHaveBeenCalledWith(t('conflict.snapshotFailed'));
    expect(textReadAll).not.toHaveBeenCalled();
    expect(shell.edit).toBe(view);
    expect(bar()).not.toBeNull();
    vi.mocked(textReadAll).mockClear(); // 冲突条展示前的可读性探测不计入后续断言
  });

  it('快照落盘期间继续输入：这份快照不含新输入，放弃本次重载并保留冲突条', async () => {
    const view = await conflicting();
    let finish!: () => void;
    vi.mocked(recoverySnapshot).mockReturnValueOnce(new Promise(resolve => {
      finish = () => resolve({ skipped: false, evicted: 0 });
    }));
    button('conflict-reload').click();
    await settle();
    // 壳层登记的文档变更回调（view-router 的 onDocChange）忽略参数、只看会话归属：给空对象即可
    const onDocChange = view.opts.onDocChange as ((update: object) => void) | undefined;
    onDocChange?.({});
    finish();
    await settle();
    expect(textReadAll).not.toHaveBeenCalled();
    expect(shell.edit).toBe(view);
    expect(bar()).not.toBeNull();
    vi.mocked(textReadAll).mockClear(); // 冲突条展示前的可读性探测不计入后续断言
  });

  it('重载读取失败：保留当前编辑并如实报告，冲突条仍在', async () => {
    const view = await conflicting();
    vi.mocked(textReadAll).mockRejectedValueOnce(new Error('sharing violation'));
    button('conflict-reload').click();
    await settle();
    expect(shell.flash).toHaveBeenCalledWith(t('msg.reloadFailed'));
    expect(shell.edit).toBe(view);
    expect(bar()).not.toBeNull();
    vi.mocked(textReadAll).mockClear(); // 冲突条展示前的可读性探测不计入后续断言
  });

  it('状态栏提示格的「重新加载」同样先保快照（两条入口一个口径）', async () => {
    await conflicting();
    required(extModCell()).dispatchEvent(new MouseEvent('click', { bubbles: true }));
    clickText('.ctx-menu > div', t('msg.fileChangedReload'));
    await settle();
    expect(recoverySnapshot).toHaveBeenCalledOnce();
    expect(textReadAll).toHaveBeenCalledExactlyOnceWith(a, 'UTF-8');
    expect(bar()).toBeNull();
  });

  // Z04（真机走查）：修前冲突条消失、文档却仍是旧内容且仍脏——重载保留了内存里的恢复挂起（旧编辑），
  // PM 挂载以它为源重建内核，刚读到的磁盘文本被架空；源码面靠 maybeRenderView 的哨兵期清理幸免。
  it.each([
    ['即时渲染', 'view.mdWysiwyg'],
    ['渲染预览', 'view.mdPreview'],
  ])('富文本（%s）会话：重载后内核按磁盘文本重建并转净，旧编辑只留在保留的恢复快照里', async (_label, switchAction) => {
    vi.mocked(openFile).mockImplementation(async path => ({
      path, len: 10, modifiedMs: 100, route: 'text', language: path.endsWith('.md') ? 'Markdown' : null, readonly: false, binary: false,
    }));
    await start(doc);
    shell.actions.run('view.mdWysiwyg');
    await settle();
    const kernel = required(pm.kernel);
    expect(required(shell.getMarkdownSurface()).kernel).toBe(kernel);
    pm.text = '# edited in place';
    kernel.dirty = true;
    required(pm.kernelOptions).onUpdate(kernel); // 文档变更 → 脏
    shell.actions.run(switchAction);
    await settle();
    vi.mocked(fileStat).mockResolvedValue(changed);
    focus();
    await settle();
    expect(bar()).not.toBeNull();
    vi.mocked(textReadAll).mockClear(); // 冲突条展示前的可读性探测不计入后续断言
    expect(document.querySelector('.tab-dot')).not.toBeNull();

    vi.mocked(textReadAll).mockResolvedValueOnce('# rewritten outside');
    button('conflict-reload').click();
    await settle();

    // 旧编辑先落恢复快照，快照保留（用户事后找回内容的唯一途径）
    expect(recoverySnapshot).toHaveBeenCalledOnce();
    expect(vi.mocked(recoverySnapshot).mock.calls[0]?.[1]).toBe('# edited in place');
    expect(recoveryDiscard).not.toHaveBeenCalled();
    // 内核销毁重建：源是磁盘文本，不带脏
    expect(kernel.destroy).toHaveBeenCalled();
    expect(pm.kernel).not.toBe(kernel);
    expect(required(shell.getMarkdownSurface()).kernel).toBe(pm.kernel);
    expect(required(pm.kernelOptions).source).toBe('# rewritten outside');
    expect(required(pm.kernelOptions).inheritedDirty).toBe(false);
    expect(bar()).toBeNull();
    expect(extModCell()).toBeUndefined();
    expect(document.querySelector('.tab-dot')).toBeNull();
    // 已读基线随新内容推进：之后的轮询不再把它当外部修改
    expect(shell.store.active()?.path).toBe(doc);
    await vi.advanceTimersByTimeAsync(4000);
    await settle();
    expect(bar()).toBeNull();
    expect(required(shell.getMarkdownSurface()).kernel).toBe(pm.kernel);
  });
});

// S01-2：CSV 表格的未保存修改是覆盖在已读基线上的记录补丁，不在任何文本缓冲里——冲突条三动作
// 只认文本/富文本缓冲时，「重新加载」不写快照直接丢单元格修改，「对比差异」静默无反应。
describe('冲突条：CSV 表格的未保存修改', () => {
  const table = 'C:\\table.csv';
  const openCsv = async (path: string): Promise<OpenedInfo> => ({
    path, len: 10, modifiedMs: 100, route: 'text', language: path.endsWith('.csv') ? 'CSV' : null, readonly: false, binary: false,
  });
  /** 表格模块经真实模块图加载（替身只换 CsvView 类）；等条件成立，比固定让出几轮更稳。 */
  async function settleUntil(ready: () => boolean): Promise<void> {
    for (let i = 0; i < 100 && !ready(); i++) await settle();
    expect(ready()).toBe(true);
  }
  /** 开成 CSV 表格标签（默认表格态）。 */
  async function startTable(): Promise<void> {
    vi.mocked(openFile).mockImplementation(openCsv);
    // 表格模块首次加载要等真实计时器，而 start() 之后是假计时器：先于 start 预热模块缓存
    await import('../src/csv-view/table');
    await start(table);
    await settleUntil(() => csv.views.length > 0);
    expect(shell.store.active()?.path).toBe(table);
  }
  /** 表格态改了格子（未保存）→ 外部改写 → 冲突条就位。 */
  async function conflictingTable(): Promise<ConflictTable> {
    await startTable();
    const view = required(csv.views.at(-1));
    view.dirty = true;
    required(view.onDirtyChange)(); // 单元格提交 → 标签脏
    await settle();
    expect(document.querySelector('.tab-dot')).not.toBeNull();
    vi.mocked(fileStat).mockResolvedValue(changed);
    focus();
    await settle();
    expect(bar()).not.toBeNull();
    vi.mocked(textReadAll).mockClear(); // 冲突条展示前的可读性探测不计入后续断言
    return view;
  }

  it('「重新加载磁盘版」：单元格修改无从落恢复快照 → 提示并中止，不读盘、不丢修改、冲突条保留', async () => {
    const view = await conflictingTable();
    button('conflict-reload').click();
    await settle();
    expect(shell.flash).toHaveBeenCalledWith(t('conflict.tableReloadBlocked'));
    expect(recoverySnapshot).not.toHaveBeenCalled(); // 没有可落盘的全文，不写一份冒充「已保住」的快照
    expect(textReadAll).not.toHaveBeenCalled();
    expect(view.destroyed).toBe(false);
    expect(view.dirty).toBe(true);
    expect(bar()).not.toBeNull();
    vi.mocked(textReadAll).mockClear(); // 冲突条展示前的可读性探测不计入后续断言
    expect(extModCell()).toBeTruthy();
    expect(document.querySelector('.tab-dot')).not.toBeNull();
  });

  it('驻留的源码缓冲不顶替表格修改：不拿不含单元格修改的旧文本冒充快照后放行重载', async () => {
    await startTable();
    // 先在源码面留下驻留缓冲，再回表格态改格子
    shell.actions.run('tbcsv.source');
    await settleUntil(() => shell.edit?.filePath === table);
    shell.edit.opts.onStatus({ dirty: true, line: 1, col: 1 });
    // 壳层在这段重载判定路径只读 doc.toString()（长度门槛对源码缓冲的驻留检查不生效）：替身按实际用法给最小形状
    shell.edit.view = { state: { doc: { toString: () => 'a,b\nold,old\n' } }, scrollDOM: { scrollTop: 0 } } as unknown as ShellEditDouble['view'];
    shell.actions.run('tbcsv.table');
    await settleUntil(() => csv.views.length > 1);
    const view = required(csv.views.at(-1));
    view.dirty = true;
    required(view.onDirtyChange)();
    await settle();
    vi.mocked(fileStat).mockResolvedValue(changed);
    focus();
    await settle();
    expect(bar()).not.toBeNull();
    vi.mocked(textReadAll).mockClear(); // 冲突条展示前的可读性探测不计入后续断言
    vi.mocked(recoverySnapshot).mockClear();

    button('conflict-reload').click();
    await settle();
    expect(shell.flash).toHaveBeenCalledWith(t('conflict.tableReloadBlocked'));
    expect(recoverySnapshot).not.toHaveBeenCalled();
    expect(textReadAll).not.toHaveBeenCalled();
    expect(view.destroyed).toBe(false);
    expect(bar()).not.toBeNull();
    vi.mocked(textReadAll).mockClear(); // 冲突条展示前的可读性探测不计入后续断言
  });

  it('「对比差异」：取不到内存文本时给出原因，不再静默无反应', async () => {
    await conflictingTable();
    button('conflict-compare').click();
    await settle();
    expect(shell.flash).toHaveBeenCalledWith(t('conflict.tableCompareUnsupported'));
    expect(shell.store.tabs.some(tab => isConflictCompare(tab.path))).toBe(false);
    expect(cmp.views).toHaveLength(0);
    expect(bar()).not.toBeNull();
    vi.mocked(textReadAll).mockClear(); // 冲突条展示前的可读性探测不计入后续断言
  });

  it('状态栏提示格的「重载（丢弃修改）」同样先保快照：保不住同样中止', async () => {
    const view = await conflictingTable();
    required(extModCell()).dispatchEvent(new MouseEvent('click', { bubbles: true }));
    clickText('.ctx-menu > div', t('msg.fileChangedReload'));
    await settle();
    expect(shell.flash).toHaveBeenCalledWith(t('conflict.tableReloadBlocked'));
    expect(textReadAll).not.toHaveBeenCalled();
    expect(view.destroyed).toBe(false);
    expect(bar()).not.toBeNull();
    vi.mocked(textReadAll).mockClear(); // 冲突条展示前的可读性探测不计入后续断言
  });

  it('F5「重新加载」是显式放弃的出口：确认后丢弃单元格修改、载入磁盘版、冲突条撤下', async () => {
    const view = await conflictingTable();
    shell.confirm.mockResolvedValue(true);
    vi.mocked(textReadAll).mockResolvedValueOnce('a,b\nnew,disk\n');
    shell.actions.run('file.reload');
    await settle();
    expect(shell.confirm).toHaveBeenCalledWith(t('msg.reloadDirtyConfirm'));
    expect(textReadAll).toHaveBeenCalledExactlyOnceWith(table, 'UTF-8');
    expect(view.destroyed).toBe(true);
    expect(csv.views.at(-1)).not.toBe(view);
    expect(required(csv.views.at(-1)).dirty).toBe(false);
    expect(bar()).toBeNull();
    expect(extModCell()).toBeUndefined();
    expect(document.querySelector('.tab-dot')).toBeNull();
  });
});

describe('冲突条：「对比差异」', () => {
  it('打开冻结快照对比标签：内存文本为 A、磁盘为 B，跳转/写入/轮询/字节徽标全关', async () => {
    const view = await conflicting();
    button('conflict-compare').click();
    await settle();
    const pseudo = CONFLICT_COMPARE_PREFIX + encodeURIComponent(a);
    expect(shell.store.active()?.path).toBe(pseudo);
    expect(tabNames()).toContain(`${t('cmp.currentEdit')} ↔ a.txt`);
    expect(tabDisplayName({ path: pseudo })).not.toContain('%');
    // 伪标签不是磁盘文件：不得进 text_open / 路径动作
    expect(isRealFilePath(pseudo)).toBe(false);
    expect(isVirtualTab(pseudo)).toBe(true);
    await vi.waitFor(() => expect(cmp.views).toHaveLength(1));
    const source = cmp.views[0].source;
    expect(cmp.views[0].b).toBe(a);
    expect(source.canJump).toBe(false);
    expect(source.pollsInputs).toBe(false);
    expect(source.canApply).toBe(false);
    expect(source.bytesA).toBe(false);
    // 冲突条属于文件标签：对比标签在前台时离屏
    expect(bar()).toBeNull();
    // 打开会话：冻结的是点击那一刻的内存文本，两侧带说明
    vi.mocked(compareSnapshotOpen).mockResolvedValue({
      sessionId: 's1', binary: false, degraded: false, pdfUnsupported: false, blocks: [],
      metaA: { path: '', label: t('cmp.currentEdit'), encoding: 'UTF-8', bom: '', eol: '-', lines: 1, len: 6 },
      metaB: { path: a, label: t('cmp.diskSnapshot'), encoding: 'UTF-8', bom: '', eol: 'LF', lines: 1, len: 12 },
    });
    await source.open();
    expect(compareSnapshotOpen).toHaveBeenCalledWith(view.getContent(), a, { aLabel: t('cmp.currentEdit'), bLabel: t('cmp.diskSnapshot') });
    expect(source.metaA).toMatchObject({ path: '', label: t('cmp.currentEdit') });
    expect(source.metaB).toMatchObject({ path: a, label: t('cmp.diskSnapshot') });
    expect(cmp.views[0].destroyed).toBe(false);
    // 文件标签仍在，切回后冲突条原样挂回。离场释放快照，重复销毁也只能关闭一次。
    shell.store.activate(0);
    await settle();
    expect(bar()).not.toBeNull();
    vi.mocked(textReadAll).mockClear(); // 冲突条展示前的可读性探测不计入后续断言
    expect(cmp.views[0].destroyed).toBe(true);
    expect(compareSnapshotClose).toHaveBeenCalledExactlyOnceWith('s1');
    void cmp.views[0].destroy();
    expect(compareSnapshotClose).toHaveBeenCalledExactlyOnceWith('s1');
  });

  it('冻结文本随标签关闭释放；冲突对比标签不进入会话持久化', async () => {
    await conflicting();
    button('conflict-compare').click();
    await settle();
    const pseudo = required(shell.store.active()).path;
    expect(shell.store.session().tabs.some(tab => tab.path === pseudo)).toBe(false);
    shell.store.close(shell.store.tabs.findIndex(tab => tab.path === pseudo));
    await settle();
    expect(shell.store.tabs.some(tab => tab.path === pseudo)).toBe(false);
    expect(bar()).not.toBeNull();
    vi.mocked(textReadAll).mockClear(); // 冲突条展示前的可读性探测不计入后续断言 // 回到文件标签，冲突仍在
  });

  it('富文本会话：冻结的是 writer 产出的当前内存文本', async () => {
    vi.mocked(openFile).mockImplementation(async path => ({
      path, len: 10, modifiedMs: 100, route: 'text', language: path.endsWith('.md') ? 'Markdown' : null, readonly: false, binary: false,
    }));
    await start(doc);
    shell.actions.run('view.mdWysiwyg');
    await settle();
    const kernel = required(pm.kernel);
    pm.text = '# edited in place';
    kernel.dirty = true;
    required(pm.kernelOptions).onUpdate(kernel); // 文档变更 → 脏
    await settle();
    vi.mocked(fileStat).mockResolvedValue(changed);
    focus();
    await settle();
    expect(bar()).not.toBeNull();
    vi.mocked(textReadAll).mockClear(); // 冲突条展示前的可读性探测不计入后续断言
    button('conflict-compare').click();
    await settle();
    vi.mocked(compareSnapshotOpen).mockResolvedValue({
      sessionId: 's2', binary: false, degraded: false, pdfUnsupported: false, blocks: [],
      metaA: { path: '', label: '', encoding: '', bom: '', eol: '-', lines: 0, len: 0 },
      metaB: { path: doc, label: '', encoding: '', bom: '', eol: '-', lines: 0, len: 0 },
    });
    await cmp.views[0].source.open();
    expect(vi.mocked(compareSnapshotOpen).mock.calls[0]?.[0]).toBe('# edited in place');
    void cmp.views[0].destroy();
  });
});
