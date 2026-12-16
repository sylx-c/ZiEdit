import type { FindOptions } from './ipc';

const word = (s: string): boolean => /[\p{Alphabetic}\p{Number}_]/u.test(s);

/** `end` 之前紧邻的码点是否词字符（O(1)：不切片、不逐字符遍历）。 */
const wordBefore = (s: string, end: number): boolean => {
  if (end <= 0) return false;
  const unit = s.charCodeAt(end - 1);
  const at = unit >= 0xdc00 && unit <= 0xdfff && end > 1 ? end - 2 : end - 1;
  return word(String.fromCodePoint(s.codePointAt(at) ?? 0));
};
/** `at` 处的码点是否词字符（O(1)）。 */
const wordAt = (s: string, at: number): boolean => at >= s.length ? false : word(String.fromCodePoint(s.codePointAt(at) ?? 0));

/** Rust find_all_in 的行内镜像；位置保留 CM 所需 UTF-16 偏移，col 为 1 起码位列。
 *  limit：最多收集这么多条就停（调用方只要前 N 条时用；带上限时 col 恒为 0，不去数列号——数列号每条都要从头扫一遍，整篇长文本里命中成千上万条时会卡住界面）。 */
export function findAllIn(line: string, needle: string, opts: FindOptions, limit: number = Infinity): Array<{ from: number; to: number; col: number }> {
  if (!needle) return [];
  const out: Array<{ from: number; to: number; col: number }> = [];
  const bounded = Number.isFinite(limit);
  // 列号增量推进：命中按位置升序产生，游标只向前走，总量 O(n)（原先每条命中都从头数一遍）
  const colCursor = { at: 0, cps: 0 };
  const colOf = (from: number): number => {
    for (let i = colCursor.at; i < from; i++) if ((line.charCodeAt(i) & 0xfc00) !== 0xdc00) colCursor.cps++;
    colCursor.at = from;
    return colCursor.cps + 1;
  };
  const add = (from: number, to: number): void => {
    if (out.length >= limit) return;
    if (opts.wholeWord && (wordBefore(line, from) || wordAt(line, to))) return;
    out.push({ from, to, col: bounded ? 0 : colOf(from) });
  };
  if (opts.regex) {
    const re = buildFindRegex(needle, { ...opts, wholeWord: false });
    const g = new RegExp(re.source, re.flags + 'g');
    for (const m of line.matchAll(g)) {
      if (out.length >= limit) break;
      add(m.index, m.index + m[0].length);
    }
    return out;
  }
  // Rust 按原字符逐一 lowercase；İ 的展开必须映射回原位置，不能用 i 正则替代。
  let hay = '';
  const starts: number[] = [], ends: number[] = [];
  let pos = 0;
  for (const ch of line) {
    const folded = opts.caseSensitive ? ch : ch.toLowerCase();
    for (let i = 0; i < folded.length; i++) { starts.push(pos); ends.push(pos + ch.length); }
    hay += folded;
    pos += ch.length;
  }
  const ned = opts.caseSensitive ? needle : needle.toLowerCase();
  for (let i = 0; out.length < limit;) {
      i = hay.indexOf(ned, i);
      if (i < 0) break;
    const end = i + ned.length;
    if (!opts.wholeWord || (!wordBefore(hay, i) && !wordAt(hay, end))) {
      const from = starts[i], to = ends[end - 1];
      // 全字字面量的边界在折叠串上判定（与 Rust 一致）。
      out.push({ from, to, col: bounded ? 0 : colOf(from) });
    }
    i += opts.wholeWord ? ((hay.codePointAt(i) ?? 0) > 0xffff ? 2 : 1) : ned.length;
  }
  return out;
}

/** 非法表达式显式报错，不退化为字面量；全字与正则组合使用 Unicode 字母数字边界。 */
export function buildFindRegex(needle: string, opts: FindOptions): RegExp {
  try {
    if (opts.regex && /\(\?[=!<]|\\[1-9]/u.test(needle)) throw new Error('unsupported look-around or backreference');
    let source = opts.regex ? needle : needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (opts.wholeWord) source = `(?<![\\p{Alphabetic}\\p{Number}_])(?:${source})(?![\\p{Alphabetic}\\p{Number}_])`;
    return new RegExp(source, opts.caseSensitive ? 'u' : 'iu');
  } catch (e) {
    throw new Error(`Regex error: ${e instanceof Error ? e.message : String(e)}`);
  }
}
