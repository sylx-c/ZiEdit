// palette-theme —— 命令面板（Ctrl+Shift+P）与主题注册表、主题选择对话框
// 依赖方向：icons / action-model / dialogs ← palette-theme；不 import chrome 门面。

import { t } from '../common/i18n';
import { L, type ActionDef, type ActionRegistry } from './action-model';
import { closeTopOverlay, overlayDialog } from './dialogs';
import { icon } from './icons';

// ── 命令面板（Ctrl+Shift+P） ──
export interface PaletteFileItem {
  path: string;
  label: string;
  sub?: string;
  isDir?: boolean;
}
export interface PaletteFileSource {
  items: () => PaletteFileItem[];
  open: (path: string, isDir?: boolean) => void;
}

type PaletteRow = { kind: 'cmd'; def: ActionDef } | { kind: 'file'; item: PaletteFileItem } | { kind: 'head'; text: string };

export function openPalette(reg: ActionRegistry, files?: PaletteFileSource): void {
  document.querySelector('.cmd-overlay')?.remove();
  const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const overlayEl = document.createElement('div');
  overlayEl.className = 'cmd-overlay';
  const palette = document.createElement('div');
  palette.className = 'cmd-palette';
  palette.setAttribute('role', 'dialog');
  palette.setAttribute('aria-modal', 'true');
  palette.setAttribute('aria-label', t('cmd.placeholder'));
  const input = document.createElement('input');
  input.className = 'cmd-input';
  input.type = 'text';
  input.placeholder = t('cmd.placeholder');
  input.setAttribute('role', 'combobox');
  input.setAttribute('aria-label', t('cmd.placeholder'));
  input.setAttribute('aria-controls', 'zi-command-list');
  input.setAttribute('aria-expanded', 'true');
  input.setAttribute('aria-autocomplete', 'list');
  input.autocomplete = 'off';
  const list = document.createElement('div');
  list.className = 'cmd-list';
  list.id = 'zi-command-list';
  list.setAttribute('role', 'listbox');
  list.setAttribute('aria-label', t('cmd.placeholder'));
  palette.append(input, list);
  overlayEl.appendChild(palette);
  document.body.appendChild(overlayEl);

  let selIdx = 0;
  let rows: PaletteRow[] = [];
  // 可选中行（跳过分组标题）的索引序列
  const selectableIdx = (): number[] => rows.map((r, i) => (r.kind === 'head' ? -1 : i)).filter(i => i >= 0);

  const runRow = (r: PaletteRow): void => {
    close();
    if (r.kind === 'cmd') reg.run(r.def.id);
    else if (r.kind === 'file') files?.open(r.item.path, r.item.isDir);
  };

  const renderList = () => {
    list.innerHTML = '';
    rows.forEach((r, i) => {
      if (r.kind === 'head') {
        const h = document.createElement('div');
        h.className = 'cmd-head';
        h.textContent = r.text;
        h.setAttribute('role', 'presentation');
        list.appendChild(h);
        return;
      }
      const it = document.createElement('div');
      it.className = 'cmd-item' + (r.kind === 'file' ? ' file' : '') + (i === selIdx ? ' selected' : '');
      it.id = `zi-command-option-${i}`;
      it.setAttribute('role', 'option');
      it.setAttribute('aria-selected', String(i === selIdx));
      const ic = document.createElement('span');
      if (r.kind === 'cmd') {
        const d = r.def;
        ic.className = `cmd-icon g-${d.group === 'help' || d.group === 'tools' ? 'edit' : d.group}`;
        ic.innerHTML = d.icon ? icon(d.icon, 's14') : '';
        const label = document.createElement('span');
        label.textContent = L(d.label);
        it.append(ic, label);
        if (d.shortcut) {
          const sc = document.createElement('span');
          sc.className = 'cmd-shortcut';
          sc.textContent = d.shortcut;
          it.appendChild(sc);
        }
      } else {
        ic.className = 'cmd-icon g-file';
        ic.innerHTML = icon(r.item.isDir ? 'folder' : 'newFile', 's14');
        const wrap = document.createElement('span');
        wrap.className = 'cmd-file';
        const nm = document.createElement('span');
        nm.className = 'cmd-file-name';
        nm.textContent = r.item.label;
        wrap.appendChild(nm);
        if (r.item.sub) {
          const sb = document.createElement('span');
          sb.className = 'cmd-file-sub';
          sb.textContent = r.item.sub;
          wrap.appendChild(sb);
        }
        it.append(ic, wrap);
      }
      it.addEventListener('click', () => runRow(r));
      it.addEventListener('mouseenter', () => {
        selIdx = i;
        list.querySelectorAll('.cmd-item').forEach(el => {
          el.classList.remove('selected');
          el.setAttribute('aria-selected', 'false');
        });
        it.classList.add('selected');
        it.setAttribute('aria-selected', 'true');
        input.setAttribute('aria-activedescendant', it.id);
      });
      list.appendChild(it);
    });
    const selected = rows[selIdx]?.kind === 'head' ? null : document.getElementById(`zi-command-option-${selIdx}`);
    if (selected) input.setAttribute('aria-activedescendant', selected.id);
    else input.removeAttribute('aria-activedescendant');
  };
  const close = () => {
    overlayEl.remove();
    if (previousFocus?.isConnected) previousFocus.focus({ preventScroll: true });
  };
  const applyFilter = () => {
    const q = input.value.trim().toLowerCase();
    const cmds = reg
      .all()
      .filter(d => !d.popup && reg.isEnabled(d.id))
      // 过滤口径与显示口径同源——行上显示的是 L(d.label) 译文，过滤也得按译文匹配；
      // 此前只按裸 key 匹配，中文用户输「主题」找不到「主题…」（key 是 'act.theme'）。
      // 裸 key 仍作第二匹配路（输 'md'/'act' 等内部子串也能命中，供熟练用户）。
      .filter(d => {
        if (!q) return true;
        return L(d.label).toLowerCase().includes(q) || d.label.toLowerCase().includes(q);
      })
      .map(def => ({ kind: 'cmd', def }) as PaletteRow);
    rows = [...cmds];
    if (files && q) {
      const seen = new Set<string>();
      const matched = files
        .items()
        .filter(f => {
          if (seen.has(f.path)) return false;
          seen.add(f.path);
          return f.label.toLowerCase().includes(q) || f.path.toLowerCase().includes(q);
        })
        .slice(0, 30)
        .map(item => ({ kind: 'file', item }) as PaletteRow);
      if (matched.length) rows.push({ kind: 'head', text: t('sidebar.files') }, ...matched);
    }
    const sel = selectableIdx();
    selIdx = sel.length ? sel[0] : 0;
    renderList();
  };
  const moveSel = (dir: 1 | -1): void => {
    const sel = selectableIdx();
    if (!sel.length) return;
    const cur = sel.indexOf(selIdx);
    const next = cur < 0 ? (dir === 1 ? 0 : sel.length - 1) : Math.min(Math.max(cur + dir, 0), sel.length - 1);
    selIdx = sel[next];
    renderList();
    const node = list.children[selIdx] as HTMLElement | undefined;
    node?.scrollIntoView({ block: 'nearest' });
  };
  input.addEventListener('input', applyFilter);
  input.addEventListener('keydown', e => {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      moveSel(1);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      moveSel(-1);
    } else if (e.key === 'Enter') {
      // 动作可能同步聚焦编辑器；确认键不得继续触发默认输入并插入换行。
      e.preventDefault();
      e.stopPropagation();
      const r = rows[selIdx];
      if (r && r.kind !== 'head') runRow(r);
      else close();
    } else if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      close();
    } else if (e.key === 'Tab') {
      e.preventDefault();
      input.focus();
    }
  });
  overlayEl.addEventListener('mousedown', e => {
    if (e.target === overlayEl) close();
  });
  applyFilter();
  setTimeout(() => input.focus(), 30);
}

// ── 主题（六套：三种浅色、三种深色） ──
// 新增深色皮肤时同步后端 `startup_background`（主窗隐藏期间的 WebView 底色按皮肤键判明暗）。
export const THEMES = [
  { key: 'paper', name: 'theme.paper', tone: 'light' },
  { key: 'warm', name: 'theme.warm', tone: 'light' },
  { key: 'classic', name: 'theme.classic', tone: 'light' },
  { key: 'graphite', name: 'theme.graphite', tone: 'dark' },
  { key: 'black', name: 'theme.black', tone: 'dark' },
  { key: 'pine', name: 'theme.pine', tone: 'dark' },
] as const;
export type ThemeKey = (typeof THEMES)[number]['key'];

/** 已下线的皮肤键 → 承接它的现行皮肤。 */
const RETIRED_THEMES: Readonly<Record<string, ThemeKey>> = { cool: 'warm', primer: 'paper' };

/** 把设置里的皮肤键归一到现行注册表：已下线的键对应到承接它的皮肤，未知值回退简洁白。 */
export function normalizeTheme(key: string | undefined): ThemeKey {
  const mapped = (key != null && RETIRED_THEMES[key]) || key;
  return THEMES.find(x => x.key === mapped)?.key ?? THEMES[0].key;
}

export function applyTheme(key: string): void {
  const th = THEMES.find(x => x.key === normalizeTheme(key))!;
  const root = document.documentElement;
  root.classList.remove(...THEMES.map(x => `th-${x.key}`));
  root.classList.add(`th-${th.key}`);
  root.setAttribute('data-tone', th.tone);
}

export function openThemeDialog(current: string, onPick: (key: ThemeKey) => void): void {
  closeTopOverlay();
  const body = document.createElement('div');
  const grid = document.createElement('div');
  grid.className = 'theme-grid';
  grid.setAttribute('role', 'radiogroup');
  grid.setAttribute('aria-label', t('theme.title'));
  const cards: HTMLElement[] = [];
  for (const th of THEMES) {
    const card = document.createElement('div');
    card.className = `theme-card th-${th.key}` + (th.key === current ? ' selected' : '');
    card.dataset.themeKey = th.key;
    card.setAttribute('role', 'radio');
    card.setAttribute('aria-checked', String(th.key === current));
    card.setAttribute('aria-label', `${t(th.name)} · ${t(th.tone === 'light' ? 'theme.light' : 'theme.dark')}`);
    card.tabIndex = th.key === current ? 0 : -1;
    card.innerHTML =
      `<div class="tp-win" aria-hidden="true"><div class="tp-title"></div><div class="tp-menu"></div>` +
      `<div class="tp-body"><div class="tp-side"></div><div class="tp-canvas">` +
      `<span class="tp-line" style="width:70%"></span><div class="tp-band"><span class="tp-line"></span></div>` +
      `<span class="tp-line" style="width:52%"></span><span class="tp-line" style="width:78%"></span>` +
      `</div></div><div class="tp-status"></div></div>` +
      `<div class="tp-meta"><span class="tp-name">${t(th.name)}</span><span class="tp-tone">${t(th.tone === 'light' ? 'theme.light' : 'theme.dark')}</span></div>` +
      `<span class="tp-check"><svg class="ic s9" viewBox="0 0 16 16" aria-hidden="true"><path d="M3.4 8.2l3 3 6.2-6.4"/></svg></span>`;
    card.addEventListener('click', () => selectCard(card));
    grid.appendChild(card);
    cards.push(card);
  }
  const selectCard = (card: HTMLElement, focus = false): void => {
    for (const c of cards) {
      const selected = c === card;
      c.classList.toggle('selected', selected);
      c.setAttribute('aria-checked', String(selected));
      c.tabIndex = selected ? 0 : -1;
    }
    onPick(card.dataset.themeKey as ThemeKey);
    if (focus) card.focus();
  };
  grid.addEventListener('keydown', e => {
    const currentCard = (document.activeElement as HTMLElement | null)?.closest('.theme-card') as HTMLElement | null;
    if (!currentCard || !grid.contains(currentCard)) return;
    const index = cards.indexOf(currentCard);
    if (e.key === ' ' || e.key === 'Enter') {
      e.preventDefault();
      e.stopPropagation();
      selectCard(currentCard);
      return;
    }
    let next = index;
    if (e.key === 'ArrowRight' || e.key === 'ArrowDown') next = (index + 1) % cards.length;
    else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') next = (index - 1 + cards.length) % cards.length;
    else if (e.key === 'Home') next = 0;
    else if (e.key === 'End') next = cards.length - 1;
    else return;
    e.preventDefault();
    e.stopPropagation();
    selectCard(cards[next], true);
  });
  body.appendChild(grid);
  const mask = overlayDialog(t('theme.title'), body, () => void 0);
  mask.querySelector('.ov-box')!.classList.add('theme-dialog');
  document.body.appendChild(mask);
}
