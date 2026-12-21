// panels —— 侧栏面板（符号列表 查找文件 Ctrl+Shift+F / 设置）+ 通用覆盖层
import {
  changeList,
  changeReport,
  changeRevert,
  checksum,
  findInFiles,
  findCancel,
  searchCancel,
  searchNext,
  searchOpen,
  textSave,
  normalizeSave,
  normalizePreview,
  encodeConvertSave,
  ENC_TARGETS,
  textLines,
  textOpen,
  type SearchHitItem,
  type SearchScope,
  type SearchSourceRef,
} from '../common/ipc';
import { SearchSession } from './search-session';
export const buildSearchSources = SearchSession.buildSources;
import { listen } from '@tauri-apps/api/event';
import { extractTreeSymbols, loadHighlightParser } from '../text-view/highlight';
import { dlgAlert, overlayDialog, type OverlayMask } from './chrome';
import { errorText, t, tf } from '../common/i18n';
import { writeClipboardText } from '../common/clipboard';
import { confirmWriteTarget } from './save-target';
import { writeErrorReceipt, writeReceipt } from '../common/operation-state';

/** 保存目标的词法规范化；Windows 路径不区分大小写。 */
export function sameSavePath(a: string, b: string): boolean {
  const normalize = (path: string) => {
    const windows = /^[a-z]:[\\/]|^\\\\/i.test(path);
    const parts: string[] = [];
    for (const part of path.replace(/\\/g, '/').split('/')) {
      if (part === '.' || !part) continue;
      if (part === '..' && parts.length && parts[parts.length - 1] !== '..') parts.pop();
      else parts.push(part);
    }
    const result = parts.join('/');
    return windows ? result.toLowerCase() : result;
  };
  return normalize(a) === normalize(b);
}

function assertSaveAllowed(opts: { path: string; isReadOnly?: () => boolean }, target?: string): void {
  if (opts.isReadOnly?.()) throw new Error(t('set.readOnlyMode'));
  if (target && sameSavePath(opts.path, target)) throw new Error(t('save.sourceTargetSame'));
}

/**
 * 规范化另存共享对话框（增补）：编辑菜单入口与对比视图
 * 工具栏入口同一实现；对比视图经 pathNote 附"作用于 A 侧"提示。挂载后返回 body。
 */
export function normalizeSaveDialog(opts: {
  isReadOnly?: () => boolean;
  path: string;
  title: string;
  flash: (msg: string) => void;
  /** 顶部路径说明行（如"作用于 A：<路径>"），缺省不显示 */
  pathNote?: string;
  onError?: (msg: string) => void;
}): HTMLElement {
  const body = document.createElement('div');
  body.className = 'ov-body';
  if (opts.pathNote) {
    const note = document.createElement('div');
    note.className = 'ov-path';
    note.textContent = opts.pathNote;
    body.appendChild(note);
  }
  const mk = (label: string, key: string) => {
    const lab = document.createElement('label');
    lab.className = 'set-row';
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.dataset.opt = key;
    lab.append(cb, document.createTextNode(label));
    body.appendChild(lab);
  };
  mk(t('cmp.stripBom'), 'stripBom');
  mk(t('cmp.nfc'), 'nfc');
  mk(t('cmp.fullToHalf'), 'fullToHalf');
  const nlLab = document.createElement('label');
  nlLab.className = 'set-row';
  const nlSel = document.createElement('select');
  const nlOpts: Array<[string, string]> = [['', t('cmp.eolKeep')], ['LF', '→ LF'], ['CRLF', '→ CRLF']];
  for (const [v, lab] of nlOpts) {
    const o = document.createElement('option');
    o.value = v;
    o.textContent = lab;
    nlSel.appendChild(o);
  }
  nlLab.append(document.createTextNode(t('cmp.eolLabel')), nlSel);
  body.appendChild(nlLab);
  // 预览修复 diff（勾选 → 预览 → 另存）
  const currentOpts = () => ({
    stripBom: (body.querySelector('[data-opt=stripBom]') as HTMLInputElement)?.checked ?? false,
    nfc: (body.querySelector('[data-opt=nfc]') as HTMLInputElement)?.checked ?? false,
    newline: nlSel.value || null,
    fullToHalf: (body.querySelector('[data-opt=fullToHalf]') as HTMLInputElement)?.checked ?? false,
  });
  const pvBtn = document.createElement('button');
  pvBtn.className = 'dlg-btn';
  pvBtn.textContent = t('cmp.previewFix');
  const pvBox = document.createElement('div');
  pvBox.className = 'norm-preview';
  const renderPreview = (p: { same: boolean; changed: number; added: number; removed: number; sample: Array<{ line: number; before: string; after: string }> }) => {
    pvBox.textContent = '';
    if (p.same) {
      pvBox.appendChild(document.createTextNode(t('cmp.previewSame')));
      return;
    }
    const head = document.createElement('div');
    head.className = 'norm-preview-head';
    head.textContent = tf('cmp.previewChanged', p.changed, p.added, p.removed);
    pvBox.appendChild(head);
    for (const s of p.sample) {
      const row = document.createElement('div');
      row.className = 'norm-preview-row';
      const no = document.createElement('span');
      no.className = 'norm-preview-no';
      no.textContent = String(s.line);
      const pair = document.createElement('span');
      pair.className = 'norm-preview-pair';
      const b = document.createElement('del');
      b.textContent = s.before || '·';
      const a = document.createElement('ins');
      a.textContent = s.after || '·';
      pair.append(b, a);
      row.append(no, pair);
      pvBox.appendChild(row);
    }
  };
  pvBtn.addEventListener('click', () => {
    void (async () => {
      try {
        renderPreview(await normalizePreview(opts.path, currentOpts()));
      } catch (err) {
        (opts.onError ?? dlgAlert)(tf('cmp.normalizeFail', errorText(err)));
      }
    })();
  });
  body.append(pvBtn, pvBox);
  const btn = document.createElement('button');
  btn.className = 'dlg-btn primary';
  btn.textContent = t('cmp.saveAsNew');
  btn.addEventListener('click', () => {
    const g = (k: string) => (body.querySelector(`[data-opt=${k}]`) as HTMLInputElement)?.checked ?? false;
    void (async () => {
      try { assertSaveAllowed(opts); } catch (err) { (opts.onError ?? dlgAlert)(String(err)); return; }
      const { save: saveDialog } = await import('@tauri-apps/plugin-dialog');
      const target = await saveDialog({
        defaultPath: (opts.path.split(/[\\/]/).pop() ?? 'a') + '.normalized',
      });
      if (!target) return;
      try {
        assertSaveAllowed(opts, target);
        await normalizeSave(opts.path, target, {
          stripBom: g('stripBom'),
          nfc: g('nfc'),
          newline: nlSel.value || null,
          fullToHalf: g('fullToHalf'),
        });
        (body.closest('.ov-mask') as OverlayMask | null)?.close();
        opts.flash(tf('cmp.normalizedSaved', target));
      } catch (err) {
        (opts.onError ?? dlgAlert)(tf('cmp.normalizeFail', errorText(err)));
      }
    })();
  });
  // 底部操作按钮收进右对齐的按钮栏（与其他弹窗底栏同一口径）
  const actions = document.createElement('div');
  actions.className = 'ov-row';
  actions.append(btn);
  body.appendChild(actions);
  document.body.appendChild(overlayDialog(opts.title, body, () => void 0));
  return body;
}

export function encodeConvertDialog(opts: {
  isReadOnly?: () => boolean;
  path: string;
  fromEnc: string;
  title: string;
  flash: (msg: string) => void;
  pathNote?: string;
  onError?: (msg: string) => void;
}): HTMLElement {
  const body = document.createElement('div');
  body.className = 'ov-body';
  if (opts.pathNote) {
    const note = document.createElement('div');
    note.className = 'ov-path';
    note.textContent = opts.pathNote;
    body.appendChild(note);
  }
  const fromLab = document.createElement('label');
  fromLab.className = 'set-row';
  fromLab.append(document.createTextNode(t('cmp.srcEnc')), document.createTextNode(opts.fromEnc));
  body.appendChild(fromLab);
  const toLab = document.createElement('label');
  toLab.className = 'set-row';
  const sel = document.createElement('select');
  for (const e of ENC_TARGETS) {
    const o = document.createElement('option');
    o.value = e;
    o.textContent = e;
    if (e === 'UTF-8') o.selected = true;
    sel.appendChild(o);
  }
  toLab.append(document.createTextNode(t('enc.target')), sel);
  body.appendChild(toLab);
  const btn = document.createElement('button');
  btn.className = 'dlg-btn primary';
  btn.textContent = t('cmp.saveAsNew');
  btn.addEventListener('click', () => {
    void (async () => {
      try { assertSaveAllowed(opts); } catch (err) { (opts.onError ?? dlgAlert)(String(err)); return; }
      const { save: saveDialog } = await import('@tauri-apps/plugin-dialog');
      const target = await saveDialog({
        defaultPath: (opts.path.split(/[\\/]/).pop() ?? 'a') + '.' + sel.value.toLowerCase().replace(/-/g, ''),
      });
      if (!target) return;
      try {
        assertSaveAllowed(opts, target);
        await encodeConvertSave(opts.path, target, sel.value);
        (body.closest('.ov-mask') as OverlayMask | null)?.close();
        opts.flash(tf('enc.saved', sel.value, target));
      } catch (err) {
        (opts.onError ?? dlgAlert)(tf('enc.fail', errorText(err)));
      }
    })();
  });
  // 底部操作按钮收进右对齐的按钮栏（与其他弹窗底栏同一口径）
  const actions = document.createElement('div');
  actions.className = 'ov-row';
  actions.append(btn);
  body.appendChild(actions);
  document.body.appendChild(overlayDialog(opts.title, body, () => void 0));
  return body;
}

/** 语言 → 符号正则（的通用规则简化版） */
const SYMBOL_RULES: Record<string, RegExp[]> = {
  JavaScript: [/^\s*(?:export\s+)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)/, /^\s*(?:export\s+)?class\s+([A-Za-z_$][\w$]*)/, /^\s*(?:export\s+)?(?:const|let)\s+([A-Za-z_$][\w$]*)\s*=/],
  TypeScript: [/^\s*(?:export\s+)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)/, /^\s*(?:export\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)/, /^\s*(?:export\s+)?(?:interface|type|enum)\s+([A-Za-z_$][\w$]*)/, /^\s*(?:export\s+)?(?:const|let)\s+([A-Za-z_$][\w$]*)\s*[=:]/],
  Python: [/^\s*(?:async\s+)?def\s+([A-Za-z_]\w*)/, /^\s*class\s+([A-Za-z_]\w*)/],
  Rust: [/^\s*(?:(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?fn)\s+([A-Za-z_]\w*)/, /^\s*(?:pub\s+)?(?:struct|enum|trait)\s+([A-Za-z_]\w*)/],
  Markdown: [/^#{1,6}\s+(.+)/],
  JSON: [/^\s{2}"([^"]+)"\s*:/],
  YAML: [/^(\s*)([A-Za-z_][\w-]*):/],
  C: [/^\s*(?:static\s+)?[A-Za-z_][\w\s*]*\s+\**([A-Za-z_]\w*)\s*\(/],
  'C++': [/^\s*(?:[A-Za-z_][\w:<>,\s*]+)\s+([A-Za-z_]\w*)\s*\(/, /^\s*(?:class|struct)\s+([A-Za-z_]\w*)/],
  Java: [/^\s*(?:public|private|protected)?\s*(?:static\s+)?(?:final\s+)?(?:class|void|[A-Za-z_][\w<>[\]]*)\s+([A-Za-z_]\w*)\s*\(/, /^\s*class\s+([A-Za-z_]\w*)/],
};

export interface SymbolItem {
  line: number;
  name: string;
  kind: string;
}

const TREE_SYMBOL_LANGS = ['JavaScript', 'TypeScript', 'Markdown', 'JSON', 'YAML'];

function usesTreeSymbols(text: string, language: string): boolean {
  if (!TREE_SYMBOL_LANGS.includes(language)) return false;
  let lineCount = 1;
  for (let at = text.indexOf('\n'); at >= 0 && lineCount <= 50000; at = text.indexOf('\n', at + 1)) lineCount++;
  return lineCount <= 50000;
}

/** 编辑面大纲读当前未保存缓冲——文本版符号提取（Lezer 语言整树 ≤50000 行，其余正则词表）。 */
export function symbolsFromText(text: string, language: string): SymbolItem[] {
  if (usesTreeSymbols(text, language)) {
    return extractTreeSymbols(text, language).map(s => ({ line: s.line, name: s.name, kind: s.kind }));
  }
  const rules = SYMBOL_RULES[language];
  if (!rules) return [];
  const out: SymbolItem[] = [];
  let from = 0;
  let lineNo = 1;
  while (from <= text.length) {
    const end = text.indexOf('\n', from);
    const line = text.slice(from, end < 0 ? text.length : end);
    for (const re of rules) {
      const m = line.match(re);
      if (m?.[1]) {
        out.push({ line: lineNo, name: m[1].trim(), kind: t('sym.symbol') });
        break;
      }
    }
    if (end < 0) break;
    from = end + 1;
    lineNo++;
  }
  return out;
}

/** 大纲异步入口：同步解析前只加载当前语言对应的 Lezer 语法包。 */
export async function symbolsFromTextAsync(text: string, language: string): Promise<SymbolItem[]> {
  if (usesTreeSymbols(text, language)) await loadHighlightParser(language);
  return symbolsFromText(text, language);
}

export async function extractSymbols(path: string, language: string, encoding: string): Promise<SymbolItem[]> {
  const open = await textOpen(path);
  const total = open.totalLines || 0;
  // 行数少但单行极长（压缩的 JSON / JS、数据转储、日志）的文件同样不进大纲：
  // 否则整份文件会被读进 WebView，行数少时还会在主线程同步解析
  if (!total || total > 200000 || ((open as { len?: number }).len ?? 0) > 10 * 1024 * 1024) return [];
  const all: string[] = [];
  const BATCH = 5000;
  for (let from = 1; from <= total;) {
    const got = await textLines(path, from, Math.min(total, from + BATCH - 1), encoding);
    if (!got.length) break;
    for (let i = 0; i < got.length; i++) {
      if (got[i].no !== from + i) break;
      all.push(got[i].text);
    }
    from = got[got.length - 1].no + 1;
  }
  return symbolsFromTextAsync(all.join('\n'), language);
}

/** 校验和面板 */
export function checksumPanel(path: string): HTMLElement {
  const body = document.createElement('div');
  body.className = 'ov-body';
  const head = document.createElement('div');
  head.textContent = path;
  head.className = 'ov-path';
  body.appendChild(head);
  for (const algo of ['crc32', 'md5', 'sha1', 'sha256'] as const) {
    const row = document.createElement('div');
    row.className = 'sum-row';
    const label = document.createElement('span');
    label.textContent = algo.toUpperCase();
    const val = document.createElement('span');
    val.textContent = '…';
    val.className = 'sum-val';
    row.append(label, val);
    body.appendChild(row);
    void checksum(path, algo)
      .then(h => {
        val.textContent = h;
        val.title = t('sum.copyTip');
        val.classList.add('clickable');
        val.addEventListener('click', () => void writeClipboardText(h));
      })
      .catch(e => {
        val.textContent = String(e);
      });
  }
  return body;
}

/** 跨文件搜索面板（-5） */
export function findInFilesPanel(root: string, onOpen: (path: string, line: number) => void): HTMLElement & { dispose(): void } {
  const body = Object.assign(document.createElement('div'), { dispose() {} });
  body.className = 'ov-body fif';
  const form = document.createElement('div');
  form.className = 'fif-form';
  const rootInput = document.createElement('input');
  rootInput.value = root;
  rootInput.className = 'fif-root';
  const needle = document.createElement('input');
  needle.placeholder = t('fif.needlePh');
  needle.className = 'fif-needle';
  const glob = document.createElement('input');
  glob.value = '*';
  glob.className = 'fif-glob';
  glob.title = t('fif.glob');
  glob.setAttribute('aria-label', t('fif.glob'));
  // 三个匹配选项只有符号（Aa / W / .*）：补悬停说明与无障碍名称
  const caseCb = mkCb('Aa', t('fb.caseTip'));
  const wordCb = mkCb('W', t('fb.wordTip'));
  const reCb = mkCb('.*', t('fb.regexTip'));
  const gitCb = mkCb(t('fif.respectGitignore'), t('fif.respectGitignoreTip'));
  (gitCb.querySelector('input') as HTMLInputElement).checked = true;
  const btn = document.createElement('button');
  btn.textContent = t('fif.search');
  const cancel = document.createElement('button');
  cancel.textContent = t('common.cancel');
  cancel.disabled = true;
  const exportBtn = document.createElement('button');
  exportBtn.textContent = t('fif.export');
  exportBtn.disabled = true;
  form.append(rootInput, glob, needle, caseCb, wordCb, reCb, gitCb, btn, cancel, exportBtn);
  const status = document.createElement('div');
  status.className = 'fif-status';
  status.setAttribute('role', 'status');
  const result = document.createElement('div');
  result.className = 'fif-result';
  result.textContent = t('fif.hint');
  body.append(form, status, result);
  let activeJob: string | null = null;
  let disposed = false;
  let exportText = '';
  let cancelRequested = false;
  let cancelTimer: ReturnType<typeof setTimeout> | undefined;
  const stop = () => {
    cancelRequested = true;
    clearTimeout(cancelTimer);
    if (!activeJob) return;
    const job = activeJob;
    void findCancel(job).catch(e => { if (!disposed) status.textContent = tf('fif.fail', errorText(e)); });
    // IPC 注册与取消可能交错，直到当前任务收口前继续送达取消请求。
    cancelTimer = setTimeout(() => { if (activeJob === job) stop(); }, 100);
  };
  body.dispose = () => { disposed = true; stop(); };
  cancel.addEventListener('click', stop);
  exportBtn.addEventListener('click', () => void (async () => {
    const text = exportText;
    try {
      const { save: saveDialog } = await import('@tauri-apps/plugin-dialog');
      const path = await saveDialog({ defaultPath: 'search-results.txt', filters: [{ name: 'Text', extensions: ['txt'] }] });
      if (!path) return;
      const expected = await confirmWriteTarget(path, 'UTF-8');
      if (!expected || disposed) return;
      const receipt = writeReceipt(await textSave(path, text, 'UTF-8', 0, expected), true, path);
      if (receipt.message) dlgAlert(receipt.message);
    } catch (e) {
      const review = writeErrorReceipt(e);
      if (review?.message) dlgAlert(review.message);
      else if (!disposed) status.textContent = tf('fif.fail', errorText(e));
    }
  })());
  const run = async () => {
    if (activeJob || disposed || !needle.value) return;
    const jobId = crypto.randomUUID();
    activeJob = jobId;
    cancelRequested = false;
    btn.disabled = true;
    cancel.disabled = false;
    exportBtn.disabled = true;
    exportText = '';
    status.textContent = '';
    result.textContent = t('fif.searching');
    let unlisten: (() => void) | undefined;
    try {
      const query = { root: rootInput.value.trim(), needle: needle.value, glob: glob.value, options: {
        caseSensitive: (caseCb.querySelector('input') as HTMLInputElement).checked,
        wholeWord: (wordCb.querySelector('input') as HTMLInputElement).checked,
        regex: (reCb.querySelector('input') as HTMLInputElement).checked,
      }, respectGitignore: (gitCb.querySelector('input') as HTMLInputElement).checked };
      unlisten = await listen<{ jobId: string; scanned: number }>('find-progress', event => {
        if (!disposed && event.payload.jobId === activeJob) status.textContent = tf('fif.progress', event.payload.scanned);
      });
      if (disposed || cancelRequested) { status.textContent = t('fif.cancelled'); return; }
      const report = await findInFiles(query.root, query.needle, query.options, jobId, query.glob, query.respectGitignore);
      if (disposed) return;
      const files = report.files;
      status.textContent = tf('fif.summary', report.scanned, files.length, report.skippedCount)
        + (report.cancelled ? ` · ${t('fif.cancelled')}` : '')
        + (report.limits.length ? ` · ${t('fif.incomplete')}: ${report.limits.join(', ')}` : '');
      exportText = [JSON.stringify(query), status.textContent,
        ...files.flatMap(file => file.hits.map(hit => `${file.path}:${hit.line}:${hit.col}: ${hit.text}`)),
        ...report.skipped.map(item => `${t('fif.skipped')}: ${item.path}: ${item.reason}`),
        ...(report.skippedCount > report.skipped.length ? [tf('fif.omitted', report.skippedCount - report.skipped.length)] : []),
      ].join('\n');
      exportBtn.disabled = false;
      result.innerHTML = '';
      if (report.skippedCount) {
        const details = document.createElement('details');
        const summary = document.createElement('summary');
        summary.textContent = tf('fif.skippedCount', report.skippedCount);
        const list = document.createElement('pre');
        list.textContent = report.skipped.map(item => `${item.path}: ${item.reason}`).join('\n');
        if (report.skippedCount > report.skipped.length) list.textContent += '\n' + tf('fif.omitted', report.skippedCount - report.skipped.length);
        details.append(summary, list);
        result.append(details);
      }
      if (files.length === 0) {
        result.append(document.createTextNode(t('fif.noResult')));
        return;
      }
      for (const f of files) {
        const group = document.createElement('div');
        group.className = 'fif-file';
        const fh = document.createElement('div');
        fh.textContent = tf('fif.fileHits', f.path, f.hits.length);
        fh.className = 'fif-filehead';
        // 组内步进 ‹ n/N ›——逐个跳转该文件的命中行（双击行仍直达）
        const nav = document.createElement('span');
        nav.className = 'fif-nav';
        const pos = document.createElement('span');
        pos.className = 'fif-navpos';
        let cur = -1;
        const showPos = (): void => {
          pos.textContent = cur >= 0 ? `${cur + 1}/${f.hits.length}` : `–/${f.hits.length}`;
        };
        const step = (d: 1 | -1): void => {
          if (f.hits.length === 0) return;
          cur = (cur < 0 ? (d === 1 ? 0 : f.hits.length - 1) : (cur + d + f.hits.length) % f.hits.length);
          showPos();
          onOpen(f.path, f.hits[cur].line);
        };
        const mkNav = (label: string, d: 1 | -1): HTMLButtonElement => {
          const b = document.createElement('button');
          b.type = 'button';
          b.className = 'fb-step';
          b.title = label;
          b.textContent = d === 1 ? '▾' : '▴';
          b.addEventListener('click', () => step(d));
          return b;
        };
        nav.append(mkNav(t('fif.prev'), -1), pos, mkNav(t('fif.next'), 1));
        showPos();
        fh.appendChild(nav);
        group.appendChild(fh);
        for (const h of f.hits) {
          const item = document.createElement('div');
          item.className = 'fif-hit';
          const ln = document.createElement('span');
          ln.textContent = `${h.line}`;
          const tx = document.createElement('span');
          tx.textContent = h.text.trim().slice(0, 120);
          item.append(ln, tx);
          item.addEventListener('click', () => {
            (item.closest('.ov-mask') as OverlayMask | null)?.close();
            onOpen(f.path, h.line);
          });
          group.appendChild(item);
        }
        result.appendChild(group);
      }
    } catch (e) {
      if (!disposed) result.textContent = tf('fif.fail', errorText(e));
    } finally {
      unlisten?.();
      clearTimeout(cancelTimer);
      activeJob = null;
      btn.disabled = false;
      cancel.disabled = true;
    }
  };
  btn.addEventListener('click', () => void run());
  needle.addEventListener('keydown', e => {
    if (e.key === 'Enter') void run();
  });
  return body;
}

function mkCb(label: string, tip?: string): HTMLLabelElement {
  const lab = document.createElement('label');
  lab.className = 'tv-bar-cb';
  const cb = document.createElement('input');
  cb.type = 'checkbox';
  if (tip) {
    cb.title = tip;
    cb.setAttribute('aria-label', tip);
  }
  lab.append(cb, document.createTextNode(label));
  return lab;
}

export interface SearchResultsPanelOptions {
  root: string;
  session?: SearchSession;
  getSources?: (scope: SearchScope) => SearchSourceRef[];
  onOpen: (path: string, line: number) => void;
}

/** 可停靠/可收起复用的分页搜索结果面板：保留会话、筛选、折叠分组、续取、复制/导出与不完整标记。 */
export function createSearchResultsPanel(opts: SearchResultsPanelOptions): HTMLElement & {
  dispose(): void;
  hide(): void;
  restore(): void;
  readonly session: SearchSession;
} {
  const session = opts.session ?? new SearchSession();
  const rootEl = Object.assign(document.createElement('div'), {
    session,
    dispose() {},
    hide() {},
    restore() {},
  });
  rootEl.className = 'ov-body fif fif-paged';

  const form = document.createElement('div');
  form.className = 'fif-form';
  const scopeSel = document.createElement('select');
  scopeSel.className = 'fif-scope';
  for (const [value, key] of [
    ['directory', 'fif.scopeDirectory'],
    ['openTabs', 'fif.scopeOpenTabs'],
    ['current', 'fif.scopeCurrent'],
  ] as const) {
    const o = document.createElement('option');
    o.value = value;
    o.textContent = t(key);
    scopeSel.appendChild(o);
  }
  const rootInput = document.createElement('input');
  rootInput.className = 'fif-root';
  rootInput.value = opts.root;
  const includeInput = document.createElement('input');
  includeInput.className = 'fif-glob';
  includeInput.value = '*';
  includeInput.title = t('fif.glob');
  const excludeInput = document.createElement('input');
  excludeInput.className = 'fif-exclude';
  excludeInput.placeholder = t('fif.excludePh');
  const needle = document.createElement('input');
  needle.className = 'fif-needle';
  needle.placeholder = t('fif.needlePh');
  const caseCb = mkCb('Aa', t('fb.caseTip'));
  const wordCb = mkCb('W', t('fb.wordTip'));
  const reCb = mkCb('.*', t('fb.regexTip'));
  const gitCb = mkCb(t('fif.respectGitignore'), t('fif.respectGitignoreTip'));
  (gitCb.querySelector('input') as HTMLInputElement).checked = true;
  const filterInput = document.createElement('input');
  filterInput.className = 'fif-filter';
  filterInput.placeholder = t('fif.filterPh');

  const searchBtn = document.createElement('button');
  searchBtn.textContent = t('fif.search');
  const moreBtn = document.createElement('button');
  moreBtn.textContent = t('fif.loadMore');
  moreBtn.disabled = true;
  const cancelBtn = document.createElement('button');
  cancelBtn.textContent = t('common.cancel');
  cancelBtn.disabled = true;
  const copySelBtn = document.createElement('button');
  copySelBtn.textContent = t('fif.copySelected');
  copySelBtn.disabled = true;
  const exportSelBtn = document.createElement('button');
  exportSelBtn.textContent = t('fif.exportSelected');
  exportSelBtn.disabled = true;
  const exportAllBtn = document.createElement('button');
  exportAllBtn.textContent = t('fif.export');
  exportAllBtn.disabled = true;
  const clearHistBtn = document.createElement('button');
  clearHistBtn.textContent = t('fif.clearHistory');

  form.append(
    scopeSel, rootInput, includeInput, excludeInput, needle,
    caseCb, wordCb, reCb, gitCb, searchBtn, moreBtn, cancelBtn,
    filterInput, copySelBtn, exportSelBtn, exportAllBtn, clearHistBtn,
  );
  const status = document.createElement('div');
  status.className = 'fif-status';
  status.setAttribute('role', 'status');
  const result = document.createElement('div');
  result.className = 'fif-result';
  result.textContent = t('fif.hint');
  rootEl.append(form, status, result);

  const selected = new Set<string>();
  const hitKey = (h: SearchHitItem): string => `${h.origin}:${h.path}:${h.line}:${h.col}:${h.fromByte}`;
  let disposed = false;
  let busy = false;

  const renderStatus = (): void => {
    const snap = session.current;
    if (!snap) { status.textContent = ''; return; }
    status.textContent = tf('fif.pagedSummary', snap.filesScanned, snap.filesMatched, snap.linesMatched, snap.hitsMatched, snap.skippedCount)
      + (snap.cancelled ? ` · ${t('fif.cancelled')}` : '')
      + (snap.expired ? ` · ${t('fif.expired')}` : '')
      + ((!snap.complete || snap.limits.length) ? ` · ${t('fif.incomplete')}` : '')
      + (snap.limits.length ? `: ${snap.limits.join(', ')}` : '');
  };

  const renderHits = (): void => {
    const snap = session.current;
    renderStatus();
    if (!snap) {
      result.textContent = t('fif.hint');
      moreBtn.disabled = true;
      copySelBtn.disabled = true;
      exportSelBtn.disabled = true;
      exportAllBtn.disabled = true;
      return;
    }
    moreBtn.disabled = busy || !snap.cursor || snap.cancelled || snap.expired;
    exportAllBtn.disabled = snap.hits.length === 0 && snap.skippedCount === 0;
    const kw = filterInput.value.trim().toLowerCase();
    const visible = kw
      ? snap.hits.filter(h => h.path.toLowerCase().includes(kw) || h.context.toLowerCase().includes(kw))
      : snap.hits;
    result.innerHTML = '';
    if (snap.skippedCount > 0) {
      const details = document.createElement('details');
      details.className = 'fif-skipped';
      const sum = document.createElement('summary');
      sum.textContent = tf('fif.skippedCount', snap.skippedCount);
      const pre = document.createElement('pre');
      pre.textContent = snap.skipped.map(s => `${s.path}: ${s.reason}`).join('\n');
      if (snap.skippedCount > snap.skipped.length) pre.textContent += '\n' + tf('fif.omitted', snap.skippedCount - snap.skipped.length);
      details.append(sum, pre);
      result.append(details);
    }
    if (visible.length === 0) {
      result.append(document.createTextNode(t('fif.noResult')));
      copySelBtn.disabled = true;
      exportSelBtn.disabled = true;
      return;
    }
    const grouped = new Map<string, SearchHitItem[]>();
    for (const h of visible) {
      const list = grouped.get(h.path) ?? [];
      list.push(h);
      grouped.set(h.path, list);
    }
    for (const [filePath, hits] of grouped) {
      const details = document.createElement('details');
      details.className = 'fif-file';
      details.open = true;
      const summary = document.createElement('summary');
      summary.className = 'fif-filehead';
      const originLabel = hits[0].origin === 'memory' ? t('fif.originMemory') : t('fif.originDisk');
      summary.textContent = `${tf('fif.fileHits', filePath, hits.length)} [${originLabel}]`;
      details.append(summary);
      for (const h of hits) {
        const row = document.createElement('div');
        row.className = 'fif-hit';
        const cb = document.createElement('input');
        cb.type = 'checkbox';
        const key = hitKey(h);
        cb.checked = selected.has(key);
        cb.addEventListener('click', e => e.stopPropagation());
        cb.addEventListener('change', () => {
          if (cb.checked) selected.add(key); else selected.delete(key);
          const has = selected.size > 0;
          copySelBtn.disabled = !has;
          exportSelBtn.disabled = !has;
        });
        const loc = document.createElement('span');
        loc.textContent = `${h.line}:${h.col}`;
        const ctxEl = document.createElement('span');
        ctxEl.textContent = h.context;
        row.append(cb, loc, ctxEl);
        row.addEventListener('click', () => opts.onOpen(h.path, h.line));
        details.append(row);
      }
      result.append(details);
    }
    const hasSel = selected.size > 0;
    copySelBtn.disabled = !hasSel;
    exportSelBtn.disabled = !hasSel;
    result.scrollTop = snap.scrollTop;
  };

  const getSelectedHits = (): SearchHitItem[] => {
    const snap = session.current;
    if (!snap) return [];
    return snap.hits.filter(h => selected.has(hitKey(h)));
  };

  const runOpen = async (): Promise<void> => {
    if (disposed || !needle.value) return;
    selected.clear();
    const scope = scopeSel.value as SearchScope;
    const req = session.begin({
      queryId: crypto.randomUUID(),
      scope,
      pattern: needle.value,
      include: includeInput.value || '*',
      exclude: excludeInput.value,
      respectGitignore: (gitCb.querySelector('input') as HTMLInputElement).checked,
      flags: {
        caseSensitive: (caseCb.querySelector('input') as HTMLInputElement).checked,
        wholeWord: (wordCb.querySelector('input') as HTMLInputElement).checked,
        regex: (reCb.querySelector('input') as HTMLInputElement).checked,
      },
    });
    busy = true;
    cancelBtn.disabled = false;
    moreBtn.disabled = true;
    status.textContent = t('fif.searching');
    try {
      const page = await searchOpen({
        queryId: req.queryId,
        generation: req.generation,
        scope,
        root: scope === 'directory' ? rootInput.value.trim() : undefined,
        sources: scope === 'directory' ? undefined : opts.getSources?.(scope) ?? [],
        pattern: req.pattern,
        flags: req.flags,
        include: req.include,
        exclude: req.exclude,
        respectGitignore: req.respectGitignore,
      });
      if (disposed || !session.applyPage(page, false)) return;
      renderHits();
    } catch (e) {
      if (!disposed) status.textContent = tf('fif.fail', errorText(e));
    } finally {
      if (!disposed) {
        busy = false;
        cancelBtn.disabled = true;
        const snap = session.current;
        moreBtn.disabled = !snap?.cursor || snap.cancelled || snap.expired;
      }
    }
  };

  const runNext = async (): Promise<void> => {
    const snap = session.current;
    if (disposed || busy || !snap?.cursor || snap.cancelled || snap.expired) return;
    busy = true;
    cancelBtn.disabled = false;
    moreBtn.disabled = true;
    try {
      const page = await searchNext(snap.queryId, snap.generation, snap.cursor);
      if (disposed || !session.applyPage(page, true)) return;
      renderHits();
    } catch (e) {
      if (!disposed) status.textContent = tf('fif.fail', errorText(e));
    } finally {
      if (!disposed) {
        busy = false;
        cancelBtn.disabled = true;
        const cur = session.current;
        moreBtn.disabled = !cur?.cursor || cur.cancelled || cur.expired;
      }
    }
  };

  const exportText = async (onlySelected: boolean): Promise<void> => {
    const text = session.formatExport(onlySelected ? getSelectedHits() : undefined);
    try {
      const { save: saveDialog } = await import('@tauri-apps/plugin-dialog');
      const path = await saveDialog({ defaultPath: 'search-results.txt', filters: [{ name: 'Text', extensions: ['txt'] }] });
      if (!path) return;
      const expected = await confirmWriteTarget(path, 'UTF-8');
      if (!expected || disposed) return;
      const receipt = writeReceipt(await textSave(path, text, 'UTF-8', 0, expected), true, path);
      if (receipt.message) dlgAlert(receipt.message);
    } catch (e) {
      const review = writeErrorReceipt(e);
      if (review?.message) dlgAlert(review.message);
      else if (!disposed) status.textContent = tf('fif.fail', errorText(e));
    }
  };

  searchBtn.addEventListener('click', () => void runOpen());
  needle.addEventListener('keydown', e => { if (e.key === 'Enter') void runOpen(); });
  moreBtn.addEventListener('click', () => void runNext());
  filterInput.addEventListener('input', renderHits);
  cancelBtn.addEventListener('click', () => {
    const snap = session.current;
    if (!snap) return;
    session.markCancelled();
    renderHits();
    void searchCancel(snap.queryId, snap.generation).catch(() => undefined);
  });
  copySelBtn.addEventListener('click', () => void writeClipboardText(session.formatExport(getSelectedHits())));
  exportSelBtn.addEventListener('click', () => void exportText(true));
  exportAllBtn.addEventListener('click', () => void exportText(false));
  clearHistBtn.addEventListener('click', () => session.clearHistory());
  result.addEventListener('scroll', () => session.saveScroll(result.scrollTop));

  rootEl.hide = () => {
    session.saveScroll(result.scrollTop);
    rootEl.hidden = true;
  };
  rootEl.restore = () => {
    rootEl.hidden = false;
    renderHits();
  };
  rootEl.dispose = () => {
    session.saveScroll(result.scrollTop);
    disposed = true;
    const snap = session.current;
    if (snap && busy) void searchCancel(snap.queryId, snap.generation).catch(() => undefined);
  };
  return rootEl;
}

export interface RecentChangesPanelOptions {
  /** 每次回退前由调用方确认（如备份关闭/零份时确认单次保护），返回 false 取消。 */
  confirmRevert?: (operationId: string, targetPath: string) => Promise<boolean>;
  /** 成功回退后通知壳层复查对应打开标签。 */
  onReverted?: (targetPath: string, newOperationId: string) => void;
}

/** 最近批量操作与单项回退面板：重启后无需操作编号即可枚举并查看逐目标结果。 */
export function createRecentChangesPanel(opts: RecentChangesPanelOptions = {}): HTMLElement & { refresh(): Promise<void> } {
  const root = Object.assign(document.createElement('div'), {
    refresh: async (): Promise<void> => { /* overridden below */ },
  });
  root.className = 'ov-body recent-changes-panel';
  const toolbar = document.createElement('div');
  toolbar.className = 'rc-toolbar';
  const refreshBtn = document.createElement('button');
  refreshBtn.type = 'button';
  refreshBtn.textContent = t('tree.refresh');
  toolbar.appendChild(refreshBtn);
  const status = document.createElement('div');
  status.className = 'rc-status';
  status.setAttribute('role', 'status');
  const list = document.createElement('div');
  list.className = 'rc-list';
  root.append(toolbar, status, list);

  const renderTargets = async (operationId: string, container: HTMLElement): Promise<void> => {
    container.replaceChildren();
    try {
      const report = await changeReport(operationId);
      for (const item of report.targets) {
        const row = document.createElement('div');
        row.className = 'rc-target';
        const info = document.createElement('span');
        const actual = item.actualCount ?? '-';
        info.textContent = `${item.target} · ${item.phase} (${actual}/${item.selectedCount})${item.error ? ` · ${item.error}` : ''}`;
        row.appendChild(info);
        if (item.phase === 'committed' && item.copyIds.length > 0) {
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.textContent = t('act.undo');
          btn.addEventListener('click', async () => {
            if (opts.confirmRevert && !(await opts.confirmRevert(operationId, item.target))) return;
            try {
              const newOpId = await changeRevert(operationId, item.targetId, true);
              status.textContent = `${item.target} -> ${newOpId}`;
              opts.onReverted?.(item.target, newOpId);
              await refresh();
            } catch (err) {
              status.textContent = errorText(err);
            }
          });
          row.appendChild(btn);
        }
        container.appendChild(row);
      }
    } catch (err) {
      status.textContent = errorText(err);
    }
  };

  const refresh = async (): Promise<void> => {
    list.replaceChildren();
    status.textContent = '';
    try {
      const ops = await changeList();
      if (ops.length === 0) {
        status.textContent = t('sb.noRecent');
        return;
      }
      for (const op of ops) {
        const card = document.createElement('section');
        card.className = 'rc-op';
        const head = document.createElement('button');
        head.type = 'button';
        head.className = 'rc-op-head';
        const stamp = new Date(op.createdAt).toLocaleString();
        head.textContent = `${stamp} · ${op.targetCount}${op.needsReview ? ' (!)' : ''}`;
        const body = document.createElement('div');
        body.className = 'rc-op-body';
        body.hidden = true;
        head.addEventListener('click', () => {
          body.hidden = !body.hidden;
          if (!body.hidden) void renderTargets(op.operationId, body);
        });
        card.append(head, body);
        list.appendChild(card);
      }
    } catch (err) {
      status.textContent = errorText(err);
    }
  };

  refreshBtn.addEventListener('click', () => void refresh());
  root.refresh = refresh;
  return root;
}
