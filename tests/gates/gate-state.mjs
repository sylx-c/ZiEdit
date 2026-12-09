import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { assertInside, writeJson } from '../../scripts/build-provenance.mjs';

/** 每项门禁从空会话和相同设置开始；仅操作隔离标识的数据，旧数据留作证据。 */
export function resetGateState(identifier, runDir, appData = process.env.APPDATA) {
  if (!/^dev\.ziedit\.gates\.r[0-9a-f]{12}$/.test(identifier) || !appData) throw new Error('Not an isolated Windows gate application');
  const directory = path.join(appData, identifier);
  assertInside(appData, directory);
  const history = path.join(runDir, 'state-history', crypto.randomUUID());
  fs.mkdirSync(directory, { recursive: true }); fs.mkdirSync(history, { recursive: true });
  for (const name of ['session.json', 'settings.json', 'recent.json']) {
    const file = path.join(directory, name);
    if (fs.existsSync(file)) fs.copyFileSync(file, path.join(history, name));
  }
  const settings = { mdDefaultMode: 'preview', readOnlyMode: false, autoSaveSec: 0,
    snapshotDir: path.join(history, 'snapshots'), language: 'zh-CN' };
  writeJson(path.join(directory, 'session.json'), { tabs: [], activeIndex: -1 });
  writeJson(path.join(directory, 'settings.json'), settings);
  writeJson(path.join(directory, 'recent.json'), []);
  return { directory, history, settings };
}

const resumedKey = item => `${item.before ? 'before:' : ''}${item.name}`;

/**
 * 补跑途中的落盘内容：本轮已处理的子项 + 上一轮已 PASS、本轮还没轮到的子项（保持上一轮的顺序）。
 * 只写「本轮已处理」的话，补跑一旦被打断（Ctrl+C、休眠、崩溃），磁盘上会丢掉其后所有已 PASS 的记录，
 * 下一次 --resume 全部重跑。上一轮没通过、或 EXE 已换的子项不在 priorPassKeys 里，照旧重跑。
 */
export function mergeResumedResults(processed, priorResults, priorPassKeys) {
  const done = new Set(processed.map(resumedKey));
  return [...processed, ...(priorResults ?? []).filter(item => priorPassKeys.has(resumedKey(item)) && !done.has(resumedKey(item)))];
}

/**
 * 矩阵补跑某个子项前要不要清掉它的浏览器 profile。冷轮（markdown-cold）清：与首次运行同一套干净 profile 的语义；
 * 热轮（markdown-warm）必须保留——热轮补的是「热」子项，清掉就变成冷启动，计时类判据更容易再挂，结果也不再是热语义
 * （报告里把它记成 retriedWarmProfile）。直接跑矩阵（没标冷热）时照旧清：那是开发者手动重试，先排除 profile 损坏。
 */
export function shouldCleanProfileOnRetry(kind, script) {
  if (script !== 'gate-md-surfaces.mjs') return false;
  return kind !== 'markdown-warm';
}
