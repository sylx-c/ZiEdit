// dialogs —— 通用对话框与提示：状态栏闪示、遮罩弹窗（overlayDialog）、确认/输入对话框、
// Markdown 表单对话框（链接/表格/列编号）与字数统计弹层
// 依赖方向：无 chrome 子模块依赖（最底层 UI 部件之一，仅用 icons 之外的公共设施）。

import { isCompositionKey } from '../common/composition-key';
import { t, tf } from '../common/i18n';
import { placePopup } from '../common/popup';
import type { MarkdownWordStats } from '../common/text-stats';

// ── 状态栏闪示（提示统一呈现） ──
let hintEl: HTMLElement | null = null;
let hintTimer: ReturnType<typeof setTimeout> | undefined;
let hintDefault = '';

export function bindStatusHint(el: HTMLElement): void {
  hintEl = el;
}
export function setHintDefault(text: string): void {
  hintDefault = text;
  if (hintEl && !hintTimer) hintEl.textContent = text;
}
export function flash(msg: string): void {
  if (!hintEl) return;
  hintEl.textContent = msg;
  clearTimeout(hintTimer);
  hintTimer = setTimeout(() => {
    if (hintEl) hintEl.textContent = hintDefault;
    hintTimer = undefined;
  }, 4000);
}

// ── 应用内对话框（.dlg 形态：顶对齐 96px、h4 标题、无 ×） ──
/** overlayDialog 返回的遮罩元素：close() 是唯一收口（卸载 Esc 监听 + 移除 + 回调 onClose，
 *  幂等）。按钮回调一律持本句柄关闭，不得 querySelector('.ov-mask') 直删——多弹窗叠放时会
 *  删错别人的遮罩，且绕过监听卸载。 */
export type OverlayMask = HTMLElement & { close(): void };
export interface OverlayDialogOptions {
  /** 用户经 × / 遮罩 / Escape 请求关闭前的拦截钩子；返回 false 或 Promise<false> 时阻止关闭。 */
  beforeClose?: () => boolean | Promise<boolean>;
}
const modalMasks: HTMLElement[] = [];
const modalInert = new Map<HTMLElement, boolean>();
let modalObserver: MutationObserver | null = null;
function topModal(): HTMLElement | undefined {
  const connected = modalMasks.filter(mask => mask.isConnected);
  return connected[connected.length - 1];
}
/** 关闭当前最上层弹窗（调用方不持句柄时的收口）：弹窗叠放时不得按类名直删——
 *  那样关掉的是最底层的遮罩，还绕过其监听卸载。 */
export function closeTopOverlay(): void {
  (topModal() as OverlayMask | undefined)?.close?.();
}
/** 只隔离最上层弹窗的祖先路径之外的节点，兼容挂在 app 内部及嵌套弹窗。 */
export function syncModalBackground(): void {
  for (const [el, wasInert] of modalInert) el.toggleAttribute('inert', wasInert);
  modalInert.clear();
  for (let child = topModal(); child?.parentElement; child = child.parentElement) {
    for (const sibling of child.parentElement.children) {
      if (sibling === child || !(sibling instanceof HTMLElement)) continue;
      modalInert.set(sibling, sibling.hasAttribute('inert'));
      sibling.setAttribute('inert', '');
    }
    if (child.parentElement === document.body) break;
  }
}
/** 将外部浮层（如命令面板）并入统一模态栈并立即同步背景 inert 隔离。返回幂等的注销函数。 */
export function registerModalMask(mask: HTMLElement): () => void {
  if (!modalMasks.includes(mask)) modalMasks.push(mask);
  if (!modalObserver) {
    modalObserver = new MutationObserver(syncModalBackground);
    modalObserver.observe(document.body, { childList: true, subtree: true });
  }
  syncModalBackground();
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const idx = modalMasks.indexOf(mask);
    if (idx >= 0) modalMasks.splice(idx, 1);
    syncModalBackground();
    if (!modalMasks.length) {
      modalObserver?.disconnect();
      modalObserver = null;
    }
  };
}
function isVisibleFocusable(el: HTMLElement | null): el is HTMLElement {
  if (!el?.isConnected || el.closest('[inert],[hidden]')) return false;
  const style = getComputedStyle(el);
  return style.display !== 'none' && style.visibility !== 'hidden';
}
/** 弹窗共用复合搜索框（.dlg-search）的放大镜图标，单一样式来源（B 体系统一）。 */
export const DLG_SEARCH_ICON =
  '<svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="6.8" cy="6.8" r="4.5"/><path d="m10.2 10.2 3.4 3.4"/></svg>';

export function overlayDialog(
  title: string,
  body: HTMLElement,
  onClose: () => void,
  options?: OverlayDialogOptions,
): OverlayMask {
  const mask = document.createElement('div');
  mask.className = 'ov-mask';
  const box = document.createElement('div');
  box.className = 'ov-box';
  box.setAttribute('role', 'dialog');
  box.setAttribute('aria-modal', 'true');
  box.setAttribute('aria-label', title);
  const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const h = document.createElement('h4');
  h.textContent = title;
  // 常显 × 关闭钮（：此前仅遮罩点击/Esc（且 Esc 依赖焦点在 mask 内，实际难以触达），
  // 主题等无按钮对话框一度无法关闭）
  const closeBtn = document.createElement('button');
  closeBtn.className = 'ov-close';
  closeBtn.title = t('common.close');
  closeBtn.setAttribute('aria-label', t('common.close'));
  closeBtn.innerHTML = '<svg class="ic s10" viewBox="0 0 16 16" aria-hidden="true"><path d="M4 4l8 8M12 4l-8 8"/></svg>';
  let closed = false;
  let closePending = false;
  const close = (): void => {
    if (closed) return;
    const wasTop = topModal() === mask;
    closed = true;
    clearTimeout(focusTimer);
    document.removeEventListener('keydown', onDocKey, true);
    document.removeEventListener('focusin', onFocus, true);
    document.removeEventListener('wheel', onWheel, true);
    mask.remove();
    const idx = modalMasks.indexOf(mask);
    if (idx >= 0) modalMasks.splice(idx, 1);
    syncModalBackground();
    if (!modalMasks.length) { modalObserver?.disconnect(); modalObserver = null; }
    if (wasTop) {
      let target: HTMLElement | null = null;
      // 焦点归还优先级：优先归还打开前的 previousFocus（仍在文档树且可见可聚焦）；
      // 仅当 previousFocus 已脱离 DOM 或不可见时，才回退到当前可见的编辑器。
      if (isVisibleFocusable(previousFocus)) {
        target = previousFocus;
      } else if (!modalMasks.length) {
        const editors = document.querySelectorAll<HTMLElement>('#editor .cm-content, .cm-editor .cm-content, .md-prose[contenteditable="true"]');
        for (const el of editors) {
          if (isVisibleFocusable(el)) { target = el; break; }
        }
      }
      target?.focus({ preventScroll: true });
    }
    onClose();
  };
  const requestClose = (): void => {
    if (closed || closePending) return;
    if (!options?.beforeClose) {
      close();
      return;
    }
    const result = options.beforeClose();
    if (typeof result === 'boolean') {
      if (result) close();
      return;
    }
    closePending = true;
    void result.then(ok => {
      closePending = false;
      if (ok && !closed) close();
    }, () => {
      closePending = false;
    });
  };
  closeBtn.addEventListener('click', requestClose);
  box.append(h, closeBtn, body);
  mask.appendChild(box);
  // 遮罩关闭防误触：仅当 pointerdown 与 pointerup 均落在遮罩自身时才关闭（拖选输入框文本滑出到遮罩不误关）
  let maskPointerDown = false;
  mask.addEventListener('pointerdown', e => {
    maskPointerDown = e.target === mask;
  });
  mask.addEventListener('pointerup', e => {
    const shouldClose = maskPointerDown && e.target === mask;
    maskPointerDown = false;
    if (shouldClose) requestClose();
  });
  mask.addEventListener('pointercancel', () => {
    maskPointerDown = false;
  });
  // 焦点不在对话框内 Esc 也生效——document 捕获阶段监听，
  // 随对话框关闭卸载 起按钮回调均走返回句柄的 close()（见 OverlayMask 注释），
  // 不再依赖「mask 被外部直删、下一次按键自愈卸载」的兜底路径；
  // 对话框自身可聚焦（tabindex=-1 + 打开即 focus，键盘可达性）
  const onDocKey = (e: KeyboardEvent): void => {
    if (topModal() !== mask || isCompositionKey(e)) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopImmediatePropagation();
      requestClose();
    } else if (e.key === 'Tab') {
      const controls = [...box.querySelectorAll<HTMLElement>('button,input,select,textarea,a[href],[tabindex]')]
        .filter(el => el.tabIndex >= 0 && !el.matches(':disabled') && !el.closest('[hidden],[inert]')
          && getComputedStyle(el).display !== 'none' && getComputedStyle(el).visibility !== 'hidden');
      const index = controls.indexOf(document.activeElement as HTMLElement);
      const nextIndex = index < 0 ? (e.shiftKey ? controls.length - 1 : 0)
        : (index + (e.shiftKey ? -1 : 1) + controls.length) % controls.length;
      const next = controls[nextIndex] ?? box;
      e.preventDefault(); e.stopImmediatePropagation(); next.focus({ preventScroll: true });
      for (let parent = next.parentElement; parent && parent !== box; parent = parent.parentElement) {
        if (parent.scrollHeight <= parent.clientHeight && parent.scrollWidth <= parent.clientWidth) continue;
        if (!/auto|scroll/.test(getComputedStyle(parent).overflowY + getComputedStyle(parent).overflowX)) continue;
        const targetRect = next.getBoundingClientRect(), parentRect = parent.getBoundingClientRect();
        if (targetRect.top < parentRect.top) parent.scrollTop -= parentRect.top - targetRect.top;
        else if (targetRect.bottom > parentRect.bottom) parent.scrollTop += targetRect.bottom - parentRect.bottom;
        if (targetRect.left < parentRect.left) parent.scrollLeft -= parentRect.left - targetRect.left;
        else if (targetRect.right > parentRect.right) parent.scrollLeft += targetRect.right - parentRect.right;
      }
    }
  };
  const onFocus = (e: FocusEvent): void => {
    if (topModal() === mask && !box.contains(e.target as Node)) box.focus({ preventScroll: true });
  };
  const onWheel = (e: WheelEvent): void => {
    if (topModal() !== mask) return;
    e.stopPropagation();
    // 内部滚动区未到边界时保留原生滚轮；遮罩及边界不向背景传递。
    for (let el = e.target instanceof HTMLElement ? e.target : null; el && box.contains(el); el = el.parentElement) {
      const style = getComputedStyle(el);
      const canY = /auto|scroll/.test(style.overflowY || style.overflow)
        && (e.deltaY < 0 ? el.scrollTop > 0 : e.deltaY > 0 && el.scrollTop + el.clientHeight < el.scrollHeight - 1);
      const canX = /auto|scroll/.test(style.overflowX || style.overflow)
        && (e.deltaX < 0 ? el.scrollLeft > 0 : e.deltaX > 0 && el.scrollLeft + el.clientWidth < el.scrollWidth - 1);
      if (!e.ctrlKey && (canY || canX)) return;
    }
    e.preventDefault();
  };
  document.addEventListener('keydown', onDocKey, true);
  document.addEventListener('focusin', onFocus, true);
  document.addEventListener('wheel', onWheel, { capture: true, passive: false });
  mask.addEventListener('keydown', e => e.stopPropagation());
  modalMasks.push(mask);
  if (!modalObserver) {
    modalObserver = new MutationObserver(syncModalBackground);
    modalObserver.observe(document.body, { childList: true, subtree: true });
  }
  box.tabIndex = -1;
  const focusTimer = setTimeout(() => {
    syncModalBackground();
    if (topModal() === mask && !box.contains(document.activeElement)) {
      (box.querySelector<HTMLElement>('[autofocus]') ?? box).focus({ preventScroll: true });
    }
  }, 0);
  const handle = mask as unknown as OverlayMask;
  handle.close = close;
  return handle;
}

export function dlgAlert(msg: string, title = 'ZiEdit'): void {
  const body = document.createElement('div');
  body.className = 'ov-body';
  const p = document.createElement('div');
  p.style.whiteSpace = 'pre-wrap';
  p.textContent = msg;
  const row = document.createElement('div');
  row.className = 'ov-row';
  const ok = document.createElement('button');
  ok.className = 'dlg-btn primary';
  ok.textContent = t('common.ok');
  let maskH: OverlayMask | null = null;
  ok.addEventListener('click', () => maskH?.close());
  row.appendChild(ok);
  body.append(p, row);
  maskH = overlayDialog(title, body, () => void 0);
  document.body.appendChild(maskH);
}

export function dlgConfirm(msg: string, title = t('common.confirm')): Promise<boolean> {
  return new Promise(resolve => {
    const body = document.createElement('div');
    body.className = 'ov-body';
    const p = document.createElement('div');
    p.style.whiteSpace = 'pre-wrap';
    p.textContent = msg;
    const row = document.createElement('div');
    row.className = 'ov-row';
    const no = document.createElement('button');
    no.className = 'dlg-btn';
    no.textContent = t('common.cancel');
    const yes = document.createElement('button');
    yes.className = 'dlg-btn primary';
    yes.textContent = t('common.ok');
    row.append(no, yes);
    body.append(p, row);
    let maskH: OverlayMask | null = null;
    // settled 守卫：close() 会同步触发 onClose→done——不守卫则「确定」的 resolve 被
    // onClose 的 done(false/null) 抢先（句柄化引入的时序反转 实测抓出）
    let settled = false;
    const done = (v: boolean) => {
      if (settled) return;
      settled = true;
      maskH?.close();
      resolve(v);
    };
    no.addEventListener('click', () => done(false));
    yes.addEventListener('click', () => done(true));
    maskH = overlayDialog(title, body, () => done(false));
    document.body.appendChild(maskH);
  });
}

export function dlgPrompt(title: string, defaultValue = ''): Promise<string | null> {
  return new Promise(resolve => {
    const body = document.createElement('div');
    body.className = 'ov-body';
    const inputId = `zi-prompt-${Math.random().toString(36).slice(2, 9)}`;
    const label = document.createElement('label');
    label.htmlFor = inputId;
    label.className = 'sr-only';
    label.style.cssText = 'position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap';
    label.textContent = title;
    const input = document.createElement('input');
    input.id = inputId;
    input.className = 'dlg-input';
    input.value = defaultValue;
    input.setAttribute('aria-label', title);
    input.setAttribute('autofocus', '');
    const row = document.createElement('div');
    row.className = 'ov-row';
    const no = document.createElement('button');
    no.className = 'dlg-btn';
    no.textContent = t('common.cancel');
    const yes = document.createElement('button');
    yes.className = 'dlg-btn primary';
    yes.textContent = t('common.ok');
    row.append(no, yes);
    body.append(label, input, row);
    let maskH: OverlayMask | null = null;
    let settled = false; // 同 dlgConfirm：close→onClose 的二次 done 不得抢 resolve
    const done = (v: string | null) => {
      if (settled) return;
      settled = true;
      maskH?.close();
      resolve(v);
    };
    no.addEventListener('click', () => done(null));
    yes.addEventListener('click', () => done(input.value));
    input.addEventListener('keydown', e => {
      // Enter 必须 preventDefault，防焦点移交编辑器后按键默认动作泄漏入文档。
      if (e.key === 'Enter') { e.preventDefault(); done(input.value); }
      if (e.key === 'Escape') done(null);
    });
    maskH = overlayDialog(title, body, () => done(null));
    document.body.appendChild(maskH);
    syncModalBackground();
    input.focus({ preventScroll: true });
    input.select();
  });
}

// ── 字数统计详情弹层 ──

let wordCountPop: HTMLElement | null = null;
let wordCountDismiss: (() => void) | null = null;
let wordCountUpdate: ((stats: MarkdownWordStats) => void) | null = null;

/** 字数弹层随所属文档的切换关闭（状态栏在文档键变化时调用）。 */
export function closeWordCountPopover(): void {
  wordCountPop?.remove();
  wordCountPop = null;
  wordCountUpdate = null;
  wordCountDismiss?.();
  wordCountDismiss = null;
}

const WORD_COUNT_ROWS = [
  ['words', 'wc.words'], ['cjkChars', 'wc.cjkChars'], ['latinWords', 'wc.latinWords'],
  ['charsWithSpaces', 'wc.charsWithSpaces'], ['charsNoSpaces', 'wc.charsNoSpaces'], ['blocks', 'wc.blocks'],
] as const;

/** 弹层打开期间统计变了（继续输入、切换形态）：数字就地刷新，弹层不闪不挪位。 */
export function refreshWordCountPopover(stats: MarkdownWordStats | null): void {
  if (stats && wordCountUpdate) wordCountUpdate(stats);
}

/**
 * 状态栏字数格的详情弹层：总字词数、中文字数、英文词数、字符数（含 / 不含空白）、段落 / 块数与预计阅读时长。
 * 已打开时再调用即关闭。点弹层或触发格之外、按 Esc、窗口缩放或滚动文档都会收起。
 */
export function toggleWordCountPopover(anchor: HTMLElement, stats: MarkdownWordStats, title: string): void {
  if (wordCountPop) { closeWordCountPopover(); return; }
  const pop = document.createElement('div');
  pop.className = 'wc-pop';
  pop.setAttribute('role', 'dialog');
  pop.setAttribute('aria-label', title);
  const heading = document.createElement('div');
  heading.className = 'wc-title';
  heading.textContent = title;
  pop.append(heading);
  const rows = WORD_COUNT_ROWS.map(([key, label]) => {
    const line = document.createElement('div');
    line.className = 'wc-row';
    const name = document.createElement('span');
    name.className = 'wc-label';
    name.textContent = t(label);
    const amount = document.createElement('span');
    amount.className = 'wc-value';
    line.append(name, amount);
    pop.append(line);
    return [key, amount] as const;
  });
  const reading = document.createElement('div');
  reading.className = 'wc-reading';
  pop.append(reading);
  wordCountUpdate = next => {
    for (const [key, amount] of rows) amount.textContent = next[key].toLocaleString();
    reading.textContent = next.readingMinutes > 0 ? tf('wc.reading', next.readingMinutes) : '';
  };
  wordCountUpdate(stats);
  document.body.append(pop);
  placePopup(anchor, pop);
  const outside = (event: Event): void => {
    const target = event.target as Node | null;
    // 触发格自己按下不在这里收：随后的点击由格子决定是关闭还是重新打开
    if (pop.contains(target) || (target && anchor.contains(target))) return;
    closeWordCountPopover();
  };
  const onKey = (event: KeyboardEvent): void => {
    if (event.key !== 'Escape') return;
    event.preventDefault();
    event.stopPropagation();
    closeWordCountPopover();
  };
  const dismiss = (): void => closeWordCountPopover();
  document.addEventListener('pointerdown', outside, true);
  document.addEventListener('keydown', onKey, true);
  document.addEventListener('scroll', dismiss, { capture: true, passive: true });
  window.addEventListener('resize', dismiss);
  wordCountPop = pop;
  wordCountDismiss = () => {
    document.removeEventListener('pointerdown', outside, true);
    document.removeEventListener('keydown', onKey, true);
    document.removeEventListener('scroll', dismiss, true);
    window.removeEventListener('resize', dismiss);
  };
}
