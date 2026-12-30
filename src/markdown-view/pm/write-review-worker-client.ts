// write-review-worker-client —— 大文档后台写回复核的一次性 Worker 客户端。
// 每次复核结束后立即 terminate 回收线程，确保关闭标签或静置时零残留 Worker。
import type { MarkdownWriteReview, ReviewAgainstOutlineInput } from './write-review';

const WORKER_TIMEOUT_MS = 30_000;

type WorkerReply =
  | { readonly ok: true; readonly review: MarkdownWriteReview }
  | { readonly ok: false; readonly error: string };

/**
 * 在后台 Worker 执行一次完整写回复核；无 Worker 环境或线程加载失败时返回 null 交由调用方回退主线程。
 */
export function reviewMarkdownInWorker(input: ReviewAgainstOutlineInput): Promise<MarkdownWriteReview | null> {
  if (typeof Worker === 'undefined') return Promise.resolve(null);
  return new Promise(resolve => {
    let worker: Worker | null = null;
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (result: MarkdownWriteReview | null): void => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      try { worker?.terminate(); } catch { /* ignore */ }
      worker = null;
      resolve(result);
    };
    try {
      worker = new Worker(new URL('./write-review-worker.ts', import.meta.url), { type: 'module' });
      timer = setTimeout(() => finish(null), WORKER_TIMEOUT_MS);
      worker.onmessage = (event: MessageEvent<WorkerReply>) => {
        const data = event.data;
        finish(data?.ok ? data.review : null);
      };
      worker.onerror = () => finish(null);
      worker.postMessage(input);
    } catch {
      finish(null);
    }
  });
}
