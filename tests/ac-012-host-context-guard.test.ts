// @vitest-environment jsdom
// 宿主与右键兜底契约（US2）：
// ① 没有被具体界面消费的 contextmenu 一律取消默认行为——任何位置都不漏出 WebView2 / WKWebView 自带的菜单；
// ② 标准文本控件（<input> 文本类 / <textarea>）的右键交给应用内的主题化编辑菜单：撤销 / 剪切 / 复制 / 粘贴 / 全选，
//    可用性随控件状态（只读、禁用、有无选区、有无内容）变化，动作落到控件本身并派发 input 事件；
// ③ 浏览器网页快捷键（刷新、强制刷新、打印、查看源码、光标浏览，正式构建另含开发者工具）一律拦下，
//    应用自己处理过的按键不重复接管；
// ④ 宿主侧（Windows：WebView2 设置硬设）与前端兜底互为对照；权限清单覆盖富文本剪贴板写入。
// 四层：守卫的单元契约 → 文本编辑菜单的单元契约 → 宿主侧的源码契约 → 经壳层启动的端到端。
import { required } from './required';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readClipboardText, writeClipboardTextChecked } from '../src/common/clipboard';
import { t } from '../src/common/i18n';
import {
  installBrowserShortcutGuard, installDefaultContextMenuGuard, resetUiGuardsForTest, textControlAt,
} from '../src/common/ui-guards';
import { openEditableInputMenu } from '../src/shell/context-menu';
import { startShell, settle } from './shell-behavior-harness';

vi.mock('../src/shell/context-menu', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/shell/context-menu')>();
  // 包一层只为观察：壳层启动时把控件与坐标原样交给它
  return { ...actual, openEditableInputMenu: vi.fn((...args: Parameters<typeof actual.openEditableInputMenu>) => actual.openEditableInputMenu(...args)) };
});
vi.mock('../src/common/clipboard', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/common/clipboard')>();
  return { ...actual, readClipboardText: vi.fn(async () => ''), writeClipboardTextChecked: vi.fn(async () => true) };
});

const fire = (target: Element, type: string, init: MouseEventInit = {}): Event => {
  const event = new MouseEvent(type, { bubbles: true, cancelable: true, ...init });
  target.dispatchEvent(event);
  return event;
};
const settleAsync = async (): Promise<void> => { for (let round = 0; round < 20; round++) await Promise.resolve(); };
const disposers: Array<() => void> = [];
const mount = <T extends HTMLElement>(el: T): T => { document.body.append(el); return el; };
const input = (attrs: Record<string, string> = {}, value = ''): HTMLInputElement => {
  const el = document.createElement('input');
  for (const [name, attr] of Object.entries(attrs)) el.setAttribute(name, attr);
  el.value = value;
  return el;
};

beforeEach(() => { resetUiGuardsForTest(); document.body.replaceChildren(); });
afterEach(() => { for (const dispose of disposers.splice(0)) dispose(); resetUiGuardsForTest(); vi.restoreAllMocks(); });

// ── ① 右键兜底 ──

describe('右键兜底：未被消费的 contextmenu 100% 取消默认行为', () => {
  it('任意位置的右键都被取消：普通元素、按钮、表格、可编辑区、下拉框、禁用的控件', () => {
    disposers.push(installDefaultContextMenuGuard());
    const targets = ['div', 'button', 'td', 'select', 'section'].map(name => document.createElement(name));
    const editable = mount(document.createElement('div')); editable.contentEditable = 'true'; targets.push(editable);
    const disabled = mount(input({ disabled: '' })); targets.push(disabled);
    targets.filter(target => !target.isConnected).forEach(target => { mount(target); });
    for (const target of targets) {
      const event = fire(target, 'contextmenu');
      expect(event.defaultPrevented, `<${target.tagName.toLowerCase()}> 的右键不该漏出浏览器菜单`).toBe(true);
    }
    // 事件冒泡到 window 之后的最终状态同样是「已取消」
    expect(fire(document.documentElement, 'contextmenu').defaultPrevented).toBe(true);
  });

  it('具体界面已经给出自己的菜单（已取消默认行为）：兜底不再介入，也不弹文本控件菜单', () => {
    const onEditableInputContextMenu = vi.fn();
    disposers.push(installDefaultContextMenuGuard({ onEditableInputContextMenu }));
    // 渲染面 / 编辑器自己处理右键：先取消默认行为再弹自己的菜单
    const surface = mount(Object.assign(document.createElement('div'), { className: 'md-pm-surface' }));
    surface.addEventListener('contextmenu', event => event.preventDefault());
    const field = mount(input({}, 'x'));
    surface.append(field);
    fire(surface, 'contextmenu');
    fire(field, 'contextmenu');
    expect(onEditableInputContextMenu).not.toHaveBeenCalled();
  });

  it('标准文本控件（<input> 文本类 / <textarea>）与禁用态：取消默认行为；可编辑的交给壳层的文本编辑菜单', () => {
    const onEditableInputContextMenu = vi.fn();
    disposers.push(installDefaultContextMenuGuard({ onEditableInputContextMenu }));
    const cases: Array<[HTMLInputElement | HTMLTextAreaElement, boolean]> = [
      [input(), true], [input({ type: 'text' }), true], [input({ type: 'search' }), true], [input({ type: 'url' }), true],
      [input({ type: 'email' }), true], [input({ type: 'tel' }), true], [input({ type: 'number' }), true], [input({ type: 'password' }), true],
      [document.createElement('textarea'), true],
      [input({ readonly: '' }), true],
      [input({ disabled: '' }), false],
      [input({ type: 'checkbox' }), false], [input({ type: 'radio' }), false], [input({ type: 'button' }), false],
      [input({ type: 'submit' }), false], [input({ type: 'file' }), false], [input({ type: 'color' }), false], [input({ type: 'range' }), false],
    ];
    for (const [control, routed] of cases) {
      mount(control);
      const event = fire(control, 'contextmenu', { clientX: 31, clientY: 47 });
      expect(event.defaultPrevented, `<${control.tagName.toLowerCase()} type="${control.getAttribute('type') ?? ''}"> 的右键应被取消`).toBe(true);
      if (routed) {
        expect(onEditableInputContextMenu).toHaveBeenLastCalledWith(control, event);
        expect(textControlAt(control)).toBe(control);
      } else {
        expect(onEditableInputContextMenu).not.toHaveBeenCalled();
        // 禁用的文本控件仍被识别为文本控件（只是不弹菜单）；按钮、复选、文件等类型根本不算文本控件
        if (control.hasAttribute('disabled')) expect(textControlAt(control)).toBe(control);
        else expect(textControlAt(control)).toBeNull();
      }
      onEditableInputContextMenu.mockClear();
      control.remove();
    }
  });

  it('壳层没有提供菜单回调时同样只是取消默认行为，不抛错；卸载后恢复原状', () => {
    const dispose = installDefaultContextMenuGuard();
    const field = mount(input({}, 'abc'));
    expect(() => fire(field, 'contextmenu')).not.toThrow();
    expect(fire(field, 'contextmenu').defaultPrevented).toBe(true);
    dispose();
    expect(fire(field, 'contextmenu').defaultPrevented).toBe(false);
  });
});

// ── ② 应用内的文本编辑菜单 ──

interface Row { label: string; disabled: boolean }
const rows = (): Row[] => [...document.querySelectorAll('.ctx-menu > .ctx-action')]
  .map(row => ({ label: row.querySelector('.ctx-label')?.textContent ?? '', disabled: row.getAttribute('aria-disabled') === 'true' }));
/** 各项是否可用：{ 撤销: true, … } */
const availability = (): Record<string, boolean> => Object.fromEntries(rows().map(row => [row.label, !row.disabled]));
const LABELS = () => [t('act.undo'), t('act.cut'), t('act.copy'), t('act.paste'), t('act.selectAll')];
const click = (label: string): void => {
  const row = [...document.querySelectorAll<HTMLElement>('.ctx-menu > .ctx-action')]
    .find(candidate => candidate.querySelector('.ctx-label')?.textContent === label);
  expect(row, `菜单里应有「${label}」`).toBeTruthy();
  required(row).click();
};
const closeMenus = (): void => { document.querySelectorAll('.ctx-menu').forEach(menu => { menu.remove(); }); };

describe('标准文本控件的应用内右键菜单', () => {
  let execCommand: ReturnType<typeof vi.fn>;
  beforeEach(() => {
    execCommand = vi.fn(() => false);
    Object.defineProperty(document, 'execCommand', { configurable: true, writable: true, value: execCommand });
    vi.mocked(readClipboardText).mockResolvedValue('');
    vi.mocked(writeClipboardTextChecked).mockResolvedValue(true);
  });

  it('是应用自己的主题化菜单：撤销 / 剪切 / 复制 / 粘贴 / 全选，五项齐全', () => {
    const field = mount(input({}, 'hello world'));
    field.focus(); field.setSelectionRange(6, 11);
    const menu = openEditableInputMenu(field, 120, 80);
    expect(menu.classList.contains('ctx-menu')).toBe(true);
    expect(menu.getAttribute('role')).toBe('menu');
    expect(rows().map(row => row.label)).toEqual(LABELS());
    expect(availability()).toEqual(Object.fromEntries(LABELS().map(label => [label, true])));
    closeMenus();
  });

  it('可用性随控件状态变化：没有选区时剪切 / 复制禁灰，没有内容时全选禁灰', () => {
    const empty = mount(input());
    openEditableInputMenu(empty, 0, 0);
    expect(availability()).toEqual({ [t('act.undo')]: true, [t('act.cut')]: false, [t('act.copy')]: false, [t('act.paste')]: true, [t('act.selectAll')]: false });
    closeMenus(); empty.remove();
    const plain = mount(input({}, 'abc')); plain.focus(); plain.setSelectionRange(1, 1);
    openEditableInputMenu(plain, 0, 0);
    expect(availability()).toEqual({ [t('act.undo')]: true, [t('act.cut')]: false, [t('act.copy')]: false, [t('act.paste')]: true, [t('act.selectAll')]: true });
  });

  it('只读控件：撤销、剪切、粘贴禁灰，复制与全选照常；禁用的控件：一切改写都不可用', () => {
    const readOnly = mount(input({ readonly: '' }, 'read only text'));
    readOnly.setSelectionRange(0, 4);
    openEditableInputMenu(readOnly, 0, 0);
    expect(availability()).toEqual({ [t('act.undo')]: false, [t('act.cut')]: false, [t('act.copy')]: true, [t('act.paste')]: false, [t('act.selectAll')]: true });
    click(t('act.cut')); // 禁灰的项点了不动作
    expect(readOnly.value).toBe('read only text');
    closeMenus(); readOnly.remove();
    const disabled = mount(input({ disabled: '' }, 'locked'));
    openEditableInputMenu(disabled, 0, 0);
    expect(availability()).toEqual({ [t('act.undo')]: false, [t('act.cut')]: false, [t('act.copy')]: false, [t('act.paste')]: false, [t('act.selectAll')]: true });
  });

  it('复制：选中的文本经应用的统一剪贴板通道写出；点完菜单收起、焦点回到控件', async () => {
    const field = mount(input({}, 'hello world'));
    field.focus(); field.setSelectionRange(6, 11);
    openEditableInputMenu(field, 120, 80);
    expect(document.activeElement?.classList.contains('ctx-menu')).toBe(true); // 菜单打开期间由菜单持焦点
    click(t('act.copy'));
    await settleAsync();
    expect(writeClipboardTextChecked).toHaveBeenCalledWith('world');
    expect(document.querySelector('.ctx-menu')).toBeNull();
    expect(document.activeElement).toBe(field);
  });

  it('剪切：写进剪贴板才删——写入成功后删掉选区、光标落在删除处并派发 input 事件；写入失败时一个字都不丢', async () => {
    const field = mount(input({}, 'hello world'));
    const typed = vi.fn();
    field.addEventListener('input', typed);
    field.focus(); field.setSelectionRange(6, 11);
    openEditableInputMenu(field, 0, 0);
    vi.mocked(writeClipboardTextChecked).mockResolvedValueOnce(false);
    click(t('act.cut'));
    await settleAsync();
    expect(writeClipboardTextChecked).toHaveBeenCalledWith('world');
    expect(field.value).toBe('hello world'); // 剪贴板写失败：不删
    expect(typed).not.toHaveBeenCalled();
    openEditableInputMenu(field, 0, 0);
    click(t('act.cut'));
    await settleAsync();
    expect(field.value).toBe('hello ');
    expect([field.selectionStart, field.selectionEnd]).toEqual([6, 6]);
    expect(typed).toHaveBeenCalledTimes(1); // 过滤框等监听 input 的地方照常联动
  });

  it('粘贴：读剪贴板 → 经编辑命令落稿（控件自己的撤销栈记得住）→ 替换选区；剪贴板为空时不动作', async () => {
    const field = mount(input({}, 'hello world'));
    const typed = vi.fn();
    field.addEventListener('input', typed);
    field.focus(); field.setSelectionRange(6, 11);
    vi.mocked(readClipboardText).mockResolvedValue('there');
    openEditableInputMenu(field, 0, 0);
    click(t('act.paste'));
    await settleAsync();
    expect(readClipboardText).toHaveBeenCalledTimes(1);
    expect(execCommand).toHaveBeenCalledWith('insertText', false, 'there');
    expect(field.value).toBe('hello there'); // 编辑命令不可用时退回直接改值
    expect(field.selectionStart).toBe(11);
    expect(typed).toHaveBeenCalledTimes(1);
    expect(typed.mock.calls[0][0].bubbles).toBe(true);
    vi.mocked(readClipboardText).mockResolvedValue('');
    openEditableInputMenu(field, 0, 0);
    click(t('act.paste'));
    await settleAsync();
    expect(field.value).toBe('hello there');
    expect(typed).toHaveBeenCalledTimes(1);
  });

  it('编辑命令可用时交给它（不在命令之外再改一次值）；撤销与全选作用于控件', async () => {
    const field = mount(input({}, 'hello world'));
    field.focus(); field.setSelectionRange(6, 11);
    execCommand.mockImplementation(() => true); // 浏览器自己完成了插入
    vi.mocked(readClipboardText).mockResolvedValue('X');
    openEditableInputMenu(field, 0, 0);
    click(t('act.paste'));
    await settleAsync();
    expect(execCommand).toHaveBeenCalledWith('insertText', false, 'X');
    expect(field.value).toBe('hello world'); // 值由浏览器改，菜单不再二次改写
    execCommand.mockClear();
    openEditableInputMenu(field, 0, 0);
    click(t('act.undo'));
    await settleAsync();
    expect(execCommand).toHaveBeenCalledWith('undo', false, undefined);
    openEditableInputMenu(field, 0, 0);
    document.body.focus();
    click(t('act.selectAll'));
    expect([field.selectionStart, field.selectionEnd]).toEqual([0, 11]);
    expect(document.activeElement).toBe(field);
  });

  it('文本域与数值输入框同样适用；控件已从页面移除时不再改写', async () => {
    const area = mount(document.createElement('textarea'));
    area.value = 'line one\nline two'; area.focus(); area.setSelectionRange(0, 4);
    vi.mocked(readClipboardText).mockResolvedValue('LINE');
    openEditableInputMenu(area, 0, 0);
    click(t('act.paste'));
    await settleAsync();
    expect(area.value).toBe('LINE one\nline two');
    const number = mount(input({ type: 'number' }, '42'));
    openEditableInputMenu(number, 0, 0);
    vi.mocked(readClipboardText).mockResolvedValue('7');
    click(t('act.paste'));
    await settleAsync();
    expect(number.value).toBe('427'); // 数值框没有选区接口：按光标在末尾处理
    const leaving = mount(input({}, 'stay'));
    openEditableInputMenu(leaving, 0, 0);
    leaving.remove(); // 菜单开着的时候对话框被关掉了
    click(t('act.paste'));
    await settleAsync();
    expect(leaving.value).toBe('stay');
  });
});

// ── ③ 浏览器快捷键兜底 ──

describe('浏览器快捷键兜底', () => {
  const press = (init: KeyboardEventInit): KeyboardEvent => {
    const event = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init });
    document.body.dispatchEvent(event);
    return event;
  };
  /** 这些组合在桌面软件里只可能是浏览器行为：一律拦下。 */
  const ALWAYS: Array<[string, KeyboardEventInit]> = [
    ['F5', { key: 'F5' }], ['F7（光标浏览）', { key: 'F7' }],
    ['Ctrl+R', { key: 'r', ctrlKey: true }], ['Cmd+R', { key: 'r', metaKey: true }],
    ['Ctrl+Shift+R（强制刷新）', { key: 'R', ctrlKey: true, shiftKey: true }], ['Cmd+Shift+R', { key: 'R', metaKey: true, shiftKey: true }],
    ['Ctrl+P（打印）', { key: 'p', ctrlKey: true }], ['Cmd+P', { key: 'p', metaKey: true }],
    ['Ctrl+U（查看源码）', { key: 'u', ctrlKey: true }], ['Cmd+U', { key: 'U', metaKey: true }],
  ];
  const DEVTOOLS: Array<[string, KeyboardEventInit]> = [
    ['F12', { key: 'F12' }], ['Ctrl+Shift+I', { key: 'I', ctrlKey: true, shiftKey: true }],
    ['Ctrl+Shift+J', { key: 'j', ctrlKey: true, shiftKey: true }], ['Ctrl+Shift+C', { key: 'c', ctrlKey: true, shiftKey: true }],
    ['Cmd+Shift+J（macOS 的开发者工具）', { key: 'J', metaKey: true, shiftKey: true }],
  ];
  /** 应用自己的按键与普通打字：不接管。 */
  const OWN: Array<[string, KeyboardEventInit]> = [
    ['Ctrl+S', { key: 's', ctrlKey: true }], ['Ctrl+C', { key: 'c', ctrlKey: true }], ['Ctrl+Z', { key: 'z', ctrlKey: true }],
    ['Ctrl+F', { key: 'f', ctrlKey: true }], ['Ctrl+/', { key: '/', ctrlKey: true }],
    ['Ctrl+Shift+P（命令面板）', { key: 'P', ctrlKey: true, shiftKey: true }], ['Ctrl+Shift+Z（重做）', { key: 'Z', ctrlKey: true, shiftKey: true }],
    ['裸字母 r / p / u / f5', { key: 'r' }], ['大写 R', { key: 'R' }],
    ['Alt+Left（应用的前进后退）', { key: 'ArrowLeft', altKey: true }], ['Alt+F5', { key: 'F5', altKey: true }],
    ['Escape', { key: 'Escape' }], ['F1', { key: 'F1' }], ['F11', { key: 'F11' }], ['Enter', { key: 'Enter' }],
  ];

  it('刷新、强制刷新、打印、查看源码、光标浏览：不论构建类型一律拦下', () => {
    disposers.push(installBrowserShortcutGuard({ allowDevShortcuts: true }));
    for (const [name, init] of ALWAYS) expect(press(init).defaultPrevented, `${name} 应被拦下`).toBe(true);
  });
  it('正式构建：开发者工具的组合键一并拦下；开发构建：保留给开发者', () => {
    disposers.push(installBrowserShortcutGuard({ allowDevShortcuts: false }));
    for (const [name, init] of DEVTOOLS) expect(press(init).defaultPrevented, `${name} 在正式构建里应被拦下`).toBe(true);
    disposers.splice(0).forEach(dispose => { dispose(); });
    disposers.push(installBrowserShortcutGuard({ allowDevShortcuts: true }));
    for (const [name, init] of DEVTOOLS) expect(press(init).defaultPrevented, `${name} 在开发构建里应保留`).toBe(false);
  });
  it('缺省跟随构建类型（测试环境即开发构建）：不拦开发者工具', () => {
    disposers.push(installBrowserShortcutGuard());
    expect(press({ key: 'F12' }).defaultPrevented).toBe(false);
    expect(press({ key: 'F5' }).defaultPrevented).toBe(true);
  });
  it('应用自己的按键与普通打字不受影响', () => {
    disposers.push(installBrowserShortcutGuard({ allowDevShortcuts: false }));
    for (const [name, init] of OWN) expect(press(init).defaultPrevented, `${name} 不该被接管`).toBe(false);
  });
  it('应用已经处理过的按键不重复接管：F5 在应用里是「重新加载文件」', () => {
    disposers.push(installBrowserShortcutGuard({ allowDevShortcuts: false }));
    let handled = 0;
    const onKey = (event: KeyboardEvent): void => { if (event.key === 'F5') { handled++; event.preventDefault(); } };
    document.addEventListener('keydown', onKey);
    try {
      const event = new KeyboardEvent('keydown', { key: 'F5', bubbles: true, cancelable: true });
      const preventDefault = vi.spyOn(event, 'preventDefault');
      document.body.dispatchEvent(event);
      expect(handled).toBe(1);
      expect(preventDefault).toHaveBeenCalledTimes(1); // 只有应用那一次
    } finally { document.removeEventListener('keydown', onKey); }
  });
  it('卸载后不再拦', () => {
    const dispose = installBrowserShortcutGuard({ allowDevShortcuts: false });
    expect(press({ key: 'F5' }).defaultPrevented).toBe(true);
    dispose();
    expect(press({ key: 'F5' }).defaultPrevented).toBe(false);
  });
});

// ── ④ 宿主侧 ──

describe('宿主侧：WebView2 设置硬设与剪贴板权限（与前端兜底互为对照）', () => {
  const read = (path: string): string => readFileSync(resolve(__dirname, path), 'utf8');

  it('主窗口建窗后关闭 WebView2 自带的菜单、状态条、缩放、错误页、快捷键、自动填充、手势缩放与滑动导航', () => {
    const host = read('../src-tauri/src/lib.rs');
    const start = host.indexOf('fn harden_webview2_settings(');
    expect(start).toBeGreaterThanOrEqual(0);
    const body = host.slice(start, host.indexOf('pub fn run()', start));
    for (const setter of [
      'SetAreDefaultContextMenusEnabled(false)', // 宿主层彻底禁止 Edge 右键菜单
      'SetIsStatusBarEnabled(false)', 'SetIsZoomControlEnabled(false)', 'SetIsBuiltInErrorPageEnabled(false)', 'SetAreHostObjectsAllowed(false)',
      'SetAreBrowserAcceleratorKeysEnabled(false)', // F5 / Ctrl+R / Ctrl+P / Ctrl+U / F7 / F12 / Alt+左右
      'SetIsPasswordAutosaveEnabled(false)', 'SetIsGeneralAutofillEnabled(false)', 'SetIsPinchZoomEnabled(false)', 'SetIsSwipeNavigationEnabled(false)',
    ]) expect(body, `宿主硬设缺 ${setter}`).toContain(setter);
    // 建窗后对主窗口执行；只作用于 Windows
    expect(host).toMatch(/ww\.with_webview\(\|webview\| harden_webview2_settings\(&webview\)\)/);
    // 主窗口构建：关自动填充、缩放热键与浏览器扩展
    const window = host.slice(host.indexOf('tauri::WebviewWindowBuilder::new('), host.indexOf('.setup(', host.indexOf('tauri::WebviewWindowBuilder::new(')));
    expect(window).toContain('.general_autofill_enabled(false)');
    expect(window).toContain('.zoom_hotkeys_enabled(false)');
    expect(window).toContain('.browser_extensions_enabled(false)');
  });

  it('主窗和离线打印窗共享受控浏览器参数解析，隔离构建零源码篡改且不注入反节流开关', () => {
    const host = read('../src-tauri/src/lib.rs');
    const hostProd = host.split('#[cfg(test)]')[0];
    const pdf = read('../src-tauri/src/export/pdf.rs');
    const gate = read('./gates/prepare-gate-build.mjs');
    expect(hostProd.match(/const WEBVIEW2_BASE_BROWSER_ARGS:/g)).toHaveLength(1);
    expect(hostProd).toMatch(/WEBVIEW2_BASE_BROWSER_ARGS: &str =\s*"--disable-background-networking --disable-component-update --disable-domain-reliability --no-pings"/);
    expect(hostProd).toContain('fn effective_webview2_browser_args() -> String');
    expect(hostProd).toContain('ZIEDIT_GATE_CDP_PORT');
    expect(hostProd).not.toContain('disable-background-timer-throttling');
    expect(hostProd).not.toContain('CalculateNativeWinOcclusion');
    expect(hostProd.match(/\.additional_browser_args\([^)]+\)/g)).toEqual(['.additional_browser_args(&browser_args)']);
    expect(pdf).toContain('crate::effective_webview2_browser_args()');
    expect(pdf.match(/\.additional_browser_args\([^)]+\)/g)).toEqual(['.additional_browser_args(&browser_args)']);
    expect(gate).not.toContain('GATE_BROWSER_ARGS');
    expect(gate).not.toContain('.additional_browser_args(');
    expect(gate).not.toContain('disable-background-timer-throttling');
  });

  it('依赖只加在 Windows 目标下，版本与锁文件一致（零新增跨平台 crate）', () => {
    const cargo = read('../src-tauri/Cargo.toml');
    const windowsDeps = cargo.split("[target.'cfg(windows)'.dependencies]")[1].split(/\n\[/)[0];
    expect(windowsDeps).toContain('webview2-com = "0.39.1"');
    expect(windowsDeps).toContain('windows-core = "0.62.2"');
    const general = cargo.split('[dependencies]')[1].split(/\n\[/)[0];
    expect(general).not.toContain('webview2-com');
    expect(general).not.toContain('windows-core');
    const lock = read('../src-tauri/Cargo.lock');
    expect(lock).toMatch(/name = "webview2-com"\r?\nversion = "0\.39\.1"/);
    expect(lock).toMatch(/name = "windows-core"\r?\nversion = "0\.62\.2"/);
  });

  it('主窗口权限：富文本剪贴板写入已授权（「复制为 HTML」走原生通道），其余剪贴板权限原样', () => {
    const permissions = (JSON.parse(read('../src-tauri/capabilities/default.json')) as { permissions: string[] }).permissions;
    for (const needed of ['clipboard-manager:allow-read-text', 'clipboard-manager:allow-write-text', 'clipboard-manager:allow-write-html']) {
      expect(permissions, `缺权限 ${needed}`).toContain(needed);
    }
    // 最小权限：不开通配，只保留前端实际用到的读写文本与写 HTML（读图片零调用已收掉）
    expect(permissions.filter(item => item.startsWith('clipboard-manager:'))).toHaveLength(3);
    // 前端的剪贴板访问全部经统一模块，不散落 navigator.clipboard
    const walk = (dir: string, into: string[] = []): string[] => {
      for (const entry of readdirSync(resolve(__dirname, dir))) {
        const rel = `${dir}/${entry}`;
        if (statSync(resolve(__dirname, rel)).isDirectory()) walk(rel, into);
        else if (rel.endsWith('.ts') && !rel.endsWith('.test.ts')) into.push(rel);
      }
      return into;
    };
    for (const file of walk('../src')) {
      if (file.endsWith('common/clipboard.ts')) continue;
      expect(read(file), `${file} 不应直接访问 navigator.clipboard`).not.toContain('navigator.clipboard');
    }
  });
});

// ── 经壳层启动：兜底已装好 ──

const wiredInputMenu = vi.mocked(openEditableInputMenu);

describe('经壳层启动：右键兜底与快捷键兜底已就位', () => {
  it('任意位置右键不漏浏览器菜单；文本控件弹应用内菜单并可用；浏览器快捷键被拦', async () => {
    await startShell();
    await settle();
    const plain = document.createElement('div');
    document.body.append(plain);
    expect(fire(plain, 'contextmenu').defaultPrevented).toBe(true);
    expect(document.querySelector('.ctx-menu')).toBeNull();

    vi.mocked(wiredInputMenu).mockClear();
    const field = input({}, 'filter me'); document.body.append(field);
    field.focus(); field.setSelectionRange(0, 6);
    const event = fire(field, 'contextmenu', { clientX: 44, clientY: 66 });
    expect(event.defaultPrevented).toBe(true);
    expect(wiredInputMenu).toHaveBeenCalledWith(field, 44, 66);
    expect(rows().map(row => row.label)).toEqual(LABELS());
    click(t('act.copy'));
    await settleAsync();
    expect(writeClipboardTextChecked).toHaveBeenCalledWith('filter');
    expect(document.querySelector('.ctx-menu')).toBeNull();

    const box = input({ type: 'checkbox' }); document.body.append(box);
    fire(box, 'contextmenu');
    expect(document.querySelector('.ctx-menu')).toBeNull(); // 非文本控件：只取消默认行为

    // 浏览器快捷键：应用的「重新加载文件」占着 F5；其余组合没有应用含义，兜底直接拦下
    for (const init of [{ key: 'F5' }, { key: 'F7' }, { key: 'r', ctrlKey: true }, { key: 'p', metaKey: true }]) {
      const pressed = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init });
      document.body.dispatchEvent(pressed);
      expect(pressed.defaultPrevented, `${JSON.stringify(init)} 应被拦下`).toBe(true);
    }
  });
});
