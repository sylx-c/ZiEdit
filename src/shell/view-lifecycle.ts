/** 独立视图宿主与跨标签暂存：DOM/LRU 生命周期离开 app.ts 总装配闭包。 */
import { trackView, type ViewKind, type WorkbenchViewContract, type WorkbenchViewProviders } from './view-capabilities';

export class ViewHostRegistry {
  private readonly hosts = new WeakMap<object, HTMLElement>();
  create(parent: HTMLElement): HTMLElement {
    const host = document.createElement('div');
    host.className = 'view-host';
    parent.append(host);
    return host;
  }
  register(view: object, host: HTMLElement): void { this.hosts.set(view, host); }
  get(view: object): HTMLElement | undefined { return this.hosts.get(view); }
}

export class ViewParking<T extends { key: string; host: HTMLElement }> {
  private readonly entries = new Map<string, T>();
  constructor(private readonly limit: number, private readonly destroy: (entry: T) => void) {}

  get(key: string): T | undefined { return this.entries.get(key); }
  take(key: string): T | undefined {
    const entry = this.entries.get(key);
    this.entries.delete(key);
    return entry;
  }
  put(key: string, entry: T): void {
    const stale = this.entries.get(key);
    this.entries.delete(key);
    if (stale) this.destroy(stale);
    this.entries.set(key, entry);
    while (this.entries.size > this.limit) {
      const oldest = this.entries.entries().next();
      if (oldest.done) break;
      const [oldKey, old] = oldest.value;
      this.entries.delete(oldKey);
      this.destroy(old);
    }
  }
  delete(key: string): void {
    const entry = this.take(key);
    if (entry) this.destroy(entry);
  }
  hosts(): HTMLElement[] { return this.values().map(e => e.host); }
  values(): T[] { return [...this.entries.values()]; }
  entriesArray(): Array<[string, T]> { return [...this.entries.entries()]; }
}

// ---- 活动实例的单一所有权 ----
// 每次挂载在登记表里开一份活动描述（WorkbenchViewContract）。壳层只认「当前代次的活动实例」：
// 迟到的旧代次实例想接管时被拒，并只释放它自己；释放幂等，关闭、淘汰与迟到各走同一条路，
// 不会二次销毁。暂存中的实例保留，等暂存池淘汰或恢复时再处置。

export interface ActivityHooks<T extends object> {
  /** 释放实例自身的资源（视图对象、宿主节点、监听与全局挂件）。登记表保证只调用一次。 */
  release: (entry: WorkbenchViewContract<T>) => void;
  /** 暂存：撤销活动监听、右轨租约与帧订阅，保留实例与内存编辑现场。 */
  park?: (entry: WorkbenchViewContract<T>) => void;
  /** 恢复为活动实例（新代次）之后重绑。 */
  resume?: (entry: WorkbenchViewContract<T>) => void;
}

export interface OpenActivity<T extends object> {
  kind?: ViewKind;
  tabKey: string;
  instance: T;
  /** 签发这次挂载的代次（取自 MountEpoch）。 */
  epoch: number;
  providers?: WorkbenchViewProviders;
  hooks: ActivityHooks<T>;
}

class ActiveView<T extends object> {
  phase: 'mounting' | 'active' | 'parked' | 'disposed' = 'mounting';
  released = false;
  providers: WorkbenchViewProviders;
  constructor(
    public readonly kind: ViewKind,
    public readonly tabKey: string,
    public readonly instance: T,
    public epoch: number,
    providers: WorkbenchViewProviders,
    readonly hooks: ActivityHooks<T>,
  ) { this.providers = providers; }
}

export class ViewActivity<T extends object = object> {
  private readonly live = new Set<ActiveView<T>>();
  private active: ActiveView<T> | null = null;
  /** currentEpoch：壳层当前挂载代次的来源（与路由的 MountEpoch 同源）。
   *  onChange：活动实例变化后通知壳层刷新动作、工具栏与挂件。 */
  constructor(private readonly currentEpoch: () => number, private readonly onChange: () => void = () => {}) {}

  /** 当前活动实例；没有（空态、挂载中、暂存中）即为 null。 */
  get current(): WorkbenchViewContract<T> | null { return this.active; }
  get liveCount(): number { return this.live.size; }
  /** 正在挂载、尚未接管的实例（最近登记的一个）：活动标签的视图未就绪时用它说明原因。 */
  get pending(): WorkbenchViewContract<T> | null {
    for (const entry of this.live) if (entry.phase === 'mounting') return entry;
    return null;
  }

  open(input: OpenActivity<T>): WorkbenchViewContract<T> {
    const entry = new ActiveView(input.kind ?? 'none', input.tabKey, input.instance, input.epoch, input.providers ?? {}, input.hooks);
    this.live.add(entry);
    trackView(entry);
    return entry;
  }

  isCurrent(entry: WorkbenchViewContract<T>): boolean {
    return this.active === entry && entry.phase === 'active' && !entry.released;
  }

  /** 接管壳层：仅当前代次可成为活动实例。迟到或已释放的实例只释放自身并返回 false；
   *  被它取代的上一个活动实例同即释放（同一时刻只有一个活动实例）。
   *  quiet 为真时仅更新活动描述而不触发整壳重排回调（用于同实例原地切换可编辑态）。 */
  activate(entry: WorkbenchViewContract<T>, options?: { quiet?: boolean }): boolean {
    const target = entry as ActiveView<T>;
    if (target.released) return false;
    if (target.epoch !== this.currentEpoch()) { this.release(target); return false; }
    if (this.active === target) return true;
    this.supersede();
    target.phase = 'active';
    this.active = target;
    if (!options?.quiet) this.onChange();
    return true;
  }

  /** 暂存活动的实例：它不再是壳层的当前视图，监听与租约交还给壳层。 */
  park(entry: WorkbenchViewContract<T>): boolean {
    const target = entry as ActiveView<T>;
    if (target.released || this.active !== target) return false;
    target.phase = 'parked';
    this.active = null;
    try { target.hooks.park?.(target); } finally { this.onChange(); }
    return true;
  }

  /** 把暂存的实例恢复为活动实例。epoch 是发起恢复时记下的代次；代次已推进即这次恢复迟到，
   *  实例被释放并返回 false。省略 epoch 表示采用当前代次。 */
  reactivate(entry: WorkbenchViewContract<T>, epoch?: number): boolean {
    const target = entry as ActiveView<T>;
    if (target.released) return false;
    if (target.phase !== 'parked') return this.activate(target);
    const ticket = epoch ?? this.currentEpoch();
    if (ticket !== this.currentEpoch()) { this.release(target); return false; }
    target.epoch = ticket;
    this.supersede();
    target.phase = 'active';
    this.active = target;
    try { target.hooks.resume?.(target); } finally { this.onChange(); }
    return true;
  }

  /** 释放实例：幂等，只动它自己；当前活动实例被释放后壳层回到无活动视图。 */
  release(entry: WorkbenchViewContract<T> | null | undefined): void {
    if (!entry) return;
    const target = entry as ActiveView<T>;
    if (target.released) return;
    target.released = true;
    target.phase = 'disposed';
    this.live.delete(target);
    if (this.active === target) this.active = null;
    try { target.hooks.release(target); } finally { this.onChange(); }
  }

  /** 释放全部在世实例（活动与挂载中）；暂存中的实例留给暂存池处置。 */
  releaseAll(): void {
    for (const entry of [...this.live]) if (entry.phase !== 'parked') this.release(entry);
  }

  private supersede(): void {
    const previous = this.active;
    if (!previous) return;
    this.active = null;
    previous.released = true;
    previous.phase = 'disposed';
    this.live.delete(previous);
    previous.hooks.release(previous);
  }
}
