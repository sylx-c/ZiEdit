// 标签与文件树共用的路径动作（workbench §4）。
// 本模块不持有标签或树状态；壳层只负责把动作映射为菜单项并展示失败反馈。

import { writeClipboardTextChecked } from '../common/clipboard';
import { t, tf } from '../common/i18n';
import { revealInDir } from '../common/ipc';
import { relativeToRoot } from '../file-tree/tree-paths';

export type PathActionId = 'copy-full' | 'copy-relative' | 'reveal';

export interface PathAction {
  id: PathActionId;
  label: string;
  /** true 表示动作成功；失败已交给 onError，调用方无需再 catch。 */
  run: () => Promise<boolean>;
}

export interface PathActionOptions {
  /** 当前工作区根；空值或根外路径不生成“复制相对路径”。 */
  rootPath?: string | null;
  onError: (message: string) => void;
  /** 测试/壳层适配点；生产默认使用统一剪贴板与 reveal IPC。 */
  writeText?: (text: string) => Promise<boolean>;
  reveal?: (path: string) => Promise<unknown>;
}

/** 相对路径只按 relativeToRoot 的边界判定生成，不做字符串前缀近似。 */
export function relativePathFromRoot(rootPath: string | null | undefined, filePath: string): string | null {
  if (!rootPath) return null;
  const segments = relativeToRoot(rootPath, filePath);
  // 真实文件不应与目录根本身同路径；空相对路径不能作为可复制结果。
  if (!segments || segments.length === 0) return null;
  const windows = /^[A-Za-z]:[\\/]/.test(rootPath.trim());
  return segments.join(windows ? '\\' : '/');
}

/**
 * 构造三动作的共享实现。根外只省略相对路径项，完整路径与系统定位保持可用。
 * 复制失败与 reveal 拒绝均产生可见反馈；绝不把写入路径文本当作其他动作的成功回退。
 */
export function createPathActions(path: string, options: PathActionOptions): PathAction[] {
  const writeText = options.writeText ?? writeClipboardTextChecked;
  const reveal = options.reveal ?? revealInDir;
  const copy = async (text: string): Promise<boolean> => {
    let copied = false;
    try {
      copied = await writeText(text);
    } catch {
      copied = false;
    }
    if (!copied) options.onError(t('ctx.copyPathFail'));
    return copied;
  };

  const actions: PathAction[] = [{
    id: 'copy-full',
    label: t('ctx.copyFullPath'),
    run: () => copy(path),
  }];
  const relative = relativePathFromRoot(options.rootPath, path);
  if (relative !== null) {
    actions.push({
      id: 'copy-relative',
      label: t('ctx.copyRelativePath'),
      run: () => copy(relative),
    });
  }
  actions.push({
    id: 'reveal',
    label: t('ctx.revealInExplorer'),
    run: async () => {
      try {
        await reveal(path);
        return true;
      } catch (error: unknown) {
        options.onError(tf('err.openSysFail', error instanceof Error ? error.message : String(error)));
        return false;
      }
    },
  });
  return actions;
}
