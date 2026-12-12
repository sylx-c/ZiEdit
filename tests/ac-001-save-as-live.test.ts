// @vitest-environment jsdom
// 即时渲染「另存为」：使用内存中的当前内容（不读盘），保留来源标签与未保存状态；取消不写盘；失败提示原因。
// 载体迁移（US1 T016，按 test-baseline「保留意图、改写载体」）：即时渲染已走统一 PM 内核，
// 原用例以旧 IR（LivePreviewView）替身为载体，这里改用真实 PM 内核走壳层全链路。
import { afterEach, expect, it, vi } from 'vitest';
import { MODULE_LOAD_WAIT_MS, shell, startShell, settle } from './shell-behavior-harness';
import { openFile, textReadAll, textSave } from '../src/common/ipc';
import type { OpenedInfo } from '../src/common/ipc';
import { parseMarkdown } from '../src/markdown-view/pm/markdown-parser';
import type { MarkdownSurface } from '../src/markdown-view/pm/view';

afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); });

it.each(['cancel', 'failure', 'success'])('即时编辑另存 %s，使用内存内容且保留来源', async outcome => {
  vi.useFakeTimers();
  await startShell();
  vi.mocked(openFile).mockImplementation(async (path: string): Promise<OpenedInfo> => ({
    path, len: 10, modifiedMs: 100, route: 'text', language: path.endsWith('.md') ? 'Markdown' : null, readonly: false, binary: false,
  }));
  vi.mocked(textReadAll).mockResolvedValue('# work\n\nbody');
  shell.cli(['C:\\work.md']);
  await settle();
  shell.actions.run('view.mdWysiwyg');
  const surfaceOf = shell.getMarkdownSurface as (() => MarkdownSurface | undefined) | undefined;
  await vi.waitFor(() => expect(surfaceOf?.()?.path).toBe('C:\\work.md'), { timeout: MODULE_LOAD_WAIT_MS });
  const surface = surfaceOf!()!;
  await vi.waitFor(() => expect(shell.actions.isEnabled('file.saveAs')).toBe(true));
  surface.kernel.view!.dispatch(surface.kernel.state.tr.insertText(' edited', 6)); // 标题改为「work edited」
  vi.mocked(textSave).mockClear();
  vi.mocked(textReadAll).mockClear();
  shell.saveDialog.mockResolvedValueOnce(outcome === 'cancel' ? null : 'C:\\copy.md');
  if (outcome === 'failure') vi.mocked(textSave).mockRejectedValueOnce(new Error('disk full'));
  expect(shell.actions.run('file.saveAs')).toBe(true);
  await settle();
  expect(textReadAll).not.toHaveBeenCalled(); // 用内存内容，绝不回读磁盘
  if (outcome === 'cancel') {
    expect(textSave).not.toHaveBeenCalled();
  } else {
    expect(textSave).toHaveBeenCalledOnce();
    const [path, body, encoding] = vi.mocked(textSave).mock.calls[0]!;
    expect(path).toBe('C:\\copy.md');
    expect(encoding).toBe('UTF-8');
    expect(parseMarkdown(body).textContent).toContain('work edited'); // 写出的正文解析后是编辑后的内容
  }
  expect(shell.store.active()).toBeTruthy();
  expect(shell.store.active()!.path).toBe('C:\\work.md'); // 来源标签保留
  expect(document.querySelector('.tab-dot')).not.toBeNull(); // 来源仍是未保存状态
  if (outcome === 'failure') expect(shell.alert).toHaveBeenCalledWith(expect.stringContaining('disk full'));
}, 15000);
