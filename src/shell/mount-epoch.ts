/** 异步视图挂载的代次与每路径串行锁。 */
export interface EpochTicket {
  readonly seq: number;
  isCurrent(): boolean;
}

export class MountEpoch {
  private current = 0;
  private readonly locks = new Map<string, boolean>();
  next(): number { return ++this.current; }
  isCurrent(seq: number): boolean { return seq === this.current; }
  /** 签发给一次挂载的票据：记住签发时的代次，迟到的续体据此自判是否已被更新的挂载意图作废。 */
  ticket(): EpochTicket {
    const seq = this.current;
    return { seq, isCurrent: () => seq === this.current };
  }
  get value(): number { return this.current; }
  locked(path: string): boolean { return this.locks.get(path) === true; }
  lock(path: string): void { this.locks.set(path, true); }
  unlock(path: string): void { this.locks.delete(path); }
}
