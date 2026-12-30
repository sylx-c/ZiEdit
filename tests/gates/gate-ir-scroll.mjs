// gate-ir-scroll.mjs — 即时渲染 PM 面滚动帧时间门禁（补 F 门禁盲区：F 只测三形态几何，不测 PM 滚轮帧）
// 用法: node tests/gates/gate-ir-scroll.mjs <corpus.md> <out.json>
// 口径：CDP 滚轮下扫+上扫（与取证探针同构）。欢迎模态驱散复用 gate-lib dismissOverlay
//   （Esc 优先、兜底点击打遮罩自身；原内联角落 (6,6) 点击会命中菜单栏劫持键盘），
//   未驱散即 fail-closed。
// 判据（60Hz 硬性否决，废除旧 32Hz 豁免）：
//   启动前强制校验未锁屏且稳态刷新率 ≥55Hz；
//   全文档滚动期 >34ms 帧数与去表格基线（.md-prose table{display:none}）对比，容差 +2（硬否决）；
//   全文档 rAF p95 与去表格基线对比（容差 +2ms）及 ≤32ms 绝对帧预算（硬否决）；
//   可滚动却 scrollTop 不动、采样器缺失、longtask 超既有预算、语料含表但 PM 没挂出正常 table、不在 PM 面，一律 FAIL。
// 语料参数化：任意 markdown。含 GFM 分隔行时先把光标放到表前并滚入视口，确认表格件挂上。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { RUN_DIR, EXE, PORT, GATE_ENV, GATE_BUDGET, INIT_OBSERVERS, RAF_SAMPLER, PM_VIEW_EXPR, connectCDP, reloadApp, waitTargets, waitMounted, dismissOverlay, killChild, percentile, switchMdMode, setNativeWindowSize, waitFor, ensure60HzDisplay, gateLaunchEnv } from './gate-lib.mjs';
import { HARD_60HZ_CRITERIA, irScrollFrameProblems } from './gate-criteria.mjs';

const corpusArg = process.argv[2];
const outFileArg = process.argv[3];
if (!corpusArg || !outFileArg || corpusArg.startsWith('--')) {
  console.error('用法: node tests/gates/gate-ir-scroll.mjs <corpus.md> <out.json>');
  process.exit(1);
}
const corpus = path.resolve(corpusArg);
const outFile = path.resolve(outFileArg);
fs.mkdirSync(path.dirname(outFile), { recursive: true });
const webviewDir = process.env.ZIEDIT_GATE_PROFILE_ROOT ? path.join(process.env.ZIEDIT_GATE_PROFILE_ROOT,'ir-' + path.basename(corpus)) : path.join(RUN_DIR, 'profiles/ir-scroll-' + Date.now());
const WHEELS = 24;
const WHEEL_GAP_MS = 70;
const WHEEL_DELTA = 280;
const OVER_MS = 34 * GATE_BUDGET.frameMultiplier;
const FRAME_TOLERANCE = HARD_60HZ_CRITERIA.over34FrameTolerance;
const P95_TOLERANCE_MS = HARD_60HZ_CRITERIA.p95RelativeToleranceMs * GATE_BUDGET.frameMultiplier;
const FRAME_P95_BUDGET_MS = HARD_60HZ_CRITERIA.frameP95MaxMs * GATE_BUDGET.frameMultiplier;

const text = fs.readFileSync(corpus, 'utf8');
const tableSeps = (text.match(/^\|[-\s|]*---/gm) || []).length;
const out = {
  sha256: crypto.createHash('sha256').update(fs.readFileSync(EXE)).digest('hex'),
  build: { exe: EXE, corpus, corpusBytes: Buffer.byteLength(text, 'utf8'), tableSeps, wheels: WHEELS, wheelDelta: WHEEL_DELTA, overMs: OVER_MS, frameTolerance: FRAME_TOLERANCE, p95ToleranceMs: P95_TOLERANCE_MS, frameP95BudgetMs: FRAME_P95_BUDGET_MS, port: PORT, machine: { platform: process.platform, node: process.version } },
  rounds: [],
};
const save = () => fs.writeFileSync(outFile, JSON.stringify(out, null, 2));
Object.assign(out.build, { environment: GATE_ENV, budgets: GATE_BUDGET });

async function dismissWelcome(cdp) {
  // 统一口径：gate-lib dismissOverlay（遮罩自身点击 + 菜单收口，原角落点击命中菜单栏劫持键盘）。
  return dismissOverlay(cdp);
}

async function sweep(cdp) {
  const point = await cdp.evaluate(`(() => {
    const v = ${PM_VIEW_EXPR}, sc = v?.dom.closest('.md-pm-scroll');
    if (!v || !sc) throw new Error('current PM scroller unavailable');
    const r = sc.getBoundingClientRect();
    if (r.width < 4 || r.height < 4) throw new Error('current PM scroller is not visible');
    return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + Math.min(200, r.height / 2)) };
  })()`);
  await cdp.evaluate(`(() => {
    const sc = ${PM_VIEW_EXPR}?.dom.closest('.md-pm-scroll');
    if (!sc) throw new Error('current PM scroller unavailable');
    window.__gateScroll = { min: sc.scrollTop, max: sc.scrollTop };
    if (window.__gateScrollOnFor !== sc) {
      window.__gateScrollOnFor = sc;
      sc.addEventListener('scroll', () => {
        const y = sc.scrollTop;
        if (y < window.__gateScroll.min) window.__gateScroll.min = y;
        if (y > window.__gateScroll.max) window.__gateScroll.max = y;
      }, { passive: true });
    }
    window.__gateSweepLongtaskStart = performance.now();
    return 1;
  })()`);
  await cdp.evaluate('window.__gateFrameEvents = []; window.__gateScrollPhase = "down"; window.__rafStart()');
  const before = await cdp.evaluate(`${PM_VIEW_EXPR}?.dom.closest('.md-pm-scroll')?.scrollTop`);
  for (let i = 0; i < WHEELS; i++) {
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: point.x, y: point.y, deltaX: 0, deltaY: WHEEL_DELTA });
    await new Promise(r => setTimeout(r, WHEEL_GAP_MS));
  }
  await cdp.evaluate('window.__gateScrollPhase = "up"');
  for (let i = 0; i < WHEELS; i++) {
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: point.x, y: point.y, deltaX: 0, deltaY: -WHEEL_DELTA });
    await new Promise(r => setTimeout(r, WHEEL_GAP_MS));
  }
  await new Promise(r => setTimeout(r, 250));
  const frames = await cdp.evaluate('window.__rafStop()');
  const range = await cdp.evaluate('window.__gateScroll');
  // 长任务数组必须在场：观察器注册失败时不能按「零长任务」空判通过
  if (!(await cdp.evaluate('Array.isArray(window.__gate?.longtasks)'))) throw new Error('longtask observer is missing: cannot judge scroll long tasks');
  const diagnostics = await cdp.evaluate(`(() => {
    const start = window.__gateSweepLongtaskStart;
    const longtasks = (window.__gate?.longtasks || []).filter(t => t.start > start);
    return {
      over34Events: window.__gateFrameEvents.filter(f => f.dur > ${OVER_MS}),
      over34EventsThresholdMs: ${OVER_MS},
      longtasks: { count: longtasks.length, overBudget: longtasks.filter(t => t.dur > ${GATE_BUDGET.scrollLongtaskMs}).length,
        maxDur: longtasks.length ? Math.max(...longtasks.map(t => t.dur)) : 0, events: longtasks },
      pmSurface: { mode: window.__zieditTest?.getMarkdownSurface?.()?.kernel?.mode ?? null,
        tables: ${PM_VIEW_EXPR}?.dom.querySelectorAll('table').length ?? 0 },
      capturedAt: performance.now()
    };
  })()`);
  const sorted = [...(frames || [])].sort((a, b) => a - b);
  return {
    point, before,
    n: sorted.length,
    p50: percentile(sorted, 0.5),
    p95: percentile(sorted, 0.95),
    max: sorted.length ? sorted[sorted.length - 1] : 0,
    over34: (frames || []).filter(x => x > OVER_MS).length,
    scrollMin: range?.min ?? before,
    scrollMax: range?.max ?? before,
    moved: Math.abs((range?.max ?? before) - (range?.min ?? before)) > 40,
    ...diagnostics,
  };
}

async function runRound() {
  const rec = { round: 0, kind: 'persistent-profile' };
  out.rounds.push(rec); save();
  rec.displayPreflight = await ensure60HzDisplay();
  const child = spawn(EXE, [corpus], {
    detached: true, stdio: 'ignore',
    env: gateLaunchEnv({ profileDir: webviewDir, configDir: webviewDir + '-config' }),
  });
  child.unref();
  try {
    const target = await waitTargets(60000);
    const cdp = await connectCDP(target.webSocketDebuggerUrl);
    await cdp.send('Page.enable'); await cdp.send('Runtime.enable');
    await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: INIT_OBSERVERS });
    await reloadApp(cdp);
    await waitMounted(cdp, 180000);
    await setNativeWindowSize(child.pid, 1296, 841);
    rec.environment = await cdp.evaluate(`({ userAgent:navigator.userAgent, scale:devicePixelRatio, width:innerWidth, height:innerHeight,
      gpu:(() => { const gl=document.createElement('canvas').getContext('webgl'); const ext=gl?.getExtension('WEBGL_debug_renderer_info'); return ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : null; })() })`);
    // 保留共享采样器原 frames/启停语义，仅在同一 tick 记录时间与当前位置。
    await cdp.evaluate(RAF_SAMPLER.replace('last = t;', `
      const sc = ${PM_VIEW_EXPR}?.dom.closest('.md-pm-scroll');
      const maxTop = sc ? Math.max(0, sc.scrollHeight - sc.clientHeight) : 0;
      window.__gateFrameEvents.push({ start: last, end: t, dur: window.__raf.frames[window.__raf.frames.length - 1], phase: window.__gateScrollPhase, scrollTop: sc?.scrollTop ?? null, progress: sc ? (maxTop > 0 ? sc.scrollTop / maxTop : 0) : null });
      last = t;
    `));
    await new Promise(r => setTimeout(r, 1500));
    const welcomeGone = await dismissWelcome(cdp);
    rec.welcome = { dismissed: welcomeGone }; save();
    if (!welcomeGone) throw new Error('welcome/overlay modal not dismissible — input cannot land (fail-closed)');

    // 出厂默认源码：经真实菜单切到统一 PM 即时渲染面。
    await switchMdMode(cdp, '即时渲染'); rec.switchedToWysiwyg = true; save();
    await waitFor(cdp, `window.__zieditTest?.getMarkdownSurface?.()?.kernel?.mode === 'wysiwyg' && !!${PM_VIEW_EXPR}?.dom.closest('.md-pm-scroll')`, 180000);
    await new Promise(r => setTimeout(r, 2000));
    const face = await cdp.evaluate(`(() => { const surface = window.__zieditTest?.getMarkdownSurface?.(); const v = ${PM_VIEW_EXPR}; return surface?.kernel?.mode === 'wysiwyg' && v?.dom.matches('.md-pm-surface .md-prose') ? 'pm-wysiwyg' : 'other'; })()`);
    if (face !== 'pm-wysiwyg') throw new Error('not on PM wysiwyg surface (fail-closed)');
    const samplerOk = await cdp.evaluate('typeof window.__rafStart === "function" && typeof window.__rafStop === "function"');
    if (!samplerOk) throw new Error('rAF sampler missing (fail-closed)');

    if (tableSeps > 0) {
      const landed = await cdp.evaluate(`(() => {
        const v = ${PM_VIEW_EXPR}; if (!v) throw new Error('PM view unavailable');
        const doc = v.state.doc; let tablePos = -1;
        doc.descendants((node, pos) => { if (tablePos < 0 && node.type.name === 'table') { tablePos = pos; return false; } return tablePos < 0; });
        if (tablePos < 0) return null;
        const Selection = v.state.selection.constructor;
        const selection = Selection.near(doc.resolve(tablePos + 1), 1);
        v.dispatch(v.state.tr.setSelection(selection).scrollIntoView()); v.focus();
        return { position: tablePos, selection: { anchor: selection.anchor, head: selection.head } };
      })()`);
      if (!landed) throw new Error('corpus has table separators but no PM table node (fail-closed)');
      rec.tableLanding = landed;
      await waitFor(cdp, `(${PM_VIEW_EXPR}?.dom.querySelectorAll('table').length ?? 0) > 0`, 8000);
      rec.tablesMounted = await cdp.evaluate(`${PM_VIEW_EXPR}?.dom.querySelectorAll('table').length ?? 0`);
      if (!rec.tablesMounted) throw new Error('corpus has tables but PM mounted none (fail-closed)');
    }

    await cdp.evaluate(`(() => { const sc = ${PM_VIEW_EXPR}?.dom.closest('.md-pm-scroll'); if (!sc) throw new Error('PM scroller missing'); sc.scrollTop = 0; })()`);
    await new Promise(r => setTimeout(r, 200));
    const geom = await cdp.evaluate(`(() => { const sc = ${PM_VIEW_EXPR}?.dom.closest('.md-pm-scroll'); if (!sc) throw new Error('PM scroller missing'); return { scrollH: sc.scrollHeight, clientH: sc.clientHeight }; })()`);
    rec.full = await sweep(cdp);
    rec.full.canScroll = geom.scrollH - geom.clientH > 80;
    if (rec.full.canScroll && !rec.full.moved) throw new Error('wheel did not move scrollTop (fail-closed)');
    if (rec.full.n < 20) throw new Error(`rAF frames missing (${rec.full.n}, fail-closed)`);

    await cdp.evaluate(`(() => { let s = document.getElementById('gate-pm-hide-tables'); if (!s) { s = document.createElement('style'); s.id = 'gate-pm-hide-tables'; document.head.appendChild(s); } s.textContent = '.md-pm-surface .md-prose table{display:none!important}'; return 1; })()`);
    await new Promise(r => setTimeout(r, 200));
    const hiddenGeom = await cdp.evaluate(`(() => {
      const v = ${PM_VIEW_EXPR}, sc = v?.dom.closest('.md-pm-scroll'); if (!v || !sc) throw new Error('PM scroller missing');
      sc.scrollTop = 0;
      const tables = [...v.dom.querySelectorAll('table')], displays = tables.map(table => getComputedStyle(table).display);
      return { scrollH: sc.scrollHeight, clientH: sc.clientHeight, tableCount: tables.length, displays,
        display: displays[0] ?? null, rule: document.getElementById('gate-pm-hide-tables')?.textContent || '' };
    })()`);
    rec.baseline = await sweep(cdp);
    rec.baseline.canScroll = hiddenGeom.scrollH - hiddenGeom.clientH > 80;
    rec.baseline.display = hiddenGeom.display;
    rec.baseline.tableCount = hiddenGeom.tableCount;
    if (hiddenGeom.rule.includes('.md-prose table') === false || hiddenGeom.rule.includes('display:none') === false) throw new Error('normal PM table hide rule missing (fail-closed)');
    if (hiddenGeom.tableCount > 0 && hiddenGeom.displays.some(display => display !== 'none')) throw new Error('normal PM table hide did not apply to every table (fail-closed)');
    // 表数量不再要求与落点时相等：阅读面按视口窗口呈现后，页面里的表随滚动换窗而增减（整篇呈现时才恒定）。
    // 真正要守的是「隐藏对页面里每张表都生效」（上一条）与「隐藏后仍可滚、滚动有响应」（下面两条）。
    rec.baseline.tablesAtHide = hiddenGeom.tableCount;
    if (rec.baseline.canScroll && !rec.baseline.moved) throw new Error('baseline wheel did not move scrollTop (fail-closed)');
    if (rec.baseline.n < 20) throw new Error(`baseline rAF frames missing (${rec.baseline.n}, fail-closed)`);

    rec.frameRhythm = {
      policy: 'hard-60hz-gating',
      overBudgetFrames: rec.full.over34 > rec.baseline.over34 + FRAME_TOLERANCE,
      p95AboveRelativeTolerance: rec.full.p95 > rec.baseline.p95 + P95_TOLERANCE_MS,
      p95AboveAbsoluteBudget: rec.full.p95 > FRAME_P95_BUDGET_MS,
      fullOver34: rec.full.over34, baselineOver34: rec.baseline.over34,
      fullP95: rec.full.p95, baselineP95: rec.baseline.p95,
    };
    const reasons = [
      ...irScrollFrameProblems({ full: rec.full, baseline: rec.baseline, frameMultiplier: GATE_BUDGET.frameMultiplier }),
    ];
    for (const [label, sample] of [['full', rec.full], ['baseline', rec.baseline]]) {
      if (sample.longtasks.overBudget > 0) reasons.push(`${label}: longtask>${GATE_BUDGET.scrollLongtaskMs}ms × ${sample.longtasks.overBudget}`);
    }
    rec.failReasons = reasons;
    rec.verdict = reasons.length === 0;
    save();
    await cdp.close();
  } finally {
    await killChild(child);
  }
  return rec;
}

try {
  const rec = await runRound();
  out.verdict = rec.verdict === true;
  out.summary = {
    full: rec.full && { p50: rec.full.p50, p95: rec.full.p95, max: rec.full.max, over34: rec.full.over34, n: rec.full.n, longtaskOverBudget: rec.full.longtasks.overBudget },
    baseline: rec.baseline && { p50: rec.baseline.p50, p95: rec.baseline.p95, max: rec.baseline.max, over34: rec.baseline.over34, n: rec.baseline.n, longtaskOverBudget: rec.baseline.longtasks.overBudget },
    frameRhythm: rec.frameRhythm ?? null,
  };
  save();
  console.log(JSON.stringify({ verdict: out.verdict, failReasons: rec.failReasons ?? [], summary: out.summary }, null, 2));
  process.exitCode = out.verdict ? 0 : 1;
} catch (e) {
  out.fatal = String(e.stack || e);
  out.verdict = false;
  save();
  console.error(e);
  process.exit(1);
}
