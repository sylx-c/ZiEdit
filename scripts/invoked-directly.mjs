// invoked-directly.mjs — 判断当前模块是不是命令行入口（供各脚本的「直跑才执行 main」判定共用）。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** 判断调用方模块是不是命令行入口。比较真实路径（Windows 上不区分大小写）。
 *  手写的 `path.resolve(argv[1]) === fileURLToPath(import.meta.url)` 在盘符或目录大小写不同、
 *  或经联接点进入时会判否——main() 被跳过而进程以 0 退出，什么都没校验却像是通过了。
 *  moduleUrl 必须由调用方传入自己的 import.meta.url（本模块里的 import.meta.url 指向本模块自己）。
 *  模块只是被导入时返回 false。 */
export function invokedDirectly(argv1, moduleUrl, platform = process.platform) {
  if (!argv1 || !moduleUrl) return false;
  const canonical = value => { try { const real = fs.realpathSync.native(value); return platform === 'win32' ? real.toLowerCase() : real; } catch { return null; } };
  const entry = canonical(path.resolve(argv1)), self = canonical(fileURLToPath(moduleUrl));
  return entry !== null && entry === self;
}
