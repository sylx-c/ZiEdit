import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { mergeResumedResults, resetGateState, shouldCleanProfileOnRetry } from '../tests/gates/gate-state.mjs';

test('矩阵补跑前清不清浏览器 profile：冷轮清、热轮保留（清掉就成了冷启动，不再是热语义）；直接跑矩阵照旧清；不带 profile 的子门禁不清', () => {
  assert.equal(shouldCleanProfileOnRetry('markdown-cold', 'gate-md-surfaces.mjs'), true);
  assert.equal(shouldCleanProfileOnRetry('markdown-warm', 'gate-md-surfaces.mjs'), false);
  assert.equal(shouldCleanProfileOnRetry('', 'gate-md-surfaces.mjs'), true);
  assert.equal(shouldCleanProfileOnRetry('markdown-cold', 'gate-md-window.mjs'), false);
  assert.equal(shouldCleanProfileOnRetry('markdown-warm', 'gate-md-window-editing.mjs'), false);
});

test('矩阵补跑途中落盘不丢上一轮已 PASS 的子项；没轮到的按原顺序跟在本轮已处理的后面，已处理与上一轮没通过的不重复', () => {
  const item = (name, verdict, before = false) => ({ name, verdict, ...(before ? { before: true } : {}) });
  const prior = [item('mixed-100k', true), item('dense-500k', false), item('window', true), item('plain-1m', true, true)];
  const passKeys = new Set(['mixed-100k', 'window', 'before:plain-1m']); // dense-500k 上一轮没过：不在其中
  // 刚处理完第一个要重跑的子项（dense-500k）就被打断：已 PASS 的 mixed-100k 已按缓存写入，window 与 before 轮的 plain-1m 还没轮到
  const processed = [item('mixed-100k', true), item('dense-500k', true)];
  assert.deepEqual(mergeResumedResults(processed, prior, passKeys).map(result => [result.name, result.before ?? false]),
    [['mixed-100k', false], ['dense-500k', false], ['window', false], ['plain-1m', true]]);
  // 全部跑完时与只写本轮结果相同
  const all = [...processed, item('window', true), item('plain-1m', true, true)];
  assert.deepEqual(mergeResumedResults(all, prior, passKeys), all);
  // 同名不同轮（before 轮与正式轮）互不混淆
  assert.deepEqual(mergeResumedResults([item('plain-1m', true)], [item('plain-1m', true, true)], new Set(['before:plain-1m'])).map(result => result.before ?? false), [false, true]);
  // 没有上一轮（非补跑）
  assert.deepEqual(mergeResumedResults(processed, undefined, new Set()), processed);
});

test('门禁重置拒绝生产标识，保留旧数据并隔离每轮快照', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ziedit-gate-state-'));
  try {
    assert.throws(() => resetGateState('dev.ziedit.app', root, root));
    assert.deepEqual(fs.readdirSync(root), []);
    const id = 'dev.ziedit.gates.r0123456789ab';
    const first = resetGateState(id, path.join(root, 'run'), root);
    fs.writeFileSync(path.join(first.directory, 'session.json'), '{"old":true}');
    const second = resetGateState(id, path.join(root, 'run'), root);
    assert.notEqual(first.settings.snapshotDir, second.settings.snapshotDir);
    assert.equal(fs.readFileSync(path.join(second.history, 'session.json'), 'utf8'), '{"old":true}');
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(second.directory, 'session.json'))).tabs, []);
  } finally { fs.rmSync(root, { recursive: true }); }
});
