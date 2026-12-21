// replace —— 查找替换引擎：列范围限定 + 列表批量，纯函数便于单测
// 供编辑缓冲（EditView）调用：逐行计算替换后的整行文本，由调用方映射为 CM6 changes。
import { buildFindRegex, findAllIn } from '../common/findall';
import {
  createChangePreview,
  type ChangePreview,
  type ChangePreviewItem,
  type ChangeSourceRef,
} from '../common/change-preview';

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

/**
 * 替换用正则：复用 buildFindRegex（恒带 u、Unicode 环视全字边界、拒绝跨端不支持的环视/反向引用）。
 * 非法或不支持的表达式抛错，不退化为字面量。
 */
export function buildReplaceRegex(o: Pick<ReplaceOpts, 'find' | 'caseSensitive' | 'wholeWord' | 'regex'>): RegExp {
  const re = buildFindRegex(o.find, o);
  return new RegExp(re.source, re.flags.includes('g') ? re.flags : re.flags + 'g');
}

/**
 * 单行替换：先在整行上按统一规则（与查找/高亮同源）确定原文半开范围与全字边界，
 * 再筛选完整落在 [colStart-1, colEnd) 窗口内的命中；正则捕获保留整行原文上下文。
 * 返回 null 表示无变化；text 为替换后的整行文本（不含换行符），count 为命中次数。
 */
export function replaceInLine(line: string, o: ReplaceOpts): { text: string; count: number } | null {
  if (!o.find) return null;
  const w0 = Math.max(0, (o.colStart ?? 1) - 1);
  const w1 = Math.min(line.length, o.colEnd ?? line.length);
  if (w0 >= w1 && (o.colStart !== undefined || o.colEnd !== undefined)) return null;
  const scoped = o.colStart !== undefined || o.colEnd !== undefined;
  let rebuilt = '';
  let last = 0;
  let count = 0;

  if (o.regex) {
    // 非法或跨端不支持的正则显式抛错，不静默吞掉。
    const re = buildReplaceRegex(o);
    for (const m of line.matchAll(re)) {
      const from = m.index;
      const to = from + m[0].length;
      if (scoped && (from < w0 || to > w1)) continue;
      if (from < last) continue;
      rebuilt += line.slice(last, from);
      rebuilt += expandReplacement(o.replaceWith, m);
      last = to;
      count++;
      if (o.limit && count >= o.limit) break;
    }
    if (!count) return null;
    rebuilt += line.slice(last);
    return { text: rebuilt, count };
  }

  // 字面量模式直接复用 findAllIn（逐码点折叠、ς/σ 归一、İ 展开映射与代理对全字边界完全一致）。
  for (const m of findAllIn(line, o.find, o)) {
    if (scoped && (m.from < w0 || m.to > w1)) continue;
    if (m.from < last) continue;
    rebuilt += line.slice(last, m.from);
    rebuilt += o.replaceWith;
    last = m.to;
    count++;
    if (o.limit && count >= o.limit) break;
  }
  if (!count) return null;
  rebuilt += line.slice(last);
  return { text: rebuilt, count };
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

/** 计算 UTF-16 偏移对应的 1-based 行列。 */
function offsetToLineCol(text: string, offset: number): { line: number; col: number } {
  let line = 1;
  let lastNl = -1;
  const end = Math.min(offset, text.length);
  for (let i = 0; i < end; i++) {
    if (text.charCodeAt(i) === 10) {
      line++;
      lastNl = i;
    }
  }
  return { line, col: end - lastNl };
}

/**
 * 为单文档生成冻结替换差异预览：逐处计算原文、替换文字与行列号。
 * 正则模式保留完整捕获组展开；非法/不支持的正则显式抛错。
 */
export function buildReplacePreview(
  text: string,
  sourceRef: ChangeSourceRef,
  o: ReplaceOpts & { previewId: string; readOnly?: boolean },
): ChangePreview {
  const items: ChangePreviewItem[] = [];
  if (!o.find) {
    return createChangePreview({
      previewId: o.previewId,
      direction: 'applyReplace',
      sourceRefs: [sourceRef],
      items,
      targetPolicy: o.readOnly ? 'readonly' : 'singleDoc',
      reason: 'EMPTY_PATTERN',
    });
  }
  const hasRange = o.colStart !== undefined || o.colEnd !== undefined;
  const lineBounds: { start: number; end: number }[] = [];
  if (hasRange) {
    let start = 0;
    while (start <= text.length) {
      const nl = text.indexOf('\n', start);
      const end = nl === -1 ? text.length : nl;
      lineBounds.push({ start, end });
      if (nl === -1) break;
      start = nl + 1;
    }
  }
  const inColRange = (from: number, to: number): boolean => {
    if (!hasRange) return true;
    const w0Off = Math.max(0, (o.colStart ?? 1) - 1);
    const w1Off = o.colEnd;
    for (const lb of lineBounds) {
      if (from >= lb.start && to <= lb.end) {
        const w0 = lb.start + w0Off;
        const w1 = w1Off === undefined ? lb.end : Math.min(lb.end, lb.start + w1Off);
        return w0 < w1 && from >= w0 && to <= w1;
      }
    }
    return false;
  };
  let seq = 0;
  let last = 0;
  if (o.regex) {
    const re = buildReplaceRegex(o);
    for (const m of text.matchAll(re)) {
      const from = m.index;
      const to = from + m[0].length;
      if (from < last || !inColRange(from, to)) continue;
      const pos = offsetToLineCol(text, from);
      items.push({
        id: `${o.previewId}-${++seq}`,
        filePath: sourceRef.path,
        from,
        to,
        line: pos.line,
        col: pos.col,
        beforeText: m[0],
        afterText: expandReplacement(o.replaceWith, m),
        selectable: !o.readOnly,
        ...(o.readOnly ? { reason: 'TARGET_READONLY' } : {}),
      });
      last = to;
      if (o.limit && seq >= o.limit) break;
    }
  } else {
    for (const m of findAllIn(text, o.find, o)) {
      if (m.from < last || !inColRange(m.from, m.to)) continue;
      const pos = offsetToLineCol(text, m.from);
      items.push({
        id: `${o.previewId}-${++seq}`,
        filePath: sourceRef.path,
        from: m.from,
        to: m.to,
        line: pos.line,
        col: pos.col,
        beforeText: text.slice(m.from, m.to),
        afterText: o.replaceWith,
        selectable: !o.readOnly,
        ...(o.readOnly ? { reason: 'TARGET_READONLY' } : {}),
      });
      last = m.to;
      if (o.limit && seq >= o.limit) break;
    }
  }
  return createChangePreview({
    previewId: o.previewId,
    direction: 'applyReplace',
    sourceRefs: [sourceRef],
    items,
    targetPolicy: o.readOnly ? 'readonly' : 'singleDoc',
  });
}
