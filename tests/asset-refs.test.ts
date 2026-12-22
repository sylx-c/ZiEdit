import { describe, expect, it } from 'vitest';
import { applyAssetRewrites, commitAssetMovePlan, inspectDocumentAssets, prepareAssetMovePlan } from '../src/markdown-view/asset-refs';

describe('asset-refs 扫描与受控迁移计划', () => {
  it('跳过代码块与行内代码伪引用，区分本地/共享去重/缺失/越界/外部图与自有图床', () => {
    const src = [
      '# 标题',
      '![本地1](./img/a.png)',
      '![本地重复](./img/a.png)',
      '![缺失](./img/missing.png)',
      '![越界](../shared/s.png)',
      '![外图](https://cdn.example/p.png)',
      '![图床](https://own.test/q.png)',
      '[附件](./files/report.pdf)',
      '```md',
      '![代码内伪图](./img/fake.png)',
      '```',
      '行内 `![伪图2](./img/fake2.png)` 不算。',
    ].join('\n');
    const files = new Map<string, number>([
      ['E:/docs/img/a.png', 1024],
      ['E:/shared/s.png', 2048],
      ['E:/docs/files/report.pdf', 4096],
    ]);
    const report = inspectDocumentAssets(src, {
      baseDir: 'E:/docs',
      isOwned: s => s.startsWith('https://own.test/'),
      exists: p => files.has(p),
      bytesOf: p => files.get(p),
    });
    expect(report.refs.map(r => r.target)).toEqual([
      './img/a.png',
      './img/a.png',
      './img/missing.png',
      '../shared/s.png',
      'https://cdn.example/p.png',
      'https://own.test/q.png',
      './files/report.pdf',
    ]);
    // 去重统计：a.png(1024) + s.png(2048) + report.pdf(4096)
    expect(report.uniqueLocalPaths).toHaveLength(3);
    expect(report.totalBytes).toBe(7168);
    expect(report.missing).toHaveLength(1);
    expect(report.outsideBase).toHaveLength(1);
    expect(report.remote).toHaveLength(1);

    // 越界资源未获确认须阻断；重名文件自动改名保留
    const plan = prepareAssetMovePlan(report.refs, 'E:/target', {
      existingTargets: new Set(['E:/target/assets/a.png']),
      sameContent: () => false,
    });
    expect(plan.blocked.map(b => b.reason)).toContain('ASSET_MISSING');
    expect(plan.blocked.map(b => b.reason)).toContain('OUTSIDE_BASE_CONFIRM_REQUIRED');
    const aMove = plan.moves.find(m => m.ref.target === './img/a.png');
    expect(aMove?.newRelativeTarget).toBe('./assets/a-2.png');
    if (!aMove) throw new Error('missing a.png move');
    const rewritten = applyAssetRewrites(src, [aMove]);
    expect(rewritten).toContain('![本地1](./assets/a-2.png)');
    expect(rewritten).toContain('![代码内伪图](./img/fake.png)');
  });

  it('commitAssetMovePlan 复制中断时仅改写成功项，失败引用保留原貌并逐项报告', async () => {
    const src = '![图一](./a.png)\n![图二](./b.png)\n';
    const report = inspectDocumentAssets(src, { baseDir: 'E:/docs', exists: () => true });
    const plan = prepareAssetMovePlan(report.refs, 'E:/target');
    const result = await commitAssetMovePlan(src, plan, {
      copy: async (_from, to) => {
        if (to.endsWith('/b.png')) throw new Error('DISK_FULL');
      },
      verify: async () => true,
    });
    expect(result.succeeded).toHaveLength(1);
    expect(result.failed).toHaveLength(1);
    expect(result.failed[0]?.error).toBe('DISK_FULL');
    expect(result.text).toBe('![图一](./assets/a.png)\n![图二](./b.png)\n');
  });
});
