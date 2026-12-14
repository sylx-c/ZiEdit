// markdown-view —— S3 兼容对象存储预设模板、最小权限策略示例与自有图床地址判定
//（纯离线逻辑，零网络、零账号绑定）。
// 模板只提供端点形态占位、默认区域、寻址风格与明文豁免建议，不决定请求协议；实际端点和凭据全由用户填写，
// 由后端按已保存配置独立校验。策略示例按各家官方文档的最小权限写法给出：只授权单桶（列举 / 读桶信息）
// 与单前缀对象的写入与读取，避免用户误用主账号密钥。
// 本模块不引编辑器核心，壳层可在首屏静态引用地址判定而不拖入 CodeMirror / ProseMirror。
import type { Settings } from '../common/ipc';
export type S3ProviderPresetId = 's3' | 'oss' | 'cos' | 'r2' | 'minio' | 'custom';

/** 策略示例的代入参数：桶名、对象前缀与区域（腾讯云 CAM 的资源六段式里带区域与 APPID）。 */
export interface S3PolicyContext {
  bucket: string;
  prefix: string;
  region: string;
}

export interface S3ProviderTemplate {
  id: S3ProviderPresetId;
  /** i18n key（弹窗下拉与设置摘要共用） */
  labelKey: string;
  /** 端点输入框占位示例（不含任何账号信息） */
  endpointPlaceholder: string;
  /** 桶名输入框占位（带该服务商的命名要点，例如腾讯云的桶名须含 APPID 后缀） */
  bucketPlaceholder: string;
  /** 公网基址输入框占位示例 */
  publicBasePlaceholder: string;
  defaultRegion: string;
  defaultAddressStyle: 'path' | 'virtual-host';
  allowInsecureDefault: boolean;
  /** 端点 / 桶名 / 公网基址的填写要点（i18n key，随预设切换） */
  hintKey: string;
  /** 最小权限策略示例（按当前桶 / 前缀 / 区域代入）；没有 JSON 策略的服务商（R2 用控制台 Token）不提供 */
  policyExample?: (ctx: S3PolicyContext) => string;
}

const cleanPrefix = (prefix: string): string => prefix.trim().replace(/^[/\\]+|[/\\]+$/g, '');

/** AWS / MinIO / 通用 S3：桶级列举 + 对象前缀读写。没有列举权限时，部分网关对带前缀的写入直接回 403。 */
function iamPolicy({ bucket, prefix }: S3PolicyContext): string {
  const b = bucket.trim() || '<bucket>';
  const p = cleanPrefix(prefix);
  return JSON.stringify({
    Version: '2012-10-17',
    Statement: [
      { Sid: 'ZiEditListBucket', Effect: 'Allow', Action: 's3:ListBucket', Resource: `arn:aws:s3:::${b}` },
      {
        Sid: 'ZiEditImageHost',
        Effect: 'Allow',
        Action: ['s3:PutObject', 's3:GetObject'],
        Resource: p ? `arn:aws:s3:::${b}/${p}/*` : `arn:aws:s3:::${b}/*`,
      },
    ],
  }, null, 2);
}

/** 阿里云 OSS 的 S3 兼容接口走 RAM 策略：资源前缀是 acs:oss，动作名是 oss:*。 */
function ramPolicy({ bucket, prefix }: S3PolicyContext): string {
  const b = bucket.trim() || '<bucket>';
  const p = cleanPrefix(prefix);
  return JSON.stringify({
    Version: '1',
    Statement: [
      { Effect: 'Allow', Action: ['oss:GetBucketInfo', 'oss:ListObjects'], Resource: `acs:oss:*:*:${b}` },
      {
        Effect: 'Allow',
        Action: ['oss:PutObject', 'oss:GetObject'],
        Resource: p ? `acs:oss:*:*:${b}/${p}/*` : `acs:oss:*:*:${b}/*`,
      },
    ],
  }, null, 2);
}

/** 腾讯云 COS 走 CAM 策略 2.0：资源六段式 qcs::cos:<区域>:uid/<APPID>:<桶>，APPID 取桶名后缀。 */
function camPolicy({ bucket, prefix, region }: S3PolicyContext): string {
  const b = bucket.trim() || '<bucket>';
  const appid = /-(\d+)$/.exec(b)?.[1] ?? '<appid>';
  const base = `qcs::cos:${region.trim() || '<region>'}:uid/${appid}:${b}`;
  const p = cleanPrefix(prefix);
  return JSON.stringify({
    version: '2.0',
    statement: [
      { effect: 'allow', action: ['name/cos:HeadBucket'], resource: base },
      {
        effect: 'allow',
        action: ['name/cos:PutObject', 'name/cos:GetObject'],
        resource: p ? `${base}/${p}/*` : `${base}/*`,
      },
    ],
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

/** 五家官方 S3 兼容服务 + 自定义；下拉顺序即此数组顺序。 */
export const S3_PROVIDER_PRESETS: readonly S3ProviderTemplate[] = [
  {
    id: 's3',
    labelKey: 'ih.presetS3',
    endpointPlaceholder: 'https://s3.us-east-1.amazonaws.com',
    bucketPlaceholder: 'my-bucket',
    publicBasePlaceholder: 'https://cdn.example.com',
    defaultRegion: 'us-east-1',
    defaultAddressStyle: 'virtual-host',
    allowInsecureDefault: false,
    hintKey: 'ih.hintS3',
    policyExample: iamPolicy,
  },
  {
    id: 'oss',
    labelKey: 'ih.presetOss',
    endpointPlaceholder: 'https://s3.oss-cn-hangzhou.aliyuncs.com',
    bucketPlaceholder: 'my-bucket',
    publicBasePlaceholder: 'https://img.example.com',
    defaultRegion: 'cn-hangzhou',
    defaultAddressStyle: 'virtual-host',
    allowInsecureDefault: false,
    hintKey: 'ih.hintOss',
    policyExample: ramPolicy,
  },
  {
    id: 'cos',
    labelKey: 'ih.presetCos',
    endpointPlaceholder: 'https://cos.ap-guangzhou.myqcloud.com',
    bucketPlaceholder: 'mybucket-1250000000',
    publicBasePlaceholder: 'https://cdn.example.com',
    defaultRegion: 'ap-guangzhou',
    defaultAddressStyle: 'virtual-host',
    allowInsecureDefault: false,
    hintKey: 'ih.hintCos',
    policyExample: camPolicy,
  },
  {
    id: 'r2',
    labelKey: 'ih.presetR2',
    endpointPlaceholder: 'https://<account-id>.r2.cloudflarestorage.com',
    bucketPlaceholder: 'my-bucket',
    publicBasePlaceholder: 'https://pub-<id>.r2.dev',
    defaultRegion: 'auto',
    defaultAddressStyle: 'path',
    allowInsecureDefault: false,
    hintKey: 'ih.hintR2',
  },
  {
    id: 'minio',
    labelKey: 'ih.presetMinio',
    endpointPlaceholder: 'https://minio.example.com:9000',
    bucketPlaceholder: 'my-bucket',
    publicBasePlaceholder: 'https://minio.example.com:9000',
    defaultRegion: 'us-east-1',
    defaultAddressStyle: 'path',
    allowInsecureDefault: true,
    hintKey: 'ih.hintMinio',
    policyExample: iamPolicy,
  },
  {
    id: 'custom',
    labelKey: 'ih.presetCustom',
    endpointPlaceholder: 'https://s3.example.com',
    bucketPlaceholder: 'my-bucket',
    publicBasePlaceholder: 'https://cdn.example.com',
    defaultRegion: 'us-east-1',
    defaultAddressStyle: 'path',
    allowInsecureDefault: false,
    hintKey: 'ih.hintCustom',
    policyExample: iamPolicy,
  },
];

const BY_ID = new Map(S3_PROVIDER_PRESETS.map(p => [p.id, p]));

/** 按 id 取预设；未知 id 回退自定义模板（旧配置的未知值不阻断弹窗）。 */
export function findPreset(id: string | undefined): S3ProviderTemplate {
  return (id && BY_ID.get(id as S3ProviderPresetId)) || BY_ID.get('custom')!;
}

/** 预设下拉的取值顺序（弹窗与测试共用同一份顺序）。 */
export const S3_PRESET_ORDER: readonly S3ProviderPresetId[] = S3_PROVIDER_PRESETS.map(p => p.id);

/** 预设切换时的区域联动：区域为空、或仍是上一预设的默认区域（用户没改过）时跟随新预设。 */
export function regionAfterPresetSwitch(current: string, previous: S3ProviderTemplate, next: S3ProviderTemplate): string {
  const value = current.trim();
  return !value || value === previous.defaultRegion ? next.defaultRegion : value;
}

/**
 * 端点与公网基址的填写校验（与后端同一口径，保存前先拦）：
 * - 端点必须是 http(s) 地址，且只能到主机（可带端口），不带路径段、查询串或锚点；
 * - 公网基址必须是非空且合法的 http(s) 地址。
 */
export function endpointProblem(endpoint: string): 'empty' | 'path' | null {
  const value = endpoint.trim();
  if (!value) return 'empty';
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return 'path';
  }
  if ((url.protocol !== 'https:' && url.protocol !== 'http:') || !url.hostname || url.username || url.password) return 'path';
  // 只能到主机（可带端口）：路径段、查询串与锚点都不接受
  if (url.search || url.hash || url.pathname.replace(/\/+$/, '') !== '') return 'path';
  return null;
}

export function publicBaseUrlProblem(base: string): boolean {
  const value = base.trim();
  if (!value) return true;
  try {
    const url = new URL(value);
    return !(url.protocol === 'https:' || url.protocol === 'http:') || !url.hostname;
  } catch {
    return true;
  }
}
