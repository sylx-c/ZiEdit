import type { DiskBaseline } from '../common/editor-buffer';
import { textTargetVersion } from '../common/ipc';
import { tf } from '../common/i18n';
import { dlgConfirm } from './chrome';

/** 文件选择器返回路径后再绑定具体版本。用户确认期间发生的替换由提交前的版本校验拒绝。 */
export async function confirmWriteTarget(path: string, encoding: string, source?: string): Promise<DiskBaseline | null> {
  const version = await textTargetVersion(path, encoding, source);
  if (!version.absent && !await dlgConfirm(tf('save.confirmTarget', path))) return null;
  return { len: version.len, modifiedMs: version.modifiedMs, version };
}
