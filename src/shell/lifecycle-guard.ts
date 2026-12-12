/**
 * 生命周期守卫：首启欢迎页、崩溃恢复对话框、退出守卫（ADR 015）。
 * - checkCrashRecovery：上次异常退出且存在脏缓冲快照 → 勾选恢复；恢复内容经文档会话的恢复挂起注入，仍走标准打开链。
 * - installCloseGuard：标题栏 × / 文件菜单退出 / Alt+F4 / 托盘「退出」四个入口收敛到 handleExitRequest 单一判决；
 *   有脏标签先过保存确认，任何 closeBehavior 都不越过这条安全底线；onCloseRequested 一律 preventDefault，destroy 只走 exitNow。
 * - showWelcomeOnce：一次性首启欢迎页。
 * 依赖方向：app → lifecycle-guard → common/ipc、shell/chrome；不 import 其它壳层模块。文档与会话状态一律经 ctx 注入的活绑定。
 */
import { listen } from '@tauri-apps/api/event';
import { fileStat, saveSession, recoveryList, recoveryRead, recoveryDiscard, recoveryClear, trayAvailable, type RecoveryItem, type TabState, type SessionState, type Settings } from '../common/ipc';
import { dlgAlert, brandSvg, flash, overlayDialog, type OverlayMask } from './chrome';
import { closeActionFor } from './autosave';
import { errorText, t as $t, tf as $tf } from '../common/i18n';
import { fmtSize } from '../common/format';
import { dirOf } from '../common/paths';
import { effectiveCloseAction } from './close-behavior';
import type { SessionField, SourceBuffers } from './document-session';
import type { ViewMode } from '../common/mode';
import { TabStore } from '../common/state';

// ---- ctx 类型（依据 app.ts 的注入字面量生成，成员随拆分自动更新；改名/收窄请改 app.ts 的绑定）----
export interface LifecycleGuardCtx {
  activeTab: () => TabState | null;
  blockSessionWrite: boolean;
  captureDrafts: (session: SessionState) => SessionState;
  currentViewKey: string;
  dirtyPaths: SessionField<"dirty">;
  editorBuffers: SourceBuffers;
  modeMap: Map<string, ViewMode>;
  newDraft: (content?: string) => void;
  openPath: (path: string, line?: number, isDir?: boolean, opts?: { syncTree?: boolean }) => Promise<void>;
  recoveryPending: SessionField<"recovery">;
  saveDirtyTab: (path: string) => Promise<boolean>;
  saveTimer: ReturnType<typeof setTimeout> | undefined;
  settings: Settings;
  settingsSave: (s?: Settings | Record<string, unknown>) => void;
  store: TabStore;
}
// ---- ctx 类型结束 ----
export function createLifecycleGuard(ctx: LifecycleGuardCtx) {
  /** 首启欢迎页（一次性）——品牌标 + 三条亮点 + 开始使用 */
  function showWelcomeOnce(): void {
    if (import.meta.env.MODE === 'test') return;
    const KEY = 'ZiEdit-welcomed-v2';
    try {
      if (localStorage.getItem(KEY)) return;
      localStorage.setItem(KEY, '1');
    } catch {
      return; // localStorage 不可用（极端隐私模式）不打扰启动
    }
    const body = document.createElement('div');
    body.className = 'welcome-box';
    const logo = document.createElement('span');
    logo.className = 'welcome-logo';
    logo.innerHTML = brandSvg();
    body.appendChild(logo);
    const h = document.createElement('h3');
    h.textContent = $t('welcome.title');
    body.appendChild(h);
    const p = document.createElement('p');
    p.textContent = $t('welcome.p1');
    body.appendChild(p);
    const ul = document.createElement('ul');
    for (const k of ['welcome.li1', 'welcome.li2', 'welcome.li3', 'welcome.li4']) {
      const li = document.createElement('li');
      li.textContent = $t(k);
      ul.appendChild(li);
    }
    body.appendChild(ul);
    const row = document.createElement('div');
    row.className = 'ov-row';
    const ok = document.createElement('button');
    ok.className = 'dlg-btn primary';
    ok.textContent = $t('welcome.start');
    ok.addEventListener('click', () => (ok.closest('.ov-mask') as OverlayMask | null)?.close());
    row.appendChild(ok);
    body.appendChild(row);
    document.body.appendChild(overlayDialog($t('welcome.title'), body, () => void 0));
  }
  /** 恢复检查：读快照列表，异常退出且非空时弹对话框（逐项勾选/全选/全部丢弃） */
  async function checkCrashRecovery(): Promise<void> {
    let list: { crashed: boolean; items: RecoveryItem[] } | null = null;
    try {
      list = await recoveryList();
    } catch (error) {
      if ('__TAURI_INTERNALS__' in window) dlgAlert($tf('rec.failed', errorText(error)));
      return; // 非 Tauri 环境（纯浏览器 dev）无恢复通道
    }
    if (!list || !list.crashed || list.items.length === 0) return;
    const checks = new Map<string, boolean>(list.items.map(it => [it.key, !it.error]));
    const body = document.createElement('div');
    body.className = 'ov-body';
    const info = document.createElement('p');
    info.style.cssText = 'color:var(--muted);font-size:12px';
    info.textContent = $t('rec.intro');
    body.appendChild(info);
    for (const it of list.items) {
      const label = document.createElement('label');
      label.style.cssText = 'display:flex;align-items:center;gap:8px;padding:4px 0;cursor:pointer';
      const cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.checked = !it.error;
      cb.disabled = !!it.error;
      cb.addEventListener('change', () => checks.set(it.key, cb.checked));
      const name = document.createElement('span');
      name.textContent = it.draft ? $tf('rec.draftItem', new Date(it.ts).toLocaleTimeString()) : it.key.split(/[\\/]/).pop() ?? it.key;
      const meta = document.createElement('span');
      meta.style.cssText = 'color:var(--faint);font-size:11px';
      meta.textContent = `${fmtSize(it.bytes)} · ${new Date(it.ts).toLocaleTimeString()}`;
      label.append(cb, name, meta);
      if (it.error) {
        meta.textContent = $tf('rec.unreadable', it.error);
        meta.style.color = 'var(--c-red)';
      }
      label.title = it.key;
      body.appendChild(label);
    }
    const row = document.createElement('div');
    row.style.cssText = 'display:flex;gap:8px;justify-content:flex-end;margin-top:12px';
    let dlgMask: OverlayMask | null = null;
    const mk = (labelKey: string, primary: boolean, fn: () => void) => {
      const b = document.createElement('button');
      b.className = 'dlg-btn' + (primary ? ' primary' : '');
      b.textContent = $t(labelKey);
      b.addEventListener('click', () => {
        dlgMask?.close();
        fn();
      });
      row.appendChild(b);
    };
    mk('rec.discardAll', false, () => {
      void recoveryDiscard(list.items.map(i => i.key)).catch(() => void 0);
    });
    mk('rec.restore', true, () => {
      void (async () => {
        const picked = list.items.filter(i => !i.error && checks.get(i.key));
        void recoveryDiscard(list.items.filter(i => !i.error && !checks.get(i.key)).map(i => i.key)).catch(() => void 0);
        const failures: string[] = [];
        for (const it of picked) {
          try {
            const rec = await recoveryRead(it.key);
            if (!rec) throw new Error($t('rec.missing'));
            // 分岔双保险：除记录自带的 draft 标志外，key 形态（draft://）同样判草稿——
            // 存量快照里可能已有 draft 标志失真的记录（见 maybeRenderView 的
            // writeSnapshot 注释），按 key 兜底让这些记录也能恢复成草稿而不是
            // 拿伪路径去 open_file（E1001 / os error 123）
            if (it.draft || it.key.startsWith('draft://')) {
              ctx.newDraft(rec.content);
              // 恢复出来的草稿按「未保存」起步：带上草稿正文并标脏，否则它看起来已保存，
              // 关标签 / 关窗口都不提示就丢掉刚恢复的文字
              {
                const restored = ctx.store.active();
                if (restored?.path.startsWith('draft://')) {
                  restored.draftContent = rec.content;
                  ctx.dirtyPaths.set(restored.path, true);
                }
              }
              void recoveryDiscard([it.key]).catch(() => void 0); // 恢复即弃旧草稿快照，防下次崩溃重复出现
              continue;
            }
            const st = await fileStat(it.key).catch(() => null);
            // 快照基线缺失（0=写入时未取到元信息）不误报「磁盘已变化」
            const known = rec.mtime > 0 && rec.len > 0;
            const diskChanged = !st || (known && (st.modifiedMs !== rec.mtime || st.len !== rec.len));
            ctx.recoveryPending.set(it.key, { content: rec.content, diskChanged });
            // 恢复出来的内容立即标脏：本标签的挂载可能被循环里下一次打开作废（没走到「消费快照并标脏」那一步），
            // 否则它看起来是干净的——关闭 / 退出不提示，还会顺手删掉刚恢复的快照
            ctx.dirtyPaths.set(it.key, true);
            ctx.editorBuffers.delete(it.key); // 快照优先于会话恢复时已挂载/缓存的磁盘文本
            ctx.modeMap.set(it.key, 'edit'); // 恢复内容必须落进可编辑面——表格/流式形态不消费 pending 会静默丢恢复（超 10MB 仍回查看面，属能力边界）
            if (ctx.activeTab()?.path === it.key) ctx.currentViewKey = '\u0000recovery';
            // 打开（打开即编辑路径会把 modeMap 置 edit；恢复内容经 recoveryPending 注入缓冲并标脏）
            try {
              await ctx.openPath(it.key, undefined, false, { syncTree: false });
              if (!ctx.store.tabs.some((tab: TabState) => tab.path === it.key)) throw new Error($t('rec.openFailed'));
            } catch {
              // 打不开原路径（文件被移走 / 打开链失败）：退出时后端会无条件清快照，
              // 报失败等于丢数据——把快照内容退回草稿标签保住，与上方草稿分支同一收口。
              ctx.recoveryPending.delete(it.key);
              ctx.modeMap.delete(it.key);
              ctx.newDraft(rec.content);
              const restored = ctx.store.active();
              if (restored?.path.startsWith('draft://')) {
                restored.draftContent = rec.content;
                ctx.dirtyPaths.set(restored.path, true);
              }
              void recoveryDiscard([it.key]).catch(() => void 0); // 内容已落草稿，弃旧快照防下次崩溃重复出现
              continue;
            }
          } catch (error) {
            if (it.key.startsWith('draft://') || !ctx.store.tabs.some((tab: TabState) => tab.path === it.key)) {
              ctx.recoveryPending.delete(it.key);
              ctx.dirtyPaths.delete(it.key);
            }
            failures.push(`${it.key}: ${errorText(error)}`);
          }
        }
        if (failures.length) dlgAlert($tf('rec.failed', failures.join('\n')));
        else if (picked.length) flash($t('rec.restored'));
      })();
    });
    body.appendChild(row);
    dlgMask = overlayDialog($t('rec.title'), body, () => void 0);
    document.body.appendChild(dlgMask);
  }
  /** 退出守卫（ADR 015）：标题栏 × / 文件菜单退出 / Alt+F4 / 托盘「退出」
   *  四个入口全部收敛到 handleExitRequest 单一守卫；托盘 Quit 在无脏文件时强制退出——
   *    有脏标签 → 多文件脏标签清单（勾选保存/放弃全部/取消），任何 closeBehavior 都先走这条（安全底线）；
   *    无脏 → effectiveCloseAction：exit → 退出流；tray → window.hide()（不清快照，进托盘不是退出）；
   *           ask 无记忆 → 「退出 / 最小化到托盘」选择框（带记住勾选，勾选写 rememberedCloseAction）。
   *  onCloseRequested 一律 preventDefault，destroy 全走本守卫 exitNow（防前端 API 自行 destroy
   *  与本判决双轨；capabilities 已含 allow-destroy/allow-hide 补齐）。
   *  托盘侧只 emit('ziedit://tray-quit') 不自行退出（Rust 不成为第二判决点）。 */
  async function installCloseGuard(): Promise<void> {
    if (!('__TAURI_INTERNALS__' in window)) return;
    try {
      const { getCurrentWindow } = await import('@tauri-apps/api/window');
      const dirtyTabList = (): TabState[] => ctx.store.tabs.filter((t: TabState) => ctx.dirtyPaths.get(t.path) === true);
      /** 会话写失败后的出口选择：如实说明后果，由用户决定——仍要退出（丢的只是「下次恢复标签列表」）
       *  或留下排除原因。 */
      const confirmExitWithoutSession = (reason: string): Promise<boolean> =>
        new Promise(resolve => {
          const body = document.createElement('div');
          body.className = 'ov-body';
          const p = document.createElement('p');
          p.textContent = $tf('exit.sessionSaveFail', reason);
          body.appendChild(p);
          const row = document.createElement('div');
          row.style.cssText = 'display:flex;gap:8px;justify-content:flex-end;margin-top:12px';
          let dlgMask: OverlayMask | null = null;
          const mk = (labelKey: string, primary: boolean, value: boolean) => {
            const b = document.createElement('button');
            b.className = 'dlg-btn' + (primary ? ' primary' : '');
            b.textContent = $t(labelKey);
            b.addEventListener('click', () => {
              // 先记下用户的选择再关窗：overlayDialog 的 close() 会同步触发 onClose（按「取消」处理），
              // 顺序反了的话「仍要退出」会被先到的取消覆盖
              resolve(value);
              dlgMask?.close();
            });
            row.appendChild(b);
          };
          mk('exit.exitAnyway', true, true);
          mk('common.cancel', false, false);
          body.appendChild(row);
          dlgMask = overlayDialog($t('exit.sessionFailTitle'), body, () => resolve(false));
          document.body.appendChild(dlgMask);
        });
      /** 真正退出：内存 pending 与盘上快照一并清（与 closeTabGuarded 同一模式），再 destroy。
       *  会话只是便利性数据：写不成（配置目录只读、磁盘满、文件被占用）也不能把用户锁在窗口里——
       *  saveSession 一失败也必须 destroy，否则只能强杀进程（下次启动还被当成异常退出），状态栏只闪一条原始错误串。 */
      const exitNow = (): void => {
        if (ctx.saveTimer) clearTimeout(ctx.saveTimer);
        const session = ctx.captureDrafts(ctx.store.session());
        const leave: Promise<boolean> = ctx.blockSessionWrite ? Promise.resolve(true) : saveSession(session)
          .then(() => true, async error => {
            console.warn('Session save failed on exit', error);
            return confirmExitWithoutSession(errorText(error));
          });
        // 崩溃恢复快照在会话写结算之后才清：正常退出必须清（否则下次启动被当成异常退出），
        // 但会话没写成、用户又选择留下时，不能先把快照和内存 pending 清掉。
        void leave.then(async go => {
          if (!go) return;
          for (const t of dirtyTabList()) ctx.recoveryPending.delete(t.path);
          await recoveryClear().catch(() => undefined);
          await getCurrentWindow().destroy();
        }).catch(error => flash(errorText(error)));
      };
      // 系统托盘可用性启动时问一次：没有托盘的桌面上窗口一藏就找不回来，关闭一律按退出走。
      // 命令缺失或调用失败按「有托盘」处理，保持既有行为。
      let hasTray = true;
      void Promise.resolve().then(() => trayAvailable()).then(available => { hasTray = available; }, () => undefined);
      const hideToTray = (): void => {
        // 没有系统托盘就不藏窗口：藏了找不回来。改走退出流
        if (!hasTray) { exitNow(); return; }
        void getCurrentWindow().hide().catch(() => void 0);
      };
      /** 关闭方式选择框（ask 且无记忆时） */
      const showAskCloseDialog = (): void => {
        const body = document.createElement('div');
        body.className = 'ov-body';
        const p = document.createElement('p');
        p.textContent = $t('exit.askMsg');
        body.appendChild(p);
        const rememberRow = document.createElement('label');
        rememberRow.style.cssText = 'display:flex;align-items:center;gap:8px;margin-top:10px;cursor:pointer';
        const rememberCb = document.createElement('input');
        rememberCb.type = 'checkbox';
        const rememberTxt = document.createElement('span');
        rememberTxt.textContent = $t('exit.remember');
        rememberRow.append(rememberCb, rememberTxt);
        body.appendChild(rememberRow);
        const row = document.createElement('div');
        row.style.cssText = 'display:flex;gap:8px;justify-content:flex-end;margin-top:12px';
        let dlgMask: OverlayMask | null = null;
        const mk = (labelKey: string, primary: boolean, fn: () => void) => {
          const b = document.createElement('button');
          b.className = 'dlg-btn' + (primary ? ' primary' : '');
          b.textContent = $t(labelKey);
          b.addEventListener('click', () => {
            dlgMask?.close();
            fn();
          });
          row.appendChild(b);
        };
        const apply = (action: 'exit' | 'tray'): void => {
          if (rememberCb.checked) {
            ctx.settings = { ...ctx.settings, rememberedCloseAction: action };
            void ctx.settingsSave(ctx.settings as Record<string, unknown>);
          }
          if (action === 'exit') exitNow();
          else hideToTray();
        };
        mk('common.cancel', false, () => void 0);
        mk('exit.toTray', false, () => apply('tray'));
        mk('exit.exitNow', true, () => apply('exit'));
        body.appendChild(row);
        dlgMask = overlayDialog($t('exit.askTitle'), body, () => void 0);
        document.body.appendChild(dlgMask);
      };
      /** 多文件脏标签清单：勾选保存（默认全选）/ 放弃全部 / 取消 */
      let exitDialogOpen = false; // 连点关闭按钮不叠出多个退出对话框，也避免对同一标签并发保存
      const showDirtyExitDialog = (): void => {
        if (exitDialogOpen) return;
        exitDialogOpen = true;
        const dirtyTabs = dirtyTabList();
        if (closeActionFor(dirtyTabs.length > 0, ctx.settings.closeAutoSave) === 'save') {
          void (async () => {
            for (const tab of dirtyTabs) {
              if (closeActionFor(true, true, await ctx.saveDirtyTab(tab.path)) !== 'close') { exitDialogOpen = false; return; } // 保存没成：守卫复位，下次点关闭还能再试
            }
            exitNow();
          })();
          return;
        }
        const checks = new Map<string, boolean>(dirtyTabs.map((t: TabState) => [t.path, true]));
        const body = document.createElement('div');
        body.className = 'ov-body';
        const hint = document.createElement('p');
        hint.style.cssText = 'color:var(--muted);font-size:12px';
        hint.textContent = $t('exit.dirtyHint');
        body.appendChild(hint);
        for (const t of dirtyTabs) {
          const label = document.createElement('label');
          label.style.cssText = 'display:flex;align-items:center;gap:8px;padding:4px 0;cursor:pointer';
          const cb = document.createElement('input');
          cb.type = 'checkbox';
          cb.checked = true;
          cb.addEventListener('change', () => checks.set(t.path, cb.checked));
          const name = document.createElement('span');
          name.textContent = t.path.split(/[\\/]/).pop() ?? t.path;
          const meta = document.createElement('span');
          meta.style.cssText = 'color:var(--faint);font-size:11px';
          meta.textContent = dirOf(t.path);
          label.append(cb, name, meta);
          label.title = t.path;
          body.appendChild(label);
        }
        const row = document.createElement('div');
        row.style.cssText = 'display:flex;gap:8px;justify-content:flex-end;margin-top:12px';
        let dlgMask: OverlayMask | null = null;
        const mk = (labelKey: string, primary: boolean, fn: () => void) => {
          const b = document.createElement('button');
          b.className = 'dlg-btn' + (primary ? ' primary' : '');
          b.textContent = $t(labelKey);
          b.addEventListener('click', () => {
            dlgMask?.close();
            fn();
          });
          row.appendChild(b);
        };
        mk('common.cancel', false, () => void 0);
        mk('exit.discardExit', false, exitNow);
        mk('exit.saveChecked', true, () => {
          void (async () => {
            for (const t of dirtyTabs.filter((x: TabState) => checks.get(x.path))) {
              const ok = await ctx.saveDirtyTab(t.path);
              if (!ok) {
                flash($tf('save.failQuit', t.path.split(/[\\/]/).pop() ?? t.path));
                return; // 保存失败/取消另存：中止退出，标签保留（已保存的照常生效）
              }
            }
            exitNow();
          })();
        });
        body.appendChild(row);
        dlgMask = overlayDialog($t('exit.dirtyTitle'), body, () => { exitDialogOpen = false; });
        document.body.appendChild(dlgMask);
      };
      const handleExitRequest = (fromTrayQuit = false): void => {
        if (dirtyTabList().length > 0) {
          showDirtyExitDialog();
          return;
        }
        ctx.recoveryPending.clear(); // 全净：内存 pending 清空（盘上快照由 exitNow 清；tray 分支保留快照继续节拍）
        // 托盘 Quit 是明确的退出命令，不能套用点 × 时的托盘偏好。
        if (fromTrayQuit) {
          exitNow();
          return;
        }
        const action = effectiveCloseAction(ctx.settings.closeBehavior, ctx.settings.rememberedCloseAction, hasTray);
        if (action === 'exit') exitNow();
        else if (action === 'tray') hideToTray();
        else showAskCloseDialog();
      };
      await getCurrentWindow().onCloseRequested(e => {
        e.preventDefault(); // 判决统一在本守卫（exitNow 自行 destroy），防与前端 API 自行 destroy 双轨
        handleExitRequest();
      });
      // 托盘「退出」保留脏文件守卫，但对干净窗口强制退出。
      void listen('ziedit://tray-quit', () => handleExitRequest(true));
    } catch {
      /* 非 Tauri 环境无窗口 API */
    }
  }

  return {
    showWelcomeOnce, checkCrashRecovery, installCloseGuard,
  };
}
