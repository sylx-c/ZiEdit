// run-all.mjs — CDP 门禁统一入口：串行跑指定门禁集，汇总各 verdict 出总表 JSON
// 用法: node tests/gates/run-all.mjs [门禁...] [--corpus <md>] [--out <dir>] [其他 -- 旗标透传给各门禁]
//   门禁集：ac36 | arrow | scroll | ir-scroll | md-surfaces | md-structure | walk-f（默认全跑这七项；writing 等另见 GATE_DEFS）
//   --corpus：语料路径（默认 RUN_DIR/corpus/dense-500k.md，需先 node tests/gates/gen-corpus.mjs 生成）
//   --out   ：结果目录（默认 RUN_DIR/results），总表写 <out>/run-all-summary.json
//   其余 -- 开头参数原样透传（如 --enrich 给 scroll、--human 给 phys-ab）
// 约定：单门禁失败不中断后续；任一失败/异常最终退出码非 0。构建与运行前置见 README（隔离构建 + 语料再成）。
// 不自动生成语料/构建：语料体积大不入库（体检预算），构建归操作者（见 prepare-gate-build.mjs）。
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { RUN_DIR, EXE, PORT, GATE_ENV, GATE_BUDGET, GATE_ENV_CONTRACT, acquireGateLock, ensure60HzDisplay } from './gate-lib.mjs';
import { resetGateState } from './gate-state.mjs';

// 主机保护：门禁集独占本机串行锁（子门禁经环境变量直接放行）；每道门禁有墙钟上限，到点杀掉
// 脚本及其应用进程树并如实记失败——卡死的门禁不许无限期占着开发者的机器。
const WALL_CLOCK_MS = { writing: 45 * 60000, 'writing-smoke': 10 * 60000, default: Number(process.env.ZIEDIT_GATE_TIMEOUT_MS ?? 30 * 60000) };
// 墙钟上限必须是一个合法的毫秒数：非法值会让定时器立即到期，把每道门禁都判成超时
for (const [id, limit] of Object.entries(WALL_CLOCK_MS)) {
  if (!Number.isFinite(limit) || limit < 60000 || limit > 2147483647) throw new Error(`墙钟上限不合法（${id}）：${process.env.ZIEDIT_GATE_TIMEOUT_MS}，须为 60000–2147483647 的毫秒数`);
}

const GATES_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_SET = ['ac36', 'arrow', 'scroll', 'ir-scroll', 'md-surfaces', 'md-structure', 'walk-f'];
const GATE_DEFS = {
  'release-formats': { script: 'gate-release-behavior.mjs', out: 'release-formats.json', corpus: false },
  'release-resources': { script: 'gate-release-behavior.mjs', out: 'release-resources.json', corpus: false, args: ['--resources'] },
  'recovery': { script: 'gate-recovery.mjs', out: 'recovery.json', corpus: false },
  // 远程图片默认拒绝 + 每文档一次提示：真实界面门禁（隔离配置，经单实例转交打开第二 / 第三份文档），报告里 checks[] 逐项 pass
  'remote-images': { script: 'gate-remote-images.mjs', out: 'remote-images.json', corpus: false },
  'office-smoke': { script: 'gate-office-smoke.mjs', out: 'office-smoke.json', corpus: false },
  // md-editing：run-release-native 的 data-safety 集合仍点名
  // 本门禁，移除定义会使发布验收以「未知门禁」exit 1 中断。主语料自建；巨表语料
  // 依赖 gen-md-surfaces-corpus.mjs（corpus:true 让缺失走 fail-fast 提示）
  'md-editing': { script: 'gate-md-editing.mjs', out: 'md-editing.json', corpus: true, defaultCorpus: 'single-table-400k.md' },
  'md-navigation': { script: 'gate-md-navigation.mjs', out: 'md-navigation.json', corpus: true, defaultCorpus: 'navigation-headings.md' },
  'md-surfaces': { script: 'gate-md-surfaces.mjs', out: 'md-surfaces.json', corpus: true },
  'md-structure': { script: 'gate-md-structure.mjs', out: 'md-structure.json', corpus: false },
  'ac36':     { script: 'stress/native-gate-ac36.mjs',   out: 'native-gate-ac36.json',   corpus: true },
  'arrow':    { script: 'gate-batch1-arrow.mjs',         out: 'gate-batch1-arrow.json',  corpus: true },
  'scroll':   { script: 'gate-batch1-scroll.mjs',        out: 'gate-batch1-scroll.json', corpus: true },
  'ir-scroll': { script: 'gate-ir-scroll.mjs',           out: 'gate-ir-scroll.json',     corpus: true },
  'phys-ab':  { script: 'gate-batch1-physical-ab.mjs',   out: 'gate-batch1-physical-ab.json', corpus: true },
  'walk-f':   { script: 'gate-walk-f.mjs',               out: 'gate-walk-f.json',        corpus: true },
  'writing-smoke': { script: 'native-writing-20min-r2.mjs', out: 'native-writing-smoke.json', corpus: false, env: { ZIEDIT_WRITING_MINUTES: '3' } }, // 补丁版 3 分钟写作冒烟
  'writing':  { script: 'native-writing-20min-r2.mjs',   out: 'native-writing-20min.json', corpus: false }, // 里程碑 20 分钟长稳写作
};

const argv = process.argv.slice(2);
const passThrough = [];
let corpusArg = null, outDirArg = null;
const selected = [];
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a === '--corpus') corpusArg = argv[++i];
  else if (a === '--out') outDirArg = argv[++i];
  else if (a.startsWith('--')) passThrough.push(a);
  else selected.push(a);
}
const gateIds = selected.length ? selected : DEFAULT_SET;
const unknown = gateIds.filter(g => !GATE_DEFS[g]);
if (unknown.length) { console.error(`未知门禁: ${unknown.join(', ')}（可选: ${Object.keys(GATE_DEFS).join(' | ')}）`); process.exit(1); }
if (passThrough.length) console.log(`旗标透传: ${passThrough.join(' ')}（注意：对所有门禁生效）`);

const corpusName = corpusArg && /^[\w-]+$/.test(corpusArg) ? path.join(RUN_DIR, 'corpus', `${corpusArg}.md`) : corpusArg;
const corpus = path.resolve(corpusName || path.join(RUN_DIR, 'corpus', GATE_ENV === 'soft' ? 'mixed-100k.md' : 'dense-500k.md'));
const outDir = path.resolve(outDirArg || path.join(RUN_DIR, 'results'));
fs.mkdirSync(outDir, { recursive: true });

// —— 前置检查（fail-fast，不自动补救）——
if (!fs.existsSync(EXE)) {
  console.error(`exe 不存在: ${EXE}\n先做隔离构建（README「隔离构建」节 / prepare-gate-build.mjs），或用环境变量 ZIEDIT_GATE_EXE 指定既有 exe。`);
  process.exit(1);
}
const corpusFor = def => !corpusArg && def.defaultCorpus ? path.join(RUN_DIR, 'corpus', def.defaultCorpus) : corpus;
await acquireGateLock(`gate set: ${gateIds.join(',')}`);
await ensure60HzDisplay();
process.env.ZIEDIT_GATE_LOCK_HELD = '1';
process.env[GATE_ENV_CONTRACT.cdpPort] ??= String(PORT);
process.env[GATE_ENV_CONTRACT.belowNormal] ??= '1';
/** 每项门禁从空会话开始。上一道门禁若带着标签结束，会话文件里留有旧标签：下一道启动时先恢复它们，
 *  共用的 reloadApp 见「已有标签」立刻重载，早于本次启动文档入会话——门禁会在错误的文档上跑完并给出结论。
 *  只对隔离构建生效（非隔离构建没有可重置的隔离数据目录）。 */
function resetBetweenGates() {
  const configFile = path.join(RUN_DIR, 'native-gate-build/src-tauri/tauri.conf.json');
  if (!fs.existsSync(configFile)) return;
  const config = JSON.parse(fs.readFileSync(configFile, 'utf8'));
  if (/^dev\.ziedit\.gates\.r[0-9a-f]{12}$/.test(config.identifier ?? '')) resetGateState(config.identifier, RUN_DIR);
}
for (const id of gateIds) if (GATE_DEFS[id].corpus && !fs.existsSync(corpusFor(GATE_DEFS[id]))) {
  console.error(`语料不存在: ${corpusFor(GATE_DEFS[id])}\n先生成语料: node tests/gates/gen-corpus.mjs 和 gen-md-surfaces-corpus.mjs（或 --corpus 指定既有语料）。`);
  process.exit(1);
}

// 从结果 JSON 提取 verdict 与人读失败原因（各门禁结构略异，按字段优先级取）
function readVerdict(file) {
  let data = null;
  try { data = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return { verdict: false, failReasons: ['result JSON missing/unreadable'], data: null }; }
  const reasons = [];
  if (data.fatal) reasons.push('fatal: ' + String(data.fatal).slice(0, 200));
  if (Array.isArray(data.criteria)) for (const c of data.criteria) if (!c.verdict) reasons.push(`${c.id}: ${(c.reasons || [])[0] ?? 'failed'}`);
  if (Array.isArray(data.rounds)) for (const r of data.rounds) if (r.failReasons?.length) reasons.push(`round${r.round}(${r.kind}): ${r.failReasons.join('; ')}`);
  if (Array.isArray(data.modes)) for (const mode of data.modes) for (const failure of mode.failures ?? []) reasons.push(`${mode.mode}: ${failure}`);
  if (Array.isArray(data.checks)) for (const check of data.checks) if (!check.pass) reasons.push(check.name ?? check.id ?? 'behavior check failed');
  if (Array.isArray(data.errors)) reasons.push(...data.errors.map(String));
  if (!reasons.length && data.verdict !== true) reasons.push('verdict false (no reasons recorded)');
  return { verdict: data.verdict === true && reasons.length === 0, failReasons: reasons, data };
}

const summary = { started: new Date().toISOString(), exe: EXE, corpus, environment: GATE_ENV, budgets: GATE_BUDGET, gates: [] };
for (const id of gateIds) {
  const def = GATE_DEFS[id];
  const outFile = path.join(outDir, def.out);
  const cmdArgs = [path.join(GATES_DIR, def.script), ...(def.corpus ? [corpusFor(def)] : []), outFile, ...(def.args ?? []), ...passThrough];
  const rec = { id, script: def.script, cmd: `node ${path.relative(process.cwd(), cmdArgs[0])} ${cmdArgs.slice(1).map(a => path.isAbsolute(a) ? path.relative(process.cwd(), a) : a).join(' ')}`, out: outFile, started: new Date().toISOString() };
  summary.gates.push(rec);
  console.log(`\n===== [${id}] ${rec.cmd}\n`);
  resetBetweenGates();
  const t0 = Date.now();
  try {
    const code = await new Promise(resolve => {
      const child = spawn(process.execPath, cmdArgs, { stdio: 'inherit', env: def.env ? { ...process.env, ...def.env } : process.env });
      const limit = WALL_CLOCK_MS[id] ?? WALL_CLOCK_MS.default;
      const timer = setTimeout(() => {
        rec.timedOut = true;
        console.error(`[${id}] 超过墙钟上限 ${Math.round(limit / 1000)}s，终止门禁进程树`);
        // 子进程树里还有门禁启动的应用与 WebView2：只杀脚本会留下应用占着端口与 profile。
        spawn('taskkill', ['/F', '/T', '/PID', String(child.pid)], { stdio: 'ignore', windowsHide: true })
          .once('close', () => resolve(1));
        setTimeout(resolve, 5000).unref();
      }, limit);
      child.on('error', () => { clearTimeout(timer); resolve(1); });
      child.on('close', c => { clearTimeout(timer); resolve(c ?? 1); });
    });
    rec.exitCode = code;
    const v = readVerdict(outFile);
    rec.verdict = v.verdict && code === 0 && !rec.timedOut;
    rec.failReasons = v.failReasons;
    if (rec.timedOut) rec.failReasons = [`exceeded wall-clock limit (${Math.round((WALL_CLOCK_MS[id] ?? WALL_CLOCK_MS.default) / 1000)}s); process tree terminated`];
    if (v.verdict && code !== 0) rec.failReasons = [`verdict true 但退出码 ${code}`];
  } catch (e) {
    rec.exitCode = null;
    rec.verdict = false;
    rec.failReasons = ['spawn failed: ' + String(e.message || e)];
  }
  rec.durationMs = Date.now() - t0;
  rec.finished = new Date().toISOString();
  console.log(`[${id}] verdict=${rec.verdict ? 'PASS' : 'FAIL'} (${Math.round(rec.durationMs / 1000)}s)${rec.failReasons?.length ? '\n  ' + rec.failReasons.slice(0, 8).map(r => '- ' + r).join('\n  ') : ''}`);
}
summary.finished = new Date().toISOString();
summary.verdict = summary.gates.every(g => g.verdict);
const summaryFile = path.join(outDir, 'run-all-summary.json');
fs.writeFileSync(summaryFile, JSON.stringify(summary, null, 2));

console.log(`\n===== 总表 =====`);
for (const g of summary.gates) console.log(`${g.verdict ? 'PASS' : 'FAIL'}  ${g.id.padEnd(8)} exit=${g.exitCode} ${Math.round(g.durationMs / 1000)}s`);
console.log(`总判: ${summary.verdict ? 'PASS' : 'FAIL'}；总表: ${summaryFile}`);
process.exitCode = summary.verdict ? 0 : 1;
