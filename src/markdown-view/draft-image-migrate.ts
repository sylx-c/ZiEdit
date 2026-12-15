/**
 * 草稿首次保存为正式 Markdown 时，自动把草稿阶段存入 `<configDir>/pasted-images/` 的本地图片
 * 搬入目标文档同级的 `assets/` 子目录，并把正文里的绝对路径改写为相对路径 `assets/<filename>`。
 * 单张图片读取或写入失败时跳过该张并保留原引用，不阻断文档保存。
 */
import { dirOf } from '../common/paths';

export interface DraftImageMigrateDeps {
  /** 返回草稿默认贴图目录（`<configDir>/pasted-images`）；取不到返回 null */
  defaultImageDir(): Promise<string | null>;
  /** 判断目标文件是否已存在 */
  exists(path: string): Promise<boolean>;
  /** 读取源文件为 base64 */
  readBase64(path: string): Promise<string>;
  /** 写入 base64 到新路径（后端会自动创建父目录） */
  writeBase64(path: string, base64: string): Promise<void>;
}

const normSlash = (p: string): string => p.replace(/\\/g, '/').replace(/\/+$/, '');
const normCompare = (p: string): string => {
  const s = normSlash(p);
  return /^[A-Za-z]:\//.test(s) ? s.toLowerCase() : s;
};

function decodeRef(raw: string): string {
  try { return decodeURIComponent(raw); } catch { return raw; }
}

function encodeRelPath(rel: string): string {
  return rel.split('/').map(seg => encodeURIComponent(seg)).join('/');
}
// CommonMark 的 ASCII 空白；不用 \s 是避免把 U+00A0 等 Unicode 空白误当 dest 结束
const mdWs = /[ \t\n\r\f\v]/;

function skipMdSpaces(md: string, i: number): number {
  while (i < md.length && mdWs.test(md[i])) i++;
  return i;
}

/**
 * 从 `![` 处解析 Markdown 图片 `![alt](dest "title")`，返回目标地址 dest 在原文中的区间 [start, end)。
 * dest 支持 `<...>` 尖括号形式、括号配平的裸地址（如 `a(1).png`）与可选标题；结构不符（非图片语法）返回 null。
 */
function parseMdImageDest(md: string, open: number): { start: number; end: number } | null {
  // alt 文本按方括号配平扫描（`\[` `\]` 转义不计数）
  let i = open + 2;
  let depth = 1;
  while (i < md.length) {
    const c = md[i];
    if (c === '\\') { i += 2; continue; }
    if (c === '[') depth++;
    else if (c === ']') {
      depth--;
      if (depth === 0) break;
    }
    i++;
  }
  if (depth !== 0 || md[i] !== ']' || md[i + 1] !== '(') return null;
  i = skipMdSpaces(md, i + 2);
  let destStart: number;
  let destEnd: number;
  if (md[i] === '<') {
    destStart = i + 1;
    destEnd = md.indexOf('>', destStart);
    if (destEnd < 0 || md.slice(destStart, destEnd).includes('\n')) return null;
    i = destEnd + 1;
  } else {
    // 裸地址：括号配平则继续，遇到首个未配平的 `)` 或空白即结束
    destStart = i;
    let parenDepth = 0;
    while (i < md.length) {
      const c = md[i];
      if (c === '\\') { i += 2; continue; }
      if (c === '<') return null;
      if (mdWs.test(c)) break;
      if (c === '(') parenDepth++;
      else if (c === ')') {
        if (parenDepth === 0) break;
        parenDepth--;
      }
      i++;
    }
    destEnd = i;
  }
  if (destEnd <= destStart) return null;
  i = skipMdSpaces(md, i);
  if (md[i] !== ')') {
    // 可选标题（"…" / '…' / (…)），之后必须紧跟收尾的 `)`，否则整个结构不算图片语法
    const q = md[i];
    if (q !== '"' && q !== '\'' && q !== '(') return null;
    i++;
    let titleDepth = q === '(' ? 1 : 0;
    let closed = false;
    while (i < md.length) {
      const c = md[i];
      if (c === '\\') { i += 2; continue; }
      if (q === '(') {
        if (c === '(') titleDepth++;
        else if (c === ')') {
          titleDepth--;
          if (titleDepth === 0) { closed = true; break; }
        }
      } else if (c === q) {
        closed = true;
        break;
      }
      i++;
    }
    if (!closed) return null;
    i = skipMdSpaces(md, i + 1);
    if (md[i] !== ')') return null;
  }
  return { start: destStart, end: destEnd };
}

/** 扫描并迁移 Markdown 正文中指向草稿默认图片目录的本地图片，返回改写后的正文、迁移数量与本次新写入的图片绝对路径。 */
export async function migrateDraftImages(
  markdown: string,
  targetMdPath: string,
  deps: DraftImageMigrateDeps,
): Promise<{ content: string; migrated: number; created: string[] }> {
  const draftDirRaw = await deps.defaultImageDir().catch(() => null);
  if (!draftDirRaw) return { content: markdown, migrated: 0, created: [] };
  const draftDir = normSlash(draftDirRaw);
  const draftPrefix = `${normCompare(draftDir)}/`;
  const targetAssetsDir = `${normSlash(dirOf(targetMdPath))}/assets`;

  // 收集所有可能的图片引用（Markdown `![alt](url)` 与 HTML `<img ... src="url">`），
  // 记录目标地址在原文中的精确区间：改写只动这些区间，围栏代码/行内代码/正文/普通链接里的同路径文本一律不碰
  const occurrences: { start: number; end: number; ref: string }[] = [];
  for (const m of markdown.matchAll(/!\[/g)) {
    const dest = parseMdImageDest(markdown, m.index);
    if (dest) occurrences.push({ start: dest.start, end: dest.end, ref: markdown.slice(dest.start, dest.end) });
  }
  const htmlRe = /<img\b[^>]*\bsrc\s*=\s*(?:"([^"]+)"|'([^']+)')/gi;
  for (const m of markdown.matchAll(htmlRe)) {
    const ref = m[1] ?? m[2];
    if (!ref) continue;
    // 正则结尾即「值 + 收尾引号」，可由 m[0] 反推值的区间
    const start = m.index + m[0].length - ref.length - 1;
    occurrences.push({ start, end: start + ref.length, ref });
  }

  let migrated = 0;
  const movedBySource = new Map<string, string>();
  const created: string[] = [];
  const resolveRef = async (rawRef: string): Promise<string | null> => {
    const bare = rawRef.split(/[?#]/)[0] ?? '';
    const decoded = normSlash(decodeRef(bare));
    if (!normCompare(decoded).startsWith(draftPrefix)) return null;
    const relInside = decoded.slice(draftDir.length + 1);
    if (!relInside || relInside.includes('/') || relInside.includes('..')) return null;

    const srcKey = normCompare(decoded);
    let targetRel = movedBySource.get(srcKey);
    if (!targetRel) {
      let base64: string;
      try {
        base64 = await deps.readBase64(decoded);
      } catch {
        return null;
      }
      let filename = relInside;
      for (let i = 1; ; i++) {
        const dest = `${targetAssetsDir}/${filename}`;
        if (!(await deps.exists(dest).catch(() => false))) break;
        // 有扩展名时把 -N 插在扩展名前；无扩展名（或以点结尾）改为整体追加 -N，否则文件名不变、exists 永远为真
        filename = /\.[^.]+$/.test(relInside)
          ? relInside.replace(/\.[^.]+$/, `-${i}$&`)
          : `${relInside}-${i}`;
      }
      const destPath = `${targetAssetsDir}/${filename}`;
      try {
        await deps.writeBase64(destPath, base64);
      } catch {
        return null;
      }
      created.push(destPath);
      targetRel = `assets/${encodeRelPath(filename)}`;
      movedBySource.set(srcKey, targetRel);
      migrated++;
    }
    const suffix = rawRef.slice(bare.length);
    return `${targetRel}${suffix}`;
  };

  const mapByRef = new Map<string, string | null>();
  for (const occ of occurrences) {
    if (!mapByRef.has(occ.ref)) mapByRef.set(occ.ref, await resolveRef(occ.ref));
  }

  const spans: { start: number; end: number; text: string }[] = [];
  for (const occ of occurrences) {
    const text = mapByRef.get(occ.ref);
    if (text) spans.push({ start: occ.start, end: occ.end, text });
  }
  if (spans.length === 0) return { content: markdown, migrated: 0, created };

  // 区间嵌套时先取更长（更具体）的匹配让外层整体替换，其余重叠区间跳过；最后按位置顺序拼接
  spans.sort((a, b) => b.end - b.start - (a.end - a.start) || b.start - a.start);
  const picked: { start: number; end: number; text: string }[] = [];
  for (const span of spans) {
    if (picked.some(p => span.start < p.end && p.start < span.end)) continue;
    picked.push(span);
  }
  picked.sort((a, b) => a.start - b.start);
  let next = '';
  let pos = 0;
  for (const span of picked) {
    next += markdown.slice(pos, span.start) + span.text;
    pos = span.end;
  }
  next += markdown.slice(pos);
  return { content: next, migrated, created };
}
