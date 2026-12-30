// minimap —— 缩略图导航条（按文档结构排列）
// 编辑行 flex 兄弟：[mm-resize][minimap][vscroll]；宽度 clamp 随窗口、拖拽后持久化（ZiEdit-mm-w）。
// 每根条按该行真实结构渲染：前导空白 → 缩进偏移；行内语法分段 → 逐段着色（tok-* 类随主题取 --syn-* 色，
// 与编辑区同源）。数据合规（性能红线）：已缓存行直接取；采样行经 requestLines 让视图分批小窗预取，
// 绝不整文件读入；未取到前画中性短条。渲染面通过适配器采样排版坐标，源码按行定位。
//  起组件按适配器给出的能力走三条路径（旧适配器一行不改、行为不变）：
//  ① 渲染面 surface：排版快照 + overview 结构采样；给出 scrollToRatio 时点击 / 拖动按快照版次比例定位；
//  ② 离散摘要 lineSamples：按全文次序取去重后的真实行号（最多 400，短文不重复铺满），缺行（待取）画中性
//     短条、空行（已知）画点，只把缺行号经 requestSamples 交给适配器合批预取，摘要版本变化即重取；
//  ③ 旧区间预取 lineText / lineSpans / requestLines：原样保留。
// 点击 / 拖动：读活动租约的适配器、当前快照与 [0,1] 比例；同一帧内多次指针移动只跳一次并保留最后目标，
// 拖出边界钳位，底边最后一个可点击像素映射文末。
// 卸载清理：document 级监听全部登记，remove() 统一卸载（修复切换标签累积泄漏）。
// 显隐：地图与分隔条随「缩略图」开关和「短文档自动收起」显隐，
// 竖向滚动条在组件存续期间恒显示——关掉地图后长文档仍有滚动条，拇指与视口框照常同步。
import { t } from '../common/i18n';
import { RailScrollAnimator } from '../common/smooth-scroll';
import type { MinimapAbstractSample, MinimapAdapter, MmSpan, OverviewSample, ScrollLayoutSnapshot } from '../common/rail-surface';
import { BAR_HEIGHT, FULL_COLS, MAX_INDENT, barGeometry, sampleCount, sampleLineNumbers, slotDisplayLine, trackRatio } from '../common/rail-samples';

/** 右轨悬停滚轮单步距离：按页输入保留翻页语义；普通滚轮在不足一屏的滚动范围内渐缓。 */
function wheelDistance(event: WheelEvent, viewport: number, extent: number): number {
  const mode = event.deltaMode;
  if (event.ctrlKey || event.shiftKey || event.defaultPrevented || Math.abs(event.deltaX) > Math.abs(event.deltaY)) return 0;
  if (mode === 2) return event.deltaY * viewport;
  const pixels = event.deltaY * (mode === 1 ? 16 : 1);
  return Math.sign(pixels) * Math.min(Math.abs(pixels), Math.max(1, extent / 6));
}

// 契约类型已迁到 common/rail-surface（右轨为界面自带能力）；这里再出口，既有引用不变。
export type { MinimapAdapter, MmSpan };

const MIN_W = 64;
const MAX_W = 320;
const STORE_KEY = 'ZiEdit-mm-w';
/** 视口框与滑块的最小高度：渲染类文档很长时按比例算出的窗口只有二十来像素，
 *  框和滑块缩成一小截、与整列地图不搭；不足此值按此值画，位置仍按真实比例。
 *  短文按真实视口比例：只溢出几行时，滑块也只移动这几行对应的距离。 */
const MIN_VIEWPORT_PX = 40;
const MIN_VIEWPORT_RATIO = 0.06;
// 条距 2→1(槽位 4px→3px),1 行 1 条的覆盖范围 ~171→~228 行（条高 / 条距 / 满宽列数 /
// 缩进封顶等采样口径统一在 common/rail-samples，与各右轨适配器共用）
const CHAR_W = 100 / FULL_COLS;

/** 语义类别 → 结构色类名（颜色全部取主题变量，不写内联颜色） */
function kindClass(kind: string | undefined): string {
  switch (kind) {
    case 'heading': return 'mh';
    case 'code': return 'mc';
    case 'list': case 'table': case 'image': return 'ml';
    default: return '';
  }
}

/** 离散路径同一槽位的样本是否未变（修订 / 缩进 / 长度 / 类别 / 语法段都相同才复用） */
function sameSample(previous: MinimapAbstractSample | 'pending' | undefined, next: MinimapAbstractSample): boolean {
  return !!previous && previous !== 'pending'
    && previous.revision === next.revision && previous.indent === next.indent && previous.cols === next.cols
    && previous.kind === next.kind && previous.spans === next.spans;
}

export class Minimap {
  readonly root: HTMLElement;
  private barsHost: HTMLElement;
  private viewportEl: HTMLElement;
  private resizeEl: HTMLElement;
  private vscrollEl: HTMLElement;
  private thumbEl: HTMLElement;
  private dragScrolling = false;
  private dragMoved = false;
  /** 按住后已移动（真正的拖动，单击不算）：宿主据此把地图驱动的滚动登记为用户连续滚动 */
  get isDragging(): boolean { return this.dragScrolling && this.dragMoved; }
  private detachers: Array<() => void> = [];
  private barState: Array<{
    line: number; text: string | null; spans?: MmSpan[]; kind?: string; paint?: string;
    indent?: number; cols?: number; revision?: number;
  }> = [];
  /** 离散摘要路径每个槽位上一次绘制的样本（'pending' = 待取行） */
  private sampleKeys: Array<MinimapAbstractSample | 'pending' | undefined> = [];
  /** 上次离散请求的缺行集合与当时的摘要版本：两者都未变时不重复请求 */
  private requestedKey = '';
  private requestedVersion = '';
  /** 拖动中合并到下一帧的最后一次指针位置（同帧多余指针事件只跳一次） */
  private dragFrame = 0;
  private dragY = 0;
  private heightRo: ResizeObserver | null = null;
  /** 右轨自身（滚动条轨道）的尺寸观察：窗口缩放、侧栏拖宽后重同步 */
  private railRo: ResizeObserver | null = null;
  private heightRoRaf = 0;
  private canvas: HTMLCanvasElement | null = null;
  private context: CanvasRenderingContext2D | null = null;
  private themeObserver: MutationObserver | null = null;
  private palette: string[] | null = null;
  private waitingForPaint = false;
  /** 「缩略图」开关：只决定地图与分隔条，不影响滚动条 */
  private enabled = true;
  private autoHideShort = false;
  /** 地图当前是否可见 = 开关开启，且并非（短文档自动收起 且 内容未溢出） */
  private mapVisible = true;
  private readonly railAnimator = new RailScrollAnimator(y => this.adapter.scrollTo(y), () => this.adapter.scrollTop());

  constructor(
    parent: HTMLElement,
    private adapter: MinimapAdapter
  ) {
    this.resizeEl = document.createElement('div');
    this.resizeEl.className = 'mm-resize';
    this.resizeEl.title = t('mm.resizeTitle');
    this.root = document.createElement('div');
    this.root.className = 'minimap';
    this.root.setAttribute('aria-hidden', 'true');
    this.barsHost = document.createElement('div');
    this.barsHost.className = 'mm-bars';
    if (adapter.surface && typeof CanvasRenderingContext2D !== 'undefined') {
      const canvas = document.createElement('canvas');
      const context = canvas.getContext('2d');
      if (context) {
        this.canvas = canvas; this.context = context;
        // 新建窗口的第一次画布写入可能同步等待图形初始化，挡住首屏正文。只延后条纹，
        // 滑块与视口框照常生效。首绘之后按最新几何采样，已显示的窗口和无此 API 的宿主不等。
        if (typeof PerformanceObserver !== 'undefined' && PerformanceObserver.supportedEntryTypes?.includes('paint')
          && !performance.getEntriesByType('paint').length) {
          this.waitingForPaint = true;
          const cancel = () => {
            this.waitingForPaint = false;
            observer.disconnect();
            clearTimeout(timer);
          };
          const ready = () => {
            if (!this.waitingForPaint) return;
            cancel();
            this.sync();
          };
          const observer = new PerformanceObserver(ready);
          const timer = setTimeout(ready, 1500); // 宿主未上报绘制时也能补齐
          observer.observe({ type: 'paint', buffered: true });
          this.detachers.push(() => { if (this.waitingForPaint) cancel(); });
        }
        canvas.className = 'mm-canvas'; this.barsHost.append(canvas);
        this.themeObserver = new MutationObserver(() => {
          this.palette = null; this.barsVersion = '';
          if (!this.heightRoRaf) this.heightRoRaf = requestAnimationFrame(() => { this.heightRoRaf = 0; this.sync(); });
        });
        this.themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ['class', 'style', 'data-theme', 'data-tone'] });
      }
    }
    this.viewportEl = document.createElement('div');
    this.viewportEl.className = 'mm-viewport';
    this.root.append(this.barsHost, this.viewportEl);
    this.vscrollEl = document.createElement('div');
    this.vscrollEl.className = 'vscroll';
    this.thumbEl = document.createElement('div');
    this.thumbEl.className = 'vs-thumb';
    this.vscrollEl.appendChild(this.thumbEl);
    // 布局:[文本][分隔线][小地图]，滚动条热区叠在地图左缘之上（见 .vscroll）
    parent.append(this.vscrollEl, this.resizeEl, this.root);

    const saved = localStorage.getItem(STORE_KEY);
    if (saved) this.root.style.width = `${saved}px`;

    // 内容高度变化补同步：延迟渲染块（IR/预览）在 scroll 事件之后才改变内容高度，
    // 纯高度变化没有滚动事件，thumb/视口框会一直按旧高度计算（实测 mid 视口偏差 30px+）。
    // RO 监听内容盒，rAF 合并补一次 sync；无 contentElement 或无 RO（jsdom）时跳过。
    // 右轨自身的尺寸变化走同一个合并入口：轨道高度变了，拇指与视口框的几何要重算。
    const resync = (): void => {
      if (this.heightRoRaf) return;
      this.heightRoRaf = requestAnimationFrame(() => {
        this.heightRoRaf = 0;
        this.sync();
      });
    };
    const contentEl = this.adapter.contentElement?.();
    if (contentEl && typeof ResizeObserver !== 'undefined') {
      this.heightRo = new ResizeObserver(resync);
      this.heightRo.observe(contentEl);
    }
    if (typeof ResizeObserver !== 'undefined') {
      this.railRo = new ResizeObserver(resync);
      this.railRo.observe(this.vscrollEl);
    }

    // document 级监听统一登记，remove() 时卸载（修复泄漏）
    const onDoc = (ev: 'mousemove' | 'mouseup', fn: (e: MouseEvent) => void): void => {
      document.addEventListener(ev, fn);
      this.detachers.push(() => document.removeEventListener(ev, fn));
    };

    // 点击/拖动跳转：读活动租约（构造时绑定的适配器）、当前快照与 [0,1] 比例（底边最后一个像素 = 文末）。
    // 渲染面给出 scrollToRatio → 按快照版次比例定位；旧渲染面按像素比例；源码按行号比例 → 行锚点
    //（按行锚点定位，不按像素分数盲跳）。
    const jump = (clientY: number): void => {
      const r = this.root.getBoundingClientRect();
      const inset = this.topInset();
      const ratio = trackRatio(clientY - r.top - inset, r.height - inset - 10);
      const surface = this.adapter.surface;
      if (surface) {
        const layout = surface.snapshot();
        if (surface.scrollToRatio) surface.scrollToRatio(ratio, layout);
        else this.adapter.scrollTo(Math.max(0, ratio * layout.height - layout.viewport / 2));
        return;
      }
      if (this.adapter.scrollToLine || this.adapter.goToLine) {
        const dispTotal = Math.max(1, this.adapter.totalLines());
        const dispLine = Math.max(1, Math.round(ratio * dispTotal));
        const real = this.adapter.realLineOf?.(dispLine) ?? dispLine;
        if (this.adapter.scrollToLine) this.adapter.scrollToLine(real);
        else this.adapter.goToLine?.(real);
      } else {
        this.adapter.scrollTo(ratio * (this.adapter.scrollHeight() - this.adapter.clientHeight()));
      }
    };
    // 拖动合并：同一帧内多余的指针移动只跳一次并保留最后目标；松手早于出帧时立即落位。
    const cancelJump = (): void => {
      if (this.dragFrame) cancelAnimationFrame(this.dragFrame);
      this.dragFrame = 0;
    };
    this.root.addEventListener('mousedown', e => {
      cancelJump(); // 新的地图操作使旧目标作废
      this.railAnimator.cancel();
      this.dragScrolling = true;
      this.dragMoved = false;
      jump(e.clientY);
    });
    onDoc('mousemove', e => {
      if (!this.dragScrolling) return;
      this.dragMoved = true;
      this.dragY = e.clientY;
      if (!this.dragFrame) {
        this.dragFrame = requestAnimationFrame(() => {
          this.dragFrame = 0;
          jump(this.dragY);
        });
      }
    });
    onDoc('mouseup', () => {
      if (!this.dragScrolling) return;
      this.dragScrolling = false;
      if (this.dragFrame) {
        cancelJump();
        jump(this.dragY);
      }
    });

    // 滚轮转发到主滚动区（minimap / 分隔条 / 滚动条轨道）
    for (const el of [this.root, this.resizeEl, this.vscrollEl]) {
      el.addEventListener(
        'wheel',
        e => {
          const viewport = this.adapter.clientHeight();
          const extent = Math.max(0, this.adapter.scrollHeight() - viewport);
          const delta = wheelDistance(e, viewport, extent);
          if (!delta || !extent) return;
          e.preventDefault();
          cancelJump(); // 真实滚轮立即接管滚动位置，尚未出帧的拖动目标作废
          this.railAnimator.cancel();
          this.adapter.scrollTo(this.adapter.scrollTop() + delta);
        },
        { passive: false }
      );
    }

    // 宽度拖拽 / 双击复位
    let resizing: { x: number; w: number } | null = null;
    this.resizeEl.addEventListener('mousedown', e => {
      resizing = { x: e.clientX, w: this.root.offsetWidth };
      this.resizeEl.classList.add('drag');
      document.body.style.cursor = 'col-resize';
      document.body.style.userSelect = 'none';
      e.preventDefault();
      e.stopPropagation();
    });
    onDoc('mousemove', e => {
      if (!resizing) return;
      this.root.style.width = `${Math.min(MAX_W, Math.max(MIN_W, resizing.w - (e.clientX - resizing.x)))}px`;
      this.sync();
    });
    onDoc('mouseup', () => {
      if (!resizing) return;
      resizing = null;
      this.resizeEl.classList.remove('drag');
      document.body.style.cursor = '';
      document.body.style.userSelect = '';
      localStorage.setItem(STORE_KEY, String(this.root.offsetWidth));
    });
    this.resizeEl.addEventListener('dblclick', () => {
      this.root.style.width = '';
      localStorage.setItem(STORE_KEY, '');
      this.sync();
    });

    // 自绘滚动条：拇指拖拽 + 轨道翻页（行程与视口框同几何：top ∈ [inset, railH-10-h]）
    // 行程与可滚总量逐次实时取：渲染类视图拖动途中内容高度持续纠正（估计→实测），
    // 不能按按下时的快照换算，否则拖到后半程滑块与鼠标脱节、松手位置跳变。
    let thumbDrag: { y: number; top: number; inset: number } | null = null;
    // 同一帧内多次指针移动只落位一次：窗口换入与比例落点在大文档里是几十毫秒级的工作，
    // 逐事件同步落位会把一次「拖到末端」拆成好几次完整换窗。放到独立的定时器任务里做，
    // 也让浏览器把这次 DOM 重建的排版 / 绘制排到随后的渲染任务，而不是和指针事件挤在同一任务里。
    let thumbTimer: ReturnType<typeof setTimeout> | undefined;
    let thumbY = 0;
    const jumpThumb = (drag: { y: number; top: number; inset: number }, clientY: number): void => {
      const range = Math.max(0, this.vscrollEl.clientHeight - drag.inset - 10 - this.thumbEl.offsetHeight);
      if (range <= 0) return;
      const lo = drag.inset;
      const top = Math.min(lo + range, Math.max(lo, drag.top + (clientY - drag.y)));
      const ratio = (top - lo) / range;
      // 行坐标适配器的视口框不按像素比例落位：交给它按同一坐标反算，滑块才不会离开指针
      if (this.adapter.scrollToRatio) this.adapter.scrollToRatio(ratio);
      else {
        const layout = this.adapter.surface?.snapshot();
        const total = Math.max(0, (layout?.height ?? this.adapter.scrollHeight()) - (layout?.viewport ?? this.adapter.clientHeight()));
        this.adapter.scrollTo(total * ratio);
      }
    };
    const cancelThumbJump = (): void => {
      if (thumbTimer !== undefined) clearTimeout(thumbTimer);
      thumbTimer = undefined;
    };
    const scheduleThumbJump = (drag: { y: number; top: number; inset: number }): void => {
      if (thumbTimer !== undefined) return;
      thumbTimer = setTimeout(() => { thumbTimer = undefined; jumpThumb(drag, thumbY); }, 0);
    };
    this.thumbEl.addEventListener('mousedown', e => {
      this.railAnimator.cancel();
      cancelThumbJump();
      thumbDrag = { y: e.clientY, top: this.thumbEl.offsetTop, inset: this.topInset() };
      thumbY = e.clientY;
      this.thumbEl.classList.add('drag');
      document.body.style.userSelect = 'none';
      e.preventDefault();
      e.stopPropagation();
    });
    onDoc('mousemove', e => {
      if (!thumbDrag) return;
      thumbY = e.clientY;
      scheduleThumbJump(thumbDrag);
    });
    onDoc('mouseup', () => {
      if (!thumbDrag) return;
      const drag = thumbDrag;
      thumbDrag = null;
      this.thumbEl.classList.remove('drag');
      document.body.style.userSelect = '';
      // 松手早于出帧：最后一次位置立即补一个落位任务，不丢拖动的终点
      cancelThumbJump();
      scheduleThumbJump(drag);
    });
    this.vscrollEl.addEventListener('mousedown', e => {
      if (e.target !== this.vscrollEl) return;
      const dir = e.clientY > this.thumbEl.getBoundingClientRect().bottom ? 1 : -1;
      this.railAnimator.page(dir * this.adapter.clientHeight() * 0.9, this.adapter.scrollTop());
    });
  }

  /** 「缩略图」开关（纯开关语义，不再有「手动覆盖」）：只决定地图与分隔条，不影响滚动条。
   *  改完立即同步：地图由隐转显时条纹当场画出，滚动条几何当场按新状态更新。 */
  setVisible(v: boolean, autoHideShort = this.autoHideShort): void {
    this.enabled = v;
    this.autoHideShort = autoHideShort;
    this.sync();
  }

  setAutoHideShort(v: boolean): void {
    this.setVisible(this.enabled, v);
  }

  /** 内容未溢出视口；视口高度为 0（尚未排版）时不算 */
  private fits(): boolean {
    const viewport = this.adapter.clientHeight();
    return viewport > 0 && this.adapter.scrollHeight() <= viewport + 1;
  }

  /** 显隐的唯一写入点：地图与分隔条随 mapVisible，竖向滚动条在组件存续期间恒显示。 */
  private applyVisibility(): void {
    const display = this.mapVisible ? '' : 'none';
    for (const el of [this.root, this.resizeEl]) {
      if (el.style.display !== display) el.style.display = display;
    }
    this.vscrollEl.classList.toggle('standalone', !this.mapVisible);
    if (this.vscrollEl.style.display) this.vscrollEl.style.display = '';
  }

  /** 组件卸载：从右轨移除三件套并卸载全部 document 监听与尺寸观察。
   *  视图切标签暂存不再保留同一个组件实例（attach / detach 已随「视图只提供数据」删除），
   *  由右轨宿主释放后重新占有；缩略图宽度经本地存储保留。 */
  remove(): void {
    this.railAnimator.cancel();
    if (this.heightRoRaf) cancelAnimationFrame(this.heightRoRaf);
    this.heightRoRaf = 0;
    if (this.dragFrame) cancelAnimationFrame(this.dragFrame);
    this.dragFrame = 0;
    if (this.canvasRepaintTimer) clearTimeout(this.canvasRepaintTimer);
    this.canvasRepaintTimer = 0;
    this.heightRo?.disconnect();
    this.heightRo = null;
    this.railRo?.disconnect();
    this.railRo = null;
    this.themeObserver?.disconnect();
    for (const d of this.detachers) d();
    this.detachers = [];
    this.resizeEl.remove();
    this.root.remove();
    this.vscrollEl.remove();
  }

  /** TextView 渲染/滚动后调用：密度条仅在行缓存/行数/语法分段版本变化时重建；视口框与滚动条每次同步。
   *  地图隐藏时（开关关，或短文档自动收起）不画条纹，但拇指与视口框照常同步——早退看的是滚动条轨道的
   *  高度，不看地图的高度（不能因地图高度为 0 即返回，否则关掉地图后滚动条成了一条不动的假滚动条）。 */
  sync(): void {
    const mapVisible = this.enabled && !(this.autoHideShort && this.fits());
    const wasVisible = this.mapVisible;
    // 轨道高度取滚动条轨道，缺省回落到地图高度（两者同挂 .editor-rail，等高）
    const railH = this.vscrollEl.clientHeight || this.root.clientHeight;
    if (railH <= 0) {
      this.mapVisible = mapVisible;
      this.applyVisibility();
      return;
    }
    const layout = this.adapter.surface?.snapshot();
    // 离散摘要路径：没有渲染面且适配器给出 lineSamples（有渲染面时仍按排版采样）
    const discrete = !layout && !!this.adapter.lineSamples;
    const total = layout ? Math.max(1, Math.ceil(layout.height / 20)) : this.adapter.totalLines();
    const inset = this.topInset();
    let count = 0;
    let overview: OverviewSample[] | undefined;
    let repaint = false;
    let version = '';
    let width = 0;
    let dpr = 1;
    let structuralVersion = '';
    let deferCanvasRepaint = false;
    if (mapVisible && !this.waitingForPaint) {
      width = this.canvas ? this.barsHost.clientWidth : 0;
      dpr = this.canvas ? window.devicePixelRatio || 1 : 1;
      structuralVersion = discrete
        ? `${this.sampleVersion()}|${railH}|${inset}|${total}`
        : `${this.adapter.cacheVersion?.() ?? -1}|${this.adapter.spansVersion?.() ?? 0}|${railH}|${inset}|${width}|${dpr}|${total}`;
      // 离散路径的版本键只看摘要版本（批完成失效通知）与几何；旧路径沿用行缓存 / 语法分段 / 排版版本
      version = discrete
        ? structuralVersion
        : `${structuralVersion}|${layout?.version ?? ''}|${layout?.height ?? ''}`;
      repaint = version !== this.barsVersion || this.barsTotal !== total;
      // 缩略图画布已绘制过且仅排版高度/版本细微变化（如滚屏换窗或异步公式测量）时，
      // 避免在滚屏同一帧内同步重绘整张 2D Canvas，改为 160ms 合并延后重绘；滚动条滑块仍逐帧即时同步。
      deferCanvasRepaint = repaint && !discrete && !!this.canvas && this.barsVersion !== '' && structuralVersion === this.structuralVersion;
      if (repaint && !deferCanvasRepaint) {
        count = sampleCount(railH - inset - 10, total);
        // overview 会读取 CM 高度图和正文几何，必须先于滑块与条纹的任何 DOM 写入。
        overview = layout ? this.adapter.surface?.overview(count, layout) : undefined;
        if (this.canvas && !this.palette) {
          const style = getComputedStyle(this.root);
          this.palette = ['--muted', '--accent', '--syn-cm', '--syn-ty'].map(name => style.getPropertyValue(name).trim());
        }
      }
    }
    // 样式写入一律排在正文采样之后
    this.mapVisible = mapVisible;
    this.applyVisibility();
    this.syncViewport(layout);
    if (deferCanvasRepaint) {
      this.scheduleCanvasRepaint();
    } else if (repaint) {
      if (this.canvasRepaintTimer) { clearTimeout(this.canvasRepaintTimer); this.canvasRepaintTimer = 0; }
      this.barsVersion = version;
      this.structuralVersion = structuralVersion;
      this.barsTotal = total;
      if (this.canvas && overview) this.paintCanvas(overview, width, Math.max(1, railH - inset - 10), dpr);
      else if (discrete) this.rebuildSampleBars(count, total);
      else this.rebuildBars(count, total, overview);
    }
    if (!wasVisible && mapVisible) {
      // 地图由隐转显：显示之前量不到地图宽度，下一帧按真实宽度补一次重绘
      requestAnimationFrame(() => this.sync());
    }
  }

  private barsVersion = '';
  private structuralVersion = '';
  private barsTotal = -1;
  private canvasRepaintTimer = 0;

  private scheduleCanvasRepaint(): void {
    if (this.canvasRepaintTimer) clearTimeout(this.canvasRepaintTimer);
    this.canvasRepaintTimer = window.setTimeout(() => {
      this.canvasRepaintTimer = 0;
      if (!this.mapVisible || !this.canvas || this.waitingForPaint) return;
      const layout = this.adapter.surface?.snapshot();
      const total = layout ? Math.max(1, Math.ceil(layout.height / 20)) : this.adapter.totalLines();
      const railH = this.vscrollEl.clientHeight || this.root.clientHeight;
      const inset = this.topInset();
      const width = this.barsHost.clientWidth;
      const dpr = window.devicePixelRatio || 1;
      const structuralVersion = `${this.adapter.cacheVersion?.() ?? -1}|${this.adapter.spansVersion?.() ?? 0}|${railH}|${inset}|${width}|${dpr}|${total}`;
      const version = `${structuralVersion}|${layout?.version ?? ''}|${layout?.height ?? ''}`;
      if (version === this.barsVersion && total === this.barsTotal) return;
      const count = sampleCount(railH - inset - 10, total);
      const overview = layout ? this.adapter.surface?.overview(count, layout) : undefined;
      if (!overview) return;
      if (!this.palette) {
        const style = getComputedStyle(this.root);
        this.palette = ['--muted', '--accent', '--syn-cm', '--syn-ty'].map(name => style.getPropertyValue(name).trim());
      }
      this.barsVersion = version;
      this.structuralVersion = structuralVersion;
      this.barsTotal = total;
      this.paintCanvas(overview, width, Math.max(1, railH - inset - 10), dpr);
    }, 160);
  }

  /** 阅读/IR 的结构缩略图共用一张画布，避免几何细化时修改数百个布局节点。 */
  private paintCanvas(samples: OverviewSample[], width: number, height: number, dpr: number): void {
    const canvas = this.canvas, ctx = this.context, palette = this.palette;
    if (!canvas || !ctx || !palette) return;
    const pixelWidth = Math.max(1, Math.round(width * dpr)), pixelHeight = Math.max(1, Math.round(height * dpr));
    if (canvas.width !== pixelWidth) canvas.width = pixelWidth;
    if (canvas.height !== pixelHeight) canvas.height = pixelHeight;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0); ctx.clearRect(0, 0, width, height);
    for (let i = 0; i < samples.length; i++) {
      const { text = '', kind = '', indent: indentCols, cols } = samples[i];
      const trimmed = text.replace(/[\r\n]+$/, '');
      // 抽象字段优先：给出缩进 / 内容列数时不再从文本推导
      const abstract = indentCols !== undefined && cols !== undefined;
      const indent = Math.min(MAX_INDENT, (abstract ? indentCols : this.leadCols(trimmed)) * 100 / FULL_COLS);
      const inked = abstract ? cols > 0 : !!trimmed.trim();
      const length = inked ? indent + Math.min(100 - indent, Math.max(4, (abstract ? cols : trimmed.length) * 100 / FULL_COLS)) : 4;
      const y = samples.length > 1 ? i * (height - BAR_HEIGHT) / (samples.length - 1) : 0;
      ctx.globalAlpha = .38; ctx.fillStyle = palette[0] || '#888';
      ctx.beginPath();
      // roundRect 在较旧的 WebKit（macOS 10.13–12 自带）上不存在：没有就画直角矩形
      if (typeof ctx.roundRect === 'function') ctx.roundRect(0, y, width * length / 100, BAR_HEIGHT, 1);
      else ctx.rect(0, y, width * length / 100, BAR_HEIGHT);
      ctx.fill();
      const color = /heading/i.test(kind) ? 1 : /code/i.test(kind) ? 2 : /list|table|image/i.test(kind) ? 3 : 0;
      if (color && inked) {
        ctx.globalCompositeOperation = 'source-atop'; ctx.globalAlpha = .55; ctx.fillStyle = palette[color] || '#888';
        ctx.fillRect(width * indent / 100, y, width * Math.min(100 - indent, (abstract ? cols : text.length) * 100 / FULL_COLS) / 100, BAR_HEIGHT);
        ctx.globalCompositeOperation = 'source-over';
      }
    }
    ctx.globalAlpha = 1;
  }

  private rebuildBars(count: number, total: number, overview?: OverviewSample[]): void {
    // 短文档条数收敛到实际行数：1 行文件画 1 条（顶部）、3 行画 3 条——
    // 既不是满高重复同一行的致密条纹，也不是整列空白（反馈：短文件小地图一片空白像坏了）。
    if (this.barsHost.childElementCount !== count) {
      const frag = document.createDocumentFragment();
      for (let i = 0; i < count; i++) {
        const b = document.createElement('span');
        b.className = 'mm-bar';
        frag.appendChild(b);
      }
      this.barsHost.replaceChildren(frag);
      this.barState = new Array(count);
    }
    const charW = 100 / FULL_COLS;
    const bars = this.barsHost.children;
    // 首个未缓存采样行区间 → 请求视图分批预取（空闲节流）
    let fetchFrom = 0;
    let fetchTo = 0;
    for (let i = 0; i < count; i++) {
      const dispLine = Math.max(1, Math.round(((i + 0.5) / count) * total));
      const real = this.adapter.realLineOf?.(dispLine) ?? dispLine;
      const sample = overview?.[i];
      const text = overview ? sample?.text ?? '' : this.adapter.lineText(real);
      if (text == null) {
        if (!fetchFrom) fetchFrom = real;
        fetchTo = real;
        const previous = this.barState[i];
        if (previous?.line === real && previous.text === null) continue;
        this.barState[i] = { line: real, text: null };
        const b = bars[i] as HTMLElement;
        b.className = 'mm-bar';
        b.style.width = '22%';
        b.replaceChildren();
        continue;
      }
      const kind = overview ? sample?.kind ?? '' : '';
      const cls = /heading/i.test(kind) ? 'mh' : /code/i.test(kind) ? 'mc' : /list|table|image/i.test(kind) ? 'ml' : '';
      const spans = overview ? (cls ? [{ from: 0, to: text.length, cls }] : undefined) : this.adapter.lineSpans?.(real);
      const previous = this.barState[i];
      // 抽象样本不带文本：换了缩进 / 长度 / 修订也要重画
      const sameAbstract = !sample || (previous?.indent === sample.indent && previous?.cols === sample.cols && previous?.revision === sample.revision);
      if (previous && sameAbstract && (overview || previous.line === real) && previous.text === text && (overview ? previous.kind === kind : previous.spans === spans)) continue;
      this.barState[i] = { line: real, text, spans, kind, indent: sample?.indent, cols: sample?.cols, revision: sample?.revision };
      const b = bars[i] as HTMLElement;
      const trimmed = text.replace(/[\r\n]+$/, '');
      // 抽象字段优先：给出缩进 / 内容列数时不再从文本推导
      const sampleIndent = sample?.indent;
      const sampleCols = sample?.cols;
      const abstract = sampleIndent !== undefined && sampleCols !== undefined;
      const blank = abstract ? sampleCols <= 0 : !trimmed.trim();
      if (blank) {
        if (overview) {
          this.barState[i].paint = 'empty';
          if (previous?.paint === 'empty') continue;
          this.paintStructureBar(b, 4, '', 0, 0);
          continue;
        }
        // 空行：细短点，保留节奏感
        b.className = 'mm-bar';
        b.style.width = '4%';
        b.replaceChildren();
        continue;
      }
      const lead = abstract ? sampleIndent : this.leadCols(trimmed);
      const indent = Math.min(MAX_INDENT, lead * charW);
      const lenPct = Math.min(100 - indent, Math.max(4, (abstract ? sampleCols : trimmed.length) * charW));
      if (overview) {
        const right = Math.min(100, indent + Math.min(Math.max(.5, (abstract ? sampleCols : text.length) * charW), 100 - indent));
        const paint = (indent + lenPct) + '|' + cls + (cls ? '|' + indent + '|' + right : '');
        this.barState[i].paint = paint;
        if (previous?.paint === paint) continue;
        // 排版高度不断细化时采样会改变。结构条只更新绘制属性，避免修改宽度、
        // 替换色段后迫使下一次 CM 滚动测量再做整轮布局。
        this.paintStructureBar(b, indent + lenPct, cls, indent, right);
        continue;
      }
      b.className = 'mm-bar';
      b.style.width = `${indent + lenPct}%`;
      b.style.marginLeft = ''; // 缩进经 width 前缀表达（背景自左起）
      if (spans?.length) {
        // 语法分段着色：段宽按字符数映射，覆盖在基础条上方
        const frag = document.createDocumentFragment();
        for (const s of spans) {
          const seg = document.createElement('i');
          seg.className = 'mm-seg ' + s.cls;
          const w = Math.max(0.5, (s.to - s.from) * charW);
          seg.style.width = `${Math.min(w, 100 - indent)}%`;
          seg.style.left = `${indent + Math.min(s.from * charW, 100 - indent)}%`;
          frag.appendChild(seg);
        }
        b.replaceChildren(frag);
      } else {
        b.replaceChildren();
      }
    }
    if (fetchFrom && this.adapter.requestLines) {
      this.adapter.requestLines(fetchFrom, fetchTo);
    }
  }

  /** 离散摘要路径：按全文次序取去重后的真实行号；待取行画中性短条、空行画点、已知行按摘要绘制。
   *  只把缺行号经 requestSamples 交给适配器；缺行集合与摘要版本都未变时不重复请求。 */
  private rebuildSampleBars(count: number, total: number): void {
    if (this.barsHost.childElementCount !== count) {
      const frag = document.createDocumentFragment();
      for (let i = 0; i < count; i++) {
        const b = document.createElement('span');
        b.className = 'mm-bar';
        frag.appendChild(b);
      }
      this.barsHost.replaceChildren(frag);
      this.sampleKeys = new Array(count);
    }
    if (!count) {
      this.requestedKey = '';
      this.requestedVersion = '';
      return;
    }
    const adapter = this.adapter;
    const realOf = (dispLine: number): number => adapter.realLineOf?.(dispLine) ?? dispLine;
    // lineSamples 只读摘要缓存、不写页面；与 overview 一样先于任何样式写入
    const addresses = sampleLineNumbers(count, total, dispLine => realOf(dispLine));
    if (!adapter.lineSamples) return;
    const samples = adapter.lineSamples(addresses);
    const byLine = new Map<number, MinimapAbstractSample>();
    for (let i = 0; i < addresses.length; i++) {
      const sample = samples[i];
      if (sample) byLine.set(addresses[i], sample);
    }
    const bars = this.barsHost.children;
    for (let i = 0; i < count; i++) {
      const sample = byLine.get(realOf(slotDisplayLine(i, count, total)));
      const bar = bars[i] as HTMLElement;
      if (this.sampleKeys[i] === (sample ?? 'pending') || (sample && sameSample(this.sampleKeys[i], sample))) continue;
      this.sampleKeys[i] = sample ?? 'pending';
      if (!sample) {
        // 待取行（可补齐）：中性短条
        bar.className = 'mm-bar mm-pending';
        bar.style.width = '22%';
        bar.replaceChildren();
      } else if (sample.cols <= 0) {
        // 空行（已知内容）：在对应位置画细短点，保留节奏感
        bar.className = 'mm-bar mm-empty';
        bar.style.width = '4%';
        bar.replaceChildren();
      } else {
        // 缩进经 width 前缀表达（背景自左起）；语义类别与语法段按列区间叠在基础条上方，颜色只取主题类名
        const geometry = barGeometry(sample);
        bar.className = 'mm-bar';
        bar.style.width = `${geometry.length}%`;
        const frag = document.createDocumentFragment();
        const cls = kindClass(sample.kind);
        if (cls) frag.appendChild(this.segment(cls, geometry.indent, geometry.length - geometry.indent));
        for (const span of sample.spans ?? []) {
          const left = Math.min(100, span.from * CHAR_W);
          frag.appendChild(this.segment(span.cls, left, Math.min(100 - left, Math.max(0.5, (span.to - span.from) * CHAR_W))));
        }
        bar.replaceChildren(frag);
      }
    }
    const missing = addresses.filter(line => !byLine.has(line));
    const requestKey = missing.join(',');
    const version = this.sampleVersion();
    if (missing.length && adapter.requestSamples && (requestKey !== this.requestedKey || version !== this.requestedVersion)) {
      this.requestedKey = requestKey;
      this.requestedVersion = version;
      adapter.requestSamples(missing);
    }
  }

  private segment(cls: string, left: number, width: number): HTMLElement {
    const seg = document.createElement('i');
    seg.className = 'mm-seg ' + cls;
    seg.style.left = `${left}%`;
    seg.style.width = `${width}%`;
    return seg;
  }

  /** 离散路径的摘要版本（批完成失效通知）；适配器未给出时沿用行缓存版本 */
  private sampleVersion(): string {
    return `${this.adapter.samplesVersion?.() ?? this.adapter.cacheVersion?.() ?? -1}`;
  }

  private paintStructureBar(bar: HTMLElement, width: number, cls: string, left: number, right: number): void {
    bar.className = 'mm-bar mm-structure' + (cls ? ' ' + cls : '');
    bar.style.width = '100%';
    bar.style.transform = `scaleX(${width / 100})`;
    bar.style.setProperty('--mm-left', `${left}%`);
    bar.style.setProperty('--mm-right', `${right}%`);
    if (bar.childElementCount) bar.replaceChildren();
  }

  /** 前导空白折算显示列（Tab 按 4 列） */
  private leadCols(text: string): number {
    let n = 0;
    for (const ch of text) {
      if (ch === ' ') n += 1;
      else if (ch === '\t') n += 4;
      else break;
    }
    return n;
  }

  private syncViewport(layout?: ScrollLayoutSnapshot): void {
    const sh = layout?.height ?? this.adapter.scrollHeight();
    const ch = layout?.viewport ?? this.adapter.clientHeight();
    // 滑块与视口框共用同一几何：两者同挂 .editor-rail（等高），
    // 行程统一为 [inset, railH-10]；inset = 10（标尺整行在轨道之上，轨道盒子的顶边就是标尺底线，功能件自线下 10px 起算），
    // 标准滚动条映射（st/(sh-ch)）保证滚到顶/底时双双贴齐行程两端。
    const railH = this.vscrollEl.clientHeight || this.root.clientHeight;
    const inset = this.topInset();
    const inner = Math.max(0, railH - inset - 10);
    const minViewport = Math.min(inner, Math.max(MIN_VIEWPORT_PX, inner * MIN_VIEWPORT_RATIO));
    if (sh > ch + 1) {
      const h = Math.max(minViewport, (ch / sh) * inner);
      const top = inset + Math.min(1, Math.max(0, (layout?.top ?? this.adapter.scrollTop()) / (sh - ch))) * (inner - h);
      // 渲染面直接使用同一快照；仅旧源码行采样适配器使用显示行区间。
      const lines = layout ? null : this.adapter.visibleLines?.();
      const total = Math.max(1, this.adapter.totalLines());
      let boxTop = top, boxH = h;
      if (lines) {
        const first = Math.min(total, Math.max(1, lines.first)), last = Math.min(total + 1, Math.max(first, lines.last));
        // 显示行区间是连续量：可见行数 = last - first
        const span = last - first;
        boxH = Math.min(inner, Math.max(minViewport, (span / total) * inner));
        // 行坐标和像素坐标同样把首尾映射到剩余行程的两端：首行从 1 走到「末行底边贴住视口底」，
        // 此后可滚的只剩编辑区底部留白，视口框停在末端。
        const scrollableLines = Math.max(1e-6, total - span);
        boxTop = inset + Math.min(1, Math.max(0, (first - 1) / scrollableLines)) * (inner - boxH);
      }
      this.viewportEl.classList.add('live');
      this.viewportEl.style.display = '';
      this.viewportEl.style.height = `${boxH}px`;
      this.viewportEl.style.top = this.thumbEl.style.top = `${boxTop}px`;
      this.viewportEl.style.bottom = 'auto';
      // 滑块取视口框同一位置与长度（地图左缘细线），两者逐帧对齐，不各算一套
      this.thumbEl.style.display = '';
      this.thumbEl.style.height = `${boxH}px`;
    } else {
      // 无溢出：窗口==全文——滑块（拖动把手）不显示；视口框铺满整列地图，表示「全文都在视野里」，
      // 地图不留一块没有边界的空白
      this.viewportEl.classList.remove('live');
      this.viewportEl.style.display = '';
      this.viewportEl.style.height = '';
      this.viewportEl.style.top = '';
      this.viewportEl.style.bottom = '';
      this.thumbEl.style.display = 'none';
    }
  }


  /** 轨顶 inset：10px。起标尺占正文与右轨上方的整行，轨道盒子从标尺底线起算——
   *  有无标尺都自线下留白 10px，不再按 .no-ruler 切 29 / 10（历史上的 29 = 尺子行 19 + 留白 10，
   *  尺子行已不在轨道的坐标系里）。 */
  private topInset(): number {
    return 10;
  }
}
