// @vitest-environment jsdom
// 视口窗口的占位与滚动补偿（009 A 阶段）：占位不进布局、合并占位撑高度、换窗补偿量的计算。
import { afterEach, describe, expect, it, vi } from 'vitest';

// 文件里给 performance.now 装过桩：每个用例结束还原，冻结的时钟不漏到后面的用例
afterEach(() => vi.restoreAllMocks());
import { markdownSchema as schema } from '../schema';
import { joinedLength, layoutUnitPx, toUnits } from './layout-unit';
import {
  PLACEHOLDER_CLASS, SPACER_CLASS, bottomSpacerHeight, clearSpacer, createPlaceholder, placeholderTag, refocusLoadControl, scrollCompensation,
  setLoadControl, setSpacer, spacerUnitCount,
} from './placeholder';

describe('占位节点', () => {
  it('空元素、默认不进布局；表格行与列表项用同类标签（撑高度时才进布局）', () => {
    const paragraph = createPlaceholder(document, schema.nodes.paragraph.create());
    expect(paragraph.tagName).toBe('DIV');
    expect(paragraph.hidden).toBe(true);
    expect(paragraph.className).toBe(PLACEHOLDER_CLASS);
    expect(paragraph.childElementCount).toBe(0);
    expect(placeholderTag(schema.nodes.table_row.create())).toBe('tr');
    expect(placeholderTag(schema.nodes.list_item.create(null, schema.nodes.paragraph.create()))).toBe('li');
    expect(placeholderTag(schema.nodes.task_item.create())).toBe('li');
    expect(placeholderTag(schema.nodes.code_block.create())).toBe('div');
  });
});

describe('合并占位（撑住滚动条的那一个）', () => {
  /** 合并占位此刻的高度：整像素的粗段（height）加上不足一像素的细段（padding-top）。 */
  const writtenHeight = (element: HTMLElement): number =>
    (parseFloat(element.style.height) || 0) + (parseFloat(element.style.paddingTop) || 0);

  it('普通占位：解除隐藏、挂上类名、写入高度；撤销后回到不进布局', () => {
    const element = createPlaceholder(document, schema.nodes.paragraph.create());
    setSpacer(element, 1234.5);
    expect(element.hidden).toBe(false);
    expect(element.classList.contains(SPACER_CLASS)).toBe(true);
    expect(element.style.boxSizing).toBe('content-box');
    // 写下去的比目标多出不到四分之一个单位（引擎取整后恰好是目标）
    expect(writtenHeight(element) - 1234.5).toBeGreaterThanOrEqual(0);
    expect(writtenHeight(element) - 1234.5).toBeLessThan(layoutUnitPx() * 0.5);
    expect(spacerUnitCount(element)).toBe(toUnits(1234.5));
    clearSpacer(element);
    expect(element.hidden).toBe(true);
    expect(element.classList.contains(SPACER_CLASS)).toBe(false);
    expect(element.style.height).toBe('');
    expect(element.style.paddingTop).toBe('');
    expect(element.style.boxSizing).toBe('');
    expect(spacerUnitCount(element)).toBe(0);
  });

  it('高度精确到引擎的最小单位：整像素写 height，零头写 padding-top，盒子按内容盒计高，两段之和恰是所要的单位数', () => {
    const element = createPlaceholder(document, schema.nodes.paragraph.create());
    const unit = layoutUnitPx(), perPixel = Math.round(1 / unit);
    const coarsePx = 1543209, fineUnits = 37; // 一百五十多万像素再带零头：单精度的样式长度分不清相邻单位
    const units = coarsePx * perPixel + fineUnits;
    setSpacer(element, units * unit);
    expect(parseFloat(element.style.height)).toBe(coarsePx);
    expect(element.style.paddingTop).toBe(`${(fineUnits + 0.25) * unit}px`); // 多写四分之一个单位：引擎向下取整或四舍五入都落在同一格
    expect(spacerUnitCount(element)).toBe(units);
    expect(joinedLength({ coarse: parseFloat(element.style.height), fine: parseFloat(element.style.paddingTop) })).toBe(units);
    // 不是整数个单位的像素值：四舍五入到最近的单位
    setSpacer(element, 10 * unit + 0.4 * unit);
    expect(spacerUnitCount(element)).toBe(10);
    setSpacer(element, 10 * unit + 0.6 * unit);
    expect(spacerUnitCount(element)).toBe(11);
    setSpacer(element, 9 * unit + 0.6 * unit);
    expect(spacerUnitCount(element)).toBe(10);
  });

  it('表格行在单元格里撑高度，单元格跨满整行；撤销时连单元格的高度一起清', () => {
    const row = createPlaceholder(document, schema.nodes.table_row.create());
    setSpacer(row, 4800);
    const cell = row.firstElementChild as HTMLTableCellElement;
    expect(row.tagName).toBe('TR');
    expect(cell.tagName).toBe('TD');
    expect(cell.colSpan).toBe(1000);
    expect(cell.style.height).toBe('4800px');
    expect(cell.style.boxSizing).toBe('content-box');
    expect(cell.style.getPropertyPriority('padding-top')).toBe('important'); // 样式表里的占位内边距带 !important
    expect(row.style.height).toBe('4800px');
    setSpacer(row, 5000);
    expect(row.firstElementChild).toBe(cell); // 复用同一个单元格
    clearSpacer(row);
    expect(cell.style.height).toBe('');
    expect(cell.style.paddingTop).toBe('');
    expect(cell.style.getPropertyPriority('padding-top')).toBe('');
    expect(row.hidden).toBe(true);
  });

  it('坏高度按 0 处理', () => {
    const element = createPlaceholder(document, schema.nodes.paragraph.create());
    setSpacer(element, -50);
    expect(element.style.height).toBe('0px');
    expect(element.style.paddingTop).toBe('0px');
    setSpacer(element, NaN);
    expect(element.style.height).toBe('0px');
  });

  it('从没撑过高度的行占位不会被撤销出一个单元格来：普通占位必须没有子元素', () => {
    const row = createPlaceholder(document, schema.nodes.table_row.create());
    clearSpacer(row);
    expect(row.childElementCount).toBe(0);
    expect(row.hidden).toBe(true);
  });
});

describe('载入入口（contracts/responsive-surface.md §4「辅助工具读取」）', () => {
  it('挂在合并占位里、是个有名字的原生按钮（辅助树可读、可聚焦、可激活）；点击激活；撤销占位时一并撤掉', () => {
    const spacer = createPlaceholder(document, schema.nodes.paragraph.create());
    setSpacer(spacer, 3000);
    const activate = vi.fn();
    const button = setLoadControl(spacer, 'after', '载入后面的内容（后面还有 63 块未显示）', activate);
    expect(button.tagName).toBe('BUTTON');
    expect(button.type).toBe('button');
    expect(button.textContent).toBe('载入后面的内容（后面还有 63 块未显示）');
    expect(button.className).toBe('md-window-more md-window-more-after');
    expect(spacer.querySelector('.md-window-more')).toBe(button);
    button.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    expect(activate).toHaveBeenCalledTimes(1);
    clearSpacer(spacer);
    expect(spacer.querySelector('.md-window-more')).toBeNull();
  });

  it('表格行的入口在单元格里；聚焦即激活，程序化恢复焦点不激活', () => {
    const row = createPlaceholder(document, schema.nodes.table_row.create());
    setSpacer(row, 4800);
    const activate = vi.fn();
    const button = setLoadControl(row, 'before', '载入前面的内容', activate);
    expect(button.closest('td')).toBe(row.firstElementChild);
    row.append = row.append; // 占位要进文档才能聚焦
    document.body.append(row);
    button.focus();
    expect(activate).toHaveBeenCalledTimes(1);
    refocusLoadControl(button);
    expect(activate).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(button);
    row.remove();
    setLoadControl(row, 'before', '再来一个', activate); // 重复挂载只保留一个入口
    expect(row.querySelectorAll('.md-window-more')).toHaveLength(1);
  });

  it('一次操作只载入一段：得到焦点已经载入，紧随其后的点击不再载入；隔开之后的点击照常载入；占位还在时入口元素复用、动作换新', () => {
    const row = createPlaceholder(document, schema.nodes.table_row.create());
    setSpacer(row, 4800);
    const first = vi.fn(), second = vi.fn();
    const button = setLoadControl(row, 'after', '载入后面的内容', first);
    document.body.append(row);
    // 读屏的「激活」与鼠标点击都先让按钮得到焦点：那一下已经载入了一段，同一次操作里跟着来的点击不算又一次
    button.focus();
    button.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    expect(first).toHaveBeenCalledTimes(1);
    // 同一个占位还在页面里：入口元素原样复用（读屏软件手里的元素不过期），名字与动作换成新的
    expect(setLoadControl(row, 'after', '再来一段', second)).toBe(button);
    expect(button.textContent).toBe('再来一段');
    vi.spyOn(performance, 'now').mockReturnValue(performance.now() + 1000);
    button.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    expect(second).toHaveBeenCalledTimes(1);
    row.remove();
  });
});

describe('换窗补偿量（contracts/responsive-surface.md §3.3、§3.4）', () => {
  it('参照块挪了多少，滚动位置就补多少；亚像素噪声与缺读数不补', () => {
    expect(scrollCompensation(100, 132)).toBe(32);
    expect(scrollCompensation(100, 68)).toBe(-32);
    expect(scrollCompensation(100, 100.3)).toBe(0);
    expect(scrollCompensation(null, 40)).toBe(0);
    expect(scrollCompensation(100, undefined)).toBe(0);
    expect(scrollCompensation(NaN, 10)).toBe(0);
  });

  it('合并占位只撑占位元素：真实块被当成占位时不改样式、不被藏起来（否则公式会永远卡在加载态——结果到了却因为块被藏而不写）', () => {
    const live = document.createElement('p'); live.className = ''; live.textContent = 'real block';
    const placeholder = createPlaceholder(document, schema.node('paragraph'));
    setSpacer(live, 300);
    expect(live.style.height).toBe('');
    expect(live.classList.contains(SPACER_CLASS)).toBe(false);
    setSpacer(placeholder, 300);
    expect(placeholder.hidden).toBe(false);
    expect(spacerUnitCount(placeholder)).toBeGreaterThan(0);
    // 撤销：占位回到不进布局；真实块原样
    clearSpacer(placeholder);
    expect(placeholder.hidden).toBe(true);
    expect(live.hidden).toBe(false);
    expect(live.isConnected).toBe(false);
    clearSpacer(live);
    expect(live.hidden).toBe(false);
  });

  it('下方合并占位 = 末块之后的高度 + 被折叠掉的间隙', () => {
    expect(bottomSpacerHeight(3000, 9, 21)).toBe(3012); // 末块下 9、下一块上 21：整篇时取 21，换成占位后只剩 9
    expect(bottomSpacerHeight(3000, 14, 9)).toBe(3000);
    expect(bottomSpacerHeight(-10, 0, 0)).toBe(0);
  });
});
