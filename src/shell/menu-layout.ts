import type { MenuDef } from './chrome';

// Markdown 三形态：源码（'edit' 编辑面）/ 渲染预览（'md'，严格只读）/ 即时渲染（'wysiwyg'）；
// 历史 'split' 会话值恢复为源码，不再有分屏形态。
// MD_PREVIEW_LIMIT 迁至 common/mode.ts 与 EDIT_LIMIT/WYSIWYG_LIMIT 同源
export function buildMenus(
  recentFiles: () => Array<{ path: string; isDir: boolean }>,
  /** 路线 B：Markdown 专属项的显示条件（活动标签是 Markdown 才出现）；缺省恒显示。 */
  markdownActive: () => boolean = () => true,
  /** 路线 B：Word / 演示文稿的视图切换项只在该类文件活动时出现；缺省恒显示。 */
  office: { docx: () => boolean; pptx: () => boolean } = { docx: () => true, pptx: () => true },
): MenuDef[] {
  return [
    {
      label: 'menu.fileF',
      entries: () => [
        { action: 'file.newDraft' }, { action: 'file.openFile' }, { action: 'file.openFolder' },
        { label: 'menu.recent', children: () => {
          const items = recentFiles().slice(0, 10).map(r => ({ action: `file.recent:${r.path}` }));
          // 菜单项不支持右键：清理入口直接放在子菜单尾部；
          // 侧栏「最近」面板的行右键仍提供逐条移除。空列表不出现分隔线与清理项。
          return items.length ? [...items, { sep: true }, { action: 'file.recentClear' }] : items;
        } },
        { sep: true },
        { action: 'file.save' }, { action: 'file.saveAs' },
        { action: 'file.reload' },
        // Markdown 离线导出（仅 Markdown 标签可用；三种形态与草稿同口径）：非 Markdown 标签下整项隐身
        { action: 'file.exportDocx', when: markdownActive }, { action: 'file.exportPdf', when: markdownActive },
        { action: 'file.exportHtml', when: markdownActive }, { action: 'file.exportReview', when: markdownActive },
        { sep: true },
        { action: 'file.reopen' }, { action: 'file.openDefaultDir' },
        { action: 'file.closeTab' }, { action: 'file.exit' },
      ],
    },
    {
      label: 'menu.editF',
      entries: () => [
        { action: 'edit.undo' }, { action: 'edit.redo' },
        { sep: true },
        { action: 'edit.cut' }, { action: 'edit.copy' }, { action: 'edit.paste' }, { action: 'edit.selectAll' },
        { sep: true },
        { action: 'edit.format' }, { action: 'edit.textTransform' }, { action: 'edit.column' }, { action: 'edit.toggleComment' },
        { sep: true },
        // 全局只读是编辑开关（作用所有标签），归编辑而非工具
        { action: 'view.readOnly' },
      ],
    },
    {
      label: 'menu.searchF',
      entries: () => [
        { action: 'find.find' }, { action: 'find.findInFiles' },
        { sep: true },
        { action: 'find.replace' }, { action: 'find.replacePreview' },
        { sep: true },
        { action: 'find.goto' },
      ],
    },
    {
      label: 'menu.viewF',
      entries: () => [
        { action: 'view.text' },
        { action: 'view.richDocx', when: office.docx },
        { action: 'view.slides', when: office.pptx },
        { action: 'view.pptxText', when: office.pptx },
        { label: 'menu.markdown', when: markdownActive, children: () => [
          { action: 'view.mdSource' }, { action: 'view.mdPreview' }, { action: 'view.mdWysiwyg' },
          { sep: true },
          { action: 'view.mdFocusMode' }, { action: 'view.mdTypewriterMode' },
        ] },
        { sep: true },
        { action: 'view.toggleTree' },
        { sep: true },
        { action: 'view.minimap' },
        // 列标尺与列标线是可选开关：只在当前视图是等宽文本（源码 / 流式查看面）时可点
        { action: 'view.toggleRuler' },
        { action: 'view.toggleColumnMarkers' },
        { action: 'view.lineNumbers' },
        { action: 'view.invisible' },
        { action: 'view.wrap' },
        { sep: true },
        // 外观统一收口（菜单梳理）：主题/文字大小/字体原横跨视图与工具两个菜单；
        // 四行都是「组名 + 控件」的同构行（主题行同样并入内联分组），行间不再夹分隔线
        { label: 'menu.appearance', children: () => [
          { action: 'view.theme' },
          { action: 'view.zoomIn' }, { action: 'view.zoomOut' }, { action: 'view.zoomReset' },
          { action: 'tools.importFont' }, { action: 'tools.fontReset' },
        ] },
      ],
    },
    {
      label: 'menu.toolsF',
      entries: () => [
        // 命令面板入口只保留工具栏图标与 Ctrl+Shift+P（去重：菜单项与图标重复）
        // 独立工作流类工具（双文件比较/图床/备份）与面板入口
        { action: 'file.compare' },
        { action: 'tools.textJobs' },
        { action: 'tools.snapshotHistory' },
        { action: 'tools.protectionCopies' },
        { action: 'tools.recentChanges' },
        { action: 'tools.assetInventory', when: markdownActive },
        { action: 'tools.chapterDivide', when: markdownActive },
        { action: 'tools.imageHost' },
        { action: 'tools.openBackup' },
        { sep: true },
        { action: 'tools.settings' },
      ],
    },
    {
      label: 'menu.helpF',
      entries: () => [
        { action: 'help.manual' },
        { action: 'help.shortcuts' },
        { sep: true },
        { action: 'help.about' },
      ],
    },
  ];
}
