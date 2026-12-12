/**
 * 状态栏（分段格 + 三灯）。
 * - renderStatus：增量更新——格子序列（布局签名）变化才重建 DOM，滚动 / 光标等高频回调只改文本与类名；
 *   提示区默认文案真实文件给完整路径、伪标签给可读显示名（不暴露 compare:// 伪路径）。
 * - scheduleStatusRender：onStatus 高频上报经 rAF 合并（测试桥环境改微任务）；直接调用的 renderStatus 保持同步语义。
 * - buildStatusbar 与各格点击：语言格（高亮语言弹窗）、模式格（Markdown 三形态 / CSV 两态）、编码切换（哨兵重挂）、
 *   跟随开关、IR 内查找入口、锚点弹层 popupAbove（placePopup 单一定位实现）。
 * - 渲染预览（'md'）显示琥珀只读锁；「编辑形态」与「是否被锁」分开判。
 * 依赖方向：app → statusbar → shell/chrome、common/ipc；只消费 ctx 注入的快照与回调，不持有视图内部。
 */
import type { ViewMode } from '../common/mode';

import { textOpenMemoInvalidate, type TabState, type Settings } from '../common/ipc';

import type { NlId } from '../common/text';

import { bindStatusHint, closeWordCountPopover, dlgAlert, dlgConfirm, icon, refreshWordCountPopover, setHintDefault, toggleWordCountPopover, type CtxMenuItem } from './chrome';

import { t as $t, tf as $tf } from '../common/i18n';

import { fmtSize } from '../common/format';

import { isRealFilePath, isVirtualTab } from '../common/paths';

import { isConflictCompare } from '../common/tab-title';

import { placePopup } from '../common/popup';
import type { CompareStatus, CompareView as CompareViewT } from '../compare-view/view';
import type { MarkdownSurface as MarkdownSurfaceT } from '../markdown-view/pm/view';
import type { MarkdownWordStats } from '../common/text-stats';
import type { TextView as TextViewT, TextViewStatus } from '../text-view/view';
import type { EditView as EditViewT, EditStatus } from '../text-view/edit';
import type { CsvView as CsvViewT } from '../csv-view/table';
import type { ImageView as ImageViewT } from '../image-view/view';
import type { PdfView } from '../pdf-view/view';
import type { RichDocxView as RichDocxViewT } from '../docx-rich/view';
import type { SessionField, SourceBuffers, SessionFlag, DocumentSessionStore } from './document-session';
import { TabStore } from '../common/state';
import type { TailStatus } from '../text-view/tailboard';
import type { ScrollFrameSnapshot } from './view-capabilities';

// ---- ctx 类型（依据 app.ts 的注入字面量生成，成员随拆分自动更新；改名/收窄请改 app.ts 的绑定）----
export interface StatusbarCtx {
  EDIT_LIMIT: import('./view-modules').ViewModules['EDIT_LIMIT'];
  ENCODING_CYCLE: readonly string[];
  EditView: import('./view-modules').ViewModules['EditView'];
  HIGHLIGHT_LANGS: import('./view-modules').ViewModules['HIGHLIGHT_LANGS'];
  TextView: import('./view-modules').ViewModules['TextView'];
  activeTab: () => TabState | null;
  buildStatusbar: () => void;
  closeTabGuarded: (i: number, after?: () => void) => Promise<boolean>;
  cmpStatus: CompareStatus | null;
  currentMarkdown: MarkdownSurfaceT | undefined;
  currentView: TextViewT | EditViewT | CsvViewT | CompareViewT | ImageViewT | PdfView | RichDocxViewT | null;
  currentViewKey: string;
  deletedPaths: SessionFlag;
  dirtyPaths: SessionField<"dirty">;
  documents: DocumentSessionStore;
  editStatus: EditStatus | null;
  editorBuffers: SourceBuffers;
  encodingByPath: SessionField<"encoding">;
  fileBinary: SessionFlag;
  fileMtimes: SessionField<"mtime">;
  fileReadonly: SessionFlag;
  fileSizes: SessionField<"size">;
  fmtDate: (ms: number) => string;
  hintOf: (tab: TabState) => string;
  hlOverride: Map<string, string>;
  keepConflictEdits: (path: string) => void;
  lastColumnMode: boolean;
  mdModeMenuItems: (tab: TabState) => [string, (() => void) | null][];
  menu: (items: CtxMenuItem[], x: number, y: number) => HTMLElement;
  modeCellAnchor: () => HTMLElement;
  modeMap: Map<string, ViewMode>;
  modeOf: (tab: TabState) => ViewMode;
  nlConvertSave: (path: string, id: NlId) => Promise<void>;
  onLangCellClick: (e: MouseEvent) => void;
  onModeCellClick: (e?: MouseEvent) => void;
  popupAbove: (anchor: HTMLElement, items: CtxMenuItem[]) => void;
  recoveryPending: SessionField<"recovery">;
  refreshViewCommands: () => void;
  reloadActiveTab: (tab: TabState | null | undefined, confirmDirty: boolean) => Promise<void>;
  reloadConflicting: (path: string) => Promise<void>;
  render: () => void;
  /** 帧内渲染：带上滚动帧分发者的同一份快照；没有快照时按当前状态同步读（非滚动路径）。 */
  renderStatus: (frame?: ScrollFrameSnapshot) => void;
  /** 申请一帧：状态栏的按帧渲染并入活动滚动容器的帧分发者（缺省回落到本地排帧）。 */
  requestFrame?: () => void;
  /** 当前活动实例；状态栏按结构能力读取，不认具体视图类。 */
  activeInstance?: () => object | null;
  /** 活动标签为 Markdown 时的字数统计（三种形态同一口径；已按文档缓存，读取是查表）；不是 Markdown 时为 null。 */
  markdownStats: () => MarkdownWordStats | null;
  saveDirtyTab: (path: string) => Promise<boolean>;
  saveTextAs: (content: string, defaultName: string, encoding?: string, sourcePath?: string | undefined, forbidSource?: boolean) => Promise<string | null>;
  sbLayoutKey: string;
  sbSync: (() => void) | null;
  scheduleBufferOutline: () => void;
  setEncoding: (next: string) => void;
  setMode: (tab: TabState, m: ViewMode) => void;
  settings: Settings;
  shellBridge: object | undefined;
  statusHintEl: HTMLSpanElement | null;
  statusRenderQueued: boolean;
  statusbar: HTMLElement;
  store: TabStore;
  tabLock: Set<string>;
  tailStatus: TailStatus | null;
  toggleFollow: () => void;
  toggleMode: (m: 'csv') => void;
  uploadActive: number;
  viewStatus: TextViewStatus | null;
  wysiwygEligible: (tab: TabState) => boolean;
}
// ---- ctx 类型结束 ----
/** 状态栏按「入口有无」派发的活动实例结构能力：各视图实现其一即可，不落任何具体视图类。 */
interface StatusBarSurface {
  openGotoBar?: () => void;
  getContent?: () => string;
  toggleColumnMode?: () => void;
  toggleOverwrite?: () => void;
  setEncoding?: (enc: string) => void;
  setHighlightLanguage?: (lang: string | null | 'auto') => void;
  setLanguage?: (lang: string | null) => void;
  toggleFollow?: () => void;
}

export function createStatusbar(ctx: StatusbarCtx) {
  /** 本帧读出的滚动快照：由帧分发者传入，状态栏不再自行重复读取标题几何。 */
  let scrollFrame: ScrollFrameSnapshot | null = null;
  let lastPopoverDocKey = ''; // 字数弹层所属的文档键（路径 + 路由 + 形态）
  /** 当前活动实例（结构能力入口）；壳层未注入时退回 currentView。 */
  const surface = (): StatusBarSurface | null => ctx.activeInstance?.() ?? ctx.currentView ?? null;
  return {
    renderStatus: function renderStatus(frame?: ScrollFrameSnapshot): void {
      scrollFrame = frame ?? null;
      ctx.scheduleBufferOutline();
      const tab = ctx.store.active();
      if (!ctx.statusHintEl) {
        ctx.statusHintEl = document.createElement('span');
        ctx.statusHintEl.className = 'st-hint';
        bindStatusHint(ctx.statusHintEl);
      }
      // 提示区默认文案：真实文件=完整路径；草稿/对比/尾随台等伪标签=可读显示名。
      // 提示区不能直接铺整条 URL 编码的 compare:// 串（与标题栏同源的乱码问题）。
      setHintDefault(tab ? ctx.hintOf(tab) : $t('status.ready'));
      const mode: ViewMode = tab ? ctx.modeOf(tab) : 'view';
      // 字数弹层属于某一份文档：切标签 / 切形态后不能继续显示上一份的统计
      const docKey = `${tab?.path ?? ''}|${tab?.route ?? ''}|${mode}`;
      if (docKey !== lastPopoverDocKey) { closeWordCountPopover(); lastPopoverDocKey = docKey; }
      const isMd = !!tab && tab.route === 'text' && tab.language === 'Markdown';
      const realText =
        !!tab && tab.route === 'text' && isRealFilePath(tab.path);
      const layoutKey = [
        tab ? `${tab.path}|${tab.route}|${mode}` : '',
        ctx.viewStatus ? 'v' : '',
        ctx.viewStatus?.rect ? 'vr' : '', // 流式矩形激活 → 增/删「N 行 × M 列」格（buildStatusbar 门控分支）
        ctx.editStatus ? 'e' : '',
        ctx.cmpStatus ? 'c' : '',
        ctx.tailStatus ? 't' : '',
        ctx.viewStatus && ctx.viewStatus.bookmarks.length > 0 ? 'bm' : '',
        ctx.viewStatus?.indexing ? 'idx' : '',
        isMd && (ctx.fileSizes.get(tab!.path) ?? 0) <= ctx.EDIT_LIMIT ? 'mded' : '', // md 快捷格三形态对称：mode 已在键内，仅随可选格变化
        isMd && ctx.wysiwygEligible(tab!) ? 'mdsp' : '',
        isMd && ctx.wysiwygEligible(tab!) ? 'mdok' : '',
        realText && (tab!.language === 'CSV' || tab!.language === 'TSV') && mode !== 'csv' ? 'csvq' : '',
        tab && ctx.documents.externalState(tab.path).status === 'conflict' ? 'extmod' : '',
        tab && ctx.deletedPaths.has(tab.path) ? 'extdel' : '',
        ctx.uploadActive > 0 ? 'upload' : '',
        tab?.route === 'text' && ctx.fileBinary.has(tab.path) ? 'binary' : '',
      ].join('#');
      if (layoutKey !== ctx.sbLayoutKey) {
        ctx.sbLayoutKey = layoutKey;
        ctx.buildStatusbar();
      }
      ctx.sbSync?.();
      // 列模式可由编辑器快捷键直接切换；状态栏布局没变时也要同步工具栏，避免隐藏的列模式。
      const columnMode = ctx.editStatus?.columnMode === true;
      if (columnMode !== ctx.lastColumnMode) {
        ctx.lastColumnMode = columnMode;
        ctx.refreshViewCommands();
      }
    },
    buildStatusbar: function buildStatusbar(): void {
      const tab = ctx.store.active();
      const mode: ViewMode = tab ? ctx.modeOf(tab) : 'view';
      ctx.statusbar.innerHTML = '';
      ctx.statusbar.appendChild(ctx.statusHintEl!); // 复用同一节点，保留进行中的 flash 文案
      const spacer = document.createElement('div');
      spacer.className = 'spacer';
      ctx.statusbar.appendChild(spacer);

      const cell = (cls?: string, title?: string): HTMLElement => {
        const s = document.createElement('div');
        s.className = 'st-cell' + (cls ? ' ' + cls : '');
        // 单元格不挂悬停提示（文案与格子内容重复，悬停时只会挡住相邻格子）；说明文字留给读屏
        if (title) s.setAttribute('aria-label', title);
        ctx.statusbar.appendChild(s);
        return s;
      };
      const clickable = (el: HTMLElement, fn: (e: MouseEvent) => void): HTMLElement => {
        el.classList.add('clickable');
        el.tabIndex = 0;
        el.setAttribute('role', 'button');
        el.addEventListener('keydown', event => {
          if (event.key !== 'Enter' && event.key !== ' ') return;
          event.preventDefault();
          el.click();
        });
        el.addEventListener('click', fn);
        return el;
      };

      // 单元格序列：模式 / 行列 / 行尾 / 编码 / 高亮语言 / 修改日期 / 大小 / （视图专属） / COL / 三灯
      // 模式格：显示当前形态名，点击弹菜单选择（mdModeMenuItems：当前项打 ✓、不可用项置灰并说明原因）。
      // 形态切换的入口有四处——这里、工具栏三态分段、视图菜单与 Ctrl+/，共用同一组判决；右键菜单里不再有形态切换项。
      // 不再有快捷格/多按钮分段（此前两套并存与四按钮分段均为反馈否决形态）。
      const modeCell = clickable(cell('mode-cell', $t('st.tip.mode')), e => ctx.onModeCellClick(e));
      // 形态图标与工具栏三态按钮是同一套（源码 / 预览 / 即时），文字单独成节点：更新文字不会冲掉图标
      const modeIcon = document.createElement('span');
      modeIcon.className = 'st-mode-ic';
      const modeText = document.createElement('span');
      modeCell.append(modeIcon, modeText);
      const posCell = clickable(cell('mono', $t('st.tip.pos')), () => {
        const view = surface();
        return typeof view?.openGotoBar === 'function' ? view.openGotoBar() : null;
      });
      const nlQuick = (id: NlId) => () => {
        const t0 = ctx.store.active();
        if (t0 && t0.route === 'text' && !t0.path.startsWith('draft://')) void ctx.nlConvertSave(t0.path, id);
      };
      const nlCell = clickable(cell('', $t('st.tip.nl')), () =>
        ctx.popupAbove(nlCell, [
          [$tf('ctx.newlineTo', 'LF'), nlQuick('LF')],
          [$tf('ctx.newlineTo', 'CRLF'), nlQuick('CRLF')],
          [$tf('ctx.newlineTo', 'CR'), nlQuick('CR')],
        ]));
      const encCell = clickable(cell('combo', $t('st.tip.enc')), () => {
        // 只有文本路由上的源码编辑面，或自带重读能力的可编辑文本面才换编码；
        // 渲染预览等只有 getContent 的阅读面不是可重读的文本面，不弹菜单。
        const target = surface();
        const editableEdit = tab?.route === 'text' && target instanceof ctx.EditView;
        if (!editableEdit && typeof target?.setEncoding !== 'function') return;
        const cur =
          ctx.viewStatus?.encoding ?? (tab ? ctx.encodingByPath.get(tab.path) : undefined) ?? 'UTF-8';
        ctx.popupAbove(encCell, ctx.ENCODING_CYCLE.map((enc: string) => [
          `${enc === cur ? '✓ ' : '　'}${enc}`,
          () => ctx.setEncoding(enc),
        ] as [string, () => void]));
      });
      // 语法高亮语言格：显示当前语言名，弹窗列出全部支持语言供选择/查看
      const langCell = clickable(cell('combo', $t('st.tip.lang')), e => ctx.onLangCellClick(e));
      if (tab?.route === 'text' && ctx.fileBinary.has(tab.path)) {
        cell('raised', $t('st.tip.binary')).textContent = $t('st.binary');
      }

      // 修改时间移到标签悬停（状态栏降密度）；大小格保留（排查常看）
      const sizeCell = cell('mono', $t('st.tip.size'));
      // 图片没有文本语义；Office/PDF 的行列与编码也不是原文件属性。
      const imageOnly = tab?.route === 'image';
      const documentOnly = ['Docx', 'Pptx', 'Xlsx', 'Pdf'].includes(tab?.language ?? '');
      if (imageOnly) {
        for (const c of [modeCell, posCell, nlCell, encCell, langCell]) c.remove();
      } else if (documentOnly) {
        posCell.remove();
        encCell.remove();
      }

      // 视图专属附加格（布局签名已按存在性门控）
      let wySave: HTMLElement | null = null;
      let wyCount: HTMLElement | null = null;
      let editSel: HTMLElement | null = null;
      let bmCell: HTMLElement | null = null;
      let followCell: HTMLElement | null = null;
      let cmpDiffCell: HTMLElement | null = null;
      let tailCell: HTMLElement | null = null;
      /** 静态文本快捷格（布局签名门控，无动态文本） */
      const quick = (label: string, title: string, fn: () => void): void => {
        clickable(cell('', title), () => fn()).textContent = label;
      };
      const realText =
        !!tab && tab.route === 'text' && isRealFilePath(tab.path);
      // Markdown 的字数格在三种形态下都在（源码 / 渲染预览 / 即时渲染），点击展开统计详情
      const mdWordCount = !!tab && tab.language === 'Markdown' && (mode === 'md' || mode === 'wysiwyg' || mode === 'edit');
      if (tab && !imageOnly) {
        if (mode === 'wysiwyg') {
          wySave = cell('mono', $t('st.tip.wySave'));
        }
        if (mdWordCount) wyCount = clickable(cell('mono word-count', $t('st.tip.mdCount')), event => {
          const stats = ctx.markdownStats();
          if (stats) toggleWordCountPopover(event.currentTarget as HTMLElement, stats, $t('wc.title'));
        });
        if (mode === 'edit' && ctx.editStatus) {
          editSel = cell('mono', $t('st.tip.sel'));
        } else if (ctx.viewStatus?.rect) {
          // 流式查看面矩形活动时的尺寸格（无矩形时不占格）
          editSel = cell('mono', $t('st.tip.sel'));
        }
        if (ctx.viewStatus) {
          if (ctx.viewStatus.bookmarks.length > 0) bmCell = cell('mono', $t('st.tip.bm'));
          // 日志跟随格只对 Log/txt 显示（Markdown/JSON 等非日志不显示"日志跟随：关"）
          if (tab.language === 'Log' || tab.language == null) {
            followCell = clickable(cell('', $t('st.tip.follow')), () => ctx.toggleFollow());
          }
          // 不设「编辑」快捷格——模式格单击/工具栏编辑钮/Ctrl+E 已三重覆盖
          if (ctx.viewStatus.indexing) cell('mono', $t('st.quick.indexingTip')).textContent = $t('st.quick.indexing');
        } else if (ctx.cmpStatus) {
          cell('', ctx.cmpStatus.degraded ? $t('st.cmp.degraded') : $t('st.cmp.six')).textContent = $t('st.mode.compare');
          cmpDiffCell = cell('mono', $t('st.tip.cmpDiff'));
        } else if (ctx.tailStatus) {
          cell('', $t('st.tip.tail')).textContent = $t('tab.tailboard');
          tailCell = cell('mono', $t('st.tip.tail'));
        }
        // CSV 源码包括编辑面与流式查看面，两者都保留返回表格的入口。
        if (realText && (tab.language === 'CSV' || tab.language === 'TSV') && mode !== 'csv') {
          quick($t('st.quick.table'), $t('st.quick.tableTip'), () => ctx.toggleMode('csv'));
        }
        // Markdown 快捷格已由「三形态分段」取代（见上方 mdSegTab 分支，梳理）
        // 外部修改提示格（脏缓冲下检测到外部修改 → 三选）
        if (ctx.documents.externalState(tab.path).status === 'conflict') {
          const cellExt = clickable(cell('raised ext-mod', $t('msg.fileChanged')), () =>
            ctx.popupAbove(cellExt, [
              [$t('msg.fileChangedReload'), () => void ctx.reloadConflicting(tab.path)],
              [$t('msg.fileChangedSave'), () => {
                void ctx.saveDirtyTab(tab.path).then((ok) => {
                  if (ok) void ctx.reloadActiveTab(tab, false);
                });
              }],
              [$t('msg.fileChangedIgnore'), () => ctx.keepConflictEdits(tab.path)],
            ]));
          cellExt.textContent = $t('msg.fileChanged');
        }
        // 外部删除提示格：文件已不在——另存恢复缓冲 / 关闭标签 / 忽略
        if (ctx.deletedPaths.has(tab.path)) {
          const cellDel = clickable(cell('raised ext-del', $t('msg.fileDeleted')), () =>
            ctx.popupAbove(cellDel, [
              [$t('msg.fileDeletedSaveAs'), () => {
                // 缓冲内容另存到新位置（脏缓冲的唯一恢复路径；原路径文件已入回收站）
                const surfaceNow = surface();
                const content = typeof surfaceNow?.getContent === 'function' ? surfaceNow.getContent() : null;
                if (content != null) void ctx.saveTextAs(content, tab.path.split(/[\\/]/).pop() ?? 'untitled.txt', 'UTF-8', tab.path);
              }],
              [$t('common.close'), () => {
                const i = ctx.store.tabs.findIndex((t) => t.path === tab.path);
                if (i >= 0) ctx.closeTabGuarded(i); // 脏缓冲仍走三键守卫（closeTabGuarded 内部按 path 重解）
              }],
              [$t('msg.fileChangedIgnore'), () => {
                ctx.deletedPaths.delete(tab.path);
                ctx.renderStatus();
              }],
            ]));
          cellDel.textContent = $t('msg.fileDeleted');
        }
      }

      // 图床上传指示格：上传期间显示「上传中…」，结束即随重建消失（renderStatus 驱动）
      const uploadCell = ctx.uploadActive > 0 ? cell('raised', $t('ih.uploading')) : null;
      if (uploadCell) uploadCell.textContent = $t('ih.uploading');

      // 列模式灯仅源码编辑面（'edit'）显示——流式查看面/PM 面/表格无列语义；
      // 伪标签（对比/尾随台）同样无列语义
      const colRelevant =
        !!tab && tab.route === 'text' && !isVirtualTab(tab.path) && (mode === 'edit');
      let colCell: HTMLElement | null = null;
      if (colRelevant) {
        colCell = clickable(cell('raised col-badge', $t('st.tip.col')), () => {
          const surfaceNow = surface();
          // 流式查看面不可编辑，COL 点击仅在源码编辑面有效
          if (typeof surfaceNow?.toggleColumnMode === 'function') surfaceNow.toggleColumnMode();
        });
        colCell.textContent = 'COL';
      }

      // 三灯
      // 可写灯可点——弹当前文件属性（路径/大小/修改时间/只读态）
      const wrCell = clickable(cell('raised'), () => {
        const t = ctx.activeTab();
        if (!t || !isRealFilePath(t.path)) return;
        const size = ctx.fileSizes.get(t.path);
        const mt = ctx.fileMtimes.get(t.path);
        const ro = ctx.fileReadonly.has(t.path);
        dlgAlert(
          `${t.path}\n\n` +
            $tf('wrinfo.size', size != null ? fmtSize(size) : '—') +
            '\n' +
            $tf('wrinfo.mtime', mt ? ctx.fmtDate(mt) : '—') +
            '\n' +
            $tf('wrinfo.readonly', ro ? $t('common.yes') : $t('common.no')),
          $t('wrinfo.title')
        );
      });
      const wrDot = document.createElement('span');
      const wrLabel = document.createElement('span');
      wrCell.append(wrDot, wrLabel);
      // 插入/改写灯仅源码编辑缓冲有意义（CM6 编辑/草稿；PM 面/流式查看隐藏）
      const insRelevant = !ctx.settings.readOnlyMode && !!tab && tab.route === 'text' && (mode === 'edit');
      let insCell: HTMLElement | null = null;
      if (insRelevant) {
        insCell = clickable(cell('raised', ''), () => {
          const view = surface();
          return typeof view?.toggleOverwrite === 'function' ? view.toggleOverwrite() : null;
        });
      }
      const insDot = document.createElement('span');
      const insLabel = document.createElement('span');
      if (insCell) insCell.append(insDot, insLabel);

      const setTxt = (el: HTMLElement | null, v: string): void => {
        if (el && el.textContent !== v) el.textContent = v;
      };
      ctx.sbSync = () => {
        const t = ctx.activeTab();
        const m: ViewMode = t ? ctx.modeOf(t) : 'view';
        // 模式名
        let modeName = '';
        if (t) {
          if (t.path.startsWith('compare://') || isConflictCompare(t.path)) modeName = $t('st.mode.compare');
          else if (t.path === 'tail://') modeName = $t('tab.tailboard');
          else
            switch (m) {
              // md 源码即编辑面：显示形态名「源码」而非通用「编辑」（三形态一致）
              case 'edit': modeName = t.language === 'Markdown' ? $t('st.md.source') : $t('st.mode.edit'); break;
              case 'md': modeName = $t('act.mdPreview'); break;
              case 'wysiwyg': modeName = $t('st.mode.wysiwyg'); break;
              case 'csv': modeName = $t('st.mode.csv'); break;
              // 'view' = 流式查看面（>10MB/读取失败兜底）；>10MB md 亦以流式源码呈现
              default: modeName = t.language === 'Markdown' ? $t('st.md.source') : $t('st.mode.text');
            }
        }
        setTxt(modeText, modeName);
        // 模式格两态强标记：可编辑形态=强调色 + 形态图标（editing），只读形态（渲染预览/标签锁）=preview——
        // 渲染预览同样是强调色 + 形态图标；可编辑与否的完整裁决仍由工具栏「编辑|只读」段承担（两侧对称点亮）。
        // 锁态与工具栏「编辑|只读」段同一事实源（反馈）：标签锁/全局只读时显示「只读」。
        // 「编辑形态」与「是否被锁」分开判：PM 视图的 isReadOnly 已含全局只读，拿它当形态判据会让
        // 即时渲染 + 只读/标签锁既不出「只读」字样也没有锁标。
        const md = t && ctx.currentMarkdown?.path === t.path ? ctx.currentMarkdown : undefined;
        // 源码可编辑面 = 形态为 edit（非 Markdown 的另一形态走 tab.state；PDF/图片等恒 view）
        const editingForm = !!t && (md ? m === 'wysiwyg' : m === 'edit');
        const locked = editingForm && (ctx.settings.readOnlyMode || (t ? ctx.tabLock.has(t.path) || t.oversizedDraft === true : false));
        const readonlyForm = m === 'md' || locked;
        modeCell.classList.toggle('editing', editingForm && !readonlyForm);
        modeCell.classList.toggle('preview', readonlyForm);
        // 锁态（标签锁 / 全局只读）改用琥珀色锁形图标并显示「只读」，其余状态画当前形态的图标（与工具栏按钮同一个）
        modeCell.classList.toggle('locked', locked && m !== 'md');
        const glyph = locked && m !== 'md' ? '' : icon(m === 'md' ? 'mdPreview' : m === 'wysiwyg' ? 'mdWysiwyg' : 'mdSource');
        if (modeIcon.innerHTML !== glyph) modeIcon.innerHTML = glyph;
        if (locked && m !== 'md') setTxt(modeText, $t('status.readonly'));
        setTxt(
          posCell,
          m === 'edit' && ctx.editStatus
            ? $tf('st.pos.lineCol', ctx.editStatus.line, ctx.editStatus.col)
            : md
              // PM 面不报光标行列：显示阅读位置所在的标题序号（与侧栏大纲同一口径，不解析源文）
              ? md.headings().length ? $tf('st.pos.heading', Math.max(1, (scrollFrame?.heading ?? md.currentHeadingIndex()) + 1)) : $t('st.pos.lineCol1')
              : ctx.viewStatus
                ? $tf('st.pos.line', ctx.viewStatus.visibleLine)
                : $t('st.pos.lineCol1')
        );
        // 行尾格：查看态与编辑态都显示（编辑态来自打开时探测的基线）
        setTxt(nlCell, ctx.viewStatus?.newline ?? ctx.editStatus?.newline ?? '—');
        // 编码格附 BOM 标记（探测来源 = BOM 即文件带 BOM）
        const encName = ctx.viewStatus?.encoding ?? (t ? ctx.encodingByPath.get(t.path) : undefined) ?? 'UTF-8';
        setTxt(encCell, encName + (ctx.viewStatus?.encodingSource === 'bom' ? ' ·BOM' : ''));
        // 高亮语言名
        let langName = '—';
        if (t && t.route === 'text') {
          if (ctx.viewStatus) langName = ctx.viewStatus.language ?? $t('lang.plainText');
          else if (ctx.editStatus) {
            const ov = ctx.hlOverride.get(t.path);
            langName = ov === '' ? $t('lang.plainText') : ov && ov !== 'auto' ? ov : (t.language ?? $t('lang.plainText'));
          } else langName = t.language ?? $t('lang.plainText');
        }
        setTxt(langCell, langName);
        const size = ctx.viewStatus?.size ?? (t ? ctx.fileSizes.get(t.path) : undefined) ?? 0;
        setTxt(sizeCell, t ? $tf('st.size', fmtSize(size)) : $t('st.sizeDash'));
        // 即时渲染面的保存状态：直接读 PM 内核（脏标由内核文档与已保存版本比对得出）
        setTxt(wySave, md?.isDirty ? $t('tab.unsaved') : $t('status.saved'));
        // Markdown 字数「N 字 · M 行」：三种形态共用同一份统计口径，按文档缓存——这里只是查表，不随帧重算
        const stats = wyCount ? ctx.markdownStats() : null;
        if (wyCount && stats) setTxt(wyCount, $tf('st.mdCount', stats.words, stats.blocks));
        refreshWordCountPopover(stats);
        if (editSel && ctx.editStatus) {
          // 矩形活动时显示尺寸格（N 行 × M 列，行业通行口径）
          setTxt(editSel, ctx.editStatus.rect ? $tf('st.rectSize', ctx.editStatus.rect.lines, ctx.editStatus.rect.cols) : $tf('st.selInfo', ctx.editStatus.ranges, ctx.editStatus.selChars));
        }
        // 流式查看面矩形尺寸指示（TextViewStatus.rect；与编辑态同口径「N 行 × M 列」）
        if (editSel && !ctx.editStatus && ctx.viewStatus?.rect) {
          setTxt(editSel, $tf('st.rectSize', ctx.viewStatus.rect.lines, ctx.viewStatus.rect.cols));
        }
        if (bmCell && ctx.viewStatus) setTxt(bmCell, $tf('st.bmInfo', ctx.viewStatus.bookmarks.length));
        setTxt(followCell, ctx.viewStatus ? (ctx.viewStatus.follow ? $t('st.followOn') : $t('st.followOff')) : '');
        if (cmpDiffCell && ctx.cmpStatus) setTxt(cmpDiffCell, $tf('cmp.diffCount', ctx.cmpStatus.diffs));
        if (tailCell && ctx.tailStatus) setTxt(tailCell, $tf('st.tailInfo', ctx.tailStatus.sources, ctx.tailStatus.rows));
        if (colCell) colCell.classList.toggle('on', ctx.editStatus?.columnMode ?? false);
        // 可写灯：绿=可写；黄+「只读」=文件带只读属性；无文件=熄灭
        const readonly = !!t && ctx.fileReadonly.has(t.path);
        wrDot.className = `st-led ${!t ? 'off' : readonly ? 'warn' : 'ok'}`;
        setTxt(wrLabel, !t ? '—' : readonly ? $t('st.diskReadonly') : $t('st.diskWritable'));
        wrCell.setAttribute('aria-label', !t
          ? $t('status.noFile')
          : readonly
            ? $t('status.roHint')
            : $t('status.writable'));
        // 插入/改写灯：编辑模式下 Insert 键或点击切换；无文件=熄灭
        const overwrite = (m === 'edit') && (ctx.editStatus?.overwrite ?? false);
        insDot.className = `st-led ${!t ? 'off' : overwrite ? 'info' : 'off'}`;
        setTxt(insLabel, !t ? '—' : overwrite ? $t('st.overwrite') : $t('st.insert'));
        if (insCell) {
          insCell.setAttribute('aria-label', overwrite
            ? $t('status.ovwHint')
            : $t('status.insHint'));
        }
        // 不设 CAPS 灯（仅按键时刷新、无行为联动）
      };
      ctx.sbSync();
      // 视图挂载是异步的（currentView 在 mountView 完成时才就位）——状态刷新时同步
      // 刷新工具栏 enabled/checked/上下文段，消除挂载后按钮滞后置灰
      ctx.refreshViewCommands();
    },
    onLangCellClick: function onLangCellClick(e: MouseEvent): void {
      const tab = ctx.activeTab();
      if (!tab || tab.route !== 'text') return;
      const apply = (v: 'auto' | '' | string): void => {
        ctx.hlOverride.set(tab.path, v);
        const s = surface();
        if (typeof s?.setHighlightLanguage === 'function') s.setHighlightLanguage(v === 'auto' ? 'auto' : v);
        else if (typeof s?.setLanguage === 'function') s.setLanguage(v === 'auto' ? tab.language : v === '' ? null : v);
        if (tab.path.startsWith('draft://')) {
          const language = v === '' || v === 'auto' ? null : v;
          if (language !== tab.language) {
            if (language === 'Markdown') {
              // 切成 Markdown 的空白草稿是拿来写的：直接进可编辑的即时渲染（全局只读时进只读预览）；
              // 已有内容的草稿按「默认打开形态」走
              const draft = ctx.store.tabs.find(item => item.path === tab.path);
              const empty = !(draft?.draftContent ?? '').trim();
              if (empty) ctx.modeMap.set(tab.path, ctx.settings.readOnlyMode === true ? 'md' : 'wysiwyg');
              else ctx.modeMap.delete(tab.path);
            } else ctx.modeMap.set(tab.path, 'edit');
            ctx.store.setTabLanguage(tab.path, language);
          }
        }
        ctx.renderStatus();
      };
      const cur = ctx.hlOverride.get(tab.path) ?? 'auto';
      const items: CtxMenuItem[] = [[`${cur === 'auto' ? '✓ ' : '　'}${$t('lang.auto')}`, () => apply('auto')]];
      for (const lang of ctx.HIGHLIGHT_LANGS) items.push([`${cur === lang ? '✓ ' : '　'}${lang}`, () => apply(lang)]);
      items.push([`${cur === '' ? '✓ ' : '　'}${$t('lang.plainShort')}`, () => apply('')]);
      ctx.popupAbove(e.currentTarget as HTMLElement, items);
    },
    onModeCellClick: function onModeCellClick(e?: MouseEvent): void {
      const tab = ctx.activeTab();
      if (!tab) return;
      if (isVirtualTab(tab.path)) return; // 伪标签（对比/尾随台）无形态语义，点了不动作
      if (tab.language === 'Markdown') {
        // MD 三形态菜单：源码 / 预览 / 即时（与工具栏三态分段、视图菜单同一顺序），当前项打 ✓、不可用项置灰并说明原因
        // （与工具栏三态分段、视图菜单同一判决）
        ctx.popupAbove((e?.currentTarget as HTMLElement) ?? ctx.modeCellAnchor(), ctx.mdModeMenuItems(tab));
        return;
      }
      // 普通文本无「查看⇄编辑」双模式可切（≤10MB 恒编辑面、>10MB 流式查看面）；
      // 仅 CSV/TSV 保留 源码⇄表格 两态互切（toggleMode 自带双向：csv 态再点回源码）
      if (tab.language === 'CSV' || tab.language === 'TSV') ctx.toggleMode('csv');
    },
    modeCellAnchor: function modeCellAnchor(): HTMLElement {
      return (ctx.statusbar.querySelector('.st-cell.clickable') as HTMLElement) ?? ctx.statusbar;
    },
    toggleMode: function toggleMode(m: 'csv'): void {
      const tab = ctx.store.active();
      if (!tab) return;
      if (ctx.modeOf(tab) === m) {
        ctx.setMode(tab, tab.path.startsWith('draft://') || (ctx.fileSizes.get(tab.path) ?? 0) <= ctx.EDIT_LIMIT ? 'edit' : 'view');
      } else {
        ctx.setMode(tab, m);
      }
    },
    setEncoding: function setEncoding(next: string): void {
      const tab = ctx.activeTab();
      if (!tab) return;
      const surfaceNow = surface();
      if (typeof surfaceNow?.setEncoding === 'function') {
        surfaceNow.setEncoding(next);
        ctx.encodingByPath.set(tab.path, next);
        ctx.renderStatus();
        return;
      }
      const editSurface = surface();
      if (typeof editSurface?.getContent !== 'function') return;
      const remount = (): void => {
        // 同一字节流按新编码解读，旧解码缓冲不能跨编码复活；仅在确认后清理，
        // 取消切换必须保留当前编辑内容和恢复引用。
        textOpenMemoInvalidate(tab.path);
        ctx.editorBuffers.delete(tab.path);
        ctx.recoveryPending.delete(tab.path);
        ctx.encodingByPath.set(tab.path, next);
        ctx.currentViewKey = '\u0000enc'; // 哨兵：强制按新编码重挂（file.reload 同机制）
        ctx.render();
      };
      if (ctx.dirtyPaths.get(tab.path) === true) {
        void dlgConfirm($t('msg.reloadDirtyConfirm')).then(ok => {
          if (ok) remount();
        });
        return;
      }
      remount();
    },
    toggleFollow: function toggleFollow(): void {
      const view = surface();
      if (typeof view?.toggleFollow === 'function') view.toggleFollow();
    },
    popupAbove: function popupAbove(anchor: HTMLElement, items: CtxMenuItem[]): void {
      const r = anchor.getBoundingClientRect();
      const m = ctx.menu(items, r.left, 0);
      placePopup(anchor, m);
    },
    scheduleStatusRender: function scheduleStatusRender(): void {
      // 有滚动帧分发者时并入同一帧；事件只标脏，帧内再统一写状态栏 / 大纲 / 右轨。
      if (ctx.requestFrame) { ctx.requestFrame(); return; }
      if (ctx.statusRenderQueued) return;
      ctx.statusRenderQueued = true;
      const run = (): void => {
        ctx.statusRenderQueued = false;
        ctx.renderStatus();
      };
      if (ctx.shellBridge) queueMicrotask(run);
      else if (typeof requestAnimationFrame === 'function') requestAnimationFrame(run);
      else queueMicrotask(run);
    },
  };
}
