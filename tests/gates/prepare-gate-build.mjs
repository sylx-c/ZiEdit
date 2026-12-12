// prepare-gate-build.mjs — 门禁隔离构建准备：从仓库根源码复制出独立 src-tauri 签出，
// 烤入 CDP 调试端口（additional_browser_args --remote-debugging-port=18430，env 注入已证失效），
// 改产品名/标识避免与正式安装冲突。
// 用法:
//   1) 正式封板构建（嵌入 custom-asset，产出 status="passed" 正式证据）：
//      node tests/gates/prepare-gate-build.mjs --build [--refresh]
//   2) 开发迭代快检壳（不改 Rust 时仅首次运行一次，由 gate-lib 在 127.0.0.1:18431 托管 dist，status="dev-only"）：
//      node tests/gates/prepare-gate-build.mjs --build --fast-dev [--refresh]
//   3) 前端秒级热更（已有 fast-dev 壳后每次改 src/ 运行，仅 tsc + vite build ~6.5s，0 秒 Rust 编译）：
//      node tests/gates/prepare-gate-build.mjs --frontend-only
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { REPO_ROOT, RUN_DIR, FAST_DEV_PORT, acquireGateLock } from './gate-lib.mjs';
import { workDir } from '../../scripts/work-dir.mjs';
import { sourceSnapshot, sameProductSource, writeJson, sha256, assertInside } from '../../scripts/build-provenance.mjs';

const root = REPO_ROOT, dest = path.join(RUN_DIR, 'native-gate-build'), native = path.join(dest, 'src-tauri');
const manifestPath = path.join(dest, 'gate-build.json');
// 无条件隔离；调用者的 CARGO_TARGET_DIR 不得使门禁覆盖正式可执行文件。
const target = path.join(native, 'target');
const frontendOnly = process.argv.includes('--frontend-only');
const skipTsc = process.argv.includes('--skip-tsc');
const fastDev = process.argv.includes('--fast-dev');

// 主机保护：隔离构建与门禁、测试共用一把串行锁；交互开发机上整条构建
// 以“低于正常”优先级运行（编译器子进程继承），并行度留出两个逻辑核给桌面前台程序与远程桌面。CI 不限并行度。
const releaseLock = await acquireGateLock('gate build', { waitMs: 30000 });
const belowNormal = process.platform === 'win32' && os.constants.priority.PRIORITY_BELOW_NORMAL;
const buildJobs = process.env.CI ? null : Math.max(1, os.availableParallelism() - 2);

function runBuildStep(command, args, options) {
  if (!belowNormal) return spawnSync(command, args, options);
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, options);
    try { os.setPriority(child.pid, belowNormal); } catch {}
    child.once('error', reject);
    child.once('close', (status, signal) => resolve({ status, signal }));
  });
}

async function buildFrontend() {
  const steps = skipTsc
    ? [['node_modules/vite/bin/vite.js', 'build']]
    : [['node_modules/typescript/bin/tsc'], ['node_modules/vite/bin/vite.js', 'build']];
  for (const args of steps) {
    const frontend = await runBuildStep(process.execPath, args.map((arg, index) => index ? arg : path.join(root, arg)),
      { cwd: root, stdio: 'inherit', windowsHide: true });
    if (frontend.error) throw frontend.error;
    if (frontend.status !== 0) throw new Error(`前端构建步骤失败（退出码 ${frontend.status ?? '?'}）：${args.join(' ')}`);
  }
}

/** 内容相同时不覆写目标文件，保留既有 mtime 以命中 Cargo 增量编译缓存。 */
function writeFileIfChanged(filePath, content) {
  const buf = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8');
  if (fs.existsSync(filePath)) {
    const existing = fs.readFileSync(filePath);
    if (existing.equals(buf)) return false;
  }
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, buf);
  return true;
}

function syncTreeIfChanged(srcDir, dstDir) {
  fs.mkdirSync(dstDir, { recursive: true });
  const srcEntries = new Map(fs.readdirSync(srcDir, { withFileTypes: true }).map(e => [e.name, e]));
  for (const existing of fs.readdirSync(dstDir, { withFileTypes: true })) {
    if (!srcEntries.has(existing.name)) {
      const stale = path.join(dstDir, existing.name);
      assertInside(dest, stale);
      fs.rmSync(stale, { recursive: true, force: true });
    }
  }
  for (const [name, entry] of srcEntries) {
    const from = path.join(srcDir, name), to = path.join(dstDir, name);
    if (entry.isDirectory()) syncTreeIfChanged(from, to);
    else if (entry.isFile()) writeFileIfChanged(to, fs.readFileSync(from));
  }
}

// 隔离构建必须落在本机的工作目录里（见 scripts/work-dir.mjs）：不进源码树，也不往仓库之外的目录写东西
assertInside(workDir(), native);

// ── 模式 3：仅重编前端（已有 fast-dev 隔离壳时 6.5s 完成，0 秒 Rust 编译）──
if (frontendOnly) {
  if (!fs.existsSync(manifestPath)) {
    throw new Error(`Missing gate-build.json at ${manifestPath}; run with --build --fast-dev --refresh first`);
  }
  const prev = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  if (prev.mode !== 'fast-dev' || !prev.exe || !fs.existsSync(prev.exe)) {
    throw new Error(`--frontend-only requires an existing fast-dev gate build (current mode=${prev.mode ?? 'embedded'}); run with --build --fast-dev --refresh first`);
  }
  // 上一次构建失败时清单里留着的是旧 exe：热更一次会把 failed 洗成 dev-only，门禁就跑在过期的 Rust 上
  if (prev.status === 'failed') {
    throw new Error('--frontend-only refused: the last gate build failed (stale exe in the manifest); run with --build --fast-dev --refresh first');
  }
  await buildFrontend();
  const sourceAfter = sourceSnapshot(root);
  writeJson(manifestPath, {
    ...prev,
    status: 'dev-only',
    mode: 'fast-dev',
    sourceAfter,
    frontendUpdatedAt: new Date().toISOString(),
  });
  console.log(JSON.stringify({ mode: 'fast-dev', status: 'dev-only', frontendRefreshed: true, exe: prev.exe }, null, 2));
  process.exit(0);
}

const sourceBefore = sourceSnapshot(root);
if (fs.existsSync(native)) {
  if (!process.argv.includes('--refresh') || !fs.existsSync(manifestPath)) {
    throw new Error('Isolated checkout already exists; --refresh requires a completed gate build record: ' + native);
  }
}
fs.mkdirSync(native, { recursive: true });
for (const d of ['src', 'icons', 'capabilities']) syncTreeIfChanged(path.join(root, 'src-tauri', d), path.join(native, d));
for (const f of ['Cargo.toml', 'Cargo.lock', 'build.rs']) writeFileIfChanged(path.join(native, f), fs.readFileSync(path.join(root, 'src-tauri', f)));

// bundle.resources 的键指向 src-tauri 之外（../LICENSE、../THIRD-PARTY-NOTICES.md、../public/…、../src/…）——
// 隔离签出需按仓库同布局补拷全部映射源，否则 tauri build 报 resource path 不存在
const resourceConfig = JSON.parse(fs.readFileSync(path.join(root, 'src-tauri/tauri.conf.json'), 'utf8'));
for (const from of Object.keys(resourceConfig.bundle?.resources ?? {})) {
  const rel = from.replace(/^\.\.\//, '').replaceAll('/', path.sep);
  const src = path.join(root, rel);
  const to = path.join(dest, rel);
  assertInside(dest, to);
  if (fs.existsSync(src)) {
    if (fs.statSync(src).isDirectory()) syncTreeIfChanged(src, to);
    else writeFileIfChanged(to, fs.readFileSync(src));
  }
}

const config = JSON.parse(fs.readFileSync(path.join(root, 'src-tauri/tauri.conf.json'), 'utf8'));
config.productName = 'ZiEdit Gates';
config.identifier = 'dev.ziedit.gates.r' + sha256(dest).slice(0, 12);
// frontendDist 必须是相对路径：绝对 Windows 路径 E:\... 的盘符冒号会被 tauri-utils 解析成 URL scheme "e"
const relDist = path.relative(native, path.join(root, 'dist')).replaceAll('\\', '/');
config.build = fastDev
  ? { devUrl: `http://127.0.0.1:${FAST_DEV_PORT}`, frontendDist: relDist }
  : { frontendDist: relDist };
writeFileIfChanged(path.join(native, 'tauri.conf.json'), JSON.stringify(config, null, 2) + '\n');

const lib = path.join(native, 'src/lib.rs');
let source = fs.readFileSync(path.join(root, 'src-tauri/src/lib.rs'), 'utf8');
const GATE_BROWSER_ARGS = '--remote-debugging-port=18430 --disable-backgrounding-occluded-windows --disable-renderer-backgrounding --disable-background-timer-throttling --disable-features=CalculateNativeWinOcclusion';
if (!source.includes('.title("ZiEdit")')) throw new Error('Window title anchor missing');
source = source.replace('.title("ZiEdit")', `.title("ZiEdit Gates").additional_browser_args(${JSON.stringify(GATE_BROWSER_ARGS)})`);
if (fastDev) {
  const navAnchor = 'if url.as_str() == "about:blank" {';
  if (!source.includes(navAnchor)) throw new Error('Navigation anchor missing');
  source = source.replace(
    navAnchor,
    `if url.as_str() == "about:blank" || matches!((url.scheme(), url.host_str(), url.port()), ("http", Some("127.0.0.1"), Some(${FAST_DEV_PORT}))) {`,
  );
}
const runAnchor = 'pub fn run() {';
if (source.split(runAnchor).length !== 2) throw new Error('run() anchor missing');
source = source.replace(runAnchor, `#[cfg(windows)]
mod gate_host_guard {
    unsafe extern "system" {
        fn GetCurrentProcess() -> *mut core::ffi::c_void;
        fn SetPriorityClass(process: *mut core::ffi::c_void, priority_class: u32) -> i32;
    }
    pub fn lower_own_priority() {
        // BELOW_NORMAL_PRIORITY_CLASS
        unsafe { SetPriorityClass(GetCurrentProcess(), 0x4000) };
    }
}

pub fn run() {
    #[cfg(windows)]
    gate_host_guard::lower_own_priority();`);
writeFileIfChanged(lib, source);

const pathsRs = path.join(native, 'src/paths.rs');
const pathsSource = fs.readFileSync(path.join(root, 'src-tauri/src/paths.rs'), 'utf8');
const configAnchor = 'pub fn config_dir(app: &tauri::AppHandle) -> Result<PathBuf, crate::error::ZiEditError> {';
if (!pathsSource.includes(configAnchor)) throw new Error('Config directory anchor missing');
writeFileIfChanged(pathsRs, pathsSource.replace(configAnchor, `${configAnchor}
    if let Some(root) = std::env::var_os("ZIEDIT_GATE_CONFIG_ROOT") {
        let root = PathBuf::from(root);
        if !root.is_absolute() {
            return Err(crate::error::ZiEditError::Msg("Gate config root must be absolute".into()));
        }
        return Ok(root);
    }`));

{
  // 同一用户数据目录下的 WebView2 必须用同一组浏览器参数：主窗注入了远程调试参数，离线打印窗口也得带上同一组，
  // 否则打印窗口创建报 0x8007139F（状态不对），导出链路在隔离壳里根本走不到打印那一步。
  const pdfRs = path.join(native, 'src/export/pdf.rs');
  const pdfSource = fs.readFileSync(path.join(root, 'src-tauri/src/export/pdf.rs'), 'utf8');
  const exportAnchor = '.title("ZiEdit Export")';
  if (!pdfSource.includes(exportAnchor)) throw new Error('Export window anchor missing');
  writeFileIfChanged(pdfRs, pdfSource.replace(exportAnchor, `${exportAnchor}.additional_browser_args(${JSON.stringify(GATE_BROWSER_ARGS)})`));
}

if (fastDev) {
  // zasset 来源白名单是精确匹配：隔离壳的页面由 127.0.0.1 静态服务器托管，跨源取 PDF / 字体时带的 Origin 不在
  // 正式白名单里，须与上面的导航放行一样只给隔离副本补上它自己的来源（正式白名单不变）。
  const zassetRs = path.join(native, 'src/zasset.rs');
  const zassetSource = fs.readFileSync(path.join(root, 'src-tauri/src/zasset.rs'), 'utf8');
  const originAnchor = 'const RELEASE: &[&str] = &[';
  if (!zassetSource.includes(originAnchor)) throw new Error('zasset origin anchor missing');
  writeFileIfChanged(zassetRs, zassetSource.replace(originAnchor, `${originAnchor}\n        "http://127.0.0.1:${FAST_DEV_PORT}",`));
}

console.log(JSON.stringify({ dest, mode: fastDev ? 'fast-dev' : 'embedded', nextSteps: [
  `cd "${dest}"`,
  fastDev ? `cargo build --release --manifest-path "${path.join(native, 'Cargo.toml')}"` : `node "${path.join(root, 'node_modules/@tauri-apps/cli/tauri.js')}" build --no-bundle`,
  `exe: ${path.join(target, 'release/ziedit.exe')}`,
] }, null, 2));

if (process.argv.includes('--build')) {
  // 前端构建失败也要往下走到写清单：否则磁盘上留着上一轮的 passed 清单，旧 exe 会被当成当前源码的产物
  let frontendFailed = false;
  try { await buildFrontend(); } catch (error) { frontendFailed = true; console.error(String(error?.message ?? error)); }
  const buildEnv = { ...process.env, CARGO_TARGET_DIR: target, ...(buildJobs ? { CARGO_BUILD_JOBS: String(buildJobs) } : {}) };
  const result = frontendFailed ? { status: 1 }
    : fastDev
    ? await runBuildStep('cargo', ['build', '--release', '--manifest-path', path.join(native, 'Cargo.toml')],
        { cwd: dest, stdio: 'inherit', windowsHide: true, env: buildEnv })
    : await runBuildStep(process.execPath, [path.join(root, 'node_modules/@tauri-apps/cli/tauri.js'), 'build', '--no-bundle'],
        { cwd: dest, stdio: 'inherit', windowsHide: true, env: buildEnv });
  const exe = path.join(target, 'release/ziedit.exe');
  const sourceAfter = sourceSnapshot(root);
  const ok = result.status === 0 && fs.existsSync(exe) && sameProductSource(sourceBefore, sourceAfter);
  writeJson(manifestPath, {
    status: !ok ? 'failed' : fastDev ? 'dev-only' : 'passed',
    mode: fastDev ? 'fast-dev' : 'embedded',
    sourceBefore, sourceAfter, channel: process.env.ZIEDIT_CHANNEL === 'release' ? 'release' : 'dev',
    exe, exeSha256: fs.existsSync(exe) ? sha256(fs.readFileSync(exe)) : null,
    differences: [
      'productName', 'identifier', 'window title', 'CDP port 18430', 'frontendDist relative path',
      'no installer bundle', 'gate-only config root override', 'below-normal process priority (host guard)',
      // 门禁窗口在桌面后台常被前台窗口遮挡：Chromium 的原生遮挡检测会挂起 requestAnimationFrame 与 IntersectionObserver
      //（整篇呈现下视口内的惰性公式因此永不出图，窗口开启态却由控制器主动触发——开关两侧呈现不一致，纯属量具环境）。
      'browser switches keeping a background gate window unthrottled (native occlusion detection, backgrounding and timer throttling off)',
      ...(fastDev ? [`fast-dev localhost:${FAST_DEV_PORT} static dist server (dev-only, not for release evidence)`, 'fast-dev origin allowed by the zasset origin whitelist (dev-only)'] : []),
    ],
    configSha256: sha256(fs.readFileSync(path.join(native, 'tauri.conf.json'))),
    nativeSourceSha256: sha256(fs.readFileSync(lib)),
  });
  if (!sameProductSource(sourceBefore, sourceAfter)) throw new Error('Product source changed during gate build');
  process.exitCode = result.status ?? 1;
}
