/**
 * 应用级对话框与界面语言：关于 / 规范化另存 / 图床专项设置 / 通用设置面板 / 备份目录 / 语言切换。
 * - openSettings 只负责把设置面板的回调接到壳层（保存后同步只读、主题、字体、标尺与树，再按需重建界面）；
 *   面板自身的控件与收集在 shell/settings.ts。
 * - switchLanguage：就地重建菜单/工具栏、侧栏与视图（无页面重载）；设置面板开着时切换语言后重新打开。
 * - 图床凭据归后端用户级加密保险库：弹窗只提交一次 AK/SK 并立即清空输入框，界面仅回显脱敏状态；
 *   配置与凭据严格串行保存（先 settingsSave 落盘，再 s3CredentialsSave），上传与取图零密钥透传。
 * 依赖方向：app → app-dialogs → shell/settings、shell/chrome、common/ipc；不 import 其它壳层模块。状态一律经 ctx 注入的活绑定。
 */
import { openSettingsDialog, type SettingsDialogContext, type SettingsFormDraft, type SettingsGroupId } from './settings';
import { open as openDialog } from '@tauri-apps/plugin-dialog';
import {
  backupEnsureDir, backupStats, logOpenDir, logStats,
  revealInDir, s3CredentialsClear, s3CredentialsSave, s3CredentialsStatus, s3TestConnection,
  setSaveDefaults, settingsSave as settingsSaveRaw, traySetLanguage, type Settings, type TabState,
} from '../common/ipc';
import { writeClipboardText } from '../common/clipboard';
import { endpointProblem, findPreset, publicBaseUrlProblem, regionAfterPresetSwitch, S3_PROVIDER_PRESETS, type S3ProviderTemplate } from '../markdown-view/s3-presets';
import { brandSvg, closeTopOverlay, flash, overlayDialog, type OverlayMask } from './chrome';
import { ensureLang, errorText, t as $t, tf as $tf, getLang, setLang, type Lang } from '../common/i18n';
import { isRealFilePath } from '../common/paths';
import { fmtSize } from '../common/format';
import type { TextView as TextViewT } from '../text-view/view';
import type { EditView as EditViewT } from '../text-view/edit';
import type { CsvView as CsvViewT } from '../csv-view/table';
import type { CompareView as CompareViewT } from '../compare-view/view';
import type { ImageView as ImageViewT } from '../image-view/view';
import type { PdfView } from '../pdf-view/view';
import type { RichDocxView as RichDocxViewT } from '../docx-rich/view';
import { SidebarCtl } from './sidebar';
import { FileTree } from '../file-tree/tree';
import type { MarkdownSurface as MarkdownSurfaceT } from '../markdown-view/pm/view';

// ---- ctx 类型（依据 app.ts 的注入字面量生成，成员随拆分自动更新；改名/收窄请改 app.ts 的绑定）----
export interface AppDialogsCtx {
  EditView: import('./view-modules').ViewModules['EditView'];
  RichDocxView: import('./view-modules').ViewModules['RichDocxView'];
  activeTab: () => TabState | null;
  applyFontSize: (n: number) => void;
  /** 列标线列位 / 字号变更后重建标尺与列标线。 */
  updateMarkers: () => void;
  applyLineHlOverride: () => void;
  applySavedTheme: (s: Settings) => void;
  currentMarkdown: MarkdownSurfaceT | undefined;
  currentView: TextViewT | EditViewT | CsvViewT | CompareViewT | ImageViewT | PdfView | RichDocxViewT | null;
  currentViewKey: string;
  ensurePanels: typeof import('./view-modules').ensurePanels;
  importLocalFont: () => Promise<void>;
  mountChrome: () => void;
  mountSidebar: () => void;
  openExternalUrl: (url: string) => void;
  openFontPopover: () => void;
  rebuildTree: () => Promise<void>;
  refreshRecents: () => Promise<void>;
  refreshViewCommands: () => void;
  render: () => void;
  renderOutlineInto: (host: HTMLElement) => Promise<void>;
  renderStatus: () => void;
  sbLayoutKey: string;
  settings: Settings;
  settingsSave: (s?: Settings | Record<string, unknown>) => void;
  /** 启动时设置文件读取失败：内存里是默认值，任何直接落盘的路径都不得写回（会覆盖磁盘上的真实设置） */
  settingsWriteBlocked: boolean;
  sidebarCtl: SidebarCtl;
  tabLock: Set<string>;
  tree: FileTree | null;
}
// ---- ctx 类型结束 ----
export function createAppDialogs(ctx: AppDialogsCtx) {
  /** 设置面板开着时切换语言：重建后重新打开，不把用户扔出设置 */
  let reopenSettings = false;
  // 语言请求代次与在途目标：switchLanguage 用代次令作废过期分片，pendingLangTarget 供设置面板
  // 判断「最后请求的语言」（在途请求没落地前，再次选择同一目标也要照常发起，不能按当前语言忽略）
  let langRequestSeq = 0;
  let pendingLangTarget: Lang | undefined;
  /** 切语言前序列化的设置表单草稿：重建对话框时恢复未保存值与原分组。 */
  let pendingSettingsDraft: SettingsFormDraft | undefined;

  /** 版本号：Tauri 运行时读取（打包值为 tauri.conf.json 注入），Web/异常回退构建期注入 */
  async function appVersion(): Promise<string> {
    if ('__TAURI_INTERNALS__' in window) {
      try {
        const { getVersion } = await import('@tauri-apps/api/app');
        return await getVersion();
      } catch {
        /* 回退构建期值 */
      }
    }
    return __APP_VERSION__;
  }
  /** 关于对话框 `AboutDialog`：图标/名称/版本/简介/标识符/版权/日志入口。
   *  版本口径：「版本 · 渠道 · 构建 SHA」——构建日期不展示；
   *  版本号点击→下载安装包页（GitHub Releases），渠道标记点击→GitHub 仓库首页，
   *  构建 SHA 保持纯文本（溯源标识，非链接）。 */
  async function openAboutDialog(): Promise<void> {
    const body = document.createElement('div');
    body.className = 'about-box';
    const logo = document.createElement('span');
    logo.className = 'about-logo';
    // 品牌标三处统一（标题栏/关于/欢迎页同一 16 栅格版，icons/icon-master.svg）
    logo.innerHTML = brandSvg();
    const name = document.createElement('div');
    name.className = 'about-name';
    name.textContent = 'ZiEdit';
    const ver = document.createElement('div');
    ver.className = 'about-ver';
    const version = await appVersion();
    const channel = $t(__BUILD_CHANNEL__ === 'release' ? 'about.channelRelease' : 'about.channelDev');
    const inline = (text: string, url: string, ariaLabel: string): HTMLButtonElement => {
      const el = document.createElement('button');
      el.type = 'button';
      el.className = 'about-inline-link';
      el.textContent = text;
      // 只保留无障碍标签（读屏用，不可见）：版本/渠道点开即跳转，
      // 不显示任何悬停文字提示（title 会经自定义提示层弹出说明）。
      el.setAttribute('aria-label', ariaLabel);
      el.addEventListener('click', () => ctx.openExternalUrl(url));
      return el;
    };
    // 整个「版本 1.0.2」都可点（不只点数字）。
    // 构建 SHA 只作纯文本溯源标识；版本/渠道行也不再附悬停提示。
    ver.append(
      inline($t('about.versionLabel') + ' ' + version, 'https://github.com/sylx-c/ZiEdit/releases', $t('about.versionDlTip')),
      document.createTextNode(' · '),
      inline(channel, 'https://github.com/sylx-c/ZiEdit', $t('about.channelHomeTip')),
      document.createTextNode(' · '),
      (() => {
        const sha = document.createElement('span');
        sha.textContent = __GIT_SHA__;
        return sha;
      })(),
    );
    const tag = document.createElement('div');
    tag.className = 'about-tag';
    tag.textContent = $t('about.tagline');
    const sep = document.createElement('div');
    sep.className = 'about-sep';
    const idf = document.createElement('div');
    idf.className = 'about-meta';
    idf.textContent = $tf('about.identifier', 'dev.ziedit.app');
    const cr = document.createElement('div');
    cr.className = 'about-meta about-copy';
    cr.append(document.createTextNode($t('about.copyright')));
    const site = document.createElement('button');
    site.type = 'button';
    site.className = 'about-link';
    site.textContent = $t('about.website');
    site.title = 'https://sylx-c.github.io/ZiEdit/';
    site.addEventListener('click', () => ctx.openExternalUrl(site.title));
    const github = document.createElement('button');
    github.type = 'button';
    github.className = 'about-github';
    github.title = 'https://github.com/sylx-c/ZiEdit';
    github.setAttribute('aria-label', $t('about.github'));
    // Octicons mark-github 16，primer/octicons v19.19.0，MIT，Copyright (c) 2025 GitHub Inc.
    github.innerHTML = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 0c4.42 0 8 3.58 8 8a8.013 8.013 0 0 1-5.45 7.59c-.4.08-.55-.17-.55-.38 0-.27.01-1.13.01-2.2 0-.75-.25-1.23-.54-1.48 1.78-.2 3.65-.88 3.65-3.95 0-.88-.31-1.59-.82-2.15.08-.2.36-1.02-.08-2.12 0 0-.67-.22-2.2.82-.64-.18-1.32-.27-2-.27-.68 0-1.36.09-2 .27-1.53-1.03-2.2-.82-2.2-.82-.44 1.1-.16 1.92-.08 2.12-.51.56-.82 1.28-.82 2.15 0 3.06 1.86 3.75 3.64 3.95-.23.2-.44.55-.51 1.07-.46.21-1.61.55-2.33-.66-.15-.24-.6-.83-1.23-.82-.67.01-.27.38.01.53.34.19.73.9.82 1.13.16.45.68 1.31 2.69.94 0 .67.01 1.3.01 1.49 0 .21-.15.45-.55.38A7.995 7.995 0 0 1 0 8c0-4.42 3.58-8 8-8Z"/></svg>';
    github.addEventListener('click', () => ctx.openExternalUrl(github.title));
    cr.append(github, site);
    body.append(logo, name, ver, tag, sep, idf, cr);
    if ('__TAURI_INTERNALS__' in window) {
      // 本地运行日志：当前占用 + 打开目录（清空入口留在设置页）
      const logs = document.createElement('div');
      logs.className = 'about-logs-box';
      const logsInfo = document.createElement('div');
      logsInfo.className = 'about-meta about-logs-size';
      const logActions = document.createElement('div');
      logActions.className = 'ov-row';
      const openLogs = document.createElement('button');
      openLogs.className = 'dlg-btn about-logs';
      openLogs.textContent = $t('set.openLogDir');
      const refreshLogs = (): void => {
        void logStats().then(stats => {
          logsInfo.textContent = $tf('set.logSize', fmtSize(stats.totalBytes));
        }).catch(err => flash($tf('err.openLogDirFail', errorText(err))));
      };
      openLogs.addEventListener('click', () => {
        void logOpenDir().then(dir => revealInDir(dir)).catch(err => flash($tf('err.openLogDirFail', errorText(err))));
      });
      logActions.append(openLogs);
      logs.append(logsInfo, logActions);
      body.append(logs);
      refreshLogs();
    }
    document.body.appendChild(overlayDialog($t('act.about'), body, () => void 0));
  }
  /** 独立规范化另存（增补 闭环的单文件入口；对话框与对比视图共享 panels.normalizeSaveDialog） */
  function openNormalizeDialog(): void {
    const tab = ctx.activeTab();
    if (!tab || !isRealFilePath(tab.path)) return;
    void ctx.ensurePanels().then((m: typeof import('./panels')) => m.normalizeSaveDialog({ path: tab.path, title: $tf('st.normSaveTitle', tab.path), flash, isReadOnly: () => ctx.settings.readOnlyMode === true }));
  }
  /** 界面语言切换：词典分片就位并成功后才提交（就地重建 chrome（菜单/工具栏）、侧栏与视图，无页面重载）。
   *  慢分片保护：以「最后请求的语言」为准——期间又发起的语言请求会作废本请求，只有最新请求可以
   *  提交设置、关闭弹层与重建界面（过期分片晚到不得覆盖用户最后一次选择）。
   *  请求绑定发起它的面板实例（requirePanel）：面板关闭（取消 / Esc / 换弹层）后晚到的分片被作废，
   *  不得关闭别的弹层、不得用旧草稿重开设置。
   *  加载失败：不切界面、不重开设置面板；设置面板经 onSettled 恢复下拉。原设置原样保留（语言只在
   *  成功提交点落盘），提示失败但不切界面。 */
  interface LangSwitchRequest {
    /** 成功提交点：语言落盘、草稿暂存等只在这里发生（失败路径不触碰任何持久状态） */
    onReady?: () => void;
    /** 发起面板仍挂载才可提交：返回 false 时静默作废请求 */
    requirePanel?: () => boolean;
    /** 成功重建前再采集当前草稿（以面板此刻的表单为准，不用发起切换那一刻的旧快照） */
    takeDraft?: () => SettingsFormDraft;
    /** 落定回调（成功或失败；作废不回调）：设置面板用它恢复语言下拉 */
    onSettled?: (ok: boolean) => void;
  }
  function switchLanguage(lang: Lang, request: LangSwitchRequest = {}): void {
    const seq = ++langRequestSeq;
    pendingLangTarget = lang;
    void ensureLang(lang).then(() => {
      if (seq !== langRequestSeq) return; // 已有更新的语言请求：过期分片不得提交任何状态
      if (request.requirePanel && !request.requirePanel()) {
        pendingLangTarget = undefined;
        return; // 发起它的面板已关闭：作废请求，不提交、不重建、不重开任何弹层
      }
      pendingLangTarget = undefined;
      request.onReady?.();
      const reopen = reopenSettings;
      reopenSettings = false;
      setLang(lang);
      if ('__TAURI_INTERNALS__' in window) void traySetLanguage(lang).catch(err => console.warn('tray_set_language', String(err)));
      closeTopOverlay();
      ctx.mountChrome();
      ctx.mountSidebar();
      void ctx.rebuildTree();
      void ctx.refreshRecents(); // 重灌最近/收藏：侧栏重建后需要重新填充
      if (ctx.sidebarCtl.isOutlineShown()) void ctx.renderOutlineInto(ctx.sidebarCtl.outlineHostEl);
      ctx.sbLayoutKey = '\u0000'; // 哨兵：状态栏布局键不含语言，重置以强制按新语言重建
      // 即时渲染面有未保存内容时不重挂视图（沿用旧口径：避免打断编辑态），仅 chrome/侧栏换语言
      if (ctx.currentMarkdown?.isDirty) {
        flash($t('msg.langChanged'));
        ctx.render();
      } else {
        ctx.currentViewKey = '\u0000lang'; // 哨兵：强制重挂当前视图，使视图内文案按新语言重建
        ctx.render();
      }
      if (reopen) openSettings();
      request.onSettled?.(true);
    }).catch((error: unknown) => {
      if (seq !== langRequestSeq) return;
      pendingLangTarget = undefined;
      if (request.requirePanel && !request.requirePanel()) return; // 面板已关闭：静默作废
      flash(errorText(error));
      request.onSettled?.(false);
    });
  }
  function openBackupDirectory(): void {
    void backupStats().then(stats => {
      if (stats.exists) return revealInDir(stats.dir);
      // 目录尚未创建：用模态对话框说明原因与当前路径，并提供直达设置 / 立即创建两个动作。
      const body = document.createElement('div'); body.className = 'ov-body';
      const reason = document.createElement('p');
      reason.className = 'dialog-note';
      reason.textContent = $t('set.bakDirMissingWhy');
      const pathLine = document.createElement('div');
      pathLine.className = 'settings-path';
      pathLine.textContent = stats.dir;
      const actions = document.createElement('div'); actions.className = 'ov-row';
      let mask: OverlayMask | null = null;
      const go = document.createElement('button');
      go.className = 'dlg-btn primary'; go.textContent = $t('set.bakDirGoSettings');
      go.addEventListener('click', () => { mask?.close(); openSettings({ group: 'files', focus: 'backupDir' }); });
      const create = document.createElement('button');
      create.className = 'dlg-btn'; create.textContent = $t('set.bakDirCreateOpen');
      create.addEventListener('click', () => {
        mask?.close();
        void backupEnsureDir().then(dir => revealInDir(dir)).catch(err => flash(errorText(err)));
      });
      const cancel = document.createElement('button');
      cancel.className = 'dlg-btn'; cancel.textContent = $t('common.cancel');
      cancel.addEventListener('click', () => mask?.close());
      actions.append(go, create, cancel);
      body.append(reason, pathLine, actions);
      mask = overlayDialog($t('msg.bakDirMissing'), body, () => void 0);
      document.body.append(mask);
    }).catch(err => flash(errorText(err)));
  }
  /** 打开图床专项面板；返回的 Promise 在面板关闭（保存、取消或 Esc）时落定，调用方据此刷新摘要。
   *  专项工具仅合并自己的配置字段，通用设置保存不会覆盖此面板。 */
  function openImageHost(): Promise<void> {
    return new Promise<void>(resolve => openImageHostPanel(resolve));
  }
  function openImageHostPanel(onClosed: () => void): void {
    const body = document.createElement('div'); body.className = 'ov-body';
    const mkSel = (value: string, options: string[][]): HTMLSelectElement => {
      const sel = document.createElement('select');
      for (const [v, label] of options) { const o = document.createElement('option'); o.value = v!; o.textContent = label!; sel.append(o); }
      sel.value = value; return sel;
    };
    const ihText = (v: string, ph = ''): HTMLInputElement => {
      const i = document.createElement('input');
      i.value = v;
      i.placeholder = ph;
      i.autocomplete = 'off';
      return i;
    };
    const ihCheck = (checked: boolean, cls: string): HTMLInputElement => {
      const i = document.createElement('input');
      i.type = 'checkbox';
      i.checked = checked;
      i.className = cls;
      return i;
    };
    const row = (label: string, ...controls: HTMLElement[]): HTMLLabelElement => {
      const el = document.createElement('label');
      el.className = 'set-row';
      el.append(document.createTextNode(label), ...controls);
      return el;
    };
    const note = (text: string): HTMLDivElement => {
      const el = document.createElement('div');
      el.className = 'dialog-note';
      el.textContent = text;
      return el;
    };

    // 启用开关：关闭时除本开关外整张表单置灰（未启用不提供任何上传 / 取图入口）。
    const ihEnabledCb = ihCheck(ctx.settings.imageHostEnabled === true, 'ih-enabled');
    const rowIhOn = row($t('set.ihEnabled'), ihEnabledCb);

    // 服务商预设：只填充端点与桶名占位、默认区域、寻址风格、明文豁免建议与填写要点，不决定请求协议或签名。
    const initialPreset = findPreset(ctx.settings.s3ProviderPreset);
    const presetSel = mkSel(initialPreset.id, S3_PROVIDER_PRESETS.map(p => [p.id, $t(p.labelKey)]));
    presetSel.className = 'ih-preset';
    const rowPreset = row($t('set.ihPreset'), presetSel);

    const ihEndpoint = ihText(ctx.settings.s3Endpoint ?? '', initialPreset.endpointPlaceholder);
    ihEndpoint.className = 'ih-endpoint';
    const ihRegion = ihText(ctx.settings.s3Region ?? '', initialPreset.defaultRegion);
    ihRegion.className = 'ih-region';
    const ihBucket = ihText(ctx.settings.s3Bucket ?? '', initialPreset.bucketPlaceholder);
    ihBucket.className = 'ih-bucket';
    const ihBase = ihText(ctx.settings.publicBaseUrl ?? '', initialPreset.publicBasePlaceholder);
    ihBase.className = 'ih-base';
    const ihPrefix = ihText(ctx.settings.s3Prefix ?? '', 'img');
    ihPrefix.className = 'ih-prefix';
    const ihTpl = ihText(ctx.settings.s3NameTemplate ?? '{date}/{hash}', '{date}/{hash}');
    ihTpl.className = 'ih-template';
    const ihStyleSel = mkSel(ctx.settings.s3AddressStyle ?? 'path', [
      ['path', $t('set.ihStylePath')],
      ['virtual-host', $t('set.ihStyleVHost')],
    ]);
    ihStyleSel.className = 'ih-style';
    const ihInsecureCb = ihCheck(ctx.settings.s3AllowInsecure === true, 'ih-insecure');
    const ihStripCb = ihCheck(ctx.settings.s3StripMetadata !== false, 'ih-strip');
    // 旧 ask 设置按智能 auto 展示，保存时迁移；不再每次询问。
    const ihPasteSel = mkSel(ctx.settings.pasteImageAction === 'ask' ? 'auto' : ctx.settings.pasteImageAction ?? 'auto', [
      ['auto', $t('set.ihPasteAuto')],
      ['upload', $t('set.ihPasteUpload')],
      ['local', $t('set.ihPasteLocal')],
    ]);
    ihPasteSel.className = 'ih-paste';

    // 凭据只读状态：仅「已安全保存（脱敏 AK）」或钥匙串锁定 / 内存降级 / 端点解绑 / 密文损坏提示，绝不回显明文。
    const ihStatus = document.createElement('span');
    ihStatus.className = 'ih-status';
    const rowStatus = row($t('set.ihCredStatus'), ihStatus);
    const refreshStatus = async (): Promise<void> => {
      try {
        const st = await s3CredentialsStatus();
        ihStatus.textContent = st.corrupted ? $t('set.ihCorrupt')
          : st.locked ? $t('set.ihLocked')
          : !st.configured ? $t('set.ihNoCreds')
          : st.storageMode === 'memory-only' ? $t('set.ihMemOnly')
          : !st.targetMatched ? $t('set.ihUnbound')
          : $tf('set.ihCredSaved', st.maskedAccessKey ? `AK: ${st.maskedAccessKey}` : '');
      } catch (err) {
        ihStatus.textContent = errorText(err);
      }
    };

    // 两个空白密码框：已保存的凭据永不再注入 DOM；保存成功后立即清空。
    const ihAk = ihText('', $t('set.ihAccessKey'));
    ihAk.type = 'password';
    ihAk.autocomplete = 'off';
    ihAk.className = 'ih-ak';
    const ihSk = ihText('', $t('set.ihSecretKey'));
    ihSk.type = 'password';
    ihSk.autocomplete = 'new-password';
    ihSk.className = 'ih-sk';
    const ihClearCreds = document.createElement('button');
    ihClearCreds.type = 'button';
    ihClearCreds.className = 'dlg-btn ih-clear';
    ihClearCreds.textContent = $t('set.ihClearCreds');

    // 最小权限策略示例：随桶 / 前缀 / 预设即时重算，可一键复制。
    const policy = document.createElement('details');
    policy.className = 'ih-policy';
    const policySummary = document.createElement('summary');
    policySummary.textContent = $t('set.ihPolicyTitle');
    const policyCode = document.createElement('pre');
    policyCode.className = 'ih-policy-code';
    const policyCopy = document.createElement('button');
    policyCopy.type = 'button';
    policyCopy.className = 'dlg-btn ih-policy-copy';
    policyCopy.textContent = $t('set.ihPolicyCopy');
    policy.append(policySummary, policyCode, policyCopy);
    // 当前预设的填写要点：端点形态、桶名命名、公网基址该怎么填（随预设切换）
    const ihHint = note($t(initialPreset.hintKey));
    ihHint.className = 'dialog-note ih-hint';
    // 没有 JSON 策略的服务商（R2 用控制台 Token）在同一个折叠区里给授权指引
    const ihPolicyR2 = $t('ih.policyR2');
    const updatePolicy = (): void => {
      const preset = findPreset(presetSel.value);
      policyCode.textContent = preset.policyExample
        ? preset.policyExample({ bucket: ihBucket.value, prefix: ihPrefix.value, region: ihRegion.value })
        : ihPolicyR2;
    };
    /** 上一预设的默认值仍在表单里生效：切换预设时据此判断区域是否跟随。 */
    let appliedPreset = initialPreset;
    const applyPresetHints = (preset: S3ProviderTemplate): void => {
      ihEndpoint.placeholder = preset.endpointPlaceholder;
      ihBucket.placeholder = preset.bucketPlaceholder;
      ihBase.placeholder = preset.publicBasePlaceholder;
      ihHint.textContent = $t(preset.hintKey);
    };
    const presetChanged = (): void => {
      const preset = findPreset(presetSel.value);
      ihRegion.value = regionAfterPresetSwitch(ihRegion.value, appliedPreset, preset);
      ihStyleSel.value = preset.defaultAddressStyle;
      ihInsecureCb.checked = preset.allowInsecureDefault;
      applyPresetHints(preset);
      appliedPreset = preset;
      updatePolicy();
    };
    applyPresetHints(initialPreset);
    presetSel.addEventListener('change', presetChanged);
    ihBucket.addEventListener('input', updatePolicy);
    ihPrefix.addEventListener('input', updatePolicy);
    ihRegion.addEventListener('input', updatePolicy);

    const testResult = document.createElement('span');
    testResult.className = 'ih-test-result';
    const testBtn = document.createElement('button');
    testBtn.type = 'button';
    testBtn.className = 'dlg-btn ih-test';
    testBtn.textContent = $t('set.ihTestConnection');
    const toolsRow = document.createElement('div');
    toolsRow.className = 'ov-row';
    toolsRow.append(testBtn, testResult);

    const saveBtn = document.createElement('button');
    saveBtn.className = 'dlg-btn primary ih-save';
    saveBtn.textContent = $t('ed.save');
    const cancel = document.createElement('button');
    cancel.className = 'dlg-btn';
    cancel.textContent = $t('common.cancel');
    const actions = document.createElement('div');
    actions.className = 'ov-row';
    actions.append(cancel, saveBtn);
    const foot = document.createElement('div');
    foot.className = 'ih-foot';
    foot.append(toolsRow, actions);

    let mask: OverlayMask | null = null;
    const collect = (): Settings => ({
      ...ctx.settings,
      imageHostEnabled: ihEnabledCb.checked,
      s3ProviderPreset: findPreset(presetSel.value).id,
      s3Endpoint: ihEndpoint.value.trim(),
      s3Region: ihRegion.value.trim(),
      s3Bucket: ihBucket.value.trim(),
      publicBaseUrl: ihBase.value.trim(),
      s3Prefix: ihPrefix.value.trim(),
      s3NameTemplate: ihTpl.value.trim() || '{date}/{hash}',
      s3AddressStyle: ihStyleSel.value as Settings['s3AddressStyle'],
      s3AllowInsecure: ihInsecureCb.checked,
      s3StripMetadata: ihStripCb.checked,
      pasteImageAction: ihPasteSel.value as Settings['pasteImageAction'],
    });
    const FORM_KEYS = [
      'imageHostEnabled', 's3ProviderPreset', 's3Endpoint', 's3Region', 's3Bucket', 'publicBaseUrl',
      's3Prefix', 's3NameTemplate', 's3AddressStyle', 's3AllowInsecure', 's3StripMetadata', 'pasteImageAction',
    ] as const;
    const formDirty = (): boolean => {
      const next = collect() as Record<string, unknown>;
      const saved = ctx.settings as Record<string, unknown>;
      return FORM_KEYS.some(key => next[key] !== saved[key]);
    };
    /** 严格串行：先落盘配置，再提交凭据（后端按已落盘端点计算绑定指纹），最后清空输入并刷新状态。 */
    const persist = async (): Promise<boolean> => {
      const next = collect();
      // 端点只能到主机（可带端口）：带路径段、查询串或锚点的写法在这里就拦下，不等到请求时才报错
      if (next.s3Endpoint && endpointProblem(next.s3Endpoint) === 'path') {
        flash($t('msg.ihEndpointInvalid'));
        return false;
      }
      // 公网基址是必填项：启用图床时必须是非空且合法的 http(s) 地址（上传结果的地址由它拼出）
      if (next.imageHostEnabled && publicBaseUrlProblem(next.publicBaseUrl ?? '')) {
        flash($t('msg.ihPublicBaseUrlInvalid'));
        return false;
      }
      // 这里走的是原始落盘接口，绕过了 app.ts 的写回守卫：读取失败后表单里是默认值，
      // 一旦文件恢复可写就会把用户的真实配置整体覆盖
      if (ctx.settingsWriteBlocked) {
        flash($t('err.settingsUnreadable'));
        return false;
      }
      try {
        await settingsSaveRaw(next as Record<string, unknown>);
      } catch (err) {
        flash(errorText(err));
        return false;
      }
      // 保存成功才替换内存设置：失败时表单仍算脏，测试连接也不会去探未落盘的端点。
      ctx.settings = next;
      // 密钥按行粘贴时尾部常带换行：首尾空白一并清掉再入库（后端同样会清理）
      const ak = ihAk.value.trim();
      const sk = ihSk.value.trim();
      if (ak && sk) {
        try {
          await s3CredentialsSave(ak, sk);
        } catch (err) {
          flash(errorText(err));
          return false;
        }
        ihAk.value = '';
        ihSk.value = '';
        await refreshStatus();
      }
      return true;
    };

    ihClearCreds.addEventListener('click', () => {
      void s3CredentialsClear()
        .then(() => { ihAk.value = ''; ihSk.value = ''; return refreshStatus(); })
        .catch(err => flash(errorText(err)));
    });
    policyCopy.addEventListener('click', () => {
      void writeClipboardText(policyCode.textContent ?? '').then(() => flash($t('set.ihPolicyCopied')));
    });
    testBtn.addEventListener('click', () => {
      void (async () => {
        try {
          // 表单相对已保存配置有改动（含新填凭据）时先串行落盘，避免探测旧端点。
          if (formDirty() || ihAk.value.trim() || ihSk.value) {
            if (!await persist()) return;
          }
          const r = await s3TestConnection();
          testResult.textContent = r.ok
            ? $tf('set.ihTestOk', r.status, r.latencyMs)
            : $tf('set.ihTestFailed', r.code ? errorText(r.code) : String(r.status));
        } catch (err) {
          testResult.textContent = $tf('set.ihTestFailed', errorText(err));
        }
      })();
    });
    saveBtn.addEventListener('click', () => {
      void persist().then(ok => { if (ok) mask?.close(); });
    });
    cancel.addEventListener('click', () => mask?.close());

    const formControls: Array<HTMLInputElement | HTMLSelectElement | HTMLButtonElement> = [
      presetSel, ihEndpoint, ihRegion, ihBucket, ihBase, ihPrefix, ihTpl, ihStyleSel,
      ihInsecureCb, ihStripCb, ihPasteSel, ihAk, ihSk, policyCopy, testBtn,
    ];
    const syncEnabled = (): void => {
      const off = !ihEnabledCb.checked;
      for (const control of formControls) control.disabled = off;
    };
    ihEnabledCb.addEventListener('change', syncEnabled);
    syncEnabled();

    body.append(
      rowIhOn, rowPreset,
      row($t('set.ihEndpoint'), ihEndpoint),
      row($t('set.ihRegion'), ihRegion),
      row($t('set.ihBucket'), ihBucket),
      rowStatus,
      row($t('set.ihAccessKey'), ihAk),
      row($t('set.ihSecretKey'), ihSk, ihClearCreds),
      note($t('set.ihCredsHint')),
      row($t('set.ihBaseUrl'), ihBase),
      ihHint,
      row($t('set.ihPrefix'), ihPrefix),
      row($t('set.ihTemplate'), ihTpl),
      note($t('set.ihTemplateHint')),
      row($t('set.ihStyle'), ihStyleSel),
      row($t('set.ihInsecure'), ihInsecureCb),
      row($t('set.ihStripMetadata'), ihStripCb),
      row($t('set.ihPasteAction'), ihPasteSel),
      policy,
      // 表单较长时正文在框内滚动：测试连接与保存 / 取消钉在滚动区底部，不必滚到底才够得着
      foot,
    );
    updatePolicy();
    void refreshStatus();
    mask = overlayDialog($t('act.imageHost'), body, onClosed);
    document.body.append(mask);
  }
  function openSettings(options?: { group?: SettingsGroupId; focus?: string }): void {
    // 草稿只在同一次「切语言 → 重建」之间传递：本次打开即消费，取消/Esc 后自然丢弃。
    const draft = pendingSettingsDraft;
    pendingSettingsDraft = undefined;
    const dialogCtx: SettingsDialogContext = {
      group: options?.group,
      focus: options?.focus,
      draft,
      getSettings: () => ctx.settings,
      browseSnapshot: async snapshotDir => {
        if (!('__TAURI_INTERNALS__' in window)) return null;
        const path = await openDialog({ directory: true, multiple: false, defaultPath: snapshotDir || undefined });
        return typeof path === 'string' ? path : null;
      },
      importLocalFont: () => ctx.importLocalFont(),
      openImageHost: () => openImageHost(),
      openAbout: () => { void openAboutDialog(); },
      clearRemembered: () => {
        ctx.settings = { ...ctx.settings, rememberedCloseAction: undefined };
        void ctx.settingsSave(ctx.settings as Record<string, unknown>);
      },
      pendingLanguage: () => pendingLangTarget,
      switchLanguage: (picked, draftFromPanel) => {
        // 词典分片就位才提交（onReady 是唯一成功提交点）。请求绑定本面板实例：面板取消 / 关闭后
        // 晚到的分片被作废——不关闭别的弹层、不用发起切换那一刻的旧草稿重开设置。
        switchLanguage(picked, {
          requirePanel: () => panelMask.isConnected,
          takeDraft: draftFromPanel,
          onSettled: ok => dialogCtx.onLanguageSettled?.(ok),
          onReady: () => {
            ctx.settings = { ...ctx.settings, language: picked };
            void ctx.settingsSave(ctx.settings as Record<string, unknown>);
            pendingSettingsDraft = draftFromPanel(); // 成功重建前再采集当前草稿
            reopenSettings = true;
          },
        });
      },
      save: next => {
        const locked = next.readOnlyMode === true || ctx.tabLock.has(ctx.activeTab()?.path ?? '');
        // applyFontSize compares against the previous value before updating every active view.
        // 语言切换与下拉路径共用同一个成功提交点：分片未就位时新语言不落盘，失败时原设置原样保留
        //（不再「先写新语言再回滚」）；其余字段照常立即生效并写盘。
        const picked = next.language && next.language !== getLang() ? next.language : undefined;
        ctx.settings = { ...next, fontSize: ctx.settings.fontSize, ...(picked ? { language: getLang() } : {}) };
        if (ctx.currentView instanceof ctx.EditView) ctx.currentView.setReadOnly(locked);
        // 即时渲染面的可编辑性由内核的只读标志决定：设置面板保存时要和「只读」动作一样同步过去
        ctx.currentMarkdown?.setReadOnly(locked);
        ctx.sbLayoutKey = '\u0000readonly'; ctx.renderStatus();
        setSaveDefaults({ backupKeep: next.backupEnabled !== false ? next.backupKeep ?? 3 : 0 });
        ctx.applySavedTheme(ctx.settings);
        ctx.applyLineHlOverride();
        void ctx.tree?.setShowAllFiles(ctx.settings.fileTreeShowAll === true);
        void ctx.settingsSave(ctx.settings as Record<string, unknown>);
        if (ctx.RichDocxView && ctx.currentView instanceof ctx.RichDocxView) ctx.currentView.setPaper(ctx.settings.docxPaper === 'white' ? 'white' : 'theme');
        ctx.updateMarkers();
        ctx.applyFontSize(next.fontSize ?? 12);
        if (picked) {
          switchLanguage(picked, {
            onSettled: ok => dialogCtx.onLanguageSettled?.(ok),
            onReady: () => {
              ctx.settings = { ...ctx.settings, language: picked };
              void ctx.settingsSave(ctx.settings as Record<string, unknown>);
            },
          });
        }
        ctx.refreshViewCommands();
      },
    };
    const panelMask = openSettingsDialog(dialogCtx);
  }

  return {
    appVersion, openAboutDialog, openNormalizeDialog, switchLanguage, openBackupDirectory, openImageHost, openSettings,
  };
}
