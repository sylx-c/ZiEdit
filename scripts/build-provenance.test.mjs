import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import {
  sourceSnapshot, sameProductSource, sameDomains, domainsForProductPath, stripManifestVersion,
  verificationMatches, assertInside, isProductPath, PRODUCT_DOMAINS,
} from './build-provenance.mjs';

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
    // verificationMatches 按产品指纹比对：改测试脚本/文档不作废已通过的工程验证报告
    const okReport = { status: 'passed', sourceBefore: base, sourceAfter: base, checks: [{ exitCode: 0 }] };
    assert.equal(verificationMatches(okReport, afterGateEdit), true);
    assert.equal(verificationMatches(okReport, afterProdEdit), false);
  } finally {
    fs.rmSync(root, { recursive: true });
  }
});

test('9 大细分能力域指纹：完整覆盖 markdown / text-edit / search-replace / compare / csv / formats / recovery / shell / metadata，改版本号或许可只动 metadata 域，未知路径默认归入 shell', () => {
  assert.deepEqual([...PRODUCT_DOMAINS], [
    'markdown', 'text-edit', 'search-replace', 'compare', 'csv', 'formats', 'recovery', 'shell', 'metadata',
  ]);
  assert.deepEqual(domainsForProductPath('src/markdown-view/pm/view.ts'), ['markdown']);
  assert.deepEqual(domainsForProductPath('src-tauri/src/export/html.rs'), ['markdown']);
  assert.deepEqual(domainsForProductPath('src/text-view/view.ts'), ['text-edit']);
  assert.deepEqual(domainsForProductPath('src-tauri/src/file_engine/text_jobs.rs'), ['text-edit', 'recovery']);
  assert.deepEqual(domainsForProductPath('src/text-view/replace.ts'), ['search-replace']);
  assert.deepEqual(domainsForProductPath('src-tauri/src/file_engine/batch_replace.rs'), ['search-replace', 'recovery']);
  assert.deepEqual(domainsForProductPath('src-tauri/src/commands/search.rs'), ['search-replace', 'recovery']);
  assert.deepEqual(domainsForProductPath('src/compare-view/view.ts'), ['compare']);
  assert.deepEqual(domainsForProductPath('src-tauri/src/compare/diff.rs'), ['compare']);
  assert.deepEqual(domainsForProductPath('src/csv-view/edit-session.ts'), ['csv', 'recovery']);
  assert.deepEqual(domainsForProductPath('src-tauri/src/commands/csv.rs'), ['csv', 'recovery']);
  assert.deepEqual(domainsForProductPath('src-tauri/src/file_engine/csv_edit.rs'), ['csv', 'recovery']);
  assert.deepEqual(domainsForProductPath('src/pdf-view/view.ts'), ['formats']);
  assert.deepEqual(domainsForProductPath('src-tauri/src/ooxml/docx.rs'), ['formats']);
  assert.deepEqual(domainsForProductPath('src/common/mode.ts'), ['markdown', 'recovery']);
  assert.deepEqual(domainsForProductPath('src-tauri/src/commands/recovery.rs'), ['recovery']);
  assert.deepEqual(domainsForProductPath('THIRD-PARTY-NOTICES.md'), ['metadata']);
  assert.deepEqual(domainsForProductPath('package.json'), ['metadata', 'shell']);
  assert.deepEqual(domainsForProductPath('src/new-unknown-module/x.ts'), ['shell']);

  assert.equal(
    stripManifestVersion('package.json', '{"name":"ziedit","version":"1.0.1","dependencies":{"a":"1"}}'),
    stripManifestVersion('package.json', '{"name":"ziedit","version":"1.0.2","dependencies":{"a":"1"}}'),
  );
  assert.notEqual(
    stripManifestVersion('package.json', '{"name":"ziedit","version":"1.0.1","dependencies":{"a":"1"}}'),
    stripManifestVersion('package.json', '{"name":"ziedit","version":"1.0.1","dependencies":{"a":"2"}}'),
  );
  assert.equal(
    stripManifestVersion('src-tauri/Cargo.toml', '[package]\nname = "ziedit"\nversion = "1.0.1"\n[dependencies]\nzip = { version = "9" }\n'),
    stripManifestVersion('src-tauri/Cargo.toml', '[package]\nname = "ziedit"\nversion = "1.0.2"\n[dependencies]\nzip = { version = "9" }\n'),
  );

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ziedit-domains-'));
  const git = args => execFileSync('git', args, { cwd: root, windowsHide: true, stdio: 'pipe' });
  try {
    git(['init']); git(['config', 'user.name', 'Test']); git(['config', 'user.email', 'test@example.invalid']);
    fs.mkdirSync(path.join(root, 'src/markdown-view'), { recursive: true });
    fs.mkdirSync(path.join(root, 'src/text-view'), { recursive: true });
    fs.mkdirSync(path.join(root, 'src/compare-view'), { recursive: true });
    fs.mkdirSync(path.join(root, 'src/csv-view'), { recursive: true });
    fs.mkdirSync(path.join(root, 'src/pdf-view'), { recursive: true });
    fs.mkdirSync(path.join(root, 'src-tauri/src/commands'), { recursive: true });
    fs.mkdirSync(path.join(root, 'src-tauri/src/file_engine'), { recursive: true });
    fs.writeFileSync(path.join(root, 'package.json'), '{"name":"ziedit","version":"1.0.1"}\n');
    fs.writeFileSync(path.join(root, 'src/markdown-view/a.ts'), 'export const a = 1;\n');
    fs.writeFileSync(path.join(root, 'src/text-view/view.ts'), 'export const tv = 1;\n');
    fs.writeFileSync(path.join(root, 'src/compare-view/view.ts'), 'export const cmp = 1;\n');
    fs.writeFileSync(path.join(root, 'src/csv-view/table.ts'), 'export const csv = 1;\n');
    fs.writeFileSync(path.join(root, 'src/pdf-view/b.ts'), 'export const b = 1;\n');
    fs.writeFileSync(path.join(root, 'src-tauri/src/commands/recovery.rs'), 'pub fn r() {}\n');
    fs.writeFileSync(path.join(root, 'src-tauri/src/file_engine/batch_replace.rs'), 'pub fn br() {}\n');
    git(['add', '.']); git(['-c', 'commit.gpgsign=false', 'commit', '-m', 'init']);
    const s0 = sourceSnapshot(root);
    assert.equal(Object.keys(s0.domains).length, 9);

    // 仅升级版本号：productSha256 变了，但全部 8 个业务域保持不变
    fs.writeFileSync(path.join(root, 'package.json'), '{"name":"ziedit","version":"1.0.2"}\n');
    const sBump = sourceSnapshot(root);
    assert.notEqual(sBump.productSha256, s0.productSha256);
    assert.notEqual(sBump.domains.metadata, s0.domains.metadata);
    assert.equal(sameDomains(s0, sBump, ['markdown', 'text-edit', 'search-replace', 'compare', 'csv', 'formats', 'recovery', 'shell']), true);

    // 仅修改 Markdown 模块：markdown 域改变，其余业务域不变
    fs.writeFileSync(path.join(root, 'src/markdown-view/a.ts'), 'export const a = 2;\n');
    const sMd = sourceSnapshot(root);
    assert.equal(sameDomains(sBump, sMd, ['markdown', 'shell']), false);
    assert.equal(sameDomains(sBump, sMd, ['formats', 'csv', 'compare', 'shell']), true);
    assert.equal(sameDomains(sBump, sMd, ['recovery', 'text-edit', 'search-replace', 'shell']), true);

    // 仅修改 batch_replace.rs：仅 search-replace 与 recovery 域改变，markdown / formats / compare / csv / text-edit 不变
    fs.writeFileSync(path.join(root, 'src-tauri/src/file_engine/batch_replace.rs'), 'pub fn br() { let _ = 1; }\n');
    const sSearch = sourceSnapshot(root);
    assert.equal(sameDomains(sMd, sSearch, ['search-replace']), false);
    assert.equal(sameDomains(sMd, sSearch, ['recovery']), false);
    assert.equal(sameDomains(sMd, sSearch, ['markdown', 'text-edit', 'compare', 'csv', 'formats', 'shell']), true);

    // 仅修改 compare-view：仅 compare 域改变
    fs.writeFileSync(path.join(root, 'src/compare-view/view.ts'), 'export const cmp = 2;\n');
    const sCmp = sourceSnapshot(root);
    assert.equal(sameDomains(sSearch, sCmp, ['compare']), false);
    assert.equal(sameDomains(sSearch, sCmp, ['markdown', 'text-edit', 'search-replace', 'csv', 'formats', 'recovery', 'shell']), true);

    // 对比双向取回控制器改动必须作废 shell 与 recovery 域（它写内存缓冲并建脏标签）
    assert.deepEqual(domainsForProductPath('src/shell/adapters/compare-apply-controller.ts'), ['compare', 'shell', 'recovery']);

    // 缺少 domains 的旧快照：安全回退到 sameProductSource
    assert.equal(sameDomains({ productSha256: 'a' }, { productSha256: 'b' }, ['formats']), false);
    assert.equal(sameDomains({ productSha256: 'a' }, { productSha256: 'a' }, ['formats']), true);
  } finally {
    fs.rmSync(root, { recursive: true });
  }
});
