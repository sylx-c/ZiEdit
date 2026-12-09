// @vitest-environment jsdom
// 工具栏构建器的非空可见守卫：任何挂进工具栏的按钮都必须有图标或文字，不渲染空白方块。
import { describe, expect, it } from 'vitest';
import { t } from '../common/i18n';
import { ActionRegistry, buildToolbar, type ActionDef, type ToolbarSpec } from './chrome';

function mount(defs: Array<Pick<ActionDef, 'id' | 'label' | 'icon' | 'short' | 'checked'>>, spec: ToolbarSpec): { root: HTMLElement; refresh: () => void } {
  const root = document.createElement('div');
  const reg = new ActionRegistry();
  for (const def of defs) reg.add({ group: 'view', run: () => {}, ...def });
  const toolbar = buildToolbar(root, () => spec, reg);
  toolbar.refresh();
  return { root, refresh: toolbar.refresh };
}
const button = (root: HTMLElement, id: string): HTMLButtonElement => root.querySelector<HTMLButtonElement>(`[data-action="${id}"]`)!;

describe('buildToolbar：按钮可见性', () => {
  it('既无图标也无短签的动作回退显示完整标签，不留空白按钮', () => {
    const { root } = mount([{ id: 'plain', label: 'act.paper' }], { left: [{ action: 'plain' }] });
    const b = button(root, 'plain');
    expect(b.querySelector('svg.ic')).toBeNull();
    expect(b.textContent).toBe(t('act.paper'));
    expect(b.getAttribute('aria-label')).toBe(t('act.paper'));
  });

  it('有短签显示短签（图标与短签可同出）；纯文本标签（非词典键）原样显示', () => {
    const { root } = mount([
      { id: 'shortOnly', label: 'act.zoomIn', short: 'tb.imgZoomIn' },
      { id: 'both', label: 'act.zoomIn', short: 'tb.imgZoomIn', icon: 'font' },
      { id: 'literal', label: '未命名 1' },
    ], { left: [{ action: 'shortOnly' }, { action: 'both' }, { action: 'literal' }] });
    expect([button(root, 'shortOnly').querySelector('svg.ic'), button(root, 'shortOnly').textContent]).toEqual([null, t('tb.imgZoomIn')]);
    expect([button(root, 'both').querySelector('svg.ic') !== null, button(root, 'both').textContent]).toEqual([true, t('tb.imgZoomIn')]);
    expect([button(root, 'literal').querySelector('svg.ic'), button(root, 'literal').textContent]).toEqual([null, '未命名 1']);
  });

  it('带 checked 的动作随刷新同步选中态与 aria-pressed（双态开关的视觉反馈）', () => {
    let on = false;
    const { root, refresh } = mount([{ id: 'toggle', label: 'cmp.wrap', icon: 'wrap', checked: () => on }], { left: [{ action: 'toggle' }] });
    const b = button(root, 'toggle');
    const shown = (): string => `${b.classList.contains('toggle-on')}|${b.getAttribute('aria-pressed')}`;
    expect(shown()).toBe('false|false');
    on = true;
    refresh();
    expect(shown()).toBe('true|true');
    on = false;
    refresh();
    expect(shown()).toBe('false|false');
  });
});
