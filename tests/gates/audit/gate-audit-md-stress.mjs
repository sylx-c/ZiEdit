// gate-audit-md-stress.mjs — Markdown 压力档定向门（US2：SC-003 / FR-011 / FR-014）。
// 五个字节精确的压力档：100 KiB 公式、500 KiB 密集、恰好 4 MiB、4 MiB + 1、8 MiB。登记每档实际挂载的表面；
// 准入档在源码、渲染预览、即时渲染三面各测滚动（滚轮四向、滚动条快速拖到底、键盘翻页），只在可编辑面测输入（键入、撤销、重做）；
// 超限档核验两个渲染入口在工具栏按钮、菜单项与快捷键三处一致不可用，并在源码面真实输入、滚动，8 MiB 档另验保存重开。
// 判据：输入与滚动用例期间主线程单次长任务不得超过 100 ms（PerformanceObserver longtask，与刷新率无关）；
// 打开与形态切换期间不得出现 2 秒以上的单次长任务；帧节律（rAF 间隔）单列记录，不作否决。
// 用法: node tests/gates/gate-audit-md-stress.mjs <out.json> <corpus 目录> [档名关键字]
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { EXE, RUN_DIR, acquireGateLock, waitTargets, connectCDP, setNativeWindowSize, killChild, sleep, waitFor, dismissOverlay,
  switchMdMode, pressKey, clickXY, createMouseDrag, reloadApp, waitMounted, readDisplayEnvironment } from '../gate-lib.mjs';

const outFile = path.resolve(process.argv[2] ?? path.join(RUN_DIR, 'results', 'md-stress.json'));
const corpusDir = path.resolve(process.argv[3] ?? '');
const PROFILE = process.argv.includes('--profile'); // 诊断用：每个计时阶段各取一份 CPU 剖面（采样会扰动计时，不用于判定）
const SLOW = process.argv.includes('--slow'); // 诊断用：给脚本回调计时，把每次长任务里最慢的几个回调记进结果（包装回调本身有开销，不用于判定）
const TRACE = process.argv.includes('--trace'); // 诊断用：逐阶段取浏览器跟踪，把每次 ≥50 ms 的主线程任务拆成样式重算、排版、绘制、脚本等（跟踪本身有开销，不用于判定）
const ONLY = process.argv.slice(4).find(arg => !arg.startsWith('--')) ?? '';
if (!corpusDir || !fs.existsSync(corpusDir)) throw new Error('用法: gate-audit-md-stress.mjs <out.json> <corpus 目录> [档名关键字]');
const LIMIT_TASK_MS = 100;          // 输入与滚动用例期间的单次长任务上限（规格成功尺度）
const LIMIT_MOUNT_MS = 2000;        // 打开与形态切换期间不得出现「数秒级」单次长任务
const scratchRoot = path.join(path.dirname(outFile), 'stress-scratch');
const TIMING_LOCK = path.join(path.dirname(outFile), '..', '..', 'timing.lock');
const TIERS = [
  { name: 'stress-math-100k.md', label: '100 KiB 公式密集', render: true },
  { name: 'stress-dense-500k.md', label: '500 KiB 密集混合', render: true },
  { name: 'stress-exact-4m.md', label: '恰好 4 MiB', render: true },
  { name: 'stress-over-4m-plus1.md', label: '4 MiB + 1', render: false },
  { name: 'stress-dense-8m.md', label: '8 MiB 公式与代码密集', render: false },
].filter(tier => tier.name.includes(ONLY));
const FORM_LABEL = { source: '源码视图', md: '渲染预览', wysiwyg: '即时渲染' };

/** 给 requestAnimationFrame / setTimeout 的回调与事件监听器计时：单次 ≥12 ms 的记下种类、名字与耗时，长任务归因用。移除监听时换回原函数。 */
const SLOW_HOOK = `(() => {
  const audit = window.__audit, wrappedOf = new WeakMap();
  const wrap = (kind, fn, name) => { const wrapped = function (...args) { const started = performance.now(); try { return fn.apply(this, args); } finally { const ms = performance.now() - started; if (ms >= 12) audit.slow.push({ t: Math.round(started), d: Math.round(ms), kind, name }); } }; return wrapped; };
  for (const kind of ['requestAnimationFrame', 'setTimeout']) {
    const original = window[kind].bind(window);
    window[kind] = (fn, ms, ...rest) => typeof fn === 'function' ? original(wrap(kind, fn, fn.name || String(fn).replace(/\\s+/g, ' ').slice(0, 70)), ms, ...rest) : original(fn, ms, ...rest);
  }
  const add = EventTarget.prototype.addEventListener, remove = EventTarget.prototype.removeEventListener;
  EventTarget.prototype.addEventListener = function (type, fn, options) {
    if (typeof fn !== 'function') return add.call(this, type, fn, options);
    const wrapped = wrap(type, fn, fn.name || String(fn).replace(/\\s+/g, ' ').slice(0, 70));
    wrappedOf.set(fn, wrapped);
    return add.call(this, type, wrapped, options);
  };
  EventTarget.prototype.removeEventListener = function (type, fn, options) { return remove.call(this, type, (typeof fn === 'function' && wrappedOf.get(fn)) || fn, options); };
})();`;
const OBSERVER = `(() => { window.__audit = { tasks: [], cadence: [], on: false, last: 0, phase: null, slow: [] };
  try { new PerformanceObserver(list => { for (const entry of list.getEntries()) window.__audit.tasks.push({ start: entry.startTime, duration: entry.duration }); }).observe({ type: 'longtask', buffered: true }); }
  catch (error) { window.__audit.observerError = String(error); }
  const tick = time => { const a = window.__audit; if (a.on) { if (a.last) a.cadence.push(time - a.last); a.last = time; } else a.last = 0; requestAnimationFrame(tick); };
  requestAnimationFrame(tick); })()` + (SLOW ? SLOW_HOOK : '');
const PROBE = `window.__stress = {
  form() {
    const kernel = window.__zieditTest?.getMarkdownSurface?.()?.kernel;
    const shown = el => { if (!el) return false; const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
    if (kernel?.view?.dom?.closest('.md-pm-surface') && shown(kernel.view.dom)) return kernel.mode === 'wysiwyg' ? 'wysiwyg' : 'md';
    return [...document.querySelectorAll('.cm-content')].some(shown) ? 'source' : null;
  },
  scroller() { return [...document.querySelectorAll('.md-pm-scroll')].find(el => el.getBoundingClientRect().height > 0) ?? [...document.querySelectorAll('.cm-scroller')].find(el => el.getBoundingClientRect().height > 0) ?? null; },
  /** 当前滚动容器与右轨的几何 */
  geometry() { const sc = this.scroller(); if (!sc) return null; const r = sc.getBoundingClientRect();
    const thumb = document.querySelector('#editorRail .vs-thumb'), track = document.querySelector('#editorRail .vscroll');
    const t = thumb?.getBoundingClientRect(), k = track?.getBoundingClientRect();
    return { left: r.left, top: r.top, width: r.width, height: r.height, scrollTop: sc.scrollTop, extent: sc.scrollHeight - sc.clientHeight, innerHeight: window.innerHeight,
      thumb: t && k ? { x: t.left + t.width / 2, y: t.top + t.height / 2, height: t.height } : null, track: k ? { bottom: k.bottom } : null,
      placeholdersInView: [...document.querySelectorAll('.md-pm-surface .md-prose .md-window-ph')].filter(el => { const b = el.getBoundingClientRect(); return b.bottom > r.top && b.top < r.bottom; }).length }; },
  /** 两个渲染入口在工具栏分段控件上的状态，以及渲染面是否已挂载 */
  entries() {
    const state = el => el ? { disabled: el.disabled === true || el.getAttribute('aria-disabled') === 'true' || el.classList.contains('disabled'), reason: el.title || el.getAttribute('aria-label') || '' } : null;
    return { toolbar: { preview: state(document.querySelector('[data-action="tbmd.preview"]')), ir: state(document.querySelector('[data-action="tbmd.ir"]')) }, surface: !!window.__zieditTest?.getMarkdownSurface?.() };
  },
  /** 文档里某个标记出现的次数（在页面内数，不把几 MiB 的正文传出来） */
  count(needle) { const instance = window.__zieditTest?.activity?.current?.instance; const kernel = window.__zieditTest?.getMarkdownSurface?.()?.kernel;
    const text = kernel ? kernel.getMarkdown() : (instance && typeof instance.getContent === 'function' ? instance.getContent() : null);
    return text === null ? -1 : text.split(needle).length - 1; },
  stats() { const surface = window.__zieditTest?.getMarkdownSurface?.(); const stats = surface?.windowStats?.() ?? null;
    return stats ? { active: stats.active, presented: stats.presented, placeholders: stats.placeholders, breaks: stats.oscillation?.breaks, settled: stats.reestimate?.settled } : null; },
  heading() { const surface = window.__zieditTest?.getMarkdownSurface?.(); try { return { current: surface?.currentHeadingIndex?.() ?? null, total: surface?.headings?.().length ?? null }; } catch { return null; } },
};`;

const out = { verdict: false, exe: EXE, exeSha256: crypto.createHash('sha256').update(fs.readFileSync(EXE)).digest('hex'), started: new Date().toISOString(),
  environment: { cpu: os.cpus()[0]?.model.trim(), cores: os.cpus().length, memoryGB: +(os.totalmem() / 2 ** 30).toFixed(1), freeMemoryGB: +(os.freemem() / 2 ** 30).toFixed(1), node: process.version, display: null },
  limits: { task: LIMIT_TASK_MS, mount: LIMIT_MOUNT_MS }, checks: [], tiers: [], errors: [] };
/** 停止跟踪并读回：把渲染进程主线程上每次 ≥50 ms 的任务按事件拆开（各事件的自身耗时，不含子事件），取最重的几项。 */
async function traceBreakdown(cdp) {
  const done = new Promise(resolve => { const off = cdp.on('Tracing.tracingComplete', event => { off(); resolve(event.stream); }); });
  await cdp.send('Tracing.end');
  const stream = await done;
  let text = '';
  for (;;) {
    const chunk = await cdp.send('IO.read', { handle: stream, size: 1 << 20 });
    text += chunk.base64Encoded ? Buffer.from(chunk.data, 'base64').toString('utf8') : chunk.data;
    if (chunk.eof) break;
  }
  await cdp.send('IO.close', { handle: stream });
  const trace = JSON.parse(text);
  const mains = new Set(trace.traceEvents.filter(event => event.ph === 'M' && event.name === 'thread_name' && event.args?.name === 'CrRendererMain').map(event => `${event.pid}:${event.tid}`));
  const slices = trace.traceEvents.filter(event => event.ph === 'X' && mains.has(`${event.pid}:${event.tid}`)).sort((a, b) => a.ts - b.ts || b.dur - a.dur);
  const stack = [], tasks = [];
  for (const slice of slices) {
    while (stack.length && stack[stack.length - 1].ts + stack[stack.length - 1].dur <= slice.ts) stack.pop();
    if (stack.length) {
      const parent = stack[stack.length - 1];
      parent.kids ??= [];
      parent.kids.push(slice);
    } else tasks.push(slice);
    stack.push(slice);
  }
  const describe = event => event.name === 'FunctionCall' ? `脚本 ${event.args?.data?.functionName || '(匿名)'} ${String(event.args?.data?.url ?? '').split('/').pop()}:${(event.args?.data?.lineNumber ?? 0) + 1}`
    : event.name === 'EventDispatch' ? `事件 ${event.args?.data?.type}` : event.name;
  const result = [];
  for (const task of tasks) {
    if (task.dur < 50000) continue;
    const parts = new Map();
    (function walk(event) { let own = event.dur; for (const kid of event.kids ?? []) { own -= kid.dur; walk(kid); } if (own > 0) parts.set(describe(event), (parts.get(describe(event)) ?? 0) + own); })(task);
    result.push({ ms: Math.round(task.dur / 1000), parts: [...parts].sort((a, b) => b[1] - a[1]).slice(0, 7).map(([name, us]) => `${name}=${Math.round(us / 1000)}`) });
  }
  return result;
}

const save = () => fs.writeFileSync(outFile, JSON.stringify(out, null, 2));
const check = (name, pass, detail = {}) => {
  out.checks.push({ name, pass: pass === null ? null : !!pass, ...detail }); save();
  console.log(`${pass === null ? 'NOTE' : pass ? 'PASS' : 'FAIL'} ${name} ${JSON.stringify(detail).slice(0, 420)}`);
};

fs.rmSync(scratchRoot, { recursive: true, force: true });
fs.mkdirSync(scratchRoot, { recursive: true });
for (const tier of TIERS) fs.copyFileSync(path.join(corpusDir, tier.name), path.join(scratchRoot, tier.name));
// 计时类门禁：先等原生串行锁，拿到后再挂 CPU 独占标记并留半分钟——别的流程的重命令看到标记会等，已经在跑的留出收尾时间，
// 避免负载把长任务与帧节律测脏；等锁期间不挂标记，不白占别人的构建时间
const releaseLock = await acquireGateLock('gate audit md stress', { waitMs: 25 * 60 * 1000 });
// 上一个原生实例可能刚释放锁、进程还在退出：单实例插件会把带文档的新启动转交给它，新进程直接退出，首启等不到标签。留出退出时间再拉起
await sleep(3000);
const profile = path.join(path.dirname(outFile), 'stress-profile-' + crypto.randomUUID());
const env = { ...process.env, WEBVIEW2_USER_DATA_FOLDER: profile, ZIEDIT_GATE_CONFIG_ROOT: profile + '-config' };
// 以一份无关的小文档启动：每个压力档的「打开」都是真实打开，而不是启动时已经开着的那一个
const neutral = path.join(scratchRoot, 'scroll-short.md');
fs.copyFileSync(path.join(corpusDir, 'scroll-short.md'), neutral);
const child = spawn(EXE, [neutral], { detached: true, stdio: 'ignore', env });
child.unref();
const openIn = file => { const other = spawn(EXE, [file], { stdio: 'ignore', windowsHide: true, env }); other.unref(); };
// 活动标签按标签上显示的名字认，不读 title：指针恰好停在新标签上时，自定义提示层会把原生 title 暂时摘成空串（见 common/ui-guards.ts）
const tabActive = file => `document.querySelector('.tab.active .tab-name')?.textContent?.toLowerCase()===${JSON.stringify(path.basename(file).toLowerCase())}`;
let cdp;
fs.writeFileSync(TIMING_LOCK, `gate-audit-md-stress ${process.pid} ${new Date().toISOString()}\n`);
try {
  await sleep(30000);
  cdp = await connectCDP((await waitTargets(60000)).webSocketDebuggerUrl);
  await setNativeWindowSize(child.pid, 1296, 841); await sleep(800);
  await cdp.send('Page.enable');
  // 测试桥登记 realFrames：帧内工作（状态栏、大纲、右轨）按生产的 rAF 排帧。不登记时测试桥走微任务模式，
  // 这些工作会并进输入事件所在的同一个任务，量出的长任务比使用者实际遇到的长（2026-12-06 即时渲染键入 113–117 ms，其中约 30 ms 是这一项）
  await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: 'window.__zieditTest = Object.assign(window.__zieditTest ??= {}, { realFrames: true });\n' + OBSERVER });
  await reloadApp(cdp); await waitMounted(cdp); await sleep(600);
  await cdp.evaluate(PROBE);
  await dismissOverlay(cdp);
  out.environment.display = await readDisplayEnvironment().catch(() => null);
  if (await cdp.evaluate('!!window.__audit.observerError')) throw new Error('长任务观察器不可用：' + await cdp.evaluate('window.__audit.observerError'));

  const settle = async () => {
    await sleep(300);
    await cdp.evaluate(`new Promise(resolve => { const t0 = performance.now(); let streak = 0; const tick = () => { const settled = window.__stress.stats()?.settled ?? true; streak = settled ? streak + 1 : 0; if (streak >= 6 || performance.now() - t0 > 20000) return resolve(1); setTimeout(tick, 150); }; tick(); })`);
    await sleep(300);
  };
  const open = async file => {
    for (let attempt = 1; ; attempt++) {
      openIn(file);
      if (await waitFor(cdp, tabActive(file), 15000).then(() => true, () => false)) return;
      if (attempt >= 3) throw new Error('open timeout: ' + path.basename(file));
      check(`打开压力档重试（${path.basename(file)}，第 ${attempt} 次转交未生效）`, null, {});
    }
  };
  const currentForm = () => cdp.evaluate('window.__stress.form()');
  const formIs = form => `window.__stress.form() === ${JSON.stringify(form)}`;
  const toForm = async (file, form) => { await switchMdMode(cdp, FORM_LABEL[form]); await waitFor(cdp, `${tabActive(file)} && ${formIs(form)}`, 180000); };
  /** 一个计时阶段：期间记录主线程长任务与帧节律 */
  const begin = async label => {
    if (TRACE) await cdp.send('Tracing.start', { categories: 'devtools.timeline,disabled-by-default-devtools.timeline,v8.execute,disabled-by-default-v8.gc,toplevel', transferMode: 'ReturnAsStream' });
    if (PROFILE) { await cdp.send('Profiler.enable'); await cdp.send('Profiler.setSamplingInterval', { interval: 250 }); await cdp.send('Profiler.start'); }
    return cdp.evaluate(`(() => { window.__audit.phase = { label: ${JSON.stringify(label)}, start: performance.now(), from: window.__audit.tasks.length, cadenceFrom: window.__audit.cadence.length }; window.__audit.on = true; return 1; })()`);
  };
  const end = async kind => {
    const phase = await cdp.evaluate(`(() => { const a = window.__audit, p = a.phase; a.on = false; const tasks = a.tasks.slice(p.from), cadence = a.cadence.slice(p.cadenceFrom).sort((x, y) => x - y);
      const at = f => cadence.length ? +cadence[Math.min(cadence.length - 1, Math.floor(cadence.length * f))].toFixed(1) : null;
      return { label: p.label, kind: ${JSON.stringify(kind)}, ms: +(performance.now() - p.start).toFixed(0), taskCount: tasks.length, longest: tasks.length ? +Math.max(...tasks.map(t => t.duration)).toFixed(1) : 0,
        over: tasks.filter(t => t.duration > ${LIMIT_TASK_MS}).length, frames: cadence.length, cadence: { p50: at(0.5), p95: at(0.95), max: cadence.length ? +cadence[cadence.length - 1].toFixed(1) : null } }; })()`);
    if (PROFILE) {
      // 剖面在读取计时之后才落盘：Profiler.stop 的往返不进计时
      const { profile } = await cdp.send('Profiler.stop');
      const dir = outFile + '.profiles';
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, phase.label.replace(/[^\w\u4e00-\u9fa5]+/g, '_') + '.cpuprofile'), JSON.stringify(profile));
    }
    if (SLOW) {
      // 长任务归因：本阶段每次 ≥50 ms 的长任务里最慢的几个脚本回调；一个都没有，说明耗时在样式、排版或绘制，不在脚本里
      phase.slow = await cdp.evaluate(`window.__audit.tasks.slice(window.__audit.phase.from).filter(t => t.duration >= 50).map(t => ({ ms: Math.round(t.duration), callbacks: window.__audit.slow.filter(s => s.t >= t.start - 2 && s.t <= t.start + t.duration).sort((x, y) => y.d - x.d).slice(0, 6).map(s => s.kind + ':' + s.name.slice(0, 70) + '=' + s.d) }))`);
      for (const item of phase.slow) console.log(`     长任务 ${item.ms} ms：${item.callbacks.join('；') || '没有超过 12 ms 的脚本回调（耗时在样式、排版或绘制）'}`);
    }
    if (TRACE) {
      // 主线程任务拆解：样式重算、排版、绘制各占多少，脚本落在哪个函数（事件、定时器、帧回调或微任务里的哪一段）
      phase.breakdown = await traceBreakdown(cdp);
      for (const item of phase.breakdown) console.log(`     主线程任务 ${item.ms} ms：${item.parts.join('；')}`);
    }
    phase.pass = kind === 'mount' ? phase.longest < LIMIT_MOUNT_MS : phase.over === 0;
    out.checks.push(phase); save();
    console.log(`${phase.pass ? 'PASS' : 'FAIL'} [${phase.label}] 用时 ${phase.ms} ms，长任务 ${phase.taskCount} 次（最长 ${phase.longest} ms），帧节律 p50 ${phase.cadence.p50} / p95 ${phase.cadence.p95} / 最大 ${phase.cadence.max} ms`);
    return phase;
  };
  const setTop = async value => { await cdp.evaluate(`(() => { const sc = window.__stress.scroller(); sc.scrollTop = ${value}; return sc.scrollTop; })()`); await sleep(160); };
  const center = g => ({ x: Math.round(g.left + g.width / 2), y: Math.round(g.top + g.height / 2) });
  const wheelAt = async (point, deltaY) => {
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: point.x, y: point.y });
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: point.x, y: point.y, deltaX: 0, deltaY });
  };
  /** 打开「视图 → Markdown」子菜单读三项状态（与切换形态同一条菜单路径），读完 Escape 关闭 */
  const menuStates = async () => {
    const at = expr => cdp.evaluate(`(() => { const el = ${expr}; if (!el) return null; const r = el.getBoundingClientRect(); return r.width > 0 ? { x: r.left + Math.min(r.width / 2, 40), y: r.top + r.height / 2 } : null; })()`);
    await cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Alt', code: 'AltLeft', windowsVirtualKeyCode: 18, modifiers: 1 });
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Alt', code: 'AltLeft', windowsVirtualKeyCode: 18 }); await sleep(350);
    const view = await at(`[...document.querySelectorAll('.menu-item')].find(e => (e.querySelector('.mi-label')?.textContent ?? e.textContent ?? '').trim().includes('视图'))`);
    if (!view) return null;
    await clickXY(cdp, view.x, view.y); await sleep(350);
    const sub = await at(`[...document.querySelectorAll('.menu-dropdown .menu-action.has-sub')].find(e => (e.querySelector('.ma-label')?.textContent ?? '').trim() === 'Markdown')`);
    if (!sub) { await pressKey(cdp, 'Escape', 'Escape', 27); return null; }
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: sub.x, y: sub.y }); await sleep(400);
    const states = await cdp.evaluate(`(() => { const pick = label => { const el = [...document.querySelectorAll('.menu-dropdown.sub .menu-action')].find(e => [(e.querySelector('.ma-label')?.textContent ?? ''), e.getAttribute('aria-label') ?? ''].some(text => text.trim() === label)); return el ? { disabled: el.classList.contains('disabled') || el.getAttribute('aria-disabled') === 'true' } : null; };
      return { preview: pick('渲染预览'), ir: pick('即时渲染'), source: pick('源码视图') }; })()`);
    await pressKey(cdp, 'Escape', 'Escape', 27); await sleep(150); await pressKey(cdp, 'Escape', 'Escape', 27); await sleep(200);
    return states;
  };

  for (const tier of TIERS) {
    const file = path.join(scratchRoot, tier.name);
    const bytes = fs.statSync(file).size;
    const record = { tier: tier.name, label: tier.label, bytes, sha256: crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex'), phases: [], surfaces: {}, input: {}, page: {}, drag: {} };
    out.tiers.push(record); save();
    await begin(`open:${tier.label}`);
    await open(file);
    await waitFor(cdp, `!!document.querySelector('.cm-content, .md-pm-surface .md-prose')`, 120000);
    record.phases.push(await end('mount'));
    await settle();
    record.initialForm = await currentForm();
    record.entries = await cdp.evaluate('window.__stress.entries()');

    if (!tier.render) {
      // 超限档：两个渲染入口在工具栏、菜单与快捷键三处一致不可用；只在源码面操作
      record.menu = await menuStates();
      await pressKey(cdp, '/', 'Slash', 191, 2); await sleep(700);
      const shortcutStays = (await currentForm()) === 'source';
      record.surfaces.mounted = 'source';
      check(`${tier.label}：两个渲染入口在工具栏、菜单、快捷键三处一致不可用`, record.initialForm === 'source' && record.entries.surface === false
        && record.entries.toolbar.preview?.disabled === true && record.entries.toolbar.ir?.disabled === true && record.menu?.preview?.disabled === true && record.menu?.ir?.disabled === true && record.menu?.source?.disabled === false && shortcutStays,
        { toolbar: record.entries.toolbar, menu: record.menu, renderSurfaceMounted: record.entries.surface, shortcutStays });
    }

    for (const form of (tier.render ? ['source', 'md', 'wysiwyg'] : ['source'])) {
      if ((await currentForm()) !== form) {
        await begin(`switch:${tier.label}:${FORM_LABEL[form]}`);
        await toForm(file, form);
        record.phases.push(await end('mount'));
      }
      await settle();
      record.surfaces[form] = await cdp.evaluate('window.__stress.stats()');
      // 滚动：顶端向下、中段向下、中段向上、近底向上
      for (const [name, ratio, dir] of [['顶端向下', 0, 1], ['中段向下', 0.5, 1], ['中段向上', 0.5, -1], ['近底向上', 0.98, -1]]) {
        const g0 = await cdp.evaluate('window.__stress.geometry()');
        await setTop(Math.round(g0.extent * ratio));
        const g = await cdp.evaluate('window.__stress.geometry()');
        await begin(`scroll:${tier.label}:${FORM_LABEL[form]}:${name}`);
        await wheelAt(center(g), dir * 120); await sleep(700);
        record.phases.push(await end('scroll'));
      }
      // 滚动条快速拖到底
      await setTop(0);
      const g = await cdp.evaluate('window.__stress.geometry()');
      if (g?.thumb && g.thumb.height > 0) {
        await begin(`scroll:${tier.label}:${FORM_LABEL[form]}:拖动到底`);
        const drag = createMouseDrag(cdp);
        try {
          await drag.press({ x: Math.round(g.thumb.x), y: Math.round(g.thumb.y) });
          // 终点拖到轨道下沿：指针停在下沿时拇指中心已越过行程末端，右轨把超出部分夹到 1，正文必须真正到底。
          // 合成指针事件落在视口之外不会送达页面（真实拖动有系统捕获，合成事件没有），终点夹在视口内
          const yAt = fraction => Math.min(g.innerHeight - 1, Math.round(g.thumb.y + (g.track.bottom + g.thumb.height - g.thumb.y) * fraction));
          for (const fraction of [0.4, 0.8, 1]) await drag.move({ x: Math.round(g.thumb.x), y: yAt(fraction) });
        } finally { await drag.release(); }
        await settle(); await sleep(400);
        record.phases.push(await end('scroll'));
        const after = await cdp.evaluate('({ geometry: window.__stress.geometry(), heading: window.__stress.heading(), stats: window.__stress.stats(), dpr: devicePixelRatio })');
        // 贴底判据：滚动位置离可滚动终点不超过 2 px。总高与视口高都是取整后的读数，滚动位置又按物理像素取整，差一两像素仍是在底
        const gap = +(after.geometry.extent - after.geometry.scrollTop).toFixed(2);
        record.drag[form] = { atEnd: gap <= 2, gap, dpr: after.dpr, placeholdersInView: after.geometry.placeholdersInView, heading: after.heading, breaks: after.stats?.breaks ?? null };
      }
      // 键盘翻页
      await setTop(0);
      const g2 = await cdp.evaluate('window.__stress.geometry()');
      await begin(`scroll:${tier.label}:${FORM_LABEL[form]}:键盘翻页`);
      await clickXY(cdp, center(g2).x, center(g2).y);
      await pressKey(cdp, 'PageDown', 'PageDown', 34); await sleep(250); await pressKey(cdp, 'PageDown', 'PageDown', 34); await sleep(500);
      record.phases.push(await end('scroll'));
      record.page[form] = (await cdp.evaluate('window.__stress.geometry()')).scrollTop;
      // 输入：只在可编辑面（源码、即时渲染）——真实键入、撤销、重做
      if (form !== 'md') {
        await setTop(0);
        const g3 = await cdp.evaluate('window.__stress.geometry()');
        await clickXY(cdp, center(g3).x, center(g3).y); await sleep(200);
        await begin(`input:${tier.label}:${FORM_LABEL[form]}`);
        await cdp.send('Input.insertText', { text: 'STRESSPROBE' }); await sleep(200);
        await pressKey(cdp, 'z', 'KeyZ', 90, 2); await sleep(200);
        await pressKey(cdp, 'y', 'KeyY', 89, 2); await sleep(250);
        record.phases.push(await end('input'));
        const once = await cdp.evaluate('window.__stress.count("STRESSPROBE")');
        await pressKey(cdp, 'z', 'KeyZ', 90, 2); await sleep(250);
        const afterUndo = await cdp.evaluate('window.__stress.count("STRESSPROBE")');
        record.input[form] = { markerAfterRedo: once, afterUndo };
        check(`${tier.label} ${FORM_LABEL[form]}：键入后撤销再重做恰出现一次，再撤销清除`, once === 1 && afterUndo === 0, record.input[form]);
      }
    }
    if (tier.name === 'stress-dense-8m.md') {
      // 8 MiB 源码：在文首真实键入、保存、关标签重开，按字节核对
      await setTop(0);
      const g = await cdp.evaluate('window.__stress.geometry()');
      await clickXY(cdp, center(g).x, center(g).y); await sleep(200);
      await pressKey(cdp, 'Home', 'Home', 36, 2); await sleep(150);
      await cdp.send('Input.insertText', { text: 'SAVEMARK8M' }); await sleep(300);
      await begin(`save:${tier.label}`);
      await pressKey(cdp, 's', 'KeyS', 83, 2);
      let saved = false;
      for (let i = 0; i < 120 && !saved; i++) { await sleep(250); saved = fs.existsSync(file) && fs.statSync(file).size !== bytes; }
      record.phases.push(await end('mount')); // 保存是一次性操作：只记录，不以输入与滚动的 100 ms 判据否决
      const onDisk = saved ? fs.readFileSync(file) : null;
      const original = fs.readFileSync(path.join(corpusDir, tier.name));
      const identical = !!onDisk && onDisk.length === original.length + 'SAVEMARK8M'.length && onDisk.subarray(0, 'SAVEMARK8M'.length).toString() === 'SAVEMARK8M' && onDisk.subarray('SAVEMARK8M'.length).equals(original);
      await pressKey(cdp, 'w', 'KeyW', 87, 2); await sleep(900);
      await open(file); await waitFor(cdp, `${tabActive(file)} && ${formIs('source')}`, 120000); await settle();
      const reopened = await cdp.evaluate('window.__stress.count("SAVEMARK8M")');
      check('8 MiB 源码：文首键入后保存，重开后内容一致', saved && identical && reopened === 1, { saved, bytes: onDisk?.length ?? null, expected: original.length + 'SAVEMARK8M'.length, reopenedMarker: reopened });
      fs.copyFileSync(path.join(corpusDir, tier.name), file);
    }
    if (tier.render) {
      // 快速拖到底：正文到末端，视口里没有滞留的占位块，换窗振荡熔断从未触发
      for (const form of ['md', 'wysiwyg']) {
        const drag = record.drag[form];
        if (drag) check(`${tier.label} ${FORM_LABEL[form]}：快速拖到底后正文到底、视口无空白块、换窗不振荡`, drag.atEnd && drag.placeholdersInView === 0 && (drag.breaks === null || drag.breaks === 0), drag);
      }
    }
    // 关掉本档标签，避免后面的档带着前几档的大文档一起跑（先保存，保证不弹放弃确认）
    if (tier.name !== TIERS.at(-1).name) { await pressKey(cdp, 's', 'KeyS', 83, 2); await sleep(400); await pressKey(cdp, 'w', 'KeyW', 87, 2); await sleep(700); }
  }
} catch (error) {
  out.errors.push(String(error?.stack ?? error).slice(0, 900)); save(); console.error('ERROR ' + String(error?.message ?? error));
} finally {
  try { cdp?.close(); } catch {}
  await killChild(child);
  await releaseLock();
  fs.rmSync(TIMING_LOCK, { force: true });
}
out.finished = new Date().toISOString();
const failed = out.checks.filter(item => item.pass === false);
out.summary = { tiers: out.tiers.length, checks: out.checks.length, failed: failed.length,
  longestInputOrScroll: Math.max(0, ...out.checks.filter(item => item.kind && item.kind !== 'mount').map(item => item.longest ?? 0)),
  longestMount: Math.max(0, ...out.checks.filter(item => item.kind === 'mount').map(item => item.longest ?? 0)) };
out.verdict = out.errors.length === 0 && out.tiers.length > 0 && failed.length === 0;
save();
for (const item of failed) console.log(`FAIL ${item.name ?? item.label} ${JSON.stringify(item).slice(0, 360)}`);
console.log(`verdict: ${out.verdict ? 'PASS' : 'FAIL'} tiers=${out.summary.tiers} checks=${out.summary.checks} failed=${out.summary.failed} errors=${out.errors.length} → ${outFile}`);
process.exit(out.verdict ? 0 : 1);
