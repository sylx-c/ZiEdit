// gate-remote-images.mjs — 远程图片默认拒绝 + 每文档一次性提示 的真实界面门禁（原生 WebView2 + CDP，隔离配置，不注入页面状态）。
// 夹具：三份 Markdown（remote-1/2/3.md），各含一个 https://example.invalid/tracker.png。
// 断言：
//  1. 新配置打开第一份：恰好一个提示（点名该文档）；取消 → 观察窗内无该 URL 的网络请求、远程 <img> 无 src；
//     同文档「即时渲染 → 渲染预览」往返不出现第二次提示。
//  2. 打开第二份并确认：settings.json 里 mdAllowRemoteImages === true；图片按真实策略进入加载（<img> 带 src、发出请求）。
//  3. 经真实设置面板显式关闭后，打开此前从未打开过的第三份：提示恢复（恰好一个、点名该文档）。
// 用法：node tests/gates/gate-remote-images.mjs [<report.json>]
//   不带参数：报告与截图写 <run目录>/results/remote-images-<时间戳>/（只改了本脚本时 run-impacted 的试跑走这条）；
//   带参数：run-all.mjs 的调用约定——第一个位置参数是报告路径，报告写那里，截图写它同级的 remote-images/ 子目录，
//   这样 run-release-native 的证据信封能把报告与截图一并做散列绑定（发版证据类型 remote-images）。
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { EXE, RUN_DIR, INIT_OBSERVERS, connectCDP, reloadApp, waitTargets, waitFor, switchMdMode, pressKey, clickXY, killChild, sleep } from './gate-lib.mjs';

const TRACKER = 'https://example.invalid/tracker.png';
const corpus = path.join(RUN_DIR, 'remote-images-corpus');
fs.mkdirSync(corpus, { recursive: true });
const FILES = [1, 2, 3].map(n => {
  const file = path.join(corpus, `remote-${n}.md`);
  fs.writeFileSync(file, `# 远程图片门禁 ${n}\n\n![tracker](${TRACKER})\n\n填充段落。\n`, 'utf8');
  return file;
});
const stamp = Date.now();
const profileDir = path.join(RUN_DIR, 'profiles', `remote-images-${stamp}`);
const configRoot = path.join(RUN_DIR, 'profiles', `remote-images-config-${stamp}`);
const [reportArg] = process.argv.slice(2);
const outDir = reportArg ? path.join(path.dirname(path.resolve(reportArg)), 'remote-images') : path.join(RUN_DIR, 'results', `remote-images-${stamp}`);
const reportPath = reportArg ? path.resolve(reportArg) : path.join(outDir, 'report.json');
fs.mkdirSync(outDir, { recursive: true });
// 报告里引用的路径一律相对报告文件所在目录（证据目录整体被搬动时仍可解析）
const shotRelative = file => path.relative(path.dirname(reportPath), file).split(path.sep).join('/');
const env = { ...process.env, WEBVIEW2_USER_DATA_FOLDER: profileDir, ZIEDIT_GATE_CONFIG_ROOT: configRoot };

// 页面侧只读探针：提示框按文案认（标题「允许加载远程图片？」/ 正文点名文档），按钮按真实 DOM 取几何后用 CDP 原生点击
const PROMPT_EXPR = `(() => {
  const masks = [...document.querySelectorAll('.ov-mask')];
  const hit = masks.filter(m => /远程图片|remote images/i.test(m.textContent || '') && /remote-\\d\\.md/.test(m.textContent || ''));
  const m = hit[hit.length - 1];
  const rect = el => { if (!el) return null; const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 ? { x: r.left + r.width / 2, y: r.top + r.height / 2 } : null; };
  return { overlays: masks.length, prompts: hit.length, cancel: rect(m?.querySelector('.ov-row .dlg-btn:not(.primary)')), ok: rect(m?.querySelector('.ov-row .dlg-btn.primary')), text: m?.querySelector('.ov-body')?.textContent || '' };
})()`;
const IMAGES_EXPR = `[...document.querySelectorAll('.md-image-node img')].map(i => ({ hasSrc: i.hasAttribute('src'), src: i.getAttribute('src') || '' }))`;
const ACTIVE_TAB_EXPR = `document.querySelector('.tab.active .tab-name')?.textContent || ''`;
const MD_READY = `window.__zieditTest?.getMarkdownSurface?.()?.kernel?.mode === 'md' && !!document.querySelector('.md-pm-surface .md-prose')`;

const report = { exe: EXE, corpus: path.relative(RUN_DIR, corpus), configRoot: path.relative(RUN_DIR, configRoot), checks: [], verdict: false };
const check = (name, pass, detail) => { report.checks.push({ name, pass, ...detail }); console.log(name, pass ? 'PASS' : 'FAIL', JSON.stringify(detail)); };
const requests = [];
const screenshot = async (cdp, name) => {
  const png = await cdp.send('Page.captureScreenshot', { format: 'png' });
  const file = path.join(outDir, name);
  fs.writeFileSync(file, Buffer.from(png.data, 'base64'));
  return shotRelative(file);
};
/** 观察窗：期间持续采样提示数与图片 src（抓瞬态），窗内对 tracker 的网络请求一律记下 */
const observe = async (cdp, ms) => {
  const seen = { maxPrompts: 0, maxWithSrc: 0 };
  for (const end = Date.now() + ms; Date.now() < end;) {
    const prompt = await cdp.evaluate(PROMPT_EXPR).catch(() => null);
    const images = await cdp.evaluate(IMAGES_EXPR).catch(() => []);
    if (prompt) seen.maxPrompts = Math.max(seen.maxPrompts, prompt.prompts);
    seen.maxWithSrc = Math.max(seen.maxWithSrc, images.filter(i => i.hasSrc).length);
    await sleep(150);
  }
  return seen;
};
const readSetting = key => {
  // 隔离配置目录下的 settings.json（后端按 config root 落盘）；只读这一个键，不猜文件名以外的结构
  const walk = dir => fs.readdirSync(dir, { withFileTypes: true }).flatMap(e => e.isDirectory() ? walk(path.join(dir, e.name)) : e.name.endsWith('.json') ? [path.join(dir, e.name)] : []);
  for (const file of walk(configRoot)) {
    try { const json = JSON.parse(fs.readFileSync(file, 'utf8')); if (json && typeof json === 'object' && key in json) return json[key]; } catch {}
  }
  return undefined;
};
/** 等设置真正落盘：界面状态先变，settings.json 的写入在其后几十毫秒内完成——按值轮询，不靠读一次定结论 */
const waitSetting = async (key, expected, ms = 8000) => {
  for (const end = Date.now() + ms; ; await sleep(100)) {
    const value = readSetting(key);
    if (value === expected || Date.now() > end) return value;
  }
};
const openInRunningInstance = async (cdp, file) => {
  // 同一隔离环境下再起一个进程：单实例插件把文档转交给已在运行的实例（等同用户双击第二个文件）
  const other = spawn(EXE, [file], { stdio: 'ignore', windowsHide: true, env });
  other.unref();
  await waitFor(cdp, `${ACTIVE_TAB_EXPR} === ${JSON.stringify(path.basename(file))}`, 30000);
  await waitFor(cdp, MD_READY, 60000);
};
const settingsRow = `(() => { const m = document.querySelector('.ov-mask.settings-mask'); return m?.querySelector('[data-setting="mdAllowRemoteImages"]') ?? null; })()`;

const child = spawn(EXE, [FILES[0]], { stdio: 'ignore', windowsHide: true, env });
let cdp;
try {
  cdp = await connectCDP((await waitTargets(60000)).webSocketDebuggerUrl);
  await cdp.send('Page.enable'); await cdp.send('Runtime.enable');
  await cdp.send('Network.enable');
  cdp.on('Network.requestWillBeSent', params => { const url = params.request?.url || ''; if (url.includes('example.invalid')) requests.push(url); });
  // 与其它原生门禁同口径：应用脚本之前安装只读测试桥（__zieditTest 只暴露取值器，不改任何产品状态），再重载页面
  await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: INIT_OBSERVERS });
  await reloadApp(cdp);
  await waitFor(cdp, MD_READY, 180000);

  // 1) 第一份：默认拒绝 + 恰好一个提示
  await waitFor(cdp, `(${PROMPT_EXPR}).prompts === 1`, 20000);
  // 重载后没有命令行参数：首启欢迎页会在首屏后约 150–350ms 弹到提示之上（与 dismissOverlay 同一判定）。它不是提示——
  // 先等它决定弹不弹，弹了就用真实点击「开始使用」关掉，再数遮罩：此时只剩提示这一层。
  await waitFor(cdp, `localStorage.getItem('ZiEdit-welcomed-v2') === '1' || (document.readyState === 'complete' && performance.now() > 1500)`, 10000).catch(() => {});
  const welcomeGone = `![...document.querySelectorAll('.ov-mask')].some(x => x.querySelector('.welcome-box'))`;
  const welcomeButton = async selector => cdp.evaluate(`(() => { const m = [...document.querySelectorAll('.ov-mask')].find(x => x.querySelector('.welcome-box')); const b = m?.querySelector(${JSON.stringify(selector)}); if (!b) return null; const r = b.getBoundingClientRect(); return r.width > 0 && r.height > 0 ? { x: r.left + r.width / 2, y: r.top + r.height / 2 } : null; })()`);
  report.welcomeShown = !!(await welcomeButton('.ov-close'));
  if (report.welcomeShown) {
    // 欢迎页不是被测对象，而且冷 profile 首启时原生输入会延迟落到下层提示的遮罩上（点遮罩 = 取消提示，实测把提示关掉了）：
    // 这里只用关闭钮的 DOM click 关欢迎页；提示框的取消 / 确定仍一律走真实点击。
    report.welcomeDismissedBy = 'close-button DOM click (first-run page is not under test)';
    await cdp.evaluate(`(() => { const m = [...document.querySelectorAll('.ov-mask')].find(x => x.querySelector('.welcome-box')); m?.querySelector('.ov-close')?.click(); return true; })()`);
    await waitFor(cdp, welcomeGone, 10000);
    await waitFor(cdp, `(${PROMPT_EXPR}).prompts === 1`, 10000);
  }
  const first = await cdp.evaluate(PROMPT_EXPR);
  const firstImages = await cdp.evaluate(IMAGES_EXPR);
  check('first-open-single-prompt', first.prompts === 1 && first.overlays === 1 && first.text.includes('remote-1.md') && !!first.cancel && !!first.ok,
    { prompts: first.prompts, overlays: first.overlays, text: first.text.slice(0, 120) });
  check('default-denies-before-answer', requests.length === 0 && firstImages.length >= 1 && firstImages.every(i => !i.hasSrc), { requests: requests.length, images: firstImages });
  report.shots ??= {};
  report.shots.prompt = await screenshot(cdp, '01-prompt.png');

  // 取消：观察窗内零请求、无 src
  await clickXY(cdp, first.cancel.x, first.cancel.y);
  await waitFor(cdp, `(${PROMPT_EXPR}).prompts === 0`, 10000);
  const afterCancel = await observe(cdp, 1500);
  const cancelImages = await cdp.evaluate(IMAGES_EXPR);
  check('cancel-keeps-blocking', requests.length === 0 && afterCancel.maxPrompts === 0 && afterCancel.maxWithSrc === 0 && cancelImages.every(i => !i.hasSrc), { requests: requests.length, ...afterCancel, images: cancelImages });
  report.shots.afterCancel = await screenshot(cdp, '02-after-cancel.png');

  // 同文档往返切模式：不再提示
  await switchMdMode(cdp, '即时渲染');
  await waitFor(cdp, `window.__zieditTest?.getMarkdownSurface?.()?.kernel?.mode === 'wysiwyg'`, 60000);
  await switchMdMode(cdp, '渲染预览');
  await waitFor(cdp, MD_READY, 60000);
  const afterRoundTrip = await observe(cdp, 1500);
  check('same-document-never-prompts-twice', afterRoundTrip.maxPrompts === 0 && requests.length === 0, { ...afterRoundTrip, requests: requests.length });

  // 2) 第二份：确认 → 全局设置持久化为 true，图片按真实策略进入加载
  await openInRunningInstance(cdp, FILES[1]);
  await waitFor(cdp, `(${PROMPT_EXPR}).prompts === 1`, 20000);
  const second = await cdp.evaluate(PROMPT_EXPR);
  check('second-document-prompts', second.prompts === 1 && second.text.includes('remote-2.md') && !!second.ok, { prompts: second.prompts, text: second.text.slice(0, 120) });
  report.shots.secondPrompt = await screenshot(cdp, '03-second-prompt.png');
  await clickXY(cdp, second.ok.x, second.ok.y);
  await waitFor(cdp, `(${PROMPT_EXPR}).prompts === 0`, 10000);
  await waitFor(cdp, `window.__zieditTest?.getSettings?.()?.mdAllowRemoteImages === true`, 10000);
  await waitFor(cdp, `(${IMAGES_EXPR}).some(i => i.hasSrc)`, 15000);
  const allowedImages = await cdp.evaluate(IMAGES_EXPR);
  const persistedTrue = await waitSetting('mdAllowRemoteImages', true);
  check('confirm-enables-and-persists', persistedTrue === true && allowedImages.some(i => i.hasSrc && i.src === TRACKER) && requests.includes(TRACKER),
    { persisted: persistedTrue, images: allowedImages, requests: [...new Set(requests)] });
  report.shots.allowed = await screenshot(cdp, '04-allowed.png');
  // 允许后同一文档往返切模式：不再提示（已允许）
  await switchMdMode(cdp, '即时渲染');
  await waitFor(cdp, `window.__zieditTest?.getMarkdownSurface?.()?.kernel?.mode === 'wysiwyg'`, 60000);
  await switchMdMode(cdp, '渲染预览');
  await waitFor(cdp, MD_READY, 60000);
  const allowedRoundTrip = await observe(cdp, 1200);
  check('allowed-never-prompts-again', allowedRoundTrip.maxPrompts === 0, allowedRoundTrip);

  // 3) 经真实设置面板显式关闭：Ctrl+, → 勾掉「加载 Markdown 远程图片」→ 保存 → settings.json 为 false
  await pressKey(cdp, ',', 'Comma', 188, 2);
  await waitFor(cdp, `!!document.querySelector('.ov-mask.settings-mask')`, 10000);
  const revealed = await cdp.evaluate(`(() => { const r = ${settingsRow}; if (!r) return null; const g = r.closest('.settings-group'); if (g && g.hidden) { const m = document.querySelector('.ov-mask.settings-mask'); const navs = [...m.querySelectorAll('.settings-nav-item')]; navs[[...m.querySelectorAll('.settings-group')].indexOf(g)]?.click(); } const c = r.querySelector('input[type=checkbox]'); if (!c) return null; c.scrollIntoView({ block: 'center' }); const b = c.getBoundingClientRect(); return { checked: c.checked, x: b.left + b.width / 2, y: b.top + b.height / 2 }; })()`);
  if (revealed?.checked !== true) throw new Error(`settings checkbox mdAllowRemoteImages not found or not checked: ${JSON.stringify(revealed)}`);
  await sleep(200);
  await clickXY(cdp, revealed.x, revealed.y);
  await waitFor(cdp, `(() => { const c = (${settingsRow})?.querySelector('input[type=checkbox]'); return !!c && !c.checked; })()`, 5000);
  const save = await cdp.evaluate(`(() => { const m = document.querySelector('.ov-mask.settings-mask'); const b = m?.querySelector('.settings-footer button.primary, .settings-footer button[type=submit], .ov-box button.primary'); if (!b) return null; const r = b.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
  if (!save) throw new Error('settings save button not found');
  await clickXY(cdp, save.x, save.y);
  await waitFor(cdp, `!document.querySelector('.ov-mask.settings-mask')`, 10000);
  await waitFor(cdp, `window.__zieditTest?.getSettings?.()?.mdAllowRemoteImages === false`, 10000);
  const persistedFalse = await waitSetting('mdAllowRemoteImages', false);
  check('explicit-disable-persists', persistedFalse === false, { persisted: persistedFalse });

  // 从未打开过的第三份：提示恢复；此前记录的 tracker 请求数为基线，这一阶段不得新增
  const beforeThird = requests.length;
  await openInRunningInstance(cdp, FILES[2]);
  await waitFor(cdp, `(${PROMPT_EXPR}).prompts === 1`, 20000);
  const third = await cdp.evaluate(PROMPT_EXPR);
  const thirdImages = await cdp.evaluate(IMAGES_EXPR);
  check('prompt-returns-after-disable', third.prompts === 1 && third.text.includes('remote-3.md') && thirdImages.every(i => !i.hasSrc), { prompts: third.prompts, text: third.text.slice(0, 120), images: thirdImages });
  report.shots.thirdPrompt = await screenshot(cdp, '05-third-prompt.png');
  await clickXY(cdp, third.cancel.x, third.cancel.y);
  await waitFor(cdp, `(${PROMPT_EXPR}).prompts === 0`, 10000);
  const finalSeen = await observe(cdp, 1200);
  check('third-cancel-keeps-blocking', finalSeen.maxPrompts === 0 && finalSeen.maxWithSrc === 0 && requests.length === beforeThird, { ...finalSeen, newRequests: requests.length - beforeThird });

  report.verdict = report.checks.every(c => c.pass);
} catch (e) { report.error = String(e); console.error(e); }
finally { await cdp?.close(); await killChild(child); }
fs.writeFileSync(reportPath, JSON.stringify(report, null, 2));
console.log(JSON.stringify({ verdict: report.verdict, checks: report.checks.map(c => [c.name, c.pass]), output: path.relative(RUN_DIR, reportPath) }));
if (!report.verdict) process.exit(1);
