import { parseError } from '../common/errors';
import { documentDir, homeDir } from '@tauri-apps/api/path';
import { migrateLegacySettings, WYSIWYG_LIMIT } from '../common/mode';
import { DEFAULT_SETTINGS, cliTakeMissing, fileStat, loadSession, onCliOpen, onCliMissing, cliTakePending, protectionList, RETIRED_SETTING_KEYS, saveSession, setSaveDefaults, settingsLoad, traySetLanguage, windowReady, type Settings, type SessionState } from '../common/ipc';
import { dlgAlert, flash, normalizeTheme } from './chrome';
import { applyLangFromSettings, t as $t, tf as $tf, getLang } from '../common/i18n';
import { logStartupFailure } from '../common/startup-log';
import { normLocal, dirOf, isRealFilePath } from '../common/paths';
import type { Workbench } from './app';
const shellBridge = (globalThis as { __zieditTest?: Record<string, unknown> }).__zieditTest;

const FIRST_FRAME_WAIT_MS = 150;

// 与词典、设置和会话并行登记监听并判定路径。取走启动参数会让后端立刻改走单实例事件，
// 两路输入都必须等到恢复后才能改标签、目录或弹出提示，避免新标签被恢复覆盖。
function prepareCli(data: Promise<[Settings | null, SessionState | null, ...unknown[]]>) {
  let hasArguments = false;
  let current: Workbench | undefined;
  const queue: Array<(workbench: Workbench) => void> = [];
  function afterRestore(deliver: (workbench: Workbench) => void): void {
    if (current) deliver(current);
    else queue.push(deliver);
  }
  function openCliFiles(files: string[], initial = false): void {
    if (files.length) hasArguments = true;
    for (const f of files) {
      // Windows 盘符或 UNC 路径不可能以字面量 :数字 结尾，省一次 stat。
      // 其余平台允许该文件名，先查整串。惰性匹配避免把行号当作路径的一部分。
      const m = /^(.+?):(\d+)(?::(\d+))?$/.exec(f);
      if (m && /^[A-Za-z]:[\\/]|^\\\\[^\\]+\\[^\\]+/.test(m[1])) {
        afterRestore(w => void w.docs.openPath(m[1], Number(m[2])));
        continue;
      }
      void fileStat(f).then(
        st => {
          // 路径、偏好、会话均已确认即可并发加载预览代码，无需等词典与工作台挂载。
          // 实际打开仍在恢复之后，文件路由、大小与读取权限依旧由原流程核实。
          if (initial && files.length === 1 && !st?.isDir && st?.len <= WYSIWYG_LIMIT && /\.md$/i.test(f)) {
            void data.then(([settings, session]) => {
              if (settings?.mdDefaultMode === 'source' || session?.tabs?.length) return;
              return import('../markdown-view/pm/view');
            }).catch(err => console.warn('预览模块预加载失败', err));
          }
          afterRestore(w => void w.docs.openPath(f, undefined, st?.isDir === true));
        },
        () => afterRestore(w => void w.docs.openPath(m ? m[1] : f, m ? Number(m[2]) : undefined)),
      );
    }
  }
  function reportMissingCli(args: string[]): void {
    if (!args.length) return;
    hasArguments = true;
    afterRestore(() => dlgAlert($tf('cli.missingBody', args.join('\n')), $t('cli.missingTitle')));
  }
  let allowPreview = true;
  void data.then(([settings, session]) => {
    allowPreview = settings?.mdDefaultMode !== 'source' && !session?.tabs?.length;
  });
  const registered = Promise.allSettled([onCliOpen(openCliFiles), onCliMissing(reportMissingCli)]);
  const ready = registered.then(async results => {
    for (const result of results) if (result.status === 'rejected') console.warn('命令行监听注册失败', result.reason);
    await Promise.all([
      cliTakePending(allowPreview).then(files => {
        if (Array.isArray(files)) return openCliFiles(files, true);
        hasArguments = true;
        afterRestore(w => {
          const path = files.info.path;
          // 交付前可能已有恢复、转发或手动打开。只给空工作台的首次渲染使用，永不覆盖已有缓冲。
          if (w.state.store.tabs.length || w.state.settings.mdDefaultMode === 'source') {
            void w.docs.openPath(path);
          } else {
            void w.docs.openFileIntoTab(path, undefined, { preview: files });
          }
        });
      }).catch(err => console.warn('读取待打开文件失败', err)),
      cliTakeMissing().then(reportMissingCli).catch(err => console.warn('读取命令行缺失路径失败', err)),
    ]);
  });
  return {
    deliver(workbench: Workbench) {
      current = workbench;
      for (const deliver of queue.splice(0)) deliver(workbench);
    },
    async maybeWelcome(show: () => void) {
      // 双击文档时首屏必须可操作。保留一次性欢迎标记，留到普通启动时展示。
      await ready;
      if (!hasArguments) show();
    },
  };
}

export function prepareBoot() {
  const blocked = { settings: false, session: false };
  const data = Promise.all([
    settingsLoad().catch(err => {
      // 读取失败不等于「尚无设置」：标记后本会话不落盘（见 settingsSave）
      blocked.settings = true;
      console.warn('设置读取失败，本次运行的设置更改不写回', err);
      return {} as Settings;
    }),
    loadSession().catch(err => {
      if (parseError(err).code === 'SESSION_UNREADABLE') blocked.session = true;
      return null;
    }),
    homeDir().catch(() => 'C:\\'),
    documentDir().catch(() => null),
  ]);
  return { data, blocked, cli: prepareCli(data) };
}

export async function runBootSequence(workbench: Workbench, startup: ReturnType<typeof prepareBoot>): Promise<void> {
  // ---- lifecycle-guard：首帧渲染之后按需动态加载，降低启动期首屏解析体积 ----
  let lifecyclePromise: Promise<ReturnType<typeof import('./lifecycle-guard')['createLifecycleGuard']>> | null = null;
  const ensureLifecycle = () => {
    if (!lifecyclePromise) {
      lifecyclePromise = import('./lifecycle-guard')
        .then(({ createLifecycleGuard }) => createLifecycleGuard({
          get state() { return workbench.state; },
          get docs() { return workbench.docs; },
        }))
        .catch(err => {
          lifecyclePromise = null;
          throw err;
        });
    }
    return lifecyclePromise;
  };
  function showWelcomeOnce(): void { void ensureLifecycle().then(l => l.showWelcomeOnce()).catch(() => undefined); }
  async function checkCrashRecovery(): Promise<void> { return (await ensureLifecycle()).checkCrashRecovery(); }
  async function installCloseGuard(): Promise<void> { return (await ensureLifecycle()).installCloseGuard(); }
  // ---- 启动序列（各步独立容错：设置/会话损坏或非 Tauri 环境不阻断启动 异常处理） ----
  const [loadedSettings, loadedSession, loadedHome, loadedDocs] = await startup.data;
  workbench.state.settingsWriteBlocked = startup.blocked.settings;
  workbench.state.blockSessionWrite = startup.blocked.session;
  // 旧配置的一次性迁移：早期版本把出厂默认的「源码」与「深色表头」当成用户选择写进了设置文件——
  // 没有迁移标记的非空配置回正为渲染预览 + 柔和表头并落盘一次，此后永久尊重用户保存的选择。
  // 全新安装不为此专门写盘。
  // 旧版曾把图床访问凭据明文写进 settings.json：读取后立即从内存配置中剔除（凭据已归后端加密保险库），
  // 并触发一次不含该字段的落盘清理；此后前端配置不再持有凭据。
  // 读到的不是对象（历史坏文件：整份被写成字符串 / 标量）时按空配置起步——对原始值做 `in` 会抛
  // TypeError，启动序列就此中断、窗口停在空白。后端读取侧同样归一为空对象，这里是壳层的最后一道兜底。
  const legacySettings = (loadedSettings !== null && typeof loadedSettings === 'object' ? loadedSettings : {}) as Record<string, unknown>;
  const hadLegacyS3Credentials = 's3Credentials' in legacySettings;
  delete legacySettings.s3Credentials;
  const legacySettingsMigration = migrateLegacySettings(legacySettings);
  workbench.state.settings = { ...DEFAULT_SETTINGS, ...(legacySettings as Settings), ...legacySettingsMigration.settings };
  // 退役键读入即丢弃：这些设置项在 1.0.2 已下线（头部双布局、四项视觉开关、标尺与列标线），
  // 历史配置里的值既不生效也不再落盘——留在内存里只会被下一次保存原样写回磁盘。
  for (const key of RETIRED_SETTING_KEYS) delete (workbench.state.settings as Record<string, unknown>)[key];
  // 新增设置字段取值非法时回退默认，不把坏值写进后续保存。
  if (workbench.state.settings.cmpLayout !== 'side' && workbench.state.settings.cmpLayout !== 'unified') workbench.state.settings.cmpLayout = 'side';
  if (typeof workbench.state.settings.cmpWrap !== 'boolean') workbench.state.settings.cmpWrap = true;
  if (workbench.state.settings.docxPaper !== 'theme' && workbench.state.settings.docxPaper !== 'white') workbench.state.settings.docxPaper = 'theme';
  if (workbench.state.settings.newDocSaveMode !== 'current' && workbench.state.settings.newDocSaveMode !== 'fixed' && workbench.state.settings.newDocSaveMode !== 'system') workbench.state.settings.newDocSaveMode = 'current';
  if (workbench.state.settings.newDocSaveDir != null && typeof workbench.state.settings.newDocSaveDir !== 'string') workbench.state.settings.newDocSaveDir = null;
  if (typeof workbench.state.settings.newDocDirAsRoot !== 'boolean') workbench.state.settings.newDocDirAsRoot = false;
  if (typeof workbench.state.settings.mdFocusMode !== 'boolean') workbench.state.settings.mdFocusMode = false;
  if (typeof workbench.state.settings.mdTypewriterMode !== 'boolean') workbench.state.settings.mdTypewriterMode = false;
  // 数值 / 数组字段同理：坏值会让每次保存都因后端反序列化失败而报错（备份份数），或让标尺、自动保存失灵
  if (!Number.isInteger(workbench.state.settings.backupKeep) || (workbench.state.settings.backupKeep as number) < 0) workbench.state.settings.backupKeep = DEFAULT_SETTINGS.backupKeep;
  if (!Number.isFinite(workbench.state.settings.autoSaveSec) || (workbench.state.settings.autoSaveSec as number) < 0) workbench.state.settings.autoSaveSec = DEFAULT_SETTINGS.autoSaveSec;
  if (!Number.isFinite(workbench.state.settings.fontSize)) workbench.state.settings.fontSize = DEFAULT_SETTINGS.fontSize;
  // 列标线的列位同理：坏值会让标尺刻痕与竖线画到非法位置
  if (!Array.isArray(workbench.state.settings.columnMarkers)) workbench.state.settings.columnMarkers = [];
  else workbench.state.settings.columnMarkers = workbench.state.settings.columnMarkers.filter(n => Number.isFinite(n));
  if (typeof workbench.state.settings.showRuler !== 'boolean' && workbench.state.settings.showRuler !== undefined) workbench.state.settings.showRuler = true;
  if (typeof workbench.state.settings.showColumnMarkers !== 'boolean' && workbench.state.settings.showColumnMarkers !== undefined) workbench.state.settings.showColumnMarkers = false;
  // 皮肤键同理：已下线的键换成承接它的皮肤，未知值回退简洁白
  workbench.state.settings.theme = normalizeTheme(workbench.state.settings.theme);
  // 旧版本曾把 S3 凭据明文写入 settings.json；启动后立即用剔除凭据的配置重写一次。
  // 设置文件缺失时后端返回 null，这里同样按空配置处理。
  if (legacySettingsMigration.shouldPersist || hadLegacyS3Credentials) workbench.state.saveSettings(workbench.state.settings);
  setSaveDefaults({ backupKeep: workbench.state.settings.backupEnabled === false ? 0 : workbench.state.settings.backupKeep ?? 3 });
  //  语言真相源：settings.language 为准（localStorage 仅是启动早期缓存）；不一致时先等目标语种
  //  词典分片就位（applyLangFromSettings 内部 await ensureLang）再提交切换并重建，避免短暂直出键名；
  //  此处早于会话恢复与视图挂载，只需重建已挂载的 chrome/侧栏静态文案。分片失败时保持当前语种启动。
  try {
    if (await applyLangFromSettings(workbench.state.settings.language)) {
      workbench.chrome.mountChrome();
      workbench.chrome.mountSidebar();
      workbench.chrome.sbLayoutKey = '\u0000';
    }
  } catch (error) {
    logStartupFailure({ lang: workbench.state.settings.language ?? getLang(), stage: 'settings-resync', error }); // 词典分片加载失败：保持当前语种启动并记日志
  }
  // 未显式保存语言时，界面仍可能由系统/缓存探测为中文；托盘必须同步最终语言。
  if ('__TAURI_INTERNALS__' in window) void traySetLanguage(getLang()).catch(err => console.warn('tray_set_language', String(err)));
  workbench.state.applySavedTheme(workbench.state.settings);
  // 同上，仅供原生门禁（tests/gates/t054-probe.mjs）代跑「设置改变后立即生效」的核对：
  // 与设置面板保存走同一套应用逻辑（app-dialogs 的 save 回调），不新增产品行为。
  if (shellBridge) shellBridge.applyPreferences = (): void => {
    workbench.state.applySavedTheme(workbench.state.settings);
    workbench.actions.applyFontSize(workbench.state.settings.fontSize ?? 12);
    workbench.chrome.refreshViewCommands();
  };
  // 同上：让原生门禁能按 id 触发已注册的动作（如 view.minimap），与点菜单等价。
  if (shellBridge) shellBridge.runAction = (id: string): void => { workbench.actions.reg.run(id); };
  // 同上：让原生门禁能直接开一个对比标签以实测工具栏槽位，与「比较文件」选定两个文件后等价。
  if (shellBridge) shellBridge.openCompare = (a: string, b: string): void => { workbench.actions.openCompare(a, b); };
  // 同上：文件树根状态（根路径 + 是否显式指定），供壳层用例核对 ↑ 的关闭/上行结果。
  if (shellBridge) shellBridge.getTreeRoot = (): { root: string | null; explicit: boolean } => ({ root: workbench.state.localRoot, explicit: workbench.state.explicitRoot });
  workbench.actions.syncMdFontSize();
  workbench.actions.applyLineHlOverride(); // 当前行高亮色覆盖
  // 本地字体重注册：启动按 localFontPath 重注册；失败静默回退捆绑栈。
  // 注册完成即字体族落定：列标尺 / 列标线按新字体族失效重建（ruler 的格宽缓存键含字体族）
  if (workbench.state.settings.editorFont === 'local' && workbench.state.settings.localFontPath) {
    void workbench.actions.registerLocalFont(workbench.state.settings.localFontPath).then(ok => { if (ok) { workbench.actions.applyEditorFontOverride(); workbench.chrome.updateMarkers(); } });
  }
  try {
    const session = loadedSession ?? { tabs: [], activeIndex: 0 };
    if (workbench.state.store.restore(session) === 0) workbench.chrome.render();
    for (const tab of workbench.state.store.tabs) if (tab.wrap === true) workbench.state.wrapMap.set(tab.path, true); // 软换行按标签记忆，随会话恢复
    workbench.state.resetAssetScope();
    workbench.docs.bumpDraftSeqFromStore(); // 会话恢复后草稿序号取历史最大续排（防 Ctrl+N 撞号）
  } catch {
    workbench.chrome.render();
  }
  // 会话文件解密失败的提示放在首次渲染之后：状态栏提示区要先绑定，否则这条唯一的说明被直接丢弃
  if (workbench.state.blockSessionWrite) flash($t('err.sessionUnreadable'));
  if (workbench.state.oversizedDrafts > 0) flash($tf('draft.droppedTooLarge', workbench.state.oversizedDrafts));
  // 主窗以隐藏状态创建：设置、皮肤与会话恢复都落到位、工作台首屏排好版之后，才交给原生显示，
  // 启动过程不再先出现一段空白窗口。隐藏的 WebView 不出帧，requestAnimationFrame 可能一直不回调，
  // 与一个短超时竞速，先到者触发显示（原生侧另有超时兜底）。
  if ('__TAURI_INTERNALS__' in window) {
    void new Promise<void>(resolve => {
      const timer = setTimeout(resolve, FIRST_FRAME_WAIT_MS);
      requestAnimationFrame(() => { clearTimeout(timer); resolve(); });
    }).then(() => windowReady()).catch(err => console.warn('window_ready', String(err)));
  }
  window.addEventListener('beforeunload', () => {
    if (workbench.state.saveTimer) clearTimeout(workbench.state.saveTimer);
    if (workbench.state.blockSessionWrite) return;
    void saveSession(workbench.docs.captureDrafts(workbench.state.store.session()));
  });

  workbench.state.homeDirCached = loadedHome;
  workbench.state.docsDirCached = loadedDocs;
  // 目录跟随：会话恢复的活动标签决定树的根（默认收起）；无则空态
  const restored = workbench.state.store.active();
  if (restored && isRealFilePath(restored.path)) workbench.state.localRoot = normLocal(dirOf(restored.path));
  startup.cli.deliver(workbench);
  // ---- 崩溃恢复：上次异常退出 + 存在脏缓冲快照 → 恢复对话框 ----
  void checkCrashRecovery();
  // ---- 退出守卫：窗口关闭统一拦截（脏标签确认；全净则清快照放行） ----
  void installCloseGuard();
  void startup.cli.maybeWelcome(showWelcomeOnce);
  // 语法解析器按实际打开文件的语言按需加载，不再在启动后全量预热全部语言包抢占主线程。

  // Directory enumeration and recents are secondary startup work. Keep session
  // restore, CLI opens, recovery and the first usable window independent of them.
  const startupTree = (async () => {
    await workbench.chrome.rebuildTree();
    // 会话恢复不再 reveal 展开定位：自动跟随根默认收起，保持简洁首屏
  })();
  // 保护副本后台清理与待核对重启提醒：无 protection 目录时零写入、零弹窗。
  if ('__TAURI_INTERNALS__' in window) {
    void protectionList({ limit: 1 }).then(page => {
      if (page.needsReview) flash($t('protect.review'));
      else if (page.errors.length) flash($t('backend.protectionCleanupFailed'));
    }).catch(() => undefined);
  }
  void Promise.all([startupTree, workbench.chrome.refreshRecents()]).catch(err => console.warn('启动侧栏加载失败', err));
}
