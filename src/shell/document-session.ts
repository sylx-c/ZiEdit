import type { CliMarkdownPreview } from '../common/ipc';
import type { CsvEditSession } from '../csv-view/edit-session';
import type { ViewMode } from '../common/mode';
import type { DiskBaseline, EditorBuffer, ExternalChangeState, MarkdownContentState } from '../common/editor-buffer';

export interface RecoveryState {
  content: string;
  diskChanged: boolean;
  meta?: import('../common/ipc').RecoveryMeta;
}

interface DocumentFields {
  cliPreview: CliMarkdownPreview;
  csv: CsvEditSession;
  buffer: EditorBuffer;
  content: MarkdownContentState;
  external: ExternalChangeState;
  recovery: RecoveryState;
  draft: string;
  dirty: boolean;
  encoding: string;
  size: number;
  mtime: number;
  saveEpoch: number;
  review: true;
  readonly: true;
  binary: true;
  deleted: true;
  discarded: true;
}

export interface DocumentSession {
  readonly sessionId: number;
  surface?: ViewMode;
  readonly draftId?: string;
  path: string;
  pathEpoch: number;
  revision: number;
  readonly fields: Partial<DocumentFields>;
}
export interface DocumentStateSnapshot {
  surface?: ViewMode;
  readOnly: boolean;
  dirty: boolean;
  encoding?: string;
  loadedDiskBaseline: DiskBaseline | null;
  observedDiskStat: DiskBaseline | null;
  recovery?: RecoveryState;
  revision: number;
  saveEpoch: number;
}
export interface DocumentTicket {
  readonly session: DocumentSession;
  readonly path: string;
  readonly pathEpoch: number;
  readonly saveEpoch: number;
  readonly revision: number;
}

function copyBaseline(value?: DiskBaseline | null): DiskBaseline | null {
  return value ? { ...value, ...(value.version && { version: { ...value.version } }) } : null;
}

/** 兼容装配层的按字段访问；数据只存放在文档记录中，不维护第二组 Map。
 *  导出仅为让壳层各模块的 ctx 类型能按名引用这些字段的类型（实例形态不变，仍是会话 store 唯一持有的访问器）。 */
export class SessionField<K extends keyof DocumentFields> {
  constructor(private owner: DocumentSessionStore, private key: K) {}
  get(path: string): DocumentFields[K] | undefined { return this.owner.get(path)?.fields[this.key]; }
  has(path: string): boolean { return this.get(path) !== undefined; }
  set(path: string, value: DocumentFields[K]): this { this.owner.ensure(path).fields[this.key] = value; return this; }
  delete(path: string): boolean {
    const session = this.owner.get(path);
    if (!session || !this.has(path)) return false;
    delete session.fields[this.key];
    return true;
  }
  *entries(): IterableIterator<[string, DocumentFields[K]]> {
    for (const session of this.owner.values()) {
      const value = session.fields[this.key];
      if (value !== undefined) yield [session.path, value];
    }
  }
  *keys(): IterableIterator<string> { for (const [path] of this.entries()) yield path; }
  [Symbol.iterator](): IterableIterator<[string, DocumentFields[K]]> { return this.entries(); }
  clear(): void { for (const path of this.keys()) this.delete(path); }
}

/** Source compatibility adapter. A rich document cannot acquire a second editable buffer. */
export class SourceBuffers {
  constructor(private readonly owner: DocumentSessionStore) {}

  get(path: string): EditorBuffer | undefined {
    const fields = this.owner.get(path)?.fields;
    const content = fields?.content;
    if (content) return content.kind === 'source' ? content.buffer : undefined;
    return fields?.buffer;
  }

  has(path: string): boolean { return this.get(path) !== undefined; }

  set(path: string, buffer: EditorBuffer): this {
    const session = this.owner.ensure(path);
    if (session.fields.content?.kind === 'rich') throw new Error('Cannot replace a rich document through the source buffer adapter');
    if (session.fields.content?.kind === 'source') session.fields.content = { kind: 'source', buffer };
    else session.fields.buffer = buffer;
    return this;
  }

  delete(path: string): boolean {
    const fields = this.owner.get(path)?.fields;
    if (!fields || !this.has(path)) return false;
    if (fields.content?.kind === 'source') delete fields.content;
    delete fields.buffer;
    return true;
  }

  *entries(): IterableIterator<[string, EditorBuffer]> {
    for (const { path } of this.owner.values()) {
      const buffer = this.get(path);
      if (buffer) yield [path, buffer];
    }
  }

  *keys(): IterableIterator<string> { for (const [path] of this.entries()) yield path; }
  [Symbol.iterator](): IterableIterator<[string, EditorBuffer]> { return this.entries(); }
  clear(): void { for (const path of this.keys()) this.delete(path); }
}

export class SessionFlag {
  constructor(private field: SessionField<'readonly' | 'binary' | 'deleted' | 'discarded'>) {}
  has(path: string): boolean { return this.field.has(path); }
  add(path: string): this { this.field.set(path, true); return this; }
  delete(path: string): boolean { return this.field.delete(path); }
  clear(): void { this.field.clear(); }
  [Symbol.iterator](): IterableIterator<string> { return this.field.keys(); }
}

/** 文档生命周期独立于挂载/停放的 DOM；会话身份使关闭前的异步结果失效。 */
export class DocumentSessionStore {
  private readonly sessions = new Map<string, DocumentSession>();
  private nextId = 1;
  readonly buffers = new SourceBuffers(this);
  readonly csv = new SessionField(this, 'csv');
  readonly external = new SessionField(this, 'external');
  readonly recovery = new SessionField(this, 'recovery');
  readonly drafts = new SessionField(this, 'draft');
  readonly dirty = new SessionField(this, 'dirty');
  readonly encoding = new SessionField(this, 'encoding');
  readonly sizes = new SessionField(this, 'size');
  readonly mtimes = new SessionField(this, 'mtime');
  // saveEpoch 不经通用字段访问器读写：只走 getSaveEpoch / bumpSaveEpoch（保存收口与改名是仅有的两个推进点）
  readonly readonly = new SessionFlag(new SessionField(this, 'readonly'));
  readonly binary = new SessionFlag(new SessionField(this, 'binary'));
  readonly deleted = new SessionFlag(new SessionField(this, 'deleted'));
  readonly review = new SessionField(this, 'review');
  readonly discarded = new SessionFlag(new SessionField(this, 'discarded'));

  get(path: string): DocumentSession | undefined { return this.sessions.get(path); }
  ensure(path: string): DocumentSession {
    let session = this.get(path);
    if (!session) {
      session = {
        sessionId: this.nextId++, path, pathEpoch: 0, revision: 0, fields: {},
        get draftId() { return this.path.startsWith('draft://') ? this.path : undefined; },
      };
      this.sessions.set(path, session);
    }
    return session;
  }
  values(): IterableIterator<DocumentSession> { return this.sessions.values(); }
  isCurrent(session: DocumentSession): boolean { return this.get(session.path) === session; }

  /** 打开标签时同步交接一次预读结果。挂载失败或没有消费时也不保留正文。 */
  withCliPreview(preview: CliMarkdownPreview | undefined, open: () => void): void {
    if (!preview) {
      open();
      return;
    }
    const session = this.ensure(preview.info.path);
    session.fields.cliPreview = preview;
    try {
      open();
    } finally {
      delete session.fields.cliPreview;
    }
  }

  takeCliPreview(session: DocumentSession): CliMarkdownPreview | undefined {
    const preview = session.fields.cliPreview;
    if (!preview) return;
    delete session.fields.cliPreview;
    if (this.isCurrent(session) && preview.info.path === session.path && preview.meta.path === session.path) return preview;
  }

  /** Read the state needed by save, routing and chrome without exposing field mutation. */
  snapshot(path: string): DocumentStateSnapshot {
    const session = this.get(path);
    const fields = session?.fields;
    const external = fields?.external;
    return {
      surface: session?.surface,
      readOnly: fields?.readonly === true,
      dirty: fields?.dirty === true,
      encoding: fields?.encoding,
      loadedDiskBaseline: copyBaseline(external?.loadedDiskBaseline),
      observedDiskStat: copyBaseline(external?.observedDiskStat),
      recovery: fields?.recovery ? { ...fields.recovery } : undefined,
      revision: session?.revision ?? 0,
      saveEpoch: fields?.saveEpoch ?? 0,
    };
  }
  isDirty(path: string): boolean { return this.get(path)?.fields.dirty === true; }
  setDirty(path: string, dirty: boolean): void { this.ensure(path).fields.dirty = dirty; }
  getEncoding(path: string): string | undefined { return this.get(path)?.fields.encoding; }
  setEncoding(path: string, encoding: string | undefined): void {
    const fields = this.ensure(path).fields;
    if (encoding === undefined) delete fields.encoding;
    else fields.encoding = encoding;
  }
  getSaveEpoch(path: string): number { return this.get(path)?.fields.saveEpoch ?? 0; }
  bumpSaveEpoch(path: string): number {
    const session = this.ensure(path);
    session.fields.saveEpoch = (session.fields.saveEpoch ?? 0) + 1;
    return session.fields.saveEpoch;
  }
  getRecovery(path: string): RecoveryState | undefined { return this.get(path)?.fields.recovery; }
  setRecovery(path: string, recovery: RecoveryState | undefined): void {
    const fields = this.ensure(path).fields;
    if (recovery === undefined) delete fields.recovery;
    else fields.recovery = recovery;
  }
  setLoadedDiskBaseline(path: string, baseline: DiskBaseline | null): void {
    this.externalState(path).loadedDiskBaseline = copyBaseline(baseline);
  }
  /** 已读基线本体（不是 snapshot 那样的副本）：EditView 保存成功后会就地推进自己的 expectedDisk，
   *  挂载时传入的 expectedDisk 与这里的已读基线是同一对象——保存回执因此同时成为「已读版本」（行为锁）。 */
  loadedDiskBaselineOf(path: string): DiskBaseline | null {
    return this.get(path)?.fields.external?.loadedDiskBaseline ?? null;
  }
  setObservedDiskStat(path: string, stat: DiskBaseline | null): void {
    this.externalState(path).observedDiskStat = copyBaseline(stat);
  }
  capture(path: string): DocumentTicket {
    const session = this.ensure(path);
    return Object.freeze({ session, path, pathEpoch: session.pathEpoch, revision: session.revision, saveEpoch: this.getSaveEpoch(path) });
  }
  /** 内容可随改名迁移，写入权限和异步结果只能归属原目标。 */
  bound(ticket: DocumentTicket): boolean {
    return this.get(ticket.path) === ticket.session && ticket.session.pathEpoch === ticket.pathEpoch;
  }
  canAcknowledge(ticket: DocumentTicket): boolean {
    return this.bound(ticket) && ticket.saveEpoch === this.getSaveEpoch(ticket.path);
  }
  acknowledgeSave(ticket: DocumentTicket, stat: DiskBaseline, clean: boolean, markClean = () => this.setDirty(ticket.path, false)): 'stale' | 'dirty' | 'clean' {
    if (!this.canAcknowledge(ticket)) return 'stale';
    this.bumpSaveEpoch(ticket.path);
    const baseline = this.loadedDiskBaselineOf(ticket.path);
    const { len, modifiedMs, version } = stat;
    const committed = { len, modifiedMs, ...(version && { version: { ...version } }) };
    if (baseline) {
      delete baseline.relocated;
      if (!version) delete baseline.version;
      Object.assign(baseline, committed);
    } else this.setLoadedDiskBaseline(ticket.path, committed);
    if (!clean || !this.unchanged(ticket)) return 'dirty';
    markClean();
    return 'clean';
  }
  reloaded(session: DocumentSession): void {
    if (!this.isCurrent(session)) return;
    delete session.fields.review;
    session.pathEpoch++;
    session.revision++;
  }
  unchanged(ticket: DocumentTicket): boolean { return this.isCurrent(ticket.session) && ticket.session.revision === ticket.revision; }
  changed(session: DocumentSession): void { if (this.isCurrent(session)) session.revision++; }
  /** Markdown 内容判别联合的兼容入口：旧调用仍从 buffer 读取，首次访问自动包装为 source。 */
  markdownContent(path: string, createSource: () => EditorBuffer): MarkdownContentState {
    const session = this.ensure(path);
    if (session.fields.content) return session.fields.content;
    const buffer = session.fields.buffer ?? createSource();
    const content: MarkdownContentState = { kind: 'source', buffer };
    this.setMarkdownContent(path, content);
    return content;
  }
  getMarkdownContent(path: string): MarkdownContentState | undefined {
    return this.get(path)?.fields.content;
  }
  setMarkdownContent(path: string, content: MarkdownContentState): void {
    const session = this.ensure(path);
    const previous = session.fields.content;
    session.fields.content = content;
    delete session.fields.buffer;
    if (previous?.kind === 'rich' && (content.kind !== 'rich' || previous.kernel !== content.kernel)) previous.kernel.destroy();
  }
  /**
   * 把内容判别联合从会话里交出去（调用方接管它的生命周期），会话随即不再持有任何内容。
   * 与 setMarkdownContent / clearMarkdownContent 不同，富文本内核不会被销毁：源码面接手文档期间，
   * 未改动的内核可以寄存在会话之外（见 markdown-kernel-cache.ts），切回渲染面时原样复用。
   */
  detachMarkdownContent(path: string): MarkdownContentState | undefined {
    const fields = this.get(path)?.fields;
    const content = fields?.content;
    if (!fields || !content) return undefined;
    delete fields.content;
    return content;
  }
  clearMarkdownContent(path: string): void {
    const fields = this.get(path)?.fields;
    const previous = fields?.content;
    if (!fields || !previous) return;
    delete fields.content;
    if (previous.kind === 'rich') previous.kernel.destroy();
  }
  externalState(path: string): ExternalChangeState {
    const session = this.ensure(path);
    session.fields.external ??= {
      loadedDiskBaseline: null,
      observedDiskStat: null,
      status: 'idle',
      inFlight: false,
    }; return session.fields.external;
  }
  rename(from: string, to: string): void {
    if (from === to) return;
    const session = this.get(from);
    if (!session) return;
    this.dispose(to);
    this.sessions.delete(from);
    const baseline = session.fields.external?.loadedDiskBaseline;
    if (baseline?.version) baseline.relocated = true;
    session.path = to;
    if (session.fields.csv) session.fields.csv.path = to;
    session.pathEpoch++;
    this.sessions.set(to, session);
  }
  dispose(path: string): void {
    const session = this.get(path);
    if (!session) return;
    this.sessions.delete(path); // 先失效，资源销毁触发的回调也不能复活它。
    if (session.fields.content?.kind === 'rich') session.fields.content.kernel.destroy();
    for (const key of Object.keys(session.fields) as Array<keyof DocumentFields>) delete session.fields[key];
  }
  retain(paths: ReadonlySet<string>): void {
    for (const path of this.sessions.keys()) if (!paths.has(path)) this.dispose(path);
  }
}
