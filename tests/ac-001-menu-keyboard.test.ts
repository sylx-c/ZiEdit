// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ActionRegistry, bindStatusHint, buildMenubar, dlgPrompt, overlayDialog, type OverlayMask } from '../src/shell/chrome';
import { openPalette } from '../src/shell/palette-theme';
import { t } from '../src/common/i18n';

afterEach(() => {
  for (const el of [...document.querySelectorAll<OverlayMask>('.ov-mask, .cmd-overlay')]) {
    if (typeof el.close === 'function') el.close();
    else el.remove();
  }
  document.body.replaceChildren();
});

describe('001 菜单键盘操作', () => {
  it('上下跳过禁用项，左右进入退出子菜单，Enter 执行动作', () => {
    const root = document.createElement('div'); document.body.append(root);
    const run = vi.fn();
    const registry = new ActionRegistry();
    registry.add({ id: 'one', label: 'One', group: 'file', run });
    registry.add({ id: 'disabled', label: 'Disabled', group: 'file', run, enabled: () => false });
    const ctl = buildMenubar(root, [{ label: 'File', entries: () => [
      { action: 'one' }, { action: 'disabled' }, { label: 'Sub', children: () => [{ action: 'one' }] },
    ] }], registry);
    const key = (k: string) => document.activeElement?.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true }));
    ctl.open(0);
    key('ArrowDown');
    expect(document.activeElement?.classList.contains('has-sub')).toBe(true);
    key('ArrowRight');
    expect(document.activeElement?.parentElement?.classList.contains('sub')).toBe(true);
    key('ArrowLeft');
    expect(document.activeElement?.classList.contains('has-sub')).toBe(true);
    key('ArrowRight'); key('Enter');
    expect(run).toHaveBeenCalledTimes(1);
    expect(root.querySelector('.menu-item.open')).toBeNull();
    ctl.dispose(); root.remove();
  });

  it('Escape 关闭并恢复原焦点，卸载后移除键盘拦截', () => {
    const input = document.createElement('input'); const root = document.createElement('div');
    document.body.append(input, root); input.focus();
    const ctl = buildMenubar(root, [{ label: 'File', entries: () => [] }], new ActionRegistry());
    ctl.open(0);
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    expect(root.querySelector('.menu-item.open')).toBeNull(); expect(document.activeElement).toBe(input);
    ctl.dispose();
    const event = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    document.dispatchEvent(event); expect(event.defaultPrevented).toBe(false);
    root.remove(); input.remove();
  });

  it('鼠标点选菜单动作后还原原焦点须带 preventScroll（避免把阅读视口拽回离屏光标）', () => {
    const editor = document.createElement('div'); editor.tabIndex = 0;
    const root = document.createElement('div');
    document.body.append(editor, root);
    editor.focus();
    const focusSpy = vi.spyOn(editor, 'focus');
    const run = vi.fn();
    const registry = new ActionRegistry();
    registry.add({ id: 'switch', label: 'Switch', group: 'view', run });
    const ctl = buildMenubar(root, [{ label: 'View', entries: () => [{ action: 'switch' }] }], registry);
    const menuItem = root.querySelector<HTMLElement>('.menu-item');
    expect(menuItem).not.toBeNull();
    if (!menuItem) return;
    menuItem.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
    menuItem.focus();
    menuItem.click();
    root.querySelector<HTMLElement>('.menu-action')?.click();
    expect(run).toHaveBeenCalledTimes(1);
    expect(focusSpy).toHaveBeenCalledWith({ preventScroll: true });
    focusSpy.mockRestore();
    ctl.dispose(); root.remove(); editor.remove();
  });
});

describe('弹窗遮罩防拖选误关、焦点归还与提示框同步聚焦', () => {
  it('输入框内拖选滑出到遮罩松手不误关；仅起止均在遮罩上才关闭', () => {
    const body = document.createElement('div');
    const input = document.createElement('input');
    body.append(input);
    const onClose = vi.fn();
    const mask = overlayDialog('测试弹窗', body, onClose);
    document.body.append(mask);

    // 模拟在输入框按下、拖出到遮罩松开：不得误关
    input.dispatchEvent(new Event('pointerdown', { bubbles: true }));
    mask.dispatchEvent(new Event('pointerup', { bubbles: true }));
    expect(mask.isConnected).toBe(true);
    expect(onClose).not.toHaveBeenCalled();

    // 起止均在遮罩自身：正常关闭
    mask.dispatchEvent(new Event('pointerdown', { bubbles: true }));
    mask.dispatchEvent(new Event('pointerup', { bubbles: true }));
    expect(mask.isConnected).toBe(false);
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('关闭弹窗优先归还 previousFocus（即使页面存在编辑器）；仅在 previousFocus 脱离 DOM 时回退可见编辑器', () => {
    const trigger = document.createElement('button');
    const editorWrap = document.createElement('div');
    editorWrap.className = 'cm-editor';
    const cmContent = document.createElement('div');
    cmContent.className = 'cm-content';
    cmContent.tabIndex = 0;
    editorWrap.append(cmContent);
    document.body.append(trigger, editorWrap);

    trigger.focus();
    const m1 = overlayDialog('A', document.createElement('div'), () => {});
    document.body.append(m1);
    m1.close();
    expect(document.activeElement).toBe(trigger);

    // previousFocus 脱离 DOM 后，才回退到可见编辑器
    trigger.focus();
    const m2 = overlayDialog('B', document.createElement('div'), () => {});
    document.body.append(m2);
    trigger.remove();
    m2.close();
    expect(document.activeElement).toBe(cmContent);
  });

  it('dlgPrompt 挂载当帧 0ms 同步聚焦输入框并具备无障碍标签', async () => {
    const p = dlgPrompt('跳转到行', '42');
    const input = document.querySelector<HTMLInputElement>('input.dlg-input');
    expect(input).not.toBeNull();
    if (!input) return;
    expect(document.activeElement).toBe(input);
    expect(input.getAttribute('aria-label')).toBe('跳转到行');
    expect(input.labels?.[0]?.textContent).toBe('跳转到行');
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    await expect(p).resolves.toBeNull();
  });
});

describe('命令面板同步聚焦、背景隔离、容器级键盘导航与禁用项原因展示', () => {
  it('打开当帧即同步聚焦并设置背景 inert，容器级方向键/Escape 生效，关闭后恢复背景与焦点', () => {
    const bgBtn = document.createElement('button');
    document.body.append(bgBtn);
    bgBtn.focus();

    const runA = vi.fn();
    const runB = vi.fn();
    const reg = new ActionRegistry();
    reg.add({ id: 'a', label: 'Alpha', group: 'file', run: runA });
    reg.add({ id: 'b', label: 'Beta', group: 'file', run: runB });
    openPalette(reg);

    const input = document.querySelector<HTMLInputElement>('.cmd-input');
    const palette = document.querySelector<HTMLElement>('.cmd-palette');
    expect(document.activeElement).toBe(input);
    expect(bgBtn.hasAttribute('inert')).toBe(true);

    // 焦点移至容器自身时方向键与 Escape 仍可用
    palette?.focus();
    palette?.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }));
    expect(document.querySelectorAll('.cmd-item')[1]?.classList.contains('selected')).toBe(true);
    palette?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    expect(document.querySelector('.cmd-overlay')).toBeNull();
    expect(bgBtn.hasAttribute('inert')).toBe(false);
    expect(document.activeElement).toBe(bgBtn);
  });

  it('搜索结果后段以置灰样式展示命中的禁用命令及其不可用原因，点击/回车只播报原因不报错', () => {
    const hint = document.createElement('span');
    document.body.append(hint);
    bindStatusHint(hint);

    const runEnabled = vi.fn();
    const runDisabled = vi.fn();
    const reg = new ActionRegistry();
    reg.add({ id: 'ok', label: 'Format JSON', group: 'edit', run: runEnabled });
    reg.add({
      id: 'locked',
      label: 'Format XML',
      group: 'edit',
      availability: () => ({ enabled: false, reasonKey: 'action.readOnly' }),
      run: runDisabled,
    });

    openPalette(reg);
    const input = document.querySelector<HTMLInputElement>('.cmd-input');
    expect(input).not.toBeNull();
    if (!input) return;
    input.value = 'format';
    input.dispatchEvent(new Event('input', { bubbles: true }));

    const items = [...document.querySelectorAll<HTMLElement>('.cmd-item')];
    expect(items).toHaveLength(2);
    expect(items[0]?.classList.contains('disabled')).toBe(false);
    expect(items[1]?.classList.contains('disabled')).toBe(true);
    expect(items[1]?.getAttribute('aria-disabled')).toBe('true');
    expect(items[1]?.textContent).toContain(t('action.readOnly'));

    items[1]?.click();
    expect(runDisabled).not.toHaveBeenCalled();
    expect(hint.textContent).toContain(t('action.readOnly'));
    expect(document.querySelector('.cmd-overlay')).toBeNull();
  });

  it('index.html 中的工具栏与侧栏拖拽柄声明规范 ARIA 角色', () => {
    const html = readFileSync(path.resolve('index.html'), 'utf8');
    const doc = new DOMParser().parseFromString(html, 'text/html');
    expect(doc.getElementById('toolbar')?.getAttribute('role')).toBe('toolbar');
    expect(doc.getElementById('sbResize')?.getAttribute('role')).toBe('separator');
    expect(doc.getElementById('sbResize')?.getAttribute('aria-orientation')).toBe('vertical');
  });
});
