// search-session —— 管理当前文档 / 已开标签 / 目录三种范围的会话内搜索状态、历史与导出。
// 历史与结果仅存内存，清空历史绝不写盘；通过 generation 递增拦截过期请求的晚到回执。
import type {
  FindOptions,
  SearchCursor,
  SearchHitItem,
  SearchPage,
  SearchScope,
  SearchSkippedItem,
  SearchSourceRef,
} from '../common/ipc';

export interface SearchHistoryEntry {
  readonly scope: SearchScope;
  readonly pattern: string;
  readonly include: string;
  readonly exclude: string;
  readonly respectGitignore: boolean;
  readonly flags: FindOptions;
}

export interface SearchSessionSnapshot {
  queryId: string;
  generation: number;
  scope: SearchScope;
  pattern: string;
  include: string;
  exclude: string;
  respectGitignore: boolean;
  flags: FindOptions;
  hits: SearchHitItem[];
  skipped: SearchSkippedItem[];
  skippedCount: number;
  filesScanned: number;
  filesMatched: number;
  linesMatched: number;
  hitsMatched: number;
  limits: string[];
  complete: boolean;
  cancelled: boolean;
  expired: boolean;
  cursor: SearchCursor | null;
  scrollTop: number;
}

const MAX_HISTORY = 20;

export class SearchSession {
  private seq = 0;
  private history: SearchHistoryEntry[] = [];
  private active: SearchSessionSnapshot | null = null;

  get current(): SearchSessionSnapshot | null {
    return this.active;
  }

  get recent(): readonly SearchHistoryEntry[] {
    return this.history;
  }

  clearHistory(): void {
    this.history = [];
  }

  saveScroll(scrollTop: number): void {
    if (this.active) this.active.scrollTop = scrollTop;
  }

  begin(params: {
    queryId: string;
    scope: SearchScope;
    pattern: string;
    include: string;
    exclude: string;
    respectGitignore: boolean;
    flags: FindOptions;
  }): SearchSessionSnapshot {
    const generation = ++this.seq;
    const entry: SearchHistoryEntry = {
      scope: params.scope,
      pattern: params.pattern,
      include: params.include,
      exclude: params.exclude,
      respectGitignore: params.respectGitignore,
      flags: { ...params.flags },
    };
    if (params.pattern) {
      this.history = [
        entry,
        ...this.history.filter(
          h =>
            h.pattern !== entry.pattern ||
            h.scope !== entry.scope ||
            h.include !== entry.include ||
            h.exclude !== entry.exclude,
        ),
      ].slice(0, MAX_HISTORY);
    }
    this.active = {
      queryId: params.queryId,
      generation,
      ...entry,
      hits: [],
      skipped: [],
      skippedCount: 0,
      filesScanned: 0,
      filesMatched: 0,
      linesMatched: 0,
      hitsMatched: 0,
      limits: [],
      complete: false,
      cancelled: false,
      expired: false,
      cursor: null,
      scrollTop: 0,
    };
    return this.active;
  }

  /** 仅接受匹配当前 queryId 与 generation 的分页结果，防止旧请求晚到串批。 */
  applyPage(page: SearchPage, append: boolean): boolean {
    if (!this.active) return false;
    if (page.queryId !== this.active.queryId || page.generation !== this.active.generation) {
      return false;
    }
    this.active.hits = append ? [...this.active.hits, ...page.hits] : [...page.hits];
    this.active.skipped = append ? [...this.active.skipped, ...page.skipped] : [...page.skipped];
    this.active.skippedCount = page.skippedCount;
    this.active.filesScanned = page.filesScanned;
    this.active.filesMatched = page.filesMatched;
    this.active.linesMatched = page.linesMatched;
    this.active.hitsMatched = page.hitsMatched;
    this.active.limits = [...page.limits];
    this.active.complete = page.complete;
    this.active.cancelled = page.cancelled;
    this.active.expired = page.expired;
    this.active.cursor = page.cursor ?? null;
    return true;
  }

  markCancelled(): void {
    if (!this.active) return;
    this.active.cancelled = true;
    this.active.complete = false;
    this.active.cursor = null;
  }

  /** 生成可复制或导出的文本：显式标注来源（memory/disk）、跳过明细与不完整标记。 */
  formatExport(selected?: readonly SearchHitItem[]): string {
    const snap = this.active;
    if (!snap) return '';
    const hits = selected ?? snap.hits;
    const incomplete = !snap.complete || snap.cancelled || snap.expired || snap.limits.length > 0;
    const header = [
      JSON.stringify({
        queryId: snap.queryId,
        generation: snap.generation,
        scope: snap.scope,
        pattern: snap.pattern,
        include: snap.include,
        exclude: snap.exclude,
        respectGitignore: snap.respectGitignore,
        flags: snap.flags,
      }),
      `complete=${snap.complete} cancelled=${snap.cancelled} expired=${snap.expired} incomplete=${incomplete} filesScanned=${snap.filesScanned} filesMatched=${snap.filesMatched} linesMatched=${snap.linesMatched} hitsMatched=${snap.hitsMatched} skipped=${snap.skippedCount}${snap.limits.length ? ` limits=${snap.limits.join(',')}` : ''}`,
    ];
    const body = hits.map(
      h => `[${h.origin}] ${h.path}:${h.line}:${h.col}: ${h.context}`,
    );
    const skips = snap.skipped.map(s => `SKIPPED: ${s.path}: ${s.reason}`);
    if (snap.skippedCount > snap.skipped.length) {
      skips.push(`OMITTED_SKIPPED: ${snap.skippedCount - snap.skipped.length}`);
    }
    return [...header, ...body, ...skips].join('\n');
  }

  /** 按范围筛选已打开标签的权威来源（有未保存修改走 memory，否则走 disk）。 */
  static buildSources(
    scope: SearchScope,
    tabs: ReadonlyArray<{ path: string; dirty: boolean; content?: string; len?: number; modifiedMs?: number }>,
    activePath?: string | null,
  ): SearchSourceRef[] {
    if (scope === 'directory') return [];
    const target = scope === 'current'
      ? tabs.filter(t => t.path === activePath)
      : tabs;
    return target.map(t =>
      t.dirty || t.path.startsWith('draft://')
        ? { path: t.path, origin: 'memory' as const, content: t.content ?? '' }
        : {
          path: t.path,
          origin: 'disk' as const,
          expectedLen: t.len,
          expectedModifiedMs: t.modifiedMs,
        },
    );
  }
}
