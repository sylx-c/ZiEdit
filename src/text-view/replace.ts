// replace —— 查找替换引擎：列范围限定 + 列表批量，纯函数便于单测
// 供编辑缓冲（EditView）调用：逐行计算替换后的整行文本，由调用方映射为 CM6 changes。
import { escapeRegExp } from '../common/escape';

export interface ReplaceOpts {
  find: string;
  replaceWith: string;
  caseSensitive: boolean;
  wholeWord: boolean;
  regex: boolean;
  /** 1-based，含端点；缺省 = 全行 */
  colStart?: number;
  colEnd?: number;
  /** 单行内最多替换次数；缺省不限（「替换下一个」用 1） */
  limit?: number;
}

/**
 * 按 `String.prototype.replace` 的替换模板语义展开一次命中的替换串：`$$` → `$`；
 * `$&` → 命中文本；`` $` `` / `$'` → 命中前 / 后的片段；`$n` / `$nn` → 捕获组（未参与的组为
 * 空串；两位组号超出组数时退回一位组 + 字面数字；没有对应编号的组保持字面）。
 */
export function expandReplacement(template: string, m: RegExpExecArray): string {
  const groups = m.length - 1;
  return template.replace(/\$(\$|&|`|'|<[^>]*>|\d\d?)/g, (whole: string, token: string) => {
    if (token === '$') return '$';
    if (token === '&') return m[0];
    if (token === '`') return m.input.slice(0, m.index);
    if (token === "'") return m.input.slice(m.index + m[0].length);
    if (token.startsWith('<')) return m.groups ? m.groups[token.slice(1, -1)] ?? '' : whole;
    const two = Number(token);
    if (two > 0 && two <= groups) return m[two] ?? '';
    const one = Number(token[0]);
    return token.length === 2 && one > 0 && one <= groups ? (m[one] ?? '') + token[1] : whole;
  });
}

/** 全字的「词字符」：与查找 / 高亮（common/findall）同一规则——字母、数字、汉字等算词字符，下划线算 */
const isWordChar = (ch: string | undefined): boolean => !!ch && /[\p{Alphabetic}\p{Number}_]/u.test(ch);

/**
 * 替换用正则：标志与查找 / 高亮（common/findall buildFindRegex）同一口径——恒带 u。
 * 全字模式与查找同样包 Unicode 环视边界。非法表达式抛错，不退化为字面量。
 */
export function buildReplaceRegex(o: Pick<ReplaceOpts, 'find' | 'caseSensitive' | 'wholeWord' | 'regex'>): RegExp {
  const source = o.wholeWord
    ? `(?<![\\p{Alphabetic}\\p{Number}_])(?:${o.find})(?![\\p{Alphabetic}\\p{Number}_])`
    : o.find;
  return new RegExp(source, 'g' + (o.caseSensitive ? '' : 'i') + 'u');
}

/**
 * 单行替换：在 [colStart-1, colEnd)（0-based 半开，缺省全行）窗口内执行。
 * 返回 null 表示无变化；text 为替换后的**整行**文本（不含换行符），count 为命中次数。
 */
export function replaceInLine(line: string, o: ReplaceOpts): { text: string; count: number } | null {
  if (!o.find) return null;
  const w0 = Math.max(0, (o.colStart ?? 1) - 1);
  const w1 = Math.min(line.length, o.colEnd ?? line.length);
  if (w0 >= w1) return null;
  const head = line.slice(0, w0);
  const win = line.slice(w0, w1);
  const tail = line.slice(w1);
  let out: string;
  let count = 0;

  if (o.regex) {
    // 正则模式：支持 $1 反向引用；limit 截断。全字与查找 / 高亮同一规则（同样的环视边界），
    // 否则「全部替换」会改掉从未显示为命中的词内出现
    let re: RegExp;
    try {
      re = buildReplaceRegex(o);
    } catch {
      return null;
    }
    let rebuilt = '';
    let last = 0;
    for (const m of win.matchAll(re)) {
      rebuilt += win.slice(last, m.index);
      rebuilt += expandReplacement(o.replaceWith, m);
      last = m.index + m[0].length;
      count++;
      if (o.limit && count >= o.limit) break;
    }
    rebuilt += win.slice(last);
    if (!count) return null;
    out = rebuilt;
  } else {
    // 字面量模式：转义后按原文匹配（不区分大小写用 i + u，按 Unicode 简单折叠），命中偏移直接落在
    // 原文上。不能先 toLowerCase 再拿它的偏移切原文——折叠改变 UTF-16 长度时（İ → i + U+0307）
    // 会错位：既漏替换又误报计数。替换串按字面写入（不做 $ 展开）。
    const re = new RegExp(escapeRegExp(o.find), o.caseSensitive ? 'gu' : 'giu');
    let rebuilt = '';
    let last = 0;
    for (let m = re.exec(win); m !== null; m = re.exec(win)) {
      // 全字校验按整行上下文（窗口边界不人为造词边界）
      const wordOk = !o.wholeWord
        || (!isWordChar(line[w0 + m.index - 1]) && !isWordChar(line[w0 + m.index + m[0].length]));
      rebuilt += win.slice(last, m.index);
      rebuilt += wordOk ? o.replaceWith : m[0];
      last = m.index + m[0].length;
      if (wordOk) count++;
      // find 非空 → 命中非零宽，exec 必然前进
      if (o.limit && count >= o.limit) break;
    }
    if (!count) return null;
    rebuilt += win.slice(last);
    out = rebuilt;
  }
  return { text: head + out + tail, count };
}

/** 多行执行：返回有变化的行（1-based 行号 + 整行新文本）与合计命中数 */
export function replaceDocLines(lines: string[], o: ReplaceOpts): { changes: { line: number; text: string }[]; count: number } {
  const changes: { line: number; text: string }[] = [];
  let count = 0;
  lines.forEach((l, i) => {
    const r = replaceInLine(l, o);
    if (r) {
      changes.push({ line: i + 1, text: r.text });
      count += r.count;
    }
  });
  return { changes, count };
}

/** 列表批量：每行 `查找<TAB>替换`；空行/缺 TAB/空查找 跳过 */
export function parsePairs(src: string): { find: string; replaceWith: string }[] {
  const out: { find: string; replaceWith: string }[] = [];
  for (const raw of src.split(/\r?\n/)) {
    if (!raw.trim()) continue;
    const idx = raw.indexOf('\t');
    if (idx <= 0) continue;
    const find = raw.slice(0, idx);
    const replaceWith = raw.slice(idx + 1);
    if (find) out.push({ find, replaceWith });
  }
  return out;
}
