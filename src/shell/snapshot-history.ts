// snapshot-history —— 本地历史快照面板：按当前文件列出写前版本，只读预览、与当前内容对比、二次确认后恢复。
// 面板只负责呈现与交互次序：数据读取、对比与写回全部经注入的 deps（壳层绑定真实实现，测试给替身）。
// 对比口径：文档干净时比磁盘上的两个文件（快照在左、已保存文件在右）；有未保存修改时冻结内存文本，
// 拿它跟快照文件比（未保存内容在左、快照在右），不必先保存或放弃任一方。
import type { BackupSnapshotInfo } from '../common/ipc';
import { fmtSize } from '../common/format';
import { errorText, t as $t, tf as $tf } from '../common/i18n';
import { flash, overlayDialog, dlgConfirm, type OverlayMask } from './chrome';

export interface SnapshotHistoryDeps {
  /** 当前文档的真实磁盘路径（伪标签与草稿没有历史，调用方不打开面板） */
  path: string;
  /** 列出该文件的全部快照 */
  list(): Promise<BackupSnapshotInfo[]>;
  /** 只读读取一份快照的文本 */
  read(backupPath: string): Promise<string>;
  /** 当前文档是否有未保存修改 */
  isDirty(): boolean;
  /** 当前未保存内容的全文；取不到（例如只有表格补丁）时返回 undefined，退回磁盘对比 */
  memoryText(): string | undefined;
  /** 快照文件与当前已保存文件并排对比 */
  compareFiles(snapshotPath: string, currentPath: string): void;
  /** 冻结的内存文本与快照文件并排对比（label 是快照一侧的名字） */
  compareMemory(memoryText: string, snapshotPath: string, label: string): void;
  /** 当前形态能否把文本写回文档并保存 */
  canRestore(): boolean;
  /** 把文本写回文档并保存；返回是否成功（失败原因由实现负责提示） */
  restore(text: string): Promise<boolean>;
  /** 备份功能当前是否未开启（开启关闭项或保留份数为 0）；用于空态直达设置引导 */
  backupDisabled?: () => boolean;
  /** 打开设置中的「文件与备份」分组 */
  openBackupSettings?: () => void;
}

const timeOf = (modifiedMs: number): string => new Date(modifiedMs).toLocaleString();

export function openSnapshotHistory(deps: SnapshotHistoryDeps): OverlayMask {
  const body = document.createElement('div');
  body.className = 'ov-body snap-body';
  const hint = document.createElement('div');
  hint.className = 'dialog-note';
  hint.textContent = $t('snap.hint');
  const status = document.createElement('div');
  status.className = 'dialog-note snap-status';
  status.setAttribute('role', 'status');
  const list = document.createElement('div');
  list.className = 'snap-list';
  let rows: BackupSnapshotInfo[] = [];

  const button = (label: string, cls: string, run: () => void): HTMLButtonElement => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = `dlg-btn ${cls}`;
    b.textContent = label;
    b.addEventListener('click', run);
    return b;
  };

  /** 列表态：要点说明 + 状态行 + 逐条快照（预览 / 对比 / 恢复） */
  const showList = (): void => {
    list.replaceChildren();
    for (const row of rows) {
      const item = document.createElement('div');
      item.className = 'set-row snap-row';
      const meta = document.createElement('span');
      meta.className = 'snap-meta';
      meta.textContent = `${$tf('snap.snapshotLabel', row.index)} · ${timeOf(row.modifiedMs)} · ${fmtSize(row.sizeBytes)}`;
      const actions = document.createElement('span');
      actions.className = 'snap-actions';
      actions.append(
        button($t('snap.preview'), 'snap-preview-btn', () => void showPreview(row)),
        button($t('snap.compare'), 'snap-compare-btn', () => compare(row)),
      );
      const restore = button($t('snap.restore'), 'snap-restore-btn', () => void restoreSnapshot(row));
      if (!deps.canRestore()) {
        restore.disabled = true;
        restore.title = $t('snap.restoreUnavailable');
      }
      actions.append(restore);
      item.append(meta, actions);
      list.append(item);
    }
    body.replaceChildren(hint, status, list);
    const openBackup = deps.openBackupSettings;
    if (rows.length === 0 && deps.backupDisabled?.() && openBackup) {
      const guide = button($t('snap.openBackupSettings'), 'primary snap-open-backup-btn', () => {
        mask.close();
        openBackup();
      });
      body.appendChild(guide);
    }
  };

  const load = async (): Promise<void> => {
    status.textContent = $t('common.loading');
    list.replaceChildren();
    try {
      rows = await deps.list();
      status.textContent = rows.length
        ? ''
        : (deps.backupDisabled?.() ? $t('snap.backupDisabled') : $t('snap.empty'));
    } catch (err) {
      rows = [];
      status.textContent = $tf('snap.loadFailed', errorText(err));
    }
    showList();
  };

  /** 预览态：只读全文（同一面板内切换，返回后列表原样回来） */
  const showPreview = async (row: BackupSnapshotInfo): Promise<void> => {
    const previous = status.textContent;
    status.textContent = $t('common.loading');
    let text: string;
    try {
      text = await deps.read(row.backupPath);
    } catch (err) {
      status.textContent = $tf('snap.readFailed', errorText(err));
      return;
    }
    const head = document.createElement('div');
    head.className = 'dialog-note';
    head.textContent = $tf('snap.previewTitle', row.index, timeOf(row.modifiedMs));
    const pane = document.createElement('pre');
    pane.className = 'snap-preview';
    pane.textContent = text;
    const back = button($t('snap.back'), 'snap-back-btn', () => { status.textContent = previous; showList(); });
    body.replaceChildren(head, pane, back);
  };

  /** 对比在新标签里进行：面板让路，避免两层模态叠着挡住差异。 */
  const compare = (row: BackupSnapshotInfo): void => {
    if (deps.isDirty()) {
      const text = deps.memoryText();
      if (text !== undefined) {
        mask.close();
        deps.compareMemory(text, row.backupPath, $tf('snap.snapshotLabel', row.index));
        return;
      }
    }
    mask.close();
    deps.compareFiles(row.backupPath, deps.path);
  };

  /** 恢复先二次确认：确认后才读快照、写回并保存；任何一步失败都停在面板里并说明原因。 */
  const restoreSnapshot = async (row: BackupSnapshotInfo): Promise<void> => {
    if (!await dlgConfirm($tf('snap.confirmRestore', row.index, timeOf(row.modifiedMs)))) return;
    let text: string;
    try {
      text = await deps.read(row.backupPath);
    } catch (err) {
      flash($tf('snap.readFailed', errorText(err)));
      return;
    }
    try {
      if (!await deps.restore(text)) {
        flash($t('snap.restoreBlocked'));
        return;
      }
    } catch (err) {
      flash($tf('snap.restoreFailed', errorText(err)));
      return;
    }
    mask.close();
    flash($tf('snap.restored', row.index));
  };

  showList();
  const mask = overlayDialog($t('snap.title'), body, () => void 0);
  document.body.appendChild(mask);
  void load();
  return mask;
}
