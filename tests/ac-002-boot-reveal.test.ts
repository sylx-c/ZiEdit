// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { startShell } from './shell-behavior-harness';
import { loadSession, settingsLoad, windowReady } from '../src/common/ipc';
import { setLang } from '../src/common/i18n';

afterEach(() => { delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__; });

it('主窗在设置、皮肤与会话恢复都落位后才显示', async () => {
  Object.defineProperty(window, '__TAURI_INTERNALS__', { value: {}, configurable: true });
  setLang('zh-CN');
  const order: string[] = [];
  vi.mocked(settingsLoad).mockImplementationOnce(async () => { order.push('settings'); return { theme: 'graphite' }; });
  vi.mocked(loadSession).mockImplementationOnce(async () => { order.push('session'); return { tabs: [], activeIndex: 0 }; });
  let shown = '';
  vi.mocked(windowReady).mockImplementationOnce(async () => {
    order.push('ready');
    shown = `${document.documentElement.className} ${document.documentElement.dataset.tone}`;
  });
  await startShell();
  // 显示请求与一帧渲染或一个短超时竞速，比启动序列的最后一步晚到：留出这段真实时间再断言。
  await new Promise(resolve => setTimeout(resolve, 250));
  expect(order).toEqual(['settings', 'session', 'ready']);
  expect(windowReady).toHaveBeenCalledTimes(1);
  // 深色皮肤必须在显示之前落到根节点上，否则窗口出现的第一帧是浅色。
  expect(shown).toBe('th-graphite dark');
});
