// @vitest-environment jsdom
// 002-AC-29 崩溃恢复回归锁（P3-25 灾备补强，规则 29 v2.4）：
// AC-29 的完整链路（杀进程→重启→恢复对话框→脏恢复）需真机跑，自动化锁住其中可判决的部分：
//   1) 提示判决纯函数 snapshotHint：超限只提示一次（心跳式快照不刷屏）、写成功复位、
//      淘汰如实提示——修前超限是「静默 return Ok(())」，用户以为有保护实际没有；
//   2) Rust 契约锁：上限常量（64 份 / 10MB）与 SnapshotOutcome 回报结构、sweep_tmp 清扫
//      残留临时文件且被 lib.rs 启动序列调用（"看着没引用"最易被当死代码删——与 P0 的
//      allow-destroy 同族教训）；
//   3) i18n 两语键齐（中文界面下的提示不得回退成 key 文本）。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EditorState } from '@codemirror/state';
import { shell, startShell, settle, clickText } from './shell-behavior-harness';
import { csvRecords, csvSavePatch, recoveryList, recoveryRead, loadSession, saveSession, textSave, textTargetVersion, openFile, fileStat, textOpen } from '../src/common/ipc';
import type { OpenedInfo, TextOpenResult } from '../src/common/ipc';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { snapshotHint, INITIAL_SNAP_HINTS, tableRecoveryMeta, type SnapHintState } from '../src/shell/recovery-hints';
import { dict, tf, t } from '../src/common/i18n';

// 流式查看面替身（同 tests/ac-018-modes.test.ts 的做法）：真实 TextView.mount 在 jsdom 挂起，
// 会让 >10MB 磁盘文件的「查看面」挂载链无法判决；这里换成同步完成的替身。
vi.mock('../src/text-view/view', () => ({
  TextView: class {
    opts: unknown; path: string; destroyed = false;
    constructor(_host: HTMLElement, path: string, opts: unknown) { this.path = path; this.opts = opts; }
    async mount() {} destroy() { this.destroyed = true; }
    setInvisibleVisible() {} setHighlight() {} setHighlightLanguage() {} setFontSize() {} setLineNumbersVisible() {} setLanguage() {}
    goToLine() {} openFindBar() {} openGotoBar() {} findStep() {} toggleFollow() {} hasRectSelection() { return false; }
    prevBookmark() {} nextBookmark() {} captureScrollAnchor() {} restoreScrollAnchor() {} railAdapter() { return null; }
  },
}));

const rustSrc = (): string =>
  readFileSync(resolve(__dirname, '../src-tauri/src/commands/recovery.rs'), 'utf8');

// 会话保存使用 500ms 节流定时器：从每个用例启动前就接管，并逐用例清空，
// 防止前一场景的在途真实定时器落到后续用例的 IPC mock 上。
beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); });

describe('表格快照独立预览与恢复', () => {
  const key = 'C:\\work\\items.tsv';
  const content = 'k\tv\r\n001\t2\r\n';
  const ts = 1_800_000_000_000;
  const meta = tableRecoveryMeta({ content, delimiter: '\t', encoding: 'UTF-8', patchRevision: 3 });
  const record = { key, content, ts, draft: false, mtime: 100, len: 10, ...meta };
  const version = { resolvedParent: 'work', parentId: 'root', name: 'items.tsv', fileId: 'id',
    absent: false, len: 10, modifiedMs: 100, contentDigest: 'first', encoding: 'UTF-8', bom: '', lineEndings: 'CRLF' };
  beforeEach(() => {
    vi.mocked(recoveryList).mockResolvedValueOnce({ crashed: true, items: [{ key, ts, bytes: content.length, draft: false, ...meta }] });
    vi.mocked(recoveryRead).mockResolvedValue(record);
    vi.mocked(csvRecords).mockClear();
    vi.mocked(csvSavePatch).mockClear();
    vi.mocked(textSave).mockClear();
  });

  it.each([false, true])('展示时间和缺失风险，预览只取快照，恢复后表格以该正文为基线（含版本=%s）', async hasVersion => {
    await import('../src/csv-view/table');
    vi.mocked(textTargetVersion).mockClear();
    if (hasVersion) {
      vi.mocked(recoveryRead).mockResolvedValue({ ...record, baseVersion: version });
      vi.mocked(textTargetVersion).mockResolvedValueOnce(version);
    }
    vi.mocked(openFile).mockResolvedValueOnce({ path: key, len: 10, modifiedMs: 100, route: 'text', language: 'TSV', readonly: false, binary: false } as OpenedInfo);
    vi.mocked(csvRecords).mockImplementation(async (_path, _from, _to, delimiter, _encoding, baseText) => {
      const records = (baseText ?? '').trimEnd().split('\r\n').map((row, i) => ({ no: i + 1, cells: row.split(delimiter) }));
      return { records, total: records.length, delimiter };
    });
    await startShell();
    expect(document.querySelector('.ov-body')?.textContent).toContain(new Date(ts).toLocaleString());
    expect(document.querySelector('.ov-body')?.textContent).toContain(t('rec.risk'));
    clickText('.dlg-btn', t('rec.preview'));
    await settle();
    expect(document.querySelector('.ov-body pre')?.textContent).toBe(content);
    expect(csvRecords).not.toHaveBeenCalled();
    expect(textTargetVersion).not.toHaveBeenCalled();
    clickText('.dlg-btn', t('rec.restore'));
    await settle();
    await settle();
    expect(vi.mocked(csvRecords).mock.calls[0]?.slice(3, 6)).toEqual(['\t', 'UTF-8', content]);
    expect(textTargetVersion).toHaveBeenCalledTimes(hasVersion ? 1 : 0);
    expect(document.querySelector('.csv-row')?.textContent).toContain('0012');
    expect(shell.dirtyPaths.get(key)).toBe(true);
    expect(csvSavePatch).not.toHaveBeenCalled();
    expect(textSave).not.toHaveBeenCalled();
  });

  it.each(['stat', 'digest'])('原件变化（%s）后恢复为独立脏草稿，开启定时直写也不覆盖原件', async mismatch => {
    if (mismatch === 'stat') vi.mocked(fileStat).mockResolvedValueOnce({ len: 11, modifiedMs: 120, isDir: false });
    else {
      vi.mocked(recoveryRead).mockResolvedValueOnce({ ...record, baseVersion: version });
      vi.mocked(textTargetVersion).mockResolvedValueOnce({ ...version, contentDigest: 'modified' });
    }
    await startShell();
    shell.setSettings({ ...shell.getSettings(), autoSaveSec: 1, autoSaveTarget: 'file' });
    clickText('.dlg-btn', t('rec.restore'));
    await settle();
    const restored = shell.store.active()?.path ?? '';
    expect(restored).toMatch(/^draft:\/\//);
    expect(shell.edit.opts.initialDoc).toBe(content);
    expect(shell.dirtyPaths.get(restored)).toBe(true);
    expect(shell.alert).toHaveBeenCalledWith(tf('rec.tableDraft', key));
    await vi.advanceTimersByTimeAsync(4500);
    expect(csvRecords).not.toHaveBeenCalled();
    expect(csvSavePatch).not.toHaveBeenCalled();
    expect(textSave).not.toHaveBeenCalled();
  });
});

describe('002 AC-29：非 Markdown 所选快照应用到编辑缓冲', () => {
  it.each([false, true])('旧文本已挂载（后台缓存=%s）时，快照覆盖旧缓冲并标脏', async background => {
    const path = 'C:\\work\\recover.txt';
    const content = '磁盘基础文本\n崩溃前尚未保存的文字';
    vi.mocked(recoveryList).mockResolvedValueOnce({ crashed: true, items: [{ key: path, ts: 100, bytes: 38, draft: false }] });
    vi.mocked(recoveryRead).mockResolvedValueOnce({ key: path, content, mtime: 100, len: 10, draft: false, ts: 100 });
    await startShell();
    shell.store.open({ path, route: 'text', language: null, scroll: 0 });
    await settle();
    shell.edit.view = { state: EditorState.create({ doc: '磁盘基础文本' }), scrollDOM: { scrollTop: 0 } };
    if (background) {
      shell.store.open({ path: 'C:\\work\\other.txt', route: 'text', language: null, scroll: 0 });
      await settle();
    }
    clickText('.dlg-btn', t('rec.restore'));
    await settle();
    expect(shell.edit.filePath).toBe(path);
    expect(shell.edit.opts.initialDoc).toBe(content);
    expect(shell.edit.opts.buffer).toBeUndefined(); // 旧 CM 状态不能优先于恢复内容
    expect(shell.edit.opts.startDirty).toBe(true);
    // 模拟真实编辑面的状态回报，标签必须显示脏标。
    shell.edit.opts.onStatus({ dirty: true, line: 1, col: 1 });
    await settle();
    expect(document.querySelector('.tab.active .tab-dot')).toBeTruthy();
  });
});

describe('002 AC-29：崩溃恢复快照提示判决（P3-25）', () => {
  it('首次超限提示一次，其后同状态不再提示（心跳 15s 不得刷屏）', () => {
    const over = { skipped: true, evicted: 0 };
    const first = snapshotHint(over, INITIAL_SNAP_HINTS);
    expect(first.key).toBe('msg.snapSkip');
    expect(first.state.skipNotified).toBe(true);
    // 后续同状态心跳：静默
    let st: SnapHintState = first.state;
    for (let i = 0; i < 5; i++) {
      const h = snapshotHint(over, st);
      expect(h.key).toBeNull();
      st = h.state;
    }
  });

  it('超限恢复（文件缩小后写入成功）复位，再次超限可再次提示', () => {
    const s1 = snapshotHint({ skipped: true, evicted: 0 }, INITIAL_SNAP_HINTS).state;
    expect(s1.skipNotified).toBe(true);
    const ok = snapshotHint({ skipped: false, evicted: 0 }, s1);
    expect(ok.key).toBeNull();
    expect(ok.state.skipNotified).toBe(false); // 复位
    expect(snapshotHint({ skipped: true, evicted: 0 }, ok.state).key).toBe('msg.snapSkip');
  });

  it('总量淘汰如实提示并把淘汰份数作插值参数（不整片静默丢保护）', () => {
    const h = snapshotHint({ skipped: false, evicted: 3 }, INITIAL_SNAP_HINTS);
    expect(h.key).toBe('msg.snapEvict');
    expect(h.arg).toBe(3);
  });

  it('纯函数不改传入状态（同一初始对象可跨调用复用）', () => {
    const base: SnapHintState = { skipNotified: false };
    snapshotHint({ skipped: true, evicted: 0 }, base);
    expect(base.skipNotified).toBe(false);
  });

  it('Rust 契约锁：上限常量、回报结构、sweep_tmp 与 lib.rs 调用点', () => {
    const src = rustSrc();
    expect(src).toContain('const SNAP_MAX_FILES: usize = 64');
    expect(src).toContain('const SNAP_MAX_BYTES: usize = 10 * 1024 * 1024');
    // 回报结构（前端提示的数据来源）
    expect(src).toContain('pub struct SnapshotOutcome');
    expect(src).toMatch(/pub skipped: bool/);
    expect(src).toMatch(/pub evicted: u64/);
    // 启动清扫/清理/淘汰只认本应用快照命名（含 .tmp 中间态；不碰快照本体与用户文件，F2 安全修复）
    expect(src).toContain('fn owned_snapshot_name');
    expect(src).toMatch(/owned_snapshot_name\(&name\)/);
    const lib = readFileSync(resolve(__dirname, '../src-tauri/src/lib.rs'), 'utf8');
    expect(lib).toContain('recovery::sweep_tmp('); // 未被调用即残留永久滞留
    expect(lib).toContain('recovery::write_marker(');
  });

  it('i18n 两语键齐：中文界面下提示不回退成 key 文本', () => {
    for (const key of ['msg.snapSkip', 'msg.snapEvict']) {
      expect(dict('zh-CN')[key]).toBeTruthy();
      expect(dict('en-US')[key]).toBeTruthy();
    }
    expect(tf('msg.snapEvict', 3)).toContain('3'); // 插值生效
    expect(tf('msg.snapEvict', 3)).not.toContain('{0}');
    expect(t('msg.snapSkip')).not.toBe('msg.snapSkip');
  });
});

// 保存失败与恢复回归锁（FR-018 / FR-019 / FR-020 / SC-006 中可自动判决的部分）：
// 每条断言锁「保留原件 / 只读或明确提示 / 另存或恢复能取回 / 失败不覆盖」之一；
// 原生窗口、真实 DPAPI 跨用户、真实磁盘故障（满盘 / ACL）留给原生验证步骤。
describe('002 AC-29：保存失败与恢复回归锁（FR-018/019/020）', () => {
  it('超限磁盘流式面（无编辑缓冲）：Ctrl+S 不写盘（流式面没有全文，不得误写）', async () => {
    await startShell();
    const path = 'C:\\big.txt';
    vi.mocked(openFile).mockImplementation(async (p: string): Promise<OpenedInfo> => ({ path: p, len: 10 * 1024 * 1024 + 1, modifiedMs: 100, route: 'text', language: null, readonly: false, binary: false }));
    vi.mocked(fileStat).mockImplementation(async () => ({ len: 10 * 1024 * 1024 + 1, modifiedMs: 100, isDir: false }));
    vi.mocked(textOpen).mockImplementation(async (): Promise<TextOpenResult> => ({ path: 'C:\\big.txt', len: 10 * 1024 * 1024 + 1, encoding: { name: 'UTF-8', source: 'heuristic', verified: true }, newline: 'lf', mixed: false, totalLines: 1, indexReady: true }));
    shell.cli([path]);
    await settle();
    await settle();
    vi.mocked(textSave).mockClear();
    shell.actions.run('file.save');
    await settle();
    // 反例：若保存链误把「无缓冲的流式查看标签」交给 textSave（哪怕写空串/部分内容），此断言即失败
    expect(vi.mocked(textSave)).not.toHaveBeenCalled();
  });

  it('超限磁盘流式面：另存入口不弹对话框、不写盘，明确说明超限（FR-018 例外不适用于磁盘文件）', async () => {
    await startShell();
    const path = 'C:\\big.txt';
    vi.mocked(openFile).mockImplementation(async (p: string): Promise<OpenedInfo> => ({ path: p, len: 10 * 1024 * 1024 + 1, modifiedMs: 100, route: 'text', language: null, readonly: false, binary: false }));
    vi.mocked(fileStat).mockImplementation(async () => ({ len: 10 * 1024 * 1024 + 1, modifiedMs: 100, isDir: false }));
    vi.mocked(textOpen).mockImplementation(async (): Promise<TextOpenResult> => ({ path: 'C:\\big.txt', len: 10 * 1024 * 1024 + 1, encoding: { name: 'UTF-8', source: 'heuristic', verified: true }, newline: 'lf', mixed: false, totalLines: 1, indexReady: true }));
    shell.cli([path]);
    await settle();
    await settle();
    vi.mocked(textSave).mockClear();
    shell.saveDialog.mockClear();
    shell.flash.mockClear();
    shell.actions.run('file.saveAs');
    await settle();
    expect(shell.flash).toHaveBeenCalledWith(t('action.tooLarge'));
    // 反例：弹另存对话框并写入「查看面能拿到的部分内容/空串」，即把流式面当缓冲另存——断言失败
    expect(shell.saveDialog).not.toHaveBeenCalled();
    expect(vi.mocked(textSave)).not.toHaveBeenCalled();
  });

  it('超限未保存恢复草稿（FR-018）：只读挂载、明确告知，且另存能逐字节取回原文', async () => {
    const big = 'x'.repeat(10 * 1024 * 1024 + 1);
    vi.mocked(loadSession).mockResolvedValueOnce({ tabs: [{ path: 'draft://9', route: 'text', language: null, scroll: 0, draftContent: big }], activeIndex: 0 });
    await startShell();
    // 只读挂载 + 一次性明确告知（不放宽 10MB 上限的只读保护）
    expect(shell.edit?.opts?.readOnly).toBe(true);
    expect(shell.flash).toHaveBeenCalledWith(tf('draft.droppedTooLarge', 1));
    // 另存取回：saveAs 不受只读限制（MODIFYING_ACTION 不含 file.saveAs），正文必须是原稿全文
    shell.edit.getContent = () => big;
    shell.saveDialog.mockResolvedValueOnce('C:\\recovered.txt');
    vi.mocked(textSave).mockClear();
    shell.actions.run('file.saveAs');
    await settle();
    expect(shell.saveDialog).toHaveBeenCalled();
    expect(vi.mocked(textSave).mock.calls[0]?.[1]).toBe(big); // 反例：另存写空串/截断正文即失败
    expect(shell.flash).toHaveBeenCalledWith(tf('msg.saved', 'C:\\recovered.txt'));
  });

  it('损坏快照（FR-020）：列表如实显示不可解密条目、不可勾选，恢复不触碰坏快照', async () => {
    const bad = '无法解密恢复快照（数据损坏或不属于当前 Windows 用户/计算机）';
    vi.mocked(recoveryList).mockResolvedValueOnce({ crashed: true, items: [
      { key: 'C:\\good.txt', ts: 100, bytes: 5, draft: false },
      { key: 'C:\\bad.txt', ts: 200, bytes: 5, draft: false, error: bad },
    ] });
    await startShell();
    const labels = [...document.querySelectorAll('.ov-body label')];
    const badLabel = labels.find(l => l.textContent?.includes('bad.txt'));
    expect(badLabel, '坏快照条目必须出现在恢复列表').toBeTruthy();
    expect(badLabel!.querySelector('input')?.disabled).toBe(true); // 反例：可勾选即可能把坏快照当数据恢复
    expect(badLabel!.textContent).toContain('bad.txt');
    vi.mocked(recoveryRead).mockResolvedValueOnce({ key: 'C:\\good.txt', content: 'good', mtime: 100, len: 10, draft: false, ts: 100 });
    clickText('.dlg-btn', t('rec.restore'));
    await settle();
    // 恢复只读完好条目：不调用坏条目的读取，更不产生覆盖
    expect(vi.mocked(recoveryRead)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(recoveryRead).mock.calls[0]?.[0]).toBe('C:\\good.txt');
    // 完好条目恢复成功（如实报成功），无失败弹窗（坏条目静默跳过、不报 rec.failed）
    expect(shell.flash).toHaveBeenCalledWith(t('rec.restored'));
    expect(shell.alert).not.toHaveBeenCalled();
  });

  it('不兼容会话（FR-020）：密封损坏 → 明确保留提示，本次启动任何变更都不写回会话', async () => {
    vi.mocked(loadSession).mockRejectedValueOnce(new Error('SESSION_UNREADABLE: 无法解密'));
    await startShell();
    expect(shell.flash).toHaveBeenCalledWith(t('err.sessionUnreadable'));
    vi.mocked(saveSession).mockClear();
    shell.store.open({ path: 'C:\\changed.txt', route: 'text', language: null, scroll: 0 });
    await settle();
    await vi.advanceTimersByTimeAsync(600); // 会话保存节流 500ms：改坏前这里必然触发一次写回
    expect(vi.mocked(saveSession)).not.toHaveBeenCalled(); // 反例：把坏会话当空会话写回覆盖
    // 对照组仍由同一组假定时器驱动：正常会话下同一操作会写回，证明静默来自守卫而非测试装置。
    await startShell();
    vi.mocked(saveSession).mockClear();
    shell.store.open({ path: 'C:\\changed2.txt', route: 'text', language: null, scroll: 0 });
    await settle();
    await vi.advanceTimersByTimeAsync(600);
    expect(vi.mocked(saveSession)).toHaveBeenCalled();
  });
});
