import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'node:fs';
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(async (command: string) => {
  if (command === 'docx_open') return { paraCount: 2, totalChars: 8, truncated: false };
  if (command === 'docx_lines') return { lines: [{ no: 1, text: '正文' }], total: 2 };
  if (command === 'xlsx_open') return { sheets: [{ name: '第一表', rows: 1 }], truncated: false };
  if (command === 'xlsx_records') return { records: [{ no: 1, cells: ['值'] }], total: 1 };
}) }));
import { invoke } from '@tauri-apps/api/core';
import { docxOpen, docxLines, xlsxOpen, ooxmlClose, DEFAULT_SETTINGS } from '../src/common/ipc';
import { xlsxRecordProvider } from '../src/csv-view/table';
import { closeActionFor } from '../src/shell/autosave';
import { shellSource, withOptionalCtx } from './shell-sources';

// 壳层拆分（006 T068–T070）后：动作统一权限包装归 action-registry，关闭守卫判决归 file-ops；路由裁决/关闭释放仍在 app.ts。
const app = shellSource('workbench-state');
const actions = shellSource('action-registry');
const fileOps = shellSource('file-ops');
const settingsDialog = readFileSync('src/shell/settings.ts', 'utf8');
const text = readFileSync('src/text-view/view.ts', 'utf8');
describe('打磨接线', () => {
  it('OOXML 分派与窗口提供器', async () => {
    expect(app).toMatch(/tab\.language === 'Docx' \|\| tab\.language === 'Pptx' \|\| tab\.language === 'Pdf'\) return 'view'/);
    expect(app).toContain("if (tab.language === 'Xlsx') return 'csv'");
    expect((await docxOpen('a.docx')).paraCount).toBe(2);
    expect((await docxLines('a.docx', 1, 2)).lines[0].text).toBe('正文');
    expect((await xlsxOpen('a.xlsx')).sheets[0].name).toBe('第一表');
    const provider = xlsxRecordProvider(1);
    expect(provider.supportsSource).toBe(false);
    expect(provider.supportsDelimiter).toBe(false);
    expect((await provider.records('a.xlsx', 1, 40, '', '')).records[0].cells).toEqual(['值']);
    // 批 2：formulas 开关（provider 显式布尔 → 后端按显示值/公式取数）
    expect(invoke).toHaveBeenCalledWith('xlsx_records', { path: 'a.xlsx', sheet: 1, from: 1, to: 40, formulas: false });
    const fprovider = xlsxRecordProvider(1, true);
    await fprovider.records('a.xlsx', 1, 40, '', '');
    expect(invoke).toHaveBeenLastCalledWith('xlsx_records', { path: 'a.xlsx', sheet: 1, from: 1, to: 40, formulas: true });
    expect(text).toContain("pdfOpen : docxOpen)(this.path)");
    expect(text).toContain('docxLines(path, from, to)');
  });
  it('只读动作与关闭释放共用装配点', async () => {
    expect(actions).toMatch(withOptionalCtx("!['Docx', 'Pptx', 'Xlsx', 'Pdf'].includes(ctx.state.activeTab()?.language ?? '')"));
    expect(actions).toContain("def.id === 'file.saveAs' || def.id === 'tbcsv.delim'");
    expect(shellSource('chrome-service')).toContain('void ooxmlClose(t.path)');
    await ooxmlClose('a.docx');
    expect(invoke).toHaveBeenCalledWith('ooxml_close', { path: 'a.docx' });
  });
  it('关闭自动保存两路径及失败阻断', () => {
    expect(DEFAULT_SETTINGS.closeAutoSave).toBe(false);
    expect(closeActionFor(true, false)).toBe('confirm');
    expect(closeActionFor(true, true)).toBe('save');
    expect(closeActionFor(true, true, false)).toBe('abort');
    expect(closeActionFor(true, true, true)).toBe('close');
    expect(fileOps).toMatch(withOptionalCtx('closeActionFor(dirty, ctx.state.settings.closeAutoSave)'));
    // 退出流的「自动保存则先保存再退出」随 006 T068 归 lifecycle-guard
    expect(shellSource('lifecycle-guard')).toMatch(withOptionalCtx('closeActionFor(true, true, await ctx.docs.saveDirtyTab(tab.path))'));
  });
  it('备份卡片含设置开关并保存', () => {
    expect(settingsDialog).toContain("row('settings.closeAutoSave', closeAutoSave)");
    expect(settingsDialog).toContain("checkbox('closeAutoSave', initial.closeAutoSave === true)");
    expect(settingsDialog).toContain('closeAutoSave: closeAutoSave.checked');
    expect(settingsDialog).toContain("group('files', 'set.grpFiles'");
    expect(settingsDialog).toContain("row('set.autosave', autosave)");
  });
});
