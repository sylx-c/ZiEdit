export interface OutlineRow {
  line: number;
  name: string;
  level?: number;
  showLine?: boolean;
}

/** 大纲只挂载可见行，标题数量不再决定 DOM 数量。
 *  滚动事件只标脏并申请一帧：帧内集中读一次 scrollTop / 视口高再重绘（同一帧多次滚动只重绘一次）；
 *  行点击在宿主上委托，离屏行不挂监听。卸载时取消帧票据、解除滚动监听、尺寸观察与点击委托，
 *  重挂后订阅数回到基线。 */
/** 挂载后的大纲控制柄：随滚动更新高亮项（高亮项滚出可视区时侧栏自动保活）、卸载时释放监听。 */
export interface OutlineRowsCtl {
  setCurrent(line: number): void;
  dispose(): void;
}

export function mountOutlineRows(host: HTMLElement, rows: OutlineRow[], onOpen: (index: number) => void): OutlineRowsCtl {
  const rowHeight = 24;
  // 侧栏实际由外层 body 滚动，内容宿主的高度包含全部标题。
  const scroller = host.closest<HTMLElement>('.sidebar-body') ?? host;
  const spacer = document.createElement('div');
  spacer.style.cssText = `height:${rows.length * rowHeight}px;position:relative`;
  const viewport = document.createElement('div');
  viewport.style.cssText = 'position:absolute;left:0;right:0;top:0';
  spacer.append(viewport);
  host.replaceChildren(spacer);
  let current = -1;
  let start = -1, end = -1;
  let frame = 0;
  let dirty = false;
  /** 一帧内只读一次滚动几何：重绘窗口与当前项都从这里取数。 */
  const readWindow = (): { top: number; height: number } => ({
    top: scroller.scrollTop,
    height: scroller.clientHeight || 640,
  });
  const paint = (): void => {
    frame = 0;
    if (!dirty) return;
    dirty = false;
    const { top, height } = readWindow();
    const from = Math.max(0, Math.floor(top / rowHeight) - 6);
    const to = Math.min(rows.length, from + Math.ceil(height / rowHeight) + 12);
    if (from === start && to === end) {
      for (const child of viewport.children) child.classList.toggle('cur', Number((child as HTMLElement).dataset.index) === current);
      return;
    }
    start = from; end = to;
    const frag = document.createDocumentFragment();
    for (let i = from; i < to; i++) {
      const row = rows[i]!;
      const el = document.createElement('div');
      el.className = 'sym-item' + (i === current ? ' cur' : '');
      el.style.cssText = `height:${rowHeight}px;box-sizing:border-box`;
      if (row.level) el.style.paddingLeft = `${(row.level - 1) * 12 + 8}px`;
      el.dataset.line = String(row.line);
      el.dataset.index = String(i);
      if (row.showLine) {
        const line = document.createElement('span'); line.className = 'sym-ln'; line.textContent = String(row.line); el.append(line);
      }
      const name = document.createElement('span'); name.className = 'sym-name'; name.textContent = row.name;
      el.append(name); el.title = row.name;
      frag.append(el);
    }
    viewport.style.transform = `translateY(${from * rowHeight}px)`;
    viewport.replaceChildren(frag);
  };
  /** 事件只标脏：同一帧内多次滚动只申请一次重绘。 */
  const requestPaint = (): void => {
    dirty = true;
    if (!frame) frame = requestAnimationFrame(paint);
  };
  /** 点击委托在宿主上：只有已挂载窗口里的行会命中，离屏行没有监听。 */
  const onClick = (event: Event): void => {
    const target = event.target as Element | null;
    const item = target?.closest?.('.sym-item') as HTMLElement | null;
    if (!item || !host.contains(item)) return;
    const index = Number(item.dataset.index);
    if (Number.isInteger(index) && index >= 0 && index < rows.length) onOpen(index);
  };
  scroller.addEventListener('scroll', requestPaint, { passive: true });
  const resize = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(requestPaint) : null;
  resize?.observe(scroller);
  host.addEventListener('click', onClick);
  /** 大纲保活：高亮项被滚出侧栏可视区时，把侧栏滚到让它落在可视区上三分之一处。只调侧栏滚动容器的
   *  scrollTop（不用 scrollIntoView——它会连带滚动外层与主编辑区，造成正文回弹）；用户刚手动滚动过侧栏
   *  （冷却期内）时不抢滚动。手动滚动的信号取滚轮 / 触摸 / 按下 / 按键，不取 scroll 事件（自己写的也会触发）。 */
  const KEEP_ALIVE_COOLDOWN_MS = 800;
  let userScrolledAt = -Infinity;
  const markUserScroll = (): void => { userScrolledAt = performance.now(); };
  const USER_SCROLL_EVENTS = ['wheel', 'touchmove', 'pointerdown', 'keydown'] as const;
  for (const type of USER_SCROLL_EVENTS) scroller.addEventListener(type, markUserScroll, { passive: true });
  const keepCurrentVisible = (): void => {
    if (current < 0 || performance.now() - userScrolledAt < KEEP_ALIVE_COOLDOWN_MS) return;
    const { top, height } = readWindow();
    const rowTop = current * rowHeight;
    if (rowTop >= top && rowTop + rowHeight <= top + height) return; // 仍在可视区：不动
    scroller.scrollTop = Math.max(0, rowTop - height / 3);
  };
  dirty = true;
  paint(); // 初次同步绘制（不等帧）
  return {
    setCurrent(line: number) {
      let lo = 0, hi = rows.length;
      while (lo < hi) { const mid = (lo + hi) >>> 1; if (rows[mid]!.line <= line) lo = mid + 1; else hi = mid; }
      const next = lo - 1;
      if (next !== current) { current = next; keepCurrentVisible(); requestPaint(); }
    },
    dispose() {
      if (frame) { cancelAnimationFrame(frame); frame = 0; }
      dirty = false;
      scroller.removeEventListener('scroll', requestPaint);
      resize?.disconnect();
      host.removeEventListener('click', onClick);
      for (const type of USER_SCROLL_EVENTS) scroller.removeEventListener(type, markUserScroll);
    },
  };
}
