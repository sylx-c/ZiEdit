// gate-lib.mjs — CDP 门禁脚本共享小工具（CDP 连接 / 挂载等待 / observer 注入 / 清理）
// 整备：① 路径不依赖 cwd——REPO_ROOT 经 import.meta.url 定位，脚本可从任意目录运行（约定从仓库根运行）；
//   ② 语料/结果/profile/构建产物统一落 RUN_DIR：由 ZIEDIT_GATE_RUN_DIR 指定，缺省是本地工作目录（见 scripts/work-dir.mjs）
//      下的 gates-run/——工作目录不入库；
//   ③ exe 路径可用环境变量 ZIEDIT_GATE_EXE 覆盖（默认指向 prepare-gate-build.mjs 的隔离构建产物）。
// 用法: import { REPO_ROOT, RUN_DIR, EXE, PORT, connectCDP, waitTargets, waitMounted, INIT_OBSERVERS, RAF_SAMPLER, clickFocus, killTree, percentile, median } from './gate-lib.mjs'
import os from 'node:os';
import crypto from 'node:crypto';
import path from 'node:path';
import fs from 'node:fs';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { workDir } from '../../scripts/work-dir.mjs';
import { evaluate60HzDisplayPreflight } from './gate-criteria.mjs';
const run = promisify(execFile);

export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
export const RUN_DIR = process.env.ZIEDIT_GATE_RUN_DIR ? path.resolve(process.env.ZIEDIT_GATE_RUN_DIR) : workDir('gates-run');
export const EXE = process.env.ZIEDIT_GATE_EXE ? path.resolve(process.env.ZIEDIT_GATE_EXE) : path.join(RUN_DIR, 'native-gate-build/src-tauri/target/release/ziedit.exe');
export const PORT = Number(process.env.ZIEDIT_GATE_CDP_PORT ?? 18430); // 经受控隔离门禁环境变量 ZIEDIT_GATE_CDP_PORT 启用本地回环调试端口，严禁源码篡改
export const FAST_DEV_PORT = 18431; // fast-dev 开发快检模式本地托管 dist/ 的回环端口（正式嵌入式构建不使用）
export const GATES_DIR = path.dirname(fileURLToPath(import.meta.url)); // 脚本自身目录（伴随资产定位）

/** 正式应用内建受控门禁环境变量契约（去特供化：不再通过正则篡改 Rust 源码或注入反节流浏览器开关）。 */
// 被测进程树的优先级口径。默认 BelowNormal（保护开发者的交互前台）；同会话有常驻后台负载（其它代理、浏览器）时，
// BelowNormal 的被测主线程会被抢占，滚轮响应放大 2–3 倍（同一二进制：安静时 40 ms，后台有负载时 100+ ms），
// 计时类门禁此时测到的是调度饥饿而不是应用时延。ZIEDIT_GATE_PRIORITY_CLASS=Normal 改为与应用层各进程同等调度。
const PRIORITY_CLASSES = new Set(['BelowNormal', 'Normal']);
export const GATE_PRIORITY_CLASS = process.env.ZIEDIT_GATE_PRIORITY_CLASS ?? 'BelowNormal';
if (!PRIORITY_CLASSES.has(GATE_PRIORITY_CLASS)) {
  throw new Error(`ZIEDIT_GATE_PRIORITY_CLASS must be one of ${[...PRIORITY_CLASSES].join(', ')} (got ${JSON.stringify(GATE_PRIORITY_CLASS)})`);
}
const appLowersItself = GATE_PRIORITY_CLASS === 'BelowNormal' ? '1' : '0';

export const GATE_ENV_CONTRACT = Object.freeze({
  cdpPort: 'ZIEDIT_GATE_CDP_PORT',
  configDir: 'ZIEDIT_GATE_CONFIG_DIR',
  configRootLegacy: 'ZIEDIT_GATE_CONFIG_ROOT',
  fastDevPort: 'ZIEDIT_GATE_FAST_DEV_PORT',
  windowTitle: 'ZIEDIT_GATE_WINDOW_TITLE',
  belowNormal: 'ZIEDIT_GATE_BELOW_NORMAL',
});

/**
 * 构造启动隔离门禁二进制所需的受控环境变量（仅开放本地回环 CDP 端口与隔离数据目录，绝不关闭正式包节流/遮挡调度）。
 * @param {{ profileDir?: string, configDir?: string, port?: number, extraEnv?: Record<string, string>, baseEnv?: NodeJS.ProcessEnv }} [opts]
 */
export function gateLaunchEnv({
  profileDir = '',
  configDir = profileDir ? `${profileDir}-config` : '',
  port = PORT,
  extraEnv = {},
  baseEnv = process.env,
} = {}) {
  let fastDev = false;
  try {
    const manifest = JSON.parse(fs.readFileSync(path.join(RUN_DIR, 'native-gate-build/gate-build.json'), 'utf8'));
    fastDev = manifest?.mode === 'fast-dev';
  } catch {}
  return {
    ...baseEnv,
    ...(profileDir ? { WEBVIEW2_USER_DATA_FOLDER: profileDir } : {}),
    ...(configDir ? {
      [GATE_ENV_CONTRACT.configDir]: configDir,
      [GATE_ENV_CONTRACT.configRootLegacy]: configDir,
    } : {}),
    [GATE_ENV_CONTRACT.cdpPort]: String(port),
    [GATE_ENV_CONTRACT.windowTitle]: 'ZiEdit Gates',
    [GATE_ENV_CONTRACT.belowNormal]: appLowersItself,
    ...(fastDev ? { [GATE_ENV_CONTRACT.fastDevPort]: String(FAST_DEV_PORT) } : {}),
    ...extraEnv,
  };
}

const MIME_TYPES = Object.freeze({
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.wasm': 'application/wasm',
  '.txt': 'text/plain; charset=utf-8',
});

/** 不托管 fast-dev 静态服务的入口脚本（按文件名、不分大小写——Windows 文件系统不分大小写）。两类：
 *  ① 用同步子进程（spawnSync）驱动门禁的运行器——子进程运行期间本进程事件循环停摆，托管了也永远不应答；
 *  ② 只借用常量或连接函数、从不启动应用的工具——用不着服务，也不该受端口占用的牵连。新增这两类脚本须登记在此。 */
const NOT_HOSTING = /^(?:prepare-gate-build|run-impacted|run-release-native|gen-corpus|gen-39|gen-md-surfaces-corpus|capture-website-assets)\.mjs$/i;
/**
 * 本进程是否托管 fast-dev 静态服务。不托管的只有三类，各自把端口留给真正会应答的进程：
 * vitest 单测进程——占住回环端口后，并行运行的原生门禁会复用这份服务，测试进程一退出门禁就取不到前端资源；
 * NOT_HOSTING 的两类脚本——门禁子进程各自托管。
 * 端口是固定的（devUrl 烤在隔离构建里），所以两个门禁进程不能并行：后起的会复用先起的服务，先起的退出后
 * 后起的取不到前端资源。门禁串行锁本来就禁止并行；被 ZIEDIT_GATE_LOCK_HELD 之类绕开时会出现这种「占用者中途退出」。
 */
export const hostsFastDevDistServer = (mainScript = process.argv[1], env = process.env) =>
  !env.VITEST && !NOT_HOSTING.test(path.basename(mainScript ?? ''));

const sha256 = data => crypto.createHash('sha256').update(data).digest('hex');
/** 本仓库当前构建的入口页散列：端口上的占用者必须拿出同一份，否则门禁测的就不是这份代码。 */
function localDistIndexHash() {
  const file = path.join(REPO_ROOT, 'dist', 'index.html');
  if (!fs.existsSync(file)) throw new Error(`本仓库尚无 dist/index.html（${path.relative(REPO_ROOT, file)}）：先构建前端，才能核对回环端口上的静态服务`);
  return sha256(fs.readFileSync(file));
}

/**
 * 回环端口已被别的进程占着时，核对占用者就是本仓库当前构建的前端：应答、/index.html 与本地构建逐字节一致。
 * 不满足就立刻带着原因失败——否则门禁应用在取不到前端资源上干等，最后只留一句挂载超时，看不出是托管方停摆；
 * 或者更糟：拿到另一个检出的前端照常跑完，测的根本不是这份代码。
 */
export async function assertDistServerServes(baseUrl, { timeoutMs = 5000, fetchImpl = fetch, expectedHash = localDistIndexHash() } = {}) {
  const notAnswering = error => new Error(`fast-dev 前端静态服务 ${baseUrl} 已被占用但不应答（${error?.cause?.code ?? error?.name ?? error}）：门禁应用取不到前端资源。`
    + '占用者多半是卡在同步子进程里的运行器或残留进程');
  let response, body;
  try {
    response = await fetchImpl(new URL('/index.html', baseUrl), { signal: AbortSignal.timeout(timeoutMs) });
    if (response.status === 200) body = Buffer.from(await response.arrayBuffer());
  } catch (error) {
    throw notAnswering(error); // 连不上、超时、应答了头却读不完正文：都是占用者停摆
  }
  if (response.status !== 200) {
    throw new Error(`fast-dev 前端静态服务 ${baseUrl} 的占用者应答异常（HTTP ${response.status}）：不是本量具托管的 dist`);
  }
  if (sha256(body) !== expectedHash) {
    throw new Error(`fast-dev 前端静态服务 ${baseUrl} 上应答的不是本仓库当前构建的前端（/index.html 散列不符）：`
      + '占用者多半是另一个检出或过期进程留下的服务。停掉它再跑——否则门禁测的不是这份代码');
  }
}

/**
 * 若当前 RUN_DIR 的隔离构建为 fast-dev 模式（开发期免 Rust 重编快检），在门禁拉起 EXE 之前启动回环静态服务托管 dist/。
 * 监听 unref() 不阻止门禁脚本自然退出；端口已被异步运行器（run-all / run-md-matrix）的父进程监听时（EADDRINUSE）直接复用。
 *
 * 谁托管见 hostsFastDevDistServer。用同步子进程驱动门禁的运行器一旦托管就是死服务（实证）：run-impacted.mjs
 * 为了清理陈旧 profile 导入了本模块，服务落在运行器进程里，它随后 spawnSync 跑每个门禁——子进程运行期间运行器的
 * 事件循环停摆，请求永远得不到应答；门禁子进程见端口已被占用直接复用，应用取不到前端资源，页面导航挂起，启动文档
 * 成不了标签，以挂载超时告负。同一门禁直接运行 30/30 通过，经运行器启动 10 秒等不到标签。
 */
async function ensureFastDevDistServer() {
  if (!hostsFastDevDistServer()) return;
  process.env[GATE_ENV_CONTRACT.cdpPort] ??= String(PORT);
  process.env[GATE_ENV_CONTRACT.windowTitle] ??= 'ZiEdit Gates';
  process.env[GATE_ENV_CONTRACT.belowNormal] ??= appLowersItself;
  const manifestFile = path.join(RUN_DIR, 'native-gate-build/gate-build.json');
  let mode = null;
  try { mode = JSON.parse(fs.readFileSync(manifestFile, 'utf8'))?.mode; } catch { return; }
  if (mode !== 'fast-dev') return;
  process.env[GATE_ENV_CONTRACT.fastDevPort] ??= String(FAST_DEV_PORT);
  const distRoot = path.resolve(REPO_ROOT, 'dist');
  const server = http.createServer((req, res) => {
    try {
      const reqUrl = new URL(req.url ?? '/', `http://127.0.0.1:${FAST_DEV_PORT}`);
      const pathname = decodeURIComponent(reqUrl.pathname === '/' ? '/index.html' : reqUrl.pathname);
      const target = path.resolve(distRoot, '.' + pathname);
      const rel = path.relative(distRoot, target);
      if (rel.startsWith('..') || path.isAbsolute(rel) || !fs.existsSync(target) || !fs.statSync(target).isFile()) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Not Found');
        return;
      }
      const mime = MIME_TYPES[path.extname(target).toLowerCase()] ?? 'application/octet-stream';
      res.writeHead(200, { 'Content-Type': mime, 'Cache-Control': 'no-store' });
      fs.createReadStream(target).pipe(res);
    } catch {
      res.writeHead(500);
      res.end('Internal Error');
    }
  });
  const hosting = await new Promise((resolve, reject) => {
    server.once('error', /** @param {NodeJS.ErrnoException} err */ err => {
      if (err.code === 'EADDRINUSE') resolve(false);
      else reject(err);
    });
    server.listen(FAST_DEV_PORT, '127.0.0.1', () => resolve(true));
  });
  server.unref();
  if (!hosting) await assertDistServerServes(`http://127.0.0.1:${FAST_DEV_PORT}`);
}
await ensureFastDevDistServer();

export const GATE_ENV = process.env.ZIEDIT_GATE_ENV || 'gpu';
if (!['gpu', 'soft'].includes(GATE_ENV)) throw new Error(`未知 ZIEDIT_GATE_ENV=${GATE_ENV}（须为 gpu|soft）`);
// 环境预算只作用于运行仪器，不改变键入时延分档或正确性判据。
export const GATE_BUDGET = Object.freeze({
  frameMultiplier: GATE_ENV === 'soft' ? 2 : 1,
  scrollLongtaskMs: GATE_ENV === 'soft' ? 200 : 100,
  arrowLongtaskMs: GATE_ENV === 'soft' ? 100 : 50,
  walkFrameMs: GATE_ENV === 'soft' ? 64 : 32,
  walkStableMs: GATE_ENV === 'soft' ? 1600 : 800,
});

// INIT 观测注入（longtask + long-animation-frame + error 收集；与 native-gate-ac36 同口径）
export const INIT_OBSERVERS = `
window.__gate = { longtasks: [], allLongtasks: [], loaf: [], errors: [] };
// 隔离原生门禁在应用脚本之前安装既有测试桥，使 PM 内核/文档身份可核对；生产窗口没有此对象。
window.__zieditTest ??= {};
window.addEventListener('error', e => window.__gate.errors.push(String(e.message)));
try { new PerformanceObserver(l => { for (const e of l.getEntries()) { const task = { start: Math.round(e.startTime), dur: Math.round(e.duration) }; window.__gate.longtasks.push(task); window.__gate.allLongtasks.push(task); } }).observe({ entryTypes: ['longtask'] }); } catch (e) {}
try { new PerformanceObserver(l => { for (const e of l.getEntries()) { const s = (e.scripts||[]).reduce((a,x)=>a+(x.duration||0),0); window.__gate.loaf.push({ start: Math.round(e.startTime), dur: Math.round(e.duration), script: Math.round(s) }); } }).observe({ entryTypes: ['long-animation-frame'] }); } catch (e) {}
`;

// ── 主机保护 ──
// 原生门禁在开发者的交互桌面上跑真实 WebView2。保护重点是限制「被测门禁进程树自身」失控，而不是勒索宿主机腾出 3GB 空闲内存：
//   ① 优先级：门禁应用及其 WebView2 子进程降到“低于正常”，前台程序与远程桌面优先；
//   ② 内存保护（精准管控被测进程树 + 宿主机极低水位兜底）：窗口化后单次门禁实际仅占 150–350MB；宿主机仅在可用物理内存
//      跌破 768MB 时等待、跌破 512MB 时紧急中止；若被测门禁进程树自身工作集突破 2048MB（内存泄漏/膨胀），立即终止被测进程树；
//   ③ 串行锁：同一时刻只允许一个门禁流程占用本机（构建、门禁集、诊断探针共用一把锁）；
//   ④ 墙钟上限由入口负责（run-all.mjs 按门禁计时），到点杀进程树并如实记失败。
// 被测进程树的优先级口径。默认 BelowNormal（保护开发者的交互前台）；同会话有常驻后台负载（其它代理、浏览器）时，
// BelowNormal 的被测主线程会被抢占，滚轮响应放大 2–3 倍（同一二进制：安静时 40 ms，后台有负载时 100+ ms），
// 计时类门禁此时测到的是调度饥饿而不是应用时延。ZIEDIT_GATE_PRIORITY_CLASS=Normal 改为与应用层各进程同等调度。
export const HOST_GUARD = Object.freeze({
  priorityClass: GATE_PRIORITY_CLASS,
  minFreeMemoryMB: Number(process.env.ZIEDIT_GATE_MIN_FREE_MB ?? 768),
  memoryWaitMs: Number(process.env.ZIEDIT_GATE_MEMORY_WAIT_MS ?? 30000),
  abortFreeMemoryMB: Number(process.env.ZIEDIT_GATE_ABORT_FREE_MB ?? 512),
  maxGateTreeMB: Number(process.env.ZIEDIT_GATE_MAX_TREE_MB ?? 2048),
});
export const freeMemoryMB = () => Math.round(os.freemem() / 1048576);

const LOCK_FILE = path.join(os.tmpdir(), 'ziedit-native-gate.lock');
const processAlive = pid => { try { process.kill(pid, 0); return true; } catch (error) { return error.code === 'EPERM'; } };
const releasedLocks = new Set();
/**
 * 串行锁：持有者进程退出后残留的锁自动清理；waitMs 内等不到就拒绝（不排队硬跑）。
 * 父流程（run-all / run-md-matrix / run-release-native）已持锁时，子门禁经 ZIEDIT_GATE_LOCK_HELD 直接放行。
 */
export async function acquireGateLock(label, { waitMs = 0 } = {}) {
  if (process.env.ZIEDIT_GATE_LOCK_HELD) return () => {};
  const started = Date.now();
  for (;;) {
    let handle;
    try {
      handle = fs.openSync(LOCK_FILE, 'wx');
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      let holder = null;
      try { holder = JSON.parse(fs.readFileSync(LOCK_FILE, 'utf8')); } catch {}
      if (Number.isInteger(holder?.pid) && holder.pid === process.pid) return () => {};
      if (!Number.isInteger(holder?.pid)) {
        // 读不出持有者 pid：要么持有者刚建好文件还没写完，要么它写到一半崩溃。新文件先等一等；
        // 过了宽限期仍读不出就按残留锁清理。绝不无锁放行——放行后两个流程会抢同一个被测端口。
        let ageMs = Infinity;
        try { ageMs = Date.now() - fs.statSync(LOCK_FILE).mtimeMs; } catch {}
        if (ageMs < 5000) { await sleep(300); continue; }
        const stale = `${LOCK_FILE}.stale-${process.pid}`;
        try { fs.renameSync(LOCK_FILE, stale); fs.unlinkSync(stale); } catch {}
        continue;
      }
      if (!processAlive(holder.pid)) {
        // 残留锁先原子改名再删：两个流程同时发现持有者已退出时，只有一个能移走它，另一个重试后读到新持有者。
        const stale = `${LOCK_FILE}.stale-${process.pid}`;
        try { fs.renameSync(LOCK_FILE, stale); fs.unlinkSync(stale); } catch {}
        continue;
      }
      if (Date.now() - started >= waitMs) {
        throw new Error(`另一个门禁流程正在占用本机（${holder.label ?? '未知'}，pid ${holder.pid}，始于 ${holder.startedAt ?? '?'}）：串行锁拒绝并行运行`);
      }
      await sleep(2000);
      continue;
    }
    fs.writeFileSync(handle, JSON.stringify({ pid: process.pid, label, startedAt: new Date().toISOString(), runDir: RUN_DIR }) + '\n');
    fs.closeSync(handle);
    const release = () => {
      if (!releasedLocks.delete(release)) return;
      try { fs.unlinkSync(LOCK_FILE); } catch {}
    };
    releasedLocks.add(release);
    process.once('exit', release);
    return release;
  }
}

/** 本门禁 exe 启动的应用及其 WebView2 子进程（含进程树总工作集 MB）。按可执行文件路径匹配，绝不波及用户日常安装的 ZiEdit。 */
async function gateProcessTree(lowerPriority = false) {
  if (process.platform !== 'win32') return { ids: [], workingSetMB: 0 };
  // 两次独立快照（启动时、首导航后）均在取样进程内降优先级。保留对后生子进程的复查，
  // 避免再启动一个 PowerShell，也缩短取得 PID 到实际设置之间的间隔。
  const lower = lowerPriority ? `
    foreach ($id in $ids) {
      try { [System.Diagnostics.Process]::GetProcessById($id).PriorityClass = '${HOST_GUARD.priorityClass}' }
      catch { if (Get-Process -Id $id -ErrorAction SilentlyContinue) { throw } }
    }` : '';
  const script = `$ErrorActionPreference = 'Stop'
    $all = Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,ExecutablePath,WorkingSetSize -Filter "Name='ziedit.exe' OR Name='msedgewebview2.exe'"
    $ids = New-Object 'System.Collections.Generic.HashSet[int]'
    foreach ($p in $all) { if ($p.ExecutablePath -eq '${EXE.replaceAll("'", "''")}') { [void]$ids.Add([int]$p.ProcessId) } }
    do { $added = 0; foreach ($p in $all) { if ($ids.Contains([int]$p.ParentProcessId) -and $ids.Add([int]$p.ProcessId)) { $added++ } } } while ($added -gt 0)${lower}
    $ws = 0; foreach ($p in $all) { if ($ids.Contains([int]$p.ProcessId)) { $ws += [int64]$p.WorkingSetSize } }
    "$([math]::Round($ws / 1048576))|$(@($ids) -join ',')"`;
  try {
    const { stdout } = await run('powershell', ['-NoProfile', '-Command', script], { windowsHide: true, timeout: 30000 });
    const [wsPart = '0', idsPart = ''] = stdout.trim().split('|');
    return {
      workingSetMB: Number(wsPart) || 0,
      ids: idsPart.split(',').filter(Boolean).map(Number),
    };
  } catch (error) {
    if (lowerPriority) throw error;
    console.warn('gate process sample failed', String(error));
    return { ids: [], workingSetMB: 0 };
  }
}
async function gateProcessIds() {
  return (await gateProcessTree()).ids;
}
async function killProcesses(ids) {
  if (!ids.length) return;
  await run('taskkill', ['/F', '/T', ...ids.flatMap(id => ['/PID', String(id)])], { windowsHide: true, timeout: 15000 }).catch(() => {});
}

// ── 输入阻塞看门狗 ──
// 大语料门禁在页面主线程或浏览器进程被占住时，CDP 求值与输入会无限排队：门禁要么干等，要么等到单条命令的 120 秒超时。
// 看门狗每秒发一条平凡求值；超过 limitMs 仍无应答，说明页面已连续阻塞超过 limitMs——记下原因并结束门禁应用，
// 门禁随后因 CDP 连接关闭而失败，失败信息带上这条原因（与主机保护走同一通道）。
export const INPUT_WATCHDOG = Object.freeze({ limitMs: 10_000, intervalMs: 1_000 });
let inputWatchdogAbort = null;
export async function startInputWatchdog(cdp, { limitMs = INPUT_WATCHDOG.limitMs, intervalMs = INPUT_WATCHDOG.intervalMs } = {}) {
  let stopped = false, probing = false;
  const timer = setInterval(async () => {
    if (stopped || probing) return;
    probing = true;
    let pending = true;
    const expiry = setTimeout(async () => {
      if (stopped || !pending) return;
      pending = false;
      inputWatchdogAbort = { reason: `页面连续 ${limitMs}ms 未响应探针求值（输入阻塞）` };
      console.error(`input watchdog: ${inputWatchdogAbort.reason}，终止门禁应用`);
      await killProcesses(await gateProcessIds());
    }, limitMs);
    try { await cdp.send('Runtime.evaluate', { expression: '1' }); }
    catch { /* 连接关闭（应用已退出 / 已被终止）时探针自然失败，由门禁的常规错误路径报告 */ }
    finally { pending = false; clearTimeout(expiry); probing = false; }
  }, intervalMs);
  timer.unref();
  return () => { stopped = true; clearInterval(timer); };
}

let hostAbort = null;
let hostWatchdog = null;
// 主机负载：门禁应用低于正常优先级，机器上别的程序一忙它就被让路，帧节律与响应计时随之失真（实测同一语料
// p95 85ms → 244ms，重跑即恢复）。每 2 秒采一次全机 CPU 忙碌比例，写进结果供判别；它不参与裁决。
const hostCpu = { idle: 0, total: 0, maxBusy: 0, samples: 0 };
function sampleHostCpu() {
  const cores = os.cpus();
  if (!cores?.length) return;
  let idle = 0, total = 0;
  for (const core of cores) { idle += core.times.idle; total += core.times.user + core.times.nice + core.times.sys + core.times.idle + core.times.irq; }
  const idleDelta = idle - hostCpu.idle, totalDelta = total - hostCpu.total;
  hostCpu.idle = idle; hostCpu.total = total;
  if (totalDelta <= 0) return;
  hostCpu.samples++;
  hostCpu.maxBusy = Math.max(hostCpu.maxBusy, Math.round(100 * (1 - idleDelta / totalDelta)));
}
/** 自上次调用以来的主机 CPU 忙碌峰值（调用后重新计数）。门禁写进结果：负载高的轮次计时类结论不可靠。 */
export const hostLoadSummary = () => { const summary = { maxBusyPercent: hostCpu.maxBusy, samples: hostCpu.samples }; hostCpu.maxBusy = 0; hostCpu.samples = 0; return summary; };
/** 主机保护或输入看门狗终止过门禁应用时，返回其说明（门禁把它写进失败原因）。 */
export const hostAbortReason = () => hostAbort ? `主机保护已终止门禁应用：${hostAbort.reason}`
  : inputWatchdogAbort ? `输入看门狗已终止门禁应用：${inputWatchdogAbort.reason}` : null;

/** 读一次页面的完整辅助树：节点数与耗时（耗时含序列化与传输）。它是「读屏等辅助工具读取窗口信息」的量级 proxy：
 *  验收机常驻 UIA 客户端，辅助功能本就是开启的；在默认关闭的环境里，本调用会打开该页面的辅助功能，
 *  所以只在该形态的计时采样之后再量，免得改变后续形态的计时。 */
export async function measureAccessibilityTree(cdp) {
  await cdp.send('Accessibility.enable');
  const started = performance.now();
  const { nodes } = await cdp.send('Accessibility.getFullAXTree');
  return { axNodes: nodes.length, axReadMs: Math.round(performance.now() - started) };
}
async function runDisplayScript(scriptArgs) {
  const scriptPath = path.join(REPO_ROOT, 'scripts', 'ensure-60hz-display.ps1');
  try {
    const { stdout } = await run('pwsh', ['-NoProfile', '-File', scriptPath, ...scriptArgs], { windowsHide: true, timeout: 30000 });
    return JSON.parse(stdout.trim());
  } catch (error) {
    if (/** @type {NodeJS.ErrnoException} */ (error)?.code === 'ENOENT') {
      const { stdout } = await run('powershell', ['-NoProfile', '-File', scriptPath, ...scriptArgs], { windowsHide: true, timeout: 30000 });
      return JSON.parse(stdout.trim());
    }
    throw error;
  }
}

/**
 * 60Hz 显示环境硬预检：
 * - 启动前校验桌面未锁屏且稳态刷新率达到 ≥55Hz（远程桌面需 DWMFRAMEINTERVAL=15）；
 * - 不满足时立即暂停报错并提示运行 scripts/ensure-60hz-display.ps1 -ApplyRdp60Hz 或显式传 --switch-console；
 * - 绝不静默调用 tscon 踢断活跃远程桌面，也绝不静默降级至 32Hz 豁免模式。
 */
export async function ensure60HzDisplay({
  platform = process.platform,
  argv = process.argv,
  env = process.env,
  probeFn = null,
  switchFn = null,
} = {}) {
  if (platform !== 'win32') {
    return { ok: true, skipped: true, platform };
  }
  const readInfo = async () => {
    if (typeof probeFn === 'function') return probeFn();
    if (env.ZIEDIT_GATE_DISPLAY_PREFLIGHT_JSON) return JSON.parse(env.ZIEDIT_GATE_DISPLAY_PREFLIGHT_JSON);
    return runDisplayScript(['-Json']);
  };
  let info = await readInfo();
  let verdict = evaluate60HzDisplayPreflight(info);
  if (!verdict.ok) {
    const wantsSwitch = argv.includes('--switch-console') || env.ZIEDIT_GATE_SWITCH_CONSOLE === '1';
    if (wantsSwitch && !info?.session?.IsLocked && info?.session?.IsRdp) {
      if (typeof switchFn === 'function') {
        info = await switchFn();
      } else {
        info = await runDisplayScript(['-SwitchConsole', '-ConfirmSwitch', '-Json']);
      }
      verdict = evaluate60HzDisplayPreflight(info);
    }
  }
  if (!verdict.ok) {
    throw new Error(`${verdict.reason}\n${verdict.guidance}`);
  }
  return { ...verdict, info };
}

async function enterHostGuard() {
  await acquireGateLock('native gate');
  await ensure60HzDisplay();
  const started = Date.now();
  while (freeMemoryMB() < HOST_GUARD.minFreeMemoryMB) {
    // 应用由各门禁先启动、再到这里：余量不够时先等，等不到就收掉它并明确拒绝，不把整机拖进换页。
    if (Date.now() - started >= HOST_GUARD.memoryWaitMs) {
      await killProcesses(await gateProcessIds());
      throw new Error(`主机可用内存不足（${freeMemoryMB()}MB < ${HOST_GUARD.minFreeMemoryMB}MB）：拒绝运行原生门禁`);
    }
    await sleep(2000);
  }
  await gateProcessTree(true);
  if (!hostWatchdog) {
    let hostBreaches = 0, treeBreaches = 0, checkingTree = false;
    // 连续两次采样越界才终止：优先拦截被测进程树自身内存失控（maxGateTreeMB），宿主机只守极低水位（abortFreeMemoryMB）。
    sampleHostCpu();
    hostWatchdog = setInterval(async () => {
      sampleHostCpu();
      const freeMemory = freeMemoryMB();
      hostBreaches = freeMemory < HOST_GUARD.abortFreeMemoryMB ? hostBreaches + 1 : 0;
      if (hostBreaches >= 2) {
        clearInterval(hostWatchdog);
        hostAbort = { reason: `可用物理内存 ${freeMemory}MB 低于紧急下限 ${HOST_GUARD.abortFreeMemoryMB}MB` };
        console.error(`host guard: ${hostAbort.reason}，终止门禁应用`);
        await killProcesses(await gateProcessIds());
        return;
      }
      if (checkingTree) return;
      checkingTree = true;
      try {
        const tree = await gateProcessTree();
        treeBreaches = tree.workingSetMB > HOST_GUARD.maxGateTreeMB ? treeBreaches + 1 : 0;
        if (treeBreaches >= 2) {
          clearInterval(hostWatchdog);
          hostAbort = { reason: `门禁进程树自身内存 ${tree.workingSetMB}MB 超过上限 ${HOST_GUARD.maxGateTreeMB}MB` };
          console.error(`host guard: ${hostAbort.reason}，终止门禁应用`);
          await killProcesses(tree.ids);
        }
      } finally { checkingTree = false; }
    }, 2000);
    hostWatchdog.unref();
  }
}

export async function waitTargets(timeoutMs) {
  await enterHostGuard();
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    let page;
    try {
      const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
      // 只认已经离开初始空白页的 page：WebView 刚创建时目标是 about:blank，应用的首个导航尚未发生。
      // 此刻各门禁紧接着发的 Page.reload 等于重载空白页，页面会永远停在 about:blank，随后表现为
      // mount timeout 或单次 Runtime.evaluate 超时（冷矩阵 navigation 样本与剖析轮实证）。
      page = list.find(t => t.type === 'page' && t.url && !/^about:/i.test(t.url));
    } catch { /* 调试端口尚未提供目标列表。 */ }
    if (page) {
      // WebView2 的浏览器与渲染进程此时都已就位，重新枚举后补降一次。
      await gateProcessTree(true);
      return page;
    }
    await new Promise(r => setTimeout(r, 100));
  }
  throw new Error('CDP target timeout');
}

/** 首启把启动参数里的文档变成标签的等待上限：与各门禁重载后的挂载等待同口径（waitMounted 的默认值）。 */
const FIRST_BOOT_TAB_TIMEOUT = 180000;

/**
 * 各门禁共用的重载（替代直接发 Page.reload）。
 * 门禁的流程是「带文档启动应用 → 连上调试端口 → 注入观测脚本并 reload → 等文档重新出现」：reload 之后文档只能靠
 * 会话恢复重新打开。所以 reload 之前必须等两件事——启动参数里的文档已经成为标签、且会话已经落盘。
 * 否则是启动竞态的另一半：应用已启动但会话尚未落盘时 reload，重载后是空会话，表现为挂载超时
 * （正式运行器下 formats / resources / writer-capacity 首跑实证）。
 *
 * 等不到标签不等于空会话：调用方一律带文档启动，启动参数已被首个页面消费，此时重载只会得到空会话。首启慢于 10 秒就会
 * 撞上（实证：把「打开文件」这一步延后 15 秒，真实隔离壳上稳定复现——页面已取走启动参数、标签未出现时被
 * 重载，重载后无文档可恢复，以挂载超时告负）。所以标签没出现就继续等首启，等到为止；预算内始终没有标签则带着原因
 * 失败，不重载。原先「读会话文件里的标签数」判落盘一直是空转：会话文件经系统私有保护加密读不出内容，
 * 且门禁隔离配置根后看的也不是应用实际写的那一份——现在按时间等：会话保存是 500ms 防抖，标签出现后固定等 5 秒。
 */
export async function reloadApp(cdp, timeoutMs = 20000) {
  const tab = `!!document.querySelector('.tab')`;
  const opened = await waitFor(cdp, tab, Math.min(timeoutMs, 10000)).then(() => true, () => false);
  if (!opened) {
    await waitFor(cdp, tab, FIRST_BOOT_TAB_TIMEOUT).catch(() => {
      throw new Error('reloadApp: 启动文档在首启预算内没有成为标签（首启未完成），拒绝重载进空会话');
    });
  }
  const t0 = Date.now();
  while (Date.now() - t0 < Math.min(timeoutMs, 5000)) await sleep(100);
  await cdp.send('Page.reload');
}

export async function connectCDP(wsUrl) {
  const socket = new WebSocket(wsUrl);
  await new Promise((res, rej) => { socket.onopen = res; socket.onerror = rej; });
  let id = 0; const pending = new Map(), listeners = new Map();
  let failure;
  const fail = error => {
    failure = hostAbortReason() ? new Error(`${error.message}（${hostAbortReason()}）`) : error;
    for (const task of pending.values()) { clearTimeout(task.timer); task.reject(error); }
    pending.clear();
  };
  socket.onclose = () => fail(new Error('CDP connection closed'));
  socket.onmessage = ev => {
    const m = JSON.parse(ev.data);
    if (m.method === 'Inspector.targetCrashed') return fail(new Error('WebView2 renderer crashed'));
    for (const listener of listeners.get(m.method) ?? []) listener(m.params);
    const t = pending.get(m.id);
    if (!t) return;
    pending.delete(m.id); clearTimeout(t.timer);
    m.error ? t.reject(new Error(JSON.stringify(m.error))) : t.resolve(m.result);
  };
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    if (failure) return reject(failure);
    const r = ++id;
    const timer = setTimeout(() => { pending.delete(r); reject(new Error('CDP timeout ' + method)); }, 120000);
    pending.set(r, { resolve, reject, timer }); socket.send(JSON.stringify({ id: r, method, params }));
  });
  const evaluate = async expression => {
    const v = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    // 页面里抛的错先报异常自身的描述（类型、消息、页面内的调用栈）：整份异常详情截断后恰好把描述切掉，只剩一串页面脚本位置
    if (v.exceptionDetails) throw new Error(v.exceptionDetails.exception?.description ?? JSON.stringify(v.exceptionDetails).slice(0, 500));
    return v.result.value;
  };
  await send('Inspector.enable');
  // 门禁窗口以 SWP_NOZORDER | SWP_NOACTIVATE 置于桌面后台不打扰使用者，但 Chromium 检测到窗口被遮挡时会挂起
  // requestAnimationFrame 与 IntersectionObserver（导致惰性公式不触发、死等 10–30s 超时）。通过 CDP 唤醒页面可见性与焦点仿真。
  await send('Page.enable').catch(() => {});
  await send('Page.bringToFront').catch(() => {});
  await send('Emulation.setFocusEmulationEnabled', { enabled: true }).catch(() => {});
  await send('Page.setWebLifecycleState', { state: 'active' }).catch(() => {});
  const on = (method, listener) => {
    if (!listeners.has(method)) listeners.set(method,new Set());
    listeners.get(method).add(listener);
    return () => listeners.get(method)?.delete(listener);
  };
  return { send, evaluate, on, close: () => { listeners.clear(); socket.close(); } };
}

// 免 reload 挂载等待可见编辑/阅读面（僵尸会话下 Page.reload 不完成；等自动挂载后注入）
export async function waitMounted(cdp, timeoutMs = 180000) {
  const t0 = Date.now();
  for (;;) {
    const ok = await cdp.evaluate("!!document.querySelector('.cm-content,.md-pm-surface .md-prose')").catch(() => false);
    if (ok) return;
    if (Date.now() - t0 > timeoutMs) throw new Error('mount timeout');
    await new Promise(r => setTimeout(r, 100));
  }
}

/** 当前统一 PM 面的真实 EditorView；仅供原生门禁，应用产品代码不暴露 PM 给网页。 */
export const PM_VIEW_EXPR = `window.__zieditTest?.getMarkdownSurface?.()?.kernel?.view`;

// 真实鼠标点击 + DOM 聚焦 + 光标置 pos（native-writing-20min 已验证口径；pos 默认文档末）。
// 源码面 selector 默认 '.cm-content'；统一 PM 面传 '.md-pm-surface .md-prose'。PM 不用 cmTile：
// 先真实点击正文建立 TextSelection，再用其构造器按 PM 文档位置设置选区。
export async function clickFocus(cdp, pos = null, selector = '.cm-content') {
  const rect = await cdp.evaluate(`(() => { const el = document.querySelector('${selector}'); if (!el) throw new Error('missing focus surface: ${selector}'); const target = el.matches('.md-prose') ? (el.querySelector('p,h1,h2,h3,li') ?? el) : el; const r = target.getBoundingClientRect(); return { x: r.left + Math.min(40, r.width / 3), y: r.top + Math.min(20, r.height / 2) }; })()`);
  await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: rect.x, y: rect.y, button: 'left', clickCount: 1 });
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: rect.x, y: rect.y, button: 'left', clickCount: 1 });
  if (selector.includes('md-prose')) {
    return cdp.evaluate(`(() => {
      const v = ${PM_VIEW_EXPR}; if (!v) throw new Error('PM view unavailable');
      v.focus(); const selection = v.state.selection;
      if (!selection.$cursor || typeof selection.constructor.create !== 'function') throw new Error('PM click did not establish a text selection');
      // 选区落在 target；target 不是合法文本位置时（文档末节点是代码块 / 表格，默认的 size-1 落在它里面）
      // 用 near 退到前一个合法文本位置，而不是让 TextSelection.create 抛 RangeError 造成错误否决
      const target = ${pos === null ? 'Math.max(1, v.state.doc.content.size - 1)' : String(pos)};
      const near = selection.constructor.near(v.state.doc.resolve(target), -1);
      v.dispatch(v.state.tr.setSelection(near));
      return { len: v.state.doc.content.size, pos: near.from, requested: target };
    })()`);
  }
  return cdp.evaluate(`(() => { const v = document.querySelector('${selector}').cmTile.view; v.dispatch({ selection: { anchor: ${pos === null ? 'v.state.doc.length' : pos} } }); v.focus(); return { len: v.state.doc.length }; })()`);
}

// taskkill /F /T 树杀并确认主进程已退出（漏 WebView2 子进程会占住 profile、端口与内存，拖慢后续门禁）
export async function killTree(pid) {
  if (!pid) return;
  try { await run('taskkill', ['/F', '/T', '/PID', String(pid)], { timeout: 10000 }); } catch {}
  const deadline = Date.now() + 1500;
  while (Date.now() < deadline && processAlive(pid)) await new Promise(r => setTimeout(r, 100));
}
/** 结束门禁自启的应用。子进程已经退出就不动：它的 PID 可能已被系统分给别的进程，按号强杀会连坐无关程序。 */
export async function killChild(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  await killTree(child.pid);
}

/**
 * 清掉门禁运行自建的隔离 profile（WebView 数据目录 / 配置目录）。每次原生门禁都新建一份、几十 MB；
 * 不清理会堆成上千个目录（实测 848 个 / 约 10 GB，随后 WebView 报 disk full）。
 * 只删 RUN_DIR/profiles 下、修改时间早于 keepHours 的目录——正在运行的门禁刚写过自己的目录，不会被误删。
 */
export function sweepGateProfiles({ keepHours = 6, maxKeep = 40 } = {}) {
  const dir = path.join(RUN_DIR, 'profiles');
  if (!fs.existsSync(dir)) return { removed: 0 };
  const cut = Date.now() - keepHours * 3600 * 1000;
  let removed = 0;
  const entries = fs.readdirSync(dir, { withFileTypes: true }).filter(e => e.isDirectory())
    .map(e => ({ name: e.name, mtime: fs.statSync(path.join(dir, e.name)).mtimeMs })).sort((a, b) => a.mtime - b.mtime);
  // 从最旧的开始：过期的全删；未过期的超出保留上限时也删最旧的（原先一遇到未过期就 break，上限形同虚设）
  let remaining = entries.length;
  for (const entry of entries) {
    if (entry.mtime >= cut && remaining <= maxKeep) continue;
    try { fs.rmSync(path.join(dir, entry.name), { recursive: true, force: true }); removed++; remaining--; } catch {}
  }
  return { removed };
}

export const percentile = (sorted, fraction) => sorted.length ? sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * fraction) - 1)] : 0;
export const median = values => { const s = [...values].sort((a, b) => a - b); return s.length ? s[Math.floor(s.length / 2)] : 0; };

/** 在采样开始前记录原生显示配置，避免远程显示刷新率变化被当作产品差异。
 *  显示环境只留档、不参与判定：WMI 偶发失败不能让整轮验收在收尾阶段崩掉——读不到就记下原因。 */
export async function readDisplayEnvironment() {
  if (process.platform !== 'win32') return { platform: process.platform };
  try {
    const result = await run('powershell', ['-NoProfile', '-Command',
      'Get-CimInstance Win32_VideoController | Select-Object Name,CurrentHorizontalResolution,CurrentVerticalResolution,CurrentRefreshRate | ConvertTo-Json -Compress'], { windowsHide: true });
    return JSON.parse(result.stdout.trim());
  } catch (error) {
    return { platform: process.platform, error: String(error?.message ?? error).slice(0, 200) };
  }
}

// rAF 帧时间序列采样（start/stop 配对；返回帧间隔 ms 数组）
export const RAF_SAMPLER = `
window.__raf = { frames: [], running: false, generation:0, frame:0 };
window.__rafStart = () => { if (window.__raf.running) return 1; window.__raf.running = true; window.__raf.frames = []; const generation = ++window.__raf.generation; let last = performance.now(); const tick = t => { if (!window.__raf.running || generation !== window.__raf.generation) return; if (t >= last) window.__raf.frames.push(Math.round((t - last) * 100) / 100); last = t; window.__raf.frame = requestAnimationFrame(tick); }; window.__raf.frame = requestAnimationFrame(tick); return 1; };
window.__rafStop = () => { window.__raf.running = false; window.__raf.generation++; cancelAnimationFrame(window.__raf.frame); return window.__raf.frames.slice(); };
`;

export const sleep = ms => new Promise(r => setTimeout(r, ms));

/** 只调整本门禁启动的原生窗口，固定 GPU 样本视口，并返回原始窗口尺寸。 */
export async function setNativeWindowSize(pid, width, height, { alignTopLeft = false } = {}) {
  if (![pid,width,height].every(Number.isSafeInteger) || pid <= 0 || width < 300 || height < 200) throw new Error('Invalid gate window bounds');
  // 保持 Z 序且不激活。仅拖选量具将隔离窗口放到主屏左上角，其余量具维持原位置。
  const flags = 0x04 | 0x10 | (alignTopLeft ? 0 : 0x02);
  const result = await run('powershell', ['-NoProfile','-Command', `
    Add-Type -TypeDefinition 'using System;using System.Runtime.InteropServices;public class MdGateWindow{[StructLayout(LayoutKind.Sequential)]public struct Rect{public int Left,Top,Right,Bottom;}[DllImport("user32.dll")]public static extern bool GetWindowRect(IntPtr h,out Rect r);[DllImport("user32.dll")]public static extern bool SetWindowPos(IntPtr h,IntPtr after,int x,int y,int w,int hgt,uint flags);}';
    $taskWindow=(Get-Process -Id ${pid}).MainWindowHandle;$taskRect=New-Object MdGateWindow+Rect;
    if($taskWindow -eq 0 -or -not [MdGateWindow]::GetWindowRect($taskWindow,[ref]$taskRect)){throw 'Native gate window not found'};
    if(-not [MdGateWindow]::SetWindowPos($taskWindow,[IntPtr]::Zero,0,0,${width},${height},${flags})){throw 'Native gate resize failed'};
    @{width=$taskRect.Right-$taskRect.Left;height=$taskRect.Bottom-$taskRect.Top}|ConvertTo-Json -Compress;
  `], { windowsHide:true });
  return JSON.parse(result.stdout.trim());
}

// 真实输入（CDP Input 域，经浏览器命中测试与默认动作，等同用户操作）
export async function clickXY(cdp, x, y) {
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
  await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
}
/** Expression shared by read-only geometry probes and input guards. Never picks a hidden/parked editor. */
export function visibleSurfaceExpression(selector) {
  return `(() => {
    const surfaces = [...document.querySelectorAll(${JSON.stringify(selector)})].filter(el => {
      const r = el.getBoundingClientRect();
      return !el.closest('[hidden],[inert],[aria-hidden="true"]') && el.checkVisibility({checkOpacity:true,checkVisibilityCSS:true})
        && r.width > 0 && r.height > 0 && r.bottom > 0 && r.right > 0 && r.top < innerHeight && r.left < innerWidth;
    });
    return surfaces.length === 1 ? surfaces[0] : null;
  })()`;
}

/** Reject input on a different tab, blank/occluded surface, or visible overlay. No selection mutation. */
export async function assertDragSurface(cdp, { file, selector, points, hitSelector }) {
  const evidence = await cdp.evaluate(`(() => {
    const surface = ${visibleSurfaceExpression(selector)};
    const tabs = [...document.querySelectorAll('.tab.active')];
    const tab = tabs.length === 1 ? tabs[0].title.split('\\n')[0] : null;
    const points = ${JSON.stringify(points)}.map(({x,y}) => {
      const hit = document.elementFromPoint(x,y);
      return {x,y,hit:hit?.className,pass:!!surface?.contains(hit) && ${hitSelector ? `!!hit.closest(${JSON.stringify(hitSelector)})` : 'true'}};
    });
    return {tab,visible:!!surface,points};
  })()`);
  if (evidence.tab?.toLowerCase() !== file.toLowerCase() || !evidence.visible || !evidence.points.every(point => point.pass)) {
    throw new Error(`Drag input preflight rejected: ${JSON.stringify(evidence)}`);
  }
  return evidence;
}

/** Press/move/release trusted mouse input. Use cancel() in finally to avoid leaving a pressed button. */
export function createMouseDrag(cdp) {
  let active = false, point;
  const send = (type, button, buttons) => cdp.send('Input.dispatchMouseEvent', {
    type, x: point.x, y: point.y, button, buttons, pointerType: 'mouse',
    ...(type !== 'mouseMoved' ? { clickCount: 1 } : {}),
  });
  const release = async () => {
    if (!active) return;
    await send('mouseReleased', 'left', 0);
    active = false;
  };
  return {
    async press(at) {
      if (active) throw new Error('Mouse drag already pressed');
      point = at;
      await send('mouseMoved', 'none', 0);
      active = true;
      await send('mousePressed', 'left', 1);
    },
    async move(to) {
      if (!active) throw new Error('Cannot move a non-active drag');
      point = to;
      // WebView2 需要同时收到按住的主键和按键位图，才能在非编辑文本上延伸原生选区。
      await send('mouseMoved', 'left', 1);
    },
    release,
    async cancel() {
      if (!active) return;
      // Chromium may not implement cancelDragging on older WebView2, but still release the button.
      try { await cdp.send('Input.cancelDragging'); }
      finally { await release(); }
    },
  };
}

export async function pressKey(cdp, key, code, keyCode, modifiers = 0) {
  await cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key, code, windowsVirtualKeyCode: keyCode, modifiers });
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key, code, windowsVirtualKeyCode: keyCode });
}
export async function waitFor(cdp, expr, ms = 15000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) { if (await cdp.evaluate(expr).catch(() => false)) return true; await sleep(100); }
  throw new Error('waitFor timeout: ' + expr);
}
/** 冷 profile 首启欢迎模态拦截输入：先走真实关闭钮、Esc 与遮罩点击；遮罩点击打自身下缘中部——原角落 (6,6)
 *  会命中菜单栏，把键盘焦点劫持进下拉菜单（menu-dropdown 常驻 activeElement，ArrowUp/Down 从此
 *  走菜单导航而不入编辑器；arrow 门禁活体探针实证，锚点全程纹丝不动的量具真凶）。
 *  原生窗口尚未开始接收 CDP 输入时，最后用同一个关闭钮的 DOM click 完成设置；这不是产品关闭行为的验收，
 *  关闭处理器若也无效仍返回失败。返回前补 Esc 收掉可能被悬停打开的菜单，「无打开菜单」并入返回值——注意
 *  .menu-dropdown 元素随菜单项常驻挂载（隐藏不等于不存在），开合谓词必须用 .menu-item.open。 */
export async function dismissOverlay(cdp) {
  // 首启欢迎页不是在标签出现时挂上的：工作台挂载后要等命令行监听就绪、再动态装载生命周期模块才决定弹不弹，
  // 标签出现后约 150–350ms 才落到页面上（实测 6 轮里 5 轮先见到标签、后见到欢迎页）。此刻「没有遮罩」只是还没来：
  // 开头查无遮罩、结尾查有遮罩，会被判成「关不掉」而让整个夹具告负。欢迎页一旦决定弹出，会先同步写下已欢迎标记、
  // 同一任务里再挂遮罩，所以先等这个标记出现再开始判断；带启动参数的首屏不弹欢迎页、标记永远不写，退回到
  // 「文档加载完并过了首个 1.5 秒」再判断。等不到也不据此判失败，照旧按当前页面处理。
  await waitFor(cdp, "localStorage.getItem('ZiEdit-welcomed-v2') === '1' || (document.readyState === 'complete' && performance.now() > 1500)", 10000).catch(() => {});
  for (let i = 0; i < 8; i++) {
    if (!(await cdp.evaluate("!!document.querySelector('.ov-mask')"))) break;
    // 弹窗自带常显关闭钮（chrome.ts：Esc 依赖焦点落在遮罩内，实际难以触达）。冷 profile 首启时页面事件
    // 可能还没挂好，Esc 与点遮罩都会落空——先点最上层弹窗的关闭钮，再多等一会儿重试。
    const close = await cdp.evaluate(`(() => { const masks = [...document.querySelectorAll('.ov-mask')]; const btn = masks[masks.length - 1]?.querySelector('.ov-close');
      if (!btn) return null; const r = btn.getBoundingClientRect(); return r.width > 0 && r.height > 0 ? { x: r.left + r.width / 2, y: r.top + r.height / 2 } : null; })()`);
    if (close) { await clickXY(cdp, close.x, close.y); await sleep(400); }
    if (!(await cdp.evaluate("!!document.querySelector('.ov-mask')"))) break;
    await pressKey(cdp, 'Escape', 'Escape', 27); await sleep(400);
    if (!(await cdp.evaluate("!!document.querySelector('.ov-mask')"))) break;
    const spot = await cdp.evaluate(`(() => { const r = document.querySelector('.ov-mask').getBoundingClientRect(); return { x: r.left + r.width / 2, y: Math.max(r.top + 20, r.top + r.height - 24) }; })()`);
    await clickXY(cdp, spot.x, spot.y); await sleep(400);
  }
  // 设置阶段的输入尚未送达并不等于产品关闭钮坏了：用同一按钮的 click 处理器再验一次。成功会明确留痕；
  // 处理器失效、按钮不存在或弹层仍连着都不得冒领成功。
  let domOverlay = false;
  for (let i = 0; i < 8 && (await cdp.evaluate("!!document.querySelector('.ov-mask')")); i++) {
    const closed = await cdp.evaluate(`(() => { const masks = [...document.querySelectorAll('.ov-mask')]; const mask = masks[masks.length - 1]; const btn = mask?.querySelector('.ov-close');
      if (!mask || !btn) return false; btn.click(); return !mask.isConnected; })()`);
    if (!closed) break;
    domOverlay = true;
  }
  if (domOverlay) console.warn('dismissOverlay: CDP 原生输入未关闭弹层，已用关闭钮 DOM click 完成门禁设置');
  for (let i = 0; i < 2 && (await cdp.evaluate("!!document.querySelector('.menu-item.open')")); i++) {
    await pressKey(cdp, 'Escape', 'Escape', 27); await sleep(200);
  }
  if (await cdp.evaluate("!!document.querySelector('.menu-item.open')")) {
    const closed = await cdp.evaluate(`(() => { const item = document.querySelector('.menu-item.open'); if (!item) return true; item.click(); return !document.querySelector('.menu-item.open'); })()`);
    if (closed) console.warn('dismissOverlay: CDP 原生输入未关闭菜单，已用菜单项 DOM click 完成门禁设置');
  }
  return !(await cdp.evaluate("!!document.querySelector('.ov-mask')"))
    && !(await cdp.evaluate("!!document.querySelector('.menu-item.open')"));
}
/** Markdown 形态切换走真实菜单：Alt → 视图 → Markdown ▸ → 目标项（源码视图/渲染预览/即时渲染）。
 *  菜单交互存在悬停时序竞态（子菜单未及时展开/菜单被重绘/异步装配窗口内项缺失）——整段重试，
 *  避免把门禁抖动记成产品失败。attempts 取 3（warm 轮实录过一次
 *  "mode item missing/disabled" 间歇；重试是量具稳健性，非判据变更）。 */
export async function switchMdMode(cdp, label, attempts = 3) {
  for (let attempt = 1; ; attempt++) {
    try { return await switchMdModeOnce(cdp, label); }
    catch (error) {
      await pressKey(cdp, 'Escape', 'Escape', 27).catch(() => {});
      await sleep(attempt >= 2 ? 600 : 350);
      if (attempt >= attempts) throw error;
    }
  }
}

async function switchMdModeOnce(cdp, label) {
  const modeAliases = {
    '源码视图': ['源码视图', 'Source View', '源码', 'Source'],
    'Source View': ['Source View', '源码视图', 'Source', '源码'],
    '渲染预览': ['渲染预览', 'Rendered preview', '预览', 'Preview'],
    'Rendered preview': ['Rendered preview', '渲染预览', 'Preview', '预览'],
    '即时渲染': ['即时渲染', 'Instant Rendering', '即时', 'Instant'],
    'Instant Rendering': ['Instant Rendering', '即时渲染', 'Instant', '即时'],
  };
  const candidates = modeAliases[label] ?? [label];
  const at = expr => cdp.evaluate(`(() => { const el = ${expr}; if (!el) return null; const r = el.getBoundingClientRect(); return r.width > 0 ? { x: r.left + Math.min(r.width / 2, 40), y: r.top + r.height / 2 } : null; })()`);
  await cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Alt', code: 'AltLeft', windowsVirtualKeyCode: 18, modifiers: 1 });
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Alt', code: 'AltLeft', windowsVirtualKeyCode: 18 });
  await sleep(350);
  const view = await at(`[...document.querySelectorAll('.menu-item')].find(e => /视图|\\bView\\b/i.test((e.querySelector('.mi-label')?.textContent ?? e.textContent ?? '').trim()))`);
  if (!view) throw new Error('view menu not visible after Alt');
  await clickXY(cdp, view.x, view.y); await sleep(350);
  const sub = await at(`[...document.querySelectorAll('.menu-dropdown .menu-action.has-sub')].find(e => (e.querySelector('.ma-label')?.textContent ?? '').trim() === 'Markdown')`);
  if (!sub) { await pressKey(cdp, 'Escape', 'Escape', 27); throw new Error('Markdown submenu missing'); }
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: sub.x, y: sub.y }); await sleep(400);
  // 形态三项并成一行内联控件后行内只显示短名（源码 / 预览 / 即时）：全名在无障碍名称上，中英文两处都认
  const act = await at(`[...document.querySelectorAll('.menu-dropdown.sub .menu-action')].find(e => [(e.querySelector('.ma-label')?.textContent ?? ''), e.getAttribute('aria-label') ?? ''].some(text => ${JSON.stringify(candidates)}.includes(text.trim())) && !e.classList.contains('disabled'))`);
  if (!act) { await pressKey(cdp, 'Escape', 'Escape', 27); throw new Error('mode item missing/disabled: ' + label); }
  await clickXY(cdp, act.x, act.y);
  if (label === '即时渲染' || label === '渲染预览' || label === 'Instant Rendering' || label === 'Rendered preview') {
    const mode = (label === '即时渲染' || label === 'Instant Rendering') ? 'wysiwyg' : 'md';
    await waitFor(cdp, `!!document.querySelector('.md-pm-surface .md-prose') && window.__zieditTest?.getMarkdownSurface?.()?.kernel?.mode === ${JSON.stringify(mode)}`, 180000);
  } else if (label === '源码视图' || label === 'Source View') {
    await waitFor(cdp, `!!document.querySelector('.view-host:not([hidden]) .cm-content') && !window.__zieditTest?.getMarkdownSurface?.()`, 180000);
  }
}
