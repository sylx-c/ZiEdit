import { Schema, type MarkSpec, type Node as PmNode, type NodeSpec } from 'prosemirror-model';
import { tableNodes } from 'prosemirror-tables';
import { t } from '../../common/i18n';
import { safeHtmlColorStyle } from './html-policy';

const rawAttribute = { default: '' } as const;
const sourceAttribute = { default: '' } as const;

const nodes: Record<string, NodeSpec> = {
  doc: { content: 'block+' },
  text: { group: 'inline' },
  paragraph: {
    content: 'inline*', group: 'block',
    parseDOM: [{ tag: 'p' }],
    toDOM: () => ['p', 0],
  },
  heading: {
    content: 'inline*', group: 'block', defining: true,
    attrs: { level: { default: 1 }, markup: { default: 'atx' } },
    parseDOM: [1, 2, 3, 4, 5, 6].map(level => ({
      tag: `h${level}`, attrs: { level, markup: 'atx' },
    })),
    toDOM: node => [`h${node.attrs.level}`, 0],
  },
  blockquote: {
    content: 'block+', group: 'block', defining: true,
    attrs: { depth: { default: 1 } },
    parseDOM: [{ tag: 'blockquote' }],
    toDOM: () => ['blockquote', 0],
  },
  callout: {
    content: 'block+', group: 'block', defining: true,
    // type：提示类型名（大写）；title：自定义标题（空串表示用类型名作标题）；fold：'' 不折叠，'+' 默认展开可折叠，'-' 默认折叠
    attrs: { type: { default: 'NOTE' }, title: { default: '' }, fold: { default: '' } },
    toDOM: node => ['blockquote', { 'data-callout': String(node.attrs.type).toLowerCase() }, 0],
  },
  bullet_list: {
    content: '(list_item | task_item)+', group: 'block', defining: true,
    attrs: { tight: { default: true }, markup: { default: '-' } },
    parseDOM: [{ tag: 'ul' }],
    toDOM: () => ['ul', 0],
  },
  ordered_list: {
    content: '(list_item | task_item)+', group: 'block', defining: true,
    attrs: { tight: { default: true }, order: { default: 1 }, markup: { default: '.' } },
    parseDOM: [{ tag: 'ol', getAttrs: (dom: HTMLElement) => {
      // DOM 边界校验（拖入的 HTML 不经粘贴白名单）：非数字 / 非正整数的 start 不得变成 NaN
      const start = Number(dom.getAttribute('start'));
      return { order: dom.hasAttribute('start') && Number.isInteger(start) && start >= 1 ? start : 1 };
    } }],
    toDOM: node => ['ol', node.attrs.order === 1 ? {} : { start: node.attrs.order }, 0],
  },
  list_item: {
    content: 'block+', defining: true,
    parseDOM: [{ tag: 'li' }], toDOM: () => ['li', 0],
  },
  task_item: {
    content: 'block+', defining: true,
    attrs: { checked: { default: false } },
    toDOM: node => ['li', { 'data-task': node.attrs.checked ? 'checked' : 'unchecked' }, 0],
  },
  code_block: {
    content: 'text*', group: 'block', marks: '', code: true, defining: true,
    attrs: {
      lang: sourceAttribute,
      fence: { default: '`' },
      fenceLength: { default: 3 },
      markup: { default: 'fence' },
    },
    parseDOM: [{ tag: 'pre', preserveWhitespace: 'full' }],
    toDOM: node => ['pre', ['code', { 'data-language': node.attrs.lang || null }, 0]],
  },
  horizontal_rule: {
    group: 'block', atom: true,
    parseDOM: [{ tag: 'hr' }], toDOM: () => ['hr'],
  },
  math_block: {
    group: 'block', atom: true, marks: '',
    attrs: { source: sourceAttribute, display: { default: true }, markup: { default: '$$' } },
    toDOM: node => ['div', { 'data-math': 'block', 'data-source': node.attrs.source }],
  },
  math_inline: {
    inline: true, group: 'inline', atom: true, marks: '',
    attrs: { source: sourceAttribute, display: { default: false }, markup: { default: '$' } },
    toDOM: node => ['span', { 'data-math': 'inline', 'data-source': node.attrs.source }],
  },
  mermaid_block: {
    group: 'block', atom: true, marks: '', attrs: { source: sourceAttribute },
    toDOM: node => ['div', { 'data-mermaid': '', 'data-source': node.attrs.source }],
  },
  front_matter: {
    group: 'block', atom: true, marks: '', attrs: { raw: rawAttribute },
    toDOM: node => ['section', { 'data-front-matter': '', 'data-raw': node.attrs.raw },
      ['pre', { class: 'md-front-matter-source' }, String(node.attrs.raw)]],
  },
  // 脚注定义：正文区之后紧跟一个返回标记（↩），跳回正文里引用它的地方；标记是静态 DOM，不进文档内容。
  // 跳转按标签配对，见 input-rules.ts 的结构插件。
  footnote_def: {
    content: 'block+', group: 'block', defining: true,
    attrs: { label: { default: '' } },
    toDOM: node => ['section', { 'data-footnote-def': node.attrs.label },
      ['button', { type: 'button', class: 'md-footnote-back', 'data-footnote-back': node.attrs.label, contenteditable: 'false',
        title: t('md.footnoteBack'), 'aria-label': t('md.footnoteBack') }, '↩'],
      ['div', { class: 'md-footnote-body' }, 0]],
  },
  // 脚注引用：可聚焦的链接语义（回车 / 空格触发跳转），点击跳到同标签的脚注定义。
  footnote_ref: {
    inline: true, group: 'inline', atom: true, marks: '', attrs: { label: { default: '' } },
    toDOM: node => ['sup', { 'data-footnote-ref': node.attrs.label, role: 'link', tabindex: '0',
      title: t('md.footnoteJump'), 'aria-label': `${t('md.footnoteJump')} ${node.attrs.label}`.trim() }, `[${node.attrs.label}]`],
  },
  toc: {
    group: 'block', atom: true,
    toDOM: () => ['nav', { 'data-toc': '' }],
  },
  details: {
    content: 'details_summary? block+', group: 'block', defining: true,
    attrs: { open: { default: false } },
    toDOM: node => ['details', node.attrs.open ? { open: '' } : {}, 0],
  },
  details_summary: {
    content: 'inline*', defining: true,
    toDOM: () => ['summary', 0],
  },
  // 原文 <center>/<div align>/<p align> 的语义投影。标签形状只用于确定性写回，绝不透传其他属性。
  html_align: {
    content: 'block+', group: 'block', defining: true,
    attrs: { tag: { default: 'div' }, align: { default: 'center' } },
    toDOM: node => ['div', { 'data-md-align': node.attrs.align }, 0],
  },
  image: {
    inline: true, group: 'inline', atom: true,
    attrs: {
      src: sourceAttribute, alt: sourceAttribute, title: { default: null },
      width: { default: null }, height: { default: null },
    },
    parseDOM: [{ tag: 'img[src]', getAttrs: (dom: HTMLElement) => ({
      src: dom.getAttribute('src'), alt: dom.getAttribute('alt'), title: dom.getAttribute('title'),
      width: dom.getAttribute('width'), height: dom.getAttribute('height'),
    }) }],
    toDOM: node => ['span', { 'data-image-placeholder': '', role: 'img', 'aria-label': String(node.attrs.alt ?? '') }, String(node.attrs.alt || 'Image')],
  },
  hard_break: {
    inline: true, group: 'inline', atom: true,
    parseDOM: [{ tag: 'br' }], toDOM: () => ['br'],
  },
  raw_block: {
    content: 'text*', group: 'block', marks: '', atom: true, code: true, defining: true,
    toDOM: () => ['pre', { 'data-raw-block': '' }, 0],
  },
  raw_inline: {
    content: 'text*', inline: true, group: 'inline', marks: '', atom: true, code: true,
    toDOM: () => ['code', { 'data-raw-inline': '' }, 0],
  },
  ...tableNodes({
    tableGroup: 'block', cellContent: 'block+',
    cellAttributes: {
      align: {
        default: null,
        // 对齐写进行内样式（并留 data-align 供样式与外部读取）：左 / 中 / 右在渲染面直接生效
        setDOMAttr: (value, attrs) => {
          if (!value) return;
          attrs.style = `text-align:${value}`;
          attrs['data-align'] = value;
        },
      },
    },
  }),
};

const marks: Record<string, MarkSpec> = {
  strong: { parseDOM: [{ tag: 'strong' }, { tag: 'b' }], toDOM: () => ['strong', 0] },
  em: { parseDOM: [{ tag: 'em' }, { tag: 'i' }], toDOM: () => ['em', 0] },
  strikethrough: { parseDOM: [{ tag: 'del' }, { tag: 's' }], toDOM: () => ['del', 0] },
  code: { code: true, parseDOM: [{ tag: 'code' }], toDOM: () => ['code', 0] },
  // 键帽 <kbd>：白名单里的独立行内语义，不是行内代码——映射成 code 会让保存后的源码从 <kbd>Ctrl</kbd> 变成 `Ctrl`
  keyboard: { parseDOM: [{ tag: 'kbd' }], toDOM: () => ['kbd', 0] },
  link: {
    attrs: { href: sourceAttribute, title: { default: null }, refId: { default: null } }, inclusive: false,
    parseDOM: [{ tag: 'a[href]', getAttrs: (dom: HTMLElement) => ({
      href: dom.getAttribute('href'), title: dom.getAttribute('title'), refId: null,
    }) }],
    toDOM: mark => ['a', { 'data-md-link': '', title: mark.attrs.title }, 0],
  },
  highlight: { parseDOM: [{ tag: 'mark' }], toDOM: () => ['mark', 0] },
  superscript: { parseDOM: [{ tag: 'sup' }], toDOM: () => ['sup', 0] },
  subscript: { parseDOM: [{ tag: 'sub' }], toDOM: () => ['sub', 0] },
  underline: { parseDOM: [{ tag: 'u' }], toDOM: () => ['u', 0] },
  text_color: {
    attrs: { color: { default: '' } },
    // DOM 边界校验（拖入的 HTML 不经粘贴白名单）：data-md-color 会原样进 style，只收单个静态颜色
    parseDOM: [{ tag: 'span[data-md-color]', getAttrs: (dom: HTMLElement) => {
      const color = safeHtmlColorStyle(`color:${dom.getAttribute('data-md-color') ?? ''}`);
      return color ? { color } : false;
    } }],
    toDOM: mark => ['span', { 'data-md-color': mark.attrs.color, style: `color:${mark.attrs.color}` }, 0],
  },
};

/** The only persistent Markdown document schema. UI and renderer state never enters it. */
export const markdownSchema = new Schema({ nodes, marks });
export type MarkdownNode = PmNode;
