// gate-remote-images.mjs — 远程图片默认拒绝 + 三选一弹窗（继续阻止 / 仅本次打开 / 始终允许）的真实界面门禁。
// 夹具：五份 Markdown（remote-1..5.md），各含一个 https://example.invalid/tracker.png。
// 断言（兼容 zh-CN 与 en-US 双语界面）：
//  1. 继续阻止（block）：首开 remote-1.md 恰好一个三按钮提示、正文文案与三按钮一致、默认零请求无 src；
//     点「继续阻止 / Keep blocked」后保持零请求无 src，同文档往返切模式不二次提示。
//  2. 仅本次打开（session）：打开 remote-2.md 点「仅本次打开 / This session only」→ 当前标签加载图片、全局设置仍为 false；
//     跨标签隔离：同时打开 remote-3.md 仍默认阻止并弹窗，不继承 remote-2.md 的会话许可；
//     关签回收：关闭 remote-2.md 后重开，不再自动加载（恢复默认阻止）。
//  3. 始终允许（always）：打开 remote-4.md 点「始终允许 / Always allow」→ settings.json 持久化 mdAllowRemoteImages === true，
//     图片加载且往返切模式不再提示。
//  4. 显式关闭：经设置面板取消勾选并保存后，打开从未打开过的 remote-5.md 提示恢复且默认阻止。
// 用法：node tests/gates/gate-remote-images.mjs [<report.json>]
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import {
  EXE, RUN_DIR, INIT_OBSERVERS, connectCDP, reloadApp, waitTargets, waitFor, switchMdMode,
  pressKey, clickXY, killChild, sleep, gateLaunchEnv,
} from './gate-lib.mjs';

const TRACKER = 'https://example.invalid/tracker.png';
const corpus = path.join(RUN_DIR, 'remote-images-corpus');
fs.mkdirSync(corpus, { recursive: true });
const FILES = [1, 2, 3, 4, 5].map(n => {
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
const shotRelative = file => path.relative(path.dirname(reportPath), file).split(path.sep).join('/');
const env = gateLaunchEnv({ profileDir, configDir: configRoot });

// 双语兼容三按钮探针：按 .remote-img-dlg 或标题文案定位弹窗，按文案识别「继续阻止」「仅本次打开」「始终允许」三个按钮
const PROMPT_EXPR = `(() => {
  const masks = [...document.querySelectorAll('.ov-mask')];
  const hit = masks.filter(m =>
    (!!m.querySelector('.remote-img-dlg') || /远程图片|remote images/i.test(m.textContent || ''))
    && /remote-\\d\\.md/.test(m.textContent || '')
  );
  const m = hit[hit.length - 1];
  const rect = el => {
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0 ? { x: r.left + r.width / 2, y: r.top + r.height / 2, label: (el.textContent || '').trim() } : null;
  };
  const buttons = m ? [...m.querySelectorAll('.ov-row .dlg-btn')] : [];
  const findBtn = re => rect(buttons.find(b => re.test((b.textContent || '').trim())));
  const block = findBtn(/^(继续阻止|Keep blocked)$/i) ?? rect(buttons[0]);
  const session = findBtn(/^(仅本次打开|This session only)$/i) ?? (buttons.length >= 3 ? rect(buttons[1]) : null);
  const always = findBtn(/^(始终允许|Always allow)$/i) ?? rect(m?.querySelector('.ov-row .dlg-btn.primary'));
  const text = (m?.querySelector('.ov-body')?.textContent || '').trim();
  const labels = buttons.map(b => (b.textContent || '').trim());
  const copyMatchesButtons = buttons.length === 3
    && !!block && !!session && !!always
    && [block.label, session.label, always.label].every(lbl => lbl && text.includes(lbl));
  return { overlays: masks.length, prompts: hit.length, buttonCount: buttons.length, labels, block, session, always, copyMatchesButtons, text };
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
  if (!fs.existsSync(configRoot)) return undefined;
  const walk = dir => fs.readdirSync(dir, { withFileTypes: true }).flatMap(e => e.isDirectory() ? walk(path.join(dir, e.name)) : e.name.endsWith('.json') ? [path.join(dir, e.name)] : []);
  for (const file of walk(configRoot)) {
    try { const json = JSON.parse(fs.readFileSync(file, 'utf8')); if (json && typeof json === 'object' && key in json) return json[key]; } catch {}
  }
  return undefined;
};

const waitSetting = async (key, expected, ms = 8000) => {
  for (const end = Date.now() + ms; ; await sleep(100)) {
    const value = readSetting(key);
    if (value === expected || Date.now() > end) return value;
  }
};

const openInRunningInstance = async (cdp, file) => {
  const other = spawn(EXE, [file], { stdio: 'ignore', windowsHide: true, env });
  other.unref();
  await waitFor(cdp, `${ACTIVE_TAB_EXPR} === ${JSON.stringify(path.basename(file))}`, 30000);
  await waitFor(cdp, MD_READY, 60000);
};

const activateTabByName = async (cdp, baseName) => {
  const spot = await cdp.evaluate(`(() => {
    const tab = [...document.querySelectorAll('.tab')].find(t => (t.querySelector('.tab-name')?.textContent || '').trim() === ${JSON.stringify(baseName)});
    if (!tab) return null;
    const r = tab.getBoundingClientRect();
    return r.width > 0 && r.height > 0 ? { x: r.left + r.width / 2, y: r.top + r.height / 2 } : null;
  })()`);
  if (!spot) throw new Error(`Tab not found: ${baseName}`);
  await clickXY(cdp, spot.x, spot.y);
  await waitFor(cdp, `${ACTIVE_TAB_EXPR} === ${JSON.stringify(baseName)}`, 10000);
};

const closeTabByName = async (cdp, baseName) => {
  await activateTabByName(cdp, baseName);
  const closeSpot = await cdp.evaluate(`(() => {
    const btn = document.querySelector('.tab.active .tab-close, .tab.active [data-action="close-tab"]');
    if (!btn) return null;
    const r = btn.getBoundingClientRect();
    return r.width > 0 && r.height > 0 ? { x: r.left + r.width / 2, y: r.top + r.height / 2 } : null;
  })()`);
  if (closeSpot) {
    await clickXY(cdp, closeSpot.x, closeSpot.y);
  } else {
    await pressKey(cdp, 'w', 'KeyW', 87, 2);
  }
  await waitFor(cdp, `![...document.querySelectorAll('.tab .tab-name')].some(el => (el.textContent || '').trim() === ${JSON.stringify(baseName)})`, 10000);
};

const settingsRow = `(() => { const m = document.querySelector('.ov-mask.settings-mask'); return m?.querySelector('[data-setting="mdAllowRemoteImages"]') ?? null; })()`;

const child = spawn(EXE, [FILES[0]], { stdio: 'ignore', windowsHide: true, env });
let cdp;
try {
  cdp = await connectCDP((await waitTargets(60000)).webSocketDebuggerUrl);
  await cdp.send('Page.enable'); await cdp.send('Runtime.enable');
  await cdp.send('Network.enable');
  cdp.on('Network.requestWillBeSent', params => { const url = params.request?.url || ''; if (url.includes('example.invalid')) requests.push(url); });
  await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: INIT_OBSERVERS });
  await reloadApp(cdp);
  await waitFor(cdp, MD_READY, 180000);

  // ── 1) 第一份：默认拒绝 + 三选一弹窗正文与三按钮一致 + 点「继续阻止 / Keep blocked」──
  await waitFor(cdp, `(${PROMPT_EXPR}).prompts === 1`, 20000);
  await waitFor(cdp, `localStorage.getItem('ZiEdit-welcomed-v2') === '1' || (document.readyState === 'complete' && performance.now() > 1500)`, 10000).catch(() => {});
  const welcomeGone = `![...document.querySelectorAll('.ov-mask')].some(x => x.querySelector('.welcome-box'))`;
  const welcomeButton = async selector => cdp.evaluate(`(() => { const m = [...document.querySelectorAll('.ov-mask')].find(x => x.querySelector('.welcome-box')); const b = m?.querySelector(${JSON.stringify(selector)}); if (!b) return null; const r = b.getBoundingClientRect(); return r.width > 0 && r.height > 0 ? { x: r.left + r.width / 2, y: r.top + r.height / 2 } : null; })()`);
  report.welcomeShown = !!(await welcomeButton('.ov-close'));
  if (report.welcomeShown) {
    report.welcomeDismissedBy = 'close-button DOM click (first-run page is not under test)';
    await cdp.evaluate(`(() => { const m = [...document.querySelectorAll('.ov-mask')].find(x => x.querySelector('.welcome-box')); m?.querySelector('.ov-close')?.click(); return true; })()`);
    await waitFor(cdp, welcomeGone, 10000);
    await waitFor(cdp, `(${PROMPT_EXPR}).prompts === 1`, 10000);
  }
  const first = await cdp.evaluate(PROMPT_EXPR);
  const firstImages = await cdp.evaluate(IMAGES_EXPR);
  check('first-open-three-button-prompt',
    first.prompts === 1 && first.overlays === 1 && first.buttonCount === 3
      && first.text.includes('remote-1.md') && !!first.block && !!first.session && !!first.always
      && first.copyMatchesButtons,
    { prompts: first.prompts, overlays: first.overlays, buttonCount: first.buttonCount, labels: first.labels, copyMatchesButtons: first.copyMatchesButtons, text: first.text.slice(0, 180) });
  check('default-denies-before-answer', requests.length === 0 && firstImages.length >= 1 && firstImages.every(i => !i.hasSrc), { requests: requests.length, images: firstImages });
  report.shots ??= {};
  report.shots.prompt = await screenshot(cdp, '01-prompt.png');

  await clickXY(cdp, first.block.x, first.block.y);
  await waitFor(cdp, `(${PROMPT_EXPR}).prompts === 0`, 10000);
  const afterBlock = await observe(cdp, 1500);
  const blockImages = await cdp.evaluate(IMAGES_EXPR);
  check('block-keeps-blocking', requests.length === 0 && afterBlock.maxPrompts === 0 && afterBlock.maxWithSrc === 0 && blockImages.every(i => !i.hasSrc),
    { requests: requests.length, ...afterBlock, images: blockImages });
  report.shots.afterBlock = await screenshot(cdp, '02-after-block.png');

  await switchMdMode(cdp, '即时渲染');
  await waitFor(cdp, `window.__zieditTest?.getMarkdownSurface?.()?.kernel?.mode === 'wysiwyg'`, 60000);
  await switchMdMode(cdp, '渲染预览');
  await waitFor(cdp, MD_READY, 60000);
  const afterRoundTrip = await observe(cdp, 1200);
  check('same-document-never-prompts-twice', afterRoundTrip.maxPrompts === 0 && requests.length === 0, { ...afterRoundTrip, requests: requests.length });

  // ── 2) 第二份：点「仅本次打开 / This session only」→ 当前标签加载、全局设置不持久化、新标签隔离、关闭重开恢复阻止 ──
  await openInRunningInstance(cdp, FILES[1]);
  await waitFor(cdp, `(${PROMPT_EXPR}).prompts === 1`, 20000);
  const second = await cdp.evaluate(PROMPT_EXPR);
  check('second-document-prompts-three-buttons',
    second.prompts === 1 && second.buttonCount === 3 && second.text.includes('remote-2.md') && !!second.session,
    { prompts: second.prompts, labels: second.labels, text: second.text.slice(0, 140) });
  await clickXY(cdp, second.session.x, second.session.y);
  await waitFor(cdp, `(${PROMPT_EXPR}).prompts === 0`, 10000);
  await waitFor(cdp, `(${IMAGES_EXPR}).some(i => i.hasSrc)`, 15000);
  const sessionImages = await cdp.evaluate(IMAGES_EXPR);
  const runtimeAfterSession = await cdp.evaluate(`window.__zieditTest?.getSettings?.()?.mdAllowRemoteImages`);
  const persistedAfterSession = readSetting('mdAllowRemoteImages');
  check('session-only-loads-without-persisting',
    sessionImages.some(i => i.hasSrc && i.src === TRACKER)
      && requests.includes(TRACKER)
      && runtimeAfterSession !== true
      && persistedAfterSession !== true,
    { images: sessionImages, runtimeSetting: runtimeAfterSession, persistedSetting: persistedAfterSession });
  report.shots.sessionAllowed = await screenshot(cdp, '03-session-allowed.png');

  // 跨标签隔离：打开 remote-3.md 仍默认阻止并弹窗
  const reqsBeforeThird = requests.length;
  await openInRunningInstance(cdp, FILES[2]);
  await waitFor(cdp, `(${PROMPT_EXPR}).prompts === 1`, 20000);
  const third = await cdp.evaluate(PROMPT_EXPR);
  const thirdBeforeAnswer = await cdp.evaluate(IMAGES_EXPR);
  check('session-only-isolated-from-new-tab',
    third.prompts === 1 && third.text.includes('remote-3.md')
      && thirdBeforeAnswer.every(i => !i.hasSrc)
      && requests.length === reqsBeforeThird,
    { prompts: third.prompts, images: thirdBeforeAnswer, newRequests: requests.length - reqsBeforeThird });
  await clickXY(cdp, third.block.x, third.block.y);
  await waitFor(cdp, `(${PROMPT_EXPR}).prompts === 0`, 10000);

  // 关闭标签回收临时许可：关闭 remote-2.md 后重开，不再自动加载远程图片
  await closeTabByName(cdp, path.basename(FILES[1]));
  const reqsBeforeReopen = requests.length;
  await openInRunningInstance(cdp, FILES[1]);
  const reopenedObserved = await observe(cdp, 1500);
  const reopenedImages = await cdp.evaluate(IMAGES_EXPR);
  check('session-only-cleared-after-tab-close',
    reopenedObserved.maxWithSrc === 0
      && reopenedImages.every(i => !i.hasSrc)
      && requests.length === reqsBeforeReopen,
    { ...reopenedObserved, images: reopenedImages, newRequests: requests.length - reqsBeforeReopen });

  // ── 3) 第四份：点「始终允许 / Always allow」→ 全局设置持久化为 true ──
  await openInRunningInstance(cdp, FILES[3]);
  await waitFor(cdp, `(${PROMPT_EXPR}).prompts === 1`, 20000);
  const fourth = await cdp.evaluate(PROMPT_EXPR);
  check('fourth-document-prompts', fourth.prompts === 1 && fourth.text.includes('remote-4.md') && !!fourth.always,
    { prompts: fourth.prompts, labels: fourth.labels });
  report.shots.alwaysPrompt = await screenshot(cdp, '04-always-prompt.png');
  await clickXY(cdp, fourth.always.x, fourth.always.y);
  await waitFor(cdp, `(${PROMPT_EXPR}).prompts === 0`, 10000);
  await waitFor(cdp, `window.__zieditTest?.getSettings?.()?.mdAllowRemoteImages === true`, 10000);
  await waitFor(cdp, `(${IMAGES_EXPR}).some(i => i.hasSrc)`, 15000);
  const allowedImages = await cdp.evaluate(IMAGES_EXPR);
  const persistedTrue = await waitSetting('mdAllowRemoteImages', true);
  check('always-enables-and-persists',
    persistedTrue === true && allowedImages.some(i => i.hasSrc && i.src === TRACKER) && requests.includes(TRACKER),
    { persisted: persistedTrue, images: allowedImages, requests: [...new Set(requests)] });
  report.shots.alwaysAllowed = await screenshot(cdp, '05-always-allowed.png');

  await switchMdMode(cdp, '即时渲染');
  await waitFor(cdp, `window.__zieditTest?.getMarkdownSurface?.()?.kernel?.mode === 'wysiwyg'`, 60000);
  await switchMdMode(cdp, '渲染预览');
  await waitFor(cdp, MD_READY, 60000);
  const allowedRoundTrip = await observe(cdp, 1200);
  check('allowed-never-prompts-again', allowedRoundTrip.maxPrompts === 0, allowedRoundTrip);

  // ── 4) 经真实设置面板显式关闭 → 新文档提示恢复 ──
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

  const beforeFifth = requests.length;
  await openInRunningInstance(cdp, FILES[4]);
  await waitFor(cdp, `(${PROMPT_EXPR}).prompts === 1`, 20000);
  const fifth = await cdp.evaluate(PROMPT_EXPR);
  const fifthImages = await cdp.evaluate(IMAGES_EXPR);
  check('prompt-returns-after-disable',
    fifth.prompts === 1 && fifth.text.includes('remote-5.md') && fifthImages.every(i => !i.hasSrc),
    { prompts: fifth.prompts, text: fifth.text.slice(0, 120), images: fifthImages });
  report.shots.fifthPrompt = await screenshot(cdp, '06-fifth-prompt.png');
  await clickXY(cdp, fifth.block.x, fifth.block.y);
  await waitFor(cdp, `(${PROMPT_EXPR}).prompts === 0`, 10000);
  const finalSeen = await observe(cdp, 1200);
  check('fifth-block-keeps-blocking',
    finalSeen.maxPrompts === 0 && finalSeen.maxWithSrc === 0 && requests.length === beforeFifth,
    { ...finalSeen, newRequests: requests.length - beforeFifth });

  report.verdict = report.checks.every(c => c.pass);
} catch (e) { report.error = String(e); console.error(e); }
finally { await cdp?.close(); await killChild(child); }
fs.writeFileSync(reportPath, JSON.stringify(report, null, 2));
console.log(JSON.stringify({ verdict: report.verdict, checks: report.checks.map(c => [c.name, c.pass]), output: path.relative(RUN_DIR, reportPath) }));
if (!report.verdict) process.exit(1);
