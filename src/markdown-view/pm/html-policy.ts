// 文件原文 HTML 的语义白名单。
// 这里只解析标签/属性，不创建或注入活动 DOM；未知或越界内容必须由调用方保留为 raw。
import type { MarkdownIt } from 'markdown-it';

export type HtmlAttributes = ReadonlyMap<string, string>;

export function htmlAttributes(source: string, md: MarkdownIt): Map<string, string> | null {
  const result = new Map<string, string>();
  const body = source.replace(/^<[a-z][\w-]*/i, '').replace(/\/?>$/, '');
  if (!body) return result;
  const pattern = /\s+([a-zA-Z_:][\w:.-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  let consumed = 0;
  for (const match of body.matchAll(pattern)) {
    if (match.index !== consumed) return null;
    const name = match[1]!.toLowerCase();
    if (result.has(name) || name.startsWith('on') || name === 'srcdoc') return null;
    result.set(name, (match[2] ?? match[3] ?? match[4] ?? '').replace(/&(?:#[xX]?[a-f0-9]+|[a-z][a-z0-9]*);/gi,
      entity => md.utils.unescapeAll(entity)));
    consumed = match.index + match[0].length;
  }
  return body.slice(consumed).trim() === '' ? result : null;
}

function numericSize(value: string | undefined): string | null {
  if (!value || !/^\d{1,4}$/.test(value)) return null;
  const size = Number(value);
  return size > 0 && size <= 4096 ? String(size) : null;
}

/** 仅接受无 CSS 能力的像素尺寸；百分比、url、expression、position 等一律落 raw。 */
function imageStyleSizes(style: string): { width: string | null; height: string | null } | null {
  if (!style.trim()) return { width: null, height: null };
  const sizes: { width: string | null; height: string | null } = { width: null, height: null };
  for (const declaration of style.split(';')) {
    if (!declaration.trim()) continue;
    const match = /^(width|height)\s*:\s*(\d{1,4})px$/i.exec(declaration.trim());
    if (!match) return null;
    const key = match[1]!.toLowerCase() as 'width' | 'height';
    if (sizes[key] !== null) return null;
    sizes[key] = numericSize(match[2]);
    if (sizes[key] === null) return null;
  }
  return sizes;
}

export function safeHtmlImageAttributes(attrs: HtmlAttributes, md: MarkdownIt): {
  src: string; alt: string; title: string | null; width: string | null; height: string | null;
} | null {
  for (const key of attrs.keys()) if (!['src', 'alt', 'title', 'width', 'height', 'style'].includes(key)) return null;
  const src = attrs.get('src') ?? '';
  if (!attrs.has('src') || !md.validateLink(src) || /^(?:javascript|vbscript|file|blob|about|chrome|resource|ms-|shell):/i.test(src.trim())) return null;
  let width = attrs.has('width') ? numericSize(attrs.get('width')) : null;
  let height = attrs.has('height') ? numericSize(attrs.get('height')) : null;
  if (attrs.has('width') && width === null || attrs.has('height') && height === null) return null;
  if (attrs.has('style')) {
    const sizes = imageStyleSizes(attrs.get('style') ?? '');
    if (!sizes || width !== null && sizes.width !== null || height !== null && sizes.height !== null) return null;
    width ??= sizes.width;
    height ??= sizes.height;
  }
  return { src, alt: attrs.get('alt') ?? '', title: attrs.get('title') ?? null, width, height };
}

/** span 只接受一个静态颜色声明，不接收 class/id/data/style 中的其他能力。 */
export function safeHtmlColorStyle(style: string): string | null {
  const match = /^\s*color\s*:\s*([^;]+?)\s*;?\s*$/i.exec(style);
  const value = match?.[1]?.trim() ?? '';
  if (/^#(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i.test(value)) return value.toLowerCase();
  if (/^(?:rgb|rgba|hsl|hsla)\([0-9.,%\s/-]+\)$/i.test(value) && !/[^\d.,%\s/()-]/i.test(value.replace(/^(?:rgb|rgba|hsl|hsla)/i, ''))) return value;
  return null;
}

export interface SafeHtmlAlign {
  tag: 'center' | 'div' | 'p';
  align: 'left' | 'center' | 'right';
}

export function safeHtmlAlignOpening(source: string, md: MarkdownIt): SafeHtmlAlign | null {
  const match = /^<(center|div|p)\b[^>]*>$/i.exec(source.trim());
  if (!match) return null;
  const tag = match[1]!.toLowerCase() as SafeHtmlAlign['tag'];
  const attrs = htmlAttributes(source.trim(), md);
  if (!attrs) return null;
  if (tag === 'center') return attrs.size === 0 ? { tag, align: 'center' } : null;
  if (attrs.size !== 1 || !attrs.has('align')) return null;
  const align = attrs.get('align')?.toLowerCase();
  return align === 'left' || align === 'center' || align === 'right' ? { tag, align } : null;
}
