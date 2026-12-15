// gate-ruler-rail.mjs — 标尺整行与右轨交界的真机像素门禁。
// 契约：标尺设置开启且当前活动视图提供等宽列目标时，标尺占正文与右轨上方的整行，共享主题底色和单一下边线；
// 轨道与分隔条从下一行起算（地图关闭时同理）；无目标时该行高度为零。
// 采集：六套主题 × 100 / 125 / 150% 缩放 × 缩略图开关下，标尺行的实机底色、底边线、轨道顶边与孤立色块，
// 逐组合输出坐标与截图。判据全部是与刷新率无关的像素 / 确定性断言：交界偏差 ≤ 1 设备像素为否决项，
// 不得有孤立空白格、色差块与双线；非等宽视图的标尺行高为 0。缩放用设备度量仿真（同一 CSS 布局、
// 不同设备像素比）模拟系统 DPI；仿真未生效时该组合按证据不足判负，不默认通过。
// 用法: node tests/gates/gate-ruler-rail.mjs [输出.json]（run-impacted.mjs 会传入输出路径）
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { spawn } from 'node:child_process';
import { EXE, RUN_DIR, waitTargets, connectCDP, reloadApp, waitFor, dismissOverlay, switchMdMode, killChild, sleep,
  setNativeWindowSize, readDisplayEnvironment, hostLoadSummary, INIT_OBSERVERS } from './gate-lib.mjs';
import { decodePng } from './gate-criteria.mjs';

const outFile = path.resolve(process.argv[2] ?? path.join(RUN_DIR, 'results', 'gate-ruler-rail.json'));
const shotsDir = outFile.replace(/\.json$/i, '') + '-shots';
fs.mkdirSync(shotsDir, { recursive: true }); fs.mkdirSync(path.dirname(outFile), { recursive: true });

// ── 判据常量（全部为设备像素 / 确定性断言）──
const JUNCTION_TOLERANCE_CSS = 1; // 交界偏差：轨道顶边 / 正文顶边 与 标尺底边 的 CSS 像素差 ≤ 1
const LINE_TOLERANCE_DEVICE = 1; // 底边线落在标尺最后一 CSS 像素内（设备像素 ±1）
const LINE_COLOR_TOLERANCE = 12; // 线状行：与边线色 --border 的通道差 ≤ 12（抗锯齿的浅半调行不计入厚度）
const COLOR_TOLERANCE = 6; // 纯色填充与主题令牌的通道差 ≤ 6/255（无抗锯齿的平涂应逐像素一致）
const THEMES = ['paper', 'warm', 'classic', 'graphite', 'black', 'pine'];
const SCALES = [1, 1.25, 1.5];
/** 仿真视口（CSS 像素）：三档缩放下同一布局，只有设备像素比变化——与系统 DPI 缩放同一模型 */
const VIEWPORT = { width: 800, height: 500 };
const WINDOW = { width: 1600, height: 1100 };

// ── 自造语料 ──
const files = path.join(RUN_DIR, 'files', 'ruler-rail-' + crypto.randomUUID());
fs.mkdirSync(files, { recursive: true });
const wideTxt = path.join(files, 'wide.txt');
fs.writeFileSync(wideTxt, Array.from({ length: 300 }, (_, i) => String(i + 1).padStart(4, '0') + ' ' + 'abcdefghij'.repeat(24)).join('\n') + '\n');
const docMd = path.join(files, 'doc.md');
fs.writeFileSync(docMd, '# 标尺门禁文档\n\n' + Array.from({ length: 30 }, (_, i) => `## 第 ${i + 1} 节\n\n${'正文段落，用来撑出可滚动的渲染面。'.repeat(6)}\n\n- 列表项一\n- 列表项二\n`).join('\n') + '\n```ts\nconst answer = 42;\n```\n\n| A | B |\n|---|---|\n| 1 | 2 |\n');
const tableCsv = path.join(files, 'table.csv');
fs.writeFileSync(tableCsv, 'name,amount,note,kind,region,ok\n' + Array.from({ length: 60 }, (_, i) => `row-${i},${i * 7},note ${i},kind,region,yes`).join('\n') + '\n');
const bigLog = path.join(files, 'big.log');
{ // 11.5 MiB：超过编辑面上限（10 MiB）即走流式查看面
  const line = '[2026-11-28 10:00:00] INFO  worker=seq payload=abcdefghijklmnopqrstuvwxyz0123456789 event=sample\n';
  const count = Math.ceil(11.5 * 1024 * 1024 / line.length);
  fs.writeFileSync(bigLog, line.repeat(count));
}

const out = { verdict: false, exe: EXE, sha256: crypto.createHash('sha256').update(fs.readFileSync(EXE)).digest('hex'),
  started: new Date().toISOString(), display: null, hostLoad: null, checks: [], combos: [], errors: [], shots: shotsDir };
const save = () => fs.writeFileSync(outFile, JSON.stringify(out, null, 2));
const check = (name, pass, detail = {}) => {
  out.checks.push({ name, pass: pass === null ? null : !!pass, ...detail }); save();
  console.log(`${pass === null ? 'NOTE' : pass ? 'PASS' : 'FAIL'} ${name} ${JSON.stringify(detail).slice(0, 400)}`);
};
const fail = (where, error) => { out.errors.push(`${where}: ${String(error?.message ?? error).slice(0, 300)}`); save(); console.error('ERROR ' + where + ' ' + String(error?.message ?? error)); };

const profile = path.join(RUN_DIR, 'profiles', 'ruler-rail-' + crypto.randomUUID());
// 配置也必须隔离：只隔离 WebView 数据目录时，应用会落进门禁构建的默认配置目录——那里可能留着上一轮被终止的
// 崩溃存活标记与恢复快照，启动后异步弹出「恢复未保存的编辑」遮住整个窗口，像素采样全部失真。
const env = { ...process.env, WEBVIEW2_USER_DATA_FOLDER: profile, ZIEDIT_GATE_CONFIG_ROOT: profile + '-config' };
const child = spawn(EXE, [wideTxt], { stdio: 'ignore', windowsHide: true, env });
/** 经单实例转发再开一个文件并等它成为活动标签 */
const openIn = file => { const c = spawn(EXE, [file], { stdio: 'ignore', windowsHide: true, env }); c.unref(); };
const tabActive = file => `document.querySelector('.tab.active')?.title.split('\\n')[0].toLowerCase()===${JSON.stringify(file.toLowerCase())}`;

// ── 页面内探针：几何、主题令牌（经 canvas 把 oklch 换算成 sRGB 8 位，与截图同一色彩空间）──
const PROBE = `window.__rulerProbe = {
  rect(el) { if (!el) return null; const r = el.getBoundingClientRect(); return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height }; },
  colors() {
    const canvas = document.createElement('canvas'); canvas.width = canvas.height = 1;
    const g = canvas.getContext('2d', { willReadFrequently: true });
    const probe = document.createElement('div'); probe.style.cssText = 'position:fixed;left:-100px;top:0;width:8px;height:8px';
    document.body.appendChild(probe);
    const read = value => { probe.style.background = value; g.clearRect(0, 0, 1, 1); g.fillStyle = getComputedStyle(probe).backgroundColor; g.fillRect(0, 0, 1, 1); const d = g.getImageData(0, 0, 1, 1).data; return [d[0], d[1], d[2]]; };
    const out = { rulerBg: read('var(--ruler-bg)'), border: read('var(--border)'), bg: read('var(--bg)'), chrome: read('var(--chrome)'), gutterBg: read('var(--gutter-bg)'),
      rulerComputed: read(getComputedStyle(document.querySelector('.ruler')).backgroundColor) };
    probe.remove(); return out;
  },
  state() {
    const q = s => document.querySelector(s);
    const ruler = q('.ruler'), marks = document.getElementById('rulerMarks'), col = document.getElementById('editorCol');
    const body = document.getElementById('editorBody'), view = document.getElementById('viewarea'), rail = document.getElementById('editorRail');
    const target = window.__zieditTest?.getRulerTarget?.() ?? null;
    const map = rail?.querySelector('.minimap') ?? null, track = rail?.querySelector('.vscroll') ?? null;
    const visible = el => !!el && getComputedStyle(el).display !== 'none' && el.getBoundingClientRect().height > 0;
    return {
      dpr: window.devicePixelRatio, inner: [window.innerWidth, window.innerHeight],
      theme: document.documentElement.className, tone: document.documentElement.dataset.tone ?? null,
      ruler: this.rect(ruler), rulerDisplay: ruler ? getComputedStyle(ruler).display : null,
      col: this.rect(col), body: this.rect(body), view: this.rect(view), rail: this.rect(rail), map: this.rect(map),
      railDisplay: rail ? getComputedStyle(rail).display : null, noRuler: rail?.classList.contains('no-ruler') ?? null,
      mapVisible: visible(map), trackVisible: visible(track), track: this.rect(track),
      target: target ? { connected: target.isConnected, isCm: !!target.querySelector('.cm-gutters'), scrollLeft: target.scrollLeft, clientWidth: target.clientWidth,
        inStreaming: !!target.closest('.tv-scroller'), isStreaming: target.classList.contains('tv-scroller') } : null,
      cells: marks?.querySelectorAll('.ruler-cell').length ?? 0,
      labels: marks ? [...marks.querySelectorAll('.ruler-label')].map(e => Number(e.textContent)) : [],
      transform: marks?.style.transform ?? null, marginLeft: marks?.style.marginLeft ?? null,
      gutterW: parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--gutter-w')) || 0,
      streaming: !!q('.tv-scroller'), cm: [...document.querySelectorAll('.cm-content')].some(e => e.closest('.view-host')?.hidden !== true && e.getBoundingClientRect().height > 0) /* 只认可见的：切走的源码面会以隐藏宿主暂存在视图区 */, prose: !!q('.md-pm-surface .md-prose'), csv: !!q('.csv-header'), activePath: window.__zieditTest?.store?.active()?.path ?? null,
      activeTitle: q('.tab.active')?.title.split('\\n')[0] ?? null, tabs: document.querySelectorAll('.tab').length,
    };
  },
};`;

const WAIT_STABLE = `new Promise(resolve => { const t0 = performance.now(); let streak = 0, last = t0;
  const tick = t => { streak = t - last < 32 ? streak + 1 : 0; last = t; if (streak >= 8 || t - t0 > 1200) return resolve(1); requestAnimationFrame(tick); };
  requestAnimationFrame(tick); })`;
/** 采样前落定；任何弹窗 / 遮罩在场即 fail-closed——崩溃恢复、欢迎、提示框都会盖住窗口，像素与输入都不再可信。 */
/** 采样前把指针挪到窗口右下角的空白处：标签栏 / 工具栏的原生悬停提示（对比标签的「A ↔ B」路径）会盖在列首上方，停不放会随机盖进截图。 */
async function parkPointer(cdp) {
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: WINDOW.width - 6, y: WINDOW.height - 6 }).catch(() => {});
  await sleep(200);
}
async function settle(cdp) {
  await sleep(250); await cdp.evaluate(WAIT_STABLE).catch(() => {}); await sleep(120);
  if (await cdp.evaluate("!!document.querySelector('.ov-mask')")) throw new Error('窗口被弹窗 / 遮罩盖住（fail-closed）：先处理恢复提示或欢迎框再采样');
}
const px = (img, x, y) => { const i = (y * img.width + x) * 4; return [img.data[i], img.data[i + 1], img.data[i + 2]]; };
const channelDelta = (a, b) => Math.max(Math.abs(a[0] - b[0]), Math.abs(a[1] - b[1]), Math.abs(a[2] - b[2]));
const round = v => Math.round(v);
const near = (a, b, tolerance) => channelDelta(a, b) <= tolerance;

/** 截取一段 CSS 像素区域（captureBeyondViewport：仿真视口可大于物理窗口客户区），返回解码后的图像与实际缩放 */
async function shot(cdp, clip, file) {
  const result = await cdp.send('Page.captureScreenshot', { format: 'png', fromSurface: true, captureBeyondViewport: true, clip: { ...clip, scale: 1 } });
  const bytes = Buffer.from(result.data, 'base64');
  if (file) fs.writeFileSync(file, bytes);
  const img = decodePng(bytes);
  return { img, bytes, file, scale: img.width / clip.width };
}
const fullShot = async (cdp, file) => {
  const result = await cdp.send('Page.captureScreenshot', { format: 'png', fromSurface: true });
  const bytes = Buffer.from(result.data, 'base64'); if (file) fs.writeFileSync(file, bytes); return { bytes, file };
};

// ── 像素判据 ──
/** 标尺行：底色、底边线、轨道顶边。返回问题清单与量得的数值 */
function analyzeRulerRow({ img, clip, scale, s, colors }) {
  const problems = [], metrics = {};
  const d = scale;
  const X = css => Math.min(img.width - 1, Math.max(0, round((css - clip.x) * d)));
  const Y = css => Math.min(img.height - 1, Math.max(0, round((css - clip.y) * d)));
  const { ruler, col, view, rail } = s;
  // 1) 几何交界：轨道顶边、正文顶边与标尺底边对齐；标尺覆盖整列；行高 19（含底边线）
  metrics.geometry = { railTopMinusRulerBottom: +(rail.top - ruler.bottom).toFixed(2), viewTopMinusRulerBottom: +(view.top - ruler.bottom).toFixed(2),
    rulerLeftMinusCol: +(ruler.left - col.left).toFixed(2), rulerRightMinusCol: +(ruler.right - col.right).toFixed(2), rulerHeight: ruler.height };
  if (Math.abs(rail.top - ruler.bottom) > JUNCTION_TOLERANCE_CSS) problems.push(`轨道顶边偏离标尺底边 ${(rail.top - ruler.bottom).toFixed(2)}px`);
  if (Math.abs(view.top - ruler.bottom) > JUNCTION_TOLERANCE_CSS) problems.push(`正文顶边偏离标尺底边 ${(view.top - ruler.bottom).toFixed(2)}px`);
  if (Math.abs(ruler.left - col.left) > JUNCTION_TOLERANCE_CSS || Math.abs(ruler.right - col.right) > JUNCTION_TOLERANCE_CSS) problems.push('标尺未覆盖整列');
  if (Math.abs(ruler.height - 19) > 0.5) problems.push(`标尺行高 ${ruler.height} ≠ 19`);
  if (s.noRuler !== false) problems.push('右轨未按「有标尺」计几何（缺 no-ruler=false）');
  if (!s.target || !s.target.connected) problems.push('标尺未绑定到活动视图的滚动容器');
  // 2) 底色：标尺行顶部净空带（刻度与字号都在下半部）自槽位之后到列尾逐像素等于主题标尺底色——覆盖轨道上方，无色差块、无孤立空白格
  const startX = X(col.left + s.gutterW + 2), endX = X(col.right) - 1;
  // 净空带：标尺行顶部不足 2 CSS 像素的整设备行（格号自 2px 起、刻度贴底，都不进带）。
  // 第一个设备行是标签栏底边与标尺的边界：缩放为小数时截图裁剪落在分数位置上，边界行是两色的混色
  // （150% 下实测为标签栏底边线），不是标尺内容——净空带自第二行起算，色差块 / 空白格照样落在带内。
  // 标尺第一行若整行颜色一致，就是标签栏底边线横贯整个宽度（边界行），当边界跳过；
  // 行内出现局部色块（孤立色块）时不一致，照常检查。
  const topRow = Y(ruler.top); const bandRows = [];
  let firstMin = [255, 255, 255], firstMax = [0, 0, 0];
  for (let x = startX; x <= endX; x++) { const c = px(img, x, topRow); for (let k = 0; k < 3; k++) { firstMin[k] = Math.min(firstMin[k], c[k]); firstMax[k] = Math.max(firstMax[k], c[k]); } }
  const boundaryUniform = Math.max(firstMax[0] - firstMin[0], firstMax[1] - firstMin[1], firstMax[2] - firstMin[2]) <= 6;
  for (let y = boundaryUniform ? topRow + 1 : topRow; (y + 1 - topRow) / d <= 2.0001; y++) bandRows.push(y);
  if (!bandRows.length) bandRows.push(topRow);
  // 偏差的形态判据：格号文字在小数缩放下的抗锯齿字顶会探进净空带（150% 实测 87 个像素），那不是缺陷；
  // 色差块、孤立空白格与轨道上穿都是「同一行里连续多像素的同色段」——只判这种：一行内连续 ≥ 8 个设备像素偏差、
  // 且颜色一致（通道极差 ≤ 10）。像素总数只作记录。
  let bgMismatch = 0, railMismatch = 0, firstBad = null, blocks = 0;
  const railStartX = X(rail.left);
  for (const y of bandRows) {
    let run = 0, lo = [255, 255, 255], hi = [0, 0, 0];
    for (let x = startX; x <= endX + 1; x++) {
      const bad = x <= endX && !near(px(img, x, y), colors.rulerBg, COLOR_TOLERANCE);
      if (bad) {
        const c = px(img, x, y);
        bgMismatch++; if (x >= railStartX) railMismatch++; if (!firstBad) firstBad = { x, y, c };
        run++; for (let k = 0; k < 3; k++) { lo[k] = Math.min(lo[k], c[k]); hi[k] = Math.max(hi[k], c[k]); }
      } else {
        if (run >= 8 && Math.max(hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2]) <= 10) blocks++;
        run = 0; lo = [255, 255, 255]; hi = [0, 0, 0];
      }
    }
  }
  metrics.background = { sampledColumns: endX - startX + 1, bandRows: bandRows.length, mismatchPixels: bgMismatch, aboveRailMismatchPixels: railMismatch, blocks, firstBad, rulerBg: colors.rulerBg };
  if (blocks) problems.push(`标尺行顶带 ${blocks} 段同色带偏离主题底色（色差块 / 空白格 / 轨道上穿；偏差像素 ${bgMismatch}，轨道上方 ${railMismatch}）`);
  if (!near(colors.rulerComputed, colors.rulerBg, 2)) problems.push('标尺行的计算底色不是主题令牌 --ruler-bg');
  const gutter = px(img, X(col.left + 20), Y(ruler.top + 1));
  metrics.gutter = { color: gutter, expected: colors.gutterBg };
  if (!near(gutter, colors.gutterBg, COLOR_TOLERANCE)) problems.push('槽位底色偏离 --gutter-bg');
  // 3) 底边线：正文 / 滚动条 / 地图各取若干相间采样列（避开 1px 刻度与零星墨迹），逐列扫描标尺底边 ±3 CSS 像素。
  //    像素落在「标尺底色→边线色」或「线下底色→边线色」两段混色的 35% 以上且贴近线段即判为线（抗锯齿的浅半调行不算）；
  //    每列须恰一段、落在标尺最后一个 CSS 像素内（±1 设备像素）、厚度 ≤ 2，线下首行即轨道面；多数列干净才算过。
  const blend = (c, from, to) => {
    const dx = to[0] - from[0], dy = to[1] - from[1], dz = to[2] - from[2]; const len = dx * dx + dy * dy + dz * dz;
    const t = len ? ((c[0] - from[0]) * dx + (c[1] - from[1]) * dy + (c[2] - from[2]) * dz) / len : 0;
    const k = Math.min(1, Math.max(0, t));
    return { t: k, dist: Math.max(Math.abs(c[0] - (from[0] + k * dx)), Math.abs(c[1] - (from[1] + k * dy)), Math.abs(c[2] - (from[2] + k * dz))) };
  };
  const lineLike = (c, below) => { const a = blend(c, colors.rulerBg, colors.border), b = blend(c, below, colors.border); const best = a.dist <= b.dist ? a : b; return best.dist <= 12 && best.t >= 0.35; };
  const groups = { body: { left: s.view.left, width: s.view.width, below: colors.bg, checkBelow: false } };
    // 滚动条槽不再自带半深底色（槽只是贴在地图边缘的拖拽热区，静止时与页面同色）：线下一行按页面底色 --bg 判。
  if (s.trackVisible && s.track.width > 0) groups.track = { left: s.track.left, width: s.track.width, below: colors.bg, checkBelow: true };
  // 地图区按真实地图盒子采样（两侧各缩 12%，避开边缘抗锯齿）。原先用「轨道盒减滚动条槽宽再减 6」推算：
  // 150% 缩放下槽的设备像素宽度与推算不一致，采样列落进了滚动条槽上方，把槽的半深色当成「轨顶异色」。
  if (s.mapVisible && s.map && s.map.width > 20) groups.map = { left: s.map.left + s.map.width * 0.12, width: s.map.width * 0.76, below: colors.bg, checkBelow: true };
  metrics.line = {};
  for (const [name, g] of Object.entries(groups)) {
    // 采样列：刻度与底边线同色（都是 --border），每隔约一个字符一根、贴着线上方结束——落在刻度列上量厚度，
    // 刻度会并进线里虚高（原生实测 100% 下读出 3px）。所以只在「刻度区没有任何线状像素」的列上量线：
    // 以区中心为起点向两侧找，取前几根无刻度的列。
    const wide = g.width >= 40; const want = wide ? 5 : 3;
    const center = X(g.left + g.width / 2); const results = [];
    // 刻度区：标尺顶下 3 CSS px 到线上方 2 CSS px（给抗锯齿的线行留余量，任何缩放都不把线行圈进来）
    const tickTop = Y(ruler.top + 3), tickBottom = Y(ruler.bottom - 2);
    const tickFree = x => { for (let y = tickTop; y <= tickBottom; y++) if (lineLike(px(img, x, y), g.below)) return false; return true; };
    const columns = [];
    for (let step = 0; columns.length < want && step * 2 + 1 < Math.round(g.width * d); step++) {
      for (const x of step ? [center + step, center - step] : [center]) {
        if (x < 0 || x >= img.width || !tickFree(x)) continue;
        columns.push(x); if (columns.length >= want) break;
      }
    }
    for (const x of columns) {
      const rows = [];
      for (let y = Y(ruler.bottom - 3); y <= Y(ruler.bottom + 3); y++) { const c = px(img, x, y); rows.push({ y, c, line: lineLike(c, g.below) }); }
      const runs = []; let run = null;
      for (const r of rows) { if (r.line) { if (!run) run = { from: r.y, to: r.y }; else run.to = r.y; } else if (run) { runs.push(run); run = null; } }
      if (run) runs.push(run);
      const thickness = runs[0] ? runs[0].to - runs[0].from + 1 : 0;
      const expectedTop = Y(ruler.bottom - 1), expectedBottom = Y(ruler.bottom);
      const placed = !!runs[0] && runs[0].from >= expectedTop - LINE_TOLERANCE_DEVICE && runs[0].to <= expectedBottom + LINE_TOLERANCE_DEVICE;
      // 「线下即轨道面」：小数缩放下 1 CSS px 的底线落在分数位置，抗锯齿在它下方留一行「底色 → 线色」的混色（真机 150%：
      // 正文区距底色 4、地图区 9）。这一行是线的一部分——并入线段（至多一行，混色比例 0.2–0.6），并入后下一行必须是纯轨道色。
      // 注入的「轨道顶边仍是标尺底色」在合成调色板里混色比例约 0.74，不会被并进去，照样判负。
      const mix = (c, from, to) => { const dx = to[0] - from[0], dy = to[1] - from[1], dz = to[2] - from[2]; const len = dx * dx + dy * dy + dz * dz;
        const t = len ? ((c[0] - from[0]) * dx + (c[1] - from[1]) * dy + (c[2] - from[2]) * dz) / len : 0; const k = Math.min(1, Math.max(0, t));
        return { t: k, dist: Math.max(Math.abs(c[0] - (from[0] + k * dx)), Math.abs(c[1] - (from[1] + k * dy)), Math.abs(c[2] - (from[2] + k * dz))) }; };
      const isTransition = c => { const m = mix(c, g.below, colors.border); return m.dist <= 12 && m.t >= 0.1 && m.t <= 0.6; }; // 黑色主题 150% 实测过渡比例约 0.19
      let lineTo = runs[0] ? runs[0].to : null;
      if (lineTo != null && runs.length === 1 && isTransition(px(img, x, lineTo + 1))) lineTo++;
      const first = lineTo != null ? px(img, x, lineTo + 1) : null;
      const belowOk = !g.checkBelow || (!!first && near(first, g.below, 3));
      results.push({ x, runs: runs.length, thickness, from: runs[0]?.from ?? null, to: lineTo, expected: [expectedTop, expectedBottom], placed, belowOk, clean: runs.length === 1 && thickness <= (d < 1.1 ? 1 : 2) && placed && belowOk });
    }
    const clean = results.filter(r => r.clean).length; const need = wide ? 3 : 2;
    metrics.line[name] = { clean, need, samples: results };
    if (clean < need) problems.push(`${name} 区底边线：仅 ${clean}/${results.length} 列干净（应恰一段、落在标尺底边内、线下首行即轨道面）${results.filter(r => !r.clean).map(r => `x=${r.x}:段数${r.runs}/厚${r.thickness}/${r.placed ? '在线内' : '偏位'}${r.belowOk ? '' : '/轨顶异色'}`).join(' ')}`);
  }

  // 5) 刻度：格号连续（每格 10 列），无空格
  const labels = s.labels;
  metrics.cells = s.cells; metrics.firstLabels = labels.slice(0, 4); metrics.transform = s.transform; metrics.marginLeft = s.marginLeft;
  if (s.cells === 0) problems.push('标尺未生成刻度');
  for (let i = 1; i < labels.length; i++) if (labels[i] - labels[i - 1] !== 10) { problems.push(`格号不连续：${labels[i - 1]} → ${labels[i]}`); break; }
  return { problems, metrics };
}


// ── 量具自检：用合成图核对像素判据本身（标尺行画对时零问题；双线、轨道上穿的色块、轨道上方异色都必须被判出）──
function crc32(buf) {
  let c, crc = 0xFFFFFFFF;
  for (let n = 0; n < buf.length; n++) { c = (crc ^ buf[n]) & 0xFF; for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; crc = (crc >>> 8) ^ c; }
  return (crc ^ 0xFFFFFFFF) >>> 0;
}
function encodePng(width, height, rgba) {
  const chunk = (type, data) => { const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const body = Buffer.concat([Buffer.from(type, 'latin1'), data]); const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(body)); return Buffer.concat([len, body, crc]); };
  const raw = Buffer.alloc((width * 3 + 1) * height);
  for (let y = 0; y < height; y++) { raw[y * (width * 3 + 1)] = 0; for (let x = 0; x < width; x++) { const s = (y * width + x) * 4, d = y * (width * 3 + 1) + 1 + x * 3; raw[d] = rgba[s]; raw[d + 1] = rgba[s + 1]; raw[d + 2] = rgba[s + 2]; } }
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4); ihdr[8] = 8; ihdr[9] = 2;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}
/** 按 CSS 像素画一幅「标尺行 + 轨道」合成图，再按设备像素比重采样（盒式滤波得到抗锯齿的半调行） */
function syntheticRow(scale, mutate = () => {}) {
  const B = [240, 240, 245], G = [235, 235, 240], L = [200, 200, 210], BG = [255, 255, 255];
  const paint = (x, y) => {
    if (y < 18) { if (x < 46) return x >= 45 ? L : G; return B; } // 标尺行：槽位块（右缘 1px 线）+ 底色
    if (y < 19) return L; // 底边线：标尺行的最后一个 CSS 像素（[18, 19)）
    return BG; // 线下：正文 / 滚动条 / 地图同为页面底色（滚动条槽不自带底色）
  };
  const colorAt = (x, y) => { const m = mutate(x, y); return m ?? paint(x, y); };
  const W = 200, H = 24, w = Math.round(W * scale), h = Math.round(H * scale);
  const rgba = Buffer.alloc(w * h * 4);
  for (let py = 0; py < h; py++) for (let px = 0; px < w; px++) {
    let r = 0, g = 0, b = 0, n = 0;
    for (let sy = 0; sy < 4; sy++) for (let sx = 0; sx < 4; sx++) { const c = colorAt((px + (sx + 0.5) / 4) / scale, (py + (sy + 0.5) / 4) / scale); r += c[0]; g += c[1]; b += c[2]; n++; }
    const i = (py * w + px) * 4; rgba[i] = Math.round(r / n); rgba[i + 1] = Math.round(g / n); rgba[i + 2] = Math.round(b / n); rgba[i + 3] = 255;
  }
  return { bytes: encodePng(w, h, rgba), width: w, height: h };
}
const SYNTHETIC_STATE = {
  ruler: { left: 0, top: 0, right: 200, bottom: 19, width: 200, height: 19 }, rulerDisplay: '', noRuler: false,
  col: { left: 0, top: 0, right: 200, bottom: 24, width: 200, height: 24 }, body: { left: 0, top: 19, width: 200, height: 5 }, view: { left: 0, top: 19, width: 170, height: 5 },
  rail: { left: 170, top: 19, width: 30, height: 5 }, track: { left: 170, top: 19, width: 12, height: 5 }, trackVisible: true, mapVisible: true,
  target: { connected: true, isCm: true }, cells: 3, labels: [0, 10, 20], gutterW: 46, transform: 'translateX(0px)', marginLeft: '0px',
};
const SYNTHETIC_COLORS = { rulerBg: [240, 240, 245], border: [200, 200, 210], bg: [255, 255, 255], chrome: [228, 230, 236], gutterBg: [235, 235, 240], rulerComputed: [240, 240, 245] };
/** 返回自检发现的问题清单（空即量具可信） */
function selfCheck() {
  const problems = [];
  const run = (scale, mutate) => { const png = syntheticRow(scale, mutate); const img = decodePng(png.bytes); return analyzeRulerRow({ img, clip: { x: 0, y: 0, width: 200, height: 24 }, scale: img.width / 200, s: SYNTHETIC_STATE, colors: SYNTHETIC_COLORS }).problems; };
  for (const scale of SCALES) { const p = run(scale); if (p.length) problems.push(`${scale}x 合成图判误报：${p.join('；')}`); }
  for (const scale of SCALES) {
    let p = run(scale, (x, y) => (y >= 20 && y < 21 ? SYNTHETIC_COLORS.border : null)); // 线下一行仍是线色，再下一行又一道线
    if (!p.some(v => v.includes('区底边线'))) problems.push(`${scale}x 未判出双线`);
    p = run(scale, (x, y) => (y < 19 && x >= 170 ? SYNTHETIC_COLORS.chrome : null)); // 轨面盖住标尺行并吞掉底线
    if (!(p.some(v => v.includes('区底边线')) || p.some(v => v.includes('偏离主题底色')))) problems.push(`${scale}x 未判出轨道上穿`);
    p = run(scale, (x, y) => (y < 1 && x >= 100 && x < 120 ? [250, 200, 200] : null));
    if (!p.some(v => v.includes('偏离主题底色'))) problems.push(`${scale}x 未判出孤立色块`);
    p = run(scale, (x, y) => (y >= 19 && y < 20 ? [250, 200, 200] : null)); // 线下一行不是页面底色（取远离底线混色的颜色，免得被当成加粗的底线）
    if (!p.some(v => v.includes('轨顶异色'))) problems.push(`${scale}x 未判出轨道顶边偏离页面底色`);
  }
  return problems;
}

/** 非等宽面：标尺行高为零，视口行贴列首，无残留底线 */
function analyzeNoRuler({ img, clip, scale, s, colors }) {
  const problems = [], metrics = {};
  const d = scale; const X = css => Math.min(img.width - 1, Math.max(0, round((css - clip.x) * d))); const Y = css => Math.min(img.height - 1, Math.max(0, round((css - clip.y) * d)));
  metrics.ruler = s.ruler; metrics.rulerDisplay = s.rulerDisplay; metrics.noRuler = s.noRuler; metrics.target = s.target; metrics.cells = s.cells;
  metrics.bodyTopMinusColTop = +(s.body.top - s.col.top).toFixed(2); metrics.railTopMinusBodyTop = s.railDisplay === 'none' ? null : +(s.rail.top - s.body.top).toFixed(2);
  if (!(s.ruler.height === 0 && s.rulerDisplay === 'none')) problems.push(`标尺行未收起（高 ${s.ruler.height}，display ${s.rulerDisplay}）`);
  if (Math.abs(s.body.top - s.col.top) > JUNCTION_TOLERANCE_CSS) problems.push(`视口行未贴列首：${(s.body.top - s.col.top).toFixed(2)}px`);
  if (s.noRuler !== true) problems.push('右轨未按「无标尺」计几何（缺 no-ruler）');
  if (s.target) problems.push('非等宽面仍绑着标尺目标');
  if (s.cells !== 0) problems.push('收起后刻度未清空');
  // 列首下方 15–24px（旧标尺底线会落在这里）不得有线状行
  const x = X(s.view.left + Math.min(200, s.view.width / 2)); let stray = 0;
  for (let y = Y(s.col.top + 15); y <= Y(s.col.top + 24); y++) { const c = px(img, x, y); if (channelDelta(c, colors.border) < channelDelta(c, colors.bg) && channelDelta(c, colors.border) < 24) stray++; }
  metrics.strayLineRows = stray;
  if (stray) problems.push(`列首下方残留 ${stray} 行底线`);
  return { problems, metrics };
}

let cdp;
try {
  cdp = await connectCDP((await waitTargets(60000)).webSocketDebuggerUrl);
  await cdp.send('Page.enable'); await cdp.send('Runtime.enable');
  await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: INIT_OBSERVERS });
  await reloadApp(cdp);
  await waitFor(cdp, `!!document.querySelector('.cm-content,.md-pm-surface .md-prose')`, 180000);
  if (!(await dismissOverlay(cdp))) throw new Error('welcome/overlay modal not dismissible (fail-closed)');
  await waitFor(cdp, `typeof window.__zieditTest?.getRulerTarget === 'function'`, 30000);
  await setNativeWindowSize(child.pid, WINDOW.width, WINDOW.height); await sleep(600);
  await cdp.evaluate(PROBE);
  out.display = await readDisplayEnvironment();
  // 量具自检先于实机采集：判据本身不可信时不浪费原生运行，直接判负
  out.selfCheck = selfCheck(); save();
  if (out.selfCheck.length) throw new Error(`量具自检失败：${out.selfCheck.join(' | ')}`);
  console.log('PASS 量具自检：合成标尺行在三档缩放下零误报，双线 / 色块 / 上穿 / 轨顶残色全部判出');

  const state = async () => cdp.evaluate('window.__rulerProbe.state()');
  const colors = async () => cdp.evaluate('window.__rulerProbe.colors()');
  const setScale = async scale => {
    if (scale === null) { await cdp.send('Emulation.clearDeviceMetricsOverride'); return; }
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: VIEWPORT.width, height: VIEWPORT.height, deviceScaleFactor: scale, mobile: false });
  };
  const setTheme = async theme => {
    await cdp.evaluate(`(() => { const b = window.__zieditTest; b.setSettings({ ...b.getSettings(), theme: ${JSON.stringify(theme)} }); b.applyPreferences(); return 1; })()`);
    await settle(cdp);
  };
  const setMap = async on => {
    const current = await cdp.evaluate('window.__zieditTest.getSettings().showMinimap !== false');
    if (current !== on) { await cdp.evaluate(`window.__zieditTest.runAction('view.minimap')`); await settle(cdp); }
  };
  const setRuler = async on => {
    const current = await cdp.evaluate('window.__zieditTest.getSettings().showRuler !== false');
    if (current !== on) { await cdp.evaluate(`window.__zieditTest.runAction('view.toggleRuler')`); await settle(cdp); }
  };

  // ── A. 基线与设置开关（paper / 100% / 地图开）──
  await setScale(1); await setTheme('paper'); await setMap(true); await setRuler(true); await settle(cdp);
  {
    const s0 = await state();
    const base = await fullShot(cdp, path.join(shotsDir, 'baseline-source.png'));
    await setRuler(false); const off = await state();
    const offShot = await fullShot(cdp, path.join(shotsDir, 'baseline-ruler-off.png'));
    await setRuler(true); const on = await state();
    check('设置开关：关闭标尺整行收起为 0 高、解除绑定；重新开启恢复并重新绑定', s0.ruler.height === 19 && off.ruler.height === 0 && off.rulerDisplay === 'none' && off.target === null && off.noRuler === true
      && Math.abs(off.body.top - off.col.top) <= 1 && on.ruler.height === 19 && on.target?.connected === true && on.noRuler === false,
      { before: { ruler: s0.ruler, body: s0.body, col: s0.col, target: !!s0.target }, off: { ruler: off.ruler, body: off.body, noRuler: off.noRuler, target: off.target }, after: { ruler: on.ruler, target: !!on.target }, shots: [base.file, offShot.file] });
    out.baseline = { state: s0, colors: await colors() };
  }

  // ── B. 源码面：六主题 × 三档缩放 × 地图开关 ──
  for (const theme of THEMES) {
    await setTheme(theme);
    for (const scale of SCALES) {
      await setScale(scale); await settle(cdp);
      for (const map of [true, false]) {
        await setMap(map); await settle(cdp);
        const label = `${theme}@${Math.round(scale * 100)}%:map=${map ? 'on' : 'off'}`;
        try {
          const s = await state(); const c = await colors();
          if (!s.theme.includes(`th-${theme}`)) throw new Error(`主题未切换：${s.theme}`);
          if (!s.cm || !s.target?.isCm) throw new Error('源码编辑面未就绪或标尺未绑定到编辑器滚动容器');
          const clip = { x: Math.floor(s.col.left), y: Math.floor(s.ruler.top) - 3, width: Math.ceil(s.col.width), height: Math.ceil(s.ruler.height) + 16 };
          const file = path.join(shotsDir, `${theme}-${Math.round(scale * 100)}-${map ? 'map-on' : 'map-off'}.png`);
          const { img, scale: actual } = await shot(cdp, clip, file);
          const full = scale === 1 && map ? await fullShot(cdp, path.join(shotsDir, `${theme}-100-full.png`)) : null;
          const { problems, metrics } = analyzeRulerRow({ img, clip, scale: actual, s, colors: c });
          // 仿真须生效：设备像素比与截图缩放都等于目标档
          if (Math.abs(s.dpr - scale) > 0.01) problems.push(`设备像素比 ${s.dpr} ≠ ${scale}（缩放仿真未生效）`);
          if (Math.abs(actual - scale) > 0.02) problems.push(`截图缩放 ${actual.toFixed(3)} ≠ ${scale}（仿真视口被裁切或未生效）`);
          out.combos.push({ label, state: s, colors: c, clip, image: { width: img.width, height: img.height, scale: actual }, metrics, shot: file, full: full?.file ?? null }); save();
          check(`源码面 ${label}：底色统一、单一底边线、轨道自下一行起算`, problems.length === 0, { problems, geometry: metrics.geometry, line: Object.fromEntries(Object.entries(metrics.line).map(([k, v]) => [k, { clean: v.clean, need: v.need, samples: v.samples.map(s => [s.x, s.runs, s.thickness, s.placed, s.belowOk]) }])), background: { mismatches: metrics.background.mismatches, aboveRail: metrics.background.aboveRailMismatches }, cells: s.cells, mapVisible: s.mapVisible, trackVisible: s.trackVisible, dpr: s.dpr, image: [img.width, img.height], shot: file });
        } catch (error) { check(`源码面 ${label}：底色统一、单一底边线、轨道自下一行起算`, false, { error: String(error?.message ?? error).slice(0, 300) }); }
      }
    }
  }
  await setScale(null); await setMap(true); await setTheme('paper'); await setScale(1); await settle(cdp);

  // ── C. 非等宽面：标尺行高为 0（paper / 100%）──
  const views = [
    { name: '渲染预览', open: async () => { openIn(docMd); await waitFor(cdp, tabActive(docMd), 30000); await sleep(500); await dismissOverlay(cdp); await waitFor(cdp, `!!document.querySelector('.cm-content')`, 60000); await switchMdMode(cdp, '渲染预览'); await waitFor(cdp, `!!document.querySelector('.md-pm-surface .md-prose')`, 60000); }, ready: s => s.prose === true && s.cm === false },
    { name: '表格', open: async () => { openIn(tableCsv); await waitFor(cdp, tabActive(tableCsv), 30000); await waitFor(cdp, `!!document.querySelector('.csv-header')`, 30000); }, ready: s => s.csv === true },
// 对比标签按路径判（标签标题是显示名，不以 compare:// 开头）；就绪以工具栏进入对比中段为准
    { name: '对比', open: async () => { await cdp.evaluate(`window.__zieditTest.openCompare(${JSON.stringify(wideTxt)}, ${JSON.stringify(docMd)})`); await waitFor(cdp, `(window.__zieditTest.store.active()?.path ?? '').startsWith('compare://') && !!document.querySelector('#toolbar .toolbar-context [data-action="tbcmp.swap"]')`, 30000); }, ready: s => (s.activePath ?? '').startsWith('compare://') && s.cm === false },
    { name: '空态', open: async () => { await cdp.evaluate(`(() => { const st = window.__zieditTest.store; while (st.tabs.length) st.close(st.activeIndex); return st.tabs.length; })()`); await sleep(600); }, ready: s => s.tabs === 0 },
  ];
  for (const v of views) {
    try {
      await v.open(); await settle(cdp); await parkPointer(cdp);
      const s = await state(); const c = await colors();
      if (!v.ready(s)) throw new Error(`视图未就绪：${JSON.stringify({ title: s.activeTitle, tabs: s.tabs, prose: s.prose, csv: s.csv, cm: s.cm })}`);
      if (s.cm && v.name !== '对比') throw new Error('当前显示的仍是源码编辑面');
      const clip = { x: Math.floor(s.col.left), y: Math.floor(s.col.top) - 2, width: Math.ceil(s.col.width), height: 60 };
      const file = path.join(shotsDir, `view-${v.name}.png`);
      const { img, scale } = await shot(cdp, clip, file);
      const full = await fullShot(cdp, path.join(shotsDir, `view-${v.name}-full.png`));
      const { problems, metrics } = analyzeNoRuler({ img, clip, scale, s, colors: c });
      check(`非等宽面「${v.name}」：标尺行高为 0，视口行贴列首`, problems.length === 0, { problems, rulerHeight: s.ruler.height, rulerDisplay: s.rulerDisplay, noRuler: s.noRuler, target: s.target, cells: s.cells, bodyTopMinusColTop: metrics.bodyTopMinusColTop, strayLineRows: metrics.strayLineRows, activeTitle: s.activeTitle, shot: file, full: full.file });
    } catch (error) { check(`非等宽面「${v.name}」：标尺行高为 0，视口行贴列首`, false, { error: String(error?.message ?? error).slice(0, 300) }); }
  }

  // ── D. 流式大文本：契约上有列标尺；提供者由流式视图的活动描述登记 ──
  try {
    openIn(bigLog);
    await waitFor(cdp, tabActive(bigLog), 30000);
    await waitFor(cdp, `!!document.querySelector('.tv-scroller,.cm-content')`, 180000);
    await settle(cdp); await settle(cdp); await parkPointer(cdp);
    const s = await state(); const c = await colors();
    const full = await fullShot(cdp, path.join(shotsDir, 'view-流式-full.png'));
    if (!s.streaming) throw new Error(`流式查看面未挂载（streaming=${s.streaming}，cm=${s.cm}）`);
    if (!s.target) {
      // 提供者已接线：取不到标尺目标就是回归，按失败计入判定（原先记成「不计入判定」，丢了也放行）
      check('流式大文本：标尺绑定到流式滚动容器', false, { wired: false, note: '流式视图的活动描述尚未提供列标尺目标：标尺行收起', rulerHeight: s.ruler.height, noRuler: s.noRuler, shot: full.file });
    } else {
      const clip = { x: Math.floor(s.col.left), y: Math.floor(s.ruler.top) - 3, width: Math.ceil(s.col.width), height: Math.ceil(s.ruler.height) + 16 };
      const file = path.join(shotsDir, 'view-流式-ruler.png');
      const { img, scale } = await shot(cdp, clip, file);
      const { problems, metrics } = analyzeRulerRow({ img, clip, scale, s, colors: c });
      if (!s.target.inStreaming) problems.push('标尺目标不是流式查看面的滚动容器');
      check('流式大文本：标尺绑定到流式滚动容器', problems.length === 0, { wired: true, problems, target: s.target, marginLeft: s.marginLeft, cells: s.cells, firstLabels: s.labels.slice(0, 4), shot: file, full: full.file });
    }
  } catch (error) { check('流式大文本：标尺绑定到流式滚动容器', false, { error: String(error?.message ?? error).slice(0, 300) }); }
  out.hostLoad = hostLoadSummary();
} catch (error) {
  fail('gate-ruler-rail', error);
} finally {
  try { cdp && await cdp.send('Emulation.clearDeviceMetricsOverride').catch(() => {}); } catch {}
  cdp?.close(); await killChild(child);
  out.finished = new Date().toISOString();
  const judged = out.checks.filter(c => c.pass !== null);
  out.summary = { total: out.checks.length, judged: judged.length, passed: judged.filter(c => c.pass).length, notWired: out.checks.filter(c => c.pass === null).length };
  out.verdict = out.errors.length === 0 && judged.length > 0 && judged.every(c => c.pass);
  save();
  console.log(JSON.stringify({ verdict: out.verdict, summary: out.summary, errors: out.errors, output: outFile, shots: shotsDir }));
  process.exitCode = out.verdict ? 0 : 1;
}
