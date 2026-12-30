/** 前后端统一错误边界解析：严格行首锚定解析协议码，绝不按路径或正文子串误判。 */
export interface AppError {
  code: string;
  message: string;
  detail?: string;
  path?: string;
  diagnostic: unknown;
}

const KNOWN_ERROR_CODES = new Set([
  'EXISTS',
  'NOT_FOUND',
  'TOO_LARGE',
  'INDEXING',
  'EXTERNAL_CHANGED',
  'UNMAPPABLE',
  'LINE_WINDOW_TOO_LARGE',
  'SESSION_UNREADABLE',
  'PROTECTION_CONSENT_REQUIRED',
  'PROTECTION_REVIEW_REQUIRED',
  'REVERT_CONFLICT_REVIEW_REQUIRED',
  'PREVIEW_EXPIRED',
  'CSV_PROJECTION_STALE',
  'S3_FORBIDDEN_PRIVATE_IP',
  'KEYCHAIN_LOCKED',
  'SYSTEM_PATH_FORBIDDEN',
  'INVALID_FILENAME_PREFIX',
  'SYMLINK_TARGET_REJECTED',
  'EXPORT_REVIEW_EXPIRED',
  'EXPORT_BUSY',
  'EXPORT_TIMEOUT',
  'EXPORT_PATH_INVALID',
  'EXPORT_IO',
  'EXPORT_PRINT_UNAVAILABLE',
  'CLIPBOARD_UNAVAILABLE',
  'DIR_FORBIDDEN_ROOT',
  'DIR_FORBIDDEN_SYSTEM',
  'DIR_NOT_DIRECTORY',
  'SAME_FILE',
  'WRITE_UNVERIFIED',
  'CANCELLED',
  'MERGE_DUPLICATE_PART',
  'DISK_FULL',
]);

export function parseError(error: unknown): AppError {
  const object = error !== null && typeof error === 'object' ? (error as Record<string, unknown>) : undefined;
  const message = error instanceof Error ? error.message
    : typeof error === 'string' ? error
    : typeof object?.message === 'string' ? object.message
    : (() => { try { return JSON.stringify(error) ?? String(error); } catch { return String(error); } })();

  let code = 'UNKNOWN';
  let detail: string | undefined;

  if (typeof object?.code === 'string' && object.code.length > 0) {
    code = object.code;
    if (typeof object.detail === 'string') detail = object.detail;
  } else {
    // 1. 显式方括号行首协议码：`[CODE]` 或 `[CODE] detail` 或 `[E6001] detail`
    const bracketed = /^\[([A-Z][A-Z0-9_]{2,}|E\d{4})\](?:(?::|\s)+([\s\S]*))?$/.exec(message);
    if (bracketed) {
      code = bracketed[1];
      detail = bracketed[2]?.trim() || undefined;
    } else {
      // 2. 既有无括号行首白名单协议码（含 `CODE`、`CODE: detail`、`CODE detail`）
      const headToken = /^([A-Z][A-Z0-9_]{2,})(?:(?::|\s)+([\s\S]*))?$/.exec(message);
      if (headToken && KNOWN_ERROR_CODES.has(headToken[1])) {
        code = headToken[1];
        detail = headToken[2]?.trim() || undefined;
      } else {
        // 3. 既有 E#### 编号错误码（如 E6001:bucket）
        const numbered = /^(E\d{4})(?:(?::|\s)+([\s\S]*))?$/.exec(message);
        if (numbered) {
          code = numbered[1];
          detail = numbered[2]?.trim() || undefined;
        }
      }
    }
  }

  const path = typeof object?.path === 'string' ? object.path : undefined;
  return {
    code,
    message,
    ...(detail !== undefined ? { detail } : {}),
    ...(path !== undefined ? { path } : {}),
    diagnostic: error,
  };
}
