// markdown-view/math-worker/priming —— 公式整批语义里「文档状态预排」在页面一侧的规则与主线程实现（客户端挑状态条目、主线程路径预排）。
//
// 编号 / 引用按整篇顺序解析。引用只认排版时已经登记的标签：前向引用（引用出现在被引公式之前）排到它时后文的标签还没定义，
// 会显示成问号。所以整批先预排一遍「定义文档状态」的条目（\label / \tag / AMS 编号环境 / 宏定义）拿到完整标签表，
// 再从头排整批并把标签表带进去。线程入口是 classic Worker、不能 import，同一份规则照抄在 math-worker.ts；
// math-worker.engine.test.ts 用随包引擎把线程这条路径的行为钉住。
import type { MathItem } from './math-worker-client';

/** 定义文档状态的公式特征：标签、显式编号、AMS 编号环境、宏定义。只引用不定义的 \ref、\eqref 不算。 */
const STATE_FEATURE = /\\label\s*\{|\\tag\s*?\{|\\begin\{(?:equation|align|gather|multline|flalign|alignat)\*?\}|\\(?:newcommand|renewcommand|providecommand|def|DeclareMathOperator)\b/;
/** 公式自己决定编号的写法：显式 \tag、\notag / \nonumber，或已经是环境。 */
const SELF_NUMBERED = /\\(?:tag\b|notag\b|nonumber\b|begin\b|end\b)/;

export const definesState = (source: string): boolean => STATE_FEATURE.test(source);

/** 行间公式带 \label 而没有自己的编号写法：按 equation 环境排版，引擎才给它自动编号、标签才有号可引——随包引擎对 $$…$$
 *  一律不编号，这样的 \label 登记下来是问号，\eqref 解析不了。带 \tag、\notag / \nonumber 或已是环境的保持原样。 */
export function numberedSource(item: Pick<MathItem, 'source' | 'display'>): string {
  return item.display && /\\label\s*\{/.test(item.source) && !SELF_NUMBERED.test(item.source)
    ? `\\begin{equation}${item.source}\\end{equation}` : item.source;
}

export const itemKey = (item: Pick<MathItem, 'source' | 'display'>): string => JSON.stringify([item.source, item.display]);

/** 引擎对同一个标签的第二次定义报的错（线程与主线程路径排出来的错误串）。 */
export const duplicateLabelError = (error: string | undefined): boolean => /^MATH_SYNTAX: Label '.*' multiply defined$/.test(error ?? '');

/** 同一条源码第几次出现：重复标签按「第几次出现」认，同文的两条只报后一条。 */
export class Occurrences {
  private readonly counts = new Map<string, number>();
  next(key: string): number { const nth = (this.counts.get(key) ?? 0) + 1; this.counts.set(key, nth); return nth; }
}

/** 引擎的编号 / 标签状态：随包引擎 4.1.3 把它挂在 tex 输入器的 parseOptions 上。结构对不上（换了引擎）就不预排。 */
/** 标签表要经 tags 现取：引擎每次重置都会换一个新的标签表对象，提前存下引用会写进已经作废的那一份。 */
export interface TagState { tags: { allLabels: Record<string, unknown> }; options: { ignoreDuplicateLabels?: boolean } }
export interface Priming { labels: Record<string, unknown>; duplicates: Array<{ key: string; nth: number; error: string }> }

/** 预排状态条目，再把整份标签表带进重排后的文档状态。reset 重置引擎状态并重开沙箱；typeset 排一条，只看它报不报重复标签（产物丢弃）。 */
export async function primeState(seeds: readonly MathItem[], state: TagState, reset: () => Promise<void>, typeset: (item: MathItem) => Promise<{ error?: string }>): Promise<Priming> {
  const occurrences = new Occurrences();
  const duplicates: Priming['duplicates'] = [];
  for (const seed of seeds) {
    const key = itemKey(seed);
    const nth = occurrences.next(key);
    const error = (await typeset(seed)).error;
    if (duplicateLabelError(error)) duplicates.push({ key, nth, error: error! });
  }
  const priming: Priming = { labels: { ...state.tags.allLabels }, duplicates };
  await reset();
  // 标签表整份带进来，后文定义的标签在它之前的引用里已经可解析。带进来的标签会让整批里的 \label 都像重复定义，这一遍关掉这项检查；
  // 真正的重复标签按预排结果照旧报出（见 duplicateIn）
  state.options.ignoreDuplicateLabels = true;
  Object.assign(state.tags.allLabels, priming.labels);
  return priming;
}

/** 这第 nth 次出现的源码在预排里报过重复标签时，返回那条错误；否则 undefined。 */
export const duplicateIn = (priming: Priming | null | undefined, key: string, nth: number): string | undefined =>
  priming?.duplicates.find(entry => entry.key === key && entry.nth === nth)?.error;
