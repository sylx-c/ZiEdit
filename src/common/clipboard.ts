// 统一剪贴板读写：桌面走 tauri-plugin-clipboard-manager（原生通道，
// 无 WebView2「想要查看剪贴板」权限弹窗）；Web harness（无 Tauri IPC，浏览器测试）
// 回退 navigator.clipboard。全部读写必须经由此模块，不得散落 navigator 调用。
import { convertEol } from './text';
import type { ClipboardImageWriteResult } from './ipc';

/** 复制原始图片像素到系统剪贴板；Web 环境没有原生位图通道，明确失败而不伪成功。 */
export async function copyImage(path: string): Promise<ClipboardImageWriteResult> {
  if (!inTauri()) throw new Error('CLIPBOARD_UNAVAILABLE');
  const { clipboardWriteImage } = await import('./ipc');
  return clipboardWriteImage(path);
}

/** 是否运行在 Tauri 桌面环境（与 app.ts 探测方式一致） */
function inTauri(): boolean {
  return '__TAURI_INTERNALS__' in window;
}

/** 读剪贴板文本；不可用/失败返回 ''（调用方以空串视为无内容，不中断流程）。
 *  出口统一行尾归一（CRLF/CR→LF）：Windows 其他应用复制的多行文本带
 *  \r，混进内容会让列粘贴逐行错位；编辑缓冲内部恒 LF（CM6 装载/插入均按 \r\n|\r|\n 分行），
 *  普通粘贴与列粘贴同口径。 */
export async function readClipboardText(): Promise<string> {
  let raw = '';
  if (inTauri()) {
    try {
      const { readText } = await import('@tauri-apps/plugin-clipboard-manager');
      raw = await readText();
    } catch {
      return '';
    }
  } else {
    try {
      raw = await navigator.clipboard.readText();
    } catch {
      return '';
    }
  }
  return convertEol(raw, '\n');
}

/** 写剪贴板文本；失败静默（复制失败不打断主流程，状态栏无提示为既有口径） */
export async function writeClipboardText(text: string): Promise<void> {
  await writeClipboardTextChecked(text);
}

/**
 * 写富文本剪贴板：HTML 与纯文本回退同时写入——粘贴到支持富文本的目标（Word、邮件、网页编辑器）保留格式，
 * 其余目标得到纯文本。回报语义与 writeClipboardTextChecked 相同；原生通道写不了 HTML 时退回只写纯文本。
 */
export async function writeClipboardHtml(html: string, plain: string): Promise<boolean> {
  if (writeSink) return writeSink(plain);
  if (inTauri()) {
    try {
      const { writeHtml } = await import('@tauri-apps/plugin-clipboard-manager');
      await writeHtml(html, plain);
      return true;
    } catch {
      return writeClipboardTextChecked(plain);
    }
  }
  try {
    if (typeof navigator.clipboard?.write === 'function' && typeof ClipboardItem !== 'undefined') {
      await navigator.clipboard.write([new ClipboardItem({
        'text/html': new Blob([html], { type: 'text/html' }),
        'text/plain': new Blob([plain], { type: 'text/plain' }),
      })]);
      return true;
    }
  } catch {
    /* 退回纯文本通道 */
  }
  return writeClipboardTextChecked(plain);
}

/**
 * 「写剪贴板文本」的替身：设置后不再写系统剪贴板，文本交给它并按它的结果回报（原生验收的测试桥用）。
 * 门禁应用的 WebView 配置目录不隔离系统剪贴板，Tauri 的 IPC 入口又不可替换——没有这个出口，
 * 验证一次 Ctrl+C 就会覆盖使用者剪贴板里的内容。正式运行时永远不设置。
 */
let writeSink: ((text: string) => Promise<boolean>) | undefined;
export function setClipboardWriteSink(sink: ((text: string) => Promise<boolean>) | undefined): void { writeSink = sink; }

/** 写剪贴板文本并回报结果（Markdown parity：复制失败需可见反馈）。
 *  与 writeClipboardText 同通道同回退，仅把静默 catch 转成布尔结果——需要向用户
 *  反馈失败/成功的调用方（Markdown 代码块复制等）使用本变体；既有调用方行为不变。 */
export async function writeClipboardTextChecked(text: string): Promise<boolean> {
  if (writeSink) return writeSink(text);
  if (inTauri()) {
    try {
      const { writeText } = await import('@tauri-apps/plugin-clipboard-manager');
      await writeText(text);
      return true;
    } catch {
      return false;
    }
  }
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}
