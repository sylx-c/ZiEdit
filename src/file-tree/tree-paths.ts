/** 扩展名 → 文件类型色（data-kind 驱动 --kc） */
const KIND_BY_EXT: Record<string, string> = {
  rs: 'rs', ts: 'ts', tsx: 'ts', js: 'ts', mjs: 'ts', json: 'json', jsonc: 'json',
  md: 'md', markdown: 'md', bin: 'bin', dat: 'bin', exe: 'bin', dll: 'bin', so: 'bin',
  toml: 'toml', ini: 'toml', cfg: 'toml', yaml: 'toml', yml: 'toml',
};

export function kindOf(name: string): string | null {
  const ext = name.includes('.') ? name.slice(name.lastIndexOf('.') + 1).toLowerCase() : '';
  return KIND_BY_EXT[ext] ?? null;
}

/**
 * filePath 相对 rootPath 的路径段（目录跟随用）；不在根下返回 null。
 * Windows 路径统一反斜杠并不区分大小写比较；POSIX 保留原样。纯函数，便于单测。
 */
/** Windows 路径：盘符开头或 UNC（\\server\share）——统一反斜杠并不区分大小写。 */
export const isWinPath = (path: string): boolean => /^[A-Za-z]:[\\/]/.test(path) || path.startsWith('\\\\');

export function relativeToRoot(rootPath: string, filePath: string): string[] | null {
  const norm = (p: string): string => {
    let s = p.trim();
    if (isWinPath(s)) s = s.replace(/\//g, '\\');
    if (s.length > 3) s = s.replace(/[\\/]+$/, '');
    return s;
  };
  const root = norm(rootPath);
  const file = norm(filePath);
  if (!root || !file) return null;
  const win = isWinPath(root);
  const sep = win ? '\\' : '/';
  const low = (s: string): string => (win ? s.toLowerCase() : s);
  const prefix = root.endsWith(sep) ? root : root + sep;
  if (low(file) === low(root)) return [];
  if (!low(file).startsWith(low(prefix))) return null;
  return file.slice(prefix.length).split(/[\\/]+/).filter(Boolean);
}
