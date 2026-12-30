// Markdown 原生验收矩阵运行器（支持按模式拆分 --mode perf|functional|all、核心/全量语料档位、子集 --only 与断点补跑 --resume）
// 用法：
//   1) 定向只测指定项（日常开发快检）：
//      node tests/gates/run-md-matrix.mjs [outputDir] --only dense-500k,window-editing
//   2) 冷/热性能子集（补丁版默认 8 份核心边界语料；大版本加 --full-corpus 跑 18 份全量）：
//      node tests/gates/run-md-matrix.mjs [outputDir] --mode perf [--full-corpus]
//   3) 功能与布局子集（仅跑 1 轮，不随冷热翻倍）：
//      node tests/gates/run-md-matrix.mjs [outputDir] --mode functional
//   4) 断点续跑 / 只重跑失败项（同 EXE 跳过已 PASS 的子项）：
//      node tests/gates/run-md-matrix.mjs [outputDir] --mode perf --resume
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { REPO_ROOT, RUN_DIR, EXE, PORT, GATE_ENV_CONTRACT, readDisplayEnvironment, acquireGateLock, ensure60HzDisplay } from './gate-lib.mjs';
import { resetGateState, mergeResumedResults, shouldCleanProfileOnRetry } from './gate-state.mjs';
import { axGrowthProblems } from './gate-criteria.mjs';
import { sameWebviewEnvironment } from '../../scripts/release-acceptance.mjs';

const rawArgs = process.argv.slice(2);
let outputArg = null;
let onlyFilter = process.env.ZIEDIT_MATRIX_ONLY ?? '';
let resume = false;
let mode = 'all'; // 'perf' | 'functional' | 'all'
let fullCorpus = process.env.ZIEDIT_FULL_CORPUS === '1';
for (let i = 0; i < rawArgs.length; i++) {
  const arg = rawArgs[i];
  if (arg === '--resume') resume = true;
  else if (arg === '--full-corpus') fullCorpus = true;
  else if (arg === '--mode') mode = rawArgs[++i] ?? 'all';
  else if (arg.startsWith('--mode=')) mode = arg.slice('--mode='.length);
  else if (arg === '--only') onlyFilter = rawArgs[++i] ?? '';
  else if (arg.startsWith('--only=')) onlyFilter = arg.slice('--only='.length);
  else if (!arg.startsWith('--') && !outputArg) outputArg = arg;
}
if (!['perf', 'functional', 'all'].includes(mode)) throw new Error(`Unknown --mode: ${mode} (expected perf | functional | all)`);
const onlySet = new Set(onlyFilter.split(',').map(s => s.trim()).filter(Boolean));
const shouldRunItem = name => onlySet.size === 0 || onlySet.has(name);
const runPerf = mode === 'perf' || mode === 'all';
const runFunctional = mode === 'functional' || mode === 'all';

// 主机保护：矩阵全程独占本机串行锁（子门禁经环境变量直接放行），每个子门禁受墙钟上限约束。
await acquireGateLock('markdown matrix');
const displayPreflight = await ensure60HzDisplay();
process.env.ZIEDIT_GATE_LOCK_HELD = '1';
process.env[GATE_ENV_CONTRACT.cdpPort] ??= String(PORT);
process.env[GATE_ENV_CONTRACT.belowNormal] ??= '1';
const WALL_CLOCK_MS = Number(process.env.ZIEDIT_GATE_TIMEOUT_MS ?? 20 * 60000);
/** 子门禁之间的回收间隔：让前一个应用的 WebView2 子进程树退出、GPU 缓存回收，下一个子门禁在干净环境里起跑（依据见 run() 末尾的实测）。 */
const SETTLE_MS = Number(process.env.ZIEDIT_GATE_SETTLE_MS ?? 4000);
/** 冷 / 热轮标识（由 run-release-native 传入）：热轮补跑时保留浏览器 profile，见 shouldCleanProfileOnRetry。 */
const matrixKind = String(process.env.ZIEDIT_GATE_MATRIX_KIND ?? '');

const output = path.resolve(outputArg ?? path.join(RUN_DIR, 'results/md-matrix'));
const corpus = path.join(RUN_DIR, 'corpus');
// 核心代表语料（8 份）：覆盖混合、中量密集、4 MiB 准入边界、超限源码回退、巨表、大代码块、图表与超长单行，
// 其中 dense-500k 与 dense-4m 跨体量构成辅助树增长校验（axGrowth）的最小有效样本对。
const CORE_CORPORA = [
  'mixed-100k', 'dense-500k', 'dense-4m', 'over-4m-plus1',
  'single-table-400k', 'single-js-400k', 'mermaid-100k', 'single-line-500k',
];
// 全量语料（18 份，大版本 --full-corpus 开启）：在核心 8 份基础上补齐全部纯文本与中间体量档位。
const FULL_CORPORA = [
  'mixed-100k', 'dense-500k', 'plain-1m', 'plain-100k', 'plain-400k', 'plain-2m', 'plain-4m',
  'repeated-6001', 'single-heading-tail', 'metadata', 'single-code-1m', 'single-js-400k', 'single-table-400k',
  'dense-2m', 'dense-4m', 'over-4m-plus1', 'mermaid-100k', 'single-line-500k',
];
const names = runPerf ? (fullCorpus ? FULL_CORPORA : CORE_CORPORA) : [];
const corpusSet = fullCorpus ? 'full' : 'core';

for (const name of names) {
  if (shouldRunItem(name) && !fs.existsSync(path.join(corpus, name + '.md'))) {
    throw new Error('Missing corpus: ' + name);
  }
}
if (runFunctional) {
  const reqFunctional = [
    ['navigation', 'navigation-headings.md'],
    ['early-input', 'dense-500k.md'],
    ['ir-dense-500k', 'dense-500k.md'],
  ];
  for (const [item, file] of reqFunctional) {
    if (shouldRunItem(item) && !fs.existsSync(path.join(corpus, file))) {
      throw new Error('Missing corpus: ' + file);
    }
  }
}
if (!fs.existsSync(EXE)) throw new Error('Native application not built: ' + EXE);
const currentExeSha256 = crypto.createHash('sha256').update(fs.readFileSync(EXE)).digest('hex');

fs.mkdirSync(output, { recursive: true });
const matrixFile = path.join(output, 'matrix.json');
const priorResultsByKey = new Map();
let priorResults = [];
let priorWebviewEnv = null;
if (resume && fs.existsSync(matrixFile)) {
  try {
    const prev = JSON.parse(fs.readFileSync(matrixFile, 'utf8'));
    priorWebviewEnv = prev.webviewEnvironment ?? null;
    priorResults = Array.isArray(prev.results) ? prev.results : [];
    for (const item of prev.results ?? []) {
      const key = `${item.before ? 'before:' : ''}${item.name}`;
      if (item.verdict === true && (!item.sha256 || item.sha256 === currentExeSha256)) {
        priorResultsByKey.set(key, item);
      }
    }
  } catch {}
}

const matrix = {
  verdict: false,
  mode,
  corpusSet: runPerf ? corpusSet : undefined,
  partial: onlySet.size > 0 || !!process.env.ZIEDIT_WINDOW_ONLY || (process.env.ZIEDIT_NAV_ONLY !== undefined && process.env.ZIEDIT_NAV_ONLY !== 'all'),
  ...(onlySet.size > 0 ? { filter: [...onlySet] } : {}),
  resumed: resume && priorResultsByKey.size > 0,
  exeSha256: currentExeSha256,
  displayPreflight,
  // 显示环境硬性一致性判据：矩阵首尾各采集一次，运行期间显示刷新率 / 分辨率 / 缩放或 WebView GPU 变化直接否决整轮。
  display: await readDisplayEnvironment(),
  displayEnd: /** @type {any} */ (null),
  displayChanged: false,
  displayChangeReason: /** @type {string | null} */ (null),
  currentState: /** @type {any} */ (null),
  webviewEnvironment: priorWebviewEnv,
  results: [],
  axGrowth: [],
  axGrowthProblems: /** @type {string[]} */ ([]),
};
// 落盘时把上一轮已 PASS、本轮还没轮到的子项一并写出：补跑途中被打断（Ctrl+C、休眠、崩溃），磁盘上仍是完整清单，
// 下一次 --resume 不会把它们全部重跑（只写「本轮已处理」的话，最慢的尾段门禁会被反复陪跑）
const save = () => fs.writeFileSync(matrixFile, JSON.stringify({ ...matrix, results: mergeResumedResults(matrix.results, priorResults, new Set(priorResultsByKey.keys())) }, null, 2));

function cleanProfileForRetry(name, script) {
  const profileRoot = process.env.ZIEDIT_GATE_PROFILE_ROOT;
  if (!profileRoot || !fs.existsSync(profileRoot)) return;
  if (script === 'gate-md-surfaces.mjs') {
    const p = path.join(profileRoot, 'surfaces-' + name + '.md');
    if (fs.existsSync(p)) fs.rmSync(p, { recursive: true, force: true });
  }
}

async function run(name, script, args, before = false) {
  if (!shouldRunItem(name)) return;
  const key = `${before ? 'before:' : ''}${name}`;
  const cached = priorResultsByKey.get(key);
  if (cached) {
    console.log('SKIP (already PASS) ' + name);
    matrix.results.push(cached);
    save();
    return;
  }
  // 补跑前要不要清掉这一项的浏览器 profile：冷轮清（干净 profile 语义）；热轮保留（清掉就成了冷启动，见 shouldCleanProfileOnRetry）
  const retriedWarmProfile = resume && matrixKind === 'markdown-warm' && script === 'gate-md-surfaces.mjs';
  if (resume && shouldCleanProfileOnRetry(matrixKind, script)) cleanProfileForRetry(name, script);
  console.log('START ' + name + ' ' + new Date().toISOString());
  const report = path.join(output, name + '.json'), log = fs.openSync(path.join(output, name + '.log'), 'w');
  let exitCode;
  try {
    const config = JSON.parse(fs.readFileSync(path.join(RUN_DIR, 'native-gate-build/src-tauri/tauri.conf.json'), 'utf8'));
    const state = resetGateState(config.identifier, RUN_DIR);
    matrix.currentState = state;
    exitCode = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [path.join(REPO_ROOT, 'tests/gates', script), ...args(report)], {
        cwd: REPO_ROOT, env: { ...process.env, ZIEDIT_GATE_EXE: before ? process.env.ZIEDIT_GATE_BEFORE_EXE : EXE },
        windowsHide: true, stdio: ['ignore', log, log],
      });
      const timer = setTimeout(() => spawn('taskkill', ['/F', '/T', '/PID', String(child.pid)], { stdio: 'ignore', windowsHide: true })
        .once('close', () => resolve(1)), WALL_CLOCK_MS);
      child.once('exit', code => { clearTimeout(timer); resolve(code); });
      child.once('error', error => { clearTimeout(timer); reject(error); });
    });
    if (script === 'gate-scroll-position.mjs') fs.copyFileSync(path.join(RUN_DIR, 'results/gate-scroll-position.json'), report);
    const data = JSON.parse(fs.readFileSync(report, 'utf8'));
    // WebView 的 GPU 与缩放是否变过：只记录（各子门禁报告里的 environment 字段），不参与判定；窗口客户区允许 ±16px 边框浮动
    const environments = data.environment ? [data.environment] : (data.rounds ?? []).map(round => round.environment).filter(Boolean);
    let webviewChanged = false;
    for (const environment of environments) {
      const actual = { scale: environment.scale, gpu: environment.gpu, width: environment.width, height: environment.height, userAgent: environment.userAgent };
      if (!actual.gpu || !Number.isFinite(actual.scale) || actual.scale <= 0) { webviewChanged = true; continue; }
      if (!matrix.webviewEnvironment) matrix.webviewEnvironment = actual;
      else if (!sameWebviewEnvironment(actual, matrix.webviewEnvironment)) webviewChanged = true;
    }
    // 子项只看自己的退出码与业务判定：显示环境 / WebView 环境的变化不把已通过的子项改判为失败
    matrix.results.push({ name, before, exitCode, webviewChanged,
      ...(retriedWarmProfile ? { retriedWarmProfile: true } : {}),
      webviewEnvironments: environments,
      verdict: exitCode === 0 && data.verdict === true,
      report, sha256: data.sha256 ?? data.exeSha256 ?? currentExeSha256, firstReadableMs: data.firstReadableMs, bytes: data.bytes, pmLimitBytes: data.pmLimitBytes,
      ir: data.summary, failReasons: data.checks?.filter(check => check.pass === false).map(check => check.name) ?? data.rounds?.[0]?.failReasons,
      modes: data.modes?.map(mode => ({ mode: mode.mode, frames: mode.interactionFrames,
        settleFrames: mode.frames, responseP95: mode.responseP95, drift: mode.settle?.maxDrift, failures: mode.failures,
        axNodes: mode.ax?.axNodes, axReadMs: mode.ax?.axReadMs })),
      errors: data.errors ?? data.fatal });
  } catch (error) { matrix.results.push({ name, before, exitCode, verdict: false, error: String(error) }); }
  finally { fs.closeSync(log); save(); }
  console.log(JSON.stringify(matrix.results.at(-1)));
  // 子门禁之间留出回收间隔：前一个进程树刚被结束就起下一个，WebView2 的 GPU / 渲染子进程还没回收完，
  // 矩阵尾段的计时类读数会被整体拖慢（实测：同一语料首笔滚轮单跑 31–33ms，矩阵第 15 份时 304–306ms；
  // 紧跟冷矩阵跑的热矩阵还会读到 2px 抖动的窗口尺寸）。这不是判据问题，是让每个子门禁都在同样的环境里起跑。
  await new Promise(resolve => setTimeout(resolve, SETTLE_MS));
}

if (runPerf) {
  for (const name of names) await run(name, 'gate-md-surfaces.mjs', report => [path.join(corpus, name + '.md'), report]);
  // 辅助树规模与可见区域成正比、不随文档体量增长
  for (const m of ['preview', 'wysiwyg', 'source']) {
    const measured = matrix.results.filter(result => names.includes(result.name) && /^(plain|dense)-/.test(result.name))
      .map(result => ({ name: result.name, bytes: result.bytes, axNodes: result.modes?.find(item => item.mode === m)?.axNodes }))
      .filter(sample => Number.isFinite(sample.axNodes));
    if (measured.length >= 2) matrix.axGrowth.push({ mode: m, problems: axGrowthProblems(measured), samples: measured });
  }
}
if (runFunctional) {
  await run('position', 'gate-scroll-position.mjs', () => []);
  await run('editing', 'gate-md-editing.mjs', report => [report]);
  await run('navigation', 'gate-md-navigation.mjs', report => [path.join(corpus, 'navigation-headings.md'), report]);
  await run('early-input', 'gate-md-early-input.mjs', report => [path.join(corpus, 'dense-500k.md'), report]);
  await run('consistency', 'gate-md-consistency.mjs', report => [report]);
  await run('ir-dense-500k', 'gate-ir-scroll.mjs', report => [path.join(corpus, 'dense-500k.md'), report]);
  await run('window', 'gate-md-window.mjs', report => [report]);
  await run('math-worker', 'gate-md-math-worker.mjs', report => [report]);
  await run('window-editing', 'gate-md-window-editing.mjs', report => [report]);
}
if (runPerf && process.env.ZIEDIT_GATE_BEFORE_EXE) for (const name of ['dense-500k', 'mixed-100k'])
  await run('before-' + name, 'gate-md-surfaces.mjs', report => [path.join(corpus, name + '.md'), report], true);

matrix.axGrowthProblems = matrix.axGrowth.flatMap(group => group.problems.map(problem => `${group.mode}: ${problem}`));
// 60Hz 硬性显示环境一致性判据：矩阵运行期间物理显示或 WebView 环境发生变化时，整轮判为 FAIL。
matrix.displayEnd = await readDisplayEnvironment();
matrix.displayChanged = JSON.stringify(matrix.display) !== JSON.stringify(matrix.displayEnd)
  || matrix.results.some(result => result.webviewChanged)
  || (matrix.results.some(r => r.webviewEnvironments?.length) && !matrix.webviewEnvironment);
if (matrix.displayChanged) {
  matrix.displayChangeReason = '矩阵运行期间显示环境或 WebView GPU/缩放发生变化（60Hz 硬性一致性否决）';
}
matrix.verdict = matrix.results.length > 0
  && matrix.results.filter(result => !result.before).every(result => result.verdict)
  && matrix.axGrowthProblems.length === 0
  && !matrix.displayChanged;
save();
process.exitCode = matrix.verdict ? 0 : 1;
