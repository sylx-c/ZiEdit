import { DEFAULT_COLUMN_MARKERS, markerColumns } from '../ruler';
import type { ViewMode } from '../../common/mode';
import type { TabState } from '../../common/ipc';
import type { EditView as EditViewT } from '../../text-view/edit';
import type { MdFormatCmd } from '../../markdown-view/mdformat';
import { applyTheme, flash, type ActionAvailability } from '../chrome';
import { errorText, t as $t, tf as $tf } from '../../common/i18n';
import { isRealFilePath } from '../../common/paths';
import type { MarkdownSurface as MarkdownSurfaceT } from '../../markdown-view/pm/view';
import type { ActionRegistryCtx } from '../action-registry';
import type { createActionTools } from '../action-registry';
import type { createExternalChangeController } from '../external-change-controller';
import type { registerViewAppearanceActions } from '../actions/view-appearance-actions';

export function registerToolbarActions(ctx: ActionRegistryCtx, tools: ReturnType<typeof createActionTools>, external: ReturnType<typeof createExternalChangeController>, appearance: ReturnType<typeof registerViewAppearanceActions>) {
  const { reg, active, activeInstance, callMethod, editEnabled, contextAvailability, isMdActive, mdMode } = tools;
  const { snapshotHistoryAvailable, openSnapshotHistoryPanel } = external;
  const { applyEditorFontOverride, importLocalFont, globalReadOnly } = appearance;
  // ---- 工具栏上下文动作（右段随视图，复用 ActionRegistry 单一来源） ----
  // 可用性读活动描述的中段清单（清单即该视图支持的动作集），执行读活动实例的结构入口；
  // mountView 异步完成前 currentView 未就位，因此不再按 route/instanceof 预判。
  /** CSV 表格形态（仅 checked 用；可用性读中段清单）。 */
  const isCsvMode = () => {
    const t = ctx.state.activeTab();
    return !!t && ctx.state.modeOf(t) === 'csv';
  };
  const readyOrNotice = (ok: boolean): boolean => {
    if (ok) return true;
    flash($t('action.notReady'));
    return false;
  };
  // Markdown 格式组：只有活动描述的中段列出了格式动作、且活动视图声明可编辑时才可用
  // （渲染预览保留槽位但说明只读，非 Markdown 面为不支持）。
  const canFormatMarkdown = () => isMdActive() && editEnabled() && contextAvailability('tbmd.headings').enabled
    && !ctx.state.settings.readOnlyMode;
  const formatMarkdown = (cmd: MdFormatCmd): void => {
    // 渲染面的格式入口与右键「段落 / 格式」同一落点（runFormatCommand）：链接与表格在那里带对话框；
    // 纯格式命令（runFormat）对这两项不处理，按钮会毫无反应。源码面没有这个方法，照旧走壳层源码格式化。
    if (callMethod('runFormatCommand', cmd) !== undefined) return;
    const source = activeInstance<EditViewT>();
    if (source && typeof source.getContent === 'function') ctx.chrome.runSourceMdFormat(source, cmd);
  };
  // Markdown IR 格式钮（所见即所得式；与源码态右键/IR 右键同一 runMdFormat 实现）。
  // 图标统一：与工具栏其余按钮同口径**纯图标**（悬停 title 已含完整名称）——
  // 不能给 B/I/S 带字母 short（图标+字母双写）、给代码/链接/表格带中文 short（块面更大更重），
  // 否则同组两种尺寸混排很不协调。
  // shortcut 只用于悬停 / 菜单 / 命令面板的提示：这些键在编辑器内由编辑器自己的键位先处理（已消费的
  // 按键不再派发），这里登记的必须与编辑器实际绑定的键一致（源码面与即时渲染面同一组）。
  const wyBtn = (id: string, labelKey: string, type: 'bold' | 'italic' | 'strike' | 'inlineCode' | 'codeBlock' | 'link' | 'table', tint: 'blue' | 'violet' | 'teal' | 'amber' | 'green', shortcut?: string): void => {
    reg.add({
      id, label: labelKey, shortcut, icon: type, group: 'edit', tint, enabled: canFormatMarkdown,
      run: () => formatMarkdown(type),
    });
  };
  wyBtn('tbmd.bold', 'md.bold', 'bold', 'blue', 'Ctrl+B');
  wyBtn('tbmd.italic', 'md.italic', 'italic', 'violet', 'Ctrl+I');
  wyBtn('tbmd.strike', 'md.strike', 'strike', 'teal');
  wyBtn('tbmd.inlineCode', 'md.inlineCode', 'inlineCode', 'amber', 'Ctrl+Shift+K');
  wyBtn('tbmd.codeBlock', 'md.codeBlock', 'codeBlock', 'amber');
  wyBtn('tbmd.link', 'md.link', 'link', 'blue', 'Ctrl+K');
  wyBtn('tbmd.table', 'md.table', 'table', 'green');
  reg.add({
    id: 'tbmd.headings', label: 'md.headingBtn', icon: 'heading', group: 'edit', tint: 'slate',
    enabled: canFormatMarkdown,
    // 标题 1–6 与普通段落（段落即「清除标题级别」）
    popup: anchor => {
      ctx.chrome.popupAbove(anchor, (['h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'paragraph'] as const).map(tag => [
        $t(`md.${tag}`),
        () => {
          formatMarkdown(tag);
        },
      ] as [string, () => void]));
    },
    run: () => void 0,
  });
  // Markdown 三形态直达（工具栏中段的三态分段）：与视图菜单、状态栏模式格同一组闸——
  // 渲染形态受 4 MiB 渲染上限约束，即时渲染另受全局只读约束，源码受 10 MiB 编辑上限约束。
  // 不可用项只置灰并保留悬停原因（工具栏不使用原生 disabled 属性）。
  const mdSeg = (
    id: string, labelKey: string, shortKey: string, m: ViewMode,
    tint: 'slate' | 'violet' | 'teal' | 'amber' | 'green',
    extraEnabled: (t: TabState) => boolean,
    availability?: () => ActionAvailability,
  ): void => {
    reg.add({
      id, label: labelKey, short: shortKey, group: 'view', tint, availability,
      enabled: () => {
        const t = ctx.state.activeTab();
        return isMdActive() && !!t && extraEnabled(t);
      },
      checked: () => {
        const t = ctx.state.activeTab();
        return !!t && ctx.state.modeOf(t) === m;
      },
      run: () => mdMode(m),
    });
  };
  mdSeg('tbmd.preview', 'act.mdPreview', 'tb.mdPreview', 'md', 'amber', ctx.state.wysiwygEligible);
  mdSeg('tbmd.ir', 'act.mdWysiwyg', 'tb.mdWysiwyg', 'wysiwyg', 'green', ctx.state.wysiwygEligible, globalReadOnly);
  mdSeg('tbmd.source', 'act.mdSource', 'tb.mdSource', 'edit', 'slate',
    t => (ctx.docs.store.sizes.get(t.path) ?? 0) <= ctx.EDIT_LIMIT); // >10MB 已在流式查看面看源码，置灰防误导
  // 沉浸写作：专注模式淡化非当前段落，打字机模式让光标行保持在视口垂直居中附近。
  // 两者只对 Markdown 渲染面有意义，偏好随设置持久化；入口在「视图 → Markdown」与命令面板，不占工具栏。
  const renderedSurface = (apply: 'setFocusMode' | 'setTypewriterMode'): MarkdownSurfaceT | null => {
    const tab = ctx.state.activeTab();
    const surface = ctx.state.currentMarkdown;
    return tab && surface && surface.path === tab.path && typeof surface[apply] === 'function' ? surface : null;
  };
  const writingMode = (
    id: 'view.mdFocusMode' | 'view.mdTypewriterMode', label: string,
    key: 'mdFocusMode' | 'mdTypewriterMode', apply: 'setFocusMode' | 'setTypewriterMode',
    onlyInstant: boolean,
  ): void => {
    reg.add({
      id, label, group: 'view',
      checked: () => ctx.state.settings[key] === true,
      enabled: () => isMdActive() && renderedSurface(apply) !== null && (!onlyInstant || ctx.state.activeMode() === 'wysiwyg'),
      run: () => {
        const enabled = ctx.state.settings[key] !== true;
        ctx.state.settings = { ...ctx.state.settings, [key]: enabled };
        void ctx.state.saveSettings(ctx.state.settings);
        renderedSurface(apply)?.[apply](enabled);
        ctx.chrome.refreshViewCommands();
      },
    });
  };
  writingMode('view.mdFocusMode', 'act.mdFocusMode', 'mdFocusMode', 'setFocusMode', false);
  writingMode('view.mdTypewriterMode', 'act.mdTypewriterMode', 'mdTypewriterMode', 'setTypewriterMode', true);
  // CSV 上下文：源码/表格 seg + 分隔符 ▾（可用性读活动描述的中段清单；源码态走源码描述）
  reg.add({
    id: 'tbcsv.source', label: 'act.textView', short: 'tb.csvSource', group: 'view', icon: 'text', tint: 'blue',
    // 源码/表格切换是网格专属导航，保留按文档语言判定（两点间互切不受当前形态描述影响）。
    enabled: () => { const lang = ctx.state.activeTab()?.language; return lang === 'CSV' || lang === 'TSV'; },
    // 源码形态 = 'edit'（≤10MB 编辑面）或 'view'（>10MB 流式查看面），非 'csv' 即源码
    checked: () => !!ctx.state.activeTab() && ctx.state.activeMode() !== 'csv',
    run: () => {
      const t = ctx.state.activeTab();
      if (!t) return;
      ctx.state.setMode(t, 'edit');
    },
  });
  reg.add({
    id: 'tbcsv.table', label: 'act.csvTable', short: 'tb.csvTable', group: 'view', icon: 'grid', tint: 'teal',
    availability: () => {
      const tab = ctx.state.activeTab();
      if (!tab) return { enabled: false, reasonKey: 'action.noDocument' };
      const access = ctx.state.modeAccessOf(tab, 'csv');
      return access.tableAvailable ? { enabled: true }
        : { enabled: false, reasonKey: access.editReasonKey === 'csv.tooLarge' ? 'csv.tooLarge' : 'action.unsupported' };
    },
    checked: isCsvMode,
    run: () => ctx.chrome.toggleMode('csv'),
  });
  reg.add({
    id: 'tbxlsx.formula', label: 'csv.formulaToggle', short: 'csv.formulaToggle', group: 'view', tint: 'teal',
    // 工作簿语言由活动描述的中段清单（xlsxContext）区分；执行走原地重挂。
    enabled: () => contextAvailability('tbxlsx.formula').enabled,
    checked: () => !!ctx.workbookState?.(ctx.state.activeTab()?.path ?? '')?.formulas,
    run: () => {
      const tab = ctx.state.activeTab();
      if (!tab) return;
      const state = ctx.workbookState?.(tab.path);
      if (!state) return;
      state.formulas = !state.formulas;
      // 走「先拆后挂」：此前直接 mountView，旧表格不销毁，每切换一次就多叠一张表
      ctx.remountView(tab, 'csv');
      // 重挂不经过切标签路径，没人刷新工具栏：不刷新则按下态停在旧值，看不出当前口径
      ctx.chrome.refreshViewCommands();
    },
  });
  reg.add({
    id: 'tbcsv.delim', label: 'act.csvDelim', short: 'tb.csvDelim', group: 'view', tint: 'teal',
    enabled: () => contextAvailability('tbcsv.delim').enabled,
    popup: anchor => {
      const opts = [
        [',', $t('csv.delimComma')],
        [';', $t('csv.delimSemicolon')],
        ['\t', $t('csv.delimTab')],
        ['|', $t('csv.delimPipe')],
      ] as const;
      const table = activeInstance<{ delimiter?: string; dirty?: boolean; setDelim?: (d: string) => void }>();
      const cur = table?.delimiter ?? ',';
      ctx.chrome.popupAbove(anchor, opts.map(([d, name]) => [
        `${cur === d ? '✓ ' : '　'}${name}`,
        () => {
          const tab = ctx.state.activeTab();
          const instance = activeInstance<{ dirty?: boolean; setDelim?: (d: string) => void }>();
          if (tab && instance && typeof instance.setDelim === 'function') {
            // 有未保存的单元格修改时不切换：整表重析会另起编辑会话，现有修改与撤销栈都会丢
            if (instance.dirty) { flash($t('csv.delimDirty')); return; }
            ctx.state.csvDelimiters.set(tab.path, d);
            instance.setDelim(d);
          }
        },
      ] as [string, () => void]));
    },
    run: () => void 0,
  });
  // 图片 / PDF：可用性读活动描述的中段清单，执行落在活动实例的结构入口上。
  type VisualSurface = {
    ready?: boolean; displayMode?: string;
    fitToWindow?: () => void; zoom100?: () => void; zoomBy?: (factor: number) => void;
    rotate?: (direction: 1 | -1) => void; copyImage?: () => void;
  };
  const visual = (): VisualSurface | null => activeInstance<VisualSurface>();
  const visualReady = (name: 'fitToWindow' | 'zoom100' | 'zoomBy' | 'rotate' | 'copyImage'): VisualSurface | null => {
    const view = visual();
    if (!view || typeof view[name] !== 'function') return null;
    return readyOrNotice(view.ready !== false) ? view : null;
  };
  reg.add({
    id: 'tbimg.fit', label: 'act.imgFit', short: 'tb.imgFit', group: 'view', tint: 'blue',
    enabled: () => contextAvailability('tbimg.fit').enabled,
    checked: () => visual()?.displayMode === 'fit',
    run: () => { visualReady('fitToWindow')?.fitToWindow?.(); },
  });
  reg.add({
    id: 'tbimg.100', label: 'act.img100', short: 'tb.img100', group: 'view', tint: 'violet',
    enabled: () => contextAvailability('tbimg.100').enabled,
    checked: () => visual()?.displayMode === '100',
    run: () => { visualReady('zoom100')?.zoom100?.(); },
  });
  reg.add({ id: 'tbimg.zoomIn', label: 'act.imgZoomIn', short: 'tb.imgZoomIn', group: 'view', tint: 'teal',
    enabled: () => contextAvailability('tbimg.zoomIn').enabled, run: () => { visualReady('zoomBy')?.zoomBy?.(1.25); } });
  reg.add({ id: 'tbimg.zoomOut', label: 'act.imgZoomOut', short: 'tb.imgZoomOut', group: 'view', tint: 'teal',
    enabled: () => contextAvailability('tbimg.zoomOut').enabled, run: () => { visualReady('zoomBy')?.zoomBy?.(0.8); } });
  reg.add({ id: 'tbimg.rotL', label: 'act.rotL', group: 'view', icon: 'rotLeft', tint: 'teal', enabled: () => contextAvailability('tbimg.rotL').enabled,
    run: () => { visualReady('rotate')?.rotate?.(-1); } });
  reg.add({ id: 'tbimg.rotR', label: 'act.rotR', group: 'view', icon: 'rotRight', tint: 'teal', enabled: () => contextAvailability('tbimg.rotR').enabled,
    run: () => { visualReady('rotate')?.rotate?.(1); } });
  reg.add({ id: 'tbimg.copy', label: 'act.copyImage', group: 'view', icon: 'copy', tint: 'teal', enabled: () => contextAvailability('tbimg.copy').enabled,
    run: () => { visualReady('copyImage')?.copyImage?.(); } });
  // PDF / Word / 演示文稿的缩放簇与图片视图同一组读法（适宽 / 100% / － / ＋）：阅读缩放是视图自己的相对缩放，
  // 提示用「放大 / 缩小」，不说成字号。每一枚都带图标或短签，工具栏中段不出现空白按钮。
  reg.add({ id: 'tbpdf.fit', label: 'act.pdfFit', short: 'tb.zoomFit', group: 'view', tint: 'blue', enabled: () => contextAvailability('tbpdf.fit').enabled, run: () => { visualReady('fitToWindow')?.fitToWindow?.(); } });
  reg.add({ id: 'tbpdf.100', label: 'act.pdf100', short: 'tb.zoom100', group: 'view', tint: 'violet', enabled: () => contextAvailability('tbpdf.100').enabled, run: () => { visualReady('zoom100')?.zoom100?.(); } });
  reg.add({ id: 'tbpdf.zoomIn', label: 'act.imgZoomIn', short: 'tb.zoomIn', group: 'view', tint: 'teal', enabled: () => contextAvailability('tbpdf.zoomIn').enabled, run: () => { visualReady('zoomBy')?.zoomBy?.(1.25); } });
  reg.add({ id: 'tbpdf.zoomOut', label: 'act.imgZoomOut', short: 'tb.zoomOut', group: 'view', tint: 'teal', enabled: () => contextAvailability('tbpdf.zoomOut').enabled, run: () => { visualReady('zoomBy')?.zoomBy?.(0.8); } });
  reg.add({ id: 'tbpdf.rotL', label: 'act.rotL', group: 'view', icon: 'rotLeft', tint: 'blue', enabled: () => contextAvailability('tbpdf.rotL').enabled, run: () => { visualReady('rotate')?.rotate?.(-1); } });
  reg.add({ id: 'tbpdf.rotR', label: 'act.rotR', group: 'view', icon: 'rotRight', tint: 'blue', enabled: () => contextAvailability('tbpdf.rotR').enabled, run: () => { visualReady('rotate')?.rotate?.(1); } });
  // Word 富预览：可用性读活动描述的中段清单（挂载完成、接管壳层之后才可用），执行落在活动实例上。
  type DocxSurface = { ready?: boolean; fitToWindow(): void; zoom100(): void; zoomBy(factor: number): void; setPaper(paper: 'theme' | 'white'): void; toggleRevisions(): void };
  const docx = (): DocxSurface | null => activeInstance<DocxSurface>();
  const isDocx = () => contextAvailability('tbdocx.fit').enabled;
  const docxReady = (): DocxSurface | null => { const view = docx(); return view && readyOrNotice(view.ready !== false) ? view : null; };
  reg.add({ id: 'tbdocx.fit', label: 'act.fitWidth', short: 'tb.zoomFit', group: 'view', tint: 'blue', enabled: isDocx, run: () => { docxReady()?.fitToWindow(); } });
  reg.add({ id: 'tbdocx.100', label: 'act.zoom100', short: 'tb.zoom100', group: 'view', tint: 'violet', enabled: isDocx, run: () => { docxReady()?.zoom100(); } });
  reg.add({ id: 'tbdocx.zoomIn', label: 'act.imgZoomIn', short: 'tb.zoomIn', group: 'view', tint: 'teal', enabled: isDocx, run: () => { docxReady()?.zoomBy(1.25); } });
  reg.add({ id: 'tbdocx.zoomOut', label: 'act.imgZoomOut', short: 'tb.zoomOut', group: 'view', tint: 'teal', enabled: isDocx, run: () => { docxReady()?.zoomBy(0.8); } });
  reg.add({
    id: 'tbdocx.paper', label: 'act.paper', group: 'view', icon: 'paper', tint: 'violet', enabled: isDocx,
    // 双态开关：选中态读当前纸张设置，点击取反；切换后刷新工具栏让按下态跟上
    checked: () => ctx.state.settings.docxPaper === 'white',
    run: () => {
      const view = docx();
      if (!view) return;
      const paper = ctx.state.settings.docxPaper === 'white' ? 'theme' : 'white';
      ctx.state.settings = { ...ctx.state.settings, docxPaper: paper };
      void ctx.state.saveSettings(ctx.state.settings);
      view.setPaper(paper);
      ctx.chrome.refreshViewCommands();
    },
  });
  reg.add({ id: 'tbdocx.revisions', label: 'act.revisions', group: 'view', icon: 'revisions', tint: 'violet', enabled: isDocx,
    checked: () => active()?.providers.toggles?.revisions?.() === true,
    run: () => { docx()?.toggleRevisions(); ctx.chrome.refreshViewCommands(); } });
  // 幻灯片：翻页与相对缩放读活动描述的中段清单；字号偏好走 zoom 提供者（setFontSize 由基准映射派发）。
  type DeckSurface = { ready?: boolean; zoom: number; stepPage(delta: 1 | -1): void; setZoom(z: number): void };
  const deck = (): DeckSurface | null => activeInstance<DeckSurface>();
  const deckReady = (): DeckSurface | null => { const view = deck(); return view && typeof view.stepPage === 'function' && readyOrNotice(view.ready !== false) ? view : null; };
  reg.add({ id: 'tbpptx.prev', label: 'pptx.prev', group: 'view', icon: 'arrowLeft', tint: 'blue', enabled: () => contextAvailability('tbpptx.prev').enabled, run: () => { deckReady()?.stepPage(-1); } });
  reg.add({ id: 'tbpptx.next', label: 'pptx.next', group: 'view', icon: 'arrowRight', tint: 'blue', enabled: () => contextAvailability('tbpptx.next').enabled, run: () => { deckReady()?.stepPage(1); } });
  reg.add({ id: 'tbpptx.zoomOut', label: 'act.imgZoomOut', short: 'tb.zoomOut', group: 'view', tint: 'teal', enabled: () => contextAvailability('tbpptx.zoomOut').enabled, run: () => { const view = deckReady(); if (view) view.setZoom(view.zoom - 0.1); } });
  reg.add({ id: 'tbpptx.zoomIn', label: 'act.imgZoomIn', short: 'tb.zoomIn', group: 'view', tint: 'teal', enabled: () => contextAvailability('tbpptx.zoomIn').enabled, run: () => { const view = deckReady(); if (view) view.setZoom(view.zoom + 0.1); } });
  // 对比：可用性与执行读同一份活动描述——普通对比与冲突快照共用；冻结快照不能交换两侧。
  type CompareSurface = { setLayout(layout: 'side' | 'unified'): void; setWrap(on: boolean): void; setOnlyDiff(on: boolean): void; savePrefs(): void; swap(): void; expandAll(): void; collapseAll(): void };
  const cmp = (): CompareSurface | null => activeInstance<CompareSurface>();
  const isCmp = () => active()?.providers.compare !== undefined;
  // 双态开关读活动描述的当前值：点一下是取反，不是写死 true（写死则第二次点击关不掉）
  const cmpToggle = (name: 'wrap' | 'onlyDiff'): boolean => active()?.providers.toggles?.[name]?.() === true;
  // 并排 / 统一是分段单选：选中态读当前布局，切换后刷新工具栏让按下态跟上。
  const cmpLayout = (): 'side' | 'unified' | null => active()?.providers.toggles?.layout?.() ?? null;
  reg.add({ id: 'tbcmp.side', label: 'cmp.side', group: 'view', enabled: isCmp, checked: () => cmpLayout() === 'side', run: () => { cmp()?.setLayout('side'); cmp()?.savePrefs(); ctx.chrome.refreshViewCommands(); } });
  reg.add({ id: 'tbcmp.unified', label: 'cmp.unified', group: 'view', enabled: isCmp, checked: () => cmpLayout() === 'unified', run: () => { cmp()?.setLayout('unified'); cmp()?.savePrefs(); ctx.chrome.refreshViewCommands(); } });
  reg.add({ id: 'tbcmp.wrap', label: 'cmp.wrap', group: 'view', icon: 'wrap', tint: 'teal', enabled: isCmp, checked: () => cmpToggle('wrap'),
    run: () => { const next = !cmpToggle('wrap'); cmp()?.setWrap(next); cmp()?.savePrefs(); ctx.chrome.refreshViewCommands(); } });
  reg.add({ id: 'tbcmp.onlyDiff', label: 'cmp.onlyDiff', short: 'tb.onlyDiff', group: 'view', tint: 'teal', enabled: isCmp, checked: () => cmpToggle('onlyDiff'),
    run: () => { cmp()?.setOnlyDiff(!cmpToggle('onlyDiff')); ctx.chrome.refreshViewCommands(); } });
  reg.add({ id: 'tbcmp.swap', label: 'cmp.swap', group: 'view', icon: 'swap', tint: 'violet', enabled: isCmp,
    availability: () => (active()?.providers.compare?.frozen === true ? { enabled: false, reasonKey: 'action.frozenSnapshot' } : { enabled: isCmp() }),
    run: () => { cmp()?.swap(); } });
  reg.add({ id: 'tbcmp.expandAll', label: 'cmp.expandAll', group: 'view', icon: 'expandAll', tint: 'blue', enabled: isCmp, run: () => { cmp()?.expandAll(); } });
  reg.add({ id: 'tbcmp.collapseAll', label: 'cmp.collapseAll', group: 'view', icon: 'collapseAll', tint: 'blue', enabled: isCmp, run: () => { cmp()?.collapseAll(); } });
  reg.add({
    id: 'edit.normalize', label: 'act.normalize', group: 'edit', icon: 'replace',
    enabled: () => {
      const t = ctx.state.activeTab();
      return !!t && t.route === 'text' && isRealFilePath(t.path);
    },
    run: () => ctx.chrome.openNormalizeDialog(),
  });
  reg.add({
    // 编码转换另存：编辑菜单入口——源编码取当前标签探测值
    id: 'edit.encSave', label: 'act.encSave', group: 'edit', icon: 'replace',
    enabled: () => {
      const t = ctx.state.activeTab();
      return !!t && t.route === 'text' && isRealFilePath(t.path);
    },
    run: () => {
      const t = ctx.state.activeTab();
      if (!t) return;
      void ctx.ensurePanels().then((m) => m.encodeConvertDialog({
        isReadOnly: () => ctx.state.settings.readOnlyMode === true,
        path: t.path,
        fromEnc: ctx.docs.store.encoding.get(t.path) ?? '',
        title: $t('enc.title'),
        flash,
      })).catch(err => flash($tf('err.openFail', errorText(err))));
    },
  });
  reg.add({
    id: 'view.minimap', label: 'act.minimap', group: 'view', icon: 'minimap',
    checked: () => ctx.state.settings.showMinimap !== false,
    run: () => {
      ctx.state.settings = { ...ctx.state.settings, showMinimap: ctx.state.settings.showMinimap === false };
      void ctx.state.saveSettings(ctx.state.settings);
      // 开关只写给右轨宿主，对当前占有者（四种文本类形态）立即生效，并被后续占有采用。
      // 逐视图的显隐分支已随「视图只提供数据」删除。
      ctx.chrome.railConfigure();
    },
  });
  // 列标尺与列标线是「视图」菜单里的可选开关：只对当前活动的等宽文本视图（源码 / 流式查看面）生效。
  reg.add({
    id: 'view.toggleRuler', label: 'act.toggleRuler', group: 'view', icon: 'ruler',
    checked: () => ctx.state.settings.showRuler !== false,
    enabled: () => ctx.hasRulerTarget(),
    run: () => {
      ctx.state.settings = { ...ctx.state.settings, showRuler: ctx.state.settings.showRuler === false };
      void ctx.state.saveSettings(ctx.state.settings);
      ctx.chrome.applyRulerVisible();
    },
  });
  reg.add({
    id: 'view.toggleColumnMarkers', label: 'act.toggleColumnMarkers', group: 'view', icon: 'ruler',
    // 勾选态 = 实际在画线：开关开着且配了列位（出厂两者都没有，所以菜单里不打勾）
    checked: () => ctx.state.settings.showColumnMarkers !== false && markerColumns(ctx.state.settings).length > 0,
    enabled: () => ctx.hasRulerTarget(),
    run: () => {
      const on = !(ctx.state.settings.showColumnMarkers !== false && markerColumns(ctx.state.settings).length > 0);
      // 从关到开且还没配过列位时给一组常用列位，开关一点就有线；关掉只收线、列位保留。列位在设置的「列标线列位置」里改
      const columnMarkers = markerColumns(ctx.state.settings).length > 0 ? ctx.state.settings.columnMarkers : DEFAULT_COLUMN_MARKERS;
      ctx.state.settings = { ...ctx.state.settings, showColumnMarkers: on, columnMarkers };
      void ctx.state.saveSettings(ctx.state.settings);
      ctx.chrome.updateMarkers();
    },
  });
  reg.add({
    id: 'view.theme', label: 'act.theme', group: 'view', icon: 'theme',
    run: () => void import('../palette-theme')
      .then(({ openThemeDialog }) => openThemeDialog(ctx.state.settings.theme ?? 'paper', key => {
        applyTheme(key);
        ctx.state.settings = { ...ctx.state.settings, theme: key };
        void ctx.state.saveSettings(ctx.state.settings);
      }))
      .catch(() => flash($t('action.unavailable'))),
  });
  reg.add({ id: 'tools.importFont', label: 'act.importFont', group: 'tools', run: () => void importLocalFont() });
  reg.add({
    id: 'tools.fontReset', label: 'act.fontReset', group: 'tools', enabled: () => ctx.state.settings.editorFont === 'local',
    run: () => {
      ctx.state.settings = { ...ctx.state.settings, editorFont: 'bundled', localFontPath: undefined };
      void ctx.state.saveSettings(ctx.state.settings);
      applyEditorFontOverride();
      ctx.chrome.updateMarkers(); // 字体族回落捆绑栈：列标尺 / 列标线随字符宽重建
      flash($t('font.reset'));
    },
  });
  reg.add({
    id: 'tools.palette', label: 'act.commandPalette', shortcut: 'Ctrl+Shift+P', group: 'tools', icon: 'cmd',
    run: () => void import('../palette-theme')
      .then(({ openPalette }) => openPalette(reg, ctx.chrome.paletteFileSource()))
      .catch(() => flash($t('action.unavailable'))),
  });
  reg.add({
    id: 'tools.snapshotHistory', label: 'act.snapshotHistory', group: 'tools',
    enabled: () => snapshotHistoryAvailable(ctx.state.activeTab()),
    run: openSnapshotHistoryPanel,
  });
  reg.add({ id: 'tools.imageHost', label: 'act.imageHost', group: 'tools', run: ctx.chrome.openImageHost });
  reg.add({ id: 'tools.openBackup', label: 'set.openBak', group: 'tools', run: ctx.chrome.openBackupDirectory });
  reg.add({ id: 'tools.settings', label: 'act.settings', shortcut: 'Ctrl+,', group: 'tools', icon: 'settings', run: () => ctx.chrome.openSettings() });
  reg.add({ id: 'help.about', label: 'act.about', group: 'help', icon: 'info', run: () => void ctx.chrome.openAboutDialog() });
  reg.add({
    id: 'help.manual', label: 'act.manual', group: 'help', icon: 'info',
    run: () => void import('../help').then(({ openUserGuide }) => { openUserGuide(); }).catch(() => flash($t('action.unavailable'))),
  });
  reg.add({
    id: 'help.shortcuts', label: 'act.shortcuts', group: 'help',
    run: () => void import('../help').then(({ openShortcuts }) => { openShortcuts(reg); }).catch(() => flash($t('action.unavailable'))),
  });
  // 命名会话动态条目（文件菜单）：注册表按 id 覆盖式更新

  return { isCsvMode, canFormatMarkdown, formatMarkdown, wyBtn, mdSeg };
}
