// gate-scroll-step.mjs — 滚轮单格与右轨同步原生门（US1：FR-001–007 / SC-001 的接管单格与右轨几何）
// 回答：四种长度的文档 × 三种形态 × 深浅主题下，应用接管的普通单格是否取「输入、单格上限、方向余量」三者的最小值；
// 正文滚动时滑块与视口框是否逐帧落在该位置的静止落位上（无滞后、无回跳）、两端是否贴齐轨道；
// 到边后的原生透传是否未被拦截；拖动是否即时跟随；键盘是否立即中止动画；无溢出是否隐藏滑块。
// 期望值按规格独立手算：单格位移 = min(输入 120 px, max(总溢出量 ÷ 6, 1 px), 方向余量)；轨道上下各留 10 px。
// 用法: node tests/gates/gate-scroll-step.mjs [out.json]（仅 Windows；默认 RUN_DIR/results/gate-scroll-step.json）
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { RUN_DIR, EXE, acquireGateLock, waitTargets, connectCDP, setNativeWindowSize, killChild, sleep, waitFor, dismissOverlay,
  switchMdMode, pressKey, createMouseDrag, clickXY, reloadApp, waitMounted } from './gate-lib.mjs';

const REQUEST = 120;                  // 一次普通滚轮的输入请求（CDP 像素；固定值，便于独立验算）
const INSET = 10;                     // 轨道顶端留白（与样式同值，独立预期）
const TAIL = 10;                      // 轨道底端留白
const WINDOW = { width: 1296, height: 841 };
const THEMES = ['paper', 'graphite']; // 浅色 / 深色
const SYNC_TOLERANCE = 1.0;           // 滚动中指示器与「同一位置的静止落位」的允许偏差（CSS px）
const SETTLE_MS = 400;                // 动画约四分之一秒；超过即未按规格收尾
const CALIBRATION_POINTS = 40;        // 每格静止落位的标定 点数

/** FR-001 的独立算式：位移 = min(输入, max(总溢出量 ÷ 6, 1 px), 该方向余量) */
const stepFor = (extent, margin = Infinity) => extent > 0 ? Math.min(REQUEST, Math.max(1, extent / 6), Math.max(0, margin)) : 0;

// ── 页面内探针：定位当前可见的滚动容器与右轨，采样正文与指示器的几何 ──
const PROBE = `window.__stepProbe = {
  visible(el) { if (!el) return false; const r = el.getBoundingClientRect(); return !el.closest('[hidden],[inert],[aria-hidden="true"]') && r.width > 0 && r.height > 0; },
  form() {
    const kernel = window.__zieditTest?.getMarkdownSurface?.()?.kernel;
    if (kernel?.view?.dom?.closest('.md-pm-surface') && this.visible(kernel.view.dom)) return kernel.mode === 'wysiwyg' ? 'wysiwyg' : 'md';
    if ([...document.querySelectorAll('.view-host:not([hidden]) .cm-content')].some(el => this.visible(el))) return 'source';
    if ([...document.querySelectorAll('.tv-scroller')].some(el => this.visible(el))) return 'streaming';
    return null;
  },
  pmWindowed() {
    const stats = window.__zieditTest?.getMarkdownSurface?.()?.windowStats?.(); // 视口窗口是否接管了呈现（两种形态都会窗口化）
    return stats ? stats.active : null;
  },
  scroller() {
    const pm = [...document.querySelectorAll('.md-pm-scroll')].find(el => this.visible(el));
    if (pm) return pm;
    const tv = [...document.querySelectorAll('.tv-scroller')].find(el => this.visible(el));
    if (tv) return tv;
    return [...document.querySelectorAll('.cm-scroller')].find(el => this.visible(el) && el.querySelector('.cm-content')) ?? null;
  },
  rail() {
    const track = document.querySelector('#editorRail .vscroll');
    if (!track || !this.visible(track)) return null;
    return { track, thumb: track.querySelector('.vs-thumb'), box: document.querySelector('#editorRail .mm-viewport') };
  },
  rect(el) { if (!el) return null; const r = el.getBoundingClientRect(); return { top: r.top, left: r.left, width: r.width, height: r.height }; },
  indicator() {
    const rail = this.rail(); if (!rail) return null;
    const thumb = rail.thumb.getBoundingClientRect(), box = rail.box.getBoundingClientRect();
    return { thumbTop: thumb.top, thumbH: thumb.height, boxTop: box.top, boxH: box.height };
  },
  geometry() {
    const sc = this.scroller(), rail = this.rail();
    return {
      form: this.form(), windowed: this.pmWindowed(), top: sc ? sc.scrollTop : null,
      extent: sc ? sc.scrollHeight - sc.clientHeight : null, viewport: sc ? sc.clientHeight : null,
      content: sc ? this.rect(sc) : null,
      rail: rail ? { track: this.rect(rail.track), thumb: this.rect(rail.thumb), box: this.rect(rail.box),
        thumbDisplay: getComputedStyle(rail.thumb).display, boxDisplay: getComputedStyle(rail.box).display } : null,
    };
  },
  /** 标定：把正文依次停在若干位置上（每处等两帧，让右轨完成同步），记下指示器的静止落位 */
  async calibrate(count) {
    const sc = this.scroller(), points = [];
    const frames = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    const extent = sc.scrollHeight - sc.clientHeight;
    // 两端各加密到 1 px 一点：源码形态按行坐标落位，顶 / 底各有一小段留白不随正文移动，稀疏网格会把这段线性插值抹掉
    const xs = new Set();
    for (let index = 0; index <= 8; index++) { xs.add(Math.min(Math.round(extent), index)); xs.add(Math.max(0, Math.round(extent) - index)); }
    for (let index = 0; index <= count; index++) xs.add(Math.round(extent * index / count));
    for (const x of [...xs].sort((a, b) => a - b)) {
      sc.scrollTop = x; await frames();
      points.push({ x: sc.scrollTop, ...this.indicator() });
    }
    return points;
  },
  frames: [], running: false, handle: 0,
  /** 逐帧采样：每帧的全部回调与样式写入完成之后再读几何（下一任务的开头），读到的是这一帧真正画出来的位置 */
  start() {
    if (this.running) return 0;
    this.running = true; this.frames = [];
    const sample = () => { if (this.running) this.frames.push({ t: performance.now(), top: this.scroller()?.scrollTop ?? null, ...this.indicator() }); };
    const tick = () => { if (!this.running) return; setTimeout(sample, 0); this.handle = requestAnimationFrame(tick); };
    this.handle = requestAnimationFrame(tick); return 1;
  },
  stop() { this.running = false; cancelAnimationFrame(this.handle); return this.frames; },
};
// 最外层（窗口）再看一次滚轮事件：此时处理结果已定，defaultPrevented 即「应用是否接管」
window.addEventListener('wheel', event => { window.__stepWheel = { prevented: event.defaultPrevented, at: performance.now() }; }, { passive: true });`;

const WAIT_STABLE = `new Promise(resolve => { const t0 = performance.now(); let streak = 0, last = t0;
  const tick = t => { streak = t - last < 32 ? streak + 1 : 0; last = t; if (streak >= 8 || t - t0 > 1200) return resolve(1); requestAnimationFrame(tick); };
  requestAnimationFrame(tick); })`;

// 渲染面的公式 / 代码高亮会晚一两秒才排完，内容高度随之变化：标定前等「没有在途的渲染块，且总高 400 ms 不变」
const HEIGHT_STABLE = `new Promise(resolve => { const t0 = performance.now(); let last = null, since = t0;
  const tick = () => { const sc = window.__stepProbe.scroller(); const height = sc ? sc.scrollHeight : 0;
    const busy = document.querySelector('.md-render-preview[data-render-state="pending"],.md-render-preview[data-render-state="loading"]');
    if (height === last && !busy && performance.now() - since >= 400) return resolve(1);
    if (height !== last) { last = height; since = performance.now(); }
    if (performance.now() - t0 > 20000) return resolve(0);
    requestAnimationFrame(tick); };
  requestAnimationFrame(tick); })`;

// 内层先滚的探针件：在正文滚动容器里放一个自身可竖向滚动的小窗（固定定位、盖在正文中央），滚轮落在它上面
const INJECT_INNER = `(() => { document.querySelector('#__stepInner')?.remove(); const sc = window.__stepProbe.scroller();
  const r = sc.getBoundingClientRect(), host = document.createElement('div');
  host.id = '__stepInner';
  host.style.cssText = 'position:fixed;z-index:2147483647;width:140px;height:90px;overflow:hidden auto;box-sizing:border-box;background:rgba(128,128,128,.4)';
  host.style.left = Math.round(r.left + r.width / 2 - 70) + 'px'; host.style.top = Math.round(r.top + r.height / 2 - 45) + 'px';
  host.innerHTML = '<div style="height:420px;padding:4px;font:12px sans-serif">inner scroll probe</div>';
  sc.append(host); return 1; })()`;

/** 标定表 → 任意正文位置的静止落位（相邻两点线性插值） */
function restingThumbTop(points, top) {
  if (!points.length) return null;
  if (top <= points[0].x) return points[0].thumbTop;
  for (let index = 1; index < points.length; index++) {
    if (top <= points[index].x) {
      const [a, b] = [points[index - 1], points[index]];
      return a.thumbTop + (b.thumbTop - a.thumbTop) * (top - a.x) / Math.max(1e-6, b.x - a.x);
    }
  }
  return points.at(-1).thumbTop;
}

/** ── 逐帧判定（纯函数，先自检再实机采集）──
 *  返回 { problems, trace }；problems 为空即通过。trace 是逐帧位置：[相对滚轮时刻的毫秒, 正文位置, 滑块顶边, 与静止落位的偏差]。 */
function analyzeFrames(frames, { wheelAt, start, expected, points }) {
  const problems = [], trace = [];
  const seen = frames.filter(frame => frame.t >= wheelAt && frame.top !== null);
  if (!seen.length) return { problems: ['采样中没有帧'], trace };
  const direction = Math.sign(expected);
  let previous = start, previousStep = Infinity, lastMove = null;
  seen.forEach((frame, index) => {
    const before = previous, delta = frame.top - previous, forward = delta * direction;
    if (direction && forward < -1) problems.push(`第 ${index} 帧反向移动 ${delta.toFixed(1)} px`);
    if (direction > 0 ? frame.top > start + expected + 1.5 : frame.top < start + expected - 1.5) problems.push(`第 ${index} 帧越过落点 ${frame.top}`);
    if (Math.abs(delta) >= 1) {
      if (forward > previousStep + 1.5) problems.push(`第 ${index} 帧位移变大（不是减速）：${forward.toFixed(1)} > ${previousStep.toFixed(1)}`);
      previousStep = forward; lastMove = frame.t;
    }
    previous = frame.top;
    if (frame.thumbTop === null) { trace.push([Math.round(frame.t - wheelAt), frame.top, null, null]); return; }
    const want = restingThumbTop(points, frame.top);
    // 右轨在滚动事件之后的下一帧重绘：滑块最多落后正文一帧（等于上一帧正文位置的落位）；收尾帧另行从严
    const lagged = Math.abs(frame.thumbTop - restingThumbTop(points, before)) <= SYNC_TOLERANCE;
    const deviation = want === null ? null : +(frame.thumbTop - want).toFixed(1);
    trace.push([Math.round(frame.t - wheelAt), frame.top, +frame.thumbTop.toFixed(1), deviation]);
    if (deviation !== null && Math.abs(deviation) > SYNC_TOLERANCE && !lagged) problems.push(`第 ${index} 帧滑块偏离该位置的静止落位 ${deviation} px`);
    if (Math.abs(frame.thumbTop - frame.boxTop) > 0.6 || Math.abs(frame.thumbH - frame.boxH) > 0.6) problems.push(`第 ${index} 帧滑块与视口框不同位`);
  });
  if (expected && lastMove === null) problems.push('正文没有移动');
  if (lastMove !== null && lastMove - wheelAt > SETTLE_MS) problems.push(`动画 ${(lastMove - wheelAt).toFixed(0)} ms 才收尾（上限 ${SETTLE_MS}）`);
  const final = seen.at(-1).top;
  if (Math.abs(final - (start + expected)) > 1.5) problems.push(`落点 ${final}，应为 ${(start + expected).toFixed(1)}`);
  const lastSeen = seen.at(-1), wantFinal = restingThumbTop(points, final);
  if (wantFinal !== null && lastSeen.thumbTop !== null && Math.abs(lastSeen.thumbTop - wantFinal) > SYNC_TOLERANCE) problems.push(`收尾帧滑块停在 ${lastSeen.thumbTop.toFixed(1)}，该位置的落位是 ${wantFinal.toFixed(1)}`);
  return { problems, trace };
}
function selfCheck() {
  const start = 0, points = Array.from({ length: 41 }, (_, index) => ({ x: index * 150, thumbTop: 110 + index * 5, thumbH: 60, boxTop: 110 + index * 5, boxH: 60 }));
  const perfect = Array.from({ length: 15 }, (_, index) => {
    const top = Math.round(start + 120 * (1 - (1 - Math.min(1, (index + 1) * 16 / 220)) ** 3));
    return { t: (index + 1) * 16, top, thumbTop: restingThumbTop(points, top), thumbH: 60, boxTop: restingThumbTop(points, top), boxH: 60 };
  });
  const run = (frames, expected = 120) => analyzeFrames(frames, { wheelAt: 0, start, expected, points }).problems;
  const results = {
    完美采样被接受: run(perfect),
    滑块滞后被判出: run(perfect.map(frame => ({ ...frame, thumbTop: frame.thumbTop + 3 }))),
    滑块与视口框错位被判出: run(perfect.map(frame => ({ ...frame, boxTop: frame.boxTop + 2 }))),
    越过落点被判出: run(perfect.map((frame, index) => index === 7 ? { ...frame, top: 130 } : frame)),
    向上越过落点被判出: run(perfect.map(frame => ({ ...frame, top: -frame.top })), -120),
    回跳被判出: run(perfect.map((frame, index) => index === 9 ? { ...frame, top: 20 } : frame)),
    拖沓动画被判出: run(perfect.map(frame => ({ ...frame, t: frame.t * 4 }))),
    落后一帧被接受: run(perfect.map((frame, index) => index === 0 || index === perfect.length - 1 ? frame : { ...frame, thumbTop: restingThumbTop(points, perfect[index - 1].top), boxTop: restingThumbTop(points, perfect[index - 1].top) })),
    收尾帧滞后被判出: run(perfect.map((frame, index) => index === perfect.length - 1 ? { ...frame, thumbTop: frame.thumbTop + 3 } : frame)),
  };
  // 名称以「被接受」结尾的用例应当零问题，其余用例必须判出问题
  return Object.entries(results).filter(([name, problems]) => name.endsWith('被接受') !== (problems.length === 0)).map(([name, problems]) => `${name}: ${problems.join('; ')}`);
}

const outFile = path.resolve(process.argv[2] ?? path.join(RUN_DIR, 'results', 'gate-scroll-step.json'));
const shotsDir = outFile + '.shots';
fs.mkdirSync(shotsDir, { recursive: true });
const out = { verdict: false, exe: EXE, exeSha256: crypto.createHash('sha256').update(fs.readFileSync(EXE)).digest('hex'),
  started: new Date().toISOString(), checks: [], cells: [], errors: [], shots: shotsDir };
const save = () => fs.writeFileSync(outFile, JSON.stringify(out, null, 2));
const check = (name, pass, detail = {}) => {
  out.checks.push({ name, pass: pass === null ? null : !!pass, ...detail }); save();
  console.log(`${pass === null ? 'NOTE' : pass ? 'PASS' : 'FAIL'} ${name} ${JSON.stringify(detail).slice(0, 300)}`);
};

const files = path.join(RUN_DIR, 'files', 'scroll-step-' + crypto.randomUUID());
fs.mkdirSync(files, { recursive: true });
const writeDoc = (name, lines) => {
  const file = path.join(files, name);
  const body = Array.from({ length: lines }, (_, index) => {
    const n = index + 1;
    if (n % 40 === 1) return `## 第 ${Math.ceil(n / 40)} 节 标题 ${n}`;
    return `第 ${n} 段：这是原创合成的滚动门禁文本，用来撑出可滚动的正文。A quick brown fox jumps over the lazy dog ${n}.`;
  });
  const extra = name.endsWith('.md')
    ? '\n| 列一 | 列二 |\n|---|---|\n| 数据甲 | 数据乙 |\n\n```ts\nconst sample = 42;\nconsole.log(sample);\n```\n\n$$\n\\int_0^1 x^2 \\,dx = \\frac{1}{3}\n$$\n'
    : '';
  fs.writeFileSync(file, body.join('\n') + '\n' + extra);
  return file;
};
const probeFile = writeDoc('probe.txt', 200);

const profile = path.join(RUN_DIR, 'profiles', 'scroll-step-' + crypto.randomUUID());
const env = { ...process.env, WEBVIEW2_USER_DATA_FOLDER: profile, ZIEDIT_GATE_CONFIG_ROOT: profile + '-config' };
const child = spawn(EXE, [probeFile], { detached: true, stdio: 'ignore', env });
child.unref();
/** 经单实例转发再开一个文件并等它成为活动标签 */
const openIn = file => { const other = spawn(EXE, [file], { stdio: 'ignore', windowsHide: true, env }); other.unref(); };
const tabActive = file => `document.querySelector('.tab.active')?.title.split('\\n')[0].toLowerCase()===${JSON.stringify(file.toLowerCase())}`;

const releaseLock = await acquireGateLock('gate scroll-step');
let cdp;
try {
  cdp = await connectCDP((await waitTargets(60000)).webSocketDebuggerUrl);
  await setNativeWindowSize(child.pid, WINDOW.width, WINDOW.height); await sleep(800);
  // 应用只在页面启动时向已存在的测试桥挂接钩子：先注入空桥再重载（与其他门禁同口径）
  await cdp.send('Page.enable');
  await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: 'window.__zieditTest ??= {};' });
  await reloadApp(cdp);
  await waitMounted(cdp);
  await sleep(600);
  await cdp.evaluate(PROBE);
  if (!(await dismissOverlay(cdp))) throw new Error('欢迎 / 恢复弹层无法关闭（fail-closed）');
  out.selfCheck = selfCheck(); save();
  if (out.selfCheck.length) throw new Error(`量具自检失败：${out.selfCheck.join(' | ')}`);
  console.log('PASS 量具自检：完美采样零误报，滞后 / 错位 / 越界 / 回跳 / 拖沓全部判出');

  const geometry = () => cdp.evaluate('window.__stepProbe.geometry()');
  const settle = async () => { await sleep(250); await cdp.evaluate(WAIT_STABLE).catch(() => {}); await cdp.evaluate(HEIGHT_STABLE).catch(() => {}); await sleep(120); };
  const setTheme = async theme => {
    await cdp.evaluate(`(() => { const b = window.__zieditTest; b.setSettings({ ...b.getSettings(), theme: ${JSON.stringify(theme)} }); b.applyPreferences(); return 1; })()`);
    await settle();
  };
  const open = async file => { openIn(file); await waitFor(cdp, tabActive(file), 30000); await sleep(900); await settle(); };
  const setTop = async value => { await cdp.evaluate(`(() => { const sc = window.__stepProbe.scroller(); sc.scrollTop = ${value}; return sc.scrollTop; })()`); await sleep(150); };
  const wheelAt = async (point, deltaY = REQUEST) => {
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: point.x, y: point.y });
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: point.x, y: point.y, deltaX: 0, deltaY });
  };
  const contentPoint = g => ({ x: Math.round(g.content.left + g.content.width / 2), y: Math.round(g.content.top + g.content.height / 2) });
  const railPoint = g => ({ x: Math.round(g.rail.track.left + g.rail.track.width / 2), y: Math.round(g.rail.track.top + g.rail.track.height / 2) });
  const shot = async name => {
    const result = await cdp.send('Page.captureScreenshot', { format: 'png', fromSurface: true });
    const file = path.join(shotsDir, name + '.png'); fs.writeFileSync(file, Buffer.from(result.data, 'base64')); return file;
  };
  const surfaceReady = {
    source: `window.__stepProbe.form() === 'source'`,
    md: `window.__stepProbe.form() === 'md'`,
    wysiwyg: `window.__stepProbe.form() === 'wysiwyg'`,
  };
  const formLabel = { source: '源码视图', md: '渲染预览', wysiwyg: '即时渲染' };

  // ── 量行高，按视口定四档长度 ──
  await waitFor(cdp, surfaceReady.source, 30000); await settle();
  const probe = await geometry();
  // 用一份已知行数（200 行）的文档量每行占的高度：四档的档位划分不依赖精确值
  const perLine = await cdp.evaluate(`(() => window.__stepProbe.scroller().scrollHeight / 200)()`);
  const viewport = probe.viewport;
  const shortLines = Math.max(4, Math.floor((viewport - 120) / perLine));
  const slightLines = Math.max(shortLines + 2, Math.round((viewport + 60) / perLine));
  const multiLines = Math.round(viewport * 3 / perLine);
  const longLines = Math.ceil(2 * 1024 * 1024 / 110);
  const docs = [
    { id: 'short', label: '不足一屏', file: writeDoc('short.txt', shortLines) },
    { id: 'slight', label: '略超一屏', file: writeDoc('slight.txt', slightLines) },
    { id: 'multi', label: '多屏', file: writeDoc('multi.txt', multiLines) },
    { id: 'long', label: '超长（准入内）', file: writeDoc('long.txt', longLines) },
  ];
  const mdDocs = {
    short: writeDoc('short.md', Math.max(3, shortLines - 8)), slight: writeDoc('slight.md', slightLines),
    multi: writeDoc('multi.md', multiLines), long: writeDoc('long.md', longLines),
  };
  out.documents = { viewport, perLine, text: docs.map(doc => ({ ...doc, file: path.basename(doc.file) })),
    markdown: Object.fromEntries(Object.entries(mdDocs).map(([key, file]) => [key, { file: path.basename(file), bytes: fs.statSync(file).size }])) };
  save();

  /** 把正文依次停到两端，读指示器：顶端、底端是否贴齐轨道 */
  const indicatorEnds = () => cdp.evaluate(`(async () => { const frames = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    const sc = window.__stepProbe.scroller();
    sc.scrollTop = 0; await frames(); const head = { top: sc.scrollTop, ...window.__stepProbe.indicator() };
    sc.scrollTop = sc.scrollHeight; await frames(); const tail = { top: sc.scrollTop, ...window.__stepProbe.indicator() };
    return { head, tail, extent: sc.scrollHeight - sc.clientHeight }; })()`);

  /** 标定当前格的指示器静止落位。渲染面首次滚到底会触发懒渲染块（公式 / 高亮）排版、总高随之变化：扫完一遍总高变了就再扫一遍 */
  const sweep = async () => {
    const first = await geometry();
    if (!first.rail || first.extent <= 1) return null;
    let points = await cdp.evaluate(`window.__stepProbe.calibrate(${CALIBRATION_POINTS})`);
    if ((await geometry()).extent !== first.extent) points = await cdp.evaluate(`window.__stepProbe.calibrate(${CALIBRATION_POINTS})`);
    return { extent: first.extent, points };
  };
  const calibrate = async (cell, record = true) => {
    const calibration = await sweep();
    if (!calibration || !record) return calibration;
    const { points } = calibration;
    cell.points = points.map(point => [point.x, +point.thumbTop.toFixed(2), +point.thumbH.toFixed(2)]);
    // 两端直接停到头 / 底再读（扫到最后一点时总高可能已变）；随位置是否单调只看整篇呈现的面：分段呈现的高度是估的，滚动途中会重估
    const { head, tail, extent } = await indicatorEnds();
    const { track } = (await geometry()).rail;
    let monotonic = true;
    for (let index = 1; index < points.length; index++) if (points[index].thumbTop < points[index - 1].thumbTop - 0.01) monotonic = false;
    cell.checks.push({ name: '指示器贴齐轨道两端且随位置单调', pass: Math.abs(head.thumbTop - (track.top + INSET)) <= 1 && Math.abs(tail.thumbTop + tail.thumbH - (track.top + track.height - TAIL)) <= 1 && (monotonic || cell.windowed === true),
      headThumbTop: head.thumbTop, trackTop: track.top, tailThumbBottom: tail.thumbTop + tail.thumbH, trackBottom: track.top + track.height, monotonic, extentAtEnd: extent });
    return calibration;
  };

  /** 一次单格：从 start 向 dir 滚一格，逐帧判定（标定后内容高度变过就先重新标定） */
  const stepCase = async (cell, name, start, dir, pointOf, calibration, rail = false) => {
    await setTop(start);
    let before = await geometry();
    // 标定表可能已经过期（切形态后的首次排版、懒渲染块改变了总高或行高）：先在起点对一次，对不上就重新标定
    if (calibration && before.rail && before.windowed !== true) {
      const was = restingThumbTop(calibration.points, before.top);
      if (before.extent !== calibration.extent || Math.abs(before.rail.thumb.top - was) > 0.6) {
        (cell.recalibrations ??= []).push({ name, extent: [calibration.extent, before.extent], calibrated: +was.toFixed(2), live: before.rail.thumb.top });
        calibration = await calibrate(cell, false); await setTop(start); before = await geometry();
      }
    }
    const margin = dir > 0 ? before.extent - before.top : before.top;
    const expected = dir * stepFor(before.extent, margin);
    const point = pointOf(before);
    await cdp.evaluate('window.__stepProbe.start()');
    await wheelAt(point, dir * REQUEST);
    await sleep(560);
    const frames = await cdp.evaluate('window.__stepProbe.stop()');
    const wheel = await cdp.evaluate('window.__stepWheel');
    const after = await geometry();
    const traceOf = () => frames.filter(frame => frame.t >= (wheel?.at ?? 0) && frame.top !== null).slice(0, 40).map(frame => [Math.round(frame.t - wheel.at), frame.top, frame.thumbTop === null ? null : +frame.thumbTop.toFixed(1)]);
    const detail = { start: before.top, dir, extent: before.extent, expected: +expected.toFixed(1), moved: +(after.top - before.top).toFixed(1), prevented: wheel?.prevented, windowed: before.windowed };
    if ((name === '到底后放行原生' || name === '到顶后放行原生') && Math.abs(expected) < 2) {
      // 该方向已到边（至多剩取整零头）：位置至多只动这点零头（放行原生，或应用走完这 1 px，都算到边）
      cell.checks.push({ name, pass: Math.abs(after.top - before.top) <= 2, ...detail });
    } else if (before.windowed === true && !rail) {
      // 分段呈现的渲染面：正文滚轮不接管。原生透传只验未拦截，以及滚动途中指示器与视口框始终同位；
      // 位移不按 scrollTop 断言——窗口外的高度是估的，滚到新位置时布局表会重估，scrollTop 会随内容补偿
      const misaligned = frames.filter(frame => frame.thumbTop !== null && (Math.abs(frame.thumbTop - frame.boxTop) > 0.6 || Math.abs(frame.thumbH - frame.boxH) > 0.6)).length;
      cell.checks.push({ name, pass: wheel?.prevented === false && misaligned === 0, ...detail, misaligned, trace: traceOf() });
    } else {
      // 右轨上的滚轮由应用转发（任何呈现形态都接管）；正文只在整篇呈现时接管
      const takeover = rail
        ? (wheel?.prevented === true ? [] : ['右轨滚轮未被接管'])
        : before.windowed === true ? (wheel?.prevented === true ? ['分段呈现的渲染面不应接管滚轮'] : []) : (wheel?.prevented === true ? [] : ['应用未接管']);
      // 分段呈现的面不用标定表比对位置（同上），只验动画本身：单向减速、收尾及时、不越过落点
      const { problems, trace } = analyzeFrames(frames, { wheelAt: wheel?.at ?? 0, start: before.top, expected, points: before.windowed === true ? [] : calibration?.points ?? [] });
      cell.checks.push({ name, pass: takeover.length === 0 && problems.length === 0, ...detail, problems: [...takeover, ...problems], trace });
    }
  };

  /** 连发若干次滚轮（相邻两次间隔 gapMs 毫秒），采完全部逐帧位置；topsOf 取其中的正文位置序列 */
  const wheelBurst = async (point, deltas, gapMs, tail = 560) => {
    await cdp.evaluate('window.__stepProbe.start()');
    for (const deltaY of deltas) { await wheelAt(point, deltaY); if (gapMs) await sleep(gapMs); }
    await sleep(tail);
    return cdp.evaluate('window.__stepProbe.stop()');
  };
  const topsOf = frames => frames.filter(frame => frame.top !== null).map(frame => frame.top);

  // 定向调试：ZIEDIT_SCROLL_STEP_ONLY="doc:form:theme,…"（任一项可为 *）只跑匹配的格；正式运行不设
  const ONLY = (process.env.ZIEDIT_SCROLL_STEP_ONLY ?? '').split(',').map(item => item.trim()).filter(Boolean).map(item => item.split(':'));
  const anyDoc = doc => !ONLY.length || ONLY.some(([d]) => d === '*' || d === doc);
  const anyForm = (doc, form) => !ONLY.length || ONLY.some(([d, f]) => (d === '*' || d === doc) && (f === '*' || f === form));
  const anyCell = (doc, form, theme) => !ONLY.length || ONLY.some(([d, f, t]) => (d === '*' || d === doc) && (f === '*' || f === form) && (t === '*' || t === theme));
  for (const doc of docs.filter(item => anyDoc(item.id))) {
    for (const isMd of [false, true]) {
      const file = isMd ? mdDocs[doc.id] : doc.file;
      await open(file);
      const forms = (isMd ? ['source', 'md', 'wysiwyg'] : ['source']).filter(form => anyForm(doc.id, form));
      for (const form of forms) {
        if (isMd) await switchMdMode(cdp, formLabel[form]);
        await waitFor(cdp, surfaceReady[form], 60000); await settle();
        for (const theme of THEMES.filter(item => anyCell(doc.id, form, item))) {
          await setTheme(theme);
          const cell = { doc: doc.id, file: path.basename(file), form, theme, checks: [] }; out.cells.push(cell);
          const first = await geometry();
          cell.extent = first.extent; cell.windowed = first.windowed;
          // 切形态 / 换主题后的首次落位：此刻的指示器位置，与把正文重新停在同一位置后的落位一致（不残留旧位置）
          if (first.rail && first.extent > 1) {
            await setTop(first.top); await sleep(250);
            const again = (await geometry()).rail;
            cell.checks.push({ name: '形态切换后指示器落位', pass: Math.abs(first.rail.thumb.top - again.thumb.top) <= 1 && Math.abs(first.rail.thumb.top - first.rail.box.top) <= 0.6,
              top: first.top, thumbTop: first.rail.thumb.top, thumbTopAfterResync: again.thumb.top });
          }
          const mapping = await calibrate(cell);
          await setTop(0);
          const g = await geometry();
          if (g.extent <= 1) {
            // 无溢出：不接管、不动；滑块隐藏，视口框铺满
            await cdp.evaluate('window.__stepProbe.start()');
            await wheelAt(contentPoint(g)); await sleep(300);
            await cdp.evaluate('window.__stepProbe.stop()');
            const wheel = await cdp.evaluate('window.__stepWheel');
            const still = await geometry();
            const fills = still.rail && still.rail.boxDisplay !== 'none' && Math.abs(still.rail.box.height - (still.rail.track.height - INSET - TAIL)) <= 2;
            cell.checks.push({ name: '无溢出', pass: wheel?.prevented === false && still.top === 0 && still.rail?.thumbDisplay === 'none' && !!fills,
              prevented: wheel?.prevented, top: still.top, thumbDisplay: still.rail?.thumbDisplay, boxHeight: still.rail?.box.height, trackHeight: still.rail?.track.height });
            cell.shot = await shot(`${path.basename(file)}-${form}-${theme}`);
            save();
            continue;
          }
          await stepCase(cell, '顶端向下', 0, 1, contentPoint, mapping);
          await stepCase(cell, '中段向下', Math.round(g.extent / 2), 1, contentPoint, mapping);
          await stepCase(cell, '中段向上', Math.round(g.extent / 2), -1, contentPoint, mapping);
          await stepCase(cell, '向下余量 40', Math.max(0, g.extent - 40), 1, contentPoint, mapping);
          await stepCase(cell, '向下余量 4', Math.max(0, g.extent - 4), 1, contentPoint, mapping);
          await stepCase(cell, '向上余量 4', Math.min(g.extent, 4), -1, contentPoint, mapping);
          await stepCase(cell, '到底后放行原生', g.extent, 1, contentPoint, mapping);
          await stepCase(cell, '到顶后放行原生', 0, -1, contentPoint, mapping);
          if (g.rail) await stepCase(cell, '右轨上的滚轮同口径', Math.round(g.extent / 2), 1, railPoint, mapping, true);
          if (g.rail && g.rail.thumbDisplay !== 'none') {
            // 拖动滑块即时跟随：在行程内每移动一档，滑块中心都在指针之下
            await setTop(0); await sleep(120);
            const base = await geometry();
            const thumb = base.rail.thumb;
            const travel = base.rail.track.height - INSET - TAIL - thumb.height - (thumb.top - base.rail.track.top - INSET);
            const offsets = [];
            const drag = createMouseDrag(cdp);
            try {
              const startY = thumb.top + thumb.height / 2, x = Math.round(thumb.left + thumb.width / 2);
              await drag.press({ x, y: Math.round(startY) });
              for (const fraction of [0.25, 0.5, 0.75, 1]) {
                const dy = travel * fraction;
                await drag.move({ x, y: Math.round(startY + dy) });
                const now = await geometry();
                offsets.push(+(now.rail.thumb.top + now.rail.thumb.height / 2 - (startY + dy)).toFixed(1));
              }
            } finally { await drag.release(); }
            const moved = (await geometry()).top;
            cell.checks.push({ name: '拖动滑块即时跟随', pass: travel < 8 ? null : offsets.length === 4 && offsets.every(offset => Math.abs(offset) <= 3) && moved > 0, offsets, travel: +travel.toFixed(1), topAfter: moved });
          }
          if (g.extent >= g.viewport * 2) {
            // 动画进行中按翻页键：动画立即停止，以键盘的结果为准（不会被旧动画抢回到约 120 px）
            await setTop(0);
            const center = contentPoint(g);
            await clickXY(cdp, center.x, center.y); // 真实点击：焦点与键盘落点进入正文
            await setTop(0); await sleep(120);
            await wheelAt(center); await sleep(48);
            await pressKey(cdp, 'PageDown', 'PageDown', 34); await sleep(560);
            const after = await geometry();
            await sleep(200);
            const stable = await geometry();
            // 翻页键在该形态下根本不滚动正文时无可中断之物（只读预览）：记 NOTE，不判负
            const keyed = after.top > REQUEST + 20;
            cell.checks.push({ name: '键盘打断动画', pass: keyed ? Math.abs(stable.top - after.top) <= 1 : form === 'md' ? null : false, topAfterKey: after.top, topLater: stable.top });
          }
          if (doc.id === 'slight') {
            // ── 加测（规格场景 3–6 与运行指南点名的操作）：只在「略超一屏」这一档上做，三形态 × 深浅主题 ──
            const g2 = await geometry(), center = contentPoint(g2), step = stepFor(g2.extent);
            // 连续同向：上一格动画未完时再滚一格，在余程上累加（总位移 ≈ 两格），不重新起步、不越过落点
            await setTop(0);
            let tops = topsOf(await wheelBurst(center, [REQUEST, REQUEST], 70, 640));
            cell.checks.push({ name: '连续同向在余程上累加', pass: Math.abs(tops.at(-1) - 2 * step) <= 2 && Math.max(...tops) <= 2 * step + 1.5 && Math.min(...tops) >= -0.5,
              step: +step.toFixed(1), final: tops.at(-1), peak: +Math.max(...tops).toFixed(1) });
            // 反向：动画中立即反向，从当前位置直接起步（不会先冲过第一格落点），落回起点、不回弹
            await setTop(0);
            tops = topsOf(await wheelBurst(center, [REQUEST, -REQUEST], 70, 640));
            cell.checks.push({ name: '反向从当前位置直接起步', pass: tops.at(-1) <= 1.5 && Math.max(...tops) <= step + 1.5 && Math.max(...tops) >= 0.25 * step,
              step: +step.toFixed(1), final: tops.at(-1), peak: +Math.max(...tops).toFixed(1) });
            if (g2.rail && g2.rail.thumbDisplay !== 'none') {
              // 动画进行中拖动滑块：动画立即停，以拖动为准，松手后不回弹
              await setTop(0);
              await cdp.evaluate('window.__stepProbe.start()');
              await wheelAt(center); await sleep(48);
              const live = (await geometry()).rail;
              const drag = createMouseDrag(cdp);
              const x = Math.round(live.thumb.left + live.thumb.width / 2), y0 = live.thumb.top + live.thumb.height / 2;
              const dy = (live.track.height - INSET - TAIL - live.thumb.height) * 0.6 - (live.thumb.top - live.track.top - INSET);
              let topAtRelease = null;
              try { await drag.press({ x, y: Math.round(y0) }); await drag.move({ x, y: Math.round(y0 + dy / 2) }); await drag.move({ x, y: Math.round(y0 + dy) }); topAtRelease = (await geometry()).top; }
              finally { await drag.release(); }
              await sleep(450);
              const topLater = (await geometry()).top;
              await cdp.evaluate('window.__stepProbe.stop()');
              cell.checks.push({ name: '拖动滑块打断动画', pass: topAtRelease >= 0.3 * g2.extent && Math.abs(topLater - topAtRelease) <= 1, topAtRelease, topLater, extent: g2.extent });
            }
            // 系统开启「减少动态效果」：应用不拦截、不播放自有动画
            await setTop(0);
            await cdp.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
            try {
              tops = topsOf(await wheelBurst(center, [REQUEST], 0, 450));
              const native = await cdp.evaluate('window.__stepWheel');
              cell.checks.push({ name: '减少动态效果时保持原生', pass: native?.prevented === false && tops.at(-1) > 0 && tops.at(-1) <= Math.min(g2.extent, REQUEST) + 1.5, prevented: native?.prevented, final: tops.at(-1) });
            } finally { await cdp.send('Emulation.setEmulatedMedia', { features: [] }); }
            // 高频触控板：约 16 ms 一次的小位移连发 20 次（合计 120 px），不放大、不丢失，停手后约四分之一秒内收尾
            await setTop(0);
            const burstFrames = (await wheelBurst(center, Array(20).fill(6), 16, 560)).filter(frame => frame.top !== null);
            const lastWheel = await cdp.evaluate('window.__stepWheel');
            let lastMove = burstFrames[0]?.t ?? 0;
            for (let index = 1; index < burstFrames.length; index++) if (burstFrames[index].top !== burstFrames[index - 1].top) lastMove = burstFrames[index].t;
            const reached = burstFrames.at(-1).top >= g2.extent - 0.5;
            cell.checks.push({ name: '高频触控板小位移连发', pass: Math.abs(burstFrames.at(-1).top - Math.min(120, g2.extent)) <= 12 && (reached || lastMove - lastWheel.at <= SETTLE_MS),
              final: burstFrames.at(-1).top, extent: g2.extent, settleAfterLastWheel: +(lastMove - lastWheel.at).toFixed(0) });
            // 内层先滚：光标下有自身可竖向滚动的区域时，它没到边之前正文不动；到边后才轮到正文
            await setTop(0);
            await cdp.evaluate(INJECT_INNER);
            try {
              const rect = await cdp.evaluate(`(() => { const r = document.querySelector('#__stepInner').getBoundingClientRect(); return { x: r.left, y: r.top, width: r.width, height: r.height }; })()`);
              const innerPoint = { x: Math.round(rect.x + rect.width / 2), y: Math.round(rect.y + rect.height / 2) };
              const rows = [];
              for (let tick = 0; tick < 6; tick++) {
                await wheelAt(innerPoint); await sleep(260);
                rows.push(await cdp.evaluate(`(() => { const el = document.querySelector('#__stepInner'), sc = window.__stepProbe.scroller();
                  return { inner: Math.round(el.scrollTop), innerMax: Math.round(el.scrollHeight - el.clientHeight), outer: Math.round(sc.scrollTop), prevented: window.__stepWheel?.prevented }; })()`));
              }
              cell.checks.push({ name: '内层先滚、到边后才轮到正文', pass: rows[0].prevented === false && rows[0].inner > 0 && rows[0].outer <= 1 && rows.at(-1).outer > 0, rows });
            } finally { await cdp.evaluate(`document.querySelector('#__stepInner')?.remove()`); }
            // 只读查找：查找条跳到命中处之后，指示器落在该位置的静止落位上（查找条占位会改轨道高度，带着开着的条重新标定）
            await pressKey(cdp, 'f', 'KeyF', 70, 2);
            const barOpened = await waitFor(cdp, `(() => { const el = [...document.querySelectorAll('.fb-row .tv-bar-input')].find(node => node.offsetParent !== null); return !!el && document.activeElement === el; })()`, 8000).then(() => true).catch(() => false);
            const needle = `lazy dog ${slightLines - 2}`;
            if (barOpened) {
              const mappingFind = await calibrate(cell, false);
              await setTop(0);
              await cdp.send('Input.insertText', { text: needle }); await sleep(350);
              await pressKey(cdp, 'Enter', 'Enter', 13); await sleep(650);
              const landed = await geometry();
              const found = await cdp.evaluate(`(() => { const el = [...document.querySelectorAll('.fb-row .tv-bar-input')].find(node => node.offsetParent !== null); return { value: el?.value ?? null, count: el?.parentElement?.querySelector('.fb-count')?.textContent ?? null }; })()`);
              const want = landed.rail && mappingFind ? restingThumbTop(mappingFind.points, landed.top) : null;
              cell.checks.push({ name: '只读查找后指示器落在命中处', pass: landed.top > 0 && want !== null && Math.abs(landed.rail.thumb.top - want) <= 1.5 && Math.abs(landed.rail.thumb.top - landed.rail.box.top) <= 0.6,
                needle, found, top: landed.top, thumbTop: landed.rail?.thumb.top, want: want === null ? null : +want.toFixed(1) });
              await pressKey(cdp, 'Escape', 'Escape', 27); await sleep(250);
            } else cell.checks.push({ name: '只读查找后指示器落在命中处', pass: null, note: '查找条没有打开（只读文档可能不提供查找）' });
            if (g2.rail) {
              // 窗口缩放后重新同步：两端仍贴齐轨道
              await setNativeWindowSize(child.pid, 1024, 720); await sleep(600); await settle();
              const resized = await cdp.evaluate('window.__stepProbe.calibrate(20)');
              const track = (await geometry()).rail.track;
              const head = resized[0], tail = resized.at(-1);
              cell.checks.push({ name: '窗口缩放后两端仍贴齐轨道', pass: Math.abs(head.thumbTop - (track.top + INSET)) <= 1 && Math.abs(tail.thumbTop + tail.thumbH - (track.top + track.height - TAIL)) <= 1,
                headGap: +(head.thumbTop - track.top - INSET).toFixed(2), tailGap: +(track.top + track.height - TAIL - tail.thumbTop - tail.thumbH).toFixed(2) });
              await setNativeWindowSize(child.pid, WINDOW.width, WINDOW.height); await sleep(600);
            }
          }
          if (doc.id === 'multi' && theme === 'paper') {
            // 动画进行中点大纲：以大纲的落点为准，旧动画不把正文抢回去（大纲面板或条目不可用时记 NOTE）
            const center = contentPoint(await geometry());
            const outlineTab = await cdp.evaluate(`(() => { const tab = [...document.querySelectorAll('.sidebar-tab')].find(el => /大纲|Outline/.test(el.textContent)); if (!tab) return false; tab.click(); return true; })()`);
            const outlineItems = outlineTab ? await waitFor(cdp, `document.querySelectorAll('#sidebar .sym-item').length > 2`, 15000).then(() => true).catch(() => false) : false;
            if (!outlineItems) cell.checks.push({ name: '大纲跳转打断动画', pass: null, note: outlineTab ? '大纲项不足 3 个' : '没有大纲页签' });
            else {
              await setTop(0); await sleep(150);
              await cdp.evaluate('window.__stepProbe.start()');
              await wheelAt(center); await sleep(48);
              await cdp.evaluate(`(() => { const items = document.querySelectorAll('#sidebar .sym-item'); items[items.length - 1].click(); })()`);
              await sleep(650);
              await cdp.evaluate('window.__stepProbe.stop()');
              const landed = (await geometry()).top;
              await sleep(400);
              const later = (await geometry()).top;
              cell.checks.push({ name: '大纲跳转打断动画', pass: landed > 2 * stepFor((await geometry()).extent) && Math.abs(later - landed) <= 1, landed, later });
            }
          }
          cell.shot = await shot(`${path.basename(file)}-${form}-${theme}`);
          save();
        }
      }
    }
  }
  // 关标签回到上一份文档、页面重载之后：指示器都从正文当前位置重新同步（顶端 / 底端贴齐、滑块与视口框同位）
  const alignedEnds = async () => {
    await setTop(0); const head = (await geometry()).rail;
    await setTop(1e7); const tail = (await geometry()).rail;
    if (!head || !tail || head.thumbDisplay === 'none') return { pass: null, note: '当前文档无溢出' };
    return { pass: Math.abs(head.thumb.top - (head.track.top + INSET)) <= 1 && Math.abs(tail.thumb.top + tail.thumb.height - (tail.track.top + tail.track.height - TAIL)) <= 1 && Math.abs(tail.thumb.top - tail.box.top) <= 0.6,
      headGap: +(head.thumb.top - head.track.top - INSET).toFixed(2), tailGap: +(tail.track.top + tail.track.height - TAIL - tail.thumb.top - tail.thumb.height).toFixed(2) };
  };
  // 按页输入（deltaMode = 2）：CDP 发不出这种滚轮，按 DOM 规范派发可取消的合成事件。应用接管并保留翻页语义：一格走一屏
  await open(docs.find(item => item.id === 'multi').file);
  await waitFor(cdp, surfaceReady.source, 30000); await settle();
  const multi = await geometry();
  const page = await cdp.evaluate(`(async () => { const sc = window.__stepProbe.scroller(); window.__stepProbe.start(); sc.scrollTop = 0; await new Promise(resolve => setTimeout(resolve, 200));
    const event = new WheelEvent('wheel', { deltaY: 1, deltaMode: 2, bubbles: true, cancelable: true });
    sc.dispatchEvent(event); await new Promise(resolve => setTimeout(resolve, 640));
    return { prevented: event.defaultPrevented, frames: window.__stepProbe.stop().filter(frame => frame.top !== null), viewport: sc.clientHeight }; })()`);
  check('按页输入保留翻页语义', page.prevented === true && Math.abs(page.frames.at(-1).top - page.viewport) <= 2 && Math.max(...page.frames.map(frame => frame.top)) <= page.viewport + 1.5,
    { prevented: page.prevented, viewport: page.viewport, final: page.frames.at(-1)?.top });
  // 外部修改：未改动的活动标签由轮询自动重载；重载后指示器按新内容重新同步
  fs.appendFileSync(docs.find(item => item.id === 'multi').file, Array.from({ length: 30 }, (_, index) => `外部追加的第 ${index + 1} 行：这是原创合成的滚动门禁文本。`).join('\n') + '\n');
  const grew = await waitFor(cdp, `(() => { const sc = window.__stepProbe.scroller(); return !!sc && sc.scrollHeight > ${multi.extent + multi.viewport + 200}; })()`, 15000).then(() => true).catch(() => false);
  await settle();
  const external = await alignedEnds();
  check('外部修改后自动重载并重新同步', grew && external.pass === true, { grew, ...external });
  await pressKey(cdp, 'w', 'KeyW', 87, 2); await sleep(900); await settle();
  const closed = await alignedEnds();
  check('关闭当前标签后指示器重新同步', closed.pass, closed);
  await reloadApp(cdp); await waitMounted(cdp); await sleep(700);
  await cdp.evaluate(PROBE);
  await dismissOverlay(cdp);
  await settle();
  const reloaded = await alignedEnds();
  check('页面重载后指示器重新同步', reloaded.pass, reloaded);
} catch (error) {
  out.errors.push(String(error?.stack ?? error).slice(0, 600)); save(); console.error('ERROR ' + String(error?.message ?? error));
} finally {
  try { cdp?.close(); } catch {}
  await killChild(child);
  releaseLock();
}

out.finished = new Date().toISOString();
const cellLabel = cell => `${cell.file}/${cell.form}/${cell.theme}`;
const all = out.cells.flatMap(cell => cell.checks.map(check => ({ cell: cellLabel(cell), ...check })));
out.summary = { cells: out.cells.length, checks: all.length, failed: all.filter(check => check.pass === false).length, notes: all.filter(check => check.pass === null).length };
out.verdict = out.errors.length === 0 && all.length > 0 && out.summary.failed === 0;
save();
for (const check of all.filter(item => item.pass === false)) console.log(`FAIL [${check.cell}] ${check.name} ${JSON.stringify(Object.fromEntries(Object.entries(check).filter(([key]) => ['expected', 'moved', 'prevented', 'problems', 'offsets', 'topAfterKey', 'topLater', 'thumbTop', 'thumbTopAfterResync', 'headThumbTop', 'tailThumbBottom', 'monotonic'].includes(key)))).slice(0, 360)}`);
console.log(`verdict: ${out.verdict ? 'PASS' : 'FAIL'} cells=${out.summary.cells} checks=${out.summary.checks} failed=${out.summary.failed} notes=${out.summary.notes} → ${outFile}`);
process.exit(out.verdict ? 0 : 1);
