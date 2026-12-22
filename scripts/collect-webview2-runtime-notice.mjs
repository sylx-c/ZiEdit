#!/usr/bin/env node
/** WebView2 Runtime（Windows 安装包随包的 Evergreen 引导器，及其在缺少运行库的机器上安装时下载的运行库）许可条款：采集、转换与离线复核。
 *
 * 用法：node scripts/collect-webview2-runtime-notice.mjs            # 默认 --check：离线逐字节复核三份材料
 *       node scripts/collect-webview2-runtime-notice.mjs --collect  # 联网从官方来源更新，再执行同一复核
 *
 * 来源固定为 https://developer.microsoft.com/microsoft-edge/api/eula/webview2（JSON；evergreenHtml 为完整条款 HTML）。
 *   - compliance/third-party-sources/webview2-runtime/eula-response.json      原始 JSON（逐字节保存）
 *   - public/third-party-licenses/Microsoft-WebView2-Runtime.txt              转换后的纯文本条款（随安装包分发）
 *   - src-tauri/windows/installer-license.txt                                  项目 LICENSE + 分隔标题 + 上述完整条款
 *     （tauri.conf.json 的 bundle.licenseFile：交互式 NSIS 的许可页要求阅读微软条款，静默安装也随包携带同一份文本）
 *   - 同目录 manifest.json 记录来源 URL、转换规则与三份材料的字节数 / SHA-256。
 * --check 不联网：由原始 JSON 重算转换与合并结果，要求与落盘文件逐字节一致、含全部关键条款标记；转换后若残留
 * 未解码的实体（&name; / &#NNN;）按失败处理——不静默丢字。导入本模块不联网、不写文件。 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { invokedDirectly } from './invoked-directly.mjs';

export const SOURCE_URL = 'https://developer.microsoft.com/microsoft-edge/api/eula/webview2';
export const SOURCE_HOST = 'developer.microsoft.com';
export const CONVERSION_VERSION = 1;
export const CONVERSION_RULES = 'evergreenHtml only: block tags (p, div, h1-h6, ul, ol, li, hr, br) become line breaks; <li> becomes "- "; remaining tags are removed without altering their text; entities decoded (&nbsp; &amp; &lt; &gt; &quot; &#39; and numeric forms); whitespace inside a block collapsed to single spaces, one blank line between blocks; no summarising.';
/** 必须出现在转换文本里的条款标记：标题、可分发代码定义、再分发授权、SmartScreen 告知与开源组件来源入口 */
export const REQUIRED_MARKERS = ['MICROSOFT EDGE WEBVIEW2 RUNTIME', 'DISTRIBUTABLE CODE', 'You may copy and distribute the object code', 'Required SmartScreen notice', 'thirdpartysource.microsoft.com'];
/** 安装器许可页里项目许可与微软条款之间的分隔说明（纯 ASCII，NSIS 文本许可页稳妥） */
export const INSTALLER_LICENSE_SEPARATOR = [
  'ZiEdit itself is licensed under the MIT License reproduced above.',
  '',
  'The Microsoft Edge WebView2 Evergreen bootstrapper bundled with the ZiEdit Windows installer, and the',
  'Microsoft Edge WebView2 Runtime it downloads on machines where the runtime is missing, are NOT covered',
  'by that license (the macOS and Linux packages do not bundle them). ZiEdit redistributes them under the',
  'Microsoft Edge WebView2 Runtime license terms reproduced in full below, which apply to that runtime',
  'and bootstrapper only. Those terms include the Required SmartScreen notice and describe information',
  'collection and automatic updates; the open-source components contained in the runtime are available',
  'through the source links given in the terms.',
].join('\n');
const RULE = '='.repeat(79);

const sha256 = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const NAMED_ENTITIES = { nbsp: '\u00a0', amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const BLOCK_CLOSE = /<\/\s*(?:p|div|h[1-6]|ul|ol|li|table|tr)\s*>/gi;
const BLOCK_VOID = /<\s*(?:br|hr)\b[^>]*>/gi;
const BLOCK_OPEN = /<\s*(?:p|div|h[1-6]|ul|ol|table|tr)\b[^>]*>/gi;
const LIST_ITEM_OPEN = /<\s*li\b[^>]*>/gi;
const ANY_TAG = /<[^>]*>/g;

/** HTML 条款 → 纯文本。只做结构转换（换行 / 列表符号 / 去标签 / 解实体 / 折叠空白），不改动任何条文措辞。 */
export function eulaText(html) {
  if (typeof html !== 'string' || html.length === 0) throw new Error('evergreenHtml is missing or empty');
  // 源码里的换行与缩进只是折行排版、不是结构：先压成空格，换行一律由块级标签产生（一个段落 = 一行）
  let text = html.replace(/<!--[\s\S]*?-->/g, '').replace(/\s+/g, ' ');
  text = text.replace(BLOCK_CLOSE, '\n').replace(BLOCK_VOID, '\n').replace(BLOCK_OPEN, '\n');
  text = text.replace(LIST_ITEM_OPEN, '\n- ');
  text = text.replace(ANY_TAG, '');
  // 单遍解码：替换结果不再被扫描（&amp;lt; 得到字面量 &lt;，不会被二次解成 <）
  text = text.replace(/&([^;\s&]+);/g, (entity, body) => {
    if (body[0] === '#') {
      const hex = body[1] === 'x' || body[1] === 'X';
      const digits = body.slice(hex ? 2 : 1);
      if (!(hex ? /^[0-9a-fA-F]+$/ : /^[0-9]+$/).test(digits)) throw new Error(`Unresolvable numeric entity ${entity}`);
      const code = Number.parseInt(digits, hex ? 16 : 10);
      if (code <= 0 || code > 0x10ffff) throw new Error(`Unresolvable numeric entity ${entity}`);
      return String.fromCodePoint(code);
    }
    const named = NAMED_ENTITIES[body.toLowerCase()];
    if (named === undefined) throw new Error(`Undecoded entity &${body}; — extend the decoder instead of dropping text`);
    return named;
  });
  if (/&[^;\s&]+;/.test(text)) throw new Error(`Undecoded entity remains: ${text.match(/&[^;\s&]+;/)[0]}`);
  const lines = text.split(/\r?\n/).map(line => line.replace(/\s+/g, ' ').trim());
  const out = [];
  for (const line of lines) {
    if (line === '' && out[out.length - 1] === '') continue;
    out.push(line);
  }
  while (out.length && out[0] === '') out.shift();
  while (out.length && out[out.length - 1] === '') out.pop();
  return out.join('\n') + '\n';
}

/** 安装器许可页全文：项目 LICENSE + 分隔说明 + 微软完整条款 */
export function installerLicenseText(projectLicense, terms) {
  return `${String(projectLicense).trim()}\n\n${RULE}\n\n${INSTALLER_LICENSE_SEPARATOR}\n\n${RULE}\n\n${String(terms).trim()}\n`;
}

/** 条款文本必须含全部关键标记；返回缺失项（空数组 = 通过） */
export function missingMarkers(text) {
  return REQUIRED_MARKERS.filter(marker => !text.includes(marker));
}

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const evidenceDir = path.join(root, 'compliance/third-party-sources/webview2-runtime');
export const OUTPUTS = {
  response: path.join(evidenceDir, 'eula-response.json'),
  terms: path.join(root, 'public/third-party-licenses/Microsoft-WebView2-Runtime.txt'),
  installer: path.join(root, 'src-tauri/windows/installer-license.txt'),
  manifest: path.join(evidenceDir, 'manifest.json'),
};
const relative = file => path.relative(evidenceDir, file).split(path.sep).join('/');

/** 由原始 JSON 推导三份材料应有的字节（转换与合并都是纯函数，--check 与 --collect 共用同一实现） */
export function deriveMaterials(responseBytes) {
  const html = JSON.parse(responseBytes.toString('utf8')).evergreenHtml;
  const terms = Buffer.from(eulaText(html), 'utf8');
  const missing = missingMarkers(terms.toString('utf8'));
  if (missing.length) throw new Error('Converted terms lack required markers: ' + missing.join(' | '));
  const installer = Buffer.from(installerLicenseText(fs.readFileSync(path.join(root, 'LICENSE'), 'utf8'), terms.toString('utf8')), 'utf8');
  return { response: Buffer.from(responseBytes), terms, installer };
}

function manifestFor(materials, collectedAt) {
  const describe = (key, role) => ({ path: relative(OUTPUTS[key]), role, bytes: materials[key].length, sha256: sha256(materials[key]) });
  return {
    schemaVersion: 1,
    component: 'Microsoft Edge WebView2 Runtime (Evergreen bootstrapper bundled by the Tauri NSIS downloadBootstrapper mode; the runtime itself is downloaded from Microsoft at install time when missing)',
    license: 'Proprietary Microsoft license terms; redistributable object code only under the reproduced terms. Not an MIT/BSD loader.',
    sourceUrl: SOURCE_URL,
    sourceHost: SOURCE_HOST,
    conversionVersion: CONVERSION_VERSION,
    conversionRules: CONVERSION_RULES,
    requiredMarkers: REQUIRED_MARKERS,
    collectedAt,
    files: [
      describe('response', 'Raw upstream JSON (evergreenHtml holds the complete license terms HTML); unmodified'),
      describe('terms', 'Converted plain-text license terms; shipped with the installer under third-party-licenses/'),
      describe('installer', 'NSIS license page text (bundle.licenseFile): project LICENSE + separator + WebView2 terms'),
    ],
  };
}

/** --check：原始响应、转换文本、安装器许可页与清单逐字节一致；不联网 */
export function checkMaterials() {
  const problems = [];
  for (const file of Object.values(OUTPUTS)) if (!fs.existsSync(file)) problems.push(`Missing ${relative(file)} — run with --collect once`);
  if (problems.length) return { ok: false, problems };
  const materials = deriveMaterials(fs.readFileSync(OUTPUTS.response));
  const manifest = JSON.parse(fs.readFileSync(OUTPUTS.manifest, 'utf8'));
  for (const [key, file] of Object.entries(OUTPUTS)) {
    if (key === 'manifest') continue;
    const actual = fs.readFileSync(file);
    if (!actual.equals(materials[key])) problems.push(`${relative(file)} differs from the material derived from the raw upstream response — rerun --collect and review the upstream change`);
    const recorded = manifest.files.find(item => item.path === relative(file));
    if (!recorded) problems.push(`manifest.json does not record ${relative(file)}`);
    else if (recorded.bytes !== actual.length || recorded.sha256 !== sha256(actual)) problems.push(`manifest.json hash/size mismatch for ${relative(file)}`);
  }
  if (manifest.sourceUrl !== SOURCE_URL || manifest.conversionVersion !== CONVERSION_VERSION) problems.push('manifest.json source URL / conversion version drift');
  return { ok: problems.length === 0, problems, files: manifest.files };
}

/** --collect：从官方来源取回、落盘三份材料与清单，再执行同一复核 */
export async function collectMaterials({ fetchImpl = fetch } = {}) {
  const response = await fetchImpl(SOURCE_URL, { redirect: 'follow' });
  const final = new URL(response.url || SOURCE_URL);
  if (response.status !== 200 || final.protocol !== 'https:' || final.host !== SOURCE_HOST) throw new Error(`Unexpected EULA source: status ${response.status}, final URL ${final}`);
  const responseBytes = Buffer.from(await response.arrayBuffer());
  const materials = deriveMaterials(responseBytes);
  fs.mkdirSync(evidenceDir, { recursive: true });
  const collectedAt = new Date().toISOString().slice(0, 10);
  for (const key of ['response', 'terms', 'installer']) fs.writeFileSync(OUTPUTS[key], materials[key]);
  fs.writeFileSync(OUTPUTS.manifest, JSON.stringify(manifestFor(materials, collectedAt), null, 2) + '\n');
  return checkMaterials();
}

if (invokedDirectly(process.argv[1], import.meta.url)) {
  const args = new Set(process.argv.slice(2));
  if ([...args].some(arg => !['--check', '--collect'].includes(arg)) || (args.has('--check') && args.has('--collect'))) {
    console.error('Usage: collect-webview2-runtime-notice.mjs [--check | --collect]');
    process.exit(2);
  }
  const result = args.has('--collect') ? await collectMaterials() : checkMaterials();
  console.log(JSON.stringify({ mode: args.has('--collect') ? 'collect' : 'check', ok: result.ok, sourceUrl: SOURCE_URL, files: result.files ?? [], problems: result.problems ?? [] }, null, 2));
  process.exit(result.ok ? 0 : 1);
}
