// pm/window/window-plugin.ts —— 窗口状态的载体：插件状态 + 节点装饰（D02 BlockWindow）。
// 窗口由「哪几块在页面里」描述。每个在窗口里的块带一个节点装饰作为标记；两态视图外壳（window-nodeview.ts）在创建时
// 看标记决定呈现真实结构还是占位，标记变化时由 PM 原位重建。标记的属性表是同一个空对象：按身份识别，不给 DOM 添任何东西，
// 窗口内块的 DOM 与整篇呈现时完全相同。
import type { Node as ProseMirrorNode } from 'prosemirror-model';
import { Plugin, PluginKey, TextSelection, type EditorState, type Transaction } from 'prosemirror-state';
import { Decoration, DecorationSet, type EditorView } from 'prosemirror-view';
import { MORE_CLASS, SPACER_CLASS } from './placeholder';
import { initialRanges, type BlockRange as PolicyBlockRange } from './window-policy';
import { isReconfiguring } from '../reconfigure-guard';

/** 标记装饰的属性表：空对象，按身份识别（见 window-nodeview.ts 的 isPresented）。 */
export const LIVE_ATTRS: Readonly<Record<string, string>> = Object.freeze({});
/** 二级窗口子块的独立标记对象：与 LIVE_ATTRS 严格区分身份，避免父容器的行内标记误把窗口外的行标成可见。 */
export const CHILD_LIVE_ATTRS: Readonly<Record<string, string>> = Object.freeze({});

/** 一段呈现区间（定义见 window-policy.ts 的 BlockRange）：parent 为 -1 表示文档的直接子块，否则是顶层容器块的起始位置。 */
export type BlockRange = PolicyBlockRange;

export interface WindowState {
  /** 'window'：按 ranges 呈现，区间外是占位；'full'：整篇呈现（窗口关闭，或该形态尚未窗口化）。 */
  mode: 'window' | 'full';
  ranges: readonly BlockRange[];
  /** 换窗批次号（BlockWindow.generation）：区间每变一次加一，异步结果只允许落入同批次的窗口。 */
  generation: number;
  /** 本插件在同一条根事务链上已追加的轮次：每追加一次加一，根事务（读者编辑、控制器换窗）归零；到 APPEND_PASS_MAX 不再追加。 */
  appendPass: number;
  decorations: DecorationSet;
}

export const windowStateKey = new PluginKey<WindowState>('mdBlockWindow');

export function fullWindowState(generation = 0): WindowState {
  return { mode: 'full', ranges: [], generation, appendPass: 0, decorations: DecorationSet.empty };
}

const startsCache = new WeakMap<ProseMirrorNode, Int32Array>();

/** 一个节点各直接子块的起始位置（相对该节点内容起点）：第 i 块占 [starts[i], starts[i + 1])；starts[count] = 内容总长。 */
export function childStarts(node: ProseMirrorNode): Int32Array {
  let starts = startsCache.get(node);
  if (!starts) {
    starts = new Int32Array(node.childCount + 1);
    let at = 0;
    for (let i = 0; i < node.childCount; i++) { starts[i] = at; at += node.child(i).nodeSize; }
    starts[node.childCount] = at;
    startsCache.set(node, starts);
  }
  return starts;
}

/** 文档第 index 个直接子块的位置区间（文档坐标）。越界返回 null。 */
export function topBlockSpan(doc: ProseMirrorNode, index: number): { from: number; to: number } | null {
  if (!(index >= 0 && index < doc.childCount)) return null;
  const starts = childStarts(doc);
  return { from: starts[index], to: starts[index + 1] };
}

/** 位置 pos 落在文档第几个直接子块里（块起点含、终点不含）。 */
export function topBlockIndexAt(doc: ProseMirrorNode, pos: number): number {
  const starts = childStarts(doc);
  let low = 0, high = doc.childCount;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (starts[middle + 1] <= pos) low = middle + 1; else high = middle;
  }
  return Math.min(low, Math.max(0, doc.childCount - 1));
}

/** 由区间生成标记装饰。顶层每段连续区间一条行内装饰（整段盖住其中每个块，属性表是空的：不往 DOM 上写任何东西），
 *  区间里的叶子块（分隔线这类原子块）与空块另给一条节点装饰——它们没有可承接行内标记的内容，行内标记落不进去；
 *  二级窗口的子块仍一块一条节点装饰（落在容器自己的子树里，不参与文档层的逐块扫描）。空区间得到空集。
 *  ProseMirror 每次视图更新都对文档的每个直接子块扫一遍装饰集，建集时也逐块分配装饰：装饰条数与块数的乘积就是这两步的开销。
 *  十万块文档的窗口有八十来块，一块一条时每次事务要白扫近千万次（实测逐块对账 35 ms、建集 33 ms）；一段一条后降到块数本身。
 *  节点装饰必须恰好盖住一个节点（多块的会被建集时丢弃），所以整段用的是行内装饰；它经 ProseMirror 的 forChild 落进每个被盖住的块的
 *  内部装饰，外壳照旧按属性表的身份认出「在窗口里」。 */
export function buildWindowDecorations(doc: ProseMirrorNode, ranges: readonly BlockRange[]): DecorationSet {
  const list: Decoration[] = [];
  for (const range of ranges) {
    if (!(range.last > range.first)) continue;
    if (range.parent < 0) {
      const starts = childStarts(doc);
      const first = Math.max(0, range.first), last = Math.min(doc.childCount, range.last);
      if (last > first) {
        list.push(Decoration.inline(starts[first], starts[last], LIVE_ATTRS));
        for (let i = first; i < last; i++) {
          const node = doc.child(i);
          if (node.isLeaf || node.content.size === 0) list.push(Decoration.node(starts[i], starts[i + 1], LIVE_ATTRS));
        }
      }
    } else {
      const container = doc.nodeAt(range.parent);
      if (!container) continue;
      const starts = childStarts(container);
      const first = Math.max(0, range.first), last = Math.min(container.childCount, range.last);
      if (last > first) {
        const base = range.parent + 1;
        list.push(Decoration.inline(base + starts[first], base + starts[last], CHILD_LIVE_ATTRS));
        for (let i = first; i < last; i++) {
          const child = container.child(i);
          if (child.isLeaf || child.content.size === 0) {
            list.push(Decoration.node(base + starts[i], base + starts[i + 1], CHILD_LIVE_ATTRS));
          }
        }
      }
    }
  }
  list.sort((a, b) => a.from - b.from || a.to - b.to);
  return list.length ? DecorationSet.create(doc, list) : DecorationSet.empty;
}

export function windowState(mode: WindowState['mode'], ranges: readonly BlockRange[], doc: ProseMirrorNode, generation: number, appendPass = 0): WindowState {
  return { mode, ranges, generation, appendPass, decorations: mode === 'window' ? buildWindowDecorations(doc, ranges) : DecorationSet.empty };
}

/** 第一个起始位置不早于 pos 的子块序号。 */
function lowerBound(starts: Int32Array, pos: number): number {
  let low = 0, high = starts.length - 1;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (starts[middle] < pos) low = middle + 1; else high = middle;
  }
  return low;
}

/**
 * 文档变了，区间按位置跟随：端点经事务映射换到新文档，再折回子块序号。
 * 边界上新生出的块（如在窗口末块里按回车分出的新块）暂不在区间里，控制器在视图更新后按视口重新对齐。
 */
function remapRange(range: BlockRange, tr: Transaction, oldDoc: ProseMirrorNode, doc: ProseMirrorNode): BlockRange | null {
  if (range.parent < 0) {
    const old = childStarts(oldDoc);
    const from = old[Math.min(range.first, oldDoc.childCount)] ?? 0;
    const to = old[Math.min(range.last, oldDoc.childCount)] ?? from;
    const starts = childStarts(doc);
    const first = Math.min(lowerBound(starts, tr.mapping.map(from, 1)), doc.childCount);
    const last = Math.min(Math.max(first + 1, lowerBound(starts, tr.mapping.map(to, -1))), doc.childCount);
    return last > first ? { parent: -1, first, last } : null;
  }
  const parent = tr.mapping.map(range.parent, 1);
  const before = oldDoc.nodeAt(range.parent), after = doc.nodeAt(parent);
  if (!before || !after || before.type !== after.type) return null;
  const old = childStarts(before), starts = childStarts(after);
  const base = parent + 1;
  const from = tr.mapping.map(range.parent + 1 + (old[Math.min(range.first, before.childCount)] ?? 0), 1) - base;
  const to = tr.mapping.map(range.parent + 1 + (old[Math.min(range.last, before.childCount)] ?? 0), -1) - base;
  const first = Math.min(lowerBound(starts, from), after.childCount);
  const last = Math.min(Math.max(first + 1, lowerBound(starts, to)), after.childCount);
  return last > first ? { parent, first, last } : null;
}

/**
 * 起始位置在 pos 的节点是否归某个窗口管：文档的直接子块归顶层窗口；顶层容器的直接子块在该容器有二级窗口时归它管。
 * 不归任何窗口管的节点（小列表的项、引用里的段落……）一律按真实结构呈现。
 * PM 的 resolve 里 depth 是「父节点的深度」：顶层块的起点 depth 为 0，顶层容器之子为 1。
 */
export function isWindowManaged(state: EditorState, pos: number): boolean {
  const window = windowStateKey.getState(state);
  if (window?.mode !== 'window') return false;
  return windowManagedAt(window, state.doc, pos);
}

/**
 * isWindowManaged 的判定本体，等价于 doc.resolve(pos) 的深度判定，但不调 resolve：
 * 顶层块多时 resolve 是线性扫描（每块一次 findIndex），两态视图外壳逐块创建时逐块询问，
 * 整篇就成了平方级（四万多个顶层块的文档要卡三十多秒）。这里只读前缀缓存（childStarts）并二分。
 */
function windowManagedAt(window: WindowState, doc: ProseMirrorNode, pos: number): boolean {
  if (!(pos >= 0 && pos < doc.content.size)) return false;
  const starts = childStarts(doc);
  const index = topBlockIndexAt(doc, pos); // 块起点含、终点不含：块边界上的位置归后一块，与 resolve 的 nodeAfter 一致
  const start = starts[index];
  if (pos === start) return true; // 位置就在顶层块的起点上（深度 0）
  const block = doc.child(index);
  // 位置落在这一块里面：文字块内部、或容器的直接子块的起点，深度为 1，看这一块是否挂着二级窗口；更深的位置不归窗口管
  if (!block.isTextblock) {
    if (block.isLeaf) return false;
    const inner = childStarts(block), offset = pos - start - 1;
    if (inner[lowerBound(inner, offset)] !== offset) return false;
  }
  return window.ranges.some(range => range.parent === start);
}

/** 挂在视图上的窗口控制器（block-window.ts）的窄接口：插件只在这些时刻叫它。 */
export interface WindowHost {
  trackDocument(doc: ProseMirrorNode): void;
  scheduleSync(): void;
  destroy(): void;
  /** 即时渲染的按需视图：选区两端不在页面里时给出要补的区间；没有则为 null（见 BlockWindow.selectionRanges）。 */
  selectionRanges?(state: EditorState): BlockRange[] | null;
  /** 视图此刻是否可编辑（即时渲染）：选区物化只在可编辑形态做。 */
  isEditable?(): boolean;
  /** 方向键越出窗口：先把光标所在块的前 / 后一块呈现出来。 */
  presentAdjacent?(pos: number, side: 'before' | 'after'): boolean;
  /** 点击落在合并占位上：呈现那一块，返回指针处的文档位置。 */
  presentAtPoint?(x: number, y: number): number | null;
  /** 换入计时起点（见 BlockWindow.noteApply）。 */
  noteMaterializeStart?(): void;
  revealEnd?(): void;
  revealPosition?(position: number): number;
  scrollToBlock?(index: number, offset?: number): boolean;
  /** 阅读栏的上内边距变了（写作模式开关、窗口尺寸变化）之后由宿主调用：控制器据此同步坐标原点并返回是否已实际补偿。 */
  refreshOrigin?(): boolean;
}

const hosts = new WeakMap<EditorView, WindowHost>();

/** 同一条根事务链上，窗口状态插件最多追加 APPEND_PASS_MAX 轮选区物化（轮次记在插件状态里，见 appendTransaction）。 */
export const APPEND_PASS_MAX = 4;

/** 指针按在合并占位上：mousedown 阻止浏览器把插入点放到别处；mouseup 把那一块呈现出来并把光标落到指针处。其余事件不拦。 */
function onSpacerPointer(view: EditorView, event: Event): boolean {
  const host = hosts.get(view), value = windowStateKey.getState(view.state);
  if (!host?.presentAtPoint || !view.editable || !value || value.mode !== 'window') return false;
  if (!(event instanceof MouseEvent)) return false;
  const target = event.target;
  if (!(target instanceof Element)) return false;
  const spacer = target.closest(`.${SPACER_CLASS}`);
  if (!spacer || !view.dom.contains(spacer) || target.closest(`.${MORE_CLASS}`)) return false;
  if (event.type === 'mousedown') { event.preventDefault(); return true; }
  if (event.type !== 'mouseup') return false;
  const pos = host.presentAtPoint(event.clientX, event.clientY);
  if (pos !== null) {
    view.focus();
    view.dispatch(view.state.tr.setSelection(TextSelection.near(view.state.doc.resolve(pos))));
  }
  return true;
}

/** 登记或移除某个视图的窗口控制器（由 MarkdownSurface 在挂载 / 销毁时调用）。 */
export function attachWindowHost(view: EditorView, host: WindowHost | null): void {
  if (host) hosts.set(view, host);
  else hosts.delete(view);
}

/**
 * 某个视图的窗口控制器，没有（文档未窗口化、控制器已解除）时为 null。
 * 目录、脚注这类文内跳转经它先把目标块呈现出来，不必经阅读面转交。
 */
export function windowHostOf(view: EditorView): WindowHost | null {
  return hosts.get(view) ?? null;
}

/**
 * 此刻是否「整篇呈现一个本该窗口化的文档」：窗口开关关着或在做对照，所有块都在页面里。
 * 窗口状态插件只装在够窗口化门槛的文档上（见 createMarkdownKernel），所以「有插件状态且是 full」即此情形。
 * 这种呈现下成片的异步内容必须按视口惰性交付（见 nodeviews/render.ts 的 scheduleRender）：
 * 真机上 dense 语料一关窗口，上千条缓存命中的公式同时直出，渲染进程从 0.6GB 顶到 1.2GB，回写积压二十多秒。
 * 窗口化呈现（页面里只有视口附近的块）与不够门槛的小文档不受影响。
 */
export function isWholeDocumentPresentation(view: EditorView): boolean {
  return windowStateKey.getState(view.state)?.mode === 'full';
}

export interface WindowStatePluginOptions {
  /** 挂载时是否就窗口化：渲染预览从临时区间起步；整篇呈现的形态从 full 起步，切换时再由控制器接管。 */
  initial: 'window' | 'full';
}

/**
 * 窗口状态插件：区间只由控制器（block-window.ts）经事务元数据写入；文档变化时区间按位置跟随。
 * 视图每次更新后叫一声控制器（文档变了先同步布局表），控制器自己判断是否需要对齐窗口。
 *
 * 即时渲染的按需视图（C 阶段）：页面里窗口外的块是不带 contentDOM 的空占位，选区落不进去——落进去时 ProseMirror 写不了
 * 页面选区，随后的 selectionchange 又把它拉回原处（方向键越不出窗口、查找 / 大纲落点后光标不动、撤销重做后选区丢失）。
 * 所以选区的事务一出来，就在同一轮更新里追加一个呈现事务：ProseMirror 先建好真实结构再画选区。
 */
export function windowStatePlugin(options: WindowStatePluginOptions): Plugin {
  /**
   * 本插件实例自己的视图（内核各建一个插件实例，视图重挂时随之更换）。追加事务里拿不到视图，选区物化要经它的控制器算区间：
   * 按它取，不再用「最近一次更新的视图」那种模块级单例——多标签、暂存视图并存时单例会指向别的阅读面的控制器。
   */
  let owner: EditorView | null = null;
  return new Plugin<WindowState>({
    key: windowStateKey,
    state: {
      init: (_config, state) => options.initial === 'window'
        ? windowState('window', initialRanges(state.doc), state.doc, 0)
        : fullWindowState(),
      apply(tr, value: WindowState, _oldState, newState) {
        const next = tr.getMeta(windowStateKey) as WindowState | undefined;
        // ProseMirror 给每笔追加事务都带上 appendedTransaction；根事务（读者编辑、控制器换窗）把追加轮次归零
        const appended = tr.getMeta('appendedTransaction') !== undefined;
        if (next) return appended ? { ...next, appendPass: value.appendPass + 1 } : { ...next, appendPass: 0 };
        const pass = appended ? value.appendPass : 0;
        if (!tr.docChanged || value.mode !== 'window' || !value.ranges.length) return pass === value.appendPass ? value : { ...value, appendPass: pass };
        const ranges: BlockRange[] = [];
        for (const range of value.ranges) {
          const mapped = remapRange(range, tr, _oldState.doc, newState.doc);
          if (mapped) ranges.push(mapped);
        }
        return windowState('window', ranges, newState.doc, value.generation, pass);
      },
    },
    appendTransaction(_transactions, _oldState, newState) {
      const host = owner ? hosts.get(owner) : null;
      const value = windowStateKey.getState(newState);
      if (value?.mode !== 'window' || !host?.selectionRanges) return null;
      // 递归硬上限：轮次记在插件状态里（本插件每追加一次加一，根事务归零），别的插件插进来追加事务也清不掉它。
      // 物化会改呈现、可能再引出物化请求——没有上限，选区落点一旦异常就是 EditorState.applyTransaction 的死循环。
      if (value.appendPass >= APPEND_PASS_MAX) return null;
      // 只在可编辑形态（即时渲染）做选区物化：渲染预览的选区钉住走控制器的 pinnedIndexes（与统计同一份账本），
      // 这里再追加一次会让插件侧的区间比控制器多出一块——窗口统计与页面真实块数对不上（真机：presented 55 vs live 56）
      if (!host.isEditable?.()) return null;
      const extra = host.selectionRanges(newState);
      if (!extra?.length) return null;
      host.noteMaterializeStart?.();
      // 同一容器的二级区间只留新的；顶层区间只增不减（主区间照旧排最前）
      const ranges = [...value.ranges.filter(range => range.parent < 0 || !extra.some(add => add.parent === range.parent)), ...extra];
      return newState.tr.setMeta(windowStateKey, windowState('window', ranges, newState.doc, value.generation));
    },
    props: {
      decorations: state => windowStateKey.getState(state)?.decorations ?? null,
      /**
       * 指针落在合并占位上：按下时不让浏览器把插入点放到别处，抬起时按指针所在的文档位置把那一块呈现出来、把光标落到指针处。
       * 「载入后面的内容」入口与真实块上的事件照旧。
       */
      handleDOMEvents: { mousedown: onSpacerPointer, mouseup: onSpacerPointer },
      /**
       * 方向键越出窗口：先把光标所在块的外侧邻块呈现出来，再让浏览器照常移动插入点（原生插入点不会进不进布局的占位，
       * 不先呈现的话会直接跳到别处的可见文字上）。Ctrl+End / Ctrl+Home：整篇跳到文末 / 文首（渲染预览形态的同一处理见 MarkdownSurface）。
       */
      handleKeyDown(view, event) {
        const host = hosts.get(view), value = windowStateKey.getState(view.state);
        if (!host || !view.editable || !value || value.mode !== 'window') return false;
        if ((event.ctrlKey || event.metaKey) && !event.altKey && (event.key === 'End' || event.key === 'Home')) {
          event.preventDefault();
          const end = event.key === 'End';
          if (end) host.revealEnd?.(); else { host.revealPosition?.(1); host.scrollToBlock?.(0); }
          const doc = view.state.doc;
          view.focus();
          view.dispatch(view.state.tr.setSelection(TextSelection.near(doc.resolve(end ? doc.content.size - 1 : 1), end ? -1 : 1)));
          return true;
        }
        if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
          host.presentAdjacent?.(view.state.selection.head, event.key === 'ArrowDown' ? 'after' : 'before');
        }
        return false;
      },
    },
    view(editorView) {
      owner = editorView;
      return {
        update(view, previous) {
          const host = hosts.get(view);
          if (!host) return;
          if (previous.doc !== view.state.doc) host.trackDocument(view.state.doc);
          host.scheduleSync();
        },
        destroy() {
          if (isReconfiguring(editorView)) return;
          const host = hosts.get(editorView);
          hosts.delete(editorView);
          if (owner === editorView) owner = null;
          host?.destroy();
        },
      };
    }
  });
}
