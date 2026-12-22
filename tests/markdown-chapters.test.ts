import { describe, expect, it } from 'vitest';
import { required } from './required';
import {
  applyChapterEdit,
  buildChapterTree,
  planChapterMerge,
  planChapterSplit,
} from '../src/markdown-view/chapters';
import { rewriteChapterLinksForSplit } from '../src/markdown-view/asset-refs';

describe('US15 Markdown 章节树、大纲编辑与拆并往返', () => {
  const sample = [
    '---',
    'title: 演示',
    '---',
    '',
    '# 第一章',
    '正文一',
    '```md',
    '# 围栏内伪标题',
    '```',
    '## 小节',
    '子章内容',
    '# 第二章',
    '正文二',
    '## 小节',
    '同名子章',
    '',
  ].join('\n');

  it('排除围栏伪标题，区分同名标题并计算包含子章的字数', () => {
    const tree = buildChapterTree(sample, 1);
    expect(tree.sections.map(s => [s.level, s.title, s.anchor])).toEqual([
      [1, '第一章', '第一章'],
      [2, '小节', '小节'],
      [1, '第二章', '第二章'],
      [2, '小节', '小节-2'],
    ]);
    expect(required(tree.sections[0]).wordCount).toBeGreaterThan(required(tree.sections[1]).wordCount);
  });

  it('阻止自包含与层级越界，支持移动/复制/删除与版本校验', () => {
    const tree = buildChapterTree(sample, 2);
    const ch1 = required(tree.sections[0]);
    const sub1 = required(tree.sections[1]);
    const ch2 = required(tree.sections[2]);

    expect(applyChapterEdit(sample, 1, 2, { kind: 'delete', sectionId: ch1.id })).toEqual({ ok: false, reason: 'REVISION_STALE' });
    expect(applyChapterEdit(sample, 2, 2, { kind: 'moveBefore', sectionId: ch1.id, targetSectionId: sub1.id })).toEqual({ ok: false, reason: 'SELF_CONTAINMENT' });
    expect(applyChapterEdit(sample, 2, 2, { kind: 'shiftLevel', sectionId: ch1.id, delta: -1 })).toEqual({ ok: false, reason: 'INVALID_LEVEL' });

    const moved = applyChapterEdit(sample, 2, 2, { kind: 'moveBefore', sectionId: ch2.id, targetSectionId: ch1.id });
    expect(moved.ok).toBe(true);
    if (moved.ok) {
      const re = buildChapterTree(moved.text);
      expect(re.sections.map(s => s.title)).toEqual(['第二章', '小节', '第一章', '小节']);
    }
  });

  it('拆分再按原序合并，前言只保留一次且章节无丢失', () => {
    const split = planChapterSplit(sample, 1);
    expect(split.files).toHaveLength(2);
    expect(required(split.files[0]).content).toContain('title: 演示');
    expect(required(split.files[1]).content).not.toContain('title: 演示');

    const merged = planChapterMerge([
      { fileName: required(split.files[0]).fileName, content: required(split.files[0]).content },
      { fileName: required(split.files[1]).fileName, content: required(split.files[0]).content.slice(0, split.frontMatter.length) + required(split.files[1]).content },
    ]);
    expect(merged.content).toBe(sample);
    expect(merged.skippedDuplicateFrontMatters).toEqual([required(split.files[1]).fileName]);
  });

  it('拆分后重算唯一跨章锚点并跳过代码，歧义锚点逐条报告', () => {
    const text = '见 [二](#ch2) 和 [同](#sub) 以及 `[忽略](#ch2)`。';
    const res = rewriteChapterLinksForSplit(text, '01.md', {
      ch2: ['02.md'],
      sub: ['01.md', '02.md'],
    });
    expect(res.text).toBe('见 [二](./02.md#ch2) 和 [同](#sub) 以及 `[忽略](#ch2)`。');
    expect(res.rewritten).toEqual([{ from: '#ch2', to: './02.md#ch2' }]);
    expect(res.ambiguous).toEqual([{ target: '#sub', reason: 'AMBIGUOUS_ANCHOR:01.md,02.md' }]);
  });
});
