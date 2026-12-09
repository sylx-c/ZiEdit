// @vitest-environment jsdom
// Markdown 正文字号跟随（007 规则 20 v2.1，2026-10 用户定稿）：
// 统一 PM 面的 --md-fs-pm 随编辑区字号派生（12=15px 基准线性），渲染预览与即时渲染共用（pm/styles.css 只认这一个令牌）。
import { describe, expect, it } from 'vitest';
import { shell, startShell, settle } from './shell-behavior-harness';

describe('Markdown 正文字号跟随', () => {
  it('启动即注入出厂基准；缩放后按 12→15px 线性派生；重置回基准', async () => {
    await startShell();
    const token = (): number => parseFloat(document.documentElement.style.getPropertyValue('--md-fs-pm'));
    expect(token()).toBeCloseTo(15, 5);
    shell.actions.run('file.newDraft');
    await settle();
    shell.actions.run('view.zoomIn'); // 12 → 13
    await settle();
    expect(token()).toBeCloseTo((15 * 13) / 12, 5);
    shell.actions.run('view.zoomReset'); // 回 12
    await settle();
    expect(token()).toBeCloseTo(15, 5);
  });
});
