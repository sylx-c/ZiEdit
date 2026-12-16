import { readClipboardText, writeClipboardTextChecked } from '../common/clipboard';
import { t } from '../common/i18n';
import { placeContextPopup, placeSubmenu } from '../common/popup';
import type { CtxMenuItem } from './chrome';
import { isCompositionKey } from '../common/composition-key';

export type ContextMenu = HTMLElement & { close: () => void };
let active: ContextMenu | null = null;

/**
 * 标准文本控件（<input> 文本类 / <textarea>）的应用内右键菜单：撤销、剪切、复制、粘贴、全选，跟随当前主题。
 * 剪贴板一律走应用的统一通道，不依赖浏览器对复制命令的权限；对控件内容的改写经编辑命令落稿，
 * 控件自己的撤销栈因此记得住这次删除与粘贴（命令不可用时退回直接改值并派发 input 事件，过滤框等监听方照常联动）。
 */
export function openEditableInputMenu(control: HTMLInputElement | HTMLTextAreaElement, x: number, y: number): ContextMenu {
  const writable = (): boolean => control.isConnected && !control.readOnly && !control.disabled;
  const range = (): { start: number; end: number } => {
    const start = control.selectionStart ?? control.value.length;
    return { start, end: control.selectionEnd ?? start };
  };
  const selected = (): string => {
    const { start, end } = range();
    return control.value.slice(start, end);
  };
  /** 菜单曾夺走焦点：先把焦点与选区还给控件，编辑命令才有作用对象。 */
  const focusRange = (): void => {
    control.focus({ preventScroll: true });
    try {
      const { start, end } = range();
      control.setSelectionRange(start, end);
    } catch { /* number 类输入框没有选区接口：按整值处理 */ }
  };
  const edit = (command: string, value?: string, fallback?: () => void): void => {
    let done = false;
    try { done = document.execCommand(command, false, value); } catch { done = false; }
    if (done) return;
    fallback?.();
    control.dispatchEvent(new Event('input', { bubbles: true }));
  };
  /** 编辑命令不可用时直接改写选区；数值等类型的输入框不支持选区接口（setRangeText 会抛错），退回按位置拼值。 */
  const replaceRange = (text: string, start: number, end: number): void => {
    try { control.setRangeText(text, start, end, 'end'); return; } catch { /* 该类型没有选区接口 */ }
    control.value = control.value.slice(0, start) + text + control.value.slice(end);
  };
  const cut = (): void => {
    const { start, end } = range();
    const before = control.value;
    focusRange();
    void writeClipboardTextChecked(control.value.slice(start, end)).then(ok => {
      // 写进剪贴板才删：写失败时一个字都不丢；读写间隙里内容或选区已变（用户又键入了）就不删，
      // 否则 execCommand('delete') 会删掉用户此刻的选区而不是当初那段
      if (!ok || !writable() || control.value !== before) return;
      const now = range();
      if (now.start !== start || now.end !== end) return;
      edit('delete', undefined, () => replaceRange('', start, end));
    });
  };
  const paste = (): void => {
    focusRange();
    void readClipboardText().then(text => {
      if (!text || !writable()) return;
      const { start, end } = range();
      edit('insertText', text, () => replaceRange(text, start, end));
    });
  };
  return openContextMenu([
    [t('act.undo'), writable() ? () => edit('undo') : null],
    'sep',
    [t('act.cut'), writable() && selected() ? cut : null],
    [t('act.copy'), selected() ? () => { void writeClipboardTextChecked(selected()); } : null],
    [t('act.paste'), writable() ? paste : null],
    'sep',
    [t('act.selectAll'), control.value ? () => { control.focus({ preventScroll: true }); try { control.select(); } catch { /* 没有选区接口的控件 */ } } : null],
  ], x, y);
}

/** Shared mouse/keyboard menu. Fixed submenus escape the scrollable parent. */
export function openContextMenu(items: CtxMenuItem[], x: number, y: number): ContextMenu {
  active?.close();
  const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const root = document.createElement('div') as unknown as ContextMenu;
  root.className = 'ctx-menu';
  root.setAttribute('role', 'menu');
  root.tabIndex = -1;
  let closed = false;
  const close = (restore = true): void => {
    if (closed) return;
    closed = true;
    document.removeEventListener('pointerdown', outside, true);
    document.removeEventListener('click', outside, true);
    document.removeEventListener('keydown', onKey, true);
    window.removeEventListener('resize', resize);
    root.remove();
    if (active === root) active = null;
    if (restore && previous?.isConnected) previous.focus({ preventScroll: true });
  };
  root.close = () => close();
  const outside = (event: Event): void => { if (!root.contains(event.target as Node)) close(false); };
  const resize = (): void => close();
  const entries = (host: HTMLElement): HTMLElement[] => [...host.children].filter((node): node is HTMLElement =>
    node instanceof HTMLElement && node.getAttribute('role')?.startsWith('menuitem') === true && node.getAttribute('aria-disabled') !== 'true');
  const hideSiblings = (row: HTMLElement): void => {
    for (const other of row.parentElement?.children ?? []) {
      if (other !== row) other.setAttribute('aria-expanded', 'false');
    }
  };
  const add = (item: CtxMenuItem, host: HTMLElement): void => {
    const row = document.createElement('div');
    if (item === 'sep') {
      row.className = 'ctx-sep'; row.setAttribute('role', 'separator'); host.append(row); return;
    }
    const [text, fn, children] = item;
    row.className = children?.length ? 'ctx-parent' : 'ctx-action';
    row.setAttribute('role', 'menuitem');
    row.tabIndex = -1;
    const label = document.createElement('span'); label.className = 'ctx-label';
    // Existing callers prefix checkmarks; render them in a stable leading column.
    const mark = document.createElement('span'); mark.className = 'ctx-check'; mark.setAttribute('aria-hidden', 'true');
    const checked = /^[✓✔]\s*/.exec(text);
    if (checked) mark.textContent = '✓';
    label.textContent = text.replace(/^[✓✔]\s*|^　/, '');
    // 菜单项不挂悬停提示：文字就在眼前，提示只会盖住相邻条目
    row.append(mark, label);
    if (children?.length) {
      row.setAttribute('aria-haspopup', 'menu'); row.setAttribute('aria-expanded', 'false');
      const arrow = document.createElement('span'); arrow.className = 'ctx-arrow'; arrow.textContent = '▸'; arrow.setAttribute('aria-hidden', 'true');
      const sub = document.createElement('div'); sub.className = 'ctx-sub'; sub.setAttribute('role', 'menu');
      // 子菜单里的项递归处理：叶子、分隔线，或再带一层子菜单的父项
      for (const child of children) add(child, sub);
      row.append(arrow, sub);
      const show = (): void => { hideSiblings(row); row.setAttribute('aria-expanded', 'true'); placeSubmenu(row, sub); };
      row.addEventListener('mouseenter', show);
      row.addEventListener('mouseleave', () => { if (!row.contains(document.activeElement)) row.setAttribute('aria-expanded', 'false'); });
      row.addEventListener('click', event => { event.stopPropagation(); show(); });
    } else {
      row.setAttribute('aria-disabled', String(!fn));
      if (!fn) row.classList.add('disabled');
      row.addEventListener('mouseenter', () => hideSiblings(row));
      row.addEventListener('click', event => {
        event.stopPropagation();
        if (!fn) return;
        close(); fn();
      });
    }
    host.append(row);
  };
  const onKey = (event: KeyboardEvent): void => {
    if (isCompositionKey(event)) return;
    if (!['ArrowDown', 'ArrowUp', 'ArrowRight', 'ArrowLeft', 'Home', 'End', 'Enter', ' ', 'Escape', 'Tab'].includes(event.key)) return;
    event.preventDefault(); event.stopImmediatePropagation();
    if (event.key === 'Escape' || event.key === 'Tab') { close(); return; }
    const focused = document.activeElement as HTMLElement;
    const row = root.contains(focused) && focused !== root ? focused.closest<HTMLElement>('[role^=menuitem]') : null;
    const host = row?.parentElement ?? root;
    const options = entries(host), at = row ? options.indexOf(row) : -1;
    if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) {
      const index = event.key === 'Home' ? 0 : event.key === 'End' ? options.length - 1
        : at < 0 ? (event.key === 'ArrowUp' ? options.length - 1 : 0)
        : (at + (event.key === 'ArrowDown' ? 1 : -1) + options.length) % options.length;
      options[index]?.focus();
    } else if (event.key === 'ArrowLeft' && host !== root) {
      host.parentElement?.setAttribute('aria-expanded', 'false'); host.parentElement?.focus();
    } else if (event.key === 'ArrowRight' && row?.classList.contains('ctx-parent')) {
      row.click(); focusSubmenu(row);
    } else if (event.key === 'Enter' || event.key === ' ') {
      row?.click();
      if (row?.classList.contains('ctx-parent')) focusSubmenu(row);
    }
  };
  function focusSubmenu(row: HTMLElement): void {
    const sub = row.querySelector<HTMLElement>('.ctx-sub');
    if (sub) entries(sub)[0]?.focus();
  }
  for (const item of items) add(item, root);
  root.addEventListener('scroll', event => {
    (event.target as HTMLElement).querySelectorAll('.ctx-parent[aria-expanded="true"]').forEach(row => { row.setAttribute('aria-expanded', 'false'); });
  }, { capture: true, passive: true });
  document.body.append(root);
  placeContextPopup(root, x, y);
  document.addEventListener('pointerdown', outside, true);
  document.addEventListener('click', outside, true);
  document.addEventListener('keydown', onKey, true);
  window.addEventListener('resize', resize);
  active = root;
  // Focusing the menu guards global shortcuts without changing editor selections.
  root.focus({ preventScroll: true });
  return root;
}
