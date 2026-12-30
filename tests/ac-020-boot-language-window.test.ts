// @vitest-environment jsdom
// 启动语言窗口与设置面板语言切换的回归锁：
// - 冷缓存只载一种语种、settings.language 指向另一语种时，boot 必须等目标语种词典就位再重建
//   界面——重建后的实际文案是目标语种译文，不直出任何键名（旧实现先提交切换再重建，
//   重建时词典为空，键名直出后没有第二次重建，可一直留在 DOM 里）。
// - 手动切换语言在词典分片加载成功后才提交；连续两次切换以「最后请求的语言」为准，
//   第一次的分片晚到不得覆盖最后一次选择；目标分片加载失败时不切语言、保留旧设置并提示。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MODULE_LOAD_WAIT_MS, mountSkeleton, settle, shell, startShell } from './shell-behavior-harness';

// 键名直出的形状（命名空间.键名）；正文里不应出现这类串
const KEY_PATTERN = /\b(?:msg|act|set|menu|sb|st|tip|ctx|err|common|status)\.[A-Za-z]\w*/g;

/** 冷缓存单语启动：resetModules 得到空 DICTS 的新实例，只预载 cache 语种；
 *  settingsLoad 返回 settings 语言，随后完整跑一遍 boot。返回新 i18n 实例供断言。 */
async function bootCold(cache: 'zh-CN' | 'en-US', settings: string) {
  vi.resetModules();
  localStorage.clear();
  localStorage.setItem('ziedit-lang', cache);
  const i18n = await import('../src/common/i18n');
  await i18n.initI18n(); // 只预载缓存语种（detectLang 读 localStorage）
  const ipc = await import('../src/common/ipc');
  vi.mocked(ipc.settingsLoad).mockResolvedValue({ language: settings } as never);
  await startShell();
  return i18n;
}

/** 重建后的实际文案取自状态栏：它由未经替身的模块渲染，取词走 boot 所在的 i18n 实例。
 *  侧栏的取词函数经 harness 的 chrome 替身绑定在首次求值的模块注册表上，resetModules 后
 *  不跟随新实例（恒为中文基准），不能用来判定语言重同步的结果。 */
function statusText(): string {
  return document.getElementById('statusbar')?.textContent ?? '';
}

describe('boot 的语言重同步：词典就位后重建', () => {
  beforeEach(() => {
    localStorage.clear();
  });
  afterEach(() => { vi.useRealTimers(); });

  it('缓存 en、设置 zh：重建后的界面为中文译文，无键名直出', async () => {
    const i18n = await bootCold('en-US', 'zh-CN');
    expect(i18n.getLang()).toBe('zh-CN');
    expect(statusText()).toContain('就绪'); // 切换前是英文 Ready：重建后的实际文案换成目标语种
    expect(document.body.textContent?.match(KEY_PATTERN) ?? []).toEqual([]);
  });

  it('反向：缓存 zh、设置 en，重建后的界面为英文译文，无键名直出', async () => {
    const i18n = await bootCold('zh-CN', 'en-US');
    expect(i18n.getLang()).toBe('en-US');
    expect(statusText()).toContain('Ready'); // 切换前是中文「就绪」
    expect(document.body.textContent?.match(KEY_PATTERN) ?? []).toEqual([]);
  });
});

describe('设置面板的语言切换：成功才提交，最后请求优先（真实下拉与表单）', () => {
  /** 设置面板的语言下拉（dialog 挂在 document.body 上）。 */
  function languageSelect(): HTMLSelectElement {
    const select = document.querySelector('select[name="language"]');
    expect(select, '设置面板已打开且语言下拉存在').toBeTruthy();
    return select as HTMLSelectElement;
  }
  const fontSizeInput = (): HTMLInputElement => document.querySelector('input[name="fontSize"]') as HTMLInputElement;
  const pickLanguage = (lang: string): void => {
    const select = languageSelect();
    select.value = lang;
    select.dispatchEvent(new Event('change', { bubbles: true }));
  };
  const saveCalls = async () => {
    const ipc = await import('../src/common/ipc');
    return (vi.mocked(ipc.settingsSave).mock.calls.map(call => call[0] as { language?: string } | undefined));
  };
  /** 冷缓存只载 zh、en-US 分片挂起到放行，随后启动完整壳层。 */
  async function coldShellWithPendingEnChunk() {
    const { promise: enGate, resolve: releaseEn } = Promise.withResolvers<void>();
    vi.doMock('../src/common/i18n/en-US', async importOriginal => {
      await enGate;
      return importOriginal();
    });
    vi.resetModules();
    localStorage.clear();
    localStorage.setItem('ziedit-lang', 'zh-CN');
    const i18n = await import('../src/common/i18n');
    await i18n.initI18n(); // 只预载缓存语种
    // resetModules 不清 mock 状态：显式给本用例一份干净设置，防止前序用例的 settings.language 残留
    //（残留的 en-US 会让 boot 在打开设置之前就去等被闸住的 en 分片，用例假死）
    const ipc = await import('../src/common/ipc');
    vi.mocked(ipc.settingsLoad).mockResolvedValue({});
    await startShell();
    shell.actions.run('tools.settings');
    await vi.waitFor(() => expect(document.querySelector('select[name="language"]')).toBeTruthy(), { timeout: MODULE_LOAD_WAIT_MS });
    expect(languageSelect().value).toBe('zh-CN');
    // 等到动态导入确实填好词典再验证过期请求，避免未完成的导入越过用例边界。
    const releaseAndWait = async () => {
      releaseEn();
      await vi.waitFor(() => expect(Object.keys(i18n.dict('en-US')).length).toBeGreaterThan(0), { timeout: MODULE_LOAD_WAIT_MS });
    };
    return { i18n, releaseEn: releaseAndWait };
  }

  it('连续两次保存切换、第一次分片晚到：只有最后提交的语言生效；选回当前语言同样作废慢分片', async () => {
    const { i18n, releaseEn } = await coldShellWithPendingEnChunk();
    try {
      // 第一次：下拉选 en-US（草稿事务模式下未保存不写盘），点击保存发起异步分片加载
      pickLanguage('en-US');
      await settle();
      expect(i18n.getLang()).toBe('zh-CN');
      expect((await saveCalls()).length).toBe(0);
      const form1 = document.querySelector('form.settings-form') as HTMLFormElement;
      form1.requestSubmit();
      await settle();
      expect(i18n.getLang()).toBe('zh-CN');
      for (const write of await saveCalls()) expect(write?.language).not.toBe('en-US');

      // 再次打开设置并切回 zh-CN 保存，按「最后请求的语言」作废前一次挂起的 en 分片
      shell.actions.run('tools.settings');
      await vi.waitFor(() => expect(document.querySelector('select[name="language"]')).toBeTruthy(), { timeout: MODULE_LOAD_WAIT_MS });
      pickLanguage('zh-CN');
      (document.querySelector('form.settings-form') as HTMLFormElement).requestSubmit();
      await vi.waitFor(() => expect(i18n.getLang()).toBe('zh-CN'));
      const writesBeforeRelease = (await saveCalls()).length;
      await releaseEn();
      await settle();
      expect(i18n.getLang()).toBe('zh-CN');
      expect((await saveCalls()).length).toBe(writesBeforeRelease); // en 慢分片被作废，从未覆盖
    } finally {
      vi.doUnmock('../src/common/i18n/en-US');
    }
  });

  it('保存时目标分片加载失败：提示失败、语言保持当前语种、不落盘新语言', async () => {
    vi.doMock('../src/common/i18n/en-US', () => { throw new Error('en chunk missing'); });
    try {
      vi.resetModules();
      localStorage.clear();
      localStorage.setItem('ziedit-lang', 'zh-CN');
      const i18n = await import('../src/common/i18n');
      await i18n.initI18n();
      const ipc = await import('../src/common/ipc');
      vi.mocked(ipc.settingsLoad).mockResolvedValue({});
      await startShell();
      shell.actions.run('tools.settings');
      await vi.waitFor(() => expect(document.querySelector('select[name="language"]')).toBeTruthy(), { timeout: MODULE_LOAD_WAIT_MS });
      pickLanguage('en-US');
      expect((await saveCalls()).length).toBe(0); // 仅下拉选择不落盘
      (document.querySelector('form.settings-form') as HTMLFormElement).requestSubmit();
      await vi.waitFor(() => expect(shell.flash).toHaveBeenCalled(), { timeout: MODULE_LOAD_WAIT_MS }); // 失败提示
      expect(i18n.getLang()).toBe('zh-CN');
      for (const write of await saveCalls()) expect(write?.language).not.toBe('en-US');
    } finally {
      vi.doUnmock('../src/common/i18n/en-US');
    }
  });

  it('挂起期间继续编辑再保存：新语言不在分片就位前落盘，成功提交点落盘语言', async () => {
    const { i18n, releaseEn } = await coldShellWithPendingEnChunk();
    try {
      pickLanguage('en-US'); // 分片挂起
      await settle();
      // 挂起期间继续编辑表单
      fontSizeInput().value = '15';
      // 整表保存（真实 submit）：语言与其它字段同表提交，但新语言必须走成功提交点
      const form = document.querySelector('form.settings-form') as HTMLFormElement;
      expect(form, '设置表单存在').toBeTruthy();
      form.requestSubmit();
      await settle();
      // 面板已随保存关闭；此刻分片未就位：新语言不得落盘
      expect(document.querySelector('.settings-mask')).toBeNull();
      expect(i18n.getLang()).toBe('zh-CN');
      for (const write of await saveCalls()) expect(write?.language).not.toBe('en-US');
      // 放行分片：成功提交点落盘 en 语言并提交切换
      await releaseEn();
      await vi.waitFor(() => expect(i18n.getLang()).toBe('en-US'));
      const writes = await saveCalls();
      expect(writes.at(-1)?.language).toBe('en-US');
      expect(shell.getSettings().language).toBe('en-US');
    } finally {
      vi.doUnmock('../src/common/i18n/en-US');
    }
  });

  it('下拉修改语言后点取消并确认放弃：不提交、不落盘、不加载分片也不重开面板', async () => {
    const { i18n } = await coldShellWithPendingEnChunk();
    try {
      pickLanguage('en-US'); // 草稿态脏值，未保存
      await settle();
      const cancel = document.querySelector('.settings-footer button[type="button"]') as HTMLButtonElement;
      expect(cancel, '取消按钮存在').toBeTruthy();
      shell.confirm.mockResolvedValueOnce(true);
      cancel.click();
      await settle();
      expect(document.querySelector('.settings-mask')).toBeNull();
      expect(i18n.getLang()).toBe('zh-CN');
      expect(Object.keys(i18n.dict('en-US')).length).toBe(0);
      expect((await saveCalls()).length).toBe(0);
      expect(shell.flash).not.toHaveBeenCalled();
    } finally {
      vi.doUnmock('../src/common/i18n/en-US');
    }
  });

  it('下拉选择语言后继续编辑再保存，分片就位后新语言与草稿字段一同落盘', async () => {
    const { i18n, releaseEn } = await coldShellWithPendingEnChunk();
    try {
      pickLanguage('en-US');
      fontSizeInput().value = '15';
      expect((await saveCalls()).length).toBe(0); // 事务未提交前零落盘
      (document.querySelector('form.settings-form') as HTMLFormElement).requestSubmit();
      await settle();
      await releaseEn();
      await vi.waitFor(() => expect(i18n.getLang()).toBe('en-US'));
      const writes = await saveCalls();
      expect(writes.at(-1)?.language).toBe('en-US');
      expect(shell.getSettings().fontSize).toBe(15);
    } finally {
      vi.doUnmock('../src/common/i18n/en-US');
    }
  });
});

describe('真实入口的双词典持续失败：降级启动仍挂出可交互工作台', () => {
  it('双分片均拒绝：入口完成重试与降级决策，boot 据降级结果跳过重复加载，工作台照常挂出；每次失败都写运行日志', async () => {
    vi.doMock('../src/common/i18n/zh-CN', () => { throw new Error('zh chunk missing'); });
    vi.doMock('../src/common/i18n/en-US', () => { throw new Error('en chunk missing'); });
    // 本地运行日志写入失败不得影响启动：日志命令一律拒绝
    shell.invoke.mockImplementation(async (cmd: unknown) => {
      if (cmd === 'log_startup_failure') throw new Error('log backend unavailable');
      return null;
    });
    Object.assign(window, { __TAURI_INTERNALS__: {} }); // 启用桌面诊断路径（日志经 IPC 写运行日志）
    try {
      vi.resetModules();
      localStorage.clear();
      localStorage.setItem('ziedit-lang', 'zh-CN');
      const ipc = await import('../src/common/ipc');
      vi.mocked(ipc.settingsLoad).mockResolvedValue({});
      // 骨架与测试桥就位，但不在此处调 boot：boot 由真实入口（main.ts 的 main()）自己调用
      mountSkeleton();
      const entry = await import('../src/main');
      await entry.main(); // 旧实现：boot 首个 await 再次加载同一份不可用词典 → 启动卡死在静态骨架
      await settle();
      // 可交互工作台：状态栏已渲染（降级启动取词直出键名，但其余功能齐备、无未处理中断）
      expect(statusText().length).toBeGreaterThan(0);
    } finally {
      vi.doUnmock('../src/common/i18n/zh-CN');
      vi.doUnmock('../src/common/i18n/en-US');
      Reflect.deleteProperty(window, '__TAURI_INTERNALS__');
    }
    // 每次启动失败都写了本地运行日志，各带语种 / 阶段 / 次数 / 错误：
    // 当前语种重试 3 次（attempt=1/3..3/3）+ 最终降级 1 次
    // invoke 替身的入参是 unknown：只取带字符串 message 的载荷
    const messageOf = (payload: unknown): string => {
      if (typeof payload !== 'object' || payload === null || !('message' in payload) || typeof payload.message !== 'string') {
        throw new TypeError('启动诊断的 IPC 载荷应带字符串 message');
      }
      return payload.message;
    };
    const logCalls = shell.invoke.mock.calls.filter(call => call[0] === 'log_startup_failure');
    const messages = logCalls.map(call => messageOf(call[1]));
    const chunkLogs = messages.filter(message => /\bstage=dict-chunk\b/.test(message));
    expect(chunkLogs, '当前语种 3 次重试各记一条').toHaveLength(3);
    expect(chunkLogs.map(message => /\battempt=(\S+)/.exec(message)?.[1])).toEqual(['1/3', '2/3', '3/3']);
    const degradedLogs = messages.filter(message => /\bstage=degraded-start\b/.test(message));
    expect(degradedLogs, '最终降级记一条').toHaveLength(1);
    for (const message of chunkLogs) {
      expect(message).toMatch(/\blang=zh-CN\b/); // 当前语种（缓存探测）的重试
      // vitest 会把「工厂抛错」包成统一的 mock 错误：这里断言错误本体被记录（非空），
      // 语种 / 阶段 / 次数由上面的字段断言承担
      expect(message).toMatch(/\berror=\S/);
    }
    expect(degradedLogs[0]).toMatch(/\blang=en-US\b/); // 降级前的备用语种
    expect(degradedLogs[0]).toMatch(/\berror=\S/);
    shell.invoke.mockReset().mockImplementation(async () => null); // 清掉「日志命令必失败」的替身实现
  });
});
