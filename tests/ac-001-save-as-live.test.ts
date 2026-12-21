// @vitest-environment jsdom
// 即时渲染「另存为」：使用内存中的当前内容（不读盘），保留来源标签与未保存状态；取消不写盘；失败提示原因。
// 载体迁移（US1 T016，按 test-baseline「保留意图、改写载体」）：即时渲染已走统一 PM 内核，
// 原用例以旧 IR（LivePreviewView）替身为载体，这里改用真实 PM 内核走壳层全链路。
import { afterEach, expect, it, vi } from 'vitest';
import { MODULE_LOAD_WAIT_MS, shell, startShell, settle } from './shell-behavior-harness';
import { csvMaterialize, csvRecords, csvSavePatch, openFile, textReadAll, textSave } from '../src/common/ipc';
import { required } from './required';
import { EditorState } from '@codemirror/state';
import type { OpenedInfo } from '../src/common/ipc';
import { parseMarkdown } from '../src/markdown-view/pm/markdown-parser';
import type { MarkdownSurface } from '../src/markdown-view/pm/view';

afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); });

it.each([['CSV', false], ['TSV', false], ['CSV', true], ['TSV', true]] as const)(
  '真实 %s 表格另存使用刚确认的单元格，保留未保存状态，先打开源码 %s', async (language, viaSource) => {
  vi.useFakeTimers();
  await startShell();
  const delimiter = language === 'CSV' ? ',' : '\t';
  const path = 'C:\\rows.' + language.toLowerCase();
  const before = 'key' + delimiter + 'value\r\nA' + delimiter + '1\r\n';
  const after = before.replace('1', '2');
  vi.mocked(openFile).mockResolvedValue({ path, len: before.length, modifiedMs: 100, route: 'text', language, readonly: false, binary: false } as OpenedInfo);
  vi.mocked(textReadAll).mockResolvedValue(before);
  vi.mocked(csvMaterialize).mockImplementation(async (_, patches, opts) => ({
    patchRevision: opts.patchRevision ?? 0, encoding: opts.encodingName, delimiter,
    content: before.replace('1', patches[0]?.cells[1] ?? '1'),
  }));
  vi.mocked(csvRecords).mockResolvedValue({
    delimiter, total: 2, records: [{ no: 1, cells: ['key', 'value'] }, { no: 2, cells: ['A', '1'] }],
  });
  shell.cli([path]);
  const selector = '.csv-cell[data-row="2"][data-col="1"]';
  await vi.waitFor(() => expect(document.querySelector(selector)).not.toBeNull(), { timeout: MODULE_LOAD_WAIT_MS });
  if (viaSource) {
    shell.actions.run('tbcsv.source');
    await vi.waitFor(() => expect(shell.edit?.filePath).toBe(path));
    shell.edit.view = { state: EditorState.create({ doc: before }), scrollDOM: { scrollTop: 0 } };
    shell.actions.run('tbcsv.table');
    await vi.waitFor(() => expect(document.querySelector(selector)).not.toBeNull());
  }
  const cell = required(document.querySelector(selector));
  cell.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
  const input = required(cell.querySelector('textarea'));
  input.value = '2';
  input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  await settle();
  expect(document.querySelector('.tab-dot')).not.toBeNull();
  vi.mocked(textSave).mockClear();
  shell.saveDialog.mockResolvedValueOnce('C:\\copy.' + language.toLowerCase());
  expect(shell.actions.run('file.saveAs')).toBe(true);
  await settle();
  expect(vi.mocked(textSave).mock.calls[0]?.[1]).toBe(after);
  expect(csvMaterialize).toHaveBeenCalledWith(path, [{ recordNo: 2, cells: ['A', '2'] }],
    expect.objectContaining({ encodingName: 'UTF-8', delim: delimiter, patchRevision: 1 }));
  expect(csvSavePatch).not.toHaveBeenCalled();
  expect(shell.store.active()?.path).toBe(path);
  expect(document.querySelector('.tab-dot')).not.toBeNull();
  shell.saveDialog.mockResolvedValueOnce('C:\\failed.csv');
  vi.mocked(textSave).mockRejectedValueOnce(new Error('disk full'));
  shell.actions.run('file.saveAs');
  await settle();
  expect(shell.alert).toHaveBeenCalledWith(expect.stringContaining('disk full'));
  expect(document.querySelector('.tab-dot')).not.toBeNull();
  shell.actions.run('tbcsv.source');
  await vi.waitFor(() => expect(shell.edit?.opts.initialDoc).toBe(after));
  expect(shell.edit.opts.startDirty).toBe(true);
  expect(csvSavePatch).not.toHaveBeenCalled();
}, 15000);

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
