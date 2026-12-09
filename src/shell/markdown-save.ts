import { serializeSaveText } from '../common/text';
import type { SaveStat } from '../common/ipc';
import type { MarkdownKernel } from '../markdown-view/pm/kernel';

export interface MarkdownSaveRequest {
  kernel: MarkdownKernel;
  isCurrent(): boolean;
  /** Invoked inside the queue so the caller reads the latest expected disk version. */
  write(content: string): Promise<SaveStat>;
  onSaved(stat: SaveStat, clean: boolean): void;
  newline?: string | null;
}

/** A single pending write per document. Queuing does not hold DOM or invoke the writer on input. */
export class MarkdownSaveQueue {
  // 末尾换行保持（契约 §4.2）：kernel.getMarkdown() 已按原文件特征保证非空文本以单个 \n 结尾；
  // 这里只按原文件行尾把 LF 转成 CRLF / CR 写盘，不另加减换行。
  private readonly tails = new WeakMap<MarkdownKernel, Promise<boolean>>();

  save(request: MarkdownSaveRequest): Promise<boolean> {
    const { kernel } = request;
    const previous = this.tails.get(kernel);
    const pending = (previous?.catch(() => false) ?? Promise.resolve()).then(async () => {
      if (!request.isCurrent()) return false;
      if (!kernel.dirty) return true;
      const snapshot = kernel.captureSave();
      const stat = await request.write(serializeSaveText(snapshot.text, request.newline));
      if (!request.isCurrent()) return false;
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
