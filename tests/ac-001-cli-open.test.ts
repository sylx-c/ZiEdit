// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { MODULE_LOAD_WAIT_MS, mountSkeleton, shell, startShell, settle, tabNames } from './shell-behavior-harness';
import { cliTakeMissing, cliTakePending, fileStat, loadSession, onCliMissing, openFile, settingsLoad, textOpen, textReadAll, type CliMarkdownPreview } from '../src/common/ipc';
import { DocumentSessionStore } from '../src/shell/document-session';
import * as lifecycle from '../src/shell/lifecycle-guard';
import * as treeLoader from '../src/file-tree/load';
import { t, tf } from '../src/common/i18n';

afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); shell.editReadyView = false; });
it('恢复会话后打开 CLI 文件，新增文件不会被恢复覆盖', async () => {
  vi.useFakeTimers();
  vi.mocked(loadSession).mockResolvedValueOnce({ tabs: [{ path: 'C:\\old.txt', route: 'text', language: null, scroll: 0 }], activeIndex: 0 });
  vi.mocked(cliTakePending).mockResolvedValueOnce(['C:\\new.txt']);
  await startShell();
  expect(tabNames()).toEqual(['old.txt', 'new.txt']);
  expect(vi.mocked(loadSession).mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(cliTakePending).mock.invocationCallOrder[0]);
});
it('单实例转发监听支持 Windows 路径的 :line 与 :line:col 尾缀', async () => {
  vi.useFakeTimers(); shell.editReadyView = true; await startShell();
  shell.cli(['C:\\forward.txt:42']); await settle();
  expect(openFile).toHaveBeenCalledWith('C:\\forward.txt');
  expect(tabNames()).toContain('forward.txt');
  // 定位在视图挂载完成后执行，不靠固定延时：不推进计时器也应该已经落到目标行
  expect(shell.edit.goToLine).toHaveBeenCalledWith(42);
  shell.cli(['C:\\forward.txt:77:3']); await settle();
  expect(openFile).toHaveBeenLastCalledWith('C:\\forward.txt');
  expect(shell.edit.goToLine).toHaveBeenLastCalledWith(77);
});
it('冷启动：命令行里磁盘上不存在的路径给出明确提示，不建坏标签', async () => {
  vi.useFakeTimers();
  vi.mocked(cliTakeMissing).mockResolvedValueOnce(['notes\\ghost.md', 'D:\\nope.txt:12']);
  await startShell();
  expect(shell.alert).toHaveBeenCalledWith(tf('cli.missingBody', 'notes\\ghost.md\nD:\\nope.txt:12'), t('cli.missingTitle'));
  expect(tabNames()).toEqual([]);
  expect(vi.mocked(loadSession).mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(cliTakeMissing).mock.invocationCallOrder[0]);
});

it('会话等待期间先判定路径，两个监听均就绪才拉取，恢复之前不交付转发与冷启动参数', async () => {
  vi.useFakeTimers();
  mountSkeleton();
  const { boot } = await import('../src/shell/app');
  let releaseListener = () => {};
  let releaseSession = () => {};
  const listener = new Promise<void>(resolve => { releaseListener = resolve; });
  const session = new Promise<void>(resolve => { releaseSession = resolve; });
  vi.mocked(onCliMissing).mockImplementationOnce(async handler => {
    shell.cliMissing = handler;
    await listener;
    return () => {};
  });
  vi.mocked(loadSession).mockImplementationOnce(async () => {
    await session;
    return { tabs: [{ path: 'C:\\old.txt', route: 'text', language: null, scroll: 0 }], activeIndex: 0 };
  });
  vi.mocked(cliTakePending).mockResolvedValueOnce(['C:\\first.txt']);
  const running = boot();
  try {
    await settle();
    expect(loadSession).toHaveBeenCalledOnce();
    expect(cliTakePending).not.toHaveBeenCalled();
    expect(cliTakeMissing).not.toHaveBeenCalled();
    releaseListener();
    await settle();
    shell.cli(['C:\\second.txt:7']);
    shell.cliMissing?.(['ghost.md']);
    await settle();
    expect(fileStat).toHaveBeenCalledWith('C:\\first.txt');
    expect(fileStat).toHaveBeenCalledTimes(1);
    expect(openFile).not.toHaveBeenCalled();
    expect(shell.alert).not.toHaveBeenCalled();
  } finally {
    releaseListener();
    releaseSession();
    await running;
    await settle();
  }
  expect(tabNames()).toEqual(['old.txt', 'first.txt', 'second.txt']);
  expect(shell.alert).toHaveBeenCalledWith(tf('cli.missingBody', 'ghost.md'), t('cli.missingTitle'));
  expect(cliTakePending).toHaveBeenCalledOnce();
});

it.each([false, true])('文件树未挂载时也要跟随命令行文档，先指定其他根目录 %s', async explicit => {
  vi.useFakeTimers();
  const module = await treeLoader.loadTree();
  let release = () => {};
  const pending = new Promise<void>(resolve => { release = resolve; });
  const roots: unknown[] = [];
  const loader = vi.spyOn(treeLoader, 'loadTree').mockImplementation(async () => {
    await pending;
    return { ...module, FileTree: class extends module.FileTree {
      constructor(...args: ConstructorParameters<typeof module.FileTree>) {
        super(...args);
        roots.push(args[1]);
      }
    } };
  });
  try {
    if (explicit) vi.mocked(fileStat).mockResolvedValueOnce({ isDir: true, len: 0, modifiedMs: 100 });
    vi.mocked(cliTakePending).mockResolvedValueOnce(explicit ? ['C:\\old', 'C:\\docs\\first.txt'] : ['C:\\docs\\first.txt']);
    await startShell();
    expect(tabNames()).toEqual(['first.txt']);
    expect(roots).toEqual([]);
    release();
    await settle();
    expect(roots).toEqual([[{ path: 'C:\\docs', label: 'docs' }]]);
  } finally {
    release();
    loader.mockRestore();
  }
});

it.each([true, false])('首启欢迎页等参数交付后再决定是否显示，命令行带文档 %s', async withFile => {
  vi.useFakeTimers();
  const welcome = vi.fn();
  const create = lifecycle.createLifecycleGuard;
  const spy = vi.spyOn(lifecycle, 'createLifecycleGuard').mockImplementation(ctx => ({
    ...create(ctx), showWelcomeOnce: welcome,
  }));
  let deliver = (_paths: string[]) => {};
  vi.mocked(cliTakePending).mockImplementationOnce(() => new Promise(resolve => { deliver = resolve; }));
  try {
    await startShell();
    expect(welcome).not.toHaveBeenCalled();
    deliver(withFile ? ['C:\\first.txt'] : []);
    await settle();
    expect(welcome).toHaveBeenCalledTimes(withFile ? 0 : 1);
    expect(tabNames()).toEqual(withFile ? ['first.txt'] : []);
  } finally {
    deliver([]);
    await settle();
    spy.mockRestore();
  }
});

function firstMarkdown(): CliMarkdownPreview {
  const path = 'C:\\first.md';
  return {
    info: { path, len: 10, route: 'text', language: 'Markdown', modifiedMs: 100, readonly: false, binary: false },
    meta: {
      path, len: 10, encoding: { name: 'UTF-8', source: 'heuristic', verified: true },
      newline: 'lf', mixed: false, totalLines: 1, indexReady: true,
    },
    text: '# first\n\n\n',
  };
}

it('预读只交给正在打开的会话一次，挂载抛错、改名和关闭重开均清除旧正文', () => {
  const store = new DocumentSessionStore();
  const preview = firstMarkdown();
  const path = preview.info.path;
  const session = store.ensure(path);
  store.withCliPreview(preview, () => {
    expect(store.takeCliPreview(session)).toBe(preview);
    expect(store.takeCliPreview(session)).toBeUndefined();
  });
  expect(() => store.withCliPreview(preview, () => { throw new Error('mount failed'); })).toThrow('mount failed');
  expect(store.takeCliPreview(session)).toBeUndefined();
  store.withCliPreview(preview, () => {
    store.rename(path, 'renamed.md');
    expect(store.takeCliPreview(session)).toBeUndefined();
  });
  store.withCliPreview(preview, () => {
    const closed = store.ensure(path);
    store.dispose(path);
    const reopened = store.ensure(path);
    expect(store.takeCliPreview(closed)).toBeUndefined();
    expect(store.takeCliPreview(reopened)).toBeUndefined();
  });
});

it('冷启动只消费一次随参数交付的正文，再次打开会重新读取且会话不含正文', async () => {
  vi.useFakeTimers();
  const preview = firstMarkdown();
  vi.mocked(cliTakePending).mockResolvedValueOnce(preview);
  await startShell();
  await vi.waitFor(() => expect(document.querySelector('.md-prose h1')?.textContent).toBe('first'), { timeout: MODULE_LOAD_WAIT_MS });
  expect(cliTakePending).toHaveBeenCalledWith(true);
  expect(openFile).not.toHaveBeenCalled();
  expect(textOpen).not.toHaveBeenCalled();
  expect(textReadAll).not.toHaveBeenCalled();
  expect(JSON.stringify(shell.store.session())).not.toContain('# first');
  shell.store.closeByPath(preview.info.path);
  vi.mocked(openFile).mockResolvedValueOnce(preview.info);
  vi.mocked(textReadAll).mockResolvedValueOnce('# changed');
  shell.cli([preview.info.path]);
  await vi.waitFor(() => expect(document.querySelector('.md-prose h1')?.textContent).toBe('changed'), { timeout: MODULE_LOAD_WAIT_MS });
  expect(textReadAll).toHaveBeenCalledOnce();
  expect(textReadAll).toHaveBeenCalledWith(preview.info.path, 'UTF-8');
});

it.each(['restore', 'source', 'mismatch'])('接收冷开正文时复核工作台和路径，%s 走普通打开', async condition => {
  vi.useFakeTimers();
  const preview = firstMarkdown();
  if (condition === 'restore') vi.mocked(loadSession).mockResolvedValueOnce({
    tabs: [{ path: 'C:\\existing.txt', route: 'text', language: null, scroll: 0 }], activeIndex: 0,
  });
  if (condition === 'source') vi.mocked(settingsLoad).mockResolvedValueOnce({ mdDefaultMode: 'source', mdDefaultModeMigrated: true });
  if (condition === 'mismatch') preview.meta.path = 'C:\\other.md';
  vi.mocked(cliTakePending).mockResolvedValueOnce(preview);
  await startShell();
  expect(openFile).toHaveBeenCalledWith(preview.info.path);
  expect(tabNames()).toEqual(condition === 'restore' ? ['existing.txt', 'first.md'] : ['first.md']);
  expect(document.querySelector('.md-prose h1')).toBeNull();
});

it('交付后立即发现磁盘变更时，旧预读正文不能覆盖外部改写', async () => {
  vi.useFakeTimers();
  const preview = firstMarkdown();
  preview.info.modifiedMs = 50;
  vi.mocked(cliTakePending).mockResolvedValueOnce(preview);
  vi.mocked(textReadAll).mockResolvedValueOnce('# external');
  await startShell();
  await vi.waitFor(() => expect(document.querySelector('.md-prose h1')?.textContent).toBe('external'), { timeout: MODULE_LOAD_WAIT_MS });
  expect(textReadAll).toHaveBeenCalledWith(preview.info.path, 'UTF-8');
  expect(shell.dirtyPaths.get(preview.info.path)).not.toBe(true);
});
