// Markdown 阅读面：原生输入、滚动全过程、停手漂移与异步 NodeView 生命周期。
// 准入：≤ 4 MiB 的文档进统一 PM 的渲染预览与即时渲染
// （恰好允许；阅读面按视口窗口呈现，开销与可见区域成正比）；超过上限的文档只用源码模式（CodeMirror），
// 本门禁对其以 source 形态跑同一套滚动 / 长任务 / 锚点检查。PM_LIMIT 必须与 src/common/mode.ts 的 WYSIWYG_LIMIT 一致。
// 判据（60Hz 活跃显示环境硬性否决，废除旧 32Hz 豁免）：
//   · 启动前强制校验未锁屏且稳态刷新率 ≥55Hz；
//   · 滚轮响应 P95 ≤ 50ms、交互期帧耗时 P95 ≤ 32ms、稳态空闲帧 P95 ≤ 18.5ms：一律硬否决；
//   · 打开 / 挂载期的长任务只记录，超过上限才否决；
//   · 交互期主线程长任务（≥100ms）、停手后锚点不漂移、异步渲染在观察窗内完成：一律硬否决。
// 三项量具：每个形态显式记第一笔输入 firstInputMs 并按 ≤300ms 否决；计时采样之后量一次辅助树规模与读取耗时
//   （axNodes / axReadMs）；输入阻塞看门狗——页面连续 10 秒不响应探针求值即结束门禁应用并记失败，不干等。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { EXE, RUN_DIR, GATE_BUDGET, connectCDP, reloadApp, waitTargets, waitFor, switchMdMode, dismissOverlay, killChild,
  INIT_OBSERVERS, RAF_SAMPLER, percentile, setNativeWindowSize, hostLoadSummary, measureAccessibilityTree, startInputWatchdog,
  readDisplayEnvironment, ensure60HzDisplay, gateLaunchEnv } from './gate-lib.mjs';
import { INPUT_RESPONSE_MAX_MS, HARD_60HZ_CRITERIA, firstInputProblems, wheelAndFrameBudgetProblems } from './gate-criteria.mjs';

const corpus = path.resolve(process.argv[2] ?? path.join(RUN_DIR, 'corpus/mixed-100k.md'));
const output = path.resolve(process.argv[3] ?? path.join(RUN_DIR, 'results/md-surfaces.json'));
const PM_LIMIT = 4 * 1024 * 1024;
// 三个上限：
// 取消「单次安静实测值 × 1.35」在 BelowNormal 低优先级进程上造成的误杀紧身衣，保留符合用户感知且留有调度余量的硬上限：
// 打开期长任务 ≤3000ms、挂载期长任务 ≤1500ms、首屏可读 ≤3000ms（密集文档现状基线为 3500–4900ms，窗口化实测为 436–912ms）。
const OPEN_LONGTASK_MAX_MS = 3000;
const MOUNT_LONGTASK_MAX_MS = 1500;
const FIRST_READABLE_MAX_MS = 3000;
const admitted = fs.statSync(corpus).size <= PM_LIMIT;
const modes = admitted ? [
  ['preview', '渲染预览', 'md'],
  ['wysiwyg', '即时渲染', 'wysiwyg'],
] : [['source', '源码视图', 'source']];
fs.mkdirSync(path.dirname(output), { recursive: true });
const out = { verdict: false, exe: EXE, sha256: crypto.createHash('sha256').update(fs.readFileSync(EXE)).digest('hex'),
  corpus, bytes: fs.statSync(corpus).size, pmLimitBytes: PM_LIMIT, admitted,
  criteria: { openLongtaskMaxMs: OPEN_LONGTASK_MAX_MS, mountLongtaskMaxMs: MOUNT_LONGTASK_MAX_MS, firstReadableMaxMs: FIRST_READABLE_MAX_MS,
    responseBudgetMs: HARD_60HZ_CRITERIA.wheelResponseP95MaxMs * GATE_BUDGET.frameMultiplier,
    frameP95BudgetMs: HARD_60HZ_CRITERIA.frameP95MaxMs * GATE_BUDGET.frameMultiplier,
    minRefreshHz: HARD_60HZ_CRITERIA.minRefreshHz,
    inputResponseMaxMs: INPUT_RESPONSE_MAX_MS, interactionLongtaskMs: 100 },
  modes: [], errors: [] };
const save = () => fs.writeFileSync(output, JSON.stringify(out, null, 2));
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
let selector = `document.querySelector('.md-pm-scroll')`;
let stopWatchdog = () => {};
const reloadToken = crypto.randomUUID();
out.displayPreflight = await ensure60HzDisplay();
const profileDir = process.env.ZIEDIT_GATE_PROFILE_ROOT
  ? path.join(process.env.ZIEDIT_GATE_PROFILE_ROOT, 'surfaces-' + path.basename(corpus))
  : path.join(RUN_DIR, 'profiles/md-surfaces-' + reloadToken);
const child = spawn(EXE, [corpus], { stdio: 'ignore', windowsHide: true,
  env: gateLaunchEnv({ profileDir, configDir: profileDir + '-config' }) });
let cdp;
try {
  cdp = await connectCDP((await waitTargets(60000)).webSocketDebuggerUrl);
  await cdp.send('Page.enable');
  stopWatchdog = await startInputWatchdog(cdp);
  await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: INIT_OBSERVERS + RAF_SAMPLER + `
    window.__mdReloadToken = ${JSON.stringify(reloadToken)};
    window.__mdOpenStart = performance.now(); window.__mdFirstReadable = null; window.__mdReadableDom = null;
    window.__mdReadableObserver = new MutationObserver(() => { // 保留引用：大文档长任务期间无引用观测器可能被 GC，导致首屏观测丢失
      if (window.__mdReadableDom == null && document.querySelector('.md-prose p,.md-prose pre,.md-prose table,.view-host:not([hidden]) .cm-content .cm-line')) {
        window.__mdReadableDom = performance.now();
        requestAnimationFrame(() => requestAnimationFrame(() => window.__mdFirstReadable = performance.now()));
      }
    }).observe(document, { childList:true, subtree:true, attributes:true, attributeFilter:['class'] });
  ` });
  // 测试桥在应用模块求值时捕获（shellBridge）：注入若晚于首文档求值，本文档里永远没有桥。
  // 先等启动文件成为活动标签并进入会话，再重载一次——重载后的文档由 addScriptToEvaluateOnNewDocument 保证桥先于应用脚本存在。
  if (!await waitFor(cdp, `document.querySelector('.tab.active')?.title.split('\\n')[0].toLowerCase() === ${JSON.stringify(corpus.toLowerCase())}`, 180000)) throw new Error('requested corpus not active');
  out.bridgePresentBeforeReload = await cdp.evaluate(`typeof window.__zieditTest?.getMarkdownSurface === 'function'`); save();
  await reloadApp(cdp);
  if (!await waitFor(cdp, `!!document.querySelector('.md-prose,.view-host:not([hidden]) .cm-content .cm-line') && typeof window.__zieditTest?.getMarkdownSurface === 'function'`, 180000)) throw new Error('document surface or test bridge not mounted after reload');
  if (!(await dismissOverlay(cdp))) throw new Error('welcome/overlay modal not dismissible');
  if (!await waitFor(cdp, `document.querySelector('.tab.active')?.title.split('\\n')[0].toLowerCase() === ${JSON.stringify(corpus.toLowerCase())}`, 180000)) throw new Error('requested corpus not active after reload');
  // 桥已注入后再判断模式：初始打开可能已是预览（门禁的 resetGateState 把默认模式设成 preview），
  // 此时「渲染预览」菜单项是禁用的，再点一次会等不到模式变化而超时。
  if (admitted) {
    if (!await cdp.evaluate(`window.__zieditTest?.getMarkdownSurface?.()?.kernel?.mode === 'md'`)) {
      await switchMdMode(cdp, '渲染预览');
      if (!await waitFor(cdp, `window.__zieditTest?.getMarkdownSurface?.()?.kernel?.mode === 'md' && !!document.querySelector('.md-pm-surface .md-prose')`, 180000)) throw new Error('initial preview not mounted');
    }
  } else if (await cdp.evaluate(`!!document.querySelector('.md-pm-surface') || !!window.__zieditTest?.getMarkdownSurface?.()`)) {
    throw new Error(`over-limit corpus (${out.bytes} B > ${PM_LIMIT} B) entered a PM surface instead of the source fallback`);
  }
  await setNativeWindowSize(child.pid,1296,841);
  // 重载从页面启动开始采样，保留同一个已打开文件；库与正文状态重新初始化。
  await sleep(600);
  await cdp.evaluate('window.__mdReloadToken = null');
  await reloadApp(cdp);
  if (!await waitFor(cdp, `window.__mdReloadToken === ${JSON.stringify(reloadToken)} && typeof window.__mdFirstReadable === 'number' && !!document.querySelector('.md-prose p,.md-prose pre,.md-prose table,.view-host:not([hidden]) .cm-content .cm-line')`, 180000)) throw new Error('reloaded document not readable');
  if (!(await dismissOverlay(cdp))) throw new Error('welcome/overlay modal not dismissible after measured reload');
  out.firstReadableMs = await cdp.evaluate('window.__mdFirstReadable - window.__mdOpenStart');
  out.firstReadableDomMs = await cdp.evaluate('window.__mdReadableDom - window.__mdOpenStart');
  out.openLongtasks = await cdp.evaluate('window.__gate.longtasks');
  out.environment = await cdp.evaluate(`({ userAgent:navigator.userAgent, scale:devicePixelRatio, width:innerWidth, height:innerHeight,
    gpu:(() => { const gl=document.createElement('canvas').getContext('webgl'); const ext=gl?.getExtension('WEBGL_debug_renderer_info'); return ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : null; })() })`);
  // 显示刷新率随验收环境变（32Hz 远程屏或 60Hz 物理屏），滚轮响应预算按收尾空闲帧归一，报告里记下当时的显示配置。
  out.display = await readDisplayEnvironment();
  for (const [mode, label, pmMode] of modes) {
    const record = { mode, failures: [], responseNotes: [], mountStarted:await cdp.evaluate('performance.now()') }; out.modes.push(record); save();
    hostLoadSummary(); // 本轮形态的主机负载从现在开始计
    const ready = mode === 'source'
      ? `!window.__zieditTest?.getMarkdownSurface?.() && !document.querySelector('.md-pm-surface') && !!document.querySelector('.view-host:not([hidden]) .cm-content')`
      : `window.__zieditTest?.getMarkdownSurface?.()?.kernel?.mode === ${JSON.stringify(pmMode)} && !!document.querySelector('.md-pm-surface .md-prose')`;
    selector = mode === 'source' ? `document.querySelector('.view-host:not([hidden]) .cm-scroller')` : `document.querySelector('.md-pm-scroll')`;
    if (process.env.ZIEDIT_MD_PROFILE) { await cdp.send('Profiler.enable'); await cdp.send('Profiler.start'); }
    let timeline;
    if (process.env.ZIEDIT_MD_TIMELINE && (mode === 'wysiwyg' || process.env.ZIEDIT_MD_TIMELINE === 'all')) {
      timeline = new Promise(resolve => {
        const off = cdp.on('Tracing.tracingComplete', event => { off(); resolve(event.stream); });
      });
      await cdp.send('Tracing.start', { categories:'devtools.timeline,v8,disabled-by-default-v8.gc', transferMode:'ReturnAsStream' });
    }
    if (!await cdp.evaluate(ready)) await switchMdMode(cdp, label);
    if (!await waitFor(cdp, ready, 180000)) throw new Error('mode not mounted: ' + mode);
    // 视口窗口的总开关对照：ZIEDIT_MD_WINDOW=off 时渲染预览按整篇呈现跑同一套检查，
    // 判据应当退化、复现窗口化之前的失败——证明开关有效、通过不是量具漏判。只作对照，不作验收证据。
    if (process.env.ZIEDIT_MD_WINDOW === 'off' && mode === 'preview') {
      out.windowSwitch = 'off';
      record.windowDisabled = await cdp.evaluate('window.__zieditTest?.getMarkdownSurface?.()?.setWindowEnabled(false) === true');
      await sleep(300);
    }


    // 从首次挂载起保留任务记录；交互采样不预先等待“停稳”。
    await cdp.evaluate(`(() => {
      // 量具只挂一套：渲染预览与即时渲染共用同一个滚动容器，上一轮形态的监听若不拆，每笔滚动会被记两遍
      //（实证：即时渲染轮的响应序列成对出现，p95 被最慢那一笔的重复值顶到 147ms）。
      window.__mdTeardown?.();
      const controller = new AbortController(), options = { passive: true, signal: controller.signal };
      const sc = ${selector}; sc.scrollTop = 0;
      window.__gate.longtasks = []; window.__mdWheel = null; window.__mdResponses = []; window.__mdResponseEvents = []; window.__mdScrollWrites = []; window.__mdNativeScrolls = [];
      // CM 会先派发布局锚定的 scroll，再提交原生 wheel。滚轮之前的位置变化不是输入响应（见 committed 对 __mdWheel 的判断）。
      const native = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollTop');
      let written = sc.scrollTop, programEchoes = 0, nativeCommits = 0, setterCommits = 0;
      const committed = (top, eventAt) => {
        if (Math.abs(top-written) < .01 || window.__mdWheel == null) return;
        nativeCommits++;
        const inputAt = window.__mdWheel; window.__mdWheel = null;
        const observedAt = performance.now();
        window.__mdResponses.push(observedAt - inputAt);
        // 保留事件产生与处理时刻以定位边界延迟；通过判定仍使用原来的观察响应。
        window.__mdResponseEvents.push({inputAt, observedAt, eventAt, top});
        // CM 可能在原生 scroll 事件送达前读取新位置并补偿布局；先识别原生变化，
        // 本轮补偿完成后再建立视觉基线，不能让 setter 把原生提交一并抹掉。
        queueMicrotask(() => sc.dispatchEvent(new CustomEvent('gate-native-wheel-commit',{detail:inputAt})));
        return true;
      };
      // 平滑滚动由页面逐帧自己写位置：浏览器原生提交根本不发生，或总在写入之后才回传（60Hz 实测 27 笔滚轮零响应）。
      // 滚轮之后第一次让位置真的变化的写入就是输入响应——计时口径不变（输入到首次移动），不看它经谁的手。
      const responded = (before, after) => {
        if (window.__mdWheel == null || Math.abs(after - before) < .01) return;
        committed(after);
      };
      Object.defineProperty(sc, 'scrollTop', {configurable:true,
        get() { return native.get.call(this); },
        set(value) {
          const before = native.get.call(this);
          if(committed(before)) setterCommits++;
          if (${!!process.env.ZIEDIT_MD_TRACE} && Math.abs(value-before)>.5) window.__mdScrollWrites.push({at:performance.now(),before,value,stack:new Error().stack});
          native.set.call(this,value);
          const after = native.get.call(this);
          responded(before, after);
          written = after;
        }
      });
      sc.addEventListener('wheel', e => { window.__mdLastInputAt = e.timeStamp; committed(native.get.call(sc)); window.__mdWheel = e.timeStamp; }, { ...options, capture: true });
      sc.addEventListener('scroll', event => {
        const top = native.get.call(sc);
        if (Math.abs(top-written) < .01) { programEchoes++; return; }
        if (${!!process.env.ZIEDIT_MD_TRACE}) window.__mdNativeScrolls.push({at:performance.now(),eventAt:event.timeStamp,before:written,top,inputAt:window.__mdWheel});
        committed(top, event.timeStamp); written = top;
      }, options);
      window.__mdWheelMetrics = () => ({programEchoes,nativeCommits,setterCommits});
      window.__mdTeardown = () => { controller.abort(); delete sc.scrollTop; };
      window.__mdInteractionStarted = performance.now(); window.__rafStart();
    })()`);
    // 在最后一笔输入之前安装量具，从真正的原生提交开始留存阅读内容。
    await cdp.evaluate(`window.__mdObserveStop = (sc, inputAt) => new Promise(resolve => {
      const base = sc.getBoundingClientRect();
      // 阅读栏居中且最宽 800px（pm/styles.css）：探测点以栏左缘为基准。以滚动容器左缘为基准会落在页边距上，
      // 取不到正文块，锚点恒判「丢失」。
      const column = sc.querySelector('.md-prose,.cm-content');
      const origin = column?.getBoundingClientRect().left ?? base.left;
      const hit = document.elementFromPoint(origin + Math.min(70, base.width/3), base.top + 15);
      let node = hit?.closest('.cm-line,p,h1,h2,h3,h4,h5,h6,.md-code-node,td,th,pre,table,.md-render-node');
      const gap = node?.matches('.cm-line') && !node.textContent.trim() ? node : null;
      if (gap) node = [...sc.querySelectorAll('.cm-line')].find(line => line.textContent.trim() && line.getBoundingClientRect().bottom > base.top + 15) ?? node;
      // 探测点落在块与块之间的外边距上时取不到块：改按几何取视口顶或其下的第一个真实块（视口窗口的占位不在版面里，不算）
      if (!node && column?.classList.contains('md-prose'))
        node = [...column.children].find(el => el.isConnected && !el.hidden && !el.classList.contains('md-window-ph') && el.getBoundingClientRect().bottom > base.top + 0.5) ?? null;
      // 起点不在这里同步读：落定后的这一刻可能正好落在「文档已变、滚动位置还没补」的瞬态里（尺寸通知在本帧排版之后才补），
      // 同步读到的几何是读者看不到的中间态；起点与后续采样同一口径，在第一次受保护的采样里定（32Hz 下每帧 33ms，更容易撞上）。
      let initial;
      const top = sc.scrollTop, height = sc.scrollHeight;
      let maxDrift = 0, lost = false, frames = 0; const started = performance.now(), firstSampleDelayMs = started-inputAt;
      let asyncComplete = false, completionCheckedAt = -Infinity;
      const complete = now => {
        if (now-completionCheckedAt < 100) return asyncComplete;
        completionCheckedAt = now;
        // 与 gate-md-early-input 同一判据：加载中的渲染节点都算未完成（不存在「pending 中不算未完成」的状态）
        asyncComplete = !sc.querySelector('.md-render-preview[data-render-state="loading"],.md-render-target[data-render-state="loading"]')
          && [...sc.querySelectorAll('img')].every(image=>image.complete);
        return asyncComplete;
      };
      const trace = [];
      let previousY;
      // 每帧量「画出来的」状态（与 gate-md-early-input 同一做法）：动画帧回调里读几何会强制排版，视口窗口的换窗补偿、
      // 块高修正在尺寸通知里补滚动位置，那时量到的是「文档已变、滚动位置还没补」的瞬态——它在同一帧、绘制之前补上，读者看不到。
      // 动画帧里只对哨兵元素重新 observe：尺寸通知在本帧排版之后派发，观察者按创建顺序回调，本观察者晚于窗口的观察者创建。
      const sentinel = document.createElement('span'); sentinel.style.cssText = 'position:absolute;width:1px;height:1px;visibility:hidden;pointer-events:none'; sc.append(sentinel);
      let frameRequest = 0, done = false;
      const finish = value => { done = true; cancelAnimationFrame(frameRequest); sampler.disconnect(); sentinel.remove(); resolve(value); };
      const tick = () => {
        frames++; if (node && !node.isConnected) lost = true;
        // 漂移 = 锚点在屏幕上的位移：读者看到的阅读位置有没有自己动。
        if (node?.isConnected) { const y0 = node.getBoundingClientRect().top; if (initial === undefined) initial = y0; else maxDrift = Math.max(maxDrift, Math.abs(y0 - initial)); }
        if (${!!process.env.ZIEDIT_MD_TRACE}) {
          const y = node?.getBoundingClientRect().top;
          const neighborhood = [];
          if (y !== previousY) for (let el = node, i = 0; el && i < 10; el = el.previousElementSibling, i++) {
            const rect = el.getBoundingClientRect();
            neighborhood.push({text:el.textContent?.slice(0,100),class:el.className,style:el.getAttribute('style'),y:rect.top,height:rect.height});
          }
          previousY = y;
          trace.push({t:performance.now()-inputAt,top:sc.scrollTop,height:sc.scrollHeight,y,gap:gap?.getBoundingClientRect().top,
            text:node?.textContent?.slice(0,120),previous:node?.previousElementSibling?.textContent?.slice(0,120),previousHeight:node?.previousElementSibling?.getBoundingClientRect().height,
            neighborhood});
        }
        const elapsed=performance.now()-started;
        if (elapsed < 1500 || !complete(performance.now()) && elapsed < 30000) return;
        finish({ maxDrift, lost:lost || !node, frames, firstSampleDelayMs, observedAfterInputMs:performance.now()-inputAt,
          asyncComplete,
          topDelta:sc.scrollTop-top, heightDelta:sc.scrollHeight-height, node:node?.tagName, text:node?.textContent?.slice(0,120),
          initial, final:node?.getBoundingClientRect().top, trace });
      };
      const sampler = new ResizeObserver(() => { if (!done) tick(); });
      const schedule = () => { frameRequest = requestAnimationFrame(() => { frameRequest = 0; if (done) return; sampler.disconnect(); sampler.observe(sentinel); schedule(); }); };
      schedule();
    })`);
    const point = await cdp.evaluate(`(() => { const r = (${selector}).getBoundingClientRect(); return {x:r.left+r.width*.45,y:r.top+r.height*.45}; })()`);
    // 最后一笔使用独特增量，避免延迟送达的倒数第二个 wheel 抢走观察器。
    const deltas = [...Array(18).fill(160), ...Array(8).fill(-160), -161];
    for (const [index, deltaY] of deltas.entries()) {
      if (index === deltas.length-1) await cdp.evaluate(`void (window.__mdStop = new Promise(resolve => {
        const sc = ${selector}; sc.addEventListener('wheel', function input(event) {
          if (event.deltaY !== ${deltaY}) return;
          sc.removeEventListener('wheel',input);
          sc.addEventListener('gate-native-wheel-commit', function committed(commit) {
            if (commit.detail !== event.timeStamp) return;
            sc.removeEventListener('gate-native-wheel-commit',committed);
            clearTimeout(commitTimeout);
            // 最后一笔输入要先「完全生效」再开始观察：平滑滚轮在输入之后仍按设计减速约 220ms，这段位移是输入本身的滚动，
            // 不是阅读位置的跳动。滚动位置连续两帧不再变化（至多等 600ms）即视为生效完毕，之后的任何位移都算漂移。
            const settled = () => new Promise(done => {
              let last = sc.scrollTop, still = 0; const began = performance.now();
              const step = () => { const now = sc.scrollTop; still = Math.abs(now-last) < .01 ? still+1 : 0; last = now;
                if (still >= 2 || performance.now()-began > 600) done(); else requestAnimationFrame(step); };
              requestAnimationFrame(step);
            });
            settled().then(() => window.__mdObserveStop(sc,event.timeStamp)).then(resolve);
          });
        });
        const commitTimeout = setTimeout(() => resolve({lost:true,maxDrift:0,reason:'last wheel did not commit'}), 5000);
      }))`);
      await cdp.send('Input.dispatchMouseEvent', { type:'mouseWheel', ...point, deltaX:0, deltaY });
      if (index < deltas.length-1) await sleep(45);
    }
    const interactive = await cdp.evaluate('window.__rafStop()');
    record.interactionFrames = { p95:percentile([...interactive].sort((a,b)=>a-b),.95), max:Math.max(...interactive), count:interactive.length };
    await cdp.evaluate('window.__rafStart()');
    // 锚点观察器在最后一笔输入完全生效之后启动（见上方提交处的等待），随后紧接采集 1.5 秒。
    record.settle = await cdp.evaluate('window.__mdStop');
    const frames = await cdp.evaluate('window.__rafStop()');
    if (process.env.ZIEDIT_MD_PROFILE) {
      const { profile } = await cdp.send('Profiler.stop');
      fs.writeFileSync(output + '.' + mode + '.cpuprofile', JSON.stringify(profile));
    }
    if (timeline) {
      await cdp.send('Tracing.end');
      const handle = await timeline, chunks = [];
      for (;;) { const chunk = await cdp.send('IO.read', { handle }); chunks.push(chunk.data); if (chunk.eof) break; }
      await cdp.send('IO.close', { handle });
      fs.writeFileSync(output + '.' + mode + '.trace.json', chunks.join(''));
    }
    record.frames = { p95: percentile([...frames].sort((a,b) => a-b), .95), max:Math.max(...frames), count:frames.length };
    // 交互期到最后一笔输入送达为止：公式 / 图表水合与代码着色在输入期间让路、停手后才恢复，
    // 停手之后的长任务属于异步渲染的观察窗（见 settle.asyncComplete），不算交互期。
    record.longtasks = await cdp.evaluate('window.__gate.longtasks.filter(task => task.start <= window.__mdLastInputAt)');
    record.longtasksAfterInput = (await cdp.evaluate('window.__gate.longtasks.length')) - record.longtasks.length;
    record.interactionStarted = await cdp.evaluate('window.__mdInteractionStarted');
    record.mountLongtasks = await cdp.evaluate(`window.__gate.allLongtasks.filter(task => task.start >= ${record.mountStarted} && task.start < window.__mdInteractionStarted)`);
    record.responses = await cdp.evaluate('window.__mdResponses');
    record.responseEvents = await cdp.evaluate('window.__mdResponseEvents');
    // 最后一笔滚轮同时启动锚点观察器（逐帧取几何），量具自身让这一笔恒定多出约 60ms：不计入响应统计，单独记录。
    record.lastResponseMs = record.responses.at(-1) ?? null;
    record.responses = record.responses.slice(0, -1);
    record.wheelMetrics = await cdp.evaluate('window.__mdWheelMetrics()');
    if (process.env.ZIEDIT_MD_TRACE) {
      record.scrollWrites = await cdp.evaluate('window.__mdScrollWrites');
      record.nativeScrolls = await cdp.evaluate('window.__mdNativeScrolls');
    }
    record.renderStatus = await cdp.evaluate(`(() => { const prose=(${selector}).querySelector('.md-prose');
      return prose ? {engine:prose.className,blocks:prose.children.length,
        loading:prose.querySelectorAll('.md-render-preview[data-render-state="loading"],.md-render-target[data-render-state="loading"]').length,
        mode:window.__zieditTest?.getMarkdownSurface?.()?.kernel?.mode,
        revision:window.__zieditTest?.getMarkdownSurface?.()?.kernel?.revision} : null; })()`);
    record.responseP95 = percentile([...record.responses].sort((a,b) => a-b), .95);
    record.hostLoad = hostLoadSummary();
    // 右轨归属：右轨属于当前显示的面。不能按「渲染面上出现任何缩略图即失败」判定，
    // 无法区分上一形态的残留与渲染面自己的缩略图；改为读测试桥的占有者并看滚动条与地图是否可见。
    record.rail = await cdp.evaluate(`(() => {
      const visible = el => !!el && el.getClientRects().length > 0;
      return {
        owner: window.__zieditTest?.getRailOwner?.() ?? null,
        scroller: !!document.querySelector('.md-pm-scroll'),
        vscroll: document.querySelectorAll('#editorRail .vscroll').length,
        vscrollVisible: visible(document.querySelector('#editorRail .vscroll')),
        minimapVisible: visible(document.querySelector('#editorRail .minimap')),
        minimapEnabled: window.__zieditTest?.getSettings?.()?.showMinimap !== false,
      };
    })()`);
    // 第一笔输入 = 本形态挂载 / 切换后的第一笔滚轮，单独按 300ms 判（打开后与切换形态后的第一笔都必须跟手）。
    record.firstInputMs = record.responses[0] ?? null;
    record.failures.push(...firstInputProblems(record.firstInputMs));
    // 辅助树在本形态的计时与主机负载采样之后再量：量具会打开该页面的辅助功能、读取本身也占 CPU，不能让它影响上面的读数。
    record.ax = await measureAccessibilityTree(cdp);
    // 判据 v2：交互期长任务与锚点照旧否决；挂载期长任务只记录（超上限才否决）；
    // 滚轮响应的预算取决于显示帧节律，在本轮收尾采到空闲帧后统一裁决（见文件末尾）。
    if (record.longtasks.some(task => task.dur >= 100)) record.failures.push('main-thread longtask >= 100ms');
    if (record.mountLongtasks.some(task => task.dur > MOUNT_LONGTASK_MAX_MS)) record.failures.push(`mount longtask > ${MOUNT_LONGTASK_MAX_MS}ms`);
    record.mountLongtaskMaxMs = record.mountLongtasks.length ? Math.max(...record.mountLongtasks.map(task => task.dur)) : 0;
    if (record.settle.maxDrift > 4 || record.settle.lost) record.failures.push('reading anchor moved/lost after last input');
    if (!record.settle.asyncComplete) record.failures.push('asynchronous rendering did not finish within observation limit');
    // 失败条件（008）：占有者不是当前形态的面、竖向滚动条不可见、缩略图开启而地图不可见
    {
      const rail = record.rail ?? {};
      const expected = mode === 'source' ? 'source' : 'pm';
      if (rail.owner?.kind !== expected) record.failures.push(`rail owner is not the ${expected} surface`);
      if (mode !== 'source' && !rail.scroller) record.failures.push('PM scroller missing');
      if (rail.vscroll !== 1 || !rail.vscrollVisible) record.failures.push('rail scrollbar missing or not visible');
      if (rail.minimapEnabled && !rail.minimapVisible) record.failures.push('minimap enabled but map not visible');
    }
    if (path.basename(corpus) === 'single-js-400k.md' && mode !== 'source') {
      // 大代码块：按行分块，只给视口附近的分块着色。滚轮停手后可见的分块必须已着色
      // （首个关键字与字符串），着色 span 总数有界。整块铺满 span 时无障碍树约 11 万个节点，读一次 5–20 秒，
      // 带无障碍客户端的机器整机随之卡顿。
      const HIGHLIGHT_STATE = `(() => {
        const code=document.querySelector('.md-code-node .md-code-static code');
        const chunks=[...(code?.children ?? [])];
        const visible=chunks.filter(chunk => { const r=chunk.getBoundingClientRect(); return r.bottom > 60 && r.top < innerHeight - 30; });
        return { keyword:code?.querySelector('.hljs-keyword')?.textContent, string:code?.querySelector('.hljs-string')?.textContent,
          spans:code?.querySelectorAll('span:not(.md-code-chunk)').length ?? 0, chunks:chunks.length, visible:visible.length,
          visibleHighlighted:visible.length > 0 && visible.every(chunk => chunk.querySelector('.hljs-keyword')?.textContent === 'const'
            && chunk.querySelector('.hljs-string')?.textContent === '"中文<&😀"'),
          firstVisible:visible.length ? chunks.indexOf(visible[0]) : -1 };
      })()`;
      record.codeHighlight = await cdp.evaluate(HIGHLIGHT_STATE);
      if (record.codeHighlight.keyword !== 'const' || record.codeHighlight.string !== '"中文<&😀"' || record.codeHighlight.chunks < 2
        || !record.codeHighlight.visibleHighlighted || record.codeHighlight.spans >= 4000) record.failures.push('large code highlighting lost, incomplete or unbounded');
      // 滚到代码块中部：新进入视口的分块必须跟着亮，离开的分块还原——span 总数不随滚动累积。
      await cdp.evaluate(`(async () => {
        const sc=${selector}; const chunks=[...document.querySelectorAll('.md-code-node .md-code-static code > .md-code-chunk')];
        const target=chunks[Math.floor(chunks.length/2)];
        sc.scrollTop += target.getBoundingClientRect().top - sc.getBoundingClientRect().top - 200;
        await new Promise(resolve => { let n=0; const tick=()=>++n<12?requestAnimationFrame(tick):resolve(); requestAnimationFrame(tick); });
      })()`);
      record.codeWindow = await cdp.evaluate(HIGHLIGHT_STATE);
      if (!(record.codeWindow.firstVisible >= 2) || !record.codeWindow.visibleHighlighted || record.codeWindow.spans >= 4000) record.failures.push('large code viewport highlighting did not follow the scroll or is unbounded');
    }
    if (mode === 'preview' && path.basename(corpus) === 'single-code-1m.md') {
      await waitFor(cdp, `!!document.querySelector('.md-code-node .md-code-static') && !document.querySelector('.md-render-preview[data-render-state="loading"]')`, 180000);
      const png = await cdp.send('Page.captureScreenshot',{format:'png'});
      fs.writeFileSync(output + '.png',Buffer.from(png.data,'base64'));
    }
    if (process.env.ZIEDIT_MD_SCREENSHOTS) {
      const png = await cdp.send('Page.captureScreenshot', { format: 'png' });
      fs.writeFileSync(output + '.' + mode + '.png', Buffer.from(png.data, 'base64'));
    }
    save();
  }
  out.errors = await cdp.evaluate('window.__gate.errors');
  out.allLongtasks = await cdp.evaluate('window.__gate.allLongtasks');
  // 收尾空闲帧：异步水合已结束、无输入时的帧节律即显示环境节律。
  // 废除旧 32Hz 豁免：滚轮响应 P95 ≤ 50ms、交互期帧 P95 ≤ 32ms、稳态空闲帧 P95 ≤ 18.5ms 均为硬否决判据。
  await waitFor(cdp, `!document.querySelector('.md-render-preview[data-render-state="loading"]')`, 30000).catch(() => {});
  await sleep(500);
  await cdp.evaluate('window.__rafStart()'); await sleep(900);
  out.idleFrames = await cdp.evaluate('window.__rafStop()');
  // 窗口被遮挡或节流时 rAF 可能一帧都不触发：没有样本不能当"通过"，记成显式错误
  if (!out.idleFrames.length) out.errors = [...(out.errors ?? []), 'steady idle frame sampling produced no frames (window occluded or throttled)'];
  out.idleFrameP95 = out.idleFrames.length ? percentile([...out.idleFrames].sort((a,b)=>a-b), .95) : null;
  out.responseBudgetMs = HARD_60HZ_CRITERIA.wheelResponseP95MaxMs * GATE_BUDGET.frameMultiplier;
  out.frameBudgetMs = HARD_60HZ_CRITERIA.frameP95MaxMs * GATE_BUDGET.frameMultiplier;
  for (const record of out.modes) {
    record.responseBudgetMs = out.responseBudgetMs;
    record.frameBudgetMs = out.frameBudgetMs;
    const budgetProblems = wheelAndFrameBudgetProblems({
      responseP95: record.responseP95,
      frameP95: record.interactionFrames?.p95,
      idleFrameP95: out.idleFrameP95,
      frameMultiplier: GATE_BUDGET.frameMultiplier,
    });
    record.failures.push(...budgetProblems);
  }
  if (out.idleFrameP95 > HARD_60HZ_CRITERIA.maxSteadyFrameMs * GATE_BUDGET.frameMultiplier) {
    out.errors.push(`steady idle frame p95 ${out.idleFrameP95.toFixed(1)}ms > ${HARD_60HZ_CRITERIA.maxSteadyFrameMs * GATE_BUDGET.frameMultiplier}ms (< ${HARD_60HZ_CRITERIA.minRefreshHz}Hz display environment)`);
  }
  // 在滚动、帧时和长任务采样结束后再做往返，保留刚才的阅读位置。
  // 以同一可见块相对视口的坐标计量，打字机模式的留白补偿不算跳动。
  if (admitted) {
    out.modeSwitch = await cdp.evaluate(`(async () => {
      window.__mdTeardown?.();
      const bridge = window.__zieditTest;
      const surface = bridge.getMarkdownSurface();
      const view = surface.kernel.view;
      const scroller = view.dom.closest('.md-pm-scroll');
      const top = scroller.getBoundingClientRect().top;
      const anchor = Array.from(view.dom.children).find(node => {
        const r = node.getBoundingClientRect();
        return r.height > 0 && r.bottom > top + 1 && r.top < top + scroller.clientHeight;
      });
      if (!anchor) throw new Error('No visible block for mode switch');
      const offset = () => anchor.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
      const initial = offset();
      const yaml = () => view.dom.querySelector('.md-front-matter-toggle')?.getAttribute('aria-expanded') ?? null;
      const expanded = yaml();
      const samples = [];
      for (const [action, mode] of [['view.mdPreview', 'md'], ['view.mdWysiwyg', 'wysiwyg']]) {
        bridge.runAction(action);
        for (let frame = 1; frame <= 3; frame++) {
          await new Promise(resolve => requestAnimationFrame(resolve));
          samples.push({ mode, frame, actual: surface.kernel.mode, focused: view.hasFocus(),
            sameSurface: bridge.getMarkdownSurface() === surface && view.dom.contains(anchor),
            drift: Math.abs(offset() - initial), yamlPreserved: yaml() === expanded });
        }
      }
      return samples;
    })()`);
    out.errors = await cdp.evaluate('window.__gate.errors');
    const failed = out.modeSwitch.some(sample => sample.actual !== sample.mode || !sample.sameSurface
      || sample.focused || !sample.yamlPreserved || !Number.isFinite(sample.drift) || sample.drift > 2);
    if (failed) out.errors.push('Markdown mode switch moved the viewport, stole focus or lost document state');
  }
  out.openLongtaskMaxMs = out.openLongtasks.length ? Math.max(...out.openLongtasks.map(task => task.dur)) : 0;
  out.verdict = out.modes.length === modes.length && out.modes.every(mode => !mode.failures.length) && !out.errors.length;
  // 超限纯文本走源码模式（CodeMirror 虚拟化）：首屏可读沿用原有 500ms 口径。
  if (path.basename(corpus) === 'plain-1m.md' && out.firstReadableMs > 500) { out.errors.push('1MiB plain first readable > 500ms'); out.verdict = false; }
  if (out.firstReadableMs > FIRST_READABLE_MAX_MS) { out.errors.push(`first readable > ${FIRST_READABLE_MAX_MS}ms`); out.verdict = false; }
  if (out.openLongtasks.some(task => task.dur > OPEN_LONGTASK_MAX_MS)) { out.errors.push(`open longtask > ${OPEN_LONGTASK_MAX_MS}ms`); out.verdict = false; }
} catch (error) { out.errors.push(String(error.stack ?? error)); }
finally { stopWatchdog(); cdp?.close(); await killChild(child); save(); }
console.log(JSON.stringify({ verdict:out.verdict, firstReadableMs:out.firstReadableMs, openLongtaskMaxMs:out.openLongtaskMaxMs,
  idleFrameP95:out.idleFrameP95, responseBudgetMs:out.responseBudgetMs,
  modes:out.modes.map(mode => ({ mode:mode.mode, frames:mode.interactionFrames, responseP95:mode.responseP95, firstInputMs:mode.firstInputMs,
    ax:mode.ax, mountLongtaskMaxMs:mode.mountLongtaskMaxMs, settle:mode.settle, rail:mode.rail, codeHighlight:mode.codeHighlight, failures:mode.failures })), errors:out.errors }));
process.exitCode = out.verdict ? 0 : 1;
