// gate-scroll-position.mjs — 真机滚动位置回归门（统一 PM 面）。
// A 形态往返保位；B 切标签保位（行级 + 视口顶那一块的视觉对照），另有标题边距专项；
// C 源码缩略图只导航；D 右轨属于当前渲染面（008：按占有者判定）；D2 渲染面点击缩略图导航并保位（008）；
// F PM 面切走即销毁、切回按同一文档会话重建并恢复位置（不再复用旧 IR 的驻留视图）。
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { RUN_DIR, EXE, waitTargets, connectCDP, reloadApp, waitMounted, killChild, sleep, clickXY, waitFor, dismissOverlay, switchMdMode as switchMode, INIT_OBSERVERS } from './gate-lib.mjs';
import { POSITION_TOLERANCE, pmTopAnchorPath, pmAnchorAtPath } from './gate-criteria.mjs';

const corpusDir = path.join(RUN_DIR, 'corpus');
const mdCorpus = path.join(corpusDir, 'mixed-100k.md');
if (!fs.existsSync(mdCorpus)) { console.error('缺语料 ' + mdCorpus + '（gen-corpus.mjs 生成）'); process.exit(1); }
const sideMd = path.join(corpusDir, 'note-small.md');
if (!fs.existsSync(sideMd)) fs.writeFileSync(sideMd, '# note\n\nsmall side file\n');
const wideTxt = path.join(corpusDir, 'wide-lines.txt');
if (!fs.existsSync(wideTxt)) fs.writeFileSync(wideTxt, Array.from({ length: 1200 }, (_, i) => `${String(i + 1).padStart(5, '0')} ` + 'abcdefghij'.repeat(40)).join('\n') + '\n');
const outFile = path.join(RUN_DIR, 'results', 'gate-scroll-position.json');
fs.mkdirSync(path.dirname(outFile), { recursive: true });
const webviewDir = process.env.ZIEDIT_GATE_PROFILE_ROOT ? path.join(process.env.ZIEDIT_GATE_PROFILE_ROOT,'position') : path.join(RUN_DIR, 'profiles', 'scroll-position-' + Date.now());
const out = { exe: EXE, corpus: mdCorpus, started: new Date().toISOString(), checks: [] };
const save = () => fs.writeFileSync(outFile, JSON.stringify(out, null, 2));
const check = (name, pass, detail) => { out.checks.push({ name, pass:!!pass, ...detail }); save(); console.log(`${pass ? 'PASS' : 'FAIL'} ${name} ${JSON.stringify(detail)}`); };
const WAIT_STABLE = `new Promise(resolve => { const t0 = performance.now(); let streak = 0, last = t0;
  const tick = t => { streak = t - last < 32 ? streak + 1 : 0; last = t; if (streak >= 12 || t - t0 > 1500) return resolve(1); requestAnimationFrame(tick); };
  requestAnimationFrame(tick); })`;
const PROBE = `window.__pos = {
  visibleCm() { return [...document.querySelectorAll('.view-host:not([hidden]) .cm-content')].find(e => e.offsetParent !== null)?.cmTile?.view ?? null; },
  surface() { return window.__zieditTest?.getMarkdownSurface?.() ?? null; },
  cmTop(v) { const h = v.scrollDOM.getBoundingClientRect().top - v.documentTop; const b = v.lineBlockAtHeight(Math.max(0, h));
    const a = v.state.doc.lineAt(b.from).number, z = v.state.doc.lineAt(Math.max(b.from, b.to)).number;
    return a + (b.height > 0 ? Math.min(1, Math.max(0, (h - b.top) / b.height)) : 0) * (z - a + 1); },
  top() { const surface = this.surface(); if (surface) return { surface:surface.kernel.mode, line:surface.sourceAnchorLine(), px:document.querySelector('.md-pm-scroll').scrollTop };
    const v = this.visibleCm(); return v ? { surface:'source', line:this.cmTop(v), px:v.scrollDOM.scrollTop, left:v.scrollDOM.scrollLeft,
      head:v.state.selection.main.head, lines:v.state.doc.lines } : null; },
};`;
async function settle(cdp, ms = 1000) { await sleep(ms); await cdp.evaluate(WAIT_STABLE); }
const SURFACE = {
  preview: `window.__pos.surface()?.kernel?.mode==='md' && !!document.querySelector('.md-pm-scroll')`,
  wysiwyg: `window.__pos.surface()?.kernel?.mode==='wysiwyg' && !!document.querySelector('.md-pm-scroll')`,
  source: `!!window.__pos.visibleCm() && !window.__pos.surface()`,
};
/** D2/F 的位置还原诊断：锚点与地址是否一致、恢复时是否还有尺寸变化未入表。只读，不参与判定。 */
const windowDebug = cdp => cdp.evaluate(`(() => { const s = window.__pos.surface(), w = s?.window; if (!s || !w) return null;
  const pending = [...w.liveElements].flatMap(el => { const where = w.observed.get(el); if (!where) return [];
    const table = where.parent < 0 ? w.table : w.subs.get(where.parent)?.table; if (!table) return [];
    const before = table.height(where.index), r = el.getBoundingClientRect(), height = r.height;
    return el.isConnected && !el.hidden && before > 0 && height > 0 && Math.abs(height - before) > 0.01
      ? [{ parent: where.parent, index: where.index, before, height, top: r.top, cls: String(el.className).slice(0, 80) }] : []; }).slice(0, 8);
  return { top: window.__pos.top(), anchor: w.readingAnchor, address: w.addressAtTop(), pending, stats: s.windowStats() }; })()`);
const tabAt = file => `[...document.querySelectorAll('.tab')].find(t => t.title.split('\\n')[0].toLowerCase() === ${JSON.stringify(file.toLowerCase())})`;
async function clickTab(cdp, file) {
  const r = await cdp.evaluate(`(() => { const el = ${tabAt(file)}; if (!el) return null; el.scrollIntoView({block:'nearest',inline:'center'}); const b = el.getBoundingClientRect(); return { x:b.left+b.width/2,y:b.top+b.height/2 }; })()`);
  if (!r) throw new Error('tab not found: ' + file);
  await clickXY(cdp, r.x, r.y); await waitFor(cdp, `${tabAt(file)}?.classList.contains('active')`);
}
function openInRunning(file) { const c = spawn(EXE, [file], { detached:true,stdio:'ignore',env:{...process.env,WEBVIEW2_USER_DATA_FOLDER:webviewDir,ZIEDIT_GATE_CONFIG_ROOT:webviewDir + '-config'} }); c.unref(); }

(async () => {
  const child = spawn(EXE, [mdCorpus], { detached:true,stdio:'ignore',env:{...process.env,WEBVIEW2_USER_DATA_FOLDER:webviewDir,ZIEDIT_GATE_CONFIG_ROOT:webviewDir + '-config'} }); child.unref();
  let cdp;
  try {
    cdp = await connectCDP((await waitTargets(30000)).webSocketDebuggerUrl);
    await cdp.send('Page.enable'); await cdp.send('Runtime.enable');
    await cdp.send('Page.addScriptToEvaluateOnNewDocument',{source:INIT_OBSERVERS});
    await reloadApp(cdp); await waitMounted(cdp); await sleep(1500);
    if (!(await dismissOverlay(cdp))) throw new Error('welcome/overlay modal not dismissible (fail-closed)');
    await waitFor(cdp,`!!window.__zieditTest?.getMarkdownSurface`,30000); await cdp.evaluate(PROBE);
    await switchMode(cdp,'渲染预览'); await waitFor(cdp,SURFACE.preview); await settle(cdp,1500);

    await cdp.evaluate(`document.querySelector('.md-pm-scroll').scrollTop=document.querySelector('.md-pm-scroll').scrollHeight*.45`);
    await settle(cdp,1000); const a0=await cdp.evaluate('window.__pos.top()'); const seen=[a0];
    for (const [label,surface] of [['源码视图','source'],['即时渲染','wysiwyg'],['渲染预览','preview']]) {
      await switchMode(cdp,label); await waitFor(cdp,SURFACE[surface]); await settle(cdp,1500); seen.push(await cdp.evaluate('window.__pos.top()'));
    }
    // 容差见 gate-criteria.mjs 的 POSITION_TOLERANCE（迁移前的口径）
    for(let i=1;i<seen.length;i++){const drift=Math.abs(seen[i].line-a0.line);check(`A 形态往返 ${seen[i-1].surface}→${seen[i].surface}`,drift<=POSITION_TOLERANCE.modeTripLines,{fromLine:+a0.line.toFixed(2),line:+seen[i].line.toFixed(2),drift:+drift.toFixed(2)})}

    // 切标签回来时，产品把离开瞬间的阅读位置换算成源码行、四舍五入到整数再还原（view-router.ts 的 switchAnchor）。
    // 所以基线也取在同一个整数行锚上：否则对照里混着锚点取整的差（最多半行、十几像素），4px 量到的就不是「还原」本身。
    // 实测形态往返后位置比整数行锚多 0.11 行（1532.11 对 1532.00），折算约 3px，已贴近判据。
    await cdp.evaluate(`(() => { const surface = window.__pos.surface(); if (!surface) throw new Error('PM surface missing before tab switch');
      const line = surface.sourceAnchorLine(); if (!Number.isFinite(line)) throw new Error('sourceAnchorLine unavailable before tab switch');
      surface.scrollToSourceLine(Math.max(1, Math.round(line))); return 1; })()`);
    await settle(cdp, 1000);
    const b0=await cdp.evaluate('window.__pos.top()');
    // 视觉锚：视口顶附近那个正文元素在 .md-prose 下的子节点路径。PM 面切走即销毁、切回按同一文档重建，路径在重建后不变；
    // 按文本找第一个同名元素会对到别处的重复段落上（实测对到 4 万像素之外）。取不到锚、或切回后找不回，都判负。
    const visualBefore=await cdp.evaluate(`(${pmTopAnchorPath.toString()})(document.querySelector('.md-pm-scroll'),24)`);
    openInRunning(sideMd); await waitFor(cdp,`${tabAt(sideMd)}?.classList.contains('active')`); await settle(cdp,600);
    await clickTab(cdp,mdCorpus); await waitFor(cdp,SURFACE.preview); await settle(cdp,1500);
    const b1=await cdp.evaluate('window.__pos.top()');
    const visualAfter=visualBefore?await cdp.evaluate(`(${pmAnchorAtPath.toString()})(document.querySelector('.md-pm-scroll'),${JSON.stringify(visualBefore.path)},${JSON.stringify(visualBefore.text)})`):null;
    check('B 切标签回来（渲染预览）',!!visualAfter&&Math.abs(b1.line-b0.line)<=POSITION_TOLERANCE.tabReturnLines
      &&Math.abs(visualAfter.y-visualBefore.y)<=POSITION_TOLERANCE.anchorPx,{before:+b0.line.toFixed(2),after:+b1.line.toFixed(2),visualBefore,visualAfter});

    // 原缺陷落在标题上边距，前面还有延迟失败的图片，必须单独覆盖这个边界：把正文中段一个标题的顶边滚到距视口顶 2px，
    // 切走再切回，标题位置不许变——按块的外边距还原会差出整个上边距。
    const heading=await cdp.evaluate(`(()=>{const sc=document.querySelector('.md-pm-scroll'),prose=sc.querySelector('.md-prose'),heads=[...prose.querySelectorAll('h2,h1')];
      const head=heads[Math.floor(heads.length/2)];if(!head)return null;
      sc.scrollTop+=head.getBoundingClientRect().top-sc.getBoundingClientRect().top+2;return{text:head.textContent}})()`);
    if(!heading)check('B 标题边距切标签保位',false,{reason:'document has no heading to anchor on'});
    else{
      await settle(cdp,400);
      const headingY=`(()=>{const sc=document.querySelector('.md-pm-scroll'),head=[...sc.querySelectorAll('.md-prose h2,.md-prose h1')].find(e=>e.textContent===${JSON.stringify(heading.text)});
        return head?head.getBoundingClientRect().top-sc.getBoundingClientRect().top:null})()`;
      const before=await cdp.evaluate(headingY);await clickTab(cdp,sideMd);await settle(cdp,600);
      await clickTab(cdp,mdCorpus);await waitFor(cdp,SURFACE.preview);await settle(cdp,1500);const after=await cdp.evaluate(headingY);
      check('B 标题边距切标签保位',before!=null&&after!=null&&Math.abs(after-before)<=POSITION_TOLERANCE.anchorPx,{heading,before,after,drift:before!=null&&after!=null?Math.abs(after-before):null});
    }

    await switchMode(cdp,'源码视图');await waitFor(cdp,SURFACE.source);await settle(cdp);
    await cdp.evaluate(`window.__pos.visibleCm().scrollDOM.scrollTop=window.__pos.visibleCm().scrollDOM.scrollHeight*.3`);await settle(cdp);
    const s0=await cdp.evaluate('window.__pos.top()');await clickTab(cdp,sideMd);await settle(cdp,600);await clickTab(cdp,mdCorpus);await waitFor(cdp,SURFACE.source);await settle(cdp,1200);
    const s1=await cdp.evaluate('window.__pos.top()');check('B 切标签回来（源码，像素级快照）',Math.abs(s1.px-s0.px)<=2,{pxBefore:s0.px,pxAfter:s1.px});

    await switchMode(cdp,'即时渲染');await waitFor(cdp,SURFACE.wysiwyg);await settle(cdp,1200);
    // 右轨属于当前渲染面。不能断言「PM 面不残留源码缩略图」——渲染面上出现任何缩略图即失败，
    // 分不清源码面的残留与渲染面自己的缩略图；改为按占有者判定，并要求恰好一条可见的滚动条。
    const d=await cdp.evaluate(`(()=>{const vis=el=>!!el&&el.getClientRects().length>0;return{scroller:!!document.querySelector('.md-pm-scroll'),
      owner:window.__zieditTest?.getRailOwner?.()??null,vscroll:document.querySelectorAll('#editorRail .vscroll').length,
      vscrollVisible:vis(document.querySelector('#editorRail .vscroll')),minimapVisible:vis(document.querySelector('#editorRail .minimap'))}})()`);
    check('D 右轨属于当前渲染面',d.scroller&&d.owner?.kind==='pm'&&d.vscroll===1&&d.vscrollVisible&&d.minimapVisible,d);
    // D2（008 补的正向断言）：在渲染面点击缩略图下半部，阅读位置前移；切走再切回后保持
    {
      const d0=await cdp.evaluate('window.__pos.top()');
      const map=await cdp.evaluate(`(()=>{const m=document.querySelector('#editorRail .minimap');if(!m||m.offsetParent===null)return null;const r=m.getBoundingClientRect();return{x:r.left+r.width/2,y:r.top+r.height*.7}})()`);
      if(!map)check('D2 渲染面点击缩略图下半部：阅读位置变化且切回后保持',false,{reason:'minimap hidden',pxBefore:d0.px});
      else{
        await clickXY(cdp,map.x,map.y);await settle(cdp,900);const d1=await cdp.evaluate('window.__pos.top()');
        const d1Debug=await windowDebug(cdp);
        await clickTab(cdp,sideMd);await settle(cdp,600);await clickTab(cdp,mdCorpus);await waitFor(cdp,SURFACE.wysiwyg);await settle(cdp,1200);
        const d2=await cdp.evaluate('window.__pos.top()'), d2Debug=await windowDebug(cdp);
        check('D2 渲染面点击缩略图下半部：阅读位置变化且切回后保持',d1.px>d0.px+POSITION_TOLERANCE.anchorPx&&Math.abs(d2.line-d1.line)<=POSITION_TOLERANCE.tabReturnLines,
          {pxBefore:d0.px,pxAfterClick:d1.px,lineAfterClick:d1.line,lineAfterReturn:d2.line,afterClick:d1Debug,afterReturn:d2Debug});
      }
    }
    const f0=await cdp.evaluate(`(()=>{const s=window.__pos.surface();window.__pmBefore={surface:s,kernel:s.kernel,doc:s.kernel.state.doc,top:window.__pos.top()};s.kernel.view.dom.dataset.gateMark='old';return window.__pmBefore.top})()`);
    const f0Debug=await windowDebug(cdp);
    await clickTab(cdp,sideMd);await settle(cdp,600);
    const destroyed=await cdp.evaluate(`window.__pmBefore.surface.destroyed===true && !window.__pmBefore.surface.kernel.view`);
    await clickTab(cdp,mdCorpus);await waitFor(cdp,SURFACE.wysiwyg);await settle(cdp,1200);
    const f1=await cdp.evaluate(`(()=>{const s=window.__pos.surface(),b=window.__pmBefore;return{newSurface:s!==b.surface,sameKernel:s.kernel===b.kernel,sameDoc:s.kernel.state.doc===b.doc,
      newDom:!s.kernel.view.dom.dataset.gateMark,top:window.__pos.top()}})()`);
    check('F PM 切标签销毁旧面、按同一会话重建并保位',destroyed&&f1.newSurface&&f1.sameKernel&&f1.sameDoc&&f1.newDom&&Math.abs(f1.top.line-f0.line)<=POSITION_TOLERANCE.tabReturnLines,{destroyed,...f1,lineBefore:f0.line,beforeDebug:f0Debug,afterDebug:await windowDebug(cdp)});

    openInRunning(wideTxt);await waitFor(cdp,`${tabAt(wideTxt)}?.classList.contains('active')`);await waitFor(cdp,SURFACE.source);await settle(cdp,1200);
    const c0=await cdp.evaluate(`(()=>{const v=window.__pos.visibleCm();v.dispatch({selection:{anchor:v.state.doc.line(3).from+5}});v.scrollDOM.scrollLeft=300;return{left:v.scrollDOM.scrollLeft,overflow:v.scrollDOM.scrollWidth>v.scrollDOM.clientWidth+10,head:v.state.selection.main.head}})()`);
    await settle(cdp,300);
    if(!c0.overflow)check('C 缩略图点击不动横向/光标',false,{reason:'无横向溢出，前置条件不成立',...c0});
    else{
      const mm=await cdp.evaluate(`(()=>{const m=document.querySelector('.editor-rail .minimap');if(!m||m.offsetParent===null)return null;const r=m.getBoundingClientRect();return{x:r.left+r.width/2,y:r.top+r.height*.7}})()`);
      if(!mm)check('C 缩略图点击不动横向/光标',false,{reason:'minimap hidden'});
      else{await clickXY(cdp,mm.x,mm.y);await settle(cdp,700);const c1=await cdp.evaluate('window.__pos.top()');check('C 缩略图点击不动横向/光标',c1.left===c0.left&&c1.head===c0.head&&c1.line>600,{leftBefore:c0.left,leftAfter:c1.left,headBefore:c0.head,headAfter:c1.head,topLineAfter:+c1.line.toFixed(1)})}
    }
    out.errors=await cdp.evaluate('window.__gate?.errors ?? []').catch(()=>[]);check('无原生脚本错误',out.errors.length===0,out.errors);
  } catch(err){out.fatal=String(err?.stack??err);console.error(out.fatal)}
  finally{out.verdict=!out.fatal&&out.checks.length>0&&out.checks.every(c=>c.pass);save();try{cdp?.close()}catch{}await killChild(child);console.log(`verdict: ${out.verdict?'PASS':'FAIL'} → ${outFile}`);process.exit(out.verdict?0:1)}
})();
