// compare-view —— 工作簿双表对照面板（A/B 同名 sheet 并排联动）
// 从 view.ts 拆出的自包含面板：虚拟窗口、行缓存（2 万行封顶）、代次作废、列头 sticky、
// 同步滚动（用户意图驱动侧判定）。通知视图一律经 deps 注入的回调，不反向 import 视图。
import { xlsxOpen, xlsxRecords, type XlsxOpenResult, type XlsxRecordsResult } from '../common/ipc';
import { t } from '../common/i18n';

/** 0 基列号 → Excel 列字母（A、B、…、Z、AA…） */
export function xlsxColName(c: number): string {
  let n = c + 1;
  let s = '';
  while (n > 0) { n--; s = String.fromCharCode(65 + n % 26) + s; n = Math.floor(n / 26); }
  return s;
}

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

/** 可注入的取数与缓存配置：测试用可延迟的取数替身与小容量缓存观察切表、滚动与响应顺序；
 *  生产缺省走 IPC 与 2 万行容量。 */
export interface DuoPanelOptions {
  /** 缺省 xlsxRecords（同一签名） */
  fetchRecords?: (path: string, sheetIndex: number, from: number, to: number) => Promise<XlsxRecordsResult>;
  /** 单侧行缓存硬上限（写入后逐出超额行） */
  cacheCap?: number;
}

/** 面板 → 视图的回调/注入接口：视图持数据（差异索引、目标 sheet）与销毁状态，面板只管渲染与取数。 */
export interface DuoPanelDeps {
  host: HTMLElement;
  pathA: string;
  pathB: string;
  destroyed(): boolean;
  /** 差异索引（结构化差异清单顺带产出）：sheet → row → 变更列集合（cell 级） */
  diffIndex(): Map<string, Map<number, Set<number>>>;
  /** 头部 sheet 选择器记住的目标序号（showSheet 记下的）；null = 无 */
  sheetChoice(): number | null;
}

export class DuoPanel {
  private duoPanel: HTMLDivElement | null = null;
  private duoSheet: string | null = null;
  /** 布局/取数代次：切表（duoShow）时递增，在途渲染与取数按代次作废 */
  private duoGen = 0;
  /** 选择意图序号：在 showIndex 发起选择的那一刻捕获；等待元数据回来后核对——
   *  连续快速选择两张表时，较早请求晚到不得覆盖最后选择 */
  private selectSeq = 0;
  private readonly cacheA = new Map<number, string[]>();
  private readonly cacheB = new Map<number, string[]>();
  private duoTotalA = 0;
  private duoTotalB = 0;
  private fetchGenA: number | null = null;
  private fetchGenB: number | null = null;
  private duoCols = 0;
  /** 各侧当前 sheet 索引与在途取数标记（窗口补取用） */
  private duoIdxA = 0;
  private duoIdxB = 0;
  private duoRowH = 24;
  /** 定位闪烁目标（两侧同坐标）：窗口补取会整窗重建行节点，命中类由渲染按它重新落上去 */
  private hit: { row: number; col: number } | null = null;
  private hitTimer: ReturnType<typeof setTimeout> | undefined;
  /** 定位意图序号：每次定位在第一次等待前取号，等待后核验——连点两个目标、定位途中切表或关闭时，较早的定位不再落命中 */
  private locateSeq = 0;
  private scrollAbort: AbortController | null = null;
  /** 各侧最近渲染的可视窗口 [首行, 末行]：缓存逐出以它为中心 */
  private viewA: [number, number] = [1, 1];
  private viewB: [number, number] = [1, 1];
  private readonly fetchRecords: NonNullable<DuoPanelOptions['fetchRecords']>;
  private readonly cacheCap: number;

  constructor(private readonly deps: DuoPanelDeps, options: DuoPanelOptions = {}) {
    this.fetchRecords = options.fetchRecords ?? xlsxRecords;
    this.cacheCap = options.cacheCap ?? 20_000;
  }

  isOpen(): boolean { return this.duoPanel != null; }

  /** 销毁：递增代次作废在途渲染/取数；面板元素由宿主统一摘除。 */
  destroy(): void {
    clearTimeout(this.hitTimer);
    this.hitTimer = undefined;
    this.hit = null;
    this.scrollAbort?.abort();
    this.scrollAbort = null;
    this.duoPanel?.remove();
    this.duoPanel = null;
    this.duoSheet = null;
    ++this.duoGen;
    ++this.locateSeq;
  }

  toggleDuo(): void {
    if (this.duoPanel) {
      this.destroy();
      return;
    }
    const panel = mk('div', 'cmp-duo');
    const head = mk('div', 'cmp-duo-head');
    const title = mk('span', '', t('cmp.duo'));
    head.appendChild(title);
    const closeBtn = mk('button', 'cmp-btn', t('common.close'));
    closeBtn.addEventListener('click', () => this.toggleDuo());
    head.appendChild(closeBtn);
    const body = mk('div', 'cmp-duo-body');
    const left = this.duoSide('A');
    const right = this.duoSide('B');
    body.append(left.wrap, right.wrap);
    panel.append(head, body);
    this.deps.host.appendChild(panel);
    this.duoPanel = panel;
    // 同步滚动：A/B 行高一致，scrollTop 互推。回写回声与「短侧钳制回推」分开处理：
    // ① 程序化赋值产生的回声：值相同直接短路；
    // ② 短侧滚到上限后把长侧拉回（否则长表尾部不可达）——用「用户意图驱动侧」
    //    判定，只有用户直接操作的一侧有资格驱动另一侧（wheel/pointerdown/touchstart/
    //    keydown 标记）。不能用事件次数计数抑制：程序化赋值被钳制为同值时
    //    浏览器不发 scroll 事件，计数泄漏会吞掉用户下一次真实滚动；改为意图标记后
    //    无计数可泄漏（程序化滚动的回声永远不是驱动侧）。
    let driver: HTMLDivElement | null = null;
    const markDriver = (scroller: HTMLDivElement): void => {
      for (const type of ['wheel', 'pointerdown', 'touchstart', 'keydown'] as const) {
        scroller.addEventListener(type, () => { driver = scroller; }, { passive: true });
      }
    };
    const link = (from: HTMLDivElement, to: HTMLDivElement): void => {
      markDriver(from);
      from.addEventListener('scroll', () => {
        if (driver && driver !== from) return; // 非驱动侧事件（程序化回声/钳制回推）不反推
        if (Math.abs(to.scrollTop - from.scrollTop) >= 1) to.scrollTop = from.scrollTop;
        if (Math.abs(to.scrollLeft - from.scrollLeft) >= 1) to.scrollLeft = from.scrollLeft;
      }, { passive: true });
    };
    link(left.scroller, right.scroller);
    link(right.scroller, left.scroller);
    // 打开时定位到首个有差异的 sheet（无差异用 A 侧第一个 sheet）
    const firstDiffSheet = this.deps.diffIndex().keys().next().value ?? null;
    const choice = this.deps.sheetChoice();
    if (choice != null) void this.showIndex(choice);
    else void this.duoShow(firstDiffSheet ?? '');
  }

  private duoSide(side: 'A' | 'B'): { wrap: HTMLDivElement; scroller: HTMLDivElement; body: HTMLDivElement; head: HTMLDivElement } {
    const wrap = mk('div', 'cmp-duo-side');
    const scroller = mk('div', 'cmp-duo-scroll');
    // 列头在滚动容器内部 sticky 顶置：横向滚动时列字母与数据列逐列对齐，不再需要外挂同步
    const head = mk('div', 'cmp-duo-colhead');
    const sizer = mk('div', 'cmp-duo-sizer');
    const body = mk('div', 'cmp-duo-rows');
    sizer.appendChild(body);
    scroller.append(head, sizer);
    wrap.appendChild(scroller);
    void side;
    return { wrap, scroller, body, head };
  }

  /** 按工作簿 sheet 序号展示（showSheet 入口；序号来自 A/B 同名 sheet 的并集）。
   *  选择意图序号在发起时捕获：等两侧元数据回来后核对序号与面板身份——连续快速选择两张表时，
   *  较早的元数据请求晚到返回，不得覆盖最后选择（代次由 duoShow 分配已嫌太晚）。 */
  async showIndex(index: number): Promise<void> {
    const seq = ++this.selectSeq;
    const opened = await this.openBoth();
    if (seq !== this.selectSeq || !this.duoPanel || this.deps.destroyed()) return;
    const names = [...new Set([...(opened[0]?.sheets ?? []), ...(opened[1]?.sheets ?? [])].map(sheet => sheet.name))];
    const name = names[index];
    if (name) await this.duoShow(name, opened);
  }

  /** 两侧工作簿元数据（打开失败的一侧按空表处理）；一次选择只取一轮，序号解析与展示共用。 */
  private openBoth(): Promise<[XlsxOpenResult | null, XlsxOpenResult | null]> {
    return Promise.all([
      xlsxOpen(this.deps.pathA).catch(() => null),
      xlsxOpen(this.deps.pathB).catch(() => null),
    ]);
  }

  /** 展示指定 sheet（空串 = 各自第一个）；重置缓存，首屏窗口取数后渲染。
   *  `opened` 是调用方已取到的两侧元数据（省一次重复取数）；缺省时自取。 */
  private async duoShow(sheet: string, opened?: [XlsxOpenResult | null, XlsxOpenResult | null]): Promise<void> {
    const panel = this.duoPanel;
    if (!panel || this.deps.destroyed()) return;
    const gen = ++this.duoGen;
    // 面板内点表签直接走到这里：同样作废还在等元数据的较早选择（showIndex 的意图序号）与在途定位
    ++this.selectSeq;
    ++this.locateSeq;
    clearTimeout(this.hitTimer);
    this.hitTimer = undefined;
    this.hit = null;
    this.cacheA.clear();
    this.cacheB.clear();
    this.duoCols = 0;
    this.duoTotalA = 0;
    this.duoTotalB = 0;
    this.fetchGenA = null;
    this.fetchGenB = null;
    const [wa, wb] = opened ?? await this.openBoth();
    if (gen !== this.duoGen || this.deps.destroyed()) return;
    const idxA = sheet ? Math.max(0, (wa?.sheets ?? []).findIndex(s => s.name === sheet)) : 0;
    const idxB = sheet ? Math.max(0, (wb?.sheets ?? []).findIndex(s => s.name === sheet)) : 0;
    this.duoIdxA = idxA;
    this.duoIdxB = idxB;
    this.duoSheet = sheet || wa?.sheets?.[0]?.name || wb?.sheets?.[0]?.name || '';
    // 标题栏刷新 sheet 名
    const headEl = panel.querySelector('.cmp-duo-head');
    if (headEl) {
      headEl.querySelectorAll('.cmp-duo-sheet').forEach(el => { el.remove(); });
      const names = [...new Set([...(wa?.sheets ?? []), ...(wb?.sheets ?? [])].map(s => s.name))];
      for (const name of names) {
        const count = this.deps.diffIndex().get(name)?.size ?? 0;
        const button = mk('button', 'cmp-btn cmp-duo-sheet' + (name === this.duoSheet ? ' on' : ''), name);
        button.append(mk('span', 'cmp-duo-badge', String(count)));
        button.addEventListener('click', () => void this.duoShow(name));
        headEl.append(button);
      }
    }
    const sides = panel.querySelectorAll<HTMLDivElement>('.cmp-duo-side');
    if (sides.length !== 2) return;
    const left = sides[0], right = sides[1];
    const scrollers = [left.querySelector('.cmp-duo-scroll') as HTMLDivElement, right.querySelector('.cmp-duo-scroll') as HTMLDivElement];
    scrollers.forEach(s => { s.scrollTop = 0; });
    const onScroll = (): void => this.duoRender(gen);
    this.scrollAbort?.abort();
    const abort = new AbortController();
    this.scrollAbort = abort;
    scrollers.forEach(s => { s.addEventListener('scroll', onScroll, { passive: true, signal: abort.signal }); });
    // 首屏窗口取数（不能固定预取前 200 行且永不补取——第 201 行起
    // 恒空白、清单定位到 200 行外两侧全空；改按可视窗口滚动补取）
    await Promise.all([
      this.duoEnsure('A', 1, 60, gen),
      this.duoEnsure('B', 1, 60, gen),
    ]);
    if (gen !== this.duoGen || this.deps.destroyed()) return;
    this.duoRender(gen);
  }

  /** 窗口补取：可视范围内有未缓存行则整窗取数。每侧一个在途标记防滚动风暴
   * 重复请求；到达后 gen 校验再重绘。缓存 2 万行封顶防长会话无界增长。 */
  private async duoEnsure(side: 'A' | 'B', from: number, to: number, gen: number): Promise<void> {
    if (gen !== this.duoGen || this.deps.destroyed()) return;
    const cache = side === 'A' ? this.cacheA : this.cacheB;
    const total = side === 'A' ? this.duoTotalA : this.duoTotalB;
    const path = side === 'A' ? this.deps.pathA : this.deps.pathB;
    const sheetIndex = side === 'A' ? this.duoIdxA : this.duoIdxB;
    const hi = total > 0 ? Math.min(to, total) : to;
    let missing = false;
    for (let n = Math.max(1, from); n <= hi; n++) {
      if (!cache.has(n)) { missing = true; break; }
    }
    if (!missing) return;
    const inFlight = side === 'A' ? this.fetchGenA : this.fetchGenB;
    if (inFlight === gen) return;
    if (side === 'A') this.fetchGenA = gen; else this.fetchGenB = gen;
    try {
      const res = await this.fetchRecords(path, sheetIndex, from, to);
      if (gen !== this.duoGen || this.deps.destroyed()) return;
      // 只有补到了缓存里没有的新行才算「有进展」：重复命中已缓存行的响应不触发重绘，
      // 否则窗口永远补不满时 render→fetch→render 会空转打满微任务队列
      let added = 0;
      const inserted = new Set<number>();
      for (const r of res.records) {
        if (!cache.has(r.no)) { added++; inserted.add(r.no); }
        cache.set(r.no, r.cells);
        if (r.cells.length > this.duoCols) this.duoCols = r.cells.length;
      }
      if (side === 'A') this.duoTotalA = res.total; else this.duoTotalB = res.total;
      // 硬上限在写入后逐出：已有 20,000 行时再收 60 个新行，单侧仍不得超过容量——
      // 只在写入前检查会让缓存停在超额状态直到下次取数。以最近渲染的可视窗口为中心（不是发请求时的
      // 窗口：慢响应到达前用户可能已经滚走）
      for (const n of this.evictOverflow(cache, side === 'A' ? this.viewA : this.viewB)) {
        // 本次响应带进来、随即又被逐出的行不算「有进展」：窗口本身大于容量时窗口永远补不满，
        // 算作进展会让渲染 → 补取 → 逐出 → 渲染空转
        if (inserted.delete(n)) added--;
      }
      if (added > 0) this.duoRender(gen);
    } catch { /* 打开失败侧保持空（如实呈现为空表） */ }
    finally {
      // 只清自己这一代：迟到的旧代响应不得解除新代在途状态（代际竞态）
      if (side === 'A') { if (this.fetchGenA === gen) this.fetchGenA = null; }
      else { if (this.fetchGenB === gen) this.fetchGenB = null; }
    }
  }

  /** 逐出超额行，返回被逐出的行号：以最近渲染的可视窗口 [lo, hi] 为中心，窗口外的行离窗口越远越先逐出；
   *  窗口外的行全部逐完仍超额（单次响应本身超过容量）才动窗口内的行，离窗口中心远的先走。
   *  按「最旧插入」逐出会把当前窗口里的行挤出去（回滚到早先看过的区间时它们正是最旧的），
   *  紧接着的渲染又发现缺行去补取，落进「取数 → 逐出可见行 → 再取数」的空转。 */
  private evictOverflow(cache: Map<number, string[]>, [lo, hi]: [number, number]): number[] {
    if (cache.size <= this.cacheCap) return [];
    const rows = [...cache.keys()];
    const distanceOf = (n: number): number => (n < lo ? lo - n : n > hi ? n - hi : 0);
    const center = (lo + hi) / 2;
    rows.sort((a, b) => distanceOf(b) - distanceOf(a) || Math.abs(b - center) - Math.abs(a - center));
    const evicted = rows.slice(0, rows.length - this.cacheCap);
    for (const n of evicted) cache.delete(n);
    return evicted;
  }

  /** 窗口渲染（虚拟滚动：可视区 ±缓冲，行 DOM 整窗重建——每侧 ≤ ~70 行，重建成本可忽略） */
  private duoRender(gen: number): void {
    const panel = this.duoPanel;
    if (!panel || gen !== this.duoGen || this.deps.destroyed()) return;
    const sides = panel.querySelectorAll<HTMLDivElement>('.cmp-duo-side');
    if (sides.length !== 2) return;
    const sheetDiffs = this.deps.diffIndex().get(this.duoSheet ?? '');
    for (const [i, sideEl] of [sides[0], sides[1]].entries()) {
      const cache = i === 0 ? this.cacheA : this.cacheB;
      const total = i === 0 ? this.duoTotalA : this.duoTotalB;
      const scroller = sideEl.querySelector('.cmp-duo-scroll') as HTMLDivElement;
      const sizer = sideEl.querySelector('.cmp-duo-sizer') as HTMLDivElement;
      const body = sideEl.querySelector('.cmp-duo-rows') as HTMLDivElement;
      const head = sideEl.querySelector('.cmp-duo-colhead') as HTMLDivElement;
      const rowH = this.duoRowH;
      // 总高按两侧较大行数撑出（与另一侧同高）：短侧也能滚到与长侧一致的终点，纵向联动不错位
      sizer.style.height = `${Math.max(this.duoTotalA, this.duoTotalB) * rowH}px`;
      const from = Math.max(1, Math.floor(scroller.scrollTop / rowH) + 1);
      const visible = Math.ceil(scroller.clientHeight / rowH) + 6;
      const to = Math.min(total, from + visible);
      if (i === 0) this.viewA = [from, to]; else this.viewB = [from, to];
      // 滚动到未缓存窗口则补取：先按缓存渲染（未到行暂空），数据到达后重绘
      void this.duoEnsure(i === 0 ? 'A' : 'B', from, to, gen);
      body.style.transform = `translateY(${(from - 1) * rowH}px)`;
      // 列头：行号角 + 列字母；仅列数变化时重建（滚动重绘不抖动 sticky 列头），按侧各自判定
      if (head.children.length !== this.duoCols + 1) {
        head.replaceChildren(mk('span', 'cmp-duo-corner', ''));
        for (let c = 0; c < this.duoCols; c++) head.appendChild(mk('span', 'cmp-duo-col', xlsxColName(c)));
      }
      const frag = document.createDocumentFragment();
      const hit = this.hit;
      for (let n = from; n <= to; n++) {
        const cells = cache.get(n);
        const row = mk('div', 'cmp-duo-row');
        row.style.top = `${(n - from) * rowH}px`;
        row.style.height = `${rowH}px`;
        const rowNo = mk('span', 'cmp-duo-no', String(n));
        // 整行定位（新增 / 删除行没有目标格）：命中落在行号上
        if (hit && hit.row === n && hit.col < 0) rowNo.classList.add('cmp-duo-cell-hit');
        row.appendChild(rowNo);
        const cols = sheetDiffs?.get(n);
        if (cols) row.classList.add('cmp-duo-diff');
        for (let c = 0; c < this.duoCols; c++) {
          const cell = mk('span', 'cmp-duo-cell', cells?.[c] ?? '');
          if (cols?.has(c)) cell.classList.add('cmp-duo-cell-diff');
          if (hit && hit.row === n && hit.col === c) cell.classList.add('cmp-duo-cell-hit');
          row.appendChild(cell);
        }
        frag.appendChild(row);
      }
      body.replaceChildren(frag);
    }
  }

  /** 清单条目点击 → 双表定位（sheet 切换 + 滚动到行 + 闪烁该格；整行条目闪烁行号）。
   *  意图序号在第一次等待前取号，每次等待后核验：连点两个目标、定位途中切表或关闭时，较早的定位不再落命中。 */
  async duoLocate(sheet: string, row: number, col: number): Promise<void> {
    const seq = ++this.locateSeq;
    // 目标表不是当前表时先切过去：切表会换一代，定位只认自己切出来的那一代（等待途中又切了表就作废）
    const expectedGen = sheet === this.duoSheet ? this.duoGen : this.duoGen + 1;
    if (sheet !== this.duoSheet) await this.duoShow(sheet);
    const panel = this.duoPanel;
    const gen = this.duoGen;
    if (seq !== this.locateSeq || gen !== expectedGen || !panel || this.deps.destroyed()) return;
    const y = Math.max(0, (row - 1) * this.duoRowH - 40);
    panel.querySelectorAll<HTMLDivElement>('.cmp-duo-scroll').forEach(s => { s.scrollTop = y; });
    // 目标行数据就位后再渲染+闪烁（远行首访的窗口取数是异步的，直接渲染会
    // 因 duoCols=0 没有格 DOM 可闪）
    await Promise.all([
      this.duoEnsure('A', row, row + 60, gen),
      this.duoEnsure('B', row, row + 60, gen),
    ]);
    if (seq !== this.locateSeq || gen !== this.duoGen || panel !== this.duoPanel || this.deps.destroyed()) return;
    // 闪烁定位格（两侧同坐标）：命中态记在面板上、随渲染落下，之后窗口补取触发的整窗重绘不会把它冲掉
    this.hit = { row, col };
    this.duoRender(gen);
    const anchor = panel.querySelector<HTMLElement>('.cmp-duo-cell-hit');
    if (anchor) {
      // 定位到格：把目标格滚进可视区（留 48px 余量），两侧同步；整行定位横向归零
      const x = col < 0 ? 0 : Math.max(0, anchor.offsetLeft - 48);
      panel.querySelectorAll<HTMLDivElement>('.cmp-duo-scroll').forEach(s => { s.scrollLeft = x; });
    }
    clearTimeout(this.hitTimer);
    this.hitTimer = setTimeout(() => {
      this.hit = null;
      panel.querySelectorAll('.cmp-duo-cell-hit').forEach(cell => { cell.classList.remove('cmp-duo-cell-hit'); });
    }, 1200);
  }
}
