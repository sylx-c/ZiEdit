// gate-walk-f.mjs — 「F 类：三面一致 × 四主题逐组合」矩阵门禁
// 三形态：源码 edit / 渲染预览 md / 即时渲染 wysiwyg；后两者共用统一 ProseMirror 内核。
// 用法: node tests/gates/gate-walk-f.mjs <corpus.md> <out.json>
// 语料校验：$$ ≥10 且表格分隔行 |--- ≥10；另加 ≤4MiB PM 准入闸（src/common/mode.ts WYSIWYG_LIMIT）。
// 判据（fail-closed，逐条 verdict/reasons）：
//  1) 12/12 组合挂载成功且全程零 JS error（window.__gate.errors，INIT_OBSERVERS 口径）；
//  2) 同一形态跨 4 主题：块级几何序列完全一致（块数相等 + 逐块 top/height 差 ≤1px，tag/cls/hash 不变）；
//  3) 每形态首个主题组合截屏存在且 >10KiB（仅粗判非空白/非纯色，最终观感以人看截图为准）。
// 跨形态一致性只出数据不下 pass/fail——三面语义差异由人判读。
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { RUN_DIR, EXE, PORT, GATE_ENV, GATE_BUDGET, INIT_OBSERVERS, PM_VIEW_EXPR,
  connectCDP, reloadApp, waitTargets, waitMounted, waitFor, dismissOverlay, switchMdMode, killChild } from './gate-lib.mjs';

const corpusArg = process.argv[2];
const outFileArg = process.argv[3];
if (!corpusArg || !outFileArg) { console.error('用法: node tests/gates/gate-walk-f.mjs <corpus.md> <out.json>'); process.exit(1); }
const corpus = path.resolve(corpusArg);
const outFile = path.resolve(outFileArg);
const webviewDir = path.join(RUN_DIR, 'profiles/walkf-' + Date.now());
const shotsDir = path.join(RUN_DIR, 'shots', 'f-matrix');
fs.mkdirSync(shotsDir, { recursive: true });

/** 渲染预览 / 即时渲染的准入上限（字节），与 src/common/mode.ts 的 WYSIWYG_LIMIT 同值（恰好允许，+1 拒绝）。 */
const PM_ADMISSION_BYTES = 4 * 1024 * 1024;

const text = fs.readFileSync(corpus, 'utf8');
const corpusStats = {
  bytes: Buffer.byteLength(text, 'utf8'),
  dollars: (text.match(/\$\$/g) || []).length,
  tables: (text.match(/^\|[-\s|]*---/gm) || []).length,
};
if (corpusStats.dollars < 10 || corpusStats.tables < 10) {
  const msg = `语料公式/表格不足（$$=${corpusStats.dollars}, |---=${corpusStats.tables}，各需 ≥10）。用 gen-corpus.mjs 生成密集语料。`;
  fs.writeFileSync(outFile, JSON.stringify({ verdict: false, fatal: msg, corpus, corpusStats }, null, 2));
  console.error(msg); process.exit(1);
}
if (corpusStats.bytes > PM_ADMISSION_BYTES) {
  const msg = `语料 ${corpusStats.bytes}B 超 4MiB，渲染预览/即时渲染准入闸会置灰。换 ≤4MiB 语料（gen-corpus.mjs 控制体量）。`;
  fs.writeFileSync(outFile, JSON.stringify({ verdict: false, fatal: msg, corpus, corpusStats }, null, 2));
  console.error(msg); process.exit(1);
}

const MODES = ['edit', 'md', 'wysiwyg'];
const THEMES = ['paper', 'classic', 'graphite', 'black'];
const THEME_TONE = { paper: 'light', classic: 'light', graphite: 'dark', black: 'dark' };
const MODE_LABEL = { edit: '源码视图', md: '渲染预览', wysiwyg: '即时渲染' };

const out = {
  build: { exe: EXE, environment: GATE_ENV, budgets: GATE_BUDGET, corpus, corpusBytes: corpusStats.bytes,
    corpusStats, pmAdmissionBytes: PM_ADMISSION_BYTES, port: PORT, machine: { platform: process.platform, node: process.version } },
  basis: {
    theme: 'chrome.ts applyTheme → <html> class th-<key> + data-tone（CDP evaluate 同口径）',
    mode: 'gate-lib switchMdMode：Alt → 视图 → Markdown → 源码视图/渲染预览/即时渲染（真实鼠标菜单路径）',
    selectors: { edit: '.view-host:not([hidden]) .cm-content > .cm-line', md: 'current PM EditorView.dom > *', wysiwyg: 'current PM EditorView.dom > *' },
  },
  combos: [], criteria: [],
};
const save = () => fs.writeFileSync(outFile, JSON.stringify(out, null, 2));

const themeExpr = key => `(() => { const r = document.documentElement; r.classList.remove('th-paper','th-warm','th-classic','th-graphite','th-black','th-pine'); r.classList.add('th-${key}'); r.setAttribute('data-tone','${THEME_TONE[key]}'); return { cls: r.className, tone: r.getAttribute('data-tone') }; })()`;

// 渲染稳定等待：rAF 连续 10 帧低于既有 walkFrameMs 或 walkStableMs 上限。
// 只等已发起的 loading 请求交付；pending 是未到惰性渲染边距的离屏节点，不排版也不改变几何（同 gate-ir-settle 口径）。
// 首个主题组合先走完整篇文档，让语料中的公式/图表进入视口并按真实 IntersectionObserver 路径完成渲染，后续主题只测几何一致性。
const WAIT_STABLE = `
new Promise(resolve => {
  const t0 = performance.now(); let streak = 0, frames = 0, last = performance.now();
  const tick = t => {
    frames++; const d = t - last; last = t;
    streak = d < ${GATE_BUDGET.walkFrameMs} ? streak + 1 : 0;
    if (streak >= 10 || t - t0 > ${GATE_BUDGET.walkStableMs}) return resolve({ frames, ms: Math.round(t - t0), streak });
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
})`;

// 块级签名：源码取当前可见 CM 行；两个 PM 形态取当前 EditorView.dom 的真实顶层块。
// 返回 [{tag, cls, hash, top, height}]；hash = djb2(textContent 前 120 字符)，渲染 NodeView 水合内容不参与哈希。
const SIGNATURE = `
((mode, sel) => {
  const djb2 = s => { let h = 5381; for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) >>> 0; return h.toString(36); };
  let els, scroller;
  if (mode === 'edit') {
    els = [...document.querySelectorAll(sel)];
    scroller = els[0]?.closest('.cm-scroller');
  } else {
    const surface = window.__zieditTest?.getMarkdownSurface?.();
    const v = surface?.kernel?.view;
    if (!v || surface.kernel.mode !== mode || !v.dom.matches('.md-pm-surface .md-prose')) return { sel: 'PM:' + mode, n: 0, blocks: [] };
    els = [...v.dom.children].filter(el => el.nodeType === Node.ELEMENT_NODE);
    scroller = v.dom.closest('.md-pm-scroll');
  }
  if (!els.length || !scroller) return { sel: mode === 'edit' ? sel : 'PM:' + mode, n: 0, blocks: [] };
  scroller.scrollTop = 0;
  const boxOf = el => {
    let r = el.getBoundingClientRect();
    if (r.height > 0 || r.width > 0) return r;
    const kid = el.querySelector(':scope > *');
    return kid ? kid.getBoundingClientRect() : r;
  };
  const base = scroller.getBoundingClientRect().top;
  const blocks = els.map(el => {
    const r = boxOf(el);
    const volatile = el.matches('.md-render-node') || !!el.querySelector('.md-render-node');
    // 还没出图的公式 / 图表（惰性渲染：离视口 1200px 之外不排）：它们的高度取决于此前滚过哪里、缓存里有没有，
    // 不是主题的效果——跨主题比几何时跳过这些块，数量记在判据里
    const pending = volatile && !!el.querySelector('.md-render-preview[data-render-state="pending"]');
    return {
      tag: el.tagName.toLowerCase(),
      cls: String(el.className.baseVal ?? el.className).slice(0, 60),
      hash: volatile ? 'volatile' : djb2((el.textContent || '').slice(0, 120)),
      top: Math.round((r.top - base) * 100) / 100,
      height: Math.round(r.height * 100) / 100,
      pending,
    };
  });
  return { sel: mode === 'edit' ? sel : 'PM:' + mode, n: blocks.length, blocks };
})`;

const FEATURE = {
  edit: `window.__zieditTest?.getMode?.() === 'edit' && !!document.querySelector('.view-host:not([hidden]) .cm-content') && !window.__zieditTest?.getMarkdownSurface?.()`,
  md: `window.__zieditTest?.getMode?.() === 'md' && window.__zieditTest?.getMarkdownSurface?.()?.kernel?.mode === 'md' && !!${PM_VIEW_EXPR}?.dom.closest('.md-pm-scroll')`,
  wysiwyg: `window.__zieditTest?.getMode?.() === 'wysiwyg' && window.__zieditTest?.getMarkdownSurface?.()?.kernel?.mode === 'wysiwyg' && !!${PM_VIEW_EXPR}?.dom.closest('.md-pm-scroll')`,
};
const SIGN_SEL = {
  edit: '.view-host:not([hidden]) .cm-content > .cm-line',
  md: 'current PM EditorView.dom > *',
  wysiwyg: 'current PM EditorView.dom > *',
};

(async () => {
  const child = spawn(EXE, [corpus], {
    detached: true, stdio: 'ignore',
    env: { ...process.env, WEBVIEW2_USER_DATA_FOLDER: webviewDir,ZIEDIT_GATE_CONFIG_ROOT:(webviewDir) + '-config' },
  });
  child.unref();
  try {
    const target = await waitTargets(30000);
    const cdp = await connectCDP(target.webSocketDebuggerUrl);
    await cdp.send('Page.enable'); await cdp.send('Runtime.enable');
    // shellBridge 在应用模块求值时捕获：必须在首文档脚本之前预置，再重载进入真实门禁文档。
    await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: INIT_OBSERVERS });
    await reloadApp(cdp);
    await waitMounted(cdp);
    await new Promise(r => setTimeout(r, 3000));

    const welcomeGone = await dismissOverlay(cdp);
    out.welcome = { dismissed: welcomeGone }; save();
    if (!welcomeGone) throw new Error('welcome/overlay modal not dismissible (fail-closed)');

    const obsOk = await cdp.evaluate(`!!(window.__gate && Array.isArray(window.__gate.errors))`);
    if (!obsOk) throw new Error('observer not registered (window.__gate missing)');

    for (const mode of MODES) {
      for (const theme of THEMES) {
        const rec = { mode, theme };
        out.combos.push(rec); save();
        try {
          await switchMdMode(cdp, MODE_LABEL[mode]);
          const t0 = Date.now();
          let modeOk = false;
          while (Date.now() - t0 < 20000) {
            modeOk = await cdp.evaluate(FEATURE[mode]).catch(() => false);
            if (modeOk) break;
            await new Promise(r => setTimeout(r, 200));
          }
          if (!modeOk) throw new Error(`mode feature missing after switch (${mode}; 特征: ${FEATURE[mode]})`);
          rec.modeSwitchMs = Date.now() - t0;

          rec.themeApplied = await cdp.evaluate(themeExpr(theme));
          rec.stable = await cdp.evaluate(WAIT_STABLE);

          if (mode !== 'edit' && theme === THEMES[0]) {
            const traversal = await cdp.evaluate(`(async()=>{
              const sc=document.querySelector('.md-pm-scroll');if(!sc)return{missing:true};
              const step=Math.max(300,sc.clientHeight-80),started=performance.now();let samples=0;
              sc.scrollTop=0;
              for(let top=0;top<=sc.scrollHeight-sc.clientHeight+step&&performance.now()-started<180000;top+=step){
                sc.scrollTop=top;await new Promise(r=>setTimeout(r,70));samples++;
              }
              sc.scrollTop=sc.scrollHeight;await new Promise(r=>setTimeout(r,500));
              return{missing:false,samples,ms:Math.round(performance.now()-started),height:sc.scrollHeight};
            })()`);
            rec.traversal = traversal;
            if (traversal.missing) throw new Error('PM scroll container missing during lazy-render traversal');
          }

          // PM 渲染 NodeView 水合会改变块高：等顶层块数、内容总高与已发起的 loading 请求连续两次稳定。
          if (mode !== 'edit') {
            const tFill = Date.now();
            let plateau = false, prev = '';
            while (Date.now() - tFill < 240000) {
              const sample = await cdp.evaluate(`(() => {
                const v = ${PM_VIEW_EXPR}; if (!v) return null;
                const previews = [...v.dom.querySelectorAll('.md-render-preview')];
                const settled = previews.filter(p => p.dataset.renderState !== 'pending' && p.dataset.renderState !== 'loading').length;
                const loading = previews.filter(p => p.dataset.renderState === 'loading').length;
                const pending = previews.filter(p => p.dataset.renderState === 'pending').length;
                return { blocks: v.dom.children.length, height: v.dom.scrollHeight, renders: previews.length, settled, loading, pending };
              })()`).catch(() => null);
              const identity = sample ? JSON.stringify(sample) : '';
              if (sample && sample.blocks > 0 && sample.loading === 0 && identity === prev) { plateau = true; rec.hydration = sample; break; }
              prev = identity;
              await new Promise(r => setTimeout(r, 500));
            }
            rec.fillPlateau = plateau;
            if (!plateau) throw new Error('PM loading renders/geometry did not plateau within 240s');
          }

          const shotFile = path.join(shotsDir, `${mode}-${theme}.png`);
          const shot = await cdp.send('Page.captureScreenshot', { format: 'png' });
          fs.writeFileSync(shotFile, Buffer.from(shot.data, 'base64'));
          rec.shot = { file: path.relative(RUN_DIR, shotFile), bytes: fs.statSync(shotFile).size };

          // 视口窗口（009）：渲染预览只呈现视口附近的块，滚动位置一变窗口才跟着换。签名量的是「同一形态跨主题几何一致」，
          // 先把视口放回文首、等窗口换稳再量——否则首个主题量在遍历后的文末窗口上、其余主题量在文首窗口上，占位与真实块对不上。
          if (mode !== 'edit') {
            await cdp.evaluate(`(() => { const sc = document.querySelector('.md-pm-scroll'); if (sc) sc.scrollTop = 0; return 1; })()`);
            // 视口附近的公式 / 图片到位后再量：首个主题量在「出图中」、其余主题量在出图后，块高会差一行（009 a25 真机：块 20 差 25.5px）。
            // 换窗后新建的节点先是 pending（还没开始出图，不在 loading 里），稍后才进 loading——所以不能只等 loading 清空，
            // 要等签名本身连读两次相同（渲染 NodeView 的内容在变时哈希不稳定）。
            await waitFor(cdp, `(() => { const sc = document.querySelector('.md-pm-scroll'); return !!sc && !sc.querySelector('.md-render-preview[data-render-state="loading"]') && [...sc.querySelectorAll('img')].every(image => image.complete); })()`, 30000).catch(() => false);
            await cdp.evaluate(WAIT_STABLE);
            for (let attempt = 0; attempt < 20; attempt++) {
              const before = await cdp.evaluate(`(${SIGNATURE})(${JSON.stringify(mode)}, ${JSON.stringify(SIGN_SEL[mode])})`);
              await cdp.evaluate(WAIT_STABLE);
              const again = await cdp.evaluate(`(${SIGNATURE})(${JSON.stringify(mode)}, ${JSON.stringify(SIGN_SEL[mode])})`);
              if (JSON.stringify(before) === JSON.stringify(again)) break;
              await new Promise(r => setTimeout(r, 150));
            }
          }

          rec.signature = await cdp.evaluate(`(${SIGNATURE})(${JSON.stringify(mode)}, ${JSON.stringify(SIGN_SEL[mode])})`);
          rec.errors = (await cdp.evaluate('window.__gate.errors.slice()')) || [];
          rec.ok = true;
        } catch (e) {
          rec.ok = false;
          rec.error = String(e.message || e);
        }
        save();
      }
    }

    const okCombos = out.combos.filter(c => c.ok);
    {
      const reasons = [];
      const noSig = okCombos.filter(c => !c.signature || c.signature.n === 0);
      for (const c of out.combos) if (!c.ok) reasons.push(`${c.mode}-${c.theme}: ${c.error}`);
      for (const c of noSig) reasons.push(`${c.mode}-${c.theme}: empty signature`);
      const errCombos = okCombos.filter(c => c.errors.length > 0);
      for (const c of errCombos) reasons.push(`${c.mode}-${c.theme}: JS errors × ${c.errors.length} (${c.errors[0]?.slice(0, 120)})`);
      out.criteria.push({ id: 'C1', desc: '12/12 组合挂载成功、签名非空、零 JS error', verdict: reasons.length === 0, reasons });
    }
    for (const mode of MODES) {
      const combos = okCombos.filter(c => c.mode === mode && c.signature && c.signature.n > 0);
      const reasons = [];
      if (combos.length !== THEMES.length) {
        reasons.push(`only ${combos.length}/${THEMES.length} themes have signatures`);
      } else {
        const base = combos[0].signature.blocks;
        for (const c of combos.slice(1)) {
          const b2 = c.signature.blocks;
          if (b2.length !== base.length) { reasons.push(`${c.theme}: block count ${b2.length} != ${combos[0].theme} ${base.length}`); continue; }
          let worst = null, skipped = 0, afterPending = false;
          for (let i = 0; i < base.length; i++) {
            const a = base[i], b = b2[i];
            // 两侧有任一侧还没出图的块不比几何（见 SIGNATURE 的 pending）：加载占位的高度随滚动历史变，与主题无关；
            // 紧跟其后的那一块顶边随之前后挪，也不比顶边，只比高度
            if (a.pending || b.pending) { skipped++; afterPending = true; continue; }
            const dt = afterPending ? 0 : Math.abs(a.top - b.top), dh = Math.abs(a.height - b.height);
            afterPending = false;
            if (dt > 1 || dh > 1) { if (!worst || dt + dh > worst.d) worst = { d: dt + dh, i, dt: +dt.toFixed(2), dh: +dh.toFixed(2) }; }
            if (a.tag !== b.tag || a.cls !== b.cls || a.hash !== b.hash) {
              reasons.push(`${c.theme}: block ${i} identity differs (tag/cls/hash)`); break;
            }
          }
          if (worst) reasons.push(`${c.theme}: geometry drift block ${worst.i} dTop=${worst.dt} dH=${worst.dh} (>1px)`);
          if (skipped) out.pendingSkipped = { ...(out.pendingSkipped ?? {}), [`${mode}-${c.theme}`]: skipped };
        }
      }
      out.criteria.push({ id: 'C2-' + mode, desc: `${mode} 跨 4 主题块级几何序列一致（≤1px）`, verdict: reasons.length === 0, reasons });
    }
    {
      const reasons = [];
      for (const mode of MODES) {
        const c = out.combos.find(x => x.mode === mode && x.theme === THEMES[0]);
        if (!c?.shot || !(c.shot.bytes > 10 * 1024)) reasons.push(`${mode}-${THEMES[0]}: shot missing or <=10KiB (${c?.shot?.bytes ?? 0}B)`);
      }
      out.criteria.push({ id: 'C3', desc: '每形态首主题截屏存在且 >10KiB（粗判非空白）', verdict: reasons.length === 0, reasons });
    }
    out.crossModeSignatures = Object.fromEntries(MODES.map(m => {
      const c = out.combos.find(x => x.mode === m && x.ok && x.signature);
      return [m, c ? { theme: c.theme, n: c.signature.n, blocks: c.signature.blocks } : null];
    }));

    out.verdict = out.criteria.every(c => c.verdict);
    save();
    await cdp.close();
    console.log(JSON.stringify({ verdict: out.verdict, criteria: out.criteria.map(c => ({ id: c.id, verdict: c.verdict, reasons: c.reasons.slice(0, 5) })) }, null, 2));
    process.exitCode = out.verdict ? 0 : 1;
  } finally {
    await killChild(child);
  }
})().catch(async e => {
  out.fatal = String(e.stack || e); out.verdict = false; save();
  console.error(e); process.exit(1);
});
