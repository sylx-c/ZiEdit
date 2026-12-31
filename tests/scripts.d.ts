/**
 * 脚本模块（.mjs）的类型声明：JS 脚本没有类型出口，这里按真实导出补齐，
 * 让测试与 Vite 配置可以显式 import 而不落回隐式 any。
 * 模块名用通配模式（「星号 + /脚本名.mjs」）：bundler 解析下，相对说明符的声明按解析路径匹配不稳定，
 * 通配模式按说明符字面匹配，对 tests/、tests/gates/ 与 vite.config.ts 的相对导入都成立。
 */

interface Window {
  __zieditTest?: {
    getMarkdownSurface?: () => {
      kernel?: { view?: unknown; generation?: number; mode?: string };
      headings?: () => Array<{ text: string }>;
    };
  };
  __nav?: { root?: Element };
}

/** scripts/verify-public-hygiene.mjs：一条公开卫生审计发现（类别、文件、细节说明）。 */
declare module '*/verify-public-hygiene.mjs' {
  export interface HygieneFinding {
    category: string;
    file: string;
    detail: string;
  }
  /** 解包 tar / tar.gz / tgz / gz 得到的一个成员（成员名 + UTF-8 文本）。 */
  export interface ArchiveMember {
    member: string;
    text: string;
  }
  /** 审计范围摘要：被扫根目录、文件数与全部发现。 */
  export interface HygieneAuditResult {
    root: string;
    files: number;
    findings: HygieneFinding[];
  }
  /** 历史扫描报告：各引用的扫描摘要、对象计数与发现列表。 */
  export interface HygieneHistoryResult {
    root: string;
    refs: Array<Record<string, unknown>>;
    counts: Record<string, number>;
    findings: Array<HygieneFinding & { ref: string; type: string; object: string; rule: string; line: number }>;
    skipped: Array<{ reason: string; count: number }>;
  }
  export function archiveMembers(buf: Uint8Array): ArchiveMember[];
  export function listFiles(root: string): string[];
  export function audit(root: string): HygieneAuditResult;
  export function auditHistory(root: string, refs: readonly string[]): HygieneHistoryResult;
}

/** scripts/codemirror-parser-budget.mjs：收紧后台解析预算的构建插件。 */
declare module '*/codemirror-parser-budget.mjs' {
  /** 对代码里两处调度常量做精确替换；匹配缺失或重复时抛错。 */
  export function boundCodeMirrorParser(code: string): string;
  /** 返回的插件对象是脚本自造的最小形状（transform 是普通钩子函数，非目标模块返回 undefined）。 */
  export function codeMirrorParserBudget(): {
    name: string;
    enforce: 'pre';
    transform(code: string, id: string): { code: string; map: null } | undefined;
  };
}

/** scripts/sync-pdfjs-assets.mjs：把 pdf.js 运行资产同步进 public/pdfjs-assets。 */
declare module '*/sync-pdfjs-assets.mjs' {
  /** pdf.js 加载 Helvetica/Arial 替身字体所需的四个 Liberation Sans 字体文件名。 */
  export const LIBERATION_SANS_FILES: readonly string[];
  export function syncPdfjsAssets(): void;
}

/** scripts/sync-math-font.mjs：把数学排版字体同步进 public 目录。 */
declare module '*/sync-math-font.mjs' {
  export function syncMathFont(): void;
}

/** scripts/license-build-inventory.mjs：记录生产构建真实模块图与产物字节的构建插件。 */
declare module '*/license-build-inventory.mjs' {
  export function licenseBuildInventory(root?: string): import('vite').Plugin;
}

/** tests/gates/gate-criteria.mjs：可脱离 WebView2 单测的门禁判据（纯函数与自包含探针）。 */
declare module '*/gate-criteria.mjs' {
  /** 选区 / 落点的像素矩形（client rect 口径）。 */
  export interface CriteriaRect { left: number; top: number; right: number; bottom: number; width?: number; height?: number }
  /** 一张解码后的截图（RGB 已展开为 RGBA，alpha 恒 255）。 */
  export interface CriteriaImage { width: number; height: number; data: Uint8Array }
  /** 查找回车后的落点读数（页面侧探针 pmFindLanded 的返回）。 */
  export interface PmFindLanded {
    value: string; scrollTop: number; hitInView: boolean;
    rects: Array<{ left: number; right: number; top: number; bottom: number }>;
    frame: { left: number; right: number; top: number; bottom: number };
    selected: string; firstHeading: string | null; inFirstHeading: boolean; sameRoot: boolean;
  }
  /** 图片记录（gate-md-images 的采集条目）。 */
  export interface CriteriaImageRecord { src?: string; complete: boolean; w: number; h?: number; loading: boolean; broken: boolean; status: string }
  /** 合规的 CF_HTML 字节串（偏移按 UTF-8 字节计）。 */
  export function cfHtml(fragment: string): string;
  /** 核对四个声明偏移与实际字节位置；空数组即合规。 */
  export function cfHtmlOffsetProblems(data: Uint8Array): string[];
  export const CLIPBOARD_SNAPSHOT_PS: string;
  export const CLIPBOARD_RESTORE_PS: string;
  export const CLIPBOARD_CLEAR_PS: string;
  /** JSON 压成纯 ASCII（非 ASCII 一律 \u 转义）。 */
  export function asciiJson(value: unknown): string;
  export const imageRecordKey: (record: { src?: string }) => string;
  export const imageRecordSettled: (record: { loading: unknown; w: number; complete?: unknown; broken?: unknown }) => boolean;
  /** 终态记录覆盖旧记录；仍在加载的记录只在旧记录也未到终态时才覆盖。 */
  export function mergeImageRecord(seen: Map<string, CriteriaImageRecord>, record: CriteriaImageRecord): void;
  export function findCountIsPositive(text: unknown): boolean;
  export function pmFindLanded(): Promise<PmFindLanded | null>;
  export function findScrollProblems(landed: PmFindLanded | null, scrollTopBefore: number): string[];
  export function decodePng(bytes: Uint8Array): CriteriaImage;
  export interface RgbaDiff {
    width: number; height: number; pixels: number; changed: number; strong: number; maxChannelDelta: number;
    bbox: { left: number; top: number; right: number; bottom: number } | null;
  }
  export function diffRgba(a: CriteriaImage, b: CriteriaImage, opts?: { region?: { left: number; top: number; right: number; bottom: number } | null; strongDelta?: number }): RgbaDiff;
  export const PIXEL_TOLERANCE: Readonly<{ maxChangedPixels: number; maxChannelDelta: number }>;
  export const pixelToleranceProblems: (diff: RgbaDiff) => string[];
  /** 含表格语料的亚像素容差：8×8 块平均亮度比较（见 gate-criteria.mjs 的对照数据）。 */
  export const BLOCK_LUMINANCE_TOLERANCE: Readonly<{ block: number; maxBlockDelta: number; maxBlocksOver: number; maxAllowedDelta: number }>;
  export function blockLuminanceProblems(a: CriteriaImage, b: CriteriaImage, tolerance?: typeof BLOCK_LUMINANCE_TOLERANCE): { maxBlockDelta: number; blocksOver: number; problems: string[] };
  export function selectionRectsWithin(rects: ReadonlyArray<CriteriaRect>, clip: { left: number; top: number; right: number; bottom: number } | null): boolean;
  export function rectBoundingBox(rects: ReadonlyArray<CriteriaRect>, pad?: number): (CriteriaRect & { area: number }) | null;
  export const SELECTION_PAINT: Readonly<{ strongDelta: number; minStrongFraction: number; caretWidthPx: number }>;
  export function selectionPaintFailures(parts: { area: number; boxHeight: number; selected: { strong: number }; cleared: { strong: number } }): string[];
  export const POSITION_TOLERANCE: Readonly<{ modeTripLines: number; tabReturnLines: number; anchorPx: number }>;
  export function pmTopAnchorPath(scroller: Element, probeOffset: number): { path: number[]; text: string; y: number } | null;
  export function pmAnchorAtPath(scroller: Element, path: readonly number[], text: string): { text: string; y: number } | null;
  export const SETTLE_BUDGET: Readonly<{ maxDriftPx: number; probeOffsetPx: number }>;
  export function waitScrollStable(maxFrames?: number): Promise<{ stable: boolean; frames: number; scrollTop: number | null }>;
  /** trackPmSettle 跟踪的一个锚点（可序列化部分）。 */
  export interface SettleAnchor { name: string; tag: string; text: string; y0: number | null; maxDrift: number; lost: boolean }
  export function trackPmSettle(scroller: Element, probeOffset: number, trackMs: number): Promise<{
    frames: number; scrollWrites: number; scrollDelta: number; anchors: SettleAnchor[];
  }>;
  export function pmSettleFailures(track: { anchors: ReadonlyArray<SettleAnchor> } | null | undefined, opts?: { maxDriftPx?: number }): string[];
  export const INPUT_RESPONSE_MAX_MS: number;
  /** 非有限数 / 负数同样受理：如实报「没有量到」而不是抛错（调用方常直接送页面探针读数）。 */
  export function firstInputProblems(firstInputMs: unknown, maxMs?: number): string[];
  export const corpusFamily: (name: unknown) => string;
  export const AX_GROWTH: Readonly<{ ratio: number; slack: number; minByteRatio: number }>;
  /** axNodes 缺读数（null / undefined）是正常样本形态：如实报「没有量到」，不被同族其它样本替过。 */
  export function axGrowthProblems(samples: ReadonlyArray<{ name?: string; bytes: number; axNodes?: number | null }>, opts?: { ratio?: number; slack?: number; minByteRatio?: number }): string[];
  export function readPmProbeBinding(): { present: boolean; sameGeneration: boolean; sameView: boolean; generation: number | null; viewGeneration: number | null };
  export function pmProbeBindingProblem(binding: { present: unknown; sameGeneration: unknown; sameView: unknown; generation: number | null; viewGeneration: number | null } | null | undefined): string | null;
  /** segments 为 null（整段长按零事务）也是有效输入：判「探针没量到」而不是崩。 */
  export function probeHoldFailures(hold: { keyName: string; segments?: { n: number } | null; viewUnchanged?: boolean }): string[];
  export const HARD_60HZ_CRITERIA: Readonly<{
    minRefreshHz: number;
    maxSteadyFrameMs: number;
    wheelResponseP95MaxMs: number;
    frameP95MaxMs: number;
    over34FrameTolerance: number;
    p95RelativeToleranceMs: number;
  }>;
  export function evaluate60HzDisplayPreflight(info: unknown): {
    ok: boolean;
    mode?: string;
    maxRefreshHz?: number;
    dwmFrameInterval?: number | null;
    reason: string;
    guidance: string;
  };
  export function wheelAndFrameBudgetProblems(input?: {
    responseP95?: number | null;
    frameP95?: number | null;
    idleFrameP95?: number | null;
    frameMultiplier?: number;
  }): string[];
  export function irScrollFrameProblems(input?: {
    full?: { over34: number; p95: number } | null;
    baseline?: { over34: number; p95: number } | null;
    frameMultiplier?: number;
  }): string[];
}

/** tests/gates/gate-lib.mjs：原生门禁共享量具（隔离构建路径、CDP 交互、fast-dev 托管判定）。 */
declare module '*/gate-lib.mjs' {
  /** 门禁量具依赖的最小 CDP 面（测试以结构等价的假页面对象替身）。 */
  export interface GateCdp {
    evaluate(expr: string): Promise<unknown>;
    send(method: string, params?: unknown): Promise<unknown>;
  }
  export const REPO_ROOT: string;
  export const RUN_DIR: string;
  export const EXE: string;
  export const PORT: number;
  export const FAST_DEV_PORT: number;
  export const GATES_DIR: string;
  export const GATE_ENV: string;
  export const GATE_ENV_CONTRACT: Readonly<Record<string, string>>;
  export function gateLaunchEnv(opts?: {
    profileDir?: string;
    configDir?: string;
    port?: number;
    extraEnv?: Record<string, string>;
    baseEnv?: NodeJS.ProcessEnv;
  }): NodeJS.ProcessEnv;
  export function ensure60HzDisplay(opts?: {
    platform?: NodeJS.Platform;
    argv?: readonly string[];
    env?: NodeJS.ProcessEnv;
    probeFn?: (() => unknown) | null;
    switchFn?: (() => unknown) | null;
  }): Promise<{ ok: boolean; skipped?: boolean; platform?: string; mode?: string; info?: unknown }>;
  /** 本进程是否托管 fast-dev 静态服务（vitest / 指定的不托管脚本除外）。 */
  export function hostsFastDevDistServer(mainScript?: string, env?: NodeJS.ProcessEnv): boolean;
  /** 回环端口占用者必须是本仓库当前构建：应答、/index.html 与本地构建逐字节一致；否则抛错。 */
  export function assertDistServerServes(baseUrl: string, opts?: {
    timeoutMs?: number; fetchImpl?: typeof fetch; expectedHash?: string;
  }): Promise<void>;
  export function acquireGateLock(label: string, opts?: { waitMs?: number }): Promise<unknown>;
  /** 重载前启动文档必须已成为标签；预算内始终没有标签则带原因失败，拒绝重载进空会话。 */
  export function reloadApp(cdp: GateCdp, timeoutMs?: number): Promise<void>;
  /** 关闭冷 profile 首启弹窗与菜单；返回「遮罩与打开菜单都已收掉」。 */
  export function dismissOverlay(cdp: GateCdp): Promise<boolean>;
  export function connectCDP(wsUrl: string): Promise<unknown>;
}

/** tests/gates/gate-nav-forensics.mjs：导航呈现帧量具的判据与纯函数。 */
declare module '*/gate-nav-forensics.mjs' {
  export const NAV_CRITERIA: Readonly<{
    anchorMs: number; horizonMs: number; driftMaxPx: number; flushMaxPx: number; spacerMaxPx: number;
    minPreFrames: number; placeholderMaxShare: number; blankMaxShare: number; wheelMinMovePx: number;
  }>;
  /** yDoc 落在哪一块、块内多深。 */
  export interface NavLandedAddress { index: number; within: number; offset: number }
  export function navLandedAddress(yDoc: number, count: number, tableAt: (k: number) => number, heightAt: (k: number) => number): NavLandedAddress | null;
  /** 一条取证输入（点击 / 移动 / 滚轮 / 按比例落位；dy 与 ratio 只有对应类型的输入才带）。 */
  export interface NavInput { type: string; t: number; x?: number; y?: number; target?: string; map?: number; dy?: number | null; buttons?: number; ratio?: number }
  export function navInputOf(inputs: ReadonlyArray<NavInput> | null, inputKind: string): NavInput | null;
  /** 第一条 t ≥ 给定时刻的帧记录下标；没有则 -1。 */
  export function navFirstFrame(frames: ReadonlyArray<{ t: number }>, t: number): number;
  /** 视口覆盖采样：160 个采样点按类目的占比（记录器 coverage() 的输出）。 */
  export interface NavCoverageSample { content: number; spacer: number; placeholder: number; blank: number; other: number }
  /** 记录器点到的语料地址（meta().landed；kind 是按块首节点判的行内类型，普通段落为 null）。 */
  export interface NavLandedMark { key: string; index: number; pos: number; type: string; kind: string | null; text: string; offset: number }
  /** 锚点位移段的读数；窗口里读不到锚点时只有 evidence（证据码），量到的段才有位移数字。 */
  export interface NavDrift {
    ok: boolean;
    n: number;
    maxAbs?: number; ref?: number; last?: number; endAbs?: number; lost?: number;
    reason?: string;
    evidence?: string;
  }
  /** 反向滚轮段的分析；同一键在证据不全时仍是开关布尔值。 */
  export interface NavWheelAnalysis {
    dt: number; dy?: number | null; landingSt: number; appliedAt: number; appliedSt: number;
    moved: number; movedContent: number | null; finalSt: number; finalGap: number;
    drift: NavDrift;
  }
  /** 晚到出图段的分析；同一键在证据不全时仍是开关布尔值。 */
  export interface NavLateAnalysis {
    imgH400: number | null; imgH2000: number | null; mathH400: number | null; mathH2000: number | null;
    imgGrow: number; mathGrow: number; loaded2000: number | null; mathState2000: string | null;
  }
  /** analyzeJump 的判定结果：早期退路只带已得证据，量到的段才在结果里（其余成员缺省）。 */
  export interface NavAnalysis {
    target: string;
    inputKind: string;
    /** opts 里的开关原样带回；对应段真正量到时被该段的分析对象覆盖。 */
    wheel: boolean | NavWheelAnalysis;
    late: boolean | NavLateAnalysis;
    verdict: 'PASS' | 'FAIL' | 'INSUFFICIENT';
    /** 判定的缺陷（evidence 为空且 reasons 非空即 FAIL 的依据）。 */
    reasons: string[];
    /** 缺的证据。 */
    evidence: string[];
    input?: { t: number; type: string; x?: number; y?: number; target?: string; onMap: boolean; wall: number | null; landed?: NavLandedMark | null };
    frames?: { total: number; pre: number; post?: number; firstDelay?: number; gapBefore?: number | null; firstFrameTime?: number | null; unsampledBeforeFirst?: number };
    first?: {
      f: number; ft: number | null; dt: number; st: number; key: string; landed?: NavLandedMark | null;
      present: boolean; text: boolean; top: number | null; bottom: number | null; h: number | null;
      spacer: number; ch: number; sh: number; gap: number; gen: number; pre: number | null;
      coverage: (NavCoverageSample & { f?: number; t?: number }) | null;
      placeholderShare: number; blank: number | null;
      clean: boolean; inViewport: boolean;
    };
    anchor?: NavDrift;
    end?: { firstBottomDiff: number | null; maxAbsBottom: number | null; presentFrames: number; windowFrames: number; firstGap: number; maxGap: number; minGap: number; prosePaddingBottom: number | null };
    settle?: number | null;
    settleFromFirstToLast?: number | null;
    cadence?: { n: number; median: number; max: number } | null;
    /** 停手窗口结束时的视口覆盖采样；老记录没有。 */
    coverageEnd?: NavCoverageSample | null;
  }
  /** 一次跳转取证的判定；缺陷判 FAIL，无缺陷但证据不全判 INSUFFICIENT。 */
  export function analyzeJump(record: unknown, opts?: { target?: 'mid' | 'end' | 'late'; inputKind?: string; wheel?: boolean; late?: boolean; flushMode?: string }): NavAnalysis;
  /** 一组取证的汇总（各态计数、首帧空白、最大位移、末端底边差、帧节律）。 */
  export function summarizeJumps(items: ReadonlyArray<NavAnalysis | { analysis?: NavAnalysis }>): {
    n: number; pass: number; fail: number; insufficient: number;
    blankFirst: number; outsideViewport: number; coverageMissing: number; unsampled: number;
    maxDrift: number; maxEndBottomAbs: number; maxSettle: number;
    firstDelayMax: number; gapBeforeMax: number; reasons: Record<string, number>;
  };
}

/** tests/gates/run-impacted.mjs：改动文件 → 最小验证计划（纯函数部分）。 */
declare module '*/run-impacted.mjs' {
  export interface ImpactGateRun { id: string; label: string; script: string; args: string[]; env: Record<string, string> }
  export interface ImpactPlan {
    files: string[];
    domains: string[];
    runTypecheck: boolean; runVitest: boolean;
    vitestMode: 'none' | 'files' | 'related' | 'full';
    vitestTargets: string[];
    runCargoTest: boolean; runBuild: boolean; runLicenseCheck: boolean; runProvenanceTests: boolean; runLint: boolean;
    buildMode: 'none' | 'frontend-only' | 'fast-dev-rust';
    nativeGates: ImpactGateRun[];
    notes: string[];
    source: string; baseReference: string | null; historyMode: string;
    riskTier: 'None' | 'Direct' | 'Related' | 'Full';
    checks: string[]; skippedChecks: string[]; escalationReasons: string[];
    status: 'planned' | 'running' | 'passed' | 'failed' | 'blocked';
  }
  export const NAV_FAST_ENV: Readonly<Record<string, string>>;
  export const FULL_VITEST_FILES: ReadonlySet<string>;
  export const SCRIPT_TEST_FILES: readonly string[];
  export const DOMAIN_TARGETED_GATES: Readonly<Record<string, readonly string[]>>;
  export function formatNonWin32SkippedNativeGates(nativeGates: ReadonlyArray<ImpactGateRun>, platform?: NodeJS.Platform): string | null;
  /** 进隔离壳二进制或随包资源的原生输入（Rust 源码、随包资源清单）。 */
  export function isNativeBuildInput(file: string): boolean;
  /** 根据改动文件列表计算最小验证计划（纯函数，便于单测审计）。 */
  export function computeImpactPlan(rawFiles: ReadonlyArray<string>, options?: {
    fullUnit?: boolean;
    source?: string;
    baseReference?: string | null;
    historyMode?: string;
    /** 改动文件是否仍在磁盘上（命令行接磁盘判断；缺省不查）：被删除的门禁脚本不登记自检。 */
    fileExists?: (file: string) => boolean;
  }): ImpactPlan;
  /** 上次构建记下的原生输入与现在的是否一致（任一侧缺文件、散列不同都不一致；没有记录按不一致算）。 */
  export function nativeInputsChanged(built: ReadonlyMap<string, string> | null, current: ReadonlyMap<string, string> | null): boolean;
  /** 隔离壳处理方式：'none'（复用）| 'frontend-only'（热更前端）| 'rebuild'（重编 fast-dev 壳）。 */
  export function chooseBuildAction(plan: ImpactPlan, manifest: { mode?: string; status?: string; exe?: string } | null, opts: { nativeChanged: boolean; exeExists: boolean }): 'none' | 'frontend-only' | 'rebuild';
}

declare module '*/measure-md-cold-open.mjs' {
  export function observeGuardedOpen<C extends {
    send(method: string, params?: Record<string, unknown>): Promise<unknown>;
    close(): void;
  }>(gate: {
    INIT_OBSERVERS: string;
    waitTargets(timeout: number): Promise<{ id: string; webSocketDebuggerUrl: string }>;
    connectCDP(url: string): Promise<C>;
    waitFor(cdp: C, expression: string, timeout: number): Promise<unknown>;
  }, started: number): Promise<{ pageId: string; guardMs: number; firstColdOpenWallMs: number }>;
  export function compareColdOpens(pairs: ReadonlyArray<ReadonlyArray<unknown>>): {
    oldMs: number;
    newMs: number;
    dropPercent: number;
    guard?: { oldMs: number; newMs: number };
    guardedWall?: { oldMs: number; newMs: number; dropPercent: number };
    verdict: boolean;
    failures: string[];
  };
}
