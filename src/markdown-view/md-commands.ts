// markdown-view/md-commands —— Markdown 排版命令清单（类型 + 菜单顺序表），源码面与即时渲染面共用。
// 这里只是一张清单，不依赖任何编辑器内核：壳层的菜单（含即时渲染右键的「段落 ▸ / 格式 ▸」）经它取文案键与命令，
// 不必为了几张表把源码编辑器的整包代码拉进来。执行各走各的内核：源码面 mdformat.runMdFormat，即时渲染面 pm/format。
import type { CalloutType } from './pm/markdown-rules';


/** 格式命令（即时渲染面与源码面的段落 / 格式菜单取同一份清单） */
export type MdFormatCmd =
  | 'bold' | 'italic' | 'strike' | 'inlineCode' | 'underline' | 'highlight' | 'superscript' | 'subscript' | 'clearFormat' // 包裹类（选区 toggle）
  | 'h1' | 'h2' | 'h3' | 'h4' | 'h5' | 'h6' | 'paragraph' | 'promoteHeading' | 'demoteHeading'   // 标题类
  | 'quote' | 'callout' | `callout:${CalloutType}` | 'ul' | 'ol' | 'task'                         // 行前缀类
  | 'codeBlock' | 'hr' | 'link' | 'table' | 'mathBlock' | 'toc';                                 // 插入类（模板）

/** 行内格式命令（菜单顺序即此顺序）：[命令, 文案键] */
export const MD_INLINE_COMMANDS = [
  ['bold', 'md.bold'], ['italic', 'md.italic'], ['underline', 'md.underline'], ['inlineCode', 'md.inlineCode'],
  ['strike', 'md.strike'], ['highlight', 'md.highlight'], ['superscript', 'md.superscript'], ['subscript', 'md.subscript'],
  ['link', 'md.link'], ['clearFormat', 'md.clearFormat'],
] as const;
/** 段落结构命令（菜单顺序即此顺序）：[命令, 文案键] */
export const MD_BLOCK_COMMANDS = [
  ['h1', 'md.h1'], ['h2', 'md.h2'], ['h3', 'md.h3'], ['h4', 'md.h4'], ['h5', 'md.h5'], ['h6', 'md.h6'],
  ['paragraph', 'md.paragraph'], ['promoteHeading', 'md.promoteHeading'], ['demoteHeading', 'md.demoteHeading'],
  ['quote', 'md.quote'], ['callout:NOTE', 'md.calloutNOTE'], ['callout:TIP', 'md.calloutTIP'], ['callout:IMPORTANT', 'md.calloutIMPORTANT'],
  ['callout:WARNING', 'md.calloutWARNING'], ['callout:CAUTION', 'md.calloutCAUTION'],
  ['ul', 'md.list'], ['ol', 'md.orderedList'], ['task', 'md.taskList'],
  ['codeBlock', 'md.codeBlock'], ['mathBlock', 'md.mathBlock'], ['table', 'md.table'], ['hr', 'md.hr'], ['toc', 'md.toc'],
] as const;
