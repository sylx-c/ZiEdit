// @vitest-environment jsdom
// US1 T019：PM 阅读面的位置锚与大纲接线（contracts/markdown-editor.md §3「视口按语义锚合理延续」）。
// 纯换算（标题桥几何、标题行号对齐）由 common/prose-anchor.test.ts 与 pm/navigation.test.ts 锁；
// 本文件锁壳层接线：何时捕获、何时还原、大纲取自同一份 PM 文档。
import { required } from './required';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type KernelDouble = { mode: string; dirty: boolean; editable: boolean; getMarkdown(): string; destroy(): void; setMode(mode: string): void; setReadOnly(value: boolean): void };
type NavigationOptions = { mode: string; onDocumentChange(kernel: KernelDouble | null): void };
type NavigationSurface = {
  path: string; onScroll?: () => void; scrollToSourceLine(): void; scrollToHeading(): boolean; destroy(): void;
};

const pm = vi.hoisted(() => ({
  kernelOptions: null as null | NavigationOptions,
  kernel: null as null | KernelDouble,
  heads: [] as Array<{ level: number; text: string; id: string; position: number }>,
  anchorLine: undefined as number | undefined,
  currentHeading: -1,
  surfaces: [] as Array<NavigationSurface>,
}));

vi.mock('../src/markdown-view/pm/view', () => ({
  createMarkdownKernel: vi.fn((options: NavigationOptions) => {
    const kernel = { dirty: false, mode: options.mode, revision: 0, editable: options.mode === 'wysiwyg',
      getMarkdown: () => '# 标题\n\n正文', destroy: vi.fn(), setMode: vi.fn(), setReadOnly: vi.fn(),
      /** 空文档替身：壳层挂载后扫描远程图片提示时访问 kernel.state.doc */
      state: { doc: { descendants() {} } } };
    pm.kernel = kernel;
    pm.kernelOptions = options;
    return kernel;
  }),
  MarkdownSurface: class {
    onScroll?: () => void;
    /** 与真实签名同序：(host, path, kernel, onRequestReplace?) */
    constructor(_host: unknown, public path: string, public kernel: unknown) {
      pm.surfaces.push(this);
    }
    get isDirty() { return (this.kernel as { dirty: boolean }).dirty; }
    get isReadOnly() { return !(this.kernel as { editable: boolean }).editable; }
    get needle() { return ''; }
    getContent() { return '# 标题\n\n正文'; }
    headings() { return pm.heads; }
    sourceAnchorLine() { return pm.anchorLine; }
    scrollToSourceLine = vi.fn();
    currentHeadingIndex() { return pm.currentHeading; }
    scrollToHeading = vi.fn(() => true);
    setMode = vi.fn(); setReadOnly = vi.fn(); openFindBar = vi.fn(); findStep = vi.fn(); destroy = vi.fn();
  },
}));

import { shell, startShell, settle } from './shell-behavior-harness';
import { openFile, settingsLoad } from '../src/common/ipc';

/** 本文件的场景从 Markdown 源码面出发：已有 Markdown 文件出厂默认进渲染预览，
 *  这里按用户可选的偏好把默认形态设为源码（迁移标记一并给出，启动迁移不会改动它）。 */
const SOURCE_MODE_SETTINGS = { mdDefaultMode: 'source', mdDefaultModeMigrated: true } as never;

const doc = 'C:\\doc.md';
const other = 'C:\\other.txt';
const surface = (): NavigationSurface => required(pm.surfaces.at(-1));
const outlineNames = (): string[] => [...document.querySelectorAll('.sym-item .sym-name')].map(el => el.textContent ?? '');

afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); });
beforeEach(() => {
  pm.surfaces.length = 0;
  pm.heads = [];
  pm.anchorLine = undefined;
  pm.currentHeading = -1;
});

async function startMarkdown() {
  vi.useFakeTimers();
  vi.mocked(settingsLoad).mockResolvedValue(SOURCE_MODE_SETTINGS);
  await startShell();
  vi.mocked(openFile).mockImplementation(async path => ({
    path, len: 10, modifiedMs: 100, route: 'text', language: path.endsWith('.md') ? 'Markdown' : null, readonly: false, binary: false,
  }));
  shell.cli([doc]);
  await settle();
}

async function enterPreview(mode: 'view.mdPreview' | 'view.mdWysiwyg' = 'view.mdPreview') {
  shell.actions.run(mode);
  await settle();
  return surface();
}

describe('PM 阅读面大纲', () => {
  it('渲染预览与即时渲染的大纲取自同一份 PM 文档（不另读磁盘），不显示行号，点击滚到对应标题', async () => {
    pm.heads = [
      { level: 1, text: '安装', id: 'a', position: 1 },
      { level: 2, text: 'Windows', id: 'b', position: 20 },
      { level: 1, text: '使用', id: 'c', position: 40 },
    ];
    await startMarkdown();
    const first = await enterPreview();
    shell.actions.run('view.outline');
    await settle();
    expect(outlineNames()).toEqual(['安装', 'Windows', '使用']);
    expect([...document.querySelectorAll<HTMLElement>('.sym-item')].map(el => el.style.paddingLeft)).toEqual(['8px', '20px', '8px']);
    expect(document.querySelector('.sym-item .sym-ln')).toBeNull(); // Markdown 大纲不显示行号
    const rows = [...document.querySelectorAll<HTMLElement>('.sym-item')];
    rows[1].click();
    expect(first.scrollToHeading).toHaveBeenCalledExactlyOnceWith(1);
    // 即时渲染：同一实例原地切换，大纲仍来自同一份文档
    shell.actions.run('view.mdWysiwyg');
    await settle();
    expect(surface()).toBe(first);
    expect(outlineNames()).toEqual(['安装', 'Windows', '使用']);
  });

  it('文档变更后大纲节流重绘：标题增删即时反映；仅移动光标不触发', async () => {
    await startMarkdown();
    await enterPreview();
    shell.actions.run('view.outline');
    await settle();
    expect(outlineNames()).toEqual([]);
    pm.heads = [{ level: 1, text: '新标题', id: 'n', position: 1 }];
    required(pm.kernelOptions).onDocumentChange(pm.kernel);
    await settle();
    expect(outlineNames()).toEqual([]); // 节流窗口内未重绘
    await vi.advanceTimersByTimeAsync(350);
    await settle();
    expect(outlineNames()).toEqual(['新标题']);
  });

  it('滚动时大纲当前项 = 视口顶之前最近的标题', async () => {
    pm.heads = [
      { level: 1, text: '一', id: 'a', position: 1 },
      { level: 1, text: '二', id: 'b', position: 9 },
    ];
    await startMarkdown();
    const view = await enterPreview();
    shell.actions.run('view.outline');
    await settle();
    expect(document.querySelector('.sym-item.cur')).toBeNull(); // 首个标题之前
    pm.currentHeading = 1;
    required(view.onScroll)();
    // 帧分发者一帧内写状态栏 / 大纲 / 右轨（010 US5）：同一帧的落定入口
    await vi.advanceTimersByTimeAsync(20);
    await settle();
    expect(document.querySelector('.sym-item.cur .sym-name')?.textContent).toBe('二');
  });
});

describe('跨模式位置延续（标题桥）', () => {
  it('离开 PM 面时把阅读位置换算成源码行锚，切回源码后定位到该行', async () => {
    pm.anchorLine = 42.4;
    await startMarkdown();
    await enterPreview();
    shell.actions.run('view.mdSource');
    await settle();
    expect(shell.getMode()).toBe('edit');
    // 锚点在源码编辑面构造时交给它首帧落位（取整到行；目标行对齐视口顶），不再等挂载完成后的定时器
    expect(shell.edit.opts.initialLine).toBe(42);
  });

  it('源码切到渲染预览：按源码行锚（标题桥）还原阅读位置', async () => {
    await startMarkdown();
    shell.edit.opts.onStatus({ dirty: false, line: 7, col: 1 });
    const view = await enterPreview();
    // 渲染面挂上的同一次任务里就滚到锚点行（小数部分是块内偏移，原样交给面），不等定时器
    expect(view.scrollToSourceLine).toHaveBeenCalledTimes(1);
    expect(view.scrollToSourceLine).toHaveBeenCalledWith(7);
  });

  it('切到别的标签再切回：PM 面按离开时的位置重新落位', async () => {
    pm.anchorLine = 30;
    await startMarkdown();
    const first = await enterPreview();
    shell.cli([other]);
    await settle();
    expect(first.destroy).toHaveBeenCalled();
    shell.store.activate(0);
    await settle();
    const again = surface();
    expect(again).not.toBe(first);
    // 切回标签：面挂上的同一次任务里落位
    expect(again.scrollToSourceLine).toHaveBeenCalledTimes(1);
    expect(again.scrollToSourceLine).toHaveBeenCalledWith(30);
  });

  it('带行号打开、面一挂上就是渲染预览：按 content 折算定位到源码行（目标块贴近视口顶），不走锚点还原那条折算', async () => {
    vi.useFakeTimers();
    await startShell();
    vi.mocked(openFile).mockImplementation(async path => ({
      path, len: 10, modifiedMs: 100, route: 'text', language: path.endsWith('.md') ? 'Markdown' : null, readonly: false, binary: false,
    }));
    shell.setSettings({ ...shell.getSettings(), mdDefaultMode: 'preview' });
    shell.cli([`${doc}:30`]);
    await settle();
    await vi.advanceTimersByTimeAsync(100); // 定位挂在挂载完成后的下一帧
    await settle();
    const view = surface();
    expect(view.path).toBe(doc);
    expect(view.scrollToSourceLine).toHaveBeenCalledWith(30, 'content');
    expect(view.scrollToSourceLine).not.toHaveBeenCalledWith(30); // 锚点还原用的缺省折算不会被带行号打开触发
  });
});
