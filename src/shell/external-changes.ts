import type { DiskBaseline, ExternalChangeState } from '../common/editor-buffer';

export type ExternalCheckResult = 'unchanged' | 'reloaded' | 'conflict' | 'deleted' | 'readError' | 'busy';

export interface ExternalChangeCoordinatorOptions {
  state(path: string): ExternalChangeState;
  stat(path: string): Promise<DiskBaseline>;
  isDirty(path: string): boolean;
  /** 只有读取成功且目标仍有效才提交内容及 recordLoaded；探测结果本身不构成基线。 */
  reload(path: string, observed: DiskBaseline, isCurrent: () => boolean): Promise<'reloaded' | 'readError' | 'busy'>;
  isNotFound?(error: unknown): boolean;
}

export function sameDiskBaseline(a: DiskBaseline | null, b: DiskBaseline): boolean {
  return !!a && a.len === b.len && a.modifiedMs === b.modifiedMs;
}

function defaultNotFound(error: unknown): boolean {
  const message = String(error instanceof Error ? error.message : error);
  return /\b(?:ENOENT|NOT_FOUND)\b|\(os error (?:2|3)\)|no such file|cannot find the (?:file|path)|file not found|系统找不到/i.test(message);
}

/** focus / 标签 activation / 轮询共用的 per-path 单飞状态机。 */
export class ExternalChangeCoordinator {
  private readonly requests = new WeakMap<ExternalChangeState, { done: Promise<void>; release: () => void }>();
  private readonly streamed = new WeakMap<ExternalChangeState, DiskBaseline>();
  private readonly ignored = new WeakMap<ExternalChangeState, DiskBaseline>();

  constructor(private readonly options: ExternalChangeCoordinatorOptions) {}

  state(path: string): ExternalChangeState {
    return this.options.state(path);
  }

  recordLoaded(path: string, stat: DiskBaseline): void {
    const state = this.state(path);
    if (state.loadedDiskBaseline) {
      delete state.loadedDiskBaseline.relocated;
      if (!stat.version) delete state.loadedDiskBaseline.version;
      Object.assign(state.loadedDiskBaseline, stat);
    }
    else state.loadedDiskBaseline = { ...stat };
    state.observedDiskStat = { ...stat };
    state.status = 'idle';
    this.streamed.delete(state);
    this.ignored.delete(state);
  }

  /** 流式视图成功刷新文件句柄，编辑缓冲的保存基线保持原值。 */
  recordStreamed(path: string, stat: DiskBaseline): void {
    const state = this.state(path);
    state.status = 'idle';
    this.streamed.set(state, { ...stat });
  }

  keepEditing(path: string): void {
    const state = this.state(path);
    // loaded baseline 不动：后续保存仍以内存内容对应的磁盘版本做 expected 检查。
    if (state.status === 'conflict' && state.observedDiskStat) {
      this.ignored.set(state, state.observedDiskStat);
      state.status = 'idle';
    }
  }

  invalidate(path: string): void {
    const state = this.state(path);
    this.requests.delete(state);
    state.inFlight = false;
    state.status = 'idle';
    state.observedDiskStat = null;
  }

  async check(path: string, { force = false, isCurrent = () => true }: { force?: boolean; isCurrent?: () => boolean } = {}): Promise<ExternalCheckResult> {
    if (!isCurrent()) return 'busy';
    const state = this.state(path);
    const existing = this.requests.get(state);
    if (existing) {
      if (!force) return 'busy';
      await existing.done;
      return this.check(path, { force, isCurrent });
    }
    let release!: () => void;
    const done = new Promise<void>(resolve => { release = resolve; });
    const request = { done, release };
    this.requests.set(state, request);
    state.inFlight = true;
    const current = () => this.requests.get(state) === request && isCurrent();
    try {
      const baselineAtRequest = state.loadedDiskBaseline ? { ...state.loadedDiskBaseline } : null;
      let observed: DiskBaseline;
      try {
        observed = await this.options.stat(path);
      } catch (error) {
        if (!current()) return 'busy';
        const notFound = (this.options.isNotFound ?? defaultNotFound)(error);
        state.status = notFound ? 'deleted' : 'readError';
        return state.status;
      }
      if (!current()) return 'busy';
      // stat 在途期间 loaded 基线被保存回执推进：这次探测针对的是旧基线，作废——
      // 既不按迟到的观察值重载（会与写盘后的磁盘对不上而误报失败），也不把它写进观察基线。
      if (baselineAtRequest && state.loadedDiskBaseline && !sameDiskBaseline(baselineAtRequest, state.loadedDiskBaseline)) return 'busy';
      state.observedDiskStat = { ...observed };
      const dirty = this.options.isDirty(path);
      const baseline = (!dirty && this.streamed.get(state)) || state.loadedDiskBaseline;
      if (!force && (!baseline || sameDiskBaseline(baseline, observed))) {
        state.status = 'idle';
        return 'unchanged';
      }
      if (!force && dirty) {
        if (sameDiskBaseline(this.ignored.get(state) ?? null, observed)) return 'unchanged';
        state.status = 'conflict';
        return 'conflict';
      }
      const previous = state.status;
      state.status = 'reloading';
      const result = await this.options.reload(path, observed, current).catch(() => 'readError' as const);
      if (this.requests.get(state) !== request) return 'busy';
      if (result === 'reloaded') return result;
      if (state.status === 'reloading') state.status = result === 'busy' || !current() ? previous : 'readError';
      return current() ? result : 'busy';
    } finally {
      if (this.requests.get(state) === request) {
        this.requests.delete(state);
        state.inFlight = false;
      }
      request.release();
    }
  }
}
