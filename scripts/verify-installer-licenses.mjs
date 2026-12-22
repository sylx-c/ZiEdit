#!/usr/bin/env node
/** Inspect a Windows installer without running it: 7-Zip archive listing + isolated extraction.
 *
 * The installer is deliberately non-solid: src-tauri/windows/installer.nsi is the Tauri template with /SOLID
 * removed, so the archive opens with a real block header. A solid stream carries none, and 7-Zip tells solid
 * from non-solid by byte 3 of the compressed data. For solid zlib that byte is the tail of the first deflate
 * block's Huffman table; whenever the first block leaves no unused code it is 0x80, 7-Zip takes the non-solid
 * path and rejects a valid installer (11 of 16 installers built here). The template gate in
 * verify-native-license-inputs.mjs keeps /SOLID from coming back.
 *
 * The installer embeds one of two reviewed WebView2 payloads, selected by tauri.conf.json bundle.windows.webviewInstallMode:
 * downloadBootstrapper ships Microsoft's Evergreen bootstrapper (~1.7 MB) and the runtime is downloaded at install time
 * when missing; offlineInstaller ships the full standalone runtime (~282 MB). The embedded payload is verified three
 * ways before the report passes: it must be byte-identical to the copy the Tauri bundler cached, to a fresh download
 * from the official fwlink (final HTTPS host fixed to Microsoft's delivery CDN, HEAD and GET checked separately), and
 * it must carry a valid Authenticode signature from Microsoft Corporation. Carrying the other payload, or any other
 * mode, is rejected. */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { inflateRawSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { workDir } from './work-dir.mjs';
import { invokedDirectly } from './invoked-directly.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const sha = b => crypto.createHash('sha256').update(b).digest('hex');
const slash = p => p.split(path.sep).join('/');

export const NSIS_FIRST_HEADER_SIGNATURE = Buffer.from('efbeadde4e756c6c736f6674496e7374', 'hex');
export const BUNDLE_TYPE_UNBUILT = Buffer.from('__TAURI_BUNDLE_TYPE_VAR_UNK');
export const BUNDLE_TYPE_NSS = Buffer.from('__TAURI_BUNDLE_TYPE_VAR_NSS');
/** Tauri bundler 下载 x64 Evergreen Standalone Installer 所用的官方 fwlink（tauri-cli 二进制内的 WEBVIEW2_X64_INSTALLER_URL） */
export const WEBVIEW2_X64_FWLINK = 'https://go.microsoft.com/fwlink/?linkid=2124701';
/** Tauri bundler 下载 Evergreen 引导器所用的官方 fwlink（tauri-cli 二进制内的 WEBVIEW2_BOOTSTRAPPER_URL） */
export const WEBVIEW2_BOOTSTRAPPER_FWLINK = 'https://go.microsoft.com/fwlink/p/?LinkId=2124703';
/** fwlink 跳转后的唯一合法终点：微软 Edge 交付 CDN（HTTPS） */
export const WEBVIEW2_DELIVERY_HOST = 'msedge.sf.dl.delivery.mp.microsoft.com';
/** NSIS 模板把运行时以 $TEMP\MicrosoftEdgeWebView2RuntimeInstaller.exe 内嵌；Tauri 缓存原件名为 …InstallerX64.exe */
export const RUNTIME_MEMBER_NAMES = new Set(['MicrosoftEdgeWebView2RuntimeInstaller.exe', 'MicrosoftEdgeWebView2RuntimeInstallerX64.exe']);
/** NSIS 模板把引导器以 $TEMP\MicrosoftEdgeWebview2Setup.exe 内嵌；Tauri 缓存原件同名 */
export const BOOTSTRAPPER_MEMBER_NAMES = new Set(['MicrosoftEdgeWebview2Setup.exe']);
/** 安装器许可页（bundle.licenseFile = 项目 LICENSE + 分隔说明 + WebView2 完整条款，makensis 转成 RTF 存进 NSIS 头块）必须能读到的条款标记 */
export const LICENSE_PAGE_MARKERS = ['MIT License', 'ZiEdit itself is licensed under the MIT License reproduced above.', 'MICROSOFT SOFTWARE LICENSE TERMS', 'MICROSOFT EDGE WEBVIEW2 RUNTIME', 'Required SmartScreen notice', 'thirdpartysource.microsoft.com'];
/** 只解压不超过这个压缩尺寸的数据块来核对条款：许可页与随包许可文本都是小文件，大块是 EXE / 运行时 / 位图 */
const LICENSE_SCAN_BLOCK_LIMIT = 8 * 1024 * 1024;

/** NSIS 首头（DEADBEEF + "NullsoftInst"）必须落在 512 字节边界上；紧随其后 24 字节处的首个数据块必须是
 *  压缩块（4 字节块长、最高位置位）——solid 流没有块头，7-Zip 会按「非 solid」误读并拒绝打开。 */
export function layoutVerdict(installerBytes) {
  let firstHeader = -1;
  for (let at = installerBytes.indexOf(NSIS_FIRST_HEADER_SIGNATURE); at >= 0; at = installerBytes.indexOf(NSIS_FIRST_HEADER_SIGNATURE, at + 1))
    if ((at - 4) % 512 === 0) { firstHeader = at; break; }
  const stream = firstHeader < 0 ? [] : installerBytes.subarray(firstHeader + 24, firstHeader + 28);
  if (stream.length !== 4 || stream[3] !== 0x80) throw Error('Installer data stream is not the reviewed non-solid layout (expected a compressed-block size header with the top bit set)');
  return { firstHeader, stream };
}

/** 打包进安装器的 EXE 只允许与构建产物差一处：Tauri 写入的 bundle type 标记 UNK → NSS。其它任何字节差异都是 different。 */
export function compareExecutable(built, packaged) {
  if (built.equals(packaged)) return { verdict: 'identical', markerOffset: null };
  const markerOffset = built.indexOf(BUNDLE_TYPE_UNBUILT);
  if (markerOffset >= 0 && built.indexOf(BUNDLE_TYPE_UNBUILT, markerOffset + 1) < 0) {
    const patched = Buffer.from(built);
    BUNDLE_TYPE_NSS.copy(patched, markerOffset);
    if (patched.equals(packaged)) return { verdict: 'bundle-type-marker', markerOffset };
  }
  return { verdict: 'different', markerOffset: null };
}

/** 7-Zip `l -slt` 列表 → 成员（路径 + 解压尺寸）。成员块带 Packed Size；非 solid deflate 成员的 Size 列可能为空（7-Zip 26 实测），
 *  此时尺寸记 -1，不影响按路径判定。归档自身的头块（Type = Nsis）没有 Packed Size，不算成员。 */
export function parseArchiveListing(listing) {
  if (!/Type = Nsis/.test(listing) || !/Method = Deflate/.test(listing) || !/Solid = -/.test(listing) || /Method = (?:LZMA|BZip)/i.test(listing)) throw Error('Installer uses unreviewed format/compressor');
  const entries = listing.split(/\r?\n\r?\n/).filter(block => /^Path = /m.test(block) && /^Packed Size = \d+$/m.test(block)).map(block => ({ path: /^Path = (.*)$/m.exec(block)?.[1].trim(), size: Number(/^Size = (\d+)$/m.exec(block)?.[1] ?? -1) }));
  if (entries.some(e => path.isAbsolute(e.path) || e.path.split(/[\\/]/).includes('..'))) throw Error('Unsafe installer member');
  return entries;
}

/** 成员路径里的文件名（NSIS 用反斜杠，7-Zip 解出来可能是 $TEMP 子目录） */
export function memberName(entryPath) { return entryPath.split(/[\\/]/).pop() ?? entryPath; }

export function runtimeMembers(entries) { return entries.filter(e => RUNTIME_MEMBER_NAMES.has(memberName(e.path))); }
export function bootstrapperMembers(entries) { return entries.filter(e => BOOTSTRAPPER_MEMBER_NAMES.has(memberName(e.path))); }

/** 安装器许可页核验（不执行安装器）：沿 NSIS 数据块逐块走，小块解压后找条款标记。
 *  makensis 把 bundle.licenseFile 的文本转成 RTF 存在首个数据块（NSIS 头）里，Unicode 构建下为 UTF-16LE；
 *  随包的纯文本许可（third-party-licenses/ 等）在各自的小块里是 UTF-8。每个标记都必须在某一块里读到。 */
export function installerLicenseVerdict(installerBytes, markers = LICENSE_PAGE_MARKERS) {
  const { firstHeader } = layoutVerdict(installerBytes);
  const foundIn = new Map();
  let blocks = 0, headerBytes = 0;
  for (let at = firstHeader + 24; at + 4 <= installerBytes.length;) {
    const size = installerBytes.readUInt32LE(at) & 0x7fffffff;
    if (size === 0 || at + 4 + size > installerBytes.length) break;
    if (size <= LICENSE_SCAN_BLOCK_LIMIT) {
      let block;
      try { block = inflateRawSync(installerBytes.subarray(at + 4, at + 4 + size)); } catch { block = installerBytes.subarray(at + 4, at + 4 + size); }
      if (blocks === 0) headerBytes = block.length;
      const text = (blocks === 0 ? [block.toString('utf16le')] : []).concat([block.toString('utf8')]).join('\n');
      for (const marker of markers) if (!foundIn.has(marker) && text.includes(marker)) foundIn.set(marker, blocks === 0 ? 'NSIS header block (makensis RTF of installer-license.txt, UTF-16LE)' : `data block ${blocks}`);
    }
    blocks++;
    at += 4 + size;
    if (foundIn.size === markers.length && blocks > 64) break;
  }
  return { blocks, headerBytes, foundIn: Object.fromEntries(foundIn), missing: markers.filter(marker => !foundIn.has(marker)) };
}

/** Windows Authenticode：签名状态、签名者 subject 与文件版本（只在 Windows 上可执行） */
export function authenticodeSignature(file, { platform = process.platform, env = process.env } = {}) {
  if (platform !== 'win32') throw Error('Authenticode verification of the WebView2 runtime requires Windows');
  const literal = file.replace(/'/g, "''");
  // $ErrorActionPreference = Stop：模块加载失败（如继承了 PowerShell 7 的 PSModulePath 导致 WinPS 找不到 Microsoft.PowerShell.Security）直接非零退出，
  // 不会把空结果当签名读数返回
  const script = `$ErrorActionPreference = 'Stop'; $f = Get-Item -LiteralPath '${literal}'; $s = Get-AuthenticodeSignature -LiteralPath $f.FullName; [pscustomobject]@{ status = [string]$s.Status; subject = [string]$s.SignerCertificate.Subject; fileVersion = [string]$f.VersionInfo.FileVersion } | ConvertTo-Json -Compress`;
  // 只给 Windows PowerShell 自己的模块目录：从 pwsh 7 的环境里启动时继承的 PSModulePath 会让 5.1 加载不了内置模块
  const roots = [[env.USERPROFILE, 'Documents', 'WindowsPowerShell', 'Modules'], [env.ProgramFiles, 'WindowsPowerShell', 'Modules'], [env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'Modules']].filter(([root]) => root);
  const winPsModules = roots.length ? roots.map(parts => path.join(...parts)).join(path.delimiter) : env.PSModulePath;
  const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script], { encoding: 'utf8', env: { ...env, PSModulePath: winPsModules } });
  const out = (r.stdout ?? '').replace(/^\uFEFF/, '').trim();
  if (r.status !== 0) throw Error('Get-AuthenticodeSignature failed: ' + (r.stderr || r.stdout || '').trim());
  const parsed = JSON.parse(out);
  if (!parsed.status) throw Error('Get-AuthenticodeSignature returned no status: ' + (r.stderr || '').trim());
  return { status: parsed.status, subject: parsed.subject, fileVersion: parsed.fileVersion };
}

/** 在 Tauri 的运行时缓存目录下找出与给定字节逐字节相同的原件（先比尺寸再读内容）；返回缓存根下的相对 POSIX 路径 */
export function findCacheCopies(cacheRoot, bytes) {
  if (!fs.existsSync(cacheRoot)) return [];
  const walk = dir => fs.readdirSync(dir, { withFileTypes: true }).flatMap(e => e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)]);
  return walk(cacheRoot).filter(file => fs.statSync(file).size === bytes.length && fs.readFileSync(file).equals(bytes)).map(file => slash(path.relative(cacheRoot, file)));
}

/** 官方来源独立核验：对 Tauri 用的 x64 fwlink 先 HEAD、再 GET（各自跟随重定向），两次终点都必须是 HTTPS 且主机为
 *  微软交付 CDN；GET 流式写入临时文件并计算 SHA-256，与给定 SHA-256 比对；临时文件无论成败都删除。 */
export async function verifyOfficialRuntimeSource(expectedSHA256, tempFile, { fetchImpl = fetch, sourceUrl = WEBVIEW2_X64_FWLINK, label = 'runtime' } = {}) {
  const landed = response => new URL(response.url);
  const guard = (step, response) => {
    const final = landed(response);
    if (response.status !== 200 || final.protocol !== 'https:' || final.host !== WEBVIEW2_DELIVERY_HOST) throw Error(`WebView2 ${label} ${step} did not land on the official Microsoft delivery host over HTTPS (status ${response.status}, final ${final})`);
    return final;
  };
  const head = await fetchImpl(sourceUrl, { method: 'HEAD', redirect: 'follow' });
  const headFinal = guard('HEAD probe', head);
  const get = await fetchImpl(sourceUrl, { redirect: 'follow' });
  const getFinal = guard('GET download', get);
  if (getFinal.href !== headFinal.href) throw Error(`WebView2 runtime HEAD and GET landed on different files (${headFinal.href} vs ${getFinal.href})`);
  const hash = crypto.createHash('sha256');
  let bytes = 0;
  try {
    const out = fs.createWriteStream(tempFile);
    const failed = new Promise((_, reject) => out.once('error', reject));
    for await (const chunk of get.body) {
      hash.update(chunk); bytes += chunk.length;
      // 尊重背压：磁盘比网络慢时等 drain，不把整包（约 282 MiB）攒在写缓冲里
      if (!out.write(chunk)) await Promise.race([new Promise(resolve => out.once('drain', resolve)), failed]);
    }
    await Promise.race([new Promise((resolve, reject) => out.end(err => err ? reject(err) : resolve())), failed]);
    const digest = hash.digest('hex');
    if (digest !== expectedSHA256) throw Error(`WebView2 ${label} downloaded from the official source has SHA-256 ${digest}, expected ${expectedSHA256}`);
    return { sourceUrl, finalHost: getFinal.host, bytes, sha256: digest };
  } finally { fs.rmSync(tempFile, { force: true }); }
}

function main() {
  const [installerArg, extractArg, sevenZipArg] = process.argv.slice(2);
  if (!installerArg || !extractArg || !sevenZipArg) throw Error('Usage: verify-installer-licenses.mjs <installer> <new-extract-directory> <7z-executable>');
  const installer = path.resolve(installerArg), extract = path.resolve(extractArg), sevenZip = /[\\/]/.test(sevenZipArg) ? path.resolve(sevenZipArg) : sevenZipArg;
  // 解包目录必须是一个尚不存在的、位于本地工作目录（见 work-dir.mjs）之内的路径：不往源码树或系统目录里落解包产物
  if (!extract.startsWith(workDir() + path.sep) || fs.existsSync(extract)) throw Error('Use a new, not yet existing extraction directory inside the local work directory (ZIEDIT_WORK_DIR)');
  const run = args => { const r = spawnSync(sevenZip, args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] }); if (r.status !== 0) throw Error(r.stderr || r.stdout); return r.stdout; };
  const installerBytes = fs.readFileSync(installer);
  layoutVerdict(installerBytes);
  const entries = parseArchiveListing(run(['l', '-slt', installer]));
  const config = JSON.parse(fs.readFileSync(path.join(root, 'src-tauri/tauri.conf.json'), 'utf8'));
  const mode = config.bundle?.windows?.webviewInstallMode?.type ?? null;
  const offline = mode === 'offlineInstaller'; const bootstrapped = mode === 'downloadBootstrapper';
  if (!offline && !bootstrapped) throw Error(`Unreviewed WebView2 install mode for installer verification: ${mode}`);
  const runtimeEntries = runtimeMembers(entries);
  const bootstrapperEntries = bootstrapperMembers(entries);
  // 每种模式只允许它自己的那一份 WebView2 载荷：离线模式 = 恰好一份独立运行库、不带引导器；下载引导模式 = 恰好一份引导器、不带运行库
  if (offline && runtimeEntries.length !== 1) throw Error(`Offline installer must embed exactly one WebView2 runtime installer (found ${runtimeEntries.length})`);
  if (bootstrapped && bootstrapperEntries.length !== 1) throw Error(`Bootstrapper installer must embed exactly one WebView2 bootstrapper (found ${bootstrapperEntries.length})`);
  if (offline && bootstrapperEntries.length) throw Error('The offline installer must not also carry the WebView2 bootstrapper');
  if (bootstrapped && runtimeEntries.length) throw Error('The bootstrapper installer must not carry the WebView2 runtime: ' + runtimeEntries[0].path);
  fs.mkdirSync(extract, { recursive: true }); run(['x', installer, '-o' + extract, '-y']);
  const walk = dir => fs.readdirSync(dir, { withFileTypes: true }).flatMap(e => e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)]);
  const expected = new Set(['ziedit.exe', 'LICENSE', 'THIRD-PARTY-NOTICES.md', 'unicode-emojis.NOTICE.md', 'uninstall.exe']); let compared = 0;
  function same(source, target) { if (!fs.existsSync(target) || !fs.readFileSync(source).equals(fs.readFileSync(target))) throw Error('Installer payload missing/changed ' + target); compared++; }
  const targetDir = path.resolve(path.dirname(installer), '../..');
  const builtExe = fs.readFileSync(path.join(targetDir, 'ziedit.exe'));
  const packagedExe = fs.readFileSync(path.join(extract, 'ziedit.exe'));
  const exeComparison = compareExecutable(builtExe, packagedExe);
  if (exeComparison.verdict === 'different') throw Error('Packaged executable differs beyond the exact Tauri UNK-to-NSS bundle type marker');
  const bundleTypePatch = exeComparison.verdict === 'bundle-type-marker';
  for (const [source, destination] of [['LICENSE', 'LICENSE'], ['THIRD-PARTY-NOTICES.md', 'THIRD-PARTY-NOTICES.md'], ['src/markdown-view/unicode-emojis.NOTICE.md', 'unicode-emojis.NOTICE.md']]) same(path.join(root, source), path.join(extract, destination));
  for (const group of ['font-licenses', 'third-party-licenses']) for (const file of walk(path.join(root, 'public', group))) { const relative = slash(path.relative(path.join(root, 'public'), file)); expected.add(relative); same(file, path.join(extract, relative)); }
  // 安装器许可页：bundle.licenseFile（项目 LICENSE + 分隔说明 + 微软完整条款）由 makensis 转成 RTF 存进 NSIS 头块，7-Zip 不把它列为成员——
  // 沿数据块解压核对：项目许可与微软条款的每个标记都必须在包里读到
  const license = installerLicenseVerdict(installerBytes);
  if (license.missing.length) throw Error('Installer license page lacks required markers: ' + license.missing.join(' | '));
  // uninstall.exe（若 7z 物化出该条目）由 makensis 随每次构建生成，哈希随构建变化：
  // 按名放行 + PE 魔数/尺寸校验 + 哈希入报告留档；是否物化取决于 7z 对卸载段的解析，不作为要求。
  const uninstallerPath = path.join(extract, 'uninstall.exe'); let uninstaller = null;
  if (fs.existsSync(uninstallerPath)) { const uninstallerBytes = fs.readFileSync(uninstallerPath);
    if (uninstallerBytes.subarray(0, 2).toString('ascii') !== 'MZ' || uninstallerBytes.length < 64 * 1024 || uninstallerBytes.length > 8 * 1024 * 1024) throw Error('Uninstaller payload is not a plausible makensis-generated PE');
    uninstaller = { bytes: uninstallerBytes.length, sha256: sha(uninstallerBytes) }; }
  const nsis = JSON.parse(fs.readFileSync(path.join(root, 'compliance/third-party-sources/windows-installer/manifest.json'), 'utf8'));
  const def = JSON.parse(fs.readFileSync(path.join(root, 'compliance/third-party-sources/windows-installer/default-nsis-3.11/manifest.json'), 'utf8'));
  const toolsets = [nsis.tools, def.tools]; const plugins = [];
  for (const file of walk(path.join(extract, '$PLUGINSDIR'))) { const name = path.basename(file), bytes = fs.readFileSync(file), digest = sha(bytes); const reviewed = toolsets.flat().some(item => item.sha256 === digest && item.bytes === bytes.length); if (!reviewed) throw Error('Unreviewed installer plugin/artwork ' + name); plugins.push({ path: name, bytes: bytes.length, sha256: digest }); }
  const runtimeRelative = new Set([...runtimeEntries, ...bootstrapperEntries].map(e => slash(e.path)));
  for (const file of walk(extract)) { const relative = slash(path.relative(extract, file)); if (!relative.startsWith('$PLUGINSDIR/') && !expected.has(relative) && !runtimeRelative.has(relative)) throw Error('Unexpected installer payload ' + relative); }
  const report = {
    schemaVersion: 2, platform: process.platform, installerPath: slash(path.relative(root, installer)), installerSHA256: sha(installerBytes), installerBytes: installerBytes.length,
    method: 'NSIS archive listing and isolated extraction with 7-Zip; no installer execution. Every readable legal/source payload compared to audited source, runtime EXE compared to build output (only the exact Tauri bundle-type marker tolerated), installer plugins/artwork matched audited NSIS hashes, unknown members rejected. License page: bundle.licenseFile (project LICENSE + separator + complete Microsoft Edge WebView2 Runtime terms) located inside the NSIS header block and every required clause marker read back. WebView2 runtime (offlineInstaller): packaged member byte-identical to the Tauri cache copy and to a fresh official download (x64 fwlink, HEAD and GET each required to land on the Microsoft delivery CDN over HTTPS), Authenticode Valid with a Microsoft Corporation signer.',
    compressor: 'Deflate (zlib), non-solid',
    exeComparison: { builtSHA256: sha(builtExe), packagedSHA256: sha(packagedExe), exactTauriBundleTypePatch: bundleTypePatch, markerOffset: bundleTypePatch ? exeComparison.markerOffset : null },
    comparedFiles: compared, uninstaller, plugins, legalDirectories: ['font-licenses', 'third-party-licenses'],
    sourceOffer: 'third-party-licenses/SOURCE-OFFERS.txt points to the public repository (compliance/) for corresponding sources',
    licensePage: { markers: license.foundIn, dataBlocks: license.blocks, headerBytes: license.headerBytes }, webview2InstallMode: mode, webview2Runtime: null,
    webviewBootstrapperBundled: bootstrapperEntries.length > 0, vcRuntimeBundled: false,
    status: 'passed', limitations: 'Validates this Windows x64 package only; does not run installer or certify macOS/Linux/AppImage contents.',
  };
  return (async () => {
    if (offline) {
      const runtimePath = path.join(extract, runtimeEntries[0].path);
      const runtimeBytes = fs.readFileSync(runtimePath);
      const runtimeSHA256 = sha(runtimeBytes);
      // 1) Tauri 缓存原件：恰好一份逐字节相同（缓存目录按本机用户目录解析，报告只记文件名，不记本机路径）
      const cacheCopies = findCacheCopies(path.join(process.env.LOCALAPPDATA ?? '', 'tauri', 'x64'), runtimeBytes);
      if (cacheCopies.length !== 1) throw Error(`Expected exactly one byte-identical WebView2 runtime in the Tauri cache, found ${cacheCopies.length}`);
      // 2) 微软签名：状态 Valid 且签名者含 Microsoft Corporation；记录文件版本
      const signature = authenticodeSignature(runtimePath);
      if (signature.status !== 'Valid' || !signature.subject.includes('Microsoft Corporation')) throw Error(`WebView2 runtime signature is not a valid Microsoft signature: ${signature.status} / ${signature.subject}`);
      // 3) 官方来源：HEAD + GET 各自落在微软交付 CDN，下载字节与缓存原件 / 包内成员哈希一致；临时下载副本用后即删
      const source = await verifyOfficialRuntimeSource(runtimeSHA256, path.join(path.dirname(extract), '.' + path.basename(extract) + '-webview2-download.tmp'));
      report.webview2Runtime = { fileName: memberName(runtimeEntries[0].path), bytes: runtimeBytes.length, sha256: runtimeSHA256, fileVersion: signature.fileVersion, signerSubject: signature.subject, cacheFileName: path.posix.basename(cacheCopies[0]), source };
    }
    if (bootstrapped) {
      const bootstrapperPath = path.join(extract, bootstrapperEntries[0].path);
      const bootstrapperBytes = fs.readFileSync(bootstrapperPath);
      const bootstrapperSHA256 = sha(bootstrapperBytes);
      const cacheCopies = findCacheCopies(path.join(process.env.LOCALAPPDATA ?? '', 'tauri', 'x64'), bootstrapperBytes);
      if (cacheCopies.length !== 1) throw Error(`Expected exactly one byte-identical WebView2 bootstrapper in the Tauri cache, found ${cacheCopies.length}`);
      const signature = authenticodeSignature(bootstrapperPath);
      if (signature.status !== 'Valid' || !signature.subject.includes('Microsoft Corporation')) throw Error(`WebView2 bootstrapper signature is not a valid Microsoft signature: ${signature.status} / ${signature.subject}`);
      const source = await verifyOfficialRuntimeSource(bootstrapperSHA256, path.join(path.dirname(extract), '.' + path.basename(extract) + '-webview2-bootstrapper-download.tmp'), { sourceUrl: WEBVIEW2_BOOTSTRAPPER_FWLINK, label: 'bootstrapper' });
      report.webview2Bootstrapper = { fileName: memberName(bootstrapperEntries[0].path), bytes: bootstrapperBytes.length, sha256: bootstrapperSHA256, fileVersion: signature.fileVersion, signerSubject: signature.subject, cacheFileName: path.posix.basename(cacheCopies[0]), source };
    }
    fs.writeFileSync(path.join(extract, 'verification-report.json'), JSON.stringify(report, null, 2) + '\n');
    console.log(JSON.stringify(report, null, 2));
  })();
}

export { invokedDirectly };
if(invokedDirectly(process.argv[1], import.meta.url))main();
