import { vi, type Mock } from 'vitest';
import type { ActionRegistry } from '../src/shell/chrome';
import type { Settings } from '../src/common/ipc';
import type { TabStore } from '../src/common/state';
import type { MarkdownKernelCache } from '../src/shell/markdown-kernel-cache';
import type { EditStatus } from '../src/text-view/edit';

/** 源码编辑面替身收到的构造选项（真实 EditView 的 opts 的测试可见子集）。 */
export interface ShellEditOptions {
  path: string | null;
  /** 打开时的磁盘版本；null = 草稿标签。 */
  expectedDisk?: { len: number; modifiedMs: number } | null;
  encoding?: string;
  initialDoc?: string;
  onDocChange?: (update?: object) => void;
  /** 编辑缓冲替身（cm-editor-buffer 状态；壳层外部改写守卫会读取）。 */
  buffer?: unknown;
  fileMeta?: unknown;
  /** 内核建好后回调（替身把它当作「编辑面就绪」信号的一部分）。 */
  onReady?: () => void;
  /** 状态回传（行号、脏标记等，壳层写状态栏；替身调用侧常只给部分字段，按部分类型声明；真实 opts 必传）。 */
  onStatus: (status: Partial<EditStatus>) => void;
  /** 草稿保存 / 另存：把当前内容交给壳层处理。 */
  onSaveAsNeeded?: (content: string) => void;
  /** 保存完成回调（路径、后端回执、外部改写校验结果）。 */
  onSaved?: (path: string | null, stat: { len: number; modifiedMs: number }, verified: boolean) => void;
  [key: string]: unknown;
}

/** 编辑器内核替身的结构（壳层以 view 是否存在判定「编辑面就绪」）。 */
export interface ShellEditorKernel {
  scrollDOM?: { scrollTop: number } | HTMLElement;
  state?: { doc: { length: number } };
  requestMeasure?: () => void;
}

/** 壳层最近持有的源码编辑面替身（DefaultEditView 或用例自定义实现）。 */
export interface ShellEditDouble {
  filePath: string | null;
  opts: ShellEditOptions;
  view: ShellEditorKernel | undefined;
  railScroll: { top: number; height: number; viewport: number };
  destroyed: boolean;
  /** 带行号打开的定位；用例以它断言定位目标。 */
  goToLine: Mock<(line: number) => void>;
  setReadOnly: Mock<(on: boolean) => void>;
  snapshotContent: Mock<() => Promise<string>>;
  /** 字号变更记录（用例断言字号切换落到编辑面）。 */
  fontSizes?: number[];
  /** 脏标记与销毁态（真实视图同名字段；用例断言标签圆点与销毁时机）。 */
  dirty: boolean;
  destroy(): void;
  /** 右键菜单装配会问这三个状态（决定「列操作 ▸」出不出现）。 */
  hasMultiSelection?: () => boolean;
  isColumnModeOn?: () => boolean;
  hasColumnRect?: () => boolean;
  getContent(): string;
  save(): Promise<boolean>;
  type(text: string, pos: number): void;
}

/** 文件树替身（壳层启动期构造；用例经 opts 断言根目录与回调）。 */
export interface ShellTreeDouble {
  opts: {
    roots: unknown;
    /** 打开路径回调（树双击 / 回车把路径交给壳层）。 */
    onOpenPath: (path: string) => void;
    /** 右键菜单回调（路径、屏幕坐标交给壳层装配）。 */
    onContextFile: (path: string, x: number, y: number) => void;
    [key: string]: unknown;
  };
  setShowAllFiles(show: boolean): void;
}

/**
 * 壳层行为测试桥（index.html 的 window.__zieditTest）。
 * 静态字段在 boot 之前由本替身持有；boot 期间 app.ts 会 Object.assign 进
 * store / tabLock / markdownKernels 与各 getter，启动后即为完整形态（故按非空类型声明）。
 */
export interface ShellTestBridge {
  /** app.ts boot 后回填的标签仓库。 */
  store: TabStore;
  activity?: import('../src/shell/view-lifecycle').ViewActivity;
  scrollFrames?: import('../src/shell/view-capabilities').ScrollFrames;
  /** app.ts boot 后回填的草稿路径脏标记表。 */
  tabLock: Set<string>;
  settings: Settings | null;
  mode: string | null;
  /** ActionRegistry（壳层构造时由替身拦截登记）。 */
  actions: ActionRegistry;
  /** 最近构造的源码编辑面替身。 */
  edit: ShellEditDouble;
  tree: ShellTreeDouble;
  /** 单实例转发：壳层经 onCliOpen 登记的回调。 */
  cli: (paths: string[]) => void;
  /** 单实例转发里「磁盘上不存在的路径」回调（cli-open-missing 事件）。 */
  cliMissing: ((paths: string[]) => void) | null;
  confirm: Mock<(...args: unknown[]) => unknown>;
  alert: Mock<(...args: unknown[]) => unknown>;
  flash: Mock<(...args: unknown[]) => unknown>;
  saveDialog: Mock<(...args: unknown[]) => unknown>;
  invoke: Mock<(...args: unknown[]) => Promise<unknown>>;
  /** app.ts boot 后回填：设置当前值。 */
  getSettings: () => Settings;
  setSettings: (v: Settings) => void;
  /** app.ts boot 后回填：当前查看模式（壳层写 _mode，getter 读出）。 */
  getMode: () => string | null;
  /** app.ts boot 后回填：当前 Markdown 渲染面（不在 Markdown 模式时为 undefined）。 */
  getMarkdownSurface: () => { kernel?: unknown } | undefined;
  /** app.ts boot 后回填：右轨归属判定。 */
  getRailOwner: () => unknown;
  /** app.ts boot 后回填：列标尺当前绑定的滚动容器（未绑定即 null）。 */
  getRulerTarget: () => HTMLElement | null;
  /** app.ts boot 后回填：以动作 id 直接触发命令。 */
  runAction: (id: string) => void;
  /** app.ts boot 后回填：Markdown 内核缓存。 */
  markdownKernels: MarkdownKernelCache;
  /** app.ts boot 后回填：各标签编辑缓冲脏标记（驱动标签圆点）。 */
  dirtyPaths: Map<string, boolean>;
  /** 008 右轨归属用例的钩子：deferReady 为真时源码编辑面替身的 onReady 不自动触发，
   *  改由 pendingReady 暂存，由用例决定何时「就绪」；EditViewImpl 可把替身换成另一个实现。默认都不启用。 */
  deferReady: boolean;
  pendingReady: Array<() => void>;
  EditViewImpl: ((new (host: unknown, opts: ShellEditOptions) => unknown) & { prototype: object }) | null;
  /** 为真时工具栏用真实构建器（要看真实按钮的次序、禁用态与原因）；缺省为占位控制器。 */
  realToolbar: boolean;
  realMenubar: boolean;
  /** 为真时源码编辑面替身像真实编辑器一样带有 `view`（内核已建好）：壳层以它判定「编辑面就绪」。
   *  缺省关闭，免得暂存等行为在别的用例里被改变。 */
  editReadyView: boolean;
}

const shell = vi.hoisted((): ShellTestBridge => ({
  store: null as unknown as ShellTestBridge['store'], tabLock: null as unknown as Set<string>, settings: null, mode: null,
  actions: null as unknown as ShellTestBridge['actions'],
  edit: null as unknown as ShellEditDouble,
  tree: null as unknown as ShellTreeDouble,
  cli: null as unknown as ShellTestBridge['cli'],
  cliMissing: null,
  confirm: vi.fn(), alert: vi.fn(), flash: vi.fn(), saveDialog: vi.fn(), invoke: vi.fn(async () => null),
  getSettings: null as unknown as ShellTestBridge['getSettings'],
  setSettings: null as unknown as ShellTestBridge['setSettings'],
  getMode: null as unknown as ShellTestBridge['getMode'],
  getMarkdownSurface: null as unknown as ShellTestBridge['getMarkdownSurface'],
  getRailOwner: null as unknown as ShellTestBridge['getRailOwner'],
  getRulerTarget: null as unknown as ShellTestBridge['getRulerTarget'],
  runAction: null as unknown as ShellTestBridge['runAction'],
  markdownKernels: null as unknown as MarkdownKernelCache,
  dirtyPaths: null as unknown as Map<string, boolean>,
  deferReady: false,
  pendingReady: [],
  EditViewImpl: null,
  realToolbar: false,
  realMenubar: false,
  editReadyView: false,
}));
export { shell };
vi.mock('@tauri-apps/api/core', () => ({ invoke: shell.invoke, convertFileSrc: (p: string) => p }));
vi.mock('@tauri-apps/plugin-dialog', () => ({ open: vi.fn(), save: shell.saveDialog }));
// path 替身必须覆盖 app.ts 启动期调用的全部导出：homeDir 与 documentDir（新建文档保存目录的回退根）。
vi.mock('@tauri-apps/api/path', () => ({ homeDir: async () => 'C:\\', documentDir: async () => 'C:\\Users\\Default\\Documents', resolveResource: async (p: string) => p }));
vi.mock('@tauri-apps/api/event', () => ({ listen: async () => () => {} }));
vi.mock('@tauri-apps/api/window', () => ({ getCurrentWindow: () => ({ onCloseRequested: async () => () => {}, onResized: async () => () => {}, isMaximized: async () => false }) }));
vi.mock('../src/shell/chrome', async importOriginal => {
  const original = await importOriginal<typeof import('../src/shell/chrome')>();
  return { ...original,
    ActionRegistry: class extends original.ActionRegistry { constructor() { super(); shell.actions = this; } },
    initTitlebar: vi.fn(), refreshTitlebar: vi.fn(),
    buildMenubar: (...args: Parameters<typeof original.buildMenubar>) => shell.realMenubar ? original.buildMenubar(...args) : { refresh() {}, dispose() {}, open() {} },
    buildToolbar: (...args: Parameters<typeof original.buildToolbar>) => shell.realToolbar ? original.buildToolbar(...args) : { refresh() {} },
    dlgConfirm: shell.confirm, dlgAlert: shell.alert, flash: shell.flash,
  };
});
vi.mock('../src/text-view/edit', () => {
  const readyView: { scrollDOM?: HTMLElement; state?: { doc: { length: number } }; requestMeasure?: () => void } = { scrollDOM: { scrollTop: 0 } as HTMLElement, state: { doc: { length: 0 } }, requestMeasure() {} };
  /** 缺省的源码编辑面替身。 */
  class DefaultEditView {
    filePath: string | null; opts: ShellEditOptions; dirty = false;
    /** 编辑器内核替身：用例可直接赋值（优先）；未赋值且已就绪时给一份「内核已建好」的替身——壳层以 view 是否存在
     *  判定「编辑面就绪」（锚点还原、带行号打开的定位都要等它）。缺省永不就绪，免得暂存等行为在别的用例里被改变。
     *  真实编辑面的内核在「挂载完成」之后才建好（init 里还要等编码探测与正文读取）：要演练这个先后关系的用例
     *  同时打开 editReadyView 与 deferReady——就绪（内核出现 + onReady）由用例在挂载完成之后才放行。 */
    private viewOverride: undefined | { scrollDOM?: HTMLElement; state?: { doc: { length: number } }; requestMeasure?: () => void };
    private ready = false;
    get view(): undefined | { scrollDOM?: HTMLElement; state?: { doc: { length: number } }; requestMeasure?: () => void } {
      return this.viewOverride ?? (this.ready ? readyView : undefined);
    }
    set view(value: undefined | { scrollDOM?: HTMLElement; state?: { doc: { length: number } }; requestMeasure?: () => void }) { this.viewOverride = value; }
    constructor(_host: unknown, opts: ShellEditOptions) {
      this.filePath = opts.path; this.opts = opts; shell.edit = this as unknown as ShellEditDouble;
      const becomeReady = () => { if (shell.editReadyView) this.ready = true; opts.onReady?.(); };
      if (shell.deferReady) shell.pendingReady.push(becomeReady);
      else queueMicrotask(becomeReady);
    }
    goToLine = vi.fn();
    destroy() { this.destroyed = true; } focus() {} setFontSize() {} setWrap() {} setReadOnly = vi.fn(); setLanguage() {}
    openFindBar = vi.fn(); openReplace = vi.fn(); captureScrollAnchor = vi.fn(() => undefined);
    // 右键菜单装配会问这三个状态（决定「列操作 ▸」出不出现）；缺省都为否，等同于没有多光标 / 列模式 / 矩形的真实编辑面。
    hasMultiSelection() { return false; }
    isColumnModeOn() { return false; }
    hasColumnRect() { return false; }
    // 008：源码编辑面只提供数据（RailParticipant.railAdapter()），不再自行挂接缩略图；已销毁时不提供。
    // railScroll 是滚动容器的几何替身（右轨适配器读它）。
    railScroll = { top: 0, height: 2000, viewport: 600 };
    railAdapter() {
      if (this.destroyed) return null;
      const scroll = this.railScroll;
      return {
        scrollTop: () => scroll.top, scrollHeight: () => scroll.height, clientHeight: () => scroll.viewport,
        scrollTo: (y: number) => { scroll.top = y; }, totalLines: () => 100, lineText: () => 'text',
      };
    }
    restoreScrollAnchor = vi.fn(); destroyed = false;
    getContent() { return 'edited'; }
    // 自动保存心跳取值口径（autosave.ts）：脏文档推进计时器时会调用，替身须与真实视图同接口
    snapshotContent = vi.fn(async () => 'edited'); contentRevision() { return 0; } contentSizeHint() { return 7; }
    relocate(path: string, move: () => Promise<void>) { this.filePath = path; return move(); }
    async save() {
      if (!this.filePath) { this.opts.onSaveAsNeeded?.('edited'); return true; }
      const { textSave } = await import('../src/common/ipc');
      const stat = await textSave(this.filePath, 'edited', 'UTF-8');
      this.opts.onSaved?.(this.filePath, stat, true); return true;
    }
  }
  /** 壳层看到的类：instanceof 以它为准。实例由 shell.EditViewImpl（缺省 DefaultEditView）构造——
   *  替身类的原型链挂到本类之下，所以换成自定义替身后壳层的 instanceof 判定照常成立。
   *  实现为构造函数（而非 class）：new 时返回替身实例需要构造器返回值，class 构造器返回对象会触发
   *  noConstructorReturn，普通函数的 new 返回对象则不受该约束。 */
  function EditViewShell(this: unknown, host: unknown, opts: ShellEditOptions) {
    const Impl = (shell.EditViewImpl ?? DefaultEditView) as new (host: unknown, opts: ShellEditOptions) => unknown;
    if (Object.getPrototypeOf(Impl.prototype) !== EditViewShell.prototype) Object.setPrototypeOf(Impl.prototype, EditViewShell.prototype);
    const instance = new Impl(host, opts);
    shell.edit = instance as unknown as ShellEditDouble; // 不论用哪个替身，最近构造的实例都登记在这里
    return instance;
  }
  Object.setPrototypeOf(DefaultEditView.prototype, EditViewShell.prototype);
  return {
    EDIT_LIMIT: 10 * 1024 * 1024,
    // 真实模块经 cm-editor-buffer 再出口；壳层停靠/暂存缓冲经 ctx 绑定取用，替身给同签名空实现
    snapshotEditorBufferState: (state: unknown) => state,
    cmScrollSurface: vi.fn(() => ({
      element: document.createElement('div'), snapshot: vi.fn(() => ({ version: 0, top: 0, height: 0, viewport: 0 })),
      capture: vi.fn(() => ({ line: 1, surface: 'source' })), restore: vi.fn(), scrollTo: vi.fn(), overview: vi.fn(() => []),
    })),
    EditView: EditViewShell,
  };
});
vi.mock('../src/file-tree/load', () => ({
  loadTree: async () => ({ FileTree: class {
    opts: ShellTreeDouble['opts']; constructor(_host: unknown, _roots: unknown, opts: ShellTreeDouble['opts']) { this.opts = opts; shell.tree = this as unknown as ShellTreeDouble; }
    async mount() {} async render() {} setActive() {} async reveal() {} async refresh() {} destroy() {} setFilter() {} setShowAllFiles(_show: boolean) {}
  } }),
}));

vi.mock('../src/common/ipc', async importOriginal => {
  const original = await importOriginal<typeof import('../src/common/ipc')>();
  const mocked = Object.fromEntries(Object.entries(original).map(([key, value]) => [key,
    typeof value === 'function' ? vi.fn(async () => null) : value]));
  return { ...mocked,
    settingsLoad: vi.fn(async () => ({})), loadSession: vi.fn(async () => ({ tabs: [], activeIndex: 0 })),
    cliTakePending: vi.fn(async () => []), cliTakeMissing: vi.fn(async () => []),
    onCliOpen: vi.fn(async (cb: (paths: string[]) => void) => { shell.cli = cb; return () => {}; }),
    onCliMissing: vi.fn(async (cb: (paths: string[]) => void) => { shell.cliMissing = cb; return () => {}; }),
    recentList: vi.fn(async () => []),
    // 与 favorites_list 的返回契约同形（{ items, groups }）：数组形状会让侧栏加载在 favs.items 上抛错
    favoritesList: vi.fn(async () => ({ items: [], groups: [] })),
    recoveryList: vi.fn(async () => ({ crashed: false, items: [] })),
    // 现实里 `name:12` 这种以「:行[:列]」结尾的串不是磁盘上的文件（NTFS 不允许这类文件名，类 Unix 上也极罕见）：
    // 缺省按不存在处理；要演练「整串本身就是文件名」的用例单独对那一个路径放行
    fileStat: vi.fn(async (path: string) => {
      if (/:\d+(?::\d+)?$/.test(path)) throw new Error('NOT_FOUND');
      return { len: 10, modifiedMs: 100, isDir: false };
    }),
    openFile: vi.fn(async (path: string) => ({ path, len: 10, modifiedMs: 100, route: 'text', language: null, readonly: false })),
    textOpen: vi.fn(async () => ({ len: 10, encoding: { name: 'UTF-8', source: 'heuristic', verified: true }, newline: 'lf', totalLines: 1, indexReady: true })),
    textReadAll: vi.fn(async () => 'hello'), textSave: vi.fn(async () => ({ len: 20, modifiedMs: 200 })),
    textTargetVersion: vi.fn(async (path: string, encoding: string) => ({
      resolvedParent: 'test', parentId: 'root', name: path.split(/[\\/]/).pop(), absent: true,
      len: 0, modifiedMs: 0, contentDigest: '', encoding, bom: '', lineEndings: 'none',
    })),
  };
});

/** 含右轨的编辑器列骨架（008 右轨归属用例）：editorCol > [conflictSlot, editorBody > [viewarea, editorRail]] */
const EDITOR_COLUMN = '<div id="editorCol"><div class="conflict-slot" id="conflictSlot"></div>'
  + '<div class="editor-body" id="editorBody"><div class="view" id="viewarea"></div><div class="editor-rail" id="editorRail"></div></div></div>';

/** 壳层骨架与测试桥就位（与 index.html 同构），但不启动 boot——boot 由用例自己调
 *  （真实入口演练：main.ts 的 main() 自己完成词典准备并调用 boot）。 */
export function mountSkeleton(options: { rail?: boolean } = {}): void {
  vi.clearAllMocks();
  shell.saveDialog.mockReset();
  HTMLElement.prototype.scrollIntoView = vi.fn();
  // 与 index.html 的壳层骨架同构：app.ts 启动期经 el() 直取的元素必须齐备（含冲突条宿主）。
  // rail：改载含右轨的编辑器列；不带参数时骨架与原先逐字相同。
  const ids = ['sidebar', 'sbResize', 'tabbar', 'statusbar', 'menubar', 'toolbar'];
  if (!options.rail) ids.splice(3, 0, 'conflictSlot', 'viewarea');
  document.body.innerHTML = ids.map(id => `<div id="${id}"></div>`).join('') + (options.rail ? EDITOR_COLUMN : '');
  localStorage.setItem('ZiEdit-welcomed-v1', '1');
  (globalThis as { __zieditTest?: unknown }).__zieditTest = shell;
}

export async function startShell(options: { rail?: boolean } = {}) {
  mountSkeleton(options);
  // 行为用例只排空微任务。预载启动后立即触发的异步模块及各测试已替换的原生对话框，
  // 避免文件系统加载跨越用例边界。真实首屏依赖另由静态图守卫覆盖。
  const [{ boot }] = await Promise.all([
    import('../src/shell/app'), import('../src/shell/lifecycle-guard'),
    import('../src/shell/adapters/document-media-adapters'),
    import('../src/compare-view/source'), import('@tauri-apps/plugin-dialog'),
  ]);
  await boot();
  await settle();
}
export async function settle() { for (let i = 0; i < 30; i++) await Promise.resolve(); }
/** 等按需加载的真实模块（PM 内核、代码节点里的编辑器）落地的等待预算：这类等待要跑真实的转译与求值，
 *  新 worker 上单次就用掉 vi.waitFor 1s 缺省预算的一半以上，全量并行再叠加负载就会偶发超时。
 *  只放宽预算、不放宽判据：条件迟迟不成立仍如实失败。 */
export const MODULE_LOAD_WAIT_MS = 5000;
export function tabNames() { return [...document.querySelectorAll('.tab-name')].map(el => el.textContent); }
export function clickText(selector: string, text: string) {
  const el = [...document.querySelectorAll<HTMLElement>(selector)].find(el => el.textContent === text);
  if (!el) throw new Error(`Missing ${selector}: ${text}`);
  el.click();
}
