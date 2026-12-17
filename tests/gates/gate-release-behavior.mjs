// 实际 WebView2 格式往返与 20 标签 × 20 轮资源释放；不操作真实用户文件。
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { releaseFixtures, feature006Fixtures } from './release-fixtures.mjs';
import { EXE, RUN_DIR, waitTargets, connectCDP, reloadApp, waitFor, dismissOverlay, killChild, pressKey, sleep, switchMdMode, clickXY, INIT_OBSERVERS } from './gate-lib.mjs';
const output = path.resolve(process.argv[2]);
const resources = process.argv.includes('--resources');
const dir = path.join(RUN_DIR, 'files', resources ? 'release-resources' : 'release-formats');
const files = releaseFixtures(dir), feature = feature006Fixtures(dir);
const report = { verdict: false, checks: [], rounds: [], errors: [] };
const child = spawn(EXE, [files.txt], { stdio: 'ignore', windowsHide: true,
  env: { ...process.env, WEBVIEW2_USER_DATA_FOLDER: path.join(RUN_DIR, 'profiles', resources ? 'resources' : 'formats'),ZIEDIT_GATE_CONFIG_ROOT:(path.join(RUN_DIR, 'profiles', resources ? 'resources' : 'formats')) + '-config' } });
let cdp;
const save = () => { fs.mkdirSync(path.dirname(output), { recursive: true }); fs.writeFileSync(output, JSON.stringify(report, null, 2)); };
const check = (name, pass, detail) => { report.checks.push({ name, pass, detail }); save(); console.log(`${pass ? 'PASS' : 'FAIL'} ${name}`); if (!pass) throw new Error(name + ': ' + JSON.stringify(detail)); };
const active = file => `document.querySelector('.tab.active')?.title.split('\\n')[0].toLowerCase()===${JSON.stringify(file.toLowerCase())}`;
// pptx 自 007 起走幻灯片卡片视图（ViewRoute::Slides → PptxView，DOM 为 .pptx-card），
// doc/odt/wps 走旧版 Word 阅读版式（ViewRoute::Prose → ProseView，DOM 为 .prose-view）——
// 两者不再落到流式文本面的 .tv-tx。选择器随之更新；文本断言不变。
const selectors = { txt: '.cm-content', md: '.md-pm-surface .md-prose,.view-host:not([hidden]) .cm-content', csv: '.csv-cell', png: '.img-canvas', pdf: '.pdf-view canvas', docx: '.docx-rich-pages .docx-wrapper,.tv-tx', xlsx: '.csv-cell', pptx: '.pptx-card', doc: '.prose-view', ods: '.csv-cell' };
async function open(file, type) {
  const opener = spawn(EXE, [file], { stdio: 'ignore', windowsHide: true }); opener.unref();
  await waitFor(cdp, active(file), 30000);
  await waitFor(cdp, `[...document.querySelectorAll(${JSON.stringify(selectors[type])})].some(el=>el.offsetParent!==null${type === 'png' ? '&&el.complete&&el.naturalWidth>0' : ''})`, 60000);
}
async function closeAll() {
  await cdp.send('Page.bringToFront');
  // 查找条输入框对按键 stopPropagation（全局快捷键在 document 冒泡阶段派发）：焦点留在输入框里时
  // Ctrl+W / Ctrl+Shift+W 不会执行。先 Esc 收起查找条把焦点还给正文，再关标签（CSV 等无 .cm-content 的面尤其如此）。
  for (let i = 0; i < 3 && await cdp.evaluate(`!!document.activeElement?.closest('input,textarea')`); i++) {
    await pressKey(cdp, 'Escape', 'Escape', 27); await sleep(150);
  }
  await cdp.evaluate(`[...document.querySelectorAll('.cm-content')].find(e=>e.offsetParent!==null)?.cmTile?.view.focus()`);
  const point = await cdp.evaluate(`(() => {const e=[...document.querySelectorAll('.cm-content')].find(e=>e.offsetParent!==null);if(!e)return null;const r=e.getBoundingClientRect();return {x:r.left+10,y:r.top+8}})()`);
  if (point) await clickXY(cdp, point.x, point.y);
  await pressKey(cdp, 'w', 'KeyW', 87, 10);
  await waitFor(cdp, `document.querySelectorAll('.tab').length===0`, 30000);
}
/** 向查找框输入查找词：先走真实文本插入（Ctrl+A 全选后插入）；输入法介入导致值不符时，退回直接设值并派发 input 事件，
 *  用了哪种方式如实记进 report.notes。 */
async function typeFind(cdp, selector, text) {
  await pressKey(cdp, 'a', 'KeyA', 65, 2); await cdp.send('Input.insertText', { text });
  await sleep(200);
  const value = await cdp.evaluate(`document.querySelector(${JSON.stringify(selector)})?.value ?? null`);
  if (value === text) return;
  report.notes ??= []; report.notes.push(`find input ${JSON.stringify(text)} got ${JSON.stringify(value)}; entered programmatically`);
  await cdp.evaluate(`(() => { const input = document.querySelector(${JSON.stringify(selector)}); input.value = ${JSON.stringify(text)}; input.dispatchEvent(new Event('input', { bubbles: true })); return 1; })()`);
  await sleep(200);
}
async function clickElement(cdp, expression, shiftKey = false) {
  await cdp.evaluate(`(() => { const el=${expression}; if(!el)throw new Error('scroll target missing'); el.scrollIntoView({block:'center',inline:'nearest'}); })()`);
  // 窗口化渲染下滚动与布局异步落定（32 Hz 一帧 31 ms）：固定等 60 ms 时目标中心可能仍在视口之外，点击落空。
  // 等到中心进入视口且命中测试落在目标上再取点。
  const inside = `(() => { const el=${expression}; if(!el)return false; const r=el.getBoundingClientRect(); const x=r.left+r.width/2,y=r.top+r.height/2;
    if (x<0||y<0||x>innerWidth||y>innerHeight) return false; const hit=document.elementFromPoint(x,y); return !!hit&&(hit===el||el.contains(hit)); })()`;
  await waitFor(cdp, inside, 30000);
  const point = await cdp.evaluate(`(() => { const el=${expression}; if(!el)return null; const r=el.getBoundingClientRect(); return {x:r.left+r.width/2,y:r.top+r.height/2}; })()`);
  if (!point) throw new Error('click target missing: ' + expression);
  await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...point, button: 'left', clickCount: 1, modifiers: shiftKey ? 8 : 0 });
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...point, button: 'left', clickCount: 1, modifiers: shiftKey ? 8 : 0 });
}
async function capturePm(label) {
  return cdp.evaluate(`(() => {
    const surface=window.__zieditTest?.getMarkdownSurface?.(),view=surface?.kernel?.view;
    if(!surface||!view)throw new Error('PM surface unavailable: '+${JSON.stringify(label)});
    const content=[...document.querySelectorAll('.md-code-node .cm-content')].find(el=>el.offsetParent!==null);
    const child=content?.cmTile?.view??content?.cmTile?.root?.view??null;
    window.__releasePmTrack={label:${JSON.stringify(label)},surface,kernel:surface.kernel,view,
      host:view.dom.closest('.md-pm-surface'),scroll:view.dom.closest('.md-pm-scroll'),prose:view.dom,child};
    return {mode:surface.kernel.mode,editable:view.editable,childTracked:!!child,workers:window.__releaseWorkers.size};
  })()`);
}
async function pmReleaseSnapshot() {
  return cdp.evaluate(`(() => { const tracked=window.__releasePmTrack;if(!tracked)throw new Error('PM release was not tracked');
    return {label:tracked.label,surfaceDestroyed:tracked.surface.destroyed===true,viewDestroyed:tracked.view.isDestroyed===true,
      // CM 6.43 的 EditorView 没有 isDestroyed，只有布尔字段 destroyed（PM 的才有 isDestroyed）——两种都认
      childTracked:!!tracked.child,childDestroyed:!tracked.child||tracked.child.isDestroyed===true||tracked.child.destroyed===true,
      hostConnected:tracked.host?.isConnected!==false,scrollConnected:tracked.scroll?.isConnected!==false,proseConnected:tracked.prose?.isConnected!==false,
      visiblePm:document.querySelectorAll('.md-pm-surface,.md-pm-scroll,.md-prose').length,
      workers:[...window.__releaseWorkers.values()]}; })()`);
}
function releasePmPass(state, requireChild = false) {
  return state.surfaceDestroyed && state.viewDestroyed && state.childDestroyed && (!requireChild || state.childTracked)
    && !state.hostConnected && !state.scrollConnected && !state.proseConnected && state.visiblePm === 0;
}
// 自绘 2×1 RGBA PNG：原图复制逐字节对照不依赖 Chromium 对损坏 PNG 的宽容解码。
function clipboardPng() {
  const rgba = Buffer.from([1, 2, 3, 255, 250, 251, 252, 255]);
  const scanline = Buffer.concat([Buffer.from([0]), rgba]);
  const chunk = (name, data) => {
    const type = Buffer.from(name), body = Buffer.isBuffer(data) ? data : Buffer.from(data);
    let crc = 0xffffffff;
    for (const byte of Buffer.concat([type, body])) { crc ^= byte; for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1)); }
    const record = Buffer.alloc(12 + body.length); record.writeUInt32BE(body.length, 0); type.copy(record, 4); body.copy(record, 8);
    record.writeUInt32BE((crc ^ 0xffffffff) >>> 0, 8 + body.length); return record.subarray(0, 12 + body.length);
  };
  const header = Buffer.alloc(13); header.writeUInt32BE(2, 0); header.writeUInt32BE(1, 4); header[8] = 8; header[9] = 6;
  return { rgba, bytes: Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', header), chunk('IDAT', zlib.deflateSync(scanline)), chunk('IEND', Buffer.alloc(0))]) };
}
try {
  cdp = await connectCDP((await waitTargets(60000)).webSocketDebuggerUrl);
  await cdp.send('Page.enable');
  // app 只在模块加载时捕获预存在的桥；注入后必须 reload，不能事后补一个无方法的对象。
  await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: INIT_OBSERVERS });
  await cdp.send('Performance.enable');
  await reloadApp(cdp);
  await waitFor(cdp, `!!document.querySelector('.cm-content') && typeof window.__zieditTest?.getMarkdownSurface==='function'`, 60000);
  await dismissOverlay(cdp);
  await cdp.evaluate(`window.__releaseKeys=[];document.addEventListener('keydown',e=>{const x={key:e.key,ctrl:e.ctrlKey,shift:e.shiftKey,composing:e.isComposing};window.__releaseKeys.push(x);queueMicrotask(()=>Object.assign(x,{prevented:e.defaultPrevented,tabs:document.querySelectorAll('.tab').length,overlay:!!document.querySelector('.ov-mask')}))},true)`);
  await closeAll();
  // 只在验收页安装观测器，不向生产应用增加调试 IPC。
  await cdp.evaluate(`window.__releaseWorkers=new Map();window.__releaseErrors=[];
    window.addEventListener('error',e=>window.__releaseErrors.push(e.message));
    const NativeWorker=window.Worker;window.Worker=new Proxy(NativeWorker,{construct(Target,args){
      const worker=new Target(...args),url=String(args[0]);window.__releaseWorkers.set(worker,url);
      const terminate=worker.terminate.bind(worker);worker.terminate=()=>{window.__releaseWorkers.delete(worker);return terminate()};return worker;}});`);
  if (resources) {
    const twenty = [];
    for (let i = 0; i < 20; i++) { const type = ['txt', 'md', 'pdf', 'png', 'csv'][i % 5], file = path.join(dir, `round-file-${i}.${type}`); fs.copyFileSync(files[type], file); twenty.push({ file, type }); }
    for (let round = 0; round < 20; round++) {
      for (const { file, type } of twenty) await open(file, type);
      check(`第 ${round + 1} 轮打开 20 个混合标签`, await cdp.evaluate(`document.querySelectorAll('.tab').length===20`));
      for (let i = 19; i >= 0; i--) {
        await cdp.evaluate(`document.querySelectorAll('.tab')[${i}].click()`);
        await waitFor(cdp, active(twenty[i].file));
        if (twenty[i].type === 'md') await switchMdMode(cdp, (round + i) % 2 ? '渲染预览' : '即时渲染');
      }
      // 让第 2 个标签的 PM 面保持到 Ctrl+Shift+W，关闭路径必须真正销毁它。
      await cdp.evaluate(`document.querySelectorAll('.tab')[1].click()`);
      await waitFor(cdp, active(twenty[1].file));
      await waitFor(cdp, `!!document.querySelector('.md-pm-surface .md-prose')`, 60000);
      await capturePm(`round-${round + 1}-close`);
      await closeAll(); await sleep(750);
      const state = await cdp.evaluate(`({workers:[...window.__releaseWorkers.values()],hosts:document.querySelectorAll('.view-host').length,
        canvases:document.querySelectorAll('.pdf-view canvas').length,pmSurfaces:document.querySelectorAll('.md-pm-surface').length,
        pmScrollers:document.querySelectorAll('.md-pm-scroll').length,pmProse:document.querySelectorAll('.md-prose').length,
        nestedEditors:document.querySelectorAll('.md-code-node .cm-editor').length,errors:window.__releaseErrors})`);
      state.pmRelease = await pmReleaseSnapshot();
      const metrics = await cdp.send('Performance.getMetrics');
      const memory = await promisify(execFile)('powershell', ['-NoProfile', '-Command', `(Get-Process -Id ${child.pid}).WorkingSet64`], { windowsHide: true });
      report.rounds.push({ round: round + 1, ...state, rssBytes: Number(memory.stdout.trim()),
        jsHeapBytes: metrics.metrics.find(item => item.name === 'JSHeapUsedSize')?.value });
      check(`第 ${round + 1} 轮关闭释放专属 Worker、宿主、canvas 与 PM EditorView`, state.workers.length <= 1
        && state.workers.every(url => url.includes('code-worker')) && state.hosts === 0 && state.canvases === 0
        && state.pmSurfaces === 0 && state.pmScrollers === 0 && state.pmProse === 0 && state.nestedEditors === 0
        && state.errors.length === 0 && releasePmPass(state.pmRelease), state);
    }
    // 预览 ↔ 即时渲染复用同一 PM 对象；切到源码才销毁。代码块交互产生真实 CM 子编辑器。
    await open(feature.markdown.mixedCrlf, 'md');
    await switchMdMode(cdp, '渲染预览');
    await cdp.evaluate(`(() => {const surface=window.__zieditTest.getMarkdownSurface();window.__releasePmIdentity={surface,kernel:surface.kernel,view:surface.kernel.view,doc:surface.kernel.state.doc,prose:surface.kernel.view.dom};})()`);
    await switchMdMode(cdp, '即时渲染');
    check('PM 预览与即时渲染复用同一内核、EditorView 和文档', await cdp.evaluate(`(() => {const before=window.__releasePmIdentity,surface=window.__zieditTest.getMarkdownSurface();
      return surface===before.surface&&surface.kernel===before.kernel&&surface.kernel.view===before.view&&surface.kernel.state.doc===before.doc&&surface.kernel.view.dom===before.prose
        &&document.querySelectorAll('.md-pm-surface .md-prose').length===1;})()`));
    await waitFor(cdp, `!!document.querySelector('.md-code-node .md-code-static')`, 60000);
    await clickElement(cdp, `document.querySelector('.md-code-node .md-code-static')`);
    await waitFor(cdp, `!!document.querySelector('.md-code-node .cm-content')`, 60000);
    const mounted = await capturePm('mixed-code-to-source');
    check('PM 代码块真实创建可追踪 CM 子编辑器', mounted.childTracked, mounted);
    await switchMdMode(cdp, '源码视图');
    const sourceRelease = await pmReleaseSnapshot();
    check('PM 切源码释放 surface、EditorView 与 CM 子编辑器', releasePmPass(sourceRelease, true), sourceRelease);
    const firstWorkers = mounted.workers;
    await switchMdMode(cdp, '即时渲染');
    await waitFor(cdp, `!!document.querySelector('.md-code-node')`, 60000);
    await capturePm('mixed-code-remount');
    await closeAll();
    const remountRelease = await pmReleaseSnapshot();
    check('PM 重挂与关闭不累积共享高亮 Worker', releasePmPass(remountRelease)
      && firstWorkers > 0 && remountRelease.workers.length <= firstWorkers, { firstWorkers, mounted, remountRelease });
  } else {
    for (const [type, file] of Object.entries(files)) {
      await open(file, type);
      const detail = await cdp.evaluate(`({text:document.querySelector('#viewarea')?.textContent,image:document.querySelector('.img-canvas')?.naturalWidth,canvas:document.querySelector('canvas')?.width})`);
      const expectText = { txt: '中文', md: '中文', csv: '中文', docx: '中文', xlsx: '2024-01-01', pptx: '幻灯片中文', ods: 'ODS中文', doc: 'Inner cell text' }[type];
      check(`${type} 中文空格路径真实渲染`, type === 'png' ? detail.image > 0 : type === 'pdf' ? detail.canvas > 0 : !!expectText && detail.text.includes(expectText), detail);
      if (type === 'md') {
        await switchMdMode(cdp, '渲染预览');
        await waitFor(cdp, `!!document.querySelector('.md-pm-surface .md-prose table')`, 60000);
        // md 夹具为 CRLF：正常 table 必须取代竖线原文（CRLF 展示缺陷的发布侧防线）。
        check('md CRLF 表格真实渲染', await cdp.evaluate(`(() => { const root=[...document.querySelectorAll('.md-pm-surface .md-prose')].find(e=>e.offsetParent!==null);
          return !!root&&!!root.querySelector('table')&&!(root.textContent||'').includes('| A |'); })()`));
      }
    }
    await open(feature.markdown.mixedCrlf, 'md');
    for (const mode of ['渲染预览', '即时渲染', '源码视图']) {
      await switchMdMode(cdp, mode);
      if (mode === '源码视图') {
        await waitFor(cdp, `[...document.querySelectorAll('.view-host:not([hidden]) .cm-content')].some(el=>el.offsetParent!==null&&!el.closest('.md-pm-surface'))`, 60000);
        const detail = await cdp.evaluate(`(() => {const root=[...document.querySelectorAll('.view-host:not([hidden]) .cm-content')].find(el=>el.offsetParent!==null&&!el.closest('.md-pm-surface'));
          return {source:!!root,heading:(root?.textContent||'').includes('# 一级标题 Heading'),rawTable:(root?.textContent||'').includes('| 名称 | 数学 |'),
            pm:!!document.querySelector('.md-pm-surface,.md-pm-scroll,.md-prose'),bridge:!!window.__zieditTest.getMarkdownSurface()};})()`);
        check('Markdown 三模式矩阵 源码视图', detail.source && detail.heading && detail.rawTable && !detail.pm && !detail.bridge, detail);
      } else {
        const expected = mode === '即时渲染' ? 'wysiwyg' : 'md';
        await waitFor(cdp, `(() => {const root=document.querySelector('.md-pm-surface .md-prose');return !!root&&window.__zieditTest.getMarkdownSurface()?.kernel.mode===${JSON.stringify(expected)}
          &&!!root.querySelector('table')&&!!root.querySelector('.md-code-node .md-code-static')&&!!root.querySelector('.md-render-node')
          &&[...root.querySelectorAll('.md-image-node img.md-image')].some(img=>img.complete&&img.naturalWidth>0);})()`, 60000);
        const detail = await cdp.evaluate(`(() => {const host=[...document.querySelectorAll('.md-pm-surface')].find(e=>e.offsetParent!==null),root=host?.querySelector('.md-pm-scroll .md-prose'),surface=window.__zieditTest.getMarkdownSurface();
          return {host:!!host,scroll:!!root?.closest('.md-pm-scroll'),prose:!!root,mode:surface?.kernel.mode,editable:surface?.kernel.editable,
            contentEditable:root?.contentEditable,tables:root?.querySelectorAll('table').length,code:root?.querySelector('.md-code-node .md-code-static')?.textContent,
            images:[...root.querySelectorAll('.md-image-node img.md-image')].map(img=>({complete:img.complete,width:img.naturalWidth})),renderNodes:root?.querySelectorAll('.md-render-node').length,
            rawTable:(root?.textContent||'').includes('| 名称 | 数学 |'),sourceVisible:[...document.querySelectorAll('.cm-content')].some(el=>el.offsetParent!==null&&!el.closest('.md-pm-surface'))};})()`);
        check('Markdown 三模式矩阵 ' + mode, detail.host && detail.scroll && detail.prose && detail.mode === expected
          && detail.editable === (mode === '即时渲染') && detail.contentEditable === (mode === '即时渲染' ? 'true' : 'false')
          && detail.tables > 0 && detail.code.includes('const text') && detail.images.length > 0 && detail.images.every(img => img.complete && img.width > 0)
          && detail.renderNodes > 0 && !detail.rawTable && !detail.sourceVisible, detail);
      }
    }
    await closeAll();

    // PDF：可选文字层、跨页全文搜索与真实侧栏书签跳转分别验收。
    await open(feature.pdf.bookmarked, 'pdf');
    await waitFor(cdp, `[...document.querySelectorAll('.pdf-text-layer > span')].some(el=>el.textContent.includes('reader-marker alpha'))`, 60000);
    const textLayer = await cdp.evaluate(`(() => {const spans=[...document.querySelectorAll('.pdf-text-layer > span')],span=spans.find(el=>el.textContent.includes('reader-marker alpha'));
      if(!span)return {spans:spans.length,selected:''};const range=document.createRange();range.selectNodeContents(span);const selection=getSelection();selection.removeAllRanges();selection.addRange(range);
      return {spans:spans.length,selected:selection.toString(),pageText:document.querySelector('.pdf-view')?.textContent};})()`);
    check('PDF 文字层含可选择的真实文本', textLayer.spans > 0 && textLayer.selected.includes('reader-marker alpha'), textLayer);
    await pressKey(cdp, 'f', 'KeyF', 70, 2);
    await waitFor(cdp, `!!document.querySelector('.pdf-find-bar .tv-bar-input')`, 10000);
    await typeFind(cdp, '.pdf-find-bar .tv-bar-input', 'reader-marker');
    await pressKey(cdp, 'Enter', 'Enter', 13);
    await waitFor(cdp, `document.querySelector('.pdf-find-bar .fb-count')?.textContent.includes('1 / 2')`, 30000);
    await pressKey(cdp, 'Enter', 'Enter', 13);
    await waitFor(cdp, `document.querySelector('.pdf-info input[type=number]')?.value==='3'&&document.querySelector('.pdf-find-bar .fb-count')?.textContent.includes('2 / 2')`, 30000);
    check('PDF 全文搜索跨页定位到第 3 页第 2 处', await cdp.evaluate(`document.querySelector('.pdf-info input[type=number]')?.value==='3'
      &&getSelection().toString()==='reader-marker'`), await cdp.evaluate(`({page:document.querySelector('.pdf-info input[type=number]')?.value,count:document.querySelector('.pdf-find-bar .fb-count')?.textContent,selection:getSelection().toString()})`));
    await pressKey(cdp, 'Escape', 'Escape', 27);
    await clickElement(cdp, `[...document.querySelectorAll('.sidebar-tab')].find(el=>el.textContent==='大纲')`);
    await waitFor(cdp, `['Chapter One','Section One','Chapter Two','Appendix'].every(name=>[...document.querySelectorAll('.sym-list .sym-item .sym-name')].some(el=>el.textContent===name))`, 30000);
    await clickElement(cdp, `[...document.querySelectorAll('.sym-list .sym-item')].find(el=>el.querySelector('.sym-name')?.textContent==='Section One')`);
    await waitFor(cdp, `document.querySelector('.pdf-info input[type=number]')?.value==='2'`, 30000);
    await clickElement(cdp, `[...document.querySelectorAll('.sym-list .sym-item')].find(el=>el.querySelector('.sym-name')?.textContent==='Appendix')`);
    await waitFor(cdp, `document.querySelector('.pdf-info input[type=number]')?.value==='3'`, 30000);
    const outline = await cdp.evaluate(`({names:[...document.querySelectorAll('.sym-list .sym-item .sym-name')].map(el=>el.textContent),page:document.querySelector('.pdf-info input[type=number]')?.value})`);
    check('PDF 两层书签大纲真实跳页', ['Chapter One', 'Section One', 'Chapter Two', 'Appendix'].every(name => outline.names.includes(name)) && outline.page === '3', outline);
    await closeAll();

    // CSV：真实矩形选择、全文搜索以及小文件编辑保存；CRLF 与 UTF-8 字节保持不变。
    await open(feature.csv.quotedCrlf, 'csv');
    await clickElement(cdp, `document.querySelector('.csv-cell[data-row="2"][data-col="0"]')`);
    await clickElement(cdp, `document.querySelector('.csv-cell[data-row="3"][data-col="1"]')`, true);
    const selected = await cdp.evaluate(`[...document.querySelectorAll('.csv-cell.csv-selected')].map(el=>el.dataset.row+':'+el.dataset.col).sort()`);
    check('CSV Shift 矩形选择覆盖 2×2 单元格', JSON.stringify(selected) === JSON.stringify(['2:0', '2:1', '3:0', '3:1']), selected);
    await pressKey(cdp, 'f', 'KeyF', 70, 2);
    await waitFor(cdp, `!!document.querySelector('.csv-find .tv-bar-input')`, 10000);
    await typeFind(cdp, '.csv-find .tv-bar-input', '中文'); await pressKey(cdp, 'Enter', 'Enter', 13);
    // 上一步的矩形选择已含 3:0：必须等选区收缩成「仅此一格」，否则等待条件立即成立、检查抢在异步搜索之前执行
    await waitFor(cdp, `document.querySelectorAll('.csv-cell.csv-selected').length===1&&document.querySelector('.csv-cell[data-row="3"][data-col="0"]')?.classList.contains('csv-selected')`, 30000);
    check('CSV 全文搜索命中并选中记录单元格', await cdp.evaluate(`document.querySelectorAll('.csv-cell.csv-selected').length===1
      &&document.querySelector('.csv-cell[data-row="3"][data-col="0"]')?.getAttribute('aria-selected')==='true'`), await cdp.evaluate(`({count:document.querySelector('.csv-find .fb-count')?.textContent,selected:[...document.querySelectorAll('.csv-cell.csv-selected')].map(el=>el.dataset.row+':'+el.dataset.col)})`));
    await closeAll();
    const editableCsv = path.join(dir, 'editable.csv'), csvOriginal = 'Name,Value\r\n中文,42\r\n', csvExpected = 'Name,Value\r\n中文,43\r\n';
    fs.writeFileSync(editableCsv, csvOriginal); await open(editableCsv, 'csv');
    await cdp.evaluate(`document.querySelector('.csv-cell[data-row="2"][data-col="1"]').dispatchEvent(new MouseEvent('dblclick',{bubbles:true}))`);
    await waitFor(cdp, `!!document.querySelector('.csv-cell-editor')`, 10000);
    await cdp.send('Input.insertText', { text: '43' }); await pressKey(cdp, 'Enter', 'Enter', 13);
    await waitFor(cdp, `document.querySelector('.csv-cell[data-row="2"][data-col="1"]')?.textContent==='43'&&!!document.querySelector('.tab.active .tab-dot')`, 10000);
    await pressKey(cdp, 's', 'KeyS', 83, 2);
    for (let i = 0; i < 100 && (fs.readFileSync(editableCsv, 'utf8') !== csvExpected || await cdp.evaluate(`!!document.querySelector('.tab.active .tab-dot')`)); i++) await sleep(100);
    // 就地编辑的 10MiB 门槛不在这里验：夹具只有 23 字节，拿它的体积去比上限恒真，守不住任何东西。
    // 边界的进入 / 拒绝由 tests/ac-018-table-edit.test.ts 与 Rust 记录补丁引擎的单测（恰好 10MiB 与 +1 字节）守住；
    // 本项只验准入内的小文件能改、能存、行尾不变。
    const csvSaved = fs.readFileSync(editableCsv, 'utf8');
    check('CSV ≤10MiB 准入内的小文件单元格编辑保存且保持 CRLF', csvSaved === csvExpected
      && !await cdp.evaluate(`!!document.querySelector('.tab.active .tab-dot')`), { bytes: Buffer.byteLength(csvOriginal), saved: csvSaved });
    await closeAll();

    // 图片先旋转再放大；系统剪贴板仍须是原文件 2×1 的原始 RGBA，而非视图位图。
    const png = clipboardPng(), imageFile = path.join(dir, 'clipboard-source.png'); fs.writeFileSync(imageFile, png.bytes);
    await open(imageFile, 'png');
    await clickElement(cdp, `document.querySelector('.img-ctrl.img-rot')`);
    await clickElement(cdp, `[...document.querySelectorAll('.img-ctrl')].find(el=>el.textContent==='+')`);
    await clickElement(cdp, `document.querySelector('.img-copy')`);
    await waitFor(cdp, `(() => {const text=document.querySelector('.img-copy-status')?.textContent||'';return !!text&&text!=='复制中…';})()`, 30000);
    const copied = await cdp.evaluate(`window.__TAURI_INTERNALS__.invoke('clipboard_read_image')`);
    const copyStatus = await cdp.evaluate(`document.querySelector('.img-copy-status')?.textContent`);
    check('图片旋转缩放后复制原图 RGBA 字节', copyStatus === '已复制原图' && copied?.width === 2 && copied?.height === 1
      && copied?.rgba_b64 === png.rgba.toString('base64'), { copyStatus, copied, expectedRgbaB64: png.rgba.toString('base64') });
    await closeAll();

    const empty = path.join(dir, 'empty.txt'); fs.writeFileSync(empty, ''); await open(empty, 'txt'); check('空文本可打开', true);
    const readonly = path.join(dir, 'readonly.txt'); fs.writeFileSync(readonly, 'original readonly\n'); fs.chmodSync(readonly, 0o444);
    try {
      await open(readonly, 'txt');
      await cdp.evaluate(`[...document.querySelectorAll('.cm-content')].find(e=>e.offsetParent!==null)?.cmTile.view.focus()`);
      await cdp.send('Input.insertText', { text: '__READONLY_EDIT__' });
      await pressKey(cdp, 's', 'KeyS', 83, 2);
      await waitFor(cdp, `!!document.querySelector('.ov-mask')`, 10000);
      check('磁盘只读保存失败可见且保留脏内容', fs.readFileSync(readonly, 'utf8') === 'original readonly\n'
        && await cdp.evaluate(`!!document.querySelector('.tab.active .tab-dot')`));
      await dismissOverlay(cdp);
    } finally { fs.chmodSync(readonly, 0o666); }
    await pressKey(cdp, 's', 'KeyS', 83, 2);
    for (let i = 0; i < 40 && !fs.readFileSync(readonly, 'utf8').includes('__READONLY_EDIT__'); i++) await sleep(100);
    check('解除磁盘只读后原缓冲仍可保存', fs.readFileSync(readonly, 'utf8').includes('__READONLY_EDIT__'));
    const large = path.join(dir, 'oversize.txt'); fs.writeFileSync(large, 'large text\n'.repeat(1100000));
    const opener = spawn(EXE, [large], { stdio: 'ignore', windowsHide: true }); opener.unref();
    await waitFor(cdp, active(large)); await waitFor(cdp, `!!document.querySelector('.tv-row')`, 60000); check('超编辑上限降级流式查看', true);
    const broken = path.join(dir, 'broken.pdf'); fs.writeFileSync(broken, '%PDF-invalid');
    const bad = spawn(EXE, [broken], { stdio: 'ignore', windowsHide: true }); bad.unref();
    await waitFor(cdp, active(broken)); await waitFor(cdp, `!!document.querySelector('.pdf-err')`, 60000); check('损坏 PDF 显示错误及回退', true);
    await closeAll();
    // CLI 按既有契约过滤不存在路径；从最近打开记录重开被外部删除的文件。
    fs.unlinkSync(empty);
    await pressKey(cdp, 'p', 'KeyP', 80, 10);
    await waitFor(cdp, `!!document.querySelector('.cmd-input')`, 10000);
    await cdp.send('Input.insertText', { text: 'empty.txt' });
    await waitFor(cdp, `[...document.querySelectorAll('.cmd-item')].some(el=>el.textContent.includes('empty.txt'))`, 10000);
    await cdp.evaluate(`[...document.querySelectorAll('.cmd-item')].find(el=>el.textContent.includes('empty.txt')).click()`);
    await waitFor(cdp, `!!document.querySelector('.ov-mask')`, 30000);
    check('不存在路径错误可见且不留空标签', await cdp.evaluate(`document.querySelectorAll('.tab').length===0`));
    await dismissOverlay(cdp);
  }
  report.verdict = report.checks.length > 0 && report.checks.every(item => item.pass);
} catch (error) {
  report.errors.push(String(error.stack ?? error));
  if (cdp) report.debug = await cdp.evaluate(`({body:document.body.innerText.slice(-6000),active:document.activeElement?.tagName,keys:window.__releaseKeys,tabs:[...document.querySelectorAll('.tab')].map(e=>e.title)})`).catch(String);
}
finally { cdp?.close(); await killChild(child); fs.mkdirSync(path.dirname(output), { recursive: true }); fs.writeFileSync(output, JSON.stringify(report, null, 2)); }
console.log(JSON.stringify({ verdict: report.verdict, checks: report.checks.length, errors: report.errors })); process.exitCode = report.verdict ? 0 : 1;
