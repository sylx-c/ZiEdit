// tests/styles-source.ts —— 递归展开 CSS @import 的共享测试读取辅助模块。
// 供样式契约测试在不依赖打包产物的前提下按实际级联顺序读取完整样式原文。
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

const IMPORT_RE = /^@import\s+(?:url\(\s*)?['"]([^'"]+)['"]\s*\)?\s*;\s*$/gm;

/** 递归展开指定 CSS 文件内的相对路径 @import，保留精确级联顺序。 */
export function readCssBundle(entryPath: string, seen = new Set<string>()): string {
  const full = resolve(entryPath);
  if (seen.has(full)) return '';
  seen.add(full);
  const raw = readFileSync(full, 'utf8');
  const dir = dirname(full);
  return raw.replace(IMPORT_RE, (match, rel: string) => {
    if (!rel.startsWith('./') && !rel.startsWith('../')) return match;
    return readCssBundle(resolve(dir, rel), seen);
  });
}

/** 读取展开后的全局样式表 src/styles.css 全文。 */
export function readGlobalStyles(rootDir = resolve(process.cwd())): string {
  return readCssBundle(resolve(rootDir, 'src/styles.css'));
}
