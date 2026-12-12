// gate-audit-export-offline.mjs — 「导出全程不产生网络请求」声明的原生实测（FR-026 / SC-009；用户指南离线导出一节）。
// 隔离实例打开含公式、图表、本地图片、两条远程图片地址与外链的 Markdown，在渲染预览面导出 Word 与 PDF；
// 经浏览器级 CDP（Target.setAutoAttach + 各会话 Network 域）记录导出期间页面、工作线程与 PDF 打印用的隐藏 WebView
// 发起的全部请求。判据：导出期间零外部请求（http(s) 且来源不是本应用自身：开发壳托管端口的同源资源、Tauri 本地协议主机）；
// 样本里的远程图片地址零请求，并按声明在完成提示里列为占位；导出文件真实生成。
// 量具自检：测前先让页面发一条真实的图片请求（RFC 5737 文档网段，不可路由），量具必须把它判为外部——判不出就不往下测。
// 用法: node tests/gates/gate-audit-export-offline.mjs <out.json>；只跑分类自检加 --selfcheck
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { spawn } from 'node:child_process';
import { EXE, RUN_DIR, PORT, FAST_DEV_PORT, acquireGateLock, waitTargets, connectCDP, setNativeWindowSize, killChild, sleep, waitFor, dismissOverlay,
  reloadApp, waitMounted, INIT_OBSERVERS } from '../gate-lib.mjs';

const SELF = process.argv.includes('--selfcheck');
const outFile = SELF ? '' : path.resolve(process.argv[2] ?? path.join(RUN_DIR, 'results', 'export-offline.json'));

/** 请求分类：只有本应用自身的来源算本机——开发壳托管端口的同源资源，以及 Tauri 的本地协议主机
 *  （页面 tauri、IPC ipc、资产 asset / zasset、PDF 打印页 zprint）。回环地址上的其他端口一律按外部计：
 *  样本里的远程图片就落在回环的关闭端口上，导出若去取图必须被报出来。 */
const APP_PREFIXES = [`http://127.0.0.1:${FAST_DEV_PORT}/`, `http://localhost:${FAST_DEV_PORT}/`];
const APP_HOSTS = new Set(['tauri.localhost', 'ipc.localhost', 'asset.localhost', 'zasset.localhost', 'zprint.localhost']);
const INTERNAL_SCHEMES = new Set(['data:', 'blob:', 'about:', 'chrome:', 'chrome-error:', 'chrome-extension:', 'edge:', 'devtools:', 'wasm:']);
const APP_SCHEMES = new Set(['ipc:', 'asset:', 'zasset:']);
function classify(url) {
  let parsed;
  try { parsed = new URL(url); } catch { return 'internal'; }
  if (APP_SCHEMES.has(parsed.protocol)) return 'app';
  if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
    if (APP_PREFIXES.some(prefix => url.startsWith(prefix))) return 'app';
    return APP_HOSTS.has(parsed.hostname) ? 'app' : 'external';
  }
  return INTERNAL_SCHEMES.has(parsed.protocol) ? 'internal' : 'external';
}
const originOf = url => { try { const u = new URL(url); return `${u.protocol}//${u.host}`; } catch { return url.slice(0, 24); } };

/** 分类口径自检：每条都必须判成给定结果，否则量具不可信 */
function selfCheck() {
  const bad = [];
  for (const [url, expected] of [
    ['https://example.com/x', 'external'], ['http://192.0.2.1/a.png', 'external'],
    ['http://127.0.0.1:9/remote-image.png', 'external'], ['http://localhost:9/x', 'external'],
    [`http://127.0.0.1:${FAST_DEV_PORT}/assets/index-abc.js`, 'app'], [`http://localhost:${FAST_DEV_PORT}/`, 'app'],
    ['http://ipc.localhost/plugin:dialog%7Csave', 'app'], ['http://tauri.localhost/index.html', 'app'],
    ['https://tauri.localhost/a', 'app'], ['http://asset.localhost/pic.png', 'app'], ['zasset://localhost/a.png', 'app'],
    ['http://zprint.localhost/ziedit-print/build.html', 'app'],
    ['data:image/png;base64,AAAA', 'internal'], [`blob:http://127.0.0.1:${FAST_DEV_PORT}/8f2c`, 'internal'], ['about:blank', 'internal'],
    ['chrome-error://chromewebdata/', 'internal'], ['wasm://wasm/000', 'internal'],
  ]) if (classify(url) !== expected) bad.push(`${url} → ${classify(url)}（应为 ${expected}）`);
  return bad;
}
if (SELF) { const bad = selfCheck(); console.log(bad.length ? '自检失败：' + bad.join(' | ') : '自检通过'); process.exit(bad.length ? 1 : 0); }

// ── 夹具（全部原创合成） ──
const scratchRoot = path.join(path.dirname(outFile), 'export-offline-scratch');
fs.rmSync(scratchRoot, { recursive: true, force: true });
fs.mkdirSync(scratchRoot, { recursive: true });
const CRC_TABLE = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
const crc32 = buf => { let c = 0xffffffff; for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
/** 8 位 RGBA 的纯色 PNG */
function png(width, height, rgba) {
  const raw = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) rgba.copy(raw, y * (width * 4 + 1) + 1 + x * 4);
  const chunk = (type, data) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
    const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(body));
    return Buffer.concat([len, body, crc]);
  };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4); ihdr[8] = 8; ihdr[9] = 6;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}
const REMOTE_1 = 'http://127.0.0.1:9/remote-image.png';
const REMOTE_2 = 'http://127.0.0.1:9/remote-image-2.png?cache=1';
const docPath = path.join(scratchRoot, 'export-offline.md');
fs.writeFileSync(path.join(scratchRoot, 'local-dot.png'), png(6, 6, Buffer.from([0x33, 0x66, 0xaa, 0xff])));
fs.writeFileSync(docPath, [
  '# 离线导出样本', '',
  'offline-export-marker 段落正文，包含中文与 English words。', '',
  '$$\\label{eq:py} x^2 + y^2 = z^2$$', '',
  '```mermaid', 'graph LR', '  A[起点] --> B[终点]', '```', '',
  '![本地图片](local-dot.png)', '', `![远程图片](${REMOTE_1})`, '', `![远程图片二](${REMOTE_2})`, '',
  '- 列表项一', '- [ ] 任务项', '',
  '[外链](https://example.com/x) 与 `inline code`。', '',
].join('\n'), 'utf8');

/** 读出 ZIP 包内各条目的文本（DOCX 正文核对用） */
function zipEntries(buf) {
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  if (eocd < 0) return [];
  const count = buf.readUInt16LE(eocd + 10);
  const out = [];
  let at = buf.readUInt32LE(eocd + 16);
  for (let i = 0; i < count; i++) {
    if (buf.readUInt32LE(at) !== 0x02014b50) break;
    const method = buf.readUInt16LE(at + 10), csize = buf.readUInt32LE(at + 20), nameLen = buf.readUInt16LE(at + 28), extraLen = buf.readUInt16LE(at + 30), commentLen = buf.readUInt16LE(at + 16 + 16);
    const local = buf.readUInt32LE(at + 42);
    const name = buf.subarray(at + 46, at + 46 + nameLen).toString('utf8');
    const dataStart = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
    const raw = buf.subarray(dataStart, dataStart + csize);
    out.push({ name, text: () => (method === 0 ? raw : zlib.inflateRawSync(raw)).toString('utf8') });
    at += 46 + nameLen + extraLen + commentLen;
  }
  return out;
}

/** 浏览器级 CDP 客户端：支持会话（flatten 自动附加），用来给每个页面 / 工作线程 / 打印 WebView 开 Network 域 */
class BrowserCdp {
  static async connect(wsUrl) {
    const socket = new WebSocket(wsUrl);
    await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = () => reject(new Error('浏览器级 CDP 连接失败')); });
    return new BrowserCdp(socket);
  }
  constructor(socket) {
    this.socket = socket; this.nextId = 0; this.pending = new Map(); this.listeners = new Map();
    socket.onmessage = event => {
      const message = JSON.parse(event.data);
      if (message.id) {
        const task = this.pending.get(message.id);
        if (!task) return;
        this.pending.delete(message.id); clearTimeout(task.timer);
        if (message.error) task.reject(new Error(JSON.stringify(message.error))); else task.resolve(message.result);
        return;
      }
      for (const listener of this.listeners.get(message.method) ?? []) listener(message.params, message.sessionId);
    };
  }
  send(method, params = {}, sessionId) {
    return new Promise((resolve, reject) => {
      const id = ++this.nextId;
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error('CDP timeout ' + method)); }, 30000);
      this.pending.set(id, { resolve, reject, timer });
      this.socket.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    });
  }
  on(method, listener) { if (!this.listeners.has(method)) this.listeners.set(method, new Set()); this.listeners.get(method).add(listener); }
  close() { this.listeners.clear(); this.socket.close(); }
}

// 对话框接管与格式收尾轮同一份：Tauri 2.12 的 __TAURI_INTERNALS__.invoke 不可写，包装静默失效；
// 文档启动期在它内部的全局 fetch 上接管，plugin:dialog|save 回预备好的目标并留痕，外链打开一律取消。
const EARLY_HOOK = `(() => { if (window.__fmt2Tap) return; window.__fmt2Tap = window.fetch;
  window.__fmt2Dialogs = []; window.__fmt2Ipc = []; window.__fmt2NextSave = null;
  window.fetch = function (input, init) {
    const headers = new Headers(init?.headers);
    if (!headers.has('Tauri-Callback')) return window.__fmt2Tap.call(this, input, init);
    const cmd = decodeURIComponent((String(typeof input === 'string' ? input : input?.url).match(/\\/([^/?#]+)(?:[?#].*)?$/) ?? [])[1] ?? '');
    window.__fmt2Ipc.push(cmd); if (window.__fmt2Ipc.length > 2000) window.__fmt2Ipc.shift();
    let result;
    if (cmd === 'plugin:dialog|save') { result = window.__fmt2NextSave; window.__fmt2NextSave = null; window.__fmt2Dialogs.push({ cmd, target: result }); }
    else if (cmd.startsWith('plugin:opener|')) result = null;
    else return window.__fmt2Tap.call(this, input, init);
    window.__TAURI_INTERNALS__.runCallback(Number(headers.get('Tauri-Callback')), result);
    return Promise.resolve(new Response(JSON.stringify(result), { status: 200, headers: { 'Content-Type': 'application/json', 'Tauri-Response': 'ok' } }));
  };
})();`;
const INSTALL_HOOK = `(async () => { if (typeof window.__fmt2Tap !== 'function' || window.fetch === window.__fmt2Tap) return 'not-installed';
  try { await window.__TAURI_INTERNALS__.invoke('plugin:opener|open_url', { url: 'https://example.org/export-tap' }); } catch (e) { return 'error:' + String(e); }
  return window.__fmt2Ipc.at(-1) === 'plugin:opener|open_url' ? 'ok' : 'miss'; })()`;

const out = { verdict: false, exe: EXE, exeSha256: crypto.createHash('sha256').update(fs.readFileSync(EXE)).digest('hex'),
  started: new Date().toISOString(), checks: [], exports: {}, targets: [], errors: [], selfCheck: selfCheck() };
const save = () => { fs.writeFileSync(outFile, JSON.stringify(out, null, 2)); };
const check = (name, pass, detail = {}) => {
  out.checks.push({ name, pass: pass === null ? null : !!pass, ...detail }); save();
  console.log(`${pass === null ? 'NOTE' : pass ? 'PASS' : 'FAIL'} ${name} ${JSON.stringify(detail).slice(0, 700)}`);
};

const releaseLock = await acquireGateLock('gate audit export offline', { waitMs: 25 * 60 * 1000 });
// 上一个原生实例可能刚释放锁、进程还在退出：单实例插件会把新启动的文档转交给它。留出退出时间再拉起。
await sleep(3000);
const profile = path.join(path.dirname(outFile), 'export-profile-' + crypto.randomUUID());
const env = { ...process.env, WEBVIEW2_USER_DATA_FOLDER: profile, ZIEDIT_GATE_CONFIG_ROOT: profile + '-config' };
const child = spawn(EXE, [docPath], { detached: true, stdio: 'ignore', env });
child.unref();
let cdp, browser;
// 全部目标（页面、工作线程、打印 WebView）的网络请求，按时间顺序
const requests = [];
const attachErrors = [];
const targetsSeen = [];
try {
  cdp = await connectCDP((await waitTargets(60000)).webSocketDebuggerUrl);
  await setNativeWindowSize(child.pid, 1296, 841); await sleep(800);
  await cdp.send('Page.enable');
  await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: 'window.__zieditTest ??= {};' });
  await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: EARLY_HOOK });
  await reloadApp(cdp); await waitMounted(cdp); await sleep(600);
  await dismissOverlay(cdp);
  await waitFor(cdp, `typeof window.__zieditTest?.runAction === 'function' && !!document.querySelector('.md-pm-surface .md-prose')`, 60000);
  const tap = await cdp.evaluate(INSTALL_HOOK);
  check('对话框接管安装（fetch 级接管，并当场验证生效）', tap === 'ok', { tap });
  if (tap !== 'ok') throw new Error(`IPC 接管没有生效（${tap}）：继续导出会弹出真的系统保存对话框，门禁中止`);

  // 浏览器级附加：已有的页面与线程立刻附上，之后新建的目标（PDF 打印用的隐藏 WebView）在开始执行前暂停，
  // 开完 Network 域再放行——不漏它的第一个请求
  browser = await BrowserCdp.connect((await (await fetch(`http://127.0.0.1:${PORT}/json/version`)).json()).webSocketDebuggerUrl);
  browser.on('Network.requestWillBeSent', (params, sessionId) => {
    requests.push({ url: params.request?.url ?? '', type: params.type ?? '', at: Date.now(), session: (sessionId ?? '').slice(0, 8), target: sessionTarget.get(sessionId) ?? '?' });
  });
  const sessionTarget = new Map();
  const attachSession = async (sessionId, info, waiting) => {
    sessionTarget.set(sessionId, info.type ?? '?');
    try {
      await browser.send('Network.enable', {}, sessionId);
      if (waiting) await browser.send('Runtime.runIfWaitingForDebugger', {}, sessionId);
      // 页面会话再开一层自动附加，才能接上它的专用工作线程（公式、代码高亮）
      if (info.type === 'page') await browser.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true }, sessionId);
    } catch (error) { attachErrors.push(`${info.type}: ${String(error?.message ?? error)}`); }
  };
  browser.on('Target.attachedToTarget', (params, sessionId) => {
    const info = params.targetInfo ?? {};
    targetsSeen.push({ type: info.type, url: (info.url ?? '').slice(0, 90), at: new Date().toISOString(), paused: params.waitingForDebugger === true, via: sessionId ? 'page-session' : 'browser' });
    void attachSession(params.sessionId, info, params.waitingForDebugger === true);
  });
  await browser.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true });
  await sleep(1500);
  const kinds = [...new Set(targetsSeen.map(item => item.type))];
  check('网络记录器已附加到页面与其工作线程', kinds.includes('page') && attachErrors.length === 0, { targets: kinds, count: targetsSeen.length, attachErrors });

  // 量具自检：让页面真发一条图片请求，必须被记到并判为外部
  requests.length = 0;
  await cdp.evaluate(`(() => { const img = new Image(); img.src = 'https://192.0.2.1/ziedit-gate-selftest.png'; return 1; })()`);
  let selfHit = null;
  for (let waited = 0; !selfHit && waited < 8000; waited += 200) { await sleep(200); selfHit = requests.find(item => item.url.includes('192.0.2.1')) ?? null; }
  check('量具自检：页面发出的真实外部图片请求被记到并判为外部', !!selfHit && classify(selfHit.url) === 'external', { hit: selfHit ?? null, verdict: selfHit ? classify(selfHit.url) : null });
  if (!selfHit || classify(selfHit.url) !== 'external') throw new Error('网络记录器抓不到页面发出的外部请求：后续「零外部请求」不可信，门禁中止');

  /** 等网络静下来：连续 1.5 秒没有新请求（预览对远程图片的失败加载、公式与图表渲染都结束） */
  const idle = async (budgetMs = 60000) => {
    const started = Date.now();
    let last = requests.length, quietSince = Date.now();
    while (Date.now() - started < budgetMs) {
      await sleep(250);
      if (requests.length !== last) { last = requests.length; quietSince = Date.now(); }
      else if (Date.now() - quietSince >= 1500) return true;
    }
    return false;
  };
  await idle();
  const baselineOrigins = [...new Set(requests.map(item => originOf(item.url)))].sort();
  out.baseline = { requests: requests.length, origins: baselineOrigins };
  // 预览阶段对样本远程图片的加载尝试单列：这是「允许加载远程图片」的呈现行为，不是导出行为
  const previewRemoteHits = requests.filter(item => item.url.startsWith(REMOTE_1) || item.url.startsWith(REMOTE_2.split('?')[0]));
  check('预览阶段对样本远程图片有过加载尝试（对照：导出时不应再出现）', null, { hits: previewRemoteHits.length, origins: baselineOrigins });
  save();

  const overlayText = `(() => { const m = [...document.querySelectorAll('.ov-mask')].at(-1); return m ? m.textContent : ''; })()`;
  const exportOne = async (kind, action, target) => {
    fs.rmSync(target, { force: true });
    await idle();
    await dismissOverlay(cdp).catch(() => {});
    requests.length = 0;
    const ipcBefore = await cdp.evaluate(`(window.__fmt2Ipc ?? []).length`);
    await cdp.evaluate(`window.__fmt2NextSave = ${JSON.stringify(target)}; 1`);
    const started = Date.now();
    await cdp.evaluate(`(() => { window.__zieditTest.runAction(${JSON.stringify(action)}); return 1; })()`);
    let landed = false;
    for (let i = 0; i < 240 && !landed; i++) { await sleep(250); landed = fs.existsSync(target); }
    const landedMs = Date.now() - started;
    // 文件落盘后继续记录：完成提示、缓存整理等收尾也在「导出全程」之内
    for (let i = 0; i < 40; i++) { await sleep(250); if (await cdp.evaluate(`!!document.querySelector('.ov-mask')`)) break; }
    await sleep(1500);
    const window_ = requests.slice();
    const external = window_.filter(item => classify(item.url) === 'external');
    const remoteHits = window_.filter(item => item.url.startsWith(REMOTE_1) || item.url.startsWith(REMOTE_2.split('?')[0]));
    const dialogs = await cdp.evaluate(`window.__fmt2Dialogs ?? []`);
    const warnings = await cdp.evaluate(`[...document.querySelectorAll('.ov-mask .export-warnings li')].map(li => li.textContent)`);
    const overlay = await cdp.evaluate(overlayText);
    const ipc = (await cdp.evaluate(`window.__fmt2Ipc ?? []`)).slice(ipcBefore);
    const buf = landed ? fs.readFileSync(target) : null;
    const record = out.exports[kind] = { landed, landedMs, bytes: buf?.length ?? 0, requests: window_.length, origins: [...new Set(window_.map(item => originOf(item.url)))].sort(),
      external: external.map(item => ({ url: item.url.slice(0, 160), type: item.type, target: item.target })), remoteHits: remoteHits.map(item => item.url.slice(0, 120)),
      ipc: [...new Set(ipc)], dialogs, warnings, overlay: overlay.slice(0, 200), types: [...new Set(window_.map(item => item.target))] };
    save();
    check(`${kind} 导出：保存对话框被接管，文件真实落盘`, landed && !!buf && dialogs.some(item => item.cmd === 'plugin:dialog|save' && item.target === target),
      { landed, bytes: buf?.length ?? 0, landedMs, dialogs });
    check(`${kind} 导出期间零外部请求`, external.length === 0, { requests: window_.length, external: record.external, origins: record.origins, targets: record.types });
    check(`${kind} 导出不去取样本里的远程图片地址`, remoteHits.length === 0, { hits: record.remoteHits });
    check(`${kind} 远程图片按声明列为占位并写进完成提示`, warnings.some(text => text.includes('remote-image.png')) && warnings.some(text => text.includes('remote-image-2.png')),
      { warnings, overlayHasExportDone: /导出完成|Export complete/.test(overlay) });
    check(`${kind} 导出期间的 IPC 命令`, null, { ipc: record.ipc });
    return buf;
  };

  const docx = await exportOne('Word', 'file.exportDocx', path.join(scratchRoot, 'export-offline.docx'));
  const docxText = docx && docx.length ? zipEntries(docx).find(entry => entry.name === 'word/document.xml')?.text() ?? '' : '';
  check('Word 导出：文档头正确、正文含样本标记与本地图片', !!docx && docx.subarray(0, 2).toString('latin1') === 'PK' && docxText.includes('offline-export-marker') && /word\/media\//.test(zipEntries(docx).map(entry => entry.name).join(' ')),
    { size: docx?.length ?? 0, marker: docxText.includes('offline-export-marker'), media: zipEntries(docx ?? Buffer.alloc(0)).map(entry => entry.name).filter(name => name.startsWith('word/media/')) });
  await dismissOverlay(cdp).catch(() => {});
  const pdf = await exportOne('PDF', 'file.exportPdf', path.join(scratchRoot, 'export-offline.pdf'));
  check('PDF 导出：文件头正确且至少一页', !!pdf && pdf.subarray(0, 5).toString('latin1') === '%PDF-' && (pdf.toString('latin1').match(/\/Type\s*\/Page[^s]/g) ?? []).length >= 1,
    { size: pdf?.length ?? 0, pages: pdf ? (pdf.toString('latin1').match(/\/Type\s*\/Page[^s]/g) ?? []).length : 0 });
  check('PDF 打印用的隐藏 WebView 已被网络记录器接住（导出期间出现过它的请求或页面目标）', null, { targets: targetsSeen.map(item => `${item.type}@${new Date(item.at).toISOString().slice(11, 19)}${item.paused ? '（暂停后放行）' : ''}`), attachErrors });
} catch (error) {
  out.errors.push(String(error?.stack ?? error).slice(0, 900)); save(); console.error('ERROR ' + String(error?.message ?? error));
} finally {
  try { cdp?.close(); } catch {}
  try { browser?.close(); } catch {}
  await killChild(child);
  await releaseLock();
}
out.targets = targetsSeen;
out.finished = new Date().toISOString();
out.verdict = out.errors.length === 0 && out.selfCheck.length === 0 && out.checks.every(item => item.pass !== false);
save();
console.log(`verdict: ${out.verdict ? 'PASS' : 'FAIL'} checks=${out.checks.length} failed=${out.checks.filter(item => item.pass === false).length} errors=${out.errors.length} → ${outFile}`);
process.exit(out.verdict ? 0 : 1);
