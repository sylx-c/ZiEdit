// 007 R5 v0.46：TabStore 行为 + shell 接线契约，关闭守卫不得回漂到切换链路。
// 壳层拆分（006 T068–T070）后：打开/关闭守卫/保存链归 file-ops，模式菜单归 shell-menus，
// 动作注册归 action-registry；各片段在其所属模块内取，模块内顺序断言保持。
import { describe, expect, it } from 'vitest';
import { TabStore } from '../src/common/state';
import { ViewActivity } from '../src/shell/view-lifecycle';
import { WYSIWYG_LIMIT } from '../src/common/mode';
import { shellSection, shellSource, shellSources, withOptionalCtx } from './shell-sources';

const app = shellSource('workbench-state');
const fileOps = shellSource('file-ops');
const menus = shellSource('shell-menus');
const actions = shellSource('actions/view-appearance-actions');
const section = shellSection;

describe('AC-007 切换免打扰', () => {
  it('activate / open / setRoute 同步直通且原标签仍在', () => {
    const store = new TabStore();
    const tab = (path: string) => ({ path, route: 'text' as const, language: 'Markdown', scroll: 0, bookmarks: [] });
    expect(store.open(tab('/a.md'))).toBe('new');
    const original = store.active();
    expect(store.open(tab('/b.md'))).toBe('new');
    store.activate(0);
    expect(store.active()).toBe(original);
    expect(store.open(tab('/a.md'))).toBe('activated');
    store.setRoute('/a.md', 'image');
    expect(store.active()?.route).toBe('image');
    expect(store.tabs).toHaveLength(2);
  });

  it('五个挂口均无切换守卫，打开与草稿直接执行', () => {
    for (const src of shellSources()) {
      expect(src).not.toMatch(/gateLeaveWysiwyg|confirmWysiwygSwitch/);
      expect(src).not.toMatch(/store\.(open|activate|setRoute)\s*=/);
    }
    expect(section(fileOps, 'openPath: async function openPath(', 'openFileIntoTab: async function openFileIntoTab('))
      .toMatch(withOptionalCtx('await ctx.docs.openFileIntoTab(path, line, opts)'));
    expect(section(shellSource('document-session-service'), 'function newDraft(', 'function captureDrafts(')).toContain('store.open(');
    expect(section(app, 'function setMode(', 'const activeTab')).not.toMatch(/confirm|discard|save\(/);
  });

  it('切走先保留 EditorBuffer 与脏标并写快照，关闭仍查 dirtyPaths', () => {
    // 换挂决策（maybeRenderView）随 006 T068 归 view-router：「先保留缓冲与脏标 → 写快照 → 销毁旧视图」的模块内顺序保持
    const mount = section(shellSource('view-parking'), 'function maybeRenderView(', 'function restoreSwitchAnchor(');
    expect(mount).toMatch(withOptionalCtx('ctx.docs.store.buffers.set(path, { state: snapshotEditorBufferState(ctx.state.currentView.view.state), dirty, scrollTop, anchor,'));
    expect(mount.indexOf('ctx.docs.store.buffers.set(')).toBeLessThan(mount.indexOf('destroyView()'));
    expect(mount).toMatch(withOptionalCtx('if (dirty) ctx.docs.writeSnapshot('));
    const close = section(fileOps, 'closeTabGuarded: async function closeTabGuarded(', 'saveTextAs: async function saveTextAs(');
    expect(close).toContain('ctx.docs.store.dirty.get(t0.path) === true');
    expect(close).toContain("mk($t('common.cancel')");
    // 「保存并关闭」与自动保存关闭都必须等 saveDirtyTab 的结果，只有 ok 才真正关闭
    expect(close).toMatch(/await ctx\.docs\.saveDirtyTab\(t0\.path\)/);
    expect(close).toMatch(/closeActionFor\(true, true, ok\) === 'close' \? discardAndClose\(\) : false/);
    expect(close).toMatch(/const ok = await ctx\.docs\.saveDirtyTab\(t0\.path\);\s+return ok \? discardAndClose\(\) : false;/);
    // 退出流的脏标签清单随 006 T068 归 lifecycle-guard
    expect(shellSource('lifecycle-guard')).toMatch(/const dirtyTabList = \(\)(?:: [\w[\]]+)? => ctx\.state\.store\.tabs\.filter\(\(t(?:: [\w]+)?\) => ctx\.docs\.store\.dirty\.get\(t\.path\) === true\)/);
    expect(shellSource('lifecycle-guard')).toMatch(withOptionalCtx('await ctx.docs.saveDirtyTab(tab.path)'));
    expect(section(fileOps, 'saveDirtyTab: async function saveDirtyTab(', 'promptRename: function promptRename('))
      .toMatch(/if \(ctx\.docs\.store\.buffers\.has\(path\)\)\s+return ctx\.docs\.saveBufferedTab\(path\);/);
    expect(section(fileOps, 'saveBufferedTab: async function saveBufferedTab(', 'saveDirtyTab: async function saveDirtyTab(')).toContain('serializeBufferedSave(');
  });

  it('IR 菜单使用 4MiB 闸（2026-11-25 曾下调为 512KiB，2026-11-26 所有者决定恢复），未知体量乐观放行，9MiB 禁入', () => {
    expect(WYSIWYG_LIMIT).toBe(4 * 1024 * 1024);
    expect(9 * 1024 * 1024 <= WYSIWYG_LIMIT).toBe(false);
    // 批1c：体量判决收口 mode.ts（menuWysiwygEligible）。未知 size 按 0 乐观放行——修 v53
    // 会话恢复异步窗口内 IR 菜单项被禁用（旧 ?? Infinity 与分屏 ?? 0 不对称，且与 modeOf、
    // IR 挂载守卫、disabled 原因键三处 ?? 0 口径不一）。超限由挂载守卫（textOpen 复核 +
    // WYSIWYG_LIMIT）权威拦截；真实文件默认形态恒为渲染预览（preview 阶梯），IR 从不是默认，
    // 故乐观放行只影响手动切换、不改默认。未知体量乐观口径的纯函数回归锁在 mode.test.ts。
    expect(section(app, 'const wysiwygEligible', 'const modeOf')).toContain('menuWysiwygEligible(tab.language, workbench.docs.store.sizes.get(tab.path))');
    // 010：菜单改经动作注册表取可用性，4 MiB 闸由动作 view.mdWysiwyg 自己持有（下一行断言）
    expect(section(menus, 'function mdModeMenuItems(', 'lineBatchMenuItems: function')).toContain('ctx.reg.availability(action)');
    expect(actions).toMatch(withOptionalCtx('enabled: () => isMdActive() && canRenderMarkdown()'));
    expect(actions).toMatch(/const canRenderMarkdown = \(\) => \{\s*const tab = ctx\.state\.activeTab\(\);\s*return !!tab && ctx\.state\.wysiwygEligible\(tab\);/);
  });

  it('打开时并行申请目录授权，本地图片取得授权后才生成地址，恢复路径仍等待授权', () => {
    const open = section(fileOps, 'openFileIntoTab: async function openFileIntoTab(', 'closeTabGuarded: async function closeTabGuarded(');
    const grant = open.indexOf('void zassetAllow(dirOf(info.path))');
    expect(grant).toBeGreaterThan(-1);
    expect(grant).toBeLessThan(open.indexOf('textOpen(info.path)'));
    expect(grant).toBeLessThan(open.indexOf('ctx.state.store.open('));
    expect(shellSource('image-ingest')).toContain('zassetAllow(path).then(() => zassetUrl(path))');
    expect(section(shellSource('document-session-service'), 'function ensureFileMeta(', '// ---- 草稿标签')).toContain('await zassetAllow(dirOf(info.path))');
    expect(section(shellSource('document-session-service'), 'function ensureFileMeta(', '// ---- 草稿标签')).toContain('if (workbench.state.activeTab()?.path === path) workbench.chrome.render()');
  });
});
// 脏的 CSV 表格视图离开时暂存、切回时恢复：未保存的单元格修改只存在于视图实例里，销毁即丢（2026-11-24 审查发现）。
// 010 US5：暂存改走活动登记表 park / reactivate，关闭只经登记表释放一次（不再有移交标志决定销毁权）。
it('脏 CSV 表格经活动登记表暂存：park 不销毁、reactivate 换新代次恢复、release 只释放一次', () => {
  const calls: string[] = [];
  const activity = new ViewActivity(() => 1);
  const entry = activity.open({
    tabKey: 'C:\\data.csv#text#csv', instance: {}, epoch: 1, providers: {},
    hooks: {
      release: () => { calls.push('release'); },
      park: () => { calls.push('park'); },
      resume: () => { calls.push('resume'); },
    },
  });
  expect(activity.activate(entry)).toBe(true);
  expect(activity.park(entry)).toBe(true); // 切走：登记表保留实例与编辑现场
  expect(calls).toEqual(['park']);
  expect(activity.current).toBeNull();
  expect(activity.liveCount).toBe(1);
  expect(activity.reactivate(entry, 1)).toBe(true); // 切回：原实例换新代次接管
  expect(calls).toEqual(['park', 'resume']);
  expect(activity.release(entry)).toBeUndefined();
  activity.release(entry); // 关闭后重复释放无副作用
  expect(calls).toEqual(['park', 'resume', 'release']);
  expect(activity.liveCount).toBe(0);
  // 壳层接线：暂存 / 恢复 / 关闭都走登记表，不再用移交标志决定销毁权
  const router = shellSource('view-parking');
  expect(router).not.toContain('csvParked');
  expect(router).toContain('ctx.state.activity.park(entry);');
  expect(router).toContain('ctx.state.activity.reactivate(p.activity, mountEpoch.value)');
  expect(router).toContain('ctx.state.activity.release(p.activity);');
});

// 006-r4 审查（壳层批次）的源码契约：都是只读审查里「无运行时失败路径」的可维护性项，用源码契约锁住不回漂。
describe('006-r4 审查修复的壳层源码契约', () => {
  it('S01-3：withEdit 回参与 tabs 遍历参数不退化为 any（EditView 方法改名、TabState 属性拼错时类型检查要报得出来）', () => {
    const src = shellSource('actions/file-edit-actions');
    expect(src).not.toMatch(/withEdit\(\(\w+: any\)/);
    expect(src).not.toMatch(/tabs\.(?:some|find|findIndex|filter|forEach)\(\(\w+: any\)/);
    // 对照：同一处写法确实还在（已抽离至 edit-surface-dispatch）
    expect(shellSource('actions/edit-surface-dispatch')).toMatch(/withEdit\(\(?v\)? => v\.cm(?:Undo|Paste)\(\)\)/);
    expect(shellSource('external-change-controller')).toMatch(/tabs\.some\(\(t\) => t\.path === path\)/);
  });

  it('S02-2：maybeRenderView 不留只剩注释的空 if 块（条件式看着像漏了离开守卫）', () => {
    expect(shellSource('view-parking')).not.toMatch(/\{(?:\s|\/\*[\s\S]*?\*\/)*\}/);
  });

  it('S02-7：标签键盘导航的目标下标不用嵌套三元', () => {
    const src = shellSource('tabbar');
    expect(src).not.toMatch(/event\.key === 'Home' \? 0 : event\.key === 'End'/);
    expect(src).toContain("if (event.key === 'Home') next = 0;");
    expect(src).toContain("else if (event.key === 'End') next = count - 1;");
  });
});
