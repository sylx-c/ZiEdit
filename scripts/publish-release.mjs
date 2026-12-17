// 公开发布放行：v* 标签 CI 只上传草稿 Release 与候选包；
// 本脚本由维护者在本地显式执行，复用 release-acceptance 的源码/包/报告摘要校验，
// 全部验收通过才允许把草稿转为公开；默认只核验不发布（dry-run）。
// 用法：
//   node scripts/publish-release.mjs v1.0.0 <候选目录>/build-manifest.json                        # 只核验
//   node scripts/publish-release.mjs v1.0.0 <候选目录>/build-manifest.json --publish --notes <notes.md>  # 转为公开
// --publish 必须附带 --notes：放行前先以严格模式跑发布说明格式守卫（scripts/check-release-notes.mjs），
// 守卫不过就不碰许可门禁与 GitHub——发布动作不能绕过守卫。
import path from "node:path";
import { fileURLToPath } from "node:url";
import { invokedDirectly } from './invoked-directly.mjs';
import { spawnSync } from "node:child_process";
import { readJson, sha256 } from "./build-provenance.mjs";
import fs from 'node:fs';
import { releaseAcceptance } from "./release-acceptance.mjs";

const USAGE = "用法: node scripts/publish-release.mjs <vTag> <manifest.json> [--publish --notes <notes.md>]";

export function publishDecision(root, tag, manifest) {
  const errors = [];
  if (tag !== "v" + manifest.version) errors.push("标签 " + tag + " 与候选版本 v" + manifest.version + " 不一致");
  const acceptance = releaseAcceptance(root, manifest, manifest.evidence ?? {});
  if (!acceptance.releaseReady) errors.push("验收证据未全部通过：缺项/异源/包变化/试用未完成均拒绝放行");
  return { publish: errors.length === 0, errors, checks: acceptance.checks };
}

/** 命令行主体（返回进程退出码；deps 供单测注入子进程与仓库根目录）。
 *  放行顺序：参数完整 → 验收证据 → 发布说明守卫（严格）→ 许可门禁 → 安装包解包验收 → gh。 */
export function publishCli(argv, deps = {}) {
  const spawn = deps.spawnSync ?? spawnSync;
  const [tag, manifestArg, ...flags] = argv;
  if (!tag || !manifestArg) {
    console.error(USAGE);
    return 2;
  }
  const publish = flags.includes("--publish");
  let notes;
  if (publish) {
    const at = flags.indexOf("--notes");
    notes = at >= 0 ? flags[at + 1] : undefined;
    if (!notes || notes.startsWith("--")) {
      console.error("--publish 必须附带 --notes <notes.md>：发布说明须先过格式守卫，放行动作不能绕过它。");
      console.error(USAGE);
      return 2;
    }
  }
  const root = deps.root ?? path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const manifest = readJson(path.resolve(manifestArg));
  const decision = publishDecision(root, tag, manifest);
  const checks = Object.fromEntries(Object.entries(decision.checks).map(([k, v]) => [k, v.status]));
  console.log(JSON.stringify({ publish: decision.publish, errors: decision.errors, checks }, null, 2));
  if (!decision.publish) return 1;
  if (!publish) {
    console.log("dry-run：验收通过；加 --publish --notes <notes.md> 才会把草稿 Release 转为公开。");
    return 0;
  }
  // 守卫脚本按本模块位置解析（不依赖 cwd）；cwd 仍是仓库根目录，守卫与许可门禁按仓库相对路径读文件
  const script = name => fileURLToPath(new URL(name, import.meta.url));
  const notesGate = spawn(process.execPath, [script('./check-release-notes.mjs'), notes], { cwd: root, stdio: 'inherit' });
  if (notesGate.status !== 0) throw new Error('发布说明格式守卫未通过，拒绝公开发布。');
  const licenseGate = spawn(process.execPath, [script('./verify-license-compliance.mjs')], { cwd: root, stdio: 'inherit' });
  if (licenseGate.status !== 0) throw new Error('版权来源/许可门禁未通过，拒绝公开发布。');
  const delivered = (manifest.licenseDelivery ?? []).map(ref => {
    const file = path.resolve(root, ref.path);
    if (sha256(fs.readFileSync(file)) !== ref.sha256) throw new Error('安装包许可验收报告已变化。');
    return readJson(file);
  });
  if (!manifest.artifacts?.filter(item => item.path.endsWith('.exe')).every(item => delivered.some(report => report.status === 'passed' && report.installerSHA256 === item.sha256)) || !delivered.length) throw new Error('缺少本安装包的许可/源码解包验收，拒绝发布。');
  const r = spawn("gh", ["release", "edit", tag, "--draft=false"], { stdio: 'inherit' });
  return r.status ?? 1;
}

if (invokedDirectly(process.argv[1], import.meta.url)) process.exit(publishCli(process.argv.slice(2)));
