import { describe, expect, it } from 'vitest';
import { buildExportReview, isExportReviewValid } from '../src/shell/export-review';

describe('导出前离线预检审查', () => {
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
    expect(isExportReviewValid(review, { revision: 3, source, format: 'html' })).toBe(true);
    expect(isExportReviewValid(review, { revision: 4, source, format: 'html' })).toBe(false);
    expect(isExportReviewValid(review, { revision: 3, source: source + 'x', format: 'html' })).toBe(false);
    expect(isExportReviewValid(review, { revision: 3, source, format: 'pdf' })).toBe(false);

    // 修复一处（去掉跳级）重查恰剩五处
    const fixed = source.replace('### 跳级标题', '## 正常标题');
    const rechecked = buildExportReview({
      exportId: 'exp-2',
      revision: 4,
      source: fixed,
      baseDir: 'E:/docs',
      format: 'html',
      exists: () => false,
      mathErrors: [{ line: 1, message: 'Bad LaTeX' }],
      diagramErrors: [{ line: 2, message: 'Bad Mermaid' }],
    });
    expect(rechecked.issues).toHaveLength(5);
  });
});
