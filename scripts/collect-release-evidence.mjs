// node scripts/collect-release-evidence.mjs [manifest.json] [--tier=patch|major] [kind=report.json ...]
//   没给清单路径时读写工作目录里的 phase1/build-manifest.json（工作目录见 work-dir.mjs）。
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readJson, writeJson, sourceSnapshot, sameProductSource } from './build-provenance.mjs';
import { fileEvidence, releaseAcceptance, RELEASE_CHECKS } from './release-acceptance.mjs';
import { workDir } from './work-dir.mjs';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const rawArgs = process.argv.slice(2);
let tierArg = null;
const positional = [];
for (const arg of rawArgs) {
  if (arg.startsWith('--tier=')) tierArg = arg.slice('--tier='.length);
  else positional.push(arg);
}
if (tierArg && tierArg !== 'patch' && tierArg !== 'major') throw new Error('Invalid --tier: ' + tierArg);
const hasManifestArg = positional[0] && !positional[0].includes('=');
const manifestPath = hasManifestArg ? path.resolve(positional[0]) : workDir('phase1', 'build-manifest.json');
const evidenceArgs = hasManifestArg ? positional.slice(1) : positional;
const manifest = readJson(manifestPath);
if (!sameProductSource(sourceSnapshot(root), manifest.sourceBefore)) throw new Error('Candidate belongs to different product source');
const updatedManifest = tierArg ? { ...manifest, releaseTier: tierArg } : manifest;
const records = { ...manifest.evidence };
for (const input of evidenceArgs) {
  const [kind, ...parts] = input.split('=');
  if (!RELEASE_CHECKS.includes(kind) || parts.length === 0) throw new Error('Invalid evidence argument: ' + input);
  records[kind] = fileEvidence(root, path.resolve(parts.join('=')));
}
const acceptance = releaseAcceptance(root, updatedManifest, records);
writeJson(manifestPath, { ...updatedManifest, evidence: records, acceptance, releaseReady: acceptance.releaseReady });
console.log(JSON.stringify(acceptance, null, 2));
