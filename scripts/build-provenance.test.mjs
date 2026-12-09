import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { sourceSnapshot, sameProductSource, verificationMatches, assertInside, isProductPath } from './build-provenance.mjs';

test('产品源码指纹的范围：src、src-tauri（不含 target）、public、进包的合规材料与根文件算产品；测试、文档、脚本、官网截图与采集记录不算；Windows 分隔符同样识别', () => {
  for (const file of ['src/a.ts', 'src-tauri/src/lib.rs', 'src-tauri/tauri.conf.json', 'src-tauri/Cargo.toml', 'public/renderers/mathjax/startup.js',
    'public/fonts/x.woff2', 'public/third-party-licenses/NOTICE.txt', 'compliance/third-party-sources/x.json', 'index.html', 'package.json',
    'package-lock.json', 'tsconfig.json', 'vite.config.ts', 'LICENSE', 'THIRD-PARTY-NOTICES.md']) {
    assert.equal(isProductPath(file), true, file);
  }
  for (const file of ['src-tauri/target/release/ziedit.exe', 'src/a.test.ts', 'src/a.spec.ts', 'src/__tests__/a.ts', 'tests/gates/gate-x.mjs',
    'scripts/build-provenance.mjs', 'docs/CHANGELOG.md', 'README.md', 'compliance-other/x', 'compliance/asset-provenance/website/og-capture.json',
    'compliance/asset-provenance/website/raw/og.png', 'compliance/asset-provenance/website/native-capture.json']) {
    assert.equal(isProductPath(file), false, file);
  }
  assert.equal(isProductPath('src\\a.ts'), true);
  assert.equal(isProductPath('src-tauri\\target\\x'), false);
});

test('源码摘要包含未跟踪内容及删除状态，排除忽略的产物', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ziedit-provenance-'));
  const git = args => execFileSync('git', args, { cwd: root, windowsHide: true, stdio: 'pipe' });
  try {
    git(['init']); git(['config', 'user.name', 'Test']); git(['config', 'user.email', 'test@example.invalid']);
    fs.writeFileSync(path.join(root, '.gitignore'), 'output/\n');
    fs.writeFileSync(path.join(root, 'source'), 'one');
    git(['add', '.']); git(['-c', 'commit.gpgsign=false', 'commit', '-m', 'fixture']);
    const initial = sourceSnapshot(root);
    fs.mkdirSync(path.join(root, 'output')); fs.writeFileSync(path.join(root, 'output/ignored'), 'x');
    assert.equal(sourceSnapshot(root).sha256, initial.sha256);
    fs.writeFileSync(path.join(root, 'untracked'), 'new');
    const changed = sourceSnapshot(root);
    assert.notEqual(changed.sha256, initial.sha256);
    fs.writeFileSync(path.join(root, 'untracked'), 'edited');
    assert.notEqual(sourceSnapshot(root).sha256, changed.sha256);
    fs.unlinkSync(path.join(root, 'source'));
    assert.equal(sourceSnapshot(root).files.find(item => item.path === 'source').sha256, null);
    assert.equal(sourceSnapshot(root).dirty, true);
  } finally { assertInside(os.tmpdir(), root); fs.rmSync(root, { recursive: true }); }
});
test('失败报告、异源报告、空检查清单均不能验证新包', () => {
  const source = { sha256: 'current' };
  const report = { status: 'passed', sourceBefore: source, sourceAfter: source, checks: [{ exitCode: 0 }] };
  assert.equal(verificationMatches(report, source), true);
  assert.equal(verificationMatches({ ...report, status: 'failed' }, source), false);
  assert.equal(verificationMatches(report, { sha256: 'other' }), false);
  assert.equal(verificationMatches({ ...report, checks: [] }, source), false);
  assert.equal(verificationMatches({ ...report, checks: [{ exitCode: 1 }] }, source), false);
  assert.throws(() => assertInside('C:/workspace', 'C:/workspace/../outside'));
});

test('产品源码指纹与门禁脚本/文档改动解耦：改测试脚本不使构建产物失效', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ziedit-product-hash-'));
  const git = args => execFileSync('git', args, { cwd: root, windowsHide: true, stdio: 'pipe' });
  try {
    git(['init']); git(['config', 'user.name', 'Test']); git(['config', 'user.email', 'test@example.invalid']);
    fs.mkdirSync(path.join(root, 'src'), { recursive: true });
    fs.mkdirSync(path.join(root, 'tests/gates'), { recursive: true });
    fs.writeFileSync(path.join(root, 'src/app.ts'), 'export const x = 1;\n');
    fs.writeFileSync(path.join(root, 'src/app.test.ts'), 'export const t = 1;\n');
    fs.writeFileSync(path.join(root, 'tests/gates/gate-demo.mjs'), 'console.log(1);\n');
    git(['add', '.']); git(['-c', 'commit.gpgsign=false', 'commit', '-m', 'init']);
    const base = sourceSnapshot(root);

    // 修改门禁脚本和单测：全仓 sha256 变，但 productSha256 不变，sameProductSource 为 true
    fs.writeFileSync(path.join(root, 'tests/gates/gate-demo.mjs'), 'console.log(2);\n');
    fs.writeFileSync(path.join(root, 'src/app.test.ts'), 'export const t = 2;\n');
    const afterGateEdit = sourceSnapshot(root);
    assert.notEqual(afterGateEdit.sha256, base.sha256);
    assert.equal(afterGateEdit.productSha256, base.productSha256);
    assert.equal(sameProductSource(base, afterGateEdit), true);

    // 修改真实产品源码：productSha256 改变，sameProductSource 为 false
    fs.writeFileSync(path.join(root, 'src/app.ts'), 'export const x = 2;\n');
    const afterProdEdit = sourceSnapshot(root);
    assert.notEqual(afterProdEdit.productSha256, base.productSha256);
    assert.equal(sameProductSource(base, afterProdEdit), false);
  } finally {
    fs.rmSync(root, { recursive: true });
  }
});
