// 原生生命周期门：统一 PM 面首批正文出现后立即滚动或切换模式，验证迟到 NodeView/恢复任务不覆盖用户意图。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { EXE, RUN_DIR, waitTargets, connectCDP, reloadApp, waitFor, switchMdMode, dismissOverlay, killChild, sleep, INIT_OBSERVERS } from './gate-lib.mjs';

const corpus = path.resolve(process.argv[2] ?? path.join(RUN_DIR, 'corpus/dense-500k.md'));
const output = path.resolve(process.argv[3] ?? path.join(RUN_DIR, 'results/md-early-input.json'));
fs.mkdirSync(path.dirname(output), { recursive: true });
const out = { verdict: false, exe: EXE, sha256: crypto.createHash('sha256').update(fs.readFileSync(EXE)).digest('hex'), corpus, checks: [], errors: [] };
const save = () => fs.writeFileSync(output, JSON.stringify(out, null, 2));
const check = (name, pass, detail) => { out.checks.push({ name, pass:!!pass, ...detail }); save(); console.log(JSON.stringify(out.checks.at(-1))); };
const child = spawn(EXE, [corpus], { stdio: 'ignore', windowsHide: true,
  env: { ...process.env, WEBVIEW2_USER_DATA_FOLDER: process.env.ZIEDIT_GATE_PROFILE_ROOT ? path.join(process.env.ZIEDIT_GATE_PROFILE_ROOT,'early-input') : path.join(RUN_DIR, 'profiles/md-early-' + crypto.randomUUID()), ZIEDIT_GATE_CONFIG_ROOT: (process.env.ZIEDIT_GATE_PROFILE_ROOT ? path.join(process.env.ZIEDIT_GATE_PROFILE_ROOT,'early-input') : path.join(RUN_DIR, 'profiles/md-early-' + crypto.randomUUID())) + '-config' } });
let cdp, stage = '连接页面';
const previewReady = `!!document.querySelector('.md-pm-surface .md-prose') && window.__zieditTest?.getMarkdownSurface?.()?.kernel?.mode==='md'`;
const sourceReady = `!!document.querySelector('.view-host:not([hidden]) .cm-content') && !window.__zieditTest?.getMarkdownSurface?.()`;
try {
  cdp = await connectCDP((await waitTargets(60000)).webSocketDebuggerUrl);
  await cdp.send('Page.enable'); await cdp.send('Runtime.enable');
  await cdp.send('Page.addScriptToEvaluateOnNewDocument',{source:INIT_OBSERVERS});
  await reloadApp(cdp);
  stage = '等待语料打开';
  await waitFor(cdp, `document.querySelector('.tab.active')?.title.split('\\n')[0].toLowerCase() === ${JSON.stringify(corpus.toLowerCase())}`, 180000);
  await dismissOverlay(cdp); await waitFor(cdp,`!!window.__zieditTest?.getMarkdownSurface`,30000);
  await cdp.evaluate(`window.__earlyErrors=[];window.addEventListener('error',e=>window.__earlyErrors.push(String(e.message)));`);
  stage = '初次进入 PM 阅读面';
  await switchMdMode(cdp, '渲染预览'); await waitFor(cdp,previewReady,180000);
  const firstPoint = await cdp.evaluate(`(()=>{const r=document.querySelector('.md-pm-scroll').getBoundingClientRect();return{x:r.left+r.width/2,y:r.top+r.height/2}})()`);
  for(let i=0;i<8;i++){await cdp.send('Input.dispatchMouseEvent',{type:'mouseWheel',...firstPoint,deltaX:0,deltaY:300});await sleep(50)}
  const oldPosition = await cdp.evaluate(`document.querySelector('.md-pm-scroll').scrollTop`);
  stage = '首次切换到源码';
  await switchMdMode(cdp, '源码视图'); await waitFor(cdp,sourceReady,180000);
  stage = '首批 PM 正文出现时立即切回并滚动';
  await switchMdMode(cdp, '渲染预览'); await waitFor(cdp,previewReady,180000);
  const WHEEL_DELTA = 350;
  const point = await cdp.evaluate(`(()=>{const sc=document.querySelector('.md-pm-scroll'),r=sc.getBoundingClientRect();
    window.__early={result:null,started:false};
    let armed=false;
    // 只认用户那一笔。有三类滚动位置变化不是用户的滚动：
    //   · 位置恢复分几步落位，每写一次 scrollTop 都派发一次 scroll 事件（程序回声）；
    //   · 视口窗口的换窗、图片加载后的块高修正都会改写 scrollTop，为的是眼前的内容不动（契约 §3.1 的滚动补偿）；
    //   · 窗口自己的 scroll 监听排在前面，同一个事件里它可能已经改写过位置。
    // 经 scrollTop 写入而变的位置是程序回声，不经写入而变的位置才是原生（滚轮）提交；在写入入口先看一眼写入之前的原生位置，
    // 用户的那一笔就不会被同一次事件里的回声盖掉。只认收到过滚轮事件之后的第一次位置变化。
    const nativeScrollTop=Object.getOwnPropertyDescriptor(Element.prototype,'scrollTop');
    let written=sc.scrollTop,pending=null;
    // 诊断（ZIEDIT_EARLY_TRACE=1）：记下每一次 scrollTop 写入（来源调用栈）与逐帧锚点位置，失败时随结果带出来
    const trace=!!${process.env.ZIEDIT_EARLY_TRACE},writes=window.__early.writes=[],frames=window.__early.frames=[],events=window.__early.events=[],pre=window.__early.pre=[];
    const track=current=>{ if(Math.abs(current-written)<0.01)return; if(!armed||current<1||window.__early.started)return; pending=current; };
    // 平滑滚动由页面逐帧自己写位置，60Hz 下原生提交可能根本不发生：滚轮之后第一次让位置真的变化（≥0.01px）的写入
    // 同样是输入响应。滚轮之前的写入一律是程序回声，不计；已经认到原生提交时也不重复认。
    const responded=(before,after)=>{ if(pending!==null||Math.abs(after-before)<0.01)return; if(!armed||after<1||window.__early.started)return; pending=after; };
    Object.defineProperty(sc,'scrollTop',{configurable:true,get(){return nativeScrollTop.get.call(this)},set(value){track(nativeScrollTop.get.call(this));const from=nativeScrollTop.get.call(this);nativeScrollTop.set.call(this,value);written=nativeScrollTop.get.call(this);responded(from,written);
      if(trace&&writes.length<200)writes.push({at:Math.round(performance.now()),from:Math.round(from*10)/10,to:Math.round(written*10)/10,stack:String(new Error().stack).split('\\n').slice(2,8).map(s=>s.trim().replace(/^at /,'').split(' (')[0]).join(' <- ')})}});
    // 合成器收到滚轮就先开滚，滚轮事件本身要晚几毫秒才派发到页面：派发到时位置已经离开上一次写入的值，
    // 那就是这一笔的原生提交，当场认下——否则这一笔全在派发之前走完的话，就再也等不到「之后的位置变化」。
    sc.addEventListener('wheel',()=>{armed=true;const now=nativeScrollTop.get.call(sc);if(pending===null&&!window.__early.started&&now>=1&&Math.abs(now-written)>=0.01)pending=now;if(trace&&events.length<200)events.push({t:'wheel',at:Math.round(performance.now()),top:Math.round(now*10)/10})},{passive:true,capture:true});
    sc.addEventListener('scroll',()=>{track(nativeScrollTop.get.call(sc));if(trace&&events.length<200)events.push({t:'scroll',at:Math.round(performance.now()),top:Math.round(nativeScrollTop.get.call(sc)*10)/10})},{passive:true});
    if(trace)document.addEventListener('wheel',e=>{if(events.length<200)events.push({t:'doc-wheel',at:Math.round(performance.now()),tag:e.target instanceof Element?e.target.tagName+'.'+String(e.target.className).slice(0,30):String(e.target),inScroller:!!(e.target instanceof Element&&e.target.closest('.md-pm-scroll')),prevented:e.defaultPrevented,y:e.deltaY})},{capture:true,passive:true});
    // 取锚与逐帧量测放到动画帧里做：换窗在同一个事件里先改文档、后补滚动位置，事件处理途中量到的是补之前的瞬态，
    // 读者看到的（也是本条要守的）是每一帧落定之后的位置。
    // 取「从视口顶之下开始的第一块」，off 是探测线相对视口顶的纵向偏移。探测点落在块与块之间的外边距上时取不到块
    // （命中的是阅读栏自己）；落在一个跨着探测线的大块里时也不拿它当锚：它的顶边在探测线之外，图片出图、
    // 加载提示撤掉时它自己会变矮，而它下面的内容（读者在读的）照旧不动。
    const pick=off=>{const rect=sc.getBoundingClientRect(),column=sc.querySelector('.md-prose,.cm-content');
      // 阅读栏居中且最宽 800px：探测点以栏左缘为基准（以滚动容器左缘为基准会落在页边距上，取不到正文块）
      const hit=document.elementFromPoint((column?.getBoundingClientRect().left??rect.left)+Math.min(70,rect.width/3),rect.top+20+off);
      let n=hit?.closest('p,h1,h2,h3,h4,h5,h6,.md-code-node,td,th,pre,table,.md-render-node')??null;
      if(n&&n.getBoundingClientRect().top<rect.top+off-0.5)n=null;
      if(!n)n=[...sc.querySelectorAll('.md-prose > *')].find(el=>el.isConnected&&!el.hidden&&!el.classList.contains('md-window-ph')&&el.getBoundingClientRect().top>=rect.top+off-0.5)??null;
      return{node:n,hit};};
    let node=null,anchorTop=0,startedAt=0,firstTop=0,restTop=0,maxDrift=0,lost=false,landed=false,anchored=false,restTicks=0,lastPosition=null,completedAt,previous=null,landingOffset=null,startMoved=null;
    let minScrollTop=Infinity,maxScrollTop=0,maxBackward=0,revertedToTop=false;const positions=[];
    const tick=()=>{
      const current=nativeScrollTop.get.call(sc);
      if(trace&&!window.__early.started&&pre.length<160)pre.push({at:Math.round(performance.now()),top:Math.round(current*10)/10});
      if(!window.__early.started&&pending!==null){
        window.__early.started=true;
        firstTop=pending;previous=pending;positions.push(pending);
      }
      if(!window.__early.started)return;
      positions.push(current);
      minScrollTop=Math.min(minScrollTop,current);maxScrollTop=Math.max(maxScrollTop,current);
      if(previous!==null)maxBackward=Math.max(maxBackward,previous-current);previous=current;
      // 滚轮之后是一段渐缓动画，位置逐帧在写：连着几帧不动才算落定，落定之后才取锚。动画途中取锚的话，
      // 量到的「漂移」是读者自己这一笔的后半程，必然超限。
      if(!anchored){
        restTicks=lastPosition!==null&&Math.abs(current-lastPosition)<0.01?restTicks+1:0;lastPosition=current;
        if(restTicks<3)return;
        anchored=true;restTop=current;
        window.__early.anchored=true;
        // 起点判据：发滚轮之前贴着视口顶的那一块，落定时必须已经向上让出至少半个滚轮量——被迟到的恢复或补偿
        // 原样拉回、半途作废时，它还停在原处。落点（再往下滚一个滚轮量之后该贴着视口顶的那一块）只作记录：首批正文
        // 仍在异步排版，起点与落点之间的块高会变，按落点判会把正常的排版变化误判成输入被覆盖。
        const shifted=start&&start.isConnected?startTop-start.getBoundingClientRect().top:current-startScroll;
        landed=shifted>=${WHEEL_DELTA}/2;startMoved=Number.isNaN(shifted)?null:Math.round(shifted*10)/10;
        landingOffset=landing&&landing.isConnected?Math.round((landing.getBoundingClientRect().top-landingTop+${WHEEL_DELTA})*10)/10:null;
        const chosen=pick(0),hit=chosen.hit;
        node=chosen.node;
        if(!node){cleanup();window.__early.result={missing:true,landed,probe:{scrollTop:current,hit:hit?hit.tagName+'.'+String(hit.className).slice(0,40):null,hitText:(hit?.textContent||'').slice(0,40),windowActive:window.__zieditTest.getMarkdownSurface?.().windowStats?.()?.active===true},...(trace?{events,pre}:{})};return;}
        anchorTop=node.getBoundingClientRect().top;startedAt=performance.now();
      }
      lost ||= !node.isConnected;
      revertedToTop ||= current<1;
      const anchor=node.isConnected?Math.round(node.getBoundingClientRect().top*10)/10:null;
      if(node.isConnected)maxDrift=Math.max(maxDrift,node.getBoundingClientRect().top-anchorTop);
      if(trace&&frames.length<120)frames.push({at:Math.round(performance.now()),top:Math.round(current*10)/10,anchor,gen:window.__zieditTest?.getMarkdownSurface?.()?.window?.windowGeneration??null,
        ranges:window.__zieditTest?.getMarkdownSurface?.()?.window?.windowRanges?.map(range=>range.parent+':'+range.first+'..'+range.last).join(' ')??null,node:node.tagName+'.'+String(node.className).slice(0,24)+' '+(node.textContent||'').slice(0,30)});
      const complete=!sc.querySelector('.md-render-preview[data-render-state="loading"],.md-render-target[data-render-state="loading"]')
        && [...sc.querySelectorAll('img')].every(image=>image.complete);
      if(complete && completedAt===undefined)completedAt=performance.now();
      if(completedAt!==undefined && performance.now()-completedAt>=1500 || performance.now()-startedAt>170000){
        cleanup();
        window.__early.result={maxDrift,lost,landed,landingOffset,startMoved,startText:(start?.textContent||'').slice(0,24),scrollTop:firstTop,restTop,finalTop:current,minScrollTop,maxScrollTop,maxBackward,revertedToTop,positions,complete,elapsed:performance.now()-startedAt,
          ...(trace?{writes,frames,events,pre}:{}),...(trace?{loading:[...sc.querySelectorAll('.md-render-preview[data-render-state],.md-render-target[data-render-state]')].length}:{}),anchorTop};
      }
    };
    // 每帧量「画出来的」状态。动画帧回调里读几何会强制排版：换窗补偿、图片出图后加载提示撤掉的高度修正都在
    // 尺寸通知里补滚动位置，那时量到的是「文档已变、滚动位置还没补」的瞬态（通知回调在同一帧、绘制之前补上，
    // 读者看不到）。所以动画帧里只做一件事：对一个哨兵元素重新 observe；尺寸通知在本帧排版之后派发，
    // 观察者按创建顺序回调，本探针晚于窗口的观察者创建——回调时窗口的补偿已经补上，读到的就是这一帧要画的。
    const sentinel=document.createElement('span');sentinel.style.cssText='position:absolute;width:1px;height:1px;visibility:hidden;pointer-events:none';sc.append(sentinel);
    let frameRequest=0;
    const sampler=new ResizeObserver(()=>{if(!window.__early.result)tick();});
    const cleanup=()=>{cancelAnimationFrame(frameRequest);sampler.disconnect();sentinel.remove();delete sc.scrollTop;};
    const schedule=()=>{frameRequest=requestAnimationFrame(()=>{frameRequest=0;if(window.__early.result)return;sampler.disconnect();sampler.observe(sentinel);schedule();});};
    schedule();
    // 起点与落点：发滚轮之前先记下贴着视口顶的那一块（起点，判据用），以及「再往下滚一个滚轮量之后该贴着视口顶出现的那一块」
    // （落点，只作记录）。
    const start=pick(0).node,startTop=start?start.getBoundingClientRect().top:NaN,startScroll=nativeScrollTop.get.call(sc);
    const landing=pick(${WHEEL_DELTA}).node,landingTop=landing?landing.getBoundingClientRect().top:0;
    if(trace){const hit=document.elementFromPoint(r.left+r.width*.5,r.top+r.height*.45);events.push({t:'hit',tag:hit?hit.tagName+'.'+String(hit.className).slice(0,40):null,inScroller:!!hit?.closest('.md-pm-scroll'),focus:document.hasFocus(),visibility:document.visibilityState,scrollers:document.querySelectorAll('.md-pm-scroll').length,connected:sc.isConnected,visible:sc.offsetParent!==null,overlays:[...document.querySelectorAll('.ov-mask')].map(m=>(m.textContent??'').trim().slice(0,60))});}
    return{x:r.left+r.width*.5,y:r.top+r.height*.45}})()`);
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseWheel', ...point, deltaX: 0, deltaY: WHEEL_DELTA });
  await waitFor(cdp, `!!window.__early.result`, 120000).catch(async () => {
    const state = await cdp.evaluate(`({ ...window.__early, events:(window.__early.events??[]).slice(0,20), pre:(window.__early.pre??[]).slice(0,6), writes:(window.__early.writes??[]).slice(0,12), top:document.querySelector('.md-pm-scroll')?.scrollTop,
      overlays:[...document.querySelectorAll('.ov-mask')].map(m=>({cls:m.className,text:(m.textContent??'').trim().slice(0,160),display:getComputedStyle(m).display,opacity:getComputedStyle(m).opacity})) })`).catch(() => null);
    throw new Error(`探针 120 秒内没有产出结果：${JSON.stringify(state)?.slice(0, 5000)}`);
  });
  const early = await cdp.evaluate('window.__early.result');
  // 判据落在读者看见的内容上：这一笔滚起来了（发滚轮之前贴着视口顶的那一块已向上让出至少半个滚轮量）、落定之后
  // 滚到的那一块在屏幕上不挪（≤4px）、不丢、异步渲染收尾。滚动位置本身的回退不再单独否决：窗口的换窗补偿与图片
  // 加载后的高度修正会改写 scrollTop 而内容不动，真把用户拉回旧位置时由起点与锚点漂移抓。回退量与落点偏差仍记录在结果里。
  check('首批加载后用户滚动不会被旧位置恢复覆盖', oldPosition > 1000 && early.complete && !early.lost && !early.missing && early.landed && early.maxDrift <= 4
    && !early.revertedToTop,
    { oldPosition, ...early });

  stage = '观察销毁后的旧 PM 正文';
  await cdp.evaluate(`(()=>{window.__oldSurface=window.__zieditTest.getMarkdownSurface();window.__oldReading=window.__oldSurface.kernel.view.dom;
    window.__oldMutations={attached:0,detached:0,records:[]};window.__oldDetached=false;
    window.__oldObserver=new MutationObserver(records=>{for(const record of records){const bucket=window.__oldReading.isConnected?'attached':'detached';window.__oldMutations[bucket]++;
      if(window.__oldMutations.records.length<80)window.__oldMutations.records.push({type:record.type,connected:window.__oldReading.isConnected,detached:window.__oldDetached,target:record.target.nodeName});}});
    window.__oldObserver.observe(window.__oldReading,{childList:true,subtree:true,attributes:true,characterData:true});return 1})()`);
  await switchMdMode(cdp, '源码视图'); await waitFor(cdp,sourceReady,180000);
  await cdp.evaluate(`window.__oldDetached=true`);
  // Observer 回调是微任务：先交付销毁本身产生的变更，再建立静默窗口。
  await sleep(50);
  const destruction=await cdp.evaluate(`({connected:!!window.__oldReading.isConnected,mutations:window.__oldMutations,destroyed:window.__oldSurface.destroyed===true,unmounted:!window.__oldSurface.kernel.view})`);
  await cdp.evaluate(`window.__oldDestruction=${JSON.stringify(destruction)}`);
  const settledMutations=await cdp.evaluate(`({attached:window.__oldMutations.attached,detached:window.__oldMutations.detached})`);
  await cdp.evaluate(`window.__oldSettledMutations=${JSON.stringify(settledMutations)}`);
  await sleep(1800);
  const cleanup = await cdp.evaluate(`(()=>{const oldReading=window.__oldReading,oldSurface=window.__oldSurface;
    window.__oldObserver.disconnect();
    const data={connected:!!oldReading?.isConnected,mutations:window.__oldMutations??{attached:0,detached:0,records:[]},
      destruction:window.__oldDestruction,settledMutations:window.__oldSettledMutations,
      destroyed:oldSurface?.destroyed===true,unmounted:!oldSurface?.kernel?.view,errors:(window.__earlyErrors??[]).map(String)};
    window.__oldReading=null;window.__oldSurface=null;window.__oldObserver=null;window.__oldMutations=null;window.__oldDestruction=null;window.__oldSettledMutations=null;window.__earlyErrors=null;
    return data;})()`);
  check('切换模式后旧 PM 面的异步任务停止', !cleanup.connected && cleanup.destroyed && cleanup.unmounted && cleanup.errors.length === 0
    && cleanup.destruction.destroyed && cleanup.destruction.unmounted && cleanup.settledMutations.detached === cleanup.mutations.detached, cleanup);
  out.verdict = out.checks.every(item => item.pass);
} catch (error) { out.errors.push(stage + ': ' + String(error.stack ?? error)); }
finally { cdp?.close(); await killChild(child); save(); }
console.log(JSON.stringify({ verdict: out.verdict, errors: out.errors }));
process.exitCode = out.verdict ? 0 : 1;
