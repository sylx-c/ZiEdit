// 渲染预览查找栏与编辑面的统一（2026-10 用户反馈）：统一 PM 面复用统一 FindBar（MarkdownFind），
// ▸ 展开替换 = 带当前查找词切源码形态并展开替换行（与源码同一查找体验）。渲染预览下 find.replace 由统一权限包装禁用。
import { required } from './required';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { shellSource, withOptionalCtx } from './shell-sources';

describe('渲染预览查找栏：▸ 替换引导', () => {
  it('接线契约：PM 面挂载把 ▸ 引导接到 切源码 + openReplace(当前词)；Ctrl+H 在即时渲染下带词切源码', () => {
    // 壳层拆分（006 T068–T070）后：挂载归 view-router，replaceViaSource 归 shell-menus，Ctrl+H 归 action-registry。
    const router = shellSource('adapters/text-markdown-adapters');
    const menus = shellSource('shell-menus');
    const actions = shellSource('action-registry');
    expect(router).toMatch(withOptionalCtx("new MarkdownSurface(host, path, kernel, () => ctx.chrome.replaceViaSource(tab, ctx.state.currentMarkdown?.needle ?? ''))"));
    const m = /function replaceViaSource\(tab: TabState, seed: string\): void \{[\s\S]*?\n {2}\}/.exec(menus);
    expect(m).toBeTruthy();
    expect(required(m)[0]).toContain("setMode(tab, 'edit')"); // 渲染预览无编辑面 → 切源码
    expect(required(m)[0]).toContain('currentView.openReplace(seed)'); // 带词展开替换行
    expect(shellSource('actions/file-edit-actions')).toMatch(withOptionalCtx("ctx.state.currentMarkdown?.path === t.path) ctx.chrome.replaceViaSource(t, ctx.state.currentMarkdown.needle)"));
    // 渲染预览（严格只读）下替换类动作由统一权限包装禁用；查找本身不受限
    expect(actions).toContain('const tab = ctx.state.activeTab();');
    expect(actions).toContain('if (!tab) return true;');
    expect(actions).toContain("(def.id === 'file.save' || ctx.state.modeOf(tab) !== 'md')");
    expect(actions).toContain('find\\.replace'); // 只拦替换类，不拦查找
    expect(actions).not.toContain('find\\.(?:replace|find)');
    // PM 面复用统一 FindBar（MarkdownFind）：传入 onRequestReplace 即显示 ▸ 引导入口（FindBar 自身用例锁），不另有独立 PreviewFind
    const find = readFileSync('src/markdown-view/pm/navigation.ts', 'utf8');
    expect(find).toMatch(/new FindBar\(\{[\s\S]*?onRequestReplace,/);
  });

  it('EditView.openReplace 支持外部带入查找词（seed 优先于选区）', () => {
    const edit = readFileSync('src/text-view/edit.ts', 'utf8');
    const m = edit.match(/openReplace\(seedText\?: string\): void \{[\s\S]*?\n {2}\}/);
    expect(m).toBeTruthy();
    expect(required(m)[0]).toContain('seedText');
    expect(required(m)[0]).toContain('findBar?.show(seed, true)');
  });
});
