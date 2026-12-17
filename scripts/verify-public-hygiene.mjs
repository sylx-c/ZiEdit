#!/usr/bin/env node
/**
 * 公开卫生体检：受追踪（或即将追踪）的文件里不得有——
 *   A. 私密路径 / 占位文件 / 已删除的死文件被追踪
 *   B. 内部资料路径（docs/tmp、docs/pivotal、.specify …）出现在公开文件里
 *   C. 开发机绝对路径与凭据
 *   D. 公开源码注释里的内部批次 / 规则 / 任务 / 评审编号与过程用语
 *   E. 版本号在 package.json / Cargo.toml / tauri.conf.json 与公开文档之间不一致
 *   F. src 下零引用的死模块
 *   G. 同类工具名（其他编辑器 / 查看器 / 对比工具）出现在公开代码、注释、文案或文件名里
 * 任一项命中即退出码 1。用法：node scripts/verify-public-hygiene.mjs [--root <dir>] [--json]
 * 历史模式：node scripts/verify-public-hygiene.mjs --history <ref> [<ref>…] [--json]
 *   对给定引用可达对象（树路径、文本 blob、二进制 blob 内嵌文本、提交说明、附注标签说明）
 *   复用同一套规则做只读扫描，输出脱敏定位（引用 / 对象 ID 前缀 / 路径 / 规则号 / 行号），有命中退出码 1。
 * 作为模块导入时导出 audit() 与 auditHistory()，供测试构造夹具目录调用。
 */
import { invokedDirectly } from './invoked-directly.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, execSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';

const here = path.dirname(fileURLToPath(import.meta.url));
const toPosix = f => f.split(path.sep).join('/');

/** 与 .git/hooks/pre-push 的 PATH_PAT / ALLOW_PAT 同源：新增内部目录时两处同步更新 */
const PRIVATE_TRACKED = [
  /^(\.ignore|AGENTS\.md|PIVOTAL\.md)$/,
  /^(\.ziedit-work|tmp|webview-dev|\.specify|specs|\.dsh|\.dsh-vision-router|\.agents|\.zcode|\.workbuddy|\.mimosa|\.claude|\.omo|\.opencode|\.playwright-mcp|\.slim|\.superpowers|\.kilo|\.kilocode)\//,
  /^\.env(\..*)?$/, /^\.npmrc$/,
  file => file.startsWith('docs/') && !/^docs\/(CHANGELOG|USER-GUIDE)\.md$/.test(file),
  /(^|\/)(id_rsa.*|id_ed25519.*)$/,
  /\.(key|pem|p12|pfx|kdbx|har|pcap|pcapng|dmp|asar)$/i,
];
const DEAD_FILES = ['src/shell/wysiwyg-leave.ts', 'tests/ac-007-ir-leave.test.ts'];
const PLACEHOLDER = /(^|\/)\.gitkeep$/;

/** 内部资料路径（与 pre-push 的 MSG_PAT 同源）；.gitignore 必须列出它们才能忽略，属豁免 */
const INTERNAL_PATH = /(?<![\w-]\/)docs\/(?:tmp|pivotal|changes|PRD|design)(?![A-Za-z])|\.specify|\.agents\/|\bAGENTS\.md\b|\bPIVOTAL\b|归线|polaris/;
const INTERNAL_PATH_ALLOW = new Set([
  '.gitignore',
  'vite.config.ts',                                  // dev server 忽略列表
  'scripts/capture-website-assets.mjs',              // 网站素材路径净化器：必须点名这些路径
  'scripts/verify-public-hygiene.mjs',               // 本脚本：必须点名这些路径
  'scripts/capture-website-assets.test.mjs',         // 路径净化夹具
  'scripts/build-provenance.test.mjs',               // 路径净化夹具
  'scripts/check-release-notes.mjs',                 // 发布说明守卫：必须点名这些内部术语才能拦截
  'scripts/publish-release.test.mjs',                // 发布说明守卫夹具：逐项注入内部术语
  'tests/gates/gate-lib-hosting.test.ts',            // 运行目录解析夹具
  'tests/gates/run-impacted.test.ts',                // 增量门禁计划的私密路径分类夹具
]);
// 路径分隔符：源码里的 `\\` 转义串、单个反斜杠与正斜杠都算。用户名为占位（x / u / me / Default / Example）、
// CI runner（/home/runner）的路径不是开发机路径
const PLACEHOLDER_USER = '(?!\\\\?(?:x|u|me|Default|Example)(?:\\\\|[\\\\/]|[\'"\\s]|$))';
const MACHINE_PATH = new RegExp(`(?:^|[^A-Za-z])[A-Za-z]:(?:\\\\\\\\|\\\\|/)(?:Users|Project|Projects|Apps)(?:\\\\\\\\|\\\\|/)${PLACEHOLDER_USER}|(?:^|[^A-Za-z])/(?:home|Users)/(?!runner/|u/|x/|me/|Default/|Example/)[A-Za-z0-9_.-]+/`);
// 本脚本必须把要拦截的路径形态写成字面量：不对它自己做本机路径扫描
const MACHINE_PATH_SKIP = new Set(['scripts/verify-public-hygiene.mjs']);
const MACHINE_PATH_ALLOW = new Map([
  ['compliance/third-party-sources/ring-notices/files/src/testutil.rs', /C:\\Users\\Example\\/], // 上游源码原文
]);
const SECRET = [
  ['AWS access key', /\bAKIA[0-9A-Z]{16}\b/],
  ['private key', /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  ['GitHub token', /\bghp_[A-Za-z0-9]{36}\b|\bgithub_pat_[A-Za-z0-9_]{22,}\b/],
  ['Slack token', /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/],
];

/** 公开源码注释里的考古标记（只在注释区间内判定） */
const ARCHAEOLOGY = [
  ['批次号', /(?<!ADR[ -])(?<![\w.,:+-])0\d\d(?![\w.:%-])/],
  ['规则号 / 需求编号', /\d{3} ?规则 ?\d|\b规则 ?\d+[a-z]?(?:\.\d+)?|子 ?PRD|\bPRD\b|\bREQ-\d|\bFR-?\d+\b|\bUS\d\b|\bSC-00\d/],
  ['任务 / 验收编号', /\bT0\d\d\b|\bAC-?\d+\b|\bF\d{3}-\d\d\b|\bD-T\d+-\d+\b|(?<!tests\/)\bac-0\d\d\b/],
  ['评审 / 整改编号', /\bH-\d|\bP\d-\d+\b|\bRUST-\d+|\bBE[12]\b|\bSEC-\d+\b|\bM\d-\d+\b|\bZ\d{3}\b|\bRL-\d+\b|\bC-\d\b|\bA-\d+\b|收口 #\d|反馈 ?\d+|\bR\d{1,2} ?[:：]/],
  ['批次（中文）', /批\s?(?:\d+|[A-Z]|[一二三四五六七八九十])(?![\u4e00-\u9fa5])/],
  ['过程用语', /修前|修中|修后|根修|清偿|走查|所有者|评审|复验|审计|定稿|拍板|用户反馈|oracle 修|perf Pass|\bdemo\b|阶段 ?[一二三四1-4]\b/],
  ['日期', /(?<!Version=)\b20\d\d-\d\d-\d\d\b(?<!2024-01-01)/],
  ['开发版本号', /\bv\d+\.\d+\b/],
];
const THIRD_PARTY_VERSION_LINE = /octicons|pdf\.js|pdfjs/;   // 第三方版本号属来源说明，允许
const ARCHAEOLOGY_SCOPE = file => (/^src\/.*\.(ts|css)$/.test(file) && !/\.test\.ts$|\.d\.ts$/.test(file)) || file === 'src-tauri/Cargo.toml' || /^src-tauri\/src\/.*\.rs$/.test(file);
const SKIP_TEXT = /^(public\/renderers|public\/pdfjs-assets|public\/fonts|public\/font-licenses|public\/third-party-licenses|compliance\/third-party-sources\/license-evidence|node_modules|dist|src-tauri\/target)\//;
const TEXT_EXT = /\.(ts|tsx|js|mjs|cjs|css|json|md|html|toml|rs|yml|yaml|txt|svg|xml|lock|gitignore|gitattributes|npmrc|py|sh|ps1)$/i;
const MAX_BYTES = 8 * 1024 * 1024;
/** 归档文件（tar / tar.gz / tgz / 单文件 gz）不受 MAX_BYTES 限制：逐成员解包后按文本规则扫描 */
const ARCHIVE_EXT = /\.(?:tar\.gz|tgz|tar|gz|crate)$/i;
const ARCHIVE_MAX_BYTES = 256 * 1024 * 1024;
const ARCHIVE_MEMBER_MAX_BYTES = 64 * 1024 * 1024;

/**
 * 解包 tar / tar.gz / tgz / gz，返回 [{ member, text }]（只含解出后不超过成员上限的成员）。
 * tar 头 512 字节；支持 ustar prefix、GNU 长文件名（L）与 PAX 路径（x）。解不开（损坏、超限）返回 []。
 */
export function archiveMembers(buf) {
  let raw = buf;
  try { if (buf[0] === 0x1f && buf[1] === 0x8b) raw = gunzipSync(buf, { maxOutputLength: 1024 * 1024 * 1024 }); } catch { return []; }
  if (raw.length < 512 || raw[257] !== 0x75) {   // 非 tar：当作单个成员（tgz 末尾可能没有补齐 512）
    return raw.length <= ARCHIVE_MEMBER_MAX_BYTES ? [{ member: '', text: raw.toString('utf8') }] : [];
  }
  const out = [];
  const str = (at, a, b) => raw.subarray(at + a, at + b).toString('utf8').replace(/\0.*$/s, '');
  let longName = null;
  for (let at = 0; at + 512 <= raw.length;) {
    if (raw[at] === 0) break;
    const size = parseInt(str(at, 124, 136).trim(), 8) || 0;
    const type = String.fromCharCode(raw[at + 156]);
    const body = raw.subarray(at + 512, at + 512 + size);
    if (type === 'L') longName = body.toString('utf8').replace(/\0.*$/s, '');
    else if (type === 'x') {
      // PAX 扩展头：一串「长度 关键字=值\n」记录，按长度前缀逐条读，取 path
      const text = body.toString('utf8');
      for (let i = 0; i < text.length;) {
        const space = text.indexOf(' ', i), length = Number(text.slice(i, space));
        if (!(space > i) || !(length > space - i + 1) || i + length > text.length + 1) break;
        const record = text.slice(space + 1, i + length - 1);
        if (record.startsWith('path=')) longName = record.slice(5);
        i += length;
      }
    }
    else if (type === '0' || type === '\0' || type === '7') {
      const name = longName ?? (str(at, 345, 500) ? `${str(at, 345, 500)}/${str(at, 0, 100)}` : str(at, 0, 100));
      longName = null;
      if (size <= ARCHIVE_MEMBER_MAX_BYTES) out.push({ member: name, text: body.toString('utf8') });
    } else longName = null;
    at += 512 + Math.ceil(size / 512) * 512;
  }
  return out;
}

/**
 * 归档成员的内容规则命中：file 写作 `<归档路径>::<成员>`。成员是打包进去的原件，只查 B1 / C1 / C2（内部路径、本机路径、凭据）；
 * 目录豁免（SKIP_TEXT）与外层文件同一口径，同类工具名与考古注释不适用于原件正文。
 */
function archiveMemberHits(archive, buf) {
  const hits = [];
  // 上游原件里带有上游项目自己公开的身份路径（提交者主目录、CI 账号），逐包登记；出现登记之外的用户名一律按命中处理，逼出人工复核
  const upstream = ARCHIVE_UPSTREAM_IDENTITIES[archive];
  for (const { member, text } of archiveMembers(buf)) {
    for (const hit of matchContentRules(`${archive}::${member}`, text)) {
      const credential = hit.rule.startsWith('C2:');
      const location = hit.rule === 'B1' || hit.rule === 'C1';
      if (hit.rule === 'C1' && upstream && !hit.text.replace(upstream, '').match(MACHINE_PATH)) continue;
      if (credential || (location && !SKIP_TEXT.test(archive))) hits.push({ rule: hit.rule, line: hit.line, member });
    }
  }
  return hits;
}

/** 逐包登记的上游公开身份路径（只对归档成员生效）：Eclipse ELK 的 CI 账号、发布机目录与提交者主目录；Guava 测试源码里的示例主目录；
 *  ring 上游 CI 的预生成目标文件里记录的构建机路径 */
const ARCHIVE_UPSTREAM_IDENTITIES = {
  'compliance/third-party-sources/elkjs/elkjs-0.9.3-ziedit-source.1.source.tar.gz': /\/Users\/(?:le-)?cds\/|\/home\/(?:alice|data|jenkins|mka)\//g,
  'compliance/third-party-sources/ring-notices/ring-0.17.14.crate': /C:\\Users\\b\\p\\ring\\/g,
};

/** 同类工具名：公开代码、注释、测试名与公开文案里不点名其他编辑器 / 查看器 / 对比工具（词边界匹配，避免误伤 cursor / atomic 等普通词） */
const RIVAL_TOOLS = /\b(?:typora|obsidian|marktext|zettlr|joplin|logseq|stackedit|macdown|retext|markdownpad|ia writer|sublime text|beyond compare|winmerge|araxis|kdiff3|examdiff)\b|notepad\+\+/i;

export function listFiles(root) {
  let tracked = null;
  // -z + core.quotepath=false：默认输出会把非 ASCII 文件名加引号转义，这类文件随后因「路径不存在」被静默漏掉
  try { tracked = execSync('git -c core.quotepath=false ls-files -z --cached --others --exclude-standard', { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }); } catch { /* 非 git 目录：按目录遍历 */ }
  if (tracked !== null) return tracked.split('\0').map(toPosix).filter(Boolean);
  const out = [];
  const walk = dir => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (['node_modules', '.git', 'dist', 'target'].includes(entry.name)) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full); else out.push(toPosix(path.relative(root, full)));
    }
  };
  walk(root);
  return out;
}

/** 整行注释与行尾 `//` 注释；块注释按行展开。按行近似，足以覆盖考古标记的判定。返回 { n, text }（n 为 1 起行号） */
function commentLines(file, text) {
  const lines = [];
  let inBlock = false;
  const lineCommentTail = /\.(ts|rs)$/.test(file);
  text.split('\n').forEach((line, index) => {
    const trimmed = line.trimStart();
    if (file.endsWith('.toml')) { if (trimmed.startsWith('#')) lines.push({ n: index + 1, text: line }); return; }
    if (inBlock) { lines.push({ n: index + 1, text: line }); if (trimmed.includes('*/')) inBlock = false; return; }
    if (trimmed.startsWith('/*')) { lines.push({ n: index + 1, text: line }); if (!trimmed.includes('*/')) inBlock = true; return; }
    if (trimmed.startsWith('//')) { lines.push({ n: index + 1, text: line }); return; }
    if (lineCommentTail) { const tail = /\s\/\/.*$/.exec(line); if (tail) lines.push({ n: index + 1, text: tail[0] }); }   // 行尾注释
  });
  return lines;
}

/**
 * 内容规则判定：工作树与历史扫描共用同一套规则（B / C / D / G 系）。
 * 返回 { rule, line, text }：rule 为规则标识（带 `:` 的如 `C2:AWS access key`、`D7:日期`），
 * line 为 1 起行号，text 为命中行原文——仅工作树输出使用，历史输出只取行号做脱敏定位。
 * file 为空串时表示「非文件文本」（提交说明、附注标签说明、二进制内嵌字符串），
 * 此时只适用与文件无关的规则（考古注释只针对源码注释区间，不适用）。
 */
function matchContentRules(file, text) {
  const hits = [];
  if (!SKIP_TEXT.test(file)) {
    text.split('\n').forEach((line, i) => {
      if (INTERNAL_PATH.test(line) && !INTERNAL_PATH_ALLOW.has(file)) hits.push({ rule: 'B1', line: i + 1, text: line });
      const allowed = MACHINE_PATH_ALLOW.get(file);
      if (!MACHINE_PATH_SKIP.has(file) && MACHINE_PATH.test(line) && !(allowed?.test(line) && !line.replace(allowed, '').match(MACHINE_PATH))) hits.push({ rule: 'C1', line: i + 1, text: line });
      for (const [name, pattern] of SECRET) if (pattern.test(line)) hits.push({ rule: `C2:${name}`, line: i + 1, text: '' });
      if (file !== 'scripts/verify-public-hygiene.mjs' && RIVAL_TOOLS.test(line)) hits.push({ rule: 'G1', line: i + 1, text: line });
    });
  }
  if (ARCHAEOLOGY_SCOPE(file)) {
    for (const { n, text: line } of commentLines(file, text)) {
      if (THIRD_PARTY_VERSION_LINE.test(line)) continue;
      for (const [name, pattern] of ARCHAEOLOGY) if (pattern.test(line)) { hits.push({ rule: `D:${name}`, line: n, text: line }); break; }
    }
  }
  return hits;
}

function categoryOf(rule) {
  if (rule.startsWith('C2:')) return `C 凭据（${rule.slice(3)}）`;
  if (rule.startsWith('D:')) return `D 考古注释（${rule.slice(2)}）`;
  return { B1: 'B 内部资料路径', C1: 'C 本机绝对路径', G1: 'G 同类工具名' }[rule];
}

export function audit(root) {
  root = path.resolve(root);
  const files = listFiles(root).filter(file => fs.existsSync(path.join(root, file)));
  const findings = [];
  const add = (category, file, detail) => findings.push({ category, file, detail });
  const read = file => fs.readFileSync(path.join(root, file), 'utf8');

  // A
  for (const file of files) {
    if (PRIVATE_TRACKED.some(pattern => typeof pattern === 'function' ? pattern(file) : pattern.test(file))) add('A 私密路径被追踪', file, '命中公私边界规则');
    if (PLACEHOLDER.test(file)) add('A 占位文件被追踪', file, '.gitkeep 不入库');
    if (DEAD_FILES.includes(file)) add('A 已删除的死文件重新出现', file, '确认无引用的死文件');
    if (RIVAL_TOOLS.test(file)) add('G 同类工具名', file, '文件名含同类工具名');
  }

  // B / C / D
  for (const file of files) {
    const full = path.join(root, file);
    let stat; try { stat = fs.statSync(full); } catch { continue; }
    if (!stat.isFile()) continue;
    if (ARCHIVE_EXT.test(file)) {
      if (stat.size > ARCHIVE_MAX_BYTES) continue;
      for (const { rule, line, member } of archiveMemberHits(file, fs.readFileSync(full))) add(categoryOf(rule), `${file}::${member}`, `${rule} ${line}`);
      continue;
    }
    if (stat.size > MAX_BYTES) continue;
    const isText = TEXT_EXT.test(file) || /^(LICENSE|NOTICE|\.gitignore|\.gitattributes)$/.test(file);
    if (!isText) continue;
    const text = read(file);
    for (const { rule, line, text: lineText } of matchContentRules(file, text)) {
      if (rule.startsWith('C2:')) add(categoryOf(rule), file, `${line}`);
      else if (rule.startsWith('D:')) add(categoryOf(rule), file, lineText.trim().slice(0, 160));
      else add(categoryOf(rule), file, `${line}: ${lineText.trim().slice(0, 160)}`);
    }
  }

  // E
  const versionOf = (file, pattern) => { try { return pattern.exec(read(file))?.[1] ?? null; } catch { return null; } };
  const pkg = versionOf('package.json', /"version":\s*"([^"]+)"/);
  if (pkg) {
    const v = pkg.replace(/\./g, '\\.');
    for (const [file, pattern, label] of [
      ['src-tauri/Cargo.toml', /^version\s*=\s*"([^"]+)"/m, 'Cargo.toml'],
      ['src-tauri/tauri.conf.json', /"version":\s*"([^"]+)"/, 'tauri.conf.json'],
    ]) {
      const other = versionOf(file, pattern);
      if (other !== null && other !== pkg) add('E 版本号不一致', file, `${label}=${other} ≠ package.json=${pkg}`);
    }
    for (const [file, pattern] of [
      ['README.md', new RegExp(`工程版本 ${v}。`)],
      ['README.en.md', new RegExp(`Engineering version ${v}\\.`)],
      ['SECURITY.md', new RegExp(`${v} 发布阶段`)],
      ['docs/CHANGELOG.md', new RegExp(`^## ${v} - \\d{4}-\\d{2}-\\d{2}$`, 'm')],
    ]) {
      if (files.includes(file) && !pattern.test(read(file))) add('E 版本号未同步', file, `公开文档未写明当前版本 ${pkg}`);
    }
    // 网页可能有多处 .version 节点（首屏按钮、页脚等）：逐个校验，任一处滞后或为空都不放行
    if (files.includes('website/index.html')) {
      const html = read('website/index.html');
      const nodes = [...html.matchAll(/class="[^"]*\bversion\b[^"]*"[^>]*>([^<]*)</g)];
      if (nodes.length === 0) add('E 版本号未同步', 'website/index.html', `网页没有 class 含 version 的节点，应写明 v${pkg}`);
      for (const m of nodes) {
        const shown = m[1].trim();
        if (shown !== `v${pkg}`) {
          const line = html.slice(0, m.index).split('\n').length;
          add('E 版本号不一致', 'website/index.html', `网页 .version 显示「${shown || '（空）'}」≠ v${pkg}（第 ${line} 行）`);
        }
      }
    }
  }

  // F：src 下非测试模块必须被 src 内其他模块或 index.html 引用（入口 src/main.ts）
  const modules = files.filter(f => /^src\/.*\.ts$/.test(f) && !/\.test\.ts$|\.d\.ts$/.test(f));
  if (modules.length) {
    const referenced = new Set(['src/main.ts']);
    const specRe = /\bfrom\s+['"]([^'"]+)['"]|\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)|\bimport\s+['"]([^'"]+)['"]|new URL\(\s*['"](\.[^'"]+)['"]\s*,\s*import\.meta\.url\s*\)/g;
    for (const file of files.filter(f => /^src\/.*\.(ts|css)$/.test(f) || f === 'index.html')) {
      let text; try { text = read(file); } catch { continue; }
      if (file === 'index.html') { for (const m of text.matchAll(/src="\/(src\/[^"]+)"/g)) referenced.add(m[1]); continue; }
      for (const m of text.matchAll(specRe)) {
        const spec = m[1] ?? m[2] ?? m[3] ?? m[4];
        if (!spec?.startsWith('.')) continue;
        const base = path.posix.normalize(path.posix.join(path.posix.dirname(file), spec));
        for (const cand of [base, `${base}.ts`, `${base}/index.ts`]) if (modules.includes(cand)) referenced.add(cand);
      }
    }
    for (const mod of modules) if (!referenced.has(mod)) add('F 零引用模块', mod, '没有任何 src 模块或 index.html 引用它');
  }
  return { root, files: files.length, findings };
}

// ===== 历史扫描（--history <ref>…）：只读，复用与工作树相同的路径 / 内容规则 =====

const ARCHIVE_MAGICS = [['zip', 'PK\x03\x04'], ['7z', '7z\xbc\xaf'], ['rar', 'Rar!'], ['gzip', '\x1f\x8b'], ['bzip2', 'BZh'], ['xz', '\xfd7zXZ']];
const isSpecialTextName = file => /^(LICENSE|NOTICE|\.gitignore|\.gitattributes)$/.test(file);
const isTextPath = file => TEXT_EXT.test(file) || isSpecialTextName(file);

/** 树路径规则（A / G / B 系，只对路径本身判定） */
function matchPathRules(file) {
  const hits = [];
  if (PRIVATE_TRACKED.some(pattern => typeof pattern === 'function' ? pattern(file) : pattern.test(file))) hits.push('P1');
  if (PLACEHOLDER.test(file)) hits.push('P2');
  if (DEAD_FILES.includes(file)) hits.push('P3');
  if (INTERNAL_PATH.test(file)) hits.push('B1');
  if (RIVAL_TOOLS.test(file)) hits.push('G1');
  return hits;
}

/** 二进制 blob 的内嵌文本：可打印 ASCII 串与 UTF-16LE 串（各 ≥4 字符） */
function extractStrings(buf) {
  const latin = buf.toString('latin1');
  const out = [];
  for (const m of latin.matchAll(/[\x20-\x7e]{4,}/g)) out.push(m[0]);
  for (let i = 0; i + 7 < buf.length; i++) {
    const start = i;
    while (buf[i] >= 32 && buf[i] <= 126 && buf[i + 1] === 0) i += 2;
    if (i - start >= 8) out.push(buf.toString('utf16le', start, i));
  }
  return out;
}

function gitOut(root, input, batchCheck) {
  return execFileSync('git', ['-c', 'core.quotepath=false', 'cat-file', batchCheck ? '--batch-check' : '--batch'], { cwd: root, input, maxBuffer: 1 << 30 });
}

/** git cat-file --batch-check：oid → { type, size }（不含内容） */
function batchCheck(root, oids) {
  const map = new Map();
  const out = gitOut(root, oids.join("\n") + "\n", true);
  for (const line of out.toString('utf8').split('\n')) {
    const m = /^([0-9a-f]{40}) (\S+) (\d+)$/.exec(line);
    if (m) map.set(m[1], { type: m[2], size: Number(m[3]) });
  }
  return map;
}

/** git cat-file --batch：oid → Buffer（分块取回，避免单次输出过大） */
function batchContents(root, oids, chunk = 40) {
  const map = new Map();
  for (let i = 0; i < oids.length; i += chunk) {
    const part = oids.slice(i, i + chunk);
    const out = gitOut(root, part.join("\n") + "\n", false);
    let pos = 0;
    while (pos < out.length) {
      const nl = out.indexOf(10, pos);
      if (nl < 0) break;
      const header = out.slice(pos, nl).toString('utf8');
      pos = nl + 1;
      const m = /^([0-9a-f]{40}) (\S+) (\d+)$/.exec(header);
      if (!m) continue;   // missing 等：跳过该行
      const size = Number(m[3]);
      map.set(m[1], out.slice(pos, pos + size));
      pos += size + 1;
    }
  }
  return map;
}

/**
 * 历史扫描：对给定引用可达的全部对象（树路径、文本 blob、二进制 blob 内嵌文本、提交说明、附注标签说明）
 * 复用工作树同一套路径 / 内容规则。只读（rev-list / cat-file），不 fetch、不 gc、不改引用。
 * 输出脱敏：只含引用、对象 ID 前缀、路径、规则号、行号，绝不含命中内容本身。
 * blob 按对象去重只扫一次；结果按 (引用, 路径, 对象) 各记一条。
 */
export function auditHistory(root, refs) {
  root = path.resolve(root);
  const git = args => execFileSync('git', ['-c', 'core.quotepath=false', ...args], { cwd: root, maxBuffer: 1 << 30 });
  const refsReport = [];
  const findings = [];
  const skipped = new Map();
  const noteSkipped = reason => skipped.set(reason, (skipped.get(reason) ?? 0) + 1);
  const addFinding = (ref, type, oid, file, rule, line) => findings.push({ ref, type, object: oid.slice(0, 12), path: file, rule: ruleLabel(rule), line });
  const scannedBlobs = new Set();   // 全局按对象去重
  const counts = { commits: 0, trees: 0, blobs: 0, textBlobs: 0, binaryBlobs: 0, commitMessages: 0, tagAnnotations: 0 };

  /** 扫一条文本（提交说明 / 附注标签说明）：type ∈ commit-message | tag-message */
  const scanMessage = (ref, type, oid, message) => {
    for (const hit of matchContentRules('', message)) addFinding(ref, type, oid, '(message)', hit.rule, hit.line);
  };

  for (const ref of refs) {
    let tip;
    try { tip = git(['rev-parse', '--verify', '--quiet', ref]).toString('utf8').trim(); } catch { /* 引用不存在 */ }
    if (!tip) { refsReport.push({ ref, error: '引用不存在' }); continue; }
    const refType = git(['cat-file', '-t', ref]).toString('utf8').trim();
    const stat = { ref, commits: 0, trees: 0, blobs: 0, textBlobs: 0, binaryBlobs: 0, commitMessages: 0, tagAnnotations: 0 };

    // 附注标签说明
    if (refType === 'tag') {
      stat.tagAnnotations = 1; counts.tagAnnotations++;
      const tagText = git(['cat-file', 'tag', ref]).toString('utf8');
      scanMessage(ref, 'tag-message', tip, tagText.slice(tagText.indexOf('\n\n') + 2));
    }

    // 可达对象清单：bare 行是提交 / 根树，带路径行是树 / blob / gitlink
    const listed = git(['rev-list', '--objects', ref]).toString('utf8').split('\n').filter(Boolean);
    const bare = [];
    const pathEntries = [];   // [oid, 路径]
    for (const entry of listed) {
      const sp = entry.indexOf(' ');
      if (sp < 0) bare.push(entry);
      else pathEntries.push([entry.slice(0, sp), entry.slice(sp + 1)]);
    }

    // 类型与大小（一次 batch-check，不取内容）
    const allOids = [...new Set([...bare, ...pathEntries.map(([oid]) => oid)])];
    const meta = batchCheck(root, allOids);

    // 树：只计数（目录路径不适用文件路径规则）
    const treeOids = new Set();
    for (const oid of bare) {
      if (meta.get(oid)?.type === 'tree') { treeOids.add(oid); stat.trees++; counts.trees++; }
    }
    for (const [oid] of pathEntries) {
      if (meta.get(oid)?.type === 'tree' && !treeOids.has(oid)) { treeOids.add(oid); stat.trees++; counts.trees++; }
    }

    const commitOids = [];
    for (const oid of bare) {
      if (meta.get(oid)?.type === 'commit') { commitOids.push(oid); stat.commits++; counts.commits++; }
    }

    // blob 路径规则（gitlink：commit 型带路径，无可扫内容）
    const blobPaths = new Map();   // oid → Set(路径)
    for (const [oid, file] of pathEntries) {
      if (treeOids.has(oid)) continue;
      if (meta.get(oid)?.type !== 'blob') { noteSkipped('gitlink（子模块指针，无可扫内容）'); continue; }
      for (const rule of matchPathRules(file)) addFinding(ref, 'tree-path', oid, file, rule, null);
      if (!blobPaths.has(oid)) blobPaths.set(oid, new Set());
      blobPaths.get(oid).add(file);
    }

    // blob 分类：超限跳过；其余按路径判文本 / 二进制
    const scanTargets = [];   // [oid, firstTextPath | null]
    for (const [oid, files] of blobPaths) {
      const info = meta.get(oid);
      if (!info) continue;
      stat.blobs++; counts.blobs++;
      const textPath = [...files].find(isTextPath);
      const archivePath = textPath ? null : [...files].find(file => ARCHIVE_EXT.test(file));
      if (archivePath && info.size <= ARCHIVE_MAX_BYTES) { stat.binaryBlobs++; counts.binaryBlobs++; scanTargets.push([oid, null, archivePath]); continue; }
      if (info.size > MAX_BYTES) { noteSkipped(`blob 超过 ${MAX_BYTES / 1024 / 1024} MiB 上限，未取内容`); continue; }
      if (textPath) { stat.textBlobs++; counts.textBlobs++; } else { stat.binaryBlobs++; counts.binaryBlobs++; }
      // 许可证据目录里的二进制是抓取的第三方原件（例如依赖仓库的文件清单），里面出现的文件名不属于本项目内容；
      // 与工作树扫描对该目录的文本豁免保持同一口径，不抽字符串
      if (!textPath && [...files].every(file => /^compliance\/third-party-sources\/license-evidence\//.test(file))) { noteSkipped('许可证据目录内的二进制按目录豁免，未抽字符串'); continue; }
      scanTargets.push([oid, textPath ?? null]);
    }

    // 取内容并扫（按对象去重：跨引用同一 blob 只扫一次，但结果按 (引用, 路径, 对象) 各记一条）
    const needContents = scanTargets.map(([oid]) => oid).filter(oid => !scannedBlobs.has(oid));
    const contents = batchContents(root, needContents);
    const scanned = new Map();   // oid → { textPath, hits: [{ rule, line }] }
    for (const [oid, textPath, archivePath] of scanTargets) {
      if (scannedBlobs.has(oid)) continue;
      scannedBlobs.add(oid);
      const content = contents.get(oid);
      if (!content) { noteSkipped('blob 内容不可读'); continue; }
      const hits = [];
      if (archivePath) { for (const hit of archiveMemberHits(archivePath, content)) hits.push(hit); if (hits.length) scanned.set(oid, { textPath, hits, archive: true }); continue; }
      if (textPath !== null) {
        for (const hit of matchContentRules(textPath, content.toString('utf8'))) hits.push({ rule: hit.rule, line: hit.line, binaryString: null });
      } else {
        if (content[0] === 0x1f && content[1] === 0x8b) {
          // 任意扩展名的 gzip 流（如 .svgz）：解压后按与文件无关的规则扫全文，比抽字符串覆盖更全
          for (const { text } of archiveMembers(content)) for (const hit of matchContentRules('', text)) hits.push({ rule: hit.rule, line: hit.line, binaryString: true });
        } else {
          const magic = ARCHIVE_MAGICS.find(([, m]) => m !== '\x1f\x8b' && content.subarray(0, m.length).toString('latin1') === m);
          if (magic) noteSkipped(`归档成员未解包（${magic[0]}：无解包器，仅扫描外层内嵌文本）`);
          // 二进制内嵌文本只适用与文件无关的规则（B1 / C1 / C2 / G1；考古注释规则针对源码注释区间，不适用）
          extractStrings(content).forEach((str, idx) => {
            for (const hit of matchContentRules('', str)) hits.push({ rule: hit.rule, line: idx + 1, binaryString: true });
          });
        }
      }
      if (hits.length) scanned.set(oid, { textPath, hits });
    }
    for (const [oid, files] of blobPaths) {
      const entry = scanned.get(oid);
      if (!entry) continue;
      for (const file of files) for (const hit of entry.hits) {
        if (entry.archive) addFinding(ref, 'archive-member', oid, `${file}::${hit.member}`, hit.rule, hit.line);
        else addFinding(ref, entry.textPath !== null ? 'blob' : 'binary-strings', oid, file, hit.rule, hit.line);
      }
    }

    // 提交说明（主题 + 正文）
    const messages = batchContents(root, commitOids, 200);
    for (const oid of commitOids) {
      stat.commitMessages++; counts.commitMessages++;
      const content = messages.get(oid);
      if (!content) continue;
      scanMessage(ref, 'commit-message', oid, content.toString('utf8').slice(content.indexOf('\n\n') + 2));
    }
    refsReport.push(stat);
  }
  return { root, refs: refsReport, counts, findings, skipped: [...skipped].map(([reason, count]) => ({ reason, count })) };
}

function ruleLabel(rule) {
  return rule.includes(':') ? `${rule.slice(0, rule.indexOf(':'))}(${rule.slice(rule.indexOf(':') + 1)})` : rule;
}

const isMain = invokedDirectly(process.argv[1], import.meta.url);
if (isMain) {
  const args = process.argv.slice(2);
  const root = args.includes('--root') ? path.resolve(args[args.indexOf('--root') + 1]) : path.resolve(here, '..');
  const historyIndex = args.indexOf('--history');
  if (historyIndex >= 0) {
    // 历史模式：--history <ref> [<ref>…]（refs 到下一个 -- 开头参数为止）
    const refs = [];
    for (let i = historyIndex + 1; i < args.length && !args[i].startsWith('--'); i++) refs.push(args[i]);
    if (!refs.length) { console.error('用法：node scripts/verify-public-hygiene.mjs --history <ref> [<ref>…] [--json] [--root <dir>]'); process.exitCode = 2; }
    else {
      const result = auditHistory(root, refs);
      if (args.includes('--json')) console.log(JSON.stringify(result, null, 2));
      else {
        for (const r of result.refs) {
          if (r.error) console.log(`[跳过] ${r.ref}: ${r.error}`);
          else console.log(`[扫描] ${r.ref}: 提交 ${r.commits}，树 ${r.trees}，blob ${r.blobs}（文本 ${r.textBlobs} / 二进制 ${r.binaryBlobs}），提交说明 ${r.commitMessages}，附注标签说明 ${r.tagAnnotations}`);
        }
        for (const { reason, count } of result.skipped) console.log(`[未扫] ${reason}：${count} 个对象`);
        const groups = new Map();
        for (const f of result.findings) { if (!groups.has(f.rule)) groups.set(f.rule, []); groups.get(f.rule).push(f); }
        for (const [rule, items] of groups) { console.log(`${rule}（${items.length}）`); for (const item of items) console.log(`  ${item.ref} ${item.object} ${item.path}:${item.line ?? '-'} [${item.type}]`); }
        console.log(result.findings.length ? `历史扫描未通过：${result.findings.length} 条命中（脱敏输出，不含命中内容）` : '历史扫描通过：给定引用可达对象无命中');
      }
      process.exitCode = result.findings.length ? 1 : 0;
    }
  } else {
  const { files, findings } = audit(root);
  if (args.includes('--json')) console.log(JSON.stringify({ files, findings }, null, 2));
  else {
    const groups = new Map();
    for (const f of findings) { if (!groups.has(f.category)) groups.set(f.category, []); groups.get(f.category).push(f); }
    for (const [category, items] of groups) { console.log(`${category}（${items.length}）`); for (const item of items) console.log(`  ${item.file}: ${item.detail}`); }
    console.log(findings.length ? `公开卫生体检未通过：${findings.length} 项（扫描 ${files} 个文件）` : `公开卫生体检通过：扫描 ${files} 个文件，无私密路径、本机路径、凭据、考古注释与版本不一致`);
  }
  process.exitCode = findings.length ? 1 : 0;
  }
}
