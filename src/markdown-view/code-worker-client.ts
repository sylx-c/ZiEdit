// markdown-view/code-worker-client —— 离线代码高亮 Worker 的共享客户端（PM 代码块 NodeView 用）。
//
// 协议与 code-highlight.ts 相同（请求 { id, language, source } → 应答 { id, tokens | error }），区别是 Worker 与结果缓存
// 按页面共享：渲染预览里成片的静态 <pre> 与即时渲染里无 CM 语言包的子实例都走这里，不为每个代码块各开一个 Worker。
// 主线程维护优先级限流队列（editor > visible > prefetch，同时在途 <= MAX_INFLIGHT），并支持按 AbortSignal 取消未发出的过期请求。
//
// 安全：Worker 只回 span 的 class 与 UTF-16 范围，源码永远只以文本节点进入 DOM（不拼 HTML）；
// 随包 highlight.js 与 third-languages 由 Worker 内部按固定同源路径加载（code-worker.ts），不接受文档提供的脚本路径。
import type { CodeToken } from './code-tokens';

/** 单块着色的源码上限。超过 1 MiB 的块仍按无高亮呈现（仍可选可复制）；主线程一侧的大块回写由 NodeView 分片完成。 */
export const WORKER_HIGHLIGHT_MAX_CHARS = 1024 * 1024;
/** 单次请求发出后等待应答的上限：到期按无高亮解析，只放弃该请求而不终止共享 Worker。 */
export const WORKER_REPLY_TIMEOUT_MS = 30_000;
/** 同时送入 Worker 排队计算的请求上限，避免几十个代码块同时占满消息通道阻塞首屏交互。 */
export const MAX_INFLIGHT = 2;
/** 着色结果缓存预算（按「键长度 + token 数 × 24」计），超出时按最近最少使用逐出。 */
const CACHE_CHARS = 8 * 1024 * 1024;

export type CodeHighlightPriority = 'editor' | 'visible' | 'prefetch';

export interface CodeHighlightRequestOptions {
  priority?: CodeHighlightPriority;
  signal?: AbortSignal;
}

const PRIORITY_RANK: Readonly<Record<CodeHighlightPriority, number>> = {
  editor: 3,
  visible: 2,
  prefetch: 1,
};

interface Listener {
  priority: number;
  resolve: (tokens: CodeToken[]) => void;
  cleanup?: () => void;
}

interface QueuedJob {
  key: string;
  language: string;
  source: string;
  priority: number;
  order: number;
  listeners: Set<Listener>;
  dispatched: boolean;
}

interface Waiting {
  job: QueuedJob;
  timer: ReturnType<typeof setTimeout>;
}

let worker: Worker | null = null;
let failed = false;
let sequence = 0;
let queueOrder = 0;
const waiting = new Map<number, Waiting>();
const jobsByKey = new Map<string, QueuedJob>();
const pendingQueue: QueuedJob[] = [];
const cache = new Map<string, CodeToken[]>();
let cacheSize = 0;

function settleJob(job: QueuedJob, tokens: CodeToken[]): void {
  if (jobsByKey.get(job.key) === job) jobsByKey.delete(job.key);
  const idx = pendingQueue.indexOf(job);
  if (idx >= 0) pendingQueue.splice(idx, 1);
  const listeners = [...job.listeners];
  job.listeners.clear();
  for (const listener of listeners) {
    listener.cleanup?.();
    listener.resolve(tokens);
  }
}

function storeCache(key: string, tokens: CodeToken[]): void {
  cache.set(key, tokens);
  cacheSize += key.length + tokens.length * 24;
  while (cache.size > 64 || cacheSize > CACHE_CHARS) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    const oldTokens = cache.get(oldest);
    cacheSize -= oldest.length + (oldTokens ? oldTokens.length * 24 : 0);
    cache.delete(oldest);
  }
}

function fail(error: unknown): void {
  failed = true;
  for (const entry of waiting.values()) {
    clearTimeout(entry.timer);
    settleJob(entry.job, []);
  }
  waiting.clear();
  for (const job of [...pendingQueue]) settleJob(job, []);
  pendingQueue.length = 0;
  jobsByKey.clear();
  worker?.terminate();
  worker = null;
  console.warn('Markdown code highlight unavailable', error);
}

function ensureWorker(): Worker | null {
  if (failed || typeof Worker === 'undefined') return null;
  if (worker) return worker;
  try {
    const created = new Worker(new URL('./code-worker.ts', import.meta.url));
    created.onmessage = event => {
      const data = event.data as { id: number; tokens?: CodeToken[]; error?: string };
      const entry = waiting.get(data.id);
      if (!entry) return;
      clearTimeout(entry.timer);
      waiting.delete(data.id);
      const tokens = data.error ? [] : (data.tokens ?? []);
      storeCache(entry.job.key, tokens);
      settleJob(entry.job, tokens);
      drainQueue();
    };
    created.onerror = () => fail(new Error('Offline code highlighter failed to load'));
    worker = created;
    return worker;
  } catch (error) {
    fail(error);
    return null;
  }
}

function pickNextJob(): QueuedJob | null {
  let bestIdx = -1;
  let best: QueuedJob | null = null;
  for (let i = 0; i < pendingQueue.length; i++) {
    const candidate = pendingQueue[i];
    if (!candidate) continue;
    if (
      !best
      || candidate.priority > best.priority
      || (candidate.priority === best.priority && candidate.order < best.order)
    ) {
      best = candidate;
      bestIdx = i;
    }
  }
  if (bestIdx >= 0) pendingQueue.splice(bestIdx, 1);
  return best;
}

function drainQueue(): void {
  if (failed || waiting.size >= MAX_INFLIGHT || pendingQueue.length === 0) return;
  const target = ensureWorker();
  if (!target) {
    for (const job of [...pendingQueue]) settleJob(job, []);
    return;
  }
  while (waiting.size < MAX_INFLIGHT && pendingQueue.length > 0) {
    const job = pickNextJob();
    if (!job) break;
    if (job.listeners.size === 0) {
      if (jobsByKey.get(job.key) === job) jobsByKey.delete(job.key);
      continue;
    }
    const id = ++sequence;
    job.dispatched = true;
    const timer = setTimeout(() => {
      if (!waiting.delete(id)) return;
      console.warn(`Markdown code highlight timed out (language "${job.language}")`);
      settleJob(job, []);
      drainQueue();
    }, WORKER_REPLY_TIMEOUT_MS);
    waiting.set(id, { job, timer });
    try {
      target.postMessage({ id, language: job.language, source: job.source });
    } catch {
      clearTimeout(timer);
      waiting.delete(id);
      settleJob(job, []);
    }
  }
}

/**
 * 取某段源码的着色 token（按语言 + 内容缓存，在途与排队请求按内容键合并，按优先级限流派发）。
 * Worker 不可用 / 已失败 / 超长 / 空输入 / 已取消一律解析为空数组，永不拒绝。
 */
export function workerCodeTokens(
  language: string,
  source: string,
  options?: CodeHighlightRequestOptions,
): Promise<CodeToken[]> {
  if (!language || !source || source.length > WORKER_HIGHLIGHT_MAX_CHARS) return Promise.resolve([]);
  if (options?.signal?.aborted) return Promise.resolve([]);
  const key = `${language}\u0000${source}`;
  const cached = cache.get(key);
  if (cached) return Promise.resolve(cached);
  const target = ensureWorker();
  if (!target) return Promise.resolve([]);

  const priority = PRIORITY_RANK[options?.priority ?? 'visible'];
  let job = jobsByKey.get(key);
  if (job) {
    if (priority > job.priority) job.priority = priority;
  } else {
    job = {
      key,
      language,
      source,
      priority,
      order: ++queueOrder,
      listeners: new Set(),
      dispatched: false,
    };
    jobsByKey.set(key, job);
    pendingQueue.push(job);
  }

  const activeJob = job;
  return new Promise<CodeToken[]>(resolve => {
    const listener: Listener = { resolve, priority };
    const signal = options?.signal;
    if (signal) {
      const onAbort = (): void => {
        if (!activeJob.listeners.delete(listener)) return;
        listener.cleanup = undefined;
        // 若所有监听者均已取消且任务尚未发往 Worker，立即从待发队列摘除
        if (!activeJob.dispatched && activeJob.listeners.size === 0) {
          const idx = pendingQueue.indexOf(activeJob);
          if (idx >= 0) pendingQueue.splice(idx, 1);
          if (jobsByKey.get(activeJob.key) === activeJob) jobsByKey.delete(activeJob.key);
        } else if (!activeJob.dispatched && listener.priority === activeJob.priority) {
          // 只按仍在等待结果的视图调度，防止已离场的编辑器让预取任务插队。
          activeJob.priority = 0;
          for (const other of activeJob.listeners) activeJob.priority = Math.max(activeJob.priority, other.priority);
        }
        resolve([]);
      };
      listener.cleanup = () => signal.removeEventListener('abort', onAbort);
      signal.addEventListener('abort', onAbort, { once: true });
    }
    activeJob.listeners.add(listener);
    drainQueue();
  });
}

/** 测试钩子：清空共享 Worker、待发队列与缓存。 */
export function __resetCodeWorkerClientForTest(): void {
  worker?.terminate();
  worker = null;
  failed = false;
  for (const entry of waiting.values()) clearTimeout(entry.timer);
  waiting.clear();
  pendingQueue.length = 0;
  jobsByKey.clear();
  cache.clear();
  cacheSize = 0;
  queueOrder = 0;
}

/** 测试钩子：仍在等待 Worker 应答与排队待发的请求总数。 */
export function __pendingCodeWorkerRequestsForTest(): number {
  return waiting.size + pendingQueue.length;
}
