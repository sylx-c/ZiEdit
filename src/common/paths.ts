// paths —— 标签路径形态裁决纯函数（伪标签适用矩阵的单一判决）。
// 纯函数无 DOM / IPC 依赖，便于单测（tests.test.ts）。
// 从 app.ts 顶层迁出：伪路径进 text_open 会以 ERROR_INVALID_NAME（os error 123）
// 失败并弹 E1001，判决必须收口在一处供全部「进入编辑/保存/规范化」入口共用。

/** 本地路径规范化（与 TabStore 归一化同义：Windows 统一反斜杠） */
export function normLocal(p: string): string {
  return /^[A-Za-z]:[\\/]/.test(p) ? p.replace(/\//g, '\\') : p;
}

/** 按目录自身的分隔符拼接名称。目录无分隔符时用正斜杠。 */
export function joinPath(dir: string, name: string): string {
  const slash = dir.lastIndexOf('/');
  const back = dir.lastIndexOf('\\');
  const sep = back > slash ? '\\' : '/';
  const base = dir.replace(/[\\/]+$/, '');
  return base ? base + sep + name : name;
}

/** 父目录（盘符根兜底为带分隔符形态，如 C:\） */
export function dirOf(p: string): string {
  const d = p.replace(/[\\/][^\\/]+$/, '');
  return /^[A-Za-z]:$/.test(d) ? d + '\\' : d;
}

/** 冲突对比伪标签前缀：A 侧是内存中的当前编辑（无路径），后面跟 encodeURIComponent 的磁盘路径。
 *  形态声明在此（纯函数模块），标签标题/会话持久化/伪标签判决共用同一真相源。 */
export const CONFLICT_COMPARE_PREFIX = 'compare-conflict://';

export function isConflictCompare(p: string): boolean {
  return p.startsWith(CONFLICT_COMPARE_PREFIX);
}

/** 真实磁盘文件（排除草稿/对比/尾随台伪标签） */
export function isRealFilePath(p: string): boolean {
  return !p.startsWith('draft://') && !p.startsWith('compare://') && !isConflictCompare(p) && p !== 'tail://';
}

/** 不可编辑的伪标签（对比 compare:// / 冲突对比 / 尾随台 tail://）——无对应磁盘文件。
 *  编辑面入口与状态栏可点格（COL 灯/模式格）统一经此判决设防（
 *  查看⇄编辑切换入口已删，判决服务于编辑类动作与状态栏交互）：
 *  伪路径进 text_open 会以 ERROR_INVALID_NAME（os error 123）失败并弹 E1001。 */
export function isVirtualTab(p: string): boolean {
  return p.startsWith('compare://') || isConflictCompare(p) || p === 'tail://';
}

/** 目录跟随判决：活动标签决定树根。
 *  返回 'keep' = 保持现根不动；null = 树清空；字符串 = 应换根到该目录。
 *  切标签/关标签/会话恢复同口径；真实文件标签跟到其目录。
 *  伪路径标签（草稿/对比/尾随台）按 hasRealTabs 分岔——仍有真实文件标签存续则
 *  保持现根（切到草稿不应动树）；仅剩伪标签时树清空回空态（显式根豁免在 app 层）。 */
export function deriveTreeRoot(
  activePath: string | null,
  currentRoot: string | null,
  hasRealTabs = true,
): 'keep' | null | string {
  if (activePath == null) return null;
  if (!isRealFilePath(activePath)) return hasRealTabs ? 'keep' : null;
  const dir = normLocal(dirOf(activePath));
  return dir === currentRoot ? 'keep' : dir;
}
