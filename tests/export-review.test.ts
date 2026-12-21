import { describe, expect, it } from 'vitest';
import { DEFAULT_LAYOUT_PRESET, pickLayoutPresetFields, sanitizeLayoutPreset } from '../src/common/export-layout';
import { buildExportReview, isExportReviewValid } from '../src/shell/export-review';

describe('US7 导出排版预设与预检审查', () => {
  it('损坏排版配置安全回退默认预设，且排除文档路径与授权字段', () => {
    const fallback = sanitizeLayoutPreset({ paper: 'INVALID', margins: { top: 999, left: -5 }, fontSizePt: 200 });
    expect(fallback.paper).toBe(DEFAULT_LAYOUT_PRESET.paper);
    expect(fallback.margins.top).toBe(60);
    expect(fallback.margins.left).toBe(5);
    expect(fallback.fontSizePt).toBe(24);
    const cleaned = pickLayoutPresetFields({
      ...DEFAULT_LAYOUT_PRESET,
      // @ts-expect-error 验证运行时剥离无关路径/授权字段
      docPath: 'C:\\secret.md',
      allowRemoteImages: true,
    });
    expect('docPath' in cleaned).toBe(false);
    expect('allowRemoteImages' in cleaned).toBe(false);
  });

  it('六类问题全部返回不截断，修复一处重查剩五处，远程图默认空选，变动即失效', () => {
    const source = [
      '# 顶层标题',
      '### 跳级标题',
      '![缺图](./missing.png)',
      '![越界](../secret.png)',
      '![外图](https://cdn.example/pic.png)',
      '[失效锚点](#does-not-exist)',
    ].join('\n');
    const review = buildExportReview({
      exportId: 'exp-1',
      revision: 3,
      source,
      baseDir: 'E:/docs',
      format: 'html',
      layout: DEFAULT_LAYOUT_PRESET,
      exists: () => false,
      mathErrors: [{ line: 1, message: 'Bad LaTeX' }],
      diagramErrors: [{ line: 2, message: 'Bad Mermaid' }],
    });
    expect(review.issues.map(i => i.code)).toEqual([
      'IMG_MISSING',
      'ASSET_OUTSIDE_BASE',
      'INVALID_MATH',
      'INVALID_DIAGRAM',
      'HEADING_SKIP',
      'BROKEN_ANCHOR',
    ]);
    expect(review.remoteRefs).toEqual(['https://cdn.example/pic.png']);
    expect(review.chosenRefs).toEqual([]);
    expect(review.paginationApplicable).toBe(false);

    // 任一维度变化均使旧审查失效
    expect(isExportReviewValid(review, { revision: 3, source, format: 'html', layout: DEFAULT_LAYOUT_PRESET })).toBe(true);
    expect(isExportReviewValid(review, { revision: 4, source, format: 'html', layout: DEFAULT_LAYOUT_PRESET })).toBe(false);
    expect(isExportReviewValid(review, { revision: 3, source: source + 'x', format: 'html', layout: DEFAULT_LAYOUT_PRESET })).toBe(false);
    expect(isExportReviewValid(review, { revision: 3, source, format: 'pdf', layout: DEFAULT_LAYOUT_PRESET })).toBe(false);
    expect(isExportReviewValid(review, { revision: 3, source, format: 'html', layout: { ...DEFAULT_LAYOUT_PRESET, fontSizePt: 14 } })).toBe(false);

    // 修复一处（去掉跳级）重查恰剩五处
    const fixed = source.replace('### 跳级标题', '## 正常标题');
    const rechecked = buildExportReview({
      exportId: 'exp-2',
      revision: 4,
      source: fixed,
      baseDir: 'E:/docs',
      format: 'html',
      layout: DEFAULT_LAYOUT_PRESET,
      exists: () => false,
      mathErrors: [{ line: 1, message: 'Bad LaTeX' }],
      diagramErrors: [{ line: 2, message: 'Bad Mermaid' }],
    });
    expect(rechecked.issues).toHaveLength(5);
  });
});
