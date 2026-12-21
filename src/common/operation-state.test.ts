// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { errorText, setLang, t } from './i18n';
import { OperationControl, operationText, writeErrorReceipt, writeReceipt } from './operation-state';

const saved = { len: 0, modifiedMs: 10 };

afterEach(() => setLang('zh-CN'));

describe('写入回执', () => {
  it('接受只有长度和时间的旧回执，迟到回执只报告原目标', () => {
    expect(writeReceipt(saved, true)).toEqual({ state: 'written', applyToSession: true, message: null });
    const late = writeReceipt(saved, false, 'old.md');
    expect(late).toMatchObject({ state: 'written', applyToSession: false });
    expect(late.message).toContain('old.md');
    expect(late.message).toContain('标签');
  });

  it('成功写入后的备份、清理告警与迟到提示同时保留', () => {
    const stat = { ...saved, warnings: ['BACKUP_FAILED', 'TEMP_CLEANUP_FAILED'] };
    expect(writeReceipt(stat, true)).toMatchObject({ state: 'written', applyToSession: true });
    const late = writeReceipt(stat, false, 'notes.md');
    expect(late.message).toContain('文件已保存，旧版备份失败');
    expect(late.message).toContain('清理');
    expect(late.message).toContain('标签');
    expect(late.message).not.toMatch(/_FAILED/);
  });

  it('未收到可靠回执不能视作已保存，保留写后核对和清理提示', () => {
    for (const stat of [null, undefined, { ...saved, len: -1 }, { ...saved, modifiedMs: NaN }, { ...saved, modifiedMs: -1 }]) {
      const receipt = writeReceipt(stat, true, 'result.md');
      expect(receipt).toMatchObject({ state: 'review', applyToSession: false });
      expect(receipt.message).toContain('result.md');
      expect(receipt.message).not.toMatch(/已保存|已写入|已取消/);
    }
    const receipt = writeErrorReceipt(new Error('WRITE_UNVERIFIED:io\nTEMP_CLEANUP_FAILED'), 'output.csv');
    expect(receipt).toMatchObject({ state: 'review', applyToSession: false });
    expect(receipt?.message).toContain('output.csv');
    expect(receipt?.message).toContain('已写入');
    expect(receipt?.message).toContain('清理');
    expect(writeErrorReceipt({ code: 'WRITE_UNVERIFIED', message: 'readback failed' })?.state).toBe('review');
    for (const error of ['CANCELLED', 'EXTERNAL_CHANGED', 'WRITE_UNVERIFIED_OTHER', 'Cannot read WRITE_UNVERIFIED.md']) {
      expect(writeErrorReceipt(error)).toBeNull();
    }
  });

  it('新回执中的写后版本应存在，长度与时间必须和已提交文件一致', () => {
    const version = {
      ...saved, resolvedParent: 'docs', parentId: 'parent', name: 'note.txt', fileId: 'entry',
      absent: false, contentDigest: 'content', encoding: 'UTF-8', bom: 'none', lineEndings: 'lf',
    };
    expect(writeReceipt({ ...saved, version }, true).applyToSession).toBe(true);
    for (const changes of [{ absent: true }, { len: 3 }, { modifiedMs: 11 }]) {
      const receipt = writeReceipt({ ...saved, version: { ...version, ...changes } }, true);
      expect(receipt).toMatchObject({ state: 'review', applyToSession: false });
    }
  });

  it('两种语言都说明写入异常，附加的清理错误不会抹掉原始原因', () => {
    for (const lang of ['zh-CN', 'en-US'] as const) {
      setLang(lang);
      for (const code of ['BACKUP_FAILED', 'WRITE_UNVERIFIED', 'SAME_FILE', 'INVALID_WRITE_TARGET', 'UNSAFE_CREATE', 'CANCELLED', 'TEMP_CLEANUP_FAILED']) {
        expect(errorText(code)).not.toContain(code);
        expect(errorText(code)).toMatch(lang === 'zh-CN' ? /[一-鿿]/ : /^[A-Z]/);
      }
      expect(errorText('disk full\nTEMP_CLEANUP_FAILED')).toContain('disk full');
      expect(errorText('UNMAPPABLE:GBK\nTEMP_CLEANUP_FAILED')).toContain('GBK');
      expect(errorText('UNMAPPABLE:GBK\nTEMP_CLEANUP_FAILED')).not.toContain('UNMAPPABLE');
      expect(t('err.saveStale')).toMatch(lang === 'zh-CN' ? /重新保存/ : /save again/);
    }
    expect(writeReceipt({ ...saved, warnings: ['BACKUP_FAILED'] }, false).message).toMatch(/tab.*backup/is);
  });
});

describe('任务进度和结果', () => {
  it('仅完整检查后的零项显示无结果。受限、跳过、取消、待续均不冒充空结果', () => {
    const empty = { state: 'results', count: 0, complete: true } as const;
    expect(operationText(empty)).toBe(t('fif.noResult'));
    expect(operationText({ ...empty, complete: false })).toContain('不完整');
    expect(operationText({ ...empty, limits: ['100 MiB'] })).toContain('100 MiB');
    expect(operationText({ ...empty, skippedCount: 3 })).toContain('3');
    expect(operationText({ ...empty, cancelled: true })).toContain('取消');
    const partial = operationText({ ...empty, cancelled: true, limits: ['100 MiB'], skippedCount: 3 });
    expect(partial).not.toContain(t('fif.noResult'));
    expect(partial).toMatch(/取消.*100 MiB.*3/);
    expect(operationText({ ...empty, count: 18 })).toContain('18');
  });

  it('进度、未执行、跳过、失败、过期和可回退各自有提示', () => {
    expect(operationText({ state: 'running', processed: 2, total: 20 })).toContain('2/20');
    expect(operationText({ state: 'running', processed: 5 })).toContain('5');
    const states = ['cancelling', 'cancelled', 'notRun', 'skipped', 'failed', 'expired', 'revertible', 'complete', 'partial', 'review'] as const;
    const labels = states.map(state => operationText({ state }));
    expect(new Set(labels).size).toBe(states.length);
    expect(operationText({ state: 'partial' })).toContain('部分完成');
    expect(operationText({ state: 'failed', reason: 'disk full' })).toContain('disk full');
    expect(operationText({ state: 'skipped', reason: 'SAME_FILE' })).not.toContain('SAME_FILE');
  });
});

describe('按原任务收口', () => {
  it('只丢弃过期查询或预览，核对中途标签变化仍按原操作报告导出结果', async () => {
    let current = true;
    const task = new OperationControl({ isCurrent: () => current, cancel: vi.fn() });
    expect(task.preview('old')).toBe('old');
    const verify = vi.fn(async () => saved);
    const writing = task.verifyWrite('report.pdf', verify);
    current = false;
    expect(task.canStart).toBe(false);
    expect(task.preview('late')).toBeUndefined();
    const receipt = await writing;
    expect(verify).toHaveBeenCalledOnce();
    expect(receipt).toMatchObject({ state: 'written', applyToSession: false });
    expect(receipt.message).toContain('report.pdf');
  });

  it('停止启动新目标，保留已到结果，提交中取消不改写已提交目标的结果', async () => {
    const cancel = vi.fn(async () => {});
    const task = new OperationControl({ isCurrent: () => true, cancel });
    const writing = task.verifyWrite('one.txt', async () => saved);
    const requested = task.requestCancel();
    expect(task.canStart).toBe(false);
    await requested;
    expect(cancel).toHaveBeenCalledOnce();
    expect(task.preview('first page')).toBe('first page');
    expect(await writing).toMatchObject({ state: 'written', applyToSession: true });
  });

  it('取消传递失败可重试，提交后连核对结果都未知时停下并保留原因', async () => {
    const cancel = vi.fn(async () => {}).mockRejectedValueOnce(new Error('offline'));
    const task = new OperationControl({ isCurrent: () => true, cancel });
    await expect(task.requestCancel()).rejects.toThrow('offline');
    expect(task.canStart).toBe(false);
    await task.requestCancel();
    expect(cancel).toHaveBeenCalledTimes(2);
    const uncertain = new OperationControl({ isCurrent: () => true, cancel });
    const error = new Error('CANCELLED');
    const receipt = await uncertain.verifyWrite('report.pdf', async () => { throw error; });
    expect(receipt).toMatchObject({ state: 'review', applyToSession: false, error });
    expect(receipt.message).toContain('核对');
    expect(receipt.message).not.toContain('取消');
    expect(uncertain.canStart).toBe(false);
  });

  it('清理等待已发起的核对，失败后只重试本次清理，不重放原操作', async () => {
    let finish!: () => void;
    const pending = new Promise<void>(resolve => { finish = resolve; });
    const verify = vi.fn(async () => { await pending; return saved; });
    const cleanup = vi.fn(async () => {}).mockRejectedValueOnce(new Error('busy'));
    const task = new OperationControl({ isCurrent: () => true, cancel: vi.fn(), cleanup });
    const writing = task.verifyWrite('out.md', verify);
    const closing = task.cleanup();
    expect(task.canStart).toBe(false);
    await Promise.resolve();
    expect(cleanup).not.toHaveBeenCalled();
    finish();
    await writing;
    const failure = await closing;
    expect(failure?.message).toContain('busy');
    expect(failure?.message).toContain('重试');
    await expect(failure?.retry()).resolves.toBeNull();
    await expect(task.cleanup()).resolves.toBeNull();
    expect(verify).toHaveBeenCalledOnce();
    expect(cleanup).toHaveBeenCalledTimes(2);
  });

  it('并发取消请求只发一次，清理等取消送达后才释放任务句柄', async () => {
    let deliver!: () => void;
    const signal = new Promise<void>(resolve => { deliver = resolve; });
    const cancel = vi.fn(() => signal);
    const cleanup = vi.fn();
    const task = new OperationControl({ isCurrent: () => true, cancel, cleanup });
    const first = task.requestCancel();
    expect(task.requestCancel()).toBe(first);
    const closing = task.cleanup();
    await Promise.resolve();
    expect(cancel).toHaveBeenCalledOnce();
    expect(cleanup).not.toHaveBeenCalled();
    deliver();
    await first;
    expect(await closing).toBeNull();
    expect(cleanup).toHaveBeenCalledOnce();
  });
});
