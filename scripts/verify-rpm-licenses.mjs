#!/usr/bin/env node
/** Inspect a Linux .rpm package without installing or executing it:
 * rpm2cpio + cpio verbose listing adjudication before isolated extraction, verifying package
 * structure, executable byte-binding, desktop entry, reviewed icons, and every bundled legal
 * payload including third-party-licenses/SOURCE-OFFERS.txt (blocking if missing or tampered). */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { workDir } from './work-dir.mjs';
import { invokedDirectly } from './invoked-directly.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const sha = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const slash = value => value.split(path.sep).join('/');

export const BUNDLE_TYPE_UNBUILT = Buffer.from('__TAURI_BUNDLE_TYPE_VAR_UNK');
export const BUNDLE_TYPE_RPM = Buffer.from('__TAURI_BUNDLE_TYPE_VAR_RPM');
/** 普通文件、目录、符号链接之外的一切成员（硬链接、设备、管道、套接字）都不该出现在分发包里。 */
const ALLOWED_MEMBER_TYPES = new Set(['-', 'd', 'l']);

/**
 * 解析 `cpio -tv` 或 `rpm -qlvp` 的详细成员列表行：
 *   `-rwxr-xr-x 1 root root 1234 Jan 01 2026 ./usr/bin/ziedit`
 *   `lrwxrwxrwx 1 root root   20 Jan 01 2026 /usr/bin/link -> ../lib/ziedit/ziedit`
 */
export function parseRpmListing(text) {
  return String(text ?? '').split(/\r?\n/).filter(line => line.trim()).map(line => {
    const match = /^(\S+)\s+\d+\s+\S+\s+\S+\s+(\d+)\s+\S+\s+\S+\s+\S+\s+(.+?)(?: -> (.+)| link to (.+))?$/.exec(line.trim());
    if (!match) throw Error('Unrecognized rpm/cpio listing line: ' + line);
    const mode = match[1];
    const isHardLink = match[5] !== undefined;
    return {
      type: isHardLink ? 'h' : mode[0],
      path: match[3].trim(),
      size: Number(match[2]),
      linkTarget: (match[4] ?? match[5])?.trim() ?? null,
    };
  });
}

/** 归一 RPM 成员路径：去掉可选的前导 `./` 或 `/`（RPM cpio 常见 `./usr/...` 或 `/usr/...`）及尾斜杠。 */
const packagePath = value => value.replace(/^\.\//, '').replace(/^\/+/, '').replace(/\/+$/, '');

/** 从 `fromDir` 解析相对符号链接目标，越出包根返回 null。 */
export function resolveLinkTarget(fromDir, target) {
  const parts = target.startsWith('/') ? [] : fromDir.split('/').filter(Boolean);
  for (const segment of target.split('/')) {
    if (!segment || segment === '.') continue;
    if (segment === '..') {
      if (!parts.length) return null;
      parts.pop();
    } else {
      parts.push(segment);
    }
  }
  return parts.join('/');
}

/** 越界与非法成员判决：拒绝 `..` 段、反斜杠、非普通文件/目录/软链、缺失目标或指向包外的符号链接。 */
export function unsafeRpmMembers(members) {
  return members.filter(member => {
    const raw = member.path;
    if (raw.includes('\\')) return true;
    // 绝对路径根 `/` 或 `/../` 或 `..` 段一律拒绝（RPM 载荷常见 `./usr/...` 或 `/usr/...`，但不能含 `..`）
    if (raw === '/' || raw.startsWith('//')) return true;
    const normalized = packagePath(raw);
    if (normalized.split('/').includes('..')) return true;
    if (!ALLOWED_MEMBER_TYPES.has(member.type)) return true;
    if (member.type !== 'l') return false;
    if (member.linkTarget === null || member.linkTarget.startsWith('/')) return true;
    const dir = normalized.split('/').slice(0, -1).join('/');
    return resolveLinkTarget(dir, member.linkTarget) === null;
  });
}

/** 打包进 RPM 的二进制与构建产物比对：仅允许完全一致或单处 Tauri 包类型标记（UNK → RPM）。 */
export function compareRpmExecutable(built, packaged) {
  if (built.equals(packaged)) return { verdict: 'identical', markerOffset: null };
  const offset = built.indexOf(BUNDLE_TYPE_UNBUILT);
  if (offset >= 0 && built.indexOf(BUNDLE_TYPE_UNBUILT, offset + 1) < 0) {
    const patched = Buffer.from(built);
    BUNDLE_TYPE_RPM.copy(patched, offset);
    if (patched.equals(packaged)) return { verdict: 'bundle-type-marker', markerOffset: offset };
  }
  return { verdict: 'different', markerOffset: null };
}

function walkDir(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const file = path.join(dir, entry.name);
    return entry.isDirectory() && !entry.isSymbolicLink() ? walkDir(file) : [file];
  });
}

/** 对已解包的 RPM 目录执行全量法务、二进制、桌面入口与图标核验（可脱离 rpm2cpio 在任意平台单测）。 */
export function verifyRpmDirectory({ extractRoot, builtBinary, repoRoot = root, rpmPath = null }) {
  const realExtract = fs.realpathSync(extractRoot);
  const relative = file => slash(path.relative(realExtract, file));
  const regularFile = file => fs.existsSync(file) && fs.lstatSync(file).isFile();

  // 解包后复核：包内所有符号链接都真实落在包根内，悬空链接同样拒绝
  for (const file of walkDir(realExtract)) {
    if (!fs.lstatSync(file).isSymbolicLink()) continue;
    const resolved = fs.realpathSync(file);
    if (!resolved.startsWith(realExtract + path.sep)) {
      throw Error('RPM package link escapes package root: ' + relative(file));
    }
  }

  let compared = 0;
  const same = (source, target) => {
    if (!regularFile(target) || !fs.readFileSync(source).equals(fs.readFileSync(target))) {
      throw Error('RPM package payload missing/changed: ' + relative(target));
    }
    compared++;
  };

  // Tauri RPM 资源落在 usr/lib/<pkg>/（兼容 usr/share/<pkg>/）
  const candidateRoots = [path.join(realExtract, 'usr', 'lib'), path.join(realExtract, 'usr', 'share')];
  let libDir = null;
  for (const base of candidateRoots) {
    if (!fs.existsSync(base)) continue;
    const hit = fs.readdirSync(base)
      .map(name => path.join(base, name))
      .find(dir => fs.statSync(dir).isDirectory() && fs.existsSync(path.join(dir, 'LICENSE')));
    if (hit) { libDir = hit; break; }
  }
  if (!libDir) throw Error('RPM package payload directory with LICENSE not found under usr/lib or usr/share');

  const legal = [
    ['LICENSE', 'LICENSE'],
    ['THIRD-PARTY-NOTICES.md', 'THIRD-PARTY-NOTICES.md'],
    ['src/markdown-view/unicode-emojis.NOTICE.md', 'unicode-emojis.NOTICE.md'],
  ].map(([source, name]) => [path.join(repoRoot, source), path.join(libDir, name)]);
  for (const group of ['font-licenses', 'third-party-licenses']) {
    const srcGroupDir = path.join(repoRoot, 'public', group);
    if (!fs.existsSync(srcGroupDir)) throw Error(`Audited legal directory missing in repo: public/${group}`);
    for (const file of walkDir(srcGroupDir)) {
      legal.push([file, path.join(libDir, path.relative(path.join(repoRoot, 'public'), file))]);
    }
  }
  const hasSourceOffers = legal.some(([, target]) => slash(path.relative(libDir, target)) === 'third-party-licenses/SOURCE-OFFERS.txt');
  if (!hasSourceOffers) throw Error('Audited source lacks public/third-party-licenses/SOURCE-OFFERS.txt');
  for (const [source, target] of legal) same(source, target);

  const binary = path.join(realExtract, 'usr', 'bin', 'ziedit');
  if (!regularFile(binary)) throw Error('RPM packaged executable usr/bin/ziedit is missing or not a regular file');
  const builtExe = fs.readFileSync(builtBinary);
  const packagedExe = fs.readFileSync(binary);
  const exeComparison = compareRpmExecutable(builtExe, packagedExe);
  if (exeComparison.verdict === 'different') {
    throw Error('RPM packaged executable differs beyond the exact Tauri UNK-to-RPM bundle type marker');
  }

  const appsDir = path.join(realExtract, 'usr', 'share', 'applications');
  const applications = fs.existsSync(appsDir) ? walkDir(appsDir) : [];
  if (applications.length !== 1 || !applications[0].endsWith('.desktop')) {
    throw Error('RPM package must carry exactly one .desktop entry');
  }
  if (!regularFile(applications[0])) throw Error('RPM desktop entry is not a regular file');

  const iconDir = path.join(repoRoot, 'src-tauri/icons');
  const iconBytes = fs.readdirSync(iconDir).filter(name => name.endsWith('.png')).map(name => fs.readFileSync(path.join(iconDir, name)));
  const iconsDir = path.join(realExtract, 'usr', 'share', 'icons');
  const icons = fs.existsSync(iconsDir) ? walkDir(iconsDir).map(file => {
    const bytes = fs.readFileSync(file);
    if (!iconBytes.some(icon => icon.equals(bytes))) throw Error('Unreviewed RPM package icon: ' + relative(file));
    return { path: relative(file), bytes: bytes.length, sha256: sha(bytes) };
  }) : [];
  if (!icons.length) throw Error('RPM package carries no icons');

  // 载荷区预期之外的文件一律拒绝（含 .build-id 之外的未知成员）
  const expected = new Set([
    relative(binary),
    ...legal.map(([, target]) => relative(target)),
    ...icons.map(icon => icon.path),
    ...applications.map(relative),
  ]);
  for (const file of walkDir(realExtract)) {
    const rel = relative(file);
    if (!expected.has(rel)) throw Error('Unexpected RPM package payload: ' + rel);
  }

  return {
    schemaVersion: 1,
    platform: process.platform,
    status: 'passed',
    installerPath: rpmPath ? slash(path.relative(repoRoot, rpmPath)) : null,
    installerSHA256: rpmPath && fs.existsSync(rpmPath) ? sha(fs.readFileSync(rpmPath)) : null,
    installerBytes: rpmPath && fs.existsSync(rpmPath) ? fs.statSync(rpmPath).size : null,
    method: 'rpm2cpio + cpio listing adjudication and isolated extraction; nothing installed or executed. Member types, path traversal, link targets, every readable legal/source payload (including third-party-licenses/SOURCE-OFFERS.txt), runtime binary binding, desktop entry, and icons verified; unknown members rejected.',
    exeComparison: { builtSHA256: sha(builtExe), packagedSHA256: sha(packagedExe), ...exeComparison },
    comparedFiles: compared,
    legalDirectories: ['font-licenses', 'third-party-licenses'],
    sourceOffer: 'third-party-licenses/SOURCE-OFFERS.txt',
    payloadDirectory: relative(libDir),
    desktopEntry: relative(applications[0]),
    icons,
  };
}

function main() {
  const [packageArg, extractArg] = process.argv.slice(2);
  if (!packageArg || !extractArg) throw Error('Usage: verify-rpm-licenses.mjs <package.rpm> <new-extract-directory>');
  const pkg = path.resolve(packageArg);
  const extract = path.resolve(extractArg);
  if (!extract.startsWith(workDir() + path.sep) || fs.existsSync(extract)) {
    throw Error('Use a new, not yet existing extraction directory inside the local work directory (ZIEDIT_WORK_DIR)');
  }
  const run = (command, args, options = {}) => {
    const result = spawnSync(command, args, {
      encoding: 'utf8',
      maxBuffer: 256 * 1024 * 1024,
      stdio: [options.input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
      ...options,
    });
    if (result.status !== 0) throw Error(result.stderr || result.stdout || `${command} failed`);
    return result.stdout;
  };
  const cpioBytes = run('rpm2cpio', [pkg], { encoding: 'buffer' });
  const listing = run('cpio', ['-tv'], { input: cpioBytes });
  const members = parseRpmListing(listing);
  const unsafe = unsafeRpmMembers(members);
  if (unsafe.length) throw Error('Unsafe RPM members: ' + unsafe.map(m => m.path).join(', '));
  fs.mkdirSync(extract, { recursive: true });
  run('cpio', ['-idmu', '--no-absolute-filenames', '-D', extract], { input: cpioBytes });
  const builtBinary = path.resolve(path.dirname(pkg), '../..', 'ziedit');
  const report = verifyRpmDirectory({ extractRoot: extract, builtBinary, repoRoot: root, rpmPath: pkg });
  fs.writeFileSync(path.join(extract, 'verification-report.json'), JSON.stringify(report, null, 2) + '\n');
  console.log(JSON.stringify(report, null, 2));
}

if (invokedDirectly(process.argv[1], import.meta.url)) main();
