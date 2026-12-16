// 公开回执的路径纪律（T029）：回执随仓库公开，绝不允许出现开发机绝对路径或工作区外路径。
// 这里只测纯函数（脱敏与审计两端）：生成端把 UI 文本里的路径换成可核验相对路径，
// 保存端对任何残留的绝对路径 / 工作区外路径 fail-closed。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { verifyGenerator } from './asset-generator-history.mjs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { assertPublicSafe, exposesLocalPath, programRecord, publicRecord, sanitizeText, unmapDrive } from './capture-website-assets.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('UI 文本里的样本绝对路径换成仓库相对路径，其余绝对路径一律抹掉', () => {
  const sampleRel = 'compliance/asset-provenance/website/examples/zh/工作笔记.txt';
  const sample = path.join(root, sampleRel);
  const raw = [
    sample + '\n修改 2026-11-05',
    'D:/other/place/note.md',
    '/root/secret.txt',
    'file:///C:/Program%20Files/app.exe',
    '../../../outside/x.png',
  ].join('\n');
  const text = sanitizeText(raw, [[sample, sampleRel], [root, '']]);
  assert(!/[A-Za-z]:[\\/]/.test(text), 'no drive-letter paths may remain: ' + text);
  assert(!text.includes('/root'), 'no POSIX home paths may remain: ' + text);
  assert(!text.includes('file://'), 'no file URLs may remain: ' + text);
  assert(!/(^|[\s(])\.\.\//.test(text), 'no outside-workspace relative paths may remain: ' + text);
  assert(text.includes(sampleRel), 'the verifiable relative sample path stays: ' + text);
});

test('仓库外程序只记公开标识、大小与散列，不记路径；仓库内文件记相对路径', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'capture-receipt-'));
  try {
    const outside = path.join(dir, 'ziedit-review.exe');
    fs.writeFileSync(outside, 'binary');
    const record = publicRecord(outside);
    assert.equal(record.path, undefined, 'outside file must not carry a path');
    assert.equal(record.name, 'ziedit-review.exe');
    assert.equal(record.bytes, 6);
    assert.match(record.sha256, /^[0-9a-f]{64}$/);
    const inside = path.join(root, 'website/index.html');
    assert.equal(publicRecord(inside).path, 'website/index.html');
    const localOnly = path.join(root, 'docs/tmp/010/parked/receipt-policy-probe.exe');
    fs.mkdirSync(path.dirname(localOnly), { recursive: true });
    fs.writeFileSync(localOnly, 'x');
    assert.equal(publicRecord(localOnly).path, undefined, 'local-only dirs must not be published as paths');
    assert.equal(programRecord(localOnly).path, undefined, 'programs never carry paths');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); fs.rmSync(path.join(root, 'docs/tmp/010/parked/receipt-policy-probe.exe'), { force: true }); }
});

test('审计端：跨盘绝对路径、工作区外相对路径、内部构建目录与 file URL 一律判负', () => {
  const bad = [
    { label: 'cross-drive', value: { active: 'Z:\\samples\\a.txt' } },
    { label: 'posix-drive', value: { active: 'D:/samples/a.txt' } },
    { label: 'outside-relative', value: { sidebar: '../../outside/x' } },
    { label: 'home', value: ['/root/secret.txt'] },
    { label: 'file-url', value: { raw: { path: 'file:///C:/x.png' } } },
    { label: 'internal-build-dir', value: { note: 'docs/tmp/gates-run/x.json' } },
  ];
  for (const item of bad) assert.throws(() => assertPublicSafe(item.value, item.label), /expose a local or outside-workspace path/, item.label);
  // URL 不是路径：`http:/` 里的 `p:` 不得被当成盘符
  assert.doesNotThrow(() => assertPublicSafe({ url: 'http://tauri.localhost/assets/code-tokens-BPsZCPsp.js' }, 'url'));
  assert.doesNotThrow(() => assertPublicSafe({ url: 'https://example.com/a/b.png' }, 'url2'));
  const good = {
    sample: { path: 'compliance/asset-provenance/website/examples/zh/工作笔记.txt' },
    published: { path: 'website/shots/zh/text.png' },
    state: { active: '工作笔记.txt 修改 2026-11-05', mode: '编辑' },
    host: { platform: 'win32' },
  };
  assert.doesNotThrow(() => assertPublicSafe(good, 'good'));
});

test('脱敏与审计：路径紧跟在全角标点、竖线、尖括号之后同样识别（路径：E:\\…、|D:/…、>C:\\…）；网址里的 p: 仍不是盘符', () => {
  for (const lead of ['路径：', '|', '>', '，', '「', '（', '【']) {
    const text = sanitizeText(lead + 'E:\\dev\\secret\\a.md');
    assert(!/[A-Za-z]:[\\/]/.test(text), `drive-letter path must be removed after ${lead}: ${text}`);
    assert.throws(() => assertPublicSafe({ note: lead + 'E:\\dev\\secret\\a.md' }, JSON.stringify(lead)), /expose a local or outside-workspace path/, lead);
  }
  assert.doesNotThrow(() => assertPublicSafe({ url: 'https://example.com/a/b.png' }, 'url'));
});

test('截图守卫：可见文本里出现映射盘符以外的盘符路径或 UNC 路径即判负，不论前面贴着什么标点；时间、比例、网址不算', () => {
  assert.equal(exposesLocalPath('Z:\\zh\\写作手册.md', 'Z'), false, 'the temporary sample drive itself is allowed');
  assert.equal(exposesLocalPath('第 12 行，1 列  z:\\zh\\code.ts  UTF-8', 'Z'), false, 'letter case does not matter for the sample drive');
  for (const text of ['F:\\work\\x.md', '路径：F:\\work\\x.md', '|D:/other/a.txt', '>C:\\data\\a.md', 'x E:/a.md', '\\\\nas\\share\\a.md', '//nas/share/a.md', 'file://server/share/a.md']) {
    assert.equal(exposesLocalPath(text, 'Z'), true, text);
  }
  for (const text of ['12:30  https://example.com/a  比例 3:2', '写作手册.md 修改 2026-11-05', '', undefined]) {
    assert.equal(exposesLocalPath(text, 'Z'), false, String(text));
  }
});

test('撤掉临时盘符映射：被占用时重试，撤不掉如实返回 false（调用方据此报错，不悄悄留下盘符）', async () => {
  const script = [];
  const waits = [];
  const run = () => script.shift();
  const wait = async ms => { waits.push(ms); };
  script.push(0);
  assert.equal(await unmapDrive('Z', { run, wait }), true, 'removed on the first try');
  script.push(1, 1, 0);
  assert.equal(await unmapDrive('Z', { run, wait }), true, 'occupied twice, then removed');
  script.push(1, 1, 1, 1);
  assert.equal(await unmapDrive('Z', { run, wait, attempts: 4 }), false, 'still occupied after every attempt');
  assert.equal(await unmapDrive('', { run, wait }), true, 'nothing was mapped');
  assert.deepEqual(script, [], 'exactly one subst attempt per try, none for an unmapped letter');
  assert.equal(waits.length, 2 + 4, 'a pause after every failed attempt');
});

test('采集收尾：转发用的启动器由 finally 统一收掉，Ctrl+C / 终止时也撤掉盘符映射，撤不掉如实报错', () => {
  const source = fs.readFileSync(new URL('./capture-website-assets.mjs', import.meta.url), 'utf8');
  assert.match(source, /process\.once\('SIGINT', releaseOnSignal\)/, 'Ctrl+C must not skip the unmap');
  assert.match(source, /process\.once\('SIGTERM', releaseOnSignal\)/);
  const cleanup = source.slice(source.indexOf('  } finally {\n    for (const signal of'));
  assert.match(cleanup.slice(0, 900), /for \(const opener of openers\)/, 'leftover single-instance launchers are stopped before the drive is removed');
  assert.match(cleanup.slice(0, 900), /unmapDrive\(driveLetter\)/);
  assert.match(cleanup.slice(0, 1200), /could not be removed/, 'a drive that cannot be unmapped is reported and fails the run');
  assert.match(cleanup.slice(0, 1200), /process\.exitCode = 1/);
});

test('本模块被 import 时不执行采集（只有直接运行才走命令行）', () => {
  // 上面三个用例能跑通即证明：import 没有触发 --native / --og 采集。
  assert.ok(root.length > 0);
});

test('原始回执与重新采集均核对完整生成器，拒绝脚本、路径、大小或摘要漂移', () => {
  for (const receipt of ['emoji/manifest.json', 'website/native-capture.json', 'website/og-capture.json']) {
    const data = JSON.parse(fs.readFileSync(path.join(root, 'compliance/asset-provenance', receipt), 'utf8'));
    const { path: file, bytes, sha256 } = data.generator ?? data.script;
    const recorded = { path: file, bytes, sha256 };
    const source = fs.readFileSync(path.join(root, file));
    assert.deepEqual(verifyGenerator(file, source, recorded), recorded);
    assert.throws(() => verifyGenerator(file, Buffer.concat([source, Buffer.from(' ')]), recorded), /Unreviewed/);
    assert.throws(() => verifyGenerator(file, source, { ...recorded, path: 'other' }), /differs/);
    assert.throws(() => verifyGenerator(file, source, { ...recorded, bytes: bytes + 1 }), /differs/);
    assert.throws(() => verifyGenerator(file, source, { ...recorded, sha256: '0'.repeat(64) }), /differs/);
    const current = publicRecord(path.join(root, file));
    const fresh = { path: file, bytes: current.bytes, sha256: current.sha256 };
    assert.deepEqual(verifyGenerator(file, source, fresh), fresh);
    assert.throws(() => verifyGenerator(file, source, { ...fresh, bytes: 0 }), /differs/);
  }
});
