// markdown-view —— S3 兼容对象存储预设模板、最小权限策略示例与自有图床地址判定
//（纯离线逻辑，零网络、零账号绑定）。
// 模板只提供端点形态占位、默认区域、寻址风格与明文豁免建议，不决定请求协议；实际端点和凭据全由用户填写，
// 由后端按已保存配置独立校验。策略示例仅授权单桶单前缀的 PutObject / GetObject，避免用户误用主账号密钥。
// 本模块不引编辑器核心，壳层可在首屏静态引用地址判定而不拖入 CodeMirror / ProseMirror。
import type { Settings } from '../common/ipc';
export type S3ProviderPresetId = 'custom' | 'minio' | 'r2' | 'oss' | 's3' | 'cos';

export interface S3ProviderTemplate {
  id: S3ProviderPresetId;
  /** i18n key（弹窗下拉与设置摘要共用） */
  labelKey: string;
  /** 端点输入框占位示例（不含任何账号信息） */
  endpointPlaceholder: string;
  defaultRegion: string;
  defaultAddressStyle: 'path' | 'virtual-host';
  allowInsecureDefault: boolean;
  /** 最小权限 IAM 策略示例生成器（按当前 bucket / prefix 代入） */
  policyExample: (bucket: string, prefix: string) => string;
}

/** 归一化桶名与前缀：前缀去首尾斜杠；为空时用占位符，保证策略始终可读可复制。 */
function policyResource(bucket: string, prefix: string): string {
  const b = bucket.trim() || '<bucket>';
  const p = prefix.trim().replace(/^\/+|\/+$/g, '');
  return p ? `arn:aws:s3:::${b}/${p}/*` : `arn:aws:s3:::${b}/*`;
}

/** 单桶单前缀最小权限策略：只允许写入与读取对象，不含列举、删除、改桶策略等权限。 */
function leastPrivilegePolicy(bucket: string, prefix: string): string {
  return JSON.stringify({
    Version: '2012-10-17',
    Statement: [{
      Sid: 'ZiEditImageHost',
      Effect: 'Allow',
      Action: ['s3:PutObject', 's3:GetObject'],
      Resource: policyResource(bucket, prefix),
    }],
  }, null, 2);
}

/**
 * 自有图床地址判定：图床已启用、已配置公网基址，且 src 与基址同 scheme + host + port 并落在归一化基址路径之下。
 * 用于关闭「加载外部远程图片」时豁免自有图床图片（其余外链照旧拦截），取图统一走 s3_get_image 本地缓存。
 */
export function isOwnedImageHostUrl(src: string, settings: Settings): boolean {
  if (settings.imageHostEnabled !== true) return false;
  const base = typeof settings.publicBaseUrl === 'string' ? settings.publicBaseUrl.trim() : '';
  if (!base) return false;
  let target: URL;
  let root: URL;
  try {
    target = new URL(src);
    root = new URL(base);
  } catch {
    return false;
  }
  if (target.protocol !== 'https:' && target.protocol !== 'http:') return false;
  if (target.protocol !== root.protocol || target.host !== root.host) return false;
  const basePath = `${root.pathname.replace(/\/+$/, '')}/`;
  return target.pathname.startsWith(basePath);
}

export const S3_PROVIDER_PRESETS: readonly S3ProviderTemplate[] = [
  {
    id: 'minio',
    labelKey: 'ih.presetMinio',
    endpointPlaceholder: 'https://minio.example.com:9000',
    defaultRegion: 'us-east-1',
    defaultAddressStyle: 'path',
    allowInsecureDefault: true,
    policyExample: leastPrivilegePolicy,
  },
  {
    id: 'r2',
    labelKey: 'ih.presetR2',
    endpointPlaceholder: 'https://<account-id>.r2.cloudflarestorage.com',
    defaultRegion: 'auto',
    defaultAddressStyle: 'path',
    allowInsecureDefault: false,
    policyExample: leastPrivilegePolicy,
  },
  {
    id: 'oss',
    labelKey: 'ih.presetOss',
    endpointPlaceholder: 'https://oss-cn-hangzhou.aliyuncs.com',
    defaultRegion: 'oss-cn-hangzhou',
    defaultAddressStyle: 'virtual-host',
    allowInsecureDefault: false,
    policyExample: leastPrivilegePolicy,
  },
  {
    id: 's3',
    labelKey: 'ih.presetS3',
    endpointPlaceholder: 'https://s3.us-east-1.amazonaws.com',
    defaultRegion: 'us-east-1',
    defaultAddressStyle: 'virtual-host',
    allowInsecureDefault: false,
    policyExample: leastPrivilegePolicy,
  },
  {
    id: 'cos',
    labelKey: 'ih.presetCos',
    endpointPlaceholder: 'https://cos.ap-guangzhou.myqcloud.com',
    defaultRegion: 'ap-guangzhou',
    defaultAddressStyle: 'virtual-host',
    allowInsecureDefault: false,
    policyExample: leastPrivilegePolicy,
  },
  {
    id: 'custom',
    labelKey: 'ih.presetCustom',
    endpointPlaceholder: 'https://s3.example.com',
    defaultRegion: 'us-east-1',
    defaultAddressStyle: 'path',
    allowInsecureDefault: false,
    policyExample: leastPrivilegePolicy,
  },
];

const BY_ID = new Map(S3_PROVIDER_PRESETS.map(p => [p.id, p]));

/** 按 id 取预设；未知 id 回退自定义模板（旧配置的未知值不阻断弹窗）。 */
export function findPreset(id: string | undefined): S3ProviderTemplate {
  return (id && BY_ID.get(id as S3ProviderPresetId)) || BY_ID.get('custom')!;
}
