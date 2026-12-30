import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { REVIEWED_NSIS_CUSTOM_BLOCKS, verifyDerivedNsisTemplate } from './verify-native-license-inputs.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const upstream = fs.readFileSync(path.join(root, 'compliance/third-party-sources/windows-installer/tauri-cli-2.12.2-installer.nsi.txt'), 'utf8');
const derived = fs.readFileSync(path.join(root, 'src-tauri/windows/installer.nsi'), 'utf8');

test('verify-native-license-inputs: current installer.nsi passes strict bounded-diff validation against pinned Tauri 2.12.2 upstream', () => {
  const result = verifyDerivedNsisTemplate(upstream, derived, 'src-tauri/windows/installer.nsi');
  assert.deepEqual(result.reviewedBlocks, Object.keys(REVIEWED_NSIS_CUSTOM_BLOCKS));
});

test('verify-native-license-inputs: pins every reviewed block by SHA-256 and rejects process launch, registry and delete instructions', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(root, 'compliance/third-party-sources/windows-installer/manifest.json'), 'utf8'));
  const pins = manifest.installerTemplate.customBlocks;
  assert.deepEqual(Object.keys(pins).sort(), Object.keys(REVIEWED_NSIS_CUSTOM_BLOCKS).sort());
  // 当前模板与合规清单里的逐块散列完全一致
  verifyDerivedNsisTemplate(upstream, derived, 'src-tauri/windows/installer.nsi', pins);
  // 结构合法但内容被改的块：没有散列钉时会放行，有钉必须拒绝
  const edited = derived.replace('StrCpy $AssocImages 0\n', 'StrCpy $AssocImages 0\nStrCpy $AssocImages 1\n');
  verifyDerivedNsisTemplate(upstream, edited, 'x');
  assert.throws(() => verifyDerivedNsisTemplate(upstream, edited, 'x', pins), /differs from the content pinned in the compliance manifest/);
  // 进程启动、文件部署、注册表与删除指令：即便没有散列钉也一律拒绝
  for (const line of ['ExecWait "cmd.exe /c echo pwned"', 'WriteRegStr HKLM "Software\\X" "" "1"', 'Delete "$INSTDIR\\x"', 'File "evil.exe"']) {
    assert.throws(
      () => verifyDerivedNsisTemplate(upstream, derived.replace('StrCpy $AssocImages 0\n', `StrCpy $AssocImages 0\n${line}\n`)),
      /must not introduce process launch, file deployment, registry or delete instructions/,
      line,
    );
  }
});

test('verify-native-license-inputs: rejects restoring /SOLID, unreviewed drift outside blocks, unreviewed block IDs, and unsafe directives/URLs inside blocks', () => {
  // 1) Restoring /SOLID is rejected
  assert.throws(
    () => verifyDerivedNsisTemplate(upstream, derived.replace('  SetCompressor "{{compression}}"\n', '  SetCompressor /SOLID "{{compression}}"\n')),
    /non-solid SetCompressor/,
  );

  // 2) Arbitrary drift outside reviewed blocks is rejected
  const copyrightVar = `$${'{COPYRIGHT}'}`;
  assert.throws(
    () => verifyDerivedNsisTemplate(upstream, derived.replace(`BrandingText "${copyrightVar}"`, 'BrandingText "Tampered"')),
    /differs from the pinned upstream NSIS template/,
  );

  // 3) Unreviewed customization block ID is rejected
  assert.throws(
    () => verifyDerivedNsisTemplate(upstream, derived.replace('Var OldMainBinaryName\n', 'Var OldMainBinaryName\n; ZIEDIT-CUSTOM-BEGIN sneaky\nNop\n; ZIEDIT-CUSTOM-END sneaky\n')),
    /unreviewed customization block sneaky/,
  );

  // 4) Unreviewed !include or third-party plugin inside a reviewed block is rejected
  assert.throws(
    () => verifyDerivedNsisTemplate(upstream, derived.replace('StrCpy $AssocImages 0\n', 'StrCpy $AssocImages 0\n!include "evil.nsh"\n')),
    /unreviewed !include/,
  );
  assert.throws(
    () => verifyDerivedNsisTemplate(upstream, derived.replace('StrCpy $AssocImages 0\n', 'StrCpy $AssocImages 0\nEvilPlugin::Run\n')),
    /unreviewed NSIS plugin EvilPlugin/,
  );

  // 5) Unreviewed URL inside a custom block is rejected
  assert.throws(
    () => verifyDerivedNsisTemplate(upstream, derived.replace('https://developer.microsoft.com/microsoft-edge/webview2/', 'https://evil.example/webview2')),
    /unreviewed URL/,
  );

  // 6) Removing silent guard around offline WebView2 MessageBox is rejected
  const silentGuard = `$${'{IfNot}'} $${'{Silent}'}`;
  const alwaysIf = `$${'{If}'} 1 = 1`;
  assert.throws(
    () => verifyDerivedNsisTemplate(upstream, derived.replace(silentGuard, alwaysIf)),
    /guard the offline WebView2 MessageBox against silent installs/,
  );
});
