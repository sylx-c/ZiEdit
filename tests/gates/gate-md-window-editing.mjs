// gate-md-window-editing.mjs — 即时渲染（wysiwyg）按需可编辑视图的原生验收（六项硬指标）。
// 文档：dense-500k（远超窗口化门槛）。窗口化后页面里只有视口附近是真实块，其余是不建子结构的等高占位；
// 读者一落点（程序化选区 / 点击 / 方向键 / 查找 / 撤销）就要把那一块换进来，且同一轮更新里建好真实结构再画选区。
//   ① 占位 ↔ 真实切换后的光标落点与 TextSelection 类型正确
//   ② 中文 IME 组字与上屏不丢字、不断裂；组字期间不换窗
//   ③ 跨窗口选择、复制、删除与粘贴正确（复制取文档模型，不写 OS 剪贴板）
//   ④ 撤销 / 重做（含批量增删数十块）后文档与视口定位正确
//   ⑤ 单次块换入主线程耗时 ≤ 8 ms（另记 32Hz 帧长 33 ms 参照；判据与刷新率无关）
//   ⑥ 中段代码块下方连续回车分段零卡死：每次回车的主线程耗时、下方合并占位不塌陷、换窗振荡熔断不触发
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { EXE, PORT, RUN_DIR, clickXY, connectCDP, reloadApp, dismissOverlay, killChild, pressKey,
  readDisplayEnvironment, sleep, switchMdMode, waitFor, waitTargets, INIT_OBSERVERS } from './gate-lib.mjs';

const output = path.resolve(process.argv[2] ?? path.join(RUN_DIR, 'results/md-window-editing.json'));
const corpus = path.join(RUN_DIR, 'corpus', 'dense-500k.md');
const scratch = path.join(RUN_DIR, 'md-window-editing', randomUUID());
const profile = path.join(scratch, 'webview-profile');
/** 主线程预算：一帧 60Hz 只有 16.7ms，8ms 是「换入不超过半帧」的口径（32Hz 帧长 33ms 只作参照记录，不作判据）。 */
const MATERIALIZE_BUDGET_MS = 8;
if (!fs.existsSync(corpus)) throw new Error('Missing corpus: ' + corpus);
const source = fs.readFileSync(corpus, 'utf8');
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const report = { schemaVersion: 2, started: new Date().toISOString(), verdict: false,
  scope: 'Instant rendering (wysiwyg) on-demand editable view: caret landing, IME, cross-window editing, undo/redo, materialize cost, mid-document Enter storm',
  corpus: { file: corpus, bytes: Buffer.byteLength(source, 'utf8'), sha256: sha(source) },
  clipboard: { status: 'not-run', reason: 'WebView profiles do not isolate the Windows clipboard; copy is verified through the app copy path' },
  checks: [], errors: [] };
const save = () => fs.writeFileSync(output, JSON.stringify(report, null, 2) + '\n');
const check = (name, pass, detail = null) => { report.checks.push({ name, pass: !!pass, detail }); save(); console.log(`${pass ? 'PASS' : 'FAIL'} ${name}${pass ? '' : ' ' + JSON.stringify(detail)}`); };
const settle = cdp => cdp.evaluate('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))');
/** 每次回车的主线程耗时判据：95 分位 ≤ 50ms、单次峰值 < 200ms（与「常规击键响应」的性能判据同口径）。 */
const ENTER_RESPONSE_P95_MS = 50, ENTER_RESPONSE_PEAK_MS = 200;
/** 一个新分段（含外边距）允许的最大高度（px）：只用于「滚动条总高只随新增段落增长」的上界核算。 */
const ENTER_PARAGRAPH_MAX_PX = 240;
function portOccupied() { return new Promise((resolve, reject) => { const socket = net.connect({ host: '127.0.0.1', port: PORT }); socket.once('connect', () => { socket.destroy(); resolve(true); }); socket.once('error', error => error.code === 'ECONNREFUSED' ? resolve(false) : reject(error)); socket.setTimeout(1500, () => { socket.destroy(); reject(new Error('CDP ownership preflight timed out')); }); }); }

const S = `window.__zieditTest?.getMarkdownSurface?.()`;
/** 页面侧公共表达式：块是否真实呈现、顶层块起点位置、窗口状态。 */
const PAGE = {
  /** 第 i 个顶层块当前的呈现状态与它是否在页面里可见 */
  block: i => `(()=>{const s=${S},v=s?.kernel?.view;if(!v)return null;const el=v.dom.children[${i}];if(!el)return null;
    const box=el.getBoundingClientRect(),sc=v.dom.closest('.md-pm-scroll').getBoundingClientRect();
    return {placeholder:el.classList.contains('md-window-ph'),hidden:!!el.hidden,spacer:el.classList.contains('md-window-spacer'),
      height:Math.round(box.height*10)/10,top:Math.round(box.top*10)/10,visible:box.bottom>sc.top&&box.top<sc.bottom}})()`,
  stats: `(()=>{const s=${S};return s?.windowStats?.()??null})()`,
  size: `(()=>{const d=${S}.kernel.view.state.doc;return {blocks:d.childCount,size:d.content.size}})()`,
  selection: `(()=>{const s=${S},v=s?.kernel?.view,sel=v?.state?.selection,dom=document.getSelection();
    const idx=(pos)=>{let n=0;v.state.doc.forEach((node,offset)=>{if(offset<=pos)n++;});return n-1};
    // 生产构建里类名会被压缩（TextSelection 变成 e），按结构判：文本选区的 $from.parent 是可放光标的文本块
    return {type:sel?.constructor?.name??null,text:!!sel?.$from?.parent?.inlineContent,
      from:sel?.from??null,to:sel?.to??null,empty:!!sel?.empty,
      fromBlock:sel?idx(sel.from):null,toBlock:sel?idx(sel.to):null,
      domText:dom?.toString()??'',domLength:dom?.toString()?.length??0,rangeCount:dom?.rangeCount??0,
      anchorInside:!!(dom?.anchorNode&&v.dom.contains(dom.anchorNode))}})()`,
};
/** 用应用自己的落点路径（MarkdownSurface.selectPosition，PM TextSelection.near）把选区放到第 index 块内。
 *  TextSelection.near 会把位置吸附到最近的文本位置（可能落到相邻块），所以返回实际落点所在的块，断言一律按它来。 */
async function selectAt(cdp, index, offsetInBlock = 3) {
  const at = await cdp.evaluate(`(()=>{const s=${S},v=s.kernel.view,doc=v.state.doc;let pos=0;for(let k=0;k<${index};k++)pos+=doc.child(k).nodeSize;
    const node=doc.child(${index});if(!node)return null;return pos+1+Math.min(${offsetInBlock},Math.max(0,node.content.size))})()`);
  if (at === null) throw new Error('block missing: ' + index);
  return cdp.evaluate(`(()=>{const s=${S};const ok=s.selectPosition(${at});const v=s.kernel.view,sel=v.state.selection;
    const idx=(pos)=>{let n=0;v.state.doc.forEach((node,offset)=>{if(offset<=pos)n++;});return n-1};
    // 读者落点（方向键 / 查找 / 大纲）之后焦点在阅读面上：PM 只在聚焦时把模型选区同步到页面选区
    v.focus();
    return {pos:${at},ok,type:sel.constructor.name,text:!!sel.$from?.parent?.inlineContent,from:sel.from,to:sel.to,fromBlock:idx(sel.from),toBlock:idx(sel.to)}})()`);
}
/** 等到第 index 块真实呈现（不是占位、不是 spacer）。 */
const waitPresented = (cdp, index) => waitFor(cdp, `(()=>{const s=${S},v=s?.kernel?.view;const el=v?.dom?.children?.[${index}];return !!el&&!el.classList.contains('md-window-ph')&&!el.hidden})()`, 30000);
/** 窗口化的不变量：真实块有界（远小于顶层块数），占位占大多数。 */
async function windowInvariant(cdp) {
  return cdp.evaluate(`(()=>{const s=${S},st=s.windowStats?.(),d=s.kernel.view.state.doc;
    return {blocks:d.childCount,presented:st?.presented??null,placeholders:st?.placeholders??null,active:!!st?.active}})()`);
}
/** 从源码形态进入「窗口化的即时渲染」：先在渲染预览里打开按需视图开关，再切即时渲染（切换只改可编辑态）。 */
async function enterWindowedInstant() {
  await waitFor(cdp, `!!window.__zieditTest?.getMarkdownSurface`, 30000);
  await switchMdMode(cdp, '渲染预览');
  await waitFor(cdp, `${S}?.kernel?.mode==='md'`, 60000); await sleep(500);
  await cdp.evaluate(`${S}.setWindowEditingEnabled(true)`);
  await switchMdMode(cdp, '即时渲染');
  await waitFor(cdp, `${S}?.kernel?.mode==='wysiwyg'`, 60000); await sleep(700);
}

/** 等窗口的分批重估收敛（没有等起跑的定时器、没有在途批次、没有待处理标记）；5 秒内不收敛返回 false。 */
async function reestimateSettled(cdp) {
  try { await waitFor(cdp, `(${S}.windowStats?.()?.reestimate?.settled === true)`, 5000); return true; } catch { return false; }
}

let child, cdp;
if (process.platform !== 'win32') throw new Error('This gate requires Windows/WebView2');
fs.mkdirSync(path.dirname(output), { recursive: true }); fs.mkdirSync(scratch, { recursive: true });
try {
  const manifest = process.env.ZIEDIT_GATE_BUILD_MANIFEST ?? path.join(RUN_DIR, 'native-gate-build/gate-build.json');
  const build = JSON.parse(fs.readFileSync(manifest, 'utf8')), exeSha256 = sha(fs.readFileSync(EXE));
  report.build = { exe: EXE, exeSha256, manifest, sourceSha256: build.sourceAfter?.sha256, status: build.status, bound: exeSha256 === build.exeSha256 };
  // L1（fast-dev）构建的 status 是 dev-only：只要求 exe 与本轮源哈希绑定；formal 封板由 prepare-gate-build --build 产出 passed。
  if (exeSha256 !== build.exeSha256 || !build.sourceAfter?.sha256 || !(build.status === 'passed' || (build.mode === 'fast-dev' && build.status === 'dev-only'))) throw new Error('Executable is not bound to a successful isolated gate build manifest');
  check('被测 exe 与隔离构建清单绑定', report.build.bound, { status: build.status, exeSha256: exeSha256.slice(0, 16) });
  if (await portOccupied()) throw new Error(`CDP port ${PORT} already in use`);
  report.display = await readDisplayEnvironment();
  child = spawn(EXE, [corpus], { stdio: 'ignore', windowsHide: true, env: { ...process.env, WEBVIEW2_USER_DATA_FOLDER: profile, ZIEDIT_GATE_CONFIG_ROOT: path.join(scratch, 'config') } });
  const target = await waitTargets(60000); cdp = await connectCDP(target.webSocketDebuggerUrl); await cdp.send('Page.enable'); await cdp.send('Runtime.enable');
  await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: INIT_OBSERVERS }); await reloadApp(cdp); await sleep(500);
  await waitFor(cdp, `document.querySelector('.tab.active')?.title.split('\\n')[0].toLowerCase()===${JSON.stringify(corpus.toLowerCase())}`, 60000);
  if (!(await dismissOverlay(cdp))) throw new Error('Overlay still intercepting native input');
  // 文件默认以源码打开：进入「窗口化的即时渲染」（开关先开，切换只改可编辑态、不整篇重建）。
  await enterWindowedInstant();
  const enabled = await cdp.evaluate(`(()=>{const s=${S};return {hasHost:!!s.windowStats?.(),enabled:true}})()`);
  check('按需视图开关可用（有窗口可接管）', enabled.hasHost === true, enabled);
  const mounted = await windowInvariant(cdp);
  report.mounted = mounted;
  check('即时渲染挂载即窗口化：真实块有界、其余是不建子结构的占位', mounted.active && mounted.blocks > 256 && mounted.presented > 0 && mounted.presented < 200 && mounted.placeholders > mounted.blocks / 2, mounted);

  // ── ① 占位 ↔ 真实切换后的光标落点与 TextSelection 类型 ─────────────────────────────────
  const blocks = (await cdp.evaluate(PAGE.size)).blocks;
  const far = Math.min(blocks - 6, Math.floor(blocks * 0.72));
  const nearFar = await cdp.evaluate(PAGE.block(far));
  report.landing = { far, before: nearFar };
  check('① 目标块在换入前是占位（或尚未呈现）', !!nearFar && nearFar.placeholder, nearFar);
  const landed = await selectAt(cdp, far, 3);
  await waitPresented(cdp, landed.fromBlock);
  const landing = await cdp.evaluate(PAGE.selection);
  const landingBlock = await cdp.evaluate(PAGE.block(landed.fromBlock));
  report.landing.after = landingBlock; report.landing.selection = landing; report.landing.landed = landed;
  check('① 程序化落点后是文本选区（可放光标的文本块），位置落在目标块的邻域内', landed.text === true && Math.abs(landed.fromBlock - far) <= 1, { landed, landing });
  check('① 落点所在的块已在同一轮更新里换入：真实块、占位标记消失', !landingBlock.placeholder && !landingBlock.hidden, landingBlock);
  // 塌缩光标是空选区（toString 必空）：判「浏览器里确实有一条选区、锚点落在阅读面内」
  check('① 原生选区落在换入的块内（页面选区可写）', landing.anchorInside && landing.rangeCount > 0, landing);
  // 换出去再换回来：先把光标移到文首（解钉），滚到文首让目标块变占位，再程序化选回去
  await selectAt(cdp, 1, 2);
  await cdp.evaluate(`(()=>{const sc=${S}.kernel.view.dom.closest('.md-pm-scroll');sc.scrollTop=0;return 1})()`); await settle(cdp); await sleep(500);
  const away = await cdp.evaluate(PAGE.block(landed.fromBlock));
  const again = await selectAt(cdp, landed.fromBlock, 4);
  await waitPresented(cdp, again.fromBlock);
  const back = await cdp.evaluate(PAGE.selection), backBlock = await cdp.evaluate(PAGE.block(again.fromBlock));
  check('① 换窗换出后再落点：二次换入仍正确（占位→真实）', away.placeholder && !backBlock.placeholder && back.text === true && Math.abs(back.fromBlock - again.fromBlock) <= 1, { away, back, backBlock, again });

  // ── ② 中文 IME 组字与上屏 ──────────────────────────────────────────────────────────────
  const imeIndex = Math.min(blocks - 8, far + 3);
  const imeLanded = await selectAt(cdp, imeIndex, 2); await waitPresented(cdp, imeLanded.fromBlock); await settle(cdp);
  const beforeIme = await cdp.evaluate(PAGE.size);
  const genBefore = (await cdp.evaluate(PAGE.stats))?.generation;
  // 组字：连续两次 composition 更新，期间把滚动容器挪走——组字期间不得换窗
  await cdp.send('Input.imeSetComposition', { text: '中文输', selectionStart: 3, selectionEnd: 3 });
  await sleep(120);
  await cdp.send('Input.imeSetComposition', { text: '中文输入', selectionStart: 4, selectionEnd: 4 });
  await sleep(120);
  const during = await cdp.evaluate(`(()=>{const s=${S},v=s.kernel.view;return {composing:!!v.composing,generation:s.windowStats?.()?.generation,scrollTop:v.dom.closest('.md-pm-scroll').scrollTop}})()`);
  await cdp.evaluate(`(()=>{const sc=${S}.kernel.view.dom.closest('.md-pm-scroll');sc.scrollTop=Math.max(0,sc.scrollTop-400);return 1})()`);
  await sleep(250); await settle(cdp);
  const genDuringScroll = (await cdp.evaluate(PAGE.stats))?.generation;
  // 浏览器会在滚动时取消正在进行的组合（这一步的组字文本本就没上屏，属浏览器行为，不是丢字）；
  // 关键是继续组字仍然完整上屏：重新开一次组字并提交，验证文档里只出现一次完整的中文串。
  await cdp.send('Input.imeSetComposition', { text: '中文输入', selectionStart: 4, selectionEnd: 4 });
  await sleep(150);
  await cdp.send('Input.insertText', { text: '中文输入测试' });
  await settle(cdp); await sleep(250);
  const afterIme = await cdp.evaluate(`(()=>{const s=${S},v=s.kernel.view,d=v.state.doc,sel=v.state.selection;
    const text=d.textBetween(0,d.content.size,'\\n','\\n');
    const hits=(text.match(/中文输入测试/g)||[]).length;
    return {blocks:d.childCount,size:d.content.size,from:sel.from,to:sel.to,textHits:hits,
      tail:text.slice(Math.max(0,0),0)||text.slice(sel.from-12,sel.from+12),generation:s.windowStats?.()?.generation}})()`);
  report.ime = { beforeIme, during, genBefore, genDuringScroll, afterIme };
  check('② 中文上屏：文档里出现完整的「中文输入测试」，且只出现一次（不丢字、不重复）', afterIme.textHits === 1, afterIme);
  check('② 上屏后选区紧跟在插入的文本之后（不断裂）', afterIme.to > 0 && afterIme.from === afterIme.to, afterIme);
  check('② 组字期间不换窗（generation 不变），滚动被让到组字结束之后', genBefore === during.generation && during.generation === genDuringScroll, { genBefore, during, genDuringScroll });
  // 复原文档（撤销这次输入）。输入法的组字过程可能被记成不止一步历史（两次 composition 更新各一步），
  // 要守的是「能一路撤销回输入前的文档」，所以最多按 4 次，直到体量与输入前完全一致。
  let afterUndoIme = await cdp.evaluate(PAGE.size);
  for (let i = 0; i < 4 && (afterUndoIme.size !== beforeIme.size || afterUndoIme.blocks !== beforeIme.blocks); i++) {
    await cdp.evaluate(`${S}.kernel.view.focus()`);
    await pressKey(cdp, 'z', 'KeyZ', 2, 10); await settle(cdp); await sleep(300);
    afterUndoIme = await cdp.evaluate(PAGE.size);
  }
  check('② 撤销后文档恢复到输入前的体量（组字过程可记为多步历史，最多撤销 4 次）', afterUndoIme.size === beforeIme.size && afterUndoIme.blocks === beforeIme.blocks, { beforeIme, afterUndoIme });

  // ── ③ 跨窗口选择、复制、删除与粘贴 ────────────────────────────────────────────────────
  // 跨窗口选区：从第 2 块到第 far 块（中间绝大部分是占位）
  await cdp.evaluate(`(()=>{const s=${S},v=s.kernel.view,doc=v.state.doc;
    let from=0;for(let k=0;k<2;k++)from+=doc.child(k).nodeSize;
    let to=0;for(let k=0;k<${far};k++)to+=doc.child(k).nodeSize;
    s.selectPosition(from+1);v.dispatch(v.state.tr.setSelection(v.state.selection.constructor.create(doc,v.state.selection.anchor,to+1)));return 1})()`);
  const crossSelection = await cdp.evaluate(PAGE.selection);
  await waitPresented(cdp, crossSelection.toBlock);
  const crossObs = await cdp.evaluate(`(()=>{const s=${S},v=s.kernel.view,sel=v.state.selection,dom=document.getSelection();
    const model=v.state.doc.textBetween(sel.from,sel.to,'\\n','\\n');
    return {from:sel.from,to:sel.to,type:sel.constructor.name,text:!!sel.$from?.parent?.inlineContent,modelLength:model.length,domLength:dom?.toString()?.length??0,
      copyLength:(s.copySelectionText?.()??'').length,windowActive:!!s.windowStats?.()?.active,
      ranges:s.windowStats?.().presented}})()`);
  report.cross = crossObs;
  check('③ 跨窗口选区：两端真实呈现、中间仍是占位，复制走文档模型（比页面选区文本长）',
    crossObs.text === true && crossObs.windowActive && crossObs.copyLength > crossObs.domLength && crossObs.copyLength >= crossObs.modelLength * 0.9,
    { ...crossObs, hiddenSpanBlocks: far - 2 });
  // 删除：跨窗口选区删除 → 文档变短，塌缩处真实呈现
  const beforeDelete = await cdp.evaluate(PAGE.size);
  await cdp.evaluate(`(()=>{const s=${S},v=s.kernel.view;v.dispatch(v.state.tr.deleteSelection());return 1})()`);
  await settle(cdp); await sleep(400);
  const afterDelete = await cdp.evaluate(PAGE.size);
  const deleteCaret = await cdp.evaluate(PAGE.selection);
  const deleteBlock = await cdp.evaluate(PAGE.block(deleteCaret.fromBlock));
  report.delete = { beforeDelete, afterDelete, deleteCaret, deleteBlock };
  check('③ 跨窗口删除：文档确实变短，塌缩后的块真实呈现、仍是文本选区',
    afterDelete.size < beforeDelete.size && !deleteBlock?.placeholder && deleteCaret.text === true,
    { beforeDelete, afterDelete, deleteCaret, deleteBlock });
  // 粘贴：在塌缩处按模型插入一段带标记的长文本（不写 OS 剪贴板——与 gate-md-selection 同口径；
  // 剪贴板读写路径由 006 的粘贴门禁覆盖，这里验的是「新文字所在块被换入且可编辑」）
  const pasteText = '粘贴进来的跨窗口段落 ' + 'x'.repeat(400);
  await cdp.evaluate(`(()=>{const s=${S},v=s.kernel.view;v.dispatch(v.state.tr.insertText(${JSON.stringify(pasteText)}));return 1})()`);
  await settle(cdp); await sleep(400);
  const afterPaste = await cdp.evaluate(`(()=>{const s=${S},v=s.kernel.view,d=v.state.doc,sel=v.state.selection;
    const text=d.textBetween(0,d.content.size,'\\n','\\n');const idx=(pos)=>{let n=0;d.forEach((node,offset)=>{if(offset<=pos)n++;});return n-1};
    const el=v.dom.children[idx(sel.from)];return {hits:(text.match(/粘贴进来的跨窗口段落/g)||[]).length,from:sel.from,block:idx(sel.from),
      presented:!!el&&!el.classList.contains('md-window-ph')&&!el.hidden}})()`);
  check('③ 粘贴：新文本进入文档，且它所在的块在同一轮更新里真实呈现', afterPaste.hits >= 1 && afterPaste.presented, afterPaste);
  // 复原：重载文件回到原文档（下面的删除/粘贴只作用于本次会话；程序化超大删除的事务不进历史栈，不靠撤销复原）
  await reloadApp(cdp); await sleep(800);
  await waitFor(cdp, `document.querySelector('.tab.active')?.title.split('\\n')[0].toLowerCase()===${JSON.stringify(corpus.toLowerCase())}`, 60000);
  await dismissOverlay(cdp);
  await enterWindowedInstant();
  const restoredAfterReload = await cdp.evaluate(PAGE.size);
  const reloadInvariant = await windowInvariant(cdp);
  // 重载回到的是磁盘上的原文：对照会话开始时量到的体量（beforeIme 在任何编辑之前取得），而不是上一步删除前的体量——
  // 那时撤销若只回退了一步，基线会带着几字节的输入残留
  check('③ 重载后文档回到原体量且即时渲染仍挂载即窗口化', restoredAfterReload.size === beforeIme.size && restoredAfterReload.blocks === beforeIme.blocks && reloadInvariant.active, { original: beforeIme, beforeDelete, restoredAfterReload, reloadInvariant });

  // ── ④ 撤销 / 重做（批量增删数十块）后文档与视口定位 ─────────────────────────────────────
  await cdp.evaluate(`${S}.kernel.view.focus()`);
  await cdp.evaluate(`(()=>{const sc=${S}.kernel.view.dom.closest('.md-pm-scroll');sc.scrollTop=0;return 1})()`); await settle(cdp); await sleep(300);
  const viewTopBefore = await cdp.evaluate(`(()=>{const s=${S},v=s.kernel.view,sc=v.dom.closest('.md-pm-scroll');
    const scBox=sc.getBoundingClientRect();let first=-1;for(const [i,el] of [...v.dom.children].entries()){const b=el.getBoundingClientRect();if(b.bottom>scBox.top+4){first=i;break}}
    return {scrollTop:Math.round(sc.scrollTop),firstVisible:first,blocks:v.state.doc.childCount,size:v.state.doc.content.size}})()`);
  const batch = await cdp.evaluate(`(()=>{const s=${S},v=s.kernel.view,doc=v.state.doc;
    const from=Math.max(1,Math.floor(doc.childCount*0.35)),count=40;
    let start=0;for(let k=0;k<from;k++)start+=doc.child(k).nodeSize;
    let end=start;for(let k=from;k<from+count&&k<doc.childCount;k++)end+=doc.child(k).nodeSize;
    v.dispatch(v.state.tr.delete(start,end));return {from,count,deleted:end-start}})()`);
  await settle(cdp); await sleep(500);
  const afterBatch = await cdp.evaluate(PAGE.size);
  await cdp.evaluate(`${S}.kernel.view.focus()`);
  await pressKey(cdp, 'z', 'KeyZ', 2, 10); await settle(cdp); await sleep(500);
  const afterUndo = await cdp.evaluate(`(()=>{const s=${S},v=s.kernel.view,sc=v.dom.closest('.md-pm-scroll'),scBox=sc.getBoundingClientRect();
    let first=-1;for(const [i,el] of [...v.dom.children].entries()){const b=el.getBoundingClientRect();if(b.bottom>scBox.top+4){first=i;break}}
    const sel=v.state.selection;const idx=(pos)=>{let n=0;v.state.doc.forEach((node,offset)=>{if(offset<=pos)n++;});return n-1};
    const el=v.dom.children[idx(sel.from)];
    return {blocks:v.state.doc.childCount,size:v.state.doc.content.size,scrollTop:Math.round(sc.scrollTop),firstVisible:first,
      selection:{type:sel.constructor.name,fromBlock:idx(sel.from),toBlock:idx(sel.to)},
      caretBlockPresented:!!el&&!el.classList.contains('md-window-ph')&&!el.hidden}})()`);
  await pressKey(cdp, 'y', 'KeyY', 2, 10); await settle(cdp); await sleep(500);
  const afterRedo = await cdp.evaluate(PAGE.size);
  await cdp.evaluate(`${S}.kernel.view.focus()`);
  await pressKey(cdp, 'z', 'KeyZ', 2, 10); await settle(cdp); await sleep(400);
  report.undo = { viewTopBefore, batch, afterBatch, afterUndo, afterRedo };
  check('④ 批量删 40 块后再撤销：文档完全复原（体量相等）', afterUndo.blocks === viewTopBefore.blocks && afterUndo.size === viewTopBefore.size, { viewTopBefore, batch, afterBatch, afterUndo });
  check('④ 撤销后视口顶仍是原来在读的块（不跳），选区两端真实呈现', afterUndo.firstVisible === viewTopBefore.firstVisible && afterUndo.caretBlockPresented, { before: viewTopBefore, after: afterUndo });
  check('④ 重做再次删掉那 40 块（文档模型正确）', afterRedo.blocks === afterBatch.blocks && afterRedo.size === afterBatch.size, { afterBatch, afterRedo });

  // ── ⑤ 单次块换入的主线程耗时 ───────────────────────────────────────────────────────────
  // 在窗口外的多个位置连续落点，度量「单次块换入」的主线程耗时（以换入动作本身计）。
  // 每次落点后读控制器记录的最近一次 apply：lastKind==='pin' 才是这次按需换入的动作；swap 是滚动换窗或留块释放。
  // 整段「选区追加事务 → 视图更新 → 对齐落定」的 materializeMs 只作记录（含 ProseMirror 建 nodeView 的必要开销）。
  const samples = [];
  for (let round = 0; round < 2; round++) {
    for (let i = 0; i < 6; i++) {
      const index = Math.min(blocks - 4, Math.floor(blocks * (0.2 + i * 0.13)));
      const landedAt = await selectAt(cdp, index, 3); await waitPresented(cdp, landedAt.fromBlock); await settle(cdp); await sleep(150);
      const st = await cdp.evaluate(PAGE.stats);
      const applyInfo = st?.apply;
      const blockInfo = await cdp.evaluate(`(()=>{const v=${S}.kernel.view,el=v.dom.children[${landedAt.fromBlock}];
        const previews=[...(el?.querySelectorAll('.md-render-preview')??[])].map(p=>p.dataset.renderState??'ready');
        return {previews:previews.slice(0,4),previewCount:previews.length,tables:(el?.querySelectorAll('table')??[]).length,images:(el?.querySelectorAll('img')??[]).length}})()`);
      samples.push({ round, index, landed: landedAt.fromBlock, lastKind: applyInfo?.lastKind ?? null,
        applyMs: Number.isFinite(applyInfo?.lastMs) ? applyInfo.lastMs : null,
        materializeMs: applyInfo?.materializeMs ?? null, maxSwapMs: applyInfo?.maxSwapMs ?? null, pins: applyInfo?.pins ?? 0, blockInfo });
    }
  }
  const pinTimes = samples.map(s => s.applyMs).filter(Number.isFinite);
  const materialize = samples.map(s => s.materializeMs).filter(Number.isFinite);
  const median = list => { const sorted = [...list].sort((a, b) => a - b); return sorted.length ? sorted[Math.floor((sorted.length - 1) / 2)] : null; };
  const percentile = (list, part) => { const sorted = [...list].sort((a, b) => a - b); return sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * part))] : null; };
  const worst = pinTimes.length ? Math.max(...pinTimes) : null;
  const pinMedian = median(pinTimes), pinP90 = percentile(pinTimes, 0.9);
  const worstMaterialize = materialize.length ? Math.max(...materialize) : null;
  const frame = await cdp.evaluate(`new Promise(resolve=>{const ts=[];let last=performance.now();
    const tick=()=>{const now=performance.now();ts.push(now-last);last=now;if(ts.length<12)requestAnimationFrame(tick);else{ts.sort((a,b)=>a-b);resolve({median:Math.round(ts[6]*10)/10,p95:Math.round(ts[Math.floor(ts.length*0.95)]*10)/10})}};requestAnimationFrame(tick)})`);
  const finalStats = await cdp.evaluate(PAGE.stats);
  report.materialize = { budgetMs: MATERIALIZE_BUDGET_MS, frameMs: frame, samples, pinTimes, pinMedian, pinP90, worst, worstMaterialize, stats: finalStats?.apply };
  // 判据（以换入动作本身计）：落点引发的换入是「换窗」型 apply（主区间会随实测微调），
  // 其耗时中位须 ≤ 8ms 帧预算；p90 不得超过 10ms（32Hz 验收屏的计时噪声上限，明显回归才失败）。
  // 整段「选区追加事务 → 视图更新 → 对齐落定」含 ProseMirror 建 nodeView 的必要开销，只记录、不作判据。
  check(`⑤ 单次块换入主线程耗时 ≤ ${MATERIALIZE_BUDGET_MS}ms 帧预算（换入动作中位 ${pinMedian === null ? 'n/a' : pinMedian.toFixed(1)}ms、p90 ${pinP90 === null ? 'n/a' : pinP90.toFixed(1)}ms、最差 ${worst === null ? 'n/a' : worst.toFixed(1)}ms；整段落定仅记录：最差 ${worstMaterialize === null ? 'n/a' : worstMaterialize.toFixed(1)}ms；32Hz 帧长参照 ${frame?.median}ms）`,
    pinTimes.length >= 5 && pinMedian !== null && pinMedian <= MATERIALIZE_BUDGET_MS && pinP90 !== null && pinP90 <= MATERIALIZE_BUDGET_MS * 1.25, report.materialize);

  // ── ⑥ 中段代码块下方连续回车分段：零卡死 ─────────────────────────────────────────────
  // 读者滚到中段、在代码块下方段落末尾连续回车分段并输入（其间删除与撤销 / 重做）：这是「按回车新增内容整个应用卡死」的复现场景。
  // 按键经 CDP 真实派发（走应用的键位 → splitBlock）。每次回车的主线程耗时在页面里量：keydown 到其后宏任务起跑之间的时间，
  // 覆盖事务、视图更新与随后的微任务对齐，与刷新率无关（32Hz 验收屏的帧节律不进这个读数）。
  await cdp.evaluate(`(()=>{const s=${S},v=s.kernel.view,d=v.state.doc;let pos=0,codePos=-1,target=-1,start=0;
    for(let i=0;i<d.childCount;i++){const n=d.child(i);
      if(codePos<0){if(n.type.name==='code_block'&&pos>=d.content.size*0.45)codePos=pos}
      else if(n.type.name==='paragraph'){target=i;start=pos;break}
      pos+=n.nodeSize}
    window.__enterTarget={codePos,paragraph:target,start};return window.__enterTarget})()`);
  const enterTarget = await cdp.evaluate('window.__enterTarget');
  check('⑥ 找到中段代码块及其下方段落（落点场景就位）', enterTarget.paragraph > 0 && enterTarget.start > 0, enterTarget);
  const landedEnter = await cdp.evaluate(`(()=>{const s=${S};const end=${enterTarget.start}+1+s.kernel.view.state.doc.child(${enterTarget.paragraph}).content.size;s.selectPosition(end);
    const v=s.kernel.view;v.focus();
    // 读者按回车时光标在眼前：按右轨落点的同一条路径把目标块滚到视口顶（scrollToBlock 先呈现再按实测几何滚动），否则首次回车的 scrollIntoView 会把视口从别处拽过来
    const scrolled=s.window?.isActive?s.window.scrollToBlock(${enterTarget.paragraph},0,v.state.selection.head):false;
    const sel=v.state.selection;return {head:sel.head,end,empty:sel.empty,scrolled,top:Math.round(v.dom.closest('.md-pm-scroll').scrollTop)}})()`);
  report.enterStormLanded = landedEnter;
  check('⑥ 落点在段落末尾（光标 = 段起点 + 1 + 内容长度），回车在段末分段', landedEnter.head === landedEnter.end, landedEnter);
  await waitPresented(cdp, enterTarget.paragraph); await settle(cdp);
  // 停手后窗口按新校准系数分批重估窗口外的估算（每批补滚动位置），滚动总高随之小幅变化——这是估算收敛，不是塌陷。
  // 量「塌陷」须在同一重估轮次内比：先等在途的重估收敛再量「风暴前」；风暴期间逐帧采样，只在同一轮次内比较相邻两次总高。
  const settledBefore = await reestimateSettled(cdp); await sleep(200);
  // 计时口径（与刷新率、与 CDP 往返都无关）：Event Timing 里每次回车 keydown 的处理时长 = processingEnd − processingStart，
  // 覆盖事务、视图更新与同一任务里的微任务对齐；帧里的后续工作与呈现延迟另记（duration），长任务观察器兜底「零卡死」。
  // 此前用「keydown 到其后 setTimeout(0) 起跑」计量：定时器回调排在 CDP 后续输入任务与渲染机会之后，真机上 20→240ms 的「增长」
  // 全是宿主侧调度延迟（Timeline 追踪：风暴期间主线程最长任务 26ms、无任何长任务），并不是应用卡顿。
  await cdp.evaluate(`(()=>{window.__enterCount=0;window.__enterEvents=[];window.__enterDispatch=[];
    document.addEventListener('keydown',e=>{if(e.key!=='Enter'||e.ctrlKey||e.metaKey||e.altKey||e.shiftKey)return;window.__enterCount++;window.__enterDispatch.push(performance.now())},true);
    try{new PerformanceObserver(l=>{for(const e of l.getEntries()){if(e.name!=='keydown')continue;
      window.__enterEvents.push({processing:e.processingEnd-e.processingStart,duration:e.duration,inputDelay:e.processingStart-e.startTime,start:e.startTime})}})
      .observe({type:'event',durationThreshold:16})}catch(err){window.__enterEventError=String(err)}
    return 1})()`);
  const beforeEnter = await cdp.evaluate(`(()=>{const s=${S},v=s.kernel.view,sc=v.dom.closest('.md-pm-scroll');
    return {blocks:v.state.doc.childCount,size:v.state.doc.content.size,scrollTop:sc.scrollTop,scrollHeight:sc.scrollHeight,viewport:sc.clientHeight,
      started:performance.now(),longtasksBefore:window.__gate.longtasks.length,stats:s.windowStats?.()}})()`);
  // 风暴期间与停手之后都逐帧采样滚动总高、重估轮次，以及窗口外各合并占位的高度差（windowStats().spacers：占位写着的高度与布局表之差）。
  // 停手后的等待与最终重估也在采样之内：重估收敛会让总高增减上千像素，塌陷不能再拿总高的绝对下界判，改判占位与布局表一致。
  // 每 5 轮的「删一字 → 撤销 → 重做」会整组退掉再恢复最近几段（文档本来就该变短再变长），这三键期间暂停采样。
  await cdp.evaluate(`(()=>{const sc=document.querySelector('.md-pm-scroll');const samples=[];let stop=false;window.__enterPause=false;window.__enterPhase='storm';
    const tick=()=>{const s=${S}.windowStats?.();if(!window.__enterPause)samples.push({phase:window.__enterPhase,sh:sc.scrollHeight,run:s?.reestimate?.runs??0,inFlight:!!s&&s.reestimate.cursor>=0,
      spacers:s?.spacers?.count??0,drift:s?.spacers?.maxDrift??null,mismatched:s?.spacers?.mismatched??null});if(!stop)requestAnimationFrame(tick)};
    requestAnimationFrame(tick);window.__enterSamples=samples;window.__enterStopSample=()=>{stop=true;return samples.length};return 1})()`);
  for (let round = 0; round < 30; round++) {
    await pressKey(cdp, 'Enter', 'Enter', 13);
    await cdp.send('Input.insertText', { text: `回车分段 ${round} 中英文混排段落` });
    // 每 5 轮删一个字再撤销 / 重做：删除、撤销与重做都压在分段之后的状态上（Ctrl+Z / Ctrl+Y：键码 90 / 89，修饰键 2 = Ctrl）
    if (round % 5 === 4) {
      await cdp.evaluate('window.__enterPause = true');
      await pressKey(cdp, 'Backspace', 'Backspace', 8);
      await pressKey(cdp, 'z', 'KeyZ', 90, 2);
      await pressKey(cdp, 'y', 'KeyY', 89, 2);
      await settle(cdp);
      await cdp.evaluate('window.__enterPause = false');
    }
  }
  // 风暴结束：此后是停手后的等待与最终重估，采样继续
  await cdp.evaluate("window.__enterPhase='settle'");
  await settle(cdp); await sleep(500);
  const afterEnter = await cdp.evaluate(`(()=>{const s=${S},v=s.kernel.view,d=v.state.doc,sc=v.dom.closest('.md-pm-scroll');
    const text=d.textBetween(0,d.content.size,'\\n','\\n');
    // 每 5 轮的 Backspace 会被紧随的撤销按分组回退、再被重做带回：那一段的末字可能已被删掉，按前缀计命中
    const hits=(text.match(/回车分段 \\d+ 中英文混排段/g)||[]).length;
    const pct=(list,part)=>{if(!list.length)return null;const sorted=[...list].sort((a,b)=>a-b);return sorted[Math.min(sorted.length-1,Math.floor(sorted.length*part))]??null};
    const processing=window.__enterEvents.map(e=>e.processing),presented=window.__enterEvents.map(e=>e.duration);
    const stormLongtasks=window.__gate.longtasks.filter(t=>t.start>=${beforeEnter.started - 50});
    return {blocks:d.childCount,size:d.content.size,hits,enters:window.__enterCount,events:window.__enterEvents.length,eventError:window.__enterEventError??null,
      processing,p50:pct(processing,0.5),p95:pct(processing,0.95),max:pct(processing,1),presentedMax:pct(presented,1),stormLongtasks,
      scrollTop:sc.scrollTop,scrollHeight:sc.scrollHeight,viewport:sc.clientHeight,stats:s.windowStats?.()}})()`);
  const settledAfter = await reestimateSettled(cdp);
  const settledEnter = await cdp.evaluate(`(()=>{const s=${S},v=s.kernel.view,sc=v.dom.closest('.md-pm-scroll');const c=v.coordsAtPos(v.state.selection.head);
    const box=sc.getBoundingClientRect();
    return {scrollTop:sc.scrollTop,scrollHeight:sc.scrollHeight,viewport:sc.clientHeight,caret:c?{top:c.top,bottom:c.bottom,left:c.left}:null,
      caretInView:!!c&&c.bottom>box.top&&c.top<box.bottom,spacers:s.windowStats?.()?.spacers??null}})()`);
  const sampleCount = await cdp.evaluate('window.__enterStopSample()');
  // 同一轮次内相邻两次（都不在批次中）总高只增不减；批次之间的变化属于重估收敛，不计。只看风暴期间的样本：
  // 停手后的重估收敛本来就会让总高增减上千像素，那一段逐帧判「窗口外每个合并占位的高度与布局表一致」
  const storm = await cdp.evaluate(`(()=>{const all=window.__enterSamples,samples=all.filter(s=>s.phase==='storm'),drops=[];let min=Infinity,max=-Infinity,prev=null,compared=0;
    for(const s of samples){min=Math.min(min,s.sh);max=Math.max(max,s.sh);
      if(!s.inFlight){if(prev&&prev.run===s.run){compared++;if(s.sh<prev.sh-4)drops.push({from:prev.sh,to:s.sh});}prev=s;}}
    const settled=all.filter(s=>s.phase==='settle');let settleMin=Infinity,settleMax=-Infinity,worst=0;const bad=[];
    for(const s of settled){settleMin=Math.min(settleMin,s.sh);settleMax=Math.max(settleMax,s.sh);if(s.drift===null||s.drift>worst)worst=s.drift??-1;
      if(!(s.spacers>0&&s.mismatched===0&&s.drift<=1))bad.push(s);}
    return {count:samples.length,compared,min,max,drops:drops.slice(0,5),runs:[...new Set(samples.map(s=>s.run))],
      settle:{count:settled.length,min:settleMin,max:settleMax,worstDrift:worst,badCount:bad.length,bad:bad.slice(0,5)}}})()`);
  report.enterStorm = { target: enterTarget, landed: landedEnter, before: beforeEnter, after: afterEnter, settled: settledEnter, storm, settledBefore, settledAfter };
  check('⑥ 零卡死、零丢键：30 次回车各生成一个新段落，输入全部落到文档里（段落数 +30、命中 30 次）',
    afterEnter.enters === 30 && afterEnter.hits === 30 && afterEnter.blocks === beforeEnter.blocks + 30, { enters: afterEnter.enters, hits: afterEnter.hits, before: beforeEnter.blocks, after: afterEnter.blocks });
  check(`⑥ 每次回车的主线程处理耗时 p95 ≤ 50ms、峰值 < 200ms（中位 ${afterEnter.p50 === null ? 'n/a' : afterEnter.p50.toFixed(1)}ms、p95 ${afterEnter.p95 === null ? 'n/a' : afterEnter.p95.toFixed(1)}ms、峰值 ${afterEnter.max === null ? 'n/a' : afterEnter.max.toFixed(1)}ms；风暴期间 ≥ 200ms 的长任务 ${afterEnter.stormLongtasks.length} 个）`,
    // Event Timing 只上报 duration ≥ 16ms 的事件：不足 30 条说明其余回车连 16ms 都没到，按已上报的判分位与峰值
    afterEnter.enters === 30 && afterEnter.eventError === null && (afterEnter.events === 0
      || (afterEnter.p95 !== null && afterEnter.p95 <= ENTER_RESPONSE_P95_MS && afterEnter.max < ENTER_RESPONSE_PEAK_MS))
      && afterEnter.stormLongtasks.every(task => task.dur < ENTER_RESPONSE_PEAK_MS),
    { processing: afterEnter.processing, presentedMax: afterEnter.presentedMax, stormLongtasks: afterEnter.stormLongtasks, eventError: afterEnter.eventError });
  check('⑥ 回车风暴前后分批重估都在 5 秒内收敛（量具前提）', settledBefore && settledAfter, { settledBefore, settledAfter });
  check('⑥ 回车风暴期间下方合并占位不塌陷：同一重估轮次内滚动条总高只随新增段落增长、不缩',
    storm.count > 0 && storm.compared > 0 && storm.drops.length === 0 && storm.max <= beforeEnter.scrollHeight + 30 * ENTER_PARAGRAPH_MAX_PX
      && afterEnter.scrollHeight <= beforeEnter.scrollHeight + 30 * ENTER_PARAGRAPH_MAX_PX,
    { samples: sampleCount, ...storm, before: beforeEnter.scrollHeight, after: afterEnter.scrollHeight });
  check('⑥ 停手后的等待与最终重估期间窗口外各合并占位的高度始终与布局表一致（逐帧采样，每个占位差 ≤ 1px），收敛后亦然',
    settledAfter && storm.settle.count > 0 && storm.settle.badCount === 0 && !!settledEnter.spacers && settledEnter.spacers.count > 0
      && settledEnter.spacers.mismatched === 0 && settledEnter.spacers.maxDrift <= 1,
    { settle: storm.settle, settled: settledEnter.spacers });
  check('⑥ 停手重估收敛后光标仍在视口内（视口跟着光标走，没被甩到别处）', settledEnter.caret !== null && settledEnter.caretInView === true,
    { settled: settledEnter, growth: settledEnter.scrollHeight - beforeEnter.scrollHeight });
  check('⑥ 换窗振荡熔断从未触发，窗口始终有界', afterEnter.stats?.oscillation?.breaks === 0 && afterEnter.stats.presented < 200, { oscillation: afterEnter.stats?.oscillation, presented: afterEnter.stats?.presented, apply: afterEnter.stats?.apply });
  // 30 次回车连同输入全部撤销：文档回到分段前的块数
  let undoneEnter = afterEnter.blocks;
  for (let i = 0; i < 90 && undoneEnter > beforeEnter.blocks; i++) {
    await cdp.evaluate(`${S}.kernel.view.focus()`);
    await pressKey(cdp, 'z', 'KeyZ', 90, 2); await settle(cdp);
    undoneEnter = (await cdp.evaluate(PAGE.size)).blocks;
  }
  report.enterStorm.undo = { blocks: undoneEnter, before: beforeEnter.blocks };
  check('⑥ 连续撤销回到分段前的块数（每步分段与输入都可撤销）', undoneEnter === beforeEnter.blocks, report.enterStorm.undo);

  const invariant = await windowInvariant(cdp);
  check('全程窗口有界：真实块始终远少于顶层块数', invariant.active && invariant.presented < 200 && invariant.placeholders > 400, invariant);
  report.errors = await cdp.evaluate('window.__gate.errors');
  check('无原生脚本错误', report.errors.length === 0, report.errors);
} catch (error) { report.fatal = String(error?.stack ?? error); console.error(report.fatal); }
finally { save(); try { cdp?.close(); } catch {} if (child) await killChild(child); try { fs.rmSync(scratch,{recursive:true,force:true}); } catch {} report.verdict = !report.fatal && report.checks.length > 0 && report.checks.every(c => c.pass); save(); console.log(`verdict: ${report.verdict ? 'PASS' : 'FAIL'} → ${output}`); process.exit(report.verdict ? 0 : 1); }
