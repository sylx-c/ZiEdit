// @vitest-environment jsdom
// 校验 CompareView 的局部撤回按钮接线：禁用态带原因，启用态点击回调携带 blocks 与 degraded。
import { afterEach, describe, expect, it, vi } from 'vitest';
import { required } from './required';
import { CompareView } from '../src/compare-view/view';
import type { CompareSource } from '../src/compare-view/source';

afterEach(() => {
  document.body.replaceChildren();
});

function makeSource(degraded = false): CompareSource {
  const metaA = { path: '', label: '当前编辑', encoding: '', bom: '', eol: '-', lines: 2, len: 10 };
  const metaB = { path: 'C:\\a.txt', label: '磁盘快照', encoding: 'UTF-8', bom: '-', eol: 'LF', lines: 2, len: 10 };
  return {
    metaA,
    metaB,
    officeA: null,
    officeB: null,
    canJump: false,
    pollsInputs: false,
    canApply: false,
    bytesA: false,
    async open() {
      return {
        binary: false,
        inputState: { aMtimeMs: 0, aSize: 0, bMtimeMs: 0, bSize: 0 },
        blocks: [{ kind: 'replace', aStart: 1, aEnd: 1, bStart: 1, bEnd: 1 }],
        metaA,
        metaB,
        encMarksA: [],
        encMarksB: [],
        degraded,
        officeA: null,
        officeB: null,
        revisions: false,
        pdfUnsupported: false,
      };
    },
    async detail() { return [[], []]; },
    async equalLines() { return { lines: [], total: 0 }; },
    async inputState() { return null; },
    dispose() {},
  };
}

describe('CompareView 局部撤回按钮', () => {
  it('启用时点击回调收到差异块与 degraded 标记，禁用时透出原因', async () => {
    const host1 = document.createElement('div');
    document.body.appendChild(host1);
    const run = vi.fn();
    const cv1 = new CompareView(host1, '', 'C:\\a.txt', {
      onClose: () => {},
      onStatus: () => {},
      flash: () => {},
      applySelected: { disabled: () => false, run },
    }, false, false, makeSource(false));
    await vi.waitFor(() => expect(host1.querySelector('.cmp-apply-selected')).not.toBeNull());
    const btn1 = required(host1.querySelector<HTMLButtonElement>('.cmp-apply-selected'));
    expect(btn1.disabled).toBe(false);
    btn1.click();
    expect(run).toHaveBeenCalledTimes(1);
    expect(run.mock.calls[0]?.[0]).toHaveLength(1);
    expect(run.mock.calls[0]?.[1]).toBe(false);
    cv1.destroy();

    const host2 = document.createElement('div');
    document.body.appendChild(host2);
    const cv2 = new CompareView(host2, '', 'C:\\a.txt', {
      onClose: () => {},
      onStatus: () => {},
      flash: () => {},
      applySelected: { disabled: () => true, reason: () => '只读表格', run: vi.fn() },
    }, false, false, makeSource(true));
    await vi.waitFor(() => expect(host2.querySelector('.cmp-apply-selected')).not.toBeNull());
    const btn2 = required(host2.querySelector<HTMLButtonElement>('.cmp-apply-selected'));
    expect(btn2.disabled).toBe(true);
    expect(btn2.title).toBe('只读表格');
    cv2.destroy();
  });
});
