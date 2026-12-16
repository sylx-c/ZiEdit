// pm/word-count.ts —— ProseMirror 文档的字数统计：状态栏字数格与统计详情弹层共用。
//
// 性能：ProseMirror 文档不可变，未改动的节点在每次编辑后仍是同一个对象。统计因此按节点缓存（WeakMap），
// 新文档只重算真正改动的那条路径，其余全部命中缓存；状态栏每个滚动帧读到的都是 O(1) 查表结果，
// 不再为每个帧拼接整篇文档的文本。文本口径与源码面的统计来源在 common/text-stats.ts。
//
// 顶层块上万的文档第一次统计要把每个节点的文字各过一遍正则（四万块约三百毫秒），打开文档的那一帧因此多出一段整帧卡顿。
// 宿主登记了 onReady 时，这种文档按片扫描：每次调用只扫到时间预算为止，余下的排到空闲时段，扫完再通知宿主重画；
// 没扫完之前返回 null（状态栏保留上一次显示的字数）。
import type { Node as PMNode } from 'prosemirror-model';
import { addWordStats, emptyWordStats, readingMinutes, textWordStats, type MarkdownWordStats } from '../../common/text-stats';

export type { MarkdownWordStats } from '../../common/text-stats';

const nodeCache = new WeakMap<PMNode, MarkdownWordStats>();
const docCache = new WeakMap<PMNode, MarkdownWordStats>();

/** 不超过这么多顶层块的文档一次同步算完（含全部单测夹具与日常文档）；更大的按片扫描 */
const SYNC_BLOCK_LIMIT = 3000;
/** 按片扫描时一次扫描的时间预算（ms） */
const SCAN_BUDGET_MS = 6;
/** 等待空闲的上限（ms）：到了还没轮到空闲就先扫 */
const IDLE_TIMEOUT_MS = 500;

/** 一次进行中的文档统计：next 是下一个还没累加的顶层块 */
type Scan = { doc: PMNode; next: number; stats: MarkdownWordStats; blocks: number };
let scan: Scan | undefined;
let ticket: unknown;
/** 扫完之后要通知的回调：以最后一次登记的为准（见 schedule） */
let notify: (() => void) | undefined;
const requestIdle = (globalThis as { requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number }).requestIdleCallback;
const cancelIdle = (globalThis as { cancelIdleCallback?: (id: number) => void }).cancelIdleCallback;

/** 子树内的文字统计（不含块数），按节点缓存。 */
function nodeTextStats(node: PMNode): MarkdownWordStats {
  const cached = nodeCache.get(node);
  if (cached) return cached;
  let stats: MarkdownWordStats;
  if (node.isText) {
    stats = textWordStats(node.text ?? '', 0);
  } else {
    stats = emptyWordStats();
    node.forEach(child => { addWordStats(stats, nodeTextStats(child)); });
  }
  nodeCache.set(node, stats);
  return stats;
}

/** 累加顶层块，扫到文末或时间预算为止；返回是否扫完 */
function advance(target: Scan): boolean {
  const { doc } = target;
  const started = performance.now();
  while (target.next < doc.childCount) {
    const child = doc.child(target.next++);
    addWordStats(target.stats, nodeTextStats(child));
    if (child.content.size > 0) target.blocks++;
    if (performance.now() - started >= SCAN_BUDGET_MS) return false;
  }
  return true;
}

function complete(target: Scan): MarkdownWordStats {
  const { stats } = target;
  stats.blocks = target.blocks;
  stats.readingMinutes = readingMinutes(stats.cjkChars, stats.latinWords);
  docCache.set(target.doc, stats);
  return stats;
}

function cancelScheduled(): void {
  if (ticket !== undefined) {
    if (typeof cancelIdle === 'function') cancelIdle.call(globalThis, ticket as number); else clearTimeout(ticket as ReturnType<typeof setTimeout>);
    ticket = undefined;
  }
  notify = undefined;
}

function schedule(onReady: () => void): void {
  // 以最后一次登记的为准：宿主每次来读统计都会把它此刻的回调交进来，先前登记的已经过时
  notify = onReady;
  if (ticket !== undefined) return;
  const run = (): void => {
    ticket = undefined;
    const target = scan;
    // 在途的扫描已被同步算完或被别的文档替换：这一回调无事可做
    if (!target) { notify = undefined; return; }
    if (!advance(target)) { schedule(notify ?? onReady); return; }
    scan = undefined;
    complete(target);
    const done = notify;
    notify = undefined;
    done?.();
  };
  ticket = typeof requestIdle === 'function' ? requestIdle.call(globalThis, run, { timeout: IDLE_TIMEOUT_MS }) : setTimeout(run, 60);
}

/**
 * 文档的字数：块数是顶层非空内容块（分隔线这类没有内容的原子块不计）。
 * 结果按文档对象缓存——同一个文档反复读取不再遍历。给了 onReady 的大文档没扫完时返回 null，扫完由回调通知。
 */
export function markdownWordStats(doc: PMNode, onReady?: () => void): MarkdownWordStats | null {
  const cached = docCache.get(doc);
  if (cached) return cached;
  // 文档变了：在途的扫描作废，从新文档的开头重来（没变过的节点命中节点缓存，几毫秒就追平）
  if (scan && scan.doc !== doc) { cancelScheduled(); scan = undefined; }
  scan ??= { doc, next: 0, stats: emptyWordStats(), blocks: 0 };
  const target = scan;
  if (!advance(target) && onReady && doc.childCount > SYNC_BLOCK_LIMIT) { schedule(onReady); return null; }
  while (!advance(target)) { /* 没人接延后的结果：同步扫完 */ }
  cancelScheduled();
  scan = undefined;
  return complete(target);
}
