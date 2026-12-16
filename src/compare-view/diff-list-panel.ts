// compare-view —— 结构化差异清单与修订报告面板（停靠）
// 从 view.ts 拆出的自包含面板：xlsx 单元格级差异清单（分组折叠 / 键列 / 点击定位投影行）、
// docx 修订报告、停靠宽度回写（--cmp-dock）。通知视图一律经 deps 注入的回调，不反向 import 视图。
import {
  docxRevisionReport,
  xlsxOpen,
  xlsxDiff,
  type DocxRevisionRecord,
  type XlsxDiffEntry,
} from '../common/ipc';
import { errorText, t, tf } from '../common/i18n';
import { xlsxColName } from './duo-panel';

/** 停靠让位宽（px）：优先用清单面板的实测边框盒宽（与 CSS 面板实际占宽同源，
 *  vw 取视口而宿主可能窄于视口，写死公式会与面板实际宽度出现缝隙）；
 *  量不到（jsdom / 未布局）时按视口宽回落到与 CSS min(360px,42vw) 同式的估算。 */
export function dockOffsetPx(measuredPx: number, viewportPx: number): number {
  if (measuredPx > 0) return Math.round(measuredPx);
  return viewportPx > 0 ? Math.round(Math.min(360, viewportPx * 0.42)) : 360;
}

/** 面板打开类型：差异清单与修订报告分别记录——只有重复点击同类才收起；
 *  混合对里从清单切到报告（或反向）一次点击即切换。 */
type OpenKind = 'list' | 'report';

function mk<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  cls = '',
  text = ''
): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text) e.textContent = text;
  return e;
}

/** 双表对照子面板：面板只经此接口感知它的开合与定位，不持有其实现。 */
export interface DiffListDuo {
  isOpen(): boolean;
  toggle(): void;
  locate(sheet: string, row: number, col: number): Promise<void>;
}

/** 面板 → 视图的回调/注入接口：视图持投影侧别、跳转与停靠入口，面板只管清单内容与让位宽度回写。 */
export interface DiffListPanelDeps {
  host: HTMLElement;
  pathA: string;
  pathB: string;
  destroyed(): boolean;
  /** Office 投影侧别（修订报告读侧与 docx 判定用） */
  officeA(): 'docx' | 'xlsx' | null;
  officeB(): 'docx' | 'xlsx' | null;
  /** 清单条目关闭双表时的定位：滚到对比视图投影行 */
  scrollToProjectedLine(line: number): void;
  /** 面板开合与窗口缩放后重算停靠让位（视图统一入口） */
  applyDock(): void;
  duo: DiffListDuo;
  /** 面板开、关、换类型之后通知视图：头部按钮的按下态只在这一处同步（面板内的关闭按钮也经这里） */
  onOpenChange(): void;
}

export class DiffListPanel {
  private listPanel: HTMLDivElement | null = null;
  private openKind: OpenKind | null = null;
  private keyColumn = 0;
  /** 装载序号：只有最后一次发起的清单请求可以落结果（键列连改时早请求晚到不覆盖） */
  private fillSeq = 0;
  /** 投影行定位：sheet 行偏移（头行 1 + 数据行），A 侧工作簿序 */
  private sheetLineOffsets: Map<string, number> = new Map();
  /** 差异索引（fillDiffList 顺带产出，双表对照高亮用）：sheet → row → 变更列集合（cell 级） */
  readonly diffIndex = new Map<string, Map<number, Set<number>>>();
  private docked = false;
  /** 尺寸观察：面板打开期间一直盯着宿主与当前面板（浮动态下宿主变宽要能转回停靠），面板被替换时改盯
   *  新面板；不可用时退回窗口 resize。 */
  private dockObserver?: ResizeObserver;
  private observedPanel: HTMLDivElement | null = null;
  private dockWinHook = false;
  /** 观察回调改了面板宽度（停靠类切换）会再触发一次观察：挪到下一帧，避免同帧反复通知 */
  private readonly onDockChange = (): void => {
    if (this.deps.destroyed()) return;
    requestAnimationFrame(() => { if (!this.deps.destroyed()) this.deps.applyDock(); });
  };

  constructor(private readonly deps: DiffListPanelDeps) {}

  element(): HTMLDivElement | null { return this.listPanel; }

  isOpen(): boolean { return this.listPanel != null; }

  /** 当前打开的面板类型（null = 没开） */
  kind(): OpenKind | null { return this.openKind; }

  isDocked(): boolean { return this.docked; }

  /** 停靠判决：面板在且窗口放得下才让位；dock 与实际停靠态同源（含清单开合与窗口缩放两条路径）。
   *  让位宽优先取面板实测边框盒宽（停靠类生效后量），宿主与面板尺寸由 ResizeObserver 跟踪
   *  （不可用时退回窗口 resize）；量不到才按视口宽回落估算（与 CSS min(360px,42vw) 同式）。 */
  applyDock(): boolean {
    const width = this.deps.host.clientWidth;
    const dock = !!this.listPanel && (width === 0 || width - 360 >= 480);
    this.docked = dock;
    this.listPanel?.classList.toggle('cmp-dock', dock);
    const px = dock
      ? dockOffsetPx(this.listPanel?.offsetWidth ?? 0, typeof window !== 'undefined' ? window.innerWidth : 0)
      : 0;
    const next = `${px}px`;
    if (this.deps.host.style.getPropertyValue('--cmp-dock') !== next) {
      this.deps.host.style.setProperty('--cmp-dock', next);
    }
    this.observeDock();
    return dock;
  }

  /** 面板打开期间观察宿主与当前面板；没有面板就全部撤掉。 */
  private observeDock(): void {
    const panel = this.listPanel;
    if (!panel) {
      this.dockObserver?.disconnect();
      this.dockObserver = undefined;
      this.observedPanel = null;
      if (this.dockWinHook) window.removeEventListener('resize', this.onDockChange);
      this.dockWinHook = false;
      return;
    }
    if (typeof ResizeObserver !== 'function') {
      if (!this.dockWinHook) window.addEventListener('resize', this.onDockChange);
      this.dockWinHook = true;
      return;
    }
    if (this.dockObserver && this.observedPanel === panel) return;
    this.dockObserver?.disconnect();
    this.dockObserver = new ResizeObserver(this.onDockChange);
    this.dockObserver.observe(panel);
    this.dockObserver.observe(this.deps.host);
    this.observedPanel = panel;
  }

  /** 销毁：面板、观察与让位变量一并归零（宿主上的新实例不得沿用旧让位宽度）。 */
  destroy(): void {
    this.listPanel?.remove();
    this.listPanel = null;
    this.openKind = null;
    this.docked = false;
    this.observeDock(); // 面板已清：观察与窗口监听全部撤掉
    this.deps.host.style.removeProperty('--cmp-dock');
  }

  /** 收起面板（不论当前是哪一种）：面板内的关闭按钮与视图的外部入口共用。 */
  close(): void {
    this.closePanel();
  }

  toggle(): void {
    // 只在重复点击同类（清单已开）时收起；修订报告在场时一次点击即切换
    if (this.openKind === 'list') {
      this.closePanel();
      return;
    }
    const panel = mk('div', 'cmp-list cmp-dock');
    panel.tabIndex = 0;
    // 头部带关闭按钮：请求失败只替换内容区时，用户仍能在面板内收起
    const head = mk('div', 'cmp-list-head', t('cmp.diffList'));
    const closeBtn = mk('button', 'cmp-btn', t('common.close'));
    closeBtn.addEventListener('click', () => this.close());
    head.appendChild(closeBtn);
    panel.appendChild(head);
    this.mountPanel(panel, 'list');
    void this.fillDiffList();
  }

  private mountPanel(panel: HTMLDivElement, kind: OpenKind): void {
    this.listPanel?.remove();
    this.deps.host.appendChild(panel);
    this.listPanel = panel;
    this.openKind = kind;
    this.deps.applyDock();
    this.deps.onOpenChange();
  }

  private closePanel(): void {
    if (!this.listPanel) return;
    this.listPanel.remove();
    this.listPanel = null;
    this.openKind = null;
    this.deps.applyDock();
    this.deps.onOpenChange();
  }

  /** 请求失败只替换内容区：头部（含关闭按钮）保留，用户仍能在面板内收起。 */
  private replaceWithMessage(panel: HTMLDivElement, cls: string, text: string): void {
    const head = panel.querySelector('.cmp-list-head');
    panel.replaceChildren(...(head ? [head] : []), mk('div', cls, text));
  }

  /** 投影行定位：sheet 行偏移（头行 1 + 数据行），A 侧工作簿序 */
  private async ensureSheetOffsets(): Promise<void> {
    if (this.sheetLineOffsets.size > 0) return;
    try {
      const wb = this.deps.officeA() ? await xlsxOpen(this.deps.pathA) : await xlsxOpen(this.deps.pathB);
      let off = 1;
      for (const s of wb.sheets) {
        this.sheetLineOffsets.set(s.name, off);
        off += 1 + s.rows;
      }
    } catch { /* 打开失败时清单点击退化为无跳转 */ }
  }

  private async fillDiffList(): Promise<void> {
    const panel = this.listPanel;
    if (!panel || this.deps.destroyed()) return;
    // 每次装载只换内容区：头部（关闭按钮 / 键列输入）始终在场
    this.replaceWithMessage(panel, 'cmp-list-loading', t('common.loading'));
    const seq = ++this.fillSeq;
    try {
      await this.ensureSheetOffsets();
      const res = await xlsxDiff(this.deps.pathA, this.deps.pathB, this.keyColumn || undefined);
      // 键列连改两次时较早的请求可能晚到：只让最后一次装载落结果
      if (seq !== this.fillSeq) return;
      if (this.deps.destroyed() || panel !== this.listPanel) return;
      // 差异索引（双表对照高亮用）：sheet → row → 变更列集合
      this.diffIndex.clear();
      for (const d of res.diffs) {
        if (d.kind !== 'cell') continue;
        let rows = this.diffIndex.get(d.sheet);
        if (!rows) { rows = new Map(); this.diffIndex.set(d.sheet, rows); }
        let cols = rows.get(d.row);
        if (!cols) { cols = new Set(); rows.set(d.row, cols); }
        cols.add(d.col);
      }
      panel.textContent = '';
      const head = mk('div', 'cmp-list-head');
      head.appendChild(mk('span', '', t('cmp.diffList')));
      // 键列输入（1 基；0/空 = 行号对齐）
      const keyWrap = mk('span', 'cmp-list-key');
      keyWrap.appendChild(mk('span', '', t('cmp.keyColumn')));
      const keyInput = document.createElement('input');
      keyInput.type = 'number';
      keyInput.min = '0';
      keyInput.value = String(this.keyColumn || '');
      keyInput.title = t('cmp.keyColumnTitle');
      keyInput.addEventListener('change', () => {
        this.keyColumn = Math.max(0, Math.floor(Number(keyInput.value) || 0));
        void this.fillDiffList();
      });
      keyWrap.appendChild(keyInput);
      head.appendChild(keyWrap);
      // 双表对照：A/B 同名 sheet 并排联动，点击清单条目定位到单元格
      const duoBtn = mk('button', 'cmp-btn' + (this.deps.duo.isOpen() ? ' on' : ''), t('cmp.duo'));
      duoBtn.title = t('cmp.duoTitle');
      duoBtn.addEventListener('click', () => this.deps.duo.toggle());
      head.appendChild(duoBtn);
      // 关闭按钮：错误态只替换内容区时头部保留，面板内始终可收起
      const closeBtn = mk('button', 'cmp-btn', t('common.close'));
      closeBtn.addEventListener('click', () => this.close());
      head.appendChild(closeBtn);
      panel.appendChild(head);
      if (!res.diffs.length) {
        panel.appendChild(mk('div', 'cmp-list-empty', t('cmp.diffListEmpty')));
        return;
      }
      // 按 sheet 分组折叠；条目点击 → 定位投影行（sheet 头 + 行号）
      const body = mk('div', 'cmp-list-body');
      let curSheet = null as string | null;
      let group: HTMLDivElement | null = null;
      let entries: HTMLDivElement | null = null;
      for (const d of res.diffs) {
        if (!entries || d.sheet !== curSheet) {
          curSheet = d.sheet;
          const count = res.groups.find(([n]) => n === d.sheet)?.[1] ?? 0;
          group = mk('div', 'cmp-list-group');
          const gbtn = mk('button', 'cmp-list-sheet', `${d.sheet} (${count})`);
          const sheetEntries = mk('div', 'cmp-list-entries');
          gbtn.addEventListener('click', () => sheetEntries.classList.toggle('collapsed'));
          group.appendChild(gbtn);
          entries = sheetEntries;
          group.appendChild(entries);
          body.appendChild(group);
        }
        entries.appendChild(this.renderDiffEntry(d));
      }
      panel.appendChild(body);
    } catch (err) {
      // 较早那次装载的失败同样不得盖掉较新一次的结果（成功与失败两条路径核对同一个装载序号）
      if (seq !== this.fillSeq || this.deps.destroyed() || panel !== this.listPanel) return;
      // 只替换内容区：头部（含关闭按钮 / 键列输入）保留，用户仍能在面板内收起
      this.replaceWithMessage(panel, 'cmp-list-empty', tf('cmp.detailFail', errorText(err)));
    }
  }

  private renderDiffEntry(d: XlsxDiffEntry): HTMLDivElement {
    const row = mk('div', 'cmp-list-row');
    let ref: string;
    if (d.kind === 'cell') ref = `${d.sheet}!${xlsxColName(d.col)}${d.row}`;
    else if (d.kind === 'rowAdd') ref = tf('cmp.rowAddRef', d.row);
    else if (d.kind === 'rowDel') ref = tf('cmp.rowDelRef', d.row);
    else if (d.kind === 'sheetAdd') ref = tf('cmp.sheetAddRef', d.rows);
    else ref = tf('cmp.sheetDelRef', d.rows);
    row.appendChild(mk('span', 'cmp-list-ref', ref));
    row.appendChild(mk('span', 'cmp-list-val before', d.before || '∅'));
    row.appendChild(mk('span', 'cmp-list-arrow', '→'));
    row.appendChild(mk('span', 'cmp-list-val after', d.after || '∅'));
    // 定位：投影行 = sheet 偏移 + 行号（sheetAdd/Del 定位到 sheet 头）
    if (d.kind !== 'sheetAdd' && d.kind !== 'sheetDel') {
      row.classList.add('cmp-jump');
      row.tabIndex = 0;
      row.setAttribute('role', 'button');
      const activate = (): void => {
        // 双表对照打开时优先定位双表（sheet/行/格）；关闭时定位对比视图投影行
        if (this.deps.duo.isOpen()) {
          void this.deps.duo.locate(d.sheet, d.row, d.kind === 'cell' ? d.col : -1);
          return;
        }
        const base = this.sheetLineOffsets.get(d.sheet);
        if (base == null) return;
        const line = base + (d.kind === 'cell' || d.kind === 'rowAdd' || d.kind === 'rowDel' ? d.row : 0);
        this.deps.scrollToProjectedLine(line);
      };
      row.addEventListener('click', activate);
      row.addEventListener('keydown', event => {
        if (event.key !== 'Enter' && event.key !== ' ') return;
        event.preventDefault();
        activate();
      });
    }
    return row;
  }

  /** 按修订对比：修订记录直接读成差异清单（审阅语义）。
   *  打开类型分别记录：重复点击报告入口才收起；差异清单在场时一次点击即切换到报告；
   *  接入停靠让位并随面板开合同步。 */
  async showRevisionReport(): Promise<void> {
    if (this.openKind === 'report') {
      this.closePanel();
      return;
    }
    const panel = mk('div', 'cmp-list');
    const head = mk('div', 'cmp-list-head', t('cmp.revisionMode'));
    const closeBtn = mk('button', 'cmp-btn', t('common.close'));
    closeBtn.addEventListener('click', () => void this.showRevisionReport());
    head.appendChild(closeBtn);
    panel.append(head, mk('div', 'cmp-list-loading', t('common.loading')));
    this.mountPanel(panel, 'report');
    const target = this.deps.officeA() === 'docx' ? this.deps.pathA : this.deps.pathB;
    const other = target === this.deps.pathA ? this.deps.pathB : this.deps.pathA;
    try {
      let report = await docxRevisionReport(target);
      // 双侧均 docx 且仅另一侧含修订：首取为空回取另一侧（不能恒读 A 侧，
      // 否则「无修订记录」与「任一侧含修订」点亮的徽标/按钮自相矛盾）
      if (!report.records.length && this.deps.officeA() === 'docx' && this.deps.officeB() === 'docx' && other !== target) {
        const alt = await docxRevisionReport(other);
        if (this.deps.destroyed() || panel !== this.listPanel) return;
        if (alt.records.length) report = alt;
      }
      if (this.deps.destroyed() || panel !== this.listPanel) return;
      panel.textContent = '';
      const headEl = mk('div', 'cmp-list-head');
      headEl.appendChild(mk('span', '', t('cmp.revisionMode')));
      headEl.appendChild(closeBtn);
      panel.appendChild(headEl);
      if (!report.records.length) {
        panel.appendChild(mk('div', 'cmp-list-empty', t('cmp.revisionEmpty')));
        return;
      }
      const body = mk('div', 'cmp-list-body');
      for (const r of report.records as DocxRevisionRecord[]) {
        const row = mk('div', `cmp-list-row rev-${r.kind}`);
        row.appendChild(mk('span', 'cmp-list-ref', r.kind === 'ins' ? t('cmp.revIns') : t('cmp.revDel')));
        row.appendChild(mk('span', 'cmp-list-val', r.author || '-'));
        row.appendChild(mk('span', 'cmp-list-val', (r.date || '').replace('T', ' ').slice(0, 19)));
        row.appendChild(mk('span', 'cmp-list-val rev-text', r.text || '∅'));
        body.appendChild(row);
      }
      panel.appendChild(body);
    } catch (err) {
      if (this.deps.destroyed() || panel !== this.listPanel) return;
      // 只替换内容区：头部（含关闭按钮 / 键列输入）保留，用户仍能在面板内收起
      this.replaceWithMessage(panel, 'cmp-list-empty', tf('cmp.detailFail', errorText(err)));
    }
  }
}
