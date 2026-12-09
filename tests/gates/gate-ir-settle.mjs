// gate-ir-settle.mjs — 统一 PM 面「停稳不弹」真机门。
// 测什么：用户停止滚动、原生平滑滚动收尾之后，屏幕上的内容是否还会自己移动（主诉「停下就弹一下」）。
//   停稳后逐帧跟踪各锚点相对滚动容器顶边的屏幕 y，记录最大位移。锚点三类：
//   ① 视口顶附近的正文块（E1 滚轮下滚停住 / E2 滚轮上滚停住）；② 公式 NodeView；③ 表格。
//   公式与表格先把它们送进视口再测（E3），各自分别断言——靠滚动落点碰运气的话，跟踪窗里永远只有尾部的纯文本段。
// 判据：每个被跟踪的锚点最大位移 ≤ 4px 且不被卸载；滚动须在 120 帧内停稳。
// 前置：遮罩关不掉即 fail-closed；等滚动动画停稳（连续 3 帧 scrollTop 不变）才开始跟踪，不把平滑滚动的余程算成漂移；
//   渲染库先就绪（冷启动 MathJax 可达 10s+），加载中的公式成图时会改变自身高度，那属于异步交付而不是「停稳」，不混进基线——
//   每个用例跟踪前都等视口内没有加载中的渲染节点（滚进来才首次成图的公式尤其如此），等不到记为该用例失败。
// 用法: node tests/gates/gate-ir-settle.mjs [out.json]   （仅 Windows）
// 结果: RUN_DIR/results/pm-settle.json；全部判据通过退出码 0
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { EXE,RUN_DIR,waitTargets,connectCDP, reloadApp,waitFor,switchMdMode,dismissOverlay,killChild,sleep,setNativeWindowSize,INIT_OBSERVERS } from './gate-lib.mjs';
import { SETTLE_BUDGET, waitScrollStable, trackPmSettle, pmSettleFailures } from './gate-criteria.mjs';
const corpus=path.join(RUN_DIR,'corpus','pm-settle.md'),output=path.resolve(process.argv[2]??path.join(RUN_DIR,'results','pm-settle.json'));
fs.mkdirSync(path.dirname(corpus),{recursive:true});fs.mkdirSync(path.dirname(output),{recursive:true});
fs.writeFileSync(corpus,'# PM settle\n\n'+Array.from({length:30},(_,i)=>`Paragraph ${i} with **bold** text.`).join('\n\n')+'\n\n$$\nE = mc^2\n$$\n\n| A | B |\n| --- | --- |\n| one | two |\n\n'+Array.from({length:30},(_,i)=>`Tail ${i}`).join('\n\n'));
const TRACK_MS=1500,MAX_STABLE_FRAMES=120,RENDER_WAIT_MS=30000;
// 未交付的渲染请求：loading 是已请求、还没成图；pending 是还没接近视口的惰性节点（render.ts 的 LAZY_MARGIN），它不在渲染也不会变高度，
// 不算「未就绪」——算进来的话离屏公式一多，等待必然超时。
const RENDERS_SETTLED=`!document.querySelector('.md-pm-scroll .md-render-preview[data-render-state="loading"]')`;
const report={exe:EXE,corpus,budget:{...SETTLE_BUDGET,trackMs:TRACK_MS,maxStableFrames:MAX_STABLE_FRAMES,renderWaitMs:RENDER_WAIT_MS},checks:[],cases:[],verdict:false};const save=()=>fs.writeFileSync(output,JSON.stringify(report,null,2));
const check=(name,pass,detail)=>{report.checks.push({name,pass:!!pass,detail});save();console.log(`${pass?'PASS':'FAIL'} ${name}${pass?'':' '+JSON.stringify(detail)}`)};
const child=spawn(EXE,[corpus],{stdio:'ignore',windowsHide:true,env:{...process.env,WEBVIEW2_USER_DATA_FOLDER:path.join(RUN_DIR,'profiles','pm-settle-'+Date.now()),ZIEDIT_GATE_CONFIG_ROOT:path.join(RUN_DIR,'profiles','pm-settle-config')}});let cdp;
try{
  cdp=await connectCDP((await waitTargets(60000)).webSocketDebuggerUrl);await cdp.send('Page.enable');await cdp.send('Runtime.enable');
  await cdp.send('Page.addScriptToEvaluateOnNewDocument',{source:INIT_OBSERVERS});await reloadApp(cdp);await sleep(500);
  await waitFor(cdp,`!!document.querySelector('.cm-content,.md-pm-surface .md-prose')`,180000);
  // 遮罩关不掉时后面的滚轮全部打在遮罩上，测什么都不是「停稳」
  if(!(await dismissOverlay(cdp)))throw new Error('welcome/overlay modal not dismissible (fail-closed)');
  await waitFor(cdp,`!!window.__zieditTest?.getMarkdownSurface`,30000);
  await setNativeWindowSize(child.pid,1296,841);await switchMdMode(cdp,'即时渲染');
  await waitFor(cdp,`!!document.querySelector('.md-render-node')&&!!document.querySelector('.md-prose table')`,60000);
  // 先让渲染库就绪（只作记录）：首个用例开测前仍没交付的，收尾的「异步渲染完成」一项会判负。
  report.renderReady=await waitFor(cdp,RENDERS_SETTLED,30000).then(()=>true,()=>false);
  save();await sleep(1000);
  const point=await cdp.evaluate(`(()=>{const r=document.querySelector('.md-pm-scroll').getBoundingClientRect();return{x:r.left+r.width/2,y:r.top+r.height/2}})()`);
  const wheel=async(deltaY,times)=>{for(let i=0;i<times;i++){await cdp.send('Input.dispatchMouseEvent',{type:'mouseWheel',...point,deltaX:0,deltaY});await sleep(45)}};
  const runCase=async(kind,act,nodeViews=false)=>{
    await act();
    // 先等渲染交付、再等滚动停稳：成图会改自身高度并可能带出一次滚动补偿，两者都不属于停稳后的漂移。
    const renderSettled=await waitFor(cdp,RENDERS_SETTLED,RENDER_WAIT_MS).then(()=>true,()=>false);
    const stable=await cdp.evaluate(`(${waitScrollStable.toString()})(${MAX_STABLE_FRAMES})`);
    const track=await cdp.evaluate(`(${trackPmSettle.toString()})(document.querySelector('.md-pm-scroll'),${SETTLE_BUDGET.probeOffsetPx},${TRACK_MS})`);
    const reasons=pmSettleFailures(track);
    if(!stable.stable)reasons.push(`scroll did not settle within ${stable.frames} frames`);
    if(!renderSettled)reasons.push(`asynchronous render was still loading ${RENDER_WAIT_MS}ms after the last input`);
    const tracked=track.anchors?.map(a=>a.name)??[];
    for(const name of ['math','table'])if(nodeViews&&!tracked.includes(name))reasons.push(`${name} NodeView was not inside the tracking window`);
    const rec={kind,pass:reasons.length===0,reasons,renderSettled,stable,...track};report.cases.push(rec);
    check(kind,rec.pass,rec);
  };
  await runCase('E1 滚轮下滚停住：锚点不漂移不卸载',()=>wheel(180,16));
  await runCase('E2 滚轮上滚停住：锚点不漂移不卸载',()=>wheel(-180,8));
  // E3：先把表格顶边放到视口底下方 40px，再用真实滚轮下滚两格——公式紧挨在表格上方，两者都进视口
  await runCase('E3 公式与表格 NodeView 进视口后停住：不漂移不卸载',async()=>{
    await cdp.evaluate(`(()=>{const sc=document.querySelector('.md-pm-scroll'),table=sc.querySelector('.md-prose table');if(!table)throw new Error('table missing');sc.scrollTop+=table.getBoundingClientRect().top-sc.getBoundingClientRect().bottom+40;return sc.scrollTop})()`);
    await sleep(150);await wheel(180,2);
  },true);
  // 右轨归属：不能按「无旧 IR 缩略图残留」判定，渲染面上出现任何缩略图即失败；
  // 现在渲染面自己占有右轨，改为按测试桥报告的占有者判定——右轨属于当前渲染面。
  const resources=await cdp.evaluate(`({loading:document.querySelectorAll('.md-render-preview[data-render-state="loading"]').length,
    railOwner:window.__zieditTest?.getRailOwner?.()??null,errors:window.__gate.errors})`);
  check('异步渲染完成且右轨属于当前渲染面、无脚本错误残留',resources.loading===0&&resources.railOwner?.kind==='pm'&&resources.errors.length===0,resources);
}catch(error){report.fatal=String(error?.stack??error);check('fatal',false,report.fatal)}finally{try{cdp?.close()}catch{}await killChild(child);report.verdict=!report.fatal&&report.checks.length>0&&report.checks.every(c=>c.pass);save()}
process.exitCode=report.verdict?0:1;
