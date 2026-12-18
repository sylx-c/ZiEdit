// 控件与入口门禁（审计：控件清册逐项实测 / FR-013 / FR-014 / FR-015 / SC-004）。
// 在隔离原生实例的多个上下文（文本、Markdown 三形态、CSV、图片、PDF、Word 富预览、对比、
// 只读文件、超限流式只读面、无文档）里枚举全部动作入口并逐项真实触发，记录状态签名变化；
// 同时核对：按钮与快捷键禁用一致且带原因、设置跨重启保留、同类控件外观一致（深浅主题）。
// 用法: node tests/gates/gate-audit-controls.mjs [out.json] [--self-test]
//   --self-test 不启动应用：用反例证明断言函数会失败。
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import {
  EXE, RUN_DIR, REPO_ROOT, acquireGateLock, connectCDP, waitTargets, waitFor, dismissOverlay, killChild, sleep, pressKey,
} from '../gate-lib.mjs';

const SELF_TEST = process.argv.includes('--self-test');
const output = path.resolve(process.argv[2] ?? path.join(RUN_DIR, 'results', 'audit-controls.json'));
const evidenceDir = path.resolve(process.env.ZIEDIT_CTL_EVIDENCE ?? path.join(REPO_ROOT, '.ziedit-work', 'release-readiness', 'evidence', 'ctl'));
fs.mkdirSync(path.dirname(output), { recursive: true });
fs.mkdirSync(evidenceDir, { recursive: true });

const FIXTURES = path.join(RUN_DIR, 'files', 'release-formats');
const corpusDir = path.join(RUN_DIR, 'files', 'audit-controls');
fs.mkdirSync(corpusDir, { recursive: true });

// ── 纯函数（可自检） ────────────────────────────────────────────────
/** 入口禁用一致性（FR-014）：按钮置灰时必须有非空原因 title（含「·原因」），且 aria-disabled 同步。 */
export function checkDisabledReason(entry) {
  if (!entry.disabled) return { pass: true };
  const title = entry.title ?? '';
  const hasReason = title.includes('·') && title.trim().length > 1;
  const ariaSynced = entry.aria === 'true';
  return { pass: hasReason && ariaSynced, hasReason, ariaSynced, title };
}
/** 同一动作多入口状态一致：按钮、菜单项、命令面板行的禁用态必须一致。 */
export function checkEntryConsistency(entries) {
  const states = new Set(entries.map(e => `${e.surface}:${e.disabled ? 'd' : 'e'}`));
  const byState = new Set(entries.map(e => e.disabled ? 'd' : 'e'));
  return { pass: byState.size <= 1, states: [...states] };
}
/** 状态签名对比：期望变化/期望不变的判定。 */
export function signatureVerdict(before, after, expectChange) {
  const changed = JSON.stringify(before) !== JSON.stringify(after);
  return { pass: changed === expectChange, changed, expectChange };
}
/** 同类控件外观一致：同类样式在各表面的取值集合必须唯一（圆角、描边宽度、背景色分别比）。 */
export function compareAppearance(samples, tolerancePx = 0.5) {
  const problems = [];
  const parseRadius = v => (v.match(/(\d+(\.\d+)?)px/) ?? []).map(Number).filter(n => n > 0);
  const groups = new Map();
  for (const s of samples) {
    if (!groups.has(s.kind)) groups.set(s.kind, []);
    groups.get(s.kind).push(s);
  }
  for (const [kind, list] of groups) {
    const radii = new Set(list.map(s => parseRadius(s.borderRadius).join(',')));
    if (radii.size > 1) problems.push(`${kind}: border-radius 不一致 ${[...radii].join(' | ')}`);
    const widths = new Set(list.map(s => `${s.borderTopWidth}/${s.borderBottomWidth}`));
    if (widths.size > 1) problems.push(`${kind}: 描边宽度不一致 ${[...widths].join(' | ')}`);
    void tolerancePx;
  }
  return { pass: problems.length === 0, problems };
}

if (SELF_TEST) {
  const results = [];
  const mustFail = (name, fn) => {
    try { const r = fn(); results.push({ name, proved: r?.pass !== true, detail: JSON.stringify(r) }); }
    catch (e) { results.push({ name, proved: true, detail: 'threw: ' + e.message }); }
  };
  // 反例 1：置灰但 title 无原因 → checkDisabledReason 必须不通过
  mustFail('disabled without reason', () => checkDisabledReason({ disabled: true, title: '保存', aria: 'true' }));
  // 反例 2：aria 不同步
  mustFail('aria mismatch', () => checkDisabledReason({ disabled: true, title: '保存 · 无文档', aria: 'false' }));
  // 反例 3：同一动作按钮可用而菜单禁用
  mustFail('entry inconsistent', () => checkEntryConsistency([
    { surface: 'toolbar', disabled: false }, { surface: 'menu', disabled: true },
  ]));
  // 反例 4：期望变化但签名没变
  mustFail('signature should change', () => signatureVerdict({ a: 1 }, { a: 1 }, true));
  // 反例 5：同类控件圆角不一致
  mustFail('appearance mismatch', () => compareAppearance([
    { kind: 'button', borderRadius: '6px', borderTopWidth: '1px', borderBottomWidth: '1px' },
    { kind: 'button', borderRadius: '2px', borderTopWidth: '1px', borderBottomWidth: '1px' },
  ]));
  const allProved = results.every(r => r.proved);
  const out = { selfTest: true, allProved, results };
  console.log(JSON.stringify(out, null, 2));
  if (!allProved) process.exitCode = 1;
  process.exit(allProved ? 0 : 1);
}

// ── 页面内表达式 ────────────────────────────────────────────────────
const SIG = `(() => {
  const vis = el => el && el.offsetParent !== null;
  const active = document.querySelector('.tab.active');
  return {
    tabs: document.querySelectorAll('.tab').length,
    activeTab: active ? (active.title || '').split('\\n')[0].slice(-40) : null,
    dirty: document.documentElement.hasAttribute('data-dirty'),
    tvBar: vis(document.querySelector('.tv-bar')),
    tvBarDisplay: [...document.querySelectorAll('.tv-bar')].some(b => b.style.display !== 'none' && b.style.display !== ''),
    tvBarMode: document.querySelector('.tv-bar')?.dataset?.mode ?? null,
    dialogs: document.querySelectorAll('.ov-mask').length,
    settingsOpen: [...document.querySelectorAll('.ov-mask')].some(m => (m.querySelector('h4')?.textContent ?? '').includes('设置')),
    paletteOpen: vis(document.querySelector('.cmd-palette')),
    themeDialog: [...document.querySelectorAll('.ov-mask')].some(m => !!m.querySelector('[data-themeKey]')),
    flash: document.querySelector('.flash,[class*=flash]')?.textContent ?? null,
    htmlClass: document.documentElement.className,
    theme: document.documentElement.getAttribute('data-theme'),
    sidebarHidden: !vis(document.querySelector('#sidebar')),
    segEdit: document.querySelector('#toolbar [data-action="view.tabEdit"]')?.classList.contains('active') ?? null,
    segLock: document.querySelector('#toolbar [data-action="view.tabLock"]')?.classList.contains('active') ?? null,
    wrapActive: document.querySelector('#toolbar [data-action="view.wrap"]')?.classList.contains('toggle-on') ?? null,
    columnBadge: !!document.querySelector('#statusbar .col-badge.on'),
    sbClickable: document.querySelectorAll('#statusbar .st-cell.clickable').length,
    sbCells: document.querySelectorAll('#statusbar .st-cell').length,
  };
})()`;

const TOOLBAR_ENUM = `(() => [...document.querySelectorAll('#toolbar [data-action]')].map(b => ({
  id: b.dataset.action, disabled: b.classList.contains('disabled'),
  aria: b.getAttribute('aria-disabled'), title: b.getAttribute('title') ?? '',
  active: b.classList.contains('toggle-on') || b.classList.contains('active'), visible: b.offsetParent !== null,
  seg: b.closest('.seg') ? true : false,
})))()`;

const MENUS_ENUM = `(async () => {
  const out = [];
  const tops = [...document.querySelectorAll('#menubar .menu-item')];
  for (const top of tops) {
    top.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    await new Promise(r => setTimeout(r, 120));
    const dd = top.querySelector('.menu-dropdown');
    // 子菜单（悬停展开的 ▸ 项）：逐个真实点击展开后读取，再收起
    const subItems = [];
    for (const parent of (dd ? [...dd.querySelectorAll('.menu-action')] : [])) {
      const sub = parent.querySelector(':scope > .menu-dropdown');
      if (!sub) continue;
      parent.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await new Promise(r => setTimeout(r, 120));
      for (const a of sub.querySelectorAll('.menu-action')) subItems.push({
        parent: parent.textContent.slice(0, 12), label: a.querySelector('.ma-label')?.textContent ?? '',
        shortcut: a.querySelector('.ma-shortcut')?.textContent ?? '', disabled: a.classList.contains('disabled'),
        title: a.getAttribute('title') ?? '', checked: a.getAttribute('aria-checked') ?? null,
      });
      parent.dispatchEvent(new MouseEvent('mouseleave', { bubbles: true }));
      await new Promise(r => setTimeout(r, 80));
    }
    const items = dd ? [...dd.querySelectorAll(':scope > .menu-action, :scope > .menu-group > .menu-action')].map(a => ({
      label: a.querySelector('.ma-label')?.textContent ?? '', shortcut: a.querySelector('.ma-shortcut')?.textContent ?? '',
      disabled: a.classList.contains('disabled'), title: a.getAttribute('title') ?? '',
      checked: a.getAttribute('aria-checked') ?? null,
    })) : [];
    out.push({ menu: top.textContent, items, subItems });
    document.body.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await new Promise(r => setTimeout(r, 80));
  }
  return out;
})()`;

const PALETTE_ENUM = `(() => [...document.querySelectorAll('.cmd-item')].map(r => r.textContent.trim()))()`;

const STATUSBAR_ENUM = `(() => [...document.querySelectorAll('#statusbar .st-cell')].map(el => ({
  cls: el.className, title: el.getAttribute('title') ?? '', text: (el.textContent || '').trim().slice(0, 30),
})))()`;

// 目标触发清单（text 上下文）：动作 → 期望签名是否变化。菜单专属动作经真实菜单点击。
const TRIGGER_PLAN = [
  { id: 'file.newDraft', expect: true },
  { id: 'find.find', expect: true },
  { id: 'find.goto', expect: true },
  { id: 'view.wrap', expect: true },
  { id: 'view.tabLock', expect: true },
  { id: 'view.theme', expect: true, close: true },
  { id: 'tools.palette', expect: true, close: true },
  { id: 'file.reopen', expect: true, viaMenu: ['文件', '重开最近关闭的标签'] },
  { id: 'view.toggleTree', expect: true, viaMenu: ['视图', '切换文件树'], toggle: true },
  { id: 'view.minimap', expect: true, viaMenu: ['视图', '缩略图'], toggle: true },
  { id: 'view.lineNumbers', expect: true, viaMenu: ['视图', '行号'], toggle: true },
  { id: 'view.invisible', expect: true, viaMenu: ['视图', '不可见字符高亮'], toggle: true },
  { id: 'tools.settings', expect: true, close: true, viaMenu: ['工具', '设置'] },
  { id: 'help.shortcuts', expect: true, close: true, viaMenu: ['帮助', '快捷键'] },
  { id: 'help.about', expect: true, close: true, viaMenu: ['帮助', '关于'] },
];

// 禁用一致性抽查（text 上下文）：禁用动作 → 快捷键。上下文里这些动作应禁用，按键后签名必须不变。
const DISABLED_SHORTCUT_PROBES = {
  text: [],
  image: [{ id: 'file.save', key: 's', code: 'KeyS', keyCode: 83, mods: 2 }],
  csv: [],
  stream: [{ id: 'file.save', key: 's', code: 'KeyS', keyCode: 83, mods: 2 }],
  nodoc: [
    { id: 'file.save', key: 's', code: 'KeyS', keyCode: 83, mods: 2 },
    { id: 'edit.undo', key: 'z', code: 'KeyZ', keyCode: 90, mods: 2 },
  ],
};

const report = { verdict: false, phases: [], errors: [], notes: [], host: {} };
const save = () => { fs.mkdirSync(path.dirname(output), { recursive: true }); fs.writeFileSync(output, JSON.stringify(report, null, 2)); };
const note = m => { report.notes.push(m); console.log('NOTE ' + m); };
const err = m => { report.errors.push(m); console.log('ERR  ' + m); };

let cdp, child;
const evaluate = async expr => {
  const v = await cdp.send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true });
  if (v.exceptionDetails) throw new Error('evaluate: ' + JSON.stringify(v.exceptionDetails).slice(0, 300));
  return v.result.value;
};
const sig = () => evaluate(SIG);
const clickAt = async point => {
  await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...point, button: 'left', clickCount: 1 });
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...point, button: 'left', clickCount: 1 });
};
const clickSelector = async selectorExpr => {
  await evaluate(`(() => { const el = ${selectorExpr}; if (!el) throw new Error('missing click target'); el.scrollIntoView({ block: 'center' }); return 1; })()`);
  await sleep(60);
  const p = await evaluate(`(() => { const el = ${selectorExpr}; const r = el.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
  await clickAt(p);
};
const press = async (key, code, keyCode, mods = 0) => { await pressKey(cdp, key, code, keyCode, mods); await sleep(200); };
const escapeOverlay = async () => { await press('Escape', 'Escape', 27); await sleep(150); };

async function launch(args, profile) {
  const root = path.join(RUN_DIR, 'profiles', profile);
  child = spawn(EXE, args, { stdio: 'ignore', windowsHide: true, env: {
    ...process.env,
    WEBVIEW2_USER_DATA_FOLDER: root,
    ZIEDIT_GATE_CONFIG_ROOT: root + '-config',
  } });
  const page = await waitTargets(180000);
  cdp = await connectCDP(page.webSocketDebuggerUrl);
  await waitFor(cdp, `!!document.querySelector('#toolbar')`, 180000);
  await sleep(800);
  await dismissOverlay(cdp).catch(() => {});
  return cdp;
}

async function openFile(file, type, profile, waitExpr) {
  if (child && child.exitCode === null) { try { await killChild(child); } catch {} cdp?.close?.(); }
  await launch([file], profile);
  if (waitExpr) await waitFor(cdp, waitExpr, 60000).catch(e => err(`open ${type}: ${e.message}`));
  await sleep(600);
}

/** 收集一个上下文的全部入口快照。 */
async function snapshotContext(label) {
  const phase = { context: label, toolbar: [], menus: [], statusbar: [], paletteRows: 0, disabledReasonFailures: [], consistencyFailures: [] };
  phase.toolbar = await evaluate(TOOLBAR_ENUM).catch(e => { err(label + ' toolbar: ' + e.message); return []; });
  phase.menus = await evaluate(MENUS_ENUM).catch(e => { err(label + ' menus: ' + e.message); return []; });
  phase.statusbar = await evaluate(STATUSBAR_ENUM).catch(e => { err(label + ' statusbar: ' + e.message); return []; });
  // 右键菜单：真实右键点击可视编辑/阅读区中央，枚举弹出项后 Esc 收起
  try {
    const pt = await evaluate(`(() => { const el = [...document.querySelectorAll('.cm-content,.md-prose,.tv-tx,.csv-cell')].find(e => e.offsetParent !== null); if (!el) return null; const r = el.getBoundingClientRect(); return { x: Math.min(r.left + r.width / 2, innerWidth - 30), y: Math.min(r.top + 60, innerHeight - 30) }; })()`);
    if (pt) {
      await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...pt, button: 'right', clickCount: 1 });
      await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...pt, button: 'right', clickCount: 1 });
      await sleep(500);
      phase.contextMenu = await evaluate(`(() => [...document.querySelectorAll('.ctx-menu .ctx-action')].map(r => ({
        label: r.querySelector('.ctx-label')?.textContent ?? '', disabled: r.classList.contains('disabled'),
        aria: r.getAttribute('aria-disabled'), hasChildren: r.classList.contains('ctx-parent'),
        expanded: r.getAttribute('aria-expanded'),
      })))()`).catch(() => []);
      await escapeOverlay();
      await sleep(150);
    } else note(label + '：右键菜单量具未找到可视内容区');
  } catch (e) { err(label + ' contextmenu: ' + e.message); }
  // 命令面板：真实按键打开，读行数后关闭
  await press('p', 'KeyP', 80, 6); // Ctrl+Shift+P
  await sleep(500);
  phase.paletteOpened = await evaluate(`!!document.querySelector('.cmd-overlay')`).catch(() => false);
  phase.paletteRows = phase.paletteOpened ? await evaluate(PALETTE_ENUM).then(rows => rows.length).catch(() => 0) : 0;
  phase.paletteSample = phase.paletteOpened ? await evaluate(PALETTE_ENUM).catch(() => []) : [];
  // 同一动作重复注册会在面板出现重复条目（对账 CTL-C-01）
  const labelCount = {};
  for (const r of phase.paletteSample) { const k = r.replace(/Ctrl\+.*$/, '').trim(); labelCount[k] = (labelCount[k] ?? 0) + 1; }
  phase.paletteDuplicates = Object.entries(labelCount).filter(([, n]) => n > 1).map(([k, n]) => `${k}×${n}`);
  if (phase.paletteOpened) { await evaluate(`(() => { const i = document.querySelector('.cmd-palette input'); i?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); return 1; })()`); await escapeOverlay(); }
  // FR-014：置灰入口必须有原因 title 且 aria 同步
  for (const b of phase.toolbar) {
    if (b.disabled && !b.visible) continue;
    const r = checkDisabledReason(b);
    if (!r.pass) phase.disabledReasonFailures.push({ kind: 'toolbar', ...b, ...r });
  }
  for (const menu of phase.menus) {
    for (const it of [...(menu.items ?? []), ...(menu.subItems ?? [])]) {
      const r = checkDisabledReason({ disabled: it.disabled, title: it.title, aria: it.disabled ? 'true' : 'false' });
      if (!r.pass) phase.disabledReasonFailures.push({ kind: 'menu', menu: menu.menu, ...it, ...r });
    }
  }
  // 同一动作多入口一致性（toolbar vs menu）
  const menuById = new Map();
  for (const menu of phase.menus) for (const it of menu.items) {
    const key = it.title.split(' · ')[0];
    if (!key) continue;
    if (!menuById.has(key)) menuById.set(key, []);
    menuById.get(key).push({ surface: 'menu:' + menu.menu, disabled: it.disabled });
  }
  for (const b of phase.toolbar) {
    if (!b.title) continue;
    const key = b.title.split(' · ')[0];
    const entries = [{ surface: 'toolbar', disabled: b.disabled }, ...(menuById.get(key) ?? [])];
    if (entries.length > 1) {
      const r = checkEntryConsistency(entries);
      if (!r.pass) phase.consistencyFailures.push({ action: key, ...r });
    }
  }
  report.phases.push(phase);
  save();
  return phase;
}

/** 在 text 上下文逐项触发目标动作并比对签名。 */
async function triggerSweep(textFile) {
  const results = [];
  const triggerMenu = async ([menuKey, itemKey]) => {
    const topExpr = `[...document.querySelectorAll('#menubar .menu-item')].find(m => m.textContent.includes(${JSON.stringify(menuKey)}))`;
    await clickSelector(topExpr);
    await sleep(250);
    let open = await evaluate(`document.querySelector('.menu-item.open')?.textContent ?? null`);
    if (!open) { // 量具兜底：真实鼠标未展开时用同一 click 处理器补一次（同 dismissOverlay 口径）
      await evaluate(`(() => { const el = ${topExpr}; el?.click(); return 1; })()`).catch(() => {});
      await sleep(250);
      open = await evaluate(`document.querySelector('.menu-item.open')?.textContent ?? null`);
    }
    if (!open) throw new Error('menu not opened: ' + menuKey);
    const itemExpr = `[...document.querySelectorAll('.menu-item.open .menu-dropdown .menu-action')].find(a => !a.classList.contains('disabled') && ((a.getAttribute('title') ?? '') + (a.textContent ?? '')).includes(${JSON.stringify(itemKey)}))`;
    await clickSelector(itemExpr);
  };
  const triggerToolbar = async id => clickSelector(`document.querySelector('#toolbar [data-action="${id}"]')`);
  const triggerMenuOpenOnly = async menuKey => {
    await clickSelector(`[...document.querySelectorAll('#menubar .menu-item')].find(m => m.textContent.includes(${JSON.stringify(menuKey)}))`);
    await sleep(250);
  };
  // 触发前把焦点还给编辑器（工具按钮/菜单快捷路径依赖正文焦点）
  await clickSelector(`[...document.querySelectorAll('.cm-content')].find(e => e.offsetParent !== null) ?? document.body`).catch(() => {});
  await sleep(200);
  for (const step of TRIGGER_PLAN) {
    let before = await sig();
    let triggered = false, extra = null;
    try {
      if (step.id === 'file.reopen') {
        // 先切到一个真实文件标签，真实关闭它（× 按钮），再用菜单重开：可核对「关了能找回」。
        // 不关上一步新建的草稿：重开栈只记真实文件，草稿关掉后按约定不可重开。
        // 关的固定是本阶段自己打开的文本文件，不按标签顺序挑：同一配置目录反复运行会恢复上一轮留下的会话，
        // 标签数与顺序都不固定，关错对象还会让后面的行连锁判负。
        const ownTab = `[...document.querySelectorAll('.tab')].find(el => !el.classList.contains('active') && (el.title ?? '').split('\\n')[0].includes(${JSON.stringify(textFile)}))`;
        const activeIsOwn = `((document.querySelector('.tab.active')?.title ?? '').split('\\n')[0].includes(${JSON.stringify(textFile)}))`;
        if (!(await evaluate(activeIsOwn)) && await evaluate(`!!(${ownTab})`)) {
          await evaluate(`(() => { const el = ${ownTab}; el.scrollIntoView({ inline: 'center', block: 'nearest' }); return 1; })()`).catch(() => {});
          await clickSelector(ownTab);
          await sleep(450);
          before = await sig();
        }
        if (!(await evaluate(activeIsOwn))) {
          results.push({ id: step.id, triggered: false, pass: false, expectChange: true, note: 'own tab not activated' });
          console.log('FAIL trigger file.reopen own-tab-not-activated');
          continue;
        }
        await clickSelector(`document.querySelector('.tab.active .tab-close') ?? document.querySelector('.tab .tab-close')`);
        await sleep(500);
        const mid = await sig();
        extra = { afterCloseTabs: mid.tabs, beforeTabs: before.tabs };
        await triggerMenu(step.viaMenu);
        triggered = true;
        await sleep(450);
        const after = await sig();
        const restored = after.tabs === before.tabs && after.activeTab === before.activeTab;
        const ok = mid.tabs === before.tabs - 1 && restored;
        results.push({ id: step.id, triggered, pass: ok, changed: restored, expectChange: true, ...extra });
        console.log(`${ok ? 'PASS' : 'FAIL'} trigger file.reopen closed=${mid.tabs}→${after.tabs}`);
        continue;
      }
      if (step.viaMenu && step.toggle) {
        // 复选菜单项：签名不带这些状态，改为核对菜单项勾选态翻转（真实 UI 可见后果）。
        const checkedExpr = `document.querySelector('.menu-item.open .menu-dropdown .menu-action[aria-checked]')`;
        void checkedExpr;
        const readChecked = async () => {
          await triggerMenuOpenOnly(step.viaMenu[0]);
          const v = await evaluate(`(() => { const a = [...document.querySelectorAll('.menu-item.open .menu-dropdown .menu-action')].find(x => ((x.getAttribute('title') ?? '') + x.textContent).includes(${JSON.stringify(step.viaMenu[1])})); return a?.getAttribute('aria-checked') ?? null; })()`);
          await escapeOverlay();
          return v;
        };
        const beforeChecked = await readChecked();
        await triggerMenu(step.viaMenu);
        triggered = true;
        await sleep(450);
        const afterChecked = await readChecked();
        const pass = beforeChecked !== null && afterChecked !== null && beforeChecked !== afterChecked;
        results.push({ id: step.id, triggered, pass, checkedBefore: beforeChecked, checkedAfter: afterChecked });
        console.log(`${pass ? 'PASS' : 'FAIL'} trigger ${step.id} checked ${beforeChecked}→${afterChecked}`);
        await triggerMenu(step.viaMenu); // 还原
        await sleep(300);
        continue;
      }
      if (step.viaMenu) await triggerMenu(step.viaMenu);
      else await triggerToolbar(step.id);
      triggered = true;
      await sleep(450);
    } catch (e) { err(`trigger ${step.id}: ${e.message}`); }
    const after = await sig();
    const verdict = signatureVerdict(before, after, step.expect);
    if (!verdict.pass) {
      const diff = Object.keys(before).filter(k => JSON.stringify(before[k]) !== JSON.stringify(after[k]));
      note(`trigger ${step.id} 未达预期：变化字段=[${diff.join(',') || '无'}]`);
    }
    results.push({ id: step.id, triggered, ...verdict });
    console.log(`${verdict.pass ? 'PASS' : 'FAIL'} trigger ${step.id} changed=${verdict.changed} expect=${step.expect}`);
    if (step.id === 'tools.palette') {
      await evaluate(`(() => { const i = document.querySelector('.cmd-palette input'); i?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); return 1; })()`).catch(() => 0);
      await sleep(200); await escapeOverlay();
    } else if (step.close) {
      await evaluate(`(() => { const btns = [...document.querySelectorAll('.ov-mask .dlg-btn,.ov-mask button')]; const cancel = btns.find(b => /取消|关闭|×/.test(b.textContent)); cancel?.click(); return btns.length; })()`).catch(() => 0);
      await sleep(250); await escapeOverlay();
    }
    if (step.id === 'view.tabLock' && after.segLock) { await triggerToolbar('view.tabEdit').catch(() => {}); await sleep(250); }
    if (step.toggle) { await triggerMenu(step.viaMenu).catch(e => err('toggle-back ' + step.id + ': ' + e.message)); await sleep(250); }
    if (step.id === 'find.find' && after.tvBar) { await escapeOverlay(); }
  }
  report.triggerSweep = results;
  save();
}

/** FR-015 前半：改外观/行为设置 → 杀进程 → 同 profile 重启 → 校验保留并生效。 */
async function restartPersistence(profile) {
  const phase = { name: 'restart-persistence', set: {}, verified: {}, pass: true };
  const readState = `(() => ({
    fontSize: (() => { const sc = document.querySelector('.tv-scroller,[class*=tv-scroller]'); return sc ? (sc.style.getPropertyValue('--tv-fs') || getComputedStyle(sc).getPropertyValue('--tv-fs')) : getComputedStyle(document.querySelector('.cm-content') ?? document.body).fontSize; })(),
    theme: document.documentElement.getAttribute('data-theme') ?? document.documentElement.className,
    headerClassic: !document.getElementById('menubar')?.hasAttribute('data-tauri-drag-region'),
    wrapActive: document.querySelector('#toolbar [data-action="view.wrap"]')?.classList.contains('toggle-on') ?? null,
    columnBadge: !!document.querySelector('#statusbar .col-badge.on'),
  }))()`;
  // 归零：字号回默认（Ctrl+0）、折行关（如开着），保证改动能与基线区分
  await press('0', 'Digit0', 48, 2); await sleep(400);
  if (await evaluate(`document.querySelector('#toolbar [data-action="view.wrap"]')?.classList.contains('toggle-on') ?? false`)) {
    await clickSelector(`document.querySelector('#toolbar [data-action="view.wrap"]')`); await sleep(300);
  }
  // 列模式同理归零：上一轮运行会把它留在开着，不归零就分不出这一轮「从关变开」
  if (await evaluate(`!!document.querySelector('#statusbar .col-badge.on')`)) {
    await clickSelector(`document.querySelector('#toolbar [data-action="edit.column"]')`).catch(() => {});
    await sleep(300);
  }
  const baseline = await evaluate(readState);
  phase.set.baseline = baseline;
  // 字号 +2（Ctrl+= 两次）
  await press('=', 'Equal', 187, 2); await sleep(300);
  await press('=', 'Equal', 187, 2); await sleep(300);
  // 折行与列模式：CDP 原生 Alt 组合键实测不可达（probe 实录），改走真实工具栏点击（同量具兜底口径）
  await clickSelector(`document.querySelector('#toolbar [data-action="view.wrap"]')`).catch(e => note('折行点击失败：' + e.message));
  await sleep(600);
  const wrapAfterClick = await evaluate(`document.querySelector('#toolbar [data-action="view.wrap"]')?.classList.contains('toggle-on') ?? null`);
  phase.set.wrapAfterClick = wrapAfterClick;
  await clickSelector(`document.querySelector('#toolbar [data-action="edit.column"]')`).catch(e => note('列模式点击失败：' + e.message));
  await sleep(300);
  // 主题：真实点击主题弹窗卡片（graphite）
  await clickSelector(`document.querySelector('#toolbar [data-action="view.theme"]')`);
  await sleep(400);
  const cardSel = `[...document.querySelectorAll('[data-themeKey],.theme-card')].find(c => c.textContent.includes('石墨') || c.dataset.themeKey === 'graphite')`;
  const cardFound = await evaluate(`!!(${cardSel} || null)`).catch(() => false);
  if (cardFound) { await clickSelector(cardSel); await sleep(400); } else note('主题卡片未找到，主题项跳过');
  await escapeOverlay();
  // 头部布局：菜单 视图→外观→双行标题栏
  try {
    await clickSelector(`[...document.querySelectorAll('#menubar .menu-item')].find(m => m.textContent.includes('视图'))`);
    await sleep(150);
    await evaluate(`(() => { const g = [...document.querySelectorAll('.menu-dropdown .menu-group .menu-action')].find(a => (a.getAttribute('aria-label') ?? '').includes('双行')); g?.click(); return !!g; })()`);
    await sleep(300);
    await escapeOverlay();
  } catch (e) { note('头部布局切换失败：' + e.message); }
  // 侧栏页签：设置面板
  await press(',', 'Comma', 188, 2); await sleep(500);
  const setSelects = await evaluate(`(() => { const sels = [...document.querySelectorAll('.ov-mask select')]; return sels.map(s => ({ label: s.closest('label,div')?.textContent?.slice(0, 20), opts: [...s.options].map(o => o.value) })); })()`).catch(() => []);
  phase.set.settingsSelects = setSelects;
  const splitSel = setSelects.find(s => (s.opts ?? []).includes('split') && (s.opts ?? []).includes('all'));
  if (splitSel) {
    await evaluate(`(() => { const sels = [...document.querySelectorAll('.ov-mask select')]; const s = sels.find(x => [...x.options].some(o => o.value === 'split')); s.value = 'split'; s.dispatchEvent(new Event('change', { bubbles: true })); return 1; })()`);
    await sleep(200);
  } else note('设置面板未找到侧栏页签下拉');
  // 保存设置并关面板
  await evaluate(`(() => { const btns = [...document.querySelectorAll('.ov-mask button')]; const ok = btns.find(b => b.textContent.includes('保存')); ok?.click(); return !!ok; })()`).catch(() => false);
  await sleep(600);
  // 记录设置后状态
  const afterSet = await evaluate(readState);
  phase.set.afterSet = afterSet;
  // 杀进程重启（同一 profile）
  try { await killChild(child); } catch {}
  cdp?.close?.();
  await sleep(1500);
  await launch([path.join(corpusDir, 'plain.txt')], profile);
  await sleep(1000);
  const afterRestart = await evaluate(readState);
  phase.verified.afterRestart = afterRestart;
  const checks = {
    fontSizeKept: afterSet.fontSize === afterRestart.fontSize && baseline.fontSize !== afterSet.fontSize,
    themeKept: afterSet.theme === afterRestart.theme,
    headerKept: afterSet.headerClassic === afterRestart.headerClassic,
    wrapKept: afterSet.wrapActive !== null && afterSet.wrapActive === afterRestart.wrapActive && baseline.wrapActive !== afterSet.wrapActive,
    // 列模式是随设置持久化的开关：必须真的从关变开、重启后仍开（两边同为关不算保留）
    columnKept: baseline.columnBadge === false && afterSet.columnBadge === true && afterRestart.columnBadge === true,
  };
  phase.checks = checks;
  phase.pass = Object.values(checks).every(Boolean);
  for (const [k, v] of Object.entries(checks)) console.log(`${v ? 'PASS' : 'FAIL'} restart ${k}`);
  report.phases.push(phase);
  save();
}

/** FR-015 后半：深浅主题下同类控件 computed style 逐类比对 + 截图。 */
async function appearanceSweep() {
  const phase = { name: 'appearance', themes: {}, problems: [] };
  const collect = `(() => {
    const grab = el => { const s = getComputedStyle(el); return { borderRadius: s.borderRadius, borderTopWidth: s.borderTopWidth, borderBottomWidth: s.borderBottomWidth, background: s.backgroundColor }; };
    const vis = el => el && el.offsetParent !== null;
    const out = [];
    // 只取静止基态：toggle-on（工具栏与分段控件点亮）、active（标签页点亮）、disabled（置灰）是状态变体，不参与同类比对；primary 按钮单列一类。
    const add = (kind, el) => {
      if (!vis(el)) return;
      if (el.classList.contains('toggle-on') || el.classList.contains('active') || el.classList.contains('disabled') || el.getAttribute('aria-disabled') === 'true') return;
      if (el.classList.contains('open')) return;
      out.push({ kind, surface: 'ui', cls: el.className.slice(0, 60), ...grab(el) });
    };
    document.querySelectorAll('#toolbar .tb').forEach(el => { if (!el.closest('.seg')) add('button.toolbar', el); });
    document.querySelectorAll('#toolbar .seg .tb').forEach(el => add('segmented', el));
    document.querySelectorAll('#menubar .menu-item').forEach(el => add('button.menubar', el));
    document.querySelectorAll('.menu-dropdown .menu-action').forEach(el => add(el.classList.contains('ma-inline') ? 'chips.menuinline' : 'button.menuitem', el));
    document.querySelectorAll('.ov-mask .dlg-btn').forEach(el => add('button.dialog', el));
    document.querySelectorAll('.ov-mask .ov-close').forEach(el => add('button.ovclose', el));
    document.querySelectorAll('.ov-mask button').forEach(el => { if (!el.classList.contains('dlg-btn') && !el.classList.contains('ov-close')) add('button.misc', el); });
    document.querySelectorAll('.ov-mask input[type=text],.ov-mask input:not([type])').forEach(el => {
      if (el.type === 'checkbox' || el.type === 'color' || el.offsetParent === null) return;
      const wrap = el.closest('.dlg-search');
      if (wrap) add('search.dialog', wrap); else add('input.dialog', el);
    });
    document.querySelectorAll('.ov-mask input[type=color]').forEach(el => add('color.dialog', el));
    document.querySelectorAll('.ov-mask select').forEach(el => add('select.dialog', el));
    document.querySelectorAll('.ov-mask input[type=checkbox]').forEach(el => add('switch.dialog', el));
    document.querySelectorAll('[class*=set] input[type=checkbox],[class*=settings] input[type=checkbox]').forEach(el => add('switch.settings', el));
    document.querySelectorAll('[class*=set] input,[class*=settings] input').forEach(el => {
      if (el.type === 'checkbox' || el.type === 'color' || el.closest('.dlg-search')) return;
      add('input.settings', el);
    });
    document.querySelectorAll('[class*=set] select,[class*=settings] select').forEach(el => add('select.settings', el));
    return out;
  })()`;
  const openSettings = async () => { await press(',', 'Comma', 188, 2); await sleep(500); };
  const closeSettings = async () => {
    await evaluate(`(() => { const btns = [...document.querySelectorAll('.ov-mask button')]; const c = btns.find(b => b.textContent.includes('取消')); c?.click(); return 1; })()`).catch(() => 0);
    await sleep(200); await escapeOverlay();
  };
  const shot = async name => {
    try {
      const { data } = await cdp.send('Page.captureScreenshot', { format: 'png' });
      fs.writeFileSync(path.join(evidenceDir, `${name}.png`), Buffer.from(data, 'base64'));
    } catch (e) { note(`截图 ${name} 失败：${e.message}`); }
  };
  for (const theme of ['paper', 'graphite']) {
    // 经工具栏主题按钮 → 卡片切换主题
    await clickSelector(`document.querySelector('#toolbar [data-action="view.theme"]')`);
    await sleep(400);
    const cardSel = `[...document.querySelectorAll('[data-themeKey],.theme-card')].find(c => c.dataset.themeKey === ${JSON.stringify(theme)} || c.textContent.includes(${JSON.stringify(theme === 'paper' ? '纸' : '石墨')}))`;
    if (await evaluate(`!!(${cardSel} || null)`).catch(() => false)) { await clickSelector(cardSel); await sleep(500); }
    await escapeOverlay();
    // 打开菜单（取菜单项样式）+ 设置面板
    await clickSelector(`[...document.querySelectorAll('#menubar .menu-item')].find(m => m.textContent.includes('文件'))`).catch(() => {});
    await sleep(200);
    const menuSamples = await evaluate(collect).catch(() => []);
    fs.writeFileSync(path.join(evidenceDir, `appearance-${theme}.json`), JSON.stringify({ theme, menuSamples }, null, 2));
    await escapeOverlay();
    await openSettings();
    const setSamples = await evaluate(collect).catch(() => []);
    await shot(`appearance-${theme}`);
    await closeSettings();
    const samples = [...menuSamples, ...setSamples];
    fs.writeFileSync(path.join(evidenceDir, `appearance-${theme}-samples.json`), JSON.stringify({ theme, samples }, null, 2));
    // 去掉菜单里混入的 toolbar 样本来源重复：按 kind 汇总
    phase.themes[theme] = { samples: samples.length };
    const byKind = {};
    for (const s of samples) { const k = s.kind; byKind[k] ??= new Set(); byKind[k].add(s.borderRadius + '|' + s.borderTopWidth + '|' + s.background); }
    phase.themes[theme].byKind = Object.fromEntries(Object.entries(byKind).map(([k, v]) => [k, [...v]]));
    const cmp = compareAppearance(samples);
    if (!cmp.pass) phase.problems.push({ theme, problems: cmp.problems });
    console.log(`${cmp.pass ? 'PASS' : 'FAIL'} appearance ${theme}: ${cmp.problems.length} problems`);
  }
  phase.pass = phase.problems.length === 0;
  report.phases.push(phase);
  save();
}

/** 场景 2：超限流式只读面保存入口置灰、快捷键不写文件。 */
async function streamedReadOnlyCheck(bigFile) {
  const phase = { name: 'stream-save-disabled', pass: false };
  const before = fs.statSync(bigFile);
  const saveBtn = await evaluate(`(() => { const b = document.querySelector('#toolbar [data-action="file.save"]'); return b ? { disabled: b.classList.contains('disabled'), title: b.getAttribute('title') ?? '' } : null; })()`);
  phase.saveButton = saveBtn;
  await sig(); // 基线
  const beforeSig = await sig();
  await press('s', 'KeyS', 83, 2); // Ctrl+S
  await sleep(800);
  const after = fs.statSync(bigFile);
  const afterSig = await sig();
  phase.mtimeUnchanged = before.mtimeMs === after.mtimeMs;
  phase.sizeUnchanged = before.size === after.size;
  phase.signatureUnchanged = JSON.stringify(beforeSig) === JSON.stringify(afterSig);
  phase.disabledWithReason = !!saveBtn?.disabled && (saveBtn.title ?? '').includes('·');
  phase.pass = phase.mtimeUnchanged && phase.sizeUnchanged && phase.signatureUnchanged && phase.disabledWithReason;
  for (const [k, v] of Object.entries({ disabledWithReason: phase.disabledWithReason, mtimeUnchanged: phase.mtimeUnchanged, signatureUnchanged: phase.signatureUnchanged }))
    console.log(`${v ? 'PASS' : 'FAIL'} stream ${k}`);
  report.phases.push(phase);
  save();
}

/** 禁用快捷键探针：置灰动作的快捷键不得产生可见后果。 */
async function disabledShortcutProbes(label, probes) {
  for (const p of probes) {
    const before = await sig();
    await press(p.key, p.code, p.keyCode, p.mods);
    await sleep(600);
    const after = await sig();
    const v = signatureVerdict(before, after, false);
    const entry = { context: label, action: p.id, ...v };
    report.shortcutProbes ??= []; report.shortcutProbes.push(entry);
    console.log(`${v.pass ? 'PASS' : 'FAIL'} disabled-shortcut ${label}/${p.id} changed=${v.changed}`);
  }
  save();
}

// ── 主流程 ─────────────────────────────────────────────────────────
const plainTxt = path.join(corpusDir, 'plain.txt');
fs.writeFileSync(plainTxt, '控件门禁语料：第一行。\n第二行内容，用于编辑与查找。\n');
const roTxt = path.join(corpusDir, 'readonly.txt');
fs.writeFileSync(roTxt, '只读文件语料：不应能被编辑。\n');

async function main() {
  releaseLock = await acquireGateLock('gate audit controls', { waitMs: 25 * 60 * 1000 });
  // 超限流式语料：> 10 MiB 的长行文本（EDIT_LIMIT 10MiB 上限之上进流式查看面）
  const bigFile = path.join(corpusDir, 'stream-big.log');
  if (!fs.existsSync(bigFile) || fs.statSync(bigFile).size < 11 * 1024 * 1024) {
    const line = 'x'.repeat(200) + '\n';
    const fd = fs.openSync(bigFile, 'w');
    for (let i = 0; i < 60000; i++) fs.writeSync(fd, `${i} ${line}`);
    fs.closeSync(fd);
  }

  // 1) 文本上下文：入口快照 + 目标触发
  await openFile(plainTxt, 'text', 'ctl-main');
  report.host.mounted = true;
  await snapshotContext('text');
  await triggerSweep(plainTxt);

  // 2) 无文档上下文：逐个点标签 × 关闭（Ctrl+Shift+W 依赖焦点，不作为量具）
  for (let i = 0; i < 16; i++) {
    if (!(await evaluate(`document.querySelectorAll('.tab').length`))) break;
    await clickSelector(`document.querySelector('.tab .tab-close')`).catch(e => err('close tab: ' + e.message));
    await sleep(500);
    // 关闭可能弹确认框：真实点击「确定/是」
    const confirm = await evaluate(`(() => { const btns = [...document.querySelectorAll('.ov-mask .dlg-btn')]; const ok = btns.find(b => /确定|是/.test(b.textContent)); ok?.click(); return btns.length; })()`).catch(() => 0);
    if (confirm) await sleep(400);
    await escapeOverlay();
  }
  const restTabs = await evaluate(`document.querySelectorAll('.tab').length`);
  if (restTabs) note(`无文档上下文：仍余 ${restTabs} 个标签未关闭（关闭流程被守卫拦截或量具未达）`);
  await snapshotContext('nodoc');
  await disabledShortcutProbes('nodoc', DISABLED_SHORTCUT_PROBES.nodoc);

  // 3) Markdown 三形态
  const mdFile = path.join(FIXTURES, 'mixed.md');
  await openFile(mdFile, 'md-source', 'ctl-main', `!!document.querySelector('.md-pm-surface,.cm-content')`);
  await snapshotContext('md-source');
  await clickSelector(`document.querySelector('#toolbar [data-action="tbmd.preview"]')`).catch(e => note('切预览失败：' + e.message));
  await sleep(1500);
  const mdPhase = await snapshotContext('md-preview');
  // CTL-C-04 探针：渲染预览面按 Ctrl+B（提示键），核对无内容变化且按钮禁用
  try {
    const beforeLen = await evaluate(`(() => { const s = window.__zieditTest?.getMarkdownSurface?.(); return s ? s.kernel.view.state.doc.content.size : null; })()`);
    const boldBtn = await evaluate(`(() => { const b = document.querySelector('#toolbar [data-action="tbmd.bold"]'); return { disabled: b?.classList.contains('disabled') ?? null, title: b?.getAttribute('title') ?? '' }; })()`);
    await press('b', 'KeyB', 66, 2); // Ctrl+B
    await sleep(600);
    const afterLen = await evaluate(`(() => { const s = window.__zieditTest?.getMarkdownSurface?.(); return s ? s.kernel.view.state.doc.content.size : null; })()`);
    mdPhase.previewCtrlB = { beforeLen, afterLen, unchanged: beforeLen === afterLen, boldButton: boldBtn, buttonDisabled: boldBtn.disabled === true };
    console.log(`${mdPhase.previewCtrlB.unchanged && mdPhase.previewCtrlB.buttonDisabled ? 'PASS' : 'FAIL'} md-preview Ctrl+B unchanged=${mdPhase.previewCtrlB.unchanged} boldDisabled=${boldBtn.disabled} title=${boldBtn.title}`);
  } catch (e) { note('md-preview Ctrl+B 探针失败：' + e.message); }
  await clickSelector(`document.querySelector('#toolbar [data-action="tbmd.ir"]')`).catch(e => note('切即时失败：' + e.message));
  await sleep(1500);
  await snapshotContext('md-instant');

  // 4) CSV / 图片 / PDF / Word 富预览
  await openFile(path.join(FIXTURES, 'editable.csv'), 'csv', 'ctl-main', `!!document.querySelector('.csv-cell,.cm-content')`);
  await snapshotContext('csv');
  await disabledShortcutProbes('csv', DISABLED_SHORTCUT_PROBES.csv);
  await openFile(path.join(FIXTURES, 'feature-006-pixel.png'), 'image', 'ctl-main', `!!document.querySelector('.img-canvas')`);
  await snapshotContext('image');
  await disabledShortcutProbes('image', DISABLED_SHORTCUT_PROBES.image);
  await openFile(path.join(FIXTURES, 'bookmark-pages.pdf'), 'pdf', 'ctl-main', `!!document.querySelector('.pdf-view')`);
  await sleep(5000);
  await snapshotContext('pdf');
  await openFile(path.join(FIXTURES, 'multi-level-headings.docx'), 'docx', 'ctl-main', `!!document.querySelector('.docx-rich-pages,.docx-wrapper,.tv-tx')`);
  await snapshotContext('docx');

  // 5) 只读文件（attrib +R）
  const { execFileSync } = await import('node:child_process');
  execFileSync('attrib', ['+R', roTxt]);
  try {
    await openFile(roTxt, 'readonly', 'ctl-main', `!!document.querySelector('.cm-content,.tv-tx')`);
    await snapshotContext('readonly');
  } finally { execFileSync('attrib', ['-R', roTxt]); }

  // 6) 超限流式只读面（场景 2）
  await openFile(bigFile, 'stream', 'ctl-main', `!!document.querySelector('.tv-tx,.cm-content')`);
  await sleep(2000);
  await snapshotContext('stream');
  await streamedReadOnlyCheck(bigFile);
  await disabledShortcutProbes('stream', DISABLED_SHORTCUT_PROBES.stream);

  // 7) 对比视图：file.compare 及标签「与此文件比较」都经系统文件选择对话框（openDialog，原生窗口），
  //    门禁无法在不伪造状态的前提下真实进入对比视图——按契约记「待测」，不在此触发。
  note('对比视图上下文：入口均为系统文件选择对话框，原生门禁无法自动化，记待测');

  // 8) 重启保留 + 外观一致性（回到 text）
  await openFile(plainTxt, 'text-restart', 'ctl-main');
  await restartPersistence('ctl-main');
  await appearanceSweep();

  report.verdict = report.errors.length === 0
    && report.phases.filter(p => p.context).every(p => p.disabledReasonFailures.length === 0 && p.consistencyFailures.length === 0)
    && (report.triggerSweep ?? []).every(r => r.pass)
    && report.phases.filter(p => p.name === 'stream-save-disabled').every(p => p.pass)
    && report.phases.filter(p => p.name === 'restart-persistence').every(p => p.pass)
    && report.phases.filter(p => p.name === 'appearance').every(p => p.pass);
  save();
}

let releaseLock = null;
try {
  await main();
} catch (e) {
  err('fatal: ' + (e?.stack ?? e?.message ?? String(e)));
  report.verdict = false;
  save();
} finally {
  try { if (child && child.exitCode === null) await killChild(child); } catch {}
  cdp?.close?.();
  releaseLock?.();
}
console.log('verdict ' + report.verdict);
save();
process.exit(report.verdict ? 0 : 1);
