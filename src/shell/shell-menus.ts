/**
 * 右键菜单装配（支持子菜单）。
 * - 流式查看面右键：复制、矩形复制、查找、跳行（不可编辑，无替换与列模式入口）。
 * - 编辑面右键（源码模式 / 代码 / 纯文本）：纯粹的文本编辑菜单——撤销、重做、剪切、复制、粘贴、全选、查找、替换、跳行，
 *   适用时追加「列操作 ▸」（只读态修改项禁灰）与「行批处理 ▸」；Markdown 源码里光标落在本地图片路径时提供图床上传。
 *   不挂排版子菜单：段落与格式排版专属即时渲染。
 * - markdownSurfaceMenu：渲染面的右键。即时渲染按落点上下文给出完整菜单（表格 / 代码块 / 图片 / 链接的专属操作、
 *   编辑与多格式复制、「段落 ▸」「格式 ▸」）；渲染预览严格只读。两种形态都不含 Markdown 形态切换项——
 *   形态切换只在状态栏模式格、视图菜单、工具栏三态分段与 Ctrl+/。
 * - replaceViaSource：渲染预览发起替换 = 切源码形态，编辑面就位后带词展开替换行（Ctrl+H 与查找栏「▸」共用）。
 * - withEdit：编辑类动作统一入口（渲染预览下不适用；即时渲染交引擎内建，不跨形态）。
 * - 路径三动作 pathMenuItems（标签与文件树共用）、文件树新建 / 重命名 / 移入回收站、删除路径后的标签处置、树右键。
 * 依赖方向：app → shell-menus → shell/path-actions、shell/chrome、markdown-view/mdformat（经 ctx 绑定）；不持有视图内部。
 */
import { relativeToRoot, FileTree } from '../file-tree/tree';

import { lineBatchAllowed, type ViewMode } from '../common/mode';

import { deleteToTrash, fileCreate, dirCreate, openWithDefault, type TabState } from '../common/ipc';

import { writeClipboardText } from '../common/clipboard';

import type { TextView as TextViewT } from '../text-view/view';

import type { EditView as EditViewT, LineBatchOp } from '../text-view/edit';

import type { MdFormatCmd } from '../markdown-view/mdformat';

import type { MarkdownContextAction, MarkdownContextHit, MarkdownSurface as MarkdownSurfaceT } from '../markdown-view/pm/view';

import { dlgAlert, dlgConfirm, dlgPrompt, flash, overlayDialog, dlgPromptWithFormat, type ActionRegistry, type CtxMenuChildren, type CtxMenuLeaf, type CtxMenuItem } from './chrome';

import { errorText, t as $t, tf as $tf } from '../common/i18n';

import { normLocal, dirOf, joinPath } from '../common/paths';
import type { HeaderLayoutMode, Settings } from '../common/ipc';

import { createPathActions } from './path-actions';
import type { CsvContextAction, CsvView as CsvViewT } from '../csv-view/table';
import type { CompareView as CompareViewT } from '../compare-view/view';
import type { ImageView as ImageViewT } from '../image-view/view';
import { PdfView } from '../pdf-view/view';
import type { RichDocxView as RichDocxViewT } from '../docx-rich/view';
import type { SessionField, SessionFlag } from './document-session';
import type { EditorView } from '@codemirror/view';
import { TabStore } from '../common/state';

// ---- ctx 类型（依据 app.ts 的注入字面量生成，成员随拆分自动更新；改名/收窄请改 app.ts 的绑定）----
export interface ShellMenusCtx {
  EDIT_LIMIT: import('./view-modules').ViewModules['EDIT_LIMIT'];
  EditView: import('./view-modules').ViewModules['EditView'];
  MD_BLOCK_COMMANDS: import('./view-modules').ViewModules['MD_BLOCK_COMMANDS'];
  MD_INLINE_COMMANDS: import('./view-modules').ViewModules['MD_INLINE_COMMANDS'];
  /** 按需取排版命令清单（直接打开到渲染面的会话里它可能还没随源码编辑器加载）。 */
  ensureMdCommands: () => Promise<unknown>;
  TextView: import('./view-modules').ViewModules['TextView'];
  activeTab: () => TabState | null;
  closeTabsForDeletedPath: (path: string) => void;
  createIn: (dir: string, name: string | null, format: string, isDir: boolean) => void;
  currentView: TextViewT | EditViewT | CsvViewT | CompareViewT | ImageViewT | PdfView | RichDocxViewT | null;
  deletedPaths: SessionFlag;
  dirtyPaths: SessionField<"dirty">;
  editMarkdownLink: import('./view-modules').ViewModules['editMarkdownLink'];
  ensurePanels: typeof import('./view-modules').ensurePanels;
  fileSizes: SessionField<"size">;
  hlOverride: Map<string, string>;
  homeDirCached: string;
  ihEnabled: () => boolean;
  lineBatchMenuItems: (writable?: boolean) => [string, (() => void) | null][];
  localImageRefAt: (view: EditorView) => { ref: string; from: number } | null;
  localRoot: string | null;
  settings: Settings;
  mdModeMenuItems: (tab: TabState) => [string, (() => void) | null][];
  /** 用户显式选择的形态（路径 → 形态）：新建文件时用来在打开前预定形态。 */
  modeMap: Map<string, ViewMode>;
  menu: (items: CtxMenuItem[], x: number, y: number) => HTMLElement;
  modeOf: (tab: TabState) => ViewMode;
  mountEpoch: ReturnType<typeof import('./view-router').createMountView>['mountEpoch'];
  openCompare: (a: string, b: string) => void;
  openPath: (path: string, line?: number, isDir?: boolean, opts?: { syncTree?: boolean }) => Promise<void>;
  pathMenuItems: (path: string) => Array<[string, () => void]>;
  promptCreate: (dir: string, isDir: boolean) => void;
  promptRename: (path: string, prefix: boolean) => void;
  rebuildTree: () => Promise<void>;
  renderStatus: () => void;
  renderTabs: () => void;
  rewriteLocalRef: (t: TabState, ref: string, preferFrom?: number) => Promise<void>;
  runMdFormat: import('./view-modules').ViewModules['runMdFormat'];
  runSourceMdFormat: (v: EditViewT, cmd: MdFormatCmd) => void;
  /** 动作注册表：状态栏的 Markdown 形态菜单与渲染面右键的「查找」经它执行，可用性与原因同源。 */
  reg: ActionRegistry;
  /** 窗口头部布局的唯一写入口：「视图 → 外观」两个单选项经它落到同一份设置与根节点更新。 */
  setHeaderLayout: (mode: HeaderLayoutMode) => void;
  setMode: (tab: TabState, m: ViewMode) => void;
  store: TabStore;
  trashTreePath: (path: string) => void;
  tree: FileTree | null;
  withEdit: (fn: (v: EditViewT) => void) => void;
  wysiwygEligible: (tab: TabState) => boolean;
}
// ---- ctx 类型结束 ----
export function createShellMenus(ctx: ShellMenusCtx) {
  return {
    /** 「视图 → 外观」里的两项头部布局单选：勾选态读同一份设置，执行走 ctx.setHeaderLayout。
     *  须在动作注册表建好后调用（app.ts 在 createActionRegistry 之后）。 */
    registerHeaderLayoutActions(): void {
      const add = (id: string, mode: HeaderLayoutMode): void => {
        ctx.reg.add({
          id, group: 'view',
          label: mode === 'classic' ? 'act.headerLayoutClassic' : 'act.headerLayoutCompact',
          checked: () => ctx.settings.headerLayout === mode,
          run: () => ctx.setHeaderLayout(mode),
        });
      };
      add('view.headerLayoutCompact', 'compact');
      add('view.headerLayoutClassic', 'classic');
    },
    textViewMenu: function textViewMenu(_tab: TabState, x: number, y: number): void {
      const sel = document.getSelection()?.toString() ?? '';
      const items: CtxMenuItem[] = [];
      const tvNow = ctx.currentView instanceof ctx.TextView ? ctx.currentView : null;
      if (sel) items.push([$t('ctx.copySel'), () => void writeClipboardText(sel)]);
      if (tvNow?.hasRectSelection()) {
        items.push([$t('ctx.copyRect'), () => {
          void tvNow.rectCopyText().then((rt: any) => {
            if (rt != null) void writeClipboardText(rt);
          });
        }]);
      }
      items.push(
        [$t('act.find'), () => (ctx.currentView instanceof ctx.TextView ? ctx.currentView.openFindBar() : null)],
        [$t('act.gotoLine'), () => (ctx.currentView instanceof ctx.TextView ? ctx.currentView.openGotoBar() : null)]
      );
      ctx.menu(items, x, y);
    },
    editViewMenu: function editViewMenu(tab: TabState, x: number, y: number): void {
      const v = ctx.currentView instanceof ctx.EditView ? ctx.currentView : null;
      // 改写类项在只读态（全局只读或本标签锁）一律禁灰并说明原因；只读项照常可用
      const writable = !!v && !v.isReadOnly;
      const edit = (run: (view: EditViewT) => void): (() => void) | null => (writable ? () => run(v!) : null);
      const items: CtxMenuItem[] = [
        [$t('act.undo'), edit(view => view.cmUndo())],
        [$t('act.redo'), edit(view => view.cmRedo())],
        'sep',
        [$t('act.cut'), edit(view => view.cmCut())],
        [$t('act.copy'), () => v?.cmCopy()],
        [$t('act.paste'), edit(view => view.cmPaste())],
        [$t('act.selectAll'), () => v?.cmSelectAll()],
        'sep',
        [$t('act.find'), () => v?.openFindBar()],
        [$t('act.replace'), edit(view => view.openReplace())],
        [$t('act.gotoLine'), () => {
          void dlgPrompt($t('prompt.gotoLine')).then(value => {
            const n = parseInt(value ?? '', 10);
            if (Number.isFinite(n) && n >= 1 && ctx.currentView instanceof ctx.EditView) ctx.currentView.goToLine(n);
          });
        }],
      ];
      if (v && (v.hasMultiSelection() || v.isColumnModeOn() || v.hasColumnRect())) {
        // 四组按用途分隔：填充与编号 / 文本变换 / 对齐与求和 / 剪贴板与删除。
        // 只读态下所有会改写文档的项禁灰；需要矩形选区的项在没有矩形时禁灰。
        const rect = v.hasColumnRect();
        const change = (run: () => void, needsRect = false): (() => void) | null => (writable && (!needsRect || rect) ? run : null);
        items.push('sep', [$t('ctx.colOps'), () => void 0, [
          [$t('ed.columnFillToEnd'), change(() => void v.cmdFill())],
          [$t('ed.number'), change(() => void v.cmdNumbering())],
          [$t('col.pad'), change(() => void v.cmdPadColumn(), true)],
          [$t('ed.blankCol'), change(() => void v.cmdInsertBlankColumn(), true)],
          'sep',
          [$t('ed.upper'), change(() => v.cmdCase('upper'))],
          [$t('ed.lower'), change(() => v.cmdCase('lower'))],
          [$t('ed.incCol'), change(() => void v.cmdChangeColumnNumbers(1), true)],
          [$t('ed.decCol'), change(() => void v.cmdChangeColumnNumbers(-1), true)],
          [$t('col.sortAsc'), change(() => v.cmdSortColumn(false), true)],
          [$t('col.sortDesc'), change(() => v.cmdSortColumn(true), true)],
          [$t('col.dedupe'), change(() => void v.cmdDedupeColumn(), true)],
          'sep',
          [$t('ed.alignLeft'), change(() => v.cmdAlign('left'), true)],
          [$t('ed.alignCenter'), change(() => v.cmdAlign('center'), true)],
          [$t('ed.alignRight'), change(() => v.cmdAlign('right'), true)],
          [$t('ed.sumCol'), change(() => void v.cmdSum(), true)],
          [$t('ed.sumColInsert'), change(() => void v.cmdSum(true), true)],
          'sep',
          [$t('ed.cutCol'), change(() => void v.cmdCut(), true)],
          [$t('ed.pasteCol'), change(() => void v.cmdPaste({ force: true }))],
          [$t('ed.deleteCol'), change(() => v.cmdDelete(), true)],
        ]]);
      }
      // 行批处理：适用矩阵经 lineBatchAllowed 单一判决，只读态各项禁灰
      if (lineBatchAllowed(tab.language)) items.push([$t('menu.lineBatch'), () => void 0, ctx.lineBatchMenuItems(writable)]);
      // Markdown 源码里 Ctrl+/ 让给形态切换：注释切换保留一个可点入口
      if (tab.language === 'Markdown') items.push('sep', [$t('act.toggleComment'), edit(view => view.cmToggleComment())]);
      // Markdown 源码里光标处是本地图片引用 →「上传图片到图床」（图床未启用时不出现）
      if (tab.language === 'Markdown' && v) {
        const imgRef = v.view ? ctx.localImageRefAt(v.view) : null;
        if (imgRef && ctx.ihEnabled()) {
          items.push([$t('ctx.uploadImage'), () => { void ctx.rewriteLocalRef(tab, imgRef.ref, imgRef.from); }]);
        }
      }
      ctx.menu(items, x, y);
    },
    /** CSV / TSV 表格的右键菜单：复制单元格、复制选区（TSV）、复制整行；单元格编辑框是标准文本控件，走通用的文本编辑菜单。 */
    csvViewMenu: function csvViewMenu(actions: CsvContextAction[], x: number, y: number): void {
      ctx.menu(actions.map(action => [action.label, action.run]), x, y);
    },
    /**
     * 渲染面的右键菜单（渲染预览 / 即时渲染）。菜单结构由落点判别决定，动作一律经表面的 execContextAction 回到编辑器。
     * 即时渲染：命中的表格 / 代码块 / 图片 / 链接的专属操作置顶，其后是编辑与多格式复制、全选，最后是「段落 ▸」「格式 ▸」；
     * 渲染预览：只有阅读动作（复制、复制为、复制代码块、打开 / 复制链接、全选、查找），不出现任何改写文档的项。
     * 两种形态都不含 Markdown 形态切换项：形态切换只在状态栏模式格、视图菜单、工具栏三态分段与 Ctrl+/。
     */
    markdownSurfaceMenu: function markdownSurfaceMenu(surface: MarkdownSurfaceT, hit: MarkdownContextHit, x: number, y: number, commandsSettled = false): void {
      // 即时渲染的排版子菜单取自命令清单。直接打开到渲染面的会话里清单可能还没加载（它随源码编辑器伴生加载）：
      // 先取清单再弹，不让用户见到空的「段落 ▸ / 格式 ▸」。清单只是一张小表，至多一次微任务级的等待；
      // 取不到（加载失败）也照常弹出其余菜单项，且只试这一次（否则加载持续失败时会无限重入）。
      if (hit.mode !== 'md' && !surface.isReadOnly && ctx.MD_BLOCK_COMMANDS.length === 0 && !commandsSettled) {
        const docAtMenu = surface.kernel?.view?.state.doc;
        const open = (): void => {
          // 清单异步就位期间用户可能已经打字、切标签或切形态：落点与文档都过时了就不再弹这张菜单
          if (ctx.activeTab()?.path !== surface.path || surface.kernel?.view?.state.doc !== docAtMenu) return;
          markdownSurfaceMenu(surface, hit, x, y, true);
        };
        void ctx.ensureMdCommands().then(open, open);
        return;
      }
      const run = (action: MarkdownContextAction): () => void => () => { surface.execContextAction(action); };
      const when = (action: MarkdownContextAction, available: boolean): (() => void) | null => (available ? run(action) : null);
      const check = (on: boolean): string => (on ? '✓ ' : '　');
      const items: CtxMenuItem[] = [];
      if (hit.mode === 'md') {
        if (hit.hasSelection) {
          items.push(
            [$t('ctx.copySel'), run('copy')],
            [$t('ctx.copyAsMarkdown'), run('copyAsMarkdown')],
            [$t('ctx.copyAsPlainText'), run('copyAsPlainText')],
            [$t('ctx.copyAsHtml'), run('copyAsHtml')],
          );
        }
        if (hit.codeBlock) items.push([$t('ctx.copyCode'), run('copyCode')]);
        if (hit.link) {
          if (hit.link.canOpen) items.push([$t('md.linkOpen'), run('openLink')]);
          items.push([$t('md.linkCopyAddress'), run('copyLinkAddress')]);
        }
        items.push([$t('act.selectAll'), run('selectAll')], [$t('act.find'), () => ctx.reg.run('find.find')]);
        ctx.menu(items, x, y);
        return;
      }
      const editable = !surface.isReadOnly;
      // —— 上下文置顶组：按命中的元素出现 ——
      if (hit.inTable) {
        const ALIGN = [
          ['left', 'alignLeft', 'md.table.alignLeft'], ['center', 'alignCenter', 'md.table.alignCenter'], ['right', 'alignRight', 'md.table.alignRight'],
        ] as const;
        items.push(
          [$t('md.table.alignMenu'), () => void 0, ALIGN.map(([value, action, label]): [string, (() => void) | null] =>
            [`${check(hit.tableAlign === value)}${$t(label)}`, when({ table: action }, editable)])],
          [$t('md.table.insertRowAbove'), when({ table: 'rowAbove' }, editable)],
          [$t('md.table.insertRowBelow'), when({ table: 'rowBelow' }, editable)],
          [$t('md.table.insertColLeft'), when({ table: 'colLeft' }, editable)],
          [$t('md.table.insertColRight'), when({ table: 'colRight' }, editable)],
          'sep',
          [$t('md.table.moveRowUp'), when({ table: 'moveRowUp' }, editable)],
          [$t('md.table.moveRowDown'), when({ table: 'moveRowDown' }, editable)],
          [$t('md.table.moveColLeft'), when({ table: 'moveColLeft' }, editable)],
          [$t('md.table.moveColRight'), when({ table: 'moveColRight' }, editable)],
          'sep',
          [$t('md.table.copyMarkdown'), run('copyTable')],
          [$t('md.table.removeRow'), when({ table: 'deleteRow' }, editable)],
          [$t('md.table.removeCol'), when({ table: 'deleteCol' }, editable)],
          [$t('md.table.removeTable'), when({ table: 'deleteTable' }, editable)],
          'sep',
        );
      }
      if (hit.codeBlock) {
        items.push([$t('ctx.copyCode'), run('copyCode')], [$t('md.code.changeLanguage'), when('changeCodeLanguage', editable)], [$t('ctx.deleteCodeBlock'), when('deleteCodeBlock', editable)], 'sep');
      }
      if (hit.image) {
        items.push(
          [$t('md.image.edit'), when('editImage', editable)],
          [$t('md.image.resizeMenu'), () => void 0, [25, 50, 75, 100].map(scale =>
            [`${scale}%`, when({ imageResize: scale as 25 | 50 | 75 | 100 }, editable)] as [string, (() => void) | null])],
        );
        // 「上传至图床」只对本地图片、且图床已启用时出现（远程图片无从上传，图床没开是无关项）
        if (hit.image.isLocal && ctx.ihEnabled()) items.push([$t('md.image.uploadMenu'), when('uploadImage', editable)]);
        items.push([$t('md.image.delete'), when('deleteImage', editable)], 'sep');
      }
      if (hit.link) {
        if (hit.link.canOpen) items.push([$t('md.linkOpen'), run('openLink')]);
        items.push(
          [$t('md.linkEditFull'), when('editLink', editable)],
          [$t('md.linkCopyAddress'), run('copyLinkAddress')],
          [$t('md.linkRemove'), when('removeLink', editable)],
          'sep',
        );
      }
      // —— 基础编辑与剪贴板 ——
      items.push(
        [$t('act.undo'), when('undo', editable && hit.canUndo)],
        [$t('act.redo'), when('redo', editable && hit.canRedo)],
        'sep',
        [$t('act.cut'), when('cut', editable && hit.hasSelection)],
        [$t('act.copy'), when('copy', hit.hasSelection)],
        [$t('ctx.copyAs'), () => void 0, [
          [$t('ctx.copyAsMdShort'), when('copyAsMarkdown', hit.hasSelection)],
          [$t('ctx.copyAsPlainShort'), when('copyAsPlainText', hit.hasSelection)],
          [$t('ctx.copyAsHtmlShort'), when('copyAsHtml', hit.hasSelection)],
        ]],
        [$t('act.paste'), when('paste', editable)],
        [$t('ctx.pastePlain'), when('pastePlainText', editable)],
        'sep',
        [$t('act.selectAll'), run('selectAll')],
      );
      // —— 排版结构：段落级与行内级（命令表与工具栏格式钮同源；清单取不到时不挂空的子菜单） ——
      if (editable && ctx.MD_BLOCK_COMMANDS.length > 0 && ctx.MD_INLINE_COMMANDS.length > 0) {
        const format = (cmd: MdFormatCmd): (() => void) => () => { surface.execContextAction({ format: cmd }); };
        // 标题与升降级 / 引用与提示块 / 列表 / 插入类：四组之间以分隔线区分；五种提示块收进「提示块 ▸」
        const groupStarts = new Set<MdFormatCmd>(['quote', 'ul', 'codeBlock']);
        const paragraph: CtxMenuChildren = [];
        const callouts: CtxMenuChildren = [];
        for (const [cmd, key] of ctx.MD_BLOCK_COMMANDS) {
          if (cmd === 'callout' || cmd.startsWith('callout:')) {
            if (callouts.length === 0) paragraph.push([$t('md.calloutMenu'), () => void 0, callouts]);
            callouts.push([$t(key), format(cmd)]);
            continue;
          }
          if (groupStarts.has(cmd)) paragraph.push('sep');
          // 「表格」在这里是带行列数对话框的插入入口，文案带省略号
          paragraph.push([(cmd === 'table' ? $t('md.table.insertTitle') : $t(key)), format(cmd)]);
        }
        items.push('sep', [$t('ctx.paragraph'), () => void 0, paragraph]);
        items.push([$t('ctx.format'), () => void 0, ctx.MD_INLINE_COMMANDS.map(([cmd, key]): CtxMenuLeaf => [$t(key), format(cmd)])]);
      }
      ctx.menu(items, x, y);
    },
    mdModeMenuItems: function mdModeMenuItems(tab: TabState): [string, (() => void) | null][] {
      const ck = (m: ViewMode): string => (ctx.modeOf(tab) === m ? '✓ ' : '　');
      // 状态栏模式格与视图菜单共用动作注册表的同一判决（体量闸、全局只读、当前标签锁），
      // 可用性与禁用原因读同一份活动描述；显式选「即时渲染」或「源码视图」经动作解除本标签锁。
      const entry = (action: 'view.mdSource' | 'view.mdPreview' | 'view.mdWysiwyg', mark: string): [string, (() => void) | null] => {
        const state = ctx.reg.availability(action);
        const label = $t(action === 'view.mdSource' ? 'act.mdSource' : action === 'view.mdPreview' ? 'act.mdPreview' : 'act.mdWysiwyg');
        return state.enabled ? [`${mark}${label}`, () => { ctx.reg.run(action); }]
          : [`　${label}（${$t(state.reasonKey ?? 'action.unavailable')}）`, null];
      };
      return [
        entry('view.mdSource', ck('edit')),
        entry('view.mdPreview', ck('md')),
        entry('view.mdWysiwyg', ck('wysiwyg')),
      ];
    },
    lineBatchMenuItems: function lineBatchMenuItems(writable = true): [string, (() => void) | null][] {
      const ops: [string, LineBatchOp][] = [
        ['ed.sort', 'sort'],
        ['ed.dedupe', 'dedupe'],
        ['ed.removeEmpty', 'removeEmpty'],
        ['ed.trim', 'trim'],
        ['ed.tabsToSpaces', 'tabsToSpaces'],
        ['ed.spacesToTabs', 'spacesToTabs'],
      ];
      return ops.map(([key, op]) => [$t(key), writable ? () => ctx.withEdit((v: EditViewT) => v.lineBatch(op)) : null]);
    },
    runSourceMdFormat: function runSourceMdFormat(v: EditViewT, cmd: MdFormatCmd): void {
      if (!v.view || v.isReadOnly || v.view.composing) return;
      if (cmd === 'link') ctx.editMarkdownLink(v.view, () => ctx.currentView === v && !v.isReadOnly);
      else { ctx.runMdFormat(v.view, cmd); v.view.focus(); }
    },
    applyHlOverride: function applyHlOverride(tv: TextViewT, path: string): void {
      const ov = ctx.hlOverride.get(path);
      if (ov != null && ov !== 'auto') tv.setHighlightLanguage(ov);
    },
    replaceViaSource: function replaceViaSource(tab: TabState, seed: string): void {
      ctx.setMode(tab, 'edit'); // 同步换挂：此后的 mountEpoch.value 即源码面这次挂载
      const seq = ctx.mountEpoch.value;
      const t0 = Date.now();
      const open = (): void => {
        if (seq !== ctx.mountEpoch.value) return; // 期间又切走了：放弃，不在别的视图上开替换
        if (ctx.currentView instanceof ctx.EditView && ctx.currentView.view) ctx.currentView.openReplace(seed);
        else if (Date.now() - t0 < 2500) setTimeout(open, 50); // 挂载异步：等编辑面就位
      };
      setTimeout(open, 0);
    },
    withEdit: function withEdit(fn: (v: EditViewT) => void): void {
      const t = ctx.activeTab();
      if (!t) return;
      // 渲染预览没有编辑面：编辑类动作（含撤销/重做）维持不可用
      if (ctx.modeOf(t) === 'md') return;
      if (ctx.currentView instanceof ctx.EditView && ctx.currentView.view) fn(ctx.currentView);
      // 即时渲染的编辑类动作由内核键位与事务过滤承载，不经这里派发
    },
    pathMenuItems: function pathMenuItems(path: string): Array<[string, () => void]> {
      const roots = ctx.tree?.rootPaths ?? [];
      const root = roots.find((candidate: any) => relativeToRoot(candidate, path) !== null)
        ?? (roots.length ? null : ctx.localRoot ?? ctx.homeDirCached);
      return createPathActions(path, { rootPath: root, onError: message => flash(message) })
        .map(action => [action.label, () => { void action.run(); }] as [string, () => void]);
    },
    promptCreate: function promptCreate(dir: string, isDir: boolean): void {
      if (isDir) {
        void dlgPrompt($t('ctx.newFolder')).then(name => {
          if (!name) return;
          ctx.createIn(dir, name, '', true);
        });
        return;
      }
      // 新建文件选格式——建完 openPath 按扩展名路由；Markdown 直达即时渲染，让用户落笔即可写
      const FORMATS: Array<{ id: string; label: string }> = [
        { id: 'txt', label: $t('fmt.txt') },
        { id: 'md', label: $t('fmt.md') },
        { id: 'csv', label: $t('fmt.csv') },
        { id: 'json', label: $t('fmt.json') },
        { id: 'xml', label: $t('fmt.xml') },
        { id: 'log', label: $t('fmt.log') },
      ];
      void dlgPromptWithFormat($t('ctx.newFile'), FORMATS).then(r => {
        if (!r) return;
        ctx.createIn(dir, r.name, r.format, false);
      });
    },
    createIn: function createIn(dir: string, name: string | null, format: string, isDir: boolean): void {
      const trimmed = name?.trim() ?? '';
      if (!trimmed || /[<>:"/\\|?*\u0000-\u001f]/.test(trimmed) || trimmed === '.' || trimmed === '..') {
        dlgAlert($t('err.invalidName'));
        return;
      }
      name = trimmed;
      let finalName = name;
      if (!isDir && format && !/\.[a-z0-9]+$/i.test(name)) finalName = `${name}.${format}`;
      const full = joinPath(dir, finalName);
      void (isDir ? dirCreate(full) : fileCreate(full))
        .then(async () => {
          await ctx.rebuildTree(); // 保留当前折叠状态；随后定位新建项
          if (isDir) await ctx.tree?.reveal(full);
          if (!isDir && /\.(?:md|markdown)$/i.test(finalName)) {
            // 新建的空 Markdown 文件是拿来写的：先定形态再打开，落笔即可写，不会先挂渲染预览再换一次。
            // 「已有文件的默认打开形态」不适用于它；全局只读开启时没有可编辑形态，进同样呈现渲染结果的只读预览。
            ctx.modeMap.set(normLocal(full), ctx.settings.readOnlyMode === true ? 'md' : 'wysiwyg');
          }
          if (!isDir) await ctx.openPath(full);
        })
        .catch(err =>
          dlgAlert(String(err).includes('EXISTS') ? $t('msg.nameExists') : $tf('err.createFail', errorText(err)))
        );
    },
    closeTabsForDeletedPath: function closeTabsForDeletedPath(path: string): void {
      const under = (p: string): boolean =>
        p === path || p.startsWith(path + '\\') || p.startsWith(path + '/');
      let touched = false;
      for (const t of [...ctx.store.tabs]) {
        if (!under(t.path)) continue;
        if (ctx.dirtyPaths.get(t.path) === true) {
          ctx.deletedPaths.add(t.path); // 脏：标记保留（激活后状态栏删除格可另存恢复）
          touched = true;
        } else if (ctx.store.closeByPath(t.path)) {
          touched = true;
        }
      }
      if (touched) {
        ctx.renderStatus();
        ctx.renderTabs();
      }
    },
    trashTreePath: function trashTreePath(path: string): void {
      void dlgConfirm($tf('msg.confirmTrash', path)).then(ok => {
        if (ok) void deleteToTrash(path).then(() => {
          void ctx.tree?.refresh();
          ctx.closeTabsForDeletedPath(path);
        }).catch(err => dlgAlert($tf('err.trashFail', errorText(err))));
      });
    },
    treeMenu: function treeMenu(path: string, x: number, y: number, sel?: string[]): void {
      const items: Array<[string, () => void] | 'sep'> = [
          [$t('ctx.newFile'), () => ctx.promptCreate(dirOf(path), false)],
          [$t('ctx.newFolder'), () => ctx.promptCreate(dirOf(path), true)],
          [$t('ctx.open'), () => void ctx.openPath(path)],
          [$t('ctx.rename'), () => ctx.promptRename(path, true)],
          'sep',
          ...ctx.pathMenuItems(path),
          [$t('ctx.openWith'), () => void openWithDefault(path).catch(err => flash($tf('err.openSysFail', errorText(err))))],
          [$t('ctx.checksum'), () => void ctx.ensurePanels().then((m: any) => document.body.appendChild(overlayDialog($t('checksum.title'), m.checksumPanel(path), () => void 0))).catch(err => flash($tf('err.openFail', errorText(err))))],
          [$t('ctx.deleteTrash'), () => ctx.trashTreePath(path)],
      ];
      if (sel && sel.length >= 2) {
        // Ctrl+多选两个文件右键直达比较
        items.unshift('sep');
        items.unshift([$t('ctx.compareSel'), () => ctx.openCompare(sel[0]!, sel[1]!)]);
      }
      ctx.menu(
        items,
        x,
        y
      );
    },
    treeBlankMenu: function treeBlankMenu(x: number, y: number): void {
      const root = ctx.localRoot;
      if (!root) return;
      ctx.menu(
        [
          [$t('ctx.newFile'), () => ctx.promptCreate(root, false)],
          [$t('ctx.newFolder'), () => ctx.promptCreate(root, true)],
          [$t('tree.refresh'), () => void ctx.tree?.refresh()],
          [$t('ctx.openWith'), () => void openWithDefault(root).catch(err => flash($tf('err.openSysFail', errorText(err))))],
        ],
        x,
        y,
      );
    },
    treeDirMenu: function treeDirMenu(path: string, x: number, y: number): void {
      ctx.menu(
        [
          [$t('ctx.newFile'), () => ctx.promptCreate(path, false)],
          [$t('ctx.newFolder'), () => ctx.promptCreate(path, true)],
          [$t('ctx.rename'), () => ctx.promptRename(path, true)],
          [$t('ctx.deleteTrash'), () => ctx.trashTreePath(path)],
          'sep',
          ...ctx.pathMenuItems(path),
          [$t('ctx.openWith'), () => void openWithDefault(path).catch(err => flash($tf('err.openSysFail', errorText(err))))],
        ],
        x,
        y
      );
    },
  };
}
