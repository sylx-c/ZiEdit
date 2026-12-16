// markdown-view/s3-url.ts —— 图床地址与端点纯离线校验（首屏静态引用时不拖入 s3-presets.ts 策略模板）。
import type { Settings } from '../common/ipc';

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
