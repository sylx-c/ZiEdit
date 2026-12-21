// @vitest-environment jsdom
// 校验补齐后的工作流直达入口：菜单显隐条件、导出 HTML/审查、附件清单、章节拆分、文本清洗、替换预览、最近批量操作。
import { afterEach, describe, expect, it, vi } from 'vitest';
import { shell, startShell, settle } from './shell-behavior-harness';
import { buildMenus } from '../src/shell/menu-layout';
import type { MenuEntry } from '../src/shell/chrome';
import { changeList, exportMarkdownHtml, openFile } from '../src/common/ipc';
import { t } from '../src/common/i18n';

const visibleActions = (entries: MenuEntry[]): string[] => {
  const out: string[] = [];
  for (const en of entries) {
    if (en.when && !en.when()) continue;
    if (en.action) out.push(en.action);
    if (en.children) out.push(...visibleActions(en.children()));
  }
  return out;
};

afterEach(() => {
  document.querySelectorAll('.ov-mask').forEach(el => { el.remove(); });
});

async function openFileInSource(path: string, lang: string | null): Promise<void> {
  await startShell();
  vi.mocked(openFile).mockImplementation(async (p: string) => ({
    path: p, len: 24, modifiedMs: 100, route: 'text', language: lang, readonly: false, binary: false,
  }));
  shell.setSettings({ ...shell.getSettings(), mdDefaultMode: 'source' });
  shell.cli([path]);
  await settle();
  await vi.waitFor(() => expect(shell.edit).not.toBeNull(), { timeout: 10000 });
}

describe('新增工作流菜单入口', () => {
  it('Markdown 专属入口仅在 Markdown 标签活动时出现，通用入口始终可见', () => {
    let md = false;
    const menus = buildMenus(() => [], () => md, { docx: () => false, pptx: () => false });
    const all = () => menus.flatMap(m => visibleActions(m.entries()));

    md = false;
    expect(all()).not.toContain('file.exportHtml');
    expect(all()).not.toContain('file.exportReview');
    expect(all()).not.toContain('tools.assetInventory');
    expect(all()).not.toContain('tools.chapterDivide');
    expect(all()).toContain('edit.textTransform');
    expect(all()).toContain('find.replacePreview');
    expect(all()).toContain('tools.recentChanges');

    md = true;
    expect(all()).toContain('file.exportHtml');
    expect(all()).toContain('file.exportReview');
    expect(all()).toContain('tools.assetInventory');
    expect(all()).toContain('tools.chapterDivide');
  });

  it('file.exportHtml 调用后端 exportMarkdownHtml，file.exportReview 打开审查对话框且远程图默认空选', async () => {
    await openFileInSource('C:\\notes\\guide.md', 'Markdown');
    shell.saveDialog.mockResolvedValueOnce('D:\\out\\guide.html');
    vi.mocked(exportMarkdownHtml).mockClear();
    vi.mocked(exportMarkdownHtml).mockResolvedValueOnce({ outputPath: 'D:\\out\\guide.html', bytesWritten: 512, warnings: [] });
    shell.actions.run('file.exportHtml');
    await vi.waitFor(() => expect(exportMarkdownHtml).toHaveBeenCalledTimes(1), { timeout: 10000 });
    expect(vi.mocked(exportMarkdownHtml).mock.calls[0]?.[1]).toBe('D:\\out\\guide.html');

    document.querySelectorAll('.ov-mask').forEach(el => { el.remove(); });
    shell.actions.run('file.exportReview');
    await vi.waitFor(() => expect(document.querySelector('.export-review-dlg')).not.toBeNull(), { timeout: 10000 });
    const dlg = document.querySelector('.export-review-dlg')!;
    expect(dlg.querySelectorAll('select').length).toBeGreaterThanOrEqual(2);
    expect(dlg.textContent).toContain(t('wf.exportLayout'));
  }, 15000);

  it('tools.assetInventory 与 tools.chapterDivide 打开对应弹窗', async () => {
    await openFileInSource('C:\\notes\\assets.md', 'Markdown');
    shell.actions.run('tools.assetInventory');
    await vi.waitFor(() => expect(document.querySelector('.asset-inventory-dlg')).not.toBeNull(), { timeout: 10000 });
    document.querySelectorAll('.ov-mask').forEach(el => { el.remove(); });

    shell.actions.run('tools.chapterDivide');
    await vi.waitFor(() => expect(document.querySelector('.chapter-split-dlg')).not.toBeNull(), { timeout: 10000 });
  }, 15000);

  it('edit.textTransform、find.replacePreview、tools.recentChanges 可正常打开', async () => {
    await openFileInSource('C:\\notes\\plain.txt', null);
    shell.actions.run('edit.textTransform');
    await vi.waitFor(() => expect(document.querySelector('.text-transform-dlg')).not.toBeNull(), { timeout: 10000 });
    document.querySelectorAll('.ov-mask').forEach(el => { el.remove(); });

    shell.actions.run('find.replacePreview');
    await vi.waitFor(() => expect(document.querySelector('.rp-setup-dlg')).not.toBeNull(), { timeout: 10000 });
    document.querySelectorAll('.ov-mask').forEach(el => { el.remove(); });

    vi.mocked(changeList).mockResolvedValueOnce([]);
    shell.actions.run('tools.recentChanges');
    await vi.waitFor(() => expect(document.querySelector('.recent-changes-panel')).not.toBeNull(), { timeout: 10000 });
  }, 15000);

  it('edit.textTransform 可对当前文本应用变换并调用 applyFormatted', async () => {
    await openFileInSource('C:\\notes\\transform.txt', null);
    const edit = shell.edit as unknown as { getContent: () => string; applyFormatted?: (t: string) => boolean };
    const spy = vi.spyOn(edit, 'getContent').mockReturnValue('item-10\nitem-2\n');
    const prevApply = edit.applyFormatted;
    const applySpy = vi.fn((_text: string) => true);
    edit.applyFormatted = applySpy;
    shell.actions.run('edit.textTransform');
    await vi.waitFor(() => expect(document.querySelector('.text-transform-dlg')).not.toBeNull(), { timeout: 10000 });
    const sel = document.querySelector('.text-transform-dlg select') as HTMLSelectElement;
    sel.value = 'sortNatural';
    sel.dispatchEvent(new Event('change'));
    (document.querySelector('.text-transform-dlg .dlg-btn.primary') as HTMLButtonElement).click();
    expect(applySpy).toHaveBeenCalledWith('item-2\nitem-10\n');
    spy.mockRestore();
    if (prevApply) edit.applyFormatted = prevApply;
    else delete edit.applyFormatted;
  }, 15000);
});
