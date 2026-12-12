// dialogs —— 通用对话框与提示：状态栏闪示、遮罩弹窗（overlayDialog）、确认/输入对话框、
// Markdown 表单对话框（链接/表格/列编号）与字数统计弹层
// 依赖方向：无 chrome 子模块依赖（最底层 UI 部件之一，仅用 icons 之外的公共设施）。

import { isCompositionKey } from '../common/composition-key';
import { t, tf } from '../common/i18n';
import { placePopup } from '../common/popup';
import type { ColumnNumberingOptions } from '../text-view/rect';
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
  (topModal() as OverlayMask | undefined)?.close();
}
/** 只隔离最上层弹窗的祖先路径之外的节点，兼容挂在 app 内部及嵌套弹窗。 */
function syncModalBackground(): void {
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
/** 弹窗共用复合搜索框（.dlg-search）的放大镜图标，单一样式来源（B 体系统一）。 */
export const DLG_SEARCH_ICON =
  '<svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="6.8" cy="6.8" r="4.5"/><path d="m10.2 10.2 3.4 3.4"/></svg>';

export function overlayDialog(title: string, body: HTMLElement, onClose: () => void): OverlayMask {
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
  const close = (): void => {
    if (closed) return;
    const wasTop = topModal() === mask;
    closed = true;
    clearTimeout(focusTimer);
    document.removeEventListener('keydown', onDocKey, true);
    document.removeEventListener('focusin', onFocus, true);
    document.removeEventListener('wheel', onWheel, true);
    mask.remove();
    modalMasks.splice(modalMasks.indexOf(mask), 1);
    syncModalBackground();
    if (!modalMasks.length) { modalObserver?.disconnect(); modalObserver = null; }
    if (wasTop) {
      const editor = !modalMasks.length ? document.querySelector<HTMLElement>('#editor .cm-content, .cm-editor .cm-content') : null;
      const target = editor ?? (previousFocus?.isConnected && !previousFocus.closest('[inert]') ? previousFocus : null);
      target?.focus({ preventScroll: true });
    }
    onClose();
  };
  closeBtn.addEventListener('click', close);
  box.append(h, closeBtn, body);
  mask.appendChild(box);
  mask.addEventListener('mousedown', e => {
    if (e.target === mask) close();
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
      close();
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
    if (topModal() === mask) (box.querySelector<HTMLElement>('[autofocus]') ?? box).focus({ preventScroll: true });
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

/** 带格式下拉的输入对话框（树「新建文件」可选格式）：
 *  返回 {name, format}；取消返回 null。formats 为 [{id, label}]，defaultFormat 缺省取首项。 */
export function dlgPromptWithFormat(
  title: string,
  formats: Array<{ id: string; label: string }>,
  defaultFormat?: string
): Promise<{ name: string; format: string } | null> {
  return new Promise(resolve => {
    const body = document.createElement('div');
    body.className = 'ov-body';
    const rowFmt = document.createElement('div');
    rowFmt.style.cssText = 'display:flex;align-items:center;gap:8px;margin-bottom:10px';
    const fmtLab = document.createElement('span');
    fmtLab.style.cssText = 'font-size:12px;color:var(--muted)';
    fmtLab.textContent = t('prompt.format');
    const sel = document.createElement('select');
    sel.className = 'dlg-input';
    sel.style.width = 'auto';
    for (const f of formats) {
      const o = document.createElement('option');
      o.value = f.id;
      o.textContent = f.label;
      sel.appendChild(o);
    }
    sel.value = defaultFormat ?? formats[0]!.id;
    rowFmt.append(fmtLab, sel);
    const input = document.createElement('input');
    input.className = 'dlg-input';
    const row = document.createElement('div');
    row.className = 'ov-row';
    const no = document.createElement('button');
    no.className = 'dlg-btn';
    no.textContent = t('common.cancel');
    const yes = document.createElement('button');
    yes.className = 'dlg-btn primary';
    yes.textContent = t('common.ok');
    row.append(no, yes);
    body.append(rowFmt, input, row);
    let maskH: OverlayMask | null = null;
    let settled = false; // 同 dlgConfirm：close→onClose 的二次 done 不得抢 resolve
    const done = (v: { name: string; format: string } | null): void => {
      if (settled) return;
      settled = true;
      maskH?.close();
      resolve(v);
    };
    no.addEventListener('click', () => done(null));
    yes.addEventListener('click', () => done({ name: input.value, format: sel.value }));
    input.addEventListener('keydown', e => {
      // Enter 必须先 preventDefault：done→resolve→调用方跳转并聚焦编辑器发生在同一按键的微任务里，
      // 不拦默认动作会让随后的 keypress/beforeinput 落进刚聚焦的编辑器（E1：跳行 Enter 往文档插入换行）。
      if (e.key === 'Enter') { e.preventDefault(); done({ name: input.value, format: sel.value }); }
      if (e.key === 'Escape') done(null);
    });
    maskH = overlayDialog(title, body, () => done(null));
    document.body.appendChild(maskH);
    setTimeout(() => {
      input.focus();
      input.select();
    }, 0);
  });
}

export function dlgPrompt(title: string, defaultValue = ''): Promise<string | null> {
  return new Promise(resolve => {
    const body = document.createElement('div');
    body.className = 'ov-body';
    const input = document.createElement('input');
    input.className = 'dlg-input';
    input.value = defaultValue;
    const row = document.createElement('div');
    row.className = 'ov-row';
    const no = document.createElement('button');
    no.className = 'dlg-btn';
    no.textContent = t('common.cancel');
    const yes = document.createElement('button');
    yes.className = 'dlg-btn primary';
    yes.textContent = t('common.ok');
    row.append(no, yes);
    body.append(input, row);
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
      // 同 dlgPromptWithFormat 的说明：Enter 必须 preventDefault，防焦点移交编辑器后按键默认动作泄漏入文档。
      if (e.key === 'Enter') { e.preventDefault(); done(input.value); }
      if (e.key === 'Escape') done(null);
    });
    maskH = overlayDialog(title, body, () => done(null));
    document.body.appendChild(maskH);
    setTimeout(() => {
      input.focus();
      input.select();
    }, 30);
  });
}

// ── Markdown 表单对话框（链接 / 插入表格）、列编号对话框与字数统计弹层 ──

type FormControl = HTMLInputElement | HTMLSelectElement;

/** 带标签的输入项：标签与控件同列排布并相互关联（点标签聚焦控件，读屏朗读标签）。 */
function formField(labelText: string, control: FormControl): HTMLLabelElement {
  const label = document.createElement('label');
  label.className = 'form-field';
  const caption = document.createElement('span');
  caption.textContent = labelText;
  control.setAttribute('aria-label', labelText);
  label.append(caption, control);
  return label;
}

function numberControl(value: number, min?: number, max?: number): HTMLInputElement {
  const input = document.createElement('input');
  input.className = 'dlg-input';
  input.type = 'number';
  input.step = '1';
  if (min !== undefined) input.min = String(min);
  if (max !== undefined) input.max = String(max);
  input.value = String(Number.isFinite(value) ? value : 0);
  return input;
}

/** 输入框里的整数；不是整数（空、残缺的负号、超出安全整数范围）时取 fallback。 */
function integerValue(input: HTMLInputElement, fallback: number): number {
  const raw = input.value.trim();
  // 整数必须整串成立：parseInt 会把 1.5 / 1e2 静默截成 1
  const value = Number(raw);
  return /^[+-]?\d+$/.test(raw) && Number.isSafeInteger(value) ? value : fallback;
}

/**
 * 表单对话框的通用收尾：取消、确定与关闭（遮罩 / × / Esc）都只结算一次，关闭即取消。
 * confirm 返回 false 表示输入不合法——对话框保持打开，由调用方就地提示。
 * 输入框里的 Enter 等同确定；输入法组字中的 Enter 是上屏，不算。
 */
function formDialog<T>(title: string, body: HTMLElement, confirm: () => T | false): Promise<T | null> {
  return new Promise(resolve => {
    const row = document.createElement('div');
    row.className = 'ov-row';
    const cancel = document.createElement('button');
    cancel.className = 'dlg-btn';
    cancel.textContent = t('common.cancel');
    const ok = document.createElement('button');
    ok.className = 'dlg-btn primary';
    ok.textContent = t('common.ok');
    row.append(cancel, ok);
    body.append(row);
    let mask: OverlayMask | null = null;
    let settled = false;
    const done = (value: T | null): void => {
      if (settled) return;
      settled = true;
      mask?.close();
      resolve(value);
    };
    const submit = (): void => {
      const value = confirm();
      if (value !== false) done(value);
    };
    cancel.addEventListener('click', () => done(null));
    ok.addEventListener('click', submit);
    body.addEventListener('keydown', event => {
      if (isCompositionKey(event) || event.key !== 'Enter') return;
      // 按钮与下拉框的 Enter 是它们自己的原生动作（取消就是取消），不能劫持成「确定」
      const target = event.target as HTMLElement | null;
      if (target && (target.tagName === 'BUTTON' || target.tagName === 'SELECT')) return;
      // Enter 必须先 preventDefault：确定后焦点回到编辑器，随后的默认动作不得落进文档
      event.preventDefault();
      submit();
    });
    mask = overlayDialog(title, body, () => done(null));
    document.body.appendChild(mask);
  });
}

const UNSAFE_LINK_SCHEME = /^(?:javascript|vbscript|data|file|about|blob):/i;

/** 「插入 / 编辑链接」对话框：链接文字 + 地址。确定返回草稿，取消或关闭返回 null。 */
export function linkDialog(initial: { text: string; href: string }): Promise<{ text: string; href: string } | null> {
  const body = document.createElement('div');
  body.className = 'ov-body dlg-form';
  const text = document.createElement('input');
  text.className = 'dlg-input';
  text.type = 'text';
  text.value = initial.text;
  const href = document.createElement('input');
  href.className = 'dlg-input';
  href.type = 'text';
  href.spellcheck = false;
  href.placeholder = 'https://';
  href.value = initial.href;
  href.setAttribute('autofocus', '');
  body.append(formField(t('md.linkText'), text), formField(t('md.linkAddress'), href));
  return formDialog(t('md.linkDialogTitle'), body, () => {
    const address = href.value.trim();
    // 前导控制字符不改变浏览器对协议的解析，判危险协议前先剔除
    if (!address || UNSAFE_LINK_SCHEME.test(address.replace(/[\s\u0000-\u001f]/g, ''))) {
      flash(t('md.linkAddressInvalid'));
      href.focus();
      return false;
    }
    return { text: text.value.trim(), href: address };
  });
}

const TABLE_MAX_ROWS = 100;
const TABLE_MAX_COLS = 50;

/** 「插入表格」对话框：行数（含表头行）× 列数。确定返回行列数，取消或关闭返回 null。 */
export function insertTableDialog(defaults: { rows: number; cols: number } = { rows: 3, cols: 3 }): Promise<{ rows: number; cols: number } | null> {
  const body = document.createElement('div');
  body.className = 'ov-body dlg-form';
  const rows = numberControl(defaults.rows, 1, TABLE_MAX_ROWS);
  rows.setAttribute('autofocus', '');
  const cols = numberControl(defaults.cols, 1, TABLE_MAX_COLS);
  body.append(formField(t('md.table.rows'), rows), formField(t('md.table.cols'), cols));
  return formDialog(t('md.table.insertTitle'), body, () => ({
    rows: Math.min(TABLE_MAX_ROWS, Math.max(1, integerValue(rows, 3))),
    cols: Math.min(TABLE_MAX_COLS, Math.max(1, integerValue(cols, 3))),
  }));
}

const RADIX_OPTIONS = [[10, 'colnum.radix10'], [16, 'colnum.radix16'], [8, 'colnum.radix8'], [2, 'colnum.radix2']] as const;
const NUMBERING_MAX_DIGITS = 16;

/**
 * 「列编号」结构化对话框：起始值、步长、最小位数（不足补零）、进制、前后缀，外加按当前参数生成的前 4 行实时预览。
 * 确定返回参数，取消或关闭返回 null；实际写入由调用方完成。
 */
export function columnNumberingDialog(form: {
  rows: number;
  defaults?: ColumnNumberingOptions;
  /** 按参数逐行生成编号文本；对话框只取前 4 行作预览。 */
  format: (options: ColumnNumberingOptions) => string[];
}): Promise<ColumnNumberingOptions | null> {
  const defaults = form.defaults ?? { start: 1, step: 1, minDigits: 0, radix: 10, prefix: '', suffix: '' };
  const body = document.createElement('div');
  body.className = 'ov-body';
  const grid = document.createElement('div');
  grid.className = 'dlg-form';
  const start = numberControl(defaults.start);
  start.setAttribute('autofocus', '');
  const step = numberControl(defaults.step);
  const minDigits = numberControl(defaults.minDigits, 0, NUMBERING_MAX_DIGITS);
  const radix = document.createElement('select');
  radix.className = 'dlg-input';
  for (const [value, key] of RADIX_OPTIONS) {
    const option = document.createElement('option');
    option.value = String(value);
    option.textContent = t(key);
    radix.append(option);
  }
  radix.value = String(defaults.radix);
  const prefix = document.createElement('input');
  prefix.className = 'dlg-input';
  prefix.type = 'text';
  prefix.maxLength = 32;
  prefix.value = defaults.prefix;
  const suffix = document.createElement('input');
  suffix.className = 'dlg-input';
  suffix.type = 'text';
  suffix.maxLength = 32;
  suffix.value = defaults.suffix;
  grid.append(
    formField(t('colnum.start'), start), formField(t('colnum.step'), step),
    formField(t('colnum.minDigits'), minDigits), formField(t('colnum.radix'), radix),
    formField(t('colnum.prefix'), prefix), formField(t('colnum.suffix'), suffix),
  );
  const read = (): ColumnNumberingOptions => ({
    start: integerValue(start, 1),
    step: integerValue(step, 1),
    minDigits: Math.min(NUMBERING_MAX_DIGITS, Math.max(0, integerValue(minDigits, 0))),
    radix: Number(radix.value) as ColumnNumberingOptions['radix'],
    prefix: prefix.value,
    suffix: suffix.value,
  });
  const caption = document.createElement('div');
  caption.className = 'colnum-caption';
  const preview = document.createElement('pre');
  preview.className = 'colnum-preview';
  preview.setAttribute('aria-live', 'polite');
  const refresh = (): void => {
    caption.textContent = `${t('colnum.preview')} · ${tf('colnum.appliesTo', form.rows)}`;
    preview.replaceChildren(...form.format(read()).slice(0, 4).map(line => {
      const lineEl = document.createElement('div');
      lineEl.textContent = line;
      return lineEl;
    }));
  };
  body.addEventListener('input', refresh);
  body.addEventListener('change', refresh);
  refresh();
  body.append(grid, caption, preview);
  return formDialog(t('colnum.title'), body, () => read());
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
  document.addEventListener('scroll', dismiss, true);
  window.addEventListener('resize', dismiss);
  wordCountPop = pop;
  wordCountDismiss = () => {
    document.removeEventListener('pointerdown', outside, true);
    document.removeEventListener('keydown', onKey, true);
    document.removeEventListener('scroll', dismiss, true);
    window.removeEventListener('resize', dismiss);
  };
}
