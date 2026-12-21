import { serializeSaveText } from '../common/text';
import type { SaveStat } from '../common/ipc';
import type { MarkdownKernel } from '../markdown-view/pm/kernel';
import type { MarkdownWriteReview } from '../markdown-view/pm/write-review';

export interface MarkdownSaveRequest {
  kernel: MarkdownKernel;
  isCurrent(): boolean;
  /** Invoked inside the queue so the caller reads the latest expected disk version. */
  write(content: string): Promise<SaveStat>;
  onSaved(stat: SaveStat, clean: boolean): void;
  onDetached?(stat: SaveStat): void;
  /** 若启用写出前复核（默认关闭以兼容旧调用方测试），遇到意外改写时不覆盖原件并回调此函数。 */
  reviewWrite?: boolean;
  onBlocked?(review: MarkdownWriteReview): void;
  newline?: string | null;
}

/** A single pending write per document. Queuing does not hold DOM or invoke the writer on input. */
export class MarkdownSaveQueue {
  private readonly tails = new WeakMap<MarkdownKernel, Promise<boolean>>();

  save(request: MarkdownSaveRequest): Promise<boolean> {
    const { kernel } = request;
    if (!request.isCurrent()) return Promise.resolve(false);
    const previous = this.tails.get(kernel);
    if (!previous && !kernel.dirty) return Promise.resolve(true);
    // 点击后继续输入的内容不能随队列中的这次请求一起写出。
    const snapshot = kernel.captureSave();
    const pending = (previous?.catch(() => false) ?? Promise.resolve()).then(async () => {
      if (!request.isCurrent()) return false;
      if ((kernel.savedRevision ?? -1) >= snapshot.revision) return !kernel.dirty;
      if (request.reviewWrite) {
        const review = kernel.reviewSave(snapshot);
        if (review.status !== 'ok') {
          request.onBlocked?.(review);
          return false;
        }
      }
      const stat = await request.write(serializeSaveText(snapshot.text, request.newline));
      if (!request.isCurrent()) {
        request.onDetached?.(stat);
        return false;
      }
      const clean = kernel.markSaved(snapshot);
      request.onSaved(stat, clean);
      return clean;
    });
    this.tails.set(kernel, pending);
    const release = () => { if (this.tails.get(kernel) === pending) this.tails.delete(kernel); };
    void pending.then(release, release);
    return pending;
  }

  async drain(kernel: MarkdownKernel): Promise<void> {
    while (this.tails.has(kernel)) await this.tails.get(kernel)?.catch(() => false);
  }
}
