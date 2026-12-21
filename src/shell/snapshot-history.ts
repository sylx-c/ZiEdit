// snapshot-history —— 本地历史快照面板：按当前文件列出写前版本，只读预览、与当前内容对比、二次确认后恢复。
// 面板只负责呈现与交互次序：数据读取、对比与写回全部经注入的 deps（壳层绑定真实实现，测试给替身）。
// 对比口径：文档干净时比磁盘上的两个文件（快照在左、已保存文件在右）；有未保存修改时冻结内存文本，
// 拿它跟快照文件比（未保存内容在左、快照在右），不必先保存或放弃任一方。
import {
  changeResolve, protectionCleanup, protectionExport, protectionList, protectionRead, textTargetVersion,
  type BackupSnapshotInfo, type HistoryDecision, type HistoryRef, type HistoryReview, type HistorySnapshot,
  type ProtectionItem,
} from '../common/ipc';
import { writeReceipt } from '../common/operation-state';
import { confirmWriteTarget } from './save-target';
import { fmtSize } from '../common/format';
import { errorText, t as $t, tf as $tf } from '../common/i18n';
import { flash, overlayDialog, dlgConfirm, type OverlayMask } from './chrome';

export interface PreparedHistory extends HistoryReview {
  submit(decision: HistoryDecision): Promise<'restored' | 'cancelled' | 'blocked' | 'review' | 'stale'>;
}

export interface SnapshotHistoryDeps {
  /** 当前文档的真实磁盘路径（伪标签与草稿没有历史，调用方不打开面板） */
  path: string;
  /** 列出该文件的全部快照 */
  list(): Promise<BackupSnapshotInfo[]>;
  /** 只读读取一份快照的文本 */
  read(backupPath: string): Promise<HistorySnapshot>;
  /** 当前文档是否有未保存修改 */
  isDirty(): boolean;
  /** 未保存内容不可用时中止对比，避免将旧磁盘版标为编辑中的内容。 */
  memoryText(): string | undefined | Promise<string | undefined>;
  /** 快照文件与当前已保存文件并排对比 */
  compareFiles(snapshotPath: string, currentPath: string): void;
  /** 冻结的内存文本与快照文件并排对比（label 是快照一侧的名字） */
  compareMemory(memoryText: string, snapshotPath: string, label: string): void;
  /** 当前形态能否把文本写回文档并保存 */
  canRestore(): boolean;
  prepare(ref: HistoryRef): Promise<PreparedHistory>;
  openProtection?(): void;
  saveCopy?(snapshot: HistorySnapshot): Promise<void>;
  /** 备份功能当前是否未开启（开启关闭项或保留份数为 0）；用于空态直达设置引导 */
  backupDisabled?: () => boolean;
  /** 打开设置中的「文件与备份」分组 */
  openBackupSettings?: () => void;
}

const timeOf = (modifiedMs: number): string => new Date(modifiedMs).toLocaleString();

function reviewText(path: string, row: BackupSnapshotInfo, review: HistoryReview, preview: string): string {
  const { historyRef: history, disk, edited } = review;
  const lines = [
    $tf('snap.confirmRestore', row.index, timeOf(history.createdAt)),
    path,
    $tf('snap.chosen', history.format.encoding, fmtSize(history.size), history.digest.slice(0, 12)),
    preview,
    $tf('snap.disk', timeOf(disk.modifiedMs), fmtSize(disk.len), disk.contentDigest.slice(0, 12)),
    edited ? $tf('snap.edited', fmtSize(edited.size), edited.digest.slice(0, 12)) : $t('snap.noEdits'),
    $tf('snap.protect', review.protectionDir, review.retentionDays, timeOf(review.expiresAt)),
  ];
  if (review.needsConsent) lines.push($t('snap.allowOnce'));
  return lines.join('\n\n');
}

const button = (label: string, cls: string, run: () => void): HTMLButtonElement => {
  const b = document.createElement('button');
  b.type = 'button';
  b.className = `dlg-btn ${cls}`;
  b.textContent = label;
  b.addEventListener('click', run);
  return b;
};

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
  // 对每一份已经预览的历史只保留版本引用与有限摘录，不把多个 10 MiB 正文常驻内存。
  const bindings = new Map<BackupSnapshotInfo, { ref: HistoryRef; preview: string }>();
  let busy = false;
  const bind = async (row: BackupSnapshotInfo) => {
    const snapshot = await deps.read(row.backupPath);
    const { historyRef: ref, content } = snapshot;
    const prior = bindings.get(row);
    if (ref.owner !== deps.path || ref.createdAt !== row.modifiedMs || ref.size !== row.sizeBytes
      || (prior && prior.ref.digest !== ref.digest)) {
      await load();
      throw new Error('HISTORY_CHANGED');
    }
    const preview = content.length > 160 ? `${content.slice(0, 160)}…` : content;
    bindings.set(row, { ref, preview });
    return snapshot;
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
        button($t('snap.compare'), 'snap-compare-btn', () => void compare(row)),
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
    if (deps.openProtection) body.append(button($t('act.protectionCopies'), 'snap-protection-btn', () => {
      if (busy) return;
      mask.close();
      deps.openProtection?.();
    }));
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
    bindings.clear();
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
    if (busy) return;
    busy = true;
    const previous = status.textContent;
    status.textContent = $t('common.loading');
    let snapshot: HistorySnapshot;
    try {
      snapshot = await bind(row);
    } catch (err) {
      status.textContent = $tf('snap.readFailed', errorText(err));
      return;
    } finally {
      busy = false;
    }
    if (!mask.isConnected) return;
    const head = document.createElement('div');
    head.className = 'dialog-note';
    head.textContent = $tf('snap.previewTitle', row.index, timeOf(row.modifiedMs));
    const pane = document.createElement('pre');
    pane.className = 'snap-preview';
    pane.textContent = snapshot.content;
    const back = button($t('snap.back'), 'snap-back-btn', () => { status.textContent = previous; showList(); });
    body.replaceChildren(head, pane, back);
    if (deps.saveCopy) body.append(button($t('protect.export'), 'snap-export-btn', () => {
      void deps.saveCopy?.(snapshot).catch(error => flash(errorText(error)));
    }));
  };

  /** 对比在新标签里进行：面板让路，避免两层模态叠着挡住差异。 */
  const compare = async (row: BackupSnapshotInfo): Promise<void> => {
    if (busy) return;
    busy = true;
    try {
      if (deps.isDirty()) {
        const text = await deps.memoryText();
        if (!mask.isConnected) return;
        if (text === undefined) {
          status.textContent = $t('conflict.compareUnavailable');
          return;
        }
        mask.close();
        deps.compareMemory(text, row.backupPath, $tf('snap.snapshotLabel', row.index));
      } else {
        mask.close();
        deps.compareFiles(row.backupPath, deps.path);
      }
    } catch (error) {
      status.textContent = errorText(error);
    } finally {
      busy = false;
    }
  };

  const restoreSnapshot = async (row: BackupSnapshotInfo): Promise<void> => {
    if (busy || !deps.canRestore()) return;
    busy = true;
    let reading = true;
    status.textContent = $t('common.loading');
    try {
      if (!bindings.has(row)) await bind(row);
      const selected = bindings.get(row);
      if (!selected || !mask.isConnected) return;
      reading = false;
      const review = await deps.prepare(selected.ref);
      const confirm = mask.isConnected && deps.canRestore()
        && await dlgConfirm(reviewText(deps.path, row, review, selected.preview));
      const approved = confirm && mask.isConnected && deps.canRestore();
      const result = await review.submit(approved ? (review.needsConsent ? 'allowOnce' : 'confirm') : 'cancel');
      if (!approved || result === 'cancelled') {
        status.textContent = $t('operation.cancelled');
        return;
      }
      if (result === 'blocked') {
        status.textContent = $t('snap.restoreBlocked');
        flash(status.textContent);
        return;
      }
      mask.close();
      if (result === 'restored') flash($tf('snap.restored', row.index));
    } catch (error) {
      status.textContent = $tf(reading ? 'snap.readFailed' : 'snap.restoreFailed', errorText(error));
      flash(status.textContent);
    } finally {
      busy = false;
    }
  };
  showList();
  const mask = overlayDialog($t('snap.title'), body, () => void 0);
  document.body.appendChild(mask);
  void load();
  return mask;
}

export interface ProtectionActions {
  target?: string;
  openDraft(content: string): void;
  compare(content: string, target: string, label: string): void;
  canExport?(destination: string): boolean;
}

/** 独立于滚动备份，允许从工具菜单找回已关闭文档的副本。 */
export function openProtectionCopies(actions: ProtectionActions): OverlayMask {
  const body = document.createElement('div');
  body.className = 'ov-body snap-body protect-body';
  const location = document.createElement('div');
  location.className = 'dialog-note';
  location.style.overflowWrap = 'anywhere';
  const status = document.createElement('div');
  status.className = 'dialog-note snap-status';
  status.setAttribute('role', 'status');
  const list = document.createElement('div');
  list.className = 'snap-list';
  const more = button($t('protect.more'), 'protect-more-btn', () => void load(cursor));
  const retry = button($t('protect.retry'), 'protect-retry-btn', () => void run(async () => {
    const { errors } = await protectionCleanup();
    await load(undefined, errors);
  }));
  more.hidden = retry.hidden = true;
  body.append(location, status, retry, list, more);
  const mask = overlayDialog($t('act.protectionCopies'), body, () => void 0);
  document.body.appendChild(mask);
  let cursor: number | undefined;
  let busy = false;

  async function run(action: () => Promise<void>): Promise<void> {
    if (busy || !mask.isConnected) return;
    busy = true;
    try {
      await action();
    } catch (error) {
      status.textContent = errorText(error);
      if (!mask.isConnected) flash(status.textContent);
    } finally {
      busy = false;
    }
  }

  function render(item: ProtectionItem): HTMLElement {
    const row = document.createElement('div');
    row.className = 'protect-row';
    row.dataset.role = item.role;
    row.style.cssText = 'display:grid;gap:6px;padding:10px 0;border-bottom:1px solid var(--border);overflow-wrap:anywhere';
    const role = $t(item.role === 'edited' ? 'protect.edited' : 'protect.disk');
    const title = document.createElement('strong');
    title.textContent = `${role} · ${item.target}`;
    const date = document.createElement('span');
    date.className = 'dialog-note';
    date.textContent = $tf('protect.created', timeOf(item.createdAt), timeOf(item.expiresAt));
    const notes = document.createElement('div');
    const warnings: string[] = [];
    if (item.expiresAt <= Date.now()) warnings.push($t('protect.expired'));
    if (item.holdReason === 'committing') warnings.push($t('protect.holdCommit'));
    else if (item.holdReason === 'review') warnings.push($t('protect.holdReview'));
    else if (item.needsReview) warnings.push($t('protect.review'));
    if (item.error) warnings.push(errorText(item.error));
    else if (!item.available) warnings.push($t('backend.protectionUnavailable'));
    notes.textContent = warnings.join(' ');
    notes.hidden = !warnings.length;
    const buttons = document.createElement('div');
    buttons.className = 'snap-actions';
    buttons.style.flexWrap = 'wrap';
    row.append(title, date, notes, buttons);
    const { operationId, targetId, copyId } = item;
    const id = { operationId, targetId, copyId };
    const add = (key: string, name: string, action: () => Promise<void>) =>
      buttons.append(button($t(key), `protect-${name}-btn`, () => void run(action)));
    if (item.available) {
      if (item.role === 'edited') add('protect.draft', 'draft', async () => {
        const copy = await protectionRead(id);
        if (!mask.isConnected) return;
        actions.openDraft(copy.content);
        mask.close();
      });
      add('snap.compare', 'compare', async () => {
        const copy = await protectionRead(id);
        if (!mask.isConnected) return;
        actions.compare(copy.content, item.target, role);
        mask.close();
      });
      add('protect.export', 'export', async () => {
        const { save } = await import('@tauri-apps/plugin-dialog');
        const destination = await save({ defaultPath: item.target.split(/[\\/]/).pop() });
        if (!destination || !mask.isConnected) return;
        const encoding = item.role === 'edited' ? 'UTF-8' : item.format.encoding;
        const expected = await confirmWriteTarget(destination, encoding, item.target);
        if (!expected?.version || !mask.isConnected) return;
        if (actions.canExport?.(destination) === false) throw new Error($t('err.saveStale'));
        const stat = await protectionExport({ ...id, destination, expectedVersion: expected.version });
        const receipt = writeReceipt(stat, true, destination);
        const message = receipt.message || $tf('protect.exported', destination);
        if (mask.isConnected) status.textContent = message;
        else flash(message);
      });
    }
    if (item.needsReview && item.holdReason !== 'committing') add('protect.resolve', 'resolve', async () => {
      const expectedVersion = await textTargetVersion(item.target, item.format.encoding);
      if (!mask.isConnected || !await dlgConfirm($tf('protect.resolveConfirm', item.target)) || !mask.isConnected) return;
      const { errors } = await changeResolve({ operationId, targetId, expectedVersion, confirmed: true });
      if (mask.isConnected) await load(undefined, errors);
    });
    return row;
  }

  async function load(start?: number, prior: string[] = []): Promise<void> {
    more.disabled = true;
    try {
      const page = await protectionList({ target: actions.target, cursor: start, limit: 20 });
      if (!mask.isConnected) return;
      location.textContent = $tf('protect.location', page.protectionDir);
      if (start === undefined) list.replaceChildren();
      list.append(...page.items.map(render));
      cursor = page.nextCursor ?? undefined;
      more.hidden = cursor === undefined;
      const errors = [...new Set([...prior, ...page.errors])];
      status.textContent = errors.length ? errors.map(error => errorText(error)).join(' ')
        : list.childElementCount ? '' : $t('protect.empty');
      retry.hidden = !errors.length;
    } catch (error) {
      status.textContent = errorText(error);
      retry.hidden = false;
    } finally {
      more.disabled = false;
    }
  }

  void load();
  return mask;
}
