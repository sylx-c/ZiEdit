import { fontRead, type TabState } from '../../common/ipc';
import { NAV_SHORTCUTS } from '../../common/compare-shortcuts';
import { flash, overlayDialog, type ActionAvailability } from '../chrome';
import { errorText, t as $t, tf as $tf } from '../../common/i18n';
import { clampFontSize } from '../../common/fontSize';
import { dirOf, isRealFilePath } from '../../common/paths';
import { applyViewFontSize } from '../view-capabilities';
import type { ActionRegistryCtx } from '../action-registry';
import type { createActionTools } from '../action-registry';
import type { registerFileEditActions } from '../actions/file-edit-actions';

export function registerViewAppearanceActions(ctx: ActionRegistryCtx, tools: ReturnType<typeof createActionTools>, files: ReturnType<typeof registerFileEditActions>) {
  const { reg, active, activeInstance, hasMethod, callMethod, editCapable, editEnabled, isEditActive, isTextActive, hasDiffs, isMdActive, mdMode, applyTabLock } = tools;
  const { loadDialogPlugin } = files;
  // ---- 字号缩放（10–18，Ctrl+滚轮 / Ctrl+=/-/0，两态一致，持久化） ----
  // 字号控件组（步进式）：工具栏数字输入 + ± 步进，与 Ctrl+滚轮/菜单三入口同源
  const fsInputEl: HTMLInputElement | null = null;
  function syncFsWidget(): void {
    if (fsInputEl && fsInputEl.value !== String(ctx.state.settings.fontSize ?? 12)) fsInputEl.value = String(ctx.state.settings.fontSize ?? 12);
  }

  /** Markdown 正文字号跟随：统一 PM 面的 --md-fs-pm 由用户字号派生
   *  （12=15px 出厂基准，线性缩放），渲染预览与即时渲染共用（pm/styles.css 只认这一个变量）。 */
  function syncMdFontSize(): void {
    const fs = ctx.state.settings.fontSize ?? 12;
    document.documentElement.style.setProperty('--md-fs-pm', `${(15 * fs) / 12}px`);
  }

  /** 字号的唯一写入口（与设置项同一入口）：先持久化偏好，再派发到活动描述的当前实例。
   *  阅读面与幻灯片按自己的基准字号映射（默认偏好 12 保持 16px 出厂观感），其余面直接用偏好值；
   *  视图是否有字号能力由活动描述的 zoom 提供者判定，派发只认结构 setFontSize。 */
  function applyFontSize(n: number): void {
    const v = clampFontSize(n);
    syncFsWidget();
    if (v === ctx.state.settings.fontSize) return;
    ctx.state.settings = { ...ctx.state.settings, fontSize: v };
    void ctx.state.saveSettings(ctx.state.settings);
    syncFsWidget();
    applyViewFontSize(activeInstance(), v);
    syncMdFontSize();
    ctx.chrome.updateMarkers(); // 列标尺 / 列标线随字符宽联动
  }
  /** 活动视图挂载 / 切换后按已保存偏好补齐字号：出厂 12 不派发（不改默认外观），其余按基准映射补齐。 */
  function syncViewFontSize(): void {
    const pref = ctx.state.settings.fontSize ?? 12;
    if (pref !== 12) applyViewFontSize(activeInstance(), pref);
  }

  // 字体族：捆绑 JetBrains Mono（出厂）/ 本地导入（FontFace 会话注册，启动按路径重注册）
  const LOCAL_FONT_FAMILY = 'ZiEdit Local';
  async function registerLocalFont(path: string): Promise<boolean> {
    try {
      const b64 = await fontRead(path);
      const bin = Uint8Array.from(atob(b64), c => c.charCodeAt(0));
      const face = new FontFace(LOCAL_FONT_FAMILY, bin.buffer as ArrayBuffer);
      await face.load();
      document.fonts.add(face);
      return true;
    } catch (err) {
      flash($tf('font.loadFail', errorText(err)));
      return false;
    }
  }

  function applyEditorFontOverride(): void {
    const head = ctx.state.settings.editorFont === 'local' ? `'${LOCAL_FONT_FAMILY}',` : '';
    document.documentElement.style.setProperty(
      '--mono',
      `${head}'JetBrains Mono','Cascadia Code','SF Mono',ui-monospace,Menlo,Consolas,monospace`
    );
  }

  /** 当前行高亮色（编辑态 CM 活动行底色 --line-hl 令牌覆盖；空值回退主题默认）。 */
  function applyLineHlOverride(): void {
    if (ctx.state.settings.lineHl) document.documentElement.style.setProperty('--line-hl', ctx.state.settings.lineHl);
    else document.documentElement.style.removeProperty('--line-hl');
  }

  async function importLocalFont(): Promise<void> {
    const { open: openDialog } = await loadDialogPlugin();
    const p = (await openDialog({
      multiple: false,
      filters: [{ name: 'Font', extensions: ['ttf', 'otf', 'woff', 'woff2'] }],
    })) as string | null;
    if (!p) return;
    if (await registerLocalFont(p)) {
      ctx.state.settings = { ...ctx.state.settings, editorFont: 'local', localFontPath: p };
      void ctx.state.saveSettings(ctx.state.settings);
      applyEditorFontOverride();
      ctx.chrome.updateMarkers(); // 字体族变了：列标尺 / 列标线随字符宽重建
      flash($t('font.imported'));
    }
  }
  /** 字号动作的可用性读活动描述的 zoom 提供者：支持字号的面才点亮（图片 / PDF 等无字号能力即禁用）；
   *  重置字号（Ctrl/Cmd+0）全视图统一放行，避免任意视图下被段落快捷键吞掉或无响应。 */
  const zoomReady = (): boolean => active()?.providers.zoom !== undefined;
  reg.add({ id: 'view.zoomIn', label: 'act.zoomIn', short: 'tb.zoomIn', shortcut: 'Ctrl+=', group: 'view', enabled: zoomReady, run: () => applyFontSize((ctx.state.settings.fontSize ?? 12) + 1) });
  reg.add({ id: 'view.zoomOut', label: 'act.zoomOut', short: 'tb.zoomOut', shortcut: 'Ctrl+-', group: 'view', enabled: zoomReady, run: () => applyFontSize((ctx.state.settings.fontSize ?? 12) - 1) });
  reg.add({ id: 'view.zoomReset', label: 'act.zoomReset', short: 'tb.zoomReset', shortcut: 'Ctrl+0', group: 'view', enabled: () => true, run: () => applyFontSize(12) });
  reg.add({ id: 'view.font', label: 'act.font', group: 'view', icon: 'font', tint: 'slate', enabled: zoomReady, run: () => ctx.chrome.openFontPopover() });
  // 比较视图差异步进（键位与视图内 ◀/▶ 提示同源 NAV_SHORTCUTS）。
  // 与文本视图点击历史（view.ts 内 Alt+←/→ 局部绑定）互斥：两视图不共存，且文本视图
  // 命中时已 preventDefault（ActionRegistry 对已消费事件短路）。
  reg.add({ id: 'view.prevDiff', label: 'cmp.navPrev', shortcut: NAV_SHORTCUTS.prev, group: 'view', enabled: hasDiffs, run: () => ctx.state.cmpView?.stepDiff(-1) });
  reg.add({ id: 'view.nextDiff', label: 'cmp.navNext', shortcut: NAV_SHORTCUTS.next, group: 'view', enabled: hasDiffs, run: () => ctx.state.cmpView?.stepDiff(1) });
  let dockedSearch: ReturnType<typeof import('../panels')['createSearchResultsPanel']> | null = null;
  reg.add({
    id: 'find.findInFiles', label: 'act.findInFiles', shortcut: 'Ctrl+Shift+F', group: 'find',
    run: () => {
      const tab = ctx.state.activeTab();
      const root = tab && isRealFilePath(tab.path) ? dirOf(tab.path) : (ctx.state.localRoot ?? ctx.state.homeDirCached);
      void ctx.ensurePanels().then((m) => {
        if (!dockedSearch) {
          dockedSearch = m.createSearchResultsPanel({
            root,
            getSources: (scope) => {
              const active = ctx.state.activeTab();
              const tabs = ctx.state.store.tabs
                .filter(t => t.route === 'text')
                .map(t => {
                  const dirty = ctx.docs.store.isDirty(t.path);
                  const buf = ctx.docs.store.buffers.get(t.path);
                  const rich = ctx.docs.store.getMarkdownContent(t.path);
                  const content = rich?.kind === 'rich'
                    ? rich.kernel.getMarkdown()
                    : buf?.state.sliceDoc() ?? ctx.docs.store.drafts.get(t.path) ?? ctx.docs.store.recovery.get(t.path)?.content;
                  const base = ctx.docs.diskBaseline(t.path);
                  return { path: t.path, dirty, content, len: base?.len, modifiedMs: base?.modifiedMs };
                });
              return m.buildSearchSources(scope, tabs, active?.path);
            },
            onOpen: (p, l) => void ctx.docs.openPath(p, l),
          });
        } else {
          dockedSearch.restore();
        }
        const panel = dockedSearch;
        document.body.appendChild(overlayDialog($t('fif.title'), panel, () => panel.hide()));
      }).catch(err => flash($tf('err.openFail', errorText(err))));
    },
  });
  reg.add({
    // Word OOXML 文本投影 ↔ 富预览互切（富预览为 docx 默认形态）
    id: 'view.richDocx', label: 'act.richDocx', group: 'view', icon: 'text', tint: 'blue',
    checked: () => ctx.state.activeTab()?.route === 'rich',
    enabled: () => {
      const t = ctx.state.activeTab();
      return !!t && isRealFilePath(t.path) && ctx.isWordOoxmlPath(t.path);
    },
    run: () => {
      const t = ctx.state.activeTab();
      if (t && ctx.isWordOoxmlPath(t.path)) ctx.state.store.setRoute(t.path, 'rich', { lock: true });
    },
  });
  reg.add({
    id: 'view.slides', label: 'act.slides', group: 'view', icon: 'text', tint: 'blue',
    checked: () => ctx.state.activeTab()?.route === 'slides',
    enabled: () => {
      const t = ctx.state.activeTab();
      return !!t && isRealFilePath(t.path) && t.language === 'Pptx' && t.route !== 'slides';
    },
    run: () => {
      const t = ctx.state.activeTab();
      if (t && t.language === 'Pptx') ctx.state.store.setRoute(t.path, 'slides', { lock: true });
    },
  });
  reg.add({
    id: 'view.pptxText', label: 'act.pptxText', group: 'view', icon: 'text', tint: 'blue',
    checked: () => ctx.state.activeTab()?.route === 'text' && ctx.state.activeTab()?.language === 'Pptx',
    enabled: () => {
      const t = ctx.state.activeTab();
      return !!t && isRealFilePath(t.path) && t.language === 'Pptx' && t.route === 'slides';
    },
    run: () => {
      const t = ctx.state.activeTab();
      if (t && t.language === 'Pptx' && t.route === 'slides') ctx.state.store.setRoute(t.path, 'text', { lock: true });
    },
  });
  reg.add({
    id: 'view.text', label: 'act.textView', short: 'tb.text', group: 'view', icon: 'text', tint: 'blue', checked: isTextActive,
    enabled: () => {
      const t = ctx.state.activeTab();
      return !!t && isRealFilePath(t.path);
    },
    run: () => {
      const t = ctx.state.activeTab();
      if (t && isRealFilePath(t.path)) ctx.state.store.setRoute(t.path, 'text', { lock: true });
    },
  });
  /** 「可编辑面」的判定（供 enabled 与非 Markdown 的选中态使用）：读活动描述的编辑提供者；
   *  渲染预览（mode 'md'）由提供者声明只读，不由这里改写。 */
  const editableSurface = (): boolean => editCapable();
  /** 编辑|只读 段语义：分段控件 = 文件当前形态的可编辑性，点哪边切到哪边形态。
   *  Markdown：源码/即时渲染 =「编辑」亮；渲染预览 =「只读」亮——点「编辑」切源码，
   *  点「只读」切渲染预览（超 4MiB 无预览则回退会话级编辑锁）。渲染预览是严格只读的 PM 面
   *，不是用户可编辑面，不得点亮「编辑」。
   *  非 Markdown：可编辑面 =「编辑」；流式查看/表格/图片等 =「只读」，点「只读」=会话级锁（按路径独立）。 */
  const isMdFile = (t: TabState): boolean =>
    t.route === 'text' && t.language === 'Markdown' && !t.path.startsWith('compare://');
  const editLit = (t: TabState): boolean => {
    if (ctx.state.settings.readOnlyMode || ctx.state.tabLock.has(t.path) || t.oversizedDraft === true) return false;
    // Markdown：源码与即时渲染是可编辑形态；渲染预览与流式查看（>10 MiB）不是
    return isMdFile(t) ? (ctx.state.modeOf(t) === 'edit' || ctx.state.modeOf(t) === 'wysiwyg') : editEnabled();
  };
  /** 全局只读开启时，解除标签锁与进入可编辑即时渲染的入口一并禁用，并说明是全局锁。 */
  const globalReadOnly = (): ActionAvailability =>
    (ctx.state.settings.readOnlyMode === true ? { enabled: false, reasonKey: 'action.globalReadOnly' } : { enabled: true });
  reg.add({ id: 'view.tabEdit', label: 'tb.tabEdit', short: 'tb.tabEdit', group: 'view',
    checked: () => { const t = ctx.state.activeTab(); return !!t && editLit(t); },
    availability: globalReadOnly,
    enabled: () => {
      const t = ctx.state.activeTab();
      if (!t || t.oversizedDraft || (t.route === 'text' && !ctx.state.modeAccessOf(t).sourceAvailable)) return false;
      // Markdown：渲染预览与即时渲染都能一键回源码（>10 MiB 已在流式查看面，置灰并说明体量）；其余视图只在有可编辑面时可用
      return isMdFile(t) || editableSurface();
    },
    run: () => {
      const t = ctx.state.activeTab();
      if (!t) return;
      // Markdown：点「编辑」= 解除本标签锁并回到源码视图（从渲染预览或即时渲染都一样）
      if (isMdFile(t)) { applyTabLock(false); if (ctx.state.modeOf(t) !== 'edit') ctx.state.setMode(t, 'edit'); return; }
      applyTabLock(false);
    } });
  reg.add({ id: 'view.tabLock', label: 'tb.readOnly', short: 'tb.readOnly', group: 'view',
    availability: globalReadOnly,
    checked: () => { const t = ctx.state.activeTab(); return !!t && !editLit(t); }, enabled: () => !!ctx.state.activeTab(), run: () => {
      const t = ctx.state.activeTab();
      if (!t) return;
      // Markdown 有预览资格时「只读」= 切渲染预览（与「编辑」=切源码对称：形态即状态）
      if (isMdFile(t) && ctx.state.wysiwygEligible(t)) {
        if (ctx.state.modeOf(t) !== 'md') ctx.state.setMode(t, 'md');
        return;
      }
      applyTabLock(true); // 非 Markdown / 超限无预览：(4 MiB, 10 MiB] 留在源码并上标签锁；>10 MiB 保持流式只读
    } });
  reg.add({
    id: 'view.readOnly', label: 'set.readOnlyMode', short: 'tb.readOnly', group: 'view',
    checked: () => ctx.state.settings.readOnlyMode === true,
    enabled: () => !!ctx.state.activeTab(),
    run: () => {
      const readOnlyMode = !ctx.state.settings.readOnlyMode;
      const locked = readOnlyMode || ctx.state.tabLock.has(ctx.state.activeTab()?.path ?? '');
      ctx.state.settings = { ...ctx.state.settings, readOnlyMode };
      callMethod('setReadOnly', locked);
      ctx.state.currentMarkdown?.setReadOnly(locked);
      void ctx.state.saveSettings(ctx.state.settings);
      ctx.chrome.sbLayoutKey = '\u0000readonly'; ctx.chrome.renderStatus();
      ctx.chrome.refreshViewCommands();
    },
  });
  // Markdown 三形态（源码即编辑面 / 渲染预览 / 即时渲染，后两者共用同一 PM 内核；
  // 视图菜单收敛为「Markdown ▸」子菜单，PM 两形态共用 4 MiB 准入闸——与右键/状态栏同一闸）
  // 源码项与另两项同受体量闸（>10 MiB 留在流式查看面，置灰并说明体量）；即时渲染受全局只读约束
  const sourceAvailable = (): boolean => {
    const t = ctx.state.activeTab();
    return !!t && (t.path.startsWith('draft://') || (ctx.docs.store.sizes.get(t.path) ?? 0) <= ctx.EDIT_LIMIT);
  };
  const canRenderMarkdown = () => {
    const tab = ctx.state.activeTab();
    return !!tab && ctx.state.wysiwygEligible(tab);
  };
  reg.add({ id: 'view.mdSource', label: 'act.mdSource', short: 'tb.mdSource', group: 'view', icon: 'mdSource', checked: () => isMdActive() && ctx.state.activeMode() === 'edit', enabled: () => isMdActive() && sourceAvailable(), run: () => mdMode('edit') });
  reg.add({ id: 'view.mdPreview', label: 'act.mdPreview', short: 'tb.mdPreview', group: 'view', checked: () => isMdActive() && ctx.state.activeMode() === 'md', enabled: () => isMdActive() && canRenderMarkdown(), run: () => mdMode('md') });
  reg.add({
    id: 'view.mdWysiwyg', label: 'act.mdWysiwyg', short: 'tb.mdWysiwyg', group: 'view', icon: 'mdWysiwyg',
    availability: globalReadOnly,
    checked: () => isMdActive() && ctx.state.activeMode() === 'wysiwyg',
    enabled: () => isMdActive() && canRenderMarkdown(),
    run: () => mdMode('wysiwyg'),
  });
  // 源码 ⇄ 即时渲染互切（应用内帮助记载的快捷键，此前只有文字没有动作）：只在 Markdown 上可用，
  // 全局只读开启时不动作；从只读锁定的源码切到即时渲染即解除该标签的锁（否则进去也无法编辑）。
  const mdToggleSource = (tab: TabState): boolean => tab.path.startsWith('draft://') || (ctx.docs.store.sizes.get(tab.path) ?? 0) <= ctx.EDIT_LIMIT;
  reg.add({
    // 动作 id 不用 view.md* 前缀：那个前缀在契约里专指「三种形态」选项（命令面板与模式菜单只有三项）。
    id: 'view.toggleInstant', label: 'act.mdToggle', shortcut: 'Ctrl+/', group: 'view',
    availability: globalReadOnly,
    enabled: () => {
      const tab = ctx.state.activeTab();
      if (!isMdActive() || !tab) return false;
      return ctx.state.modeOf(tab) === 'edit' ? !!ctx.state.wysiwygEligible(tab) : mdToggleSource(tab);
    },
    run: () => {
      const tab = ctx.state.activeTab();
      if (!tab) return;
      if (ctx.state.modeOf(tab) === 'wysiwyg') { mdMode('edit'); return; }
      // 源码 → 即时渲染；只读的渲染预览 → 即时渲染（离开只读态，带上最新缓冲与阅读锚点）
      ctx.state.tabLock.delete(tab.path);
      mdMode('wysiwyg');
    },
  });
  reg.add({
    id: 'view.toggleTree', label: 'act.toggleTree', shortcut: 'Ctrl+Shift+B', group: 'view',
    checked: () => ctx.chrome.sidebarVisible,
    run: () => {
      ctx.chrome.sidebarVisible = !ctx.chrome.sidebarVisible;
      ctx.chrome.sidebarEl.style.display = ctx.chrome.sidebarVisible ? '' : 'none';
      const sbResize = document.getElementById('sbResize');
      if (sbResize) sbResize.style.display = ctx.chrome.sidebarVisible ? '' : 'none';
    },
  });
  reg.add({
    id: 'view.lineNumbers', label: 'act.lineNumbers', group: 'view', icon: 'goto',
    checked: () => ctx.state.settings.showLineNumbers !== false,
    enabled: () => isTextActive() && hasMethod('setLineNumbersVisible'),
    run: () => {
      ctx.state.settings = { ...ctx.state.settings, showLineNumbers: ctx.state.settings.showLineNumbers === false };
      void ctx.state.saveSettings(ctx.state.settings);
      callMethod('setLineNumbersVisible', ctx.state.settings.showLineNumbers !== false);
      ctx.chrome.updateMarkers();
    },
  });
  reg.add({
    id: 'view.invisible', label: 'act.invisible', group: 'view', icon: 'invisible',
    checked: () => ctx.state.settings.showInvisible === true,
    enabled: () => isTextActive() && hasMethod('setInvisibleVisible'),
    run: () => {
      ctx.state.settings = { ...ctx.state.settings, showInvisible: ctx.state.settings.showInvisible !== true };
      void ctx.state.saveSettings(ctx.state.settings);
      callMethod('setInvisibleVisible', ctx.state.settings.showInvisible === true);
    },
  });
  // 自动换行：编辑态软换行，按标签记忆（随会话持久化）；查看态维持横向滚动模型
  // 位于工具栏左组（格式化之后），随 tinted 序列
  reg.add({
    id: 'view.wrap', label: 'act.wrap', shortcut: 'Alt+Z', group: 'view', icon: 'wrap', tint: 'teal',
    checked: () => {
      const t = ctx.state.activeTab();
      return !!t && ctx.state.wrapMap.get(t.path) === true;
    },
    // 软换行只在源码编辑面可切（即时渲染恒换行、预览/流式查看无此能力）——按结构入口判定
    enabled: () => isEditActive() && hasMethod('setWrap'),
    run: () => ctx.chrome.withEdit((v) => {
      const t = ctx.state.activeTab();
      if (!t) return;
      const next = !v.wrap;
      ctx.state.wrapMap.set(t.path, next);
      ctx.state.store.setWrap(t.path, next);
      v.setWrap(next);
      // 动作本身不会触发 render()，切换后立即同步工具栏的 checked 状态。
      ctx.chrome.refreshViewCommands();
    }),
  });
  return { fsInputEl, syncFsWidget, syncMdFontSize, applyFontSize, syncViewFontSize, LOCAL_FONT_FAMILY, registerLocalFont, applyEditorFontOverride, applyLineHlOverride, importLocalFont, editableSurface, isMdFile, editLit, globalReadOnly };
}
