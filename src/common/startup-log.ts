// 启动失败诊断：WebView 控制台与本地运行日志双写。
// 本地运行日志由 Rust 侧自管的文件日志器落盘，经应用自己的命令写入，不依赖任何日志插件。
import { invoke } from '@tauri-apps/api/core';

/** 一次启动失败的三要素：语种（无明确语种时省略）、阶段、尝试次数（可选）与错误本体 */
export interface StartupFailure {
  lang?: string;
  stage: string;
  attempt?: string;
  error: unknown;
}

/** 写一条启动失败诊断：console.error 留 WebView 控制台，应用命令 log_startup_failure 写本地运行日志。
 *  写日志失败（后端日志器未就绪）只静默放弃：启动不得被诊断本身阻断。 */
export function logStartupFailure(info: StartupFailure): void {
  const { lang, stage, attempt, error } = info;
  const detail = String(error);
  const message = `startup failed: stage=${stage}${lang ? ` lang=${lang}` : ''}${attempt ? ` attempt=${attempt}` : ''} error=${detail}`;
  console.error(message, error);
  if (!('__TAURI_INTERNALS__' in window)) return;
  void invoke('log_startup_failure', { message }).catch(() => { /* 本地运行日志不可用：不影响启动 */ });
}
