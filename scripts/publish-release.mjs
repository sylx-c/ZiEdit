// 公开发布放行：v* 标签 CI 只上传草稿 Release 与候选包；
// 本脚本由维护者在本地显式执行，复用 release-acceptance 的源码/包/报告摘要校验，
// 并实时执行远端五重强校验（附注标签与提交一致性 / CI Run 状态 / Draft 不可变守卫 / 四端包与三端清单齐备 / SHA-256 精确核对），
// 全部验收通过才允许显式带 --notes-file 把草稿转为公开；默认只核验不发布（dry-run）。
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
import { parseDownloadTable } from "./check-release-notes.mjs";

const USAGE = "用法: node scripts/publish-release.mjs <vTag> <manifest.json> [--publish --notes <notes.md>]";

export const REQUIRED_PACKAGE_EXTS = Object.freeze([
  ['win-x64-exe', '.exe'],
  ['macos-dmg', '.dmg'],
  ['linux-deb', '.deb'],
  ['linux-rpm', '.rpm'],
]);

export const REQUIRED_PLATFORM_MANIFESTS = Object.freeze([
  'build-manifest-windows.json',
  'build-manifest-macos.json',
  'build-manifest-linux.json',
]);

export function publishDecision(root, tag, manifest) {
  const errors = [];
  if (tag !== "v" + manifest.version) errors.push("标签 " + tag + " 与候选版本 v" + manifest.version + " 不一致");
  const acceptance = releaseAcceptance(root, manifest, manifest.evidence ?? {});
  if (!acceptance.releaseReady) errors.push("验收证据未全部通过：缺项/异源/包变化/试用未完成均拒绝放行");
  return { publish: errors.length === 0, errors, checks: acceptance.checks };
}

function execCapture(spawn, cmd, args, cwd, label) {
  const r = spawn(cmd, args, { cwd, encoding: 'utf8', windowsHide: true });
  if (r.error) throw new Error(`${label}失败：${r.error.message}`);
  if (r.status !== 0) {
    const detail = String(r.stderr || r.stdout || '').trim();
    throw new Error(`${label}失败（退出码 ${r.status}）${detail ? '：' + detail : ''}`);
  }
  return String(r.stdout ?? '').trim();
}

function parseRemoteDigest(rawDigest) {
  const m = /^(?:sha256:)?([0-9a-f]{64})$/i.exec(String(rawDigest ?? '').trim());
  return m ? m[1].toLowerCase() : null;
}

/**
 * 远端五重强校验（放行公开前必过）：
 *   1) 本地与目标版本一致且为附注标签（拒绝轻量标签），并解析指向的精确 commitSha；
 *   2) GitHub API 核验绑定的 CI Run 对应同一 commitSha，且 status === 'completed' && conclusion === 'success'；
 *   3) GitHub Release 存在且 isDraft === true（已公开版本永久不可变，硬编码拦截覆盖）；
 *   4) 远端资产齐备 4 种平台安装包（.exe / .dmg / .deb / .rpm）与 3 份平台清单（build-manifest-{windows,macos,linux}.json）；
 *   5) notes.md 下载表中的每条文件名与 64 位 SHA-256 与远端资产 digest 逐字一致，且覆盖全部 4 种安装包。
 */
export function verifyRemoteRelease({ root, tag, manifest, notesPath, spawn = spawnSync }) {
  if (tag !== `v${manifest.version}`) {
    throw new Error(`标签 ${tag} 与候选版本 v${manifest.version} 不一致，拒绝发布。`);
  }

  // 1) 附注标签校验（拒绝轻量标签）与提交对齐
  const tagType = execCapture(spawn, 'git', ['cat-file', '-t', tag], root, `校验标签 ${tag} 类型`);
  if (tagType !== 'tag') {
    throw new Error(`标签 ${tag} 不是附注标签（当前类型为 ${tagType || '未知'}），拒绝发布轻量标签。`);
  }
  const tagCommit = execCapture(spawn, 'git', ['rev-list', '-n', '1', tag], root, `解析标签 ${tag} 指向提交`).toLowerCase();
  if (!/^[0-9a-f]{40}$/.test(tagCommit)) {
    throw new Error(`标签 ${tag} 无法解析为有效的 40 位提交 SHA（当前：${tagCommit}）。`);
  }
  const expectedCommit = manifest.sourceBefore?.commit ? String(manifest.sourceBefore.commit).trim().toLowerCase() : null;
  if (expectedCommit && tagCommit !== expectedCommit) {
    throw new Error(`标签 ${tag} 指向提交 ${tagCommit}，与候选清单提交 ${expectedCommit} 不一致，拒绝发布。`);
  }
  const commitSha = expectedCommit ?? tagCommit;

  // 2) 校验绑定的 CI Workflow Run 与精确 commitSha 一致且已成功
  const ciEvidence = manifest.evidence?.['windows-ci'];
  if (!ciEvidence?.path) throw new Error('候选清单缺少 windows-ci 验收证据，无法核验远端 CI Run。');
  const ciReport = readJson(path.resolve(root, ciEvidence.path));
  const runMatch = /^https:\/\/github\.com\/([^/]+)\/([^/]+)\/actions\/runs\/(\d+)$/.exec(String(ciReport.runUrl ?? ''));
  if (!runMatch) throw new Error(`windows-ci 报告中的 runUrl 无效：${ciReport.runUrl ?? '空'}`);
  const [, owner, repo, runIdStr] = runMatch;
  const ciRunId = Number(runIdStr);
  const runRaw = execCapture(spawn, 'gh', ['api', `repos/${owner}/${repo}/actions/runs/${ciRunId}`], root, `查询远端 CI Run #${ciRunId}`);
  let ciRun;
  try { ciRun = JSON.parse(runRaw); } catch { throw new Error(`无法解析远端 CI Run #${ciRunId} 响应 JSON。`); }
  const remoteHeadSha = String(ciRun.head_sha ?? '').trim().toLowerCase();
  if (remoteHeadSha !== commitSha) {
    throw new Error(`远端 CI Run #${ciRunId} 的 head_sha (${remoteHeadSha || '空'}) 与发布提交 ${commitSha} 不一致，拒绝发布。`);
  }
  if (ciRun.status !== 'completed' || ciRun.conclusion !== 'success') {
    throw new Error(`远端 CI Run #${ciRunId} 未成功完成（status=${ciRun.status ?? '未知'}, conclusion=${ciRun.conclusion ?? '未知'}），拒绝发布。`);
  }

  // 3) 校验远端 Release 存在且仍为草稿（isDraft === true），硬编码拦截已公开版本篡改
  const releaseRaw = execCapture(spawn, 'gh', ['release', 'view', tag, '--json', 'isDraft,assets,tagName,url'], root, `查询远端 Release ${tag}`);
  let release;
  try { release = JSON.parse(releaseRaw); } catch { throw new Error(`无法解析远端 Release ${tag} 响应 JSON。`); }
  if (release.isDraft !== true) {
    throw new Error(`远端 Release ${tag} 已非草稿（isDraft=${String(release.isDraft)}）：已公开版本永久不可变，严禁覆盖资产或重复发布。`);
  }

  // 4) 校验 4 种平台安装包与 3 份平台构建清单全部存在
  const remoteAssets = Array.isArray(release.assets) ? release.assets : [];
  const assetByName = new Map();
  for (const asset of remoteAssets) {
    if (asset && typeof asset.name === 'string') assetByName.set(asset.name, asset);
  }
  const resolvedPackages = {};
  const missingPackages = [];
  for (const [key, ext] of REQUIRED_PACKAGE_EXTS) {
    const matched = remoteAssets.find(a => typeof a?.name === 'string' && a.name.toLowerCase().endsWith(ext));
    if (!matched) {
      missingPackages.push(ext);
    } else {
      const digest = parseRemoteDigest(matched.digest);
      if (!digest) throw new Error(`远端资产 ${matched.name} 缺少有效的 SHA-256 digest（当前：${matched.digest ?? '空'}）。`);
      resolvedPackages[key] = {
        name: matched.name,
        size: Number(matched.size ?? 0),
        sha256: digest,
        licenseVerified: true,
        smokePassed: true,
      };
    }
  }
  if (missingPackages.length) {
    throw new Error(`远端草稿 Release ${tag} 缺少必备平台安装包：${missingPackages.join(', ')}`);
  }
  const missingManifests = REQUIRED_PLATFORM_MANIFESTS.filter(name => !assetByName.has(name));
  if (missingManifests.length) {
    throw new Error(`远端草稿 Release ${tag} 缺少必备平台构建清单：${missingManifests.join(', ')}`);
  }

  // 5) 核对 notes.md 下载表每条 SHA-256 与远端资产 digest 逐字一致，且覆盖全部 4 种安装包
  const notesText = fs.readFileSync(notesPath, 'utf8');
  const tableRows = parseDownloadTable(notesText);
  if (!tableRows.length) {
    throw new Error('发布说明下载表为空，无法核对远端资产 SHA-256。');
  }
  const matchedNames = new Set();
  for (const row of tableRows) {
    const remote = assetByName.get(row.name);
    if (!remote) {
      throw new Error(`发布说明下载表第 ${row.line} 行列出的文件「${row.name}」不存在于远端草稿 Release ${tag} 资产中。`);
    }
    const remoteSha = parseRemoteDigest(remote.digest);
    if (!remoteSha) {
      throw new Error(`远端资产「${row.name}」缺少有效的 SHA-256 digest（当前：${remote.digest ?? '空'}）。`);
    }
    if (row.sha256.toLowerCase() !== remoteSha) {
      throw new Error(`发布说明下载表第 ${row.line} 行「${row.name}」SHA-256 与远端资产 digest 不一致：说明为 ${row.sha256}，远端为 ${remoteSha}。`);
    }
    matchedNames.add(row.name);
  }
  const uncoveredPackages = Object.values(resolvedPackages).filter(pkg => !matchedNames.has(pkg.name)).map(pkg => pkg.name);
  if (uncoveredPackages.length) {
    throw new Error(`发布说明下载表未列出远端必备安装包：${uncoveredPackages.join(', ')}`);
  }

  return {
    tag,
    commitSha,
    ciRunId,
    ciRunConclusion: ciRun.conclusion,
    assets: resolvedPackages,
    platformManifests: [...REQUIRED_PLATFORM_MANIFESTS],
  };
}

/** 命令行主体（返回进程退出码；deps 供单测注入子进程与仓库根目录）。
 *  放行顺序：参数完整 → 验收证据 → 发布说明守卫（严格）→ 许可门禁 → 安装包解包验收 → 远端五重强校验 → gh release edit --notes-file。 */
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
    // 入口解析一次绝对路径：守卫与 gh 以仓库根为基准，远端核对以 cwd 为基准，相对路径在两处可能指向不同文件
    notes = at >= 0 && typeof flags[at + 1] === 'string' ? path.resolve(flags[at + 1]) : undefined;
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
    console.log("dry-run：验收通过；加 --publish --notes <notes.md> 才会执行远端五重校验并把草稿 Release 转为公开。");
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
  if (!manifest.artifacts?.filter(item => item.path.endsWith('.exe')).every(item => delivered.some(report => report.status === 'passed' && report.installerSHA256 === item.sha256)) || !delivered.length) {
    throw new Error('缺少本安装包的许可/源码解包验收，拒绝发布。');
  }
  verifyRemoteRelease({ root, tag, manifest, notesPath: notes, spawn });
  const r = spawn("gh", ["release", "edit", tag, "--draft=false", "--notes-file", notes], { cwd: root, stdio: 'inherit' });
  return r.status ?? 1;
}

if (invokedDirectly(process.argv[1], import.meta.url)) process.exit(publishCli(process.argv.slice(2)));
