// tests/helpers/pm-window-harness.ts —— 视口窗口 jsdom 集成测试的公共夹具：真实内核 + 真实阅读面，版面用一套确定的假几何驱动
// （jsdom 没有排版；每个顶层块固定 40px 高 + 10px 间隙，滚动容器高 300px）。由 ac-018-window-surface / ac-018-window-editing 共用。
// 注意：导出的符号里 `vi` 相关的钩子在导入时登记（afterEach），须由测试文件静态导入；
// src/ 下的测试（如 pm/window/block-window.test.ts）也导入它，所以这份夹具须过 tsc。
import { setTimeout as sleep } from 'node:timers/promises';
import { required } from '../required';
import { afterEach, expect, vi } from 'vitest';
import { createMarkdownKernel, MarkdownSurface, preloadBlockWindow } from '../../src/markdown-view/pm/view';
import type { MarkdownInputOptions } from '../../src/markdown-view/pm/input-rules';
import { PLACEHOLDER_CLASS, SPACER_CLASS } from '../../src/markdown-view/pm/window/placeholder';

export const BLOCK_PX = 40, GAP_PX = 10, SLOT_PX = BLOCK_PX + GAP_PX, VIEWPORT_PX = 300, SCROLLER_TOP = 100;
/** 假版面里表格行的高度（真实行）。 */
export const ROW_PX = 30;
/** 个别块被改成的高度（模拟图片加载、公式出图之后块变高）；没登记的块按标准高度。 */
export const heightOverrides = new WeakMap<Element, number>();

export let layoutOptions: LayoutOptions = {};
/** 假版面的字号比例：块高与间隙按它缩放（模拟缩放比例变化后的版面）。 */
export const px = (value: number): number => value * (layoutOptions.scale ?? 1);

/** 引擎实际使用的长度：向下取到最小单位。 */
export const engineUsed = (pxValue: number): number => { const unit = layoutOptions.engineUnit; return unit ? Math.floor(pxValue / unit + 1e-9) * unit : pxValue; };
export const isBox = (element: Element | null): boolean => !!element && !(element as HTMLElement).hidden;
/** 块的上外边距（引擎使用的值）：标题可以另设，其余 10px。 */
export const marginTopOf = (element: Element | null): number => engineUsed(px(element?.tagName === 'H2' ? layoutOptions.headingMarginTop ?? GAP_PX : GAP_PX));
/** element 之后的间隙：与下一块的折叠外边距（取较大者）；下一块不在版面里时只有自己的下外边距。 */
export const gapAfter = (element: Element): number => {
  let next = element.nextElementSibling;
  while (next && !isBox(next)) next = next.nextElementSibling;
  return Math.max(engineUsed(px(GAP_PX)), next ? marginTopOf(next) : 0);
};

/**
 * 版面里一个顶层子元素占的高度：占位不进布局；合并占位按它写下的高度（整像素的粗段 + 不足一像素的细段，见 layout-unit.ts），
 * 其后紧跟下一块的上外边距（占位自己没有外边距）；真实块固定 40px 高 + 折叠后的间隙（被改过高度的块按改后的高度）。
 */
export function layoutHeight(element: Element): number {
  const style = (element as HTMLElement).style;
  if ((element as HTMLElement).hidden) return 0;
  if (element.classList.contains('md-window-spacer')) {
    let next = element.nextElementSibling;
    while (next && !isBox(next)) next = next.nextElementSibling;
    return engineUsed((parseFloat(style.height) || 0) + (parseFloat(style.paddingTop) || 0)) + (next ? marginTopOf(next) : 0);
  }
  if (element.classList.contains(PLACEHOLDER_CLASS)) return 0;
  return (heightOverrides.get(element) ?? boxHeight(element)) + gapAfter(element);
}

/** 一个盒子的内容高：表格按它的行累加（合并占位行按写下的高度），其余固定 BLOCK_PX。 */
export function boxHeight(element: Element): number {
  if (element.tagName !== 'TABLE') return px(BLOCK_PX);
  return [...(element as HTMLTableElement).rows].reduce((sum, row) => sum + rowHeight(row), 0);
}

/** 表格行在假版面里的高度（真实行 ROW_PX；合并占位行按写下的高度，行间没有外边距）。 */
export function rowHeight(element: Element): number {
  const style = (element as HTMLElement).style;
  if ((element as HTMLElement).hidden) return 0;
  if (element.classList.contains('md-window-spacer')) return engineUsed((parseFloat(style.height) || 0) + (parseFloat(style.paddingTop) || 0));
  if (element.classList.contains(PLACEHOLDER_CLASS)) return 0;
  return heightOverrides.get(element) ?? px(ROW_PX);
}

/** jsdom 的真实 getComputedStyle：假版面只改顶层块的外边距，其余属性原样给出。模块加载时取一次（同一测试里装两层假版面也不会自己套自己）。 */
export const realComputedStyle = window.getComputedStyle.bind(window);

// jsdom 没有 Range 的几何：ProseMirror 在可编辑形态下会读页面选区的矩形（selectionchange、点击命中、滚动定位），
// 给它空结果而不是抛错——PM 对「没有矩形」本就有处理分支。
if (!Range.prototype.getClientRects) {
  Range.prototype.getClientRects = (): DOMRectList => [] as unknown as DOMRectList;
  Range.prototype.getBoundingClientRect = (): DOMRect => ({ x: 0, y: 0, top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0 }) as DOMRect;
}

/** 安装假版面：滚动容器的 scrollTop / scrollHeight / clientHeight 与各元素的矩形都由它给出；写 scrollTop 会派发 scroll 事件。 */
export function installLayout(options: LayoutOptions = {}) {
  layoutOptions = options;
  const tops = new WeakMap<Element, number>();
  const contentHeight = (element: Element): number => {
    const prose = element.querySelector('.md-prose');
    return prose ? [...prose.children].reduce((sum, child) => sum + layoutHeight(child), 0) : 0;
  };
  vi.spyOn(Element.prototype, 'clientHeight', 'get').mockImplementation(function (this: Element) {
    return this.classList.contains('md-pm-scroll') ? VIEWPORT_PX : 0;
  });
  vi.spyOn(Element.prototype, 'clientWidth', 'get').mockImplementation(function (this: Element) {
    return this.classList.contains('md-prose') || this.classList.contains('md-pm-scroll') ? layoutOptions.width ?? 700 : 0;
  });
  vi.spyOn(Element.prototype, 'scrollHeight', 'get').mockImplementation(function (this: Element) {
    return this.classList.contains('md-pm-scroll') ? contentHeight(this) : 0;
  });
  vi.spyOn(Element.prototype, 'scrollTop', 'get').mockImplementation(function (this: Element) { return tops.get(this) ?? 0; });
  vi.spyOn(Element.prototype, 'scrollTop', 'set').mockImplementation(function (this: Element, value: number) {
    const limit = Math.max(0, contentHeight(this) - VIEWPORT_PX);
    const next = Math.max(0, Math.min(limit, value));
    if (next === (tops.get(this) ?? 0)) return;
    tops.set(this, next);
    this.dispatchEvent(new Event('scroll'));
  });
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
    const rect = (top: number, height: number, width: number) => ({ top, bottom: top + height, left: 0, right: width, width, height, x: 0, y: top, toJSON: () => ({}) }) as DOMRect;
    const scroller = this.closest('.md-pm-scroll');
    const scrollTop = scroller ? tops.get(scroller) ?? 0 : 0;
    if (this.classList.contains('md-pm-scroll')) return rect(SCROLLER_TOP, VIEWPORT_PX, 700);
    if (this.classList.contains('md-prose')) return rect(SCROLLER_TOP - scrollTop, contentHeight(this), 700);
    // 表格行：真实行固定 ROW_PX（占位行不进布局；合并占位行按它写下的高度，行间没有外边距）
    if (this.tagName === 'TR') {
      const table = this.closest('table');
      const tableTop = table ? table.getBoundingClientRect().top : SCROLLER_TOP;
      let y = 0;
      for (let sibling = this.previousElementSibling; sibling; sibling = sibling.previousElementSibling) y += rowHeight(sibling);
      const height = (this as HTMLElement).hidden || this.classList.contains(PLACEHOLDER_CLASS) ? layoutHeight(this) : heightOverrides.get(this) ?? ROW_PX;
      return rect(tableTop + y, height, 700);
    }
    // 单元格：宽随文字长度（列宽锁定要按内容量）
    if (this.tagName === 'TD' || this.tagName === 'TH') return rect(0, ROW_PX, (this.textContent?.length ?? 0) * 5 + 20);
    if (this.parentElement?.classList.contains('md-prose')) {
      let y = 0;
      for (let sibling = this.previousElementSibling; sibling; sibling = sibling.previousElementSibling) y += layoutHeight(sibling);
      // 真实块的盒子高 40px，它后面跟着 10px 的间隙
      const height = (this as HTMLElement).hidden || this.classList.contains(PLACEHOLDER_CLASS) ? layoutHeight(this) : heightOverrides.get(this) ?? boxHeight(this);
      return rect(SCROLLER_TOP - scrollTop + y, height, 700);
    }
    return rect(0, 0, 0);
  });
  // 假版面给顶层块 10px 的上下外边距（与 10px 间隙一致；标题的上外边距可另设），其余属性原样给出
  vi.spyOn(window, 'getComputedStyle').mockImplementation((element: Element, pseudo?: string | null) => {
    const style = realComputedStyle(element, pseudo);
    if (element.parentElement?.classList.contains('md-prose') && (element.matches('p, h2'))) {
      Object.defineProperty(style, 'marginTop', { configurable: true, get: () => `${px(element.tagName === 'H2' ? layoutOptions.headingMarginTop ?? GAP_PX : GAP_PX)}px` });
      Object.defineProperty(style, 'marginBottom', { configurable: true, get: () => `${px(GAP_PX)}px` });
    }
    // 阅读栏的计算字号（窗口控制器据此判断排版环境是否变了）；不设则原样给出
    if (layoutOptions.fontSizePx !== undefined && element.classList.contains('md-prose')) {
      Object.defineProperty(style, 'fontSize', { configurable: true, get: () => `${layoutOptions.fontSizePx}px` });
    }
    return style;
  });
  // jsdom 没有 scrollIntoView：按「块顶对齐滚动容器顶」实现，与真实浏览器的 block:'start' 一致
  Element.prototype.scrollIntoView = function (this: Element) {
    const scroller = this.closest('.md-pm-scroll');
    if (scroller) scroller.scrollTop += this.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
  };
  return {
    /** 视口顶落在哪个顶层块（按假版面算）。 */
    topIndex(scroller: HTMLElement): number {
      const children = [...required(scroller.querySelector('.md-prose')).children];
      const top = tops.get(scroller) ?? 0;
      let y = 0;
      for (let index = 0; index < children.length; index++) {
        const height = layoutHeight(children[index]);
        if (height > 0 && y + height > top) return index;
        y += height;
      }
      return children.length - 1;
    },
    /** 视口顶那一块的块内偏移（px）。 */
    offsetInTop(scroller: HTMLElement): number {
      const slot = px(SLOT_PX);
      return scroller.scrollTop - this.topIndex(scroller) * slot;
    },
    /** 容器变窄 / 变宽（px）：窗口控制器经尺寸通知得知，阅读栏的内容宽度随之变化。 */
    setWidth(width: number): void { layoutOptions.width = width; },
    /** 缩放比例变化：块高与间隙按比例缩放，阅读栏的计算字号同步（宿主改字号即改根元素上的字号变量）。 */
    setScale(scale: number, fontSizePx = 15 * scale): void { layoutOptions.scale = scale; layoutOptions.fontSizePx = fontSizePx; },
  };
}

/** 语料：每个序号恰好一个顶层块；序号是 10 的倍数时是标题。 */
export function paragraphs(count: number): string {
  return Array.from({ length: count }, (_, index) => (index % 10 === 0 ? `## H${index}\n\n` : `Marker-${index} paragraph text.\n\n`)).join('');
}

export interface LayoutOptions {
  /** 假引擎的最小长度单位（px）：样式里的长度向下取整到它（Chromium 的做法）；不传表示不取整。 */
  engineUnit?: number;
  /** 标题的上外边距（计算样式的值，px）。引擎按最小单位向下取整后使用——计算值与使用值可以差不到一个单位。 */
  headingMarginTop?: number;
  /** 紧跟在合并占位之后的标题的上外边距（px，计算样式的值；引擎按最小单位向下取整后使用）。 */
  headingMarginAfterSpacer?: number;
  /** 假版面的字号比例：块高与间隙按它缩放（默认 1）。 */
  scale?: number;
  /** 阅读栏的内容宽度（px，默认 700）。 */
  width?: number;
  /** 阅读栏的计算字号（px）；不设则原样给出。 */
  fontSizePx?: number;
}

export const mounted: MarkdownSurface[] = [];
export const unhandled: unknown[] = [];
export const onError = (event: ErrorEvent): void => { unhandled.push(event.error); };
afterEach(() => {
  for (const surface of mounted) surface.destroy();
  mounted.length = 0;
  document.body.replaceChildren();
  vi.restoreAllMocks();
  window.removeEventListener('error', onError);
  delete (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView;
  expect(unhandled).toEqual([]);
  unhandled.length = 0;
});

export const flush = async (): Promise<void> => { for (let i = 0; i < 6; i++) await Promise.resolve(); };
/** 等渲染队列跑过几帧（rAF → 定时器推进）：挂载后推迟到首绘之后的工作（如整表列宽补量）靠它落定。 */
export const settleFrames = async (): Promise<void> => { for (let i = 0; i < 6; i++) await sleep(25); };

export async function open(source: string, mode: 'md' | 'wysiwyg' = 'md', input?: MarkdownInputOptions, layoutOptions: LayoutOptions = {}) {
  const layout = installLayout(layoutOptions);
  window.addEventListener('error', onError);
  const host = document.createElement('div');
  document.body.append(host);
  const kernel = createMarkdownKernel({ mode, source, input });
  if (kernel.windowNodeViews) await preloadBlockWindow();
  const surface = new MarkdownSurface(host, 'C:\\doc.md', kernel);
  mounted.push(surface);
  await flush();
  const scroller = host.querySelector('.md-pm-scroll') as HTMLElement;
  return { surface, kernel, host, layout, scroller, view: required(kernel.view) };
}
export const childrenOf = (view: NonNullable<MarkdownSurface['kernel']['view']>) => [...view.dom.children] as HTMLElement[];
/** 撑高度的合并占位：带占位类名，但在布局里。 */
export const isSpacer = (element: Element) => element.classList.contains(SPACER_CLASS);
/** 合并占位写下的高度：整像素的粗段 + 不足一像素的细段。 */
export const spacerHeight = (element: Element) => (parseFloat((element as HTMLElement).style.height) || 0) + (parseFloat((element as HTMLElement).style.paddingTop) || 0);
/** 普通占位：窗口外的空占位，不进布局。 */
export const isPlaceholder = (element: Element) => element.classList.contains(PLACEHOLDER_CLASS) && !isSpacer(element);
export const isOffWindow = (element: Element) => element.classList.contains(PLACEHOLDER_CLASS);
