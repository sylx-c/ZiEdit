// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { required } from './required';
import {
  openAssetInventoryDialog,
  openChapterSplitDialog,
  openExportReviewDialog,
  openRemoteImageDecisionDialog,
  openReplacePreviewDialog,
  openTextTransformDialog,
} from '../src/shell/dialogs-forms';

afterEach(() => {
  document.body.replaceChildren();
});

describe('workflow-dialogs 交互闭环', () => {
  it('openReplacePreviewDialog 支持取消勾选只改第二处，取消零改动', () => {
    const ref = { path: 'E:\\a.txt', origin: 'memory' as const, versionKey: 'r1', sessionId: 1, revision: 1 };
    const onApply = vi.fn();
    openReplacePreviewDialog({
      text: 'foo one foo two',
      sourceRef: ref,
      opts: { previewId: 'p', find: 'foo', replaceWith: 'bar', caseSensitive: true, wholeWord: true, regex: false },
      getCurrentRef: () => ref,
      onApply,
    });
    const cbs = Array.from(document.querySelectorAll('.rp-item input[type="checkbox"]')) as HTMLInputElement[];
    expect(cbs).toHaveLength(2);
    required(cbs[0]).click();
    const confirm = Array.from(document.querySelectorAll('.dlg-btn')).find(b => b.classList.contains('primary')) as HTMLButtonElement;
    confirm.click();
    expect(onApply).toHaveBeenCalledWith('foo one bar two', 1);
  });

  it('openRemoteImageDecisionDialog 返回三种独立选择', async () => {
    const p1 = openRemoteImageDecisionDialog('msg');
    (document.querySelectorAll('.remote-img-dlg button')[1] as HTMLButtonElement).click();
    expect(await p1).toBe('session');

    const p2 = openRemoteImageDecisionDialog('msg');
    (document.querySelectorAll('.remote-img-dlg button')[0] as HTMLButtonElement).click();
    expect(await p2).toBe('block');

    const p3 = openRemoteImageDecisionDialog('msg');
    (document.querySelectorAll('.remote-img-dlg button')[2] as HTMLButtonElement).click();
    expect(await p3).toBe('always');
  });

  it('openAssetInventoryDialog 展示去重占用与越界状态', () => {
    openAssetInventoryDialog({
      baseDir: 'E:/docs',
      refs: [{ id: '1', kind: 'image', originalSpelling: '../secret.png', target: '../secret.png', sourceRange: [0, 13], baseDir: 'E:/docs', resolvedPath: 'E:/secret.png', state: 'outside_base' }],
      uniqueLocalPaths: [],
      totalBytes: 0,
      missing: [],
      remote: [],
      outsideBase: [{ id: '1', kind: 'image', originalSpelling: '../secret.png', target: '../secret.png', sourceRange: [0, 13], baseDir: 'E:/docs', resolvedPath: 'E:/secret.png', state: 'outside_base' }],
    });
    expect(document.querySelector('.asset-inventory-dlg')?.textContent).toContain('outside_base');
  });

  it('openTextTransformDialog 切换模式并提交一次结果', () => {
    const onApply = vi.fn();
    openTextTransformDialog('item-10\nitem-2\n', { onApply });
    const sel = document.querySelector('.text-transform-dlg select') as HTMLSelectElement;
    sel.value = 'sortNatural';
    sel.dispatchEvent(new Event('change'));
    expect((document.querySelector('.text-transform-dlg textarea') as HTMLTextAreaElement).value).toBe('item-2\nitem-10\n');
    (document.querySelector('.text-transform-dlg .dlg-btn.primary') as HTMLButtonElement).click();
    expect(onApply).toHaveBeenCalledWith('item-2\nitem-10\n');
  });

  it('openChapterSplitDialog 展示文件清单与同名冲突标记', () => {
    const onConfirm = vi.fn();
    openChapterSplitDialog('# 同名\na\n# 同名\nb\n', 1, onConfirm);
    expect(document.querySelector('.chapter-split-dlg')?.textContent).toContain('(!)');
    (document.querySelector('.chapter-split-dlg .dlg-btn.primary') as HTMLButtonElement).click();
    expect(onConfirm).toHaveBeenCalledTimes(1);
    expect(required(onConfirm.mock.calls[0])[0].files).toHaveLength(2);
  });

  it('openExportReviewDialog 远程图默认严格空选，勾选后随确认传出', () => {
    const onConfirm = vi.fn();
    openExportReviewDialog({
      source: '# 标题\n### 跳级\n![外图](https://cdn.example/a.png)\n',
      baseDir: 'E:/docs',
      revision: 1,
      format: 'html',
      onConfirm,
    });
    const cb = document.querySelector('.er-remotes input[type="checkbox"]') as HTMLInputElement;
    expect(cb.checked).toBe(false);
    cb.click();
    (document.querySelector('.export-review-dlg .dlg-btn.primary') as HTMLButtonElement).click();
    expect(onConfirm).toHaveBeenCalledTimes(1);
    expect(required(onConfirm.mock.calls[0])[0].chosenRemoteRefs).toEqual(['https://cdn.example/a.png']);
  });
});
