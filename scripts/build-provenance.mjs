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

/** 含版本号字段的清单文件：仅版本号变更计入 metadata，其余配置/依赖变更计入 shell（避免升版本号作废业务域验收）。 */
const VERSION_MANIFESTS = new Set(['package.json', 'src-tauri/tauri.conf.json', 'src-tauri/Cargo.toml']);

/** 剔除版本清单中的自身版本号字段（保留依赖版本与其他全部配置），供 shell 域计算规范化内容散列。 */
export function stripManifestVersion(relPath, content) {
  const normalized = String(relPath).replaceAll('\\', '/');
  if (normalized === 'package.json' || normalized === 'src-tauri/tauri.conf.json') {
    try {
      const parsed = JSON.parse(content);
      if (parsed && typeof parsed === 'object' && 'version' in parsed) parsed.version = '';
      return JSON.stringify(parsed);
    } catch { return content; }
  }
  if (normalized === 'src-tauri/Cargo.toml') {
    let inPackage = false;
    let stripped = false;
    return content.split(/\r?\n/).map(line => {
      const trimmed = line.trim();
      if (/^\[/.test(trimmed)) inPackage = trimmed === '[package]';
      if (inPackage && !stripped && /^version\s*=\s*"[^"]*"/.test(trimmed)) {
        stripped = true;
        return 'version = ""';
      }
      return line;
    }).join('\n');
  }
  return content;
}

/**
 * 将单个产品文件路径映射到受影响的能力域列表（9 大能力域）：
 *   markdown / text-edit / search-replace / compare / csv / formats / recovery / shell / metadata
 * 未知的新产品文件默认归入 shell（fail-closed，避免漏测）。
 */
export function domainsForProductPath(relPath) {
  const p = String(relPath).replaceAll('\\', '/');
  if (!isProductPath(p)) return [];
  if (VERSION_MANIFESTS.has(p)) return ['metadata', 'shell'];
  if (
    p === 'LICENSE'
    || p === 'THIRD-PARTY-NOTICES.md'
    || p === 'src/markdown-view/unicode-emojis.NOTICE.md'
    || p.startsWith('compliance/')
    || p.startsWith('public/third-party-licenses/')
    || p.startsWith('public/font-licenses/')
  ) return ['metadata'];
  // CSV 表格查看、排序筛选投影与原地编辑：同时归入 csv 与 recovery 域
  if (
    p.startsWith('src/csv-view/')
    || p === 'src-tauri/src/commands/csv.rs'
    || p === 'src-tauri/src/file_engine/csv_edit.rs'
    || p === 'src-tauri/src/file_engine/csv_projection.rs'
  ) {
    return ['csv', 'recovery'];
  }
  // 对比视图与差异引擎
  // 双向取回控制器会建脏标签、写内存缓冲并驱动内核事务与历史：改动它同样作废 shell 与 data-safety 域
  if (p === 'src/shell/adapters/compare-apply-controller.ts') {
    return ['compare', 'shell', 'recovery'];
  }
  if (
    p.startsWith('src/compare-view/')
    || p.startsWith('src-tauri/src/compare/')
    || p.startsWith('src-tauri/src/commands/compare/')
  ) {
    return ['compare'];
  }
  if (p === 'src/shell/adapters/compare-table-adapters.ts') {
    return ['compare', 'csv', 'shell'];
  }
  // 搜索与跨文件批量替换/回退（写盘与批次清单同时归入 search-replace 与 recovery）
  if (
    p === 'src-tauri/src/commands/search.rs'
    || p === 'src-tauri/src/file_engine/batch_replace.rs'
    || p === 'src-tauri/src/file_engine/change_record.rs'
  ) {
    return ['search-replace', 'recovery'];
  }
  if (
    p === 'src/text-view/replace.ts'
    || p === 'src-tauri/src/file_engine/search_pages.rs'
    || p === 'src-tauri/src/file_engine/text_match.rs'
    || p === 'src-tauri/src/search_ignore.rs'
  ) {
    return ['search-replace'];
  }
  // 纯文本编辑、流式查看与大文件拆分/提取/合并
  if (
    p === 'src-tauri/src/commands/text.rs'
    || p === 'src-tauri/src/commands/misc/text_io.rs'
    || p === 'src-tauri/src/file_engine/text_jobs.rs'
  ) {
    return ['text-edit', 'recovery'];
  }
  if (
    p.startsWith('src/text-view/')
    || p === 'src-tauri/src/file_engine/line_ranges.rs'
    || p === 'src-tauri/src/file_engine/text_transform.rs'
  ) {
    return ['text-edit'];
  }
  if (p === 'src/common/mode.ts') return ['markdown', 'recovery'];
  if (
    p.startsWith('src/markdown-view/')
    || p.startsWith('src-tauri/src/export/')
    || p === 'src-tauri/src/commands/export.rs'
    || p.startsWith('public/renderers/mathjax/')
    || p.startsWith('public/renderers/mermaid/')
    || p.startsWith('public/renderers/font/')
    || ['src/common/rail-surface.ts', 'src/common/rail-samples.ts', 'src/common/scroll-surface.ts', 'src/common/prose-anchor.ts'].includes(p)
  ) return ['markdown'];
  if (
    /^src\/(pdf-view|docx-rich|pptx-view|prose-view|image-view)\//.test(p)
    || /^src-tauri\/src\/(ooxml|kind_detect)\//.test(p)
    || p === 'src-tauri/src/file_engine/image_clipboard.rs'
    || p.startsWith('public/pdfjs-assets/')
  ) return ['formats'];
  if (
    [
      'src-tauri/src/commands/recovery.rs',
      'src-tauri/src/file_engine/mod.rs',
      'src-tauri/src/file_engine/private_store.rs',
      'src-tauri/src/file_engine/protection.rs',
      'src-tauri/src/file_engine/version.rs',
      'src-tauri/src/file_engine/write_target.rs',
      'src-tauri/src/store.rs',
      'src-tauri/src/vault.rs',
    ].includes(p)
  ) return ['recovery'];
  return ['shell'];
}

export const PRODUCT_DOMAINS = Object.freeze([
  'markdown',
  'text-edit',
  'search-replace',
  'compare',
  'csv',
  'formats',
  'recovery',
  'shell',
  'metadata',
]);

function computeDomainHashes(root, productFiles) {
  const buckets = Object.fromEntries(PRODUCT_DOMAINS.map(domain => [domain, []]));
  for (const item of productFiles) {
    const domains = domainsForProductPath(item.path);
    for (const domain of domains) {
      let hash = item.sha256;
      if (domain === 'shell' && VERSION_MANIFESTS.has(item.path) && hash !== null) {
        try {
          const raw = fs.readFileSync(path.join(root, item.path), 'utf8');
          hash = sha256(stripManifestVersion(item.path, raw));
        } catch { /* fallback to original sha256 */ }
      }
      buckets[domain].push({ path: item.path, sha256: hash });
    }
  }
  return Object.fromEntries(PRODUCT_DOMAINS.map(domain => [domain, sha256(JSON.stringify(buckets[domain]))]));
}

export function sameProductSource(a, b) {
  if (!a || !b) return false;
  if (a.productSha256 && b.productSha256) return a.productSha256 === b.productSha256;
  return Boolean(a.sha256 && a.sha256 === b.sha256);
}

/**
 * 校验两份源码快照在指定能力域集合上是否完全一致。
 * 任一侧缺少 domains（历史快照）或未指定域时安全回退到 sameProductSource（fail-closed）。
 */
export function sameDomains(a, b, requiredDomains) {
  if (!a || !b) return false;
  if (!Array.isArray(requiredDomains) || requiredDomains.length === 0) return sameProductSource(a, b);
  if (!a.domains || !b.domains) return sameProductSource(a, b);
  return requiredDomains.every(domain => typeof a.domains[domain] === 'string' && a.domains[domain] === b.domains[domain]);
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
    domains: computeDomainHashes(root, productFiles),
    files,
    commit: git(['rev-parse', 'HEAD']).trim(),
    dirty: git(['status', '--porcelain']).trim() !== '',
  };
}
export function verificationMatches(report, source) {
  // 工程验证按产品源码指纹对齐：修改文档、注释或门禁脚本不作废已通过的工程验证报告
  return report?.status === 'passed' && sameProductSource(report.sourceBefore, source)
    && sameProductSource(report.sourceAfter, source) && report.checks?.length > 0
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
