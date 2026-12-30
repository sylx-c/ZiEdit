// pm/window/placeholder.ts —— 等高占位与滚动补偿（D02；§3.4、§5.2）。
// ProseMirror 要求文档里的每个节点都有一个对应的 DOM 节点。窗口外的块在页面里只剩一个空占位：不建子结构，
// 不进布局（display:none），因此也不进辅助树。窗口上下两侧的占位区各由一个「合并占位」撑出整段高度，
// 滚动条的总高度与整篇呈现时一致；高度来自布局表（layout-table.ts）。
import type { Node as ProseMirrorNode } from 'prosemirror-model';
import { joinedLength, splitLength, toUnits } from './layout-unit';

export const PLACEHOLDER_CLASS = 'md-window-ph';
export const SPACER_CLASS = 'md-window-spacer';

/** 占位元素的标签：表格行、列表项的占位只在撑高度时进入布局，标签必须与真实节点同类；其余一律用 div。 */
export function placeholderTag(node: ProseMirrorNode): string {
  switch (node.type.name) {
    case 'table_row': return 'tr';
    case 'list_item':
    case 'task_item': return 'li';
    default: return 'div';
  }
}

/** 窗口外块的占位节点：空元素，默认不进布局（见 pm/styles.css 的 .md-window-ph）。 */
export function createPlaceholder(document: Document, node: ProseMirrorNode): HTMLElement {
  const element = document.createElement(placeholderTag(node));
  element.className = PLACEHOLDER_CLASS;
  element.hidden = true;
  return element;
}

/** 各合并占位此刻写着的高度（引擎最小单位的整数倍，见 layout-unit.ts）：对齐时按它加减。 */
const spacerUnits = new WeakMap<HTMLElement, number>();

/** 撑高度的盒子：表格行在单元格里撑（跨满整行），其余就是占位自己。 */
function spacerBox(element: HTMLElement): HTMLElement {
  if (element.tagName !== 'TR') return element;
  let cell = element.firstElementChild as HTMLTableCellElement | null;
  if (!cell) {
    cell = element.ownerDocument.createElement('td');
    cell.colSpan = 1000;
    element.append(cell);
  }
  return cell;
}

/**
 * 把一个占位设成「合并占位」：撑起恰好 heightPx 的高度（对齐到引擎的最小单位）。
 * 高度分两段写（layout-unit.ts）：整像素的粗段写 height，不足一像素的细段写上内边距——
 * 盒子按内容盒计高，两段相加正好落在所要的单位上，几十万像素的高度也不差一个单位。
 */
export function setSpacer(element: HTMLElement, heightPx: number): void {
  // 只撑占位：真实块被当成占位撑起来、再被 clearSpacer 藏掉，是「公式卡在加载态」的真凶（真机 dense-500k：留到出图的块
  // 与主区间在 liveRuns 里重叠，末段之后的那一块其实是真实块）。不是占位就什么都不做。
  if (!element.classList.contains(PLACEHOLDER_CLASS)) return;
  setSpacerUnits(element, toUnits(heightPx));
}

/** 把合并占位设成恰好 units 个单位高。 */
export function setSpacerUnits(element: HTMLElement, units: number): void {
  const { coarse, fine } = splitLength(units);
  const box = spacerBox(element);
  // 表格行自身与单元格同高；细段只写在单元格上（行的高由单元格撑出）
  if (box !== element) element.style.height = `${coarse}px`;
  box.style.boxSizing = 'content-box';
  box.style.height = `${coarse}px`;
  // 样式表里合并占位的内边距带 !important：细段是高度的一部分，行内声明同样带 !important 才盖得住
  box.style.setProperty('padding-top', `${fine}px`, 'important');
  element.hidden = false;
  element.classList.add(SPACER_CLASS);
  spacerUnits.set(element, joinedLength({ coarse, fine }));
}

/** 合并占位此刻的高度（单位数）；不是合并占位或从没写过时为 0。 */
export function spacerUnitCount(element: HTMLElement): number {
  return spacerUnits.get(element) ?? 0;
}

/** 撤销合并占位：回到不进布局的普通占位（载入入口一并撤掉）。只对占位元素生效——真实块绝不能被藏起来。 */
export function clearSpacer(element: HTMLElement): void {
  if (!element.classList.contains(PLACEHOLDER_CLASS)) { spacerUnits.delete(element); return; }
  element.hidden = true;
  element.classList.remove(SPACER_CLASS);
  element.removeAttribute('data-spacer-edge');
  element.style.height = '';
  // 不在这里建单元格：从没撑过高度的行占位必须保持「没有子元素」
  const box = element.tagName === 'TR' ? element.firstElementChild as HTMLElement | null : element;
  if (box) { box.style.height = ''; box.style.removeProperty('padding-top'); box.style.boxSizing = ''; }
  spacerUnits.delete(element);
  element.querySelector(`.${MORE_CLASS}`)?.remove();
}

export const MORE_CLASS = 'md-window-more';

/** 程序化恢复焦点的载入入口：它的聚焦不该再次触发载入。 */
const refocusing = new WeakSet<HTMLElement>();
/** 各载入入口此刻的载入动作（占位还在页面里时入口元素复用，只换动作）。 */
const activators = new WeakMap<HTMLElement, () => void>();
/** 各入口上一次因为得到焦点而载入的时刻：紧接着的同一次操作里再来的点击不算又一次。 */
const loadedByFocusAt = new WeakMap<HTMLElement, number>();
/** 一次操作（点击、读屏的「激活」）里，聚焦与其后的点击相继到来的时间跨度。 */
const SAME_OPERATION_MS = 250;

/**
 * 给合并占位挂上「载入」入口（「辅助工具读取」：视口外内容按需换窗）。
 * 读屏与键盘用户到不了滚动条拖不到的地方：这个按钮在辅助树里可读、可聚焦、可激活，激活或聚焦时把占位那一侧的
 * 下一批内容换进窗口。它不占高度、平时不可见（可见区与整篇呈现逐像素一致），聚焦时显形。
 * 一次操作只载入一段：点击与读屏的「激活」都会先让按钮得到焦点（已经载入一段），紧随其后的点击事件不再载入第二段。
 * 占位元素还在页面里时入口元素原样复用——读屏软件手里的元素不会因为一次换窗就过期。
 */
export function setLoadControl(spacer: HTMLElement, side: 'before' | 'after', label: string, activate: () => void): HTMLButtonElement {
  let button = spacer.querySelector<HTMLButtonElement>(`.${MORE_CLASS}`);
  if (!button) {
    const created = spacer.ownerDocument.createElement('button');
    created.type = 'button';
    created.addEventListener('focus', () => {
      if (refocusing.has(created)) return;
      loadedByFocusAt.set(created, performance.now());
      activators.get(created)?.();
    });
    created.addEventListener('click', event => {
      event.preventDefault();
      event.stopPropagation();
      const loadedAt = loadedByFocusAt.get(created);
      if (loadedAt !== undefined && performance.now() - loadedAt < SAME_OPERATION_MS) return;
      activators.get(created)?.();
    });
    (spacer.tagName === 'TR' ? spacer.firstElementChild ?? spacer : spacer).append(created);
    button = created;
  }
  button.className = `${MORE_CLASS} ${MORE_CLASS}-${side}`;
  button.textContent = label;
  activators.set(button, activate);
  return button;
}

/** 把焦点交给新的载入入口而不触发载入、也不让浏览器为它滚动。 */
export function refocusLoadControl(button: HTMLElement | null): void {
  if (!button?.isConnected) return;
  refocusing.add(button);
  try { button.focus({ preventScroll: true }); } finally { refocusing.delete(button); }
}

/**
 * 换窗后的滚动补偿量（px）：参照块（换窗前后都在页面里、位于视口顶或其下的块）顶边挪了多少，
 * 内容在视口里就挪了多少；滚动位置跟着挪同样的量，读者眼前的内容不动。
 * 任一次读不到参照（例如视口整屏落在尚未呈现的区域）就不补偿。亚像素噪声不补。
 */
export function scrollCompensation(refTopBefore: number | null | undefined, refTopAfter: number | null | undefined): number {
  if (refTopBefore == null || refTopAfter == null || !Number.isFinite(refTopBefore) || !Number.isFinite(refTopAfter)) return 0;
  const delta = refTopAfter - refTopBefore;
  return Math.abs(delta) >= 0.5 ? delta : 0;
}

/**
 * 窗口下方合并占位的高度：窗口末块之后的高度槽之和，加回被折叠掉的间隙。
 * 整篇呈现时末块与下一块之间取两个外边距的较大者；换成占位后只剩末块自己的下外边距，差出的部分补进占位高度。
 */
export function bottomSpacerHeight(remaining: number, prevMarginBottomPx: number, nextMarginTopPx: number): number {
  return Math.max(0, remaining + Math.max(0, nextMarginTopPx - prevMarginBottomPx));
}
