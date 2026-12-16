// 本地 Markdown 图片地址解析；与具体渲染器无关，PM 与退役前阅读面共用。

export function decodeLocalRef(ref: string): string {
  try { return decodeURIComponent(ref); } catch { return ref; }
}

/** UNC 主机（`\\server\share` 或 `//server/share`）。盘符路径返回 null。 */
export function uncHost(path: string): string | null {
  const match = /^\/\/([^/]+)/.exec(path.replace(/\\/g, '/'));
  return match ? match[1].toLowerCase() : null;
}

/** UNC 共享根：主机 + 共享名（`\\server\share` → `server/share`，大小写不敏感）。盘符路径与没有共享名的主机路径返回 null。 */
export function uncShare(path: string): string | null {
  const match = /^\/\/([^/]+)\/([^/]+)/.exec(path.replace(/\\/g, '/'));
  return match ? `${match[1].toLowerCase()}/${match[2].toLowerCase()}` : null;
}

/** 路径拼接：base 目录 + 相对片段，容忍 ./ 与混合分隔符，统一输出 /。 */
export function joinRelPath(dir: string, rel: string): string {
  const ref = rel.replace(/\\/g, '/');
  const full = /^(?:[a-z]:\/|\/)/i.test(ref) ? ref : dir.replace(/\\/g, '/').replace(/\/+$/, '') + '/' + ref;
  const root = full.match(/^(?:[a-z]:\/|\/\/[^/]+\/[^/]+\/?|\/)/i)?.[0] ?? '';
  const parts: string[] = [];
  for (const part of full.slice(root.length).split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') { parts.pop(); continue; }
    parts.push(part);
  }
  return root.replace(/\/?$/, '/') + parts.join('/');
}

/**
 * 本地图片授权路径。http(s)/data/asset/blob 不在此处理；禁止 UNC 跨共享访问。
 * 文档在 UNC 共享上时只授权同一共享（主机名 + 共享名都相同）：同主机的其它共享与跨主机一样拒绝，
 * 不能只比主机名——否则 `\\nas\share\doc.md` 能读到 `\\nas\other\secret.png`。盘符绝对路径不受此限。
 */
export function localImagePath(src: string, baseDir: string | null): string | null {
  if (!src || !baseDir || /^(https?:|data:|asset:|zasset:|blob:|tauri:|\/\/)/i.test(src)) return null;
  const path = joinRelPath(baseDir, decodeLocalRef(src.split(/[?#]/)[0]));
  const imageShare = uncShare(path);
  if (imageShare && imageShare !== uncShare(baseDir)) return null;
  return path;
}

/**
 * 图片地址是否指向网络。http(s) 绝对地址，以及浏览器按「协议相对地址」解析的写法（`//host/x`、`/\host/x`、`\/host/x`
 * ——在页面里都是 http(s)://host/x）。首尾的空白与控制字符、中间的制表与换行先剔除：浏览器解析地址时会忽略它们，
 * `h\nttps:` 就是 `https:`。反斜杠开头的 `\\server\share` 是 UNC 本地路径，不算远程。
 * 「关闭远程图片」的判定（粘贴净化、图片 NodeView）统一走这里——只看 `^https?` 会漏掉上面这些写法。
 */
export function isRemoteImageUrl(raw: string): boolean {
  let start = 0;
  let end = raw.length;
  while (start < end && raw.charCodeAt(start) <= 32) start++;
  while (end > start && raw.charCodeAt(end - 1) <= 32) end--;
  const value = raw.slice(start, end).replace(/[\t\n\r]/g, '');
  return /^https?:/i.test(value) || /^(?:\/\/|\/\\|\\\/)/.test(value);
}
