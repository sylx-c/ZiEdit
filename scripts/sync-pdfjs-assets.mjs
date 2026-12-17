import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { invokedDirectly } from './invoked-directly.mjs';
import { LIBERATION_SANS_FILES as LIBERATION_SANS_FILE_LIST, readLiberationSans } from './liberation-fonts.mjs';

/** pdf.js 加载 Helvetica/Arial 替身字体所需的四个 Liberation Sans 字体文件名（唯一来源：liberation-fonts.mjs）。 */
export const LIBERATION_SANS_FILES = LIBERATION_SANS_FILE_LIST;

function copyIfChanged(src, dst) {
  if (existsSync(dst)) {
    const srcStat = statSync(src);
    const dstStat = statSync(dst);
    if (srcStat.size === dstStat.size && readFileSync(src).equals(readFileSync(dst))) return;
  }
  mkdirSync(dirname(dst), { recursive: true });
  copyFileSync(src, dst);
}

/** 按字节写入：目标已有一致内容时不重写（与 copyIfChanged 同一幂等口径，供内存里持有的归档成员使用）。 */
function copyBytesIfChanged(bytes, dst) {
  if (existsSync(dst) && statSync(dst).size === bytes.length && readFileSync(dst).equals(bytes)) return;
  mkdirSync(dirname(dst), { recursive: true });
  writeFileSync(dst, bytes);
}

function syncDir(srcDir, dstDir, replaced = []) {
  mkdirSync(dstDir, { recursive: true });
  for (const entry of readdirSync(srcDir, { withFileTypes: true })) {
    if (replaced.includes(entry.name)) continue;
    const src = join(srcDir, entry.name);
    const dst = join(dstDir, entry.name);
    if (entry.isDirectory()) syncDir(src, dst);
    else if (entry.isFile()) copyIfChanged(src, dst);
  }
}

// 仅复制运行所需的数据、JS fallback 与许可，不复制 wasm 二进制；目标字节未变时跳过拷贝。
export function syncPdfjsAssets() {
  const root = fileURLToPath(new URL('../', import.meta.url));
  const source = join(root, 'node_modules/pdfjs-dist');
  const target = join(root, 'public/pdfjs-assets');
  mkdirSync(join(target, 'wasm'), { recursive: true });
  syncDir(join(source, 'cmaps'), join(target, 'cmaps'));
  // 直接跳过被替换的原件，避免每轮构建先覆盖再还原已核验的字体和声明。
  syncDir(join(source, 'standard_fonts'), join(target, 'standard_fonts'), [...LIBERATION_SANS_FILES, 'LICENSE_LIBERATION']);
  // pdfjs-dist 自带的 Liberation Sans 1.07.4 是 GPL-2.0 + 字体例外：换成同一上游的 2.1.5（SIL OFL 1.1）官方发布，
  // 许可文本随字体一起换成 OFL 原文；分发物里不再含 GPL 字体。字体字节直接取自保留的官方发布压缩包成员
  // （证据目录不再解包落盘 TTF）；OFL 原文取自证据目录保留的 LICENSE。
  const liberation = readLiberationSans(root);
  for (const [name, bytes] of liberation) copyBytesIfChanged(bytes, join(target, 'standard_fonts', name));
  copyIfChanged(join(root, 'compliance/third-party-sources/liberation-2.1.5/LICENSE'), join(target, 'standard_fonts', 'LICENSE_LIBERATION'));
  // pdf.js legacy 构建内嵌 core-js 3.50.0（MIT）：原始许可原文取自留证目录，随解码资产一起分发；
  // collect-vendored-license-evidence --check 核对这份随包副本与留证逐字节一致。
  copyIfChanged(join(root, 'compliance/third-party-sources/vendored-evidence/texts/core-js-3.50.0/LICENSE'), join(target, 'licenses/core-js-3.50.0/LICENSE'));
  copyIfChanged(join(source, 'LICENSE'), join(target, 'LICENSE'));
  for (const name of readdirSync(join(source, 'wasm'))) {
    if (name.endsWith('_nowasm_fallback.js') || name.startsWith('LICENSE')) {
      copyIfChanged(join(source, 'wasm', name), join(target, 'wasm', name));
    }
  }
}

// CLI 直跑（CI 许可门禁前生成 public/pdfjs-assets；vite buildStart 仍走具名导入）
if (invokedDirectly(process.argv[1], import.meta.url)) {
  syncPdfjsAssets();
  console.log('pdfjs-assets synced');
}
