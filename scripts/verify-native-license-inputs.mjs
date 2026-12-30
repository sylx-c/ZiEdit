#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { invokedDirectly } from './invoked-directly.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const sha = b => crypto.createHash('sha256').update(b).digest('hex');
const json = p => JSON.parse(fs.readFileSync(p, 'utf8'));

/**
 * Reviewed ZiEdit customization blocks permitted inside src-tauri/windows/installer.nsi.
 * Every block is strictly delimited by `; ZIEDIT-CUSTOM-BEGIN <id>` / `; ZIEDIT-CUSTOM-END <id>`.
 * Replacing these blocks back to their exact upstream lines (and restoring `/SOLID`) must yield
 * a byte-for-byte match with the pinned Tauri 2.12.2 upstream template. Each block's content is
 * additionally pinned by SHA-256 in the compliance manifest (`installerTemplate.customBlocks`),
 * so an edited block cannot pass on structure alone.
 */
export const REVIEWED_NSIS_CUSTOM_BLOCKS = Object.freeze({
  'file-assoc-vars': '',
  'file-assoc-page': '',
  'file-assoc-lang': '',
  'file-assoc-init': '',
  'webview2-offline-guide': '',
  'file-assoc-install': `       !insertmacro APP_ASSOCIATE "{{ext}}" "{{or association.name ext}}" "{{association-description association.description ext}}" "$INSTDIR\\$${'{MAINBINARYNAME}'}.exe,0" "Open with $${'{PRODUCTNAME}'}" "$INSTDIR\\$${'{MAINBINARYNAME}'}.exe $\\"%1$\\""\n`,
  'file-assoc-uninstall': '      !insertmacro APP_UNASSOCIATE "{{ext}}" "{{or association.name ext}}"\n',
});

const ALLOWED_CUSTOM_URL = 'https://developer.microsoft.com/microsoft-edge/webview2/';
const WEBVIEW2_BOOTSTRAPPER_LINE = 'NSISdl::download "https://go.microsoft.com/fwlink/p/?LinkId=2124703" "$TEMP\\MicrosoftEdgeWebview2Setup.exe"';
const REQUIRED_ASSOC_VARS = ['$AssocMarkdown', '$AssocPlainText', '$AssocCode', '$AssocData', '$AssocImages'];

/**
 * Verify that `derived` (src-tauri/windows/installer.nsi) matches the pinned `upstream`
 * template byte-for-byte outside the non-solid SetCompressor token and the explicitly
 * reviewed customization blocks, and that those blocks introduce no unreviewed plugins,
 * includes, or external download URLs.
 */
export function verifyDerivedNsisTemplate(
  upstream,
  derived,
  derivedLabel = 'src-tauri/windows/installer.nsi',
  reviewedBlockHashes = null,
) {
  const bodyAt = derived.indexOf('\nUnicode true\n') + 1;
  if (bodyAt < 1 || !derived.slice(0, bodyAt).split('\n').every(line => line.startsWith(';') || line === '')) {
    throw Error(`${derivedLabel} has an invalid header before Unicode true`);
  }
  const body = derived.slice(bodyAt);
  if (!body.includes('  SetCompressor "{{compression}}"\n') || body.includes('  SetCompressor /SOLID "{{compression}}"\n')) {
    throw Error(`${derivedLabel} must use the reviewed non-solid SetCompressor configuration`);
  }
  if (!body.includes(WEBVIEW2_BOOTSTRAPPER_LINE)) {
    throw Error(`${derivedLabel} must preserve the official WebView2 bootstrapper download line`);
  }

  const lines = body.split('\n');
  const seen = new Map();
  const rebuilt = [];
  let activeId = null;
  let activeLines = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const begin = /^; ZIEDIT-CUSTOM-BEGIN ([a-z0-9-]+)$/.exec(line);
    const end = /^; ZIEDIT-CUSTOM-END ([a-z0-9-]+)$/.exec(line);
    if (begin) {
      const id = begin[1];
      if (activeId !== null) throw Error(`${derivedLabel} contains nested customization block ${id} inside ${activeId}`);
      if (!(id in REVIEWED_NSIS_CUSTOM_BLOCKS)) throw Error(`${derivedLabel} contains unreviewed customization block ${id}`);
      if (seen.has(id)) throw Error(`${derivedLabel} contains duplicate customization block ${id}`);
      activeId = id;
      activeLines = [];
      continue;
    }
    if (end) {
      const id = end[1];
      if (activeId !== id) throw Error(`${derivedLabel} has mismatched customization block end ${id}`);
      const blockText = activeLines.join('\n');
      validateCustomBlockSafety(id, blockText, derivedLabel);
      if (reviewedBlockHashes) {
        const pinned = reviewedBlockHashes[id];
        if (!pinned) throw Error(`${derivedLabel} block ${id} has no pinned SHA-256 in the compliance manifest`);
        if (sha(blockText.replace(/\r/g, '')) !== pinned) {
          throw Error(`${derivedLabel} block ${id} differs from the content pinned in the compliance manifest`);
        }
      }
      seen.set(id, blockText);
      const replacement = REVIEWED_NSIS_CUSTOM_BLOCKS[id];
      if (replacement) rebuilt.push(...replacement.slice(0, -1).split('\n'));
      activeId = null;
      activeLines = [];
      continue;
    }
    if (activeId !== null) activeLines.push(line);
    else rebuilt.push(line);
  }
  if (activeId !== null) throw Error(`${derivedLabel} has unclosed customization block ${activeId}`);

  const expectedIds = Object.keys(REVIEWED_NSIS_CUSTOM_BLOCKS);
  const missingIds = expectedIds.filter(id => !seen.has(id));
  if (missingIds.length) {
    throw Error(`${derivedLabel} is missing reviewed customization blocks: ${missingIds.join(', ')}`);
  }

  for (const v of REQUIRED_ASSOC_VARS) {
    if (!seen.get('file-assoc-vars').includes(v) || !seen.get('file-assoc-page').includes(v) || !seen.get('file-assoc-init').includes(v)) {
      throw Error(`${derivedLabel} is missing required file-association state variable ${v}`);
    }
  }
  if (!seen.get('file-assoc-page').includes('Page custom PageFileAssoc PageLeaveFileAssoc')) {
    throw Error(`${derivedLabel} is missing the nsDialogs file-association wizard page declaration`);
  }
  const silentGuard = `$${'{IfNot}'} $${'{Silent}'}`;
  if (!seen.get('webview2-offline-guide').includes(silentGuard) || !seen.get('webview2-offline-guide').includes('zieditWebview2OfflineGuide')) {
    throw Error(`${derivedLabel} must guard the offline WebView2 MessageBox against silent installs`);
  }
  if (!seen.get('file-assoc-lang').includes(ALLOWED_CUSTOM_URL)) {
    throw Error(`${derivedLabel} offline WebView2 guide must point to ${ALLOWED_CUSTOM_URL}`);
  }

  const normalized = rebuilt.join('\n').replace('  SetCompressor "{{compression}}"\n', '  SetCompressor /SOLID "{{compression}}"\n');
  if (normalized !== upstream) {
    throw Error(`${derivedLabel} differs from the pinned upstream NSIS template outside the reviewed SetCompressor and bounded customization blocks`);
  }
  return { reviewedBlocks: expectedIds };
}

function validateCustomBlockSafety(id, blockText, derivedLabel) {
  if (/^\s*!(?:include|addplugindir)\b/im.test(blockText)) {
    throw Error(`${derivedLabel} block ${id} must not introduce unreviewed !include or !addplugindir directives`);
  }
  if (/\b(?:NSISdl|inetc|ExecShell|curl|powershell)\b/i.test(blockText)) {
    throw Error(`${derivedLabel} block ${id} must not introduce unreviewed network or shell commands`);
  }
  if (/^\s*(?:Exec|ExecWait|ExecCmd|nsExec|File|Delete|DeleteReg\w*|RMDir|Rename|CopyFiles|CreateShortCut|WriteReg\w*|SetRegView|RegDll|UnRegDll)\b/im.test(blockText)) {
    throw Error(`${derivedLabel} block ${id} must not introduce process launch, file deployment, registry or delete instructions`);
  }
  const pluginCalls = [...blockText.matchAll(/\b([A-Za-z0-9_]+)::[A-Za-z0-9_]+/g)].map(m => m[1]);
  for (const plugin of pluginCalls) {
    if (plugin !== 'nsDialogs') {
      throw Error(`${derivedLabel} block ${id} references unreviewed NSIS plugin ${plugin}`);
    }
  }
  const urls = [...blockText.matchAll(/https?:\/\/[^\s"'<>\\$]+/gi)].map(m => m[0]);
  for (const url of urls) {
    if (url !== ALLOWED_CUSTOM_URL) {
      throw Error(`${derivedLabel} block ${id} contains unreviewed URL ${url}`);
    }
  }
}

export function runNativeLicenseInputCheck(argv = process.argv.slice(2)) {
  const lock = fs.readFileSync(path.join(root, 'src-tauri/Cargo.lock'), 'utf8');
  const pkgs = JSON.parse(execFileSync('cargo', ['metadata', '--manifest-path', 'src-tauri/Cargo.toml', '--format-version', '1', '--locked', '--offline'], {
    cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'inherit'],
  })).packages;
  function exact(name, version) {
    const matches = pkgs.filter(x => x.name === name);
    if (matches.length !== 1 || matches[0].version !== version) throw Error('Unreviewed native crate version ' + name);
    return path.dirname(matches[0].manifest_path);
  }
  function checked(base, item) {
    const p = path.resolve(base, item.cachePath ?? item.path);
    if (!p.startsWith(path.resolve(base) + path.sep)) throw Error('Unsafe native source path');
    const data = fs.readFileSync(p);
    if (data.length !== item.bytes || sha(data) !== item.sha256) throw Error('Native input changed ' + p);
  }
  const ring = json(path.join(root, 'compliance/third-party-sources/ring-notices/manifest.json'));
  const ringCache = exact('ring', ring.version);
  const block = lock.split('[[package]]').find(b => b.includes('name = "ring"') && b.includes(`version = "${ring.version}"`));
  if (!block?.includes(`checksum = "${ring.archiveSHA256}"`)) throw Error('ring source archive differs from current Cargo.lock');
  for (const file of ring.archiveFiles) checked(ringCache, file);
  const loader = json(path.join(root, 'compliance/third-party-sources/webview2-loader/manifest.json'));
  const [crate, version] = loader.crate.split(' '), loaderCache = exact(crate, version);
  const vcs = json(path.join(loaderCache, '.cargo_vcs_info.json'));
  if (vcs.git.sha1 !== loader.crateRevision) throw Error('Unreviewed WebView loader crate revision');
  for (const file of loader.loaderFiles) checked(loaderCache, file);
  const installer = json(path.join(root, 'compliance/third-party-sources/windows-installer/manifest.json'));
  const actualConfig = json(path.join(root, 'src-tauri/tauri.conf.json'));
  if (actualConfig.bundle?.useLocalToolsDir || process.env.ZIEDIT_NSIS_TOOLS || process.env.TAURI_BUNDLER_TOOLS_GITHUB_MIRROR_TEMPLATE) {
    throw Error('Unreviewed installer tool path or download override');
  }
  const template = installer.installerTemplate;
  const upstreamBuf = fs.readFileSync(path.join(root, 'compliance/third-party-sources/windows-installer', template.upstream));
  const upstreamEntry = installer.files.find(item => item.path === template.upstream);
  if (!upstreamEntry || upstreamBuf.length !== upstreamEntry.bytes || sha(upstreamBuf) !== upstreamEntry.sha256) {
    throw Error('Pinned upstream NSIS template differs from its manifest entry');
  }
  if (json(path.join(root, 'node_modules/@tauri-apps/cli/package.json')).version !== template.tauriCli) {
    throw Error('Tauri bundler version changed; sync the NSIS template with the new upstream copy and review it first');
  }
  const derivedPath = path.join(root, 'src-tauri', String(actualConfig.bundle?.windows?.nsis?.template));
  if (derivedPath !== path.join(root, template.derived)) {
    throw Error('Installer must use the reviewed non-solid NSIS template ' + template.derived);
  }
  const derived = fs.readFileSync(derivedPath, 'utf8');
  const templateCheck = verifyDerivedNsisTemplate(upstreamBuf.toString('utf8'), derived, template.derived, template.customBlocks);
  const toolRoot = path.join(process.env.LOCALAPPDATA ?? path.join(os.homedir(), 'AppData/Local'), 'tauri/NSIS');
  let tools = 'not applicable on this OS';
  if (process.platform === 'win32') {
    if (!fs.existsSync(toolRoot)) {
      if (argv.includes('--installer-tools')) throw Error('Installer toolchain missing for post-package check');
      tools = 'not downloaded yet; required again after packaging';
    } else {
      const defaultSet = json(path.join(root, 'compliance/third-party-sources/windows-installer/default-nsis-3.11/manifest.json'));
      for (const item of defaultSet.files) checked(path.join(root, 'compliance/third-party-sources/windows-installer/default-nsis-3.11'), item);
      const sets = [{ version: installer.nsisVersion, tools: installer.tools }, { version: defaultSet.nsisVersion, tools: defaultSet.tools }];
      const match = sets.find(set => set.tools.every(item => { try { checked(toolRoot, item); return true; } catch { return false; } }));
      if (!match) throw Error('NSIS compiler/stub/plugin changed or unreviewed');
      checked(toolRoot, {
        path: 'Stubs/zlib-x86-unicode',
        bytes: 39936,
        sha256: match.version === '3.13'
          ? '577beebf93003432c0104641d8a7e49ca8366253eece062dd5bec8ad2ad87a09'
          : '01621a30a5676e79494394514861f645cb2c19536edab35275f8012e4246e3b6',
      });
      tools = 'NSIS ' + match.version + ' toolset byte-verified';
    }
  }
  const summary = {
    ringFiles: ring.archiveFiles.length,
    loaderFiles: loader.loaderFiles.length,
    installer: tools,
    reviewedNsisBlocks: templateCheck.reviewedBlocks.length,
    status: 'native inputs match current locks and recorded artifacts',
  };
  console.log(JSON.stringify(summary));
  return summary;
}

if (invokedDirectly(process.argv[1], import.meta.url)) {
  runNativeLicenseInputCheck(process.argv.slice(2));
}
