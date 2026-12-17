// @vitest-environment jsdom
// Markdown 三模式顺滑切换（US4）：未改动往返复用温内核、不重新解析；字数统计按文档缓存；
// 切换后的首帧直接落在切换前的阅读位置（不等定时器）；切回标签同样在挂上的同一次任务里落位。
// 三层：缓存的纯逻辑 → 字数统计的纯逻辑 → 壳层真实路由（替身内核 / 真实内核各一组）。
import { required } from './required';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ShellEditOptions } from './shell-behavior-harness';
type KernelDouble = { mode: string; dirty: boolean; editable: boolean; getMarkdown(): string; destroy(): void; setMode(mode: string): void; setReadOnly(value: boolean): void };
import { EditorState } from '@codemirror/state';
import { EditorState as PmEditorState } from 'prosemirror-state';
import { MarkdownKernelCache } from '../src/shell/markdown-kernel-cache';
import { markdownWordStats } from '../src/markdown-view/pm/word-count';
import { createSourceStatsSource, sourceWordStats, textWordStats } from '../src/common/text-stats';
import { parseMarkdown } from '../src/markdown-view/pm/markdown-parser';
import type { MarkdownKernel } from '../src/markdown-view/pm/kernel';

type Kernel = MarkdownKernel & { unmount: ReturnType<typeof vi.fn>; destroy: ReturnType<typeof vi.fn> };

// ── 缓存的纯逻辑 ──

function kernel(text: string): Kernel {
  return { dirty: false, getMarkdown: () => text, unmount: vi.fn(), destroy: vi.fn() } as unknown as Kernel;
}

describe('MarkdownKernelCache：未改动内核的寄存与复用', () => {
  it('文本一字不差时取回同一个内核；取走即离开缓存', () => {
    const cache = new MarkdownKernelCache();
    const warm = kernel('# 标题\n\n正文');
    cache.put('C:\\a.md', '# 标题\n\n正文', warm);
    expect(cache.size).toBe(1);
    expect(cache.take('C:\\a.md', '# 标题\n\n正文')).toBe(warm);
    expect(cache.size).toBe(0);
    expect(cache.take('C:\\a.md', '# 标题\n\n正文')).toBeNull();
    expect(warm.destroy).not.toHaveBeenCalled();
  });

  it('源码在源码面被改过：文本对不上，寄存条目作废并销毁内核', () => {
    const cache = new MarkdownKernelCache();
    const warm = kernel('abc');
    cache.put('a.md', 'abc', warm);
    expect(cache.take('a.md', 'abd')).toBeNull(); // 只差一个字符
    expect(warm.destroy).toHaveBeenCalledTimes(1);
    expect(cache.size).toBe(0);
    // 长度相同、内容不同的文本同样不会误命中
    const other = kernel('aaaabbbbcccc');
    cache.put('a.md', 'aaaabbbbcccc', other);
    expect(cache.take('a.md', 'acacacacacac')).toBeNull();
    expect(other.destroy).toHaveBeenCalledTimes(1);
  });

  it('归属变了（打开该文档的标签被会话恢复替换）就不复用', () => {
    const cache = new MarkdownKernelCache();
    const tab = { path: 'a.md' };
    const warm = kernel('x');
    cache.put('a.md', 'x', warm, tab);
    expect(cache.take('a.md', 'x', { path: 'a.md' })).toBeNull(); // 另一个标签对象
    expect(warm.destroy).toHaveBeenCalledTimes(1);
    const again = kernel('x');
    cache.put('a.md', 'x', again, tab);
    expect(cache.take('a.md', 'x', tab)).toBe(again);
  });

  it('容量有界：超出上限时淘汰最久未用的条目并销毁其内核', () => {
    const cache = new MarkdownKernelCache(2);
    const first = kernel('1'), second = kernel('2'), third = kernel('3');
    cache.put('1.md', '1', first);
    cache.put('2.md', '2', second);
    cache.peek('1.md'); // 刚用过：最久未用的是 2.md
    cache.put('3.md', '3', third);
    expect(cache.size).toBe(2);
    expect(second.destroy).toHaveBeenCalledTimes(1);
    expect(first.destroy).not.toHaveBeenCalled();
    expect(cache.take('1.md', '1')).toBe(first);
    expect(cache.take('3.md', '3')).toBe(third);
  });

  it('同一文档再次寄存时旧条目作废；超限体量不寄存', () => {
    const cache = new MarkdownKernelCache();
    const old = kernel('old'), fresh = kernel('new');
    cache.put('a.md', 'old', old);
    cache.put('a.md', 'new', fresh);
    expect(old.destroy).toHaveBeenCalledTimes(1);
    expect(cache.take('a.md', 'new')).toBe(fresh);
    const small = new MarkdownKernelCache(2, 4);
    const big = kernel('123456');
    small.put('big.md', '123456', big);
    expect(small.size).toBe(0);
    expect(big.destroy).toHaveBeenCalledTimes(1);
  });

  it('显式作废、改名、只保留仍打开的文档', () => {
    const cache = new MarkdownKernelCache(4);
    const a = kernel('a'), b = kernel('b'), c = kernel('c'), d = kernel('d');
    cache.put('a.md', 'a', a);
    cache.put('b.md', 'b', b);
    cache.put('c.md', 'c', c);
    cache.put('d.md', 'd', d);
    expect(cache.rename('b.md', 'renamed.md')).toBe(true);
    expect(cache.has('b.md')).toBe(false);
    expect(cache.discard('a.md')).toBe(true); // 重载、切换编码：以磁盘为权威
    expect(a.destroy).toHaveBeenCalledTimes(1);
    cache.retain(new Set(['renamed.md', 'd.md', 'other.md'])); // b、c 标签已关闭
    expect(b.destroy).not.toHaveBeenCalled();
    expect(c.destroy).toHaveBeenCalledTimes(1);
    expect(cache.size).toBe(2);
    cache.clear();
    expect(cache.size).toBe(0);
    expect(b.destroy).toHaveBeenCalledTimes(1);
    expect(d.destroy).toHaveBeenCalledTimes(1);
  });

  it('改名覆盖已有条目的路径：被覆盖的旧内核随之销毁，不泄漏', () => {
    const cache = new MarkdownKernelCache();
    const a = kernel('a'), b = kernel('b');
    cache.put('a.md', 'a', a);
    cache.put('b.md', 'b', b);
    expect(cache.rename('a.md', 'b.md')).toBe(true);
    expect(b.destroy).toHaveBeenCalledTimes(1);
    expect(cache.has('a.md')).toBe(false);
    expect(cache.take('b.md', 'a')).toBe(a);
  });

  it('大文本的严格比对不会被采样摘要骗过：中段只改一个字符也能识别', () => {
    const cache = new MarkdownKernelCache();
    const text = Array.from({ length: 20000 }, (_, index) => `第 ${index} 行，一段足够长的正文内容。`).join('\n');
    const warm = kernel(text);
    cache.put('big.md', text, warm);
    expect(cache.take('big.md', text)).toBe(warm);
    cache.put('big.md', text, warm);
    const edited = text.replace('第 10000 行', '第 10001 行'); // 长度相同
    expect(cache.take('big.md', edited)).toBeNull();
    expect(warm.destroy).toHaveBeenCalledTimes(1);
  });
});

// ── 字数统计的纯逻辑 ──

describe('字数统计：中英混排口径与按文档缓存', () => {
  it('中日韩按字计、拉丁按词计；字符数含 / 不含空白；空文档的阅读时长为 0', () => {
    const stats = textWordStats('你好 world 123\t再见。\n', 2);
    expect(stats).toMatchObject({ cjkChars: 4, latinWords: 2, words: 6, charsWithSpaces: '你好 world 123\t再见。\n'.length, blocks: 2 });
    expect(stats.charsNoSpaces).toBe('你好 world 123\t再见。\n'.length - 4); // 两个空格、制表符、换行
    expect(stats.readingMinutes).toBe(1); // 4 个汉字 + 2 个词：不足一分钟按一分钟
    expect(textWordStats('', 0)).toMatchObject({ cjkChars: 0, latinWords: 0, words: 0, readingMinutes: 0, charsWithSpaces: 0 });
    // 305 个汉字：超过每分钟 300 字 → 2 分钟
    expect(textWordStats('字'.repeat(305), 1).readingMinutes).toBe(2);
    expect(textWordStats('word '.repeat(201), 1).readingMinutes).toBe(2); // 201 个词：超过每分钟 200 词
    // 全角标点、Emoji 不计入字词；片假名与谚文按字计
    expect(textWordStats('「！」あいうㄱㄴ', 1)).toMatchObject({ cjkChars: 5, latinWords: 0, words: 5 });
  });

  it('源码文本：非空行即内容块', () => {
    const stats = sourceWordStats('# 标题\n\n正文 body\n\n\n');
    expect(stats.blocks).toBe(2);
    expect(stats.cjkChars).toBe(4);
    expect(stats.latinWords).toBe(1);
  });

  it('渲染面按文档对象缓存：同一个文档反复读取是同一份结果，不再遍历', () => {
    const doc = parseMarkdown('# 标题\n\n这是一段正文 with English.\n\n- 列表项');
    const first = markdownWordStats(doc);
    expect(markdownWordStats(doc)).toBe(first); // 引用相同：命中缓存
    expect(first).toMatchObject({ cjkChars: 11, latinWords: 2, words: 13, blocks: 3 });
    // 只改动一个段落：新文档重新统计（未改动的段落节点是同一个对象，命中缓存），结果随之变化
    const paragraph = doc.child(1);
    let paragraphStart = 0;
    doc.forEach((node, offset) => { if (node === paragraph) paragraphStart = offset; });
    const next = PmEditorState.create({ schema: doc.type.schema, doc }).tr.insertText('追加', paragraphStart + 2).doc;
    expect(next.child(1)).not.toBe(paragraph);
    expect(next.child(2)).toBe(doc.child(2));
    const second = markdownWordStats(next);
    expect(first).toBeTruthy();
    expect(second).toBeTruthy();
    expect(second).not.toBe(first);
    expect(required(second).words).toBe(required(first).words + 2);
    expect(required(second).blocks).toBe(3);
  });

  it('源码面的统计来源：版本号没变直接返回缓存；变了才重算', () => {
    let text = 'one two three';
    let revision = 1;
    let reads = 0;
    const source = createSourceStatsSource({ getText: () => { reads++; return text; }, revision: () => revision });
    const first = source.stats();
    expect(first.latinWords).toBe(3);
    expect(reads).toBe(1);
    expect(source.stats()).toBe(first); // 滚动帧反复读取：零开销
    expect(source.stats()).toBe(first);
    expect(reads).toBe(1);
    text = 'one two three four';
    revision = 2;
    expect(source.stats().latinWords).toBe(4);
    expect(reads).toBe(2);
    // 取不到文本（视图未就绪）：沿用上一次的结果，不抛错
    expect(createSourceStatsSource({ getText: () => null, revision: () => 7 }).stats().words).toBe(0);
  });

  it('大文本的重算排到空闲时段：排定之前沿用旧值，排定后换成新值；卸载后不再排定', () => {
    let text = 'a'.repeat(100);
    let revision = 1;
    const queued: Array<() => void> = [];
    const cancelled: number[] = [];
    const source = createSourceStatsSource({
      getText: () => text, revision: () => revision, syncMaxChars: 1000,
      schedule: callback => { queued.push(callback); return queued.length; },
      cancel: ticket => { cancelled.push(ticket as number); queued.splice((ticket as number) - 1, 1); },
    });
    expect(source.stats().charsWithSpaces).toBe(100);
    text = 'b'.repeat(5000);
    revision = 2;
    expect(source.stats().charsWithSpaces).toBe(100); // 旧值
    expect(queued).toHaveLength(1);
    expect(source.stats().charsWithSpaces).toBe(100); // 排定期间不重复排
    expect(queued).toHaveLength(1);
    required(queued.shift())();
    expect(source.stats().charsWithSpaces).toBe(5000);
    // 排定期间文本又变回小文本：同步重算并撤销在途的那一次
    text = 'b'.repeat(6000);
    revision = 3;
    expect(source.stats().charsWithSpaces).toBe(5000);
    expect(queued).toHaveLength(1);
    text = 'c'.repeat(10);
    revision = 4;
    expect(source.stats().charsWithSpaces).toBe(10);
    expect(queued).toHaveLength(0);
    expect(cancelled).toEqual([1]);
    // 再次超过同步上限：重新排定；空闲回调按「回调时刻」的文本重算
    text = 'd'.repeat(7000);
    revision = 5;
    expect(source.stats().charsWithSpaces).toBe(10);
    expect(queued).toHaveLength(1);
    text = 'e'.repeat(9000);
    revision = 6;
    expect(source.stats().charsWithSpaces).toBe(10);
    expect(queued).toHaveLength(1); // 在途的那一次不重复排
    required(queued.shift())();
    expect(source.stats().charsWithSpaces).toBe(9000);
    // 卸载时撤掉在途的那一个；卸载后不再排定
    text = 'f'.repeat(9000);
    revision = 7;
    expect(source.stats().charsWithSpaces).toBe(9000);
    expect(queued).toHaveLength(1);
    source.dispose();
    expect(queued).toHaveLength(0);
    expect(cancelled).toEqual([1, 1]);
    text = 'g'.repeat(9000);
    revision = 8;
    expect(source.stats().charsWithSpaces).toBe(9000);
    expect(queued).toHaveLength(0);
  });
});

// ── 壳层真实路由（替身内核与替身源码面）──

const pm = vi.hoisted(() => ({
  MarkdownSurface: vi.fn(),
  surface: null as null | { kernel: KernelDouble; scrollToSourceLine(): void; destroy(): void; setMode(mode: string): void },
  anchorLine: undefined as number | undefined,
  /** 旧面销毁的时刻记号（与源码面的构造时刻比对先后）。 */
  log: [] as string[],
}));

vi.mock('../src/markdown-view/pm/view', () => ({
  createMarkdownKernel: vi.fn((options: { mode: string }) => {
    const kernel = {
      dirty: false, mode: options.mode, revision: 0, editable: options.mode === 'wysiwyg',
      getMarkdown: () => '# 标题\n\n正文', destroy: vi.fn(), unmount: vi.fn(),
      setMode: vi.fn((m: string) => { kernel.mode = m; kernel.editable = m === 'wysiwyg'; }),
      setReadOnly: vi.fn(),
      /** 空文档替身：壳层挂载后扫描远程图片提示时访问 kernel.state.doc */
      state: { doc: { descendants() {} } },
    };
    return kernel;
  }),
  MarkdownSurface: pm.MarkdownSurface,
}));

import { shell, startShell, settle } from './shell-behavior-harness';
import { openFile, settingsLoad, textReadAll, type OpenedInfo } from '../src/common/ipc';

/** 带编辑器状态的源码面替身：壳层据此认定「旧视图已就绪」，才会走延后交换。 */
class SourceEditView {
  filePath: string | null; opts: ShellEditOptions; destroyed = false;
  view = { state: EditorState.create({ doc: '' }), scrollDOM: { scrollTop: 0 }, requestMeasure() {} };
  constructor(_host: unknown, opts: ShellEditOptions) {
    this.filePath = opts.path; this.opts = opts;
    this.view.state = EditorState.create({ doc: opts.initialDoc ?? '' });
    pm.log.push('construct-source');
    queueMicrotask(() => { opts.onReady?.(); opts.onStatus?.({ dirty: opts.startDirty === true, line: 7, col: 1 }); });
  }
  get primaryNewline() { return 'LF'; }
  // contentRevision 是方法（与真实 EditView 同名契约：壳层与侧栏指纹都按「调用」取版本号），不能同时再声明同名 getter
  contentRevision() { return 0; }
  contentSizeHint() { return 7; }
  destroy = vi.fn(() => { this.destroyed = true; pm.log.push('destroy-source'); });
  focus() {} setFontSize() {} setWrap() {} setLanguage() {} goToLine = vi.fn();
  openFindBar() {} openReplace() {} captureScrollAnchor() { return undefined; } restoreScrollAnchor() {}
  getContent() { return this.view.state.doc.toString(); }
  snapshotContent = vi.fn(async () => this.getContent());
  setReadOnly = vi.fn();
  /** 用户在源码面键入 */
  type(text: string, at = this.view.state.doc.length) { this.view.state = this.view.state.update({ changes: { from: at, insert: text } }).state; this.opts.onDocChange?.(); }
}

const MD = 'C:\\doc.md';
const OTHER = 'C:\\other.txt';
const SOURCE_MODE = { mdDefaultMode: 'source', mdDefaultModeMigrated: true } as never;

async function start() {
  vi.useFakeTimers();
  vi.mocked(settingsLoad).mockResolvedValue(SOURCE_MODE);
  pm.log.length = 0;
  pm.surface = null;
  pm.anchorLine = undefined;
  pm.MarkdownSurface.mockReset();
  pm.MarkdownSurface.mockImplementation(function MarkdownSurfaceDouble(_host: HTMLElement, path: string, kernel: KernelDouble) {
    const surface = {
      path, kernel, onScroll: null, onContextMenu: null,
      get isDirty() { return kernel.dirty; },
      get isReadOnly() { return !kernel.editable; },
      get needle() { return ''; },
      getContent: () => kernel.getMarkdown(),
      headings: () => [], outline: () => [],
      sourceAnchorLine: () => pm.anchorLine,
      scrollToSourceLine: vi.fn(() => { pm.log.push('anchor-surface'); }),
      currentHeadingIndex: () => -1, scrollToHeading: vi.fn(() => true),
      setMode: vi.fn(), setReadOnly: vi.fn(), openFindBar: vi.fn(), findStep: vi.fn(),
      destroy: vi.fn(() => { pm.log.push('destroy-surface'); }),
    };
    pm.log.push('construct-surface');
    pm.surface = surface;
    return surface;
  });
  await startShell();
  vi.mocked(openFile).mockImplementation(async (path): Promise<OpenedInfo> => ({
    path, len: 10, modifiedMs: 100, route: 'text', language: path.endsWith('.md') ? 'Markdown' : null, readonly: false, binary: false,
  }));
  vi.mocked(textReadAll).mockResolvedValue('# 标题\n\n正文');
  shell.EditViewImpl = SourceEditView as never;
  shell.cli([MD]);
  await settle();
  await settle();
}
const run = async (action: string): Promise<void> => { shell.actions.run(action); await settle(); await settle(); };

beforeEach(() => { shell.realToolbar = false; shell.realMenubar = false; shell.EditViewImpl = null; shell.edit = null as never; });
afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); });

describe('三模式切换：首帧落位、旧视图留到新视图就绪', () => {
  it('源码 → 渲染预览：面挂上的同一次任务里就滚到切换前的源码行，不等定时器', async () => {
    await start();
    expect(shell.getMode()).toBe('edit');
    shell.edit.opts.onStatus({ dirty: false, line: 7, col: 1 });
    pm.log.length = 0;
    await run('view.mdPreview');
    // 不推进任何定时器：只排空微任务，形态已切换、位置已落定
    expect(shell.getMode()).toBe('md');
    expect(required(pm.surface).scrollToSourceLine).toHaveBeenCalledTimes(1);
    expect(required(pm.surface).scrollToSourceLine).toHaveBeenCalledWith(7);
    expect(pm.log).toEqual(['construct-surface', 'anchor-surface', 'destroy-source']);
    // 旧视图离场发生在新面建成并落位之后：中间没有被绘制的间隙
    expect(pm.log.indexOf('destroy-source')).toBeGreaterThan(pm.log.indexOf('anchor-surface'));
  });

  it('渲染预览 → 源码：阅读位置（保留小数）取整后交给编辑面首帧落位；面在新面就绪后才销毁', async () => {
    await start();
    await run('view.mdPreview');
    pm.anchorLine = 42.4;
    pm.log.length = 0;
    await run('view.mdSource');
    expect(shell.getMode()).toBe('edit');
    expect(shell.edit.opts.initialLine).toBe(42);
    // 内核未改动：寄存待用（切回渲染面时原样复用）；行尾基线随内核带过来，编辑面不必再读盘
    expect(shell.markdownKernels.size).toBe(1);
    expect(shell.markdownKernels.has(MD)).toBe(true);
    expect(shell.edit.opts.fileMeta).toEqual({ newline: 'LF', mixed: false }); // 替身源码面的行尾基线
    // 新的源码面先建成，旧的面才销毁：中间没有被绘制的间隙
    expect(pm.log).toEqual(['construct-source', 'destroy-surface']);
  });

  it('未改动的干净往返：切回渲染面复用寄存的内核，不重新解析', async () => {
    await start();
    await run('view.mdPreview');
    const first = required(pm.surface);
    await run('view.mdSource');
    expect(shell.markdownKernels.size).toBe(1);
    await run('view.mdPreview');
    expect(shell.markdownKernels.size).toBe(0); // 取走
    expect(required(pm.surface).kernel).toBe(first.kernel);
    expect(first.kernel.destroy).not.toHaveBeenCalled();
    expect(shell.getMode()).toBe('md');
  });

  it('在源码面改过一个字：寄存的内核作废并销毁，渲染面按新文本重建', async () => {
    await start();
    await run('view.mdPreview');
    const stale = required(pm.surface).kernel;
    await run('view.mdSource');
    shell.edit.type('x', 0);
    await settle();
    await run('view.mdPreview');
    expect(stale.destroy).toHaveBeenCalledTimes(1);
    expect(required(pm.surface).kernel).not.toBe(stale);
    expect(shell.markdownKernels.size).toBe(0);
  });

  it('源码 → 即时渲染：同样首帧落位；即时渲染 → 源码同样寄存内核', async () => {
    await start();
    shell.edit.opts.onStatus({ dirty: false, line: 3, col: 1 });
    await run('view.mdWysiwyg');
    expect(shell.getMode()).toBe('wysiwyg');
    expect(required(pm.surface).scrollToSourceLine).toHaveBeenCalledExactlyOnceWith(3);
    pm.anchorLine = 12;
    await run('view.mdSource');
    expect(shell.edit.opts.initialLine).toBe(12);
    expect(shell.markdownKernels.size).toBe(1);
  });

  it('关闭标签、重载：寄存的内核随文档生命周期释放', async () => {
    await start();
    await run('view.mdPreview');
    const warm = required(pm.surface).kernel;
    await run('view.mdSource');
    expect(shell.markdownKernels.has(MD)).toBe(true);
    // 重载走真实的 file.reload 动作：寄存的温内核由重载流程自己作废，而不是测试替它丢弃
    shell.store.activate(shell.store.tabs.findIndex(t => t.path === MD));
    await run('view.mdPreview');
    const second = required(pm.surface).kernel;
    await run('view.mdSource');
    await run('file.reload');
    expect(second.destroy).toHaveBeenCalledTimes(1);
    expect(warm.destroy).toHaveBeenCalledTimes(1);
    expect(shell.markdownKernels.size).toBe(0);
  });

  it('切到别的标签再切回：面挂上的同一次任务里落到位（不等定时器）', async () => {
    await start();
    await run('view.mdPreview');
    const first = required(pm.surface);
    pm.anchorLine = 30;
    shell.cli([OTHER]);
    await settle(); await settle();
    expect(first.destroy).toHaveBeenCalled();
    shell.store.activate(0);
    await settle(); await settle();
    const again = required(pm.surface);
    expect(again).not.toBe(first);
    expect(again.scrollToSourceLine).toHaveBeenCalledTimes(1);
    expect(again.scrollToSourceLine).toHaveBeenCalledWith(30);
    expect(shell.getMode()).toBe('md');
  });

  it('渲染预览 ↔ 即时渲染：同一个面原地切换，不重建、不滚动', async () => {
    await start();
    await run('view.mdPreview');
    const first = required(pm.surface);
    await run('view.mdWysiwyg');
    expect(pm.surface).toBe(first);
    expect(first.setMode).toHaveBeenLastCalledWith('wysiwyg');
    expect(first.scrollToSourceLine).toHaveBeenCalledTimes(1); // 只在首次挂载时落位一次
    expect(first.destroy).not.toHaveBeenCalled();
    await run('view.mdPreview');
    expect(pm.surface).toBe(first);
    expect(first.scrollToSourceLine).toHaveBeenCalledTimes(1);
  });

  it('切换期间不读盘：内存里已有源码缓冲时体量复核不再调用 textOpen', async () => {
    await start();
    await run('view.mdPreview');
    const { textOpen } = await import('../src/common/ipc');
    vi.mocked(textOpen).mockClear();
    await run('view.mdSource');
    await run('view.mdPreview');
    expect(shell.getMode()).toBe('md');
    expect(vi.mocked(textOpen)).not.toHaveBeenCalled();
  });

  it('同文档 md ↔ wysiwyg 原地切模走轻量同步路径：不销毁面、不触发标签栏全量重画与重复聚焦', async () => {
    await start();
    await run('view.mdPreview');
    const first = required(pm.surface);
    const tabbar = document.getElementById('tabbar');
    const firstTabEl = tabbar?.firstElementChild;
    await run('view.mdWysiwyg');
    expect(pm.surface).toBe(first);
    expect(first.setMode).toHaveBeenCalledWith('wysiwyg');
    expect(first.destroy).not.toHaveBeenCalled();
    // 原地切模不整壳重建标签节点
    expect(tabbar?.firstElementChild).toBe(firstTabEl);
    await run('view.mdPreview');
    expect(first.setMode).toHaveBeenLastCalledWith('md');
    expect(tabbar?.firstElementChild).toBe(firstTabEl);
  });
});
