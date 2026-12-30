import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { fileEvidence, MARKDOWN_PERF_FULL_COUNT, MARKDOWN_FUNCTIONAL_COUNT, RELEASE_CHECKS_MAJOR } from "./release-acceptance.mjs";
import { writeJson } from "./build-provenance.mjs";
import { publishCli, publishDecision, verifyRemoteRelease } from "./publish-release.mjs";
import { parseDownloadTable } from "./check-release-notes.mjs";
import { cleanupPlan, failedNotification, main as cleanupCiFailures } from "./cleanup-ci-failures.mjs";

const COMMIT_SHA = "1".repeat(40);
const OTHER_COMMIT_SHA = "2".repeat(40);
const HASH_EXE = "a".repeat(64);
const HASH_DMG = "0123456789abcdef".repeat(4);
const HASH_DEB = "b".repeat(64);
const HASH_RPM = "c".repeat(64);
const HASH_M_WIN = "d".repeat(64);
const HASH_M_MAC = "e".repeat(64);
const HASH_M_LIN = "f".repeat(64);

function candidateFixture({ withLicenseDelivery = false } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ziedit-publish-"));
  fs.writeFileSync(path.join(root, "setup.exe"), "installer");
  fs.writeFileSync(path.join(root, "native.json"), "actual observations");
  const source = { sha256: "source", commit: COMMIT_SHA, dirty: false };
  const exeArtifact = fileEvidence(root, path.join(root, "setup.exe"));
  const manifest = { version: "1.0.0", status: "candidate", channel: "release", platform: "win32",
    sourceBefore: source, sourceAfter: source, artifacts: [exeArtifact], evidence: {} };
  for (const kind of RELEASE_CHECKS_MAJOR) {
    const isFunc = kind === "markdown-functional";
    const report = { kind, verdict: true, platform: "win32", sourceBefore: source, sourceAfter: source, exeSha256: "gate-exe",
      installerSha256: exeArtifact.sha256, independentEnvironment: true,
      runUrl: "https://github.com/test/repo/actions/runs/123", durationMs: 1200000,
      files: [fileEvidence(root, path.join(root, "native.json"))],
      matrix: {
        mode: isFunc ? "functional" : "perf", corpusSet: isFunc ? undefined : "full",
        verdict: true, displayChanged: false, webviewEnvironment: { scale: 1, gpu: "GPU" },
        results: Array.from({ length: isFunc ? MARKDOWN_FUNCTIONAL_COUNT : MARKDOWN_PERF_FULL_COUNT }, () => ({ verdict: true })),
      },
      ...(kind === "remote-images" ? { summary: { verdict: true, gates: [{ id: "remote-images", verdict: true, exitCode: 0 }] } } : {}),
      days: ["2026-01-01", "2026-01-02"].map(date => ({ date, minutes: 60, tester: "Tester", notes: "editing", blockers: 0 })) };
    const file = path.join(root, kind + ".json");
    writeJson(file, report);
    manifest.evidence[kind] = fileEvidence(root, file);
  }
  if (withLicenseDelivery) {
    const licFile = path.join(root, "license-delivery.json");
    writeJson(licFile, { status: "passed", installerSHA256: exeArtifact.sha256 });
    manifest.licenseDelivery = [fileEvidence(root, licFile)];
  }
  return { root, manifest };
}

test("公开发布放行：标签一致且全部验收通过才允许，缺项/篡改/错版均拒绝", () => {
  const { root, manifest } = candidateFixture();
  try {
    assert.equal(publishDecision(root, "v1.0.0", manifest).publish, true);
    assert.equal(publishDecision(root, "v1.0.2", manifest).publish, false); // 错版标签
    const missing = { ...manifest, evidence: {} };
    assert.equal(publishDecision(root, "v1.0.0", missing).publish, false); // 无证据
    const partial = { ...manifest, evidence: { ...manifest.evidence } };
    delete partial.evidence["trial-two-days"];
    assert.equal(publishDecision(root, "v1.0.0", partial).publish, false); // 缺实际试用
    fs.writeFileSync(path.join(root, "native.json"), "modified observations");
    assert.equal(publishDecision(root, "v1.0.0", manifest).publish, false); // 证据被篡改
  } finally { fs.rmSync(root, { recursive: true }); }
});

// ---- 发布说明格式守卫（scripts/check-release-notes.mjs）：默认严格，--allow-draft 仅放行占位词/哈希 ----
const notesGuard = fileURLToPath(new URL("./check-release-notes.mjs", import.meta.url));
const HASH_A = HASH_EXE;
// 定稿说明：按固定版式（简介 → 下载 → 测试状态 → 构建说明 → 本版亮点 → 验证），哈希取反引号与裸串两种写法，含 4 端安装包与 3 端清单。
function finalisedNote() {
  return [
    "ZiEdit 1.0.0 是一款离线优先的桌面文件查看与编辑工具：大文本与代码、Markdown 写作、表格 / 图片 / Office 查看、双文件对比，全部在本地完成，不需要账号。",
    "",
    "## 下载",
    "",
    "| 平台 | 文件名 | SHA-256 |",
    "|---|---|---|",
    `| Windows x64 | \`ZiEdit_1.0.0_x64-setup.exe\` | \`${HASH_EXE}\` |`,
    `| macOS (Apple Silicon) | \`ZiEdit_1.0.0_aarch64.dmg\` | ${HASH_DMG} |`,
    `| Linux (.deb) | \`ZiEdit_1.0.0_amd64.deb\` | \`${HASH_DEB}\` |`,
    `| Linux (.rpm) | \`ZiEdit-1.0.0-1.x86_64.rpm\` | \`${HASH_RPM}\` |`,
    `| Windows 构建清单 | build-manifest-windows.json | \`${HASH_M_WIN}\` |`,
    `| macOS 构建清单 | build-manifest-macos.json | \`${HASH_M_MAC}\` |`,
    `| Linux 构建清单 | build-manifest-linux.json | \`${HASH_M_LIN}\` |`,
    "",
    "（哈希取自 GitHub 附件 digest，不抄本地构建值。）",
    "",
    "## 测试状态",
    "",
    "仅 Windows 经实机测试；macOS/Linux CI 构建、未经实机验证。",
    "",
    "## 构建说明",
    "",
    "- 同源提交/标签：[v1.0.0](https://github.com/sylx-c/ZiEdit/tree/v1.0.0)；逐平台清单文件 `build-manifest-*.json` 随附件提供。",
    "",
    "## 本版亮点",
    "",
    "- **统一工作台**：工具栏左段恒定动作、右端命令面板与主题；",
    "  菜单并入标题栏，头部可在紧凑与经典之间切换。",
    "",
    "## 验证",
    "",
    "变更明细见 [CHANGELOG](https://github.com/sylx-c/ZiEdit/blob/main/docs/CHANGELOG.md) 1.0.0 节。",
    "",
  ].join("\n");
}
// 本地草稿：与真实草稿同形——「待授权草稿」引用块 + 下载表哈希列留占位文字。
function draftNote() {
  return finalisedNote()
    .replace("## 下载\n\n", "## 下载\n\n> **待授权草稿**：候选安装包与 GitHub 附件尚未产生，下表哈希须在授权封板后只取 GitHub 资产 digest 回填（不抄本地构建值）。\n\n")
    .replace(/^\| Windows x64 \|.*$/m, "| Windows x64 | `ZiEdit_1.0.0_x64-setup.exe` | 待授权后按 GitHub 资产 digest 回填 |");
}
function runNotesGuard(text, ...flags) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ziedit-notes-"));
  const file = path.join(dir, "notes.md");
  fs.writeFileSync(file, text);
  try { return spawnSync(process.execPath, [notesGuard, file, ...flags], { encoding: "utf8" }); }
  finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

test("发布说明守卫：parseDownloadTable 正确解析全部下载行与 SHA-256", () => {
  const rows = parseDownloadTable(finalisedNote());
  assert.equal(rows.length, 7);
  assert.deepEqual(rows[0], {
    line: 7,
    platform: "Windows x64",
    name: "ZiEdit_1.0.0_x64-setup.exe",
    sha256: HASH_EXE,
    cells: ["Windows x64", "`ZiEdit_1.0.0_x64-setup.exe`", `\`${HASH_EXE}\``],
  });
  assert.equal(rows[1].name, "ZiEdit_1.0.0_aarch64.dmg");
  assert.equal(rows[1].sha256, HASH_DMG);
});

test("发布说明守卫：定稿说明默认严格模式通过（反引号/裸串哈希、清单行、表后说明行均不误判）", () => {
  const r = runNotesGuard(finalisedNote());
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /通过/);
  assert.equal(runNotesGuard(finalisedNote(), "--allow-draft").status, 0, "定稿说明在草稿预检模式下同样通过");
});

test("发布说明守卫：默认严格模式拦截草稿占位词并逐个点名（待授权/草稿/回填/尚未产生/TODO/TBD）", () => {
  for (const word of ["待授权", "草稿", "回填", "尚未产生", "TODO", "TBD"]) {
    const r = runNotesGuard(finalisedNote().replace("## 构建说明", `（${word}）\n\n## 构建说明`));
    assert.equal(r.status, 1, `「${word}」应被拦截`);
    assert.ok(r.stderr.includes(`「${word}」`), `应点名「${word}」：${r.stderr}`);
  }
  assert.equal(runNotesGuard(finalisedNote().replace("统一工作台", "todo / tbd 风格")).status, 0, "小写 todo/tbd 不是占位词");
});

test("发布说明守卫：「草稿」在本版亮点里是产品用语（草稿快照、未保存草稿）不误伤；作为状态标记的写法与其余各节照旧拦截", () => {
  const withHighlight = (line) => finalisedNote().replace("- **统一工作台**：", `${line}\n- **统一工作台**：`);
  const ok = runNotesGuard(withHighlight("- 修复：关闭未保存草稿时弹出确认；草稿快照恢复后即弃旧快照。"));
  assert.equal(ok.status, 0, `亮点里的产品用语不得误伤：${ok.stderr}`);
  for (const line of ["- （草稿）亮点待整理。", "> 草稿：亮点待整理。", "- **草稿** 亮点待整理。"]) {
    const r = runNotesGuard(withHighlight(line));
    assert.equal(r.status, 1, `${line} 应被拦截`);
    assert.ok(r.stderr.includes("「草稿」"), `应点名「草稿」：${r.stderr}`);
  }
  for (const [anchor, text] of [
    ["ZiEdit 1.0.0 是一款", "ZiEdit 1.0.0 草稿 是一款"],
    ["## 下载\n\n", "## 下载\n\n草稿说明：哈希以后再填。\n\n"],
    ["## 验证\n\n", "## 验证\n\n当前草稿。\n\n"],
  ]) {
    const r = runNotesGuard(finalisedNote().replace(anchor, text));
    assert.equal(r.status, 1, `${text.trim()} 应被拦截`);
    assert.ok(r.stderr.includes("「草稿」"), `应点名「草稿」：${r.stderr}`);
  }
});

test("发布说明守卫：默认严格模式拦截下载表每一行的非 64 位小写十六进制 SHA-256 并指出行号", () => {
  const row = hash => `| Windows x64 | \`ZiEdit_1.0.0_x64-setup.exe\` | ${hash} |`;
  for (const bad of ["待授权后按 GitHub 资产 digest 回填", "（同上）", HASH_A.slice(1), HASH_A + "0", HASH_A.toUpperCase(), HASH_A.slice(0, 63) + "g", "digest 见 GitHub", ""]) {
    const text = finalisedNote().replace(/^\| Windows x64 \|.*$/m, row(bad));
    const r = runNotesGuard(text);
    assert.equal(r.status, 1, JSON.stringify(bad));
    assert.match(r.stderr, /SHA-256/, JSON.stringify(bad));
    assert.match(r.stderr, /第 7 行/, `应指出第 7 行：${r.stderr}`);
  }
  const otherTable = finalisedNote().replace("## 验证\n", "## 验证\n\n| 项 | 值 |\n|---|---|\n| 范围 | Windows |\n");
  assert.equal(runNotesGuard(otherTable).status, 0, "非下载节的表格不受 SHA-256 规则约束");
});

test("发布说明守卫：--allow-draft 放行本地草稿的占位词与哈希占位；同一草稿无参数则拦截并点名", () => {
  const strict = runNotesGuard(draftNote());
  assert.equal(strict.status, 1, strict.stderr);
  for (const word of ["待授权", "草稿", "尚未产生", "回填"]) assert.ok(strict.stderr.includes(`「${word}」`), `应点名「${word}」：${strict.stderr}`);
  assert.match(strict.stderr, /SHA-256/);
  const allowed = runNotesGuard(draftNote(), "--allow-draft");
  assert.equal(allowed.status, 0, allowed.stderr);
  assert.match(allowed.stdout, /--allow-draft/, "通过信息须提醒当前为草稿预检模式");
});

test("发布说明守卫：--allow-draft 下结构规则照常生效（H1 / 非简介开头 / 缺章节 / 内部标记 / 缺 CHANGELOG 链接）", () => {
  const cases = [
    ["# v1.0.0\n\n" + draftNote(), /H1/],
    [draftNote().replace(/^ZiEdit 1\.0\.0.*$/m, "（内部备注）ZiEdit 1.0.0。"), /一句话简介/],
    [draftNote().replace("## 验证", "## 校验"), /## 验证/],
    [draftNote().replace("## 构建说明", "留档\n\n## 构建说明"), /留档/],
    [draftNote().replace("[CHANGELOG](https://github.com/sylx-c/ZiEdit/blob/main/docs/CHANGELOG.md)", "CHANGELOG"), /CHANGELOG/],
  ];
  for (const [text, expected] of cases) {
    const r = runNotesGuard(text, "--allow-draft");
    assert.equal(r.status, 1, `应拒绝：${expected}`);
    assert.match(r.stderr, expected);
  }
});

test("发布说明守卫：内部编号 / 内部路径 / 工具名与 pre-push 同口径拦截并逐项点名，--allow-draft 不跳过；普通英文与版本号不误伤", () => {
  const tokens = ["REQ-018", "AC-012", "T024", "US1", "FR-123", "SC-001", "F123-01", "批 3", "批3", "401 规则",
    "PIVOTAL", "归线", "polaris", "AGENTS.md", "docs/tmp/", "docs/pivotal", "docs/changes/", ".specify", "specs/", ".agents"];
  for (const token of tokens) {
    const strict = runNotesGuard(finalisedNote().replace("## 构建说明", () => `${token}\n\n## 构建说明`));
    assert.equal(strict.status, 1, `「${token}」应被拦截`);
    assert.ok(strict.stderr.includes(token), `应点名「${token}」：${strict.stderr}`);
    const draft = runNotesGuard(draftNote().replace("## 构建说明", () => `${token}\n\n## 构建说明`), "--allow-draft");
    assert.equal(draft.status, 1, `--allow-draft 下「${token}」仍应被拦截`);
    assert.ok(draft.stderr.includes(token), `--allow-draft 下也应点名「${token}」：${draft.stderr}`);
  }
  const many = runNotesGuard(finalisedNote().replace("## 构建说明", () => "REQ-018 与 AC-012\n\n## 构建说明"));
  assert.ok(many.stderr.includes("「REQ-018」") && many.stderr.includes("「AC-012」"), many.stderr);
  const plain = finalisedNote().replace("统一工作台", "Version 1.0.2 (build 2026-12-17): UTF-8 defaults, user-agent fixes and specs for plugins; 首批 1000 位用户已升级，分批 2 次推送");
  assert.equal(runNotesGuard(plain).status, 0, runNotesGuard(plain).stderr);
});

test("公开发布命令：--publish 缺 --notes 退出码 2 且不启动任何子进程；发布说明含内部编号时在许可门禁与 gh 之前拒绝", () => {
  const { root, manifest } = candidateFixture();
  try {
    const manifestFile = path.join(root, "manifest.json");
    writeJson(manifestFile, manifest);
    const calls = [];
    const node = path.basename(process.execPath);
    const licenseGateScript = fileURLToPath(new URL("./verify-license-compliance.mjs", import.meta.url));
    const spawn = (cmd, args, opts) => {
      calls.push([cmd, ...(args ?? [])]);
      if (cmd !== process.execPath || args?.[0] !== notesGuard) return { status: 0 };
      return spawnSync(cmd, args, { ...opts, stdio: "pipe", encoding: "utf8" });
    };
    const missing = publishCli(["v1.0.0", manifestFile, "--publish"], { root, spawnSync: spawn });
    assert.equal(missing, 2);
    assert.deepEqual(calls, [], "参数不全时不得启动任何子进程");
    const dangled = publishCli(["v1.0.0", manifestFile, "--publish", "--notes"], { root, spawnSync: spawn });
    assert.equal(dangled, 2);
    assert.deepEqual(calls, []);

    const notes = path.join(root, "notes.md");
    fs.writeFileSync(notes, finalisedNote().replace("## 构建说明", () => "REQ-018 已闭合\n\n## 构建说明"));
    assert.throws(() => publishCli(["v1.0.0", manifestFile, "--publish", "--notes", notes], { root, spawnSync: spawn }), /发布说明格式守卫未通过/);
    assert.deepEqual(calls.map(([cmd, ...args]) => `${path.basename(cmd)} ${args.join(" ")}`), [
      `${node} ${notesGuard} ${notes}`,
    ], "守卫不过：许可门禁与 gh 都不得被调用");

    calls.length = 0;
    fs.writeFileSync(notes, finalisedNote());
    assert.throws(() => publishCli(["v1.0.0", manifestFile, "--publish", "--notes", notes], { root, spawnSync: spawn }), /缺少本安装包的许可\/源码解包验收/);
    assert.deepEqual(calls.map(([cmd, ...args]) => `${path.basename(cmd)} ${args.join(" ")}`), [
      `${node} ${notesGuard} ${notes}`,
      `${node} ${licenseGateScript}`,
    ]);
    calls.length = 0;
    assert.equal(publishCli(["v1.0.0", manifestFile], { root, spawnSync: spawn }), 0);
    assert.deepEqual(calls, []);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

// ---- 远端五重强校验（T105 / T110）----
function remoteAssetsFixture() {
  return [
    { name: "ZiEdit_1.0.0_x64-setup.exe", size: 14_000_000, digest: `sha256:${HASH_EXE}` },
    { name: "ZiEdit_1.0.0_aarch64.dmg", size: 18_000_000, digest: `sha256:${HASH_DMG}` },
    { name: "ZiEdit_1.0.0_amd64.deb", size: 12_000_000, digest: `sha256:${HASH_DEB}` },
    { name: "ZiEdit-1.0.0-1.x86_64.rpm", size: 12_500_000, digest: `sha256:${HASH_RPM}` },
    { name: "build-manifest-windows.json", size: 2048, digest: `sha256:${HASH_M_WIN}` },
    { name: "build-manifest-macos.json", size: 2048, digest: `sha256:${HASH_M_MAC}` },
    { name: "build-manifest-linux.json", size: 2048, digest: `sha256:${HASH_M_LIN}` },
  ];
}

function makeRemoteSpawn(overrides = {}) {
  const calls = [];
  const state = {
    tagType: "tag",
    tagCommit: COMMIT_SHA,
    ciRun: { head_sha: COMMIT_SHA, status: "completed", conclusion: "success" },
    release: { isDraft: true, tagName: "v1.0.0", url: "https://github.com/test/repo/releases/tag/v1.0.0", assets: remoteAssetsFixture() },
    releaseViewStatus: 0,
    ...overrides,
  };
  const spawn = (cmd, args, opts) => {
    calls.push([cmd, ...(args ?? [])]);
    if (cmd === process.execPath && args?.[0] === notesGuard) {
      return spawnSync(cmd, args, { ...opts, stdio: "pipe", encoding: "utf8" });
    }
    if (cmd === process.execPath) return { status: 0, stdout: "", stderr: "" };
    if (cmd === "git" && args[0] === "cat-file") return { status: 0, stdout: `${state.tagType}\n`, stderr: "" };
    if (cmd === "git" && args[0] === "rev-list") return { status: 0, stdout: `${state.tagCommit}\n`, stderr: "" };
    if (cmd === "gh" && args[0] === "api" && args[1] === "repos/test/repo/actions/runs/123") {
      return { status: 0, stdout: JSON.stringify(state.ciRun), stderr: "" };
    }
    if (cmd === "gh" && args[0] === "release" && args[1] === "view") {
      return { status: state.releaseViewStatus, stdout: JSON.stringify(state.release), stderr: state.releaseViewStatus ? "release not found" : "" };
    }
    if (cmd === "gh" && args[0] === "release" && args[1] === "edit") {
      return { status: 0, stdout: "", stderr: "" };
    }
    throw new Error(`未预期的外部命令：${cmd} ${(args ?? []).join(" ")}`);
  };
  return { calls, spawn };
}

test("公开发布远端五重强校验：全部通过时显式传 --notes-file 放行，并返回完整核验摘要", () => {
  const { root, manifest } = candidateFixture({ withLicenseDelivery: true });
  try {
    const manifestFile = path.join(root, "manifest.json");
    writeJson(manifestFile, manifest);
    const notes = path.join(root, "notes.md");
    fs.writeFileSync(notes, finalisedNote());
    const { calls, spawn } = makeRemoteSpawn();

    const attestation = verifyRemoteRelease({ root, tag: "v1.0.0", manifest, notesPath: notes, spawn });
    assert.equal(attestation.tag, "v1.0.0");
    assert.equal(attestation.commitSha, COMMIT_SHA);
    assert.equal(attestation.ciRunId, 123);
    assert.equal(attestation.ciRunConclusion, "success");
    assert.deepEqual(attestation.platformManifests, [
      "build-manifest-windows.json",
      "build-manifest-macos.json",
      "build-manifest-linux.json",
    ]);
    assert.equal(attestation.assets["win-x64-exe"].sha256, HASH_EXE);

    calls.length = 0;
    const code = publishCli(["v1.0.0", manifestFile, "--publish", "--notes", notes], { root, spawnSync: spawn });
    assert.equal(code, 0);
    const editCall = calls.find(([cmd, a, b]) => cmd === "gh" && a === "release" && b === "edit");
    assert.ok(editCall, "放行通过后必须调用 gh release edit");
    assert.deepEqual(editCall, ["gh", "release", "edit", "v1.0.0", "--draft=false", "--notes-file", notes]);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("公开发布远端五重强校验：拦截轻量标签、提交不一致、CI 失败/异源、已公开不可变 Release、缺包/缺清单、SHA-256 不一致，且绝不调用 gh release edit", () => {
  const { root, manifest } = candidateFixture({ withLicenseDelivery: true });
  try {
    const manifestFile = path.join(root, "manifest.json");
    writeJson(manifestFile, manifest);
    const notes = path.join(root, "notes.md");
    fs.writeFileSync(notes, finalisedNote());

    const cases = [
      ["轻量未附注标签", { tagType: "commit" }, /不是附注标签/],
      ["标签提交与候选清单不一致", { tagCommit: OTHER_COMMIT_SHA }, /与候选清单提交.*不一致/],
      ["CI Run 的 head_sha 不一致", { ciRun: { head_sha: OTHER_COMMIT_SHA, status: "completed", conclusion: "success" } }, /head_sha.*不一致/],
      ["CI Run 结论为 failure", { ciRun: { head_sha: COMMIT_SHA, status: "completed", conclusion: "failure" } }, /未成功完成/],
      ["CI Run 尚未完成", { ciRun: { head_sha: COMMIT_SHA, status: "in_progress", conclusion: null } }, /未成功完成/],
      ["远端 Release 已非草稿（不可变红线）", { release: { isDraft: false, tagName: "v1.0.0", assets: remoteAssetsFixture() } }, /已非草稿.*不可变/],
      ["远端草稿 Release 不存在", { releaseViewStatus: 1 }, /查询远端 Release v1\.0\.0失败/],
      ["缺少 .rpm 安装包", { release: { isDraft: true, assets: remoteAssetsFixture().filter(a => !a.name.endsWith(".rpm")) } }, /缺少必备平台安装包.*\.rpm/],
      ["缺少 .dmg 安装包", { release: { isDraft: true, assets: remoteAssetsFixture().filter(a => !a.name.endsWith(".dmg")) } }, /缺少必备平台安装包.*\.dmg/],
      ["缺少 linux 平台清单", { release: { isDraft: true, assets: remoteAssetsFixture().filter(a => a.name !== "build-manifest-linux.json") } }, /缺少必备平台构建清单.*build-manifest-linux\.json/],
      ["远端资产 SHA-256 digest 与 notes.md 不一致", {
        release: {
          isDraft: true,
          assets: remoteAssetsFixture().map(a => a.name.endsWith(".exe") ? { ...a, digest: `sha256:${"9".repeat(64)}` } : a),
        },
      }, /SHA-256 与远端资产 digest 不一致/],
    ];

    for (const [label, overrides, pattern] of cases) {
      const { calls, spawn } = makeRemoteSpawn(overrides);
      assert.throws(
        () => publishCli(["v1.0.0", manifestFile, "--publish", "--notes", notes], { root, spawnSync: spawn }),
        pattern,
        label,
      );
      const editCalled = calls.some(([cmd, a, b]) => cmd === "gh" && a === "release" && b === "edit");
      assert.equal(editCalled, false, `${label}：被拦截时绝不得调用 gh release edit`);
    }

    // notes.md 漏写某个远端必备安装包时也必须拦截
    const partialNotes = path.join(root, "notes-partial.md");
    fs.writeFileSync(partialNotes, finalisedNote().replace(/^\| Linux \(\.rpm\) \|.*\n/m, ""));
    const { calls, spawn } = makeRemoteSpawn();
    assert.throws(
      () => publishCli(["v1.0.0", manifestFile, "--publish", "--notes", partialNotes], { root, spawnSync: spawn }),
      /未列出远端必备安装包.*rpm/,
    );
    assert.equal(calls.some(([cmd, a, b]) => cmd === "gh" && a === "release" && b === "edit"), false);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("发布说明守卫：缺少文件参数或未知参数退出码 2（用法提示）", () => {
  const missing = spawnSync(process.execPath, [notesGuard], { encoding: "utf8" });
  assert.equal(missing.status, 2);
  assert.match(missing.stderr, /--allow-draft/);
  const unknown = spawnSync(process.execPath, [notesGuard, "x.md", "--allow-dratf"], { encoding: "utf8" });
  assert.equal(unknown.status, 2);
});

// ---- 发布收口辅助（scripts/cleanup-ci-failures.mjs）：永久保留公开 CI 历史，仅只读汇总与清理个人通知箱 ----
const ciRun = (number, branch, conclusion, extra = {}) => ({
  id: 1000 + number, run_number: number, run_attempt: 1, name: "ci", head_branch: branch, event: "push",
  status: "completed", conclusion, html_url: `https://github.com/demo/app/actions/runs/${1000 + number}`, ...extra,
});
const ciNote = (id, title, repo = "demo/app", reason = "ci_activity") => ({ id: String(id), reason, subject: { title }, repository: { full_name: repo } });

test("收口辅助：失败通知标题解析出工作流与分支，取消等其它标题不算失败通知", () => {
  assert.deepEqual(failedNotification("ci workflow run failed for main branch"), { workflow: "ci", branch: "main" });
  assert.deepEqual(failedNotification("website deploy workflow run, Attempt #3 failed for release-9 branch"), { workflow: "website deploy", branch: "release-9" });
  assert.equal(failedNotification("ci workflow run was canceled for main branch"), null);
  assert.equal(failedNotification(undefined), null);
});

test("收口辅助：只读汇总已被取代的历史失败并标记对应通知完成，绝不删除公开 CI Run；仍红 / 未结束 / PR 整组保留", () => {
  const runs = [
    ciRun(13, "main", "success", { run_attempt: 3 }), ciRun(30, "main", "failure"), ciRun(32, "main", "failure"),
    ciRun(35, "main", "success", { run_attempt: 4 }), ciRun(36, "main", "success"),
    ciRun(37, "release-9", "failure"), ciRun(38, "release-9", "success", { run_attempt: 2 }),
    ciRun(39, "feat-red", "failure"), ciRun(40, "feat-red", "failure"),
    ciRun(41, "release-gone", "failure"),
    ciRun(42, "feat-running", "failure"), ciRun(43, "feat-running", null, { status: "in_progress" }),
    ciRun(44, "pr-fork", "failure", { event: "pull_request" }),
    ciRun(45, "feat-cancelled", "failure"), ciRun(46, "feat-cancelled", "cancelled", { run_attempt: 2 }),
  ];
  const notes = [
    ciNote(1, "ci workflow run, Attempt #2 failed for main branch"),
    ciNote(2, "ci workflow run failed for release-9 branch"),
    ciNote(3, "ci workflow run failed for feat-red branch"),
    ciNote(4, "ci workflow run failed for release-gone branch"),
    ciNote(5, "ci workflow run failed for pr-fork branch"),
    ciNote(6, "ci workflow run failed for no-such-branch branch"),
    ciNote(7, "ci workflow run failed for main branch", "someone/else"),
    ciNote(8, "ci workflow run failed for main branch", "demo/app", "subscribed"),
    ciNote(9, "ci workflow run was canceled for main branch"),
  ];
  const asked = [];
  const plan = cleanupPlan(runs, notes, "demo/app", branch => { asked.push(branch); return branch !== "release-gone"; });
  assert.equal(plan.historyPreserved, true);
  assert.deepEqual(plan.supersededRuns.map(run => [run.number, run.branch]), [[30, "main"], [32, "main"], [37, "release-9"], [41, "release-gone"], [45, "feat-cancelled"]]);
  assert.deepEqual(plan.dismiss.map(note => note.id), ["1", "2", "4", "6"]);
  assert.deepEqual(plan.kept.map(({ workflow, branch, reason, latest, runs, notifications }) => [workflow, branch, reason, latest.number, runs.map(run => run.number), notifications.map(note => note.id)]), [
    ["ci", "feat-red", "最新一次运行仍失败", 40, [39, 40], ["3"]],
    ["ci", "feat-running", "最新一次运行尚未结束", 43, [42], []],
    ["ci", "pr-fork", "最新一次运行仍失败", 44, [44], ["5"]],
  ]);
  assert.deepEqual(asked, ["feat-red", "release-gone", "feat-running"]);
});

function fakeGh(runs, notes, refExists = () => true) {
  const calls = [];
  const gh = (...args) => {
    calls.push(args);
    if (args[0] === "repo") return "demo/app\n";
    const endpoint = args.at(-1), ref = /git\/matching-refs\/(heads|tags)\/(.+)$/.exec(endpoint);
    if (ref) return JSON.stringify([refExists(ref[2]) ? [{ ref: `refs/${ref[1]}/${ref[2]}` }] : []]);
    return JSON.stringify([endpoint.startsWith("notifications") ? notes : { workflow_runs: runs }]);
  };
  return { calls, gh };
}
const mutations = calls => calls.filter(args => args.includes("-X"));

test("收口辅助命令：默认只列计划；--apply 仅清个人通知箱，绝不发出 DELETE .../actions/runs/...；未知参数退出码 2", () => {
  const runs = [ciRun(1, "main", "failure"), ciRun(2, "main", "success", { run_attempt: 2 })], notes = [ciNote(11, "ci workflow run failed for main branch")];
  const preview = fakeGh(runs, notes);
  const listed = cleanupCiFailures([], { gh: preview.gh });
  assert.equal(listed.code, 0);
  assert.equal(listed.plan.mode, "dry-run");
  assert.equal(listed.plan.historyPreserved, true);
  assert.deepEqual(listed.plan.supersededRuns.map(run => run.id), [1001]);
  assert.deepEqual(listed.plan.dismiss, [{ id: "11", title: "ci workflow run failed for main branch" }]);
  assert.deepEqual(mutations(preview.calls), []);

  const live = fakeGh(runs, notes);
  const applied = cleanupCiFailures(["--apply"], { gh: live.gh });
  assert.equal(applied.code, 0);
  assert.equal(applied.plan.mode, "apply");
  assert.deepEqual(mutations(live.calls), [
    ["api", "-X", "DELETE", "notifications/threads/11"],
  ]);
  assert.equal(live.calls.some(args => args.includes("DELETE") && String(args.at(-1)).includes("/actions/runs/")), false);

  const wrong = fakeGh([], []);
  assert.equal(cleanupCiFailures(["--force"], { gh: wrong.gh }).code, 2);
  assert.deepEqual(wrong.calls, []);
});

test("收口辅助命令：分支最新一次运行仍失败时不处理通知、退出码 1；分支已删除时也仅标记通知完成不删 CI Run", () => {
  const runs = [ciRun(1, "main", "failure")], notes = [ciNote(11, "ci workflow run failed for main branch")];
  const red = fakeGh(runs, notes);
  const blocked = cleanupCiFailures(["--apply"], { gh: red.gh });
  assert.equal(blocked.code, 1);
  assert.deepEqual(blocked.plan.kept.map(item => [item.branch, item.reason, item.notifications.map(note => note.id)]), [["main", "最新一次运行仍失败", ["11"]]]);
  assert.deepEqual(mutations(red.calls), []);

  const gone = fakeGh(runs, notes, branch => branch === "main2");
  const cleared = cleanupCiFailures(["--apply"], { gh: gone.gh });
  assert.equal(cleared.code, 0);
  assert.deepEqual(mutations(gone.calls).map(args => args.at(-1)), ["notifications/threads/11"]);
  assert.equal(gone.calls.some(args => args.includes("DELETE") && String(args.at(-1)).includes("/actions/runs/")), false);
});
