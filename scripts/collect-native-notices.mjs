#!/usr/bin/env node
/** Retain fixed native component notices; --check is offline and fails on drift. */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BASE = path.join(ROOT, 'compliance/third-party-sources');
const UTF8_SIG_STRICT = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false });
const LEGAL_RE = /copyright|licen[cs]e|SPDX|permission|redistribut|public[ -]domain|all rights reserved|attribution|authors|©/i;
const NAME_LEGAL_RE = /license|copying|copyright|notice|authors/i;

const sha = data => crypto.createHash('sha256').update(data).digest('hex');

function fail(message) {
  console.error(message);
  process.exit(1);
}

async function fetchBytes(url, timeoutMs = 120_000) {
  const response = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
  if (!response.ok) fail(`HTTP ${response.status} fetching ${url}`);
  return Buffer.from(await response.arrayBuffer());
}

function validateRelativePosixPath(name) {
  if (!name || name.startsWith('/') || name.includes('\\')) throw new Error(`Unsafe path: ${name}`);
  const parts = name.split('/').filter(Boolean);
  if (parts.length === 0 || parts.includes('..')) throw new Error(`Unsafe path: ${name}`);
  return parts;
}

function emit(out, files, name, data, source) {
  const parts = validateRelativePosixPath(name);
  const target = path.join(out, ...parts);
  const outResolved = path.resolve(out);
  const targetResolved = path.resolve(target);
  if (!targetResolved.startsWith(outResolved + path.sep)) throw new Error(`Unsafe target path: ${name}`);
  fs.mkdirSync(path.dirname(targetResolved), { recursive: true });
  fs.writeFileSync(targetResolved, data);
  files.push({ path: name, bytes: data.length, sha256: sha(data), source });
}

/**
 * 纯 Node 解析 tar.gz（支持 ustar prefix、GNU 长文件名 'L' 与 PAX 'x' 路径），
 * 保留原始字节缓冲与成员类型，并严格校验路径安全。
 */
function parseTarGz(archive) {
  const raw = zlib.gunzipSync(archive, { maxOutputLength: 1024 * 1024 * 1024 });
  if (raw.length < 512) fail('Truncated tar archive');
  const readStr = (at, start, end) => raw.subarray(at + start, at + end).toString('utf8').replace(/\0.*$/s, '');
  const members = [];
  let longName = null;
  for (let at = 0; at + 512 <= raw.length;) {
    const header = raw.subarray(at, at + 512);
    if (header.every(byte => byte === 0)) break;
    const sizeText = readStr(at, 124, 136).trim();
    const size = sizeText ? Number.parseInt(sizeText, 8) : 0;
    if (!Number.isFinite(size) || size < 0) fail('Invalid tar member size');
    const type = String.fromCharCode(raw[at + 156]);
    const body = raw.subarray(at + 512, at + 512 + size);
    const step = 512 + Math.ceil(size / 512) * 512;
    if (at + step > raw.length) fail('Truncated tar member body');
    if (type === 'L') {
      longName = body.toString('utf8').replace(/\0.*$/s, '');
    } else if (type === 'x' || type === 'g') {
      if (type === 'x') {
        const text = body.toString('utf8');
        let idx = 0;
        while (idx < text.length) {
          const space = text.indexOf(' ', idx);
          if (space <= idx) break;
          const length = Number(text.slice(idx, space));
          if (!Number.isFinite(length) || length <= space - idx + 1 || idx + length > text.length) break;
          const record = text.slice(space + 1, idx + length - 1);
          if (record.startsWith('path=')) longName = record.slice(5);
          idx += length;
        }
      }
    } else {
      const prefix = readStr(at, 345, 500);
      const baseName = readStr(at, 0, 100);
      const name = longName ?? (prefix ? `${prefix}/${baseName}` : baseName);
      longName = null;
      members.push({
        name,
        type,
        isDir: type === '5',
        isFile: type === '0' || type === '\0' || type === '7',
        data: Buffer.from(body),
      });
    }
    at += step;
  }
  return members;
}

/** 解析非 ZIP64 标准 .nupkg / ZIP 中央目录。 */
function parseZip(buffer) {
  let end = -1;
  for (let offset = buffer.length - 22; offset >= Math.max(0, buffer.length - 65_557); offset--) {
    if (buffer.readUInt32LE(offset) === 0x06054b50) {
      end = offset;
      break;
    }
  }
  if (end < 0) fail('ZIP end record missing');
  if (buffer.readUInt16LE(end + 4) !== 0) fail('Multi-volume ZIP unsupported');
  const count = buffer.readUInt16LE(end + 10);
  const entries = new Map();
  let offset = buffer.readUInt32LE(end + 16);
  for (let index = 0; index < count; index++) {
    if (buffer.readUInt32LE(offset) !== 0x02014b50) fail('Invalid ZIP central directory');
    const flags = buffer.readUInt16LE(offset + 8);
    const method = buffer.readUInt16LE(offset + 10);
    const packedSize = buffer.readUInt32LE(offset + 20);
    const rawSize = buffer.readUInt32LE(offset + 24);
    const nameSize = buffer.readUInt16LE(offset + 28);
    const extraSize = buffer.readUInt16LE(offset + 30);
    const commentSize = buffer.readUInt16LE(offset + 32);
    const localOffset = buffer.readUInt32LE(offset + 42);
    const name = buffer.subarray(offset + 46, offset + 46 + nameSize).toString('utf8');
    if (entries.has(name)) fail(`Duplicate ZIP entry: ${name}`);
    if ((flags & 1) !== 0) fail('Encrypted ZIP unsupported');
    entries.set(name, () => {
      if (buffer.readUInt32LE(localOffset) !== 0x04034b50) fail('Invalid ZIP local header');
      const dataOffset = localOffset + 30 + buffer.readUInt16LE(localOffset + 26) + buffer.readUInt16LE(localOffset + 28);
      const packed = buffer.subarray(dataOffset, dataOffset + packedSize);
      if (method !== 0 && method !== 8) fail(`Unsupported ZIP compression method: ${method}`);
      const raw = method === 0 ? Buffer.from(packed) : zlib.inflateRawSync(packed);
      if (raw.length !== rawSize) fail('ZIP decompressed length mismatch');
      return raw;
    });
    offset += 46 + nameSize + extraSize + commentSize;
  }
  return entries;
}

function walkFiles(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkFiles(full, out);
    else if (entry.isFile()) out.push(full);
  }
  return out;
}

async function collectRing(cacheDir) {
  const out = path.join(BASE, 'ring-notices');
  if (fs.existsSync(out)) fail('Review existing ring output before regeneration');
  const blocks = fs.readFileSync(path.join(ROOT, 'src-tauri/Cargo.lock'), 'utf8').split('[[package]]').slice(1);
  const block = blocks.find(b => /^name = "ring"$/m.test(b) && /^version = "0\.17\.14"$/m.test(b));
  const digest = block?.match(/^checksum = "([a-f0-9]{64})"$/m)?.[1];
  if (!digest) fail('ring 0.17.14 checksum missing in Cargo.lock');
  const url = 'https://static.crates.io/crates/ring/ring-0.17.14.crate';
  const archive = await fetchBytes(url);
  if (sha(archive) !== digest) fail('ring archive differs from Cargo.lock');
  const inventory = [];
  const selected = [];
  const seen = new Set();
  for (const member of parseTarGz(archive)) {
    const rawParts = member.name.split('/').filter(Boolean);
    if (member.name.startsWith('/') || member.name.includes('\\') || rawParts.includes('..') || rawParts[0] !== 'ring-0.17.14') {
      fail('Unsafe ring archive');
    }
    if (member.isDir) continue;
    if (!member.isFile) fail('Unsupported ring member');
    const relParts = rawParts.slice(1);
    const rel = relParts.join('/');
    if (!rel || seen.has(rel)) fail('Duplicate ring member');
    seen.add(rel);
    const cacheBytes = fs.readFileSync(path.join(cacheDir, ...relParts));
    if (!cacheBytes.equals(member.data)) fail(`Modified ring cache: ${rel}`);
    inventory.push({ path: rel, bytes: member.data.length, sha256: sha(member.data) });
    let text = '';
    try {
      text = UTF8_SIG_STRICT.decode(member.data);
    } catch {
      text = '';
    }
    const baseName = relParts[relParts.length - 1] ?? '';
    if (LEGAL_RE.test(text) || NAME_LEGAL_RE.test(baseName)) selected.push([rel, member.data]);
  }
  const files = [];
  emit(out, files, 'ring-0.17.14.crate', archive, url);
  for (const [rel, data] of selected) emit(out, files, `files/${rel}`, data, `${url}#${rel}`);
  const manifest = {
    schemaVersion: 1,
    name: 'ring',
    version: '0.17.14',
    sourceURL: url,
    archiveSHA256: digest,
    method: 'All archive members byte-compared with registry cache; complete legal-marker source files retained, including embedded and non-leading notices. Full source archive retained as fallback; selected files are a conservative evidence superset, not a linkage assertion.',
    archiveFiles: inventory,
    files,
    review: [],
  };
  fs.writeFileSync(path.join(out, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
}

async function collectSdk(cacheDir) {
  const out = path.join(BASE, 'webview2-loader');
  if (fs.existsSync(out)) fail('Review existing SDK output before regeneration');
  const url = 'https://api.nuget.org/v3-flatcontainer/microsoft.web.webview2/1.0.3800.47/microsoft.web.webview2.1.0.3800.47.nupkg';
  const archive = await fetchBytes(url);
  const expected = '56c9f26bdd07916a2d1949fb58a5c7e434dfa1173577dca879206050c4e718db';
  if (sha(archive) !== expected) fail('SDK archive digest mismatch');
  const zip = parseZip(archive);
  const names = [...zip.keys()];
  const allCacheFiles = walkFiles(cacheDir);
  const mappings = [];
  for (const arch of ['arm64', 'x64', 'x86']) {
    for (const leaf of ['WebView2Loader.dll', 'WebView2LoaderStatic.lib']) {
      const member = names.find(n => n.includes(`/${arch}/`) && n.endsWith(`/${leaf}`));
      const readMember = member ? zip.get(member) : null;
      if (!member || !readMember) fail(`SDK member missing ${arch}/${leaf}`);
      const data = readMember();
      const matched = allCacheFiles.filter(file => {
        if (path.basename(file) !== leaf) return false;
        const parts = path.relative(cacheDir, file).split(path.sep);
        return parts.includes(arch) && fs.readFileSync(file).equals(data);
      });
      if (matched.length !== 1) fail(`SDK/cache mismatch ${arch}/${leaf}`);
      mappings.push({
        architecture: arch,
        path: member,
        cachePath: path.relative(cacheDir, matched[0]).split(path.sep).join('/'),
        bytes: data.length,
        sha256: sha(data),
      });
    }
  }
  const files = [];
  for (const member of ['LICENSE.txt', 'NOTICE.txt', 'Microsoft.Web.WebView2.nuspec']) {
    const readMember = zip.get(member);
    if (!readMember) fail(`Missing SDK notice member: ${member}`);
    emit(out, files, member, readMember(), `${url}#${member}`);
  }
  const versionEvidence = await fetchBytes(
    'https://raw.githubusercontent.com/wravery/webview2-rs/edc2caf886175ccaebe86078c9cfe1ae2a187328/crates/update-bindings/src/main.rs',
  );
  emit(
    out,
    files,
    'source-version-evidence.rs.txt',
    versionEvidence,
    'https://github.com/wravery/webview2-rs/blob/edc2caf886175ccaebe86078c9cfe1ae2a187328/crates/update-bindings/src/main.rs',
  );
  const manifest = {
    schemaVersion: 1,
    name: 'Microsoft.Web.WebView2 loader',
    version: '1.0.3800.47',
    license: 'BSD-3-Clause',
    archiveURL: url,
    archiveSHA256: expected,
    archiveBytes: archive.length,
    crate: 'webview2-com-sys 0.39.1',
    crateRevision: 'edc2caf886175ccaebe86078c9cfe1ae2a187328',
    loaderFiles: mappings,
    files,
    review: [],
    scope: 'Exact six SDK loader DLL/static LIB files match the crate. LICENSE and NOTICE cover their free redistribution. This is not a claim that the separate installed WebView2 Runtime or all SDK implementation sources are open source.',
  };
  fs.writeFileSync(path.join(out, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
}

function check() {
  for (const group of ['ring-notices', 'webview2-loader']) {
    const out = path.join(BASE, group);
    const outResolved = path.resolve(out);
    const manifest = JSON.parse(fs.readFileSync(path.join(out, 'manifest.json'), 'utf8'));
    if (manifest.review?.length) fail('Unreviewed native evidence');
    if (group === 'ring-notices') {
      const archive = fs.readFileSync(path.join(out, 'ring-0.17.14.crate'));
      if (sha(archive) !== manifest.archiveSHA256) fail('Changed ring source');
      const members = new Map();
      for (const member of parseTarGz(archive)) {
        const parts = member.name.split('/').filter(Boolean);
        if (member.name.startsWith('/') || member.name.includes('\\') || parts.includes('..') || parts[0] !== 'ring-0.17.14') {
          fail('Unsafe ring archive');
        }
        if (member.isDir) continue;
        if (!member.isFile) fail('Unsupported ring member');
        if (members.has(member.name)) fail('Duplicate ring member');
        members.set(member.name, member.data);
      }
      for (const item of manifest.archiveFiles) {
        const data = members.get(`ring-0.17.14/${item.path}`);
        if (!data || sha(data) !== item.sha256) fail('Changed ring archive');
      }
    }
    for (const item of manifest.files) {
      const resolved = path.resolve(out, item.path);
      if (!resolved.startsWith(outResolved + path.sep)) fail('Unsafe evidence path');
      const data = fs.readFileSync(resolved);
      if (data.length !== item.bytes || sha(data) !== item.sha256) fail(`Changed evidence ${resolved}`);
    }
    console.log(`${group}: ${manifest.files.length} retained files verified`);
  }
}

const args = process.argv.slice(2);
if (args.includes('--check')) {
  check();
} else {
  if (args.length !== 1) fail('Usage: collect-native-notices.mjs CARGO_REGISTRY_SRC_ROOT | --check');
  const cache = path.resolve(args[0]);
  await collectRing(path.join(cache, 'ring-0.17.14'));
  await collectSdk(path.join(cache, 'webview2-com-sys-0.39.1'));
  check();
}
