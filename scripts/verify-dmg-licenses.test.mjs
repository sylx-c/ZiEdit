import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  parseHdiutilAttachPlist,
  validateDmgAppStructure,
  compareMacExecutable,
  verifyDmgDirectory,
} from './verify-dmg-licenses.mjs';

function makeFixtureRepo(root) {
  fs.mkdirSync(path.join(root, 'src/markdown-view'), { recursive: true });
  fs.mkdirSync(path.join(root, 'public/font-licenses'), { recursive: true });
  fs.mkdirSync(path.join(root, 'public/third-party-licenses'), { recursive: true });
  fs.writeFileSync(path.join(root, 'LICENSE'), 'MIT License\n');
  fs.writeFileSync(path.join(root, 'THIRD-PARTY-NOTICES.md'), '# Notices\n');
  fs.writeFileSync(path.join(root, 'src/markdown-view/unicode-emojis.NOTICE.md'), 'Unicode Notice\n');
  fs.writeFileSync(path.join(root, 'public/font-licenses/OFL.txt'), 'SIL OFL 1.1\n');
  fs.writeFileSync(path.join(root, 'public/third-party-licenses/SOURCE-OFFERS.txt'), 'https://example.invalid/compliance\n');
}

function makeMountedDmg(mountRoot, repoRoot, builtBinary, { omitSourceOffers = false, tamperLicense = false, patchMarker = 'APP' } = {}) {
  const res = path.join(mountRoot, 'ZiEdit.app/Contents/Resources');
  const macos = path.join(mountRoot, 'ZiEdit.app/Contents/MacOS');
  fs.mkdirSync(path.join(res, 'font-licenses'), { recursive: true });
  fs.mkdirSync(path.join(res, 'third-party-licenses'), { recursive: true });
  fs.mkdirSync(macos, { recursive: true });
  fs.writeFileSync(path.join(mountRoot, 'ZiEdit.app/Contents/Info.plist'), '<plist><dict><key>CFBundleExecutable</key><string>ziedit</string></dict></plist>');
  fs.writeFileSync(path.join(res, 'LICENSE'), tamperLicense ? 'MODIFIED\n' : fs.readFileSync(path.join(repoRoot, 'LICENSE')));
  fs.copyFileSync(path.join(repoRoot, 'THIRD-PARTY-NOTICES.md'), path.join(res, 'THIRD-PARTY-NOTICES.md'));
  fs.copyFileSync(path.join(repoRoot, 'src/markdown-view/unicode-emojis.NOTICE.md'), path.join(res, 'unicode-emojis.NOTICE.md'));
  fs.copyFileSync(path.join(repoRoot, 'public/font-licenses/OFL.txt'), path.join(res, 'font-licenses/OFL.txt'));
  if (!omitSourceOffers) {
    fs.copyFileSync(path.join(repoRoot, 'public/third-party-licenses/SOURCE-OFFERS.txt'), path.join(res, 'third-party-licenses/SOURCE-OFFERS.txt'));
  }
  const built = fs.readFileSync(builtBinary);
  const patched = Buffer.from(built);
  if (patchMarker) {
    const idx = patched.indexOf(Buffer.from('__TAURI_BUNDLE_TYPE_VAR_UNK'));
    if (idx >= 0) Buffer.from(`__TAURI_BUNDLE_TYPE_VAR_${patchMarker}`).copy(patched, idx);
  }
  fs.writeFileSync(path.join(macos, 'ziedit'), patched);
}

test('verify-dmg-licenses: importing the module stays side-effect free', () => {
  assert.equal(typeof parseHdiutilAttachPlist, 'function');
  assert.equal(typeof validateDmgAppStructure, 'function');
  assert.equal(typeof compareMacExecutable, 'function');
  assert.equal(typeof verifyDmgDirectory, 'function');
});

test('verify-dmg-licenses: parses hdiutil attach plist mount points and rejects invalid XML', () => {
  const plist = `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict><key>system-entities</key><array>
  <dict><key>dev-entry</key><string>/dev/disk4s1</string><key>mount-point</key><string>/Volumes/ZiEdit 1.0.4</string></dict>
</array></dict></plist>`;
  assert.deepEqual(parseHdiutilAttachPlist(plist), ['/Volumes/ZiEdit 1.0.4']);
  assert.throws(() => parseHdiutilAttachPlist('<plist><dict/></plist>'), /no mount-point found/);
});

test('verify-dmg-licenses: validates .app bundle structure and blocks missing licenses or path traversal', () => {
  const valid = [
    'ZiEdit.app/Contents/Info.plist',
    'ZiEdit.app/Contents/MacOS/ziedit',
    'ZiEdit.app/Contents/Resources/LICENSE',
    'ZiEdit.app/Contents/Resources/THIRD-PARTY-NOTICES.md',
    'ZiEdit.app/Contents/Resources/unicode-emojis.NOTICE.md',
    'ZiEdit.app/Contents/Resources/font-licenses/OFL.txt',
    'ZiEdit.app/Contents/Resources/third-party-licenses/SOURCE-OFFERS.txt',
  ];
  assert.equal(validateDmgAppStructure(valid).ok, true);

  const missingOffers = valid.filter(p => !p.endsWith('SOURCE-OFFERS.txt'));
  const resOffers = validateDmgAppStructure(missingOffers);
  assert.equal(resOffers.ok, false);
  assert.ok(resOffers.problems.some(p => p.includes('SOURCE-OFFERS.txt')));

  const traversal = [...valid, 'ZiEdit.app/Contents/../../etc/passwd', '/etc/hosts'];
  const resTraversal = validateDmgAppStructure(traversal);
  assert.equal(resTraversal.ok, false);
  assert.ok(resTraversal.problems.some(p => p.includes('unsafe member path')));
});

test('verify-dmg-licenses: executable binding accepts identical or UNK->APP/DMG marker only', () => {
  const head = Buffer.from('macho-hdr '), tail = Buffer.from(' tail');
  const built = Buffer.concat([head, Buffer.from('__TAURI_BUNDLE_TYPE_VAR_UNK'), tail]);
  assert.deepEqual(compareMacExecutable(built, Buffer.from(built)), { verdict: 'identical', markerOffset: null });
  assert.deepEqual(
    compareMacExecutable(built, Buffer.concat([head, Buffer.from('__TAURI_BUNDLE_TYPE_VAR_APP'), tail])),
    { verdict: 'bundle-type-marker', markerOffset: head.length },
  );
  assert.deepEqual(
    compareMacExecutable(built, Buffer.concat([head, Buffer.from('__TAURI_BUNDLE_TYPE_VAR_DMG'), tail])),
    { verdict: 'bundle-type-marker', markerOffset: head.length },
  );
  assert.equal(
    compareMacExecutable(built, Buffer.concat([Buffer.from('TAMPERED! '), Buffer.from('__TAURI_BUNDLE_TYPE_VAR_APP'), tail])).verdict,
    'different',
  );
});

test('verify-dmg-licenses: end-to-end directory verification passes when complete and blocks missing SOURCE-OFFERS.txt or tampered LICENSE', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ziedit-dmg-test-'));
  try {
    const repo = path.join(tmp, 'repo');
    const builtBin = path.join(tmp, 'ziedit');
    fs.writeFileSync(builtBin, Buffer.from('bin-head __TAURI_BUNDLE_TYPE_VAR_UNK bin-tail'));
    makeFixtureRepo(repo);

    const mountOk = path.join(tmp, 'mnt-ok');
    makeMountedDmg(mountOk, repo, builtBin, { patchMarker: 'APP' });
    const report = verifyDmgDirectory({ mountRoot: mountOk, builtBinary: builtBin, repoRoot: repo });
    assert.equal(report.status, 'passed');
    assert.equal(report.exeComparison.verdict, 'bundle-type-marker');
    assert.equal(report.comparedFiles, 5);
    assert.equal(report.sourceOffer, 'third-party-licenses/SOURCE-OFFERS.txt');

    const mountMissing = path.join(tmp, 'mnt-missing');
    makeMountedDmg(mountMissing, repo, builtBin, { omitSourceOffers: true });
    assert.throws(() => verifyDmgDirectory({ mountRoot: mountMissing, builtBinary: builtBin, repoRoot: repo }), /SOURCE-OFFERS\.txt/);

    const mountTampered = path.join(tmp, 'mnt-tampered');
    makeMountedDmg(mountTampered, repo, builtBin, { tamperLicense: true });
    assert.throws(() => verifyDmgDirectory({ mountRoot: mountTampered, builtBinary: builtBin, repoRoot: repo }), /differs from audited source/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
