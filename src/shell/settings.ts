import { errorText, getLang, t, tf, type Lang } from '../common/i18n';
import { clampFontSize } from '../common/fontSize';
import { fmtSize } from '../common/format';
import {
  backupClearAll, backupStats, logClear, logOpenDir, logStats,
  recoveryClearAll, recoveryStats, revealInDir, s3CredentialsStatus, trayAvailable, validateUserDir,
  RETIRED_SETTING_KEYS, type S3CredentialStatus, type Settings, type StorageDirStats,
} from '../common/ipc';
import { applyTheme, dlgConfirm, overlayDialog, DLG_SEARCH_ICON, THEMES, type OverlayMask } from './chrome';
import { openUserGuide } from './help';
import './settings.css';

/** 设置面板的五个分组：外部动作可直达指定分组与配置行。 */
export type SettingsGroupId = 'general' | 'editor' | 'markdown' | 'files' | 'diagnostics';

/** 切语言前暂存的表单快照（纯前端瞬态）：语言切换后按它重建对话框，不丢未保存修改。 */
export interface SettingsFormDraft {
  activeGroupId: SettingsGroupId;
  values: Partial<Settings>;
  dirty: boolean;
  committed?: Settings;
}

/** 设置弹窗纯草稿事务模型（见 data-model.md §3）：打开期间所有表单控件仅改 draft，保存前不落盘。 */
export interface SettingsDraftTransaction {
  readonly committed: Settings;
  draft: Settings;
  readonly dirtyKeys: Set<keyof Settings>;
}

const TRANSACTION_KEYS: ReadonlyArray<keyof Settings> = [
  'language',
  'closeBehavior',
  'rememberedCloseAction',
  'theme',
  'lineHl',
  'fileTreeShowAll',
  'readOnlyMode',
  'editorFont',
  'localFontPath',
  'fontSize',
  'showMinimap',
  'minimapAutoHideShort',
  'mdDefaultMode',
  'mdReadingWidth',
  'mdAllowRemoteImages',
  's3AllowLocalNetwork',
  'newDocSaveMode',
  'newDocSaveDir',
  'newDocDirAsRoot',
  'autoSaveSec',
  'autoSaveTarget',
  'closeAutoSave',
  'backupEnabled',
  'backupKeep',
  'protectionRetentionDays',
  'snapshotDir',
  'backupDir',
  'logDir',
];

function normalizeTransactionValue(key: keyof Settings, source: Settings): unknown {
  switch (key) {
    case 'language': return source.language ?? getLang();
    case 'closeBehavior': return source.closeBehavior ?? 'ask';
    case 'theme': return source.theme ?? 'paper';
    case 'lineHl': return source.lineHl || undefined;
    case 'fileTreeShowAll': return source.fileTreeShowAll === true;
    case 'readOnlyMode': return source.readOnlyMode === true;
    case 'editorFont': return source.editorFont === 'local' ? 'local' : 'bundled';
    case 'localFontPath': return source.editorFont === 'local' ? (source.localFontPath || undefined) : undefined;
    case 'fontSize': return clampFontSize(source.fontSize ?? 12);
    case 'showMinimap': return source.showMinimap !== false;
    case 'minimapAutoHideShort': return source.minimapAutoHideShort === true;
    case 'mdDefaultMode': {
      const m = source.mdDefaultMode;
      return m === 'ir' || m === 'preview' || m === 'source' ? m : 'preview';
    }
    case 'mdReadingWidth': return source.mdReadingWidth ?? 'standard';
    case 'mdAllowRemoteImages': return source.mdAllowRemoteImages === true;
    case 's3AllowLocalNetwork': return source.s3AllowLocalNetwork === true;
    case 'newDocSaveMode': {
      const m = source.newDocSaveMode;
      return m === 'fixed' || m === 'system' ? m : 'current';
    }
    case 'newDocSaveDir': return source.newDocSaveDir || null;
    case 'newDocDirAsRoot': return source.newDocDirAsRoot === true;
    case 'autoSaveSec': return Math.max(0, source.autoSaveSec ?? 15);
    case 'autoSaveTarget': return source.autoSaveTarget === 'file' ? 'file' : 'sidecar';
    case 'closeAutoSave': return source.closeAutoSave === true;
    case 'backupEnabled': return source.backupEnabled !== false;
    case 'backupKeep': return Math.min(10, Math.max(0, source.backupKeep ?? 3));
    case 'protectionRetentionDays': return source.protectionRetentionDays;
    case 'snapshotDir': return source.snapshotDir || undefined;
    case 'backupDir': return source.backupDir || undefined;
    case 'logDir': return source.logDir || undefined;
    case 'rememberedCloseAction': return source.rememberedCloseAction || undefined;
    default: return source[key];
  }
}

export function createSettingsDraftTransaction(committedSource: Settings, draftPatch?: Partial<Settings>): SettingsDraftTransaction {
  const committed: Settings = {
    ...committedSource,
    language: committedSource.language ?? getLang(),
    s3AllowLocalNetwork: committedSource.s3AllowLocalNetwork === true,
  };
  const draft: Settings = draftPatch ? { ...committed, ...draftPatch } : { ...committed };
  const dirtyKeys = new Set<keyof Settings>();
  const tx: SettingsDraftTransaction = { committed, draft, dirtyKeys };
  syncTransactionDirtyKeys(tx);
  return tx;
}

export function syncTransactionDirtyKeys(tx: SettingsDraftTransaction): void {
  tx.dirtyKeys.clear();
  for (const key of TRANSACTION_KEYS) {
    if (normalizeTransactionValue(key, tx.draft) !== normalizeTransactionValue(key, tx.committed)) {
      tx.dirtyKeys.add(key);
    }
  }
}

/** The shell retains ownership of persistence, language switching and view effects. */
export interface SettingsDialogContext {
  getSettings(): Settings;
  save(settings: Settings): void;
  /** 在途语言请求的目标语种（无在途请求返回 undefined）。 */
  pendingLanguage?(): Lang | undefined;
  /** 语言请求落定回调（ok=false = 词典分片加载失败）。 */
  onLanguageSettled?(ok: boolean): void;
  /** 切换语言回调（兼容旧宿主接口；在事务模式下语言改动延迟至保存时生效）。 */
  switchLanguage(language: Lang, draft: () => SettingsFormDraft): void;
  clearRemembered(): void;
  browseSnapshot(defaultPath?: string): Promise<string | null>;
  /** 可选纯草稿本地字体选择器：仅返回选中文件路径而不立即写盘。 */
  pickLocalFont?(): Promise<string | null>;
  /** 「编辑与排版」分组的本地字体行（兼容旧宿主接口）。 */
  importLocalFont(): void | Promise<void>;
  /** 图床摘要卡的「配置图床…」按钮：复用已有的图床配置弹窗；返回值落定（面板关闭）后按落盘的最新配置刷新摘要。 */
  openImageHost(): void | Promise<void>;
  /** 「日志与诊断」分组的关于入口。 */
  openAbout(): void;
  /** 打开时直接展示的分组（未指定时取草稿分组或第一个分组）。 */
  group?: SettingsGroupId;
  /** 打开时滚动并聚焦到指定配置行（input/select 的 name，或目录行的 data-setting）。 */
  focus?: string;
  /** 带入的未保存表单草稿。 */
  draft?: SettingsFormDraft;
}

let dialogSequence = 0;

/** 原生能力可用性：Web 预览与纯单测下不触发 IPC，目录统计保持静态占位。 */
const canInvoke = (): boolean => '__TAURI_INTERNALS__' in window;

/** 目录统计的容错读取：读取失败只保留占位文本，不阻断设置面板。 */
function loadStats(load: () => Promise<StorageDirStats>): Promise<StorageDirStats | null> {
  if (!canInvoke()) return Promise.resolve(null);
  try {
    return load().catch(() => null);
  } catch {
    return Promise.resolve(null);
  }
}

/** 新增词条安全回退：在词典未合入前同时支持 zh-CN 与 en-US，合入后自动切换至词典译文。 */
function tr(key: string, zhFallback: string, enFallback: string): string {
  const value = t(key);
  if (value !== key) return value;
  return getLang() === 'en-US' ? enFallback : zhFallback;
}

export function openSettingsDialog(ctx: SettingsDialogContext): OverlayMask {
  const draft = ctx.draft;
  const tx = createSettingsDraftTransaction(draft?.committed ?? ctx.getSettings(), draft?.values);
  const initial: Settings = tx.draft;
  const committedLineHlProp = document.documentElement.style.getPropertyValue('--line-hl');
  let previewedTheme = false;
  let previewedLineHl = false;

  const prefix = `settings-${++dialogSequence}`;
  let controlSequence = 0;
  const node = <K extends keyof HTMLElementTagNameMap>(tag: K, cls: string, text?: string): HTMLElementTagNameMap[K] => {
    const el = document.createElement(tag);
    el.className = cls;
    if (text !== undefined) el.textContent = text;
    return el;
  };
  const button = (key: string, cls = 'dlg-btn'): HTMLButtonElement => {
    const el = node('button', cls, t(key));
    el.type = 'button';
    return el;
  };
  const buttonText = (text: string, cls = 'dlg-btn'): HTMLButtonElement => {
    const el = node('button', cls, text);
    el.type = 'button';
    return el;
  };
  const body = node('div', 'settings-content');
  const searchWrap = node('div', 'dlg-search');
  const searchIcon = node('span', 'dlg-search-icon');
  searchIcon.innerHTML = DLG_SEARCH_ICON;
  // 'settings-search' 无样式，仅作测试选择器钩子保留（样式走 .dlg-search-input）。
  const search = node('input', 'dlg-search-input settings-search');
  search.type = 'search'; search.placeholder = t('set.search'); search.setAttribute('aria-label', t('set.search'));
  search.autocomplete = 'off'; search.spellcheck = false;
  const searchClear = node('button', 'dlg-search-clear', '×');
  searchClear.type = 'button'; searchClear.setAttribute('aria-label', t('help.clearSearch')); searchClear.hidden = true;
  searchWrap.append(searchIcon, search, searchClear);
  const nav = node('nav', 'settings-nav'); nav.setAttribute('aria-label', t('set.title'));
  const scroll = node('div', 'settings-scroll');
  scroll.tabIndex = 0;
  scroll.setAttribute('role', 'region');
  scroll.setAttribute('aria-label', t('set.title'));
  const form = node('form', 'settings-form');
  const footer = node('div', 'settings-footer');
  const cancel = node('button', 'dlg-btn', t('common.cancel'));
  cancel.type = 'button';
  const save = node('button', 'dlg-btn primary', t('ed.save'));
  save.type = 'submit';
  footer.append(cancel, save);
  scroll.append(form);

  const identify = <T extends HTMLInputElement | HTMLSelectElement>(input: T, name: string): T => {
    input.id = `${prefix}-${++controlSequence}`;
    input.name = name;
    return input;
  };
  const checkbox = (name: string, checked: boolean): HTMLInputElement => {
    const el = identify(node('input', ''), name);
    el.type = 'checkbox'; el.checked = checked;
    return el;
  };
  const number = (name: string, value: number, min: number, max?: number): HTMLInputElement => {
    const el = identify(node('input', 'settings-number'), name);
    el.type = 'number'; el.min = String(min); el.step = '1'; el.value = String(value);
    if (max !== undefined) el.max = String(max);
    return el;
  };
  const select = (name: string, value: string, options: Array<[string, string]>): HTMLSelectElement => {
    const el = identify(node('select', ''), name);
    for (const [v, label] of options) {
      const option = document.createElement('option'); option.value = v; option.textContent = label; el.append(option);
    }
    el.value = value;
    return el;
  };
  const rowText = (labelText: string, input: HTMLInputElement | HTMLSelectElement | HTMLElement, ...extra: HTMLElement[]): HTMLElement => {
    const el = node('div', 'settings-row');
    const controls = node('div', 'settings-controls');
    let label: HTMLElement;
    if (input instanceof HTMLInputElement || input instanceof HTMLSelectElement) {
      const labEl = node('label', 'settings-label', labelText);
      labEl.htmlFor = input.id;
      label = labEl;
    } else {
      label = node('span', 'settings-label', labelText);
    }
    if (input instanceof HTMLInputElement || input instanceof HTMLSelectElement) el.dataset.setting = input.name;
    controls.append(input, ...extra);
    el.append(label, controls);
    return el;
  };
  const row = (key: string, input: HTMLInputElement | HTMLSelectElement | HTMLElement, ...extra: HTMLElement[]): HTMLElement =>
    rowText(t(key), input, ...extra);
  const addHint = (target: HTMLElement, text: string): HTMLElement => {
    const hint = node('p', 'settings-hint', text);
    target.querySelector('.settings-label')?.append(hint);
    return hint;
  };
  const group = (id: SettingsGroupId, key: string, ...rows: HTMLElement[]): void => {
    const fieldset = node('fieldset', 'settings-group');
    fieldset.id = `${prefix}-group-${id}`;
    fieldset.dataset.group = id;
    const legend = node('legend', '', t(key));
    fieldset.append(legend, ...rows); form.append(fieldset);
  };
  const color = (name: string, key: string, value: string | undefined, fallback: string) => {
    const enabled = checkbox(`${name}Enabled`, !!value);
    enabled.setAttribute('aria-label', `${t(key)} · ${t('set.colorEnabled')}`);
    const picker = identify(node('input', ''), name);
    picker.type = 'color'; picker.value = value ?? fallback; picker.disabled = !enabled.checked;
    picker.setAttribute('aria-label', t(key));
    enabled.addEventListener('change', () => { picker.disabled = !enabled.checked; });
    return { enabled, picker };
  };
  const errorLine = (): HTMLElement => {
    const el = node('p', 'settings-error');
    el.hidden = true;
    return el;
  };
  const showError = (el: HTMLElement, error: unknown): void => {
    el.textContent = errorText(error);
    el.hidden = false;
  };

  // ---- 常规与外观 ----
  const initialLang: Lang = initial.language === 'en-US' || initial.language === 'zh-CN' ? initial.language : getLang();
  const language = select('language', initialLang, [['zh-CN', t('common.langZh')], ['en-US', t('common.langEn')]]);
  const close = select('closeBehavior', initial.closeBehavior ?? 'ask', [
    ['ask', t('set.closeAsk')], ['exit', t('set.closeExit')], ['tray', t('set.closeTray')],
  ]);
  let draftRememberedClose = initial.rememberedCloseAction;
  const clear = button('set.clearRemembered');
  const refreshClear = (): void => { clear.hidden = close.value !== 'ask' || !draftRememberedClose; };
  clear.addEventListener('click', () => {
    draftRememberedClose = undefined;
    refreshClear();
    syncDraftState();
  });
  close.addEventListener('change', () => {
    refreshClear();
    syncDraftState();
  });
  refreshClear();
  const closeRow = row('set.closeBehavior', close, clear);
  // 托盘是运行期能力：没有托盘宿主的系统上启动即创建失败，这时「最小化到托盘」选不了，关闭按钮一律走
  // 「直接退出」。已保存的取值原样留着，换到有托盘的环境仍然生效。
  const trayOption = Array.from(close.options).find(option => option.value === 'tray');
  const noTrayHint = addHint(closeRow, t('set.closeTrayUnavailable'));
  noTrayHint.hidden = true;
  void Promise.resolve()
    .then(() => trayAvailable())
    .then(available => {
      if (available || !trayOption) return;
      trayOption.disabled = true;
      noTrayHint.hidden = false;
    }, () => undefined);
  const theme = select('theme', initial.theme ?? 'paper', THEMES.map(({ key, name }) => [key, t(name)] as [string, string]));
  theme.addEventListener('change', () => {
    previewedTheme = true;
    applyTheme(theme.value);
    syncDraftState();
  });
  const line = color('lineHl', 'set.lineHl', initial.lineHl, '#f5f5f4');
  const resetLineHl = button('set.lineHlReset');
  resetLineHl.dataset.action = 'resetLineHl';
  const applyLinePreview = (): void => {
    previewedLineHl = true;
    if (line.enabled.checked) document.documentElement.style.setProperty('--line-hl', line.picker.value);
    else document.documentElement.style.removeProperty('--line-hl');
  };
  const syncLineHlReset = (): void => { resetLineHl.disabled = !line.enabled.checked; };
  line.enabled.addEventListener('change', () => {
    syncLineHlReset();
    applyLinePreview();
    syncDraftState();
  });
  line.picker.addEventListener('input', () => {
    applyLinePreview();
    syncDraftState();
  });
  line.picker.addEventListener('change', () => {
    applyLinePreview();
    syncDraftState();
  });
  resetLineHl.addEventListener('click', () => {
    line.enabled.checked = false;
    line.picker.disabled = true;
    line.picker.value = '#f5f5f4';
    syncLineHlReset();
    applyLinePreview();
    syncDraftState();
  });
  syncLineHlReset();
  const lineRow = row('set.lineHl', line.enabled, line.picker, resetLineHl);
  addHint(lineRow, t('set.lineHlHint'));
  const treeShowAll = checkbox('fileTreeShowAll', initial.fileTreeShowAll === true);
  // 界面只保留一套出厂协调的视觉：标题栏布局、密度、侧栏页签、图标配色不设开关；
  // Word 纸张只在 DOCX 视图活动态的上下文工具栏里切换，不进常规设置。
  group('general', 'set.grpGeneral',
    row('common.language', language),
    closeRow,
    row('set.theme', theme),
    lineRow,
    row('set.treeShowAll', treeShowAll));

  // ---- 编辑与排版 ----
  const readOnly = checkbox('readOnlyMode', initial.readOnlyMode === true);
  let draftEditorFont: 'bundled' | 'local' = initial.editorFont === 'local' ? 'local' : 'bundled';
  let draftLocalFontPath: string | undefined = draftEditorFont === 'local' ? initial.localFontPath : undefined;
  const fontRow = node('div', 'settings-row');
  fontRow.dataset.setting = 'editorFont';
  const fontControls = node('div', 'settings-controls');
  const fontSummary = node('span', 'settings-font', '');
  const pickFont = button('set.chooseFont');
  const resetFont = buttonText(tr('set.fontReset', '恢复默认字体', 'Reset to default font'));
  resetFont.dataset.action = 'resetFont';
  const refreshFontRow = (): void => {
    fontSummary.textContent = t(draftEditorFont === 'local' ? 'set.fontLocal' : 'set.fontBuiltin');
    fontSummary.title = draftLocalFontPath ?? '';
    resetFont.disabled = draftEditorFont !== 'local';
  };
  refreshFontRow();
  pickFont.addEventListener('click', () => {
    pickFont.disabled = true;
    void (async () => {
      try {
        if (ctx.pickLocalFont) {
          const picked = await ctx.pickLocalFont();
          if (!mask.isConnected || !picked) return;
          draftEditorFont = 'local';
          draftLocalFontPath = picked;
        } else if (canInvoke()) {
          const { open: openDialog } = await import('@tauri-apps/plugin-dialog');
          const picked = (await openDialog({
            multiple: false,
            filters: [{ name: 'Font', extensions: ['ttf', 'otf', 'woff', 'woff2'] }],
          })) as string | null;
          if (!mask.isConnected || !picked) return;
          draftEditorFont = 'local';
          draftLocalFontPath = picked;
        } else {
          // 测试替身路径：仅采集结果进草稿，不跳过保存事务
          await Promise.resolve(ctx.importLocalFont());
          if (!mask.isConnected) return;
          const after = ctx.getSettings();
          if (after.editorFont === 'local') {
            draftEditorFont = 'local';
            draftLocalFontPath = after.localFontPath;
          }
        }
        refreshFontRow();
        syncDraftState();
      } finally {
        pickFont.disabled = false;
      }
    })();
  });
  resetFont.addEventListener('click', () => {
    draftEditorFont = 'bundled';
    draftLocalFontPath = undefined;
    refreshFontRow();
    syncDraftState();
  });
  fontControls.append(fontSummary, pickFont, resetFont);
  fontRow.append(node('span', 'settings-label', t('set.localFont')), fontControls);
  const fontSize = number('fontSize', initial.fontSize ?? 12, 10, 18);
  const minimap = checkbox('showMinimap', initial.showMinimap !== false);
  const autoHideMinimap = checkbox('minimapAutoHideShort', initial.minimapAutoHideShort === true);
  group('editor', 'set.grpEditor',
    row('set.readOnlyMode', readOnly),
    fontRow,
    row('set.fontSize', fontSize),
    row('set.showMinimap', minimap),
    row('set.minimapAutoHide', autoHideMinimap));

  // ---- Markdown 与图床 ----
  // 默认打开形态只决定「打开已有的 Markdown 文件」进哪种形态；缺失或历史非法值回落渲染预览。
  const preference = initial.mdDefaultMode;
  const markdown = select('mdDefaultMode', preference === 'ir' || preference === 'preview' || preference === 'source' ? preference : 'preview', [
    ['preview', t('set.mdPreviewReadonly')], ['ir', t('set.mdIr')], ['source', t('set.mdSource')],
  ]);
  const markdownRow = row('set.mdDefault', markdown);
  // 说明紧跟在标签下方：这项只管「打开已有的 Markdown 文件」，与新建文件的行为区分开
  addHint(markdownRow, t('set.mdDefaultHint'));
  const readingWidth = select('mdReadingWidth', initial.mdReadingWidth ?? 'standard', [['narrow', t('set.widthNarrow')], ['standard', t('set.widthStandard')], ['wide', t('set.widthWide')]]);
  const remoteImages = checkbox('mdAllowRemoteImages', initial.mdAllowRemoteImages === true);
  const remoteRow = row('set.mdAllowRemoteImages', remoteImages);
  addHint(remoteRow, t('set.mdRemoteHint'));
  // 图床局域网/本机自建服务开关（缺省 false，云元数据地址在任何配置下永久拦截）
  const s3AllowLocalNetwork = checkbox('s3AllowLocalNetwork', initial.s3AllowLocalNetwork === true);
  const s3LocalNetRow = rowText(
    tr('set.s3AllowLocalNetwork', '允许连接本机或局域网自建服务', 'Allow localhost or LAN self-hosted services'),
    s3AllowLocalNetwork,
  );
  addHint(
    s3LocalNetRow,
    tr(
      'set.s3AllowLocalNetworkHint',
      '默认仅允许公网图床；开启后可连接自建 MinIO 等本机/局域网服务（云元数据地址始终拦截）。',
      'Public image hosts only by default; enable for self-hosted localhost/LAN services such as MinIO (cloud metadata addresses remain blocked).',
    ),
  );
  const imageHostRow = node('div', 'settings-row');
  imageHostRow.dataset.setting = 'imageHost';
  const imageHostControls = node('div', 'settings-controls');
  const imageHostStatus = node('span', 'settings-status', t(initial.imageHostEnabled ? 'set.ihOn' : 'set.ihOff'));
  const configureImageHost = button('set.ihConfigure');
  configureImageHost.addEventListener('click', () => {
    void Promise.resolve(ctx.openImageHost()).then(refreshImageHostStatus);
  });
  imageHostControls.append(imageHostStatus, configureImageHost);
  imageHostRow.append(node('span', 'settings-label', t('set.ihSummary')), imageHostControls);
  group('markdown', 'set.grpMarkdown',
    markdownRow,
    row('set.mdWidth', readingWidth),
    remoteRow,
    s3LocalNetRow,
    imageHostRow);

  // ---- 文件与备份 ----
  const saveMode = select('newDocSaveMode', initial.newDocSaveMode === 'fixed' || initial.newDocSaveMode === 'system' ? initial.newDocSaveMode : 'current', [
    ['current', t('set.saveCurrent')], ['fixed', t('set.saveFixed')], ['system', t('set.saveSystem')],
  ]);
  let saveDir = initial.newDocSaveDir ?? '';
  const saveRow = node('div', 'settings-row settings-directory');
  saveRow.dataset.setting = 'saveDir';
  const saveTitle = node('span', 'settings-label', t('set.saveDir'));
  saveTitle.id = `${prefix}-save-dir-title`;
  const saveControls = node('div', 'settings-controls settings-directory');
  const savePath = node('output', 'settings-path');
  savePath.id = `${prefix}-save-dir-path`;
  savePath.setAttribute('aria-labelledby', saveTitle.id);
  const browseSave = button('set.saveDirBrowse');
  const clearSave = button('set.saveDirClear');
  const refreshSavePath = (): void => {
    savePath.textContent = saveDir || t('set.saveDirUnset');
    savePath.title = saveDir;
    clearSave.disabled = !saveDir;
  };
  refreshSavePath();
  browseSave.addEventListener('click', () => {
    browseSave.disabled = true;
    void ctx.browseSnapshot(saveDir || undefined).then(selected => {
      if (!mask.isConnected || selected === null) return;
      saveDir = selected;
      refreshSavePath();
      syncAsRoot();
      syncDraftState();
    }).catch(() => void 0).finally(() => { browseSave.disabled = false; });
  });
  clearSave.addEventListener('click', () => {
    saveDir = '';
    refreshSavePath();
    syncAsRoot();
    syncDraftState();
  });
  saveControls.append(savePath, browseSave, clearSave);
  saveRow.append(saveTitle, saveControls);
  const asRoot = checkbox('newDocDirAsRoot', initial.newDocDirAsRoot === true);
  const asRootRow = row('set.saveAsRoot', asRoot);
  const asRootNote = addHint(asRootRow, t('set.saveAsRootHint'));

  const autosave = number('autoSaveSec', initial.autoSaveSec ?? 15, 0);
  const target = identify(node('select', ''), 'autoSaveTarget');
  const sidecarOption = document.createElement('option');
  sidecarOption.value = 'sidecar'; sidecarOption.textContent = t('set.autoSaveSidecar');
  const fileOption = document.createElement('option');
  fileOption.value = 'file';
  target.append(sidecarOption, fileOption);
  target.value = initial.autoSaveTarget === 'file' ? 'file' : 'sidecar';
  const targetRow = row('set.autoSaveTarget', target);
  // 三种保存机制的白话对比卡：直接写入原文件的文案随上方秒数实时更新。
  const mechanism = node('div', 'settings-mechanism');
  const mechDirect = node('p', 'settings-hint', '');
  mechanism.append(
    node('p', 'settings-hint', t('set.mechSnapshot')),
    mechDirect,
    node('p', 'settings-hint', t('set.mechBackup')));
  targetRow.append(mechanism);
  const syncAutosaveWording = (): void => {
    const seconds = Math.max(0, parseInt(autosave.value, 10) || 0);
    fileOption.textContent = tf('set.autoSaveFile', seconds);
    mechDirect.textContent = tf('set.mechDirect', seconds);
  };
  syncAutosaveWording();
  autosave.addEventListener('input', syncAutosaveWording);
  autosave.addEventListener('change', syncAutosaveWording);

  const closeAutoSave = checkbox('closeAutoSave', initial.closeAutoSave === true);
  const backup = checkbox('backupEnabled', initial.backupEnabled !== false);
  const keep = number('backupKeep', initial.backupKeep ?? 3, 0, 10);
  keep.disabled = !backup.checked;
  backup.addEventListener('change', () => { keep.disabled = !backup.checked; });
  const maxDays = () => Math.floor((8.64e15 - Date.now()) / 86_400_000);
  const validDays = (value: number | undefined): value is number =>
    value !== undefined && Number.isInteger(value) && value > 0 && value <= maxDays();
  const days = initial.protectionRetentionDays;
  const retention = number('protectionRetentionDays', validDays(days) ? days : 7, 1, maxDays());
  const retentionError = errorLine();
  const retentionRow = row('set.protectionDays', retention, retentionError);
  addHint(retentionRow, t('set.protectionFuture'));
  retention.addEventListener('input', () => { retentionError.hidden = true; });

  let snapshotDir = initial.snapshotDir;
  let snapshotStats: StorageDirStats | null = null;
  const snapshotRow = node('div', 'settings-row settings-directory');
  snapshotRow.dataset.setting = 'snapshotDir';
  const snapshotTitle = node('span', 'settings-label', t('set.snapDir'));
  snapshotTitle.id = `${prefix}-snap-dir-title`;
  const snapshotControls = node('div', 'settings-controls settings-directory');
  const snapshotPath = node('output', 'settings-path');
  snapshotPath.id = `${prefix}-snap-dir-path`;
  snapshotPath.setAttribute('aria-labelledby', snapshotTitle.id);
  const snapshotError = errorLine();
  const snapshotBrowse = button('set.snapDirBrowse');
  const snapshotDefault = button('set.snapDirDefault');
  const snapshotOpen = button('set.openDir');
  const snapshotClear = button('set.snapDirClear');
  snapshotClear.dataset.maintenanceAction = 'clearSnapshots';
  const snapshotStatsFor = (): StorageDirStats | null => {
    if (!snapshotStats) return null;
    if (snapshotDir === undefined) return snapshotStats.isCustom ? null : snapshotStats;
    return snapshotStats.dir === snapshotDir ? snapshotStats : null;
  };
  const renderSnapshot = (): void => {
    const active = snapshotStatsFor();
    const dir = active?.dir ?? snapshotDir;
    snapshotPath.textContent = active
      ? `${dir} · ${tf('set.dirStats', active.fileCount, fmtSize(active.totalBytes))}`
      : dir || t('set.snapDirUnset');
    snapshotPath.title = dir ?? '';
    // 目录只是暂存、尚未落盘时：清空会作用于已保存目录，打开也不该猜一个未保存的位置。
    const unsaved = (snapshotDir || undefined) !== (tx.committed.snapshotDir || undefined);
    snapshotClear.disabled = unsaved;
    snapshotOpen.disabled = unsaved && !dir;
  };
  const refreshSnapshot = (): void => {
    renderSnapshot();
    void loadStats(recoveryStats).then(stats => {
      if (!mask.isConnected) return;
      snapshotStats = stats;
      renderSnapshot();
    });
  };
  snapshotBrowse.addEventListener('click', () => {
    snapshotBrowse.disabled = true;
    void ctx.browseSnapshot(snapshotDir).then(async selected => {
      if (!mask.isConnected || selected === null) return;
      try {
        const dir = await validateUserDir(selected);
        snapshotDir = dir; snapshotStats = null; snapshotError.hidden = true;
        refreshSnapshot();
        syncDraftState();
      } catch (error) {
        showError(snapshotError, error);
      }
    }).catch(error => showError(snapshotError, error)).finally(() => { snapshotBrowse.disabled = false; });
  });
  snapshotDefault.addEventListener('click', () => {
    snapshotDir = undefined; snapshotStats = null; snapshotError.hidden = true;
    refreshSnapshot();
    syncDraftState();
  });
  snapshotOpen.addEventListener('click', () => {
    const targetDir = snapshotStatsFor()?.dir ?? snapshotDir;
    const open = targetDir
      ? Promise.resolve(targetDir)
      : loadStats(recoveryStats).then(stats => stats?.dir ?? '');
    void open.then(dir => (dir ? revealInDir(dir) : undefined)).catch(error => showError(snapshotError, error));
  });
  snapshotControls.append(snapshotPath, snapshotError, snapshotBrowse, snapshotDefault, snapshotOpen);
  snapshotRow.append(snapshotTitle, snapshotControls);

  let backupDir = initial.backupDir;
  let backupStatsData: StorageDirStats | null = null;
  const backupRow = node('div', 'settings-row settings-directory');
  backupRow.dataset.setting = 'backupDir';
  const backupTitle = node('span', 'settings-label', t('set.backupDir'));
  backupTitle.id = `${prefix}-backup-dir-title`;
  const backupControls = node('div', 'settings-controls settings-directory');
  const backupPath = node('output', 'settings-path');
  backupPath.id = `${prefix}-backup-dir-path`;
  backupPath.setAttribute('aria-labelledby', backupTitle.id);
  const backupError = errorLine();
  const backupBrowse = button('set.snapDirBrowse');
  const backupDefault = button('set.snapDirDefault');
  const backupOpen = button('set.openDir');
  const backupClear = button('set.backupDirClear');
  backupClear.dataset.maintenanceAction = 'clearBackups';
  const backupStatsFor = (): StorageDirStats | null => {
    if (!backupStatsData) return null;
    if (backupDir === undefined) return backupStatsData.isCustom ? null : backupStatsData;
    return backupStatsData.dir === backupDir ? backupStatsData : null;
  };
  const renderBackup = (): void => {
    const active = backupStatsFor();
    const dir = active?.dir ?? backupDir;
    backupPath.textContent = active
      ? `${dir} · ${tf('set.dirStats', active.fileCount, fmtSize(active.totalBytes))}`
      : dir || t('set.backupDirUnset');
    backupPath.title = dir ?? '';
    const unsaved = (backupDir || undefined) !== (tx.committed.backupDir || undefined);
    backupClear.disabled = unsaved;
    backupOpen.disabled = unsaved && !dir;
  };
  const refreshBackup = (): void => {
    renderBackup();
    void loadStats(backupStats).then(stats => {
      if (!mask.isConnected) return;
      backupStatsData = stats;
      renderBackup();
    });
  };
  backupBrowse.addEventListener('click', () => {
    backupBrowse.disabled = true;
    void ctx.browseSnapshot(backupDir).then(async selected => {
      if (!mask.isConnected || selected === null) return;
      try {
        const dir = await validateUserDir(selected);
        backupDir = dir; backupStatsData = null; backupError.hidden = true;
        refreshBackup();
        syncDraftState();
      } catch (error) {
        showError(backupError, error);
      }
    }).catch(error => showError(backupError, error)).finally(() => { backupBrowse.disabled = false; });
  });
  backupDefault.addEventListener('click', () => {
    backupDir = undefined; backupStatsData = null; backupError.hidden = true;
    refreshBackup();
    syncDraftState();
  });
  backupOpen.addEventListener('click', () => {
    const targetDir = backupStatsFor()?.dir ?? backupDir;
    const open = targetDir
      ? Promise.resolve(targetDir)
      : loadStats(backupStats).then(stats => stats?.dir ?? '');
    void open.then(dir => (dir ? revealInDir(dir) : undefined)).catch(error => showError(backupError, error));
  });
  backupControls.append(backupPath, backupError, backupBrowse, backupDefault, backupOpen);
  backupRow.append(backupTitle, backupControls);

  function syncAsRoot(): void {
    const available = !!saveDir;
    asRoot.disabled = !available;
    if (!available) asRoot.checked = false;
    asRootNote.hidden = available;
  }
  syncAsRoot();
  group('files', 'set.grpFiles',
    row('set.saveMode', saveMode),
    saveRow,
    asRootRow,
    row('set.autosave', autosave),
    targetRow,
    row('settings.closeAutoSave', closeAutoSave),
    row('set.backupOn', backup),
    row('set.backupKeep', keep),
    retentionRow,
    snapshotRow,
    backupRow);

  // ---- 日志与诊断 ----
  let logDir = initial.logDir;
  let logInfo: StorageDirStats | null = null;
  const logRow = node('div', 'settings-row settings-directory');
  logRow.dataset.setting = 'logs';
  const logTitle = node('span', 'settings-label', t('set.logFile'));
  logTitle.id = `${prefix}-log-title`;
  const logControls = node('div', 'settings-controls settings-directory');
  const logPath = node('output', 'settings-path');
  logPath.id = `${prefix}-log-path`;
  logPath.setAttribute('aria-labelledby', logTitle.id);
  const logError = errorLine();
  const logBrowse = button('set.snapDirBrowse');
  const logDefault = button('set.snapDirDefault');
  const openLogs = button('set.openLogDir');
  const clearLogs = button('set.clearLogs');
  clearLogs.dataset.maintenanceAction = 'clearLogs';
  const logStatsFor = (): StorageDirStats | null => {
    if (!logInfo) return null;
    if (logDir === undefined) return logInfo.isCustom ? null : logInfo;
    return logInfo.dir === logDir ? logInfo : null;
  };
  const renderLog = (): void => {
    const active = logStatsFor();
    const dir = active?.dir ?? logDir;
    logPath.textContent = active
      ? `${dir} · ${tf('set.logSize', fmtSize(active.totalBytes))}`
      : dir || t('set.logDirUnset');
    logPath.title = dir ?? '';
    const unsaved = (logDir || undefined) !== (tx.committed.logDir || undefined);
    clearLogs.disabled = unsaved;
    openLogs.disabled = unsaved && !dir;
  };
  const refreshLog = (): void => {
    renderLog();
    void loadStats(logStats).then(stats => {
      if (!mask.isConnected) return;
      logInfo = stats;
      renderLog();
    });
  };
  logBrowse.addEventListener('click', () => {
    logBrowse.disabled = true;
    void ctx.browseSnapshot(logDir).then(async selected => {
      if (!mask.isConnected || selected === null) return;
      try {
        const dir = await validateUserDir(selected);
        logDir = dir; logInfo = null; logError.hidden = true;
        refreshLog();
        syncDraftState();
      } catch (error) {
        showError(logError, error);
      }
    }).catch(error => showError(logError, error)).finally(() => { logBrowse.disabled = false; });
  });
  logDefault.addEventListener('click', () => {
    logDir = undefined; logInfo = null; logError.hidden = true;
    refreshLog();
    syncDraftState();
  });
  openLogs.addEventListener('click', () => {
    if (!canInvoke()) return;
    const targetDir = logStatsFor()?.dir ?? logDir;
    const open = targetDir ? Promise.resolve(targetDir) : logOpenDir();
    void open.then(dir => revealInDir(dir)).catch(error => showError(logError, error));
  });
  const logNote = node('p', 'settings-hint', t('set.logBoundNote'));
  logControls.append(logPath, logError, logBrowse, logDefault, openLogs, logNote);
  logRow.append(logTitle, logControls);
  const guideRow = node('div', 'settings-row');
  const guideControls = node('div', 'settings-controls');
  const openGuide = button('set.openGuide');
  openGuide.addEventListener('click', () => openUserGuide());
  const openAbout = button('act.about');
  openAbout.addEventListener('click', () => ctx.openAbout());
  guideControls.append(openGuide, openAbout);
  guideRow.append(node('span', 'settings-label', t('set.diagnosticsLinks')), guideControls);
  group('diagnostics', 'set.grpDiagnostics', logRow, guideRow);

  // ---- 独立破坏性维护操作区（位于 <form> 外，不进入保存/取消事务，均带显式二次确认） ----
  const maintenance = node('section', 'settings-group settings-maintenance');
  maintenance.dataset.section = 'maintenance';
  const maintenanceTitle = tr('set.maintenanceSection', '维护操作', 'Maintenance');
  maintenance.setAttribute('aria-label', maintenanceTitle);
  const maintenanceHeading = node('h5', 'settings-maintenance-heading', maintenanceTitle);
  maintenanceHeading.style.cssText = 'margin:2px 0 4px;font-size:11.5px;font-weight:600;color:var(--fg)';
  const maintenanceHint = node(
    'p',
    'settings-hint',
    tr(
      'set.maintenanceHint',
      '以下清空操作会立即生效且不可撤销，与上方表单的保存/取消相互独立。',
      'The clear actions below take effect immediately and cannot be undone; they are independent of Save/Cancel above.',
    ),
  );
  const maintenanceError = errorLine();
  const makeMaintenanceRow = (labelKey: string, actionBtn: HTMLButtonElement, onConfirm: () => Promise<unknown>): HTMLElement => {
    const r = node('div', 'settings-row');
    const controls = node('div', 'settings-controls');
    controls.append(actionBtn);
    r.append(node('span', 'settings-label', t(labelKey)), controls);
    actionBtn.addEventListener('click', () => {
      void onConfirm().catch(error => showError(maintenanceError, error));
    });
    return r;
  };
  const snapMaintRow = makeMaintenanceRow('set.snapDir', snapshotClear, () =>
    dlgConfirm(t('set.clearSnapshotsConfirm')).then(ok => {
      if (!ok) return;
      return recoveryClearAll().then(() => { maintenanceError.hidden = true; snapshotError.hidden = true; refreshSnapshot(); });
    }),
  );
  const backupMaintRow = makeMaintenanceRow('set.backupDir', backupClear, () =>
    dlgConfirm(t('set.clearBackupsConfirm')).then(ok => {
      if (!ok) return;
      return backupClearAll().then(() => { maintenanceError.hidden = true; backupError.hidden = true; refreshBackup(); });
    }),
  );
  const logMaintRow = makeMaintenanceRow('set.logFile', clearLogs, () =>
    dlgConfirm(t('set.clearLogsConfirm')).then(ok => {
      if (!ok) return;
      return logClear().then(() => { maintenanceError.hidden = true; logError.hidden = true; refreshLog(); });
    }),
  );
  maintenance.append(maintenanceHeading, maintenanceHint, maintenanceError, snapMaintRow, backupMaintRow, logMaintRow);
  scroll.append(maintenance);

  // 分类页签：默认单组展示，搜索时为跨组扁平结果。
  const groups = Array.from(form.querySelectorAll<HTMLElement>('.settings-group'));
  const navItems = new Map<HTMLElement, HTMLButtonElement>();
  const empty = node('p', 'settings-empty', t('set.noMatch'));
  empty.hidden = true;
  scroll.append(empty);
  let activeGroupId: SettingsGroupId = ctx.group ?? draft?.activeGroupId ?? 'general';
  let activeGroup: HTMLElement | undefined = groups[0];
  const showGroup = (fieldset: HTMLElement | undefined): void => {
    if (!fieldset) return;
    activeGroup = fieldset;
    activeGroupId = (fieldset.dataset.group as SettingsGroupId | undefined) ?? activeGroupId;
    for (const groupEl of groups) groupEl.hidden = groupEl !== activeGroup;
    for (const [groupEl, navBtn] of navItems) {
      if (groupEl === activeGroup) navBtn.setAttribute('aria-current', 'true');
      else navBtn.removeAttribute('aria-current');
    }
    maintenance.hidden = false;
    scroll.scrollTop = 0;
  };
  for (const fieldset of groups) {
    const legend = fieldset.querySelector('legend')?.textContent ?? '';
    const navButton = node('button', 'settings-nav-item', legend);
    navButton.type = 'button';
    navButton.addEventListener('click', () => { search.value = ''; filterSettings(); showGroup(fieldset); });
    navItems.set(fieldset, navButton);
    nav.append(navButton);
  }
  function filterSettings(): void {
    const query = search.value.trim().toLocaleLowerCase();
    for (const fieldset of groups) {
      let visibleRows = 0;
      for (const child of Array.from(fieldset.children)) {
        if (!(child instanceof HTMLElement) || !child.classList.contains('settings-row')) continue;
        const visible = !query || child.textContent?.toLocaleLowerCase().includes(query) === true;
        child.hidden = !visible;
        if (visible) visibleRows++;
      }
      const hidden = !!query && visibleRows === 0;
      fieldset.hidden = query ? hidden : fieldset !== activeGroup;
      const navItem = navItems.get(fieldset);
      if (navItem) navItem.hidden = hidden;
    }
    let visibleMaintRows = 0;
    for (const child of Array.from(maintenance.children)) {
      if (!(child instanceof HTMLElement) || !child.classList.contains('settings-row')) continue;
      const visible = !query || child.textContent?.toLocaleLowerCase().includes(query) === true;
      child.hidden = !visible;
      if (visible) visibleMaintRows++;
    }
    maintenance.hidden = !!query && visibleMaintRows === 0;
    empty.hidden = !(!!query && groups.every(groupEl => groupEl.hidden) && maintenance.hidden);
    searchClear.hidden = search.value.length === 0;
  }
  search.addEventListener('input', filterSettings);
  searchClear.addEventListener('click', () => { search.value = ''; filterSettings(); search.focus(); });
  const initialFieldset = groups.find(groupEl => groupEl.dataset.group === activeGroupId) ?? groups[0];
  showGroup(initialFieldset);
  let focusTarget: HTMLElement | null = null;
  if (ctx.focus) {
    const targetRow = [...form.querySelectorAll<HTMLElement>('.settings-row')]
      .find(el => el.dataset.setting === ctx.focus);
    if (targetRow) {
      const owner = targetRow.closest<HTMLElement>('.settings-group');
      if (owner) showGroup(owner);
      targetRow.classList.add('settings-row-focus');
      focusTarget = targetRow.querySelector<HTMLElement>('button, input, select');
    }
  }
  body.append(searchWrap, nav, scroll, footer);

  const collect = (): Partial<Settings> => ({
    readOnlyMode: readOnly.checked,
    editorFont: draftEditorFont,
    localFontPath: draftEditorFont === 'local' ? draftLocalFontPath : undefined,
    fontSize: clampFontSize(parseInt(fontSize.value, 10) || 12),
    autoSaveSec: Math.max(0, parseInt(autosave.value, 10) || 0),
    autoSaveTarget: target.value as Settings['autoSaveTarget'],
    snapshotDir: snapshotDir || undefined,
    backupDir: backupDir || undefined,
    logDir: logDir || undefined,
    closeAutoSave: closeAutoSave.checked,
    backupKeep: Math.min(10, Math.max(0, parseInt(keep.value, 10) || 0)),
    protectionRetentionDays: retention.valueAsNumber,
    backupEnabled: backup.checked,
    theme: theme.value as Settings['theme'],
    mdDefaultMode: markdown.value as Settings['mdDefaultMode'],
    // 保存即视为用户的明确选择：迁移标记一并落盘，启动迁移此后不再改动这个偏好
    mdDefaultModeMigrated: true,
    mdAllowRemoteImages: remoteImages.checked,
    s3AllowLocalNetwork: s3AllowLocalNetwork.checked,
    mdReadingWidth: readingWidth.value as Settings['mdReadingWidth'],
    showMinimap: minimap.checked,
    minimapAutoHideShort: autoHideMinimap.checked,
    lineHl: line.enabled.checked ? line.picker.value : undefined,
    language: language.value as Lang,
    closeBehavior: close.value as Settings['closeBehavior'],
    rememberedCloseAction: draftRememberedClose,
    fileTreeShowAll: treeShowAll.checked,
    newDocSaveMode: saveMode.value === 'fixed' || saveMode.value === 'system' ? saveMode.value : 'current',
    newDocSaveDir: saveDir || null,
    newDocDirAsRoot: asRoot.checked,
  });

  function syncDraftState(): void {
    tx.draft = { ...tx.committed, ...collect() };
    syncTransactionDirtyKeys(tx);
  }
  form.addEventListener('input', syncDraftState);
  form.addEventListener('change', syncDraftState);

  let saved = false;
  const rollbackPreview = (): void => {
    if (previewedTheme) {
      applyTheme(tx.committed.theme ?? 'paper');
      previewedTheme = false;
    }
    if (previewedLineHl) {
      if (committedLineHlProp) document.documentElement.style.setProperty('--line-hl', committedLineHlProp);
      else if (tx.committed.lineHl) document.documentElement.style.setProperty('--line-hl', tx.committed.lineHl);
      else document.documentElement.style.removeProperty('--line-hl');
      previewedLineHl = false;
    }
  };

  const confirmDiscardIfDirty = (): boolean | Promise<boolean> => {
    syncDraftState();
    if (tx.dirtyKeys.size === 0) {
      rollbackPreview();
      return true;
    }
    const promptText = tr(
      'set.discardConfirm',
      '当前有未保存的设置修改，确定放弃并还原吗？',
      'You have unsaved settings changes. Discard them and revert?',
    );
    return Promise.resolve(dlgConfirm(promptText)).then(ok => {
      if (ok) rollbackPreview();
      return Boolean(ok);
    });
  };

  let mask: OverlayMask;
  cancel.addEventListener('click', () => {
    const allowed = confirmDiscardIfDirty();
    if (typeof allowed === 'boolean') {
      if (allowed) mask.close();
      return;
    }
    void allowed.then(ok => {
      if (ok && mask.isConnected) mask.close();
    });
  });

  const saveSettings = (): void => {
    if (!validDays(retention.valueAsNumber)) {
      retentionError.textContent = t('backend.protectionRetentionInvalid');
      retentionError.hidden = false;
      search.value = '';
      filterSettings();
      showGroup(retentionRow.closest<HTMLElement>('.settings-group') ?? initialFieldset);
      retention.focus();
      return;
    }
    syncDraftState();
    const rememberedCleared = tx.committed.rememberedCloseAction !== undefined && draftRememberedClose === undefined;
    const next: Record<string, unknown> = { ...ctx.getSettings(), ...collect() };
    // 已下线的设置字段不再随设置写回（凭据字段由壳层落盘前剔除）。
    for (const key of RETIRED_SETTING_KEYS) delete next[key];
    saved = true;
    if (rememberedCleared) ctx.clearRemembered();
    ctx.save(next as Settings);
    mask.close();
  };

  // Keep the action bar outside the scrolling form while retaining native Enter submission.
  form.id = `${prefix}-form`;
  form.noValidate = true; // Values retain the existing clamp-on-save behavior.
  save.setAttribute('form', form.id);
  form.addEventListener('submit', event => { event.preventDefault(); saveSettings(); });
  mask = overlayDialog(
    t('set.title'),
    body,
    () => {
      if (!saved) rollbackPreview();
    },
    { beforeClose: confirmDiscardIfDirty },
  );
  mask.classList.add('settings-mask');
  mask.querySelector('.ov-box')?.classList.add('settings-dialog');
  document.body.append(mask);
  // 词典分片加载失败：把语言下拉恢复为当前语言（原设置原样保留），表单留在面板里供重试
  ctx.onLanguageSettled = ok => {
    if (!ok && mask.isConnected) {
      language.value = getLang();
      syncDraftState();
    }
  };
  if (focusTarget) {
    const targetEl = focusTarget;
    // 让通用弹窗的首次聚焦落到目标控件（而不是对话框盒子），挂载后再滚动与聚焦。
    targetEl.setAttribute('autofocus', '');
    setTimeout(() => {
      targetEl.scrollIntoView?.({ block: 'center' });
      targetEl.focus({ preventScroll: true });
    }, 0);
  }
  // 打开时读取目录统计与图床凭据状态（原生能力缺失时保持静态占位）。
  refreshSnapshot();
  refreshBackup();
  refreshLog();
  refreshImageHostStatus();
  return mask;

  /** 图床摘要以落盘后的最新配置为准：打开设置时读一次，图床专项面板关闭后再读一次（面板里改了开关或凭据）。 */
  function refreshImageHostStatus(): void {
    const enabled = ctx.getSettings().imageHostEnabled;
    imageHostStatus.textContent = t(enabled ? 'set.ihOn' : 'set.ihOff');
    if (!enabled || !canInvoke()) return;
    try {
      void s3CredentialsStatus().then(status => {
        if (!mask.isConnected) return;
        imageHostStatus.textContent = credentialSummary(status);
      }).catch(() => void 0);
    } catch { /* Web 预览下不触发 */ }
  }

  function credentialSummary(status: S3CredentialStatus): string {
    const parts = [t('set.ihOn')];
    if (status.corrupted) parts.push(t('set.ihCorrupt'));
    else if (status.locked) parts.push(t('set.ihLocked'));
    else if (status.configured) {
      parts.push(tf('set.ihCredSaved', status.maskedAccessKey ?? '****'));
      if (status.storageMode === 'memory-only') parts.push(t('set.ihMemOnly'));
      if (!status.targetMatched) parts.push(t('set.ihUnbound'));
    } else parts.push(t('set.ihNoCreds'));
    return parts.join(' · ');
  }
}
