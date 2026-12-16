import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const tree = readFileSync(new URL('../src/file-tree/tree.ts', import.meta.url), 'utf8');
const sidebar = readFileSync(new URL('../src/shell/sidebar.ts', import.meta.url), 'utf8');
const menus = readFileSync(new URL('../src/shell/shell-menus.ts', import.meta.url), 'utf8');
const actions = readFileSync(new URL('../src/shell/actions/file-edit-actions.ts', import.meta.url), 'utf8');

describe('007 文件视图', () => {
  it('空白区、文件行都能新建；面板头部只留返回上级/折叠/关闭（010），新建与刷新入口在树的右键菜单', () => {
    expect(tree).toContain('onContextBlank');
    expect(tree).toContain("addMini('+', 'ctx.newFile', false)");
    expect(tree).toContain("addMini(SVG_DIR_PLUS, 'ctx.newFolder', true)");
    // 010 US1：头部不再堆放新建/新建文件夹/刷新/打开文件夹，也不再有「⋯」折叠菜单
    expect(sidebar).not.toContain("addAction('tree.newFile'");
    expect(sidebar).not.toContain('pa-overflow');
    expect(sidebar).not.toContain('pa-file-actions');
    expect(sidebar).toContain('head.append(title, this.upRootBtn, collapseBtn, closeBtn)');
    // 文件行与空白区的右键菜单仍能新建，空白区还能刷新
    expect(menus).toContain("[$t('ctx.newFile'), () => ctx.chrome.promptCreate(dirOf(path), false)]");
    expect(menus).toContain("[$t('ctx.newFolder'), () => ctx.chrome.promptCreate(root, true)]");
    expect(menus).toContain("[$t('tree.refresh'), () => void ctx.chrome.tree?.refresh()]");
    expect(actions).toContain("id: 'tree.newFile'");
    expect(actions).toContain('if (target.mountedCustom) await ctx.docs.openPath(target.dir, undefined, true);');
    expect(actions).toContain("id: 'tree.newFolder'");
    expect(actions).toContain("id: 'tree.refresh'");
    expect(actions).toContain("id: 'file.openDefaultDir'");
  });
});
