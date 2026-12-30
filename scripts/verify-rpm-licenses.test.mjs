import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  parseRpmListing,
  resolveLinkTarget,
  unsafeRpmMembers,
  compareRpmExecutable,
  verifyRpmDirectory,
} from './verify-rpm-licenses.mjs';

function makeFixtureRepo(root) {
  fs.mkdirSync(path.join(root, 'src/markdown-view'), { recursive: true });
  fs.mkdirSync(path.join(root, 'public/font-licenses'), { recursive: true });
  fs.mkdirSync(path.join(root, 'public/third-party-licenses'), { recursive: true });
  fs.mkdirSync(path.join(root, 'src-tauri/icons'), { recursive: true });
  fs.writeFileSync(path.join(root, 'LICENSE'), 'MIT License\n');
  fs.writeFileSync(path.join(root, 'THIRD-PARTY-NOTICES.md'), '# Notices\n');
  fs.writeFileSync(path.join(root, 'src/markdown-view/unicode-emojis.NOTICE.md'), 'Unicode Notice\n');
  fs.writeFileSync(path.join(root, 'public/font-licenses/OFL.txt'), 'SIL OFL 1.1\n');
  fs.writeFileSync(path.join(root, 'public/third-party-licenses/SOURCE-OFFERS.txt'), 'https://example.invalid/compliance\n');
  fs.writeFileSync(path.join(root, 'src-tauri/icons/128x128.png'), Buffer.from([137, 80, 78, 71, 1, 2, 3, 4]));
}

function makeExtractedRpm(extractRoot, repoRoot, builtBinary, { omitSourceOffers = false, extraUnexpected = false, tamperBinary = false } = {}) {
  const libDir = path.join(extractRoot, 'usr/lib/ZiEdit');
  fs.mkdirSync(path.join(libDir, 'font-licenses'), { recursive: true });
  fs.mkdirSync(path.join(libDir, 'third-party-licenses'), { recursive: true });
  fs.mkdirSync(path.join(extractRoot, 'usr/bin'), { recursive: true });
  fs.mkdirSync(path.join(extractRoot, 'usr/share/applications'), { recursive: true });
  fs.mkdirSync(path.join(extractRoot, 'usr/share/icons/hicolor/128x128/apps'), { recursive: true });

  fs.copyFileSync(path.join(repoRoot, 'LICENSE'), path.join(libDir, 'LICENSE'));
  fs.copyFileSync(path.join(repoRoot, 'THIRD-PARTY-NOTICES.md'), path.join(libDir, 'THIRD-PARTY-NOTICES.md'));
  fs.copyFileSync(path.join(repoRoot, 'src/markdown-view/unicode-emojis.NOTICE.md'), path.join(libDir, 'unicode-emojis.NOTICE.md'));
  fs.copyFileSync(path.join(repoRoot, 'public/font-licenses/OFL.txt'), path.join(libDir, 'font-licenses/OFL.txt'));
  if (!omitSourceOffers) {
    fs.copyFileSync(path.join(repoRoot, 'public/third-party-licenses/SOURCE-OFFERS.txt'), path.join(libDir, 'third-party-licenses/SOURCE-OFFERS.txt'));
  }
  const built = fs.readFileSync(builtBinary);
  const packaged = Buffer.from(built);
  const idx = packaged.indexOf(Buffer.from('__TAURI_BUNDLE_TYPE_VAR_UNK'));
  if (idx >= 0) Buffer.from('__TAURI_BUNDLE_TYPE_VAR_RPM').copy(packaged, idx);
  if (tamperBinary) packaged[0] ^= 0xff;
  fs.writeFileSync(path.join(extractRoot, 'usr/bin/ziedit'), packaged);
  fs.writeFileSync(path.join(extractRoot, 'usr/share/applications/ZiEdit.desktop'), '[Desktop Entry]\nName=ZiEdit\n');
  fs.copyFileSync(path.join(repoRoot, 'src-tauri/icons/128x128.png'), path.join(extractRoot, 'usr/share/icons/hicolor/128x128/apps/ziedit.png'));
  if (extraUnexpected) {
    fs.writeFileSync(path.join(extractRoot, 'usr/share/surprise.txt'), 'unreviewed');
  }
}

test('verify-rpm-licenses: importing the module stays side-effect free', () => {
  assert.equal(typeof parseRpmListing, 'function');
  assert.equal(typeof unsafeRpmMembers, 'function');
  assert.equal(typeof compareRpmExecutable, 'function');
  assert.equal(typeof verifyRpmDirectory, 'function');
});

test('verify-rpm-licenses: parses cpio/rpm verbose listings including symlinks and hardlinks', () => {
  const members = parseRpmListing([
    'drwxr-xr-x   2 root     root            0 Jan 01  2026 ./usr/bin',
    '-rwxr-xr-x   1 root     root        12345 Jan 01  2026 ./usr/bin/ziedit',
    'lrwxrwxrwx   1 root     root           20 Jan 01  2026 ./usr/bin/link -> ../lib/ZiEdit/ziedit',
    '-rwxr-xr-x   2 root     root          100 Jan 01  2026 ./usr/lib/ZiEdit/copy link to ./usr/lib/ZiEdit/LICENSE',
  ].join('\n'));
  assert.deepEqual(members.map(m => [m.type, m.path, m.linkTarget]), [
    ['d', './usr/bin', null],
    ['-', './usr/bin/ziedit', null],
    ['l', './usr/bin/link', '../lib/ZiEdit/ziedit'],
    ['h', './usr/lib/ZiEdit/copy', './usr/lib/ZiEdit/LICENSE'],
  ]);
  assert.throws(() => parseRpmListing('not a cpio listing'), /Unrecognized rpm\/cpio listing line/);
});

test('verify-rpm-licenses: rejects path traversal, special members, hardlinks, and escaping symlinks', () => {
  const member = (type, p, linkTarget = null) => ({ type, path: p, linkTarget, size: 0 });
  const safe = [
    member('d', './usr/bin'),
    member('-', './usr/bin/ziedit'),
    member('-', '/usr/lib/ZiEdit/LICENSE'),
    member('l', './usr/bin/link', '../lib/ZiEdit/ziedit'),
  ];
  assert.deepEqual(unsafeRpmMembers(safe), []);
  const unsafe = [
    member('-', './usr/../etc/passwd'),
    member('-', '../../outside'),
    member('-', '.\\..\\outside'),
    member('d', '/'),
    member('l', './usr/bin/escape', '../../../etc/passwd'),
    member('l', './usr/bin/abs', '/etc/passwd'),
    member('h', './usr/lib/copy', './usr/lib/LICENSE'),
    member('p', './usr/share/pipe'),
  ];
  assert.deepEqual(unsafeRpmMembers(unsafe).map(m => m.path), unsafe.map(m => m.path));
  assert.equal(resolveLinkTarget('usr/bin', '../lib/ZiEdit/ziedit'), 'usr/lib/ZiEdit/ziedit');
  assert.equal(resolveLinkTarget('usr', '../../etc'), null);
});

test('verify-rpm-licenses: executable binding accepts identical or UNK->RPM marker only', () => {
  const head = Buffer.from('elf-hdr '), tail = Buffer.from(' tail');
  const built = Buffer.concat([head, Buffer.from('__TAURI_BUNDLE_TYPE_VAR_UNK'), tail]);
  assert.deepEqual(compareRpmExecutable(built, Buffer.from(built)), { verdict: 'identical', markerOffset: null });
  assert.deepEqual(
    compareRpmExecutable(built, Buffer.concat([head, Buffer.from('__TAURI_BUNDLE_TYPE_VAR_RPM'), tail])),
    { verdict: 'bundle-type-marker', markerOffset: head.length },
  );
  assert.equal(
    compareRpmExecutable(built, Buffer.concat([head, Buffer.from('__TAURI_BUNDLE_TYPE_VAR_DEB'), tail])).verdict,
    'different',
  );
});

test('verify-rpm-licenses: end-to-end directory verification passes and blocks missing SOURCE-OFFERS.txt, binary mismatch, or unexpected payload', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ziedit-rpm-test-'));
  try {
    const repo = path.join(tmp, 'repo');
    const builtBin = path.join(tmp, 'ziedit');
    fs.writeFileSync(builtBin, Buffer.from('elf-head __TAURI_BUNDLE_TYPE_VAR_UNK elf-tail'));
    makeFixtureRepo(repo);

    const extOk = path.join(tmp, 'ext-ok');
    makeExtractedRpm(extOk, repo, builtBin);
    const report = verifyRpmDirectory({ extractRoot: extOk, builtBinary: builtBin, repoRoot: repo });
    assert.equal(report.status, 'passed');
    assert.equal(report.exeComparison.verdict, 'bundle-type-marker');
    assert.equal(report.comparedFiles, 5);
    assert.equal(report.sourceOffer, 'third-party-licenses/SOURCE-OFFERS.txt');

    const extMissing = path.join(tmp, 'ext-missing');
    makeExtractedRpm(extMissing, repo, builtBin, { omitSourceOffers: true });
    assert.throws(() => verifyRpmDirectory({ extractRoot: extMissing, builtBinary: builtBin, repoRoot: repo }), /missing\/changed/);

    const extTamperBin = path.join(tmp, 'ext-tamper-bin');
    makeExtractedRpm(extTamperBin, repo, builtBin, { tamperBinary: true });
    assert.throws(() => verifyRpmDirectory({ extractRoot: extTamperBin, builtBinary: builtBin, repoRoot: repo }), /UNK-to-RPM/);

    const extExtra = path.join(tmp, 'ext-extra');
    makeExtractedRpm(extExtra, repo, builtBin, { extraUnexpected: true });
    assert.throws(() => verifyRpmDirectory({ extractRoot: extExtra, builtBinary: builtBin, repoRoot: repo }), /Unexpected RPM package payload/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
