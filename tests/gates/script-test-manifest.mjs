import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

/** Return the single sorted inventory shared by local verification and CI. */
export function discoverScriptTests(repoRoot = REPO_ROOT) {
  const scriptsDir = path.join(repoRoot, 'scripts');
  let entries;
  try {
    entries = fs.readdirSync(scriptsDir, { withFileTypes: true });
  } catch (error) {
    return { paths: [], source: 'dynamic-discovery', parityStatus: 'unreadable', error: String(error) };
  }
  const paths = entries
    .filter(entry => entry.isFile() && entry.name.endsWith('.test.mjs'))
    .map(entry => `scripts/${entry.name}`)
    .sort((a, b) => a.localeCompare(b));
  const duplicates = paths.filter((item, index) => paths.indexOf(item) !== index);
  return {
    paths,
    source: 'dynamic-discovery',
    parityStatus: duplicates.length ? 'duplicate' : 'matched',
    ...(duplicates.length ? { duplicates } : {}),
  };
}

export function getScriptTestManifest(repoRoot = REPO_ROOT) {
  return discoverScriptTests(repoRoot);
}

export function assertScriptTestManifest(repoRoot = REPO_ROOT) {
  const manifest = discoverScriptTests(repoRoot);
  if (manifest.parityStatus !== 'matched') {
    const detail = 'error' in manifest ? manifest.error : ('duplicates' in manifest ? manifest.duplicates.join(', ') : '');
    throw new Error(`Script test inventory ${manifest.parityStatus}: ${detail}`.trim());
  }
  return manifest;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const manifest = discoverScriptTests();
  console.log(JSON.stringify({
    paths: manifest.paths,
    source: manifest.source,
    parityStatus: manifest.parityStatus,
  }, null, 2));
  if (manifest.parityStatus !== 'matched') process.exitCode = 1;
}
