// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
// 替身模块先于被替身的模块导入：ipc 的 mock 登记在替身里，晚导入会拿到真实模块
import { shell, startShell } from './shell-behavior-harness';
import { favoritesList, type FavoritesView } from '../src/common/ipc';
import { normalizeFavorites } from '../src/shell/sidebar-host';

afterEach(() => vi.restoreAllMocks());

type Entry = FavoritesView['items'][number];
const entry = (path: string, isDir = false): Entry => ({ path, isDir });
/** 形状诊断日志的口径：console.warn('list_shape', '<列表>:<形状>')。 */
function shapeWarnings(warn: { mock: { calls: unknown[][] } }, prefix: string): unknown[][] {
  return warn.mock.calls.filter(call => call[0] === 'list_shape' && String(call[1]).startsWith(prefix));
}

it('返回体符合契约 { items, groups }：原样使用（数组引用不变），不记诊断', () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const view: FavoritesView = {
    items: [entry('/docs/a.md')],
    groups: [{ name: '工作', items: [entry('/proj/src', true)] }],
  };
  const normalized = normalizeFavorites(view);
  expect(normalized).toEqual(view);
  expect(normalized.items).toBe(view.items);
  expect(normalized.groups).toBe(view.groups);
  expect(warn).not.toHaveBeenCalled();
});

it('返回体整体不符（数组 / null / 非对象 / 缺字段）：归一成安全空集，不抛错', () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const empty = { items: [], groups: [] };
  // 返回体是裸数组时，旧实现在 favs.items 上抛 TypeError，整次刷新落进 recents_load
  expect(normalizeFavorites([])).toEqual(empty);
  expect(normalizeFavorites([{ path: '/docs/a.md', isDir: false }])).toEqual(empty);
  expect(normalizeFavorites(null)).toEqual(empty);
  expect(normalizeFavorites(undefined)).toEqual(empty);
  expect(normalizeFavorites('oops')).toEqual(empty);
  expect(normalizeFavorites({ items: [entry('/docs/a.md')] })).toEqual(empty);
  expect(normalizeFavorites({ groups: [{ name: '工作', items: [] }] })).toEqual(empty);
  expect(normalizeFavorites({ items: null, groups: 'x' })).toEqual(empty);
  // 每一种坏形状都留下一条诊断（数组、null、非对象、缺字段各自成键）
  expect(shapeWarnings(warn, 'favorites:').length).toBeGreaterThanOrEqual(3);
});

it('条目或分组残缺：坏条目被剪掉，好条目保留；同一个坏形状的诊断只记一次', () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const good = entry('/docs/keep.md');
  const raw = {
    items: [good, null, { path: '/no-isdir' }, { isDir: true }, 'str'],
    groups: [null, { name: 7, items: [] }, { name: 'no-items' }, { name: '工作', items: [good, { path: 1 }] }],
  } as unknown as FavoritesView;
  expect(normalizeFavorites(raw)).toEqual({ items: [good], groups: [{ name: '工作', items: [good] }] });
  // 刷新在启动、打开、保存、聚焦时反复触发：同一个坏形状再出现也不重复告警
  normalizeFavorites({ items: [{ path: '/b.md' }], groups: [] });
  normalizeFavorites({ items: [], groups: [{ name: 'x' }] });
  expect(shapeWarnings(warn, 'favorites:malformed-entries')).toHaveLength(1);
});

it('工作台启动时 favoritesList 返回数组：侧栏加载不报 recents_load，诊断至多一次', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.mocked(favoritesList).mockResolvedValue([] as unknown as FavoritesView);
  await startShell();
  expect(favoritesList).toHaveBeenCalled();
  expect(warn.mock.calls.filter(call => call[0] === 'recents_load')).toHaveLength(0);
  expect(shapeWarnings(warn, 'favorites:root:array').length).toBeLessThanOrEqual(1);
  expect(warn.mock.calls.filter(call => String(call[0]).includes('启动侧栏加载失败'))).toHaveLength(0);
  expect(shell.tree).toBeTruthy();
});
