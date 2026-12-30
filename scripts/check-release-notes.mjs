#!/usr/bin/env node
// 发布说明格式守卫：拦截「内部草稿内容流入公开 Release」这类人肉失误。
// 用法：node scripts/check-release-notes.mjs <notes.md> [--allow-draft]
//   默认严格模式（发布前必跑）：结构规则 + 草稿占位词（待授权 / 草稿 / 回填 / 尚未产生 / TODO / TBD）
//     + 下载表每一行 SHA-256 列必须为 64 位小写十六进制（只取 GitHub 资产 digest）。
//   --allow-draft：仅用于本地草稿预检——跳过占位词与哈希校验；结构规则照常生效。
//     定稿后必须去掉该参数再跑一次并通过。
//   内部编号 / 内部路径 / 工具名（与 pre-push 提交信息禁词同口径）始终生效，--allow-draft 也不跳过。
// 规则来源仓库发布版式规范（§5）。CI 不跑（发布说明文稿不入库）；发布前本地必跑。
import fs from 'node:fs';
import { invokedDirectly } from './invoked-directly.mjs';

const INTERNAL_TOKENS = [
  ['REQ-<编号>', /REQ-[0-9]+/], ['AC-<n>', /AC-[0-9]+/], ['T0nn', /T0[0-9]{2}/], ['US<n>', /US[0-9]+/],
  ['FR-nnn', /FR-[0-9]{3}/], ['SC-00n', /SC-00[0-9]/], ['Fnnn-nn', /F[0-9]{3}-[0-9]{2}/],
  // 「批 n」只在独立出现时才是内部批次号；紧跟在汉字后面的「首批 1,000」「分批 2 次」是正常表述，不算
  ['批 n', /(?<![\u4e00-\u9fff])批 ?[0-9]/],
  ['nnn 规则', /[0-9]{3} 规则/],
  ['PIVOTAL', /PIVOTAL/], ['归线', /归线/], ['polaris', /polaris/], ['AGENTS.md', /AGENTS\.md/],
  ['docs/tmp/', /docs\/tmp\//], ['docs/pivotal', /docs\/pivotal/], ['docs/changes/', /docs\/changes\//],
  ['.specify', /\.specify/], ['specs/', /specs\//], ['.agents', /\.agents/],
];

function stripCodeOrLink(cell) {
  let s = String(cell ?? '').trim();
  const link = /^\[([^\]]+)\]\([^)]+\)$/.exec(s);
  if (link) s = link[1].trim();
  return s.replace(/^`|`$/g, '').trim();
}

/**
 * 解析发布说明中「## 下载」章节的 Markdown 表格数据行。
 * 返回数组每项为 `{ line, platform, name, sha256, cells }`（不含表头与分隔行）。
 */
export function parseDownloadTable(text) {
  const lines = String(text ?? '').split(/\r?\n/);
  const start = lines.indexOf('## 下载');
  if (start < 0) return [];
  const table = [];
  for (let i = start + 1; i < lines.length && !/^##\s/.test(lines[i]); i++) {
    if (/^\s*\|/.test(lines[i])) {
      table.push({
        line: i + 1,
        cells: lines[i].trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map(c => c.trim()),
      });
    }
  }
  const rows = table.filter(r => !r.cells.every(c => /^:?-{3,}:?$/.test(c)) && !r.cells.includes('SHA-256'));
  return rows.map(row => ({
    line: row.line,
    platform: (row.cells[0] ?? '').trim(),
    name: stripCodeOrLink(row.cells.length >= 3 ? row.cells[row.cells.length - 2] : row.cells[0]),
    sha256: stripCodeOrLink(row.cells[row.cells.length - 1]),
    cells: row.cells,
  }));
}

export function checkReleaseNotesText(text, { allowDraft = false } = {}) {
  const lines = String(text ?? '').split(/\r?\n/);
  const errors = [];
  // 1) 正文不得含 H1（标题由 GitHub Release 标题头承担，正文直接从一句话简介开始）
  if (lines.some(l => /^#\s/.test(l))) errors.push('正文含有 H1（# ）标题行——标题由 Release 标题头承担，正文不重复标题');
  // 2) 第一段非空行必须直接是简介，不得是标题或括号备注
  const first = lines.find(l => l.trim());
  if (!first || first.trim().startsWith('#') || first.trim().startsWith('（')) errors.push('正文第一行必须是产品一句话简介（不得是标题/括号内部备注）');
  // 3) 固定章节齐全
  for (const section of ['## 下载', '## 测试状态', '## 构建说明', '## 本版亮点', '## 验证'])
    if (!lines.includes(section)) errors.push(`缺少固定章节「${section}」`);
  // 4) 内部工作语言禁入公开正文
  const banned = [/发布草案/, /lead 拟/, /待补/, /发布须等/, /留档/, /安静窗口/, /远程会话/, /虚拟屏/, /物理本地/, /AweSun/, /runner/, /所有者决定/, /试用记录按流程/];
  for (const re of banned) { const m = text.match(re); if (m) errors.push(`正文含内部工作标记「${m[0]}」`); }
  // 6) 必须给 CHANGELOG 挂可点击链接（v1.0.2 曾漏挂）
  if (!/\[CHANGELOG\]\(https:\/\/[^\s)]+\)/.test(text)) errors.push('缺少指向 CHANGELOG 的可点击链接');
  // 6b) 内部编号 / 内部路径 / 工具名：与 pre-push 钩子的提交信息禁词同口径（AGENTS §8），始终生效
  for (const [label, re] of INTERNAL_TOKENS) {
    const m = text.match(re);
    if (m) errors.push(`正文含内部编号/内部路径/工具名「${m[0]}」（${label}）——公开 Release 不得出现，改写成面向使用者的表述`);
  }
  // 以下 5) 7) 8) 为占位符/哈希规则：默认严格模式生效；--allow-draft（本地草稿预检）跳过。
  if (!allowDraft) {
    // 5) 下载表哈希不得留占位
    if (/（以上传资产|（同上）|（发布时回填/.test(text)) errors.push('下载表仍含哈希占位符——必须回填实际上传资产 digest');
    // 7) 草稿占位词：中文按字面匹配，英文 TODO / TBD 按整词匹配（小写普通单词不误伤）。
    const sectionLines = (heading) => {
      const start = lines.indexOf(heading);
      const set = new Set();
      for (let i = start; start >= 0 && i < lines.length && (i === start || !/^##\s/.test(lines[i])); i++) set.add(i);
      return set;
    };
    const highlight = sectionLines('## 本版亮点');
    const DRAFT_MARKER = /[（([【`「]草稿[）)\]】`」]|^\s*(?:>\s*(?:\*\*|__|~~)?|(?:[-*+]\s*)?(?:\*\*|__|~~))草稿/;
    for (const word of ['待授权', '草稿', '回填', '尚未产生', 'TODO', 'TBD']) {
      const re = /^[A-Za-z]+$/.test(word) ? new RegExp(`\\b${word}\\b`) : new RegExp(word);
      const hits = lines.map((l, i) => ((word === '草稿' && highlight.has(i) ? DRAFT_MARKER.test(l) : re.test(l)) ? i + 1 : 0)).filter(Boolean);
      if (hits.length) errors.push(`正文含草稿占位词「${word}」（第 ${hits.join(', ')} 行）——定稿前须清除；仅本地草稿预检可加 --allow-draft`);
    }
    // 8) 下载表每一数据行的 SHA-256 列（最后一列，允许反引号包裹）必须为 64 位小写十六进制；表头与分隔行不计
    if (lines.includes('## 下载')) {
      const rows = parseDownloadTable(text);
      if (!rows.length) errors.push('下载表没有任何附件行——每个附件一行（平台 × 文件名 × SHA-256）');
      for (const row of rows) {
        if (!/^[0-9a-f]{64}$/.test(row.sha256)) {
          errors.push(`下载表第 ${row.line} 行的 SHA-256 列不是 64 位小写十六进制（当前为「${row.sha256 || '空'}」）——只取 GitHub 资产 digest；仅本地草稿预检可加 --allow-draft`);
        }
      }
    }
  }
  return errors;
}

function main(argv = process.argv.slice(2)) {
  const allowDraft = argv.includes('--allow-draft');
  const positional = argv.filter(a => !a.startsWith('--'));
  const unknown = argv.filter(a => a.startsWith('--') && a !== '--allow-draft');
  const usage = '用法: node scripts/check-release-notes.mjs <notes.md> [--allow-draft]';
  if (unknown.length || positional.length !== 1) {
    console.error(usage);
    if (unknown.length) console.error(`未知参数: ${unknown.join(' ')}`);
    return 2;
  }
  const file = positional[0];
  if (!fs.existsSync(file)) { console.error(usage); return 2; }
  const text = fs.readFileSync(file, 'utf8');
  const errors = checkReleaseNotesText(text, { allowDraft });
  if (errors.length) {
    console.error('发布说明未通过格式守卫：');
    for (const e of errors) console.error('  - ' + e);
    return 1;
  }
  console.log(allowDraft
    ? '发布说明格式守卫通过（草稿预检 --allow-draft）：结构规则全部满足；草稿占位词与下载表 SHA-256 校验已跳过——定稿后必须去掉 --allow-draft 再跑一次。'
    : '发布说明格式守卫通过（严格模式）：无 H1、简介开头、章节齐全、无内部标记、无草稿占位词、下载表 SHA-256 均为 64 位小写十六进制、CHANGELOG 链接就位。');
  return 0;
}

if (invokedDirectly(process.argv[1], import.meta.url)) {
  process.exit(main(process.argv.slice(2)));
}
