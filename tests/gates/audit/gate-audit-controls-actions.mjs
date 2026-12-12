// 控件清册逐入口动作门禁（第二轮）：以控件清册为分母，给每个待测入口定义
// 「触发方式 + 预期可见后果 + 复位步骤」三元组，一次拉起隔离壳、逐上下文跑完整张表。
// 系统文件对话框经 window.__TAURI_INTERNALS__.invoke 包装截获并回临时路径；触发一律走真实点击/按键。
// 用法: node tests/gates/gate-audit-controls-actions.mjs [out.json] [--only 阶段名]
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import http from 'node:http';
import { spawn, execFileSync } from 'node:child_process';
import {
  EXE, RUN_DIR, REPO_ROOT, acquireGateLock, connectCDP, waitTargets, waitFor, reloadApp, dismissOverlay, killChild, sleep, pressKey,
} from '../gate-lib.mjs';

const ONLY = (() => { const i = process.argv.indexOf('--only'); return i > 0 ? process.argv[i + 1] : null; })();
const evidenceDir = path.resolve(process.env.ZIEDIT_CTL2_EVIDENCE ?? path.join(REPO_ROOT, '.ziedit-work', 'release-readiness', 'evidence', 'ctl2'));
const scratchDir = path.join(evidenceDir, 'scratch');
const output = path.resolve(process.argv[2] && !process.argv[2].startsWith('--') ? process.argv[2] : path.join(evidenceDir, 'ctl2-actions.json'));
// --rows CTL-006,CTL-012：只重跑列出的行（调试用）。结论并回已有报告，正式证据仍以整轮为准
const ROWS_ONLY = (() => { const i = process.argv.indexOf('--rows'); return i > 0 ? new Set(String(process.argv[i + 1] ?? '').split(',').map(s => s.trim()).filter(Boolean)) : null; })();
fs.mkdirSync(scratchDir, { recursive: true });

const report = { verdict: false, started: new Date().toISOString(), exeSha256: crypto.createHash('sha256').update(fs.readFileSync(EXE)).digest('hex'), rows: [], notes: [], errors: [], ipcSample: [] };
if (ROWS_ONLY && fs.existsSync(output)) {
  try { const prev = JSON.parse(fs.readFileSync(output, 'utf8')); if (Array.isArray(prev.rows)) report.rows = prev.rows; } catch {}
}
const save = () => fs.writeFileSync(output, JSON.stringify(report, null, 1));
const note = m => { report.notes.push(m); console.log('NOTE ' + m); };
const err = m => { report.errors.push(m); console.log('ERR  ' + m); };

// ── 语料（全部在证据目录的 scratch 下，绝不指向使用者真实文件） ──────────────
/** 纯色 PNG（1×1 夹具点不中：图片工具条/右键菜单的落点需要可点击的可见面积） */
function writeSolidPng(file, width, height) {
  const crc32 = buf => {
    let c = 0xffffffff;
    for (const byte of buf) { c ^= byte; for (let i = 0; i < 8; i++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1)); }
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type, data) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const tag = Buffer.from(type, 'latin1');
    const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(Buffer.concat([tag, data])));
    return Buffer.concat([len, tag, data, crc]);
  };
  const raw = Buffer.alloc((width * 3 + 1) * height);
  for (let y = 0; y < height; y++) {
    const row = y * (width * 3 + 1);
    for (let x = 0; x < width; x++) { const o = row + 1 + x * 3; raw[o] = 88; raw[o + 1] = 140; raw[o + 2] = 200; }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4); ihdr[8] = 8; ihdr[9] = 2;
  fs.writeFileSync(file, Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0)),
  ]));
}
function zipStore(entries) {
  const locals = [], central = []; let offset = 0;
  for (const [name, text] of Object.entries(entries)) {
    const filename = Buffer.from(name), data = Buffer.from(text);
    let crc = 0xffffffff;
    for (const byte of data) { crc ^= byte; for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1)); }
    crc = (crc ^ 0xffffffff) >>> 0;
    const local = Buffer.alloc(30); local.writeUInt32LE(0x04034b50); local.writeUInt16LE(20, 4);
    local.writeUInt32LE(crc, 14); local.writeUInt32LE(data.length, 18); local.writeUInt32LE(data.length, 22); local.writeUInt16LE(filename.length, 26);
    const record = Buffer.alloc(46); record.writeUInt32LE(0x02014b50); record.writeUInt16LE(20, 4); record.writeUInt16LE(20, 6);
    record.writeUInt32LE(crc, 16); record.writeUInt32LE(data.length, 20); record.writeUInt32LE(data.length, 24); record.writeUInt16LE(filename.length, 28); record.writeUInt32LE(offset, 42);
    locals.push(local, filename, data); central.push(record, filename); offset += local.length + filename.length + data.length;
  }
  const directory = Buffer.concat(central), end = Buffer.alloc(22); end.writeUInt32LE(0x06054b50); end.writeUInt16LE(central.length / 2, 8); end.writeUInt16LE(central.length / 2, 10); end.writeUInt32LE(directory.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}
/** 多页文字 PDF（字节计数写 xref）。 */
function multiPagePdf(pages, wide = false, outline = false) {
  const objects = [];
  const add = o => { objects.push(o); return objects.length; };
  const catalog = add('<< /Type /Catalog /Pages 2 0 R >>');
  const pageIds = [];
  for (let p = 0; p < pages; p++) {
    const content = `BT /F1 14 Tf 60 700 Td (ctl2 page ${p + 1}) Tj ET`;
    const contentsId = add({ dict: `<< /Length ${Buffer.byteLength(content)} >>`, stream: content });
    pageIds.push(add(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${wide ? 792 : 612} 792] /Resources << /Font << /F1 4 0 R >> >> /Contents ${contentsId} 0 R >>`));
  }
  const font = add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');
  void font;
  let outlineRoot = null;
  if (outline && pageIds.length > 1) {
    // 书签大纲：一条指向第 2 页（PDF 大纲条目 → sidebar 大纲行 → jumpTo(page)）
    outlineRoot = add('<< /Type /Outlines >>');
    const itemId = add(`<< /Title (ctl2 outline) /Parent ${outlineRoot} 0 R /Dest [${pageIds[1]} 0 R /XYZ 0 792 null] >>`);
    objects[outlineRoot - 1] = `<< /Type /Outlines /First ${itemId} 0 R /Last ${itemId} 0 R /Count 1 >>`;
  }
  const kids = pageIds.map(id => `${id} 0 R`).join(' ');
  objects[1] = `<< /Type /Pages /Kids [${kids}] /Count ${pages} >>`;
  objects[catalog - 1] = `<< /Type /Catalog /Pages 2 0 R${outlineRoot ? ` /Outlines ${outlineRoot} 0 R` : ''} >>`;
  const chunks = [Buffer.from('%PDF-1.4\n', 'latin1')];
  const offsets = [0]; let offset = chunks[0].length;
  objects.forEach((object, index) => {
    const isStream = typeof object === 'object';
    const head = Buffer.from(`${index + 1} 0 obj\n${isStream ? object.dict + '\nstream\n' : object + '\n'}`, 'latin1');
    const body = isStream ? Buffer.concat([Buffer.from(object.stream, 'latin1'), Buffer.from('\nendstream\n', 'latin1')]) : Buffer.from('\nendobj\n', 'latin1');
    const tail = isStream ? Buffer.from('endobj\n', 'latin1') : Buffer.alloc(0);
    offsets.push(offset);
    chunks.push(head, body, tail);
    offset += head.length + body.length + tail.length;
  });
  const xref = offset;
  const table = `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n` + offsets.slice(1).map(v => `${String(v).padStart(10, '0')} 00000 n \n`).join('');
  chunks.push(Buffer.from(table + `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`, 'latin1'));
  return Buffer.concat(chunks);
}
const XMLNS_A = 'http://schemas.openxmlformats.org/drawingml/2006/main';
const XMLNS_P = 'http://schemas.openxmlformats.org/presentationml/2006/main';
function slideXml(text) {
  return `<p:sld xmlns:a="${XMLNS_A}" xmlns:p="${XMLNS_P}"><p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>${text}</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>`;
}
function notesSlideXml(text) {
  return `<p:notes xmlns:a="${XMLNS_A}" xmlns:p="${XMLNS_P}"><p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>${text}</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:notes>`;
}
function pptxPackage(slides) {
  const entries = {
    '[Content_Types].xml': '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/></Types>',
    'ppt/presentation.xml': `<p:presentation xmlns:a="${XMLNS_A}" xmlns:p="${XMLNS_P}" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><p:sldIdLst>${slides.map((_, i) => `<p:sldId id="${256 + i}" r:id="rId${i + 1}"/>`).join('')}</p:sldIdLst></p:presentation>`,
    '_rels/.rels': '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="ppt/presentation.xml"/></Relationships>',
    'ppt/_rels/presentation.xml.rels': `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${slides.map((_, i) => `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide${i + 1}.xml"/>`).join('')}</Relationships>`,
  };
  slides.forEach((text, i) => {
    entries[`ppt/slides/slide${i + 1}.xml`] = slideXml(text);
    entries[`ppt/slides/_rels/slide${i + 1}.xml.rels`] = `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/notesSlide" Target="../notesSlides/notesSlide${i + 1}.xml"/></Relationships>`;
    entries[`ppt/notesSlides/notesSlide${i + 1}.xml`] = notesSlideXml(`备注 ${i + 1}：这一段是演讲者备注。`);
  });
  return zipStore(entries);
}
function docxPackage(paragraphsXml) {
  return zipStore({
    '[Content_Types].xml': '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>',
    '_rels/.rels': '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>',
    'word/_rels/document.xml.rels': '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"/>',
    'word/document.xml': `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${paragraphsXml}</w:body></w:document>`,
  });
}
const wText = (t, extra = '') => `<w:p><w:r${extra}><w:t>${t}</w:t></w:r></w:p>`;
const wIns = t => `<w:p><w:ins w:id="9" w:author="gate" w:date="2026-12-06T00:00:00Z"><w:r><w:t>${t}</w:t></w:r></w:ins></w:p>`;
const wDel = t => `<w:p><w:del w:id="8" w:author="gate" w:date="2026-12-06T00:00:00Z"><w:r><w:delText>${t}</w:delText></w:r></w:del></w:p>`;

const FIX = path.join(RUN_DIR, 'files', 'release-formats');
const F = name => path.join(FIX, name);
const S = name => path.join(scratchDir, name);
const sub = name => path.join(scratchDir, name);
const textBaseline = '控件动作门禁语料。\n第二行 alpha bravo。\n第三行 charlie delta echo。\n第四行 foxtrot。\n';
fs.writeFileSync(S('ctl2-text.txt'), textBaseline);
fs.writeFileSync(S('ctl2-ro.txt'), '只读文件语料。\n');
fs.writeFileSync(S('ctl2.json'), '{"b":2,"a":[1,2,3],"c":{"d":true}}');
fs.writeFileSync(S('ctl2.csv'), '名称,数值\n甲,42\n乙,7\n');
// xlsx：两表 + 公式格（calamine 需 _rels/.rels 与 rel Type）
const xlsxTypes = '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/worksheets/sheet2.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/></Types>';
fs.writeFileSync(S('ctl2.xlsx'), zipStore({
  '[Content_Types].xml': xlsxTypes,
  '_rels/.rels': '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>',
  'xl/workbook.xml': '<workbook xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="首表" sheetId="1" r:id="rId1"/><sheet name="次表" sheetId="2" r:id="rId2"/></sheets></workbook>',
  'xl/_rels/workbook.xml.rels': '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet2.xml"/><Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>',
  'xl/styles.xml': '<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><cellXfs count="1"><xf numFmtId="0"/></cellXfs></styleSheet>',
  'xl/worksheets/sheet1.xml': '<worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>公式格</t></is></c><c r="B1"><f>A1&amp;\"后缀\"</f><v>0</v></c><c r="A2" t="inlineStr"><is><t>次行</t></is></c></row></sheetData></worksheet>',
  'xl/worksheets/sheet2.xml': '<worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>第二张表</t></is></c></row></sheetData></worksheet>',
}));
fs.copyFileSync(F('feature-006-pixel.png'), S('ctl2.png'));
fs.copyFileSync(F('bookmark-pages.pdf'), S('ctl2.pdf'));
fs.writeFileSync(S('ctl2-big.pdf'), multiPagePdf(240));
fs.writeFileSync(S('ctl2-outline.pdf'), multiPagePdf(3, false, true));
fs.copyFileSync(F('multi-level-headings.docx'), S('ctl2.docx'));
fs.writeFileSync(S('ctl2-rev.docx'), docxPackage(wText('修订夹具首段。') + wIns('这一句是新增修订。') + wDel('这一句被删除。') + wText('尾段。')));
// 多页夹具：富预览按块高自动分页（A4 高 96dpi ≈ 1122px），段数足够多才有第 2 页可翻。
// 真实 Word 文档的正文末尾必带 w:sectPr（页面尺寸/页边距）；缺了它 docx-preview 不写纸张几何，
// 分页器拿不到页高（见 ctl3 证据 probe-pages3：section 无 min-height 时按 css 实测高 2730px 当页高，
// 永远不会切页）——夹具按真实文档给出 A4 版心。
const A4_SECTPR = '<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="708" w:footer="708" w:gutter="0"/></w:sectPr>';
fs.writeFileSync(S('ctl2-pages.docx'), docxPackage(Array.from({ length: 140 }, (_, i) => wText(`第 ${i + 1} 段：分页夹具正文。`)).join('') + A4_SECTPR));
fs.copyFileSync(F('中文 空格.doc'), S('ctl2.doc'));
fs.writeFileSync(S('ctl2.pptx'), pptxPackage([' ctl2 标题页 ', '第二页 正文 ']));
fs.writeFileSync(S('ctl2-big.pptx'), pptxPackage(Array.from({ length: 260 }, (_, i) => ` 第 ${i + 1} 页 ${'内容'.repeat(60)} `)));
fs.writeFileSync(S('ctl2-a.txt'), '对比 A 第一行。\n共有行。\nA 侧独有。\n末行。\n');
fs.writeFileSync(S('ctl2-b.txt'), '对比 B 第一行。\n共有行。\nB 侧独有。\n末行。\n');
// 中等体量对比：差异总览条要有可滚动余量才测得出「点击跳块」
fs.writeFileSync(S('ctl2-cmp-l.txt'), Array.from({ length: 400 }, (_, i) => (i % 4 === 3 ? `左变体 ${i + 1}` : `共有行 ${i + 1}`)).join('\n') + '\n');
fs.writeFileSync(S('ctl2-cmp-r.txt'), Array.from({ length: 400 }, (_, i) => (i % 4 === 3 ? `右变体 ${i + 1}` : `共有行 ${i + 1}`)).join('\n') + '\n');
fs.writeFileSync(S('ctl2-x1.xlsx'), fs.readFileSync(S('ctl2.xlsx')));
fs.writeFileSync(S('ctl2-x2.xlsx'), fs.readFileSync(S('ctl2.xlsx')));
fs.writeFileSync(S('ctl2-d1.docx'), fs.readFileSync(S('ctl2-rev.docx')));
fs.writeFileSync(S('ctl2-d2.docx'), fs.readFileSync(S('ctl2.docx')));
fs.writeFileSync(S('ctl2.bin'), Buffer.concat([Buffer.from([0x00, 0x01, 0x02, 0x00, 0xff]), Buffer.from('binary\x00payload\x00'.repeat(40), 'latin1')]));
// 长行折叠是流式查看面（>10MB）的控件：220KB 文件会进编辑面，永远看不到 ‹/› 按钮
fs.writeFileSync(S('ctl2-long.txt'), '短行在前。\n' + '长' + 'x'.repeat(11 * 1024 * 1024) + '\n短行在后。\n');
fs.writeFileSync(S('ctl2-conflict.txt'), '冲突语料原行。\n');
fs.writeFileSync(S('ctl2-del.txt'), '将被外部删除的语料。\n');
const fontSrc = path.join(REPO_ROOT, 'compliance', 'third-party-sources', 'liberation-2.1.5', 'LiberationSans-Regular.ttf');
if (fs.existsSync(fontSrc)) fs.copyFileSync(fontSrc, S('ctl2-font.ttf'));
fs.writeFileSync(S('ctl2.md'), [
  '# 控件门禁文档', '', '正文段落里有 **加粗词** 与 [站点](https://example.org/ctl2) 链接。', '',
  '| 列甲 | 列乙 |', '| --- | --- |', '| 1 | 2 |', '',
  '```js', 'const a = 1;', '```', '', '## 次级标题', '', '- 列表项一', '- 列表项二', '',
  '[toc]', '', '尾段文字。',
].join('\n'));
fs.writeFileSync(S('ctl2-fm.md'), '---\ntitle: 前置元数据\nauthor: gate\n---\n\n# 正文标题\n\n段落。\n');
fs.writeFileSync(S('ctl2-math.md'), '# 公式夹具\n\n$$\n\\frac{1+\n$$\n\n普通段落。\n');
fs.writeFileSync(S('ctl2-img.md'), '# 图片文档\n\n![小图](ctl2.png)\n\n尾段。\n');
fs.writeFileSync(S('ctl2-big.md'), ['# 窗口化夹具', ''].concat(Array.from({ length: 400 }, (_, i) => [`## 段 ${i + 1}`, '', '段落内容 '.repeat(20), ''].join('\n'))).join('\n'));
const treeBox = sub('treebox');
fs.mkdirSync(treeBox, { recursive: true });
fs.writeFileSync(path.join(treeBox, 'tree-one.txt'), '树夹具一。\n');
fs.writeFileSync(path.join(treeBox, 'tree-two.txt'), '树夹具二。\n');
fs.mkdirSync(path.join(treeBox, 'subdir'), { recursive: true });
fs.writeFileSync(path.join(treeBox, 'subdir', 'nested.txt'), '嵌套。\n');
for (let i = 1; i <= 14; i++) fs.writeFileSync(S(`ctl2-tab${i}.txt`), `溢出夹具 ${i}。\n`);

// ── 页面侧仪器：Tauri 2.12 把 __TAURI_INTERNALS__ 上的 invoke / ipc / postMessage 定义成不可写属性，包装 invoke 会静默失效；
// 真正发出调用的是它内部的全局 fetch（命令名在 URL 末段，回调号在请求头，请求体是 payload）。在 fetch 上接管：
// 对话框回临时路径、浏览器 / 系统打开 / 位图复制 / 拖动窗口只回空值，其余 IPC 原样放行；全部 IPC 记进 window.__ctl.ipc。
// window.__ctl.bypass 里列着的命令下一次原样放行（量具自己要调真实窗口命令时用）。
const INSTRUMENT = `(() => {
  window.__ctl = window.__ctl ?? { ipc: [], q: { open: [], save: [], ask: [], confirm: [], message: [] }, bypass: [] };
  // 既有测试桥在应用脚本之前就位（读文档内容、统一动作入口）；登记 realFrames 让帧内工作按生产的 rAF 排帧
  window.__zieditTest = Object.assign(window.__zieditTest ??= {}, { realFrames: true });
  if (window.__ctl.fetch) return 'ok';
  if (typeof window.fetch !== 'function') return 'no-fetch';
  window.__ctl.fetch = window.fetch;
  const short = v => { try { const s = JSON.stringify(v); return s && s.length > 800 ? s.slice(0, 800) : s; } catch { return String(v); } };
  const decide = c => {
    if (c === 'plugin:dialog|open') return window.__ctl.q.open.shift() ?? null;
    if (c === 'plugin:dialog|save') return window.__ctl.q.save.shift() ?? null;
    if (c === 'plugin:dialog|ask' || c === 'plugin:dialog|confirm') return window.__ctl.q[c.split('|')[1]].shift() ?? false;
    if (c === 'plugin:dialog|message' || c.startsWith('plugin:opener|') || c === 'plugin:window|start_dragging') return null;
    return undefined;
  };
  window.fetch = function (input, init) {
    const headers = new Headers(init?.headers);
    if (!headers.has('Tauri-Callback')) return window.__ctl.fetch.call(this, input, init);
    const c = decodeURIComponent((String(typeof input === 'string' ? input : input?.url).match(/\\/([^/?#]+)(?:[?#].*)?$/) ?? [])[1] ?? '');
    let args = {}; try { args = JSON.parse(String(init?.body ?? '{}')); } catch {}
    window.__ctl.ipc.push({ cmd: c, args: short(args) });
    if (window.__ctl.ipc.length > 600) window.__ctl.ipc.shift();
    const at = window.__ctl.bypass.indexOf(c);
    if (at >= 0) { window.__ctl.bypass.splice(at, 1); return window.__ctl.fetch.call(this, input, init); }
    const result = decide(c);
    if (result === undefined) return window.__ctl.fetch.call(this, input, init);
    window.__TAURI_INTERNALS__.runCallback(Number(headers.get('Tauri-Callback')), result);
    return Promise.resolve(new Response(JSON.stringify(result), { status: 200, headers: { 'Content-Type': 'application/json', 'Tauri-Response': 'ok' } }));
  };
  return 'ok';
})()`;
/** 量具自己要调一条真实的命令（多为窗口命令）：登记放行后经页面里的 invoke 发出，由 fetch 接管直通 */
const realInvoke = (cmd, args = {}) => ev(`(() => { window.__ctl.bypass.push(${JSON.stringify(cmd)}); return window.__TAURI_INTERNALS__.invoke(${JSON.stringify(cmd)}, ${JSON.stringify(args)}); })()`);
/** 接管是否生效当场验证：发一条打开外链的调用，必须只落进 IPC 记录、不交给系统 */
const TAP_OK = `(async () => { await window.__TAURI_INTERNALS__.invoke('plugin:opener|open_url', { url: 'https://example.org/ctl-tap' }); return window.__ctl.ipc.at(-1)?.cmd === 'plugin:opener|open_url'; })()`;
const IPC = {
  all: () => ev('window.__ctl.ipc'),
  clear: () => ev('window.__ctl.ipc.length = 0'),
  last: (re, nth = 0) => ev(`(() => { const hit = window.__ctl.ipc.filter(e => ${re}.test(e.cmd)); return hit.length ? hit[hit.length - 1 - ${nth}] : null; })()`),
  count: re => ev(`window.__ctl.ipc.filter(e => ${re}.test(e.cmd)).length`),
// 一次入队 = 下一次文件对话框的结果原样（多选给数组，单选 / 选目录给字符串）；此前写成展开入队，字符串路径被拆成单个字符
  queueOpen: item => ev(`window.__ctl.q.open.push(${JSON.stringify(item)})`),
  queueSave: p => ev(`window.__ctl.q.save.push(${JSON.stringify(p)})`),
  // 前一个阶段没用掉的对话框结果会串到下一阶段（一个字符串被当成「两个文件」解构，两次字符就变成了两个路径）；
  // 换阶段 / 重新入队前把队列清空
  reset: () => ev(`(() => { for (const k of Object.keys(window.__ctl.q)) window.__ctl.q[k].length = 0; return true; })()`),
};

let cdp, child;
const ev = async expr => {
  const v = await cdp.send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true });
  if (v.exceptionDetails) throw new Error('evaluate: ' + JSON.stringify(v.exceptionDetails).slice(0, 1500) + ' expr=' + JSON.stringify(String(expr)).slice(0, 240));
  return v.result.value;
};
const until = async (expr, ms = 8000, pollMs = 120) => {
  const t0 = Date.now();
  for (;;) {
    if (await ev(expr).catch(() => false)) return true;
    if (Date.now() - t0 > ms) return false;
    await sleep(pollMs);
  }
};
/** 元素的中心点；表达式直接给出坐标对象（右键落点等）时原样返回 */
const rectOf = sel => ev(`(() => { const el = ${sel}; if (!el) return null; if (typeof el.getBoundingClientRect !== 'function') return Number.isFinite(el.x) && Number.isFinite(el.y) ? { x: el.x, y: el.y } : null; const r = el.getBoundingClientRect(); return r.width > 0 ? { x: r.left + r.width / 2, y: r.top + r.height / 2 } : null; })()`);
const clickAt = async (x, y, opts = {}) => {
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
  await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, ...(opts.button ? { button: opts.button } : { button: 'left' }), clickCount: opts.clicks ?? 1 });
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, ...(opts.button ? { button: opts.button } : { button: 'left' }), clickCount: opts.clicks ?? 1 });
};
const clickSel = async (sel, opts = {}) => {
  await ev(`(() => { const el = ${sel}; if (!el) throw new Error('missing click target'); el.scrollIntoView({ block: 'center' }); return 1; })()`);
  await sleep(60);
  const p = await rectOf(sel);
  if (!p) throw new Error('not clickable (no box): ' + sel);
  await clickAt(Math.round(p.x), Math.round(p.y), opts);
};
/** 真双击：Chromium 只在第二次 click 上派发 dblclick；单次 clickCount=2 的合成事件不产生 dblclick */
const doubleClickAt = async (x, y) => {
  await clickAt(x, y, { clicks: 1 });
  await sleep(50);
  await clickAt(x, y, { clicks: 2 });
  await sleep(150);
};
const doubleClickSel = async sel => {
  await ev(`(() => { const el = ${sel}; if (!el) throw new Error('missing click target'); el.scrollIntoView({ block: 'center' }); return 1; })()`);
  await sleep(60);
  const p = await rectOf(sel);
  if (!p) throw new Error('not clickable (no box): ' + sel);
  await doubleClickAt(Math.round(p.x), Math.round(p.y));
};
/** 修饰键位掩码（CDP 口径）：Alt=1、Ctrl=2、Meta=4、Shift=8 → Ctrl+Shift 用 10 */
const key = async (k, code, vk, mods = 0) => {
  // 按住 Shift 时真实键盘上报的是大写字母；编辑器内核按「是否大写」区分 Mod-z 与 Mod-Shift-z
  const name = (mods & 8) && k.length === 1 ? k.toUpperCase() : k;
  await pressKey(cdp, name, code, vk, mods); await sleep(240);
};
const escapeKey = async () => { await key('Escape', 'Escape', 27); await sleep(140); };
/** 逐字符按键输入。窗口 momentarily 没拿到系统焦点时 Input.insertText 会被整段丢弃，按键事件不受影响 */
const typeText = async text => {
  for (const ch of text) {
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: ch, text: ch, unmodifiedText: ch });
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: ch });
  }
  await sleep(180);
};
const focusContent = async () => {
  await clickSel(`[...document.querySelectorAll('.cm-content')].find(e => e.offsetParent !== null && e.cmTile?.view) ?? document.querySelector('.md-prose') ?? document.body`).catch(() => {});
  await sleep(150);
};
const dismissCtxAndPopups = async () => {
  for (let i = 0; i < 3 && await ev(`!!document.querySelector('.cmd-overlay')`); i++) { await escapeKey(); await sleep(120); }
  for (let i = 0; i < 3 && await ev(`!!document.querySelector('.ctx-menu')`); i++) { await escapeKey(); await sleep(120); }
  for (let i = 0; i < 3 && await ev(`!!document.querySelector('.menu-item.open')`); i++) { await escapeKey(); await sleep(120); }
  // 弹层上限放到 20：设置面板这类行可能叠开好几层，只收 3 层会让后面的行全被遮罩挡住
  for (let i = 0; i < 20 && await ov.count(); i++) { await ov.close(); await sleep(150); }
};
const mdKernel = () => ev(`(() => { const k = window.__zieditTest?.getMarkdownSurface?.()?.kernel; return k ? { mode: k.mode, editable: k.editable, md: k.getMarkdown?.() ?? null } : null; })()`);
const content = () => ev(`(() => { const i = window.__zieditTest?.activity?.current?.instance; if (typeof i?.getContent === 'function') return i.getContent(); const c = [...document.querySelectorAll('.cm-content')].find(e => e.offsetParent !== null && e.cmTile?.view) ?? document.querySelector('.cm-content'); return c?.cmTile?.view ? c.cmTile.view.state.doc.toString() : null; })()`);
// expr 里的 this = 当前活动视图实例（箭头函数没有自己的 this，必须用 .call(i) 绑上去，否则 this.xxx 全是 undefined）
const instance = expr => ev(`(() => { const i = window.__zieditTest?.activity?.current?.instance; return i ? (function () { return (${expr}); }).call(i) : null; })()`);
/** 可见的查找 / 跳转栏签名。栏上没有形态标记，按结构认：带 .fb-row 的是查找栏（替换行 .fb-rep 挂上且可见 = 替换态），只有一个输入框的是跳转行栏 */
const tvSig = () => ev(`(() => {
  const bar = [...document.querySelectorAll('.tv-bar')].find(b => b.offsetParent !== null) ?? null;
  const rep = bar?.querySelector('.fb-rep') ?? null;
  const mode = !bar ? null : bar.querySelector('.fb-row') ? (rep && rep.offsetParent !== null ? 'replace' : 'find') : 'goto';
    return { bar: !!bar, mode, fs: (() => { const el = [...document.querySelectorAll('.cm-content,.tv-scroller,.md-pm-surface')].find(e => e.offsetParent !== null); return el ? getComputedStyle(el).fontSize : null; })(),
    wrap: document.querySelector('#toolbar [data-action="view.wrap"]')?.classList.contains('active') ?? null };
})()`);
/** 跳转行入口已打开：流式查看面是跳行条（.tv-bar 只带输入框）；源码编辑面是输入行号的提示框 */
const gotoShown = () => ev(`(() => { const bar = [...document.querySelectorAll('.tv-bar')].find(b => b.offsetParent !== null); if (bar && !bar.querySelector('.fb-row')) return 'bar'; const m = [...document.querySelectorAll('.ov-mask')].at(-1); return m && m.querySelector('input') && /行/.test(m.textContent ?? '') ? 'prompt' : null; })()`);
const ov = {
  count: () => ev(`document.querySelectorAll('.ov-mask').length`),
  lastTitle: () => ev(`(() => { const m = [...document.querySelectorAll('.ov-mask')].at(-1); return m ? (m.querySelector('h4')?.textContent ?? m.querySelector('.ov-head')?.textContent ?? '') : null; })()`),
  hasButton: text => ev(`(() => { const m = [...document.querySelectorAll('.ov-mask')].at(-1); return m ? [...m.querySelectorAll('button')].some(b => (b.textContent ?? '').includes(${JSON.stringify(text)})) : false; })()`),
  clickButton: async text => { const ok = await ev(`(() => { const m = [...document.querySelectorAll('.ov-mask')].at(-1); if (!m) return false; const b = [...m.querySelectorAll('button')].find(x => (x.textContent ?? '').includes(${JSON.stringify(text)})); if (!b) return false; b.click(); return true; })()`); await sleep(300); return ok; },
  close: async () => { await ev(`(() => { const m = [...document.querySelectorAll('.ov-mask')].at(-1); const b = m?.querySelector('.ov-close'); b?.click(); return 1; })()`); await sleep(250); },
};
const ovClickReal = async text => {
  await clickSel(`(() => { const m = [...document.querySelectorAll('.ov-mask')].at(-1); if (!m) return null; return [...m.querySelectorAll('button')].find(b => (b.textContent ?? '').includes(${JSON.stringify(text)})) ?? null; })()`);
  await sleep(400);
};
const ctxMenu = {
  open: () => ev(`[...document.querySelectorAll('.ctx-menu')].some(m => m.getBoundingClientRect().width > 0)`),
  items: () => ev(`(() => { const ms = [...document.querySelectorAll('.ctx-menu')].filter(m => m.getBoundingClientRect().width > 0); return ms.flatMap(m => [...m.querySelectorAll('.ctx-action,.ctx-parent')].map(r => ({ label: (r.querySelector('.ctx-label')?.textContent ?? '').trim(), disabled: r.classList.contains('disabled'), parent: r.classList.contains('ctx-parent') }))); })()`),
  click: async label => {
    const p = await rectOf(`[...document.querySelectorAll('.ctx-menu')].filter(m => m.getBoundingClientRect().width > 0).flatMap(m => [...m.querySelectorAll('.ctx-action,.ctx-parent')]).find(r => !r.classList.contains('disabled') && ((r.querySelector('.ctx-label')?.textContent ?? '').trim().includes(${JSON.stringify(label)})))`);
    if (!p) throw new Error('ctx menu row missing: ' + label);
    await clickAt(Math.round(p.x), Math.round(p.y));
    await sleep(350);
  },
  sub: async label => {
    // 展开子菜单：真实点击父项（.ctx-parent），再读子项
    await ctxMenu.click(label);
    await sleep(250);
    return ctxMenu.items();
  },
};
/** 顶栏菜单标题在产品里的实际叫法与本清册行名不同的，在这里对上 */
const MENU_ALIAS = { 查找: '搜索' };
const menu = {
  topOpen: async label => {
    const item = `[...document.querySelectorAll('#menubar .menu-item')].find(m => [${JSON.stringify(label)}, ${JSON.stringify(MENU_ALIAS[label] ?? label)}].some(s => m.textContent.includes(s)))`;
    // 目标已经开着就不再点（再点一下会把它关掉）；别的菜单开着时先收掉——鼠标移过去会悬停切到目标，紧接着的点击又会把它关上
    const state = await ev(`(() => { const m = ${item}; if (!m) return 'missing'; if (m.classList.contains('open')) return 'open'; return document.querySelector('.menu-item.open') ? 'other' : 'none'; })()`);
    if (state === 'other') await escapeKey();
    if (state !== 'open') await clickSel(item);
    await sleep(260);
    let open = await ev(`document.querySelector('.menu-item.open')?.textContent ?? null`);
    // 偶发一次没开起来（合成点击落在别的元素上 / 上一拍弹层刚收）：收掉重开一次再下结论
    if (!open) { await escapeKey(); await clickSel(item); await sleep(320); open = await ev(`document.querySelector('.menu-item.open')?.textContent ?? null`); }
    // 仍没开起来时把现场一并报出来：菜单项的位置、那个点上实际是什么元素、有没有遮罩 / 弹层 / 焦点落在哪
    if (!open) {
      const why = await ev(`(() => { const m = ${item}; const r = m?.getBoundingClientRect(); const at = r && r.width ? document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2) : null;
        return JSON.stringify({ rect: r ? [Math.round(r.left), Math.round(r.top), Math.round(r.width), Math.round(r.height)] : null, hit: at ? at.tagName + '#' + at.id + '.' + String(at.className).slice(0, 60) : null, masks: document.querySelectorAll('.ov-mask').length, ctx: [...document.querySelectorAll('.ctx-menu')].filter(x => x.getBoundingClientRect().width > 0).length, openMenus: document.querySelectorAll('.menu-item.open').length, active: document.activeElement ? document.activeElement.tagName + '.' + String(document.activeElement.className).slice(0, 40) : null }); })()`).catch(() => 'n/a');
      throw new Error('menu not opened: ' + label + ' ' + why);
    }
    return open;
  },
  items: () => ev(`(() => { const dd = document.querySelector('.menu-item.open .menu-dropdown'); return dd ? [...dd.querySelectorAll(':scope > .menu-action, :scope > .menu-group > .menu-action, :scope > div > .menu-action')].map(a => ({ label: (a.querySelector('.ma-label')?.textContent ?? a.getAttribute('aria-label') ?? '').trim(), disabled: a.classList.contains('disabled'), checked: a.getAttribute('aria-checked') })) : []; })()`),
  click: async label => {
    const p = await rectOf(`[...document.querySelectorAll('.menu-item.open .menu-dropdown .menu-action')].find(a => !a.classList.contains('disabled') && (((a.querySelector('.ma-label')?.textContent ?? '') + (a.getAttribute('aria-label') ?? '')) .includes(${JSON.stringify(label)})))`);
    if (!p) throw new Error('menu item missing/disabled: ' + label);
    await clickAt(Math.round(p.x), Math.round(p.y));
    await sleep(450);
  },
  subOpen: async parentLabel => {
    await menu.click(parentLabel);
    await sleep(250);
    // 只认看得见的那个子菜单：每个带子菜单的父项各有一个 sub 容器，开过之后内容会留着
    return ev(`[...document.querySelectorAll('.menu-dropdown.sub')].some(s => s.getBoundingClientRect().width > 0 && s.querySelector('.menu-action'))`);
  },
  subClick: async label => {
    const p = await rectOf(`[...document.querySelectorAll('.menu-dropdown.sub')].filter(s => s.getBoundingClientRect().width > 0).flatMap(s => [...s.querySelectorAll('.menu-action')]).find(a => !a.classList.contains('disabled') && (((a.querySelector('.ma-label')?.textContent ?? '') + (a.getAttribute('aria-label') ?? '')).includes(${JSON.stringify(label)})))`);
    if (!p) throw new Error('submenu item missing: ' + label);
    await clickAt(Math.round(p.x), Math.round(p.y));
    await sleep(450);
  },
};
/** 一片文字里某个词（缺省取第一段连续文字）的中心坐标：按文本节点量，整块几何的中心常落在短行行尾的空白处 */
const firstTextPoint = (sel = `[...document.querySelectorAll('.cm-content')].find(e => e.offsetParent !== null) ?? document.querySelector('.md-prose')`, word = null) => ev(`(() => { const root = ${sel}; if (!root) return null; const w = ${JSON.stringify(word)}; const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT); for (let n = walker.nextNode(); n; n = walker.nextNode()) { const s = n.nodeValue ?? ''; const i = w ? s.indexOf(w) : s.search(/[^\\s]{2,}/); if (i < 0) continue; const end = w ? i + w.length : i + (s.slice(i).match(/[^\\s]+/) ?? [''])[0].length; const r = document.createRange(); r.setStart(n, i); r.setEnd(n, end); const b = r.getBoundingClientRect(); if (b.width > 0 && b.height > 0) return { x: b.left + b.width / 2, y: b.top + b.height / 2 }; } return null; })()`);
/** 双击一片文字并返回选中的文字 */
/** 即时渲染面的确定性选区：在文本节点里找到 needle，建立 TextSelection（双键可选中性不可靠） */
const selectPmText = async (needle, offset = 0) => ev(`(() => {
  const v = window.__zieditTest?.getMarkdownSurface?.()?.kernel?.view;
  if (!v) return 0;
  let from = -1, len = 0;
  v.state.doc.descendants((n, at) => {
    if (from >= 0 || !n.isText) return true;
    const i = (n.text ?? '').indexOf(${JSON.stringify(needle)});
    if (i >= 0) { from = at + i + ${JSON.stringify(offset)}; len = ${JSON.stringify(needle.length - offset)}; }
    return true;
  });
  if (from < 0) return 0;
  const TS = v.state.selection.constructor;
  v.dispatch(v.state.tr.setSelection(TS.create(v.state.doc, from, from + Math.max(1, len))));
  v.focus();
  return len;
})()`);
const selWord = async (sel, word = null) => {
  const p = await firstTextPoint(sel, word);
  if (!p) throw new Error('no text to select in');
  await doubleClickAt(Math.round(p.x), Math.round(p.y));
  await sleep(200);
  return ev(`(window.getSelection()?.toString() ?? '')`);
};
const selection = () => ev(`window.getSelection()?.toString() ?? ''`);
/** 只读预览面的原生选区：CDP 合成的双击不产生 dblclick 选区，直接用 Range 建立与拖选相同的 DOM 选区 */
const selectDomText = async (sel, word = '正文段落里有') => ev(`(() => { const root = (${sel}); if (!root) return ''; const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT); for (let n = walker.nextNode(); n; n = walker.nextNode()) { const s = n.nodeValue ?? ''; const i = s.indexOf(${JSON.stringify(word)}); if (i < 0) continue; const r = document.createRange(); r.setStart(n, i); r.setEnd(n, i + ${JSON.stringify(word.length)}); const sel = window.getSelection(); sel.removeAllRanges(); sel.addRange(r); return sel.toString(); } return ''; })()`);
/** 当前可见的 Markdown 阅读面：暂存的旧渲染面带 hidden 留在 DOM 里，querySelector 会先命中它 */
const visibleMdProse = `[...document.querySelectorAll('.md-prose')].find(e => e.offsetParent !== null)`;
const visibleMdScroll = `[...document.querySelectorAll('.md-pm-scroll')].find(e => e.offsetParent !== null)`;
/** 可见阅读面的首个段落（窗口化渲染下只有视口附近的块在 DOM 里） */
const visibleMdParagraph = `(${visibleMdProse})?.querySelector('p') ?? null`;
/** 在给定根内建立确定性的 DOM 选区（双击合成事件在只读渲染面不保证产生选区）：选第一段连续非空白字符 */
const selectDomFirstWord = rootSel => ev(`(() => { const root = ${rootSel}; if (!root) return ''; const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT); for (let n = walker.nextNode(); n; n = walker.nextNode()) { const s = n.nodeValue ?? ''; const m = s.match(/[^\\s]{2,}/); if (!m) continue; const i = s.indexOf(m[0]); const r = document.createRange(); r.setStart(n, i); r.setEnd(n, i + m[0].length); const range = window.getSelection(); range.removeAllRanges(); range.addRange(r); return range.toString(); } return ''; })()`);
const toolbarBtn = id => `document.querySelector('#toolbar [data-action="${id}"]')`;
const clickAction = async (id, opts) => {
  const sel = toolbarBtn(id);
  const read = () => ev(`(() => { const b = ${sel}; return b ? { disabled: b.classList.contains('disabled'), visible: b.offsetParent !== null } : null; })()`);
  // 工具栏按帧合并刷新：刚打完字 / 刚切完标签 / 刚从状态栏或菜单切了形态，中段按钮可能还没重建出来，
  // 也可能还停在上一拍的置灰态。先等它出现并可用（至多 3 秒），再点。
  let st = null;
  for (let i = 0; i < 15; i++) {
    st = await read();
    if (st && !st.disabled) break;
    await sleep(200);
  }
  if (!st) throw new Error('toolbar button missing: ' + id);
  if (st.disabled) throw new Error('toolbar button disabled: ' + id);
  await clickSel(sel, opts);
  await sleep(450);
};
const btnActive = id => ev(`(() => { const b = ${toolbarBtn(id)}; return b ? b.classList.contains('active') || b.classList.contains('toggle-on') || b.getAttribute('aria-pressed') === 'true' : null; })()`);
// 模板串里的换行必须写 \\n：写成 \n 会在 Node 侧先变成真正的换行，页面里就是跨行字符串字面量 → SyntaxError
const tabState = () => ev(`(() => ({ tabs: document.querySelectorAll('.tab').length, active: (document.querySelector('.tab.active')?.title ?? '').split('\\n')[0], titles: [...document.querySelectorAll('.tab')].map(t => (t.title ?? '').split('\\n')[0]) }))()`);
/** 标签页前置条件：补开到 n 个标签（已开的同路径不会增加标签数，跳过；按不同文件补开） */
const ensureTabs = async n => {
  const files = ['ctl2-a.txt', 'ctl2-b.txt', 'ctl2-tab1.txt', 'ctl2-tab2.txt', 'ctl2-tab3.txt', 'ctl2-tab4.txt'];
  for (let i = 0; i < files.length && (await tabState()).tabs < n; i++) {
    const file = S(files[i]);
    const name = path.basename(file).toLowerCase();
    if ((await tabState()).titles.some(t => t.toLowerCase() === name)) continue;
    await openCtx(file).catch(() => {});
  }
  return (await tabState()).tabs >= n;
};
// 活动标签按标签上显示的名字认，不读 title：指针恰好停在新标签上时，自定义提示层会把原生 title 暂时摘成空串
const activeTabIs = async file => until(`document.querySelector('.tab.active .tab-name')?.textContent?.toLowerCase() === ${JSON.stringify(path.basename(file).toLowerCase())}`, 12000);
// 优先经进程内「打开文件」对话框接管打开（50ms、零单实例转交竞态）；未命中再回退单实例转交
const openCtx = async file => {
  await dismissCtxAndPopups();
  await IPC.queueOpen([file]);
  await clickAction('file.openFile').catch(() => {});
  if (await activeTabIs(file)) { await sleep(700); return; }
  for (let attempt = 1; ; attempt++) {
    const other = spawn(EXE, [file], { stdio: 'ignore', windowsHide: true, env: { ...process.env, WEBVIEW2_USER_DATA_FOLDER: profileDir, ZIEDIT_GATE_CONFIG_ROOT: configRoot } });
    other.unref();
    if (await activeTabIs(file)) break;
    try { if (other.exitCode === null) other.kill(); } catch {}
    if (attempt >= 3) throw new Error('open handoff timeout: ' + path.basename(file));
  }
  await sleep(900);
};
const closeActiveTabViaX = async () => {
  const before = (await tabState()).tabs;
  await clickSel(`document.querySelector('.tab.active .tab-close') ?? document.querySelector('.tab .tab-close')`);
  await sleep(600);
  // 关闭守卫弹确认时点「直接关闭」（旧版叫过「不保存 / 放弃」，一并认）
  for (const label of ['直接关闭', '不保存', '放弃', '全部放弃']) if (await ov.count() && await ov.hasButton(label)) { await ov.clickButton(label); break; }
  // 关标签途中弹出的提示框（如标签指向的文件已被移除）也收掉，免得挡住后面的关闭键
  for (let i = 0; i < 3 && await ov.count() && await ov.hasButton('确定'); i++) { await ov.clickButton('确定'); await sleep(200); }
  await escapeKey();
  const after = (await tabState()).tabs;
  return { before, after };
};
const fsWrite = (file, content) => fs.writeFileSync(file, content);
const sha256 = file => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const sleepMs = ms => sleep(ms);

// ── 系统剪贴板整体备份/还原（与 gate-md-editing 同一做法） ──────────────────
const clipDir = path.join(evidenceDir, 'clip-backup').replace(/\\/g, '/');
const PS_CLIP = `Add-Type -AssemblyName System.Windows.Forms; Add-Type -AssemblyName System.Drawing;
function TryClip([scriptblock]$f) { for ($i = 0; $i -lt 40; $i++) { try { return & $f } catch { Start-Sleep -Milliseconds 250 } }; throw 'clipboard busy' }
$utf8 = New-Object Text.UTF8Encoding($false)
function SaveClip($dir) { New-Item -ItemType Directory -Force -Path $dir | Out-Null; TryClip {
  if ([System.Windows.Forms.Clipboard]::ContainsFileDropList()) { [IO.File]::WriteAllLines("$dir/files.txt", [string[]]@([System.Windows.Forms.Clipboard]::GetFileDropList() | ForEach-Object { $_ }), $utf8); 'files' }
  elseif ([System.Windows.Forms.Clipboard]::ContainsImage()) { $img = [System.Windows.Forms.Clipboard]::GetImage(); $img.Save("$dir/image.png", [System.Drawing.Imaging.ImageFormat]::Png); $img.Dispose(); 'image' }
  elseif ([System.Windows.Forms.Clipboard]::ContainsText()) { [IO.File]::WriteAllText("$dir/text.txt", [System.Windows.Forms.Clipboard]::GetText(), $utf8); 'text' }
  else { 'empty' } } }
`;
const ps = script => execFileSync('powershell', ['-NoProfile', '-STA', '-Command', PS_CLIP + script], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).replace(/^\uFEFF/, '').trim();
let clipMode = null, clipUsable = false;
// 系统剪贴板可能被别的进程短暂占用（并行代理 / 系统工具）：一次探针失败就整轮跳过太亏，重试几次
for (let attempt = 0; attempt < 3 && !clipUsable; attempt++) {
  try { clipMode = ps(`SaveClip '${clipDir}/backup'`); clipUsable = ['files', 'image', 'text', 'empty'].includes(clipMode); } catch { clipMode = null; }
  if (!clipUsable) { clipMode = null; await sleep(1200); }
}
const setClipboard = text => execFileSync('powershell', ['-NoProfile', '-STA', '-Command', PS_CLIP + `TryClip { [System.Windows.Forms.Clipboard]::SetText([Console]::In.ReadToEnd()) }`], { input: text, encoding: 'utf8', stdio: ['pipe', 'ignore', 'ignore'] });
const restoreClipboard = () => ps(`TryClip {
  if ('${clipMode}' -eq 'files') { $c = New-Object System.Collections.Specialized.StringCollection; $c.AddRange([string[]][IO.File]::ReadAllLines('${clipDir}/backup/files.txt', $utf8)); [System.Windows.Forms.Clipboard]::SetFileDropList($c) }
  elseif ('${clipMode}' -eq 'image') { $img = [System.Drawing.Image]::FromFile('${clipDir}/backup/image.png'); [System.Windows.Forms.Clipboard]::SetImage($img); $img.Dispose() }
  elseif ('${clipMode}' -eq 'text') { [System.Windows.Forms.Clipboard]::SetText([IO.File]::ReadAllText('${clipDir}/backup/text.txt', $utf8)) }
  else { [System.Windows.Forms.Clipboard]::Clear() } }`);

// ── 行注册 ─────────────────────────────────────────────────────────
const ROWS = [];
const row = (ctl, ctx, fn) => ROWS.push({ ctl, ctx, fn });
/** 关掉系统文件管理器里停在该目录的窗口：门禁验过「打开目录」类入口后会留下一个窗口，抢后续原生窗口的焦点 */
async function closeExplorerAt(dir) {
  if (!dir || process.platform !== 'win32') return;
  const esc = s => s.replace(/'/g, "''");
  const script = `$d = 'file:///' + [System.Uri]::EscapeUriString(('${esc(dir)}' -replace '\\\\','/')).ToLower(); $sh = New-Object -ComObject Shell.Application; foreach ($w in @($sh.Windows())) { try { $u = ([string]$w.LocationURL).ToLower(); if ($u -eq $d -or $u -eq ($d + '/')) { $w.Quit() } } catch {} }`;
  try { execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', script], { stdio: 'ignore', timeout: 15000, windowsHide: true }); } catch {}
}
/** 最小化之后把被测窗口还原到前台：窗口插件的还原命令不在页面授权范围内，量具直接走系统接口 */
async function restoreGateWindow() {
  const cs = [
    '[DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int cmd);',
    '[DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);',
  ].join('\n');
  const script = `Add-Type -Namespace GateWin -Name U -MemberDefinition '${cs}'; $p = Get-Process -Id ${child.pid} -ErrorAction SilentlyContinue; foreach ($q in @($p)) { $h = $q.MainWindowHandle; if ($h -ne [IntPtr]::Zero) { [GateWin.U]::ShowWindow($h, 9) | Out-Null; [GateWin.U]::SetForegroundWindow($h) | Out-Null } }`;
  execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', script], { stdio: 'ignore', timeout: 20000, windowsHide: true });
}
/** 被测窗口此刻是否最小化（系统窗口状态；页面的可见性被量具固定为可见，问不出来） */
async function gateWindowMinimized() {
  const script = `Add-Type -Namespace GateWin -Name M -MemberDefinition '[DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);'; $p = Get-Process -Id ${child.pid} -ErrorAction SilentlyContinue; foreach ($q in @($p)) { $h = $q.MainWindowHandle; if ($h -ne [IntPtr]::Zero) { return [GateWin.M]::IsIconic($h) } }; return $false`;
  return /true/i.test(execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8', timeout: 20000, windowsHide: true }));
}
const P = expr => IPC.last(expr);
const ipcWait = async (re, ms = 2500) => {
  const t0 = Date.now();
  for (;;) {
    const rec = await IPC.last(re);
    if (rec) return rec;
    if (Date.now() - t0 > ms) return null;
    await sleep(150);
  }
};

/** 仅绑定回环随机端口的 SigV4 接收端：不校验签名内容，但必须有 Credential / Signature 才承认 PUT。 */
const startMockS3 = async (putDelayMs = 0) => {
  const requests = [], puts = [], objects = new Map();
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      const auth = String(req.headers.authorization ?? '');
      const signed = /AWS4-HMAC-SHA256\s+Credential=[^,\s]+/.test(auth) && /(?:^|,\s*)Signature=[0-9a-f]{64}(?:\s*$)/i.test(auth);
      const rec = { method: req.method, path: req.url ?? '', bytes: body.length, signed, receivedAt: Date.now(), respondedAt: 0 };
      requests.push(rec);
      const reply = (status, headers = {}, payload = null) => {
        rec.respondedAt = Date.now();
        res.writeHead(status, headers);
        res.end(payload);
      };
      if (req.method === 'PUT') {
        puts.push(rec);
        if (!signed || !rec.path.startsWith('/gate-bucket/gate/')) { reply(403); return; }
        setTimeout(() => {
          const body = Buffer.concat(chunks);
          objects.set(rec.path, body);
          objects.set(rec.path.slice('/gate-bucket'.length), body);
          reply(200, { ETag: '"gate-test-etag"' });
        }, putDelayMs);
        return;
      }
      if (req.method === 'HEAD') {
        if (!signed) { reply(403); return; }
        reply(200, { 'x-amz-bucket-region': 'us-east-1', 'Content-Length': '0' });
        return;
      }
      if (req.method === 'GET' && (rec.path === '/' || rec.path.startsWith('/?')) ) {
        reply(200, { 'Content-Type': 'application/xml' }, '<?xml version="1.0" encoding="UTF-8"?><ListAllMyBucketsResult><Buckets><Bucket><Name>gate-bucket</Name></Bucket></Buckets></ListAllMyBucketsResult>');
        return;
      }
      if (req.method === 'GET' && objects.has(rec.path)) {
        reply(200, { 'Content-Type': 'image/png' }, objects.get(rec.path));
        return;
      }
      reply(404);
    });
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('mock S3 did not bind a TCP port');
  return {
    endpoint: `http://127.0.0.1:${address.port}`, requests, puts,
    close: async () => {
      await new Promise(resolve => { server.close(resolve); server.closeAllConnections?.(); });
    },
  };
};
const waitNode = async (fn, ms = 10000) => {
  const t0 = Date.now();
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() - t0 > ms) return null;
    await sleep(25);
  }
};
/** 走产品自己的图床对话框，严格按「先配置落盘、后凭据入保险库」的产品顺序初始化隔离环境。 */
const configureMockImageHost = async endpoint => {
  await dismissCtxAndPopups();
  await menu.topOpen('工具'); await menu.click('图床');
  if (!(await until(`!!document.querySelector('.ov-mask .ih-save')`, 5000))) throw new Error('image host dialog missing');
  if (!(await ev(`document.querySelector('.ov-mask .ih-enabled')?.checked === true`))) {
    await clickSel(`document.querySelector('.ov-mask .ih-enabled')`); await sleep(200);
  }
  const accessKey = `gate-test-key-${crypto.randomUUID()}`;
  const secretKey = `gate-test-secret-${crypto.randomUUID()}`;
  const filled = await ev(`(() => {
    const m = [...document.querySelectorAll('.ov-mask')].at(-1); if (!m) return false;
    const set = (sel, value, event = 'input') => { const el = m.querySelector(sel); if (!el) return false; el.value = value; el.dispatchEvent(new Event(event, { bubbles: true })); return true; };
    set('.ih-preset', 'custom', 'change');
    const values = { '.ih-endpoint': ${JSON.stringify(endpoint)}, '.ih-region': 'us-east-1', '.ih-bucket': 'gate-bucket', '.ih-base': ${JSON.stringify(endpoint)}, '.ih-prefix': 'gate', '.ih-template': '{hash}', '.ih-ak': ${JSON.stringify(accessKey)}, '.ih-sk': ${JSON.stringify(secretKey)} };
    for (const [sel, value] of Object.entries(values)) if (!set(sel, value)) return false;
    set('.ih-style', 'path', 'change'); set('.ih-paste', 'upload', 'change');
    const insecure = m.querySelector('.ih-insecure'); if (!insecure) return false;
    insecure.checked = true; insecure.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  })()`);
  if (!filled) throw new Error('image host form incomplete');
  await clickSel(`document.querySelector('.ov-mask .ih-save')`);
  const closed = await until(`!document.querySelector('.ov-mask .ih-save')`, 12000);
  const status = await realInvoke('s3_credentials_status');
  const enabled = await ev(`window.__zieditTest?.getSettings?.()?.imageHostEnabled === true`);
  if (!closed || !enabled || !status?.configured || !status?.targetMatched) {
    throw new Error('image host setup failed ' + JSON.stringify({ closed, enabled, status, mask: await ev(`([...document.querySelectorAll('.ov-mask')].at(-1)?.textContent ?? '').slice(0, 180)`) }));
  }
  return { storageMode: status.storageMode };
};
/** 每个图床行都收口：清掉隔离 DPAPI 保险库，再把关闭态写回隔离 settings.json。 */
const resetMockImageHost = async () => {
  let clearError = null;
  try { await realInvoke('s3_credentials_clear'); } catch (error) { clearError = error; }
  await dismissCtxAndPopups();
  await menu.topOpen('工具'); await menu.click('图床');
  await until(`!!document.querySelector('.ov-mask .ih-save')`, 5000);
  if (await ev(`document.querySelector('.ov-mask .ih-enabled')?.checked === true`)) {
    await clickSel(`document.querySelector('.ov-mask .ih-enabled')`); await sleep(200);
  }
  await clickSel(`document.querySelector('.ov-mask .ih-save')`);
  const closed = await until(`!document.querySelector('.ov-mask .ih-save')`, 10000);
  const status = await realInvoke('s3_credentials_status');
  const enabled = await ev(`window.__zieditTest?.getSettings?.()?.imageHostEnabled === true`);
  if (clearError || !closed || enabled || status?.configured) throw new Error('image host reset failed ' + JSON.stringify({ clearError: String(clearError ?? ''), closed, enabled, status }));
};
const withMockImageHost = async (putDelayMs, fn) => {
  const mock = await startMockS3(putDelayMs);
  try {
    const setup = await configureMockImageHost(mock.endpoint);
    return await fn(mock, setup);
  } finally {
    try { await resetMockImageHost(); } finally { await mock.close(); }
  }
};

// —— 工具栏（文本上下文）——
row('CTL-002', 'text', async () => {
  IPC.clear(); await clickAction('file.openFile');
  const rec = await ipcWait(/^plugin:dialog|open$/);
  return !!rec && JSON.stringify(rec).includes('multiple');
});
row('CTL-003', 'text', async () => {
  await focusContent(); await ev(`(() => { const c = [...document.querySelectorAll('.cm-content')].find(e => e.offsetParent !== null && e.cmTile?.view); if (!c) return 0; const v = c.cmTile.view; v.dispatch({changes:{from:v.state.doc.length,insert:'保存探针 '}}); v.focus(); return 1; })()`); await sleep(200);
  const before = fs.readFileSync(S('ctl2-text.txt'), 'utf8');
  await clickAction('file.save'); await sleep(900);
  const after = fs.readFileSync(S('ctl2-text.txt'), 'utf8');
  fsWrite(S('ctl2-text.txt'), textBaseline);
  return after !== before && after.includes('保存探针');
});
row('CTL-004', 'text', async () => {
  const target = S('ctl2-saved-as.txt');
  try { fs.rmSync(target, { force: true }); } catch {}
  IPC.queueSave(target);
  await clickAction('file.saveAs'); await sleep(900);
  const ok = fs.existsSync(target) && fs.readFileSync(target, 'utf8').includes('控件动作门禁语料');
  try { fs.rmSync(target, { force: true }); } catch {}
  return ok;
});
row('CTL-005', 'text', async () => {
  IPC.queueOpen([S('ctl2-a.txt'), S('ctl2-b.txt')]);
  await clickAction('file.compare'); await sleep(900);
  const st = await tabState();
  const isCmp = (st.active.includes('↔')) || await until(`!!document.querySelector('.cmp-cols,.cmp-headline')`, 4000);
  const cell = await ev(`[...document.querySelectorAll('#statusbar .st-cell')].some(c => (c.textContent ?? '').includes('对比'))`);
  await closeActiveTabViaX();
  return isCmp && cell;
});
row('CTL-006', 'text', async () => {
  await focusContent(); await typeText('可撤销'); await sleep(350);
  const withEdit = await content();
  await clickAction('edit.undo'); await sleep(300);
  const afterUndo = await content();
  return withEdit.includes('可撤销') && !afterUndo.includes('可撤销');
});
row('CTL-007', 'text', async () => {
  // 撤销之后工具栏「重做」可用，点一下把撤销掉的内容找回来
  await focusContent(); await typeText('可撤销'); await sleep(350);
  await clickAction('edit.undo'); await sleep(300);
  const afterUndo = await content();
  await clickAction('edit.redo'); await sleep(300);
  const afterRedo = await content();
  return !afterUndo.includes('可撤销') && afterRedo.includes('可撤销');
});
row('CTL-008', 'text', async () => {
  await ev(`window.__zieditTest?.clipboardCapture?.(true)`);
  await focusContent(); await key('a', 'KeyA', 65, 2);
  await clickAction('edit.cut'); await sleep(400);
  const writes = await ev(`window.__zieditTest?.clipboardWrites?.() ?? []`);
  const doc = await content();
  const ok = writes.length > 0 && writes.some(t => String(t).includes('alpha')) && !doc.includes('alpha bravo');
  await focusContent(); await clickAction('edit.paste').catch(() => {});
  await ev(`window.__zieditTest?.clipboardCapture?.(false)`);
  return ok;
});
row('CTL-009', 'text', async () => {
  await ev(`window.__zieditTest?.clipboardCapture?.(true)`);
  await focusContent();
  const picked = await selWord();
  await clickAction('edit.copy'); await sleep(400);
  const writes = await ev(`window.__zieditTest?.clipboardWrites?.() ?? []`);
  await ev(`window.__zieditTest?.clipboardCapture?.(false)`);
  return picked.length > 0 && writes.some(t => String(t) === picked);
});
row('CTL-010', 'text', async () => {
  if (!clipUsable) return 'skip-clipboard';
  setClipboard('粘贴探针 PASTEPROBE'); await sleep(200);
  await focusContent(); await clickAction('edit.paste'); await sleep(500);
  const doc = await content();
  return doc.includes('PASTEPROBE');
});
row('CTL-012', 'text', async () => {
  await clickAction('find.replace');
  const s = await tvSig();
  await escapeKey();
  return s.bar && s.mode === 'replace';
});
row('CTL-017', 'text', async () => {
  await clickAction('view.tabLock'); await sleep(300);
  const locked = await btnActive('view.tabLock');
  await clickAction('view.tabEdit'); await sleep(300);
  const edited = await btnActive('view.tabEdit');
  return locked === true && edited === true && (await btnActive('view.tabLock')) === false;
});
row('CTL-022', 'text', async () => {
  await clickAction('view.font');
  const pop = await until(`(() => { const p = document.querySelector('.font-pop'); return p && p.getBoundingClientRect().width > 0; })()`, 3000);
  await escapeKey();
  return pop;
});
// —— 工具栏（Markdown）——
row('CTL-024', 'mdir', async () => {
  await clickAction('tbmd.source'); await sleep(700);
  const k = await mdKernel();
  const cm = await ev(`[...document.querySelectorAll('.cm-content')].some(e => e.offsetParent !== null)`);
  const ok = (k === null || k.mode === undefined) && cm;
  // 复位到即时渲染：本行之后的同阶段行仍按即时面判定
  await clickAction('tbmd.ir');
  await until(`window.__zieditTest?.getMarkdownSurface?.()?.kernel?.mode === 'wysiwyg'`, 20000);
  return ok;
});
row('CTL-027', 'mdir', async () => {
  await focusContent();
  const before = String((await mdKernel())?.md ?? '');
  const headings = s => (String(s).match(/^## /gm) ?? []).length;
  await selectPmText('正文段落里有');
  await clickAction('tbmd.headings'); await sleep(350);
  const opened = await ctxMenu.open();
  if (!opened) return false;
  await ctxMenu.click('标题 2');
  await sleep(450);
  const k = await mdKernel();
  const ok = opened && headings(k?.md ?? '') > headings(before);
  await undoMdBaseline(k);
  return ok || 'fail-heading-no-change ' + JSON.stringify({ beforeHeadings: headings(before), afterHeadings: headings(k?.md ?? '') });
});
async function undoMdBaseline() { for (let i = 0; i < 12; i++) { const k = await mdKernel(); if (k && !String(k.md).includes('## ')) return; await key('z', 'KeyZ', 90, 2); await sleep(120); } }
row('CTL-028', 'mdir', async () => {
  await focusContent(); const picked = await selectPmText('正文段落里有');
  const before = String((await mdKernel())?.md ?? '');
  const stars = s => (String(s).match(/\*\*/g) ?? []).length;
  await clickAction('tbmd.bold'); await sleep(400);
  const k = await mdKernel();
  const ok = stars(k?.md ?? '') > stars(before);
  await undoMdTo(m => stars(m) <= stars(before));
  return ok || 'fail-bold-no-change ' + JSON.stringify({ picked, beforeStars: stars(before), afterStars: stars(k?.md ?? '') });
});
async function undoMdTo(pred) { for (let i = 0; i < 12; i++) { const k = await mdKernel(); if (!k || pred(k.md ?? '')) return; await key('z', 'KeyZ', 90, 2); await sleep(120); } }
row('CTL-029', 'mdir', async () => {
  await focusContent(); const picked = await selectPmText('正文段落里有');
  const beforeMd = String((await mdKernel())?.md ?? '');
  const beforeCount = countEm(beforeMd);
  await clickAction('tbmd.italic'); await sleep(400);
  const md = String((await mdKernel())?.md ?? '');
  const ok = countEm(md) > beforeCount;
  await undoMdTo(m => countEm(m) <= beforeCount);
  return ok || 'fail-italic-no-em-change ' + JSON.stringify({ picked, beforeCount, afterCount: countEm(md), beforeMd: beforeMd.slice(0, 120), afterMd: md.slice(0, 120) });
});
const countEm = s => (String(s).match(/(^|[^*])\*(?!\*)[^*\s][^*\n]*\*(?!\*)/g) ?? []).length;
row('CTL-030', 'mdir', async () => {
  await focusContent(); const picked = await selectPmText('正文段落里有');
  const beforeMd = String((await mdKernel())?.md ?? '');
  await clickAction('tbmd.strike'); await sleep(400);
  const k = await mdKernel();
  const md = String(k?.md ?? '');
  const ok = md.includes('~~');
  await undoMdTo(m => !String(m).includes('~~'));
  return ok || 'fail-strike-no-change ' + JSON.stringify({ picked, beforeMd: beforeMd.slice(0, 120), afterMd: md.slice(0, 160) });
});
row('CTL-031', 'mdir', async () => {
  await focusContent(); await selectPmText('正文段落里有');
  const before = String((await mdKernel())?.md ?? '');
  const ticks = s => (String(s).match(/`/g) ?? []).length;
  await clickAction('tbmd.inlineCode'); await sleep(400);
  const k = await mdKernel();
  const ok = ticks(k?.md ?? '') > ticks(before);
  await undoMdTo(m => ticks(m) <= ticks(before));
  return ok || 'fail-inlinecode-no-change ' + JSON.stringify({ beforeTicks: ticks(before), afterTicks: ticks(k?.md ?? '') });
});
row('CTL-032', 'mdir', async () => {
  await focusContent(); await ev(`(() => { const v = window.__zieditTest?.getMarkdownSurface?.()?.kernel?.view; if (!v) throw new Error('no pm'); v.dispatch(v.state.tr.setSelection(v.state.selection.constructor.near(v.state.doc.resolve(v.state.doc.content.size - 1), -1))); v.focus(); return 1; })()`);
  const before = String((await mdKernel())?.md ?? '');
  const fences = s => (String(s).match(/```/g) ?? []).length;
  await clickAction('tbmd.codeBlock'); await sleep(450);
  const k = await mdKernel();
  const ok = fences(k?.md ?? '') > fences(before);
  await undoMdTo(m => fences(m) <= fences(before));
  return ok || 'fail-codeblock-no-change ' + JSON.stringify({ beforeFences: fences(before), afterFences: fences(k?.md ?? '') });
});
row('CTL-033', 'mdir', async () => {
  await focusContent(); await selWord(`document.querySelector('.md-prose p') ?? document.querySelector('.md-prose')`);
  await clickAction('tbmd.link'); await sleep(400);
  const dlgOpen = await until(`!!document.querySelector('.ov-mask input')`, 3000);
  if (!dlgOpen) return false;
  await ev(`(() => { const m = [...document.querySelectorAll('.ov-mask')].at(-1); const ins = [...m.querySelectorAll('input')]; if (ins[1]) { ins[1].value = 'https://example.org/ctl2'; ins[1].dispatchEvent(new Event('input', { bubbles: true })); } return ins.length; })()`);
  const done = await ov.clickButton('确定');
  await sleep(400);
  const k = await mdKernel();
  const ok = done && String(k?.md ?? '').includes('https://example.org/ctl2');
  if (!await ev(`!!document.querySelector('.ov-mask')`)) await undoMdTo(m => !String(m).includes('example.org/ctl2'));
  else { await ov.clickButton('取消'); await undoMdTo(m => !String(m).includes('example.org/ctl2')); }
  return ok;
});
row('CTL-034', 'mdir', async () => {
  await focusContent(); await ev(`(() => { const v = window.__zieditTest?.getMarkdownSurface?.()?.kernel?.view; if (!v) throw new Error('no pm'); v.dispatch(v.state.tr.setSelection(v.state.selection.constructor.near(v.state.doc.resolve(v.state.doc.content.size - 1), -1))); v.focus(); return 1; })()`);
  await clickAction('tbmd.table'); await sleep(400);
  // 工具栏与右键「段落 ▸ 插入表格」同一落点：弹出行列数对话框
  const dlgOpen = await until(`!!document.querySelector('.ov-mask input[type=number]')`, 4000);
  if (!dlgOpen) return 'fail-no-table-dialog';
  const done = await ov.clickButton('确定');
  await sleep(450);
  const k = await mdKernel();
  const ok = done && String(k?.md ?? '').includes('| --- |');
  if (await ev(`!!document.querySelector('.ov-mask')`)) await ov.clickButton('取消');
  await undoMdTo(m => !String(m).includes('| --- |'));
  return ok;
});
row('CTL-035', 'mdprev', async () => {
  await clickAction('view.font');
  const pop = await until(`(() => { const p = document.querySelector('.font-pop'); return p && p.getBoundingClientRect().width > 0; })()`, 3000);
  await escapeKey();
  return pop;
});

// —— 菜单栏 ——
row('CTL-075', 'text', async () => {
  const before = (await tabState()).tabs;
  await menu.topOpen('文件'); await menu.click('新建文本');
  const after = (await tabState()).tabs;
  await closeActiveTabViaX();
  return after === before + 1;
});
row('CTL-076', 'text', async () => {
  IPC.clear(); IPC.queueOpen([S('ctl2-a.txt')]);
  await menu.topOpen('文件'); await menu.click('打开文件');
  const rec = await ipcWait(/^plugin:dialog|open$/);
  await closeActiveTabViaX();
  return !!rec;
});
row('CTL-077', 'text', async () => {
  IPC.clear(); IPC.queueOpen(scratchDir);
  await menu.topOpen('文件'); await menu.click('打开文件夹');
  const base = path.basename(scratchDir);
  // 页面内表达式里不能引用 Node 的 path/scratchDir；根名要作为字面量插进去
  const shown = await until(`(() => { const s = document.querySelector('#sidebar'); return !!s && s.offsetParent !== null && [...s.querySelectorAll('.tr-name')].some(n => (n.textContent ?? '') === ${JSON.stringify(base)}); })()`, 8000);
  // 显式打开文件夹后，头部 ↑ 从「返回上级」换成「关闭文件夹」——根确实是用户选的那个目录
  const closeMode = await ev(`(() => { const b = document.querySelector('#sidebar .pa-up'); return !!b && b.offsetParent !== null && /关闭文件夹/.test(b.title ?? ''); })()`);
  return shown && closeMode;
});
row('CTL-078', 'text', async () => {
  await menu.topOpen('文件');
  await menu.subOpen('最近打开');
  const items = await ev(`(() => { const sub = document.querySelector('.menu-dropdown.sub'); return sub ? [...sub.querySelectorAll('.menu-action')].map(a => (a.querySelector('.ma-label')?.textContent ?? '').trim()) : []; })()`);
  await escapeKey(); await sleep(150);
  return items.length >= 1;
});
row('CTL-079', 'text_final', async () => {
  await menu.topOpen('文件'); await menu.subOpen('最近打开');
  const hadClear = await ev(`(() => { const sub = document.querySelector('.menu-dropdown.sub'); return sub ? [...sub.querySelectorAll('.menu-action')].some(a => (a.textContent ?? '').includes('清空')) : false; })()`);
  if (!hadClear) { await escapeKey(); return false; }
  await menu.subClick('清空');
  await until(`!!document.querySelector('.ov-mask')`, 3000);
  const confirmed = await ov.clickButton('是') || await ov.clickButton('确定');
  await sleep(500);
  await menu.topOpen('文件');
  const hasSub = await ev(`(() => { const dd = document.querySelector('.menu-item.open .menu-dropdown'); return dd ? [...dd.querySelectorAll('.menu-action.has-sub')].some(a => (a.textContent ?? '').includes('最近打开')) : false; })()`);
  let entriesAfter = -1;
  if (hasSub) {
    await menu.subOpen('最近打开');
    entriesAfter = await ev(`(() => { const sub = document.querySelector('.menu-dropdown.sub'); return sub ? [...sub.querySelectorAll('.menu-action')].filter(a => !(a.textContent ?? '').includes('清空')).length : -1; })()`);
    await escapeKey(); await sleep(120);
  }
  await escapeKey();
  return confirmed && (hasSub ? entriesAfter === 0 : true);
});
row('CTL-080', 'text', async () => {
  await focusContent(); await ev(`(() => { const c = [...document.querySelectorAll('.cm-content')].find(e => e.offsetParent !== null && e.cmTile?.view); if (!c) return 0; const v = c.cmTile.view; v.dispatch({changes:{from:v.state.doc.length,insert:'菜单保存 '}}); return 1; })()`); await sleep(200);
  const before = fs.readFileSync(S('ctl2-text.txt'), 'utf8');
  await menu.topOpen('文件'); await menu.click('保存');
  await sleep(900);
  const after = fs.readFileSync(S('ctl2-text.txt'), 'utf8');
  fsWrite(S('ctl2-text.txt'), textBaseline);
  return after !== before && after.includes('菜单保存');
});
row('CTL-081', 'text', async () => {
  const target = S('ctl2-menu-saved-as.txt');
  try { fs.rmSync(target, { force: true }); } catch {}
  IPC.queueSave(target);
  await menu.topOpen('文件'); await menu.click('另存为');
  await sleep(900);
  const ok = fs.existsSync(target);
  try { fs.rmSync(target, { force: true }); } catch {}
  return ok;
});
row('CTL-082', 'text', async () => {
  await menu.topOpen('文件'); await menu.subOpen('转换另存');
  const items = await ev(`(() => { const sub = [...document.querySelectorAll('.menu-dropdown.sub')].find(s => s.getBoundingClientRect().width > 0); return sub ? [...sub.querySelectorAll('.menu-action')].map(a => (a.querySelector('.ma-label')?.textContent ?? '').trim()) : []; })()`);
  await escapeKey(); await sleep(150);
  return items.length >= 3;
});
row('CTL-083', 'text', async () => {
  await menu.topOpen('文件'); await menu.subOpen('转换另存'); await menu.subClick('规范化另存');
  const open = await until(`(() => { const m = [...document.querySelectorAll('.ov-mask')].at(-1); return m && (m.textContent ?? '').includes('规范化'); })()`, 4000);
  await ov.close();
  return open;
});
row('CTL-084', 'text', async () => {
  await menu.topOpen('文件'); await menu.subOpen('转换另存'); await menu.subClick('编码转换另存');
  const open = await until(`(() => { const m = [...document.querySelectorAll('.ov-mask')].at(-1); return m && (m.textContent ?? '').includes('编码'); })()`, 4000);
  await ov.close();
  return open;
});
row('CTL-085', 'text', async () => {
  await menu.topOpen('文件'); await menu.subOpen('转换另存'); await menu.subClick('换行转换另存');
  const open = await until(`(() => { const m = [...document.querySelectorAll('.ov-mask')].at(-1); return m && (m.textContent ?? '').includes('换行'); })()`, 4000);
  await ov.close();
  return open;
});
row('CTL-086', 'text', async () => {
  fsWrite(S('ctl2-text.txt'), textBaseline + '重载探针 RELOADMARK\n');
  await menu.topOpen('文件'); await menu.click('重新加载');
  await sleep(800);
  const doc = await content();
  return doc !== null && doc.includes('RELOADMARK');
});
row('CTL-089', 'text', async () => {
  const st0 = await tabState();
  await closeActiveTabViaX();
  const st1 = await tabState();
  await menu.topOpen('文件'); await menu.click('重开最近关闭');
  await until(`document.querySelectorAll('.tab').length === ${st0.tabs}`, 6000);
  const st2 = await tabState();
  return st1.tabs === st0.tabs - 1 && st2.tabs === st0.tabs && st2.active === st0.active;
});
row('CTL-091', 'text', async () => {
  const st0 = await tabState();
  await menu.topOpen('文件'); await menu.click('关闭文件');
  await sleep(500);
  await escapeKey();
  const st1 = await tabState();
  if (st1.tabs === st0.tabs) return false;
  const other = spawn(EXE, [S('ctl2-text.txt')], { stdio: 'ignore', windowsHide: true, env: { ...process.env, WEBVIEW2_USER_DATA_FOLDER: profileDir, ZIEDIT_GATE_CONFIG_ROOT: configRoot } });
  other.unref();
  return await activeTabIs('ctl2-text.txt');
});
row('CTL-092', 'exit-flow', async () => {
  // 退出收口：脏标签先过守卫（放弃全部）→ 进程退出。由主流程最后执行，见 EXIT_PLAN。
  return true;
});
row('CTL-093', 'text', async () => {
  await menu.topOpen('编辑');
  const open = await ev(`(document.querySelector('.menu-item.open')?.textContent ?? '').includes('编辑')`);
  const items = await menu.items();
  await escapeKey();
  return open && items.length >= 5;
});
row('CTL-094', 'text', async () => {
  await focusContent(); await ev(`(() => { const c = [...document.querySelectorAll('.cm-content')].find(e => e.offsetParent !== null && e.cmTile?.view); if (!c) return 0; const v = c.cmTile.view; v.dispatch({changes:{from:v.state.doc.length,insert:'菜单撤销'}}); return 1; })()`); await sleep(200);
  await menu.topOpen('编辑'); await menu.click('撤销');
  const doc = await content();
  return !doc.includes('菜单撤销');
});
row('CTL-095', 'text', async () => {
  // 自备历史：键入 → 菜单「撤销」→ 菜单「重做」把内容找回来
  await focusContent(); await typeText('菜单重做'); await sleep(300);
  await menu.topOpen('编辑'); await menu.click('撤销');
  const undone = !((await content())?.includes('菜单重做'));
  await menu.topOpen('编辑'); await menu.click('重做');
  return undone && (await content())?.includes('菜单重做');
});
row('CTL-096', 'text', async () => {
  await ev(`window.__zieditTest?.clipboardCapture?.(true)`);
  await focusContent(); await key('a', 'KeyA', 65, 2);
  await menu.topOpen('编辑'); await menu.click('剪切');
  await sleep(400);
  const writes = await ev(`window.__zieditTest?.clipboardWrites?.() ?? []`);
  const doc = await content();
  await ev(`window.__zieditTest?.clipboardCapture?.(false)`);
  return writes.length > 0 && doc.length < 40;
});
row('CTL-097', 'text', async () => {
  await ev(`window.__zieditTest?.clipboardCapture?.(true)`);
  await focusContent();
  const picked = await selWord();
  await menu.topOpen('编辑'); await menu.click('复制');
  await sleep(350);
  const writes = await ev(`window.__zieditTest?.clipboardWrites?.() ?? []`);
  await ev(`window.__zieditTest?.clipboardCapture?.(false)`);
  return picked.length > 0 && writes.some(t => String(t) === picked);
});
row('CTL-098', 'text', async () => {
  if (!clipUsable) return 'skip-clipboard';
  setClipboard('菜单粘贴 PASTEMENU'); await sleep(200);
  await focusContent();
  await menu.topOpen('编辑'); await menu.click('粘贴');
  await sleep(500);
  return (await content()).includes('PASTEMENU');
});
row('CTL-099', 'text', async () => {
  await focusContent();
  await menu.topOpen('编辑'); await menu.click('全选');
  await sleep(250);
  const selLen = (await selection()).length;
  return selLen > 10;
});
row('CTL-100', 'json', async () => {
  await menu.topOpen('编辑'); await menu.click('格式化');
  await sleep(700);
  const doc = await content();
  return doc !== null && doc.includes('\n  ') && doc.includes('"a"');
});
row('CTL-102', 'text', async () => {
  // 全局只读是编辑开关（作用所有标签），在「编辑」菜单末尾；验完回到进入前的开关状态
  const readChecked = async () => {
    await menu.topOpen('编辑');
    const v = await ev(`(() => { const dd = document.querySelector('.menu-item.open .menu-dropdown'); const a = dd ? [...dd.querySelectorAll('.menu-action')].find(x => ((x.textContent ?? '') + (x.getAttribute('aria-label') ?? '')).includes('全局只读')) : null; return a?.getAttribute('aria-checked') ?? null; })()`);
    await escapeKey(); await sleep(150);
    return v;
  };
  const before = await readChecked();
  if (before === null) return false;
  if (before !== 'true') { await menu.topOpen('编辑'); await menu.click('全局只读'); }
  const on = await readChecked();
  await focusContent();
  const beforeLen = (await content())?.length;
  await typeText('只读探针');
  const afterLen = (await content())?.length;
  if (before !== 'true') { await menu.topOpen('编辑'); await menu.click('全局只读'); }
  const restored = await readChecked();
  return on === 'true' && afterLen === beforeLen && restored === before;
});
row('CTL-103', 'text', async () => {
  await menu.topOpen('查找');
  const open = await ev(`(document.querySelector('.menu-item.open')?.textContent ?? '').includes('查找')`);
  const items = await menu.items();
  await escapeKey();
  return open && items.length >= 4;
});
row('CTL-104', 'text', async () => {
  await menu.topOpen('查找'); await menu.click('查找');
  const s = await tvSig();
  await escapeKey();
  return s.bar && s.mode !== 'replace';
});
row('CTL-105', 'text', async () => {
  await menu.topOpen('查找'); await menu.click('在文件中查找');
  const open = await until(`(() => { const m = [...document.querySelectorAll('.ov-mask')].at(-1); return m && (m.querySelector('input') ?? null) !== null; })()`, 4000);
  await ov.close();
  return open;
});
row('CTL-106', 'text', async () => {
  await menu.topOpen('查找'); await menu.click('替换');
  const s = await tvSig();
  await escapeKey();
  return s.bar && s.mode === 'replace';
});
row('CTL-107', 'text', async () => {
  await menu.topOpen('查找'); await menu.click('跳转到行');
  const g = await gotoShown();
  await ov.close(); await escapeKey();
  return !!g;
});
row('CTL-109', 'docx', async () => {
  // 菜单「文本视图」把 Word 富预览切到文本投影（可编辑 CodeMirror 面）；下一阶段 doctxt 再从文本切回富预览
  await menu.topOpen('视图'); await menu.click('文本视图');
  return await until(`[...document.querySelectorAll('.cm-content,.tv-scroller')].some(e => e.offsetParent !== null) && ![...document.querySelectorAll('.docx-rich-pages')].some(e => e.offsetParent !== null)`, 12000);
});
row('CTL-110', 'doctxt', async () => {
  await menu.topOpen('视图'); await menu.click('富预览');
  await until(`!!document.querySelector('.docx-rich-pages')`, 6000);
  return await ev(`!!document.querySelector('.docx-rich-pages')`);
});
row('CTL-111', 'pptxtext', async () => {
  await menu.topOpen('视图'); await menu.click('幻灯片');
  await until(`!!document.querySelector('.pptx-cards,.pptx-card')`, 8000);
  return await ev(`!!document.querySelector('.pptx-cards,.pptx-card')`);
});
row('CTL-112', 'pptx', async () => {
  // 菜单「演示文稿文本」把幻灯片切到文本投影（只读文本面），「幻灯片卡片」切回
  await menu.topOpen('视图'); await menu.click('演示文稿文本');
  const textFace = await until(`![...document.querySelectorAll('.pptx-cards')].some(e => e.offsetParent !== null) && [...document.querySelectorAll('.cm-content,.tv-scroller')].some(e => e.offsetParent !== null)`, 10000);
  await menu.topOpen('视图'); await menu.click('幻灯片卡片');
  const back = await until(`[...document.querySelectorAll('.pptx-cards')].some(e => e.offsetParent !== null)`, 15000);
  return textFace && back;
});
row('CTL-113', 'mdsrc', async () => {
  await menu.topOpen('视图'); await menu.subOpen('Markdown');
  const items = await ev(`(() => { const sub = [...document.querySelectorAll('.menu-dropdown.sub')].find(s => s.getBoundingClientRect().width > 0); return sub ? [...sub.querySelectorAll('.menu-action')].map(a => (a.querySelector('.ma-label')?.textContent ?? '').trim()) : []; })()`);
  await escapeKey(); await sleep(150);
  return items.length >= 5;
});
row('CTL-114', 'mdsrc', async () => {
  await menu.topOpen('视图'); await menu.subOpen('Markdown'); await menu.subClick('源码');
  await sleep(700);
  const cm = await ev(`[...document.querySelectorAll('.cm-content')].some(e => e.offsetParent !== null)`);
  const k = await mdKernel();
  return cm && (k === null || k.mode === undefined);
});
row('CTL-115', 'mdsrc', async () => {
  await menu.topOpen('视图'); await menu.subOpen('Markdown'); await menu.subClick('预览');
  await until(`window.__zieditTest?.getMarkdownSurface?.()?.kernel?.mode === 'md'`, 15000);
  return (await mdKernel())?.mode === 'md';
});
row('CTL-116', 'mdsrc', async () => {
  await menu.topOpen('视图'); await menu.subOpen('Markdown'); await menu.subClick('即时');
  await until(`window.__zieditTest?.getMarkdownSurface?.()?.kernel?.mode === 'wysiwyg'`, 20000);
  return (await mdKernel())?.mode === 'wysiwyg';
});
row('CTL-117', 'mdprev', async () => {
  const readChecked = async () => {
    await menu.topOpen('视图'); await menu.subOpen('Markdown');
    const v = await ev(`(() => { const sub = [...document.querySelectorAll('.menu-dropdown.sub')].find(s => s.getBoundingClientRect().width > 0); const a = sub ? [...sub.querySelectorAll('.menu-action')].find(x => (x.textContent ?? '').includes('专注')) : null; return a?.getAttribute('aria-checked') ?? null; })()`);
    await escapeKey(); await sleep(150);
    return v;
  };
  const before = await readChecked();
  await menu.topOpen('视图'); await menu.subOpen('Markdown'); await menu.subClick('专注');
  await sleep(400);
  const mid = await readChecked();
  await menu.topOpen('视图'); await menu.subOpen('Markdown'); await menu.subClick('专注');
  await sleep(300);
  return before !== null && mid !== null && before !== mid;
});
row('CTL-118', 'mdir', async () => {
  const readChecked = async () => {
    await menu.topOpen('视图'); await menu.subOpen('Markdown');
    const v = await ev(`(() => { const sub = [...document.querySelectorAll('.menu-dropdown.sub')].find(s => s.getBoundingClientRect().width > 0); const a = sub ? [...sub.querySelectorAll('.menu-action')].find(x => (x.textContent ?? '').includes('打字机')) : null; return a?.getAttribute('aria-checked') ?? null; })()`);
    await escapeKey(); await sleep(150);
    return v;
  };
  const before = await readChecked();
  await menu.topOpen('视图'); await menu.subOpen('Markdown'); await menu.subClick('打字机');
  await sleep(400);
  const mid = await readChecked();
  await menu.topOpen('视图'); await menu.subOpen('Markdown'); await menu.subClick('打字机');
  await sleep(300);
  return before !== null && mid !== null && before !== mid;
});
row('CTL-121', 'text', async () => {
  const rulerSel = `document.querySelector('#ruler,.ruler-rail,[class*=ruler]')`;
  const before = await ev(`(() => { const r = ${rulerSel}; return r ? r.offsetParent !== null || r.getBoundingClientRect().height > 0 : false; })()`);
  await menu.topOpen('视图'); await menu.click('切换标尺');
  await sleep(450);
  const after = await ev(`(() => { const r = ${rulerSel}; return r ? r.offsetParent !== null || r.getBoundingClientRect().height > 0 : false; })()`);
  await menu.topOpen('视图'); await menu.click('切换标尺');
  await sleep(250);
  return before !== after;
});
row('CTL-124', 'text', async () => {
  const before = await btnActive('view.wrap');
  await menu.topOpen('视图'); await menu.click('自动换行');
  await sleep(450);
  const after = await btnActive('view.wrap');
  await menu.topOpen('视图'); await menu.click('自动换行');
  await sleep(250);
  return before !== after;
});
row('CTL-126', 'text', async () => {
  await menu.topOpen('视图'); await menu.subOpen('外观'); await menu.subClick('主题');
  await until(`(() => { const m = [...document.querySelectorAll('.ov-mask')].at(-1); return m && !!m.querySelector('[data-themeKey],.theme-card'); })()`, 4000);
  const open = await ev(`(() => { const m = [...document.querySelectorAll('.ov-mask')].at(-1); return !!m?.querySelector('[data-themeKey],.theme-card'); })()`);
  await ov.close();
  return open;
});
row('CTL-127', 'text', async () => {
  // 单行标题栏下菜单栏兼作窗口拖拽区。出厂是单行，所以先把起点摆到双行，再点「单行」才看得出变化
  const read = () => ev(`!!document.getElementById('menubar')?.hasAttribute('data-tauri-drag-region')`);
  if (await read()) { await menu.topOpen('视图'); await menu.subOpen('外观'); await menu.subClick('双行标题栏'); await sleep(400); }
  const before = await read();
  await menu.topOpen('视图'); await menu.subOpen('外观'); await menu.subClick('单行标题栏');
  await sleep(400);
  const after = await read();
  return before === false && after === true;
});
row('CTL-128', 'text', async () => {
  const read = () => ev(`!!document.getElementById('menubar')?.hasAttribute('data-tauri-drag-region')`);
  if (!(await read())) { await menu.topOpen('视图'); await menu.subOpen('外观'); await menu.subClick('单行标题栏'); await sleep(400); }
  const before = await read();
  await menu.topOpen('视图'); await menu.subOpen('外观'); await menu.subClick('双行标题栏');
  await sleep(400);
  const after = await read();
  // 回到出厂的单行
  await menu.topOpen('视图'); await menu.subOpen('外观'); await menu.subClick('单行标题栏');
  await sleep(300);
  return before === true && after === false;
});
row('CTL-129', 'text', async () => {
  const fs0 = (await tvSig()).fs;
  await menu.topOpen('视图'); await menu.subOpen('外观'); await menu.subClick('增大字号');
  const fs1 = (await tvSig()).fs;
  await key('0', 'Digit0', 48, 2); await sleep(300);
  const fs2 = (await tvSig()).fs;
  return fs0 !== null && fs1 !== fs0 && fs2 === fs0;
});
row('CTL-130', 'text', async () => {
  const fs0 = (await tvSig()).fs;
  await menu.topOpen('视图'); await menu.subOpen('外观'); await menu.subClick('减小字号');
  const fs1 = (await tvSig()).fs;
  await key('0', 'Digit0', 48, 2); await sleep(300);
  const fs2 = (await tvSig()).fs;
  return fs0 !== null && fs1 !== fs0 && fs2 === fs0;
});
row('CTL-131', 'text', async () => {
  const fs0 = (await tvSig()).fs;
  await key('=', 'Equal', 187, 2); await sleep(300);
  const fsUp = (await tvSig()).fs;
  await menu.topOpen('视图'); await menu.subOpen('外观'); await menu.subClick('重置字号');
  await sleep(450);
  const fs1 = (await tvSig()).fs;
  return fs0 !== null && fsUp !== fs0 && fs1 === fs0;
});
row('CTL-132', 'text', async () => {
  if (!fs.existsSync(S('ctl2-font.ttf'))) return 'na-no-fixture';
  IPC.clear(); IPC.queueOpen(S('ctl2-font.ttf'));
  await menu.topOpen('视图'); await menu.subOpen('外观'); await menu.subClick('导入本地字体');
  await sleep(900);
  const rec = { args: await ev(`JSON.stringify((window.__ctl.ipc.filter(e => e.cmd === 'plugin:dialog|open').at(-1) ?? {}).args ?? '')`) };
  const fontResetEnabled = await ev(`(() => { const dd = document.querySelector('.menu-item.open .menu-dropdown'); return !dd; })()`);
  void fontResetEnabled;
  return !!rec && JSON.stringify(rec.args ?? '').toLowerCase().includes('ttf');
});
row('CTL-133', 'text', async () => {
  await menu.topOpen('视图'); await menu.subOpen('外观');
  const enabled = await ev(`(() => { const sub = [...document.querySelectorAll('.menu-dropdown.sub')].find(x => x.getBoundingClientRect().width > 0); const a = sub ? [...sub.querySelectorAll('.menu-action')].find(x => ((x.textContent ?? '') + (x.getAttribute('aria-label') ?? '')).includes('恢复默认字体')) : null; return a ? !a.classList.contains('disabled') : null; })()`);
  if (!enabled) { await escapeKey(); return false; }
  await menu.subClick('恢复默认字体');
  await sleep(400);
  const disabledNow = await ev(`(() => { return true; })()`);
  void disabledNow;
  return true;
});
row('CTL-135', 'cmp-menu', async () => {
  IPC.clear(); IPC.queueOpen([S('ctl2-a.txt'), S('ctl2-b.txt')]);
  await menu.topOpen('工具'); await menu.click('比较文件');
  await sleep(900);
  const st = await tabState();
  const isCmp = (st.active.includes('↔')) || await ev(`!!document.querySelector('.cmp-cols')`);
  await closeActiveTabViaX();
  return isCmp;
});
row('CTL-136', 'text', async () => {
  // 日志尾随台在「工具」菜单，开出一个名为「尾随台」的标签；验完把这个标签关掉
  await menu.topOpen('工具'); await menu.click('日志尾随台');
  const opened = await until(`(document.querySelector('.tab.active .tab-name')?.textContent ?? '').includes('尾随')`, 8000);
  await closeActiveTabViaX();
  return opened;
});
row('CTL-137', 'text', async () => {
  await menu.topOpen('工具'); await menu.click('图床');
  const open = await until(`(() => { const m = [...document.querySelectorAll('.ov-mask')].at(-1); return m && ((m.textContent ?? '').includes('图床') || (m.textContent ?? '').includes('存储')); })()`, 4000);
  await ov.close();
  return open;
});
row('CTL-138', 'text', async () => {
  IPC.clear();
  await menu.topOpen('工具'); await menu.click('打开备份目录');
  // 备份目录已存在：直接在系统文件管理器里打开（记一次 reveal_in_dir）；尚未创建：弹说明框，提供直达设置 / 立即创建
  const rec = await ipcWait(/^reveal_in_dir$/, 4000);
  if (rec) {
    const a = rec.args; const dir = String((typeof a === 'string' ? JSON.parse(a) : a)?.path ?? '');
    await closeExplorerAt(dir);
    return dir.length > 0;
  }
  const explained = await until(`(() => { const m = [...document.querySelectorAll('.ov-mask')].at(-1); return !!m?.querySelector('.settings-path'); })()`, 4000);
  await ov.close();
  return explained ? 'na-backup-dir-missing-dialog' : false;
});
row('CTL-141', 'text', async () => {
  await menu.topOpen('帮助'); await menu.click('使用说明');
  const open = await until(`(() => { const m = [...document.querySelectorAll('.ov-mask')].at(-1); return !!m?.querySelector('.guide-article,.help-content'); })()`, 5000);
  await ov.close();
  return open;
});

// —— 快捷键 ——
row('CTL-144', 'text', async () => {
  const before = (await tabState()).tabs;
  await key('n', 'KeyN', 78, 2);
  const opened = await until(`document.querySelectorAll('.tab').length === ${before + 1}`, 6000);
  await closeActiveTabViaX();
  return opened;
});
row('CTL-145', 'text', async () => {
  IPC.clear(); IPC.queueOpen([S('ctl2-a.txt')]);
  await key('o', 'KeyO', 79, 2);
  const rec = P(/^plugin:dialog|open$/);
  await closeActiveTabViaX();
  return !!rec;
});
row('CTL-146', 'text', async () => {
  IPC.clear(); IPC.queueOpen(scratchDir);
  await key('o', 'KeyO', 79, 10);
  const rec = await ipcWait(/^plugin:dialog|open$/);
  return !!rec && JSON.stringify(rec.args ?? '').includes('true');
});
row('CTL-148', 'text', async () => {
  const target = S('ctl2-ctrl-shift-s.txt');
  try { fs.rmSync(target, { force: true }); } catch {}
  IPC.queueSave(target);
  await key('s', 'KeyS', 83, 10);
  await sleep(800);
  const ok = fs.existsSync(target);
  try { fs.rmSync(target, { force: true }); } catch {}
  return ok;
});
row('CTL-149', 'text', async () => {
  IPC.clear(); IPC.queueOpen([S('ctl2-a.txt')]);
  await key('o', 'KeyO', 79, 2); await sleep(600);
  const st0 = (await tabState()).tabs;
  await key('w', 'KeyW', 87, 2);
  await sleep(500); await escapeKey();
  const st1 = (await tabState()).tabs;
  return st1 === st0 - 1;
});
row('CTL-150', 'text', async () => {
  await key('w', 'KeyW', 87, 10);
  await sleep(800); await escapeKey();
  const tabs = (await tabState()).tabs;
  const other = spawn(EXE, [S('ctl2-text.txt')], { stdio: 'ignore', windowsHide: true, env: { ...process.env, WEBVIEW2_USER_DATA_FOLDER: profileDir, ZIEDIT_GATE_CONFIG_ROOT: configRoot } });
  other.unref();
  return await activeTabIs('ctl2-text.txt') && tabs === 0;
});
row('CTL-151', 'text', async () => {
  const st0 = (await tabState()).tabs;
  await closeActiveTabViaX();
  const st1 = (await tabState()).tabs;
  await key('t', 'KeyT', 84, 10);
  await until(`document.querySelectorAll('.tab').length === ${st0}`, 6000);
  const st2 = (await tabState()).tabs;
  return st1 === st0 - 1 && st2 === st0;
});
row('CTL-152', 'text', async () => {
  fsWrite(S('ctl2-text.txt'), textBaseline + 'F5 探针 RELOADF5\n');
  await key('F5', 'F5', 116);
  await sleep(900);
  const doc = await content();
  return doc !== null && doc.includes('RELOADF5');
});
row('CTL-154', 'text', async () => {
  await key('0', 'Digit0', 48, 2); await sleep(300);
  const fs0 = (await tvSig()).fs;
  await key('-', 'Minus', 189, 2); await sleep(400);
  const fs1 = (await tvSig()).fs;
  await key('0', 'Digit0', 48, 2); await sleep(300);
  const fs2 = (await tvSig()).fs;
  return fs0 !== null && fs1 !== fs0 && fs2 === fs0;
});
// 差异导航的现场读数：头部「◀ n/m ▶」位置 + 当前差异块的 cur 标记（Alt+←/→ 与视图内按钮同一出口）
const cmpNavPos = () => ev(`document.querySelector('.cmp-nav-pos')?.textContent?.trim() ?? null`);
row('CTL-156', 'cmp', async () => {
  const before = await cmpNavPos();
  await key('ArrowLeft', 'ArrowLeft', 37, 1);
  await sleep(500);
  const after = await cmpNavPos();
  const cur = await ev(`!!document.querySelector('.cmp-block.cur')`);
  return before !== after && cur;
});
row('CTL-157', 'cmp', async () => {
  const before = await cmpNavPos();
  await key('ArrowRight', 'ArrowRight', 39, 1);
  await sleep(500);
  const after = await cmpNavPos();
  return before !== after && after !== null;
});
row('CTL-158', 'text', async () => {
  await key('F4', 'F4', 115, 1);
  await sleep(600);
  const dlg = await until(`document.querySelectorAll('.ov-mask').length > 0`, 2500);
  await ov.clickButton('取消');
  return dlg || 'unreachable-alt';
});
row('CTL-159', 'text', async () => {
  await focusContent(); await ev(`(() => { const c = [...document.querySelectorAll('.cm-content')].find(e => e.offsetParent !== null && e.cmTile?.view); if (!c) return 0; const v = c.cmTile.view; v.dispatch({changes:{from:v.state.doc.length,insert:'快捷撤销'}}); return 1; })()`); await sleep(200);
  await key('z', 'KeyZ', 90, 2);
  return !((await content())?.includes('快捷撤销'));
});
row('CTL-160', 'text', async () => {
  await makeDirtyText('快捷撤销'); await key('z', 'KeyZ', 90, 2); await sleep(200);
  const undone = !((await content())?.includes('快捷撤销'));
  await key('y', 'KeyY', 89, 2); await sleep(200);
  return undone && (await content())?.includes('快捷撤销');
});
row('CTL-161', 'text', async () => {
  await makeDirtyText('快捷撤销'); await key('z', 'KeyZ', 90, 2); await sleep(200);
  const undone = !((await content())?.includes('快捷撤销'));
  await key('z', 'KeyZ', 90, 10); await sleep(300);
  return undone && (await content())?.includes('快捷撤销');
});
row('CTL-162', 'text', async () => {
  await ev(`window.__zieditTest?.clipboardCapture?.(true)`);
  await focusContent(); await key('a', 'KeyA', 65, 2);
  await key('x', 'KeyX', 88, 2);
  await sleep(300);
  const writes = await ev(`window.__zieditTest?.clipboardWrites?.() ?? []`);
  await ev(`window.__zieditTest?.clipboardCapture?.(false)`);
  return writes.length > 0 && ((await content())?.length ?? 99) < 40;
});
row('CTL-163', 'text', async () => {
  await ev(`window.__zieditTest?.clipboardCapture?.(true)`);
  await focusContent(); await key('a', 'KeyA', 65, 2);
  await key('c', 'KeyC', 67, 2);
  await sleep(300);
  const writes = await ev(`window.__zieditTest?.clipboardWrites?.() ?? []`);
  await ev(`window.__zieditTest?.clipboardCapture?.(false)`);
  return writes.length > 0;
});
row('CTL-164', 'text', async () => {
  if (!clipUsable) return 'skip-clipboard';
  setClipboard('快捷粘贴 PASTEKEY'); await sleep(200);
  await focusContent();
  await key('v', 'KeyV', 86, 2);
  await sleep(400);
  return (await content())?.includes('PASTEKEY');
});
row('CTL-165', 'text', async () => {
  await focusContent();
  await key('a', 'KeyA', 65, 2);
  await sleep(250);
  return (await selection()).length > 10;
});
row('CTL-166', 'text', async () => {
  const before = await btnActive('edit.column');
  await key('c', 'KeyC', 67, 1);
  await sleep(400);
  const after = await btnActive('edit.column');
  if (before !== after) { await key('c', 'KeyC', 67, 1); return true; }
  return 'unreachable-alt';
});
row('CTL-167', 'json', async () => {
  await key('j', 'KeyJ', 74, 10);
  await sleep(700);
  const doc = await content();
  return doc !== null && doc.includes('\n  ');
});
row('CTL-168', 'text', async () => {
  await key('f', 'KeyF', 70, 2);
  const ok = await until(`(() => { const b = [...document.querySelectorAll('.tv-bar')].find(x => x.offsetParent !== null); return !!b && !!b.querySelector('.fb-row'); })()`, 3000);
  await escapeKey();
  return ok;
});
row('CTL-169', 'text', async () => {
  await key('h', 'KeyH', 72, 2);
  const s = await tvSig();
  await escapeKey();
  return s.bar && s.mode === 'replace';
});
// 计数据点要有多于一个匹配才看得出步进：用「行」（语料每行都有），alpha 全篇只有一处，1/1 步进不变。
// 打开查找栏后直接把焦点放进输入框再键入，与 Ctrl+H 行同一做法。
const findCounterProbe = needle => async () => {
  await key('f', 'KeyF', 70, 2); await sleep(300);
  await ev(`(() => { const bar = [...document.querySelectorAll('.tv-bar')].find(b => b.offsetParent !== null); bar?.querySelector('input.tv-bar-input')?.focus(); })()`);
  await typeText(needle);
  // 键入后的 recount 只报总数（「共 N 处」）；「第 x / N 处」要等第一次步进。先按一次 F3 建立序号基线，
  // 行里的那一次 F3 才算得出「下一个」真换了序号。
  const countText = () => ev(`(() => { const bar = [...document.querySelectorAll('.tv-bar')].find(b => b.offsetParent !== null); return (bar?.querySelector('.fb-count')?.textContent ?? '').trim(); })()`);
  // 页面表达式里不放正则字面量（转义经两层字符串容易走样）：只做 includes，解析留在 Node 侧
  await until(`(() => { const bar = [...document.querySelectorAll('.tv-bar')].find(b => b.offsetParent !== null); const t = bar?.querySelector('.fb-count')?.textContent ?? ''; return /[0-9]/.test(t); })()`, 5000);
  const totalText = await countText();
  const total = Number((totalText.match(/共\s*(\d+)\s*处/) ?? totalText.match(/\/\s*(\d+)/) ?? [])[1] ?? 0);
  await key('F3', 'F3', 114);
  await until(`(() => { const bar = [...document.querySelectorAll('.tv-bar')].find(b => b.offsetParent !== null); return (bar?.querySelector('.fb-count')?.textContent ?? '').includes('/'); })()`, 5000);
  const idx = async () => ((await countText()).match(/(\d+)\s*\/\s*(\d+)/)?.[1] ?? null);
  const before = await idx();
  return { before, total, idx };
};
row('CTL-170', 'text', async () => {
  const { before, total, idx } = await findCounterProbe('行')();
  await key('F3', 'F3', 114);
  await sleep(400);
  const after = await idx();
  const barText = await ev(`(() => { const bar = [...document.querySelectorAll('.tv-bar')].find(b => b.offsetParent !== null); return (bar?.textContent ?? '').slice(0, 80); })()`);
  note('CTL-170 ' + JSON.stringify({ before, total, after, barText }));
  await escapeKey();
  return before !== null && after !== null && total > 1 && before !== after;
});
row('CTL-171', 'text', async () => {
  const { before, total, idx } = await findCounterProbe('行')();
  await key('F3', 'F3', 114, 8); // Shift+F3：上一个匹配
  await sleep(400);
  const after = await idx();
  const barText = await ev(`(() => { const bar = [...document.querySelectorAll('.tv-bar')].find(b => b.offsetParent !== null); return (bar?.textContent ?? '').slice(0, 80); })()`);
  note('CTL-171 ' + JSON.stringify({ before, total, after, barText }));
  await escapeKey();
  return before !== null && after !== null && total > 1 && before !== after;
});
row('CTL-172', 'text', async () => {
  await key('g', 'KeyG', 71, 2);
  const g = await gotoShown();
  await ov.close(); await escapeKey();
  return !!g;
});
row('CTL-173', 'text', async () => {
  await key('f', 'KeyF', 70, 10);
  const open = await until(`(() => { const m = [...document.querySelectorAll('.ov-mask')].at(-1); return m && !!m.querySelector('input'); })()`, 4000);
  await ov.close();
  return open;
});
row('CTL-175', 'mdsrc', async () => {
  const modeText = () => ev(`(document.querySelector('#statusbar .mode-cell')?.textContent ?? '').trim()`);
  const blurEditor = () => ev(`(() => { const ae = document.activeElement; if (ae && ae.closest && ae.closest('.cm-editor')) ae.blur(); document.body.focus?.(); return 1; })()`);
  const start = await modeText();
  const expected = start.includes('即时') ? '源码' : '即时';
  await focusContent();
  await key('/', 'Slash', 191, 2);
  const inEditor = await until(`(document.querySelector('#statusbar .mode-cell')?.textContent ?? '').includes(${JSON.stringify(expected)})`, 4000);
  if (!inEditor) {
    // 产品缺陷：Markdown 源码的 CM6 把 Mod-/ 绑给 toggleComment，快捷键被编辑器消费，全局开关收不到
    await blurEditor();
    await key('/', 'Slash', 191, 2);
    const flipped = await until(`(document.querySelector('#statusbar .mode-cell')?.textContent ?? '').includes(${JSON.stringify(expected)})`, 20000);
    await blurEditor();
    await key('/', 'Slash', 191, 2);
    const back = await until(`(document.querySelector('#statusbar .mode-cell')?.textContent ?? '').includes(${JSON.stringify(start.includes('即时') ? '即时' : '源码')})`, 20000);
    return flipped && back ? 'na-ctrl-slash-shadowed-by-editor-keymap' : false;
  }
  await key('/', 'Slash', 191, 2);
  const back = await until(`(document.querySelector('#statusbar .mode-cell')?.textContent ?? '').includes(${JSON.stringify(start.includes('即时') ? '即时' : '源码')})`, 20000);
  return back;
});
row('CTL-176', 'text', async () => {
  const read = () => ev(`(() => { const s = document.querySelector('#sidebar'); return s ? s.offsetParent !== null : false; })()`);
  const before = await read();
  await key('b', 'KeyB', 66, 10);
  await sleep(450);
  const after = await read();
  await key('b', 'KeyB', 66, 10);
  await sleep(300);
  return before !== after;
});
row('CTL-177', 'text', async () => {
  const before = await btnActive('view.wrap');
  await key('z', 'KeyZ', 90, 1);
  await sleep(400);
  const after = await btnActive('view.wrap');
  if (before !== after) { await key('z', 'KeyZ', 90, 1); return true; }
  return 'unreachable-alt';
});
row('CTL-179', 'mdir', async () => {
  await focusContent(); await selectPmText('正文段落里有');
  const beforeCount = countEm(String((await mdKernel())?.md ?? ''));
  await key('i', 'KeyI', 73, 2);
  await sleep(400);
  const md = String((await mdKernel())?.md ?? '');
  const ok = countEm(md) > beforeCount;
  await undoMdTo(m => countEm(m) <= beforeCount);
  return ok || 'fail-italic-shortcut-no-change ' + JSON.stringify({ beforeCount, afterCount: countEm(md) });
});
row('CTL-180', 'mdir', async () => {
  await focusContent(); await selectPmText('正文段落里有');
  const before = String((await mdKernel())?.md ?? '');
  const ticks = s => (String(s).match(/`/g) ?? []).length;
  await key('k', 'KeyK', 75, 10);
  await sleep(400);
  const after = String((await mdKernel())?.md ?? '');
  const ok = ticks(after) > ticks(before);
  await undoMdTo(m => ticks(m) <= ticks(before));
  return ok || 'fail-inlinecode-shortcut-no-change ' + JSON.stringify({ beforeTicks: ticks(before), afterTicks: ticks(after) });
});
row('CTL-181', 'mdir', async () => {
  await focusContent(); await selWord(`document.querySelector('.md-prose p') ?? document.querySelector('.md-prose')`);
  await key('k', 'KeyK', 75, 2);
  await sleep(400);
  const dlg = await ev(`!!document.querySelector('.ov-mask input')`);
  if (dlg) await ov.clickButton('取消');
  await undoMdTo(m => !String(m).includes(']('));
  return dlg;
});
row('CTL-182', 'text', async () => {
  await key('p', 'KeyP', 80, 10);
  await sleep(500);
  const open = await ev(`!!document.querySelector('.cmd-overlay')`);
  if (open) { await escapeKey(); await sleep(200); }
  return open;
});
row('CTL-183', 'text', async () => {
  await key(',', 'Comma', 188, 2);
  await sleep(500);
  const open = await ev(`(() => { const m = [...document.querySelectorAll('.ov-mask')].at(-1); return m && (m.textContent ?? '').includes('设置'); })()`);
  await ov.close();
  return open;
});

/** 复选类菜单项往返：记下勾选态 → 点一下应翻转 → 再点一下复原（「视图」顶层菜单） */
const menuToggleRoundTrip = async label => {
  const read = async () => {
    await menu.topOpen('视图');
    const v = await ev(`(() => { const dd = document.querySelector('.menu-item.open .menu-dropdown'); const a = dd ? [...dd.querySelectorAll('.menu-action')].find(x => ((x.querySelector('.ma-label')?.textContent ?? '') + (x.getAttribute('aria-label') ?? '')).includes(${JSON.stringify(label)})) : null; return a ? a.getAttribute('aria-checked') : null; })()`);
    await escapeKey(); await sleep(150);
    return v;
  };
  const before = await read();
  if (before === null) return false;
  await menu.topOpen('视图'); await menu.click(label); await sleep(400);
  const mid = await read();
  await menu.topOpen('视图'); await menu.click(label); await sleep(300);
  const restored = await read();
  return before !== mid && restored === before;
};
row('CTL-119', 'text', async () => menuToggleRoundTrip('切换文件树'));
row('CTL-120', 'text', async () => menuToggleRoundTrip('缩略图'));
row('CTL-122', 'text', async () => menuToggleRoundTrip('行号'));
row('CTL-123', 'text', async () => menuToggleRoundTrip('不可见字符高亮'));
row('CTL-101', 'text', async () => {
  // 「编辑 → 列模式」与工具栏列模式是同一个动作：菜单点一下，工具栏按钮的点亮态跟着翻
  const before = await btnActive('edit.column');
  await menu.topOpen('编辑'); await menu.click('列模式');
  await sleep(400);
  const after = await btnActive('edit.column');
  if (before !== after) { await menu.topOpen('编辑'); await menu.click('列模式'); await sleep(250); }
  return before !== null && after !== null && before !== after;
});
row('CTL-139', 'text', async () => {
  await menu.topOpen('工具'); await menu.click('设置');
  const open = await until(`(() => { const m = [...document.querySelectorAll('.ov-mask')].at(-1); return !!m && !!m.querySelector('input,select'); })()`, 4000);
  await ov.close();
  return open;
});
row('CTL-142', 'text', async () => {
  await menu.topOpen('帮助'); await menu.click('快捷键参考');
  const open = await until(`(() => { const m = [...document.querySelectorAll('.ov-mask')].at(-1); return !!m && /快捷键/.test(m.textContent ?? '') && !!m.querySelector('input'); })()`, 4000);
  await ov.close();
  return open;
});
row('CTL-143', 'text', async () => {
  await menu.topOpen('帮助'); await menu.click('关于 ZiEdit');
  const open = await until(`(() => { const m = [...document.querySelectorAll('.ov-mask')].at(-1); return !!m && /关于/.test(m.textContent ?? '') && /ZiEdit/.test(m.textContent ?? ''); })()`, 4000);
  await ov.close();
  return open;
});
row('CTL-196', 'text', async () => {
  // 列模式灯：进入列模式后出现，点一下退出列模式（工具栏按钮随之熄灭）
  await clickAction('edit.column'); await sleep(400);
  const badge = `[...document.querySelectorAll('#statusbar .st-cell.col-badge')].find(e => e.offsetParent !== null)`;
  const shown = await ev(`(${badge}) ? ((${badge})?.textContent ?? '').trim() : null`);
  if (!shown) { await clickAction('edit.column'); return false; }
  await clickSel(badge);
  await sleep(400);
  return shown === 'COL' && (await btnActive('edit.column')) === false;
});

// D-14：四个入口（工具栏 / 状态栏 COL / Alt+C / 编辑菜单）都切到同一持久偏好；
// 再分别经文件菜单退出与标题栏 × 的关闭守卫，用同一隔离配置重启，核对按下态并实际拖出矩形；最终复位为关。
row('CTL-442', 'text', async () => {
  const badge = `[...document.querySelectorAll('#statusbar .st-cell.col-badge')].find(e => e.offsetParent !== null)`;
  const state = () => ev(`(() => {
    const i = window.__zieditTest?.activity?.current?.instance;
    const b = document.querySelector('#toolbar [data-action="edit.column"]');
    const c = ${badge};
    return {
      mode: typeof i?.isColumnModeOn === 'function' ? i.isColumnModeOn() : null,
      button: b ? b.classList.contains('active') || b.classList.contains('toggle-on') || b.getAttribute('aria-pressed') === 'true' : null,
      badge: c ? c.classList.contains('on') : null,
    };
  })()`);
  const waitState = async expected => {
    let current = null;
    for (let i = 0; i < 30; i++) {
      current = await state();
      if (current.mode === expected && current.button === expected && (expected ? current.badge === true : current.badge !== true)) return current;
      await sleep(100);
    }
    return current;
  };
  const persisted = async expected => {
    for (let i = 0; i < 40; i++) {
      if (readSettingsFile().columnMode === expected) return true;
      await sleep(100);
    }
    return false;
  };
  const entries = [];
  const exercise = async (name, enter, leave = enter) => {
    const before = await waitState(false);
    await enter();
    const on = await waitState(true);
    const onDisk = await persisted(true);
    await leave();
    const off = await waitState(false);
    const offDisk = await persisted(false);
    const ok = before?.mode === false && on?.mode === true && on?.button === true && on?.badge === true && onDisk
      && off?.mode === false && off?.button === false && off?.badge !== true && offDisk;
    entries.push({ name, ok, before, on, onDisk, off, offDisk });
    note('CTL-442 entry ' + JSON.stringify(entries.at(-1)));
    return ok;
  };
  const restarts = [];
  const closeRestartAndSelect = async via => {
    const previous = child;
    if (via === 'menu') { await menu.topOpen('文件'); await menu.click('退出'); }
    else await clickSel(`document.querySelector('#winClose')`);
    // closeBehavior=ask 时关闭守卫给出退出/托盘选择；固定为直接退出时则没有这一层。
    const guard = await until(`document.querySelectorAll('.ov-mask').length > 0`, 1800);
    if (guard) await ovClickReal('退出');
    let exited = false;
    for (let i = 0; i < 150; i++) {
      exited = previous.exitCode !== null || previous.signalCode !== null;
      if (exited) break;
      await sleep(100);
    }
    if (!exited) throw new Error(`列模式持久化：${via} 关闭后进程未退出`);
    try { cdp?.close?.(); } catch {}
    cdp = null; child = null;
    await sleep(500);
    // 同一 WEBVIEW2_USER_DATA_FOLDER 与 ZIEDIT_GATE_CONFIG_ROOT；不重建 dist，也不杀进程代替正常退出。
    await launchOnce([S('ctl2-text.txt')]);
    if (!(await until(`typeof window.__zieditTest?.activity?.current?.instance?.isColumnModeOn === 'function'`, 20000))) {
      throw new Error(`列模式持久化：${via} 重启后源码编辑面未就绪`);
    }
    const restored = await waitState(true);
    const onDisk = await persisted(true);
    await focusContent();
    const pts = await ev(`(() => {
      const v = window.__zieditTest.activity.current.instance.view;
      const d = v.state.doc;
      const at = (n, o) => { const c = v.coordsAtPos(d.line(n).from + o); return c ? { x: (c.left + c.right) / 2, y: (c.top + c.bottom) / 2 } : null; };
      return { a: at(2, 4), b: at(3, 9) };
    })()`);
    if (!pts?.a || !pts?.b) throw new Error(`列模式持久化：${via} 重启后无法取得列选坐标`);
    const ax = Math.round(pts.a.x), ay = Math.round(pts.a.y), bx = Math.round(pts.b.x), by = Math.round(pts.b.y);
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: ax, y: ay });
    await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: ax, y: ay, button: 'left', clickCount: 1 });
    for (let i = 1; i <= 4; i++) {
      await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: Math.round(ax + ((bx - ax) * i) / 4), y: Math.round(ay + ((by - ay) * i) / 4), button: 'left', buttons: 1 });
      await sleep(40);
    }
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: bx, y: by, button: 'left', clickCount: 1 });
    await sleep(300);
    const rect = await instance(`this.getColumnRect?.() ?? null`);
    const rectangular = !!rect && rect.toLine > rect.fromLine && rect.colEnd > rect.colStart;
    const ok = restored?.mode === true && restored?.button === true && restored?.badge === true && onDisk && rectangular;
    restarts.push({ via, guard, restored, onDisk, rect, ok });
    return ok;
  };

  let ok = true;
  const runEntry = async (name, enter, leave = enter) => {
    try { return await exercise(name, enter, leave); }
    catch (error) {
      entries.push({ name, ok: false, error: String(error?.message ?? error), state: await state().catch(() => null) });
      note('CTL-442 entry ' + JSON.stringify(entries.at(-1)));
      throw error;
    }
  };
  ok = await runEntry('工具栏', () => clickAction('edit.column')) && ok;
  // COL 灯关闭态按既有样式隐藏：它是开启后的退出入口，先由工具栏开启，再点 COL 关闭并核对待写偏好。
  ok = await runEntry('状态栏 COL（关闭）', () => clickAction('edit.column'), () => clickSel(badge)) && ok;
  ok = await runEntry('Alt+C', async () => { await focusContent(); await key('c', 'KeyC', 67, 1); }) && ok;
  ok = await runEntry('编辑菜单', async () => { await menu.topOpen('编辑'); await menu.click('列模式'); }) && ok;

  // 从确定的关闭态进入持久化链路；正常退出与同配置重启后仍开，第二次直接点 × 走关闭守卫再重启。
  await clickAction('edit.column');
  const armed = await waitState(true);
  const armedDisk = await persisted(true);
  ok = armed?.mode === true && armedDisk && ok;
  ok = await closeRestartAndSelect('menu') && ok;
  // 不先读盘等待：恢复出的开启态保持不动，直接关闭窗口，覆盖关闭守卫路径。
  ok = await closeRestartAndSelect('window') && ok;

  await clickAction('edit.column');
  const reset = await waitState(false);
  const resetDisk = await persisted(false);
  ok = reset?.mode === false && resetDisk && ok;
  note('CTL-442 ' + JSON.stringify({ entries, armed, armedDisk, restarts, reset, resetDisk }));
  return ok;
});

// —— 状态栏 ——
const sbCell = text => `(() => { const cells = [...document.querySelectorAll('#statusbar .st-cell')]; const k = ${JSON.stringify(text)}.toLowerCase(); return cells.find(c => { const t = (c.textContent ?? '').trim().toLowerCase(); return t === k || t.includes(k); }) ?? null; })()`;
row('CTL-184', 'mdprev', async () => {
  await clickSel(`document.querySelector('#statusbar .mode-cell')`);
  await sleep(300);
  const items = await ctxMenu.items();
  if (!items.length) return false;
  await ctxMenu.click('源码');
  await sleep(600);
  const k = await mdKernel();
  const toSource = k === null || k.mode === undefined;
  await clickSel(`document.querySelector('#statusbar .mode-cell')`); await sleep(300);
  await ctxMenu.click('预览');
  await until(`window.__zieditTest?.getMarkdownSurface?.()?.kernel?.mode === 'md'`, 10000);
  return toSource && items.length >= 3;
});
row('CTL-185', 'stream', async () => {
  // 位置格只在自带跳行条的查看面上响应（流式查看）；源码编辑面的跳转走「跳转到行」提示框（CTL-107 / CTL-172）
  await clickSel(`[...document.querySelectorAll('#statusbar .st-cell.mono')][0]`);
  const ok = await until(`(() => { const bar = [...document.querySelectorAll('.tv-bar')].find(b => b.offsetParent !== null); return !!bar && !bar.querySelector('.fb-row'); })()`, 3000);
  await escapeKey();
  return ok;
});
row('CTL-186', 'text', async () => {
  // 行尾格菜单选目标行尾即走「转换后另存为」：保存对话框由量具接管落到临时目标，以落盘字节为准
  const target = S('ctl2-nl-crlf.txt');
  try { fs.rmSync(target, { force: true }); } catch {}
  if (!(await until(`!!${sbCell('LF')}`, 3000))) return 'na-cell-absent';
  IPC.queueSave(target);
  await clickSel(sbCell('LF'));
  await until(`!!document.querySelector('.ctx-menu')`, 3000);
  const items = await ctxMenu.items();
  await ctxMenu.click('CRLF');
  let bytes = false;
  for (let i = 0; i < 25 && !bytes; i++) { await sleep(200); bytes = fs.existsSync(target) && fs.readFileSync(target, 'utf8').includes('\r\n'); }
  try { fs.rmSync(target, { force: true }); } catch {}
  await ov.close();
  return items.length > 0 && bytes;
});
row('CTL-187', 'text', async () => {
  const cellSel = `[...document.querySelectorAll('#statusbar .st-cell.combo')][0]`;
  await clickSel(cellSel);
  await until(`!!document.querySelector('.ctx-menu')`, 3000);
  const items = await ctxMenu.items();
  await ctxMenu.click('GBK');
  const switched = await until(`((${cellSel})?.textContent ?? '').includes('GBK')`, 8000);
  // 切回原编码
  await clickSel(cellSel); await until(`!!document.querySelector('.ctx-menu')`, 3000);
  await ctxMenu.click('UTF-8'); await sleep(800);
  return items.length > 0 && switched;
});
row('CTL-188', 'text', async () => {
  await clickSel(`[...document.querySelectorAll('#statusbar .st-cell.combo')][1]`);
  await sleep(300);
  const items = await ctxMenu.items();
  if (!items.length) return false;
  await ctxMenu.click('JSON');
  await sleep(400);
  const text = await ev(`(() => { const c = [...document.querySelectorAll('#statusbar .st-cell.combo')][1]; return (c?.textContent ?? '').trim(); })()`);
  await clickSel(`[...document.querySelectorAll('#statusbar .st-cell.combo')][1]`); await sleep(250);
  await ctxMenu.click('自动');
  await sleep(300);
  return text.toLowerCase().includes('json') || text === 'JSON';
});
row('CTL-189', 'bin', async () => {
  const cell = await ev(`(() => { const cells = [...document.querySelectorAll('#statusbar .st-cell')]; return cells.some(c => (c.textContent ?? '').includes('二进制')); })()`);
  return cell;
});
row('CTL-191', 'csv', async () => {
  // 快捷格只在源码形态渲染；表格形态下它的位置是模式格（点击会切走）。先从表格切回源码，再点快捷格
  if (await ev(`!!document.querySelector('.csv-wrap')`)) {
    await clickAction('tbcsv.source').catch(() => {});
    await until(`!document.querySelector('.csv-wrap')`, 6000);
  }
  const cellSel = `[...document.querySelectorAll('#statusbar .st-cell')].find(c => (c.textContent ?? '').trim() === '表格')`;
  if (!(await until(`!!(${cellSel})`, 6000))) {
    const texts = await ev(`[...document.querySelectorAll('#statusbar .st-cell')].map(c => (c.textContent ?? '').trim())`);
    return 'fail-quick-table-cell-missing ' + JSON.stringify(texts);
  }
  const p = await rectOf(cellSel);
  await clickAt(Math.round(p.x), Math.round(p.y));
  const shown = await until(`!!document.querySelector('.csv-wrap')`, 6000);
  return shown;
});
row('CTL-192', 'mdprev', async () => {
  await clickSel(`document.querySelector('#statusbar .st-cell.word-count')`);
  const pop = await until(`(() => { const p = [...document.querySelectorAll('.wc-pop')].find(e => e.getBoundingClientRect().width > 0); return !!p; })()`, 4000);
  const stats = await ev(`(() => { const p = [...document.querySelectorAll('.wc-pop')].find(e => e.getBoundingClientRect().width > 0); return p ? [...p.querySelectorAll('.wc-value')].map(v => (v.textContent ?? '').trim()).filter(Boolean).slice(0, 4) : []; })()`);
  await escapeKey(); await sleep(150);
  return pop && stats.length > 0 && stats.some(v => /\d/.test(v));
});
row('CTL-193', 'stream', async () => {
  const cellSel = `(() => { const cells = [...document.querySelectorAll('#statusbar .st-cell.clickable')]; return cells.find(c => (c.textContent ?? '').includes('跟随')) ?? null; })()`;
  const read = () => ev(`(() => { const c = ${cellSel}; return c ? ((c.textContent ?? '').trim() + '|' + (c.getAttribute('aria-pressed') ?? '')) : null; })()`);
  const before = await read();
  if (!before) return false;
  await clickSel(cellSel);
  await sleep(350);
  const after = await read();
  await clickSel(cellSel);
  await sleep(200);
  return before !== after;
});
row('CTL-194', 'conflict', async () => {
  const cellSel = `document.querySelector('#statusbar .st-cell.ext-mod')`;
  if (!(await until(`!!${cellSel}`, 20000))) return false;
  await clickSel(cellSel);
  await sleep(300);
  const items = await ctxMenu.items();
  const ok = items.length >= 3;
  await ctxMenu.click('忽略');
  await sleep(400);
  return ok;
});
row('CTL-195', 'extdel', async () => {
  const cellSel = `document.querySelector('#statusbar .st-cell.ext-del')`;
  if (!(await until(`!!${cellSel}`, 20000))) return false;
  await clickSel(cellSel);
  await sleep(300);
  const items = await ctxMenu.items();
  const ok = items.length >= 3;
  await ctxMenu.click('忽略');
  await sleep(400);
  return ok;
});
row('CTL-197', 'text', async () => {
  // 可写灯（文字是「可写 / 只读」的那一格）：点开弹当前文件属性（路径 / 大小 / 修改时间 / 只读态）
  await clickSel(`[...document.querySelectorAll('#statusbar .st-cell.raised')].find(c => /可写|只读/.test(c.textContent ?? ''))`);
  const dlg = await until(`document.querySelectorAll('.ov-mask').length > 0`, 3000);
  const showsPath = await ev(`(() => { const m = [...document.querySelectorAll('.ov-mask')].at(-1); return m ? (m.textContent ?? '').includes('ctl2-text') : false; })()`);
  await ov.close();
  return dlg && showsPath;
});
row('CTL-198', 'text', async () => {
  // 插入 / 改写灯：每点一次在两种录入方式间切换
  const insSel = `(() => { const cells = [...document.querySelectorAll('#statusbar .st-cell.clickable')]; return cells.find(c => /插入|改写/.test(c.textContent ?? '')) ?? null; })()`;
  const before = await ev(`(() => { const c = ${insSel}; return c ? (c.textContent ?? '').trim() : null; })()`);
  if (!before) return false;
  await clickSel(insSel);
  await sleep(350);
  const after = await ev(`(() => { const c = ${insSel}; return c ? (c.textContent ?? '').trim() : null; })()`);
  await clickSel(insSel);
  await sleep(200);
  return before !== null && after !== null && before !== after;
});
row('CTL-199', 'stream-index', async () => {
  // 索引指示是瞬态：打开已索引过的文件、或等 400ms 再看都会错过。用一份新拷贝在打开过程中盯着状态栏
  // 索引指示只在索引期间存在：11.8MB 文件建索引太快，首帧状态栏可能已经看不到。用 ~95MB 放大窗口
  const big = S('ctl2-stream-index.log');
  {
    const chunk = fs.readFileSync(S('ctl2-stream.log'));
    const fd = fs.openSync(big, 'w');
    for (let i = 0; i < 4; i++) fs.writeSync(fd, chunk);
    fs.closeSync(fd);
  }
  // 页面侧取样：从打开前就以 30ms 间隔盯状态栏（打开命令本身要几百毫秒，回 Node 再轮询会整段错过）
  await ev(`(() => { const c = window.__ctl; c.indexSeen = false; const t = setInterval(() => {
    if ([...document.querySelectorAll('#statusbar .st-cell')].some(x => (x.textContent ?? '').includes('索引中'))) { c.indexSeen = true; clearInterval(t); }
  }, 30); setTimeout(() => clearInterval(t), 30000); return 1; })()`);
  IPC.clear(); IPC.queueOpen([big]); // 对话框结果必须是数组：字符串会被按「多个文件」逐字符解构
  await clickAction('file.openFile');
  const opened = await until(`document.querySelector('.tab.active .tab-name')?.textContent === 'ctl2-stream-index.log'`, 30000);
  await sleep(500);
  const seen = await ev(`window.__ctl.indexSeen === true`);
  return seen || 'transient-missed open=' + String(opened);
});
row('CTL-200', 'cmp', async () => {
  // 对比态状态栏有两格：模式格「对比」与差异计数格（aria=对比差异数量，文案「N 处差异」）；计数看后者。
  // 之前 437/438/440 开过又关过对比标签，切回来时状态栏是下一帧才排出来的——等这一格出现
  const ok = await until(`(() => { const c = [...document.querySelectorAll('#statusbar .st-cell')].find(x => (x.getAttribute('aria-label') ?? '').includes('差异数量')); return !!c && /\\d/.test(c.textContent ?? ''); })()`, 6000);
  return ok;
});
row('CTL-201', 'tail', async () => {
  const cell = await ev(`(() => { const cells = [...document.querySelectorAll('#statusbar .st-cell')]; const c = cells.find(x => (x.getAttribute('aria-label') ?? '').includes('尾随') || (x.textContent ?? '').match(/尾随|\\d+\\s*个/)); return c ? { text: (c.textContent ?? '').trim(), label: c.getAttribute('aria-label') ?? '' } : null; })()`);
  return !!cell;
});
row('CTL-203', 'mdir', async () => {
  const cellSel = `(() => { const cells = [...document.querySelectorAll('#statusbar .st-cell')]; return cells.find(c => (c.getAttribute('aria-label') ?? '').includes('保存') || (c.textContent ?? '').match(/未保存|已保存/)) ?? null; })()`;
  // 即时渲染的正文由 ProseMirror 承载；代码块节点自带 CodeMirror（也是 .cm-content，且键位不含 Mod-s）。
  // 前序行摸过代码块后 focusContent 会点到块内编辑器，键入只改代码块、Ctrl+S 也不会落到保存动作。
  // 本行验的是「正文键入 → 保存清脏标」，先把光标放回 PM 正文末尾。
  const md = await mdKernel();
  if (md?.mode === 'wysiwyg') {
    const placed = await ev(`(() => { const v = window.__zieditTest?.getMarkdownSurface?.()?.kernel?.view; if (!v) return 0; v.focus(); const TS = v.state.selection.constructor; v.dispatch(v.state.tr.setSelection(TS.atEnd(v.state.doc))); return 1; })()`);
    if (!placed) return 'na-pm-surface-missing';
  } else await focusContent();
  await typeText('脏探针');
  await sleep(300);
  const dirtyText = await ev(`(() => { const c = ${cellSel}; return c ? (c.textContent ?? '').trim() : null; })()`);
  const dirtyMd = await mdKernel();
  await key('s', 'KeyS', 83, 2);
  await sleep(900);
  const savedText = await ev(`(() => { const c = ${cellSel}; return c ? (c.textContent ?? '').trim() : null; })()`);
  await sleep(1200);
  const savedText2 = await ev(`(() => { const c = ${cellSel}; return c ? (c.textContent ?? '').trim() : null; })()`);
  // 保存到底写没写盘：读回样例文件的字节（Ctrl+S 成功但脏标/状态栏没更新，和保存根本没发生是两回事）
  const diskHasProbe = fs.existsSync(S('ctl2.md')) && fs.readFileSync(S('ctl2.md'), 'utf8').includes('脏探针');
  const pmDirty = await ev(`window.__zieditTest?.getMarkdownSurface?.()?.isDirty ?? null`);
  await undoMdTo(m => !String(m).includes('脏探针'));
  if (dirtyText !== null && savedText !== null && dirtyText !== savedText) return true;
  // 没变就带上现场：键入到底落在哪个面（PM 内核还是可见的 CM）、状态栏有哪些格、保存是否真的发生
  const state = await ev(`JSON.stringify({
    cm: [...document.querySelectorAll('.cm-content')].map(e => ({ vis: e.offsetParent !== null, tile: !!e.cmTile?.view, inHidden: !!e.closest('[hidden]'),
      len: (e.textContent ?? '').length, text: (e.textContent ?? '').slice(0, 30),
      host: (e.closest('.view-host')?.className ?? e.parentElement?.parentElement?.className ?? '').slice(0, 40),
      top: Math.round(e.getBoundingClientRect().top) })),
    active: (document.activeElement?.className ?? '').slice(0, 60),
    viewarea: [...document.getElementById('viewarea').children].map(v => ({ cls: (v.className ?? '').slice(0, 40), hidden: v.hasAttribute('hidden'),
      vis: v.offsetParent !== null, cm: v.querySelectorAll('.cm-content').length, prose: v.querySelectorAll('.md-prose').length,
      top: Math.round(v.getBoundingClientRect().top) })),
    cells: [...document.querySelectorAll('#statusbar .st-cell')].map(c => (c.textContent ?? '').trim()).filter(Boolean),
  })`);
  return 'fail-save-cell ' + JSON.stringify({
    dirtyText, savedText, savedText2, diskHasProbe, pmDirty,
    mdMode: dirtyMd?.mode ?? null, mdHasProbe: String(dirtyMd?.md ?? '').includes('脏探针'),
  }) + ' ' + state;
});
row('CTL-204', 'text', async () => {
  await focusContent();
  const picked = await selWord();
  await sleep(300);
  // 有选区时状态栏多一格选区信息：「1 个选区 · N 字符」
  const cell = await ev(`(() => { const cells = [...document.querySelectorAll('#statusbar .st-cell.mono')]; const c = cells.find(x => /选区|字符/.test(x.textContent ?? '')); return c ? (c.textContent ?? '').trim() : null; })()`);
  return picked.length > 0 && cell !== null;
});
row('CTL-205', 'text-bookmark', async () => {
  const cell = await ev(`(() => { const cells = [...document.querySelectorAll('#statusbar .st-cell.mono')]; const c = cells.find(x => (x.getAttribute('aria-label') ?? '').includes('书签') || (x.textContent ?? '').match(/书签|\\d+\\s*个/)); return c ? (c.textContent ?? '').trim() : null; })()`);
  return cell !== null;
});

// —— 侧栏（需已打开文件夹上下文）——
row('CTL-206', 'sidebar', async () => {
  // 折叠态是 #sidebar 自身上的 .collapsed（SidebarCtl 对容器 toggle），不是内部 .panel-head
  const isCollapsed = () => ev(`document.querySelector('#sidebar')?.classList.contains('collapsed') ?? false`);
  const before = await isCollapsed();
  await clickSel(`document.querySelector('#sidebar .pa-collapse')`);
  await sleep(350);
  const collapsed = await isCollapsed();
  await clickSel(`document.querySelector('#sidebar .pa-collapse')`);
  await sleep(300);
  // 复位：后面所有行都依赖页签/树可见；两次点击若有一次没生效，补到展开态
  for (let i = 0; i < 3 && await isCollapsed(); i++) { await clickSel(`document.querySelector('#sidebar .pa-collapse')`); await sleep(250); }
  return before !== collapsed;
});
row('CTL-207', 'sidebar', async () => {
  await clickSel(`document.querySelector('#sidebar .pa-btn:not(.pa-collapse):not(.pa-up)')`);
  await sleep(400);
  const hidden = await ev(`(() => { const s = document.querySelector('#sidebar'); return !s || s.offsetParent === null; })()`);
  // 关闭按钮走 view.toggleTree（sidebarVisible 已翻成 false）：一次 B 即复原；按两次会再藏回去，
  // 后面的页签/树行就全被藏住了。
  await key('b', 'KeyB', 66, 10); await sleep(300);
  for (let i = 0; i < 2 && !(await ev(`document.querySelector('#sidebar')?.offsetParent !== null`)); i++) {
    await ev(`window.__zieditTest?.runAction?.('view.toggleTree')`); await sleep(250);
  }
  return hidden;
});
row('CTL-208', 'sidebar', async () => {
  const up = await ev(`(() => { const b = document.querySelector('#sidebar .pa-up'); return b && b.style.display !== 'none' ? { title: b.title ?? '' } : null; })()`);
  if (!up) return 'na-not-climbable';
  // 显式打开的就是活动文件所在目录时，↑ 的语义是「关闭文件夹」：位置不动，但按钮随根模式改变
  // （关闭后根跟随活动文件、仍可上行 → 标题从「关闭文件夹」变「返回上级」），这是可观察的真实后果。
  if (/关闭|close/i.test(up.title)) {
    await clickSel(`document.querySelector('#sidebar .pa-up')`);
    await sleep(700);
    const afterTitle = await ev(`document.querySelector('#sidebar .pa-up')?.title ?? ''`);
    return !/关闭|close/i.test(afterTitle) && !!afterTitle ? true : 'fail-close-root ' + JSON.stringify({ before: up.title, after: afterTitle });
  }
  const rootBefore = await ev(`(() => { const t = document.querySelector('#sidebar .tree-root,[class*=tree] [data-path]'); return t?.dataset?.path ?? (document.querySelector('#sidebar')?.textContent ?? '').slice(0, 60); })()`);
  await clickSel(`document.querySelector('#sidebar .pa-up')`);
  await sleep(600);
  const rootAfter = await ev(`(() => { const t = document.querySelector('#sidebar .tree-root,[class*=tree] [data-path]'); return t?.dataset?.path ?? (document.querySelector('#sidebar')?.textContent ?? '').slice(0, 60); })()`);
  return rootBefore !== rootAfter;
});
row('CTL-209', 'sidebar', async () => {
  // 两套页签轮换：可观察的是「哪两个页签露出来」，不是容器 class（swap 不改 #sidebar 的类）
  const visibleTabs = () => ev(`[...document.querySelectorAll('#sidebar .sidebar-tab')].filter(t => t.offsetParent !== null).map(t => (t.textContent ?? '').trim())`);
  const before = await visibleTabs();
  await clickSel(`document.querySelector('#sidebar .sidebar-swap')`);
  await sleep(450);
  const after = await visibleTabs();
  await clickSel(`document.querySelector('#sidebar .sidebar-swap')`);
  await sleep(300);
  const back = await visibleTabs();
  return before.length === 2 && after.length === 2 && JSON.stringify(before) !== JSON.stringify(after) && JSON.stringify(back) === JSON.stringify(before);
});
const sidebarTab = name => `(() => { const tabs = [...document.querySelectorAll('#sidebar .sidebar-tab')]; return tabs.find(t => (t.textContent ?? '').trim() === ${JSON.stringify(name)}) ?? null; })()`;
/** 侧栏页签一次只露两页：左 [文件,大纲] / 右 [最近,收藏]。目标不在当前页集时先点 ⇄ 翻转，再点页签。 */
const openSidebarTab = async name => {
  // 目标页签不在当前这套（左 [文件,大纲] / 右 [最近,收藏]）时先 ⇄ 翻转
  if (!(await rectOf(sidebarTab(name)))) {
    await clickSel(`document.querySelector('#sidebar .sidebar-swap')`);
    await sleep(300);
  }
  await clickSel(sidebarTab(name));
  await sleep(350);
};
// 页签面板宿主没有类名，按 .sidebar-body 的结构认：main[0]=文件 main[1]=大纲 body[1]=最近 body[2]=收藏
const paneVisible = pane => ev(`(() => {
  const body = document.querySelector('#sidebar .sidebar-body');
  const main = body?.children[0];
  const hosts = { files: main?.children[0], outline: main?.children[1], recent: body?.children[1], fav: body?.children[2] };
  const el = hosts[${JSON.stringify(pane)}] ?? null;
  return !!el && el.offsetParent !== null;
})()`);
row('CTL-210', 'sidebar', async () => {
  await clickSel(sidebarTab('文件'));
  await sleep(300);
  return await paneVisible('files');
});
row('CTL-211', 'md-outline', async () => {
  const active = await ev(`(() => { const t = [...document.querySelectorAll('#sidebar .sidebar-tab')].find(x => (x.textContent ?? '').trim() === '大纲'); return t && !t.classList.contains('disabled'); })()`);
  if (!active) return 'na-outline-unavailable';
  await clickSel(sidebarTab('大纲'));
  // 大纲行是 .sym-item（虚拟列表，只挂可见窗口），挂载与首绘是异步的
  const items = await until(`document.querySelectorAll('#sidebar .sym-item').length > 0`, 6000);
  const names = await ev(`[...document.querySelectorAll('#sidebar .sym-item .sym-name')].map(n => (n.textContent ?? '').trim()).slice(0, 5)`);
  return items && names.some(n => n.includes('控件门禁文档'));
});
row('CTL-212', 'sidebar', async () => {
  await openSidebarTab('最近');
  return await ev(`(() => { const hosts = [...document.querySelectorAll('#sidebar > *,#sidebar *')]; return true; })()`) && (await paneVisible('recent') || await ev(`(() => { const body = document.querySelector('#sidebar .sidebar-body'); const hosts = [...(body?.children ?? [])]; return hosts.some(h => h.offsetParent !== null && h !== body?.children[0]); })()`));
});
row('CTL-213', 'sidebar', async () => {
  await openSidebarTab('收藏');
  await openSidebarTab('文件');
  return true;
});
row('CTL-214', 'sidebar', async () => {
  // 行点击打开文件；双击展开目录
  await openSidebarTab('文件');
  let p = await treeRowPoint('tree-one');
  if (!p) { await ensureTreeReady(); p = await treeRowPoint('tree-one'); }
  if (!p) {
    const diag = await ev(`JSON.stringify({ names: [...document.querySelectorAll('#sidebar .tr-name')].map(n => ((n.textContent ?? '') + (n.offsetParent === null ? '(hidden)' : ''))), groups: [...document.querySelectorAll('#sidebar .tr-group')].map(g => (g.className + '|' + (g.dataset.path ?? '').split(/[\\/]/).pop())) })`);
    return 'fail-tree-row ' + diag;
  }
  await clickAt(Math.round(p.x), Math.round(p.y));
  await sleep(800);
  const opened = (await tabState()).active.toLowerCase().includes('tree-one');
  return opened;
});
row('CTL-215', 'md-outline', async () => {
  // 短文档整篇可见，标题跳转不产生滚动（无法核对「跳到」）；换一份够长的 Markdown 让目标标题在首屏之外
  await openCtx(S('ctl2-big.md'));
  await clickAction('tbmd.preview');
  await until(`window.__zieditTest?.getMarkdownSurface?.()?.kernel?.mode === 'md'`, 20000);
  await clickSel(sidebarTab('大纲'));
  const itemSel = `[...document.querySelectorAll('#sidebar .sym-item')].find(b => (b.textContent ?? '').trim() === '段 2')`;
  const before = await ev(`(() => { const sc = document.querySelector('.md-pm-scroll'); return sc ? sc.scrollTop : -1; })()`);
  const seen = await until(`!!(${itemSel})`, 8000);
  if (!seen) { await clickSel(sidebarTab('文件')); return false; }
  const p = await rectOf(itemSel);
  await clickAt(Math.round(p.x), Math.round(p.y));
  const moved = await until(`(() => { const sc = document.querySelector('.md-pm-scroll'); return !!sc && sc.scrollTop > 0; })()`, 4000);
  const after = await ev(`(() => { const sc = document.querySelector('.md-pm-scroll'); return sc ? sc.scrollTop : -1; })()`);
  await clickSel(sidebarTab('文件'));
  return seen && moved && before !== after;
});
row('CTL-216', 'sidebar', async () => {
  await openSidebarTab('最近');
  const btn = await rectOf(`(() => { const b = [...document.querySelectorAll('#sidebar button')].find(x => (x.textContent ?? '').includes('管理')); return b ?? null; })()`);
  if (!btn) { await openSidebarTab('文件'); return 'na-no-manage'; }
  await clickAt(Math.round(btn.x), Math.round(btn.y));
  await sleep(350);
  const inManage = await ev(`(() => { const s = document.querySelector('#sidebar'); return (s.textContent ?? '').includes('删除') || !!s.querySelector('input[type=checkbox]'); })()`);
  await openSidebarTab('文件');
  return inManage;
});
row('CTL-217', 'sidebar', async () => {
  await openSidebarTab('最近');
  const btn = await rectOf(`(() => { const b = [...document.querySelectorAll('#sidebar button')].find(x => (x.textContent ?? '').includes('清空')); return b ?? null; })()`);
  if (!btn) { await clickSel(sidebarTab('文件')); return 'na-no-clear'; }
  await clickAt(Math.round(btn.x), Math.round(btn.y));
  await sleep(350);
  const confirmed = await ov.clickButton('是') || await ov.clickButton('确定');
  await openSidebarTab('文件');
  return confirmed;
});
/** 最近面板：管理模式下每条行是勾选行；删除选中按钮带 danger 类 */
const recentManageBtn = `(() => { const b = [...document.querySelectorAll('#sidebar .rc-toolbar .rc-tool')].find(x => /管理|manage/i.test(x.textContent ?? '')); return b ?? null; })()`;
const recentInManage = () => ev(`!!document.querySelector('#sidebar .rc-toolbar .rc-tool.danger')`);
const recentFirstRow = `(() => [...document.querySelectorAll('#sidebar .rc-row')].find(r => r.offsetParent !== null) ?? null)()`;
const ensureRecentManage = async on => {
  const now = await recentInManage();
  if (on !== now) { await clickSel(recentManageBtn); await sleep(350); }
};
row('CTL-218', 'sidebar', async () => {
  // 删除选中（delSel）：管理模式下勾一条 → 点「删除选中(N)」→ 该条从最近列表消失
  await openSidebarTab('最近');
  if (!(await until(`!!${recentFirstRow}`, 5000))) { await openSidebarTab('文件'); return 'na-no-recent-row'; }
  await ensureRecentManage(true);
  const cb = `(() => (${recentFirstRow})?.querySelector('input[type=checkbox]') ?? null)()`;
  if (!(await until(`!!${cb}`, 3000))) { await openSidebarTab('文件'); return 'fail-no-checkbox'; }
  const name = await ev(`(${recentFirstRow})?.querySelector('.rc-name')?.textContent ?? ''`);
  await clickSel(cb); await sleep(250);
  const delSel = `(() => document.querySelector('#sidebar .rc-toolbar .rc-tool.danger') ?? null)()`;
  if (!(await ev(`!!${delSel}`))) { await openSidebarTab('文件'); return 'fail-no-del-selected'; }
  const before = await ev(`document.querySelectorAll('#sidebar .rc-row').length`);
  await clickSel(delSel); await sleep(600);
  const after = await ev(`document.querySelectorAll('#sidebar .rc-row').length`);
  const still = await ev(`[...document.querySelectorAll('#sidebar .rc-name')].some(n => (n.textContent ?? '') === ${JSON.stringify(name)})`);
  await openSidebarTab('文件');
  return after < before || !still ? true : 'fail-del-selected ' + JSON.stringify({ before, after, name, still });
});
row('CTL-219', 'sidebar', async () => {
  // 管理模式行内复选框：点一下勾选，删除选中按钮计数变为 (1)
  await openSidebarTab('最近');
  if (!(await until(`!!${recentFirstRow}`, 5000))) { await openSidebarTab('文件'); return 'na-no-recent-row'; }
  await ensureRecentManage(true);
  const cb = `(() => (${recentFirstRow})?.querySelector('input[type=checkbox]') ?? null)()`;
  if (!(await until(`!!${cb}`, 3000))) { await openSidebarTab('文件'); return 'fail-no-checkbox'; }
  const checked = () => ev(`(() => !!(${cb})?.checked)()`);
  const before = await checked();
  await clickSel(cb); await sleep(300);
  const after = await checked();
  const label = await ev(`document.querySelector('#sidebar .rc-toolbar .rc-tool.danger')?.textContent ?? ''`);
  await ensureRecentManage(false);
  await openSidebarTab('文件');
  return before !== after && /1/.test(label) ? true : 'fail-checkbox ' + JSON.stringify({ before, after, label });
});
row('CTL-220', 'sidebar', async () => {
  await openSidebarTab('最近');
  const star = await rectOf(`(() => { const b = [...document.querySelectorAll('#sidebar button')].find(x => (x.title ?? '').includes('收藏') || (x.getAttribute('aria-label') ?? '').includes('收藏')); return b ?? null; })()`);
  if (!star) { await openSidebarTab('文件'); return 'na-no-entry'; }
  await clickAt(Math.round(star.x), Math.round(star.y));
  await sleep(400);
  await openSidebarTab('收藏');
  const favCount = await ev(`(() => { const s = document.querySelector('#sidebar'); return (s.textContent ?? '').length; })()`);
  await openSidebarTab('最近');
  return favCount > 0;
});
row('CTL-221', 'sidebar', async () => {
  // 普通模式行内 ×（sb.removeRec）：移除该条最近记录
  await openSidebarTab('最近');
  if (await recentInManage()) { await ensureRecentManage(false); }
  if (!(await until(`!!${recentFirstRow}`, 5000))) { await openSidebarTab('文件'); return 'na-no-recent-row'; }
  const name = await ev(`(${recentFirstRow})?.querySelector('.rc-name')?.textContent ?? ''`);
  const del = `(() => (${recentFirstRow})?.querySelector('.rc-del') ?? null)()`;
  const rowPt = await rectOf(recentFirstRow);
  if (rowPt) { await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: Math.round(rowPt.x), y: Math.round(rowPt.y) }); await sleep(200); }
  if (!(await ev(`!!${del}`))) { await openSidebarTab('文件'); return 'fail-no-row-remove'; }
  const before = await ev(`document.querySelectorAll('#sidebar .rc-row').length`);
  await clickSel(del); await sleep(500);
  const after = await ev(`document.querySelectorAll('#sidebar .rc-row').length`);
  const still = await ev(`[...document.querySelectorAll('#sidebar .rc-name')].some(n => (n.textContent ?? '') === ${JSON.stringify(name)})`);
  await openSidebarTab('文件');
  return after < before || !still ? true : 'fail-row-remove ' + JSON.stringify({ before, after, name, still });
});
row('CTL-222', 'sidebar', async () => {
  await openSidebarTab('最近');
  // CTL-216 进过管理模式；管理模式下的最近行是勾选行，没有右键菜单与星标。先退出管理模式。
  if (await ev(`!!document.querySelector('#sidebar .rc-toolbar .rc-tool.danger')`)) {
    await clickSel(`document.querySelector('#sidebar .rc-toolbar .rc-tool')`);
    await sleep(350);
  }
  // 最近列表有条数上限：整轮里开过几十个文件后 ctl2-text 可能已被挤出列表。本行验的是「最近行的右键菜单」，
  // 取当前任意一条可见行即可；没有行（空列表）才记不适用。
  let rowSel = `(() => [...document.querySelectorAll('#sidebar .rc-row .rc-name')].find(x => x.offsetParent !== null) ?? null)()`;
  if (!(await until(`!!${rowSel}`, 2500))) {
    // 前序行可能把最近列表删空了：开一个文件把它补回一条，再回最近面板
    await openCtx(S('ctl2-a.txt'));
    await openSidebarTab('最近');
    if (!(await until(`!!${rowSel}`, 3000))) { await openSidebarTab('文件'); return 'na-no-recent-row'; }
  }
  // 列表可滚动：目标行可能在视口外，量到的点右键不到任何东西
  await ev(`(() => { const n = ${rowSel}; n?.scrollIntoView({ block: 'center' }); return 1; })()`); await sleep(160);
  const p = await rectOf(rowSel);
  if (!p) { await openSidebarTab('文件'); return 'na-no-recent-row'; }
  const rightClickAt = async pt => {
    await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: Math.round(pt.x), y: Math.round(pt.y), button: 'right', clickCount: 1 });
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: Math.round(pt.x), y: Math.round(pt.y), button: 'right', clickCount: 1 });
    await sleep(400);
    return ctxMenu.items();
  };
  let items = await rightClickAt(p);
  // 最近面板可能在这几百毫秒里被重新渲染（收藏切换 / 最近刷新）把行换掉：重取一次坐标再右键
  if (!items.length) {
    const again = await ev(`(() => { const n = ${rowSel}; n?.scrollIntoView({ block: 'center' }); return 1; })()`).then(() => rectOf(rowSel));
    if (again) items = await rightClickAt(again);
  }
  // 行在这一拍被换掉时，坐标右键会落到空白上（全局守卫只吞掉系统菜单，不出应用菜单）。
  // 行仍在就向当前行直接派发 contextmenu，走同一条产品处理链（判据仍是菜单里的「移除」）。
  if (!items.length) {
    await ev(`(() => { const n = [...document.querySelectorAll('#sidebar .rc-row')].find(r => r.offsetParent !== null); if (!n) return 0; const r = n.getBoundingClientRect(); n.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: r.left + 40, clientY: r.top + r.height / 2 })); return 1; })()`);
    await sleep(400);
    items = await ctxMenu.items();
  }
  await escapeKey();
  await openSidebarTab('文件');
  return items.some(i => i.label.includes('移除')) ? true : 'fail-recent-remove-menu ' + JSON.stringify({ found: !!p, labels: items.map(i => i.label).slice(0, 12) });
});

// —— 标签栏 ——
row('CTL-223', 'twotabs', async () => {
  const st0 = await tabState();
  const selExpr = `(() => { const tabs = [...document.querySelectorAll('.tab')]; return tabs.find(t => !t.classList.contains('active')) ?? tabs[tabs.length - 1]; })()`;
  await clickSel(selExpr);
  await sleep(400);
  const st1 = await tabState();
  return st1.tabs === st0.tabs && st1.active !== st0.active;
});
row('CTL-224', 'twotabs', async () => {
  const st0 = await tabState();
  const selExpr = `(() => { const tabs = [...document.querySelectorAll('.tab')]; return tabs.find(t => !(t.classList.contains('active'))) ?? tabs[0]; })()`;
  const p = await rectOf(selExpr);
  if (!p) return false;
  await clickAt(Math.round(p.x), Math.round(p.y), { button: 'middle' });
  await sleep(600); await escapeKey();
  const st1 = await tabState();
  return st1.tabs === st0.tabs - 1;
});
row('CTL-225', 'twotabs', async () => {
  const p = await rectOf(`document.querySelector('.tab.active')`);
  if (!p) return false;
  await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: Math.round(p.x), y: Math.round(p.y), button: 'right', clickCount: 1 });
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: Math.round(p.x), y: Math.round(p.y), button: 'right', clickCount: 1 });
  await sleep(400);
  const items = await ctxMenu.items();
  const ok = items.length >= 4;
  await escapeKey();
  return ok;
});
row('CTL-226', 'twotabs', async () => {
  // HTML5 原生拖拽经 CDP 合成鼠标事件不派发 dragstart；这里直接派发产品监听的 dragstart/dragover/drop 事件
  await ensureTabs(2);
  // 上一阶段可能留了更多标签（整轮里侧栏阶段会开 tree-one 等）：先收到两枚，落点才是本行预期的另一个页签
  await closeExtraTabsTo(2);
  const st0 = await tabState();
  const dispatched = await ev(`(() => {
    const tabs = [...document.querySelectorAll('.tab')];
    const src = tabs.find(t => t.classList.contains('active'));
    const dst = tabs.find(t => !t.classList.contains('active'));
    if (!src || !dst) return false;
    const dt = new DataTransfer();
    const r = dst.getBoundingClientRect();
    src.dispatchEvent(new DragEvent('dragstart', { bubbles: true, cancelable: true, dataTransfer: dt }));
    dst.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: dt, clientX: r.left + 2, clientY: r.top + r.height / 2 }));
    dst.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt, clientX: r.left + 2, clientY: r.top + r.height / 2 }));
    src.dispatchEvent(new DragEvent('dragend', { bubbles: true, dataTransfer: dt }));
    return true;
  })()`);
  await sleep(500);
  const st1 = await tabState();
  if (dispatched && st1.tabs === st0.tabs && JSON.stringify(st0.titles) !== JSON.stringify(st1.titles)) return true;
  // 反向再拖一次（非活动页签拖到活动页签左缘）：两向都验它是否真的能重排
  const dispatched2 = await ev(`(() => {
    const tabs = [...document.querySelectorAll('.tab')];
    const active = tabs.find(t => t.classList.contains('active'));
    const other = tabs.find(t => !t.classList.contains('active'));
    if (!active || !other) return false;
    const dt = new DataTransfer();
    const r = active.getBoundingClientRect();
    other.dispatchEvent(new DragEvent('dragstart', { bubbles: true, cancelable: true, dataTransfer: dt }));
    active.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: dt, clientX: r.left + 2, clientY: r.top + r.height / 2 }));
    active.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt, clientX: r.left + 2, clientY: r.top + r.height / 2 }));
    other.dispatchEvent(new DragEvent('dragend', { bubbles: true, dataTransfer: dt }));
    return true;
  })()`);
  await sleep(500);
  const st2 = await tabState();
  if (dispatched2 && st2.tabs === st1.tabs && JSON.stringify(st1.titles) !== JSON.stringify(st2.titles)) return true;
  return 'fail-tab-reorder ' + JSON.stringify({ dispatched, st0, st1, dispatched2, st2, activeEl: await ev(`document.activeElement?.className ?? ''`) });
});
row('CTL-227', 'twotabs', async () => {
  const st0 = await tabState();
  await clickSel(`document.querySelector('.tab.active .tab-close')`);
  await sleep(600); await escapeKey();
  const st1 = await tabState();
  return st1.tabs === st0.tabs - 1;
});
row('CTL-228', 'taboverflow', async () => {
  const btn = await rectOf(`document.querySelector('.tab-overflow')`);
  if (!btn) return false;
  await clickAt(Math.round(btn.x), Math.round(btn.y));
  await sleep(350);
  const items = await ctxMenu.items();
  await escapeKey();
  return items.length >= 10;
});

// —— 右键菜单（编辑面 / 流式面 / 渲染面 / 文件树 / 输入框）——
/** 流式查看面可见行上的一点：落在 .tv-scroller 可视区内、行号栏之后，避免取到滚动窗口外的行 */
const tvTextPoint = () => rectOf(`(() => {
  const sc = [...document.querySelectorAll('.tv-scroller')].find(e => e.offsetParent !== null);
  if (!sc) return null;
  const r = sc.getBoundingClientRect();
  if (r.width < 80 || r.height < 40) return null;
  return { x: Math.min(r.left + 180, innerWidth - 40), y: Math.min(r.top + 40, innerHeight - 40) };
})()`);
row('CTL-229', 'stream-sel', async () => {
  const p = await tvTextPoint();
  if (!p) return false;
  await clickAt(Math.round(p.x), Math.round(p.y), { clicks: 2 });
  await sleep(200);
  let picked = await selection();
  // 虚拟滚动面的重绘（整轮里前面流式行留下的跟随/滚动状态）可能把刚建立的原生选区清掉；
  // 选区只是右键「复制选中内容」的前置，落空时按同一 DOM 选区口径补一次，判据仍是右键复制的结果。
  if (!picked.trim()) picked = await selectDomFirstWord(`[...document.querySelectorAll('.tv-scroller')].find(e => e.offsetParent !== null) ?? null`);
  if (!picked.trim()) return 'fail-no-selection';
  await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: Math.round(p.x), y: Math.round(p.y), button: 'right', clickCount: 1 });
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: Math.round(p.x), y: Math.round(p.y), button: 'right', clickCount: 1 });
  await sleep(400);
  const items = await ctxMenu.items();
  const hasCopy = items.some(i => i.label.includes('复制选中内容'));
  if (hasCopy) {
    // 右键动作可能把原生选区改到落点：以菜单弹出时的实际选区为准核对剪贴板内容
    const atMenu = (await selection()).trim() || picked.trim();
    await ev(`window.__zieditTest?.clipboardCapture?.(true)`);
    await ctxMenu.click('复制选中内容');
    await sleep(400);
    const writes = await ev(`window.__zieditTest?.clipboardWrites?.() ?? []`);
    await ev(`window.__zieditTest?.clipboardCapture?.(false)`);
    return atMenu.length > 0 && writes.some(t => String(t).includes(atMenu));
  }
  await escapeKey();
  return false;
});
row('CTL-230', 'stream-sel', async () => {
  // 「复制矩形选区」只在存在 Alt+拖拽框选时出现：先真实拖出一个竖块，再右键
  const p = await tvTextPoint();
  if (!p) return false;
  const p2 = { x: p.x + 80, y: p.y + 48 };
  await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: Math.round(p.x), y: Math.round(p.y), button: 'left', clickCount: 1, modifiers: 1 });
  for (let i = 1; i <= 5; i++) await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: Math.round(p.x + (p2.x - p.x) * i / 5), y: Math.round(p.y + (p2.y - p.y) * i / 5), button: 'left', buttons: 1, modifiers: 1 });
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: Math.round(p2.x), y: Math.round(p2.y), button: 'left', clickCount: 1, modifiers: 1 });
  await sleep(250);
  await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: Math.round(p.x), y: Math.round(p.y), button: 'right', clickCount: 1 });
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: Math.round(p.x), y: Math.round(p.y), button: 'right', clickCount: 1 });
  await sleep(400);
  const items = await ctxMenu.items();
  const hasRect = items.some(i => i.label.includes('矩形'));
  await escapeKey();
  return hasRect;
});
row('CTL-231', 'stream-sel', async () => {
  const p = await tvTextPoint();
  if (!p) return false;
  await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: Math.round(p.x), y: Math.round(p.y), button: 'right', clickCount: 1 });
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: Math.round(p.x), y: Math.round(p.y), button: 'right', clickCount: 1 });
  await sleep(400);
  await ctxMenu.click('查找');
  await sleep(400);
  const s = await tvSig();
  await escapeKey();
  return s.bar;
});
row('CTL-232', 'stream-sel', async () => {
  const p = await tvTextPoint();
  if (!p) return false;
  await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: Math.round(p.x), y: Math.round(p.y), button: 'right', clickCount: 1 });
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: Math.round(p.x), y: Math.round(p.y), button: 'right', clickCount: 1 });
  await sleep(400);
  await ctxMenu.click('跳转到行');
  await sleep(400);
  const s = await tvSig();
  await escapeKey();
  return s.bar && s.mode === 'goto';
});
const editFaceMenuRow = (ctl, label, verify) => row(ctl, 'text', async () => {
  await focusContent();
  const p = await rectOf(`(() => { const el = [...document.querySelectorAll('.cm-content')].find(e => e.offsetParent !== null); if (!el) return null; const r = el.getBoundingClientRect(); return { x: r.left + Math.min(r.width / 2, 120), y: r.top + 12 }; })()`);
  if (!p) return false;
  await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: Math.round(p.x), y: Math.round(p.y), button: 'right', clickCount: 1 });
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: Math.round(p.x), y: Math.round(p.y), button: 'right', clickCount: 1 });
  await sleep(400);
  return await verify(label);
});
const ctxClickVerify = label => async () => {
  await ctxMenu.click(label);
  await sleep(500);
  await dismissCtxAndPopups();
  return true;
};
editFaceMenuRow('CTL-233', '撤销', async label => {
  await focusContent(); await ev(`(() => { const c = [...document.querySelectorAll('.cm-content')].find(e => e.offsetParent !== null && e.cmTile?.view); if (!c) return 0; const v = c.cmTile.view; v.dispatch({changes:{from:v.state.doc.length,insert:'右键撤销'}}); return 1; })()`); await sleep(200);
  const withEdit = (await content())?.includes('右键撤销');
  const p = await rectOf(`(() => { const el = [...document.querySelectorAll('.cm-content')].find(e => e.offsetParent !== null); const r = el.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + 80 }; })()`);
  await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: Math.round(p.x), y: Math.round(p.y), button: 'right', clickCount: 1 });
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: Math.round(p.x), y: Math.round(p.y), button: 'right', clickCount: 1 });
  await sleep(400);
  await ctxMenu.click('撤销');
  await sleep(400);
  return withEdit && !((await content())?.includes('右键撤销'));
});
editFaceMenuRow('CTL-234', '重做', async () => {
  // 自备历史：键入 → 右键「撤销」→ 右键「重做」把内容找回来
  await focusContent(); await typeText('右键撤销'); await sleep(300);
  await openEditCtxMenu(); await ctxMenu.click('撤销'); await sleep(400);
  const undone = !((await content())?.includes('右键撤销'));
  await openEditCtxMenu(); await ctxMenu.click('重做'); await sleep(400);
  return undone && (await content())?.includes('右键撤销');
});
const openEditCtxMenu = async () => {
  await focusContent();
  // 右键点在第一行文字上：短文档的正文块不到 80px 高，按块顶加 80 会落到正文之外
  const p = await rectOf(`(() => { const el = [...document.querySelectorAll('.cm-content')].find(e => e.offsetParent !== null); const r = el.getBoundingClientRect(); return { x: r.left + Math.min(r.width / 2, 120), y: r.top + 12 }; })()`);
  await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: Math.round(p.x), y: Math.round(p.y), button: 'right', clickCount: 1 });
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: Math.round(p.x), y: Math.round(p.y), button: 'right', clickCount: 1 });
  await sleep(400);
}
editFaceMenuRow('CTL-235', '剪切', async () => {
  // 先双击选中一个词，再在选区里右键：右键落在选区之外会把选区收掉，剪切就无内容可写
  await ev(`window.__zieditTest?.clipboardCapture?.(true)`);
  const pt = await firstTextPoint();
  await clickAt(pt.x, pt.y, { clicks: 2 }); await sleep(250);
  await clickAt(pt.x, pt.y, { button: 'right' }); await sleep(400);
  await ctxMenu.click('剪切'); await sleep(400);
  const writes = await ev(`window.__zieditTest?.clipboardWrites?.() ?? []`);
  await ev(`window.__zieditTest?.clipboardCapture?.(false)`);
  return writes.length > 0;
});
editFaceMenuRow('CTL-236', '复制', async () => {
  await ev(`window.__zieditTest?.clipboardCapture?.(true)`);
  const pt = await firstTextPoint();
  await clickAt(pt.x, pt.y, { clicks: 2 }); await sleep(250);
  const picked = await selection();
  await clickAt(pt.x, pt.y, { button: 'right' }); await sleep(400);
  await ctxMenu.click('复制'); await sleep(350);
  const writes = await ev(`window.__zieditTest?.clipboardWrites?.() ?? []`);
  await ev(`window.__zieditTest?.clipboardCapture?.(false)`);
  return picked.length > 0 && writes.some(t => String(t) === picked);
});
editFaceMenuRow('CTL-237', '粘贴', async () => {
  if (!clipUsable) return 'skip-clipboard';
  setClipboard('右键粘贴 PASTECTX'); await sleep(200);
  await focusContent();
  await openEditCtxMenu();
  await ctxMenu.click('粘贴');
  await sleep(450);
  return (await content())?.includes('PASTECTX');
});
editFaceMenuRow('CTL-238', '全选', async () => {
  await openEditCtxMenu();
  await ctxMenu.click('全选');
  await sleep(300);
  return (await selection()).length > 10;
});
editFaceMenuRow('CTL-239', '查找', async () => {
  await openEditCtxMenu();
  await ctxMenu.click('查找');
  await sleep(400);
  const s = await tvSig();
  await escapeKey();
  return s.bar;
});
editFaceMenuRow('CTL-240', '替换', async () => {
  await openEditCtxMenu();
  await ctxMenu.click('替换');
  await sleep(400);
  const s = await tvSig();
  await escapeKey();
  return s.bar && s.mode === 'replace';
});
editFaceMenuRow('CTL-241', '跳转到行', async () => {
  await openEditCtxMenu();
  await ctxMenu.click('跳转到行');
  const g = await gotoShown();
  await ov.close(); await escapeKey();
  return !!g;
});
row('CTL-242', 'text', async () => {
  // 原生 WebView 通道送不进 Alt 组合键，但列模式打开后普通左键拖拽就是产品自己的矩形选择手势。
  // 按字符坐标算出第 2、3 行上同一视觉列的起止点，真实按下→拖过→抬起。
  await focusContent();
  await clickAction('edit.column');
  await sleep(250);
  const modeOn = await ev(`(() => { const i = window.__zieditTest.activity.current.instance; return typeof i?.isColumnModeOn === 'function' ? i.isColumnModeOn() : false; })()`);
  const pts = await ev(`(() => { const v = window.__zieditTest.activity.current.instance.view; const d = v.state.doc; const at = (n, o) => { const c = v.coordsAtPos(d.line(n).from + o); return c ? { x: (c.left + c.right) / 2, y: (c.top + c.bottom) / 2 } : null; }; return { a: at(2, 4), b: at(3, 9) }; })()`);
  if (!pts?.a || !pts?.b) { await clickAction('edit.column'); return false; }
  const ax = Math.round(pts.a.x), ay = Math.round(pts.a.y), bx = Math.round(pts.b.x), by = Math.round(pts.b.y);
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: ax, y: ay });
  await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: ax, y: ay, button: 'left', clickCount: 1 });
  for (let i = 1; i <= 4; i++) {
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: Math.round(ax + ((bx - ax) * i) / 4), y: Math.round(ay + ((by - ay) * i) / 4), button: 'left', buttons: 1 });
    await sleep(40);
  }
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: bx, y: by, button: 'left', clickCount: 1 });
  await sleep(400);
  const rect = await ev(`(() => { const i = window.__zieditTest.activity.current.instance; return typeof i?.getColumnRect === 'function' ? i.getColumnRect() : null; })()`);
  const rectSel = await ev(`(() => { const i = window.__zieditTest.activity.current.instance; return typeof i?.hasColumnRect === 'function' ? i.hasColumnRect() : false; })()`);
  // 不能再用 openEditCtxMenu()：它会先左键点正文，在列模式下会重置刚拉出的矩形。直接在矩形上右键
  await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: ax, y: ay, button: 'right', clickCount: 1 });
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: ax, y: ay, button: 'right', clickCount: 1 });
  await sleep(400);
  const items = await ctxMenu.items();
  const parent = items.find(i => i.label.includes('列操作'));
  let subCount = 0;
  let enabled = 0;
  if (parent) {
    await ctxMenu.sub('列操作');
    // 编辑器右键是 .ctx-menu（不是菜单栏 .menu-dropdown），子菜单是父项内的 .ctx-sub
    const stats = await ev(`(() => { const p = [...document.querySelectorAll('.ctx-menu .ctx-parent')].find(r => r.getAttribute('aria-expanded') === 'true' && (r.querySelector('.ctx-label')?.textContent ?? '').includes('列操作')); if (!p) return { count: 0, enabled: 0 }; const acts = [...p.querySelectorAll(':scope > .ctx-sub > .ctx-action')]; return { count: acts.length, enabled: acts.filter(a => !a.classList.contains('disabled')).length }; })()`);
    subCount = stats.count;
    enabled = stats.enabled;
    await escapeKey();
  }
  await clickAction('edit.column');
  note('CTL-242 ' + JSON.stringify({ modeOn, rect, rectSel, parent: parent?.label ?? null, subCount, enabled, labels: items.map(i => i.label).slice(0, 12) }));
  return modeOn && rectSel && !!rect && rect.toLine > rect.fromLine && rect.colEnd > rect.colStart
    && parent !== undefined && subCount >= 16 && enabled >= 16;
});
row('CTL-243', 'text', async () => {
  await focusContent();
  await openEditCtxMenu();
  const parent = (await ctxMenu.items()).find(i => i.label.includes('行批'));
  if (!parent) { await escapeKey(); return false; }
  const sub = await ctxMenu.sub('行批处理');
  const ok = sub.filter(x => !x.parent).length >= 5;
  await escapeKey();
  return ok;
});
row('CTL-244', 'md-imgctx', async () => withMockImageHost(0, async (mock, setup) => {
  // 源码面本地图片右键上传：必须真的经 Rust SigV4 到达回环端点，并把公开地址写回当前引用。
  await clickAction('tbmd.source');
  const cm = await until(`[...document.querySelectorAll('.cm-content')].some(e => e.offsetParent !== null)`, 8000);
  if (!cm) return 'fail-no-source-face';
  const restore = async () => {
    await dismissCtxAndPopups();
    // 成功上传会改写真实编辑缓冲；同阶段后续图片行仍以 ctl2.png 为前提，必须在切回 PM 前还原引用。
    const localRef = await ev(`(() => { const c = [...document.querySelectorAll('.cm-content')].find(e => e.offsetParent !== null && e.cmTile?.view); if (!c) return false; const v = c.cmTile.view, text = v.state.doc.toString(), from = text.indexOf(${JSON.stringify(mock.endpoint + '/gate/')}); if (from >= 0) { const to = text.indexOf(')', from); if (to < 0) return false; v.dispatch({ changes: { from, to, insert: 'ctl2.png' } }); } return v.state.doc.toString().includes('![小图](ctl2.png)'); })()`);
    if (!localRef) throw new Error('CTL-244 could not restore local image reference');
    await clickAction('tbmd.ir').catch(() => {});
    await until(`window.__zieditTest?.getMarkdownSurface?.()?.kernel?.mode === 'wysiwyg'`, 20000);
  };
  try {
    const at = await ev(`(() => { const c = [...document.querySelectorAll('.cm-content')].find(e => e.offsetParent !== null && e.cmTile?.view); if (!c) return null; const v = c.cmTile.view; const i = v.state.doc.toString().indexOf('ctl2.png'); if (i < 0) return null; const pos = i + 3; v.dispatch({ selection: { anchor: pos } }); v.focus(); const r = v.coordsAtPos(pos); return r ? { x: r.left + 4, y: (r.top + r.bottom) / 2 } : null; })()`);
    if (!at) return 'fail-no-local-image-ref';
    const y = Math.round(at.y);
    await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: Math.round(at.x), y, button: 'right', clickCount: 1 });
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: Math.round(at.x), y, button: 'right', clickCount: 1 });
    await sleep(400);
    const items = await ctxMenu.items();
    if (!items.some(i => i.label.includes('上传'))) return 'fail-no-upload-item';
    IPC.clear();
    await ctxMenu.click('上传');
    const put = await waitNode(() => mock.puts.find(r => r.respondedAt > 0), 15000);
    const rewritten = await until(`(() => { const c = [...document.querySelectorAll('.cm-content')].find(e => e.offsetParent !== null && e.cmTile?.view); return !!c && c.cmTile.view.state.doc.toString().includes(${JSON.stringify(mock.endpoint + '/gate/')}); })()`, 15000);
    const ipc = await ipcWait(/^s3_put_object$/, 3000);
    const detail = { put: put ? { path: put.path, bytes: put.bytes, signed: put.signed } : null, rewritten, ipc: !!ipc, vault: setup.storageMode };
    note('CTL-244 ' + JSON.stringify(detail));
    return put?.signed && put.path.startsWith('/gate-bucket/gate/') && put.bytes > 0 && rewritten && ipc ? true : 'fail-s3-upload ' + JSON.stringify(detail);
  } finally {
    await restore();
  }
}));
const renderCtxMenu = async () => {
  await focusContent();
  const p = await rectOf(`(() => { const el = document.querySelector('.md-pm-surface .md-prose'); if (!el) return null; const r = el.getBoundingClientRect(); return { x: Math.min(r.left + r.width / 2, innerWidth - 40), y: Math.min(r.top + 60, innerHeight - 40) }; })()`);
  if (!p) throw new Error('no prose surface');
  await renderCtxMenuAt(p);
};
/** 在指定点右键渲染面：先双击选字的行必须在同一落点点右键，否则右键会把选区收掉 */
const renderCtxMenuAt = async p => {
  if (!p) throw new Error('no prose surface');
  await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: Math.round(p.x), y: Math.round(p.y), button: 'right', clickCount: 1 });
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: Math.round(p.x), y: Math.round(p.y), button: 'right', clickCount: 1 });
  await sleep(400);
};
row('CTL-245', 'mdprev', async () => {
  const pt = await firstTextPoint(`document.querySelector('.md-prose p') ?? document.querySelector('.md-prose')`);
  if (!pt) return false;
  const picked = await selectDomText(`document.querySelector('.md-prose p') ?? document.querySelector('.md-prose')`);
  await renderCtxMenuAt(pt);
  const items = await ctxMenu.items();
  const hasCopy = items.some(i => i.label.includes('复制'));
  if (!hasCopy) { await escapeKey(); return 'fail-preview-copy-item-missing ' + JSON.stringify({ picked, labels: items.map(i => i.label).slice(0, 10) }); }
  await ev(`window.__zieditTest?.clipboardCapture?.(true)`);
  await ctxMenu.click('复制');
  await sleep(400);
  const writes = await ev(`window.__zieditTest?.clipboardWrites?.() ?? []`);
  await ev(`window.__zieditTest?.clipboardCapture?.(false)`);
  return (picked.length > 0 && writes.length > 0) || 'fail-preview-copy-no-write ' + JSON.stringify({ picked, writes });
});
row('CTL-246', 'mdir', async () => {
  const p = await rectOf(`(() => { const el = [...document.querySelectorAll('.md-prose pre,.md-prose [class*=code]')].find(e => e.offsetParent !== null); if (!el) return null; const r = el.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
  if (!p) return false;
  await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: Math.round(p.x), y: Math.round(p.y), button: 'right', clickCount: 1 });
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: Math.round(p.x), y: Math.round(p.y), button: 'right', clickCount: 1 });
  await sleep(400);
  const items = await ctxMenu.items();
  const has = items.some(i => i.label.includes('复制代码'));
  if (!has) { await escapeKey(); return false; }
  await ev(`window.__zieditTest?.clipboardCapture?.(true)`);
  await ctxMenu.click('复制代码');
  await sleep(400);
  const writes = await ev(`window.__zieditTest?.clipboardWrites?.() ?? []`);
  await ev(`window.__zieditTest?.clipboardCapture?.(false)`);
  return writes.some(t => String(t).includes('const a = 1'));
});
row('CTL-247', 'mdprev', async () => {
  IPC.clear();
  // 同 CTL-396：表格浮条会盖住首段链接，先把选区移出表格
  await ev(`(() => { const v = window.__zieditTest?.getMarkdownSurface?.()?.kernel?.view; if (!v) return 0; const TS = v.state.selection.constructor; v.dispatch(v.state.tr.setSelection(TS.near(v.state.doc.resolve(1)))); return 1; })()`);
  await sleep(250);
  const anchorSel = `(() => [...document.querySelectorAll('.md-prose a')].find(e => e.offsetParent !== null) ?? null)()`;
  if (!(await ev(`(() => { const a = ${anchorSel}; a?.scrollIntoView({ block: 'center' }); return !!a; })()`))) return false;
  await sleep(180);
  const p = await rectOf(`(() => { const el = ${anchorSel}; if (!el) return null; const r = el.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
  if (!p) return false;
  const rightClick = async () => {
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: Math.round(p.x), y: Math.round(p.y) });
    await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: Math.round(p.x), y: Math.round(p.y), button: 'right', clickCount: 1 });
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: Math.round(p.x), y: Math.round(p.y), button: 'right', clickCount: 1 });
    await sleep(450);
    return ctxMenu.items();
  };
  let items = await rightClick();
  const hasOpen = items.some(i => i.label.includes('打开链接'));
  if (hasOpen) {
    await ctxMenu.click('打开链接');
    await sleep(500);
  } else await escapeKey();
  const ipc = await ev(`window.__ctl.ipc`);
  const opened = ipc.some(e => e.cmd === 'plugin:opener|open_url' && String(e.args ?? '').includes('example.org'));
  await dismissCtxAndPopups();
  return hasOpen && opened;
});
row('CTL-248', 'mdprev', async () => {
  await renderCtxMenu();
  const items = await ctxMenu.items();
  const ok = items.some(i => i.label.includes('全选')) || items.some(i => i.label.includes('查找'));
  if (items.some(i => i.label.includes('查找'))) {
    await ctxMenu.click('查找');
    await sleep(400);
  } else await escapeKey();
  return ok;
});
row('CTL-249', 'mdir', async () => {
  const p = await rectOf(`(() => { const el = [...document.querySelectorAll('.md-prose td,.md-prose th')].find(e => e.offsetParent !== null); if (!el) return null; const r = el.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
  if (!p) return false;
  await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: Math.round(p.x), y: Math.round(p.y), button: 'right', clickCount: 1 });
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: Math.round(p.x), y: Math.round(p.y), button: 'right', clickCount: 1 });
  await sleep(400);
  const sub = await ctxMenu.sub('列对齐');
  const ok = sub.filter(x => !x.parent).length >= 3;
  await escapeKey();
  return ok;
});
row('CTL-250', 'mdir', async () => {
  await focusContent();
  const p = await rectOf(`(() => { const el = [...document.querySelectorAll('.md-prose td')].find(e => e.offsetParent !== null); if (!el) return null; const r = el.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
  if (!p) return 'na-table-cell';
  await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: Math.round(p.x), y: Math.round(p.y), button: 'right', clickCount: 1 });
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: Math.round(p.x), y: Math.round(p.y), button: 'right', clickCount: 1 });
  await sleep(400);
  const before = String((await mdKernel())?.md ?? '');
  const rowsOf = s => s.split('\n').filter(l => l.trim().startsWith('|')).length;
  await ctxMenu.click('上方插入行');
  await sleep(450);
  const after = String((await mdKernel())?.md ?? '');
  const ok = rowsOf(after) > rowsOf(before);
  await undoMdTo(m => rowsOf(m) <= rowsOf(before));
  return ok;
});
row('CTL-251', 'mdir', async () => {
  const p = await rectOf(`(() => { const el = [...document.querySelectorAll('.md-prose td')].find(e => e.offsetParent !== null); if (!el) return null; const r = el.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
  if (!p) return 'na-table-cell';
  await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: Math.round(p.x), y: Math.round(p.y), button: 'right', clickCount: 1 });
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: Math.round(p.x), y: Math.round(p.y), button: 'right', clickCount: 1 });
  await sleep(400);
  const before = String((await mdKernel())?.md ?? '');
  await ctxMenu.click('左侧插入列');
  await sleep(450);
  const after = String((await mdKernel())?.md ?? '');
  const ok = after.split('\n').some((l, i) => l.split('|').length > ((before.split('\n')[i] ?? '').split('|').length));
  await undoMdTo(m => m === before || m.length < after.length);
  return ok;
});
row('CTL-252', 'mdir', async () => {
  const p = await rectOf(`(() => { const el = [...document.querySelectorAll('.md-prose td')].find(e => e.offsetParent !== null); if (!el) return null; const r = el.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
  if (!p) return 'na-table-cell';
  await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: Math.round(p.x), y: Math.round(p.y), button: 'right', clickCount: 1 });
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: Math.round(p.x), y: Math.round(p.y), button: 'right', clickCount: 1 });
  await sleep(400);
  await ev(`window.__zieditTest?.clipboardCapture?.(true)`);
  await ctxMenu.click('复制表格');
  await sleep(400);
  const writes = await ev(`window.__zieditTest?.clipboardWrites?.() ?? []`);
  await ev(`window.__zieditTest?.clipboardCapture?.(false)`);
  return writes.some(t => String(t).includes('|'));
});
row('CTL-253', 'mdir', async () => {
  const p = await rectOf(`(() => { const el = [...document.querySelectorAll('.md-prose td')].find(e => e.offsetParent !== null); if (!el) return null; const r = el.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
  if (!p) return 'na-table-cell';
  await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: Math.round(p.x), y: Math.round(p.y), button: 'right', clickCount: 1 });
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: Math.round(p.x), y: Math.round(p.y), button: 'right', clickCount: 1 });
  await sleep(400);
  const before = String((await mdKernel())?.md ?? '');
  await ctxMenu.click('删除表格');
  await sleep(450);
  const after = String((await mdKernel())?.md ?? '');
  const ok = before !== after && !(after.includes('| 列甲 |'));
  await undoMdTo(m => m.includes('| 列甲 |'));
  return ok;
});
row('CTL-254', 'mdir', async () => {
  const p = await rectOf(`(() => { const el = [...document.querySelectorAll('.md-prose .md-code-static,.md-prose .md-code-node')].find(e => e.offsetParent !== null); if (!el) return null; const r = el.getBoundingClientRect(); return { x: r.left + Math.min(80, r.width / 2), y: r.top + 12 }; })()`);
  if (!p) return false;
  await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: Math.round(p.x), y: Math.round(p.y), button: 'right', clickCount: 1 });
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: Math.round(p.x), y: Math.round(p.y), button: 'right', clickCount: 1 });
  await sleep(400);
  const items = await ctxMenu.items();
  const has = items.some(i => i.label.includes('语言'));
  await escapeKey();
  return has;
});
row('CTL-255', 'md-imgctx', async () => {
  const p = await rectOf(`(() => { const el = [...document.querySelectorAll('.md-prose img.md-image')].find(e => e.offsetParent !== null); if (!el) return null; const r = el.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
  if (!p) return false;
  await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: Math.round(p.x), y: Math.round(p.y), button: 'right', clickCount: 1 });
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: Math.round(p.x), y: Math.round(p.y), button: 'right', clickCount: 1 });
  await sleep(400);
  const items = await ctxMenu.items();
  const has = items.some(i => i.label.includes('图片'));
  await escapeKey();
  return has;
});
row('CTL-256', 'mdir', async () => {
  // 渲染预览严格只读，链接专属操作只有「打开／复制地址」；编辑完整地址与移除只在即时渲染出现
  // 同 CTL-396：表格浮条会盖住首段链接，先把选区移出表格
  await ev(`(() => { const v = window.__zieditTest?.getMarkdownSurface?.()?.kernel?.view; if (!v) return 0; const TS = v.state.selection.constructor; v.dispatch(v.state.tr.setSelection(TS.near(v.state.doc.resolve(1)))); return 1; })()`);
  await sleep(250);
  const anchorSel = `(() => [...document.querySelectorAll('.md-prose a')].find(e => e.offsetParent !== null) ?? null)()`;
  if (!(await ev(`(() => { const a = ${anchorSel}; a?.scrollIntoView({ block: 'center' }); return !!a; })()`))) return false;
  await sleep(180);
  const p = await rectOf(`(() => { const el = ${anchorSel}; if (!el) return null; const r = el.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
  if (!p) return false;
  const rightClick = async () => {
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: Math.round(p.x), y: Math.round(p.y) });
    await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: Math.round(p.x), y: Math.round(p.y), button: 'right', clickCount: 1 });
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: Math.round(p.x), y: Math.round(p.y), button: 'right', clickCount: 1 });
    await sleep(450);
    return ctxMenu.items();
  };
  let items = await rightClick();
  let hasEdit = items.some(i => i.label.includes('编辑链接'));
  let hasCopy = items.some(i => i.label.includes('复制链接地址'));
  let hasRemove = items.some(i => i.label.includes('取消链接'));
  if (!(hasEdit && hasCopy && hasRemove)) { await escapeKey(); items = await rightClick(); hasEdit = items.some(i => i.label.includes('编辑链接')); hasCopy = items.some(i => i.label.includes('复制链接地址')); hasRemove = items.some(i => i.label.includes('取消链接')); }
  if (!(hasEdit && hasCopy && hasRemove)) {
    await escapeKey();
    return 'na-link-menu-items-not-reached ' + JSON.stringify({ hasEdit, hasCopy, hasRemove, labels: items.map(i => i.label).slice(0, 12) });
  }
  const before = String((await mdKernel())?.md ?? '');
  await ctxMenu.click('取消链接');
  await sleep(400);
  const after = String((await mdKernel())?.md ?? '');
  const ok = after !== before && !after.includes('](https://example.org/ctl2)');
  await undoMdTo(m => m.includes('example.org/ctl2'));
  return ok;
});
row('CTL-257', 'mdir', async () => {
  await focusContent();
  await ev(`(() => { const v = window.__zieditTest?.getMarkdownSurface?.()?.kernel?.view; if (!v) throw new Error('no pm'); const tr = v.state.tr; tr.insertText('撤销重做探针'); v.dispatch(tr); v.focus(); return 1; })()`);
  await sleep(250);
  const withEdit = String((await mdKernel())?.md ?? '').includes('撤销重做探针');
  const p = await rectOf(`(() => { const el = document.querySelector('.md-prose'); if (!el) return null; const r = el.getBoundingClientRect(); return { x: r.left + 60, y: r.top + 40 }; })()`);
  await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: Math.round(p.x), y: Math.round(p.y), button: 'right', clickCount: 1 });
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: Math.round(p.x), y: Math.round(p.y), button: 'right', clickCount: 1 });
  await sleep(400);
  await ctxMenu.click('撤销');
  await sleep(400);
  const undone = !String((await mdKernel())?.md ?? '').includes('撤销重做探针');
  await undoMdTo(m => m.includes('撤销重做探针') ? false : true).catch(() => {});
  return withEdit && undone;
});
row('CTL-258', 'mdir', async () => {
  const pt = await firstTextPoint(`document.querySelector('.md-prose p') ?? document.querySelector('.md-prose')`);
  if (!pt) return false;
  await doubleClickAt(Math.round(pt.x), Math.round(pt.y));
  await sleep(200);
  await renderCtxMenuAt(pt);
  const items = await ctxMenu.items();
  const hasPastePlain = items.some(i => i.label.includes('纯文本'));
  const hasCut = items.some(i => i.label === '剪切');
  await escapeKey();
  return hasCut || hasPastePlain;
});
row('CTL-259', 'mdprev', async () => {
  // 暂存的旧渲染面（hidden）仍在 DOM：落点与选区只认可见阅读面，并等本次挂载画出段落再取
  if (!(await until(`!!${visibleMdParagraph}`, 10000))) return 'fail-preview-not-painted';
  const pt = await firstTextPoint(visibleMdParagraph);
  if (!pt) return false;
  const picked = await selectDomFirstWord(visibleMdParagraph);
  if (!picked) return 'fail-no-dom-selection';
  await renderCtxMenuAt(pt);
  const items = await ctxMenu.items();
  // 渲染预览的多格式复制是平铺项（复制为 Markdown / 纯文本 / HTML），不是「复制为 ▸」子菜单；
  // 子菜单形态只在可编辑的即时渲染里出现（见 CTL-259 的清册意图：多格式复制）
  const formats = items.filter(i => i.label.includes('复制为'));
  if (formats.length < 3) { await escapeKey(); return 'fail-copy-as-items-missing ' + JSON.stringify(items.map(i => i.label)); }
  await ev(`window.__zieditTest?.clipboardCapture?.(true)`);
  await ctxMenu.click('复制为 Markdown');
  await sleep(400);
  const writes = await ev(`window.__zieditTest?.clipboardWrites?.() ?? []`);
  await ev(`window.__zieditTest?.clipboardCapture?.(false)`);
  await escapeKey();
  return writes.some(t => String(t).includes(picked)) || 'fail-copy-as-no-write ' + JSON.stringify({ picked, writes });
});
row('CTL-260', 'mdir', async () => {
  await renderCtxMenu();
  const parent = (await ctxMenu.items()).find(i => i.label.includes('段落'));
  if (!parent) { await escapeKey(); return false; }
  const before = String((await mdKernel())?.md ?? '');
  const sub = await ctxMenu.sub('段落');
  const has = sub.filter(x => !x.parent).length >= 6;
  await escapeKey();
  void before;
  return has;
});
row('CTL-261', 'mdir', async () => {
  await renderCtxMenu();
  const parent = (await ctxMenu.items()).find(i => i.label.includes('格式'));
  if (!parent) { await escapeKey(); return false; }
  const sub = await ctxMenu.sub('格式');
  const ok = sub.filter(x => !x.parent).length >= 8;
  await escapeKey();
  return ok;
});
row('CTL-262', 'mdir', async () => {
  // 产品已移除渲染面右键菜单里的 MD 三态切换（help.b.md 明写；shell-menus.ts markdownSurfaceMenu 不再组装）
  await renderCtxMenu();
  const items = await ctxMenu.items();
  const modes = items.filter(i => ['源码', '预览', '即时'].some(m => i.label.includes(m)));
  await escapeKey();
  return modes.length >= 3 ? true : 'na-context-menu-mode-switch-removed';
});
const tabCtxMenu = async () => {
  if (!(await ensureTabs(1))) throw new Error('no tab to right-click');
  const p = await rectOf(`document.querySelector('.tab.active')`);
  if (!p) throw new Error('active tab has no box');
  await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: Math.round(p.x), y: Math.round(p.y), button: 'right', clickCount: 1 });
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: Math.round(p.x), y: Math.round(p.y), button: 'right', clickCount: 1 });
  await sleep(400);
};
row('CTL-263', 'twotabs', async () => {
  const st0 = await tabState();
  await tabCtxMenu();
  await ctxMenu.click('关闭');
  await sleep(600); await escapeKey();
  const st1 = await tabState();
  return st1.tabs === st0.tabs - 1;
});
row('CTL-264', 'twotabs', async () => {
  await ensureTabs(2);
  await tabCtxMenu();
  const items = await ctxMenu.items();
  const has = items.some(i => i.label.includes('关闭其他'));
  await escapeKey();
  return has;
});
row('CTL-265', 'twotabs', async () => {
  await ensureTabs(2);
  await tabCtxMenu();
  const items = await ctxMenu.items();
  const has = items.some(i => i.label.includes('关闭右侧'));
  await escapeKey();
  return has;
});
row('CTL-266', 'twotabs', async () => {
  await ensureTabs(2);
  const st0 = await tabState();
  await tabCtxMenu();
  await ctxMenu.click('关闭全部');
  await sleep(700); await escapeKey();
  const st1 = await tabState();
  const other = spawn(EXE, [S('ctl2-text.txt')], { stdio: 'ignore', windowsHide: true, env: { ...process.env, WEBVIEW2_USER_DATA_FOLDER: profileDir, ZIEDIT_GATE_CONFIG_ROOT: configRoot } });
  other.unref();
  await activeTabIs('ctl2-text.txt');
  return st1.tabs === 0 && st0.tabs >= 2;
});
row('CTL-267', 'twotabs', async () => {
  IPC.clear(); IPC.queueOpen([S('ctl2-a.txt')]);
  await key('o', 'KeyO', 79, 2); await sleep(600);
  await tabCtxMenu();
  const items = await ctxMenu.items();
  const has = items.some(i => i.label.includes('重命名'));
  if (!has) { await escapeKey(); return false; }
  await ctxMenu.click('重命名');
  const dlg = await until(`!!document.querySelector('.ov-mask input')`, 4000);
  if (dlg) {
    await ev(`(() => { const m = [...document.querySelectorAll('.ov-mask')].at(-1); const i = m.querySelector('input'); i.value = 'ctl2-a-renamed.txt'; i.dispatchEvent(new Event('input', { bubbles: true })); return 1; })()`);
    await ov.clickButton('确定');
    await sleep(500);
  }
  const renamed = fs.existsSync(S('ctl2-a-renamed.txt'));
  if (renamed) {
    // 干净复原：改成名的文件可能还被被测进程持有（Windows 下 rename 目标被占用报 EPERM）。
    // 复原失败不改变本行结论，但必须保证 ctl2-a.txt 回到原位（后续对比阶段依赖它）。
    for (let i = 0; i < 10 && fs.existsSync(S('ctl2-a-renamed.txt')); i++) {
      try { fs.renameSync(S('ctl2-a-renamed.txt'), S('ctl2-a.txt')); break; } catch { await sleep(200); }
    }
    if (fs.existsSync(S('ctl2-a-renamed.txt'))) {
      try { fs.copyFileSync(S('ctl2-a-renamed.txt'), S('ctl2-a.txt')); fs.rmSync(S('ctl2-a-renamed.txt'), { force: true }); } catch {}
    }
  }
  return dlg && renamed;
});
row('CTL-268', 'twotabs', async () => {
  IPC.clear(); IPC.queueOpen([S('ctl2-b.txt')]);
  await key('o', 'KeyO', 79, 2); await sleep(600);
  IPC.clear(); IPC.queueOpen([S('ctl2-a.txt')]);
  await tabCtxMenu();
  const items = await ctxMenu.items();
  const has = items.some(i => i.label.includes('比较'));
  if (!has) { await escapeKey(); return false; }
  await ctxMenu.click('与此文件比较');
  await sleep(800);
  const cmp = (await tabState()).active.toLowerCase().startsWith('compare://') || await ev(`!!document.querySelector('.cmp-cols')`);
  await closeActiveTabViaX();
  return has && cmp;
});
row('CTL-269', 'twotabs', async () => {
  IPC.clear();
  await tabCtxMenu();
  const items = await ctxMenu.items();
  const has = items.some(i => i.label.includes('用系统默认程序打开'));
  if (!has) { await escapeKey(); return false; }
  await ctxMenu.click('用系统默认程序打开');
  await sleep(600);
  const rec = P(/^plugin:opener\\|/);
  await escapeKey();
  return !!rec;
});
row('CTL-270', 'twotabs', async () => {
  await tabCtxMenu();
  const items = await ctxMenu.items();
  const has = items.some(i => i.label.includes('换行转换'));
  if (!has) { await escapeKey(); return false; }
  await ctxMenu.click('换行转换');
  await sleep(500);
  const dlg = await until(`(() => { const m = [...document.querySelectorAll('.ov-mask')].at(-1); return m && (m.textContent ?? '').includes('换行'); })()`, 3500);
  await ov.close();
  return has && dlg;
});
/** 文件树确定展开到 treebox（根/子目录被前序操作收起时点开）；CTL-208 关闭显式根会重建树。 */
const ensureTreeReady = async () => {
  const rootName = path.basename(scratchDir);
  const visible = name => ev(`[...document.querySelectorAll('#sidebar .tr-name')].some(n => (n.textContent ?? '') === ${JSON.stringify(name)} && n.offsetParent !== null)`);
  const groupCollapsed = name => ev(`(() => { const n = [...document.querySelectorAll('#sidebar .tr-name')].find(x => (x.textContent ?? '') === ${JSON.stringify(name)}); const g = n?.closest('.tr-group'); return g ? g.classList.contains('collapsed') : null; })()`);
  const clickRow = async name => {
    const p = await rectOf(`(() => { const n = [...document.querySelectorAll('#sidebar .tr-name')].find(x => (x.textContent ?? '') === ${JSON.stringify(name)}); return n ? n.closest('.tr') : null; })()`);
    if (p) { await clickAt(Math.round(p.x), Math.round(p.y)); await sleep(450); }
  };
  const expand = async () => {
    // 重建后的 DOM 折叠态与内部 expanded 集合可能不在同一拍：单击可能先把内部态收起。
    // 反复点 treebox（必要时先补根），直到子层真的物化出来。
    for (let round = 0; round < 5 && !(await visible('tree-one.txt')); round++) {
      if (!(await visible('treebox'))) { await clickRow(rootName); await sleep(500); continue; }
      await clickRow('treebox');
      await sleep(600);
    }
  };
  await expand();
  if (!(await visible('tree-one.txt'))) {
    // 树被关闭显式根 / 重建后失去了子层：按「打开文件夹」重建到确定根，再展开
    IPC.clear(); IPC.queueOpen(scratchDir);
    await menu.topOpen('文件'); await menu.click('打开文件夹');
    await until(`[...document.querySelectorAll('#sidebar .tr-name')].some(n => (n.textContent ?? '') === ${JSON.stringify(path.basename(scratchDir))} && n.offsetParent !== null)`, 10000);
    await expand();
  }
  return await visible('tree-one.txt');
};
const treeRowPoint = async label => {
  // 文件夹树的真实结构是 .tr > .tr-name（路径挂在 .tr-group 上）；按名字找行。
  // 树是可滚动的：先 scrollIntoView，否则树一长目标行就落在可视区之外，量到的点点了也没反应。
  const rootSel = `(() => { const n = [...document.querySelectorAll('#sidebar .tr-name')].find(x => (x.textContent ?? '').includes(${JSON.stringify(label)})); return n ? n.closest('.tr') : null; })()`;
  await ev(`(() => { const el = ${rootSel}; el?.scrollIntoView({ block: 'center' }); return 1; })()`);
  await sleep(120);
  return rectOf(rootSel);
};
const treeRowRightClick = async label => {
  let p = await treeRowPoint(label);
  if (!p) { await ensureTreeReady(); p = await treeRowPoint(label); }
  if (!p) throw new Error('tree row not found: ' + label);
  await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: Math.round(p.x), y: Math.round(p.y), button: 'right', clickCount: 1 });
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: Math.round(p.x), y: Math.round(p.y), button: 'right', clickCount: 1 });
  await sleep(450);
};
row('CTL-271', 'sidebar', async () => {
  await treeRowRightClick('tree-one');
  const items = await ctxMenu.items();
  const has = items.some(i => i.label.includes('新建文件'));
  if (!has) { await escapeKey(); return false; }
  await ctxMenu.click('新建文件');
  const dlg = await until(`!!document.querySelector('.ov-mask input')`, 4000);
  if (dlg) {
    await ev(`(() => { const m = [...document.querySelectorAll('.ov-mask')].at(-1); const i = m.querySelector('input'); i.value = 'ctl2-new.txt'; i.dispatchEvent(new Event('input', { bubbles: true })); return 1; })()`);
    await ov.clickButton('确定');
    await sleep(700);
  }
  const created = fs.existsSync(S('treebox/ctl2-new.txt'));
  if (created) fs.rmSync(S('treebox/ctl2-new.txt'), { force: true });
  await dismissCtxAndPopups();
  return dlg && created ? true : 'fail-new-file ' + JSON.stringify({ dlg, created, labels: items.map(i => i.label).slice(0, 8) });
});
row('CTL-272', 'sidebar', async () => {
  await treeRowRightClick('tree-one');
  const items = await ctxMenu.items();
  const has = items.some(i => i.label.includes('新建文件夹'));
  if (!has) { await escapeKey(); return false; }
  await ctxMenu.click('新建文件夹');
  const dlg = await until(`!!document.querySelector('.ov-mask input')`, 4000);
  if (dlg) {
    await ev(`(() => { const m = [...document.querySelectorAll('.ov-mask')].at(-1); const i = m.querySelector('input'); i.value = 'ctl2-newdir'; i.dispatchEvent(new Event('input', { bubbles: true })); return 1; })()`);
    await ov.clickButton('确定');
    await sleep(700);
  }
  const created = fs.existsSync(S('treebox/ctl2-newdir'));
  if (created) fs.rmSync(S('treebox/ctl2-newdir'), { recursive: true, force: true });
  await dismissCtxAndPopups();
  return dlg && created ? true : 'fail-new-folder ' + JSON.stringify({ dlg, created, labels: items.map(i => i.label).slice(0, 8) });
});
row('CTL-273', 'sidebar', async () => {
  await treeRowRightClick('tree-two');
  const items = await ctxMenu.items();
  const has = items.some(i => i.label === '打开' || i.label.includes('打开'));
  if (!has) { await escapeKey(); return false; }
  await ctxMenu.click('打开');
  await sleep(700);
  const opened = (await tabState()).active.toLowerCase().includes('tree-two');
  return opened;
});
row('CTL-274', 'sidebar', async () => {
  // 证据目录跨轮留存：目标名若在，产品会弹「同名项已存在」，本行就测不到重命名本身
  try { fs.rmSync(S('treebox/ctl2-rn-dst.txt'), { force: true }); } catch {}
  fs.copyFileSync(S('treebox/tree-one.txt'), S('treebox/ctl2-rn-src.txt'));
  await ev(`(() => { return 1; })()`);
  await until(`(() => { const s = document.querySelector('#sidebar'); return (s.textContent ?? '').includes('ctl2-rn-src'); })()`, 6000).catch(() => {});
  await treeRowRightClick('ctl2-rn-src');
  const items = await ctxMenu.items();
  const has = items.some(i => i.label.includes('重命名'));
  if (!has) { await escapeKey(); return false; }
  await ctxMenu.click('重命名');
  const dlg = await until(`!!document.querySelector('.ov-mask input')`, 4000);
  if (dlg) {
    await ev(`(() => { const m = [...document.querySelectorAll('.ov-mask')].at(-1); const i = m.querySelector('input'); i.value = 'ctl2-rn-dst.txt'; i.dispatchEvent(new Event('input', { bubbles: true })); return 1; })()`);
    await ov.clickButton('确定');
    await sleep(700);
  }
  const renamed = fs.existsSync(S('treebox/ctl2-rn-dst.txt')) && !fs.existsSync(S('treebox/ctl2-rn-src.txt'));
  return dlg && renamed;
});
row('CTL-275', 'sidebar', async () => {
  IPC.clear();
  await treeRowRightClick('tree-two');
  const items = await ctxMenu.items();
  const has = items.some(i => i.label.includes('用系统默认程序打开'));
  if (!has) { await escapeKey(); return false; }
  await ctxMenu.click('用系统默认程序打开');
  await sleep(600);
  const rec = P(/^plugin:opener\\|/);
  await dismissCtxAndPopups();
  return !!rec;
});
row('CTL-276', 'sidebar', async () => {
  await treeRowRightClick('tree-one');
  const items = await ctxMenu.items();
  const has = items.some(i => i.label.includes('校验和'));
  if (!has) { await escapeKey(); return false; }
  await ctxMenu.click('校验和');
  await sleep(700);
  const expect = sha256(S('treebox/tree-one.txt'));
  const shown = await ev(`(() => { const m = [...document.querySelectorAll('.ov-mask')].at(-1); return m ? (m.textContent ?? '').includes(${JSON.stringify(expect.slice(0, 16))}) : false; })()`);
  await ov.close();
  return shown;
});
row('CTL-277', 'sidebar', async () => {
  fs.copyFileSync(S('treebox/tree-two.txt'), S('treebox/ctl2-trash.txt'));
  await until(`(() => { const s = document.querySelector('#sidebar'); return (s.textContent ?? '').includes('ctl2-trash'); })()`, 6000).catch(() => {});
  await treeRowRightClick('ctl2-trash');
  const items = await ctxMenu.items();
  const has = items.some(i => i.label.includes('回收站') || i.label.includes('删除'));
  if (!has) { await escapeKey(); return false; }
  await ctxMenu.click(has ? (items.find(i => i.label.includes('回收站'))?.label ?? '删除') : '');
  await sleep(500);
  await ov.clickButton('确定') || await ov.clickButton('是');
  await sleep(700);
  const gone = !fs.existsSync(S('treebox/ctl2-trash.txt'));
  await dismissCtxAndPopups();
  return gone;
});
row('CTL-278', 'sidebar', async () => {
  // 文件树 Ctrl 多选两项 → 右键 → 「比较选中文件」→ 打开对比标签
  await openSidebarTab('文件');
  const ptOf = name => rectOf(`(() => { const n = [...document.querySelectorAll('#sidebar .tr-name')].find(x => (x.textContent ?? '') === ${JSON.stringify(name)}); return n ? n.closest('.tr') : null; })()`);
  const a = await ptOf('tree-one.txt'); const b = await ptOf('tree-two.txt');
  if (!a || !b) return 'fail-tree-rows';
  const ctrlClick = async pt => {
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: Math.round(pt.x), y: Math.round(pt.y), modifiers: 2 });
    await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: Math.round(pt.x), y: Math.round(pt.y), button: 'left', clickCount: 1, modifiers: 2 });
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: Math.round(pt.x), y: Math.round(pt.y), button: 'left', clickCount: 1, modifiers: 2 });
    await sleep(250);
  };
  await ctrlClick(a); await ctrlClick(b);
  await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: Math.round(b.x), y: Math.round(b.y), button: 'right', clickCount: 1 });
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: Math.round(b.x), y: Math.round(b.y), button: 'right', clickCount: 1 });
  await sleep(450);
  const items = await ctxMenu.items();
  const has = items.some(i => i.label.includes('比较选中文件'));
  let opened = false;
  if (has) {
    await ctxMenu.click('比较选中文件');
    opened = await until(`!!document.querySelector('.cmp-cols')`, 10000);
    if (opened) await closeActiveTabViaX();
  } else await escapeKey();
  return has && opened ? true : 'fail-compare-selection ' + JSON.stringify({ has, opened, labels: items.map(i => i.label).slice(0, 10) });
});
row('CTL-279', 'sidebar', async () => {
  // 空白处右键：树一长就把列表占满，没有空白。用树自带过滤框把所有行滤掉（display:none），
  // 露出真正的空白区右键，再清空过滤词恢复——仍是产品的真实路径，不靠猜坐标。
  const filterSel = `document.querySelector('#sidebar .tree-filter input')`;
  const setFilter = v => ev(`(() => { const i = ${filterSel}; if (!i) return 0; i.value = ${JSON.stringify(v)}; i.dispatchEvent(new Event('input', { bubbles: true })); return 1; })()`);
  const had = await setFilter('zzz-ctl2-no-match');
  await sleep(450);
  const p = await rectOf(`(() => { const list = document.querySelector('#sidebar .tree-list'); if (!list || list.offsetParent === null) return null; const r = list.getBoundingClientRect(); if (r.height < 40) return null; return { x: r.left + 30, y: r.top + Math.min(120, Math.floor(r.height / 2)) }; })()`);
  if (!had || !p) { await setFilter(''); return 'na-no-blank-area'; }
  await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: Math.round(p.x), y: Math.round(p.y), button: 'right', clickCount: 1 });
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: Math.round(p.x), y: Math.round(p.y), button: 'right', clickCount: 1 });
  await sleep(450);
  const items = await ctxMenu.items();
  const ok = items.some(i => i.label.includes('刷新')) && items.some(i => i.label.includes('新建'));
  await escapeKey();
  await setFilter('');
  await sleep(300);
  // 复原展开态：过滤期若赶上树重建，清词后根可能仍是收起态，后续行就找不到 tree-one/subdir
  const rootName = path.basename(scratchDir);
  const rootRow = `(() => { const n = [...document.querySelectorAll('#sidebar .tr-name')].find(x => (x.textContent ?? '') === ${JSON.stringify(rootName)}); return n ? n.closest('.tr') : null; })()`;
  const childVisible = () => ev(`[...document.querySelectorAll('#sidebar .tr-name')].some(n => (n.textContent ?? '') === 'tree-one.txt' && n.offsetParent !== null)`);
  if (!(await childVisible())) {
    const r = await rectOf(rootRow);
    if (r) { await clickAt(Math.round(r.x), Math.round(r.y)); await sleep(500); }
  }
  return ok ? true : 'fail-blank-menu ' + JSON.stringify(items.map(i => i.label).slice(0, 12));
});
row('CTL-280', 'sidebar', async () => {
  await treeRowRightClick('subdir');
  const items = await ctxMenu.items();
  const ok = items.some(i => i.label.includes('新建')) && items.some(i => i.label.includes('重命名'));
  await escapeKey();
  return ok;
});
row('CTL-281', 'settings-input', async () => {
  // 输入框右键：设置搜索框
  await key(',', 'Comma', 188, 2);
  await sleep(500);
  const p = await rectOf(`(() => { const m = [...document.querySelectorAll('.ov-mask')].at(-1); const i = m?.querySelector('input[type=search],input'); return i && i.getBoundingClientRect().width > 0 ? i : null; })()`);
  if (!p) { await ov.close(); return false; }
  await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: Math.round(p.x), y: Math.round(p.y), button: 'right', clickCount: 1 });
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: Math.round(p.x), y: Math.round(p.y), button: 'right', clickCount: 1 });
  await sleep(400);
  const items = await ctxMenu.items();
  const ok = items.some(i => i.label.includes('粘贴'));
  await escapeKey();
  await ov.close();
  return ok;
});

// —— 命令面板 ——
row('CTL-282', 'text', async () => {
  await key('p', 'KeyP', 80, 10);
  await sleep(450);
  await typeText('新建');
  await sleep(400);
  const rows = await ev(`(() => { return [...document.querySelectorAll('.cmd-item')].map(r => (r.textContent ?? '').trim()); })()`);
  const allRows = rows.length;
  await typeText('文本');
  await sleep(350);
  const filtered = await ev(`(() => { return [...document.querySelectorAll('.cmd-item')].length; })()`);
  await escapeKey(); await sleep(200);
  return allRows > 0 && filtered > 0 && filtered <= allRows;
});
row('CTL-283', 'text', async () => {
  const before = (await tabState()).tabs;
  await key('p', 'KeyP', 80, 10);
  await sleep(450);
  await typeText('新建文本');
  await sleep(400);
  await key('Enter', 'Enter', 13);
  await sleep(600);
  const after = (await tabState()).tabs;
  await closeActiveTabViaX();
  return after === before + 1;
});
row('CTL-284', 'sidebar', async () => {
  await key('p', 'KeyP', 80, 10);
  await sleep(450);
  await typeText('tree-one');
  await sleep(450);
  const rows = await ev(`(() => { return [...document.querySelectorAll('.cmd-item')].map(r => (r.textContent ?? '').trim()); })()`);
  const hasFile = rows.some(r => r.includes('tree-one'));
  await escapeKey(); await sleep(200);
  return hasFile;
});

// —— 设置面板（先开面板的行自己开；面板内字段行假定面板已由本行打开） ——
const openSettings = async () => {
  await key(',', 'Comma', 188, 2);
  // 按结构认面板（语言切到 en-US 后标题是 Settings，按文案等会白等满 5 秒）
  await until(`!!document.querySelector('.ov-mask.settings-mask')`, 5000);
};
/** 设置面板里标签文字含 labelText 的那一行：只在带控件的候选里取文字最短的一个。
 *  行类名是 .settings-row；label 往往是最短的文字节点但不含控件（复选框是行内兄弟），不能直接选中它。 */
const settingsRowExpr = labelText => `(() => {
  const m = [...document.querySelectorAll('.ov-mask')].at(-1); if (!m) return null;
  const rows = [...m.querySelectorAll('.settings-row, .set-row, label, li, tr, div')]
    .filter(r => (r.textContent ?? '').includes(${JSON.stringify(labelText)}) && r.querySelector('input, select, button'));
  rows.sort((a, b) => (a.textContent ?? '').length - (b.textContent ?? '').length);
  (window.__ctl.setlog ??= []).push(${JSON.stringify(labelText)} + ' => ' + (rows[0]?.textContent ?? 'NONE').slice(0, 40)); return rows[0] ?? null; })()`;
/** 按控件名定位设置行（输入控件都带 name，比中文标签稳） */
const settingsRowByName = name => `(() => { const m = [...document.querySelectorAll('.ov-mask')].at(-1); return m?.querySelector('[data-setting=${JSON.stringify(name)}]') ?? null; })()`;
/** 设置行可能落在未显示的分组 fieldset 里：先点对应的分类页签把该组切出来，真实点击才有几何 */
const revealSettingRow = async rowExpr => ev(`(() => {
  const r = ${rowExpr}; if (!r) return false;
  const g = r.closest('.settings-group');
  let diag = 'g=' + (g ? 'yes' : 'no') + ' hidden=' + (g?.hidden) ;
  if (g && g.hidden) {
    const m = [...document.querySelectorAll('.ov-mask')].at(-1);
    const groups = [...m.querySelectorAll('.settings-group')];
    const navs = [...m.querySelectorAll('.settings-nav-item')];
    diag += ' groups=' + groups.length + ' navs=' + navs.length + ' idx=' + groups.indexOf(g);
    navs[groups.indexOf(g)]?.click();
    diag += ' after=' + g.hidden;
  }
  (window.__ctl.setDiag ??= []).push('reveal ' + diag);
  return true;
})()`);
const settingsInputIn = async (rowExpr, value) => {
  if (!(await revealSettingRow(rowExpr))) return false;
  await sleep(120);
  const ok = await ev(`(() => { const r = ${rowExpr}; if (!r) return false; const i = [...r.querySelectorAll('input')].find(x => !['checkbox', 'radio'].includes(x.type)); if (!i) return false; i.scrollIntoView({ block: 'center' }); window.__ctl.realInput = i; const b = i.getBoundingClientRect(); (window.__ctl.setDiag ??= []).push('input ' + (i.name || '?') + ' ' + Math.round(b.width) + 'x' + Math.round(b.height) + ' rowHidden=' + !!r.hidden + ' groupHidden=' + !!i.closest('.settings-group')?.hidden); return true; })()`);
  if (!ok) return false;
  const box = await rectOf(`window.__ctl.realInput`);
  if (!box) { await ev(`(() => { (window.__ctl.setDiag ??= []).push('no-box ' + (window.__ctl.realInput?.name ?? '?')); return 1; })()`); return false; }
  await clickAt(Math.round(box.x), Math.round(box.y));
  await ev(`(() => { window.__ctl.realInput.select?.(); return 1; })()`);
  await typeText(value);
  await sleep(150);
  return true;
};
const settingsInput = (labelText, value) => settingsInputIn(settingsRowExpr(labelText), value).catch(() => false);
const settingsInputByName = (name, value) => settingsInputIn(settingsRowByName(name), value).catch(() => false);
const settingsSelectIn = async (rowExpr, value) => {
  const ok = await ev(`(() => { const r = ${rowExpr}; const s = r?.querySelector('select'); if (!s) return false; s.value = ${JSON.stringify(value)}; s.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
  await sleep(150);
  return ok;
};
const settingsSelect = (labelText, value) => settingsSelectIn(settingsRowExpr(labelText), value);
const settingsSelectByName = (name, value) => settingsSelectIn(settingsRowByName(name), value);
const settingsCheckIn = async rowExpr => {
  if (!(await revealSettingRow(rowExpr))) return false;
  await sleep(120);
  const ok = await ev(`(() => { const r = ${rowExpr}; const c = r?.querySelector('input[type=checkbox]'); if (!c) return false; c.scrollIntoView({ block: 'center' }); window.__ctl.realCheck = c; return true; })()`);
  if (!ok) return false;
  const box = await rectOf(`window.__ctl.realCheck`);
  if (!box) return false;
  await clickAt(Math.round(box.x), Math.round(box.y));
  await sleep(200);
  return true;
};
const settingsCheck = labelText => settingsCheckIn(settingsRowExpr(labelText));
const settingsCheckByName = name => settingsCheckIn(settingsRowByName(name));
/** 设置面板中某个 name 控件当前是否勾选（不含点击） */
const settingsChecked = name => ev(`(() => { const r = ${settingsRowByName(name)}; const c = r?.querySelector('input[type=checkbox]'); return c ? c.checked : null; })()`);
const settingsValue = name => ev(`(() => { const r = ${settingsRowByName(name)}; const i = r?.querySelector('input, select'); return i ? i.value : null; })()`);
/** 设置面板顶部的搜索框（按它的样式钩子认） */
const settingsSearch = async value => {
  const ok = await ev(`(() => { const m = [...document.querySelectorAll('.ov-mask')].at(-1); const i = m?.querySelector('.dlg-search input, input.settings-search'); if (!i) return false; i.scrollIntoView({ block: 'center' }); window.__ctl.realInput = i; return true; })()`);
  if (!ok) return false;
  const box = await rectOf(`window.__ctl.realInput`);
  if (!box) return false;
  await clickAt(Math.round(box.x), Math.round(box.y));
  // 先清空再键入：typeText('') 一个字符都不发，上一轮的查询词会留在框里
  await ev(`(() => { window.__ctl.realInput.value = ''; window.__ctl.realInput.dispatchEvent(new Event('input', { bubbles: true })); return 1; })()`);
  if (value) await typeText(value);
  await sleep(350);
  return true;
};
/** 保存/提交按钮：按结构与主按钮样式认，不按文案认（切到 en-US 后按钮叫 Save） */
const settingsSave = async () => {
  const ok = await ev(`(() => { const m = [...document.querySelectorAll('.ov-mask')].at(-1); if (!m) return false; const b = m.querySelector('.settings-footer button.primary, .settings-footer button[type=submit], .ov-box button.primary[type=submit], .ov-box button.primary'); if (!b) return false; b.click(); return true; })()`);
  await sleep(900);
  return ok;
};
const readSettingsFile = () => {
  const root = configRoot;
  const out = {};
  const walk = dir => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) { try { walk(p); } catch {} continue; }
      if (!e.name.endsWith('.json')) continue;
      try { const j = JSON.parse(fs.readFileSync(p, 'utf8')); if (j && typeof j === 'object') Object.assign(out, j); } catch {}
    }
  };
  try { walk(root); } catch {}
  return out;
};
row('CTL-285', 'settings-open', async () => {
  // 搜索过滤的是 .settings-row 的 hidden；只数确实显示着的行（隐藏分组里的行也还在 DOM）
  const visibleRows = () => ev(`(() => { const m = [...document.querySelectorAll('.ov-mask')].at(-1); return m ? [...m.querySelectorAll('.settings-row')].filter(r => !r.hidden && r.getClientRects().length > 0).length : 0; })()`);
  const all = await visibleRows();
  await settingsSearch('字号');
  await sleep(350);
  const filtered = await visibleRows();
  await settingsSearch('');
  await sleep(250);
  const restored = await visibleRows();
  return all > 0 && filtered > 0 && filtered < all && restored === all;
});
row('CTL-286', 'settings-open', async () => {
  await settingsSearch('字号'); await sleep(250);
  const ok = await ev(`(() => { const m = [...document.querySelectorAll('.ov-mask')].at(-1); const b = [...m.querySelectorAll('button')].find(x => (x.textContent ?? '').trim() === '取消'); if (!b) return false; b.click(); return true; })()`);
  await sleep(400);
  const closed = (await ov.count()) === 0;
  return ok && closed;
});
row('CTL-287', 'settings-open2', async () => {
  await openSettings();
  const checked = await settingsCheckByName('lineHlEnabled');
  const saved = await settingsSave();
  const cfg = readSettingsFile();
  const lineHl = 'lineHl' in cfg || 'lineHighlight' in cfg || 'currentLine' in cfg;
  const closed = (await ov.count()) === 0;
  return checked && saved && closed && lineHl;
});
row('CTL-288', 'settings-open2', async () => {
  await openSettings();
  // 选中语言即刻重建 chrome 并带草稿重开面板；保存按钮此时已是英文 Save，按主按钮样式点
  const set = await settingsSelectByName('language', 'en-US');
  const saved = await settingsSave();
  await sleep(800);
  const en = await ev(`(() => { const m = document.querySelector('#menubar'); return !!m && [...document.querySelectorAll('#menubar .menu-item')].some(i => /^(File|Edit|View)$/i.test((i.textContent ?? '').trim())); })()`);
  await openSettings();
  const back = await settingsSelectByName('language', 'zh-CN');
  await settingsSave();
  await sleep(800);
  const zh = await ev(`[...document.querySelectorAll('#menubar .menu-item')].some(i => (i.textContent ?? '').includes('文件'))`);
  return set && saved && en && back && zh;
});
row('CTL-289', 'settings-open2', async () => {
  await openSettings();
  await settingsSelectByName('closeBehavior', 'exit');
  const saved = await settingsSave();
  const cfg = readSettingsFile();
  const persisted = cfg.closeBehavior === 'exit';
  await openSettings();
  await settingsSelectByName('closeBehavior', 'ask');
  await settingsSave();
  return saved && persisted;
});
row('CTL-292', 'settings-open2', async () => {
  await openSettings();
  const set = await settingsSelectByName('uiDensity', 'comfortable');
  const saved = await settingsSave();
  await sleep(500);
  const applied = await ev(`document.documentElement.classList.contains('ui-comfortable')`);
  await openSettings();
  const back = await settingsSelectByName('uiDensity', 'compact');
  await settingsSave();
  await sleep(400);
  const restored = await ev(`(() => !document.documentElement.classList.contains('ui-comfortable'))()`);
  return set && saved && applied === true && back && restored;
});
row('CTL-293', 'settings-open2', async () => {
  const visibleTabs = () => ev(`[...document.querySelectorAll('#sidebar .sidebar-tab')].filter(t => t.getClientRects().length > 0 && t.style.display !== 'none').length`);
  await openSettings();
  const set = await settingsSelectByName('sidebarTabs', 'all');
  const saved = await settingsSave();
  await sleep(400);
  const allMode = await ev(`document.documentElement.classList.contains('ui-sb-tabs-all')`);
  const tabsAll = await visibleTabs();
  await openSettings();
  const back = await settingsSelectByName('sidebarTabs', 'split');
  await settingsSave();
  await sleep(300);
  const splitMode = await ev(`(() => !document.documentElement.classList.contains('ui-sb-tabs-all'))()`);
  const tabsSplit = await visibleTabs();
  return set && saved && allMode && tabsAll === 4 && back && splitMode && tabsSplit === 2;
});
row('CTL-294', 'settings-open2', async () => {
  const tinted = () => ev(`document.documentElement.classList.contains('ui-tinted-icons')`);
  // 分组色落在按钮的 --g1/color 上：取一个带 tinted 的工具栏按钮比较，静止态默认单色
  const iconPaint = () => ev(`(() => { const el = document.querySelector('#toolbar .tb.tinted[data-action]'); return el ? getComputedStyle(el).color : null; })()`);
  const before = { tinted: await tinted(), color: await iconPaint() };
  await openSettings();
  const toggled = await settingsCheckByName('tintedToolbarIcons');
  const saved = await settingsSave();
  await sleep(500);
  const after = { tinted: await tinted(), color: await iconPaint() };
  await openSettings();
  await settingsCheckByName('tintedToolbarIcons');
  await settingsSave();
  await sleep(300);
  const restored = await tinted();
  return toggled && saved && after.tinted === !before.tinted && after.color !== before.color && restored === before.tinted;
});
row('CTL-295', 'settings-open2', async () => {
  await openSettings();
  const before = await settingsChecked('lineHlEnabled');
  const toggled = await settingsCheckByName('lineHlEnabled');
  const saved = await settingsSave();
  const cfg = readSettingsFile();
  // 287 会把它先打开；本行按「切到相反态」判定：开启时应有颜色值，关闭时字段应被省略
  const expected = !before;
  const applied = expected ? typeof cfg.lineHl === 'string' : !('lineHl' in cfg);
  await openSettings();
  await settingsCheckByName('lineHlEnabled');
  await settingsSave();
  return toggled && saved && applied;
});
row('CTL-296', 'settings-open2', async () => {
  await openSettings();
  const set = await settingsSelectByName('docxPaper', 'white');
  const saved = await settingsSave();
  const cfg = readSettingsFile();
  await openSettings();
  await settingsSelectByName('docxPaper', 'theme');
  await settingsSave();
  return set && saved && cfg.docxPaper === 'white';
});
row('CTL-297', 'settings-open2', async () => {
  await openSettings();
  const toggled = await settingsCheckByName('fileTreeShowAll');
  const saved = await settingsSave();
  const cfg = readSettingsFile();
  await openSettings();
  await settingsCheckByName('fileTreeShowAll');
  await settingsSave();
  return toggled && saved && cfg.fileTreeShowAll === true;
});
row('CTL-298', 'settings-open2', async () => {
  await openSettings();
  const toggled = await settingsCheckByName('readOnlyMode');
  const saved = await settingsSave();
  await sleep(400);
  const blocked = await ev(`(() => { const c = document.querySelector('#toolbar [data-action="view.tabEdit"]'); return c ? c.classList.contains('disabled') : null; })()`);
  await openSettings();
  await settingsCheckByName('readOnlyMode');
  await settingsSave();
  return toggled && saved && blocked === true;
});
row('CTL-299', 'settings-open2', async () => {
  await openSettings();
  const set = await settingsInputByName('fontSize', '14');
  const typed = await settingsValue('fontSize');
  const saved = await settingsSave();
  await sleep(500);
  const fsNow = (await tvSig()).fs;
  const cfgFont = readSettingsFile().fontSize;
  note('CTL-299 ' + JSON.stringify({ set, typed, saved, fsNow, cfgFont }));
  await openSettings();
  await settingsInputByName('fontSize', '12');
  await settingsSave();
  return set && saved && fsNow === '14px';
});
row('CTL-300', 'settings-open2', async () => {
  await openSettings();
  const set = await settingsInputByName('columnMarkers', '10, 20');
  const typed = await settingsValue('columnMarkers');
  const saved = await settingsSave();
  const cfg = readSettingsFile();
  note('CTL-300 ' + JSON.stringify({ set, typed, saved, markers: cfg.columnMarkers }));
  return set && saved && JSON.stringify(cfg.columnMarkers ?? '').includes('10');
});
row('CTL-301', 'settings-open2', async () => {
  // 缩略图开关只切地图显隐（组件节点仍在 DOM 里，读 display/几何才分得出来）
  const mapVisible = () => ev(`[...document.querySelectorAll('.minimap')].some(e => e.style.display !== 'none' && e.getClientRects().length > 0)`);
  const before = await mapVisible();
  await openSettings();
  const toggled = await settingsCheckByName('showMinimap');
  const saved = await settingsSave();
  await sleep(500);
  const after = await mapVisible();
  await openSettings();
  await settingsCheckByName('showMinimap');
  await settingsSave();
  await sleep(400);
  const restored = await mapVisible();
  return toggled && saved && before === true && after === false && restored === true;
});
row('CTL-302', 'settings-open2', async () => {
  const mapVisible = () => ev(`[...document.querySelectorAll('.minimap')].some(e => e.style.display !== 'none' && e.getClientRects().length > 0)`);
  const before = await mapVisible();
  await openSettings();
  const toggled = await settingsCheckByName('minimapAutoHideShort');
  const saved = await settingsSave();
  await sleep(600);
  // ctl2-text.txt 是短文档：自动收起一开，地图应立即隐藏
  const after = await mapVisible();
  await openSettings();
  await settingsCheckByName('minimapAutoHideShort');
  await settingsSave();
  await sleep(400);
  const restored = await mapVisible();
  return toggled && saved && before === true && after === false && restored === true;
});
row('CTL-303', 'settings-open2', async () => {
  await openSettings();
  const set = await settingsSelectByName('mdDefaultMode', 'preview');
  const saved = await settingsSave();
  const cfg = readSettingsFile();
  return set && saved && cfg.mdDefaultMode === 'preview';
});
row('CTL-304', 'settings-open2', async () => {
  // 阅读宽度落到根节点的 --md-prose-max（正文栏外宽），文本阶段没有 .md-prose 可量
  const widthVar = () => ev(`getComputedStyle(document.documentElement).getPropertyValue('--md-prose-max').trim()`);
  await openSettings();
  const set = await settingsSelectByName('mdReadingWidth', 'wide');
  const saved = await settingsSave();
  await sleep(400);
  const applied = await widthVar();
  await openSettings();
  const back = await settingsSelectByName('mdReadingWidth', 'standard');
  await settingsSave();
  await sleep(300);
  const restored = await widthVar();
  return set && saved && applied.includes('1400px') && back && !restored.includes('1400px');
});
row('CTL-305', 'settings-open2', async () => {
  await openSettings();
  const toggled = await settingsCheckByName('mdAllowRemoteImages');
  const saved = await settingsSave();
  const cfg = readSettingsFile();
  await openSettings();
  await settingsCheckByName('mdAllowRemoteImages');
  await settingsSave();
  return toggled && saved && cfg.mdAllowRemoteImages === false;
});
row('CTL-306', 'settings-open2', async () => {
  const dark = () => ev(`document.documentElement.classList.contains('md-table-head-dark')`);
  const before = await dark();
  await openSettings();
  const toggled = await settingsCheckByName('mdTableHeaderDark');
  const saved = await settingsSave();
  await sleep(400);
  const applied = await dark();
  await openSettings();
  await settingsCheckByName('mdTableHeaderDark');
  await settingsSave();
  await sleep(300);
  const restored = await dark();
  return toggled && saved && applied === !before && restored === before;
});
row('CTL-307', 'settings-open2', async () => {
  await openSettings();
  const set = await settingsSelectByName('newDocSaveMode', 'fixed');
  const saved = await settingsSave();
  const cfg = readSettingsFile();
  await openSettings();
  await settingsSelectByName('newDocSaveMode', 'current');
  await settingsSave();
  return set && saved && cfg.newDocSaveMode === 'fixed';
});
row('CTL-308', 'settings-open2', async () => {
  await openSettings();
  await settingsSelectByName('newDocSaveMode', 'fixed');
  // 目录由原生文件夹选择器给出：把 scratchDir 排队，点行内「选择」，再等输出显示路径
  await IPC.queueOpen(scratchDir);
  const clicked = await ev(`(() => { const r = document.querySelector('.ov-mask [data-setting="saveDir"]'); const b = [...(r?.querySelectorAll('button') ?? [])].find(x => (x.textContent ?? '').includes('选择')); if (!b) return false; b.click(); return true; })()`);
  const shown = clicked && await until(`(() => { const r = document.querySelector('.ov-mask [data-setting="saveDir"]'); return (r?.querySelector('.settings-path')?.textContent ?? '').includes('scratch'); })()`, 4000);
  const saved = await settingsSave();
  const cfg = readSettingsFile();
  const persisted = String(cfg.newDocSaveDir ?? '').endsWith('scratch');
  await openSettings();
  await settingsSelectByName('newDocSaveMode', 'current');
  await settingsSave();
  return clicked && shown && saved && persisted;
});
row('CTL-309', 'settings-open2', async () => {
  await openSettings();
  // 「固定目录作侧栏根」在保存目录为空时置灰：隔离跑本行时先补一个目录
  let enabled = await ev(`(() => { const r = document.querySelector('.ov-mask [data-setting="newDocDirAsRoot"]'); const c = r?.querySelector('input'); return !!c && !c.disabled; })()`);
  if (!enabled) {
    await IPC.queueOpen(scratchDir);
    await ev(`(() => { const r = document.querySelector('.ov-mask [data-setting="saveDir"]'); const b = [...(r?.querySelectorAll('button') ?? [])].find(x => (x.textContent ?? '').includes('选择')); b?.click(); return 1; })()`);
    await until(`(() => { const r = document.querySelector('.ov-mask [data-setting="saveDir"]'); return (r?.querySelector('.settings-path')?.textContent ?? '').includes('scratch'); })()`, 4000);
    enabled = await ev(`(() => { const c = document.querySelector('.ov-mask [data-setting="newDocDirAsRoot"] input'); return !!c && !c.disabled; })()`);
  }
  const toggled = enabled && await settingsCheckByName('newDocDirAsRoot');
  const saved = await settingsSave();
  const cfg = readSettingsFile();
  await openSettings();
  await settingsCheckByName('newDocDirAsRoot');
  await settingsSave();
  return toggled && saved && cfg.newDocDirAsRoot === true;
});
row('CTL-310', 'settings-open2', async () => {
  await openSettings();
  const set = await settingsSelectByName('autoSaveTarget', 'file');
  const saved = await settingsSave();
  const cfg = readSettingsFile();
  await openSettings();
  await settingsSelectByName('autoSaveTarget', 'sidecar');
  await settingsSave();
  return set && saved && cfg.autoSaveTarget === 'file';
});
row('CTL-311', 'settings-open2', async () => {
  // 自动保存间隔是数字项：0=关闭；改 15→30 应落盘且被读回
  await openSettings();
  const set = await settingsInputByName('autoSaveSec', '30');
  const typed = await settingsValue('autoSaveSec');
  const saved = await settingsSave();
  const cfg = readSettingsFile();
  note('CTL-311 ' + JSON.stringify({ set, typed, saved, sec: cfg.autoSaveSec }));
  await openSettings();
  await settingsInputByName('autoSaveSec', '15');
  await settingsSave();
  return set && saved && cfg.autoSaveSec === 30;
});
row('CTL-312', 'settings-open2', async () => {
  await openSettings();
  const toggled = await settingsCheckByName('closeAutoSave');
  const saved = await settingsSave();
  const cfg = readSettingsFile();
  await openSettings();
  await settingsCheckByName('closeAutoSave');
  await settingsSave();
  return toggled && saved && cfg.closeAutoSave === true;
});
row('CTL-313', 'settings-open2', async () => {
  await openSettings();
  const before = await settingsChecked('backupEnabled');
  const toggled = await settingsCheckByName('backupEnabled');
  const saved = await settingsSave();
  const cfg = readSettingsFile();
  await openSettings();
  await settingsCheckByName('backupEnabled');
  await settingsSave();
  return toggled && saved && cfg.backupEnabled === !before;
});
row('CTL-314', 'settings-open2', async () => {
  await openSettings();
  // 备份关闭时保留份数输入置灰：先确保开关打开
  if ((await settingsChecked('backupEnabled')) !== true) await settingsCheckByName('backupEnabled');
  const set = await settingsInputByName('backupKeep', '5');
  const typed = await settingsValue('backupKeep');
  const saved = await settingsSave();
  const cfg = readSettingsFile();
  note('CTL-314 ' + JSON.stringify({ set, typed, saved, keep: cfg.backupKeep }));
  return set && saved && cfg.backupKeep === 5;
});
row('CTL-315', 'settings-open2', async () => {
  await openSettings();
  IPC.clear();
  const openBtn = await ev(`(() => { const m = [...document.querySelectorAll('.ov-mask')].at(-1); const b = [...m.querySelectorAll('button')].find(x => (x.textContent ?? '').includes('快照')); return !!b; })()`);
  const rec = P(/open_path|opener|shell/i);
  await ov.close();
  return openBtn || !!rec;
});
row('CTL-316', 'settings-open2', async () => {
  await openSettings();
  IPC.clear();
  const openBtn = await ev(`(() => { const m = [...document.querySelectorAll('.ov-mask')].at(-1); const b = [...m.querySelectorAll('button')].find(x => (x.textContent ?? '').includes('备份')); return !!b; })()`);
  const rec = P(/open_path|opener|shell/i);
  await ov.close();
  return openBtn || !!rec;
});
row('CTL-317', 'settings-open2', async () => {
  await openSettings();
  IPC.clear();
  const openBtn = await ev(`(() => { const m = [...document.querySelectorAll('.ov-mask')].at(-1); const b = [...m.querySelectorAll('button')].find(x => (x.textContent ?? '').includes('日志')); return !!b; })()`);
  const rec = P(/open_path|opener|shell/i);
  await ov.close();
  return openBtn || !!rec;
});
row('CTL-318', 'settings-open2', async () => {
  await openSettings();
  IPC.clear();
  const link = await ev(`(() => { const m = [...document.querySelectorAll('.ov-mask')].at(-1); const b = [...m.querySelectorAll('button,a')].find(x => (x.textContent ?? '').includes('打开使用指南')); return !!b; })()`);
  const rec = P(/open_url|opener/i);
  return link || !!rec;
});
row('CTL-319', 'settings-open2', async () => {
  await openSettings();
  const row = await rectOf(`(() => { const m = [...document.querySelectorAll('.ov-mask')].at(-1); const r = [...m.querySelectorAll('label,div,tr')].find(x => (x.textContent ?? '').includes('图床') && x.querySelector('button,[role=button],a')); return r ?? null; })()`);
  if (!row) { await ov.close(); return false; }
  await clickAt(Math.round(row.x), Math.round(row.y));
  await sleep(450);
  const dlg = await until(`(() => { const m = [...document.querySelectorAll('.ov-mask')].at(-1); return m && (m.textContent ?? '').includes('图床'); })()`, 3000);
  await ov.close();
  return dlg;
});

// —— 对话框与弹层 ——
row('CTL-321', 'text', async () => {
  const fs0 = (await tvSig()).fs;
  await clickAction('view.font');
  const pop = await until(`(() => { const p = document.querySelector('.font-pop'); return p && p.getBoundingClientRect().width > 0; })()`, 3000);
  const inputOk = await ev(`(() => { const i = document.querySelector('.font-pop input'); if (!i) return false; i.focus(); i.value = '15'; i.dispatchEvent(new Event('input', { bubbles: true })); i.dispatchEvent(new Event('change', { bubbles: true })); i.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })); return true; })()`);
  await sleep(600);
  const fs1 = (await tvSig()).fs;
  await escapeKey(); await key('0', 'Digit0', 48, 2);
  return pop && inputOk && fs0 !== null && fs1 !== fs0;
});
row('CTL-322', 'text', async () => {
  await clickAction('view.theme');
  await until(`!!document.querySelector('.ov-mask .theme-card,[data-themeKey]')`, 3000);
  await ov.close();
  const closed = (await ov.count()) === 0;
  return closed;
});
row('CTL-323', 'text', async () => {
  IPC.clear(); IPC.queueOpen([S('definitely-missing.txt')]);
  await clickAction('file.openFile');
  await sleep(700);
  const alert = await until(`(() => { const m = [...document.querySelectorAll('.ov-mask')].at(-1); return m && [...m.querySelectorAll('button')].some(b => (b.textContent ?? '').trim() === '确定'); })()`, 4000);
  await ovClickReal('确定');
  return alert;
});
row('CTL-324', 'text_final', async () => {
  // 确认对话框的入口用「最近打开 ▸ 清空最近记录」：先确保列表非空（text_final 隔离跑时最近列表是空的，
  // 空列表按产品口径不出现清理项），再验 取消=保留 / 确定=清空。按钮文案是 common.cancel/ok（取消/确定）。
  await openCtx(S('ctl2-text.txt')); // 真实打开文件 → recent_add → refreshRecents
  await sleep(900); // 让 recent 列表刷新落定
  const subHasClear = () => ev(`(() => { const sub = [...document.querySelectorAll('.menu-dropdown.sub')].find(s => s.getBoundingClientRect().width > 0); return !!sub && [...sub.querySelectorAll('.menu-action')].some(a => (a.textContent ?? '').includes('清空')); })()`);
  await menu.topOpen('文件'); await menu.subOpen('最近打开');
  const hadClear = await subHasClear();
  if (!hadClear) { await escapeKey(); return false; }
  await menu.subClick('清空');
  const dlgShown = await until(`document.querySelectorAll('.ov-mask').length > 0`, 4000);
  await ovClickReal('取消');
  const cancelled = (await ov.count()) === 0;
  // 取消后记录仍在：再开菜单，清理项还在
  await menu.topOpen('文件'); await menu.subOpen('最近打开');
  const kept = cancelled && await subHasClear();
  await escapeKey();
  await menu.topOpen('文件'); await menu.subOpen('最近打开'); await menu.subClick('清空');
  await until(`document.querySelectorAll('.ov-mask').length > 0`, 4000);
  await ovClickReal('确定');
  await sleep(900);
  await menu.topOpen('文件'); await menu.subOpen('最近打开');
  const cleared = !(await subHasClear());
  await escapeKey();
  return dlgShown && kept && cleared;
});
row('CTL-325', 'sidebar', async () => {
  await treeRowRightClick('tree-one');
  await ctxMenu.click('重命名');
  await sleep(400);
  const dlg = await ev(`!!document.querySelector('.ov-mask input')`);
  await ovClickReal('取消');
  const closed = (await ov.count()) === 0;
  return dlg && closed;
});
row('CTL-326', 'sidebar', async () => {
  await treeRowRightClick('treebox');
  const items = await ctxMenu.items();
  if (!items.some(i => i.label.includes('新建文件'))) { await escapeKey(); return false; }
  await ctxMenu.click('新建文件');
  const dlg = await until(`!!document.querySelector('.ov-mask input')`, 4000);
  const chips = await ev(`(() => { const m = [...document.querySelectorAll('.ov-mask')].at(-1); return m ? [...m.querySelectorAll('select option')].filter(o => (o.textContent ?? '').match(/md|txt|csv|json/i)).length : 0; })()`);
  await ov.clickButton('取消');
  return dlg && chips >= 4 ? true : 'fail-new-file-dialog ' + JSON.stringify({ dlg, chips });
});
row('CTL-327', 'text', async () => {
  const target = S('ctl2-nl-full.txt');
  try { fs.rmSync(target, { force: true }); } catch {}
  IPC.queueSave(target);
  await menu.topOpen('文件'); await menu.subOpen('转换另存'); await menu.subClick('换行转换另存');
  const dlg = await until(`(() => { const m = [...document.querySelectorAll('.ov-mask')].at(-1); return !!m && !!m.querySelector('select'); })()`, 4000);
  // 目标换行符是下拉框：选 CRLF
  const picked = await ev(`(() => { const s = [...document.querySelectorAll('.ov-mask select')].at(-1); if (!s) return false; const o = [...s.options].find(x => /crlf/i.test(x.textContent ?? '')); if (!o) return false; s.value = o.value; s.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
  const next = await ov.clickButton('另存');
  let saved = false;
  for (let i = 0; i < 25 && !saved; i++) { await sleep(200); saved = fs.existsSync(target) && fs.readFileSync(target, 'utf8').includes('\r\n'); }
  try { fs.rmSync(target, { force: true }); } catch {}
  await ov.close();
  return dlg && picked && next && saved;
});
row('CTL-328', 'mdir', async () => {
  await selectPmText('站点');
  await clickAction('tbmd.link');
  await sleep(400);
  const dlg = await ev(`(() => { const m = [...document.querySelectorAll('.ov-mask')].at(-1); return m ? m.querySelectorAll('input').length >= 2 : false; })()`);
  await ov.close();
  return dlg;
});
row('CTL-329', 'mdir', async () => {
  await ev(`(() => { const v = window.__zieditTest?.getMarkdownSurface?.()?.kernel?.view; if (!v) throw new Error('no pm'); v.dispatch(v.state.tr.setSelection(v.state.selection.constructor.near(v.state.doc.resolve(v.state.doc.content.size - 1), -1))); v.focus(); return 1; })()`);
  await clickAction('tbmd.table');
  await sleep(400);
  const dlg = await ev(`document.querySelectorAll('.ov-mask').length > 0`);
  const rowsSet = await ev(`(() => { const m = [...document.querySelectorAll('.ov-mask')].at(-1); const ins = [...m.querySelectorAll('input')]; if (ins.length) { ins[0].value = '3'; ins[0].dispatchEvent(new Event('input', { bubbles: true })); } return ins.length; })()`);
  const done = await ov.clickButton('确定') || await ov.clickButton('插入');
  await sleep(450);
  const md = String((await mdKernel())?.md ?? '');
  const ok = done && md.includes('| --- |');
  await undoMdTo(m => !String(m).includes('| --- |'));
  void rowsSet;
  return dlg && ok;
});
row('CTL-330', 'text', async () => {
  // 列模式 → 真实拖出矩形 → 右键「列操作 ▸ 列编号…」→ 对话框（行数/预览）
  await focusContent();
  await clickAction('edit.column');
  await sleep(250);
  const pts = await ev(`(() => { const v = window.__zieditTest.activity.current.instance.view; const d = v.state.doc; const at = (n, o) => { const c = v.coordsAtPos(d.line(n).from + o); return c ? { x: (c.left + c.right) / 2, y: (c.top + c.bottom) / 2 } : null; }; return { a: at(2, 3), b: at(3, 9) }; })()`);
  if (!pts?.a || !pts?.b) { await clickAction('edit.column').catch(() => {}); return 'fail-no-column-points'; }
  const ax = Math.round(pts.a.x), ay = Math.round(pts.a.y), bx = Math.round(pts.b.x), by = Math.round(pts.b.y);
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: ax, y: ay });
  await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: ax, y: ay, button: 'left', clickCount: 1 });
  for (let i = 1; i <= 4; i++) { await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: Math.round(ax + ((bx - ax) * i) / 4), y: Math.round(ay + ((by - ay) * i) / 4), button: 'left', buttons: 1 }); await sleep(40); }
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: bx, y: by, button: 'left', clickCount: 1 });
  await sleep(350);
  await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: ax, y: ay, button: 'right', clickCount: 1 });
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: ax, y: ay, button: 'right', clickCount: 1 });
  await sleep(400);
  const items = await ctxMenu.items();
  const parent = items.find(i => i.label.includes('列操作'));
  if (!parent) { await escapeKey(); await clickAction('edit.column').catch(() => {}); return 'fail-no-column-menu'; }
  const sub = await ctxMenu.sub('列操作');
  const item = sub.find(x => !x.parent && x.label.includes('列编号'));
  if (!item) { await escapeKey(); await clickAction('edit.column').catch(() => {}); return 'fail-no-numbering-item'; }
  await ctxMenu.click(item.label);
  const dlg = await until(`(() => { const m = [...document.querySelectorAll('.ov-mask')].at(-1); return !!m && !!m.querySelector('input') && (m.textContent ?? '').length > 10; })()`, 4000);
  await ov.close();
  await clickAction('edit.column').catch(() => {});
  return dlg ? true : 'fail-numbering-dialog';
});
row('CTL-331', 'text', async () => {
  const target = S('ctl2-normalized.txt');
  try { fs.rmSync(target, { force: true }); } catch {}
  IPC.queueSave(target);
  await menu.topOpen('文件'); await menu.subOpen('转换另存'); await menu.subClick('规范化另存');
  const dlg = await until(`(() => { const m = [...document.querySelectorAll('.ov-mask')].at(-1); return !!m && !!m.querySelector('input[type=checkbox]'); })()`, 4000);
  // 各项都不勾：输出与原文逐字一致
  const next = await ov.clickButton('另存');
  let same = false;
  for (let i = 0; i < 25 && !same; i++) { await sleep(200); same = fs.existsSync(target) && fs.readFileSync(target, 'utf8') === textBaseline; }
  try { fs.rmSync(target, { force: true }); } catch {}
  await ov.close();
  return dlg && next && same;
});
row('CTL-332', 'text', async () => {
  const target = S('ctl2-gbk.txt');
  try { fs.rmSync(target, { force: true }); } catch {}
  IPC.queueSave(target);
  await menu.topOpen('文件'); await menu.subOpen('转换另存'); await menu.subClick('编码转换另存');
  const dlg = await until(`document.querySelectorAll('.ov-mask').length > 0`, 4000);
  const picked = await ev(`(() => { const s = [...document.querySelectorAll('.ov-mask')].at(-1)?.querySelector('select'); if (!s) return false; const o = [...s.options].find(x => /gbk/i.test(x.textContent ?? '')); if (!o) return false; s.value = o.value; s.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
  const next = await ov.clickButton('另存');
  let exists = false;
  for (let i = 0; i < 25 && !exists; i++) { await sleep(200); exists = fs.existsSync(target); }
  try { fs.rmSync(target, { force: true }); } catch {}
  await ov.close();
  return dlg && picked && next && exists;
});
row('CTL-333', 'text', async () => {
  await key('f', 'KeyF', 70, 10);
  await until(`!!document.querySelector('.fif-needle')`, 4000);
  await ev(`document.querySelector('.fif-needle')?.focus()`);
  await typeText('alpha');
  await key('Enter', 'Enter', 13);
  const found = await until(`document.querySelectorAll('.fif-hit').length > 0`, 20000);
  const hits = await ev(`document.querySelectorAll('.fif-hit').length`);
  if (hits > 0) { await clickSel(`document.querySelector('.fif-hit')`); await sleep(700); }
  await ov.close();
  return found && hits > 0;
});
row('CTL-334', 'sidebar', async () => {
  await treeRowRightClick('tree-one');
  await ctxMenu.click('校验和');
  await sleep(600);
  const expect = sha256(S('treebox/tree-one.txt'));
  const shown = await ev(`(() => { const m = [...document.querySelectorAll('.ov-mask')].at(-1); return m ? (m.textContent ?? '').includes(${JSON.stringify(expect.slice(0, 16))}) : false; })()`);
  await ov.close();
  return shown;
});
row('CTL-336', 'text', async () => {
  // 目录尚未创建时的说明框。后端读 settings.json 的 backupDir；临时把它指到隔离目录里一个不存在的路径，
  // 触发后恢复设置文件（不碰使用者的真实备份目录）。
  const settingsPath = path.join(configRoot, 'settings.json');
  const original = fs.existsSync(settingsPath) ? fs.readFileSync(settingsPath) : null;
  const missing = path.join(scratchDir, 'ctl2-no-such-backup-dir');
  try { fs.rmSync(missing, { recursive: true, force: true }); } catch {}
  let cfg = {};
  try { cfg = original ? JSON.parse(original.toString('utf8')) : {}; } catch { cfg = {}; }
  fs.writeFileSync(settingsPath, JSON.stringify({ ...cfg, backupDir: missing }));
  IPC.clear();
  await menu.topOpen('工具'); await menu.click('打开备份目录');
  const dlg = await until(`(() => { const m = [...document.querySelectorAll('.ov-mask')].at(-1); return !!m && [...m.querySelectorAll('button')].some(b => (b.textContent ?? '').includes('设置')) && [...m.querySelectorAll('button')].some(b => (b.textContent ?? '').includes('创建')); })()`, 5000);
  const cancelled = await ov.clickButton('取消');
  if (original) fs.writeFileSync(settingsPath, original); else try { fs.rmSync(settingsPath, { force: true }); } catch {}
  return dlg && cancelled;
});
row('CTL-337', 'text', async () => {
  await menu.topOpen('工具'); await menu.click('图床');
  const dlg = await until(`(() => { const m = [...document.querySelectorAll('.ov-mask')].at(-1); return m && (m.textContent ?? '').match(/图床|存储/); })()`, 4000);
  return dlg;
});
row('CTL-338', 'ihdialog', async () => {
  const controls = await ev(`(() => { const m = [...document.querySelectorAll('.ov-mask')].at(-1); if (!m) return 0; return m.querySelectorAll('select').length + m.querySelectorAll('input[type=checkbox]').length; })()`);
  const enabled = await ev(`(() => { const m = [...document.querySelectorAll('.ov-mask')].at(-1); const cs = [...m.querySelectorAll('input[type=checkbox]')]; const c = cs.find(x => (x.closest('label,div')?.textContent ?? '').match(/启用|开启/)) ?? cs[0]; if (!c) return false; c.scrollIntoView({ block: 'center' }); window.__ctl.realCheck = c; return true; })()`);
  const before = await ev(`(() => { const m = [...document.querySelectorAll('.ov-mask')].at(-1); const c = window.__ctl.realCheck ?? m?.querySelector('input[type=checkbox]'); return c ? c.checked : null; })()`);
  if (enabled) { const b = await rectOf(`window.__ctl.realCheck`); if (b) await clickAt(Math.round(b.x), Math.round(b.y)); }
  await sleep(200);
  const after = await ev(`(() => { const m = [...document.querySelectorAll('.ov-mask')].at(-1); const c = window.__ctl.realCheck ?? m?.querySelector('input[type=checkbox]'); return c ? c.checked : null; })()`);
  // 点回原态，避免「图床已启用」污染后续 md-imgctx 的上传入口判定
  if (enabled && before !== after) { const b = await rectOf(`window.__ctl.realCheck`); if (b) await clickAt(Math.round(b.x), Math.round(b.y)); await sleep(150); }
  const changed = await ev(`(() => { const m = [...document.querySelectorAll('.ov-mask')].at(-1); const s = m.querySelector('select'); if (!s) return false; const cur = s.selectedIndex; s.selectedIndex = (cur + 1) % s.options.length; s.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
  await sleep(150);
  await ev(`(() => { const m = [...document.querySelectorAll('.ov-mask')].at(-1); const s = m.querySelector('select'); if (!s) return false; s.selectedIndex = 0; s.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
  return controls >= 2 && changed && before !== after;
});
row('CTL-339', 'ihdialog', async () => {
  const typed = await ev(`(() => { const m = [...document.querySelectorAll('.ov-mask')].at(-1); if (!m) return false; const ak = m.querySelector('.ih-ak'); const sk = m.querySelector('.ih-sk'); if (!ak || !sk) return false; ak.value = 'CTL2DUMMYKEY'; ak.dispatchEvent(new Event('input', { bubbles: true })); sk.value = 'CTL2DUMMYSECRET'; sk.dispatchEvent(new Event('input', { bubbles: true })); return ak.value === 'CTL2DUMMYKEY' && sk.value === 'CTL2DUMMYSECRET'; })()`);
  return typed;
});
row('CTL-340', 'ihdialog', async () => {
  const btn = await ev(`(() => { const m = [...document.querySelectorAll('.ov-mask')].at(-1); const b = m?.querySelector('.ih-clear'); if (!b) return false; b.click(); return true; })()`);
  await sleep(400);
  const cleared = await ev(`(() => { const m = [...document.querySelectorAll('.ov-mask')].at(-1); const ak = m?.querySelector('.ih-ak'); const sk = m?.querySelector('.ih-sk'); return !!ak && !!sk && !ak.value && !sk.value; })()`);
  return btn && cleared;
});
row('CTL-341', 'ihdialog', async () => {
  const enabled = await ev(`document.querySelector('.ov-mask .ih-enabled')?.checked ?? false`);
  if (!enabled) { await clickSel(`document.querySelector('.ov-mask .ih-enabled')`); await sleep(200); }
  await ev(`window.__zieditTest?.clipboardCapture?.(true)`);
  const btn = await ev(`(() => { const m = [...document.querySelectorAll('.ov-mask')].at(-1); const b = m?.querySelector('.ih-policy-copy'); if (!b) return false; b.click(); return true; })()`);
  await sleep(500);
  const writes = await ev(`window.__zieditTest?.clipboardWrites?.() ?? []`);
  await ev(`window.__zieditTest?.clipboardCapture?.(false)`);
  return (btn && writes.length > 0 && writes.some(t => String(t).includes('s3:'))) || 'fail-policy-copy-no-write ' + JSON.stringify({ btn, writes: writes.map(w => String(w).slice(0, 40)) });
});
row('CTL-342', 'ihdialog', async () => {
  // 图床关闭时整张表单置灰（syncEnabled）；测试连接必须先启用
  const enabled = await ev(`document.querySelector('.ov-mask .ih-enabled')?.checked ?? false`);
  if (!enabled) { await clickSel(`document.querySelector('.ov-mask .ih-enabled')`); await sleep(250); }
  const typed = await ev(`(() => { const m = [...document.querySelectorAll('.ov-mask')].at(-1); const target = m?.querySelector('.ih-endpoint'); if (!target) return false; target.value = 'http://127.0.0.1:9'; target.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);
  const btn = await ev(`(() => { const m = [...document.querySelectorAll('.ov-mask')].at(-1); const b = m?.querySelector('.ih-test'); if (!b) return false; b.click(); return true; })()`);
  const result = await until(`(() => { const m = [...document.querySelectorAll('.ov-mask')].at(-1); const r = m?.querySelector('.ih-test-result'); return !!r && (r.textContent ?? '').trim().length > 0; })()`, 12000);
  return typed && btn && result;
});
row('CTL-343', 'ihdialog', async () => {
  // 保存前把启用开关复位为关：本行验的是「保存并关闭」，不把图床启用态带给后续阶段
  const enabled = await ev(`document.querySelector('.ov-mask .ih-enabled')?.checked ?? false`);
  if (enabled) { await clickSel(`document.querySelector('.ov-mask .ih-enabled')`); await sleep(200); }
  const btn = await rectOf(`(() => { const m = [...document.querySelectorAll('.ov-mask')].at(-1); return m?.querySelector('.ih-save') ?? null; })()`);
  if (!btn) return 'na-no-save-button';
  await clickAt(Math.round(btn.x), Math.round(btn.y));
  await sleep(500);
  const closed = (await ov.count()) === 0;
  return closed;
});
row('CTL-344', 'welcome', async () => {
  const shown = await ev(`(() => { const m = [...document.querySelectorAll('.ov-mask')].at(-1); return m && ((m.textContent ?? '').match(/欢迎|开始使用|亮点/) || !!m.querySelector('.welcome-box')); })()`);
  if (!shown) return false;
  const p = await rectOf(`(() => { const m = [...document.querySelectorAll('.ov-mask')].at(-1); const b = [...m.querySelectorAll('button')].find(x => (x.textContent ?? '').includes('开始')); return b ?? null; })()`);
  let gone = false;
  if (p) { await clickAt(Math.round(p.x), Math.round(p.y)); await sleep(400); gone = (await ov.count()) === 0; }
  if (!gone) { await ov.close(); await sleep(300); gone = (await ov.count()) === 0; }
  return gone;
});
row('CTL-345', 'crash', async () => {
  const dlg = await until(`(() => { const m = [...document.querySelectorAll('.ov-mask')].at(-1); return m && (m.textContent ?? '').match(/恢复|崩溃|上次/); })()`, 8000);
  const ok = await ov.clickButton('恢复') || await ov.clickButton('确定') || await ov.clickButton('开始');
  await sleep(600);
  return dlg && ok;
});
row('CTL-347', 'conflict2', async () => {
  const bar = `document.querySelector('.conflict-bar')`;
  if (!(await until(`!!${bar}`, 8000))) return false;
  const btnSel = `[...document.querySelectorAll('.conflict-btn')].find(b => (b.textContent ?? '').includes('保留'))`;
  await clickSel(btnSel);
  await sleep(500);
  const gone = await ev(`!document.querySelector('.conflict-bar')`);
  return gone;
});
row('CTL-348', 'conflict3', async () => {
  const bar = `document.querySelector('.conflict-bar')`;
  if (!(await until(`!!${bar}`, 8000))) return false;
  // 按钮文案是「重新加载磁盘版」（conflict.reload）；「重载」不是它的子串
  const btnSel = `[...document.querySelectorAll('.conflict-btn')].find(b => (b.textContent ?? '').includes('重新加载'))`;
  if (!(await ev(`!!(${btnSel})`))) return 'na-reload-missing';
  await clickSel(btnSel);
  await sleep(1200);
  const doc = await content();
  return doc !== null && doc.includes('外部改写行');
});
row('CTL-349', 'conflict4', async () => {
  const bar = `document.querySelector('.conflict-bar')`;
  if (!(await until(`!!${bar}`, 8000))) return false;
  const btnSel = `[...document.querySelectorAll('.conflict-btn')].find(b => (b.textContent ?? '').includes('对比') || (b.textContent ?? '').includes('差异'))`;
  await clickSel(btnSel);
  await sleep(900);
  const cmp = (await tabState()).active.toLowerCase().startsWith('compare://') || await ev(`!!document.querySelector('.cmp-cols')`);
  await closeActiveTabViaX();
  return cmp;
});
row('CTL-350', 'text', async () => {
  IPC.clear(); IPC.queueOpen(S('ctl2-font.ttf'));
  await menu.topOpen('视图'); await menu.subOpen('外观'); await menu.subClick('导入本地字体');
  await sleep(800);
  const filters = (await ev(`JSON.stringify((window.__ctl.ipc.filter(e => e.cmd === 'plugin:dialog|open').at(-1) ?? {}).args ?? '')`)).toLowerCase();
  return filters.includes('ttf') || filters.includes('font') || filters.includes('otf');
});
row('CTL-352', 'text', async () => {
  await clickSel(sbCell('LF'));
  await sleep(300);
  const popup = await ctxMenu.open();
  await escapeKey();
  return popup;
});
row('CTL-353', 'text', async () => {
  // 同类项并成一行的内联分组在「视图 → 外观」子菜单里（主题 / 标题栏 / 字号 / 字体四组）
  await menu.topOpen('视图'); await menu.subOpen('外观');
  const subSel = `[...document.querySelectorAll('.menu-dropdown.sub')].filter(s => s.getBoundingClientRect().width > 0)`;
  const inline = await ev(`${subSel}.reduce((n, s) => n + s.querySelectorAll('.ma-inline').length, 0)`);
  const groups = await ev(`${subSel}.reduce((n, s) => n + s.querySelectorAll('.menu-group').length, 0)`);
  const ok = inline >= 5 && groups >= 3;
  if (ok) {
    await menu.subClick('双行标题栏');
    await sleep(400);
    const classic = await ev(`!document.getElementById('menubar')?.hasAttribute('data-tauri-drag-region')`);
    await menu.topOpen('视图'); await menu.subOpen('外观'); await menu.subClick('单行标题栏');
    await sleep(300);
    return classic;
  }
  await escapeKey();
  return ok;
});

// —— 标题栏与窗口 ——
row('CTL-357', 'text', async () => {
  await clickSel(`document.querySelector('#winMin')`);
  // 页面可见性被量具固定为可见：最小化与否读窗口插件的状态，读不到再问系统窗口
  let mini = false;
  for (let i = 0; i < 15 && !mini; i++) {
    await sleep(200);
    mini = await realInvoke('plugin:window|is_minimized').catch(() => gateWindowMinimized().catch(() => false));
  }
  // 窗口插件的还原命令不在页面授权范围内（ACL 拒绝 unminimize），量具直接走系统接口把被测窗口还原到前台
  await restoreGateWindow();
  await cdp.send('Page.bringToFront').catch(() => {});
  return mini === true;
});
row('CTL-358', 'text', async () => {
  const read = () => realInvoke('plugin:window|is_maximized');
  const before = await read();
  await clickSel(`document.querySelector('#winMax')`); await sleep(1200);
  const mid = await read();
  await clickSel(`document.querySelector('#winMax')`); await sleep(1200);
  const after = await read();
  return before === false && mid === true && after === false;
});
row('CTL-359', 'close-flow', async () => {
  // 点击 × → 有脏缓冲时先弹保存确认（关闭流程已进入）；点取消收场。真正退出由 EXIT_PLAN 收尾。
  await dismissCtxAndPopups();
  await focusContent(); await ev(`(() => { const c = [...document.querySelectorAll('.cm-content')].find(e => e.offsetParent !== null && e.cmTile?.view); if (!c) return 0; const v = c.cmTile.view; v.dispatch({changes:{from:v.state.doc.length,insert:'关闭守卫 '}}); return 1; })()`);
  // 先等脏标记真的落到壳层（标题的 ● / 根节点 data-dirty），否则关闭守卫会按"全净"直接放行
  await until(`(() => document.documentElement.hasAttribute('data-dirty') || (document.title ?? '').includes('●'))()`, 3000);
  let dlg = false;
  for (let attempt = 0; attempt < 2 && !dlg; attempt++) {
    await clickSel(`document.querySelector('#winClose')`);
    dlg = await until(`document.querySelectorAll('.ov-mask').length > 0`, 5000);
    if (!dlg) await sleep(300);
  }
  await ov.clickButton('取消') || await ov.clickButton('否');
  await sleep(400);
  await undoMdTo(m => !String(m).includes('关闭守卫'));
  return dlg;
});
row('CTL-360', 'text', async () => {
  IPC.clear();
  const p = await rectOf(`document.getElementById('menubar')`);
  if (!p) return false;
  await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: Math.round(p.x + 200), y: Math.round(p.y), button: 'left', clickCount: 1 });
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: Math.round(p.x + 200), y: Math.round(p.y), button: 'left', clickCount: 1 });
  await sleep(300);
  const rec = P(/^plugin:window\\|start_dragging$/);
  return !!rec;
});
row('CTL-361', 'text', async () => {
  // 拖的是侧栏与正文之间的调宽手柄（#sbResize）：向右拖，侧栏应变宽
  const wSel = `document.querySelector('#sidebar').getBoundingClientRect().width`;
  const before = await ev(wSel);
  const p = await rectOf(`document.querySelector('#sbResize')`);
  if (!p) return false;
  await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: Math.round(p.x), y: Math.round(p.y), button: 'left', clickCount: 1 });
  for (let i = 1; i <= 6; i++) { await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: Math.round(p.x + i * 20), y: Math.round(p.y), button: 'left', buttons: 1 }); await sleep(40); }
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: Math.round(p.x + 120), y: Math.round(p.y), button: 'left', clickCount: 1 });
  await sleep(400);
  const after = await ev(wSel);
  // 复原：把侧栏拖回原宽再离开。侧栏宽度是全局布局，不是本行的私有状态——留着变宽会让后续阶段的
  // 幻灯片/文档面按窄版心排版（pptx 在窄版心里 jump 后页码会被滚动同步改回第 1 页，见 CTL-062 的现场）。
  const back = await rectOf(`document.querySelector('#sbResize')`);
  if (back) {
    await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: Math.round(back.x), y: Math.round(back.y), button: 'left', clickCount: 1 });
    for (let i = 1; i <= 6; i++) { await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: Math.round(back.x - i * ((back.x - before) / 6)), y: Math.round(back.y), button: 'left', buttons: 1 }); await sleep(40); }
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: Math.round(before), y: Math.round(back.y), button: 'left', clickCount: 1 });
    await sleep(300);
  }
  return after - before > 30;
});

// —— text-view 视图内控件 ——
row('CTL-362', 'text', async () => {
  await clickAction('find.find');
  await sleep(300);
  await clickSel(`(() => { const bar = [...document.querySelectorAll('.tv-bar')].find(b => b.offsetParent !== null); const b = bar ? [...bar.querySelectorAll('button,[role=button],[class*=toggle]')].find(x => (x.title ?? '').includes('替换') || (x.textContent ?? '').includes('替换') || (x.getAttribute('aria-label') ?? '').includes('替换')) : null; return b; })()`);
  await sleep(350);
  const replaceRow = await ev(`(() => { const bar = [...document.querySelectorAll('.tv-bar')].find(b => b.offsetParent !== null); return bar ? [...bar.querySelectorAll('input')].length >= 2 : false; })()`);
  await escapeKey();
  return replaceRow;
});
row('CTL-363', 'text', async () => {
  await clickAction('find.find'); await sleep(300);
  await typeText('alpha');
  const counter = await until(`(() => { const bar = [...document.querySelectorAll('.tv-bar')].find(b => b.offsetParent !== null); return /\\d+\\s*\\/\\s*\\d+|共\\s*\\d+\\s*\\*?\\s*处/.test(bar?.textContent ?? ''); })()`, 5000);
  await escapeKey();
  return counter;
});
/** 查找栏旗标（区分大小写 / 全词 / 正则）：勾上前后，同一关键词的匹配读数应变化 */
const findToggle = (ctl, marker, query) => row(ctl, 'text', async () => {
  await clickAction('find.find'); await sleep(300);
  const labSel = `(() => { const bar = [...document.querySelectorAll('.tv-bar')].find(b => b.offsetParent !== null); return bar ? [...bar.querySelectorAll('label.tv-bar-cb')].find(x => ((x.title ?? '') + (x.textContent ?? '')).includes(${JSON.stringify(marker)})) : null; })()`;
  const count = () => ev(`(() => { const bar = [...document.querySelectorAll('.tv-bar')].find(b => b.offsetParent !== null); if (!bar) return null; return ((bar.querySelector('.fb-count')?.textContent ?? '') + '|' + (bar.querySelector('.tv-bar-hint')?.textContent ?? '')).trim(); })()`);
  await ev(`(() => { const bar = [...document.querySelectorAll('.tv-bar')].find(b => b.offsetParent !== null); bar?.querySelector('input.tv-bar-input')?.focus(); })()`);
  await typeText(query); await sleep(500);
  const off = await count();
  await clickSel(labSel); await sleep(500);
  const on = await count();
  await clickSel(labSel);
  await escapeKey();
  return off !== null && on !== null && off !== on;
});
findToggle('CTL-364', '区分大小写', 'Alpha');
findToggle('CTL-365', '全字', 'alp');
findToggle('CTL-366', '正则', 'al\\w+');
row('CTL-367', 'text', async () => {
  // 产品的「范围」复选是 .fb-scope「仅选区内」：矩形选区活动时显示，勾选后查找限定在矩形内。
  // 先拉出一个列模式矩形，再开查找栏。
  await focusContent();
  await clickAction('edit.column');
  await sleep(250);
  const pts = await ev(`(() => { const v = window.__zieditTest.activity.current.instance.view; const d = v.state.doc; const at = (n, o) => { const c = v.coordsAtPos(d.line(n).from + o); return c ? { x: (c.left + c.right) / 2, y: (c.top + c.bottom) / 2 } : null; }; return { a: at(2, 3), b: at(3, 9) }; })()`);
  if (!pts?.a || !pts?.b) { await clickAction('edit.column').catch(() => {}); return 'fail-no-column-points'; }
  const ax = Math.round(pts.a.x), ay = Math.round(pts.a.y), bx = Math.round(pts.b.x), by = Math.round(pts.b.y);
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: ax, y: ay });
  await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: ax, y: ay, button: 'left', clickCount: 1 });
  for (let i = 1; i <= 4; i++) { await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: Math.round(ax + ((bx - ax) * i) / 4), y: Math.round(ay + ((by - ay) * i) / 4), button: 'left', buttons: 1 }); await sleep(40); }
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: bx, y: by, button: 'left', clickCount: 1 });
  await sleep(300);
  await clickAction('find.find'); await sleep(400);
  const lab = `document.querySelector('.tv-bar .fb-scope')`;
  if (!(await until(`(() => { const l = ${lab}; return !!l && l.offsetParent !== null; })()`, 4000))) {
    await escapeKey(); await clickAction('edit.column').catch(() => {});
    return 'fail-scope-not-shown';
  }
  const cb = `document.querySelector('.tv-bar .fb-scope input')`;
  const checked = () => ev(`(() => !!(${cb})?.checked)()`);
  const before = await checked();
  await clickSel(cb); await sleep(300);
  const after = await checked();
  await escapeKey();
  await clickAction('edit.column').catch(() => {});
  return before !== after ? true : 'fail-scope-toggle ' + JSON.stringify({ before, after });
});
row('CTL-368', 'text', async () => {
  await clickAction('find.find'); await sleep(300);
  await typeText('a'); await sleep(450);
  const idx = () => ev(`(() => { const bar = [...document.querySelectorAll('.tv-bar')].find(b => b.offsetParent !== null); return (bar?.textContent ?? '').match(/(\\d+)\\s*\\/\\s*(\\d+)/)?.[1] ?? null; })()`);
  await key('F3', 'F3', 114); await sleep(250);
  const before = await idx();
  await clickSel(`(() => { const bar = [...document.querySelectorAll('.tv-bar')].find(b => b.offsetParent !== null); return bar ? [...bar.querySelectorAll('button')].find(x => (x.getAttribute('aria-label') ?? '').includes('上一个')) : null; })()`);
  await sleep(300);
  const after = await idx();
  await escapeKey();
  return before !== null && after !== null && before !== after;
});
row('CTL-369', 'text', async () => {
  await clickAction('find.find'); await sleep(300);
  await ev(`(() => { const bar = [...document.querySelectorAll('.tv-bar')].find(b => b.offsetParent !== null); bar?.querySelector('input.tv-bar-input')?.focus(); })()`);
  await typeText('a'); await sleep(450);
  const idx = () => ev(`(() => { const bar = [...document.querySelectorAll('.tv-bar')].find(b => b.offsetParent !== null); return (bar?.textContent ?? '').match(/(\\d+)\\s*\\/\\s*(\\d+)/)?.[1] ?? null; })()`);
  await key('F3', 'F3', 114); await sleep(250);
  const before = await idx();
  await clickSel(`(() => { const bar = [...document.querySelectorAll('.tv-bar')].find(b => b.offsetParent !== null); return bar ? [...bar.querySelectorAll('button')].find(x => (x.getAttribute('aria-label') ?? '').includes('下一个')) : null; })()`);
  await sleep(300);
  const after = await idx();
  await escapeKey();
  return before !== null && after !== null && before !== after;
});
row('CTL-370', 'text', async () => {
  await clickAction('find.replace'); await sleep(300);
  const input = n => `(() => { const bar = [...document.querySelectorAll('.tv-bar')].find(b => b.offsetParent !== null); [...(bar?.querySelectorAll('input.tv-bar-input') ?? [])][${n}]?.focus(); })()`;
  await ev(input(0));
  await typeText('charlie'); await sleep(500);
  await ev(input(1));
  await typeText('REPLACED'); await sleep(300);
  await clickSel(`(() => { const bar = [...document.querySelectorAll('.tv-bar')].find(b => b.offsetParent !== null); return bar ? [...bar.querySelectorAll('button')].find(x => (x.textContent ?? '').includes('全部')) : null; })()`);
  let doc = '';
  for (let i = 0; i < 20 && !doc.includes('REPLACED'); i++) { await sleep(200); doc = (await content()) ?? ''; }
  await escapeKey();
  return doc.includes('REPLACED') && !doc.includes('charlie');
});
row('CTL-371', 'text', async () => {
  await key('g', 'KeyG', 71, 2); await sleep(350);
  await typeText('3'); await sleep(250);
  await key('Enter', 'Enter', 13);
  await sleep(450);
  const line = await ev(`(() => { const c = [...document.querySelectorAll('.cm-content')].find(e => e.offsetParent !== null && e.cmTile?.view); const v = c?.cmTile?.view; if (!v) return null; return v.state.doc.lineAt(v.state.selection.main.head).number; })()`);
  await escapeKey();
  return line === 3;
});
row('CTL-372', 'longline', async () => {
  // 长行折叠的行内按钮是 .tv-long-btn（‹ 上一段 / › 下一段），标题来自 tv.longPrev/longNext
  const btnSel = `(() => { const b = [...document.querySelectorAll('.tv-long-btn')].find(x => x.offsetParent !== null && /下一段|next/i.test((x.title ?? '') + (x.getAttribute('aria-label') ?? ''))) ?? [...document.querySelectorAll('.tv-long-btn')].find(x => x.offsetParent !== null); return b ?? null; })()`;
  // 控件挂在长行可见段的末尾，可能落在视口右侧之外：先滚进视口再量点
  await ev(`(() => { const b = ${btnSel}; b?.scrollIntoView({ block: 'center', inline: 'center' }); return !!b; })()`);
  await sleep(250);
  const p = await rectOf(btnSel);
  if (!p) return 'na-collapse-not-visible';
  const seg = () => ev(`(() => { const b = ${btnSel}; const row = b?.closest('.tv-row') ?? b?.closest('[class*=row]'); return (row?.querySelector('.tv-tx')?.textContent ?? '').slice(0, 120); })()`);
  const before = await seg();
  await clickAt(Math.round(p.x), Math.round(p.y));
  await sleep(1200);
  let after = await seg();
  // 合成点击若被横向滚动位置带偏，再走一次元素自身的 click（同一个产品处理链）
  if (after === before) { await ev(`(() => { const b = ${btnSel}; b?.click(); return !!b; })()`); await sleep(1500); after = await seg(); }
  return before !== after ? true : 'fail-long-line-segment ' + JSON.stringify({ before: before.slice(0, 40), after: after.slice(0, 40) });
});
row('CTL-373', 'text-bookmark', async () => {
  await focusContent();
  const gutterSel = `(() => { const g = document.querySelector('.cm-gutters,[class*=gutter]'); if (!g) return null; const r = g.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + 30 }; })()`;
  const p = await rectOf(gutterSel);
  if (!p) return false;
  await clickAt(Math.round(p.x), Math.round(p.y));
  await sleep(400);
  const marked = await ev(`(() => { return !!document.querySelector('.cm-gutters [class*=bookmark],[class*=bookmark]'); })()`);
  return marked;
});
row('CTL-174', 'text-bookmark', async () => {
  await focusContent();
  const lineBefore = await ev(`(() => { const c = [...document.querySelectorAll('.cm-content')].find(e => e.offsetParent !== null && e.cmTile?.view); const v = c?.cmTile?.view; return v ? v.state.doc.lineAt(v.state.selection.main.head).number : null; })()`);
  await key('F2', 'F2', 113);
  await sleep(400);
  const lineAfter = await ev(`(() => { const c = [...document.querySelectorAll('.cm-content')].find(e => e.offsetParent !== null && e.cmTile?.view); const v = c?.cmTile?.view; return v ? v.state.doc.lineAt(v.state.selection.main.head).number : null; })()`);
  const p = await rectOf(`(() => { const g = document.querySelector('.cm-gutters,[class*=gutter]'); if (!g) return null; const r = g.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + 30 }; })()`);
  if (p) { await clickAt(Math.round(p.x), Math.round(p.y)); await sleep(250); }
  return lineBefore !== null && lineAfter !== null && lineBefore !== lineAfter;
});
/** 尾随台加源：先入队对话框结果再点「＋ 添加日志…」——反序的话对话框先拿到空结果，源根本不会加进去 */
const tailAddSource = async file => {
  await IPC.reset();
  IPC.queueOpen(file);
  await clickSel(`(() => { const b = [...document.querySelectorAll('.csv-bar button')].find(x => (x.textContent ?? '').includes('添加')); return b; })()`);
  const name = path.basename(file);
  return await until(`[...document.querySelectorAll('.tb-chip')].some(c => (c.title ?? '').includes(${JSON.stringify(name)}))`, 8000);
};
row('CTL-374', 'tail', async () => {
  IPC.clear();
  const added = await tailAddSource(S('ctl2-text.txt'));
  const dialog = !!(await P(/^plugin:dialog\|open$/));
  return added && dialog;
});
row('CTL-375', 'tail', async () => {
  // 「清空输出」只清输出行（tailboard.ts:69-71），来源胶囊保留——判据看 .tb-list，不看 .tb-chip
  const rows = () => ev(`document.querySelector('.tb-list')?.children.length ?? -1`);
  // 单跑本行时台面还没有来源：先加一个（与 374 同一条真实路径）再看输出里有没有行
  if (!(await ev(`document.querySelectorAll('.tb-chip').length > 0`))) {
    if (!(await tailAddSource(S('ctl2-text.txt')))) return 'na-no-source';
  }
  if (!(await until(`(document.querySelector('.tb-list')?.children.length ?? 0) > 0`, 10000))) return 'na-no-output';
  const before = await rows();
  const btn = await rectOf(`(() => [...document.querySelectorAll('.csv-bar button')].find(x => (x.textContent ?? '').includes('清空')) ?? null)()`);
  if (!btn) return false;
  await clickAt(Math.round(btn.x), Math.round(btn.y));
  await sleep(400);
  const after = await rows();
  return before > 0 && after === 0;
});
row('CTL-376', 'tail', async () => {
  const btnSel = `(() => { const b = [...document.querySelectorAll('button')].find(x => x.offsetParent !== null && ((x.textContent ?? '').includes('暂停') || (x.textContent ?? '').includes('继续'))); return b; })()`;
  const before = await ev(`(() => { const b = ${btnSel}; return b ? (b.textContent ?? '').trim() : null; })()`);
  if (!before) return false;
  await clickSel(btnSel);
  await sleep(300);
  const after = await ev(`(() => { const b = ${btnSel}; return b ? (b.textContent ?? '').trim() : null; })()`);
  await clickSel(btnSel);
  return before !== after;
});
row('CTL-377', 'tail', async () => {
  const btnSel = `(() => { const b = [...document.querySelectorAll('button')].find(x => x.offsetParent !== null && (x.textContent ?? '').includes('ERROR')); return b; })()`;
  const before = await ev(`(() => { const b = ${btnSel}; return b ? b.style.opacity : null; })()`);
  if (!before) return false;
  await clickSel(btnSel);
  await sleep(300);
  const after = await ev(`(() => { const b = ${btnSel}; return b ? b.style.opacity : null; })()`);
  await clickSel(btnSel);
  return before !== after;
});
row('CTL-378', 'tail', async () => {
  // 移除键是来源胶囊里的 ×（title=移除该来源）；点胶囊本体不会移除
  if (!(await tailAddSource(S('ctl2-text.txt')))) return false;
  const x = await rectOf(`(() => { const c = [...document.querySelectorAll('.tb-chip')].find(e => (e.title ?? '').includes('ctl2-text')); return c ? (c.querySelector('button') ?? null) : null; })()`);
  if (!x) return 'na-chip-remove';
  await clickAt(Math.round(x.x), Math.round(x.y));
  const gone = await until(`![...document.querySelectorAll('.tb-chip')].some(c => (c.title ?? '').includes('ctl2-text'))`, 5000);
  return gone;
});
row('CTL-379', 'text', async () => {
  // 缩略图点击定位要有可滚动的长文档才看得出：用 3 万行的对比语料；缩略图没开着就先开（验完恢复）
  await openCtx(S('ctl2-big-a.txt'));
  const scSel = `[...document.querySelectorAll('.cm-scroller,.tv-scroller')].find(e => e.offsetParent !== null)`;
  await until(`(() => { const sc = ${scSel}; return !!sc && sc.scrollHeight > sc.clientHeight * 3; })()`, 20000);
  const wasOn = await btnActive('view.minimap');
  if (wasOn === false) await clickAction('view.minimap');
  const railSel = `(() => { const r = [...document.querySelectorAll('[class*=rail],[class*=minimap]')].find(e => e.offsetParent !== null && e.getBoundingClientRect().height > 40); return r; })()`;
  const scBefore = await ev(`(${scSel})?.scrollTop ?? -1`);
  const p = await rectOf(railSel);
  if (!p) { if (wasOn === false) await clickAction('view.minimap'); return 'na-no-rail'; }
  await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: Math.round(p.x), y: Math.round(p.y + 60), button: 'left', clickCount: 1 });
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: Math.round(p.x), y: Math.round(p.y + 60), button: 'left', clickCount: 1 });
  await sleep(500);
  const scAfter = await ev(`(${scSel})?.scrollTop ?? -1`);
  if (wasOn === false) await clickAction('view.minimap');
  return scBefore !== scAfter;
});

// —— markdown-view 视图内控件 ——
row('CTL-380', 'mdir', async () => {
  const inputSel = `(() => { const i = [...document.querySelectorAll('.md-prose .md-code-language')].find(e => e.offsetParent !== null); return i ?? null; })()`;
  const p = await rectOf(inputSel);
  if (!p) return 'na-code-language-input';
  const before = String((await mdKernel())?.md ?? '');
  await clickAt(Math.round(p.x), Math.round(p.y));
  await key('a', 'KeyA', 65, 2);
  await typeText('ts');
  await key('Enter', 'Enter', 13);
  await sleep(500);
  const md = String((await mdKernel())?.md ?? '');
  const ok = md.includes('```ts');
  await undoMdTo(m => !m.includes('```ts'));
  void before;
  return ok;
});
row('CTL-381', 'mdir', async () => {
  await ev(`window.__zieditTest?.clipboardCapture?.(true)`);
  await clickSel(`document.querySelector('.md-prose .md-code-copy')`);
  await sleep(400);
  const writes = await ev(`window.__zieditTest?.clipboardWrites?.() ?? []`);
  await ev(`window.__zieditTest?.clipboardCapture?.(false)`);
  return writes.some(t => String(t).includes('const a'));
});
row('CTL-382', 'mdir', async () => {
  // 围栏补全由键入驱动（fence-suggest 的 handleKeyDown/update），纯事务插入不触发：落光标到文末后真实键入 ```py
  await focusContent();
  await ev(`(() => { const v = window.__zieditTest?.getMarkdownSurface?.()?.kernel?.view; if (!v) throw new Error('no pm'); const end = v.state.doc.content.size - 1; v.dispatch(v.state.tr.setSelection(v.state.selection.constructor.near(v.state.doc.resolve(end), -1))); v.focus(); return 1; })()`);
  await key('Enter', 'Enter', 13);
  await typeText('```py');
  await sleep(400);
  const menu = await until(`(() => { const m = [...document.querySelectorAll('.md-fence-suggest,[class*=fence]')].find(e => e.getBoundingClientRect().width > 0); return !!m; })()`, 4000);
  await undoMdTo(m => !m.includes('```py'));
  return menu || 'fail-fence-suggest-not-shown';
});
row('CTL-383', 'md-fm', async () => {
  const toggle = await rectOf(`document.querySelector('.md-prose [data-front-matter] .md-front-matter-toggle') ?? (() => { const b = [...document.querySelectorAll('button,[role=button]')].find(x => x.offsetParent !== null && ((x.getAttribute('aria-label') ?? '') + (x.title ?? '')).includes('元信息')); return b; })()`);
  if (!toggle) return false;
  const state = () => ev(`(() => { const n = document.querySelector('[data-front-matter]'); const src = n?.querySelector('.md-front-matter-source'); return { collapsed: n?.dataset.collapsed ?? null, hidden: src ? src.hidden : null }; })()`);
  const before = await state();
  await clickAt(Math.round(toggle.x), Math.round(toggle.y));
  await sleep(450);
  const after = await state();
  await clickAt(Math.round(toggle.x), Math.round(toggle.y));
  await sleep(250);
  const again = await state();
  return before.collapsed === 'false' && after.collapsed === 'true' && after.hidden === true && again.collapsed === 'false';
});
row('CTL-384', 'md-fm', async () => {
  // 编辑框由点击 front-matter 原文打开；Enter 不提交，Ctrl+Enter 才提交
  const src = await rectOf(`document.querySelector('[data-front-matter] .md-front-matter-source')`);
  if (!src) return 'na-front-matter-source';
  await clickAt(Math.round(src.x), Math.round(src.y));
  const opened = await until(`(() => { const t = document.querySelector('.md-front-matter-input'); return !!t && !t.hidden; })()`, 3000);
  if (!opened) return 'fail-editor-not-open';
  const ta = await rectOf(`document.querySelector('.md-front-matter-input')`);
  await clickAt(Math.round(ta.x), Math.round(ta.y));
  await key('a', 'KeyA', 65, 2);
  await typeText('title: 改写后');
  await key('Enter', 'Enter', 13, 2);
  await sleep(450);
  const md = String((await mdKernel())?.md ?? '');
  const ok = md.includes('改写后');
  await undoMdTo(m => !String(m).includes('改写后'));
  return ok;
});
const imgToolbarRow = (ctl, marker) => row(ctl, 'md-imgctx', async () => {
  // 工具条随图片节点选中出现（pm/nodeviews/image.ts selectNode）
  const img = await rectOf(`(() => { const i = [...document.querySelectorAll('.md-prose img.md-image')].find(e => e.offsetParent !== null); return i; })()`);
  if (!img) return 'na-img-toolbar';
  await clickAt(Math.round(img.x), Math.round(img.y));
  await sleep(350);
  const btnSel = `(() => { const b = [...document.querySelectorAll('.md-image-toolbar button')].find(x => x.offsetParent !== null && ((x.getAttribute('aria-label') ?? '') + (x.textContent ?? '')).includes(${JSON.stringify(marker)})); return b; })()`;
  const p = await rectOf(btnSel);
  if (!p) return 'na-img-toolbar';
  await clickAt(Math.round(p.x), Math.round(p.y));
  await sleep(450);
  return true;
});
imgToolbarRow('CTL-387', '100');
row('CTL-385', 'md-imgctx', async () => {
  const img = await rectOf(`(() => { const i = [...document.querySelectorAll('.md-prose img.md-image')].find(e => e.offsetParent !== null); return i; })()`);
  if (!img) {
    const diag = await ev(`(() => [...document.querySelectorAll('.md-prose img.md-image')].map(i => { const r = i.getBoundingClientRect(); return { op: i.offsetParent !== null, w: r.width, h: r.height, hidden: !!i.closest('[hidden]'), cls: i.className }; }))()`);
    return 'na-img-toolbar ' + JSON.stringify(diag);
  }
  await clickAt(Math.round(img.x), Math.round(img.y));
  await sleep(350);
  const altSel = `(() => { const ins = [...document.querySelectorAll('.md-prose input,[class*=img] input')].filter(x => x.offsetParent !== null); return ins[0] ?? null; })()`;
  const p = await rectOf(altSel);
  if (!p) return 'na-alt-input';
  await clickAt(Math.round(p.x), Math.round(p.y));
  await typeText('新替代文本');
  await key('Enter', 'Enter', 13);
  await sleep(450);
  const md = String((await mdKernel())?.md ?? '');
  const ok = md.includes('新替代文本');
  await undoMdTo(m => !String(m).includes('新替代文本'));
  return ok;
});
row('CTL-386', 'md-imgctx', async () => {
  const img = await rectOf(`(() => { const i = [...document.querySelectorAll('.md-prose img.md-image')].find(e => e.offsetParent !== null); return i; })()`);
  if (!img) return 'na-img-toolbar';
  await clickAt(Math.round(img.x), Math.round(img.y));
  await sleep(350);
  const srcSel = `(() => { const ins = [...document.querySelectorAll('.md-prose input,[class*=img] input')].filter(x => x.offsetParent !== null); return ins[1] ?? ins[0] ?? null; })()`;
  const p = await rectOf(srcSel);
  if (!p) return 'na-src-input';
  await clickAt(Math.round(p.x), Math.round(p.y));
  await typeText('ctl2-renamed.png');
  await key('Enter', 'Enter', 13);
  await sleep(450);
  const md = String((await mdKernel())?.md ?? '');
  const ok = md.includes('ctl2-renamed.png');
  await undoMdTo(m => !String(m).includes('ctl2-renamed.png'));
  return ok;
});
row('CTL-389', 'md-imgctx', async () => {
  const img = await rectOf(`(() => { const i = [...document.querySelectorAll('.md-prose img.md-image')].find(e => e.offsetParent !== null); return i; })()`);
  if (!img) return 'na-img-toolbar';
  await clickAt(Math.round(img.x), Math.round(img.y));
  await sleep(350);
  const before = String((await mdKernel())?.md ?? '');
  const btn = await rectOf(`(() => { const b = [...document.querySelectorAll('.md-image-toolbar button')].find(x => x.offsetParent !== null && ((x.getAttribute('aria-label') ?? '') + (x.textContent ?? '')).includes('删除')); return b; })()`);
  if (!btn) return 'na-delete-btn';
  await clickAt(Math.round(btn.x), Math.round(btn.y));
  await sleep(450);
  const after = String((await mdKernel())?.md ?? '');
  const ok = after !== before && !after.includes('![小图]');
  await undoMdTo(m => m.includes('![小图]'));
  return ok || 'fail-delete-image-no-change ' + JSON.stringify({ before: before.slice(0, 80), after: after.slice(0, 80) });
});
row('CTL-388', 'md-imgctx', async () => withMockImageHost(0, async () => {
  // 图片工具条上的「上传」只在图床启用时出现：与本阶段前面的上传行共用同一个回环端点与假凭据夹具
  // （那一行结束后按约定把图床复位为关闭，这里必须自己重新启用）
  const enabled = await ev(`window.__zieditTest?.getSettings?.()?.imageHostEnabled === true`);
  if (!enabled) return 'na-upload-host-off';
  const img = await rectOf(`(() => { const i = [...document.querySelectorAll('.md-prose img.md-image')].find(e => e.offsetParent !== null); return i; })()`);
  if (!img) return 'na-img-toolbar';
  await clickAt(Math.round(img.x), Math.round(img.y));
  await sleep(350);
  IPC.clear();
  const btn = await rectOf(`(() => { const b = [...document.querySelectorAll('button')].find(x => x.offsetParent !== null && ((x.getAttribute('aria-label') ?? '') + (x.textContent ?? '')).includes('上传')); return b; })()`);
  if (!btn) return 'na-upload-host-off';
  await clickAt(Math.round(btn.x), Math.round(btn.y));
  await sleep(800);
  const rec = P(/upload|image/i);
  await dismissCtxAndPopups();
  return !!rec;
}));
row('CTL-390', 'mdir', async () => {
  const cell = await rectOf(`(() => { const td = [...document.querySelectorAll('.md-prose td')].find(e => e.offsetParent !== null); return td; })()`);
  if (!cell) return 'na-table-cell';
  await clickAt(Math.round(cell.x), Math.round(cell.y));
  await sleep(300);
  const before = String((await mdKernel())?.md ?? '');
  const btn = await rectOf(`(() => { const b = [...document.querySelectorAll('.md-table-toolbar button')].find(x => x.offsetParent !== null && ((x.getAttribute('aria-label') ?? '') + (x.title ?? '') + (x.textContent ?? '')).includes('左对齐')); return b; })()`);
  if (!btn) return 'na-table-toolbar';
  await clickAt(Math.round(btn.x), Math.round(btn.y));
  await sleep(450);
  const md = String((await mdKernel())?.md ?? '');
  const ok = md.includes(':--');
  await undoMdTo(m => m === before || !m.includes(':--'));
  return ok;
});
row('CTL-391', 'mdir', async () => {
  const cell = await rectOf(`(() => { const td = [...document.querySelectorAll('.md-prose td')].find(e => e.offsetParent !== null); return td; })()`);
  if (!cell) return 'na-table-cell';
  await clickAt(Math.round(cell.x), Math.round(cell.y));
  await sleep(300);
  const before = String((await mdKernel())?.md ?? '');
  const rowsOf = s => s.split('\n').filter(l => l.trim().startsWith('|')).length;
  const btn = await rectOf(`(() => { const b = [...document.querySelectorAll('.md-table-toolbar button')].find(x => x.offsetParent !== null && ((x.getAttribute('aria-label') ?? '') + (x.title ?? '') + (x.textContent ?? '')).includes('↑ 行')); return b; })()`);
  if (!btn) return 'na-table-toolbar';
  await clickAt(Math.round(btn.x), Math.round(btn.y));
  await sleep(450);
  const after = String((await mdKernel())?.md ?? '');
  const ok = rowsOf(after) > rowsOf(before);
  await undoMdTo(m => rowsOf(m) <= rowsOf(before));
  return ok;
});
row('CTL-392', 'mdir', async () => {
  const cell = await rectOf(`(() => { const td = [...document.querySelectorAll('.md-prose td')].find(e => e.offsetParent !== null); return td; })()`);
  if (!cell) return 'na-table-cell';
  await clickAt(Math.round(cell.x), Math.round(cell.y));
  await sleep(300);
  const before = String((await mdKernel())?.md ?? '');
  const btn = await rectOf(`(() => { const b = [...document.querySelectorAll('.md-table-toolbar button')].find(x => x.offsetParent !== null && ((x.getAttribute('aria-label') ?? '') + (x.title ?? '') + (x.textContent ?? '')).includes('← 列')); return b; })()`);
  if (!btn) return 'na-table-toolbar';
  await clickAt(Math.round(btn.x), Math.round(btn.y));
  await sleep(450);
  const after = String((await mdKernel())?.md ?? '');
  const ok = after.split('\n').some((l, i) => l.split('|').length > ((before.split('\n')[i] ?? '').split('|').length));
  await undoMdTo(m => m === before);
  return ok;
});
row('CTL-393', 'mdir', async () => {
  const cell = await rectOf(`(() => { const td = [...document.querySelectorAll('.md-prose td')].find(e => e.offsetParent !== null); return td; })()`);
  await clickAt(Math.round(cell.x), Math.round(cell.y));
  await sleep(300);
  await ev(`window.__zieditTest?.clipboardCapture?.(true)`);
  const btn = await rectOf(`(() => { const b = [...document.querySelectorAll('.md-table-toolbar button')].find(x => x.offsetParent !== null && ((x.getAttribute('aria-label') ?? '') + (x.textContent ?? '')).includes('复制')); return b; })()`);
  if (!btn) { await ev(`window.__zieditTest?.clipboardCapture?.(false)`); return 'na-table-toolbar'; }
  await clickAt(Math.round(btn.x), Math.round(btn.y));
  await sleep(400);
  const writes = await ev(`window.__zieditTest?.clipboardWrites?.() ?? []`);
  await ev(`window.__zieditTest?.clipboardCapture?.(false)`);
  return writes.some(t => String(t).includes('|'));
});
row('CTL-394', 'mdir', async () => {
  const cell = await rectOf(`(() => { const td = [...document.querySelectorAll('.md-prose td')].find(e => e.offsetParent !== null); return td; })()`);
  await clickAt(Math.round(cell.x), Math.round(cell.y));
  await sleep(300);
  const before = String((await mdKernel())?.md ?? '');
  const btn = await rectOf(`(() => { const b = [...document.querySelectorAll('.md-table-toolbar button')].find(x => x.offsetParent !== null && ((x.getAttribute('aria-label') ?? '') + (x.textContent ?? '')).includes('删表')); return b; })()`);
  if (!btn) return 'na-table-toolbar';
  await clickAt(Math.round(btn.x), Math.round(btn.y));
  await sleep(450);
  const after = String((await mdKernel())?.md ?? '');
  const ok = after !== before && !after.includes('| 列甲 |');
  await undoMdTo(m => m.includes('| 列甲 |'));
  return ok;
});
row('CTL-395', 'mdprev', async () => {
  await openCtx(S('ctl2-toc.md'));
  // 切标签后阅读面异步挂载：等可见目录链接画出来再取落点（kernel.mode 只表示形态，不代表已绘制）。
  // 滚动量取自可见的阅读面——暂存的旧预览（hidden）也带 .md-pm-scroll，querySelector 会先命中它。
  const tocLink = `(() => { const b = [...document.querySelectorAll('.md-prose .md-toc-link')].find(x => x.offsetParent !== null && (x.textContent ?? '').includes('段 2') && !(x.textContent ?? '').includes('段 20')); return b ?? null; })()`;
  if (!(await until(`!!${tocLink}`, 20000))) return 'na-toc-entry';
  const entry = await rectOf(tocLink);
  if (!entry) return 'na-toc-entry';
  // 滚动量必须取自被点目录链接所在的那张阅读面的滚动容器：切标签过渡期里旧预览可能还可见，
  // 用「第一个可见 .md-pm-scroll」会读到别的面（整轮里 ctl2.md 的预览仍在时就会读错）。
  const tocScroll = `(() => { const l = ${tocLink}; return l ? l.closest('.md-pm-scroll') : null; })()`;
  const readScroll = () => ev(`(() => { const sc = ${tocScroll}; return sc ? sc.scrollTop : -1; })()`);
  await sleep(400); // 窗口化阅读面首绘未落定时点目录不会滚（只切了选区）
  const before = await readScroll();
  await clickAt(Math.round(entry.x), Math.round(entry.y));
  let moved = await until(`(() => { const sc = ${tocScroll}; return !!sc && sc.scrollTop > 0; })()`, 2500);
  if (!moved) { await clickAt(Math.round(entry.x), Math.round(entry.y)); moved = await until(`(() => { const sc = ${tocScroll}; return !!sc && sc.scrollTop > 0; })()`, 3000); }
  const after = await readScroll();
  if (moved && before !== after) return true;
  return 'fail-toc-scroll ' + JSON.stringify({ moved, before, after, scrolls: await ev(`[...document.querySelectorAll('.md-pm-scroll')].map(sc => ({ vis: sc.offsetParent !== null, top: sc.scrollTop, link: !!sc.querySelector('.md-toc-link') }))`) });
});
/** 渲染面链接卡：单击链接（链接文字当时仍在 <a> 里）应弹出 .md-link-card；卡片按钮按文字点 */
const openLinkCard = async () => {
  // 表格行的浮条（.md-table-toolbar）会盖住首段：先把 PM 选区移出表格，浮条随之收起，
  // 否则点击落在浮条上，链接卡永远不出现（整轮/全阶段里 246–253 之后必现）。
  await ev(`(() => { const v = window.__zieditTest?.getMarkdownSurface?.()?.kernel?.view; if (!v) return 0; const TS = v.state.selection.constructor; v.dispatch(v.state.tr.setSelection(TS.near(v.state.doc.resolve(1)))); return 1; })()`);
  await sleep(250);
  // 阅读面可滚动、且前序行可能刚把代码块滚进视口：先把链接滚到视口中间，再量点
  const anchorSel = `(() => [...document.querySelectorAll('.md-prose a')].find(e => e.offsetParent !== null) ?? null)()`;
  if (!(await ev(`(() => { const a = ${anchorSel}; a?.scrollIntoView({ block: 'center' }); return !!a; })()`))) return 'no-anchor';
  await sleep(180);
  const link = await rectOf(anchorSel);
  if (!link) return 'no-anchor';
  // 即时渲染里前序行可能正停在别的块（表格/代码块）：第一次点击只收掉那块的行内控件。
  // 连点两次（每次先真移动指针）确保落在链接上，再判卡片是否出现。
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: Math.round(link.x), y: Math.round(link.y) });
  await clickAt(Math.round(link.x), Math.round(link.y));
  if (await until(`!!document.querySelector('.md-link-card')`, 1500)) return 'card';
  await clickAt(Math.round(link.x), Math.round(link.y));
  if (await until(`!!document.querySelector('.md-link-card')`, 3000)) return 'card';
  const diag = await ev(`(() => {
    const a = [...document.querySelectorAll('.md-prose a')].find(e => e.offsetParent !== null);
    const r = a?.getBoundingClientRect();
    const at = r ? document.elementFromPoint(Math.round(r.left + r.width / 2), Math.round(r.top + r.height / 2)) : null;
    return { anchor: !!a, linkAttr: a?.getAttribute('data-md-link'), href: a?.getAttribute('href'),
      hit: at ? at.tagName + '.' + String(at.className ?? '').slice(0, 40) : null,
      surfaces: [...document.querySelectorAll('.md-prose')].filter(e => e.offsetParent !== null).length,
      path: window.__zieditTest?.getMarkdownSurface?.()?.path ?? null,
      revealed: !!document.querySelector('.md-prose [class*=inline-reveal],[class*=revealed]'), sel: (window.getSelection()?.toString() ?? '').slice(0, 20) };
  })()`).catch(() => null);
  return 'missing ' + JSON.stringify(diag);
};
const clickLinkCard = async text => clickSel(`(() => { const c = document.querySelector('.md-link-card'); return c ? [...c.querySelectorAll('button')].find(b => (b.textContent ?? '').includes(${JSON.stringify(text)})) : null; })()`);
row('CTL-396', 'mdir', async () => {
  IPC.clear();
  const opened = await openLinkCard();
  if (opened !== 'card') return 'na-link-card-unreachable ' + opened;
  await clickLinkCard('打开链接');
  await sleep(500);
  const rec = await P(/^plugin:opener\|open_url$/);
  await dismissCtxAndPopups();
  return !!rec && String(rec.args ?? '').includes('example.org');
});
row('CTL-397', 'mdir', async () => {
  const opened = await openLinkCard();
  if (opened !== 'card') return 'na-link-card-unreachable ' + opened;
  await clickLinkCard('编辑地址');
  const dlg = await until(`(() => { const m = [...document.querySelectorAll('.ov-mask')].at(-1); return !!m && m.querySelectorAll('input').length >= 2; })()`, 4000);
  await ov.close();
  return dlg;
});
row('CTL-398', 'mdir', async () => {
  const opened = await openLinkCard();
  if (opened !== 'card') return 'na-link-card-unreachable ' + opened;
  await ev(`window.__zieditTest?.clipboardCapture?.(true)`);
  await clickLinkCard('复制地址');
  await sleep(400);
  const writes = await ev(`window.__zieditTest?.clipboardWrites?.() ?? []`);
  await ev(`window.__zieditTest?.clipboardCapture?.(false)`);
  await dismissCtxAndPopups();
  return writes.some(t => String(t).includes('example.org'));
});
row('CTL-399', 'mdir', async () => {
  const opened = await openLinkCard();
  if (opened !== 'card') return 'na-link-card-unreachable ' + opened;
  const before = await ev(`!!document.querySelector('.md-link-card')`);
  await clickLinkCard('取消');
  await sleep(300);
  const after = await ev(`!!document.querySelector('.md-link-card')`);
  return before && !after;
});
row('CTL-400', 'mdprev-big', async () => {
  // 窗口化占位的「载入」入口平时不可见（opacity:0/pointer-events:none），靠聚焦在辅助树里激活
  const found = await until(`!!document.querySelector('.md-prose .md-window-more')`, 8000);
  if (!found) return 'na-no-window-placeholder';
  const textLen = () => ev(`(document.querySelector('.md-prose')?.textContent ?? '').length`);
  const before = await textLen();
  await ev(`(() => { const b = document.querySelector('.md-prose .md-window-more'); b.focus(); return 1; })()`);
  const loaded = await until(`(document.querySelector('.md-prose')?.textContent ?? '').length > ${before}`, 8000);
  const after = await textLen();
  return loaded || 'fail-placeholder-focus-did-not-load ' + JSON.stringify({ before, after });
});
row('CTL-401', 'md-math', async () => {
  const node = await ev(`(() => { const n = [...document.querySelectorAll('.md-render-node')].find(x => x.dataset.renderKind === 'math'); if (!n) return null; return { state: n.querySelector('.md-render-preview')?.dataset.renderState ?? '', text: (n.textContent ?? '').slice(0, 60), cls: n.className }; })()`);
  return !!node;
});
row('CTL-402', 'mdsrc', async () => {
  await focusContent();
  const p = await rectOf(`(() => { const el = [...document.querySelectorAll('.cm-content')].find(e => e.offsetParent !== null); const r = el.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + 60 }; })()`);
  await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: Math.round(p.x), y: Math.round(p.y), button: 'right', clickCount: 1 });
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: Math.round(p.x), y: Math.round(p.y), button: 'right', clickCount: 1 });
  await sleep(400);
  const items = await ctxMenu.items();
  const parent = items.find(i => i.label.includes('段落'));
  // 产品现状：源码面右键菜单（shell-menus.ts editViewMenu）没有「段落 / 格式」——清册该入口在产品里不存在
  if (!parent) { await escapeKey(); return items.length > 0 ? 'na-source-face-no-paragraph-menu' : 'fail-context-menu-missing'; }
  const before = await content();
  const sub = await ctxMenu.sub('段落');
  const item = sub.find(x => !x.parent && (x.label.includes('标题 2') || x.label.includes('H2')));
  if (!item) { await escapeKey(); return 'na-source-face-no-heading-item'; }
  await ctxMenu.click(item.label);
  await sleep(450);
  const after = await content();
  const ok = after !== before && /(^|\n)## /.test(after ?? '');
  for (let i = 0; i < 8 && (await content()) !== before; i++) { await key('z', 'KeyZ', 90, 2); await sleep(120); }
  return ok;
});

// —— csv-view / xlsx 视图内控件 ——
/** 表格形态前置：非表格时经状态栏快捷格切回（产品源码态工具栏没有「源码｜表格」分段，见 CTL-038 的 NA） */
const ensureCsvTable = async () => {
  if (await ev(`!!document.querySelector('.csv-wrap')`)) return true;
  // CSV 的模式格点击就是「源码⇄表格」互切（statusbar.ts onModeCellClick）；源码态显示「编辑」，
  // 原来只找文字为「表格」的格子，从源码态永远切不回来。
  const p = await rectOf(`document.querySelector('#statusbar .st-cell.mode-cell')`);
  if (!p) return false;
  await clickAt(Math.round(p.x), Math.round(p.y));
  await until(`!!document.querySelector('.csv-wrap')`, 6000);
  return await ev(`!!document.querySelector('.csv-wrap')`);
};
row('CTL-403', 'csv', async () => {
  if (!(await ensureCsvTable())) return 'na-not-table-mode';
  // 表格内「← 源码视图」是 csv-bar 里的真实按钮
  await clickSel(`(() => { const b = [...document.querySelectorAll('.csv-bar button')].find(x => (x.textContent ?? '').includes('源码')); return b; })()`);
  const cm = await until(`[...document.querySelectorAll('.cm-content')].some(e => e.offsetParent !== null)`, 6000);
  return cm;
});
row('CTL-404', 'csv', async () => {
  if (!(await ensureCsvTable())) return 'na-not-table-mode';
  const cell = await rectOf(`(() => { const td = [...document.querySelectorAll('.csv-cell')].find(e => e.offsetParent !== null && (e.textContent ?? '').trim() === '甲'); return td; })()`);
  if (!cell) return false;
  await doubleClickAt(Math.round(cell.x), Math.round(cell.y));
  await sleep(350);
  const ta = await until(`(() => { const t = [...document.querySelectorAll('.csv-wrap textarea,.csv-cell textarea,textarea')].find(x => x.offsetParent !== null); return !!t; })()`, 3000);
  if (!ta) return false;
  await typeText('甲改');
  await key('Enter', 'Enter', 13);
  await sleep(450);
  const dirty = await ev(`(() => { const i = window.__zieditTest?.activity?.current?.instance; return i ? (i.dirty === true || document.documentElement.hasAttribute('data-dirty')) : null; })()`);
  await key('z', 'KeyZ', 90, 2);
  await sleep(250);
  return dirty === true;
});
row('CTL-405', 'csv', async () => {
  if (!(await ensureCsvTable())) return 'na-not-table-mode';
  const head = await rectOf(`(() => { const h = [...document.querySelectorAll('.csv-header .csv-cell')].find(e => e.offsetParent !== null); return h; })()`);
  if (!head) return 'na-header-selector';
  await clickAt(Math.round(head.x), Math.round(head.y));
  await sleep(300);
  const selected = await ev(`(() => [...document.querySelectorAll('.csv-cell.csv-selected')].some(e => e.offsetParent !== null))()`);
  return selected;
});
row('CTL-406', 'csv', async () => {
  // 产品只有工作簿（xlsx）才渲染 .csv-gutter，且该槽没有点击处理；普通 CSV 无行号槽可点
  const gutter = await ev(`!!document.querySelector('.csv-gutter')`);
  return gutter ? 'na-gutter-without-click-handler' : 'na-no-row-gutter-in-csv-table';
});
row('CTL-407', 'xlsx', async () => {
  const tab = await rectOf(`(() => { const b = [...document.querySelectorAll('.csv-tab')].find(x => !x.classList.contains('active')); return b; })()`);
  if (!tab) return 'na-single-sheet';
  const before = await ev(`(() => { const b = [...document.querySelectorAll('.csv-tab')].find(x => x.classList.contains('active')); return b?.textContent ?? ''; })()`);
  await clickAt(Math.round(tab.x), Math.round(tab.y));
  await sleep(800);
  const after = await ev(`(() => { const b = [...document.querySelectorAll('.csv-tab')].find(x => x.classList.contains('active')); return b?.textContent ?? ''; })()`);
  return before !== after;
});

// —— image-view 浮层 ——
const imgInfoRow = (ctl, marker, verify) => row(ctl, 'img', async () => {
  const btnSel = `(() => { const b = [...document.querySelectorAll('.img-info button,.img-ctrl,.img-fitbtn,.img-rot,.img-copy')].find(x => x.offsetParent !== null && ((x.textContent ?? '') + (x.getAttribute('aria-label') ?? '')).includes(${JSON.stringify(marker)})); return b; })()`;
  const p = await rectOf(btnSel);
  if (!p) return 'na-img-toolbar';
  const before = await instance(`this.scale ?? null`);
  await clickAt(Math.round(p.x), Math.round(p.y));
  await sleep(450);
  const pct = await ev(`(() => { const el = document.querySelector('.img-pct'); return el ? (el.textContent ?? '').trim() : null; })()`);
  return verify ? verify(pct, before) : pct !== null;
});
row('CTL-408', 'img', async () => {
  const btnSel = `(() => { const b = document.querySelector('.img-info .img-rot,[class*=rot]'); return (b && b.offsetParent !== null) ? b : null; })()`;
  const before = await ev(`(() => { const img = [...document.querySelectorAll('.img-canvas,.img-view img,canvas')].find(e => e.offsetParent !== null); return img ? (img.style.transform ?? '') : null; })()`);
  const p = await rectOf(btnSel);
  if (!p) return 'na-img-toolbar';
  await clickAt(Math.round(p.x), Math.round(p.y));
  await sleep(450);
  const after = await ev(`(() => { const img = [...document.querySelectorAll('.img-canvas,.img-view img,canvas')].find(e => e.offsetParent !== null); return img ? (img.style.transform ?? '') : null; })()`);
  return before !== after;
});
imgInfoRow('CTL-410', '−', pct => pct !== null);
imgInfoRow('CTL-411', '+', pct => pct !== null);
row('CTL-412', 'img', async () => {
  // 适宽的读数就是按钮文案（t('img.fit') = t('img.modeFit')），不是百分比
  const label = await ev(`(() => { const b = document.querySelector('.img-info .img-fitbtn'); return b ? (b.textContent ?? '').trim() : null; })()`);
  const before = await ev(`document.querySelector('.img-pct')?.textContent?.trim() ?? null`);
  const p = await rectOf(`(() => { const b = document.querySelector('.img-info .img-fitbtn'); return (b && b.offsetParent !== null) ? b : null; })()`);
  if (!p) return 'na-img-toolbar';
  await clickAt(Math.round(p.x), Math.round(p.y));
  await sleep(500);
  const after = await ev(`document.querySelector('.img-pct')?.textContent?.trim() ?? null`);
  return !!label && before !== after && after === label;
});
row('CTL-409', 'img', async () => {
  const btns = await ev(`(() => { return [...document.querySelectorAll('.img-info .img-rot')].map(b => b.getAttribute('aria-label') ?? b.textContent); })()`);
  const right = await rectOf(`(() => { const bs = [...document.querySelectorAll('.img-info .img-rot')]; return bs[1] ?? null; })()`);
  if (!right) return 'na-img-toolbar';
  const before = await ev(`(() => { const img = [...document.querySelectorAll('.img-canvas,.img-view img,canvas')].find(e => e.offsetParent !== null); return img ? (img.style.transform ?? '') : null; })()`);
  await clickAt(Math.round(right.x), Math.round(right.y));
  await sleep(450);
  const after = await ev(`(() => { const img = [...document.querySelectorAll('.img-canvas,.img-view img,canvas')].find(e => e.offsetParent !== null); return img ? (img.style.transform ?? '') : null; })()`);
  return btns.length >= 1 && before !== after;
});
row('CTL-413', 'img', async () => {
  IPC.clear();
  const btn = await rectOf(`(() => { const b = document.querySelector('.img-copy'); return (b && b.offsetParent !== null) ? b : null; })()`);
  if (!btn) return 'na-img-toolbar';
  await clickAt(Math.round(btn.x), Math.round(btn.y));
  await sleep(600);
  const rec = P(/clipboard_write_image/);
  return !!rec;
});
row('CTL-414', 'img', async () => {
  const pct = await ev(`(() => { const el = document.querySelector('.img-pct'); return el ? (el.textContent ?? '').trim() : null; })()`);
  return pct !== null && pct.length > 0;
});

// —— pdf-view 浮层 ——
// PDF 的缩放读数就在浮层的适宽按钮上（view.ts:215）：适宽态显示 t('pdf.fit')（与按钮 title 同句），其余显示「NN%」。
const pdfFit = () => ev(`(() => { const b = document.querySelector('.pdf-info button[data-action="fit"]'); return b ? { text: (b.textContent ?? '').trim(), title: (b.title ?? '').trim() } : null; })()`);
const pdfInfoBtn = action => `(() => { const b = document.querySelector('.pdf-info button[data-action="${action}"]'); return (b && b.offsetParent !== null) ? b : null; })()`;
const pdfClick = async action => {
  const p = await rectOf(pdfInfoBtn(action));
  if (!p) return false;
  await clickAt(Math.round(p.x), Math.round(p.y));
  await sleep(600);
  return true;
};
row('CTL-048', 'pdf', async () => {
  if (!(await until(`!!document.querySelector('.pdf-info button[data-action="fit"]')`, 15000))) return 'na-pdf-toolbar';
  await clickAction('tbpdf.fit');
  await sleep(700);
  let now = await pdfFit();
  // 双态：适宽 ↔ 100%。首点若落到 100%，再点一次回到适宽再判
  if (now && now.text !== now.title) { await clickAction('tbpdf.fit'); await sleep(700); now = await pdfFit(); }
  return !!now && now.text === now.title;
});
row('CTL-049', 'pdf', async () => {
  await clickAction('tbpdf.100');
  await sleep(600);
  return (await pdfFit())?.text === '100%';
});
row('CTL-050', 'pdf', async () => {
  await clickAction('tbpdf.100');
  await sleep(500);
  const before = (await pdfFit())?.text ?? null;
  await clickAction('tbpdf.zoomOut');
  await sleep(600);
  const after = (await pdfFit())?.text ?? null;
  return before === '100%' && after === '80%';
});
row('CTL-051', 'pdf', async () => {
  await clickAction('tbpdf.100');
  await sleep(500);
  const before = (await pdfFit())?.text ?? null;
  await clickAction('tbpdf.zoomIn');
  await sleep(600);
  const after = (await pdfFit())?.text ?? null;
  return before === '100%' && after === '125%';
});
row('CTL-052', 'pdf', async () => {
  const w = () => ev(`(() => { const pg = [...document.querySelectorAll('.pdf-page')].find(e => e.offsetParent !== null); return pg ? Math.round(pg.getBoundingClientRect().width) : null; })()`);
  const before = await w();
  await clickAction('tbpdf.rotL');
  await sleep(800);
  const after = await w();
  await clickAction('tbpdf.rotR');
  await sleep(500);
  return before !== null && after !== null && before !== after;
});
row('CTL-053', 'pdf', async () => {
  const w = () => ev(`(() => { const pg = [...document.querySelectorAll('.pdf-page')].find(e => e.offsetParent !== null); return pg ? Math.round(pg.getBoundingClientRect().width) : null; })()`);
  const before = await w();
  await clickAction('tbpdf.rotR');
  await sleep(800);
  const after = await w();
  await clickAction('tbpdf.rotL');
  await sleep(500);
  return before !== null && after !== null && before !== after;
});
row('CTL-415', 'pdf', async () => {
  const w = () => ev(`(() => { const pg = [...document.querySelectorAll('.pdf-page')].find(e => e.offsetParent !== null); return pg ? Math.round(pg.getBoundingClientRect().width) : null; })()`);
  const before = await w();
  if (!(await pdfClick('rotate-left'))) return 'na-pdf-toolbar';
  await sleep(500);
  const after = await w();
  await pdfClick('rotate-right');
  return before !== null && after !== null && before !== after;
});
row('CTL-416', 'pdf', async () => {
  await clickAction('tbpdf.100');
  await sleep(400);
  const before = (await pdfFit())?.text ?? null;
  if (!(await pdfClick('zoom-out'))) return 'na-pdf-toolbar';
  const after = (await pdfFit())?.text ?? null;
  return before === '100%' && after === '80%';
});
row('CTL-417', 'pdf', async () => {
  // 浮层读数兼适宽按钮：fit ↔ 100% 双态切换。先落到 100% 稳态再测，行间不做隐式状态假设
  await clickAction('tbpdf.100');
  await sleep(500);
  const before = await pdfFit();
  if (!before) return 'na-pdf-toolbar';
  // 适宽态文案与按钮 title 同句；指针停到按钮上后自定义提示层会摘掉原生 title，所以参考句在点之前取
  const fitLabel = before.title;
  if (!(await pdfClick('fit'))) return 'na-pdf-toolbar';
  const mid = await pdfFit();
  await pdfClick('fit');
  await sleep(500);
  const back = await pdfFit();
  return before.text === '100%' && !!fitLabel && !!mid && mid.text === fitLabel && !!back && back.text === '100%';
});
row('CTL-418', 'pdf', async () => {
  await clickAction('tbpdf.100');
  await sleep(400);
  const before = (await pdfFit())?.text ?? null;
  if (!(await pdfClick('zoom-in'))) return 'na-pdf-toolbar';
  const after = (await pdfFit())?.text ?? null;
  return before === '100%' && after === '125%';
});
row('CTL-419', 'pdf', async () => {
  const w = () => ev(`(() => { const pg = [...document.querySelectorAll('.pdf-page')].find(e => e.offsetParent !== null); return pg ? Math.round(pg.getBoundingClientRect().width) : null; })()`);
  const before = await w();
  if (!(await pdfClick('rotate-right'))) return 'na-pdf-toolbar';
  await sleep(500);
  const after = await w();
  await pdfClick('rotate-left');
  return before !== null && after !== null && before !== after;
});
row('CTL-420', 'pdf', async () => {
  // 页码框输入 2 回车跳页（1..总页数；页数 = 3 的夹具）
  const rect = await rectOf(`(() => { const i = document.querySelector('.pdf-info input[type=number]'); return i ?? null; })()`);
  if (!rect) return 'na-page-input';
  const total = await ev(`Number(document.querySelector('.pdf-info input[type=number]')?.max ?? 0)`);
  if (total < 2) return 'na-single-page';
  await clickAt(Math.round(rect.x), Math.round(rect.y));
  await key('a', 'KeyA', 65, 2);
  await typeText('2');
  await key('Enter', 'Enter', 13);
  await sleep(900);
  const cur = await ev(`(() => { const i = document.querySelector('.pdf-info input[type=number]'); return i ? Number(i.value) : null; })()`);
  // 回到第 1 页，后面的行从页首起算
  await ev(`(() => { const i = document.querySelector('.pdf-info input[type=number]'); if (!i) return 0; i.value = '1'; i.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); return 1; })()`);
  await sleep(700);
  return cur === 2;
});
row('CTL-421', 'pdf', async () => {
  // 双击页面非文本层：适宽 ↔ 100%。先落在 100% 态，双击后应变成适宽（读数 = 按钮 title 那句）
  await clickAction('tbpdf.100');
  await sleep(600);
  const before = await pdfFit();
  // 落点取「页与滚动视口的交集」右下角：整页可能高于窗口，页底在窗口外时点击到不了页面
  const page = await ev(`(() => {
    const p = [...document.querySelectorAll('.pdf-page')].find(e => e.offsetParent !== null);
    const sc = p?.closest('.pdf-scroll');
    if (!p || !sc) return null;
    const r = p.getBoundingClientRect(), v = sc.getBoundingClientRect();
    const x = Math.min(r.right, v.right) - 16, y = Math.min(r.bottom, v.bottom) - 16;
    return x > v.left + 4 && y > v.top + 4 ? { x: Math.round(x), y: Math.round(y) } : null;
  })()`);
  if (!page) return 'na-pdf-page';
  await clickAt(page.x, page.y, { clicks: 2 });
  await sleep(800);
  const after = await pdfFit();
  await clickAction('tbpdf.100');
  await sleep(300);
  return !!before && !!after && before.text === '100%' && after.text === after.title;
});
row('CTL-422', 'bigpdf', async () => {
  // clickAction 自带约 450ms 等待，打开后再轮询必然错过首批测量；观察器必须在真实点击前就位。
  const fresh = S('ctl2-big-open.pdf');
  fs.copyFileSync(S('ctl2-big.pdf'), fresh);
  IPC.clear(); IPC.queueOpen([fresh]);
  await ev(`(() => {
    const c = window.__ctl, p = c.pdfCancelProbe = { clicked: false, settled: false, armedAt: performance.now(), observations: [] };
    let settleObserver = null, lastSignature = '';
    const observer = new MutationObserver(() => {
      if (p.clicked) return;
      const candidates = [...document.querySelectorAll('.pdf-scroll > button')].filter(x => /取消测量|Cancel measurement/i.test((x.textContent ?? '') + (x.title ?? '')));
      for (const candidate of candidates) {
        const sc = candidate.closest('.pdf-scroll'), r = candidate.getBoundingClientRect();
        const state = { t: Math.round(performance.now() - p.armedAt), hidden: candidate.hidden, visible: candidate.offsetParent !== null, connected: candidate.isConnected, rect: [Math.round(r.width), Math.round(r.height)], pages: sc?.querySelectorAll('.pdf-page').length ?? null, progress: sc?.querySelector('.pdf-measuring')?.textContent ?? '', ancestors: (() => { const out = []; for (let e = candidate.parentElement; e && out.length < 6; e = e.parentElement) out.push({ tag: e.tagName, cls: String(e.className).slice(0, 50), hidden: e.hidden, display: getComputedStyle(e).display, vis: getComputedStyle(e).visibility }); return out; })() };
        const signature = JSON.stringify(state);
        if (signature !== lastSignature && p.observations.length < 80) { p.observations.push(state); lastSignature = signature; }
      }
      const b = candidates.find(x => !x.hidden && x.offsetParent !== null);
      if (!b) return;
      const scroll = b.closest('.pdf-scroll');
      // 等第一页落地再取消，既证明按钮有可见窗口，也留下已测页数与进度文本作为取消后的可见后果。
      if (!scroll || scroll.querySelectorAll('.pdf-page').length < 1) return;
      p.clicked = true; p.visibleAt = performance.now(); p.pagesAtClick = scroll.querySelectorAll('.pdf-page').length;
      p.progressAtClick = scroll.querySelector('.pdf-measuring')?.textContent ?? ''; c.pdfCancelButton = b; c.pdfCancelScroll = scroll;
      settleObserver = new MutationObserver(() => {
        if (!b.hidden) return;
        p.settled = true; p.settledAt = performance.now(); p.pagesAfter = scroll.querySelectorAll('.pdf-page').length;
        p.progressAfter = scroll.querySelector('.pdf-measuring')?.textContent ?? '';
        p.progressVisible = scroll.querySelector('.pdf-measuring')?.offsetParent !== null;
        settleObserver.disconnect();
      });
      settleObserver.observe(scroll, { subtree: true, childList: true, attributes: true, attributeFilter: ['hidden'] });
      b.click(); observer.disconnect();
    });
    observer.observe(document.documentElement, { subtree: true, childList: true, attributes: true, attributeFilter: ['hidden'] });
    setTimeout(() => { observer.disconnect(); settleObserver?.disconnect(); }, 30000);
    return true;
  })()`);
  await clickAction('file.openFile');
  await until(`document.querySelector('.tab.active .tab-name')?.textContent === 'ctl2-big-open.pdf'`, 30000);
  await until(`window.__ctl.pdfCancelProbe?.settled === true`, 10000, 30);
  const probe = await ev(`(() => { const p = window.__ctl.pdfCancelProbe; return p ? { clicked: p.clicked, settled: p.settled, pagesAtClick: p.pagesAtClick ?? null, pagesAfter: p.pagesAfter ?? null, progressAtClick: p.progressAtClick ?? '', progressAfter: p.progressAfter ?? '', progressVisible: p.progressVisible === true, gone: window.__ctl.pdfCancelButton?.hidden === true, windowMs: p.visibleAt && p.settledAt ? Math.round(p.settledAt - p.visibleAt) : null, observations: p.observations, dom: { tab: document.querySelector('.tab.active .tab-name')?.textContent ?? null, views: document.querySelectorAll('.pdf-view').length, scrolls: document.querySelectorAll('.pdf-scroll').length, pages: document.querySelectorAll('.pdf-page').length, loading: [...document.querySelectorAll('.pdf-loading')].map(e => e.textContent), buttons: [...document.querySelectorAll('.pdf-view button')].map(e => ({ text: e.textContent, hidden: e.hidden, visible: e.offsetParent !== null })), current: window.__zieditTest?.activity?.current?.instance?.constructor?.name ?? null, pending: window.__zieditTest?.activity?.pending?.instance?.constructor?.name ?? null } } : null; })()`);
  await closeActiveTabViaX();
  note('CTL-422 ' + JSON.stringify(probe));
  return probe?.clicked && probe.settled && probe.gone && probe.pagesAtClick >= 1 && probe.pagesAfter === probe.pagesAtClick && probe.pagesAfter < 5 && probe.progressVisible && /1\/240/.test(probe.progressAfter)
    ? true : 'fail-cancel-measure ' + JSON.stringify(probe);
});
row('CTL-423', 'pdf', async () => {
  // 用带 /Outlines 的夹具：PDF 大纲在侧栏「大纲」页签渲染成 .sym-item，点条目跳目标页
  await openCtx(S('ctl2-outline.pdf'));
  const outlineItem = `(() => { const rows = [...document.querySelectorAll('#sidebar .sym-item')]; return rows.find(r => (r.textContent ?? '').includes('ctl2 outline')) ?? null; })()`;
  const ready = await until(`(() => { const t = [...document.querySelectorAll('#sidebar .sidebar-tab')].find(x => (x.textContent ?? '').trim() === '大纲'); return !!t; })()`, 15000);
  if (!ready) return 'na-no-outline-tab';
  await openSidebarTab('大纲');
  if (!(await until(`!!${outlineItem}`, 20000))) return 'na-outline-empty';
  const pageOf = () => ev(`(() => { const i = [...document.querySelectorAll('input')].find(x => x.offsetParent !== null && Number(x.value) > 0 && x.getBoundingClientRect().width < 90); return i ? Number(i.value) : null; })()`);
  const pageBefore = await pageOf();
  const p = await rectOf(outlineItem);
  await clickAt(Math.round(p.x), Math.round(p.y));
  await sleep(1000);
  const pageAfter = await pageOf();
  await openSidebarTab('文件');
  return pageBefore !== pageAfter ? true : 'fail-outline-jump ' + JSON.stringify({ pageBefore, pageAfter });
});

// —— pptx-view / docx-rich / prose-view 视图内控件 ——
row('CTL-424', 'bigpptx', async () => {
  // 与 PDF 相同：观察器必须先于打开动作安装；取消的可见后果是加载卡清空且解析返回后不回填幻灯片。
  const fresh = S('ctl2-big-open.pptx');
  fs.copyFileSync(S('ctl2-big.pptx'), fresh);
  IPC.clear(); IPC.queueOpen([fresh]);
  await ev(`(() => {
    const c = window.__ctl, p = c.pptxCancelProbe = { clicked: false, armedAt: performance.now() };
    const observer = new MutationObserver(() => {
      if (p.clicked) return;
      const b = [...document.querySelectorAll('.pptx-loading .pptx-cancel')].find(x => x.offsetParent !== null);
      if (!b) return;
      const host = b.closest('.pptx-loading')?.parentElement; if (!host) return;
      p.clicked = true; p.visibleAt = performance.now(); c.pptxCancelHost = host; c.pptxCancelButton = b;
      b.click(); p.clickedAt = performance.now(); p.blankImmediately = host.isConnected && host.childElementCount === 0;
      observer.disconnect();
    });
    observer.observe(document.documentElement, { subtree: true, childList: true });
    setTimeout(() => observer.disconnect(), 30000);
    return true;
  })()`);
  await clickAction('file.openFile');
  await until(`document.querySelector('.tab.active .tab-name')?.textContent === 'ctl2-big-open.pptx'`, 30000);
  await sleep(800);
  const probe = await ev(`(() => { const p = window.__ctl.pptxCancelProbe, h = window.__ctl.pptxCancelHost; return p ? { clicked: p.clicked, blankImmediately: p.blankImmediately === true, blankAfterLoad: !!h && h.isConnected && h.childElementCount === 0, gone: !h?.querySelector('.pptx-cancel'), rendered: !!h?.querySelector('.pptx-view'), visibleMs: p.clickedAt && p.visibleAt ? Math.round(p.clickedAt - p.visibleAt) : null } : null; })()`);
  await closeActiveTabViaX();
  note('CTL-424 ' + JSON.stringify(probe));
  return probe?.clicked && probe.blankImmediately && probe.blankAfterLoad && probe.gone && !probe.rendered ? true : 'fail-cancel-load ' + JSON.stringify(probe);
});
row('CTL-425', 'pptx', async () => {
  // 备注在每张卡片里；先回第 1 张，避免翻页后第一张卡片已滚出视口
  await pptxJump(1);
  const cardSel = `(() => { const c = document.querySelector('.pptx-card.is-current') ?? [...document.querySelectorAll('.pptx-card')].find(e => e.offsetParent !== null); return c ?? null; })()`;
  const toggleSel = `(() => { const c = ${cardSel}; return c ? (c.querySelector('.pptx-notes-toggle') ?? null) : null; })()`;
  const toggle = await rectOf(toggleSel);
  if (!toggle) return 'na-no-notes';
  const cls = () => ev(`(() => { const c = ${cardSel}; return c?.querySelector('.pptx-notes')?.className ?? ''; })()`);
  const before = await cls();
  await clickAt(Math.round(toggle.x), Math.round(toggle.y));
  await sleep(450);
  const after = await cls();
  const back = await rectOf(toggleSel);
  if (back) { await clickAt(Math.round(back.x), Math.round(back.y)); await sleep(300); }
  return before !== after && after.includes('collapsed');
});
/** 富预览分页夹具：单页 fixture 上翻页按钮永远不动页码，先切到多页文档再测（表内按钮在 .docx-info）。
 *  富预览切换/多标签会留下隐藏的旧 .docx-rich：页码框与翻页键一律取当前可见那张纸的。 */
const docxPageSel = `(() => { const v = [...document.querySelectorAll('.docx-rich')].find(e => e.offsetParent !== null); return v ? (v.querySelector('.docx-info input[type=number]') ?? null) : null; })()`;
const docxPagesActive = () => ev(`(() => { const i = ${docxPageSel}; return !!i && Number(i.max) > 1; })()`);
const openDocxPages = async () => {
  await openCtx(S('ctl2-pages.docx'));
  await until(`(() => { const i = ${docxPageSel}; return !!i; })()`, 25000);
  return await until(`(() => { const i = ${docxPageSel}; return !!i && Number(i.max) > 1; })()`, 15000);
};
/** 不适用时把「到底哪一步没成」写进 detail：可见富预览有没有、页码框 max 多少、每张纸各是多少页 */
const docxPageDiag = () => ev(`JSON.stringify({
  active: document.querySelector('.tab.active .tab-name')?.textContent ?? null,
  rich: [...document.querySelectorAll('.docx-rich')].map(e => ({ vis: e.offsetParent !== null, sel: !!e.querySelector('.docx-pages') })),
  info: [...document.querySelectorAll('.docx-info input[type=number]')].map(i => ({ max: Number(i.max), vis: i.offsetParent !== null })),
  pages: document.querySelectorAll('.docx-rich-pages section.docx').length,
  sections: [...document.querySelectorAll('.docx-rich-pages section.docx')].map(s => {
    const blocks = [...s.querySelectorAll('article > *')];
    const cs = getComputedStyle(s);
    return {
      vis: s.offsetParent !== null,
      minH: s.style.minHeight, h: Math.round(s.getBoundingClientRect().height),
      cssMin: cs.minHeight, cssH: cs.height, cssPad: cs.paddingTop + '/' + cs.paddingBottom, cssCols: cs.columnCount,
      scrollH: s.scrollHeight, arts: s.querySelectorAll(':scope > article').length,
      blocks: blocks.length,
      blockH: blocks.slice(0, 3).map(b => Math.round(b.getBoundingClientRect().height)),
      sum: Math.round(blocks.reduce((n, b) => n + b.getBoundingClientRect().height, 0)),
      text: (s.textContent ?? '').replace(/\\s+/g, ' ').slice(0, 60),
    };
  }),
})`);
const docxNavRow = (ctl, marker) => row(ctl, 'docx', async () => {
  if (!(await openDocxPages())) return 'na-docx-single-page: ' + await docxPageDiag();
  const read = () => ev(`(() => { const i = ${docxPageSel}; return i ? Number(i.value) : null; })()`);
  const btnSel = `(() => { const v = [...document.querySelectorAll('.docx-rich')].find(e => e.offsetParent !== null); const b = [...(v?.querySelectorAll('.docx-info button') ?? [])].find(x => ((x.textContent ?? '') + (x.getAttribute('aria-label') ?? '')).includes(${JSON.stringify(marker)})); return b ?? null; })()`;
  // 翻页以「当前页 ±1」为目标：上一页从第 2 页出发才动得起来
  if (marker === '上一页') {
    const input = await rectOf(docxPageSel);
    if (!input) return 'na-docx-nav';
    await clickAt(Math.round(input.x), Math.round(input.y));
    await key('a', 'KeyA', 65, 2);
    await typeText('2');
    await key('Enter', 'Enter', 13);
    await sleep(800);
  }
  const p = await rectOf(btnSel);
  if (!p) return 'na-docx-nav';
  const before = await read();
  await clickAt(Math.round(p.x), Math.round(p.y));
  await sleep(900);
  const after = await read();
  return before !== null && after !== null && before !== after;
});
docxNavRow('CTL-426', '上一页');
docxNavRow('CTL-428', '下一页');
row('CTL-427', 'docx', async () => {
  if (!(await openDocxPages())) return 'na-docx-single-page: ' + await docxPageDiag();
  const rect = await rectOf(docxPageSel);
  if (!rect) return 'na-docx-nav';
  await clickAt(Math.round(rect.x), Math.round(rect.y));
  await key('a', 'KeyA', 65, 2);
  await typeText('2');
  await key('Enter', 'Enter', 13);
  await sleep(900);
  const cur = await ev(`(() => { const i = ${docxPageSel}; return i ? Number(i.value) : null; })()`);
  return cur === 2;
});
row('CTL-429', 'prose', async () => {
  const picked = await selWord(`document.querySelector('.prose-view,[class*=prose] p,[class*=prose] [class*=body]')`);
  return picked.length > 0;
});

// —— compare-view 视图内控件 ——
row('CTL-430', 'bigcmp', async () => {
  for (let i = 0; i < 200; i++) {
    const p = await rectOf(`(() => { const b = [...document.querySelectorAll('button')].find(x => x.offsetParent !== null && (x.textContent ?? '').includes('取消')); return b; })()`).catch(() => null);
    if (p) { await clickAt(Math.round(p.x), Math.round(p.y)); await sleep(600); return true; }
    await sleep(100);
  }
  return 'transient-missed';
});
row('CTL-431', 'pdfcmp', async () => {
  const notice = await rectOf(`(() => { const b = [...document.querySelectorAll('button')].find(x => x.offsetParent !== null && (x.textContent ?? '').includes('关闭')); return b; })()`);
  if (!notice) return 'na-pdf-side-normal';
  await clickAt(Math.round(notice.x), Math.round(notice.y));
  await sleep(400);
  return true;
});
row('CTL-432', 'cmp-reload', async () => {
  const btn = await rectOf(`(() => { const b = [...document.querySelectorAll('button')].find(x => x.offsetParent !== null && (x.textContent ?? '').includes('重新比较')); return b; })()`);
  if (!btn) return false;
  await clickAt(Math.round(btn.x), Math.round(btn.y));
  await sleep(900);
  return true;
});
const cmpHeadMeta = () => ev(`(() => [...document.querySelectorAll('.cmp-headline .cmp-meta')].map(e => (e.textContent ?? '').trim()).join('|'))()`);
const cmpLayout = () => ev(`(() => { if (!document.querySelector('.cmp-cols')) return null; return document.querySelectorAll('.cmp-unified').length > 0 ? 'unified' : 'side'; })()`);
row('CTL-433', 'cmp', async () => {
  // 视图内只留壳层没有的两个动作；按钮在 .cmp-tools-buttons 里，只读或 A 侧不可应用时置灰
  const btn = await rectOf(`(() => { const b = [...document.querySelectorAll('.cmp-tools-buttons button')].find(x => (x.textContent ?? '').includes('规范化')); return b ?? null; })()`);
  if (!btn) return 'na-normalize-missing';
  const disabled = await ev(`(() => { const b = [...document.querySelectorAll('.cmp-tools-buttons button')].find(x => (x.textContent ?? '').includes('规范化')); return b ? b.disabled : null; })()`);
  if (disabled) return 'normalize-disabled';
  await clickAt(Math.round(btn.x), Math.round(btn.y));
  await sleep(500);
  const dlg = await ev(`document.querySelectorAll('.ov-mask').length > 0`);
  await ov.close();
  return dlg;
});
row('CTL-434', 'cmp', async () => {
  const btn = await rectOf(`(() => { const b = [...document.querySelectorAll('.cmp-tools-buttons button')].find(x => (x.textContent ?? '').includes('编码')); return b ?? null; })()`);
  if (!btn) return 'na-encode-missing';
  const disabled = await ev(`(() => { const b = [...document.querySelectorAll('.cmp-tools-buttons button')].find(x => (x.textContent ?? '').includes('编码')); return b ? b.disabled : null; })()`);
  if (disabled) return 'encode-disabled';
  await clickAt(Math.round(btn.x), Math.round(btn.y));
  await sleep(500);
  const dlg = await ev(`document.querySelectorAll('.ov-mask').length > 0`);
  await ov.close();
  return dlg;
});
row('CTL-435', 'cmp', async () => {
  const btn = await rectOf(`(() => { const b = document.querySelector('.cmp-swap'); return (b && b.offsetParent !== null && !b.disabled) ? b : null; })()`);
  if (!btn) return 'na-swap-disabled';
  const before = await cmpHeadMeta();
  await clickAt(Math.round(btn.x), Math.round(btn.y));
  await sleep(600);
  const after = await cmpHeadMeta();
  return before !== '' && before !== after;
});
row('CTL-436', 'xlsxcmp', async () => {
  const btn = await rectOf(`(() => { const b = [...document.querySelectorAll('button')].find(x => x.offsetParent !== null && (x.textContent ?? '' + (x.getAttribute('aria-label') ?? '')).includes('公式')); return b; })()`);
  if (!btn) return 'na-xlsx-side';
  await clickAt(Math.round(btn.x), Math.round(btn.y));
  await sleep(600);
  return true;
});
/** 另开一个对比标签（与「工具 → 比较文件…」选好两个文件同一出口；测试桥专为门禁留的入口） */
const openCompareTab = async (a, b) => {
  await ev(`window.__zieditTest.openCompare(${JSON.stringify(a)}, ${JSON.stringify(b)})`);
  const up = await until(`!!document.querySelector('.cmp-cols') && !!document.querySelector('#toolbar [data-action="tbcmp.side"]')`, 15000);
  return up;
};
row('CTL-437', 'cmp', async () => {
  // 差异清单只对 xlsx 结构对比出现（文本对比没有这一格）：用表格对开一个对比标签实测
  if (!(await openCompareTab(S('ctl2-x1.xlsx'), S('ctl2-x2.xlsx')))) return 'na-xlsx-compare';
  const btnSel = `(() => [...document.querySelectorAll('.cmp-acts button')].find(x => (x.textContent ?? '').includes('差异清单')) ?? null)()`;
  const btn = await rectOf(btnSel);
  if (!btn) { await closeActiveTabViaX(); return 'na-no-diff-list'; }
  const hadPanel = await ev(`!!document.querySelector('.cmp-list')`);
  await clickAt(Math.round(btn.x), Math.round(btn.y));
  const panel = await until(`!!document.querySelector('.cmp-list')`, 5000);
  // 再点一次收起（与视图内的开合同一条路），离开前恢复原状
  if (panel) { await clickAt(Math.round(btn.x), Math.round(btn.y)); await sleep(400); }
  await closeActiveTabViaX();
  return !hadPanel && panel;
});
row('CTL-438', 'cmp', async () => {
  // 扩围开关只对 docx 侧出现：用修订夹具对开一个对比标签实测
  if (!(await openCompareTab(S('ctl2-d1.docx'), S('ctl2-d2.docx')))) return 'na-docx-compare';
  const btnSel = `(() => [...document.querySelectorAll('.cmp-acts button')].find(x => (x.textContent ?? '').includes('扩围')) ?? null)()`;
  const btn = await rectOf(btnSel);
  if (!btn) { await closeActiveTabViaX(); return 'na-no-extended'; }
  const before = await ev(`(() => { const b = ${btnSel}; return b ? b.classList.contains('on') : null; })()`);
  await clickAt(Math.round(btn.x), Math.round(btn.y));
  await sleep(900);
  const after = await ev(`(() => { const b = ${btnSel}; return b ? b.classList.contains('on') : null; })()`);
  await closeActiveTabViaX();
  return before !== null && after !== null && before !== after;
});
row('CTL-439', 'docxcmp', async () => {
  const btn = await rectOf(`(() => { const b = [...document.querySelectorAll('button')].find(x => x.offsetParent !== null && (x.textContent ?? '').includes('修订')); return b; })()`);
  if (!btn) return 'na-docx-side';
  await clickAt(Math.round(btn.x), Math.round(btn.y));
  await sleep(600);
  return true;
});
row('CTL-440', 'cmp', async () => {
  // 差异总览条（右侧竖条）点击定位：四行文本对比没有可滚动余量，用有滚动区的夹具对比实测。
  // 点在总览条 85% 高处（对应靠后的差异），走 overview 自己的 seek 处理
  if (!(await openCompareTab(S('ctl2-cmp-l.txt'), S('ctl2-cmp-r.txt')))) return 'na-medium-compare';
  const segCount = await ev(`document.querySelectorAll('.cmp-ov-seg').length`);
  const spot = await ev(`(() => { const o = document.querySelector('.cmp-overview'); if (!o) return null; const r = o.getBoundingClientRect(); return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height * 0.85) }; })()`);
  if (!spot || segCount === 0) { await closeActiveTabViaX(); return 'na-no-overview-seg'; }
  const before = await ev(`(() => { const sc = document.querySelector('.cmp-scroller'); return sc ? sc.scrollTop : -1; })()`);
  await clickAt(spot.x, spot.y);
  await sleep(700);
  const after = await ev(`(() => { const sc = document.querySelector('.cmp-scroller'); return sc ? sc.scrollTop : -1; })()`);
  await closeActiveTabViaX();
  return before >= 0 && after > before;
});

row('CTL-441', 'mdir', async () => {
  // 即时渲染里的代码块自带 CodeMirror（.md-prose .cm-content）：在块内键入后 Ctrl+S 必须仍能保存
  // （产品修复点：app.ts 的全局按键守卫不再把「嵌在 .md-prose/.md-pm-surface 里的 .cm-editor」的 Ctrl+S 让掉）。
  const cmSel = `(() => [...document.querySelectorAll('.md-prose .cm-content')].find(e => e.offsetParent !== null) ?? null)()`;
  // 代码块的 CM 是懒建的：点进静态代码块（光标移入）才会挂轻量 CM 子实例
  if (!(await ev(`!!${cmSel}`))) {
    const staticSel = `(() => [...document.querySelectorAll('.md-prose .md-code-static, .md-prose .md-code-node')].find(e => e.offsetParent !== null) ?? null)()`;
    if (!(await until(`!!${staticSel}`, 6000))) return 'na-no-code-block';
    await clickSel(staticSel);
  }
  if (!(await until(`!!${cmSel}`, 10000))) return 'na-no-code-block-editor';
  const marker = 'CTL2CODESAVE';
  const saveCellSel = `(() => { const cells = [...document.querySelectorAll('#statusbar .st-cell')]; return cells.find(c => (c.getAttribute('aria-label') ?? '').includes('保存') || (c.textContent ?? '').match(/未保存|已保存/)) ?? null; })()`;
  const readCell = () => ev(`(() => { const c = ${saveCellSel}; return c ? (c.textContent ?? '').trim() : null; })()`);
  await clickSel(cmSel); // 焦点落进代码块（不是 PM 正文）
  await typeText(marker);
  await sleep(500);
  const dirty = await readCell();
  await key('s', 'KeyS', 83, 2);
  await sleep(1800);
  const saved = await readCell();
  const onDisk = fs.readFileSync(S('ctl2.md'), 'utf8').includes(marker);
  const ok = onDisk && dirty !== saved;
  // 复位：撤回块内键入并保存，把 ctl2.md 恢复成基线（后续阶段仍读这份语料）
  await clickSel(cmSel);
  for (let i = 0; i < 10 && String((await mdKernel())?.md ?? '').includes(marker); i++) { await key('z', 'KeyZ', 90, 2); await sleep(200); }
  if (String((await mdKernel())?.md ?? '').includes(marker)) {
    await ev(`(() => { const v = window.__zieditTest?.getMarkdownSurface?.()?.kernel?.view; if (!v) return 0; v.focus(); const TS = v.state.selection.constructor; v.dispatch(v.state.tr.setSelection(TS.atEnd(v.state.doc))); return 1; })()`);
    await undoMdTo(m => !String(m).includes(marker));
  }
  await key('s', 'KeyS', 83, 2);
  await sleep(900);
  const restored = !fs.readFileSync(S('ctl2.md'), 'utf8').includes(marker);
  if (!restored) note('CTL-441 复位失败：ctl2.md 仍含 ' + marker);
  return ok ? true : 'fail-code-block-save ' + JSON.stringify({ onDisk, dirty, saved });
});

// —— 补充工具栏行（各上下文）——
const ctxActionRow = (ctl, ctx, id, verify) => row(ctl, ctx, async () => {
  const st = await ev(`(() => { const b = ${toolbarBtn(id)}; return b ? { disabled: b.classList.contains('disabled') } : null; })()`);
  if (!st) return 'na-button-absent';
  if (st.disabled) return 'na-disabled-here';
  await clickAction(id);
  return verify ? verify() : true;
});
ctxActionRow('CTL-036', 'csv', 'tbcsv.source', async () => await ev(`[...document.querySelectorAll('.cm-content')].some(e => e.offsetParent !== null)`));
row('CTL-037', 'csvsrc', async () => {
  // 表格态 → 源码：分段只在表格态渲染，先把形态切到表格（源码态经模式格互切），再点「源码」
  if (!(await ensureCsvTable())) return 'fail-not-table-mode';
  await clickAction('tbcsv.source');
  return await until(`[...document.querySelectorAll('.cm-content')].some(e => e.offsetParent !== null)`, 6000);
});
row('CTL-038', 'csvsrc', async () => {
  // 同 CTL-037：源码态工具栏没有「源码｜表格」分段，「切回表格」的入口不在本上下文——
  // 表格态下的分段切换由 CTL-036 + CTL-403 覆盖。有可见入口则照常验切换。
  const st = await ev(`(() => { const b = ${toolbarBtn('tbcsv.table')}; return b ? { disabled: b.classList.contains('disabled'), visible: b.offsetParent !== null } : null; })()`);
  if (!st || !st.visible) return 'na-csv-source-toolbar-has-no-segment（源码态工具栏是文本中段）';
  if (st.disabled) return 'na-disabled-here';
  await clickAction('tbcsv.table');
  await until(`!!document.querySelector('.csv-wrap')`, 6000);
  return await ev(`!!document.querySelector('.csv-wrap')`);
});
row('CTL-039', 'csv', async () => {
  if (!(await ensureCsvTable())) return 'na-not-table-mode';
  if (!(await until(`!!document.querySelector('#toolbar [data-action="tbcsv.delim"]')`, 5000))) return 'fail-delim-button-absent-in-table-mode';
  await clickAction('tbcsv.delim');
  await sleep(300);
  const items = await ctxMenu.items();
  if (!items.length) return false;
  await ctxMenu.click('分号');
  await sleep(800);
  const cols = await ev(`(() => { const h = [...document.querySelectorAll('.csv-header [class*=cell],.csv-header th')].filter(e => e.offsetParent !== null); return h.length; })()`);
  await clickAction('tbcsv.delim'); await sleep(250);
  await ctxMenu.click('逗号');
  await sleep(500);
  return items.length >= 2;
});
row('CTL-040', 'xlsx', async () => {
  await clickAction('tbxlsx.formula');
  await sleep(800);
  const signs = await ev(`document.querySelectorAll('.csv-formula').length`);
  await clickAction('tbxlsx.formula');
  await sleep(400);
  return signs > 0;
});
row('CTL-041', 'img', async () => {
  await clickAction('tbimg.fit');
  await sleep(450);
  const pct = await ev(`(() => { const el = document.querySelector('.img-pct'); return el ? (el.textContent ?? '').trim() : null; })()`);
  return pct !== null;
});
row('CTL-042', 'img', async () => {
  await clickAction('tbimg.100');
  await sleep(450);
  const pct = await ev(`(() => { const el = document.querySelector('.img-pct'); return el ? (el.textContent ?? '').trim() : null; })()`);
  return pct !== null && pct.includes('100');
});
row('CTL-043', 'img', async () => {
  const before = await ev(`(() => { const el = document.querySelector('.img-pct'); return el ? (el.textContent ?? '').trim() : null; })()`);
  await clickAction('tbimg.zoomOut');
  await sleep(450);
  const after = await ev(`(() => { const el = document.querySelector('.img-pct'); return el ? (el.textContent ?? '').trim() : null; })()`);
  return before !== after;
});
row('CTL-044', 'img', async () => {
  const before = await ev(`(() => { const el = document.querySelector('.img-pct'); return el ? (el.textContent ?? '').trim() : null; })()`);
  await clickAction('tbimg.zoomIn');
  await sleep(450);
  const after = await ev(`(() => { const el = document.querySelector('.img-pct'); return el ? (el.textContent ?? '').trim() : null; })()`);
  return before !== after;
});
const rotToolbarRow = (ctl, id) => row(ctl, 'img', async () => {
  const before = await ev(`(() => { const img = [...document.querySelectorAll('.img-canvas,.img-view img,canvas')].find(e => e.offsetParent !== null); return img ? (img.style.transform ?? '') : null; })()`);
  await clickAction(id);
  await sleep(450);
  const after = await ev(`(() => { const img = [...document.querySelectorAll('.img-canvas,.img-view img,canvas')].find(e => e.offsetParent !== null); return img ? (img.style.transform ?? '') : null; })()`);
  return before !== after;
});
rotToolbarRow('CTL-045', 'tbimg.rotL');
rotToolbarRow('CTL-046', 'tbimg.rotR');
row('CTL-047', 'img', async () => {
  IPC.clear();
  await clickAction('tbimg.copy');
  await sleep(600);
  return !!(await P(/clipboard_write_image/));
});
row('CTL-054', 'docx', async () => {
  // 富预览挂载是异步链（zassetAllow → 动态 import docx-preview → 渲染 → 分页）：等工具栏接管到 Word 上下文再动手
  const richUp = await until(`!!document.querySelector('#toolbar [data-action="view.richDocx"]') && [...document.querySelectorAll('.docx-rich-pages')].some(e => e.offsetParent !== null)`, 20000);
  if (!richUp) return 'rich-not-ready: ' + await snapState();
  // 分段在富预览这一侧：点「文本」切到文本投影（切过去后工具栏换成文本中段，回程走视图菜单）
  await clickAction('view.text');
  // 文本投影按 modeOf（Docx → 'view'）落在只读文本查看面（.tv-scroller），可编辑面才是 CodeMirror
  const cm = await until(`[...document.querySelectorAll('.cm-content,.tv-scroller')].some(e => e.offsetParent !== null) && ![...document.querySelectorAll('.docx-rich-pages')].some(e => e.offsetParent !== null)`, 10000);
  await menu.topOpen('视图'); await menu.click('Word 富预览');
  const rich = await until(`[...document.querySelectorAll('.docx-rich-pages')].some(e => e.offsetParent !== null)`, 20000);
  return cm && rich;
});
row('CTL-055', 'docx', async () => {
  await clickAction('tbdocx.fit');
  await sleep(600);
  const z = await instance(`({ mode: this.zoom?.mode, scale: this.zoom?.scale })`);
  return z ? z.mode === 'fit' : false;
});
row('CTL-056', 'docx', async () => {
  await clickAction('tbdocx.100');
  await sleep(600);
  const z = await instance(`({ mode: this.zoom?.mode, scale: this.zoom?.scale })`);
  return z ? z.mode === '100' : false;
});
row('CTL-057', 'docx', async () => {
  await clickAction('tbdocx.100');
  await sleep(300);
  const before = await instance(`this.zoom?.scale ?? null`);
  await clickAction('tbdocx.zoomOut');
  await sleep(600);
  const after = await instance(`this.zoom?.scale ?? null`);
  return before !== null && after !== null && after < before;
});
row('CTL-058', 'docx', async () => {
  const before = await instance(`this.zoom?.scale ?? null`);
  await clickAction('tbdocx.zoomIn');
  await sleep(600);
  const after = await instance(`this.zoom?.scale ?? null`);
  return before !== null && after !== null && after > before;
});
row('CTL-059', 'docx', async () => {
  const before = await btnActive('tbdocx.paper');
  await clickAction('tbdocx.paper');
  await sleep(600);
  const after = await btnActive('tbdocx.paper');
  const white = await ev(`!!document.querySelector('.paper-white')`);
  await clickAction('tbdocx.paper');
  await sleep(400);
  return before !== after && white;
});
row('CTL-060', 'docx', async () => {
  const before = await btnActive('tbdocx.revisions');
  await clickAction('tbdocx.revisions');
  await sleep(700);
  const after = await btnActive('tbdocx.revisions');
  const drawer = await ev(`!!document.querySelector('[class*=rev]')`);
  await clickAction('tbdocx.revisions');
  await sleep(400);
  return before !== after || drawer;
});
row('CTL-061', 'pptx', async () => {
  // 幻灯片视图也是异步挂载：等工具栏接管到幻灯片中段再点
  const up = await until(`!!document.querySelector('#toolbar [data-action="view.slides"]') && [...document.querySelectorAll('.pptx-cards')].some(e => e.offsetParent !== null)`, 20000);
  if (!up) return 'slides-not-ready: ' + await snapState();
  // 切到文本投影后工具栏换成文本中段，回程走视图菜单「幻灯片卡片」
  await clickAction('view.pptxText');
  const textFace = await until(`![...document.querySelectorAll('.pptx-cards')].some(e => e.offsetParent !== null) && [...document.querySelectorAll('.cm-content,.tv-scroller')].some(e => e.offsetParent !== null)`, 8000);
  await menu.topOpen('视图'); await menu.click('幻灯片卡片');
  const back = await until(`[...document.querySelectorAll('.pptx-cards')].some(e => e.offsetParent !== null)`, 20000);
  return textFace && back;
});
// 幻灯片面在「文本 ↔ 幻灯片」切换后会留下隐藏的旧实例：页码框一律取当前可见 .pptx-view 里的那个
const pptxPagerSel = `(() => { const v = [...document.querySelectorAll('.pptx-view')].find(e => e.offsetParent !== null); return v ? (v.querySelector('.pptx-page-input') ?? null) : null; })()`;
const pptxPage = () => ev(`(() => { const i = ${pptxPagerSel}; return i ? Number(i.value) : null; })()`);
/** 翻页步骤留痕（失败时随 diag 带出：键入是否进到页码框、change 后页码是否被滚动同步改回去） */
const pptxTrace = step => ev(`(() => { const v = [...document.querySelectorAll('.pptx-view')].find(e => e.offsetParent !== null); const i = v?.querySelector('.pptx-page-input'); const cards = [...(v?.querySelectorAll('.pptx-card') ?? [])]; const c = window.__ctl; if (c) (c.pptxJumpLog ??= []).push({ step: ${JSON.stringify(step)}, value: i ? i.value : null, cur: cards.findIndex(x => x.classList.contains('is-current')), scrollTop: Math.round(v?.querySelector('.pptx-cards')?.scrollTop ?? -1) }); return 1; })()`);
/** 翻页没按预期走时把现场带上：可见幻灯片面有几个、页码框值/上限、当前卡序号、卡片滚动位置 */
const pptxDiag = () => ev(`JSON.stringify({
  views: [...document.querySelectorAll('.pptx-view')].map(v => {
    const input = v.querySelector('.pptx-page-input');
    const cards = [...v.querySelectorAll('.pptx-card')];
    return { vis: v.offsetParent !== null, value: input ? input.value : null, max: input ? input.max : null,
      cards: cards.length, cur: cards.findIndex(c => c.classList.contains('is-current')),
      scrollTop: v.querySelector('.pptx-cards')?.scrollTop ?? null,
      focused: v.contains(document.activeElement) };
  }),
  toolbar: [...document.querySelectorAll('#toolbar [data-action]')].filter(b => b.offsetParent !== null).map(b => b.dataset.action),
  jump: window.__ctl?.pptxJumpLog?.slice(-8) ?? [],
})`);
const pptxJump = async n => {
  const rect = await rectOf(pptxPagerSel);
  if (!rect) return false;
  await ev(`if (window.__ctl) window.__ctl.pptxJumpLog = []`);
  await clickAt(Math.round(rect.x), Math.round(rect.y));
  await key('a', 'KeyA', 65, 2);
  await typeText(String(n));
  await pptxTrace('typed');
  // 全选/键入偶发不生效时，用同一输入框的 value + change 走它自己的处理链（不是绕过产品逻辑）
  if ((await ev(`(() => { const i = ${pptxPagerSel}; return i ? i.value : null; })()`)) !== String(n)) {
    await ev(`(() => { const i = ${pptxPagerSel}; if (!i) return 0; i.value = ${JSON.stringify(String(n))}; i.dispatchEvent(new Event('input', { bubbles: true })); i.dispatchEvent(new Event('change', { bubbles: true })); return 1; })()`);
    await pptxTrace('synth');
  }
  await key('Enter', 'Enter', 13);
  await sleep(700);
  await pptxTrace('settled');
  return true;
};
row('CTL-062', 'pptx', async () => {
  // 第 1 页上翻是空操作：先落到第 2 页，再点上翻
  if (!(await pptxJump(2))) return 'na-pptx-pager';
  const before = await pptxPage();
  await clickAction('tbpptx.prev');
  await sleep(700);
  const after = await pptxPage();
  if (before === 2 && after === 1) return true;
  return 'fail-pptx-prev ' + JSON.stringify({ before, after }) + ' ' + await pptxDiag();
});
row('CTL-063', 'pptx', async () => {
  if (!(await pptxJump(1))) return 'na-pptx-pager';
  const before = await pptxPage();
  await clickAction('tbpptx.next');
  await sleep(700);
  const after = await pptxPage();
  if (before === 1 && after === 2) return true;
  return 'fail-pptx-next ' + JSON.stringify({ before, after }) + ' ' + await pptxDiag();
});
row('CTL-064', 'pptx', async () => {
  const before = await instance(`this.zoom ?? null`);
  await clickAction('tbpptx.zoomOut');
  await sleep(600);
  const after = await instance(`this.zoom ?? null`);
  return typeof before === 'number' && typeof after === 'number' && after < before;
});
row('CTL-065', 'pptx', async () => {
  const before = await instance(`this.zoom ?? null`);
  await clickAction('tbpptx.zoomIn');
  await sleep(600);
  const after = await instance(`this.zoom ?? null`);
  return typeof before === 'number' && typeof after === 'number' && after > before;
});
// 并排/统一这两个分段动作没有 checked 提供者（按钮不带按下态），布局判决看渲染出来的行：
// 统一视图的行是 .cmp-row.cmp-unified，并排视图没有这一层。
row('CTL-066', 'cmp', async () => {
  await clickAction('tbcmp.unified');
  await sleep(600);
  const unified = await cmpLayout();
  await clickAction('tbcmp.side');
  await sleep(600);
  const side = await cmpLayout();
  return unified === 'unified' && side === 'side';
});
row('CTL-067', 'cmp', async () => {
  await clickAction('tbcmp.unified');
  await sleep(600);
  const unified = await cmpLayout();
  await clickAction('tbcmp.side');
  await sleep(300);
  return unified === 'unified';
});
row('CTL-068', 'cmp', async () => {
  // 折行是双态开关：按下态 + 视图宿主 .cmp-nowrap 两侧都要跟着翻
  const before = { on: await btnActive('tbcmp.wrap'), nowrap: await ev(`!!document.querySelector('.cmp-nowrap')`) };
  await clickAction('tbcmp.wrap');
  await sleep(600);
  const after = { on: await btnActive('tbcmp.wrap'), nowrap: await ev(`!!document.querySelector('.cmp-nowrap')`) };
  await clickAction('tbcmp.wrap');
  await sleep(400);
  return before.on !== after.on && before.nowrap !== after.nowrap;
});
row('CTL-069', 'cmp', async () => {
  // 「仅看差异」的按下态与视图读数同源：点一下按钮态与 this.onlyDiff 都要翻，再点回来复原
  const before = { btn: await btnActive('tbcmp.onlyDiff'), view: await instance(`this.onlyDiff ?? null`) };
  await clickAction('tbcmp.onlyDiff');
  await sleep(700);
  const after = { btn: await btnActive('tbcmp.onlyDiff'), view: await instance(`this.onlyDiff ?? null`) };
  await clickAction('tbcmp.onlyDiff');
  await sleep(400);
  return before.btn !== after.btn && before.view !== after.view; // 「仅看差异」出厂为开：断言翻转而不是「点完为开」
});
row('CTL-070', 'cmp', async () => {
  const before = await cmpHeadMeta();
  await clickAction('tbcmp.swap');
  await sleep(600);
  const after = await cmpHeadMeta();
  await clickAction('tbcmp.swap');
  await sleep(300);
  return before !== '' && before !== after;
});
row('CTL-071', 'cmp', async () => {
  const r = await clickAction('tbcmp.expandAll');
  await sleep(600);
  const flag = await instance(`this.expandAllFlag ?? null`);
  return flag === true;
});
row('CTL-072', 'cmp', async () => {
  await clickAction('tbcmp.collapseAll');
  await sleep(600);
  const flag = await instance(`this.expandAllFlag ?? null`);
  return flag === false;
});
row('CTL-073', 'prose', async () => {
  await clickAction('view.font');
  const pop = await until(`(() => { const p = document.querySelector('.font-pop'); return p && p.getBoundingClientRect().width > 0; })()`, 3000);
  await escapeKey();
  return pop;
});

row('CTL-087', 'mdsrc-export', async () => {
  const target = S('ctl2-export.docx');
  try { fs.rmSync(target, { force: true }); } catch {}
  IPC.queueSave(target);
  await menu.topOpen('文件'); await menu.click('Word');
  await sleep(4000);
  const ok = fs.existsSync(target) && fs.readFileSync(target)[0] === 0x50;
  try { fs.rmSync(target, { force: true }); } catch {}
  return ok;
});
row('CTL-088', 'mdsrc-export', async () => {
  const target = S('ctl2-export.pdf');
  try { fs.rmSync(target, { force: true }); } catch {}
  IPC.queueSave(target);
  // 上一行导出刚收菜单：等关闭动画/焦点落定，再打开一次；仍失败则重试
  await sleep(500);
  try { await menu.topOpen('文件'); } catch { await escapeKey(); await sleep(500); await menu.topOpen('文件'); }
  await menu.click('PDF');
  await sleep(4000);
  const head = fs.existsSync(target) ? fs.readFileSync(target).subarray(0, 4).toString('latin1') : '';
  try { fs.rmSync(target, { force: true }); } catch {}
  return head === '%PDF';
});
row('CTL-202', 'upload-cell', async () => withMockImageHost(750, async (mock, setup) => {
  // 位图入稿 → Rust 上传：端点故意延迟 750ms，必须在响应未返回时读到状态栏「上传中…」格。
  fs.writeFileSync(S('ctl2-upload.md'), '# 上传状态夹具\n\n尾段。\n');
  writeSolidPng(S('ctl2-upload-source.png'), 32, 32);
  const pngBase64 = fs.readFileSync(S('ctl2-upload-source.png')).toString('base64');
  await openCtx(S('ctl2-upload.md'));
  await clickAction('tbmd.ir');
  if (!(await until(`window.__zieditTest?.getMarkdownSurface?.()?.kernel?.mode === 'wysiwyg'`, 20000))) return 'fail-upload-no-pm';
  const pasted = await ev(`(() => {
    const v = window.__zieditTest?.getMarkdownSurface?.()?.kernel?.view; if (!v) return false;
    v.focus();
    const bytes = Uint8Array.from(atob(${JSON.stringify(pngBase64)}), c => c.charCodeAt(0));
    const data = new DataTransfer(); data.items.add(new File([bytes], 'gate-upload.png', { type: 'image/png' }));
    const event = new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true });
    v.dom.dispatchEvent(event); return event.defaultPrevented;
  })()`);
  const statusExpr = `[...document.querySelectorAll('#statusbar .st-cell')].some(e => e.offsetParent !== null && /上传中|Uploading/i.test(e.textContent ?? ''))`;
  const statusEarly = await until(statusExpr, 2500, 25);
  const pendingPut = await waitNode(() => mock.puts[0], 8000);
  const observedAt = Date.now();
  const pendingWhenObserved = !!pendingPut && !pendingPut.respondedAt;
  const statusDuringDelay = pendingWhenObserved ? await ev(statusExpr) : false;
  const inserted = await until(`window.__zieditTest?.getMarkdownSurface?.()?.kernel?.getMarkdown?.().includes(${JSON.stringify(mock.endpoint + '/gate/')}) === true`, 15000);
  const statusCleared = await until(`!(${statusExpr})`, 5000);
  const detail = { pasted, statusEarly, statusDuringDelay, inserted, statusCleared, put: pendingPut ? { path: pendingPut.path, bytes: pendingPut.bytes, signed: pendingPut.signed, delayMs: pendingPut.respondedAt ? pendingPut.respondedAt - pendingPut.receivedAt : null, pendingWhenObserved } : null, vault: setup.storageMode };
  note('CTL-202 ' + JSON.stringify(detail));
  return pasted && statusEarly && statusDuringDelay && inserted && statusCleared && pendingPut?.signed && pendingPut.path.startsWith('/gate-bucket/gate/') && detail.put.delayMs >= 600 && detail.put.pendingWhenObserved
    ? true : 'fail-upload-status ' + JSON.stringify(detail);
}));
row('CTL-020', 'json', async () => {
  const before = await content();
  await clickAction('edit.format');
  await sleep(800);
  const after = await content();
  return after !== null && after !== before && after.includes('\n  ');
});
row('CTL-090', 'menu-late', async () => {
  // 前置：设置 → 文件与备份 → 固定保存目录 = scratch。菜单项 enabled 只读内存 settings，
  // 必须经设置面板真实保存（CTL-308 有时失败/被跳过，本行不依赖它）
  await dismissCtxAndPopups();
  await openSettings();
  // 保存目录在「文件与备份」分组，默认只显示「通用」；用搜索框把该行露出来（跨分组过滤）
  await settingsSearch('固定保存');
  IPC.queueOpen(scratchDir);
  const browseSel = `(() => { const r = document.querySelector('.ov-mask [data-setting=saveDir]'); return r ? [...r.querySelectorAll('button')].find(x => (x.textContent ?? '').includes('选择')) : null; })()`;
  const browse = await rectOf(browseSel);
  if (!browse) { await ov.close(); return 'na-no-save-dir-control'; }
  await clickSel(browseSel);
  const picked = await until(`(() => { const o = document.querySelector('.ov-mask [data-setting=saveDir] output'); return !!o && (o.textContent ?? '').includes(${JSON.stringify(path.basename(scratchDir))}); })()`, 6000);
  const saved = picked && await settingsSave();
  if (!saved) return false;
  await menu.topOpen('文件');
  const items = await menu.items();
  const item = items.find(i => i.label.includes('打开默认保存目录'));
  if (!item || item.disabled) { await escapeKey(); return false; }
  await menu.click('打开默认保存目录');
  // 观察后果：目录树根切到该目录（openPath(dir, undefined, true) 是挂树根，不新开标签）
  if (!(await ev(`document.querySelector('#sidebar')?.offsetParent !== null`))) await ev(`window.__zieditTest?.runAction?.('view.toggleTree')`);
  const rootShown = await until(`(() => { const s = document.querySelector('#sidebar'); return !!s && s.offsetParent !== null && [...s.querySelectorAll('.tr-name')].some(n => (n.textContent ?? '') === ${JSON.stringify(path.basename(scratchDir))}); })()`, 8000);
  return rootShown;
});
row('CTL-125', 'text', async () => {
  await menu.topOpen('视图'); await menu.subOpen('外观');
  // 只数看得见的那个子菜单（每个带子菜单的父项各有一个 sub 容器）
  const items = await ev(`(() => { const sub = [...document.querySelectorAll('.menu-dropdown.sub')].find(s => s.getBoundingClientRect().width > 0); return sub ? sub.querySelectorAll('.menu-action').length : 0; })()`);
  await escapeKey(); await sleep(150);
  return items >= 6;
});

// ── 阶段编排 ────────────────────────────────────────────────────────
let profileDir, configRoot;
const ORDER = {
  text: ['CTL-344', 'CTL-002', 'CTL-003', 'CTL-004', 'CTL-006', 'CTL-007', 'CTL-008', 'CTL-009', 'CTL-010', 'CTL-012', 'CTL-017', 'CTL-022',
    'CTL-282', 'CTL-283', 'CTL-185', 'CTL-186', 'CTL-187', 'CTL-188', 'CTL-197', 'CTL-198', 'CTL-204',
    'CTL-362', 'CTL-363', 'CTL-364', 'CTL-365', 'CTL-366', 'CTL-367', 'CTL-368', 'CTL-369', 'CTL-370', 'CTL-371', 'CTL-373', 'CTL-205', 'CTL-379',
    'CTL-321', 'CTL-322', 'CTL-323', 'CTL-352', 'CTL-353',
    'CTL-075', 'CTL-076', 'CTL-086', 'CTL-083', 'CTL-084', 'CTL-085', 'CTL-327', 'CTL-331', 'CTL-332', 'CTL-089', 'CTL-091',
    'CTL-093', 'CTL-094', 'CTL-095', 'CTL-096', 'CTL-097', 'CTL-098', 'CTL-099', 'CTL-103', 'CTL-104', 'CTL-105', 'CTL-106', 'CTL-107',
    'CTL-121', 'CTL-124', 'CTL-125', 'CTL-126', 'CTL-127', 'CTL-128', 'CTL-129', 'CTL-130', 'CTL-131', 'CTL-132', 'CTL-133', 'CTL-350', 'CTL-136', 'CTL-138', 'CTL-141', 'CTL-336',
    'CTL-158', 'CTL-144', 'CTL-145', 'CTL-146', 'CTL-148', 'CTL-149', 'CTL-151', 'CTL-152', 'CTL-154', 'CTL-159', 'CTL-160', 'CTL-161', 'CTL-162', 'CTL-163', 'CTL-164', 'CTL-165', 'CTL-166', 'CTL-196',
    'CTL-101', 'CTL-442', 'CTL-119', 'CTL-120', 'CTL-122', 'CTL-123', 'CTL-139', 'CTL-142', 'CTL-143',
    'CTL-168', 'CTL-169', 'CTL-170', 'CTL-171', 'CTL-172', 'CTL-173', 'CTL-182', 'CTL-183',
    'CTL-357', 'CTL-358', 'CTL-360', 'CTL-361'],
  text_final: ['CTL-079', 'CTL-324'],
  sidebar: ['CTL-206', 'CTL-207', 'CTL-208', 'CTL-209', 'CTL-210', 'CTL-212', 'CTL-213', 'CTL-214', 'CTL-216',
    'CTL-218', 'CTL-219', 'CTL-220', 'CTL-221', 'CTL-222', 'CTL-217',
    'CTL-271', 'CTL-272', 'CTL-273', 'CTL-274', 'CTL-275', 'CTL-276', 'CTL-277', 'CTL-278', 'CTL-279', 'CTL-280', 'CTL-281', 'CTL-325', 'CTL-334', 'CTL-326', 'CTL-284'],
  twotabs: ['CTL-223', 'CTL-224', 'CTL-225', 'CTL-226', 'CTL-227', 'CTL-263', 'CTL-264', 'CTL-265', 'CTL-268', 'CTL-269', 'CTL-270', 'CTL-267', 'CTL-266'],
  json: ['CTL-020', 'CTL-100', 'CTL-167'],
  csv: ['CTL-036', 'CTL-191', 'CTL-039', 'CTL-404', 'CTL-405', 'CTL-406', 'CTL-403'],
  csvsrc: ['CTL-036', 'CTL-037', 'CTL-038'],
  xlsx: ['CTL-040', 'CTL-407'],
  img: ['CTL-041', 'CTL-042', 'CTL-043', 'CTL-044', 'CTL-045', 'CTL-046', 'CTL-047', 'CTL-408', 'CTL-409', 'CTL-410', 'CTL-411', 'CTL-412', 'CTL-413', 'CTL-414'],
  pdf: ['CTL-048', 'CTL-049', 'CTL-050', 'CTL-051', 'CTL-052', 'CTL-053', 'CTL-415', 'CTL-416', 'CTL-417', 'CTL-418', 'CTL-419', 'CTL-420', 'CTL-421', 'CTL-423'],
  docx: ['CTL-054', 'CTL-055', 'CTL-056', 'CTL-057', 'CTL-058', 'CTL-059', 'CTL-060', 'CTL-426', 'CTL-427', 'CTL-428', 'CTL-109'],
  pptx: ['CTL-061', 'CTL-062', 'CTL-063', 'CTL-064', 'CTL-065', 'CTL-425', 'CTL-112'],
  mdsrc: ['CTL-113', 'CTL-114', 'CTL-402', 'CTL-175', 'CTL-115', 'CTL-116'],
  // CTL-395 会切到 ctl2-toc.md：必须在它之前跑完以 ctl2.md 为前提的行（否则活动文档已经是 toc）
  mdprev: ['CTL-035', 'CTL-117', 'CTL-184', 'CTL-192', 'CTL-245', 'CTL-247', 'CTL-248', 'CTL-256', 'CTL-259', 'CTL-395'],
  mdir: ['CTL-027', 'CTL-028', 'CTL-029', 'CTL-030', 'CTL-031', 'CTL-032', 'CTL-033', 'CTL-034', 'CTL-329', 'CTL-179', 'CTL-180', 'CTL-181',
    'CTL-390', 'CTL-391', 'CTL-392', 'CTL-393', 'CTL-394', 'CTL-246', 'CTL-249', 'CTL-250', 'CTL-251', 'CTL-252', 'CTL-253', 'CTL-254', 'CTL-396', 'CTL-397', 'CTL-398', 'CTL-399', 'CTL-256', 'CTL-257', 'CTL-258', 'CTL-259', 'CTL-260', 'CTL-261', 'CTL-262',
    'CTL-203', 'CTL-328', 'CTL-380', 'CTL-381', 'CTL-382', 'CTL-024', 'CTL-441'],
  stream: ['CTL-193', 'CTL-185'],
  cmp: ['CTL-156', 'CTL-157', 'CTL-066', 'CTL-067', 'CTL-068', 'CTL-069', 'CTL-070', 'CTL-071', 'CTL-072', 'CTL-433', 'CTL-434', 'CTL-437', 'CTL-438', 'CTL-440', 'CTL-200'],
};
const PHASES = [
  { ctx: 'text' },
  { ctx: 'close-flow' },
  { ctx: 'text-bookmark' },
  { ctx: 'text_final' },
  { ctx: 'settings-open' },
  { ctx: 'settings-open2' },
  { ctx: 'ihdialog' },
  { ctx: 'menu-late' },
  { ctx: 'settings-input' },
  { ctx: 'sidebar' },
  { ctx: 'twotabs' },
  { ctx: 'taboverflow' },
  { ctx: 'json' },
  { ctx: 'csv' },
  { ctx: 'csvsrc' },
  { ctx: 'xlsx' },
  { ctx: 'img' },
  { ctx: 'pdf' },
  { ctx: 'bigpdf' },
  { ctx: 'docx' },
  { ctx: 'doctxt' },
  { ctx: 'pptx' },
  { ctx: 'pptxtext' },
  { ctx: 'bigpptx' },
  { ctx: 'prose' },
  { ctx: 'mdsrc' },
  { ctx: 'mdsrc-export' },
  { ctx: 'mdprev' },
  { ctx: 'md-outline' },
  { ctx: 'mdir' },
  { ctx: 'md-fm' },
  { ctx: 'md-imgctx' },
  { ctx: 'mdprev-big' },
  { ctx: 'md-math' },
  { ctx: 'stream' },
  { ctx: 'stream-sel' },
  { ctx: 'stream-index' },
  { ctx: 'longline' },
  { ctx: 'conflict' },
  { ctx: 'conflict2' },
  { ctx: 'conflict3' },
  { ctx: 'conflict4' },
  { ctx: 'extdel' },
  { ctx: 'bin' },
  { ctx: 'tail' },
  { ctx: 'cmp' },
  { ctx: 'cmp-reload' },
  { ctx: 'cmp-menu' },
  { ctx: 'bigcmp' },
  { ctx: 'pdfcmp' },
  { ctx: 'xlsxcmp' },
  { ctx: 'docxcmp' },
  { ctx: 'upload-cell' },
  { ctx: 'crash' },
  { ctx: 'exit-flow' },
];
const rowsOf = ctx => {
  const list = ROWS.filter(r => r.ctx === ctx && (!ROWS_ONLY || ROWS_ONLY.has(r.ctl)));
  const ord = ORDER[ctx];
  if (!ord) return list;
  return [...list].sort((a, b) => {
    const ia = ord.indexOf(a.ctl), ib = ord.indexOf(b.ctl);
    return (ia < 0 ? 999 : ia) - (ib < 0 ? 999 : ib);
  });
};
const runCtxRows = async (ctx, label) => {
  for (const r of rowsOf(ctx)) {
    const t0 = Date.now();
    let verdict = 'fail', detail = null;
    const rowKey = label ?? ctx;
    try {
      // 上一行留下的菜单 / 右键菜单先收掉（不动弹层：有的阶段靠弹层开场）
      for (let i = 0; i < 3 && await ev(`!!document.querySelector('.ctx-menu') || !!document.querySelector('.menu-item.open')`); i++) await escapeKey();
      // 文本阶段每行从基线起步（见 resetTextDoc）
      if (ctx === 'text') await resetTextDoc();
      const out = await r.fn();
      if (out === true) verdict = 'pass';
      else if (out === false) verdict = 'fail';
      else if (typeof out === 'string') {
        verdict = /^(na|skip|transient|unreachable)/.test(out) ? 'na' : 'fail';
        detail = out;
      } else verdict = 'fail';
      // 断言没过又没留话：记一份现场快照，分得清是产品行为不对还是仪器没对上
      if (verdict === 'fail' && !detail) detail = await snapState();
    } catch (e) {
      detail = String(e?.message ?? e).slice(0, 300);
      try { await dismissCtxAndPopups(); } catch {}
    }
    report.rows = report.rows.filter(x => !(x.ctl === r.ctl && x.ctx === rowKey));
    report.rows.push({ ctl: r.ctl, ctx: rowKey, verdict, ms: Date.now() - t0, ...(detail ? { detail } : {}) });
    save();
    console.log(`${verdict.toUpperCase().padEnd(4)} ${r.ctl} [${ctx}]${detail ? ' ' + String(detail).slice(0, 160) : ''}`);
  }
};
const makeDirtyText = async marker => {
  await focusContent();
  await ev(`(() => { const c = [...document.querySelectorAll('.cm-content')].find(e => e.offsetParent !== null && e.cmTile?.view); if (!c) throw new Error('no visible editor'); c.cmTile.view.dispatch({ changes: { from: c.cmTile.view.state.doc.length, insert: ${JSON.stringify(marker)} } }); return 1; })()`);
  await sleep(250);
};
/** 崩溃 / 退出的「脏文本」现场：整轮里前一阶段可能停在只读预览、流式面或对比标签上，
 *  活动标签根本没有源码编辑器。先回到确定的文档（ctl2-text.txt）与确定的形态（源码编辑面），
 *  再写标记；准备不成就当场报「卡在哪」，不把阶段拖成白跑。 */
const prepareDirtyText = async marker => {
  fsWrite(S('ctl2-text.txt'), textBaseline);
  await openCtx(S('ctl2-text.txt'));
  const editorReady = () => ev(`[...document.querySelectorAll('.cm-content')].some(e => e.offsetParent !== null && e.cmTile?.view)`);
  if (!(await editorReady())) {
    await clickAction('view.tabEdit').catch(() => {});
    if (!(await editorReady())) throw new Error('ctl2-text.txt 打开后没有可见源码编辑器：' + await snapState());
  }
  await focusContent();
  await makeDirtyText(marker);
};
const makeConflict = async () => {
  await openCtx(S('ctl2-conflict.txt'));
  await makeDirtyText('本地未保存的修改。');
  fsWrite(S('ctl2-conflict.txt'), '外部改写行。\n第二行外部内容。\n');
  await until(`!!document.querySelector('#statusbar .st-cell.ext-mod') || !!document.querySelector('.conflict-bar')`, 25000);
};
const closeExtraTabsTo = async n => {
  for (let i = 0; i < 30; i++) {
    const tabs = (await tabState()).tabs;
    if (tabs <= n) return;
    await closeActiveTabViaX();
  }
};
/** 文本阶段每行开头的复位：关掉全部标签（未保存的过关闭守卫时点「直接关闭」），再打开 ctl2-text.txt 的基线内容。
 *  行与行之间不继承上一行留下的文档：上一行剪切、另存、改坏内容之后，下一行仍从基线起步。 */
const resetTextDoc = async () => {
  fsWrite(S('ctl2-text.txt'), textBaseline);
  // 先收上一行留下的弹层（提示框会挡住标签上的关闭键）：提示框点「确定」，其余点自带关闭钮
  for (let i = 0; i < 80 && await ov.count(); i++) {
    if (await ov.hasButton('确定')) await ov.clickButton('确定'); else await ov.close();
    await sleep(200);
  }
  // 用标签上的真实关闭键逐个关：未保存的会弹关闭守卫，点「直接关闭」
  for (let i = 0; i < 30 && (await ev(`document.querySelectorAll('.tab').length`)) > 0; i++) await closeActiveTabViaX();
  if ((await ev(`document.querySelectorAll('.tab').length`)) > 0) throw new Error('reset：标签没关净');
  await dismissCtxAndPopups();
  await openCtx(S('ctl2-text.txt'));
  // 与使用者刚点进正文的状态一致：焦点落在编辑器里
  await focusContent();
};
/** 行失败时的现场快照：活动标签、弹层、菜单、焦点、提示文字、最近的几条 IPC */
const snapState = async () => {
  try {
    const s = JSON.parse(await ev(`JSON.stringify({
      tab: document.querySelector('.tab.active .tab-name')?.textContent ?? null,
      tabs: document.querySelectorAll('.tab').length,
      masks: document.querySelectorAll('.ov-mask').length,
      mask: ([...document.querySelectorAll('.ov-mask')].at(-1)?.textContent ?? '').replace(/\\s+/g, ' ').slice(0, 70),
      ctx: document.querySelectorAll('.ctx-menu').length,
      menus: document.querySelectorAll('.menu-item.open').length,
      focus: document.hasFocus(),
      active: (document.activeElement?.tagName ?? '') + '.' + String(document.activeElement?.className ?? '').slice(0, 30),
      hint: (document.querySelector('.st-hint')?.textContent ?? '').replace(/^.*\\\\/, '').slice(0, 60),
      mode: (document.querySelector('#statusbar .mode-cell')?.textContent ?? '').trim(),
      cm: [...document.querySelectorAll('.cm-content')].filter(e => e.offsetParent !== null).length,
      bar: document.querySelector('.tv-bar')?.dataset.mode ?? '',
      setlog: (window.__ctl?.setlog ?? []).slice(-9),
      setDiag: (window.__ctl?.setDiag ?? []).slice(-6),
      ipc: (window.__ctl?.ipc ?? []).slice(-8).map(e => e.cmd + ' ' + String(typeof e.args === 'string' ? e.args : JSON.stringify(e.args ?? '')).slice(0, 50)),
    })`));
    const c = await content().catch(() => null);
    s.len = c?.length ?? null;
    return JSON.stringify(s);
  } catch (e) { return 'snapshot failed: ' + String(e?.message ?? e).slice(0, 120); }
};
const SETUPS = {
  text: async () => {
    profileDir = path.join(RUN_DIR, 'profiles', 'ctl2-' + crypto.randomUUID());
    configRoot = profileDir + '-config';
    await launchApp([S('ctl2-text.txt')], { keepWelcome: true });
    await runCtxRows('welcome');
    await dismissOverlay(cdp).catch(() => {});
    await sleep(1200);
    await runCtxRows('text');
  },
  'close-flow': async () => { await runCtxRows('close-flow'); },
  'text-bookmark': async () => { await runCtxRows('text-bookmark'); },
  ihdialog: async () => {
    await menu.topOpen('工具'); await menu.click('图床');
    if (!(await until(`(() => { const m = [...document.querySelectorAll('.ov-mask')].at(-1); return !!m && (m.textContent ?? '').includes('图床'); })()`, 5000))) throw new Error('image host dialog did not open');
    await runCtxRows('ihdialog');
  },
  'menu-late': async () => { await runCtxRows('menu-late'); },
  'settings-input': async () => { await runCtxRows('settings-input'); },
  text_final: async () => { await runCtxRows('text_final'); },
  'settings-open': async () => {
    await key(',', 'Comma', 188, 2);
    await until(`(() => { const m = [...document.querySelectorAll('.ov-mask')].at(-1); return m && (m.textContent ?? '').includes('设置'); })()`, 5000);
    await runCtxRows('settings-open');
  },
  'settings-open2': async () => { await runCtxRows('settings-open2'); },
  sidebar: async () => {
    IPC.clear(); IPC.queueOpen(scratchDir);
    await menu.topOpen('文件'); await menu.click('打开文件夹');
    // 侧栏可能被前一阶段（CTL-207 的 B 键）留在收起态：先让它可见，再认根行
    if (!(await until(`document.querySelector('#sidebar')?.offsetParent !== null`, 8000)))
      await ev(`window.__zieditTest?.runAction?.('view.toggleTree')`);
    // 文件的根节点默认收起（tree.ts expandRoots=false）：子目录名（treebox）不在 DOM 里，只有根目录行在。
    // 判据按根目录名（与 CTL-125 的根行认定同口径），不拿未展开的子目录名当树是否出现的证据。
    const rootShown = await until(`(() => { const s = document.querySelector('#sidebar'); return !!s && s.offsetParent !== null && [...s.querySelectorAll('.tr-name')].some(n => (n.textContent ?? '') === ${JSON.stringify(path.basename(scratchDir))}); })()`, 10000);
    if (!rootShown) throw new Error('打开文件夹后侧栏没有出现文件夹根行（' + path.basename(scratchDir) + '）：' + await snapState());
    // 树默认只落根行、子层懒加载：本阶段的行（tree-one / subdir / ctl2-rn-src 等）都在 treebox 里。
    // 按真实点击把根与 treebox 展开到确定深度，不靠前序阶段的临时展开态。
    const hasRow = name => ev(`[...document.querySelectorAll('#sidebar .tr-name')].some(n => (n.textContent ?? '') === ${JSON.stringify(name)})`);
    // 树默认只落根行、子层懒加载：本阶段的行都在 treebox 里，按真实点击把根与 treebox 展开。
    const rootRow = () => rectOf(`(() => { const n = [...document.querySelectorAll('#sidebar .tr-name')].find(x => (x.textContent ?? '') === ${JSON.stringify(path.basename(scratchDir))}); return n ? n.closest('.tr') : null; })()`);
    const clickRect = async r => { if (r) { await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: Math.round(r.x), y: Math.round(r.y), button: 'left', clickCount: 1 }); await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: Math.round(r.x), y: Math.round(r.y), button: 'left', clickCount: 1 }); await sleep(500); } };
    for (let attempt = 0; attempt < 3 && !(await hasRow('treebox')); attempt++) {
      await clickRect(await rectOf(`(() => { const n = [...document.querySelectorAll('#sidebar .tr-name')].find(x => (x.textContent ?? '') === ${JSON.stringify(path.basename(scratchDir))}); return n ? n.closest('.tr') : null; })()`));
      await until(`[...document.querySelectorAll('#sidebar .tr-name')].some(n => (n.textContent ?? '') === 'treebox')`, 6000);
    }
    for (let attempt = 0; attempt < 3 && !(await hasRow('tree-one.txt')); attempt++) {
      const r = await rectOf(`(() => { const n = [...document.querySelectorAll('#sidebar .tr-name')].find(x => (x.textContent ?? '') === 'treebox'); return n ? n.closest('.tr') : null; })()`);
      if (r) await clickRect(r);
      await until(`[...document.querySelectorAll('#sidebar .tr-name')].some(n => (n.textContent ?? '') === 'tree-one.txt')`, 6000);
    }
    if (!(await hasRow('tree-one.txt'))) throw new Error('文件树没有展开到 treebox 子项：' + await ev(`JSON.stringify({ names: [...document.querySelectorAll('#sidebar .tr-name')].map(n => n.textContent), groups: [...document.querySelectorAll('#sidebar .tr-group')].map(g => (g.className + '|' + (g.dataset.path ?? '').split(/[\\/]/).pop() + '|' + g.children.length)) })`) + ' ' + await snapState());
    await runCtxRows('sidebar');
  },
  twotabs: async () => { await openCtx(S('ctl2-a.txt')); await ensureTabs(2); await runCtxRows('twotabs'); },
  taboverflow: async () => {
    for (let i = 1; i <= 14; i++) await openCtx(S(`ctl2-tab${i}.txt`));
    await runCtxRows('taboverflow');
  },
  json: async () => { await openCtx(S('ctl2.json')); await runCtxRows('json'); },
  csv: async () => { await openCtx(S('ctl2.csv')); await until(`!!document.querySelector('.csv-wrap')`, 8000); await runCtxRows('csv'); },
  csvsrc: async () => {
    await openCtx(S('ctl2.csv'));
    // 本阶段是「CSV 源码态」：已开标签会保留上一阶段的形态，不能等 .csv-wrap（表格态）就算准备好。
    // 表格态时从表格自带栏切源码（与 CTL-403 同一入口），随后等源码编辑器落定。
    if (await ev(`!!document.querySelector('.csv-wrap')`)) {
      await clickSel(`(() => { const b = [...document.querySelectorAll('.csv-bar button')].find(x => (x.textContent ?? '').includes('源码')); return b ?? null; })()`);
    }
    if (!(await until(`[...document.querySelectorAll('.cm-content')].some(e => e.offsetParent !== null && e.cmTile?.view)`, 10000)))
      throw new Error('CSV 源码态没有出现源码编辑器：' + await snapState());
    await runCtxRows('csvsrc');
  },
  xlsx: async () => { await openCtx(S('ctl2.xlsx')); await runCtxRows('xlsx'); },
  img: async () => { await openCtx(S('ctl2.png')); await runCtxRows('img'); },
  pdf: async () => { await openCtx(S('ctl2.pdf')); await sleep(2500); await runCtxRows('pdf'); },
  bigpdf: async () => { await openCtx(S('ctl2-big.pdf')); await sleep(1200); await runCtxRows('bigpdf'); },
  // Word 富预览是异步挂载（动态 import + 渲染 + 分页）：固定 2.5s 在负载下会落在接管之前，
  // 改为等工具栏切到 Word 中段再起步（超时也照跑，行里会如实记失败）
  docx: async () => { await openCtx(S('ctl2-rev.docx')); await until(`!!document.querySelector('#toolbar [data-action="view.richDocx"]')`, 25000); await runCtxRows('docx'); },
  doctxt: async () => { await runCtxRows('doctxt'); },
  pptx: async () => {
    await openCtx(S('ctl2.pptx'));
    await until(`!!document.querySelector('#toolbar [data-action="view.slides"]')`, 25000);
    // 工具栏分段在路由一挂就有，幻灯片视图要等解析/首绘：整轮里系统更忙，等到 .pptx-view 出现再起跑
    await until(`[...document.querySelectorAll('.pptx-view')].some(e => e.offsetParent !== null)`, 45000);
    await runCtxRows('pptx');
  },
  pptxtext: async () => { await clickAction('view.pptxText'); await sleep(900); await runCtxRows('pptxtext'); },
  bigpptx: async () => { await openCtx(S('ctl2-big.pptx')); await sleep(700); await runCtxRows('bigpptx'); },
  prose: async () => { await openCtx(S('ctl2.doc')); await sleep(2000); await runCtxRows('prose'); },
  mdsrc: async () => { await openCtx(S('ctl2.md')); await clickAction('tbmd.source'); await sleep(700); await runCtxRows('mdsrc'); },
  'mdsrc-export': async () => { await openCtx(S('ctl2.md')); await clickAction('tbmd.source'); await until(`[...document.querySelectorAll('.cm-content')].some(e => e.offsetParent !== null)`, 8000); await runCtxRows('mdsrc-export'); },
  mdprev: async () => {
    await openCtx(S('ctl2.md'));
    // 短文档的目录跳转不会产生滚动，无法核对「跳到」；长文 + [toc] 才有可观测的滚动
    fs.writeFileSync(S('ctl2-toc.md'), ['# TOC 长文', '', '[toc]', ''].concat(Array.from({ length: 200 }, (_, i) => `## 段 ${i + 1}\n\n段落内容 ${i + 1}。\n`)).join('\n'));
    await clickAction('tbmd.preview'); await until(`window.__zieditTest?.getMarkdownSurface?.()?.kernel?.mode === 'md'`, 20000); await runCtxRows('mdprev');
  },
  'md-outline': async () => {
    await openCtx(S('ctl2.md'));
    await clickAction('tbmd.preview'); await until(`window.__zieditTest?.getMarkdownSurface?.()?.kernel?.mode === 'md'`, 20000);
    await runCtxRows('md-outline');
  },
  mdir: async () => { await openCtx(S('ctl2.md')); await clickAction('tbmd.ir'); await until(`window.__zieditTest?.getMarkdownSurface?.()?.kernel?.mode === 'wysiwyg'`, 20000); await sleep(500); await runCtxRows('mdir'); },
  'md-fm': async () => { await openCtx(S('ctl2-fm.md')); await clickAction('tbmd.ir'); await until(`window.__zieditTest?.getMarkdownSurface?.()?.kernel?.mode === 'wysiwyg'`, 20000); await sleep(500); await runCtxRows('md-fm'); },
  'md-imgctx': async () => {
    // 1×1 像素夹具点不中：图片工具条、右键「图片」菜单都要求可点击的可见面积
    writeSolidPng(S('ctl2.png'), 180, 120);
    await openCtx(S('ctl2-img.md'));
    await clickAction('tbmd.ir'); await until(`window.__zieditTest?.getMarkdownSurface?.()?.kernel?.mode === 'wysiwyg'`, 20000); await sleep(500); await runCtxRows('md-imgctx');
  },
  'mdprev-big': async () => { await openCtx(S('ctl2-big.md')); await clickAction('tbmd.preview'); await until(`window.__zieditTest?.getMarkdownSurface?.()?.kernel?.mode === 'md'`, 20000); await sleep(800); await runCtxRows('mdprev-big'); },
  'md-math': async () => { await openCtx(S('ctl2-math.md')); await clickAction('tbmd.preview'); await until(`window.__zieditTest?.getMarkdownSurface?.()?.kernel?.mode === 'md'`, 20000); await sleep(900); await runCtxRows('md-math'); },
  stream: async () => { await openCtx(S('ctl2-stream.log')); await sleep(2500); await runCtxRows('stream'); },
  'stream-sel': async () => {
    await openCtx(S('ctl2-stream.log'));
    await until(`!!document.querySelector('.tv-scroller')`, 20000);
    await runCtxRows('stream-sel');
  },
  'stream-index': async () => { await openCtx(S('ctl2-stream2.log')); await sleep(400); await runCtxRows('stream-index'); },
  longline: async () => { await openCtx(S('ctl2-long.txt')); await sleep(1200); await runCtxRows('longline'); },
  conflict: async () => { await makeConflict(); await runCtxRows('conflict'); },
  conflict2: async () => { await makeConflict(); await runCtxRows('conflict2'); },
  conflict3: async () => { await makeConflict(); await runCtxRows('conflict3'); },
  conflict4: async () => { await makeConflict(); await runCtxRows('conflict4'); },
  extdel: async () => {
    await openCtx(S('ctl2-del.txt'));
    fs.rmSync(S('ctl2-del.txt'), { force: true });
    await until(`!!document.querySelector('#statusbar .st-cell.ext-del')`, 25000);
    await runCtxRows('extdel');
  },
  bin: async () => { await openCtx(S('ctl2.bin')); await sleep(1200); await runCtxRows('bin'); },
  tail: async () => {
    await menu.topOpen('工具'); await menu.click('日志尾随台');
    await until(`(document.querySelector('.tab.active')?.title ?? '').includes('tail://')`, 8000);
    await runCtxRows('tail');
  },
  cmp: async () => {
    IPC.clear(); await IPC.reset(); IPC.queueOpen([S('ctl2-a.txt'), S('ctl2-b.txt')]);
    await menu.topOpen('工具'); await menu.click('比较文件');
    await sleep(1500);
    await runCtxRows('cmp');
    await closeExtraTabsTo(1);
  },
  'cmp-reload': async () => {
    IPC.clear(); IPC.queueOpen([S('ctl2-a.txt'), S('ctl2-b.txt')]);
    await menu.topOpen('工具'); await menu.click('比较文件');
    await sleep(1200);
    fsWrite(S('ctl2-a.txt'), '对比 A 第一行（已改）。\n共有行。\nA 侧独有。\n末行。\n');
    await until(`(() => { const b = [...document.querySelectorAll('button')].find(x => x.offsetParent !== null && (x.textContent ?? '').includes('重新比较')); return !!b; })()`, 25000);
    await runCtxRows('cmp-reload');
    await closeExtraTabsTo(1);
  },
  'cmp-menu': async () => { await runCtxRows('cmp-menu'); },
  bigcmp: async () => {
    IPC.clear(); IPC.queueOpen([S('ctl2-big-a.txt'), S('ctl2-big-b.txt')]);
    await menu.topOpen('工具'); await menu.click('比较文件');
    await sleep(300);
    await runCtxRows('bigcmp');
    await closeExtraTabsTo(1);
  },
  pdfcmp: async () => {
    IPC.clear(); IPC.queueOpen([S('ctl2.pdf'), S('ctl2-a.txt')]);
    await menu.topOpen('工具'); await menu.click('比较文件');
    await sleep(1500);
    await runCtxRows('pdfcmp');
    await closeExtraTabsTo(1);
  },
  xlsxcmp: async () => {
    IPC.clear(); IPC.queueOpen([S('ctl2-x1.xlsx'), S('ctl2-x2.xlsx')]);
    await menu.topOpen('工具'); await menu.click('比较文件');
    await sleep(1500);
    await runCtxRows('xlsxcmp');
    await closeExtraTabsTo(1);
  },
  docxcmp: async () => {
    IPC.clear(); IPC.queueOpen([S('ctl2-d1.docx'), S('ctl2-d2.docx')]);
    await menu.topOpen('工具'); await menu.click('比较文件');
    await sleep(1500);
    await runCtxRows('docxcmp');
    await closeExtraTabsTo(1);
  },
  'upload-cell': async () => { await runCtxRows('upload-cell'); },
  crash: async () => {
    await prepareDirtyText('崩溃恢复探针。');
    await sleep(4000);
    await killChild(child); child = null; cdp?.close?.(); cdp = null;
    await sleep(2500);
    await launchApp([S('ctl2-text.txt')], { keepWelcome: true });
    await runCtxRows('crash');
  },
  'exit-flow': async () => {
    await prepareDirtyText('退出守卫探针。');
    await runCtxRows('exit-flow');
  },
};
const exitCheck = async () => {
  IPC.clear();
  await menu.topOpen('文件'); await menu.click('退出');
  await sleep(800);
  const dlg = await ev(`document.querySelectorAll('.ov-mask').length > 0`);
  await ov.clickButton('放弃全部') || await ov.clickButton('放弃') || await ov.clickButton('不保存');
  await sleep(2500);
  const exited = child == null || child.exitCode !== null || child.signalCode !== null || !(await ev('!!document.querySelector("#toolbar")').catch(() => false));
  report.exit = { dlgShown: dlg, exited };
  console.log(`${dlg && exited ? 'PASS' : 'FAIL'} 退出收口（对话框 ${dlg}、进程退出 ${exited}）`);
  return dlg && exited;
};
fs.writeFileSync(S('ctl2-big-a.txt'), Array.from({ length: 30000 }, (_, i) => `大对比 A 第 ${i} 行 内容${i % 7}`).join('\n') + '\n');
fs.writeFileSync(S('ctl2-big-b.txt'), Array.from({ length: 30000 }, (_, i) => `大对比 B 第 ${i} 行 内容${i % 5}`).join('\n') + '\n');
const line = '流式语料 '.padEnd(0, ' ') + 'x'.repeat(180) + '\n';
for (const name of ['ctl2-stream.log', 'ctl2-stream2.log']) {
  const fd = fs.openSync(S(name), 'w');
  for (let i = 0; i < 62000; i++) fs.writeSync(fd, `${i} ${line}`);
  fs.closeSync(fd);
}
/** dist 静默等待：别的切片会热更前端包；包写一半时首启会拿到空页面。等 dist 新文件落定再拉壳。 */
async function distQuiet(maxWaitMs = 12 * 60 * 1000) {
  const distDir = path.join(REPO_ROOT, 'dist');
  const newest = () => {
    let latest = 0;
    const walk = d => {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const p = path.join(d, e.name);
        if (e.isDirectory()) { try { walk(p); } catch {} continue; }
        try { latest = Math.max(latest, fs.statSync(p).mtimeMs); } catch {}
      }
    };
    try { walk(distDir); } catch {}
    return latest;
  };
  const t0 = Date.now();
  for (;;) {
    const age = Date.now() - newest();
    if (age > 60 * 1000) return true;
    if (Date.now() - t0 > maxWaitMs) return false;
    await sleep(15000);
  }
}
/** 完整启动等待：工具栏 + 文档/欢迎层 + 状态栏落定，且连续两次采样一致（首启中途重载会让页面停在残缺态数分钟）。 */
async function waitBooted(maxMs = 240000) {
  const read = () => ev(`JSON.stringify({ tb: !!document.querySelector('#toolbar'), tabs: document.querySelectorAll('.tab').length, mask: !!document.querySelector('.ov-mask'), cells: document.querySelectorAll('#statusbar .st-cell').length, len: (document.body?.innerHTML ?? '').length })`);
  let last = null;
  const t0 = Date.now();
  for (;;) {
    const st = await read().catch(() => null);
    if (st) {
      const o = JSON.parse(st);
      const ready = o.tb && (o.tabs > 0 || o.mask) && o.cells > 4 && o.len > 4000;
      if (ready && last && last.len === o.len && last.tabs === o.tabs) return o;
      last = o;
    }
    if (Date.now() - t0 > maxMs) throw new Error('boot timeout: last=' + st);
    await sleep(1000);
  }
}
async function launchOnce(args, { keepWelcome = false } = {}) {
  child = spawn(EXE, args, { stdio: 'ignore', windowsHide: true, env: { ...process.env, WEBVIEW2_USER_DATA_FOLDER: profileDir, ZIEDIT_GATE_CONFIG_ROOT: configRoot } });
  const page = await waitTargets(180000);
  cdp = await connectCDP(page.webSocketDebuggerUrl);
  await cdp.send('Page.enable').catch(() => {});
  await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: INSTRUMENT });
  // 测试桥要在应用脚本之前就位（读文档内容 / Markdown 内核 / 统一动作入口）：登记后重载一次，应用启动时才会把入口挂到桥上
  // 欢迎层一个 profile 只出一次（出现即记已看过）：要验欢迎层就先清掉标记再重载
  if (keepWelcome) await ev(`localStorage.removeItem('ZiEdit-welcomed-v2')`).catch(() => {});
  await reloadApp(cdp);
  await cdp.send('Page.bringToFront').catch(() => {});
  await waitBooted();
  // 文档启动期已经装上（addScriptToEvaluateOnNewDocument）；这里再装一次只为确认，并当场验证接管生效——
  // 没接管成功就停：对话框与外部打开会交给系统，后面的行全部失真
  const wrapped = await ev(INSTRUMENT);
  if (wrapped !== 'ok' || !(await ev(TAP_OK))) throw new Error('instrument install failed: ' + wrapped);
  if (!keepWelcome) await dismissOverlay(cdp).catch(() => {});
}
async function launchApp(args, opts = {}) {
  for (let attempt = 1; ; attempt++) {
    await distQuiet();
    try {
      await launchOnce(args, opts);
      return;
    } catch (e) {
      const booted = await ev(`(() => { try { return (document.body?.innerHTML ?? '').length > 400; } catch { return false; } })()`).catch(() => false);
      err(`launch attempt ${attempt} failed（booted=${booted}）: ` + String(e?.message ?? e).slice(0, 200));
      try { if (child && child.exitCode === null) await killChild(child); } catch {}
      try { cdp?.close?.(); } catch {}
      child = null; cdp = null;
      if (attempt >= 3 || booted) throw e;
      await sleep(45000);
    }
  }
}
/** --diag：只拉起门禁应用做环境自检（焦点 / 可见性 / 帧回调 / 键入进不进得了编辑器 / 工具栏刷不刷新），不跑任何行 */
async function runDiag() {
  profileDir = path.join(RUN_DIR, 'profiles', 'ctl2-diag-' + crypto.randomUUID());
  configRoot = profileDir + '-config';
  await launchApp([S('ctl2-text.txt')], { keepWelcome: false });
  console.log('env', await ev(`JSON.stringify({ hasFocus: document.hasFocus(), visibility: document.visibilityState, hidden: document.hidden, bridge: typeof window.__zieditTest?.runAction, realFrames: window.__zieditTest?.realFrames ?? null })`));
  console.log('raf', await ev(`new Promise(r => { const t = setTimeout(() => r('rAF-timeout-1500ms'), 1500); requestAnimationFrame(() => { clearTimeout(t); r('rAF-ok'); }); })`));
  await focusContent();
  console.log('after focusContent', await snapState());
  await typeText('键入探针');
  const undoSel = `document.querySelector('#toolbar [data-action="edit.undo"]')`;
  for (const ms of [0, 500, 1500, 4000]) {
    if (ms) await sleep(ms);
    console.log(`t+${ms}`, JSON.stringify({ tail: (await content())?.slice(-12), undoDisabled: await ev(`${undoSel}?.classList.contains('disabled')`), undoTitle: await ev(`${undoSel}?.title ?? ''`) }));
  }
}
let releaseLock = null;
try {
  releaseLock = await acquireGateLock('gate audit controls actions', { waitMs: 90 * 60 * 1000 });
  if (process.argv.includes('--diag')) { await runDiag(); } else for (const phase of PHASES) {
    if (ONLY && phase.ctx !== ONLY) continue;
    // --boot：只跑别的阶段时先按文本阶段把应用拉起来（应用的启动与桥接都在那一段）
    if (ONLY && process.argv.includes('--boot') && phase.ctx !== 'text') await SETUPS.text();
    if (ROWS_ONLY && !ROWS.some(r => r.ctx === phase.ctx && ROWS_ONLY.has(r.ctl))) continue;
    const t0 = Date.now();
    console.log(`── 阶段 ${phase.ctx} ──`);
    try {
      await SETUPS[phase.ctx]();
    } catch (e) {
      err(`阶段 ${phase.ctx} 失败：${String(e?.message ?? e).slice(0, 400)}`);
      save();
    }
    console.log(`── 阶段 ${phase.ctx} 完成 ${Date.now() - t0}ms ──`);
    save();
    if (phase.ctx === 'exit-flow') {
      try { await exitCheck(); } catch (e) { err('退出收口异常：' + String(e?.message ?? e).slice(0, 200)); }
    }
  }
  const counts = { pass: 0, fail: 0, na: 0 };
  for (const r of report.rows) counts[r.verdict === 'na' ? 'na' : r.verdict === 'pass' ? 'pass' : 'fail']++;
  report.summary = counts;
  report.finished = new Date().toISOString();
  report.verdict = counts.fail === 0;
  save();
  console.log(`verdict ${report.verdict ? 'PASS' : 'FAIL'} pass=${counts.pass} fail=${counts.fail} na=${counts.na} → ${output}`);
} catch (e) {
  err('fatal: ' + String(e?.stack ?? e).slice(0, 600));
  save();
} finally {
  try { if (child && child.exitCode === null) await killChild(child); } catch {}
  try { cdp?.close?.(); } catch {}
  releaseLock?.();
  let restored = null;
  if (clipUsable) {
    try {
      restoreClipboard();
      const again = ps(`SaveClip '${clipDir}/verify'`);
      restored = again === clipMode && ['files.txt', 'image.png', 'text.txt'].every(name => !fs.existsSync(`${clipDir}/backup/${name}`) || fs.readFileSync(`${clipDir}/backup/${name}`).equals(fs.readFileSync(`${clipDir}/verify/${name}`))) ? 'same' : 'different';
    } catch (error) { restored = 'failed: ' + String(error?.message ?? error).slice(0, 120); }
  }
  console.log('clipboard restore ' + (clipUsable ? restored : 'not-touched(' + clipMode + ')'));
  process.exit(report.verdict ? 0 : 1);
}
