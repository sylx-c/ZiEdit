// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { dict, setLang, t, tf } from '../src/common/i18n';
import { DEFAULT_SETTINGS, RETIRED_SETTING_KEYS, recoveryClearAll, s3CredentialsStatus, trayAvailable, type S3CredentialStatus, type Settings } from '../src/common/ipc';
import { openSettingsDialog, type SettingsFormDraft, type SettingsGroupId } from '../src/shell/settings';
import { imageHostConfigOf } from '../src/markdown-view/imagehost';
import type { OverlayMask } from '../src/shell/chrome';

vi.mock('../src/common/ipc', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/common/ipc')>();
  return {
    ...actual,
    validateUserDir: vi.fn(async (path: string) => path),
    trayAvailable: vi.fn(async () => true),
    recoveryClearAll: vi.fn(async () => ({ clearedFiles: 1, freedBytes: 100, skippedOtherFiles: 0 })),
    s3CredentialsStatus: vi.fn(async (): Promise<S3CredentialStatus> => ({
      configured: false, storageMode: 'memory-only', maskedAccessKey: null, targetMatched: true, corrupted: false, locked: false,
    })),
  };
});

const masks: OverlayMask[] = [];
afterEach(() => {
  for (const mask of masks.splice(0).reverse()) mask.close();
  document.body.replaceChildren(); setLang('zh-CN');
  document.documentElement.className = 'th-paper';
  document.documentElement.dataset.tone = 'light';
  document.documentElement.style.removeProperty('--line-hl');
  delete (window as Window & { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__;
  vi.clearAllMocks();
});

function must<T>(value: T | null | undefined, label: string): T {
  if (value == null) throw new Error(`Missing ${label}`);
  return value;
}

function fixture(initial: Settings = {}, options: { group?: SettingsGroupId; draft?: SettingsFormDraft; focus?: string; pickLocalFont?: () => Promise<string | null> } = {}) {
  let current: Settings = { ...DEFAULT_SETTINGS, ...initial };
  const save = vi.fn((next: Settings) => { current = next; });
  const switchLanguage = vi.fn();
  const clearRemembered = vi.fn(() => { current = { ...current, rememberedCloseAction: undefined }; });
  const browseSnapshot = vi.fn<(path?: string) => Promise<string | null>>().mockResolvedValue(null);
  const importLocalFont = vi.fn(async () => { current = { ...current, editorFont: 'local' as const }; });
  /** 专项工具（图床面板等）绕开通用保存、直接落盘的配置变化。 */
  const setCurrent = (patch: Partial<Settings>): void => { current = { ...current, ...patch }; };
  const openImageHost = vi.fn();
  const openAbout = vi.fn();
  const mask = openSettingsDialog({
    getSettings: () => current, save, switchLanguage, clearRemembered, browseSnapshot,
    importLocalFont, openImageHost, openAbout, ...options,
  });
  masks.push(mask);
  const input = (name: string) => must(mask.querySelector<HTMLInputElement>(`input[name="${name}"]`), `input[name="${name}"]`);
  const select = (name: string) => must(mask.querySelector<HTMLSelectElement>(`select[name="${name}"]`), `select[name="${name}"]`);
  const button = (key: string) => must([...mask.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent === t(key)), `button ${key}`);
  return { mask, input, select, button, save, switchLanguage, clearRemembered, browseSnapshot, importLocalFont, openImageHost, setCurrent, current: () => current };
}
function change(el: HTMLInputElement | HTMLSelectElement, value: string | boolean) {
  if (typeof value === 'boolean') (el as HTMLInputElement).checked = value;
  else el.value = value;
  el.dispatchEvent(new Event('change', { bubbles: true }));
}
/** 恢复快照目录行的路径输出节点。面板里有多个 <output>（新建文档固定目录、快照目录、备份目录、日志），
 *  不能只按标签名取第一个：按所在行的标签文字定位。 */
function snapshotOutputOf(mask: HTMLElement): HTMLOutputElement | null {
  return [...mask.querySelectorAll<HTMLElement>('.settings-row')]
    .find(row => row.querySelector('.settings-label')?.textContent === t('set.snapDir'))?.querySelector('output') ?? null;
}
const rowOf = (mask: HTMLElement, key: string): HTMLElement | undefined =>
  [...mask.querySelectorAll<HTMLElement>('.settings-row')]
    .find(row => row.querySelector('.settings-label')?.textContent?.startsWith(t(key)));
const visibleGroups = (mask: HTMLElement) => [...mask.querySelectorAll<HTMLElement>('fieldset')].filter(g => !g.hidden);
const confirmButton = (primary: boolean): HTMLButtonElement => must(
  document.querySelector<HTMLButtonElement>(`.ov-mask:not(.settings-mask) .dlg-btn${primary ? '.primary' : ':not(.primary)'}`),
  primary ? 'confirm OK' : 'confirm Cancel',
);

describe('设置结构与状态', () => {
  it.each(['zh-CN', 'en-US'] as const)('五个分组与全部字段均有可访问标签，操作栏不随正文滚动（%s）', lang => {
    setLang(lang);
    const f = fixture();
    const groups = [...f.mask.querySelectorAll<HTMLElement>('fieldset')];
    expect(groups).toHaveLength(5);
    expect(groups.map(group => group.dataset.group)).toEqual(['general', 'editor', 'markdown', 'files', 'diagnostics']);
    expect(groups.map(group => group.querySelector('legend')?.textContent)).toEqual([
      t('set.grpGeneral'), t('set.grpEditor'), t('set.grpMarkdown'), t('set.grpFiles'), t('set.grpDiagnostics'),
    ]);
    for (const control of f.mask.querySelectorAll<HTMLInputElement | HTMLSelectElement>('input, select')) {
      expect(control.getAttribute('aria-label') || control.labels?.[0]?.textContent).toBeTruthy();
    }
    expect(f.mask.textContent).not.toMatch(/set\.(intro|hint\w+)/);
    expect(f.mask.querySelector('.settings-scroll .settings-footer')).toBeNull();
    const submit = must(f.mask.querySelector<HTMLButtonElement>('button[type=submit]'), 'submit');
    expect(submit.form).toBe(f.mask.querySelector('form'));
    expect([...f.select('theme').options].map(o => o.value)).toEqual(['paper', 'warm', 'classic', 'graphite', 'black', 'pine']);
    expect(f.mask.querySelector('[role=region]')?.getAttribute('tabindex')).toBe('0');
  });

  it('兼容默认值并保存 Markdown 宽度、图床局域网开关与缩略图偏好；搜索可过滤分组', () => {
    const f = fixture();
    expect(f.select('mdReadingWidth').value).toBe('standard');
    expect(f.input('minimapAutoHideShort').checked).toBe(false);
    expect(f.input('s3AllowLocalNetwork').checked).toBe(false);
    expect(imageHostConfigOf({}).cfg.s3AllowLocalNetwork).toBe(false);
    change(f.select('mdReadingWidth'), 'wide');
    change(f.input('minimapAutoHideShort'), true);
    change(f.input('s3AllowLocalNetwork'), true);
    const search = must(f.mask.querySelector<HTMLInputElement>('.settings-search'), 'search');
    search.value = '字号'; search.dispatchEvent(new Event('input', { bubbles: true }));
    expect(f.mask.querySelectorAll('fieldset:not([hidden])')).toHaveLength(1);
    f.button('ed.save').click();
    expect(f.current()).toMatchObject({ mdReadingWidth: 'wide', minimapAutoHideShort: true, s3AllowLocalNetwork: true });
    expect(imageHostConfigOf(f.current() as Record<string, unknown>).cfg.s3AllowLocalNetwork).toBe(true);
  });

  it('已有 Markdown 文件默认用渲染预览打开（选项依次为 渲染预览 / 即时渲染 / 源码视图）；远程图片默认不加载，可显式开启', () => {
    const f = fixture();
    expect(f.select('mdDefaultMode').value).toBe('preview');
    expect([...f.select('mdDefaultMode').options].map(option => option.value)).toEqual(['preview', 'ir', 'source']);
    // 历史非法值回落渲染预览，不把坏值带进下拉框
    expect(fixture({ mdDefaultMode: 'split' as never }).select('mdDefaultMode').value).toBe('preview');
    // 这一项只管「打开已有的 Markdown 文件」，说明文字紧跟在标签下方
    expect(rowOf(f.mask, 'set.mdDefault')?.querySelector('.settings-hint')?.textContent).toBe(t('set.mdDefaultHint'));
    // 远程图片默认拒绝：新配置里复选框未勾选；显式开启后保存值为 true
    expect(f.input('mdAllowRemoteImages').checked).toBe(false);
    change(f.select('mdDefaultMode'), 'source');
    change(f.input('mdAllowRemoteImages'), true);
    f.button('ed.save').click();
    // 保存即视为用户的明确选择：迁移标记随保存落盘，启动迁移此后不再改动这个偏好
    expect(f.current()).toMatchObject({ mdDefaultMode: 'source', mdDefaultModeMigrated: true, mdAllowRemoteImages: true });
    // 已显式保存过的取值原样保留：显式 false 不因默认值变化被改写，显式 true 回到面板仍是勾选
    const kept = fixture({ mdAllowRemoteImages: false });
    expect(kept.input('mdAllowRemoteImages').checked).toBe(false);
    kept.button('ed.save').click();
    expect(kept.current()).toMatchObject({ mdAllowRemoteImages: false });
    expect(fixture({ mdAllowRemoteImages: true }).input('mdAllowRemoteImages').checked).toBe(true);
  });

  it('常规设置里不再有已下线的开关：界面只保留一套出厂视觉，Word 纸张只在文档视图里切换', () => {
    const f = fixture();
    for (const name of ['headerLayout', 'uiDensity', 'sidebarTabs', 'tintedToolbarIcons', 'mdTableHeaderDark', 'docxPaper']) {
      expect(f.mask.querySelector(`[name="${name}"]`), `不应再有设置项 ${name}`).toBeNull();
    }
    // 列标线收口为「视图 → 列标线」开关（内置默认 80/120），设置面板不再显示列位输入框
    expect(f.mask.querySelector('[name="columnMarkers"]')).toBeNull();
    // 六套皮肤完整保留
    expect([...f.select('theme').options].map(o => o.value)).toEqual(['paper', 'warm', 'classic', 'graphite', 'black', 'pine']);
    // Markdown 分组：默认打开形态、阅读宽度、远程图片、局域网图床开关
    const group = must([...f.mask.querySelectorAll('fieldset')].find(g => g.querySelector('legend')?.textContent === t('set.grpMarkdown')), 'markdown group');
    const names = [...group.querySelectorAll('input, select')].map(control => control.getAttribute('name'));
    expect(names).toEqual(['mdDefaultMode', 'mdReadingWidth', 'mdAllowRemoteImages', 's3AllowLocalNetwork']);
  });

  it('携带历史旧键的配置：打开不报错、没有对应控件，保存后无关偏好原样保留', () => {
    const legacy = {
      theme: 'black', docxPaper: 'white', fontSize: 13,
      headerLayout: 'classic', tintedToolbarIcons: true, uiDensity: 'comfortable', sidebarTabs: 'all',
      mdTableHeaderDark: true, columnMarkers: [80, 120], showRuler: false,
    } as unknown as Settings;
    const f = fixture(legacy);
    expect(f.mask.isConnected).toBe(true);
    expect(f.select('theme').value).toBe('black');
    change(f.select('theme'), 'pine');
    f.button('ed.save').click();
    expect(f.save).toHaveBeenCalledOnce();
    expect(f.current()).toMatchObject({ theme: 'pine', docxPaper: 'white', fontSize: 13 });
    // 已下线的键不再随保存写回（与启动时读入即丢弃同一份清单）
    const firstSave = f.save.mock.calls[0];
    const saved = (firstSave ? firstSave[0] : {}) as Record<string, unknown>;
    for (const key of RETIRED_SETTING_KEYS) expect(saved).not.toHaveProperty(key);
  });

  it('纯草稿事务：脏状态下取消或按 Esc 弹窗确认并完整回滚瞬态预览，保存前全部偏好不落盘', async () => {
    const cancel = fixture({ theme: 'paper', imageHostEnabled: true, s3Region: 'existing' });
    change(cancel.select('theme'), 'black');
    expect(document.documentElement.classList.contains('th-black')).toBe(true);
    expect(cancel.save).not.toHaveBeenCalled();

    // 取消触发二次确认：先点「取消」留在面板，再点「确定」放弃并回滚主题预览
    cancel.button('common.cancel').click();
    expect(cancel.mask.isConnected).toBe(true);
    confirmButton(false).click();
    await Promise.resolve();
    expect(cancel.mask.isConnected).toBe(true);
    expect(document.documentElement.classList.contains('th-black')).toBe(true);

    cancel.input('fontSize').focus();
    cancel.input('fontSize').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    expect(cancel.mask.isConnected).toBe(true);
    confirmButton(true).click();
    await vi.waitFor(() => expect(cancel.mask.isConnected).toBe(false));
    expect(cancel.save).not.toHaveBeenCalled();
    expect(document.documentElement.classList.contains('th-paper')).toBe(true);

    const f = fixture({ imageHostEnabled: true, s3Region: 'existing' });
    change(f.select('theme'), 'graphite');
    change(f.input('readOnlyMode'), true);
    change(f.input('fontSize'), '99');
    change(f.input('autoSaveSec'), '-5');
    change(f.input('backupKeep'), '27');
    change(f.select('autoSaveTarget'), 'file');
    change(f.select('mdDefaultMode'), 'preview');
    f.button('ed.save').click();
    expect(f.save).toHaveBeenCalledOnce();
    expect(f.current()).toMatchObject({ theme: 'graphite', readOnlyMode: true, fontSize: 18,
      autoSaveSec: 0, backupKeep: 10, autoSaveTarget: 'file', mdDefaultMode: 'preview', imageHostEnabled: true, s3Region: 'existing' });
    expect(f.mask.isConnected).toBe(false);
  });

  it('语言、导入字体与清除关闭记忆全部收敛至草稿事务：点保存才持久化，放弃则完全不提交', async () => {
    const pickLocalFont = vi.fn(async () => 'C:\\Fonts\\Custom.ttf');
    const f = fixture({ rememberedCloseAction: 'tray', language: 'zh-CN' }, { pickLocalFont });
    const clear = f.button('set.clearRemembered');
    expect(clear.hidden).toBe(false);
    change(f.select('closeBehavior'), 'exit');
    expect(clear.hidden).toBe(true);
    change(f.select('closeBehavior'), 'ask');
    expect(clear.hidden).toBe(false);
    clear.click();
    // 清除关闭记忆仅作用于草稿，未点保存不调用 clearRemembered 也不写盘
    expect(f.clearRemembered).not.toHaveBeenCalled();
    expect(clear.hidden).toBe(true);

    // 切换语言仅修改草稿，不立即持久化
    change(f.select('language'), 'en-US');
    expect(f.switchLanguage).not.toHaveBeenCalled();
    expect(f.save).not.toHaveBeenCalled();

    // 选择本地字体仅作用于草稿
    f.button('set.chooseFont').click();
    await vi.waitFor(() => expect(pickLocalFont).toHaveBeenCalledOnce());
    expect(f.save).not.toHaveBeenCalled();

    // 点击保存统一落盘
    f.button('ed.save').click();
    expect(f.clearRemembered).toHaveBeenCalledOnce();
    expect(f.save).toHaveBeenCalledOnce();
    expect(f.current()).toMatchObject({
      language: 'en-US',
      editorFont: 'local',
      localFontPath: 'C:\\Fonts\\Custom.ttf',
    });
  });

  it('破坏性维护操作（清空快照/备份/日志）独立于表单之外并强制二次确认', async () => {
    const f = fixture({ snapshotDir: '/snapshots' });
    const maintenance = must(f.mask.querySelector<HTMLElement>('[data-section="maintenance"]'), 'maintenance section');
    expect(f.mask.querySelector('form')?.contains(maintenance)).toBe(false);
    const snapClear = must(maintenance.querySelector<HTMLButtonElement>('[data-maintenance-action="clearSnapshots"]'), 'clearSnapshots');
    expect(maintenance.querySelector('[data-maintenance-action="clearBackups"]')).not.toBeNull();
    expect(maintenance.querySelector('[data-maintenance-action="clearLogs"]')).not.toBeNull();
    snapClear.click();
    // 二次确认框弹出；点取消不执行清空
    confirmButton(false).click();
    await Promise.resolve();
    expect(recoveryClearAll).not.toHaveBeenCalled();
    // 再点一次并确认才执行清空
    snapClear.click();
    confirmButton(true).click();
    await vi.waitFor(() => expect(recoveryClearAll).toHaveBeenCalledOnce());
  });

  it('当前行高亮支持自定义与一键恢复默认；备份保留份数随备份开关禁用', () => {
    const f = fixture({ backupEnabled: false });
    const resetBtn = must(f.mask.querySelector<HTMLButtonElement>('[data-action="resetLineHl"]'), 'resetLineHl');
    expect(resetBtn.disabled).toBe(true);
    expect(f.input('lineHl').disabled).toBe(true);
    expect(f.input('backupKeep').disabled).toBe(true);
    change(f.input('backupEnabled'), true);
    expect(f.input('backupKeep').disabled).toBe(false);
    change(f.input('lineHlEnabled'), true);
    change(f.input('lineHl'), '#654321');
    expect(f.input('lineHl').disabled).toBe(false);
    expect(resetBtn.disabled).toBe(false);
    // 点恢复默认：立即撤销自定义、禁灰取色器并禁用恢复按钮
    resetBtn.click();
    expect(f.input('lineHlEnabled').checked).toBe(false);
    expect(f.input('lineHl').disabled).toBe(true);
    expect(resetBtn.disabled).toBe(true);
    // 再重新选一次并保存确认可落盘
    change(f.input('lineHlEnabled'), true);
    change(f.input('lineHl'), '#654321');
    f.button('ed.save').click();
    expect(f.current().lineHl).toBe('#654321');
  });

  it('保存结果不再包含旧版文档版式、对比配色与大纲颜色字段', () => {
    const legacy = { legacyDocLayout: 'prose', diffColors: { add: '#0f0' }, outlineCur: '#fff' } as unknown as Settings;
    const f = fixture(legacy);
    f.button('ed.save').click();
    expect(f.current()).not.toHaveProperty('legacyDocLayout');
    expect(f.current()).not.toHaveProperty('diffColors');
    expect(f.current()).not.toHaveProperty('outlineCur');
  });

  it('固定目录：路径输出节点挂在行内并可见（未设置时提示未选择），选择后即时更新、清除后回空', async () => {
    const flush = async (): Promise<void> => { for (let i = 0; i < 10; i++) await Promise.resolve(); };
    const outputOf = (f: { mask: HTMLElement }) => rowOf(f.mask, 'set.saveDir')?.querySelector<HTMLOutputElement>('output.settings-path');

    const unset = fixture();
    expect(outputOf(unset), '固定目录行必须挂上路径输出节点').not.toBeNull();
    expect(outputOf(unset)?.textContent).toBe(t('set.saveDirUnset'));

    const chosen = fixture({ newDocSaveDir: 'D:\\notes' });
    const chosenOut = must(outputOf(chosen), 'saveDir output');
    expect(chosenOut.textContent).toBe('D:\\notes');
    expect(chosenOut.title, '路径过长省略时悬停能看到全文').toBe('D:\\notes');
    const controls = must(chosenOut.parentElement, 'saveDir controls');
    expect(controls.classList.contains('settings-directory')).toBe(true);
    expect([...controls.children].map(el => el.tagName)).toEqual(['OUTPUT', 'BUTTON', 'BUTTON']);
    const buttons = controls.querySelectorAll<HTMLButtonElement>('button');
    expect(buttons[0]?.textContent).toBe(t('set.saveDirBrowse'));
    expect(buttons[1]?.textContent).toBe(t('set.saveDirClear'));

    chosen.browseSnapshot.mockResolvedValueOnce('E:\\docs');
    buttons[0]?.click();
    await flush();
    expect(chosen.browseSnapshot).toHaveBeenCalledWith('D:\\notes');
    expect(chosenOut.textContent).toBe('E:\\docs');

    chosen.browseSnapshot.mockResolvedValueOnce(null); // 取消选择：保留原路径
    buttons[0]?.click();
    await flush();
    expect(chosenOut.textContent).toBe('E:\\docs');

    buttons[1]?.click();
    expect(chosenOut.textContent).toBe(t('set.saveDirUnset'));
    chosen.button('ed.save').click();
    expect(chosen.current().newDocSaveDir).toBeNull();
  });

  it('未设置固定目录时联动开关置灰并显示前置说明，设置后恢复可用', () => {
    const unset = fixture();
    expect(unset.input('newDocDirAsRoot').disabled).toBe(true);
    expect(rowOf(unset.mask, 'set.saveAsRoot')?.querySelector('.settings-hint')?.textContent).toBe(t('set.saveAsRootHint'));

    const chosen = fixture({ newDocSaveDir: 'D:\\notes', newDocDirAsRoot: true });
    expect(chosen.input('newDocDirAsRoot').disabled).toBe(false);
    expect(chosen.input('newDocDirAsRoot').checked).toBe(true);
    expect(rowOf(chosen.mask, 'set.saveAsRoot')?.querySelector('.settings-hint')).not.toBeNull();
    expect(chosen.input('newDocDirAsRoot').labels?.[0]?.querySelector('.settings-hint')?.hasAttribute('hidden')).toBe(true);
  });

  it('目录选择只暂存，取消选择保留路径，恢复默认与关闭后迟到结果安全', async () => {
    const f = fixture({ snapshotDir: '/old' });
    const snapshotOutput = (): HTMLOutputElement | null => snapshotOutputOf(f.mask);
    const snapshotButtons = (): HTMLButtonElement[] =>
      [...must(rowOf(f.mask, 'set.snapDir'), 'snapDir row').querySelectorAll<HTMLButtonElement>('button')];
    f.browseSnapshot.mockResolvedValueOnce('/chosen');
    snapshotButtons()[0]?.click();
    await vi.waitFor(() => expect(snapshotOutput()?.textContent?.startsWith('/chosen')).toBe(true));
    expect(f.browseSnapshot).toHaveBeenCalledWith('/old');
    expect(f.save).not.toHaveBeenCalled();
    snapshotButtons()[0]?.click();
    await vi.waitFor(() => expect(snapshotButtons()[0]?.disabled).toBe(false));
    expect(snapshotOutput()?.textContent?.startsWith('/chosen')).toBe(true);
    snapshotButtons()[1]?.click();
    f.button('ed.save').click();
    expect(f.current().snapshotDir).toBeUndefined();
    const late = fixture({ snapshotDir: '/old' });
    let resolve: (value: string) => void = () => {};
    late.browseSnapshot.mockReturnValue(new Promise(done => { resolve = done; }));
    [...must(rowOf(late.mask, 'set.snapDir'), 'late snapDir row').querySelectorAll<HTMLButtonElement>('button')][0]?.click();
    late.mask.close(); resolve('/late');
    await Promise.resolve();
    expect(snapshotOutputOf(late.mask)?.textContent?.startsWith('/old')).toBe(true);
    expect(late.save).not.toHaveBeenCalled();
  });

  it('没有系统托盘时「最小化到托盘」不可选并说明原因；有托盘时保持可选', async () => {
    vi.mocked(trayAvailable).mockResolvedValue(false);
    const noTray = fixture({ closeBehavior: 'ask' });
    const trayOption = must([...noTray.select('closeBehavior').options].find(o => o.value === 'tray'), 'tray option');
    const noTrayHint = must(rowOf(noTray.mask, 'set.closeBehavior')?.querySelector<HTMLElement>('.settings-hint'), 'tray hint');
    await vi.waitFor(() => expect(trayOption.disabled).toBe(true));
    expect(noTrayHint.hidden).toBe(false);
    expect(noTrayHint.textContent).toBe(t('set.closeTrayUnavailable'));

    vi.mocked(trayAvailable).mockResolvedValue(true);
    const withTray = fixture({ closeBehavior: 'tray' });
    for (let i = 0; i < 10; i++) await Promise.resolve();
    expect([...withTray.select('closeBehavior').options].find(o => o.value === 'tray')?.disabled).toBe(false);
    expect(rowOf(withTray.mask, 'set.closeBehavior')?.querySelector<HTMLElement>('.settings-hint')?.hidden).toBe(true);
    expect(withTray.select('closeBehavior').value).toBe('tray');
  });

  it('带入草稿重建后保留未保存值并停留原分组', () => {
    const draft: SettingsFormDraft = {
      activeGroupId: 'editor',
      values: { theme: 'black', fontSize: 16 },
      dirty: true,
    };
    const rebuilt = fixture({}, { draft });
    expect(visibleGroups(rebuilt.mask)).toHaveLength(1);
    expect(visibleGroups(rebuilt.mask)[0]?.querySelector('legend')?.textContent).toBe(t('set.grpEditor'));
    expect(rebuilt.select('theme').value).toBe('black');
    expect(rebuilt.input('fontSize').value).toBe('16');
  });

  it.each([
    ['zh-CN', ['字体', '图床', '缩略图', '备份', '日志']],
    ['en-US', ['Font', 'Image host', 'minimap', 'backup', 'log']],
  ] as const)('搜索可跨组命中常用关键词（%s）', (lang, keywords) => {
    setLang(lang);
    const f = fixture();
    const search = must(f.mask.querySelector<HTMLInputElement>('.settings-search'), 'search');
    const allGroups = [...f.mask.querySelectorAll<HTMLElement>('fieldset')];
    for (const keyword of keywords) {
      search.value = keyword;
      search.dispatchEvent(new Event('input', { bubbles: true }));
      const visible = visibleGroups(f.mask);
      expect(visible.length, keyword).toBeGreaterThanOrEqual(1);
      const needle = keyword.toLocaleLowerCase();
      for (const shown of visible) expect(shown.textContent?.toLocaleLowerCase(), keyword).toContain(needle);
      for (const other of allGroups.filter(group => !visible.includes(group))) expect(other.hidden, keyword).toBe(true);
    }
  });

  it('设置项文案不再出现「旧版 / 经典 / legacy」', () => {
    for (const lang of ['zh-CN', 'en-US'] as const) {
      for (const [key, value] of Object.entries(dict(lang))) {
        if (!key.startsWith('set.')) continue;
        expect(value, `${lang} ${key}`).not.toMatch(/旧版文档|经典|[Ll]egacy/);
      }
    }
  });

  it('未修改时 Escape 直接关闭并恢复原焦点', async () => {
    const trigger = document.createElement('button'); document.body.append(trigger); trigger.focus();
    const f = fixture();
    await vi.waitFor(() => expect(document.activeElement).not.toBe(trigger));
    f.input('fontSize').focus();
    f.input('fontSize').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    expect(f.mask.isConnected).toBe(false);
    expect(f.save).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(trigger);
  });
});

describe('分类页签与搜索扁平模式', () => {
  const search = (f: { mask: HTMLElement }) => must(f.mask.querySelector<HTMLInputElement>('.settings-search'), 'search');
  const clearBtn = (f: { mask: HTMLElement }) => must(f.mask.querySelector<HTMLButtonElement>('.dlg-search-clear'), 'clearBtn');
  const tabs = (f: { mask: HTMLElement }) => [...f.mask.querySelectorAll<HTMLButtonElement>('.settings-nav-item')];
  const type = (f: { mask: HTMLElement }, value: string) => {
    const el = search(f); el.value = value; el.dispatchEvent(new Event('input', { bubbles: true }));
  };

  it('初始仅显示一个分组，首个页签携带 aria-current', () => {
    const f = fixture();
    expect(visibleGroups(f.mask)).toHaveLength(1);
    expect(visibleGroups(f.mask)[0]?.querySelector('legend')?.textContent).toBe(t('set.grpGeneral'));
    const current = tabs(f).filter(b => b.getAttribute('aria-current') === 'true');
    expect(current).toHaveLength(1);
    expect(current[0]?.textContent).toBe(t('set.grpGeneral'));
  });

  it('点击页签切换可见分组并转移 aria-current', () => {
    const f = fixture();
    const filesTab = must(tabs(f).find(b => b.textContent === t('set.grpFiles')), 'files tab');
    filesTab.click();
    expect(visibleGroups(f.mask)).toHaveLength(1);
    expect(visibleGroups(f.mask)[0]?.querySelector('legend')?.textContent).toBe(t('set.grpFiles'));
    expect(filesTab.getAttribute('aria-current')).toBe('true');
    expect(tabs(f).find(b => b.textContent === t('set.grpGeneral'))?.hasAttribute('aria-current')).toBe(false);
  });

  it('搜索跨组扁平展示，清除钮恢复当前分组并回焦输入框', () => {
    const f = fixture();
    tabs(f).find(b => b.textContent === t('set.grpGeneral'))?.click();
    type(f, '字号');
    expect(visibleGroups(f.mask)[0]?.querySelector('legend')?.textContent).toBe(t('set.grpEditor'));
    expect(clearBtn(f).hidden).toBe(false);
    clearBtn(f).click();
    expect(search(f).value).toBe('');
    expect(clearBtn(f).hidden).toBe(true);
    expect(visibleGroups(f.mask)).toHaveLength(1);
    expect(visibleGroups(f.mask)[0]?.querySelector('legend')?.textContent).toBe(t('set.grpGeneral'));
    expect(document.activeElement).toBe(search(f));
  });

  it('搜索态点击页签：清空搜索并整组展示该分组', () => {
    const f = fixture();
    type(f, '字号');
    expect(clearBtn(f).hidden).toBe(false);
    tabs(f).find(b => b.textContent === t('set.grpMarkdown'))?.click();
    expect(search(f).value).toBe('');
    expect(visibleGroups(f.mask)).toHaveLength(1);
    expect(visibleGroups(f.mask)[0]?.querySelector('legend')?.textContent).toBe(t('set.grpMarkdown'));
    expect(f.mask.querySelector<HTMLElement>('.settings-empty')?.hidden).toBe(true);
  });

  it('无匹配查询显示空态，恢复匹配后空态隐去、页签可见性同步', () => {
    const f = fixture();
    type(f, '绝不存在的查询词xyz');
    expect(visibleGroups(f.mask)).toHaveLength(0);
    const empty = must(f.mask.querySelector<HTMLParagraphElement>('.settings-empty'), 'empty');
    expect(empty.hidden).toBe(false);
    expect(tabs(f).every(b => b.hidden)).toBe(true);
    type(f, '主题');
    expect(empty.hidden).toBe(true);
    expect(tabs(f).some(b => !b.hidden)).toBe(true);
    expect(visibleGroups(f.mask)[0]?.querySelector('legend')?.textContent).toBe(t('set.grpGeneral'));
  });

  it('直达分组并聚焦指定配置行', () => {
    const f = fixture({}, { group: 'files', focus: 'backupDir' });
    expect(visibleGroups(f.mask)[0]?.querySelector('legend')?.textContent).toBe(t('set.grpFiles'));
    expect(f.mask.querySelector('[data-setting="backupDir"]')?.classList.contains('settings-row-focus')).toBe(true);
  });
});

describe('图床摘要行', () => {
  const statusOf = (mask: HTMLElement): string =>
    must(rowOf(mask, 'set.ihSummary')?.querySelector('.settings-status')?.textContent, 'image host status');
  const status = (patch: Partial<S3CredentialStatus>): S3CredentialStatus => ({
    configured: false, storageMode: 'os-secret-service', maskedAccessKey: null, targetMatched: true, corrupted: false, locked: false, ...patch,
  });

  it('图床专项面板关闭后，摘要按落盘后的开关与凭据状态即时刷新（保存 / 锁定 / 停用）', async () => {
    (window as Window & { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__ = {};
    vi.mocked(s3CredentialsStatus).mockResolvedValue(status({ configured: true, maskedAccessKey: 'WLAC…EY01' }));
    const f = fixture();
    expect(statusOf(f.mask)).toBe(t('set.ihOff'));
    f.openImageHost.mockImplementation(async () => { f.setCurrent({ imageHostEnabled: true }); });
    f.button('set.ihConfigure').click();
    await vi.waitFor(() => expect(statusOf(f.mask)).toBe([t('set.ihOn'), tf('set.ihCredSaved', 'WLAC…EY01')].join(' · ')));
    vi.mocked(s3CredentialsStatus).mockResolvedValue(status({ locked: true }));
    f.openImageHost.mockImplementation(async () => void 0);
    f.button('set.ihConfigure').click();
    await vi.waitFor(() => expect(statusOf(f.mask)).toBe([t('set.ihOn'), t('set.ihLocked')].join(' · ')));
    const calls = vi.mocked(s3CredentialsStatus).mock.calls.length;
    f.openImageHost.mockImplementation(async () => { f.setCurrent({ imageHostEnabled: false }); });
    f.button('set.ihConfigure').click();
    await vi.waitFor(() => expect(statusOf(f.mask)).toBe(t('set.ihOff')));
    expect(vi.mocked(s3CredentialsStatus).mock.calls.length).toBe(calls);
  });
});
