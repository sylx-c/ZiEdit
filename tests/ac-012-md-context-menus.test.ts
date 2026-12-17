// @vitest-environment jsdom
// Markdown 右键菜单契约（US1）：
// ① 全应用的右键菜单里不再有「Markdown 模式 ▸」——形态切换只留在状态栏的模式格；
// ② 即时渲染的右键按落点给出完整菜单（表格 / 代码块 / 图片 / 链接的专属组、编辑与多格式复制、段落 ▸ / 格式 ▸），
//    动作一律回到编辑器；
// ③ 渲染预览的右键严格只读；
// ④ 源码模式的右键是纯文本菜单，不再挂「段落 ▸ / 格式 ▸」。
// 两层：菜单装配函数的单元契约 → 经壳层真实路由的端到端（各视图右键 → 应用内菜单 DOM）。
import { required } from './required';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { t } from '../src/common/i18n';
import { MD_BLOCK_COMMANDS, MD_INLINE_COMMANDS } from '../src/markdown-view/md-commands';
import type { MarkdownContextHit, MarkdownSurface } from '../src/markdown-view/pm/view';
import type { CtxMenuChildren, CtxMenuItem, CtxMenuParent } from '../src/shell/chrome';
import { ViewActivity } from '../src/shell/view-lifecycle';
import { createShellMenus, type ShellMenusCtx } from '../src/shell/shell-menus';

/** 任何右键菜单里都不许再出现的文案（两种语言）。 */
const FORBIDDEN = ['Markdown 模式', 'Markdown Mode', 'Markdown Mode ▸', 'Markdown 模式 ▸'];
/** 菜单里的勾选前缀与占位全角空格不算文案。 */
const plain = (label: string): string => label.replace(/^[✓✔]\s*|^　/, '');
interface Entry { label: string; enabled: boolean; children?: Entry[] }
function outline(items: CtxMenuChildren): Entry[] {
  return items.flatMap((item): Entry[] => {
    if (item === 'sep') return [];
    const [label, fn, children] = item;
    return [{ label: plain(label), enabled: fn !== null, children: children ? outline(children) : undefined }];
  });
}
const labelsOf = (entries: Entry[]): string[] => entries.map(entry => entry.label);
const entry = (entries: Entry[], label: string): Entry => {
  const found = entries.find(item => item.label === label);
  expect(found, `菜单里应有「${label}」，实际：${labelsOf(entries).join(' | ')}`).toBeDefined();
  return required(found);
};
function deepLabels(entries: Entry[]): string[] {
  return entries.flatMap(entry => [entry.label, ...(entry.children ? deepLabels(entry.children) : [])]);
}

// ── 菜单装配函数的单元契约 ──

class FakeEditView {
  isReadOnly = false;
  view = { marker: 'editor-view' };
  multi = false; columnMode = false; rect = false;
  calls: string[] = [];
  hasMultiSelection() { return this.multi; }
  isColumnModeOn() { return this.columnMode; }
  hasColumnRect() { return this.rect; }
  cmUndo() { this.calls.push('undo'); } cmRedo() { this.calls.push('redo'); } cmCut() { this.calls.push('cut'); }
  cmCopy() { this.calls.push('copy'); } cmPaste() { this.calls.push('paste'); } cmSelectAll() { this.calls.push('selectAll'); }
  cmToggleComment() { this.calls.push('toggleComment'); }
  openFindBar() { this.calls.push('find'); } openReplace() { this.calls.push('replace'); }
  cmdNumbering() { this.calls.push('numbering'); } cmdFill() { this.calls.push('fill'); }
}
class FakeTextView {
  rect = false;
  hasRectSelection() { return this.rect; }
  openFindBar() {} openGotoBar() {} rectCopyText() { return Promise.resolve('rect'); }
}
const MD_TAB = { path: 'C:\\doc.md', route: 'text', language: 'Markdown' } as never;
const TXT_TAB = { path: 'C:\\doc.txt', route: 'text', language: 'Text' } as never;

let captured: Array<{ items: CtxMenuItem[]; x: number; y: number }> = [];
/** reg 的替身形状：用例断言它收到了哪条动作 id（其余 ctx 字段保持宽松）。 */
type ShellMenusTestCtx = Record<string, unknown> & { reg?: { run: ReturnType<typeof vi.fn>; availability: () => { enabled: boolean } } };
function build(overrides: Record<string, unknown> = {}): { menus: ReturnType<typeof createShellMenus>; ctx: ShellMenusTestCtx } {
  captured = [];
  const ctx: ShellMenusTestCtx = {
    EDIT_LIMIT: 10 * 1024 * 1024,
    MD_BLOCK_COMMANDS, MD_INLINE_COMMANDS,
    activeTab: () => null, currentView: null, deletedPaths: new Map(), dirtyPaths: new Map(),
    ensureMdCommands: async () => undefined,
    ihEnabled: () => false,
    lineBatchMenuItems: (writable = true) => [['排序', writable ? () => {} : null], ['去重', writable ? () => {} : null]],
    localImageRefAt: () => null,
    menu: (items: CtxMenuItem[], x: number, y: number) => { captured.push({ items, x, y }); return document.createElement('div'); },
    modeOf: () => 'edit',
    reg: { run: vi.fn(), availability: () => ({ enabled: true }) },
    settings: { readOnlyMode: false },
    store: { tabs: [] },
    withEdit: vi.fn(),
    ...overrides,
  };
  const view = ctx.currentView;
  if (view instanceof FakeEditView || view instanceof FakeTextView) {
    const activity = new ViewActivity(() => 1);
    const source = view instanceof FakeEditView;
    activity.activate(activity.open({
      instance: view, kind: source ? 'edit' : 'text', tabKey: 'doc', epoch: 1,
      providers: source ? { source: view as never } : { streamText: view as never },
      hooks: { release: vi.fn() },
    }));
  }
  Object.assign(ctx, {
    state: ctx, chrome: ctx,
    docs: { ...ctx, store: { deleted: ctx.deletedPaths, dirty: ctx.dirtyPaths } },
  });
  return { menus: createShellMenus(ctx as unknown as ShellMenusCtx), ctx };
}
/** 最近一次弹出的菜单（提纲形式），并核对弹出位置原样转交。 */
const open = (): Entry[] => {
  const { items, x, y } = required(captured.at(-1));
  expect([x, y]).toEqual([120, 80]);
  return outline(items);
};
/** 最近一次菜单里的叶子项（略去分隔线），可按出现次序直接执行。 */
const lastLeaves = (): Array<[string, (() => void) | null, CtxMenuChildren?]> =>
  required(captured.at(-1)).items.filter(item => item !== 'sep');
const HIT: MarkdownContextHit = {
  mode: 'wysiwyg', hasSelection: false, inTable: false, tableAlign: null, codeBlock: null, image: null, link: null,
  canUndo: false, canRedo: false, activeBlockType: 'paragraph', activeMarks: new Set<string>(),
};
const hit = (patch: Partial<MarkdownContextHit>): MarkdownContextHit => ({ ...HIT, ...patch });
const surface = (readOnly = false): MarkdownSurface & { execContextAction: ReturnType<typeof vi.fn> } =>
  ({ isReadOnly: readOnly, execContextAction: vi.fn(() => true) }) as unknown as MarkdownSurface & { execContextAction: ReturnType<typeof vi.fn> };

describe('源码模式 / 查看面的右键：纯文本菜单，不含形态切换与排版子菜单', () => {
  it('Markdown 源码：撤销、重做 | 剪切、复制、粘贴、全选 | 查找、替换、跳行；没有「段落 ▸」「格式 ▸」「Markdown 模式」', () => {
    const view = new FakeEditView();
    const { menus } = build({ currentView: view });
    menus.editViewMenu(MD_TAB, 120, 80);
    const entries = open();
    expect(labelsOf(entries)).toEqual([t('act.undo'), t('act.redo'), t('act.cut'), t('act.copy'), t('act.paste'), t('act.selectAll'),
      t('act.find'), t('act.replace'), t('act.gotoLine'), t('act.toggleComment')]);
    expect(entries.every(entry => entry.enabled && !entry.children)).toBe(true);
    expect(labelsOf(entries)).not.toContain(t('ctx.paragraph'));
    expect(labelsOf(entries)).not.toContain(t('ctx.format'));
    // Markdown 源码不提供行批处理（适用矩阵由 lineBatchAllowed 单一判决）
    expect(labelsOf(entries)).not.toContain(t('menu.lineBatch'));
    // 逐项执行：落到编辑面的对应命令（撤销、复制、替换）
    const items = lastLeaves();
    (items[0][1] as () => void)(); (items[3][1] as () => void)(); (items[7][1] as () => void)();
    expect(view.calls).toEqual(['undo', 'copy', 'replace']);
  });

  it('只读态（全局只读或标签锁）：改写文档的项禁灰，只读项照常可用', () => {
    const view = Object.assign(new FakeEditView(), { isReadOnly: true });
    const { menus } = build({ currentView: view });
    menus.editViewMenu(MD_TAB, 120, 80);
    const entries = open();
    expect(labelsOf(entries)).toHaveLength(10);
    const enabled = Object.fromEntries(entries.map(entry => [entry.label, entry.enabled]));
    expect(enabled).toMatchObject({
      [t('act.undo')]: false, [t('act.redo')]: false, [t('act.cut')]: false, [t('act.copy')]: true, [t('act.paste')]: false,
      [t('act.selectAll')]: true, [t('act.find')]: true, [t('act.replace')]: false, [t('act.gotoLine')]: true,
      [t('act.toggleComment')]: false,
    });
  });

  it('有矩形 / 多光标 / 列模式时追加「列操作 ▸」（四组，分隔线分组）；只读时整组禁灰', () => {
    const view = Object.assign(new FakeEditView(), { rect: true });
    const { menus } = build({ currentView: view });
    menus.editViewMenu(TXT_TAB, 120, 80);
    const entries = open();
    expect(labelsOf(entries).slice(-2)).toEqual([t('ctx.colOps'), t('menu.lineBatch')]);
    const column = required(entry(entries, t('ctx.colOps')).children);
    expect(column.filter(item => item.label === '').length).toBe(0);
    // 分隔线在提纲里被略去：四组的项数依次是 4 / 6 / 6 / 3
    expect(labelsOf(column)).toEqual([
      t('ed.columnFillToEnd'), t('ed.number'), t('col.pad'), t('ed.blankCol'),
      t('ed.upper'), t('ed.lower'), t('ed.incCol'), t('ed.decCol'), t('col.sortAsc'), t('col.sortDesc'), t('col.dedupe'),
      t('ed.alignLeft'), t('ed.alignCenter'), t('ed.alignRight'), t('ed.sumCol'), t('ed.sumColInsert'),
      t('ed.cutCol'), t('ed.pasteCol'), t('ed.deleteCol'),
    ]);
    expect(column.every(item => item.enabled)).toBe(true);
    expect(required(entry(entries, t('menu.lineBatch')).children).map(item => item.enabled)).toEqual([true, true]);
    // 原始菜单里「列操作」内确有 4 条分隔线（四组之间）
    const raw = required(required(lastLeaves().find(item => plain(item[0]) === t('ctx.colOps')))[2]);
    expect(raw.filter(item => item === 'sep')).toHaveLength(3); // 四组之间三条分隔线
    // 执行一项：落到编辑面的列命令
    const numbering = required(raw.find(item => item !== 'sep' && plain(item[0]) === t('ed.number')));
    (numbering[1] as () => void)();
    expect(view.calls).toEqual(['numbering']);

    const locked = Object.assign(new FakeEditView(), { rect: true, isReadOnly: true });
    const { menus: readOnlyMenus } = build({ currentView: locked });
    readOnlyMenus.editViewMenu(TXT_TAB, 120, 80);
    const lockedEntries = open();
    expect(required(entry(lockedEntries, t('ctx.colOps')).children).every(item => !item.enabled)).toBe(true);
    expect(required(entry(lockedEntries, t('menu.lineBatch')).children).map(item => item.enabled)).toEqual([false, false]);
  });

  it('Markdown 源码里光标落在本地图片引用上：图床已启用时追加「上传图片到图床」，未启用时不出现', () => {
    const view = new FakeEditView();
    const rewriteLocalRef = vi.fn(async () => undefined);
    const localImageRefAt = (editor: unknown) => (editor === view.view ? { ref: 'images/a.png', from: 4 } : null);
    const { menus } = build({ currentView: view, ihEnabled: () => true, localImageRefAt, rewriteLocalRef });
    menus.editViewMenu(MD_TAB, 120, 80);
    const entries = open();
    expect(labelsOf(entries).at(-1)).toBe(t('ctx.uploadImage'));
    (lastLeaves().at(-1) as [string, () => void])[1]();
    expect(rewriteLocalRef).toHaveBeenCalledWith(MD_TAB, 'images/a.png', 4);
    const { menus: off } = build({ currentView: view, ihEnabled: () => false, localImageRefAt, rewriteLocalRef });
    off.editViewMenu(MD_TAB, 120, 80);
    expect(labelsOf(open())).not.toContain(t('ctx.uploadImage'));
  });

  it('流式查看面：查找、跳行（有选区 / 矩形选区时追加对应的复制）；不含形态切换与排版项', () => {
    const tv = new FakeTextView();
    const { menus } = build({ currentView: tv });
    menus.textViewMenu(TXT_TAB, 120, 80);
    expect(labelsOf(open())).toEqual([t('act.find'), t('act.gotoLine')]);
    tv.rect = true;
    menus.textViewMenu(TXT_TAB, 120, 80);
    expect(labelsOf(open())).toEqual([t('ctx.copyRect'), t('act.find'), t('act.gotoLine')]);
  });
});

describe('渲染面的右键菜单', () => {
  it('渲染预览严格只读：只有复制 / 复制为 / 复制代码块 / 打开与复制链接 / 全选 / 查找，没有任何改写文档的项', () => {
    const target = surface(true);
    const { menus, ctx } = build();
    menus.markdownSurfaceMenu(target as never, hit({ mode: 'md', hasSelection: true, codeBlock: { pos: 1, lang: 'ts', text: 'x' },
      link: { from: 2, to: 3, href: 'https://example.com', text: 'ex', canOpen: true } }), 120, 80);
    const entries = open();
    expect(labelsOf(entries)).toEqual([t('ctx.copySel'), t('ctx.copyAsMarkdown'), t('ctx.copyAsPlainText'), t('ctx.copyAsHtml'),
      t('ctx.copyCode'), t('md.linkOpen'), t('md.linkCopyAddress'), t('act.selectAll'), t('act.find')]);
    expect(entries.every(entry => entry.enabled && !entry.children)).toBe(true);
    // 逐项执行：除「查找」交给动作注册表外，全部是只读动作，经表面回到编辑器
    const items = lastLeaves() as Array<[string, () => void]>;
    for (const [, run] of items) run();
    expect(target.execContextAction.mock.calls.map(call => call[0])).toEqual(['copy', 'copyAsMarkdown', 'copyAsPlainText', 'copyAsHtml',
      'copyCode', 'openLink', 'copyLinkAddress', 'selectAll']);
    expect(required(ctx.reg).run).toHaveBeenCalledExactlyOnceWith('find.find');
    // 落点没有任何上下文：只剩全选与查找
    menus.markdownSurfaceMenu(target as never, hit({ mode: 'md' }), 120, 80);
    expect(labelsOf(open())).toEqual([t('act.selectAll'), t('act.find')]);
    // 链接不可打开时没有「打开链接」，仍有「复制链接地址」
    menus.markdownSurfaceMenu(target as never, hit({ mode: 'md', link: { from: 2, to: 3, href: 'file:///x', text: 'f', canOpen: false } }), 120, 80);
    expect(labelsOf(open())).toEqual([t('md.linkCopyAddress'), t('act.selectAll'), t('act.find')]);
  });

  it('即时渲染：撤销 / 重做 | 剪切、复制、复制为 ▸、粘贴、粘贴为纯文本 | 全选 | 段落 ▸、格式 ▸', () => {
    const target = surface();
    const { menus } = build();
    menus.markdownSurfaceMenu(target as never, hit({ canUndo: true }), 120, 80);
    const entries = open();
    expect(labelsOf(entries)).toEqual([t('act.undo'), t('act.redo'), t('act.cut'), t('act.copy'), t('ctx.copyAs'), t('act.paste'),
      t('ctx.pastePlain'), t('act.selectAll'), t('ctx.paragraph'), t('ctx.format')]);
    // 可用性随落点判别：没有选区时剪切 / 复制 / 复制为里的各项禁灰；没有可重做的历史时「重做」禁灰
    const enabled = Object.fromEntries(entries.map(entry => [entry.label, entry.enabled]));
    expect(enabled).toMatchObject({ [t('act.undo')]: true, [t('act.redo')]: false, [t('act.cut')]: false, [t('act.copy')]: false,
      [t('act.paste')]: true, [t('ctx.pastePlain')]: true, [t('act.selectAll')]: true, [t('ctx.paragraph')]: true, [t('ctx.format')]: true });
    expect(required(entry(entries, t('ctx.copyAs')).children).map(item => [item.label, item.enabled])).toEqual([
      [t('ctx.copyAsMdShort'), false], [t('ctx.copyAsPlainShort'), false], [t('ctx.copyAsHtmlShort'), false],
    ]);
    // 动作一律回到编辑器（撤销、粘贴）
    const base = lastLeaves() as Array<[string, () => void]>;
    base[0][1](); base[5][1]();
    expect(target.execContextAction.mock.calls.map(call => call[0])).toEqual(['undo', 'paste']);
    // 有选区、有可重做的历史：相应的项随之可用
    menus.markdownSurfaceMenu(target as never, hit({ hasSelection: true, canRedo: true }), 120, 80);
    const withSelection = open();
    expect(entry(withSelection, t('act.redo')).enabled).toBe(true);
    expect(entry(withSelection, t('act.cut')).enabled).toBe(true);
    expect(required(entry(withSelection, t('ctx.copyAs')).children).every(item => item.enabled)).toBe(true);
  });

  it('段落 ▸：标题 1–6、普通段落、提升 / 降低级别 | 引用、提示块 ▸（五种）| 无序、有序、任务列表 | 代码块、公式块、插入表格、分隔线、目录', () => {
    const target = surface();
    const { menus } = build();
    menus.markdownSurfaceMenu(target as never, hit({}), 120, 80);
    const entries = open();
    const paragraphItem = required(lastLeaves().find(item => plain(item[0]) === t('ctx.paragraph')));
    // 原始菜单里的分组：四组之间各一条分隔线
    expect(required(paragraphItem[2]).filter(item => item === 'sep')).toHaveLength(3);
    const paragraph = required(entry(entries, t('ctx.paragraph')).children);
    expect(labelsOf(paragraph)).toEqual([t('md.h1'), t('md.h2'), t('md.h3'), t('md.h4'), t('md.h5'), t('md.h6'), t('md.paragraph'),
      t('md.promoteHeading'), t('md.demoteHeading'), t('md.quote'), t('md.calloutMenu'), t('md.list'), t('md.orderedList'), t('md.taskList'),
      t('md.codeBlock'), t('md.mathBlock'), t('md.table.insertTitle'), t('md.hr'), t('md.toc')]);
    expect(labelsOf(required(entry(paragraph, t('md.calloutMenu')).children))).toEqual([
      t('md.calloutNOTE'), t('md.calloutTIP'), t('md.calloutIMPORTANT'), t('md.calloutWARNING'), t('md.calloutCAUTION'),
    ]);
    // 清单里的每一条命令都在菜单里出现且只出现一次（五种提示块收进子菜单）
    const every = deepLabels(paragraph);
    for (const [cmd, key] of MD_BLOCK_COMMANDS) {
      expect(every.filter(item => item === (cmd === 'table' ? t('md.table.insertTitle') : t(key))), cmd).toHaveLength(1);
    }
    expect(every).toHaveLength(MD_BLOCK_COMMANDS.length + 1); // 另有「提示块 ▸」这一个父项
    // 执行：标题 2、插入表格、提示块·技巧
    const rawParagraph = required(paragraphItem[2]);
    const run = (label: string, within: CtxMenuChildren): void => {
      const found = within.find(item => item !== 'sep' && plain(item[0]) === label);
      expect(found, `子菜单里应有「${label}」`).toBeDefined();
      (required(found)[1] as () => void)();
    };
    run(t('md.h2'), rawParagraph);
    run(t('md.table.insertTitle'), rawParagraph);
    const callouts = required(required(rawParagraph.find((item): item is CtxMenuParent => item !== 'sep' && plain(item[0]) === t('md.calloutMenu')))[2]);
    run(t('md.calloutTIP'), callouts);
    expect(target.execContextAction.mock.calls.map(call => call[0])).toEqual([{ format: 'h2' }, { format: 'table' }, { format: 'callout:TIP' }]);
  });

  it('格式 ▸：加粗、斜体、下划线、行内代码、删除线、高亮、上标、下标、超链接 | 清除格式（与命令清单同源同序）', () => {
    const target = surface();
    const { menus } = build();
    menus.markdownSurfaceMenu(target as never, hit({}), 120, 80);
    const format = required(entry(open(), t('ctx.format')).children);
    expect(labelsOf(format)).toEqual(MD_INLINE_COMMANDS.map(([, key]) => t(key)));
    expect(format.every(item => item.enabled)).toBe(true);
    const rawFormat = required(required(lastLeaves().find(item => plain(item[0]) === t('ctx.format')))[2]);
    for (const [, run] of rawFormat as Array<[string, () => void]>) run();
    expect(target.execContextAction.mock.calls.map(call => call[0])).toEqual(MD_INLINE_COMMANDS.map(([cmd]) => ({ format: cmd })));
  });

  it('表格：列对齐 ▸（当前项勾选）、插行插列、移动行列、复制为 Markdown、删行删列删表，置顶于基础组之前', () => {
    const target = surface();
    const { menus } = build();
    menus.markdownSurfaceMenu(target as never, hit({ inTable: true, tableAlign: 'center' }), 120, 80);
    const entries = open();
    const tableGroup = labelsOf(entries).slice(0, 13);
    expect(tableGroup).toEqual([t('md.table.alignMenu'), t('md.table.insertRowAbove'), t('md.table.insertRowBelow'), t('md.table.insertColLeft'),
      t('md.table.insertColRight'), t('md.table.moveRowUp'), t('md.table.moveRowDown'), t('md.table.moveColLeft'), t('md.table.moveColRight'),
      t('md.table.copyMarkdown'), t('md.table.removeRow'), t('md.table.removeCol'), t('md.table.removeTable')]);
    expect(labelsOf(entries).slice(13, 15)).toEqual([t('act.undo'), t('act.redo')]);
    expect(labelsOf(required(entry(entries, t('md.table.alignMenu')).children))).toEqual([t('md.table.alignLeft'), t('md.table.alignCenter'), t('md.table.alignRight')]);
    const raw = lastLeaves();
    expect(raw[0][0].startsWith('✓')).toBe(false); // 父项不带勾；勾在子菜单的当前项上
    const align = required(raw[0][2]);
    expect(align.map(item => item === 'sep' ? '' : item[0])).toEqual([`　${t('md.table.alignLeft')}`, `✓ ${t('md.table.alignCenter')}`, `　${t('md.table.alignRight')}`]);
    expect(align.every(item => item !== 'sep' && item[1] !== null)).toBe(true);
    for (const item of raw.slice(0, 13) as Array<[string, (() => void) | null, CtxMenuChildren?]>) {
      if (item[2]?.length) { for (const child of item[2]) if (child !== 'sep') required(child[1])(); }
      else item[1]?.();
    }
    expect(target.execContextAction.mock.calls.map(call => call[0])).toEqual([
      { table: 'alignLeft' }, { table: 'alignCenter' }, { table: 'alignRight' }, { table: 'rowAbove' }, { table: 'rowBelow' },
      { table: 'colLeft' }, { table: 'colRight' }, { table: 'moveRowUp' }, { table: 'moveRowDown' }, { table: 'moveColLeft' },
      { table: 'moveColRight' }, 'copyTable', { table: 'deleteRow' }, { table: 'deleteCol' }, { table: 'deleteTable' },
    ]);
  });

  it('代码块 / 图片 / 链接：各自的专属组按命中置顶；上传图床只对本地图片且图床已启用时出现', () => {
    const target = surface();
    const { menus } = build({ ihEnabled: () => true });
    menus.markdownSurfaceMenu(target as never, hit({ codeBlock: { pos: 1, lang: 'js', text: '' } }), 120, 80);
    // 可编辑代码块的专属组：复制 / 切换语言 / 删除代码块（只读面只有复制，见下一例）
    expect(labelsOf(open()).slice(0, 4)).toEqual([t('ctx.copyCode'), t('md.code.changeLanguage'), t('ctx.deleteCodeBlock'), t('act.undo')]);
    menus.markdownSurfaceMenu(target as never, hit({ image: { pos: 1, src: 'images/a.png', alt: 'a', width: null, isLocal: true } }), 120, 80);
    const image = open();
    expect(labelsOf(image).slice(0, 5)).toEqual([t('md.image.edit'), t('md.image.resizeMenu'), t('md.image.uploadMenu'), t('md.image.delete'), t('act.undo')]);
    expect(labelsOf(required(entry(image, t('md.image.resizeMenu')).children))).toEqual(['25%', '50%', '75%', '100%']);
    // 远程图片：没有「上传至图床」
    menus.markdownSurfaceMenu(target as never, hit({ image: { pos: 1, src: 'https://example.com/a.png', alt: 'a', width: null, isLocal: false } }), 120, 80);
    expect(labelsOf(open()).slice(0, 4)).toEqual([t('md.image.edit'), t('md.image.resizeMenu'), t('md.image.delete'), t('act.undo')]);
    menus.markdownSurfaceMenu(target as never, hit({ link: { from: 1, to: 2, href: 'https://example.com', text: 'ex', canOpen: true } }), 120, 80);
    expect(labelsOf(open()).slice(0, 5)).toEqual([t('md.linkOpen'), t('md.linkEditFull'), t('md.linkCopyAddress'), t('md.linkRemove'), t('act.undo')]);
    // 三者同时命中：表格 → 代码块 → 图片 → 链接，其后才是基础组
    menus.markdownSurfaceMenu(target as never, hit({ inTable: true, codeBlock: { pos: 1, lang: '', text: '' },
      image: { pos: 1, src: 'a.png', alt: '', width: null, isLocal: false }, link: { from: 1, to: 2, href: 'a.md', text: 'a', canOpen: true } }), 120, 80);
    const all = labelsOf(open());
    expect(all.indexOf(t('md.table.removeTable'))).toBeLessThan(all.indexOf(t('ctx.copyCode')));
    expect(all.indexOf(t('md.code.changeLanguage'))).toBeLessThan(all.indexOf(t('md.image.edit')));
    expect(all.indexOf(t('md.image.delete'))).toBeLessThan(all.indexOf(t('md.linkOpen')));
    expect(all[all.indexOf(t('md.linkRemove')) + 1]).toBe(t('act.undo'));
  });

  it('全局只读下的即时渲染：改写文档的项全部禁灰（含排版两组整体不出现），阅读与复制照常', () => {
    const target = surface(true);
    const { menus } = build({ ihEnabled: () => true }); // 图床已启用：本地图片的「上传至图床」出现但禁灰
    menus.markdownSurfaceMenu(target as never, hit({ inTable: true, hasSelection: true, canUndo: true, codeBlock: { pos: 1, lang: '', text: '' },
      image: { pos: 1, src: 'a.png', alt: '', width: null, isLocal: true }, link: { from: 1, to: 2, href: 'https://e.com', text: 'e', canOpen: true } }), 120, 80);
    const entries = open();
    expect(labelsOf(entries).at(-1)).toBe(t('act.selectAll')); // 排版两组不出现；以全选收尾
    const enabled = Object.fromEntries(entries.map(entry => [entry.label, entry.enabled]));
    expect(enabled).toMatchObject({
      [t('md.table.insertRowBelow')]: false, [t('md.table.removeTable')]: false, [t('md.table.copyMarkdown')]: true,
      [t('md.code.changeLanguage')]: false, [t('ctx.copyCode')]: true,
      [t('md.image.edit')]: false, [t('md.image.uploadMenu')]: false, [t('md.image.delete')]: false,
      [t('md.linkOpen')]: true, [t('md.linkEditFull')]: false, [t('md.linkCopyAddress')]: true, [t('md.linkRemove')]: false,
      [t('act.undo')]: false, [t('act.redo')]: false, [t('act.cut')]: false, [t('act.copy')]: true, [t('act.paste')]: false, [t('ctx.pastePlain')]: false,
      [t('act.selectAll')]: true,
    });
    expect(labelsOf(entries)).not.toContain(t('ctx.paragraph'));
    expect(labelsOf(entries)).not.toContain(t('ctx.format'));
    expect(required(entry(entries, t('md.table.alignMenu')).children).every(item => !item.enabled)).toBe(true);
    expect(required(entry(entries, t('md.image.resizeMenu')).children).every(item => !item.enabled)).toBe(true);
    // 把所有可点的项逐个执行一遍：落到编辑器的全是只读动作（复制、打开与复制链接、全选），没有任何改写
    target.execContextAction.mockClear();
    const clickAll = (list: CtxMenuChildren): void => {
      for (const item of list) {
        if (item === 'sep') continue;
        if (item[2]?.length) { clickAll(item[2]); continue; }
        item[1]?.();
      }
    };
    clickAll(required(captured.at(-1)).items);
    const READ_ONLY_ACTIONS = ['copy', 'copyAsMarkdown', 'copyAsPlainText', 'copyAsHtml', 'copyCode', 'copyTable', 'openLink', 'copyLinkAddress', 'selectAll'];
    for (const call of target.execContextAction.mock.calls) {
      expect(READ_ONLY_ACTIONS, `只读下的即时渲染不该执行：${JSON.stringify(call[0])}`).toContain(call[0]);
    }
    expect(target.execContextAction.mock.calls.length).toBeGreaterThanOrEqual(8);
  });

  it('排版命令清单还没加载（直接打开到渲染面的会话）：先取清单再弹，不弹空的「段落 ▸ / 格式 ▸」', async () => {
    const target = surface();
    let resolve!: () => void;
    const ensureMdCommands = vi.fn(() => new Promise<void>(done => { resolve = done; }));
    const { menus, ctx } = build({ MD_BLOCK_COMMANDS: [], MD_INLINE_COMMANDS: [], ensureMdCommands });
    menus.markdownSurfaceMenu(target as never, hit({}), 120, 80);
    expect(captured).toHaveLength(0); // 不弹空菜单
    expect(ensureMdCommands).toHaveBeenCalledTimes(1);
    ctx.MD_BLOCK_COMMANDS = MD_BLOCK_COMMANDS; ctx.MD_INLINE_COMMANDS = MD_INLINE_COMMANDS;
    resolve();
    await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
    const entries = open();
    expect(labelsOf(required(entry(entries, t('ctx.paragraph')).children))).toContain(t('md.h2'));
    expect(labelsOf(required(entry(entries, t('ctx.format')).children))).toEqual(MD_INLINE_COMMANDS.map(([, key]) => t(key)));
    // 清单取不到（加载失败）：其余菜单项照常弹出
    const { menus: failing } = build({ MD_BLOCK_COMMANDS: [], MD_INLINE_COMMANDS: [], ensureMdCommands: async () => { throw new Error('load failed'); } });
    failing.markdownSurfaceMenu(target as never, hit({}), 120, 80);
    await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
    const degraded = open();
    expect(labelsOf(degraded).at(-1)).toBe(t('act.selectAll'));
    expect(labelsOf(degraded)).not.toContain(t('ctx.paragraph'));
    // 渲染预览不需要清单：立即弹出
    const preview = build({ MD_BLOCK_COMMANDS: [], MD_INLINE_COMMANDS: [], ensureMdCommands: vi.fn(async () => undefined) });
    preview.menus.markdownSurfaceMenu(target as never, hit({ mode: 'md' }), 120, 80);
    expect(captured).toHaveLength(1);
    expect(preview.ctx.ensureMdCommands).not.toHaveBeenCalled();
  });

  it('清单异步就位期间文档已改或标签已切走：不再弹出过期菜单', async () => {
    const target = surface() as unknown as { kernel: { view: { state: { doc: unknown } } }; path: string };
    target.path = 'a.md';
    const state = { doc: { v: 1 } };
    target.kernel = { view: { state } };
    const pending = Promise.withResolvers<void>();
    const resolve = pending.resolve;
    const ensureMdCommands = vi.fn(() => pending.promise);
    const { menus } = build({ MD_BLOCK_COMMANDS: [], MD_INLINE_COMMANDS: [], ensureMdCommands, activeTab: () => ({ path: 'a.md' }) });
    menus.markdownSurfaceMenu(target as never, hit({}), 120, 80);
    state.doc = { v: 2 }; // 等待清单期间用户继续键入：文档对象已换
    resolve();
    await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
    expect(captured).toHaveLength(0);

    // 文档没变但标签已切走：同样不弹
    const other = surface() as unknown as { kernel: { view: { state: { doc: unknown } } }; path: string };
    other.path = 'a.md';
    other.kernel = { view: { state } };
    const second = build({ MD_BLOCK_COMMANDS: [], MD_INLINE_COMMANDS: [], ensureMdCommands: vi.fn(async () => undefined), activeTab: () => ({ path: 'b.md' }) });
    second.menus.markdownSurfaceMenu(other as never, hit({}), 120, 80);
    await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
    expect(captured).toHaveLength(0);
  });

  it('CSV 右键：动作原样转交，点击即执行', () => {
    const run = vi.fn();
    const { menus } = build();
    menus.csvViewMenu([{ id: 'cell', label: '复制单元格', run }, { id: 'row', label: '复制整行', run }], 120, 80);
    const entries = open();
    expect(labelsOf(entries)).toEqual(['复制单元格', '复制整行']);
    for (const [, fn] of lastLeaves() as Array<[string, () => void]>) fn();
    expect(run).toHaveBeenCalledTimes(2);
  });
});

describe('形态切换只剩状态栏模式格一处', () => {
  it('模式格菜单给出三种形态（当前项勾选），经动作注册表执行', () => {
    const run = vi.fn();
    let mode = 'md';
    const { menus } = build({ modeOf: () => mode as never, reg: { run, availability: () => ({ enabled: true }) } });
    const items = menus.mdModeMenuItems(MD_TAB);
    expect(items.map(([label]) => plain(label))).toEqual([t('act.mdSource'), t('act.mdPreview'), t('act.mdWysiwyg')]);
    expect(items.map(([label]) => /^[✓✔]/.test(label))).toEqual([false, true, false]);
    required(required(items[0])[1])();
    expect(run).toHaveBeenCalledWith('view.mdSource');
    // 不可用的形态：禁灰并带原因
    const { menus: locked } = build({ modeOf: () => 'md' as never,
      reg: { run, availability: (id: string) => ({ enabled: id !== 'view.mdWysiwyg', reasonKey: 'action.readOnly' }) } });
    const lockedItems = locked.mdModeMenuItems(MD_TAB);
    expect(lockedItems[2][1]).toBeNull();
    expect(plain(lockedItems[2][0])).toBe(`${t('act.mdWysiwyg')}（${t('action.readOnly')}）`);
    mode = 'edit';
  });

  it('全仓右键菜单的装配处只有状态栏模式格引用形态菜单；「Markdown 模式」文案已从词典移除', () => {
    const shellFiles = ['shell-menus.ts', 'statusbar.ts', 'context-menu.ts', 'view-router.ts', 'app.ts', 'action-registry.ts'];
    for (const name of shellFiles) {
      const source = readFileSync(resolve(__dirname, `../src/shell/${name}`), 'utf8');
      expect(source, `${name} 不应引用已移除的「Markdown 模式」子菜单`).not.toMatch(/mdModes/);
      for (const text of FORBIDDEN) expect(source, `${name} 不应出现「${text}」`).not.toContain(text);
    }
    // 形态菜单的调用方只有状态栏的模式格：右键菜单的装配代码一处都不弹它；app.ts 只有一条转交函数
    const read = (path: string): string => readFileSync(resolve(__dirname, path), 'utf8');
    for (const path of ['../src/shell/shell-menus.ts', '../src/shell/context-menu.ts', '../src/shell/view-router.ts', '../src/shell/action-registry.ts']) {
      expect(read(path).match(/ctx\.chrome\.mdModeMenuItems\(/g), `${path} 不应弹出形态菜单`).toBeNull();
    }
    expect(read('../src/shell/statusbar.ts').match(/ctx\.chrome\.mdModeMenuItems\(/g)).toHaveLength(1); // 模式格点击
    expect(read('../src/shell/chrome-service.ts').match(/\.mdModeMenuItems\(/g)).toHaveLength(1); // 转交函数的定义
    // i18n 按语种拆包：两个语种表分别检查（i18n.ts 只保留取词逻辑，不含文案）
    const i18n = readFileSync(resolve(__dirname, '../src/common/i18n/zh-CN.ts'), 'utf8')
      + readFileSync(resolve(__dirname, '../src/common/i18n/en-US.ts'), 'utf8');
    expect(i18n).not.toMatch(/'ctx\.mdModes'/);
    for (const text of FORBIDDEN) expect(i18n).not.toContain(text);
  });
});

// ── 端到端：经壳层真实路由，各视图右键 → 应用内菜单 ──

type KernelDouble = { mode: string; dirty: boolean; editable: boolean; getMarkdown(): string; destroy(): void; setMode(mode: string): void; setReadOnly(value: boolean): void };
type MenuSurface = { onContextMenu: null | ((event: { clientX: number; clientY: number }, hit: object) => void); execContextAction(): boolean };

const pm = vi.hoisted(() => ({ surface: null as null | MenuSurface }));
vi.mock('../src/markdown-view/pm/view', () => ({
  createMarkdownKernel: vi.fn((options: { mode: string }) => ({
    dirty: false, mode: options.mode, revision: 0, editable: options.mode === 'wysiwyg', getMarkdown: () => '# 标题\n\n正文',
    destroy: vi.fn(), unmount: vi.fn(), setMode: vi.fn(), setReadOnly: vi.fn(),
    /** 空文档替身：壳层挂载后扫描远程图片提示时访问 kernel.state.doc */
    state: { doc: { descendants() {} } },
  })),
  MarkdownSurface: vi.fn(function MarkdownSurfaceDouble(_host: HTMLElement, path: string, kernel: KernelDouble) {
    const surface = {
      path, kernel, onScroll: null, onContextMenu: null,
      get isDirty() { return kernel.dirty; }, get isReadOnly() { return !kernel.editable; }, get needle() { return ''; },
      getContent: () => kernel.getMarkdown(), headings: () => [], outline: () => [], sourceAnchorLine: () => undefined,
      scrollToSourceLine: vi.fn(), currentHeadingIndex: () => -1, scrollToHeading: vi.fn(() => true),
      setMode: vi.fn((m: string) => { kernel.mode = m; kernel.editable = m === 'wysiwyg'; }), setReadOnly: vi.fn(),
      openFindBar: vi.fn(), findStep: vi.fn(), execContextAction: vi.fn(() => true), destroy: vi.fn(),
    };
    pm.surface = surface;

    return surface;
  }),
}));
import { shell, startShell, settle } from './shell-behavior-harness';
import { openFile, settingsLoad, textReadAll, type OpenedInfo } from '../src/common/ipc';

interface DomEntry { label: string; disabled: boolean; children: DomEntry[] }
function readRows(host: Element): DomEntry[] {
  return [...host.children].flatMap(row => {
    if (!row.classList.contains('ctx-action') && !row.classList.contains('ctx-parent')) return [];
    const sub = [...row.children].find(child => child.classList.contains('ctx-sub'));
    return [{ label: row.querySelector('.ctx-label')?.textContent ?? '', disabled: row.getAttribute('aria-disabled') === 'true', children: sub ? readRows(sub) : [] }];
  });
}
async function openBy(trigger: () => void): Promise<DomEntry[]> {
  document.querySelector('.ctx-menu')?.remove();
  trigger();
  for (let round = 0; round < 400 && !document.querySelector('.ctx-menu'); round++) await settle();
  const menu = document.querySelector('.ctx-menu');
  expect(menu, '应弹出应用内菜单').not.toBeNull();
  const rows = readRows(required(menu));
  expect(rows.length).toBeGreaterThan(0);
  return rows;
}
const domLabels = (rows: DomEntry[]): string[] => rows.map(row => row.label);
function assertNoModeMenu(rows: DomEntry[]): void {
  for (const row of rows) {
    for (const text of FORBIDDEN) expect(row.label).not.toContain(text.replace(' ▸', ''));
    assertNoModeMenu(row.children);
  }
}

describe('经壳层路由：各视图右键弹出的都是应用内菜单', () => {
  afterEach(() => { document.querySelector('.ctx-menu')?.remove(); });

  it('源码 → 即时渲染 → 渲染预览：三次右键都没有「Markdown 模式」，预览严格只读', async () => {
    vi.mocked(settingsLoad).mockResolvedValue({ mdDefaultMode: 'source', mdDefaultModeMigrated: true } as never);
    await startShell();
    vi.mocked(openFile).mockImplementation(async (path): Promise<OpenedInfo> => ({
      path, len: 10, modifiedMs: 100, route: 'text', language: 'Markdown', readonly: false, binary: false,
    }));
    vi.mocked(textReadAll).mockResolvedValue('# 标题\n\n正文');
    shell.cli(['C:\\doc.md']);
    for (let round = 0; round < 50 && shell.getMode() !== 'edit'; round++) await settle();
    // 源码面的右键（行为夹具的编辑面替身没有内核：菜单装配照常进行，图片上传项不出现）
    const sourceContextMenu = shell.edit.opts.onContextMenu as (x: number, y: number) => void; // 夹具把右键回调原样塞进 opts
    const source = await openBy(() => sourceContextMenu(120, 80));
    expect(domLabels(source)).toEqual([t('act.undo'), t('act.redo'), t('act.cut'), t('act.copy'), t('act.paste'), t('act.selectAll'), t('act.find'), t('act.replace'), t('act.gotoLine'), t('act.toggleComment')]);
    assertNoModeMenu(source);

    // 即时渲染面的右键：经壳层按落点装配
    const run = async (action: string): Promise<void> => { shell.actions.run(action); for (let round = 0; round < 200; round++) await settle(); };
    await run('view.mdWysiwyg');
    expect(shell.getMode()).toBe('wysiwyg');
    const wysiwyg = await openBy(() => required(required(pm.surface).onContextMenu)({ clientX: 120, clientY: 80 }, { mode: 'wysiwyg', hasSelection: false, inTable: true, tableAlign: null, codeBlock: null, image: null, link: null, canUndo: false, canRedo: false, activeBlockType: 'paragraph', activeMarks: new Set() }));
    expect(domLabels(wysiwyg).slice(0, 3)).toEqual([t('md.table.alignMenu'), t('md.table.insertRowAbove'), t('md.table.insertRowBelow')]);
    expect(domLabels(wysiwyg).slice(-2)).toEqual([t('ctx.paragraph'), t('ctx.format')]);
    assertNoModeMenu(wysiwyg);
    // 点「段落 ▸」展开子菜单：标题 1–6 与「提示块 ▸」都在，三级子菜单可用
    const paragraphRow = [...required(document.querySelector('.ctx-menu')).children].find(row => row.querySelector('.ctx-label')?.textContent === t('ctx.paragraph')) as HTMLElement;
    paragraphRow.click();
    const calloutRow = [...required(paragraphRow.querySelector('.ctx-sub')).children].find(row => row.querySelector('.ctx-label')?.textContent === t('md.calloutMenu')) as HTMLElement;
    expect(calloutRow).toBeTruthy();
    expect(calloutRow.classList.contains('ctx-parent')).toBe(true);
    expect([...required(calloutRow.querySelector('.ctx-sub')).children].map(row => row.querySelector('.ctx-label')?.textContent)).toEqual([
      t('md.calloutNOTE'), t('md.calloutTIP'), t('md.calloutIMPORTANT'), t('md.calloutWARNING'), t('md.calloutCAUTION'),
    ]);
    // 在子菜单里点一项：动作回到编辑器
    const tip = [...required(calloutRow.querySelector('.ctx-sub')).children][1] as HTMLElement;
    tip.click();
    expect(required(pm.surface).execContextAction).toHaveBeenCalledWith({ format: 'callout:TIP' });

    await run('view.mdPreview');
    expect(shell.getMode()).toBe('md');
    const preview = await openBy(() => required(required(pm.surface).onContextMenu)({ clientX: 120, clientY: 80 }, { mode: 'md', hasSelection: true, inTable: false, tableAlign: null, codeBlock: null, image: null, link: null, canUndo: false, canRedo: false, activeBlockType: 'paragraph', activeMarks: new Set() }));
    expect(domLabels(preview)).toEqual([t('ctx.copySel'), t('ctx.copyAsMarkdown'), t('ctx.copyAsPlainText'), t('ctx.copyAsHtml'), t('act.selectAll'), t('act.find')]);
    assertNoModeMenu(preview);
  });
});
