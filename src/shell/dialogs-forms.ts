// dialogs-forms —— 低频结构化表单对话框：新建文件、Markdown 链接、插入表格与列编号。
// 按需动态加载，避免首屏静态打包表单构建与校验逻辑。

import { isCompositionKey } from '../common/composition-key';
import { errorText, t, tf } from '../common/i18n';
import { revealInDir, type TextJobSnapshot, type TextJobSpec, textJobCancel, textJobResult, textJobStart } from '../common/ipc';
import type { ColumnNumberingOptions } from '../text-view/rect';
import { flash, type OverlayMask, overlayDialog } from './chrome';

const tr = (k: string, fb: string): string => {
  const v = t(k);
  return v === k ? fb : v;
};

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

export interface TextJobDialogOptions {
  initialSourcePath?: string;
  onOpenOutputFile?: (path: string) => void;
  onRevealInFolder?: (path: string) => void;
}

/** 带图形化路径浏览按钮的输入行（标签与输入框保留语义关联）。 */
function formPathField(
  labelText: string,
  input: HTMLInputElement,
  buttonLabel: string,
  buttonClass: string,
  onBrowse: () => Promise<void>,
): { field: HTMLDivElement; caption: HTMLSpanElement; browseBtn: HTMLButtonElement } {
  const field = document.createElement('div');
  field.className = 'form-field';
  const caption = document.createElement('span');
  caption.textContent = labelText;
  input.setAttribute('aria-label', labelText);
  input.style.flex = '1';
  input.style.minWidth = '0';
  const row = document.createElement('div');
  row.style.cssText = 'display:flex;gap:6px;align-items:center;width:100%';
  const browseBtn = document.createElement('button');
  browseBtn.type = 'button';
  browseBtn.className = `dlg-btn ${buttonClass}`;
  browseBtn.textContent = buttonLabel;
  browseBtn.addEventListener('click', () => {
    void onBrowse().catch(err => flash(tf('err.openSysFail', errorText(err))));
  });
  row.append(input, browseBtn);
  field.append(caption, row);
  return { field, caption, browseBtn };
}

/** 大文件提取、拆分与合并对话框：支持图形化浏览、顺序预览、后台进度轮询、安全取消与产出直达打开（保持源文件只读）。 */
export function openTextJobDialog(
  initialSourceOrOpts: string | TextJobDialogOptions = '',
  extraOpts?: Omit<TextJobDialogOptions, 'initialSourcePath'>,
): OverlayMask {
  const opts: TextJobDialogOptions = typeof initialSourceOrOpts === 'string'
    ? { initialSourcePath: initialSourceOrOpts, ...extraOpts }
    : initialSourceOrOpts;
  const initialSource = opts.initialSourcePath ?? '';
  const onOpenOutputFile = opts.onOpenOutputFile;
  const onRevealInFolder = opts.onRevealInFolder ?? ((targetPath: string) => {
    void revealInDir(targetPath).catch(err => flash(tf('err.openSysFail', errorText(err))));
  });

  const body = document.createElement('div');
  body.className = 'ov-body dlg-form';

  const kindSel = document.createElement('select');
  kindSel.className = 'dlg-input';
  for (const [value, label] of [
    ['extract', t('textJob.extract')],
    ['split', t('textJob.split')],
    ['merge', t('textJob.merge')],
  ] as const) {
    const opt = document.createElement('option');
    opt.value = value;
    opt.textContent = label;
    kindSel.appendChild(opt);
  }
  const sourceInput = document.createElement('input');
  sourceInput.className = 'dlg-input';
  sourceInput.type = 'text';
  sourceInput.value = initialSource;

  const outputInput = document.createElement('input');
  outputInput.className = 'dlg-input';
  outputInput.type = 'text';

  const prefixInput = document.createElement('input');
  prefixInput.className = 'dlg-input';
  prefixInput.type = 'text';

  const startLineInput = document.createElement('input');
  startLineInput.className = 'dlg-input';
  startLineInput.type = 'number';
  startLineInput.min = '1';
  const endLineInput = document.createElement('input');
  endLineInput.className = 'dlg-input';
  endLineInput.type = 'number';
  endLineInput.min = '1';

  const modeSel = document.createElement('select');
  modeSel.className = 'dlg-input';
  for (const [value, label] of [['include', t('textJob.include')], ['exclude', t('textJob.exclude')]] as const) {
    const opt = document.createElement('option');
    opt.value = value;
    opt.textContent = label;
    modeSel.appendChild(opt);
  }
  const patternInput = document.createElement('input');
  patternInput.className = 'dlg-input';
  patternInput.type = 'text';

  const makeCheck = (labelText: string): { el: HTMLLabelElement; input: HTMLInputElement } => {
    const lab = document.createElement('label');
    lab.className = 'tv-bar-cb';
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    lab.append(cb, document.createTextNode(labelText));
    return { el: lab, input: cb };
  };
  const regexCb = makeCheck(t('textJob.regex'));
  const caseCb = makeCheck(t('textJob.caseSensitive'));
  const wordCb = makeCheck(t('textJob.wholeWord'));
  const flagsRow = document.createElement('div');
  flagsRow.style.cssText = 'display:flex;gap:12px;flex-wrap:wrap';
  flagsRow.append(regexCb.el, caseCb.el, wordCb.el);

  const beforeInput = numberControl(0, 0, 10_000);
  const afterInput = numberControl(0, 0, 10_000);

  const splitModeSel = document.createElement('select');
  splitModeSel.className = 'dlg-input';
  for (const [value, label] of [['lines', t('textJob.splitLines')], ['bytes', t('textJob.splitBytes')]] as const) {
    const opt = document.createElement('option');
    opt.value = value;
    opt.textContent = label;
    splitModeSel.appendChild(opt);
  }
  const splitLimitInput = numberControl(100_000, 1);
  const allowOversizedCb = makeCheck(t('textJob.allowOversized'));

  const partsInput = document.createElement('textarea');
  partsInput.className = 'dlg-input';
  partsInput.rows = 5;
  partsInput.spellcheck = false;

  const overwriteCb = makeCheck(t('textJob.overwrite'));

  const extractBox = document.createElement('div');
  extractBox.className = 'dlg-form';
  extractBox.append(
    formField(t('textJob.startLine'), startLineInput),
    formField(t('textJob.endLine'), endLineInput),
    formField(t('textJob.mode'), modeSel),
    formField(t('textJob.pattern'), patternInput),
    flagsRow,
    formField(t('textJob.before'), beforeInput),
    formField(t('textJob.after'), afterInput),
  );

  const splitBox = document.createElement('div');
  splitBox.className = 'dlg-form';
  splitBox.append(
    formField(t('textJob.prefix'), prefixInput),
    formField(t('textJob.splitMode'), splitModeSel),
    formField(t('textJob.splitLimit'), splitLimitInput),
    allowOversizedCb.el,
  );

  const mergeBox = document.createElement('div');
  mergeBox.className = 'dlg-form';
  const partsField = document.createElement('div');
  partsField.className = 'form-field';
  const partsHead = document.createElement('div');
  partsHead.style.cssText = 'display:flex;align-items:center;justify-content:space-between;gap:8px;width:100%';
  const partsCap = document.createElement('span');
  partsCap.textContent = t('textJob.parts');
  partsInput.setAttribute('aria-label', t('textJob.parts'));
  const addPartsBtn = document.createElement('button');
  addPartsBtn.type = 'button';
  addPartsBtn.className = 'dlg-btn textjob-browse-parts';
  addPartsBtn.textContent = tr('textJob.addParts', 'Add parts…');
  addPartsBtn.addEventListener('click', () => {
    void import('@tauri-apps/plugin-dialog').then(({ open }) => open({ multiple: true, directory: false })).then(picked => {
      if (!picked) return;
      const items = (Array.isArray(picked) ? picked : [picked]).map(p => p.trim()).filter(Boolean);
      if (!items.length) return;
      const existing = partsInput.value.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
      partsInput.value = [...existing, ...items].join('\n');
    }).catch(err => flash(tf('err.openSysFail', errorText(err))));
  });
  partsHead.append(partsCap, addPartsBtn);
  partsField.append(partsHead, partsInput);
  mergeBox.appendChild(partsField);

  const browseLabel = tr('textJob.browse', 'Browse…');
  const { field: sourceField } = formPathField(
    t('textJob.source'),
    sourceInput,
    browseLabel,
    'textjob-browse-source',
    async () => {
      const { open } = await import('@tauri-apps/plugin-dialog');
      const picked = await open({
        multiple: false,
        directory: false,
        defaultPath: sourceInput.value.trim() || undefined,
      });
      if (typeof picked === 'string' && picked.trim()) sourceInput.value = picked;
    },
  );
  const { field: outputField, caption: outputCaption } = formPathField(
    t('textJob.output'),
    outputInput,
    browseLabel,
    'textjob-browse-output',
    async () => {
      const dialog = await import('@tauri-apps/plugin-dialog');
      if (kindSel.value === 'split') {
        const picked = await dialog.open({
          directory: true,
          multiple: false,
          defaultPath: outputInput.value.trim() || undefined,
        });
        if (typeof picked === 'string' && picked.trim()) outputInput.value = picked;
      } else {
        const picked = await dialog.save({
          defaultPath: outputInput.value.trim() || sourceInput.value.trim() || undefined,
        });
        if (typeof picked === 'string' && picked.trim()) outputInput.value = picked;
      }
    },
  );

  const syncKind = (): void => {
    const kind = kindSel.value;
    sourceField.hidden = kind === 'merge';
    extractBox.hidden = kind !== 'extract';
    splitBox.hidden = kind !== 'split';
    mergeBox.hidden = kind !== 'merge';
    const label = kind === 'split' ? t('textJob.outputDir') : t('textJob.output');
    outputCaption.textContent = label;
    outputInput.setAttribute('aria-label', label);
  };
  kindSel.addEventListener('change', syncKind);
  syncKind();

  const statusEl = document.createElement('div');
  statusEl.style.cssText = 'font-size:12px;color:var(--muted);min-height:1.5em;white-space:pre-wrap;overflow-wrap:anywhere';
  const listEl = document.createElement('div');
  listEl.className = 'textjob-outputs';
  listEl.setAttribute('role', 'list');
  listEl.hidden = true;
  listEl.style.cssText = 'max-height:10em;overflow:auto;font-size:12px;margin:0;display:flex;flex-direction:column;gap:4px';

  const row = document.createElement('div');
  row.className = 'ov-row';
  const cancelBtn = document.createElement('button');
  cancelBtn.className = 'dlg-btn';
  cancelBtn.textContent = t('textJob.cancel');
  cancelBtn.disabled = true;
  const closeBtn = document.createElement('button');
  closeBtn.className = 'dlg-btn';
  closeBtn.textContent = t('textJob.close');
  const startBtn = document.createElement('button');
  startBtn.className = 'dlg-btn primary';
  startBtn.textContent = t('textJob.start');
  row.append(cancelBtn, closeBtn, startBtn);

  body.append(formField(t('textJob.kind'), kindSel), sourceField, outputField, extractBox, splitBox, mergeBox, overwriteCb.el, statusEl, listEl, row);

  let activeJobId: string | null = null;
  let timer: ReturnType<typeof setInterval> | null = null;
  let closed = false;
  const stopPoll = (): void => {
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
  };
  const renderSnapshot = (snap: TextJobSnapshot): void => {
    statusEl.textContent = tf('textJob.progress', snap.state, snap.linesProcessed, snap.bytesRead, snap.totalBytes, snap.itemsDone);
    if (snap.outputs.length) {
      listEl.hidden = false;
      listEl.replaceChildren(...snap.outputs.map(o => {
        const item = document.createElement('div');
        item.className = 'textjob-output-item';
        item.setAttribute('role', 'listitem');
        item.style.cssText = 'display:flex;align-items:center;gap:6px;flex-wrap:wrap';
        const openBtn = document.createElement('button');
        openBtn.type = 'button';
        openBtn.className = 'dlg-btn textjob-output-open';
        openBtn.dataset.path = o.path;
        openBtn.title = tr('textJob.openOutputTip', 'Open this file in a tab');
        openBtn.style.cssText = 'flex:1;min-width:0;text-align:left;overflow:hidden;text-overflow:ellipsis;white-space:nowrap';
        openBtn.textContent = `${o.index}. ${o.fileName} (${o.bytes} B, sha256=${o.sha256.slice(0, 12)}…)`;
        openBtn.addEventListener('click', () => {
          if (onOpenOutputFile) {
            onOpenOutputFile(o.path);
          } else {
            body.dispatchEvent(new CustomEvent('ziedit:open-file', { bubbles: true, detail: { path: o.path } }));
          }
        });
        const revealBtn = document.createElement('button');
        revealBtn.type = 'button';
        revealBtn.className = 'dlg-btn textjob-output-reveal';
        revealBtn.dataset.path = o.path;
        revealBtn.textContent = t('ctx.revealInExplorer');
        revealBtn.addEventListener('click', () => onRevealInFolder(o.path));
        item.append(openBtn, revealBtn);
        return item;
      }));
    }
    if (snap.state === 'completed') statusEl.textContent = tf('textJob.done', snap.outputs.length);
    else if (snap.state === 'partial') statusEl.textContent = tf('textJob.partial', snap.outputs.length, snap.error ?? '');
    else if (snap.state === 'cancelled') statusEl.textContent = tf('textJob.cancelled', snap.outputs.length);
    else if (snap.state === 'failed') statusEl.textContent = tf('textJob.failed', snap.error ?? '');
  };

  const buildSpec = (): TextJobSpec | null => {
    const out = outputInput.value.trim();
    if (!out) return null;
    if (kindSel.value === 'extract') {
      const sourcePath = sourceInput.value.trim();
      if (!sourcePath) return null;
      const sRaw = startLineInput.value.trim();
      const eRaw = endLineInput.value.trim();
      const startLine = sRaw ? integerValue(startLineInput, 0) : undefined;
      const endLine = eRaw ? integerValue(endLineInput, 0) : undefined;
      if ((startLine !== undefined && startLine < 1) || (endLine !== undefined && endLine < 1)) return null;
      if (startLine !== undefined && endLine !== undefined && endLine < startLine) return null;
      return {
        kind: 'extract', sourcePath, outputPath: out, startLine, endLine,
        mode: modeSel.value === 'exclude' ? 'exclude' : 'include',
        pattern: patternInput.value, regex: regexCb.input.checked,
        caseSensitive: caseCb.input.checked, wholeWord: wordCb.input.checked,
        before: Math.max(0, integerValue(beforeInput, 0)),
        after: Math.max(0, integerValue(afterInput, 0)),
        overwrite: overwriteCb.input.checked,
      };
    }
    if (kindSel.value === 'split') {
      const sourcePath = sourceInput.value.trim();
      const limit = integerValue(splitLimitInput, 0);
      if (!sourcePath || limit < 1) return null;
      return {
        kind: 'split', sourcePath, outputDir: out,
        prefix: prefixInput.value.trim() || undefined,
        mode: splitModeSel.value === 'bytes' ? 'bytes' : 'lines',
        limit, allowOversizedSingleLine: allowOversizedCb.input.checked,
        overwrite: overwriteCb.input.checked,
      };
    }
    const parts = partsInput.value.split(/\r?\n/).map(s => s.trim()).filter(Boolean).map(path => ({ path }));
    if (parts.length === 0) return null;
    return { kind: 'merge', parts, outputPath: out, overwrite: overwriteCb.input.checked };
  };

  startBtn.addEventListener('click', () => {
    const spec = buildSpec();
    if (!spec) { statusEl.textContent = t('textJob.invalid'); return; }
    startBtn.disabled = true;
    cancelBtn.disabled = false;
    listEl.hidden = true;
    listEl.replaceChildren();
    void textJobStart(spec).then(({ jobId }) => {
      activeJobId = jobId;
      timer = setInterval(() => {
        const currentId = activeJobId;
        if (closed || !currentId) return;
        void textJobResult(currentId, false).then(snap => {
          renderSnapshot(snap);
          if (snap.state !== 'running') {
            stopPoll();
            cancelBtn.disabled = true;
            startBtn.disabled = false;
            activeJobId = null;
            void textJobResult(currentId, true).catch(() => undefined);
          }
        }).catch(err => {
          stopPoll();
          cancelBtn.disabled = true;
          startBtn.disabled = false;
          statusEl.textContent = tf('textJob.failed', String(err));
        });
      }, 250);
    }).catch(err => {
      cancelBtn.disabled = true;
      startBtn.disabled = false;
      statusEl.textContent = tf('textJob.failed', String(err));
    });
  });

  cancelBtn.addEventListener('click', () => {
    if (!activeJobId) return;
    cancelBtn.disabled = true;
    void textJobCancel(activeJobId).catch(() => undefined);
  });

  const mask = overlayDialog(t('textJob.title'), body, () => {
    closed = true;
    stopPoll();
    if (activeJobId) void textJobCancel(activeJobId).catch(() => undefined);
  });
  closeBtn.addEventListener('click', () => mask.close());
  document.body.appendChild(mask);
  return mask;
}

export {
  openAssetInventoryDialog,
  openChapterSplitDialog,
  openExportReviewDialog,
  openRemoteImageDecisionDialog,
  openReplacePreviewDialog,
  openTextTransformDialog,
} from './workflow-dialogs';
