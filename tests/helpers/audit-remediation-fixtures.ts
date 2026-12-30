/**
 * ZiEdit v1.0.4 全方位整改自有合成测试语料生成辅助模块。
 * 100% 原创合成文本，零第三方受版权保护素材，供单元、集成与安全边界回归测试共用。
 */

export interface PunctuationEmphasisCase {
  readonly id: string;
  readonly markdown: string;
  readonly expectedSubstring: string;
  readonly forbiddenTags: readonly string[];
}

/** 20 种中英文标点邻接强调样本。 */
export const PUNCTUATION_EMPHASIS_CASES: readonly PunctuationEmphasisCase[] = [
  { id: 'zh-colon-bold', markdown: '**注意：**请先核对路径。', expectedSubstring: '**注意：**', forbiddenTags: ['<strong'] },
  { id: 'zh-quote-bold', markdown: '**“核心结论”**已通过复核。', expectedSubstring: '**“核心结论”**', forbiddenTags: ['<strong'] },
  { id: 'zh-book-bold', markdown: '**《操作说明》**放在根目录。', expectedSubstring: '**《操作说明》**', forbiddenTags: ['<strong'] },
  { id: 'zh-paren-bold', markdown: '**（第一阶段）**完成。', expectedSubstring: '**（第一阶段）**', forbiddenTags: ['<strong'] },
  { id: 'zh-exclaim-italic', markdown: '*重要！*不要跳过步骤。', expectedSubstring: '*重要！*', forbiddenTags: ['<em'] },
  { id: 'zh-question-italic', markdown: '*真的吗？*需要实测。', expectedSubstring: '*真的吗？*', forbiddenTags: ['<em'] },
  { id: 'zh-comma-bold', markdown: '先检查**输入，输出**两端。', expectedSubstring: '**输入，输出**', forbiddenTags: ['<strong'] },
  { id: 'zh-period-bold', markdown: '结论是**全部通过。**', expectedSubstring: '**全部通过。**', forbiddenTags: ['<strong'] },
  { id: 'en-colon-bold', markdown: '**Note:** verify before saving.', expectedSubstring: '**Note:**', forbiddenTags: ['<strong'] },
  { id: 'en-quote-bold', markdown: '**"Final Build"** passed.', expectedSubstring: '**"Final Build"**', forbiddenTags: ['<strong'] },
  { id: 'en-paren-bold', markdown: '**(Optional)** skip when empty.', expectedSubstring: '**(Optional)**', forbiddenTags: ['<strong'] },
  { id: 'en-exclaim-bold', markdown: '**Stop!** check disk space.', expectedSubstring: '**Stop!**', forbiddenTags: ['<strong'] },
  { id: 'en-question-italic', markdown: '*Ready?* start now.', expectedSubstring: '*Ready?*', forbiddenTags: ['<em'] },
  { id: 'en-comma-italic', markdown: 'Keep *clean, minimal* diffs.', expectedSubstring: '*clean, minimal*', forbiddenTags: ['<em'] },
  { id: 'strike-currency', markdown: '旧价 ~~$99~~ 改为免费。', expectedSubstring: '~~$99~~', forbiddenTags: ['<del', '<s'] },
  { id: 'strike-zh-punct', markdown: '~~已废弃：旧方案~~ 改用新方案。', expectedSubstring: '~~已废弃：旧方案~~', forbiddenTags: ['<del', '<s'] },
  { id: 'bold-percent', markdown: '提速 **>=30%** 达标。', expectedSubstring: '**>=30%**', forbiddenTags: ['<strong'] },
  { id: 'bold-slash', markdown: '支持 **CSV/TSV** 视图。', expectedSubstring: '**CSV/TSV**', forbiddenTags: ['<strong'] },
  { id: 'bold-bracket', markdown: '查看 **[变更日志]** 章节。', expectedSubstring: '**[变更日志]**', forbiddenTags: ['<strong'] },
  { id: 'mixed-cjk-punct-bold', markdown: '请核对：**A、B、C。**', expectedSubstring: '**A、B、C。**', forbiddenTags: ['<strong'] },
];

/** 常规标点零多余反斜杠样本。 */
export const PLAIN_PUNCTUATION_LINES: readonly string[] = [
  'C# issue #1 is fixed.',
  'Time: 12:30, ratio = 1:2!',
  'Score a = 1! Next step: verify.',
  'Use Foo & Bar ~ approx 10ms.',
  'Version 1.0.4: ready!',
];

/** 构造首尾分散修改多段保真文档（含表格原列宽空格、连续空行、代码块、引用式链接、表情短码与元数据）。 */
export function buildMultiSpanPreservationDoc(): string {
  return [
    '---',
    'title: 多段保真测试文稿',
    'version: 1.0.4',
    '---',
    '',
    '# 开篇导语',
    '',
    '第一段原始导语文本，将在首段执行局部修改。',
    '',
    '',
    '| 列一      | 列二        | 对齐数值 |',
    '|:----------|:-----------:|---------:|',
    '| 保持空格  |  原样对齐   |     1024 |',
    '| 第二行    |  中间未改   |     2048 |',
    '',
    '',
    '```mermaid',
    'graph LR',
    '  A[开始] --> B[复核]',
    '```',
    '',
    '> [!NOTE] 提示标题',
    '> 这一段提示块不应在修改首尾段落时丢失类型或标题。',
    '',
    '这里包含一个引用式链接 [项目说明][guide-ref] 以及表情短码 :smile:。',
    '',
    '<details open>',
    '<summary>展开细节</summary>',
    '',
    '折叠区内部保留原文。',
    '',
    '</details>',
    '',
    '最后一段结尾总结，将在末段执行局部修改。',
    '',
    '[guide-ref]: https://example.invalid/guide "参考标题"',
    '',
  ].join('\n');
}

/** 构造带危险全局 CSS 样式的内联 SVG（用于导出 HTML 隔离测试）。 */
export function buildHostileStyleSvg(): string {
  return [
    '<svg xmlns="http://www.w3.org/2000/svg" width="120" height="40" viewBox="0 0 120 40">',
    '<style>body { display: none !important; } p { color: red; }</style>',
    '<rect width="120" height="40" fill="#2e7d32"/>',
    '<text x="12" y="25" fill="#ffffff">ZiEdit</text>',
    '</svg>',
  ].join('');
}

/** 构造含 N 行合成数据的 Markdown 大表格文本。 */
export function buildSyntheticLargeMarkdownTable(dataRows: number): string {
  const lines: string[] = [
    '# 大表格合成性能语料',
    '',
    '| 编号 | 类别 | 说明文字 | 指标 | 备注 |',
    '|---:|:---|:---|---:|:---|',
  ];
  for (let i = 1; i <= dataRows; i++) {
    const extra = i % 97 === 0 ? '这是一段用于测试列宽极值抽样的较长中文说明文字（包含 `inline_code_token` 与数字 1234567890）' : `常规记录条目 #${i}`;
    lines.push(`| ${i} | CAT-${i % 12} | ${extra} | ${(i * 1.25).toFixed(2)} | ok-${i % 7} |`);
  }
  lines.push('');
  return lines.join('\n');
}

/** 构造含 N 个行内与块级公式的合成 Markdown 文档。 */
export function buildSyntheticMathHeavyDoc(formulaCount: number): string {
  const lines: string[] = ['# 数学公式性能语料', ''];
  for (let i = 1; i <= formulaCount; i++) {
    if (i % 5 === 0) {
      lines.push(`$$E_${i} = \\sum_{k=1}^{n} \\frac{x_k^2 + ${i}}{k + 1}$$`);
      lines.push('');
    } else {
      lines.push(`第 ${i} 条行内公式 $f_${i}(x) = x^2 + ${i}x + 1$ 用于测试编辑流畅度。`);
      lines.push('');
    }
  }
  return lines.join('\n');
}
