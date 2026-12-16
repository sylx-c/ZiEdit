#!/usr/bin/env node
/** Record exact NSIS tool/plugin notices used by the Windows installer; offline check. */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.join(ROOT, 'compliance/third-party-sources/windows-installer');
const TOOL_FILES = [
  'makensis.exe',
  'Stubs/zlib-x86-unicode',
  'Plugins/x86-unicode/NSISdl.dll',
  'Plugins/x86-unicode/StartMenu.dll',
  'Plugins/x86-unicode/System.dll',
  'Plugins/x86-unicode/nsDialogs.dll',
  'Plugins/x86-unicode/additional/nsis_tauri_utils.dll',
  'Bin/makensis.exe',
  'Plugins/x86-unicode/LangDLL.dll',
  'Contrib/Graphics/Wizard/win.bmp',
];

const sha = (data, algorithm = 'sha256') => crypto.createHash(algorithm).update(data).digest('hex');

function fail(message) {
  console.error(message);
  process.exit(1);
}

async function fetchBytes(url, timeoutMs = 90_000) {
  const response = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
  if (!response.ok) fail(`HTTP ${response.status} fetching ${url}`);
  return Buffer.from(await response.arrayBuffer());
}

function normalizeCrLf(buf) {
  return buf.toString('utf8').replaceAll('\r\n', '\n');
}

async function generate(cacheDir) {
  if (fs.existsSync(OUT)) fail('Review existing installer evidence first');
  const sources = [
    ['NSIS-COPYING.txt', 'https://raw.githubusercontent.com/nsis-dev/nsis/a4ba28e60bd9e7c271cd2bfc1558889ce3355653/COPYING'],
    ['tauri-utils-LICENSE_MIT', 'https://raw.githubusercontent.com/tauri-apps/nsis-tauri-utils/13d9edd27b69310e108d6fbd49f90992f8a05390/LICENSE_MIT'],
    ['tauri-utils-LICENSE_APACHE-2.0', 'https://raw.githubusercontent.com/tauri-apps/nsis-tauri-utils/13d9edd27b69310e108d6fbd49f90992f8a05390/LICENSE_APACHE-2.0'],
  ];
  const data = [];
  for (const [name, url] of sources) {
    data.push([name, url, await fetchBytes(url)]);
  }
  const localCopy = fs.readFileSync(path.join(cacheDir, 'COPYING'));
  if (normalizeCrLf(data[0][2]) !== normalizeCrLf(localCopy)) {
    fail('NSIS COPYING text does not match fixed source');
  }
  data.push(['NSIS-COPYING-packaged.txt', 'local NSIS3.13 distribution; line endings differ only', localCopy]);
  const plugin = fs.readFileSync(path.join(cacheDir, 'Plugins/x86-unicode/additional/nsis_tauri_utils.dll'));
  if (sha(plugin, 'sha1') !== '75197fee3c6a814fe035788d1c34ead39349b860') {
    fail('Unreviewed Tauri NSIS plugin');
  }
  fs.mkdirSync(OUT, { recursive: true });
  const files = [];
  for (const [name, url, bytes] of data) {
    fs.writeFileSync(path.join(OUT, name), bytes);
    files.push({ path: name, bytes: bytes.length, sha256: sha(bytes), sourceURL: url });
  }
  const tools = TOOL_FILES.map(name => {
    const bytes = fs.readFileSync(path.join(cacheDir, name));
    return { path: name, bytes: bytes.length, sha256: sha(bytes) };
  });
  const manifest = {
    schemaVersion: 1,
    nsisVersion: '3.13',
    nsisSourceCommit: 'a4ba28e60bd9e7c271cd2bfc1558889ce3355653',
    selectedCompressor: 'bzip2',
    nsisLicense: 'Zlib for the NSIS core and plugins, bzip2 license for the selected solid-bzip2 stub; the CPL LZMA module listed in the upstream COPY is not selected',
    pluginVersion: '0.5.3',
    pluginSourceCommit: '13d9edd27b69310e108d6fbd49f90992f8a05390',
    pluginSelectedLicense: 'MIT',
    method: 'Fixed source COPYING compared after CRLF/LF normalization; both original byte variants retained. official Tauri plugin SHA1 pinned by tauri-cli2.12.2 upstream bundle source. Tool/stub/plugin files separately hashed. bzip2 compressor chosen explicitly (its solid stream is self-identifying for archive tools, solid zlib is not), no CPL LZMA compressor included.',
    files,
    tools,
    review: [],
  };
  fs.writeFileSync(path.join(OUT, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
}

function check() {
  const outResolved = path.resolve(OUT);
  const manifest = JSON.parse(fs.readFileSync(path.join(OUT, 'manifest.json'), 'utf8'));
  if (manifest.review?.length) fail('Unreviewed installer evidence');
  for (const item of manifest.files) {
    const resolved = path.resolve(OUT, item.path);
    if (!resolved.startsWith(outResolved + path.sep)) fail('Unsafe installer notice path');
    const bytes = fs.readFileSync(resolved);
    if (bytes.length !== item.bytes || sha(bytes) !== item.sha256) fail('Installer notice drift');
  }
  console.log('NSIS/plugin original notices verified');
}

const args = process.argv.slice(2);
if (!args.includes('--check')) {
  if (args.length !== 1) fail('Usage: collect-installer-notices.mjs NSIS_CACHE_DIR | --check');
  await generate(path.resolve(args[0]));
}
check();
