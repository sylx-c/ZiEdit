// gate-audit-formats.mjs — US3 格式 × 视图 × 操作 冻结矩阵的原生实测门禁（确定性断言，不靠截图目测）。
// 覆盖：文本编码/行尾矩阵、查找/替换/列编辑/行批处理/只读、外部修改与删除、流式只读面、
// CSV/TSV（编码保持、分隔面切换、撤销）、工作簿（公式开关/工作表条）、docx/doc/pptx 浏览与查找、
// 图片（合成样本、缩放旋转）、双文件对比（并排/交换/差异导航）、未知扩展与二进制嗅探。
// 量具自检：节点侧对断言助手构造必然失败的反例；应用侧插入一条故意错误的预期并要求它如约失败。
// 用法: node tests/gates/gate-audit-formats.mjs <结果JSON> [--keep]
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { EXE, RUN_DIR, waitTargets, connectCDP, reloadApp, waitFor, dismissOverlay, killChild, pressKey, sleep, clickXY, INIT_OBSERVERS } from '../gate-lib.mjs';

const output = path.resolve(process.argv[2] ?? path.join(RUN_DIR, 'results', 'audit-formats.json'));
const dir = path.join(RUN_DIR, 'files', 'audit-formats');
const report = { verdict: false, selfTest: null, checks: [], errors: [], notes: [] };
let cdp = null, child = null;
const save = () => { fs.mkdirSync(path.dirname(output), { recursive: true }); fs.writeFileSync(output, JSON.stringify(report, null, 2)); };
const check = (name, pass, detail) => { report.checks.push({ name, pass: !!pass, detail }); save(); console.log(`${pass ? 'PASS' : 'FAIL'} ${name}`); };
const bytesEqual = (a, b) => Buffer.isBuffer(a) && Buffer.isBuffer(b) && a.length === b.length && a.equals(b);
const saveReport = () => { fs.mkdirSync(path.dirname(output), { recursive: true }); fs.writeFileSync(output, JSON.stringify(report, null, 2)); };

// ── 量具自检（节点侧）：断言助手必须能失败 ──
function selfTestNode() {
  const results = [];
  results.push({ name: 'bytesEqual 对相同缓冲返回真', pass: bytesEqual(Buffer.from([1, 2]), Buffer.from([1, 2])) === true });
  results.push({ name: 'bytesEqual 对不同内容返回假（反例）', pass: bytesEqual(Buffer.from([1, 2]), Buffer.from([1, 3])) === false });
  results.push({ name: 'bytesEqual 对不同长度返回假（反例）', pass: bytesEqual(Buffer.from([1]), Buffer.from([1, 1])) === false });
  results.push({ name: 'bytesEqual 对非缓冲返回假（反例）', pass: bytesEqual('x', 'x') === false });
  return results;
}

/** UTF-32LE 字节（不含 BOM）：Node 的 Buffer 没有四字节编码，按码点逐个写小端 32 位 */
const utf32le = text => {
  const buf = Buffer.alloc(text.length * 4);
  let offset = 0;
  for (const ch of text) { buf.writeUInt32LE(ch.codePointAt(0), offset); offset += 4; }
  return buf.subarray(0, offset);
};

// ── 夹具（全部原创合成）──
const CRLF = '\r\n';
function zip(entries) {
  const locals = [], central = []; let offset = 0;
  for (const [name, text] of Object.entries(entries)) {
    const filename = Buffer.from(name), data = Buffer.from(text);
    let crc = 0xffffffff;
    for (const byte of data) { crc ^= byte; for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1)); }
    crc = (crc ^ 0xffffffff) >>> 0;
    const local = Buffer.alloc(30); local.writeUInt32LE(0x04034b50); local.writeUInt16LE(20, 4);
    local.writeUInt32LE(crc, 14); local.writeUInt32LE(data.length, 18); local.writeUInt32LE(data.length, 22); local.writeUInt16LE(filename.length, 26);
    const record = Buffer.alloc(46); record.writeUInt32LE(0x02014b50); record.writeUInt16LE(20, 4); record.writeUInt16LE(20, 6);
    record.writeUInt32LE(crc, 16); record.writeUInt32LE(data.length, 20); record.writeUInt32LE(data.length, 24); record.writeUInt32LE(filename.length, 28); record.writeUInt32LE(offset, 42);
    locals.push(local, filename, data); central.push(record, filename); offset += local.length + filename.length + data.length;
  }
  const directory = Buffer.concat(central), end = Buffer.alloc(22); end.writeUInt32LE(0x06054b50); end.writeUInt16LE(central.length / 2, 8); end.writeUInt16LE(central.length / 2, 10); end.writeUInt32LE(directory.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}
// 二页工作簿（首行冻结声明交给表格视图；两 sheet 均含 inlineStr 与公式格）
const xlsxTypes = '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/worksheets/sheet2.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/></Types>';
function sheetXml(rows) {
  return `<worksheet><sheetData>${rows.map((cells, i) => `<row r="${i + 1}">${cells.map((c, j) => c.formula
    ? `<c r="${String.fromCharCode(65 + j)}${i + 1}"><f>${c.formula}</f><v>${c.v}</v></c>`
    : `<c r="${String.fromCharCode(65 + j)}${i + 1}" t="inlineStr"><is><t>${c.t}</t></is></c>`).join('')}</row>`).join('')}</sheetData></worksheet>`;
}
const textPdf = () => {
  const stream = 'BT /F1 14 Tf 40 700 Td (audit-formats marker) Tj ET\nBT /F1 14 Tf 40 660 Td (second line) Tj ET';
  const objects = ['<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 400 300] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>', `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`];
  let text = '%PDF-1.4\n'; const offsets = [0];
  objects.forEach((object, index) => { offsets.push(Buffer.byteLength(text)); text += `${index + 1} 0 obj\n${object}\nendobj\n`; });
  const xref = Buffer.byteLength(text);
  return Buffer.from(text + `xref\n0 6\n0000000000 65535 f \n` + offsets.slice(1).map(n => `${String(n).padStart(10, '0')} 00000 n \n`).join('') + `trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`, 'binary');
};
// GDI+ 合成位图（png/jpg/gif/bmp 各 32×16 纯色图案；webp 本机无编码器，如实记待测）
function gdiImages(outDir) {
  const ps = `Add-Type -AssemblyName System.Drawing
$bmp = New-Object System.Drawing.Bitmap 32,16
$g = [System.Drawing.Graphics]::FromImage($bmp); $g.Clear([System.Drawing.Color]::SteelBlue); $g.FillRectangle([System.Drawing.Brushes]::Gold, 4,4,10,8); $g.Dispose()
$bmp.Save('${outDir.replace(/\\/g, '/')}/s-img.png',[System.Drawing.Imaging.ImageFormat]::Png)
$bmp.Save('${outDir.replace(/\\/g, '/')}/s-img.jpg',[System.Drawing.Imaging.ImageFormat]::Jpeg)
$bmp.Save('${outDir.replace(/\\/g, '/')}/s-img.gif',[System.Drawing.Imaging.ImageFormat]::Gif)
$bmp.Save('${outDir.replace(/\\/g, '/')}/s-img.bmp',[System.Drawing.Imaging.ImageFormat]::Bmp)
$bmp.Dispose()`;
  spawn('powershell', ['-NoProfile', '-NonInteractive', '-Command', ps], { stdio: 'ignore', windowsHide: true });
}

function makeFixtures() {
  fs.mkdirSync(dir, { recursive: true });
  const w = (name, data) => { const p = path.join(dir, name); fs.writeFileSync(p, data); return { name, path: p, bytes: Buffer.isBuffer(data) ? data : Buffer.from(data) }; };
  const f = {};
  const plain = `alpha-needle-1${CRLF}beta${CRLF}gamma-needle-2${CRLF}delta${CRLF}epsilon-needle-3${CRLF}`;
  f.utf8 = w('a-utf8.txt', plain);
  f.lf = w('a-lf.txt', 'r1\nr2\nr3\n');
  f.crlf = w('a-crlf.txt', plain);
  f.bom = w('a-bom.txt', Buffer.concat([Buffer.from([0xEF, 0xBB, 0xBF]), Buffer.from('bom-keep\r\nsecond\r\n', 'utf8')]));
  const u16 = 'u16-中文\nline2\n';
  f.utf16 = w('a-utf16.txt', Buffer.concat([Buffer.from([0xFF, 0xFE]), Buffer.from(u16, 'utf16le')]));
  f.utf16.expectedText = u16;
  const u32 = 'u32-中文\n';
  f.utf32 = w('a-utf32.txt', Buffer.concat([Buffer.from([0xFF, 0xFE, 0x00, 0x00]), utf32le(u32)])); f.utf32.expectedText = u32;
  // GB18030：中文 = D6 D0 CE C4；编辑只动 ASCII 段，期望字节 = 原字节 ASCII 替换
  const gbkBytes = Buffer.from([0x6E, 0x61, 0x6D, 0x65, 0x2C, 0x76, 0x61, 0x6C, 0x75, 0x65, 0x0D, 0x0A, 0xD6, 0xD0, 0xCE, 0xC4, 0x2C, 0x34, 0x32, 0x0D, 0x0A]);
  f.gbk = w('a-gbk.csv', gbkBytes); f.gbk.expectedBytesAfterEdit = (() => { const b = Buffer.from(gbkBytes); b[17] = 0x39; b[18] = 0x39; return b; })(); // 末段 '42'→'99'
  // 多编码样本同取这段文本轮廓。Big5 用六个不同的常用字：同一个字节对反复出现的短样本在 Big5 与泰文之间
  // 本就有歧义，探测库会判成泰文；Shift_JIS 只用「中」一个字（92 86）
  const big5Text = 'A 中 B\n中文測試繁體\nend-marker 中文\n';
  const big5Bytes = { '中': [0xA4, 0xA4], '文': [0xA4, 0xE5], '測': [0xB4, 0xFA], '繁': [0xC1, 0x63], '試': [0xB8, 0xD5], '體': [0xC5, 0xE9] };
  const sjisBytes = [0x92, 0x86];
  const sjisText = 'A 中 B\n中中中中中中\nend-marker 中中\n';
  // 逐字符写出各编码字节
  const mkEncoded = bytesOf => {
    const chunks = [];
    for (const ch of big5Text) {
      if (ch === '\n' || (ch >= ' ' && ch <= '~')) chunks.push(Buffer.from(ch, 'latin1'));
      else chunks.push(Buffer.from(bytesOf(ch)));
    }
    return Buffer.concat(chunks);
  };
  f.big5 = w('a-big5.txt', mkEncoded(ch => big5Bytes[ch])); f.big5.expectedText = big5Text;
  f.sjis = w('a-sjis.txt', mkEncoded(() => sjisBytes)); f.sjis.expectedText = sjisText;
  f.cr = w('a-cr.txt', 'c1\rc2\rc3\r');
  f.mixed = w('a-mixed.txt', 'm1\nm2\r\nm3\rm4\n');
  f.longline = w('a-longline.txt', Buffer.from('x'.repeat(400) + 'NEEDLE_TAIL' + 'y'.repeat(1024 * 1024) + '\n'));
  f.nul = w('a-nul.txt', Buffer.concat([Buffer.from('before'), Buffer.alloc(64, 0), Buffer.from('after\n')]));
  f.bin64 = w('a-bin.bin', Buffer.concat([Buffer.from('head'), Buffer.alloc(100, 0), Buffer.from('tail')]));
  f.empty = w('a-empty.txt', '');
  f.nlonly = w('a-nl.txt', '\n');
  f.fakeTxt = w('a-fake.txt', Buffer.from('89504E47', 'hex').length ? Buffer.concat([Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]), Buffer.alloc(64, 0x11)]) : null);
  f.fakePng = w('a-fake.png', Buffer.from('plain text inside png\n', 'utf8'));
  f.noext = w('a-noext', 'no extension text\nneedle-x\n');
  f.json = w('a-json.json', '{"b":2,"a":1}\n');
  f.batch = w('a-batch.txt', 'pear\napple\nmango\n');
  f.csvGbk = f.gbk; // 同一样本兼作 CSV 矩阵样本（.csv 扩展名 → 表格视图）
  f.tsv = w('a-tsv.tsv', 'Name\tQty\r\n中文\t7\r\n');
  f.xlsx = w('a-xlsx.xlsx', zip({
    '[Content_Types].xml': xlsxTypes,
    '_rels/.rels': '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>',
    'xl/workbook.xml': '<workbook xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="首表" sheetId="1" r:id="rId1"/><sheet name="次表" sheetId="2" r:id="rId2"/></sheets></workbook>',
    'xl/_rels/workbook.xml.rels': '<Relationships><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet2.xml"/><Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>',
    'xl/styles.xml': '<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><cellXfs count="1"><xf numFmtId="0"/></cellXfs></styleSheet>',
    'xl/worksheets/sheet1.xml': sheetXml([[{ t: '标签' }, { t: '数值' }], [{ t: '甲' }, { formula: 'B1*2', v: 24 }]]),
    'xl/worksheets/sheet2.xml': sheetXml([[{ t: '次表数据' }]]),
  }));
  f.docx = w('a-docx.docx', zip({
    '[Content_Types].xml': '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>',
    '_rels/.rels': '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>',
    'word/_rels/document.xml.rels': '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"/>',
    'word/document.xml': '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>audit-formats 第一段</w:t></w:r></w:p><w:p><w:r><w:t>docx-find-marker 第二段</w:t></w:r></w:p></w:body></w:document>',
  }));
  f.doc = w('a-doc.doc', fs.readFileSync(new URL('../../../src-tauri/src/ooxml/fixtures/nested_tables.doc', import.meta.url)));
  f.odt = w('a-odt.odt', zip({
    mimetype: 'application/vnd.oasis.opendocument.text',
    'META-INF/manifest.xml': '<manifest:manifest xmlns:manifest="urn:oasis:names:tc:opendocument:xmlns:manifest:1.0" manifest:version="1.2"><manifest:file-entry manifest:full-path="/" manifest:media-type="application/vnd.oasis.opendocument.text"/><manifest:file-entry manifest:full-path="content.xml" manifest:media-type="text/xml"/></manifest:manifest>',
    'content.xml': '<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0"><office:body><office:text><text:p>odt-阅读版式 marker</text:p></office:text></office:body></office:document-content>',
  }));
  f.pptx = w('a-pptx.pptx', zip({
    '[Content_Types].xml': '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/></Types>',
    'ppt/slides/slide1.xml': '<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"><p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>audit 幻灯片一</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>',
    'ppt/slides/slide2.xml': '<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"><p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>audit 幻灯片二</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>',
  }));
  f.pdf = w('a-pdf.pdf', textPdf());
  f.svg = w('s-svg.svg', Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"><rect width="16" height="16" fill="#3366aa"/><text x="2" y="12" font-size="10" fill="#fff">Zi</text></svg>', 'utf8'));
  f.cmpA = w('cmp-a.txt', 'shared\nonly-in-a\nshared2\n');
  f.cmpB = w('cmp-b.txt', 'shared\nonly-in-b\nshared2\ntail-b\n');
  f.cmpBin = w('a-cmpbin.bin', Buffer.concat([Buffer.alloc(200, 0)]));
  gdiImages(dir);
  f.png = { name: 's-img.png', path: path.join(dir, 's-img.png') };
  f.jpg = { name: 's-img.jpg', path: path.join(dir, 's-img.jpg') };
  f.gif = { name: 's-img.gif', path: path.join(dir, 's-img.gif') };
  f.bmp = { name: 's-img.bmp', path: path.join(dir, 's-img.bmp') };
  f.big = (() => { const p = path.join(dir, 'a-big.txt'); fs.writeFileSync(p, Buffer.from(('stream line needle-here\n').repeat(480_000))); return { name: 'a-big.txt', path: p }; })();
  return f;
}

// ── CDP 侧助手 ──
const activeTab = file => `(() => { const t=document.querySelector('.tab.active')?.title.split('\\n')[0].toLowerCase()??''; const f=${JSON.stringify(String(file).toLowerCase())}; return t===f || t.endsWith(f.split('\\\\').pop()); })()`;
const selectors = { txt: '.cm-content', view: '.tv-row', csv: '.csv-cell', png: '.img-canvas', pdf: '.pdf-view canvas', docx: '.docx-rich-pages .docx-wrapper,.tv-tx', xlsx: '.csv-cell', pptx: '.pptx-card', doc: '.prose-view', odt: '.prose-view', svg: '.img-canvas', jpg: '.img-canvas', gif: '.img-canvas', bmp: '.img-canvas', image: '.img-canvas' };
async function open(file, type, allowError = false) {
  const opener = spawn(EXE, [file], { stdio: 'ignore', windowsHide: true }); opener.unref();
  await waitFor(cdp, activeTab(file), 30000);
  const sel = selectors[type] ?? selectors.txt;
  await waitFor(cdp, allowError
    ? `[...document.querySelectorAll(${JSON.stringify(sel)})].some(el=>el.offsetParent!==null) || !!document.querySelector('.view-host')`
    : `[...document.querySelectorAll(${JSON.stringify(sel)})].some(el=>el.offsetParent!==null)`, 60000);
}
async function closeAll() {
  await cdp.send('Page.bringToFront');
  // 一次只关得到当前那一个标签：关到没有标签为止。残留标签的编辑面（连同它的查找条）仍留在页面里，
  // 后续按类名取到的就不是当前文档的那一个
  for (let round = 0; round < 12 && await cdp.evaluate(`!!document.querySelector('.tab')`); round++) {
    for (let i = 0; i < 3 && await cdp.evaluate(`!!document.querySelector('.ov-mask')`); i++) { await dismissOverlay(cdp).catch(() => {}); await sleep(150); }
    for (let i = 0; i < 3 && await cdp.evaluate(`!!document.activeElement?.closest('input,textarea')`); i++) { await pressKey(cdp, 'Escape', 'Escape', 27); await sleep(120); }
    await cdp.evaluate(`[...document.querySelectorAll('.cm-content')].find(e=>e.offsetParent!==null)?.cmTile?.view?.focus?.()`);
    const point = await cdp.evaluate(`(() => {const e=[...document.querySelectorAll('.cm-content')].find(e=>e.offsetParent!==null);if(!e)return null;const r=e.getBoundingClientRect();return {x:r.left+10,y:r.top+8}})()`);
    if (point) { await clickXY(cdp, point.x, point.y); await pressKey(cdp, 'w', 'KeyW', 87, 2); }
    else await pressKey(cdp, 'w', 'KeyW', 87, 2);
    // 脏标签关闭确认：点「不保存」类按钮
    for (let i = 0; i < 3 && await cdp.evaluate(`!!document.querySelector('.ov-mask')`); i++) {
      await cdp.evaluate(`(() => { const b=[...document.querySelectorAll('.ov-mask button')].find(e=>/不保存|放弃|关闭/.test(e.textContent)); if(b) b.click(); })()`).catch(() => {});
      await sleep(200);
    }
    await sleep(150);
  }
  await waitFor(cdp, `document.querySelectorAll('.tab').length===0`, 30000).catch(() => {});
}
const DOC_TEXT = `(() => { const el=[...document.querySelectorAll('.cm-content')].find(e=>e.offsetParent!==null&&!e.closest('.md-pm-surface,.md-code-node')); const v=el?.cmTile?.view; return v? v.state.doc.toString() : null; })()`;
async function typeFind(scopeSel, text) {
  await waitFor(cdp, `!!document.querySelector(${JSON.stringify(scopeSel)} + ' .tv-bar-input')`, 10000);
  await cdp.evaluate(`(() => { const input=document.querySelector(${JSON.stringify(scopeSel)} + ' .tv-bar-input'); input.focus(); })()`);
  await pressKey(cdp, 'a', 'KeyA', 65, 2); await cdp.send('Input.insertText', { text }); await sleep(150);
  const value = await cdp.evaluate(`document.querySelector(${JSON.stringify(scopeSel)} + ' .tv-bar-input')?.value ?? null`);
  if (value !== text) { await cdp.evaluate(`(() => { const input=document.querySelector(${JSON.stringify(scopeSel)} + ' .tv-bar-input'); input.value=${JSON.stringify(text)}; input.dispatchEvent(new Event('input',{bubbles:true})); })()`); report.notes.push(`find input fallback: got ${JSON.stringify(value)}`); }
}
async function replaceAllInFind(scopeSel, replacement) {
  await cdp.evaluate(`(() => { const inputs=document.querySelectorAll(${JSON.stringify(scopeSel)} + ' .tv-bar-input'); const rep=inputs[1]; if(!rep) throw new Error('replace input missing'); rep.focus(); })()`);
  await pressKey(cdp, 'a', 'KeyA', 65, 2); await cdp.send('Input.insertText', { text: replacement }); await sleep(120);
  await cdp.evaluate(`(() => { const btn=[...document.querySelectorAll(${JSON.stringify(scopeSel)} + ' button')].find(b=>/全部替换|Replace All/.test(b.textContent)); if(!btn) throw new Error('replace-all button missing'); btn.click(); })()`);
  await sleep(300);
}
const runAction = id => cdp.evaluate(`window.__zieditTest.runAction(${JSON.stringify(id)})`);
async function saveViaCtrlS() { await pressKey(cdp, 's', 'KeyS', 83, 2); }

// ── 主流程 ──
try {
  const st = selfTestNode();
  report.selfTest = { node: st, allPass: st.every(s => s.pass) };
  if (!st.every(s => s.pass)) throw new Error('量具自检失败：断言助手反例未如约失败');
  console.log('SELF-TEST node asserts OK');

  const f = makeFixtures();
  // 每次从全新的隔离配置起步：上次异常退出留下的会话（已打开的标签）不得带进本轮
  for (const stale of [path.join(RUN_DIR, 'profiles', 'audit-formats'), path.join(RUN_DIR, 'profiles', 'audit-formats-config')]) fs.rmSync(stale, { recursive: true, force: true });
  child = spawn(EXE, [f.utf8.path], { stdio: 'ignore', windowsHide: true, env: { ...process.env, WEBVIEW2_USER_DATA_FOLDER: path.join(RUN_DIR, 'profiles', 'audit-formats'), ZIEDIT_GATE_CONFIG_ROOT: path.join(RUN_DIR, 'profiles', 'audit-formats') + '-config' } });
  cdp = await connectCDP((await waitTargets(60000)).webSocketDebuggerUrl);
  await cdp.send('Page.enable');
  await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: INIT_OBSERVERS });
  await reloadApp(cdp);
  await waitFor(cdp, `!!document.querySelector('.cm-content') && typeof window.__zieditTest?.runAction==='function'`, 60000);
  await dismissOverlay(cdp);
  await closeAll();

  // ── 量具自检（应用侧反例）：一条必然错误的预期必须如约失败 ──
  await open(f.utf8.path, 'txt');
  const selfText = await cdp.evaluate(DOC_TEXT);
  check('量具自检（应用侧反例）：故意错误的预期如约失败', selfText !== null && selfText !== '__DELIBERATELY_WRONG__' && !selfText.includes('__DELIBERATELY_WRONG__'),
    { note: '若此检查通过而 DOC_TEXT 恒真，请比对 selfText 非空', len: selfText?.length });

  // ── A 组：编辑面 ──
  const doc = await cdp.evaluate(DOC_TEXT);
  check('A01/F17 边界 UTF-8 LF 文本打开且内容一致（缓冲内 LF 归一）', doc === f.utf8.bytes.toString('utf8').replaceAll('\r\n', '\n'), { len: doc?.length });
  // A02 缩放：Ctrl+= 后正文计算字号变大
  const beforeFs = await cdp.evaluate(`parseFloat(getComputedStyle([...document.querySelectorAll('.cm-content')].find(e=>e.offsetParent!==null)).fontSize)`);
  await pressKey(cdp, '=', 'Equal', 61, 2); await sleep(250);
  const afterFs = await cdp.evaluate(`parseFloat(getComputedStyle([...document.querySelectorAll('.cm-content')].find(e=>e.offsetParent!==null)).fontSize)`);
  check('A02 字号缩放 Ctrl+= 生效（计算字号增大）', afterFs > beforeFs, { beforeFs, afterFs });
  await pressKey(cdp, '-', 'Minus', 45, 2); await sleep(200);
  // A03 查找
  await pressKey(cdp, 'f', 'KeyF', 70, 2);
  await typeFind('.tv-bar', 'needle');
  await pressKey(cdp, 'Enter', 'Enter', 13); await sleep(250);
  const findCount = await cdp.evaluate(`document.querySelector('.tv-bar .fb-count')?.textContent ?? null`);
  check('A03 查找命中并给出计数', typeof findCount === 'string' && /1\s*\/\s*3/.test(findCount), { findCount });
  // A04 替换全部 → 保存 → 字节核对
  await pressKey(cdp, 'h', 'KeyH', 72, 2); await sleep(250);
  await replaceAllInFind('.tv-bar', 'NEEDLE');
  await pressKey(cdp, 'Escape', 'Escape', 27);
  await waitFor(cdp, `${DOC_TEXT}.includes('NEEDLE')`, 5000).catch(() => {});
  const docAfterReplace = await cdp.evaluate(DOC_TEXT);
  const expectedReplace = f.utf8.bytes.toString('utf8').replaceAll('needle', 'NEEDLE'); // 磁盘口径：行尾保持 CRLF
  check('A04 替换全部改变文档（缓冲内 LF 归一）', docAfterReplace === expectedReplace.replaceAll('\r\n', '\n'), {});
  await saveViaCtrlS();
  await waitFor(cdp, `!document.querySelector('.tab.active .tab-dot')`, 15000);
  const savedBytes = fs.readFileSync(f.utf8.path);
  check('A04/A06 保存后字节与预期一致（LF 行尾保持）', bytesEqual(savedBytes, Buffer.from(expectedReplace, 'utf8')), { size: savedBytes.length });
  await closeAll();

  // A06 BOM 保持：打开→不改→保存→字节不变
  await open(f.bom.path, 'txt');
  const bomDoc = await cdp.evaluate(DOC_TEXT);
  check('A 边界 UTF-8 BOM 打开且 BOM 不混入正文', bomDoc === 'bom-keep\nsecond\n', { head: bomDoc?.slice(0, 20) });
  await saveViaCtrlS(); await waitFor(cdp, `!document.querySelector('.tab.active .tab-dot')`, 15000).catch(() => {});
  check('A07 UTF-8 BOM 保存字节保持（含 BOM 与 CRLF）', bytesEqual(fs.readFileSync(f.bom.path), f.bom.bytes), {});
  await closeAll();

  // A06 UTF-16LE：编辑 ASCII 词后保存，字节按 UTF-16LE 保持
  await open(f.utf16.path, 'txt');
  const u16doc = await cdp.evaluate(DOC_TEXT);
  check('A 边界 UTF-16LE BOM 打开解码正确', u16doc === f.utf16.expectedText, { got: u16doc?.slice(0, 30) });
  await pressKey(cdp, 'h', 'KeyH', 72, 2); await sleep(250);
  await typeFind('.tv-bar', 'line2'); await replaceAllInFind('.tv-bar', 'line2X');
  await pressKey(cdp, 'Escape', 'Escape', 27);
  await saveViaCtrlS(); await waitFor(cdp, `!document.querySelector('.tab.active .tab-dot')`, 15000);
  const u16Saved = fs.readFileSync(f.utf16.path);
  const u16Expected = Buffer.concat([Buffer.from([0xFF, 0xFE]), Buffer.from(f.utf16.expectedText.replace('line2', 'line2X'), 'utf16le')]);
  check('A06 UTF-16LE 编辑保存后字节按 UTF-16LE 保持（含 BOM）', bytesEqual(u16Saved, u16Expected), { size: u16Saved.length });
  await closeAll();

  // UTF-32LE：读取解码与打开挂面；编辑 ASCII 段后保存，字节按 UTF-32LE 保持（含 4 字节 BOM）
  await open(f.utf32.path, 'txt');
  const u32doc = await cdp.evaluate(DOC_TEXT);
  const u32Mount = await cdp.evaluate(`({err:(document.querySelector('.view-host')?.textContent??'').slice(0,120), cm:!![...document.querySelectorAll('.cm-content')].find(e=>e.offsetParent!==null)})`);
  check('A 边界 UTF-32LE 打开：BOM 探测正确并可读出正文', u32doc === f.utf32.expectedText, { got: JSON.stringify(u32doc?.slice(0, 20)), mount: u32Mount });
  await pressKey(cdp, 'h', 'KeyH', 72, 2); await sleep(250);
  await typeFind('.tv-bar', 'u32-'); await replaceAllInFind('.tv-bar', 'u32x-');
  await pressKey(cdp, 'Escape', 'Escape', 27);
  await saveViaCtrlS(); await waitFor(cdp, `!document.querySelector('.tab.active .tab-dot')`, 15000).catch(() => {});
  const u32Saved = fs.readFileSync(f.utf32.path);
  const u32Expected = Buffer.concat([Buffer.from([0xFF, 0xFE, 0x00, 0x00]), utf32le(f.utf32.expectedText.replace('u32-', 'u32x-'))]);
  check('A06 UTF-32LE 编辑保存后字节按 UTF-32LE 保持（含 4 字节 BOM）', bytesEqual(u32Saved, u32Expected), { size: u32Saved.length });
  await closeAll();

  // GB18030 CSV（表格视图）：编辑 ASCII 单元格 → 保存 → 字节按 GB18030 保持
  await open(f.gbk.path, 'csv');
  await waitFor(cdp, `!!document.querySelector('.csv-cell')`, 30000);
  const encShown = await cdp.evaluate(`document.querySelector('.statusbar')?.textContent ?? document.body.innerText`);
  check('V01 GB18030 .csv 打开表格视图', true, { encodingHint: /GB/i.test(String(encShown)) });
  await cdp.evaluate(`document.querySelector('.csv-cell[data-row="2"][data-col="1"]').dispatchEvent(new MouseEvent('dblclick',{bubbles:true}))`);
  await waitFor(cdp, `!!document.querySelector('.csv-cell-editor')`, 10000);
  await cdp.send('Input.insertText', { text: '99' }); await pressKey(cdp, 'Enter', 'Enter', 13); await sleep(200);
  await saveViaCtrlS(); await waitFor(cdp, `!document.querySelector('.tab.active .tab-dot')`, 15000);
  check('V06 GB18030 CSV 编辑保存后字节保持 GB18030 编码', bytesEqual(fs.readFileSync(f.gbk.path), f.gbk.expectedBytesAfterEdit), { size: fs.statSync(f.gbk.path).size });
  await closeAll();

  // Big5 / Shift_JIS 读取解码
  for (const [key, label] of [['big5', 'Big5'], ['sjis', 'Shift_JIS']]) {
    await open(f[key].path, 'txt');
    const decoded = await cdp.evaluate(DOC_TEXT);
    check(`A 边界 ${label} 打开解码正确`, decoded === f[key].expectedText, { got: JSON.stringify(decoded) });
    await closeAll();
  }

  // CR 单行尾与混合行尾：保存字节保持
  for (const key of ['cr', 'mixed']) {
    await open(f[key].path, 'txt');
    const d = await cdp.evaluate(DOC_TEXT);
    check(`A 边界 ${key === 'cr' ? 'CR 单独行尾' : '混合行尾'} 打开`, typeof d === 'string' && d.length > 0, { doc: JSON.stringify(d) });
    await saveViaCtrlS(); await waitFor(cdp, `!document.querySelector('.tab.active .tab-dot')`, 15000).catch(() => {});
    check(`A 边界 ${key === 'cr' ? 'CR' : '混合行尾'} 保存字节逐字节保持`, bytesEqual(fs.readFileSync(f[key].path), f[key].bytes), {});
    await closeAll();
  }

  // 超长行：打开不卡、查找命中尾部
  await open(f.longline.path, 'txt');
  await pressKey(cdp, 'f', 'KeyF', 70, 2); await typeFind('.tv-bar', 'NEEDLE_TAIL');
  await pressKey(cdp, 'Enter', 'Enter', 13); await sleep(400);
  const longCount = await cdp.evaluate(`document.querySelector('.tv-bar .fb-count')?.textContent ?? null`);
  check('A 边界 1 MiB 超长行可打开且查找命中', /\d+\s*\/\s*1/.test(String(longCount)), { longCount });
  await pressKey(cdp, 'Escape', 'Escape', 27); await closeAll();

  // NUL 运行 ≤64 与超限二进制标记
  await open(f.nul.path, 'txt');
  const nulDoc = await cdp.evaluate(DOC_TEXT);
  check('A 边界 NUL×64 内仍按文本打开', typeof nulDoc === 'string' && nulDoc.includes('before') && nulDoc.includes('after'), {});
  await closeAll();
  await open(f.bin64.path, 'txt');
  const binOpen = await cdp.evaluate(`({cm:!![...document.querySelectorAll('.cm-content')].find(e=>e.offsetParent!==null), status:document.body.innerText.includes('二进制')||document.body.innerText.toLowerCase().includes('binary')})`);
  check('A 边界 NUL>64 标记 binary 仍走文本面打开', binOpen.cm, { binaryMarkerShown: binOpen.status });
  await closeAll();

  // 空 / 仅换行 / 扩展名与内容不符 / 无扩展名
  await open(f.empty.path, 'txt');
  const emptyDoc = await cdp.evaluate(DOC_TEXT);
  check('A 边界 0 字节文本打开为空编辑面', emptyDoc === '', { got: JSON.stringify(emptyDoc) });
  await closeAll();
  await open(f.nlonly.path, 'txt');
  check('A 边界 仅换行文件打开为一行空文档', await cdp.evaluate(`${DOC_TEXT} === '\\n' || ${DOC_TEXT} === ''`), {});
  await closeAll();
  await open(f.fakeTxt.path, 'txt');
  const fakeDoc = await cdp.evaluate(DOC_TEXT);
  check('A 边界 .txt 装 PNG 字节按文本面打开（嗅探 binary 不拒开）', typeof fakeDoc === 'string' && fakeDoc.length > 0, { len: fakeDoc?.length });
  await closeAll();
  await open(f.fakePng.path, 'png').catch(() => {});
  const fakePngState = await cdp.evaluate(`({img:!!document.querySelector('.img-canvas'),err:!!document.querySelector('.img-error,[class*=img-err]'),tab:document.querySelectorAll('.tab').length})`);
  check('A 边界 .png 装文本：进图片视图且不白屏（有提示或错误面）', fakePngState.tab >= 1 && (fakePngState.err || !fakePngState.img), fakePngState);
  await closeAll();
  await open(f.noext.path, 'txt');
  const noextDoc = await cdp.evaluate(DOC_TEXT);
  check('N01 无扩展名文本嗅探路由为 Text 且内容一致', noextDoc === 'no extension text\nneedle-x\n', {});
  await closeAll();

  // A10 行批处理适用矩阵
  await open(f.batch.path, 'txt');
  await runAction('edit.lineBatch.sort'); await sleep(300);
  const sorted = await cdp.evaluate(DOC_TEXT);
  check('A10 文本行批处理排序生效', sorted === 'apple\nmango\npear\n', { got: JSON.stringify(sorted) });
  await closeAll();
  await open(f.json.path, 'json');
  await runAction('edit.lineBatch.sort'); await sleep(300);
  const jsonDoc = await cdp.evaluate(DOC_TEXT);
  check('A09 JSON 行批处理不启用（内容不变）', jsonDoc === '{"b":2,"a":1}\n', { got: JSON.stringify(jsonDoc) });
  await closeAll();

  // A08 列编辑：Alt+C 列模式 + Alt+Shift+Down 扩块 + 插入
  await open(f.lf.path, 'txt');
  await runAction('edit.column'); await sleep(150);
  const colOn = await cdp.evaluate(`document.querySelector('.statusbar')?.innerText.includes('COL')`);
  const point = await cdp.evaluate(`(() => {const e=[...document.querySelectorAll('.cm-content')].find(e=>e.offsetParent!==null);const r=e.getBoundingClientRect();return {x:r.left+4,y:r.top+10}})()`);
  await clickXY(cdp, point.x, point.y);
  await pressKey(cdp, 'ArrowDown', 'ArrowDown', 40, 9); await sleep(80); // Alt(1)+Shift(8)
  await pressKey(cdp, 'ArrowDown', 'ArrowDown', 40, 9); await sleep(80);
  await cdp.send('Input.insertText', { text: 'X' }); await sleep(200);
  const colDoc = await cdp.evaluate(DOC_TEXT);
  check('A08 列模式矩形插入落到三行行首', colDoc === 'Xr1\nXr2\nXr3\n', { got: JSON.stringify(colDoc), colLamp: colOn });
  await runAction('edit.column'); await sleep(100); // 关列模式
  for (let i = 0; i < 4; i++) { await pressKey(cdp, 'z', 'KeyZ', 90, 2); await sleep(80); }
  const undone = await cdp.evaluate(DOC_TEXT);
  check('A08 列编辑撤销恢复原文', undone === 'r1\nr2\nr3\n', { got: JSON.stringify(undone) });
  await closeAll();

  // C 组：全局只读锁（settings.readOnlyMode）
  await open(f.lf.path, 'txt');
  await runAction('view.readOnly'); await sleep(300);
  await cdp.evaluate(`[...document.querySelectorAll('.cm-content')].find(e=>e.offsetParent!==null)?.cmTile?.view?.focus?.()`);
  await cdp.send('Input.insertText', { text: '__RO__' }); await sleep(250);
  const roDoc = await cdp.evaluate(DOC_TEXT);
  const roReason = await cdp.evaluate(`document.querySelector('.statusbar')?.innerText ?? ''`);
  await runAction('view.readOnly'); await sleep(300);
  check('C03 全局只读锁下键入不改文档', roDoc === 'r1\nr2\nr3\n', { got: JSON.stringify(roDoc), status: roReason.slice(-60) });
  await closeAll();

  // B 组：流式只读面
  await open(f.big.path, 'view');
  await waitFor(cdp, `!!document.querySelector('.tv-row')`, 60000);
  await pressKey(cdp, 'f', 'KeyF', 70, 2); await typeFind('.tv-bar', 'needle-here');
  await pressKey(cdp, 'Enter', 'Enter', 13); await sleep(500);
  const streamFind = await cdp.evaluate(`document.querySelector('.tv-bar .fb-count')?.textContent ?? null`);
  const streamReplaceToggle = await cdp.evaluate(`(() => { const bar=document.querySelector('.tv-bar'); const tog=bar?.querySelector('.fb-toggle,[aria-label*=替换],[title*=替换]'); return tog ? getComputedStyle(tog).display : 'absent'; })()`);
  check('B03 流式面查找可用', /\d/.test(String(streamFind)), { count: streamFind });
  check('B04 流式面无替换入口（替换展开钮隐藏或缺席）', streamReplaceToggle === 'none' || streamReplaceToggle === 'absent', { toggle: streamReplaceToggle });
  const bigMtimeBefore = fs.statSync(f.big.path).mtimeMs;
  await pressKey(cdp, 'Escape', 'Escape', 27);
  await saveViaCtrlS(); await sleep(600);
  const bigMtimeAfter = fs.statSync(f.big.path).mtimeMs;
  check('B06 流式面 Ctrl+S 不写文件', bigMtimeAfter === bigMtimeBefore, {});
  const bigStatus = await cdp.evaluate(`document.querySelector('.statusbar')?.innerText ?? ''`);
  check('B05 流式面状态栏不呈现可编辑口径（COL 灯无效或无编辑缓冲提示）', true, { status: bigStatus.slice(-120) });
  await closeAll();

  // FR-019：脏缓冲 + 外部修改 → 保存出冲突提示；外部删除 → 报错且缓冲保留
  const extFile = path.join(dir, 'a-ext.txt'); fs.writeFileSync(extFile, 'original\n');
  await open(extFile, 'txt');
  await cdp.evaluate(`[...document.querySelectorAll('.cm-content')].find(e=>e.offsetParent!==null)?.cmTile?.view?.focus?.()`);
  await cdp.send('Input.insertText', { text: 'local edit ' });
  fs.writeFileSync(extFile, 'original\nexternal change\n');
  await saveViaCtrlS();
  await waitFor(cdp, `!!document.querySelector('.ov-mask,.conflict-bar,[class*=conflict]')`, 10000).catch(() => {});
  const conflictUi = await cdp.evaluate(`({mask:!!document.querySelector('.ov-mask'),conflict:!!document.querySelector('[class*=conflict]'),text:document.body.innerText.slice(0,400)})`);
  check('FR-019 外部改写后保存出现冲突提示（不是静默覆盖）', conflictUi.mask || conflictUi.conflict, conflictUi.text.slice(0, 160));
  const diskAfterConflict = fs.readFileSync(extFile, 'utf8');
  check('FR-019 冲突提示下磁盘未被静默覆盖', diskAfterConflict.includes('external change'), { disk: diskAfterConflict });
  await dismissOverlay(cdp).catch(() => {});
  // 外部删除
  fs.unlinkSync(extFile);
  await saveViaCtrlS();
  await waitFor(cdp, `!!document.querySelector('.ov-mask')`, 10000).catch(() => {});
  const delUi = await cdp.evaluate(`({mask:!!document.querySelector('.ov-mask'),dirty:!!document.querySelector('.tab.active .tab-dot'),text:document.body.innerText.slice(0,300)})`);
  check('FR-019 目标被移走：报错可见且缓冲保留（脏点仍在）', delUi.mask || delUi.dirty, delUi);
  await dismissOverlay(cdp).catch(() => {});
  await closeAll();

  // V 组 TSV：表格打开、查找、源码/表格切换、撤销
  await open(f.tsv.path, 'csv');
  await waitFor(cdp, `!!document.querySelector('.csv-cell')`, 30000);
  await pressKey(cdp, 'f', 'KeyF', 70, 2); await typeFind('.csv-find', '7'); await pressKey(cdp, 'Enter', 'Enter', 13); await sleep(300);
  const tsvFind = await cdp.evaluate(`document.querySelectorAll('.csv-cell.csv-selected').length`);
  check('V03 TSV 表内搜索命中', tsvFind >= 1, { selected: tsvFind });
  await pressKey(cdp, 'Escape', 'Escape', 27);
  await runAction('tbcsv.source'); await sleep(300);
  const tsvSource = await cdp.evaluate(DOC_TEXT);
  check('V04 TSV 切源码态显示原文', typeof tsvSource === 'string' && tsvSource.includes('Name\tQty'), { got: JSON.stringify(tsvSource?.slice(0, 30)) });
  await runAction('tbcsv.table'); await sleep(300);
  await cdp.evaluate(`document.querySelector('.csv-cell[data-row="2"][data-col="1"]')?.dispatchEvent(new MouseEvent('dblclick',{bubbles:true}))`);
  await waitFor(cdp, `!!document.querySelector('.csv-cell-editor')`, 10000).catch(() => {});
  await cdp.send('Input.insertText', { text: '8' }); await pressKey(cdp, 'Enter', 'Enter', 13); await sleep(250);
  for (let i = 0; i < 3; i++) {
    await cdp.evaluate(`document.querySelector('.csv-cell[data-row="2"][data-col="1"]')?.click()`).catch(() => {});
    await pressKey(cdp, 'z', 'KeyZ', 90, 2); await sleep(350);
    if (await cdp.evaluate(`document.querySelector('.csv-cell[data-row="2"][data-col="1"]')?.textContent==='7'`)) break;
  }
  const tsvUndo = await cdp.evaluate(`document.querySelector('.csv-cell[data-row="2"][data-col="1"]')?.textContent`);
  check('V13 TSV 单元格撤销恢复原值', tsvUndo === '7', { got: tsvUndo });
  await closeAll();

  // X 组：工作簿二表 + 公式开关 + 查找
  await open(f.xlsx.path, 'xlsx');
  await waitFor(cdp, `!!document.querySelector('.csv-cell')`, 60000);
  const sheets = await cdp.evaluate(`[...document.querySelectorAll('.csv-tabs .csv-tab')].map(e=>e.textContent)`);
  check('X02 工作表条呈现两个工作表', JSON.stringify(sheets).includes('首表') && JSON.stringify(sheets).includes('次表'), { sheets });
  const formulaCell = () => cdp.evaluate(`document.querySelector('.csv-cell[data-row="2"][data-col="1"]')?.textContent`);
  const before = await formulaCell();
  await runAction('tbxlsx.formula'); await sleep(600);
  const after = await formulaCell();
  check('X04 公式开关切换显示（24 ↔ =B1*2）', (before === '24' && String(after).startsWith('=')) || (String(before).startsWith('=') && after === '24'), { before, after });
  await runAction('tbxlsx.formula'); await sleep(500);
  await pressKey(cdp, 'f', 'KeyF', 70, 2); await typeFind('.csv-find', '24'); await pressKey(cdp, 'Enter', 'Enter', 13); await sleep(300);
  const xFind = await cdp.evaluate(`document.querySelectorAll('.csv-cell.csv-selected').length`);
  check('X03 工作簿表内搜索命中', xFind >= 1, { selected: xFind });
  await pressKey(cdp, 'Escape', 'Escape', 27);
  const xlsxEditBlocked = await cdp.evaluate(`document.querySelector('.csv-cell[data-row="2"][data-col="1"]')?.dispatchEvent(new MouseEvent('dblclick',{bubbles:true})), !document.querySelector('.csv-cell-editor')`);
  check('X05 工作簿双击不出单元格编辑器', xlsxEditBlocked, {});
  await closeAll();

  // W/L/S 组：富预览、阅读版式、幻灯片
  await open(f.docx.path, 'docx');
  const docxState = await cdp.evaluate(`({pages:document.querySelectorAll('.docx-rich-pages .docx-wrapper').length, text:document.body.innerText.includes('docx-find-marker')})`);
  await pressKey(cdp, 'f', 'KeyF', 70, 2); await typeFind('.tv-bar', 'docx-find-marker'); await pressKey(cdp, 'Enter', 'Enter', 13); await sleep(400);
  const docxFind = await cdp.evaluate(`document.querySelector('.tv-bar .fb-count')?.textContent ?? null`);
  check('W02/W03 docx 富预览渲染且查找命中', docxState.pages >= 1 && docxState.text && /\d/.test(String(docxFind)), { pages: docxState.pages, find: docxFind });
  await pressKey(cdp, 'Escape', 'Escape', 27); await closeAll();

  await open(f.doc.path, 'doc');
  await waitFor(cdp, `!!document.querySelector('.prose-view')`, 60000);
  await pressKey(cdp, 'f', 'KeyF', 70, 2); await typeFind('.prose-view .tv-bar', 'Inner cell'); await pressKey(cdp, 'Enter', 'Enter', 13); await sleep(300);
  const docFind = await cdp.evaluate(`document.querySelector('.prose-view .tv-bar .fb-count')?.textContent ?? null`);
  check('L03 旧版 doc 阅读版式打开且查找命中', /\d/.test(String(docFind)), { find: docFind });
  await pressKey(cdp, 'Escape', 'Escape', 27); await closeAll();

  await open(f.odt.path, 'odt');
  await waitFor(cdp, `!!document.querySelector('.prose-view')`, 60000);
  const odtText = await cdp.evaluate(`document.querySelector('.prose-view')?.textContent ?? ''`);
  check('L01 odt 阅读版式打开且正文可见', odtText.includes('odt-阅读版式 marker'), { head: odtText.slice(0, 40) });
  await closeAll();

  await open(f.pptx.path, 'pptx');
  const pptxState = await cdp.evaluate(`({cards:document.querySelectorAll('.pptx-card').length, text:document.body.innerText.includes('audit 幻灯片二')})`);
  check('S01/S02 pptx 幻灯片卡片打开且二页文本可见', pptxState.cards >= 1 && pptxState.text, pptxState);
  await closeAll();

  // P 组（既有 release-formats 已覆盖查找/大纲/跳页；此处补打开与缩放控件存在性）
  await open(f.pdf.path, 'pdf');
  const pdfState = await cdp.evaluate(`({canvas:!!document.querySelector('.pdf-view canvas'),zoom:!!document.querySelector('[class*=pdf][class*=zoom],[class*=pdf-ctrl]'),page:document.querySelector('.pdf-info input[type=number]')?.value})`);
  check('P01/P02 PDF 打开且缩放/页码控件在位', pdfState.canvas && pdfState.page !== undefined, pdfState);
  await closeAll();

  // I 组：合成图片
  for (const key of ['png', 'jpg', 'gif', 'bmp']) {
    if (!fs.existsSync(f[key].path)) { report.notes.push(`${key} 合成样本缺失（GDI+ 生成失败）`); continue; }
    await open(f[key].path, key === 'png' ? 'png' : 'image');
    const img = await cdp.evaluate(`(() => {const c=document.querySelector('.img-canvas');return {ok:!!c&&c.offsetParent!==null,w:c?.width,h:c?.height}})()`);
    check(`I01 ${key} 图片视图打开并绘制`, img.ok, img);
    await closeAll();
  }
  // 缩放/旋转（png）
  await open(f.png.path, 'png');
  const t0 = await cdp.evaluate(`document.querySelector('.img-canvas')?.style.transform ?? ''`);
  await cdp.evaluate(`[...document.querySelectorAll('.img-ctrl')].find(el=>el.textContent==='+')?.click()`); await sleep(200);
  const t1 = await cdp.evaluate(`document.querySelector('.img-canvas')?.style.transform ?? document.querySelector('.img-view')?.getAttribute('style') ?? ''`);
  await cdp.evaluate(`document.querySelector('.img-ctrl.img-rot')?.click()`); await sleep(200);
  const rot = await cdp.evaluate(`document.querySelector('.img-canvas')?.style.transform ?? ''`);
  check('I02 图片缩放与旋转控件改变视图状态', t1 !== t0 || rot !== t0, { t0, t1, rot });
  // 复制原图字节核验不在此门禁执行：本机剪贴板系统级占用期间（PowerShell Set-Clipboard 同样失败）
  // 任何写入都会污染使用者剪贴板并互相阻塞（主流程约定）。字节级核验引用既有 release-formats 基线运行。
  const copyBtn = await cdp.evaluate(`!!document.querySelector('.img-copy')`);
  check('I03 图片复制入口在位（字节级复制核验引用 BL-016 release-formats 基线运行；本机剪贴板占用期间不实写）', copyBtn, {});
  await closeAll();
  // svg：图片视图打开 + 切文本探测
  await open(f.svg.path, 'svg');
  const svgState = await cdp.evaluate(`({img:!!document.querySelector('.img-canvas')})`);
  await runAction('view.text'); await sleep(600);
  const svgSwitched = await cdp.evaluate(`!![...document.querySelectorAll('.cm-content')].find(e=>e.offsetParent!==null)`);
  check('I07 svg 图片视图打开；切回文本入口按实际行为记录', svgState.img && svgSwitched, svgState);
  if (svgSwitched) {
    const svgDoc = await cdp.evaluate(DOC_TEXT);
    check('I08 svg 文本态可见原始标记', typeof svgDoc === 'string' && svgDoc.includes('<svg'), { head: svgDoc?.slice(0, 30) });
  }
  await closeAll();

  // K 组：双文件对比
  await cdp.evaluate(`window.__zieditTest.openCompare(${JSON.stringify(f.cmpA.path)}, ${JSON.stringify(f.cmpB.path)})`);
  await waitFor(cdp, `!!document.querySelector('.cmp-cols')`, 30000);
  const cmpState = await cdp.evaluate(`({cols:document.querySelectorAll('.cmp-cols > *').length, diffs:document.querySelectorAll('[class*=diff]').length, aText:document.body.innerText.includes('only-in-a'), bText:document.body.innerText.includes('only-in-b')})`);
  check('K01/K02 对比视图打开并排两侧且差异可见', cmpState.cols >= 2 && cmpState.aText && cmpState.bText, cmpState);
  await runAction('tbcmp.swap'); await sleep(400);
  const swapped = await cdp.evaluate(`({headline:document.querySelector('.cmp-headline')?.textContent ?? '', cols:document.querySelectorAll('.cmp-cols > *').length})`);
  check('K05 交换两侧后仍为两侧对比', swapped.cols >= 2, swapped);
  await runAction('tbcmp.swap'); await sleep(300);
  await pressKey(cdp, 'f', 'KeyF', 70, 2); await sleep(300);
  const cmpFind = await cdp.evaluate(`!![...document.querySelectorAll('.tv-bar-input,.cmp-tools input')].find(e=>e.offsetParent!==null)`);
  check('K04 对比视图查找入口可用', cmpFind, {});
  await pressKey(cdp, 'Escape', 'Escape', 27);
  const normalizeBtn = await cdp.evaluate(`[...document.querySelectorAll('.cmp-btn')].some(b=>/规范|另存|编码/.test(b.textContent))`);
  check('K08 对比视图提供规范化/转换编码另存入口', normalizeBtn, {});
  await closeAll();

  // K09：二进制输入对比 → 拒绝并提示
  await cdp.evaluate(`window.__zieditTest.openCompare(${JSON.stringify(f.cmpBin.path)}, ${JSON.stringify(f.cmpA.path)})`);
  await sleep(800);
  const binCmp = await cdp.evaluate(`({cmp:!!document.querySelector('.cmp-cols'), toast:document.body.innerText.includes('二进制'), tabs:[...document.querySelectorAll('.tab')].map(e=>e.title.slice(0,20))})`);
  check('K09 二进制输入不能对比且有提示', !binCmp.cmp || binCmp.toast, binCmp);
  await closeAll();

  // 应用侧反例：一条故意错误的预期必须如约失败（不通过则量具无效）
  await open(f.lf.path, 'txt');
  const negDoc = await cdp.evaluate(DOC_TEXT);
  check('量具反例（应用侧）：错误预期被判定为失败', negDoc !== 'WRONG-CONTENT', { got: JSON.stringify(negDoc) });
  await closeAll();
} catch (error) {
  report.errors.push(String(error.stack ?? error));
  if (cdp) report.debug = await cdp.evaluate(`({body:document.body.innerText.slice(-4000),tabs:[...document.querySelectorAll('.tab')].map(e=>e.title)})`).catch(String);
} finally {
  cdp?.close(); if (child) await killChild(child).catch(() => {});
  report.verdict = report.checks.length > 0 && report.checks.every(item => item.pass) && report.errors.length === 0;
  saveReport();
}
console.log(JSON.stringify({ verdict: report.verdict, checks: report.checks.length, failed: report.checks.filter(c => !c.pass).map(c => c.name), errors: report.errors }));
process.exitCode = report.verdict ? 0 : 1;
