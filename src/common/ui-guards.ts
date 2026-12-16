// ui-guards.ts — 桌面化界面兜底：应用是桌面软件，任何位置都不该漏出浏览器宿主（WebView2 / WKWebView）自带的东西。
// ① 右键：没有被具体界面消费的 contextmenu 一律取消默认行为——浏览器菜单没有出现的余地。
// 标准文本控件（<input> 文本类 / <textarea>）另外交给壳层弹应用内的文本编辑菜单（撤销 / 剪切 / 复制 / 粘贴 / 全选），
// 跟随当前主题；编辑器与阅读面等自带右键菜单的面不受影响（它们已先行 preventDefault）。
// 宿主侧另有一道闸（Windows 上关闭 WebView2 的默认右键菜单），两层互为兜底。
// ② 浏览器网页快捷键：刷新（含强制刷新）、打印、查看源码、光标浏览的组合键在桌面软件里没有意义，一律拦下；
// 开发者工具的组合键在正式构建里一并拦下（开发构建保留）；应用自己的按键处理先于这里，已处理的不重复接管。

export interface UiGuardOptions {
  /** 标准文本控件上的右键：交给壳层弹出应用内的文本编辑菜单（控件只读或禁用时由壳层决定哪些项可用）。 */
  onEditableInputContextMenu?: (el: HTMLInputElement | HTMLTextAreaElement, event: MouseEvent) => void;
  /** 是否保留开发者工具快捷键（F12、Ctrl+Shift+I / J / C）。缺省：开发构建保留，正式构建拦截。 */
  allowDevShortcuts?: boolean;
}

/** 可以承载文本选区的输入框类型（按钮、复选、取色、文件等不算）。 */
const TEXT_INPUT_TYPES = new Set(['text', 'search', 'url', 'email', 'password', 'tel', 'number', '']);

/** 事件目标若是标准文本控件，返回它。 */
export function textControlAt(target: EventTarget | null): HTMLInputElement | HTMLTextAreaElement | null {
  if (!(target instanceof Element)) return null;
  const control = target.closest<HTMLInputElement | HTMLTextAreaElement>('input, textarea');
  if (control instanceof HTMLTextAreaElement) return control;
  return control instanceof HTMLInputElement && TEXT_INPUT_TYPES.has(control.type) ? control : null;
}

let guardInstalled = false;
let shortcutInstalled = false;

/**
 * 安装右键兜底。返回卸载函数（测试用）。
 * 不变量：未被消费的 contextmenu 100% 被取消默认行为，绝不回落到浏览器菜单；
 * 目标是标准文本控件时另行通知壳层（壳层没有提供菜单回调时同样只是取消默认行为）。
 */
export function installDefaultContextMenuGuard(options: UiGuardOptions = {}): () => void {
  if (guardInstalled) return () => undefined;
  guardInstalled = true;
  const onContextMenu = (event: MouseEvent): void => {
    if (event.defaultPrevented) return; // 具体界面已经给出自己的菜单
    event.preventDefault();
    const control = textControlAt(event.target);
    if (control && !control.disabled) options.onEditableInputContextMenu?.(control, event);
  };
  window.addEventListener('contextmenu', onContextMenu);
  return () => {
    window.removeEventListener('contextmenu', onContextMenu);
    guardInstalled = false;
  };
}

/** 纯浏览器行为、在桌面软件里没有意义的按键：刷新（含强制刷新）、打印、查看源码、光标浏览。
 *  带 Shift 的组合大多归应用自己（Ctrl+Shift+P 是命令面板、Ctrl+Shift+J 是格式化），只拦浏览器的强制刷新。 */
const isBrowserShortcut = (event: KeyboardEvent): boolean => {
  if (event.altKey) return false;
  if (event.key === 'F5' || event.key === 'F7') return true;
  if (!(event.ctrlKey || event.metaKey)) return false;
  const key = event.key.toLowerCase();
  if (event.shiftKey) return key === 'r';
  return key === 'r' || key === 'p' || key === 'u';
};

/** 开发者工具按键：仅正式构建拦截。 */
const isDevtoolsShortcut = (event: KeyboardEvent): boolean => {
  if (event.key === 'F12') return true;
  if (!(event.ctrlKey || event.metaKey) || !event.shiftKey || event.altKey) return false;
  const key = event.key.toLowerCase();
  return key === 'i' || key === 'j' || key === 'c';
};

/**
 * 安装浏览器快捷键兜底。监听挂在窗口的冒泡阶段：应用自己的按键处理（文档级）先执行，
 * 已被处理的事件不再接管——例如 F5 在应用里是「重新加载文件」，只在应用没有处理它时才拦下浏览器的页面刷新。
 * 返回卸载函数（测试用）。
 */
export function installBrowserShortcutGuard(options: Pick<UiGuardOptions, 'allowDevShortcuts'> = {}): () => void {
  if (shortcutInstalled) return () => undefined;
  shortcutInstalled = true;
  const allowDev = options.allowDevShortcuts ?? import.meta.env.DEV;
  const onKeyDown = (event: KeyboardEvent): void => {
    if (event.defaultPrevented) return;
    if (isBrowserShortcut(event) || (!allowDev && isDevtoolsShortcut(event))) event.preventDefault();
  };
  window.addEventListener('keydown', onKeyDown);
  return () => {
    window.removeEventListener('keydown', onKeyDown);
    shortcutInstalled = false;
  };
}

// ③ 统一 title 提示层：原生 title 悬停提示在 WebView2 下延迟长（约 500ms）且不稳定（同位悬停常不再触发）——
//    自定义层接管：260ms 稳定出现、跟随元素、离开 / 按下即隐。原生提示的抑制采用「自定义层可见期间摘下 title、
//    hide 时恢复」的手法，无障碍属性不变。摘下时机在 show()（260ms 后）而非 pointerover：标签栏等面每次渲染
//    全量重建元素，点击后指针停在原位时浏览器会对新元素补发 pointerover——若在 pointerover 即摘下，新元素的
//    title 会被清空且再无 pointerdown / pointerout 恢复；快速点击（<260ms）全程不摘，依赖 title 的读取方不受扰。

let tipInstalled = false;
let tipEl: HTMLDivElement | null = null;
let tipTimer: ReturnType<typeof setTimeout> | null = null;
let tipOwner: HTMLElement | null = null;

function restoreTitle(el: HTMLElement): void {
  if (el.dataset.tipTitle !== undefined) {
    el.title = el.dataset.tipTitle;
    delete el.dataset.tipTitle;
  }
}

export function installPointerTips(): void {
  if (tipInstalled) return;
  tipInstalled = true;
  const ensure = (): HTMLDivElement => {
    if (!tipEl) {
      tipEl = document.createElement('div');
      tipEl.className = 'app-tip';
      tipEl.setAttribute('role', 'tooltip');
      document.body.appendChild(tipEl);
    }
    return tipEl;
  };
  const hide = (): void => {
    if (tipTimer) { clearTimeout(tipTimer); tipTimer = null; }
    if (tipEl) tipEl.classList.remove('on');
    if (tipOwner) { restoreTitle(tipOwner); tipOwner = null; }
  };
  const show = (el: HTMLElement): void => {
    if (!el.isConnected) return; // 悬停期间元素被重建移除（如标签栏全量渲染）则不出提示
    const tip = ensure();
    tip.textContent = el.dataset.tipTitle ?? '';
    el.title = ''; // 仅在自定义层实际可见期间摘下原生提示（避免双层）；hide() 恢复。
    tip.classList.add('on'); // 用类切换可见性：.app-tip 基类自带 display:none，
    // 不能用 style.display=''，那会回落到该规则导致真机永远不可见（jsdom 未加载 CSS 漏检）。
    const r = el.getBoundingClientRect();
    const x = Math.min(Math.max(8, r.left + r.width / 2 - tip.offsetWidth / 2), window.innerWidth - 8 - tip.offsetWidth);
    const below = r.bottom + 6;
    const y = below + tip.offsetHeight <= window.innerHeight - 6
      ? below
      : Math.max(6, r.top - tip.offsetHeight - 6);
    tip.style.left = Math.round(x) + 'px';
    tip.style.top = Math.round(y) + 'px';
  };
  document.addEventListener('pointerover', e => {
    const el = (e.target as HTMLElement | null)?.closest?.('[title]') as HTMLElement | null;
    if (!el?.title) return;
    if (tipOwner !== el) hide();
    tipOwner = el;
    if (el.dataset.tipTitle === undefined) el.dataset.tipTitle = el.title;
    // 注意：此处不摘原生 title——摘下动作移到 show()（260ms 后），见文件头注释。
    if (tipTimer) clearTimeout(tipTimer);
    tipTimer = setTimeout(() => { tipTimer = null; show(el); }, 260);
  });
  document.addEventListener('pointerout', e => {
    const to = e.relatedTarget as Node | null;
    if (tipOwner && !(to && tipOwner.contains(to))) hide();
  });
  document.addEventListener('pointerdown', hide, true);
  document.addEventListener('keydown', e => { if (e.key === 'Escape') hide(); }, true);
  document.addEventListener('scroll', hide, { capture: true, passive: true });
  window.addEventListener('blur', hide);
}

/** 测试收尾：清空安装标记与提示层（跨测试文件环境拆除后全局绑定失效，重复安装守卫需复位）。 */
export function resetUiGuardsForTest(): void {
  guardInstalled = false;
  shortcutInstalled = false;
  tipInstalled = false;
  if (tipTimer) { clearTimeout(tipTimer); tipTimer = null; }
  tipOwner = null;
  tipEl?.remove();
  tipEl = null;
}
