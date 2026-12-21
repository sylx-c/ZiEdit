// 错误码 → 文案 的映射与插值逻辑：只依赖注入的取词回调，不反向 import i18n.ts（依赖方向
// i18n.ts → errors.ts，禁止回环）。语种相关分支经 bridge.lang() 判定，语种表按需动态加载。

export type BridgeLang = 'zh-CN' | 'en-US';

/** i18n.ts 注入的取词桥：t / tf / 当前语种。errors.ts 不感知词典的加载与回退细节。 */
export interface I18nTextBridge {
  t(key: string): string;
  tf(key: string, ...args: (string | number)[]): string;
  lang(): BridgeLang;
}

const PPTX_LIMIT_KEYS: Record<string, string> = {
  PACKAGE_LIMIT: 'pptx.limit.package',
  OOXML_PACKAGE_LIMIT: 'pptx.limit.package',
  PPTX_SLIDE_LIMIT: 'pptx.limit.slides',
  OOXML_XML_LIMIT: 'pptx.limit.page',
  OOXML_TEXT_LIMIT: 'pptx.limit.text',
  PPTX_MEDIA_LIMIT: 'pptx.limit.media',
  PPTX_MEDIA_INVALID: 'pptx.limit.mediaInvalid',
  PPTX_MEDIA_UNSUPPORTED: 'pptx.limit.mediaUnsupported',
  PPTX_BULLETS_LIMIT: 'pptx.limit.bullets',
  PPTX_TABLE_LIMIT: 'pptx.limit.table',
  PPTX_IMAGES_LIMIT: 'pptx.limit.images',
  PPTX_NOTES_LIMIT: 'pptx.limit.notes',
  PPTX_REL_IGNORED: 'pptx.limit.relIgnored',
  PPTX_OBJECT_PLACEHOLDER: 'pptx.objectPlaceholder',
};

/** 把幻灯片上限代码译成可读说明，并保留原代码供排障。
 *  括号跟随界面语言（中文全角、英文半角），避免同一条提示里全半角混排。 */
export function pptxLimitLabel(bridge: I18nTextBridge, code: string): string {
  const name = code.split(':')[0] ?? code;
  const key = PPTX_LIMIT_KEYS[name];
  if (!key) return code;
  const label = bridge.t(key);
  if (label === key || label === code) return code;
  return bridge.lang() === 'en-US' ? `${label} (${code})` : `${label}（${code}）`;
}

// 后端错误哨兵 → 人话。命令边界把错误序列化为可读字符串，其中「大写哨兵:明细」一类若直接展示，
// 等于把内部代号露给用户：这里换成当前语言的说明；未命中的消息原样返回（未知错误不丢信息）。
// 需要核对错误码的调用方请在展示前自行记录原始消息。
const BACKEND_LIMIT_KEYS: Record<string, string> = {
  OOXML_PACKAGE_LIMIT: 'backend.ooxmlPackageLimit',
  OOXML_TEXT_LIMIT: 'backend.ooxmlTextLimit',
  OOXML_XML_LIMIT: 'backend.ooxmlXmlLimit',
  OOXML_LINE_LIMIT: 'backend.ooxmlLineLimit',
  OOXML_ZIP_BOMB_LIMIT: 'backend.ooxmlZipBomb',
  XLSX_RECORD_LIMIT: 'backend.xlsxRecordLimit',
  XLSX_SHEET_LIMIT: 'backend.xlsxSheetLimit',
  XLSX_CELL_LIMIT: 'backend.xlsxCellLimit',
  XLSX_COLUMN_LIMIT: 'backend.xlsxColumnLimit',
  XLSX_ROW_LIMIT_OR_ORDER: 'backend.xlsxRowLimit',
  XLSX_DIFF_LIMIT: 'backend.xlsxDiffLimit',
  CMP_SEARCH_LINE_LIMIT: 'backend.cmpSearchLineLimit',
  CMP_DETAIL_LINE_LIMIT: 'backend.cmpDetailLineLimit',
};
const BACKEND_LIMIT_RE = new RegExp(
  `\\b(${Object.keys(BACKEND_LIMIT_KEYS).join('|')})(?![A-Z0-9_])(?::([^\\s]*))?`, 'g');
/** 整条消息匹配的规则：第 1 个捕获组是带进文案的明细（没有分组的规则不取明细）。 */
const BACKEND_MESSAGE_RULES: readonly (readonly [RegExp, string])[] = [
  [/^HISTORY_EXPIRED(?::.*)?$/, 'backend.historyExpired'],
  [/^HISTORY_CHANGED(?::.*)?$/, 'backend.historyChanged'],
  [/^PROTECTION_CONSENT_REQUIRED(?::.*)?$/, 'backend.protectionConsentRequired'],
  [/^PROTECTION_SETTINGS_CHANGED(?::.*)?$/, 'backend.protectionSettingsChanged'],
  [/^PROTECTION_FAILED(?::.*)?$/, 'backend.protectionFailed'],
  [/^PROTECTION_UNAVAILABLE(?::.*)?$/, 'backend.protectionUnavailable'],
  [/^PROTECTION_CLEANUP_FAILED(?::.*)?$/, 'backend.protectionCleanupFailed'],
  [/^PROTECTION_RECORD_FAILED(?::.*)?$/, 'backend.protectionRecordFailed'],
  [/^PROTECTION_REVIEW_REQUIRED(?::.*)?$/, 'backend.protectionReviewRequired'],
  [/^PROTECTION_REVIEW_BLOCKED(?::.*)?$/, 'backend.protectionReviewBlocked'],
  [/^PROTECTION_RETENTION_INVALID(?::.*)?$/, 'backend.protectionRetentionInvalid'],
  [/^BACKUP_NOT_OWNED(?::.*)?$/, 'backend.backupNotOwned'],
  [/^BACKUP_FAILED(?::.*)?$/, 'backend.backupFailed'],
  [/^WRITE_UNVERIFIED(?::.*)?$/, 'backend.writeUnverified'],
  [/^TEMP_CLEANUP_FAILED(?::.*)?$/, 'backend.cleanupFailed'],
  [/^SAME_FILE(?::.*)?$/, 'backend.sameFile'],
  [/^INVALID_WRITE_TARGET(?::.*)?$/, 'backend.invalidWriteTarget'],
  [/^UNSAFE_CREATE(?::.*)?$/, 'backend.unsafeCreate'],
  [/^CANCELLED$/, 'operation.cancelled'],
  [/^Unknown encoding: (.+)$/, 'backend.unknownEncoding'],
  [/^Unsupported encoding: (.+)$/, 'backend.unsupportedEncoding'],
  [/^UNMAPPABLE:(.+)$/, 'backend.unmappableAs'],
  [/^Characters cannot be written back in this encoding$/, 'backend.unmappable'],
  [/^CSV_UNMAPPABLE:/, 'backend.csvUnmappable'],
  [/^CSV_UTF32_PATCH$/, 'backend.csvUtf32Patch'],
  [/^LOSSY_DECODE_SAVE:/, 'backend.lossyDecodeSave'],
  [/^CSV_EDIT_DISABLED$/, 'backend.csvEditDisabled'],
  [/^CSV_PENDING_INPUT$/, 'csv.pendingInput'],
  [/^CMP_SEARCH_NEEDLE$/, 'backend.cmpSearchNeedle'],
  [/^Regex error:\s*([\s\S]+)$/, 'backend.regexError'],
  [/^E6011:vault-locked$/, 'ih.E6011Locked'],
];

/** 其它后端哨兵 → 人话：目录边界（自定义快照 / 备份目录）、离线导出与文档读取失败。文案带 {0} 的把
 *  哨兵后的明细带进去（如写入失败原因），不带的直接换成说明（内部细节不透给用户）。 */
const BACKEND_SENTINEL_KEYS: Record<string, string> = {
  DOC_OPEN: 'backend.docOpen',
  XLSX_OPEN: 'backend.xlsxOpen',
  DIR_FORBIDDEN_ROOT: 'backend.dirForbiddenRoot',
  DIR_FORBIDDEN_SYSTEM: 'backend.dirForbiddenSystem',
  DIR_NOT_DIRECTORY: 'backend.dirNotDirectory',
  EXPORT_BUSY: 'backend.exportBusy',
  EXPORT_TIMEOUT: 'backend.exportTimeout',
  EXPORT_PATH_INVALID: 'backend.exportPathInvalid',
  EXPORT_IO: 'backend.exportIo',
  EXPORT_PRINT_UNAVAILABLE: 'backend.exportPrintUnavailable',
};
const BACKEND_SENTINEL_RE = new RegExp(
  `\\b(${Object.keys(BACKEND_SENTINEL_KEYS).join('|')})(?![A-Z0-9_])(?::([^\\n]*))?`, 'g');
/** 图床通道错误码（E6xxx）→ 文案；整条消息形态为 `E6xxx` 或 `E6xxx:明细`，明细按「首个冒号前 / 其后」拆成两个占位。 */
const S3_ERROR_KEYS: Record<string, string> = {
  E6001: 'ih.E6001', E6002: 'ih.E6002', E6003: 'ih.E6003', E6004: 'ih.E6004', E6005: 'ih.E6005', E6006: 'ih.E6006',
  E6007: 'ih.E6007', E6008: 'ih.E6008', E6009: 'ih.E6009', E6010: 'ih.E6010', E6011: 'ih.E6011',
};
const S3_ERROR_RE = /^E(60\d{2})(?::\s*([\s\S]*))?$/;

/** 把后端返回的错误串里的大写哨兵与编码写回错误换成人话（哨兵夹在句中时只替换哨兵本身）；
 *  未命中的消息原样返回。 */
export function humanizeBackendError(bridge: I18nTextBridge, message: string): string {
  // 清理告警可跟在主错误后。分开翻译，避免多出的一行破坏主错误的整串匹配。
  const cleanup = '\nTEMP_CLEANUP_FAILED';
  if (message.endsWith(cleanup)) {
    return `${translateError(bridge, message.slice(0, -cleanup.length))}\n${bridge.t('backend.cleanupFailed')}`;
  }
  return translateError(bridge, message);
}

/** 已检查的部分没有命中，不代表整个范围没有结果。 */
export function resultLabelKey(count: number, complete: boolean, limited: boolean): string {
  if (limited) return 'operation.limited';
  if (!complete) return 'fif.incomplete';
  return count === 0 ? 'fif.noResult' : 'operation.results';
}

function translateError(bridge: I18nTextBridge, message: string): string {
  const text = message.replace(BACKEND_LIMIT_RE, (_match, name: string, detail?: string) => {
    const key = detail ? BACKEND_LIMIT_KEYS[name] : 'backend.limitGeneric';
    return bridge.tf(key ?? 'backend.limitGeneric', detail ?? '');
  });
  const sentinels = text.replace(BACKEND_SENTINEL_RE, (_match, name: string, detail?: string) => {
    const key = BACKEND_SENTINEL_KEYS[name];
    return /\{0\}/.test(bridge.t(key)) ? bridge.tf(key, detail ?? '') : bridge.t(key);
  });
  const rule = BACKEND_MESSAGE_RULES.find(([pattern]) => pattern.test(sentinels));
  if (rule) return bridge.tf(rule[1], rule[0].exec(sentinels)?.[1] ?? '');
  const s3 = S3_ERROR_RE.exec(sentinels);
  if (!s3) return sentinels;
  const key = S3_ERROR_KEYS[`E${s3[1]}`];
  if (!key) return sentinels;
  const label = bridge.t(key);
  const detail = (s3[2] ?? '').trim();
  if (/\{1\}/.test(label)) {
    const cut = detail.indexOf(':');
    return bridge.tf(key, cut < 0 ? detail : detail.slice(0, cut), cut < 0 ? '' : detail.slice(cut + 1));
  }
  return /\{0\}/.test(label) ? bridge.tf(key, detail) : label;
}

// 公式 / 图表渲染失败 → 人话。渲染链路（含后台线程）只产出稳定的错误码（可带「: 明细」），
// 展示时在这里按当前语言映射；渲染器自己给出的原因（MathJax / Mermaid 的消息）作为明细附在后面。
const RENDER_ERROR_KEYS: Record<string, string> = {
  RENDER_LOCAL_ONLY: 'md.renderErr.localOnly',
  RENDER_MATH_ASSET_FAILED: 'md.renderErr.mathAsset',
  RENDER_DIAGRAM_ASSET_FAILED: 'md.renderErr.diagramAsset',
  MATH_SYNTAX: 'md.renderErr.syntax',
  MATH_PARSE_FAILED: 'md.renderErr.parse',
  MERMAID_UNSUPPORTED: 'md.renderErr.diagramUnsupported',
  RENDER_SOURCE_TOO_LARGE: 'md.renderErr.tooLarge',
  RENDER_EMPTY_RESULT: 'md.renderErr.empty',
  RENDER_TIMEOUT: 'md.renderErr.timeout',
  MATH_METRICS_MISSING: 'md.renderErr.metrics',
  MATH_SOURCE_TOO_LONG: 'md.renderErr.sourceTooLong',
  MATH_ASSET_FORBIDDEN: 'md.renderErr.workerForbidden',
  MATH_WIDTH_RETRY: 'md.renderErr.widthRetry',
  MATH_WORKER_TIMEOUT: 'md.renderErr.workerTimeout',
  MATH_WORKER_NOT_READY: 'md.renderErr.workerNotReady',
  MATH_NO_WORKER: 'md.renderErr.noWorker',
  MATH_WORKER_LOAD_FAILED: 'md.renderErr.workerLoad',
  MATH_WORKER_MESSAGE: 'md.renderErr.workerMessage',
};
const RENDER_ERROR_RE = /^([A-Z][A-Z0-9_]+)(?::\s*([\s\S]*))?$/;

/** 渲染失败说明：`kind` 决定前缀（公式 / 图表），`error` 是渲染链路给出的错误码或原因。 */
export function renderErrorText(bridge: I18nTextBridge, kind: 'math' | 'diagram', error: string): string {
  const label = bridge.t(kind === 'math' ? 'md.renderError.math' : 'md.renderError.diagram');
  const match = RENDER_ERROR_RE.exec(error);
  const key = match ? RENDER_ERROR_KEYS[match[1]!] : undefined;
  if (!key) return label + humanizeBackendError(bridge, error);
  const detail = match![2];
  if (!detail) return label + bridge.t(key);
  // 明细是数量一类的参数时进占位符，否则作为「原因明细」附在后面
  if (/\{0\}/.test(bridge.t(key))) return label + bridge.tf(key, detail);
  const en = bridge.lang() === 'en-US';
  return label + `${bridge.t(key)}${en ? ' (' : '（'}${detail}${en ? ')' : '）'}`;
}

// 错误码表：err.* 文案注入稳定代码前缀，便于对照文档排障。
// 分段：E1xxx 文件读写、E2xxx 编辑保存、E3xxx 查找替换、E4xxx 格式化、E5xxx 对话框/其他
const ERR_CODES: Record<string, string> = {
  'err.openFail': 'E1001',
  'err.readFail': 'E1002',
  'err.saveFail': 'E1003',
  'err.saveAsFail': 'E1004',
  'err.createFail': 'E1005',
  'err.renameFail': 'E1006',
  'err.renameMissing': 'E1006',
  'err.trashFail': 'E1007',
  'err.nlSaveFail': 'E1008',
  'err.openUrlFail': 'E1009',
  'err.openLogDirFail': 'E1010',
  'err.settingsSaveFail': 'E1011',
  'err.findFail': 'E3001',
  'err.formatFail': 'E4001',
  'err.missingEl': 'E5001',
};

/** tf 的收尾一步：err.* 键自动带错误码前缀「[E1003] 保存失败：…」（无码的 err 键不加前缀） */
export function withErrCode(key: string, text: string): string {
  const code = ERR_CODES[key];
  return code ? `[${code}] ${text}` : text;
}
