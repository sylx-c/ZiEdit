// 首屏产物预算核算（可重复断言）。两个口径均对照 1.0.0 基线（~1.25 MB，当时双语词典内联在入口包里）：
// 1) HTML 静态 JS：index.html 里全部初始 <script src> 与 <link rel="modulepreload" href> 指向的 JS，
//    以 HTML 所在 URL 为基解析、按解析后的路径去重（属性换序、单引号、等价相对路径都算同一文件）；
//    入口以「type="module" 的 script」确认，不靠文件名猜测。判定阈值是固定字节数（见下方常量）。
// 2) 各语言启动必需 JS：口径 1 再加上该语种的词典分片——首帧取词之前必须读到的字节。每个语种
//    单独核算并判定。
// 失败条件：任一引用文件缺失、入口缺失、任一预期语种的词典分片缺失、任一口径超阈值。
// 用法：node scripts/bundle-budget.mjs（npm run build 之后执行）
import { readdirSync, readFileSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import process from "node:process";
import { invokedDirectly } from "./invoked-directly.mjs";

const distDir = () => fileUrlToRepoPath(new URL("../dist", import.meta.url));
const fileUrlToRepoPath = url => decodeURIComponent(url.pathname).replace(/^\/([A-Za-z]:)/, "$1");

/** 从 HTML 里取全部初始 JS 引用（script src + modulepreload href），保留原始 URL 与出现次序 */
export function staticScriptUrls(html) {
  const attrValue = (tag, name) => {
    const m = tag.match(new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'>]+))`, "i"));
    return m ? (m[1] ?? m[2] ?? m[3]) : null;
  };
  const tags = (html, name) => [...html.matchAll(new RegExp(`<${name}\\b[^>]*>`, "gi"))].map(m => m[0]);
  return [
    ...tags(html, "script").map(tag => attrValue(tag, "src")),
    ...tags(html, "link")
      .filter(tag => (attrValue(tag, "rel") ?? "").split(/\s+/).some(v => v.toLowerCase() === "modulepreload"))
      .map(tag => attrValue(tag, "href")),
  ].filter(url => url && /\.js(\?|#|$)/i.test(url));
}

/** 入口：type="module" 的 script src（首帧执行的模块入口，不靠文件名猜测） */
export function entryUrl(html) {
  const tags = [...html.matchAll(/<script\b[^>]*>/gi)].map(m => m[0]);
  const isModule = tag => /\btype\s*=\s*(?:"module"|'module'|module)(?=[\s>])/i.test(tag);
  const attrValue = tag => {
    const m = tag.match(/\bsrc\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/i);
    return m ? (m[1] ?? m[2] ?? m[3]) : null;
  };
  return tags.filter(isModule).map(attrValue).find(url => url && /\.js(\?|#|$)/i.test(url)) ?? null;
}

/** URL → dist 相对路径：以 index.html 所在目录（dist 根）为基解析。
 *  /assets/x.js、assets/x.js、./assets/x.js 解析到同一文件；查询串与 hash 丢弃。 */
export function distRelativePath(url) {
  return decodeURIComponent(url.split(/[?#]/)[0]).replace(/^\/+/, "").replace(/^(\.\/)+/, "");
}

/** 产物语种词典分片（i18n.ts 运行期动态 import 的语种包，不在 HTML 静态清单里）。语种取文件名开头。 */
export function dictionaryChunks(assetsDir) {
  const langs = { "zh-CN": null, "en-US": null };
  for (const name of readdirSync(assetsDir)) {
    const m = name.match(/^(zh-CN|en-US)[._-].*\.js$/i);
    if (m) langs[m[1].replace("_", "-")] ??= "assets/" + name;
  }
  return langs;
}

/** 两个口径的完整核算。返回 errors（非空即失败）与各口径字节数。 */
export function measureBudgets(dist) {
  const errors = [];
  const htmlPath = join(dist, "index.html");
  let html;
  try {
    html = readFileSync(htmlPath, "utf8");
  } catch {
    return { errors: [`dist/index.html 不可读（先 npm run build）：${htmlPath}`] };
  }
  const entryUrlValue = entryUrl(html);
  if (!entryUrlValue) errors.push("index.html 没有 type=module 的入口 script");
  const unique = [...new Set(staticScriptUrls(html).map(distRelativePath))];
  if (unique.length === 0) errors.push("index.html 没有引用任何初始 JS");

  const files = [];
  const bytesOf = file => {
    const path = join(dist, file);
    try {
      return statSync(path).size;
    } catch {
      errors.push(`引用的产物不存在：${file}`);
      return 0;
    }
  };
  for (const file of unique) {
    const bytes = bytesOf(file);
    files.push({ path: file, bytes });
  }
  const staticTotal = files.reduce((sum, f) => sum + f.bytes, 0);
  const entryBytes = entryUrlValue ? bytesOf(distRelativePath(entryUrlValue)) : 0;

  const dicts = {};
  const assetsDir = join(dist, "assets");
  try {
    const chunks = dictionaryChunks(assetsDir);
    for (const [lang, file] of Object.entries(chunks)) {
      if (!file) {
        errors.push(`缺少 ${lang} 语种词典分片（assets/ 下应有 ${lang}*.js）`);
        continue;
      }
      dicts[lang] = { file, bytes: bytesOf(file) };
    }
  } catch {
    errors.push(`dist/assets 目录不可读：${assetsDir}`);
  }
  const bootTotals = Object.fromEntries(Object.entries(dicts).map(([lang, d]) => [lang, staticTotal + d.bytes]));
  return { errors, files, staticTotal, entryBytes, dicts, bootTotals };
}

const BASELINE = 1_250_000; // 1.0.0 基线约 1.25 MB（按十进制计，双语词典内联在入口包里；取同值里较小的口径，降幅不会算高）
const MIN_DROP = 0.45; // 空窗口冷启动首屏初始加载总量较基线下降不少于 45%
const FIRST_SCREEN_LIMIT = Math.round(BASELINE * (1 - MIN_DROP)); // 687,500 B：静态总量与各语言启动必需 JS 共用的上限
const ENTRY_LIMIT = 500_000; // 核心入口单份初始加载资源不超过 500 KB
const kb = b => `${(b / 1024).toFixed(1)} KB`;

export function main() {
  const result = measureBudgets(distDir());
  if (result.errors.length > 0) {
    for (const error of result.errors) console.error(`FAIL: ${error}`);
    process.exit(1);
  }
  console.log("── HTML 静态 JS ──");
  for (const file of result.files) console.log(`${file.path}: ${kb(file.bytes)}`);
  console.log(
    `initial static JS total: ${kb(result.staticTotal)}  entry: ${kb(result.entryBytes)}  ` +
    `drop vs baseline: ${((1 - result.staticTotal / BASELINE) * 100).toFixed(1)}%`,
  );
  console.log("── 各语言启动必需 JS（静态清单 + 语种词典分片） ──");
  for (const [lang, dict] of Object.entries(result.dicts)) console.log(`${dict.file}: ${kb(dict.bytes)}`);
  for (const [lang, bytes] of Object.entries(result.bootTotals)) {
    console.log(`boot-required ${lang}: ${kb(bytes)}  drop vs baseline: ${((1 - bytes / BASELINE) * 100).toFixed(1)}%`);
  }
  const failed = [];
  if (result.staticTotal > FIRST_SCREEN_LIMIT) failed.push(`HTML 静态 JS 总量 ${result.staticTotal} > ${FIRST_SCREEN_LIMIT}`);
  if (result.entryBytes > ENTRY_LIMIT) failed.push(`主入口 ${result.entryBytes} > ${ENTRY_LIMIT}`);
  for (const [lang, bytes] of Object.entries(result.bootTotals)) {
    if (bytes > FIRST_SCREEN_LIMIT) failed.push(`${lang} 启动必需 JS ${bytes} > ${FIRST_SCREEN_LIMIT}`);
  }
  if (failed.length > 0) {
    for (const line of failed) console.error(`FAIL: ${line}`);
    process.exit(1);
  }
  console.log("bundle budget OK");
}

if (invokedDirectly(process.argv[1], import.meta.url)) main();
