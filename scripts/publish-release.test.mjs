import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { fileEvidence, MARKDOWN_PERF_FULL_COUNT, MARKDOWN_FUNCTIONAL_COUNT, RELEASE_CHECKS_MAJOR } from "./release-acceptance.mjs";
import { writeJson } from "./build-provenance.mjs";
import { publishCli, publishDecision } from "./publish-release.mjs";
import { cleanupPlan, failedNotification, main as cleanupCiFailures } from "./cleanup-ci-failures.mjs";

function candidateFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ziedit-publish-"));
  fs.writeFileSync(path.join(root, "setup.exe"), "installer");
  fs.writeFileSync(path.join(root, "native.json"), "actual observations");
  const source = { sha256: "source", dirty: false };
  const manifest = { version: "1.0.0", status: "candidate", channel: "release", platform: "win32",
    sourceBefore: source, sourceAfter: source, artifacts: [fileEvidence(root, path.join(root, "setup.exe"))], evidence: {} };
  for (const kind of RELEASE_CHECKS_MAJOR) {
    const isFunc = kind === "markdown-functional";
    const report = { kind, verdict: true, platform: "win32", sourceBefore: source, sourceAfter: source, exeSha256: "gate-exe",
      installerSha256: manifest.artifacts[0].sha256, independentEnvironment: true,
      runUrl: "https://github.com/test/repo/actions/runs/123", durationMs: 1200000,
      files: [fileEvidence(root, path.join(root, "native.json"))],
      // 矩阵子项数与验收共用同一来源（写死的旧计数会让合法候选被误拒）
      matrix: {
        mode: isFunc ? "functional" : "perf", corpusSet: isFunc ? undefined : "full",
        verdict: true, displayChanged: false, webviewEnvironment: { scale: 1, gpu: "GPU" },
        results: Array.from({ length: isFunc ? MARKDOWN_FUNCTIONAL_COUNT : MARKDOWN_PERF_FULL_COUNT }, () => ({ verdict: true })),
      },
      // 远程图片门禁的信封必须恰好是这一道门禁且 PASS（验收另有一条 detail 规则）
      ...(kind === "remote-images" ? { summary: { verdict: true, gates: [{ id: "remote-images", verdict: true, exitCode: 0 }] } } : {}),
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
  // 多个命中逐项点名
  const many = runNotesGuard(finalisedNote().replace("## 构建说明", () => "REQ-018 与 AC-012\n\n## 构建说明"));
  assert.ok(many.stderr.includes("「REQ-018」") && many.stderr.includes("「AC-012」"), many.stderr);
  // 普通英文与版本号不误伤（小写 hex 哈希、日期、UTF-8、user agent 这类正常表述）；
  // 「首批 1,000 位用户」「分批 2 次」这类正常中文里的「批 + 数字」不算内部批次号
  const plain = finalisedNote().replace("统一工作台", "Version 1.0.2 (build 2026-12-17): UTF-8 defaults, user-agent fixes and specs for plugins; 首批 1000 位用户已升级，分批 2 次推送");
  assert.equal(runNotesGuard(plain).status, 0, runNotesGuard(plain).stderr);
});

test("公开发布命令：--publish 缺 --notes 退出码 2 且不启动任何子进程；发布说明含内部编号时在许可门禁与 gh 之前拒绝", () => {
  const { root, manifest } = candidateFixture();
  try {
    const manifestFile = path.join(root, "manifest.json");
    writeJson(manifestFile, manifest);
    const calls = [];
    // 真实运行发布说明守卫（只看退出码，输出收进管道）；许可门禁与 gh 用替身记录调用
    const node = path.basename(process.execPath);
    const licenseGateScript = fileURLToPath(new URL("./verify-license-compliance.mjs", import.meta.url));
    // 只真实运行发布说明守卫（它自包含）；许可门禁要用到 cargo fetch / node_modules 等仓库级前置条件，
    // 在前端作业的环境里跑不起来，也不是这里要验证的对象——用替身记录调用并放行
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

    // 守卫通过才进入许可门禁；夹具没有安装包解包验收报告，在 gh 之前被拒——顺序：守卫 → 许可门禁 → 解包验收 → gh
    calls.length = 0;
    fs.writeFileSync(notes, finalisedNote());
    assert.throws(() => publishCli(["v1.0.0", manifestFile, "--publish", "--notes", notes], { root, spawnSync: spawn }), /缺少本安装包的许可\/源码解包验收/);
    assert.deepEqual(calls.map(([cmd, ...args]) => `${path.basename(cmd)} ${args.join(" ")}`), [
      `${node} ${notesGuard} ${notes}`,
      `${node} ${licenseGateScript}`,
    ]);
    // dry-run 仍只需 tag + manifest，不启动子进程
    calls.length = 0;
    assert.equal(publishCli(["v1.0.0", manifestFile], { root, spawnSync: spawn }), 0);
    assert.deepEqual(calls, []);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("发布说明守卫：缺少文件参数或未知参数退出码 2（用法提示）", () => {
  const missing = spawnSync(process.execPath, [notesGuard], { encoding: "utf8" });
  assert.equal(missing.status, 2);
  assert.match(missing.stderr, /--allow-draft/);
  const unknown = spawnSync(process.execPath, [notesGuard, "x.md", "--allow-dratf"], { encoding: "utf8" });
  assert.equal(unknown.status, 2);
});

// ---- 发布收口清理（scripts/cleanup-ci-failures.mjs）：只删失败收场的旧运行、只清失败通知，成功运行一律不动 ----
const ciRun = (number, branch, conclusion, extra = {}) => ({
  id: 1000 + number, run_number: number, run_attempt: 1, name: "ci", head_branch: branch, event: "push",
  status: "completed", conclusion, html_url: `https://github.com/demo/app/actions/runs/${1000 + number}`, ...extra,
});
const ciNote = (id, title, repo = "demo/app", reason = "ci_activity") => ({ id: String(id), reason, subject: { title }, repository: { full_name: repo } });

test("收口清理：失败通知标题解析出工作流与分支，取消等其它标题不算失败通知", () => {
  assert.deepEqual(failedNotification("ci workflow run failed for main branch"), { workflow: "ci", branch: "main" });
  assert.deepEqual(failedNotification("website deploy workflow run, Attempt #3 failed for release-9 branch"), { workflow: "website deploy", branch: "release-9" });
  assert.equal(failedNotification("ci workflow run was canceled for main branch"), null);
  assert.equal(failedNotification(undefined), null);
});

test("收口清理：只删已被取代的失败运行，成功运行（含重跑才过的）不删；失败通知跟着清，仍红 / 未结束 / PR 运行的整组保留", () => {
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
  assert.deepEqual(plan.deleteRuns.map(run => [run.number, run.branch]), [[30, "main"], [32, "main"], [37, "release-9"], [41, "release-gone"], [45, "feat-cancelled"]]);
  // 重跑才过的成功运行不在删除名单里，它们的失败通知照样标记完成
  assert.deepEqual(plan.dismiss.map(note => note.id), ["1", "2", "4", "6"]);
  assert.deepEqual(plan.kept.map(({ workflow, branch, reason, latest, runs, notifications }) => [workflow, branch, reason, latest.number, runs.map(run => run.number), notifications.map(note => note.id)]), [
    ["ci", "feat-red", "最新一次运行仍失败", 40, [39, 40], ["3"]],
    ["ci", "feat-running", "最新一次运行尚未结束", 43, [42], []],
    ["ci", "pr-fork", "最新一次运行仍失败", 44, [44], ["5"]],
  ]);
  // 远端分支是否还在，只对「最新一次未了结」的推送分支问；PR 运行与已了结的组不问
  assert.deepEqual(asked, ["feat-red", "release-gone", "feat-running"]);
});

// 假 gh：按真实 --paginate --slurp 的回包形状造数——运行列表每页是对象，通知与引用列表每页是数组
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

test("收口清理命令：默认只列计划；--apply 才先清通知后删运行；未知参数退出码 2 且不碰 GitHub", () => {
  const runs = [ciRun(1, "main", "failure"), ciRun(2, "main", "success", { run_attempt: 2 })], notes = [ciNote(11, "ci workflow run failed for main branch")];
  const preview = fakeGh(runs, notes);
  const listed = cleanupCiFailures([], { gh: preview.gh });
  assert.equal(listed.code, 0);
  assert.equal(listed.plan.mode, "dry-run");
  assert.deepEqual(listed.plan.deleteRuns.map(run => run.id), [1001]);
  assert.deepEqual(listed.plan.dismiss, [{ id: "11", title: "ci workflow run failed for main branch" }]);
  assert.deepEqual(mutations(preview.calls), []);

  const live = fakeGh(runs, notes);
  const applied = cleanupCiFailures(["--apply"], { gh: live.gh });
  assert.equal(applied.code, 0);
  assert.equal(applied.plan.mode, "apply");
  assert.deepEqual(mutations(live.calls), [
    ["api", "-X", "DELETE", "notifications/threads/11"],
    ["api", "-X", "DELETE", "repos/demo/app/actions/runs/1001"],
  ]);

  const wrong = fakeGh([], []);
  assert.equal(cleanupCiFailures(["--force"], { gh: wrong.gh }).code, 2);
  assert.deepEqual(wrong.calls, []);
});

test("收口清理命令：分支最新一次运行仍失败时不删不清、退出码 1；该分支已从远端删除才算被取代", () => {
  const runs = [ciRun(1, "main", "failure")], notes = [ciNote(11, "ci workflow run failed for main branch")];
  const red = fakeGh(runs, notes);
  const blocked = cleanupCiFailures(["--apply"], { gh: red.gh });
  assert.equal(blocked.code, 1);
  assert.deepEqual(blocked.plan.kept.map(item => [item.branch, item.reason, item.notifications.map(note => note.id)]), [["main", "最新一次运行仍失败", ["11"]]]);
  assert.deepEqual(mutations(red.calls), []);

  // 名字前缀相同不算存在：main2 的引用不能替 main 作证
  const gone = fakeGh(runs, notes, branch => branch === "main2");
  const cleared = cleanupCiFailures(["--apply"], { gh: gone.gh });
  assert.equal(cleared.code, 0);
  assert.deepEqual(mutations(gone.calls).map(args => args.at(-1)), ["notifications/threads/11", "repos/demo/app/actions/runs/1001"]);
});
