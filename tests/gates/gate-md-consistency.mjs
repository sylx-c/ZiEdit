// gate-md-consistency.mjs — 统一 PM 内核的渲染预览 / 即时渲染一致性真机门。
// 两种形态必须复用同一个 MarkdownSurface、MarkdownKernel、EditorView、PM 文档与 NodeView DOM；只切换 editable。
// 本门在 LF / CRLF 两份语料、亮 / 暗两套主题下：逐元素比较计算样式与几何，并对同一滚动区域做原生截图像素对照
// （只容忍圆角抗锯齿级别的残差，数值见 gate-criteria.mjs）；不再保留旧「两套实现差异白名单」。
// 同时核对源码往返与仅切换形态不写盘。
// 用法: node tests/gates/gate-md-consistency.mjs [out.json]（仅 Windows）
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { RUN_DIR, EXE, waitTargets, connectCDP, reloadApp, waitMounted, killChild, sleep, waitFor, dismissOverlay, switchMdMode } from './gate-lib.mjs';
import { PIXEL_TOLERANCE, pixelToleranceProblems, decodePng, diffRgba } from './gate-criteria.mjs';

const source = `# Heading One
## Heading Two
### Heading Three
#### Heading Four
##### Heading Five
###### Heading Six

Paragraph sample with **bold text**, *italic text*, ~~struck text~~, \`inline code\`, [a link](https://example.com), ==marked text== and the end.

> Quote sample line

- List item one
- List item two
  - Nested item

1. Ordered one

- [ ] Task open

\`\`\`js
const codeSample = 1;
\`\`\`

| Head A | Head B |
| --- | --- |
| cell one | cell two |
| cell three | cell four |

---

Footnote ref[^1] here.

[^1]: Footnote text.

Final paragraph.
`;
const corpusDir = path.join(RUN_DIR, 'corpus');
fs.mkdirSync(corpusDir, { recursive: true });
const fixtures = [
  { label: 'lf', file: path.join(corpusDir, 'md-consistency.md'), text: source },
  { label: 'crlf', file: path.join(corpusDir, 'md-consistency-crlf.md'), text: source.replace(/\n/g, '\r\n') },
];
for (const item of fixtures) fs.writeFileSync(item.file, item.text);
const outFile = path.resolve(process.argv[2] ?? path.join(RUN_DIR, 'results', 'gate-md-consistency.json'));
const artifactDir = path.join(path.dirname(outFile), 'md-consistency');
fs.mkdirSync(artifactDir, { recursive: true });
const out = { exe: EXE, fixtures: fixtures.map(item => item.file), started: new Date().toISOString(), rounds: [] };
const save = () => fs.writeFileSync(outFile, JSON.stringify(out, null, 2));
const sha = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const TONES = { paper: 'light', graphite: 'dark' };
const PROPS = ['fontSize', 'fontWeight', 'fontStyle', 'lineHeight', 'color', 'backgroundColor', 'textDecorationLine', 'fontFamily'];
const ELEMENTS = [
  ['h1', 'h1'], ['h2', 'h2'], ['h3', 'h3'], ['h4', 'h4'], ['h5', 'h5'], ['h6', 'h6'],
  ['paragraph', 'p', 'Paragraph sample'], ['strong', 'p strong'], ['em', 'p em'], ['strike', 'p del'],
  ['inlineCode', 'p code'], ['link', 'p a'], ['mark', 'p mark'], ['quote', 'blockquote'],
  ['list', 'ul li', 'List item one'], ['nested', 'li li'], ['ordered', 'ol li'],
  // PM 的任务项是 li[data-task]，复选框为 CSS 伪元素（没有 <input>；旧 IR 才渲染 input）。
  // 注意：条目之间的逗号不能写在行尾注释里——那等于把逗号注释掉，下一条目会被当成成员访问，数组里混进 undefined。
  ['task', 'li[data-task]', 'Task'],
  ['code', '.md-code-node .md-code-static'], ['table', 'table'], ['th', 'th'], ['td', 'td'], ['hr', 'hr'],
];

const COLLECT = `(() => {
  const surface = window.__zieditTest?.getMarkdownSurface?.();
  const view = surface?.kernel?.view;
  if (!surface || !view || !document.querySelector('.md-pm-surface .md-prose')) return null;
  const root = view.dom;
  const elements = ${JSON.stringify(ELEMENTS)}.map(([name, selector, text]) => {
    const el = [...root.querySelectorAll(selector)].find(candidate => !text || candidate.textContent.includes(text));
    if (!el) return [name, null];
    const style = getComputedStyle(el), rect = el.getBoundingClientRect();
    return [name, {
      ...Object.fromEntries(${JSON.stringify(PROPS)}.map(prop => [prop, style[prop]])),
      x: Math.round(rect.x * 100) / 100, y: Math.round(rect.y * 100) / 100,
      width: Math.round(rect.width * 100) / 100, height: Math.round(rect.height * 100) / 100,
    }];
  });
  return {
    mode: surface.kernel.mode, revision: surface.kernel.revision, editable: view.editable,
    elements: Object.fromEntries(elements),
    headings: [...root.querySelectorAll('h1,h2,h3,h4,h5,h6')].map(el => [el.tagName, el.textContent]),
    code: [...root.querySelectorAll('.md-code-node .md-code-static')].map(el => el.textContent),
    cells: [...root.querySelectorAll('table th,table td')].map(el => el.textContent.trim()),
    text: root.textContent,
    rawTable: root.textContent.includes('| Head A |'),
  };
})()`;

function compareSnapshots(preview, instant) {
  const differences = [];
  for (const [name] of ELEMENTS) {
    const a = preview.elements[name], b = instant.elements[name];
    if (!a || !b) { differences.push({ name, missing: !a ? 'preview' : 'instant' }); continue; }
    for (const key of [...PROPS, 'x', 'y', 'width', 'height']) {
      const x = a[key], y = b[key];
      const same = typeof x === 'number' && typeof y === 'number' ? Math.abs(x - y) <= 0.5 : x === y;
      if (!same) differences.push({ name, property: key, preview: x, instant: y });
    }
  }
  for (const key of ['headings', 'code', 'cells', 'text', 'rawTable']) {
    if (JSON.stringify(preview[key]) !== JSON.stringify(instant[key])) differences.push({ semantic: key, preview: preview[key], instant: instant[key] });
  }
  return differences;
}

async function settle(cdp) {
  await cdp.evaluate(`(() => { document.activeElement?.blur?.(); const scroller = document.querySelector('.md-pm-scroll'); if (scroller) scroller.scrollTop = 0; return document.fonts.ready; })()`);
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 0, y: 0 });
  await cdp.evaluate('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
  await sleep(500);
}

async function capture(cdp, file) {
  const clip = await cdp.evaluate(`(() => { const r = document.querySelector('.md-pm-scroll').getBoundingClientRect(); return { x:r.left, y:r.top, width:r.width, height:r.height, scale:1 }; })()`);
  const result = await cdp.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false, fromSurface: true, clip });
  const bytes = Buffer.from(result.data, 'base64');
  fs.writeFileSync(file, bytes);
  return { file, bytes, sha256: sha(bytes), clip };
}

async function runFixture(item) {
  const child = spawn(EXE, [item.file], { detached: true, stdio: 'ignore',
    env: { ...process.env, WEBVIEW2_USER_DATA_FOLDER: path.join(RUN_DIR, 'profiles', 'md-consistency-' + item.label),ZIEDIT_GATE_CONFIG_ROOT:(path.join(RUN_DIR, 'profiles', 'md-consistency-' + item.label)) + '-config' } });
  child.unref();
  let cdp;
  try {
    cdp = await connectCDP((await waitTargets(30000)).webSocketDebuggerUrl);
    await cdp.send('Page.enable'); await cdp.send('Runtime.enable');
    await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: 'window.__zieditTest ??= {};' });
    await reloadApp(cdp);
    await waitMounted(cdp); await sleep(2000);
    await waitFor(cdp, `!!window.__zieditTest?.getMarkdownSurface`, 30000);
    if (!(await dismissOverlay(cdp))) throw new Error('welcome/overlay modal not dismissible (fail-closed)');
    const bytesBefore = fs.readFileSync(item.file);
    for (const [theme, tone] of Object.entries(TONES)) {
      const round = { fixture: item.label, theme, pass: false, failReasons: [] };
      out.rounds.push(round); save();
      try {
        await cdp.evaluate(`(() => { const r = document.documentElement; r.className = r.className.replace(/\\bth-\\S+/g, '').trim(); r.classList.add('th-${theme}'); r.dataset.tone = '${tone}'; })()`);
        await switchMdMode(cdp, '渲染预览');
        await settle(cdp);
        const preview = await cdp.evaluate(COLLECT);
        if (!preview || preview.mode !== 'md' || preview.editable !== false) throw new Error('rendered preview did not mount read-only PM surface');
        await cdp.evaluate(`(() => { const surface = window.__zieditTest.getMarkdownSurface(); window.__mdConsistency = {
          surface, kernel:surface.kernel, view:surface.kernel.view, doc:surface.kernel.state.doc,
          dom:surface.kernel.view.dom, host:surface.kernel.view.dom.parentElement, body:surface.kernel.view.dom.firstChild,
          code:document.querySelector('.md-code-node'), table:document.querySelector('.md-prose table'),
        }; return true; })()`);
        const previewCapture = await capture(cdp, path.join(artifactDir, `${item.label}-${theme}-preview.png`));
        await switchMdMode(cdp, '即时渲染');
        await settle(cdp);
        const instant = await cdp.evaluate(COLLECT);
        if (!instant || instant.mode !== 'wysiwyg' || instant.editable !== true) throw new Error('instant rendering did not mount editable PM surface');
        const identity = await cdp.evaluate(`(() => { const before = window.__mdConsistency, surface = window.__zieditTest?.getMarkdownSurface?.(); return {
          surface: surface === before.surface, kernel: surface?.kernel === before.kernel, view: surface?.kernel?.view === before.view,
          doc: surface?.kernel?.state.doc === before.doc, dom: surface?.kernel?.view?.dom === before.dom,
          host: surface?.kernel?.view?.dom?.parentElement === before.host, body: surface?.kernel?.view?.dom?.firstChild === before.body,
          code: document.querySelector('.md-code-node') === before.code, table: document.querySelector('.md-prose table') === before.table,
          revision: surface?.kernel?.revision === ${preview.revision},
        }; })()`);
        for (const [key, value] of Object.entries(identity)) if (!value) round.failReasons.push(`identity:${key}`);
        round.differences = compareSnapshots(preview, instant);
        if (round.differences.length) round.failReasons.push(`style-or-semantic:${round.differences.length}`);
        // 像素对照给一个明确的小容差（数值与依据见 gate-criteria.mjs 的 PIXEL_TOLERANCE）：两种形态的可编辑状态不同，
        // 圆角处的抗锯齿会有个位数像素、个位数灰阶的残差；逐字节相等会把肉眼不可见的残差判成回归。实测残差一并记进结果。
        const instantCapture = await capture(cdp, path.join(artifactDir, `${item.label}-${theme}-instant.png`));
        const identical = previewCapture.bytes.equals(instantCapture.bytes);
        const diff = identical ? { changed: 0, maxChannelDelta: 0, bbox: null } : diffRgba(decodePng(previewCapture.bytes), decodePng(instantCapture.bytes));
        round.pixels = { preview: previewCapture.sha256, instant: instantCapture.sha256, identical, changed: diff.changed,
          maxChannelDelta: diff.maxChannelDelta, bbox: diff.bbox, tolerance: PIXEL_TOLERANCE };
        for (const problem of pixelToleranceProblems(diff)) round.failReasons.push(`pixel-tolerance-exceeded: ${problem}`);
        round.identity = identity;
      } catch (error) {
        round.failReasons.push(String(error?.stack ?? error));
      }
      round.pass = round.failReasons.length === 0;
      save();
      console.log(`${round.pass ? 'PASS' : 'FAIL'} consistency/${item.label}/${theme}${round.pass ? '' : ' ' + round.failReasons.join('; ')}`);
    }
    // 源码往返以最新内存文本为准；仅切换形态绝不改写磁盘字节。
    await switchMdMode(cdp, '源码视图');
    const buffer = await cdp.evaluate(`(() => { const el = [...document.querySelectorAll('.view-host:not([hidden]) .cm-content')].find(e => e.offsetParent !== null); return el?.cmTile?.view?.state?.doc?.toString() ?? null; })()`);
    const expected = item.text.replace(/\r\n?/g, '\n');
    const sourceRound = { fixture: item.label, theme: 'source-roundtrip', pass: buffer === expected && bytesBefore.equals(fs.readFileSync(item.file)), failReasons: [] };
    if (buffer !== expected) sourceRound.failReasons.push('source-buffer-mismatch');
    if (!bytesBefore.equals(fs.readFileSync(item.file))) sourceRound.failReasons.push('view-tour-rewrote-disk');
    out.rounds.push(sourceRound); save();
  } catch (error) {
    out.rounds.push({ fixture: item.label, theme: 'fatal', pass: false, failReasons: [String(error?.stack ?? error)] }); save();
  } finally {
    try { cdp?.close(); } catch {}
    await killChild(child);
  }
}

(async () => {
  for (const item of fixtures) await runFixture(item);
  out.finished = new Date().toISOString();
  out.verdict = out.rounds.length === fixtures.length * (Object.keys(TONES).length + 1) && out.rounds.every(round => round.pass);
  save();
  console.log(`verdict: ${out.verdict ? 'PASS' : 'FAIL'} → ${outFile}`);
  process.exit(out.verdict ? 0 : 1);
})();
