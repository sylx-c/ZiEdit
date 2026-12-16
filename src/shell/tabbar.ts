import type { DocumentSessionService } from './document-session-service';
import type { ChromeService } from './chrome-service';
import type { WorkbenchState } from './workbench-state';
/**
 * 标签栏：renderTabs（拖拽排序、键盘导航、中键关闭、悬停提示不打印伪路径编码串）、
 * refreshTabbarChrome（溢出按钮可见性 + 活动标签滚入视口）、setTabDirty（未保存圆点）、tabMenu（标签右键：
 * 关闭 / 关其它 / 关右侧 / 全部关闭、重命名、比较文件…、路径三动作）。拖拽落点按「删除源标签后的最终索引」计算（落点算法在 tab-dnd.ts）。
 * 依赖方向：app → tabbar → shell/tab-dnd、file-tree、shell/chrome；只消费 ctx 注入的快照与回调，不持有视图内部。
 */
import { kindOf } from '../file-tree/tree-paths';

import { openWithDefault, type TabState } from '../common/ipc';

import { flash, type CtxMenuItem } from './chrome';

import { errorText, t as $t, tf as $tf } from '../common/i18n';

import { fmtSize } from '../common/format';

import { isRealFilePath, isVirtualTab } from '../common/paths';

import { comparePair, tabDisplayName, tabShownName } from '../common/tab-title';

import { tabDropIndex } from './tab-dnd';

// ---- ctx 类型（依据 app.ts 的注入字面量生成，成员随拆分自动更新；改名/收窄请改 app.ts 的绑定）----
export interface TabbarCtx {
  readonly docs: DocumentSessionService;
  readonly chrome: ChromeService;
  readonly state: WorkbenchState;
  fmtDate: (ms: number) => string;
  openCompare: (a: string, b: string) => void;
  openNlConvertDialog: (path?: string | undefined) => void;
  /** 脏标一变，窗口标题里的未保存圆点要跟着变（整体渲染之外的单点刷新） */
  refreshTitlebar: () => void;
}
// ---- ctx 类型结束 ----
export function createTabbar(ctx: TabbarCtx) {
  /** 批量关闭：按从末尾到开头的顺序逐个等待关闭守卫的结果；任一取消（或保存失败保留标签）即中止后续，
   *  保证任一时刻至多只有一个未保存确认框。入参按显示顺序给出。 */
  async function closeSerial(tabs: TabState[]): Promise<void> {
    for (const tab of [...tabs].reverse()) {
      const i = ctx.state.store.tabs.indexOf(tab);
      // 已被前面的关闭带走（同路径标签）就跳过
      if (i >= 0 && !(await ctx.docs.closeTabGuarded(i))) return;
    }
  }
  return {
    renderTabs: function renderTabs(): void {
      ctx.chrome.tabbar.innerHTML = '';
      ctx.chrome.tabbar.setAttribute('role', 'tablist');
      ctx.chrome.tabbar.classList.toggle('empty', ctx.state.store.tabs.length === 0);
      ctx.state.store.tabs.forEach((tab, i) => {
        const t = document.createElement('div');
        t.className = 'tab' + (i === ctx.state.store.activeIndex ? ' active' : '');
        t.setAttribute('role', 'tab');
        t.setAttribute('aria-selected', String(i === ctx.state.store.activeIndex));
        t.tabIndex = i === ctx.state.store.activeIndex ? 0 : -1;
        t.addEventListener('keydown', event => {
          if (event.target !== t) return;
          if (['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) {
            event.preventDefault(); event.stopPropagation();
            // Home / End 直达首尾；左右键在标签间环移
            const count = ctx.state.store.tabs.length;
            let next = i;
            if (event.key === 'Home') next = 0;
            else if (event.key === 'End') next = count - 1;
            else if (event.key === 'ArrowRight') next = (i + 1) % count;
            else next = (i - 1 + count) % count;
            ctx.state.store.activate(next);
            (ctx.chrome.tabbar.querySelector('.tab.active') as HTMLElement | null)?.focus();
          } else if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault(); ctx.state.store.activate(i);
          } else if (event.key === 'Delete') {
            event.preventDefault();
            ctx.docs.closeTabGuarded(i, () => (ctx.chrome.tabbar.querySelector('.tab.active') as HTMLElement | null)?.focus());
          } else if (event.key === 'ContextMenu' || event.key === 'F10' && event.shiftKey) {
            event.preventDefault();
            const rect = t.getBoundingClientRect();
            ctx.chrome.tabMenu(tab.path, i, rect.left, rect.bottom);
          }
        });
        t.draggable = true;
        const name = tabDisplayName(tab);
        // 标签图标：单色文件形（data-kind 驱动描边色，与文件树同源；特殊伪标签不着色）
        const special = !isRealFilePath(tab.path);
        const kind = special ? null : kindOf(name);
        const ic = document.createElement('span');
        ic.innerHTML =
          `<svg class="tab-ic"${kind ? ` data-kind="${kind}"` : ''} viewBox="0 0 16 16" aria-hidden="true">` +
          '<path d="M4.4 1.9h4.6l3 3v9.2H4.4z"/><path class="fold" d="M9 1.9v3h3z"/></svg>';
        t.appendChild(ic.firstElementChild as SVGElement);
        const nameEl = document.createElement('span');
        nameEl.className = 'tab-name';
        // 仅同名冲突时显示父目录，增删标签后的每次渲染均重新计算（与窗口标题同源）。
        nameEl.textContent = tabShownName(tab, ctx.state.store.tabs);
        t.append(nameEl);
        if (ctx.docs.store.dirty.get(tab.path)) {
          const dot = document.createElement('span');
          dot.className = 'tab-dot';
          dot.title = $t('tab.unsaved');
          t.appendChild(dot);
        }
        //  状态标记：文件已不在——标签名划线弱化（.tab-del 见 styles.css）
        if (ctx.docs.store.deleted.has(tab.path)) t.classList.add('tab-del');
        // 修改时间/大小从状态栏移到标签悬停（状态栏按视图裁剪降密度）
        // 伪标签悬停同样不得打印 compare:// 编码串：对比标签给「A ↔ B」+ 两侧完整路径，
        // 草稿/尾随台给显示名；真实文件维持完整路径（含修改时间/大小/只读）。
        {
          const mt = ctx.docs.store.mtimes.get(tab.path);
          const size = ctx.docs.store.sizes.get(tab.path);
          const pair = comparePair(tab.path);
          let base: string;
          if (pair) base = `${tabDisplayName(tab)}\nA: ${pair[0] || $t('cmp.currentEdit')}\nB: ${pair[1]}`;
          else if (isVirtualTab(tab.path) || tab.path.startsWith('draft://')) base = tabDisplayName(tab);
          else base = tab.path;
          t.title =
            base +
            (mt ? `\n${$tf('st.mtime', ctx.fmtDate(mt))}` : '') +
            (size ? `\n${$tf('st.size', fmtSize(size))}` : '') +
            (ctx.docs.store.readonly.has(tab.path) ? `\n${$t('status.readonly')}` : '');
        }
        t.addEventListener('click', () => ctx.state.store.activate(i));
        t.addEventListener('auxclick', e => {
          if (e.button === 1) {
            e.preventDefault();
            ctx.docs.closeTabGuarded(i);
          }
        });
        t.addEventListener('contextmenu', e => {
          e.preventDefault();
          ctx.chrome.tabMenu(tab.path, i, e.clientX, e.clientY);
        });
        t.addEventListener('dragstart', e => {
          ctx.chrome.dragTabIndex = i;
          t.classList.add('dragging');
          try {
            if (e.dataTransfer) e.dataTransfer.effectAllowed = 'move';
            e.dataTransfer?.setData('text/plain', String(i));
          } catch { /* 沙箱兜底 */ }
        });
        t.addEventListener('dragend', () => {
          ctx.chrome.dragTabIndex = -1;
          t.classList.remove('dragging');
          ctx.chrome.tabbar.querySelectorAll('.tab').forEach((x) => { x.classList.remove('drop-before', 'drop-after'); });
        });
        t.addEventListener('dragover', e => {
          e.preventDefault();
          if (ctx.chrome.dragTabIndex < 0 || ctx.chrome.dragTabIndex === i) return;
          const r = t.getBoundingClientRect();
          const before = e.clientX < r.left + r.width / 2;
          t.classList.toggle('drop-before', before);
          t.classList.toggle('drop-after', !before);
        });
        t.addEventListener('dragleave', () => t.classList.remove('drop-before', 'drop-after'));
        t.addEventListener('drop', e => {
          e.preventDefault();
          if (ctx.chrome.dragTabIndex < 0 || ctx.chrome.dragTabIndex === i) return;
          const r = t.getBoundingClientRect();
          const before = e.clientX < r.left + r.width / 2;
          t.classList.remove('drop-before', 'drop-after');
          ctx.state.store.move(ctx.chrome.dragTabIndex, tabDropIndex(ctx.chrome.dragTabIndex, i, before, ctx.state.store.tabs.length));
        });
        const close = document.createElement('button');
        close.type = 'button';
        close.tabIndex = -1;
        close.className = 'tab-close';
        close.title = $t('tab.closeTip');
        close.setAttribute('aria-label', `${$t('tab.closeTip')} ${name}`);
        close.innerHTML = '<svg class="ic s9" viewBox="0 0 16 16"><path d="M4 4l8 8M12 4l-8 8"/></svg>';
        close.addEventListener('click', e => {
          e.stopPropagation();
          ctx.docs.closeTabGuarded(i);
        });
        t.appendChild(close);
        ctx.chrome.tabbar.appendChild(t);
      });
      // 溢出下拉 ▾：列出全部标签
      const ov = document.createElement('button');
      ov.className = 'tab-overflow';
      ov.type = 'button';
      ov.title = $t('tab.overflowTip');
      ov.innerHTML = '<svg class="ic s10" viewBox="0 0 16 16"><path d="M3 5.5l5 5 5-5"/></svg>';
      ov.addEventListener('click', e => {
        e.stopPropagation();
        const r = ov.getBoundingClientRect();
        ctx.chrome.menu(
          ctx.state.store.tabs.map((tab, i) => [
            (ctx.docs.store.dirty.get(tab.path) ? '● ' : '') + (i === ctx.state.store.activeIndex ? '✓ ' : '') + tabShownName(tab, ctx.state.store.tabs),
            () => ctx.state.store.activate(i),
          ]) as CtxMenuItem[],
          r.left,
          r.bottom
        );
      });
      ctx.chrome.tabbar.appendChild(ov);
      if (ctx.state.store.tabs.length) requestAnimationFrame(ctx.chrome.refreshTabbarChrome);
    },
    refreshTabbarChrome: function refreshTabbarChrome(): void {
      const btn = ctx.chrome.tabbar.querySelector('.tab-overflow') as HTMLElement | null;
      if (btn) btn.classList.toggle('show', ctx.chrome.tabbar.scrollWidth > ctx.chrome.tabbar.clientWidth + 8);
      const active = ctx.chrome.tabbar.querySelector('.tab.active');
      if (active) active.scrollIntoView({ inline: 'nearest', block: 'nearest' });
    },
    setTabDirty: function setTabDirty(path: string, dirty: boolean): void {
      if (!ctx.state.store.tabs.some((tab) => tab.path === path)) return;
      if (ctx.docs.store.dirty.get(path) === dirty) return;
      ctx.docs.store.dirty.set(path, dirty);
      ctx.chrome.renderTabs();
      if (path === ctx.state.store.active()?.path) ctx.refreshTitlebar(); // 活动标签的未保存圆点同时出现在窗口标题里
    },
    tabMenu: function tabMenu(path: string, index: number, x: number, y: number): void {
      const tab = ctx.state.store.tabs[index];
      const real = isRealFilePath(path);
      const isText = real && tab?.route === 'text';
      const items: CtxMenuItem[] = [
        [$t('common.close'), () => ctx.docs.closeTabGuarded(index)],
        [$t('ctx.closeOther'), () => {
          const keep = ctx.state.store.tabs[index];
          void closeSerial(ctx.state.store.tabs.filter(t => t !== keep));
        }],
        [$t('ctx.closeRight'), () => void closeSerial(ctx.state.store.tabs.slice(index + 1))],
        [$t('ctx.closeAll'), () => void closeSerial(ctx.state.store.tabs)],
      ];
      if (real && tab) {
        items.push(
          [$t('ctx.rename'), () => ctx.docs.promptRename(path, false)],
          // 比较文件…：以本标签为一端，选另一端
          // （原「复制标签页」已移除：TabStore 按路径去重，同路径无法成二标签，此前为无效操作）
          [$t('ctx.compareWith'), () => {
            void import('@tauri-apps/plugin-dialog')
              .then(({ open: openDialog }) => openDialog({ multiple: false }))
              .then(b => {
                if (b) ctx.openCompare(path, b as string);
              })
              .catch(err => flash($tf('err.openFail', errorText(err))));
          }]
        );
        // 磁盘路径操作只对真实文件标签成立；草稿 / 对比 / 日志尾随等伪标签没有可复制的路径或可定位的文件
        items.push('sep', ...ctx.chrome.pathMenuItems(path));
        items.push([$t('ctx.openWith'), () => void openWithDefault(path).catch(err => flash($tf('err.openSysFail', errorText(err))))]);
      }
      if (isText) items.push([$t('ctx.newlineConvert'), () => ctx.openNlConvertDialog(path)]);
      ctx.chrome.menu(items, x, y);
    },
  };
}
