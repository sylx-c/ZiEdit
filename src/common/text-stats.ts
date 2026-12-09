// text-stats —— 文本的字数统计口径与「按版本缓存」的统计来源：状态栏字数格与统计详情弹层共用。
// 状态栏每个滚动帧都会来读统计，所以这里的契约是零开销：版本号没变直接返回缓存；
// 渲染面（ProseMirror 文档）按节点缓存的实现在 markdown-view/pm/word-count.ts，复用这里的文本口径。

export interface MarkdownWordStats {
  /** 中日韩文字的字符数（汉字、假名、谚文）。 */
  cjkChars: number;
  /** 连续的拉丁字母 / 数字词元数。 */
  latinWords: number;
  /** 综合字词数 = 中日韩字符数 + 拉丁词数；状态栏主摘要与阅读时长用它。 */
  words: number;
  /** 含空白的总字符数。 */
  charsWithSpaces: number;
  /** 不含空白的字符数。 */
  charsNoSpaces: number;
  /** 内容块数：渲染面是顶层非空块数，源码面是非空行数。 */
  blocks: number;
  /** 预计阅读时长（分钟）：每分钟 300 个中日韩字符、200 个拉丁词；空文档为 0。 */
  readingMinutes: number;
}

// 汉字与假名、谚文按字计；中日韩标点（Script=Common）不是字，不计入字数。
const CJK_CHAR = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/gu;
const LATIN_WORD = /[\p{Script=Latin}\p{N}]+/gu;

/** 与正则 `\s` 同口径的空白判定（按 UTF-16 码元），避免逐字符跑正则。 */
function isSpace(code: number): boolean {
  if (code === 0x20 || (code >= 0x09 && code <= 0x0d)) return true;
  return code === 0xa0 || code === 0x1680 || (code >= 0x2000 && code <= 0x200a)
    || code === 0x2028 || code === 0x2029 || code === 0x202f || code === 0x205f || code === 0x3000 || code === 0xfeff;
}

function countMatches(text: string, pattern: RegExp): number {
  let count = 0;
  for (const _ of text.matchAll(pattern)) count++;
  return count;
}

export function readingMinutes(cjkChars: number, latinWords: number): number {
  return cjkChars + latinWords > 0 ? Math.max(1, Math.ceil(cjkChars / 300 + latinWords / 200)) : 0;
}

export function emptyWordStats(): MarkdownWordStats {
  return { cjkChars: 0, latinWords: 0, words: 0, charsWithSpaces: 0, charsNoSpaces: 0, blocks: 0, readingMinutes: 0 };
}

export function addWordStats(into: MarkdownWordStats, part: MarkdownWordStats): void {
  into.cjkChars += part.cjkChars;
  into.latinWords += part.latinWords;
  into.words += part.words;
  into.charsWithSpaces += part.charsWithSpaces;
  into.charsNoSpaces += part.charsNoSpaces;
}

/** 一段纯文本的字数；块数按调用方的语境另计。 */
export function textWordStats(text: string, blocks: number): MarkdownWordStats {
  let spaces = 0;
  for (let i = 0; i < text.length; i++) if (isSpace(text.charCodeAt(i))) spaces++;
  const cjkChars = countMatches(text, CJK_CHAR);
  const latinWords = countMatches(text, LATIN_WORD);
  return {
    cjkChars, latinWords, words: cjkChars + latinWords,
    charsWithSpaces: text.length, charsNoSpaces: text.length - spaces,
    blocks, readingMinutes: readingMinutes(cjkChars, latinWords),
  };
}

/**
 * 源码文本的扫描进度：可以分片推进（scanSourceSlice），结果与一次扫完整篇完全一致。
 * 带 Unicode 属性的正则走解释执行，扫一遍 4 MiB 要一百多毫秒：状态栏的字数格把大文本拆成若干片，片与片之间让出主线程。
 */
export interface SourceScan {
  readonly text: string;
  /** 已扫到的位置（UTF-16 码元） */
  from: number;
  spaces: number;
  cjkChars: number;
  latinWords: number;
  blocks: number;
  /** 上一片以拉丁词字符收尾：下一片若以拉丁词字符起头，两片各算的半个词要并成一个 */
  openWord: boolean;
  /** 上一片的末行没有换行收尾且已有内容：它与下一片的首行是同一行 */
  openLine: boolean;
}

/** 一片至多这么多个码元（约两毫秒）；接缝落在代理对中间时把整个代理对让给后一片 */
export const SOURCE_SLICE_CHARS = 64 * 1024;
/** 一次调度里连续扫描的时长上限（毫秒，缺省值）：到了就把下一片排到下一次调度 */
const DEFAULT_SLICE_BUDGET_MS = 6;

const LATIN_WORD_HEAD = /^[\p{Script=Latin}\p{N}]/u, LATIN_WORD_TAIL = /[\p{Script=Latin}\p{N}]$/u;
const HIGH_SURROGATE_MIN = 0xd800, HIGH_SURROGATE_MAX = 0xdbff;

export function startSourceScan(text: string): SourceScan {
  return { text, from: 0, spaces: 0, cjkChars: 0, latinWords: 0, blocks: 0, openWord: false, openLine: false };
}

export function sourceScanDone(scan: SourceScan): boolean {
  return scan.from >= scan.text.length;
}

/** 扫至多 chars 个码元（至多一片）：各段的接缝按「同一条正则、同一个 split 扫完整篇」的结果折算。 */
export function scanSourceSlice(scan: SourceScan, chars = SOURCE_SLICE_CHARS): void {
  const { text } = scan;
  let end = Math.min(text.length, scan.from + chars);
  const last = text.charCodeAt(end - 1);
  if (end < text.length && last >= HIGH_SURROGATE_MIN && last <= HIGH_SURROGATE_MAX) end++;
  const chunk = text.slice(scan.from, end);
  scan.from = end;
  for (let i = 0; i < chunk.length; i++) if (isSpace(chunk.charCodeAt(i))) scan.spaces++;
  scan.cjkChars += countMatches(chunk, CJK_CHAR);
  scan.latinWords += countMatches(chunk, LATIN_WORD) - (scan.openWord && LATIN_WORD_HEAD.test(chunk) ? 1 : 0);
  scan.openWord = LATIN_WORD_TAIL.test(chunk);
  const lines = chunk.split('\n');
  let nonBlank = 0;
  for (const line of lines) if (line.trim()) nonBlank++;
  // 上一片的末行没有换行收尾：它与这一片的首行是同一行，两边都有内容时只算一行
  if (scan.openLine && lines[0]!.trim()) nonBlank--;
  scan.blocks += nonBlank;
  // 没见到换行的片不结束未闭合的行：这一片全是空白时，未闭合行里先前已有的内容仍算数
  scan.openLine = lines.length > 1 ? !!lines[lines.length - 1]!.trim() : scan.openLine || !!lines[0]!.trim();
}

export function sourceScanStats(scan: SourceScan): MarkdownWordStats {
  const { cjkChars, latinWords } = scan;
  return {
    cjkChars, latinWords, words: cjkChars + latinWords,
    charsWithSpaces: scan.text.length, charsNoSpaces: scan.text.length - scan.spaces,
    blocks: scan.blocks, readingMinutes: readingMinutes(cjkChars, latinWords),
  };
}

/** 源码文本的字数：块数取非空行数（空行只是分隔，不算内容）。 */
export function sourceWordStats(text: string): MarkdownWordStats {
  if (!text) return emptyWordStats();
  const scan = startSourceScan(text);
  scanSourceSlice(scan, text.length);
  return sourceScanStats(scan);
}

export interface SourceStatsSource {
  /** 当前统计；版本没变时直接返回上一次的结果。 */
  stats(): MarkdownWordStats;
  dispose(): void;
}

export interface SourceStatsSourceOptions {
  /** 当前全文；取不到（视图未就绪）时返回 null。 */
  getText(): string | null;
  /** 文档版本号：变了才需要重算。 */
  revision(): number;
  /** 不超过这个长度的文本同步重算；更长的延后到空闲，期间沿用旧值。 */
  syncMaxChars?: number;
  /** 延后重算得出结果之后调用（状态栏据此重画字数格）。 */
  onUpdate?: () => void;
  /** 一次调度里连续扫描的时长上限（毫秒）：每次调度至少扫一片，超时后把下一片排到下一次调度。 */
  sliceBudgetMs?: number;
  /** 调度器（缺省 requestIdleCallback，没有则退到 setTimeout）。 */
  schedule?: (callback: () => void) => unknown;
  cancel?: (ticket: unknown) => void;
}

/**
 * 按版本缓存的统计来源：状态栏每个滚动帧都会来读，这里必须零开销。
 * 版本号没变直接返回缓存；变了且文本不大就同步重算；大文本的重算排到空闲时段、分片扫描（每次调度只占几毫秒），
 * 期间继续显示上一次的结果，打字与滚动都不被整篇扫描打断。
 */
export function createSourceStatsSource(options: SourceStatsSourceOptions): SourceStatsSource {
  const syncMaxChars = options.syncMaxChars ?? 128 * 1024;
  const budgetMs = options.sliceBudgetMs ?? DEFAULT_SLICE_BUDGET_MS;
  let current = emptyWordStats();
  let computedRevision = -1;
  let ticket: unknown;
  let pending = false;
  let disposed = false;
  /** 在途的分片扫描与它起算时的版本：版本变了就作废，下一次调度按最新全文重来 */
  let job: { scan: SourceScan; revision: number } | undefined;
  const idle = (globalThis as { requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number }).requestIdleCallback;
  const cancelIdle = (globalThis as { cancelIdleCallback?: (id: number) => void }).cancelIdleCallback;
  const schedule = options.schedule ?? ((callback: () => void): unknown =>
    typeof idle === 'function' ? idle.call(globalThis, callback, { timeout: 500 }) : setTimeout(callback, 120));
  const cancel = options.cancel ?? ((handle: unknown) => {
    if (typeof cancelIdle === 'function') cancelIdle.call(globalThis, handle as number); else clearTimeout(handle as ReturnType<typeof setTimeout>);
  });
  const step = (): void => {
    ticket = undefined;
    if (!job) {
      const text = options.getText();
      if (text === null) { pending = false; return; }
      job = { scan: startSourceScan(text), revision: options.revision() };
    }
    const started = performance.now();
    do { scanSourceSlice(job.scan); } while (!sourceScanDone(job.scan) && performance.now() - started < budgetMs);
    if (!sourceScanDone(job.scan)) { ticket = schedule(step); return; }
    const { scan, revision } = job;
    job = undefined;
    pending = false;
    current = sourceScanStats(scan);
    computedRevision = revision;
    options.onUpdate?.();
  };
  const dropPending = (): void => {
    if (pending) cancel(ticket);
    pending = false;
    ticket = undefined;
    job = undefined;
  };
  return {
    stats() {
      const revision = options.revision();
      if (revision === computedRevision) return current;
      const text = options.getText();
      if (text === null) return current;
      if (text.length <= syncMaxChars) {
        dropPending();
        current = sourceWordStats(text);
        computedRevision = revision;
        return current;
      }
      // 在算的是旧版本：作废，已排的那一次调度会按回调时刻的全文重来
      if (pending && job && job.revision !== revision) job = undefined;
      // 卸载之后不再排定：状态栏换成了别的文档，迟到的空闲回调没有意义
      if (!pending && !disposed) { pending = true; ticket = schedule(step); }
      return current;
    },
    dispose() {
      dropPending();
      disposed = true;
    },
  };
}
