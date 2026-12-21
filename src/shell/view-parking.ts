import { isStreamView, isSourceView, viewPath } from './view-capabilities';
import type { ViewMode } from '../common/mode';
import { csvClose, type CsvRecordPatch, type TabState } from '../common/ipc';
import { yieldToBrowser } from '../common/yield';
import { ViewHostRegistry } from './view-lifecycle';
import type { WorkbenchViewContract } from './view-capabilities';
import type { CsvView as CsvViewT } from '../csv-view/table';
import type { MountState, ParkedView, StagedSwap } from './view-router';
export function createViewParking(runtime: MountState, mountView: (tab: TabState, mode: ViewMode, seq?: number, stage?: StagedSwap | null) => Promise<void>) {
  const { ctx, mountEpoch, switchAnchor, pendingJumps, runLineJump, sourceActivity, openRenderActivity, csvActivity } = runtime;
  /** 在途的延后交换：被更新的意图取代时撤销（宿主移除、代次推进），不让迟到的续体覆盖用户最后的形态选择。 */
  let activeStaged: StagedSwap | null = null;
  const cancelStaged = (): void => { activeStaged?.cancel(); activeStaged = null; };
  /** 清空视图区但保留暂存宿主（以及延后交换里尚未提交的新视图宿主） */
  const clearViewarea = (staged?: ReadonlySet<HTMLElement>): void => {
    const keep = new Set<Element>(ctx.chrome.parkedViews.hosts());
    if (staged) for (const host of staged) keep.add(host);
    for (const child of [...ctx.chrome.viewarea.children]) if (!keep.has(child)) child.remove();
  };
  // 大正文换挂的拆除按批让出（v50 共享队列 + 世代复核）：预览整棵水合 DOM（dense-2m 数千
  // 公式/代码块）单次 detach 走完整子树可达 ≥100ms（clearViewarea 占挂载长任务主体，
  // destroyView 本身仅 ≈3ms）。先按 ≤8ms 预算分批清空内容根（.md-col），片间让出，再摘空壳；
  // 非预览面分批清子节点。与同步 clearViewarea 同口径保留暂存宿主；世代失效即弃（新链会续清）。
  const clearViewareaChunked = async (isCurrent: () => boolean): Promise<void> => {
    const keep = new Set<Element>(ctx.chrome.parkedViews.hosts());
    for (const child of [...ctx.chrome.viewarea.children]) {
      if (keep.has(child)) continue;
      const content = child.querySelector('.md-col') ?? child;
      while (content.firstElementChild) {
        const deadline = performance.now() + 8;
        do { content.firstElementChild.remove(); } while (content.firstElementChild && performance.now() < deadline);
        if (content.firstElementChild) { await yieldToBrowser(); if (!isCurrent()) return; }
      }
      child.remove();
      if (!isCurrent()) return;
    }
  };
  const PARK_MAX_CHARS = 2 * 1024 * 1024;
  /** 暂存期间若变化就必须重挂的视图构造参数（与 mountView 的 edit/wysiwyg 分支 opts 同源）。
   *  列模式是随设置持久化的全局开关：暂存期间被别的标签改过，切回时按新值重挂 */
  const parkSignature = (tab: TabState): string => JSON.stringify([tab.language, ctx.state.settings.fontSize ?? 12, ctx.state.settings.readOnlyMode === true,
    ctx.state.tabLock.has(tab.path), ctx.state.wrapMap.get(tab.path) === true, ctx.state.settings.showLineNumbers !== false, ctx.state.settings.selectionHl !== false,
    ctx.state.settings.showInvisible === true, ctx.state.settings.columnMode === true, ctx.state.settings.showMinimap !== false, ctx.state.hlOverride.get(tab.path) ?? null, ctx.docs.store.encoding.get(tab.path) ?? null]);
  // ── 切标签保留视图 ──
  // 源码编辑面与即时渲染面切到别的标签时隐藏不销毁，切回直接复用：无空白帧、不重新读盘/解析/渲染公式，
  // 位置与横向滚动精确还原。只跨标签保留——同文件换形态照旧重挂（两个活视图持同一文档会各自编辑而分叉）。
  // 复用前逐项核对：缓冲仍是暂存时那份、脏标未被后台保存改动、无待恢复快照、影响视图的设置未变；任一不符即销毁重挂。
  /** 由 mountView 为可暂存视图创建的独立宿主（视图 DOM 全在其内，隐藏/显示整块切换） */
  const viewHosts = new ViewHostRegistry();
  /** CSV 表格视图的包装层（挂载点局部变量，暂存时要整块摘下） */
  const csvHosts = new WeakMap<object, HTMLElement>();
  /** 暂存脏 CSV 表格视图以保留选区与滚动。已确认内容由文档会话持有。
   *  暂存经活动登记表 park 让出壳层、恢复经 reactivate 换新代次，关闭 / 淘汰由登记表唯一释放一次。 */
  interface ParkedCsv {
    view: CsvViewT; host: HTMLElement; path: string;
    scroll: Array<{ el: HTMLElement; top: number; left: number }>;
    activity: WorkbenchViewContract;
  }
  /** 脏表格最多暂存这么多：再多就淘汰最早的一个（修改不丢，见 csvEvictedEdits）。 */
  const PARKED_CSV_MAX = 4;
  const parkedCsv = new Map<string, ParkedCsv>();
  /** 被淘汰的暂存表格留下的未保存修改（按文件路径保管）：该标签的表格视图重建时恢复。 */
  const csvEvictedEdits = new Map<string, CsvRecordPatch[]>();

  /** 当前视图可暂存则暂存（隐藏宿主），返回是否已暂存。只有源码编辑面可暂存：PM 两形态不驻留（切走即销毁，按文档会话重建） */
  function parkCurrentView(prevKey: string, tab: TabState): boolean {
    const view = ctx.state.currentView;
    const host = view ? viewHosts.get(view) : undefined;
    if (!host || !(isSourceView(view))) return false;
    if (!view.view) return false; // 未就绪（仍在读盘/建编辑器）不暂存
    if (view.view.state.doc.length > PARK_MAX_CHARS) return false; // 大文档不常驻内存，照旧销毁、切回按缓冲重挂
    const p: ParkedView = {
      key: prevKey, path: tab.path, view, host, sig: parkSignature(tab), dirty: ctx.docs.store.dirty.get(tab.path) === true,
      anchor: view.captureScrollAnchor(),
      editStatus: ctx.state.editStatus,
      activity: sourceActivity.get(view),
    };
    // 切标签暂存：右轨由宿主在拆除时释放，源码编辑面不再自行卸载缩略图
    host.hidden = true;
    ctx.state.currentView = null; // destroyView 不再碰它
    const stalePark = ctx.chrome.parkedViews.get(prevKey);
    if (stalePark) ctx.chrome.parkedViews.delete(prevKey);
    ctx.chrome.parkedViews.put(prevKey, p);
    // 暂存即让出壳层：它不再是活动实例，恢复时换新代次
    if (p.activity) ctx.state.activity.park(p.activity);
    return true;
  }
  /** 离开脏的 CSV 表格视图：包装层从视图区摘下、视图实例保留；切回同一标签同一形态时原样放回。 */
  function parkCsvView(prevKey: string, path: string): boolean {
    const table = ctx.state.currentView as CsvViewT | null;
    // 先提交正在编辑的单元格：否则只有这一格的修改时表格还不算脏，不会被暂存
    table?.commitPendingEdit();
    const entry = table ? csvActivity.get(table) : undefined;
    const host = table ? csvHosts.get(table) : undefined;
    if (!table || !host || !entry || (!table.dirty && !table.session?.pendingInput)) return false;
    if (table.session && ctx.state.store.active()?.path !== path
      && (ctx.state.settings.autoSaveTarget ?? 'sidecar') === 'sidecar' && ctx.state.settings.autoSaveSec !== 0) {
      void ctx.docs.snapshotTable(path);
    }
    const scroll = [...host.querySelectorAll<HTMLElement>('*')].filter(el => el.scrollTop > 0 || el.scrollLeft > 0).map(el => ({ el, top: el.scrollTop, left: el.scrollLeft }));
    host.remove();
    ctx.state.currentView = null; // destroyView 不再碰它
    // 脏表格暂存改走活动登记表——park 让出壳层但保留实例与编辑现场，
    // 关闭 / 淘汰由登记表唯一释放一次，不再靠额外的移交标志决定销毁权。
    parkedCsv.set(prevKey, { view: table, host, path, scroll, activity: entry });
    ctx.state.activity.park(entry);
    // 容量上限（与源码暂存同为 4）：超出时淘汰最早暂存的实例。未保存的修改只存在于实例里——
    // 淘汰前先取走保管，切回时恢复到重建的视图，不丢数据。
    while (parkedCsv.size > PARKED_CSV_MAX) evictOldestParkedCsv();
    return true;
  }
  /** 淘汰最早暂存的脏表格：修改取走保管，实例经登记表释放一次，后端的记录偏移表随之释放。 */
  function evictOldestParkedCsv(): void {
    const oldest = parkedCsv.entries().next().value as [string, ParkedCsv] | undefined;
    if (!oldest) return;
    const [key, p] = oldest;
    parkedCsv.delete(key);
    // 新会话本身持有补丁和撤销栈。仅独立视图需要由壳层暂存一份补丁。
    const edits = p.view.session ? [] : p.view.pendingEdits();
    if (edits.length) csvEvictedEdits.set(p.path, edits);
    ctx.state.activity.release(p.activity);
    void csvClose(p.path).catch(err => console.warn('csv_close', String(err)));
  }
  function resumeParkedCsv(key: string): boolean {
    const p = parkedCsv.get(key);
    if (!p) return false;
    const tab = ctx.state.store.tabs.find(t => t.path === p.path);
    if (!tab) return false;
    parkedCsv.delete(key);
    if (p.view.session && p.view.session !== ctx.docs.store.csv.get(p.path)) {
      ctx.state.activity.release(p.activity);
      return false;
    }
    ctx.docs.store.ensure(p.path).surface = 'csv';
    ctx.chrome.viewarea.appendChild(p.host);
    for (const s of p.scroll) { s.el.scrollTop = s.top; s.el.scrollLeft = s.left; }
    // 恢复为当前代次的活动实例（原实例、原描述）：迟到的恢复由登记表释放这一份。
    if (!ctx.state.activity.reactivate(p.activity, mountEpoch.value)) {
      if (ctx.state.currentView === p.view) ctx.state.currentView = null;
      return false;
    }
    ctx.state.currentView = p.view;
    return true;
  }
  function resumeParkedView(tab: TabState, key: string): boolean {
    const p = ctx.chrome.parkedViews.take(key);
    if (!p) return false;
    // 比文档不比状态：隐藏期间视口/解析/装饰类事务（无文档变更）照常产生新状态，文档对象不变
    const doc = p.view.view?.state.doc;
    if (!doc || ctx.docs.store.buffers.get(p.path)?.state.doc !== doc || ctx.docs.store.recovery.has(p.path)
      || (ctx.docs.store.dirty.get(p.path) === true) !== p.dirty || parkSignature(tab) !== p.sig) {
      ctx.chrome.destroyParked(p);
      return false;
    }
    p.host.hidden = false;
    ctx.docs.store.ensure(p.path).surface = 'edit';
    ctx.state.currentView = p.view;
    ctx.state.editStatus = p.editStatus;
    switchAnchor.delete(p.path); // 暂存的编辑面带着自己的位置回来：此前登记、没用上的切换锚不再生效
    if (p.anchor) p.view.restoreScrollAnchor(p.anchor); // 隐藏期间浏览器不保留滚动偏移
    p.view.view.requestMeasure();
    // 恢复为活动实例须持当前代次；迟到的恢复（代次已推进）由登记表释放这一份，交给后续挂载
    if (p.activity && !ctx.state.activity.reactivate(p.activity, mountEpoch.value)) {
      if (ctx.state.currentView === p.view) ctx.state.currentView = null;
      return false;
    }
    ctx.chrome.reconcileRail(); // 切回已暂存的源码编辑面，右轨重新归它
    return true;
  }
  function maybeRenderView(): void {
    const tab = ctx.state.store.active();
    const key = tab ? `${tab.path}#${tab.route}#${ctx.state.modeOf(tab)}` : '';
    if (key === ctx.state.currentViewKey) return; // 同一个标签同一个形态：什么都不用换
    // 换到别的标签：此前登记、还没执行的行定位作废（不在用户切回来时突然跳）
    for (const path of [...pendingJumps.keys()]) if (!tab || path !== tab.path) pendingJumps.delete(path);
    if (!ctx.state.currentViewKey.startsWith('\u0000') && tab && ctx.state.currentMarkdown && tab.path === ctx.state.currentMarkdown.path) {
      const next = ctx.state.modeOf(tab);
      if (next === 'md' || next === 'wysiwyg') {
        // 用户已明确回到 PM 面：在途的延后交换（如切到源码）随即作废——撤销未提交的宿主、推进代次，
        // 迟到的挂载续体不得再拆掉当前面、把预览态留在可编辑源码上
        cancelStaged();
        mountEpoch.next();
        ctx.state.currentMarkdown.setMode(next);
        ctx.state.currentViewKey = key;
        // 原地切形态不重挂，仅静默替换活动描述键，随后仅刷新受可编辑态影响的命令并同步右轨，避免整壳重排
        ctx.state.activity.activate(openRenderActivity(ctx.state.currentMarkdown, key, mountEpoch.value), { quiet: true });
        ctx.chrome.syncMarkdownEditableChrome();
        // 原地切换形态时右轨的占有者不变，但编辑态控件会改变内容高度——补一次同步
        ctx.chrome.syncRail();
        return;
      }
    }
    // 切换免确认；下面保留 Markdown EditorBuffer、脏标并写恢复快照。
    // 离开旧视图无需离开守卫：源码编辑面在下方暂存，PM 面切走即销毁（未保存内容由文档会话承载）。
    // 同文件模式切换：捕获当前锚点行（编辑态取光标行，查看态取可见行）
    const prevKey = ctx.state.currentViewKey;
    const prevPath = viewPath(prevKey);
    // 哨兵换挂（重载 / 切编码 / 崩溃恢复）以磁盘或快照为权威：这个文档寄存的温内核随之作废
    if (prevKey.startsWith('\u0000')) ctx.docs.markdownKernels.discard(tab?.path ?? prevPath);
    // PM 富文本面没有暂存（切走即销毁）：离开时把阅读位置换算成源码行锚（标题桥），
    // 切模式/切回标签/外部刷新重挂时按同一锚还原。
    let proseAnchored = false;
    if (ctx.state.currentMarkdown && ctx.state.currentMarkdown.path === prevPath && !ctx.state.currentViewKey.startsWith('\u0000')
      && ctx.state.store.tabs.some(t => t.path === prevPath)) {
      const line = ctx.state.currentMarkdown.sourceAnchorLine();
      if (line && line >= 1) {
        // 保留小数：源码行锚是「标题行 + 区块内比例」，小数部分就是块内偏移。取整会把它丢掉——
        // 标题滚到贴近视口顶时锚是 33.19，存成 33 切回就落在标题块顶，读者被挪动一个标题上外边距（真机 33px）
        switchAnchor.set(prevPath, Math.max(1, line));
        proseAnchored = true;
      } else switchAnchor.delete(prevPath);
    }
    if (!proseAnchored && tab && prevPath === tab.path && tab.route === 'text') {
      const next = ctx.state.modeOf(tab);
      let anchor: number | undefined;
      if (isSourceView(ctx.state.currentView)) {
        // 源码面切到 PM 两形态：源码面随即停放或销毁，PM 面要按源码行锚（标题桥）落位
        if (next === 'md' || next === 'wysiwyg') anchor = ctx.state.currentView.captureScrollAnchor()?.line ?? ctx.state.editStatus?.line;
      } else {
        anchor = ctx.state.editStatus?.line ?? ctx.state.viewStatus?.visibleLine;
        if (!(anchor && anchor > 0)) switchAnchor.delete(tab.path);
      }
      if (anchor && anchor > 0) switchAnchor.set(tab.path, anchor);
    }
    // 崩溃恢复以所选快照为权威，不能在卸载旧视图时重新缓存/快照旧内容。
    if (!ctx.state.currentViewKey.startsWith('\u0000recovery') && isSourceView(ctx.state.currentView)) {
      const path = ctx.state.currentView.filePath ?? prevPath;
      // 重载换挂（'\u0000reload' 哨兵）意为"丢弃缓冲重读"。若只豁免 Markdown 的
      // editorBuffers 缓存分支，非 Markdown 脏缓冲仍走 saveDirtyIfAny(false) →
      // sidecar 快照把旧内容写回 recoveryPending，重挂时作为 initialDoc 复活——
      // "重载（丢弃修改）"就会实际无效。哨兵期跳过缓冲保留，让重挂走文件重读。
      // '\u0000enc'（切换编码重挂）同语义——旧解码缓冲若在此被捕获回写，
      // 新挂载会优先复用旧缓冲，切编码表面生效实则内容不变，Ctrl+S 即把旧文本按新编码写坏文件。
      if (ctx.state.currentViewKey.startsWith('\u0000reload') || ctx.state.currentViewKey.startsWith('\u0000enc')) {
        ctx.docs.store.recovery.delete(path); // 双保险：清掉换挂前可能残留的恢复挂起
      } else if (ctx.state.currentView.view && !ctx.docs.store.discarded.has(path)
        && (ctx.state.store.tabs.some(t => t.path === path && t.language === 'Markdown')
          || path.startsWith('draft://'))) {
        // Markdown 跨形态：缓冲即权威；草稿（draft://）无磁盘权威，任何形态/语言切换前先保留缓冲，
        // 否则从 Markdown 形态改选其他语言时（此时 tab.language 已变）IR 期间编辑会随重挂丢失
        const dirty = ctx.docs.store.dirty.get(path) === true;
        const scrollTop = ctx.state.currentView.view.scrollDOM.scrollTop;
        const anchor = ctx.state.currentView.captureScrollAnchor();
        const doc = ctx.state.currentView.view.state.doc.toString();
        ctx.docs.store.buffers.set(path, { state: ctx.snapshotEditorBufferState(ctx.state.currentView.view.state), dirty, scrollTop, anchor, markdownNewline: ctx.state.currentView.primaryNewline, markdownMixed: ctx.state.currentView.newlineIsMixed });
        if (path.startsWith('draft://')) {
          ctx.docs.store.drafts.set(path, doc); // 重挂 initialDoc 的依据；EditView onStatus 会在就绪后继续同步
          const dt = ctx.state.store.tabs.find(t => t.path === path);
          if (dt) dt.draftContent = doc;
        }
        // 草稿快照必须带 draft 标志（不能硬编码 false：崩溃恢复会把 draft://N 当真实文件
        // 打开，Windows 以 ERROR_INVALID_NAME（os error 123）拒绝，连报 E1001 与
        // 「原文件无法打开」；且同 key 覆盖会把自动保存写的正确 draft:true 记录也盖掉）
        if (dirty) ctx.docs.writeSnapshot(path, doc, path.startsWith('draft://'));
      } else if (ctx.state.store.tabs.some(t => t.path === path && t.language !== 'Markdown')) {
        // 普通文本同样保留选区与滚动；脏缓冲仍沿用原有保存通道。
        if (ctx.state.currentView.view && !ctx.docs.store.discarded.has(path)) {
          // 行尾档案一并带上：编辑器文档一律以 LF 连接，只有写盘时按打开时的主行尾回写；
          // 缓冲不带档案的话，经缓冲保存（后台标签保存 / 关闭全部 / 退出）会把 CRLF / CR 文件整篇改成 LF
          ctx.docs.store.buffers.set(path, {
            state: ctx.state.currentView.view.state,
            dirty: ctx.docs.store.dirty.get(path) === true,
            scrollTop: ctx.state.currentView.view.scrollDOM.scrollTop,
            anchor: ctx.state.currentView.captureScrollAnchor(),
            markdownNewline: ctx.state.currentView.primaryNewline,
            markdownMixed: ctx.state.currentView.newlineIsMixed,
          });
        }
        void ctx.docs.saveDirtyIfAny(false);
      }
    }
    ctx.docs.store.discarded.clear();
    ctx.docs.store.retain(new Set(ctx.state.store.tabs.map(t => t.path)));
    ctx.docs.markdownKernels.retain(new Set(ctx.state.store.tabs.map(t => t.path))); // 整组替换后，被换掉标签寄存的温内核一并释放
    for (const path of ctx.state.tabLock) if (!ctx.state.store.tabs.some(t => t.path === path)) ctx.state.tabLock.delete(path);
    // 暂存视图随标签关闭/改名而失效；同一文件换形态时旧形态的暂存也作废（新形态以缓冲为准）
    for (const [parkedKey, p] of ctx.chrome.parkedViews.entriesArray()) {
      if (!ctx.state.store.tabs.some(t => t.path === p.path) || (tab && tab.path === p.path && parkedKey !== key)) {
        ctx.chrome.parkedViews.delete(parkedKey);
      }
    }
    // 暂存的脏 CSV 表格随标签关闭作废（关闭守卫在前面已对脏标签问过保存 / 放弃）
    for (const [parkedKey, p] of parkedCsv)
      if (!ctx.state.store.tabs.some(t => t.path === p.path)) { parkedCsv.delete(parkedKey); ctx.state.activity.release(p.activity); }
    // 被淘汰的暂存表格留下的修改同样随标签关闭作废（关闭守卫在前面已对脏标签问过保存 / 放弃）
    for (const path of csvEvictedEdits.keys())
      if (!ctx.state.store.tabs.some(t => t.path === path)) csvEvictedEdits.delete(path);
    const prevTab = ctx.state.store.tabs.find(t => t.path === prevPath);
    const prevMode = prevKey.slice(prevKey.lastIndexOf('#') + 1);
    const nextMode = tab ? ctx.state.modeOf(tab) : undefined;
    // 延后交换的适用条件：同一标签在 Markdown 三形态之间互切，且旧视图已经就绪。
    // 仍在挂载中的面不适用（它没有可留的画面），按先拆后挂的常规顺序走。
    const stageable = !!tab && prevPath === tab.path && tab.route === 'text' && tab.language === 'Markdown'
      && !ctx.state.currentViewKey.startsWith('\u0000') && prevMode !== nextMode
      && [prevMode, nextMode].every(m => m === 'edit' || m === 'md' || m === 'wysiwyg')
      && (prevMode === 'edit'
        ? isSourceView(ctx.state.currentView) && !!ctx.state.currentView.view && ctx.state.activity.current?.instance === ctx.state.currentView
        : !!ctx.state.currentMarkdown && ctx.state.currentMarkdown.path === tab.path);
    const stagedHosts = new Set<HTMLElement>();
    let left = false;
    const staged: StagedSwap | null = stageable ? {
      keep: host => { stagedHosts.add(host); },
      get left() { return left; },
      leave: afterDestroy => {
        if (left) return;
        left = true;
        leavePreviousView(true);
        afterDestroy?.();
      },
      cancel: () => {
        if (left) return;
        left = true;
        for (const host of stagedHosts) host.remove(); // 未提交的新视图宿主：直接移除，旧视图保留
      },
    } : null;
    /** 旧视图离场：该暂存的暂存，其余销毁。clear 为真时同步清空视图区（延后交换的提交点）；
     *  常规顺序下视图区的清空按体量分流（小正文同步、大正文分批让出，见下），不在这里做。 */
    const leavePreviousView = (clear: boolean): void => {
      // 跨标签切走：源码编辑面暂存不销毁（重载 / 切编码 / 崩溃恢复哨兵、被放弃的缓冲不暂存）；PM 两形态切走即销毁
      if (prevTab && tab?.path !== prevPath && !prevKey.startsWith('\u0000') && prevMode === 'edit') parkCurrentView(prevKey, prevTab);
      // 脏的 CSV 表格：离开（切标签或同标签换形态）时暂存，切回表格形态恢复
      if (prevTab && !prevKey.startsWith('\u0000') && prevMode === 'csv') parkCsvView(prevKey, prevPath);
      destroyView();
      if (clear) clearViewarea(stagedHosts);
    };
    if (staged && tab && nextMode) {
      // 旧视图继续留在场上，新视图准备好的那一刻才离场（见 mountView 的提交点）。
      // 挂载没能走到提交点就结束（模块加载失败等）时它照旧离场，与常规顺序一致。
      activeStaged = staged;
      ctx.state.currentViewKey = key;
      mountEpoch.next();
      const seq = mountEpoch.value;
      const isCurrent = () => seq === mountEpoch.value;
      const settle = (): void => {
        if (activeStaged === staged) activeStaged = null;
        if (!isCurrent()) return;
        // 挂载没能走到提交点就结束了（模块加载失败等）：旧视图照旧离场，与常规顺序一致（视图区空着、给出提示）。
        // 例外：挂载中途形态已被改回（取文本失败时退回原形态，原地路径已让旧面重新成为当前视图）——旧视图就是当前视图，留着。
        if (!staged.left && ctx.state.currentViewKey === key) staged.leave();
        ctx.chrome.refreshViewCommands();
        ctx.chrome.reconcileRail(); // 对账点：任何视图挂载完成后，右轨归属按当前显示的参与者判定
        runLineJump(tab.path, seq); // 带行号打开：视图就位，此刻定位（不靠固定延时）
      };
      void mountView(tab, nextMode, seq, staged).then(settle, settle);
      return;
    }
    leavePreviousView(false);
    cancelStaged(); // 有更新的挂载意图：在途的延后交换（若有）随之撤销，未提交的宿主移除
    ctx.state.currentViewKey = key;
    mountEpoch.next();
    const seq = mountEpoch.value;
    const isCurrent = () => seq === mountEpoch.value;
    const mountAfterClear = (): void => {
      if (!isCurrent()) return;
      if (!tab) {
        // 没有任何标签时主区域保持纯空白——不画品牌、快捷卡片与最近列表；打开与新建仍走菜单、工具栏和快捷键。
        // 空态也是一份活动描述：没有文档能力，工具栏没有中段，改写类动作说明「请先打开文件」。
        const emptyActivity = ctx.state.activity.open({
          tabKey: '', instance: { blank: true }, epoch: seq,
          providers: { context: () => [], edit: { canEdit: false, reasonKey: 'action.noDocument' } },
          hooks: { release: () => void 0 },
        });
        ctx.state.activity.activate(emptyActivity);
        ctx.chrome.reconcileRail(); // 空态：没有参与者，右轨释放并隐藏
        return;
      }
      const mode = ctx.state.modeOf(tab);
      if (resumeParkedView(tab, key) || resumeParkedCsv(key)) { ctx.chrome.renderStatus(); ctx.chrome.refreshViewCommands(); return; }
      // 挂载完成后刷新工具栏快照：enabled / checked 在构建时求值，异步挂载期间 currentView 未就位会滞留旧值
      void ctx.chrome.mountView(tab, mode, seq).then(() => {
        if (!isCurrent()) return; // 迟到的挂载：被更新的挂载意图作废，不参与对账
        ctx.chrome.refreshViewCommands();
        ctx.chrome.reconcileRail(); // 对账点：任何视图挂载完成后，右轨归属按当前显示的参与者判定
        runLineJump(tab.path, seq); // 带行号打开：视图就位，此刻定位（不靠固定延时）
      });
    };
    // 拆除按体量分流：小正文原子 detach 成本低，同步清空后立即挂载（保留锚定时序）；大正文整棵水合 DOM
    // （数千公式 / 代码块、巨表）原子 detach 可达上百毫秒，改分批让出 + 世代守卫的异步挂载链。
    if ((ctx.docs.store.sizes.get(prevPath) ?? 0) < 256 * 1024) {
      clearViewarea();
      mountAfterClear();
    } else {
      void clearViewareaChunked(isCurrent).then(mountAfterClear);
    }
    // 位置锚：源码面与渲染面在各自构造的同一次任务里自己落位（首帧即到位）；其余视图（流式查看面）挂载是异步的，
    // 等它就绪后再定位
    if (tab && nextMode && nextMode !== 'edit' && !ctx.state.isMarkdownRenderMode(nextMode)) restoreSwitchAnchor(tab.path, seq);
  }
  /**
   * 流式查看面按锚点行恢复位置：它的挂载是异步的，轮询等到视图就绪为止。
   * 源码面与渲染面不走这里——它们在构造时自己落位（见 mountView 的 initialLine / scrollToSourceLine）。
   */
  function restoreSwitchAnchor(path: string, seq: number): void {
    const anchor = switchAnchor.get(path);
    if (!anchor) return;
    switchAnchor.delete(path);
    const line = Math.max(1, Math.round(anchor));
    const t0 = Date.now();
    const tryGo = (): void => {
      if (seq !== mountEpoch.value) return; // 已被更新的挂载取代
      if (isStreamView(ctx.state.currentView)) {
        void ctx.state.currentView.goToLine(line, undefined, true);
        return;
      }
      if (Date.now() - t0 < 2500) setTimeout(tryGo, 90);
    };
    setTimeout(tryGo, 120);
  }
  function destroyView(): void {
    ctx.state.currentMarkdown?.destroy();
    ctx.state.currentMarkdown = undefined;
    ctx.chrome.detachMarkerScroll();
    ctx.chrome.markerOverlay?.remove();
    ctx.chrome.markerOverlay = null;
    // 全部视图经登记表单一释放（空态、两类对比、源码、Word 富预览、流式、旧文档、表格、PDF、图片、幻灯片）——
    // 活动与挂载中的实例各释放一次，迟到的续体再释放也无副作用；暂存中的实例留给暂存池。PM 渲染面在上面直接销毁。
    ctx.state.activity.releaseAll();
    ctx.state.currentView = null;
    ctx.state.viewStatus = null;
    ctx.state.editStatus = null;
    ctx.state.cmpStatus = null;
    ctx.state.cmpView = null;
    ctx.chrome.reconcileRail(); // 任何视图被拆除之后，右轨不残留上一面的组件
  }
  /**
   * 同一标签、同一形态的原地重挂（如 xlsx 公式开关）：先拆掉当前视图、清掉视图区里的宿主，再挂新的。
   * destroyView 只销毁视图对象，不清宿主（与重放路径同一口径）；漏了 clearViewarea 旧表格就留在下面叠加。
   */
  function remountView(tab: TabState, mode: ViewMode): void {
    destroyView();
    clearViewarea();
    void mountView(tab, mode);
  }
  return { parkCurrentView, resumeParkedView, maybeRenderView, restoreSwitchAnchor, destroyView, remountView, clearViewarea, viewHosts, csvHosts, csvEvictedEdits, parkedCsv };
}
