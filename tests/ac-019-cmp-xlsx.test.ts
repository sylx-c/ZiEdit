// @vitest-environment jsdom
import { required } from './required';
import { readGlobalStyles } from './styles-source';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../src/common/ipc', () => ({
  compareOpen: vi.fn(),
  compareDetail: vi.fn(async () => [[], []]),
  compareSearch: vi.fn(async () => ({ matches: [], truncated: false })),
  textLines: vi.fn(async () => []),
  fileStat: vi.fn(async () => ({ modifiedMs: 0, len: 0 })),
  xlsxOpen: vi.fn(async () => ({ sheets: [] })),
  xlsxDiff: vi.fn(async () => ({ diffs: [] })),
  xlsxRecords: vi.fn(async () => ({ records: [], total: 0 })),
  docxRevisionReport: vi.fn(async () => ({ records: [], total: 0, truncated: false })),
}));
vi.mock('../src/shell/chrome', () => ({ overlayDialog: () => document.createElement('div') }));
vi.mock('../src/shell/panels', () => ({ normalizeSaveDialog: vi.fn(), encodeConvertDialog: vi.fn() }));

import { CompareView } from '../src/compare-view/view';
import { DuoPanel } from '../src/compare-view/duo-panel';
import { compareOpen, xlsxDiff, xlsxOpen, xlsxRecords, type XlsxOpenResult, type XlsxRecordsResult } from '../src/common/ipc';
import { errorText, t } from '../src/common/i18n';
import { yieldToBrowser } from '../src/common/yield';
const appCss = readGlobalStyles();
/** 双表行高（面板内常量）：窗口与坐标换算用 */
const ROW_H = 24;

/** 应用样式表（真实 styles.css）的顶层样式规则：按选择器文本取声明。 */
function appStyleRules(): CSSStyleRule[] {
  const style = document.createElement('style');
  style.textContent = appCss;
  document.head.append(style);
  try {
    return [...required(style.sheet).cssRules].filter((rule): rule is CSSStyleRule => rule.type === CSSRule.STYLE_RULE);
  } finally {
    style.remove();
  }
}

let host: HTMLElement;
beforeEach(() => {
  vi.clearAllMocks();
  host = document.createElement('div');
  document.body.append(host);
});
afterEach(() => host.remove());

async function mount(width: number, preset = false): Promise<CompareView> {
  Object.defineProperty(host, 'clientWidth', { value: width, configurable: true });
  if (!preset) vi.mocked(compareOpen).mockResolvedValue({
    binary: false,
    inputState: { aMtimeMs: 0, aSize: 0, bMtimeMs: 0, bSize: 0 },
    blocks: [{ kind: 'replace', aStart: 1, aEnd: 1, bStart: 1, bEnd: 1 }],
    metaA: { path: 'C:/a.xlsx', encoding: 'UTF-8', bom: '', eol: 'LF', lines: 1, len: 1 },
    metaB: { path: 'C:/b.xlsx', encoding: 'UTF-8', bom: '', eol: 'LF', lines: 1, len: 1 },
    encMarksA: [], encMarksB: [], degraded: false, revisions: false,
  } as never);
  const view = new CompareView(host, 'C:/a.xlsx', 'C:/b.xlsx', { onClose: vi.fn(), onStatus: vi.fn(), flash: vi.fn() });
  await yieldToBrowser();
  return view;
}

/** 工作簿对（差异清单入口点亮）；revisions 为真时头部另有「按修订对比」入口。先设好再 `mount(宽, true)`。 */
function mockPair(revisions = false, officeB: 'xlsx' | 'docx' = 'xlsx'): void {
  vi.mocked(compareOpen).mockResolvedValue({
    binary: false,
    inputState: { aMtimeMs: 0, aSize: 0, bMtimeMs: 0, bSize: 0 },
    blocks: [],
    metaA: { path: 'C:/a.xlsx', encoding: 'UTF-8', bom: '', eol: 'LF', lines: 1, len: 1 },
    metaB: { path: 'C:/b.xlsx', encoding: 'UTF-8', bom: '', eol: 'LF', lines: 1, len: 1 },
    encMarksA: [], encMarksB: [], degraded: false, revisions, officeA: 'xlsx', officeB,
  } as never);
}

describe('工作簿对比停靠', () => {
  it('宽窗口让出 360px，窄窗口恢复全宽', async () => {
    const view = await mount(1200);
    view.setDiffListDocked(true);
    expect(host.style.getPropertyValue('--cmp-dock')).toBe('360px');
    expect(host.querySelector('.cmp-dock')).toBeTruthy();
    Object.defineProperty(host, 'clientWidth', { value: 700 });
    window.dispatchEvent(new Event('resize'));
    expect(host.style.getPropertyValue('--cmp-dock')).toBe('0px');
    expect(host.querySelector('.cmp-list')).toBeTruthy();
    view.destroy();
  });

  it('停靠清单可聚焦，showSheet 记住目标表', async () => {
    const view = await mount(1200);
    view.setDiffListDocked(true);
    const dock = required(host.querySelector<HTMLElement>('.cmp-dock'));
    expect(dock.tabIndex).toBeGreaterThanOrEqual(0);
    view.showSheet(2);
    expect(view.activeSheet()).toBe(2);
    view.destroy();
  });

  it('差异清单条目可用键盘触发', async () => {
    vi.mocked(compareOpen).mockResolvedValue({
      binary: false,
      inputState: { aMtimeMs: 0, aSize: 0, bMtimeMs: 0, bSize: 0 },
      blocks: [],
      metaA: { path: 'C:/a.xlsx', encoding: 'UTF-8', bom: '', eol: 'LF', lines: 1, len: 1 },
      metaB: { path: 'C:/b.xlsx', encoding: 'UTF-8', bom: '', eol: 'LF', lines: 1, len: 1 },
      encMarksA: [], encMarksB: [], degraded: false, revisions: false,
      officeA: 'xlsx', officeB: 'xlsx',
    } as never);
    vi.mocked(xlsxDiff).mockResolvedValue({
      diffs: [{ kind: 'cell', sheet: 'Sheet1', row: 2, col: 0, before: 'a', after: 'b' }],
      groups: [['Sheet1', 1]],
    } as never);
    const view = new CompareView(host, 'C:/a.xlsx', 'C:/b.xlsx', { onClose: vi.fn(), onStatus: vi.fn(), flash: vi.fn() });
    await yieldToBrowser();
    const button = [...host.querySelectorAll('button')].find(item => item.textContent === t('cmp.diffList'));
    button?.click();
    await yieldToBrowser();
    const row = required(host.querySelector<HTMLElement>('.cmp-list-row.cmp-jump'));
    expect(row.tabIndex).toBe(0);
    expect(row.getAttribute('role')).toBe('button');
    row.focus();
    const key = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
    row.dispatchEvent(key);
    expect(key.defaultPrevented).toBe(true);
    view.destroy();
  });

  it('差异清单按钮随面板开合刷新按下态', async () => {
    mockPair();
    vi.mocked(xlsxDiff).mockResolvedValue({ diffs: [], groups: [] } as never);
    const view = new CompareView(host, 'C:/a.xlsx', 'C:/b.xlsx', { onClose: vi.fn(), onStatus: vi.fn(), flash: vi.fn() });
    await yieldToBrowser();
    const button = required([...host.querySelectorAll('button')].find(item => item.textContent === t('cmp.diffList')));
    expect(button.classList.contains('on')).toBe(false);
    button.click();
    expect(button.classList.contains('on')).toBe(true);
    button.click();
    expect(button.classList.contains('on')).toBe(false);
    view.setDiffListDocked(true);
    expect(button.classList.contains('on')).toBe(true);
    expect(host.querySelector('.cmp-list')).toBeTruthy();
    view.destroy();
  });

  it('清单开着时宿主自己变宽（没有窗口 resize）：尺寸观察把它从浮动转回停靠；清单换成修订报告后改盯新面板，收起后观察全部撤掉', async () => {
    // 可控的尺寸观察替身：记下每个观察器的回调、目标与是否已断开（jsdom 没有布局，尺寸变化要由用例触发）
    type Watcher = { callback: ResizeObserverCallback; targets: Element[]; disconnected: boolean };
    const watchers: Watcher[] = [];
    vi.stubGlobal('ResizeObserver', class {
      private readonly entry: Watcher;
      constructor(callback: ResizeObserverCallback) {
        this.entry = { callback, targets: [], disconnected: false };
        watchers.push(this.entry);
      }
      observe(target: Element): void { this.entry.targets.push(target); }
      unobserve(): void {}
      disconnect(): void { this.entry.disconnected = true; }
    });
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback): number => { callback(0); return 0; });
    try {
      mockPair(true, 'docx'); // 工作簿对文档：清单与「按修订对比」两个入口都在
      vi.mocked(xlsxDiff).mockResolvedValue({ diffs: [], groups: [] } as never);
      const view = await mount(700, true); // 放不下「面板 360px + 最小正文 480px」：清单浮动
      const button = required([...host.querySelectorAll('button')].find(item => item.textContent === t('cmp.diffList')));
      view.setDiffListDocked(true);
      await yieldToBrowser();
      const list = required(host.querySelector<HTMLElement>('.cmp-list'));
      expect(list.classList.contains('cmp-dock')).toBe(false);
      const live = (): Watcher[] => watchers.filter(item => !item.disconnected);
      expect(live().some(item => item.targets.includes(host) && item.targets.includes(list)), '面板打开期间一直观察宿主与当前面板').toBe(true);
      // 宿主变宽：只触发尺寸观察回调，不派发窗口 resize
      Object.defineProperty(host, 'clientWidth', { value: 1200, configurable: true });
      required(live().find(item => item.targets.includes(host))).callback([], {} as ResizeObserver);
      expect(list.classList.contains('cmp-dock')).toBe(true);
      // 从清单切到修订报告：旧观察器断开，新观察器只盯新面板与宿主
      required([...host.querySelectorAll('button')].find(item => item.textContent === t('cmp.revisionMode'))).click();
      await yieldToBrowser();
      const report = required(host.querySelector<HTMLElement>('.cmp-list'));
      expect(report).not.toBe(list);
      expect(host.contains(list)).toBe(false);
      const watching = live().filter(item => item.targets.includes(report));
      expect(watching).toHaveLength(1);
      expect(watching[0].targets).toContain(host);
      // 面板开着（不论清单还是报告）工具栏清单按钮都点亮；收起后熄灭、观察全部撤掉
      expect(button.classList.contains('on')).toBe(true);
      view.setDiffListDocked(false);
      expect(host.querySelector('.cmp-list')).toBeNull();
      expect(button.classList.contains('on')).toBe(false);
      expect(live().some(item => item.targets.includes(host))).toBe(false);
      view.destroy();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('键列连改两次、较早的请求晚到才失败：失败不得盖掉较新的成功结果；面板内关闭与工具栏按钮同步，让位归零', async () => {
    mockPair();
    vi.mocked(xlsxDiff).mockResolvedValue({
      diffs: [{ kind: 'cell', sheet: 'Sheet1', row: 2, col: 0, before: 'a', after: 'b' }],
      groups: [['Sheet1', 1]],
    } as never);
    const view = await mount(1200, true);
    const button = required([...host.querySelectorAll('button')].find(item => item.textContent === t('cmp.diffList')));
    view.setDiffListDocked(true);
    await yieldToBrowser();
    expect(button.classList.contains('on')).toBe(true);
    const keyInput = required(host.querySelector<HTMLInputElement>('.cmp-list-key input'));
    expect(keyInput, '首次装载成功：头部带键列输入').toBeTruthy();
    const older = Promise.withResolvers<Awaited<ReturnType<typeof xlsxDiff>>>();
    vi.mocked(xlsxDiff)
      .mockImplementationOnce(() => older.promise)
      .mockResolvedValueOnce({ diffs: [{ kind: 'cell', sheet: 'Sheet1', row: 5, col: 0, before: '旧值', after: '新值' }], groups: [['Sheet1', 1]] } as never);
    keyInput.value = '2';
    keyInput.dispatchEvent(new Event('change'));
    await yieldToBrowser();
    keyInput.value = '3';
    keyInput.dispatchEvent(new Event('change'));
    await yieldToBrowser();
    const panel = required(host.querySelector<HTMLElement>('.cmp-list'));
    expect(panel.textContent).toContain('新值');
    // 较早那次装载这时才失败：较新的结果在场，不得被换成旧错误
    older.reject(new Error('XLSX_DIFF_LIMIT:20000'));
    await yieldToBrowser();
    expect(panel.textContent).not.toContain(errorText(new Error('XLSX_DIFF_LIMIT:20000')));
    expect(panel.textContent).toContain('新值');
    expect(panel.querySelector('.cmp-list-key input'), '键列输入仍在场').toBeTruthy();
    // 面板内的关闭按钮：面板收起、让位归零、工具栏按钮熄灭
    required([...panel.querySelectorAll('button')].find(b => b.textContent === t('common.close'))).click();
    expect(host.querySelector('.cmp-list')).toBeNull();
    expect(host.style.getPropertyValue('--cmp-dock')).toBe('0px');
    expect(button.classList.contains('on')).toBe(false);
    view.destroy();
  });

  it('showSheet 会切换已打开的双表对照', async () => {
    vi.mocked(compareOpen).mockResolvedValue({
      binary: false,
      inputState: { aMtimeMs: 0, aSize: 0, bMtimeMs: 0, bSize: 0 },
      blocks: [],
      metaA: { path: 'C:/a.xlsx', encoding: 'UTF-8', bom: '', eol: 'LF', lines: 1, len: 1 },
      metaB: { path: 'C:/b.xlsx', encoding: 'UTF-8', bom: '', eol: 'LF', lines: 1, len: 1 },
      encMarksA: [], encMarksB: [], degraded: false, revisions: false,
      officeA: 'xlsx', officeB: 'xlsx',
    } as never);
    vi.mocked(xlsxOpen).mockResolvedValue({ sheets: [{ name: 'One', rows: 1 }, { name: 'Two', rows: 1 }] } as never);
    vi.mocked(xlsxDiff).mockResolvedValue({ diffs: [], groups: [] } as never);
    const view = new CompareView(host, 'C:/a.xlsx', 'C:/b.xlsx', { onClose: vi.fn(), onStatus: vi.fn(), flash: vi.fn() });
    await yieldToBrowser();
    [...host.querySelectorAll('button')].find(item => item.textContent === t('cmp.diffList'))?.click();
    await yieldToBrowser();
    [...host.querySelectorAll('button')].find(item => item.textContent === t('cmp.duo'))?.click();
    await yieldToBrowser();
    view.showSheet(1);
    await yieldToBrowser();
    expect(host.querySelector('.cmp-duo-sheet.on')?.textContent).toContain('Two');
    view.destroy();
  });

  it('差异清单装载失败（含键列改动后的重新装载）：只替换内容区，头部与关闭按钮保留，面板可收起且让位归零', async () => {
    mockPair();
    vi.mocked(xlsxDiff).mockResolvedValue({
      diffs: [{ kind: 'cell', sheet: 'Sheet1', row: 2, col: 0, before: 'a', after: 'b' }],
      groups: [['Sheet1', 1]],
    } as never);
    const view = await mount(1200, true);
    view.setDiffListDocked(true);
    await yieldToBrowser();
    const keyInput = required(host.querySelector<HTMLInputElement>('.cmp-list-key input'));
    expect(keyInput, '首次装载成功：头部带键列输入').toBeTruthy();
    // 键列改动后的重新装载失败：不能连头部一起清掉
    vi.mocked(xlsxDiff).mockRejectedValue(new Error('XLSX_DIFF_LIMIT:20000'));
    keyInput.value = '2';
    keyInput.dispatchEvent(new Event('change'));
    await yieldToBrowser();
    const panel = required(host.querySelector<HTMLElement>('.cmp-list'));
    expect(panel.textContent).toContain(errorText(new Error('XLSX_DIFF_LIMIT:20000')));
    expect(panel.querySelector('.cmp-list-key input'), '键列输入仍在场').toBeTruthy();
    const close = required([...panel.querySelectorAll('button')].find(b => b.textContent === t('common.close')));
    expect(close, '关闭按钮仍在场').toBeTruthy();
    close.click();
    expect(host.querySelector('.cmp-list')).toBeNull();
    expect(host.style.getPropertyValue('--cmp-dock')).toBe('0px');
    view.destroy();
  });

  it('停靠让位取清单面板的实测边框盒宽：宿主比视口宽时不再按宿主宽估算，清单左缘与双表右缘相接不重叠', async () => {
    const view = await mount(900);
    const innerWidth = Object.getOwnPropertyDescriptor(window, 'innerWidth');
    // 视口 800px：CSS 面板宽 min(360px,42vw) = 336px；面板实测边框盒 340px；宿主 900px（按宿主宽估算会得到 360px）
    Object.defineProperty(window, 'innerWidth', { value: 800, configurable: true });
    try {
      view.setDiffListDocked(true);
      const panel = required(host.querySelector<HTMLElement>('.cmp-list'));
      expect(panel.classList.contains('cmp-dock')).toBe(true);
      // 量不到面板宽度时（未布局）按视口宽回落估算，与 CSS 面板宽同式
      expect(host.style.getPropertyValue('--cmp-dock')).toBe('336px');
      // 面板尺寸变化（含首次量到实际宽度）后重算让位：实测值优先
      Object.defineProperty(panel, 'offsetWidth', { value: 340, configurable: true });
      window.dispatchEvent(new Event('resize'));
      expect(host.style.getPropertyValue('--cmp-dock')).toBe('340px');

      // 几何：清单贴右缘、双表让出 --cmp-dock——清单左缘 = 宿主宽 - 面板宽，双表右缘 = 宿主宽 - 让位宽
      const rules = appStyleRules();
      const decl = (selector: string, prop: string): string => {
        const rule = rules.filter(item => item.selectorText === selector).at(-1);
        expect(rule, selector).toBeTruthy();
        return required(rule).style.getPropertyValue(prop);
      };
      expect(decl('.cmp-list.cmp-dock', 'right')).toBe('0px');
      expect(decl('.cmp-list.cmp-dock', 'width')).toMatch(/^min\(360px,\s*42vw\)$/);
      expect(decl('.cmp-duo', 'inset')).toBe('var(--cmp-top,89px) var(--cmp-dock,0px) 0 0');
      const hostWidth = 900;
      const panelWidth = 340;
      const listLeft = hostWidth - panelWidth;
      const duoRight = hostWidth - Number.parseFloat(host.style.getPropertyValue('--cmp-dock'));
      expect(duoRight).toBe(listLeft);

      // 关闭归零；销毁移除让位变量，同一宿主上的新实例不沿用旧让位
      view.destroy();
      expect(host.style.getPropertyValue('--cmp-dock')).toBe('');
      const next = await mount(900);
      // 新实例未开面板：不沿用旧让位（变量已移除或归零，CSS 缺省 0px）
      expect(['', '0px']).toContain(host.style.getPropertyValue('--cmp-dock'));
      next.destroy();
    } finally {
      if (innerWidth) Object.defineProperty(window, 'innerWidth', innerWidth);
    }
  });
});

describe('双表对照长表滚动与并排停靠', () => {
  /** 500 行 × 25 列双表：按请求区间返回对应行，行内文本可校验补取是否真实生效 */
  function mockRecords(total = 500): void {
    const cells = (n: number): string[] => Array.from({ length: 25 }, (_v, i) => `R${n}C${i}`);
    vi.mocked(xlsxRecords).mockImplementation(async (_path, _sheet, from, to) => {
      const records: Array<{ no: number; cells: string[] }> = [];
      for (let n = Math.max(1, from as number); n <= Math.min(total, to as number); n++) {
        records.push({ no: n, cells: cells(n) });
      }
      return { records, total } as never;
    });
  }
  async function mountDuo(diffRow = 2): Promise<CompareView> {
    vi.mocked(compareOpen).mockResolvedValue({
      binary: false,
      inputState: { aMtimeMs: 0, aSize: 0, bMtimeMs: 0, bSize: 0 },
      blocks: [],
      metaA: { path: 'C:/a.xlsx', encoding: 'UTF-8', bom: '', eol: 'LF', lines: 1, len: 1 },
      metaB: { path: 'C:/b.xlsx', encoding: 'UTF-8', bom: '', eol: 'LF', lines: 1, len: 1 },
      encMarksA: [], encMarksB: [], degraded: false, revisions: false,
      officeA: 'xlsx', officeB: 'xlsx',
    } as never);
    vi.mocked(xlsxOpen).mockResolvedValue({ sheets: [{ name: 'Sheet1', rows: 500 }] } as never);
    vi.mocked(xlsxDiff).mockResolvedValue({
      diffs: [{ kind: 'cell', sheet: 'Sheet1', row: diffRow, col: 2, before: '旧', after: '新' }],
      groups: [['Sheet1', 1]],
    } as never);
    mockRecords();
    const view = new CompareView(host, 'C:/a.xlsx', 'C:/b.xlsx', { onClose: vi.fn(), onStatus: vi.fn(), flash: vi.fn() });
    await yieldToBrowser();
    required([...host.querySelectorAll('button')].find(item => item.textContent === t('cmp.diffList'))).click();
    await yieldToBrowser();
    required([...host.querySelectorAll('button')].find(item => item.textContent === t('cmp.duo'))).click();
    // 等双表首屏真实数据落 DOM
    await vi.waitFor(() => expect(host.querySelector('.cmp-duo-cell')?.textContent).toBe('R1C0'));
    return view;
  }

  it('500 行 × 25 列：总高按两侧较大行数撑出，列头在滚动容器内 sticky 且列数与数据列一致', async () => {
    const view = await mountDuo();
    const sizers = [...host.querySelectorAll<HTMLElement>('.cmp-duo-sizer')];
    expect(sizers.length).toBe(2);
    // Math.max(totalA, totalB) * rowH = 500 × 24
    for (const sizer of sizers) expect(sizer.style.height).toBe('12000px');
    // 列头已迁入滚动容器（sticky 顶置），列数 = 行号角 + 25 数据列
    const heads = [...host.querySelectorAll<HTMLElement>('.cmp-duo-scroll .cmp-duo-colhead')];
    expect(heads.length).toBe(2);
    for (const head of heads) expect(head.children.length).toBe(26);
    // 记下列头首个子节点（行号角），滚动后比对身份：重建过 replaceChildren 就会换成新节点
    const corners = heads.map(head => head.querySelector('.cmp-duo-corner'));
    // 滚动重绘不重建列头（仅列数变化时重建）：滚到远处行号正确、列头原样
    const scroller = required(host.querySelector<HTMLElement>('.cmp-duo-scroll'));
    scroller.scrollTop = 300 * 24;
    scroller.dispatchEvent(new Event('scroll'));
    // 等第 301 行真实渲染
    await vi.waitFor(() => expect([...host.querySelectorAll('.cmp-duo-no')].map(el => el.textContent)).toContain('301'));
    const nos = [...host.querySelectorAll('.cmp-duo-no')].map(el => el.textContent);
    expect(nos).toContain('301');
    for (const [i, head] of heads.entries()) {
      expect(host.contains(head) && head.children.length === 26).toBe(true);
      expect(head.firstElementChild === corners[i]).toBe(true);
    }
    view.destroy();
  });

  it('滚动到远处行：补取请求落在目标行区间，目标行内容真实渲染（固定回第 1 行的假实现会挂）', async () => {
    const view = await mountDuo();
    vi.mocked(xlsxRecords).mockClear();
    const scroller = required(host.querySelector<HTMLElement>('.cmp-duo-scroll'));
    scroller.scrollTop = 300 * 24;
    scroller.dispatchEvent(new Event('scroll'));
    // 等第 301 行的补取内容真实渲染
    await vi.waitFor(() => {
      const row = [...host.querySelectorAll('.cmp-duo-row')]
        .find(r => r.querySelector('.cmp-duo-no')?.textContent === '301');
      expect(row?.querySelector('.cmp-duo-cell')?.textContent).toBe('R301C0');
    });
    // 补取请求区间必须覆盖第 301 行（无论请求是什么都固定返回第 1 行的实现无法通过）
    const ranges = vi.mocked(xlsxRecords).mock.calls.map(([, , from, to]) => [from, to]);
    expect(ranges.some(([from, to]) => (from as number) <= 301 && (to as number) >= 301)).toBe(true);
    // 目标行内容来自补取响应，而不是恰好缓存的首行
    const row301 = [...host.querySelectorAll('.cmp-duo-row')]
      .find(r => r.querySelector('.cmp-duo-no')?.textContent === '301');
    expect(row301, '第 301 行应在补取后真实渲染').toBeTruthy();
    expect(required(row301).querySelector('.cmp-duo-cell')?.textContent).toBe('R301C0');
    view.destroy();
  });

  it('双表对照与停靠差异清单并排：点击清单条目经真实点击接线定位到首屏之外的目标行并高亮目标格', async () => {
    Object.defineProperty(host, 'clientWidth', { value: 1200, configurable: true });
    const view = await mountDuo(400); // 差异在第 400 行第 3 列：首屏渲染窗口之外
    view.setDiffListDocked(true);
    expect(host.style.getPropertyValue('--cmp-dock')).toBe('360px');
    // 差异清单与双表对照同时在场：真并排由 CSS（--cmp-dock 让位 + duo 层级低于清单）保证
    expect(host.querySelector('.cmp-list.cmp-dock')).toBeTruthy();
    expect(host.querySelector('.cmp-duo')).toBeTruthy();
    // 定位之前第 400 行不在页面上（只有首屏窗口）：条目的点击接线真的触发了定位才算数
    expect([...host.querySelectorAll('.cmp-duo-no')].map(el => el.textContent)).not.toContain('400');
    required(host.querySelector<HTMLElement>('.cmp-list-row.cmp-jump')).click();
    // 等第 400 行及两侧目标格真实渲染
    await vi.waitFor(() => expect([...host.querySelectorAll('.cmp-duo-cell-hit')].map(h => h.textContent)).toEqual(['R400C2', 'R400C2']));
    expect([...host.querySelectorAll('.cmp-duo-no')].map(el => el.textContent)).toContain('400');
    // 目标格两侧同坐标命中；纵向滚到目标行上方留 40px
    expect([...host.querySelectorAll<HTMLElement>('.cmp-duo-cell-hit')].map(h => h.textContent)).toEqual(['R400C2', 'R400C2']);
    expect(required(host.querySelector<HTMLElement>('.cmp-duo-scroll')).scrollTop).toBe((400 - 1) * ROW_H - 40);
    view.destroy();
  });

  it('列头不是滚动容器：角格 sticky 以 .cmp-duo-scroll 为准，列头格与数据格同宽（横滚后角格、行号、同一数据列对齐）', () => {
    const rules = appStyleRules();
    const decl = (selector: string, prop: string): string => {
      const rule = rules.filter(item => item.selectorText === selector).at(-1);
      expect(rule, selector).toBeTruthy();
      return required(rule).style.getPropertyValue(prop);
    };
    // 滚动容器只有 .cmp-duo-scroll；列头自带 overflow 会让自己成为角格最近的滚动容器，横滚时角格随列头移走
    expect(decl('.cmp-duo-scroll', 'overflow')).toBe('auto');
    expect(decl('.cmp-duo-colhead', 'overflow')).toBe('');
    expect(decl('.cmp-duo-colhead', 'position')).toBe('sticky');
    expect(decl('.cmp-duo-corner', 'position')).toBe('sticky');
    expect(decl('.cmp-duo-corner', 'left')).toMatch(/^0(px)?$/);
    // 数据行号同样 sticky 在左：横滚后行号列不动、与角格同一条左缘
    expect(decl('.cmp-duo-no', 'position')).toBe('sticky');
    expect(decl('.cmp-duo-no', 'left')).toMatch(/^0(px)?$/);
    // 角格与行号同宽、列字母格与数据格同宽：同一横坐标
    expect(decl('.cmp-duo-corner', 'flex')).toBe(decl('.cmp-duo-no', 'flex'));
    expect(decl('.cmp-duo-col', 'flex')).toBe(decl('.cmp-duo-cell', 'flex'));
  });
});

describe('双表面板：取数顺序、缓存上限与定位（经可注入的取数与缓存容量观察 DOM 与请求）', () => {
  /** 直接驱动双表面板：取数替身按侧别与区间返回真实行（`A401C2` / `B401C2`），缓存容量可调
   *  （生产缺省单侧 2 万行）。断言全部落在 DOM 与请求上。 */
  function duo(
    totals: { A: number; B: number },
    options: { cacheCap?: number; diffs?: Array<[string, number, number]> } = {},
  ) {
    const panelHost = document.createElement('div');
    document.body.append(panelHost);
    const diffIndex = new Map<string, Map<number, Set<number>>>();
    for (const [sheet, row, col] of options.diffs ?? []) {
      const rows = diffIndex.get(sheet) ?? new Map<number, Set<number>>();
      diffIndex.set(sheet, rows);
      const cols = rows.get(row) ?? new Set<number>();
      rows.set(row, cols);
      cols.add(col);
    }
    const fetchRecords = vi.fn(async (path: string, _sheet: number, from: number, to: number): Promise<XlsxRecordsResult> => {
      const side = path === 'C:/a.xlsx' ? 'A' : 'B';
      const records = [];
      for (let n = Math.max(1, from); n <= Math.min(totals[side], to); n++) {
        records.push({ no: n, cells: Array.from({ length: 4 }, (_v, c) => `${side}${n}C${c}`) });
      }
      return { records, total: totals[side] };
    });
    const panel = new DuoPanel(
      {
        host: panelHost, pathA: 'C:/a.xlsx', pathB: 'C:/b.xlsx', destroyed: () => false,
        diffIndex: () => diffIndex, sheetChoice: () => null,
      },
      { fetchRecords, cacheCap: options.cacheCap },
    );
    return { host: panelHost, panel, fetchRecords };
  }
  /** 可视区容得下的行数（jsdom 无布局：直接给滚动容器的 clientHeight） */
  function viewport(panelHost: HTMLElement, rows: number): void {
    panelHost.querySelectorAll<HTMLElement>('.cmp-duo-scroll').forEach(s => {
      Object.defineProperty(s, 'clientHeight', { value: rows * ROW_H, configurable: true });
    });
  }
  /** 两侧滚到以 firstRow 打头的窗口 */
  function scrollTo(panelHost: HTMLElement, firstRow: number): void {
    panelHost.querySelectorAll<HTMLElement>('.cmp-duo-scroll').forEach(s => {
      s.scrollTop = (firstRow - 1) * ROW_H;
      s.dispatchEvent(new Event('scroll'));
    });
  }
  /** 某侧某行的格文本（该行不在当前渲染窗口时为 null） */
  function rowCells(panelHost: HTMLElement, side: 'A' | 'B', row: number): string[] | null {
    const scroller = panelHost.querySelectorAll<HTMLElement>('.cmp-duo-side')[side === 'A' ? 0 : 1];
    const el = [...scroller.querySelectorAll<HTMLElement>('.cmp-duo-row')]
      .find(r => r.querySelector('.cmp-duo-no')?.textContent === String(row));
    return el ? [...el.querySelectorAll('.cmp-duo-cell')].map(c => c.textContent ?? '') : null;
  }
  type Fetch = ReturnType<typeof duo>['fetchRecords'];
  /** 取数请求：[路径, sheet 序号, 起, 止] */
  const requests = (fetchRecords: Fetch): Array<[string, number, number, number]> =>
    fetchRecords.mock.calls.map(call => [call[0], call[1], call[2], call[3]]);
  const sheet = (name: string, rows: number): XlsxOpenResult => ({ sheets: [{ name, rows }], truncated: false });

  beforeEach(() => {
    vi.mocked(xlsxOpen).mockResolvedValue(sheet('Sheet1', 500));
  });

  it('两侧行数不等：总高按较大行数撑出，短侧也能滚到与长侧一致的终点', async () => {
    const { host: panelHost, panel } = duo({ A: 500, B: 800 });
    panel.toggleDuo();
    await yieldToBrowser();
    expect([...panelHost.querySelectorAll<HTMLElement>('.cmp-duo-sizer')].map(s => s.style.height))
      .toEqual(['19200px', '19200px']);
    panel.destroy();
  });

  it('定位远处目标：目标行坐标、两侧横向滚动位置与命中格正确，窗口补取引起的整窗重绘不冲掉命中', async () => {
    vi.mocked(xlsxOpen).mockResolvedValue(sheet('Sheet1', 500));
    const { host: panelHost, panel, fetchRecords } = duo({ A: 500, B: 500 }, { diffs: [['Sheet1', 400, 2]] });
    // 列格横坐标：行号 44px + 每列 84px（与样式同宽）；jsdom 无布局，按格在行内的序号给出
    const proto = HTMLElement.prototype;
    const prior = Object.getOwnPropertyDescriptor(proto, 'offsetLeft');
    Object.defineProperty(proto, 'offsetLeft', {
      configurable: true,
      get() {
        if (!this.classList?.contains('cmp-duo-cell')) return 0;
        return 44 + 84 * ([...(this.parentElement?.children ?? [])].indexOf(this) - 1);
      },
    });
    try {
      panel.toggleDuo();
      await yieldToBrowser();
      viewport(panelHost, 10);
      await panel.duoLocate('Sheet1', 400, 2);
      await yieldToBrowser();
      // 目标行数据来自为它补取的窗口，两侧各取一次且区间覆盖第 400 行
      const covering = requests(fetchRecords).filter(([, , from, to]) => from <= 400 && to >= 400);
      expect([...new Set(covering.map(([path]) => path))]).toEqual(['C:/a.xlsx', 'C:/b.xlsx']);
      expect(rowCells(panelHost, 'A', 400)).toEqual(['A400C0', 'A400C1', 'A400C2', 'A400C3']);
      expect(rowCells(panelHost, 'B', 400)?.[2]).toBe('B400C2');
      // 目标行的纵向坐标 = 行号对应的绝对位置（体平移 + 行内 top）
      const sideA = panelHost.querySelectorAll<HTMLElement>('.cmp-duo-side')[0];
      const translateY = Number.parseFloat(required(required(/translateY\(([-\d.]+)px\)/.exec(required(sideA.querySelector<HTMLElement>('.cmp-duo-rows')).style.transform))[1]));
      const rowEl = required([...sideA.querySelectorAll<HTMLElement>('.cmp-duo-row')]
        .find(r => r.querySelector('.cmp-duo-no')?.textContent === '400'));
      expect(translateY + Number.parseFloat(rowEl.style.top)).toBe((400 - 1) * ROW_H);
      // 横向：目标格滚进可视区（留 48px 余量），两侧同步
      expect([...panelHost.querySelectorAll<HTMLElement>('.cmp-duo-scroll')].map(s => s.scrollLeft))
        .toEqual([44 + 84 * 2 - 48, 44 + 84 * 2 - 48]);
      // 命中格在两侧同坐标；相邻行（398、399）的窗口补取晚于定位完成，它触发的整窗重绘不得冲掉命中
      expect(rowCells(panelHost, 'A', 398)?.[0]).toBe('A398C0');
      expect([...panelHost.querySelectorAll('.cmp-duo-cell-hit')].map(h => h.textContent)).toEqual(['A400C2', 'B400C2']);
      panel.destroy();
    } finally {
      if (prior) Object.defineProperty(proto, 'offsetLeft', prior);
      else delete (proto as unknown as { offsetLeft?: number }).offsetLeft;
    }
  });

  it('单侧行缓存有硬上限：超额时按离当前可视窗口的距离逐出，不看插入先后——回看紧邻的旧窗口不必重新取数', async () => {
    vi.mocked(xlsxOpen).mockResolvedValue(sheet('Sheet1', 300));
    const { host: panelHost, panel, fetchRecords } = duo({ A: 300, B: 300 }, { cacheCap: 60 });
    panel.toggleDuo();
    await yieldToBrowser();
    viewport(panelHost, 10);
    // 首屏窗口：两侧各取一次，恰好填满 60 行容量
    expect(requests(fetchRecords).map(([, s, from, to]) => [s, from, to])).toEqual([[0, 1, 60], [0, 1, 60]]);
    // 远窗口 200..216：17 个新行写入后超额，离窗口最远的 1..17 被逐出
    scrollTo(panelHost, 200);
    await yieldToBrowser();
    expect(requests(fetchRecords).filter(([, , from, to]) => from <= 200 && to >= 216)).toHaveLength(2);
    // 窗口 61..77：又是 17 个新行、超额 17——逐出的是离它最远的 200..216，而不是更早插入的 18..34
    scrollTo(panelHost, 61);
    await yieldToBrowser();
    expect(requests(fetchRecords).filter(([, , from, to]) => from <= 61 && to >= 77)).toHaveLength(2);
    fetchRecords.mockClear();
    // 回看更早看过的 24..40：整窗都还在（按插入先后逐出会把 24..34 逐掉，这里就得重新取数）
    scrollTo(panelHost, 24);
    await yieldToBrowser();
    expect(requests(fetchRecords)).toHaveLength(0);
    expect(rowCells(panelHost, 'A', 24)?.[0]).toBe('A24C0');
    // 滚回最开头（1..23 已被逐出）：重新取数，取到后真实渲染，且不空转
    scrollTo(panelHost, 1);
    await yieldToBrowser();
    expect(requests(fetchRecords).filter(([, , from, to]) => from <= 1 && to >= 16)).toHaveLength(2);
    expect(rowCells(panelHost, 'A', 1)?.[0]).toBe('A1C0');
    panel.destroy();
  });

  it('单次响应本身超过缓存容量：容量仍是硬上限（以最近渲染的可视窗口为中心保留），窗口补不满时也不空转', async () => {
    const { host: panelHost, panel, fetchRecords } = duo({ A: 500, B: 500 }, { cacheCap: 10 });
    panel.toggleDuo();
    await yieldToBrowser();
    viewport(panelHost, 3); // 可视 3 行：渲染窗口 9 行，不超过容量
    await panel.duoLocate('Sheet1', 400, 2); // 为目标行取 61 行，远超容量 10
    await yieldToBrowser();
    // 目标行真实渲染、命中在场；两侧缓存都不超过容量（逐出的只是离窗口最远的行）
    expect(rowCells(panelHost, 'A', 400)?.[2]).toBe('A400C2');
    expect([...panelHost.querySelectorAll('.cmp-duo-cell-hit')].map(h => h.textContent)).toEqual(['A400C2', 'B400C2']);
    const caches = panel as unknown as { cacheA: Map<number, unknown>; cacheB: Map<number, unknown> };
    expect(Math.max(caches.cacheA.size, caches.cacheB.size)).toBeLessThanOrEqual(10);
    // 补取落定后不再有新的请求（没有「取数 → 逐出 → 再取数」的空转）
    const settled = fetchRecords.mock.calls.length;
    await yieldToBrowser();
    expect(fetchRecords.mock.calls.length).toBe(settled);
    panel.destroy();
  });

  it('命中闪烁 1200ms 后两侧一并消失（命中态不会无限留在面板上）', async () => {
    const { host: panelHost, panel } = duo({ A: 500, B: 500 });
    panel.toggleDuo();
    await yieldToBrowser();
    viewport(panelHost, 10);
    vi.useFakeTimers();
    try {
      await panel.duoLocate('Sheet1', 400, 2);
      expect(panelHost.querySelectorAll('.cmp-duo-cell-hit')).toHaveLength(2);
      await vi.advanceTimersByTimeAsync(1199);
      expect(panelHost.querySelectorAll('.cmp-duo-cell-hit')).toHaveLength(2);
      await vi.advanceTimersByTimeAsync(1);
      expect(panelHost.querySelectorAll('.cmp-duo-cell-hit')).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
    panel.destroy();
  });

  it('同表连续定位两个远格、前一个的取数还在途：后点的目标胜出——迟到的取数不把命中改回先点的格', async () => {
    const { host: panelHost, panel, fetchRecords } = duo({ A: 500, B: 500 });
    panel.toggleDuo();
    await yieldToBrowser();
    viewport(panelHost, 10);
    const gaps = [Promise.withResolvers<XlsxRecordsResult>(), Promise.withResolvers<XlsxRecordsResult>()];
    const immediate = required(fetchRecords.getMockImplementation());
    let held = 0;
    // 两侧为第 400 行起的窗口各挂起一次请求，其余照常应答
    fetchRecords.mockImplementation((...args) => (held < 2 ? gaps[held++].promise : immediate(...args)));
    const first = panel.duoLocate('Sheet1', 400, 2);
    await Promise.resolve();
    const second = panel.duoLocate('Sheet1', 401, 1);
    await Promise.resolve();
    gaps.forEach((gap, side) => {
      gap.resolve({ records: Array.from({ length: 61 }, (_v, i) => ({ no: 400 + i, cells: Array.from({ length: 4 }, (_w, c) => `${side ? 'B' : 'A'}${400 + i}C${c}`) })), total: 500 });
    });
    await Promise.all([first, second]);
    await yieldToBrowser();
    expect([...panelHost.querySelectorAll('.cmp-duo-cell-hit')].map(h => h.textContent)).toEqual(['A401C1', 'B401C1']);
    panel.destroy();
  });

  it('定位途中切了表：较早的定位不再落命中（不借新表的代次把命中打到旧坐标上）', async () => {
    vi.mocked(xlsxOpen).mockResolvedValue({ ...sheet('Sheet1', 500), sheets: [{ name: 'Sheet1', rows: 500 }, { name: 'Two', rows: 500 }] });
    const { host: panelHost, panel } = duo({ A: 500, B: 500 });
    panel.toggleDuo();
    await yieldToBrowser();
    viewport(panelHost, 10);
    // 「Two」的元数据请求挂起：定位到另一张表要先等它
    const meta = Promise.withResolvers<XlsxOpenResult>();
    vi.mocked(xlsxOpen).mockImplementation(() => meta.promise);
    const locating = panel.duoLocate('Two', 400, 2);
    await Promise.resolve();
    // 等待期间在面板里又选了同一张表：这次切表让在途的定位作废
    const switching = panel.showIndex(1);
    meta.resolve({ sheets: [{ name: 'Sheet1', rows: 500 }, { name: 'Two', rows: 500 }], truncated: false });
    await Promise.all([locating, switching]);
    await yieldToBrowser();
    expect(panelHost.querySelector('.cmp-duo-sheet.on')?.textContent).toContain('Two');
    expect(panelHost.querySelectorAll('.cmp-duo-cell-hit')).toHaveLength(0);
    panel.destroy();
  });

  it('切表后旧代的取数响应迟到：不写入缓存、不重绘，也不解除新代的在途标记', async () => {
    vi.mocked(xlsxOpen).mockResolvedValue({ ...sheet('Sheet1', 500), sheets: [{ name: 'Sheet1', rows: 500 }, { name: 'Two', rows: 500 }] });
    const { host: panelHost, panel, fetchRecords } = duo({ A: 500, B: 500 });
    panel.toggleDuo();
    await yieldToBrowser();
    viewport(panelHost, 10);
    const stale = Promise.withResolvers<XlsxRecordsResult>();
    fetchRecords.mockImplementationOnce(() => stale.promise);
    scrollTo(panelHost, 100); // 旧代（Sheet1）：A 侧第 100 行起的窗口取数挂起
    await Promise.resolve();
    // 期间切到另一张表：代次递增、缓存清空
    await panel.showIndex(1);
    await yieldToBrowser();
    expect(panelHost.querySelector('.cmp-duo-sheet.on')?.textContent).toContain('Two');
    // 新代一次取数在途（A 侧 200 行起的窗口）
    const fresh = Promise.withResolvers<XlsxRecordsResult>();
    fetchRecords.mockImplementationOnce(() => fresh.promise);
    fetchRecords.mockClear();
    scrollTo(panelHost, 200);
    await Promise.resolve();
    const aRequests = (): number => requests(fetchRecords).filter(([path]) => path === 'C:/a.xlsx').length;
    expect(aRequests()).toBe(1);
    // 旧代响应此时才到：不落任何状态，finally 也不清新代的在途标记——
    // 新代在途期间同一侧的补取仍被挡住，不重复发请求
    stale.resolve({ records: Array.from({ length: 17 }, (_v, i) => ({ no: 100 + i, cells: ['stale'] })), total: 500 });
    await yieldToBrowser();
    scrollTo(panelHost, 240);
    await yieldToBrowser();
    expect(aRequests()).toBe(1);
    // 新代响应到达：写入并渲染
    fresh.resolve({ records: Array.from({ length: 17 }, (_v, i) => ({ no: 200 + i, cells: ['fresh'] })), total: 500 });
    await yieldToBrowser();
    // 新代响应已写入缓存：回到那个窗口直接渲染，不再取数
    fetchRecords.mockClear();
    scrollTo(panelHost, 200);
    await yieldToBrowser();
    expect(rowCells(panelHost, 'A', 205)?.[0]).toBe('fresh');
    expect(fetchRecords.mock.calls.length).toBe(0);
    // 旧代响应从未写入缓存：新代里第 100 行起的窗口两侧都要重新取数
    fetchRecords.mockClear();
    scrollTo(panelHost, 100);
    await yieldToBrowser();
    expect(requests(fetchRecords).filter(([, s, from, to]) => s === 1 && from <= 100 && to >= 100).map(([path]) => path))
      .toEqual(['C:/a.xlsx', 'C:/b.xlsx']);
    panel.destroy();
  });

  it('连续选择两张表、较早的元数据请求晚到：不得覆盖最后选择', async () => {
    const { host: panelHost, panel, fetchRecords } = duo({ A: 500, B: 500 });
    panel.toggleDuo();
    await yieldToBrowser();
    fetchRecords.mockClear();
    const deferred = () => Promise.withResolvers<XlsxOpenResult>();
    const first = [deferred(), deferred()];
    const second = [deferred(), deferred()];
    vi.mocked(xlsxOpen)
      .mockImplementationOnce(() => first[0].promise)
      .mockImplementationOnce(() => first[1].promise)
      .mockImplementationOnce(() => second[0].promise)
      .mockImplementationOnce(() => second[1].promise);
    const choice0 = panel.showIndex(0);
    const choice1 = panel.showIndex(1);
    // 后选择的元数据先到：展示它
    second.forEach(gap => { gap.resolve({ sheets: [{ name: 'One', rows: 500 }, { name: 'Two', rows: 500 }], truncated: false }); });
    await choice1;
    expect(panelHost.querySelector('.cmp-duo-sheet.on')?.textContent).toContain('Two');
    // 先选择的元数据这时才到：意图序号已过期，直接作废——不切表、不取它的数
    first.forEach(gap => { gap.resolve({ sheets: [{ name: 'One', rows: 500 }, { name: 'Two', rows: 500 }], truncated: false }); });
    await choice0;
    await yieldToBrowser();
    expect(panelHost.querySelector('.cmp-duo-sheet.on')?.textContent).toContain('Two');
    expect(requests(fetchRecords).map(([, s]) => s).every(s => s === 1), '只取了最后选择的那张表').toBe(true);
    expect(requests(fetchRecords).length).toBeGreaterThan(0);
    panel.destroy();
  });
  it('远窗口取数返回空响应：该侧该区间确实各收到一次空响应，之后不再补取，也不替换已渲染的行', async () => {
    const { host: panelHost, panel, fetchRecords } = duo({ A: 500, B: 500 });
    panel.toggleDuo();
    await yieldToBrowser();
    viewport(panelHost, 10);
    const answered: Array<[string, number, number]> = [];
    const releases: Array<() => void> = [];
    fetchRecords.mockImplementation((path, _sheet, from, to) => new Promise<XlsxRecordsResult>(resolve => {
      answered.push([path, from, to]);
      releases.push(() => resolve({ records: [], total: 500 })); // 应答里一行都没有
    }));
    fetchRecords.mockClear();
    scrollTo(panelHost, 300);
    // 第 300 行起的窗口：两侧各取一次、各挂起一次
    await vi.waitFor(() => expect(answered).toHaveLength(2));
    expect(answered).toEqual([['C:/a.xlsx', 300, 316], ['C:/b.xlsx', 300, 316]]);
    // 释放延迟的空响应之前记下已渲染的行节点
    const rendered = [...panelHost.querySelectorAll('.cmp-duo-row')];
    expect(rendered.length).toBeGreaterThan(0);
    releases.forEach(release => { release(); });
    await yieldToBrowser(); // 程序化赋值 scrollTop 排队的 scroll 事件送达并处理完，在途取数全部应答
    // 空响应没有新行可写：不触发重绘——已渲染的行节点逐个原样保留（还是同一个节点，不只是结构相同）
    const current = [...panelHost.querySelectorAll('.cmp-duo-row')];
    expect(current).toHaveLength(rendered.length);
    current.forEach((node, i) => { expect(node).toBe(rendered[i]); });
    // 没有新的滚动事件也不再补取：两侧各一次，恰好两次
    expect(fetchRecords.mock.calls).toHaveLength(2);
    await yieldToBrowser();
    expect(fetchRecords.mock.calls).toHaveLength(2);
    panel.destroy();
  });

  it('关闭双表后迟到的取数响应不渲染', async () => {
    const { host: panelHost, panel, fetchRecords } = duo({ A: 500, B: 500 });
    const late = Promise.withResolvers<XlsxRecordsResult>();
    fetchRecords.mockImplementation(() => late.promise);
    panel.toggleDuo();
    await Promise.resolve();
    await Promise.resolve();
    panel.toggleDuo(); // 取数还在途时关闭
    late.resolve({ records: [{ no: 1, cells: ['late'] }], total: 500 });
    await yieldToBrowser();
    expect(panelHost.querySelector('.cmp-duo')).toBeNull();
    expect(panelHost.querySelector('.cmp-duo-row')).toBeNull();
  });
});
