// pm/window/window-policy.ts —— 窗口化的策略常量与纯判定（不依赖其它窗口模块，避免插件与控制器互相引用）。
import type { Node as ProseMirrorNode } from 'prosemirror-model';
import { DEFAULT_LAYOUT, blockMarginsEm, estimateBlockHeight } from './height-memory';

/** 视口上下各保留的余量（px）。按像素余量换算真实块上限；1–2 之间取中。 */
export const OVERSCAN_PX = 1500;
/** 视口高度还不知道时（首次换窗前、脱离文档的宿主）按这个高度估：一屏加两倍余量。 */
export const PROVISIONAL_VIEWPORT_PX = 800;
/** 顶层容器的直接子块多到这个数就给它开二级窗口（大表格的行、长列表的项）。 */
const CHILD_WINDOW_MIN_COUNT = 48;

/** 二级窗口的容器类型：直接子块是块的顶层节点。 */
const CHILD_CONTAINER_TYPES: ReadonlySet<string> = new Set([
  'table', 'bullet_list', 'ordered_list', 'blockquote', 'callout', 'footnote_def', 'html_align', 'details',
]);

/** 文档是否大到需要窗口化，三条任一成立：顶层块数过线；内容量过线；单个容器（大表格 / 长列表）的直接子块数过线。小文档整篇呈现，走原来的渲染路径。 */
const WINDOW_MIN_BLOCKS = 256;
const WINDOW_MIN_CHARS = 128 * 1024;

/** 窗口的总体开关：关闭后回到整篇呈现，用于对比与排障。 */
let windowingEnabled = true;
export function isWindowingEnabled(): boolean { return windowingEnabled; }
export function setWindowingEnabled(enabled: boolean): void { windowingEnabled = !!enabled; }

/**
 * 即时渲染的按需视图开关：达到窗口化门槛的文档在渲染预览与即时渲染两种形态下都按视口窗口呈现，
 * 形态切换只改可编辑态、不整篇重建（受控实验五项指标通过后正式启用）。
 * 关闭时即时渲染让位回整篇的默认渲染（对照与排障用）。
 */
let windowEditingEnabled = true;
export function isWindowEditingEnabled(): boolean { return windowEditingEnabled; }
export function setWindowEditingEnabled(enabled: boolean): void { windowEditingEnabled = !!enabled; }

/**
 * 滚动触发的迟滞换窗是否推迟到当前帧渲染之后（默认开）。换窗要把新进入窗口的块建出来并强制排版（重内容实测 11–18ms），
 * 跟处理滚轮的主帧挤在一起会把这一帧顶到 20–30ms，下一主帧整拍迟到。迟滞余量还有 600px，推后一帧只多滚过几十像素。
 * 夹具里写 scrollTop 会同步派发 scroll 事件并随即检查版面，测试环境关掉它走同步路径；选区、跳转、重排触发的换窗不受此开关影响。
 */
let scrollSwapDeferralEnabled = true;
export function isScrollSwapDeferralEnabled(): boolean { return scrollSwapDeferralEnabled; }
export function setScrollSwapDeferralEnabled(enabled: boolean): void { scrollSwapDeferralEnabled = !!enabled; }
export function windowEligible(doc: ProseMirrorNode): boolean {
  if (doc.childCount >= WINDOW_MIN_BLOCKS || doc.content.size >= WINDOW_MIN_CHARS) return true;
  for (let index = 0; index < doc.childCount; index++) {
    const child = doc.child(index);
    if (CHILD_CONTAINER_TYPES.has(child.type.name) && child.childCount >= WINDOW_MIN_BLOCKS) return true;
  }
  return false;
}

/** 首次换窗前的临时区间：从文首起，到估算高度够一屏加两倍余量为止（不为整篇算指纹，只看头几十块）。 */
export function provisionalRange(doc: ProseMirrorNode, overscanPx = OVERSCAN_PX, viewportPx = PROVISIONAL_VIEWPORT_PX): { parent: -1; first: number; last: number } {
  let height = 0, last = 0;
  const budget = viewportPx + 2 * overscanPx;
  for (let index = 0; index < doc.childCount; index++) {
    if (height >= budget) break;
    const node = doc.child(index);
    height += estimateBlockHeight(node) + blockMarginsEm(node.type.name)[1] * DEFAULT_LAYOUT.fontSizePx;
    last = index + 1;
  }
  return { parent: -1, first: 0, last };
}

/** 一段呈现区间：parent 为 -1 表示文档的直接子块，否则是顶层容器块的起始位置；[first, last) 是 parent 的子块序号。 */
export interface BlockRange {
  parent: number;
  first: number;
  last: number;
}

/** 这个顶层容器要不要二级窗口：直接子块是块的类型，且子块数过线。只看节点本身，与窗口区间无关。 */
export function isChildContainer(node: ProseMirrorNode): boolean {
  return CHILD_CONTAINER_TYPES.has(node.type.name) && node.childCount >= CHILD_WINDOW_MIN_COUNT;
}

/** 二级窗口首次挂载前的临时子块上界：仅覆盖一屏加两倍余量，避免巨型表格首帧构造数千行旋即被占位回收。 */
function provisionalChildLast(container: ProseMirrorNode, overscanPx = OVERSCAN_PX, viewportPx = PROVISIONAL_VIEWPORT_PX): number {
  let height = 0, last = 0;
  const budget = viewportPx + 2 * overscanPx;
  for (let index = 0; index < container.childCount; index++) {
    if (height >= budget) break;
    height += estimateBlockHeight(container.child(index));
    last = index + 1;
  }
  return Math.max(1, Math.min(container.childCount, last));
}

/**
 * 挂载时的初始区间：顶层临时区间，加上其中每个二级窗口容器的首屏加余量临时子区间。
 * 容器在 ranges 中登记后，窗口外的子块从首个挂载帧即以轻量占位呈现，不再全量构建再丢弃。
 */
export function initialRanges(doc: ProseMirrorNode): BlockRange[] {
  const top = provisionalRange(doc);
  const ranges: BlockRange[] = [top];
  let start = 0;
  for (let index = 0; index < top.last; index++) {
    const node = doc.child(index);
    if (isChildContainer(node)) ranges.push({ parent: start, first: 0, last: provisionalChildLast(node) });
    start += node.nodeSize;
  }
  return ranges;
}
