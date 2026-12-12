// @vitest-environment jsdom
// 001 界面语言真相源回归锁（P3-30，ARCHITECTURE「单一判决」）：
// 修前两处存储可各自漂移——settings.json 的 language（设置面板写入）与 localStorage 的
// ziedit-lang（setLang 写入）谁生效全看启动顺序：initI18n 在 main.ts 跑（读 localStorage），
// settingsLoad 是 IPC 晚到，于是「改了 settings.json 或迁移配置目录」后界面语言不跟随设置。
// 判决：settings.language 为唯一真相，localStorage 仅是启动早期的探测缓存，启动重同步回写。
import { describe, expect, it, beforeEach, vi } from 'vitest';
import { detectLang, getLang, setLang, syncLangFromSettings, t } from '../src/common/i18n';

const STORE_KEY = 'ziedit-lang';

describe('001 AC：界面语言真相源（P3-30）', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it('detectLang 首选启动缓存（settingsLoad 之前的第一屏语言）', () => {
    localStorage.setItem(STORE_KEY, 'en-US');
    expect(detectLang()).toBe('en-US');
    localStorage.setItem(STORE_KEY, 'zh-CN');
    expect(detectLang()).toBe('zh-CN');
  });

  it('settings.language 与缓存不一致时以设置为准，并回写缓存', () => {
    setLang('zh-CN');
    expect(syncLangFromSettings('en-US')).toBe(true); // 已切换：调用方须重建界面文案
    expect(getLang()).toBe('en-US');
    expect(localStorage.getItem(STORE_KEY)).toBe('en-US'); // 缓存被回写，下次首屏即为设置值
    expect(t('common.langEn')).toBeTruthy();
  });

  it('与当前一致/未设置/非法值 → 不切换（保持系统探测结果，不误伤）', () => {
    setLang('zh-CN');
    expect(syncLangFromSettings('zh-CN')).toBe(false);
    expect(syncLangFromSettings(undefined)).toBe(false);
    expect(syncLangFromSettings('fr-FR')).toBe(false);
    expect(getLang()).toBe('zh-CN');
  });

  it('切换到设置值后，再次同步为幂等（启动路径可重复调用）', () => {
    setLang('zh-CN');
    expect(syncLangFromSettings('en-US')).toBe(true);
    expect(syncLangFromSettings('en-US')).toBe(false);
    expect(getLang()).toBe('en-US');
  });
});

// ── 启动重同步的异步形态（boot 采用）：词典分片就位后才提交切换 ──
// 放在文件末尾并使用 vi.resetModules 取「只预载一种语言的冷缓存」：resetModules 会得到全新空 DICTS
// 的 i18n 实例，用例统一经动态导入拿同一份新实例断言，不复用文件顶层的旧实例。
describe('applyLangFromSettings：等目标语种词典就位再提交', () => {
  /** resetModules 后取新 i18n 实例并只预载 cache 语种（冷缓存单语），settings 语言即目标语种。 */
  async function coldStart(cache: 'zh-CN' | 'en-US') {
    vi.resetModules();
    localStorage.clear();
    localStorage.setItem(STORE_KEY, cache);
    const fresh = await import('../src/common/i18n');
    await fresh.initI18n();
    return fresh;
  }

  it('缓存 en、设置 zh：分片就位后才提交，取词命中中文译文（不直出键名）', async () => {
    const fresh = await coldStart('en-US');
    expect(fresh.getLang()).toBe('en-US');
    expect(fresh.dict('zh-CN')).toEqual({}); // 目标语种词典尚未加载
    await expect(fresh.applyLangFromSettings('zh-CN')).resolves.toBe(true);
    expect(fresh.getLang()).toBe('zh-CN');
    // 提交即命中目标语种译文：返回后调用方重建界面，没有「词典未就位、键名直出」的窗口
    expect(fresh.t('menu.fileF')).toBe('文件(F)');
    expect(localStorage.getItem(STORE_KEY)).toBe('zh-CN');
  });

  it('反向：缓存 zh、设置 en，同样等 en 分片就位后才提交', async () => {
    const fresh = await coldStart('zh-CN');
    await expect(fresh.applyLangFromSettings('en-US')).resolves.toBe(true);
    expect(fresh.getLang()).toBe('en-US');
    expect(fresh.t('menu.fileF')).toBe('File');
  });

  it('目标语种分片加载失败：不提交切换、向上抛错（调用方决定降级并记日志）', async () => {
    vi.doMock('../src/common/i18n/zh-CN', () => { throw new Error('zh chunk missing'); });
    vi.resetModules();
    try {
      localStorage.clear();
      localStorage.setItem(STORE_KEY, 'en-US');
      const fresh = await import('../src/common/i18n');
      await fresh.initI18n();
      await expect(fresh.applyLangFromSettings('zh-CN')).rejects.toThrow(); // 分片加载错误原样向上抛
      expect(fresh.getLang()).toBe('en-US'); // 失败不落任何状态
      // 失败不留 rejected 缓存：分片恢复后重试成功
      vi.doMock('../src/common/i18n/zh-CN', async importOriginal => importOriginal());
      await expect(fresh.applyLangFromSettings('zh-CN')).resolves.toBe(true);
      expect(fresh.t('menu.fileF')).toBe('文件(F)');
    } finally {
      vi.doUnmock('../src/common/i18n/zh-CN');
    }
  });
});
