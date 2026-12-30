// @vitest-environment jsdom
// 工具栏构建器的非空可见守卫与基础 ARIA 角色契约。
import { describe, expect, it } from 'vitest';
import { t } from '../common/i18n';
import { ActionRegistry, buildMenubar, buildToolbar, type ActionDef, type ToolbarSpec } from './chrome';
import { createStatusbar, type StatusbarCtx } from './statusbar';

function mount(defs: Array<Pick<ActionDef, 'id' | 'label' | 'icon' | 'short' | 'checked'>>, spec: ToolbarSpec): { root: HTMLElement; refresh: () => void } {
  const root = document.createElement('div');
  const reg = new ActionRegistry();
  for (const def of defs) reg.add({ group: 'view', run: () => {}, ...def });
  const toolbar = buildToolbar(root, () => spec, reg);
  toolbar.refresh();
  return { root, refresh: toolbar.refresh };
}
function button(root: HTMLElement, id: string): HTMLButtonElement {
  const el = root.querySelector<HTMLButtonElement>(`[data-action="${id}"]`);
  if (!el) throw new Error(`Missing toolbar button ${id}`);
  return el;
}

describe('buildToolbar：按钮可见性与无障碍语义', () => {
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

  it('工具栏、分隔线、菜单分隔线、侧栏拖拽柄与状态栏提示区具备规范 ARIA 角色', () => {
    const { root } = mount([{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }], {
      left: [{ action: 'a' }, 'sep', { action: 'b' }],
      context: [{ action: 'a' }],
    });
    expect(root.getAttribute('role')).toBe('toolbar');
    const tbSeps = [...root.querySelectorAll('.tb-sep')];
    expect(tbSeps.length).toBeGreaterThanOrEqual(2);
    for (const sep of tbSeps) {
      expect(sep.getAttribute('role')).toBe('separator');
      expect(sep.getAttribute('aria-orientation')).toBe('vertical');
    }

    const menuRoot = document.createElement('div');
    const reg = new ActionRegistry();
    reg.add({ id: 'one', label: 'One', group: 'file', run: () => {} });
    reg.add({ id: 'two', label: 'Two', group: 'file', run: () => {} });
    const menubar = buildMenubar(menuRoot, [{ label: 'File', entries: () => [{ action: 'one' }, { sep: true }, { action: 'two' }] }], reg);
    menubar.open(0);
    const menuSep = menuRoot.querySelector('.menu-sep');
    expect(menuSep?.getAttribute('role')).toBe('separator');
    expect(menuSep?.getAttribute('aria-orientation')).toBe('horizontal');
    menubar.dispose();

    const statusbarEl = document.createElement('div');
    const chromeStub = {
      statusbar: statusbarEl,
      statusHintEl: null as HTMLElement | null,
      sbLayoutKey: '\u0000',
      sbSync: null as (() => void) | null,
      lastColumnMode: false,
      scheduleBufferOutline: () => {},
      hintOf: () => '',
      buildStatusbar: () => {},
      refreshViewCommands: () => {},
      markdownStats: () => null,
      menu: () => document.createElement('div'),
      popupAbove: () => {},
      onModeCellClick: () => {},
      onLangCellClick: () => {},
      modeCellAnchor: () => statusbarEl,
      toggleMode: () => {},
      setEncoding: () => {},
      toggleFollow: () => {},
      renderStatus: () => {},
      render: () => {},
    };
    const statusbar = createStatusbar({
      state: {
        store: { active: () => undefined, tabs: [] },
        activeTab: () => undefined,
        modeOf: () => 'view',
        settings: {},
        tabLock: new Set<string>(),
        hlOverride: new Map<string, string>(),
        modeMap: new Map(),
        uploadActive: 0,
        viewStatus: undefined,
        editStatus: undefined,
        cmpStatus: undefined,
        currentView: null,
        currentMarkdown: undefined,
        wysiwygEligible: () => false,
        modeAccessOf: () => ({ tableAvailable: false }),
      },
      chrome: chromeStub,
      docs: { store: { sizes: new Map(), mtimes: new Map(), readonly: new Set(), deleted: new Set(), binary: new Set(), encoding: new Map(), externalState: () => ({ status: 'clean' }) } },
      EDIT_LIMIT: 10 * 1024 * 1024,
      ENCODING_CYCLE: ['UTF-8'],
      HIGHLIGHT_LANGS: [],
      fmtDate: () => '',
      keepConflictEdits: () => {},
      nlConvertSave: async () => {},
      reloadActiveTab: async () => {},
      reloadConflicting: async () => {},
      shellBridge: undefined,
    } as unknown as StatusbarCtx);
    statusbar.renderStatus();
    expect(chromeStub.statusHintEl?.id).toBe('statusHint');
    expect(chromeStub.statusHintEl?.getAttribute('role')).toBe('status');
    expect(chromeStub.statusHintEl?.getAttribute('aria-live')).toBe('polite');
  });
});
