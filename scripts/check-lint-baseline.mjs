#!/usr/bin/env node
// check-lint-baseline.mjs — Biome warning 存量基线门禁（与 npm run lint 同口径：src tests scripts）。
// 为什么：存量 warning 数量庞大（三千余条），一次性清零会产生海量无关 diff；把「当前 warning
// 总数与逐文件分布」固化为基线后，lint warning 只降不升——
//   · 任一文件超过其基线计数（含新增文件出现的 warning）→ 门禁失败并直接指出净增来源文件；
//   · 总数下降 → 提示用 --update 下调基线，让清理成果固化，基线随之单调收敛。
// 用法：
//   node scripts/check-lint-baseline.mjs           # 对照基线校验（退出码见下）
//   node scripts/check-lint-baseline.mjs --update  # 以当前实测重建 scripts/lint-baseline.json
// 基线文件是 --update 生成的纯数据（无注释）：totalWarnings + 逐文件计数 files；校验时要求
// files 各值之和等于 totalWarnings，据此识别手工编辑造成的损坏。文件路径一律 POSIX 斜杠，
// 键按字典序输出，保证重复生成的内容稳定可对比。
// 退出码：0 = 未净增（含下降）；1 = 净增（打印超限文件与数量）；2 = 基线缺失/损坏；
// 3 = biome 调用失败（非零退出或输出不可解析）。
// 单测见 check-lint-baseline.test.mjs（注入假报告与临时目录，不真实调用 biome；真实调用由
// CI 前端作业的 npm run lint:baseline 全量覆盖）。
import { invokedDirectly } from './invoked-directly.mjs';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import process from 'node:process';

export class BaselineError extends Error {}

/** 仓库根：脚本固定在 scripts/ 下一层，biome.jsonc 与 node_modules 都在根上 */
const repoRoot = () => path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** 与 package.json 的 lint 脚本保持同一目标集合 */
const LINT_TARGETS = ['src', 'tests', 'scripts'];
const DEFAULT_BASELINE = path.join('scripts', 'lint-baseline.json');

const toPosix = p => p.split('\\').join('/');

/** 解析 biome lint --reporter=json 的输出：只统计 warning 级诊断，按文件聚合计数。
 *  逐文件计数之和必须等于 summary.warnings（--max-diagnostics=none 下全量列出），
 *  不一致说明 biome 输出形状变了，按失败处理而不是静默用残缺数据对照基线。 */
export function parseBiomeReport(jsonText) {
  let doc;
  try {
    doc = JSON.parse(jsonText);
  } catch (e) {
    throw new BaselineError(`biome 输出不是合法 JSON：${e.message}`);
  }
  const summaryWarnings = doc?.summary?.warnings;
  if (typeof summaryWarnings !== 'number' || !Number.isInteger(summaryWarnings) || summaryWarnings < 0) {
    throw new BaselineError('biome 输出缺少可用的 summary.warnings，无法统计 warning 总数');
  }
  // 注意用普通对象（非 null 原型），与基线文件 JSON.parse 出来的 files 保持同构，方便测试与深比较
  const files = {};
  let listed = 0;
  for (const d of Array.isArray(doc.diagnostics) ? doc.diagnostics : []) {
    if (d?.severity !== 'warning') continue;
    const file = toPosix(String(d.location?.path ?? ''));
    if (!file) continue;
    files[file] = (files[file] ?? 0) + 1;
    listed += 1;
  }
  if (listed !== summaryWarnings) {
    throw new BaselineError(`biome 诊断清单（${listed} 条 warning）与 summary.warnings（${summaryWarnings}）不一致，输出形状可能已变化`);
  }
  return { totalWarnings: summaryWarnings, files };
}

/** 校验并载入基线文档：结构、非负整数、逐文件之和与总数一致，缺一即视为损坏 */
export function parseBaselineDoc(text, source = DEFAULT_BASELINE) {
  let doc;
  try {
    doc = JSON.parse(text);
  } catch (e) {
    throw new BaselineError(`基线 ${source} 不是合法 JSON：${e.message}`);
  }
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) {
    throw new BaselineError(`基线 ${source} 结构损坏：应为含 totalWarnings 与 files 的对象`);
  }
  const total = doc.totalWarnings;
  if (typeof total !== 'number' || !Number.isInteger(total) || total < 0) {
    throw new BaselineError(`基线 ${source} 的 totalWarnings 必须是非负整数`);
  }
  const files = doc.files;
  if (!files || typeof files !== 'object' || Array.isArray(files)) {
    throw new BaselineError(`基线 ${source} 的 files 必须是「文件 → 计数」对象`);
  }
  let sum = 0;
  for (const [file, count] of Object.entries(files)) {
    if (typeof count !== 'number' || !Number.isInteger(count) || count < 0) {
      throw new BaselineError(`基线 ${source} 中 ${file} 的计数必须是非负整数`);
    }
    sum += count;
  }
  if (sum !== total) {
    throw new BaselineError(`基线 ${source} 损坏：files 之和（${sum}）与 totalWarnings（${total}）不一致，请用 --update 重建`);
  }
  return { totalWarnings: total, files };
}

/** 由实测结果构造基线文档：文件键排序，保证重复生成的内容逐字节稳定 */
export function buildBaselineDoc(current, now = new Date()) {
  const files = {};
  for (const file of Object.keys(current.files).sort()) {
    files[file] = current.files[file];
  }
  return { totalWarnings: current.totalWarnings, files, generatedAt: now.toISOString().slice(0, 10) };
}

/** 基线的规范序列化：两空格缩进 + 结尾换行，diff 友好 */
export function serializeBaseline(doc) {
  return `${JSON.stringify(doc, null, 2)}\n`;
}

/** 对照比较：按文件算增减，增与减都按增量降序（同增量按文件名），便于先看最大净增来源 */
export function compareAgainstBaseline(baseline, current) {
  const names = new Set([...Object.keys(baseline.files), ...Object.keys(current.files)]);
  const increases = [];
  const decreases = [];
  for (const file of names) {
    const base = baseline.files[file] ?? 0;
    const now = current.files[file] ?? 0;
    if (now > base) increases.push({ file, delta: now - base, baseline: base, current: now });
    else if (now < base) decreases.push({ file, delta: base - now, baseline: base, current: now });
  }
  const byDeltaDesc = (a, b) => b.delta - a.delta || a.file.localeCompare(b.file);
  increases.sort(byDeltaDesc);
  decreases.sort(byDeltaDesc);
  return {
    increases,
    decreases,
    totalBaseline: baseline.totalWarnings,
    totalCurrent: current.totalWarnings,
    totalDelta: current.totalWarnings - baseline.totalWarnings,
  };
}

/** 真实执行 biome lint（JSON 报告）：经 node 调本仓库的 biome 包装脚本，避免 Windows 上
 *  spawn npx 的 cmd 兼容问题；cwd 固定仓库根让 biome.jsonc 与目标目录口径生效 */
export function runBiomeLint({ root = repoRoot() } = {}) {
  const bin = path.join(root, 'node_modules', '@biomejs', 'biome', 'bin', 'biome');
  if (!fs.existsSync(bin)) {
    throw new BaselineError(`未找到 biome（${path.join('node_modules', '@biomejs', 'biome', 'bin', 'biome')}），请先 npm ci 安装依赖`);
  }
  return spawnSync(process.execPath, [bin, 'lint', ...LINT_TARGETS, '--max-diagnostics=none', '--reporter=json'], {
    cwd: root,
    encoding: 'utf8',
    maxBuffer: 512 * 1024 * 1024,
  });
}

/**
 * 门禁主流程。deps 仅用于单测注入；生产路径全部走默认实现。
 * 返回退出码：0 通过；1 净增；2 基线缺失/损坏；3 biome 调用失败。
 */
export function main(argv = process.argv.slice(2), deps = {}) {
  const log = deps.log ?? (line => console.log(line));
  const error = deps.error ?? (line => console.error(line));
  const now = deps.now ?? (() => new Date());
  const root = deps.root ?? repoRoot();
  const baselinePath = deps.baselinePath ?? path.join(root, DEFAULT_BASELINE);
  const runBiome = deps.runBiome ?? (() => runBiomeLint({ root }));
  const readText = deps.readText ?? (p => fs.readFileSync(p, 'utf8'));
  const writeText = deps.writeText ?? ((p, c) => fs.writeFileSync(p, c));
  const update = argv.includes('--update');

  let current;
  try {
    const result = runBiome();
    if (result.error) throw new BaselineError(`无法启动 biome：${result.error.message}`);
    if (result.status !== 0) {
      const tail = (result.stderr ?? '').trimEnd().slice(-1500);
      throw new BaselineError(`biome lint 退出码 ${result.status}（error 级问题需先修复，基线只管 warning）：\n${tail}`);
    }
    current = parseBiomeReport(result.stdout ?? '');
  } catch (e) {
    error(`Lint 基线门禁无法执行：${e.message}`);
    return 3;
  }

  if (update) {
    const doc = buildBaselineDoc(current, now());
    writeText(baselinePath, serializeBaseline(doc));
    log(`已重建基线 ${baselinePath}：warning 总数 ${doc.totalWarnings}，覆盖 ${Object.keys(doc.files).length} 个文件。`);
    return 0;
  }

  let baseline;
  try {
    baseline = parseBaselineDoc(readText(baselinePath), baselinePath);
  } catch (e) {
    error(`${e.message}\n首次建立或重建基线：node scripts/check-lint-baseline.mjs --update`);
    return 2;
  }

  const { increases, decreases, totalBaseline, totalCurrent, totalDelta } = compareAgainstBaseline(baseline, current);
  if (increases.length > 0 || totalCurrent > totalBaseline) {
    error(`Lint 基线门禁失败：warning 净增（基线 ${totalBaseline} → 当前 ${totalCurrent}，${totalDelta >= 0 ? '+' : ''}${totalDelta}）。净增来源：`);
    for (const inc of increases) {
      error(`  ${inc.file}：基线 ${inc.baseline} → 当前 ${inc.current}（+${inc.delta}）`);
    }
    error('请修复新增 warning；确属规则误报时按 biome.jsonc 的单文件豁免流程处理。禁止直接上调基线。');
    return 1;
  }

  log(`Lint 基线通过：warning ${totalBaseline} → ${totalCurrent}，未净增。`);
  if (decreases.length > 0) {
    const sample = decreases.slice(0, 5).map(d => `${d.file}（-${d.delta}）`).join('、');
    const more = decreases.length > 5 ? ` 等 ${decreases.length} 个文件` : '';
    log(`检测到 ${sample}${more} 的 warning 少于基线，可运行 node scripts/check-lint-baseline.mjs --update 下调基线固化清理成果。`);
  }
  return 0;
}

if (invokedDirectly(process.argv[1], import.meta.url)) process.exitCode = main();
