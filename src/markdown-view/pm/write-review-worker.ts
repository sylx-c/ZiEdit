// write-review-worker —— Markdown 后台写回复核线程。
// 与主线程共享 reviewCandidateTextAgainstOutline 单一实现，仅用于大文档后台恢复快照的
// 离线重解析与未改动源段核对，避免阻塞主线程连续打字。
import { reviewCandidateTextAgainstOutline, type MarkdownWriteReview, type ReviewAgainstOutlineInput } from './write-review';

type WorkerReply =
  | { readonly ok: true; readonly review: MarkdownWriteReview }
  | { readonly ok: false; readonly error: string };

self.addEventListener('message', (event: MessageEvent<ReviewAgainstOutlineInput>) => {
  try {
    const review = reviewCandidateTextAgainstOutline(event.data);
    const reply: WorkerReply = { ok: true, review };
    self.postMessage(reply);
  } catch (error) {
    const reply: WorkerReply = {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    };
    self.postMessage(reply);
  }
});
