import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

const reviews = JSON.parse(readFileSync(new URL('./asset-generator-history.json', import.meta.url), 'utf8'));
const digest = bytes => createHash('sha256').update(bytes).digest('hex');

// 旧回执标识实际生成素材的版本。仅对已复核的脚本差异，离线还原并核对当时的完整字节。
// 新生成的材料仍必须记录实际运行的脚本。任何未复核的漂移都需重新采集或审查。
export function verifyGenerator(path, bytes, recorded) {
  const current = { path, bytes: bytes.length, sha256: digest(bytes) };
  if (recorded.sha256 === current.sha256) {
    assert.deepEqual(recorded, current, 'Generator record differs from current script');
    return current;
  }
  const review = reviews[path];
  assert(review && current.sha256 === review.currentSha256, 'Unreviewed generator change: ' + path);
  let original = bytes.toString('utf8');
  for (const { before, after } of review.changes) {
    assert(after && original.split(after).length === 2, 'Ambiguous generator change: ' + path);
    original = original.replace(after, () => before);
  }
  const historical = { path, bytes: Buffer.byteLength(original), sha256: digest(original) };
  assert.equal(historical.sha256, review.originalSha256, 'Archived generator differs: ' + path);
  assert.deepEqual(recorded, historical, 'Generator record differs from reviewed script');
  return historical;
}
