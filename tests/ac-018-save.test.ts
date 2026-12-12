// @vitest-environment jsdom
// US1 T020：富文本文档的保存 / 恢复快照 / 关闭守卫（contracts/markdown-editor.md §4）。
// 用真实 PM 内核走壳层全链路（不打桩内核），锁住数据安全底线：
//   无实际编辑不写盘不标脏；dirty 保存带已读基线、writer 一次；写盘期间新输入不清脏；
//   失败保脏不推进基线；崩溃快照直读 PM 状态；关闭守卫先保存后关、失败保留标签。
import { afterEach, expect, it, vi } from 'vitest';
import { MODULE_LOAD_WAIT_MS, shell, startShell, settle } from './shell-behavior-harness';
import { openFile, recoverySnapshot, textOpen, textReadAll, textSave } from '../src/common/ipc';
import { t } from '../src/common/i18n';
import type { MarkdownSurface } from '../src/markdown-view/pm/view';
import { parseMarkdown } from '../src/markdown-view/pm/markdown-parser';

const doc = 'C:\\doc.md';
const source = '# 标题\n\n正文 paragraph';

afterEach(() => {
  vi.clearAllTimers(); vi.useRealTimers();
  // 个别用例替换了 textOpen 的实现（GBK / CRLF），clearAllMocks 不会还原：恢复默认，免得泄漏给后面的用例
  vi.mocked(textOpen).mockImplementation(async () => ({ len: 10, encoding: { name: 'UTF-8', source: 'heuristic', verified: true }, newline: 'lf', totalLines: 1, indexReady: true } as Awaited<ReturnType<typeof textOpen>>));
});

async function openRich(mode: 'view.mdWysiwyg' | 'view.mdPreview' = 'view.mdWysiwyg'): Promise<MarkdownSurface> {
  vi.useFakeTimers();
  await startShell();
  vi.mocked(openFile).mockImplementation(async path => ({
    path, len: 10, modifiedMs: 100, route: 'text', binary: false, language: path.endsWith('.md') ? 'Markdown' : null, readonly: false,
  }));
  vi.mocked(textReadAll).mockResolvedValue(source);
  shell.cli([doc]);
  await settle();
  shell.actions.run(mode);
  // 真实 PM 模块按需动态加载：等挂载完成（settle 的微任务数不够覆盖模块求值）
  await vi.waitFor(() => expect((shell.getMarkdownSurface as (() => MarkdownSurface | undefined) | undefined)?.()?.path).toBe(doc), { timeout: MODULE_LOAD_WAIT_MS });
  const surface = shell.getMarkdownSurface() as MarkdownSurface;
  await settle();
  return surface;
}

/** 在标题「标题」两字之间插入一个字符（标题文本占位置 1..3，位置 2 在两字之间；真实 PM 事务 → 内核脏标 → 标签脏标）。 */
function edit(surface: MarkdownSurface, text = '!', at = 2): void {
  surface.kernel.view!.dispatch(surface.kernel.state.tr.insertText(text, at));
}

const dirtyDot = (): boolean => document.querySelector('.tab-dot') !== null;

interface RecordedSave { path: string; body: string; encoding: string; expected: { len: number; modifiedMs: number } | undefined }
/** 记录 textSave 调用并在调用时拷贝 expected 基线（壳层随后会原地推进同一对象，不能事后读引用）。 */
function recordSaves(): RecordedSave[] {
  const calls: RecordedSave[] = [];
  vi.mocked(textSave).mockImplementation(async (...args: Parameters<typeof textSave>) => {
    calls.push({ path: args[0], body: args[1], encoding: args[2], expected: args[4] ? { ...(args[4] as { len: number; modifiedMs: number }) } : undefined });
    return { len: 20, modifiedMs: 200 };
  });
  return calls;
}
const writtenText = (body: string): string => parseMarkdown(body).textContent;

it('未编辑：保存不写盘、不调 writer、不标脏；切回源码直接使用原文', async () => {
  const surface = await openRich();
  expect(surface.kernel.dirty).toBe(false);
  vi.mocked(textSave).mockClear();
  shell.actions.run('file.save');
  await settle();
  expect(textSave).not.toHaveBeenCalled();
  expect(dirtyDot()).toBe(false);
  shell.actions.run('view.mdSource');
  await settle();
  expect(shell.edit.opts.initialDoc).toBe(source);
  expect(shell.edit.opts.startDirty).toBe(false);
});

it('编辑后保存：带已读基线写盘一次；写盘期间的新输入保持未保存；再次保存转净并推进基线', async () => {
  const surface = await openRich();
  edit(surface);
  expect(surface.kernel.dirty).toBe(true);
  expect(dirtyDot()).toBe(true);
  const saves = recordSaves();
  let finish!: (stat: { len: number; modifiedMs: number }) => void;
  vi.mocked(textSave).mockImplementationOnce((...args: Parameters<typeof textSave>) => {
    saves.push({ path: args[0], body: args[1], encoding: args[2], expected: args[4] ? { ...(args[4] as { len: number; modifiedMs: number }) } : undefined });
    return new Promise(resolve => { finish = resolve; });
  });
  shell.actions.run('file.save');
  await settle();
  expect(vi.mocked(textSave)).toHaveBeenCalledOnce();
  const first = saves[0]!;
  expect(first.path).toBe(doc);
  expect(first.encoding).toBe('UTF-8');
  expect(writtenText(first.body)).toContain('标!题'); // 写盘正文解析后的文本正确（转义写法由 writer 决定）
  expect(first.body.startsWith('# ')).toBe(true);
  expect(first.expected).toEqual({ len: 10, modifiedMs: 100 }); // expected = 已读基线
  // 写盘期间继续输入：迟到保存的回执不得清掉后输的脏标
  edit(surface, '?', 3);
  finish({ len: 30, modifiedMs: 300 });
  await settle();
  expect(surface.kernel.dirty).toBe(true);
  expect(dirtyDot()).toBe(true);
  shell.actions.run('file.save');
  await settle();
  expect(surface.kernel.dirty).toBe(false);
  expect(dirtyDot()).toBe(false);
  expect(saves[1]!.expected).toEqual({ len: 30, modifiedMs: 300 }); // 基线已随上次成功推进
  expect(writtenText(saves[1]!.body)).toContain('标!?题');
});

// S03-2：自动保存目标为 file 时，「写盘成功但写盘在途又有新输入」不是失败。修前富文本保存把
// 「写入已确认」与「文档已转净」混成同一个返回值，自动保存据返回值记失败，连续三次就弹「自动保存失败」——
// 而文件每次都写成功了。
it('file 模式自动保存：写盘在途的新输入不算失败、不弹「自动保存失败」；文档仍未保存，关闭守卫照旧不放行', async () => {
  const surface = await openRich();
  edit(surface);
  shell.setSettings({ ...shell.getSettings(), autoSaveSec: 5, autoSaveTarget: 'file' });
  const saves = recordSaves();
  const record = vi.mocked(textSave).getMockImplementation()!;
  let finish!: (stat: { len: number; modifiedMs: number }) => void;
  vi.mocked(textSave).mockImplementation((...args: Parameters<typeof textSave>) => {
    record(...args);
    return new Promise(resolve => { finish = resolve; });
  });
  shell.flash.mockClear();
  for (let round = 1; round <= 3; round++) {
    // 自动保存节拍：脏满 autoSaveSec 秒后的下一个 1.5s 心跳发起写盘
    for (let i = 0; i < 24 && saves.length < round; i++) { await vi.advanceTimersByTimeAsync(1500); await settle(); }
    expect(saves.length).toBe(round);
    edit(surface, '?', 3); // 写盘在途继续输入
    finish({ len: 30, modifiedMs: 300 });
    await settle();
  }
  expect(shell.flash).not.toHaveBeenCalledWith(t('msg.autoSaveFail'));
  expect(shell.flash.mock.calls.filter(([msg]) => msg === t('msg.autoSaved'))).toHaveLength(3);
  expect(surface.kernel.dirty).toBe(true); // 「写入已确认」不等于「已保存完」：脏标照旧
  expect(dirtyDot()).toBe(true);
  // 关闭守卫走的是返回值（文档已转净）：写盘在途又有新输入时不得放行
  shell.setSettings({ ...shell.getSettings(), closeAutoSave: true });
  shell.actions.run('file.closeTab');
  await settle();
  expect(saves).toHaveLength(4);
  edit(surface, '?', 3);
  finish({ len: 40, modifiedMs: 400 });
  await settle();
  expect(shell.store.tabs.some(tab => tab.path === doc)).toBe(true);
  expect(surface.kernel.dirty).toBe(true);
});

it('保存失败：保脏、提示原因、不推进已读基线', async () => {
  const surface = await openRich();
  edit(surface);
  const saves = recordSaves();
  vi.mocked(textSave).mockClear();
  vi.mocked(textSave).mockImplementationOnce(async (...args: Parameters<typeof textSave>) => {
    saves.push({ path: args[0], body: args[1], encoding: args[2], expected: args[4] ? { ...(args[4] as { len: number; modifiedMs: number }) } : undefined });
    throw new Error('disk full');
  });
  shell.actions.run('file.save');
  await settle();
  expect(shell.alert).toHaveBeenCalledWith(expect.stringContaining('disk full'));
  expect(surface.kernel.dirty).toBe(true);
  expect(dirtyDot()).toBe(true);
  shell.actions.run('file.save');
  await settle();
  expect(saves).toHaveLength(2);
  expect(saves[0]!.expected).toEqual({ len: 10, modifiedMs: 100 });
  expect(saves[1]!.expected).toEqual({ len: 10, modifiedMs: 100 }); // 失败不推进基线
  expect(surface.kernel.dirty).toBe(false);
});

it('崩溃恢复快照直读当前 PM 状态（不要求任何 NodeView 失焦）', async () => {
  const surface = await openRich();
  edit(surface);
  shell.setSettings({ ...shell.getSettings(), autoSaveSec: 5 });
  vi.mocked(recoverySnapshot).mockClear().mockResolvedValue({ skipped: false, evicted: 0 });
  // 快照时钟 = min(autoSaveSec,10)s，按 1.5s 心跳取整：9s 内必然经过一个满 5s 的节拍
  await vi.advanceTimersByTimeAsync(9000);
  await settle();
  const call = vi.mocked(recoverySnapshot).mock.calls.find(args => args[0] === doc);
  expect(call, '快照已写').toBeTruthy();
  expect(writtenText(call![1])).toContain('标!题');
  expect(call![2]).toBe(100); // 快照携带的是内存内容对应的磁盘基线
  expect(call![3]).toBe(10);
  expect(call![4]).toBe(false);
});

it('关闭守卫：脏的富文本文档先保存后关闭；保存失败则保留标签与未保存内容', async () => {
  const surface = await openRich();
  edit(surface);
  shell.setSettings({ ...shell.getSettings(), closeAutoSave: true });
  vi.mocked(textSave).mockClear().mockRejectedValueOnce(new Error('disk full'));
  shell.actions.run('file.closeTab');
  await settle();
  expect(shell.store.tabs.some(tab => tab.path === doc)).toBe(true);
  expect(surface.kernel.dirty).toBe(true);
  vi.mocked(textSave).mockResolvedValueOnce({ len: 20, modifiedMs: 200 });
  shell.actions.run('file.closeTab');
  await settle();
  expect(shell.store.tabs.some(tab => tab.path === doc)).toBe(false);
});

it('只读渲染预览：富文本内容不可改，保存动作不写盘', async () => {
  const surface = await openRich('view.mdPreview');
  expect(shell.actions.isEnabled('file.save')).toBe(false);
  surface.kernel.view!.dispatch(surface.kernel.state.tr.insertText('!', 3));
  expect(surface.kernel.state.doc.textContent).not.toContain('标!题');
  expect(surface.kernel.dirty).toBe(false);
  vi.mocked(textSave).mockClear();
  shell.actions.run('file.save');
  await settle();
  expect(textSave).not.toHaveBeenCalled();
});

// ── 行尾 / 编码 / 不可映射（承接旧 ac-007-md-save-profile 的保留项；PM 面走 markdownSaves 队列）──
it('保存按打开时的主行尾与编码写回：内存恒 LF，写盘恢复 CRLF + GBK；在途修改后再次保存仍同口径', async () => {
  vi.mocked(textOpen).mockResolvedValue({
    len: 10, encoding: { name: 'GBK', source: 'heuristic', verified: true }, newline: 'crlf', totalLines: 1, indexReady: true,
  } as Awaited<ReturnType<typeof textOpen>>);
  const surface = await openRich();
  edit(surface);
  const saves = recordSaves();
  shell.actions.run('file.save');
  await settle();
  expect(saves).toHaveLength(1);
  expect(saves[0]!.encoding).toBe('GBK');
  expect(saves[0]!.body.includes('\r\n')).toBe(true);
  expect(saves[0]!.body.replace(/\r\n/g, '').includes('\n')).toBe(false); // 只有 CRLF，没有裸 LF
  expect(surface.kernel.getMarkdown().includes('\r')).toBe(false); // 内存 / writer 恒 LF
  edit(surface, '?', 3);
  shell.actions.run('file.save');
  await settle();
  expect(saves[1]!.encoding).toBe('GBK');
  expect(saves[1]!.body).toContain('\r\n');
  expect(surface.kernel.dirty).toBe(false);
});

it('不可映射字符：原文件只按原编码尝试一次，绝不被 UTF-8 覆写；保脏、编码绑定不变；确认后走「另存为」', async () => {
  vi.mocked(textOpen).mockResolvedValue({
    len: 10, encoding: { name: 'GBK', source: 'heuristic', verified: true }, newline: 'lf', totalLines: 1, indexReady: true,
  } as Awaited<ReturnType<typeof textOpen>>);
  const surface = await openRich();
  surface.kernel.view!.dispatch(surface.kernel.state.tr.insertText('€', 4));
  const saves = recordSaves();
  const attempts: Array<[string, string]> = [];
  vi.mocked(textSave).mockImplementation(async (...args: Parameters<typeof textSave>) => {
    attempts.push([args[0], args[2]]);
    if (args[0] === 'C:\\copy.md') return { len: 5, modifiedMs: 5 };
    throw Object.assign(new Error('unmappable'), { code: 'UNMAPPABLE' });
  });
  shell.confirm.mockResolvedValueOnce(true); // 用户确认「另存为」
  shell.saveDialog.mockResolvedValueOnce('C:\\copy.md');
  shell.actions.run('file.save');
  await settle();
  await settle();
  const originalAttempts = (): string[] => attempts.filter(([path]) => path === doc).map(([, encoding]) => encoding);
  expect(originalAttempts()).toEqual(['GBK']); // 仅一次、仅原编码；没有 UTF-8 二次写原路径
  expect(attempts.filter(([path]) => path === 'C:\\copy.md').map(([, encoding]) => encoding)).toEqual(['UTF-8']); // 副本 UTF-8
  expect(surface.kernel.dirty).toBe(true);
  expect(shell.confirm).toHaveBeenCalledOnce();
  expect(shell.saveDialog).toHaveBeenCalledOnce(); // 副本经独立的另存为入口
  shell.confirm.mockResolvedValueOnce(false);
  shell.actions.run('file.save');
  await settle();
  expect(originalAttempts()).toEqual(['GBK', 'GBK']); // 编码绑定不变；取消另存不再产生副本
  void saves;
});
