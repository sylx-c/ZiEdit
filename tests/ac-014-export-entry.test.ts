// @vitest-environment jsdom
// Markdown 离线导出入口：只对 Markdown 标签启用；取消不留半成品；失败弹本地化原因；完成提示可定位文件并列出安全跳过项。
import { required } from './required';
import { describe, expect, it, vi } from 'vitest';
import { shell, startShell, settle } from './shell-behavior-harness';
import { exportMarkdownDocx, exportMarkdownPdf, openFile, textReadAll, type TabState } from '../src/common/ipc';
import { setLang, t, tf, getLang } from '../src/common/i18n';
import { exportWarningText } from '../src/shell/export-ops';
import { createFileOps, type FileOpsCtx } from '../src/shell/file-ops';
import { DocumentSessionStore } from '../src/shell/document-session';

/** 打开一个 Markdown 文件并停在源码面（正文取编辑面 getContent 的 'edited'）。 */
async function openMarkdown(path = 'C:\\notes\\doc.md'): Promise<void> {
  await startShell();
  vi.mocked(openFile).mockImplementation(async (p: string) => ({ path: p, len: 10, modifiedMs: 100, route: 'text', language: p.endsWith('.md') ? 'Markdown' : null, readonly: false, binary: false }));
  shell.setSettings({ ...shell.getSettings(), mdDefaultMode: 'source' });
  shell.cli([path]);
  await settle();
  await vi.waitFor(() => expect(shell.edit).not.toBeNull(), { timeout: 10000 });
}

describe('Markdown 离线导出入口', () => {
  it('只对 Markdown 标签启用：普通文本标签上两项导出都不可用', async () => {
    await openMarkdown('C:\\notes\\plain.txt');
    expect(shell.actions.availability('file.exportDocx').enabled).toBe(false);
    expect(shell.actions.availability('file.exportPdf').enabled).toBe(false);
    shell.actions.run('file.exportDocx');
    await settle();
    expect(shell.saveDialog).not.toHaveBeenCalled();
  }, 15000);

  it('导出 Word：保存框带文档名默认路径，按最新正文生成 IR 交后端；完成后提示可定位文件并列出安全跳过项', async () => {
    await openMarkdown();
    expect(shell.actions.availability('file.exportDocx').enabled).toBe(true);
    shell.saveDialog.mockResolvedValueOnce('D:\\out\\doc.docx');
    vi.mocked(exportMarkdownDocx).mockClear();
    vi.mocked(exportMarkdownDocx).mockResolvedValueOnce({ outputPath: 'D:\\out\\doc.docx', bytesWritten: 1234, warnings: ['IMG_MISSING:img/lost.png'] });
    shell.actions.run('file.exportDocx');
    await vi.waitFor(() => expect(exportMarkdownDocx).toHaveBeenCalledTimes(1), { timeout: 10000 });
    await settle();
    expect(shell.saveDialog).toHaveBeenCalledWith({ defaultPath: 'C:\\notes\\doc.docx' });
    const [ir, target] = vi.mocked(exportMarkdownDocx).mock.calls[0];
    expect(target).toBe('D:\\out\\doc.docx');
    expect(ir.title).toBe('doc');
    expect(ir.docPath).toBe('C:\\notes\\doc.md');
    expect(ir.language).toBe(getLang());
    expect(ir.blocks[0]).toMatchObject({ type: 'paragraph', inlines: [{ type: 'text', text: 'edited' }] });
    const dialog = required(document.querySelector('.ov-body'));
    expect(dialog.textContent).toContain(tf('export.doneBody', 'D:\\out\\doc.docx'));
    expect(dialog.textContent).toContain(tf('export.warn.imgMissing', 'img/lost.png'));
    expect([...dialog.querySelectorAll('button')].map(b => b.textContent)).toContain(t('ctx.revealInExplorer'));
  }, 15000);

  it('导出 PDF 走同一入口的另一条后端命令', async () => {
    await openMarkdown();
    shell.saveDialog.mockResolvedValueOnce('D:\\out\\doc.pdf');
    vi.mocked(exportMarkdownPdf).mockClear();
    vi.mocked(exportMarkdownPdf).mockResolvedValueOnce({ outputPath: 'D:\\out\\doc.pdf', bytesWritten: 10, warnings: [] });
    shell.actions.run('file.exportPdf');
    await vi.waitFor(() => expect(exportMarkdownPdf).toHaveBeenCalledTimes(1), { timeout: 10000 });
    expect(vi.mocked(exportMarkdownPdf).mock.calls[0][1]).toBe('D:\\out\\doc.pdf');
  }, 15000);

  it('取消保存框：静默返回，不调用后端也不弹提示', async () => {
    await openMarkdown();
    shell.saveDialog.mockResolvedValueOnce(null);
    vi.mocked(exportMarkdownDocx).mockClear();
    shell.alert.mockClear();
    shell.actions.run('file.exportDocx');
    await vi.waitFor(() => expect(shell.saveDialog).toHaveBeenCalledTimes(1));
    await settle();
    expect(exportMarkdownDocx).not.toHaveBeenCalled();
    expect(shell.alert).not.toHaveBeenCalled();
    expect(document.querySelector('.ov-body')).toBeNull();
  }, 15000);

  it('后端失败：弹出本地化原因（不透出大写哨兵），不改原文档', async () => {
    await openMarkdown();
    const before = shell.edit.getContent();
    shell.saveDialog.mockResolvedValueOnce('D:\\out\\doc.docx');
    shell.alert.mockClear();
    vi.mocked(exportMarkdownDocx).mockClear();
    vi.mocked(exportMarkdownDocx).mockRejectedValueOnce('EXPORT_PATH_INVALID');
    shell.actions.run('file.exportDocx');
    await vi.waitFor(() => expect(shell.alert).toHaveBeenCalled(), { timeout: 10000 });
    const shown = shell.alert.mock.calls.map(c => String(c[0])).join('\n');
    expect(shown).toContain(t('backend.exportPathInvalid'));
    expect(shown).not.toMatch(/\bEXPORT_/);
    expect(shell.edit.getContent()).toBe(before);
    expect(document.querySelector('.ov-body')).toBeNull();
  }, 15000);
});

describe('活动视图取不到正文时的导出', () => {
  it('触发导出后立即切换标签，保存框仍指向发起导出的文档', async () => {
    const tab = { path: 'C:\\a.md', language: 'Markdown' } as TabState;
    let active = tab;
    const store = new DocumentSessionStore();
    store.ensure(tab.path);
    const ops = createFileOps({ state: { activeTab: () => active }, docs: { store } } as unknown as FileOpsCtx);
    shell.saveDialog.mockReset().mockResolvedValueOnce(null);
    const pending = ops.exportMarkdown('pdf');
    active = { ...tab, path: 'C:\\b.md' };
    expect(await pending).toBe(false);
    expect(shell.saveDialog).toHaveBeenCalledWith({ defaultPath: 'C:\\a.pdf' });
  });

  it('保存框打开期间关闭又重开同一路径，不导出替代文档', async () => {
    const tab = { path: 'C:\\a.md', language: 'Markdown' } as TabState;
    const store = new DocumentSessionStore();
    store.ensure(tab.path);
    const ops = createFileOps({ state: { activeTab: () => tab }, docs: { store } } as unknown as FileOpsCtx);
    shell.saveDialog.mockReset().mockImplementationOnce(async () => {
      store.dispose(tab.path);
      store.ensure(tab.path);
      return 'C:\\a.pdf';
    });
    vi.mocked(textReadAll).mockClear();
    vi.mocked(exportMarkdownPdf).mockClear();
    expect(await ops.exportMarkdown('pdf')).toBe(false);
    expect(shell.saveDialog).toHaveBeenCalledOnce();
    expect(textReadAll).not.toHaveBeenCalled();
    expect(exportMarkdownPdf).not.toHaveBeenCalled();
  });

  /** 流式查看面（超限 Markdown）没有源码编辑面也没有渲染内核：导出只能按标签编码整读磁盘。 */
  const exportFileOps = (path: string) => {
    const tab = { path, route: 'text', language: 'Markdown' } as unknown as TabState;
    return createFileOps({
      state: { activeTab: () => tab, currentView: null },
      docs: {
        draftSaveName: () => path.split(/[\\/]/).pop() ?? 'untitled.md',
        store: new DocumentSessionStore(),
        currentEncoding: async () => 'UTF-8',
      },
    } as unknown as FileOpsCtx);
  };

  it('整读失败时不生成文件，只提示导出失败', async () => {
    shell.saveDialog.mockResolvedValueOnce('D:\\out\\big.docx');
    vi.mocked(textReadAll).mockClear();
    vi.mocked(textReadAll).mockRejectedValueOnce(new Error('E1002'));
    shell.alert.mockClear();
    vi.mocked(exportMarkdownDocx).mockClear();
    const ok = await exportFileOps('C:\\notes\\big.md').exportMarkdown('docx');
    expect(ok).toBe(false);
    expect(exportMarkdownDocx).not.toHaveBeenCalled();
    const shown = shell.alert.mock.calls.map(call => String(call[0])).join('\n');
    expect(shown).toContain(tf('export.fail', 'E1002'));
    expect(document.querySelector('.ov-body')).toBeNull();
  });

  it('没有真实路径又取不到正文时同样不写文件', async () => {
    shell.saveDialog.mockResolvedValueOnce('D:\\out\\draft.docx');
    shell.alert.mockClear();
    vi.mocked(exportMarkdownDocx).mockClear();
    const ok = await exportFileOps('draft://7').exportMarkdown('docx');
    expect(ok).toBe(false);
    expect(exportMarkdownDocx).not.toHaveBeenCalled();
    expect(document.querySelector('.ov-body')).toBeNull();
  });

  it('按标签编码整读磁盘正文，不导出空文件', async () => {
    shell.saveDialog.mockResolvedValueOnce('D:\\out\\big.docx');
    vi.mocked(textReadAll).mockClear();
    vi.mocked(textReadAll).mockResolvedValueOnce('# Big\n\nbody');
    vi.mocked(exportMarkdownDocx).mockClear();
    vi.mocked(exportMarkdownDocx).mockResolvedValueOnce({ outputPath: 'D:\\out\\big.docx', bytesWritten: 12, warnings: [] });
    const ok = await exportFileOps('C:\\notes\\big.md').exportMarkdown('docx');
    expect(ok).toBe(true);
    expect(textReadAll).toHaveBeenCalledWith('C:\\notes\\big.md', 'UTF-8');
    const [ir] = vi.mocked(exportMarkdownDocx).mock.calls[0];
    expect(ir.docPath).toBe('C:\\notes\\big.md');
    expect(ir.blocks[0]).toMatchObject({ type: 'heading', inlines: [{ type: 'text', text: 'Big' }] });
    expect(ir.blocks[1]).toMatchObject({ type: 'paragraph', inlines: [{ type: 'text', text: 'body' }] });
  });

  it('等分片期间切走标签：按文档会话里的源码缓冲导出内存里的新正文，不退回磁盘旧版', async () => {
    const path = 'C:\\notes\\dirty.md';
    let active = { path, route: 'text', language: 'Markdown' } as unknown as TabState;
    const buffer = { state: { sliceDoc: () => '# Edited\n\nnew body' } };
    const ops = createFileOps({
      state: { activeTab: () => active, currentView: null },
      docs: {
        draftSaveName: () => 'untitled.md',
        store: Object.assign(new DocumentSessionStore(), { getMarkdownContent: (p: string) => (p === path ? { kind: 'source', buffer } : undefined) }),
        currentEncoding: async () => 'UTF-8',
      },
    } as unknown as FileOpsCtx);
    // 保存框返回时用户已经切到别的标签：目标文档的源码缓冲寄存在文档会话里，磁盘上还是旧版
    shell.saveDialog.mockReset();
    shell.saveDialog.mockImplementationOnce(async () => {
      active = { path: 'C:\\notes\\other.md', route: 'text', language: 'Markdown' } as unknown as TabState;
      return 'D:\\out\\dirty.docx';
    });
    vi.mocked(textReadAll).mockClear();
    vi.mocked(exportMarkdownDocx).mockClear();
    vi.mocked(exportMarkdownDocx).mockResolvedValueOnce({ outputPath: 'D:\\out\\dirty.docx', bytesWritten: 12, warnings: [] });
    const ok = await ops.exportMarkdown('docx');
    expect(ok).toBe(true);
    expect(textReadAll, '内存里有新正文时不读磁盘').not.toHaveBeenCalled();
    const [ir] = vi.mocked(exportMarkdownDocx).mock.calls[0];
    expect(ir.blocks[0]).toMatchObject({ type: 'heading', inlines: [{ type: 'text', text: 'Edited' }] });
    expect(ir.blocks[1]).toMatchObject({ type: 'paragraph', inlines: [{ type: 'text', text: 'new body' }] });
  });
});

describe('导出告警文案', () => {
  it('后端告警码译成当前语言，未知告警原样保留', () => {
    setLang('zh-CN');
    expect(exportWarningText('IMG_FORBIDDEN:C:\\Windows\\win.ini')).toBe(tf('export.warn.imgForbidden', 'C:\\Windows\\win.ini'));
    setLang('en-US');
    expect(exportWarningText('IMG_TOO_LARGE:big.png')).toBe(tf('export.warn.imgTooLarge', 'big.png'));
    expect(exportWarningText('something else')).toBe('something else');
    setLang('zh-CN');
  });
});
