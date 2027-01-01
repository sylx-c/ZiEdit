#!/usr/bin/env node
/** Inspect a macOS .dmg package without installing or executing it:
 * hdiutil read-only mount (or isolated directory inspection) verifying ZiEdit.app structure,
 * Contents/MacOS/ziedit binary binding, and byte-for-byte bundled legal payloads including
 * third-party-licenses/SOURCE-OFFERS.txt (blocking if any required license/notice is missing). */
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
export const BUNDLE_TYPE_APP = Buffer.from('__TAURI_BUNDLE_TYPE_VAR_APP');
export const BUNDLE_TYPE_DMG = Buffer.from('__TAURI_BUNDLE_TYPE_VAR_DMG');
export const REQUIRED_DMG_LEGAL_PATHS = Object.freeze([
  'LICENSE',
  'THIRD-PARTY-NOTICES.md',
  'unicode-emojis.NOTICE.md',
  'third-party-licenses/SOURCE-OFFERS.txt',
]);

/** 解析 `hdiutil attach -nobrowse -readonly -plist` XML 输出中的 mount-point 列表。 */
export function parseHdiutilAttachPlist(plistXml) {
  const xml = String(plistXml ?? '');
  const mounts = [];
  const pattern = /<key>mount-point<\/key>\s*<string>([^<]+)<\/string>/g;
  for (const match of xml.matchAll(pattern)) {
    const mountPoint = match[1].trim();
    if (mountPoint) mounts.push(mountPoint);
  }
  if (!mounts.length) throw Error('Unrecognized hdiutil attach plist output: no mount-point found');
  return mounts;
}

/** 校验 .dmg 挂载后的路径结构清单（纯函数）：拦截路径穿越、绝对路径、缺失 .app / 可执行文件 / Info.plist / 许可原文与 SOURCE-OFFERS.txt。 */
export function validateDmgAppStructure(entries, { appName = 'ZiEdit.app', executableName = 'ziedit' } = {}) {
  const problems = [];
  const normalized = [];
  for (const raw of entries) {
    const value = String(raw ?? '').trim();
    if (!value) continue;
    if (value.startsWith('/') || value.includes('\\') || value.split('/').includes('..')) {
      problems.push(`unsafe member path: ${value}`);
      continue;
    }
    normalized.push(value.replace(/^\.\//, '').replace(/\/+$/, ''));
  }
  const set = new Set(normalized);
  const infoPlist = `${appName}/Contents/Info.plist`;
  const executable = `${appName}/Contents/MacOS/${executableName}`;
  if (!set.has(infoPlist)) problems.push(`missing ${infoPlist}`);
  if (!set.has(executable)) problems.push(`missing packaged executable ${executable}`);
  for (const rel of REQUIRED_DMG_LEGAL_PATHS) {
    const full = `${appName}/Contents/Resources/${rel}`;
    if (!set.has(full)) problems.push(`missing required legal payload ${full}`);
  }
  const hasFontLicenses = normalized.some(p => p.startsWith(`${appName}/Contents/Resources/font-licenses/`));
  const hasThirdPartyLicenses = normalized.some(p => p.startsWith(`${appName}/Contents/Resources/third-party-licenses/`));
  if (!hasFontLicenses) problems.push(`missing ${appName}/Contents/Resources/font-licenses/ directory contents`);
  if (!hasThirdPartyLicenses) problems.push(`missing ${appName}/Contents/Resources/third-party-licenses/ directory contents`);
  return { ok: problems.length === 0, problems };
}

/** 校验 macOS 打包后的可执行文件与构建产物：只允许完全一致或单处 Tauri 包类型标记（UNK → APP / DMG）。 */
export function compareMacExecutable(built, packaged) {
  if (built.equals(packaged)) return { verdict: 'identical', markerOffset: null };
  const offset = built.indexOf(BUNDLE_TYPE_UNBUILT);
  if (offset >= 0 && built.indexOf(BUNDLE_TYPE_UNBUILT, offset + 1) < 0) {
    for (const marker of [BUNDLE_TYPE_APP, BUNDLE_TYPE_DMG]) {
      const patched = Buffer.from(built);
      marker.copy(patched, offset);
      if (patched.equals(packaged)) return { verdict: 'bundle-type-marker', markerOffset: offset };
    }
  }
  return { verdict: 'different', markerOffset: null };
}

function walkDir(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const file = path.join(dir, entry.name);
    return entry.isDirectory() && !entry.isSymbolicLink() ? walkDir(file) : [file];
  });
}

/** 对已挂载/展开的 .dmg 目录执行逐文件法务与二进制一致性核验（可被单测在任意平台直接调用）。 */
export function verifyDmgDirectory({
  mountRoot,
  builtBinary,
  repoRoot = root,
  dmgPath = null,
  appName = 'ZiEdit.app',
  executableName = 'ziedit',
  extraction = 'macOS DMG read-only mount (hdiutil -nobrowse -readonly)',
}) {
  const resolvedMount = fs.realpathSync(mountRoot);
  const appDir = path.join(resolvedMount, appName);
  if (!fs.existsSync(appDir) || !fs.statSync(appDir).isDirectory()) {
    throw Error(`macOS app bundle ${appName} not found inside mounted DMG`);
  }
  const appReal = fs.realpathSync(appDir);
  const filesInApp = walkDir(appDir);
  const relEntries = filesInApp.map(file => slash(path.relative(resolvedMount, file)));

  // 复核符号链接不越出 .app 包边界（DMG 根允许标准的 /Applications 快捷方式，但 .app 内部严禁逃逸）
  for (const file of filesInApp) {
    if (!fs.lstatSync(file).isSymbolicLink()) continue;
    const resolved = fs.realpathSync(file);
    if (!resolved.startsWith(appReal + path.sep) && resolved !== appReal) {
      throw Error('App bundle symlink escapes bundle root: ' + slash(path.relative(resolvedMount, file)));
    }
  }

  const structure = validateDmgAppStructure(relEntries, { appName, executableName });
  if (!structure.ok) {
    throw Error('DMG bundle structure/license check failed: ' + structure.problems.join('; '));
  }

  const infoPlistPath = path.join(appDir, 'Contents', 'Info.plist');
  if (!fs.lstatSync(infoPlistPath).isFile()) {
    throw Error('Contents/Info.plist is missing or not a regular file');
  }

  const resourcesDir = path.join(appDir, 'Contents', 'Resources');
  let compared = 0;
  const same = (source, target) => {
    if (!fs.existsSync(target) || !fs.lstatSync(target).isFile()) {
      throw Error('DMG legal payload missing or not a regular file: ' + slash(path.relative(resolvedMount, target)));
    }
    if (!fs.readFileSync(source).equals(fs.readFileSync(target))) {
      throw Error('DMG legal payload differs from audited source: ' + slash(path.relative(resolvedMount, target)));
    }
    compared++;
  };

  const legalPairs = [
    ['LICENSE', 'LICENSE'],
    ['THIRD-PARTY-NOTICES.md', 'THIRD-PARTY-NOTICES.md'],
    ['src/markdown-view/unicode-emojis.NOTICE.md', 'unicode-emojis.NOTICE.md'],
  ].map(([src, dst]) => [path.join(repoRoot, src), path.join(resourcesDir, dst)]);

  for (const group of ['font-licenses', 'third-party-licenses']) {
    const srcGroupDir = path.join(repoRoot, 'public', group);
    if (!fs.existsSync(srcGroupDir)) throw Error(`Audited legal directory missing in repo: public/${group}`);
    for (const file of walkDir(srcGroupDir)) {
      legalPairs.push([file, path.join(resourcesDir, path.relative(path.join(repoRoot, 'public'), file))]);
    }
  }
  const hasSourceOffers = legalPairs.some(([, dst]) => slash(path.relative(resourcesDir, dst)) === 'third-party-licenses/SOURCE-OFFERS.txt');
  if (!hasSourceOffers) {
    throw Error('Audited source lacks public/third-party-licenses/SOURCE-OFFERS.txt');
  }
  for (const [source, target] of legalPairs) same(source, target);

  // 与 DEB/RPM 对称的"意外载荷拒绝"：两个许可目录里的每个文件都必须在审计清单里，多出的未审查文件即失败
  const auditedTargets = new Set(legalPairs.map(([, dst]) => path.resolve(dst)));
  for (const group of ['font-licenses', 'third-party-licenses']) {
    const groupDir = path.join(resourcesDir, group);
    if (!fs.existsSync(groupDir)) continue;
    for (const file of walkDir(groupDir)) {
      if (!auditedTargets.has(path.resolve(file))) {
        throw Error(`DMG carries an unaudited payload inside Contents/Resources/${group}: ${slash(path.relative(resourcesDir, file))}`);
      }
    }
  }

  const packagedBinPath = path.join(appDir, 'Contents', 'MacOS', executableName);
  if (!fs.lstatSync(packagedBinPath).isFile()) {
    throw Error('Packaged macOS executable is missing or not a regular file');
  }
  const builtExe = fs.readFileSync(builtBinary);
  const packagedExe = fs.readFileSync(packagedBinPath);
  const exeComparison = compareMacExecutable(builtExe, packagedExe);
  if (exeComparison.verdict === 'different') {
    throw Error('Packaged macOS executable differs beyond the exact Tauri UNK-to-APP/DMG bundle type marker');
  }

  return {
    schemaVersion: 1,
    platform: process.platform,
    status: 'passed',
    installerPath: dmgPath ? slash(path.relative(repoRoot, dmgPath)) : null,
    installerSHA256: dmgPath && fs.existsSync(dmgPath) ? sha(fs.readFileSync(dmgPath)) : null,
    installerBytes: dmgPath && fs.existsSync(dmgPath) ? fs.statSync(dmgPath).size : null,
    method: extraction + ' and isolated verification; nothing installed or executed. App bundle structure, symlink containment, executable byte-binding, Info.plist, and every audited legal/source payload (including third-party-licenses/SOURCE-OFFERS.txt) verified.',
    exeComparison: { builtSHA256: sha(builtExe), packagedSHA256: sha(packagedExe), ...exeComparison },
    comparedFiles: compared,
    legalDirectories: ['font-licenses', 'third-party-licenses'],
    sourceOffer: 'third-party-licenses/SOURCE-OFFERS.txt',
    appBundle: appName,
  };
}

function main() {
  const [dmgArg, extractArg] = process.argv.slice(2);
  if (!dmgArg || !extractArg) throw Error('Usage: verify-dmg-licenses.mjs <package.dmg> <new-extract-directory>');
  const dmg = path.resolve(dmgArg);
  const extract = path.resolve(extractArg);
  if (!extract.startsWith(workDir() + path.sep) || fs.existsSync(extract)) {
    throw Error('Use a new, not yet existing extraction directory inside the local work directory (ZIEDIT_WORK_DIR)');
  }
  if (process.platform !== 'darwin') {
    throw Error(`macOS DMG mount verification requires darwin (current platform: ${process.platform})`);
  }
  fs.mkdirSync(extract, { recursive: true });
  const mountPoint = path.join(extract, 'mnt');
  fs.mkdirSync(mountPoint, { recursive: true });
  // macOS runner 上 hdiutil 偶发「attach canceled」/「Resource busy」（磁盘仲裁守护进程刚做完 create-dmg 还没缓过来），
  // 与镜像内容无关：有界重试几次，每次间隔几秒；非瞬态错误照旧立即抛出
  const transient = /attach canceled|Resource busy|timed out|Device not configured|Resource temporarily unavailable/i;
  let attach = null;
  let lastMessage = '';
  for (let attempt = 1; attempt <= 4; attempt++) {
    attach = spawnSync('hdiutil', ['attach', '-nobrowse', '-readonly', '-noverify', '-noautoopen', '-mountpoint', mountPoint, '-plist', dmg], {
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
    });
    if (attach.status === 0) break;
    lastMessage = attach.stderr || attach.stdout || 'hdiutil attach failed';
    if (!transient.test(lastMessage)) throw Error(lastMessage);
    console.error(`hdiutil attach attempt ${attempt} failed (${lastMessage.trim().split('\n')[0]});${attempt < 4 ? ' retrying in 5s' : ' falling back to archive extraction'}`);
    if (attempt < 4) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5000);
  }
  // macos-26 runner 上 hdiutil 对本镜像可能持续 attach canceled（已重试仍失败）：退回用 7-Zip 直接解包 UDIF 镜像（不挂载），
  // 解出的卷根同样含 ZiEdit.app，之后的核验与挂载路径完全相同
  let mountRoot = mountPoint;
  let extraction = 'macOS DMG read-only mount (hdiutil -nobrowse -readonly)';
  let mounted = false;
  if (attach.status !== 0) {
    const unpacked = path.join(extract, '7z');
    fs.mkdirSync(unpacked, { recursive: true });
    const sevenZip = ['7zz', '7z'].find(bin => spawnSync(bin, ['i'], { stdio: 'ignore' }).status === 0);
    if (!sevenZip) throw Error(`${lastMessage.trim().split('\n')[0]}; and neither 7zz nor 7z is available for archive extraction`);
    const unpack = spawnSync(sevenZip, ['x', '-y', `-o${unpacked}`, dmg], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
    if (unpack.status !== 0) throw Error(unpack.stderr || unpack.stdout || `${sevenZip} x failed`);
    const volumeRoot = fs.readdirSync(unpacked, { withFileTypes: true })
      .map(entry => path.join(unpacked, entry.name))
      .find(candidate => fs.existsSync(path.join(candidate, 'ZiEdit.app')));
    if (!volumeRoot) throw Error('7-Zip extraction of the DMG did not yield a volume root containing ZiEdit.app');
    mountRoot = volumeRoot;
    extraction = 'macOS DMG archive extraction (7-Zip, no mount)';
  } else {
    mounted = true;
  }
  try {
    const mounts = mounted ? parseHdiutilAttachPlist(attach.stdout) : [];
    const activeMount = mounts.find(m => fs.existsSync(path.join(m, 'ZiEdit.app'))) ?? mountRoot;
    const builtBinary = path.resolve(path.dirname(dmg), '../..', 'ziedit');
    const report = verifyDmgDirectory({ mountRoot: activeMount, builtBinary, repoRoot: root, dmgPath: dmg, extraction });
    fs.writeFileSync(path.join(extract, 'verification-report.json'), JSON.stringify(report, null, 2) + '\n');
    console.log(JSON.stringify(report, null, 2));
  } finally {
    if (mounted) spawnSync('hdiutil', ['detach', mountPoint, '-force'], { stdio: 'ignore' });
  }
}

if (invokedDirectly(process.argv[1], import.meta.url)) main();
