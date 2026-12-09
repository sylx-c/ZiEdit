// @vitest-environment jsdom
// 状态栏 Markdown 形态入口：**单一模式格**——显示当前形态名，点击弹出三形态菜单
// （当前项打 ✓、超限置灰）。分屏模式已退役（2026-11），不得回潮。
import { describe, expect, it } from 'vitest';
import { shell, startShell, settle } from './shell-behavior-harness';
import { t } from '../src/common/i18n';

describe('状态栏 Markdown 形态入口（单一模式格）', () => {
  it('md 标签：模式格点击弹三形态菜单，当前项打钩，选择即切换；无分屏、无分段无散装快捷格', async () => {
    await startShell();
    shell.actions.run('file.newDraft');
    await settle();
    // 纯文本草稿：同样只有单一模式格
    expect(document.querySelector('.st-mdseg')).toBeNull();

    const lang = [...document.querySelectorAll<HTMLElement>('.st-cell')].find(el => el.getAttribute('aria-label') === t('st.tip.lang'))!;
    lang.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    [...document.querySelectorAll<HTMLElement>('.ctx-menu div')].find(el => el.textContent?.includes('Markdown'))!.click();
    await settle();

    const mode = [...document.querySelectorAll<HTMLElement>('.st-cell')].find(el => el.getAttribute('aria-label') === t('st.tip.mode'))!;
    expect(mode).toBeTruthy();
    expect(document.querySelector('.st-mdseg')).toBeNull(); // 多按钮分段不回潮
    // 空白草稿切成 Markdown 是拿来写的：直接进入可编辑的即时渲染（不再先落源码）
    expect(shell.getMode()).toBe('wysiwyg');

    // 点击模式格 → 恰三项，当前项打钩
    mode!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    const items = [...document.querySelectorAll<HTMLElement>('.ctx-menu div')];
    const labels = items.map(el => el.textContent ?? '');
    for (const key of ['act.mdSource', 'act.mdPreview', 'act.mdWysiwyg']) {
      expect(labels.some(x => x.includes(t(key)))).toBe(true);
    }
    expect(labels.some(x => /分屏|split/i.test(x))).toBe(false); // 分屏已退役（US1 T021），词条亦已删除
    expect(labels.filter(x => x.trimStart().startsWith('✓')).length).toBe(1);

    // 选择「渲染预览」→ 形态切换，模式格文本随之更新（单一事实源）
    items.find(el => el.textContent?.includes(t('act.mdPreview')))!.click();
    await settle();
    expect(shell.getMode()).toBe('md');
    const mode2 = [...document.querySelectorAll<HTMLElement>('.st-cell')].find(el => el.getAttribute('aria-label') === t('st.tip.mode'))!;
    expect(mode2.textContent).toBe(t('act.mdPreview'));
  });
});
