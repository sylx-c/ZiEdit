// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';

const ipc = vi.hoisted(() => ({
  changeList: vi.fn(),
  changeReport: vi.fn(),
  changeRevert: vi.fn(),
}));

vi.mock('../src/common/ipc', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/common/ipc')>();
  return {
    ...actual,
    changeList: ipc.changeList,
    changeReport: ipc.changeReport,
    changeRevert: ipc.changeRevert,
  };
});

import { createRecentChangesPanel } from '../src/shell/panels';

describe('createRecentChangesPanel 最近操作与单项回退', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    document.body.replaceChildren();
  });

  it('无操作编号也能列出最近操作、展开报告，并在确认后执行单项回退', async () => {
    ipc.changeList.mockResolvedValue([
      { operationId: 'op-1', createdAt: 1_700_000_000_000, expiresAt: 1_700_600_000_000, targetCount: 1, needsReview: true },
    ]);
    ipc.changeReport.mockResolvedValue({
      operationId: 'op-1',
      createdAt: 1_700_000_000_000,
      expiresAt: 1_700_600_000_000,
      targets: [
        { targetId: 't-1', target: 'E:\\docs\\a.txt', phase: 'committed', selectedCount: 2, actualCount: 2, expiresAt: 1_700_600_000_000, copyIds: ['c-1'] },
      ],
    });
    ipc.changeRevert.mockResolvedValue('op-revert-1');

    const onReverted = vi.fn();
    const confirmRevert = vi.fn(async () => true);
    const panel = createRecentChangesPanel({ confirmRevert, onReverted });
    document.body.appendChild(panel);
    await panel.refresh();

    const head = panel.querySelector('.rc-op-head') as HTMLButtonElement;
    expect(head.textContent).toContain('(!)');
    head.click();
    await vi.waitFor(() => expect(panel.querySelector('.rc-target')).not.toBeNull());

    const revertBtn = panel.querySelector('.rc-target button') as HTMLButtonElement;
    revertBtn.click();
    await vi.waitFor(() => expect(onReverted).toHaveBeenCalledWith('E:\\docs\\a.txt', 'op-revert-1'));
    expect(confirmRevert).toHaveBeenCalledWith('op-1', 'E:\\docs\\a.txt');
    expect(ipc.changeRevert).toHaveBeenCalledWith('op-1', 't-1', true);
  });
});
