// markdown-view/code-worker-client —— 离线代码高亮 Worker 的共享客户端（PM 代码块 NodeView 用）。
//
// 协议与 code-highlight.ts 相同（请求 { id, language, source } → 应答 { id, tokens | error }），区别是 Worker 与结果缓存
// 按页面共享：渲染预览里成片的静态 <pre> 与即时渲染里无 CM 语言包的子实例都走这里，不为每个代码块各开一个 Worker。
// 源码编辑面（text-view）仍用 code-highlight.ts 自带的实例与视口窗口逻辑，互不影响。
//
// 安全：Worker 只回 span 的 class 与 UTF-16 范围，源码永远只以文本节点进入 DOM（不拼 HTML）；
// 随包 highlight.js 与 third-languages 由 Worker 内部按固定同源路径加载（code-worker.ts），不接受文档提供的脚本路径。
import type { CodeToken } from './code-tokens';

/** 单块着色的源码上限。由 100 字符提到 1 MiB：旧实现对任意长度的代码块都有高亮，
 *  统一 PM 后原上限让大代码块在预览里退化成纯文本。超过 1 MiB 的块仍按无高亮呈现（仍可选可复制）；
 *  主线程一侧的大块回写由 NodeView 分片完成（pm/nodeviews/code.ts），不一次性铺几万个 span。 */
export const WORKER_HIGHLIGHT_MAX_CHARS = 1024 * 1024;
/** 单次请求等待应答的上限：到期按无高亮解析，不让等待项永久留在表里、让同一内容的后续请求一直跟着悬挂。
 *  只放弃这一个请求，不终止 Worker：请求在 Worker 里排队串行处理，排在后面的要等前面的算完，
 *  按入队时间计超时后如果连 Worker 一起终止，大文档里成片代码块的着色会整批丢掉。 */
export const WORKER_REPLY_TIMEOUT_MS = 30_000;
/** 着色结果缓存预算（按「键长度 + token 数 × 24」计）：容得下一个 1 MiB 大块的结果（源码键 + 约 30 万 token），
 *  超出时按最近最少使用逐出。 */
const CACHE_CHARS = 8 * 1024 * 1024;

interface Waiting {
  key: string; resolve: (tokens: CodeToken[]) => void; reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

let worker: Worker | null = null;
let failed = false;
let sequence = 0;
const waiting = new Map<number, Waiting>();
/** 在途请求按内容键合并：同一块代码的并发请求（静态呈现 + 子实例）只发一次消息。 */
const inflight = new Map<string, Promise<CodeToken[]>>();
const cache = new Map<string, CodeToken[]>();
let cacheSize = 0;

function fail(error: unknown): void {
  failed = true;
  for (const entry of waiting.values()) { clearTimeout(entry.timer); entry.reject(error instanceof Error ? error : new Error(String(error))); }
  waiting.clear();
  inflight.clear();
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
      if (!entry) return; // 等待项已因超时清掉：迟到的应答直接忽略
      clearTimeout(entry.timer);
      waiting.delete(data.id);
      // 单块失败（未随包语言、解析异常）只让这一块按无高亮呈现，不影响其它块与 Worker 本身
      const tokens = data.error ? [] : (data.tokens ?? []);
      cache.set(entry.key, tokens);
      cacheSize += entry.key.length + tokens.length * 24;
      while (cache.size > 64 || cacheSize > CACHE_CHARS) {
        const oldest = cache.keys().next().value!;
        cacheSize -= oldest.length + cache.get(oldest)!.length * 24;
        cache.delete(oldest);
      }
      entry.resolve(tokens);
    };
    created.onerror = () => fail(new Error('Offline code highlighter failed to load'));
    worker = created;
    return worker;
  } catch (error) {
    fail(error);
    return null;
  }
}

/** 取某段源码的着色 token（按语言 + 内容缓存，在途请求合并）。Worker 不可用 / 已失败 / 超长 / 空输入一律解析为空数组，永不拒绝。 */
export function workerCodeTokens(language: string, source: string): Promise<CodeToken[]> {
  if (!language || !source || source.length > WORKER_HIGHLIGHT_MAX_CHARS) return Promise.resolve([]);
  const key = `${language}\u0000${source}`;
  const cached = cache.get(key);
  if (cached) return Promise.resolve(cached);
  const running = inflight.get(key);
  if (running) return running;
  const target = ensureWorker();
  if (!target) return Promise.resolve([]);
  const request = new Promise<CodeToken[]>((resolve, reject) => {
    const id = ++sequence;
    const timer = setTimeout(() => {
      if (!waiting.delete(id)) return;
      console.warn(`Markdown code highlight timed out (language "${language}")`);
      reject(new Error('Offline code highlighter did not reply'));
    }, WORKER_REPLY_TIMEOUT_MS);
    waiting.set(id, { key, resolve, reject, timer });
    try {
      target.postMessage({ id, language, source });
    } catch (error) {
      // 发送失败（如数据无法克隆）：这一项等不到应答，立即清掉并拒绝，不在表里留下悬挂条目
      clearTimeout(timer);
      waiting.delete(id);
      reject(error instanceof Error ? error : new Error(String(error)));
    }
  }).catch(() => []).finally(() => inflight.delete(key));
  inflight.set(key, request);
  return request;
}

/** 测试钩子：清空共享 Worker 与缓存。 */
export function __resetCodeWorkerClientForTest(): void {
  worker?.terminate();
  worker = null;
  failed = false;
  for (const entry of waiting.values()) clearTimeout(entry.timer);
  waiting.clear();
  inflight.clear();
  cache.clear();
  cacheSize = 0;
}

/** 测试钩子：仍在等待应答的请求数（悬挂条目会体现在这里）。 */
export function __pendingCodeWorkerRequestsForTest(): number {
  return waiting.size;
}
