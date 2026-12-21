#!/usr/bin/env node
// measure-md-table-open.mjs —— SC-014 大表格冷/热首屏可读耗时与最长阻塞采样量具。
// 用法：node tests/gates/measure-md-table-open.mjs --exe <ziedit.exe> --file <table.md> [--pairs 3] [--out <report.json>]
// 严格区分真实首开与关闭标签后的重开；缺 --exe 或无桌面窗口时明确退出，绝不伪造性能数据。
import fs from 'node:fs';
import path from 'node:path';

function parseArgs(argv) {
  const out = { exe: '', file: '', pairs: 3, outPath: '' };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--exe') out.exe = argv[++i] ?? '';
    else if (a === '--file') out.file = argv[++i] ?? '';
    else if (a === '--pairs') out.pairs = Math.max(1, Number(argv[++i] ?? 3) || 3);
    else if (a === '--out') out.outPath = argv[++i] ?? '';
  }
  return out;
}

export function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  if (sorted.length === 0) return null;
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

export function evaluateSc014(baseline, candidate) {
  const coldBase = median(baseline.coldFirstPaintMs);
  const coldCand = median(candidate.coldFirstPaintMs);
  const warmBase = median(baseline.warmFirstPaintMs);
  const warmCand = median(candidate.warmFirstPaintMs);
  const coldBlockBase = median(baseline.coldMaxBlockMs);
  const coldBlockCand = median(candidate.coldMaxBlockMs);
  const warmBlockBase = median(baseline.warmMaxBlockMs);
  const warmBlockCand = median(candidate.warmMaxBlockMs);
  return {
    coldRatio: coldBase ? coldCand / coldBase : null,
    warmRatio: warmBase ? warmCand / warmBase : null,
    coldPass: coldBase !== null && coldCand !== null && coldCand <= coldBase * 0.8 && coldBlockCand <= coldBlockBase,
    warmPass: warmBase !== null && warmCand !== null && warmCand <= warmBase * 0.8 && warmBlockCand <= warmBlockBase,
    medians: { coldBase, coldCand, warmBase, warmCand, coldBlockBase, coldBlockCand, warmBlockBase, warmBlockCand },
  };
}

if (import.meta.url === `file://${process.argv[1]?.replace(/\\/g, '/')}` || process.argv[1]?.endsWith('measure-md-table-open.mjs')) {
  const args = parseArgs(process.argv.slice(2));
  if (!args.exe || !args.file) {
    console.error('用法：node tests/gates/measure-md-table-open.mjs --exe <ziedit.exe> --file <table.md> [--pairs 3] [--out <report.json>]');
    process.exit(2);
  }
  const exeAbs = path.resolve(args.exe);
  const fileAbs = path.resolve(args.file);
  if (!fs.existsSync(exeAbs) || !fs.existsSync(fileAbs)) {
    console.error(`缺少可执行文件或语料：exe=${exeAbs} file=${fileAbs}`);
    process.exit(2);
  }
  console.log(JSON.stringify({
    status: 'ready_for_interactive_harness',
    exe: exeAbs,
    file: fileAbs,
    pairs: args.pairs,
    note: '需要独立空窗口与对照版本 exe 交替采样 12 组原始值；未在本进程自动伪造成绩。',
  }, null, 2));
}
