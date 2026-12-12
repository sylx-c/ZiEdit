// i18n —— 界面多语言（简体中文 / English）
// 语言经设置持久化（settings.language），启动时应用；t(key) 取当前语言文案，
// 缺 key 回退到中文。切换语言时派发 'i18n-change' 事件，各视图重渲染。


import { parseError } from './errors';
import {
  humanizeBackendError as humanizeBackendErrorImpl,
  pptxLimitLabel as pptxLimitLabelImpl,
  renderErrorText as renderErrorTextImpl,
  withErrCode, type I18nTextBridge,
} from './i18n/errors';

export type Lang = 'zh-CN' | 'en-US';

const STORE_KEY = 'ziedit-lang';

// 语种缓存：首屏只加载当前语种 chunk（切语言、测试环境再补载另一语种）。
// zh-CN 是回退基准；t() 在当前语种未含某键时回退 zh-CN，再缺返回键本身。
const DICTS: Partial<Record<Lang, Record<string, string>>> = {};

async function loadLang(lang: Lang): Promise<void> {
  if (DICTS[lang]) return;
  DICTS[lang] = lang === 'zh-CN' ? (await import('./i18n/zh-CN')).ZH_CN : (await import('./i18n/en-US')).EN_US;
}

/** 确保某语种词典就位：切换语言、按设置生效前必须先 await（否则 t() 会短暂取到键本身） */
export function ensureLang(lang: Lang): Promise<void> {
  return loadLang(lang);
}

/** 两个语种全部就位（测试环境用；生产侧不要全量预载，保持首屏只取当前语种） */
export function preloadAllLangs(): Promise<void> {
  return Promise.all([loadLang('zh-CN'), loadLang('en-US')]).then(() => undefined);
}

/** 字典只读视图（i18n 一致性测试用：key 对齐 / 占位符一致 / 双向引用核对） */
export function dict(lang: Lang): Record<string, string> {
  return DICTS[lang] ?? {};
}

let current: Lang = 'zh-CN';

export function detectLang(): Lang {
  try {
    const saved = localStorage.getItem(STORE_KEY);
    if (saved === 'zh-CN' || saved === 'en-US') return saved;
  } catch {
    /* 非浏览器环境 */
  }
  const nav = typeof navigator !== 'undefined' ? navigator.language : '';
  return nav && nav.toLowerCase().startsWith('zh') ? 'zh-CN' : 'en-US';
}

export function getLang(): Lang {
  return current;
}

export function setLang(lang: Lang): void {
  if (current === lang) return;
  // 词典未就位时切换会短暂显示键名：先触发加载（不阻塞切换本身，调用方需要严格就位时自行 await ensureLang）
  void ensureLang(lang);
  current = lang;
  syncDocumentLang();
  try {
    localStorage.setItem(STORE_KEY, lang);
  } catch {
    /* 忽略持久化失败 */
  }
  window.dispatchEvent(new CustomEvent('i18n-change', { detail: lang }));
}

/** 键是否存在于任一已加载语种（zh-CN 基准优先）：用 hasOwnProperty 排除 Object.prototype 成员
 *  （constructor / toString / __proto__…），最近文件的文件名恰好是这些词时不得误判为文案键 */
export function hasKey(key: string): boolean {
  const zh = DICTS['zh-CN'];
  if (zh !== undefined && Object.prototype.hasOwnProperty.call(zh, key)) return true;
  const cur = DICTS[current];
  return cur !== undefined && Object.prototype.hasOwnProperty.call(cur, key);
}

/** 取当前语言文案；缺 key 回退中文，再缺返回 key 本身 */
export function t(key: string): string {
  return DICTS[current]?.[key] ?? DICTS['zh-CN']?.[key] ?? key;
}

/** 注入给 i18n/errors.ts 的取词桥：错误码 → 文案 的映射只依赖这三个回调，保持单向依赖 */
const bridge: I18nTextBridge = { t, tf, lang: () => current };

/** 幻灯片上限代码译成可读说明（文案表在 i18n/errors.ts） */
export function pptxLimitLabel(code: string): string {
  return pptxLimitLabelImpl(bridge, code);
}

/** 后端错误串 → 人话（哨兵表与规则在 i18n/errors.ts） */
export function humanizeBackendError(message: string): string {
  return humanizeBackendErrorImpl(bridge, message);
}

/** 给用户看的错误说明：后端哨兵与编码写回错误换成人话，其余消息原样。所有「打开 / 保存 / 读取失败」类
 *  提示都经这里取文案，不在各处手拼 parseError(...).message。 */
export function errorText(error: unknown): string {
  return humanizeBackendError(parseError(error).message);
}

/** 渲染失败说明：`kind` 决定前缀（公式 / 图表），`error` 是渲染链路给出的错误码或原因 */
export function renderErrorText(kind: 'math' | 'diagram', error: string): string {
  return renderErrorTextImpl(bridge, kind, error);
}

/** 取文案并插值：{0}/{1}… 依次替换为传入参数（便于英文语序调整）；
 *  err.* 键自动带错误码前缀「[E1003] 保存失败：…」（无码的 err 键不加前缀） */
export function tf(key: string, ...args: (string | number)[]): string {
  const text = t(key).replace(/\{(\d+)\}/g, (_m, i: string) => String(args[Number(i)] ?? ''));
  return withErrCode(key, text);
}

/** `<html lang>` 跟随界面语言：读屏软件的语音、字体回退与断行规则都按它选，不能永远停在页面写死的 zh-CN */
function syncDocumentLang(): void {
  if (typeof document !== 'undefined') document.documentElement.lang = current;
}

/** 初始化（启动时调用一次）：探测语种并只加载当前语种 chunk；调用方须待其完成再挂界面文案 */
export async function initI18n(): Promise<Lang> {
  current = detectLang();
  await ensureLang(current);
  syncDocumentLang();
  return current;
}

/** 启动重同步（语言真相源）：settings.language 为唯一真相，localStorage 仅是启动早期的
 *  探测缓存（settingsLoad 是 IPC，异步晚于首次绘制）。设置与缓存不一致时（外部改过 settings.json、
 *  换机迁移、旧版本残留）以设置为准就地切换并回写缓存。
 *  返回 true 表示已切换，调用方须重建已挂载的界面文案（chrome/侧栏）。 */
export function syncLangFromSettings(lang?: string): boolean {
  if (lang !== 'zh-CN' && lang !== 'en-US') return false; // 未显式设置：保持系统/缓存探测结果
  if (lang === current) return false;
  setLang(lang); // 内部回写 localStorage 缓存，兼容旧数据读取路径
  return true;
}

/** 启动重同步的异步形态（boot 采用）：设置值经校验后，先等目标语种词典分片就位，再提交 current
 *  与语言事件。调用方随后重建界面时取词必然命中目标语种——同步版会在分片到达前短暂直出键名。
 *  分片加载失败时向上抛错，由调用方决定降级策略（保持当前语种启动并记日志）。 */
export async function applyLangFromSettings(lang?: string): Promise<boolean> {
  if (lang !== 'zh-CN' && lang !== 'en-US') return false;
  if (lang === current) return false;
  await ensureLang(lang);
  syncLangFromSettings(lang);
  return true;
}
