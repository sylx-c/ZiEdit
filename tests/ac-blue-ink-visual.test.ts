// @vitest-environment jsdom
import { required } from './required';
import { readGlobalStyles } from './styles-source';
import { afterEach, describe, expect, it } from 'vitest';
import { ActionRegistry, applyTheme, normalizeTheme } from '../src/shell/chrome';
import { openPalette, openThemeDialog } from '../src/shell/palette-theme';

const css = readGlobalStyles();
const rule = (selector: string): string => css.match(new RegExp('(?:^|\\n)' + selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\{([^}]+)\\}'))?.[1] ?? '';

describe('工作台美术细节 · 保留原布局与六主题', () => {
  afterEach(() => { document.body.innerHTML = ''; });

  it('美术细节不改变工具栏、侧栏、标签、状态栏和标尺几何', () => {
    expect(rule('.toolbar')).toContain('height:32px');
    expect(rule('.sidebar')).toContain('width:232px');
    expect(rule('.panel-head')).toContain('height:27px');
    expect(rule('.panel-seg')).toContain('height:19px');
    expect(rule('.st-cell')).toContain('height:19px');
    expect(rule('.st-cell')).toContain('border:1px solid var(--border)');
    // 标签栏高度不变（标尺行自其下缘起算）；顶栏与正文之间只留标签栏底部一条线，标题栏、工具栏之间不画线
    expect(rule('.tabs')).toContain('height:28px');
    expect(rule('.tabs')).toContain('background:var(--chrome-2)');
    expect(rule('.tabs')).toContain('inset 0 -1px 0 var(--border-strong)');
    expect(rule('.toolbar')).not.toContain('border-bottom');
    expect(rule('.titlebar')).not.toContain('border-bottom');
    expect(rule('.panel-head')).not.toContain('border-bottom');
    expect(rule('.tb-sep')).toContain('background:var(--border)');
    // 标签页是带描边、自轨道底边立起的页签；当前页与正文同底、下边线断开，顶部一条强调色细线
    expect(rule('.tab')).toContain('border:1px solid var(--border)');
    expect(rule('.tab')).toContain('border-radius:4px 4px 0 0');
    expect(rule('.tab.active')).toContain('background:var(--bg)');
    expect(rule('.tab.active')).toContain('inset 0 2px 0 var(--accent)');
    expect(rule('.tab.active')).not.toContain('--tab-line');
    // 工具栏图标静止单色
    expect(rule('.tb.tinted')).toContain('--g1:var(--muted)');
    expect(rule('.tb.tinted')).not.toContain('var(--c-');
    for (const th of ['paper', 'warm', 'classic', 'graphite', 'black', 'pine']) {
      for (const gone of ['--edge-hi', '--tab-active-bg', '--tab-line']) {
        expect(css).not.toMatch(new RegExp(`\\.th-${th}\\{[^}]*${gone}:`));
      }
    }
    expect(rule('.ruler')).toContain('height:19px');
    // 010 US4：标尺整行占正文与右轨上方、共享主题底色并只有自己的一条底边线；轨道从下一行起算，
    // 不再负 margin 上穿尺子行（无标尺的视图按 .no-ruler 计几何，功能件顶 inset 10）
    expect(rule('.ruler')).toContain('background:var(--ruler-bg)');
    expect(rule('.ruler')).toContain('border-bottom:1px solid var(--border)');
    expect(rule('.editor-rail')).not.toContain('margin-top:-');
    // 010 US4：轨道自标尺底线起算，轨内功能件统一自线下 10px 起算（不再按有无标尺切 29 / 10）
    expect(rule('.mm-viewport')).toContain('top:10px');
    expect(rule('.minimap')).toContain('padding:10px 9px 10px');
  });

  it('六主题卡为 radio 组，方向键同步选中、焦点和主题回调', () => {
    let picked = '';
    openThemeDialog('paper', key => { picked = key; });
    const grid = required(document.querySelector('.theme-grid'));
    const cards = [...document.querySelectorAll<HTMLElement>('.theme-card')];
    expect(grid.getAttribute('role')).toBe('radiogroup');
    expect(rule('.theme-dialog.ov-box')).toContain('width:640px');
    expect(rule('.theme-grid')).toContain('repeat(3,minmax(0,1fr))');
    expect(document.querySelector('.theme-dialog')).not.toBeNull();
    expect(cards).toHaveLength(6);
    expect(cards.map(c => c.getAttribute('role'))).toEqual(Array(6).fill('radio'));
    expect(cards.map(c => c.tabIndex)).toEqual([0, -1, -1, -1, -1, -1]);
    cards[0].focus();
    cards[0].dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    expect(picked).toBe('warm');
    expect(cards[1].getAttribute('aria-checked')).toBe('true');
    expect(cards[1].tabIndex).toBe(0);
    expect(document.activeElement).toBe(cards[1]);
    cards[1].dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true }));
    expect(picked).toBe('pine');
    expect(cards[5].getAttribute('aria-checked')).toBe('true');
    cards[3].focus();
    cards[3].dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true }));
    expect(picked).toBe('graphite');
    expect(cards[3].getAttribute('aria-checked')).toBe('true');
  });

  it('冷锋蓝、复古白与松烟可按注册表切换，未知值回退简洁白', () => {
    applyTheme('warm');
    expect(document.documentElement.classList.contains('th-warm')).toBe(true);
    expect(document.documentElement.dataset.tone).toBe('light');
    applyTheme('classic');
    expect(document.documentElement.classList.contains('th-classic')).toBe(true);
    expect(document.documentElement.classList.contains('th-warm')).toBe(false);
    applyTheme('pine');
    expect(document.documentElement.classList.contains('th-pine')).toBe(true);
    expect(document.documentElement.classList.contains('th-classic')).toBe(false);
    expect(document.documentElement.dataset.tone).toBe('dark');
    applyTheme('missing-theme');
    expect(document.documentElement.classList.contains('th-paper')).toBe(true);
    expect(document.documentElement.classList.contains('th-pine')).toBe(false);
    expect(document.documentElement.dataset.tone).toBe('light');
  });
  it('已下线的皮肤键对应到承接它的皮肤', () => {
    expect(['cool', 'primer', 'warm', 'bogus', undefined].map(normalizeTheme)).toEqual(['warm', 'paper', 'warm', 'paper', 'paper']);
  });

  it('命令面板具有组合框关联，Esc 关闭后返回原焦点', () => {
    const entry = document.createElement('button');
    entry.id = 'palette-entry';
    document.body.appendChild(entry);
    entry.focus();
    const reg = new ActionRegistry();
    reg.add({ id: 'view.theme', label: 'theme.title', group: 'view', run: () => undefined });
    openPalette(reg);
    const input = required(document.querySelector<HTMLInputElement>('.cmd-input'));
    const list = required(document.querySelector('.cmd-list'));
    const option = required(document.querySelector('.cmd-item'));
    expect(document.querySelector('.cmd-palette')?.getAttribute('role')).toBe('dialog');
    expect(input.getAttribute('role')).toBe('combobox');
    expect(input.getAttribute('aria-controls')).toBe(list.id);
    expect(list.getAttribute('role')).toBe('listbox');
    expect(option.getAttribute('role')).toBe('option');
    expect(option.getAttribute('aria-selected')).toBe('true');
    expect(input.getAttribute('aria-activedescendant')).toBe(option.id);
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(document.querySelector('.cmd-overlay')).toBeNull();
    expect(document.activeElement).toBe(entry);
  });
});
