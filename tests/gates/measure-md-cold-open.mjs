// 在隔离构建上测量从创建进程到 Markdown 首帧和下一次事件循环的耗时。
// node tests/gates/measure-md-cold-open.mjs <合成样本.md> <报告.json>
// node tests/gates/measure-md-cold-open.mjs --compare <旧1.json> <新1.json> <旧2.json> <新2.json> ...
// 每轮同时记录主机保护就绪、保护后读到正文、正文上屏可交互三个时刻，无需重载页面。
// 后两项独立报告，绝不从墙钟时间扣减主机检查耗时或将其降幅计入首屏提速。
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import os from 'node:os';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { readJson, sameProductSource, sha256, sourceSnapshot } from '../../scripts/build-provenance.mjs';

const protocol = 'markdown-cold-open-v3';

export function compareColdOpens(pairs) {
  if (pairs.length < 2 || pairs.some(pair => pair.length !== 2)) throw new Error('Missing paired runs');
  const [baseline, current] = pairs[0];
  const rows = pairs.flat();
  const hasWall = rows.some(row => row?.firstColdOpenWallMs !== undefined);
  if (baseline?.product && baseline.product === current?.product) throw new Error('Identical products cannot be compared');
  const profiles = new Set();
  for (const [index, row] of rows.entries()) {
    const ref = index % 2 ? current : baseline;
    if (!row || row.protocol !== protocol || !row.product || !row.exe || !row.fixture
      || !row.host || row.host !== baseline.host || !row.instrument || row.instrument !== baseline.instrument
      || !Number.isInteger(row.bytes) || row.bytes < 25 * 1024 || row.bytes > 35 * 1024 || row.bytes !== baseline.bytes
      || !Number.isFinite(row.followupMs) || row.followupMs < 4000
      || row.product !== ref.product || row.exe !== ref.exe || row.fixture !== baseline.fixture
      || !row.mode || row.mode !== baseline.mode || !row.profile || profiles.has(row.profile)
      || !Number.isFinite(row.interactiveMs) || !Number.isFinite(row.mountMs)
      || !Number.isFinite(row.drawMs) || !Number.isFinite(row.frameMs)
      || row.frameMs < row.mountMs || row.drawMs < row.mountMs || row.interactiveMs < Math.max(row.drawMs, row.frameMs)
      || row.mountMs <= 0 || row.interactiveMs < row.mountMs
      || !Number.isFinite(row.observedMs) || row.observedMs <= 0 || row.observedMs >= row.mountMs
      || !Array.isArray(row.viewport) || row.viewport.length !== 2
      || row.viewport.some((size, i) => !Number.isFinite(size) || size <= 0 || size !== baseline.viewport[i])
      || row.late !== false
      || !Number.isFinite(row.guardMs) || row.guardMs <= 0
      || (hasWall && (!Number.isFinite(row.firstColdOpenWallMs) || row.firstColdOpenWallMs < row.guardMs
        || row.firstColdOpenWallMs < Math.floor(row.mountMs)))
      || row.codeBlocks < 20 || row.tables < 5 || !Number.isInteger(row.codeBlocks) || !Number.isInteger(row.tables)
      || row.codeBlocks !== baseline.codeBlocks || row.tables !== baseline.tables
      || !Array.isArray(row.longTasks) || typeof row.covered !== 'boolean') {
      throw new Error('Incomplete or incompatible cold-open evidence at sample ' + (index + 1));
    }
    profiles.add(row.profile);
  }
  const mean = (i, key) => pairs.reduce((sum, p) => sum + p[i][key], 0) / pairs.length;
  const oldMs = mean(0, 'interactiveMs'), newMs = mean(1, 'interactiveMs');
  const failures = [];
  if (newMs > oldMs * 0.65) failures.push('Cold open improved by less than 35%');
  if (pairs.some(([, row]) => row.covered)) failures.push('Document obstructed at first frame');
  if (pairs.some(([, row]) => row.longTasks.length)) failures.push('Long task over 100 ms in the first 4 seconds');
  const result = { oldMs, newMs, dropPercent: (1 - newMs / oldMs) * 100, verdict: !failures.length, failures };
  if (!hasWall) return result; // 早期报告只有页面观测数据
  const oldWall = mean(0, 'firstColdOpenWallMs'), newWall = mean(1, 'firstColdOpenWallMs');
  return {
    ...result,
    guard: { oldMs: mean(0, 'guardMs'), newMs: mean(1, 'guardMs') },
    guardedWall: { oldMs: oldWall, newMs: newWall, dropPercent: (1 - newWall / oldWall) * 100 },
  };
}

// 沿用原冷开脚本的连接顺序与判断条件。独立的页面观察器不会提前放行这个读数。
export async function observeGuardedOpen(gate, started) {
  const page = await gate.waitTargets(60000);
  const guardMs = Date.now() - started;
  const cdp = await gate.connectCDP(page.webSocketDebuggerUrl);
  try {
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: gate.INIT_OBSERVERS });
    await gate.waitFor(cdp, `!!document.querySelector('.md-prose .md-code-node') && !!document.querySelector('.md-prose table')`, 60000);
    return { pageId: page.id, guardMs, firstColdOpenWallMs: Date.now() - started };
  } finally { cdp.close(); }
}

// 在初次导航的页面运行。首帧有遮罩也如实记录耗时，绝不把等人点击的时间加进基线。
function observeDocument() {
  return new Promise((resolve, reject) => {
    const observed = performance.now();
    const late = Boolean(document.querySelector('.md-prose .md-code-node') && document.querySelector('.md-prose table'));
    const tasks = [];
    const observer = new PerformanceObserver(list => {
      for (const entry of list.getEntries()) {
        if (entry.duration > 100) tasks.push({ start: entry.startTime, duration: entry.duration });
      }
    });
    if (!PerformanceObserver.supportedEntryTypes.includes('longtask')) throw new Error('No long task observer');
    observer.observe({ type: 'longtask', buffered: true });
    // 首次导航初期 WebView 可先回调 rAF，原生窗口和文字却仍未画完。只认目标正文自己的绘制记录。
    let draw = 0, frame = 0, mounted = 0;
    let root;
    const paint = new PerformanceObserver(list => {
      for (const entry of list.getEntries()) {
        if (entry.identifier === 'opening-document' && entry.renderTime > 0 && !draw) {
          draw = entry.renderTime;
          paint.disconnect();
          finish();
        }
      }
    });
    if (!PerformanceObserver.supportedEntryTypes.includes('element')) throw new Error('No element timing observer');
    paint.observe({ type: 'element', buffered: true });
    const watch = new MutationObserver(check);
    const timeout = setTimeout(() => {
      watch.disconnect();
      observer.disconnect();
      paint.disconnect();
      reject(new Error('First document not mounted or painted'));
    }, 30000);
    function check() {
      root = document.querySelector('.md-prose');
      const text = root?.querySelector('h1,p');
      if (!text || !root.querySelector('.md-code-node') || !root.querySelector('table')) return;
      mounted = performance.now();
      watch.disconnect();
      text.setAttribute('elementtiming', 'opening-document');
      requestAnimationFrame(() => setTimeout(() => { frame = performance.now(); finish(); }, 0));
    }
    function finish() {
      if (!frame || !draw) return;
      clearTimeout(timeout);
      const interactive = Math.max(draw, frame);
      const first = root.querySelector('h1,p')?.getBoundingClientRect();
      const hit = first && document.elementFromPoint(first.left + 5, first.top + first.height / 2);
      const covered = document.hidden || !hit || !root.contains(hit) || !!document.querySelector('.ov-mask');
      const codeBlocks = root.querySelectorAll('.md-code-node').length;
      const tables = root.querySelectorAll('table').length;
      const scripts = performance.getEntriesByType('resource').filter(e => e.name.includes('.js'));
      const nav = performance.getEntriesByType('navigation')[0];
      const marks = {
        display: [screen.width, screen.height, window.devicePixelRatio, navigator.userAgent],
        viewport: [window.innerWidth, window.innerHeight],
        origin: performance.timeOrigin, response: nav?.responseEnd, script: scripts[0]?.startTime,
        preview: scripts.find(e => e.name.includes('/prosemirror-'))?.startTime,
        observed, late, mounted, frame, draw, interactive, covered, codeBlocks, tables,
      };
      setTimeout(() => {
        observer.disconnect();
        resolve({ ...marks, followupMs: performance.now() - interactive, longTasks: tasks.filter(t => t.start >= interactive && t.start < interactive + 4000) });
      }, 4200);
    }
    watch.observe(document, { childList: true, subtree: true });
    check();
  });
}

async function observeFirstNavigation(gate, child) {
  const deadline = Date.now() + 30000;
  while (Date.now() < deadline && child.exitCode === null) {
    const pages = await fetch('http://127.0.0.1:' + gate.PORT + '/json/list').then(r => r.json()).catch(() => []);
    const page = pages.find(p => p.type === 'page' && (p.url.startsWith('http://127.0.0.1:' + gate.FAST_DEV_PORT + '/')
      || /^https?:\/\/tauri\.localhost\//.test(p.url)));
    if (page) {
      const cdp = await gate.connectCDP(page.webSocketDebuggerUrl);
      try {
        const metrics = await cdp.evaluate('(' + observeDocument + ')()');
        return { pageId: page.id, metrics };
      } catch (error) {
        if (!/Execution context was destroyed|Cannot find context|Inspected target navigated/.test(String(error))) throw error;
      } finally { cdp.close(); }
    }
    await gate.sleep(10);
  }
  throw new Error('Initial WebView navigation unavailable');
}

async function measure(sample) {
  if (process.platform !== 'win32') throw new Error('This measurement requires Windows/WebView2');
  const gate = await import('./gate-lib.mjs');
  const release = await gate.acquireGateLock('Markdown cold open');
  let child;
  try {
    const manifest = readJson(path.join(gate.RUN_DIR, 'native-gate-build/gate-build.json'));
    const exe = sha256(fs.readFileSync(gate.EXE));
    if (manifest.exeSha256 !== exe || path.resolve(manifest.exe) !== path.resolve(gate.EXE)
      || !(manifest.status === 'passed' || (manifest.mode === 'fast-dev' && manifest.status === 'dev-only'))
      || !sameProductSource(manifest.sourceAfter, sourceSnapshot(gate.REPO_ROOT))) {
      throw new Error('Stale or mismatched isolated build');
    }
    await new Promise((resolve, reject) => {
      const socket = net.connect({ host: '127.0.0.1', port: gate.PORT });
      socket.once('connect', () => { socket.destroy(); reject(new Error('CDP port already occupied')); });
      socket.once('error', error => error.code === 'ECONNREFUSED' ? resolve() : reject(error));
    });
    const body = fs.readFileSync(sample);
    const fixture = sha256(body);
    const instrument = sha256(JSON.stringify([
      sha256(fs.readFileSync(new URL(import.meta.url))),
      sha256(fs.readFileSync(new URL('./gate-lib.mjs', import.meta.url))), gate.HOST_GUARD,
    ]));
    const profile = randomUUID();
    const scratch = path.join(gate.RUN_DIR, 'cold-open', profile);
    fs.mkdirSync(scratch, { recursive: true });
    const env = { ...process.env, WEBVIEW2_USER_DATA_FOLDER: path.join(scratch, 'profile'), ZIEDIT_GATE_CONFIG_ROOT: path.join(scratch, 'config') };
    const started = Date.now();
    child = spawn(gate.EXE, [sample], { env, windowsHide: true, stdio: 'ignore' });
    const [guard, observation] = await Promise.all([
      observeGuardedOpen(gate, started),
      observeFirstNavigation(gate, child),
    ]);
    if (!guard.pageId || guard.pageId !== observation.pageId || gate.hostAbortReason()) throw new Error('Native target changed or interrupted');
    const { origin, response, script, preview, observed, mounted, frame, draw, interactive, display, ...details } = observation.metrics;
    const navMs = origin - started;
    // 只保存设备指纹，报告不写入主机名或本机目录。
    const host = sha256(JSON.stringify([os.hostname(), os.release(), os.arch(), os.cpus()[0]?.model, display]));
    return {
      protocol, host, instrument, fixture, bytes: body.length, profile, mode: manifest.mode, exe, product: manifest.sourceAfter.productSha256,
      frameMs: navMs + frame, drawMs: navMs + draw,
      started, guardMs: guard.guardMs, firstColdOpenWallMs: guard.firstColdOpenWallMs, hostLoad: gate.hostLoadSummary(),
      navMs, responseMs: navMs + response, scriptMs: navMs + script,
      previewMs: navMs + preview, observedMs: navMs + observed, mountMs: navMs + mounted, interactiveMs: navMs + interactive, ...details,
    };
  } finally {
    if (child) await gate.killChild(child);
    release();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [first, ...args] = process.argv.slice(2);
  if (first === '--compare' && args.length && args.length % 2 === 0) {
    const rows = args.map(file => readJson(file));
    const comparison = compareColdOpens(Array.from({ length: rows.length / 2 }, (_, i) => rows.slice(i * 2, i * 2 + 2)));
    console.log(JSON.stringify(comparison, null, 2));
    if (!comparison.verdict) process.exitCode = 1;
  } else if (first?.endsWith('.md') && args.length === 1) {
    const report = await measure(path.resolve(first));
    fs.writeFileSync(args[0], JSON.stringify(report, null, 2) + '\n', { flag: 'wx' });
    console.log(JSON.stringify(report));
  } else throw new Error('Expected <sample.md> <report.json> or --compare <old.json> <new.json> ...');
}
