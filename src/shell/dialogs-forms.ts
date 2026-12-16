// dialogs-forms —— 低频结构化表单对话框：新建文件、Markdown 链接、插入表格与列编号。
// 按需动态加载，避免首屏静态打包表单构建与校验逻辑。

import { isCompositionKey } from '../common/composition-key';
import { t, tf } from '../common/i18n';
import type { ColumnNumberingOptions } from '../text-view/rect';
import { flash, overlayDialog, type OverlayMask } from './chrome';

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
      const target = event.target as HTMLElement | null;
      if (target && (target.tagName === 'BUTTON' || target.tagName === 'SELECT')) return;
      event.preventDefault();
      submit();
    });
    mask = overlayDialog(title, body, () => done(null));
    document.body.appendChild(mask);
  });
}

const UNSAFE_LINK_SCHEME = /^(?:javascript|vbscript|data|file|about|blob):/i;

function stripControlAndWhitespace(input: string): string {
  let out = '';
  for (let i = 0; i < input.length; i++) {
    const code = input.charCodeAt(i);
    if (code <= 0x20 || /\s/.test(input[i])) continue;
    out += input[i];
  }
  return out;
}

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
    if (!address || UNSAFE_LINK_SCHEME.test(stripControlAndWhitespace(address))) {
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
    sel.value = defaultFormat ?? formats[0].id;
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

export function newFileDialog() {
  return dlgPromptWithFormat(t('ctx.newFile'), [
    { id: 'txt', label: t('fmt.txt') },
    { id: 'md', label: t('fmt.md') },
    { id: 'csv', label: t('fmt.csv') },
    { id: 'json', label: t('fmt.json') },
    { id: 'xml', label: t('fmt.xml') },
    { id: 'log', label: t('fmt.log') },
  ]);
}
