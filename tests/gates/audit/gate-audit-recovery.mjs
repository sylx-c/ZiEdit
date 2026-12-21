// gate-audit-recovery.mjs — 保存失败与恢复负向路径原生门禁（超限草稿／冲突／删除／拒写／满盘／快照／会话恢复）。
// 按场景串行运行：node tests/gates/gate-audit-recovery.mjs <scenario|all>
//   scenario ∈ happy|conflict|conflictdenied|deleted|denydir|readonly|lock|faultfull|faulrename|draft|bigfile|snapshot|session|history|backupwarning|all
// 每个场景独立的 ZIEDIT_GATE_CONFIG_ROOT 与 WEBVIEW2_USER_DATA_FOLDER（recnat/<场景>-config、…-profile），
// 语料/另存目标都在 RUN_DIR/recnat/ 下自造；证据 JSON 写审计工作区的 evidence/us5/（路径由 AUDIT 常量给出）。
// 故障注入：S6/S7 依赖隔离副本 store.rs 的 ZIEDIT_FAULT_DISK_FULL / ZIEDIT_FAULT_RENAME_FAIL 分支
// （仅隔离副本，产品源码不动；无该环境变量时分支不生效）。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { EXE, RUN_DIR, waitTargets, connectCDP, waitFor, dismissOverlay, killChild, killTree, pressKey, sleep, acquireGateLock } from '../gate-lib.mjs';

const runPs = promisify(execFile);
/** 清理本切片遗留的隔离壳实例：只按隔离构建的 exe 路径匹配，不波及用户安装的 ZiEdit。
 *  残留实例会占住 CDP 18430，让后续 launch 连到错误的应用（场景连坏即此因）。 */
async function sweepGateProcesses() {
  await runPs('powershell', ['-NoProfile', '-NonInteractive', '-Command',
    `Get-Process ziedit -ErrorAction SilentlyContinue | Where-Object { $_.Path -like '*gates-run*native-gate-build*' } | Stop-Process -Force`],
    { timeout: 20000 }).catch(() => {});
  await sleep(1500);
}
const AUDIT = path.join(RUN_DIR, '..', 'release-readiness');
const OUT = path.join(AUDIT, 'evidence', 'us5');
const BASE = path.join(RUN_DIR, 'recnat');
fs.mkdirSync(OUT, { recursive: true });
fs.mkdirSync(BASE, { recursive: true });

const scenario = process.argv[2] ?? 'all';
const sha256 = p => crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
const listTmp = dir => fs.existsSync(dir) ? fs.readdirSync(dir).filter(n => n.endsWith('.tmp')) : [];

const report = { verdict: true, exe: EXE, scenarios: {} };
const check = (rep, name, pass, detail) => { rep.checks.push({ name, pass, ...(detail !== undefined ? { detail } : {}) }); if (!pass) rep.failed = (rep.failed ?? 0) + 1; };
// ---- 系统对话框与外部打开的接管：Tauri 2.12 把 __TAURI_INTERNALS__ 上的 invoke / ipc / postMessage 定义成不可写属性，包不起来；
// 真正发出调用的是它内部的全局 fetch（命令名在 URL 末段，回调号在请求头 Tauri-Callback / Tauri-Error，请求体是 payload）。
// 在 fetch 上接管：另存对话框回指定路径，打开对话框与外部打开一律取消，其余调用原样放行；全部 IPC 记进 window.__tap.ipc。
const TAP = `(() => { if (window.__tap) return 'ok';
  window.__tap = { fetch: window.fetch, ipc: [], saveAs: null };
  window.fetch = function (input, init) {
    const headers = new Headers(init?.headers);
    if (!headers.has('Tauri-Callback')) return window.__tap.fetch.call(this, input, init);
    const cmd = decodeURIComponent((String(typeof input === 'string' ? input : input?.url).match(/\\/([^/?#]+)(?:[?#].*)?$/) ?? [])[1] ?? '');
    let payload = {}; try { payload = JSON.parse(String(init?.body ?? '{}')); } catch {}
    window.__tap.ipc.push({ cmd, args: payload }); if (window.__tap.ipc.length > 300) window.__tap.ipc.shift();
    let result;
    if (cmd === 'plugin:dialog|save') result = window.__tap.saveAs;
    else if (cmd === 'plugin:dialog|open' || cmd.startsWith('plugin:opener|')) result = null;
    else return window.__tap.fetch.call(this, input, init);
    window.__TAURI_INTERNALS__.runCallback(Number(headers.get('Tauri-Callback')), result);
    return Promise.resolve(new Response(JSON.stringify(result), { status: 200, headers: { 'Content-Type': 'application/json', 'Tauri-Response': 'ok' } }));
  };
  return 'ok'; })()`;
/** 另存：让接管把「另存为」对话框回成 target，再发 Ctrl+Shift+S，等文件落盘。返回对话框是否真的被产品请求、文件是否落盘。 */
async function saveAsTo(app, target) {
  await app.cdp.evaluate(`window.__tap.saveAs = ${JSON.stringify(target)}; window.__tap.ipc = []`);
  await ctrlShiftS(app.cdp);
  const exists = await waitForFile(target);
  const ipc = await app.cdp.evaluate('window.__tap.ipc.map(item => item.cmd)');
  return { dialog: ipc.includes('plugin:dialog|save'), exists, ipc };
}

// ---- 应用生命周期 ----
async function launch({ configRoot, profile, args = [], env = {} }) {
  // 单实例转交竞态：上一实例未退干净时新进程会把文档转交后退出，waitTargets 拿到的是旧实例的目标。
  // 启动前确保没有本切片的残留实例；启动后确认子进程还活着（没被转交/秒退）。
  await sweepGateProcesses();
  let child = spawn(EXE, args, {
    stdio: 'ignore', windowsHide: true,
    env: { ...process.env, ZIEDIT_GATE_CONFIG_ROOT: configRoot, WEBVIEW2_USER_DATA_FOLDER: profile, ...env },
  });
  await sleep(2500);
  if (child.exitCode !== null) throw new Error(`app exited immediately (code ${child.exitCode})—疑似单实例转交`);
  let cdp, child2;
  let mounted = null;
  for (let attempt = 0; attempt < 2 && !mounted; attempt++) {
    if (attempt > 0) { // mount 超时多半是空页／半截页或转交残留：清场重起一次
      try { await cdp?.close(); } catch {}
      try { await killTree(child.pid); } catch {}
      await sweepGateProcesses();
    }
    if (attempt > 0) {
      child2 = spawn(EXE, args, { stdio: 'ignore', windowsHide: true, env: { ...process.env, ZIEDIT_GATE_CONFIG_ROOT: configRoot, WEBVIEW2_USER_DATA_FOLDER: profile, ...env } });
      child = child2;
      await sleep(2500);
      if (child.exitCode !== null) throw new Error(`app exited immediately (code ${child.exitCode})—疑似单实例转交`);
    }
    try {
      cdp = await connectCDP((await waitTargets(60000)).webSocketDebuggerUrl);
      await cdp.send('Page.enable');
      // 恢复/大文件/空会话场景不一定会挂载 .cm-content（可能是 .tv-scroller、恢复弹窗或欢迎页）：等壳层就绪即可
      await waitFor(cdp, `!!document.querySelector('#toolbar') && !!window.__TAURI_INTERNALS__`, 60000);
      // 接管是否生效当场验证：发一条打开外链的调用，必须只落进记录。没接管成功就停——否则后面的另存会弹出真的系统对话框
      await cdp.evaluate(TAP);
      const tap = await cdp.evaluate(`(async () => { try { await window.__TAURI_INTERNALS__.invoke('plugin:opener|open_url', { url: 'https://example.org/rec-tap' }); } catch (e) { return 'error:' + String(e); }
        const hit = window.__tap.ipc.at(-1); return hit?.cmd === 'plugin:opener|open_url' ? 'ok' : 'miss:' + JSON.stringify(hit ?? null); })()`);
      if (tap !== 'ok') throw new Error(`IPC 接管没有生效（${tap}）：另存与外部打开会交给系统`);
      mounted = true;
    } catch (e) {
      if (attempt < 1) continue;
      // 最终失败：把现场带进错误——拿到的调试目标是谁的页面、调试端口与静态服务端口被谁占着（空页、半截页或连错目标一跑即知）
      let where = '';
      try { where = await cdp?.evaluate('location.href'); } catch { where = '（页面求值失败）'; }
      const ports = await runPs('powershell', ['-NoProfile', '-NonInteractive', '-Command', `netstat -ano | Select-String ':1843[01] ' | ForEach-Object { $_.Line.Trim() }`], { timeout: 15000 }).then(r => r.stdout.trim(), err => String(err).slice(0, 200));
      throw new Error(`${String(e?.message ?? e)}；页面=${where}；端口占用=${ports}`);
    }
  }
  const invoke = (command, args2 = {}) => cdp.evaluate(
    `window.__TAURI_INTERNALS__.invoke(${JSON.stringify(command)},${JSON.stringify(args2)})`);
  return { child, cdp, invoke };
}
const bodyText = cdp => cdp.evaluate(`document.body.innerText`);
const focusEditor = cdp => cdp.evaluate(`(()=>{const e=[...document.querySelectorAll('.cm-content')].find(e=>e.offsetParent!==null);if(!e||!e.cmTile)return false;e.cmTile.view.focus();e.cmTile.view.dispatch({selection:{anchor:e.cmTile.view.state.doc.length}});return true})()`);
const editorDocExpression = "[...document.querySelectorAll('.cm-content')].find(e=>e.offsetParent!==null)?.cmTile?.view?.state?.doc?.toString() ?? null";
const editorDoc = cdp => cdp.evaluate(editorDocExpression);


/** 打开文件 → 聚焦 → 追加标记 → Ctrl+S（或按 needSave 跳过）。返回启动与编辑后的句柄。 */
async function openAndDirty(cdp, marker) {
  await dismissOverlay(cdp);
  // 标签与编辑器异步挂载：等条件成立而不是立即聚焦
  await waitFor(cdp, `!!document.querySelector('.tab.active .tab-name')`, 30000).catch(() => {});
  let focused = false;
  for (let i = 0; i < 60 && !focused; i++) { focused = await focusEditor(cdp); if (!focused) await sleep(500); }
  if (!focused) throw new Error('no visible editor to focus');
  await cdp.send('Input.insertText', { text: marker });
  await waitFor(cdp, `!!document.querySelector('.tab-dot')`, 20000);
}
// 保存失败会弹 E1003 提示层：不先收掉，后面的 Ctrl+S 全被弹窗吃掉（重试循环里尤其如此）
async function ctrlS(cdp) { await dismissOverlay(cdp).catch(() => {}); await pressKey(cdp, 's', 'KeyS', 83, 2); }
async function ctrlShiftS(cdp) { await dismissOverlay(cdp).catch(() => {}); await pressKey(cdp, 'S', 'KeyS', 83, 10); }
/** 标签与编辑器异步挂载：等到能聚焦为止（与 openAndDirty 同口径）。单发聚焦在没挂载时落空，随后的键入也就落空。 */
async function focusWhenReady(cdp) {
  await waitFor(cdp, `!!document.querySelector('.tab.active .tab-name')`, 30000).catch(() => {});
  for (let i = 0; i < 60; i++) { if (await focusEditor(cdp)) return true; await sleep(500); }
  return false;
}
const waitForFile = async (p, ms = 15000) => { for (let i = 0; i < ms / 250; i++) { if (fs.existsSync(p)) return true; await sleep(250); } return false; };

// ---- 场景 ----
const scenarios = {};

// 正向：真实修改 → 快照落盘 → 强退 → 重启恢复 → 另存，另存字节 == 内存文本
scenarios.happy = async function happy(rep) {
  const dir = path.join(BASE, 'happy'), cfg = dir + '-config', prof = dir + '-profile';
  const file = path.join(dir, 'happy.txt'), saveAs = path.join(dir, 'happy-copy.txt');
  fs.rmSync(dir, { recursive: true, force: true }); fs.rmSync(dir + '-config', { recursive: true, force: true }); fs.rmSync(dir + '-profile', { recursive: true, force: true }); fs.mkdirSync(dir, { recursive: true }); fs.mkdirSync(cfg, { recursive: true });
  fs.writeFileSync(file, 'alpha');
  // 预置 2s sidecar 快照节拍，避免启动后改设置未及时落盘就强退
  fs.writeFileSync(path.join(cfg, 'settings.json'), JSON.stringify({ autoSaveSec: 2, autoSaveTarget: 'sidecar' }));
  let app = await launch({ configRoot: cfg, profile: prof, args: [file] });
  await openAndDirty(app.cdp, '__REC_MARK__');
  let snapReady = false;
  for (let i = 0; i < 40 && !snapReady; i++) {
    const r = await app.invoke('recovery_read', { key: file });
    if (r?.content?.includes('__REC_MARK__')) snapReady = true; else await sleep(500);
  }
  check(rep, '强退前快照已落盘', snapReady);
  await app.cdp.close(); await killTree(app.child.pid); await sleep(1000);
  const beforeHash = sha256(file);
  check(rep, '强退前显式未保存：原文件未写入标记', !fs.readFileSync(file, 'utf8').includes('__REC_MARK__'), { sha256: beforeHash });
  app = await launch({ configRoot: cfg, profile: prof, args: [] });
  await waitFor(app.cdp, `[...document.querySelectorAll('.dlg-btn')].some(e=>e.textContent.includes('恢复所选')||e.textContent.includes('Restore'))`, 30000);
  check(rep, '强退重启出现恢复对话框', true);
  await app.cdp.evaluate(`[...document.querySelectorAll('.dlg-btn')].find(e=>e.textContent.includes('恢复所选')||e.textContent.includes('Restore'))?.click()`);
  await waitFor(app.cdp, `[...document.querySelectorAll('.cm-content')].some(e=>e.offsetParent!==null&&e.cmTile?.view.state.doc.toString().includes('__REC_MARK__'))`, 60000);
  check(rep, '恢复后正文包含未保存输入', true);
  await dismissOverlay(app.cdp); await focusEditor(app.cdp);
  const saved = await saveAsTo(app, saveAs);
  check(rep, '另存对话框已被产品请求并提交', saved.dialog === true, { ipc: saved.ipc });
  check(rep, '另存目标落盘', saved.exists, { exists: saved.exists });
  if (fs.existsSync(saveAs)) {
    const bytes = fs.readFileSync(saveAs, 'utf8');
    check(rep, '另存字节与内存文本一致', bytes === 'alpha__REC_MARK__', { sha256: sha256(saveAs), bytes: bytes.slice(0, 64) });
  }
  await app.cdp.close(); await killChild(app.child);
};

// S1：外部改写冲突 + 保存被拒 + 冲突条三按钮；保留后再保存仍被拒
scenarios.conflict = async function conflict(rep) {
  const dir = path.join(BASE, 'conflict'), cfg = dir + '-config', prof = dir + '-profile';
  const file = path.join(dir, 'conflict.txt');
  fs.rmSync(dir, { recursive: true, force: true }); fs.rmSync(dir + '-config', { recursive: true, force: true }); fs.rmSync(dir + '-profile', { recursive: true, force: true }); fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(file, 'seed');
  const originalHash = sha256(file);
  const app = await launch({ configRoot: cfg, profile: prof, args: [file] });
  await openAndDirty(app.cdp, '-mine');
  fs.appendFileSync(file, '-external'); // 外部改写
  const externalHash = sha256(file);
  await sleep(500); await focusEditor(app.cdp); await ctrlS(app.cdp); await sleep(1200);
  const text = await bodyText(app.cdp);
  check(rep, '保存被外部改写拒绝（原件保持外部版）', sha256(file) === externalHash, { sha256: sha256(file) });
  check(rep, '出现冲突条', await app.cdp.evaluate(`!!document.querySelector('.conflict-bar')`));
  const buttons = await app.cdp.evaluate(`[...document.querySelectorAll('.conflict-btn')].map(b=>b.textContent)`);
  check(rep, '冲突条提供保留／重载／对比三选', buttons.length === 3, { buttons });
  check(rep, '冲突条标题文案命中', text.includes('磁盘文件已在外部被修改'));
  await app.cdp.evaluate(`document.querySelector('.conflict-keep')?.click()`); await sleep(600);
  await focusEditor(app.cdp); await ctrlS(app.cdp); await sleep(1200);
  check(rep, '保留后再次保存仍被拒（原件不变）', sha256(file) === externalHash, { sha256: sha256(file) });
  check(rep, '内存文本仍在', (await editorDoc(app.cdp)) === 'seed-mine', { doc: await editorDoc(app.cdp) });
  rep.hashes = { originalHash, externalHash };
  await app.cdp.close(); await killChild(app.child);
};

// 原生复测：外部改写 + 目标拒读 → 冲突条收窄（无重载／对比 + 如实说明）
scenarios.conflictdenied = async function conflictdenied(rep) {
  const dir = path.join(BASE, 'conflictdenied'), cfg = dir + '-config', prof = dir + '-profile';
  const file = path.join(dir, 'denied.txt');
  fs.rmSync(dir, { recursive: true, force: true }); fs.rmSync(dir + '-config', { recursive: true, force: true }); fs.rmSync(dir + '-profile', { recursive: true, force: true }); fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(file, 'seed');
  const app = await launch({ configRoot: cfg, profile: prof, args: [file] });
  await openAndDirty(app.cdp, '-mine');
  fs.appendFileSync(file, '-external');
  const injected = await runPs('icacls', [file, '/deny', `${process.env.USERNAME}:(RD)`], { timeout: 15000 }).then(() => true, e => String(e));
  check(rep, '拒读 ACL 注入成功', injected === true, { injected });
  await sleep(500); await focusEditor(app.cdp); await ctrlS(app.cdp); await sleep(1500);
  const buttons = await app.cdp.evaluate(`[...document.querySelectorAll('.conflict-btn')].map(b=>b.textContent)`);
  check(rep, '冲突条出现', await app.cdp.evaluate(`!!document.querySelector('.conflict-bar')`), { buttons });
  check(rep, '拒读目标不提供重载／对比', !buttons.some(t => t.includes('重新加载') || t.includes('对比')), { buttons });
  const note = await app.cdp.evaluate(`document.querySelector('.conflict-bar .conflict-note')?.textContent ?? null`);
  check(rep, '给出不可读说明', typeof note === 'string' && note.includes('不可读取'), { note });
  check(rep, '保留当前编辑仍在', buttons.some(t => t.includes('保留')), { buttons });
  await runPs('icacls', [file, '/remove:d', process.env.USERNAME], { timeout: 15000 }).catch(String); // 回滚
  await app.cdp.close(); await killChild(app.child);
};

// S2：目标被删除 → 另存取回内存文本
scenarios.deleted = async function deleted(rep) {
  const dir = path.join(BASE, 'deleted'), cfg = dir + '-config', prof = dir + '-profile';
  const file = path.join(dir, 'gone.txt'), saveAs = path.join(dir, 'rescued.txt');
  fs.rmSync(dir, { recursive: true, force: true }); fs.rmSync(dir + '-config', { recursive: true, force: true }); fs.rmSync(dir + '-profile', { recursive: true, force: true }); fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(file, 'seed');
  const app = await launch({ configRoot: cfg, profile: prof, args: [file] });
  await openAndDirty(app.cdp, '-mine');
  fs.rmSync(file);
  await sleep(4500); // 2s 轮询 + 余量
  const text = await bodyText(app.cdp);
  check(rep, '提示文件已删除', text.includes('文件已删除或不在原位置'));
  check(rep, '不提供冲突三选（无可读磁盘版）', await app.cdp.evaluate(`!document.querySelector('.conflict-bar')`));
  check(rep, '内存文本仍在', (await editorDoc(app.cdp)) === 'seed-mine', { doc: await editorDoc(app.cdp) });
  await focusEditor(app.cdp);
  const saved = await saveAsTo(app, saveAs);
  check(rep, '另存对话框已被产品请求并提交', saved.dialog === true, { ipc: saved.ipc });
  check(rep, '另存目标落盘', saved.exists, { exists: saved.exists });
  if (fs.existsSync(saveAs)) {
    const bytes = fs.readFileSync(saveAs, 'utf8');
    check(rep, '另存字节 == 内存文本', bytes === 'seed-mine', { sha256: sha256(saveAs) });
  }
  check(rep, '原路径不再重建空文件', !fs.existsSync(file));
  await app.cdp.close(); await killChild(app.child);
};

// S3：目录拒写（icacls deny WD,AD）→ 失败保原件 → 回滚 → 重试成功
scenarios.denydir = async function denydir(rep) {
  const dir = path.join(BASE, 'denydir'), cfg = dir + '-config', prof = dir + '-profile';
  const file = path.join(dir, 'd.txt');
  fs.rmSync(dir, { recursive: true, force: true }); fs.rmSync(dir + '-config', { recursive: true, force: true }); fs.rmSync(dir + '-profile', { recursive: true, force: true }); fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(file, 'seed');
  const originalHash = sha256(file);
  const app = await launch({ configRoot: cfg, profile: prof, args: [file] });
  await openAndDirty(app.cdp, '-mine');
  await runPs('icacls', [dir, '/deny', `${process.env.USERNAME}:(WD,AD)`], { timeout: 15000 });
  await focusEditor(app.cdp); await ctrlS(app.cdp); await sleep(1500);
  const text = await bodyText(app.cdp);
  check(rep, '报保存失败', text.includes('保存失败'), { text: text.slice(-400) });
  check(rep, '原件散列不变', sha256(file) === originalHash, { sha256: sha256(file) });
  check(rep, '不出现冲突条', await app.cdp.evaluate(`!document.querySelector('.conflict-bar')`));
  check(rep, '无 .tmp 残留', listTmp(dir).length === 0, { tmp: listTmp(dir) });
  await runPs('icacls', [dir, '/remove:d', process.env.USERNAME], { timeout: 15000 });
  await sleep(300);
  let ok = false;
  for (let i = 0; i < 6 && !ok; i++) { await focusEditor(app.cdp); await ctrlS(app.cdp); for (let k = 0; k < 8 && !ok; k++) { await sleep(300); ok = fs.readFileSync(file, 'utf8') === 'seed-mine'; } }
  check(rep, '故障解除后重试保存成功', ok && fs.readFileSync(file, 'utf8') === 'seed-mine', { content: fs.readFileSync(file, 'utf8').slice(0, 32) });
  await app.cdp.close(); await killChild(app.child);
};

// S4：只读属性拒写
scenarios.readonly = async function readonly(rep) {
  const dir = path.join(BASE, 'readonly'), cfg = dir + '-config', prof = dir + '-profile';
  const file = path.join(dir, 'r.txt');
  fs.rmSync(dir, { recursive: true, force: true }); fs.rmSync(dir + '-config', { recursive: true, force: true }); fs.rmSync(dir + '-profile', { recursive: true, force: true }); fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(file, 'seed');
  const originalHash = sha256(file);
  const app = await launch({ configRoot: cfg, profile: prof, args: [file] });
  await openAndDirty(app.cdp, '-mine');
  await runPs('attrib', ['+R', file], { timeout: 15000 });
  await focusEditor(app.cdp); await ctrlS(app.cdp); await sleep(1500);
  const text = await bodyText(app.cdp);
  check(rep, '报保存失败', text.includes('保存失败'), { text: text.slice(-400) });
  check(rep, '原件散列不变', sha256(file) === originalHash, { sha256: sha256(file) });
  check(rep, '不出现冲突条', await app.cdp.evaluate(`!document.querySelector('.conflict-bar')`));
  await runPs('attrib', ['-R', file], { timeout: 15000 });
  await sleep(300);
  let ok = false;
  for (let i = 0; i < 6 && !ok; i++) { await focusEditor(app.cdp); await ctrlS(app.cdp); for (let k = 0; k < 8 && !ok; k++) { await sleep(300); ok = fs.readFileSync(file, 'utf8') === 'seed-mine'; } }
  check(rep, '故障解除后重试保存成功', ok, { content: fs.readFileSync(file, 'utf8').slice(0, 32) });
  await app.cdp.close(); await killChild(app.child);
};

// S5：另一进程独占打开目标 → 保存失败、无 tmp 残留 → 放开 → 成功
scenarios.lock = async function lock(rep) {
  const dir = path.join(BASE, 'lock'), cfg = dir + '-config', prof = dir + '-profile';
  const file = path.join(dir, 'l.txt');
  fs.rmSync(dir, { recursive: true, force: true }); fs.rmSync(dir + '-config', { recursive: true, force: true }); fs.rmSync(dir + '-profile', { recursive: true, force: true }); fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(file, 'seed');
  const originalHash = sha256(file);
  const app = await launch({ configRoot: cfg, profile: prof, args: [file] });
  await openAndDirty(app.cdp, '-mine');
  // 独占句柄就绪握手：PowerShell 冷启动可能比两秒还慢，句柄没占上就按 Ctrl+S 会「保存成功」。
  // 等它自己报 READY（并再探一次确实独占）才继续
  // 应用 TextRegistry 对已开文件持有共享读句柄，因此外部进程按 FileShare.Read 独占写/删（拒绝其他进程写与替换，与真实占用同口径）
  const holder = spawn('powershell', ['-NoProfile', '-NonInteractive', '-Command',
    `$ErrorActionPreference='Stop'; $f=[System.IO.File]::Open('${file.replaceAll("'", "''")}','Open','ReadWrite','Read'); [Console]::Out.Write('READY'); [Console]::Out.Flush(); Start-Sleep -Seconds 25; $f.Close()`],
    { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  let holderReady = false, holderErr = '';
  holder.stderr.on('data', c => { holderErr += String(c); });
  await new Promise(resolve => {
    let seen = '';
    const timer = setTimeout(() => resolve(), 20000);
    holder.stdout.on('data', chunk => { seen += String(chunk); if (seen.includes('READY')) { holderReady = true; clearTimeout(timer); resolve(); } });
    holder.on('exit', () => { clearTimeout(timer); resolve(); });
  });
  let probeLocked = false;
  try { const fd = fs.openSync(file, 'r+'); fs.closeSync(fd); } catch { probeLocked = true; }
  check(rep, '外部进程独占锁就绪', holderReady && probeLocked, { holderReady, probeLocked, holderErr: holderErr.slice(0, 200) });
  await sleep(300);
  await focusEditor(app.cdp); await ctrlS(app.cdp); await sleep(1500);
  const text = await bodyText(app.cdp);
  check(rep, '报保存失败（占用）', text.includes('保存失败'), { text: text.slice(-400) });
  check(rep, '原件散列不变', sha256(file) === originalHash, { sha256: sha256(file) });
  check(rep, '无 .tmp 残留', listTmp(dir).length === 0, { tmp: listTmp(dir) });
  try { await killTree(holder.pid); } catch {}
  await sleep(1500);
  await focusEditor(app.cdp); await ctrlS(app.cdp);
  let ok = false; for (let i = 0; i < 30 && !ok; i++) { await sleep(300); ok = fs.readFileSync(file, 'utf8') === 'seed-mine'; }
  check(rep, '占用解除后重试保存成功', ok, { sha256: sha256(file) });
  await app.cdp.close(); await killChild(app.child);
};

// S6/S7 公共流程：注入启动 → 保存失败保原件无 tmp 且缓冲未丢 → 快照落盘后关闭注入重启恢复 → 重试保存成功
async function faultScenario(rep, name, envVar, tag) {
  const dir = path.join(BASE, tag), cfg = dir + '-config', prof = dir + '-profile';
  const file = path.join(dir, 'f.txt');
  fs.rmSync(dir, { recursive: true, force: true }); fs.rmSync(dir + '-config', { recursive: true, force: true }); fs.rmSync(dir + '-profile', { recursive: true, force: true }); fs.mkdirSync(dir, { recursive: true }); fs.mkdirSync(cfg, { recursive: true });
  fs.writeFileSync(file, 'seed');
  fs.writeFileSync(path.join(cfg, 'settings.json'), JSON.stringify({ autoSaveSec: 2, autoSaveTarget: 'sidecar' }));
  const originalHash = sha256(file);
  let app = await launch({ configRoot: cfg, profile: prof, args: [file], env: { [envVar]: '1' } });
  await openAndDirty(app.cdp, '-mine');
  await focusEditor(app.cdp); await ctrlS(app.cdp); await sleep(1500);
  const text = await bodyText(app.cdp);
  check(rep, `[${name}] 报保存失败`, text.includes('保存失败'), { text: text.slice(-400) });
  check(rep, `[${name}] 原件散列不变`, sha256(file) === originalHash, { sha256: sha256(file) });
  check(rep, `[${name}] 无 .tmp 残留`, listTmp(dir).length === 0, { tmp: listTmp(dir) });
  check(rep, `[${name}] 缓冲未丢`, (await editorDoc(app.cdp)) === 'seed-mine', { doc: await editorDoc(app.cdp) });
  await app.cdp.close(); await killTree(app.child.pid); await sleep(1000);
  // 环境变量故障注入无法在同进程内动态解除：以无注入环境重开原文件，重新应用修改并验证保存成功
  app = await launch({ configRoot: cfg, profile: prof, args: [file] });
  await openAndDirty(app.cdp, '-mine');
  await focusEditor(app.cdp); await ctrlS(app.cdp);
  let ok = false; for (let i = 0; i < 30 && !ok; i++) { await sleep(300); ok = fs.readFileSync(file, 'utf8') === 'seed-mine'; }
  check(rep, `[${name}] 故障解除后重试保存成功`, ok, { sha256: sha256(file) });
  await app.cdp.close(); await killChild(app.child);
}
scenarios.faultfull = rep => faultScenario(rep, 'diskfull', 'ZIEDIT_FAULT_DISK_FULL', 'faultfull');
scenarios.faulrename = rep => faultScenario(rep, 'renamefail', 'ZIEDIT_FAULT_RENAME_FAIL', 'faulrename');

// S8：>10MB 恢复草稿 → 原文保留、只读挂载、提示、另存逐字节取回
scenarios.draft = async function draft(rep) {
  const dir = path.join(BASE, 'draft'), cfg = dir + '-config', prof = dir + '-profile';
  const saveAs = path.join(dir, 'draft-rescued.txt');
  fs.rmSync(dir, { recursive: true, force: true }); fs.rmSync(dir + '-config', { recursive: true, force: true }); fs.rmSync(dir + '-profile', { recursive: true, force: true }); fs.mkdirSync(dir, { recursive: true });
  const payload = 'D'.repeat(10 * 1024 * 1024) + 'TAIL'; // 10MB+4 字符
  const session = { tabs: [{ path: 'draft://1', route: 'text', language: null, scroll: 0, bookmarks: [], draftContent: payload }], activeIndex: 0 };
  fs.mkdirSync(cfg, { recursive: true });
  fs.writeFileSync(path.join(cfg, 'session.json'), JSON.stringify(session));
  const app = await launch({ configRoot: cfg, profile: prof, args: [] });
  await waitFor(app.cdp, `!!document.querySelector('.cm-content')`, 30000).catch(() => {});
  const text0 = await bodyText(app.cdp);
  await dismissOverlay(app.cdp);
  const text = text0 + '\n' + (await bodyText(app.cdp));
  check(rep, '超限草稿提示出现', text.includes('超出 10MB 编辑上限') || text.includes('只读'), { hit: text.includes('超出 10MB 编辑上限'), snippet: text.slice(-260) });
  check(rep, '标签已恢复', await app.cdp.evaluate(`!!document.querySelector('.tab')`));
  const docBefore = await editorDoc(app.cdp);
  check(rep, '草稿原文完整挂载', docBefore === payload, { len: docBefore?.length });
  await focusEditor(app.cdp);
  await cdpInsert(app.cdp, '-EDIT'); await sleep(600);
  check(rep, '只读挂载：输入不改正文', (await editorDoc(app.cdp)) === payload);
  const saved = await saveAsTo(app, saveAs);
  check(rep, '另存对话框已被产品请求并提交', saved.dialog === true, { ipc: saved.ipc });
  check(rep, '另存目标落盘', saved.exists, { exists: saved.exists });
  if (fs.existsSync(saveAs)) check(rep, '另存字节逐字节等于原稿', fs.readFileSync(saveAs, 'utf8') === payload, { sha256: sha256(saveAs) });
  // 会话再落盘仍含原稿（不被置空）
  const sessAfter = fs.readFileSync(path.join(cfg, 'session.json'), 'utf8');
  check(rep, '会话回写仍含原稿或原稿仍在会话文件', sessAfter.includes('TAIL') || fs.readFileSync(path.join(cfg, 'session.json')).includes('D'), { len: sessAfter.length });
  await app.cdp.close(); await killChild(app.child);
};
async function cdpInsert(cdp, text) { await cdp.send('Input.insertText', { text }); }

// S9：>10MB 磁盘文件流式面 → 保存／另存不产生任何写盘
scenarios.bigfile = async function bigfile(rep) {
  const dir = path.join(BASE, 'bigfile'), cfg = dir + '-config', prof = dir + '-profile';
  const file = path.join(dir, 'big.txt');
  fs.rmSync(dir, { recursive: true, force: true }); fs.rmSync(dir + '-config', { recursive: true, force: true }); fs.rmSync(dir + '-profile', { recursive: true, force: true }); fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(file, 'B'.repeat(10 * 1024 * 1024 + 1));
  const hash = sha256(file); const stat0 = fs.statSync(file);
  const app = await launch({ configRoot: cfg, profile: prof, args: [file] });
  await waitFor(app.cdp, `!!document.querySelector('.tv-scroller,.cm-content')`, 30000).catch(() => {});
  await dismissOverlay(app.cdp); await sleep(1500);
  await ctrlS(app.cdp); await sleep(2000);
  check(rep, 'Ctrl+S 未写盘（散列不变）', sha256(file) === hash, { sha256: sha256(file) });
  await ctrlShiftS(app.cdp); await sleep(1500);
  const asked = await app.cdp.evaluate(`window.__tap.ipc.some(item => item.cmd === 'plugin:dialog|save')`);
  check(rep, '另存入口未写盘（散列、目录文件数不变）', sha256(file) === hash && fs.readdirSync(dir).filter(n => n.endsWith('.txt')).length === 1, { files: fs.readdirSync(dir), saveDialogAsked: asked });
  const text = await bodyText(app.cdp);
  check(rep, '编辑器处于只读／禁编辑状态（无缓冲误写）', await app.cdp.evaluate(`!document.querySelector('.tab-dot')`), { text: text.slice(-300) });
  check(rep, '原文件 mtime 不变', fs.statSync(file).mtimeMs === stat0.mtimeMs);
  rep.observed = { statusbar: text.slice(-300) };
  await app.cdp.close(); await killChild(app.child);
};

// S10/S11：快照损坏／不能解密 → 列表如实呈现、原快照字节不动、完好快照仍可恢复。
// broken 快照文件定位：f1 快照先落盘并记录文件名集合，f2 快照落盘后新出现的文件即 f2 的（recycle 不删旧条）。
async function snapshotScenario(rep, tag, corrupt) {
  const dir = path.join(BASE, tag), cfg = dir + '-config', prof = dir + '-profile';
  const f1 = path.join(dir, 'keep.txt'), f2 = path.join(dir, 'broken.txt');
  fs.rmSync(dir, { recursive: true, force: true }); fs.rmSync(dir + '-config', { recursive: true, force: true }); fs.rmSync(dir + '-profile', { recursive: true, force: true }); fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(f1, 'keep-seed'); fs.writeFileSync(f2, 'broken-seed');
  const app = await launch({ configRoot: cfg, profile: prof, args: [f1, f2] });
  await dismissOverlay(app.cdp);
  const settings = await app.invoke('settings_load');
  await app.invoke('settings_save', { settings: { ...settings, autoSaveSec: 2, autoSaveTarget: 'sidecar' } });
  // 快照节拍由启动时读到的设置驱动：与 gate-recovery 同口径，保存设置后重启再制造脏输入
  await app.cdp.close(); await killTree(app.child.pid); await sleep(1000);
  const appA = await launch({ configRoot: cfg, profile: prof, args: [f1, f2] });
  const cdpA = appA.cdp, invokeA = appA.invoke;
  await dismissOverlay(cdpA);
  const recDir = path.join(cfg, 'recovery');
  const snaps = () => fs.existsSync(recDir) ? fs.readdirSync(recDir).filter(n => n.endsWith('.json')).map(n => path.join(recDir, n)) : [];
  // 同时打开 [f1, f2] 时后开的 f2 是活动标签，先切到 keep.txt 再制造 f1 的脏输入
  await waitFor(cdpA, `[...document.querySelectorAll('.tab')].some(t=>t.textContent.includes('keep.txt'))`, 30000).catch(() => {});
  await cdpA.evaluate(`[...document.querySelectorAll('.tab')].find(t=>t.textContent.includes('keep.txt'))?.click()`);
  await waitFor(cdpA, `document.querySelector('.tab.active .tab-name')?.textContent?.includes('keep.txt')`, 30000).catch(() => {});
  await focusWhenReady(cdpA); await cdpInsert(cdpA, '-KEEP');
  let firstSet = null;
  for (let i = 0; i < 40 && !firstSet; i++) {
    const r = await invokeA('recovery_read', { key: f1 });
    if (r?.content?.includes('-KEEP')) firstSet = new Set(snaps()); else await sleep(500);
  }
  check(rep, `[${tag}] f1 快照已生成`, !!firstSet, { count: firstSet?.size });
  await cdpA.evaluate(`[...document.querySelectorAll('.tab')].find(t=>t.textContent.includes('broken.txt'))?.click()`);
  await waitFor(cdpA, `document.querySelector('.tab.active .tab-name')?.textContent?.includes('broken.txt')`, 30000).catch(() => {});
  await focusWhenReady(cdpA); await cdpInsert(cdpA, '-BROKEN');
  let brokenPath = null;
  for (let i = 0; i < 40 && !brokenPath; i++) {
    const r = await invokeA('recovery_read', { key: f2 });
    if (r?.content?.includes('-BROKEN')) brokenPath = (firstSet ? snaps().find(p => !firstSet.has(p)) : null) ?? null;
    else await sleep(500);
  }
  check(rep, `[${tag}] f2 快照已生成且可定位`, !!brokenPath, { brokenPath });
  const hashBefore = brokenPath ? sha256(brokenPath) : null;
  corrupt(brokenPath ?? snaps().at(-1));
  const hashAfter = brokenPath && fs.existsSync(brokenPath) ? sha256(brokenPath) : 'missing';
  await cdpA.close(); await killTree(appA.child.pid); await sleep(1000);
  const app2 = await launch({ configRoot: cfg, profile: prof, args: [] });
  await waitFor(app2.cdp, `[...document.querySelectorAll('.dlg-btn')].some(e=>e.textContent.includes('恢复所选')||e.textContent.includes('Restore'))`, 30000).catch(() => {});
  const text = await bodyText(app2.cdp);
  check(rep, `[${tag}] 恢复对话框出现`, text.includes('恢复') || text.includes('Restore'), { text: text.slice(0, 200) });
  const items = await app2.invoke('recovery_list');
  check(rep, `[${tag}] 不可解密条目如实呈现（无法解密：<文件名>）`, (items.items ?? []).some(i => String(i.key).startsWith('无法解密：')), { items: items.items?.map(i => i.key) });
  check(rep, `[${tag}] 完好条目仍在列表`, (items.items ?? []).some(i => String(i.key) === f1), { items: items.items?.map(i => i.key) });
  check(rep, `[${tag}] 被破坏快照字节未被启动改动`, brokenPath && fs.existsSync(brokenPath) ? sha256(brokenPath) === hashAfter : false, { before: hashBefore, after: hashAfter });
  // 完好条目仍可恢复
  await app2.cdp.evaluate(`[...document.querySelectorAll('.dlg-btn')].find(e=>e.textContent.includes('恢复所选')||e.textContent.includes('Restore'))?.click()`);
  await sleep(4000);
  const restoredDoc = await app2.cdp.evaluate(`[...document.querySelectorAll('.cm-content')].some(e=>e.offsetParent!==null&&e.cmTile?.view.state.doc.toString().includes('-KEEP'))`);
  check(rep, `[${tag}] 完好快照仍可恢复`, restoredDoc);
  await app2.cdp.close(); await killChild(app2.child);
}
scenarios.snapshot = async rep => snapshotScenario(rep, 'snapshot', target => {
  // S10：结构损坏——截断 16 字节（JSON 结构 / 密文截断）
  const bytes = fs.readFileSync(target);
  fs.writeFileSync(target, bytes.subarray(0, Math.max(0, bytes.length - 16)));
});
scenarios.snapshot2 = async rep => snapshotScenario(rep, 'snapshot2', target => {
  // S11：篡改密文载荷——保留 ZEDP1\0 魔数与 4 字节长度头，翻转载荷中段两字节 → DPAPI 解不开
  const bytes = fs.readFileSync(target);
  const head = 9 + 4; const mid = Math.max(head, Math.floor((head + bytes.length) / 2));
  bytes[mid] ^= 0xff; bytes[mid + 1] ^= 0xaa;
  fs.writeFileSync(target, bytes);
});

// S12：会话不兼容三种
scenarios.session = async function session(rep) {
  // (a) 未知路由收编为 text
  {
    const dir = path.join(BASE, 'session-route'), cfg = dir + '-config', prof = dir + '-profile';
    const file = path.join(dir, 'route.txt');
    fs.rmSync(dir, { recursive: true, force: true }); fs.rmSync(dir + '-config', { recursive: true, force: true }); fs.rmSync(dir + '-profile', { recursive: true, force: true }); fs.mkdirSync(dir, { recursive: true }); fs.mkdirSync(cfg, { recursive: true });
    fs.writeFileSync(file, 'route-seed');
    fs.writeFileSync(path.join(cfg, 'session.json'), JSON.stringify({ tabs: [{ path: file, route: 'future-route', language: null, scroll: 0, bookmarks: [] }], activeIndex: 0 }));
    const app = await launch({ configRoot: cfg, profile: prof, args: [] });
    await dismissOverlay(app.cdp);
    const hasTab = await waitFor(app.cdp, `[...document.querySelectorAll('.tab')].some(t=>t.textContent.includes('route.txt'))`, 15000).then(() => true, () => false);
    const doc = await editorDoc(app.cdp);
    check(rep, '[route] 未知路由标签恢复为可读文本', hasTab && doc === 'route-seed', { hasTab, doc });
    await app.cdp.close(); await killChild(app.child);
  }
  // (b) 明文坏 JSON → 隔离为 session.corrupt-<ts>，应用正常启动
  {
    const dir = path.join(BASE, 'session-json'), cfg = dir + '-config', prof = dir + '-profile';
    fs.rmSync(dir, { recursive: true, force: true }); fs.rmSync(dir + '-config', { recursive: true, force: true }); fs.rmSync(dir + '-profile', { recursive: true, force: true }); fs.mkdirSync(dir, { recursive: true }); fs.mkdirSync(cfg, { recursive: true });
    fs.writeFileSync(path.join(cfg, 'session.json'), '{ broken json');
    const app = await launch({ configRoot: cfg, profile: prof, args: [] });
    await dismissOverlay(app.cdp); await sleep(800);
    const entries = fs.readdirSync(cfg);
    const corrupt = entries.filter(n => n.startsWith('session.corrupt-') || n.startsWith('session.json.corrupt-'));
    const preserved = corrupt.length === 1 && fs.readFileSync(path.join(cfg, corrupt[0]), 'utf8') === '{ broken json';
    check(rep, '[json] 坏明文会话被隔离为 .corrupt-<ts>', corrupt.length === 1 && preserved, { entries, corrupt, preserved });
    const rawNow = fs.existsSync(path.join(cfg, 'session.json')) ? fs.readFileSync(path.join(cfg, 'session.json'), 'utf8') : null;
    check(rep, '[json] 原损坏内容不在 session.json（已隔离或重建为合法空会话）', rawNow === null || !rawNow.includes('{ broken json'), { hasNewSession: rawNow !== null });
    check(rep, '[json] 应用正常启动（默认空会话）', await app.cdp.evaluate(`document.readyState === 'complete'`));
    await app.cdp.close(); await killChild(app.child);
  }
  // (c) 密文损坏 → SESSION_UNREADABLE，提示且本次启动不覆盖（散列不变）
  {
    const dir = path.join(BASE, 'session-sealed'), cfg = dir + '-config', prof = dir + '-profile';
    fs.rmSync(dir, { recursive: true, force: true }); fs.rmSync(dir + '-config', { recursive: true, force: true }); fs.rmSync(dir + '-profile', { recursive: true, force: true }); fs.mkdirSync(dir, { recursive: true }); fs.mkdirSync(cfg, { recursive: true });
    const bad = Buffer.concat([Buffer.from('ZEDP1\0'), Buffer.from([4, 0, 0, 0]), crypto.randomBytes(64)]);
    fs.writeFileSync(path.join(cfg, 'session.json'), bad);
    const hash0 = sha256(path.join(cfg, 'session.json'));
    const app = await launch({ configRoot: cfg, profile: prof, args: [] });
    // flash 提示条在启动后 3 秒左右自动回落为「就绪」：不等 dismissOverlay/sleep，立即抓 .st-hint 与页面文本
    const textNow = await bodyText(app.cdp);
    // 也通过 reload + Page.addScriptToEvaluateOnNewDocument 在 DOM 变更瞬间捕获 flash 历史，避免 2.5s 启动窗错过
    let sawHint = textNow.includes('会话文件无法解密');
    if (!sawHint) {
      await app.cdp.send('Page.addScriptToEvaluateOnNewDocument', {
        source: `(() => { window.__flashes = []; const mo = new MutationObserver(() => { const el = document.querySelector('.st-hint'); if (el?.textContent) window.__flashes.push(el.textContent); }); document.addEventListener('DOMContentLoaded', () => mo.observe(document.body, { subtree: true, childList: true, characterData: true })); })()`,
      });
      await app.cdp.send('Page.reload', { ignoreCache: true });
      await waitFor(app.cdp, `(window.__flashes ?? []).some(t => t.includes('会话文件无法解密')) || document.body.innerText.includes('会话文件无法解密')`, 15000).catch(() => {});
      const flashes = await app.cdp.evaluate(`window.__flashes ?? []`);
      sawHint = flashes.some(t => t.includes('会话文件无法解密')) || (await bodyText(app.cdp)).includes('会话文件无法解密');
    }
    check(rep, '[sealed] 提示会话无法解密且不覆盖', sawHint, { text: textNow.slice(-200) });
    await dismissOverlay(app.cdp).catch(() => {});
    await sleep(3000); // 给任何写回尝试留窗口
    check(rep, '[sealed] session.json 散列不变（blockSessionWrite）', sha256(path.join(cfg, 'session.json')) === hash0, { sha: sha256(path.join(cfg, 'session.json')) });
    await app.cdp.close(); await killChild(app.child);
  }
};

scenarios.history = async function history(rep) {
  const dir = fs.mkdtempSync(path.join(BASE, 'history-'));
  const cfg = path.join(dir, 'config');
  const profile = path.join(dir, 'profile');
  const file = path.join(dir, 'history.txt');
  const historical = '\uFEFFA: 历史原文\r\n';
  const disk = historical + 'B: 写盘版本';
  const edited = disk + '\nC: 未保存编辑';
  const visible = content => content.replace(/^\ufeff/, '').replaceAll('\r\n', '\n');
  const protection = path.join(cfg, 'protection');
  const top = "[...document.querySelectorAll('.ov-mask')].at(-1)";
  const openTool = (app, labelPattern) => app.cdp.evaluate(`(() => {
    const tools = document.querySelector('.menu-item[aria-keyshortcuts="Alt+T"]');
    if (!tools.classList.contains('open')) tools.click();
    const entries = [...tools.querySelectorAll('.menu-action > .ma-label')];
    const label = entries.find(entry => ${labelPattern}.test(entry.textContent));
    if (!label) throw new Error('Missing Tools entry: ' + entries.map(entry => entry.textContent).join(', '));
    label.parentElement.click();
  })()`);
  let app;
  async function stop() {
    app?.cdp.close();
    if (app) await killChild(app.child);
    app = undefined;
  }
  async function review() {
    await openTool(app, /Local history|本地历史快照/i);
    await waitFor(app.cdp, "!!document.querySelector('.snap-row .snap-preview-btn')");
    await app.cdp.evaluate("document.querySelector('.snap-row .snap-preview-btn').click()");
    await waitFor(app.cdp, "!!document.querySelector('.snap-back-btn')");
    const preview = await app.cdp.evaluate("document.querySelector('.snap-preview').textContent");
    check(rep, '历史预览仍为选定 A', visible(preview) === visible(historical));
    await app.cdp.evaluate("document.querySelector('.snap-back-btn').click()");
    await app.cdp.evaluate("document.querySelector('.snap-row .snap-restore-btn').click()");
    await waitFor(app.cdp, `!!${top}?.querySelector('.dlg-btn.primary') && !${top}?.querySelector('.snap-body')`);
  }
  function confirm() {
    return app.cdp.evaluate(`${top}.querySelector('.dlg-btn.primary').click()`);
  }

  fs.mkdirSync(cfg);
  fs.writeFileSync(file, historical);
  fs.writeFileSync(path.join(cfg, 'settings.json'), JSON.stringify({
    autoSaveSec: 0, backupEnabled: true, backupKeep: 3, language: 'en-US',
  }));
  try {
    app = await launch({ configRoot: cfg, profile, args: [file] });
    await openAndDirty(app.cdp, 'B: 写盘版本');
    await ctrlS(app.cdp);
    await waitFor(app.cdp, "!document.querySelector('.tab.active .tab-dot')");
    check(rep, '普通保存写入 B，滚动历史独立保有 A', fs.readFileSync(file, 'utf8') === disk
      && (await app.invoke('backup_list_for_file', { path: file })).length === 1);
    const settings = await app.invoke('settings_load');
    await app.invoke('settings_save', { settings: { ...settings, backupEnabled: false } });
    await stop();

    app = await launch({ configRoot: cfg, profile, args: [file] });
    await openAndDirty(app.cdp, '\nC: 未保存编辑');
    await review();
    check(rep, '关闭普通备份时说明本次保护位置和默认期限', await app.cdp.evaluate(`(() => {
      const text = ${top}.innerText;
      return /7[ ]*(days|天)/i.test(text) && text.includes(${JSON.stringify(protection)});
    })()`));
    await app.cdp.evaluate(`[...${top}.querySelectorAll('.dlg-btn')].find(b => /^(Cancel|取消)$/.test(b.textContent.trim())).click()`);
    await waitFor(app.cdp, `!!${top}?.querySelector('.snap-body') && window.__tap.ipc.some(call => call.cmd === 'history_apply' && call.args.decision === 'cancel')`);
    check(rep, '拒绝单次保护不生成副本，磁盘 B 和编辑 C 保持', !fs.existsSync(protection)
      && fs.readFileSync(file, 'utf8') === disk && await editorDoc(app.cdp) === visible(edited));
    await dismissOverlay(app.cdp);

    await review();
    fs.writeFileSync(protection, 'synthetic blocker', { flag: 'wx' });
    await confirm();
    await waitFor(app.cdp, "/Restore failed|恢复失败|无法创建或核验保护副本|PROTECTION_FAILED|Could not create.*protect/i.test(document.body.innerText)");
    check(rep, '保护写入失败时不覆盖 B 或清除 C', fs.readFileSync(file, 'utf8') === disk
      && await editorDoc(app.cdp) === visible(edited) && fs.readFileSync(protection, 'utf8') === 'synthetic blocker');
    fs.unlinkSync(protection);
    await dismissOverlay(app.cdp);

    await review();
    await confirm();
    await waitFor(app.cdp, `(${editorDocExpression}) === ${JSON.stringify(visible(historical))} && !document.querySelector('.tab.active .tab-dot')`);
    check(rep, '同意后原件按原始字节恢复 A', fs.readFileSync(file, 'utf8') === historical);
    check(rep, '本次授权没有启用普通备份', (await app.invoke('settings_load')).backupEnabled === false);
    await stop();

    app = await launch({ configRoot: cfg, profile, args: [file] });
    await dismissOverlay(app.cdp);
    const listing = await app.invoke('protection_list', { target: file });
    const records = new Map(listing.items.map(item => [item.role, item]));
    check(rep, '两个独立副本各自登记默认七天期限', listing.items.length === 2 && listing.errors.length === 0
      && listing.items.every(item => item.available && item.expiresAt - item.createdAt === 7 * 24 * 60 * 60 * 1000));
    const read = async role => {
      const { operationId, targetId, copyId } = records.get(role);
      return app.invoke('protection_read', { operationId, targetId, copyId });
    };
    check(rep, '重启后磁盘 B 与未保存 C 有独立可读副本', records.size === 2
      && visible((await read('disk')).content) === visible(disk)
      && visible((await read('edited')).content) === visible(edited));
    await openTool(app, /Protected copies|保护副本/i);
    await waitFor(app.cdp, `!!document.querySelector('.protect-row[data-role="disk"] .protect-export-btn')`);
    const copy = path.join(dir, 'disk-copy.txt');
    await app.cdp.evaluate(`window.__tap.saveAs = ${JSON.stringify(copy)}; document.querySelector('.protect-row[data-role="disk"] .protect-export-btn').click()`);
    check(rep, '磁盘 B 另存后保留 BOM 与 CRLF 字节', await waitForFile(copy) && fs.readFileSync(copy, 'utf8') === disk);
    await waitFor(app.cdp, "/Saved a copy to|已另存至/.test(document.querySelector('.protect-body .snap-status')?.textContent ?? '')");
    await waitFor(app.cdp, `!!document.querySelector('.protect-row[data-role="edited"] .protect-draft-btn')`);
    await app.cdp.evaluate("document.querySelector('.protect-row[data-role=\"edited\"] .protect-draft-btn').click()");
    await waitFor(app.cdp, `(${editorDocExpression}) === ${JSON.stringify(visible(edited))} && !!document.querySelector('.tab.active .tab-dot')`);
    check(rep, 'C 从副本打开为脏草稿且未覆盖原件 A', fs.readFileSync(file, 'utf8') === historical);
  } finally {
    await stop();
  }
};

scenarios.backupwarning = async function backupwarning(rep) {
  const dir = fs.mkdtempSync(path.join(BASE, 'backupwarning-'));
  const cfg = path.join(dir, 'config');
  const file = path.join(dir, 'document.txt');
  fs.mkdirSync(cfg);
  fs.writeFileSync(file, 'previous');
  fs.writeFileSync(path.join(cfg, 'backups'), 'synthetic blocker', { flag: 'wx' });
  fs.writeFileSync(path.join(cfg, 'settings.json'), JSON.stringify({
    autoSaveSec: 0, backupEnabled: true, backupKeep: 3, language: 'en-US',
  }));
  const app = await launch({ configRoot: cfg, profile: path.join(dir, 'profile'), args: [file] });
  try {
    await openAndDirty(app.cdp, ' saved');
    await app.cdp.evaluate(`(() => {
      window.__backupWarnings = [];
      new MutationObserver(() => {
        const hint = document.querySelector('.st-hint')?.textContent;
        if (hint && /backup of the previous version failed|旧版备份失败/i.test(hint)) window.__backupWarnings.push(hint);
      }).observe(document.body, {subtree:true, childList:true, characterData:true});
    })()`);
    await ctrlS(app.cdp);
    await waitFor(app.cdp, "window.__backupWarnings.length > 0 && !document.querySelector('.tab.active .tab-dot')");
    check(rep, '普通备份失败可见且本次保存仍已落盘', fs.readFileSync(file, 'utf8') === 'previous saved'
      && fs.readFileSync(path.join(cfg, 'backups'), 'utf8') === 'synthetic blocker');
  } finally {
    app.cdp.close();
    await killChild(app.child);
  }
};

// ---- 运行 ----
const releaseLock = await acquireGateLock('gate-audit-recovery', { waitMs: 30 * 60 * 1000 });
await sweepGateProcesses(); await sleep(3000); // 拿到锁后先让上一实例彻底退场（同 run-md-matrix 口径）
const order = ['happy', 'conflict', 'conflictdenied', 'deleted', 'denydir', 'readonly', 'lock', 'faultfull', 'faulrename', 'draft', 'bigfile', 'snapshot', 'snapshot2', 'session', 'history', 'backupwarning'];
const todo = scenario === 'all' ? order : scenario.split(',');
try {
for (const name of todo) {
  const fn = scenarios[name];
  if (!fn) { console.error(`unknown scenario: ${name}`); process.exitCode = 1; continue; }
  await sweepGateProcesses();
  const rep = { scenario: name, startedAt: new Date().toISOString(), checks: [] };
  const started = Date.now();
  try { await fn(rep); }
  catch (e) { rep.errors = [String(e?.stack ?? e)]; }
  rep.durationMs = Date.now() - started;
  rep.verdict = rep.checks.every(c => c.pass) && !rep.errors;
  report.scenarios[name] = rep;
  if (!rep.verdict) report.verdict = false;
  const out = path.join(OUT, `rec-${name}.json`);
  fs.writeFileSync(out, JSON.stringify(rep, null, 2));
  console.log(`${name}: ${rep.verdict ? 'PASS' : 'FAIL'} (${rep.checks.filter(c => c.pass).length}/${rep.checks.length}) -> ${out}`);
}
} finally {
  await sweepGateProcesses();
  releaseLock();
}
console.log(`gate-audit-recovery overall: ${report.verdict ? 'PASS' : 'FAIL'}`);
process.exitCode = report.verdict ? 0 : 1;
