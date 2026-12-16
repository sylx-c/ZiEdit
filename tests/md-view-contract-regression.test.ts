// 跨视图与契约回归。
// 覆盖 spec FR-010/FR-011/FR-012 与 SC-004：共享剪贴板契约兼容、非 Markdown 视图零改动、
// 统一 PM 面的代码块复制接线。旧「大文档代码块定位取值时限」随静态预览退役：PM 复制按节点文本取值，无源坐标定位成本。
// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { shellSource, shellSources } from './shell-sources';

const read = (p: string): string => readFileSync(resolve(__dirname, p), 'utf8');

describe('共享剪贴板契约（004 FR-004 / 宪法 IV 兼容）', () => {
  it('writeClipboardTextChecked：成功 true / 拒绝 false，不抛异常', async () => {
    const { writeClipboardTextChecked } = await import('../src/common/clipboard');
    const original = navigator.clipboard;
    const ok = vi.fn().mockResolvedValue(undefined);
    const bad = vi.fn().mockRejectedValue(new Error('denied'));
    Object.defineProperty(navigator, 'clipboard', { value: { writeText: ok }, configurable: true });
    expect(await writeClipboardTextChecked('a')).toBe(true);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText: bad }, configurable: true });
    expect(await writeClipboardTextChecked('a')).toBe(false);
    Object.defineProperty(navigator, 'clipboard', { value: undefined, configurable: true });
    expect(await writeClipboardTextChecked('a')).toBe(false);
    Object.defineProperty(navigator, 'clipboard', { value: original, configurable: true });
  });

  it('writeClipboardText：既有静默契约不变（失败不抛、返回 void）', async () => {
    const { writeClipboardText } = await import('../src/common/clipboard');
    const original = navigator.clipboard;
    Object.defineProperty(navigator, 'clipboard', { value: { writeText: () => Promise.reject(new Error('x')) }, configurable: true });
    await expect(writeClipboardText('a')).resolves.toBeUndefined();
    Object.defineProperty(navigator, 'clipboard', { value: original, configurable: true });
  });

  it('readClipboardText：出口 LF 归一口径保持（CRLF/CR→LF）', async () => {
    const { readClipboardText } = await import('../src/common/clipboard');
    const original = navigator.clipboard;
    Object.defineProperty(navigator, 'clipboard', { value: { readText: async () => 'a\r\nb\rc' }, configurable: true });
    expect(await readClipboardText()).toBe('a\nb\nc');
    Object.defineProperty(navigator, 'clipboard', { value: original, configurable: true });
  });
});

describe('非 Markdown 视图零改动（004 FR-010）', () => {
  it('text-view/edit.ts 与 shell/panels.ts 的剪贴板调用面未变（仍走静默 write 通道）', () => {
    const edit = read('../src/text-view/edit.ts');
    expect(edit).toContain("from '../common/clipboard'");
    expect(edit).not.toContain('navigator.clipboard');
    expect(edit).not.toContain('writeClipboardTextChecked');
    const panels = read('../src/shell/panels.ts');
    expect(panels).toContain("from '../common/clipboard'");
    expect(panels).not.toContain('writeClipboardTextChecked');
  });
});

// 本地工作片段：本文件的「视图接线源码契约」describe。
describe('视图接线源码契约（004 FR-001；统一 PM 面）', () => {
  it('阅读面右键「复制代码块」只按 PM 节点取值（codeBlockCopyText），取值绝不依赖 DOM textContent；壳层只组装菜单', () => {
    // 渲染面的挂载归 view-router，右键菜单的组装归 shell-menus（菜单项经 execContextAction 回到表面）。
    const app = shellSource('adapters/text-markdown-adapters');
    expect(app).toContain('surface.onContextMenu = ');
    const menus = shellSource('shell-menus');
    expect(menus).toContain("[$t('ctx.copyCode'), run('copyCode')]");
    expect(app).not.toContain('mdRenderedText'); // 旧静态预览的整篇渲染文本不再存在
    const surface = read('../src/markdown-view/pm/view.ts');
    expect(surface).toContain("closest('.md-code-node')");
    expect(surface).toContain('codeBlockCopyText(');
    const code = read('../src/markdown-view/pm/nodeviews/code.ts');
    expect(code).toMatch(/export function codeBlockCopyText\(node: ProseMirrorNode\): string \{[\s\S]*?node\.textContent/);
    // 分屏已退役（US1 T021）：壳层任意模块都不再有第二处分屏渲染图入口
    for (const src of shellSources()) expect(src).not.toContain('mdSplitRenderedText');
  });

  it('复制通道：应用内代码复制统一走 writeClipboardTextChecked（失败如实反馈），不再有 execCommand 通道', () => {
    for (const src of shellSources()) expect(src).not.toContain("execCommand('copy')");
    const code = read('../src/markdown-view/pm/nodeviews/code.ts');
    expect(code).toContain("from '../../../common/clipboard'");
    expect(code).toContain("t('md.code.copyFailed')");
  });
});
