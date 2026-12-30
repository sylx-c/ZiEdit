// @vitest-environment jsdom
import { required } from './required';
import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { EditorState } from '@codemirror/state';
import { ICONS } from '../src/shell/icons';
import { ActionRegistry } from '../src/shell/action-model';
import { buildToolbar } from '../src/shell/menubar-toolbar';
import { openPalette } from '../src/shell/palette-theme';
import { applyFormat, MD_INLINE_COMMANDS, MD_BLOCK_COMMANDS } from '../src/markdown-view/mdformat';
import { shellSource, shellSources, withOptionalCtx } from './shell-sources';

const source = (path: string) => readFileSync(new URL('../' + path, import.meta.url), 'utf8');
const app = shellSource('chrome-service');
const actions = shellSource('actions/toolbar-actions');
const menus = shellSource('shell-menus');
const paletteTheme = source('src/shell/palette-theme.ts');

describe('产品打磨 P2 Markdown 入口', () => {
  it('两类菜单分桶不重叠且链接属行内、正文与表格属块级（即时渲染右键的「段落 ▸ / 格式 ▸」与工具栏共用同一命令清单）', () => {
    expect(MD_INLINE_COMMANDS.map(x => x[0])).toEqual([
      'bold', 'italic', 'underline', 'inlineCode', 'strike', 'highlight', 'superscript', 'subscript', 'link', 'clearFormat',
    ]);
    expect(MD_BLOCK_COMMANDS.map(x => x[0])).toEqual([
      'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'paragraph', 'promoteHeading', 'demoteHeading',
      'quote', 'callout:NOTE', 'callout:TIP', 'callout:IMPORTANT', 'callout:WARNING', 'callout:CAUTION',
      'ul', 'ol', 'task', 'codeBlock', 'mathBlock', 'table', 'hr', 'toc',
    ]);
    // 行内与块级两张清单互不重叠；每个命令都有文案
    const inline = MD_INLINE_COMMANDS.map(x => x[0]);
    for (const [cmd, key] of MD_BLOCK_COMMANDS) {
      expect(inline, cmd).not.toContain(cmd);
      expect(key, cmd).toMatch(/^md\./);
    }
    expect(menus).toContain('MD_INLINE_COMMANDS.map');
    expect(menus).toContain('of ctx.MD_BLOCK_COMMANDS');
    // 排版子菜单只属于即时渲染：源码面的右键不再挂「段落 ▸ / 格式 ▸」
    const editMenu = required(/editViewMenu: function editViewMenu[\s\S]*?\n {4}\},\n/.exec(menus))[0];
    expect(editMenu).not.toContain("'ctx.paragraph'");
    expect(editMenu).not.toContain("$t('ctx.format')");
    expect(editMenu).not.toContain('MD_BLOCK_COMMANDS');
    expect(editMenu).not.toContain('MD_INLINE_COMMANDS');
    expect(menus).toContain('editMarkdownLink(');
    // 工具栏与右键「段落 / 格式」同一落点 MarkdownSurface.runFormatCommand（链接、表格带对话框；纯格式命令对这两项不处理）
    expect(actions).toMatch(withOptionalCtx("callMethod('runFormatCommand', cmd)"));
    const format = source('src/markdown-view/pm/format.ts');
    expect(format).toContain('export function runMarkdownFormat(');
    expect(actions).toContain("'tbmd.bold'"); // 即时渲染工具栏的格式钮仍注册在同一清单上
  });

  it('正文去除标题、插表沿用唯一模板', () => {
    const state = EditorState.create({ doc: '## 标题' });
    const result = applyFormat(state.doc, [{ from: 0, to: 5 }], 'paragraph');
    expect(state.update({ changes: result.changes }).state.doc.toString()).toBe('标题');
    const table = applyFormat(EditorState.create().doc, [{ from: 0, to: 0 }], 'table');
    expect(EditorState.create().update({ changes: table.changes }).state.doc.toString()).toContain('| --- | --- | --- |');
    expect(menus).toMatch(withOptionalCtx('runMdFormat(v.view, cmd)'));
    expect(actions).toMatch(withOptionalCtx('ctx.chrome.runSourceMdFormat(source, cmd)'));
    // 源码态插表模板只在 mdformat 一处：壳层任意模块都不得各写一份
    for (const src of shellSources()) expect(src).not.toContain('| --- | --- | --- |');
    // PM 表格由输入规则 / 工具条建表（ac-018-table-nodeview 锁），不复用源码模板字符串
    expect(source('src/markdown-view/pm/format.ts')).toContain("'table'");
  });

  it('popup 按钮有独立类名、指示符与 aria，禁用态阻止入口且保留 title 提示', () => {
    const popup = vi.fn();
    const reg = new ActionRegistry();
    reg.add({ id: 'heading', label: 'md.headingBtn', group: 'edit', icon: 'heading', popup, enabled: () => false, run: () => {} });
    const root = document.createElement('div');
    buildToolbar(root, () => ({ left: [], context: [{ action: 'heading' }], right: [] }), reg).refresh();
    const button = required(root.querySelector('button'));
    expect(button.classList.contains('has-popup')).toBe(true);
    expect(button.querySelector('.popup-indicator')?.textContent).toBe('▾');
    expect(button.getAttribute('aria-haspopup')).toBe('menu');
    // 禁用态不用 disabled 属性（2026-10 反馈）：Chromium/WebView2 对 disabled 元素不显示 title
    // 悬停提示；改样式类 + aria-disabled，入口由 enabled 守卫阻止
    expect(button.disabled).toBe(false);
    expect(button.classList.contains('disabled')).toBe(true);
    expect(button.getAttribute('aria-disabled')).toBe('true');
    button.click();
    expect(popup).not.toHaveBeenCalled();
    expect(paletteTheme).toContain('.filter(d => !d.popup && reg.isEnabled(d.id))');
  });

  it('八枚格式图标齐备', () => {
    for (const key of ['bold', 'italic', 'strike', 'inlineCode', 'codeBlock', 'link', 'table', 'heading'] as const)
      expect(ICONS[key]).toContain('<path');
  });

  it('命令面板不展示无法执行的 popup 动作', () => {
    const reg = new ActionRegistry();
    reg.add({ id: 'popup', label: 'Popup sentinel', group: 'edit', popup: () => {}, run: () => {} });
    reg.add({ id: 'normal', label: 'Executable sentinel', group: 'edit', run: () => {} });
    reg.add({ id: 'locked', label: 'Read-only sentinel', group: 'edit', availability: () => ({ enabled: false, reasonKey: 'action.readOnly' }), run: () => {} });
    openPalette(reg);
    const labels = [...document.querySelectorAll('.cmd-item')].map(el => el.textContent);
    expect(labels).toContain('Executable sentinel');
    expect(labels).not.toContain('Popup sentinel');
    expect(labels).not.toContain('Read-only sentinel');
    document.querySelector('.cmd-overlay')?.remove();
  });

  it('源码与预览格式段齐备，预览或只读不可格式化', () => {
    // 010：工具栏中段统一取活动描述；app.ts 只留一条挂载完成前的单一默认（不再按路由枚举）
    expect(app).toContain("workbench.state.activity.current?.providers.context?.() ?? (tab ? textContext() : undefined)");
    for (const src of shellSources()) expect(src).not.toContain("mode === 'split'");
    // 可改文档动作（含 tbmd.*）的统一权限包装：渲染预览（'md'）下一律禁用
    expect(shellSource('action-registry')).toMatch(withOptionalCtx("ctx.state.modeOf(tab) !== 'md'"));
    expect(actions).toContain('enabled: canFormatMarkdown');
    expect(menus).toContain('v.isReadOnly');
  });

  it('树改键、重做别名、跳转恒在工具栏左段，列操作按矩形置灰', () => {
    expect(shellSource('actions/view-appearance-actions')).toContain("id: 'view.toggleTree', label: 'act.toggleTree', shortcut: 'Ctrl+Shift+B'");
    expect(shellSource('actions/file-edit-actions')).toContain("shortcut: 'Ctrl+Shift+Z'");
    expect(app).toContain("{ action: 'find.find' }, { action: 'find.replace' }, { action: 'find.goto' }");
    // 需要矩形选区的项在没有矩形时置灰，只读时一律置灰（change 的第二个参数 = 必须有矩形）
    for (const key of ['deleteCol', 'cutCol', 'sumCol', 'sumColInsert', 'alignLeft', 'alignCenter', 'alignRight'])
      expect(menus, key).toMatch(new RegExp(`\\[\\$t\\('ed\\.${key}'\\), change\\(.*true\\)\\]`));
    expect(menus).toContain("[$t('ed.pasteCol'), change(() => void v.cmdPaste({ force: true }))]");
    expect(menus).toContain("$t('ed.columnFillToEnd')");
    expect(shellSource('actions/edit-surface-dispatch')).toContain('undoDepth(state)');
    expect(shellSource('actions/edit-surface-dispatch')).toContain('redoDepth(state)');
  });

  it('图片 checked 接线互斥（displayMode getter 由主会话补齐）', () => {
    expect(actions).toContain("displayMode === 'fit'");
    expect(actions).toContain("displayMode === '100'");
  });
});

describe('源码格式命令回归（评审发现）', () => {
  const apply = (docText: string, from: number, to: number, cmd: Parameters<typeof applyFormat>[2]) => {
    const state = EditorState.create({ doc: docText });
    const result = applyFormat(state.doc, [{ from, to }], cmd);
    const first = result.selection[0];
    const next = state.update({ changes: result.changes, selection: first ? { anchor: first.anchor, head: first.head } : undefined });
    return { doc: next.state.doc.toString(), selection: next.state.selection.main };
  };
  it('标题升降级保留标题文本；六级再降为普通段落', () => {
    expect(apply('# 标题', 0, 4, 'demoteHeading').doc).toBe('## 标题');
    expect(apply('###### 标题', 0, 4, 'demoteHeading').doc).toBe('标题');
    expect(apply('### 标题', 0, 4, 'promoteHeading').doc).toBe('## 标题');
    expect(apply('## 标题', 0, 4, 'paragraph').doc).toBe('标题');
  });
  it('提示块：同类型再按一次解除，换类型只替换首行标记', () => {
    const quoted = '> [!NOTE]\n> 提示正文';
    expect(apply(quoted, 0, quoted.length, 'callout:NOTE').doc).toBe('\n提示正文');
    expect(apply(quoted, 0, quoted.length, 'callout:TIP').doc).toBe('> [!TIP]\n> 提示正文');
    expect(apply('普通行', 0, 0, 'callout:NOTE').doc).toBe('> [!NOTE] 普通行');
  });
  it('空文档插入提示块不会把光标算出文档之外', () => {
    const { doc, selection } = apply('', 0, 0, 'callout:NOTE');
    expect(doc).toBe('> [!NOTE]');
    expect(selection.head).toBeLessThanOrEqual(doc.length);
  });
  it('上下标：含空白的选区改用 HTML 标签（^…^ / ~…~ 不接受空白）', () => {
    expect(apply('a b', 0, 3, 'superscript').doc).toBe('<sup>a b</sup>');
    expect(apply('a b', 0, 3, 'subscript').doc).toBe('<sub>a b</sub>');
    expect(apply('ab', 0, 2, 'superscript').doc).toBe('^ab^');
  });
});
