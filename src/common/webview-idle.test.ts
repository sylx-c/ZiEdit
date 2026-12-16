// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { withWebviewBusy } from './webview-idle';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(async () => undefined) }));
afterEach(() => vi.unstubAllGlobals());

it('重叠写入中一个失败时仍保护另一个，最后一个结束才解除', async () => {
  vi.stubGlobal('__TAURI_INTERNALS__', {});
  let finish: () => void = () => { throw new Error('save not started'); };
  const pending = new Promise<void>(resolve => { finish = resolve; });
  const saving = withWebviewBusy(() => pending);
  await expect(withWebviewBusy(async () => { throw new Error('upload'); })).rejects.toThrow('upload');
  expect(vi.mocked(invoke).mock.calls).toEqual([['webview_set_idle_busy', { busy: true }]]);
  finish();
  await saving;
  expect(vi.mocked(invoke).mock.calls).toEqual([
    ['webview_set_idle_busy', { busy: true }],
    ['webview_set_idle_busy', { busy: false }],
  ]);
});
