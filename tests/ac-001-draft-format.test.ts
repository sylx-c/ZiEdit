// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import { EditorState } from '@codemirror/state';
import { history, undoDepth } from '@codemirror/commands';
import { MODULE_LOAD_WAIT_MS, shell, startShell, settle } from './shell-behavior-harness';
import { t, tf, setLang } from '../src/common/i18n';
import { viewModules } from '../src/shell/view-modules';
import * as mdformat from '../src/markdown-view/mdformat';
import * as imagehost from '../src/markdown-view/imagehost';

/** 断言动作已登记再取出：壳层启动期应注册全部内置动作，未登记说明测试环境破缺，不应静默续跑。 */
function mustAction(id: string) {
  const def = shell.actions.get(id);
  expect(def, `动作 ${id} 应已登记`).toBeTruthy();
  return def!;
}

describe('草稿格式与标签编辑锁', () => {
  it('Markdown 草稿切换即时渲染，并按 md 扩展名另存', async () => {
    await startShell();
    shell.actions.run('file.newDraft');
    await settle();
    await vi.waitFor(() => expect(shell.edit).not.toBeNull(), { timeout: 10000 });
    expect(shell.store.active()).toBeTruthy();
    const path = shell.store.active()!.path;
    shell.actions.run('view.tabLock');
    expect(shell.tabLock.has(path)).toBe(true);
    expect(shell.edit.setReadOnly).toHaveBeenCalledWith(true);
    expect(shell.actions.availability('file.save')).toEqual({ enabled: false, reasonKey: 'action.readOnly' });
    expect(shell.actions.run('file.save')).toBe(false);
    expect(shell.actions.run('edit.paste')).toBe(false);
    shell.setSettings({ ...shell.getSettings(), readOnlyMode: true });
    // 010：全局只读的判决在动作的 availability 上（给出「全局只读已开启」这一具体原因），菜单、工具栏、快捷键同读
    expect(shell.actions.availability('view.tabEdit')).toEqual({ enabled: false, reasonKey: 'action.globalReadOnly' });
    expect(shell.actions.availability('view.tabLock')).toEqual({ enabled: false, reasonKey: 'action.globalReadOnly' });
    shell.setSettings({ ...shell.getSettings(), readOnlyMode: false });
    shell.actions.run('view.tabEdit');
    expect(shell.tabLock.has(path)).toBe(false);

    const lang = [...document.querySelectorAll<HTMLElement>('.st-cell')].find(el => el.getAttribute('aria-label') === t('st.tip.lang'))!;
    lang.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    [...document.querySelectorAll<HTMLElement>('.ctx-menu div')].find(el => el.textContent?.includes('Markdown'))!.click();
    await settle();
    expect(shell.store.active()!.language).toBe('Markdown');
    // 空白草稿切成 Markdown 即进入即时渲染；另存仍按 md 扩展名。这里先回源码面（下一次断言走它的 Ctrl+S 路径），
    // 再显式切到即时渲染
    expect(shell.getMode()).toBe('wysiwyg');
    shell.actions.run('view.mdSource');
    await settle();
    expect(shell.getMode()).toBe('edit');
    await vi.waitFor(() => expect(shell.edit?.destroyed).not.toBe(true), { timeout: 10000 });
    shell.actions.run('view.mdWysiwyg');
    await settle();
    expect(shell.getMode()).toBe('wysiwyg');

    shell.saveDialog.mockReset();
    shell.saveDialog.mockResolvedValueOnce(null);
    await shell.edit.save(); // Ctrl+S 路径（EditView → onSaveAsNeeded → saveDraftAs）
    await settle();
    expect(shell.saveDialog).toHaveBeenCalledWith(expect.objectContaining({ defaultPath: expect.stringContaining(`${tf('draft.saveName', path.slice(8))}.md`) }));

    shell.saveDialog.mockReset();
    shell.saveDialog.mockResolvedValueOnce(null);
    await vi.waitFor(() => expect(shell.actions.isEnabled('file.saveAs')).toBe(true), { timeout: 10000 });
    await shell.actions.run('file.saveAs'); // Ctrl+Shift+S 路径（草稿与 Ctrl+S 同一收口）
    await settle();
    expect(mustAction('file.saveAs').enabled!()).toBe(true);
    expect(shell.saveDialog).toHaveBeenCalledWith(expect.objectContaining({ defaultPath: expect.stringContaining(`${tf('draft.saveName', path.slice(8))}.md`) }));
  }, 15000);

  it('渲染预览形态点「编辑」切回源码视图', async () => {
    await startShell();
    shell.actions.run('file.newDraft');
    await settle();
    const lang = [...document.querySelectorAll<HTMLElement>('.st-cell')].find(el => el.getAttribute('aria-label') === t('st.tip.lang'))!;
    lang.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    [...document.querySelectorAll<HTMLElement>('.ctx-menu div')].find(el => el.textContent?.includes('Markdown'))!.click();
    await settle();
    shell.actions.run('view.mdPreview');
    await settle();
    expect(shell.getMode()).toBe('md');
    shell.actions.run('view.tabEdit');
    await settle();
    expect(shell.getMode()).toBe('edit');
  });

  it('编辑|只读 段随 Markdown 形态走：渲染预览=只读亮，点编辑切源码，点只读回渲染预览', async () => {
    await startShell();
    shell.actions.run('file.newDraft');
    await settle();
    const lang = [...document.querySelectorAll<HTMLElement>('.st-cell')].find(el => el.getAttribute('aria-label') === t('st.tip.lang'))!;
    lang.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    [...document.querySelectorAll<HTMLElement>('.ctx-menu div')].find(el => el.textContent?.includes('Markdown'))!.click();
    await settle();
    // 空白草稿切成 Markdown = 即时渲染，是可编辑形态 = 编辑亮
    expect(shell.getMode()).toBe('wysiwyg');
    expect(mustAction('view.tabEdit').checked!()).toBe(true);
    expect(mustAction('view.tabLock').checked!()).toBe(false);
    // 源码视图同样是编辑面
    shell.actions.run('view.mdSource');
    await settle();
    expect(shell.getMode()).toBe('edit');
    expect(mustAction('view.tabEdit').checked!()).toBe(true);
    shell.actions.run('view.mdWysiwyg');
    await settle();
    expect(shell.getMode()).toBe('wysiwyg');
    expect(mustAction('view.tabEdit').checked!()).toBe(true);
    // 切渲染预览 → 只读亮（隐藏源承载 EditView 不得点亮「编辑」）
    shell.actions.run('view.mdPreview');
    await settle();
    expect(shell.getMode()).toBe('md');
    expect(mustAction('view.tabEdit').checked!()).toBe(false);
    expect(mustAction('view.tabLock').checked!()).toBe(true);
    // 点「编辑」→ 源码视图，编辑亮
    shell.actions.run('view.tabEdit');
    await settle();
    expect(shell.getMode()).toBe('edit');
    expect(mustAction('view.tabEdit').checked!()).toBe(true);
    expect(mustAction('view.tabLock').checked!()).toBe(false);
    // 点「只读」→ 切回渲染预览（不再原地加锁不动）
    shell.actions.run('view.tabLock');
    await settle();
    expect(shell.getMode()).toBe('md');
    expect(mustAction('view.tabLock').checked!()).toBe(true);
  });

  it('纯文本（非 Markdown）点「只读」仍为会话级锁，不切形态', async () => {
    await startShell();
    shell.actions.run('file.newDraft');
    await settle();
    expect(mustAction('view.tabEdit').checked!()).toBe(true);
    shell.actions.run('view.tabLock');
    await settle();
    expect(shell.tabLock.has(shell.store.active()!.path)).toBe(true);
    expect(shell.getMode()).toBe('edit'); // 形态不变，锁编辑
    expect(mustAction('view.tabLock').checked!()).toBe(true);
    shell.actions.run('view.tabEdit');
    await settle();
    expect(shell.tabLock.has(shell.store.active()!.path)).toBe(false);
    expect(mustAction('view.tabEdit').checked!()).toBe(true);
  });

  it('纯文本草稿另存为默认「文本N.txt」（序号与标签同号）', async () => {
    await startShell();
    shell.actions.run('file.newDraft');
    await settle();
    const no = shell.store.active()!.path.slice(8);
    expect(shell.edit).not.toBeNull();
    shell.saveDialog.mockReset();
    shell.saveDialog.mockResolvedValueOnce(null);
    await shell.actions.run('file.saveAs');
    await settle();
    expect(shell.saveDialog).toHaveBeenCalledWith(expect.objectContaining({ defaultPath: `${tf('draft.saveName', no)}.txt` }));
  });

  it('草稿另存默认名随界面语言：中文「文本N.txt」/英文「TextN.txt」', async () => {
    await startShell();
    shell.actions.run('file.newDraft');
    await settle();
    const no = shell.store.active()!.path.slice(8);
    setLang('en-US');
    shell.saveDialog.mockReset();
    shell.saveDialog.mockResolvedValueOnce(null);
    await shell.actions.run('file.saveAs');
    await settle();
    expect(shell.saveDialog).toHaveBeenCalledWith(expect.objectContaining({ defaultPath: `Text${no}.txt` }));
    setLang('zh-CN');
    shell.actions.run('file.newDraft');
    await settle();
    const no2 = shell.store.active()!.path.slice(8);
    shell.saveDialog.mockReset();
    shell.saveDialog.mockResolvedValueOnce(null);
    await shell.actions.run('file.saveAs');
    await settle();
    expect(shell.saveDialog).toHaveBeenCalledWith(expect.objectContaining({ defaultPath: `文本${no2}.txt` }));
  });
});

describe('编辑面伴生命令绑定', () => {
  it('编辑面就位后撤销深度、Markdown 格式命令与图片模块换成真实实现，且不报伴生加载失败', async () => {
    await startShell();
    shell.actions.run('file.newDraft');
    await settle();
    await vi.waitFor(() => expect(shell.edit).not.toBeNull(), { timeout: 10000 });
    // 伴生绑定在编辑面模块就位后后台补加载。占位实现的特征：命令清单是空表、撤销深度恒 0、
    // 图片模块为空——等清单非空再逐项对照真实模块
    await vi.waitFor(() => expect(viewModules.MD_INLINE_COMMANDS.length).toBeGreaterThan(0), { timeout: MODULE_LOAD_WAIT_MS });
    expect(viewModules.runMdFormat).toBe(mdformat.runMdFormat);
    expect(viewModules.MD_INLINE_COMMANDS).toBe(mdformat.MD_INLINE_COMMANDS);
    expect(viewModules.MD_BLOCK_COMMANDS).toBe(mdformat.MD_BLOCK_COMMANDS);
    expect(viewModules.imagehostMod).toBe(imagehost);
    expect(viewModules.mimeOfPath('shot.png')).toBe('image/png');
    expect(viewModules.bytesToBase64(new Uint8Array([65, 66]))).toBe('QUI=');
    // 撤销深度：占位恒 0，真实实现读历史寄存器
    const state = EditorState.create({ doc: 'x', extensions: [history()] });
    const edited = state.update({ changes: { from: 1, insert: 'y' } }).state;
    expect(viewModules.undoDepth(edited)).toBe(1);
    expect(viewModules.undoDepth(edited)).toBe(undoDepth(edited));
    expect(shell.flash).not.toHaveBeenCalledWith(t('msg.editorCompanionsFailed'));
  }, 15000);
});
