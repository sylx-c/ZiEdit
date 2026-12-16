// pm/dom-batch.ts —— NodeView 异步回写的合并执行。
//
// ProseMirror 的 DOMObserver 每收到一OM 变更都会同步读一次选区；在大文档里这一读要等一次强制布局。
// 每个 NodeView 的异步结果（代码着色、图片地址、公式成图）各自回写时，一次回写就是一批、一次布局：
// dense-2m（2,104 个代码块 + 2,104 张图片）挂载期的主线程时间有一半耗在这里（真机 CPU profile）。
//
// 文档足够大时，把同一时间窗内到期的回写合并到一个任务里执行，一批变更只触发一次读选区与布局；
// 小文档的强制布局本就便宜，保持即时回写（既有测试在微任务级观察回写，行为不变）。

/** 文档内容大小（字符）超过它才合并回写。 */
export const DOM_BATCH_THRESHOLD = 200_000;
/** 合并时间窗：约为一帧。 */
export const DOM_BATCH_WINDOW_MS = 16;
/** 单次合并执行的主线程时间预算：超过后余下回写顺延到下一个窗口。 */
export const DOM_BATCH_SLICE_MS = 8;

type Task = () => void;

export interface DomBatcher {
  /** 立即执行，或在下一个合并窗口里与其它回写一起执行。 */
  add(task: Task): void;
  /** 立即执行全部待处理回写（测试与销毁前使用）。 */
  flush(): void;
  /** 当前排队中的回写数。 */
  readonly size: number;
}

/** 把回写里的异常上报到全局（门禁的错误收集器与控制台都能看到），不让它中断同批的其余回写。 */
function reportAsync(error: unknown): void {
  if (typeof window !== 'undefined' && typeof ErrorEvent === 'function') {
    window.dispatchEvent(new ErrorEvent('error', { error, message: error instanceof Error ? error.message : String(error) }));
    return;
  }
  queueMicrotask(() => { throw error; });
}

export function createDomBatcher(enabled: boolean, windowMs = DOM_BATCH_WINDOW_MS): DomBatcher {
  if (!enabled) {
    return { add: task => task(), flush: () => {}, get size() { return 0; } };
  }
  let pending: Task[] = [];
  let cursor = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const step = (): boolean => {
    const task = pending[cursor++];
    try { task(); } catch (error) { reportAsync(error); }
    return cursor < pending.length;
  };
  const runAll = (): void => {
    while (cursor < pending.length) step();
    pending = []; cursor = 0;
  };
  const run = (): void => {
    timer = undefined;
    const started = performance.now();
    // 一批回写的累计占用超过时间预算时，余下的顺延到下一个窗口：Worker 一次返回多块结果
    // （滚动初期几十个代码块同时换入着色）也不会挤成一个长任务。
    while (step()) {
      if (performance.now() - started >= DOM_BATCH_SLICE_MS) {
        timer = setTimeout(run, windowMs);
        return;
      }
    }
    pending = []; cursor = 0;
  };
  return {
    add(task): void {
      pending.push(task);
      timer ??= setTimeout(run, windowMs);
    },
    flush(): void {
      if (timer !== undefined) clearTimeout(timer);
      timer = undefined;
      runAll();
    },
    get size(): number { return pending.length - cursor; },
  };
}

const immediate = createDomBatcher(false);
let large: DomBatcher | undefined;
const batcherFor = (enabled: boolean): DomBatcher => {
  if (!enabled) return immediate;
  large ??= createDomBatcher(true);
  return large;
};

/** 是否值得合并：按 PM 文档的内容大小判断。 */
export function shouldBatchDomWrites(doc: { content: { size: number } }): boolean {
  return doc.content.size >= DOM_BATCH_THRESHOLD;
}

/**
 * 安排一次 NodeView 异步回写。`view` 须仍持有当前文档；回写内部照常检查「节点是否已被销毁 / 世代是否已变」。
 * 调用方不得依赖回写同步发生，也不得在入队前改 DOM（否则合并就失去意义）。
 */
export function batchDomWrite(view: { state: { doc: { content: { size: number } } } }, task: Task): void {
  batcherFor(shouldBatchDomWrites(view.state.doc)).add(task);
}
