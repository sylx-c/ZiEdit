#!/usr/bin/env node
/** Inspect a Linux .deb package without installing it: dpkg-deb listings + isolated extraction.
 *
 * Same verdict as the Windows installer check, file for file: every readable legal/source payload
 * compared byte-for-byte against the audited inputs, the runtime binary compared with build output
 * (only the exact Tauri bundle-type marker difference is tolerated), unknown members rejected.
 * The data archive and the control archive are listed and adjudicated separately before anything is
 * unpacked, then extracted into two separate fresh directories, so no control member can hide a data
 * payload or the other way round. Nothing is executed and nothing is installed: extraction directories
 * must be new and inside the local work directory (see work-dir.mjs). */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { workDir } from './work-dir.mjs';
import { invokedDirectly } from './invoked-directly.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const sha = bytes => crypto.createHash('sha256').update(bytes).digest('hex');

const BUNDLE_TYPE_UNBUILT = Buffer.from('__TAURI_BUNDLE_TYPE_VAR_UNK');
const BUNDLE_TYPE_DEB = Buffer.from('__TAURI_BUNDLE_TYPE_VAR_DEB');
/** 普通文件、目录、符号链接之外的一切成员（硬链接、设备、管道、套接字）都不该出现在分发包里。 */
const ALLOWED_MEMBER_TYPES = new Set(['-', 'd', 'l']);

/** One tar-style verbose listing line (as printed by `dpkg-deb -c` and `tar -tvf`): permissions,
 * owner/group, size, date, time, path; a symbolic link adds ` -> target`, a hard link ` link to target`. */
export function parseDebListing(text) {
  return text.split(/\r?\n/).filter(line => line.trim()).map(line => {
    const match = /^(\S+)\s+\S+\s+(\d+)\s+\S+\s+\S+\s+(.+?)(?: -> (.+)| link to (.+))?$/.exec(line);
    if (!match) throw Error('Unrecognized dpkg-deb listing line: ' + line);
    return {
      type: match[1][0],
      path: match[3].trim(),
      size: Number(match[2]),
      linkTarget: (match[4] ?? match[5])?.trim() ?? null,
    };
  });
}

/** 成员路径归一：去掉可选的 `./` 前缀与尾斜杠，得到包内相对路径（包根成员归一为空串）。 */
const packagePath = value => value.replace(/^\.\//, '').replace(/\/+$/, '');

/** 从 `fromDir`（链接所在目录的包内路径）出发解析链接目标，返回它最终指向的包内路径；越出包根返回 null。 */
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

/** Path-traversal verdict. A member must stay a package-relative path (optionally `./`-prefixed):
 * no absolute path, no `..` segment, no backslash; only regular files, directories and symbolic links
 * are accepted; a link must have a known target that resolves inside the package. */
export function unsafeDebMembers(members) {
  return members.filter(member => {
    const raw = member.path;
    const stripped = raw.replace(/^\.\//, '');
    if (stripped.startsWith('/') || raw.includes('\\')) return true;
    const target = packagePath(raw);
    if (target.split('/').includes('..')) return true;
    if (!ALLOWED_MEMBER_TYPES.has(member.type)) return true;
    if (member.type !== 'l') return false;
    if (member.linkTarget === null || member.linkTarget.startsWith('/')) return true;
    const dir = target.split('/').slice(0, -1).join('/');
    return resolveLinkTarget(dir, member.linkTarget) === null;
  });
}

/** The packaged runtime binary versus build output. Only the single place where the bundler writes the
 * package-type marker (`UNK` → `DEB`) may differ; any other byte difference is a rejection. */
export function compareExecutable(built, packaged) {
  if (built.equals(packaged)) return { verdict: 'identical', markerOffset: null };
  const offset = built.indexOf(BUNDLE_TYPE_UNBUILT);
  if (offset >= 0 && built.indexOf(BUNDLE_TYPE_UNBUILT, offset + 1) < 0) {
    const patched = Buffer.from(built);
    BUNDLE_TYPE_DEB.copy(patched, offset);
    if (patched.equals(packaged)) return { verdict: 'bundle-type-marker', markerOffset: offset };
  }
  return { verdict: 'different', markerOffset: null };
}

function main() {
  const [packageArg, extractArg] = process.argv.slice(2);
  if (!packageArg || !extractArg) throw Error('Usage: verify-deb-licenses.mjs <package.deb> <new-extract-directory>');
  const pkg = path.resolve(packageArg), extract = path.resolve(extractArg);
  // 数据区与控制区各解到一个全新目录，且都必须位于本地工作目录（见 work-dir.mjs）之内：不往源码树或系统目录里落解包产物
  const control = extract + '-control';
  for (const dir of [extract, control]) {
    if (!dir.startsWith(workDir() + path.sep) || fs.existsSync(dir)) throw Error('Use a new, not yet existing extraction directory inside the local work directory (ZIEDIT_WORK_DIR)');
  }
  const run = (command, args, options = {}) => {
    // Standard input is wired only for the one command that is fed bytes (`tar` reading the control archive);
    // with the default closed stdin the supplied input is silently dropped and tar sees an empty stream.
    const result = spawnSync(command, args, { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, stdio: [options.input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'], ...options });
    if (result.status !== 0) throw Error(result.stderr || result.stdout || command + ' failed');
    return result.stdout;
  };
  const deb = args => run('dpkg-deb', args);
  // 两个归档都在解包之前列出并判决：任何一区有越界成员、非普通成员或指到包外的链接，直接拒绝
  const adjudicate = (archive, listing) => {
    const members = parseDebListing(listing);
    const unsafe = unsafeDebMembers(members);
    if (unsafe.length) throw Error('Unsafe ' + archive + ' members: ' + unsafe.map(member => member.path).join(', '));
    return members;
  };
  adjudicate('data', deb(['-c', pkg]));
  const controlTar = run('dpkg-deb', ['--ctrl-tarfile', pkg], { encoding: 'buffer' });
  adjudicate('control', run('tar', ['-tvf', '-'], { input: controlTar }));
  fs.mkdirSync(extract, { recursive: true });
  fs.mkdirSync(control, { recursive: true });
  deb(['-x', pkg, extract]);
  deb(['-e', pkg, control]);
  const walk = dir => fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const file = path.join(dir, entry.name);
    return entry.isDirectory() && !entry.isSymbolicLink() ? walk(file) : [file];
  });
  const relative = file => path.relative(extract, file).split(path.sep).join('/');
  const regularFile = file => fs.lstatSync(file).isFile();
  // 解包后复核：数据区里的每个符号链接都真实落在包内，悬空链接同样拒绝
  const extractRoot = fs.realpathSync(extract);
  for (const file of walk(extract)) {
    if (!fs.lstatSync(file).isSymbolicLink()) continue;
    const resolved = fs.realpathSync(file);
    if (!resolved.startsWith(extractRoot + path.sep)) throw Error('Package link escapes the package ' + relative(file));
  }
  let compared = 0;
  const same = (source, target) => {
    if (!regularFile(target) || !fs.readFileSync(source).equals(fs.readFileSync(target))) throw Error('Package payload missing/changed ' + relative(target));
    compared++;
  };
  // 法务与源码载荷落在 usr/lib/<包名>/ 下：与 Windows 安装包同一张比对表
  const libRoot = path.join(extract, 'usr', 'lib');
  const libDir = (fs.existsSync(libRoot) ? fs.readdirSync(libRoot) : []).map(name => path.join(libRoot, name)).find(dir => fs.statSync(dir).isDirectory() && fs.existsSync(path.join(dir, 'LICENSE')));
  if (!libDir) throw Error('Package payload directory with LICENSE not found under usr/lib');
  const legal = [['LICENSE', 'LICENSE'], ['THIRD-PARTY-NOTICES.md', 'THIRD-PARTY-NOTICES.md'], ['src/markdown-view/unicode-emojis.NOTICE.md', 'unicode-emojis.NOTICE.md']]
    .map(([source, name]) => [path.join(root, source), path.join(libDir, name)]);
  for (const group of ['font-licenses', 'third-party-licenses']) for (const file of walk(path.join(root, 'public', group))) legal.push([file, path.join(libDir, path.relative(path.join(root, 'public'), file))]);
  for (const [source, target] of legal) same(source, target);
  // 运行时可执行文件必须是普通文件，并与构建产物逐字节一致（仅容许 Tauri 的包类型标记）
  const binary = path.join(extract, 'usr', 'bin', 'ziedit');
  if (!regularFile(binary)) throw Error('Packaged executable is missing or not a regular file');
  const builtExe = fs.readFileSync(path.resolve(path.dirname(pkg), '../..', 'ziedit'));
  const packagedExe = fs.readFileSync(binary);
  const exeComparison = compareExecutable(builtExe, packagedExe);
  if (exeComparison.verdict === 'different') throw Error('Packaged executable differs beyond the exact Tauri UNK-to-DEB bundle type marker');
  // 桌面入口与控制文件必须存在、唯一，且都是普通文件
  const applications = fs.existsSync(path.join(extract, 'usr', 'share', 'applications')) ? walk(path.join(extract, 'usr', 'share', 'applications')) : [];
  if (applications.length !== 1 || !applications[0].endsWith('.desktop')) throw Error('Package must carry exactly one .desktop entry');
  if (!regularFile(applications[0])) throw Error('Package desktop entry is not a regular file');
  const controlFile = path.join(control, 'control');
  if (!fs.existsSync(controlFile) || !regularFile(controlFile)) throw Error('Package control file is missing or not a regular file');
  // 图标必须是仓库里受审的那几张原图
  const iconBytes = fs.readdirSync(path.join(root, 'src-tauri/icons')).filter(name => name.endsWith('.png')).map(name => fs.readFileSync(path.join(root, 'src-tauri/icons', name)));
  const icons = fs.existsSync(path.join(extract, 'usr', 'share', 'icons')) ? walk(path.join(extract, 'usr', 'share', 'icons')).map(file => {
    const bytes = fs.readFileSync(file);
    if (!iconBytes.some(icon => icon.equals(bytes))) throw Error('Unreviewed package icon ' + relative(file));
    return { path: relative(file), bytes: bytes.length, sha256: sha(bytes) };
  }) : [];
  if (!icons.length) throw Error('Package carries no icons');
  // 数据区里预期之外的文件一律拒绝（控制信息在另一个目录，这里没有任何豁免前缀）
  const expected = new Set([relative(binary), ...legal.map(([, target]) => relative(target)), ...icons.map(icon => icon.path), ...applications.map(relative)]);
  for (const file of walk(extract)) if (!expected.has(relative(file))) throw Error('Unexpected package payload ' + relative(file));
  const report = {
    schemaVersion: 1, platform: process.platform, status: 'passed',
    installerPath: path.relative(root, pkg).split(path.sep).join('/'), installerSHA256: sha(fs.readFileSync(pkg)), installerBytes: fs.statSync(pkg).size,
    method: 'dpkg-deb listings and isolated extraction; nothing installed or executed. Data and control archives adjudicated before unpacking (member types, path traversal, link targets), every readable legal/source payload compared to audited source, runtime binary compared to build output, icons matched to the reviewed icon sources, unknown data members rejected.',
    exeComparison: { builtSHA256: sha(builtExe), packagedSHA256: sha(packagedExe), ...exeComparison },
    comparedFiles: compared, legalDirectories: ['font-licenses', 'third-party-licenses'], payloadDirectory: relative(libDir),
    desktopEntry: relative(applications[0]), control: path.relative(root, controlFile).split(path.sep).join('/'), icons,
  };
  fs.writeFileSync(path.join(extract, 'verification-report.json'), JSON.stringify(report, null, 2) + '\n');
  console.log(JSON.stringify(report, null, 2));
}

if (invokedDirectly(process.argv[1], import.meta.url)) main();
