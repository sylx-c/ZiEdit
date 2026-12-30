// 运行一次正式发布验收并绑定产品源码、隔离构建、实际 EXE、环境及所有报告文件。
// 支持 --resume 断点补跑失败子项，支持 --full-corpus 在大版本跑全量 18 份语料：
//   node tests/gates/run-release-native.mjs <markdown-cold|markdown-warm|markdown-functional|writing-smoke|writing-20min|data-safety|formats|resources|remote-images> <outDir> [--resume] [--full-corpus]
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
const fullCorpus = rawArgs.includes('--full-corpus');
const switchConsole = rawArgs.includes('--switch-console');
const KNOWN_FLAGS = new Set(['--resume', '--full-corpus', '--switch-console']);
const unknownFlags = rawArgs.filter(a => a.startsWith('--') && !KNOWN_FLAGS.has(a));
if (unknownFlags.length) {
  console.error(`未知参数：${unknownFlags.join(' ')}（支持 --resume / --full-corpus / --switch-console）`);
  process.exit(2);
}
const positional = rawArgs.filter(a => !a.startsWith('--'));
const [kind, outputArg] = positional;

// 职责清晰且去重：
//   markdown-cold / markdown-warm：仅跑冷/热性能语料（默认 8 份核心边界，--full-corpus 跑 18 份）；
//   markdown-functional：单轮运行 9 项与缓存无关的功能/窗口/一致性/公式门禁，不随冷热翻倍；
//   data-safety：聚焦崩溃恢复与持久化安全（不再重复跑已在 markdown-functional 中的编辑/导航）；
//   writing-smoke（3 分钟补丁冒烟）与 writing-20min（20 分钟大版本耐力压测）；
//   remote-images：远程图片默认拒绝 + 每文档一次提示的真实界面门禁（补丁与大版本都必过）。
const definitions = {
  'markdown-cold': ['run-md-matrix.mjs', '--mode', 'perf'],
  'markdown-warm': ['run-md-matrix.mjs', '--mode', 'perf'],
  'markdown-functional': ['run-md-matrix.mjs', '--mode', 'functional'],
  'writing-smoke': ['run-all.mjs', 'writing-smoke'],
  'writing-20min': ['run-all.mjs', 'writing'],
  'data-safety': ['run-all.mjs', 'recovery'],
  formats: ['run-all.mjs', 'release-formats'],
  resources: ['run-all.mjs', 'release-resources'],
  'remote-images': ['run-all.mjs', 'remote-images'],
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
    ...(script === 'run-all.mjs'
      ? [...args, '--out', output]
      : [output, ...args, ...(resume ? ['--resume'] : []), ...(fullCorpus && kind !== 'markdown-functional' ? ['--full-corpus'] : [])]),
  ];
  result = spawnSync(process.execPath, childArgs, { cwd: root, windowsHide: true,
    stdio: ['ignore', log, log], env: { ...process.env, ZIEDIT_GATE_EXE: EXE,
      // 显式确认切换本地 console 时转给子脚本：预检失败且会话未锁屏、仍是 RDP 才会执行 tscon
      ...(switchConsole ? { ZIEDIT_GATE_SWITCH_CONSOLE: '1' } : {}),
      // 矩阵据此区分冷 / 热轮：热轮补跑保留浏览器 profile（冷启动会改变被测语义）；functional 不复用冷/热轮 profile
      ...((kind === 'markdown-cold' || kind === 'markdown-warm') ? { ZIEDIT_GATE_PROFILE_ROOT: profileRoot, ZIEDIT_GATE_MATRIX_KIND: kind } : {}) } });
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
