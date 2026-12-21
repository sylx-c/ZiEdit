// @vitest-environment jsdom
// S06-3（006-r4 审查）：退出时会话写失败不得把用户锁在窗口里。修前 saveSession 一 reject 就不 destroy——
// 用户只能强杀进程（下次启动还被当成异常退出），状态栏只闪一条原始错误串，而 recoveryClear 已抢先发出。
// 修后：会话写结算 → （失败则弹确认：仍要退出 / 留下）→ 清崩溃恢复快照 → destroy。
import { required } from './required';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  closeHandler: null as null | ((event: { preventDefault(): void }) => void),
  destroy: vi.fn(async () => undefined), hide: vi.fn(async () => undefined),
  saveSession: vi.fn(), recoveryClear: vi.fn(), flash: vi.fn(), trayAvailable: vi.fn(),
}));

vi.mock('@tauri-apps/api/window', () => ({
  getCurrentWindow: () => ({
    onCloseRequested: async (cb: (event: { preventDefault(): void }) => void) => { mocks.closeHandler = cb; return () => {}; },
    onResized: async () => () => {}, isMaximized: async () => false,
    destroy: mocks.destroy, hide: mocks.hide,
  }),
}));
vi.mock('@tauri-apps/api/event', () => ({ listen: async () => () => {} }));
vi.mock('../src/common/ipc', () => ({
  fileStat: vi.fn(), saveSession: mocks.saveSession,
  recoveryList: vi.fn(async () => ({ crashed: false, items: [] })), recoveryRead: vi.fn(),
  recoveryDiscard: vi.fn(async () => undefined), recoveryClear: mocks.recoveryClear,
  trayAvailable: mocks.trayAvailable,
}));
vi.mock('../src/shell/chrome', async importOriginal => ({ ...await importOriginal<typeof import('../src/shell/chrome')>(), flash: mocks.flash }));

import { createLifecycleGuard, type LifecycleGuardCtx } from '../src/shell/lifecycle-guard';
// 仅类型导入：运行时该模块已被 vi.mock 替换，不会引入真实实现
import type { SessionState } from '../src/common/ipc';
import { t } from '../src/common/i18n';

const flush = async (): Promise<void> => { for (let i = 0; i < 30; i++) await Promise.resolve(); };
const clickText = (selector: string, text: string): void => {
  const el = [...document.querySelectorAll<HTMLElement>(selector)].find(node => node.textContent === text);
  if (!el) throw new Error(`Missing ${selector}: ${text}`);
  el.click();
};

let ctx: LifecycleGuardCtx;
/** 关闭按钮行为默认直接退出（绕开「退出还是托盘」选择框），直接走 exitNow。 */
async function boot(blockSessionWrite = false, closeBehavior: 'exit' | 'tray' = 'exit', settle = false,
  table?: { paths: string[]; confirm(path: string): boolean }): Promise<void> {
  (window as unknown as { __TAURI_INTERNALS__?: object }).__TAURI_INTERNALS__ = {};
  const session = {
    activeTab: () => null, blockSessionWrite: blockSessionWrite, captureDrafts: (s: SessionState) => s, currentViewKey: '',
    dirtyPaths: { get: () => undefined, delete: vi.fn(), clear: vi.fn() },
    editorBuffers: { delete: vi.fn() }, modeMap: new Map(), newDraft: vi.fn(), openPath: vi.fn(),
    recoveryPending: { set: vi.fn(), delete: vi.fn(), clear: vi.fn() },
    saveDirtyTab: vi.fn(async () => true), saveTimer: undefined,
    settings: { closeBehavior }, settingsSave: vi.fn(),
    store: { tabs: table?.paths.map(path => ({ path })) ?? [], session: () => ({ tabs: [], activeIndex: 0 }) },
  };
  ctx = {
    state: { ...session, saveSettings: session.settingsSave },
    docs: {
      ...session,
      confirmTableInput: table?.confirm,
      store: { dirty: session.dirtyPaths, buffers: session.editorBuffers, recovery: session.recoveryPending },
    },
  } as unknown as LifecycleGuardCtx;
  await createLifecycleGuard(ctx).installCloseGuard();
  if (settle) await flush(); // 托盘可用性是启动时异步问的：需要时等它落定再点关闭
  const preventDefault = vi.fn();
  required(mocks.closeHandler)({ preventDefault });
  expect(preventDefault).toHaveBeenCalledOnce(); // 判决统一在守卫内，销毁只走 exitNow
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.saveSession.mockResolvedValue(undefined);
  mocks.recoveryClear.mockResolvedValue(undefined);
  mocks.trayAvailable.mockResolvedValue(true);
});

it('表格还在组词时即使没有脏标也中止退出，输入确认后再判定', async () => {
  const confirm = vi.fn((path: string) => path !== 'pending.tsv');
  await boot(false, 'exit', false, { paths: ['other.csv', 'pending.tsv'], confirm });
  await flush();
  expect(confirm.mock.calls).toEqual([['other.csv'], ['pending.tsv']]);
  expect(mocks.saveSession).not.toHaveBeenCalled();
  expect(mocks.recoveryClear).not.toHaveBeenCalled();
  expect(mocks.destroy).not.toHaveBeenCalled();
  confirm.mockReturnValue(true);
  required(mocks.closeHandler)({ preventDefault: vi.fn() });
  await flush();
  expect(mocks.destroy).toHaveBeenCalledOnce();
});
afterEach(() => {
  delete (window as unknown as { __TAURI_INTERNALS__?: object }).__TAURI_INTERNALS__;
  document.body.replaceChildren();
});

it('会话写成功：不弹窗，清崩溃恢复快照后退出（快照在会话写结算之后才清）', async () => {
  let finish!: () => void;
  mocks.saveSession.mockImplementation(() => new Promise<void>(resolve => { finish = resolve; }));
  await boot();
  await flush();
  expect(mocks.recoveryClear).not.toHaveBeenCalled(); // 会话还在写：不抢先清快照
  expect(mocks.destroy).not.toHaveBeenCalled();
  finish();
  await flush();
  expect(document.querySelector('.ov-mask')).toBeNull();
  expect(mocks.recoveryClear).toHaveBeenCalledOnce();
  expect(mocks.destroy).toHaveBeenCalledOnce();
});

it('会话写失败：弹确认说明后果；选「仍要退出」→ 清快照 → 退出，不再只剩一条原始错误串', async () => {
  mocks.saveSession.mockRejectedValue(new Error('disk full'));
  await boot();
  await flush();
  // 修前：走到这里窗口不关，只在状态栏闪 "Error: disk full"
  expect(mocks.destroy).not.toHaveBeenCalled();
  expect(mocks.recoveryClear).not.toHaveBeenCalled(); // 用户还没决定：不能先把快照清掉
  const dialog = document.querySelector<HTMLElement>('.ov-mask');
  expect(dialog?.textContent).toContain(t('exit.sessionFailTitle'));
  expect(dialog?.textContent).toContain('disk full');
  clickText('.ov-mask .dlg-btn', t('exit.exitAnyway'));
  await flush();
  expect(document.querySelector('.ov-mask')).toBeNull();
  expect(mocks.recoveryClear).toHaveBeenCalledOnce(); // 正常退出仍必须清快照（否则下次启动被当成异常退出）
  expect(mocks.destroy).toHaveBeenCalledOnce();
  expect(mocks.flash).not.toHaveBeenCalled();
});

it('会话写失败：选「取消」→ 留在应用，不清快照、不退出（可先排除原因再退）', async () => {
  mocks.saveSession.mockRejectedValue(new Error('disk full'));
  await boot();
  await flush();
  clickText('.ov-mask .dlg-btn', t('common.cancel'));
  await flush();
  expect(document.querySelector('.ov-mask')).toBeNull();
  expect(mocks.recoveryClear).not.toHaveBeenCalled();
  expect(mocks.destroy).not.toHaveBeenCalled();
  // 再点一次关闭：重新尝试写会话，这次成功照常退出
  mocks.saveSession.mockResolvedValue(undefined);
  required(mocks.closeHandler)({ preventDefault: vi.fn() });
  await flush();
  expect(mocks.saveSession).toHaveBeenCalledTimes(2);
  expect(mocks.destroy).toHaveBeenCalledOnce();
});

it('清快照自身失败（配置目录只读）也不挡退出', async () => {
  mocks.recoveryClear.mockRejectedValue(new Error('read-only'));
  await boot();
  await flush();
  expect(mocks.destroy).toHaveBeenCalledOnce();
});

it('会话不可读（blockSessionWrite）时不写会话，照常清快照并退出', async () => {
  await boot(true);
  await flush();
  expect(mocks.saveSession).not.toHaveBeenCalled();
  expect(document.querySelector('.ov-mask')).toBeNull();
  expect(mocks.recoveryClear).toHaveBeenCalledOnce();
  expect(mocks.destroy).toHaveBeenCalledOnce();
});

it('系统托盘不可用：即使偏好「最小化到托盘」也直接退出，绝不把窗口藏起来', async () => {
  mocks.trayAvailable.mockResolvedValue(false);
  await boot(false, 'tray', true);
  await flush();
  expect(mocks.hide).not.toHaveBeenCalled();
  expect(mocks.recoveryClear).toHaveBeenCalledOnce();
  expect(mocks.destroy).toHaveBeenCalledOnce();
});

it('系统托盘可用：偏好「最小化到托盘」照旧隐藏窗口，不写会话不清快照', async () => {
  await boot(false, 'tray', true);
  await flush();
  expect(mocks.hide).toHaveBeenCalledOnce();
  expect(mocks.saveSession).not.toHaveBeenCalled();
  expect(mocks.recoveryClear).not.toHaveBeenCalled();
  expect(mocks.destroy).not.toHaveBeenCalled();
});
