// 统一 Markdown 阅读/滚动验收：正文、特殊语法、超大单块与模式上限。
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { RUN_DIR } from './gate-lib.mjs';
const dir = path.resolve(process.argv[2] ?? path.join(RUN_DIR, 'corpus'));
fs.mkdirSync(dir, { recursive:true });
const files = [];
const write = (name, text) => {
  const file = path.join(dir, name + '.md'); fs.writeFileSync(file, text);
  files.push({ file, bytes:Buffer.byteLength(text), lines:text.split('\n').length });
};
const plain = bytes => {
  const blocks = []; let size = 0;
  while (size < bytes) {
    const text = `Paragraph ${blocks.length}: ordinary Markdown reading content, repeated words and 中文正文. ` + 'The layout follows the available width. '.repeat(3) + '\n\n';
    blocks.push(text); size += Buffer.byteLength(text);
  }
  return blocks.join('');
};
for (const [name, bytes] of [['100k',100*1024],['400k',400*1024],['1m',1024*1024],['2m',2*1024*1024-1024],['4m',4*1024*1024-1024]]) write('plain-' + name, plain(bytes));
// 导航门禁专用：带标题的小文档（gate-md-navigation 核对查找 / 大纲 / 标题桥；repeated-6001 无标题，供阅读面矩阵使用）
write('navigation-headings', Array.from({length:120},(_,i)=>`## Heading ${i+1}\n\n${'Navigation corpus paragraph with repeated words and 中文正文. '.repeat(4)}\n\nNavigation body line ${i} of the heading bridge corpus.\n`).join('\n'));
write('repeated-6001', Array.from({length:6001}, (_,i)=>i===6000?'Last paragraph.':'Repeated paragraph.').join('\n\n'));
write('single-heading-tail', '# Only heading\n\n' + plain(400*1024));
write('metadata', '---\ntitle: Metadata\n---\n\n[toc]\n\n# First\n\nRepeated[^last].\n\n## Second\n\n[ref][site].\n\n' + plain(100*1024) + '\n[site]: https://example.com\n\n[^last]: Footnote at the end.\n');
write('single-code-1m', '```text\n' + 'Code \\* 😀 & < > with long but safe text content.\n'.repeat(22000) + '```\n');
// 约 409KB 的单个大代码块：PM 准入线内的大代码着色样本；着色上限为 1MiB。
write('single-js-400k', '```javascript\n' + 'const answer = "中文<&😀"; // safe text\n'.repeat(9300) + '```');
write('single-table-400k', '| Index | Value |\n| --- | --- |\n' + Array.from({length:6500},(_,i)=>`| ${i} | table row ${i} ${'wide text '.repeat(4)} |\n`).join(''));
// 单行超长代码：一个代码块里约 40 万字符的单行（不得因此失去响应）。分块按行切，切不动单行，所以它单独成一份语料；
// 前后各垫 300 段短段落让文档可以滚动——滚轮经过这一行时仍须跟手。
const padding = Array.from({ length: 300 }, (_, i) => `Padding paragraph ${i} around the long line, with ordinary reading text and 中文正文. `).join('\n\n');
write('single-line-500k', padding + '\n\n```javascript\nconst blob = "' + 'x'.repeat(400 * 1024) + '"; // one very long line\n```\n\n' + padding + '\n');
// 图表语料：约 100KiB，每张 12 条边的流程图夹在段落之间。图表在主线程排版、一张几十毫秒，
// 要看的是交互期有没有长任务、以及滚动经过时是否只在视口附近出图。
const diagram = i => '```mermaid\nflowchart TD\n' + Array.from({length: 12}, (_, k) => `  n${k}[节点 ${i}-${k}] --> n${k + 1}[节点 ${i}-${k + 1}]`).join('\n') + '\n```\n\n';
let mermaid = '# 图表语料\n\n';
for (let i = 0; Buffer.byteLength(mermaid, 'utf8') < 100 * 1024; i++) mermaid += `Paragraph ${i} before the diagram, with ordinary reading text and 中文正文.\n\n` + diagram(i) + `Paragraph ${i} after the diagram.\n\n`;
write('mermaid-100k', mermaid);

// ── 导航量具语料 ──
// 约 1.5 MiB 的混合长文（标题 / 段落 / 列表 / 代码块 / 表格 / 公式块与行内公式 / 图片），落在验收要求的 500 KiB–4 MiB 之间。
// 三个唯一可见标记各占一个单行顶层段落（等高已知：一行正文）：
//   mid   中段锚点（约全文之半）；late 晚到锚点（约 72%，其前紧邻一张图片与一个公式块，二者都迟到才给出真实高度）；
//   end   末端锚点（全文最后一块）。标记所在的行号与文档比例写进同名 .json 清单——独立于被测适配器的目标真值：
//   门禁只拿清单确认「点的是哪一段」，落点与漂移一律量页面几何，不读适配器的估算。
// 图片为脚本自绘的 PNG（渐变色带，不使用任何外部素材）；晚到图片单独一个文件，量具按文件名让它在停手之后才到。
const NAV_NAME = 'nav-mixed-1m5';
const NAV_TARGET_BYTES = Math.round(1.5 * 1024 * 1024);
const NAV_MARKS = { mid: 'NAV-MID-MARK-7f3a', late: 'NAV-LATE-MARK-e5b0', end: 'NAV-END-MARK-9c21' };
function navCrc32(bytes) {
  let crc = 0xffffffff;
  for (const byte of bytes) { crc ^= byte; for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1)); }
  return (crc ^ 0xffffffff) >>> 0;
}
function navChunk(kind, data) {
  const type = Buffer.from(kind), length = Buffer.alloc(4), crc = Buffer.alloc(4);
  length.writeUInt32BE(data.length); crc.writeUInt32BE(navCrc32(Buffer.concat([type, data])));
  return Buffer.concat([length, type, data, crc]);
}
/** 自绘渐变色带 PNG：每个像素由坐标与种子经加法 / 异或 / 取模得到，无外部素材。 */
function navPng(width, height, seed) {
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4); ihdr[8] = 8; ihdr[9] = 2;
  const stride = width * 3 + 1, scanlines = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const o = y * stride + 1 + x * 3;
    scanlines[o] = (Math.floor(x * 255 / width) + seed * 37) & 255;
    scanlines[o + 1] = (Math.floor(y * 255 / height) ^ seed * 91) & 255;
    scanlines[o + 2] = (Math.floor((x + y) * 255 / (width + height)) + seed * 53) & 255;
  }
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), navChunk('IHDR', ihdr), navChunk('IDAT', zlib.deflateSync(scanlines)), navChunk('IEND', Buffer.alloc(0))]);
}
const navAssetDir = path.join(dir, 'nav-assets');
fs.mkdirSync(navAssetDir, { recursive: true });
const navImages = [];
for (const [name, width, height] of [['nav-pic-0', 240, 160], ['nav-pic-1', 320, 200], ['nav-pic-2', 160, 120], ['nav-pic-3', 280, 180], ['nav-pic-4', 200, 140], ['nav-pic-5', 360, 220], ['nav-late', 360, 240]]) {
  const png = navPng(width, height, name.length);
  const imageFile = path.join(navAssetDir, name + '.png'); fs.writeFileSync(imageFile, png);
  navImages.push({ file: imageFile, bytes: png.length, width, height });
}
const navParts = ['# 导航门禁混合长文\n\n'];
let navBytes = Buffer.byteLength(navParts[0], 'utf8');
const navAdd = text => { const block = text.endsWith('\n') ? text : text + '\n'; navParts.push(block); navBytes += Buffer.byteLength(block, 'utf8'); };
const navUnit = i => {
  const parts = [];
  if (i % 6 === 0) parts.push(`## 第 ${i} 节 混合长文`);
  parts.push(`第 ${i} 段正文：从缩略图跳过来应当一眼看到这一段，而不是空白占位。${'重复文本用于填充体积。'.repeat(6)}`);
  if (i % 3 === 0) parts.push(`- 列表项 ${i}.1 含行内公式 $x_{${i}}+y_{${i}}=z$\n- 列表项 ${i}.2 **加粗** 与 *倾斜*`);
  if (i % 7 === 0) parts.push('```js\n' + Array.from({ length: 10 }, (_, k) => `const value${k} = ${i} * ${k}; // 代码行`).join('\n') + '\n```');
  if (i % 11 === 0) parts.push(`| 列A${i} | 列B | 列C |\n|---|---|---|\n` + Array.from({ length: 8 }, (_, k) => `| ${k} | **加粗单元格** | $z_{${k}}$ |`).join('\n'));
  if (i % 13 === 0) parts.push(`![图片${i}](nav-assets/nav-pic-${i % 6}.png)`);
  if (i % 17 === 0) parts.push(`$$\n\\int_{0}^{${i}} x^2 \\,dx = \\frac{${i}^3}{3}\n$$`);
  return parts.join('\n\n') + '\n\n';
};
let navMid = false, navLate = false, navIndex = 0;
while (navBytes < NAV_TARGET_BYTES - 4096) {
  if (!navMid && navBytes >= NAV_TARGET_BYTES / 2) { navAdd(`${NAV_MARKS.mid} 中段锚点：单行段落，等高已知。\n\n`); navMid = true; continue; }
  if (!navLate && navBytes >= NAV_TARGET_BYTES * 0.72) {
    navAdd('![晚到图片](nav-assets/nav-late.png)\n\n$$\n\\sum_{k=1}^{\\infty} \\frac{1}{k^2} = \\frac{\\pi^2}{6} \\tag{nav-late}\n$$\n\n' + `${NAV_MARKS.late} 晚到锚点：上一张图片与公式块出图后，这一段不得挪动。\n\n`);
    navLate = true; continue;
  }
  navAdd(navUnit(navIndex++));
}
navAdd(`${NAV_MARKS.end} 末端锚点：全文最后一块，跳到末端后应当贴齐视口底边。\n`);
const navText = navParts.join('');
const navLineOf = index => navText.slice(0, index).split('\n').length;
const navManifest = { file: NAV_NAME + '.md', bytes: Buffer.byteLength(navText, 'utf8'), lines: navText.split('\n').length - 1,
  sha256: crypto.createHash('sha256').update(navText).digest('hex'), block: 'single-line paragraph', marks: {} };
for (const [key, text] of Object.entries(NAV_MARKS)) {
  const at = navText.indexOf(text);
  if (at < 0 || navText.indexOf(text, at + 1) >= 0) throw new Error('nav marker must appear exactly once: ' + key);
  const offset = Buffer.byteLength(navText.slice(0, at), 'utf8');
  navManifest.marks[key] = { text, line: navLineOf(at), byteOffset: offset, byteRatio: Math.round(offset / navManifest.bytes * 1e4) / 1e4, lineRatio: Math.round(navLineOf(at) / navManifest.lines * 1e4) / 1e4 };
}
const navLateAt = navText.indexOf('![晚到图片]'), navMathAt = navText.indexOf('\\tag{nav-late}'), navLateMarkAt = navText.indexOf(NAV_MARKS.late);
if (navLateAt < 0 || navMathAt < navLateAt || navMathAt > navLateMarkAt) throw new Error('nav late group order');
navManifest.marks.late.before = [{ kind: 'image', src: 'nav-assets/nav-late.png', line: navLineOf(navLateAt) }, { kind: 'math_block', line: navLineOf(navMathAt) }];
navManifest.images = navImages.map(image => ({ file: path.basename(image.file), width: image.width, height: image.height }));
write(NAV_NAME, navText);
for (const image of navImages) files.push({ file: image.file, bytes: image.bytes, image: image.width + 'x' + image.height });
const navManifestFile = path.join(dir, NAV_NAME + '.json');
fs.writeFileSync(navManifestFile, JSON.stringify(navManifest, null, 2) + '\n');
files.push({ file: navManifestFile, manifest: navManifest });
console.log(JSON.stringify(files,null,2));
