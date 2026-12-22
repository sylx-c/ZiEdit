// transform —— 文本清洗、自然排序、稳定去重与列操作纯逻辑。
// 不直接修改视图或磁盘；结果交给调用方做预览与单次事务应用（支持一次撤销还原）。

import { required } from '../common/required';

export interface CleanTextOptions {
  readonly removeEmptyLines?: boolean;
  readonly trimLineEdges?: boolean;
  readonly widthMode?: 'none' | 'toHalf' | 'toFull';
  readonly addCjkLatinSpace?: boolean;
  readonly stripControlChars?: boolean;
  readonly punctuationMode?: 'none' | 'toHalf' | 'toFull';
}

const CJK_RE = /[\u4e00-\u9fff\u3400-\u4dbf]/;
const LATIN_OR_DIGIT_RE = /[A-Za-z0-9]/;

const FULL_TO_HALF_PUNCT: Readonly<Record<string, string>> = {
  '，': ',', '。': '.', '！': '!', '？': '?', '；': ';', '：': ':',
  '（': '(', '）': ')', '【': '[', '】': ']', '“': '"', '”': '"', '‘': "'", '’': "'",
};
const HALF_TO_FULL_PUNCT: Readonly<Record<string, string>> = Object.fromEntries(
  Object.entries(FULL_TO_HALF_PUNCT).map(([k, v]) => [v, k]),
);

function convertWidth(line: string, mode: 'toHalf' | 'toFull'): string {
  let out = '';
  for (let i = 0; i < line.length; i++) {
    const code = line.charCodeAt(i);
    if (mode === 'toHalf') {
      if (code === 0x3000) out += ' ';
      else if (code >= 0xff01 && code <= 0xff5e) out += String.fromCharCode(code - 0xfee0);
      else out += required(line[i]);
    } else {
      if (code === 0x20) out += '\u3000';
      else if (code >= 0x21 && code <= 0x7e) out += String.fromCharCode(code + 0xfee0);
      else out += required(line[i]);
    }
  }
  return out;
}

function convertPunctuation(line: string, mode: 'toHalf' | 'toFull'): string {
  const map = mode === 'toHalf' ? FULL_TO_HALF_PUNCT : HALF_TO_FULL_PUNCT;
  let out = '';
  for (let i = 0; i < line.length; i++) {
    const ch = required(line[i]);
    out += map[ch] ?? ch;
  }
  return out;
}

function spaceCjkLatin(line: string): string {
  let out = '';
  for (let i = 0; i < line.length; i++) {
    const cur = required(line[i]);
    const prev = i > 0 ? required(line[i - 1]) : '';
    if (
      prev
      && ((CJK_RE.test(prev) && LATIN_OR_DIGIT_RE.test(cur))
        || (LATIN_OR_DIGIT_RE.test(prev) && CJK_RE.test(cur)))
    ) {
      out += ' ';
    }
    out += cur;
  }
  return out;
}

/** 移除常见隐藏控制字符（保留 \t 与 \n），如零宽空格、BOM、软连字符。 */
function stripHiddenControls(line: string): string {
  let out = '';
  for (let i = 0; i < line.length; i++) {
    const code = line.charCodeAt(i);
    if (
      code <= 0x08
      || code === 0x0b
      || code === 0x0c
      || (code >= 0x0e && code <= 0x1f)
      || code === 0x7f
      || code === 0xad
      || (code >= 0x200b && code <= 0x200f)
      || (code >= 0x202a && code <= 0x202e)
      || code === 0x2060
      || code === 0xfeff
    ) continue;
    out += required(line[i]);
  }
  return out;
}

/** 按开关逐行清洗文本（保留未勾选规则的原样）。 */
export function cleanLines(text: string, opts: CleanTextOptions): string {
  const hadTrailingNl = text.endsWith('\n');
  const body = hadTrailingNl ? text.slice(0, -1) : text;
  const lines = body.split('\n');
  const out: string[] = [];
  for (let line of lines) {
    if (opts.stripControlChars) line = stripHiddenControls(line);
    if (opts.widthMode && opts.widthMode !== 'none') line = convertWidth(line, opts.widthMode);
    if (opts.punctuationMode && opts.punctuationMode !== 'none') line = convertPunctuation(line, opts.punctuationMode);
    if (opts.addCjkLatinSpace) line = spaceCjkLatin(line);
    if (opts.trimLineEdges) line = line.replace(/^[ \t]+|[ \t]+$/g, '');
    if (opts.removeEmptyLines && line.trim() === '') continue;
    out.push(line);
  }
  return out.join('\n') + (hadTrailingNl && out.length > 0 ? '\n' : '');
}

const NATURAL_TOKEN_RE = /(\d+)|(\D+)/g;

/** 自然排序比较器（第 2 行排在第 10 行之前；等值按原序稳定）。 */
export function compareNatural(a: string, b: string): number {
  const ta = a.match(NATURAL_TOKEN_RE) ?? [];
  const tb = b.match(NATURAL_TOKEN_RE) ?? [];
  const len = Math.min(ta.length, tb.length);
  for (let i = 0; i < len; i++) {
    const pa = required(ta[i]);
    const pb = required(tb[i]);
    if (pa === pb) continue;
    const da = /^\d+$/.test(pa);
    const db = /^\d+$/.test(pb);
    if (da && db) {
      const na = BigInt(pa);
      const nb = BigInt(pb);
      if (na !== nb) return na < nb ? -1 : 1;
      if (pa.length !== pb.length) return pa.length - pb.length;
      continue;
    }
    if (pa < pb) return -1;
    if (pa > pb) return 1;
  }
  return ta.length - tb.length;
}

export function sortLinesNatural(text: string, descending = false): string {
  const hadTrailingNl = text.endsWith('\n');
  const lines = (hadTrailingNl ? text.slice(0, -1) : text).split('\n');
  const indexed = lines.map((line, index) => ({ line, index }));
  indexed.sort((x, y) => {
    const c = compareNatural(x.line, y.line);
    return c !== 0 ? (descending ? -c : c) : x.index - y.index;
  });
  return indexed.map(item => item.line).join('\n') + (hadTrailingNl ? '\n' : '');
}

/** 保留首次出现的稳定去重。 */
export function dedupeLinesKeepFirst(text: string): { text: string; removedCount: number } {
  const hadTrailingNl = text.endsWith('\n');
  const lines = (hadTrailingNl ? text.slice(0, -1) : text).split('\n');
  const seen = new Set<string>();
  const out: string[] = [];
  let removed = 0;
  for (const line of lines) {
    if (seen.has(line)) { removed++; continue; }
    seen.add(line);
    out.push(line);
  }
  return { text: out.join('\n') + (hadTrailingNl && out.length > 0 ? '\n' : ''), removedCount: removed };
}

/** 每组重复行只提取一次（保留首次发现重复的顺序）。 */
export function extractDuplicateLines(text: string): string {
  const lines = (text.endsWith('\n') ? text.slice(0, -1) : text).split('\n');
  const count = new Map<string, number>();
  for (const line of lines) count.set(line, (count.get(line) ?? 0) + 1);
  const emitted = new Set<string>();
  const out: string[] = [];
  for (const line of lines) {
    if ((count.get(line) ?? 0) > 1 && !emitted.has(line)) {
      emitted.add(line);
      out.push(line);
    }
  }
  return out.join('\n');
}

export function reverseLines(text: string): string {
  const hadTrailingNl = text.endsWith('\n');
  const lines = (hadTrailingNl ? text.slice(0, -1) : text).split('\n');
  return lines.reverse().join('\n') + (hadTrailingNl ? '\n' : '');
}

export interface ColumnTransformResult {
  readonly text: string;
  /** 1-based 行号及原因（缺列 / 空行）。未经确认时调用方可保留这些行的原貌。 */
  readonly skippedLines: readonly { readonly line: number; readonly reason: 'empty' | 'missing_column' }[];
}

/** 按指定分隔符提取、交换或删除 1-based 列，明确区分空列、缺列与空白行。 */
export function transformDelimitedColumns(
  text: string,
  delimiter: string,
  op:
    | { readonly kind: 'extract'; readonly col: number }
    | { readonly kind: 'delete'; readonly col: number }
    | { readonly kind: 'swap'; readonly colA: number; readonly colB: number },
): ColumnTransformResult {
  const hadTrailingNl = text.endsWith('\n');
  const lines = (hadTrailingNl ? text.slice(0, -1) : text).split('\n');
  const skippedLines: { line: number; reason: 'empty' | 'missing_column' }[] = [];
  const out: string[] = [];

  for (let i = 0; i < lines.length; i++) {
    const line = required(lines[i]);
    if (line === '') {
      skippedLines.push({ line: i + 1, reason: 'empty' });
      out.push(line);
      continue;
    }
    const cols = line.split(delimiter);
    if (op.kind === 'extract') {
      const idx = op.col - 1;
      if (idx < 0 || idx >= cols.length) {
        skippedLines.push({ line: i + 1, reason: 'missing_column' });
        out.push(line);
      } else {
        out.push(required(cols[idx]));
      }
    } else if (op.kind === 'delete') {
      const idx = op.col - 1;
      if (idx < 0 || idx >= cols.length) {
        skippedLines.push({ line: i + 1, reason: 'missing_column' });
        out.push(line);
      } else {
        cols.splice(idx, 1);
        out.push(cols.join(delimiter));
      }
    } else {
      const a = op.colA - 1;
      const b = op.colB - 1;
      if (a < 0 || b < 0 || a >= cols.length || b >= cols.length) {
        skippedLines.push({ line: i + 1, reason: 'missing_column' });
        out.push(line);
      } else {
        const tmp = required(cols[a]);
        cols[a] = required(cols[b]);
        cols[b] = tmp;
        out.push(cols.join(delimiter));
      }
    }
  }

  return {
    text: out.join('\n') + (hadTrailingNl ? '\n' : ''),
    skippedLines,
  };
}
