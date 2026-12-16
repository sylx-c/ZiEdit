// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';

// jsdom 环境里 import.meta.url 不是 file: 协议，按仓库根目录解析。
const router = readFileSync(path.resolve('src/shell/adapters/compare-table-adapters.ts'), 'utf8');
const actions = readFileSync(path.resolve('src/shell/actions/toolbar-actions.ts'), 'utf8');

// Word 富预览替身：是否就绪由用例控制，缩放调用记录在替身上。
const rich = vi.hoisted(() => ({ fitToWindow: vi.fn(), ready: false }));
vi.mock('../src/docx-rich/view', () => ({
  RichDocxView: class {
    constructor(public host: HTMLElement) {}
    get ready() { return rich.ready; }
    setPaper(): void {}
    mount(): Promise<void> { return Promise.resolve(); }
    fitToWindow(): void { rich.fitToWindow(); }
    zoom100(): void {}
    zoomBy(): void {}
    destroy(): void { this.host.remove(); }
  },
}));
import { shell, startShell } from './shell-behavior-harness';
import { openFile } from '../src/common/ipc';
import { t } from '../src/common/i18n';

describe('007 工作簿路由', () => {
  it('挂载后调用 setSheetBar，并按表记住滚动位置', () => {
    expect(router).toContain('csv.setSheetBar(');
    expect(router).toContain('state.views.set(state.sheet, csv.getScrollPos())');
    expect(router).toContain('csv.restoreScroll(pos)');
    expect(router).toContain('xlsxRecordProvider(sheet, state.formulas)');
  });

  it('公式开关是文字恰为「公式」的动作，不插进表格栏', () => {
    expect(actions).toContain("label: 'csv.formulaToggle'");
    expect(router).not.toContain("$t('csv.formulaToggle')");
    expect(router).not.toContain('formulaToggle');
  });

  it('图片缩放未就绪时给出原因（图片视图依赖原生解码，不在壳层夹具里挂载，保留源码口径）', () => {
    for (const id of ['tbimg.fit', 'tbimg.100', 'tbimg.zoomIn', 'tbimg.zoomOut']) {
      const start = actions.indexOf(`id: '${id}'`);
      const body = actions.slice(start, actions.indexOf('reg.add', start + 1));
      expect(body, id).toContain('visualReady');
    }
  });

  it('Word 缩放未就绪时提示「视图尚未就绪」且不落到实例上，就绪后执行落在活动实例', async () => {
    await startShell();
    vi.mocked(openFile).mockImplementation(async path => ({ path, len: 10, modifiedMs: 100, route: 'rich' as const, language: 'Docx', readonly: false, binary: false }));
    shell.cli(['C:\\doc.docx']);
    await vi.waitFor(() => expect(shell.actions.isEnabled('tbdocx.fit')).toBe(true));
    expect(shell.actions.run('tbdocx.fit')).toBe(true);
    expect(rich.fitToWindow).not.toHaveBeenCalled();
    expect(shell.flash).toHaveBeenLastCalledWith(t('action.notReady'));
    rich.ready = true;
    shell.actions.run('tbdocx.fit');
    expect(rich.fitToWindow).toHaveBeenCalledOnce();
    expect(shell.flash).toHaveBeenCalledTimes(1);
  });
});
