// 本地工作目录：发布验收、许可核验与原生门禁的中间产物都落在这里——验证报告、候选安装包、隔离解包目录、
// 隔离的门禁构建、门禁运行目录与运行语料。它们体积大、与机器和这一次运行绑定，绝不入库。
//
// 位置由环境变量 ZIEDIT_WORK_DIR 指定；没有设置时是仓库根下的 .ziedit-work/（已在 .gitignore 里，
// 推送防线也会拦它）。各脚本接受显式的路径参数时一律以参数为准。默认位置之所以留在仓库之内：
// 清单里记录的路径都相对于仓库根，放在仓库之外会把本机的用户名等路径信息带进公开发布的清单。
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** 仓库根（本文件在 scripts/ 下）。 */
export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** 工作目录下的一条路径：环境变量指定了位置就用它，否则是 <仓库>/.ziedit-work/。 */
export function workDir(...parts) {
  const base = process.env.ZIEDIT_WORK_DIR?.trim();
  return path.resolve(base || path.join(REPO_ROOT, '.ziedit-work'), ...parts);
}
