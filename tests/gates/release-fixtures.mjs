import fs from 'node:fs';
import path from 'node:path';

// 最小自造语料，避免依赖用户文件、外部下载或新增 ZIP 库。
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
    record.writeUInt32LE(crc, 16); record.writeUInt32LE(data.length, 20); record.writeUInt32LE(data.length, 24); record.writeUInt16LE(filename.length, 28); record.writeUInt32LE(offset, 42);
    locals.push(local, filename, data); central.push(record, filename); offset += local.length + filename.length + data.length;
  }
  const directory = Buffer.concat(central), end = Buffer.alloc(22); end.writeUInt32LE(0x06054b50); end.writeUInt16LE(central.length / 2, 8); end.writeUInt16LE(central.length / 2, 10); end.writeUInt32LE(directory.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}
function pdf() {
  const stream = 'BT /F1 16 Tf 40 100 Td (ZiEdit release fixture) Tj ET';
  const objects = ['<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>', `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`];
  let text = '%PDF-1.4\n'; const offsets = [0];
  objects.forEach((object, index) => { offsets.push(Buffer.byteLength(text)); text += `${index + 1} 0 obj\n${object}\nendobj\n`; });
  const xref = Buffer.byteLength(text);
  return text + `xref\n0 6\n0000000000 65535 f \n` + offsets.slice(1).map(n => `${String(n).padStart(10, '0')} 00000 n \n`).join('') + `trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
}
export function releaseFixtures(dir) {
  fs.mkdirSync(dir, { recursive: true });
  // md 用 CRLF 行尾：Windows 常见形态，发布门据此同时守住「渲染入口按 LF 解析」的展示契约。
  // Office 夹具：xlsx 为完整 OPC 包（calamine 需 _rels/.rels 与 rel Type），
  // 含日期/百分比格式化格与公式格——发布门同时守住「显示值口径」；docx 走富预览默认路由。
  const xlsxTypes = '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/></Types>';
  const rootRels = '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>';
  const types = { txt: 'ZiEdit 中文 text\nline two\n', md: '# ZiEdit\r\n\r\n中文 **Markdown**\r\n\r\n| A | B |\r\n|---|---|\r\n|1|2|\r\n', csv: 'Name,Value\n中文,42\n', pdf: pdf(),
    // 1×1 透明 PNG（手改单字符 base64 会致 IDAT zlib 流损坏——
    // adler32/CRC 均不符，Chromium 宽容解码掩盖了损坏；本常量经 CRC+inflate 程序验证）
    png: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64'),
    // docx 为完整 OPC 包（docx-preview 渲染层比 Rust 提取器严格：需 [Content_Types] + rels）
    docx: zip({
      '[Content_Types].xml': '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>',
      '_rels/.rels': '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>',
      'word/_rels/document.xml.rels': '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"/>',
      'word/document.xml': '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>ZiEdit 中文 Office</w:t></w:r></w:p><w:p><w:r><w:t>第二段 富预览验收</w:t></w:r></w:p></w:body></w:document>' }),
    xlsx: zip({
      '[Content_Types].xml': xlsxTypes, '_rels/.rels': rootRels,
      'xl/workbook.xml': '<workbook xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="首表" sheetId="1" r:id="rId1"/></sheets></workbook>',
      'xl/_rels/workbook.xml.rels': '<Relationships><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>',
      'xl/styles.xml': '<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><numFmts count="1"><numFmt numFmtId="164" formatCode="yyyy-mm-dd"/></numFmts><cellXfs count="3"><xf numFmtId="164" applyNumberFormat="1"/><xf numFmtId="10" applyNumberFormat="1"/><xf numFmtId="0"/></cellXfs></styleSheet>',
      'xl/worksheets/sheet1.xml': '<worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>ZiEdit 中文</t></is></c><c r="B1" s="0"><v>45292</v></c><c r="C1" s="1"><v>0.4512</v></c><c r="D1" s="2"><f>B1*2</f><v>90584</v></c></row></sheetData></worksheet>' }),
    pptx: zip({ '[Content_Types].xml': '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/></Types>',
      'ppt/slides/slide1.xml': '<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"><p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>幻灯片中文</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>' }),
    ods: zip({ mimetype: 'application/vnd.oasis.opendocument.spreadsheet',
      'META-INF/manifest.xml': '<manifest:manifest xmlns:manifest="urn:oasis:names:tc:opendocument:xmlns:manifest:1.0" manifest:version="1.2"><manifest:file-entry manifest:full-path="/" manifest:media-type="application/vnd.oasis.opendocument.spreadsheet"/><manifest:file-entry manifest:full-path="content.xml" manifest:media-type="text/xml"/></manifest:manifest>',
      'content.xml': '<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0"><office:body><office:spreadsheet><table:table table:name="ODS表"><table:table-row><table:table-cell office:value-type="string"><text:p>ODS中文</text:p></table:table-cell><table:table-cell office:value-type="float" office:value="7"/></table:table-row></table:table></office:spreadsheet></office:body></office:document-content>' }),
    doc: fs.readFileSync(new URL('../../src-tauri/src/ooxml/fixtures/nested_tables.doc', import.meta.url)) };
  const files = {};
  for (const [type, content] of Object.entries(types)) { const file = path.join(dir, '中文 空格.' + type); fs.writeFileSync(file, content); files[type] = file; }
  return files;
}

// feature-006 阅读器 / 表格 / Markdown 自造语料。独立入口，不向 releaseFixtures
// 返回值加键，避免既有 formats/resources 门禁把新语料纳入旧遍历契约。
const FEATURE_PIXEL_PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64');

/** 二进制安全 PDF 写出：xref 按字节计数，图像流不可使用 JS 字符串长度。 */
function featurePdfDocument(objects) {
  const chunks = [Buffer.from('%PDF-1.4\n%\xE2\xE3\xCF\xD3\n', 'latin1')];
  const offsets = [0];
  let offset = chunks[0].length;
  objects.forEach((object, index) => {
    const head = Buffer.from(`${index + 1} 0 obj\n`, 'latin1');
    const body = Buffer.isBuffer(object) ? object : Buffer.from(object, 'latin1');
    const tail = Buffer.from('\nendobj\n', 'latin1');
    offsets.push(offset);
    chunks.push(head, body, tail);
    offset += head.length + body.length + tail.length;
  });
  const xref = offset;
  const table = `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`
    + offsets.slice(1).map(value => `${String(value).padStart(10, '0')} 00000 n \n`).join('');
  const trailer = `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  chunks.push(Buffer.from(table + trailer, 'latin1'));
  return Buffer.concat(chunks);
}

function featurePdfStream(dictionary, content) {
  const data = Buffer.isBuffer(content) ? content : Buffer.from(content, 'latin1');
  return Buffer.concat([
    Buffer.from(`<<${dictionary ? ' ' + dictionary : ''} /Length ${data.length} >>\nstream\n`, 'latin1'),
    data,
    Buffer.from('\nendstream', 'latin1'),
  ]);
}

function featurePdfLiteral(text) {
  return text.replace(/[\\()]/g, character => '\\' + character);
}

/** 三页真实文字 PDF；可选命名目标 + 直接目标组成的两层书签。
 *  页面用信纸尺寸（612×792）：搜索起点取「当前页 = 视口中心所在页」，页面过小时一屏能放下三页，
 *  打开即停在第 2 页，首处命中会被跳过——那不是产品缺陷，是夹具不真实。 */
function featureTextPdf(withOutline) {
  const objects = [];
  const add = object => { objects.push(object); return objects.length; };
  const catalog = add('');
  const pages = add('');
  const font = add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');
  const pageIds = [];
  const pageText = [
    ['Chapter One', 'reader-marker alpha on page one', 'Cross-page search starts here.'],
    ['Section One', 'Nested outline target on page two', 'A separate text item follows.'],
    ['Chapter Two', 'reader-marker gamma on page three', 'Appendix destination is named.'],
  ];
  for (const [heading, body, detail] of pageText) {
    const stream = [
      `BT /F1 18 Tf 72 720 Td (${featurePdfLiteral(heading)}) Tj ET`,
      `BT /F1 12 Tf 72 688 Td (${featurePdfLiteral(body)}) Tj ET`,
      `BT /F1 12 Tf 72 656 Td (${featurePdfLiteral(detail)}) Tj ET`,
    ].join('\n');
    const contents = add(featurePdfStream('', stream));
    pageIds.push(add(`<< /Type /Page /Parent ${pages} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${font} 0 R >> >> /Contents ${contents} 0 R >>`));
  }
  objects[pages - 1] = `<< /Type /Pages /Kids [${pageIds.map(id => `${id} 0 R`).join(' ')}] /Count ${pageIds.length} >>`;
  if (!withOutline) {
    objects[catalog - 1] = `<< /Type /Catalog /Pages ${pages} 0 R >>`;
    return featurePdfDocument(objects);
  }

  // 名称树按 key 排序；getOutline() 同时覆盖 string dest 与显式 destination array。
  const names = add(`<< /Names [(appendix) << /D [${pageIds[2]} 0 R /XYZ 0 792 0] >> (chapter-one) << /D [${pageIds[0]} 0 R /XYZ 0 792 0] >>] >>`);
  const outlineRoot = add('');
  const chapterOne = add('');
  const sectionOne = add('');
  const chapterTwo = add('');
  const appendix = add('');
  objects[outlineRoot - 1] = `<< /Type /Outlines /First ${chapterOne} 0 R /Last ${chapterTwo} 0 R /Count 4 >>`;
  objects[chapterOne - 1] = `<< /Title (Chapter One) /Parent ${outlineRoot} 0 R /Next ${chapterTwo} 0 R /First ${sectionOne} 0 R /Last ${sectionOne} 0 R /Count 1 /Dest (chapter-one) >>`;
  objects[sectionOne - 1] = `<< /Title (Section One) /Parent ${chapterOne} 0 R /Dest [${pageIds[1]} 0 R /XYZ 0 792 0] >>`;
  objects[chapterTwo - 1] = `<< /Title (Chapter Two) /Parent ${outlineRoot} 0 R /Prev ${chapterOne} 0 R /First ${appendix} 0 R /Last ${appendix} 0 R /Count 1 /Dest [${pageIds[2]} 0 R /XYZ 0 792 0] >>`;
  objects[appendix - 1] = `<< /Title (Appendix) /Parent ${chapterTwo} 0 R /Dest (appendix) >>`;
  objects[catalog - 1] = `<< /Type /Catalog /Pages ${pages} 0 R /Names << /Dests ${names} 0 R >> /Outlines ${outlineRoot} 0 R /PageMode /UseOutlines >>`;
  return featurePdfDocument(objects);
}

/** 图像唯一内容：自绘 SCAN 灰度位图，无字体、无 BT/Tj，getTextContent 必为空。 */
function featureScannedPdf() {
  const width = 96, height = 64;
  const pixels = Buffer.alloc(width * height, 235);
  for (let x = 0; x < width; x++) {
    pixels[x] = 110;
    pixels[(height - 1) * width + x] = 110;
  }
  for (let y = 0; y < height; y++) {
    pixels[y * width] = 110;
    pixels[y * width + width - 1] = 110;
  }
  const glyphs = {
    S: ['01111', '10000', '10000', '01110', '00001', '00001', '11110'],
    C: ['01111', '10000', '10000', '10000', '10000', '10000', '01111'],
    A: ['01110', '10001', '10001', '11111', '10001', '10001', '10001'],
    N: ['10001', '11001', '11001', '10101', '10011', '10011', '10001'],
  };
  let startX = 10;
  for (const letter of 'SCAN') {
    glyphs[letter].forEach((row, y) => {
      for (let x = 0; x < row.length; x++) if (row[x] === '1') {
        for (let dy = 0; dy < 3; dy++) for (let dx = 0; dx < 3; dx++) {
          pixels[(20 + y * 3 + dy) * width + startX + x * 3 + dx] = 25;
        }
      }
    });
    startX += 18;
  }
  const image = featurePdfStream(`/Type /XObject /Subtype /Image /Width ${width} /Height ${height} /ColorSpace /DeviceGray /BitsPerComponent 8`, pixels);
  const content = featurePdfStream('', 'q\n240 0 0 160 40 30 cm\n/Im0 Do\nQ');
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 320 240] /Resources << /XObject << /Im0 4 0 R >> >> /Contents 5 0 R >>',
    image,
    content,
  ];
  return featurePdfDocument(objects);
}

function featureXmlText(text) {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function featureWordParagraph(text, style) {
  const properties = style ? `<w:pPr><w:pStyle w:val="${style}"/></w:pPr>` : '';
  return `<w:p>${properties}<w:r><w:t xml:space="preserve">${featureXmlText(text)}</w:t></w:r></w:p>`;
}

/** Heading1–3 均带显式 styles.xml，docx-preview 可生成真实标题样式类。 */
function featureHeadingDocx() {
  const paragraphs = [
    featureWordParagraph('第一章 阅读导航', 'Heading1'),
    featureWordParagraph('reader-marker 出现在第一章正文。'),
    featureWordParagraph('1.1 文字层与搜索', 'Heading2'),
    featureWordParagraph('跨 inline 查找：reader-', ''),
    featureWordParagraph('1.1.1 跨页定位', 'Heading3'),
    featureWordParagraph('第二章 表格编辑', 'Heading1'),
    featureWordParagraph('2.1 编码与行尾', 'Heading2'),
    featureWordParagraph('正文含 &、<、> 与中文。'),
  ];
  // 将第四段改成三个 run，供 TreeWalker 跨节点命中验证；其余保持单 run。
  paragraphs[3] = '<w:p><w:r><w:t xml:space="preserve">跨 inline 查找：reader-</w:t></w:r><w:r><w:t>marker</w:t></w:r><w:r><w:t xml:space="preserve"> 跨节点命中。</w:t></w:r></w:p>';
  const headingStyles = [1, 2, 3].map(level => `<w:style w:type="paragraph" w:styleId="Heading${level}"><w:name w:val="heading ${level}"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:qFormat/><w:pPr><w:keepNext/><w:outlineLvl w:val="${level - 1}"/></w:pPr><w:rPr><w:b/><w:sz w:val="${36 - level * 4}"/></w:rPr></w:style>`).join('');
  return zip({
    '[Content_Types].xml': '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/><Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/></Types>',
    '_rels/.rels': '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>',
    'word/_rels/document.xml.rels': '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>',
    'word/document.xml': `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${paragraphs.join('')}<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440"/></w:sectPr></w:body></w:document>`,
    'word/styles.xml': `<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:qFormat/></w:style>${headingStyles}</w:styles>`,
  });
}

// 仅覆盖本夹具出现的 CJK 字符；遇到表外字符立即报错，不静默写成乱码。
const FEATURE_GBK = {
  '姓': 0xd0d5, '名': 0xc3fb, '说': 0xcbb5, '明': 0xc3f7,
  '中': 0xd6d0, '文': 0xcec4, '编': 0xb1e0, '码': 0xc2eb,
  '测': 0xb2e2, '试': 0xcad4, '验': 0xd1e9, '证': 0xd6a4, '。': 0xa1a3,
};
function featureGbk(text) {
  const bytes = [];
  for (const character of text) {
    const code = character.codePointAt(0);
    if (code <= 0x7f) bytes.push(code);
    else if (FEATURE_GBK[character] !== undefined) bytes.push(FEATURE_GBK[character] >> 8, FEATURE_GBK[character] & 0xff);
    else throw new Error(`GBK fixture character is not mapped: ${character}`);
  }
  return Buffer.from(bytes);
}

function featureUtf16(text, littleEndian) {
  const output = Buffer.alloc(2 + text.length * 2);
  output[0] = littleEndian ? 0xff : 0xfe;
  output[1] = littleEndian ? 0xfe : 0xff;
  for (let index = 0; index < text.length; index++) {
    output.writeUInt16LE(text.charCodeAt(index), index * 2 + 2);
    if (!littleEndian) {
      const offset = index * 2 + 2;
      const low = output[offset];
      output[offset] = output[offset + 1];
      output[offset + 1] = low;
    }
  }
  return output;
}

/** LF 权威混合语料；落盘 CRLF 版本由入口仅做外层行尾转换。 */
export function markdownMixedCorpus() {
  return [
    '---',
    'title: "ZiEdit 混合语料"',
    'tags: [fixture, CJK, raw]',
    '---',
    '',
    '# 一级标题 Heading',
    '',
    'Setext 二级标题',
    '----------------',
    '',
    '### 三级标题',
    '',
    '1. 有序列表 **粗体**',
    '   1. 嵌套有序项，含 `inline code`',
    '   2. 第二项第一段',
    '',
    '      第二项续段，CJK 中文。',
    '- 无序项',
    '  - 嵌套无序项',
    '    - [x] 已完成任务',
    '    - [ ] 待办任务',
    '',
    '> 外层引用',
    '> > 嵌套引用与 ~~删除线~~',
    '',
    '> [!NOTE]',
    '> Callout 含 $a_1 + a_2$ 行内数学。',
    '',
    '| 名称 | 数学 | 说明 |',
    '| :--- | ---: | :---: |',
    '| `a\\|b` | $x^2$ | **粗体格** |',
    '| 中文 | \\(\\frac{1}{2}\\) | 第一行<br>第二行 |',
    '',
    '```js',
    'const text = "中文 <raw> & \\n";',
    'console.log(text);',
    '```',
    '',
    '```mermaid',
    'graph LR',
    '  甲 --> 乙',
    '```',
    '',
    '行内公式 $E = mc^2$，以及 \\(a + b\\)。',
    '',
    '$$',
    '\\int_0^1 x^2\\,dx = \\frac{1}{3}',
    '$$',
    '',
    '\\[',
    'f(x) = x^2',
    '\\]',
    '',
    '\\begin{aligned}',
    'a &= b + c \\\\',
    '  &= d',
    '\\end{aligned}',
    '',
    '<details>',
    '<summary>安全 HTML 展开</summary>',
    '<p align="left"><u>下划线</u> 与 <kbd>Ctrl</kbd>。</p>',
    '</details>',
    '',
    '<unknown-block data-note="raw 原文必须保留">',
    '<span style="color: #336699">raw CJK 中文</span>',
    '</unknown-block>',
    '',
    '<!-- raw comment: keep & preserve verbatim -->',
    '',
    '转义：\\*不是强调\\*、\\# 不是标题、\\\\server\\share；实体 &amp; 与 &#x4E2D;。',
    '',
    'CJK：中文、にほんご、한국어、𠮷与 🧪；高亮 ==mark==、上标 x^2^、下标 H~2~O。',
    '',
    '参考链接 [ZiEdit][fixture]，脚注[^1]，本地图片：',
    '',
    '![自造像素](./feature-006-pixel.png)',
    '',
    '[fixture]: https://example.com/fixture',
    '[^1]: 脚注 raw & 中文。',
    '',
  ].join('\n');
}

/** 生成 feature-006 专用文件；所有字节均由本模块构造，无网络或用户文件输入。 */
export function feature006Fixtures(dir) {
  fs.mkdirSync(dir, { recursive: true });
  const write = (name, content) => {
    const file = path.join(dir, name);
    fs.writeFileSync(file, content);
    return file;
  };
  const markdown = markdownMixedCorpus();
  return {
    pdf: {
      bookmarked: write('bookmark-pages.pdf', featureTextPdf(true)),
      withoutBookmarks: write('no-bookmarks.pdf', featureTextPdf(false)),
      scanned: write('scanned-image.pdf', featureScannedPdf()),
    },
    docx: {
      headings: write('multi-level-headings.docx', featureHeadingDocx()),
    },
    csv: {
      quotedCrlf: write('quoted-crlf.csv', 'Name,Value,Note\r\n"ZiEdit, editor","He said ""hello""","first line\r\nsecond line"\r\n中文,42,"comma, quote "" and CRLF"\r\n'),
      semicolon: write('semicolon.csv', 'Name;Value;Note\nplain;1;"semi;colon"\n"comma,value";2;中文\n'),
      gbk: write('gbk.csv', featureGbk('姓名,说明\r\n中文,编码测试\r\n测试,验证。\r\n')),
      utf16le: write('utf16le.csv', featureUtf16('名称,值,备注\r\n"逗号,在内",42,"第一行\r\n第二行"\r\n终态,"他说 ""好""",中文\r\n', true)),
      mixedEol: write('mixed-eol.csv', 'a,b\r\n1,2\n3,"x\ry"\r4'),
    },
    tsv: {
      quotedMultiline: write('quoted-multiline.tsv', 'Name\tValue\tNote\r\n"tab\tinside"\t"two""quotes"\t"line one\r\nline two"\r\nCJK\t中文\t末尾无换行'),
      utf16be: write('utf16be.tsv', featureUtf16('名称\t值\t备注\r\n甲\t7\t"左\n右"\r\n乙\t8\t尾部', false)),
    },
    markdown: {
      mixed: write('mixed.md', markdown),
      mixedCrlf: write('mixed-crlf.md', markdown.replace(/\n/g, '\r\n')),
    },
    assets: {
      pixel: write('feature-006-pixel.png', FEATURE_PIXEL_PNG),
    },
  };
}
