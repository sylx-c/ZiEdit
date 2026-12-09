/**
 * Markdown 温内核缓存：渲染面切到源码面时，把「已卸载、未销毁」的 ProseMirror 内核暂存起来。
 *
 * 为什么要它：源码与渲染态共用同一个文档真相，切到源码只需要文本，渲染面随即可卸；但如果就此销毁内核，
 * 用户在源码里只扫一眼就切回来，也得把整篇重新解析一遍（几 MB 的文档要上百毫秒），撤销栈也随之丢失。
 * 内核卸载后仍然持有编辑器状态与撤销历史，只要文档没变就可以原样重新挂载。
 *
 * 不变量：
 * - 文档会话在任一时刻仍是唯一的内容权威（源码缓冲或富文本内核二选一）；这里只暂存「脱离会话、未被销毁」的内核，
 *   不参与任何读写判决。源码文本一旦改动，条目即作废。
 * - 命中与否以严格相等为准：长度与快速摘要只是省掉全文比较的前置筛，最终一定比对完整文本。
 * - 容量有界（条目数与单篇体量）；淘汰、失效都立即销毁内核，不占着内存。
 * - 归属校验：条目记下寄存时的归属对象（打开该文档的标签），归属变了（标签被会话恢复替换）就不复用——
 *   内核创建时绑定的回调闭包引用的是旧对象。
 *
 * 这里只依赖内核的类型（`import type`）：壳层模块不得在运行期引入 ProseMirror。
 */
import type { MarkdownKernel } from '../markdown-view/pm/kernel';
import { WYSIWYG_LIMIT } from '../common/mode';

export interface MarkdownKernelCacheEntry {
  /** 缓存键：文档路径。 */
  path: string;
  /** 寄存时文本的字符数。 */
  textLength: number;
  /** 寄存时文本的快速摘要（长度 + 采样哈希），只用于省掉全文比较。 */
  textHash: string;
  /** 寄存时的完整文本（LF）：命中前与当前源码文本严格比对。 */
  textSnapshot: string;
  /** 已卸载、未销毁的内核；重新挂载即恢复编辑器状态与撤销历史。 */
  kernel: MarkdownKernel;
  /** 最近一次使用的时间戳（LRU 依据）。 */
  lastUsedAt: number;
  /** 寄存时的归属对象（标签）；取用时必须相同。 */
  owner: unknown;
}

/** 文本的快速摘要：长度 + 首尾与中段的采样哈希。整篇相同才会与另一份相同长度、采样也相同的文本碰撞，最终仍由全文比对裁决。 */
function textHash(text: string): string {
  const SAMPLES = 48;
  const SAMPLE_LENGTH = 64;
  const length = text.length;
  let hash = 0x811c9dc5;
  const mix = (code: number): void => {
    hash ^= code;
    hash = Math.imul(hash, 0x01000193) >>> 0;
  };
  mix(length);
  for (let sample = 0; sample < SAMPLES; sample++) {
    const start = length === 0 ? 0 : Math.floor((sample * length) / SAMPLES);
    const end = Math.min(length, start + SAMPLE_LENGTH);
    for (let i = start; i < end; i += 1) mix(text.charCodeAt(i));
  }
  return `${length}:${hash.toString(16)}`;
}

export class MarkdownKernelCache {
  private readonly entries = new Map<string, MarkdownKernelCacheEntry>();
  private clock = 0;

  constructor(
    /** 最多暂存的内核个数。 */
    private readonly limit = 2,
    /** 超过这个体量（字符）的文档不暂存：留着内核不如让出内存。 */
    private readonly maxTextLength = WYSIWYG_LIMIT,
  ) {}

  get size(): number { return this.entries.size; }

  /** 是否有该路径的条目（不校验文本）。 */
  has(path: string): boolean { return this.entries.has(path); }

  /** 该路径当前的条目（刷新 LRU，不取出）。 */
  peek(path: string): MarkdownKernelCacheEntry | null {
    const entry = this.entries.get(path);
    if (!entry) return null;
    entry.lastUsedAt = ++this.clock;
    return entry;
  }

  /**
   * 暂存一个已卸载、未销毁的内核。文本超限或容量已满时淘汰最久未用的条目并销毁其内核；
   * 同一路径已有条目时，旧条目随之作废。
   */
  put(path: string, text: string, kernel: MarkdownKernel, owner: unknown = null): void {
    this.discard(path);
    if (text.length > this.maxTextLength) { kernel.destroy(); return; }
    this.entries.set(path, { path, textLength: text.length, textHash: textHash(text), textSnapshot: text, kernel, lastUsedAt: ++this.clock, owner });
    while (this.entries.size > this.limit) {
      const oldest = [...this.entries.values()].sort((a, b) => a.lastUsedAt - b.lastUsedAt)[0]!;
      this.entries.delete(oldest.path);
      oldest.kernel.destroy();
    }
  }

  /**
   * 取出与当前源码文本一致的内核（条目随之离开缓存，由调用方接管）。
   * 文本或归属对不上：作废这条（销毁内核），返回 null——由调用方重新解析。
   */
  take(path: string, sourceText: string, owner: unknown = null): MarkdownKernel | null {
    const entry = this.entries.get(path);
    if (!entry) return null;
    this.entries.delete(path);
    if (entry.owner !== owner || entry.textLength !== sourceText.length
      || entry.textHash !== textHash(sourceText) || entry.textSnapshot !== sourceText) {
      entry.kernel.destroy();
      return null;
    }
    return entry.kernel;
  }

  /** 作废并销毁该路径的条目；返回是否确有条目。 */
  discard(path: string): boolean {
    const entry = this.entries.get(path);
    if (!entry) return false;
    this.entries.delete(path);
    entry.kernel.destroy();
    return true;
  }

  /** 文档改名：条目跟着新路径走；目标路径上已有的条目（被改名覆盖的旧文档）随之作废并销毁。 */
  rename(from: string, to: string): boolean {
    if (from === to) return false;
    const entry = this.entries.get(from);
    if (!entry) return false;
    this.entries.delete(from);
    this.discard(to);
    this.entries.set(to, { ...entry, path: to });
    return true;
  }

  /** 只保留仍打开的文档的条目，其余作废（关闭标签、会话恢复整组替换之后）。 */
  retain(openPaths: ReadonlySet<string>): void {
    for (const path of [...this.entries.keys()]) if (!openPaths.has(path)) this.discard(path);
  }

  /** 全部作废（退出、测试收尾）。 */
  clear(): void {
    for (const path of [...this.entries.keys()]) this.discard(path);
  }
}
