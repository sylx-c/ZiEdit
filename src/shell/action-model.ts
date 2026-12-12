// action-model —— 动作模型：文案本地化、ActionDef 与 ActionRegistry（菜单/工具栏/命令面板/快捷键同源）
// 依赖方向：icons ← action-model ← 其余 chrome 子模块；不 import 任何 UI 部件模块。

import { hasKey, t } from '../common/i18n';
import { isCompositionKey } from '../common/composition-key';
import type { ICONS } from './icons';

//
// 判据取自字典本身（键在 zh-CN/en-US 字典里就是 key），不再用「前缀白名单」：
// 白名单天然随命名空间漂移——旧白名单 (act|menu|tb|ed|sidebar|st|cmd|common)
// 漏了 md.*，八个 Markdown 格式钮的悬停提示一路显示裸 key（title="md.bold"），
// 而它们可见文字走 short（tb.mdCode 等，恰在白名单内）因而是译好的，缺陷只在 title 上现形。
// 字典裁决没有这个缺口：新增命名空间无需再改本函数，且「缺 key」在 t() 里同样原样返回。
function isI18nKey(label: string): boolean {
  // 只认自有键：hasKey 用 hasOwnProperty 排除 Object.prototype 成员（constructor / toString / __proto__…），
  // 最近文件的文件名恰好是这些词时，命令面板会把函数当文案去 toLowerCase 而崩掉
  return hasKey(label);
}

export function L(label: string | undefined): string {
  if (!label) return '';
  return isI18nKey(label) ? t(label) : label;
}

// ── 动作注册表（菜单 / 工具栏 / 命令面板 / 快捷键同源） ──
export interface ActionAvailability { enabled: boolean; reasonKey?: string }

/** 同一类动作在菜单里并成一行：左侧组名（弱化），右侧紧凑控件；顺序以 actions 为准。 */
export interface MenuInlineGroup {
  /** 组标签（i18n key） */
  label: string;
  /** 组内动作 id，按控件从左到右排列 */
  actions: string[];
  /** 个别动作的紧凑文本（i18n key，或按当前状态求值的函数，如显示当前字号）；缺省用 ActionDef.short，再退 label */
  shorts?: Record<string, string | (() => string)>;
  /** 控件级置灰（动作本身仍可经快捷键执行），如出厂字号下的重置 */
  disabled?: Record<string, () => boolean>;
}

export interface ActionDef {
  id: string;
  label: string;
  /** 工具栏分段按钮等窄位显示的短标签（缺省用 label） */
  short?: string;
  shortcut?: string;
  group: 'file' | 'edit' | 'find' | 'view' | 'tools' | 'help';
  iconCls?: string; // 命令面板分组色（g-file/g-edit/g-find/g-view）
  icon?: keyof typeof ICONS;
  /** 工具栏悬停着色组（.t-blue/.t-violet/.t-teal/.t-amber/.t-green/.t-slate）：图标静止时单色，悬停才取分组色 */
  tint?: 'blue' | 'violet' | 'teal' | 'amber' | 'green' | 'slate';
  enabled?: () => boolean;
  availability?: () => ActionAvailability;
  checked?: () => boolean; // 工具栏 toggle 态 / 菜单对号
  /** 工具栏按钮点击弹菜单（如「标题 ▾」「分隔符 ▾」）而非直接执行；入参为锚定按钮 */
  popup?: (anchor: HTMLElement) => void;
  run: () => void;
}

export class ActionRegistry {
  private defs = new Map<string, ActionDef>();
  private inlineGroups: MenuInlineGroup[] = [];
  private inlineGroupIndex: Map<string, MenuInlineGroup> | null = null;
  add(def: ActionDef): void {
    this.defs.set(def.id, def);
    this.chordIndex = null;
  }
  /** 批量移除动作定义（如每次重建的「最近打开」动态条目）。 */
  removeWhere(predicate: (def: ActionDef) => boolean): void {
    for (const [id, def] of this.defs) if (predicate(def)) this.defs.delete(id);
    this.chordIndex = null;
  }
  /** 声明菜单内联分组：同组动作在任意菜单里只占一行。 */
  defineInlineGroup(group: MenuInlineGroup): void {
    this.inlineGroups.push(group);
    this.inlineGroupIndex = null;
  }
  inlineGroupOf(actionId: string): MenuInlineGroup | undefined {
    if (!this.inlineGroupIndex) {
      this.inlineGroupIndex = new Map();
      for (const group of this.inlineGroups) for (const id of group.actions) this.inlineGroupIndex.set(id, group);
    }
    return this.inlineGroupIndex.get(actionId);
  }
  get(id: string): ActionDef | undefined {
    return this.defs.get(id);
  }
  all(): ActionDef[] {
    return [...this.defs.values()];
  }
  availability(id: string): ActionAvailability {
    const def = this.defs.get(id);
    if (!def) return { enabled: false, reasonKey: 'action.unsupported' };
    const state = def.availability?.();
    if (state?.enabled === false) return state;
    return def.enabled?.() === false ? { enabled: false, reasonKey: 'action.unavailable' } : state ?? { enabled: true };
  }
  isEnabled(id: string): boolean { return this.availability(id).enabled; }
  title(id: string): string {
    const def = this.get(id), state = this.availability(id);
    return `${L(def?.label)}${!state.enabled && state.reasonKey ? ' · ' + L(state.reasonKey) : ''}`;
  }
  run(id: string): boolean {
    const d = this.defs.get(id);
    if (!d || !this.isEnabled(id)) return false;
    d.run();
    return true;
  }

  // ── 快捷键统一派发（单一来源=ActionDef.shortcut，keydown 只做焦点守卫） ──
  private chordIndex: Map<string, ActionDef> | null = null;

  /** 事件 → 和弦串（'Ctrl+Shift+P' / 'Alt+Z' / 'F5'；无修饰字母键返回 null——不打字干扰） */
  static chordOf(e: KeyboardEvent): string | null {
    const key = e.key;
    if (key === 'Control' || key === 'Shift' || key === 'Alt' || key === 'Meta') return null;
    const mods: string[] = [];
    if (e.ctrlKey || e.metaKey) mods.push('Ctrl');
    if (e.altKey) mods.push('Alt');
    if (e.shiftKey) mods.push('Shift');
    // 按住 Alt（macOS 的 Option）时浏览器上报的是合成后的字符（Option+Z → Ω），非拉丁键盘布局同理：
    // 字母 / 数字键改用物理键位还原成基本键，Alt+Z / Alt+C 这类快捷键才能在所有平台和布局上匹配
    const base = e.altKey && /^(?:Key[A-Z]|Digit\d)$/.test(e.code) ? e.code.slice(-1) : key;
    const k = base.length === 1 ? base.toUpperCase() : base;
    if (!mods.length) {
      // 无修饰：仅功能键族允许派发（F1-F24），字母/数字/符号不拦截
      return /^F\d{1,2}$/.test(k) ? k : null;
    }
    return [...mods, k].join('+');
  }

  /** 按和弦查表派发；命中且启用返回 true（调用方负责 preventDefault）。
   *  已消费事件短路——编辑器（CM6 / 旧渲染器的 keymap）命中绑定即 preventDefault，
   *  此处若再派发同一和弦就是二次执行（实测 Ctrl+Z 撤销两步、Alt+C 列模式开了又关）。
   *  「第一个处理器赢」是本方法的契约，不是每个调用点各自的义务。 */
  dispatch(e: KeyboardEvent): boolean {
    if (e.defaultPrevented || isCompositionKey(e)) return false;
    const chord = ActionRegistry.chordOf(e);
    if (!chord) return false;
    if (!this.chordIndex) {
      this.chordIndex = new Map();
      for (const d of this.defs.values()) {
        if (d.shortcut && !this.chordIndex.has(d.shortcut)) this.chordIndex.set(d.shortcut, d);
      }
    }
    const def = this.chordIndex.get(chord);
    return !!def && this.run(def.id);
  }
}
