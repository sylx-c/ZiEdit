import { vi } from 'vitest';

const shell = vi.hoisted(() => ({
  store: null as any, tabLock: null as Set<string> | null, settings: null as any, mode: null as string | null,
  actions: null as any,
  edit: null as any,
  tree: null as any,
  cli: null as any,
  /** 单实例转发里「磁盘上不存在的路径」回调（cli-open-missing 事件）。 */
  cliMissing: null as any,
  confirm: vi.fn(), alert: vi.fn(), flash: vi.fn(), saveDialog: vi.fn(), invoke: vi.fn(async () => null),
  /** 008 右轨归属用例的钩子：deferReady 为真时源码编辑面替身的 onReady 不自动触发，
   *  改由 pendingReady 暂存，由用例决定何时「就绪」；EditViewImpl 可把替身换成另一个实现。默认都不启用。 */
  deferReady: false,
  pendingReady: [] as Array<() => void>,
  EditViewImpl: null as (new (host: unknown, opts: any) => unknown) | null,
  /** 为真时工具栏 / 菜单栏用真实构建器（010 工具栏用例要看真实按钮的次序、禁用态与原因）；缺省为占位控制器。 */
  realToolbar: false,
  realMenubar: false,
  /** 为真时源码编辑面替身像真实编辑器一样带有 `view`（内核已建好）：壳层以它判定「编辑面就绪」
   *  （锚点还原、带行号打开的定位都要等它）。缺省关闭，免得暂存等行为在别的用例里被改变。 */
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
    filePath: string | null; opts: any; dirty = false;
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
    constructor(_host: unknown, opts: any) {
      this.filePath = opts.path; this.opts = opts; shell.edit = this;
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
      if (!this.filePath) { this.opts.onSaveAsNeeded('edited'); return true; }
      const { textSave } = await import('../src/common/ipc');
      const stat = await textSave(this.filePath, 'edited', 'UTF-8');
      this.opts.onSaved(this.filePath, stat, true); return true;
    }
  }
  /** 壳层看到的类：instanceof 以它为准。实例由 shell.EditViewImpl（缺省 DefaultEditView）构造——
   *  替身类的原型链挂到本类之下，所以换成自定义替身后壳层的 instanceof 判定照常成立。 */
  class EditViewShell {
    constructor(host: unknown, opts: any) {
      const Impl = shell.EditViewImpl ?? DefaultEditView;
      if (Object.getPrototypeOf(Impl.prototype) !== EditViewShell.prototype) Object.setPrototypeOf(Impl.prototype, EditViewShell.prototype);
      const instance = new Impl(host, opts);
      shell.edit = instance; // 不论用哪个替身，最近构造的实例都登记在这里
      return instance as EditViewShell;
    }
  }
  Object.setPrototypeOf(DefaultEditView.prototype, EditViewShell.prototype);
  return {
    EDIT_LIMIT: 10 * 1024 * 1024,
    cmScrollSurface: vi.fn(() => ({
      element: document.createElement('div'), snapshot: vi.fn(() => ({ version: 0, top: 0, height: 0, viewport: 0 })),
      capture: vi.fn(() => ({ line: 1, surface: 'source' })), restore: vi.fn(), scrollTo: vi.fn(), overview: vi.fn(() => []),
    })),
    EditView: EditViewShell,
  };
});
vi.mock('../src/file-tree/tree', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/file-tree/tree')>();
  return { ...actual, kindOf: () => 'text', FileTree: class {
    opts: any; constructor(_host: unknown, _roots: unknown, opts: any) { this.opts = opts; shell.tree = this; }
    async mount() {} async render() {} setActive() {} async reveal() {} async refresh() {} destroy() {} setFilter() {}
  } };
});

vi.mock('../src/common/ipc', async importOriginal => {
  const original = await importOriginal<typeof import('../src/common/ipc')>();
  const mocked = Object.fromEntries(Object.entries(original).map(([key, value]) => [key,
    typeof value === 'function' ? vi.fn(async () => null) : value]));
  return { ...mocked,
    settingsLoad: vi.fn(async () => ({})), loadSession: vi.fn(async () => ({ tabs: [], activeIndex: 0 })),
    cliTakePending: vi.fn(async () => []), cliTakeMissing: vi.fn(async () => []),
    onCliOpen: vi.fn(async (cb: unknown) => { shell.cli = cb; return () => {}; }),
    onCliMissing: vi.fn(async (cb: unknown) => { shell.cliMissing = cb; return () => {}; }),
    recentList: vi.fn(async () => []), favoritesList: vi.fn(async () => []),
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
  };
});

/** 含右轨的编辑器列骨架（008 右轨归属用例）：editorCol > [conflictSlot, editorBody > [viewarea, editorRail]] */
const EDITOR_COLUMN = '<div id="editorCol"><div class="conflict-slot" id="conflictSlot"></div>'
  + '<div class="editor-body" id="editorBody"><div class="view" id="viewarea"></div><div class="editor-rail" id="editorRail"></div></div></div>';

export async function startShell(options: { rail?: boolean } = {}) {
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
  const { boot } = await import('../src/shell/app');
  await boot();
  await settle();
}
export async function settle() { for (let i = 0; i < 30; i++) await Promise.resolve(); }
export function tabNames() { return [...document.querySelectorAll('.tab-name')].map(el => el.textContent); }
export function clickText(selector: string, text: string) {
  const el = [...document.querySelectorAll<HTMLElement>(selector)].find(el => el.textContent === text);
  if (!el) throw new Error(`Missing ${selector}: ${text}`);
  el.click();
}
