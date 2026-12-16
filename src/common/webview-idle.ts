import { invoke } from '@tauri-apps/api/core';

// 宿主进托盘后页面可能一直报告 visible，直到延时挂起才改变。
let inTray = false;
export const TRAY_RESTORED = 'ziedit-tray-restored';

export function pollingPaused(): boolean {
  return inTray || document.hidden;
}

export function setTrayHidden(hidden: boolean): void {
  if (inTray === hidden) return;
  inTray = hidden;
  if (!hidden) document.dispatchEvent(new Event(TRAY_RESTORED));
}

// 并发保存、上传和导出共享一个忙态。按顺序发送边沿，防止旧的解除通知越过新任务。
let active = 0;
let transition = Promise.resolve();

export function syncWebviewBusy(): Promise<void> {
  if (typeof window === 'undefined' || !('__TAURI_INTERNALS__' in window)) return Promise.resolve();
  const busy = active > 0;
  transition = transition.then(() => invoke<void>('webview_set_idle_busy', { busy }))
    .catch(error => console.warn('webview_set_idle_busy', error));
  return transition;
}

export async function withWebviewBusy<T>(work: () => Promise<T>): Promise<T> {
  if (typeof window === 'undefined' || !('__TAURI_INTERNALS__' in window)) return work();
  active++;
  try {
    await (active === 1 ? syncWebviewBusy() : transition);
    return await work();
  } finally {
    if (--active === 0) await syncWebviewBusy();
  }
}
