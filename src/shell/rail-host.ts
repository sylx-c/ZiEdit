/**
 * 右轨宿主（右轨为界面自带能力）。
 *
 * 右轨是界面自带的常设能力：宿主持有界面骨架里的右轨容器，为「当前显示的参与者」创建、同步、拆除
 * 右轨组件，应用两个设置，并独占容器的显隐。视图不再碰右轨容器：连续滚动视图实现 railAdapter()
 * 提供缩略图数据，分页视图实现 pageRailAdapter() 提供选页数据——两种协议互不混用，没有名单
 * （表格、图片、对比等都因不实现协议而自动没有右轨）。
 *
 * 不变量（数据模型 §1）：
 *  I1 同一时刻至多一个租约；I2 宿主是容器 display 与其子节点的唯一写入方；
 *  I3 容器当且仅当存在租约时显示；I4 释放租约即销毁组件（连同它登记的全部监听与尺寸观察）；
 *  I5 占有关系只在 reconcile() 被调用时改变，sync() 不改变。
 *
 * 对账判定表（reconcile）：
 *  参与者为空或不实现协议 → 释放；先认 pageRailAdapter()，再认 railAdapter()，
 *  适配器返回 null（尚未就绪）→ 释放，就绪后再次对账；已是占有者 → 不动作；
 *  不是占有者 → 释放旧占有者，重新占有。
 *
 * 依赖方向：app → rail-host → text-view/minimap + common/page-minimap。宿主不认识任何具体视图类，
 * 不读写设置存储，不做业务滚动。只从 common/rail-surface 做类型引入；不引用 common/scroll-surface
 *（它携带 CodeMirror）。
 */
import { Minimap } from '../text-view/minimap';
import { PageMinimap } from '../common/page-minimap';
import type { MinimapAdapter, PageRailAdapter, PageRailParticipant, RailParticipant } from '../common/rail-surface';

export interface RailHostSettings {
  /** 「缩略图」开关，来自设置 showMinimap */
  minimapEnabled: boolean;
  /** 「短文档自动收起缩略图」，来自设置 minimapAutoHideShort */
  autoHideShort: boolean;
}

/** 当前租约：判别联合——连续滚动缩略图（minimap）或分页选页小地图（pages）。 */
export type RailLease =
  | { kind: 'minimap'; participant: object; adapter: MinimapAdapter; component: Minimap }
  | { kind: 'pages'; participant: object; adapter: PageRailAdapter; component: PageMinimap };
type Lease = RailLease;

export interface RailHost {
  /** 对账：按判定表决定占有、保持或释放 */
  reconcile(participant: unknown): void;
  claim(participant: object, adapter: MinimapAdapter): void;
  /** 给出的参与者不是当前占有者时不动作；不带参与者时释放当前占有者 */
  release(participant?: object): void;
  owner(): object | null;
  /** 按 rAF 合并：同一帧内多次请求只同步一次 */
  sync(): void;
  /** 帧内同步刷新：由壳层的滚动帧分发者在一帧内调用，不再另排一帧。 */
  syncNow(): void;
  /** 记录两个设置，对当前租约立即生效，并被后续每次占有采用 */
  configure(settings: RailHostSettings): void;
}

/** 对账只认实现了视图协议的对象；这是「不使用右轨」的唯一表达方式，没有名单。 */
export function isRailParticipant(value: unknown): value is RailParticipant {
  return (typeof value === 'object' || typeof value === 'function') && value !== null
    && typeof (value as RailParticipant).railAdapter === 'function';
}

/** 分页视图协议：pageRailAdapter() 与连续视图的 railAdapter() 分离，壳层滚动帧来源不会误认。 */
export function isPageRailParticipant(value: unknown): value is PageRailParticipant {
  return (typeof value === 'object' || typeof value === 'function') && value !== null
    && typeof (value as PageRailParticipant).pageRailAdapter === 'function';
}

/** 容器缺失时宿主的全部操作都是空操作——测试替身的骨架可以没有右轨。 */
export function createRailHost(rail: HTMLElement | null, settings: RailHostSettings): RailHost {
  let lease: Lease | null = null;
  let current: RailHostSettings = { ...settings };
  let frame = 0;

  /** 容器显隐的唯一写入方（I2）：当且仅当存在租约时显示（I3）。
   *  分页形态额外跟随「缩略图」开关：关闭时整轨隐藏且零宽，主视口保留自己的滚动条。 */
  const show = (owned: boolean): void => {
    if (!rail) return;
    const hiddenBySetting = lease?.kind === 'pages' && !current.minimapEnabled;
    const display = owned && !hiddenBySetting ? '' : 'none';
    if (rail.style.display !== display) rail.style.display = display;
    const width = owned && hiddenBySetting ? '0px' : '';
    if (rail.style.width !== width) rail.style.width = width;
  };
  const cancelFrame = (): void => {
    if (!frame) return;
    cancelAnimationFrame(frame);
    frame = 0;
  };
  /** 释放当前租约：销毁组件（I4），容器隐藏。没有租约时只保证容器隐藏。 */
  const drop = (): void => {
    cancelFrame();
    lease?.component.remove();
    lease = null;
    show(false);
  };
  const claim = (participant: object, adapter: MinimapAdapter): void => {
    if (!rail) return;
    drop();
    lease = { kind: 'minimap', participant, adapter, component: new Minimap(rail, adapter) };
    show(true);
    // 创建后立即按当前设置配置，不依赖后续同步才正确
    lease.component.setAutoHideShort(current.autoHideShort);
    lease.component.setVisible(current.minimapEnabled);
    sync();
  };
  const claimPages = (participant: object, adapter: PageRailAdapter): void => {
    if (!rail) return;
    drop();
    lease = { kind: 'pages', participant, adapter, component: new PageMinimap(rail, adapter) };
    show(true);
    lease.component.setVisible(current.minimapEnabled);
    sync();
  };
  const release = (participant?: object): void => {
    if (participant !== undefined && lease?.participant !== participant) return; // 非占有者：不动作
    drop();
  };
  /** 立即同步当前租约（帧分发者在帧内调用）；没有租约时为空操作。 */
  const syncNow = (): void => {
    cancelFrame();
    lease?.component.sync();
  };
  const sync = (): void => {
    if (!lease || frame) return;
    const ticket = requestAnimationFrame(() => {
      if (ticket !== frame) return; // 释放时已取消
      frame = 0;
      lease?.component.sync();
    });
    frame = ticket;
  };
  const configure = (settings: RailHostSettings): void => {
    current = { ...settings };
    if (!lease) return;
    if (lease.kind === 'pages') {
      // 分页形态只跟随「缩略图」开关；整轨显隐由宿主统一写。
      lease.component.setVisible(settings.minimapEnabled);
      show(true);
      return;
    }
    lease.component.setAutoHideShort(settings.autoHideShort);
    lease.component.setVisible(settings.minimapEnabled);
  };

  show(false); // 未占有即隐藏
  return {
    reconcile(participant: unknown) {
      // 分页视图先认：协议名与连续视图分离，二者不会互相误占。
      if (isPageRailParticipant(participant)) {
        const adapter = participant.pageRailAdapter();
        if (!adapter) { drop(); return; } // 尚未就绪：视图就绪后再次对账
        if (lease?.kind === 'pages' && lease.participant === participant) return; // 已是占有者：不动作
        claimPages(participant, adapter);
        return;
      }
      if (!isRailParticipant(participant)) { drop(); return; } // 无（空态，或视图不实现协议）
      const adapter = participant.railAdapter();
      if (!adapter) { drop(); return; } // 尚未就绪：视图就绪后再次对账
      if (lease?.participant === participant) return; // 已是占有者：不动作
      claim(participant, adapter);
    },
    claim,
    release,
    owner: () => lease?.participant ?? null,
    sync,
    syncNow,
    configure,
  };
}