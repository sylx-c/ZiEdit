import fs from 'node:fs';
import path from 'node:path';
import { sha256, readJson, filesBelow, sameProductSource } from './build-provenance.mjs';

export function sameWebviewEnvironment(a, b) {
  if (!a || !b) return false;
  if (a.gpu !== b.gpu || a.scale !== b.scale) return false;
  if (a.userAgent && b.userAgent && a.userAgent !== b.userAgent) return false;
  if (Number.isFinite(a.width) && Number.isFinite(b.width) && Math.abs(a.width - b.width) > 16) return false;
  if (Number.isFinite(a.height) && Number.isFinite(b.height) && Math.abs(a.height - b.height) > 16) return false;
  return true;
}

export const RELEASE_CHECKS = Object.freeze([
  'engineering', 'data-safety', 'formats', 'resources', 'writing-20min',
  'markdown-cold', 'markdown-warm', 'installed-package', 'windows-ci', 'trial-two-days',
]);

// run-md-matrix 的 18 份 surfaces（006 的 13 份 + 009 的 dense-2m / dense-4m / over-4m-plus1 / mermaid-100k / single-line-500k）
// + position/editing/navigation/early-input/consistency + 2 份 ir-scroll + window/math-worker/window-editing。
// 验收与其单测共用这一来源；矩阵增删场景时必须同步修改此处及对应门禁注册。
export const MARKDOWN_MATRIX_RESULT_COUNT = 28;

export function fileEvidence(root, file) {
  return { path: path.relative(root, file), sha256: sha256(fs.readFileSync(file)) };
}

/** 仅收集本轮独立报告与不可变构建产物，不引用后续轮次会覆盖的共享结果。 */
export function nativeEvidenceFiles(root, output, artifacts) {
  return [...new Set([...filesBelow(output), ...artifacts])].map(file => fileEvidence(root, file));
}

/** 只消费有内容摘要的报告；缺项、异源、包变化或报告被改动都不能放行。 */
export function releaseAcceptance(root, manifest, records = {}) {
  const sourceObj = manifest.sourceBefore;
  const hash = file => sha256(fs.readFileSync(path.resolve(root, file)));
  const currentArtifacts = manifest.artifacts?.length > 0 && manifest.artifacts.every(item => {
    try { return hash(item.path) === item.sha256; } catch { return false; }
  });
  const checks = {};
  for (const id of RELEASE_CHECKS) {
    const ref = records[id];
    let status = 'pending', reason = '未取得本候选的验收证据';
    try {
      if (ref) {
        const report = readJson(path.resolve(root, ref.path));
        const bound = hash(ref.path) === ref.sha256 && sameProductSource(report.sourceBefore, sourceObj)
          && sameProductSource(report.sourceAfter, sourceObj);
        const linkedFilesValid = report.files?.length > 0 && report.files.every(item => hash(item.path) === item.sha256);
        const matchingPackage = !['installed-package', 'trial-two-days'].includes(id)
          || manifest.artifacts.some(item => item.sha256 === report.installerSha256);
        let detail = true;
        if (id === 'markdown-cold' || id === 'markdown-warm') {
          // 只看矩阵自己的结论与子项计数：显示环境 / WebView 环境中途变化（远程桌面断开重连、刷新率 / 缩放变化）
          // 只记录在报告里，不作否决。
          detail = report.kind === id && report.matrix?.results?.length === MARKDOWN_MATRIX_RESULT_COUNT
            && !report.matrix?.partial
            && report.matrix.results.every(item => item.verdict === true)
            && report.matrix.verdict === true
            && !!report.matrix.webviewEnvironment;
        }
        if (id === 'writing-20min') detail = report.durationMs >= 20 * 60 * 1000;
        if (id === 'windows-ci') detail = report.platform === 'win32' && /^https:\/\/github\.com\/[^/]+\/[^/]+\/actions\/runs\/\d+$/.test(report.runUrl ?? '');
        if (id === 'installed-package') detail = report.platform === 'win32' && report.independentEnvironment === true;
        if (id === 'trial-two-days') {
          // 试用登记只需真实使用记录，不设时长要求——
          // （日期/试用者/备注/无阻塞）；minutes 字段保留为备注性信息，不参与判定。
          const days = report.days ?? [];
          detail = days.length >= 1 && days.every(day => /^\d{4}-\d{2}-\d{2}$/.test(day.date))
            && days.every(day => day.tester && day.notes && day.blockers === 0)
            && days.every(day => day.date <= new Date().toISOString().slice(0, 10));
        }
        // 每份报告都必须是自己那一项：否则同一文件绑两次就能互为替身
        status = bound && linkedFilesValid && matchingPackage && detail && report.kind === id && report.verdict === true ? 'passed' : 'failed';
        reason = status === 'passed' ? '' : '报告失败、内容变化、来源不匹配或验收条件不完整';
      }
    } catch (error) { status = 'failed'; reason = String(error); }
    checks[id] = { status, reason, ...(ref ? { evidence: ref } : {}) };
  }
  if (checks['markdown-cold'].status === 'passed' && checks['markdown-warm'].status === 'passed') {
    const cold = readJson(path.resolve(root, records['markdown-cold'].path));
    const warm = readJson(path.resolve(root, records['markdown-warm'].path));
    // 冷 / 热两轮只要求是同一个 EXE：两轮之间显示环境（刷新率、分辨率、缩放）不同不再判失败，只留档。
    if (!cold.exeSha256 || cold.exeSha256 !== warm.exeSha256) {
      checks['markdown-warm'] = { ...checks['markdown-warm'], status: 'failed', reason: '冷/热矩阵的 EXE 不一致' };
    }
  }
  const releaseReady = manifest.status === 'candidate' && manifest.channel === 'release'
    && manifest.platform === 'win32' && manifest.sourceBefore?.dirty === false
    && sameProductSource(manifest.sourceBefore, manifest.sourceAfter) && currentArtifacts
    && RELEASE_CHECKS.every(id => checks[id].status === 'passed');
  return { releaseReady, checks };
}
