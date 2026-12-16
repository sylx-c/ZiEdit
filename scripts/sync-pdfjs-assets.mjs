import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { invokedDirectly } from './invoked-directly.mjs';

/** pdf.js 按这些文件名加载 Helvetica/Arial 替身字体；只换字节不改名。 */
export const LIBERATION_SANS_FILES = ['LiberationSans-Regular.ttf', 'LiberationSans-Bold.ttf', 'LiberationSans-Italic.ttf', 'LiberationSans-BoldItalic.ttf'];
/** 官方 liberation-fonts 2.1.5 发布（SIL OFL 1.1）的解包副本；来源、散列与许可见 compliance/third-party-sources/LIBERATION-SOURCE.txt。 */
export const LIBERATION_SANS_SOURCE = 'compliance/third-party-sources/liberation-2.1.5';

function copyIfChanged(src, dst) {
  if (existsSync(dst)) {
    const srcStat = statSync(src);
    const dstStat = statSync(dst);
    if (srcStat.size === dstStat.size && readFileSync(src).equals(readFileSync(dst))) return;
  }
  mkdirSync(dirname(dst), { recursive: true });
  copyFileSync(src, dst);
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
  // 许可文本随字体一起换成 OFL 原文；分发物里不再含 GPL 字体。
  const liberation = join(root, LIBERATION_SANS_SOURCE);
  for (const name of LIBERATION_SANS_FILES) copyIfChanged(join(liberation, name), join(target, 'standard_fonts', name));
  copyIfChanged(join(liberation, 'LICENSE'), join(target, 'standard_fonts', 'LICENSE_LIBERATION'));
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
