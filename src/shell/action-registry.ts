import type { WorkbenchState } from './workbench-state';
import type { DocumentSessionService } from './document-session-service';
import type { ChromeService } from './chrome-service';
import { registerFileEditActions } from './actions/file-edit-actions';
import { createExternalChangeController } from './external-change-controller';
import { registerViewAppearanceActions } from './actions/view-appearance-actions';
import { registerToolbarActions } from './actions/toolbar-actions';

/**
 * 动作注册表：菜单 / 工具栏 / 命令面板 / 快捷键共用的单一动作来源（复用 chrome.ts 的 ActionRegistry 类）。
 * - 统一权限包装：所有可改文档 / 写原文件的动作共享同一判定——全局只读、本标签编辑锁、Office / PDF 标签、
 *   渲染预览（'md'）下一律禁用；enabled 按文档 / 模式状态判决，不依赖异步挂载的视图实例。
 * - 动作定义：file.* / edit.* / find.* / nav.* / view.* / tbmd.* / tbcsv.* / tbimg.* / tools.* / help.*；
 *   工具栏上下文动作：CSV 公式与分隔符、图片缩放、Markdown 格式钮（canFormatMarkdown）。
 * - 外部修改协调：ExternalChangeCoordinator 单飞入口（窗口 focus / 标签 activation / 轮询共用）、
 *   clean 热刷新、脏标签冲突条三动作与冻结内存对比、stat 错误分类（删除 / 暂不可读）。
 * - 外观与文本工具：字号（10–18，两态一致）、本地字体、差异 / 大纲 / 当前行高亮配色覆盖、行尾转换另存、批量替换。
 * 依赖方向：app → action-registry → shell/chrome、shell/external-changes、shell/conflict-bar、shell/help；
 * 本模块不持有视图：一切经 ctx 注入的活绑定（动作 run 时才求值）。
 */

import { WYSIWYG_LIMIT, type ViewMode } from '../common/mode';
import type { TabState } from '../common/ipc';
import { ActionRegistry } from './chrome';
import { contextState, type ProviderState } from './view-capabilities';
import { readerNavigationOf } from './reader-navigation';

// ---- ctx 类型（依据 app.ts 的注入字面量生成，成员随拆分自动更新；改名/收窄请改 app.ts 的绑定）----
export interface ActionRegistryCtx {
  readonly state: WorkbenchState;
  readonly docs: DocumentSessionService;
  readonly chrome: ChromeService;

  EDIT_LIMIT: import('./view-modules').ViewModules['EDIT_LIMIT'];
  ensurePanels: typeof import('./view-modules').ensurePanels;
  isWordOoxmlPath: (p: string) => boolean;
  modeLock: ReturnType<typeof import('./view-router').createMountView>['modeLock'];
  mountEpoch: ReturnType<typeof import('./view-router').createMountView>['mountEpoch'];
  redoDepth: import('./view-modules').ViewModules['redoDepth'];
  /** 当前活动视图是否是等宽文本（源码 / 流式查看面）：只有这类视图才有列标尺与列标线可切。 */
  hasRulerTarget: () => boolean;
  /** 同标签同形态原地重挂（先拆后挂）：避免旧视图残留在视图区里叠加 */
  remountView: (tab: TabState, mode: ViewMode) => void;
  workbookState?: (path: string) => { formulas: boolean };
  undoDepth: import('./view-modules').ViewModules['undoDepth'];
}
// ---- ctx 类型结束 ----
/** 改写文档或写原文件的动作：可用性读活动视图的编辑提供者。 */
const MODIFYING_ACTION = /^(?:edit\.(?:undo|redo|cut|paste|format|column|lineBatch|normalize|nlSave|encSave)|find\.replace|tbmd\.(?:headings|bold|italic|strike|inlineCode|codeBlock|link|table)|file\.save$)/;
/** 只对渲染形态（渲染预览 / 即时渲染）开放的入口：体量闸按 4 MiB 的渲染上限判，而不是 10 MiB 的编辑上限。 */
const RENDERED_MODE_ACTION = /^(?:view\.md(?:Wysiwyg|Preview)|tbmd\.(?:preview|ir))$/;

export function createActionTools(ctx: ActionRegistryCtx) {
  const reg = new ActionRegistry();
  const registerAction = reg.add.bind(reg);
  // 所有可改文档/写原文件的动作共享权限判定，菜单、工具栏、命令面板和快捷键同源。
  reg.add = def => {
    if (def.id === 'file.saveAs' || def.id === 'tbcsv.delim') {
      const enabled = def.enabled;
      def.enabled = () => enabled?.() !== false && !['Docx', 'Pptx', 'Xlsx', 'Pdf'].includes(ctx.state.activeTab()?.language ?? '');
    }
    if (MODIFYING_ACTION.test(def.id)) {
      const enabled = def.enabled;
      def.enabled = () => {
        if (enabled?.() === false || ctx.state.settings.readOnlyMode) return false;
        const tab = ctx.state.activeTab();
        if (!tab) return true;
        return !ctx.state.tabLock.has(tab.path) && tab.oversizedDraft !== true
          && !['Docx', 'Pptx', 'Xlsx', 'Pdf'].includes(tab.language ?? '')
          && (def.id === 'file.save' || ctx.state.modeOf(tab) !== 'md');
      };
    }
    const availability = def.availability;
    def.availability = () => {
      const own = availability?.();
      if (own?.enabled === false) return own;
      const tab = ctx.state.activeTab();
      if (tab && ctx.modeLock.get(tab.path) && /^(?:edit\.|find\.|tbmd\.|file\.save(?:As)?$)/.test(def.id)) {
        return { enabled: false, reasonKey: 'action.busy' };
      }
      if (def.id === 'file.save' && tab?.route === 'text' && !tab.path.startsWith('draft://')) {
        const access = ctx.state.modeAccessOf(tab);
        if (!access.canWriteBack) return { enabled: false, reasonKey: access.editReasonKey ?? 'action.readOnly' };
      }
      if (def.enabled?.() !== false) return own ?? { enabled: true };
      let reasonKey = !tab ? 'action.noDocument'
        : ctx.modeLock.get(tab.path) ? 'action.busy'
        : ctx.state.settings.readOnlyMode || ctx.state.tabLock.has(tab.path) ? 'action.readOnly'
        : (ctx.docs.store.sizes.get(tab.path) ?? 0) > (RENDERED_MODE_ACTION.test(def.id) ? WYSIWYG_LIMIT : ctx.EDIT_LIMIT) ? 'action.tooLarge'
        : 'action.unsupported';
      // 动作与状态读同一份活动描述——活动视图声明不可编辑时，改写类动作用视图给出的原因；
      // 活动标签的视图还在挂载时说明「尚未就绪」，而不是笼统的「不支持」。
      const edit = ctx.state.activity.current?.providers.edit;
      if (edit && !edit.canEdit && MODIFYING_ACTION.test(def.id)) reasonKey = edit.reasonKey ?? 'action.readOnly';
      else if (reasonKey === 'action.unsupported' && ctx.state.activity.pending) reasonKey = 'action.notReady';
      return { enabled: false, reasonKey };
    };
    registerAction(def);
  };
  // ---- 菜单内联分组：同类开关/步进并成一行，避免逐项平铺 ----
  reg.defineInlineGroup({
    label: 'menu.groupTheme',
    actions: ['view.theme'],
    shorts: { 'view.theme': 'tb.themePick' },
  });
  reg.defineInlineGroup({
    label: 'menu.groupFontSize',
    actions: ['view.zoomOut', 'view.zoomReset', 'view.zoomIn'],
    // 中间的按钮直接显示当前字号（出厂为 12）：既是读数也是「点一下回到出厂字号」的入口
    shorts: { 'view.zoomReset': () => String(ctx.state.settings.fontSize ?? 12) },
    disabled: { 'view.zoomReset': () => (ctx.state.settings.fontSize ?? 12) === 12 },
  });
  reg.defineInlineGroup({
    label: 'menu.groupFont',
    actions: ['tools.importFont', 'tools.fontReset'],
  });
  reg.defineInlineGroup({
    label: 'menu.groupMdMode',
    actions: ['view.mdSource', 'view.mdPreview', 'view.mdWysiwyg'],
  });
  // ---- 活动描述是唯一的能力来源----
  // 编辑控制读活动描述的 edit 提供者；视图专属动作读中段清单（清单即该视图支持的动作集）；
  // 查找、大纲、书签、跳行等阅读导航读 reader-navigation 的结构适配；执行一律落在活动实例上。
  // 不再维护 currentViewKind / BY_KIND 分派，也不再在入口用 instanceof 认具体视图类。
  const active = () => ctx.state.activity?.current ?? null;
  const activeInstance = <T extends object = object>(): T | null => (active()?.instance as T | null) ?? null;
  /** 结构能力：活动实例是否实现了某个入口（替代各入口的 instanceof 判定）。 */
  const hasMethod = (name: string): boolean => {
    const inst = activeInstance<Record<string, unknown>>();
    return !!inst && typeof inst[name] === 'function';
  };
  /** 结构调用：把动作执行落在活动实例的入口上；没有入口时不动作。 */
  const callMethod = (name: string, ...args: unknown[]): unknown => {
    const inst = activeInstance<Record<string, unknown>>();
    const fn = inst?.[name];
    return typeof fn === 'function' ? (fn as (...a: unknown[]) => unknown).apply(inst, args) : undefined;
  };
  /** 改写类动作的总闸：活动描述的编辑提供者（含标签锁与全局只读的实时判决）。 */
  const editEnabled = (): boolean => active()?.providers.edit?.canEdit === true;
  /** 「这个视图有可编辑面」——只看视图形态，不看此刻是否被锁。
   *  解除标签锁 / 回到源码这类动作必须用它：被锁住时 canEdit 为假，用 canEdit 判决会让「解锁」自己被禁用。 */
  const editCapable = (): boolean => !!active()?.providers.edit;
  const isEditActive = () => editEnabled() && ctx.state.activeTab() != null;
  /** 文本-代码标签形态（伪标签含 compare://；CSV/对比源码态也走此形态）。 */
  const isTextActive = () => ctx.state.activeTab()?.route === 'text';
  const activeReader = () => readerNavigationOf(activeInstance());
  const isFindActive = () => activeReader() !== null;
  /** 上下文动作：活动描述的中段列出了它才可用；挂载中说明「忙」，没有标签说明「请先打开文件」。 */
  const contextAvailability = (id: string): ProviderState | { enabled: false; reasonKey: string } => {
    const tab = ctx.state.activeTab();
    if (!tab) return { enabled: false, reasonKey: 'action.noDocument' };
    const contract = active();
    if (!contract) return { enabled: false, reasonKey: ctx.state.activity.pending ? 'action.busy' : 'action.unsupported' };
    return contextState(contract, id);
  };

  reg.add({ id: 'view.outline', label: 'act.outline', group: 'view', run: () => ctx.chrome.sidebarCtl.show(ctx.chrome.sidebarCtl.isOutlineShown() ? 'files' : 'outline') });
  /** 比较视图在场且有差异（差异步进键位放行判决 无差异即禁用） */
  const hasDiffs = () => !!ctx.state.cmpView && ctx.state.cmpView.diffCount() > 0;
  const isMdActive = () => {
    const t = ctx.state.activeTab();
    return !!t && t.route === 'text' && t.language === 'Markdown' && !t.path.startsWith('compare://');
  };
  const mdMode = (m: ViewMode): void => {
    const t = ctx.state.activeTab();
    if (!t) return;
    // 显式进入可编辑形态（即时渲染或源码）时只解除本标签的会话锁；全局只读与磁盘只读保护不变
    if (m !== 'md' && ctx.state.settings.readOnlyMode !== true) applyTabLock(false);
    ctx.state.setMode(t, m);
  };

  const applyTabLock = (locked: boolean) => {
    const t = ctx.state.activeTab();
    if (!t) return;
    if (locked) ctx.state.tabLock.add(t.path);
    else ctx.state.tabLock.delete(t.path);
    callMethod('setReadOnly', locked);
    ctx.state.currentMarkdown?.setReadOnly(locked);
    ctx.chrome.sbLayoutKey = '\u0000readonly'; ctx.chrome.renderStatus();
    ctx.chrome.refreshViewCommands();
  };
  return { reg, registerAction, active, activeInstance, hasMethod, callMethod, editEnabled, editCapable, isEditActive, isTextActive, activeReader, isFindActive, contextAvailability, hasDiffs, isMdActive, mdMode, applyTabLock };
}

export function createActionRegistry(ctx: ActionRegistryCtx) {
  const tools = createActionTools(ctx);
  const files = registerFileEditActions(ctx, tools);
  const external = createExternalChangeController(ctx, tools, files);
  const appearance = registerViewAppearanceActions(ctx, tools, files);
  const toolbar = registerToolbarActions(ctx, tools, external, appearance);
  return { ...tools, ...files, ...external, ...appearance, ...toolbar };
}
