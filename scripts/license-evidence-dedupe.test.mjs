import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";
import { dedupeEvidenceManifest, httpCachePath, pruneDuplicateEvidence, retainedHttpDocument } from "./license-evidence-dedupe.mjs";

const sha256 = bytes => crypto.createHash("sha256").update(bytes).digest("hex");

// 临时证据目录：provenance/http 缓存 + provenance/packages 副本 + 清单
function fixture() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "ziedit-dedupe-"));
  const put = (relative, bytes) => { const file = path.join(base, relative); fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, bytes); return relative; };
  const doc = (relative, bytes, url) => ({ path: relative, originalPath: "source-tree.json", sha256: sha256(bytes), bytes: bytes.length, sourceURL: url });
  const tree = Buffer.from('{"tree":[]}'), meta = Buffer.from('{"name":"a"}'), archive = Buffer.from('{"name":"a","version":"1.0.0"}');
  const treeURL = "https://api.github.com/repos/x/a/git/trees/" + "0".repeat(40) + "?recursive=1";
  const metaURL = "https://registry.npmjs.org/a/1.0.0";
  const otherURL = "https://registry.example/other-response";
  // HTTP 缓存：两个响应（采集器 remote(url,true) 的落盘形态）
  put(httpCachePath(treeURL), tree);
  put(httpCachePath(metaURL), meta);
  // 包副本：source-tree / registry-metadata 与缓存逐字节相同；archive-package.json 不是 HTTP 响应（tarball 不留缓存）
  const a = { name: "a", version: "1.0.0", documents: [], provenanceDocuments: [
    doc(put("provenance/packages/npm/a-1.0.0/source-tree.json", tree), tree, treeURL),
    doc(put("provenance/packages/npm/a-1.0.0/registry-metadata.json", meta), meta, metaURL),
    doc(put("provenance/packages/npm/a-1.0.0/archive-package.json", archive), archive, "https://registry.npmjs.org/a/-/a-1.0.0.tgz"),
  ] };
  const manifest = { packages: [a] };
  return { base, put, doc, tree, treeURL, metaURL, otherURL, manifest, a };
}
const posix = p => p.split(path.sep).join("/");
const exists = (base, relative) => fs.existsSync(path.join(base, relative));

test("retainedHttpDocument：缓存文件名 = sha256(url)，内容逐字节相同才命中；缺失、内容不同、URL 不同都是 null", () => {
  const { base, tree, treeURL, metaURL } = fixture();
  try {
    assert.equal(httpCachePath(treeURL), `provenance/http/${sha256(Buffer.from(treeURL))}.bin`);
    assert.equal(retainedHttpDocument(base, treeURL, tree), httpCachePath(treeURL));
    assert.equal(retainedHttpDocument(base, treeURL, Buffer.from("different")), null, "same URL, different bytes");
    assert.equal(retainedHttpDocument(base, "https://api.github.com/repos/x/a/git/trees/" + "1".repeat(40) + "?recursive=1", tree), null, "same bytes, uncached URL");
    fs.rmSync(path.join(base, httpCachePath(metaURL)));
    assert.equal(retainedHttpDocument(base, metaURL, Buffer.from('{"name":"a"}')), null, "cache file removed");
  } finally { fs.rmSync(base, { recursive: true, force: true }); }
});

test("dedupeEvidenceManifest + pruneDuplicateEvidence：共享响应只留 HTTP 缓存一份，非 HTTP 的 archive-package.json 保留，重复执行幂等", () => {
  const { base, manifest, a, tree, treeURL, metaURL } = fixture();
  try {
    const { replacements } = dedupeEvidenceManifest(base, manifest);
    assert.deepEqual(replacements.map(r => [posix(r.from), r.to]), [
      ["provenance/packages/npm/a-1.0.0/source-tree.json", httpCachePath(treeURL)],
      ["provenance/packages/npm/a-1.0.0/registry-metadata.json", httpCachePath(metaURL)],
    ]);
    // 重映射阶段不删文件：旧副本还在，新清单已指向缓存
    assert.ok(exists(base, "provenance/packages/npm/a-1.0.0/source-tree.json"));
    assert.equal(a.provenanceDocuments[0].path, httpCachePath(treeURL));
    // 原始 URL、bytes、SHA-256、originalPath 不变
    assert.deepEqual([a.provenanceDocuments[0].sourceURL, a.provenanceDocuments[0].bytes, a.provenanceDocuments[0].sha256, a.provenanceDocuments[0].originalPath], [treeURL, tree.length, sha256(tree), "source-tree.json"]);
    assert.equal(a.provenanceDocuments[2].path, "provenance/packages/npm/a-1.0.0/archive-package.json", "non-HTTP document is not remapped");
    // 删除阶段：只删不再被引用的旧副本，包目录随之为空而被移除
    assert.deepEqual(pruneDuplicateEvidence(base, manifest, replacements).map(posix), ["provenance/packages/npm/a-1.0.0/source-tree.json", "provenance/packages/npm/a-1.0.0/registry-metadata.json"]);
    assert.equal(exists(base, "provenance/packages/npm/a-1.0.0/source-tree.json"), false);
    assert.equal(exists(base, "provenance/packages/npm/a-1.0.0/registry-metadata.json"), false);
    assert.ok(exists(base, "provenance/packages/npm/a-1.0.0/archive-package.json"));
    assert.ok(exists(base, httpCachePath(treeURL)) && exists(base, httpCachePath(metaURL)));
    // 幂等：第二次既无重映射也无删除，清单不变
    const before = JSON.stringify(manifest);
    const again = dedupeEvidenceManifest(base, manifest);
    assert.deepEqual(again.replacements, []);
    assert.deepEqual(pruneDuplicateEvidence(base, manifest, again.replacements), []);
    assert.equal(JSON.stringify(manifest), before);
  } finally { fs.rmSync(base, { recursive: true, force: true }); }
});

test("pruneDuplicateEvidence：共享文件仍被另一 document 引用时不删；与新路径内容不同的副本拒绝删除", () => {
  const { base, put, doc, tree, treeURL, otherURL, manifest, a } = fixture();
  try {
    // 另一份 document 的 sourceURL 没有缓存（不会被重映射），却引用同一个包内文件：该文件必须留下
    const shared = put("provenance/packages/npm/shared/source-tree.json", tree);
    manifest.packages.push({ name: "shared", version: "1.0.0", documents: [], provenanceDocuments: [doc(shared, tree, otherURL)] });
    a.provenanceDocuments[0].path = shared;
    const { replacements } = dedupeEvidenceManifest(base, manifest);
    // a 的 source-tree 与 registry-metadata 都被重映射；shared 那份 document 的 URL 没有缓存，不动
    assert.deepEqual(replacements.map(r => r.from), [shared, "provenance/packages/npm/a-1.0.0/registry-metadata.json"]);
    // shared 仍被另一 document 引用：不删；只有不再被引用的 registry-metadata 旧副本被删
    assert.deepEqual(pruneDuplicateEvidence(base, manifest, replacements).map(posix), ["provenance/packages/npm/a-1.0.0/registry-metadata.json"]);
    assert.ok(exists(base, shared), "still referenced by another document: kept");
    // 内容与缓存不同的副本：不在 replacements 里就轮不到它；即便被误列也拒绝删除
    const tampered = put("provenance/packages/npm/tampered/source-tree.json", Buffer.from("tampered"));
    assert.throws(() => pruneDuplicateEvidence(base, manifest, [{ from: tampered, to: httpCachePath(treeURL) }]), /non-identical/);
    assert.ok(exists(base, tampered));
    assert.throws(() => pruneDuplicateEvidence(base, manifest, [{ from: "../outside.json", to: httpCachePath(treeURL) }]), /Unsafe evidence path/);
  } finally { fs.rmSync(base, { recursive: true, force: true }); }
});
