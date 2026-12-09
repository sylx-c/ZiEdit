import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';

export const sha256 = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
export const readJson = file => JSON.parse(fs.readFileSync(file, 'utf8'));
export function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value, null, 2) + '\n');
}
export function isProductPath(relPath) {
  const normalized = String(relPath).replaceAll('\\', '/');
  if (/\.(test|spec)\.[cm]?[jt]sx?$/i.test(normalized) || normalized.includes('/__tests__/')) return false;
  if (normalized.startsWith('src-tauri/target/')) return false;
  // 官网的截图与采集记录只用于官网与合规留档，不进入应用二进制：由 capture-website-assets --verify 单独把关。
  // 不计入产品指纹，否则改一句官网文案就会作废全部原生验收记录
  if (normalized.startsWith('compliance/asset-provenance/website/')) return false;
  if (
    normalized.startsWith('src/')
    || normalized.startsWith('src-tauri/')
    || normalized.startsWith('public/')
    || normalized.startsWith('compliance/')
  ) return true;
  return [
    'index.html', 'package.json', 'package-lock.json', 'tsconfig.json', 'vite.config.ts',
    'LICENSE', 'THIRD-PARTY-NOTICES.md',
  ].includes(normalized);
}
export function sameProductSource(a, b) {
  if (!a || !b) return false;
  if (a.productSha256 && b.productSha256) return a.productSha256 === b.productSha256;
  return Boolean(a.sha256 && a.sha256 === b.sha256);
}
export function sourceSnapshot(root) {
  const git = args => execFileSync('git', args, { cwd: root, windowsHide: true, maxBuffer: 32 * 1024 * 1024 }).toString();
  const names = [...new Set(git(['ls-files', '-z', '--cached', '--others', '--exclude-standard']).split('\0').filter(Boolean))].sort();
  const files = names.map(name => {
    const file = path.join(root, name);
    try { return { path: name, sha256: sha256(fs.readFileSync(file)) }; }
    catch (e) { if (e.code === 'ENOENT') return { path: name, sha256: null }; throw e; }
  });
  const productFiles = files.filter(item => isProductPath(item.path));
  return {
    sha256: sha256(JSON.stringify(files)),
    productSha256: sha256(JSON.stringify(productFiles)),
    files,
    commit: git(['rev-parse', 'HEAD']).trim(),
    dirty: git(['status', '--porcelain']).trim() !== '',
  };
}
export function verificationMatches(report, source) {
  return report?.status === 'passed' && report.sourceBefore?.sha256 === source.sha256
    && report.sourceAfter?.sha256 === source.sha256 && report.checks?.length > 0
    && report.checks.every(check => check.exitCode === 0);
}
export function filesBelow(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const file = path.join(dir, entry.name);
    return entry.isDirectory() ? filesBelow(file) : entry.isFile() ? [file] : [];
  });
}
export function assertInside(root, target) {
  const rel = path.relative(path.resolve(root), path.resolve(target));
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) throw new Error('Unsafe output path: ' + target);
}
