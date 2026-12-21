import type { FindOptions } from './ipc';

const word = (s: string): boolean => /[\p{Alphabetic}\p{Number}_]/u.test(s);

/** `end` 之前紧邻的码点是否词字符（O(1)：不切片、不逐字符遍历）。 */
export const wordBefore = (s: string, end: number): boolean => {
  if (end <= 0) return false;
  const unit = s.charCodeAt(end - 1);
  const at = unit >= 0xdc00 && unit <= 0xdfff && end > 1 ? end - 2 : end - 1;
  return word(String.fromCodePoint(s.codePointAt(at) ?? 0));
};
/** `at` 处的码点是否词字符（O(1)）。 */
export const wordAt = (s: string, at: number): boolean => at >= s.length ? false : word(String.fromCodePoint(s.codePointAt(at) ?? 0));

const isHighSurrogate = (unit: number): boolean => unit >= 0xd800 && unit <= 0xdbff;
const isLowSurrogate = (unit: number): boolean => unit >= 0xdc00 && unit <= 0xdfff;
/** 折叠串与原串下标一一对应时，`at` 落在代理对后半截就退回码点起点（与逐字符偏移表同一口径） */
function codePointStart(s: string, at: number): number {
  return at > 0 && isLowSurrogate(s.charCodeAt(at)) && isHighSurrogate(s.charCodeAt(at - 1)) ? at - 1 : at;
}
/** 同上：`end` 落在代理对中间就推进到码点终点 */
function codePointEnd(s: string, end: number): number {
  return end > 0 && end < s.length && isHighSurrogate(s.charCodeAt(end - 1)) && isLowSurrogate(s.charCodeAt(end)) ? end + 1 : end;
}

/** 逐码点折叠：词尾小型西格玛（U+03C2）与 σ（U+03C3）归一为 σ，与 Rust text_match 同口径。 */
const foldText = (s: string): string => s.toLowerCase().replace(/\u03c2/g, '\u03c3');

/** lowercase 会改变长度或出现 σ/ς/Σ 上下文差异的文本才需要逐字符折叠并记录偏移映射。 */
function foldWithOffsets(line: string, starts: number[], ends: number[]): string {
  let hay = '';
  let pos = 0;
  // Rust 按原字符逐一 lowercase 并把 ς 归一为 σ；İ 的展开必须映射回原位置，不能用 i 正则替代。
  for (const ch of line) {
    const folded = foldText(ch);
    for (let i = 0; i < folded.length; i++) { starts.push(pos); ends.push(pos + ch.length); }
    hay += folded;
    pos += ch.length;
  }
  return hay;
}

/** 扫描正则模式，跳过转义字符与字符类，拒绝跨端不支持的环视与反向引用。 */
function hasUnsupportedRegexFeature(pattern: string): boolean {
  let inClass = false;
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === '\\') {
      const next = pattern[i + 1];
      if (!inClass && next !== undefined && next >= '1' && next <= '9') return true;
      i++;
      continue;
    }
    if (ch === '[') { inClass = true; continue; }
    if (ch === ']') { inClass = false; continue; }
    if (!inClass && ch === '(' && pattern[i + 1] === '?') {
      const third = pattern[i + 2];
      const fourth = pattern[i + 3];
      if (third === '=' || third === '!' || (third === '<' && (fourth === '=' || fourth === '!'))) return true;
    }
  }
  return false;
}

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
    const prev = out[out.length - 1];
    if (prev && prev.from === from && prev.to === to) return;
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
  // 折叠串与原串 1:1 时（大小写敏感就是原串；不敏感且 toLowerCase 不改变长度就是它）下标一一对应，
  // 不再逐字符建两张偏移表——此前每次调用都按码点循环全文并 push 两张数组，30 万字符本机约 30ms、慢机器上过秒。
  // 只有 lowercase 会改变长度的文本才走逐字符建表路径，展开映射保持不变。
  let hay: string;
  let identity: boolean;
  const starts: number[] = [], ends: number[] = [];
  if (opts.caseSensitive) { hay = line; identity = true; }
  else {
    const lowered = line.toLowerCase();
    // 整串 toLowerCase 与逐字符折叠只有三处分歧：İ 会展开成两个码点（长度变化），词尾的 Σ 会按上下文变成 ς，
    // 或原文自带 ς（统一归一为 σ）。命中任一情况都退回逐字符建表，其余文本 1:1。
    identity = lowered.length === line.length && !line.includes('Σ') && !line.includes('\u03c2');
    hay = identity ? lowered : foldWithOffsets(line, starts, ends);
  }
  const ned = opts.caseSensitive ? needle : foldText(needle);
  for (let i = 0; out.length < limit;) {
    i = hay.indexOf(ned, i);
    if (i < 0) break;
    const end = i + ned.length;
    if (!opts.wholeWord || (!wordBefore(hay, i) && !wordAt(hay, end))) {
      // 偏移表对折叠串每个下标都有记录，?? 后的值只为收窄类型、不会被取到
      const from = identity ? codePointStart(line, i) : (starts[i] ?? i);
      const to = identity ? codePointEnd(line, end) : (ends[end - 1] ?? end);
      const prev = out[out.length - 1];
      // 扩展折叠重复映射到同一原区间时只计一次
      if (!prev || prev.from !== from || prev.to !== to) {
        // 全字字面量的边界在折叠串上判定（与 Rust 一致）。
        out.push({ from, to, col: bounded ? 0 : colOf(from) });
      }
    }
    i += opts.wholeWord ? ((hay.codePointAt(i) ?? 0) > 0xffff ? 2 : 1) : ned.length;
  }
  return out;
}

/** 非法表达式显式报错，不退化为字面量；全字与正则组合使用 Unicode 字母数字边界。 */
export function buildFindRegex(needle: string, opts: FindOptions): RegExp {
  try {
    if (opts.regex && hasUnsupportedRegexFeature(needle)) throw new Error('unsupported look-around or backreference');
    let source = opts.regex ? needle : needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (opts.wholeWord) source = `(?<![\\p{Alphabetic}\\p{Number}_])(?:${source})(?![\\p{Alphabetic}\\p{Number}_])`;
    return new RegExp(source, opts.caseSensitive ? 'u' : 'iu');
  } catch (e) {
    throw new Error(`Regex error: ${e instanceof Error ? e.message : String(e)}`);
  }
}
