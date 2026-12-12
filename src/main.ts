/// <reference types="vite/client" />
import './styles.css';
import './shell/menu-refinement.css';
import './shell/workbench-refinement.css';
import { detectLang, ensureLang, initI18n, setLang, type Lang } from './common/i18n';
import { logStartupFailure } from './common/startup-log';
import { boot } from './shell/app';

// 语种词典按需加载：initI18n 只取当前语种 chunk。词典分片加载失败不能停在静态骨架：
// 有限次重试 → 改用另一语种的可用词典启动 → 仍失败则降级启动（t() 直出键名，其余功能可用）。
// 每一步失败都同时写 WebView 控制台与本地运行日志，供「本地运行日志」页排查。
const LANG_CHUNK_TRIES = 3;

/** 启动入口唯一的词典准备决策：当前语种有限次重试 → 备用语种 → 降级。
 *  返回词典是否就位；boot 据此决定是否还需要对词典做兜底加载——降级启动时 boot 不再对
 *  同一份已知不可用的词典发起必然失败的加载（否则启动卡死在静态骨架）。 */
export async function prepareStartupDictionaries(): Promise<boolean> {
  const primary = detectLang();
  let firstError: unknown = null;
  for (let attempt = 1; attempt <= LANG_CHUNK_TRIES; attempt++) {
    try {
      await initI18n();
      return true;
    } catch (error) {
      firstError ??= error;
      logStartupFailure({ lang: primary, stage: 'dict-chunk', attempt: `${attempt}/${LANG_CHUNK_TRIES}`, error });
    }
  }
  const fallback: Lang = primary === 'zh-CN' ? 'en-US' : 'zh-CN';
  try {
    await ensureLang(fallback);
    setLang(fallback);
    logStartupFailure({ lang: fallback, stage: 'fallback-start', error: firstError });
    return true;
  } catch (error) {
    logStartupFailure({ lang: fallback, stage: 'degraded-start', error });
    return false;
  }
}

/** 完整启动：词典准备（含降级决策，结果传入 boot）→ 挂载工作台。 */
export async function main(): Promise<void> {
  const dictionaryReady = await prepareStartupDictionaries();
  await boot({ dictionaryReady });
}

// 构建产物自动启动；测试环境由用例显式调用 main() 演练真实入口。
if (!import.meta.env?.VITEST) void main();
