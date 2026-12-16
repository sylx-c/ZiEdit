// @vitest-environment jsdom
// 界面细节精修（保持工作台格局不变）：弹窗控件对齐、跨文件查找选项提示、窄窗与高缩放保护。
// jsdom 没有排版：尺寸类保护锁的是样式前提（规则常驻、不依赖媒体查询），对齐类断言看真实 DOM 结构。
import { required } from './required';
import { readGlobalStyles } from './styles-source';
import { readdirSync, readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EditorState } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { t } from '../src/common/i18n';
import { editMarkdownLink } from '../src/markdown-view/mdformat';
import { findInFilesPanel, normalizeSaveDialog } from '../src/shell/panels';
import type { OverlayMask } from '../src/shell/chrome';
import { shell, settle, startShell } from './shell-behavior-harness';

const css = readGlobalStyles();
/** styles.css 里该选择器独占一行的主规则正文（不含 `.ui-comfortable .statusbar{}` 这类带前缀的变体） */
function rule(selector: string): string {
  const match = new RegExp('^' + '\\' + selector + '\\{([^}]*)\\}', 'm').exec(css);
  expect(match, `styles.css 缺规则 ${selector}`).not.toBeNull();
  return required(required(match)[1]);
}
const closeOverlays = (): void => {
  for (const mask of document.querySelectorAll<OverlayMask>('.ov-mask, .cmd-overlay')) {
    if (typeof mask.close === 'function') mask.close(); else mask.remove();
  }
};

describe('窄窗（960px）与高缩放（150%）保护：规则常驻，不依赖媒体查询', () => {
  it('工具栏可横向滚动且不显示滚动条；按钮与分组不收缩', () => {
    const toolbar = rule('.toolbar');
    expect(toolbar).toMatch(/overflow-x:auto/);
    expect(toolbar).toMatch(/overflow-y:hidden/);
    expect(toolbar).toMatch(/scrollbar-width:none/);
    expect(css).toMatch(/\.toolbar>\*,\.toolbar-left>\*,\.toolbar-context>\*,\.toolbar-right\{flex-shrink:0\}/);
  });

  it('状态栏：路径提示先收缩并可省略，状态格不收缩，整条不溢出视口（右侧可写灯不被挤出）', () => {
    const bar = rule('.statusbar');
    expect(bar).toMatch(/min-width:0/);
    expect(bar).toMatch(/overflow:hidden/);
    const hint = rule('.st-hint');
    expect(hint).toMatch(/flex:0 \d+ auto/);
    expect(hint).toMatch(/min-width:0/);
    expect(hint).toMatch(/text-overflow:ellipsis/);
    expect(rule('.st-cell')).toMatch(/flex-shrink:0/);
  });

  it('命令面板不超出视口', () => {
    expect(rule('.cmd-palette')).toMatch(/max-width:calc\(100vw - 24px\)/);
  });
});

describe('弹窗控件对齐与说明', () => {
  afterEach(closeOverlays);

  it('链接弹窗：两个输入框统一使用 .dlg-input 样式', () => {
    const host = document.createElement('div');
    const view = new EditorView({ parent: host, state: EditorState.create({ doc: 'hello world' }) });
    editMarkdownLink(view, () => true);
    const inputs = [...document.querySelectorAll<HTMLInputElement>('.ov-mask .ov-body input')];
    expect(inputs).toHaveLength(2);
    expect(inputs.map(input => input.classList.contains('dlg-input'))).toEqual([true, true]);
    view.destroy();
  });

  it('文本规范化面板：操作按钮收进右对齐的底部按钮栏（与弹窗底栏同一口径）', () => {
    const body = normalizeSaveDialog({ path: 'C:\\a.txt', title: '规范化', flash: vi.fn() });
    const row = body.querySelector<HTMLElement>(':scope > .ov-row');
    expect(row, '规范化面板的保存按钮应在 .ov-row 底栏里').not.toBeNull();
    expect([...required(row).querySelectorAll('button.dlg-btn')].map(button => button.textContent)).toContain(t('cmp.saveAsNew'));
    expect(body.querySelector(':scope > button.dlg-btn.primary'), '保存按钮不再直接挂在正文末尾').toBeNull();
    expect(rule('.ov-row')).toMatch(/justify-content:flex-end/);
  });

  it('跨文件查找：四个复选框都有悬停说明', () => {
    const panel = findInFilesPanel('C:\\', () => {});
    const tips = [...panel.querySelectorAll<HTMLInputElement>('label.tv-bar-cb input[type="checkbox"]')].map(cb => cb.title);
    expect(tips).toEqual([t('fb.caseTip'), t('fb.wordTip'), t('fb.regexTip'), t('fif.respectGitignoreTip')]);
    panel.dispose();
  });

  it('图床设置：底部按钮栏右对齐，带「取消」（不保存直接关闭）', async () => {
    await startShell();
    const before = JSON.stringify(shell.getSettings());
    shell.runAction('tools.imageHost');
    await vi.waitFor(() => expect(document.querySelector('.ih-foot')).toBeTruthy());
    // 表单较长时正文在框内滚动：测试连接与保存 / 取消钉在滚动区底部，不必滚到底才够得着
    const foot = document.querySelector<HTMLElement>('.ov-mask .ov-body > .ih-foot');
    if (!foot) throw new Error('图床设置的测试连接与保存 / 取消应钉在 .ih-foot 底栏里');
    expect(rule('.ih-foot')).toMatch(/position:sticky/);
    const rows = [...foot.querySelectorAll<HTMLElement>(':scope > .ov-row')];
    const row = rows.find(r => [...r.querySelectorAll('button.dlg-btn')].some(button => button.textContent === t('ed.save')));
    expect(row, '图床设置的保存 / 取消应在 .ov-row 底栏里').not.toBeNull();
    const labels = [...required(row).querySelectorAll('button.dlg-btn')].map(button => button.textContent);
    expect(labels).toContain(t('ed.save'));
    expect(labels).toContain(t('common.cancel'));
    expect(rows.some(r => [...r.querySelectorAll('button.dlg-btn')].some(button => button.textContent === t('set.ihTestConnection')))).toBe(true);
    expect(document.querySelector('.ov-mask .ov-body > button.dlg-btn'), '保存按钮不再直接挂在正文末尾').toBeNull();
    required([...required(row).querySelectorAll<HTMLButtonElement>('button.dlg-btn')].find(button => button.textContent === t('common.cancel'))).click();
    await settle();
    expect(document.querySelector('.ov-mask')).toBeNull();
    expect(JSON.stringify(shell.getSettings())).toBe(before);
  });
});

describe('样式表完整性', () => {
  it('每个样式文件的注释都成对闭合：未闭合的注释会把它后面的规则整段吞掉', () => {
    const files = readdirSync('src', { recursive: true }).filter(file => String(file).endsWith('.css')).map(String);
    expect(files.length).toBeGreaterThan(5);
    for (const file of files) {
      const text = readFileSync(`src/${file}`, 'utf8');
      const opens = text.match(/\/\*/g)?.length ?? 0, closes = text.match(/\*\//g)?.length ?? 0;
      expect(closes, `${file} 的注释未闭合`).toBe(opens);
    }
    // 根布局规则紧跟在可能被吞掉的位置之后：直接确认它们还在
    expect(css).toMatch(/^html,body\{height:100%;overflow:hidden\}$/m);
    expect(css).toMatch(/^body\{[^}]*display:flex;flex-direction:column;/m);
  });
});
