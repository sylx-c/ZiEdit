// 菜单结构（六个菜单）+ 收敛断言：
// 远程全链路删除、Markdown ▸ / 最近打开 ▸ 子菜单、行批处理不在编辑菜单、全屏改为窗口最大化（无菜单项）、
// 字号组、帮助 = 关于 + 使用说明 + 快捷键参考；
// 单行合并标题栏（外观里没有头部布局单选），标尺 / 书签 / 尾随台 / 转换另存三连不再进顶层菜单；
// 路线 B：Markdown 与 Word / 演示文稿的专属项只在对应文件活动时出现。
import { describe, expect, it } from 'vitest';
import { buildMenus } from '../src/shell/app';
import type { MenuEntry } from '../src/shell/chrome';
import { markdownContext } from '../src/shell/view-capabilities';

const active = { markdown: false, docx: false, pptx: false };
const menus = buildMenus(
  () => [
    { path: 'C:\\a\\b.md', isDir: false },
    { path: 'C:\\a\\c.txt', isDir: false },
  ],
  () => active.markdown,
  { docx: () => active.docx, pptx: () => active.pptx },
);

const labels = () => menus.map(m => m.label);
const entriesOf = (label: string) => menus.find(m => m.label === label)!.entries();
/** 当前活动格式下真正会画出来的条目（带显示条件且条件不成立的整项隐身）。 */
const visible = (entries: MenuEntry[]): MenuEntry[] => entries.filter(en => !en.when || en.when());

/** 递归展开全部 action id（含子菜单；只算当前会画出来的条目） */
function allActions(entries: MenuEntry[]): string[] {
  const out: string[] = [];
  for (const en of visible(entries)) {
    if (en.action) out.push(en.action);
    if (en.children) out.push(...allActions(en.children()));
  }
  return out;
}

/** 四种活动格式：都没有、Markdown、Word、演示文稿 */
const CONTEXTS: Array<Record<keyof typeof active, boolean>> = [
  { markdown: false, docx: false, pptx: false },
  { markdown: true, docx: false, pptx: false },
  { markdown: false, docx: true, pptx: false },
  { markdown: false, docx: false, pptx: true },
];
function under(ctx: Record<keyof typeof active, boolean>, fn: () => void): void {
  Object.assign(active, ctx);
  fn();
}

describe('菜单结构', () => {
  it('恰好六个菜单（任何活动格式下都一样）', () => {
    for (const ctx of CONTEXTS) under(ctx, () => {
      expect(labels()).toEqual(['menu.fileF', 'menu.editF', 'menu.searchF', 'menu.viewF', 'menu.toolsF', 'menu.helpF']);
    });
  });

  it('全菜单（含子菜单）无远程残留', () => {
    for (const ctx of CONTEXTS) under(ctx, () => {
      for (const m of menus) {
        for (const id of allActions(m.entries())) {
          expect(id.toLowerCase()).not.toContain('remote');
        }
      }
    });
  });

  it('已下线的入口在顶层菜单里不再出现（任何活动格式下）', () => {
    for (const ctx of CONTEXTS) under(ctx, () => {
      const every = menus.flatMap(m => allActions(m.entries()));
      // 行书签步进、日志尾随台、经典双行标题栏、转换另存三连（收归命令面板）
      for (const id of every) expect(id).not.toMatch(/Bookmark|tailboard|headerLayout|^edit\.(normalize|encSave|nlSave)$/);
    });
  });

  it('文件菜单：最近打开 ▸ 动态子菜单（≤10）+ 重新加载；Markdown 离线导出只在 Markdown 标签活动时出现', () => {
    const es = entriesOf('menu.fileF');
    const recent = es.find(e => e.label === 'menu.recent');
    expect(recent?.children).toBeTruthy();
    // 右键清理条目：分隔后随附「清空最近列表」
    expect(recent!.children!().map(c => c.action)).toEqual([
      'file.recent:C:\\a\\b.md',
      'file.recent:C:\\a\\c.txt',
      undefined, // 分隔条
      'file.recentClear',
    ]);
    under({ markdown: false, docx: false, pptx: false }, () => {
      const ids = allActions(es);
      expect(ids).toContain('file.reload');
      expect(ids).not.toContain('file.exportDocx');
      expect(ids).not.toContain('file.exportPdf');
    });
    under({ markdown: true, docx: false, pptx: false }, () => {
      const ids = allActions(es);
      expect(ids).toContain('file.exportDocx');
      expect(ids).toContain('file.exportPdf');
    });
    // 命名会话已移除：文件菜单不再有「会话 ▸」；转换另存三连不进顶层菜单
    expect(es.find(e => e.label === 'menu.sessions')).toBeUndefined();
    expect(es.some(e => e.label === 'menu.convertSave')).toBe(false);
    expect(allActions(es).some(a => typeof a === 'string' && a.startsWith('file.session:'))).toBe(false);
  });

  it('编辑菜单：只留文本修改与编辑开关；大文本列编辑模式保留；行批处理另在右键', () => {
    const es = entriesOf('menu.editF');
    const ids = allActions(es);
    expect(ids.filter(id => id.startsWith('edit.nlSave'))).toEqual([]);
    expect(ids.filter(id => id.startsWith('edit.encSave'))).toEqual([]);
    expect(ids.filter(id => id.startsWith('edit.normalize'))).toEqual([]);
    expect(ids).toContain('edit.column'); // Alt+C 列编辑模式是保留项
    expect(ids).toContain('edit.format');
    expect(ids).toContain('view.readOnly'); // 全局只读=编辑开关，归编辑
    expect(ids.filter(id => id.startsWith('edit.lineBatch'))).toEqual([]);
    expect(es.some(e => e.label === 'menu.lineBatch')).toBe(false);
  });

  it('视图菜单：Markdown ▸ 三项有序（分屏已退役）后接两个沉浸写作开关，且只在 Markdown 标签活动时出现', () => {
    const es = entriesOf('menu.viewF');
    under({ markdown: true, docx: false, pptx: false }, () => {
      const md = visible(es).find(e => e.label === 'menu.markdown');
      const mdChildren = md!.children!();
      expect(mdChildren.map(c => c.action)).toEqual([
        'view.mdSource',
        'view.mdPreview',
        'view.mdWysiwyg',
        undefined, // 分隔线：形态与写作模式之间
        'view.mdFocusMode',
        'view.mdTypewriterMode',
      ]);
      expect(mdChildren[3]!.sep).toBe(true);
      // 沉浸写作的两个开关只在视图菜单与命令面板里，不占工具栏中段
      for (const id of ['view.mdFocusMode', 'view.mdTypewriterMode']) expect(JSON.stringify(markdownContext())).not.toContain(id);
    });
    under({ markdown: false, docx: false, pptx: false }, () => {
      expect(visible(es).some(e => e.label === 'menu.markdown')).toBe(false);
    });
    const ids = allActions(es);
    expect(ids).not.toContain('view.recon');
    expect(ids).not.toContain('view.fullscreen');
    expect(ids).not.toContain('view.editToggle');
  });

  it('路线 B：Word / 演示文稿的视图切换项只在该类文件活动时出现', () => {
    const es = entriesOf('menu.viewF');
    const officeIds = (ctx: Record<keyof typeof active, boolean>): string[] => {
      under(ctx, () => undefined);
      return allActions(es).filter(id => id === 'view.richDocx' || id === 'view.slides' || id === 'view.pptxText');
    };
    expect(officeIds({ markdown: false, docx: false, pptx: false })).toEqual([]);
    expect(officeIds({ markdown: true, docx: false, pptx: false })).toEqual([]);
    expect(officeIds({ markdown: false, docx: true, pptx: false })).toEqual(['view.richDocx']);
    expect(officeIds({ markdown: false, docx: false, pptx: true })).toEqual(['view.slides', 'view.pptxText']);
  });

  it('路线 B：没有任何专属格式活动时，视图菜单只剩通用项（没有悬空分隔线）', () => {
    under({ markdown: false, docx: false, pptx: false }, () => {
      const shown = visible(entriesOf('menu.viewF'));
      expect(shown.map(e => e.action ?? e.label)).toEqual([
        'view.text',
        undefined, // 分隔线
        'view.toggleTree',
        undefined, // 分隔线
        'view.minimap',
        'view.toggleRuler',
        'view.toggleColumnMarkers',
        'view.lineNumbers',
        'view.invisible',
        'view.wrap',
        undefined, // 分隔线
        'menu.appearance',
      ]);
    });
  });

  it('外观 ▸ 统一主题/文字大小/字体（字号组不再平铺顶层）；单行合并标题栏没有头部布局单选', () => {
    const es = entriesOf('menu.viewF');
    const appearance = visible(es).find(e => e.label === 'menu.appearance');
    expect(appearance?.children).toBeTruthy();
    const appearanceActions = appearance!.children!().map(c => c.action);
    expect(appearanceActions).toEqual([
      'view.theme',
      'view.zoomIn', 'view.zoomOut', 'view.zoomReset',
      'tools.importFont', 'tools.fontReset',
    ]);
    expect(appearance!.children!().some(c => c.children)).toBe(false);
    expect(es.some(e => e.action === 'view.zoomIn')).toBe(false);
    expect(es.some(e => e.action === 'view.zoomOut')).toBe(false);
    expect(es.some(e => e.action === 'view.zoomReset')).toBe(false);
  });

  it('工具菜单：独立工作流（比较/图床/备份）+ 设置置底，命令面板入口只在工具栏', () => {
    const ids = allActions(entriesOf('menu.toolsF'));
    expect(ids).not.toContain('tools.palette'); // 去重：菜单项与工具栏图标重复，移除菜单项
    // 文件对比是入口动作：没有对比标签时也保留，从这里 / 命令面板 / 快照对比发起
    expect(ids[0]).toBe('file.compare');
    // 本地历史快照是文档的常驻入口（草稿与伪标签上动作本身禁用，菜单项保留）
    expect(ids).toContain('tools.snapshotHistory');
    expect(ids).toContain('tools.imageHost');
    expect(ids).toContain('tools.openBackup');
    expect(ids).toEqual([...ids.slice(0, -1), 'tools.settings']);
    expect(ids.filter(id => id.startsWith('tools.importFont'))).toEqual([]); // 字体已归视图「外观 ▸」
  });

  it('帮助菜单 = 使用说明 + 快捷键参考 + 关于（关于在最后）', () => {
    expect(allActions(entriesOf('menu.helpF'))).toEqual(['help.manual', 'help.shortcuts', 'help.about']);
  });
});
