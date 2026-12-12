// @vitest-environment jsdom
// US1 T022：md ↔ wysiwyg 同实例原地切换（contracts/markdown-editor.md §3）。
// 承诺：0 次 parse、0 次文档替换、0 次宿主重建、0 次异步渲染重启；未保存状态与历史不丢。
// 做法：包装真实 markdown-it 解析器精确计数，并对 PM 视图 / 文档对象 / 宿主 / NodeView DOM 做身份断言。
import { afterEach, expect, it, vi } from 'vitest';

const counts = vi.hoisted(() => ({ parse: 0 }));
vi.mock('../src/markdown-view/pm/markdown-parser', async importOriginal => {
  const original = await importOriginal<typeof import('../src/markdown-view/pm/markdown-parser')>();
  return {
    ...original,
    parseMarkdownSafely: (source: string) => {
      counts.parse++;
      return original.parseMarkdownSafely(source);
    },
    createMarkdownTokenParser: () => {
      const parser = original.createMarkdownTokenParser();
      const parse = parser.parse.bind(parser);
      parser.parse = (source: string, env: Parameters<typeof parse>[1]) => {
        counts.parse++;
        return parse(source, env);
      };
      return parser;
    },
  };
});

import { MODULE_LOAD_WAIT_MS, shell, startShell, settle } from './shell-behavior-harness';
import { openFile, textReadAll } from '../src/common/ipc';
import type { MarkdownSurface } from '../src/markdown-view/pm/view';

const doc = 'C:\\doc.md';
const source = '# 标题\n\n正文\n\n```ts\nconst a = 1;\n```\n\n- 列表';

afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); });

it('md ↔ wysiwyg 连续切换 10 次：同一 PM 实例、同一文档对象、同一宿主与 NodeView DOM，0 次解析、0 次重读', async () => {
  vi.useFakeTimers();
  await startShell();
  vi.mocked(openFile).mockImplementation(async path => ({
    path, len: 10, modifiedMs: 100, route: 'text', binary: false, language: path.endsWith('.md') ? 'Markdown' : null, readonly: false,
  }));
  vi.mocked(textReadAll).mockResolvedValue(source);
  shell.cli([doc]);
  await settle();
  shell.actions.run('view.mdWysiwyg');
  const surfaceOf = shell.getMarkdownSurface as (() => MarkdownSurface | undefined) | undefined;
  await vi.waitFor(() => expect(surfaceOf?.()?.path).toBe(doc), { timeout: MODULE_LOAD_WAIT_MS });
  const surface = surfaceOf!()!;
  await settle();
  const view = surface.kernel.view!;
  await vi.waitFor(() => expect(view.dom.querySelector('.md-code-node')).not.toBeNull(), { timeout: MODULE_LOAD_WAIT_MS });
  const stateDoc = surface.kernel.state.doc;
  const host = view.dom.parentElement!;
  const body = view.dom.firstChild;
  const codeNode = view.dom.querySelector<HTMLElement>('.md-code-node')!;
  const generation = surface.kernel.generation;
  const reads = vi.mocked(textReadAll).mock.calls.length;
  const parses = counts.parse;
  expect(view.editable).toBe(true);

  for (let round = 0; round < 10; round++) {
    shell.actions.run('view.mdPreview');
    await settle();
    expect(shell.getMarkdownSurface()).toBe(surface);
    expect(surface.kernel.view).toBe(view);
    expect(surface.kernel.view!.dom.parentElement).toBe(host);
    expect(surface.kernel.view!.dom.firstChild).toBe(body);
    expect(surface.kernel.view!.dom.querySelector('.md-code-node')).toBe(codeNode);
    expect(surface.kernel.state.doc).toBe(stateDoc);
    expect(surface.kernel.generation).toBe(generation);
    expect(surface.kernel.revision).toBe(0);
    expect(view.editable).toBe(false);
    shell.actions.run('view.mdWysiwyg');
    await settle();
    expect(shell.getMarkdownSurface()).toBe(surface);
    expect(surface.kernel.view).toBe(view);
    expect(view.editable).toBe(true);
  }
  expect(counts.parse).toBe(parses); // 0 次重新解析
  expect(vi.mocked(textReadAll).mock.calls.length).toBe(reads); // 0 次重读磁盘
  expect(shell.flash.mock.calls.map(call => String(call[0]))).toEqual([]); // 无打开失败/重载提示
});

it('切换不丢未保存状态与撤销历史；只读面下不改文档', async () => {
  vi.useFakeTimers();
  await startShell();
  vi.mocked(openFile).mockImplementation(async path => ({
    path, len: 10, modifiedMs: 100, route: 'text', binary: false, language: path.endsWith('.md') ? 'Markdown' : null, readonly: false,
  }));
  vi.mocked(textReadAll).mockResolvedValue(source);
  shell.cli([doc]);
  await settle();
  shell.actions.run('view.mdWysiwyg');
  const surfaceOf = shell.getMarkdownSurface as (() => MarkdownSurface | undefined) | undefined;
  await vi.waitFor(() => expect(surfaceOf?.()?.path).toBe(doc), { timeout: MODULE_LOAD_WAIT_MS });
  const surface = surfaceOf!()!;
  await settle();
  surface.kernel.view!.dispatch(surface.kernel.state.tr.insertText(' edited', 3));
  expect(surface.kernel.dirty).toBe(true);
  expect(document.querySelector('.tab-dot')).not.toBeNull();
  const revision = surface.kernel.revision;
  shell.actions.run('view.mdPreview');
  await settle();
  expect(surface.kernel.dirty).toBe(true);
  expect(surface.kernel.revision).toBe(revision);
  expect(document.querySelector('.tab-dot')).not.toBeNull();
  // 只读面：撤销与格式命令均被拒，文档不变
  expect(surface.kernel.undo()).toBe(false);
  expect(surface.runFormat('bold')).toBe(false);
  expect(surface.kernel.revision).toBe(revision);
  // 回到即时渲染：历史仍在，撤销一步回到已保存文档 → 转净
  shell.actions.run('view.mdWysiwyg');
  await settle();
  surface.kernel.unmount(); // jsdom 无几何：历史滚动恢复需要布局，卸载视图后仅走状态层撤销
  expect(surface.kernel.undo()).toBe(true);
  expect(surface.kernel.dirty).toBe(false);
});
