import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileEvidence, nativeEvidenceFiles, RELEASE_CHECKS, MARKDOWN_MATRIX_RESULT_COUNT, releaseAcceptance, sameWebviewEnvironment } from './release-acceptance.mjs';
import { writeJson, sha256 } from './build-provenance.mjs';

test('热轮覆盖共享位置报告不使冷轮独立证据失效，修改冷轮副本仍能检出', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ziedit-native-evidence-'));
  try {
    const cold = path.join(root, 'cold'), shared = path.join(root, 'position.json'), exe = path.join(root, 'gate.exe');
    fs.mkdirSync(cold); fs.writeFileSync(shared, 'cold position'); fs.writeFileSync(exe, 'executable');
    fs.copyFileSync(shared, path.join(cold, 'position.json'));
    const files = nativeEvidenceFiles(root, cold, [exe]);
    const intact = () => files.every(item => sha256(fs.readFileSync(path.join(root, item.path))) === item.sha256);
    fs.writeFileSync(shared, 'warm position');
    assert.equal(intact(), true);
    fs.writeFileSync(path.join(cold, 'position.json'), 'changed cold position');
    assert.equal(intact(), false);
  } finally { fs.rmSync(root, { recursive: true }); }
});

test('工程通过只产生候选，必须同源、同包、全部验收才能允许发布', () => {
  assert.equal(MARKDOWN_MATRIX_RESULT_COUNT, 28, '矩阵 = 18 份 surfaces + 10 项门禁（006 的 13 份 + 009 的 5 份语料与 3 项门禁）');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ziedit-acceptance-'));
  try {
    fs.writeFileSync(path.join(root, 'setup.exe'), 'installer');
    fs.writeFileSync(path.join(root, 'native.json'), 'actual observations');
    const source = { sha256: 'source', dirty: false };
    const manifest = { status: 'candidate', channel: 'release', platform: 'win32', sourceBefore: source, sourceAfter: source,
      artifacts: [fileEvidence(root, path.join(root, 'setup.exe'))] };
    assert.equal(releaseAcceptance(root, manifest).releaseReady, false);
    const records = {};
    for (const kind of RELEASE_CHECKS) {
      const report = { kind, verdict: true, platform: 'win32', sourceBefore: source, sourceAfter: source, exeSha256: 'gate-exe',
        installerSha256: manifest.artifacts[0].sha256, independentEnvironment: true, runUrl: 'https://github.com/test/repo/actions/runs/123',
        durationMs: 1200000, files: [fileEvidence(root, path.join(root, 'native.json'))],
        matrix: { verdict: true, displayChanged: false, webviewEnvironment: { scale: 1, gpu: 'GPU' }, results: Array.from({ length: MARKDOWN_MATRIX_RESULT_COUNT }, () => ({ verdict: true })) },
        days: [{ date: '2026-01-01', minutes: 60, tester: 'Tester', notes: 'editing, Markdown, formats', blockers: 0 }] };
      const file = path.join(root, kind + '.json'); writeJson(file, report); records[kind] = fileEvidence(root, file);
    }
    assert.equal(releaseAcceptance(root, manifest, records).releaseReady, true);
    // 2026-11-28 所有者决定：验收中途断开 / 重连远程桌面、刷新率 / 分辨率 / 缩放变化只记录、不否决——
    // 冷热两轮是同一个 EXE、各子项按自身判据通过时，显示环境变化与冷热环境不同都照常放行。
    const coldFile0 = path.join(root, 'markdown-cold.json'), warmFile0 = path.join(root, 'markdown-warm.json');
    const coldOriginal = JSON.parse(fs.readFileSync(coldFile0, 'utf8')), warmOriginal = JSON.parse(fs.readFileSync(warmFile0, 'utf8'));
    const remote = { refreshRate: 32, width: 2560, height: 1440 }, local = { refreshRate: 60, width: 1920, height: 1080 };
    writeJson(coldFile0, { ...coldOriginal, matrix: { ...coldOriginal.matrix, displayChanged: true, display: remote, displayEnd: local,
      webviewEnvironment: { scale: 1.25, gpu: 'ANGLE (NVIDIA)' } } });
    writeJson(warmFile0, { ...warmOriginal, matrix: { ...warmOriginal.matrix, displayChanged: true, display: local, displayEnd: local,
      webviewEnvironment: { scale: 1, gpu: 'ANGLE (Intel)' } } });
    records['markdown-cold'] = fileEvidence(root, coldFile0); records['markdown-warm'] = fileEvidence(root, warmFile0);
    assert.equal(releaseAcceptance(root, manifest, records).releaseReady, true);
    // 冷热两轮必须是同一个 EXE：这一条仍然拦截
    writeJson(warmFile0, { ...warmOriginal, exeSha256: 'another-exe' });
    records['markdown-warm'] = fileEvidence(root, warmFile0);
    const mixed = releaseAcceptance(root, manifest, records);
    assert.equal(mixed.releaseReady, false);
    assert.equal(mixed.checks['markdown-warm'].status, 'failed');
    assert.match(mixed.checks['markdown-warm'].reason, /EXE/);
    writeJson(coldFile0, coldOriginal); records['markdown-cold'] = fileEvidence(root, coldFile0);
    writeJson(warmFile0, warmOriginal); records['markdown-warm'] = fileEvidence(root, warmFile0);
    assert.equal(releaseAcceptance(root, manifest, records).releaseReady, true);
    // 旧 19 项报告不得因共享常量迁移而被误放行；恢复后其余证据仍应独立有效。
    const coldFile = path.join(root, 'markdown-cold.json'), coldReport = JSON.parse(fs.readFileSync(coldFile, 'utf8'));
    writeJson(coldFile, { ...coldReport, matrix: { ...coldReport.matrix, results: coldReport.matrix.results.slice(0, 19) } });
    records['markdown-cold'] = fileEvidence(root, coldFile);
    assert.equal(releaseAcceptance(root, manifest, records).checks['markdown-cold'].status, 'failed');
    writeJson(coldFile, coldReport); records['markdown-cold'] = fileEvidence(root, coldFile);
    // 产品源码指纹相同、只是测试脚本 / 文档变了（全量 sha256 不同）：证据仍有效——验收按产品指纹比对；产品指纹不同才作废
    const productOnly = { productSha256: 'product-a', sha256: 'with-docs-1', dirty: false };
    writeJson(coldFile, { ...coldReport, sourceBefore: productOnly, sourceAfter: productOnly });
    records['markdown-cold'] = fileEvidence(root, coldFile);
    const docOnlyManifest = { ...manifest, sourceBefore: { productSha256: 'product-a', sha256: 'with-docs-2', dirty: false }, sourceAfter: { productSha256: 'product-a', sha256: 'with-docs-2' } };
    assert.equal(releaseAcceptance(root, docOnlyManifest, records).checks['markdown-cold'].status, 'passed');
    writeJson(coldFile, { ...coldReport, sourceBefore: { productSha256: 'product-b', sha256: 'x' }, sourceAfter: { productSha256: 'product-b', sha256: 'x' } });
    records['markdown-cold'] = fileEvidence(root, coldFile);
    assert.equal(releaseAcceptance(root, docOnlyManifest, records).checks['markdown-cold'].status, 'failed');
    writeJson(coldFile, coldReport); records['markdown-cold'] = fileEvidence(root, coldFile);
    assert.equal(releaseAcceptance(root, manifest, records).releaseReady, true);
    // 只跑了子集的矩阵（环境里残留 ZIEDIT_MATRIX_ONLY 时 run-md-matrix 会只跑一部分并打印 PASS）不算整轮验收
    writeJson(coldFile, { ...coldReport, matrix: { ...coldReport.matrix, partial: true } });
    records['markdown-cold'] = fileEvidence(root, coldFile);
    assert.equal(releaseAcceptance(root, manifest, records).checks['markdown-cold'].status, 'failed');
    writeJson(coldFile, coldReport); records['markdown-cold'] = fileEvidence(root, coldFile);
    assert.equal(releaseAcceptance(root, { ...manifest, sourceBefore: { ...source, dirty: true } }, records).releaseReady, false);
    assert.equal(releaseAcceptance(root, { ...manifest, channel: 'dev' }, records).releaseReady, false);
    assert.equal(releaseAcceptance(root, manifest, { ...records, 'markdown-warm': records['markdown-cold'] }).releaseReady, false);
    fs.writeFileSync(path.join(root, 'native.json'), 'modified observations');
    assert.equal(releaseAcceptance(root, manifest, records).releaseReady, false);
    fs.writeFileSync(path.join(root, 'setup.exe'), 'different package');
    assert.equal(releaseAcceptance(root, manifest, records).releaseReady, false);
  } finally { fs.rmSync(root, { recursive: true }); }
});

test('WebView 客户区微小的窗口边框抖动（如 2px）不误判为环境变化，GPU 或缩放变化仍严格拦截', () => {
  const base = { scale: 1.25, gpu: 'ANGLE (NVIDIA)', width: 1282, height: 834, userAgent: 'Edg/158' };
  const jitter2px = { scale: 1.25, gpu: 'ANGLE (NVIDIA)', width: 1280, height: 832, userAgent: 'Edg/158' };
  const scaleChanged = { scale: 1.0, gpu: 'ANGLE (NVIDIA)', width: 1282, height: 834, userAgent: 'Edg/158' };
  const gpuChanged = { scale: 1.25, gpu: 'Software', width: 1282, height: 834, userAgent: 'Edg/158' };
  assert.equal(sameWebviewEnvironment(base, jitter2px), true);
  assert.equal(sameWebviewEnvironment(base, scaleChanged), false);
  assert.equal(sameWebviewEnvironment(base, gpuChanged), false);
});
