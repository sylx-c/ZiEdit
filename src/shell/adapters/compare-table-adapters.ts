import { isStreamView, isSourceView } from '../view-capabilities';
import { textReadAll, xlsxOpen } from '../../common/ipc';
import { serializeBufferedSave } from '../../common/editor-buffer';
import { dlgAlert, flash, overlayDialog, type OverlayMask } from '../chrome';
import { errorText, t as $t, tf as $tf } from '../../common/i18n';
import { comparePair } from '../../common/tab-title';
import { compareContext } from '../view-capabilities';
import type { CompareStatus } from '../../compare-view/view';
import type { MountRequest } from '../view-router';

export async function mountConflict(req: MountRequest): Promise<void> {
  const { tab, mode, seq, stale } = req;
  const { ctx, viewKey, fontZoom } = req.runtime;
  const diskPath = comparePair(tab.path)?.[1];
  const memoryText = ctx.state.conflictCompareText.get(tab.path);
  if (!diskPath || memoryText === undefined) {
    // 冻结文本只属于当前进程；无从重建时如实关闭，不以空对比或路径对比冒充。
    ctx.state.store.closeByPath(tab.path);
    return;
  }
  let CompareView: typeof import('../../compare-view/view').CompareView;
  try {
    ({ CompareView } = await ctx.loadCompare());
  } catch (err) {
    flash($tf('err.openFail', errorText(err)));
    return;
  }
  if (stale()) return;
  const { snapshotCompareSource } = await import('../../compare-view/source');
  if (stale()) return;
  const cmpHost = document.createElement('div');
  cmpHost.className = 'view-host';
  ctx.chrome.viewarea.appendChild(cmpHost);
  const targetTab = () => ctx.state.store.tabs.find(item => item.path === diskPath);
  const canApplyTarget = (): { ok: boolean; reason?: string; isTable: boolean; readOnly: boolean } => {
    const t = targetTab();
    const readOnly = ctx.state.settings.readOnlyMode === true || ctx.state.tabLock.has(tab.path) || (t ? ctx.state.tabLock.has(t.path) : true);
    const isTable = t?.language === 'CSV' || t?.language === 'TSV' || t?.language === 'Xlsx';
    if (isTable) return { ok: false, reason: $t('action.unsupported'), isTable: true, readOnly };
    if (readOnly) return { ok: false, reason: $t('action.readOnly'), isTable: false, readOnly: true };
    if (!t || t.route !== 'text') return { ok: false, reason: $t('action.unavailable'), isTable: false, readOnly: false };
    return { ok: true, isTable: false, readOnly: false };
  };
  const cv = new CompareView(cmpHost, '', diskPath, {
    isReadOnly: () => ctx.state.settings.readOnlyMode === true || ctx.state.tabLock.has(tab.path),
    onClose: () => ctx.state.store.close(ctx.state.store.activeIndex),
    onStatus: (s: CompareStatus) => {
      ctx.state.cmpStatus = s;
      ctx.chrome.scheduleStatusRender();
    },
    flash,
    onPrefs: (prefs) => {
      ctx.state.settings.cmpLayout = prefs.cmpLayout;
      ctx.state.settings.cmpWrap = prefs.cmpWrap;
      ctx.state.saveSettings();
    },
    applySelected: {
      disabled: () => !canApplyTarget().ok,
      reason: () => canApplyTarget().reason ?? '',
      run: (blocks, degraded) => {
        const state = canApplyTarget();
        if (!state.ok) {
          if (state.reason) flash(state.reason);
          return;
        }
        void (async () => {
          try {
            const encoding = await ctx.docs.currentEncoding(diskPath).catch(() => 'UTF-8');
            const referenceText = await textReadAll(diskPath, encoding);
            const { applySelectedDifferences, buildLineDiffPreview } = await import('../apply-differences');
            const session = ctx.docs.store.ensure(diskPath);
            const currentRef = {
              path: diskPath,
              origin: 'memory' as const,
              versionKey: `rev:${session.revision}`,
              sessionId: session.sessionId,
              revision: session.revision,
            };
            const referenceRef = {
              path: diskPath,
              origin: 'disk' as const,
              versionKey: `len:${referenceText.length}`,
            };
            const preview = buildLineDiffPreview({
              previewId: `diff-apply-${Date.now()}`,
              currentText: memoryText,
              referenceText,
              blocks: blocks.map(b => ({
                kind: b.kind === 'equal' || b.kind === 'insert' || b.kind === 'delete' ? b.kind : 'replace',
                aStart: b.aStart,
                aEnd: b.aEnd,
                bStart: b.bStart,
                bEnd: b.bEnd,
              })),
              currentRef,
              referenceRef,
              readOnly: state.readOnly,
              isTable: state.isTable,
              degraded,
            });
            const selected = new Set<string>();
            const body = document.createElement('div');
            body.className = 'ov-body diff-apply-dlg';
            const list = document.createElement('div');
            list.className = 'rp-list';
            for (const item of preview.items) {
              const label = document.createElement('label');
              label.className = 'rp-item';
              const cb = document.createElement('input');
              cb.type = 'checkbox';
              cb.disabled = !item.selectable;
              cb.addEventListener('change', () => {
                if (cb.checked) selected.add(item.id);
                else selected.delete(item.id);
              });
              const span = document.createElement('span');
              span.textContent = `L${item.line ?? '?'}: ${item.beforeText.slice(0, 48)} → ${item.afterText.slice(0, 48)}`;
              label.append(cb, span);
              list.appendChild(label);
            }
            const row = document.createElement('div');
            row.className = 'ov-row';
            row.style.cssText = 'display:flex;gap:8px;justify-content:flex-end;margin-top:12px';
            const cancelBtn = document.createElement('button');
            cancelBtn.type = 'button';
            cancelBtn.className = 'dlg-btn';
            cancelBtn.textContent = $t('common.cancel');
            const okBtn = document.createElement('button');
            okBtn.type = 'button';
            okBtn.className = 'dlg-btn primary';
            okBtn.textContent = $t('common.confirm');
            okBtn.disabled = preview.targetPolicy === 'readonly' || preview.items.length === 0;
            row.append(cancelBtn, okBtn);
            body.append(list, row);
            let mask: OverlayMask | null = null;
            cancelBtn.addEventListener('click', () => mask?.close());
            okBtn.addEventListener('click', () => {
              void applySelectedDifferences({
                preview,
                selectedIds: Array.from(selected),
                currentText: memoryText,
                currentRefs: {
                  [`${currentRef.origin}:${currentRef.path}`]: (() => {
                    const cur = ctx.docs.store.get(diskPath);
                    if (!cur) return undefined;
                    return { path: diskPath, origin: 'memory', versionKey: `rev:${cur.revision}`, sessionId: cur.sessionId, revision: cur.revision };
                  })(),
                  [`${referenceRef.origin}:${referenceRef.path}`]: referenceRef,
                },
                autoSaveTarget: ctx.state.settings.autoSaveTarget,
                autoSaveSec: ctx.state.settings.autoSaveSec,
                applyTransaction: (nextText, count) => {
                  const buf = ctx.docs.store.buffers.get(diskPath);
                  if (buf) {
                    const nextState = buf.state.update({
                      changes: { from: 0, to: buf.state.doc.length, insert: nextText },
                    }).state;
                    ctx.docs.store.buffers.set(diskPath, { ...buf, state: nextState, dirty: true });
                    ctx.chrome.setTabDirty(diskPath, true);
                  } else {
                    ctx.docs.store.recovery.set(diskPath, {
                      content: nextText,
                      diskChanged: false,
                    });
                    ctx.chrome.setTabDirty(diskPath, true);
                  }
                  ctx.state.conflictCompareText.set(tab.path, nextText);
                  flash($tf('cmp.applyDone', count));
                },
              }).then(res => {
                if (res.ok) mask?.close();
                else if (res.reason !== 'CANCELLED') dlgAlert(res.reason);
              });
            });
            mask = overlayDialog($t('cmp.applySelected'), body, () => void 0);
            document.body.appendChild(mask);
          } catch (err) {
            dlgAlert(errorText(err));
          }
        })();
      },
    },
  }, false, false, snapshotCompareSource(memoryText, diskPath, ctx.state.compareLabels.get(tab.path) ?? { a: $t('cmp.currentEdit'), b: $t('cmp.diskSnapshot') }));
  // 先登记所有权再收尾——挂载期间切标签由 destroyView 释放它，迟到的续体只释放自身
  const conflictActivity = ctx.state.activity.open({
    kind: 'conflict-compare', tabKey: viewKey(tab, mode), instance: cv, epoch: seq,
    providers: {
      context: () => compareContext(), compare: { frozen: true }, edit: { canEdit: false, reasonKey: 'action.readOnly' }, zoom: fontZoom(),
      toggles: { wrap: () => cv.isWrapOn(), onlyDiff: () => cv.isOnlyDiffOn(), layout: () => cv.currentLayout() },
    },
    hooks: { release: () => { cv.destroy(); cmpHost.remove(); } }, // 销毁即释放快照会话
  });
  cv.setLayout(ctx.state.settings.cmpLayout === 'unified' ? 'unified' : 'side');
  cv.setWrap(ctx.state.settings.cmpWrap !== false);
  if (!ctx.state.activity.activate(conflictActivity)) return; // 迟到结果不得落入已换挂的宿主
  ctx.state.currentView = cv;
  ctx.state.cmpView = cv;
  cv.setFontSize(ctx.state.settings.fontSize ?? 12);
}

export async function mountCompare(req: MountRequest): Promise<void> {
  const { tab, mode, seq, stale } = req;
  const { ctx, switchAnchor, compareCarry, modeLock, viewKey, fontZoom } = req.runtime;
  const { remountView } = req.parking;
  const [ea, eb] = tab.path.slice('compare://'.length).split('|');
  let CompareView: typeof import('../../compare-view/view').CompareView;
  try {
    ({ CompareView } = await ctx.loadCompare());
  } catch (err) {
    flash($tf('err.openFail', errorText(err)));
    return;
  }
  if (stale()) return; // 模块解析期间已有新挂载意图——迟到续体不得写入共享宿主
  // 独立宿主：视图销毁时清空的是自己的宿主，不能波及视图区里切标签暂存的其他视图
  const cmpHost = document.createElement('div');
  cmpHost.className = 'view-host';
  ctx.chrome.viewarea.appendChild(cmpHost);
  const cv = new CompareView(cmpHost, decodeURIComponent(ea), decodeURIComponent(eb), {
    isReadOnly: () => ctx.state.settings.readOnlyMode === true || ctx.state.tabLock.has(tab.path),
    onClose: () => ctx.state.store.close(ctx.state.store.activeIndex),
    onStatus: (s: CompareStatus) => {
      ctx.state.cmpStatus = s;
      ctx.chrome.scheduleStatusRender();
    },
    flash,
    // 行点击跳转：活动标签直达 / 已开激活 / 未开则打开（openPath anchor 机制）
    onPrefs: (prefs) => {
      ctx.state.settings.cmpLayout = prefs.cmpLayout;
      ctx.state.settings.cmpWrap = prefs.cmpWrap;
      ctx.state.saveSettings();
      ctx.chrome.refreshViewCommands();
    },
    // 折行 / 仅看差异 / 布局变化：工具栏选中态读活动描述的当前值，变化后刷新
    onStateChanged: () => ctx.chrome.refreshViewCommands(),
    // 输入文件在磁盘被改写后的「重新加载」：经壳层路由原地重挂（先拆后挂），currentView / cmpView 与
    // 活动描述随之指向新的存活实例——不再让壳层攥着一个已销毁、只靠转发起作用的旧实例。
    onReload: () => {
      const current = ctx.state.store.active();
      if (!current || current.path !== tab.path) return;
      compareCarry.set(tab.path, cv.isOnlyDiffOn());
      modeLock.set(tab.path, false);
      remountView(current, mode);
    },
    onSwap: () => {
      const swapped = `compare://${eb}|${ea}`;
      if (tab.path === swapped) return;
      modeLock.set(tab.path, false);
      // renamePath → emit() → render() 已按新键拆旧挂新；这里再显式挂一次就是双重挂载
      ctx.state.store.renamePath(tab.path, swapped, true);
    },
    onJump: (path: string, line: number) => {
      void (async () => {
        const existing = ctx.state.store.tabs.find(item => item.path === path);
        if (existing && existing.route !== 'text') ctx.state.store.setRoute(path, 'text', { lock: true });
        switchAnchor.set(path, line);
        const act = ctx.state.store.active();
        if (act && act.path === path && isStreamView(ctx.state.currentView)) {
          void ctx.state.currentView.goToLine(line, undefined, true);
          return;
        }
        if (act && act.path === path && isSourceView(ctx.state.currentView)) {
          ctx.state.currentView.goToLine(line);
          return;
        }
        await ctx.docs.openPath(path, line);
      })();
    },
  });
  // 与冲突快照同法：先登记所有权，迟到的续体只释放自身
  const compareActivity = ctx.state.activity.open({
    kind: 'compare', tabKey: viewKey(tab, mode), instance: cv, epoch: seq,
    providers: {
      context: () => compareContext(), compare: { frozen: false }, edit: { canEdit: false, reasonKey: 'action.readOnly' }, zoom: fontZoom(),
      // 工具栏双态开关读当前实例的实时值
      toggles: { wrap: () => cv.isWrapOn(), onlyDiff: () => cv.isOnlyDiffOn(), layout: () => cv.currentLayout() },
    },
    hooks: { release: () => { cv.destroy(); cmpHost.remove(); } },
  });
  if (!ctx.state.activity.activate(compareActivity)) return;
  ctx.state.currentView = cv;
  ctx.state.cmpView = cv;
  cv.setLayout(ctx.state.settings.cmpLayout === 'unified' ? 'unified' : 'side');
  cv.setWrap(ctx.state.settings.cmpWrap !== false);
  // 输入文件改写后的重载：把上一个个体的「仅看差异」选择带到新实例（它不是持久化偏好）
  const carried = compareCarry.get(tab.path);
  if (carried !== undefined) { cv.setOnlyDiff(carried); compareCarry.delete(tab.path); ctx.chrome.refreshViewCommands(); }
  cv.setFontSize(ctx.state.settings.fontSize ?? 12); // 对比视图行距随字号派生（初始带上保存值）
}

export async function mountTable(req: MountRequest): Promise<void> {
  const { tab, seq, stale } = req;
  const { ctx, workbookState, csvActivity, openCsvActivity } = req.runtime;
  const { csvHosts, csvEvictedEdits } = req.parking;
  // Pass 1：表格模块加载与工作簿/编码探测并行；加载失败走既有打开失败提示
  const csvReady = ctx.loadCsv().catch((err: unknown) => (err instanceof Error ? err : new Error(errorText(err))));
  let workbook: Awaited<ReturnType<typeof xlsxOpen>> | null = null;
  let enc = '';
  try {
    workbook = tab.language === 'Xlsx' ? await xlsxOpen(tab.path) : null;
    // CsvView 直写共享 viewarea，mount 的 host.innerHTML='' 与迟到续体
    // 会清掉/覆盖更新渲染放入的内容（关全部后的 .view-empty 即被如此吞掉，残留整张表格）——
    // 改挂包装层：stale 时只移除自身包装，绝不碰可能已就位的新视图；作废早退则完全不碰宿主。
    enc = workbook ? '' : await ctx.docs.currentEncoding(tab.path);
  } catch (err) {
    // 工作簿被占用/损坏、编码探测失败：不接的话 mountView 整体 reject（调用方只 .then 不 .catch），
    // 成未处理拒绝，视图区空白且无任何提示。
    if (!stale()) flash($tf('err.openFail', errorText(err)));
    return;
  }
  const csvMod = await csvReady;
  if (csvMod instanceof Error) {
    if (!stale()) flash($tf('err.openFail', String(csvMod)));
    return;
  }
  if (stale()) return;
  const csvHost = document.createElement('div');
  ctx.chrome.viewarea.appendChild(csvHost);
  const sheetState = workbook ? workbookState(tab.path) : null;
  const store = ctx.docs.store;
  const held = workbook ? undefined : store.csv.get(tab.path);
  const recovery = workbook ? undefined : store.getRecovery(tab.path);
  const buffer = workbook ? undefined : store.buffers.get(tab.path);
  const sourceText = buffer?.dirty ? serializeBufferedSave(buffer) : recovery?.content;
  const restored = recovery?.meta?.baseVersion;
  const source = sourceText === undefined || held ? undefined : {
    text: sourceText, baseline: restored
      ? { len: restored.len, modifiedMs: restored.modifiedMs, version: restored }
      : store.loadedDiskBaselineOf(tab.path),
  };
  if (recovery?.meta) enc = recovery.meta.encoding;
  let revision = held?.contentRevision ?? 0;
  let csv = new csvMod.CsvView(csvHost, tab.path, enc, () => {
    ctx.chrome.toggleMode('csv');
  }, recovery?.meta?.delimiter ?? ctx.state.csvDelimiters.get(tab.path), sheetState ? ctx.xlsxRecordProvider(sheetState.sheet, sheetState.formulas) : undefined);
  csv.openOverlayDialog = overlayDialog;
  csv.onDirtyChange = () => {
    if (!store.isCurrent(req.documentSession)) return;
    const session = csv.session;
    if (session && store.csv.get(tab.path) !== session) return;
    if (session && session.contentRevision !== revision) {
      revision = session.contentRevision;
      store.changed(req.documentSession);
      store.buffers.delete(tab.path);
      store.recovery.delete(tab.path);
    }
    ctx.chrome.setTabDirty(tab.path, csv.dirty);
    ctx.chrome.scheduleStatusRender();
  };
  // 右键：复制单元格 / 选区 / 整行（菜单由壳层统一组装，主题与其余右键一致）
  csv.onContextMenu = (event, actions) => ctx.csvViewMenu(actions, event.clientX, event.clientY);
  // 实例一创建就登记所有权；挂载完成且代次仍有效才接管壳层
  const csvEntry = openCsvActivity(csv, tab, csvHost, seq);
  try {
    await csv.mount(held, source);
  } catch (err) {
    // 记录读取失败：经登记表撤掉自己挂的包装层与视图（不留空壳占着视图区），与模块加载失败同一提示
    ctx.state.activity.release(csvEntry);
    if (!stale()) flash($tf('err.openFail', errorText(err)));
    return;
  }
  // 挂载期间已切走：实例已被登记表释放，此时把保管的修改「恢复」进去等于丢掉——先判迟到，再谈恢复
  if (stale()) { ctx.state.activity.release(csvEntry); return; }
  if (!workbook) {
    if (csv.session && store.isCurrent(req.documentSession)) {
      store.csv.set(tab.path, csv.session);
      revision = csv.session.contentRevision;
      const baseline = csv.session.loadedDiskBaseline;
      if (!held && (!source || restored) && baseline?.version) ctx.docs.noteLoaded(tab.path, baseline);
      if (source) {
        store.buffers.delete(tab.path);
        store.recovery.delete(tab.path);
        ctx.chrome.setTabDirty(tab.path, true);
      }
    }
    // 上一个暂存实例被淘汰时取走保管的未保存修改：恢复到重建的视图（工作簿只读，没有修改）。
    // 重建的表格接住了才算完：此刻接不住（文件已不可编辑）时修改继续由壳层保管，下次重建再试；
    // 标签照旧算未保存——关标签时存不了，守卫如实提示（见 saveDirtyIfAny），不会被当成已保存
    const stashed = csvEvictedEdits.get(tab.path);
    if (stashed?.length) {
      if (csv.restoreEdits(stashed)) csvEvictedEdits.delete(tab.path);
      else flash($tf('csv.editsHeld', stashed.length));
    }
  }
  if (workbook) {
    const state = workbookState(tab.path);
    const remount = (sheet: number): void => {
      if (stale()) return;
      state.views.set(state.sheet, csv.getScrollPos());
      state.sheet = sheet;
      // 同一包装层内换表：旧表经登记表只释放一次，新表重新登记、挂载完成才接管
      ctx.state.activity.release(csvActivity.get(csv));
      ctx.state.currentView = null;
      csv = new csvMod.CsvView(csvHost, tab.path, '', () => void 0, undefined, ctx.xlsxRecordProvider(sheet, state.formulas));
      csv.openOverlayDialog = overlayDialog;
      csv.onContextMenu = (event, actions) => ctx.csvViewMenu(actions, event.clientX, event.clientY);
      ctx.chrome.viewarea.appendChild(csvHost); // 旧表释放时摘下了包装层：接着挂新表
      csv.setFontSize(ctx.state.settings.fontSize ?? 12);
      const entry = openCsvActivity(csv, tab, csvHost, seq);
      void csv.mount().then(() => {
        if (stale()) { ctx.state.activity.release(entry); return; } // 迟到：只释放自身
        if (!ctx.state.activity.activate(entry)) return;
        ctx.state.currentView = csv;
        csvHosts.set(csv, csvHost);
        csv.setSheetBar(workbook.sheets.map(s => s.name), sheet, remount);
        const pos = state.views.get(sheet);
        if (pos) csv.restoreScroll(pos);
      }).catch((err: unknown) => { ctx.state.activity.release(entry); flash(String(err)); });
    };
    csv.setSheetBar(workbook.sheets.map(s => s.name), state.sheet, remount);
    const pos = state.views.get(state.sheet);
    if (pos) csv.restoreScroll(pos);
  }
  if (stale()) { ctx.state.activity.release(csvEntry); return; } // 迟到：登记表已释放过这一份（宿主已摘）
  if (!ctx.state.activity.activate(csvEntry)) return;
  ctx.state.currentView = csv;
  csvHosts.set(csv, csvHost);
  csv.setFontSize(ctx.state.settings.fontSize ?? 12); // CSV 表格行高随字号派生（初始带上保存值）
  if (workbook) {
    // Excel 提取边界提示：缓存值-only 范围说明，超限再追加部分显示警告
    const parts = [$t('ooxml.xlsxScope')];
    if (workbook.truncated) parts.push($t('ooxml.truncated'));
    flash(parts.join(' '));
  }
}
