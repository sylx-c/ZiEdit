import { dirOf } from '../common/paths';

export type TreeSelection = { kind: 'file' | 'folder'; path: string } | null;

export interface TreeTarget {
  dir: string;
  mountedCustom: boolean;
}

/** 文件树新建目标。无目标时返回 null，调用方提示先打开文件夹。 */
export function treeTarget(selection: TreeSelection, root: string | null, customDir: string | null): TreeTarget | null {
  if (selection?.kind === 'folder') return { dir: selection.path, mountedCustom: false };
  if (selection?.kind === 'file') return { dir: dirOf(selection.path), mountedCustom: false };
  if (root) return { dir: root, mountedCustom: false };
  if (customDir) return { dir: customDir, mountedCustom: true };
  return null;
}
