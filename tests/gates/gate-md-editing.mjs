// gate-md-editing.mjs — 统一 PM 内核的表格输入/撤销、图片粘贴仲裁、只读、大纲与巨表布局真机门。
// 旧 CM6 IR 的 contenteditable 单元格孤岛与 Escape 提交已退役：现在输入即时映射到 PM 文档，
// Tab 由 tableEditing 导航，正文与表格共享一条 history；巨表是普通 PM table，不再依赖旧分块表头实现。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, execFileSync } from 'node:child_process';
import { EXE, RUN_DIR, acquireGateLock, waitTargets, connectCDP, reloadApp, waitFor, switchMdMode, dismissOverlay,
  clickXY, pressKey, killChild, sleep, setNativeWindowSize, INIT_OBSERVERS } from './gate-lib.mjs';

if (process.argv[2] === '--reliability') throw new Error('The retired CM6-IR reliability matrix is replaced by this PM native gate and the behavior tests');
const outArg = process.argv[2]?.toLowerCase().endsWith('.md') ? process.argv[3] : process.argv[2];
const output = path.resolve(outArg ?? path.join(RUN_DIR, 'results/md-editing.json'));
const file = path.join(RUN_DIR, 'corpus/native-md-editing.md');
fs.mkdirSync(path.dirname(file), {recursive:true}); fs.mkdirSync(path.dirname(output), {recursive:true});
fs.writeFileSync(file, '# Editable\n\nInline `codeMark` and a [cardLinkText](https://example.com/card) here.\n\n| Name | Value |\n| --- | --- |\n| Cell | Original |\n\n```ts\nconst line = 1;\nconsole.log(line);\n```\n\n'
  + Array.from({length:40},(_,i)=>`Paragraph ${i}: native editing and outline navigation.`).join('\n\n') + '\n\n# Tail\n');
const out = {verdict:false,exe:EXE,sha256:crypto.createHash('sha256').update(fs.readFileSync(EXE)).digest('hex'),checks:[],errors:[]};
const save = () => fs.writeFileSync(output,JSON.stringify(out,null,2));
const check = (name,pass,detail={}) => {out.checks.push({name,pass:pass===null?null:!!pass,...detail});save();console.log(`${pass===null?'NOTE':pass?'PASS':'FAIL'} ${name} ${JSON.stringify(detail).slice(0,300)}`)};
const profile = process.env.ZIEDIT_GATE_PROFILE_ROOT ? path.join(process.env.ZIEDIT_GATE_PROFILE_ROOT,'editing') : path.join(RUN_DIR,'profiles/md-editing-'+crypto.randomUUID());
// 原生实例串行：等锁再拉起；上一个实例刚释放锁时进程可能还在退出，留出退出时间
const releaseLock = await acquireGateLock('gate md editing', { waitMs: 25 * 60 * 1000 });
await sleep(3000);
const child = spawn(EXE,[file],{stdio:'ignore',windowsHide:true,env:{...process.env,WEBVIEW2_USER_DATA_FOLDER:profile,ZIEDIT_GATE_CONFIG_ROOT:(profile) + '-config'}});
let cdp, locked = false;
const surfaceExpr = `window.__zieditTest?.getMarkdownSurface?.()`;
async function at(selector){return cdp.evaluate(`(()=>{const e=${selector};if(!e)return null;e.scrollIntoView({block:'nearest',inline:'nearest'});const r=e.getBoundingClientRect();return{x:r.left+r.width/2,y:r.top+r.height/2}})()`)}
async function click(selector){const r=await at(selector);if(!r)throw new Error('Missing control: '+selector);await clickXY(cdp,r.x,r.y)}
async function readOnly(){
  await pressKey(cdp,'Alt','AltLeft',18,1);await sleep(150);
  await click(`[...document.querySelectorAll('.menu-item,.menu-btn')].find(e=>e.textContent.includes('编辑'))`);await sleep(150);
  await click(`[...document.querySelectorAll('.menu-dropdown .menu-action')].find(e=>e.querySelector('.ma-label')?.textContent.includes('全局只读锁定'))`);
}
try {
  cdp = await connectCDP((await waitTargets(60000)).webSocketDebuggerUrl);
  await cdp.send('Page.enable'); await cdp.send('Runtime.enable');
  await cdp.send('Page.addScriptToEvaluateOnNewDocument',{source:INIT_OBSERVERS});
  await reloadApp(cdp);
  await waitFor(cdp,`!!document.querySelector('.cm-content,.md-pm-surface .md-prose')`,180000);
  await dismissOverlay(cdp); await waitFor(cdp,`!!window.__zieditTest?.getMarkdownSurface`,30000);
  await setNativeWindowSize(child.pid,1296,841);
  await switchMdMode(cdp,'即时渲染');
  await waitFor(cdp,`!!document.querySelector('.md-pm-surface .md-prose table td')`,180000);
  await cdp.evaluate(`window.__editingSurface=${surfaceExpr};window.__editingView=window.__editingSurface.kernel.view;window.__editingBefore=window.__editingSurface.kernel.getMarkdown()`);
  await click(`document.querySelector('.md-pm-surface .md-prose table td')`);
  await cdp.send('Input.insertText',{text:'NATIVECELLMARK'});
  check('真实表格单元格输入即时映射到 PM 文档',await waitFor(cdp,`window.__editingSurface.kernel.getMarkdown().includes('NATIVECELLMARK')`));
  await pressKey(cdp,'Tab','Tab',9);await sleep(100);
  const tab = await cdp.evaluate(`(()=>{const s=window.__editingView.state.selection;return{cell:s.$from.node(-1)?.type?.name,text:s.$from.node(-1)?.textContent,from:s.from}})()`);
  check('表格 Tab 移至下一格',tab.cell==='table_cell'&&tab.text==='Original',tab);
  await pressKey(cdp,'z','KeyZ',90,2);
  check('表格编辑一次撤销',await waitFor(cdp,`window.__editingSurface.kernel.getMarkdown()===window.__editingBefore`));
  await pressKey(cdp,'Z','KeyZ',90,10);
  check('表格编辑可重做',await waitFor(cdp,`window.__editingSurface.kernel.getMarkdown().includes('NATIVECELLMARK')`));

  // 原生 WebView2 的 paste 仲裁：位图 File 只交图片入稿一次，不插入文本；实际图片落盘走既有 IPC。
  const pasted = await cdp.evaluate(`(()=>{const bytes=Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='),c=>c.charCodeAt(0));
    const data=new DataTransfer();data.items.add(new File([bytes],'native-paste.png',{type:'image/png'}));
    const event=new ClipboardEvent('paste',{clipboardData:data,bubbles:true,cancelable:true});
    window.__editingView.dom.dispatchEvent(event);return event.defaultPrevented;})()`);
  await waitFor(cdp,`(()=>{let images=0;window.__editingSurface.kernel.state.doc.descendants(node=>{if(node.type.name==='image')images++;return true});return images===1})()`,30000);
  check('位图 paste 恰一次进入 PM 图片入稿',pasted===true,{pasted});

  // ── 结构节点上的粘贴、剪切、撤销、重做（真实按键；粘贴与剪切走系统剪贴板）────────────────
  // 系统剪贴板先整体备份、本节结束前还原并核对：文本按原文、图片存成 PNG、文件列表存路径清单；
  // 备份不了的格式或剪贴板被占用时才跳过这两类操作并记 NOTE（保持待测），不拿合成事件冒充真实剪贴板。
  const clipDir = path.join(RUN_DIR, 'corpus/.md-editing-clipboard').replace(/\\/g, '/');
  const PS_CLIP = `Add-Type -AssemblyName System.Windows.Forms; Add-Type -AssemblyName System.Drawing;
function TryClip([scriptblock]$f) { for ($i = 0; $i -lt 40; $i++) { try { return & $f } catch { Start-Sleep -Milliseconds 250 } }; throw 'clipboard busy' }
$utf8 = New-Object Text.UTF8Encoding($false)
function SaveClip($dir) { New-Item -ItemType Directory -Force -Path $dir | Out-Null; TryClip {
  if ([System.Windows.Forms.Clipboard]::ContainsFileDropList()) { [IO.File]::WriteAllLines("$dir/files.txt", [string[]]@([System.Windows.Forms.Clipboard]::GetFileDropList() | ForEach-Object { $_ }), $utf8); 'files' }
  elseif ([System.Windows.Forms.Clipboard]::ContainsImage()) { $img = [System.Windows.Forms.Clipboard]::GetImage(); $img.Save("$dir/image.png", [System.Drawing.Imaging.ImageFormat]::Png); $img.Dispose(); 'image' }
  elseif ([System.Windows.Forms.Clipboard]::ContainsText()) { [IO.File]::WriteAllText("$dir/text.txt", [System.Windows.Forms.Clipboard]::GetText(), $utf8); 'text' }
  else { 'empty' } } }
`;
  const ps = script => execFileSync('powershell', ['-NoProfile', '-STA', '-Command', PS_CLIP + script], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).replace(/^\uFEFF/, '').trim();
  let clipMode = null;
  try { clipMode = ps(`SaveClip '${clipDir}/backup'`); } catch { clipMode = null; }
  const clipUsable = ['files', 'image', 'text', 'empty'].includes(clipMode);
  const setClipboard = text => execFileSync('powershell', ['-NoProfile', '-STA', '-Command', PS_CLIP + `TryClip { [System.Windows.Forms.Clipboard]::SetText([Console]::In.ReadToEnd()) }`], { input: text, encoding: 'utf8', stdio: ['pipe', 'ignore', 'ignore'] });
  const restoreClipboard = () => ps(`TryClip {
    if ('${clipMode}' -eq 'files') { $c = New-Object System.Collections.Specialized.StringCollection; $c.AddRange([string[]][IO.File]::ReadAllLines('${clipDir}/backup/files.txt', $utf8)); [System.Windows.Forms.Clipboard]::SetFileDropList($c) }
    elseif ('${clipMode}' -eq 'image') { $img = [System.Drawing.Image]::FromFile('${clipDir}/backup/image.png'); [System.Windows.Forms.Clipboard]::SetImage($img); $img.Dispose() }
    elseif ('${clipMode}' -eq 'text') { [System.Windows.Forms.Clipboard]::SetText([IO.File]::ReadAllText('${clipDir}/backup/text.txt', $utf8)) }
    else { [System.Windows.Forms.Clipboard]::Clear() } }`);
  const INFO = `(() => { const v = window.__editingView, d = v.state.doc, info = { cells: 0, cellText: '', codeBlocks: 0, codeText: '', inlineCode: [], links: [], markdown: window.__editingSurface.kernel.getMarkdown() };
    info.fences = (info.markdown.match(/^\\x60\\x60\\x60/gm) ?? []).length;
    let firstCell = false, firstCode = false;
    d.descendants((node, pos) => {
      // 表头与表体都计入格数；cellText 固定取首个表体格（含空串，不能用 !info.cellText 滑到下一格）
      if (node.type.name === 'table_cell' || node.type.name === 'table_header') { info.cells++; if (node.type.name === 'table_cell' && !firstCell) { firstCell = true; info.cellText = node.textContent; } }
      if (node.type.name === 'code_block') { info.codeBlocks++; if (!firstCode) { firstCode = true; info.codeText = node.textContent; } }
      if (node.isText) { if (node.marks.some(mark => mark.type.name === 'code')) info.inlineCode.push(node.text);
        const link = node.marks.find(mark => mark.type.name === 'link'); if (link) info.links.push(node.text + ' → ' + link.attrs.href); }
      return true; });
    return info; })()`;
  const info = () => cdp.evaluate(INFO);
  /** 把光标放进指定结构节点（表格首个表体格 / 首个代码块 / 行内代码 / 链接文字 / 首段末尾）；内容一律由真实按键写入。
   *  位置必须落在行内内容里：单元格不是文本块，它的闭合位置（at + nodeSize - 1）在段落之外，光标放在那里再粘贴，
   *  浏览器会把文字落成单元格里的第二个段落（真实操作到不了这个位置；2026-12-06 首轮即因此写出双段落单元格）。
   *  文本选区的类从当前选区上取：位图入稿后当前选区是节点选区，先经真实 DOM 选区落到文首段落、等编辑器读回，
   *  拿到文本选区后再按位置派发。压缩包不保留类名，一律按结构认（折叠、行内内容、位置相符）。 */
  const caret = (kind, fromEnd = 0) => cdp.evaluate(`new Promise(resolve => { const v = window.__editingView, d = v.state.doc; let pos = -1;
    d.descendants((node, at) => { if (pos >= 0) return false;
      if (node.type.name === 'table_cell' && '${kind}' === 'table') { pos = at + node.nodeSize - 2 + ${fromEnd}; return false; }
      if (node.type.name === 'code_block' && '${kind}' === 'code') { pos = at + node.nodeSize - 1 + ${fromEnd}; return false; }
      if (node.isText && '${kind}' === 'inlineCode' && node.marks.some(mark => mark.type.name === 'code') && node.text.includes('codeMark')) { pos = at + node.text.length + ${fromEnd}; return false; }
      if (node.isText && '${kind}' === 'link' && node.marks.some(mark => mark.type.name === 'link')) { pos = at + node.text.length + ${fromEnd}; return false; }
      if (node.isText && '${kind}' === 'paragraph0' && node.text.startsWith('Paragraph 0:')) { pos = at + node.text.length + ${fromEnd}; return false; }
      return true; });
    if (pos < 0) return resolve('not-found:' + '${kind}');
    const isText = s => s.empty && !!s.$from?.parent?.inlineContent;
    const reveal = '${kind}' === 'inlineCode' || '${kind}' === 'link';
    const block = v.state.doc.resolve(pos).before(1);
    function place() {
      const TS = v.state.selection.constructor;
      try { v.dispatch(v.state.tr.setSelection(TS.create(v.state.doc, pos))); }
      catch (error) { return resolve('dispatch threw: ' + String(error && error.message).slice(0, 160)); }
      // 必须在 dispatch 之后聚焦外层 PM：若先前焦点在代码块子 CM 里，先 focus 再 dispatch 会被子 CM 留住焦点
      if ('${kind}' !== 'code') {
        const ae = document.activeElement;
        if (ae && ae !== v.dom && ae.closest('.md-code-node')) ae.blur?.();
        v.focus();
      }
      const s = v.state.selection;
      const placed = isText(s) && (s.from === pos || (reveal && s.$from.before(1) === block));
      return placed ? resolve(true) : resolve('selection:' + s.from + '-' + s.to + ' want ' + pos + ' inline=' + !!s.$from?.parent?.inlineContent);
    }
    if (isText(v.state.selection)) return place();
    v.focus();
    const dom = v.domAtPos(1); getSelection().collapse(dom.node, dom.offset);
    const started = performance.now();
    const poll = () => {
      if (isText(v.state.selection)) return place();
      if (performance.now() - started > 3000) { const s = v.state.selection; return resolve('selection:' + s.from + '-' + s.to + ' (文部落点后仍不是文本选区)'); }
      setTimeout(poll, 50); };
    poll(); })`);
  const structureOf = ({ markdown, ...rest }) => JSON.stringify(rest);
  const sectionStart = await info();
  const undoRedo = async (label, before, after) => {
    await pressKey(cdp,'z','KeyZ',90,2); await sleep(180);
    await caret('paragraph0', 0).catch(() => {}); await sleep(80);
    const undone = await info();
    check(`${label}：一次撤销回到操作前`, undone.markdown === before.markdown && structureOf(undone) === structureOf(before), { markdownRestored: undone.markdown === before.markdown });
    await pressKey(cdp,'y','KeyY',89,2); await sleep(180);
    await caret('paragraph0', 0).catch(() => {}); await sleep(80);
    const redone = await info();
    check(`${label}：重做回到操作后`, redone.markdown === after.markdown && structureOf(redone) === structureOf(after), { markdownRestored: redone.markdown === after.markdown });
  };
  const PASTE = { table: after => after.cellText.endsWith('PASTED') && after.cells === sectionStart.cells,
    code: after => after.codeText.endsWith('PASTED') && after.codeBlocks === sectionStart.codeBlocks && after.fences === sectionStart.fences,
    inlineCode: after => after.inlineCode.includes('codeMarkPASTED') && after.markdown.includes('`codeMarkPASTED`'),
    link: after => after.links.includes('cardLinkTextPASTED → https://example.com/card') && after.markdown.includes('[cardLinkTextPASTED](https://example.com/card)') };
  const CUT = { table: after => after.cellText === '' && after.cells === sectionStart.cells,
    code: after => after.codeText === '' && after.codeBlocks === sectionStart.codeBlocks && after.fences === sectionStart.fences };
  const NODE = { table: '表格单元格', code: '代码块', inlineCode: '行内代码', link: '链接卡' };
  // 行内格式（行内代码 / 链接）在光标仍停留在节点内时处于「就地展开」态，移出光标后才收起回正式标记
  const settleReveal = async kind => { if (kind === 'inlineCode' || kind === 'link') { await caret('paragraph0', 0); await sleep(120); } };
  const op = async (label, kind, run, verify) => {
    if (!clipUsable) { check(label, null, { note: '系统剪贴板含无法备份的格式或正被占用，未改动使用者的剪贴板；此项保持待测' }); return; }
    const before = await info();
    const placed = await caret(kind, 0); if (placed !== true) throw new Error('caret not placed: ' + kind + ' ' + placed);
    await run();
    await sleep(320);
    await settleReveal(kind);
    const after = await info();
    check(label, verify(after), { cellText: after.cellText, codeText: after.codeText, inlineCode: after.inlineCode, links: after.links, cells: after.cells, codeBlocks: after.codeBlocks, fences: after.fences });
    await undoRedo(label, before, after);
  };
  try {
    for (const kind of ['table', 'code', 'inlineCode', 'link'])
      await op(`${NODE[kind]}上粘贴：文字进入节点、结构保持合法`, kind, async () => { setClipboard('PASTED'); await sleep(160); await pressKey(cdp,'v','KeyV',86,2); }, PASTE[kind]);
    // 表格单元格单行用 Shift+Home 选中，代码块多行用 Ctrl+A 选中整块（同时验证 Ctrl+A 留在代码块内）
    await op(`${NODE.table}上剪切：文字移出、节点保留`, 'table', async () => { await pressKey(cdp,'Home','Home',36,8); await sleep(90); await pressKey(cdp,'x','KeyX',88,2); }, CUT.table);
    await op(`${NODE.code}上剪切：文字移出、节点保留`, 'code', async () => { await pressKey(cdp,'a','KeyA',65,2); await sleep(90); await pressKey(cdp,'x','KeyX',88,2); }, CUT.code);
  } finally {
    let restored = null;
    if (clipUsable) {
      try {
        restoreClipboard();
        const again = ps(`SaveClip '${clipDir}/verify'`);
        restored = again === clipMode && ['files.txt', 'image.png', 'text.txt'].every(name => !fs.existsSync(`${clipDir}/backup/${name}`) || fs.readFileSync(`${clipDir}/backup/${name}`).equals(fs.readFileSync(`${clipDir}/verify/${name}`))) ? 'same' : 'different';
      } catch (error) { restored = 'failed: ' + String(error?.message ?? error).slice(0, 120); }
    }
    check('系统剪贴板已还原：类型与内容摘要与备份一致', clipUsable ? restored === 'same' : null, { mode: clipMode, restored });
    fs.rmSync(path.join(RUN_DIR, 'corpus/.md-editing-clipboard'), { recursive: true, force: true });
  }

  // ── 系统输入法步骤（DevTools 组字事件驱动，不用脚本赋值）：候选键、上屏恰一次、取消、连续上屏、视口不动 ──
  const IME = `(() => { const v = window.__editingView, d = v.state.doc, sel = v.state.selection, text = d.textBetween(0, d.content.size, '\\n', '\\n');
    const count = needle => text.split(needle).length - 1;
    return { composing: !!v.composing, collapsed: sel.empty, tail: d.textBetween(Math.max(0, sel.to - 6), sel.to, ' ', ' '), scrollTop: v.dom.closest('.md-pm-scroll').scrollTop,
      first: count('中文输入'), second: count('第二次上屏'), cancelled: count('要取消的'), afterA: count('第二次上屏A') }; })()`;
  const ime = () => cdp.evaluate(IME);
  if ((await caret('paragraph0')) !== true) throw new Error('caret not placed: paragraph0');
  const ime0 = await ime();
  await cdp.send('Input.imeSetComposition', { text: '中文输', selectionStart: 3, selectionEnd: 3 }); await sleep(90);
  await pressKey(cdp,'ArrowDown','ArrowDown',40); await sleep(70);
  await cdp.send('Input.imeSetComposition', { text: '中文输入', selectionStart: 4, selectionEnd: 4 }); await sleep(150);
  const ime1 = await ime();
  check('组字期间按候选键不断组字、不上屏', ime1.composing === true, { composing: ime1.composing });
  await cdp.send('Input.insertText', { text: '中文输入' }); await sleep(280);
  const ime2 = await ime();
  check('上屏恰好一次，光标紧跟在插入内容之后', ime2.first === 1 && ime2.collapsed === true && ime2.tail.endsWith('中文输入') && ime2.composing === false, ime2);
  check('组字与上屏期间视口不跳动', ime1.scrollTop === ime0.scrollTop && ime2.scrollTop === ime0.scrollTop, { before: ime0.scrollTop, during: ime1.scrollTop, after: ime2.scrollTop });
  await cdp.send('Input.imeSetComposition', { text: '第二次上屏', selectionStart: 5, selectionEnd: 5 }); await sleep(110);
  await cdp.send('Input.insertText', { text: '第二次上屏' }); await sleep(280);
  const ime3 = await ime();
  check('连续第二次上屏恰好一次，前一次不重复', ime3.first === 1 && ime3.second === 1 && ime3.collapsed === true && ime3.tail.endsWith('第二次上屏'), ime3);
  await cdp.send('Input.imeSetComposition', { text: '要取消的', selectionStart: 4, selectionEnd: 4 }); await sleep(150);
  const composingBeforeCancel = (await ime()).composing;
  await cdp.send('Input.imeSetComposition', { text: '', selectionStart: 0, selectionEnd: 0 }); await sleep(130);
  if ((await ime()).composing) { await pressKey(cdp,'Escape','Escape',27); await sleep(130); }
  await cdp.send('Input.insertText', { text: 'A' }); await sleep(220);
  const ime4 = await ime();
  check('取消组字后不残留组字文字，后续输入正常落一处', composingBeforeCancel === true && ime4.composing === false && ime4.cancelled === 0 && ime4.afterA === 1, { composingBeforeCancel, ...ime4 });
  for (let i = 0; i < 40 && (await info()).markdown !== sectionStart.markdown; i++) { await pressKey(cdp,'z','KeyZ',90,2); await sleep(170); }
  check('本节全部输入撤销后回到开始前的文档', (await info()).markdown === sectionStart.markdown, {});

  await readOnly();locked=true;await waitFor(cdp,`window.__editingSurface.kernel.editable===false`);
  const before=await cdp.evaluate(`window.__editingSurface.kernel.getMarkdown()`);
  await cdp.evaluate(`window.__editingView.focus()`);await cdp.send('Input.insertText',{text:'MUST_NOT_INSERT'});
  await click(`document.querySelector('.md-pm-surface .md-prose table td')`);
  const read=await cdp.evaluate(`({doc:window.__editingSurface.kernel.getMarkdown(),editable:window.__editingSurface.kernel.editable})`);
  check('全局只读阻止正文和表格输入',read.doc===before&&!read.editable,read);
  await readOnly();locked=false;await waitFor(cdp,`window.__editingSurface.kernel.editable===true`);

  await click(`[...document.querySelectorAll('.sidebar-tab')].find(e=>e.textContent==='大纲')`);
  await waitFor(cdp,`!!document.querySelector('.sym-item')`);
  await cdp.evaluate(`(()=>{const v=window.__editingView,node=v.state.schema.nodes.heading.create({level:1},v.state.schema.text('Refreshed'));
    v.dispatch(v.state.tr.insert(v.state.doc.content.size,node));})()`);
  await waitFor(cdp,`[...document.querySelectorAll('.sym-item')].some(e=>e.textContent.includes('Refreshed'))`);
  await click(`[...document.querySelectorAll('.sym-item')].find(e=>e.textContent.includes('Refreshed'))`);await sleep(300);
  const outline=await cdp.evaluate(`(()=>{const s=window.__editingSurface,index=s.headings().findIndex(h=>h.text==='Refreshed'),node=s.kernel.view.nodeDOM(s.headings()[index].position);
    const r=node?.getBoundingClientRect(),sc=document.querySelector('.md-pm-scroll').getBoundingClientRect();const atEnd=index>=0&&s.kernel.state.doc.lastChild===s.kernel.state.doc.nodeAt(s.headings()[index].position);
    return{index,current:s.currentHeadingIndex(),visible:!!r&&r.bottom>sc.top&&r.top<sc.bottom,atEnd}})()`);
  // 文档末尾的标题滚不到视口顶（后面没有内容可滚）：此时「视口顶所在标题」必然是前面那个，判可见即可
  check('PM 大纲随文档刷新并定位新标题',outline.index>=0&&outline.visible&&(outline.current===outline.index||outline.atEnd),outline);

  const giant=path.join(RUN_DIR,'corpus/single-table-400k.md');
  if(!fs.existsSync(giant))throw new Error('Generate gen-md-surfaces-corpus.mjs before the giant-table layout check');
  await cdp.evaluate(`window.__editingOldSurface=window.__editingSurface;1`);
  const opener=spawn(EXE,[giant],{stdio:'ignore',windowsHide:true,env:{...process.env,WEBVIEW2_USER_DATA_FOLDER:profile,ZIEDIT_GATE_CONFIG_ROOT:(profile) + '-config'}});opener.unref();
  await waitFor(cdp,`document.querySelector('.tab.active')?.title.split('\\n')[0].toLowerCase()===${JSON.stringify(giant.toLowerCase())}`);
  await switchMdMode(cdp,'渲染预览');await waitFor(cdp,`document.querySelectorAll('.md-pm-surface .md-prose table tr').length>256`,180000);
  await cdp.evaluate(`document.querySelector('.md-pm-scroll').scrollTop=0`);await sleep(300);
  const columns=await cdp.evaluate(`(()=>{const t=document.querySelector('.md-pm-surface .md-prose table'),h=[...t.querySelectorAll('th')],r=[...t.querySelector('tbody tr').cells];return{rows:t.querySelectorAll('tr').length,error:Math.max(...h.map((c,i)=>{const a=c.getBoundingClientRect(),b=r[i].getBoundingClientRect();return Math.max(Math.abs(a.left-b.left),Math.abs(a.width-b.width))}))}})()`);
  check('超长表完整保留行且表头与正文列对齐',columns.rows>256&&columns.error<=1,columns);
  const released=await cdp.evaluate(`({destroyed:window.__editingOldSurface.destroyed===true,unmounted:!window.__editingOldSurface.kernel.view})`);
  check('切换文档销毁旧 PM 面并卸载内核视图',released.destroyed&&released.unmounted,released);
  const png=await cdp.send('Page.captureScreenshot',{format:'png'});fs.writeFileSync(output+'.png',Buffer.from(png.data,'base64'));
  out.errors=await cdp.evaluate('window.__gate.errors');
  check('无原生脚本错误',out.errors.length===0,{errors:out.errors});
} catch(error) { out.errors.push(String(error.stack??error)); }
finally { if(locked)await readOnly().catch(()=>{});cdp?.close();await killChild(child);save();await releaseLock(); }
out.verdict=out.errors.length===0&&out.checks.length>0&&out.checks.every(c=>c.pass!==false);save();
console.log(JSON.stringify({verdict:out.verdict,errors:out.errors}));process.exitCode=out.verdict?0:1;
