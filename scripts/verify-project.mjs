// 同一源码快照的工程检查记录（前端 / Rust / 合规三条泳道并行执行）。日志与结果必须写到 Git 忽略的产物目录。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { sourceSnapshot, sameProductSource, writeJson, sha256 } from './build-provenance.mjs';
import { workDir } from './work-dir.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// 用法：node scripts/verify-project.mjs [verification.json]——没给路径时写工作目录里的 phase1/verification.json（见 work-dir.mjs）
const output = process.argv[2] ? path.resolve(root, process.argv[2]) : workDir('phase1', 'verification.json');
const node = (...args) => [process.execPath, args];
// 自动发现全量 scripts/*.test.mjs，避免新增脚本单测遗漏在本地工程验收之外（与 CI 对齐）
const scriptTests = fs.readdirSync(path.join(root, 'scripts'))
  .filter(name => name.endsWith('.test.mjs'))
  .sort()
  .map(name => `scripts/${name}`);

// 三条互不争锁的泳道并行推进，泳道内部保持确定顺序（frontend-build 与 bundle-budget 放到并行阶段之后，
// 避免与 licenses 并发碰同步资产；并行执行时给前端与 Rust 各设温和并发度，避免三条泳道打满 CPU 反而互相拖慢）
const lanes = [
  [
    ['typescript', ...node('node_modules/typescript/bin/tsc', '--noEmit')],
    ['typecheck-node', ...node('node_modules/typescript/bin/tsc', '-p', 'tsconfig.node.json', '--noEmit')],
    ['typecheck-test', ...node('node_modules/typescript/bin/tsc', '-p', 'tsconfig.test.json', '--noEmit')],
    // Biome 告警对基线：CI 的前端作业跑这一项，本地工程检查同步把关
    ['lint-baseline', ...node('scripts/check-lint-baseline.mjs')],
    ['frontend-tests', ...node('node_modules/vitest/vitest.mjs', 'run', '--maxWorkers=4')],
  ],
  [
    ['rust-tests', 'cargo', ['test', '--manifest-path', 'src-tauri/Cargo.toml', '--', '--test-threads=4']],
    ['rust-clippy', 'cargo', ['clippy', '--manifest-path', 'src-tauri/Cargo.toml', '--all-targets', '--', '-D', 'warnings']],
    ['rust-format', 'cargo', ['fmt', '--manifest-path', 'src-tauri/Cargo.toml', '--check']],
  ],
  [
    ['licenses', ...node('scripts/verify-license-compliance.mjs')],
    ['rust-notices', ...node('scripts/gen-rust-notices.mjs', '--check')],
    ['provenance-tests', ...node('--test', ...scriptTests)],
  ],
];

function runCheck(name, command, args) {
  return new Promise(resolve => {
    const started = Date.now();
    console.log('Checking ' + name);
    const child = spawn(command, args, { cwd: root, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const chunks = [];
    child.stdout.on('data', d => chunks.push(d));
    child.stderr.on('data', d => chunks.push(d));
    let spawnErr = null;
    child.on('error', err => { spawnErr = err; });
    child.on('close', code => {
      const text = Buffer.concat(chunks).toString('utf8') + (spawnErr ? String(spawnErr) : '');
      const log = path.join(path.dirname(output), name + '.log');
      fs.mkdirSync(path.dirname(log), { recursive: true });
      fs.writeFileSync(log, text);
      const exitCode = spawnErr ? 1 : (code ?? 1);
      const durationMs = Date.now() - started;
      console.log(`${name}: ${exitCode === 0 ? 'PASS' : 'FAIL'} (${durationMs}ms)`);
      if (exitCode !== 0) console.log(text.slice(-12000));
      resolve({ name, command: [command, ...args], exitCode, durationMs, log: path.relative(root, log), sha256: sha256(fs.readFileSync(log)) });
    });
  });
}

const startedAll = Date.now();
// kind：发布放行汇总按报告种类核对其内容形态（见 release-acceptance.mjs），工程检查报告自报为 engineering。
const report = { kind: 'engineering', started: new Date().toISOString(), platform: process.platform, sourceBefore: sourceSnapshot(root), checks: [] };
const laneResults = await Promise.all(lanes.map(async lane => {
  const results = [];
  for (const [name, command, args] of lane) results.push(await runCheck(name, command, args));
  return results;
}));
const buildResult = await runCheck('frontend-build', ...node('node_modules/vite/bin/vite.js', 'build'));
const budgetResult = buildResult.exitCode === 0
  ? await runCheck('bundle-budget', ...node('scripts/bundle-budget.mjs'))
  : { name: 'bundle-budget', command: node('scripts/bundle-budget.mjs').flat(), exitCode: 1, durationMs: 0, log: buildResult.log, sha256: buildResult.sha256 };
report.checks = [...laneResults.flat(), buildResult, budgetResult];
report.wallDurationMs = Date.now() - startedAll;
report.sourceAfter = sourceSnapshot(root);
report.status = report.checks.every(check => check.exitCode === 0) && sameProductSource(report.sourceBefore, report.sourceAfter) ? 'passed' : 'failed';
report.verdict = report.status === 'passed';
report.files = report.checks.map(check => ({ path: check.log, sha256: check.sha256 }));
report.finished = new Date().toISOString();
writeJson(output, report);
console.log(`Verification ${report.status} (${Math.round(report.wallDurationMs / 1000)}s wall): ${output}`);
process.exitCode = report.status === 'passed' ? 0 : 1;
