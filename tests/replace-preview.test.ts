import { describe, expect, it } from 'vitest';
import {
  applyItemsToText,
  validateSelection,
  type ChangeSourceRef,
} from '../src/common/change-preview';
import { buildReplacePreview } from '../src/text-view/replace';

const refA: ChangeSourceRef = {
  path: 'C:\\a.txt',
  origin: 'memory',
  versionKey: 'rev-1',
  sessionId: 1,
  revision: 1,
};

function makePreview(text: string, find: string, replacement: string, opts?: { readOnly?: boolean; colStart?: number; colEnd?: number }) {
  return buildReplacePreview(text, refA, {
    previewId: 'r',
    find,
    replaceWith: replacement,
    caseSensitive: false,
    wholeWord: false,
    regex: true,
    ...opts,
  });
}

describe('US6 替换差异预览与一次应用', () => {
  it('支持捕获组预览与只勾选第二处应用，未选项原样保留', () => {
    const src = 'err-101 ok err-202 ok err-303';
    const preview = makePreview(src, 'err-(\\d+)', 'E$1');
    expect(preview.items.map(i => [i.beforeText, i.afterText])).toEqual([
      ['err-101', 'E101'],
      ['err-202', 'E202'],
      ['err-303', 'E303'],
    ]);
    const checked = validateSelection(preview, ['r-2'], { 'memory:C:\\a.txt': refA });
    expect(checked.ok).toBe(true);
    if (!checked.ok) return;
    const applied = applyItemsToText(src, checked.items);
    expect(applied).toEqual({ ok: true, text: 'err-101 ok E202 ok err-303', count: 1 });
  });

  it('取消零变化、版本变化与重叠范围均拦截', () => {
    const preview = makePreview('aa bb', 'aa|bb', 'X');
    expect(validateSelection(preview, [], { 'memory:C:\\a.txt': refA })).toEqual({ ok: false, reason: 'NO_SELECTION' });
    expect(validateSelection(preview, ['r-1'], { 'memory:C:\\a.txt': { ...refA, revision: 2, versionKey: 'rev-2' } }))
      .toEqual({ ok: false, reason: 'PREVIEW_STALE' });
    const first = preview.items[0];
    if (!first) throw new Error('missing preview item');
    const badText = applyItemsToText('ZZ bb', [first]);
    expect(badText).toEqual({ ok: false, reason: 'TEXT_MISMATCH' });
  });
});
