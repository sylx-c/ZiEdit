// 媒体、剪贴板、受控本地资源（zasset）与图床 IPC 封装（由 src/common/ipc.ts 统一重导出）
import { invoke } from '@tauri-apps/api/core';

export interface ClipboardImageWriteResult {
  width: number;
  height: number;
  format: string;
  flattened: boolean;
}

/** 与后端 `ClipboardImageData` 的序列化载荷一致（原始 RGBA 像素，Base64）。 */
export interface ClipboardImageReadResult {
  width: number;
  height: number;
  rgba_b64: string;
}

export const clipboardWriteImage = (path: string) =>
  invoke<ClipboardImageWriteResult>('clipboard_write_image', { path });

export const clipboardReadImage = () =>
  invoke<ClipboardImageReadResult | null>('clipboard_read_image');

export const defaultImageDir = () =>
  invoke<string>('default_image_dir');

export const imageProbe = (path: string): Promise<{ width: number; height: number; format: string } | null> =>
  invoke<{ width: number; height: number; format: string } | null>('image_probe', { path }).catch(() => null);

export const inspectAssets = (baseDir: string, paths: string[]) =>
  invoke<{
    items: Array<{ path: string; state: string; bytes: number; resolvedIdentity?: string | null; insideBase: boolean }>;
    uniqueCount: number;
    totalBytes: number;
  }>('inspect_assets', { baseDir, paths });

/** 本地字体导入：读字体文件返回 base64（Rust 侧 32MB 上限） */
export const fontRead = (path: string) => invoke<string>('font_read', { path });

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
  /** 系统钥匙串处于锁定状态（macOS / Linux）：凭据读不到，界面须提示解锁钥匙串，不降级为 memory-only */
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
