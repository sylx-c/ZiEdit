// @vitest-environment jsdom
// US1 T022：严格只读的写路径矩阵（contracts/markdown-editor.md §2）。
// 渲染预览（md）与被锁的即时渲染下：键盘/粘贴/拖放/任务/代码语言/格式命令/壳层保存 一切写路径被拒，
// 文档与未保存状态不变；选择、查找、复制仍可用。真实 PM 内核走壳层全链路。
import { afterEach, expect, it, vi } from 'vitest';
import { TextSelection } from 'prosemirror-state';
import { MODULE_LOAD_WAIT_MS, shell, startShell, settle } from './shell-behavior-harness';
import { openFile, textReadAll, textSave } from '../src/common/ipc';
import type { MarkdownSurface } from '../src/markdown-view/pm/view';

const doc = 'C:\\doc.md';
const source = [
  '# 标题',
  '',
  '- [ ] 任务一',
  '- [x] 任务二',
  '',
  '```ts',
  'const a = 1;',
  '```',
  '',
  '正文 **粗体**',
].join('\n');

afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); });

// jsdom 未实现 ClipboardEvent：prosemirror-view 的 pasteText/pasteHTML 与壳层粘贴处理器需要它存在
class ClipboardEventPolyfill extends Event {
  clipboardData: DataTransfer | null = null;
}
Object.defineProperty(globalThis, 'ClipboardEvent', { value: ClipboardEventPolyfill, configurable: true, writable: true });

async function openSurface(mode: 'view.mdPreview' | 'view.mdWysiwyg'): Promise<MarkdownSurface> {
  vi.useFakeTimers();
  await startShell();
  vi.mocked(openFile).mockImplementation(async path => ({
    path, len: 10, modifiedMs: 100, route: 'text', binary: false, language: path.endsWith('.md') ? 'Markdown' : null, readonly: false,
  }));
  vi.mocked(textReadAll).mockResolvedValue(source);
  shell.cli([doc]);
  await settle();
  shell.actions.run(mode);
  const surfaceOf = shell.getMarkdownSurface as (() => MarkdownSurface | undefined) | undefined;
  await vi.waitFor(() => expect(surfaceOf?.()?.path).toBe(doc), { timeout: MODULE_LOAD_WAIT_MS });
  const surface = surfaceOf!()!;
  await settle();
  return surface;
}

/** 全部写路径逐一尝试；断言文档、revision、脏标均不变。 */
async function expectEveryWriteRejected(surface: MarkdownSurface): Promise<void> {
  const view = surface.kernel.view!;
  const docBefore = surface.kernel.state.doc;
  const textBefore = surface.kernel.getMarkdown();
  vi.mocked(textSave).mockClear();
  view.pasteText('pasted');
  view.pasteHTML('<p>pasted</p>', true as unknown as ClipboardEvent); // 壳层粘贴处理器的 HTML 通道（按 schema 解析后仍须被事务过滤拒绝）
  view.dispatch(view.state.tr.insertText('typed', 2));
  view.dispatch(view.state.tr.setNodeMarkup(0, undefined, { level: 3 })); // 把标题改成三级
  // 用真实的命令名（MdFormatCmd 里的 h1 / inlineCode）：只读面按 !view.editable 一律拒绝
  for (const command of ['bold', 'italic', 'h1', 'inlineCode'] as const) {
    expect(surface.runFormat(command), command).toBe(false);
  }
  shell.actions.run('edit.paste');
  shell.actions.run('file.save');
  await settle();
  // 任务复选框：点击不改变 checked
  const task = view.dom.querySelector<HTMLElement>('li[data-task="unchecked"]');
  expect(task).not.toBeNull();
  task!.click();
  // 代码语言：只读下输入框不可改，强行派发 change 也被还原
  const language = view.dom.querySelector<HTMLInputElement>('.md-code-language')!;
  expect(language.readOnly).toBe(true);
  language.value = 'python';
  language.dispatchEvent(new Event('change', { bubbles: true }));
  await settle();
  expect(surface.kernel.state.doc).toBe(docBefore);
  expect(surface.kernel.revision).toBe(0);
  expect(surface.kernel.dirty).toBe(false);
  expect(surface.kernel.getMarkdown()).toBe(textBefore);
  expect(textSave).not.toHaveBeenCalled();
  expect(document.querySelector('.tab-dot')).toBeNull();
  expect(view.dom.querySelector('li[data-task="unchecked"]')).not.toBeNull();
  expect(view.dom.querySelector<HTMLElement>('.md-code-node')!.dataset.language).toBe('ts');
}

it('渲染预览（md）：键盘、粘贴、格式命令、任务、代码语言、壳层粘贴/保存全部被拒；选择与复制可用', async () => {
  const surface = await openSurface('view.mdPreview');
  expect(surface.isReadOnly).toBe(true);
  await expectEveryWriteRejected(surface);
  // 只读仍保留：选区与查找可用、代码块可一键复制（静态呈现，不挂 CM）
  const view = surface.kernel.view!;
  view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, 10, 12)));
  expect(view.state.selection.from).toBe(10);
  expect(surface.kernel.revision).toBe(0);
  view.dom.querySelector<HTMLElement>('.md-code-editor-host')!.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
  await settle();
  expect(view.dom.querySelector('.cm-editor')).toBeNull();
  expect(view.dom.querySelector('.md-code-copy')).not.toBeNull();
  expect(shell.actions.isEnabled('find.find')).toBe(true);
  // 只读下拖入图片文件不被入稿拦截（源码契约锁见 ac-009-paste-image）；全局粘贴处理器不写入
  document.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true })); // 全局粘贴处理器：无图片数据、只读 → 不写入
  await settle();
  expect(surface.kernel.revision).toBe(0);
});

it('即时渲染被全局只读锁定：与渲染预览同一写路径矩阵被拒，代码块点击不挂编辑器', async () => {
  const surface = await openSurface('view.mdWysiwyg');
  expect(surface.isReadOnly).toBe(false);
  shell.actions.run('view.readOnly');
  await settle();
  expect(surface.isReadOnly).toBe(true);
  await expectEveryWriteRejected(surface);
  expect(surface.kernel.view!.dom.querySelector('.cm-editor')).toBeNull();
  shell.actions.run('view.readOnly');
  await settle();
  expect(surface.isReadOnly).toBe(false);
});

it('即时渲染被标签锁锁定：同一矩阵被拒；解锁后恢复可写', async () => {
  const surface = await openSurface('view.mdWysiwyg');
  // 标签锁由只读重配路径同步到 PM 实例（locked = 全局只读 || 标签锁）；切两次全局只读回到原设置以触发重配
  shell.tabLock!.add(doc);
  shell.actions.run('view.readOnly');
  await settle();
  shell.actions.run('view.readOnly');
  await settle();
  expect(shell.getSettings().readOnlyMode).toBe(false);
  expect(surface.isReadOnly).toBe(true);
  await expectEveryWriteRejected(surface);
  shell.tabLock!.delete(doc);
  shell.actions.run('view.readOnly');
  await settle();
  shell.actions.run('view.readOnly');
  await settle();
  expect(surface.isReadOnly).toBe(false);
  surface.kernel.view!.dispatch(surface.kernel.state.tr.insertText('!', 2));
  expect(surface.kernel.revision).toBe(1);
});
