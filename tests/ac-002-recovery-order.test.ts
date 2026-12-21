import { beforeEach, expect, it, vi } from 'vitest';
const call = vi.hoisted(() => vi.fn());
vi.mock('@tauri-apps/api/core', () => ({ invoke: call }));
import { recoveryDiscard, recoveryRead, recoverySnapshot } from '../src/common/ipc';

beforeEach(() => { call.mockReset(); });

it('在途快照完成后再弃快照，失败不阻断下一次操作', async () => {
  let finish!: () => void;
  call.mockImplementation((command: string) => command === 'recovery_snapshot' ? new Promise<void>(resolve => { finish = resolve; }) : Promise.resolve());
  const snapshot = recoverySnapshot('a.txt', 'dirty', 0, 0, false);
  const discard = recoveryDiscard(['a.txt']);
  await Promise.resolve();
  expect(call.mock.calls.map(args => args[0])).toEqual(['recovery_snapshot']);
  finish();
  await Promise.all([snapshot, discard]);
  expect(call.mock.calls.map(args => args[0])).toEqual(['recovery_snapshot', 'recovery_discard']);
  call.mockRejectedValueOnce(new Error('controlled failure'));
  await expect(recoverySnapshot('a.txt', 'new', 0, 0, false)).rejects.toThrow('controlled failure');
  await expect(recoveryDiscard(['a.txt'])).resolves.toBeUndefined();
});

it('弃旧表格快照与新快照并发时，预览只读到队尾已确认的独立版本和原始格式', async () => {
  const key = 'items.tsv';
  const meta = { kind: 'table', encoding: 'UTF-8', delimiter: '\t', lineEndings: 'crlf' } as const;
  let release!: () => void;
  const blocked = new Promise<void>(resolve => { release = resolve; });
  let saved: unknown = null;
  call.mockImplementation(async (command: string, args) => {
    if (command === 'recovery_read') return saved;
    if (command === 'recovery_discard') {
      await blocked;
      saved = null;
      return;
    }
    saved = { key: args.key, content: args.content, ...args.meta };
    return { skipped: false, evicted: 0 };
  });
  await recoverySnapshot(key, 'a\t1\r\n', 100, 5, false, meta);
  const discard = recoveryDiscard([key]);
  const snapshot = recoverySnapshot(key, 'a\t2\r\n', 100, 5, false, meta);
  const preview = recoveryRead(key);
  await Promise.resolve();
  expect(call.mock.calls.map(args => args[0])).toEqual(['recovery_snapshot', 'recovery_discard']);
  release();
  await Promise.all([discard, snapshot]);
  await expect(preview).resolves.toEqual({ key, content: 'a\t2\r\n', ...meta });
  expect(call.mock.calls.map(args => args[0])).toEqual(['recovery_snapshot', 'recovery_discard', 'recovery_snapshot', 'recovery_read']);
});
