import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import http from 'node:http';
import net from 'node:net';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { connectCDP } from '../tests/gates/gate-lib.mjs';
import { workDir } from './work-dir.mjs';
import { invokedDirectly } from './invoked-directly.mjs';
import { verifyGenerator } from './asset-generator-history.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const evidence = 'compliance/asset-provenance/website/';
// 截图用的评审版可执行文件：由 ZIEDIT_WEBSITE_EXE 指定，缺省取本地工作目录（见 work-dir.mjs）里的 visual-review/ziedit-review.exe
const executable = path.resolve(process.env.ZIEDIT_WEBSITE_EXE ?? workDir('visual-review', 'ziedit-review.exe'));
const port = Number(process.env.ZIEDIT_WEBSITE_CDP_PORT ?? 9223);
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const sha = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const abs = relative => path.join(root, relative);
const read = relative => fs.readFileSync(abs(relative));
const relative = file => path.relative(root, file).replaceAll('\\', '/');
const record = file => ({ path: relative(file), bytes: fs.statSync(file).size, sha256: sha(fs.readFileSync(file)) });

// ── 公开回执的路径纪律 ──
// 回执会随仓库公开，绝不能出现开发机绝对路径，也不能出现工作区外的相对路径（`../`）。
// 仓库内的文件记相对路径（可核验）；仓库外的程序（评审程序、系统浏览器）只记公开标识、大小与散列。
const insideRoot = file => { const rel = path.relative(root, file); return !!rel && !rel.startsWith('..') && !path.isAbsolute(rel); };
/** 本地专属目录（内部资料 / 暂存 / 规格与代理工件）：不进公开回执，只留名称、大小与散列。 */
// 仅限本地的路径前缀：回执里出现这些位置时只留名称、大小与散列（清单与 .gitignore 里的本地资料条目保持一致）
const LOCAL_ONLY = /^(?:\.ziedit-work|docs\/tmp|docs\/pivotal|docs\/changes|docs\/design|docs\/PRD\.md|specs|\\.specify|\\.agents|\\.dsh)/;
export const publicRecord = file => {
  const base = { name: path.basename(file), bytes: fs.statSync(file).size, sha256: sha(fs.readFileSync(file)) };
  const rel = insideRoot(file) ? relative(file) : null;
  return rel && !LOCAL_ONLY.test(rel) ? { path: rel, ...base } : base;
};
/** 程序类（评审程序、系统浏览器）：只记公开标识、大小与散列，永不记路径。 */
export const programRecord = file => ({ name: path.basename(file), bytes: fs.statSync(file).size, sha256: sha(fs.readFileSync(file)) });
/** 路径前面允许紧贴的字符：空白与常见半角标点，加上全角标点（路径：E:…、，D:/…、（C:…）、「C:…」）与竖线、尖括号。
 *  只要求前面不是字母数字——http:/ 里的 p: 不会被误判成盘符。 */
const PATH_LEAD = String.raw`[\s"'(=,;：<>()|，、「【（）]`;
/** 绝对路径 / 工作区外路径 / file: URL 的形态（用于脱敏与 fail-closed 断言）。 */
const ABSOLUTE_PATH = new RegExp(String.raw`(?:(?:^|${PATH_LEAD})[A-Za-z]:[\\/]|\\\\[^\\/\s]+[\\/]|(?:^|[\s"'(])\/(?:Users|home|root|tmp|mnt|Volumes)\/|file:\/\/|\.\.[\\/]|^(?:docs\/tmp|docs\/pivotal|docs\/changes|docs\/design|specs|\\.specify|\\.agents|\\.dsh)\/)`);
/** 把 UI 文本里的路径脱敏成可公开的形态：先按给定替换表还原成仓库相对路径，再抹掉残留的绝对路径。 */
export function sanitizeText(value, substitutions = []) {
  if (typeof value !== 'string') return value;
  let text = value;
  for (const [from, to] of substitutions) if (from) text = text.split(from).join(to);
  text = text.split(root).join('');
  // 顺序有讲究：file URL 与 UNC 先于盘符，盘符先于 POSIX 路径，最后处理工作区外的相对路径
  text = text.replace(/file:\/\/[^\s]*/gi, '<removed-absolute-path>');
  text = text.replace(/\\\\[^\\/\s]+[\\/][^\s]*/g, '<removed-absolute-path>');
  text = text.replace(new RegExp(String.raw`(^|${PATH_LEAD})[A-Za-z]:[\\/][^\r\n\t]*`, 'g'), '$1<removed-absolute-path>');
  text = text.replace(/(?:\/(?:Users|home|root|tmp|mnt|Volumes)\/)[^\r\n\t\s]*/g, '<removed-absolute-path>');
  text = text.replace(/(^|[\s(=])(?:\.\.[\\/])+[^\r\n\t]*/g, '$1<removed-outside-path>');
  return text;
}
/** 递归审计：任何字符串出现绝对路径或工作区外路径即抛错（保存前调用，fail-closed）。 */
export function assertPublicSafe(value, where = 'receipt') {
  if (typeof value === 'string') {
    assert(!ABSOLUTE_PATH.test(value), `Receipt ${where} would expose a local or outside-workspace path: ${value.slice(0, 120)}`);
    return value;
  }
  if (Array.isArray(value)) { value.forEach((item, index) => { assertPublicSafe(item, where + '[' + index + ']'); }); return value; }
  if (value && typeof value === 'object') { for (const [key, item] of Object.entries(value)) assertPublicSafe(item, where + '.' + key); return value; }
  return value;
}
const saveJson = (file, value) => { assertPublicSafe(value, file); fs.mkdirSync(path.dirname(abs(file)), { recursive: true }); fs.writeFileSync(abs(file), JSON.stringify(value, null, 2) + '\n'); };
const pngSize = bytes => { assert(bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])), 'Not a PNG'); return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) }; };
const examples = {
  zh: { text: '工作笔记.txt', code: '任务清单.ts', markdown: '写作手册.md', language: 'zh-CN' },
  en: { text: 'workspace-notes.txt', code: 'task-list.ts', markdown: 'writing-guide.md', language: 'en-US' },
};

function files(directory) {
  if (!fs.existsSync(directory)) return [];
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
    assert(!entry.isSymbolicLink(), 'No symlink capture inputs');
    const file = path.join(directory, entry.name);
    return entry.isDirectory() ? files(file) : [file];
  }).sort();
}
function portFree(number) {
  return new Promise(resolve => {
    const server = net.createServer();
    server.once('error', () => resolve(false));
    server.listen(number, '127.0.0.1', () => server.close(() => resolve(true)));
  });
}
/** 端口必须属于自己：先确认空闲；采集结束后等 WebView2 子进程真正退出（killTree 之后端口会滞留约一秒）。 */
async function assertPortFree(number) {
  if (!(await portFree(number))) throw new Error(`Port ${number} is already in use; refusing to attach to an unrelated process`);
}
async function waitPortFree(number, timeout = 20000) {
  const until = Date.now() + timeout;
  while (Date.now() < until) {
    if (await portFree(number)) return;
    await pause(250);
  }
  throw new Error(`Port ${number} did not become free within ${timeout} ms after the review process was stopped`);
}
async function targetAt(number, predicate, timeout = 45000) {
  const until = Date.now() + timeout;
  while (Date.now() < until) {
    try {
      const response = await fetch(`http://127.0.0.1:${number}/json/list`);
      const found = (await response.json()).find(predicate);
      if (found) return found;
    } catch {}
    await pause(100);
  }
  throw new Error(`No matching CDP target on ${number}`);
}
async function waitFor(cdp, expression, timeout = 30000) {
  const until = Date.now() + timeout;
  while (Date.now() < until) {
    if (await cdp.evaluate(expression).catch(() => false)) return;
    await pause(100);
  }
  const state = await cdp.evaluate("({url:location.href,title:document.title,lang:document.documentElement.lang,tabs:[...document.querySelectorAll('#tabbar .tab')].map(e=>e.innerText),body:document.body.innerText.slice(0,2400)})").catch(() => null);
  throw new Error('UI did not reach expected real state: ' + expression + '\n' + JSON.stringify(state));
}
async function settle(cdp) {
  await cdp.evaluate('document.fonts.ready');
  await cdp.evaluate('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
  await pause(500);
}
async function stopOwned(child) {
  if (!child || child.exitCode !== null) return;
  if (process.platform !== 'win32') { child.kill('SIGTERM'); return; }
  const killer = spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
  await new Promise(resolve => killer.once('exit', resolve));
}
/** Headless Edge hands its work to a fresh browser process and the launcher exits at once, so finishing by
 *  child-process tree leaves the real browser (and the debugging port) behind. Close it over CDP first;
 *  anything still running is terminated by the private profile directory of this run only. */
async function stopHeadlessBrowser(cdp, profile) {
  await cdp?.send('Browser.close').catch(() => {});
  await pause(600);
  const literal = profile.replace(/'/g, "''");
  const script = `Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -and $_.CommandLine.Contains('${literal}') } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }`;
  spawnSync('powershell', ['-NoProfile', '-Command', script], { stdio: 'ignore', windowsHide: true });
}
async function invoke(cdp, name, args = {}) {
  return cdp.evaluate(`window.__TAURI_INTERNALS__.invoke(${JSON.stringify(name)},${JSON.stringify(args)})`);
}
async function click(cdp, expression) {
  const result = await cdp.evaluate(`(()=>{const element=(${expression});if(!element)return false;element.click();return true;})()`);
  assert(result, 'Missing real control: ' + expression);
}
async function closeWelcome(cdp) {
  await cdp.evaluate("[...document.querySelectorAll('.welcome-box button')].find(e=>/开始使用|Get started/.test(e.textContent))?.click()");
}
async function capture(cdp, output, expected) {
  await settle(cdp);
  const result = await cdp.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false, fromSurface: true });
  const bytes = Buffer.from(result.data, 'base64');
  const dimensions = pngSize(bytes);
  assert.deepEqual(dimensions, expected, `Unexpected native capture dimensions at ${output}; resize the real window, do not scale the bitmap`);
  fs.mkdirSync(path.dirname(abs(output)), { recursive: true });
  fs.writeFileSync(abs(output), bytes);
  return { ...record(abs(output)), ...dimensions };
}
async function applicationAssets(cdp) {
  const assets = await cdp.evaluate(`(async()=>{const urls=[...new Set([...document.querySelectorAll('script[src],link[rel="stylesheet"]')].map(e=>e.src||e.href).concat(performance.getEntriesByType('resource').map(e=>e.name)))].filter(url=>url.startsWith(location.origin+'/')&&/\\.(?:js|css|woff2?)(?:$|\\?)/.test(url));return Promise.all(urls.sort().map(async url=>{const response=await fetch(url);if(!response.ok)throw Error('Missing app asset '+url);const bytes=await response.arrayBuffer();const hash=await crypto.subtle.digest('SHA-256',bytes);return {url,path:new URL(url).pathname,bytes:bytes.byteLength,sha256:[...new Uint8Array(hash)].map(v=>v.toString(16).padStart(2,'0')).join('')};}));})()`);
  return assets.map(asset => {
    const currentDist = abs('dist/' + decodeURIComponent(asset.path.replace(/^\//, '')));
    return { ...asset, matchesCurrentDist: fs.existsSync(currentDist) && sha(fs.readFileSync(currentDist)) === asset.sha256 };
  });
}

/** 应用会把命令行里的相对路径解析成绝对路径，状态栏因此显示完整路径。为了让截图里不出现开发机目录，
 *  把样例目录临时映射成一个盘符（subst：仅当前登录会话有效，不需要管理员权限），再以该盘符下的目录为
 *  工作目录、用相对文件名打开——应用真实地看到 `<盘符>:\写作手册.md`，不做任何 DOM 或样式伪造。 */
async function mapExamplesDrive(directory) {
  for (const letter of ['Z', 'Y', 'X', 'W', 'V', 'U']) {
    const run = spawnSync('subst', [letter + ':', directory], { stdio: 'ignore', windowsHide: true });
    if (run.status === 0) return letter;
  }
  throw new Error('No free drive letter for the temporary sample mapping');
}
/** 撤掉临时盘符映射。`subst X: /D` 在还有进程占着该盘（工作目录在盘上的启动器、评审程序）时会失败：调用方先收掉
 *  自己启动的进程，这里再重试几次；返回是否确实撤掉——撤不掉时调用方必须如实报错，不能悄悄留下一个指向样例目录的盘符。 */
export async function unmapDrive(letter, { run = drive => spawnSync('subst', [drive + ':', '/D'], { stdio: 'ignore', windowsHide: true }).status,
  wait = pause, attempts = 5 } = {}) {
  if (!letter) return true;
  for (let attempt = 0; attempt < attempts; attempt++) {
    if (run(letter) === 0) return true;
    await wait(400);
  }
  return false;
}
/** 截图守卫（fail-closed）：可见文本里出现映射盘符以外的盘符路径或 UNC 路径即为真。图上无法脱敏，所以宁严勿漏：
 *  盘符只要求前面不是字母数字（`https://` 里的 `s:/` 不算），全角冒号、竖线、尖括号之后紧贴的路径同样识别；
 *  UNC 的两种写法都算，只有 http(s) 网址里的 `//host/` 不算（`file://server/share/x` 是本机路径，照算）。 */
export function exposesLocalPath(text, driveLetter) {
  if (typeof text !== 'string') return false;
  const own = driveLetter.toUpperCase() + driveLetter.toLowerCase();
  return new RegExp(String.raw`(?:^|[^A-Za-z0-9])(?![${own}]:)[A-Za-z]:[\\/]|(?<!https?:)[\\/]{2}[^\\/\s]+[\\/]`).test(text);
}

async function nativeCapture() {
  assert(process.platform === 'win32', 'Native capture currently documents the Windows review build');
  assert.equal(path.basename(executable).toLowerCase(), 'ziedit-review.exe', 'Use a separately identified review executable, never the installed application');
  assert(fs.existsSync(executable), 'Review executable missing');
  await assertPortFree(port);
  const runtime = fs.mkdtempSync(path.join(os.tmpdir(), 'ziedit-website-capture-'));
  try {
  const results = [];
  const examplesDir = abs(evidence + 'examples');
  const build = { executable: programRecord(executable), currentDistSnapshot: files(abs('dist')).map(record),
    note: 'Current dist is recorded independently. Only loaded application assets whose hashes match may be identified with it. The review executable is a separately identified build of this source revision; its own embedded assets are verified through the loaded-asset records, not assumed from the dist snapshot.' };
  const loadedAssets = [];
  // 单实例转发的启动器：正常情况下转发后自行退出；没等到标签出现等异常路径上由收尾统一收掉——
  // 它的工作目录在映射盘上，留着不收，盘符就撤不掉
  const openers = new Set();
  let liveChild = null;
  const driveLetter = await mapExamplesDrive(examplesDir);
  // Ctrl+C / 终止不会走 finally：映射必须在这里撤掉，否则登录会话里留下一个指向样例目录的盘符
  const releaseOnSignal = signal => {
    const owned = [...openers, liveChild].filter(item => item && item.exitCode === null);
    for (const item of owned) spawnSync('taskkill', ['/PID', String(item.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    spawnSync('subst', [driveLetter + ':', '/D'], { stdio: 'ignore', windowsHide: true });
    process.exit(signal === 'SIGINT' ? 130 : 143);
  };
  process.once('SIGINT', releaseOnSignal);
  process.once('SIGTERM', releaseOnSignal);
  try {
  // 官网同时展示浅色与深色两套真实界面：每个语言各采两遍，设置走普通 settings IPC，不注入样式。
  const tones = [['light', 'paper'], ['dark', 'black']];
  for (const [locale, spec] of Object.entries(examples)) {
    for (const [tone, theme] of tones) {
      let child, cdp;
      const sampleDir = path.join(examplesDir, locale);
      const sampleNames = ['text', 'code', 'markdown'].map(kind => spec[kind]);
      const sampleFiles = sampleNames.map(name => path.join(sampleDir, name));
      for (const file of sampleFiles) assert(fs.existsSync(file));
      // 标签只显示文件名；状态栏显示盘符路径（相对路径已由应用解析为绝对路径，见 mapExamplesDrive）。
      try {
        const profile = path.join(runtime, `${locale}-${tone}`);
        fs.mkdirSync(profile, { recursive: true });
        child = spawn(executable, sampleNames, { cwd: `${driveLetter}:\\${locale}`, stdio: 'ignore', windowsHide: false,
          env: { ...process.env, APPDATA: path.join(profile, 'AppData/Roaming'), LOCALAPPDATA: path.join(profile, 'AppData/Local'),
            WEBVIEW2_USER_DATA_FOLDER: path.join(profile, 'WebView2'), WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${port}` } });
        liveChild = child;
        const target = await targetAt(port, item => item.type === 'page' && item.url.startsWith('http://tauri.localhost'));
        cdp = await connectCDP(target.webSocketDebuggerUrl);
        await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 832, deviceScaleFactor: 1, mobile: false });
        await waitFor(cdp, "!!window.__TAURI_INTERNALS__ && document.querySelectorAll('#tabbar .tab').length>0");
        await closeWelcome(cdp);
        const settings = await invoke(cdp, 'settings_load');
        // Ordinary settings IPC + application reload; no stylesheet/DOM fabrication.
        await invoke(cdp, 'settings_save', { settings: { ...settings, language: spec.language, theme, mdDefaultMode: 'preview' } });
        await cdp.send('Page.reload');
        await pause(800); // Page.reload resolves before the old document is replaced; do not click stale tabs.
        const expectedMenu = locale === 'en' ? 'File' : '文件';
        await waitFor(cdp, `document.readyState==='complete' && document.querySelector('#menubar .menu-item')?.innerText.startsWith(${JSON.stringify(expectedMenu)})`);
        await waitFor(cdp, `document.documentElement.dataset.tone===${JSON.stringify(tone)}`);
        await closeWelcome(cdp);
        // Windows Known Folder APIs can retain the separately identified review profile despite APPDATA overrides,
        // and a reload may bring back tabs from an earlier capture. Using real controls only: close every tab that is
        // not one of this locale's samples, and open any missing sample through single-instance forwarding, until
        // exactly the three samples are open. Same-name tabs carry a parent-directory suffix, so compare base names.
        const sampleSet = Object.values(spec).slice(0, 3);
        const hasSample = name => `[...document.querySelectorAll('#tabbar .tab-name')].some(e=>(e.textContent??'').replace(/ \\([^()]*\\)$/,'')===${JSON.stringify(name)})`;
        const threeSamples = `${JSON.stringify(sampleSet)}.every(name=>[...document.querySelectorAll('#tabbar .tab-name')].some(el=>el.textContent===name)) && document.querySelectorAll('#tabbar .tab').length===3`;
        const launchDir = `${driveLetter}:\\${locale}`;
        for (let attempt = 0; attempt < 4 && !(await cdp.evaluate(threeSamples).catch(() => false)); attempt++) {
          // Close stale tabs one at a time, looking the next one up again after every click: once one of two same-name
          // tabs is gone the other loses its "(parent directory)" suffix, so a list taken up front goes stale.
          // Find and click in the same evaluation so the lookup never runs against a renamed tab.
          // A tab is stale when its base name is not one of this locale's samples, or when it is a leftover copy of a
          // sample that still carries a "(parent directory)" suffix from an interrupted earlier capture: such copies
          // are redundant once an exact-named tab exists, and while several copies share a base name all but one go.
          for (let guard = 0; guard < 30; guard++) {
            const closed = await cdp.evaluate(`(()=>{const base=e=>(e.querySelector('.tab-name')?.textContent??'').replace(/ \\([^()]*\\)$/,'');const tabs=[...document.querySelectorAll('#tabbar .tab')];const keep=${JSON.stringify(sampleSet)};
              const copies=new Map();for(const e of tabs){const name=base(e);copies.set(name,(copies.get(name)??0)+1);}
              const stale=tabs.find(e=>{const name=base(e);const text=e.querySelector('.tab-name')?.textContent??'';if(!keep.includes(name))return true;
                return text!==name&&(copies.get(name)>1||tabs.some(other=>other!==e&&other.querySelector('.tab-name')?.textContent===name));});
              const button=stale?.querySelector('.tab-close');if(!button)return false;button.click();return true;})()`);
            if (!closed) break;
            await pause(200);
          }
          for (const name of sampleSet) {
            if (await cdp.evaluate(hasSample(name))) continue;
            const opener = spawn(executable, [name], { cwd: launchDir, stdio: 'ignore', windowsHide: true,
              env: { ...process.env, WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: '--remote-debugging-port=0' } });
            openers.add(opener);
            await waitFor(cdp, hasSample(name), 20000);
            if (opener.exitCode === null) await stopOwned(opener);
            openers.delete(opener);
          }
          await pause(400);
        }
        await waitFor(cdp, threeSamples);
        for (const kind of ['text', 'code', 'markdown']) {
          const name = spec[kind];
          await click(cdp, `[...document.querySelectorAll('#tabbar .tab')].find(e=>e.querySelector('.tab-name')?.textContent===${JSON.stringify(name)})`);
          await waitFor(cdp, `document.querySelector('#tabbar .tab.active .tab-name')?.textContent===${JSON.stringify(name)}`);
          await waitFor(cdp, kind === 'markdown' ? "!!document.querySelector('.md-pm-surface .md-prose h1')" : "!!document.querySelector('.cm-content')");
          const rawState = await cdp.evaluate(`({url:location.href,title:document.title,language:document.documentElement.lang,theme:document.documentElement.className,viewport:{width:innerWidth,height:innerHeight,dpr:devicePixelRatio},active:document.querySelector('.tab.active')?.title,mode:document.querySelector('.mode-cell')?.textContent,sidebar:document.querySelector('#sidebar')?.innerText,dialogs:document.querySelectorAll('.ov-mask').length,statusHint:document.querySelector('.statusbar .st-hint')?.textContent??''})`);
          // 图上不能脱敏：状态栏、标签悬停路径、侧栏文本里若出现映射盘符以外的盘符路径或 UNC 路径，直接失败，
          // 不生成带开发机目录的截图（exposesLocalPath：全角标点、竖线之后紧贴的路径同样识别）
          for (const key of ['statusHint', 'active', 'sidebar', 'title']) {
            assert(!exposesLocalPath(rawState[key], driveLetter), `${key} would expose a real path in the image: ` + String(rawState[key] ?? '').slice(0, 200));
          }
          // 回执可公开：UI 文本里的样本路径（盘符路径或绝对路径）换成仓库相对路径，其余绝对路径由 sanitizeText 抹掉
          const substitutions = sampleFiles.map(file => [file, relative(file)])
            .concat([[`${driveLetter}:\\`, relative(examplesDir) + '/'], [sampleDir, relative(sampleDir)], [profile, '<review-profile>']]);
          const state = Object.fromEntries(Object.entries(rawState).map(([key, value]) => [key, typeof value === 'string' ? sanitizeText(value, substitutions) : value]));
          state.selectedLanguage = (await invoke(cdp, 'settings_load')).language;
          assert.equal(state.selectedLanguage, spec.language);
          state.selectedTheme = (await invoke(cdp, 'settings_load')).theme;
          assert.equal(state.selectedTheme, theme);
          assert.equal(state.dialogs, 0, 'An overlay would conceal the application');
          assert(state.active.includes(name), 'Active file mismatch');
          const raw = await capture(cdp, evidence + `raw/${tone}/${locale}/${kind}.png`, { width: 1280, height: 832 });
          const destination = `website/shots/${locale}/${kind}${tone === 'dark' ? '-dark' : ''}.png`;
          fs.copyFileSync(abs(raw.path), abs(destination));
          results.push({ locale, tone, theme, kind, sample: publicRecord(path.join(sampleDir, name)), state, raw, published: record(abs(destination)), method: 'Unmodified real Tauri WebView2 Page.captureScreenshot; byte-for-byte copy, no cropping, bitmap resizing, DOM composition or stylesheet injection.' });
        }
        loadedAssets.push({ locale, tone, assets: await applicationAssets(cdp) });
        console.log('Captured real native website images: ' + locale + '/' + tone);
      } finally {
        cdp?.close();
        await stopOwned(child);
        liveChild = null;
      }
      await pause(500);
      await waitPortFree(port);
    }
  }
  } finally {
    for (const signal of ['SIGINT', 'SIGTERM']) process.off(signal, releaseOnSignal);
    for (const opener of openers) { openers.delete(opener); await stopOwned(opener); } // 工作目录在映射盘上：先收掉，盘符才撤得掉
    if (!(await unmapDrive(driveLetter))) {
      console.error(`Temporary sample drive ${driveLetter}: could not be removed; remove it by hand with: subst ${driveLetter}: /D`);
      process.exitCode = 1;
    }
  }
  saveJson(evidence + 'native-capture.json', { schema: 1, capturedAt: new Date().toISOString(),
    origin: 'New light- and dark-theme capture in this remediation session; historical screenshots are replaced, not retroactively attributed.',
    authorship: 'Sample text and code newly written for ZiEdit in this session; no external article, sample code, image or real personal/project data was copied. Project MIT license applies to these new contributions; depicted application components retain their own notices.',
    script: publicRecord(abs('scripts/capture-website-assets.mjs')), host: { platform: os.platform(), release: os.release(), architecture: os.arch() },
    isolation: 'Separately identified dev.ziedit.visual-review executable/profile; fresh per-language-and-theme WEBVIEW2_USER_DATA_FOLDER. APPDATA/LOCALAPPDATA overrides are requested but Windows Known Folder APIs may retain the review configuration; stale review tabs are closed via real controls. Only owned child PIDs are stopped. Installed dev.ziedit.app is not attached, reconfigured or closed.',
    samplePathPresentation: 'The application resolves relative command-line paths to absolute paths, so the status bar shows a full path. The examples directory is therefore opened through a temporary drive mapping (subst, removed after the capture): images show a neutral drive path and no developer-machine directory. No DOM, stylesheet or bitmap editing is involved.',
    build, loadedAssets, results });
  } finally {
    fs.rmSync(runtime, { recursive: true, force: true });
  }
}

async function ogCapture() {
  const edge = process.env.ZIEDIT_WEBSITE_BROWSER ?? ['C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', 'C:/Program Files/Microsoft/Edge/Application/msedge.exe'].find(file => fs.existsSync(file));
  assert(edge && fs.existsSync(edge), 'Set ZIEDIT_WEBSITE_BROWSER to a local Chromium/Edge executable');
  const browserPort = 9224;
  await assertPortFree(browserPort);
  const site = abs('website');
  const server = http.createServer((request, response) => {
    let pathname;
    try {
      pathname = decodeURIComponent(new URL(request.url, 'http://localhost').pathname);
    } catch {
      response.writeHead(400).end();
      return;
    }
    const file = path.resolve(site, '.' + (pathname === '/' ? '/index.html' : pathname));
    if (!file.startsWith(site + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) { response.writeHead(404).end(); return; }
    const mime = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.png': 'image/png', '.svg': 'image/svg+xml' }[path.extname(file)] ?? 'application/octet-stream';
    response.writeHead(200, { 'Content-Type': mime }); fs.createReadStream(file).pipe(response);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${server.address().port}/`;
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'ziedit-website-og-'));
  let child, cdp;
  try {
    child = spawn(edge, ['--headless=new', '--no-first-run', '--no-default-browser-check', `--remote-debugging-port=${browserPort}`, `--user-data-dir=${profile}`, url], { stdio: 'ignore', windowsHide: true });
    const target = await targetAt(browserPort, item => item.type === 'page');
    cdp = await connectCDP(target.webSocketDebuggerUrl);
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1262, height: 624, deviceScaleFactor: 1, mobile: false });
    await cdp.send('Page.navigate', { url });
    await waitFor(cdp, "document.readyState==='complete' && [...document.images].every(image=>image.complete && image.naturalWidth>0)");
    await click(cdp, "document.querySelector('[data-set-lang=zh]')");
    const raw = await capture(cdp, evidence + 'raw/og.png', { width: 1262, height: 624 });
    fs.copyFileSync(abs(raw.path), abs('website/og.png'));
    const inputs = files(site).filter(file => relative(file) !== 'website/og.png').map(record);
    saveJson(evidence + 'og-capture.json', { schema: 1, capturedAt: new Date().toISOString(),
      origin: 'New real website first-viewport capture in this remediation session. No DOM/CSS injection, composition or image resampling.',
      script: publicRecord(abs('scripts/capture-website-assets.mjs')), browser: programRecord(edge), browserVersion: await cdp.send('Browser.getVersion'),
      viewport: { width: 1262, height: 624, dpr: 1 }, servedOrigin: 'Ephemeral loopback static server for repository website only; no use of port 1420 or DSH.',
      inputs, raw, published: record(abs('website/og.png')) });
  } finally {
    await stopHeadlessBrowser(cdp, profile);
    fs.rmSync(profile, { recursive: true, force: true });
    cdp?.close(); await stopOwned(child); await new Promise(resolve => server.close(resolve));
  }
}

function verify() {
  const counts = {};
  for (const file of ['native-capture.json', 'og-capture.json']) {
    const report = JSON.parse(read(evidence + file));
    const script = 'scripts/capture-website-assets.mjs';
    const { name, ...generator } = report.script;
    assert.equal(name, path.basename(script));
    verifyGenerator(script, read(script), generator);
    const pairs = report.results ?? [report];
    for (const pair of pairs) {
      for (const item of [pair.raw, pair.published, ...(pair.sample ? [pair.sample] : [])]) assert.deepEqual(record(abs(item.path)), { path: item.path, bytes: item.bytes, sha256: item.sha256 });
      assert.equal(pair.raw.sha256, pair.published.sha256, 'Published image differs from the raw capture');
    }
    if (report.inputs) for (const item of report.inputs) assert.deepEqual(record(abs(item.path)), item, 'Website inputs changed after OG capture: ' + item.path);
    counts[file] = pairs.length;
  }
  console.log(`Website samples, ${counts['native-capture.json']} native images, OG image, raw copies and capture receipts verified. Historical assets are not covered by these new receipts.`);
}

// 只有直接运行时才采集：测试 import 本模块只用它的纯函数（脱敏 / 审计）
if (invokedDirectly(process.argv[1], import.meta.url)) {
  const command = process.argv[2];
  try {
    if (command === '--native') await nativeCapture();
    else if (command === '--og') await ogCapture();
    else if (command === '--verify') verify();
    else throw new Error('Use --native, --og or --verify. Only the independently identified review executable may be captured.');
  } catch (error) { console.error(error.stack ?? error); process.exitCode = 1; }
}
