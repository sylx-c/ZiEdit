// check-lint-baseline.mjs 的解析、比较与门禁单测：注入假 biome 报告与临时目录基线文件，
// 不真实调用 biome（真实调用由 CI 前端作业的 npm run lint:baseline 全量覆盖）。
// 历史缺陷的防回归：报告里混有 info 级诊断时不得计入 warning；Windows 反斜杠路径必须
// 归一化为 POSIX 斜杠再对基线；基线 files 之和与总数不一致时必须判损坏而非静默放行。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  BaselineError,
  buildBaselineDoc,
  compareAgainstBaseline,
  main,
  parseBaselineDoc,
  parseBiomeReport,
  serializeBaseline,
} from './check-lint-baseline.mjs';

const tempRoot = () => fs.mkdtempSync(path.join(os.tmpdir(), 'ziedit-lint-baseline-'));

/** 构造 biome --reporter=json 形状的报告文本；summary.warnings 按条目实算，可用 totalOverride 覆盖以模拟形状漂移 */
const biomeReport = (entries, totalOverride) => JSON.stringify({
  summary: { warnings: totalOverride ?? entries.filter(e => e.severity === 'warning').length },
  diagnostics: entries.map(e => ({ severity: e.severity, location: { path: e.path } })),
});

const warn = (p, n = 1) => Array.from({ length: n }, () => ({ severity: 'warning', path: p }));
const info = p => ({ severity: 'info', path: p });

/** 组装 main 的注入依赖：捕获 log / error 输出，runBiome 返回给定报告文本 */
const depsWith = ({ reportText, status = 0, stderr = '', baselinePath, readText, writeText, now } = {}, captured = { log: [], error: [] }) => ({
  baselinePath,
  readText,
  writeText,
  now,
  runBiome: () => (status === 0 ? { status, stdout: reportText } : { status, stderr }),
  log: line => captured.log.push(line),
  error: line => captured.error.push(line),
  captured,
});

const BASE_REPORT = biomeReport([...warn('src/a.ts', 3), ...warn('src/deep/b.ts', 2), ...warn('scripts/c.mjs', 1), info('src/a.ts')]);
const BASE_DOC_TEXT = serializeBaseline(buildBaselineDoc(parseBiomeReport(BASE_REPORT)));

test('parseBiomeReport 只统计 warning 级诊断并按 POSIX 路径聚合（反斜杠归一化）', () => {
  const r = parseBiomeReport(BASE_REPORT);
  assert.equal(r.totalWarnings, 6);
  assert.deepEqual(r.files, { 'src/a.ts': 3, 'src/deep/b.ts': 2, 'scripts/c.mjs': 1 });
});

test('parseBiomeReport 拒绝非法 JSON、缺 summary、以及清单与总数不一致的报告', () => {
  assert.throws(() => parseBiomeReport('not json'), BaselineError);
  assert.throws(() => parseBiomeReport('{"diagnostics":[]}'), BaselineError);
  // 形状漂移：summary 声称 6 条 warning，实际只列出 5 条
  const truncated = JSON.parse(BASE_REPORT);
  assert.throws(
    () => parseBiomeReport(JSON.stringify({ summary: { warnings: 6 }, diagnostics: truncated.diagnostics.slice(0, 5) })),
    BaselineError,
  );
});

test('parseBaselineDoc 校验结构与和值一致性，损坏时给出可定位的错误', () => {
  const doc = parseBaselineDoc(BASE_DOC_TEXT, 'scripts/lint-baseline.json');
  assert.equal(doc.totalWarnings, 6);

  assert.throws(() => parseBaselineDoc('{oops', 'b.json'), /不是合法 JSON/);
  assert.throws(() => parseBaselineDoc('[]', 'b.json'), /结构损坏/);
  assert.throws(() => parseBaselineDoc('{"files":{}}', 'b.json'), /totalWarnings/);
  assert.throws(() => parseBaselineDoc('{"totalWarnings":6}', 'b.json'), /files/);
  assert.throws(() => parseBaselineDoc('{"totalWarnings":6,"files":{"a.ts":-1,"b.ts":7}}', 'b.json'), /非负整数/);
  // 手改一半：和值对不上即判损坏，防止基线被静默放宽
  assert.throws(() => parseBaselineDoc('{"totalWarnings":9,"files":{"a.ts":3,"b.ts":2}}', 'b.json'), /不一致.*--update/);
});

test('buildBaselineDoc + serializeBaseline 输出稳定：键排序、两空格缩进、结尾换行', () => {
  const shuffled = { totalWarnings: 3, files: { 'z.ts': 1, 'a/deep.ts': 2 } };
  const a = serializeBaseline(buildBaselineDoc(shuffled));
  const b = serializeBaseline(buildBaselineDoc({ files: { 'a/deep.ts': 2, 'z.ts': 1 }, totalWarnings: 3 }));
  assert.equal(a, b);
  assert.ok(a.endsWith('\n'));
  assert.ok(a.indexOf('"a/deep.ts"') < a.indexOf('"z.ts"'));
  assert.match(a, /"totalWarnings": 3/);
});

test('compareAgainstBaseline 分类增减并按增量降序排列', () => {
  const baseline = { totalWarnings: 7, files: { 'a.ts': 3, 'b.ts': 2, 'gone.ts': 2 } };
  const current = { totalWarnings: 6, files: { 'a.ts': 5, 'b.ts': 1, 'new.ts': 2 } };
  const r = compareAgainstBaseline(baseline, current);
  assert.deepEqual(r.increases.map(x => x.file), ['a.ts', 'new.ts']);
  assert.deepEqual(r.increases.map(x => x.delta), [2, 2]);
  assert.deepEqual(r.decreases.map(x => x.file), ['gone.ts', 'b.ts']);
  assert.equal(r.totalDelta, -1);
});

test('未净增（总数持平）→ 退出码 0，无下调提示', () => {
  const d = depsWith({ reportText: BASE_REPORT });
  const code = main([], { ...d, baselinePath: 'unused', readText: () => BASE_DOC_TEXT });
  assert.equal(code, 0);
  assert.match(d.captured.log.join('\n'), /未净增/);
  assert.ok(!d.captured.log.join('\n').includes('下调基线'));
});

test('总数下降 → 通过并提示可下调基线（点出受益文件）', () => {
  const current = biomeReport([...warn('src/a.ts', 1), ...warn('src/deep/b.ts', 2), ...warn('scripts/c.mjs', 1)]);
  const d = depsWith({ reportText: current });
  const code = main([], { ...d, baselinePath: 'unused', readText: () => BASE_DOC_TEXT });
  assert.equal(code, 0);
  const out = d.captured.log.join('\n');
  assert.match(out, /5 → 6|基线通过/);
  assert.match(out, /下调基线/);
  assert.match(out, /src\/a\.ts/);
});

test('净增失败 → 退出码 1，逐文件指出基线与当前计数，按增量降序', () => {
  const increased = biomeReport([...warn('src/a.ts', 6), ...warn('src/deep/b.ts', 2), ...warn('scripts/c.mjs', 1), ...warn('src/new.ts', 2)]);
  const d = depsWith({ reportText: increased });
  const code = main([], { ...d, baselinePath: 'unused', readText: () => BASE_DOC_TEXT });
  assert.equal(code, 1);
  const out = d.captured.error.join('\n');
  assert.match(out, /净增（基线 6 → 当前 11，\+5）/);
  assert.match(out, /src\/a\.ts：基线 3 → 当前 6（\+3）/);
  assert.match(out, /src\/new\.ts：基线 0 → 当前 2（\+2）/);
  assert.ok(out.indexOf('src/a.ts') < out.indexOf('src/new.ts'), '增量大的文件排在前面');
  assert.match(out, /禁止直接上调基线/);
});

test('基线缺失 → 退出码 2，提示 --update 重建', () => {
  const dir = tempRoot();
  const missing = path.join(dir, 'no-such.json');
  const d = depsWith({ reportText: BASE_REPORT });
  const code = main([], { ...d, baselinePath: missing });
  assert.equal(code, 2);
  const out = d.captured.error.join('\n');
  assert.match(out, /no-such\.json/);
  assert.match(out, /--update/);
});

test('基线损坏（非法 JSON / 和值不一致）→ 退出码 2', () => {
  const dir = tempRoot();
  const corrupt = path.join(dir, 'lint-baseline.json');
  fs.writeFileSync(corrupt, '{"totalWarnings":6,"files":{');
  const d = depsWith({ reportText: BASE_REPORT });
  const code = main([], { ...d, baselinePath: corrupt });
  assert.equal(code, 2);
  assert.match(d.captured.error.join('\n'), /损坏|不是合法 JSON/);
});

test('biome 调用失败 → 退出码 3，透出退出码与 stderr 尾部', () => {
  const d = depsWith({ status: 1, stderr: 'parse error boom' });
  const code = main([], { ...d, baselinePath: 'unused', readText: () => BASE_DOC_TEXT });
  assert.equal(code, 3);
  const out = d.captured.error.join('\n');
  assert.match(out, /退出码 1/);
  assert.match(out, /parse error boom/);
});

test('--update 以当前实测写出规范基线，且写出的基线可直接过门禁', () => {
  const dir = tempRoot();
  const baselinePath = path.join(dir, 'lint-baseline.json');
  const now = () => new Date('2026-12-13T08:00:00Z');
  const d = depsWith({ reportText: BASE_REPORT, now });
  const code = main(['--update'], { ...d, baselinePath });
  assert.equal(code, 0);
  assert.match(d.captured.log.join('\n'), /warning 总数 6/);

  const written = fs.readFileSync(baselinePath, 'utf8');
  assert.equal(written, serializeBaseline(buildBaselineDoc(parseBiomeReport(BASE_REPORT), now())));
  assert.match(written, /"generatedAt": "2026-12-13"/);

  // 再跑一次门禁：读真实写出的文件（走默认 readText），应通过
  const d2 = depsWith({ reportText: BASE_REPORT });
  assert.equal(main([], { ...d2, baselinePath }), 0);
});
