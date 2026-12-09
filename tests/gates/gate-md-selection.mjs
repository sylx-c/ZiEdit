// gate-md-selection.mjs — 统一 PM 面的原生 WebView2 选区几何与可见着色门禁。
// 不写 OS 剪贴板。旧 drawn/native 两套候选已随 CM6 IR 退役：现在只验收浏览器原生 Selection 与 PM selection 的一致性。
// WebView2 的 CDP mouseMoved 对普通阅读 DOM 不总是延伸选区，因此阅读面用可信 click + Shift+click；
// 即时渲染另跑真实 drag，覆盖按下/移动/释放、失焦复焦和异步高亮到达后的选区稳定。
// 「可见着色」的像素对照只在选区包围盒内进行，基线是焦点落在同一点、未选中的一帧，再补一张清空后的对照——
// 光标闪烁、状态栏、悬停样式都进不了盒子，与选区无关的变化无法替它通过。
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { EXE, PORT, RUN_DIR, clickXY, connectCDP, reloadApp, createMouseDrag, dismissOverlay, killChild, pressKey,
  readDisplayEnvironment, setNativeWindowSize, sleep, switchMdMode, waitFor, waitTargets, INIT_OBSERVERS } from './gate-lib.mjs';
import { SELECTION_PAINT, selectionPaintFailures, selectionRectsWithin, rectBoundingBox, decodePng, diffRgba } from './gate-criteria.mjs';

const output = path.resolve(process.argv[2] ?? path.join(RUN_DIR, 'results/md-selection-pm.json'));
const frames = `${output}.frames`;
const scratch = path.join(RUN_DIR, 'md-selection', randomUUID());
const file = path.join(scratch, 'selection.md');
const profile = path.join(scratch, 'webview-profile');
const source = `# Selection fixture

Alpha brave charlie delta echo foxtrot golf hotel india juliet.

A second paragraph with **bold words** and plain tails for selection across inline marks.

| Column | Value |
| --- | --- |
| Table cell selection | Original |

\`\`\`js
const selected = "code text";
\`\`\`

Tail paragraph after code and table.
`;
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const report = { schemaVersion:2, started:new Date().toISOString(), verdict:false,
  scope:'Unified PM native selection, visible geometry and paint; no OS clipboard writes',
  clipboard:{status:'not-run',reason:'WebView profiles do not isolate the Windows clipboard'},
  fixture:{file,sha256:sha(source)},checks:[],errors:[] };
const save = () => fs.writeFileSync(output,JSON.stringify(report,null,2)+'\n');
const check = (name,pass,detail=null) => {report.checks.push({name,pass:!!pass,detail});save();console.log(`${pass?'PASS':'FAIL'} ${name}${pass?'':' '+JSON.stringify(detail)}`)};
const settle = cdp => cdp.evaluate('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))');
function portOccupied(){return new Promise((resolve,reject)=>{const socket=net.connect({host:'127.0.0.1',port:PORT});socket.once('connect',()=>{socket.destroy();resolve(true)});socket.once('error',error=>error.code==='ECONNREFUSED'?resolve(false):reject(error));socket.setTimeout(1500,()=>{socket.destroy();reject(new Error('CDP ownership preflight timed out'))})})}
// 整视口按 CSS 像素 1:1 截图：clip.scale 取 1/devicePixelRatio——CDP 的 clip.scale 是「页面缩放因子」，
// scale=1 表示按设备像素比输出（本机 1.25），截图像素是 CSS 像素的 1.25 倍，选区 client rect（CSS 像素）
// 直接当截图像素坐标用会错位（实测 diffRgba 在选区包围盒内读到 0 个差异像素，尽管高亮肉眼可见）。
async function capture(cdp,name){const clip=await cdp.evaluate('({x:0,y:0,width:Math.floor(innerWidth),height:Math.floor(innerHeight),scale:1/(window.devicePixelRatio||1)})');
  const {data}=await cdp.send('Page.captureScreenshot',{format:'png',fromSurface:true,captureBeyondViewport:false,clip});
  const bytes=Buffer.from(data,'base64');fs.mkdirSync(frames,{recursive:true});const filename=path.join(frames,name+'.png');fs.writeFileSync(filename,bytes);
  return{bytes,file:filename,sha256:sha(bytes)}}

const TARGETS = {
  paragraph:{selector:'.md-prose p',contains:'Alpha brave',start:6,end:24,expected:'brave charlie delta'},
  // 从加粗前的纯文本跨过 <strong> 选到其后：基线与清空点击落点同在纯文本上，不触发行内语法就地展开
  inline:{selector:'.md-prose p',contains:'A second paragraph',start:19,end:37,expected:'with bold words and'},
  table:{selector:'.md-prose td',contains:'Table cell selection',start:0,end:10,expected:'Table cell '},
};
async function endpoints(cdp,target){return cdp.evaluate(`(()=>{const root=[...document.querySelectorAll(${JSON.stringify(target.selector)})].find(e=>e.textContent.includes(${JSON.stringify(target.contains)}));if(!root)throw new Error('selection target missing');const walker=document.createTreeWalker(root,NodeFilter.SHOW_TEXT);let node,offset=0,start,end;const at=(wanted,isEnd=false)=>{while((node=walker.nextNode())){const next=offset+node.length;if(wanted>=offset&&wanted<=next){const range=document.createRange();range.setStart(node,wanted-offset);range.setEnd(node,Math.min(node.length,wanted-offset+1));const r=range.getBoundingClientRect();return isEnd?{x:r.right-1,y:(r.top+r.bottom)/2}:{x:r.left+Math.min(2,r.width/4),y:(r.top+r.bottom)/2}}offset=next}throw new Error('selection offset missing')};start=at(${target.start});walker.currentNode=root;offset=0;end=at(${target.end},true);return{start,end}})()`)}
async function shiftClick(cdp,point){await cdp.send('Input.dispatchMouseEvent',{type:'mousePressed',x:point.x,y:point.y,button:'left',clickCount:1,modifiers:8});await cdp.send('Input.dispatchMouseEvent',{type:'mouseReleased',x:point.x,y:point.y,button:'left',clickCount:1,modifiers:8})}
/** 先把焦点落在 start，再把选区拉到 end（真实拖拽，或 Shift+click）；返回选区起点，供调用方再次塌缩到同一点。 */
const selectionTrace=[];
async function selectTarget(cdp,target,drag=false){const {start,end}=await endpoints(cdp,target);
  // 预览面先点出同焦点基线；即时渲染已有未选基线，拖拽不再额外点击，避免双击/三击进入整词整段选区。
  if(!drag){await clickXY(cdp,start.x,start.y);await new Promise(r=>setTimeout(r,250))}
  if(drag){
    const d=createMouseDrag(cdp);try{await d.press(start);for(let i=1;i<=8;i++){await d.move({x:start.x+(end.x-start.x)*i/8,y:start.y+(end.y-start.y)*i/8});await new Promise(r=>setTimeout(r,16))}await settle(cdp);await d.release()}finally{await d.cancel()}
  }else await shiftClick(cdp,end);await settle(cdp);
  // 诊断：这次选择之后页面选区与焦点的实际状态（排查拖选不出选区时用）
  selectionTrace.push(await cdp.evaluate(`(()=>{const v=window.__zieditTest?.getMarkdownSurface?.()?.kernel?.view,a=document.activeElement;return{mode:v?.dom?.closest('.md-pm-surface')?window.__zieditTest.getMarkdownSurface().kernel.mode:null,drag:${drag},target:${JSON.stringify(target.contains)},text:document.getSelection()?.toString()??'',viewFocus:v?.hasFocus?.()??null,docFocus:document.hasFocus(),editable:v?.editable??null,active:a?(a.tagName+'.'+String(a.className).slice(0,24)):null}})()`));
  return start}
async function collapseAt(cdp,point){await sleep(650);await clickXY(cdp,point.x,point.y);await settle(cdp);await waitFor(cdp,`!document.getSelection()?.toString()`)}
/** 把焦点落在 target 的选区起点（未选中的塌缩光标），返回起点坐标。 */
async function collapseToTarget(cdp,target){const {start}=await endpoints(cdp,target);await collapseAt(cdp,start);return start}
// clip：滚动容器与视口的交集——选区矩形必须整体落在其中才算「在 PM 面内可见」。
async function observe(cdp){return cdp.evaluate(`(()=>{const selection=document.getSelection(),surface=window.__zieditTest?.getMarkdownSurface?.(),sc=document.querySelector('.md-pm-scroll');
  const rects=selection?.rangeCount?[...selection.getRangeAt(0).getClientRects()].map(r=>({left:r.left,right:r.right,top:r.top,bottom:r.bottom,width:r.width,height:r.height})):[];
  const sr=sc?.getBoundingClientRect(),clip=sr?{left:Math.max(0,sr.left),top:Math.max(0,sr.top),right:Math.min(innerWidth,sr.right),bottom:Math.min(innerHeight,sr.bottom)}:null;
  const model=surface?.kernel?.view?.state?.selection;return{text:selection?.toString()??'',anchor:selection?.anchorOffset,focus:selection?.focusOffset,rects,clip,model:model?{from:model.from,to:model.to,anchor:model.anchor,head:model.head,text:surface.kernel.state.doc.textBetween(model.from,model.to,' ')}:null,doc:surface?.kernel?.getMarkdown()}})()`)}
async function paletteRun(cdp,text){await pressKey(cdp,'p','KeyP',80,10);await waitFor(cdp,`!!document.querySelector('.cmd-overlay .cmd-input')`);await waitFor(cdp,`document.activeElement?.matches('.cmd-overlay .cmd-input')`);await cdp.send('Input.insertText',{text});const item=`[...document.querySelectorAll('.cmd-overlay .cmd-item')].find(e=>e.textContent.includes(${JSON.stringify(text)}))`;await waitFor(cdp,`!!(${item})`);const r=await cdp.evaluate(`(()=>{const r=(${item}).getBoundingClientRect();return{x:r.left+r.width/2,y:r.top+r.height/2}})()`);await clickXY(cdp,r.x,r.y);await waitFor(cdp,`!document.querySelector('.cmd-overlay')`);await new Promise(res=>setTimeout(res,200))}

let child,cdp;
if(process.platform!=='win32')throw new Error('This gate requires Windows/WebView2');
fs.mkdirSync(path.dirname(output),{recursive:true});fs.mkdirSync(scratch,{recursive:true});fs.writeFileSync(file,source,{flag:'wx'});
try{
  const manifest=process.env.ZIEDIT_GATE_BUILD_MANIFEST??(process.env.ZIEDIT_GATE_EXE?path.join(path.dirname(EXE),'gate-build.json'):path.join(RUN_DIR,'native-gate-build/gate-build.json'));
  const build=JSON.parse(fs.readFileSync(manifest,'utf8')),exeSha256=sha(fs.readFileSync(EXE));
  report.build={exe:EXE,exeSha256,manifest,sourceSha256:build.sourceAfter?.sha256,status:build.status};
  const statusOk=build.status==='passed'||(build.mode==='fast-dev'&&build.status==='dev-only');
  if(!statusOk||exeSha256!==build.exeSha256||!build.sourceAfter?.sha256)throw new Error('Executable is not bound to a successful isolated gate build');
  if(await portOccupied())throw new Error(`CDP port ${PORT} already in use`);
  report.display=await readDisplayEnvironment();
  child=spawn(EXE,[file],{stdio:'ignore',windowsHide:true,env:{...process.env,WEBVIEW2_USER_DATA_FOLDER:profile,ZIEDIT_GATE_CONFIG_ROOT:path.join(scratch,'config')}});
  const target=await waitTargets(60000);cdp=await connectCDP(target.webSocketDebuggerUrl);await cdp.send('Page.enable');await cdp.send('Runtime.enable');
  await cdp.send('Page.addScriptToEvaluateOnNewDocument',{source:INIT_OBSERVERS});await reloadApp(cdp);await sleep(500);
  await waitFor(cdp,`document.querySelector('.tab.active')?.title.split('\\n')[0].toLowerCase()===${JSON.stringify(file.toLowerCase())}`,60000);
  if(!(await dismissOverlay(cdp)))throw new Error('Overlay still intercepting native input');await waitFor(cdp,`!!window.__zieditTest?.getMarkdownSurface`,30000);
  report.window={pid:child.pid,profile,requested:{width:1296,height:841},previous:await setNativeWindowSize(child.pid,1296,841)};

  for(const [mode,label,pmMode] of [['preview','渲染预览','md'],['instant','即时渲染','wysiwyg']]){
    await switchMdMode(cdp,label);await waitFor(cdp,`window.__zieditTest?.getMarkdownSurface?.()?.kernel?.mode==='${pmMode}'`);await sleep(600);
    for(const [name,target] of Object.entries(TARGETS)){
      if(name==='table'&&mode==='instant')continue; // 表格 drag 由 tableEditing 解释为 CellSelection，在独立表格门禁覆盖
      // 三帧同焦点：焦点先落在选区起点并留基线，选区帧、清空帧都与这条基线比。
      const start=await collapseToTarget(cdp,target),baseline=await observe(cdp),focused=await capture(cdp,`${mode}-${name}-focused`);
      await selectTarget(cdp,target,mode==='instant'&&name==='paragraph');
      const selectedFrame=await capture(cdp,`${mode}-${name}-selected`),selected=await observe(cdp);
      await collapseAt(cdp,start);const cleared=await capture(cdp,`${mode}-${name}-cleared`);
      const box=rectBoundingBox(selected.rects);
      const againstBaseline=frame=>diffRgba(decodePng(frame.bytes),decodePng(focused.bytes),{region:box,strongDelta:SELECTION_PAINT.strongDelta});
      const pixels=box?{selected:againstBaseline(selectedFrame),cleared:againstBaseline(cleared)}:null;
      const paint=pixels?selectionPaintFailures({area:box.area,boxHeight:box.height,selected:pixels.selected,cleared:pixels.cleared}):['selection bounding box is empty'];
      check(`${mode}/${name} 原生选区文本`,selected.text===target.expected,{expected:target.expected,actual:selected.text});
      check(`${mode}/${name} 选区几何在 PM 面内可见`,selectionRectsWithin(selected.rects,selected.clip)&&paint.length===0,{rects:selected.rects,clip:selected.clip,box,paint,pixels});
      check(`${mode}/${name} 选择不改文档`,selected.doc===baseline.doc);
      if(mode==='instant')check(`${mode}/${name} PM selection 与原生选区同向`,selected.model&&selected.model.from<selected.model.to&&selected.model.text.replace(/\s+/g,' ').trim()===target.expected,selected.model);
    }
  }

  // 全局只读：写路径关闭，原生选择复制能力保留。
  await paletteRun(cdp,'全局只读锁定');await waitFor(cdp,`window.__zieditTest?.getMarkdownSurface?.()?.kernel?.editable===false`);
  await selectTarget(cdp,TARGETS.paragraph,false);const readonlySelection=await observe(cdp);
  check('只读 PM 面仍可选择且内核不可写',readonlySelection.text===TARGETS.paragraph.expected,readonlySelection);
  await paletteRun(cdp,'全局只读锁定');await waitFor(cdp,`window.__zieditTest?.getMarkdownSurface?.()?.kernel?.editable===true`);

  // 失焦复焦：PM model selection 不随焦点丢失；异步 Worker 着色到达后端点不漂。
  await selectTarget(cdp,TARGETS.paragraph,true);const beforeBlur=await observe(cdp);
  const sidebar=await cdp.evaluate(`(()=>{const r=document.querySelector('.sidebar').getBoundingClientRect();return{x:r.left+r.width/2,y:r.top+40}})()`);await clickXY(cdp,sidebar.x,sidebar.y);await settle(cdp);
  const blurred=await observe(cdp);check('失焦保留 PM selection',blurred.model?.from===beforeBlur.model?.from&&blurred.model?.to===beforeBlur.model?.to,{before:beforeBlur.model,after:blurred.model});
  // 失焦后重新拖出正文选区，再追加唯一新代码块。仅延迟探针的真实 Worker 请求，保证能取得未交付快照。
  // 拖之前先把光标点到别处（文末那段）：页面有焦点、同一段文字还选着的时候，在同一点按下并拖动是「拖动已选中的文字」，
  // 不会拖出新选区；本机 32Hz 下每步交互都慢，这一下落在 ProseMirror 500ms 双击窗口之外才暴露出来
  //（60Hz 下是撞进双击路径、由「双击选词 + 拖动」出的选区，属偶然通过）。
  const parked = await cdp.evaluate(`(() => { const p = [...document.querySelectorAll('.md-prose p')].find(e => e.textContent.startsWith('Tail paragraph')); if (!p) return null; const r = p.getBoundingClientRect(); return { x: r.left + 40, y: r.top + r.height / 2 }; })()`);
  if (!parked) throw new Error('selection fixture lost its tail paragraph');
  await clickXY(cdp, parked.x, parked.y); await settle(cdp);
  await selectTarget(cdp,TARGETS.paragraph,true);
  const asyncStarted = Date.now();
  await cdp.evaluate(`(()=>{const v=window.__zieditTest.getMarkdownSurface().kernel.view;
    window.__highlightDelivery={mutations:0,ready:false,requested:false};const observer=new MutationObserver(()=>window.__highlightDelivery.mutations++);
    observer.observe(v.dom,{childList:true,subtree:true});window.__highlightObserver=observer;
    window.__asyncWorkerPost=Worker.prototype.postMessage;
    Worker.prototype.postMessage=function(message,...args){if(String(message?.source??'').includes('asyncSelectionProbe')){
      window.__highlightDelivery.requested=true;return setTimeout(()=>window.__asyncWorkerPost.call(this,message,...args),400);
    }return window.__asyncWorkerPost.call(this,message,...args)};
    const code=v.state.schema.nodes.code_block.create({lang:'javascript'},v.state.schema.text('const asyncSelectionProbe = "unique delivery";'));
    const before=v.state.selection,tr=v.state.tr.insert(v.state.doc.content.size,code);
    v.dispatch(tr.setSelection(before.constructor.create(tr.doc,before.anchor,before.head)));
    window.__asyncCodeBlock=[...v.dom.querySelectorAll('.md-code-node')].find(e=>e.textContent.includes('asyncSelectionProbe'));return{requested:true}})()`);
  await waitFor(cdp,`!!window.__asyncCodeBlock?.querySelector('.md-code-static')`);
  const pendingBeforeDelivery=await cdp.evaluate(`({unhighlighted:!window.__asyncCodeBlock?.querySelector('.md-code-static code span'),mutations:window.__highlightDelivery.mutations})`);
  const immediate=await observe(cdp);
  await waitFor(cdp,`!!window.__asyncCodeBlock?.querySelector('.md-code-static code span')`,30000);
  await cdp.evaluate(`window.__highlightDelivery.ready=true`);
  const arrived=await observe(cdp);
  const delivery=await cdp.evaluate(`(()=>{const d=window.__highlightDelivery;window.__highlightObserver.disconnect();window.__highlightObserver=null;Worker.prototype.postMessage=window.__asyncWorkerPost;window.__asyncWorkerPost=null;return{...d,spans:window.__asyncCodeBlock.querySelectorAll('.md-code-static code span').length}})()`);
  check('异步高亮实际交付且 DOM/PM 选区端点不漂移',delivery.requested&&delivery.ready&&delivery.spans>0&&delivery.mutations>0&&pendingBeforeDelivery.unhighlighted
    &&immediate.text===TARGETS.paragraph.expected&&immediate.text===arrived.text&&immediate.doc===arrived.doc
    &&immediate.anchor===arrived.anchor&&immediate.focus===arrived.focus
    &&immediate.model?.from===arrived.model?.from&&immediate.model?.to===arrived.model?.to
    &&immediate.model?.anchor===arrived.model?.anchor&&immediate.model?.head===arrived.model?.head,
    {elapsedMs:Date.now()-asyncStarted,pendingBeforeDelivery,delivery,immediate,arrived,selectionTrace});
  await cdp.evaluate(`(()=>{const v=window.__zieditTest.getMarkdownSurface().kernel.view;const before=v.state.selection;let tr=v.state.tr;
    v.state.doc.descendants((node,pos)=>{if(node.type.name==='code_block'&&node.textContent.includes('asyncSelectionProbe'))tr=tr.delete(pos,pos+node.nodeSize);return true});
    v.dispatch(tr.setSelection(before.constructor.create(tr.doc,before.anchor,before.head)));window.__asyncCodeBlock=null;return 1})()`);
  await waitFor(cdp,`window.__zieditTest.getMarkdownSurface().kernel.getMarkdown()===${JSON.stringify(source)}`);
  report.errors=await cdp.evaluate('window.__gate.errors');check('无原生脚本错误',report.errors.length===0,report.errors);
}catch(error){report.fatal=String(error?.stack??error);console.error(report.fatal)}finally{save();try{cdp?.close()}catch{}if(child)await killChild(child); try{fs.rmSync(scratch,{recursive:true,force:true})}catch{}report.verdict=!report.fatal&&report.checks.length>0&&report.checks.every(c=>c.pass);save();console.log(`verdict: ${report.verdict?'PASS':'FAIL'} → ${output}`);process.exit(report.verdict?0:1)}
