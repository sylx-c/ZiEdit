import { parseError } from './errors';
import { errorText, humanizeBackendError, t, tf } from './i18n';
import { resultLabelKey } from './i18n/errors';
import type { SaveStat } from './ipc';

export interface WriteReceipt {
  state: 'written' | 'review';
  /** 仅允许更新原会话的已写基线。清除未保存标记还要核对当前内容修订。 */
  applyToSession: boolean;
  message: string | null;
  error?: unknown;
}

function withTarget(target: string | undefined, message: string): string {
  return target ? `${target} · ${message}` : message;
}

/** current 由发起方按会话、路径和保存代次复核。迟到不改变原操作的实际结果。 */
export function writeReceipt(stat: SaveStat | undefined | null, current: boolean, target?: string): WriteReceipt {
  const version = stat?.version;
  if (!stat || !Number.isSafeInteger(stat.len) || stat.len < 0 || !Number.isSafeInteger(stat.modifiedMs) || stat.modifiedMs < 0
    || (version && (version.absent || version.len !== stat.len || version.modifiedMs !== stat.modifiedMs))) {
    return { state: 'review', applyToSession: false, message: withTarget(target, t('operation.review')) };
  }
  const messages = current ? [] : [t('operation.staleWrite')];
  for (const warning of new Set(stat.warnings)) messages.push(humanizeBackendError(warning));
  return { state: 'written', applyToSession: current, message: messages.length ? withTarget(target, messages.join(' ')) : null };
}

/** 回读失败发生在提交后。与提交前失败分开，避免把已写入的内容当成未执行而自动重试。 */
export function writeErrorReceipt(error: unknown, target?: string): WriteReceipt | null {
  const { code, message } = parseError(error);
  const sentinel = /^WRITE_UNVERIFIED(?=$|[:\n])/.test(message);
  if (!sentinel && code !== 'WRITE_UNVERIFIED') return null;
  const detail = sentinel ? humanizeBackendError(message) : t('backend.writeUnverified');
  return { state: 'review', applyToSession: false, message: withTarget(target, detail), error };
}

const itemLabels = {
  cancelling: 'operation.cancelling', cancelled: 'operation.cancelled', notRun: 'operation.notRun',
  skipped: 'fif.skipped', failed: 'operation.failed', expired: 'operation.expired',
  revertible: 'operation.revertible', complete: 'operation.complete', partial: 'operation.partial', review: 'operation.review',
};

export type OperationStatus =
  | { state: 'running'; processed: number; total?: number }
  | { state: 'results'; count: number; complete: boolean; limits?: readonly string[]; skippedCount?: number; cancelled?: boolean }
  | { state: keyof typeof itemLabels; reason?: string };

/** count 为已获得的累计结果数。部分结果仍可阅读，只有完整检查后才能显示无结果。 */
export function operationText(status: OperationStatus): string {
  if (status.state === 'running') {
    const amount = status.total === undefined ? status.processed : `${status.processed}/${status.total}`;
    return tf('operation.progress', amount);
  }
  if (status.state === 'results') {
    const { count, limits = [], skippedCount = 0, cancelled } = status;
    const complete = status.complete && !cancelled && !skippedCount && !limits.length;
    const labels = [tf(resultLabelKey(count, complete, limits.length > 0), count)];
    if (!complete && count > 0) labels.unshift(tf('operation.results', count));
    if (cancelled) labels.unshift(t('operation.cancelled'));
    if (limits.length) labels.push(...limits.map(humanizeBackendError));
    if (skippedCount) labels.push(tf('operation.skippedCount', skippedCount));
    return labels.join(' · ');
  }
  const label = t(itemLabels[status.state]);
  return status.reason ? `${label} · ${humanizeBackendError(status.reason)}` : label;
}

interface OperationHooks {
  isCurrent(): boolean;
  /** 绑定原任务的取消入口，如 () => findCancel(jobId)。取消请求和实际结束是两件事。 */
  cancel(): void | Promise<void>;
  /** 仅释放本次操作持有的临时资源。 */
  cleanup?(): void | Promise<void>;
}

interface CleanupFailure {
  message: string;
  retry(): Promise<CleanupFailure | null>;
}

/** 每个任务各持有一个控制器。任务的输出和已取结果由调用方保留，不随标签切换清空。 */
export class OperationControl {
  private stopped = false;
  private closing = false;
  private cancelling?: Promise<void>;
  private readonly verifying = new Set<Promise<WriteReceipt>>();
  private releasing?: Promise<CleanupFailure | null>;

  constructor(private readonly hooks: OperationHooks) {}

  get canStart(): boolean { return !this.stopped && !this.closing && this.hooks.isCurrent(); }

  preview<T>(value: T): T | undefined {
    return !this.closing && this.hooks.isCurrent() ? value : undefined;
  }

  requestCancel(): Promise<void> {
    this.stopped = true;
    if (this.closing) return Promise.resolve();
    this.cancelling ??= Promise.resolve().then(() => this.hooks.cancel()).finally(() => { this.cancelling = undefined; });
    return this.cancelling;
  }

  /** 只核对已开始提交的原操作，不能传入重新写文件的函数。取消或切换会话也须完成核对。 */
  async verifyWrite(target: string, verify: () => Promise<SaveStat | null>): Promise<WriteReceipt> {
    const pending = Promise.resolve().then(verify).then(
      stat => writeReceipt(stat, this.hooks.isCurrent(), target),
      (error: unknown) => writeErrorReceipt(error, target) ?? { ...writeReceipt(null, false, target), error },
    );
    this.verifying.add(pending);
    try {
      const receipt = await pending;
      if (receipt.state === 'review') this.stopped = true;
      return receipt;
    } finally {
      this.verifying.delete(pending);
    }
  }

  cleanup(): Promise<CleanupFailure | null> {
    this.closing = true;
    // 取消和核对的结果各由发起方处理。即使取消传递失败，也要在它结束后释放本任务的句柄。
    this.releasing ??= Promise.allSettled([...this.verifying, this.cancelling]).then(async () => {
      try {
        await this.hooks.cleanup?.();
        return null;
      } catch (error) {
        this.releasing = undefined;
        return { message: tf('operation.cleanupRetry', errorText(error)), retry: () => this.cleanup() };
      }
    });
    return this.releasing;
  }
}
