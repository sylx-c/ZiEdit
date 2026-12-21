import type { DiskBaseline } from '../common/editor-buffer';
import type { DocumentSessionStore, DocumentTicket } from './document-session';
import type { CsvMaterialized } from '../common/ipc';

export type TablePurpose = 'snapshot' | 'copy' | 'compare' | 'save';

interface Format {
  encoding: string;
  newline?: string | null;
  mixed?: boolean;
}

type Reference =
  | { source: 'disk'; path: string }
  | { source: 'history'; owner: string; versionId: string; digest: string };

interface CaptureOptions {
  purpose: 'save' | 'copy' | 'compare' | 'snapshot' | 'search' | 'restore';
  reference?: Reference;
  live?: { text: string; composing?: boolean };
  /** 表格适配器在调用前冻结已确认补丁，禁止回落到旧源码。 */
  table?: { committed: string; pending: boolean };
  readOnly?: boolean;
  format?: Partial<Format>;
}

export type DocumentRevision = Readonly<{
  sessionId: number;
  path: string;
  pathEpoch: number;
  revision: number;
  saveEpoch: number;
  baseline: Readonly<DiskBaseline> | null;
  format: Readonly<Format>;
  dirty: boolean;
  readOnly: boolean;
} & (
  | { source: 'source' | 'draft' | 'rich' | 'table' | 'recovery'; payload: string }
  | { source: 'history' | 'disk'; payload: Readonly<Reference> }
)>;

/** 只读取现有会话。关闭之后到达的异步请求绝不能重新创建同名文档。 */
export function captureDocument(store: DocumentSessionStore, path: string, options: CaptureOptions): DocumentRevision | null {
  const session = store.get(path);
  if (!session) return null;
  const baseline = store.loadedDiskBaselineOf(path);
  const buffer = store.buffers.get(path);
  const format = Object.freeze({
    encoding: options.format?.encoding ?? store.getEncoding(path) ?? baseline?.version?.encoding ?? 'UTF-8',
    newline: options.format?.newline ?? buffer?.markdownNewline,
    mixed: options.format?.mixed ?? buffer?.markdownMixed,
  });
  const meta = {
    sessionId: session.sessionId, path, pathEpoch: session.pathEpoch,
    revision: session.revision, saveEpoch: store.getSaveEpoch(path), format,
    baseline: baseline && Object.freeze({
      len: baseline.len, modifiedMs: baseline.modifiedMs,
      ...(baseline.relocated && { relocated: true }),
      ...(baseline.version && { version: Object.freeze({ ...baseline.version }) }),
    }),
    dirty: store.isDirty(path), readOnly: !!options.readOnly || store.readonly.has(path),
  };
  // 只拦「写入结果待核对」；磁盘只读登记只在打开时取一次，不据此拦显式保存，写权限由后端落盘裁决。
  if (options.purpose === 'save' && store.review.has(path)) return null;
  const ref = options.reference;
  if (ref) {
    if (ref.source === 'history' ? ref.owner !== path : ref.path !== path || session.draftId) return null;
    return Object.freeze({ ...meta, source: ref.source, payload: Object.freeze({ ...ref }) });
  }
  if (options.table) {
    if (options.table.pending && options.purpose !== 'snapshot') return null;
    return Object.freeze({ ...meta, source: 'table', payload: options.table.committed });
  }
  const content = store.getMarkdownContent(path);
  if (content?.kind === 'rich') {
    if (content.kernel.view?.composing) return null;
    return Object.freeze({ ...meta, source: 'rich', payload: content.kernel.getMarkdown() });
  }
  if (options.live?.composing) return null;
  const text = options.live?.text ?? buffer?.state.sliceDoc() ?? store.drafts.get(path);
  if (text !== undefined) return Object.freeze({ ...meta, source: session.draftId ? 'draft' : 'source', payload: text });
  const pending = store.getRecovery(path);
  if (pending) return Object.freeze({ ...meta, source: 'recovery', payload: pending.content });
  return null;
}

/** 切签只会使前台预览过期，不会丢弃已经发出的后台保存结果。 */
export function revisionCurrent(store: DocumentSessionStore, input: DocumentRevision, activePath?: string | null): boolean {
  const session = store.get(input.path);
  return (activePath === undefined || activePath === input.path) && session?.sessionId === input.sessionId
    && session.pathEpoch === input.pathEpoch && session.revision === input.revision
    && store.getSaveEpoch(input.path) === input.saveEpoch;
}

/** 队列只在轮到写盘时采用前一项成功回执的代次，内容和路径始终沿用发起值。 */
export function beginQueuedSave(store: DocumentSessionStore, ticket: DocumentTicket): DocumentTicket | null {
  if (!store.bound(ticket) || store.review.has(ticket.path)) return null;
  return { ...ticket, saveEpoch: store.getSaveEpoch(ticket.path) };
}

/** 表格按原始记录号在后端拼装。等待期间若有新补丁或写盘，旧结果不能覆盖新快照。 */
export async function captureTableRevision(store: DocumentSessionStore, path: string, purpose: TablePurpose): Promise<CsvMaterialized | null> {
  const table = store.csv.get(path);
  if (!table) return null;
  if (purpose !== 'snapshot' && table.pendingInput) throw new Error('CSV_PENDING_INPUT');
  const ticket = store.capture(path);
  const patchRevision = table.patchRevision;
  const value = await table.materialize();
  if (!store.canAcknowledge(ticket) || !store.unchanged(ticket) || store.csv.get(path) !== table
    || table.patchRevision !== patchRevision || value.patchRevision !== patchRevision) throw new Error('EXTERNAL_CHANGED');
  const input = captureDocument(store, path, {
    purpose, format: { encoding: value.encoding }, table: { committed: value.content, pending: table.pendingInput },
  });
  if (input?.source !== 'table') throw new Error('CSV_PENDING_INPUT');
  return Object.freeze({ ...value, content: input.payload });
}
