// icons —— 图标库与品牌标（16×16 网格自绘 SVG，无任何模块依赖）

// ── 图标库（16×16 网格） ──
// 编辑/格式化/换行/文字/文本视图/列模式六枚用直角几何 + miter 连接，
// 不再引入斜线/弧线；实物工具语义保留（编辑=文档+光标、格式化=缩进阶梯、换行=直角折返）。
export const ICONS = {
  // 粗竖 + 阶梯双碗：右缘在腰部收进，避免读成表格网格。
  bold: '<path class="solid" d="M3 2h3v12H3z"/><path d="M6 3h4v1h1v2h-1v1H6M6 8h5v1h1v3h-1v1H6"/>',
  italic: '<path d="M6 2h7M3 14h7M10 2L6 14"/>',
  strike: '<path d="M12 3H5v1H4v2h1v1h6v2h1v3h-1v1H4"/><path class="sec" d="M2 8h12"/>',
  inlineCode: '<path d="M5 4L1 8l4 4M11 4l4 4-4 4M9 2L7 14"/>',
  codeBlock: '<path d="M2 2h12v12H2zM6 6L4 8l2 2M10 6l2 2-2 2"/>',
  link: '<path d="M7 5V2h7v7h-3M9 11v3H2V7h3M5 11l6-6"/>',
  table: '<path d="M2 2h12v12H2zM2 6h12M2 10h12M6 2v12M10 2v12"/>',
  heading: '<path d="M3 2v12M11 2v12M3 8h8M13 10h2v4"/>',
  tableRow: '<path d="M2 2h12v12H2zM2 6h12M2 10h12"/><path class="sec" d="M8 2v12"/>',
  tableColumn: '<path d="M2 2h12v12H2zM6 2v12M10 2v12"/><path class="sec" d="M2 8h12"/>',
  arrowUp: '<path d="M8 14V2M3 7l5-5 5 5"/>',
  arrowDown: '<path d="M8 2v12M3 9l5 5 5-5"/>',
  arrowLeft: '<path d="M14 8H2M7 3L2 8l5 5"/>',
  arrowRight: '<path d="M2 8h12M9 3l5 5-5 5"/>',
  newFile: '<path class="body" d="M4 1.8h5.2L13 5.6v8.6H4z"/><path class="solid" d="M9.2 1.8v3.8H13z"/><path class="sec" d="M6.4 8.2h3.2M6.4 10.4h3.2"/>',
  open: '<path class="body" d="M1.8 3.8h4.8l1.5 2h6.1v8.4H1.8z"/><path class="sec" d="M1.8 7.2h12.4"/>',
  save: '<path class="body" d="M2.4 2.4h8.6l2.6 2.6v8.6H2.4z"/><path class="solid" d="M5.2 2.4h5.4v3.4H5.2z"/><path class="sec" d="M4.6 13.6V9.4h6.8v4.2"/>',
  saveAs: '<path class="body" d="M2.4 2.4h8.6l2.6 2.6v8.6H2.4z"/><path class="solid" d="M5.2 2.4h5.4v3.4H5.2z"/><path class="sec" d="M4.6 13.6V9.4h4.4"/><path class="solid" d="M9.6 13.8l3-3 1.6 1.6-3 3h-1.6z"/>',
  undo: '<path class="solid" d="M6.8 2.4L2.4 6.6l4.4 4.2z"/><path d="M2.6 6.6h6.6a3.8 3.8 0 010 7.6H6.2"/>',
  redo: '<path class="solid" d="M9.2 2.4l4.4 4.2-4.4 4.2z"/><path d="M13.4 6.6H6.8a3.8 3.8 0 000 7.6h3"/>',
  cut: '<circle cx="4.2" cy="4.2" r="1.9"/><circle cx="4.2" cy="11.8" r="1.9"/><path class="sec" d="M5.7 5.4L13.8 12.2M5.7 10.6L13.8 3.8"/>',
  copy: '<path class="sec" d="M5.8 1.8h6.4v8.6H5.8z"/><path class="body" d="M3.8 5.6h6.4v8.6H3.8z"/>',
  paste: '<path class="body" d="M3 3.4h10v10.8H3z"/><path class="solid" d="M6 1.8h4v2.6H6z"/><path class="sec" d="M5.4 7.4h5.2M5.4 9.8h5.2M5.4 12.2h3.4"/>',
  find: '<circle class="body" cx="6.8" cy="6.8" r="4.2"/><path class="handle" d="M10.2 10.2L14 14"/>',
  replace: '<path d="M2.4 5.4h9.2"/><path class="solid" d="M11.4 3.2l2.4 2.2-2.4 2.2z"/><path class="sec" d="M13.6 10.6H4.4"/><path class="solid" d="M4.6 8.4l-2.4 2.2 2.4 2.2z"/>',
  goto: '<path class="sec" d="M2.2 3.4h11.6M2.2 7h11.6M2.2 10.6h6.2"/><path d="M12 9.2v4.6"/><path class="solid" d="M10.2 12l1.8 2.2 1.8-2.2z"/>',
  text: '<path class="body" d="M2.6 2.6h10.8v10.8H2.6z"/><path class="sec" d="M5 6h6M5 9.4h4.2"/>',
  grid: '<path d="M2.4 3.4h11.2v9.2H2.4z"/><path class="sec" d="M2.4 8h11.2M6.1 3.4v9.2M9.9 3.4v9.2"/>',
  column: '<path class="body" d="M3.2 2.6h3.6v10.8H3.2z"/><path class="sec" d="M8.4 3.6h4M8.4 6.2h3M8.4 8.8h4M8.4 11.4h3"/>',
  cmd: '<path d="M2.8 4.6l3.6 3.4-3.6 3.4"/><path class="sec" d="M8.6 12.4h4.6"/>',
  theme: '<circle cx="8" cy="8" r="5.4"/><path class="fill" d="M8 2.6a5.4 5.4 0 010 10.8z"/>',
  folder: '<path d="M1.9 3.9h4.7l1.5 1.9h6v8.3H1.9z"/><path class="sec" d="M1.9 7.1h12.2"/>',
  star: '<path d="M8 1.8l1.9 4 4.3.6-3.1 3 .7 4.3L8 11.6l-3.8 2.1.7-4.3-3.1-3 4.3-.6z"/>',
  clock: '<circle cx="8" cy="8" r="5.6"/><path d="M8 4.6V8l2.4 1.6"/>',
  swap: '<path d="M3 5.4h8.6"/><path class="solid" d="M11.4 3.2l2.4 2.2-2.4 2.2z"/><path class="sec" d="M13 10.6H4.4"/><path class="solid" d="M4.6 8.4l-2.4 2.2 2.4 2.2z"/>',
  settings: '<circle cx="8" cy="8" r="2.2"/><path class="sec" d="M8 1.6v2M8 12.4v2M1.6 8h2M12.4 8h2M3.4 3.4l1.4 1.4M11.2 11.2l1.4 1.4M12.6 3.4l-1.4 1.4M4.8 11.2l-1.4 1.4"/>',
  // 视图模式/装饰图标（原先共用 text/find，命令面板不可辨）
  mdSource: '<path class="body" d="M4.2 1.9h5l3.2 3.1v9.1H4.2z"/><path class="fold" d="M9.2 1.9v3.1h3.2z"/><path class="sec" d="M6.2 8.8l-1.4 1.4 1.4 1.4M9.2 8.8l1.4 1.4-1.4 1.4"/>',
  mdPreview: '<path class="body" d="M4.2 1.9h5l3.2 3.1v9.1H4.2z"/><path class="fold" d="M9.2 1.9v3.1h3.2z"/><path class="sec" d="M6 8.4h4M6 10.2h4"/><path class="solid" d="M6 12.4h2.6"/>',
  mdWysiwyg: '<path class="body" d="M4.2 1.9h5l3.2 3.1v9.1H4.2z"/><path class="fold" d="M9.2 1.9v3.1h3.2z"/><path class="sec" d="M6 8h3.6M6 10h2.2"/><path class="sec" d="M7.6 12.6l3.8-3.8 1.6 1.6-3.8 3.8-2 .6z"/>',
  minimap: '<path d="M2.4 3.2h7.2v9.6H2.4z"/><path class="sec" d="M3.6 5.2h3.6M3.6 7.2h2.6M3.6 9.2h3.2M3.6 11.2h2"/><path class="body" d="M11.2 3.2h2.4M11.2 6h2.4M11.2 8.8h2.4M11.2 11.6h2.4"/>',
  ruler: '<path d="M2.2 5.8h11.6v4.8H2.2z"/><path class="sec" d="M4.6 5.8v1.9M7 5.8v1.9M9.4 5.8v1.9M11.8 5.8v1.9"/>',
  tableRemove: '<path class="body" d="M3.2 4.4h9.6"/><path d="M6.2 4.4V2.8h3.6v1.6"/><path d="M4.4 4.4l.7 8.8h5.8l.7-8.8"/><path class="sec" d="M6.7 6.8v4.4M9.3 6.8v4.4"/>',
  invisible: '<path d="M1.8 8s2.4-4 6.2-4 6.2 4 6.2 4-2.4 4-6.2 4S1.8 8 1.8 8z"/><circle class="sec" cx="8" cy="8" r="1.8"/>',
  editMode: '<path class="body" d="M2.8 2.8h10.4v10.4H2.8z"/><path class="sec" d="M8 5v6M6.4 5h3.2M6.4 11h3.2"/>',
  format: '<path class="sec" d="M2.8 4.4h4.4M6 8h4.4M9.2 11.6h4"/>',
  info: '<circle cx="8" cy="8" r="5.6"/><path class="sec" d="M8 7.4v4"/><path class="solid" d="M8 4.6v.4"/>',
  font: '<path class="sec" d="M2.8 5h5.2M2.8 8.2h3.6M2.8 11.4h5.2"/><path class="solid" d="M11.6 6.8V2.6M10 4.4l1.6-1.8 1.6 1.8M11.6 9.2v4.2M10 11.6l1.6 1.8 1.6-1.8"/>',
  wrap: '<path d="M2.6 3.8h10.8M2.6 12.2h10.8"/><path d="M2.6 8h6.8"/><path class="solid" d="M9.8 6.2l2 1.8-2 1.8"/>',
  // 窗口控制（右上角）：最大化 = 单框；向下还原 = 前后两个错位的框（后框只露出上边与右边）
  winMaximize: '<path d="M3.5 3.5h9v9h-9z"/>',
  winRestore: '<path d="M2.5 5.5h8v8h-8z"/><path d="M5.5 5.5v-3h8v8h-3"/>',
  // 视图阅读类动作（图片 / PDF / Word / 对比的中段）：同一栅格、同一笔画，全部为自绘直角几何。
  // 旋转：箭头在方框上方，左旋箭头向左、右旋箭头向右
  rotLeft: '<path class="body" d="M5.5 6.5h7v7h-7z"/><path d="M9.5 3.5h-6"/><path class="solid" d="M3.9 1.3L1.7 3.5l2.2 2.2z"/>',
  rotRight: '<path class="body" d="M3.5 6.5h7v7h-7z"/><path d="M6.5 3.5h6"/><path class="solid" d="M12.1 1.3l2.2 2.2-2.2 2.2z"/>',
  // 纸张外观：一页纸，下半页着色（原样白纸 / 跟随主题）
  paper: '<path class="body" d="M4.2 1.9h5l3.2 3.1v9.1H4.2z"/><path class="sec" d="M9.2 1.9v3.1h3.2z"/><path class="solid" d="M5.4 9h6v3.9h-6z"/>',
  // 修订明细：三行正文，末行带一处修订标记
  revisions: '<path class="sec" d="M2.6 4h10.8M2.6 8h10.8M2.6 12h5.6"/><path class="solid" d="M10.2 10.4h3.6v3.2h-3.6z"/>',
  // 全部展开 / 全部折叠：清单三行，左侧加号 / 减号
  expandAll: '<path class="sec" d="M6 4h7.4M6 8h7.4M6 12h7.4"/><path d="M3.3 2.6v4.8M.9 5h4.8"/>',
  collapseAll: '<path class="sec" d="M6 4h7.4M6 8h7.4M6 12h7.4"/><path d="M.9 5h4.8"/>',
} as const;

export function icon(name: keyof typeof ICONS, cls = ''): string {
  return `<svg class="ic ${cls}" viewBox="0 0 16 16" aria-hidden="true">${ICONS[name]}</svg>`;
}

// ── ZiEdit 品牌标：Z 与插入光标组成 "Zi" ──
// 512 主图 icons/icon-master.svg 的 16 栅格版：深石墨底 #1C2027 + 白 Z + 蓝光标 #6FA8E8；
// 标题栏 / 关于 / 欢迎页三处统一，45° 斜画等重笔画，16px 下光标约 1px 仍可辨。
export function brandSvg(cls = ''): string {
  return (
    `<svg class="brand ${cls}" viewBox="0 0 16 16" aria-hidden="true">` +
    '<rect x="0.5" y="0.5" width="15" height="15" rx="3.5" fill="#1C2027"/>' +
    '<path d="M3.1 4.3h7.5v1.8L6.9 9.9h3.7v1.9H3.1V9.9h1.1L8 6.1H3.1Z" fill="#FFFFFF"/>' +
    '<rect x="11.75" y="4.6" width="1.2" height="6.8" fill="#6FA8E8"/>' +
    '</svg>'
  );
}
