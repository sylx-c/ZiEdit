// 001-AC-14 菜单结构（六个菜单）+ 2026-10-14 整改收敛断言：
// 远程全链路删除、Markdown ▸ / 最近打开 ▸ 子菜单、行批处理不在编辑菜单、全屏改为窗口最大化（无菜单项）、
// 换行转换另存单入口、侦察图移除、字号组、帮助 = 关于 + 使用说明 + 快捷键参考。
import { describe, expect, it } from 'vitest';
import { buildMenus } from '../src/shell/app';
import type { MenuEntry } from '../src/shell/chrome';
import { markdownContext } from '../src/shell/view-capabilities';

const menus = buildMenus(
  () => [
    { path: 'C:\\a\\b.md', isDir: false },
    { path: 'C:\\a\\c.txt', isDir: false },
  ]
);

const labels = () => menus.map(m => m.label);
const entriesOf = (label: string) => menus.find(m => m.label === label)!.entries();

/** 递归展开全部 action id（含子菜单） */
function allActions(entries: MenuEntry[]): string[] {
  const out: string[] = [];
  for (const en of entries) {
    if (en.action) out.push(en.action);
    if (en.children) out.push(...allActions(en.children()));
  }
  return out;
}

describe('001-AC-14 菜单结构', () => {
  it('恰好六个菜单', () => {
    expect(labels()).toEqual(['menu.fileF', 'menu.editF', 'menu.searchF', 'menu.viewF', 'menu.toolsF', 'menu.helpF']);
  });

  it('全菜单（含子菜单）无远程残留（004 移除）', () => {
    for (const m of menus) {
      for (const id of allActions(m.entries())) {
        expect(id.toLowerCase()).not.toContain('remote');
      }
    }
  });

  it('文件菜单：最近打开 ▸ 动态子菜单（≤10）+ 重新加载 + 导出 Word / PDF + 转换另存收拢', () => {
    const es = entriesOf('menu.fileF');
    const recent = es.find(e => e.label === 'menu.recent');
    expect(recent?.children).toBeTruthy();
    // 右键清理条目（2026-11-16 桌面化批次）：分隔后随附「清空最近列表」
    expect(recent!.children!().map(c => c.action)).toEqual([
      'file.recent:C:\\a\\b.md',
      'file.recent:C:\\a\\c.txt',
      undefined, // 分隔条
      'file.recentClear',
    ]);
    expect(allActions(es)).toContain('file.reload');
    // 命名会话已移除：文件菜单不再有「会话 ▸」；Markdown 离线导出两项直接可点
    expect(es.find(e => e.label === 'menu.sessions')).toBeUndefined();
    expect(allActions(es).some(a => typeof a === 'string' && a.startsWith('file.session:'))).toBe(false);
    expect(allActions(es)).toContain('file.exportDocx');
    expect(allActions(es)).toContain('file.exportPdf');
    // 转换类另存（规范化/编码/换行）收进「转换另存 ▸」子菜单
    const convert = es.find(e => e.label === 'menu.convertSave');
    expect(convert!.children!().map(c => c.action)).toEqual(['edit.normalize', 'edit.encSave', 'edit.nlSave']);
  });

  it('编辑菜单：只留文本修改与编辑开关；换行/编码/规范化另存已移入文件「转换另存 ▸」（全菜单恰一个入口）', () => {
    const ids = allActions(entriesOf('menu.editF'));
    expect(ids.filter(id => id.startsWith('edit.nlSave'))).toEqual([]);
    expect(ids.filter(id => id.startsWith('edit.encSave'))).toEqual([]);
    expect(ids.filter(id => id.startsWith('edit.normalize'))).toEqual([]);
    expect(ids).toContain('view.readOnly'); // 全局只读=编辑开关，归编辑
    expect(ids.filter(id => id.startsWith('edit.lineBatch'))).toEqual([]);
    expect(entriesOf('menu.editF').some(e => e.label === 'menu.lineBatch')).toBe(false);
    const every = menus.flatMap(m => allActions(m.entries()));
    expect(every.filter(id => id.startsWith('edit.nlSave'))).toEqual(['edit.nlSave']);
  });

  it('视图菜单：Markdown ▸ 三项有序（分屏已退役）后接两个沉浸写作开关；外观 ▸ 统一主题/头部布局/文字大小/字体（字号组不再平铺顶层）；尾随台移至工具', () => {
    const es = entriesOf('menu.viewF');
    const md = es.find(e => e.label === 'menu.markdown');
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
    const ids = allActions(es);
    expect(ids).not.toContain('view.recon');
    expect(ids).not.toContain('view.fullscreen');
    expect(ids).not.toContain('view.editToggle');
    // 外观 ▸ 收口（2026-10 菜单梳理）：主题/字号/字体同层归置，字号组嵌套其内；
    // 010 FR-009：窗口头部布局两个单选紧跟主题（仍是二级）
    const appearance = es.find(e => e.label === 'menu.appearance');
    expect(appearance?.children).toBeTruthy();
    const appearanceActions = appearance!.children!().map(c => c.action);
    expect(appearanceActions).toEqual([
      'view.theme',
      'view.headerLayoutCompact', 'view.headerLayoutClassic',
      'view.zoomIn', 'view.zoomOut', 'view.zoomReset',
      'tools.importFont', 'tools.fontReset',
    ]);
    expect(appearance!.children!().some(c => c.children)).toBe(false);
    expect(es.some(e => e.action === 'view.zoomIn')).toBe(false);
    expect(es.some(e => e.action === 'view.zoomOut')).toBe(false);
    expect(es.some(e => e.action === 'view.zoomReset')).toBe(false);
    expect(ids).not.toContain('view.tailboard'); // 尾随台开独立标签，属工具
  });

  it('工具菜单：独立工作流（比较/尾随/图床/备份）+ 设置置底，命令面板入口只在工具栏', () => {
    const ids = allActions(entriesOf('menu.toolsF'));
    expect(ids).not.toContain('tools.palette'); // 2026-11 去重：菜单项与工具栏图标重复，移除菜单项
    expect(ids[0]).toBe('file.compare');
    expect(ids).toContain('file.compare');
    expect(ids).toContain('view.tailboard');
    expect(ids).toContain('tools.imageHost');
    expect(ids).toContain('tools.openBackup');
    expect(ids).toEqual([...ids.slice(0, -1), 'tools.settings']);
    expect(ids.filter(id => id.startsWith('tools.importFont'))).toEqual([]); // 字体已归视图「外观 ▸」
  });

  it('帮助菜单 = 使用说明 + 快捷键参考 + 关于（关于在最后）', () => {
    expect(allActions(entriesOf('menu.helpF'))).toEqual(['help.manual', 'help.shortcuts', 'help.about']);
  });
});
