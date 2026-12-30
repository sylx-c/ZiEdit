import { describe, expect, it } from 'vitest';
import { TabStore } from '../src/common/state';
import { shellSection, shellSource, withOptionalCtx } from './shell-sources';

const app = shellSource('workbench-state');

describe('草稿会话持久化', () => {
  it.each(['正文\n第二行 中文', ''])('保存并恢复草稿正文 %j', content => {
    const source = new TabStore();
    source.open({ path: 'draft://1', route: 'text', language: null, scroll: 0, draftContent: content });
    const restored = new TabStore();
    expect(restored.restore(JSON.parse(JSON.stringify(source.session())))).toBe(1);
    expect(restored.active()?.draftContent).toBe(content);
    expect(typeof restored.active()?.draftContent === 'string').toBe(true);
  });

  it('旧会话兼容，真实文件不恢复内嵌正文', () => {
    const restored = new TabStore();
    restored.restore({ tabs: [
      { path: 'draft://1', route: 'text', language: null, scroll: 0 },
      { path: 'C:\\file.txt', route: 'text', language: null, scroll: 0, draftContent: 'not a draft' },
    ], activeIndex: 0 });
    expect(restored.tabs.every(tab => tab.draftContent === undefined)).toBe(true);
  });

  it('恢复接入正文与脏标，定期保存、命名会话和退出捕获最新正文', () => {
    expect(shellSource('document-session-service')).toContain('documents.drafts.set(t.path, t.draftContent)');
    expect(shellSource('document-session-service')).toContain('documents.dirty.set(t.path, true)');
    // 源码面的起始脏标：从 PM 富文本面切回时带入内核的脏标（在构造这一刻读）；
    // 草稿内嵌正文 / 恢复快照的脏标语义不变。（源码面挂载归 view-router。）
    expect(shellSource('adapters/text-markdown-adapters')).toContain("rich.kernel.dirty : undefined)");
    expect(shellSource('adapters/text-markdown-adapters')).toContain("?? (fromTable !== undefined || !!recovered || (tab.path.startsWith('draft://') && typeof tab.draftContent === 'string'))");
    expect(app).toContain('saveSession(workbench.docs.captureDrafts(s))');
    const guard = shellSource('lifecycle-guard');
    expect(guard).toMatch(withOptionalCtx('const session = ctx.docs.captureDrafts(ctx.state.store.session())'));
    // 退出流（2026-11-25 审查修复后）：先结算会话写（写失败弹确认，由用户决定仍要退出还是留下），
    // 决定退出后才清崩溃恢复快照并 destroy——顺序必须是「会话写 → 清快照 → destroy」
    expect(guard).toMatch(withOptionalCtx('ctx.state.blockSessionWrite ? Promise.resolve(true) : saveSession(session)'));
    expect(guard).toMatch(/await recoveryClear\(\)\.catch\(\(\) => undefined\);\s*await getCurrentWindow\(\)\.destroy\(\);/);
    expect(app).toContain('if (blockSessionWrite) return;');
  });

  it('设置保存刷新工具栏，不可见字符切换接入编辑面而非 IR', () => {
    // 设置面板的保存回调随 006 T068 归 app-dialogs（openSettings）。
    const save = shellSection(shellSource('app-dialogs'), 'save: next => {', '\n      },\n    };');
    expect(save).toContain('const picked = next.language && next.language !== effectiveLang ? next.language : undefined;');
    expect(save).toContain('switchLanguage(picked, {');
    expect(save).toContain('refreshViewCommands();');
    // 「不可见字符」动作随 006 T070 归 action-registry；「view.invisible → view.wrap」的注册先后即模块内顺序。
    const invisible = shellSection(shellSource('actions/view-appearance-actions'), "id: 'view.invisible', label:", "id: 'view.wrap', label:");
    // 010：经活动实例的结构入口执行，入口存在与否即该视图是否支持（不再 instanceof 认具体类）
    expect(invisible).toContain("hasMethod('setInvisibleVisible')");
    expect(invisible).toContain("callMethod('setInvisibleVisible', ctx.state.settings.showInvisible === true)");
    expect(invisible).not.toContain('LivePreviewView');
  });
});
