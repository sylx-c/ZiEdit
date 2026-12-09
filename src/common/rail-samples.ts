// 缩略图采样的纯逻辑：排序、有界采样、制表符换算与比例钳位。
// 零 DOM、零运行时依赖，供缩略图组件与各右轨适配器（流式文本 / 旧文档 / 渲染面）共用同一口径：
// 适配器用 summarizeLine 在取到原文时产出摘要（原文缓存淘汰后摘要仍能绘图），组件用 sampleCount /
// sampleLineNumbers / barGeometry / trackRatio 采样与定位。
// 依赖方向：只从 ./rail-surface 引入类型；不得引用任何视图或壳层模块。
import type { MmSpan, MinimapAbstractSample } from './rail-surface';

/** 一张地图最多绘制的样本数（目标数最多 400） */
export const MAX_SAMPLES = 400;
/** 制表位宽度（列），与编辑区缺省 tabSize 一致 */
export const TAB_WIDTH = 4;
/** 条纹高度与条距（像素）：一个槽位 3px */
export const BAR_HEIGHT = 2;
export const BAR_GAP = 1;
/** 满宽映射的列数（行长压缩下限：更长的行封顶满宽） */
export const FULL_COLS = 150;
/** 缩进偏移封顶（预留右侧有效长度） */
export const MAX_INDENT = 55;
/** 条纹最短长度（%） */
const MIN_LENGTH = 4;

/** 轨道可绘制的样本数：按槽位取样，最多 400；短文收敛到实际行数，不重复铺满 */
export function sampleCount(trackHeight: number, total: number): number {
  return Math.max(1, Math.min(MAX_SAMPLES, Math.floor(trackHeight / (BAR_HEIGHT + BAR_GAP)), total));
}

/** 第 index 个槽位（共 count 个）对应的显示行（1-based）：取槽位中点 */
export function slotDisplayLine(index: number, count: number, total: number): number {
  return Math.max(1, Math.round(((index + 0.5) / count) * total));
}

/** 去重升序（非法行号丢弃）：离散请求只提交地图实际需要的真实行号 */
export function sortLineNumbers(lines: Iterable<number>): number[] {
  const unique = new Set<number>();
  for (const line of lines) if (Number.isInteger(line) && line >= 1) unique.add(line);
  return [...unique].sort((a, b) => a - b);
}

/** 本轮采样地址：各槽位中点行经 realLineOf（显示行 → 真实行，缺省恒等）后去重升序，即按全文次序排列 */
export function sampleLineNumbers(count: number, total: number, realLineOf?: (dispLine: number) => number): number[] {
  const lines: number[] = [];
  for (let i = 0; i < count; i++) {
    const dispLine = slotDisplayLine(i, count, total);
    lines.push(realLineOf ? realLineOf(dispLine) : dispLine);
  }
  return sortLineNumbers(lines);
}

/** 字符 index 处的显示列（自行首从 0 起）：Tab 推进到下一个制表位，其余字符 1 列 */
export function columnAt(text: string, index: number): number {
  let column = 0;
  const end = Math.min(text.length, Math.max(0, index));
  for (let i = 0; i < end; i++) {
    column = text.charCodeAt(i) === 9 ? Math.ceil((column + 1) / TAB_WIDTH) * TAB_WIDTH : column + 1;
  }
  return column;
}

/** 行摘要：可见缩进列、有效内容列数与换算到列的语法段。空行与纯空白行 cols 为 0（已知内容，不是待取）。
 *  缩进与长度在行尾换行、行尾空白之外计算；语法段按字符区间折算到列区间，越界或空段丢弃。 */
export function summarizeLine(options: {
  line: number;
  text: string;
  revision: number;
  kind?: MinimapAbstractSample['kind'];
  spans?: readonly MmSpan[];
}): MinimapAbstractSample {
  const text = options.text.replace(/[\r\n]+$/, '');
  const lead = text.match(/^[ \t]*/)![0];
  const body = text.slice(lead.length).replace(/[ \t]+$/, '');
  const indent = columnAt(text, lead.length);
  const cols = body ? columnAt(text, lead.length + body.length) - indent : 0;
  const sample: MinimapAbstractSample = { revision: options.revision, address: { line: options.line }, indent, cols };
  if (options.kind) sample.kind = options.kind;
  if (options.spans) {
    sample.spans = [];
    for (const span of options.spans) {
      const from = columnAt(text, span.from);
      const to = columnAt(text, span.to);
      if (to > from) sample.spans.push({ from, to, cls: span.cls });
    }
  }
  return sample;
}

/** 条纹几何（轨道百分比）：缩进封顶 MAX_INDENT，内容最短 4% 且不超出轨道；length 是含缩进的总长 */
export function barGeometry(sample: { indent: number; cols: number }): { indent: number; length: number } {
  const indent = Math.min(MAX_INDENT, Math.max(0, sample.indent) * 100 / FULL_COLS);
  const content = Math.min(100 - indent, Math.max(MIN_LENGTH, Math.max(0, sample.cols) * 100 / FULL_COLS));
  return { indent, length: indent + content };
}

/** 轨道纵向偏移（像素，自可用区顶边起）→ [0,1] 比例：拖出边界钳位；
 *  最后一个可点击像素行（偏移 ≥ 内高 − 1）映射文末 1，底边一击即达文末。 */
export function trackRatio(offset: number, innerHeight: number): number {
  const inner = Math.max(1, innerHeight);
  if (offset >= inner - 1) return 1;
  return Math.min(1, Math.max(0, offset / inner));
}
