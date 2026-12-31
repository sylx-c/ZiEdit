import fs from 'node:fs';
import path from 'node:path';
import { sha256, readJson, filesBelow, sameProductSource, sameDomains } from './build-provenance.mjs';

export const MIN_ACCEPTANCE_REFRESH_HZ = 55;

export function sameWebviewEnvironment(a, b) {
  if (!a || !b) return false;
  if (a.gpu !== b.gpu || a.scale !== b.scale) return false;
  if (a.userAgent && b.userAgent && a.userAgent !== b.userAgent) return false;
  if (Number.isFinite(a.width) && Number.isFinite(b.width) && Math.abs(a.width - b.width) > 16) return false;
  if (Number.isFinite(a.height) && Number.isFinite(b.height) && Math.abs(a.height - b.height) > 16) return false;
  return true;
}

/** 归一化物理显示环境快照（兼容单对象、数组与 { displays } 结构），用于冷/热一致性与 ≥55Hz 刷新率硬校验。 */
function normalizeDisplayControllers(display) {
  if (!display || typeof display !== 'object' || display.error) return null;
  const raw = Array.isArray(display) ? display : Array.isArray(display.displays) ? display.displays : [display];
  const controllers = raw
    .filter(item => item && typeof item === 'object')
    .map(item => ({
      name: String(item.Name ?? item.name ?? ''),
      width: Number(item.CurrentHorizontalResolution ?? item.width ?? 0),
      height: Number(item.CurrentVerticalResolution ?? item.height ?? 0),
      refreshRate: Number(item.CurrentRefreshRate ?? item.refreshRate ?? 0),
    }))
    .sort((x, y) => x.name.localeCompare(y.name) || x.width - y.width || x.height - y.height || x.refreshRate - y.refreshRate);
  if (controllers.length === 0) return null;
  return controllers;
}

/** 冷/热两轮物理显示环境必须一致且最高刷新率 ≥55Hz（废除旧 32Hz 豁免）。 */
export function sameDisplayEnvironment(a, b) {
  const left = normalizeDisplayControllers(a);
  const right = normalizeDisplayControllers(b);
  if (!left || !right) return false;
  const maxLeft = Math.max(...left.map(c => c.refreshRate));
  const maxRight = Math.max(...right.map(c => c.refreshRate));
  if (!(maxLeft >= MIN_ACCEPTANCE_REFRESH_HZ) || !(maxRight >= MIN_ACCEPTANCE_REFRESH_HZ)) return false;
  return JSON.stringify(left) === JSON.stringify(right);
}

/** 补丁版（patch，如 1.0.x）必过项：8 份核心语料冷/热 + 单轮功能门禁 + 3 分钟写作冒烟（或 20 分钟写作证据）
 *  + 远程图片默认拒绝与提示的真实界面门禁。 */
export const RELEASE_CHECKS_PATCH = Object.freeze([
  'engineering', 'data-safety', 'formats', 'resources', 'remote-images', 'writing-smoke',
  'markdown-cold', 'markdown-warm', 'markdown-functional', 'installed-package', 'windows-ci', 'trial-two-days',
]);

/** 次版本/大版本（major，如 1.x.0 或显式指定）必过项：18 份全量语料冷/热 + 单轮功能门禁 + 完整 20 分钟耐力写作
 *  + 远程图片默认拒绝与提示的真实界面门禁。 */
export const RELEASE_CHECKS_MAJOR = Object.freeze([
  'engineering', 'data-safety', 'formats', 'resources', 'remote-images', 'writing-20min',
  'markdown-cold', 'markdown-warm', 'markdown-functional', 'installed-package', 'windows-ci', 'trial-two-days',
]);

/** collect-release-evidence 支持绑定的全部合法证据类型。 */
export const RELEASE_CHECKS = Object.freeze([
  ...new Set([...RELEASE_CHECKS_PATCH, ...RELEASE_CHECKS_MAJOR]),
]);

/** 各项验收对应的最小能力域依赖（基于 9 大能力域）：未改动域的既有证据可复用；null 表示始终绑定当前完整候选（绝不松懈）。 */
export const CHECK_DOMAINS = Object.freeze({
  'markdown-cold': ['markdown', 'shell'],
  'markdown-warm': ['markdown', 'shell'],
  'markdown-functional': ['markdown', 'shell'],
  formats: ['formats', 'csv', 'compare', 'shell'],
  resources: ['markdown', 'formats', 'csv', 'shell'],
  'data-safety': ['recovery', 'text-edit', 'search-replace', 'csv', 'shell'],
  // 远程图片策略在渲染内核（图片节点、粘贴净化、远程地址判定）与外壳（挂载适配器、提示器、设置）两侧
  'remote-images': ['markdown', 'shell'],
  'writing-smoke': ['markdown', 'text-edit', 'recovery', 'shell'],
  'writing-20min': ['markdown', 'text-edit', 'recovery', 'shell'],
  engineering: null,
  'installed-package': null,
  'windows-ci': null,
  'trial-two-days': null,
});

// 矩阵拆分口径（冷热解耦 + 去重）：
//   markdown-cold / markdown-warm（perf 模式）：补丁版 8 份核心边界语料，大版本 18 份全量语料；
//   markdown-functional（functional 模式）：9 项与缓存无关的功能/窗口/一致性/公式门禁，只跑 1 轮。
export const MARKDOWN_PERF_CORE_COUNT = 8;
export const MARKDOWN_PERF_FULL_COUNT = 18;
export const MARKDOWN_FUNCTIONAL_COUNT = 9;
export const WRITING_SMOKE_MIN_MS = 3 * 60 * 1000;
export const WRITING_FULL_MIN_MS = 20 * 60 * 1000;

/** 根据清单显式声明或版本号推导发版档位：x.y.0 为 major，x.y.z（z>0）或未声明为 patch。 */
export function inferReleaseTier(manifest) {
  if (manifest?.releaseTier === 'major' || manifest?.releaseTier === 'patch') return manifest.releaseTier;
  const ver = String(manifest?.version ?? '');
  if (/^\d+\.\d+\.0(?:[-+].*)?$/.test(ver)) return 'major';
  return 'patch';
}

export function fileEvidence(root, file) {
  return { path: path.relative(root, file), sha256: sha256(fs.readFileSync(file)) };
}

/** 仅收集本轮独立报告与不可变构建产物，不引用后续轮次会覆盖的共享结果。 */
export function nativeEvidenceFiles(root, output, artifacts) {
  return [...new Set([...filesBelow(output), ...artifacts])].map(file => fileEvidence(root, file));
}

/** 只消费有内容摘要的报告；缺项、相关域不一致、包变化或报告被改动都不能放行。 */
export function releaseAcceptance(root, manifest, records = {}, options = {}) {
  const tier = options.tier ?? inferReleaseTier(manifest);
  const requiredChecks = tier === 'major' ? RELEASE_CHECKS_MAJOR : RELEASE_CHECKS_PATCH;
  const sourceObj = manifest.sourceBefore;
  const hash = file => sha256(fs.readFileSync(path.resolve(root, file)));
  const currentArtifacts = manifest.artifacts?.length > 0 && manifest.artifacts.every(item => {
    try { return hash(item.path) === item.sha256; } catch { return false; }
  });
  const checks = {};
  for (const id of requiredChecks) {
    // 补丁档位下若已提供同域通过的 20 分钟写作证据，直接满足 3 分钟写作冒烟要求（大包含小）
    const ref = records[id] ?? (id === 'writing-smoke' ? records['writing-20min'] : undefined);
    const acceptedKinds = id === 'writing-smoke' ? ['writing-smoke', 'writing-20min'] : [id];
    let status = 'pending', reason = '未取得本候选的验收证据', reused = false;
    try {
      if (ref) {
        const report = readJson(path.resolve(root, ref.path));
        const domains = CHECK_DOMAINS[id] ?? null;
        const sourceAligned = sameDomains(report.sourceBefore, sourceObj, domains)
          && sameDomains(report.sourceAfter, sourceObj, domains);
        const bound = hash(ref.path) === ref.sha256 && sourceAligned;
        reused = bound && !sameProductSource(report.sourceBefore, sourceObj);
        const linkedFilesValid = report.files?.length > 0 && report.files.every(item => hash(item.path) === item.sha256);
        const matchingPackage = !['installed-package', 'trial-two-days'].includes(id)
          || manifest.artifacts.some(item => item.sha256 === report.installerSha256);
        let detail = true;
        if (id === 'markdown-cold' || id === 'markdown-warm') {
          const minCount = tier === 'major' ? MARKDOWN_PERF_FULL_COUNT : MARKDOWN_PERF_CORE_COUNT;
          const modeOk = report.matrix?.mode !== 'functional';
          const corpusOk = tier !== 'major' || report.matrix?.corpusSet !== 'core';
          detail = report.kind === id && modeOk && corpusOk
            && Array.isArray(report.matrix?.results) && report.matrix.results.length >= minCount
            && !report.matrix?.partial
            && report.matrix?.displayChanged === false
            && report.matrix.results.every(item => item.verdict === true)
            && report.matrix.verdict === true
            && !!report.matrix.webviewEnvironment;
        }
        if (id === 'markdown-functional') {
          detail = report.kind === id
            && report.matrix?.mode === 'functional'
            && report.matrix?.results?.length === MARKDOWN_FUNCTIONAL_COUNT
            && !report.matrix?.partial
            && report.matrix?.displayChanged === false
            && report.matrix.results.every(item => item.verdict === true)
            && report.matrix.verdict === true
            && !!report.matrix.webviewEnvironment;
        }
        // 远程图片门禁经 run-all 汇总：信封必须恰好由这一道门禁构成且它自己判 PASS、退出码 0（别的门禁冒名不算）
        if (id === 'remote-images') {
          const gates = report.summary?.gates;
          detail = report.summary?.verdict === true && Array.isArray(gates) && gates.length === 1
            && gates[0].id === 'remote-images' && gates[0].verdict === true && gates[0].exitCode === 0;
        }
        if (id === 'writing-smoke') detail = report.durationMs >= WRITING_SMOKE_MIN_MS;
        if (id === 'writing-20min') detail = report.durationMs >= WRITING_FULL_MIN_MS;
        if (id === 'windows-ci') detail = report.platform === 'win32' && /^https:\/\/github\.com\/[^/]+\/[^/]+\/actions\/runs\/\d+$/.test(report.runUrl ?? '');
        if (id === 'installed-package') detail = report.platform === 'win32' && report.independentEnvironment === true;
        if (id === 'trial-two-days') {
          const days = report.days ?? [];
          // 试用日期按所有者所在时区的自然日登记（与 CHANGELOG「日期=实际公开日」同口径），不能拿 UTC 日期比：
          // 本地 00:00–08:00 登记的当天在 UTC 里还是前一天，会被误判成「日期晚于今天」
          const now = new Date();
          const today = [now.getFullYear(), String(now.getMonth() + 1).padStart(2, '0'), String(now.getDate()).padStart(2, '0')].join('-');
          detail = days.length >= 1 && days.every(day => /^\d{4}-\d{2}-\d{2}$/.test(day.date))
            && days.every(day => day.tester && day.notes && day.blockers === 0)
            && days.every(day => day.date <= today);
        }
        status = bound && linkedFilesValid && matchingPackage && detail && acceptedKinds.includes(report.kind) && report.verdict === true ? 'passed' : 'failed';
        reason = status === 'passed' ? '' : '报告失败、内容变化、依赖域不匹配或验收条件不完整';
      }
    } catch (error) { status = 'failed'; reason = String(error); }
    checks[id] = { status, reason, ...(reused && status === 'passed' ? { reused: true } : {}), ...(ref ? { evidence: ref } : {}) };
  }
  if (checks['markdown-cold']?.status === 'passed' && checks['markdown-warm']?.status === 'passed') {
    const cold = readJson(path.resolve(root, records['markdown-cold'].path));
    const warm = readJson(path.resolve(root, records['markdown-warm'].path));
    // 60Hz 硬性一致性判据：冷 / 热两轮必须使用同一个 EXE，且 WebView 与物理显示环境保持一致（≥55Hz）。
    if (!cold.exeSha256 || cold.exeSha256 !== warm.exeSha256) {
      checks['markdown-warm'] = { ...checks['markdown-warm'], status: 'failed', reason: '冷/热矩阵的 EXE 不一致' };
    } else if (!sameWebviewEnvironment(cold.matrix?.webviewEnvironment, warm.matrix?.webviewEnvironment)) {
      checks['markdown-warm'] = { ...checks['markdown-warm'], status: 'failed', reason: '冷/热矩阵的 WebView 显示环境（GPU/缩放/UA/窗口尺寸）不一致' };
    } else if ((cold.matrix?.display !== undefined || warm.matrix?.display !== undefined)
      && !sameDisplayEnvironment(cold.matrix?.display, warm.matrix?.display)) {
      checks['markdown-warm'] = { ...checks['markdown-warm'], status: 'failed', reason: '冷/热矩阵的物理显示环境不一致或刷新率低于 55Hz' };
    }
  }
  const releaseReady = manifest.status === 'candidate' && manifest.channel === 'release'
    && manifest.platform === 'win32' && manifest.sourceBefore?.dirty === false
    && sameProductSource(manifest.sourceBefore, manifest.sourceAfter) && currentArtifacts
    && requiredChecks.every(id => checks[id].status === 'passed');
  return { releaseTier: tier, releaseReady, checks };
}
