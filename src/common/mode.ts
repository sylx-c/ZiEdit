// mode —— 视图模式裁决纯函数（编辑能力与 Markdown 三形态；历史 split 会话值在 sanitize 里迁回源码）。
// 一个真相源：默认模式由 settings + 文件元数据推出；modeMap 只记用户显式选择。
// 「查看/编辑」双模式已废止：≤10MB 文本（含磁盘只读）恒进编辑面（EditView/CM6），
// >10MB 走流式查看面（TextView）；只读偏好由视图约束处理。
// 纯函数无 DOM / IPC 依赖，便于单测（src/common/mode.test.ts）。

/** 视图模式（与 app 内 ViewMode 同形；收口于此避免循环依赖） */
export type ViewMode = 'view' | 'md' | 'edit' | 'wysiwyg' | 'csv';

/** Markdown 默认打开形态：渲染预览（严格只读）/ 即时渲染 / 源码视图。 */
export type MdDefaultMode = 'preview' | 'ir' | 'source';

/** 文件元数据（裁决入参；由 openFile / fileSizes 等既有来源填充） */
export interface ModeMeta {
  language: string | null;
  /** 草稿伪标签（draft://）：恒可编辑 */
  isDraft: boolean;
  /** 磁盘只读时缓冲内仍可编辑、另存副本，但不可写回原件。 */
  readonly: boolean;
  /** 字节数（> EDIT_LIMIT 走流式查看面） */
  size: number;
}

export interface ModeSettings {
  /** 已有 Markdown 文件的默认打开形态；未设置即渲染预览。 */
  mdDefaultMode?: MdDefaultMode;
}

/** 编辑缓冲上限（字节；与 app 的 EDIT_LIMIT 同值，收口于此） */
export const EDIT_LIMIT = 10 * 1024 * 1024;
/** 表格索引上限与后端 CSV_INDEX_LIMIT 一致。表格可读不代表可编辑。 */
export const CSV_TABLE_LIMIT = 256 * 1024 * 1024;
/** 两种渲染模式共享同一个原始字节上限（恰好允许，多 1 个字节拒绝；菜单、会话恢复与实际挂载三处同源）。
 *  曾因统一 ProseMirror 内核把整篇文档放进 DOM（结构密集的大文档在挂载与形态切换时产生数秒长任务）
 *  由 4 MiB 下调为 512 KiB，后恢复为 4 MiB：阅读面改为按视口窗口呈现（视口外只留等高占位），
 *  公式在后台线程排版，两种形态的呈现开销都与可见区域成正比，不再随文档体量增长。超过上限的文件只用源码模式
 *  （CodeMirror 虚拟化）。 */
export const WYSIWYG_LIMIT = 4 * 1024 * 1024;

/** 草稿和不超过 10 MiB 的文本可进源码编辑面。磁盘只读不影响编辑缓冲与恢复快照。 */
export function editableFile(meta: ModeMeta): boolean {
  if (meta.isDraft) return true;
  return meta.size <= EDIT_LIMIT;
}

/** 是否可进渲染面（Markdown 且 ≤4MB——只读 .md 同权：所有形态都在编辑缓冲内承载，只读不再是独立闸；
 *  保存侧 E1003 口径统一兜底） */
export function wysiwygEligibleFile(meta: ModeMeta): boolean {
  return meta.language === 'Markdown' && meta.size <= WYSIWYG_LIMIT;
}

/** 未知大小可暂显示入口，挂载前再查实际文件大小。 */
export function menuWysiwygEligible(language: string | null, size: number | undefined): boolean {
  return language === 'Markdown' && (size ?? 0) <= WYSIWYG_LIMIT;
}

function isDelimitedFile(meta: ModeMeta): boolean {
  return !meta.isDraft && (meta.language === 'CSV' || meta.language === 'TSV');
}

function tableEligibleFile(meta: ModeMeta): boolean {
  return isDelimitedFile(meta) && meta.size <= CSV_TABLE_LIMIT;
}

/** 仅供真实文本类文件与草稿。只读文件可在内存编辑，标签锁、全局锁与渲染预览只允许另存。 */
export function modeAccess(meta: ModeMeta, mode: ViewMode, locked = false) {
  const tableAvailable = tableEligibleFile(meta);
  const sourceAvailable = editableFile(meta);
  const rendered = mode === 'md' || mode === 'wysiwyg';
  let editReasonKey: string | undefined;
  if (isDelimitedFile(meta) && !tableAvailable) editReasonKey = 'csv.tooLarge';
  else if (!sourceAvailable) editReasonKey = isDelimitedFile(meta) ? 'csv.editTooLarge' : 'action.tooLarge';
  else if (rendered && meta.language === 'Markdown' && !wysiwygEligibleFile(meta)) editReasonKey = 'msg.mdIrTooLarge';
  else if (locked || mode === 'view' || mode === 'md' || (mode === 'csv' && !tableAvailable)
    || (rendered && meta.language !== 'Markdown')) editReasonKey = 'action.readOnly';
  const canEdit = !editReasonKey;
  return {
    tableAvailable, sourceAvailable, canEdit, editReasonKey,
    canSaveAs: sourceAvailable, canWriteBack: canEdit && !meta.readonly && !meta.isDraft,
  };
}

/** 行批处理适用矩阵：Markdown 与结构化格式（JSON/XML/CSV/TSV）不启用
 *  ——排序/去重/删空行会破坏文档结构、对象键序与表头。注册表 enabled 与右键菜单共用的唯一判决。 */
export function lineBatchAllowed(language: string | null): boolean {
  switch (language) {
    case 'Markdown':
    case 'JSON':
    case 'XML':
    case 'CSV':
    case 'TSV':
      return false;
    default:
      return true;
  }
}

/**
 * 没有明确选择时的默认形态：已有的 Markdown 文件以渲染预览打开（严格只读，先读后写），
 * 普通文本默认打开源码。体量超过渲染上限的 Markdown 照旧落到源码 / 流式查看面。
 */
export function defaultModeFor(meta: ModeMeta, settings: ModeSettings): ViewMode {
  if (meta.isDraft && meta.language !== 'Markdown') return 'edit';
  if (tableEligibleFile(meta)) return 'csv';
  if (wysiwygEligibleFile(meta)) {
    if (settings.mdDefaultMode === 'source') return 'edit';
    return settings.mdDefaultMode === 'ir' ? 'wysiwyg' : 'md';
  }
  return editableFile(meta) ? 'edit' : 'view';
}

const MD_DEFAULT_MODES: readonly MdDefaultMode[] = ['preview', 'ir', 'source'];

/** 默认打开形态的规范读取：缺失或历史非法值（如已废弃的 split）回落渲染预览。 */
export function normalizeMdDefaultMode(value: unknown): MdDefaultMode {
  return MD_DEFAULT_MODES.includes(value as MdDefaultMode) ? (value as MdDefaultMode) : 'preview';
}

/** 旧配置迁移的结果：settings 只含两条偏好及其迁移标记（结构上与 Settings 对应字段子集兼容），由调用方并入完整设置。 */
export interface LegacySettingsMigration {
  settings: {
    mdDefaultMode?: MdDefaultMode;
    mdDefaultModeMigrated?: boolean;
  };
  shouldPersist: boolean;
}

/**
 * 旧偏好的一次性迁移（幂等、无副作用）。
 * 早期版本把出厂默认的「源码」当成用户选择写进了设置文件——
 * 没有迁移标记的非空配置一律回正为渲染预览，并由调用方落盘一次、随之写入标记；
 * 标记存在之后就永久尊重用户保存的选择，绝不再覆盖。
 * - 全新安装（空配置）：只在内存里生效，不为此专门写盘；首次保存设置时由设置面板写入标记。
 * - 已带标记但值非法：规范为默认值并落盘，清掉坏值。
 */
export function migrateLegacySettings(raw: Record<string, unknown>): LegacySettingsMigration {
  if (!raw || Object.keys(raw).length === 0) {
    return {
      settings: { mdDefaultMode: 'preview', mdDefaultModeMigrated: true },
      shouldPersist: false,
    };
  }
  const mode = normalizeMdDefaultMode(raw.mdDefaultMode);
  const modeMigrated = raw.mdDefaultModeMigrated === true;
  const shouldPersist = !modeMigrated || mode !== raw.mdDefaultMode;
  return {
    settings: {
      mdDefaultMode: modeMigrated ? mode : 'preview',
      mdDefaultModeMigrated: true,
    },
    shouldPersist,
  };
}

export function sanitize(request: unknown, meta: ModeMeta): ViewMode | null {
  const mode = request === 'split' && meta.language === 'Markdown' ? 'edit' : request;
  if (meta.isDraft && meta.language !== 'Markdown') return mode === 'edit' ? 'edit' : null;
  if (mode === 'edit') return editableFile(meta) ? 'edit' : null;
  if (mode === 'md' || mode === 'wysiwyg') {
    if (meta.language !== 'Markdown') return null;
    return wysiwygEligibleFile(meta) ? mode : editableFile(meta) ? 'edit' : 'view';
  }
  if (mode === 'csv') return isDelimitedFile(meta) ? tableEligibleFile(meta) ? 'csv' : 'view' : null;
  if (mode === 'view') return meta.isDraft ? null : mode;
  return null;
}

/** 打开、显式切换和恢复共用。原来在源码面的 CSV 增大后仍看源码，不切回默认表格。 */
export function resolveMode(meta: ModeMeta, settings: ModeSettings, request?: unknown): ViewMode {
  if (request === 'edit' && !editableFile(meta)) return 'view';
  return sanitize(request, meta) ?? defaultModeFor(meta, settings);
}
