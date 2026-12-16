import type { ChromeService } from './chrome-service';
import type { WorkbenchState } from './workbench-state';
/**
 * 列标尺与列标线覆盖层：刻度随文本横向滚动 / 窗口尺寸按需生成（差量更新），列标线按设置里的
 * columnMarkers 画竖线并随滚动平移。两者都是「视图」菜单里的可选开关：
 * - 列标尺（showRuler）：属于「当前活动的视图」，按活动描述的列标尺提供者（等宽文本的滚动容器）
 *   绑定——有目标且开关开启才占正文与右轨上方的整行，否则整行收起（高度为零，右轨按无标尺计几何）。
 * - 列标线（showColumnMarkers 且 columnMarkers 非空）：画在同一类等宽滚动容器上。
 * 目标更换或整行收起即撤销旧目标的监听；不按路由或形态枚举显隐——
 * 只有等宽的源码 / 流式面在活动描述里提供目标，其余视图缺省无目标。
 * 依赖方向：app → ruler；只依赖 DOM 与 i18n，不 import 其它壳层模块。
 */
import { tf as $tf } from '../common/i18n';
import type { Settings } from '../common/ipc';

// ---- ctx 类型（依据 app.ts 的注入字面量生成，成员随拆分自动更新；改名 / 收窄请改 app.ts 的绑定）----
export interface RulerCtx {
  readonly chrome: ChromeService;
  readonly state: WorkbenchState;
  /** 当前活动描述的列标尺目标：等宽文本的滚动容器；非等宽面、空态、挂起中或内核未就绪时为 null。 */
  rulerTarget: () => HTMLElement | null;
  /** 列标线覆盖层画在它上面的等宽滚动容器：当前活动的源码编辑面或流式查看面；其余视图为 null。 */
  markerScroller: () => HTMLElement | null;
}
// ---- ctx 类型结束 ----

/** 当前绑定的目标：滚动容器、重绘入口与撤销监听。目标更换或整行收起时撤销。 */
interface BoundTarget { el: HTMLElement; draw: () => void; detach: () => void }

/** 列标线的列位：设置里的 columnMarkers（正整数、升序去重）；没配过就是空，一条线都不画。 */
export function markerColumns(settings: Pick<Settings, 'columnMarkers'>): number[] {
  if (!Array.isArray(settings.columnMarkers)) return [];
  const cols = settings.columnMarkers.filter(n => Number.isFinite(n) && n > 0);
  return [...new Set(cols)].sort((a, b) => a - b);
}

/** 「视图 → 列标线」从关到开且还没配过列位时用的默认列位（80 / 120 列，两档常用行宽）。 */
export const DEFAULT_COLUMN_MARKERS = [80, 120];

export function createRuler(ctx: RulerCtx) {
  let markerScrollDetach: (() => void) | null = null;
  let markerGutterResize: ResizeObserver | null = null;
  let bound: BoundTarget | null = null;

  function detachMarkerScroll(): void {
    markerScrollDetach?.();
    markerScrollDetach = null;
  }
  function detachMarkerGutterResize(): void {
    markerGutterResize?.disconnect();
    markerGutterResize = null;
  }

  /** 等宽滚动容器的正文起点 x（px），标尺刻度与列标线共用这一份：源码编辑面 = CM 行号槽实测宽 +
   *  .cm-line 左内边距（CM 基础主题给行加了左内边距；关闭行号时行号槽不存在按 0 算）；文本查看 /
   *  流式面按 --gutter-w + 16px（.tv-tx 内边距）定位。两处落在正文同一 x 上，刻痕与竖线才对齐被标注的列。 */
  function textOrigin(scroller: HTMLElement): number {
    const cmGutters = scroller.querySelector('.cm-gutters');
    if (cmGutters || scroller.classList.contains('cm-scroller')) {
      const linePad = parseFloat(getComputedStyle(scroller.querySelector('.cm-line') ?? scroller).paddingLeft) || 0;
      return (cmGutters ? cmGutters.getBoundingClientRect().width : 0) + linePad;
    }
    const gutterW = ctx.state.settings.showLineNumbers === false
      ? 0
      : (parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--gutter-w')) || 46);
    return gutterW + 16; // .tv-tx padding-left
  }
  /** 列标线 / 字号、字体族变更后的重建入口：先对账目标与设置（同一目标也要重绘——字符宽与刻度随之变化），
   *  再按当前等宽滚动容器重画列标线覆盖层（源码编辑面与流式查看面同一入口）。 */
  function updateMarkers(): void {
    ctx.chrome.markerOverlay?.remove();
    ctx.chrome.markerOverlay = null;
    detachMarkerScroll();
    detachMarkerGutterResize();
    applyRulerVisible();
    bound?.draw();
    const cols = ctx.state.settings.showColumnMarkers === false ? [] : markerColumns(ctx.state.settings);
    const scroller = ctx.markerScroller();
    if (cols.length === 0 || !scroller) return;
    // 用文本视图真实字体测字符宽（等宽；随缩放字号联动）
    const cs = getComputedStyle(scroller);
    const measurer = document.createElement('span');
    measurer.style.cssText = `position:absolute;visibility:hidden;white-space:pre;font:${cs.font}`;
    measurer.textContent = '0'.repeat(100);
    ctx.chrome.viewarea.appendChild(measurer);
    const charW = measurer.getBoundingClientRect().width / 100;
    measurer.remove();
    const lines = cols.map(c => {
      const line = document.createElement('div');
      line.className = 'cm-marker-line';
      line.title = $tf('col.label', c);
      return line;
    });
    // 正文起点按需重排：起点没变就不写样式（行号槽尺寸观察的首次回调也走这里，值没变即空转）
    let placedBase = Number.NaN;
    const place = (): void => {
      const base = textOrigin(scroller);
      if (base === placedBase) return;
      placedBase = base;
      for (let k = 0; k < lines.length; k++) lines[k].style.left = `${base + cols[k] * charW}px`;
    };
    place();
    // 行号槽宽随位数增长（普通文档更新不走 updateMarkers，滚动监听只平移）：槽几何一变就重算起点重排竖线
    const gutter = scroller.querySelector('.cm-gutters');
    if (gutter && typeof ResizeObserver !== 'undefined') {
      markerGutterResize = new ResizeObserver(place);
      markerGutterResize.observe(gutter);
    }
    ctx.chrome.markerOverlay = document.createElement('div');
    ctx.chrome.markerOverlay.className = 'cm-markers';
    const inner = document.createElement('div');
    inner.className = 'cm-markers-inner';
    for (const line of lines) inner.appendChild(line);
    ctx.chrome.markerOverlay.appendChild(inner);
    ctx.chrome.viewarea.appendChild(ctx.chrome.markerOverlay);
    // 横向滚动时随文本平移（竖线对齐列位）
    const sync = (): void => {
      inner.style.transform = `translateX(${-scroller.scrollLeft}px)`;
    };
    sync();
    scroller.addEventListener('scroll', sync, { passive: true });
    markerScrollDetach = () => scroller.removeEventListener('scroll', sync);
  }

  /** 把标尺绑到一个滚动容器：刻度差量绘制 + 随横向滚动 / 容器与窗口尺寸变化重绘（rAF 合并）。 */
  function bindRuler(marks: HTMLElement, scroller: HTMLElement): void {
    let rulerCellW = 0;
    let rulerFontKey = '';
    let rulerStart = -1;
    let rulerEnd = -1;
    const rulerSpacer = document.createElement('div');
    rulerSpacer.style.cssText = 'flex-shrink:0';
    const rulerCells: HTMLElement[] = [];

    const draw = (): void => {
      // 格号随文本字体走（Ctrl+滚轮缩放 / 本地字体切换联动：字体族与字号都进缓存键）
      const cs = getComputedStyle(scroller);
      marks.style.fontSize = cs.fontSize;
      // 字体族同样取自编辑面：格宽是 10ch，字体族不同（用户换成本地等宽字体时）格宽就不是 10 个字符的宽度
      if (marks.style.fontFamily !== cs.fontFamily) marks.style.fontFamily = cs.fontFamily;
      const fontKey = `${cs.fontFamily}|${cs.fontSize}`;
      if (fontKey !== rulerFontKey || !rulerCellW) {
        rulerFontKey = fontKey;
        // 测 10ch 一格的像素宽（每字号只测一次，不再每帧新建探针）；量不到（暂不可见）不缓存，下次重测
        const probe = document.createElement('div');
        probe.className = 'ruler-cell';
        marks.appendChild(probe);
        const measured = probe.getBoundingClientRect().width;
        probe.remove();
        if (measured > 0) rulerCellW = measured;
      }
      const cellW = rulerCellW || 80;
      // 编辑面的正文起点与列标线同一份计算 = 行号槽宽度 + 行左内边距（CM 基础主题给行加了左内边距）；
      // 文本查看 / 流式面由样式按 --gutter-w+16px 定位。
      const gutters = scroller.querySelector('.cm-gutters');
      if (gutters || scroller.classList.contains('cm-scroller')) {
        const ml = `${textOrigin(scroller)}px`;
        if (marks.style.marginLeft !== ml) marks.style.marginLeft = ml;
      } else if (ctx.state.settings.showLineNumbers === false) {
        if (marks.style.marginLeft !== '16px') marks.style.marginLeft = '16px';
      } else if (marks.style.marginLeft) marks.style.marginLeft = '';
      const scrollX = scroller.scrollLeft;
      const vw = scroller.clientWidth || marks.clientWidth || 600;
      const startIdx = Math.max(0, Math.floor(scrollX / cellW));
      const endIdx = Math.ceil((scrollX + vw) / cellW) + 1;
      if (startIdx !== rulerStart || endIdx !== rulerEnd) {
        // 差量更新：区间滚动平移时只增删两端格，其余格复用、标签变化才写 textContent
        const want = endIdx - startIdx + 1;
        while (rulerCells.length > want) rulerCells.pop()?.remove();
        while (rulerCells.length < want) {
          const cell = document.createElement('div');
          cell.className = 'ruler-cell';
          const label = document.createElement('span');
          label.className = 'ruler-label';
          cell.appendChild(label);
          marks.appendChild(cell);
          rulerCells.push(cell);
        }
        for (let k = 0; k < rulerCells.length; k++) {
          const v = String((startIdx + k) * 10);
          const label = rulerCells[k]?.firstElementChild;
          if (label !== null && label !== undefined && label.textContent !== v) label.textContent = v;
        }
        // 前置占位（格区整体右移 startIdx 格）；宽变才写样式
        const spacerW = startIdx > 0 ? `${startIdx * cellW}px` : '0';
        if (rulerSpacer.style.width !== spacerW) rulerSpacer.style.width = spacerW;
        if (!rulerSpacer.parentNode) marks.insertBefore(rulerSpacer, marks.firstChild);
        rulerStart = startIdx;
        rulerEnd = endIdx;
      }
      // 列标线在尺子上的刻痕：按格内标记签名比对，未变不动 DOM
      const markerByCell = new Map<number, number[]>();
      for (const c of ctx.state.settings.showColumnMarkers === false ? [] : markerColumns(ctx.state.settings)) {
        const idx = Math.floor(c / 10);
        if (idx < startIdx || idx > endIdx) continue;
        const list = markerByCell.get(idx);
        if (list) list.push(c);
        else markerByCell.set(idx, [c]);
      }
      for (let k = 0; k < rulerCells.length; k++) {
        const cell = rulerCells[k];
        if (!cell) continue;
        const cols = markerByCell.get(startIdx + k);
        const sig = cols ? cols.join(',') : '';
        if ((cell.dataset.cols ?? '') === sig) continue;
        cell.dataset.cols = sig;
        for (const mk of [...cell.querySelectorAll('.ruler-marker')]) mk.remove();
        if (cols) for (const c of cols) {
          const m = document.createElement('div');
          m.className = 'ruler-marker';
          m.title = $tf('col.label', c);
          // 10ch 一格：格内偏移 = (c%10)/10 * 格宽（尺子起点已含行内边距，不再补经验偏移）
          m.style.left = `calc(${(c % 10) / 10} * 10ch)`;
          cell.appendChild(m);
        }
      }
      // 随文本横向滚动平移（刻度与列位对齐）
      marks.style.transform = `translateX(${-scrollX}px)`;
    };
    draw();
    let raf = 0;
    const onScroll = (): void => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(draw);
    };
    scroller.addEventListener('scroll', onScroll, { passive: true });
    window.addEventListener('resize', onScroll);
    // 容器宽变不伴随滚动事件（拖侧栏分隔条、开关右轨、行号槽变宽、滚动条出现）：观察滚动容器与
    // 内容列两个盒，任一尺寸一变即申请一帧重绘，起点 / 刻度区间与标签随之对齐新宽度
    let resize: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined') {
      resize = new ResizeObserver(onScroll);
      resize.observe(scroller);
      const column = scroller.querySelector('.cm-content') ?? scroller.firstElementChild;
      if (column) resize.observe(column);
    }
    bound = {
      el: scroller, draw,
      detach: () => {
        scroller.removeEventListener('scroll', onScroll);
        window.removeEventListener('resize', onScroll);
        resize?.disconnect();
        resize = null;
        cancelAnimationFrame(raf);
      },
    };
  }
  /** 撤销当前目标的监听并清空刻度（防叠加；下次绑定重新生成） */
  function unbindRuler(marks: HTMLElement): void {
    bound?.detach();
    bound = null;
    marks.replaceChildren();
    marks.style.transform = '';
    marks.style.marginLeft = '';
  }

  /** 对账入口（活动实例变化、设置变更、每次渲染）：有目标且「视图 → 列标尺」开启才占整行并绑定到它；
   *  目标换了就撤销旧目标的监听，无目标整行收起（高度为零）。
   *  轨顶几何随尺子可见性切换（no-ruler）——这是本模块唯一触及右轨容器的地方：只切类名，
   *  不碰显隐（右轨显隐只由右轨宿主决定）。 */
  function applyRulerVisible(): void {
    const ruler = document.querySelector('.ruler');
    if (!(ruler instanceof HTMLElement)) return;
    const target = ctx.state.settings.showRuler === false ? null : ctx.rulerTarget();
    ruler.style.display = target ? '' : 'none';
    document.getElementById('editorRail')?.classList.toggle('no-ruler', !target);
    if (target !== bound?.el) {
      const marks = document.getElementById('rulerMarks');
      if (marks) unbindRuler(marks);
      if (target && marks) bindRuler(marks, target);
    }
  }

  return {
    detachMarkerScroll, updateMarkers, applyRulerVisible,
    /** 当前绑定的滚动容器（测试桥与原生门禁据此核对「标尺属于当前显示的面」）；未绑定即 null */
    target: () => bound?.el ?? null,
  };
}
