// gate-md-math-worker —— 公式线程的原生验收。
//   1) 渲染预览里的公式全部由线程排出（统计：线程起来了、回落 0 条、补量次数 ≥ 1 覆盖「未知文字」路径），记初始化耗时、单条耗时；
//   2) 四主题 × 语料里的每条公式：线程输出与主线程直出的可见区截图像素逐张相同（切换线程开关后整篇重挂，各自出图）；
//   3) 即时渲染里插入一条新公式后重排，同样与主线程一致；
//   4) 公式密集语料（mixed-100k）滚过几屏：线程统计的单条耗时、补量与回落计数。
// 用法: node tests/gates/gate-md-math-worker.mjs [out.json]（仅 Windows；自造语料落 RUN_DIR/corpus）
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import {
  EXE, RUN_DIR, INIT_OBSERVERS, connectCDP, reloadApp, waitTargets, waitFor, dismissOverlay, switchMdMode,
  killChild, killTree, sleep, setNativeWindowSize, startInputWatchdog, hostLoadSummary, readDisplayEnvironment,
} from './gate-lib.mjs';
import { pixelToleranceProblems, decodePng, diffRgba } from './gate-criteria.mjs';

const SURFACE = `window.__zieditTest?.getMarkdownSurface?.()`;
const THEMES = { paper: 'light', classic: 'light', graphite: 'dark', black: 'dark' };
const themeExpr = key => `(() => { const r = document.documentElement; r.classList.remove('th-paper','th-warm','th-classic','th-graphite','th-black','th-pine'); r.classList.add('th-${key}'); r.setAttribute('data-tone','${THEMES[key]}'); return r.className; })()`;
const output = path.resolve(process.argv[2] ?? path.join(RUN_DIR, 'results', 'md-math-worker.json'));
const shotsDir = output + '.shots';
fs.mkdirSync(path.dirname(output), { recursive: true });
fs.mkdirSync(shotsDir, { recursive: true });

// ── 语料（自造）：每类一条，覆盖定界符、中文文字（要走补量）、表情（未知字符）、编号 / 引用 / 宏（整批语义）、
//    动态字体（\mathbb 要按包名再加载字体文件）、矩阵、语法错误 ──
const corpusDir = path.join(RUN_DIR, 'corpus');
fs.mkdirSync(corpusDir, { recursive: true });
const mathParity = [
  '# 公式线程验收语料', '',
  '行内公式 $a_1^2 + b_1^2 = c_1^2$ 与 $\\text{速度 } = \\frac{ds}{dt}$ 和 $😀 + 1$。', '',
  '$$', '\\int_0^1 x^2 \\,dx = \\frac{1}{3}', '$$', '',
  '```math', '\\sum_{n=1}^{\\infty} \\frac{1}{n^2} = \\frac{\\pi^2}{6}', '```', '',
  '$$', '\\begin{pmatrix} a & b \\\\ c & d \\end{pmatrix} \\begin{vmatrix} 1 & 2 \\\\ 3 & 4 \\end{vmatrix}', '$$', '',
  '$$', '\\newcommand{\\R}{\\mathbb{R}} \\R \\cup \\mathbb{N}', '$$', '',
  '$$', 'E = mc^2 \\tag{1} \\label{eq:a}', '$$', '',
  '由 \\eqref{eq:a} 得 $\\sqrt{2} \\approx 1.414$。', '',
  '$$', '\\frac{', '$$', '',
  '文字里的中文 $\\text{加速度 } = 9.8 \\, \\mathrm{m/s^2}$，再来一条 $\\text{速度}$。', '',
  '$$', '\\text{速度 } = \\frac{ds}{dt}', '$$', '',
].join('\n');
const fixture = path.join(corpusDir, 'math-parity.md');
fs.writeFileSync(fixture, mathParity);
const denseCorpus = path.join(corpusDir, 'mixed-100k.md');

const sha = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const out = {
  schemaVersion: 1, started: new Date().toISOString(), verdict: false,
  scope: 'Math typeset in the worker: pixel parity with the main-thread output across four themes, needs-measure path, re-typeset after edit, stats on a formula-dense corpus',
  exe: EXE, exeSha256: sha(fs.readFileSync(EXE)), fixture: { file: fixture, sha256: sha(mathParity) }, checks: [], mathParity: null,
};
const save = () => fs.writeFileSync(output, JSON.stringify(out, null, 2) + '\n');
const check = (name, pass, detail = null) => {
  out.checks.push({ name, pass: !!pass, detail }); save();
  console.log(`${pass ? 'PASS' : 'FAIL'} ${name}${pass ? '' : ' ' + JSON.stringify(detail).slice(0, 900)}`);
};

const frames = cdp => cdp.evaluate('new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))');
const settle = async cdp => { await frames(cdp); await sleep(200); };
const hydrated = async cdp => {
  await waitFor(cdp, `!document.querySelector('.md-pm-scroll .md-render-preview[data-render-state="loading"],.md-pm-scroll .md-render-preview[data-render-state="pending"]')`, 60000).catch(() => false);
  await settle(cdp);
};
/** 页面里每条公式：位置、显示模式、源码、规范化后的输出；按它们在文档里的顺序。 */
// 公式节点：.md-render-node（data-render-kind / data-render-display），出图区是它里面的 .md-render-preview（data-render-state）
const FORMULAS = `(() => [...document.querySelectorAll('.md-pm-scroll .md-render-node[data-render-kind="math"]')].map((target, index) => {
  const preview = target.querySelector('.md-render-preview') ?? target, rect = target.getBoundingClientRect();
  const latex = target.querySelector('g[data-mml-node="math"]')?.getAttribute('data-latex') || target.querySelector('code')?.textContent || target.textContent || '';
  const surface = ${SURFACE};
  return { index, display: target.dataset.renderDisplay === '1', latex, state: preview.dataset.renderState ?? null, error: target.querySelector('.md-render-error')?.textContent ?? null,
    html: preview.innerHTML, normalized: surface.mathNormalize ? surface.mathNormalize(preview.innerHTML) : preview.innerHTML,
    rect: { x: rect.left, y: rect.top, width: rect.width, height: rect.height } }; }))()`;
/** 把第 index 条公式滚到视口中部（它要真实呈现并出图后才截得到）。 */
const bringIntoView = async (cdp, index) => {
  await cdp.evaluate(`(() => { const target = document.querySelectorAll('.md-pm-scroll .md-render-node[data-render-kind="math"]')[${index}]; target.scrollIntoView({ block: 'center' }); return 1; })()`);
  await settle(cdp);
};
async function capture(cdp, name, rect) {
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 0, y: 0 });
  await frames(cdp);
  const clip = { x: Math.max(0, rect.x - 4), y: Math.max(0, rect.y - 4), width: rect.width + 8, height: rect.height + 8, scale: 1 };
  const result = await cdp.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false, fromSurface: true, clip });
  const bytes = Buffer.from(result.data, 'base64');
  fs.writeFileSync(path.join(shotsDir, name + '.png'), bytes);
  return bytes;
}
async function open(file) {
  const profile = path.join(RUN_DIR, 'profiles', 'md-math-worker-' + path.basename(file, '.md') + '-' + Date.now());
  const child = spawn(EXE, [file], { stdio: 'ignore', windowsHide: true, env: { ...process.env, WEBVIEW2_USER_DATA_FOLDER: profile,ZIEDIT_GATE_CONFIG_ROOT:(profile) + '-config',
    // 逐像素比对需要确定性的光栅化：本机 WebView2 的 GPU 光栅化在两次相同内容的截图间就会翻 1 个像素
    // （实测 worker/main 各自重绘均复现）；软件光栅化下同一输入逐字节一致。只影响这条门禁的渲染路径。
    WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: '--disable-gpu' } });
  // spawn 之后的任何一步失败都要先收掉应用：否则它带着固定的 CDP 端口和 profile 留在后台，
  // 后续同构建的门禁全被单实例插件转到它身上
  try {
    const cdp = await connectCDP((await waitTargets(60000)).webSocketDebuggerUrl);
  await cdp.send('Page.enable'); await cdp.send('Runtime.enable');
  await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: INIT_OBSERVERS });
  await reloadApp(cdp);
  await waitFor(cdp, `document.querySelector('.tab.active')?.title.split('\\n')[0].toLowerCase() === ${JSON.stringify(file.toLowerCase())}`, 180000);
  if (!(await dismissOverlay(cdp))) throw new Error('welcome/overlay modal not dismissible');
  await waitFor(cdp, `!!window.__zieditTest?.getMarkdownSurface`, 30000);
  await setNativeWindowSize(child.pid, 1296, 841);
  return { child, cdp };
  } catch (error) { await killTree(child.pid); throw error; }
}

async function runParity() {
  const { child, cdp } = await open(fixture);
  const stopWatchdog = await startInputWatchdog(cdp);
  try {
    await switchMdMode(cdp, '渲染预览');
    await hydrated(cdp);
    const statsOn = await cdp.evaluate(`${SURFACE}.mathStats()`);
    check('公式由线程排出：线程起来了、没有回落主线程', !!statsOn && statsOn.initMs !== null && statsOn.fallbacks === 0 && statsOn.items > 0, statsOn);
    check('「未知文字」路径走到：中文文字经补量后排版', !!statsOn && statsOn.needsMeasure >= 1, { needsMeasure: statsOn?.needsMeasure });
    const workerFormulas = await cdp.evaluate(FORMULAS);
    check('每条公式都出图（语法错误的那条显示错误提示）', workerFormulas.every(item => item.state === 'ready' || item.state === 'error')
      && workerFormulas.filter(item => item.state === 'error').length === 1 && workerFormulas.find(item => item.state === 'error')?.latex.includes('\\frac{'),
      workerFormulas.map(item => ({ index: item.index, state: item.state, error: item.error })));
    // 线程输出：四主题逐条截图（每条滚到视口中部）
    const shots = {};
    for (const [theme] of Object.entries(THEMES)) {
      await cdp.evaluate(`(${themeExpr(theme)})`); await settle(cdp);
      shots[theme] = [];
      for (const item of workerFormulas) {
        await bringIntoView(cdp, item.index);
        const rect = await cdp.evaluate(`(() => { const r = document.querySelectorAll('.md-pm-scroll .md-render-node[data-render-kind="math"]')[${item.index}].getBoundingClientRect(); return { x: r.left, y: r.top, width: r.width, height: r.height }; })()`);
        shots[theme].push({ rect, bytes: await capture(cdp, `worker-${theme}-${item.index}`, rect) });
      }
    }
    // 主线程直出：关掉线程，切到源码再切回来整篇重挂（缓存键带排版路径，两条路径的结果各自取到）
    await cdp.evaluate(`${SURFACE}.setMathWorkerEnabled(false)`);
    await switchMdMode(cdp, '源码视图');
    await waitFor(cdp, `!!document.querySelector('.view-host:not([hidden]) .cm-content') && !${SURFACE}`, 60000);
    await switchMdMode(cdp, '渲染预览'); await hydrated(cdp);
    const mainFormulas = await cdp.evaluate(FORMULAS);
    const parity = [];
    for (const [theme] of Object.entries(THEMES)) {
      await cdp.evaluate(`(${themeExpr(theme)})`); await settle(cdp);
      for (const item of mainFormulas) {
        const before = shots[theme][item.index];
        await bringIntoView(cdp, item.index);
        const rect = await cdp.evaluate(`(() => { const r = document.querySelectorAll('.md-pm-scroll .md-render-node[data-render-kind="math"]')[${item.index}].getBoundingClientRect(); return { x: r.left, y: r.top, width: r.width, height: r.height }; })()`);
        // 同一块区域：按线程那张图的矩形截（几何若有差，两边同一位置比出来的像素就不同）
        const bytes = await capture(cdp, `main-${theme}-${item.index}`, before.rect);
        const identical = bytes.equals(before.bytes);
        const diff = identical ? { changed: 0, maxChannelDelta: 0 } : diffRgba(decodePng(before.bytes), decodePng(bytes));
        const problems = identical ? [] : pixelToleranceProblems(diff);
        const geometry = Math.max(...['x', 'y', 'width', 'height'].map(key => Math.abs(before.rect[key] - rect[key])));
        parity.push({ theme, index: item.index, latex: item.latex, display: item.display, identical, changed: diff.changed, maxChannelDelta: diff.maxChannelDelta, problems,
          geometryDrift: Math.round(geometry * 100) / 100, stringsEqual: workerFormulas[item.index].normalized === item.normalized });
      }
    }
    const stringDiffs = parity.filter(item => item.theme === 'paper' && !item.stringsEqual).map(item => ({ index: item.index, latex: item.latex, worker: workerFormulas[item.index].normalized.slice(0, 200), main: mainFormulas[item.index].normalized.slice(0, 200) }));
    // 与 gate-md-window 同一像素容差（≤64 个像素、通道差 ≤8）与亚像素几何容差（≤0.5px）
    check('四主题 × 每条公式：线程输出与主线程直出的可见区逐像素一致，几何相同', parity.every(item => (item.identical || item.problems.length === 0) && item.geometryDrift <= 0.5),
      { total: parity.length, differing: parity.filter(item => (!item.identical && item.problems.length > 0) || item.geometryDrift > 0.5).map(item => ({ theme: item.theme, index: item.index, changed: item.changed, max: item.maxChannelDelta, geometryDrift: item.geometryDrift, problems: item.problems })) });
    check('规范化后的字符串一致（辅助诊断：不一致的逐条列出）', stringDiffs.length === 0, { count: stringDiffs.length, items: stringDiffs });
    out.mathParity = { themes: Object.keys(THEMES), formulas: workerFormulas.length, captures: parity.length, identical: parity.filter(item => item.identical).length,
      statsWorker: statsOn, worker: workerFormulas.map(item => ({ index: item.index, latex: item.latex, display: item.display, state: item.state, error: item.error })), parity };
    if (out.checks.find(item => item.name.startsWith('公式由线程排出'))) {
      out.mathParity.initMs = statsOn?.initMs;
      out.mathParity.busyMs = statsOn?.busyMs;
      out.mathParity.maxMs = statsOn?.maxMs;
    }
    // 即时渲染：插入一条新公式，重排后再与主线程比
    await switchMdMode(cdp, '即时渲染');
    await waitFor(cdp, `${SURFACE}?.kernel?.editable === true`, 60000);
    await cdp.evaluate(`${SURFACE}.setMathWorkerEnabled(true)`);
    await cdp.evaluate(`(() => { const view = ${SURFACE}.kernel.view, node = view.state.schema.nodes.math_block.create({ source: '\\\\text{位移 } = \\\\int v \\\\,dt \\\\tag{9}' });
      view.dispatch(view.state.tr.insert(view.state.doc.content.size, node)); return 1; })()`);
    await hydrated(cdp).catch(() => {});
    const inserted = await cdp.evaluate(`(() => { const targets = [...document.querySelectorAll('.md-pm-scroll .md-render-node[data-render-kind="math"]')]; const last = targets[targets.length - 1]; if (!last) return null;
      last.scrollIntoView({ block: 'center' }); const rect = last.getBoundingClientRect(), preview = last.querySelector('.md-render-preview') ?? last; return { latex: last.querySelector('g[data-mml-node="math"]')?.getAttribute('data-latex') ?? '', state: preview.dataset.renderState ?? null, rect: { x: rect.left, y: rect.top, width: rect.width, height: rect.height }, normalized: ${SURFACE}.mathNormalize(preview.innerHTML) }; })()`);
    await settle(cdp);
    check('即时渲染里插入的新公式由线程重排并出图', !!inserted && inserted.state === 'ready' && inserted.latex.includes('位移'), inserted && { latex: inserted.latex, state: inserted.state });
    if (inserted) {
      await cdp.evaluate(`(${themeExpr('paper')})`); await settle(cdp);
      const rect = await cdp.evaluate(`(() => { const targets = [...document.querySelectorAll('.md-pm-scroll .md-render-node[data-render-kind="math"]')]; const last = targets[targets.length - 1]; last.scrollIntoView({ block: 'center' }); const r = last.getBoundingClientRect(); return { x: r.left, y: r.top, width: r.width, height: r.height }; })()`);
      await settle(cdp);
      const workerShot = await capture(cdp, 'edit-worker', rect);
      // 同一公式改走主线程：关掉线程后触发重挂（切形态）
      await cdp.evaluate(`${SURFACE}.setMathWorkerEnabled(false)`);
      await switchMdMode(cdp, '渲染预览'); await hydrated(cdp);
      await switchMdMode(cdp, '即时渲染');
      await waitFor(cdp, `${SURFACE}?.kernel?.editable === true`, 60000);
      await hydrated(cdp).catch(() => {});
      const mainRect = await cdp.evaluate(`(() => { const targets = [...document.querySelectorAll('.md-pm-scroll .md-render-node[data-render-kind="math"]')]; const last = targets[targets.length - 1]; last.scrollIntoView({ block: 'center' }); const r = last.getBoundingClientRect(); return { x: r.left, y: r.top, width: r.width, height: r.height }; })()`);
      await settle(cdp);
      const mainShot = await capture(cdp, 'edit-main', rect);
      const identical = workerShot.equals(mainShot);
      const diff = identical ? { changed: 0, maxChannelDelta: 0 } : diffRgba(decodePng(workerShot), decodePng(mainShot));
      const problems = identical ? [] : pixelToleranceProblems(diff);
      const geometry = Math.max(...['x', 'y', 'width', 'height'].map(key => Math.abs(rect[key] - mainRect[key])));
      check('编辑后重排：新插入公式的线程输出与主线程逐像素一致', (identical || problems.length === 0) && geometry <= 0.5, { identical, changed: diff.changed, maxChannelDelta: diff.maxChannelDelta, problems, geometryDrift: Math.round(geometry * 100) / 100 });
      out.mathParity.edit = { latex: inserted.latex, identical, changed: diff.changed, maxChannelDelta: diff.maxChannelDelta, problems, geometryDrift: Math.round(geometry * 100) / 100 };
    }
    const errors = await cdp.evaluate('window.__gate.errors');
    check('math-parity.md：无原生脚本错误', errors.length === 0, errors);
  } finally { stopWatchdog(); cdp.close(); await killChild(child); }
}

async function runDense() {
  if (!fs.existsSync(denseCorpus)) { check('mixed-100k：公式密集语料缺失，线程统计未采', false, { denseCorpus }); return; }
  const { child, cdp } = await open(denseCorpus);
  const stopWatchdog = await startInputWatchdog(cdp);
  try {
    await switchMdMode(cdp, '渲染预览'); await hydrated(cdp);
    const point = await cdp.evaluate(`(() => { const r = document.querySelector('.md-pm-scroll').getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
    for (let i = 0; i < 12; i++) { await cdp.send('Input.dispatchMouseEvent', { type: 'mouseWheel', ...point, deltaX: 0, deltaY: 400 }); await sleep(120); }
    await hydrated(cdp);
    const stats = await cdp.evaluate(`${SURFACE}.mathStats()`);
    const rendered = await cdp.evaluate(`[...document.querySelectorAll('.md-pm-scroll .md-render-node[data-render-kind="math"]')].filter(target => target.dataset.renderState === 'ready').length`);
    check('mixed-100k：公式密集语料滚过几屏后线程统计——回落 0 条、每条平均耗时与最大耗时记录在案', !!stats && stats.fallbacks === 0 && stats.items > 0,
      { ...stats, rendered, averageMs: stats?.items ? Math.round(stats.busyMs / stats.items * 100) / 100 : null });
    out.mathParity = { ...(out.mathParity ?? {}), dense: { stats, rendered, averageMs: stats?.items ? Math.round(stats.busyMs / stats.items * 100) / 100 : null } };
    const errors = await cdp.evaluate('window.__gate.errors');
    check('mixed-100k.md：无原生脚本错误', errors.length === 0, errors);
  } finally { stopWatchdog(); cdp.close(); await killChild(child); }
}

(async () => {
  out.display = await readDisplayEnvironment();
  const manifest = process.env.ZIEDIT_GATE_BUILD_MANIFEST ?? path.join(RUN_DIR, 'native-gate-build/gate-build.json');
  if (fs.existsSync(manifest)) {
    const build = JSON.parse(fs.readFileSync(manifest, 'utf8'));
    // 清单必须是构建成功的记录：构建失败时清单里是旧 exe 的散列配新源码快照，恰好也能对上，不能当绑定有效
    const buildOk = build.status === 'passed' || (build.mode === 'fast-dev' && build.status === 'dev-only');
    out.build = { status: build.status, sourceSha256: build.sourceAfter?.sha256, exeSha256: build.exeSha256, bound: buildOk && build.exeSha256 === out.exeSha256 && !!build.sourceAfter?.sha256 };
  }
  const release = await (await import('./gate-lib.mjs')).acquireGateLock('gate-md-math-worker.mjs', { waitMs: 180000 });
  try {
    await runParity();
    await runDense();
  } catch (error) {
    check('流程异常', false, String(error?.stack ?? error).slice(0, 800));
  } finally { release(); }
  out.hostLoad = hostLoadSummary();
  out.finished = new Date().toISOString();
  out.verdict = out.checks.length > 0 && out.checks.every(item => item.pass) && out.build?.bound !== false;
  save();
  console.log(`verdict: ${out.verdict ? 'PASS' : 'FAIL'} → ${output}`);
  process.exit(out.verdict ? 0 : 1);
})();
