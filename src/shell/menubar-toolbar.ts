// menubar-toolbar —— 菜单栏（六个菜单与子菜单）与工具栏（恒定左段 + 视图上下文中段）
// 依赖方向：icons ← action-model ← menubar-toolbar；不 import chrome 门面或其它 UI 部件模块。

import { isCompositionKey } from '../common/composition-key';
import { placePopup, placeSubmenu } from '../common/popup';
import { L, type ActionRegistry, type MenuInlineGroup } from './action-model';
import { icon } from './icons';

// ── 菜单栏（六个菜单） ──
export interface MenuEntry {
  label?: string;
  sep?: boolean;
  action?: string;
  /** 子菜单（`Submenu`：如"Markdown ▸"）；每次父菜单展开时求值，checked/enabled 始终新鲜 */
  children?: () => MenuEntry[];
  /** 显示条件：每次父菜单展开时求值，为假时整项不出现（路线 B：多格式专属项按活动格式隐身）。
   *  缺省恒显示。 */
  when?: () => boolean;
}

/** 上下文菜单的叶子：文本 + 回调（null = 置灰不可点：模式菜单超限项置灰提示）。 */
export type CtxMenuLeaf = [string, (() => void) | null];
/** 带子菜单的父项（如编辑右键「列操作 ▸」）：子菜单可以继续嵌套（如「段落 ▸ 提示块 ▸」）。 */
export type CtxMenuParent = [string, () => void, CtxMenuChildren];
export type CtxMenuChildren = Array<CtxMenuLeaf | CtxMenuParent | 'sep'>;
export type CtxMenuItem = CtxMenuLeaf | CtxMenuParent | 'sep';
export interface MenuDef {
  label: string;
  entries: () => MenuEntry[]; // 动态：命名会话等列表每次打开时求值
}

export function buildMenubar(
  root: HTMLElement,
  menus: MenuDef[],
  reg: ActionRegistry,
  fileKind?: () => string | null,
): { refresh: () => void; dispose: () => void; open: (index: number) => void } {
  let openMenu: HTMLElement | null = null;
  let previousFocus: HTMLElement | null = null;
  root.setAttribute('role', 'menubar');
  const closeAll = (restoreFocus = false) => {
    root.querySelectorAll('.menu-item.open').forEach(m => { m.classList.remove('open'); });
    root.querySelectorAll('[aria-expanded]').forEach(m => { m.setAttribute('aria-expanded', 'false'); });
    openMenu = null;
    // 还原焦点时禁止浏览器自动滚到离屏光标：否则点菜单切换视图 / 模式前视口会被拽回光标处，破坏阅读位置锚
    if (restoreFocus && previousFocus?.isConnected) previousFocus.focus({ preventScroll: true });
  };
  const outside = (e: Event) => {
    if (!root.contains(e.target as Node)) closeAll();
  };
  document.addEventListener('click', outside);

  /** 同类动作并成一行：左侧组名（弱化），右侧紧凑控件；组内不显示快捷键列与提示。 */
  const mkInlineGroup = (group: MenuInlineGroup, present: string[], host: HTMLElement): void => {
    const row = document.createElement('div');
    row.className = 'menu-group';
    row.dataset.group = group.label;
    row.setAttribute('role', 'group');
    row.setAttribute('aria-label', L(group.label));
    const lab = document.createElement('span');
    lab.className = 'ma-group-label';
    lab.textContent = L(group.label);
    const controls = document.createElement('div');
    controls.className = 'ma-group-controls';
    const isSegmented = group.label === 'menu.groupFontSize'
      || group.actions.some(id => present.includes(id) && reg.get(id)?.checked !== undefined);
    if (!isSegmented) controls.classList.add('is-actions');
    row.append(lab, controls);
    for (const id of group.actions) {
      if (!present.includes(id)) continue;
      const def = reg.get(id);
      if (!def) continue;
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'menu-action ma-inline';
      b.tabIndex = -1;
      b.dataset.action = id;
      const checked = def.checked?.();
      b.setAttribute('role', checked === undefined ? 'menuitem' : 'menuitemcheckbox');
      if (checked !== undefined) b.setAttribute('aria-checked', String(checked));
      b.setAttribute('aria-label', L(def.label));
      const text = document.createElement('span');
      text.className = 'ma-label';
      const short = group.shorts?.[id];
      text.textContent = typeof short === 'function' ? short() : L(short ?? def.short ?? def.label);
      b.appendChild(text);
      const disabled = !reg.isEnabled(id) || group.disabled?.[id]?.() === true;
      // 与工具栏刷新同口径：置灰时 title 带原因（reg.title 含「标签 · 原因」），否则悬停无任何说明。
      b.title = disabled ? reg.title(id) : L(def.label);
      if (disabled) b.classList.add('disabled');
      b.setAttribute('aria-disabled', String(disabled));
      b.addEventListener('click', e => {
        e.stopPropagation();
        if (disabled) return;
        closeAll(true);
        reg.run(id);
      });
      controls.appendChild(b);
    }
    host.appendChild(row);
  };

  /** 条目列表 → host：声明过内联分组的同组动作合并为一行，其余逐条渲染。 */
  const renderEntries = (list: MenuEntry[], host: HTMLElement): void => {
    const grouped = new Map<MenuInlineGroup, string[]>();
    for (const en of list) {
      if (en.when && !en.when()) continue;
      if (!en.action || !reg.get(en.action)) continue;
      const group = reg.inlineGroupOf(en.action);
      if (!group) continue;
      const ids = grouped.get(group);
      if (ids) ids.push(en.action); else grouped.set(group, [en.action]);
    }
    const rendered = new Set<MenuInlineGroup>();
    for (const en of list) {
      if (en.when && !en.when()) continue;
      const group = en.action ? reg.inlineGroupOf(en.action) : undefined;
      const ids = group ? grouped.get(group) : undefined;
      if (group && ids && ids.length >= 1) {
        if (rendered.has(group)) continue;
        rendered.add(group);
        mkInlineGroup(group, ids, host);
      } else {
        mkEntry(en, host);
      }
    }
    // 末项隐身时不在菜单尾部留一条悬空的分隔线
    const last = host.lastElementChild;
    if (last?.classList.contains('menu-sep')) last.remove();
  };

  /** 单个条目（普通动作或带子菜单的父项）→ 挂到 host */
  const mkEntry = (en: MenuEntry, host: HTMLElement): void => {
    // 条件项（路线 B）：条件不成立时整项不出现（子菜单与其下动作一并隐身）
    if (en.when && !en.when()) return;
    if (en.sep) {
      // 分隔线只分隔可见项：隐身项两侧留下的空档不画线（前面没有可见项、或上一项已是分隔线）
      const last = host.lastElementChild;
      if (!last || last.classList.contains('menu-sep')) return;
      const s = document.createElement('div');
      s.className = 'menu-sep';
      s.setAttribute('role', 'separator');
      s.setAttribute('aria-orientation', 'horizontal');
      host.appendChild(s);
      return;
    }
    if (en.children) {
      const children = en.children.bind(en);
      const parent = document.createElement('div');
      parent.className = 'menu-action has-sub';
      parent.tabIndex = -1;
      parent.setAttribute('role', 'menuitem');
      parent.setAttribute('aria-haspopup', 'menu');
      parent.setAttribute('aria-expanded', 'false');
      const ck = document.createElement('span');
      ck.className = 'ma-check';
      const lab = document.createElement('span');
      lab.className = 'ma-label';
      lab.textContent = L(en.label);
      const arrow = document.createElement('span');
      arrow.className = 'ma-arrow';
      arrow.textContent = '▸';
      parent.append(ck, lab, arrow);
      const sub = document.createElement('div');
      sub.className = 'menu-dropdown sub';
      sub.setAttribute('role', 'menu');
      // 悬停即展开并重建子项（与"每次打开重建"同构，无需额外刷新机制）
      const fillSub = () => {
        for (const other of host.children) if (other !== parent) other.setAttribute('aria-expanded', 'false');
        sub.innerHTML = '';
        renderEntries(children(), sub);
        parent.setAttribute('aria-expanded', 'true');
        placeSubmenu(parent, sub);
      };
      parent.addEventListener('mouseenter', fillSub);
      parent.addEventListener('mouseleave', () => {
        if (!parent.contains(document.activeElement)) parent.setAttribute('aria-expanded', 'false');
      });
      parent.addEventListener('click', e => { e.stopPropagation(); fillSub(); });
      parent.appendChild(sub);
      host.appendChild(parent);
      return;
    }
    const a = document.createElement('div');
    const def = en.action ? reg.get(en.action) : undefined;
    const kind = fileKind?.();
    const viewOnly = en.action === 'view.richDocx' || en.action === 'view.slides' || en.action === 'view.pptxText';
    const applicable = en.action === 'view.richDocx' ? kind === 'docx' : kind === 'pptx';
    if (viewOnly && !applicable) return;
    a.className = 'menu-action';
    a.tabIndex = -1;
    a.setAttribute('role', 'menuitem');
    const ck = document.createElement('span');
    ck.className = 'ma-check';
    const checked = def?.checked?.();
    ck.textContent = checked ? '✓' : '';
    ck.setAttribute('aria-hidden', 'true');
    if (checked !== undefined) {
      a.setAttribute('role', 'menuitemcheckbox');
      a.setAttribute('aria-checked', String(checked));
    }
    const lab = document.createElement('span');
    lab.className = 'ma-label';
    lab.textContent = L(en.label ?? def?.label);
    const sc = document.createElement('span');
    sc.className = 'ma-shortcut';
    sc.textContent = def?.shortcut ?? '';
    a.append(ck, lab, sc);
    const disabled = !en.action || !reg.isEnabled(en.action);
    if (en.action) a.title = reg.title(en.action);
    if (disabled) a.classList.add('disabled');
    a.setAttribute('aria-disabled', String(disabled));
    a.addEventListener('mouseenter', () => {
      for (const other of host.children) if (other !== a) other.setAttribute('aria-expanded', 'false');
    });
    a.addEventListener('click', e => {
      e.stopPropagation();
      if (disabled || !en.action) return; // 置灰项点击不关菜单、不执行
      closeAll(true);
      reg.run(en.action);
    });
    host.appendChild(a);
  };

  const items: HTMLElement[] = [];
  const fills: Array<() => void> = [];
  for (const m of menus) {
    const item = document.createElement('div');
    item.className = 'menu-item';
    item.tabIndex = 0;
    item.setAttribute('role', 'menuitem');
    item.setAttribute('aria-haspopup', 'menu');
    item.setAttribute('aria-expanded', 'false');
    const label = L(m.label);
    item.setAttribute('aria-label', label);
    item.textContent = label;
    const mnemonic = /\(([A-Z])\)$/.exec(label)?.[1]
      ?? ({ 'menu.fileF': 'F', 'menu.editF': 'E', 'menu.searchF': 'S', 'menu.viewF': 'V', 'menu.toolsF': 'T', 'menu.helpF': 'H' } as Record<string, string>)[m.label];
    if (mnemonic) {
      item.setAttribute('aria-keyshortcuts', `Alt+${mnemonic}`);
      item.title = `Alt+${mnemonic}`;
    }
    const dropdown = document.createElement('div');
    dropdown.className = 'menu-dropdown';
    dropdown.tabIndex = -1;
    dropdown.setAttribute('role', 'menu');
    item.appendChild(dropdown);
    const fill = () => {
      dropdown.innerHTML = '';
      renderEntries(m.entries(), dropdown);
    };
    fills.push(fill);
    // 焦点在 mousedown 时就已落到菜单项上：要还原到菜单打开前的焦点，必须在 mousedown 之前记下来，
    // 否则用鼠标点完菜单命令后焦点停在菜单栏，接着敲的字进不了编辑器
    item.addEventListener('mousedown', () => {
      if (!openMenu) previousFocus = document.activeElement as HTMLElement | null;
    });
    item.addEventListener('click', e => {
      e.stopPropagation();
      const was = item.classList.contains('open');
      closeAll();
      if (!was) {
        fill();
        item.classList.add('open');
        item.setAttribute('aria-expanded', 'true');
        openMenu = item;
        placePopup(item, dropdown, 3);
        dropdown.focus({ preventScroll: true });
      }
    });
    item.addEventListener('mouseenter', () => {
      if (openMenu && openMenu !== item) {
        closeAll();
        fill();
        item.classList.add('open');
        item.setAttribute('aria-expanded', 'true');
        openMenu = item;
        placePopup(item, dropdown, 3);
        dropdown.focus({ preventScroll: true });
      }
    });
    root.appendChild(item);
    items.push(item);
  }
  /** 可键盘到达的条目：直接动作行 + 内联组里的控件（置灰项跳过，与原有行为一致）。 */
  const entries = (host: Element): HTMLElement[] => {
    const out: HTMLElement[] = [];
    for (const el of Array.from(host.children)) {
      if (!(el instanceof HTMLElement)) continue;
      if (el.classList.contains('menu-action')) {
        if (!el.classList.contains('disabled')) out.push(el);
      } else if (el.classList.contains('menu-group')) {
        for (const control of Array.from(el.querySelectorAll<HTMLElement>('.menu-action'))) {
          if (!control.classList.contains('disabled')) out.push(control);
        }
      }
    }
    return out;
  };
  const openAt = (index: number, focus = false): void => {
    const item = items[(index + items.length) % items.length];
    if (!item) return;
    if (!openMenu) previousFocus = document.activeElement as HTMLElement | null;
    closeAll();
    fills[items.indexOf(item)]();
    item.classList.add('open');
    item.setAttribute('aria-expanded', 'true');
    openMenu = item;
    const dropdown = item.querySelector<HTMLElement>('.menu-dropdown');
    if (!dropdown) { closeAll(); return; }
    placePopup(item, dropdown, 3);
    if (focus) entries(dropdown)[0]?.focus();
  };
  const onKey = (e: KeyboardEvent): void => {
    if (isCompositionKey(e)) return;
    const target = document.activeElement as HTMLElement | null;
    if (!openMenu) {
      const at = target ? items.indexOf(target) : -1;
      if (at < 0 || !['ArrowDown', 'Enter', ' '].includes(e.key)) return;
      e.preventDefault();
      openAt(at, true);
      return;
    }
    if (!['Escape', 'Tab', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End', 'Enter', ' '].includes(e.key)) return;
    e.preventDefault();
    e.stopPropagation();
    if (e.key === 'Escape' || e.key === 'Tab') { closeAll(true); return; }
    const action = target?.closest<HTMLElement>('.menu-action');
    const host = action?.closest<HTMLElement>('.menu-dropdown') ?? openMenu.querySelector<HTMLElement>('.menu-dropdown');
    if (!host) return;
    const opts = entries(host);
    const at = action ? opts.indexOf(action) : -1;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp' || e.key === 'Home' || e.key === 'End') {
      const index = e.key === 'Home' ? 0 : e.key === 'End' ? opts.length - 1 : at < 0 ? (e.key === 'ArrowUp' ? opts.length - 1 : 0) : (at + (e.key === 'ArrowUp' ? -1 : 1) + opts.length) % opts.length;
      for (const other of opts) if (other !== opts[index]) other.setAttribute('aria-expanded', 'false');
      opts[index]?.focus();
    } else if (e.key === 'ArrowRight' && action?.classList.contains('has-sub') || (e.key === 'Enter' || e.key === ' ') && action?.classList.contains('has-sub')) {
      action.click();
      const sub = action.querySelector('.sub');
      if (sub) entries(sub)[0]?.focus();
    } else if (e.key === 'ArrowLeft' && host.classList.contains('sub')) {
      const parent = host.parentElement;
      if (!parent) return;
      parent.focus();
      parent.setAttribute('aria-expanded', 'false');
    } else if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
      openAt(items.indexOf(openMenu) + (e.key === 'ArrowRight' ? 1 : -1), true);
    } else if (e.key === 'Enter' || e.key === ' ') action?.click();
  };
  const onResize = (): void => closeAll(true);
  const onScroll = (event: Event): void => {
    const host = event.target as HTMLElement;
    host.querySelectorAll('.has-sub[aria-expanded="true"]').forEach(parent => { parent.setAttribute('aria-expanded', 'false'); });
  };
  root.addEventListener('scroll', onScroll, { capture: true, passive: true });
  window.addEventListener('resize', onResize);
  document.addEventListener('keydown', onKey, true);
  return {
    refresh: () => {
      /* 禁用态随每次打开重建，无需额外刷新 */
    },
    /** 程序化打开第 index 个菜单（Alt 助记键用，与点击同路径） */
    open: (index: number) => {
      openAt(index, true);
    },
    /** 卸载（语言切换重建菜单栏时调用，避免 document 级监听累积） */
    dispose: () => {
      closeAll();
      root.removeEventListener('scroll', onScroll, true);
      window.removeEventListener('resize', onResize);
      document.removeEventListener('click', outside);
      document.removeEventListener('keydown', onKey, true);
    },
  };
}

// ── 工具栏（左段恒定 + 中段随视图上下文，右区 = 命令面板 + 主题） ──
export type ToolbarItem = { action: string } | 'sep' | { seg: string[] };
export interface ToolbarSpec {
  /** 左段恒定（文件/撤销重做/剪贴板/查找） */
  left: ToolbarItem[];
  /** 中段：随活动视图切换的上下文组（文本/Markdown IR/CSV/图片各一套） */
  context?: ToolbarItem[];
  right?: Array<{ action: string }>;
}
/** 工具栏构建器：spec 为动态求值（每次 refresh 重算；结构签名变化时重建 DOM，
 *  enabled/checked 始终新鲜）——方案 A 的上下文切换实现基础 */
export function buildToolbar(
  root: HTMLElement,
  spec: () => ToolbarSpec,
  reg: ActionRegistry
): { refresh: () => void } {
  root.setAttribute('role', 'toolbar');
  let refreshers: Array<() => void> = [];
  let shapeKey = '';
  const rebuild = (s: ToolbarSpec): void => {
    root.innerHTML = '';
    refreshers = [];
    const makeButton = (id: string, tinted: boolean): HTMLButtonElement => {
      const def = reg.get(id);
      const b = document.createElement('button');
      b.className = tinted ? `tb tinted${def?.tint ? ` t-${def.tint}` : ''}` : 'tb';
      b.dataset.action = id;
      b.type = 'button';
      b.setAttribute('aria-label', L(def?.label));
      b.title = L(def?.label);
      b.innerHTML = def?.icon ? icon(def.icon) : '';
      if (def?.popup) {
        b.classList.add('has-popup');
        b.setAttribute('aria-haspopup', 'menu');
        const arrow = document.createElement('span'); arrow.className = 'popup-indicator'; arrow.textContent = '▾';
        b.append(arrow);
      }
      b.addEventListener('click', () => {
        if (def?.popup) {
          if (reg.isEnabled(id)) def.popup(b);
        }
        else reg.run(id);
      });
      refreshers.push(() => {
        const checked = def?.checked?.();
        b.classList.toggle('toggle-on', checked ?? false);
        if (checked !== undefined) b.setAttribute('aria-pressed', String(checked));
        // 禁用态不用 disabled 属性（反馈）：Chromium/WebView2 对 disabled 元素不显示
        // 原生 title 悬停提示——「有时有小字有时没有」的根源；改样式类 + aria-disabled，
        // 点击安全由 ActionRegistry.run 的 enabled 守卫与 popup 路径的显式判定保证。
        const off = !reg.isEnabled(id);
        b.title = reg.title(id);
        b.classList.toggle('disabled', off);
        if (off) b.setAttribute('aria-disabled', 'true'); else b.removeAttribute('aria-disabled');
      });
      return b;
    };
    const mountItems = (items: ToolbarItem[], parent: HTMLElement): void => {
      for (const item of items) {
        if (item === 'sep') {
          const s = document.createElement('span');
          s.className = 'tb-sep';
          s.setAttribute('role', 'separator');
          s.setAttribute('aria-orientation', 'vertical');
          parent.appendChild(s);
          continue;
        }
        if ('seg' in item) {
          const seg = document.createElement('div');
          seg.className = 'seg';
          seg.setAttribute('role', 'group');
          for (const id of item.seg) {
            const def = reg.get(id);
            const b = document.createElement('button');
            // seg 图标吃 tint（t-* 组提供悬停色，静止时单色；CSS 只染 .ic 不染文字；active 跟随强调色）
            b.type = 'button';
            b.dataset.action = id;
            b.setAttribute('aria-label', L(def?.label));
            b.className = 'tb' + (def?.tint ? ` seg-t t-${def.tint}` : '');
            b.title = L(def?.label);
            b.innerHTML = def?.icon ? icon(def.icon, 's14') : '';
            b.appendChild(document.createTextNode(L(def?.short ?? def?.label)));
            b.addEventListener('click', () => reg.run(id));
            b.addEventListener('keydown', event => {
              const buttons = [...seg.querySelectorAll<HTMLButtonElement>('button')];
              const current = buttons.indexOf(b);
              if (current < 0) return;
              let next = current;
              if (event.key === 'ArrowRight' || event.key === 'ArrowDown') next = (current + 1) % buttons.length;
              else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') next = (current - 1 + buttons.length) % buttons.length;
              else return;
              event.preventDefault();
              buttons[next]?.focus();
            });
            seg.appendChild(b);
            refreshers.push(() => {
              const checked = def?.checked?.();
              b.classList.toggle('active', checked ?? false);
              if (checked !== undefined) b.setAttribute('aria-pressed', String(checked));
              // 同 makeButton：禁用态不用 disabled 属性（保留 title 悬停提示），点击由 run 守卫
              const off = !reg.isEnabled(id);
              b.title = reg.title(id);
              b.classList.toggle('disabled', off);
              if (off) b.setAttribute('aria-disabled', 'true'); else b.removeAttribute('aria-disabled');
            });
          }
          parent.appendChild(seg);
          continue;
        }
        const b = makeButton(item.action, true);
        const def = reg.get(item.action);
        // 非空可见守卫：短签优先；既无图标也没有短签时回退显示完整标签——工具栏里不出现空白方块。
        const text = def?.short ? L(def.short) : def?.icon ? '' : L(def?.label);
        if (text) b.appendChild(document.createTextNode(text));
        parent.appendChild(b);
      }
    };
    // 左段与中段各自成组（.toolbar-left / .toolbar-context）。组内沿用工具栏自身的间距，
    // 左段在任何视图下都是同一批按钮、同一次序——槽位不随标签类型跳动。
    const left = document.createElement('div');
    left.className = 'toolbar-left';
    mountItems(s.left, left);
    root.appendChild(left);
    if (s.context?.length) {
      const s2 = document.createElement('span');
      s2.className = 'tb-sep';
      s2.setAttribute('role', 'separator');
      s2.setAttribute('aria-orientation', 'vertical');
      root.appendChild(s2);
      const context = document.createElement('div');
      context.className = 'toolbar-context';
      mountItems(s.context, context);
      root.appendChild(context);
    }
    const spacer = document.createElement('span');
    spacer.className = 'tb-spacer';
    root.appendChild(spacer);
    const right = document.createElement('div');
    right.className = 'toolbar-right';
    for (const item of s.right ?? []) right.appendChild(makeButton(item.action, false));
    root.appendChild(right);
  };
  return {
    refresh: () => {
      const s = spec();
      const key = JSON.stringify(s);
      if (key !== shapeKey) {
        shapeKey = key;
        rebuild(s);
      }
      for (const r of refreshers) r();
    },
  };
}
