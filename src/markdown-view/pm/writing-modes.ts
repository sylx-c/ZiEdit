// pm/writing-modes.ts —— 沉浸写作的两种状态：专注模式与打字机模式。
// 专注模式：淡化非当前块。只给选区所在的顶层块加一个标记类，其余块由样式降不透明度——纯透明度，不改任何几何，
//          阅读位置与窗口化的高度记账都不受影响；标记只在一处，光标换块时只有新旧两块的装饰在变。
// 打字机模式：阅读栏上下各留出约半屏的留白（文首、文末的行也到得了视口中线），编辑时把光标所在行平滑滚到视口中部。
//          留白改变阅读栏的上内边距，那是视口窗口的内容坐标原点：开关留白后通知窗口控制器同步原点。
// 两种状态存放在编辑器状态里（切换是一个不改文档的事务），只对可编辑形态生效；渲染预览里开关只是被记住。
import { Plugin, PluginKey, type EditorState } from 'prosemirror-state';
import { Decoration, DecorationSet, type EditorView } from 'prosemirror-view';
import { markUserScroll } from '../../common/user-scroll';
import { windowHostOf } from './window/window-plugin';

/** 阅读栏根节点上的两个状态类（样式见 styles.css）。 */
const FOCUS_MODE_CLASS = 'md-focus-mode';
const TYPEWRITER_MODE_CLASS = 'md-typewriter';
/** 选区所在的顶层块（专注模式下唯一不淡化的块）。 */
const ACTIVE_BLOCK_CLASS = 'md-focus-active';
/** 光标行停在视口的这个高度比例上。 */
const CARET_LINE_RATIO = 0.5;
/** 光标行离目标位置不到这么多像素时不滚（同一行里继续输入不产生可见移动）。 */
const CENTER_TOLERANCE_PX = 2;

interface WritingModes {
  focus: boolean;
  typewriter: boolean;
}

const KEY = new PluginKey<WritingModes>('markdownWritingModes');

export function focusModeEnabled(state: EditorState): boolean { return KEY.getState(state)?.focus === true; }
export function typewriterModeEnabled(state: EditorState): boolean { return KEY.getState(state)?.typewriter === true; }

function setMode(view: EditorView, patch: Partial<WritingModes>): void {
  const current = KEY.getState(view.state);
  if (!current) return;
  const next = { ...current, ...patch };
  if (next.focus === current.focus && next.typewriter === current.typewriter) return;
  view.dispatch(view.state.tr.setMeta(KEY, next));
}

/** 专注模式开关（淡化非当前块）。 */
export function setFocusMode(view: EditorView, enabled: boolean): void { setMode(view, { focus: enabled }); }
/** 打字机模式开关（光标行保持在视口中部）。 */
export function setTypewriterMode(view: EditorView, enabled: boolean): void { setMode(view, { typewriter: enabled }); }

/** 选区覆盖的顶层块：光标所在的那一块；跨块选区时是被选中的那几块。 */
function activeBlocks(state: EditorState): Array<{ from: number; to: number }> {
  const { $from, $to } = state.selection;
  const doc = state.doc;
  if (!doc.childCount) return [];
  // 整块节点选区的端点落在块的前后（深度 0）：终点是下一块的下标，退回一块
  const first = $from.index(0);
  const last = $to.depth ? $to.index(0) : Math.max(first, $to.index(0) - 1);
  const blocks: Array<{ from: number; to: number }> = [];
  // 只量落在选区里的块：选区起点块的位置由 $from.before(1) 直接给出，不再从文档头逐块累加；
  // 选区之后的块与结果无关，循环到 last 即止。
  let from = $from.depth >= 1 ? $from.before(1) : 0;
  for (let index = $from.depth >= 1 ? first : 0; index <= last; index++) {
    const size = doc.child(index).nodeSize;
    if (index >= first) blocks.push({ from, to: from + size });
    from += size; // 顶层块首尾相接：下一块紧接在这一块之后
  }
  return blocks;
}

function activeBlockDecorations(state: EditorState): DecorationSet {
  if (!focusModeEnabled(state)) return DecorationSet.empty;
  const blocks = activeBlocks(state);
  return blocks.length ? DecorationSet.create(state.doc, blocks.map(block => Decoration.node(block.from, block.to, { class: ACTIVE_BLOCK_CLASS })))
    : DecorationSet.empty;
}

/** 阅读面的滚动容器（写作模式只对它工作）；文档没有挂在阅读面上时为 null。 */
function scrollerOf(view: EditorView): HTMLElement | null {
  return view.dom.closest<HTMLElement>('.md-pm-scroll');
}

/** 光标（或选区终点）在页面上的位置：正文与代码块子编辑器都读页面选区；焦点在源码框这类文本控件里时取控件的中心。 */
function caretRect(view: EditorView): DOMRect | null {
  const document = view.dom.ownerDocument;
  const active = document.activeElement;
  if (active instanceof HTMLTextAreaElement || active instanceof HTMLInputElement) {
    return view.dom.contains(active) ? active.getBoundingClientRect() : null;
  }
  const selection = document.getSelection();
  if (!selection?.rangeCount || !view.dom.contains(selection.focusNode)) return null;
  const range = selection.getRangeAt(0).cloneRange();
  range.setEnd(selection.focusNode ?? range.endContainer, selection.focusOffset);
  range.collapse(false);
  const rects = range.getClientRects();
  const rect = rects.length ? rects[rects.length - 1] : range.getBoundingClientRect();
  return rect && (rect.height || rect.width) ? rect : null;
}

/**
 * 把光标所在行滚到视口中部。只做纵向位移；目标超出可滚范围时停在边界。
 * 程序化的滚动先登记用户意图（与缩略图、自绘滚动条同一约定），图表的让路与分批重估据此知道这是写作者的动作。
 */
export function centerCaretLine(view: EditorView): boolean {
  const scroller = scrollerOf(view);
  if (!scroller) return false;
  const rect = caretRect(view);
  if (!rect) return false;
  const box = scroller.getBoundingClientRect();
  const delta = rect.top + rect.height / 2 - (box.top + box.height * CARET_LINE_RATIO);
  if (Math.abs(delta) < CENTER_TOLERANCE_PX) return false;
  const limit = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
  const top = Math.min(limit, Math.max(0, scroller.scrollTop + delta));
  markUserScroll(scroller);
  if (typeof scroller.scrollTo === 'function') {
    try { scroller.scrollTo({ top, behavior: 'smooth' }); return true; } catch { /* 不支持带选项的调用时退到直接定位 */ }
  }
  scroller.scrollTop = top;
  return true;
}

/** 两种状态的插件：状态、专注模式的装饰，以及根节点类名与打字机居中的副作用。 */
export function writingModesPlugin(): Plugin {
  return new Plugin<WritingModes>({
    key: KEY,
    state: {
      init: () => ({ focus: false, typewriter: false }),
      apply(tr, value) { const next = tr.getMeta(KEY) as WritingModes | undefined; return next ?? value; },
    },
    props: { decorations: activeBlockDecorations },
    view(view) {
      const document = view.dom.ownerDocument;
      const listeners = new AbortController();
      const signal = listeners.signal;
      // 指针按着（拖选、点选）：这期间的选区变化不是键盘移动光标，不打断读者的手动定位
      let pointerActive = false;
      let frame = 0;
      let resizeObserver: ResizeObserver | undefined;
      let observed: HTMLElement | null = null;
      const readPaddingTop = (dom: HTMLElement): number => parseFloat(getComputedStyle(dom).paddingTop) || 0;
      // 初挂时阅读面样式还未就位。仅切换留白或观察打字机视口变化时量取，避免整篇提前排版。
      let lastPaddingTop: number | undefined;
      const compensateOrigin = (current: EditorView): void => {
        const nextPaddingTop = readPaddingTop(current.dom);
        const delta = nextPaddingTop - (lastPaddingTop ?? nextPaddingTop);
        lastPaddingTop = nextPaddingTop;
        // 留白改变了内容坐标原点：优先交由激活中的窗口控制器同步，无窗口或未激活窗口时直接按差值平移滚动位置
        const handled = windowHostOf(current)?.refreshOrigin?.() === true;
        if (!handled && delta !== 0) {
          const scroller = scrollerOf(current);
          if (scroller) {
            const limit = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
            scroller.scrollTop = Math.min(limit, Math.max(0, scroller.scrollTop + delta));
          }
        }
      };
      view.dom.addEventListener('pointerdown', event => { if (event.button === 0) pointerActive = true; }, { signal });
      document.addEventListener('pointerup', () => { pointerActive = false; }, { capture: true, signal });
      document.addEventListener('pointercancel', () => { pointerActive = false; }, { capture: true, signal });
      // 输入法组字期间不滚（滚动会打断候选窗），上屏后再把光标行送回中部；仅打字机模式开启且可编辑时
      view.dom.addEventListener('compositionend', () => { if (view.editable && typewriterModeEnabled(view.state) && !pointerActive) schedule(); }, { signal });
      const stopObserving = (): void => {
        if (observed) resizeObserver?.unobserve(observed);
        observed = null;
      };
      const ensureObserving = (current: EditorView): void => {
        if (observed) return;
        const scroller = scrollerOf(current);
        if (scroller && typeof ResizeObserver !== 'undefined') {
          lastPaddingTop ??= readPaddingTop(current.dom);
          resizeObserver ??= new ResizeObserver(() => { if (observed) compensateOrigin(current); });
          resizeObserver.observe(scroller);
          observed = scroller;
        }
      };
      const syncClasses = (current: EditorView): void => {
        // 两种状态只对可编辑形态生效
        const focus = focusModeEnabled(current.state) && current.editable;
        const typewriter = typewriterModeEnabled(current.state) && current.editable;
        current.dom.classList.toggle(FOCUS_MODE_CLASS, focus);
        const had = current.dom.classList.contains(TYPEWRITER_MODE_CLASS);
        if (typewriter === had) {
          if (typewriter) ensureObserving(current);
          return;
        }
        lastPaddingTop = readPaddingTop(current.dom);
        current.dom.classList.toggle(TYPEWRITER_MODE_CLASS, typewriter);
        compensateOrigin(current);
        if (typewriter) {
          ensureObserving(current);
          // 仅编辑器已持焦点时才居中光标行，避免刚切入即时渲染时触发无焦点跳转
          if (current.dom.contains(document.activeElement)) schedule();
        } else stopObserving();
      };
      const schedule = (): void => {
        if (frame) return;
        // 下一帧再量、再滚：不在按键处理里强制排版；没有动画帧的环境退到定时器
        const run = (): void => { frame = 0; if (!view.isDestroyed) centerCaretLine(view); };
        frame = typeof requestAnimationFrame === 'function' ? requestAnimationFrame(run) : window.setTimeout(run, 16);
      };
      syncClasses(view);
      return {
        update(current, previous) {
          syncClasses(current);
          if (!typewriterModeEnabled(current.state) || !current.editable || pointerActive || current.composing) return;
          // 焦点得在正文、代码块或源码框里：查找条、菜单里的按键不算写作
          if (!current.dom.contains(document.activeElement)) return;
          if (current.state.doc !== previous.doc || current.state.selection !== previous.selection) schedule();
        },
        destroy() {
          if (frame) {
            if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(frame); else clearTimeout(frame);
          }
          stopObserving();
          resizeObserver?.disconnect();
          listeners.abort();
        },
      };
    },
  });
}
