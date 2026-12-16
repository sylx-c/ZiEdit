// @vitest-environment jsdom
// T008 [US1] 幻灯片接线测试。模块图 / 路由 / 会话等结构性接线用源码字符串或导出函数断言；
// 销毁与能力接入（010 T044）用真实路由的行为断言：经登记表单一释放、由活动描述给能力。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { shellSource } from './shell-sources';
import { TabStore } from '../src/common/state';
import { shell, settle, startShell } from './shell-behavior-harness';
import { fileStat, openFile, textRefresh } from '../src/common/ipc';
import type { OpenedInfo } from '../src/common/ipc';

/** 幻灯片替身：挂载完成由用例放行；destroy 记录调用次数，翻页 / 查找入口照真实接口。 */
const pptx = vi.hoisted(() => ({ made: [] as Array<{ path: string; destroy: ReturnType<typeof vi.fn>; stepPage: ReturnType<typeof vi.fn>; openFindBar: ReturnType<typeof vi.fn>; ready: boolean }>, mounts: [] as Array<() => void> }));
vi.mock('../src/pptx-view/view', () => ({
  PptxView: class {
    ready = false;
    destroy = vi.fn(() => { this.ready = false; });
    constructor(_host: HTMLElement, public path: string) { pptx.made.push(this); }
    mount(): Promise<void> { return new Promise<void>(resolve => { pptx.mounts.push(resolve); }); }
    setZoom(): void {}
    stepPage = vi.fn(); openFindBar = vi.fn(); findStep = vi.fn();
  },
}));

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel: string): string => readFileSync(join(root, rel), 'utf8');

function sliceBetween(src: string, start: string, end: string): string {
  const from = src.indexOf(start);
  const to = end ? src.indexOf(end, from + 1) : src.length;
  expect(from, `缺少锚点：${start}`).toBeGreaterThanOrEqual(0);
  expect(to, `缺少结束锚点：${end}`).toBeGreaterThan(from);
  return src.slice(from, to);
}

/** 去掉块注释与行注释，避免「本任务只扩枚举」之类说明把未实现的接线判成已实现。 */
function codeOnly(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
}

// ── 真实路由的辅助：假定时器下只让微任务，等到条件成立 ──
const availability = (id: string): unknown => shell.actions.availability(id);
const indexOf = (path: string): number => shell.store.tabs.findIndex((tab: { path: string }) => tab.path === path);
async function settleUntil(ready: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 100 && !ready(); i++) await settle();
  expect(ready(), what).toBe(true);
  await settle();
}
/** 路由桩按扩展名给出：.pptx → slides + Pptx，其余 → text。 */
const openInfo = (path: string): OpenedInfo => ({
  path, len: 10, modifiedMs: 100, route: path.endsWith('.pptx') ? 'slides' : 'text', language: path.endsWith('.pptx') ? 'Pptx' : null, readonly: false, binary: false,
});
/** 启动壳层并打开一个幻灯片标签，等到视图构造（挂载尚未完成，由用例放行）。 */
async function bootDeck(): Promise<void> {
  vi.useFakeTimers();
  try { await startShell(); } finally { /* 计时器模式由用例末尾恢复 */ }
  vi.mocked(openFile).mockImplementation(async path => openInfo(path));
  vi.mocked(fileStat).mockImplementation(async () => ({ len: 10, modifiedMs: 100, isDir: false }));
  vi.mocked(textRefresh).mockImplementation(async () => ({ len: 10, changed: false }));
  shell.cli(['C:\\decks\\brief.pptx']);
  await settleUntil(() => pptx.made.length === 1, '幻灯片视图应已构造');
}

beforeEach(() => { pptx.made.length = 0; pptx.mounts.length = 0; });
afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); });

describe('T008 pptx / dps 默认路由为 slides', () => {
  it('Rust kind_detect::ViewRoute 含 Slides，且 pptx / dps 默认路由为 slides（T014）', () => {
    const kind = read('src-tauri/src/kind_detect/mod.rs');
    const code = codeOnly(kind);
    expect(code).toMatch(/enum\s+ViewRoute[\s\S]*\bSlides\b/);
    const fast = sliceBetween(code, 'pub fn detect_fast', 'pub fn detect');
    const lang = sliceBetween(code, 'fn language_of', 'fn is_binary_ext');
    expect(lang).toMatch(/"pptx"\s*\|\s*"dps"\s*=>\s*"Pptx"/);
    expect(fast).toMatch(/ViewRoute::Slides/);
    // T014：默认路由映射必须把演示文稿语言判到 Slides，而不是落进 Text 兜底。
    expect(fast).toMatch(/Pptx[\s\S]{0,240}ViewRoute::Slides|ViewRoute::Slides[\s\S]{0,160}Pptx/);
  });

  it('前端扩展名镜像把 pptx / dps 路由到 slides，而不是 text（T014）', () => {
    const app = codeOnly(shellSource('document-session-service'));
    const mirror = sliceBetween(app, 'function routeForRenamedPath', '\n  }');
    expect(mirror).toMatch(/pptx:\s*'Pptx'/);
    expect(mirror).toMatch(/dps:\s*'Pptx'/);
    expect(mirror).toMatch(/route:\s*'slides'/);
    expect(mirror).toMatch(/\['pptx',\s*'dps'\]|pptx.*dps[\s\S]{0,80}slides|slides[\s\S]{0,80}pptx/);
  });
});

describe('T008 会话恢复保留 slides（FR-074）', () => {
  it('state.ts 白名单含 slides，restore 不把 slides 收编成 text', () => {
    const state = codeOnly(read('src/common/state.ts'));
    expect(state).toMatch(/t\.route === 'slides'/);
    const store = new TabStore();
    store.restore({
      tabs: [{ path: 'C:\\decks\\brief.pptx', route: 'slides', language: 'Pptx', scroll: 12 }],
      activeIndex: 0,
    });
    expect(store.active()?.route).toBe('slides');
    expect(store.active()?.language).toBe('Pptx');
  });
});

describe('T008 懒加载、挂载与销毁（T014）', () => {
  it('view-modules 为幻灯片视图提供动态 import 并返回真实模块，且不静态引入', () => {
    const modules = codeOnly(read('src/shell/view-modules.ts'));
    expect(modules).not.toMatch(/^import\s+[^;]*pptx-view\/view/m);
    expect(modules).toContain("import('../pptx-view/view')");
    expect(modules).toMatch(/PptxView|loadPptx/);
    expect(modules).not.toMatch(/class\s*\{\s*\}/);
    expect(modules).toContain("resetOnFailure(import('../pptx-view/view')");
  });

  it('view-router 有 slides 挂载分支、失败回退 text，销毁时调用 destroy（T014）', () => {
    const router = codeOnly(shellSource('view-router'));
    expect(router).toMatch(/tab\.route === 'slides'/);
    expect(router).toContain("tab.route === 'slides', mount: mediaAdapter('mountSlides')");
    const media = codeOnly(shellSource('adapters/document-media-adapters'));
    expect(media).toContain('instance.destroy()');
    const slidesBranch = sliceBetween(media, 'function mountSlides(', 'function mountProse(');
    expect(slidesBranch).toContain('mountActivityView(req, ctx.loadPptx');
    expect(slidesBranch).toContain('new mod.PptxView(');
    expect(slidesBranch).toMatch(/setRoute\(\s*(?:path|tab\.path)\s*,\s*'text'/);
    // 销毁不再按类型枚举（010 T044）：幻灯片经活动登记表单一释放——见下方「真实路由」用例
    const destroy = sliceBetween(codeOnly(shellSource('view-parking')), 'function destroyView', 'return {');
    expect(destroy).not.toMatch(/instanceof[^;\n]*PptxView/);
  });
});

describe('T008 动作 view.slides 与 view.pptxText（T014）', () => {
  it('动作已注册，并进入视图菜单', () => {
    const actions = codeOnly(shellSource('actions/view-appearance-actions'));
    expect(actions).toContain("id: 'view.slides'");
    expect(actions).toContain("id: 'view.pptxText'");
    expect(actions).toMatch(/view\.slides[\s\S]{0,500}setRoute\(\s*t\.path,\s*'slides',\s*\{\s*lock:\s*true\s*\}/);
    expect(actions).toMatch(/view\.pptxText[\s\S]{0,500}setRoute\(\s*t\.path,\s*'text',\s*\{\s*lock:\s*true\s*\}/);
    expect(actions).toMatch(/language === 'Pptx'[\s\S]{0,120}route !== 'slides'|route !== 'slides'[\s\S]{0,120}Pptx/);
    expect(actions).toMatch(/language === 'Pptx'[\s\S]{0,120}route === 'slides'|route === 'slides'[\s\S]{0,120}Pptx/);
    const menus = codeOnly(shellSource('menu-layout'));
    const viewMenu = sliceBetween(menus, "label: 'menu.viewF'", "label: 'menu.toolsF'");
    expect(viewMenu).toContain("action: 'view.slides'");
    expect(viewMenu).toContain("action: 'view.pptxText'");
  });

  it('幻灯片的能力来自活动描述，而不是落到 none：挂载完成后翻页 / 查找可用（T044）', async () => {
    await bootDeck();
    pptx.made[0].ready = true;
    pptx.mounts[0]();
    await settleUntil(() => shell.actions.isEnabled('tbpptx.next'), '幻灯片挂载完成后翻页应可用');
    expect(shell.actions.availability('find.find')).toEqual({ enabled: true });
    shell.actions.run('tbpptx.next');
    shell.actions.run('find.find');
    expect(pptx.made[0].stepPage).toHaveBeenCalledWith(1);
    expect(pptx.made[0].openFindBar).toHaveBeenCalledOnce();
  });
});

describe('T044 幻灯片经活动登记表接入壳层（真实路由）', () => {
  it('打开 .pptx 标签：挂载完成前幻灯片动作不点亮；挂载后可用；关闭只销毁一次，动作禁用并说明原因', async () => {
    await bootDeck();
    expect(shell.actions.isEnabled('tbpptx.next')).toBe(false);
    expect(availability('tbpptx.next')).toEqual({ enabled: false, reasonKey: 'action.busy' });
    pptx.made[0].ready = true;
    pptx.mounts[0]();
    await settleUntil(() => shell.actions.isEnabled('tbpptx.next'), '挂载完成后翻页应可用');
    shell.store.close(indexOf('C:\\decks\\brief.pptx'));
    await settle();
    expect(pptx.made[0].destroy).toHaveBeenCalledTimes(1);
    expect(availability('tbpptx.next')).toEqual({ enabled: false, reasonKey: 'action.noDocument' });
    expect(shell.store.tabs).toHaveLength(0);
  });

  it('切走再切回：切走释放一次，切回是新实例，旧实例不重复销毁', async () => {
    await bootDeck();
    pptx.made[0].ready = true;
    pptx.mounts[0]();
    await settleUntil(() => shell.actions.isEnabled('tbpptx.next'), '挂载完成后翻页应可用');
    shell.cli(['C:\\note.txt']);
    await settleUntil(() => shell.edit?.filePath === 'C:\\note.txt' && shell.edit.destroyed !== true, '源码标签应就位');
    expect(pptx.made[0].destroy).toHaveBeenCalledTimes(1);
    expect(availability('tbpptx.next')).toEqual({ enabled: false, reasonKey: 'action.unsupported' });
    shell.store.activate(indexOf('C:\\decks\\brief.pptx'));
    await settleUntil(() => pptx.made.length === 2, '切回应重新挂载幻灯片');
    pptx.made[1].ready = true;
    pptx.mounts[1]();
    await settleUntil(() => shell.actions.isEnabled('tbpptx.next'), '再次挂载后翻页应可用');
    expect(pptx.made[0].destroy).toHaveBeenCalledTimes(1);
    expect(pptx.made[1].destroy).not.toHaveBeenCalled();
    shell.actions.run('tbpptx.next');
    expect(pptx.made[1].stepPage).toHaveBeenCalledOnce();
    expect(pptx.made[0].stepPage).not.toHaveBeenCalled(); // 动作落在当前活动的那一份
  });
});

describe('T008 只读文本视图对 Pptx 走投影取行（FR-006 / T015）', () => {
  it('取行函数把 Pptx 接到 docxLines，相关守卫纳入 Pptx', () => {
    const text = codeOnly(read('src/text-view/view.ts'));
    const fetch = sliceBetween(text, 'private fetchLines', 'private host');
    expect(fetch).toMatch(/language === 'Pptx'[\s\S]{0,160}docxLines|docxLines[\s\S]{0,160}Pptx/);
    expect(fetch).not.toMatch(/language === 'Pptx'[\s\S]{0,80}textLines\(/);
    expect(text).toMatch(/language === 'Docx' \|\| this\.opts\.language === 'Pdf' \|\| this\.opts\.language === 'Pptx'/);
    const follow = sliceBetween(text, 'toggleFollow()', 'this.follow = true');
    expect(follow).toMatch(/Pptx/);
    const encoding = sliceBetween(text, 'setEncoding(name: string)', 'this.encoding = name');
    expect(encoding).toMatch(/Pptx/);
  });
});

describe('T008 幻灯片视图不进入启动模块图（T014）', () => {
  it('启动入口与壳层静态导入都不直接装入 pptx-view', () => {
    const entry = codeOnly(read('src/main.ts') + '\n' + read('index.html'));
    expect(entry).not.toContain('pptx-view');
    const shellFiles = ['app.ts', 'view-modules.ts', 'view-router.ts', 'action-registry.ts', 'shell-menus.ts'];
    for (const file of shellFiles) {
      const src = codeOnly(read(`src/shell/${file}`));
      const valueImports = [...src.matchAll(/^import\s+([^;]+?)\s+from\s+['"][^'"]*pptx-view\/view['"]/gm)]
        .map(match => match[1] ?? '');
      expect(valueImports.filter(clause => !clause.startsWith('type ')), `${file} 不得值导入幻灯片视图`).toEqual([]);
    }
    // T014：懒加载必须是动态 import，不能靠启动图里的静态值导入。
    expect(codeOnly(read('src/shell/view-modules.ts'))).toContain("import('../pptx-view/view')");
  });
});

describe('T008 外部修改后干净标签重新加载（FR-081）', () => {
  it('既有干净标签重载路径不按路由排除 slides（T014）', () => {
    const ops = codeOnly(read('src/shell/file-ops.ts'));
    const reload = sliceBetween(ops, 'reloadDocument', 'openPath:');
    expect(reload).toContain("currentViewKey = '\\u0000reload'");
    expect(reload).not.toMatch(/route !== 'slides'|route === 'slides'[\s\S]{0,40}return/);
    const registry = codeOnly(shellSource('external-change-controller'));
    const check = sliceBetween(registry, 'async function checkExternal', 'reg.add');
    expect(check).not.toMatch(/route === 'slides'[\s\S]{0,40}return|slides[\s\S]{0,40}skip/);
    // 重新进入标签走同一挂载入口：slides 分支必须存在，干净标签才会按既有逻辑重载后重挂。
    expect(codeOnly(shellSource('view-router'))).toMatch(/tab\.route === 'slides'/);
  });
});
