// @vitest-environment jsdom
import { required } from './required';
import { afterEach, expect, it, vi } from 'vitest';
import { shell, startShell, settle } from './shell-behavior-harness';
import { buildMenus } from '../src/shell/app';
import type { MenuEntry } from '../src/shell/chrome';
import { CompareView } from '../src/compare-view/view';
import { compareOpen, fileStat } from '../src/common/ipc';
import { normalizeSaveDialog, encodeConvertDialog, sameSavePath } from '../src/shell/panels';
import { t } from '../src/common/i18n';
const flush = async () => { for (let i = 0; i < 8; i++) await Promise.resolve(); };
let view: CompareView | undefined;
afterEach(() => { view?.destroy(); view = undefined; document.body.innerHTML = ''; vi.useRealTimers(); vi.clearAllMocks(); });
const result = () => ({ binary: false, inputState: { aMtimeMs: 1, aSize: 1, bMtimeMs: 1, bSize: 1 }, blocks: [], metaA: { path: '/a', len: 1, lines: 0 }, metaB: { path: '/b', len: 1, lines: 0 }, encMarksA: [], encMarksB: [], degraded: false });
const create = (onClose = vi.fn(), readOnly = false, flash = vi.fn()) => {
  const host = document.createElement('div'); document.body.append(host);
  view = new CompareView(host, '/a', '/b', { onClose, onStatus: vi.fn(), flash, isReadOnly: () => readOnly });
  return host;
};
it('注册表接入编码另存与大纲，编码另存受只读闸约束；三连另存与书签不再进顶层菜单', async () => {
  // 壳层拆分（006 T070）：动作定义与只读统一包装在 action-registry。
  await startShell();
  await settle();
  for (const id of ['edit.normalize', 'edit.nlSave', 'edit.encSave', 'view.outline']) {
    expect(shell.actions.get(id), id).toBeTruthy();
  }
  shell.actions.run('view.readOnly');
  expect(shell.actions.isEnabled('edit.encSave')).toBe(false);
  shell.actions.run('view.readOnly');
  // 三连另存（规范化 / 编码 / 换行）只走命令面板；书签已随行书签功能下线——都不再进顶层菜单。
  const menus = buildMenus(() => [], () => false, { docx: () => false, pptx: () => false });
  const ids: string[] = [];
  const walk = (entries: MenuEntry[]): void => {
    for (const en of entries) {
      if (en.action) ids.push(en.action);
      if ('children' in en && en.children) walk(en.children());
    }
  };
  for (const m of menus) walk(m.entries());
  for (const id of ['edit.normalize', 'edit.nlSave', 'edit.encSave', 'nav.prevBookmark', 'nav.nextBookmark']) {
    expect(ids, id).not.toContain(id);
  }
});
it('路径规范化拒绝同源目标', () => {
  expect(sameSavePath('C:\\a\\b.txt', 'c:/a/./x/../b.txt')).toBe(true);
  expect(sameSavePath('/a/b', '/a/c')).toBe(false);
});
for (const kind of ['normalize', 'encoding']) {
  const dialog = (readOnly: boolean, error: (s: string) => void) => kind === 'normalize'
    ? normalizeSaveDialog({ path: '/a', title: '', flash: vi.fn(), isReadOnly: () => readOnly, onError: error })
    : encodeConvertDialog({ path: '/a', fromEnc: 'UTF-8', title: '', flash: vi.fn(), isReadOnly: () => readOnly, onError: error });
  it(`${kind} 对话框只读拒绝且不弹保存`, async () => {
    const error = vi.fn(); const body = dialog(true, error);
    (body.querySelector('.primary') as HTMLButtonElement).click(); await flush();
    expect(error).toHaveBeenCalled(); expect(shell.saveDialog).not.toHaveBeenCalled();
  });
  it(`${kind} 对话框同源目标不写盘`, async () => {
    shell.saveDialog.mockResolvedValue('/./a'); const error = vi.fn(); const body = dialog(false, error);
    (body.querySelector('.primary') as HTMLButtonElement).click(); await flush();
    await vi.waitFor(() => expect(error).toHaveBeenCalled());
    expect(shell.saveDialog).toHaveBeenCalledTimes(1);
  });
}
it('二进制输入不渲染文本差异（提示后仅保留关闭）', async () => {
  vi.mocked(compareOpen).mockResolvedValue({ ...result(), binary: true, blocks: [{ kind: 'replace', aStart: 1, aEnd: 1, bStart: 1, bEnd: 1 }] } as never);
  const flash = vi.fn();
  const host = create(undefined, false, flash); await flush();
  expect(host.querySelector('.cmp-row')).toBeNull();
  expect(flash).toHaveBeenCalledWith(t('cmp.binaryRouted'));
  expect([...host.querySelectorAll('button')].map(b => b.textContent)).toEqual([t('common.close')]);
});
it('双端 stat 变化出现重比入口，点击重新打开相同路径', async () => {
  vi.useFakeTimers(); vi.mocked(compareOpen).mockResolvedValue(result() as never); vi.mocked(fileStat).mockResolvedValue({ modifiedMs: 2, len: 1 } as never);
  const host = create(undefined, true); await flush();
  expect([...host.querySelectorAll('button')].find(b => b.textContent === t('act.encSave'))?.disabled).toBe(true);
  await vi.advanceTimersByTimeAsync(2000);
  const reload = required([...host.querySelectorAll('button')].find(b => b.textContent === t('cmp.inputsChanged')));
  expect(reload).toBeTruthy(); reload.click(); await flush(); expect(compareOpen).toHaveBeenCalledTimes(2);
});
it('加载期取消关闭并丢弃迟到结果', async () => {
  const { promise, resolve } = Promise.withResolvers<Awaited<ReturnType<typeof compareOpen>>>(); vi.mocked(compareOpen).mockReturnValue(promise);
  const close = vi.fn(); const host = create(close);
  const cancel = [...host.querySelectorAll('button')].find(b => b.textContent === t('common.cancel')) as HTMLButtonElement;
  cancel.click();
  resolve(result() as never); await flush(); expect(close).toHaveBeenCalledOnce(); expect(host.children.length).toBe(0);
});
