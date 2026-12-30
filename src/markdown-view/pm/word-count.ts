// pm/word-count.ts —— ProseMirror 文档的字数统计：状态栏字数格与统计详情弹层共用。
//
// 性能：ProseMirror 文档不可变，未改动的节点在每次编辑后仍是同一个对象。统计因此按节点缓存（WeakMap），
// 新文档只重算真正改动的那条路径，其余全部命中缓存；状态栏每个滚动帧读到的都是 O(1) 查表结果，
// 不再为每个帧拼接整篇文档的文本。文本口径与源码面的统计来源在 common/text-stats.ts。
//
// 顶层块上万的文档第一次统计要把每个节点的文字各过一遍正则（四万块约三百毫秒），打开文档的那一帧因此多出一段整帧卡顿。
// 宿主登记了 onReady 时，这种文档按片扫描：每次调用只扫到时间预算为止，余下的排到空闲时段，扫完再通知宿主重画；
// 没扫完之前返回 null（状态栏保留上一次显示的字数）。
//
// 实例隔离：废除模块级单槽位全局异步状态，改为按实例作用域（WeakMap<object, WordCountSession>）与
// 按 ProseMirrorNode 进度表（WeakMap<PMNode, ScanProgress>）隔离，并提供独立请求句柄 API，
// 防止多标签切换时互相丢弃统计完成回调。
import type { Node as PMNode } from 'prosemirror-model';
import { addWordStats, emptyWordStats, type MarkdownWordStats, readingMinutes, textWordStats } from '../../common/text-stats';

export type { MarkdownWordStats } from '../../common/text-stats';

const nodeCache = new WeakMap<PMNode, MarkdownWordStats>();
const docCache = new WeakMap<PMNode, MarkdownWordStats>();

/** 不超过这么多顶层块的文档一次同步算完（含全部单测夹具与日常文档）；更大的按片扫描 */
const SYNC_BLOCK_LIMIT = 3000;
/** 按片扫描时一次扫描的时间预算（ms） */
const SCAN_BUDGET_MS = 6;
/** 等待空闲的上限（ms）：到了还没轮到空闲就先扫 */
const IDLE_TIMEOUT_MS = 500;

/** 单个文档的断点扫描进度：按 PMNode 隔离缓存，切回该文档时可断点续扫不从零返工。 */
interface ScanProgress {
  readonly doc: PMNode;
  next: number;
  readonly stats: MarkdownWordStats;
  blocks: number;
}

/** 单个实例/作用域的异步调度会话（不再共享进程级单槽位）。 */
interface WordCountSession {
  doc: PMNode | undefined;
  ticket: unknown;
  notify: (() => void) | undefined;
}

/** 独立异步字数统计请求句柄，可供多标签/多文档并行请求并独立取消。 */
export interface WordCountRequest {
  readonly doc: PMNode;
  cancel(): void;
}

const docProgress = new WeakMap<PMNode, ScanProgress>();
const sessions = new WeakMap<object, WordCountSession>();
/** 未传显式作用域时的默认会话锚（保持既有两参数单宿主语义兼容）。 */
const defaultScope: object = Object.create(null);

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

function progressFor(doc: PMNode): ScanProgress {
  let progress = docProgress.get(doc);
  if (!progress) {
    progress = { doc, next: 0, stats: emptyWordStats(), blocks: 0 };
    docProgress.set(doc, progress);
  }
  return progress;
}

/** 累加顶层块，扫到文末或时间预算为止；返回是否扫完 */
function advance(target: ScanProgress): boolean {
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

function complete(target: ScanProgress): MarkdownWordStats {
  const cached = docCache.get(target.doc);
  if (cached) {
    docProgress.delete(target.doc);
    return cached;
  }
  const { stats } = target;
  stats.blocks = target.blocks;
  stats.readingMinutes = readingMinutes(stats.cjkChars, stats.latinWords);
  docCache.set(target.doc, stats);
  docProgress.delete(target.doc);
  return stats;
}

function clearTicket(ticket: unknown): void {
  if (ticket === undefined) return;
  if (typeof cancelIdle === 'function') cancelIdle.call(globalThis, ticket as number);
  else clearTimeout(ticket as ReturnType<typeof setTimeout>);
}

function scheduleIdle(run: () => void): unknown {
  return typeof requestIdle === 'function'
    ? requestIdle.call(globalThis, run, { timeout: IDLE_TIMEOUT_MS })
    : setTimeout(run, 60);
}

function sessionFor(scope: object): WordCountSession {
  let session = sessions.get(scope);
  if (!session) {
    session = { doc: undefined, ticket: undefined, notify: undefined };
    sessions.set(scope, session);
  }
  return session;
}

function cancelSession(session: WordCountSession): void {
  clearTicket(session.ticket);
  session.ticket = undefined;
  session.notify = undefined;
  session.doc = undefined;
}

function scheduleSession(session: WordCountSession, doc: PMNode, onReady: () => void): void {
  // 同一作用域内以最后一次登记的回调为准
  session.doc = doc;
  session.notify = onReady;
  if (session.ticket !== undefined) return;
  const run = (): void => {
    session.ticket = undefined;
    const activeDoc = session.doc;
    if (!activeDoc) { session.notify = undefined; return; }
    if (docCache.has(activeDoc)) {
      const done = session.notify;
      session.notify = undefined;
      session.doc = undefined;
      done?.();
      return;
    }
    const target = progressFor(activeDoc);
    if (!advance(target)) {
      const nextNotify = session.notify ?? onReady;
      scheduleSession(session, activeDoc, nextNotify);
      return;
    }
    complete(target);
    const done = session.notify;
    session.notify = undefined;
    session.doc = undefined;
    done?.();
  };
  session.ticket = scheduleIdle(run);
}

/**
 * 文档的字数：块数是顶层非空内容块（分隔线这类没有内容的原子块不计）。
 * 结果按文档对象缓存——同一个文档反复读取不再遍历。给了 onReady 的大文档没扫完时返回 null，扫完由回调通知。
 * 传入 scope（如各标签页的视图/文档对象）可按实例完全隔离异步扫描会话，多标签切换互不丢弃回调。
 */
export function markdownWordStats(doc: PMNode, onReady?: () => void, scope: object = defaultScope): MarkdownWordStats | null {
  const cached = docCache.get(doc);
  if (cached) return cached;
  const session = sessionFor(scope);
  // 同一作用域内文档切换：作废该作用域旧文档的回调通知，但不影响其它作用域/标签的扫描与该文档已累积的断点进度
  if (session.doc && session.doc !== doc) cancelSession(session);
  const target = progressFor(doc);
  if (!advance(target) && onReady && doc.childCount > SYNC_BLOCK_LIMIT) {
    scheduleSession(session, doc, onReady);
    return null;
  }
  while (!advance(target)) { /* 没人接延后的结果：同步扫完 */ }
  if (session.doc === doc) cancelSession(session);
  return complete(target);
}

/**
 * 独立句柄模式的大文档字数统计：每次调用创建互不干扰的按文档隔离异步扫描任务，
 * 多标签/多面板并发调用时各自接收完成回调，绝不互相覆盖或丢弃。
 */
export function requestMarkdownWordStats(
  doc: PMNode,
  onReady: (stats: MarkdownWordStats) => void,
): { stats: MarkdownWordStats; handle: null } | { stats: null; handle: WordCountRequest } {
  const cached = docCache.get(doc);
  if (cached) return { stats: cached, handle: null };
  const target = progressFor(doc);
  if (doc.childCount <= SYNC_BLOCK_LIMIT || advance(target)) {
    while (!advance(target)) { /* 小文档同步扫完 */ }
    return { stats: complete(target), handle: null };
  }
  let cancelled = false;
  let ticket: unknown;
  const step = (): void => {
    ticket = undefined;
    if (cancelled) return;
    const ready = docCache.get(doc);
    if (ready) { onReady(ready); return; }
    const progress = progressFor(doc);
    if (!advance(progress)) {
      ticket = scheduleIdle(step);
      return;
    }
    onReady(complete(progress));
  };
  ticket = scheduleIdle(step);
  return {
    stats: null,
    handle: {
      doc,
      cancel(): void {
        if (cancelled) return;
        cancelled = true;
        clearTicket(ticket);
        ticket = undefined;
      },
    },
  };
}
