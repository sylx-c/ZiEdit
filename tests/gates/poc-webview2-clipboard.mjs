// poc-webview2-clipboard.mjs — 真实 WebView2 Runtime 里的富文本剪贴板通道验证。
// 回答三问（结论回写本地研究记录）：
//   ① 系统剪贴板同时含 HTML Format 与纯文本时，原生 paste 事件的 clipboardData 是否携带 text/html？
//   ② 同一手势里，壳层全局 Ctrl+V 动作（edit.paste → 原生插件读文本后插入）与浏览器原生 paste 事件
//      是否双执行（插入次数 / keydown 是否被 preventDefault）？
//   ③ navigator.clipboard.read() / readText()（异步剪贴板 API）在本应用 WebView2 的权限结果。
// 用法：node tests/gates/poc-webview2-clipboard.mjs   （需先有隔离门禁构建；结果落 RUN_DIR/results/poc-webview2-clipboard.json）
// 副作用：会改写使用者的系统剪贴板（富文本、位图）。开跑前先做快照（文本 / 文件列表 / 位图），结束后在 finally 里还原；
//   快照做不了就不往下跑。其余格式只记进报告、不还原；还原失败时清空剪贴板，并让退出码非 0。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, execFileSync } from 'node:child_process';
import { EXE, RUN_DIR, waitTargets, connectCDP, waitFor, dismissOverlay, killChild, clickXY, sleep } from './gate-lib.mjs';
import { cfHtml, cfHtmlOffsetProblems, CLIPBOARD_SNAPSHOT_PS, CLIPBOARD_RESTORE_PS, CLIPBOARD_CLEAR_PS, asciiJson } from './gate-criteria.mjs';

const dir = path.join(RUN_DIR, 'poc-webview2-clipboard');
fs.mkdirSync(dir, { recursive: true });
const scratch = path.join(dir, 'scratch.txt'); // 纯文本：任何版本的门禁构建都直接进源码编辑面（POC 验证平台行为，与 Markdown 模式无关）
fs.writeFileSync(scratch, 'line1\n');
const output = path.join(RUN_DIR, 'results/poc-webview2-clipboard.json');
fs.mkdirSync(path.dirname(output), { recursive: true });
const out = { verdict: false, exe: EXE, exeSha256: crypto.createHash('sha256').update(fs.readFileSync(EXE)).digest('hex'),
  runtime: undefined, findings: {}, errors: [] };
const save = () => fs.writeFileSync(output, JSON.stringify(out, null, 2));

/** 经 pwsh（STA）执行一段剪贴板脚本；input 从标准输入送入（还原时的快照可能有几 MB，不能走参数）。 */
const runClipboardScript = (script, input) => execFileSync('pwsh', ['-NoProfile', '-STA', '-Command', script],
  { input, encoding: 'utf8', windowsHide: true, maxBuffer: 256 * 1024 * 1024 }).trim();
const snapshotClipboard = () => JSON.parse(runClipboardScript(CLIPBOARD_SNAPSHOT_PS));

/** finally 里还原开跑前的剪贴板，结果如实写进报告：文本 / 文件列表 / 位图按快照写回；原本为空、或只有无法还原的格式，
 *  则清空。写回后再读一次核对；还原本身抛错时退而清空——至少不把 POC 的内容留在使用者的剪贴板里。 */
function restoreClipboard(snapshot) {
  const record = { ok: false, formatsBefore: snapshot.formats ?? null, formatsAfter: null, verified: null, error: null };
  const restorable = snapshot.text != null || !!snapshot.files || !!snapshot.image;
  if (snapshot.formats?.length && !restorable) record.note = 'clipboard held only formats this POC cannot restore; cleared instead of leaving POC content behind';
  try {
    runClipboardScript(CLIPBOARD_RESTORE_PS, asciiJson(snapshot));
    const after = snapshotClipboard();
    record.formatsAfter = after.formats;
    record.verified = { textMatches: (after.text ?? null) === (snapshot.text ?? null), filesRestored: !snapshot.files || !!after.files, imageRestored: !snapshot.image || !!after.image };
    record.ok = Object.values(record.verified).every(Boolean);
  } catch (error) {
    record.error = String(error?.message ?? error);
    try { runClipboardScript(CLIPBOARD_CLEAR_PS); record.formatsAfter = []; }
    catch (clearError) { record.clearError = String(clearError?.message ?? clearError); }
  }
  return record;
}

/** 系统剪贴板同时写入 HTML Format（完整 CF_HTML）与 Unicode 文本。 */
function setRichClipboard(html, text) {
  const payload = cfHtml(html), problems = cfHtmlOffsetProblems(Buffer.from(payload, 'utf8'));
  // 声明偏移与实际字节位置对不上时，严格按偏移切片的消费者读到的是碎片——这一步要验的输入本身就不合规，不写进剪贴板
  if (problems.length) throw new Error('CF_HTML offsets do not match its bytes: ' + problems.join('; '));
  const b64 = value => Buffer.from(value, 'utf8').toString('base64');
  const decode = value => `[System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${b64(value)}'))`;
  const ps = `Add-Type -AssemblyName System.Windows.Forms; $d = New-Object System.Windows.Forms.DataObject; ` +
    `$d.SetText(${decode(payload)}, [System.Windows.Forms.TextDataFormat]::Html); ` +
    `$d.SetText(${decode(text)}, [System.Windows.Forms.TextDataFormat]::UnicodeText); ` +
    `[System.Windows.Forms.Clipboard]::SetDataObject($d, $true); 'ok'`;
  return execFileSync('pwsh', ['-NoProfile', '-STA', '-Command', ps], { encoding: 'utf8', windowsHide: true }).trim();
}

// 开跑前给系统剪贴板留底。做不了快照就不往下跑：后面的步骤会覆盖它，届时无从还原。
let clipboardSnapshot;
try { clipboardSnapshot = snapshotClipboard(); }
catch (error) {
  out.errors.push('clipboard snapshot failed; POC did not start: ' + String(error?.message ?? error)); save(); console.error(out.errors[0]); process.exit(1);
}

const child = spawn(EXE, [scratch], { stdio: 'ignore', windowsHide: true, env: { ...process.env,
  WEBVIEW2_USER_DATA_FOLDER: path.join(dir, 'profile-' + crypto.randomUUID()),
  ZIEDIT_GATE_CONFIG_ROOT: path.join(dir, 'config-' + crypto.randomUUID()) } });
let cdp;
try {
  cdp = await connectCDP((await waitTargets(60000)).webSocketDebuggerUrl);
  await waitFor(cdp, `!!document.querySelector('.cm-content')`, 60000);
  await dismissOverlay(cdp);
  out.runtime = await cdp.evaluate('navigator.userAgent');
  await cdp.evaluate(`window.__poc = { keydown: [], paste: [], beforeinput: [], input: [] };
    window.addEventListener('keydown', e => {
      if (!(e.ctrlKey || e.metaKey) || e.key.toLowerCase() !== 'v') return;
      const rec = { shift: e.shiftKey, preventedAtCapture: e.defaultPrevented };
      window.__poc.keydown.push(rec);
      setTimeout(() => { rec.preventedAfterHandlers = e.defaultPrevented; }, 0);
    }, true);
    document.addEventListener('paste', e => {
      const dt = e.clipboardData;
      window.__poc.paste.push({ types: dt ? [...dt.types] : null, html: dt ? dt.getData('text/html') : null,
        text: dt ? dt.getData('text/plain') : null, files: dt ? [...dt.files].map(f => f.type + ':' + f.name) : [],
        prevented: e.defaultPrevented, target: String(e.target.className).slice(0, 60) });
    }, true);
    document.addEventListener('beforeinput', e => window.__poc.beforeinput.push(e.inputType + ':' + (e.data ?? '').slice(0, 40)));
    document.addEventListener('input', () => window.__poc.input.push(1));
  `);
  const rect = await cdp.evaluate(`(() => { const r = document.querySelector('.cm-content').getBoundingClientRect(); return { x: r.left + 60, y: r.top + 10 }; })()`);
  await clickXY(cdp, rect.x, rect.y);
  // 焦点诊断：粘贴的 editing command 只作用于焦点所在的可编辑元素（上一轮 target=body 即未聚焦）
  out.findings.focus = await cdp.evaluate(`(() => {
    const c = document.querySelector('.cm-content');
    const before = document.activeElement?.className ?? null;
    c.focus();
    const afterDom = document.activeElement === c;
    const view = c.cmView?.view ?? c.cmTile?.view ?? null;
    if (!afterDom && view) view.focus();
    return { before, afterDom, afterView: document.activeElement === c, hasView: !!view, hasFocus: document.hasFocus(), visibility: document.visibilityState,
      editors: document.querySelectorAll('.cm-content').length, contentEditable: c.getAttribute('contenteditable'), inert: !!c.closest('[inert]'),
      hiddenAncestor: !!c.closest('[hidden]'), readOnlyFacet: view ? view.state.readOnly : null, editableProp: view ? view.editable : null,
      activeTag: document.activeElement?.tagName, activeClass: document.activeElement?.className ?? '',
      activeTab: document.querySelector('.tab.active')?.title?.split('\\n')[0] ?? null, modeCell: document.querySelector('.st-cell.mode-cell')?.textContent ?? null };
  })()`);

  // ① + ②：富文本剪贴板 → 真实 Ctrl+V（CDP Input 域，带 editing command 'paste'，等同用户按键）
  setRichClipboard('<b>POCBOLD</b> <i>italic</i>', 'POCBOLD italic');
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'v', code: 'KeyV', windowsVirtualKeyCode: 86, modifiers: 2, commands: ['paste'] });
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'v', code: 'KeyV', windowsVirtualKeyCode: 86, modifiers: 2 });
  await sleep(800);
  out.findings.richPaste = await cdp.evaluate(`(() => {
    const text = document.querySelector('.cm-content').textContent;
    return { occurrences: text.split('POCBOLD').length - 1, text, poc: JSON.parse(JSON.stringify(window.__poc)) };
  })()`);

  // 纯文本剪贴板 → Ctrl+Shift+V（壳层「粘贴为纯文本」语义）与 Ctrl+V 的插入次数
  await cdp.evaluate(`window.__poc = { keydown: [], paste: [], beforeinput: [], input: [] }`);
  setRichClipboard('<b>PLAIN</b>', 'PLAINTEXT');
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'v', code: 'KeyV', windowsVirtualKeyCode: 86, modifiers: 10, commands: ['paste'] });
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'v', code: 'KeyV', windowsVirtualKeyCode: 86, modifiers: 10 });
  await sleep(800);
  out.findings.plainPaste = await cdp.evaluate(`(() => {
    const text = document.querySelector('.cm-content').textContent;
    return { occurrences: text.split('PLAINTEXT').length - 1, poc: JSON.parse(JSON.stringify(window.__poc)) };
  })()`);

  // ③ 异步剪贴板 API 的权限结果（页面已聚焦、刚有用户手势）；WebView2 无权限弹窗 UI 时 Promise 可能永不落定
  //    ——页内 3 秒竞速把「挂起」如实记为 TIMEOUT，而不是拖垮整个 CDP 会话。
  out.findings.asyncClipboardApi = await cdp.evaluate(`(async () => {
    const r = {};
    const race = promise => Promise.race([promise.then(v => v, e => 'ERR:' + e.name), new Promise(done => setTimeout(() => done('TIMEOUT(3s)'), 3000))]);
    r.readText = await race(navigator.clipboard.readText());
    r.read = await race(navigator.clipboard.read().then(items => items.map(i => [...i.types])));
    return r;
  })()`);

  // ④ 位图剪贴板 → 原生 paste 事件的 files 是否携带图片（PM 面「粘贴本地图片」的通道；图片 NodeView 用）
  await cdp.evaluate(`window.__poc = { keydown: [], paste: [], beforeinput: [], input: [] }`);
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAYAAADED76LAAAAFElEQVR42mP8z8Dwn4EIwDiqkL4KAcT9GO0U4BxoAAAAAElFTkSuQmCC';
  execFileSync('pwsh', ['-NoProfile', '-STA', '-Command', `Add-Type -AssemblyName System.Windows.Forms; ` +
    `$b = [System.Convert]::FromBase64String('${png}'); $ms = New-Object System.IO.MemoryStream(,$b); $img = [System.Drawing.Image]::FromStream($ms); ` +
    `[System.Windows.Forms.Clipboard]::SetImage($img); 'ok'`], { encoding: 'utf8', windowsHide: true });
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'v', code: 'KeyV', windowsVirtualKeyCode: 86, modifiers: 10, commands: ['paste'] });
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'v', code: 'KeyV', windowsVirtualKeyCode: 86, modifiers: 10 });
  await sleep(800);
  out.findings.imagePaste = await cdp.evaluate(`(() => ({ text: document.querySelector('.cm-content').textContent, poc: JSON.parse(JSON.stringify(window.__poc)) }))()`);

  out.verdict = true;
  save();
  console.log(JSON.stringify(out, null, 2));
} catch (error) {
  out.errors.push(String(error?.stack ?? error));
  save();
  console.error(error);
  process.exitCode = 1;
} finally {
  cdp?.close();
  await killChild(child);
  out.findings.clipboard = restoreClipboard(clipboardSnapshot);
  save();
  console.log(`clipboard: ${out.findings.clipboard.ok ? 'restored' : 'NOT restored'} ${JSON.stringify(out.findings.clipboard)}`);
  process.exitCode = out.verdict && out.findings.clipboard.ok ? 0 : 1;
}
