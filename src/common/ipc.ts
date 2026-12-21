// 前后端共享类型与 Tauri IPC 封装（命名与术语表对齐）
import { withWebviewBusy } from './webview-idle';
import { invoke } from '@tauri-apps/api/core';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import type { MdDefaultMode } from './mode';

export type ViewRoute = 'text' | 'image' | 'pdf' | 'rich' | 'slides' | 'prose'; // (增 rich=docx 富预览 增 slides=演示文稿卡片、prose=旧版文档阅读版式)

export interface DirEntry {
  name: string;
  isDir: boolean;
  len: number;
  route: ViewRoute;
  language: string | null;
  /** 已知二进制扩展名（read_dir 的 detect_fast 免嗅探标记）；文件树默认隐藏，设置 fileTreeShowAll 全量展示 */
  binary: boolean;
}

export interface OpenedInfo {
  path: string;
  len: number;
  route: ViewRoute;
  language: string | null;
  modifiedMs: number;
  readonly: boolean;
  binary: boolean;
}

export type MarkdownTabMode = 'edit' | 'md' | 'wysiwyg';

export interface TabState {
  path: string;
  route: ViewRoute;
  language: string | null;
  scroll: number;
  mdMode?: MarkdownTabMode;
  /** 源码编辑面的软换行（按标签记忆，随会话持久化；缺省关） */
  wrap?: boolean;
}

export interface SessionState {
  tabs: TabState[];
  activeIndex: number;
}

export type EncodingSource = 'bom' | 'declaration' | 'heuristic' | 'fallback';

export interface EncodingInfo {
  name: string;
  source: EncodingSource;
  verified: boolean;
}

export interface TextOpenResult {
  path: string;
  len: number;
  encoding: EncodingInfo;
  /** 换行类型（主类型）：crlf / lf / cr / none */
  newline: string;
  /** 是否混合行尾（次类占比 ≥2%；保存按主类型统一并提示） */
  mixed: boolean;
  totalLines: number;
  indexReady: boolean;
}

export interface TextLine {
  no: number;
  text: string;
}

export interface FindHit {
  line: number;
  col: number;
}

export interface FindOptions {
  caseSensitive: boolean;
  wholeWord: boolean;
  regex: boolean;
}

export const listDir = (path: string) => invoke<DirEntry[]>('read_dir', { path });
export const openFile = (path: string) => invoke<OpenedInfo>('open_file', { path });
/** 未知扩展名条目的按批内容嗅探（文件树展开用）：返回与 paths 等长的二进制标记数组。 */
export const contentBinary = (paths: string[]) => invoke<boolean[]>('content_binary', { paths });

/** 轻量文件状态（外部修改检测轮询） */
export interface FileStatResult {
  len: number;
  modifiedMs: number;
  isDir: boolean;
}
export const fileStat = (path: string) => invoke<FileStatResult>('file_stat', { path });
/** 树轻量管理（冲突返回错误串 EXISTS/NOT_FOUND） */
export const fileCreate = (path: string) => invoke<void>('file_create', { path });
export const dirCreate = (path: string) => invoke<void>('dir_create', { path });
export const fileRename = (from: string, to: string) => invoke<void>('file_rename', { from, to });
/** 改名成功后原位更新最近与收藏。配置写失败不表示磁盘改名失败。 */
export const pathsRenameRecords = (from: string, to: string) => invoke<void>('paths_rename_records', { from, to });
export const loadSession = () => invoke<SessionState>('session_load');
export const saveSession = (session: SessionState) => invoke<void>('session_save', { session });
/** text_open 结果按路径备忘（性能 Pass 1：打开链上 app 与 edit 视图对同一文件重复 text_open 去重，
 *  并发调用共享同一 Promise）。
 *  备忘只对「打开事务内」的重复探测有意义，磁盘/索引状态演进必须失效——
 *  text_refresh（外部修改重载、尾随台每轮轮询）、text_close（标签关闭/重开）、
 *  text-index 事件（后台索引完成，totalLines/indexReady 才是终值）三类在封装层直接失效，
 *  保存落盘/编码切换由调用方经 textOpenMemoInvalidate 清除；
 *  显式指定 encodingName 的探测不进备忘（结果不同）。 */
const textOpenMemo = new Map<string, Promise<TextOpenResult>>();
export function textOpenMemoInvalidate(path: string): void {
  textOpenMemo.delete(path);
}
export const textOpen = (path: string, encodingName?: string): Promise<TextOpenResult> => {
  if (encodingName !== undefined) return invoke<TextOpenResult>('text_open', { path, encodingName });
  let p = textOpenMemo.get(path);
  if (!p) {
    p = invoke<TextOpenResult>('text_open', { path, encodingName: null });
    textOpenMemo.set(path, p);
    const pending = p;
    p.catch(() => { if (textOpenMemo.get(path) === pending) textOpenMemo.delete(path); }); // 旧请求失败不得清除同路径新会话的备忘
  }
  return p;
};
export const textClose = (path: string) => {
  textOpenMemo.delete(path); // 句柄关闭：备忘的元数据随缓存一并作废（重开重新探测）
  return invoke<void>('text_close', { path });
};
export const textLines = (path: string, from: number, to: number, encodingName?: string) =>
  invoke<TextLine[]>('text_lines', { path, from, to, encodingName: encodingName ?? null });
export interface TextLineSegment {
  no: number;
  offset: number;
  nextOffset: number | null;
  totalBytes: number;
  text: string;
}
export const textLineSegment = (
  path: string,
  line: number,
  offset: number,
  maxBytes = 256 * 1024,
  encodingName?: string,
) => invoke<TextLineSegment>('text_line_segment', {
  path, line, offset, maxBytes, encodingName: encodingName ?? null,
});
export interface FindResult {
  hit: FindHit | null;
  /** 全文命中总数（未请求计数为 null） */
  total: number | null;
  /** 命中之前的匹配数（"第 N 处" = before + 1；未计数为 null） */
  before: number | null;
}

export const textFind = (
  path: string,
  needle: string,
  opts: FindOptions,
  fromLine: number,
  wantCount = false,
  backward = false,
  fromCol?: number
) =>
  invoke<FindResult>('text_find', { path, needle, opts, fromLine, wantCount, backward, ...(fromCol !== undefined && { fromCol }) });

export interface TextRefreshResult {
  len: number;
  changed: boolean;
}

export const textRefresh = (path: string) => {
  textOpenMemo.delete(path); // 换缓存/重建索引前的快照不再可信：尾随台轮询（refresh→open）必须读到新值
  return invoke<TextRefreshResult>('text_refresh', { path });
};

export interface TextIndexEvent {
  path: string;
  totalLines?: number;
  error?: string;
}

/**
 * 索引完成的全局备忘失效：textOpenMemo 记的是「打开瞬间」的 totalLines/indexReady。
 * text-index 事件原先只有 TextView 挂载时才有人监听——索引若在没有源码视图的时段（例如只开着
 * 表格视图）完成，事件无人接收，备忘里「索引构建中」的结果便永久过期；此后打开源码视图会据它
 * 一直停在索引态，从不请求文本行（超过 256MB 的 CSV「← 源码视图」空白即此）。
 * 这里在封装层常驻一份监听，使备忘的失效与事件收发方是谁无关；失败只影响去重，不影响打开链。
 */
try {
  void Promise.resolve(listen<TextIndexEvent>('text-index', ev => {
    textOpenMemo.delete(ev.payload.path);
  })).catch(() => undefined);
} catch {
  /* 非 Tauri 运行时（单测 / 浏览器预览）：没有索引事件可听 */
}

export const onTextIndex = (handler: (e: TextIndexEvent) => void): Promise<UnlistenFn> =>
  listen<TextIndexEvent>('text-index', ev => {
    // 后台索引完成：totalLines/indexReady 终值就位——作废该路径的 text_open 备忘，
    // 后续读取（尾随台下一轮轮询、重挂探测）拿到真实行数而非打开瞬间的旧值
    textOpenMemo.delete(ev.payload.path);
    handler(ev.payload);
  });

export interface FileVersion {
  resolvedParent: string;
  parentId: string;
  name: string;
  fileId?: string | null;
  absent: boolean;
  len: number;
  modifiedMs: number;
  contentDigest: string;
  encoding: string;
  bom: string;
  lineEndings: string;
}
/** 保留 await textReadAll() 的字符串接口。基线仅属于本次读取，不能用按路径缓存的下一次读取代替。 */
export function textReadAll(path: string, encodingName?: string): Promise<string> & { version?: FileVersion } {
  const read: Promise<string> & { version?: FileVersion } =
    invoke<string | { content: string; version: FileVersion }>('text_read_all', {
      path, encodingName: encodingName ?? null, withVersion: true,
    }).then(result => {
      if (typeof result === 'string') return result;
      read.version = result.version;
      return result.content;
    });
  return read;
}
export const textTargetVersion = (path: string, encodingName: string, sourcePath?: string) =>
  invoke<FileVersion>('text_target_version', { path, encodingName, sourcePath: sourcePath ?? null });

async function relocatedVersion(path: string, version: FileVersion): Promise<FileVersion> {
  const current = await textTargetVersion(path, version.encoding);
  if (!version.fileId || current.fileId !== version.fileId || current.contentDigest !== version.contentDigest
    || current.len !== version.len || current.modifiedMs !== version.modifiedMs) throw new Error('EXTERNAL_CHANGED');
  return current;
}
/** 保存默认值（app 启动/设置变更时经 setSaveDefaults 注入，编辑缓冲与 WYSIWYG 两条保存路径共用） */
const saveDefaults = { backupKeep: 3 };
export function setSaveDefaults(d: Partial<typeof saveDefaults>): void {
  Object.assign(saveDefaults, d);
}
/** 保存落盘基线：成功即返回——前端同步立大小/修改时间基线，消除轮询 TOCTOU 窗口 */
export interface SaveStat {
  /** 表格写回后用于后续补丁的完整基线，普通文本保存不返回。 */
  baseText?: string;
  len: number;
  modifiedMs: number;
  warnings?: string[];
  version?: FileVersion;
}
export const textSave = (
  path: string,
  content: string,
  encodingName: string,
  backupKeep = saveDefaults.backupKeep,
  expected?: import('./editor-buffer').DiskBaseline | null,
  sourcePath?: string,
  sourceBom?: string,
) =>
  withWebviewBusy(async () => {
    let version = expected?.version;
    if (version && expected?.relocated) {
      // 本地改名不改变文件身份或原字节。只接受这两者都与打开版本相符的新路径。
      version = await relocatedVersion(path, version);
    }
    return invoke<SaveStat>('text_save', {
      path, content, encodingName, backupKeep,
      expectedLen: expected?.len ?? null,
      expectedModifiedMs: expected?.modifiedMs ?? null,
      ...(version && { expectedVersion: version }),
      ...(sourcePath && { sourcePath }),
      ...(sourceBom !== undefined && { sourceBom }),
    });
  });
export const backupDir = () => invoke<string>('backup_dir');
/** 用系统默认程序打开任意用户路径（Rust 侧直调 opener，不走前端 open-path 权限面） */
export const openWithDefault = (path: string) => invoke<null>('open_with_default', { path });
export const imageProbe = (path: string): Promise<{ width: number; height: number; format: string } | null> =>
  invoke<{ width: number; height: number; format: string } | null>('image_probe', { path }).catch(() => null);
export const inspectAssets = (baseDir: string, paths: string[]) =>
  invoke<{
    items: Array<{ path: string; state: string; bytes: number; resolvedIdentity?: string | null; insideBase: boolean }>;
    uniqueCount: number;
    totalBytes: number;
  }>('inspect_assets', { baseDir, paths });
/** 在系统文件管理器中定位(Rust 侧直调） */
export const revealInDir = (path: string) => invoke<null>('reveal_in_dir', { path });
export const formatJson = (text: string) => invoke<string>('format_json', { text });
export const formatXml = (text: string) => invoke<string>('format_xml', { text });
export const jsonMinify = (text: string) => invoke<string>('json_minify', { text });
export const jsonExtractPath = (text: string, segments: Array<string | number>) =>
  invoke<{ found: boolean; rawValue: string | null; isNull: boolean; duplicateKeyLocations: Array<{ line: number; col: number; offset: number }> }>('json_extract_path', { text, segments });
export const xmlValidate = (text: string) => invoke<void>('xml_validate', { text });
export const textExtractPatterns = (text: string, kind: 'url' | 'email' | 'ip' | 'regex', customRegex?: string) =>
  invoke<Array<{ value: string; offset: number; line: number; col: number }>>('text_extract_patterns', { text, kind, customRegex });
export const checksum = (path: string, algo: 'crc32' | 'md5' | 'sha1' | 'sha256') =>
  invoke<string>('checksum', { path, algo });

export const deleteToTrash = (path: string) => invoke<void>('delete_to_trash', { path });

export interface FifHit {
  line: number;
  col: number;
  text: string;
}
export interface FifFile {
  path: string;
  hits: FifHit[];
}
export interface FifResult {
  files: FifFile[];
  scanned: number;
  skipped: { path: string; reason: string }[];
  skippedCount: number;
  limits: string[];
  cancelled: boolean;
}
export const findInFiles = (
  root: string,
  needle: string,
  opts: FindOptions,
  jobId: string,
  glob = '*',
  /** 是否遵守各级 .gitignore（缺省遵守） */
  respectGitignore = true
) =>
  invoke<FifResult>('find_in_files', {
    root, needle, opts, jobId, glob, maxFiles: null, respectGitignore,
  });
export const findCancel = (jobId: string) => invoke<void>('find_cancel', { jobId });

// ---- 最近列表与收藏（四页签侧栏；is_dir 由后端读取时现算）----
export interface RecentEntry {
  path: string;
  isDir: boolean;
}
export interface FavGroupView {
  name: string;
  items: RecentEntry[];
}
export interface FavoritesView {
  items: RecentEntry[];
  groups: FavGroupView[];
}
export const recentList = () => invoke<RecentEntry[]>('recent_list');
export const recentAdd = (path: string) => invoke<void>('recent_add', { path });
export const recentRemove = (paths: string[]) => invoke<void>('recent_remove', { paths });
export const recentClear = () => invoke<void>('recent_clear');
export const favoritesList = () => invoke<FavoritesView>('favorites_list');
export const favoritesToggle = (path: string) =>
  invoke<FavoritesView>('favorites_toggle', { path });
export const favoritesGroupAdd = (name: string) =>
  invoke<FavoritesView>('favorites_group_add', { name });
export const favoritesGroupRemove = (name: string) =>
  invoke<FavoritesView>('favorites_group_remove', { name });
export const favoritesMove = (path: string, group: string | null) =>
  invoke<FavoritesView>('favorites_move', { path, group });

// ---- CSV 记录级解析（引号内嵌换行不拆记录）----
export interface CsvRecord {
  no: number;
  cells: string[];
  /** 公式列下标（0 基）。仅工作簿且 formulas=true、该记录含公式时出现。 */
  f?: number[];
}
export interface CsvRecordsResult {
  records: CsvRecord[];
  total: number;
  delimiter: string;
  version?: FileVersion;
  baseText?: string;
}
export const csvRecords = (
  path: string, from: number, to: number, delim: string, encodingName?: string, baseText?: string, expectedVersion?: FileVersion,
) => invoke<CsvRecordsResult>('csv_records', {
  path, from, to, delim, encodingName: encodingName ?? null,
  ...(baseText !== undefined && { baseText }), ...(expectedVersion && { expectedVersion }),
});

// ---- CSV 全记录查找与记录级补丁保存 ----
export interface ClipboardImageWriteResult { width: number; height: number; format: string; flattened: boolean }
export const clipboardWriteImage = (path: string) => invoke<ClipboardImageWriteResult>('clipboard_write_image', { path });

export interface CsvRecordPatch { recordNo: number; cells: string[] }
export interface CsvFindOptions {
  baseText?: string;
  expectedVersion?: FileVersion;
  caseSensitive: boolean; wholeWord: boolean; regex: boolean;
  /** 空串表示按完整首记录嗅探；否则恰好一个字符。 */
  delim: string; encodingName?: string; maxMatches?: number;
}
export interface CsvMatch { recordNo: number; col: number }
export interface CsvFindResult { matches: CsvMatch[]; truncated: boolean; scanned: number }
export const csvFind = (path: string, needle: string, opts: CsvFindOptions, overlay: CsvRecordPatch[] = []) =>
  invoke<CsvFindResult>('csv_find', { path, needle, opts, overlay });
export interface CsvSavePatchOptions {
  relocated?: boolean;
  encodingName: string; expectedLen: number; expectedModifiedMs: number; delim?: string; backupKeep?: number;
  baseText?: string;
  expectedVersion?: FileVersion;
  patchRevision?: number;
}
export interface CsvMaterialized {
  content: string;
  patchRevision: number;
  encoding: string;
  delimiter: string;
}
export const csvMaterialize = (path: string, patches: CsvRecordPatch[], { relocated, ...opts }: CsvSavePatchOptions) =>
  invoke<CsvMaterialized>('csv_materialize', { path, patches, opts });
/** 成功返回落盘后的新基线；调用方据此刷新 loaded baseline 并失效 text/CSV 索引。 */
export const csvSavePatch = (path: string, patches: CsvRecordPatch[], { relocated, ...opts }: CsvSavePatchOptions) =>
  withWebviewBusy(async () => {
    if (relocated && opts.expectedVersion) opts.expectedVersion = await relocatedVersion(path, opts.expectedVersion);
    return invoke<SaveStat>('csv_save_patch', { path, patches, opts });
  });

// ---- 冻结内存版 vs 磁盘版对比 ----
export interface SnapshotDetailLine { no: number; text: string }
/** `compare_snapshot_lines` 的返回。`truncated`：请求的行窗口超过单次上限、只返回了前一段时为 true。 */
export interface SnapshotLinesResult { lines: { no: number; text: string }[]; total: number; truncated: boolean }
export interface SnapshotMeta {
  /** 内存侧为空串：没有可导航的路径。 */
  path: string; label: string; encoding: string; bom: string; eol: string; lines: number; len: number;
}
export interface SnapshotOpenResult {
  sessionId: string; binary: boolean; blocks: CmpBlock[];
  metaA: SnapshotMeta; metaB: SnapshotMeta; degraded: boolean; pdfUnsupported: boolean;
}
/** 打开时一次性冻结两侧文本；此后 detail/lines 恒读同一冻结内容，翻页不漂移。 */
export const compareSnapshotOpen = (memoryText: string, diskPath: string, opts?: { aLabel?: string; bLabel?: string; encodingName?: string }) =>
  invoke<SnapshotOpenResult>('compare_snapshot_open', { memoryText, diskPath, opts });
export const compareSnapshotDetail = (sessionId: string, aFrom: number, aTo: number, bFrom: number, bTo: number) =>
  invoke<SnapshotDetailLine[][]>('compare_snapshot_detail', { sessionId, aFrom, aTo, bFrom, bTo });
export const compareSnapshotLines = (sessionId: string, side: 'a' | 'b', from: number, to: number) =>
  invoke<SnapshotLinesResult>('compare_snapshot_lines', { sessionId, side, from, to });
export const compareSnapshotClose = (sessionId: string) =>
  invoke<void>('compare_snapshot_close', { sessionId });

export interface DocxOpenResult { paraCount: number; totalChars: number; truncated: boolean; revisions?: boolean }
export interface LegacyHeading { line: number; level: number; text: string }
export interface LegacyOutline { headings: LegacyHeading[]; source: 'style' | 'heuristic' | 'none'; truncated: boolean }
export interface DocxLinesResult { lines: TextLine[]; total: number }
export interface XlsxOpenResult { sheets: { name: string; rows: number }[]; truncated: boolean; /** 1904 日期系统标志（旧后端可能缺省） */ is1904?: boolean }
export interface XlsxRecordsResult { records: CsvRecord[]; total: number }
export const docxOpen = (path: string) => invoke<DocxOpenResult>('docx_open', { path });
export const legacyOutline = (path: string) => invoke<LegacyOutline>('legacy_outline', { path });
export const pdfOpen = (path: string) => invoke<DocxOpenResult>('pdf_open', { path });
export const pdfLines = (path: string, from: number, to: number) => invoke<DocxLinesResult>('pdf_lines', { path, from, to });
export const docxLines = (path: string, from: number, to: number) => invoke<DocxLinesResult>('docx_lines', { path, from, to });
export const xlsxOpen = (path: string) => invoke<XlsxOpenResult>('xlsx_open', { path });
/** sheet is zero-based; record windows are one-based, inclusive.
 *  formulas：true = 有公式的格显示 "=公式"（Excel 编辑栏口径）。 */
export const xlsxRecords = (path: string, sheet: number, from: number, to: number, formulas?: boolean) =>
  invoke<XlsxRecordsResult>('xlsx_records', { path, sheet, from, to, formulas: formulas ?? null });
export interface XlsxFindHit { row: number; col: number }
export interface XlsxFindResult { matches: XlsxFindHit[]; truncated: boolean; scanned: number }
export const xlsxFind = (path: string, sheet: number, needle: string, opts: CsvFindOptions) =>
  invoke<XlsxFindResult>('xlsx_find', { path, sheet, needle, opts });
export const ooxmlClose = (path: string) => invoke<void>('ooxml_close', { path });
/** 关闭分隔符表格标签（或暂存淘汰）时释放后端记录偏移表；未登记的路径后端按幂等处理。 */
export const csvClose = (path: string) => invoke<void>('csv_close', { path });
export interface PptxBullet { level: number; text: string; }
export interface PptxImage { entry: string; mime: string; w: number; h: number; bytes: number; }
export interface PptxSlide {
  no: number; title: string; subtitle: string; hidden: boolean;
  bullets: PptxBullet[]; table: string[][] | null; images: PptxImage[]; notes: string; limits: string[];
}
export interface PptxDeck {
  slideW: number; slideH: number; slides: PptxSlide[]; orderedBy: 'presentation' | 'index'; limits: string[];
}
export const pptxSlides = (path: string) => invoke<PptxDeck>('pptx_slides', { path });
export const pptxMedia = (path: string, entry: string) => invoke<string>('pptx_media', { path, entry });

// ---- 深度对比（ADR 010）----
export interface CmpBlock {
  kind: 'equal' | 'replace' | 'delete' | 'insert';
  aStart: number;
  aEnd: number;
  bStart: number;
  bEnd: number;
  /** 非相等块的每行前进宽度（1/100 em）。预算用尽或缺省时没有。 */
  aw?: number[];
  bw?: number[];
}
export interface CmpFileMeta {
  path: string;
  /** 侧别说明（冻结快照会话：「当前编辑」/「磁盘快照」）；磁盘路径对比不带。 */
  label?: string;
  encoding: string;
  bom: string;
  /** 行尾类型：LF/CRLF/CR/MIX/- */
  eol?: string;
  lines: number;
  len: number;
}
export interface CmpOpenResult {
  binary: boolean;
  inputState: { aMtimeMs: number; aSize: number; bMtimeMs: number; bSize: number };
  blocks: CmpBlock[];
  metaA: CmpFileMeta;
  metaB: CmpFileMeta;
  encMarksA: Array<[number, number]>;
  encMarksB: Array<[number, number]>;
  degraded: boolean;
  /** Office 投影侧标记：'docx' | 'xlsx' | null（null=原始文本路径）。
   *  投影侧 encoding/bom/eol 无意义，头部改示投影说明。 */
  officeA: 'docx' | 'xlsx' | null;
  officeB: 'docx' | 'xlsx' | null;
  /** 任一 docx 侧含修订标记（对比口径=接受修订后终态，头部如实告知） */
  revisions: boolean;
  /** PDF 侧：对比暂不支持，前端出示诚实提示（不出噪声 diff） */
  pdfUnsupported?: boolean;
}
export type CmpSpanCat = 'homoglyph' | 'normalize' | 'invisible' | 'whitespace' | 'content';
export interface CmpSpan {
  textA: string;
  textB: string;
  cat: CmpSpanCat;
  /** 等值分段（全行分段渲染：等值段纯文本） */
  eq?: boolean;
}
export interface CmpDetailLine {
  no: number;
  text: string;
  lineCat: 'encoding' | 'eol' | null;
  spans: CmpSpan[];
}
export interface NormalizeOpts {
  stripBom: boolean;
  nfc: boolean;
  newline: string | null;
  fullToHalf: boolean;
}

/** formula：xlsx 对投影公式原文而非显示值（对比口径切换，行结构不变）；
 *  extended：docx 对投影附加页眉脚/脚注/批注段与标题前缀（默认关） */
export const compareOpen = (a: string, b: string, formula?: boolean, extended?: boolean) =>
  invoke<CmpOpenResult>('compare_open', { a, b, formula: formula ?? null, extended: extended ?? null });
export interface CmpSearchOpts { caseSensitive: boolean; wholeWord: boolean; regex: boolean }
export interface CmpSearchMatch { side: 'a' | 'b'; line: number }
export interface CmpSearchResult { matches: CmpSearchMatch[]; truncated: boolean }
export const compareSearch = (
  a: string, b: string, needle: string, opts: CmpSearchOpts, formula?: boolean, extended?: boolean,
) => invoke<CmpSearchResult>('compare_search', { a, b, needle, opts, formula: formula ?? null, extended: extended ?? null });
export const compareDetail = (
  a: string, b: string, aFrom: number, aTo: number, bFrom: number, bTo: number, formula?: boolean, extended?: boolean
) => invoke<CmpDetailLine[][]>('compare_detail', { a, b, aFrom, aTo, bFrom, bTo, formula: formula ?? null, extended: extended ?? null });
/** 对比视图相等块取行：按 compare_open 同一分流取 Office 投影行窗口 */
export interface OfficeLine { no: number; text: string }
export interface OfficeLinesResult { lines: OfficeLine[]; total: number }
export const officeLines = (path: string, from: number, to: number, formula?: boolean, extended?: boolean) =>
  invoke<OfficeLinesResult>('office_lines', { path, from, to, formula: formula ?? null, extended: extended ?? null });
export const normalizeSave = (src: string, dst: string, opts: NormalizeOpts, encodingName?: string) =>
  invoke<number>('normalize_save', { src, dst, opts, encodingName: encodingName ?? null });

// ---- 结构化差异与修订报告----
export interface XlsxDiffEntry {
  sheet: string;
  kind: 'cell' | 'rowAdd' | 'rowDel' | 'sheetAdd' | 'sheetDel';
  row: number;
  rows: number;
  col: number;
  before: string;
  after: string;
}
export interface XlsxDiffResult {
  diffs: XlsxDiffEntry[];
  groups: Array<[string, number]>;
}
export const xlsxDiff = (a: string, b: string, keyColumn?: number) =>
  invoke<XlsxDiffResult>('xlsx_diff', { a, b, opts: { keyColumn: keyColumn ?? null } });
export interface DocxRevisionRecord { kind: string; author: string; date: string; text: string }
export interface DocxRevisionReport { records: DocxRevisionRecord[]; total: number; truncated: boolean }
export const docxRevisionReport = (path: string) =>
  invoke<DocxRevisionReport>('docx_revision_report', { path });

/** 规范化预览：按当前选项计算修复 diff 概要（计数+≤20 行样本），不落盘 */
export interface NormalizePreviewLine { line: number; before: string; after: string }
export interface NormalizePreviewResult { same: boolean; changed: number; added: number; removed: number; sample: NormalizePreviewLine[] }
export const normalizePreview = (src: string, opts: NormalizeOpts, encodingName?: string) =>
  invoke<NormalizePreviewResult>('normalize_preview', { src, opts, encodingName: encodingName ?? null });

/** 编码转换另存：原编码自动探测 → 目标编码写新文件 */
export const encodeConvertSave = (src: string, dst: string, toEnc: string) =>
  invoke<number>('encode_convert_save', { src, dst, toEnc });
/** 常用编码表（encoding_rs 标签）：状态栏编码切换与「转换编码另存」共用同一张表，两处清单一致。
 *  UTF-8 恒不带 BOM——BOM 属元信息另由规范化另存处理。 */
export const ENC_TARGETS = ['UTF-8', 'GBK', 'GB18030', 'Big5', 'Shift_JIS', 'windows-1252', 'UTF-16LE', 'UTF-16BE', 'UTF-32LE', 'UTF-32BE'] as const;

/** 首个小型 Markdown 可在取走启动参数时一并交给渲染面，仅用于这次打开。 */
export interface CliMarkdownPreview {
  version?: FileVersion;
  info: OpenedInfo;
  meta: TextOpenResult;
  text: string;
}
export const cliTakePending = (preview = false) => invoke<string[] | CliMarkdownPreview>('cli_take_pending', { preview });

export const onCliOpen = (handler: (files: string[]) => void): Promise<UnlistenFn> =>
  listen<string[]>('cli-open', ev => handler(ev.payload));
/** 冷启动时命令行显式传入、但磁盘上不存在（或属受拒的设备路径）的参数：按用户输入的原样返回，一次性取空。
 *  后端只把真实存在的路径放进打开列表——缺失的不能静默吞掉，由前端明确提示。 */
export const cliTakeMissing = () => invoke<string[]>('cli_take_missing');
/** 单实例转发：第二个实例传入的参数里磁盘上不存在的部分（原样），只在这类参数存在时才发事件。 */
export const onCliMissing = (handler: (args: string[]) => void): Promise<UnlistenFn> =>
  listen<string[]>('cli-open-missing', ev => handler(ev.payload));

// ---- 崩溃恢复（ADR 012 v2）----
/** 表格快照包含已确认的完整文本。旧快照没有这些字段，继续按普通文本恢复。 */
export interface RecoveryMeta {
  kind: 'table';
  encoding: string;
  delimiter: string;
  lineEndings: 'lf' | 'crlf' | 'cr' | 'mixed' | 'none';
  baseVersion?: FileVersion;
}
export interface RecoveryItem extends Partial<RecoveryMeta> {
  key: string;
  ts: number;
  bytes: number;
  draft: boolean;
  error?: string;
}
export interface RecoveryList {
  crashed: boolean;
  items: RecoveryItem[];
}
export interface RecoveryRecord extends Partial<RecoveryMeta> {
  key: string;
  content: string;
  mtime: number;
  len: number;
  draft: boolean;
  ts: number;
}
/** 快照写入结果（灾备可观测：skipped=超限未入快照 / evicted=本次淘汰的旧快照数） */
export interface SnapshotOutcome {
  skipped: boolean;
  evicted: number;
}
let recoveryQueue: Promise<unknown> = Promise.resolve();
/** 快照与弃快照按调用顺序执行，防保存成功后迟到的旧快照重新出现。 */
function recoveryCommand<T>(command: string, args?: Record<string, unknown>): Promise<T> {
  const pending = recoveryQueue.then(() => invoke<T>(command, args));
  recoveryQueue = pending.catch(() => undefined);
  return pending;
}
export const recoverySnapshot = (
  key: string, content: string, mtime: number, len: number, draft: boolean, meta?: RecoveryMeta
) => recoveryCommand<SnapshotOutcome>('recovery_snapshot', { key, content, mtime, len, draft, ...(meta && { meta }) });
export const recoveryList = () => recoveryCommand<RecoveryList>('recovery_list');
export const recoveryRead = (key: string) => recoveryCommand<RecoveryRecord | null>('recovery_read', { key });
export const recoveryDiscard = (keys: string[]) => recoveryCommand<void>('recovery_discard', { keys });
export const recoveryClear = () => recoveryCommand<void>('recovery_clear');

// ---- 目录变更监听（文件树实时同步）----
/** 声明期望监听的目录集合（当前根 + 已展开子目录；后端上限 16 个，跳过符号链接 / 重解析点，严格非递归）。
 *  返回实际已挂监听的目录；传 [] 立即释放全部系统句柄。 */
export const watchDirs = (dirs: string[]) => invoke<string[]>('watch_dirs', { dirs });
/** 后端 300ms 防抖合并后推送的变更目录列表；前端只定向刷新这些目录，保留展开态与高亮。 */
export const onDirChanged = (handler: (dirs: string[]) => void): Promise<UnlistenFn> =>
  listen<{ dirs: string[] }>('ziedit://dir-changed', ev => handler(ev.payload.dirs));

// ---- 存储目录（快照 / 备份 / 日志）统计与安全清理 ----
export interface StorageDirStats {
  /** 实际生效的完整绝对路径 */
  dir: string;
  /** 目录当前是否存在于磁盘 */
  exists: boolean;
  /** 是否为用户自定义目录（仅快照 / 备份适用） */
  isCustom: boolean;
  /** 符合本应用白名单命名的文件数量 */
  fileCount: number;
  /** 白名单文件占用总字节数 */
  totalBytes: number;
}
export interface ClearDirResult {
  /** 实际清理（删除或原地截断）的文件数 */
  clearedFiles: number;
  /** 释放的字节数 */
  freedBytes: number;
  /** 跳过的不属于本应用白名单的其他文件数（无关用户文件零误删） */
  skippedOtherFiles: number;
}
/** 快照目录统计（不含 live.marker）与一键清空：仅删 `{16hex}.{ts}.json[.tmp]`，保留 live.marker 与无关文件。 */
export const recoveryStats = () => recoveryCommand<StorageDirStats>('recovery_stats');
export const recoveryClearAll = () => recoveryCommand<ClearDirResult>('recovery_clear_all');
/** 备份目录统计与一键清空：仅删 `{16hex}.{原名}.{k}.bak`，绝不泛删普通 *.bak 或递归。 */
export const backupStats = () => invoke<StorageDirStats>('backup_stats');
export const backupClearAll = () => invoke<ClearDirResult>('backup_clear_all');
/** 安全创建当前生效的备份目录并返回规范路径（「立即创建并打开」引导用）。 */
export const backupEnsureDir = () => invoke<string>('backup_ensure_dir');

/** 当前文件的本地历史快照：由滚动备份 `{16hex}.{原名}.{k}.bak` 映射出的只读记录。 */
export interface BackupSnapshotInfo {
  /** 滚动代次（.1.bak 为最近一次写前版本） */
  index: number;
  /** 规范化绝对路径，位于当前生效的备份目录内 */
  backupPath: string;
  sizeBytes: number;
  /** 快照文件修改时间（Unix 毫秒） */
  modifiedMs: number;
}
/** 列出某个文件在本应用备份目录里的全部快照（按修改时间倒序、代次升序）。目录不存在或无备份返回空数组；
 *  自定义备份目录里不属于该文件的 .bak 一律不返回。 */
export const backupListForFile = (path: string) =>
  invoke<BackupSnapshotInfo[]>('backup_list_for_file', { path });
/** 只读读取一份快照的文本内容（预览 / 恢复确认用）。只接受本应用为该文件生成的备份；
 *  超出编辑上限报 TOO_LARGE。 */
export function backupReadSnapshot(targetPath: string, backupPath: string): Promise<string>;
export function backupReadSnapshot(targetPath: string, backupPath: string, withVersion: true): Promise<HistorySnapshot>;
export function backupReadSnapshot(targetPath: string, backupPath: string, withVersion?: true) {
  return invoke<string | HistorySnapshot>('backup_read_snapshot', { targetPath, backupPath, ...(withVersion && { withVersion }) });
}

export interface HistoryFormat { encoding: string; bom: string; lineEndings: string; delimiter?: string }
export interface HistoryRef {
  owner: string; versionId: string; createdAt: number; size: number; digest: string; format: HistoryFormat;
}
export interface HistorySnapshot { content: string; historyRef: HistoryRef }
export interface HistoryRevision {
  sessionId: number; path: string; pathEpoch: number; revision: number; saveEpoch: number;
  source: 'source' | 'rich' | 'table' | 'recovery'; dirty: boolean; readOnly: boolean; payload: string;
  format: { encoding: string; newline?: string | null; mixed?: boolean; delimiter?: string };
}
export interface HistoryReview {
  reviewId: string; historyRef: HistoryRef; disk: FileVersion;
  edited?: { size: number; digest: string; encoding: string } | null;
  needsConsent: boolean; protectionDir: string; retentionDays: number; expiresAt: number;
}
export type HistoryDecision = 'confirm' | 'allowOnce' | 'cancel';
export interface HistoryResult {
  stat: SaveStat; operationId: string; targetId: string; copyIds: string[];
}
export const historyPrepare = (target: string, expectedVersion: FileVersion, historyRef: HistoryRef, revision: HistoryRevision) =>
  invoke<HistoryReview>('history_prepare', { target, expectedVersion, historyRef, revision });
export const historyApply = (reviewId: string, revision: HistoryRevision, decision: HistoryDecision) =>
  withWebviewBusy(() => invoke<HistoryResult | null>('history_apply', { reviewId, revision, decision }));

/** 副本只凭后端登记的操作、目标和副本编号访问。 */
export interface ProtectionKey { operationId: string; targetId: string; copyId: string }
export interface ProtectionItem extends ProtectionKey {
  target: string; role: 'disk' | 'edited'; format: HistoryFormat; createdAt: number; expiresAt: number;
  available: boolean; holdReason?: 'committing' | 'review' | null; error?: string | null; needsReview: boolean;
}
export interface ProtectionPage {
  items: ProtectionItem[]; nextCursor?: number | null; errors: string[]; protectionDir: string;
  needsReview: boolean; hasWarnings: boolean;
}
export const protectionList = (filter: { target?: string; operationId?: string; cursor?: number; limit?: number } = {}) =>
  invoke<ProtectionPage>('protection_list', { ...filter });
export const protectionRead = (key: ProtectionKey) =>
  invoke<{ content: string; format: HistoryFormat }>('protection_read', { ...key });
export const protectionExport = (request: ProtectionKey & { destination: string; expectedVersion: FileVersion }) =>
  withWebviewBusy(() => invoke<SaveStat>('protection_export', { ...request }));
export const protectionCleanup = () => invoke<{ errors: string[] }>('protection_cleanup');
export const changeResolve = (request: { operationId: string; targetId: string; expectedVersion: FileVersion; confirmed: boolean }) =>
  invoke<{ errors: string[] }>('change_resolve', { ...request });
/** 即时校验用户选择的自定义快照 / 备份目录，返回规范化路径；拒绝盘符根 / 系统目录 / 设备路径 / 普通文件
 *  （错误哨兵 DIR_FORBIDDEN_ROOT / DIR_FORBIDDEN_SYSTEM / DIR_NOT_DIRECTORY，经 errorText 本地化）。 */
export const validateUserDir = (path: string) => invoke<string>('validate_user_dir', { path });
/** 日志目录统计（仅白名单日志文件）与一键清空（活跃日志原地截断，规避 Windows 句柄占用）。 */
export const logStats = () => invoke<StorageDirStats>('log_stats');
export const logClear = () => invoke<ClearDirResult>('log_clear');
export const logOpenDir = () => invoke<string>('log_open_dir');

/** 系统托盘是否可用（后端启动时实测创建结果）。只有后端明确回 false 才算无托盘：非 Tauri 环境、
 *  命令缺失或调用失败一律按「有托盘」处理，保持既有行为。 */
export const trayAvailable = async (): Promise<boolean> => {
  try {
    return (await invoke<unknown>('tray_available')) !== false;
  } catch {
    return true;
  }
};

// ---- 图床凭据保险库（零前端明文回显）----
export type VaultStorageMode = 'os-dpapi' | 'os-keychain' | 'os-secret-service' | 'memory-only' | 'none';
export interface S3CredentialStatus {
  /** 是否存在已保存的有效凭据 */
  configured: boolean;
  /** 底层保护方式（memory-only 时界面须展示显式安全降级提示） */
  storageMode: VaultStorageMode;
  /** 脱敏后的 Access Key 展示，绝不含 Secret */
  maskedAccessKey: string | null;
  /** 凭据绑定的目标指纹是否与当前已保存的端点 / 桶 / 区域 / 寻址风格匹配 */
  targetMatched: boolean;
  /** 密文损坏或无法解密（换用户 / 拷机）：提示重新配置或清除，不静默覆盖 */
  corrupted: boolean;
  /** 系统钥匙串处于锁定状态（仅 Linux Secret Service 会出现）：凭据读不到，界面须提示解锁钥匙串，
   *  而不是误报「未配置」；锁定不降级为 memory-only */
  locked: boolean;
}
export interface S3TestResult { ok: boolean; status: number; latencyMs: number; code: string | null }
/** 调用时序硬约束：端点 / 桶 / 区域与凭据同时修改时，必须先 `await settingsSave(...)` 落盘，再调用本函数——
 *  后端按已落盘配置计算凭据绑定指纹，顺序颠倒会把凭据绑到旧端点。 */
export const s3CredentialsSave = (accessKeyId: string, secretAccessKey: string) =>
  invoke<S3CredentialStatus>('s3_credentials_save', { accessKeyId, secretAccessKey });
export const s3CredentialsStatus = () => invoke<S3CredentialStatus>('s3_credentials_status');
export const s3CredentialsClear = () => invoke<void>('s3_credentials_clear');
/** 桶级连通性探针（SigV4 HEAD，连接与整包请求硬超时 3s）；表单有未落盘修改时先保存再测。 */
export const s3TestConnection = () => invoke<S3TestResult>('s3_test_connection');

// ---- Markdown 离线导出（Word / PDF）----
/** 导出中间表示：前端由最新正文生成，Rust 据此离线生成 .docx / 打印 HTML。
  *  本地图片不经前端传输：后端按 docPath 所在目录做边界校验后自行读取；外链图零出网，一律文字占位。 */
export interface MarkdownExportIr {
  /** 文档标题（Word 属性与 PDF 标题） */
  title: string;
  /** 源 Markdown 文件绝对路径（草稿为 null；后端据此校验本地图片目录边界） */
  docPath: string | null;
  /** 顶层块节点 */
  blocks: ExportBlock[];
  /** 脚注定义（label → 块） */
  footnotes: Record<string, ExportBlock[]>;
  /** 界面语言（如 'zh' / 'en'）：导出文案（提示块标题等）随界面语言输出；缺省时后端按已保存的界面语言兜底 */
  language?: string;
}
export type ExportBlock =
  | { type: 'heading'; level: 1 | 2 | 3 | 4 | 5 | 6; inlines: ExportInline[]; anchor?: string }
  | { type: 'paragraph'; align?: 'left' | 'center' | 'right'; inlines: ExportInline[] }
  | { type: 'codeBlock'; lang: string; code: string }
  | { type: 'blockquote'; blocks: ExportBlock[] }
  | { type: 'callout'; kind: 'note' | 'tip' | 'important' | 'warning' | 'caution'; title?: string; blocks: ExportBlock[] }
  | { type: 'list'; ordered: boolean; start: number; items: ExportListItem[] }
  | { type: 'table'; rows: ExportTableRow[] }
  | { type: 'horizontalRule' }
  | { type: 'mathBlock'; latex: string; svg?: string; pngBase64?: string; widthPx?: number; heightPx?: number }
  | { type: 'mermaidBlock'; code: string; svg?: string; pngBase64?: string; widthPx?: number; heightPx?: number }
  | { type: 'imageBlock'; src: string; alt: string; widthPx?: number; heightPx?: number }
  | { type: 'details'; summary: string; blocks: ExportBlock[] };
export interface ExportListItem {
  /** null = 普通列表项；boolean = 任务列表勾选态 */
  checked: boolean | null;
  blocks: ExportBlock[];
}
export interface ExportTableRow {
  header: boolean;
  cells: { align: 'left' | 'center' | 'right'; inlines: ExportInline[] }[];
}
export type ExportInline =
  | { type: 'text'; text: string; marks?: ExportMarks }
  | { type: 'hardBreak' }
  | { type: 'image'; src: string; alt: string; widthPx?: number; heightPx?: number }
  | { type: 'mathInline'; latex: string; svg?: string; pngBase64?: string; widthPx?: number; heightPx?: number }
  | { type: 'footnoteRef'; label: string };
export interface ExportMarks {
  bold?: boolean;
  italic?: boolean;
  underline?: boolean;
  strike?: boolean;
  highlight?: boolean;
  code?: boolean;
  keyboard?: boolean;
  sup?: boolean;
  sub?: boolean;
  /** 仅接受 #RRGGBB */
  color?: string;
  /** 仅接受 http: / https: / mailto: / # 开头 */
  href?: string;
}
export interface ExportResult {
  outputPath: string;
  bytesWritten: number;
  /** 导出期间被安全跳过或降级的非致命告警（缺失本地图片、越权图片路径被拒等） */
  warnings: string[];
}
/** 错误哨兵：EXPORT_BUSY 并发 / EXPORT_TIMEOUT 渲染超时 / EXPORT_PATH_INVALID 目标路径非法 /
  EXPORT_IO:<原因> 写盘失败 / EXPORT_PRINT_UNAVAILABLE 缺打印后端（引导改用 Word 导出）。 */
export const exportMarkdownDocx = (ir: MarkdownExportIr, outputPath: string) =>
  invoke<ExportResult>('export_markdown_docx', { ir, outputPath });
export const exportMarkdownPdf = (ir: MarkdownExportIr, outputPath: string) =>
  invoke<ExportResult>('export_markdown_pdf', { ir, outputPath });
export const exportMarkdownHtml = (ir: MarkdownExportIr, outputPath: string) =>
  invoke<ExportResult>('export_markdown_html', { ir, outputPath });
export const exportReview = (ir: MarkdownExportIr, format: 'docx' | 'pdf' | 'html', revision: number) =>
  invoke<{ reviewId: string; format: string; revision: number; issueCount: number; warnings: string[]; paginationApplicable: boolean }>('export_review', { ir, format, revision });
export const exportPreview = (reviewId: string, chosenRefs: string[], acceptedIssueIds: string[]) =>
  invoke<{ reviewId: string; format: string; chosenCount: number; acceptedIssueCount: number; warnings: string[]; paginationApplicable: boolean }>('export_preview', { reviewId, chosenRefs, acceptedIssueIds });
export const exportCommit = (reviewId: string, expectedRevision: number, outputPath: string) =>
  invoke<ExportResult>('export_commit', { reviewId, expectedRevision, outputPath });
export const exportCancel = (reviewId: string) =>
  invoke<boolean>('export_cancel', { reviewId });

// ---- 设置 ----
export const settingsLoad = () => invoke<Record<string, unknown>>('settings_load');
/** 设置落盘排队：settings_save 是整份快照覆盖写。快速连切头部布局等偏好时，两次写入若并发而后发先至，
 *  磁盘会停在旧值（重启后布局回退）。这里把写入串成一条队列——每次等待前一次结束再发；一次失败不阻塞
 *  后续，错误原样返回给调用方，由壳层显式提示。 */
let settingsWriteTail: Promise<unknown> = Promise.resolve();
export const settingsSave = (settings: Record<string, unknown>): Promise<void> => {
  const attempt = (): Promise<void> => invoke<void>('settings_save', { settings });
  const result = settingsWriteTail.then(attempt, attempt);
  settingsWriteTail = result.catch(() => undefined);
  return result;
};
/** 更新原生托盘菜单文案（前端语言运行时切换后同步 Rust 菜单）。 */
export const traySetLanguage = (language: 'zh-CN' | 'en-US') =>
  invoke<void>('tray_set_language', { language });
/** 工作台首屏可画后显示主窗（主窗以隐藏状态创建，见后端主窗构建处）。 */
export const windowReady = () => invoke<void>('window_ready');
/** 本地字体导入：读字体文件返回 base64（Rust 侧 32MB 上限） */
export const fontRead = (path: string) => invoke<string>('font_read', { path });

// ---- 图床网络例外（后端凭据保险库 + 三条出网命令 + 本地落盘辅助） ----
// 端点 / 桶 / 寻址风格 / 明文豁免与访问凭据均由后端自读已持久化配置与加密保险库；
// 前端上传与取图只传对象键、内容与 URL，不持有也不透传任何密钥。

export interface S3PutRequest {
  key: string;
  contentBase64: string;
  contentType: string;
}
export interface S3PutResult {
  status: number;
  etag: string | null;
  /** 服务端实际落盘的对象键：预处理改变了输出格式时后缀已同步修正（如旋转 WebP 转码为 PNG）；
   *  出现时前端优先用它构造公开 URL。旧后端不返回该字段。 */
  key?: string;
}
/** S3 兼容 PUT Object（后端自读配置与保险库凭据签名；错误串 E6xxx 前缀） */
export const s3PutObject = (req: S3PutRequest) =>
  invoke<S3PutResult>('s3_put_object', { req });
export interface S3GetImageResult {
  mime: string;
  dataBase64: string;
  cached: boolean;
}
/** 图床公网基址图片取回（后端按已保存基址校验 host 全等；磁盘缓存 256MB LRU） */
export const s3GetImage = (url: string) =>
  invoke<S3GetImageResult>('s3_get_image', { url });
/** 图片落盘（「保存为本地文件」分支；已存在报 EXISTS 不覆盖） */
export const imageWrite = (path: string, dataBase64: string) =>
  invoke<void>('image_write', { path, dataBase64 });

export interface Settings {
  closeAutoSave?: boolean;
  /** 用户主动只读，独立于磁盘权限，默认关闭。 */
  readOnlyMode?: boolean;
  /** 列标线的列位（正整数数组；默认空 = 不画线）。「视图 → 列标线」的开关与这里的列位配合：开关开且列位非空才画。 */
  columnMarkers?: number[];
  /** 列标线开关（「视图 → 列标线」）；缺省按「配过列位即显示」理解，与 1.0.1 的行为连续。 */
  showColumnMarkers?: boolean;
  /** 列标尺开关（「视图 → 列标尺」）；缺省显示，与 1.0.1 的行为连续。 */
  showRuler?: boolean;
  /** 行号可见性（默认开可切；查看面/编辑面一致） */
  showLineNumbers?: boolean;
  /** 选中词高亮相同词（可关；编辑面 CM highlightSelectionMatches） */
  selectionHl?: boolean;
  /** 外观主题（六套：三浅三深，默认 paper=简洁白）。设置文件里可能留着已下线的键，加载时经 normalizeTheme 归一。 */
  theme?: 'paper' | 'warm' | 'classic' | 'graphite' | 'black' | 'pine' | (string & {});
  /** 缩略图可见性 */
  showMinimap?: boolean;
  /** 已退役：工具栏图标分组色。历史配置里的值读入即忽略，图标体系出厂统一。 */
  tintedToolbarIcons?: boolean;
  /** 不可见字符高亮 */
  showInvisible?: boolean;
  /** 列（矩形）选择模式（源码编辑面；默认关）。工具栏、状态栏 COL 灯与 Alt+C 三处入口共用，切换即写盘，重启后沿用 */
  columnMode?: boolean;
  /** 自动保存间隔秒（ADR 012：激活标签脏标后触发，0=关，默认 15） */
  autoSaveSec?: number;
  /** 自动保存目标（ADR 012 v2）：'sidecar'=恢复快照旁路文件（出厂，原文件仅在
   *  Ctrl+S / 切换三键确认 / 关闭确认时写）；'file'=自动保存直写原文件（显式选项） */
  autoSaveTarget?: 'sidecar' | 'file';
  /** 恢复快照（临时恢复快照）目录；空 / 未设置使用配置目录下 recovery。保存与读取时经后端
  *  validate_storage_dir 校验，非法（盘符根 / 系统目录 / 普通文件）回退默认目录。 */
  snapshotDir?: string;
  /** 历史备份目录；空 / 未设置使用配置目录下 backups（校验口径同 snapshotDir）。 */
  backupDir?: string;
  /** 本地运行日志目录；空 / 未设置使用系统默认日志目录（校验口径同 snapshotDir，修改保存后立即切换写入流）。 */
  logDir?: string;
  /** 备份保留份数（ADR 012：保存时滚动，0=关，默认 3） */
  backupKeep?: number;
  /** 恢复与回退操作产生的独立保护副本保留期，只影响新副本。 */
  protectionRetentionDays?: number;
  /** 界面语言（i18n：zh-CN / en-US；缺省跟随系统，见 detectLang） */
  language?: 'zh-CN' | 'en-US';
  /** 字号（10–18，Ctrl+滚轮 / Ctrl+=/-/0，查看与编辑两态一致） */
  fontSize?: number;
  /** 默认打开模式——废止（≤10MB 恒编辑面）；磁盘旧值读入即忽略（读写兼容，不再下发） */
  defaultOpenMode?: 'edit' | 'view';
  /** Markdown 默认打开形态：preview=渲染预览（严格只读，出厂默认）/ ir=即时渲染 / source=源码视图。
   *  只决定「打开已有 Markdown 文件」进哪种形态；新建的空 Markdown 文件不受它影响，恒直达即时渲染。 */
  mdDefaultMode?: MdDefaultMode;
  /** 默认打开形态的迁移标记。为 true 后 mdDefaultMode 视为用户的明确选择，启动迁移不再改动它；
   *  缺失表示配置出自更早的版本——当时出厂默认值被当作用户选择写进了设置文件，启动时一次性回正（见 mode.ts）。 */
  mdDefaultModeMigrated?: boolean;
  /** 专注模式：淡化非当前段落，突出正在写的块（只作用于 Markdown 渲染面；缺省关）。 */
  mdFocusMode?: boolean;
  /** 打字机模式：编辑时光标行保持在视口垂直居中附近（只作用于即时渲染；缺省关）。 */
  mdTypewriterMode?: boolean;
  /** 是否加载文档里的 HTTP(S) 图片，缺省开启。 */
  mdAllowRemoteImages?: boolean;
  /** 编辑器字体族覆盖：'bundled'=捆绑 JetBrains Mono（出厂）；'local'=本地导入字体 */
  editorFont?: 'bundled' | 'local';
  /** 本地导入字体文件路径（editorFont='local' 时启动重注册） */
  localFontPath?: string;
  /** 当前行高亮色（覆盖编辑态活动行 --line-hl 令牌；空值回退主题默认） */
  lineHl?: string;
  /** 备份开关：false 时保存不滚动 .bak（传 Rust 的 backupKeep 同步按 0，契约不变） */
  backupEnabled?: boolean;
  /** 关闭按钮行为（ADR 015）：'ask'=每次询问（出厂）/ 'exit'=直接退出 / 'tray'=最小化到托盘；
   *  有脏标签时任何设置都先走脏文件清单（安全底线） */
  closeBehavior?: 'ask' | 'exit' | 'tray';
  /** 「每次询问」弹窗里勾选「记住我的选择」的记忆（只在 closeBehavior='ask' 时生效；设置面板可清除） */
  rememberedCloseAction?: 'exit' | 'tray';
  // ---- 图床（ADR 016：零网络唯一例外；访问凭据归后端加密保险库，前端零明文） ----
  /** 图床启用开关（默认关；未启用时三触发与远程图回填全部不出现） */
  imageHostEnabled?: boolean;
  /** S3 兼容端点（如 https://s3.example.com 或自建 MinIO） */
  s3Endpoint?: string;
  s3Region?: string;
  s3Bucket?: string;
  /** 公网访问基址（公开读；渲染面取图与公开 URL 前缀，缺省时上传前询问） */
  publicBaseUrl?: string;
  /** 对象键前缀（如 img/；空=无前缀） */
  s3Prefix?: string;
  /** 命名模板（默认 {date}/{hash}；可含 {name}） */
  s3NameTemplate?: string;
  /** 寻址风格（默认 path=MinIO/R2/自建兼容面最广） */
  s3AddressStyle?: 'path' | 'virtual-host';
  /** 明文 http 端点豁免（默认关；局域网 MinIO 用） */
  s3AllowInsecure?: boolean;
  /** 上传前剥离照片位置 / 设备隐私元数据（EXIF / GPS / XMP 等），默认开启 */
  s3StripMetadata?: boolean;
  /** 配置弹窗上次选用的服务商预设模板（仅用于回显，不决定请求协议或签名） */
  s3ProviderPreset?: 'custom' | 'minio' | 'r2' | 'oss' | 's3' | 'cos';
  /** 粘贴图片默认动作（'ask'=三选（出厂）/ 'upload'=直接上传 / 'local'=保存本地） */
  pasteImageAction?: 'auto' | 'ask' | 'upload' | 'local';
  /** Markdown preview reading column width; absent values retain current standard width. */
  mdReadingWidth?: 'narrow' | 'standard' | 'wide';
  /** 已退役：界面密度切换。历史配置里的值读入即忽略，出厂统一一套精调密度。 */
  uiDensity?: 'compact' | 'comfortable';
  /** 已退役：侧栏页签排布。历史配置里的值读入即忽略，出厂统一结构。 */
  sidebarTabs?: 'split' | 'all';
  /** Hide the minimap when the entire document fits in the editor viewport. */
  minimapAutoHideShort?: boolean;
  /** File tree 展示全部文件格式
   *  不可查看条目；true 时全量展示。判定来自后端 read_dir 的 detect_fast 免嗅探 binary 标记） */
  fileTreeShowAll?: boolean;
  /** 对比布局：并排或统一（缺失或非法回退 side） */
  cmpLayout?: 'side' | 'unified';
  /** 对比自动折行（缺失回退开启） */
  cmpWrap?: boolean;
  /** Word 富预览纸张：护眼跟随主题或原样白纸 */
  docxPaper?: 'theme' | 'white';
  /** 新建文档默认保存位置策略 */
  newDocSaveMode?: 'current' | 'fixed' | 'system';
  /** 自定义固定目录；未设置或不可用时不使用 */
  newDocSaveDir?: string | null;
  /** 无目录上下文时把自定义目录挂为文件视图根 */
  newDocDirAsRoot?: boolean;
  /** 已退役：窗口头部布局。现恒为单行合并标题栏，历史值里的 classic 读入即忽略
   *  （规范读取见 shell/chrome.ts 的 normalizeHeaderLayout，恒返 compact）。 */
  headerLayout?: HeaderLayoutMode;
}
/** 窗口头部布局取值（仅存于历史配置；当前恒为 compact） */
export type HeaderLayoutMode = 'compact' | 'classic';
/** 已下线、读取即丢弃的设置键：界面只保留一套出厂视觉（单行合并标题栏、统一密度与侧栏结构、
 *  克制的图标与表头配色、无列标尺与列标线）。历史 settings.json 里的这些字段，连同更早版本废止的
 *  文档版式 / 对比配色 / 大纲颜色，既不生效，也不再随保存写回。 */
export const RETIRED_SETTING_KEYS = [
  'legacyDocLayout', 'diffColors', 'outlineCur',
  'headerLayout', 'tintedToolbarIcons', 'uiDensity', 'sidebarTabs', 'mdTableHeaderDark', 'mdTableHeaderDarkMigrated',
] as const;
export const DEFAULT_SETTINGS: Settings = { closeAutoSave: false, columnMarkers: [], theme: 'paper', mdDefaultMode: 'preview', mdFocusMode: false, mdTypewriterMode: false, mdAllowRemoteImages: false, mdReadingWidth: 'standard', minimapAutoHideShort: false, showMinimap: true, showLineNumbers: true, selectionHl: true, autoSaveSec: 15, autoSaveTarget: 'sidecar', backupKeep: 3, protectionRetentionDays: 7, fontSize: 12, pasteImageAction: 'auto', readOnlyMode: false, closeBehavior: 'ask', fileTreeShowAll: false, cmpLayout: 'side', cmpWrap: true, docxPaper: 'theme', newDocSaveMode: 'current', newDocSaveDir: null, newDocDirAsRoot: false };

/** 本地受控资源地址。协议形态由平台决定：Windows / Android 的 WebView 把自定义 scheme 映射为
 *  http://<scheme>.localhost，macOS 与 Linux 则是 <scheme>://localhost —— 交给 Tauri 运行时的
 *  convertFileSrc 按当前平台生成；运行时未注入（单测、纯浏览器）时回退 Windows 形态。
 *  原生渲染确认由控制器完成；不要改用内置 asset 作用域。 */
export const zassetUrl = (path: string): string => {
  const internals = typeof window === 'undefined' ? undefined
    : (window as unknown as { __TAURI_INTERNALS__?: { convertFileSrc?: (filePath: string, protocol?: string) => string } }).__TAURI_INTERNALS__;
  if (typeof internals?.convertFileSrc === 'function') return internals.convertFileSrc(path, 'zasset');
  return 'http://zasset.localhost/' + encodeURIComponent(path);
};
// Serialize scope mutations so a slow prior allow cannot resurrect a reset scope.
let zassetPending: Promise<unknown> = Promise.resolve();
function zassetMutation(command: string, args: { path: string } | { paths: string[] }): Promise<null> {
  const result = zassetPending.then(() => invoke<null>(command, args));
  zassetPending = result.catch(() => {});
  return result;
}
export const zassetAllow = (path: string) => zassetMutation('zasset_allow', { path });
export const zassetReset = (paths: string[]) => zassetMutation('zasset_reset', { paths });

export type TextJobSpec =
  | {
    kind: 'extract';
    sourcePath: string;
    outputPath: string;
    encoding?: string;
    startLine?: number;
    endLine?: number;
    mode: 'include' | 'exclude';
    pattern: string;
    regex: boolean;
    caseSensitive: boolean;
    wholeWord: boolean;
    before: number;
    after: number;
    overwrite: boolean;
  }
  | {
    kind: 'split';
    sourcePath: string;
    outputDir: string;
    prefix?: string;
    encoding?: string;
    mode: 'lines' | 'bytes';
    limit: number;
    allowOversizedSingleLine: boolean;
    overwrite: boolean;
  }
  | {
    kind: 'merge';
    parts: Array<{
      path: string;
      expectedSha256?: string;
      expectedEncoding?: string;
      bomHex?: string;
    }>;
    outputPath: string;
    expectedGroupId?: string;
    expectedEncoding?: string;
    overwrite: boolean;
  };

export interface JobOutput {
  index: number;
  path: string;
  fileName: string;
  startByte: string;
  endByte: string;
  lines: number;
  bytes: string;
  sha256: string;
  status: string;
}

export interface TextJobSnapshot {
  jobId: string;
  kind: 'extract' | 'split' | 'merge';
  state: 'running' | 'completed' | 'partial' | 'cancelled' | 'failed';
  phase: string;
  bytesRead: string;
  totalBytes: string;
  linesProcessed: number;
  itemsDone: number;
  itemsTotal?: number | null;
  outputs: JobOutput[];
  manifestPath?: string | null;
  error?: string | null;
  skipped: string[];
}

export const textJobStart = (spec: TextJobSpec) =>
  invoke<{ jobId: string }>('text_job_start', { spec });
export const textJobCancel = (jobId: string) =>
  invoke<boolean>('text_job_cancel', { jobId });
export const textJobResult = (jobId: string, release = false) =>
  invoke<TextJobSnapshot>('text_job_result', { jobId, release });

export type SearchScope = 'current' | 'openTabs' | 'directory';
export type SearchOrigin = 'memory' | 'disk';
export interface SearchSourceRef {
  path: string;
  origin: SearchOrigin;
  content?: string;
  expectedLen?: number;
  expectedModifiedMs?: number;
}
export interface SearchPageRequest {
  queryId: string;
  generation: number;
  scope: SearchScope;
  root?: string;
  sources?: SearchSourceRef[];
  pattern: string;
  flags: FindOptions;
  include: string;
  exclude: string;
  respectGitignore: boolean;
  pageSize?: number;
}
export interface SearchHitItem {
  path: string;
  origin: SearchOrigin;
  line: number;
  col: number;
  fromByte: number;
  toByte: number;
  matchText: string;
  context: string;
}
export interface SearchSkippedItem {
  path: string;
  reason: string;
}
export interface SearchCursor {
  token: number;
  fileIndex: number;
  lineNo: number;
  hitInLine: number;
}
export interface SearchPage {
  queryId: string;
  generation: number;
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
  cursor?: SearchCursor | null;
}
export const searchOpen = (request: SearchPageRequest) =>
  invoke<SearchPage>('search_open', { request });
export const searchNext = (queryId: string, generation: number, cursor: SearchCursor) =>
  invoke<SearchPage>('search_next', { queryId, generation, cursor });
export const searchCancel = (queryId: string, generation?: number) =>
  invoke<boolean>('search_cancel', { queryId, generation });

export type CsvSortSpec = { col: number; kind: 'text' | 'numeric'; dir: 'asc' | 'desc' };
export type CsvFilterCondition = {
  col: number;
  op: 'eq' | 'contains' | 'empty' | 'numericRange';
  value?: string;
  min?: number;
  max?: number;
  caseSensitive?: boolean;
};
export interface CsvProjectionSummary {
  viewId: string;
  baseKey: string;
  patchRevision: number;
  hasHeader: boolean;
  total: number;
  matched: number;
  complete: boolean;
  header?: { no: number; cells: string[] } | null;
  rowOrderPreview: number[];
}
export interface CsvProjectionPage {
  viewId: string;
  patchRevision: number;
  total: number;
  matched: number;
  complete: boolean;
  records: Array<{ no: number; cells: string[] }>;
}
export const csvProject = (req: {
  path: string;
  encodingName: string;
  delim?: string;
  hasHeader?: boolean;
  sort?: CsvSortSpec;
  filters?: CsvFilterCondition[];
  patchRevision?: number;
  baseText?: string;
  expectedVersion?: FileVersion;
  overlay?: CsvRecordPatch[];
}) => invoke<CsvProjectionSummary>('csv_project', { req });
export const csvProjectPage = (
  viewId: string,
  expectedPatchRevision: number,
  offset: number,
  limit: number,
) => invoke<CsvProjectionPage>('csv_project_page', { viewId, expectedPatchRevision, offset, limit });
export const csvExportView = (
  viewId: string,
  expectedPatchRevision: number,
  outputPath: string,
  sourcePath?: string,
  includeHeader = true,
  overwrite = false,
) => invoke<number>('csv_export_view', { viewId, expectedPatchRevision, outputPath, sourcePath, includeHeader, overwrite });

export const replacePreview = (
  sources: Array<{ path: string; unsaved?: boolean }>,
  query: { pattern: string; replacement: string; caseSensitive?: boolean; wholeWord?: boolean; regex?: boolean },
) => invoke<{
  previewId: string;
  needsConsent: boolean;
  retentionDays: number;
  files: Array<{
    path: string;
    selectable: boolean;
    skipReason?: string | null;
    duplicateOf?: string | null;
    hitCount: number;
    items: Array<{ id: string; path: string; line: number; col: number; fromByte: number; toByte: number; before: string; after: string; selectable: boolean; reason?: string | null }>;
  }>;
}>('replace_preview', { sources, query });
export const replaceApply = (
  previewId: string,
  selectedByFile: Record<string, string[]>,
  allowOnce = false,
) => invoke<{
  previewId: string;
  results: Array<{ path: string; status: string; operationId?: string | null; targetId?: string | null; selectedCount: number; actualCount: number; reason?: string | null }>;
}>('replace_apply', { previewId, selectedByFile, allowOnce });
export const changeList = () =>
  invoke<Array<{ operationId: string; createdAt: number; expiresAt: number; targetCount: number; needsReview: boolean }>>('change_list');
export const changeReport = (operationId: string) =>
  invoke<{
    operationId: string;
    createdAt: number;
    expiresAt: number;
    targets: Array<{ targetId: string; target: string; phase: string; selectedCount: number; actualCount?: number | null; committedAt?: number | null; expiresAt: number; error?: string | null; copyIds: string[] }>;
  }>('change_report', { operationId });
export const changeRevert = (operationId: string, targetId: string, allowOnce = false) =>
  invoke<string>('change_revert', { operationId, targetId, allowOnce });
