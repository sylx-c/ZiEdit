import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { fileEvidence, MARKDOWN_MATRIX_RESULT_COUNT, RELEASE_CHECKS } from "./release-acceptance.mjs";
import { writeJson } from "./build-provenance.mjs";
import { publishDecision } from "./publish-release.mjs";

function candidateFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ziedit-publish-"));
  fs.writeFileSync(path.join(root, "setup.exe"), "installer");
  fs.writeFileSync(path.join(root, "native.json"), "actual observations");
  const source = { sha256: "source", dirty: false };
  const manifest = { version: "1.0.0", status: "candidate", channel: "release", platform: "win32",
    sourceBefore: source, sourceAfter: source, artifacts: [fileEvidence(root, path.join(root, "setup.exe"))], evidence: {} };
  for (const kind of RELEASE_CHECKS) {
    const report = { kind, verdict: true, platform: "win32", sourceBefore: source, sourceAfter: source, exeSha256: "gate-exe",
      installerSha256: manifest.artifacts[0].sha256, independentEnvironment: true,
      runUrl: "https://github.com/test/repo/actions/runs/123", durationMs: 1200000,
      files: [fileEvidence(root, path.join(root, "native.json"))],
      // 矩阵子项数与验收共用同一来源（写死的旧计数会让合法候选被误拒）
      matrix: { verdict: true, displayChanged: false, webviewEnvironment: { scale: 1, gpu: "GPU" },
        results: Array.from({ length: MARKDOWN_MATRIX_RESULT_COUNT }, () => ({ verdict: true })) },
      days: ["2026-01-01", "2026-01-02"].map(date => ({ date, minutes: 60, tester: "Tester", notes: "editing", blockers: 0 })) };
    const file = path.join(root, kind + ".json");
    writeJson(file, report);
    manifest.evidence[kind] = fileEvidence(root, file);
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
const HASH_A = "a".repeat(64), HASH_B = "0123456789abcdef".repeat(4);
// 定稿说明：按固定版式（简介 → 下载 → 测试状态 → 构建说明 → 本版亮点 → 验证），哈希取反引号与裸串两种写法，含清单文件行与表后说明行。
function finalisedNote() {
  return [
    "ZiEdit 1.0.0 是一款离线优先的桌面文件查看与编辑工具：大文本与代码、Markdown 写作、表格 / 图片 / Office 查看、双文件对比，全部在本地完成，不需要账号。",
    "",
    "## 下载",
    "",
    "| 平台 | 文件名 | SHA-256 |",
    "|---|---|---|",
    `| Windows x64 | \`ZiEdit_1.0.0_x64-setup.exe\` | \`${HASH_A}\` |`,
    `| macOS (Apple Silicon) | \`ZiEdit_1.0.0_aarch64.dmg\` | ${HASH_B} |`,
    `| 逐平台清单 | build-manifest.json | \`${HASH_B}\` |`,
    "",
    "（哈希取自 GitHub 附件 digest，不抄本地构建值。）",
    "",
    "## 测试状态",
    "",
    "仅 Windows 经实机测试；macOS/Linux CI 构建、未经实机验证。",
    "",
    "## 构建说明",
    "",
    "- 同源提交/标签：[v1.0.0](https://github.com/sylx-c/ZiEdit/tree/v1.0.0)；逐平台清单文件 `build-manifest.json` 随附件提供。",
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
  // 全大写英文占位词按整词匹配：小写 ordinary 单词不得误伤
  assert.equal(runNotesGuard(finalisedNote().replace("统一工作台", "todo / tbd 风格")).status, 0, "小写 todo/tbd 不是占位词");
});

test("发布说明守卫：「草稿」在本版亮点里是产品用语（草稿快照、未保存草稿）不误伤；作为状态标记的写法与其余各节照旧拦截", () => {
  const withHighlight = (line) => finalisedNote().replace("- **统一工作台**：", `${line}\n- **统一工作台**：`);
  // 亮点正文里的产品用语：放行
  const ok = runNotesGuard(withHighlight("- 修复：关闭未保存草稿时弹出确认；草稿快照恢复后即弃旧快照。"));
  assert.equal(ok.status, 0, `亮点里的产品用语不得误伤：${ok.stderr}`);
  // 亮点里作为状态标记（括注、引用块、行首加粗）：拦截并点名
  for (const line of ["- （草稿）亮点待整理。", "> 草稿：亮点待整理。", "- **草稿** 亮点待整理。"]) {
    const r = runNotesGuard(withHighlight(line));
    assert.equal(r.status, 1, `${line} 应被拦截`);
    assert.ok(r.stderr.includes("「草稿」"), `应点名「草稿」：${r.stderr}`);
  }
  // 其余各处（简介、下载、验证）：字面拦截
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
  // 只动下载表之外的「|」行不算下载表行（验证节下的表不受哈希规则约束）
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

test("发布说明守卫：缺少文件参数或未知参数退出码 2（用法提示）", () => {
  const missing = spawnSync(process.execPath, [notesGuard], { encoding: "utf8" });
  assert.equal(missing.status, 2);
  assert.match(missing.stderr, /--allow-draft/);
  const unknown = spawnSync(process.execPath, [notesGuard, "x.md", "--allow-dratf"], { encoding: "utf8" });
  assert.equal(unknown.status, 2);
});
