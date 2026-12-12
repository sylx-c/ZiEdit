// gate-md-navigation.mjs — 统一 PM 阅读面的查找、大纲、位置延续、文档身份与撤销真机门，外加右轨地图跳转的呈现帧取证（010 US2）。
// 旧「分屏接管 / 块缓存增量身份」随分屏退役：现在核对的是同一 PM 文档与 NodeView DOM 在 md ↔ wysiwyg
// 之间原地保留，正文编辑只更新对应节点，其余 DOM 不重建；大纲点击、滚轮与反向滚动走真实输入。
// 查找一步另量「命中后滚到命中处」：查找前把阅读位置挪离文首，焦点留在查找条上（编辑器无焦点）回车，命中必须滚进视口。
//
// 地图跳转取证（量具见 gate-nav-forensics.mjs）：
// 第二段用 nav-mixed 混合长文，在渲染预览与即时渲染两态各做——先装测试替身把换窗推迟一个呈现帧做自检（必须稳定判失败，
// 否则量具不可信），撤掉替身后再从顶部点右轨地图到中段、到末端各 N 次，补拖动、立即反向滚轮与延迟出图。
// 输入前在页面里启动逐帧记录：每帧的读数在该帧布局之后、绘制之前取（ResizeObserver 回调），量到的就是这一帧提交到屏幕的版面——
// 帧号、帧时间、performance.now、目标标记顶边 / 末端底边相对视口的 CSS 像素、合并占位是否入视、首帧视口覆盖采样；
// 核对「输入后首个提交到屏幕的帧」是否已有目标正文；随后量停手 400 / 2000 ms 的锚点位移。
// 帧节律类计时只记录不作否决（32 Hz 远程屏）；采帧缺失、首帧无读数 / 无覆盖采样或无法区分首次呈现 → 证据不足，按失败计（fail-closed）。
//
// 用法: node tests/gates/gate-md-navigation.mjs [navigation-headings.md] [out.json]（仅 Windows）
//   ZIEDIT_NAV_ONLY=classic|rail   只跑一段
//   ZIEDIT_NAV_REPEAT=N            每态「到中段」「到末端」各点几次（缺省 5；增量默认 3，深压测可设 20）
//   ZIEDIT_NAV_SELFCHECK=N         每态每个目标的替身自检重复次数（缺省 2；增量默认 1）
//   ZIEDIT_NAV_SHOTS=N|all         每个（态 × 目标 × 输入方式）组建截帧存档的前几次（缺省 2）
//   ZIEDIT_NAV_END_FLUSH=scroll-max|block-bottom  末端贴底的口径。缺省 scroll-max：滚动位置到底且保持（离文档底 ≤1 px），
//     末块完整可见由首帧内容判定保证——要求是「文档末尾贴齐视口底边、无需补滚即可完整看见文末块」，
//     而正文尾部的阅读内边距属刻意设计，block-bottom（末块底边与视口底边差 ≤1 px）只作对照口径保留。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, execFileSync } from 'node:child_process';
import { RUN_DIR, REPO_ROOT, EXE, waitTargets, connectCDP, reloadApp, waitMounted, killChild, sleep, waitFor, dismissOverlay, switchMdMode,
  INIT_OBSERVERS, pressKey, setNativeWindowSize, hostLoadSummary } from './gate-lib.mjs';
import { findCountIsPositive, pmFindLanded, findScrollProblems } from './gate-criteria.mjs';
import { NAV_CRITERIA, analyzeJump, createNavForensics, createNavScreencast, summarizeJumps } from './gate-nav-forensics.mjs';

// 本门的断言要有标题、且全文含 Heading 一词；repeated-6001.md 一个标题都没有，不能当默认语料。
const corpus = path.resolve(process.argv[2] ?? path.join(RUN_DIR, 'corpus', 'navigation-headings.md'));
const output = path.resolve(process.argv[3] ?? path.join(RUN_DIR, 'results', 'md-navigation.json'));
fs.mkdirSync(path.dirname(output), { recursive: true });
const shotsDir = output + '.nav';
fs.mkdirSync(shotsDir, { recursive: true });
const out = { exe: EXE, corpus, started: new Date().toISOString(), checks: [], verdict: false };
const save = () => fs.writeFileSync(output, JSON.stringify(out, null, 2));
const check = (name, pass, detail = null) => {
  out.checks.push({ name, pass: !!pass, detail }); save();
  console.log(`${pass ? 'PASS' : 'FAIL'} ${name}${pass ? '' : ' ' + JSON.stringify(detail).slice(0, 900)}`);
};
const only = process.env.ZIEDIT_NAV_ONLY ?? 'all';
// 只跑了一部分要在结果里标明：上游（矩阵、发版信封）据此不把子集当整轮验收
out.partial = only !== 'all';
const REPEAT = Math.max(1, Number(process.env.ZIEDIT_NAV_REPEAT) || 5);
const SELFCHECK = Math.max(1, Number(process.env.ZIEDIT_NAV_SELFCHECK) || 2);
const SHOTS = process.env.ZIEDIT_NAV_SHOTS === 'all' ? Infinity : Math.max(0, Number(process.env.ZIEDIT_NAV_SHOTS) || 0) || 2;
const END_FLUSH = process.env.ZIEDIT_NAV_END_FLUSH === 'block-bottom' ? 'block-bottom' : 'scroll-max';

/** 启动隔离应用、连 CDP、注入观测并重载到文档；body 结束后收掉整棵进程树。 */
async function withApp(corpusFile, profileDir, body) {
  const child = spawn(EXE, [corpusFile], { stdio: 'ignore', windowsHide: true, env: { ...process.env, WEBVIEW2_USER_DATA_FOLDER: profileDir,ZIEDIT_GATE_CONFIG_ROOT:(profileDir) + '-config' } });
  let cdp;
  try {
    cdp = await connectCDP((await waitTargets(60000)).webSocketDebuggerUrl);
    await cdp.send('Page.enable'); await cdp.send('Runtime.enable');
    await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: INIT_OBSERVERS });
    await reloadApp(cdp);
    await waitMounted(cdp); await dismissOverlay(cdp);
    return await body(cdp, child);
  } finally { try { cdp?.close(); } catch {} await killChild(child); }
}
const profileDir = name => process.env.ZIEDIT_GATE_PROFILE_ROOT ? path.join(process.env.ZIEDIT_GATE_PROFILE_ROOT, name)
  : path.join(RUN_DIR, 'profiles', 'md-navigation-' + name + '-' + Date.now());

/** 第一段：查找 / 大纲 / 滚轮 / 形态切换 / 编辑撤销 / 位置锚（navigation-headings.md，既有断言原样保留）。 */
async function classicPhase(cdp) {
  await cdp.send('Page.enable'); await cdp.send('Runtime.enable');
  await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: INIT_OBSERVERS });
  await reloadApp(cdp);
  await waitMounted(cdp); await dismissOverlay(cdp);
  await waitFor(cdp, `!!window.__zieditTest?.getMarkdownSurface`, 30000);
  await switchMdMode(cdp, '渲染预览');
  await sleep(700);
  const initial = await cdp.evaluate(`(() => { const surface = window.__zieditTest?.getMarkdownSurface?.(), view = surface?.kernel?.view;
    if (!surface || !view) return null;
    window.__nav = { surface, kernel:surface.kernel, view, doc:surface.kernel.state.doc, root:view.dom,
      nodes:[...view.dom.children], scroller:document.querySelector('.md-pm-scroll'), revision:surface.kernel.revision };
    return { blocks:window.__nav.nodes.length, headings:surface.headings().length, text:view.dom.textContent.length,
      mode:surface.kernel.mode, editable:view.editable }; })()`);
  check('渲染预览挂载真实 PM 文档与标题', initial && initial.blocks > 0 && initial.headings > 0 && initial.mode === 'md' && initial.editable === false, initial);

  // 真实 Ctrl+F：统一 FindBar 在原阅读面打开，不重建 PM DOM。
  // 查找前先把阅读位置挪到文档中段：首个命中在文首，停在顶部时它本来就在视口里，验不出「命中后是否真滚过去」。
  const scrollTopBeforeFind = await cdp.evaluate(`(() => { const sc = document.querySelector('.md-pm-scroll'); sc.scrollTop = (sc.scrollHeight - sc.clientHeight) * 0.6; return sc.scrollTop; })()`);
  await sleep(400);
  await pressKey(cdp, 'f', 'KeyF', 70, 2);
  await waitFor(cdp, `!!document.querySelector('.md-pm-surface .tv-bar-input')`, 15000);
  await cdp.evaluate(`(() => { const input = document.querySelector('.md-pm-surface .tv-bar-input');
    input.value = 'Heading'; input.dispatchEvent(new Event('input',{bubbles:true}));
    input.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',code:'Enter',bubbles:true,cancelable:true})); return 1; })()`);
  // 计数是异步出的（回车后在微任务里写，输入后再被防抖计数改写）：等到它是一个正数为止。
  // 空串（宿主未计数）、未找到、错误文案都不以 0 开头，旧判据「不以 0 开头」对它们一律放行。
  const countText = () => cdp.evaluate(`document.querySelector('.md-pm-surface .fb-count')?.textContent ?? ''`);
  let count = await countText();
  for (let i = 0; i < 100 && !findCountIsPositive(count); i++) { await sleep(100); count = await countText(); }
  // 滚动可能带动画：轮询到命中进视口为止；超时不算通过，下面的判据照常落空。
  await waitFor(cdp, `(${pmFindLanded.toString()})()?.hitInView === true`, 10000).catch(() => {});
  const landed = await cdp.evaluate(`(${pmFindLanded.toString()})()`);
  check('PM 面原位查找且不重建文档 DOM', landed?.value === 'Heading' && landed.sameRoot && findCountIsPositive(count)
    && landed.selected === 'Heading' && landed.inFirstHeading, { count, ...landed });
  // 焦点在查找条上、编辑器没有焦点时，命中也必须滚进视口——内核为此补了一次滚动，这里量它真的发生了。
  check('PM 面查找命中后滚到命中处', findScrollProblems(landed, scrollTopBeforeFind).length === 0, { scrollTopBeforeFind, reasons: findScrollProblems(landed, scrollTopBeforeFind), ...landed });
  await pressKey(cdp, 'Escape', 'Escape', 27);

  // 侧栏真实大纲项点击：大纲来自同一 PM 文档，点击滚到对应标题。
  const outline = await cdp.evaluate(`(() => { const tab = [...document.querySelectorAll('.sidebar-tab')].find(el => /大纲|Outline/.test(el.textContent));
    if (!tab) return {tab:false}; tab.click(); return {tab:true}; })()`);
  await waitFor(cdp, `document.querySelectorAll('#sidebar .sym-item').length > 1`, 15000);
  const beforeOutline = await cdp.evaluate(`document.querySelector('.md-pm-scroll').scrollTop`);
  await cdp.evaluate(`(() => { const items = document.querySelectorAll('#sidebar .sym-item'); items[Math.min(3,items.length-1)].click(); })()`);
  await sleep(500);
  const afterOutline = await cdp.evaluate(`({top:document.querySelector('.md-pm-scroll').scrollTop,
    current:window.__zieditTest.getMarkdownSurface().currentHeadingIndex()})`);
  check('大纲点击定位 PM 标题', outline.tab && afterOutline.top !== beforeOutline && afterOutline.current >= 0, {outline,beforeOutline,afterOutline});

  // 原生滚轮与立即反向：同一滚动容器响应，不存在旧分屏两侧接管。
  const wheelPoint = await cdp.evaluate(`(() => { const r = document.querySelector('.md-pm-scroll').getBoundingClientRect(); return {x:r.left+r.width/2,y:r.top+r.height/2}; })()`);
  const wheel = [];
  for (const delta of [240,240,-240,-240]) {
    await cdp.send('Input.dispatchMouseEvent', {type:'mouseWheel',...wheelPoint,deltaX:0,deltaY:delta});
    await sleep(100);
    wheel.push(await cdp.evaluate(`document.querySelector('.md-pm-scroll').scrollTop`));
  }
  check('PM 滚轮连续滚动与反向立即生效', wheel[1] > wheel[0] && wheel[2] < wheel[1] && wheel[3] < wheel[2], wheel);

  // md → wysiwyg：同一 surface/kernel/view/doc/宿主/NodeView DOM，revision 不变。
  await switchMdMode(cdp, '即时渲染');
  const identity = await cdp.evaluate(`(() => { const before = window.__nav, surface = window.__zieditTest?.getMarkdownSurface?.(); return {
    surface:surface === before.surface, kernel:surface?.kernel === before.kernel, view:surface?.kernel?.view === before.view,
    doc:surface?.kernel?.state.doc === before.doc, root:surface?.kernel?.view?.dom === before.root,
    scroller:document.querySelector('.md-pm-scroll') === before.scroller,
    // 切形态不得产生改文档的事务：revision 必须还是采集时的值
    revision:surface?.kernel?.revision === before.revision, editable:surface?.kernel?.view?.editable,
  }; })()`);
  check('模式切换保留同一 PM 实例与文档', Object.entries(identity).every(([key,value]) => key === 'editable' || value === true)
    && identity.editable === true, identity);

  // 真实 PM 事务：只改文末文本，其它顶层 DOM 节点身份不变；Ctrl+Z / Ctrl+Y 走统一 history。
  // 节点身份取「编辑那一刻」页面里的：视口窗口下渲染预览只呈现视口附近的块，
  // 切到即时渲染时占位展开成整篇、视图外壳重建一次是设计行为（内核与文档实例不变，见上一条）；这里核对的是这一笔编辑事务不动别的块。
  const edit = await cdp.evaluate(`(() => { const before = window.__nav, view = before.view, doc = view.state.doc;
    const nodes = [...view.dom.children];
    const at = Math.max(1,doc.content.size-1); before.revision = before.kernel.revision; before.beforeText = before.kernel.getMarkdown();
    view.dispatch(view.state.tr.insertText('!',at)); view.focus();
    const next = [...view.dom.children];
    return {root:view.dom === before.root, revision:before.kernel.revision === before.revision+1,
      unchanged:nodes.slice(0,-1).every((node,index) => node === next[index]), inserted:before.kernel.getMarkdown() !== before.beforeText};
  })()`);
  check('正文编辑保持其它 PM DOM 身份且推进 revision', edit.root && edit.unchanged && edit.revision && edit.inserted, edit);
  await pressKey(cdp, 'z', 'KeyZ', 90, 2);
  await waitFor(cdp, `window.__zieditTest.getMarkdownSurface().kernel.getMarkdown() === window.__nav.beforeText`, 15000);
  check('Ctrl+Z 撤销 PM 编辑', true);
  await pressKey(cdp, 'y', 'KeyY', 89, 2);
  await waitFor(cdp, `window.__zieditTest.getMarkdownSurface().kernel.getMarkdown() !== window.__nav.beforeText`, 15000);
  check('Ctrl+Y 重做 PM 编辑', true);

  // 离开 PM 面前记录源码行锚；切源码再切回应按标题桥延续，不回顶。
  // 取一个不在文档末尾的阅读位置：末尾一屏内的行无法滚到视口顶，往返必然对不上（实测 698 → 680）。
  await cdp.evaluate(`(() => { const sc = document.querySelector('.md-pm-scroll'); sc.scrollTop = (sc.scrollHeight - sc.clientHeight) * 0.5; return 1; })()`);
  await sleep(600);
  const anchor = await cdp.evaluate(`window.__zieditTest.getMarkdownSurface().sourceAnchorLine()`);
  await switchMdMode(cdp, '源码视图');
  check('切到源码隐藏并销毁当前 PM 面', await cdp.evaluate(`!window.__zieditTest?.getMarkdownSurface?.() && !!document.querySelector('.view-host:not([hidden]) .cm-content')`));
  await switchMdMode(cdp, '渲染预览');
  await sleep(500);
  const restored = await cdp.evaluate(`({anchor:window.__zieditTest.getMarkdownSurface().sourceAnchorLine(),
    top:document.querySelector('.md-pm-scroll').scrollTop})`);
  check('源码 ↔ PM 位置锚合理延续', Number.isFinite(anchor) && Number.isFinite(restored.anchor) && Math.abs(anchor-restored.anchor) <= 3, {anchor,restored});
  out.errors = await cdp.evaluate('window.__gate.errors');
  check('无原生脚本错误', out.errors.length === 0, out.errors);}

// ── 第二段：右轨地图跳转的呈现帧取证 ─────────────────────────────────────────────────────────────

/** 混合长文与真值清单不在（或与清单不符）时按生成脚本补齐；生成脚本只新增条目，不改既有样本。 */
function ensureNavCorpus(dir) {
  const name = 'nav-mixed-1m5';
  const md = path.join(dir, name + '.md'), manifestFile = path.join(dir, name + '.json');
  let manifest = null;
  try { manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8')); } catch {}
  const sha = file => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  if (manifest && fs.existsSync(md) && sha(md) === manifest.sha256) return { md, manifest };
  execFileSync(process.execPath, [path.join(REPO_ROOT, 'tests/gates/gen-md-surfaces-corpus.mjs'), dir], { stdio: 'ignore', windowsHide: true });
  manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
  if (sha(md) !== manifest.sha256) throw new Error('nav corpus sha mismatch after generation');
  return { md, manifest };
}

/** 两个标签都在会话里时，把语料所在的标签切到前台（真实点击标签），确认活动标签就是这份语料。
 *  标签 title 的首行是完整路径（tabbar.ts），按解析后的完整路径比对（分隔符与大小写归一）。 */
async function ensureActiveTab(cdp, fileName) {
  // 页面侧归一函数：注入表达式前先拼进去；正则里的反斜杠在字符串里要写成四个
  const NORM = "const norm = v => String(v).replace(/\\\\/g, '/').toLowerCase();";
  const active = () => cdp.evaluate(`(() => { ${NORM} const el = document.querySelector('.tab.active'); return el ? norm((el.title || '').split('\\n')[0]) : ''; })()`);
  const wanted = path.resolve(fileName).replace(/\\/g, '/').toLowerCase();
  if ((await active()) === wanted) return true;
  const at = await cdp.evaluate(`(() => { ${NORM} const el = [...document.querySelectorAll('.tab')].find(t => norm((t.title || '').split('\\n')[0]) === ${JSON.stringify(wanted)}); if (!el) return null; const r = el.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
  if (!at) return false;
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: at.x, y: at.y });
  await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: at.x, y: at.y, button: 'left', buttons: 1, clickCount: 1 });
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: at.x, y: at.y, button: 'left', buttons: 0, clickCount: 1 });
  await sleep(500);
  return (await active()) === wanted;
}

/** 逐帧原始记录（输入时间、帧号、几何）另存旁证文件：主报告只留判定与摘要，排障时回到原始帧看。 */
const frameDump = [];
const writeFrameDump = () => fs.writeFileSync(output + '.nav-frames.json', JSON.stringify(frameDump));

/** 一次取证之后：判定、存档截帧并算像素佐证。 */
async function finishRun({ fx, shots, run, opts, shotKey, shotBudget }) {
  const analysis = run.ok ? analyzeJump(run.record, opts) : { verdict: 'INSUFFICIENT', reasons: [], evidence: ['run:' + run.reason], target: opts.target };
  if (run.ok) frameDump.push({ key: shotKey, target: opts.target, inputKind: opts.inputKind ?? 'click', wheel: !!opts.wheel, late: !!opts.late, point: run.point,
    reset: { ok: run.top?.ok, waitedMs: run.top?.waitedMs }, record: run.record, after: { st: run.after.st, sp: run.after.sp, gen: run.after.gen } });
  const item = { target: opts.target, inputKind: opts.inputKind ?? 'click', wheel: !!opts.wheel, late: !!opts.late, top: run.top?.ok ?? null,
    point: run.point, after: run.ok ? { st: run.after.st, sp: run.after.sp, gen: run.after.gen } : null,
    analysis: run.ok ? { verdict: analysis.verdict, reasons: analysis.reasons, evidence: analysis.evidence, input: analysis.input, first: analysis.first, coverageEnd: analysis.coverageEnd,
      unsampled: analysis.frames?.unsampledBeforeFirst ?? null, frames: analysis.frames, cadence: analysis.cadence, anchor: analysis.anchor, settle: analysis.settle, settleFromFirstToLast: analysis.settleFromFirstToLast,
      end: analysis.end, wheel: analysis.wheel, late: analysis.late } : analysis };
  if (run.ok && shotBudget.count < shotBudget.max) {
    shotBudget.count++;
    const wall = analysis.input?.wall ?? run.wall.before;
    const found = shots.around(wall, 2400);
    item.pixel = { available: !!found.first, frames: found.n };
    if (found.first) {
      const file = path.join(shotsDir, `${shotKey}.jpg`);
      fs.writeFileSync(file, Buffer.from(found.first.data, 'base64'));
      item.pixel.firstFrame = path.relative(output, file);
      try {
        const rect = run.record.meta.scroller;
        const first = await fx.ink(found.first.data, rect);
        item.pixel.firstInk = first.ink; item.pixel.image = first.image;
        if (found.last && found.last !== found.first) {
          const lastFile = path.join(shotsDir, `${shotKey}-settled.jpg`);
          fs.writeFileSync(path.join(shotsDir, `${shotKey}-settled.jpg`), Buffer.from(found.last.data, 'base64'));
          item.pixel.settledFrame = path.relative(output, lastFile);
          item.pixel.settledInk = (await fx.ink(found.last.data, rect)).ink;
        }
      } catch (error) { item.pixel.error = String(error?.message ?? error).slice(0, 200); }
      // 截帧只作存档：screencast 逐帧等 ack，60 Hz 下会漏帧，按时间戳取到的「输入后第一帧」可能是后续帧——
      // 首帧是否空白以帧精确的几何与覆盖采样裁决（analysis.first，取自该帧布局之后的读数），墨迹占比仅供人眼复核时参考
    } else if (!shots.count()) item.pixel.reason = 'screencast-no-frames';
  }
  return item;
}

const navCheck = (name, items, extra = {}) => {
  const sum = summarizeJumps(items);
  check(name, sum.n > 0 && sum.fail === 0 && sum.insufficient === 0, { ...sum, ...extra,
    failures: items.filter(i => i.analysis.verdict !== 'PASS').slice(0, 6).map(i => ({ verdict: i.analysis.verdict, reasons: i.analysis.reasons, evidence: i.analysis.evidence, first: i.analysis.first, anchor: i.analysis.anchor, end: i.analysis.end, wheel: i.analysis.wheel, late: i.analysis.late })) });
};

async function railPhase() {
  const { md, manifest } = ensureNavCorpus(path.join(RUN_DIR, 'corpus'));
  frameDump.length = 0;
  const groupsAll = [];
  out.navigation = { corpus: { file: md, bytes: manifest.bytes, lines: manifest.lines, sha256: manifest.sha256, marks: manifest.marks },
    criteria: { ...NAV_CRITERIA, endFlush: END_FLUSH, repeat: REPEAT, selfcheck: SELFCHECK }, modes: {} };
  await withApp(md, profileDir('rail'), async (cdp, child) => {
    await waitFor(cdp, `!!window.__zieditTest?.getMarkdownSurface?.()?.kernel?.view`, 60000);
    if (!(await ensureActiveTab(cdp, md))) { check('地图跳转取证：语料标签在活动位', false, { file: md }); return; }
    await setNativeWindowSize(child.pid, 1296, 841).catch(() => null);
    await sleep(400);
    const shots = createNavScreencast(cdp);
    await shots.start().catch(() => {});
    for (const [mode, label] of [['md', '渲染预览'], ['wysiwyg', '即时渲染']]) {
      await switchMdMode(cdp, label);
      await sleep(700);
      const fx = createNavForensics(cdp, { marks: manifest.marks, trace: process.env.ZIEDIT_NAV_TRACE === '1' });
      const installed = await fx.install();
      const marks = installed.ok ? installed.marks : {};
      const truthOk = installed.ok && installed.sampler === 'resize-observer-post-layout'
        && marks.mid?.type === 'paragraph' && marks.end?.type === 'paragraph' && marks.end.index === installed.blocks - 1
        && marks.late?.type === 'paragraph' && installed.late?.image?.type === 'paragraph' && installed.late?.math?.type === 'math_block'
        && installed.track?.visible && installed.viewport.w > 600 && installed.viewport.h > 400;
      check(`${label}：取证记录器装进页面（布局后逐帧读数），三个标记与晚到组按清单对上，地图可见`, truthOk, installed);
      if (!truthOk) { await fx.stop().catch(() => {}); continue; }
      const groups = {};
      out.navigation.modes[mode] = groups;

      // ── 自检：测试替身把换窗推迟一个呈现帧，首帧必须是旧画面或占位，量具必须判失败（双层 rAF：单层只推到同一帧回调段，仍在这一帧画出来）──
      const doubleKind = installed.windowActive ? 'swap' : 'scroll';
      const doubleOn = await fx.double(doubleKind, true);
      const selfItems = [];
      if (doubleOn.ok) {
        for (const target of ['mid', 'end']) for (let n = 0; n < SELFCHECK; n++) {
          const run = await fx.jump({ target });
          selfItems.push(await finishRun({ fx, shots, run, opts: { target, flushMode: END_FLUSH }, shotKey: `self-${mode}-${target}-${n}`, shotBudget: { count: n, max: 1 } }));
        }
      }
      const doubleOff = await fx.double(doubleKind, false);
      const caught = selfItems.filter(i => i.analysis.verdict === 'FAIL' && i.analysis.reasons.some(r => r.startsWith('first-frame:')));
      groups.selfcheck = { double: doubleKind, installed: doubleOn, removed: doubleOff, items: selfItems, summary: summarizeJumps(selfItems), caught: caught.length };
      check(`${label}：量具自检——替身把换窗推迟一个呈现帧，${selfItems.length} 次跳转全部被量具判失败（首帧旧画面或占位）`,
        doubleOn.ok && doubleOff.off && selfItems.length === SELFCHECK * 2 && caught.length === selfItems.length,
        { double: doubleKind, deferFrames: doubleOn.deferFrames, deferred: doubleOff.deferred, caught: caught.length,
          verdicts: selfItems.map(i => [i.analysis.verdict, i.analysis.reasons.join('|'), i.analysis.first?.coverage ? [i.analysis.first.coverage.placeholder, i.analysis.first.coverage.blank] : null]) });
      await sleep(300);

      // ── 正例：从顶部点地图到中段、到末端各 REPEAT 次 ──
      for (const target of ['mid', 'end']) {
        const items = [];
        const shotBudget = { count: 0, max: SHOTS };
        for (let n = 0; n < REPEAT; n++) {
          const run = await fx.jump({ target });
          items.push(await finishRun({ fx, shots, run, opts: { target, flushMode: END_FLUSH }, shotKey: `click-${mode}-${target}-${n}`, shotBudget }));
          process.stdout.write(`  ${label} → ${target} ${n + 1}/${REPEAT}: ${items.at(-1).analysis.verdict} ${items.at(-1).analysis.reasons?.join('|') ?? ''}\r`);
        }
        process.stdout.write('\n');
        groups[target] = items;
        groupsAll.push({ mode, target, items });
        const where = target === 'end' ? '末端' : '中段';
        navCheck(`${label}：从顶部点地图到${where} ${REPEAT} 次——首个呈现帧已有目标正文、无合并占位、目标在视口内`, items, { criteria: { spacerMaxPx: NAV_CRITERIA.spacerMaxPx } });
        navCheck(`${label}：点地图到${where}后停手 ${NAV_CRITERIA.anchorMs}–${NAV_CRITERIA.horizonMs} ms 锚点位移 ≤${NAV_CRITERIA.driftMaxPx} px（${REPEAT} 次）`, items, { criteria: { anchorMs: NAV_CRITERIA.anchorMs, horizonMs: NAV_CRITERIA.horizonMs, driftMaxPx: NAV_CRITERIA.driftMaxPx } });
        if (target === 'end') navCheck(`${label}：点地图到末端后末块底边贴齐视口底边（≤${NAV_CRITERIA.flushMaxPx} px）且停手 ${NAV_CRITERIA.horizonMs} ms 内保持——${REPEAT} 次`, items,
          { criteria: { flushMaxPx: NAV_CRITERIA.flushMaxPx, mode: END_FLUSH }, prosePaddingBottom: installed.prosePaddingBottom });
      }

      // ── 拖动：从轨道上部按住拖到末端像素再松开 ──
      const dragRun = await fx.jump({ target: 'end', inputKind: 'drag' });
      const drag = [await finishRun({ fx, shots, run: dragRun, opts: { target: 'end', inputKind: 'drag', flushMode: END_FLUSH }, shotKey: `drag-${mode}`, shotBudget: { count: 0, max: 1 } })];
      groups.drag = drag;
      navCheck(`${label}：拖动地图到末端——松手前最后一动之后的首帧已命中末块、贴底、停手不漂`, drag, { criteria: { flushMaxPx: NAV_CRITERIA.flushMaxPx, mode: END_FLUSH } });

      // ── 立即反向滚轮：落点后立刻在正文上向上滚一笔 ──
      for (const target of ['mid', 'end']) {
        let wheeled = [];
        // 滚轮事件偶发没有落到滚动容器上（CDP 注入的已知现象，位置与内容都不动）：这是输入未送达，重试一次；
        // 重试仍未送达才按证据不足登记——不得判成产品「回漂」，也不得默认通过。
        for (let attempt = 0; attempt < 2; attempt++) {
          const run = await fx.jump({ target, wheel: true });
          wheeled = [await finishRun({ fx, shots, run, opts: { target, wheel: true, flushMode: END_FLUSH }, shotKey: `wheel-${mode}-${target}`, shotBudget: { count: 0, max: 1 } })];
          if (!(wheeled[0].analysis.evidence ?? []).includes('wheel:not-delivered')) break;
          if (attempt === 0) console.log(`  ${label} → wheel-${target} 输入未送达（事件没落到滚动容器），重试一次`);
        }
        groups['wheel-' + target] = wheeled;
        navCheck(`${label}：点地图到${target === 'end' ? '末端' : '中段'}后立即反向滚轮——新输入接管（≥${NAV_CRITERIA.wheelMinMovePx} px）、${target === 'end' ? '贴底取消、' : ''}停手不回漂`, wheeled, { criteria: { wheelMinMovePx: NAV_CRITERIA.wheelMinMovePx, driftMaxPx: NAV_CRITERIA.driftMaxPx } });
      }

      // ── 延迟出图：晚到图片在停手 ~700 ms 后才开始加载，锚点（其后的段落）不得漂 ──
      // 按标记中心的精确比例走地图同一条落位路径（不经鼠标）：要让标记上方的图片落在视口顶之上，整像素的点击做不到
      //（一条轨道像素约合正文一千像素，点到的地址离标记中心最多五百像素，图片就落在视口里——它出图变高时其下内容照常跟着挪）
      // 图片本征尺寸记忆会让同一地址的图第二次出现时从首帧就占住高度（不再迟到）：晚到场景先清空记忆，
    // 清不掉就按证据不足判负，不默认通过
    const forgot = await fx.forgetImageSizes();
    if (!forgot.ok) throw new Error(`晚到场景无法清空图片尺寸记忆：${forgot.reason}`);
    const lateOn = await fx.lateImage('nav-late', 700, true);
      const lateRun = await fx.jump({ target: 'late', inputKind: 'ratio' });
      const lateOff = await fx.lateImage('nav-late', 700, false);
      const late = [await finishRun({ fx, shots, run: lateRun, opts: { target: 'late', inputKind: 'ratio', late: true, flushMode: END_FLUSH }, shotKey: `late-${mode}`, shotBudget: { count: 0, max: 1 } })];
      late[0].lateImage = { on: lateOn, off: lateOff };
      groups.late = late;
      navCheck(`${label}：按比例落到晚到锚点段（标记中心，图片与公式在视口顶之上）后，晚到的图片 / 公式在停手后出图，锚点段 400–${NAV_CRITERIA.horizonMs} ms 位移 ≤${NAV_CRITERIA.driftMaxPx} px`, late, { delayed: lateOff.delayed ?? lateOn.delayed ?? null, criteria: { driftMaxPx: NAV_CRITERIA.driftMaxPx } });

      await fx.stop();
      groupsAll.push({ mode, target: 'drag', items: drag }, { mode, target: 'wheel-mid', items: groups['wheel-mid'] }, { mode, target: 'wheel-end', items: groups['wheel-end'] }, { mode, target: 'late', items: late });
      await sleep(300);
    }
    await shots.stop();
    out.navigation.pixelEvidence = { screencastFrames: shots.count(), shotsDir: path.relative(output, shotsDir),
      note: 'Page.startScreencast 截帧按合成器时间戳对齐输入墙钟，取其后首帧与窗口末帧存档（JPEG）；screencast 逐帧等 ack 会漏帧，截帧不参与首帧裁决。'
        + '首帧是否空白的像素级证据是记录器在该帧布局之后（绘制之前）做的视口命中采样（first.coverage：正文 / 合并占位 / 占位块 / 空白的占比）与同一时刻的几何读数；墨迹占比（ink）仅供人眼复核' };
    out.navigation.hostLoad = hostLoadSummary();
    out.errorsRail = await cdp.evaluate('window.__gate.errors').catch(() => ['evaluate failed']);
    check('地图跳转取证期间无原生脚本错误', out.errorsRail.length === 0, out.errorsRail);
  });
  out.navigation.summary = groupsAll.map(group => ({ mode: group.mode, target: group.target, ...summarizeJumps(group.items) }));
  out.navigation.frameDump = { file: path.relative(output, output + '.nav-frames.json'), runs: frameDump.length };
  writeFrameDump();
  save();
}

try {
  if (only !== 'rail') await withApp(corpus, profileDir('classic'), classicPhase);
} catch (error) {
  out.fatal = String(error?.stack ?? error); check('fatal', false, out.fatal);
}
if (only !== 'classic') {
  try { await railPhase(); }
  catch (error) { out.railFatal = String(error?.stack ?? error); check('地图跳转取证 fatal', false, out.railFatal); }
}
out.finished = new Date().toISOString();
out.verdict = !out.fatal && !out.railFatal && out.checks.length > 0 && out.checks.every(item => item.pass);
save();
console.log(`verdict: ${out.verdict ? 'PASS' : 'FAIL'} → ${output}`);
process.exitCode = out.verdict ? 0 : 1;
