// chrome —— 窗口 chrome 部件：动作注册表 / 菜单栏 / 工具栏 / 命令面板 / 主题 / 对话框
// 视觉与交互规格见各部件注释。
// 约定：命令与菜单、工具栏、快捷键同源（ActionRegistry 单一事实来源）。

import { dict, t, tf } from '../common/i18n';
import { isCompositionKey } from '../common/composition-key';
import { placePopup, placeSubmenu } from '../common/popup';
import type { HeaderLayoutMode } from '../common/ipc';
import type { ColumnNumberingOptions } from '../text-view/rect';
import type { MarkdownWordStats } from '../common/text-stats';

// 文案本地化：label 若是 i18n key 则翻译，否则原样返回。
// 这样 ActionDef.label 既可传 key 走多语言，也可传纯文本（如动态文件名）。
//
// 判据取自字典本身（键在 zh-CN/en-US 字典里就是 key），不再用「前缀白名单」：
// 白名单天然随命名空间漂移——旧白名单 (act|menu|tb|ed|sidebar|st|cmd|common)
// 漏了 md.*，八个 Markdown 格式钮的悬停提示一路显示裸 key（title="md.bold"），
// 而它们可见文字走 short（tb.mdCode 等，恰在白名单内）因而是译好的，缺陷只在 title 上现形。
// 字典裁决没有这个缺口：新增命名空间无需再改本函数，且「缺 key」在 t() 里同样原样返回。
function isI18nKey(label: string): boolean {
  // 只认自有键：`in` 会把 Object.prototype 成员（constructor / toString / __proto__…）也当成字典键，
  // 最近文件的文件名恰好是这些词时，命令面板会把函数当文案去 toLowerCase 而崩掉
  const zh = dict('zh-CN'), en = dict('en-US');
  return Object.prototype.hasOwnProperty.call(zh, label) || Object.prototype.hasOwnProperty.call(en, label);
}

export function L(label: string | undefined): string {
  if (!label) return '';
  return isI18nKey(label) ? t(label) : label;
}

// ── 图标库（16×16 网格） ──
// 编辑/格式化/换行/文字/文本视图/列模式六枚用直角几何 + miter 连接，
// 不再引入斜线/弧线；实物工具语义保留（编辑=文档+光标、格式化=缩进阶梯、换行=直角折返）。
export const ICONS = {
  // 粗竖 + 阶梯双碗：右缘在腰部收进，避免读成表格网格。
  bold: '<path class="solid" d="M3 2h3v12H3z"/><path d="M6 3h4v1h1v2h-1v1H6M6 8h5v1h1v3h-1v1H6"/>',
  italic: '<path d="M6 2h7M3 14h7M10 2L6 14"/>',
  strike: '<path d="M12 3H5v1H4v2h1v1h6v2h1v3h-1v1H4"/><path class="sec" d="M2 8h12"/>',
  inlineCode: '<path d="M5 4L1 8l4 4M11 4l4 4-4 4M9 2L7 14"/>',
  codeBlock: '<path d="M2 2h12v12H2zM6 6L4 8l2 2M10 6l2 2-2 2"/>',
  link: '<path d="M7 5V2h7v7h-3M9 11v3H2V7h3M5 11l6-6"/>',
  table: '<path d="M2 2h12v12H2zM2 6h12M2 10h12M6 2v12M10 2v12"/>',
  heading: '<path d="M3 2v12M11 2v12M3 8h8M13 10h2v4"/>',
  tableRow: '<path d="M2 2h12v12H2zM2 6h12M2 10h12"/><path class="sec" d="M8 2v12"/>',
  tableColumn: '<path d="M2 2h12v12H2zM6 2v12M10 2v12"/><path class="sec" d="M2 8h12"/>',
  arrowUp: '<path d="M8 14V2M3 7l5-5 5 5"/>',
  arrowDown: '<path d="M8 2v12M3 9l5 5 5-5"/>',
  arrowLeft: '<path d="M14 8H2M7 3L2 8l5 5"/>',
  arrowRight: '<path d="M2 8h12M9 3l5 5-5 5"/>',
  newFile: '<path class="body" d="M4 1.8h5.2L13 5.6v8.6H4z"/><path class="solid" d="M9.2 1.8v3.8H13z"/><path class="sec" d="M6.4 8.2h3.2M6.4 10.4h3.2"/>',
  open: '<path class="body" d="M1.8 3.8h4.8l1.5 2h6.1v8.4H1.8z"/><path class="sec" d="M1.8 7.2h12.4"/>',
  save: '<path class="body" d="M2.4 2.4h8.6l2.6 2.6v8.6H2.4z"/><path class="solid" d="M5.2 2.4h5.4v3.4H5.2z"/><path class="sec" d="M4.6 13.6V9.4h6.8v4.2"/>',
  saveAs: '<path class="body" d="M2.4 2.4h8.6l2.6 2.6v8.6H2.4z"/><path class="solid" d="M5.2 2.4h5.4v3.4H5.2z"/><path class="sec" d="M4.6 13.6V9.4h4.4"/><path class="solid" d="M9.6 13.8l3-3 1.6 1.6-3 3h-1.6z"/>',
  undo: '<path class="solid" d="M6.8 2.4L2.4 6.6l4.4 4.2z"/><path d="M2.6 6.6h6.6a3.8 3.8 0 010 7.6H6.2"/>',
  redo: '<path class="solid" d="M9.2 2.4l4.4 4.2-4.4 4.2z"/><path d="M13.4 6.6H6.8a3.8 3.8 0 000 7.6h3"/>',
  cut: '<circle cx="4.2" cy="4.2" r="1.9"/><circle cx="4.2" cy="11.8" r="1.9"/><path class="sec" d="M5.7 5.4L13.8 12.2M5.7 10.6L13.8 3.8"/>',
  copy: '<path class="sec" d="M5.8 1.8h6.4v8.6H5.8z"/><path class="body" d="M3.8 5.6h6.4v8.6H3.8z"/>',
  paste: '<path class="body" d="M3 3.4h10v10.8H3z"/><path class="solid" d="M6 1.8h4v2.6H6z"/><path class="sec" d="M5.4 7.4h5.2M5.4 9.8h5.2M5.4 12.2h3.4"/>',
  find: '<circle class="body" cx="6.8" cy="6.8" r="4.2"/><path class="handle" d="M10.2 10.2L14 14"/>',
  replace: '<path d="M2.4 5.4h9.2"/><path class="solid" d="M11.4 3.2l2.4 2.2-2.4 2.2z"/><path class="sec" d="M13.6 10.6H4.4"/><path class="solid" d="M4.6 8.4l-2.4 2.2 2.4 2.2z"/>',
  goto: '<path class="sec" d="M2.2 3.4h11.6M2.2 7h11.6M2.2 10.6h6.2"/><path d="M12 9.2v4.6"/><path class="solid" d="M10.2 12l1.8 2.2 1.8-2.2z"/>',
  text: '<path class="body" d="M2.6 2.6h10.8v10.8H2.6z"/><path class="sec" d="M5 6h6M5 9.4h4.2"/>',
  grid: '<path d="M2.4 3.4h11.2v9.2H2.4z"/><path class="sec" d="M2.4 8h11.2M6.1 3.4v9.2M9.9 3.4v9.2"/>',
  column: '<path class="body" d="M3.2 2.6h3.6v10.8H3.2z"/><path class="sec" d="M8.4 3.6h4M8.4 6.2h3M8.4 8.8h4M8.4 11.4h3"/>',
  cmd: '<path d="M2.8 4.6l3.6 3.4-3.6 3.4"/><path class="sec" d="M8.6 12.4h4.6"/>',
  theme: '<circle cx="8" cy="8" r="5.4"/><path class="fill" d="M8 2.6a5.4 5.4 0 010 10.8z"/>',
  folder: '<path d="M1.9 3.9h4.7l1.5 1.9h6v8.3H1.9z"/><path class="sec" d="M1.9 7.1h12.2"/>',
  star: '<path d="M8 1.8l1.9 4 4.3.6-3.1 3 .7 4.3L8 11.6l-3.8 2.1.7-4.3-3.1-3 4.3-.6z"/>',
  clock: '<circle cx="8" cy="8" r="5.6"/><path d="M8 4.6V8l2.4 1.6"/>',
  swap: '<path d="M3 5.4h8.6"/><path class="solid" d="M11.4 3.2l2.4 2.2-2.4 2.2z"/><path class="sec" d="M13 10.6H4.4"/><path class="solid" d="M4.6 8.4l-2.4 2.2 2.4 2.2z"/>',
  settings: '<circle cx="8" cy="8" r="2.2"/><path class="sec" d="M8 1.6v2M8 12.4v2M1.6 8h2M12.4 8h2M3.4 3.4l1.4 1.4M11.2 11.2l1.4 1.4M12.6 3.4l-1.4 1.4M4.8 11.2l-1.4 1.4"/>',
  // 视图模式/装饰图标（原先共用 text/find，命令面板不可辨）
  mdSource: '<path class="body" d="M4.2 1.9h5l3.2 3.1v9.1H4.2z"/><path class="fold" d="M9.2 1.9v3.1h3.2z"/><path class="sec" d="M6.2 8.8l-1.4 1.4 1.4 1.4M9.2 8.8l1.4 1.4-1.4 1.4"/>',
  mdPreview: '<path class="body" d="M4.2 1.9h5l3.2 3.1v9.1H4.2z"/><path class="fold" d="M9.2 1.9v3.1h3.2z"/><path class="sec" d="M6 8.4h4M6 10.2h4"/><path class="solid" d="M6 12.4h2.6"/>',
  mdWysiwyg: '<path class="body" d="M4.2 1.9h5l3.2 3.1v9.1H4.2z"/><path class="fold" d="M9.2 1.9v3.1h3.2z"/><path class="sec" d="M6 8h3.6M6 10h2.2"/><path class="sec" d="M7.6 12.6l3.8-3.8 1.6 1.6-3.8 3.8-2 .6z"/>',
  minimap: '<path d="M2.4 3.2h7.2v9.6H2.4z"/><path class="sec" d="M3.6 5.2h3.6M3.6 7.2h2.6M3.6 9.2h3.2M3.6 11.2h2"/><path class="body" d="M11.2 3.2h2.4M11.2 6h2.4M11.2 8.8h2.4M11.2 11.6h2.4"/>',
  ruler: '<path d="M2.2 5.8h11.6v4.8H2.2z"/><path class="sec" d="M4.6 5.8v1.9M7 5.8v1.9M9.4 5.8v1.9M11.8 5.8v1.9"/>',
  tableRemove: '<path class="body" d="M3.2 4.4h9.6"/><path d="M6.2 4.4V2.8h3.6v1.6"/><path d="M4.4 4.4l.7 8.8h5.8l.7-8.8"/><path class="sec" d="M6.7 6.8v4.4M9.3 6.8v4.4"/>',
  invisible: '<path d="M1.8 8s2.4-4 6.2-4 6.2 4 6.2 4-2.4 4-6.2 4S1.8 8 1.8 8z"/><circle class="sec" cx="8" cy="8" r="1.8"/>',
  editMode: '<path class="body" d="M2.8 2.8h10.4v10.4H2.8z"/><path class="sec" d="M8 5v6M6.4 5h3.2M6.4 11h3.2"/>',
  format: '<path class="sec" d="M2.8 4.4h4.4M6 8h4.4M9.2 11.6h4"/>',
  info: '<circle cx="8" cy="8" r="5.6"/><path class="sec" d="M8 7.4v4"/><path class="solid" d="M8 4.6v.4"/>',
  font: '<path class="sec" d="M2.8 5h5.2M2.8 8.2h3.6M2.8 11.4h5.2"/><path class="solid" d="M11.6 6.8V2.6M10 4.4l1.6-1.8 1.6 1.8M11.6 9.2v4.2M10 11.6l1.6 1.8 1.6-1.8"/>',
  wrap: '<path d="M2.6 3.8h10.8M2.6 12.2h10.8"/><path d="M2.6 8h6.8"/><path class="solid" d="M9.8 6.2l2 1.8-2 1.8"/>',
  // 窗口控制（右上角）：最大化 = 单框；向下还原 = 前后两个错位的框（后框只露出上边与右边）
  winMaximize: '<path d="M3.5 3.5h9v9h-9z"/>',
  winRestore: '<path d="M2.5 5.5h8v8h-8z"/><path d="M5.5 5.5v-3h8v8h-3"/>',
  // 视图阅读类动作（图片 / PDF / Word / 对比的中段）：同一栅格、同一笔画，全部为自绘直角几何。
  // 旋转：箭头在方框上方，左旋箭头向左、右旋箭头向右
  rotLeft: '<path class="body" d="M5.5 6.5h7v7h-7z"/><path d="M9.5 3.5h-6"/><path class="solid" d="M3.9 1.3L1.7 3.5l2.2 2.2z"/>',
  rotRight: '<path class="body" d="M3.5 6.5h7v7h-7z"/><path d="M6.5 3.5h6"/><path class="solid" d="M12.1 1.3l2.2 2.2-2.2 2.2z"/>',
  // 纸张外观：一页纸，下半页着色（原样白纸 / 跟随主题）
  paper: '<path class="body" d="M4.2 1.9h5l3.2 3.1v9.1H4.2z"/><path class="sec" d="M9.2 1.9v3.1h3.2z"/><path class="solid" d="M5.4 9h6v3.9h-6z"/>',
  // 修订明细：三行正文，末行带一处修订标记
  revisions: '<path class="sec" d="M2.6 4h10.8M2.6 8h10.8M2.6 12h5.6"/><path class="solid" d="M10.2 10.4h3.6v3.2h-3.6z"/>',
  // 全部展开 / 全部折叠：清单三行，左侧加号 / 减号
  expandAll: '<path class="sec" d="M6 4h7.4M6 8h7.4M6 12h7.4"/><path d="M3.3 2.6v4.8M.9 5h4.8"/>',
  collapseAll: '<path class="sec" d="M6 4h7.4M6 8h7.4M6 12h7.4"/><path d="M.9 5h4.8"/>',
} as const;

export function icon(name: keyof typeof ICONS, cls = ''): string {
  return `<svg class="ic ${cls}" viewBox="0 0 16 16" aria-hidden="true">${ICONS[name]}</svg>`;
}

// ── ZiEdit 品牌标：Z 与插入光标组成 "Zi" ──
// 512 主图 icons/icon-master.svg 的 16 栅格版：深石墨底 #1C2027 + 白 Z + 蓝光标 #6FA8E8；
// 标题栏 / 关于 / 欢迎页三处统一，45° 斜画等重笔画，16px 下光标约 1px 仍可辨。
export function brandSvg(cls = ''): string {
  return (
    `<svg class="brand ${cls}" viewBox="0 0 16 16" aria-hidden="true">` +
    '<rect x="0.5" y="0.5" width="15" height="15" rx="3.5" fill="#1C2027"/>' +
    '<path d="M3.1 4.3h7.5v1.8L6.9 9.9h3.7v1.9H3.1V9.9h1.1L8 6.1H3.1Z" fill="#FFFFFF"/>' +
    '<rect x="11.75" y="4.6" width="1.2" height="6.8" fill="#6FA8E8"/>' +
    '</svg>'
  );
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

// ── 窗口头部布局（紧凑合并标题栏 / 经典独立菜单栏） ──
// 两种布局共用 index.html 里的同一套品牌、菜单栏、标题与窗口控件，切换只改根节点属性、由样式换排布，
// 不重建任何节点——编辑区的焦点、选区与滚动因此不受影响。紧凑是出厂形态：首行 品牌 + 六个主菜单 +
// 可省略标题 + 窗口控制，次行工具栏；经典把标题栏变两行网格，菜单栏独占一行（见 workbench-refinement.css）。
const HEADER_LAYOUT_ATTR = 'data-header-layout';
/** 启动早期缓存：settingsLoad 是 IPC、晚于首次绘制；initTitlebar 先按上次应用的布局落根节点，
 *  让经典布局用户首帧就是三行。设置读回后以设置为准确认或纠正，并回写缓存。 */
const HEADER_LAYOUT_CACHE = 'ZiEdit-header-layout';

/** 规范读取（data-model HeaderLayoutMode）：缺字段 / 非法值 / 首次启动都取 compact，只有 classic 是经典。 */
export function normalizeHeaderLayout(mode: unknown): HeaderLayoutMode {
  return mode === 'classic' ? 'classic' : 'compact';
}

/** 把头部布局作用到窗口根（<html data-header-layout>），返回规范化的取值。
 *  拖动区随之切换：菜单栏只在紧凑布局下是标题栏的一部分，此时菜单上下的空白可拖动窗口；
 *  经典布局的菜单行不是标题栏，摘掉拖拽属性。菜单项与窗口按钮从不带该属性，拖拽不会拦截它们的点击。 */
export function applyHeaderLayout(mode: unknown): HeaderLayoutMode {
  const next = normalizeHeaderLayout(mode);
  document.documentElement.setAttribute(HEADER_LAYOUT_ATTR, next);
  document.getElementById('menubar')?.toggleAttribute('data-tauri-drag-region', next === 'compact');
  try {
    localStorage.setItem(HEADER_LAYOUT_CACHE, next);
  } catch {
    /* 存储不可用只影响启动早期的布局提示，设置读回后照常生效 */
  }
  refreshTitlebar(); // 两种布局的标题语序不同：切换后按新布局重排（标题栏初始化之前没有钩子，是空操作）
  return next;
}

function cachedHeaderLayout(): HeaderLayoutMode {
  try {
    return normalizeHeaderLayout(localStorage.getItem(HEADER_LAYOUT_CACHE));
  } catch {
    return 'compact';
  }
}

// ── 标题栏：标题与系统窗口标题 ──
// 紧凑布局（出厂）：拖拽区只保留品牌名 ZiEdit，不显示当前文档名（文件名由标签栏承载，避免顶栏重复）；
// 经典布局：左对齐「ZiEdit — 文档名」，品牌名紧随图标、文档名在后。系统窗口标题（任务栏 / Alt+Tab / 读屏）
// 仍恒为「应用名 — [● ]文档名」，应用名沿用窗口的初始标题。
/** 标题栏与系统窗口标题的呈现输入：displayName 为消歧后的显示名（无标签时为 null）；
 *  fullPath 是真实磁盘路径（作悬停提示；伪标签与空状态为 null）。 */
export interface TitlebarState { displayName: string | null; dirty: boolean; fullPath: string | null }

const UNSAVED_MARK = '● ';

/** 系统窗口标题：有文档为「应用名 — [● ]文档名」，无文档还原为应用名；应用名原样沿用，不写死。 */
export function windowTitleOf(base: string, state: TitlebarState): string {
  const { displayName, dirty } = state;
  return displayName === null ? base : `${base} — ${dirty ? UNSAVED_MARK : ''}${displayName}`;
}

/** 标题区的节点。全部经文本节点写入：文件名里的 &amp;、&#60;、<tag> 一律按字面量显示，不走 HTML 解析。 */
function titleNodes(layout: string | null, state: TitlebarState): Node[] {
  // 紧凑布局顶栏不显示任何文字：文件名由标签栏承载，品牌名也不再居中重复，中部只作拖拽区。
  // 经典布局仍按「ZiEdit — 文档名」展示，未保存圆点跟随文档名。
  if (layout !== 'classic') return [];
  // 标题区的子节点也要带拖拽标记：Tauri 只在事件目标自身带标记时才开始拖动 / 双击最大化
  if (state.displayName === null) { const brand = document.createElement('b'); brand.textContent = 'ZiEdit'; brand.setAttribute('data-tauri-drag-region', ''); return [brand]; }
  const brand = document.createElement('b');
  brand.textContent = 'ZiEdit';
  brand.setAttribute('data-tauri-drag-region', '');
  const doc = document.createElement('span');
  doc.className = 'titlebar-doc';
  doc.setAttribute('data-tauri-drag-region', '');
  if (state.dirty) {
    const dot = document.createElement('span');
    dot.className = 'titlebar-dot';
    dot.textContent = '●';
    dot.setAttribute('data-tauri-drag-region', '');
    doc.append(dot, ' ');
  }
  doc.append(state.displayName);
  return [brand, document.createTextNode(' — '), doc];
}

type NativeWindow = import('@tauri-apps/api/window').Window;
/** 原生窗口句柄。动态模块只加载一次并复用：标题同步、最大化状态与窗口按钮都走同一个 Promise，
 *  避免启动时对同一个模块并发发起多次 import。 */
let nativeWindowPromise: Promise<NativeWindow> | undefined;
const nativeWindow = (): Promise<NativeWindow> =>
  (nativeWindowPromise ??= import('@tauri-apps/api/window').then(module => module.getCurrentWindow()));

/** 初始化标题栏与窗口控制（纯 Web 环境降级为只更新页面标题、窗口按钮无操作）。 */
export function initTitlebar(getState: () => TitlebarState): void {
  applyHeaderLayout(cachedHeaderLayout()); // 首次绘制：早于设置 IPC，先按上次应用的布局排布
  const text = document.getElementById('titleText');
  if (!text) return;
  const inTauri = '__TAURI_INTERNALS__' in window;
  // 基准应用名：纯 Web 环境取页面初始标题；Tauri 环境以原生窗口的初始标题为准——隔离门禁构建会改写它，
  // 所以读回之前（base 为 null）不下发标题，免得把那一个标识盖掉。
  const pageTitle = document.title || 'ZiEdit'; // 先记下来：下面的 render 会改写 document.title
  // 页面重载时原生标题已经是上次写入的「应用名 — 文档名」，不能再当基准（否则每次重载多出一截）：
  // 首次读到的基准随窗口保存在 sessionStorage（重载保留、关窗即清），重载后直接复用，不必再读。
  let base: string | null = inTauri ? readStoredBaseTitle() : pageTitle;
  let lastNative = '';
  let nativeQueue: Promise<unknown> = Promise.resolve();
  const pushNative = (title: string): void => {
    if (base === null || title === lastNative) return; // 刷新很频繁：只在标题变化时下发
    lastNative = title;
    nativeQueue = nativeQueue
      .then(async () => (await nativeWindow()).setTitle(title))
      .catch(err => console.warn('set_title', String(err)));
  };
  const render = (): void => {
    const state = getState();
    const layout = document.documentElement.getAttribute(HEADER_LAYOUT_ATTR);
    text.replaceChildren(...titleNodes(layout, state));
    // 紧凑布局的标题区只显示品牌名，不再用完整路径作悬停提示（文件名不在顶栏出现）；经典布局照旧。
    text.title = layout === 'classic' ? state.fullPath ?? '' : '';
    const title = windowTitleOf(base ?? 'ZiEdit', state);
    document.title = title;
    pushNative(title);
  };
  render();
  // 由 app 在标签变化时调用（挂在 window 上避免循环依赖）
  (window as unknown as { __ZiEditTitleRefresh?: () => void }).__ZiEditTitleRefresh = render;

  // 窗口控制三键：type 与无障碍名称常驻（悬停提示被自定义气泡临时改写时不丢名称）。
  const min = document.getElementById('winMin');
  const max = document.getElementById('winMax');
  const close = document.getElementById('winClose');
  let maximized = false;
  let shownMaximized: boolean | null = null;
  const label = (button: Element | null, text: string): void => {
    if (!button) return;
    button.setAttribute('title', text);
    button.setAttribute('aria-label', text);
  };
  const applyMaximized = (): void => {
    if (!max || shownMaximized === maximized) return;
    shownMaximized = maximized;
    max.innerHTML = icon(maximized ? 'winRestore' : 'winMaximize', 's10');
  };
  const titles = (): void => {
    label(min, t('win.min'));
    label(max, t(maximized ? 'win.restore' : 'win.max'));
    label(close, t('win.close'));
    const resize = document.getElementById('sbResize');
    if (resize) resize.setAttribute('title', t('win.dragResize'));
    applyMaximized();
  };
  const syncMaximized = (): void => {
    if (!inTauri) return;
    void nativeWindow().then(win => win.isMaximized()).then(
      now => { maximized = now; titles(); },
      () => { /* 读不到最大化状态：保持当前图标，按钮功能不受影响 */ },
    );
  };
  // 尺寸事件在拖动调整大小时每秒连发数十个：逐个查询原生状态既浪费又无意义（拖动中最大化状态不变）。
  // 节流：距上次查询超过间隔才立刻查，否则只在这一段连发之后补查一次——首尾状态都准，查询次数有上限。
  const RESIZE_SYNC_INTERVAL = 120;
  let lastResizeSync = -Infinity;
  let resizeTimer: ReturnType<typeof setTimeout> | undefined;
  const syncMaximizedThrottled = (): void => {
    const wait = RESIZE_SYNC_INTERVAL - (Date.now() - lastResizeSync);
    if (wait <= 0) { lastResizeSync = Date.now(); syncMaximized(); return; }
    if (resizeTimer !== undefined) return;
    resizeTimer = setTimeout(() => { resizeTimer = undefined; lastResizeSync = Date.now(); syncMaximized(); }, wait);
  };
  const winAction = async (action: 'minimize' | 'toggleMaximize' | 'close'): Promise<void> => {
    if (!inTauri) return;
    const win = await nativeWindow();
    await win[action]();
    if (action === 'toggleMaximize') syncMaximized();
  };
  titles();
  (window as unknown as { __ZiEditChromeTitles?: () => void }).__ZiEditChromeTitles = titles;
  // 窗口控制按钮的失败不留成未处理拒绝（与本文件其余 nativeWindow 调用同一口径）
  const control = (action: 'minimize' | 'toggleMaximize' | 'close') => (): void => {
    winAction(action).catch(err => console.warn('window_action', String(err)));
  };
  min?.addEventListener('click', control('minimize'));
  max?.addEventListener('click', control('toggleMaximize'));
  close?.addEventListener('click', control('close'));
  if (inTauri) {
    void nativeWindow().then(win => {
      // 尺寸事件涵盖全部最大化 / 还原入口：双击标题栏、系统菜单、拖到屏幕边缘、点按钮。
      void win.onResized(() => syncMaximizedThrottled())
        .then(() => syncMaximized())
        .catch(err => console.warn('window_resize_listen', String(err)));
      if (base !== null) return; // 基准应用名已知（页面重载后复用）：不必再读原生标题
      void win.title().then(
        title => { base = title || 'ZiEdit'; storeBaseTitle(base); render(); },
        err => {
          console.warn('window_title_read', String(err));
          base = pageTitle; // 读不到原生标题：退回页面初始标题，标题同步照常工作（不记存，下次重载再试）
          render();
        },
      );
    }).catch(err => console.warn('window_api_unavailable', String(err)));
  }
}

/** 原生窗口初始标题（= 应用名）第一次读到后随窗口保存在这里：页面重载时原生标题已是动态标题，只能从这里取回。 */
const BASE_TITLE_KEY = 'ZiEdit-base-window-title';
function readStoredBaseTitle(): string | null {
  try {
    return sessionStorage.getItem(BASE_TITLE_KEY);
  } catch {
    return null; // 存储不可用：每次重载都重新读原生标题
  }
}
function storeBaseTitle(value: string): void {
  try {
    sessionStorage.setItem(BASE_TITLE_KEY, value);
  } catch {
    /* 存储不可用：退化为每次重载重新读原生标题 */
  }
}

export function refreshTitlebar(): void {
  (window as unknown as { __ZiEditTitleRefresh?: () => void }).__ZiEditTitleRefresh?.();
  (window as unknown as { __ZiEditChromeTitles?: () => void }).__ZiEditChromeTitles?.();
}

// ── 菜单栏（六个菜单） ──
export interface MenuEntry {
  label?: string;
  sep?: boolean;
  action?: string;
  /** 子菜单（`Submenu`：如"Markdown ▸"）；每次父菜单展开时求值，checked/enabled 始终新鲜 */
  children?: () => MenuEntry[];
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
    root.querySelectorAll('.menu-item.open').forEach(m => m.classList.remove('open'));
    root.querySelectorAll('[aria-expanded]').forEach(m => m.setAttribute('aria-expanded', 'false'));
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
      if (!en.action || !reg.get(en.action)) continue;
      const group = reg.inlineGroupOf(en.action);
      if (!group) continue;
      const ids = grouped.get(group);
      if (ids) ids.push(en.action); else grouped.set(group, [en.action]);
    }
    const rendered = new Set<MenuInlineGroup>();
    for (const en of list) {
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
  };

  /** 单个条目（普通动作或带子菜单的父项）→ 挂到 host */
  const mkEntry = (en: MenuEntry, host: HTMLElement): void => {
    if (en.sep) {
      const s = document.createElement('div');
      s.className = 'menu-sep';
      host.appendChild(s);
      return;
    }
    if (en.children) {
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
        renderEntries(en.children!(), sub);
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
    fills[items.indexOf(item)]!();
    item.classList.add('open');
    item.setAttribute('aria-expanded', 'true');
    openMenu = item;
    placePopup(item, item.querySelector<HTMLElement>('.menu-dropdown')!, 3);
    if (focus) entries(item.querySelector('.menu-dropdown')!)[0]?.focus();
  };
  const onKey = (e: KeyboardEvent): void => {
    if (isCompositionKey(e)) return;
    const target = document.activeElement as HTMLElement | null;
    if (!openMenu) {
      const at = items.indexOf(target!);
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
    const host = action?.closest<HTMLElement>('.menu-dropdown') ?? openMenu.querySelector<HTMLElement>('.menu-dropdown')!;
    const opts = entries(host);
    const at = opts.indexOf(action!);
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp' || e.key === 'Home' || e.key === 'End') {
      const index = e.key === 'Home' ? 0 : e.key === 'End' ? opts.length - 1 : at < 0 ? (e.key === 'ArrowUp' ? opts.length - 1 : 0) : (at + (e.key === 'ArrowUp' ? -1 : 1) + opts.length) % opts.length;
      for (const other of opts) if (other !== opts[index]) other.setAttribute('aria-expanded', 'false');
      opts[index]?.focus();
    } else if (e.key === 'ArrowRight' && action?.classList.contains('has-sub') || (e.key === 'Enter' || e.key === ' ') && action?.classList.contains('has-sub')) {
      action!.click();
      entries(action!.querySelector('.sub')!)[0]?.focus();
    } else if (e.key === 'ArrowLeft' && host.classList.contains('sub')) {
      const parent = host.parentElement!;
      parent.focus();
      parent.setAttribute('aria-expanded', 'false');
    } else if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
      openAt(items.indexOf(openMenu) + (e.key === 'ArrowRight' ? 1 : -1), true);
    } else if (e.key === 'Enter' || e.key === ' ') action?.click();
  };
  const onResize = (): void => closeAll(true);
  const onScroll = (event: Event): void => {
    const host = event.target as HTMLElement;
    host.querySelectorAll('.has-sub[aria-expanded="true"]').forEach(parent => parent.setAttribute('aria-expanded', 'false'));
  };
  root.addEventListener('scroll', onScroll, true);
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
