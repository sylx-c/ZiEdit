import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { deflateRawSync } from 'node:zlib';
import {
  BUNDLE_TYPE_NSS, BUNDLE_TYPE_UNBUILT, NSIS_FIRST_HEADER_SIGNATURE, WEBVIEW2_DELIVERY_HOST, WEBVIEW2_X64_FWLINK,
  compareExecutable, findCacheCopies, installerLicenseVerdict, invokedDirectly, layoutVerdict, memberName, parseArchiveListing,
  runtimeMembers, verifyOfficialRuntimeSource,
} from './verify-installer-licenses.mjs';

// 合成的 NSIS 首头：DEADBEEF + "NullsoftInst" 落在 512 字节边界（flags 4 字节之后），偏移 28 处是首个数据块的 4 字节块长
function syntheticInstaller(blockSizeBytes, signatureAt = 4) {
  const bytes = Buffer.alloc(1024);
  NSIS_FIRST_HEADER_SIGNATURE.copy(bytes, signatureAt);
  Buffer.from(blockSizeBytes).copy(bytes, signatureAt + 24);
  return bytes;
}

test('verify-installer-licenses: layoutVerdict accepts the reviewed non-solid layout and rejects solid streams, misplaced or missing signatures', () => {
  const ok = layoutVerdict(syntheticInstaller([0x00, 0x10, 0x00, 0x80]));
  assert.equal(ok.firstHeader, 4);
  assert.deepEqual([...ok.stream], [0x00, 0x10, 0x00, 0x80]);
  // 块长最高位未置位：7-Zip 会按 solid 之外的形态误读，拒绝
  assert.throws(() => layoutVerdict(syntheticInstaller([0x00, 0x10, 0x00, 0x7f])), /not the reviewed non-solid layout/);
  // 签名不在 512 边界（挪 1 字节）与根本没有签名：都找不到首头
  assert.throws(() => layoutVerdict(syntheticInstaller([0x00, 0x10, 0x00, 0x80], 5)), /not the reviewed non-solid layout/);
  assert.throws(() => layoutVerdict(Buffer.alloc(1024)), /not the reviewed non-solid layout/);
  // 下一个 512 边界上的签名同样算（PE 头之类的填充把首头推后）
  assert.equal(layoutVerdict(syntheticInstaller([0x00, 0x10, 0x00, 0x80], 4 + 512)).firstHeader, 4 + 512);
});

test('verify-installer-licenses: the packaged executable may differ from build output only at the single UNK-to-NSS bundle-type marker', () => {
  const head = Buffer.from('prefix '), tail = Buffer.from(' suffix');
  const built = Buffer.concat([head, BUNDLE_TYPE_UNBUILT, tail]);
  assert.deepEqual(compareExecutable(built, Buffer.from(built)), { verdict: 'identical', markerOffset: null });
  const packaged = Buffer.concat([head, BUNDLE_TYPE_NSS, tail]);
  assert.deepEqual(compareExecutable(built, packaged), { verdict: 'bundle-type-marker', markerOffset: head.length });
  // 反方向（NSS→UNK）不是被容忍的那一处
  assert.equal(compareExecutable(packaged, built).verdict, 'different', 'only UNK-to-NSS is accepted');
  // 标记之外的任何字节差异
  assert.equal(compareExecutable(built, Buffer.concat([Buffer.from('PREFIX '), BUNDLE_TYPE_NSS, tail])).verdict, 'different', 'a changed byte outside the marker');
  assert.equal(compareExecutable(built, Buffer.concat([head, Buffer.from('X'), BUNDLE_TYPE_NSS.subarray(1), tail])).verdict, 'different', 'the marker itself must stay intact');
  // 两处候选标记：无法定位唯一被容忍的位置，什么都不容忍
  const twice = Buffer.concat([head, Buffer.from('__TAURI_BUNDLE_TYPE_VAR_UNK mid __TAURI_BUNDLE_TYPE_VAR_UNK'), tail]);
  const twicePatched = Buffer.concat([head, Buffer.from('__TAURI_BUNDLE_TYPE_VAR_NSS mid __TAURI_BUNDLE_TYPE_VAR_NSS'), tail]);
  assert.deepEqual(compareExecutable(twice, twicePatched), { verdict: 'different', markerOffset: null });
});

test('verify-installer-licenses: 7-Zip listing parses members, rejects unreviewed compressors and unsafe paths, and tells the embedded runtime member from the rest', () => {
  // 7-Zip 26 对非 solid deflate 成员只给 Packed Size、Size 留空：仍要认作成员
  const block = (p, size, packed) => `Path = ${p}\nSize = ${size}\nPacked Size = ${packed}\n`;
  const listing = ['Type = Nsis', 'Method = Deflate', 'Solid = -', '', block('ziedit.exe', '', 13412286), '', block('$TEMP\\MicrosoftEdgeWebView2RuntimeInstaller.exe', '', 295349279), '', block('$PLUGINSDIR\\nsis_tauri_utils.dll', 19501, 7091), '', 'Path = $PLUGINSDIR\nSize = \n'].join('\n');
  const entries = parseArchiveListing(listing);
  assert.deepEqual(entries.map(e => [e.path, e.size]), [['ziedit.exe', -1], ['$TEMP\\MicrosoftEdgeWebView2RuntimeInstaller.exe', -1], ['$PLUGINSDIR\\nsis_tauri_utils.dll', 19501]], 'a block without Packed Size is not a member');
  assert.deepEqual(runtimeMembers(entries).map(e => memberName(e.path)), ['MicrosoftEdgeWebView2RuntimeInstaller.exe']);
  assert.equal(memberName('x/y/MicrosoftEdgeWebView2RuntimeInstallerX64.exe'), 'MicrosoftEdgeWebView2RuntimeInstallerX64.exe');
  assert.throws(() => parseArchiveListing(listing.replace('Solid = -', 'Solid = +')), /unreviewed format\/compressor/);
  assert.throws(() => parseArchiveListing(listing.replace('Method = Deflate', 'Method = LZMA')), /unreviewed format\/compressor/);
  assert.throws(() => parseArchiveListing(listing + '\n' + block('..\\escape.dll', 1, 1)), /Unsafe installer member/);
});

test('verify-installer-licenses: the license page is read back from the NSIS header block (UTF-16LE RTF) and every clause marker must be found; a missing marker fails', () => {
  // 合成安装器：首头（签名落在 512 边界）+ 头块（raw deflate 的 UTF-16LE 许可页）+ 一个 UTF-8 的随包许可文本块
  const head = Buffer.alloc(55812 + 24);
  NSIS_FIRST_HEADER_SIGNATURE.copy(head, 55812);
  const blockOf = data => { const b = Buffer.alloc(4 + data.length); b.writeUInt32LE((data.length | 0x80000000) >>> 0, 0); data.copy(b, 4); return b; };
  const headerBlock = deflateRawSync(Buffer.from('MIT License / ZiEdit itself is licensed under the MIT License reproduced above. / MICROSOFT EDGE WEBVIEW2 RUNTIME / Required SmartScreen notice', 'utf16le'));
  const fileBlock = deflateRawSync(Buffer.from('See thirdpartysource.microsoft.com for the open-source components.\n', 'utf8'));
  const full = Buffer.concat([head, blockOf(headerBlock), blockOf(fileBlock)]);
  const ok = installerLicenseVerdict(full, ['MIT License', 'Required SmartScreen notice', 'thirdpartysource.microsoft.com']);
  assert.deepEqual(ok.missing, []);
  assert.equal(ok.foundIn['MIT License'].startsWith('NSIS header block'), true);
  assert.equal(ok.foundIn['thirdpartysource.microsoft.com'], 'data block 1');
  assert.equal(ok.blocks, 2);
  assert.deepEqual(installerLicenseVerdict(full, ['MIT License', 'NOT IN THE INSTALLER']).missing, ['NOT IN THE INSTALLER']);
});

test('verify-installer-licenses: the Tauri cache must hold the runtime byte-for-byte (size first, then content), reported relative to the cache root', () => {
  const cacheRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ziedit-wv2-cache-'));
  try {
    const runtime = Buffer.from('runtime bytes');
    const guid = path.join(cacheRoot, 'x64', '43207df9-e138-4c66-b6d4-73b5f82d6702');
    fs.mkdirSync(guid, { recursive: true });
    fs.writeFileSync(path.join(guid, 'MicrosoftEdgeWebView2RuntimeInstallerX64.exe'), runtime);
    assert.deepEqual(findCacheCopies(cacheRoot, runtime), ['x64/43207df9-e138-4c66-b6d4-73b5f82d6702/MicrosoftEdgeWebView2RuntimeInstallerX64.exe']);
    // 同尺寸但内容不同：不算；缺目录：零份
    fs.writeFileSync(path.join(guid, 'other.exe'), 'runtime bytex');
    assert.equal(findCacheCopies(cacheRoot, runtime).length, 1);
    assert.deepEqual(findCacheCopies(path.join(cacheRoot, 'missing'), runtime), []);
  } finally { fs.rmSync(cacheRoot, { recursive: true, force: true }); }
});

// 假 fetch：按 fwlink 返回 HEAD / GET 两次回包（可分别指定最终 URL 与状态），正文是一条字节流
function fakeSource({ headUrl, getUrl, body = Buffer.from('official runtime'), status = 200, seen = [] }) {
  const official = `https://${WEBVIEW2_DELIVERY_HOST}/filestreamingservice/files/x/MicrosoftEdgeWebView2RuntimeInstallerX64.exe`;
  return async (url, init) => {
    seen.push([url, init?.method ?? 'GET']);
    if (init?.method === 'HEAD') return { status, url: headUrl ?? official };
    const stream = new ReadableStream({ start(controller) { controller.enqueue(body); controller.close(); } });
    return { status, url: getUrl ?? official, body: stream };
  };
}

test('verify-installer-licenses: the official source check requires HEAD and GET to land on the Microsoft delivery CDN, the download to match, and always removes the temporary copy', async () => {
  const tempFile = path.join(os.tmpdir(), `ziedit-wv2-download-${process.pid}.tmp`);
  const body = Buffer.from('official runtime bytes');
  const expected = crypto.createHash('sha256').update(body).digest('hex');
  const seen = [];
  const ok = await verifyOfficialRuntimeSource(expected, tempFile, { fetchImpl: fakeSource({ body, seen }) });
  assert.deepEqual([ok.sourceUrl, ok.finalHost, ok.bytes, ok.sha256], [WEBVIEW2_X64_FWLINK, WEBVIEW2_DELIVERY_HOST, body.length, expected]);
  // 先 HEAD、后 GET，两次都从同一个官方 fwlink 出发
  assert.deepEqual(seen, [[WEBVIEW2_X64_FWLINK, 'HEAD'], [WEBVIEW2_X64_FWLINK, 'GET']]);
  assert.equal(fs.existsSync(tempFile), false, 'the temporary download is removed on success');
  for (const [label, options, pattern] of [
    ['HEAD lands elsewhere', { headUrl: 'https://evil.example/MicrosoftEdgeWebView2RuntimeInstallerX64.exe' }, /HEAD probe .*evil\.example/],
    ['GET lands elsewhere', { getUrl: 'http://msedge.sf.dl.delivery.mp.microsoft.com/file.exe' }, /GET download .*http:/],
    ['HEAD and GET disagree', { headUrl: `https://${WEBVIEW2_DELIVERY_HOST}/filestreamingservice/files/other/MicrosoftEdgeWebView2RuntimeInstallerX64.exe` }, /different files/],
    ['download differs', { body: Buffer.from('tampered runtime') }, /has SHA-256 .*expected/],
  ]) {
    const failing = verifyOfficialRuntimeSource(expected, tempFile, { fetchImpl: fakeSource({ body, ...options }) });
    await assert.rejects(failing, pattern, label);
    assert.equal(fs.existsSync(tempFile), false, `${label}: the temporary download is removed on failure too`);
  }
});

test('verify-installer-licenses: importing the module does not execute the CLI (no Usage throw, no side effects)', () => {
  assert.equal(typeof invokedDirectly, 'function');
});

test('verify-installer-licenses: the direct-run guard recognises this module through path detours and (Windows) letter case — a missed match would exit 0 without verifying anything', () => {
  const self = fileURLToPath(import.meta.url).replace(/verify-installer-licenses\.test\.mjs$/, 'verify-installer-licenses.mjs');
  const moduleUrl = pathToFileURL(self).href;
  // 入口就是本模块：经 `..` 绕行的写法也算（比较的是真实路径）
  const detour = path.join(path.dirname(self), '..', path.basename(path.dirname(self)), path.basename(self));
  assert.equal(invokedDirectly(self, moduleUrl, process.platform), true);
  assert.equal(invokedDirectly(detour, moduleUrl, process.platform), true, 'a path detour must still count as a direct run');
  // 不是本模块（被别的脚本 import）、没有入口、入口不存在：都不算
  assert.equal(invokedDirectly(fileURLToPath(import.meta.url), moduleUrl, process.platform), false);
  assert.equal(invokedDirectly(undefined, moduleUrl, process.platform), false);
  assert.equal(invokedDirectly(path.join(os.tmpdir(), 'no-such-entry.mjs'), moduleUrl, process.platform), false);
  // Windows 不分大小写：盘符或目录大小写不同也是同一个入口（只在不分大小写的文件系统上演示）
  const flipped = self.toUpperCase() === self ? self.toLowerCase() : self.toUpperCase();
  if (fs.existsSync(flipped)) assert.equal(invokedDirectly(flipped, moduleUrl, 'win32'), true, 'letter case must not hide a direct run');
  // 脚本入口处用的是这项判定，不再手写路径相等
  const source = fs.readFileSync(self, 'utf8');
  assert.match(source, /if\(invokedDirectly\(process\.argv\[1\], import\.meta\.url\)\)main\(\);/);
  assert.doesNotMatch(source, /path\.resolve\(process\.argv\[1\]\)===fileURLToPath/);
});

test('verify-installer-licenses: script source contains no hard-coded personal install directory', () => {
  const source = fs.readFileSync(new URL('./verify-installer-licenses.mjs', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /Program Files(?:\\\\|\\)ZiEdit/, 'no "…\\Program Files\\ZiEdit" default may remain');
  assert.doesNotMatch(source, /['"`][A-Za-z]:(?:\\\\|\\)/, 'no absolute drive-letter path literal may remain');
});
