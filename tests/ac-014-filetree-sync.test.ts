// @vitest-environment jsdom
// 文件树可靠性与目录变更实时同步：幽灵过滤词、共享加载、五类可见空态、
// 定向增量刷新、自动跟随单层定位、监听集合声明与两页签换向。
import { required } from './required';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { t } from '../src/common/i18n';
import { FileTree } from '../src/file-tree/tree';
import { createSidebarHost, type SidebarHostCtx } from '../src/shell/sidebar-host';

const ipc = vi.hoisted(() => ({
  listDir: vi.fn(),
  contentBinary: vi.fn(),
  fileStat: vi.fn(),
  watchDirs: vi.fn(),
  settingsSave: vi.fn(),
  favoritesGroupAdd: vi.fn(),
  favoritesGroupRemove: vi.fn(),
  favoritesList: vi.fn(),
  favoritesMove: vi.fn(),
  favoritesToggle: vi.fn(),
  recentClear: vi.fn(),
  recentList: vi.fn(),
  recentRemove: vi.fn(),
}));

vi.mock('../src/common/ipc', () => ({
  listDir: ipc.listDir,
  contentBinary: ipc.contentBinary,
  fileStat: ipc.fileStat,
  watchDirs: ipc.watchDirs,
  settingsSave: ipc.settingsSave,
  favoritesGroupAdd: ipc.favoritesGroupAdd,
  favoritesGroupRemove: ipc.favoritesGroupRemove,
  favoritesList: ipc.favoritesList,
  favoritesMove: ipc.favoritesMove,
  favoritesToggle: ipc.favoritesToggle,
  recentClear: ipc.recentClear,
  recentList: ipc.recentList,
  recentRemove: ipc.recentRemove,
}));

interface Entry {
  name: string;
  isDir: boolean;
  len: number;
  route: 'text';
  language: string | null;
  binary: boolean;
}

const entry = (name: string, isDir = false, binary = false): Entry => ({
  name, isDir, len: 1, route: 'text', language: null, binary,
});

const settle = async (): Promise<void> => {
  for (let index = 0; index < 12; index++) await Promise.resolve();
};

let disposers: Array<() => void> = [];

type HostOverrides = Partial<Pick<SidebarHostCtx['state'], 'activeTab' | 'localRoot'>
  & Pick<SidebarHostCtx['chrome'], 'upRootMode' | 'upTreeRoot'>>;
function makeHost(overrides: HostOverrides = {}): {
  host: ReturnType<typeof createSidebarHost>; ctx: SidebarHostCtx; sidebarEl: HTMLElement;
} {
  const sidebarEl = document.createElement('div');
  sidebarEl.className = 'sidebar';
  document.body.appendChild(sidebarEl);
  const resize = document.createElement('div');
  resize.id = 'sbResize';
  document.body.appendChild(resize);
  const ctx = {
    OUTLINE_LANGS: new Set<string>(),
    ensurePanels: async () => ({}),
    reg: { run: vi.fn() },
    docs: { currentEncoding: async () => 'UTF-8', openPath: vi.fn(async () => undefined) },
    state: {
      activeTab: overrides.activeTab ?? (() => null),
      currentMarkdown: undefined,
      currentView: null,
      explicitRoot: false,
      localRoot: overrides.localRoot ?? null,
      modeOf: () => 'view',
      settings: { fileTreeShowAll: false },
      saveSettings: vi.fn(),
      store: { tabs: [] },
    },
    chrome: {
      menu: () => document.createElement('div'),
      recentMenuCache: [],
      registerRecentActions: () => {},
      sidebarCtl: undefined,
      sidebarEl,
      sidebarVisible: true,
      tree: null,
      treeBlankMenu: () => {},
      treeDirMenu: () => {},
      treeMenu: () => {},
      promptCreate: () => {},
      upRootMode: overrides.upRootMode ?? (() => 'none'),
      upTreeRoot: overrides.upTreeRoot ?? (() => {}),
    },
  } as unknown as SidebarHostCtx;
  const host = createSidebarHost(ctx);
  host.mountSidebar();
  disposers.push(() => host.dispose());
  return { host, ctx, sidebarEl };
}

function rowNamed(host: HTMLElement, name: string): HTMLElement | null {
  return [...host.querySelectorAll<HTMLElement>('.tr')].find(row => row.title.endsWith(name)) ?? null;
}

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  HTMLElement.prototype.scrollIntoView = vi.fn();
  ipc.listDir.mockResolvedValue([]);
  ipc.contentBinary.mockResolvedValue([]);
  ipc.fileStat.mockResolvedValue({ len: 0, modifiedMs: 0, isDir: false, readonly: false });
  ipc.watchDirs.mockResolvedValue([]);
  ipc.settingsSave.mockResolvedValue(undefined);
  document.body.innerHTML = '';
});

afterEach(() => {
  for (const dispose of disposers) dispose();
  disposers = [];
  document.body.innerHTML = '';
});

describe('文件树：幽灵过滤词与路径直达', () => {
  it('切根清空旧过滤词并把新根正常展示', async () => {
    ipc.listDir.mockImplementation(async (path: string) =>
      path === 'E:\\desk' ? [entry('a.txt')] : path === 'E:\\other' ? [entry('b.txt')] : []);
    const host = document.createElement('div');
    document.body.appendChild(host);
    const tree = new FileTree(host, [{ label: 'desk', path: 'E:\\desk' }], { onOpenFile: () => {} }, { expandRoots: true });
    await tree.render();
    const input = required(host.querySelector('input'));
    input.value = 'zzz';
    input.dispatchEvent(new Event('input'));
    expect(host.querySelector('.tr-empty')?.textContent).toContain(t('tree.filterNone'));

    await tree.refresh([{ label: 'other', path: 'E:\\other' }], { expandRoots: true });
    expect((host.querySelector('input') as HTMLInputElement).value).toBe('');
    expect([...host.querySelectorAll('.tr-name')].map(node => node.textContent)).toContain('b.txt');
    expect(host.querySelector('.tr-empty')).toBeNull();
  });

  it('同根刷新保留过滤词并回填输入框', async () => {
    ipc.listDir.mockResolvedValue([entry('alpha.txt'), entry('beta.txt')]);
    const host = document.createElement('div');
    document.body.appendChild(host);
    const tree = new FileTree(host, [{ label: 'ws', path: 'E:\\ws' }], { onOpenFile: () => {} }, { expandRoots: true });
    await tree.render();
    const input = required(host.querySelector('input'));
    input.value = 'alpha';
    input.dispatchEvent(new Event('input'));
    await tree.refresh([{ label: 'ws', path: 'E:\\ws' }], { expandRoots: true });
    expect((host.querySelector('input') as HTMLInputElement).value).toBe('alpha');
    expect(rowNamed(host, 'alpha.txt')?.style.display).toBe('');
    expect(rowNamed(host, 'beta.txt')?.style.display).toBe('none');
  });

  it('路径框回车打开成功后清除过滤词，无效路径给出明确提示', async () => {
    ipc.listDir.mockResolvedValue([entry('a.txt')]);
    const host = document.createElement('div');
    document.body.appendChild(host);
    const onOpenPath = vi.fn();
    const onNotify = vi.fn();
    const tree = new FileTree(host, [{ label: 'desk', path: 'E:\\desk' }], { onOpenFile: () => {}, onOpenPath, onNotify });
    await tree.render();
    const input = required(host.querySelector('input'));
    input.value = 'E:\\desk\\a.txt';
    input.dispatchEvent(new Event('input'));
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    await settle();
    expect(onOpenPath).toHaveBeenCalledWith('E:\\desk\\a.txt', false);
    expect((host.querySelector('input') as HTMLInputElement).value).toBe('');

    ipc.fileStat.mockRejectedValueOnce(new Error('NOT_FOUND'));
    input.value = 'E:\\desk\\missing.txt';
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    await settle();
    expect(onNotify).toHaveBeenCalledWith(expect.stringContaining('E:\\desk\\missing.txt'));
  });
});

describe('文件树：可见空态', () => {
  it('无目录时不显示空态卡片与打开文件夹按钮', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const onOpenFolder = vi.fn();
    const tree = new FileTree(host, [], { onOpenFile: () => {}, onOpenFolder });
    await tree.render();
    expect(host.querySelector('.tr-empty')).toBeNull();
    expect(host.querySelector('.tr-empty-btn')).toBeNull();
    expect(onOpenFolder).not.toHaveBeenCalled();
  });

  it('空目录只给原因文字，不放假按钮', async () => {
    ipc.listDir.mockResolvedValue([]);
    const host = document.createElement('div');
    document.body.appendChild(host);
    const tree = new FileTree(host, [{ label: 'empty', path: 'E:\\empty' }], { onOpenFile: () => {} });
    await tree.render();
    const card = required(host.querySelector('.tr-empty'));
    expect(card.getAttribute('data-reason')).toBe('empty-dir');
    expect(card.textContent).toContain(t('tree.emptyDir'));
    expect(card.querySelector('.tr-empty-btn')).toBeNull();
  });

  it('全部被二进制规则隐藏时展示原因并可一键显示全部文件', async () => {
    ipc.listDir.mockResolvedValue([entry('shortcut.lnk', false, true), entry('tool.exe', false, true)]);
    const host = document.createElement('div');
    document.body.appendChild(host);
    const onShowAllChange = vi.fn();
    const tree = new FileTree(host, [{ label: 'bin', path: 'E:\\binonly' }], { onOpenFile: () => {}, onShowAllChange });
    await tree.render();
    const card = required(host.querySelector('.tr-empty'));
    expect(card.getAttribute('data-reason')).toBe('all-binary');
    expect(card.textContent).toContain(t('tree.allBinary'));
    (card.querySelector('.tr-empty-btn') as HTMLButtonElement).click();
    await settle();
    expect(onShowAllChange).toHaveBeenCalledWith(true);
    expect([...host.querySelectorAll('.tr-name')].map(node => node.textContent)).toContain('shortcut.lnk');
    expect(host.querySelector('.tr-empty')).toBeNull();
  });

  it('过滤零命中时提示并可一键清除过滤', async () => {
    ipc.listDir.mockResolvedValue([entry('a.txt'), entry('b.txt')]);
    const host = document.createElement('div');
    document.body.appendChild(host);
    const tree = new FileTree(host, [{ label: 'ws', path: 'E:\\ws' }], { onOpenFile: () => {} });
    await tree.render();
    const input = required(host.querySelector('input'));
    input.value = 'zzz';
    input.dispatchEvent(new Event('input'));
    const card = required(host.querySelector('.tr-empty'));
    expect(card.getAttribute('data-reason')).toBe('filter-no-match');
    expect(card.textContent).toContain(t('tree.filterNone'));
    (card.querySelector('.tr-empty-btn') as HTMLButtonElement).click();
    expect((host.querySelector('input') as HTMLInputElement).value).toBe('');
    expect(rowNamed(host, 'a.txt')?.style.display).toBe('');
    expect(host.querySelector('.tr-empty')).toBeNull();
  });

  it('访问受限/路径失效时展示原因并可重试', async () => {
    ipc.listDir.mockRejectedValueOnce(new Error('ACCESS_DENIED')).mockResolvedValue([entry('a.txt')]);
    const host = document.createElement('div');
    document.body.appendChild(host);
    const tree = new FileTree(host, [{ label: 'locked', path: 'E:\\locked' }], { onOpenFile: () => {} });
    await tree.render();
    const card = required(host.querySelector('.tr-empty'));
    expect(card.getAttribute('data-reason')).toBe('access-denied');
    expect(card.textContent).toContain(t('tree.accessDenied'));
    (card.querySelector('.tr-empty-btn') as HTMLButtonElement).click();
    await settle();
    expect(rowNamed(host, 'a.txt')).not.toBeNull();
  });
});

describe('文件树：并发重建与定向增量刷新', () => {
  it('并发 render/refresh 共享目录加载，保留展开态且不留下空子容器', async () => {
    const gate = Promise.withResolvers<Entry[]>();
    ipc.listDir.mockReturnValue(gate.promise);
    const host = document.createElement('div');
    document.body.appendChild(host);
    const tree = new FileTree(host, [{ label: 'ws', path: 'E:\\ws' }], { onOpenFile: () => {} }, { expandRoots: false });
    await tree.render();
    (host.querySelector('.tr-group > .tr') as HTMLElement).click();
    const first = tree.render();
    const second = tree.refresh([{ label: 'ws', path: 'E:\\ws' }], { expandRoots: false });
    gate.resolve([entry('a.txt'), entry('sub', true)]);
    await Promise.all([first, second]);
    await settle();
    const group = required(host.querySelector('.tr-group'));
    expect(group.classList.contains('collapsed')).toBe(false);
    const children = required(group.querySelector('.tr-children'));
    expect(children.childElementCount).toBeGreaterThan(0);
    expect(rowNamed(host, 'a.txt')).not.toBeNull();
  });

  it('refreshDirs 刷新根时用缓存补回已展开子目录，不丢内容与高亮', async () => {
    ipc.listDir.mockImplementation(async (path: string) => {
      if (path === 'E:\\ws') return [entry('a.txt'), entry('sub', true), entry('other', true)];
      if (path === 'E:\\ws\\sub') return [entry('s1.txt')];
      if (path === 'E:\\ws\\other') return [entry('o1.txt')];
      return [];
    });
    const host = document.createElement('div');
    document.body.appendChild(host);
    const tree = new FileTree(host, [{ label: 'ws', path: 'E:\\ws' }], { onOpenFile: () => {} }, { expandRoots: true });
    await tree.render();
    (rowNamed(host, 'sub') as HTMLElement).click();
    await settle();
    (rowNamed(host, 'other') as HTMLElement).click();
    await settle();
    tree.setActive('E:\\ws\\sub\\s1.txt', { reveal: true });
    const subCalls = ipc.listDir.mock.calls.filter(call => call[0] === 'E:\\ws\\sub').length;
    const otherCalls = ipc.listDir.mock.calls.filter(call => call[0] === 'E:\\ws\\other').length;

    await tree.refreshDirs(['E:\\ws']);
    expect(ipc.listDir.mock.calls.filter(call => call[0] === 'E:\\ws\\sub').length).toBe(subCalls);
    expect(ipc.listDir.mock.calls.filter(call => call[0] === 'E:\\ws\\other').length).toBe(otherCalls);
    expect(rowNamed(host, 's1.txt')).not.toBeNull();
    expect(rowNamed(host, 'o1.txt')).not.toBeNull();
    expect(rowNamed(host, 's1.txt')?.classList.contains('active')).toBe(true);
  });

  it('refreshDirs 只重读目标目录，保留其它目录与活动高亮', async () => {
    ipc.listDir.mockImplementation(async (path: string) => {
      if (path === 'E:\\ws') return [entry('a.txt'), entry('sub', true), entry('other', true)];
      if (path === 'E:\\ws\\sub') return [entry('s1.txt')];
      if (path === 'E:\\ws\\other') return [entry('o1.txt')];
      return [];
    });
    const host = document.createElement('div');
    document.body.appendChild(host);
    const tree = new FileTree(host, [{ label: 'ws', path: 'E:\\ws' }], { onOpenFile: () => {} }, { expandRoots: true });
    await tree.render();
    (rowNamed(host, 'sub') as HTMLElement).click();
    await settle();
    (rowNamed(host, 'other') as HTMLElement).click();
    await settle();
    tree.setActive('E:\\ws\\sub\\s1.txt', { reveal: true });
    const subCalls = ipc.listDir.mock.calls.filter(call => call[0] === 'E:\\ws\\sub').length;
    const otherCalls = ipc.listDir.mock.calls.filter(call => call[0] === 'E:\\ws\\other').length;

    await tree.refreshDirs(['E:\\ws\\sub']);
    expect(ipc.listDir.mock.calls.filter(call => call[0] === 'E:\\ws\\sub').length).toBe(subCalls + 1);
    expect(ipc.listDir.mock.calls.filter(call => call[0] === 'E:\\ws\\other').length).toBe(otherCalls);
    expect(rowNamed(host, 'o1.txt')).not.toBeNull();
    expect(rowNamed(host, 's1.txt')?.classList.contains('active')).toBe(true);
  });

  it('慢目录连续两次变更：排队的后一次读到最新快照，旧列表不落树', async () => {
    const subLists: Array<(value: Entry[]) => void> = [];
    ipc.listDir.mockImplementation((path: string) => {
      if (path === 'E:\\ws') return Promise.resolve([entry('sub', true)]);
      if (path === 'E:\\ws\\sub') {
        const { promise, resolve } = Promise.withResolvers<Entry[]>();
        subLists.push(resolve);
        return promise;
      }
      return Promise.resolve([]);
    });
    const host = document.createElement('div');
    document.body.appendChild(host);
    const tree = new FileTree(host, [{ label: 'ws', path: 'E:\\ws' }], { onOpenFile: () => {} }, { expandRoots: true });
    await tree.render();
    (rowNamed(host, 'sub') as HTMLElement).click();
    await settle();
    subLists[0]([entry('a.txt')]);
    await settle();
    expect(rowNamed(host, 'a.txt')).not.toBeNull();

    const first = tree.refreshDirs(['E:\\ws\\sub']);
    const second = tree.refreshDirs(['E:\\ws\\sub']);
    await settle();
    subLists[1]([entry('a.txt')]); // 先到的旧快照
    await first;
    await settle();
    expect(subLists).toHaveLength(3); // 排队的后一次刷新已开始读取
    subLists[2]([entry('a.txt'), entry('b.txt')]);
    await second;
    await settle();
    expect(rowNamed(host, 'b.txt')).not.toBeNull();
    expect([...host.querySelectorAll('.tr-name')].filter(node => node.textContent === 'a.txt')).toHaveLength(1);
  });

  it('定位等待期间活动文件已切换：迟到的 reveal 不回写旧文件高亮', async () => {
    const gate = Promise.withResolvers<Entry[]>();
    ipc.listDir.mockImplementation((path: string) => (path === 'E:\\ws' ? gate.promise : Promise.resolve([])));
    const host = document.createElement('div');
    document.body.appendChild(host);
    const tree = new FileTree(host, [{ label: 'ws', path: 'E:\\ws' }], { onOpenFile: () => {} }, { expandRoots: false });
    await tree.render();
    tree.setActive('E:\\ws\\a.txt', { reveal: true });
    await settle();
    tree.setActive('E:\\ws\\b.txt', { reveal: true });
    gate.resolve([entry('a.txt'), entry('b.txt')]);
    await settle();
    expect(rowNamed(host, 'a.txt')).not.toBeNull();
    expect(host.querySelectorAll('.tr.active')).toHaveLength(0);
  });

  it('并发展开同一目录：内容嗅探等待后不重复追加子行', async () => {
    const sniff = Promise.withResolvers<boolean[]>();
    ipc.contentBinary.mockReturnValue(sniff.promise);
    ipc.listDir.mockImplementation(async (path: string) =>
      path === 'E:\\ws' ? [entry('sub', true)] : path === 'E:\\ws\\sub' ? [entry('README')] : []);
    const host = document.createElement('div');
    document.body.appendChild(host);
    const tree = new FileTree(host, [{ label: 'ws', path: 'E:\\ws' }], { onOpenFile: () => {} }, { expandRoots: true });
    await tree.render();
    const first = tree.reveal('E:\\ws\\sub\\README');
    const second = tree.reveal('E:\\ws\\sub\\README');
    await settle();
    sniff.resolve([false]);
    await Promise.all([first, second]);
    await settle();
    expect([...host.querySelectorAll('.tr-name')].filter(node => node.textContent === 'README')).toHaveLength(1);
  });
});

describe('侧栏宿主：自动跟随、监听集合与目录事件路由', () => {
  it('目录默认收起：打开本地文件不自动展开根，手动点开才列目录并高亮当前文件，二进制条目不出树', async () => {
    ipc.listDir.mockImplementation(async (path: string) =>
      path === 'E:\\Users\\me\\Desktop'
        ? [entry('note.md'), entry('shortcut.lnk', false, true), entry('pics', true)]
        : []);
    const { host, ctx, sidebarEl } = makeHost({
      activeTab: (() => ({ path: 'E:\\Users\\me\\Desktop\\note.md' })) as SidebarHostCtx['state']['activeTab'],
      localRoot: 'E:\\Users\\me\\Desktop',
    });
    await host.rebuildTree();
    await settle();
    expect(ctx.chrome.tree).not.toBeNull();
    expect(sidebarEl.querySelector('.tr-group')?.classList.contains('collapsed')).toBe(true);
    expect(ipc.listDir).not.toHaveBeenCalled();

    // 手动点开根：列出目录并高亮当前文件
    (sidebarEl.querySelector('.tr-group > .tr') as HTMLElement).click();
    await settle();
    expect(sidebarEl.querySelector('.tr-group')?.classList.contains('collapsed')).toBe(false);
    expect(rowNamed(sidebarEl, 'note.md')?.classList.contains('active')).toBe(true);
    expect([...sidebarEl.querySelectorAll('.tr-name')].map(node => node.textContent)).not.toContain('shortcut.lnk');
    expect(sidebarEl.querySelector('.tr-empty')).toBeNull();

    // 用户手动收起根后，再记录同目录的活动文件（切标签、切形态）不会被重新展开
    (sidebarEl.querySelector('.tr-group > .tr') as HTMLElement).click();
    await settle();
    expect(sidebarEl.querySelector('.tr-group')?.classList.contains('collapsed')).toBe(true);
    required(ctx.chrome.tree).setActive('E:\\Users\\me\\Desktop\\note.md');
    await settle();
    expect(sidebarEl.querySelector('.tr-group')?.classList.contains('collapsed')).toBe(true);
  });

  it('根与已展开目录声明监听集合，侧栏隐藏时传空释放', async () => {
    ipc.listDir.mockImplementation(async (path: string) =>
      path === 'E:\\ws' ? [entry('a.txt'), entry('sub', true)] : path === 'E:\\ws\\sub' ? [entry('s.txt')] : []);
    const { host, ctx, sidebarEl } = makeHost();
    ctx.state.localRoot = 'E:\\ws';
    await host.rebuildTree();
    await settle();
    expect(ipc.watchDirs).toHaveBeenLastCalledWith(['E:\\ws']);

    (sidebarEl.querySelector('.tr-group > .tr') as HTMLElement).click();
    await settle();
    (rowNamed(sidebarEl, 'sub') as HTMLElement).click();
    await settle();
    expect(ipc.watchDirs).toHaveBeenLastCalledWith(['E:\\ws', 'E:\\ws\\sub']);

    ctx.chrome.sidebarVisible = false;
    sidebarEl.style.display = 'none';
    await settle();
    expect(ipc.watchDirs).toHaveBeenLastCalledWith([]);
  });

  it('侧栏重建后旧树的迟到展开回调不改写监听集合', async () => {
    const oldGate = Promise.withResolvers<Entry[]>();
    ipc.listDir.mockImplementation((path: string) => {
      if (path === 'E:\\old') return oldGate.promise;
      if (path === 'E:\\new') return Promise.resolve([entry('n.txt')]);
      return Promise.resolve([]);
    });
    const { host, ctx } = makeHost();
    ctx.state.localRoot = 'E:\\old';
    ctx.state.explicitRoot = true;
    const previous = host.rebuildTree();
    await settle();
    host.mountSidebar();
    ctx.state.localRoot = 'E:\\new';
    await host.rebuildTree();
    await settle();
    expect(ipc.watchDirs).toHaveBeenLastCalledWith(['E:\\new']);

    const before = ipc.watchDirs.mock.calls.length;
    oldGate.resolve([entry('old.txt')]);
    await previous;
    await settle();
    expect(ipc.watchDirs.mock.calls.length).toBe(before);
    expect(ipc.watchDirs).toHaveBeenLastCalledWith(['E:\\new']);
  });

  it('并发 rebuildTree 保持根展开与子行，不留下空子容器', async () => {
    ipc.listDir.mockImplementation(async (path: string) =>
      path === 'E:\\ws' ? [entry('a.txt'), entry('sub', true)] : []);
    const { host, ctx, sidebarEl } = makeHost();
    ctx.state.localRoot = 'E:\\ws';
    await host.rebuildTree();
    (sidebarEl.querySelector('.tr-group > .tr') as HTMLElement).click();
    await settle();
    await Promise.all([host.rebuildTree(), host.rebuildTree()]);
    await settle();
    const group = required(sidebarEl.querySelector('.tr-group'));
    expect(group.classList.contains('collapsed')).toBe(false);
    expect(group.querySelector('.tr-children')?.childElementCount).toBeGreaterThan(0);
    expect(rowNamed(sidebarEl, 'a.txt')).not.toBeNull();
  });

  it('监听集合上限 16，根目录始终排在最前', async () => {
    const dirs = Array.from({ length: 20 }, (_, index) => `d${index}`);
    ipc.listDir.mockImplementation(async (path: string) =>
      path === 'E:\\many' ? dirs.map(name => entry(name, true)) : []);
    const { host, ctx, sidebarEl } = makeHost();
    ctx.state.localRoot = 'E:\\many';
    await host.rebuildTree();
    (sidebarEl.querySelector('.tr-group > .tr') as HTMLElement).click();
    await settle();
    for (const name of dirs) {
      (rowNamed(sidebarEl, name) as HTMLElement).click();
      await settle();
    }
    const last = ipc.watchDirs.mock.calls.at(-1)?.[0] as string[];
    expect(last).toHaveLength(16);
    expect(last[0]).toBe('E:\\many');
  });

  it('目录变更事件载荷路由到定向刷新，焦点兜底只刷新当前根', async () => {
    ipc.listDir.mockImplementation(async (path: string) =>
      path === 'E:\\ws' ? [entry('a.txt'), entry('sub', true)] : path === 'E:\\ws\\sub' ? [entry('s.txt')] : []);
    const { host, ctx, sidebarEl } = makeHost();
    ctx.state.localRoot = 'E:\\ws';
    await host.rebuildTree();
    (sidebarEl.querySelector('.tr-group > .tr') as HTMLElement).click();
    await settle();
    (rowNamed(sidebarEl, 'sub') as HTMLElement).click();
    await settle();
    const refresh = vi.spyOn(required(ctx.chrome.tree), 'refreshDirs');
    host.refreshDirs(['E:\\ws\\sub']);
    expect(refresh).toHaveBeenCalledWith(['E:\\ws\\sub']);
    refresh.mockClear();
    host.refreshOnFocus();
    expect(refresh).toHaveBeenCalledWith(['E:\\ws']);
  });
});

describe('侧栏页签', () => {
  it('一次只露两个页签：默认 文件/大纲，点 ⇄ 换到 最近/收藏，再点换回；页签为可聚焦按钮', () => {
    const { sidebarEl } = makeHost();
    const tabs = [...sidebarEl.querySelectorAll<HTMLButtonElement>('.sidebar-tab')];
    expect(tabs.map(tab => tab.textContent)).toEqual([
      t('sidebar.files'), t('sidebar.outline'), t('sidebar.recent'), t('sidebar.favorites'),
    ]);
    const swap = sidebarEl.querySelector<HTMLButtonElement>('.sidebar-swap');
    expect(swap, '两套页签之间应有 ⇄ 换向按钮').not.toBeNull();
    const visibleTabs = (): Array<HTMLButtonElement> =>
      tabs.filter(tab => tab.style.display !== 'none');
    expect(visibleTabs().map(tab => tab.textContent)).toEqual([t('sidebar.files'), t('sidebar.outline')]);
    expect(tabs.every(tab => tab.tagName === 'BUTTON')).toBe(true);

    required(swap).click();
    expect(visibleTabs().map(tab => tab.textContent)).toEqual([t('sidebar.recent'), t('sidebar.favorites')]);
    expect(tabs[2].classList.contains('active')).toBe(true);

    required(swap).click();
    expect(visibleTabs().map(tab => tab.textContent)).toEqual([t('sidebar.files'), t('sidebar.outline')]);
    expect(tabs[0].classList.contains('active')).toBe(true);
  });

  it('头部 ↑ 的文案随动作切换，点击交给壳层的 upTreeRoot', async () => {
    const upTreeRoot = vi.fn();
    const { host, sidebarEl } = makeHost({ upRootMode: () => 'close', upTreeRoot });
    await host.rebuildTree();
    const up = required(sidebarEl.querySelector<HTMLButtonElement>('.pa-up'));
    expect(up.style.display).toBe('');
    expect(up.title).toBe(t('sidebar.closeRoot'));
    up.click();
    expect(upTreeRoot).toHaveBeenCalledTimes(1);

    const second = makeHost({ upRootMode: () => 'up' });
    await second.host.rebuildTree();
    expect(required(second.sidebarEl.querySelector<HTMLButtonElement>('.pa-up')).title).toBe(t('sidebar.upRoot'));
  });
});
