// t055-scroll-probe.mjs —— 渲染预览下滚轮响应时延的 A/B 复核（基线 vs 当前各 N 轮）。
// 量具：从派发滚轮到 .md-pm-scroll.scrollTop 实际变化（经 CDP 往返，两边同一量具，看相对差）。
// 用法: ZIEDIT_GATE_EXE=<exe> node tests/gates/t055-scroll-probe.mjs <标签> <轮数>
import path from 'node:path';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { EXE, RUN_DIR, waitTargets, connectCDP, waitFor, dismissOverlay, killChild, sleep, INIT_OBSERVERS, reloadApp, switchMdMode } from './gate-lib.mjs';

const label = process.argv[2] ?? 'run', rounds = Number(process.argv[3] ?? 3);
// plain-1m 在即时渲染 4MiB 上限之内，「渲染预览」菜单项可用；对照用 plain-400k。
const corpus = path.join(RUN_DIR, 'corpus', process.env.T055_CORPUS ?? 'plain-400k.md');
const SC = `document.querySelector('.md-pm-scroll')`;
const results = [];
for (let round = 1; round <= rounds; round++) {
  const scratch = path.join(RUN_DIR, 'profiles', `t055-${label}-${randomUUID()}`);
  const env = { ...process.env, WEBVIEW2_USER_DATA_FOLDER: path.join(scratch, 'webview'), ZIEDIT_GATE_CONFIG_ROOT: path.join(scratch, 'config') };
  const child = spawn(EXE, [corpus], { stdio: 'ignore', windowsHide: true, env });
  let cdp;
  try {
    cdp = await connectCDP((await waitTargets(60000)).webSocketDebuggerUrl);
    await cdp.send('Page.enable');
    await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: INIT_OBSERVERS });
    await reloadApp(cdp);
    await waitFor(cdp, `!!document.querySelector('.tab') && !!document.querySelector('.cm-content')`, 60000);
    await dismissOverlay(cdp); await sleep(500);
    await switchMdMode(cdp, '渲染预览');
    await waitFor(cdp, `!!document.querySelector('.md-pm-surface .md-prose')`, 120000);
    await sleep(2500); // 等异步渲染与首次布局稳定
    const box = await cdp.evaluate(`(() => { const r = ${SC}.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
    const latencies = [];
    for (let i = 0; i < 24; i++) {
      const before = await cdp.evaluate(`${SC}.scrollTop`);
      const t0 = performance.now();
      await cdp.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: box.x, y: box.y, deltaX: 0, deltaY: i % 2 ? 600 : -600 });
      let moved = false, tMoved = 0;
      for (let k = 0; k < 60 && !moved; k++) {
        const now = await cdp.evaluate(`${SC}.scrollTop`);
        if (now !== before) { moved = true; tMoved = performance.now(); } else await sleep(4);
      }
      if (moved) latencies.push(tMoved - t0);
      await sleep(120);
    }
    const sorted = [...latencies].sort((a, b) => a - b);
    const p = f => sorted.length ? sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * f) - 1)] : 0;
    const rail = await cdp.evaluate(`(() => ({ owner: window.__zieditTest?.getRailOwner?.()?.kind ?? null, vscroll: document.querySelectorAll('#editorRail .vscroll').length }))()`);
    results.push({ round, n: sorted.length, p50: +p(0.5).toFixed(1), p95: +p(0.95).toFixed(1), max: +(sorted.at(-1) ?? 0).toFixed(1), rail });
    console.log(JSON.stringify(results.at(-1)));
  } catch (error) { results.push({ round, error: String(error) }); console.error('ERR', String(error)); }
  finally { try { await killChild(child); } catch {} }
}
const p95s = results.filter(r => !r.error).map(r => r.p95);
const median = a => { const s = [...a].sort((x, y) => x - y); return s.length ? s[Math.floor(s.length / 2)] : null; };
console.log(JSON.stringify({ label, medianP95: median(p95s), all: results }));
