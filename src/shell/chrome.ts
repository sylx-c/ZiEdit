// chrome —— 窗口 chrome 门面：图标 / 动作模型 / 标题栏 / 菜单栏与工具栏 / 命令面板与主题 / 对话框
// 各子模块按依赖方向严格分层无环：icons ← action-model / dialogs ← titlebar / menubar-toolbar / palette-theme。
// 历史导入方（`./chrome`）经此门面零改动；新代码建议直接 import 对应子模块。

export * from './icons';
export * from './action-model';
export * from './titlebar';
export * from './menubar-toolbar';
export * from './theme-tokens';
export type { PaletteFileItem, PaletteFileSource } from './palette-theme';
export * from './dialogs';
