// 转义公共实现（一事一处：common/escape）。

/** 字面量查找串转义为正则源（按原文匹配，不把用户输入当元字符）。 */
export function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** HTML 文本与双引号属性值的转义：& < > " ' 五个保留字符。 */
export function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
}
