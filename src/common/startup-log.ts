// 启动失败诊断：WebView 控制台与本地运行日志双写。
// 本地运行日志由 Rust 日志插件落盘；前端不引插件包（不新增 npm 依赖），直接经 IPC 调用
// 插件自带命令。参数结构与官方插件 JS 实现一致：{ level, message, location, file, line, keyValues }，
// level 取 LogLevel.Error = 5（数值枚举，与 log crate 级别对应）。
import { invoke } from '@tauri-apps/api/core';

const LOG_LEVEL_ERROR = 5;

/** 一次启动失败的三要素：语种（无明确语种时省略）、阶段、尝试次数（可选）与错误本体 */
export interface StartupFailure {
  lang?: string;
  stage: string;
  attempt?: string;
  error: unknown;
}

/** 写一条启动失败诊断：console.error 留 WebView 控制台，IPC 写本地运行日志。
 *  写日志失败（插件未就绪 / 权限缺失）只静默放弃：启动不得被诊断本身阻断。 */
export function logStartupFailure(info: StartupFailure): void {
  const { lang, stage, attempt, error } = info;
  const detail = String(error);
  const message = `startup failed: stage=${stage}${lang ? ` lang=${lang}` : ''}${attempt ? ` attempt=${attempt}` : ''} error=${detail}`;
  console.error(message, error);
  if (!('__TAURI_INTERNALS__' in window)) return;
  void invoke('plugin:log|log', {
    level: LOG_LEVEL_ERROR,
    message,
    keyValues: { lang: lang ?? undefined, stage, attempt: attempt ?? undefined, error: detail },
  }).catch(() => { /* 本地运行日志不可用：不影响启动 */ });
}
