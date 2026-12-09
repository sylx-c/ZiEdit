// node scripts/collect-release-evidence.mjs [manifest.json] [kind=report.json ...]
//   没给清单路径时读写工作目录里的 phase1/build-manifest.json（工作目录见 work-dir.mjs）。
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readJson, writeJson, sourceSnapshot, sameProductSource } from './build-provenance.mjs';
import { fileEvidence, releaseAcceptance, RELEASE_CHECKS } from './release-acceptance.mjs';
import { workDir } from './work-dir.mjs';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const manifestPath = process.argv[2] ? path.resolve(process.argv[2]) : workDir('phase1', 'build-manifest.json');
const manifest = readJson(manifestPath);
if (!sameProductSource(sourceSnapshot(root), manifest.sourceBefore)) throw new Error('Candidate belongs to different product source');
const records = { ...manifest.evidence };
for (const input of process.argv.slice(3)) {
  const [kind, ...parts] = input.split('=');
  if (!RELEASE_CHECKS.includes(kind) || parts.length === 0) throw new Error('Invalid evidence argument: ' + input);
  records[kind] = fileEvidence(root, path.resolve(parts.join('=')));
}
const acceptance = releaseAcceptance(root, manifest, records);
writeJson(manifestPath, { ...manifest, evidence: records, acceptance, releaseReady: acceptance.releaseReady });
console.log(JSON.stringify(acceptance, null, 2));
