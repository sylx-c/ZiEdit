// gate-batch1-arrow.mjs — batch1 门禁：方向键长按（ArrowDown/ArrowUp 键盘重复模拟）
// 由本地审计脚本 gate-batch1-arrow.mjs 固化而来（只读源）。整备：profile 落 RUN_DIR/profiles/b1arrow；
// verdict=false 时退出码置 1（供 run-all.mjs 汇总）。
// 用法: node tests/gates/gate-batch1-arrow.mjs <corpus.md> <out.json> [holdMs=60000]
// 判据（batch1 键入/选区路径增量化）:
//   hold 期（Down 轮 + Up 轮）零 >50ms 长任务（fail-closed：observer 未注册/数据缺失即 FAIL）；
//   rAF 帧时间 p95 / max 上报（阈值基线由运行时判读，首轮出数）；
//   输入落地：每 500 键抽查 selection 主锚位置变化，未动即 FAIL；
//   局部 PM dispatch 探针 __gatePmProbe segments 上报（真实 EditorView 事务，缺席/安装失败即 FAIL；
//   长按期间零事务、或 EditorView 中途被更换同样 FAIL——探针在场不等于探针在工作）。
// 依赖：gate-lib.mjs（CDP/挂载/聚焦/killChild/PM 测试桥）。
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { RUN_DIR, EXE, PORT, GATE_ENV, GATE_BUDGET, INIT_OBSERVERS, RAF_SAMPLER, PM_VIEW_EXPR, connectCDP, reloadApp, waitTargets, waitMounted, dismissOverlay, switchMdMode, killChild, percentile, waitFor } from './gate-lib.mjs';
import { probeHoldFailures } from './gate-criteria.mjs';

const corpusArg = process.argv[2];
const outFileArg = process.argv[3];
const HOLD_MS = Math.max(5000, parseInt(process.argv[4] || '60000', 10));
if (!corpusArg || !outFileArg) { console.error('用法: node tests/gates/gate-batch1-arrow.mjs <corpus.md> <out.json> [holdMs=60000]'); process.exit(1); }
const corpus = path.resolve(corpusArg);
const outFile = path.resolve(outFileArg);
const webviewDir = path.join(RUN_DIR, 'profiles/b1arrow-' + Date.now());

const out = { build: { exe: EXE, corpus, corpusBytes: fs.statSync(corpus).size, holdMs: HOLD_MS, keyIntervalMs: 30, port: PORT, machine: { platform: process.platform, node: process.version } }, rounds: [] };
const save = () => fs.writeFileSync(outFile, JSON.stringify(out, null, 2));
Object.assign(out.build, { environment: GATE_ENV, budgets: GATE_BUDGET });

const ARROW = { ArrowDown: 40, ArrowUp: 38 };
const arrowKey = async (cdp, name) => {
  const vk = ARROW[name];
  await cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: name, code: name, windowsVirtualKeyCode: vk });
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: name, code: name, windowsVirtualKeyCode: vk });
};

// 只包装当前原生 PM EditorView；记录实际 dispatch，不伪造事务或用 DOM 事件估算。
const INSTALL_PM_PROBE = `(() => {
  const v = ${PM_VIEW_EXPR};
  if (!v || !v.dom.matches('.md-pm-surface .md-prose')) throw new Error('current PM EditorView unavailable');
  const segments = [];
  const original = v.dispatch;
  v.dispatch = function(tr) {
    const before = this.state.selection;
    const segment = { t0: performance.now(), t3: 0, docChanged: !!tr.docChanged,
      selectionSet: !!tr.selectionSet, addToHistory: tr.getMeta('addToHistory') !== false,
      length: tr.steps.length, before: { anchor: before.anchor, head: before.head } };
    segments.push(segment);
    try { return original.call(this, tr); }
    finally {
      const after = this.state.selection;
      segment.t3 = performance.now();
      segment.after = { anchor: after.anchor, head: after.head, type: after.constructor.name,
        node: after.node?.type.name ?? after.$head?.parent.type.name ?? null };
    }
  }.bind(v);
  globalThis.__gatePmProbe = { segments };
  // 被包装的视图单独存放：探针对象每次读数都按值序列化，不能带上 EditorView
  globalThis.__gatePmProbeView = v;
  return true;
})()`;

async function runRound(roundIdx) {
  // 持久 profile：不 rmSync——冷 profile 首启「欢迎」模态会拦截全部键盘（测量环境工件，非产品缺陷），
  // 欢迎标记存 localStorage，保留 profile 即不再弹；驱散循环为兜底（Esc 与遮罩角落点击交替）。
  const rec = { round: roundIdx, kind: roundIdx === 0 ? 'cold' : 'warm' };
  out.rounds.push(rec); save();

  const child = spawn(EXE, [corpus], {
    detached: true, stdio: 'ignore', // 可见窗口：隐藏窗视口测量失真（native-gate-ac36 实证）
    env: { ...process.env, WEBVIEW2_USER_DATA_FOLDER: webviewDir,ZIEDIT_GATE_CONFIG_ROOT:(webviewDir) + '-config' },
  });
  child.unref();
  try {
    const target = await waitTargets(30000);
    const cdp = await connectCDP(target.webSocketDebuggerUrl);
    await cdp.send('Page.enable'); await cdp.send('Runtime.enable');
    await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: INIT_OBSERVERS });
    await reloadApp(cdp);
    await waitMounted(cdp);
    await cdp.evaluate(INIT_OBSERVERS);
    await cdp.evaluate(RAF_SAMPLER);
    await new Promise(r => setTimeout(r, 3000)); // 挂载期异步跑完

    // 冷 profile 首启有「欢迎」模态（localStorage 标记随 webview profile 走）——mask 会拦截全部键盘。
    // 驱散复用 gate-lib dismissOverlay：Esc 优先，兜底点击打遮罩自身——原内联循环的角落 (6,6) 点击
    // 会命中菜单栏打开下拉菜单，方向键从此走菜单导航（活体探针实证，6/7 钉死的量具真凶）。
    const welcomeGone = await dismissOverlay(cdp);
    rec.welcome = { dismissed: welcomeGone }; save();
    if (!welcomeGone) throw new Error('welcome/overlay modal not dismissible — keyboard cannot land (fail-closed)');

    // 统一 PM 即时渲染面：真实菜单切换后，经 shell 测试桥取当前 EditorView，不碰源码 CM 或暂存面。
    await switchMdMode(cdp, '即时渲染');
    await waitFor(cdp, `!!${PM_VIEW_EXPR} && ${PM_VIEW_EXPR}.dom.matches('.md-pm-surface .md-prose')`, 180000);

    // 从文档中部最近的顶层普通段落起步；不绕过表格/公式/代码等原子或结构化块，长按应能穿过它们。
    const base = await cdp.evaluate(`(() => { const v = ${PM_VIEW_EXPR}; if (!v) throw new Error('PM view unavailable'); return { len: v.state.doc.content.size }; })()`);
    const mid = await cdp.evaluate(`(() => {
      const v = ${PM_VIEW_EXPR}; if (!v) throw new Error('PM view unavailable');
      const doc = v.state.doc, middle = doc.content.size / 2, candidates = [];
      doc.forEach((node, offset) => {
        if (node.type.name === 'paragraph' && node.textContent.length > 0) candidates.push({ pos: offset + 1, text: node.textContent.slice(0, 24) });
      });
      if (!candidates.length) throw new Error('no top-level plain paragraph in PM document');
      candidates.sort((a, b) => Math.abs(a.pos - middle) - Math.abs(b.pos - middle));
      const target = candidates[0], TextSelection = v.state.selection.constructor;
      if (typeof TextSelection.create !== 'function') throw new Error('PM text selection constructor unavailable');
      v.dispatch(v.state.tr.setSelection(TextSelection.create(doc, target.pos)).scrollIntoView()); v.focus();
      return { pos: target.pos, block: 'paragraph', text: target.text, len: doc.content.size };
    })()`);
    // 焦点哨兵（fail-closed）：按键开始前 activeElement 必须是 PM contenteditable 根。
    const focus = await cdp.evaluate(`(() => { const v = ${PM_VIEW_EXPR}; if (!v) throw new Error('PM view unavailable'); v.focus(); const ae = document.activeElement; return { ok: ae === v.dom, active: ((ae?.className || '') + ' ' + (ae?.tagName || '')).trim().slice(0, 60) }; })()`);
    rec.focus = { inEditor: focus.ok, activeElement: focus.active }; save();
    if (!focus.ok) throw new Error('editor focus not acquired (activeElement=' + focus.active + ') — keyboard cannot land (fail-closed)');
    const probePresent = await cdp.evaluate(INSTALL_PM_PROBE);
    const pageStart = await cdp.evaluate('Math.round(performance.now())');
    rec.base = { len: base.len, mid }; rec.pageStart = pageStart; rec.probePresent = !!probePresent; save();

    // observer 注册校验（fail-closed）
    const obsOk = await cdp.evaluate(`!!(window.__gate && Array.isArray(window.__gate.longtasks) && Array.isArray(window.__gate.loaf))`);
    if (!obsOk) throw new Error('observer not registered (window.__gate missing)');

    const readGate = async since => {
      const g = await cdp.evaluate('window.__gate');
      const lts = (g?.longtasks || []).filter(x => x.start > since);
      const loaf = (g?.loaf || []).filter(x => x.start > since);
      const snap = await cdp.evaluate(`(globalThis.__gatePmProbe ?? null)`);
      if (!snap || !Array.isArray(snap.segments)) throw new Error('PM transaction probe missing (fail-closed)');
      return { lts, loaf, snap };
    };

    // 稳态安置：中部选区是程序跳转，其 PM NodeView/代码子编辑器首建与滚动安置不属于长按稳态测量窗。
    // 每轮开测前等长任务流静默，且各轮以自身 holdStart 界定测量窗（判据不删、观察者不拆）。
    const quiet = async () => {
      await new Promise(r => setTimeout(r, 1200));
      for (let i = 0; i < 10; i++) {
        const a = await cdp.evaluate('window.__gate.longtasks.length');
        await new Promise(r => setTimeout(r, 800));
        const b = await cdp.evaluate('window.__gate.longtasks.length');
        if (b === a) return;
      }
    };

    // —— 长按模拟：~30ms 间隔 rawKeyDown/keyUp（键盘重复），先 ArrowDown 后 ArrowUp ——
    const holds = [];
    for (const keyName of ['ArrowDown', 'ArrowUp']) {
      await quiet(); // 开测前等安置（首轮）/上轮尾工（次轮）静默
      const t0 = Date.now();
      let keys = 0, lastAnchor = -1, lastHead = -1, lastAnchorChangeKey = -1, anchorChecks = 0, anchorStuck = 0, anchorRests = 0;
      const spots = []; // { key, anchor, head, selectionType, block }
      await cdp.evaluate('window.__rafStart()');
      const holdStart = await cdp.evaluate('Math.round(performance.now())');
      while (Date.now() - t0 < HOLD_MS) {
        await arrowKey(cdp, keyName);
        keys++;
        if (keys % 500 === 0) { // 每 500 键抽查 selection 主锚
          const s = await cdp.evaluate(`(() => {
            const v = ${PM_VIEW_EXPR}; if (!v) throw new Error('PM view unavailable');
            const r = v.state.selection, doc = v.state.doc, Selection = r.constructor;
            const first = Selection.near(doc.resolve(0), 1).head, last = Selection.near(doc.resolve(doc.content.size), -1).head;
            return { anchor: r.anchor, head: r.head, selectionType: r.constructor.name,
              block: r.node?.type.name ?? r.$head?.parent.type.name ?? null,
              atStart: r.head <= first, atEnd: r.head >= last };
          })()`);
          anchorChecks++;
          // 文档首尾的合法停滞（Down 到末行/Up 到首行）记 rests 不记 stuck
          const resting = keyName === 'ArrowDown' ? s.atEnd : s.atStart;
          if (lastAnchor >= 0 && s.anchor === lastAnchor && s.head === lastHead) { if (resting) anchorRests++; else anchorStuck++; } else lastAnchorChangeKey = keys;
          lastAnchor = s.anchor; lastHead = s.head;
          spots.push({ key: keys, ...s });
          rec.progress = { keyName, keys, anchor: s.anchor, head: s.head, block: s.block }; save();
        }
        await new Promise(r => setTimeout(r, 6)); // dispatch 一对 ~24ms，+6ms ≈ 30ms 节奏（CDP 合成 28-30ms/键地板）
      }
      const frameTimes = await cdp.evaluate('window.__rafStop()');
      const { lts, loaf, snap } = await readGate(holdStart);
      const segs = snap?.segments?.filter(s => s.t0 > holdStart) || [];
      // 探针只包装安装时的那个 EditorView：长按期间视图被更换（kernel 重挂）后，新视图的事务不经探针
      const viewUnchanged = await cdp.evaluate(`${PM_VIEW_EXPR} === globalThis.__gatePmProbeView`);
      const segDur = segs.filter(s => s.docChanged).map(s => s.t3 - s.t0).sort((a, b) => a - b);
      holds.push({
        keyName, keys, durationMs: Date.now() - t0, holdStart, viewUnchanged,
        anchors: { checks: anchorChecks, stuck: anchorStuck, rests: anchorRests, lastChangeKey: lastAnchorChangeKey, spots: spots.slice(-3) },
        frameTimes: { n: frameTimes.length, p50: percentile([...frameTimes].sort((a, b) => a - b), 0.5), p95: percentile([...frameTimes].sort((a, b) => a - b), 0.95), max: frameTimes.length ? Math.max(...frameTimes) : 0 },
        longtasks: { count: lts.length, over50: lts.filter(l => l.dur > 50).length, over100: lts.filter(l => l.dur > 100).length, maxDur: lts.length ? Math.max(...lts.map(l => l.dur)) : 0, worst: lts.filter(l => l.dur > 50).slice(-5) },
        overBudget: lts.filter(l => l.dur > GATE_BUDGET.arrowLongtaskMs).length,
        loaf: { count: loaf.length, maxDur: loaf.length ? Math.max(...loaf.map(l => l.dur)) : 0 },
        segments: segs.length ? { n: segs.length, docChanged: segDur.length, p50: percentile(segDur, 0.5), p95: percentile(segDur, 0.95), max: segDur.length ? segDur[segDur.length - 1] : 0 } : null,
      });
      save();
    }

    const finalPos = await cdp.evaluate(`(() => { const v = ${PM_VIEW_EXPR}; if (!v) throw new Error('PM view unavailable'); return { len: v.state.doc.content.size, anchor: v.state.selection.anchor, head: v.state.selection.head }; })()`);
    rec.result = { holds, finalPos, bars: { longtaskMs: GATE_BUDGET.arrowLongtaskMs, anchorCheckEveryKeys: 500 } };

    const reasons = [];
    if (!obsOk) reasons.push('observer missing');
    for (const h of holds) {
      if (h.keys < Math.floor(HOLD_MS / 60)) reasons.push(`${h.keyName}: insufficient keys ${h.keys}`);
      if (h.frameTimes.n < 10) reasons.push(`${h.keyName}: rAF frames missing (${h.frameTimes.n})`);
      if (h.overBudget > 0) reasons.push(`${h.keyName}: longtask>${GATE_BUDGET.arrowLongtaskMs}ms × ${h.overBudget}`);
      if (h.anchors.checks > 0 && h.anchors.stuck === h.anchors.checks && h.anchors.checks >= 2) reasons.push(`${h.keyName}: selection anchor never moved across ${h.anchors.checks} checks`);
      if (h.anchors.checks > 0 && h.anchors.stuck > 0) reasons.push(`${h.keyName}: anchor stuck at ${h.anchors.stuck}/${h.anchors.checks} checks`);
      reasons.push(...probeHoldFailures(h));
    }
    if (finalPos.len !== mid.len) reasons.push(`doc mutated: ${mid.len} -> ${finalPos.len}`);
    rec.failReasons = reasons;
    rec.verdict = reasons.length === 0;
    save();
    await cdp.close();
  } finally {
    await killChild(child);
  }
  return rec;
}

(async () => {
  await runRound(0);
  const rec = out.rounds[0];
  out.summary = {
    down: rec.result?.holds[0] ? { keys: rec.result.holds[0].keys, p95: rec.result.holds[0].frameTimes.p95, max: rec.result.holds[0].frameTimes.max, over50: rec.result.holds[0].longtasks.over50 } : null,
    up: rec.result?.holds[1] ? { keys: rec.result.holds[1].keys, p95: rec.result.holds[1].frameTimes.p95, max: rec.result.holds[1].frameTimes.max, over50: rec.result.holds[1].longtasks.over50 } : null,
    probePresent: rec.probePresent ?? false,
  };
  out.verdict = rec.verdict === true;
  save();
  console.log(JSON.stringify({ verdict: out.verdict, failReasons: rec.failReasons ?? [], summary: out.summary }, null, 2));
  process.exitCode = out.verdict ? 0 : 1;
})().catch(e => { out.fatal = String(e.stack || e); out.verdict = false; save(); console.error(e); process.exit(1); });
