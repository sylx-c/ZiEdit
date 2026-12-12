// gate-audit-md-corpus.mjs — Markdown 原创语料三形态对照原生门（US2：FR-008 / FR-011 / FR-012 / SC-002 的「逐样本对照」部分）。
// 对本地审计语料里的每份样本：源码形态文本与磁盘一致；渲染预览严格只读、结构计数与「从源文独立推算」的预期相符、
// 没有管道符裸露、任务项不丢、表格不退化；视口外的公式与图表滚动经过才渲染，渲染结果的编号、引用与宏按全文解析；
// 危险属性与地址不进 DOM，外链点击交系统浏览器入口；即时渲染的结构计数与渲染预览相同；三形态往返后源码不变。
// 预期由本文件 expectFrom() 从样本源文推算（围栏之外逐行判定），不取自产品实现。
// 用法: node tests/gates/gate-audit-md-corpus.mjs <out.json> <corpus 目录> [only]
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { EXE, RUN_DIR, acquireGateLock, waitTargets, connectCDP, setNativeWindowSize, killChild, sleep, waitFor, dismissOverlay,
  switchMdMode, pressKey, clickXY, reloadApp, waitMounted } from '../gate-lib.mjs';

const SELF = process.argv.includes('--selfcheck');
const outFile = SELF ? '' : path.resolve(process.argv[2] ?? path.join(RUN_DIR, 'results', 'md-corpus.json'));
const corpusDir = path.resolve(process.argv[3] ?? '');
const ONLY = process.argv[4];
if (!corpusDir || !fs.existsSync(corpusDir)) throw new Error('用法: gate-audit-md-corpus.mjs <out.json> <corpus 目录> [only]');
const shotsDir = SELF ? '' : outFile + '.shots';
const scratchRoot = SELF ? '' : path.join(path.dirname(outFile), 'corpus-scratch');
if (!SELF) {
  fs.mkdirSync(shotsDir, { recursive: true });
  fs.rmSync(scratchRoot, { recursive: true, force: true });
  fs.mkdirSync(scratchRoot, { recursive: true });
  for (const name of fs.readdirSync(corpusDir)) {
    const source = path.join(corpusDir, name);
    if (fs.statSync(source).isDirectory()) fs.cpSync(source, path.join(scratchRoot, name), { recursive: true });
    else if (/^(mixed-\d\d|boundary-[\w-]+)\.md$/.test(name)) fs.copyFileSync(source, path.join(scratchRoot, name));
  }
}
const isMixed = name => /^mixed-\d\d\.md$/.test(name);
const nn = name => name.slice(6, 8);

/** 从样本源文独立推算结构计数：围栏代码之外逐行判定；只认语料模板用到的写法。 */
export function expectFrom(text) {
  const counts = { heading: 0, list_item: 0, task_item: 0, table: 0, code_block: 0, math_block: 0, mermaid_block: 0, image: 0, footnote_def: 0, horizontal_rule: 0, raw_block: 0, raw_inline: 0 };
  const lines = text.split('\n');
  let fence = null, inTable = false, previousBlank = true, mathOpen = false;
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index];
    const mark = /^\s{0,3}(`{3,}|~{3,})/.exec(line);
    if (fence) { if (mark && mark[1][0] === fence[0] && mark[1].length >= fence.length) fence = null; continue; }
    if (mark) { fence = mark[1]; if (/^[`~]{3,}\s*mermaid\b/.test(line.trim())) counts.mermaid_block++; else counts.code_block++; previousBlank = false; continue; }
    const trimmed = line.trim();
    if (!trimmed) { previousBlank = true; inTable = false; continue; }
    if (trimmed === '$$') { mathOpen = !mathOpen; if (!mathOpen) counts.math_block++; previousBlank = false; continue; }
    if (mathOpen) continue;
    const next = lines[index + 1] ?? '';
    if (next.replace(/\s+/g, '').match(/^\|?(:?-+:?\|)+\|?$/) && trimmed.includes('|')) { counts.table++; inTable = true; previousBlank = false; continue; }
    if (inTable && /^\s*\|/.test(line)) { previousBlank = false; continue; }
    if (/^\s{0,3}(=+|-+)\s*$/.test(trimmed) && !previousBlank) { counts.heading++; previousBlank = true; continue; }
    if (/^\s{0,3}#{1,6}\s+\S/.test(line)) counts.heading++;
    else if (/^\s*[-*+]\s+\[[ xX]\]/.test(line)) counts.task_item++;
    else if (/^\s*[-*+]\s+\S/.test(line) || /^\s*\d+[.)]\s+\S/.test(line)) counts.list_item++;
    else if (/^\s{0,3}\[\^[^\]]+\]:/.test(line)) counts.footnote_def++;
    else if (/^\s{0,3}([-*_])(\s*\1){2,}\s*$/.test(line) && previousBlank) counts.horizontal_rule++;
    else if (/^\s{0,3}<div\b/.test(line)) counts.raw_block++;
    else if (previousBlank && /^(?: {4}|\t)/.test(line)) { counts.code_block++; while (/^(?: {4}|\t)/.test(lines[index + 1] ?? '') || /^\s*$/.test(lines[index + 1] ?? '') && /^(?: {4}|\t)/.test(lines[index + 2] ?? '')) index++; }
    if (/<span\b/.test(line)) counts.raw_inline++;
    counts.image += (line.match(/!\[[^\]]*\]\([^)]*\)/g) ?? []).length;
    previousBlank = false;
  }
  return { counts, checked: (text.match(/^\s*[-*+]\s+\[[xX]\]/gm) ?? []).length };
}

const PROBE = `window.__corpus = {
  form() {
    const kernel = window.__zieditTest?.getMarkdownSurface?.()?.kernel;
    const shown = el => { if (!el) return false; const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
    if (kernel?.view?.dom?.closest('.md-pm-surface') && shown(kernel.view.dom)) return kernel.mode === 'wysiwyg' ? 'wysiwyg' : 'md';
    return [...document.querySelectorAll('.cm-content')].some(shown) ? 'source' : null;
  },
  /** PM 文档的节点计数与可编辑态 */
  counts() {
    const kernel = window.__zieditTest?.getMarkdownSurface?.()?.kernel;
    if (!kernel?.view) return null;
    const counts = {};
    kernel.state.doc.descendants(node => { counts[node.type.name] = (counts[node.type.name] ?? 0) + 1; return true; });
    return { mode: kernel.mode, editable: kernel.editable, counts, markdown: kernel.getMarkdown() };
  },
  /** 渲染面的页面事实：只读属性、表格 / 任务项 / 图片、危险属性与地址、表格外管道符、文末文本、渲染块状态 */
  dom() {
    const prose = document.querySelector('.md-pm-surface .md-prose');
    if (!prose) return null;
    const bad = [...prose.querySelectorAll('*')].flatMap(el => [...el.attributes]
      .filter(attr => /^on/i.test(attr.name) || ((attr.name === 'href' || attr.name === 'src') && /^\\s*(javascript|vbscript|data):/i.test(attr.value)))
      .map(attr => el.tagName + '[' + attr.name + ']'));
    const pipes = [];
    const walker = document.createTreeWalker(prose, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const text = node.textContent;
      if ((/^\\s*\\|.*\\|\\s*$/.test(text) || / \\| /.test(text)) && !node.parentElement.closest('table, pre, code, .md-raw, .md-render-node')) pipes.push(text.trim().slice(0, 40));
    }
    // 公式成图里的字形是路径：按 data-c（码点的十六进制）还原成文字，才能核对编号与交叉引用是否展开
    const renders = [...prose.querySelectorAll('.md-render-node')].map(node => ({ kind: node.dataset.renderKind, state: node.querySelector('.md-render-preview')?.dataset.renderState,
      text: node.dataset.renderKind === 'math' ? [...(node.querySelector('.md-render-preview') ?? node).querySelectorAll('[data-c]')].map(el => String.fromCodePoint(parseInt(el.dataset.c, 16) || 32)).join('') : '' }));
    return { contentEditable: prose.getAttribute('contenteditable'), tables: prose.querySelectorAll('table').length,
      tasks: prose.querySelectorAll('li[data-task]').length, checked: prose.querySelectorAll('li[data-task="checked"]').length,
      images: [...prose.querySelectorAll('img:not(.ProseMirror-separator)')].map(img => img.naturalWidth), bad: bad.slice(0, 5), pipes: pipes.slice(0, 5),
      renders, text: prose.textContent };
  },
  /** 源码形态：编辑面的文档全文 */
  source() { const instance = window.__zieditTest?.activity?.current?.instance;
    if (instance && typeof instance.getContent === 'function') return instance.getContent();
    const content = document.querySelector('.cm-content'); return content?.cmView?.view ? content.cmView.view.state.doc.toString() : null; },
  /** 渲染块明细：源码、显示方式、状态、错误文案 */
  renderDetail() {
    const box = document.querySelector('.md-pm-scroll')?.getBoundingClientRect() ?? null;
    return [...document.querySelectorAll('.md-render-node')].map(node => { const preview = node.querySelector('.md-render-preview');
      const glyphs = node.dataset.renderKind === 'math' ? [...(preview ?? node).querySelectorAll('[data-c]')].map(el => String.fromCodePoint(parseInt(el.dataset.c, 16) || 32)).join('') : '';
      const rect = node.getBoundingClientRect();
      return { kind: node.dataset.renderKind, display: node.dataset.renderDisplay, state: preview?.dataset.renderState, source: (node.querySelector('code')?.textContent ?? '').replace(/\\s+/g, ' ').slice(0, 160), glyphs,
        // 初次读取时这一块是否已在滚动视口内：短样本的全部渲染块都在首屏，没有「视口外」可延迟
        inView: !!box && rect.bottom > box.top && rect.top < box.bottom,
        error: node.querySelector('.md-render-error')?.textContent ?? '', text: (preview?.textContent ?? '').replace(/\\s+/g, ' ').slice(0, 160) }; });
  },
  /** 渲染面里每个图片的加载情况与可见性 */
  imageDetail() {
    return [...document.querySelectorAll('.md-pm-surface .md-prose img:not(.ProseMirror-separator)')].map(img => { const r = img.getBoundingClientRect();
      return { cls: img.className, src: (img.getAttribute('src') ?? '').slice(0, 140), alt: (img.alt ?? '').slice(0, 16), width: img.naturalWidth, complete: img.complete, loading: img.loading,
        rect: [Math.round(r.width), Math.round(r.height)], parent: img.parentElement?.className ?? '', placeholder: !!img.closest('.md-window-ph') }; });
  },
};`;

const STABLE = `new Promise(resolve => { const t0 = performance.now(); let last = null, since = t0;
  const tick = () => { const sc = document.querySelector('.md-pm-scroll'); const height = sc ? sc.scrollHeight : 0;
    const busy = document.querySelector('.md-render-preview[data-render-state="loading"]');
    if (height === last && !busy && performance.now() - since >= 350) return resolve(1);
    if (height !== last) { last = height; since = performance.now(); }
    if (performance.now() - t0 > 20000) return resolve(0);
    requestAnimationFrame(tick); };
  requestAnimationFrame(tick); })`;

/** 混合样本的公式判定：渲染块顺序为宏块、式①–④、图表。式①带标签、不带 \tag（自动编号）；式②引用后文才出现的式④（前向引用）；
 *  式③引用式①并带自定义编号；式④在文档后半部分。引用与编号都须展开成括号编号，任何公式里都不许出现问号。 */
function mathProblems(name, renders) {
  const problems = [], tag = `S-${nn(name)}`;
  const [, first, forward, reference, ending] = renders;
  if (!(first?.kind === 'math' && first.state === 'ready' && /\(\d+\)/.test(first.text))) problems.push('带标签的行间公式没有自动编号');
  if (!(forward?.kind === 'math' && forward.state === 'ready' && forward.text.includes(`(${tag}.4)`))) problems.push('前向引用没有展开成被引公式的编号');
  if (!(reference?.kind === 'math' && reference.state === 'ready' && /\(\d+\)/.test(reference.text) && reference.text.includes(`(${tag}.3)`))) problems.push('交叉引用没有展开为括号编号，或自定义编号没有渲染');
  if (!(ending?.kind === 'math' && ending.text.includes(`${tag}.4`))) problems.push(`文末公式没有渲染出编号 ${tag}.4`);
  if ((renders ?? []).some(item => item.kind === 'math' && /\?\?\?/.test(item.text))) problems.push('交叉引用没有解析（显示问号）');
  return problems;
}
/** 把一份样本的页面事实折算成判定（纯函数；自检用合成事实证明每条都能失败） */
function judge(sample) {
  const problems = [];
  const { name, disk, source, preview, previewDom, renders, firstPass, lazyBefore, wysiwyg, wysiwygDom, typed, roundTrip, link, expected } = sample;
  const same = (markdown, label) => { if (isMixed(name) ? markdown !== disk : markdown.replace(/\s+/g, ' ') !== disk.replace(/\s+/g, ' ')) problems.push(`${label}写出的 Markdown 与磁盘不一致`); };
  if (source === null || source !== disk) problems.push('源码形态文本与磁盘不一致');
  if (!preview || preview.mode !== 'md') problems.push('没有读到渲染预览内核');
  else {
    if (preview.editable !== false) problems.push('渲染预览可编辑');
    same(preview.markdown, '渲染预览');
    if (typed !== true) problems.push('渲染预览里键入改变了文档');
    for (const [type, want] of Object.entries(expected.counts)) if ((preview.counts[type] ?? 0) !== want) problems.push(`${type} 计数 ${preview.counts[type] ?? 0}，源文推算为 ${want}`);
  }
  if (!previewDom) problems.push('没有读到渲染预览 DOM');
  else {
    if (previewDom.contentEditable === 'true' || previewDom.contentEditable === '') problems.push('渲染预览 contenteditable 为真');
    if (previewDom.bad.length) problems.push(`页面出现危险属性或地址：${previewDom.bad[0]}`);
    if (previewDom.images.some(width => width === 0)) problems.push('有图片没有加载出来');
    if (previewDom.tables !== expected.counts.table) problems.push(`页面表格 ${previewDom.tables} 张，源文推算为 ${expected.counts.table}`);
    if (previewDom.tasks !== expected.counts.task_item || previewDom.checked !== expected.checked) problems.push(`页面任务项 ${previewDom.tasks}（已完成 ${previewDom.checked}），源文推算为 ${expected.counts.task_item}（${expected.checked}）`);
    if (previewDom.pipes.length) problems.push(`表格外出现管道符行：${previewDom.pipes[0]}`);
    if (isMixed(name) && !previewDom.text.includes(`卷末校验 S-${nn(name)}-EOF`)) problems.push('文末锚句不在页面文本里');
  }
  if (!renders || !renders.length) { if (expected.counts.math_block + expected.counts.mermaid_block) problems.push('没有读到渲染块'); }
  else {
    // 延迟渲染只对初次读取时在视口外的渲染块有要求（全部在首屏的短样本不适用；旧记录没有视口标记的按适用算）
    const lazyOutside = (firstPass ?? renders).filter(item => item.inView !== true).length;
    if (lazyOutside > 0 && !(lazyBefore < renders.length)) problems.push('视口外的公式或图表在滚动前就已渲染（没有延迟渲染）');
    const failed = renders.filter(item => item.state === 'error');
    if (failed.length) problems.push(`渲染失败 ${failed.length} 块（${failed[0].kind}）`);
    if (renders.length !== expected.counts.math_block + expected.counts.mermaid_block) problems.push(`渲染块 ${renders.length} 个，源文推算为 ${expected.counts.math_block + expected.counts.mermaid_block}`);
    if (isMixed(name)) problems.push(...mathProblems(name, renders));
    if (!renders.some(item => item.kind === 'mermaid' && item.state === 'ready') && expected.counts.mermaid_block) problems.push('Mermaid 图没有渲染');
  }
  if (!wysiwyg || wysiwyg.mode !== 'wysiwyg') problems.push('没有读到即时渲染内核');
  else {
    if (wysiwyg.editable !== true) problems.push('即时渲染不可编辑');
    if (!preview || JSON.stringify(wysiwyg.counts) !== JSON.stringify(preview.counts)) problems.push('即时渲染与渲染预览的结构计数不一致');
    same(wysiwyg.markdown, '即时渲染');
  }
  if (wysiwygDom && (wysiwygDom.bad.length || wysiwygDom.pipes.length)) problems.push('即时渲染页面出现危险属性或表格外管道符');
  if (roundTrip !== disk) problems.push('三形态往返后源码文本变了');
  if (isMixed(name)) {
    if (!link || link.url !== `https://example.org/archives/${Number(nn(name))}`) problems.push('外链点击没有交到系统浏览器入口');
    if (link && link.moved) problems.push('点击外链后应用内发生了导航');
  }
  return problems;
}
function selfCheck() {
  const name = 'mixed-07.md', disk = 'x 卷末校验 S-07-EOF';
  const counts = { heading: 9, table: 2, task_item: 5, code_block: 4, math_block: 5, mermaid_block: 1, image: 2, footnote_def: 2, horizontal_rule: 1, raw_block: 1, raw_inline: 1, list_item: 10 };
  const good = { name, disk, source: disk, typed: true, roundTrip: disk, expected: { counts, checked: 3 },
    preview: { mode: 'md', editable: false, counts, markdown: disk },
    previewDom: { contentEditable: 'false', tables: 2, tasks: 5, checked: 3, images: [96, 96], bad: [], pipes: [], text: '卷末校验 S-07-EOF', renders: [] }, lazyBefore: 1,
    renders: [{ kind: 'math', state: 'ready', text: '' }, { kind: 'math', state: 'ready', text: 'n2=24(1)' }, { kind: 'math', state: 'ready', text: 'E=mc(1)(S-07.4)' }, { kind: 'math', state: 'ready', text: 'R=q(1)(S-07.3)' }, { kind: 'math', state: 'ready', text: '(S-07.4)' }, { kind: 'mermaid', state: 'ready', text: '' }],
    wysiwyg: { mode: 'wysiwyg', editable: true, counts, markdown: disk }, wysiwygDom: { bad: [], pipes: [] },
    link: { url: 'https://example.org/archives/7', moved: false } };
  const clone = () => JSON.parse(JSON.stringify(good));
  const cases = {
    合格样本被接受: clone(),
    管道符裸露被判出: (() => { const s = clone(); s.previewDom.pipes = ['| a | b |']; return s; })(),
    任务项丢失被判出: (() => { const s = clone(); s.previewDom.tasks = 0; return s; })(),
    表格退化被判出: (() => { const s = clone(); s.previewDom.tables = 0; return s; })(),
    预览可写被判出: (() => { const s = clone(); s.preview.editable = true; return s; })(),
    键入改变文档被判出: (() => { const s = clone(); s.typed = false; return s; })(),
    危险属性被判出: (() => { const s = clone(); s.previewDom.bad = ['A[href]']; return s; })(),
    引用未展开被判出: (() => { const s = clone(); s.renders[3].text = 'R=q(???)'; return s; })(),
    自定义编号缺失被判出: (() => { const s = clone(); s.renders[3].text = 'R=q(1)'; return s; })(),
    前向引用未展开被判出: (() => { const s = clone(); s.renders[2].text = 'E=mc(???)'; return s; })(),
    自动编号缺失被判出: (() => { const s = clone(); s.renders[1].text = 'n2=24'; return s; })(),
    文末编号缺失被判出: (() => { const s = clone(); s.renders[4].text = ''; return s; })(),
    两形态结构不一致被判出: (() => { const s = clone(); s.wysiwyg.counts.table = 1; return s; })(),
    往返后源码变了被判出: (() => { const s = clone(); s.roundTrip = disk + ' '; return s; })(),
    外链没有交出被判出: (() => { const s = clone(); s.link = null; return s; })(),
    没有延迟渲染被判出: (() => { const s = clone(); s.lazyBefore = 6; return s; })(),
    脚注定义丢失被判出: (() => { const s = clone(); s.preview.counts.footnote_def = 0; return s; })(),
  };
  const bad = Object.entries(cases).filter(([label, sample]) => (label === '合格样本被接受') !== (judge(sample).length === 0));
  // 源文推算的自检：模板各写法各给一例，计数必须与手写预期一致
  const sample = ['标题', '===', '', '## 二', '', '- 甲', '  - 乙', '1. 丙', '- [x] 丁', '- [ ] 戊', '', '| a | b |', '| --- | --- |', '| 1 | 2 |', '', '```ts', 'const a = 1;', '```', '', '    缩进代码', '', '$$', 'x=1', '$$', '', '```mermaid', 'pie', '```', '', '![图](a.png)', '[^1]: 注', '', '---', '<div onclick="x()">', '<span onclick="y()">词</span>'].join('\n');
  const derived = expectFrom(sample);
  const hand = { heading: 2, list_item: 3, task_item: 2, table: 1, code_block: 2, math_block: 1, mermaid_block: 1, image: 1, footnote_def: 1, horizontal_rule: 1, raw_block: 1, raw_inline: 1 };
  if (JSON.stringify(derived.counts) !== JSON.stringify(hand)) bad.push(`源文推算自检不符：${JSON.stringify(derived.counts)}`);
  return bad.map(([label, sample]) => `${label}: ${judge(sample).join('; ')}`);
}

// 只跑量具自检（不开原生窗口）：node gate-audit-md-corpus.mjs --selfcheck <corpus 目录>
if (process.argv.includes('--selfcheck')) { const bad = selfCheck(); console.log(bad.length ? '自检失败：' + bad.join(' | ') : '自检通过'); process.exit(bad.length ? 1 : 0); }
const out = { verdict: false, exe: EXE, exeSha256: crypto.createHash('sha256').update(fs.readFileSync(EXE)).digest('hex'),
  started: new Date().toISOString(), checks: [], samples: [], errors: [], selfCheck: selfCheck(), shots: shotsDir };
const save = () => fs.writeFileSync(outFile, JSON.stringify(out, null, 2));
const check = (name, pass, detail = {}) => {
  out.checks.push({ name, pass: pass === null ? null : !!pass, ...detail }); save();
  console.log(`${pass === null ? 'NOTE' : pass ? 'PASS' : 'FAIL'} ${name} ${JSON.stringify(detail).slice(0, 500)}`);
};

/** 两段文本按行比对（多重集差），给出各自多出的前几行——保存重开后内容不一致时定位改写位置 */
function lineDiff(expected, actual) {
  const pool = new Map(); for (const line of actual.split('\n')) pool.set(line, (pool.get(line) ?? 0) + 1);
  const missing = []; for (const line of expected.split('\n')) { const left = pool.get(line) ?? 0; if (left > 0) pool.set(line, left - 1); else missing.push(line); }
  const extra = [...pool].flatMap(([line, count]) => Array(count).fill(line));
  return { missing: missing.slice(0, 6).map(line => line.slice(0, 200)), extra: extra.slice(0, 6).map(line => line.slice(0, 200)) };
}

/** Tauri 2.12 把 __TAURI_INTERNALS__ 上的 invoke、ipc、postMessage 都定义成不可写、不可重配的属性，包不起来（给 invoke 赋值会静默失效）；
 *  真正发出调用的是它内部的全局 fetch（自定义协议 ipc.localhost/<命令>，回调号放在请求头 Tauri-Callback）。
 *  在 fetch 上接管：打开外链的命令只记录、不交给系统（门禁里不弹真浏览器），回一个空调用结果；其余请求原样放行。 */
const INSTRUMENT = `(() => { if (window.__auditFetch) return 'ok'; if (typeof window.fetch !== 'function') return 'no-fetch';
  window.__auditFetch = window.fetch; window.__auditOpened = [];
  window.fetch = function (input, init) {
    const headers = new Headers(init?.headers);
    const command = decodeURIComponent((String(typeof input === 'string' ? input : input?.url).match(/\\/([^/?#]+)(?:[?#].*)?$/) ?? [])[1] ?? '');
    if (headers.has('Tauri-Callback') && /opener|open_url|open_external/i.test(command)) {
      let url = null; try { url = JSON.parse(String(init?.body ?? '{}')).url ?? null; } catch { url = String(init?.body).slice(0, 120); }
      window.__auditOpened.push({ cmd: command, url });
      return Promise.resolve(new Response('null', { status: 200, headers: { 'Content-Type': 'application/json', 'Tauri-Response': 'ok' } }));
    }
    return window.__auditFetch.call(this, input, init);
  };
  return 'ok'; })()`;

const names = fs.readdirSync(scratchRoot).filter(item => /^(mixed-\d\d|boundary-[\w-]+)\.md$/.test(item)).sort();
const releaseLock = await acquireGateLock('gate audit md corpus', { waitMs: 25 * 60 * 1000 });
// 上一个原生实例可能刚释放锁、进程还在退出：单实例插件会把新启动的文档转交给它。留出退出时间再拉起。
await sleep(3000);
const profile = path.join(path.dirname(outFile), 'corpus-profile-' + crypto.randomUUID());
const env = { ...process.env, WEBVIEW2_USER_DATA_FOLDER: profile, ZIEDIT_GATE_CONFIG_ROOT: profile + '-config' };
const first = path.join(scratchRoot, names.find(name => !ONLY || name.includes(ONLY)));
const child = spawn(EXE, [first], { detached: true, stdio: 'ignore', env });
child.unref();
const openIn = file => { const other = spawn(EXE, [file], { stdio: 'ignore', windowsHide: true, env }); other.unref(); };
// 活动标签按标签上显示的名字认，不读 title：指针恰好停在新标签上时，自定义提示层会把原生 title 暂时摘成空串（见 common/ui-guards.ts），
// 读 title 会把「已是活动标签」误判成没打开（2026-12-06 第二份样本即如此）。同一批样本文件名互不相同。
const tabActive = file => `document.querySelector('.tab.active .tab-name')?.textContent?.toLowerCase()===${JSON.stringify(path.basename(file).toLowerCase())}`;
let cdp;
try {
  cdp = await connectCDP((await waitTargets(60000)).webSocketDebuggerUrl);
  await setNativeWindowSize(child.pid, 1296, 841); await sleep(800);
  await cdp.send('Page.enable');
  await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: 'window.__zieditTest ??= {};' });
  await reloadApp(cdp); await waitMounted(cdp); await sleep(600);
  await cdp.evaluate(PROBE);
  await dismissOverlay(cdp);
  out.selfCheck = selfCheck(); save();
  if (out.selfCheck.length) throw new Error(`量具自检失败：${out.selfCheck.join(' | ')}`);
  console.log('PASS 量具自检：合格样本零误报，管道符 / 任务项 / 表格 / 可写 / 危险属性 / 引用 / 结构不一致 / 往返改写 / 外链 / 延迟渲染 / 脚注定义全部判出，源文推算与手写预期一致');
  // 接管是否生效当场验证：发一条打开外链的调用，必须只落进记录、不交给系统。没接管成功就停——继续点样本里的外链会真的弹出系统浏览器
  const tap = (await cdp.evaluate(INSTRUMENT)) === 'ok' ? await cdp.evaluate(`(async () => { window.__auditOpened = [];
    try { await window.__TAURI_INTERNALS__.invoke('plugin:opener|open_url', { url: 'https://example.org/audit-tap' }); } catch (error) { return 'error:' + String(error); }
    const hit = window.__auditOpened[0]; return hit?.cmd === 'plugin:opener|open_url' && hit.url === 'https://example.org/audit-tap' ? 'ok' : 'miss:' + JSON.stringify(hit ?? null); })()`) : 'instrument-failed';
  check('外链入口可观测（接管打开外链的调用，并当场验证接管生效）', tap === 'ok', { tap });
  if (tap !== 'ok') throw new Error(`外链调用没有接管成功（${tap}）：继续点击样本外链会真的打开系统浏览器，门禁中止`);

  const settle = async () => { await sleep(250); await cdp.evaluate(STABLE).catch(() => {}); await sleep(120); };
  /** 打开样本：单实例转交偶发丢失，12 秒内标签没成为活动标签就重发，最多三次；每次重发记下当时的标签标题 */
  const open = async file => {
    for (let attempt = 1; ; attempt++) {
      openIn(file);
      if (await waitFor(cdp, tabActive(file), 12000).then(() => true, () => false)) break;
      const tabs = await cdp.evaluate(`[...document.querySelectorAll('.tab')].map(tab => (tab.title ?? tab.textContent ?? '').split('\\n')[0])`);
      if (attempt >= 3) throw new Error(`open timeout: ${path.basename(file)}；当时的标签：${JSON.stringify(tabs).slice(0, 300)}`);
      check(`打开样本重试（${path.basename(file)}，第 ${attempt} 次转交未生效）`, null, { tabs });
    }
    await sleep(700); await settle();
  };
  const formIs = form => `window.__corpus.form() === ${JSON.stringify(form)}`;
  const toForm = async (file, form, label) => {
    await switchMdMode(cdp, label);
    await waitFor(cdp, `${tabActive(file)} && ${formIs(form)}`, 60000); await settle(); await sleep(200);
  };
  /** Markdown 文件打开时默认落在渲染预览：先看当前形态，不在目标形态才切换 */
  const ensureForm = async (file, form, label) => {
    if ((await cdp.evaluate('window.__corpus.form()')) === form) { await settle(); return; }
    await toForm(file, form, label);
  };
  /** 把元素滚到视口中央并取中心点：分窗渲染的文档在滚动后要换窗、重排，坐标连续两次读数一致才用 */
  const center = async selector => {
    await cdp.evaluate(`(() => { const el = ${selector}; if (el) el.scrollIntoView({ block: 'center' }); return !!el; })()`);
    let last = null;
    for (let attempt = 0; attempt < 6; attempt++) {
      await sleep(220);
      const now = await cdp.evaluate(`(() => { const el = ${selector}; if (!el) return null; const r = el.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
      if (now && last && Math.abs(now.x - last.x) < 0.5 && Math.abs(now.y - last.y) < 0.5) return now;
      last = now;
    }
    return last;
  };

  for (const name of names) {
    if (ONLY && !name.includes(ONLY)) continue;
    const file = path.join(scratchRoot, name);
    const sample = { name, nn: isMixed(name) ? nn(name) : '', sha256: crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex'), problems: [] };
    out.samples.push(sample); save();
    await open(file);
    // 打开后样本必须保持为活动标签：保持不住就把全部标签的状态记进错误（谁抢了活动位、标题变成了什么）
    if (!(await waitFor(cdp, tabActive(file), 30000).then(() => true, () => false))) {
      const tabs = await cdp.evaluate(`[...document.querySelectorAll('.tab')].map(tab => ({ active: tab.classList.contains('active'), title: (tab.title ?? '').split('\\n')[0].split('\\\\').pop(), cls: tab.className, name: tab.querySelector('.tab-name')?.textContent ?? null }))`);
      throw new Error(`样本打开后没有保持为活动标签：${JSON.stringify(tabs).slice(0, 900)}`);
    }
    await settle();
    sample.initialForm = await cdp.evaluate('window.__corpus.form()');
    sample.firstOpen = await cdp.evaluate('window.__corpus.renderDetail()');
    await ensureForm(file, 'source', '源码视图');
    const disk = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
    sample.disk = disk;
    sample.expected = expectFrom(disk);
    sample.source = await cdp.evaluate('window.__corpus.source()');

    await toForm(file, 'md', '渲染预览');
    sample.preview = await cdp.evaluate('window.__corpus.counts()');
    sample.previewDom = await cdp.evaluate('window.__corpus.dom()');
    sample.firstPass = await cdp.evaluate('window.__corpus.renderDetail()');
    sample.lazyBefore = (sample.previewDom?.renders ?? []).filter(item => item.state !== 'pending').length;
    // 严格只读：真实点击正文并键入，文档不得改变
    const point = await center('document.querySelector(".md-pm-surface .md-prose p")');
    if (point) { await clickXY(cdp, Math.round(point.x), Math.round(point.y)); await cdp.send('Input.insertText', { text: 'READONLY_PROBE' }); await sleep(150); }
    sample.typed = (await cdp.evaluate('window.__corpus.counts()'))?.markdown === sample.preview.markdown;
    // 逐屏滚到底再回顶：懒加载的图片在经过视口时加载；然后把每个渲染块停到视口中央等它渲染完
    const steps = await cdp.evaluate('Math.ceil(document.querySelector(".md-pm-scroll").scrollHeight / document.querySelector(".md-pm-scroll").clientHeight)');
    for (let step = 1; step <= steps; step++) {
      await cdp.evaluate(`(() => { const sc = document.querySelector(".md-pm-scroll"); sc.scrollTop = Math.min(sc.scrollHeight, sc.clientHeight * ${step}); })()`);
      await sleep(160);
    }
    await cdp.evaluate('(() => { document.querySelector(".md-pm-scroll").scrollTop = 0; })()'); await sleep(200);
    await waitFor(cdp, `[...document.querySelectorAll('.md-pm-surface .md-prose img:not(.ProseMirror-separator)')].every(img => img.complete && img.naturalWidth > 0)`, 10000).catch(() => {});
    /** 把每个渲染块依次停到视口中央、等它出图，记下状态与成图文字（公式成图里的字形是路径，按 data-c 还原成文字才能核对编号与引用） */
    const collectRenders = async () => {
      const renders = [];
      const count = await cdp.evaluate('document.querySelectorAll(\'.md-render-node\').length');
      for (let index = 0; index < count; index++) {
        await cdp.evaluate(`document.querySelectorAll('.md-render-node')[${index}].scrollIntoView({ block: 'center' })`);
        await waitFor(cdp, `(() => { const state = document.querySelectorAll('.md-render-node')[${index}]?.querySelector('.md-render-preview')?.dataset.renderState; return state === 'ready' || state === 'error'; })()`, 20000).catch(() => {});
        await sleep(250);
        renders.push(await cdp.evaluate(`(() => { const node = document.querySelectorAll('.md-render-node')[${index}]; const preview = node.querySelector('.md-render-preview');
          const text = (node.dataset.renderKind === 'math' ? [...(preview ?? node).querySelectorAll('[data-c]')].map(el => String.fromCodePoint(parseInt(el.dataset.c, 16) || 32)).join('') : preview?.textContent ?? '').replace(/\\s+/g, ' ').slice(0, 500);
          return { kind: node.dataset.renderKind, state: preview?.dataset.renderState, text }; })()`));
      }
      return renders;
    };
    sample.renders = await collectRenders();
    await cdp.evaluate('(() => { document.querySelector(".md-pm-scroll").scrollTop = 0; })()'); await sleep(200);
    sample.previewDom = { ...sample.previewDom, ...(await cdp.evaluate('window.__corpus.dom()')) };
    sample.renderDetail = await cdp.evaluate('window.__corpus.renderDetail()');
    sample.imageDetail = await cdp.evaluate('window.__corpus.imageDetail()');
    sample.math = await cdp.evaluate('(() => { const surface = window.__zieditTest?.getMarkdownSurface?.(); return { stats: surface?.mathStats?.() ?? null, trace: (surface?.mathTrace?.() ?? []).slice(-24) }; })()');
    // 外链：真实点击，应用把它交给系统浏览器入口，应用内不导航
    if (isMixed(name)) {
      await cdp.evaluate('window.__auditOpened = []');
      sample.hrefBefore = await cdp.evaluate('location.href');
      sample.linkProbe = await cdp.evaluate(`(() => { const s = window.__zieditTest?.getMarkdownSurface?.();
        const info = { fetchWrapped: typeof window.__auditFetch === 'function' && window.fetch !== window.__auditFetch, surfaceHook: typeof s?.onOpenExternal };
        if (typeof s?.onOpenExternal === 'function' && !s.__auditOpenWrapped) { s.__auditOpenWrapped = true; const original = s.onOpenExternal; window.__auditSurface = [];
          s.onOpenExternal = url => { window.__auditSurface.push(url); original(url); }; }
        window.__auditClicks = [];
        document.addEventListener('mousedown', () => { window.__auditClicks.push('mousedown'); }, { capture: true, once: true });
        document.addEventListener('click', event => { window.__auditClicks.push('click:' + (event.target?.tagName ?? '') + ':' + String(event.target?.textContent ?? '').slice(0, 8) + ':' + event.defaultPrevented); }, { capture: true, once: true });
        return info; })()`);
      const link = await center(`[...document.querySelectorAll('.md-pm-surface .md-prose a[data-md-link]')].find(a => a.textContent === '站点资料')`);
      if (link) { await clickXY(cdp, Math.round(link.x), Math.round(link.y)); await sleep(350); }
      const url = await cdp.evaluate('window.__auditOpened[0]?.url ?? null');
      sample.link = { point: !!link, url, moved: (await cdp.evaluate('location.href')) !== sample.hrefBefore,
        hit: link ? await cdp.evaluate(`(() => { const el = document.elementFromPoint(${Math.round(link.x)}, ${Math.round(link.y)}); return el ? el.tagName + '.' + String(el.className).slice(0, 40) + ':' + (el.textContent ?? '').slice(0, 24) : null; })()`) : null,
        opened: await cdp.evaluate('window.__auditOpened.slice(0, 3)'), surfaceCalls: await cdp.evaluate('window.__auditSurface ?? null'), clicks: await cdp.evaluate('window.__auditClicks') };
    }
    if (out.samples.length <= 2) {
      const png = await cdp.send('Page.captureScreenshot', { format: 'png', fromSurface: true });
      fs.writeFileSync(path.join(shotsDir, name.replace(/\.md$/, '') + '-preview.png'), Buffer.from(png.data, 'base64'));
    }

    await toForm(file, 'wysiwyg', '即时渲染');
    sample.wysiwyg = await cdp.evaluate('window.__corpus.counts()');
    sample.wysiwygDom = await cdp.evaluate('window.__corpus.dom()');

    await toForm(file, 'source', '源码视图');
    sample.roundTrip = await cdp.evaluate('window.__corpus.source()');
    sample.problems = judge(sample);
    check(`${name} 三形态对照`, sample.problems.length === 0, { problems: sample.problems, counts: sample.preview?.counts, lazyBefore: sample.lazyBefore, renders: sample.renders?.map(item => `${item.kind}:${item.state}`) });
    if (name === 'mixed-01.md') {
      // 关掉公式线程后只剩主线程这一条公式路径（回落实现）：预排标签表的做法两边各有一份，真引擎上都要成立
      await toForm(file, 'md', '渲染预览');
      await cdp.evaluate('window.__zieditTest.getMarkdownSurface().setMathWorkerEnabled(false)');
      await toForm(file, 'source', '源码视图');
      await toForm(file, 'md', '渲染预览');
      sample.fallbackRenders = await collectRenders();
      const fallbackProblems = mathProblems(name, sample.fallbackRenders);
      if (sample.fallbackRenders.some(item => item.state === 'error')) fallbackProblems.push('主线程路径有渲染失败的块');
      check(`${name} 主线程公式路径：编号与前向引用同样展开`, fallbackProblems.length === 0, { problems: fallbackProblems, renders: sample.fallbackRenders.map(item => `${item.kind}:${item.state}:${item.text.slice(0, 40)}`) });
      await cdp.evaluate('window.__zieditTest.getMarkdownSurface().setMathWorkerEnabled(true)');
      await toForm(file, 'source', '源码视图');
    }
    if (name === 'mixed-01.md' || name === 'boundary-only-table.md') {
      // 保存重开：即时渲染里真实键入一个标记，Ctrl+S 落盘，关标签后重开。判据按规格：源码里恰有一个标记；
      // 重开后的节点结构与键入前逐项相同（保存时的规范化只换写法，不增删节点）；写出的 Markdown 等于磁盘上重开的源码。
      // 保存时改写了哪些写法另行登记，不作为失败。
      await toForm(file, 'wysiwyg', '即时渲染');
      // 落点取全文最后一个段落：只有表格的样本落在末格的段落里
      const target = await center(`[...document.querySelectorAll('.md-pm-surface .md-prose > p, .md-pm-surface .md-prose table td p')].at(-1)`);
      await clickXY(cdp, Math.round(target.x), Math.round(target.y));
      await cdp.send('Input.insertText', { text: 'SAVEPROBE' }); await sleep(200);
      await pressKey(cdp, 's', 'KeyS', 83, 2);
      let saved = false;
      for (let i = 0; i < 40 && !saved; i++) { await sleep(150); saved = fs.readFileSync(file, 'utf8').includes('SAVEPROBE'); }
      const structureAfterEdit = (await cdp.evaluate('window.__corpus.counts()'))?.counts;
      await pressKey(cdp, 'w', 'KeyW', 87, 2); await sleep(700); await settle();
      await open(file);
      await ensureForm(file, 'source', '源码视图');
      const reopened = await cdp.evaluate('window.__corpus.source()');
      const rewrite = lineDiff(disk, reopened.replace('SAVEPROBE', ''));
      await toForm(file, 'wysiwyg', '即时渲染');
      const afterReopen = await cdp.evaluate('window.__corpus.counts()');
      const structureKept = JSON.stringify(structureAfterEdit) === JSON.stringify(sample.preview?.counts) && JSON.stringify(afterReopen?.counts) === JSON.stringify(sample.preview?.counts);
      const markerCount = reopened.split('SAVEPROBE').length - 1;
      check(`${name} 即时渲染键入后保存、重开`, saved && markerCount === 1 && structureKept && afterReopen?.markdown === reopened,
        { saved, markerCount, structureKept, sourceMatchesDisk: afterReopen?.markdown === reopened,
          rewrite: rewrite.missing.length + rewrite.extra.length ? { sourceLinesChanged: rewrite.missing.length, savedLinesChanged: rewrite.extra.length } : null,
          rewriteSample: rewrite.extra.slice(0, 4).map(line => line.slice(0, 150)) });
      fs.copyFileSync(path.join(corpusDir, name), file);
    }
  }
} catch (error) {
  out.errors.push(String(error?.stack ?? error).slice(0, 800)); save(); console.error('ERROR ' + String(error?.message ?? error));
} finally {
  try { cdp?.close(); } catch {}
  await killChild(child);
  await releaseLock();
}
out.finished = new Date().toISOString();
const failed = out.samples.filter(sample => sample.problems?.length);
out.summary = { samples: out.samples.length, failed: failed.length };
out.verdict = out.errors.length === 0 && out.selfCheck.length === 0 && out.samples.length > 0 && out.checks.every(item => item.pass !== false);
save();
// 诊断副产物：渲染块明细、图片明细、公式线程事件、外链点击落点（正文全文不入内）
fs.writeFileSync(outFile + '.diag.json', JSON.stringify(out.samples.map(sample => ({ name: sample.name, firstPass: sample.firstPass, renderDetail: sample.renderDetail, imageDetail: sample.imageDetail, math: sample.math, link: sample.link })), null, 1));
console.log(`verdict: ${out.verdict ? 'PASS' : 'FAIL'} samples=${out.summary.samples} failed=${out.summary.failed} errors=${out.errors.length} → ${outFile}`);
process.exit(out.verdict ? 0 : 1);
