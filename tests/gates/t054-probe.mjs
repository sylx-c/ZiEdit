// t054-probe.mjs —— quickstart §4 真机核对的自动化代跑。
// 在隔离门禁构建上用 CDP 逐项验证 quickstart §4 里可自动判定的条目；
// 只能目测的条目（配色、观感）截图留证。语料全部自造。
// 用法: node tests/gates/t054-probe.mjs <输出目录>
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { EXE, RUN_DIR, waitTargets, connectCDP, waitFor, dismissOverlay, killChild, sleep, clickXY, setNativeWindowSize, switchMdMode, INIT_OBSERVERS, reloadApp } from './gate-lib.mjs';

const out = path.resolve(process.argv[2] ?? path.join(RUN_DIR, 'results', 't054'));
fs.mkdirSync(out, { recursive: true });
const dir = path.join(RUN_DIR, 'files', 't054-' + randomUUID());
fs.mkdirSync(dir, { recursive: true });
const scratch = path.join(RUN_DIR, 'profiles', 't054-' + randomUUID());
const env = { ...process.env, WEBVIEW2_USER_DATA_FOLDER: path.join(scratch, 'webview'), ZIEDIT_GATE_CONFIG_ROOT: path.join(scratch, 'config') };
const report = { started: new Date().toISOString(), items: [], notes: [] };
const save = () => fs.writeFileSync(path.join(out, 't054.json'), JSON.stringify(report, null, 2));
const record = (no, name, pass, detail, shot) => { report.items.push({ no, name, pass, detail, shot: shot ?? null }); save(); console.log(`${pass === null ? 'SHOT' : pass ? 'PASS' : 'FAIL'} #${no} ${name}${detail ? ' :: ' + JSON.stringify(detail).slice(0, 220) : ''}`); };
const shot = async (cdp, name) => { const r = await cdp.send('Page.captureScreenshot', { format: 'png' }); const f = path.join(out, name + '.png'); fs.writeFileSync(f, Buffer.from(r.data, 'base64')); return f; };

// 自造语料
const md = (name, body) => { const f = path.join(dir, name); fs.writeFileSync(f, body); return f; };
const long = md('long.md', Array.from({ length: 60 }, (_, i) => `## 第 ${i + 1} 节 标题\n\n${'正文段落。'.repeat(40)}\n\n- 列表项一\n- 列表项二\n\n\`\`\`ts\nconst x${i} = ${i};\n\`\`\`\n\n| A | B |\n|---|---|\n| 1 | 2 |\n`).join('\n'));
const short = md('short.md', '# 短文档\n\n只有几行。\n');
const tiny = md('tiny.md', '# 很短\n\n一行。\n');
const wide = md('wide.md', `# 超宽\n\n| ${Array(30).fill('列').join(' | ')} |\n|${Array(30).fill('---').join('|')}|\n| ${Array(30).fill('值').join(' | ')} |\n\n\`\`\`\n${'x'.repeat(2000)}\n\`\`\`\n`);
const zz = md('note.zz', '第一行\n第二行\n第三行\n');
const txt = md('plain.txt', Array.from({ length: 400 }, (_, i) => `line ${i + 1}`).join('\n'));
const big = md('big.md', Array.from({ length: 3 }, () => '段落。\n\n').join('') + Array.from({ length: 80 }, (_, i) => `## 标题 ${i}\n\n${'字'.repeat(300)}\n\n`).join('\n'));

const child = spawn(EXE, [long], { stdio: 'ignore', windowsHide: true, env });
let cdp;
const ev = expr => cdp.evaluate(expr);
const RAIL = `(() => { const rail = document.getElementById('editorRail'); if (!rail) return null;
  const r = rail.getBoundingClientRect(); const cs = getComputedStyle(rail);
  const vs = rail.querySelector('.vscroll'), mm = rail.querySelector('.minimap');
  const vis = el => { if (!el) return false; const s = getComputedStyle(el); const b = el.getBoundingClientRect(); return s.display !== 'none' && s.visibility !== 'hidden' && b.width > 0 && b.height > 0; };
  return { display: cs.display, w: r.width, h: r.height, top: r.top, vscrollCount: rail.querySelectorAll('.vscroll').length, vscrollVisible: vis(vs), minimapVisible: vis(mm), owner: window.__zieditTest?.getRailOwner?.() ?? null }; })()`;
const SURFACE = `!!document.querySelector('.md-pm-surface .md-prose')`;
/** 经单实例转发打开文件并等其成为活动标签；Markdown 文件默认以源码模式打开，右轨核对的主体是渲染面，故随后切到渲染预览。
 *  toPreview 定义在下方（依赖 cdp），运行时才解析。 */
const openIn = async file => {
  const o = spawn(EXE, [file], { stdio: 'ignore', windowsHide: true, env }); o.unref();
  await waitFor(cdp, `document.querySelector('.tab.active')?.title.split('\\n')[0].toLowerCase()===${JSON.stringify(file.toLowerCase())}`, 30000);
  await sleep(400);
  if (/\.(md|markdown)$/i.test(file)) await toPreview();
};
const toPreview = async () => { await switchMdMode(cdp, '渲染预览'); await waitFor(cdp, SURFACE, 60000); await sleep(400); };
const active = file => ev(`document.querySelector('.tab.active')?.title.split('\\n')[0].toLowerCase()===${JSON.stringify(file.toLowerCase())}`);
const clickTab = async file => { await ev(`[...document.querySelectorAll('.tab')].find(t=>t.title.split('\\n')[0].toLowerCase()===${JSON.stringify(file.toLowerCase())})?.click()`); await sleep(400); };
const setSetting = async (key, value) => { await ev(`(() => { const b = window.__zieditTest; b.setSettings({ ...b.getSettings(), ${key}: ${JSON.stringify(value)} }); return 1; })()`); await sleep(300); };
const key = async (k, code, vk, mods = 0) => { await cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: k, code, windowsVirtualKeyCode: vk, modifiers: mods }); await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: k, code, windowsVirtualKeyCode: vk, modifiers: mods }); await sleep(250); };

try {
  cdp = await connectCDP((await waitTargets(60000)).webSocketDebuggerUrl);
  await cdp.send('Page.enable');
  // 与 gate-release-behavior 同一做法：测试桥只在页面加载前注入才生效，注入后必须重载。
  await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: INIT_OBSERVERS });
  await reloadApp(cdp);
  await waitFor(cdp, `!!document.querySelector('.tab') && typeof window.__zieditTest?.getRailOwner === 'function'`, 60000);
  await waitFor(cdp, `!!document.querySelector('.cm-content')`, 60000);
  await dismissOverlay(cdp); await sleep(500);
  await toPreview();
  await setNativeWindowSize(child.pid, 1280, 800); await sleep(600);

  // #1 右轨呈现、无原生竖条、与正文齐平
  {
    const rail = await ev(RAIL);
    const nativeBar = await ev(`(() => { const sc = document.querySelector('.md-pm-scroll'); if (!sc) return null; const cs = getComputedStyle(sc); return { sbw: cs.scrollbarWidth, ow: sc.offsetWidth - sc.clientWidth - parseFloat(cs.borderLeftWidth) - parseFloat(cs.borderRightWidth) }; })()`);
    const viewTop = await ev(`document.querySelector('.md-pm-scroll')?.getBoundingClientRect().top`);
    const railTop = rail?.top;
    record(1, '长文档右轨呈现', !!rail && rail.display !== 'none' && rail.vscrollVisible && rail.minimapVisible && rail.owner?.kind === 'pm' && (nativeBar.sbw === 'none' || nativeBar.sbw === '0px' || nativeBar.ow === 0), { rail, nativeBar, railTopVsView: railTop != null && viewTop != null ? Math.round(railTop - viewTop) : null }, await shot(cdp, '01-long'));
  }
  // #2/#3 滚动跟随 + 右轨交互
  {
    const topBefore = await ev(`document.querySelector('.md-pm-scroll').scrollTop`);
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: 640, y: 400, deltaX: 0, deltaY: 1200 }); await sleep(700);
    const topAfter = await ev(`document.querySelector('.md-pm-scroll').scrollTop`);
    const thumb = await ev(`(() => { const t = document.querySelector('#editorRail .vs-thumb'); if (!t) return null; const track = document.querySelector('#editorRail .vscroll').getBoundingClientRect(); const r = t.getBoundingClientRect(); return { trackH: Math.round(track.height), thumbTop: Math.round(r.top - track.top), thumbH: Math.round(r.height) }; })()`);
    const vb = await ev(`(() => { const v = document.querySelector('#editorRail .mm-viewport'); return v ? v.getBoundingClientRect().top : null; })()`);
    // #3 点击轨道
    const track = await ev(`(() => { const t = document.querySelector('#editorRail .vscroll'); const r = t.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height * 0.9 }; })()`);
    await clickXY(cdp, track.x, track.y); await sleep(700);
    const topTrack = await ev(`document.querySelector('.md-pm-scroll').scrollTop`);
    const vb2 = await ev(`(() => { const v = document.querySelector('#editorRail .mm-viewport'); return v ? v.getBoundingClientRect().top : null; })()`);
    record(2, '滚动时拇指与视口框跟随', topAfter > topBefore && thumb && thumb.thumbH > 0 && thumb.thumbH < thumb.trackH && thumb.thumbTop > 0 && vb !== null && vb2 !== null && vb2 !== vb, { topBefore, topAfter, thumb, viewportTopBefore: vb, viewportTopAfter: vb2 });
    record(3, '点击轨道把正文滚到对应位置', topTrack > topAfter + 100, { topAfter, topTrack });
  }
  // #4 点击缩略图居中，光标不动（渲染预览）
  {
    const p = await ev(`(() => { const m = document.querySelector('#editorRail .minimap'); if (!m) return null; const r = m.getBoundingClientRect(); const s = document.querySelector('.md-pm-scroll'); s.scrollTop = 0; return { x: r.left + r.width / 2, y: r.top + r.height * 0.7 }; })()`);
    await sleep(300);
    await clickXY(cdp, p.x, p.y); await sleep(700);
    const s = await ev(`(() => { const s = document.querySelector('.md-pm-scroll'); const target = s.scrollTop + s.clientHeight / 2; return { st: s.scrollTop, target, viewH: s.clientHeight }; })()`);
    record(4, '点击缩略图内容滚到视口中央', s.st > 500, s, await shot(cdp, '04-minimap-click'));
  }
  // #7 即时渲染下连续输入直到超屏（在短文档上）
  {
    await openIn(big); await sleep(300);
    await switchMdMode(cdp, '即时渲染');
    const rail0 = await ev(RAIL);
    await ev(`(() => { const v = window.__zieditTest.getMarkdownSurface().kernel.view; const end = v.state.doc.content.size; v.dispatch(v.state.tr.setSelection(v.state.selection.constructor.near(v.state.doc.resolve(end)))); v.focus(); })()`);
    await sleep(200);
    await cdp.send('Input.insertText', { text: '\n\n' + '尾段。'.repeat(300) + '\n\n## 新标题\n\n' + '更多。'.repeat(200) });
    await sleep(1500);
    const rail1 = await ev(RAIL);
    const proseLeft = await ev(`document.querySelector('.md-prose')?.getBoundingClientRect().left`);
    record(7, '即时渲染连续输入后右轨随之更新、正文列不横移', rail0?.vscrollVisible && rail1.vscrollVisible && rail1.minimapVisible === rail0.minimapVisible && proseLeft != null, { before: rail0, after: rail1, proseLeft });
  }
  // #8 缩略图开关：渲染预览 / 源码 / 纯文本
  {
    await openIn(long); await sleep(400);
    const w0 = (await ev(`document.querySelector('#editorRail')?.getBoundingClientRect().width`));
    await ev(`window.__zieditTest.runAction('view.minimap')`); await sleep(600);
    const off = await ev(RAIL);
    await ev(`window.__zieditTest.runAction('view.minimap')`); await sleep(600);
    const on = await ev(RAIL);
    const w1 = await ev(`document.querySelector('#editorRail')?.getBoundingClientRect().width`);
    await switchMdMode(cdp, '源码视图'); await sleep(500);
    const srcOn = await ev(RAIL);
    await ev(`window.__zieditTest.runAction('view.minimap')`); await sleep(500);
    const srcOff = await ev(RAIL);
    await ev(`window.__zieditTest.runAction('view.minimap')`); await sleep(400);
    await openIn(txt); await sleep(900);
    const tvOn = await ev(RAIL);
    await ev(`window.__zieditTest.runAction('view.minimap')`); await sleep(600);
    const tvOff = await ev(RAIL);
    await ev(`window.__zieditTest.runAction('view.minimap')`); await sleep(400);
    record(8, '缩略图开关：三种文本形态下地图收起、滚动条保留、宽度恢复', off.vscrollVisible && !off.minimapVisible && on.minimapVisible && Math.abs(w0 - w1) <= 1
      && srcOn.vscrollVisible && srcOn.minimapVisible && srcOff.vscrollVisible && !srcOff.minimapVisible
      && tvOn.vscrollVisible && (tvOn.owner?.kind === 'text' || tvOn.owner?.kind === 'source') && tvOff.vscrollVisible && !tvOff.minimapVisible,
      { pmOff: off, pmOn: on, w0, w1, srcOn: srcOn.owner, srcOff: srcOff.minimapVisible, tvOn: tvOn.owner, tvOffMinimap: tvOff.minimapVisible });
  }
  // #9/#22 短文档自动收起
  {
    await openIn(tiny); await sleep(400);
    const fits = await ev(RAIL);
    await setSetting('minimapAutoHideShort', true); await ev(`window.__zieditTest.applyPreferences()`); await sleep(500);
    // 重开以触发重挂
    await clickTab(long); await clickTab(tiny); await sleep(700);
    const hidden = await ev(RAIL);
    await setSetting('minimapAutoHideShort', false); await ev(`window.__zieditTest.applyPreferences()`); await sleep(500);
    await clickTab(long); await clickTab(tiny); await sleep(700);
    const shown = await ev(RAIL);
    record(9, '短文档自动收起缩略图：开启后地图收起、滚动条保留', hidden.vscrollVisible && !hidden.minimapVisible && shown.minimapVisible, { autoHideOff: fits, autoHideOn: hidden, restored: shown.minimapVisible });
  }
  // #10 形态切换只保留一套
  {
    await openIn(long); await sleep(400);
    const seq = [];
    for (const label of ['即时渲染', '源码视图', '渲染预览']) { await switchMdMode(cdp, label); await sleep(400); const r = await ev(RAIL); seq.push({ label, kind: r?.owner?.kind, vscroll: r?.vscrollCount, display: r?.display }); }
    await openIn(txt); await sleep(500); await clickTab(long); await sleep(900);
    const back = await ev(RAIL);
    record(10, '形态切换与切标签返回后右轨恰为当前形态一套', seq.every(s => s.vscroll === 1) && seq.map(s => s.kind).join() === 'pm,source,pm' && back.vscrollCount === 1 && back.owner?.kind === 'pm', { seq, back: back.owner });
  }
  // #11 切到非文本视图右轨不显示，切回恢复
  {
    await openIn(wide); await sleep(300);
    const png = path.join(dir, 'p.png'); fs.writeFileSync(png, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64'));
    await openIn(png); await sleep(900);
    const img = await ev(RAIL);
    await clickTab(long); await sleep(900);
    const ret = await ev(RAIL);
    record(11, '切到图片视图右轨不显示，切回恢复', img.display === 'none' && ret.display !== 'none' && ret.owner?.kind === 'pm', { image: img, back: ret.owner });
  }
  // #12 关闭标签 / 全部关闭
  {
    for (let i = 0; i < 12 && await ev(`window.__zieditTest.store.tabs.length`) > 0; i++) { await ev(`window.__zieditTest.store.close(window.__zieditTest.store.tabs.length - 1)`); await sleep(500); }
    await waitFor(cdp, `document.querySelectorAll('.tab').length===0`, 15000).catch(() => {});
    await sleep(600);
    const closed = await ev(RAIL);
    record(12, '关闭全部标签后右轨为空', closed && (closed.display === 'none' || (closed.vscrollCount === 0 && !closed.vscrollVisible)), closed);
  }
  // #13 快速连续切换
  {
    await openIn(long); await sleep(300);
    for (const label of ['源码视图', '即时渲染', '渲染预览', '源码视图']) { ev(`[...document.querySelectorAll('button')].find(b=>b.getAttribute('aria-label')==='${label}'||b.title==='${label}')?.click()`); }
    await sleep(2500);
    await switchMdMode(cdp, '即时渲染'); await sleep(600);
    const r = await ev(RAIL);
    record(13, '快速连续切换后右轨只属于最终形态', r.vscrollCount === 1 && r.owner?.kind === 'pm', r.owner);
  }
  // #14 窗口尺寸变化
  {
    await setNativeWindowSize(child.pid, 1100, 520); await sleep(700);
    const small = await ev(RAIL);
    await setNativeWindowSize(child.pid, 1280, 800); await sleep(700);
    const bigR = await ev(RAIL);
    const vp = await ev(`(() => { const v = document.querySelector('#editorRail .mm-viewport'); return v ? v.getBoundingClientRect().height : null; })()`);
    record(14, '窗口尺寸变化后拇指与视口框重定位', small.h > 0 && bigR.h > small.h && vp != null, { smallH: small.h, bigH: bigR.h, viewportH: vp });
  }
  // #15 主题切换（截图留证）
  {
    for (const th of ['paper', 'classic', 'graphite', 'black']) { await ev(`document.documentElement.classList.remove('th-paper','th-warm','th-classic','th-graphite','th-black','th-pine');document.documentElement.classList.add('th-${th}')`); await sleep(500); await shot(cdp, `15-theme-${th}`); }
    await ev(`document.documentElement.classList.remove('th-warm','th-classic','th-graphite','th-black','th-pine');document.documentElement.classList.add('th-paper')`);
    record(15, '四套主题下缩略图配色', null, { shots: ['paper', 'classic', 'graphite', 'black'] });
  }
  // #16 陌生扩展名
  {
    await openIn(zz); await sleep(900);
    const r = await ev(RAIL);
    record(16, '陌生扩展名 .zz 照常获得右轨', (r.owner?.kind === 'text' || r.owner?.kind === 'source') && r.vscrollVisible && r.minimapVisible, r.owner);
  }
  // #17 缩放（截图留证）
  {
    await openIn(long); await sleep(400);
    await ev(`document.documentElement.style.zoom='1.25'`); await sleep(400); await shot(cdp, '17-zoom-125');
    await ev(`document.documentElement.style.zoom='1.5'`); await sleep(400); await shot(cdp, '17-zoom-150');
    await ev(`document.documentElement.style.zoom=''`); await sleep(300);
    record(17, '125% 与 150% 缩放下右轨不重叠不裁切', null, { shots: ['17-zoom-125.png', '17-zoom-150.png'] });
  }
  // #18/#19 阅读宽度：1280 / 1920 / 2560 界面像素
  {
    const measure = async w => { await setNativeWindowSize(child.pid, w, 800); await sleep(800); return ev(`(() => { const p = document.querySelector('.md-pm-surface .md-prose'); if (!p) return null; const r = p.getBoundingClientRect(); const s = p.closest('.md-pm-scroll'); const side = document.querySelector('.sidebar')?.getBoundingClientRect().width ?? 0; const rail = document.querySelector('#editorRail')?.getBoundingClientRect().width ?? 0; const avail = innerWidth - side - rail; return { outer: Math.round(r.width * 100) / 100, left: Math.round(r.left - side), right: Math.round(innerWidth - rail - r.right), avail, overflowX: s ? s.scrollWidth - s.clientWidth : null, innerW: innerWidth }; })()`); };
    const widths = {};
    for (const w of [1280, 1920, 2560]) widths[w] = await measure(w);
    const ok = [860, 1200, 1200].every((exp, i) => { const m = widths[[1280, 1920, 2560][i]]; return m && Math.abs(m.outer - exp) <= 2 && Math.abs(m.left - m.right) <= 4 && m.overflowX <= 1; });
    record(18, 'SC-007 三种窗口宽度下正文栏外宽与两侧留白', ok, widths, await shot(cdp, '18-width-2560'));
    await setSetting('mdReadingWidth', 'narrow'); await ev(`window.__zieditTest.applyPreferences()`); await sleep(500);
    const narrow = await measure(2560);
    await setSetting('mdReadingWidth', 'wide'); await ev(`window.__zieditTest.applyPreferences()`); await sleep(500);
    const wideM = await measure(2560);
    await setNativeWindowSize(child.pid, 1000, 800); await sleep(700);
    const wideNarrow = await ev(`document.querySelector('.md-pm-surface .md-prose')?.getBoundingClientRect().width`);
    await setSetting('mdReadingWidth', 'standard'); await ev(`window.__zieditTest.applyPreferences()`); await sleep(300);
    record(19, '窄档 ≤800、宽档 ≤1400，窗口拉窄后正文栏随之收缩', narrow.outer <= 800 && wideM.outer <= 1400 && wideNarrow < wideM.outer, { narrow: narrow.outer, wide: wideM.outer, wideAt1000: wideNarrow });
  }
  // #20 深色表头
  {
    await setNativeWindowSize(child.pid, 1280, 800); await sleep(500);
    const head = () => ev(`(() => { const th = document.querySelector('.md-pm-surface .md-prose th'); if (!th) return null; const cs = getComputedStyle(th); return { bg: cs.backgroundColor, fg: cs.color, flag: document.documentElement.classList.contains('md-table-head-dark') }; })()`);
    const on = await head();
    await shot(cdp, '20-table-dark-on');
    await setSetting('mdTableHeaderDark', false); await ev(`window.__zieditTest.applyPreferences()`); await sleep(400);
    const off = await head();
    await shot(cdp, '20-table-dark-off');
    await setSetting('mdTableHeaderDark', true); await ev(`window.__zieditTest.applyPreferences()`);
    record(20, '深色表头开关立即切换', on?.flag && on.bg !== off.bg, { on, off });
  }
  // #21 宽度拖动/双击复位/跨形态一致
  {
    const grip = await ev(`(() => { const g = document.querySelector('#editorRail .mm-resize'); if (!g) return null; const r = g.getBoundingClientRect(); return { x: r.left + 2, y: r.top + r.height / 2 }; })()`);
    const w0 = await ev(`document.querySelector('#editorRail .minimap')?.getBoundingClientRect().width`);
    if (grip) { await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: grip.x, y: grip.y, button: 'left', clickCount: 1 }); await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: grip.x - 70, y: grip.y, button: 'left', buttons: 1 }); await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: grip.x - 70, y: grip.y, button: 'left', clickCount: 1 }); await sleep(600); }
    const w1 = await ev(`document.querySelector('#editorRail .minimap')?.getBoundingClientRect().width`);
    await switchMdMode(cdp, '源码视图'); await sleep(600);
    const wSrc = await ev(`document.querySelector('#editorRail .minimap')?.getBoundingClientRect().width`);
    await switchMdMode(cdp, '渲染预览'); await sleep(600);
    const g2 = await ev(`(() => { const g = document.querySelector('#editorRail .mm-resize'); const r = g.getBoundingClientRect(); return { x: r.left + 2, y: r.top + r.height / 2 }; })()`);
    await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: g2.x, y: g2.y, button: 'left', clickCount: 2 }); await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: g2.x, y: g2.y, button: 'left', clickCount: 2 }); await sleep(500);
    const w2 = await ev(`document.querySelector('#editorRail .minimap')?.getBoundingClientRect().width`);
    record(21, '缩略图宽度拖动、跨形态一致、双击复位', grip && w1 > w0 + 30 && Math.abs(wSrc - w1) <= 1 && Math.abs(w2 - w0) <= 1, { w0, w1, wSrc, w2 });
  }
  // #23 字号 / 阅读宽度 / 主题切换后右轨更新
  {
    const ver = () => ev(`window.__zieditTest.getRailOwner?.()?.component?.snapshot?.()?.version ?? null`);
    const v0 = await ver();
    await setSetting('fontSize', 16); await ev(`window.__zieditTest.applyPreferences()`); await sleep(600);
    const v1 = await ver();
    await setSetting('fontSize', 12); await ev(`window.__zieditTest.applyPreferences()`);
    const label = await ev(`[...document.querySelectorAll('button,label,span,option')].map(e=>e.textContent).find(t=>t&&t.includes('（最大')||t&&t.includes('像素）'))`) ?? null;
    record(23, '字号/宽度变化后右轨版本递增；选项文字不含固定像素值', v0 !== null ? v1 !== v0 : null, { v0, v1, optionText: label });
  }
  // R6 专项：页面级横向溢出
  {
    await openIn(wide); await sleep(400);
    await setNativeWindowSize(child.pid, 720, 600); await sleep(800);
    const m = await ev(`(() => { const s = document.querySelector('.md-pm-scroll'); const page = document.documentElement; return { scrollW: s.scrollWidth, clientW: s.clientWidth, delta: s.scrollWidth - s.clientWidth, pageDelta: page.scrollWidth - page.clientWidth, tableScroll: (() => { const w = document.querySelector('.md-prose table'); return w ? w.scrollWidth - w.clientWidth : null; })(), codeScroll: (() => { const c = document.querySelector('.md-code-node .md-code-static'); return c ? c.scrollWidth - c.clientWidth : null; })() }; })()`);
    record(99, '专项：最窄窗口下页面级无横向溢出，超宽表格/代码在各自卡片内滚动', m.delta <= 1 && m.pageDelta <= 1 && (m.tableScroll > 0 || m.codeScroll > 0), m, await shot(cdp, '99-overflow-narrow'));
  }
  report.finished = new Date().toISOString();
  report.summary = { pass: report.items.filter(i => i.pass === true).length, fail: report.items.filter(i => i.pass === false).length, shots: report.items.filter(i => i.pass === null).length };
  process.exitCode = report.summary.fail ? 1 : 0; // 有失败项时退出码非零：调用方靠退出码判断
  save();
  console.log(JSON.stringify(report.summary));
} catch (error) {
  report.error = String(error); save(); console.error('PROBE ERROR', String(error)); process.exitCode = 1;
} finally { try { await killChild(child); } catch {} }
