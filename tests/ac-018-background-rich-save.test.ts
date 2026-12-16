// 后台富文本脏标签的关闭 / 退出保存：必须取内核当前内容，不得落恢复快照（快照按节拍更新，可能落后于最新输入）。
import { describe, expect, it, vi } from 'vitest';
import { createFileOps } from '../src/shell/file-ops';
import type { FileOpsCtx } from '../src/shell/file-ops';
import type { MarkdownSaveRequest } from '../src/shell/markdown-save';

const PATH = 'C:\\docs\\a.md';

function build() {
  const kernel = { getMarkdown: () => '# 最新内容\n' };
  const rich = { kind: 'rich', kernel } as unknown as NonNullable<ReturnType<FileOpsCtx['docs']['store']['getMarkdownContent']>>;
  const session = { path: PATH };
  const ctx = {
    activeTab: () => ({ path: 'C:\\docs\\other.md' }),
    editorBuffers: new Map(),
    // 恢复快照里是过期内容：旧实现会把它写进文件
    recoveryPending: new Map([[PATH, { content: '# 过期快照\n', diskChanged: false }]]),
    documents: { getMarkdownContent: (path: string) => (path === PATH ? rich : undefined), get: () => session, isCurrent: () => true, unchanged: () => true },
    markdownProfiles: new Map([[kernel, { newline: 'LF', encoding: 'UTF-8' }]]),
    markdownSaves: { save: vi.fn(async (_request: MarkdownSaveRequest) => true) },
    settings: { readOnlyMode: false },
    tabLock: new Set<string>(),
    diskBaseline: () => undefined,
    noteSaved: vi.fn(),
    saveDirtyIfAny: vi.fn(async () => true),
    saveBufferedTab: vi.fn(async () => true),
    currentEncoding: vi.fn(async () => 'UTF-8'),
    dlgAlert: vi.fn(),
    dlgConfirm: vi.fn(async () => false),
    flash: vi.fn(),
    store: { tabs: [], activate: vi.fn() },
  };
  return { ctx, kernel };
}

describe('后台标签保存路由', () => {
  it('富文本脏标签在后台：saveDirtyTab 走富文本保存（内核当前内容），不写恢复快照', async () => {
    const { ctx, kernel } = build();
    const ops = createFileOps({
      state: ctx,
      docs: {
        ...ctx,
        store: { ...ctx.documents, buffers: ctx.editorBuffers, recovery: ctx.recoveryPending },
      },
    } as unknown as FileOpsCtx);
    expect(await ops.saveDirtyTab(PATH)).toBe(true);
    // 富文本保存队列拿到的是内核本身（当前内容），恢复快照分支的落盘与确认弹窗都没有走到
    expect(ctx.markdownSaves.save).toHaveBeenCalledTimes(1);
    expect(ctx.markdownSaves.save.mock.calls[0][0].kernel).toBe(kernel);
    expect(ctx.currentEncoding).not.toHaveBeenCalled();
    expect(ctx.dlgAlert).not.toHaveBeenCalled();
    expect(ctx.recoveryPending.get(PATH)?.content).toBe('# 过期快照\n');
  });
});
