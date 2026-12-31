// gate-md-window.mjs — 视口窗口的跨区操作门禁。
// 渲染预览只把视口附近的块放进页面，窗口外是等高占位。本门在真实 WebView2 上核对：
//   1) 窗口里的真实块数有上限（按像素余量换算），占位不进布局；
//   2) 大纲、页内锚点、Ctrl+End / Ctrl+Home、查找的目标在窗口外时先换窗再定位，落点偏差 ≤4px，连续步进不跳过命中；
//   3) 跳转后的第一笔滚轮 ≤300ms；
//   4) 向上滚动经过未呈现区域时可见内容不挪动（≤4px）；
//   5) 跨窗口选择复制与文档原文逐字一致，且与窗口关闭时复制出的是同样的文字（块间空白不计）；
//   6) 窗口开启 / 关闭在四主题下可见区逐像素一致，切换主题后位置不漂移；
//      含表格语料按所有者 2027-01-01 的决定放宽到 ≤1px 横向位移（抽样固定列宽 vs 自动布局的亚像素差）：8×8 块平均亮度比较 + 单元格矩形开关前后相差 ≤1px，放行项标 relaxed: true；
//   7) 大表格的二级窗口：行数有界、跳转与向上滚动同样准确。
// 用法: node tests/gates/gate-md-window.mjs [out.json]（仅 Windows；自建两份语料，落 RUN_DIR/corpus）
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  EXE, RUN_DIR, INIT_OBSERVERS, PM_VIEW_EXPR, connectCDP, reloadApp, waitTargets, waitFor, dismissOverlay, switchMdMode,
  killChild, sleep, pressKey, clickXY, setNativeWindowSize, measureAccessibilityTree, startInputWatchdog, hostLoadSummary,
  readDisplayEnvironment,
} from './gate-lib.mjs';
import { pixelToleranceProblems, blockLuminanceProblems, decodePng, diffRgba, pmFindLanded } from './gate-criteria.mjs';

const SURFACE = `window.__zieditTest?.getMarkdownSurface?.()`;
const THEMES = { paper: 'light', classic: 'light', graphite: 'dark', black: 'dark' };
/** 余量上限 2,000px：窗口内真实块的总高度不得超过「视口 + 上下余量 + 一块最大高度的余裕」。 */
const OVERSCAN_MAX_PX = 2000, LIVE_HEIGHT_SLACK_PX = 600;
/** 位置漂移上限。 */
const DRIFT_MAX_PX = 4;

const output = path.resolve(process.argv[2] ?? path.join(RUN_DIR, 'results', 'md-window.json'));
const shotsDir = output + '.shots';
fs.mkdirSync(path.dirname(output), { recursive: true });
fs.mkdirSync(shotsDir, { recursive: true });

// ── 语料（自造）：每个序号恰好一个顶层块，序号是 10 的倍数时是标题；每 50 节一个代码块、每 100 节一张小表 ──
const corpusDir = path.join(RUN_DIR, 'corpus');
fs.mkdirSync(corpusDir, { recursive: true });
const SECTIONS = 600, TABLE_ROWS = 900;
/** 要在真实内容上做逐像素比对的验收语料：带图片、表格、代码块与公式。 */
const PARITY_CORPORA = ['dense-500k', 'mixed-100k', 'single-table-400k', 'plain-400k'];
const headingsText = () => {
  const parts = ['# 窗口门禁语料', '', '[跳到中部](#heading-500)', ''];
  // 每 50 节一个代码块、每 100 节一张小表。序号 200–299 的一段留成纯段落与标题：「复制选区」有两种口径
  //（选区跨过窗口外的内容时取文档模型，其余取页面选区），在纯段落与标题上两者只差块间空白，
  //「窗口开关前后复制的是同样的文字」在这一段上比；含表格与代码块的一段另比（见下）。
  for (let i = 0; i < SECTIONS; i++) {
    parts.push(i % 10 === 0 ? `## Heading ${i}` : `Marker-${i} first paragraph with enough ordinary text to occupy a full line of the reading column.`, '');
    const plain = i >= 200 && i < 300;
    if (i % 50 === 9 && !plain) parts.push('```js', `const sample${i} = ${i}; // fenced block`, '```', '');
    if (i % 100 === 59 && !plain) parts.push('| Key | Value |', '| --- | --- |', `| k${i} | v${i} |`, '');
  }
  parts.push('## Last section', '', 'Marker-last final paragraph.', '');
  return parts.join('\n');
};
const tableText = () => ['# 表格窗口门禁语料', '', 'Intro paragraph before the table.', '', '| Index | Value |', '| --- | --- |',
  ...Array.from({ length: TABLE_ROWS }, (_, i) => `| row-${i} | value ${i} with some text |`), '', 'After the table.', ''].join('\n');
const fixtures = {
  headings: { file: path.join(corpusDir, 'window-headings.md'), text: headingsText() },
  table: { file: path.join(corpusDir, 'window-table.md'), text: tableText() },
};
for (const item of Object.values(fixtures)) fs.writeFileSync(item.file, item.text);

const sha = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const out = {
  schemaVersion: 1, started: new Date().toISOString(), verdict: false,
  scope: 'Viewport window of the rendered preview: bounded presented blocks, cross-window navigation / find / copy, pixel parity with the window off',
  exe: EXE, exeSha256: sha(fs.readFileSync(EXE)),
  fixtures: Object.fromEntries(Object.entries(fixtures).map(([key, item]) => [key, { file: item.file, sha256: sha(item.text) }])),
  checks: [],
};
const save = () => fs.writeFileSync(output, JSON.stringify(out, null, 2) + '\n');
const check = (name, pass, detail = null) => {
  out.checks.push({ name, pass: !!pass, detail }); save();
  console.log(`${pass ? 'PASS' : 'FAIL'} ${name}${pass ? '' : ' ' + JSON.stringify(detail).slice(0, 700)}`);
};

// ── 小工具 ────────────────────────────────────────────────────────────────────────────────────────────
const frames = cdp => cdp.evaluate('new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))');
const settle = async cdp => { await frames(cdp); await sleep(250); };
async function wheel(cdp, point, deltaY) {
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseWheel', ...point, deltaX: 0, deltaY });
}
/** 一笔滚轮从事件发出到滚动提交的耗时（ms）；没有发生滚动时 3 秒后回 null。 */
async function wheelLatency(cdp, point, deltaY) {
  await cdp.evaluate(`(() => { const sc = document.querySelector('.md-pm-scroll'); window.__wd = new Promise(resolve => {
    let at = 0;
    const done = value => { sc.removeEventListener('wheel', onWheel); sc.removeEventListener('scroll', onScroll); clearTimeout(timer); resolve(value); };
    const onScroll = () => done(Math.round((performance.now() - at) * 10) / 10);
    const onWheel = event => { at = event.timeStamp; sc.addEventListener('scroll', onScroll); };
    const timer = setTimeout(() => done(null), 3000);
    sc.addEventListener('wheel', onWheel, { capture: true }); }); return 1; })()`);
  await wheel(cdp, point, deltaY);
  return cdp.evaluate('window.__wd');
}
/**
 * 视口内的异步内容是否到位（只等当前视口，不等离屏的）：
 *  - 可视框内的公式 / 图表到了终态（ready / error）；
 *  - 上下 1200px 缓冲带内已经开始（loading）的也要等完——它们出图会改高度、挪动视口里的内容；
 *  - 还没开始（pending）的不等：被滚动容器裁掉的节点不会自己开始（相交观察器的根外边距管不到容器裁剪），
 *    由 primeRenders 显式触发，窗口开启 / 关闭两侧同一口径；
 *  - 视口邻域内「加载中」的图片要等它加载结束。
 * 返回明细：超时原样写进证据——没等到就报没等到，不拿一张加载中的截图去比像素。
 */
const HYDRATE_MARGIN_PX = 1200;
const VIEWPORT_HYDRATED_EXPR = `(() => {
  const sc = document.querySelector('.md-pm-scroll');
  if (!sc) return { ok: true, seenBusy: 0, nearLoading: 0, imagesBusy: 0 };
  const box = sc.getBoundingClientRect(), top = box.top - ${HYDRATE_MARGIN_PX}, bottom = box.bottom + ${HYDRATE_MARGIN_PX};
  const seen = el => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 && r.bottom > box.top && r.top < box.bottom; };
  const near = el => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 && r.bottom > top && r.top < bottom; };
  const terminal = el => el.dataset.renderState === 'ready' || el.dataset.renderState === 'error';
  const renders = [...sc.querySelectorAll('.md-render-preview')];
  const seenBusy = renders.filter(el => seen(el) && !terminal(el)).length;
  const nearLoading = renders.filter(el => !seen(el) && near(el) && el.dataset.renderState === 'loading').length;
  const imagesBusy = [...sc.querySelectorAll('[data-image-node]')].filter(el => near(el) && el.dataset.loading === 'true').length;
  return { ok: !seenBusy && !nearLoading && !imagesBusy, seenBusy, nearLoading, imagesBusy };
})()`;
/** 最多等多久：整篇呈现下上千条命中缓存的公式要经逐帧合并器回写（大文档约 50 条/秒），视口里的内容排在后面。 */
const HYDRATE_TIMEOUT_MS = 60000;
async function hydrated(cdp, { timeoutMs = HYDRATE_TIMEOUT_MS } = {}) {
  // 后台窗口被遮挡时 Chromium 可能节流 IntersectionObserver：先经 CDP 保持生命周期活跃并触发一次轻量合成探针以驱动视口相交计算
  await cdp.send('Page.setWebLifecycleState', { state: 'active' }).catch(() => {});
  await cdp.send('Page.captureScreenshot', { format: 'jpeg', quality: 1, clip: { x: 0, y: 0, width: 1, height: 1, scale: 1 } }).catch(() => {});
  // 显式发出视口邻域里还没开始的渲染请求：整篇呈现下被容器裁掉的节点不会自己开始，呈现状态会随滚动历史而异
  await cdp.evaluate(`${SURFACE}.primeRenders(${HYDRATE_MARGIN_PX})`).catch(() => 0);
  await frames(cdp);
  await sleep(90);
  const started = Date.now();
  let state = null, streak = 0;
  while (Date.now() - started < timeoutMs) {
    state = await cdp.evaluate(VIEWPORT_HYDRATED_EXPR).catch(() => state);
    streak = state?.ok ? streak + 1 : 0;
    if (streak >= 2) break;
    await sleep(200);
  }
  await settle(cdp);
  return { settled: streak >= 2, waitedMs: Date.now() - started, ...(state ?? {}) };
}
const scrollerPoint = cdp => cdp.evaluate(`(() => { const r = document.querySelector('.md-pm-scroll').getBoundingClientRect(); return { x: r.left + r.width * 0.4, y: r.top + r.height * 0.5 }; })()`);
/** 第 index 个标题此刻的位置：目标是否真实呈现、顶边相对滚动容器顶边的偏差。 */
const headingLanded = (cdp, index) => cdp.evaluate(`(() => {
  const surface = ${SURFACE}, node = surface.kernel.view.nodeDOM(surface.headings()[${index}].position), scroller = document.querySelector('.md-pm-scroll');
  const real = !!node && node.nodeType === 1 && !node.hidden && !node.classList.contains('md-window-ph');
  return { real, text: node?.textContent, deviation: real ? Math.round((node.getBoundingClientRect().top - scroller.getBoundingClientRect().top) * 10) / 10 : null,
    current: surface.currentHeadingIndex(), stats: surface.windowStats() };
})()`);
const themeExpr = key => `(() => { const r = document.documentElement; r.classList.remove('th-paper','th-warm','th-classic','th-graphite','th-black','th-pine'); r.classList.add('th-${key}'); r.setAttribute('data-tone','${THEMES[key]}'); return r.className; })()`;
async function capture(cdp, name) {
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 0, y: 0 });
  await frames(cdp); await sleep(150);
  lastCaptureColumns = await columnRects(cdp);
  // 只截内容区（clientWidth，不含滚动条）：窗口开启时文档总高度里含估算，滚动条滑块的位置 / 长度与整篇呈现不同，不属于可见内容
  const clip = await cdp.evaluate(`(() => { const el = document.querySelector('.md-pm-scroll'); const r = el.getBoundingClientRect(); return { x: r.left, y: r.top, width: el.clientWidth, height: r.height, scale: 1 }; })()`);
  const result = await cdp.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false, fromSurface: true, clip });
  const bytes = Buffer.from(result.data, 'base64');
  fs.writeFileSync(path.join(shotsDir, name + '.png'), bytes);
  return bytes;
}
/** 视口内第一张表格首行（真实行，不是占位）各单元格相对滚动容器左边缘的位置与宽度——含表格语料的亚像素容差判据要求它开关前后相差 ≤1px。 */
const columnRects = cdp => cdp.evaluate(`(() => { const sc = document.querySelector('.md-pm-scroll'); if (!sc) return null; const r = sc.getBoundingClientRect();
  for (const table of sc.querySelectorAll('table')) { const b = table.getBoundingClientRect(); if (b.bottom <= r.top || b.top >= r.bottom) continue;
    const row = [...(table.tBodies[0]?.rows ?? [])].find(tr => !tr.classList.contains('md-window-spacer') && tr.getBoundingClientRect().bottom > r.top);
    if (!row) continue; return [...row.cells].slice(0, 12).map(cell => { const c = cell.getBoundingClientRect(); return { left: Math.round((c.left - r.left) * 100) / 100, width: Math.round(c.width * 100) / 100 }; }); }
  return null; })()`).catch(() => null);
let lastCaptureColumns = null;
/** 两幅截图里的单元格矩形差（px，取左边缘与宽度的最大值）；任一侧没有表格则 null。 */
const columnDrift = (on, off) => (on && off && on.length && off.length)
  ? Math.max(...on.map((column, index) => index < off.length ? Math.max(Math.abs(column.left - off[index].left), Math.abs(column.width - off[index].width)) : Infinity)) : null;
/**
 * 窗口开 / 关两幅截图的判据。默认逐像素一致；含表格语料（subpixel）按所有者 2027-01-01 的决定允许 ≤1px 的横向位移：
 * 窗口模式用抽样固定列宽、整篇呈现用自动布局，列边缘相差亚像素（实测 0.6px），文字横向相位不同导致 LCD 彩色边缘不同，肉眼不可辨。
 * 此时改用 8×8 块平均亮度比较（见 gate-criteria.mjs blockLuminanceProblems 的对照数据），并要求单元格矩形开关前后相差 ≤1px。
 * 严格判据的数字照旧记在明细里（strict），放行时标 relaxed: true。
 */
const judgeParity = (onBytes, offBytes, { subpixel = false, onColumns = null, offColumns = null } = {}) => {
  const identical = onBytes.equals(offBytes);
  const base = { identical, changed: 0, maxChannelDelta: 0, bbox: null, problems: [], relaxed: false, blocks: null, columnDriftPx: columnDrift(onColumns, offColumns) };
  if (identical) return base;
  const diff = diffRgba(decodePng(onBytes), decodePng(offBytes));
  const problems = pixelToleranceProblems(diff);
  let blocks = null;
  if (problems.length && subpixel) {
    blocks = blockLuminanceProblems(decodePng(onBytes), decodePng(offBytes));
    if (blocks.problems.length === 0 && (base.columnDriftPx === null || base.columnDriftPx <= 1)) { problems.length = 0; base.relaxed = true; }
    else problems.push(...blocks.problems, ...(base.columnDriftPx !== null && base.columnDriftPx > 1 ? [`table columns moved ${base.columnDriftPx}px (> 1px)`] : []));
  }
  return { ...base, changed: diff.changed, maxChannelDelta: diff.maxChannelDelta, bbox: diff.bbox, problems, strictChanged: diff.changed, blocks };
};
/** 窗口状态：真实块数、占位数、真实块总高、占位是否都不进布局。 */
const windowState = cdp => cdp.evaluate(`(() => {
  const surface = ${SURFACE}, view = surface.kernel.view, scroller = document.querySelector('.md-pm-scroll');
  const children = [...view.dom.children];
  const live = children.filter(element => !element.classList.contains('md-window-ph'));
  const offWindow = children.filter(element => element.classList.contains('md-window-ph'));
  const spacers = offWindow.filter(element => element.classList.contains('md-window-spacer'));
  return { stats: surface.windowStats(), blocks: view.state.doc.childCount, domChildren: children.length, live: live.length, spacers: spacers.length,
    plainHidden: offWindow.filter(element => !element.classList.contains('md-window-spacer')).every(element => element.hidden && element.childElementCount === 0),
    liveHeight: Math.round(live.reduce((sum, element) => sum + element.getBoundingClientRect().height, 0)),
    viewport: scroller.clientHeight, scrollTop: Math.round(scroller.scrollTop), scrollHeight: scroller.scrollHeight };
})()`);
function windowProblems(state) {
  const reasons = [];
  if (!state.stats?.active) reasons.push('viewport window is not active');
  if (state.live !== state.stats.presented) reasons.push(`presented count ${state.stats.presented} != live DOM blocks ${state.live}`);
  if (state.live + state.spacers !== state.blocks - state.stats.placeholders + state.spacers) reasons.push(`placeholder bookkeeping mismatch: ${JSON.stringify(state)}`);
  if (state.domChildren !== state.blocks) reasons.push(`DOM children ${state.domChildren} != document blocks ${state.blocks}`);
  if (!state.plainHidden) reasons.push('some placeholders outside the merged spacers are in layout');
  if (state.live >= state.blocks) reasons.push('nothing was windowed');
  if (state.liveHeight > state.viewport + 2 * OVERSCAN_MAX_PX + LIVE_HEIGHT_SLACK_PX) reasons.push(`live blocks are ${state.liveHeight}px tall (viewport ${state.viewport}px + margins)`);
  return reasons;
}
/** 视口顶以下第一个真实呈现的块（selector 选块或表格行），记作跟踪对象；没有则 null。按几何取，不用命中测试：
 *  块与块之间有外边距，落在外边距上的点不属于任何块，命中测试会时有时无。
 *  记的是序号而不是元素：换窗时 ProseMirror 可能整段重建容器（前面的顶层块同一事务里换成了占位），元素会换成新的，位置不变。 */
const TRACK_BLOCK = selector => `(() => {
  const scroller = document.querySelector('.md-pm-scroll'), top = scroller.getBoundingClientRect().top;
  const live = element => element.isConnected && !element.hidden && !element.classList.contains('md-window-ph');
  const candidates = [...document.querySelectorAll(${JSON.stringify(selector)})];
  const index = candidates.findIndex(element => live(element) && element.getBoundingClientRect().bottom > top + 0.5);
  const block = index >= 0 ? candidates[index] : null;
  window.__upIndex = index;
  return { top: scroller.scrollTop, anchor: block ? Math.round(block.getBoundingClientRect().top * 10) / 10 : null, text: block?.textContent.slice(0, 40) ?? null };
})()`;
/** 一笔向上滚轮的量（px）。 */
const WHEEL_PX = 160;
/**
 * 向上滚一步：滚之前记下视口顶下方的块；滚之后它应恰好下移「这一笔滚轮滚过的距离」——可见内容不挪动，且仍是真实呈现。
 * 距离按滚轮量算，不按 scrollTop 的变化算：换窗会把窗口外块的估算高度换成实测，滚动位置跟着修正，
 * scrollTop 的变化量与滚轮量相差这个修正值，而眼前的内容不动。滚到文首时最多只能滚 scrollTop 那么多。
 */
async function upwardStep(cdp, point, selector = '.md-prose > *') {
  const before = await cdp.evaluate(TRACK_BLOCK(selector));
  await wheel(cdp, point, -WHEEL_PX);
  await sleep(150);
  const after = await cdp.evaluate(`(() => {
    const scroller = document.querySelector('.md-pm-scroll');
    const candidates = [...document.querySelectorAll(${JSON.stringify(selector)})];
    const block = candidates[window.__upIndex];
    const presented = !!block && block.isConnected && !block.hidden && !block.classList.contains('md-window-ph');
    return { top: scroller.scrollTop, anchor: presented ? Math.round(block.getBoundingClientRect().top * 10) / 10 : null, presented };
  })()`);
  const scrolled = Math.round((before.top - after.top) * 10) / 10;
  const moved = before.anchor !== null && after.anchor !== null ? Math.round((after.anchor - before.anchor) * 10) / 10 : null;
  const expected = Math.min(WHEEL_PX, before.top);
  return { scrolled, moved, drift: moved === null ? null : Math.round((moved - expected) * 10) / 10, presented: after.presented, text: before.text };
}
function upwardProblems(steps) {
  const reasons = [];
  const untracked = steps.filter(step => step.drift === null);
  if (untracked.length) reasons.push(`${untracked.length} of ${steps.length} steps had no visible block to track`);
  const moved = steps.filter(step => step.drift !== null && Math.abs(step.drift) > DRIFT_MAX_PX);
  if (moved.length) reasons.push(`visible content moved in ${moved.length} steps: ${moved.slice(0, 3).map(step => `${step.drift}px ("${step.text}")`).join('; ')}`);
  const withdrawn = steps.filter(step => !step.presented);
  if (withdrawn.length) reasons.push(`a visible block was un-presented in ${withdrawn.length} steps`);
  const scrolled = steps.filter(step => step.scrolled <= 0);
  if (scrolled.length > 1) reasons.push(`the scroller stopped moving upward after ${steps.length - scrolled.length} steps`);
  return reasons;
}
/**
 * 真实 Ctrl+C（keydown → 壳层动作 edit.copy → 阅读面给选区文本 → 写剪贴板），经测试桥把最后一步「写剪贴板」截进缓冲：
 * 走的是完整条真实路径，又不改使用者的系统剪贴板（WebView 配置目录不隔离系统剪贴板；Tauri 的 IPC 入口不可替换，页面侧截不到）。
 */
async function copySelection(cdp) {
  await cdp.evaluate('window.__zieditTest.clipboardWrites()');
  await pressKey(cdp, 'c', 'KeyC', 67, 2);
  await sleep(300);
  const writes = await cdp.evaluate('window.__zieditTest.clipboardWrites()');
  // 没写（或写了不止一次）时把复制链路各环节的状态一并记下：PM 选区、页面选区、二级窗口与「选区是否跨过窗口外内容」的判定
  lastCopyDiag = writes.length === 1 ? null : await cdp.evaluate(`(() => { const view = ${PM_VIEW_EXPR}; const surface = ${SURFACE};
    const selection = view?.state.selection; const dom = document.getSelection();
    return { writes: ${writes.length}, writeLengths: ${JSON.stringify(writes.map(w => w.length))}, pm: selection ? { from: selection.from, to: selection.to, empty: selection.empty } : null,
      domLength: dom?.toString().length ?? null, windowActive: !!surface?.window?.isActive,
      spansHidden: selection && surface?.window?.isActive ? surface.window.selectionSpansHidden(selection.from, selection.to) : null,
      copyTextLength: surface?.copySelectionText?.().length ?? null, mode: window.__zieditTest?.getMode?.() ?? null, hasFocus: document.hasFocus(), activeElement: document.activeElement?.className?.slice(0, 60) }; })()`)
    .catch(error => ({ evaluateError: String(error) }));
  return writes.length === 1 ? writes[0] : null;
}
/** 最近一次 Ctrl+C 没有恰好写一次剪贴板时的链路诊断（随失败明细落盘）。 */
let lastCopyDiag = null;
/** 当前选区在文档模型里的原文（与 Ctrl+C 同一口径：块间空一行）。 */
const SELECTION_TEXT = `(() => { const view = ${PM_VIEW_EXPR}; const selection = view.state.selection;
  return selection.empty ? null : view.state.doc.textBetween(selection.from, selection.to, '\\n\\n'); })()`;
const posOf = (cdp, needle) => cdp.evaluate(`(() => { const view = ${PM_VIEW_EXPR}; let found = -1;
  view.state.doc.descendants((node, pos) => { if (found >= 0) return false; if (node.isText) { const at = node.text.indexOf(${JSON.stringify(needle)}); if (at >= 0) found = pos + at; } return true; });
  return found; })()`);

// ── 辅助工具：以真实的 Windows UI 自动化客户端读无障碍树（uia-walk.ps1）────────────────────────────
const UIA_SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), 'uia-walk.ps1');
const NEEDLE_LAST = 'Marker-last final paragraph';
/** 「载入后面的内容」入口的名字随界面语言而异（中 / 英），两种都认。 */
const LOAD_AFTER = '载入后面|Load the following';
function uiaWalk(pid, { needle = '', invoke = '', textLimit = 800 } = {}) {
  return new Promise((resolve, reject) => {
    const args = ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', UIA_SCRIPT, '-AppPid', String(pid), '-TextLimit', String(textLimit)];
    if (needle) args.push('-Needle', needle);
    if (invoke) args.push('-Invoke', invoke);
    const child = spawn('powershell', args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('error', reject);
    child.on('exit', code => {
      try { resolve(JSON.parse(stdout.trim() || '{}')); }
      catch { reject(new Error(`uia-walk returned non-JSON (exit ${code}): ${stdout.slice(0, 200)} ${stderr.slice(0, 200)}`)); }
    });
  });
}
/**
 * 这一遍读到的最远位置：语料里顶层段落的序号（正文段落都以「Marker-N」开头），文末一段记作无穷。
 * 只认段落：标题「Heading N」与侧栏大纲里的条目同名，分不出来源，不算阅读位置。
 */
function reachedBlock(texts) {
  let reached = -1;
  for (const name of texts) {
    if (name.includes('Marker-last')) return Infinity;
    const match = /^Marker-(\d+)\b/.exec(name);
    if (match) reached = Math.max(reached, Number(match[1]));
  }
  return reached;
}
/** 无障碍树在客户端第一次查询之后才异步建立：反复读到节点数连续两次稳定（且不是空树）为止。 */
async function uiaSettled(pid, options = {}, attempts = 12) {
  let previous = null;
  const samples = [];
  for (let attempt = 0; attempt < attempts; attempt++) {
    const walk = await uiaWalk(pid, options);
    samples.push({ nodes: walk.nodes, windowHandle: walk.windowHandle, windowName: walk.windowName, windowControlType: walk.windowControlType, error: walk.error });
    if (walk.error) return { ...walk, samples };
    if (walk.nodes > 20 && previous && previous.nodes === walk.nodes) return { ...walk, samples };
    previous = walk;
    await sleep(500);
  }
  return { ...previous, samples };
}

/** 激活「载入后面的内容」入口，最多试几轮：窗口换块时入口随合并占位挪到别的元素上，遍历途中拿到的元素可能已经过期。 */
async function invokeLoadControl(pid, label) {
  let last = { invoked: false, invokeError: 'not attempted' };
  for (let attempt = 1; attempt <= 4; attempt++) {
    last = await uiaWalk(pid, { needle: NEEDLE_LAST, invoke: label });
    if (last.invoked && !last.invokeError) return { ...last, attempts: attempt };
    await sleep(400);
  }
  return { ...last, attempts: 4 };
}

// ── 各语料的检查 ───────────────────────────────────────────────────────────────────────────────────────
async function openFind(cdp, needle) {
  await pressKey(cdp, 'f', 'KeyF', 70, 2);
  await waitFor(cdp, `!!document.querySelector('.md-pm-surface .tv-bar-input')`, 15000);
  await cdp.evaluate(`(() => { const input = document.querySelector('.md-pm-surface .tv-bar-input');
    input.value = ${JSON.stringify(needle)}; input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true, cancelable: true })); return 1; })()`);
  await sleep(400);
}
const FIND_STATE = `({ landed: (${pmFindLanded.toString()})(), count: document.querySelector('.md-pm-surface .fb-count')?.textContent ?? '' })`;
const countIndex = text => { const match = /(\d+)\s*\/\s*(\d+)/.exec(text ?? ''); return match ? Number(match[1]) : null; };

/**
 * 生成主题 × 位置采样组合：
 * - orthogonal=false（基准语料 headings）：完整 4 主题 × 全部位置；
 * - orthogonal=true（重型语料）：主主题 paper 覆盖全部位置（首/中/尾），其余 3 套主题覆盖中部位置（6 组正交覆盖 4 主题 + 3 位置）。
 */
function buildParitySamples(positions, orthogonal = false) {
  const themeKeys = Object.keys(THEMES);
  if (!orthogonal) return themeKeys.flatMap(theme => positions.map(position => ({ theme, position })));
  const midPosition = positions[Math.floor(positions.length / 2)];
  return [
    ...positions.map(position => ({ theme: themeKeys[0], position })),
    ...themeKeys.slice(1).map(theme => ({ theme, position: midPosition })),
  ];
}

/**
 * 四主题 × 采样位置：窗口开启 / 关闭的可见区逐像素一致；切换主题后位置不漂移。
 * 外层统一完成窗口开启态采集、再切换一次整篇呈现采集（每份语料只开关切换 1 次，杜绝内层循环反复拆建数万 DOM 节点）。
 */
async function parityAcrossThemes(cdp, positions, moveTo, prefix = '', { orthogonal = false, subpixel = false } = {}) {
  const samples = buildParitySamples(positions, orthogonal);
  let themeDrift = null;
  // 先在窗口开启态验证切换四套主题阅读位置不漂移
  await moveTo(cdp, positions[Math.floor(positions.length / 2)]); await hydrated(cdp);
  for (const [theme] of Object.entries(THEMES)) {
    const beforeTheme = await cdp.evaluate(`(() => { const scroller = document.querySelector('.md-pm-scroll');
      return Math.round(document.elementFromPoint(scroller.getBoundingClientRect().left + 200, scroller.getBoundingClientRect().top + 60)?.getBoundingClientRect().top * 10) / 10; })()`);
    await cdp.evaluate(`(${themeExpr(theme)})`);
    await frames(cdp); await sleep(160);
    const afterTheme = await cdp.evaluate(`(() => { const scroller = document.querySelector('.md-pm-scroll');
      return Math.round(document.elementFromPoint(scroller.getBoundingClientRect().left + 200, scroller.getBoundingClientRect().top + 60)?.getBoundingClientRect().top * 10) / 10; })()`);
    if (beforeTheme != null && afterTheme != null && (themeDrift === null || Math.abs(afterTheme - beforeTheme) > Math.abs(themeDrift))) {
      themeDrift = Math.round((afterTheme - beforeTheme) * 10) / 10;
    }
  }
  // 1) 窗口开启态：一次采齐所有样本截图
  const onShots = new Map();
  let currentTheme = null;
  for (const { theme, position } of samples) {
    if (theme !== currentTheme) { await cdp.evaluate(`(${themeExpr(theme)})`); await frames(cdp); currentTheme = theme; }
    await moveTo(cdp, position); await hydrated(cdp);
    const onTop = await cdp.evaluate(`document.querySelector('.md-pm-scroll').scrollTop`);
    const onBytes = await capture(cdp, `${prefix}${theme}-${position}-on`);
    onShots.set(`${theme}:${position}`, { onTop, onBytes, onColumns: lastCaptureColumns });
  }
  // 2) 切换一次窗口关闭（整篇呈现）：采齐所有样本截图
  await cdp.evaluate(`${SURFACE}.setWindowEnabled(false)`); await frames(cdp); await sleep(250);
  const parity = [];
  currentTheme = null;
  for (const { theme, position } of samples) {
    if (theme !== currentTheme) { await cdp.evaluate(`(${themeExpr(theme)})`); await frames(cdp); currentTheme = theme; }
    await moveTo(cdp, position); await hydrated(cdp);
    const offTop = await cdp.evaluate(`document.querySelector('.md-pm-scroll').scrollTop`);
    const offBytes = await capture(cdp, `${prefix}${theme}-${position}-off`);
    const { onTop, onBytes, onColumns } = onShots.get(`${theme}:${position}`);
    const judged = judgeParity(onBytes, offBytes, { subpixel, onColumns, offColumns: lastCaptureColumns });
    parity.push({ theme, position, ...judged, scrollTop: { on: onTop, off: offTop }, sha: sha(onBytes).slice(0, 12) });
  }
  // 3) 恢复窗口开启态
  await cdp.evaluate(`${SURFACE}.setWindowEnabled(true)`); await frames(cdp); await sleep(250);
  return { parity, themeDrift };
}

/** 静态语料按 scrollTop 比对前让全文各段实测高度落表（步长含窗口余量，排除无 src 图片避免超时空等）。 */
async function measureWholeDocument(cdp) {
  await cdp.evaluate(`(() => { const view = ${PM_VIEW_EXPR}; const selection = view.state.selection.constructor; view.dispatch(view.state.tr.setSelection(selection.create(view.state.doc, 1))); return 1; })()`);
  await cdp.evaluate(`(async () => { const sc = document.querySelector('.md-pm-scroll');
    const pending = () => sc.querySelector('.md-render-preview[data-render-state="loading"]') || [...sc.querySelectorAll('img')].some(image => !!image.getAttribute('src') && !image.complete);
    const step = Math.max(400, Math.round(sc.clientHeight * 1.4));
    for (let top = 0; top <= sc.scrollHeight; top += step) {
      sc.scrollTop = top; const until = performance.now() + 400;
      do { await new Promise(r => requestAnimationFrame(r)); } while (pending() && performance.now() < until);
    }
    return 1; })()`);
  await hydrated(cdp);
}

/** 视口顶或其下的第一块：序号（顶层块下标）与它的顶边在屏幕上的位置——按内容对位时的锚。 */
const ANCHOR = `(() => { const sc = document.querySelector('.md-pm-scroll'), top = sc.getBoundingClientRect().top;
  const children = [...sc.querySelectorAll('.md-prose > *')];
  const index = children.findIndex(el => el.isConnected && !el.hidden && !el.classList.contains('md-window-ph') && el.getBoundingClientRect().bottom > top + 0.5);
  return index < 0 ? null : { index, top: children[index].getBoundingClientRect().top }; })()`;

/** 第 index 块此刻的顶边相对 targetTop 的残差（px）；块不在页面里为 null。 */
const RESIDUAL = (index, targetTop) => `(() => { const el = document.querySelectorAll('.md-pm-scroll .md-prose > *')[${index}];
  return el && el.isConnected && !el.hidden && !el.classList.contains('md-window-ph') ? el.getBoundingClientRect().top - (${targetTop}) : null; })()`;

/** 按滚动对位后允许的最大残差（px）：脚本写的滚动位置被浏览器量化到物理像素（125% 缩放下是 0.8px），滚动只能对到栅格上。 */
const GRID_ALIGN_TOLERANCE_PX = 0.5;
/**
 * 精确对位后允许的最大残差（px）：一个引擎最小单位（不设低于 1/64px 物理极限的阈值）。
 * 远严于 4px 的上限，也远严于原先的 0.5px——125% 缩放下 0.2px 的残差就足以让整行文字的取整翻转。
 */
const CONTENT_ALIGN_TOLERANCE_PX = 1 / 64;

/**
 * 窗口开启时把第 index 块的顶边精确对到 targetTop：
 * ① 按滚动对位——脚本写的滚动位置被浏览器量化到物理像素（125% 缩放下是 0.8px），只能消掉栅格上的部分；
 *    滚动位置取「整篇态参照 + 4j」：0.8 与 1/64 两套栅格的最小公倍数是 4px，相位一致，下面的微调才可能恰好归零；
 * ② 余下的亚像素残差由上方合并占位按引擎最小单位补齐：窗口外各块的高度是估的，布局表前缀与整篇呈现的真实位置
 *    差出的零头，滚动补不了（此前 mixed-100k 上稳定复现的 0.2–0.5px 残差即此）。
 * 返回栅格残差、微调量与最终残差。
 */
async function alignWindowed(cdp, index, targetTop, referenceScrollTop) {
  return cdp.evaluate(`(async () => { const surface = ${SURFACE}, sc = document.querySelector('.md-pm-scroll');
    const tick = () => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
    const block = () => { const el = sc.querySelectorAll('.md-prose > *')[${index}]; return el && el.isConnected && !el.hidden && !el.classList.contains('md-window-ph') ? el : null; };
    sc.scrollTop = Math.max(0, surface.window.blockTop(${index}) - 40); await tick();
    let grid = null;
    for (let pass = 0; pass < 8; pass++) { const el = block(); if (!el) { await tick(); continue; }
      grid = el.getBoundingClientRect().top - (${targetTop}); if (Math.abs(grid) < 0.02) break; sc.scrollTop += grid; await tick(); }
    // 相位对齐到「参照 + 4j」：偏移不超过 ±2px，随后的微调把残差收到 0
    sc.scrollTop = ${referenceScrollTop} + 4 * Math.round((sc.scrollTop - ${referenceScrollTop}) / 4); await tick();
    const el = block();
    if (!el) return { landed: false, grid };
    const shift = -(el.getBoundingClientRect().top - (${targetTop}));
    const nudged = Math.abs(shift) >= 0.005 ? surface.window.shiftTopSpacer(shift) : false;
    await tick();
    return { landed: true, grid, shift, nudged, scrollTop: sc.scrollTop, residual: el.getBoundingClientRect().top - (${targetTop}) }; })()`);
}

/**
 * 验收语料上的逐像素比对：
 * - 静态语料（plain、single-table）：实测全文后按同一 scrollTop 正交抽样比对，并要求开关前后可滚动总高度差 ≤1px。
 * - 含大量离屏惰性公式/图片的异步语料（dense、mixed）：整篇呈现下逐样本触发视口邻域渲染、等可视框到位，采齐锚点与截图，
 *   再切回窗口开启态把同一块精确对到同一屏幕坐标（栅格滚动 + 合并占位微调，残差 ≤1/64px）后比对可见区像素（含抗锯齿容差）。
 *   两侧必须等到位且呈现状态一致：谁没等到就报谁（视口内容未到位），不拿加载中的截图去比像素。
 */
async function runParityCorpus(cdp, name, { content = false } = {}) {
  if (!content) {
    await measureWholeDocument(cdp);
    await cdp.evaluate(`${SURFACE}.setWindowEnabled(false)`); await frames(cdp); await sleep(250);
    const off = await cdp.evaluate(`(() => { const sc = document.querySelector('.md-pm-scroll'); return sc.scrollHeight - sc.clientHeight; })()`);
    const positions = [0.03, 0.5, 0.97].map(fraction => Math.round(fraction * off));
    await cdp.evaluate(`${SURFACE}.setWindowEnabled(true)`); await frames(cdp); await sleep(250);
    const on = await cdp.evaluate(`(() => { const sc = document.querySelector('.md-pm-scroll'); return sc.scrollHeight - sc.clientHeight; })()`);
    const result = await parityAcrossThemes(cdp, positions,
      (cdp, top) => cdp.evaluate(`(() => { const sc = document.querySelector('.md-pm-scroll'); sc.scrollTop = ${top}; return 1; })()`), `${name}-`, { orthogonal: true, subpixel: name !== 'plain-400k' });
    out[`parity:${name}`] = { mode: 'scrollTop', scrollable: { on, off }, parity: result.parity };
    check(`${name}：正交主题 × 滚动位置，窗口开启与关闭的可见区逐像素一致，滚动条总长相等`, result.parity.every(item => item.identical || item.problems.length === 0) && Math.abs(on - off) <= 1,
      { scrollable: { on, off }, differing: result.parity.filter(item => !item.identical && item.problems.length > 0).map(item => ({ theme: item.theme, position: item.position, changed: item.changed, max: item.maxChannelDelta, scrollTop: item.scrollTop, problems: item.problems })) });
    return;
  }
  await cdp.evaluate(`${SURFACE}.setWindowEnabled(false)`); await frames(cdp); await sleep(250);
  const off = await cdp.evaluate(`(() => { const sc = document.querySelector('.md-pm-scroll'); return sc.scrollHeight - sc.clientHeight; })()`);
  const positions = [0.03, 0.5, 0.97].map(fraction => Math.round(fraction * off));
  const samples = buildParitySamples(positions, true);
  // 1) 整篇呈现：先采参照——它的版面随邻域内容出图而变，不能等到窗口态之后。每个样本显式触发邻域渲染、
  //    等可视框到位、记锚与滚动位置并截图（单次关闭窗口）
  const reference = [];
  let currentTheme = null;
  for (const { theme, position } of samples) {
    if (theme !== currentTheme) { await cdp.evaluate(`(${themeExpr(theme)})`); await settle(cdp); currentTheme = theme; }
    await cdp.evaluate(`(() => { document.querySelector('.md-pm-scroll').scrollTop = ${position}; return 1; })()`);
    await frames(cdp);
    const hydration = await hydrated(cdp);
    const anchor = await cdp.evaluate(ANCHOR);
    const scrollTop = await cdp.evaluate(`document.querySelector('.md-pm-scroll').scrollTop`);
    const bytes = await capture(cdp, `${name}-${theme}-${position}-off`);
    reference.push({ theme, position, anchor, bytes, columns: lastCaptureColumns, scrollTop, hydration });
  }
  // 2) 窗口开启：把同一块精确对到同一屏幕坐标；对位 → 等到位 → 复核，连续两轮稳定才截图比对（单次开启窗口）
  await cdp.evaluate(`${SURFACE}.setWindowEnabled(true)`); await frames(cdp); await sleep(250);
  const parity = [];
  currentTheme = null;
  for (const item of reference) {
    if (item.theme !== currentTheme) { await cdp.evaluate(`(${themeExpr(item.theme)})`); await settle(cdp); currentTheme = item.theme; }
    const rounds = [];
    let first = null, stable = 0, last = null;
    for (let round = 0; round < 4 && stable < 2; round++) {
      const aligned = await alignWindowed(cdp, item.anchor.index, item.anchor.top, item.scrollTop);
      first ??= aligned;
      const hydration = await hydrated(cdp);
      const residual = await cdp.evaluate(RESIDUAL(item.anchor.index, item.anchor.top));
      last = { grid: aligned.grid, shift: aligned.shift, nudged: aligned.nudged, waitedMs: hydration.waitedMs, settled: hydration.settled, residual };
      rounds.push(last);
      stable = Number.isFinite(residual) && Math.abs(residual) < 0.005 && hydration.settled ? stable + 1 : 0;
    }
    const onBytes = await capture(cdp, `${name}-${item.theme}-${item.position}-on`);
    const judged = judgeParity(onBytes, item.bytes, { subpixel: name !== 'plain-400k', onColumns: lastCaptureColumns, offColumns: item.columns });
    const { problems } = judged;
    const anchorDrift = last.residual === null ? null : Math.round(last.residual * 10000) / 10000;
    if (!first.landed) problems.push('目标块没有真实呈现');
    if (anchorDrift === null || Math.abs(anchorDrift) > CONTENT_ALIGN_TOLERANCE_PX) problems.push(`anchor moved ${anchorDrift}px (> ${CONTENT_ALIGN_TOLERANCE_PX}px)`);
    // 栅格残差量在相位对位之前：那一步按滚动对位，只能对到物理像素栅格上；相位对齐带来的 ±2px 由随后的微调收掉。
    // 取内容已到位的末轮：首轮才滚到目标区域，视口邻域的惰性内容还在出图，对位途中版面整体位移（实测百余像素），
    // 那一轮量到的是加载中的版面而不是滚动落点——125% 缩放下会以整格之差（0.8px）误报
    if (last.grid === null || Math.abs(last.grid) > GRID_ALIGN_TOLERANCE_PX) problems.push(`grid residual ${last.grid}px (> ${GRID_ALIGN_TOLERANCE_PX}px)`);
    // 哪一侧没等到视口内容到位，就报哪一侧——不拿加载中的截图去比像素
    const unsettled = [['整篇呈现', item.hydration], ...rounds.map((round, index) => [`窗口开启第 ${index + 1} 轮`, round])]
      .filter(([, step]) => step && step.settled === false)
      .map(([side, step]) => ({ side, waitedMs: step.waitedMs, seenBusy: step.seenBusy, nearLoading: step.nearLoading, imagesBusy: step.imagesBusy }));
    if (unsettled.length) problems.push(`视口内容未到位：${JSON.stringify(unsettled)}`);
    parity.push({ theme: item.theme, position: item.position, anchor: item.anchor.index, ...judged, problems,
      gridResidual: last.grid, firstRoundGridResidual: first.grid, spacerShiftPx: first.shift, anchorDrift, rounds: rounds.length,
      scrollTop: { on: first.scrollTop, off: item.scrollTop },
      hydration: { off: { waitedMs: item.hydration.waitedMs, settled: item.hydration.settled }, on: rounds.map(round => ({ waitedMs: round.waitedMs, settled: round.settled })) } });
  }
  out[`parity:${name}`] = { mode: 'content', scrollableOff: off, parity };
  check(`${name}：正交主题 × 位置，同一内容在窗口开启与关闭时逐像素一致（按内容精确对位）`, parity.every(item => item.problems.length === 0),
    { differing: parity.filter(item => item.problems.length > 0).map(item => ({ theme: item.theme, position: item.position, anchor: item.anchor, changed: item.changed, max: item.maxChannelDelta,
      gridResidual: item.gridResidual, anchorDrift: item.anchorDrift, rounds: item.rounds, problems: item.problems })) });
}

async function runHeadings(cdp, pid) {
  const point = await scrollerPoint(cdp);
  const headings = await cdp.evaluate(`${SURFACE}.headings().length`);
  const state = await windowState(cdp);
  out.headings = { count: headings, state };
  check('窗口里的真实块数有上限，窗口外是不进布局的占位', windowProblems(state).length === 0, { problems: windowProblems(state), state });

  // 大纲：真实点击侧栏倒数第三项（目标在窗口外）
  await cdp.evaluate(`(() => { document.querySelector('.md-pm-scroll').scrollTop = 0; return 1; })()`);
  await settle(cdp);
  const opened = await cdp.evaluate(`(() => { const tab = [...document.querySelectorAll('.sidebar-tab')].find(el => /大纲|Outline/.test(el.textContent)); if (!tab) return false; tab.click(); return true; })()`);
  await waitFor(cdp, `document.querySelectorAll('#sidebar .sym-item').length > 1`, 15000);
  const items = await cdp.evaluate(`document.querySelectorAll('#sidebar .sym-item').length`);
  const target = items - 2;
  const clicked = await cdp.evaluate(`document.querySelectorAll('#sidebar .sym-item')[${target}].textContent`);
  await cdp.evaluate(`document.querySelectorAll('#sidebar .sym-item')[${target}].click()`);
  await settle(cdp);
  const landed = await headingLanded(cdp, target);
  // 侧栏大纲按它自己的规则截取条目（这里只渲染前 40 项）：条目序号与标题序号一一对应即可
  check('大纲跳到文末附近的标题：目标真实呈现、落点偏差 ≤4px、当前标题同步', opened && items > 10 && items <= headings && landed.real
    && (landed.text ?? '').trim() === (clicked ?? '').trim() && Math.abs(landed.deviation) <= DRIFT_MAX_PX && landed.current === target, { opened, items, headings, target, clicked, landed });
  const firstAfterJump = await wheelLatency(cdp, point, 160);
  check('跳转后的第一笔滚轮 ≤300ms', firstAfterJump !== null && firstAfterJump <= 300, { firstAfterJump });

  // 页内锚点：真实点击文首的链接，目标是文档中部的标题（文末的标题受「页面到底」限制，滚不到视口顶，不能拿来量落点）
  await cdp.evaluate(`(() => { document.querySelector('.md-pm-scroll').scrollTop = 0; return 1; })()`);
  await settle(cdp);
  const link = await cdp.evaluate(`(() => { const anchor = document.querySelector('.md-pm-scroll a[data-md-link]'); if (!anchor) return null; const r = anchor.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2, text: anchor.textContent }; })()`);
  if (link) await clickXY(cdp, link.x, link.y);
  await settle(cdp);
  const anchorTarget = await cdp.evaluate(`${SURFACE}.headings().findIndex(heading => heading.text === 'Heading 500')`);
  const anchorLanded = await headingLanded(cdp, anchorTarget);
  check('页内锚点跳到文档中部的标题：目标真实呈现、落点偏差 ≤4px、当前标题同步', !!link && anchorTarget > 0 && anchorLanded.real
    && /Heading 500/.test(anchorLanded.text ?? '') && Math.abs(anchorLanded.deviation) <= DRIFT_MAX_PX && anchorLanded.current === anchorTarget, { link, anchorTarget, anchorLanded });

  // Ctrl+End / Ctrl+Home：真实按键，落点是滚动容器的两端
  await clickXY(cdp, point.x, point.y);
  await settle(cdp);
  await pressKey(cdp, 'End', 'End', 35, 2);
  await settle(cdp);
  const end = await cdp.evaluate(`(() => { const sc = document.querySelector('.md-pm-scroll'); return { top: sc.scrollTop, max: sc.scrollHeight - sc.clientHeight }; })()`);
  const atEnd = await windowState(cdp);
  await pressKey(cdp, 'Home', 'Home', 36, 2);
  await settle(cdp);
  const home = await cdp.evaluate(`document.querySelector('.md-pm-scroll').scrollTop`);
  check('Ctrl+End 落在文末、Ctrl+Home 落在文首（偏差 ≤4px）', Math.abs(end.top - end.max) <= DRIFT_MAX_PX && home <= DRIFT_MAX_PX, { end, home });
  check('在文末时窗口仍然有界', windowProblems(atEnd).length === 0, { problems: windowProblems(atEnd), state: atEnd });

  // 查找：唯一命中在窗口外
  await cdp.evaluate(`(() => { document.querySelector('.md-pm-scroll').scrollTop = 0; return 1; })()`);
  await settle(cdp);
  await openFind(cdp, 'Marker-last');
  const unique = await cdp.evaluate(`(${pmFindLanded.toString()})()`);
  const context = await cdp.evaluate(`(() => { const node = ${PM_VIEW_EXPR}.nodeDOM(${PM_VIEW_EXPR}.state.selection.from); const block = (node?.nodeType === 3 ? node.parentElement : node)?.closest('.md-prose > *');
    const real = element => !!element && !element.hidden && !element.classList.contains('md-window-ph');
    return { hit: real(block), before: real(block?.previousElementSibling), after: real(block?.nextElementSibling) }; })()`);
  check('查找命中在窗口外：命中处可见、选中文本等于命中、前后文真实呈现', unique?.hitInView === true && unique.selected === 'Marker-last' && context.hit && (context.before || context.after),
    { unique, context });
  await pressKey(cdp, 'Escape', 'Escape', 27);
  await settle(cdp);
  await openFind(cdp, 'Marker-');
  const first = await cdp.evaluate(FIND_STATE);
  const steps = [];
  for (let i = 0; i < 40; i++) {
    await pressKey(cdp, 'Enter', 'Enter', 13);
    await sleep(90);
    steps.push(await cdp.evaluate(FIND_STATE));
  }
  const firstIndex = countIndex(first.count);
  const skipped = steps.filter((step, i) => countIndex(step.count) !== firstIndex + i + 1);
  const notVisible = steps.filter(step => step.landed?.hitInView !== true || step.landed?.selected !== 'Marker-');
  check('查找连续步进 40 次：每次都落在下一条命中上、命中可见，不跳过', first.landed?.hitInView === true && skipped.length === 0 && notVisible.length === 0,
    { first, skipped: skipped.slice(0, 3).map(step => step.count), notVisible: notVisible.slice(0, 3) });
  await pressKey(cdp, 'Escape', 'Escape', 27);
  await settle(cdp);

  // 跨窗口鼠标选择：真实点击 + 滚动 + Shift+点击，两端隔着占位
  await cdp.evaluate(`(() => { document.querySelector('.md-pm-scroll').scrollTop = 0; return 1; })()`);
  await settle(cdp);
  // 起点取文首屏内最后一个完整落在滚动视口里的 Marker 段落（不写死序号：块高度随排版演进，写死的段落可能被挤到首屏之外，
  // 点击落到状态栏上，随后的 Shift+点击就只是从上一次的光标处延伸——量的不再是这里要量的跨窗口选择）。
  const start = await cdp.evaluate(`(() => { const view = ${PM_VIEW_EXPR}; const box = document.querySelector('.md-pm-scroll').getBoundingClientRect();
    let node = null; [...view.dom.querySelectorAll('.md-prose > p')].forEach(p => { if (!p.textContent.startsWith('Marker-')) return;
      const b = p.getBoundingClientRect(); if (b.top >= box.top + 4 && b.bottom <= box.bottom - 4) node = p; });
    const range = document.createRange(); range.setStart(node.firstChild, 0); const r = range.getBoundingClientRect(); return { x: r.left + 1, y: r.top + r.height / 2, marker: node.textContent.slice(0, 10) }; })()`);
  await clickXY(cdp, start.x, start.y);
  await settle(cdp);
  await cdp.evaluate(`(() => { document.querySelector('.md-pm-scroll').scrollTop += 2600; return 1; })()`);
  await settle(cdp);
  // 探针从视口正中起按 4px 上下交替扫，取第一个落在段落里的点：正中那一点可能恰好落在两段之间的外边距缝里（命中编辑器根元素），
  // 这只取决于上方块的高度凑巧，与被测的跨窗口选择无关
  const far = await cdp.evaluate(`(() => { const box = document.querySelector('.md-pm-scroll').getBoundingClientRect(); const x = box.left + box.width * 0.3;
    let paragraph = null; for (let step = 0; step <= 20 && !paragraph; step++) { const dy = (step % 2 ? -1 : 1) * Math.ceil(step / 2) * 4; const y = box.top + box.height * 0.5 + dy;
      if (y < box.top + 4 || y > box.bottom - 4) continue; paragraph = document.elementFromPoint(x, y)?.closest('p'); }
    if (!paragraph) return null; const r = paragraph.getBoundingClientRect(); return { x: r.left + r.width * 0.6, y: r.top + r.height / 2, text: paragraph.textContent.slice(0, 40) }; })()`);
  if (far) {
    await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: far.x, y: far.y, button: 'left', clickCount: 1, modifiers: 8 });
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: far.x, y: far.y, button: 'left', clickCount: 1, modifiers: 8 });
  }
  await settle(cdp);
  const span = await cdp.evaluate(`(() => { const view = ${PM_VIEW_EXPR}; const selection = view.state.selection; if (selection.empty) return null;
    const children = [...view.dom.children]; let first = -1, last = -1, at = 0;
    view.state.doc.forEach((child, _offset, index) => { if (first < 0 && selection.from < at + child.nodeSize) first = index; if (selection.to > at) last = index; at += child.nodeSize; });
    let placeholders = 0; for (let i = first; i <= last; i++) if (children[i].classList.contains('md-window-ph') && !children[i].classList.contains('md-window-spacer')) placeholders++;
    const off = element => !element || element.hidden || element.classList.contains('md-window-ph');
    return { from: selection.from, to: selection.to, first, last, placeholders, endsKept: !off(children[first]) && !off(children[last]) }; })()`);
  const copied = await copySelection(cdp);
  const expected = span ? await cdp.evaluate(SELECTION_TEXT) : null;
  check('跨窗口鼠标选择：选区两端的块留在页面里，中间隔着占位', !!span && span.placeholders > 0 && span.endsKept, { start, far, span });
  check('跨窗口选择复制的文本与文档原文逐字一致（Ctrl+C）', copied !== null && copied === expected, { copiedLength: copied?.length, expectedLength: expected?.length, same: copied === expected, diag: lastCopyDiag });

  // 跨窗口选区的复制。窗口外的块不在页面里，页面选区给不出它们的文字：这种选区的「复制选区」取文档模型。
  // 文档模型的块间口径（空一行）与页面选区的口径（标题后只换行）本来就不同——这是渲染预览与即时渲染之间既有的差别，
  // 不是窗口引入的。所以这里核对三件事：
  // ① 跨窗口复制等于文档原文（一字不缺）；② 与窗口关闭时页面选区复制出的是同样的文字（空白不计）；③ 不跨窗口的选区，开关前后复制结果相同。
  const selectRange = async (fromMarker, toMarker) => {
    const from = await posOf(cdp, fromMarker), to = await posOf(cdp, toMarker) + toMarker.length;
    await cdp.evaluate(`(() => { const view = ${PM_VIEW_EXPR}; const selection = view.state.selection.constructor; view.dispatch(view.state.tr.setSelection(selection.create(view.state.doc, ${from}, ${to}))); return 1; })()`);
    await settle(cdp);
    return { from, to };
  };
  const plain = { ...(await selectRange('Marker-201 first', 'Marker-298 first paragraph')) };
  plain.on = await copySelection(cdp);
  plain.diagOn = lastCopyDiag;
  plain.model = await cdp.evaluate(SELECTION_TEXT);
  const tabular = { ...(await selectRange('Marker-5 first', 'Marker-299 first paragraph')) };
  tabular.on = await copySelection(cdp);
  tabular.diagOn = lastCopyDiag;
  tabular.model = await cdp.evaluate(SELECTION_TEXT);
  // 这两段选区都跨过了窗口外的块：复制文本来自文档模型，而不是页面选区
  const spansHidden = await cdp.evaluate(`(() => { const view = ${PM_VIEW_EXPR}; return !view.state.selection.empty && ${SURFACE}.copySelectionText() !== document.getSelection().toString(); })()`);
  /** 以用户的方式选中一段：直接设页面选区（只读的阅读面里，经事务设的选区不会出现在页面选区里）。 */
  const selectOnPage = async (fromMarker, toMarker) => {
    const from = await posOf(cdp, fromMarker), to = await posOf(cdp, toMarker) + toMarker.length;
    await cdp.evaluate(`(() => { const view = ${PM_VIEW_EXPR}; const a = view.domAtPos(${from}), b = view.domAtPos(${to});
      const range = document.createRange(); range.setStart(a.node, a.offset); range.setEnd(b.node, b.offset);
      const selection = window.getSelection(); selection.removeAllRanges(); selection.addRange(range); return selection.toString().length; })()`);
    await settle(cdp);
  };
  const squeeze = text => (text ?? '').replace(/\s+/g, ' ').trim();
  // 不跨窗口的一段（窗口里的相邻几段）：窗口开启时按页面选区复制
  await cdp.evaluate(`(() => { document.querySelector('.md-pm-scroll').scrollTop = 0; return 1; })()`);
  await settle(cdp);
  await selectOnPage('Marker-2 first', 'Marker-4 first paragraph');
  const within = { on: await copySelection(cdp), page: await cdp.evaluate(`document.getSelection().toString()`) };
  within.diagOn = lastCopyDiag;
  const disabled = await cdp.evaluate(`${SURFACE}.setWindowEnabled(false)`);
  await cdp.evaluate('new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))'); await sleep(400);
  const full = await windowState(cdp);
  await selectOnPage('Marker-5 first', 'Marker-299 first paragraph');
  tabular.off = await copySelection(cdp);
  tabular.diagOff = lastCopyDiag;
  tabular.page = await cdp.evaluate(`document.getSelection().toString()`);
  await selectOnPage('Marker-201 first', 'Marker-298 first paragraph');
  plain.off = await copySelection(cdp);
  plain.diagOff = lastCopyDiag;
  plain.page = await cdp.evaluate(`document.getSelection().toString()`);
  await cdp.evaluate(`(() => { document.querySelector('.md-pm-scroll').scrollTop = 0; return 1; })()`);
  await settle(cdp);
  await selectOnPage('Marker-2 first', 'Marker-4 first paragraph');
  within.off = await copySelection(cdp);
  within.diagOff = lastCopyDiag;
  const enabled = await cdp.evaluate(`${SURFACE}.setWindowEnabled(true)`);
  await settle(cdp);
  const again = await windowState(cdp);
  /** 两段文本第一处不同的位置与前后文（诊断用）。 */
  const firstDifference = (a, b) => {
    if (a == null || b == null) return { on: a == null ? null : a.length, off: b == null ? null : b.length };
    let at = 0;
    while (at < a.length && at < b.length && a[at] === b[at]) at++;
    return { at, lengths: [a.length, b.length], on: JSON.stringify(a.slice(Math.max(0, at - 30), at + 50)), off: JSON.stringify(b.slice(Math.max(0, at - 30), at + 50)) };
  };
  check('窗口关闭 = 整篇呈现（没有占位），再打开恢复窗口', disabled === true && enabled === true && full.spacers === 0 && !full.stats.active
    && full.live === full.blocks && again.spacers > 0 && again.stats.active && again.live === again.stats.presented, { full, again });
  check('跨窗口选区（纯段落与标题）：复制出的文本等于文档原文，且与窗口关闭时页面选区复制出的是同样的文字', plain.on !== null && plain.on === plain.model
    && plain.on.includes('Heading 250') && plain.on.includes('Marker-251') && squeeze(plain.off) === squeeze(plain.on),
    { on: plain.on?.slice(0, 80), length: plain.on?.length, expectedLength: plain.model.length, equalsModel: plain.on === plain.model,
      hasHeading: plain.on?.includes('Heading 250'), hasParagraph: plain.on?.includes('Marker-251'),
      sameWords: squeeze(plain.off) === squeeze(plain.on), pageLengthOff: plain.page?.length, difference: firstDifference(plain.on, plain.off), diagOn: plain.diagOn, diagOff: plain.diagOff });
  // 含表格与代码块的一段：同样三件事。页面选区跨表格单元格是空一行分列、代码块后只换行（本机 WebView2 实测，没有制表符），
  // 所以「同样的文字」同样不计空白；表格单元格与代码原样都在，代码卡片工具条上的按钮文字不进页面选区（进去了就是多出一行）。
  check('跨窗口选区（含表格与代码块）：复制出的文本等于文档模型，一块不缺；与窗口关闭时页面选区复制出的是同样的文字（空白不计）', tabular.on !== null
    && tabular.on === tabular.model && tabular.on.includes('k159') && tabular.on.includes('const sample9 =')
    && tabular.off?.includes('k159') === true && tabular.off.includes('const sample9 =') && squeeze(tabular.off) === squeeze(tabular.on),
    { on: tabular.on?.slice(0, 80), length: tabular.on?.length, expectedLength: tabular.model.length, equalsModel: tabular.on === tabular.model,
      hasCell: tabular.on?.includes('k159'), hasCode: tabular.on?.includes('const sample9 ='),
      offHasCell: tabular.off?.includes('k159') === true, offHasCode: tabular.off?.includes('const sample9 =') === true,
      sameWords: squeeze(tabular.off) === squeeze(tabular.on), offLength: tabular.off?.length, offHead: JSON.stringify(tabular.off?.slice(0, 160) ?? null),
      difference: firstDifference(squeeze(tabular.on), squeeze(tabular.off)), pageEqualsCopy: tabular.page === tabular.off, spansHidden, diagOn: tabular.diagOn, diagOff: tabular.diagOff });
  check('不跨窗口的选区：窗口开启与关闭时复制出的文本相同（都是页面选区的文本）', within.on !== null && within.on === within.off
    && within.page === within.on && within.on.startsWith('Marker-2'),
    { on: within.on, offLength: within.off?.length, pageEqualsCopy: within.page === within.on, diagOn: within.diagOn, diagOff: within.diagOff });

  // 向上滚动经过未呈现区域：可见内容不挪动
  await cdp.evaluate(`${SURFACE}.scrollToHeading(Math.floor(${headings} * 0.6))`);
  await hydrated(cdp);
  out.upwardStart = await cdp.evaluate(`({ scrollTop: Math.round(document.querySelector('.md-pm-scroll').scrollTop * 10) / 10, stats: ${SURFACE}.windowStats(),
    ranges: ${SURFACE}.window.windowRanges.map(range => range.parent + ':' + range.first + '..' + range.last).join(' '), tracked: ${TRACK_BLOCK('.md-prose > *')} })`);
  const upward = [];
  for (let i = 0; i < 26; i++) upward.push({ step: i, ...(await upwardStep(cdp, point)), ranges: await cdp.evaluate(`${SURFACE}.window.windowRanges.map(range => range.parent + ':' + range.first + '..' + range.last).join(' ')`) });
  check('向上滚动经过未呈现区域（26 笔）：可见内容位移 ≤4px，可见块不被撤下', upwardProblems(upward).length === 0,
    { worst: Math.max(...upward.map(step => Math.abs(step.drift ?? 0))), scrolled: upward.reduce((sum, step) => sum + step.scrolled, 0), problems: upwardProblems(upward),
      start: out.upwardStart, steps: upward.filter(step => step.drift === null || Math.abs(step.drift) > DRIFT_MAX_PX || !step.presented).slice(0, 6) });

  // 四主题 × 三个位置：窗口开启 / 关闭的可见区逐像素一致；切换主题后位置不漂移（量准之后再比，见 measureWholeDocument）。
  await measureWholeDocument(cdp);
  out.parityPreamble = await cdp.evaluate(`({ scrollHeight: document.querySelector('.md-pm-scroll').scrollHeight, stats: ${SURFACE}.windowStats() })`);
  const positions = [3, Math.floor(headings / 2), headings - 6];
  const { parity, themeDrift } = await parityAcrossThemes(cdp, positions, (_cdp, index) => cdp.evaluate(`${SURFACE}.scrollToHeading(${index})`));
  out.parity = parity;
  check('四主题 × 三个位置：窗口开启与关闭的可见区逐像素一致', parity.every(item => item.identical || item.problems.length === 0),
    { differing: parity.filter(item => !item.identical).map(item => ({ theme: item.theme, position: item.position, changed: item.changed, max: item.maxChannelDelta, scrollTop: item.scrollTop, problems: item.problems })) });
  check('切换主题后阅读位置不漂移（≤4px）', themeDrift !== null && Math.abs(themeDrift) <= DRIFT_MAX_PX, { themeDrift });

  // 内容不受窗口影响：保存用的是文档模型
  const content = await cdp.evaluate(`${SURFACE}.getContent()`);
  const disk = fs.readFileSync(fixtures.headings.file, 'utf8');
  check('窗口开启时从文档模型取到的全文与语料逐字节相同', content === disk, { same: content === disk, length: content?.length, expected: disk.length });
  await assistiveChecks(cdp, pid);
  out.ax = await measureAccessibilityTree(cdp);
}

/**
 * 辅助工具：
 * 以真实的 UI 自动化客户端读无障碍树。① 窗口开启时节点数远小于整篇呈现（读取成本与视口成正比）；
 * ② 线性通读：沿文档顺序读到已载入内容的末尾，激活「载入后面的内容」入口，继续往下读，直到文末——
 *    每一轮读到的位置严格前进、辅助树规模始终有界。
 */
async function assistiveChecks(cdp, pid) {
  // 每次 UIA 遍历是独立的 PowerShell 客户端；整篇重建期间若恰好没有客户端，WebView 可能撤下辅助树，
  // 下一个客户端便在重建完成前连续读到空树。整段检查保持辅助功能域订阅，节点数与「载入」激活仍全部由真实 UIA 客户端测量。
  await cdp.send('Accessibility.enable');
  await cdp.evaluate(`(() => { document.querySelector('.md-pm-scroll').scrollTop = 0; return 1; })()`);
  await hydrated(cdp);
  const onWalk = await uiaSettled(pid);
  await cdp.evaluate(`${SURFACE}.setWindowEnabled(false)`); await frames(cdp); await sleep(500);
  const offWalk = await uiaSettled(pid);
  await cdp.evaluate(`${SURFACE}.setWindowEnabled(true)`); await frames(cdp); await sleep(500);
  out.assistive = { on: { nodes: onWalk.nodes, walkMs: onWalk.walkMs, samples: onWalk.samples }, off: { nodes: offWalk.nodes, walkMs: offWalk.walkMs, samples: offWalk.samples }, rounds: [] };
  check('辅助树规模与视口成正比：窗口开启时的无障碍节点数不到整篇呈现的 1/4', Number.isFinite(onWalk.nodes) && Number.isFinite(offWalk.nodes)
    && onWalk.nodes > 20 && onWalk.nodes * 4 <= offWalk.nodes, { on: out.assistive.on, off: out.assistive.off, error: onWalk.error ?? offWalk.error });

  const bound = Math.max(64, onWalk.nodes * 2);
  const rounds = out.assistive.rounds;
  let walk = await uiaSettled(pid, { needle: NEEDLE_LAST });
  let reached = reachedBlock(walk.texts ?? []);
  for (let round = 0; round < 24 && !walk.found; round++) {
    const invoked = await invokeLoadControl(pid, LOAD_AFTER);
    await sleep(450);
    const next = await uiaSettled(pid, { needle: NEEDLE_LAST }, 6);
    const nextReached = reachedBlock(next.texts ?? []);
    rounds.push({ round, from: reached, to: nextReached, nodesBefore: walk.nodes, nodesAfter: next.nodes, invoked: invoked.invoked, invokeError: invoked.invokeError, attempts: invoked.attempts, found: next.found });
    walk = next;
    if (!(nextReached > reached)) break;
    reached = nextReached;
  }
  const problems = [];
  if (!walk.found) problems.push(`linear reading did not reach the end (reached block ${reached})`);
  if (!rounds.length) problems.push('the whole document was already exposed: nothing was windowed for assistive tools');
  rounds.forEach((item, index) => {
    if (!item.invoked) problems.push(`round ${index}: load control was not invokable (${item.invokeError ?? 'not found'})`);
    if (!(item.to > item.from)) problems.push(`round ${index}: reading position did not advance (${item.from} -> ${item.to})`);
    if (item.nodesAfter > bound) problems.push(`round ${index}: accessibility tree grew to ${item.nodesAfter} nodes (bound ${bound})`);
    if (index && item.from !== rounds[index - 1].to) problems.push(`round ${index}: reading position jumped`);
  });
  check('读屏线性通读：沿文档顺序激活「载入」入口一段一段读到文末，位置只前进、辅助树始终有界', problems.length === 0, { problems, rounds, bound });
}

async function runTable(cdp) {
  const point = await scrollerPoint(cdp);
  const state = await cdp.evaluate(`(() => {
    const surface = ${SURFACE}, view = surface.kernel.view, scroller = document.querySelector('.md-pm-scroll');
    const rows = [...view.dom.querySelectorAll('.md-pm-surface table tr')];
    const live = rows.filter(row => !row.classList.contains('md-window-ph'));
    return { rows: rows.length, liveRows: live.length, liveHeight: Math.round(live.reduce((sum, row) => sum + row.getBoundingClientRect().height, 0)),
      viewport: scroller.clientHeight, stats: surface.windowStats() };
  })()`);
  out.table = state;
  // 行数 = 表头 + 数据行
  check('大表格开二级窗口：真实呈现的行数有界', state.stats.active && state.rows === TABLE_ROWS + 1 && state.liveRows < state.rows
    && state.liveHeight <= state.viewport + 2 * OVERSCAN_MAX_PX + LIVE_HEIGHT_SLACK_PX, state);

  // 表格中部的一行：经查找跳过去，命中处可见
  await openFind(cdp, 'row-450');
  const landed = await cdp.evaluate(`(${pmFindLanded.toString()})()`);
  const row = await cdp.evaluate(`(() => { const node = ${PM_VIEW_EXPR}.nodeDOM(${PM_VIEW_EXPR}.state.selection.from); const cell = (node?.nodeType === 3 ? node.parentElement : node)?.closest('td');
    return cell ? { real: !cell.closest('tr').classList.contains('md-window-ph'), text: cell.textContent } : null; })()`);
  check('表格中部的行：查找跳转后该行真实呈现、命中可见', landed?.hitInView === true && landed?.selected === 'row-450' && row?.real === true, { landed, row });
  await pressKey(cdp, 'Escape', 'Escape', 27);
  await settle(cdp);
  const firstAfterJump = await wheelLatency(cdp, point, 160);
  check('表格内跳转后的第一笔滚轮 ≤300ms', firstAfterJump !== null && firstAfterJump <= 300, { firstAfterJump });

  const upward = [];
  for (let i = 0; i < 24; i++) upward.push(await upwardStep(cdp, point, '.md-pm-surface table tr'));
  check('表格内向上滚动 24 笔经过未呈现的行：可见内容位移 ≤4px', upwardProblems(upward).length === 0,
    { worst: Math.max(...upward.map(step => Math.abs(step.drift ?? 0))), problems: upwardProblems(upward) });

  await cdp.evaluate(`${SURFACE}.scrollToHeading(0)`); await settle(cdp);
  // 文首的标题上面没有内容可滚：滚动位置到底（0）时它停在阅读栏的上内边距处，滚到 32px 时它才贴到视口顶。
  // 两种落点都算「回到文首」，判据按实际滚动位置取期望顶边，不把上内边距当成偏差。
  const landedTop = await cdp.evaluate(`(() => { const scroller = document.querySelector('.md-pm-scroll'); const prose = document.querySelector('.md-prose');
    return { scrollTop: scroller.scrollTop, origin: prose ? parseFloat(getComputedStyle(prose).paddingTop) || 0 : 0 }; })()`);
  const top = await headingLanded(cdp, 0);
  // 「回到文首」的两种合法落点：滚动到底（0，标题停在阅读栏上内边距处）或滚到 origin（标题贴到视口顶）。
  // 此前只认前者，而按设计落点是后者时（deviation 为 0）会被误判成失败。
  const atDocumentStart = landedTop.scrollTop <= DRIFT_MAX_PX || Math.abs(landedTop.scrollTop - landedTop.origin) <= DRIFT_MAX_PX;
  const expectedTop = Math.abs(landedTop.scrollTop - landedTop.origin) <= DRIFT_MAX_PX ? 0 : landedTop.origin;
  check('从表格中部跳回文首标题：回到文首（滚动位置到底或等于阅读栏上内边距），标题顶边落在应有的位置（偏差 ≤4px）', top.real && atDocumentStart
    && Math.abs((top.deviation ?? 0) - expectedTop) <= DRIFT_MAX_PX, { ...top, ...landedTop, expectedTop });
}

async function runFixture(item, body) {
  const profile = path.join(RUN_DIR, 'profiles', 'md-window-' + path.basename(item.file, '.md') + '-' + Date.now());
  // WebView profile 与应用配置根必须一起隔离：只换前者会读到上一项导航门禁的崩溃恢复快照，首夹具先被别的语料的恢复弹层拦住。
  const child = spawn(EXE, [item.file], { stdio: 'ignore', windowsHide: true, env: { ...process.env, WEBVIEW2_USER_DATA_FOLDER: profile, ZIEDIT_GATE_CONFIG_ROOT: profile + '-config' } });
  let cdp;
  try {
    cdp = await connectCDP((await waitTargets(60000)).webSocketDebuggerUrl);
    // 看门狗在这里只防挂死、不参与判据：本门的响应判据（跳转后第一笔滚轮 ≤300ms）另行直测。
    // 整篇呈现的参照在密集语料上重建一次要好几秒，门禁应用又是低于正常优先级——机器忙时 10 秒上限会把参照采集误杀
    //（实测：安静时同一步骤往返 5.8 秒、最长单任务 1.5 秒；有人在场操作时被 10 秒看门狗终止）。
    const stopWatchdog = await startInputWatchdog(cdp, { limitMs: 30000 });
    try {
      await cdp.send('Page.enable'); await cdp.send('Runtime.enable');
      await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: INIT_OBSERVERS });
      await reloadApp(cdp);
      await waitFor(cdp, `document.querySelector('.tab.active')?.title.split('\\n')[0].toLowerCase() === ${JSON.stringify(item.file.toLowerCase())}`, 60000);
      if (!(await dismissOverlay(cdp))) {
        const detail = await cdp.evaluate(`(() => ({
          masks: [...document.querySelectorAll('.ov-mask')].map(mask => ({ text: mask.innerText.slice(0, 500), close: !!mask.querySelector('.ov-close'), rect: (() => { const r = mask.getBoundingClientRect(); return { x: r.x, y: r.y, width: r.width, height: r.height }; })() })),
          menus: [...document.querySelectorAll('.menu-item.open')].map(item => item.textContent?.slice(0, 200)),
          active: { tag: document.activeElement?.tagName, cls: document.activeElement?.className, text: document.activeElement?.textContent?.slice(0, 160) },
          body: document.body.innerText.slice(0, 1200),
        }))()`).catch(error => ({ evaluateError: String(error) }));
        await cdp.send('Page.captureScreenshot', { format: 'png' }).then(shot => fs.writeFileSync(path.join(shotsDir, 'overlay-undismissed.png'), Buffer.from(shot.data, 'base64'))).catch(() => {});
        throw new Error('welcome/overlay modal not dismissible: ' + JSON.stringify(detail));
      }
      await waitFor(cdp, `!!window.__zieditTest?.getMarkdownSurface`, 30000);
      // 本门会按真实的 Ctrl+C：先把「写剪贴板」截进测试桥的缓冲，不落使用者的系统剪贴板
      await cdp.evaluate('window.__zieditTest.clipboardCapture(true)');
      await setNativeWindowSize(child.pid, 1296, 841);
      await switchMdMode(cdp, '渲染预览');
      await hydrated(cdp);
      await body(cdp, child.pid);
      const errors = await cdp.evaluate('window.__gate.errors');
      check(`${path.basename(item.file)}：无原生脚本错误`, errors.length === 0, errors);
    } finally { stopWatchdog(); }
  } catch (error) {
    check(path.basename(item.file) + '：流程异常', false, String(error?.stack ?? error).slice(0, 800));
  } finally { cdp?.close(); await killChild(child); }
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
  // 只跑指定部分（改了哪块就跑哪块）：ZIEDIT_WINDOW_ONLY=headings,table,dense-500k,…；不设则全跑（提交前的全量）
  const only = String(process.env.ZIEDIT_WINDOW_ONLY ?? '').split(',').map(name => name.trim()).filter(Boolean);
  const wanted = name => !only.length || only.includes(name);
  // 只跑了一部分要在结果里标明：上游（矩阵、发版信封）据此不把子集当整轮验收
  out.partial = only.length > 0;
  if (wanted('assistive')) await runFixture(fixtures.headings, async (cdp, pid) => { await assistiveChecks(cdp, pid); out.ax = await measureAccessibilityTree(cdp); });
  if (wanted('headings')) await runFixture(fixtures.headings, runHeadings);
  if (wanted('table')) await runFixture(fixtures.table, runTable);
  // 验收语料上的逐像素比对：语料由 gen-corpus.mjs / gen-md-surfaces-corpus.mjs 生成，缺的如实记为未做
  for (const name of PARITY_CORPORA.filter(wanted)) {
    const file = path.join(corpusDir, name + '.md');
    if (!fs.existsSync(file)) { check(`${name}：逐像素比对未做（语料缺失）`, false, { file }); continue; }
    await runFixture({ file }, async cdp => { await runParityCorpus(cdp, name, { content: name === 'dense-500k' || name === 'mixed-100k' }); });
  }
  out.hostLoad = hostLoadSummary();
  out.finished = new Date().toISOString();
  out.verdict = out.checks.length > 0 && out.checks.every(item => item.pass) && out.build?.bound !== false;
  save();
  console.log(`verdict: ${out.verdict ? 'PASS' : 'FAIL'} → ${output}`);
  process.exit(out.verdict ? 0 : 1);
})().catch(error => { out.fatal = String(error?.stack ?? error); out.verdict = false; save(); console.error(out.fatal); process.exit(1); });
