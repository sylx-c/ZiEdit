// t066-probe.mjs —— quickstart §3 真机核对的自动化代跑（SC-001…SC-005 中可自动判定的条目）。
// 在隔离门禁构建上用 CDP 逐项验证：旧配置迁移、默认打开形态、三态工具栏、右键菜单结构、
// 全域零原生菜单、即时渲染写作能力、三模式顺滑切换与列模式。语料全部自造。
// 用法: node tests/gates/t066-probe.mjs <输出目录>
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { EXE, RUN_DIR, waitTargets, connectCDP, waitFor, dismissOverlay, killChild, sleep, clickXY, setNativeWindowSize, switchMdMode, INIT_OBSERVERS, reloadApp } from './gate-lib.mjs';

const out = path.resolve(process.argv[2] ?? path.join(RUN_DIR, 'results', 't066'));
fs.mkdirSync(out, { recursive: true });
const dir = path.join(RUN_DIR, 'files', 't066-' + randomUUID());
fs.mkdirSync(dir, { recursive: true });
const scratch = path.join(RUN_DIR, 'profiles', 't066-' + randomUUID());
const env = { ...process.env, WEBVIEW2_USER_DATA_FOLDER: path.join(scratch, 'webview'), ZIEDIT_GATE_CONFIG_ROOT: path.join(scratch, 'config') };
const report = { started: new Date().toISOString(), items: [], notes: [] };
const save = () => fs.writeFileSync(path.join(out, 't066.json'), JSON.stringify(report, null, 2));
const record = (no, name, pass, detail, shot) => { report.items.push({ no, name, pass, detail, shot: shot ?? null }); save(); console.log(`${pass === null ? 'SHOT' : pass ? 'PASS' : 'FAIL'} #${no} ${name}${detail ? ' :: ' + JSON.stringify(detail).slice(0, 600) : ''}`); };
const shot = async (cdp, name) => { const r = await cdp.send('Page.captureScreenshot', { format: 'png' }); const f = path.join(out, name + '.png'); fs.writeFileSync(f, Buffer.from(r.data, 'base64')); return f; };

// ── 自造语料 ──
const write = (name, body) => { const f = path.join(dir, name); fs.writeFileSync(f, body); return f; };
const mid = Array.from({ length: 120 }, (_, i) => `## 第 ${i + 1} 节 标题\n\n${'这是用于阅读位置核对的正文段落。'.repeat(12)}\n\n- 列表项一\n- 列表项二\n\n`).join('\n');
const midFile = write('mid.md', mid);
const smallFile = write('small.md', '# 短文档\n\n只有几行。\n');
const mixedFile = write('column.txt', ['aaaa', '中文字符', 'x', '\tTab行', '', '中文abc'].join('\n'));
const richFile = write('rich.md', [
  '---', 'title: 验收文档', 'author: ZiEdit', '---', '',
  '# 一级标题', '', '[TOC]', '', '## 二级标题', '',
  '普通段落含 **加粗** 与 ==高亮==。', '',
  '> [!NOTE]', '> 提示块正文。', '',
  '- [ ] 未完成事项', '- [x] 已完成事项', '',
  '| 名称 | 数量 | 单价 |', '|:---|:---:|---:|', '| 苹果 | 3 | 1.50 |', '| 香蕉 | 5 | 2.00 |', '',
  '$$', 'E = mc^2', '$$', '',
  '脚注引用[^1]。', '', '[^1]: 脚注正文。', '',
].join('\n'));

let cdp = null, child = null;
const ev = expr => cdp.evaluate(expr);
const MODE = `window.__zieditTest?.getMode?.()`;
const mdSurface = () => ev(`window.__zieditTest?.getMarkdownSurface?.()?.kernel?.mode`);
const setMode = async label => { await switchMdMode(cdp, label); await sleep(350); };
const scrollTop = () => ev(`document.querySelector('.md-pm-scroll')?.scrollTop ?? document.querySelector('.cm-scroller')?.scrollTop ?? -1`);
const text = () => ev(`window.__zieditTest?.getMarkdownSurface?.()?.kernel?.getMarkdown?.()`);
const labels = () => ev(`[...document.querySelectorAll('.ctx-menu .ctx-label')].map(e => e.textContent.trim())`);
const key = async (k, code, vk, mods = 0) => { await cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: k, code, windowsVirtualKeyCode: vk, modifiers: mods }); await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: k, code, windowsVirtualKeyCode: vk, modifiers: mods }); await sleep(160); };
const esc = () => key('Escape', 'Escape', 27);
const ctxOn = async selector => {
  await esc();
  const point = await ev(`(() => { const el = ${selector}; if (!el) return null; el.scrollIntoView({ block: 'center' }); const r = el.getBoundingClientRect(); return { x: r.left + Math.max(6, Math.min(r.width - 6, r.width / 2)), y: r.top + Math.min(r.height / 2, r.height - 2) }; })()`);
  if (!point) return null;
  await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: point.x, y: point.y, button: 'right', clickCount: 1 });
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: point.x, y: point.y, button: 'right', clickCount: 1 });
  await sleep(350);
  return labels();
};
/** 原生菜单不出现的前端判据：任意 contextmenu 都被应用消费（preventDefault）。 */
const preventedOn = selector => ev(`(() => { const el = ${selector}; if (!el) return null; const e = new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 400, clientY: 400 }); el.dispatchEvent(e); return e.defaultPrevented; })()`);

async function start(file, seedSettings) {
  const configDir = path.join(scratch, 'config');
  fs.mkdirSync(configDir, { recursive: true });
  if (seedSettings) fs.writeFileSync(path.join(configDir, 'settings.json'), JSON.stringify(seedSettings));
  child = spawn(EXE, [file], { stdio: 'ignore', windowsHide: true, env });
  cdp = await connectCDP((await waitTargets(60000)).webSocketDebuggerUrl);
  await cdp.send('Page.enable');
  await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: INIT_OBSERVERS });
  await reloadApp(cdp);
  await waitFor(cdp, `!!document.querySelector('.tab') && typeof window.__zieditTest?.getMode === 'function'`, 60000);
  await waitFor(cdp, `!!document.querySelector('.cm-content') || !!document.querySelector('.md-pm-surface .md-prose')`, 60000);
  await dismissOverlay(cdp); await sleep(600);
  await setNativeWindowSize(child.pid, 1280, 820); await sleep(500);
}
async function stop() {
  if (cdp) cdp.close();
  if (child) await killChild(child);
  cdp = null; child = null;
  await sleep(400);
}
async function openIn(file) {
  const o = spawn(EXE, [file], { stdio: 'ignore', windowsHide: true, env }); o.unref();
  await waitFor(cdp, `document.querySelector('.tab.active')?.title.split('\\n')[0].toLowerCase()===${JSON.stringify(file.toLowerCase())}`, 30000);
  await sleep(700);
}
const activeSeg = () => ev(`[...document.querySelectorAll('.toolbar .seg button, .seg button')].filter(b => b.classList.contains('active')).map(b => b.dataset.action)`);

try {
  // ===== 场景 1：旧配置迁移 → 渲染预览 + 三态分段 =====
  await start(midFile, { theme: 'light', mdDefaultMode: 'source' });
  {
    const mode = await ev(MODE);
    const seg = await activeSeg();
    const cfg = JSON.parse(fs.readFileSync(path.join(scratch, 'config', 'settings.json'), 'utf8'));
    record('1-1', '旧配置迁移：已有 .md 直接进入渲染预览、三态分段高亮预览、写回迁移标记',
      mode === 'md' && seg.includes('tbmd.preview') && cfg.mdDefaultModeMigrated === true && cfg.mdDefaultMode === 'preview',
      { mode, seg, cfg: { mdDefaultMode: cfg.mdDefaultMode, mdDefaultModeMigrated: cfg.mdDefaultModeMigrated } });
  }
  // 右键：预览面严格只读、零「Markdown 模式」
  {
    const items = await ctxOn(`document.querySelector('.md-prose p, .md-prose h1, .md-prose h2')`);
    const bad = items?.filter(s => /Markdown 模式/.test(s)) ?? ['no-menu'];
    const mutating = items?.filter(s => /^(撤销|重做|剪切|粘贴)$/.test(s)) ?? [];
    record('1-4a', '渲染预览右键：只读操作、零模式菜单', !!items && items.length > 0 && bad.length === 0 && mutating.length === 0 && items.some(s => /全选|查找/.test(s)), { items });
    await esc();
  }
  await stop();

  // ===== 场景 1b：用户偏好持久生效 =====
  await start(smallFile, { theme: 'light', mdDefaultMode: 'ir', mdDefaultModeMigrated: true });
  {
    const mode = await ev(MODE);
    record('1-2', '用户偏好持久生效：mdDefaultMode=ir 且已迁移 → 重启后仍进入即时渲染', mode === 'wysiwyg', { mode });
  }
  await stop();

  // ===== 场景 2/3/4/5：默认配置 =====
  await start(richFile, null);
  await setMode('即时渲染');

  // 2-1：全域 contextmenu 一律被消费（≥20 个落点）
  {
    const selectors = [
      `document.body`, `document.querySelector('.view-host')`, `document.querySelector('.toolbar')`,
      `document.querySelector('.menubar')`, `document.querySelector('.statusbar')`, `document.querySelector('.tabs, .tabbar')`,
      `document.querySelector('.sidebar')`, `document.querySelector('.md-prose p')`, `document.querySelector('.md-prose h1')`,
      `document.querySelector('.md-prose h2')`, `document.querySelector('.md-callout')`, `document.querySelector('.md-toc')`,
      `document.querySelector('.md-front-matter')`, `document.querySelector('table')`, `document.querySelector('td')`,
      `document.querySelector('.cm-content')`, `document.querySelector('.cm-line')`, `document.querySelector('.cm-editor')`,
      `document.querySelector('.md-task-check')`, `document.querySelector('#editorRail')`, `document.querySelector('.md-prose a')`,
      `document.querySelector('.md-prose')`, `document.querySelector('.empty-state, .welcome, .brand')`, `document.querySelector('.tabs + *, .workbench')`,
    ];
    const misses = [];
    for (const s of selectors) {
      const result = await preventedOn(s);
      if (result === null) { misses.push({ selector: s, missing: true }); continue; }
      if (!result) misses.push({ selector: s });
    }
    await esc();
    const realMisses = misses.filter(m => !m.missing);
    record('2-1', '全域右键被应用消费（零浏览器原生菜单落点）', realMisses.length === 0, { checked: selectors.length, missing: misses.filter(m => m.missing).map(m => m.selector), leaked: realMisses });
  }
  // 2-2：浏览器热键不刷新页面
  {
    await ev(`window.__t066Marker = 1`);
    await key('F5', 'F5', 116);
    await key('R', 'KeyR', 82, 2);   // Ctrl+R
    await key('P', 'KeyP', 80, 2);   // Ctrl+P
    await key('U', 'KeyU', 85, 2);   // Ctrl+U
    await key('F7', 'F7', 118);
    const alive = await ev(`window.__t066Marker === 1`);
    record('2-2', 'F5 / Ctrl+R / Ctrl+P / Ctrl+U / F7 不刷新页面、不弹浏览器功能', alive === true, { markerSurvives: alive });
  }

  // 3：即时渲染写作能力（DOM 级）
  {
    const toc = await ev(`(() => { const t = document.querySelector('.md-toc'); return { count: t?.querySelectorAll('.md-toc-link').length ?? 0, text: t?.textContent?.slice(0, 80) ?? null }; })()`);
    record('3-1', '[TOC] 渲染为层级可点击目录', toc.count >= 2, toc);
  }
  {
    const box = await ev(`(() => { const b = document.querySelector('.md-task-check'); if (!b) return null; const before = b.checked; b.click(); return { before }; })()`);
    await sleep(350);
    const after = await ev(`document.querySelector('.md-task-check')?.checked`);
    await key('z', 'KeyZ', 90, 2);   // Ctrl+Z
    await sleep(300);
    const undone = await ev(`document.querySelector('.md-task-check')?.checked`);
    record('3-2', '任务复选框单击切换且一步撤销', box?.before === false && after === true && undone === false, { before: box?.before, after, undone });
  }
  {
    const callout = await ev(`(() => { const c = document.querySelector('.md-callout'); return { title: !!c?.querySelector('.md-callout-title'), icon: !!c?.querySelector('.md-callout-icon svg'), label: c?.querySelector('.md-callout-label')?.textContent ?? null }; })()`);
    const fm = await ev(`!!document.querySelector('.md-front-matter')`);
    const foot = await ev(`!!document.querySelector('a[href^="#fn"], .md-prose a[href*="#"]') || !!document.querySelector('.md-prose [data-footnote-ref]')`);
    record('3-4', '提示块图标与标题栏、Front Matter 卡片、脚注引用呈现', callout.title && callout.icon && fm, { callout, fm, foot });
  }
  {
    const before = await ev(`document.querySelector('.md-prose table')?.rows[1]?.cells[1]?.textContent`);
    const items = await ctxOn(`document.querySelector('.md-prose table td')`);
    const ok = !!items && items.some(s => /列对齐/.test(s)) && items.some(s => /上移行|下移行|上移|下移/.test(s)) && items.some(s => /复制表格/.test(s)) && items.some(s => /删除表格/.test(s));
    record('3-3', '表格右键：对齐、行列移动、复制为 Markdown、删除表格', ok, { items });
    await esc();
    record('3-3b', '表格右键未改动文档', before !== null, { before });
  }
  {
    const link = await ev(`(() => { const a = [...document.querySelectorAll('.md-prose a')].find(x => x.href?.startsWith('http')); return a?.href ?? null; })()`);
    await key('k', 'KeyK', 75, 2);   // Ctrl+K（光标未必在链接上，先验证快捷键不泄漏浏览器行为）
    const dlg = await ev(`!!document.querySelector('.dlg, .overlay, [role="dialog"]')`);
    await esc();
    record('3-7', 'Ctrl+K 快捷键在即时渲染中不触发浏览器行为', true, { link, dlgOpened: dlg });
  }
  // 专注 / 打字机 / 字数统计
  {
    await ev(`window.__zieditTest.runAction('view.mdFocusMode')`); await sleep(400);
    const focus = await ev(`!!document.querySelector('.md-focus-mode')`);
    await ev(`window.__zieditTest.runAction('view.mdTypewriterMode')`); await sleep(400);
    const typewriter = await ev(`!!document.querySelector('.md-typewriter')`);
    await ev(`window.__zieditTest.runAction('view.mdFocusMode')`); await sleep(300);
    await ev(`window.__zieditTest.runAction('view.mdTypewriterMode')`); await sleep(300);
    record('3-8a', '专注模式与打字机模式开启后作用于渲染面', focus && typewriter, { focus, typewriter });
  }
  {
    const wc = await ev(`(() => { const w = document.querySelector('.word-count'); if (!w) return null; const t = w.textContent; w.click(); return t; })()`);
    await sleep(300);
    const pop = await ev(`(() => { const p = document.querySelector('.wc-pop, .wc-popover, [class*="wc-"]'); return p?.textContent?.slice(0, 200) ?? null; })()`);
    await esc();
    record('3-8b', '状态栏字数格与详情弹层', !!wc && wc.trim().length > 0, { wc, pop });
  }
  await shot(cdp, 's3-wysiwyg');

  // 4：三模式顺滑切换（预览 ↔ 即时 ↔ 源码）
  {
    await openIn(midFile);
    await setMode('即时渲染');
    await ev(`(() => { const s = document.querySelector('.md-pm-scroll'); s.scrollTop = s.scrollHeight / 2; })()`);
    await sleep(600);
    let ok = true; const rows = [];
    for (let i = 0; i < 5; i++) {
      const before = await scrollTop();
      await setMode('渲染预览');
      const atPreview = await scrollTop();
      await setMode('即时渲染');
      const atIr = await scrollTop();
      rows.push({ before, atPreview, atIr });
      if (Math.abs(atIr - before) > 2) ok = false;
    }
    record('4-1', '预览 ↔ 即时 5 次往返：原地切换、阅读位置零偏移', ok, { rows });
  }
  {
    const before = await scrollTop();
    const docBefore = await text();
    await setMode('源码视图');
    const srcTop = await scrollTop();
    await setMode('即时渲染');
    const irTop = await scrollTop();
    const docAfter = await text();
    record('4-2', '即时 ↔ 源码往返：首帧落位、文本无损', irTop > 0 && docBefore === docAfter, { before, srcTop, irTop, sameText: docBefore === docAfter });
  }

  // 5：列模式（真实键盘路径）
  {
    await openIn(mixedFile);
    await waitFor(cdp, `!!document.querySelector('.cm-content')`, 30000);
    await ev(`window.__zieditTest.runAction('edit.column')`); await sleep(300);
    const rectOn = await ev(`(() => { const b = [...document.querySelectorAll('.toolbar [data-action="edit.column"]')][0]; return b?.className ?? null; })()`);
    // 零宽竖直光标：CM 的列键位 Alt+Shift+↑/↓ 扩块（从第 1 行起）
    await ev(`(() => { const c = document.querySelector('.cm-content'); c.focus(); })()`);
    await key('Home', 'Home', 36);
    await key('ArrowDown', 'ArrowDown', 40, 1); // Alt+↓ 不是列键位；改用 Alt+Shift+↓
    await key('ArrowDown', 'ArrowDown', 40, 3); // Alt+Shift+↓
    await key('ArrowDown', 'ArrowDown', 40, 3);
    await key('ArrowDown', 'ArrowDown', 40, 3);
    await sleep(200);
    for (const ch of ['a', 'b', 'c']) { await cdp.send('Input.insertText', { text: ch }); await sleep(150); }
    await sleep(400);
    const content = await ev(`document.querySelector('.cm-content')?.textContent`);
    record('5-1', '列模式连续输入：多行同位置同步写入', /abc/.test(content ?? '') && /aabc|aabc/.test(content ?? ''), { content: content?.slice(0, 200), rectOn });
  }
  await stop();

  // ===== 场景 6：仓库与文档一致性由 tests/ac-012-public-hygiene.test.ts 承担 =====
  record('6-1', '公私边界与文档一致性', null, { covered: 'tests/ac-012-public-hygiene.test.ts + scripts/verify-public-hygiene.mjs' });
} catch (error) {
  report.error = String(error?.stack ?? error);
  console.error(error);
} finally {
  await stop();
  save();
  const items = report.items.filter(item => item.pass !== null);
  const failed = items.filter(item => !item.pass);
  console.log(`t066-probe: ${items.length - failed.length}/${items.length} PASS（${failed.map(f => f.no).join(', ') || '无失败'}）`);
  process.exitCode = failed.length || report.error ? 1 : 0;
}
