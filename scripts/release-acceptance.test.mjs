import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {
  fileEvidence, nativeEvidenceFiles, RELEASE_CHECKS_PATCH, RELEASE_CHECKS_MAJOR,
  MARKDOWN_PERF_CORE_COUNT, MARKDOWN_PERF_FULL_COUNT, MARKDOWN_FUNCTIONAL_COUNT,
  WRITING_SMOKE_MIN_MS, WRITING_FULL_MIN_MS, inferReleaseTier, releaseAcceptance, sameWebviewEnvironment,
} from './release-acceptance.mjs';
import { writeJson, sha256 } from './build-provenance.mjs';

function makeSource(id, domains = null) {
  return {
    sha256: `full-${id}`,
    productSha256: `prod-${id}`,
    dirty: false,
    ...(domains ? { domains } : {}),
  };
}

function buildRecords(root, manifest, source, tier = 'patch') {
  const checks = tier === 'major' ? RELEASE_CHECKS_MAJOR : RELEASE_CHECKS_PATCH;
  const perfCount = tier === 'major' ? MARKDOWN_PERF_FULL_COUNT : MARKDOWN_PERF_CORE_COUNT;
  const records = {};
  for (const kind of checks) {
    const isPerf = kind === 'markdown-cold' || kind === 'markdown-warm';
    const isFunc = kind === 'markdown-functional';
    const report = {
      kind, verdict: true, platform: 'win32', sourceBefore: source, sourceAfter: source, exeSha256: 'gate-exe',
      installerSha256: manifest.artifacts[0].sha256, independentEnvironment: true,
      runUrl: 'https://github.com/test/repo/actions/runs/123',
      durationMs: kind === 'writing-20min' ? WRITING_FULL_MIN_MS : WRITING_SMOKE_MIN_MS,
      files: [fileEvidence(root, path.join(root, 'native.json'))],
      ...(isPerf ? {
        matrix: {
          mode: 'perf', corpusSet: tier === 'major' ? 'full' : 'core', verdict: true, displayChanged: false,
          webviewEnvironment: { scale: 1, gpu: 'GPU' },
          results: Array.from({ length: perfCount }, () => ({ verdict: true })),
        },
      } : {}),
      ...(isFunc ? {
        matrix: {
          mode: 'functional', verdict: true, displayChanged: false,
          webviewEnvironment: { scale: 1, gpu: 'GPU' },
          results: Array.from({ length: MARKDOWN_FUNCTIONAL_COUNT }, () => ({ verdict: true })),
        },
      } : {}),
      // 远程图片门禁经 run-all 汇总：信封里的 summary 必须恰好是这一道门禁且 PASS
      ...(kind === 'remote-images' ? { summary: { verdict: true, gates: [{ id: 'remote-images', verdict: true, exitCode: 0 }] } } : {}),
      days: [{ date: '2026-01-01', minutes: 10, tester: 'Tester', notes: 'editing, Markdown, formats', blockers: 0 }],
    };
    const file = path.join(root, kind + '.json');
    writeJson(file, report);
    records[kind] = fileEvidence(root, file);
  }
  return records;
}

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

test('档位推导与冷热/功能拆分口径：patch 需 8 份核心语料 + 9 项单轮功能 + 3 分钟写作；major 需 18 份全量 + 20 分钟写作', () => {
  assert.equal(MARKDOWN_PERF_CORE_COUNT, 8);
  assert.equal(MARKDOWN_PERF_FULL_COUNT, 18);
  assert.equal(MARKDOWN_FUNCTIONAL_COUNT, 9);
  assert.equal(inferReleaseTier({ version: '1.0.0' }), 'major');
  assert.equal(inferReleaseTier({ version: '1.1.0' }), 'major');
  assert.equal(inferReleaseTier({ version: '1.0.2' }), 'patch');
  assert.equal(inferReleaseTier({ version: '1.0.2', releaseTier: 'major' }), 'major');

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ziedit-acceptance-'));
  try {
    fs.writeFileSync(path.join(root, 'setup.exe'), 'installer');
    fs.writeFileSync(path.join(root, 'native.json'), 'actual observations');
    const source = makeSource('v1', { markdown: 'm1', formats: 'f1', recovery: 'r1', shell: 's1', metadata: 'meta1' });
    const patchManifest = {
      version: '1.0.2', status: 'candidate', channel: 'release', platform: 'win32',
      sourceBefore: source, sourceAfter: source, artifacts: [fileEvidence(root, path.join(root, 'setup.exe'))],
    };
    assert.equal(releaseAcceptance(root, patchManifest).releaseReady, false);

    const patchRecords = buildRecords(root, patchManifest, source, 'patch');
    const patchResult = releaseAcceptance(root, patchManifest, patchRecords);
    assert.equal(patchResult.releaseTier, 'patch');
    assert.equal(patchResult.releaseReady, true);

    // 同一份 patch 证据用于 major（1.1.0）必须拒绝（8 份语料不足 18 份、3 分钟不足 20 分钟）
    const majorManifest = { ...patchManifest, version: '1.1.0' };
    const rejectedMajor = releaseAcceptance(root, majorManifest, patchRecords);
    assert.equal(rejectedMajor.releaseTier, 'major');
    assert.equal(rejectedMajor.releaseReady, false);
    assert.equal(rejectedMajor.checks['markdown-cold'].status, 'failed');
    assert.equal(rejectedMajor.checks['writing-20min'].status, 'pending');

    // major 补齐 18 份全量语料与 20 分钟写作后放行；且同一份 major 证据向下兼容 patch 档位（大包含小）
    const majorRecords = buildRecords(root, majorManifest, source, 'major');
    assert.equal(releaseAcceptance(root, majorManifest, majorRecords).releaseReady, true);
    assert.equal(releaseAcceptance(root, patchManifest, majorRecords).releaseReady, true);

    // 显示环境变化只留档不否决；冷热 EXE 不一致仍严格拦截
    const coldFile = path.join(root, 'markdown-cold.json'), warmFile = path.join(root, 'markdown-warm.json');
    const coldOrig = JSON.parse(fs.readFileSync(coldFile, 'utf8'));
    const warmOrig = JSON.parse(fs.readFileSync(warmFile, 'utf8'));
    writeJson(coldFile, { ...coldOrig, matrix: { ...coldOrig.matrix, displayChanged: true, webviewEnvironment: { scale: 1.25, gpu: 'ANGLE (NVIDIA)' } } });
    writeJson(warmFile, { ...warmOrig, matrix: { ...warmOrig.matrix, displayChanged: true, webviewEnvironment: { scale: 1, gpu: 'ANGLE (Intel)' } } });
    patchRecords['markdown-cold'] = fileEvidence(root, coldFile);
    patchRecords['markdown-warm'] = fileEvidence(root, warmFile);
    assert.equal(releaseAcceptance(root, patchManifest, patchRecords).releaseReady, true);

    writeJson(warmFile, { ...warmOrig, exeSha256: 'another-exe' });
    patchRecords['markdown-warm'] = fileEvidence(root, warmFile);
    const mixed = releaseAcceptance(root, patchManifest, patchRecords);
    assert.equal(mixed.releaseReady, false);
    assert.match(mixed.checks['markdown-warm'].reason, /EXE/);
    writeJson(warmFile, warmOrig); patchRecords['markdown-warm'] = fileEvidence(root, warmFile);

    // partial 子集、功能模式冒充性能模式、脏工作树、篡改文件、替换安装包全部拒绝
    writeJson(coldFile, { ...coldOrig, matrix: { ...coldOrig.matrix, partial: true } });
    patchRecords['markdown-cold'] = fileEvidence(root, coldFile);
    assert.equal(releaseAcceptance(root, patchManifest, patchRecords).checks['markdown-cold'].status, 'failed');

    writeJson(coldFile, { ...coldOrig, matrix: { ...coldOrig.matrix, mode: 'functional' } });
    patchRecords['markdown-cold'] = fileEvidence(root, coldFile);
    assert.equal(releaseAcceptance(root, patchManifest, patchRecords).checks['markdown-cold'].status, 'failed');
    writeJson(coldFile, coldOrig); patchRecords['markdown-cold'] = fileEvidence(root, coldFile);

    assert.equal(releaseAcceptance(root, { ...patchManifest, sourceBefore: { ...source, dirty: true } }, patchRecords).releaseReady, false);
    assert.equal(releaseAcceptance(root, { ...patchManifest, channel: 'dev' }, patchRecords).releaseReady, false);
    assert.equal(releaseAcceptance(root, patchManifest, { ...patchRecords, 'markdown-warm': patchRecords['markdown-cold'] }).releaseReady, false);
    fs.writeFileSync(path.join(root, 'native.json'), 'modified observations');
    assert.equal(releaseAcceptance(root, patchManifest, patchRecords).releaseReady, false);
    fs.writeFileSync(path.join(root, 'native.json'), 'actual observations');
    fs.writeFileSync(path.join(root, 'setup.exe'), 'different package');
    assert.equal(releaseAcceptance(root, patchManifest, patchRecords).releaseReady, false);
  } finally { fs.rmSync(root, { recursive: true }); }
});

test('按模块域复用证据：改 Markdown 只作废 Markdown 相关项，formats 与 data-safety 保持有效；改版本号不作废业务原生项', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ziedit-domain-reuse-'));
  try {
    fs.writeFileSync(path.join(root, 'setup.exe'), 'installer-v1');
    fs.writeFileSync(path.join(root, 'native.json'), 'obs');
    const s1 = makeSource('1', { markdown: 'm1', formats: 'f1', recovery: 'r1', shell: 's1', metadata: 'meta1' });
    const m1 = {
      version: '1.0.2', status: 'candidate', channel: 'release', platform: 'win32',
      sourceBefore: s1, sourceAfter: s1, artifacts: [fileEvidence(root, path.join(root, 'setup.exe'))],
    };
    const records = buildRecords(root, m1, s1, 'patch');

    // 场景 A：仅修改 Markdown（例如修表格 1px 偏移）→ markdown 与 writing/resources 失效，formats 与 data-safety 继续通过并标 reused
    const sMdFix = makeSource('2', { markdown: 'm2', formats: 'f1', recovery: 'r1', shell: 's1', metadata: 'meta1' });
    const mMdFix = { ...m1, sourceBefore: sMdFix, sourceAfter: sMdFix };
    const afterMdFix = releaseAcceptance(root, mMdFix, records);
    assert.equal(afterMdFix.releaseReady, false);
    assert.equal(afterMdFix.checks['markdown-cold'].status, 'failed');
    assert.equal(afterMdFix.checks['markdown-functional'].status, 'failed');
    assert.equal(afterMdFix.checks['writing-smoke'].status, 'failed');
    assert.equal(afterMdFix.checks.resources.status, 'failed');
    assert.equal(afterMdFix.checks.engineering.status, 'failed'); // 始终绑定精确候选
    assert.equal(afterMdFix.checks.formats.status, 'passed');
    assert.equal(afterMdFix.checks.formats.reused, true);
    assert.equal(afterMdFix.checks['data-safety'].status, 'passed');
    assert.equal(afterMdFix.checks['data-safety'].reused, true);
    assert.equal(afterMdFix.checks['remote-images'].status, 'failed'); // 策略横跨 markdown 与 shell：改 Markdown 即作废
    assert.equal(afterMdFix.checks['remote-images'].reused, undefined);

    // 场景 B：仅修改版本号/许可（metadata 域变更）→ 全部业务原生验收继续有效，只需重跑工程/装包/CI/试用
    const sMeta = makeSource('3', { markdown: 'm1', formats: 'f1', recovery: 'r1', shell: 's1', metadata: 'meta2' });
    const mMeta = { ...m1, version: '1.0.3', sourceBefore: sMeta, sourceAfter: sMeta };
    const afterMeta = releaseAcceptance(root, mMeta, records);
    for (const id of ['markdown-cold', 'markdown-warm', 'markdown-functional', 'formats', 'resources', 'data-safety', 'writing-smoke', 'remote-images']) {
      assert.equal(afterMeta.checks[id].status, 'passed', `${id} 应跨 metadata 复用`);
      assert.equal(afterMeta.checks[id].reused, true);
    }
    for (const id of ['engineering', 'installed-package', 'windows-ci', 'trial-two-days']) {
      assert.equal(afterMeta.checks[id].status, 'failed', `${id} 必须严格绑定当前候选`);
    }
  } finally { fs.rmSync(root, { recursive: true }); }
});

test('remote-images 证据：信封必须恰好由这一道门禁构成且它自己判 PASS、退出码 0；缺 summary、别的门禁冒名或门禁失败都拒绝', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ziedit-remote-images-evidence-'));
  try {
    fs.writeFileSync(path.join(root, 'setup.exe'), 'installer');
    fs.writeFileSync(path.join(root, 'native.json'), 'observations');
    const source = makeSource('v1', { markdown: 'm1', formats: 'f1', recovery: 'r1', shell: 's1', metadata: 'meta1' });
    const manifest = {
      version: '1.0.2', status: 'candidate', channel: 'release', platform: 'win32',
      sourceBefore: source, sourceAfter: source, artifacts: [fileEvidence(root, path.join(root, 'setup.exe'))],
    };
    const records = buildRecords(root, manifest, source, 'patch');
    assert.equal(releaseAcceptance(root, manifest, records).checks['remote-images'].status, 'passed');
    const file = path.join(root, 'remote-images.json');
    const original = JSON.parse(fs.readFileSync(file, 'utf8'));
    const withSummary = summary => { writeJson(file, { ...original, summary }); records['remote-images'] = fileEvidence(root, file); return releaseAcceptance(root, manifest, records).checks['remote-images']; };
    const { summary, ...withoutSummary } = original;
    writeJson(file, withoutSummary); records['remote-images'] = fileEvidence(root, file);
    assert.equal(releaseAcceptance(root, manifest, records).checks['remote-images'].status, 'failed', '缺 summary 的信封不算证据');
    assert.equal(withSummary({ verdict: true, gates: [{ id: 'recovery', verdict: true, exitCode: 0 }] }).status, 'failed', '别的门禁冒名');
    assert.equal(withSummary({ verdict: false, gates: [{ id: 'remote-images', verdict: false, exitCode: 1 }] }).status, 'failed', '门禁自己判失败');
    assert.equal(withSummary({ verdict: true, gates: [{ id: 'remote-images', verdict: true, exitCode: 0 }, { id: 'remote-images', verdict: true, exitCode: 0 }] }).status, 'failed', '信封里不止一道门禁');
    assert.equal(withSummary(summary).status, 'passed');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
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
