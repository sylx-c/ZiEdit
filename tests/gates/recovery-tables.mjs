// 恢复门禁的表格场景。只接管系统文件选择框，记录拼装、保存、快照和重启均由隔离应用执行。
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { EXE, RUN_DIR, connectCDP, waitTargets, waitFor, pressKey, sleep, killChild, dismissOverlay } from './gate-lib.mjs';

const cell = 'document.querySelector(\'.csv-cell[data-row="2"][data-col="1"]\')';
const memo = 'document.querySelector(\'.csv-cell[data-row="2"][data-col="2"]\')';
const dirty = "!!document.querySelector('.tab.active .tab-dot')";
const tab = file => `[...document.querySelectorAll('.tab')].find(e => e.querySelector('.tab-name')?.textContent === ${JSON.stringify(path.basename(file))})`;
const sourceDoc = "[...document.querySelectorAll('.cm-content')].find(el => el.offsetParent)?.cmTile?.view.state.doc.toString()";
const returnToTable = "[...document.querySelectorAll('.st-cell.clickable')].find(e => ['Table','表格'].includes(e.textContent.trim()))";
const choose = `(() => {
  if (window.__tableDialog) return;
  const original = window.fetch;
  window.__tableDialog = { target: null, count: 0 };
  window.fetch = function(input, init) {
    const cb = new Headers(init?.headers).get('Tauri-Callback');
    const url = typeof input === 'string' ? input : input?.url;
    if (cb && decodeURIComponent(url ?? '').split('/').pop() === 'plugin:dialog|save') {
      const { target } = window.__tableDialog;
      window.__tableDialog.count++;
      window.__tableDialog.target = null;
      window.__TAURI_INTERNALS__.runCallback(Number(cb), target);
      return Promise.resolve(new Response(JSON.stringify(target), { headers: { 'Content-Type': 'application/json', 'Tauri-Response': 'ok' } }));
    }
    return original.call(this, input, init);
  };
})()`;

export async function verifyTableRecovery(check) {
  const root = fs.mkdtempSync(path.join(RUN_DIR, 'table-recovery-'));
  const profile = path.join(RUN_DIR, 'profiles', path.basename(root));
  const cases = ['csv', 'tsv'].flatMap(ext => [false, true].map(viaSource => {
    const delimiter = ext === 'csv' ? ',' : '\t';
    const name = (viaSource ? 'source' : 'grid') + '.' + ext;
    const utf16 = viaSource && ext === 'tsv';
    const encoding = utf16 ? 'UTF-16LE' : 'UTF-8';
    const lineEndings = utf16 ? 'mixed' : 'crlf';
    const memoBreak = utf16 ? '\n' : '\r\n';
    const before = ['key', 'value', 'memo'].join(delimiter) + '\r\n'
      + ['0001', '1', `"中文${memoBreak}备注 ${name}"`].join(delimiter) + '\r\n';
    const after = before.replace(delimiter + '1' + delimiter, delimiter + '2' + delimiter);
    const bom = viaSource ? '\ufeff' : '';
    const file = path.join(root, name);
    const bytes = content => Buffer.from(bom + content, utf16 ? 'utf16le' : 'utf8');
    fs.writeFileSync(file, bytes(before), { flag: 'wx' });
    return { file, copy: path.join(root, 'copy-' + name), name, delimiter, before, after, viaSource, encoding, lineEndings, bytes };
  }));
  const originals = cases.map(c => c.file);
  let child, cdp;
  const invoke = (cmd, args) => cdp.evaluate(`window.__TAURI_INTERNALS__.invoke(${JSON.stringify(cmd)}, ${JSON.stringify(args)})`);
  async function stop() {
    cdp?.close();
    if (child) await killChild(child);
    cdp = child = undefined;
  }
  async function launch(files) {
    child = spawn(EXE, files, { stdio: 'ignore', windowsHide: true, env: {
      ...process.env, WEBVIEW2_USER_DATA_FOLDER: profile, ZIEDIT_GATE_CONFIG_ROOT: profile + '-config',
    } });
    cdp = await connectCDP((await waitTargets(60000)).webSocketDebuggerUrl);
    for (const file of files) await waitFor(cdp, `!!${tab(file)}`, 30000);
  }
  async function activate(file, expected) {
    await cdp.evaluate(`${tab(file)}.click()`);
    const marker = JSON.stringify('备注 ' + path.basename(file).replace(/^copy-/, ''));
    await waitFor(cdp, `${tab(file)}?.classList.contains('active') && ${cell}?.textContent === '${expected}' && ${memo}?.textContent.includes(${marker})`);
  }
  async function saveAs(target) {
    const count = await cdp.evaluate(`(window.__tableDialog.target = ${JSON.stringify(target)}, window.__tableDialog.count)`);
    await pressKey(cdp, 'S', 'KeyS', 83, 10);
    await waitFor(cdp, `window.__tableDialog.count === ${count + 1}`);
  }
  async function confirmedSnapshot(sample) {
    for (let i = 0; i < 40; i++) {
      const snapshot = await invoke('recovery_read', { key: sample.file });
      if (snapshot?.kind === 'table' && snapshot.content === sample.after
        && snapshot.delimiter === sample.delimiter && snapshot.encoding === sample.encoding
        && snapshot.lineEndings === sample.lineEndings && snapshot.baseVersion?.contentDigest) return true;
      await sleep(250);
    }
    return false;
  }

  try {
    await launch(originals);
    await dismissOverlay(cdp);
    const settings = await invoke('settings_load', {});
    await invoke('settings_save', { settings: { ...settings, autoSaveSec: 2, autoSaveTarget: 'sidecar', readOnlyMode: true } });
    await stop();
    await launch(originals);
    await activate(originals[0], '1');
    const doubleClick = `${cell}.dispatchEvent(new MouseEvent('dblclick', {bubbles:true}))`;
    await cdp.evaluate(doubleClick);
    check('只读锁阻止单元格编辑', await cdp.evaluate("!document.querySelector('.csv-cell-editor')"));
    await invoke('settings_save', { settings: { ...settings, autoSaveSec: 2, autoSaveTarget: 'sidecar', readOnlyMode: false } });
    await stop();
    await launch(originals);
    await cdp.evaluate(choose);
    for (const sample of cases) {
      const { name, file, copy, before, after, viaSource, bytes } = sample;
      await activate(file, '1');
      if (viaSource) {
        await cdp.evaluate("document.querySelector('.csv-bar button').click()");
        await waitFor(cdp, `${sourceDoc}?.includes('0001') && !!${returnToTable}`);
        await cdp.evaluate(`${returnToTable}.click()`);
        await waitFor(cdp, `${cell}?.textContent === '1'`);
      }
      await cdp.evaluate(doubleClick);
      await waitFor(cdp, "!!document.querySelector('.csv-cell-editor')");
      if (file === originals[0]) {
        await cdp.evaluate(`(() => {
          const editor = document.querySelector('.csv-cell-editor');
          editor.dispatchEvent(new CompositionEvent('compositionstart'));
          editor.value = 'ni';
          editor.dispatchEvent(new InputEvent('input', {isComposing:true}));
          editor.blur();
        })()`);
        await sleep(700);
        check('组词中失焦不提交拼音', await cdp.evaluate(`document.querySelector('.csv-cell-editor')?.value === 'ni' && !(${dirty})`));
        await cdp.evaluate(`${tab(file)}.querySelector('.tab-close').click()`);
        check('组词未完成时阻止关闭并保留输入', await cdp.evaluate(`!!${tab(file)} && document.querySelector('.csv-cell-editor')?.value === 'ni' && !(${dirty})`));
        await cdp.evaluate(`(() => {
          const editor = document.querySelector('.csv-cell-editor');
          editor.focus();
          editor.dispatchEvent(new CompositionEvent('compositionend'));
          editor.select();
        })()`);
      }
      await cdp.send('Input.insertText', { text: '2' });
      await pressKey(cdp, 'Enter', 'Enter', 13);
      await waitFor(cdp, `${dirty} && ${cell}?.textContent === '2'`);
      if (viaSource) {
        await cdp.evaluate("document.querySelector('.csv-bar button').click()");
        const normalized = JSON.stringify(after.replaceAll('\r\n', '\n'));
        await waitFor(cdp, `(${sourceDoc}) === ${normalized} && !!${returnToTable}`);
        check(name + ' 源码显示已确认表格记录', await cdp.evaluate(dirty));
        await invoke('recovery_discard', { keys: [file] });
        check(name + ' 停在源码时定时快照保留表格格式', await confirmedSnapshot(sample));
        await saveAs(copy);
        await cdp.evaluate(`${returnToTable}.click()`);
        await waitFor(cdp, `${cell}?.textContent === '2'`);
      }
      if (file === originals[0]) {
        await pressKey(cdp, 'w', 'KeyW', 87, 2);
        await waitFor(cdp, "!!document.querySelector('.ov-mask')");
        await cdp.evaluate("[...document.querySelectorAll('.dlg-btn')].find(e=>/取消|Cancel/.test(e.textContent)).click()");
        check('取消关闭保留表格编辑', await cdp.evaluate(dirty));
        await saveAs(path.join(root, 'missing', name));
        await waitFor(cdp, "!!document.querySelector('.ov-mask')");
        await cdp.evaluate("document.querySelector('.ov-mask .dlg-btn.primary').click()");
        await waitFor(cdp, "!document.querySelector('.ov-mask')");
        check('另存失败后保留原件及编辑', fs.readFileSync(file).equals(bytes(before)) && await cdp.evaluate(dirty));
      }
      if (!viaSource) await saveAs(copy);
      for (let i = 0; !fs.existsSync(copy) && i < 60; i++) await sleep(100);
      check(name + ' 副本保留编码、行尾、引号和前导零', fs.existsSync(copy) && fs.readFileSync(copy).equals(bytes(after)));
      check(name + ' 另存保留原件与脏标', fs.readFileSync(file).equals(bytes(before)) && await cdp.evaluate(dirty));
      check(name + ' 定时快照含已确认值及格式', await confirmedSnapshot(sample));
    }
    const large = await cdp.evaluate(`window.__TAURI_INTERNALS__.invoke('recovery_snapshot', {
      key: ${JSON.stringify(originals[0])}, content: '中'.repeat(4*1024*1024), mtime: 0, len: 0, draft: false,
      meta: {kind:'table', encoding:'UTF-8', delimiter:',', lineEndings:'none'}
    })`);
    check('UTF-8 膨胀超限保留前次快照', large.skipped && (await invoke('recovery_read', { key: originals[0] }))?.content === cases[0].after);
    await stop();
    await launch([...originals, ...cases.map(c => c.copy)]);
    const restore = "[...document.querySelectorAll('.dlg-btn.primary')].find(e=>/恢复所选|Restore/.test(e.textContent))";
    await waitFor(cdp, `!!${restore}`, 30000);
    await cdp.evaluate("[...document.querySelectorAll('.dlg-btn')].find(e=>/预览快照|Preview snapshot/.test(e.textContent)).click()");
    await waitFor(cdp, "!!document.querySelector('.ov-body pre:not([hidden])')?.textContent");
    const preview = await cdp.evaluate("document.querySelector('.ov-body pre:not([hidden])').textContent");
    check('重启可预览已确认的完整记录', cases.some(sample => sample.after === preview));
    await cdp.evaluate(`${restore}.click()`);
    const restored = originals.map(file => `!!${tab(file)}?.querySelector('.tab-dot')`).join(' && ');
    await waitFor(cdp, `!document.querySelector('.ov-mask') && ${restored}`, 30000);
    for (const { name, file, copy, before, bytes } of cases) {
      await activate(copy, '2');
      check(name + ' 重开副本为 2', !await cdp.evaluate(dirty));
      await activate(file, '2');
      check(name + ' 从快照恢复为 2，磁盘原件仍为 1', await cdp.evaluate(dirty) && fs.readFileSync(file).equals(bytes(before)));
    }
    for (const { name, file, after, bytes } of cases) {
      await activate(file, '2');
      await pressKey(cdp, 's', 'KeyS', 83, 2);
      await waitFor(cdp, `!(${dirty})`);
      check(name + ' 显式保存恢复结果并保留原件格式', fs.readFileSync(file).equals(bytes(after)));
    }
    await invoke('recovery_discard', { keys: originals });
    await stop();
    await launch(originals);
    for (const { name, file } of cases) {
      await activate(file, '2');
      check(name + ' 重新打开原件读到落盘结果', !await cdp.evaluate(dirty));
    }
  } catch (error) {
    const state = await cdp?.evaluate(`({
      active: document.querySelector('.tab.active')?.innerText,
      dialog: document.querySelector('.ov-mask')?.innerText?.slice(0, 350),
      table: document.querySelector('.csv-bar')?.innerText,
      cell: ${cell}?.innerText, count: window.__tableDialog?.count,
      status: document.querySelector('#statusbar')?.innerText
    })`).catch(String);
    throw new Error(`${error.stack ?? error} ${JSON.stringify(state)}`, { cause: error });
  } finally {
    await stop();
  }
}
