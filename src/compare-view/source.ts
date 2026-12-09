import { findAllIn } from '../common/findall';
import {
  compareDetail,
  compareOpen,
  compareSearch,
  compareSnapshotClose,
  compareSnapshotDetail,
  compareSnapshotLines,
  compareSnapshotOpen,
  fileStat,
  officeLines,
  textLines,
  type CmpBlock,
  type CmpDetailLine,
  type CmpFileMeta,
  type CmpOpenResult,
  type CmpSearchOpts,
  type CmpSearchResult,
  type SnapshotDetailLine,
} from '../common/ipc';

/** 一侧文本窗口：相等块按行取值。 */
export interface SourceLines { lines: { no: number; text: string }[]; total: number }

/** 数据源只需行窗口坐标；视图内部的 equal/context/replace 等派生类别不参与取数。 */
export type SourceBlock = Pick<CmpBlock, 'aStart' | 'aEnd' | 'bStart' | 'bEnd'>;

/**
 * 对比视图的数据来源。视图只依赖本接口，不关心数据来自磁盘还是冻结快照，
 * 因此同一套 UI、缓存与导航可以原样复用于「当前编辑 vs 磁盘」。
 */
export interface CompareSource {
  readonly metaA: CmpFileMeta;
  readonly metaB: CmpFileMeta;
  readonly officeA: 'docx' | 'xlsx' | null;
  readonly officeB: 'docx' | 'xlsx' | null;
  /** 冻结快照没有可跳转的路径，视图据此禁用行点击跳转。 */
  readonly canJump: boolean;
  /** 冻结快照没有活动输入，视图据此跳过输入变化轮询。 */
  readonly pollsInputs: boolean;
  /** A 侧是否有可写的磁盘文件：规范化另存/编码另存作用于 A 侧，内存文本没有。 */
  readonly canApply: boolean;
  /** A 侧是否有字节层：内存文本没有编码/BOM/EOL，视图不拿它与磁盘侧比这些徽标。 */
  readonly bytesA: boolean;
  open(): Promise<CmpOpenResult>;
  /** 返回 [A 侧行, B 侧行]；引擎以二维数组下发，不足两侧时由实现补齐。 */
  detail(block: SourceBlock): Promise<[CmpDetailLine[], CmpDetailLine[]]>;
  equalLines(block: SourceBlock, side: 'a' | 'b'): Promise<SourceLines>;
  /** 可选：快照来源不提供，避免挂载时调用新的 IPC。 */
  search?(needle: string, opts: CmpSearchOpts): Promise<CmpSearchResult>;
  /** 输入变化基线；不轮询的来源返回 null。 */
  inputState(): Promise<{ aMtimeMs: number; aSize: number; bMtimeMs: number; bSize: number } | null>;
  dispose(): void;
}

/** 把引擎的二维数组收口为视图依赖的固定二元组。 */
function pairOf(result: CmpDetailLine[][]): [CmpDetailLine[], CmpDetailLine[]] {
  return [result[0] ?? [], result[1] ?? []];
}

/**
 * 冻结快照只携带行文本，不做码点级六类分类：补上「无类别、整行等值」的字段，
 * 让视图按普通文本行渲染，而不是把未分类的内容伪报成某种差异。
 */
function plainPair(result: SnapshotDetailLine[][]): [CmpDetailLine[], CmpDetailLine[]] {
  const toDetail = (lines: SnapshotDetailLine[]): CmpDetailLine[] =>
    lines.map(line => ({ no: line.no, text: line.text, lineCat: null, spans: [{ textA: line.text, textB: line.text, cat: 'content', eq: true }] }));
  return [toDetail(result[0] ?? []), toDetail(result[1] ?? [])];
}

interface SourceOptions {
  pathA: string;
  pathB: string;
  formula: boolean;
  extended: boolean;
}

/** 既有行为：两侧都是磁盘文件，按路径读取并轮询输入变化。 */
export function pathCompareSource(options: SourceOptions): CompareSource {
  let result: CmpOpenResult | undefined;
  return {
    get metaA() { return result!.metaA; },
    get metaB() { return result!.metaB; },
    get officeA() { return result!.officeA ?? null; },
    get officeB() { return result!.officeB ?? null; },
    canJump: true,
    pollsInputs: true,
    canApply: true,
    bytesA: true,
    async open() {
      result = await compareOpen(options.pathA, options.pathB, options.formula, options.extended);
      return result;
    },
    detail: async block => pairOf(await compareDetail(options.pathA, options.pathB, block.aStart, block.aEnd, block.bStart, block.bEnd, options.formula, options.extended)),
    async equalLines(block, side) {
      const path = side === 'a' ? options.pathA : options.pathB;
      const [from, to] = side === 'a' ? [block.aStart, block.aEnd] : [block.bStart, block.bEnd];
      const office = side === 'a' ? result!.officeA : result!.officeB;
      return office
        ? officeLines(path, from, to, options.formula, options.extended)
        : textLines(path, from, to).then(lines => ({ lines, total: to }));
    },
    search: (needle, opts) => compareSearch(options.pathA, options.pathB, needle, opts, options.formula, options.extended),
    async inputState() {
      const [a, b] = await Promise.all([fileStat(options.pathA), fileStat(options.pathB)]);
      return { aMtimeMs: a.modifiedMs, aSize: a.len, bMtimeMs: b.modifiedMs, bSize: b.len };
    },
    dispose() { /* 磁盘来源不持有服务端会话 */ },
  };
}

/** 当前内存编辑 vs 最新磁盘：打开时冻结两侧，之后一切读取都来自同一冻结内容。 */
export function snapshotCompareSource(memoryText: string, diskPath: string, labels: { a: string; b: string }): CompareSource {
  let sessionId: string | undefined;
  let disposed = false;
  let metaA: CmpFileMeta | undefined;
  let metaB: CmpFileMeta | undefined;
  const session = (): string => {
    if (!sessionId) throw new Error('cmp.snapshotClosed');
    return sessionId;
  };
  const release = (id: string | undefined): void => {
    if (id) void compareSnapshotClose(id).catch(() => undefined);
  };
  return {
    get metaA() { return metaA!; },
    get metaB() { return metaB!; },
    officeA: null,
    officeB: null,
    canJump: false,
    pollsInputs: false,
    canApply: false,
    bytesA: false,
    async open() {
      disposed = false; // 销毁后重新 open 即重新启用（销毁早于 open 的调用不留 latch）
      const opened = await compareSnapshotOpen(memoryText, diskPath, { aLabel: labels.a, bLabel: labels.b });
      // 等待期间视图已销毁：dispose 那一刻还拿不到会话号，迟到的会话必须在这里归还——
      // 否则两侧各至多 10MiB 的冻结文本会一直留在服务端，直到被更晚的会话挤出。
      if (disposed) {
        release(opened.sessionId);
        throw new Error('cmp.snapshotClosed');
      }
      sessionId = opened.sessionId;
      // 内存侧没有字节层：编码/EOL 徽标对它没有意义，用占位值让视图隐藏它们。
      const placeholder = (path: string, meta: typeof opened.metaA): CmpFileMeta => ({
        path, label: meta.label, encoding: meta.encoding, bom: meta.bom, eol: meta.eol,
        lines: meta.lines, len: meta.len,
      });
      metaA = { ...placeholder('', opened.metaA), encoding: '', bom: '', eol: '-' };
      metaB = placeholder(diskPath, opened.metaB);
      return {
        binary: opened.binary, inputState: { aMtimeMs: 0, aSize: 0, bMtimeMs: 0, bSize: 0 },
        blocks: opened.blocks, metaA, metaB, encMarksA: [], encMarksB: [], degraded: opened.degraded,
        officeA: null, officeB: null, revisions: false, pdfUnsupported: opened.pdfUnsupported,
      } as CmpOpenResult;
    },
    detail: async block => plainPair(await compareSnapshotDetail(session(), block.aStart, block.aEnd, block.bStart, block.bEnd)),
    equalLines: async (block, side) => {
      const [from, to] = side === 'a' ? [block.aStart, block.aEnd] : [block.bStart, block.bEnd];
      return compareSnapshotLines(session(), side, from, to);
    },
    search: async (needle, opts) => {
      const matches: CmpSearchResult['matches'] = [];
      let truncated = false;
      for (const side of ['a', 'b'] as const) {
        // 后端单窗最多 2000 行：按窗口顺序扫完整侧，不把第一窗当成全文（长文档第 2000 行之后的命中会丢）
        for (let from = 1; ; from += 2000) {
          const page = await compareSnapshotLines(session(), side, from, from + 1999);
          if (page.truncated) truncated = true;
          for (const line of page.lines) {
            if (findAllIn(line.text, needle, opts, 1).length) matches.push({ side, line: line.no });
            if (matches.length >= 2000) return { matches, truncated: true };
          }
          if (page.lines.length === 0 || from + 1999 >= page.total) break;
        }
      }
      return { matches, truncated };
    },
    inputState: async () => null,
    dispose() {
      disposed = true;
      const id = sessionId;
      sessionId = undefined;
      release(id);
    },
  };
}
