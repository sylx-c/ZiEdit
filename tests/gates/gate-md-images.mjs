// gate-md-images.mjs — Markdown 本地图片真实渲染门禁（原生 WebView2，非 jsdom）。
// 覆盖：普通相对路径 / 中文与空格（原始<>与URL编码）/ %与#编码 / 绝对路径 / 引用式 /
//       表格内图片 / 文档目录外 ../ / 查询串 / SVG / 懒加载底部图 / 缺失图降级。
// 断言：除缺失图外全部 naturalWidth>0（真实解码）、无其它破图、加载地址仅走 zasset 协议。
// 统一 PM 面按节点挂载图片，没有旧 IR 的离屏块卸载；仍逐屏滚动采集，核对滚动/编辑/形态往返不破坏授权地址。
// 用法：node tests/gates/gate-md-images.mjs [output.json]
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { EXE, RUN_DIR, REPO_ROOT, connectCDP, reloadApp, waitTargets, waitFor, switchMdMode, dismissOverlay, killChild, sleep, clickFocus, INIT_OBSERVERS } from './gate-lib.mjs';
import { mergeImageRecord, imageRecordSettled } from './gate-criteria.mjs';

const corpus = path.join(RUN_DIR, 'image-corpus'), assets = path.join(corpus, 'assets');
fs.mkdirSync(assets, { recursive: true });
const copy = (from, to) => fs.copyFileSync(path.join(REPO_ROOT, 'src-tauri/icons', from), to);
copy('128x128.png', path.join(assets, 'normal.png'));
copy('128x128@2x.png', path.join(assets, '中文 空格.png'));
copy('64x64.png', path.join(assets, '100%#tag.png'));
copy('Square284x284Logo.png', path.join(assets, 'big.png'));
copy('32x32.png', path.join(RUN_DIR, 'outside.png')); // 文档目录外但存在：会话内授权放行，应可显示
fs.writeFileSync(path.join(assets, 'vector.svg'), '<svg xmlns="http://www.w3.org/2000/svg" width="48" height="48"><rect width="48" height="48" fill="#3a7"/></svg>');
const absolute = path.join(assets, 'normal.png').replace(/\\/g, '/');
const filler = Array.from({ length: 60 }, (_, i) => `Paragraph ${i}: 填充行用于拉开文档高度，验证底部图片懒加载。`).join('\n\n');
const md = [
  '# 图片原生验证', '',
  '![普通](assets/normal.png)', '',
  '![中文原始](<assets/中文 空格.png>)', '', // markdown-it 规范化为编码 URL，授权前再解码为实际路径
  '![中文编码](assets/%E4%B8%AD%E6%96%87%20%E7%A9%BA%E6%A0%BC.png)', '',
  '![百分井号](assets/100%25%23tag.png)', '',
  `![绝对路径](${absolute})`, '',
  '![引用式][logo]', '',
  '| 列 |', '| --- |', '| ![表内](assets/normal.png) |', '',
  '![文档外](../outside.png)', '',
  '![查询串](assets/normal.png?ver=1)', '',
  '![矢量](assets/vector.svg)', '',
  '![大图](assets/big.png)', '',
  filler, '',
  '![底部](assets/normal.png)', '',
  '![missing-alt](assets/missing.png)', '',
  '[logo]: assets/normal.png', '',
].join('\n');
const mdPath = path.join(corpus, 'images.md');
fs.writeFileSync(mdPath, md, 'utf8');
// 原始中文写法与编码写法指向同一文件；编码项覆盖两种写法的加载断言，原始写法另由全局破图检查兜底。
const EXPECT = ['assets/normal.png', 'assets/%E4%B8%AD%E6%96%87%20%E7%A9%BA%E6%A0%BC.png',
  'assets/100%25%23tag.png', absolute, '../outside.png', 'assets/normal.png?ver=1', 'assets/vector.svg', 'assets/big.png'];
const MISSING = 'assets/missing.png';
const MODES = [
  ['preview', '渲染预览', 'md'],
  ['wysiwyg', '即时渲染', 'wysiwyg'],
];
const norm = s => String(s || '').replace(/\\/g, '/');
// loading：NodeView 的加载态（data-loading）。broken 指加载已结束、没有 src 属性却留下失败文案（授权解析为空的路径）——
// 加载中时状态栏同样有文字（「加载中…」），不排除加载态就会把「还在加载」当成「已标破图」。
const collectExpr = sel => '(() => { const root = document.querySelector(' + JSON.stringify(sel) + '); if (!root) return null;'
  + " return [...root.querySelectorAll('.md-image-node')].map(box => { const img=box.querySelector('img'), status=box.querySelector('.md-image-status')?.textContent || '';"
  + " return { src: img?.dataset.src || '', current: img?.currentSrc || img?.src || '', complete: img?.complete || false, w: img?.naturalWidth || 0, h: img?.naturalHeight || 0,"
  + " loading: box.dataset.loading === 'true', broken: !img?.hasAttribute('src') && !!status && box.dataset.loading !== 'true', status }; }); })()";

const output = process.argv[2] || path.join(RUN_DIR, 'results', 'md-images.json');
const child = spawn(EXE, [mdPath], { stdio: 'ignore', windowsHide: true,
  env: { ...process.env, WEBVIEW2_USER_DATA_FOLDER: path.join(RUN_DIR, 'profiles/md-images-' + Date.now()),ZIEDIT_GATE_CONFIG_ROOT: path.join(RUN_DIR, 'profiles/md-images-config') } });
const report = { exe: EXE, corpus: mdPath, modes: [], extra: [], verdict: false };
let cdp;
try {
  cdp = await connectCDP((await waitTargets(60000)).webSocketDebuggerUrl);
  await cdp.send('Page.enable'); await cdp.send('Runtime.enable');
  await cdp.send('Page.addScriptToEvaluateOnNewDocument',{source:INIT_OBSERVERS});
  await reloadApp(cdp);
  await waitFor(cdp, "!!document.querySelector('.cm-content,.md-pm-surface .md-prose')", 180000);
  await dismissOverlay(cdp); await waitFor(cdp,`!!window.__zieditTest?.getMarkdownSurface`,30000);
  for (const [mode, label, pmMode] of MODES) {
    const contentSel = '.md-pm-surface', scrollerSel = '.md-pm-scroll';
    const ready = `window.__zieditTest?.getMarkdownSurface?.()?.kernel?.mode===${JSON.stringify(pmMode)} && !!document.querySelector('.md-pm-surface .md-prose')`;
    if (!await cdp.evaluate(ready)) await switchMdMode(cdp, label);
    await waitFor(cdp, ready, 180000);
    // 等 DOM 稳定：连续 5×200ms 同一 PM 面在场才继续。
    for (let stable = 0; stable < 5; ) {
      await sleep(200);
      if (await cdp.evaluate(ready).catch(() => false)) stable++;
      else stable = 0;
    }
    const seen = new Map(); // key=源码地址；合并规则见 gate-criteria.mjs 的 mergeImageRecord
    const collect = async () => { for (const record of (await cdp.evaluate(collectExpr(contentSel))) ?? []) mergeImageRecord(seen, record); };
    const setTop = y => cdp.evaluate('(() => { const sc = document.querySelector(' + JSON.stringify(scrollerSel) + '); if (sc) sc.scrollTop = ' + y + '; return sc ? sc.scrollTop : -1; })()');
    const geo = await cdp.evaluate('(() => { const sc = document.querySelector(' + JSON.stringify(scrollerSel) + '); return sc ? { h: sc.scrollHeight, step: Math.max(200, sc.clientHeight * 0.8) } : null; })()');
    if (!geo) throw new Error('scroller missing: ' + mode);
    for (let y = 0; y <= geo.h + geo.step; y += geo.step) { await setTop(Math.round(y)); await sleep(100); await collect(); }
    await setTop(0); await sleep(400); await collect();
    // 缺失图要等到终态才算数：节点一挂出来就有 src 记录，但失败文案要等授权解析落空后才出现。
    const satisfied = () => {
      const loaded = new Set([...seen.values()].filter(i => i.w > 0).map(i => norm(i.src)));
      const missing = seen.get(MISSING);
      return EXPECT.every(e => loaded.has(norm(e))) && !!missing && imageRecordSettled(missing);
    };
    const t0 = Date.now();
    while (!satisfied() && Date.now() - t0 < 20000) { await sleep(500); await collect(); }
    const imgs = [...seen.values()];
    const failures = [];
    for (const e of EXPECT) {
      const i = seen.get(norm(e));
      if (!i) failures.push('no img element: ' + e);
      else if (!(i.w > 0 && i.h > 0)) failures.push('not decoded: ' + e + ' ' + JSON.stringify(i));
      else if (!/^http:\/\/zasset\.localhost\//.test(i.current)) failures.push('unexpected protocol: ' + e + ' -> ' + i.current);
    }
    for (const i of imgs) { // 全局破图检查：任何非缺失图源码加载完成却解码失败都算缺陷
      if (i.src && norm(i.src) !== MISSING && i.complete && i.w === 0) failures.push('broken image: ' + i.src + ' ' + JSON.stringify(i));
    }
    const missing = seen.get(MISSING);
    if (missing && missing.w > 0) failures.push('missing image unexpectedly decoded');
    // 只认终态上的破图 / 降级标记：加载中的「加载中…」不算
    const missingMarked = !!(missing && imageRecordSettled(missing) && (missing.broken || missing.status || (missing.complete && missing.w === 0)));
    if (!missingMarked) failures.push('missing image has no broken/fallback marker: ' + JSON.stringify(missing));
    report.modes.push({ mode, verdict: failures.length === 0, failures, imgs });
    console.log(mode, failures.length === 0 ? 'PASS' : 'FAIL', failures.join(' | '));
  }
  // 回归 1：即时渲染下真实键入后，已挂载图片不应破图（PM 更新不能把授权地址洗成空 src）
  await switchMdMode(cdp,'即时渲染');
  await clickFocus(cdp,null,'.md-pm-surface .md-prose');
  await cdp.send('Input.insertText', { text: 'Z' });
  await sleep(800);
  const afterEdit = await cdp.evaluate(collectExpr('.md-pm-surface')) || [];
  const editBad = afterEdit.filter(i => i.src && norm(i.src) !== MISSING && i.complete && i.w === 0);
  const editOk = editBad.length === 0 && afterEdit.some(i => norm(i.src) === 'assets/normal.png' && i.w > 0);
  report.extra.push({ check: 'pm-edit-images', pass: editOk, bad: editBad });
  console.log('pm-edit-images', editOk ? 'PASS' : 'FAIL', JSON.stringify(editBad));
  // 回归 2：即时渲染 → 渲染预览原地往返后，图片节点与已授权加载保持
  await switchMdMode(cdp, '渲染预览');
  await waitFor(cdp, `window.__zieditTest?.getMarkdownSurface?.()?.kernel?.mode==='md' && !!document.querySelector('.md-pm-surface .md-prose')`, 180000);
  await sleep(1000);
  const back = await cdp.evaluate(collectExpr('.md-pm-surface')) || [];
  const backMissing = EXPECT.filter(e => !back.some(i => norm(i.src) === norm(e) && i.w > 0));
  report.extra.push({ check: 'roundtrip-preview', pass: backMissing.length === 0, notLoaded: backMissing });
  console.log('roundtrip-preview', backMissing.length === 0 ? 'PASS' : 'FAIL', backMissing.join(','));
  report.verdict = report.modes.every(m => m.verdict) && report.extra.every(x => x.pass);
} catch (e) { report.error = String(e); console.error(e); }
finally { await cdp?.close(); await killChild(child); }
fs.mkdirSync(path.dirname(output), { recursive: true });
fs.writeFileSync(output, JSON.stringify(report, null, 2));
console.log(JSON.stringify({ verdict: report.verdict, output }));
if (!report.verdict) process.exit(1);
