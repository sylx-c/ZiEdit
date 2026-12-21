// @vitest-environment jsdom
// 验收缺陷 D1 回归：settingsLoad 解析为 null（后端 settings.json 缺失时曾返回 null）
// 时启动序列不得崩溃，tabbar/工具栏照常渲染。
// 验收缺陷 D2 回归：render() 编辑分支必须兜底 currentEncoding 失败（文件被删后的
// 会话恢复/标签切换曾产生未处理 Promise 拒绝"无法确定原编码"）。
import { required } from './required';
import { expect, it, vi } from 'vitest';
import { shell, startShell, settle } from './shell-behavior-harness';
import { EditorState } from '@codemirror/state';
import { DEFAULT_SETTINGS, settingsLoad } from '../src/common/ipc';
import { shellSource, withOptionalCtx } from './shell-sources';

it('settingsLoad 返回 null 不阻断启动（D1 回归）', async () => {
  (settingsLoad as unknown as ReturnType<typeof vi.fn>).mockResolvedValueOnce(null);
  shell.realToolbar = true;
  try {
    await startShell(); // 修复前：boot 在 loadedSettings.s3Credentials 处抛 TypeError
    expect(shell.actions).toBeTruthy();
    expect(document.querySelectorAll('#toolbar button').length).toBeGreaterThan(0);
    // null 不得污染合并后的设置（DEFAULT_SETTINGS 兜底，含一次性迁移标记）
    expect(shell.getSettings()).toEqual({ ...DEFAULT_SETTINGS, mdDefaultModeMigrated: true });
  } finally {
    shell.realToolbar = false;
  }
});

it('settingsLoad 返回非对象（历史坏文件：整份被写成字符串 / 标量）不阻断启动', async () => {
  (settingsLoad as unknown as ReturnType<typeof vi.fn>).mockResolvedValueOnce('{"fontSize":14}');
  shell.realToolbar = true;
  try {
    await startShell(); // 修复前：boot 在 's3Credentials' in legacySettings 处抛 TypeError
    expect(shell.actions).toBeTruthy();
    expect(document.querySelectorAll('#toolbar button').length).toBeGreaterThan(0);
    expect(shell.getSettings()).toEqual({ ...DEFAULT_SETTINGS, mdDefaultModeMigrated: true });
  } finally {
    shell.realToolbar = false;
  }
});

it('启动后保留用户关闭定时快照的 0 秒设置', async () => {
  vi.mocked(settingsLoad).mockResolvedValueOnce({ ...DEFAULT_SETTINGS, autoSaveSec: 0 });
  await startShell();
  expect(shell.getSettings().autoSaveSec).toBe(0);
});

it('render 编辑分支兜底 currentEncoding 失败（D2 回归）', () => {
  // 挂载分支随 006 T068 归 view-router：编辑面挂载在读取编码失败时兜底 UTF-8。
  expect(shellSource('adapters/text-markdown-adapters')).toMatch(withOptionalCtx("ctx.docs.currentEncoding(tab.path).catch(() => 'UTF-8')"));
});

it('非 Markdown 文本切标签：切回复用暂存的同一编辑面（不重挂、不重读）', async () => {
  await startShell();
  const path = 'C:\\work\\first.txt';
  shell.store.open({ path, route: 'text', language: 'JavaScript', scroll: 0 });
  await settle();
  const first = shell.edit;
  first.view = { state: EditorState.create({ doc: 'first' }), scrollDOM: { scrollTop: 0 }, requestMeasure: vi.fn() };
  shell.store.open({ path: 'C:\\work\\second.txt', route: 'text', language: 'JavaScript', scroll: 0 });
  await settle();
  const second = shell.edit;
  expect(second).not.toBe(first);
  expect(first.destroyed).toBe(false); // 切走只暂存
  shell.store.activate(shell.store.tabs.findIndex((tab: { path: string }) => tab.path === path));
  await settle();
  expect(shell.edit).toBe(second); // 未构造新编辑面
  expect(first.destroyed).toBe(false);
  expect(first.view.requestMeasure).toHaveBeenCalled(); // 恢复显示后重测
  expect(second.destroyed).toBe(true); // 第二个替身没有就绪的编辑器（无 view）：不暂存，切走即销毁
});

it('非 Markdown 文本切标签后向重挂编辑面恢复选区与滚动（暂存失效时走缓冲重挂）', async () => {
  await startShell();
  const path = 'C:\\work\\first.txt';
  shell.store.open({ path, route: 'text', language: 'JavaScript', scroll: 0 });
  await settle();
  const state = EditorState.create({ doc: 'first\nsecond\nthird', selection: { anchor: 2, head: 9 } });
  // 编辑面替身提供真实 CM 状态；断言跨标签重挂实际收到同一状态与滚动值。
  shell.edit.view = { state, scrollDOM: { scrollTop: 237 }, requestMeasure: vi.fn() };
  shell.store.open({ path: 'C:\\work\\second.txt', route: 'text', language: 'JavaScript', scroll: 0 });
  await settle();
  shell.tabLock.add(path); // 影响视图构造的设置在暂存期间变化 → 暂存作废，按缓冲重挂
  shell.store.activate(shell.store.tabs.findIndex((tab: { path: string }) => tab.path === path));
  await settle();
  // 暂存失效后按缓冲重挂：view-router 组装的缓冲记录携带整个 CM 状态与滚动值（替身 opts 里按 unknown 传递，这里恢复它的形状）
  const buffer = shell.edit.opts.buffer as { state: EditorState; scrollTop: number };
  expect(buffer.state).toBe(state);
  expect(buffer.state.selection.main.anchor).toBe(2);
  expect(buffer.state.selection.main.head).toBe(9);
  expect(buffer.scrollTop).toBe(237);
});

it('重载/切码哨兵换挂不得把旧缓冲写回恢复挂起（D3+F1 回归）', () => {
  // 换挂决策（maybeRenderView）随 006 T068 归 view-router
  const router = shellSource('view-parking');
  // 哨兵分支（reload=丢弃重读；enc=按新编码重读，F1 同语义）必须先于缓冲保留钩子，
  // 且不调用 saveDirtyIfAny/writeSnapshot——否则旧解码缓冲复活，切码表面生效实则未换码。
  const m = router.match(/if \(ctx\.state\.currentViewKey\.startsWith\('\\u0000reload'\) \|\| ctx\.state\.currentViewKey\.startsWith\('\\u0000enc'\)\) \{\s*([\s\S]*?)\s*\} else if/);
  expect(m).toBeTruthy();
  expect(required(m)[1]).toContain('ctx.docs.store.recovery.delete');
  expect(required(m)[1]).not.toContain('saveDirtyIfAny');
  expect(required(m)[1]).not.toContain('writeSnapshot');
});
