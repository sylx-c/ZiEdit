// 运行一次正式发布验收并绑定产品源码、隔离构建、实际 EXE、环境及所有报告文件。
// 支持 --resume 断点补跑失败子项（不再因单个子门禁瞬态或测试脚本修正而强制整轮重跑）：
//   node tests/gates/run-release-native.mjs <markdown-cold|markdown-warm|writing-20min|data-safety|formats|resources> <outDir> [--resume]
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { REPO_ROOT as root, RUN_DIR, EXE, readDisplayEnvironment } from './gate-lib.mjs';
import { sourceSnapshot, sameProductSource, readJson, writeJson, sha256 } from '../../scripts/build-provenance.mjs';
import { nativeEvidenceFiles } from '../../scripts/release-acceptance.mjs';
import { resetGateState } from './gate-state.mjs';

const rawArgs = process.argv.slice(2);
const resume = rawArgs.includes('--resume');
const positional = rawArgs.filter(a => !a.startsWith('--'));
const [kind, outputArg] = positional;

const definitions = {
  'markdown-cold': ['run-md-matrix.mjs'], 'markdown-warm': ['run-md-matrix.mjs'],
  'writing-20min': ['run-all.mjs', 'writing'], 'data-safety': ['run-all.mjs', 'recovery', 'md-editing', 'md-navigation'],
  formats: ['run-all.mjs', 'release-formats'], resources: ['run-all.mjs', 'release-resources'],
};
if (!definitions[kind]) throw new Error('Unknown release check: ' + kind);
const output = path.resolve(outputArg ?? path.join(RUN_DIR, kind));
if (fs.existsSync(output) && !resume) throw new Error('Keep prior evidence; choose a new output directory or pass --resume: ' + output);

const buildPath = path.join(RUN_DIR, 'native-gate-build/gate-build.json');
const build = readJson(buildPath), sourceBefore = sourceSnapshot(root);
const config = readJson(path.join(RUN_DIR, 'native-gate-build/src-tauri/tauri.conf.json'));
const exeSha256 = sha256(fs.readFileSync(EXE));
if (build.status !== 'passed' || !sameProductSource(build.sourceAfter, sourceBefore) || build.exeSha256 !== exeSha256 || build.channel !== 'release') {
  throw new Error('Rebuild isolated gate from the current release product source');
}
fs.mkdirSync(output, { recursive: true });
const profileRoot = path.join(RUN_DIR, 'profiles', 'matrix-' + exeSha256.slice(0, 16));
if (kind === 'markdown-cold') {
  if (fs.existsSync(profileRoot) && !resume) throw new Error('Cold profiles already exist; pass --resume to retry failed items or remove ' + profileRoot);
  fs.mkdirSync(profileRoot, { recursive: true });
  writeJson(path.join(profileRoot, 'identity.json'), { source: sourceBefore.sha256, productSha256: sourceBefore.productSha256, exeSha256 });
}
if (kind === 'markdown-warm') {
  const identity = readJson(path.join(profileRoot, 'identity.json'));
  if ((identity.productSha256 ? identity.productSha256 !== sourceBefore.productSha256 : identity.source !== sourceBefore.sha256) || identity.exeSha256 !== exeSha256) {
    throw new Error('Warm profiles belong to another candidate');
  }
}
const start = Date.now(), environment = { os: os.release(), arch: os.arch(), node: process.version, display: await readDisplayEnvironment(),
  state: resetGateState(config.identifier, RUN_DIR) };
const [script, ...args] = definitions[kind];
const logPath = path.join(output, resume ? 'runner-resume.log' : 'runner.log'), log = fs.openSync(logPath, 'w');
let result;
try {
  const childArgs = [
    path.join(root, 'tests/gates', script),
    ...args,
    ...(script === 'run-all.mjs' ? ['--out', output] : [output, ...(resume ? ['--resume'] : [])]),
  ];
  result = spawnSync(process.execPath, childArgs, { cwd: root, windowsHide: true,
    stdio: ['ignore', log, log], env: { ...process.env, ZIEDIT_GATE_EXE: EXE,
      // 矩阵据此区分冷 / 热轮：热轮补跑保留浏览器 profile（冷启动会改变被测语义）
      ...(kind.startsWith('markdown-') ? { ZIEDIT_GATE_PROFILE_ROOT: profileRoot, ZIEDIT_GATE_MATRIX_KIND: kind } : {}) } });
} finally { fs.closeSync(log); }
const sourceAfter = sourceSnapshot(root), displayAfter = await readDisplayEnvironment();
const resultPath = path.join(output, script === 'run-md-matrix.mjs' ? 'matrix.json' : 'run-all-summary.json');
let data;
try { data = readJson(resultPath); } catch { data = { verdict: false, error: 'No readable result report' }; }
// 删掉旧的 evidence.json 后再采文件摘要，避免把自身写进去造成循环散列不匹配
const evidencePath = path.join(output, 'evidence.json');
if (fs.existsSync(evidencePath)) fs.unlinkSync(evidencePath);
const linkedFiles = nativeEvidenceFiles(root, output, [buildPath, EXE]);
// 显示环境（environment.display / displayAfter）只留档：验收中途断开、重连远程桌面不作废整轮验收，
// 结论只看被测脚本自己的退出码与业务判定、产品源码前后一致、EXE 未被替换。
// 子集矩阵（环境里残留 ZIEDIT_MATRIX_ONLY 时 run-md-matrix 会只跑一部分并打印 PASS）不算整轮：信封直接判 FAIL，不要等到汇总那一步才被计数拦下。
const partial = data.partial === true;
const envelope = { kind, resumed: resume || undefined, verdict: result.status === 0 && data.verdict === true && !partial
    && sameProductSource(sourceBefore, sourceAfter) && exeSha256 === sha256(fs.readFileSync(EXE)),
  started: new Date(start).toISOString(), finished: new Date().toISOString(), durationMs: Date.now() - start,
  sourceBefore, sourceAfter, exe: EXE, exeSha256, environment, displayAfter, exitCode: result.status,
  ...(script === 'run-md-matrix.mjs' ? { matrix: data } : { summary: data }),
  files: linkedFiles, error: result.error ? String(result.error) : partial ? '子项只跑了一部分（环境里残留了缩窄范围的变量，如 ZIEDIT_MATRIX_ONLY / ZIEDIT_WINDOW_ONLY / ZIEDIT_NAV_ONLY），不是整轮验收' : undefined };
writeJson(evidencePath, envelope);
console.log(`${kind}: ${envelope.verdict ? 'PASS' : 'FAIL'} ${output}${partial ? '（子集不算整轮）' : ''}`);
process.exitCode = envelope.verdict ? 0 : 1;
