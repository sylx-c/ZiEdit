// native-gate-ac36.mjs — 键入跟手度门禁（5 分钟持续键入 + PM 探针事务分段 + IME/结构键/history 预检）
// 由本地审计脚本 native-gate-ac36.mjs 固化而来（只读源）。整备：CDP/清理改用 ./gate-lib.mjs（同口径抽取源），
// exe 走 ZIEDIT_GATE_EXE/RUN_DIR 约定；verdict=false 时退出码置 1（供 run-all.mjs 汇总）。
// 用法: node tests/gates/native-gate-ac36.mjs <corpus.md> <out.json> [rounds=3] [durationMs=300000] [--perf]
//   --perf（或环境变量 AC36_PERF=1）：跳过诊断注入与全部逐句 checkpoint（Enter 直接 enterKey、Tab 直发），
//   保留修正聚焦协议/INIT 观测/PM 探针/分相统计/轮末键序检查与 finalMarkers；仅此模式的计时可作放行依据。
// 判据（release 构建，冷热 rounds 轮取中位）:
//   键入事务分段（t3-t0，docChanged）p95 ≤ 40ms（密集语料分档；16ms 保留为长期目标）；单尾 max ≤ 50ms；输入期无 >100ms 长任务；
//   PM 写作预检：真实 CDP IME、结构键位与 undo/redo 必须通过，且在计时开始前恢复原 PM 文档。
// 依赖：本文件局部 PM 探针（EditorView.dispatch/updateState 分段；__ZIEDIT_PM_PERF_DATA__ 快照）。
//   探针只包装安装时的那个 EditorView：每次读数与轮末核对当前视图仍是它（generation 与实例都对得上），视图中途重挂即判负，
//   不拿重挂前的半截样本出分位。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { RUN_DIR, EXE, INIT_OBSERVERS, PM_VIEW_EXPR, connectCDP, reloadApp, waitTargets, waitMounted, killChild, percentile, median, switchMdMode, waitFor, sleep } from '../gate-lib.mjs';
import { readPmProbeBinding, pmProbeBindingProblem } from '../gate-criteria.mjs';

const corpusArg = process.argv[2];
const outFileArg = process.argv[3];
const ROUNDS = Math.max(1, parseInt(process.argv[4] || '3', 10));
const durationArg = parseInt(process.argv[5] || '', 10);
const TYPING_MS = Number.isFinite(durationArg) && durationArg > 0 ? durationArg : 5 * 60 * 1000;
// --perf / AC36_PERF=1：无诊断计时模式（计时放行口径）；默认保留诊断采样（计时仅诊断参考）。
const PERF = process.argv.includes('--perf') || process.env.AC36_PERF === '1';
if (!corpusArg || !outFileArg) { console.error('用法: node tests/gates/native-gate-ac36.mjs <corpus.md> <out.json> [rounds] [durationMs] [--perf]'); process.exit(1); }
const outFile = path.resolve(outFileArg);
const corpus = path.resolve(corpusArg);
const webviewDir = path.join(RUN_DIR, 'profiles/ac36-' + Date.now());

const FOCUS_PROTOCOL = 'close-open-menu-click-only-when-editor-unfocused-visible-intersection-settle-100ms-then-original-document-end-selection';
const out = { protocol: PERF
  ? { focus: FOCUS_PROTOCOL, diagnostics: false, timing: 'perf-no-diagnostic-sampling' }
  : { focus: FOCUS_PROTOCOL, diagnostics: true, timing: 'diagnostic-sampling-not-performance-acceptance' },
  build: { exe: EXE, sha256: crypto.createHash('sha256').update(fs.readFileSync(EXE)).digest('hex'), corpus, corpusBytes: fs.statSync(corpus).size, typingMs: TYPING_MS, rounds: ROUNDS, machine: { platform: process.platform, node: process.version } }, rounds: [] };
const save = () => fs.writeFileSync(outFile, JSON.stringify(out, null, 2));

// 诊断仅观察现有输入；不改变节奏、焦点或选区，不替代未采样的性能基线。
function installInputDiagnostics() {
  const ids = new WeakMap(); let nextId = 0;
  const identity = value => { if (!ids.has(value)) ids.set(value, ++nextId); return ids.get(value); };
  const describe = element => element ? { tag: element.tagName, id: element.id, className: String(element.className).slice(0, 160),
    connected: element.isConnected, table: !!element.closest('table'), editorId: element.closest('.md-prose') ? identity(element.closest('.md-prose')) : null } : null;
  const selection = view => {
    if (!view?.dom?.isConnected) return null;
    const { state } = view, { anchor, head, $head } = state.selection;
    let context = '';
    try { context = state.doc.textBetween(Math.max(0, head - 70), Math.min(state.doc.content.size, head + 70), '\n', '\ufffc'); } catch {}
    return { editorId: identity(view.dom), connected: view.dom.isConnected, hasFocus: view.hasFocus(), docLength: state.doc.content.size,
      anchor, head, selectionType: state.selection.constructor.name, block: $head?.parent.type.name ?? null,
      blockOffset: $head?.parentOffset ?? null, contextFrom: Math.max(0, head - 70), context };
  };
  const snapshot = () => {
    const mainView = window.__zieditTest?.getMarkdownSurface?.()?.kernel?.view;
    const active = document.activeElement;
    return { time: performance.now(), documentHasFocus: document.hasFocus(), active: describe(active),
      main: selection(mainView), activeEditor: mainView?.dom.contains(active) ? selection(mainView) : null,
      editors: [...document.querySelectorAll('.md-prose')].map(e => describe(e)), domSelection: (() => { const s = document.getSelection();
        return s ? { anchor: describe(s.anchorNode?.parentElement), anchorOffset: s.anchorOffset,
          focus: describe(s.focusNode?.parentElement), focusOffset: s.focusOffset } : null; })() };
  };
  const events = []; let droppedEvents = 0;
  for (const name of ['focusin', 'focusout', 'selectionchange']) document.addEventListener(name, event => {
    if (events.length >= 256) { events.shift(); droppedEvents++; }
    events.push({ event: name, target: describe(event.target instanceof Element ? event.target : null), ...snapshot() });
  }, true);
  for (const name of ['focus', 'blur']) window.addEventListener(name, () => {
    if (events.length >= 256) { events.shift(); droppedEvents++; }
    events.push({ event: 'window.' + name, ...snapshot() });
  });
  window.__ac36Diagnostics = { snapshot, drain: () => ({ events: events.splice(0), droppedEvents }) };
}

const key = async (cdp, ch) => {
  const code = ch.length === 1 && /[a-z]/i.test(ch) ? 'Key' + ch.toUpperCase() : 'Unidentified';
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: ch, code, text: ch });
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: ch, code });
};
const enterKey = async (cdp) => {
  await cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
};
const chordKey = async (cdp, key, code, vk, modifiers) => {
  await cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key, code, windowsVirtualKeyCode: vk, modifiers });
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key, code, windowsVirtualKeyCode: vk, modifiers });
};

// 局部浏览器探针：只包装当前真实 PM EditorView，t0/t3 为 dispatch 边界，t1/t2 为 updateState 边界。
function installPmPerfProbe() {
  const view = window.__zieditTest?.getMarkdownSurface?.()?.kernel?.view;
  if (!view?.dom?.matches('.md-pm-surface .md-prose')) throw new Error('current PM EditorView unavailable');
  const data = { segments: [], events: [], viewGeneration: window.__zieditTest.getMarkdownSurface().kernel.generation };
  // 被包装的视图单独存放：data 每次读数都按值序列化，不能带上 EditorView。读数时核对当前视图仍是它。
  globalThis.__ZIEDIT_PM_PERF_VIEW__ = view;
  const dispatch = view.dispatch, updateState = view.updateState, stack = [];
  view.updateState = function(state) {
    const segment = stack[stack.length - 1];
    if (segment && segment.t1 == null) segment.t1 = performance.now();
    try { return updateState.call(this, state); }
    finally { if (segment && segment.t1 != null) segment.t2 = performance.now(); }
  };
  view.dispatch = function(tr) {
    const segment = { t0: performance.now(), t1: null, t2: null, t3: null, docChanged: !!tr.docChanged,
      length: tr.steps.length, selectionSet: !!tr.selectionSet, addToHistory: tr.getMeta('addToHistory') !== false,
      uiEvent: tr.getMeta('uiEvent') ?? null, inputType: tr.getMeta('inputType') ?? null, error: null };
    data.segments.push(segment); stack.push(segment);
    try { return dispatch.call(this, tr); }
    catch (error) { segment.error = String(error?.message || error); throw error; }
    finally { segment.t3 = performance.now(); stack.pop(); }
  }.bind(view);
  for (const name of ['compositionstart', 'compositionupdate', 'compositionend', 'beforeinput']) view.dom.addEventListener(name, event => {
    if (data.events.length >= 512) data.events.shift();
    data.events.push({ time: performance.now(), event: name, inputType: event.inputType ?? null,
      data: typeof event.data === 'string' ? event.data.slice(0, 40) : null, composing: view.composing });
  }, true);
  globalThis.__ZIEDIT_PM_PERF_DATA__ = data;
  globalThis.__ZIEDIT_PM_PERF__ = true;
  return Math.floor(performance.now()) - 1;
}

// 写作自证走真实 CDP 输入与 PM 事务；所有变更在性能窗前经原生 history 逐步撤销，doc.eq 原文才继续。
async function runPmPreflight(cdp) {
  await cdp.evaluate(`(() => {
    const v = ${PM_VIEW_EXPR}; if (!v) throw new Error('PM view unavailable for writing preflight');
    const state = { original: v.state.doc, events: [] }, abort = new AbortController();
    window.__ac36Preflight = state; window.__ac36PreflightAbort = abort;
    for (const name of ['compositionstart', 'compositionupdate', 'compositionend', 'beforeinput']) v.dom.addEventListener(name, event => {
      state.events.push({ event: name, inputType: event.inputType ?? null, data: typeof event.data === 'string' ? event.data : null });
    }, { capture: true, signal: abort.signal });
    const end = v.state.doc.content.size, paragraph = v.state.schema.nodes.paragraph.create();
    const tr = v.state.tr.insert(end, paragraph), Selection = v.state.selection.constructor;
    const selection = Selection.near(tr.doc.resolve(end + 1), 1);
    v.dispatch(tr.setSelection(selection)); v.focus();
    if (document.activeElement !== v.dom) throw new Error('PM preflight focus not acquired');
  })()`);
  await cdp.send('Input.imeSetComposition', { text: '拼', selectionStart: 1, selectionEnd: 1 });
  await sleep(60);
  await cdp.send('Input.insertText', { text: '拼' });
  await sleep(120);
  const snapshot = () => cdp.evaluate(`(() => {
    const v = ${PM_VIEW_EXPR}, s = v?.state.selection; if (!v || !s) throw new Error('PM preflight selection missing');
    let listDepth = 0; for (let d = s.$head.depth; d > 0; d--) if (['bullet_list','ordered_list','list_item','task_item'].includes(s.$head.node(d).type.name)) listDepth++;
    return { len: v.state.doc.content.size, head: s.head, depth: s.$head.depth, listDepth,
      block: s.$head.parent.type.name, hasIme: v.state.doc.textContent.includes('拼'), events: window.__ac36Preflight.events.slice() };
  })()`);
  const ime = await snapshot();
  if (!ime.hasIme || !ime.events.some(e => e.event === 'compositionstart') || !ime.events.some(e => e.event === 'compositionend')) {
    throw new Error('IME composition did not land through the real PM surface: ' + JSON.stringify(ime));
  }
  await enterKey(cdp); await sleep(60);
  await key(cdp, '-'); await sleep(40); await key(cdp, ' '); await sleep(100);
  const list = await snapshot();
  if (list.listDepth < 2) throw new Error('list input rule did not produce a PM list: ' + JSON.stringify(list));
  await key(cdp, '项'); await sleep(40); await enterKey(cdp); await sleep(60);
  const beforeTab = await snapshot();
  await chordKey(cdp, 'Tab', 'Tab', 9, 0); await sleep(80);
  const nested = await snapshot();
  if (nested.listDepth <= beforeTab.listDepth || nested.len === beforeTab.len) throw new Error('Tab did not indent the PM list item');
  await chordKey(cdp, 'Tab', 'Tab', 9, 8); await sleep(80);
  const lifted = await snapshot();
  if (lifted.listDepth >= nested.listDepth) throw new Error('Shift-Tab did not lift the PM list item');
  await chordKey(cdp, 'Backspace', 'Backspace', 8, 0); await sleep(80);
  const structural = await snapshot();
  // 求值结果按值回传：赋值表达式会把整棵文档节点交给 CDP 序列化（报「引用链过长」），这里只回一个布尔
  await cdp.evaluate(`(() => { window.__ac36Preflight.postStructure = ${PM_VIEW_EXPR}.state.doc; return true; })()`);
  await chordKey(cdp, 'z', 'KeyZ', 90, 2); await sleep(80);
  const undo = await cdp.evaluate(`(() => { const s = window.__ac36Preflight, v = ${PM_VIEW_EXPR}; return !v.state.doc.eq(s.postStructure); })()`);
  if (!undo) throw new Error('Ctrl+Z did not undo the structural PM transaction');
  await chordKey(cdp, 'z', 'KeyZ', 90, 10); await sleep(80);
  const redo = await cdp.evaluate(`(() => { const s = window.__ac36Preflight, v = ${PM_VIEW_EXPR}; return v.state.doc.eq(s.postStructure); })()`);
  if (!redo) throw new Error('Ctrl+Shift+Z did not redo the structural PM transaction');
  let undoSteps = 0, restored = false;
  for (; undoSteps < 64; undoSteps++) {
    restored = await cdp.evaluate(`(() => { const s = window.__ac36Preflight, v = ${PM_VIEW_EXPR}; return v.state.doc.eq(s.original); })()`);
    if (restored) break;
    await chordKey(cdp, 'z', 'KeyZ', 90, 2); await sleep(35);
  }
  if (!restored) restored = await cdp.evaluate(`(() => { const s = window.__ac36Preflight, v = ${PM_VIEW_EXPR}; return v.state.doc.eq(s.original); })()`);
  if (!restored) throw new Error('PM history did not restore the original document within 64 undo steps');
  const events = await cdp.evaluate(`window.__ac36Preflight.events.slice()`);
  await cdp.evaluate(`(() => { window.__ac36PreflightAbort.abort(); delete window.__ac36PreflightAbort; delete window.__ac36Preflight; })()`);
  return { ok: true, ime: { landed: ime.hasIme, events: ime.events }, structure: { list, beforeTab, nested, lifted, afterBackspace: structural },
    history: { undo, redo, restoreUndoSteps: undoSteps, restored }, events };
}

// 仅在原有逐句重新聚焦阶段使用；不在键入中修正光标。
// PM DOM 覆盖完整大文档，top 可为百万负值，点击点必须取当前 .md-pm-scroll 可见交集。
async function focusForWriting(cdp) {
  if (await cdp.evaluate(`!!document.querySelector('.menu-item.open,.ctx-menu')`)) {
    await cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
    await sleep(100);
  }
  const needsClick = await cdp.evaluate(`(() => { const v = ${PM_VIEW_EXPR}; if (!v) throw new Error('main PM editor missing'); return !v.hasFocus(); })()`);
  if (needsClick) {
    const point = await cdp.evaluate(`(() => {
      const v = ${PM_VIEW_EXPR}, e = v?.dom, s = e?.closest('.md-pm-scroll');
      if (!v || !e || !s) throw new Error('main PM editor missing');
      const r = e.getBoundingClientRect(), sr = s.getBoundingClientRect();
      const left = Math.max(0, r.left, sr.left), right = Math.min(innerWidth, r.right, sr.right);
      const top = Math.max(0, r.top, sr.top), bottom = Math.min(innerHeight, r.bottom, sr.bottom);
      if (right - left < 4 || bottom - top < 4) throw new Error('main PM editor has no visible click target');
      const x = Math.min(left + 40, right - 2), y = Math.min(top + 40, bottom - 2);
      const hit = document.elementFromPoint(x, y);
      if (!hit || !e.contains(hit)) throw new Error('click target is outside main PM editor');
      return { x, y, target: hit.className };
    })()`);
    await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: point.x, y: point.y, button: 'left', clickCount: 1 });
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: point.x, y: point.y, button: 'left', clickCount: 1 });
    await sleep(100);
  }
  return cdp.evaluate(`(() => {
    const v = ${PM_VIEW_EXPR}; if (!v) throw new Error('main PM editor missing');
    const Selection = v.state.selection.constructor;
    let selection = Selection.near(v.state.doc.resolve(v.state.doc.content.size), -1), appendedParagraph = false;
    let atomic = !!selection.node || !selection.$cursor;
    for (let d = selection.$head.depth; d > 0 && !atomic; d--) {
      if (['table','code_block','math_block','mermaid_block'].includes(selection.$head.node(d).type.name)) atomic = true;
    }
    if (atomic) {
      const end = v.state.doc.content.size, paragraph = v.state.schema.nodes.paragraph.create();
      const tr = v.state.tr.insert(end, paragraph);
      selection = Selection.near(tr.doc.resolve(end + 1), 1);
      v.dispatch(tr.setSelection(selection)); appendedParagraph = true;
    } else v.dispatch(v.state.tr.setSelection(selection));
    v.focus();
    return { len: v.state.doc.content.size, pos: selection.head, appendedParagraph, keptFocus: !${needsClick} };
  })()`);
}

async function runRound(roundIdx) {
  const cold = roundIdx === 0;
  if (cold) fs.rmSync(webviewDir, { recursive: true, force: true });
  const rec = { round: roundIdx, kind: cold ? 'cold' : 'warm' };
  out.rounds.push(rec); save();

  const child = spawn(EXE, [corpus], {
    detached: true, stdio: 'ignore', // 可见窗口：隐藏窗 getBoundingClientRect 归零会破坏编辑器视口测量且焦点不可靠
    env: { ...process.env, WEBVIEW2_USER_DATA_FOLDER: webviewDir,ZIEDIT_GATE_CONFIG_ROOT:(webviewDir) + '-config' },
  });
  child.unref();
  try {
    const target = await waitTargets(30000);
    const cdp = await connectCDP(target.webSocketDebuggerUrl);
    await cdp.send('Page.enable'); await cdp.send('Runtime.enable');
    // shellBridge 在应用模块求值时捕获；首文档预置后重载，再等待真实文档挂载。
    await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: INIT_OBSERVERS });
    await reloadApp(cdp);
    await waitMounted(cdp);
    await switchMdMode(cdp, '即时渲染');
    await waitFor(cdp, `window.__zieditTest?.getMarkdownSurface?.()?.kernel?.mode === 'wysiwyg' && !!${PM_VIEW_EXPR}?.dom.matches('.md-pm-surface .md-prose')`, 180000);
    await cdp.evaluate(INIT_OBSERVERS);
    await new Promise(r => setTimeout(r, 3000)); // 挂载期异步（公式/图表/预热）跑完

    const base = await focusForWriting(cdp);
    rec.preflight = await runPmPreflight(cdp);
    const restoredBase = await focusForWriting(cdp);
    if (restoredBase.len !== base.len) throw new Error(`PM preflight changed base document length: ${base.len} -> ${restoredBase.len}`);

    // 在局部 PM 探针开启/首字符注入前定界；预检事务不进入性能样本。
    const pageStart = await cdp.evaluate(`(${installPmPerfProbe.toString()})()`);
    rec.base = base; rec.pageStart = pageStart; save();

    // —— 5 分钟持续键入（拟真节奏：字符间 90–150ms，句间 ~1.4s>300ms 防抖，逐句触发标题更新路径）——
    const segMap = new Map(); const ltMap = new Map();
    let loafKeep = [], pmEvents = [];
    // 探针只包装安装时的那个 EditorView；视图中途重挂（切标签、热刷新等触发 kernel.mount）后事务不再经过探针，
    // 样本静默停在前半段而探针对象仍在。每次读数与轮末都核对仍是同一视图，否则当场判负，不拿半截样本出分位。
    const assertProbeBound = async () => {
      const binding = await cdp.evaluate(`(${readPmProbeBinding.toString()})()`);
      const problem = pmProbeBindingProblem(binding);
      if (problem) throw new Error(problem);
      return binding;
    };
    const readProbe = async () => {
      await assertProbeBound();
      const snap = await cdp.evaluate(`(globalThis.__ZIEDIT_PM_PERF_DATA__ ?? null)`);
      if (!snap || !Array.isArray(snap.segments)) throw new Error('PM transaction probe missing (fail-closed)');
      for (const s of snap.segments) { if (s.t0 > pageStart) segMap.set(s.t0 + ':' + s.length, s); }
      pmEvents = snap.events.slice();
      const g = await cdp.evaluate('window.__gate');
      for (const lt of g.longtasks) { if (lt.start > pageStart) ltMap.set(lt.start + ':' + lt.dur, lt); }
      loafKeep = g.loaf.filter(x => x.start > pageStart).slice(-40);
      const v = await cdp.evaluate(`${PM_VIEW_EXPR}.state.doc.content.size`);
      rec.progress = { docLen: v, segs: segMap.size, pmEvents: pmEvents.length, longtasks: ltMap.size }; save();
    };

    const t0 = Date.now();
    let sentence = 0;
    if (!PERF) {
      await cdp.evaluate(`(${installInputDiagnostics.toString()})()`);
      rec.inputDiagnostics = { scope: 'MD-06 observation; extra CDP reads and event sampling may affect timing; no caret correction added',
        limits: { checkpoints: 2048, events: 4096, pageEvents: 256 }, checkpoints: [], events: [], droppedCheckpoints: 0, droppedEvents: 0, pageDroppedEvents: 0 };
    }
    // --perf：checkpoint 为空操作——零额外 CDP 往返，Enter/Tab 与逐句节奏同原门禁直发。
    const checkpoint = PERF ? async () => {} : async stage => {
      const sample = await cdp.evaluate(`(() => { const d = window.__ac36Diagnostics, snap = d.snapshot();
        const v = ${PM_VIEW_EXPR};
        const doc = v?.state.doc.textContent ?? ''; return { ...snap, ...d.drain(), markerPosition: doc.indexOf('z${sentence}x'),
          previousMarkerPosition: doc.indexOf('z${sentence - 1}x') }; })()`);
      const { events, droppedEvents, ...state } = sample, trace = rec.inputDiagnostics;
      if (trace.checkpoints.length >= trace.limits.checkpoints) { trace.checkpoints.shift(); trace.droppedCheckpoints++; }
      trace.checkpoints.push({ sentence, stage, ...state });
      trace.events.push(...events);
      if (trace.events.length > trace.limits.events) { const count = trace.events.length - trace.limits.events;
        trace.events.splice(0, count); trace.droppedEvents += count; }
      trace.pageDroppedEvents = droppedEvents;
    };
    const diagnosticEnter = async () => { await checkpoint('before-enter'); await enterKey(cdp); await checkpoint('after-enter'); };
    const focusAgain = async () => {
      await checkpoint('before-refocus');
      await focusForWriting(cdp);
      await checkpoint('after-refocus');
    };
    // 多面覆盖：散文 ×2、列表续写、代码围栏、表格（表头建表+格内键入+Tab 跨格）。
    // 每模式后强制重锚焦点回主视图（表格格编辑器会吞掉后续键入——实测焦点被困后整轮测量被污染）；
    // 每行嵌入 zN 序号标记 + 按句时间窗分桶，分面出数。
    const typeLine = async (text) => { for (const ch of text) { await key(cdp, ch); await new Promise(r => setTimeout(r, 90 + Math.floor(Math.random() * 60))); } await checkpoint('after-type-line'); };
    const sentenceWindows = [];
    while (Date.now() - t0 < TYPING_MS) {
      sentence++;
      const n = sentence, marker = `z${n}x`, pattern = n % 5;
      await checkpoint('sentence-start');
      const wStart = await cdp.evaluate('Math.round(performance.now())');
      if (pattern === 3) { // 围栏：```js + Enter 建块 + 代码行 + Enter + Mod-Enter（PM 实际退出键）
        await typeLine('```js');
        await diagnosticEnter(); await new Promise(r => setTimeout(r, 300));
        await typeLine(`const v${n} = ${n}; // ${marker}`);
        await diagnosticEnter(); await new Promise(r => setTimeout(r, 250));
        await checkpoint('before-mod-enter'); await chordKey(cdp, 'Enter', 'Enter', 13, 2); await checkpoint('after-mod-enter');
        await new Promise(r => setTimeout(r, 250));
      } else if (pattern === 4) { // 表格：完整表头 + Enter(建表入格) + 格内键入 + Tab + 第二格 + Enter(提交)
        await typeLine(`| 头A${n} | 头B |`);
        await diagnosticEnter(); await new Promise(r => setTimeout(r, 350));
        await typeLine(`值${marker}`);
        await checkpoint('before-tab');
        await cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 });
        await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 });
        await checkpoint('after-tab');
        await new Promise(r => setTimeout(r, 250));
        await typeLine(`二${n}`);
        await diagnosticEnter(); await new Promise(r => setTimeout(r, 250));
      } else if (pattern === 2) { // 列表续写
        await typeLine(`- 列表项${marker} 持续键入`);
        await diagnosticEnter();
      } else { // 散文
        await typeLine(`第${n}句 性能门禁持续键入 ZiEdit ac36 ${marker}。`);
        await diagnosticEnter();
      }
      await checkpoint('sentence-end');
      const wEnd = await cdp.evaluate('Math.round(performance.now())');
      sentenceWindows.push({ n, surface: ['prose', 'prose', 'list', 'fence', 'table'][pattern], start: wStart, end: wEnd });
      await focusAgain(); // 重锚：模式（尤其表格格）可能吞焦点，逐句回收
      save();
      await new Promise(r => setTimeout(r, 1200));
      if (n <= 3 || n % 5 === 0) {
        const len = await cdp.evaluate(`${PM_VIEW_EXPR}.state.doc.content.size`);
        if (n <= 3 && len === base.len) await focusAgain();
        else if (n % 5 === 0) await readProbe();
      }
    }
    await new Promise(r => setTimeout(r, 2000)); // 收尾防抖（最后一次 reportHeadings）
    await checkpoint('settled');
    await readProbe();
    rec.pmProbeBinding = await assertProbeBound(); // 轮末复核：末段样本也必须来自被包装的那个视图

    // —— 汇总与判据（fail-closed：输入未落地/样本不足/序号断裂即败）——
    const finalLen = await cdp.evaluate(`${PM_VIEW_EXPR}.state.doc.content.size`);
    const tail = await cdp.evaluate(`${PM_VIEW_EXPR}.state.doc.textContent.slice(-80)`);
    const sequence = await cdp.evaluate(`(() => { const doc = ${PM_VIEW_EXPR}.state.doc.textContent; const ns = [...doc.matchAll(/z(\\d+)x/g)].map(m => +m[1]); let ok = ns.length > 0; for (let i = 1; i < ns.length; i++) if (ns[i] !== ns[i-1] + 1) ok = false; return { count: ns.length, last: ns[ns.length-1] || 0, ordered: ok }; })()`);
    // 轮末键序定位表：position 是真实 PM 文档位置，不用扁平文本下标或 CM 行号替代。
    const finalMarkers = await cdp.evaluate(`(() => {
      const doc = ${PM_VIEW_EXPR}.state.doc, markers = [];
      doc.descendants((node, pos) => {
        if (!node.isText) return true;
        for (const m of node.text.matchAll(/z(\\d+)x/g)) {
          const position = pos + m.index, $at = doc.resolve(position), containers = [];
          for (let d = $at.depth; d > 0; d--) containers.push($at.node(d).type.name);
          markers.push({ n: +m[1], position, block: $at.parent.type.name, blockOffset: $at.parentOffset, containers });
        }
        return true;
      });
      return markers;
    })()`);
    if (PERF) rec.finalMarkers = finalMarkers; else rec.inputDiagnostics.finalMarkers = finalMarkers;
    const changedSegs = [...segMap.values()].filter(s => s.docChanged);
    const invalidSegments = changedSegs.filter(s => ![s.t0, s.t1, s.t2, s.t3].every(Number.isFinite) || !(s.t0 <= s.t1 && s.t1 <= s.t2 && s.t2 <= s.t3));
    const durations = changedSegs.map(s => s.t3 - s.t0).filter(Number.isFinite).sort((a, b) => a - b);
    const phaseMed = (pick) => { const vs = changedSegs.map(pick).filter(Number.isFinite).sort((a, b) => a - b); return vs.length ? vs[Math.floor(vs.length / 2)] : 0; };
    // 分面统计：按句时间窗把事务分桶到 散文/列表/围栏/表格（表格含格提交同步重事务）
    const bySurface = { prose: [], list: [], fence: [], table: [], unbinned: [] };
    for (const s of changedSegs) {
      const w = sentenceWindows.find(win => s.t0 >= win.start && s.t0 <= win.end);
      (w ? bySurface[w.surface] : bySurface.unbinned).push(s.t3 - s.t0);
    }
    const surfaceStats = {};
    for (const [name, ds] of Object.entries(bySurface)) {
      ds.sort((a, b) => a - b);
      surfaceStats[name] = { n: ds.length, p50: percentile(ds, 0.5), p95: percentile(ds, 0.95), max: ds.length ? ds[ds.length - 1] : 0 };
    }
    const longtasks = [...ltMap.values()].sort((a, b) => a.dur - b.dur);
    const breaches = longtasks.filter(lt => lt.dur > 100);
    rec.result = {
      sentencesTyped: sentence, baseLen: base.len, finalLen, tail, sequence,
      markerSurfaces: {
        list: finalMarkers.filter(m => m.containers.some(t => ['bullet_list','ordered_list','list_item','task_item'].includes(t))).length,
        fence: finalMarkers.filter(m => m.containers.includes('code_block')).length,
        table: finalMarkers.filter(m => m.containers.includes('table')).length,
      },
      segments: { total: segMap.size, docChanged: durations.length, p50: percentile(durations, 0.5), p95: percentile(durations, 0.95), max: durations.length ? durations[durations.length - 1] : 0 },
      surfaces: surfaceStats,
      phases: { stateApplyAndPluginDispatch: phaseMed(s => s.t1 - s.t0), viewUpdate: phaseMed(s => s.t2 - s.t1), postViewCallbacks: phaseMed(s => s.t3 - s.t2) },
      longtasks: { count: longtasks.length, over100ms: breaches.length, maxDur: longtasks.length ? longtasks[longtasks.length - 1].dur : 0, worst: breaches.slice(-5) },
      loafTail: loafKeep.slice(-10),
      pmInputEvents: pmEvents,
      sentenceWindows: sentenceWindows.map(w => ({ n: w.n, surface: w.surface, start: Math.round(w.start), end: Math.round(w.end) })),
      inputLanded: finalLen > base.len,
      // 密集键入 P95 40ms（密集语料分档）；16ms 为长期目标。max/长任务/样本数不变。
      bars: { p95: 40, max: 50, longtaskMs: 100, minSamples: 100 },
    };
    const reasons = [];
    if (rec.preflight?.ok !== true) reasons.push('PM IME/structure/history preflight missing or failed');
    if (invalidSegments.length > 0) reasons.push(`invalid PM transaction segments × ${invalidSegments.length}`);
    const dispatchErrors = [...segMap.values()].filter(s => s.error);
    if (dispatchErrors.length > 0) reasons.push(`PM dispatch errors × ${dispatchErrors.length}: ${dispatchErrors[0].error}`);
    if (!rec.result.inputLanded) reasons.push('input not landed');
    if (!sequence || !sequence.ordered || sequence.count < sentence) reasons.push(`sequence broken: ${JSON.stringify(sequence)} / typed ${sentence}`);
    if (sentence >= 2 && rec.result.markerSurfaces.list < 1) reasons.push('list markers did not land in a PM list');
    if (sentence >= 3 && rec.result.markerSurfaces.fence < 1) reasons.push('fence markers did not land in a PM code_block');
    if (sentence >= 4 && rec.result.markerSurfaces.table < 1) reasons.push('table markers did not land in a PM table');
    if (rec.result.segments.docChanged < 100) reasons.push(`insufficient samples: ${rec.result.segments.docChanged}`);
    if (rec.result.segments.p95 > 40) reasons.push(`p95 ${rec.result.segments.p95} > 40`);
    if (rec.result.segments.max > 50) reasons.push(`max ${rec.result.segments.max} > 50`);
    if (rec.result.longtasks.over100ms > 0) reasons.push(`longtask>100ms × ${rec.result.longtasks.over100ms}`);
    rec.failReasons = reasons;
    rec.verdict = reasons.length === 0;
    rec.pmProbe = { source: 'current EditorView.dispatch/updateState', invalidSegments: invalidSegments.length, dispatchErrors: dispatchErrors.length };
    save();
    await cdp.close();
  } finally {
    await killChild(child);
  }
  return rec;
}

(async () => {
  for (let i = 0; i < ROUNDS; i++) await runRound(i);
  const ok = out.rounds.filter(r => r.verdict);
  out.summary = {
    roundsPassed: `${ok.length}/${out.rounds.length}`,
    medianP95: median(out.rounds.map(r => r.result?.segments.p95 ?? 0)),
    medianMax: median(out.rounds.map(r => r.result?.segments.max ?? 0)),
    totalOver100msLongtasks: out.rounds.reduce((a, r) => a + (r.result?.longtasks.over100ms ?? 0), 0),
    preflightsPassed: `${out.rounds.filter(r => r.preflight?.ok === true).length}/${out.rounds.length}`,
    pmTransactionSegments: out.rounds.reduce((a, r) => a + (r.result?.segments.docChanged ?? 0), 0),
  };
  out.verdict = ok.length === out.rounds.length;
  save();
  console.log(JSON.stringify({ verdict: out.verdict, summary: out.summary, rounds: out.rounds.map(r => ({ kind: r.kind, verdict: r.verdict, p95: r.result?.segments.p95, max: r.result?.segments.max, over100: r.result?.longtasks.over100ms, pmProbe: r.pmProbe })) }, null, 2));
  process.exitCode = out.verdict ? 0 : 1;
})().catch(e => { out.fatal = String(e.stack || e); out.verdict = false; save(); console.error(e); process.exit(1); });
