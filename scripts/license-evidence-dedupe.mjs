#!/usr/bin/env node
/** 许可证据去重（compliance/third-party-sources/license-evidence）。
 *
 * 采集器对每个保留的上游响应（registry 元数据、GitHub source-tree、registry attestations）先把它按
 * `provenance/http/<sha256(url)>.bin` 缓存，再在 `provenance/packages/<eco>/<pkg>/<name>` 下存了第二份逐字节相同的副本。
 * 这里把清单里这类 document 的 path 重映射到 HTTP 缓存文件并删除旧副本：原始 URL、bytes、SHA-256 与 originalPath
 * 一律不变，清单消费方（生成器、--check）仍按 path 相对证据目录解析并逐字节核对。
 *
 * 顺序约定：先重映射并把新清单写盘成功，再删除旧副本——中途失败时旧清单仍指向尚在的文件。
 * 由 collect-upstream-license-evidence.mjs --dedupe 调用；本模块只导出纯函数，不自行执行。 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export const HTTP_DIR = 'provenance/http';
const sha256 = bytes => crypto.createHash('sha256').update(bytes).digest('hex');

/** HTTP 缓存文件名 = sha256(sourceURL)（与采集器 remote(url, true) 的缓存键同源） */
export function httpCachePath(sourceURL) { return `${HTTP_DIR}/${sha256(Buffer.from(sourceURL, 'utf8'))}.bin`; }

/** `provenance/http/<sha256(sourceURL)>.bin` 存在且与 bytes 逐字节相同 → 返回其 POSIX 相对路径，否则 null */
export function retainedHttpDocument(base, sourceURL, bytes) {
  const relative = httpCachePath(sourceURL);
  const file = path.join(base, relative);
  if (!fs.existsSync(file) || !fs.readFileSync(file).equals(bytes)) return null;
  return relative;
}

/** 只重映射、不删文件：documents / provenanceDocuments 里与自身 sourceURL 的 HTTP 缓存逐字节相同的副本，
 *  path 改指缓存文件；返回 replacements（旧相对路径 → 新相对路径）。已在 HTTP 缓存里的条目跳过（幂等）。 */
export function dedupeEvidenceManifest(base, manifest) {
  const replacements = [];
  for (const pkg of manifest.packages) {
    for (const doc of [...pkg.documents, ...(pkg.provenanceDocuments || [])]) {
      if (doc.path.startsWith(HTTP_DIR + '/')) continue;
      const target = retainedHttpDocument(base, doc.sourceURL, fs.readFileSync(path.join(base, doc.path)));
      if (!target) continue;
      replacements.push({ from: doc.path, to: target });
      doc.path = target;
    }
  }
  return { replacements };
}

/** 删除旧副本：只删「不再被清单任何 document 引用、且与新路径文件逐字节相同」的文件；其余一律不动。
 *  顺手移除因此变空的包目录（只删空目录）。返回删除的相对路径。 */
export function pruneDuplicateEvidence(base, manifest, replacements) {
  const referenced = new Set(manifest.packages.flatMap(pkg => [...pkg.documents, ...(pkg.provenanceDocuments || [])].map(doc => doc.path)));
  const pruned = [];
  for (const { from, to } of replacements) {
    if (referenced.has(from)) continue;
    const oldFile = path.resolve(base, from);
    if (!oldFile.startsWith(base + path.sep)) throw new Error('Unsafe evidence path ' + from);
    if (!fs.existsSync(oldFile)) continue;
    if (!fs.readFileSync(oldFile).equals(fs.readFileSync(path.join(base, to)))) throw new Error('Refusing to prune a non-identical evidence copy ' + from);
    fs.unlinkSync(oldFile);
    pruned.push(from);
    for (let dir = path.dirname(oldFile); dir.startsWith(base + path.sep) && fs.existsSync(dir) && fs.readdirSync(dir).length === 0; dir = path.dirname(dir)) fs.rmdirSync(dir);
  }
  return pruned;
}
