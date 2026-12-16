// @vitest-environment jsdom
// Markdown 三模式顺滑切换（真实内核 + 真实源码编辑面 + 真实壳层路由）：
// 未改动的往返不重新解析文档（解析次数不增加、内核是同一个对象）；源码面改过之后按新文本重建；
// 往返前后文本一字不差；首次大文档在解析与挂载之间按设计让出一个宏任务，未改动往返只靠微任务；快速连切后停在该停的形态。
// 「≤200 KB 未编辑往返 < 50 ms」是真机指标，由原生门禁验收：jsdom 没有布局引擎，这里不量耗时。
import { required } from './required';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const created = vi.hoisted(() => ({ kernels: [] as unknown[] }));
vi.mock('../src/markdown-view/pm/view', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/markdown-view/pm/view')>();
  return {
    ...actual,
    ensureEmojiTable: vi.fn(actual.ensureEmojiTable),
    createMarkdownKernel: vi.fn((options: unknown) => {
      const kernel = actual.createMarkdownKernel(options as never);
      created.kernels.push(kernel);
      return kernel;
    }),
  };
});

import { shell, startShell, settle } from './shell-behavior-harness';
import { openFile, settingsLoad, textReadAll, type OpenedInfo } from '../src/common/ipc';
import type { MarkdownKernel } from '../src/markdown-view/pm/kernel';
import type { EditorView } from '@codemirror/view';

// jsdom 没有布局：CodeMirror 与渲染面的滚动测量会调用 Range.getClientRects，缺失时抛未捕获异常
Range.prototype.getClientRects = () => [] as unknown as DOMRectList;

/** 真实的源码编辑面：行为夹具把 `text-view/edit` 整个换成了替身模块，这里取回原模块（依赖照常走替身）。 */
let RealEditView: typeof import('../src/text-view/edit').EditView | null = null;

const MD = 'C:\\doc.md';
const SOURCE_MODE = { mdDefaultMode: 'source', mdDefaultModeMigrated: true } as never;

/** 一份体量可控、结构多样的 Markdown：标题、段落（中英混排、行内格式）、列表、表格、代码块、公式。 */
function sampleDocument(bytes: number): string {
  const parts: string[] = ['# 基准文档', ''];
  let size = parts.join('\n').length;
  for (let index = 0; size < bytes; index++) {
    const block = index % 6;
    if (block === 0) parts.push(`## 第 ${index} 节 标题`, '');
    else if (block === 1) parts.push(`这是第 ${index} 段正文，contains **bold**、*italic* 与 \`code\`，用来撑起体量。`, '');
    else if (block === 2) parts.push(`- 列表项 ${index}`, `- [ ] 任务 ${index}`, `- [x] 已完成 ${index}`, '');
    else if (block === 3) parts.push(`| 列 A ${index} | 列 B |`, '| --- | ---: |', `| 值 ${index} | ${index} |`, '| 另一行 | x |', '');
    else if (block === 4) parts.push('```ts', `const value${index} = ${index}; // comment`, '```', '');
    else parts.push(`行内公式 $x_{${index}}$ 与 [链接${index}](https://example.com/${index})。`, '');
    size += parts[parts.length - 2].length + 1;
  }
  return parts.join('\n');
}

/** 只排空微任务（不推进任何定时器），直到条件成立或轮数用尽。 */
async function until(ready: () => boolean, rounds = 400): Promise<void> {
  for (let round = 0; round < rounds && !ready(); round++) await settle();
  expect(ready(), `条件在只排空微任务后应成立（不依赖定时器）；当前形态=${shell.getMode()}，提示=${JSON.stringify(shell.flash.mock.calls.map(call => call[0]))}`).toBe(true);
}
type Surface = { kernel: MarkdownKernel; getContent(): string };
const surface = (): Surface | undefined => shell.getMarkdownSurface() as Surface | undefined;

async function start(bytes: number): Promise<string> {
  vi.useFakeTimers();
  RealEditView ??= (await vi.importActual<typeof import('../src/text-view/edit')>('../src/text-view/edit')).EditView;
  vi.mocked(settingsLoad).mockResolvedValue(SOURCE_MODE);
  await startShell();
  // 真实内核模块体量大，首次加载是真实的磁盘 I/O（不是定时器）：预先加载好，下面的切换才只靠微任务完成
  const { preloadBlockWindow } = await import('../src/markdown-view/pm/view');
  await preloadBlockWindow();
  vi.mocked(openFile).mockImplementation(async (path): Promise<OpenedInfo> => ({
    path, len: 10, modifiedMs: 100, route: 'text', language: path.endsWith('.md') ? 'Markdown' : null, readonly: false, binary: false,
  }));
  const text = sampleDocument(bytes);
  vi.mocked(textReadAll).mockResolvedValue(text);
  shell.EditViewImpl = RealEditView as never;
  created.kernels.length = 0;
  shell.cli([MD]);
  await until(() => shell.getMode() === 'edit' && !!shell.edit?.view);
  return text;
}
/**
 * 切换形态并等到目标视图就位。延后交换下，旧视图在新视图建成之前一直留在场上——
 * 所以不能只看「形态已是目标值」或「有这样的视图」，要等新的那一个实例接手。
 */
async function switchTo(mode: 'edit' | 'md' | 'wysiwyg', initialLargeParse = false): Promise<void> {
  const previousEdit = shell.edit;
  const previousSurface = shell.getMarkdownSurface();
  const ready = mode === 'edit'
    ? () => shell.edit !== previousEdit && !!shell.edit?.view
    : () => shell.getMode() === mode && !!surface() && surface() !== previousSurface;
  shell.actions.run(mode === 'edit' ? 'view.mdSource' : mode === 'md' ? 'view.mdPreview' : 'view.mdWysiwyg');
  if (initialLargeParse) {
    // 依据 view-router.ts 的 PARSE_MOUNT_YIELD_CHARS：首次现解析的大文档在解析与挂载之间显式 setTimeout(0)，
    // 避免解析、首次排版合成一次长冻结。先证明微任务确实不能越过这一拍，再只推进这一次 0ms 让出。
    for (let round = 0; round < 400 && !ready(); round++) await settle();
    expect(ready(), '首次大文档挂载前应停在设计好的解析／挂载让出点').toBe(false);
    expect(vi.getTimerCount(), '首次大文档解析后应已排定挂载前的 0ms 让出').toBeGreaterThan(0);
    await vi.advanceTimersByTimeAsync(0);
  }
  await until(ready);
}

beforeEach(() => { shell.realToolbar = false; shell.realMenubar = false; shell.EditViewImpl = null; shell.edit = null as never; });
afterEach(() => { shell.edit?.destroy?.(); vi.clearAllTimers(); vi.useRealTimers(); });

// 整组都真实挂载三形态并解析整篇文档：共享 runner 上并行负载会把单个用例拖过默认 15 秒
//（本机 5–11 秒），这是真实工作量而不是挂起。整组给足时限，判据不变。
describe('三模式切换：未改动的往返不重新解析', { timeout: 60_000 }, () => {
  it('预览加载表情表期间的新输入也交给渲染面', async () => {
    const text = await start(1024);
    const editor = shell.edit.view as unknown as EditorView;
    editor.dispatch({ changes: { from: 0, insert: ':smile: ' } });
    const { ensureEmojiTable } = await import('../src/markdown-view/pm/view');
    await ensureEmojiTable();
    vi.mocked(ensureEmojiTable).mockImplementationOnce(async () => {
      editor.dispatch({ changes: { from: 0, insert: '继续输入 ' } });
    });
    await switchTo('md');
    expect(required(surface()).getContent()).toBe('继续输入 :smile: ' + text);
    expect(required(surface()).kernel.dirty).toBe(true);
  });

  it('解析后让出主线程时继续输入，释放过期内核并按最新源码挂载', async () => {
    await start(1024);
    const editor = shell.edit.view as unknown as EditorView;
    editor.dispatch({ changes: { from: 0, to: editor.state.doc.length, insert: 'x'.repeat(256 * 1024) } });
    shell.actions.run('view.mdPreview');
    await until(() => created.kernels.length === 1);
    const discard = vi.spyOn(created.kernels[0] as MarkdownKernel, 'destroy');
    expect(surface()).toBeFalsy();
    editor.dispatch({ changes: { from: 0, insert: '最后输入' } });
    const expected = editor.state.sliceDoc();
    await vi.advanceTimersByTimeAsync(0);
    await until(() => created.kernels.length === 2);
    await vi.advanceTimersByTimeAsync(1);
    await until(() => !!surface());
    expect(discard).toHaveBeenCalledOnce();
    expect(required(surface()).getContent()).toBe(expected);
  });

  it('源码 → 渲染预览 → 源码 → 渲染预览：解析只发生一次，内核是同一个对象，文本一字不差', async () => {
    const text = await start(60 * 1024);
    expect(created.kernels).toHaveLength(0);
    await switchTo('md');
    expect(created.kernels).toHaveLength(1);
    const kernel = required(surface()).kernel;
    expect(required(surface()).getContent()).toBe(text);
    // 渲染预览 → 源码：编辑面拿到内核的最新文本；内核未改动，寄存待用（切回渲染面时原样复用）
    await switchTo('edit');
    const source = shell.edit;
    expect(source.getContent()).toBe(text);
    expect(shell.markdownKernels.size).toBe(1);
    expect(shell.markdownKernels.has(MD)).toBe(true);
    // 源码 → 渲染预览（未改动）：取回寄存的内核，不重新解析
    await switchTo('md');
    expect(created.kernels).toHaveLength(1);
    expect(required(surface()).kernel).toBe(kernel);
    expect(shell.markdownKernels.size).toBe(0); // 取走
    expect(required(surface()).getContent()).toBe(text);
    expect(kernel.dirty).toBe(false);
    // 往返之后撤销历史仍在：内核没有被重置（重新挂载没有新建编辑器状态）
    expect(kernel.state).toBeDefined();
    // 换源码面时寄存的那一个内核在往返后被再次寄存：还是同一个对象
    await switchTo('edit');
    expect(shell.markdownKernels.has(MD)).toBe(true);
    expect(created.kernels).toHaveLength(1);
  });

  it('源码面改过之后：寄存的内核作废并销毁，渲染面按新文本重建', async () => {
    await start(8 * 1024);
    await switchTo('md');
    const first = required(surface()).kernel;
    const firstDestroy = vi.spyOn(first, 'destroy');
    await switchTo('edit');
    expect(shell.markdownKernels.size).toBe(1);
    (shell.edit.view as unknown as EditorView).dispatch({ changes: { from: 0, insert: '改' } });
    await settle();
    expect(shell.edit.getContent().startsWith('改# 基准文档')).toBe(true);
    await switchTo('md');
    expect(created.kernels).toHaveLength(2);
    expect(firstDestroy).toHaveBeenCalledTimes(1);
    expect(required(surface()).kernel).not.toBe(first);
    expect(required(surface()).getContent().startsWith('改# 基准文档')).toBe(true);
    expect(shell.markdownKernels.size).toBe(0);
  });

  it('在即时渲染里改过的内容切到源码时原样带过去，脏标随行', async () => {
    await start(1024);
    await switchTo('wysiwyg');
    const kernel = required(surface()).kernel;
    const view = required(kernel.view);
    view.focus();
    view.dispatch(view.state.tr.insertText('即时渲染里加的一句话', 1));
    await settle();
    expect(kernel.dirty).toBe(true);
    await switchTo('edit');
    expect(shell.edit.getContent().startsWith('# 即时渲染里加的一句话基准文档')).toBe(true);
    expect(shell.edit.dirty).toBe(true);
    // 即时渲染里改过的内核同样寄存（带着脏标与撤销历史）：源码里没有再改动时切回渲染面原样复用
    expect(shell.markdownKernels.has(MD)).toBe(true);
    await switchTo('wysiwyg');
    expect(created.kernels).toHaveLength(1);
    expect(required(surface()).kernel).toBe(kernel);
    expect(kernel.dirty).toBe(true);
    // 源码里再改一个字：寄存的内核作废，渲染面按新文本重建
    await switchTo('edit');
    (shell.edit.view as unknown as EditorView).dispatch({ changes: { from: 0, insert: '再' } });
    await settle();
    await switchTo('wysiwyg');
    expect(created.kernels).toHaveLength(2);
    expect(required(surface()).getContent().startsWith('再# 即时渲染里加的一句话基准文档')).toBe(true);
  });

  it('在源码面保存之后切回渲染面：复用的温内核随之变干净，标签不再显示未保存', async () => {
    await start(1024);
    await switchTo('wysiwyg');
    const kernel = required(surface()).kernel;
    required(kernel.view).dispatch(required(kernel.view).state.tr.insertText('即时渲染里加的一句话', 1));
    await settle();
    expect(kernel.dirty).toBe(true);
    await switchTo('edit');
    expect(shell.edit.dirty).toBe(true);
    const unsavedDots = () => document.querySelectorAll('#tabbar .tab-dot').length;
    expect(unsavedDots()).toBe(1);
    await shell.edit.save();
    expect(shell.edit.dirty).toBe(false);
    expect(unsavedDots()).toBe(0);
    await switchTo('wysiwyg');
    expect(required(surface()).kernel).toBe(kernel); // 没有重新解析
    expect(created.kernels).toHaveLength(1);
    expect(kernel.dirty).toBe(false);
    expect(unsavedDots()).toBe(0); // 已保存的文档切回渲染面不该又变成未保存
  });

  it('关闭标签：寄存的内核随之销毁', async () => {
    await start(1024);
    await switchTo('md');
    const kernel = required(surface()).kernel;
    const destroy = vi.spyOn(kernel, 'destroy');
    await switchTo('edit');
    expect(shell.markdownKernels.has(MD)).toBe(true);
    shell.store.close(shell.store.tabs.findIndex(t => t.path === MD));
    await settle();
    expect(shell.markdownKernels.has(MD)).toBe(false);
    expect(destroy).toHaveBeenCalledTimes(1);
  });

  // 首次解析 200 KB 文本在慢 runner 上可达十几秒、并行负载下更久：这是真实工作量而不是挂起，单独给足超时（判据不变）
  it('200 KB 文档：首次解析后让出一拍，未改动往返不重新解析且只靠微任务', { timeout: 180_000 }, async () => {
    const text = await start(200 * 1024);
    expect(text.length).toBeGreaterThanOrEqual(190 * 1024);
    await switchTo('md', true); // 首次：解析一次；只在解析／挂载之间推进设计好的 0ms 让出
    const parsed = created.kernels.length;
    expect(parsed).toBe(1);
    const kernel = required(surface()).kernel;
    await switchTo('edit');
    await switchTo('md');
    expect(created.kernels).toHaveLength(parsed); // 往返没有再解析
    expect(required(surface()).kernel).toBe(kernel);
    expect(required(surface()).getContent()).toBe(text);
    // 整套测试并行时 jsdom 明显变慢：这个用例按体量给足时限（与 600 行大表格用例同一做法）
  });

  it('快速连切：连续发起三次切换后停在该停的形态，文本一字不差，没有残留的面', async () => {
    const text = await start(8 * 1024);
    shell.actions.run('view.mdPreview');
    shell.actions.run('view.mdWysiwyg');
    shell.actions.run('view.mdSource');
    await until(() => shell.getMode() === 'edit' && !!shell.edit?.view && !shell.getMarkdownSurface());
    expect(shell.edit.getContent()).toBe(text);
    expect(shell.markdownKernels.size).toBe(0);
    // 再连切两次停在即时渲染：新面就位，且是同一次挂载建出来的那一个内核
    shell.actions.run('view.mdPreview');
    shell.actions.run('view.mdWysiwyg');
    await until(() => shell.getMode() === 'wysiwyg' && !!surface());
    expect(required(surface()).getContent()).toBe(text);
    expect(shell.markdownKernels.size).toBe(0);
  });
});
