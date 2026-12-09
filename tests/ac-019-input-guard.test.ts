// @vitest-environment jsdom
// 全局快捷键的输入控件焦点守卫：焦点在普通表单输入控件（侧栏文件树过滤框等）里时，
// 文本编辑与行内导航组合键交还输入框本身，不被全局编辑器 / 标签动作劫持；Ctrl+W 不关标签。
// 整份文件只启动一次壳层：每次启动都会往 document 上再挂一组全局 keydown 监听，重复启动会互相串场。
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { shell, settle, startShell } from './shell-behavior-harness';

const A = 'C:\\a.txt', B = 'C:\\b.txt';
let field: HTMLInputElement;

function press(target: EventTarget, init: KeyboardEventInit): KeyboardEvent {
  const event = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init });
  target.dispatchEvent(event);
  return event;
}

beforeAll(async () => { await startShell(); });
beforeEach(async () => {
  for (let i = shell.store.tabs.length - 1; i >= 0; i--) shell.store.close(i);
  shell.cli([A, B]);
  await settle();
  // 不在弹层里的普通输入框：与文件树过滤框同一处境（右侧编辑区开着可编辑文档）
  field = document.createElement('input');
  field.className = 'probe-filter';
  document.getElementById('sidebar')!.append(field);
  field.focus();
});
afterEach(() => {
  vi.restoreAllMocks();
  for (const mask of document.querySelectorAll<HTMLElement>('.ov-mask, .cmd-overlay')) mask.remove();
  field.remove();
});
afterAll(() => {
  for (let i = shell.store.tabs.length - 1; i >= 0; i--) shell.store.close(i);
});

describe('输入控件焦点守卫', () => {
  it('焦点在输入框：粘贴 / 全选 / 撤销 / 重做 / 复制 / 剪切不派发全局动作，事件不被拦截', () => {
    const run = vi.spyOn(shell.actions, 'run');
    for (const key of ['v', 'a', 'z', 'y', 'c', 'x']) {
      const event = press(field, { key, ctrlKey: true });
      expect(event.defaultPrevented, `Ctrl+${key.toUpperCase()} 应交还输入框`).toBe(false);
    }
    expect(press(field, { key: 'V', ctrlKey: true, shiftKey: true }).defaultPrevented, 'Ctrl+Shift+V').toBe(false);
    for (const key of ['ArrowLeft', 'ArrowRight', 'Backspace', 'Home', 'End']) {
      expect(press(field, { key, ctrlKey: true }).defaultPrevented, `Ctrl+${key}`).toBe(false);
    }
    expect(run).not.toHaveBeenCalled();
    expect(shell.store.tabs).toHaveLength(2);
  });

  it('焦点在输入框：Ctrl+W 被拦截，不关当前标签', () => {
    const run = vi.spyOn(shell.actions, 'run');
    const event = press(field, { key: 'w', ctrlKey: true });
    expect(event.defaultPrevented).toBe(true);
    expect(run).not.toHaveBeenCalled();
    expect(shell.store.tabs.map(tab => tab.path)).toEqual([A, B]);
    expect(shell.store.active()?.path).toBe(B);
  });

  it('Escape：有内容先清空并通知（文件树即时还原）且保持焦点；再按一次失焦归还工作台', () => {
    const onInput = vi.fn();
    field.addEventListener('input', onInput);
    field.value = 'notes';
    press(field, { key: 'Escape' });
    expect([field.value, onInput.mock.calls.length, document.activeElement]).toEqual(['', 1, field]);
    press(field, { key: 'Escape' });
    expect(document.activeElement).not.toBe(field);
    expect(shell.store.tabs).toHaveLength(2);
  });

  it('全局面板键照常：命令面板（Ctrl+Shift+P）仍可唤起', () => {
    const run = vi.spyOn(shell.actions, 'run');
    press(field, { key: 'P', ctrlKey: true, shiftKey: true });
    expect(run).toHaveBeenCalledWith('tools.palette');
  });

  it('焦点回到工作台后全局快捷键照旧（守卫不外溢）：Ctrl+W 仍关标签，Ctrl+V 仍走编辑器粘贴', () => {
    field.blur();
    const run = vi.spyOn(shell.actions, 'run');
    expect(press(document.body, { key: 'w', ctrlKey: true }).defaultPrevented).toBe(true);
    expect(run).toHaveBeenCalledWith('file.closeTab');
    expect(shell.store.tabs.map(tab => tab.path)).toEqual([A]);
    press(document.body, { key: 'v', ctrlKey: true });
    expect(run).toHaveBeenCalledWith('edit.paste'); // 仍派发到编辑器粘贴（是否执行取决于此刻有没有可编辑面）
  });

  it('编辑器内部的原生输入控件不算表单控件，守卫不误伤', () => {
    const inner = document.createElement('textarea');
    const editor = document.createElement('div');
    editor.className = 'cm-editor';
    editor.append(inner);
    document.body.append(editor);
    inner.focus();
    const run = vi.spyOn(shell.actions, 'run');
    press(inner, { key: 'z', ctrlKey: true });
    expect(run).toHaveBeenCalledWith('edit.undo');
    editor.remove();
  });
});
