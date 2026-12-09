// gen-corpus.mjs — 门禁语料生成（密集混合块：公式/表格/列表/围栏/引用/任务）
// 产物落 RUN_DIR/corpus/（RUN_DIR 见 gate-lib.mjs：缺省是本地工作目录下的 gates-run/，不入库——语料体积大），可用 argv[2] 覆盖输出目录。
// 用法: node tests/gates/gen-corpus.mjs [outDir]
// 产物：dense-500k.md（500KiB 密集混合块：early-input / ir-scroll / arrow / scroll / ac36 用）、
//   dense-2m.md（1.9MiB）、dense-4m.md（恰好 4 MiB = 4 × 1024 × 1024 字节：两种渲染形态的准入上限，恰好允许）、
//   over-4m-plus1.md（4 MiB + 1 字节：超出上限 1 个字节，只用源码模式）、
//   dense-9m.md（9MiB 大文档压测，当前无门禁引用）、
//   mixed-100k.md（100KiB 轻量）、note-small.md（小笔记），以及语料引用的 images/pic-N.png（自绘 16×16 PNG）。
// 渲染预览与即时渲染的准入上限为 4 MiB（src/common/mode.ts WYSIWYG_LIMIT）：
// 阅读面按视口窗口呈现后，两种形态的开销与可见区域成正比，4 MiB 以内的语料都以两种形态验收。
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { RUN_DIR } from './gate-lib.mjs';
const dir = process.argv[2] ? path.resolve(process.argv[2]) : path.join(RUN_DIR, 'corpus');
fs.mkdirSync(dir, { recursive: true });

// 密集混合块：约 31 行/块，含 1 块公式 + 2 行内公式，贴近前轮 1.9MiB/82863 行/2673 公式口径
let seq = 0;
function block() {
  const i = seq++;
  return [
    `## 第 ${i} 节 性能与渲染对照`,
    '',
    `这是第 ${i} 段的正文，包含 **粗体 ${i}**、*斜体*、\`inlineCode(${i})\` 与行内公式 $a_{${i}}^2+b^2=c^2$，以及 [链接${i}](#anchor-${i}) 和 \`反引号\` 混排。`,
    '',
    `- 列表项 ${i}.1 含行内公式 $E=mc^2$`,
    `- 列表项 ${i}.2 **加粗** 与 *倾斜* 叠加`,
    `  - 嵌套项 ${i}.2.1 中文与 English 混排`,
    `- [ ] 任务 ${i} 未完成`,
    `- [x] 任务 ${i} 已完成`,
    '',
    '> 引用段落，包含 **强调** 与第二行',
    '> 延续引用 $x_{i}+y_{i}$',
    '',
    '```js',
    `function f${i}(x){ return x * ${i}; } // 代码行含 \`\`\` 之外的符号`,
    `const v${i} = f${i}(${i});`,
    '```',
    '',
    `| 列A${i} | 列B | 列C |`,
    '|---|---|---|',
    `| ${i} | **加粗单元格** | $z_{${i}}$ |`,
    `| 长文本长文本长文本长文本 | ${i * 7} | end |`,
    '',
    '$$',
    `\\int_{0}^{${i}} x^2 \\,dx = \\frac{${i}^3}{3}`,
    '$$',
    '',
    `![图片${i}](images/pic-${i}.png)`,
    '',
    `段落结尾 ${i}，重复文本用于填充体积。重复文本用于填充体积。重复文本用于填充体积。`,
    '',
  ].join('\n');
}

function build(targetBytes, file) {
  let out = '# 密集性能语料\n\n';
  while (Buffer.byteLength(out, 'utf8') < targetBytes) out += block();
  fs.writeFileSync(file, out);
  const lines = out.split('\n').length - 1;
  const math = (out.match(/\$\$/g) || []).length / 2 + (out.match(/\$[a-zA-Z]/g) || []).length;
  return { file, bytes: Buffer.byteLength(out, 'utf8'), lines, blocks: seq, mathApprox: math };
}

const PM_ADMISSION_BYTES = 4 * 1024 * 1024; // 与 src/common/mode.ts 的 WYSIWYG_LIMIT 同值（恰好允许，+1 拒绝）
/**
 * 4 MiB 边界语料的块：贴近真实长文的分块密度（约 400–500 字节一个顶层块，全篇约 1 万块），
 * 同时保留密集混合特性——长段落里带粗体、行内公式、链接与图片引用，另按周期插入表格、代码块与公式块。
 * 不采用 dense-500k 那种每 106 字节一个块的极端密度：真实 4 MiB Markdown 的块数比它小一到两个数量级。
 */
const DENSE_PAD = '重复文本用于填充体积。';
function denseMixedBlock(i) {
  const kind = i % 10;
  if (kind === 8) return `| 列A${i} | 列B | 列C |\n|---|---|---|\n| ${i} | **加粗单元格** | $z_{${i}}$ |\n| 长文本长文本长文本长文本 | ${i * 7} | end |\n\n`;
  if (kind === 9) return '```js\n' + `function f${i}(x){ return x * ${i}; }\nconst v${i} = f${i}(${i});\n` + '```\n\n';
  if (kind === 7) return '$$\n' + `\\int_{0}^{${i}} x^2 \\,dx = \\frac{${i}^3}{3}\n` + '$$\n\n';
  return `## 第 ${i} 节 性能与渲染对照\n\n这是第 ${i} 段的正文，包含 **粗体 ${i}**、*斜体*、\`inlineCode(${i})\` 与行内公式 $a_{${i}}^2+b^2=c^2$，`
    + `以及 [链接${i}](#anchor-${i}) 和 \`反引号\` 混排。![图片${i}](images/pic-${i}.png)${DENSE_PAD.repeat(26)}\n\n`;
}
/**
 * 恰好 targetBytes（再加 extraBytes 个字节）的密集语料：整块铺到「再铺一块就会超」为止，
 * 余下的差额用一行 ASCII 填充字符精确补齐——每个字符恰占 1 字节，总字节分毫不差。
 */
function buildExact(targetBytes, extraBytes, file) {
  let out = '# 密集性能语料\n\n';
  let i = 0;
  for (;;) {
    const next = out + denseMixedBlock(i);
    if (Buffer.byteLength(next, 'utf8') > targetBytes - 64) break; // 留给填充行与标题余量
    out = next; i++;
  }
  const head = out + '\n填充行 padding ';
  const need = targetBytes + extraBytes - Buffer.byteLength(head, 'utf8');
  if (need < 0) throw new Error('buildExact overshot: ' + (-need));
  out = head + 'x'.repeat(need);
  const bytes = Buffer.byteLength(out, 'utf8');
  if (bytes !== targetBytes + extraBytes) throw new Error(`corpus size ${bytes} != ${targetBytes + extraBytes}`);
  fs.writeFileSync(file, out);
  const lines = out.split('\n').length - 1;
  const math = (out.match(/\$\$/g) || []).length / 2 + (out.match(/\$[a-zA-Z]/g) || []).length;
  return { file, bytes, lines, denseBlocks: i, mathApprox: math };
}

const results = [];
seq = 0; results.push(build(500 * 1024, path.join(dir, 'dense-500k.md')));
seq = 0; results.push(build(1.9 * 1024 * 1024, path.join(dir, 'dense-2m.md')));
// 4 MiB 边界语料用真实块密度（见 denseMixedBlock）；它们的图片引用按每 10 块 8 张计
const dense4m = buildExact(PM_ADMISSION_BYTES, 0, path.join(dir, 'dense-4m.md'));
results.push(dense4m);
results.push(buildExact(PM_ADMISSION_BYTES, 1, path.join(dir, 'over-4m-plus1.md')));
const illustratedBlocks = dense4m.denseBlocks + 1; // dense-4m 是引用图片最多的在用语料；dense-9m 无门禁引用，不为它铺近万个文件
seq = 0; results.push(build(9 * 1024 * 1024, path.join(dir, 'dense-9m.md')));
fs.writeFileSync(path.join(dir, 'note-small.md'), '# 日常笔记\n\n今天的事项：\n\n- 买牛奶\n- 写周报\n\n**重要**：周五前提交。\n');
let mixed = '# 100KiB 混合语料\n\n';
seq = 0; while (Buffer.byteLength(mixed, 'utf8') < 100 * 1024) mixed += block();
fs.writeFileSync(path.join(dir, 'mixed-100k.md'), mixed);
results.push({ file: 'mixed-100k.md', bytes: Buffer.byteLength(mixed, 'utf8') });

// 语料里的 ![图片N](images/pic-N.png) 需要真实图片。此前生成器从不创建它们，所有 dense 轮次都带着上千个
// 「缺失图片」节点在跑。自绘 16×16 RGBA PNG（不使用任何外部素材）。
function crc32(bytes) {
  let crc = 0xffffffff;
  for (const byte of bytes) { crc ^= byte; for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1)); }
  return (crc ^ 0xffffffff) >>> 0;
}
function pngChunk(kind, data) {
  const type = Buffer.from(kind), length = Buffer.alloc(4), crc = Buffer.alloc(4);
  length.writeUInt32BE(data.length); crc.writeUInt32BE(crc32(Buffer.concat([type, data])));
  return Buffer.concat([length, type, data, crc]);
}
function samplePng() {
  const size = 16, ihdr = Buffer.alloc(13), scanlines = Buffer.alloc((size * 4 + 1) * size);
  ihdr.writeUInt32BE(size, 0); ihdr.writeUInt32BE(size, 4); ihdr[8] = 8; ihdr[9] = 6;
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    const offset = y * (size * 4 + 1) + 1 + x * 4;
    scanlines[offset] = (x * 16) & 255; scanlines[offset + 1] = (y * 16) & 255; scanlines[offset + 2] = 128; scanlines[offset + 3] = 255;
  }
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), pngChunk('IHDR', ihdr), pngChunk('IDAT', zlib.deflateSync(scanlines)), pngChunk('IEND', Buffer.alloc(0))]);
}
const imageDir = path.join(dir, 'images'), png = samplePng();
fs.mkdirSync(imageDir, { recursive: true });
for (let i = 0; i < illustratedBlocks; i++) fs.writeFileSync(path.join(imageDir, `pic-${i}.png`), png);
results.push({ file: 'images/', count: illustratedBlocks, bytes: png.length });
console.log(JSON.stringify(results, null, 2));
