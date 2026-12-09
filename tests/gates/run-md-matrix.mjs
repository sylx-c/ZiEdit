// Markdown 原生验收矩阵运行器（支持按需子集 --only 与失败断点补跑 --resume，拒绝无意义的整轮重跑）
// 用法：
//   1) 定向只测指定项（日常开发快检）：
//      node tests/gates/run-md-matrix.mjs [outputDir] --only dense-500k,window-editing
//   2) 断点续跑 / 只重跑失败项（同 EXE 跳过已 PASS 的子项）：
//      node tests/gates/run-md-matrix.mjs [outputDir] --resume
//   3) 完整矩阵（仅限正式发布封板）：
//      node tests/gates/run-md-matrix.mjs [outputDir]
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { REPO_ROOT, RUN_DIR, EXE, readDisplayEnvironment, acquireGateLock } from './gate-lib.mjs';
import { resetGateState, mergeResumedResults, shouldCleanProfileOnRetry } from './gate-state.mjs';
import { axGrowthProblems } from './gate-criteria.mjs';
import { sameWebviewEnvironment } from '../../scripts/release-acceptance.mjs';

const rawArgs = process.argv.slice(2);
let outputArg = null;
let onlyFilter = process.env.ZIEDIT_MATRIX_ONLY ?? '';
let resume = false;
for (let i = 0; i < rawArgs.length; i++) {
  const arg = rawArgs[i];
  if (arg === '--resume') resume = true;
  else if (arg === '--only') onlyFilter = rawArgs[++i] ?? '';
  else if (arg.startsWith('--only=')) onlyFilter = arg.slice('--only='.length);
  else if (!arg.startsWith('--') && !outputArg) outputArg = arg;
}
const onlySet = new Set(onlyFilter.split(',').map(s => s.trim()).filter(Boolean));
const shouldRunItem = name => onlySet.size === 0 || onlySet.has(name);

// 主机保护：矩阵全程独占本机串行锁（子门禁经环境变量直接放行），每个子门禁受墙钟上限约束。
const releaseLock = await acquireGateLock('markdown matrix');
process.env.ZIEDIT_GATE_LOCK_HELD = '1';
const WALL_CLOCK_MS = Number(process.env.ZIEDIT_GATE_TIMEOUT_MS ?? 20 * 60000);
/** 子门禁之间的回收间隔：让前一个应用的 WebView2 子进程树退出、GPU 缓存回收，下一个子门禁在干净环境里起跑（依据见 run() 末尾的实测）。 */
const SETTLE_MS = Number(process.env.ZIEDIT_GATE_SETTLE_MS ?? 4000);
/** 冷 / 热轮标识（由 run-release-native 传入）：热轮补跑时保留浏览器 profile，见 shouldCleanProfileOnRetry。 */
const matrixKind = String(process.env.ZIEDIT_GATE_MATRIX_KIND ?? '');

const output = path.resolve(outputArg ?? path.join(RUN_DIR, 'results/md-matrix'));
const corpus = path.join(RUN_DIR, 'corpus');
// 006 的 13 份语料 + 009 的 5 份（准入 4 MiB）：dense-2m / dense-4m、over-4m-plus1、mermaid-100k、single-line-500k
const names = ['mixed-100k', 'dense-500k', 'plain-1m', 'plain-100k', 'plain-400k', 'plain-2m', 'plain-4m',
  'repeated-6001', 'single-heading-tail', 'metadata', 'single-code-1m', 'single-js-400k', 'single-table-400k',
  'dense-2m', 'dense-4m', 'over-4m-plus1', 'mermaid-100k', 'single-line-500k'];

for (const name of names) {
  if (shouldRunItem(name) && !fs.existsSync(path.join(corpus, name + '.md'))) {
    throw new Error('Missing corpus: ' + name);
  }
}
if (!fs.existsSync(EXE)) throw new Error('Native application not built: ' + EXE);
const currentExeSha256 = crypto.createHash('sha256').update(fs.readFileSync(EXE)).digest('hex');

fs.mkdirSync(output, { recursive: true });
const matrixFile = path.join(output, 'matrix.json');
let priorResultsByKey = new Map();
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
  partial: onlySet.size > 0 || !!process.env.ZIEDIT_WINDOW_ONLY || (process.env.ZIEDIT_NAV_ONLY !== undefined && process.env.ZIEDIT_NAV_ONLY !== 'all'),
  ...(onlySet.size > 0 ? { filter: [...onlySet] } : {}),
  resumed: resume && priorResultsByKey.size > 0,
  exeSha256: currentExeSha256,
  // 显示环境：只在矩阵首尾各读一次留档，刷新率 / 分辨率 / 缩放中途变化（如远程桌面断开重连）
  // 只作诊断记录（displayChanged / 子项 webviewChanged），不再否决任何子项或整轮——计时类判据已按帧节律归一，
  // 否决一律走与刷新率无关的确定性断言。
  display: await readDisplayEnvironment(),
  webviewEnvironment: priorWebviewEnv,
  results: [],
  axGrowth: [],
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

for (const name of names) await run(name, 'gate-md-surfaces.mjs', report => [path.join(corpus, name + '.md'), report]);
// 辅助树规模与可见区域成正比、不随文档体量增长
for (const mode of ['preview', 'wysiwyg', 'source']) {
  const measured = matrix.results.filter(result => names.includes(result.name) && /^(plain|dense)-/.test(result.name))
    .map(result => ({ name: result.name, bytes: result.bytes, axNodes: result.modes?.find(item => item.mode === mode)?.axNodes }))
    .filter(sample => Number.isFinite(sample.axNodes));
  if (measured.length >= 2) matrix.axGrowth.push({ mode, problems: axGrowthProblems(measured), samples: measured });
}
await run('position', 'gate-scroll-position.mjs', () => []);
await run('editing', 'gate-md-editing.mjs', report => [report]);
await run('navigation', 'gate-md-navigation.mjs', report => [path.join(corpus, 'navigation-headings.md'), report]);
await run('early-input', 'gate-md-early-input.mjs', report => [path.join(corpus, 'dense-500k.md'), report]);
await run('consistency', 'gate-md-consistency.mjs', report => [report]);
for (const name of ['mixed-100k', 'dense-500k']) await run('ir-' + name, 'gate-ir-scroll.mjs', report => [path.join(corpus, name + '.md'), report]);
await run('window', 'gate-md-window.mjs', report => [report]);
await run('math-worker', 'gate-md-math-worker.mjs', report => [report]);
await run('window-editing', 'gate-md-window-editing.mjs', report => [report]);
if (process.env.ZIEDIT_GATE_BEFORE_EXE) for (const name of ['plain-1m', 'mixed-100k'])
  await run('before-' + name, 'gate-md-surfaces.mjs', report => [path.join(corpus, name + '.md'), report], true);

matrix.axGrowthProblems = matrix.axGrowth.flatMap(group => group.problems.map(problem => `${group.mode}: ${problem}`));
matrix.verdict = matrix.results.length > 0
  && matrix.results.filter(result => !result.before).every(result => result.verdict)
  && matrix.axGrowthProblems.length === 0;
// 首尾显示环境与中途 WebView 环境的变化只留档：整轮结论已由各子项自己的判定给出，这里不再改判。
matrix.displayEnd = await readDisplayEnvironment();
matrix.displayChanged = JSON.stringify(matrix.display) !== JSON.stringify(matrix.displayEnd)
  || matrix.results.some(result => result.webviewChanged)
  || (matrix.results.some(r => r.webviewEnvironments?.length) && !matrix.webviewEnvironment);
save();
process.exitCode = matrix.verdict ? 0 : 1;
