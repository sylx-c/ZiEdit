# 贡献指南

感谢关注 ZiEdit。本文说明如何在本地跑起来、提交前需要过哪些检查，以及提交与分支的约定。

## 环境要求

- Node.js 24 + npm
- Rust stable（rustup）
- Linux：`sudo apt-get install -y libwebkit2gtk-4.1-dev libappindicator3-dev librsvg2-dev patchelf`
- macOS：Xcode Command Line Tools
- Windows：WebView2 运行时（一般系统自带）

## 本地运行

```bash
npm ci
npm run tauri dev
```

仅调试前端（不启动桌面外壳）：`npm run dev`。

## 常用命令

| 场景 | 命令 |
|---|---|
| 安装依赖 | `npm ci` |
| 前端开发（仅 WebView） | `npm run dev` |
| 桌面应用开发 | `npm run tauri dev` |
| 前端构建 | `npm run build`（tsc + vite build） |
| 打安装包 | `npm run tauri build`（正式渠道需环境变量 `ZIEDIT_CHANNEL=release`） |
| 前端测试（全量） | `npm test`（vitest run） |
| 前端测试（仅改动关联） | `npm run test:changed`（vitest run --changed）或 `npx vitest related <文件> --run` |
| 类型检查 | `npm run typecheck`（`tsc --noEmit` + `tsconfig.node.json`）与 `npm run typecheck:test` |
| Lint 与基线检查 | `npm run lint:gate`（`biome lint` + `scripts/check-lint-baseline.mjs`） |
| 首屏体积预算 | `npm run build && node scripts/bundle-budget.mjs` |
| 脚本契约单测 | `node --test scripts/*.test.mjs` |
| Rust 测试 | `cargo test --manifest-path src-tauri/Cargo.toml` |
| Rust lint | `cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings` |
| Rust 格式 | `cargo fmt --manifest-path src-tauri/Cargo.toml --check` |
| 查看受影响门禁计划 | `npm run gate:plan`（按当前改动列出最小必测项，不执行） |
| 跑增量原生门禁 | `npm run gate:changed`（关联单测 + 只跑受本次改动影响的轻量门禁；全量单测加 `--full-unit`） |
| 许可来源与逐包检查 | `npm run license:check` |
| 前端分发材料许可核对 | `npm run license:dist`（构建后执行） |
| 公开卫生体检 | `node scripts/verify-public-hygiene.mjs`（受追踪文件中的私密路径、本机路径与内部编号残留；提交前必过） |

请勿直接用 `cargo build --release` 构建桌面可执行文件——它缺少 `custom-asset` 特性，启动会白屏；桌面构建统一走 `npm run tauri build` 或 `npm run tauri dev`。

### 四级验证入口

- 本地提交默认运行 `npm run gate:changed`。它根据已修改、未跟踪、删除和重命名文件选择最小检查范围，干净工作区是成功的空计划。
- 需要复核上一次提交时运行 `npm run gate:changed:last-commit`，需要比较指定基准时运行 `npm run gate:changed -- --base <ref>`。
- PR 使用一套完整前端测试，并保留其他平台的类型、构建、关键冒烟和三平台 Rust 检查。
- `main` 推送、手动触发与发版标签使用完整三平台前端与 Rust 矩阵。完整本地验证仍可显式运行 `npm test`、`npm run typecheck`、`npm run typecheck:test`、`npm run lint:gate`、`node --test scripts/*.test.mjs` 及 Rust 检查。

计划输出会显示来源、风险层级、执行检查、跳过检查和升级原因。任何分类失败都按更宽的安全范围处理，不得把失败伪装成通过。

## 提交前自查（与 CI 门禁一致）

CI（`.github/workflows/ci.yml`）在每次 PR 与 `main` push 上运行前端、Rust、许可与安全审计检查；三平台安装包构建在 `v*` 标签或手动触发时执行。日常开发迭代可先跑 `npm run test:changed` 与目标模块测试；准备提交前请在本地跑齐快速全量检查：

```bash
npm run typecheck                                                       # 应用与 Node/门禁脚本类型检查
npm run typecheck:test                                                  # 测试套件类型检查
npm run lint:gate                                                       # 前端 Biome lint + 告警基线（只降不升）
npm test                                                                # 前端测试（vitest）
npm run build && node scripts/bundle-budget.mjs                         # 前端构建 + 首屏产物体积预算
node --test scripts/*.test.mjs                                          # 全量工程与发版脚本单测
cargo test --manifest-path src-tauri/Cargo.toml                         # Rust 测试
cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings
cargo fmt --manifest-path src-tauri/Cargo.toml --check
npm run license:check                                                   # 许可与来源门禁（依赖或素材变动时必跑）
node scripts/verify-public-hygiene.mjs                                   # 公开卫生体检
```

任一项未过，CI 会拒绝；请修到全绿再提交。

涉及渲染、滚动、大小或性能的改动，先用 `npm run gate:plan` 看受影响范围，再用 `npm run gate:changed` 跑最小原生门禁集；日常功能开发与缺陷修复不需要跑长稳压测或完整发布矩阵，完整发布验收仅在发版封板阶段按补丁/大版本档位执行。

## 测试组织

- `tests/`：vitest 用例（按功能组编号组织）；共享 harness 见 `tests/shell-behavior-harness.ts`
- `src/**/*.test.ts`：模块内单测
- `tests/gates/`：原生性能与交互门禁（Windows）——先 `node tests/gates/prepare-gate-build.mjs --build --fast-dev` 生成快检壳，再按 `npm run gate:changed` 跑受影响的门禁；专项全量审计脚本归于 `tests/gates/audit/`，长稳与容量压测归于 `tests/gates/stress/`

### Markdown 渲染/解析改动的固定检查

输出正确性与性能是两条门禁，改渲染相关代码时都要过：

- **输入契约**：外部文本（磁盘读取、剪贴板、恢复快照、剪贴板粘贴）进入渲染前必须归一为 LF（`src/common/text.ts` 的 `toLf`）；不要在单个解析器里补 CRLF 兼容（`\r` 会进入单元格文本与行内解析）。
- `src/markdown-view/pm/round-trip.test.ts`：LF / CRLF / CR / 混合行尾必须产出同一文档树与同构结构。
- 原生侧：`node tests/gates/gate-md-structure.mjs` 用同一份样例的 LF/CRLF/CR/混合行尾四副本逐元素断言展示结构；`gate-md-consistency` 另比样式与几何（亮暗 × LF/CRLF）。涉及渲染、滚动或图片的改动，再跑对应门禁。

`scripts/codemirror-parser-budget.mjs` 为锁定的 CodeMirror 后台解析设置 8ms 单片上限，开发与构建共用；源码特征变化会拒绝构建。升级 `@codemirror/language` 时需核对其调度实现，并执行预算回归及 Markdown 原生矩阵。

## 约定

- 行为变化请同步更新 `docs/CHANGELOG.md` 的「未发布」节
- `public/renderers/` 是本地 vendored 第三方资产，不要手改其中文件；升级流程保持 `public/renderers/manifest.json` 与 [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md) 同步
- 换行符统一 LF（`.gitattributes` 已固定）
- 提交信息用简体中文或英文均可，一行说清「改了什么、为什么」；不要写入内部工作目录、规格或编排工具的路径与术语
- 新增字体、图标、图片、示例文稿或第三方代码前，先按 [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md) 的口径核实来源与许可，并同步许可声明；来源无法证明时不要引入

## 分支与提交纪律

- 远端仓库只推 `main`；工作分支（feat/fix 等）只保留在本地，合入后删除，不得推送到任何远端（包括临时推送、备份推送）。
- `gh-pages` 由官网部署工作流维护，人工与代理都不要推送或改写。
- **提交与推送都需要维护者明确授权后才执行**；未经授权不要 `git push`、不要创建标签或发布 Release。
- 一个提交只做一件事；不要提交构建产物、依赖目录、抓包转储或带本机绝对路径的日志。

## 报告问题

- 缺陷请用缺陷模板（含系统、版本、复现步骤）
- 功能建议请先在需求模板中描述场景，再谈方案
- 安全漏洞请勿公开讨论，见 [SECURITY.md](SECURITY.md)

## 本地验证与安装包冒烟

使用 Node 24，先执行 `node scripts/verify-project.mjs`，通过后执行 `node scripts/build-verified.mjs`。默认开发渠道；正式渠道显式设置 `ZIEDIT_CHANNEL=release`。验证日志、源码摘要与安装包 SHA-256 只在本地留存，不提交仓库；源码变化后旧验证结果失效，须重新验证。这两条命令不会提交或发布任何内容。

装包冒烟（源码修复 ≠ 装机生效）：安装 setup 后启动**已安装的** ZiEdit，打开一份自备的 CRLF 行尾且含表格的 `.md` 文件，确认首次打开渲染预览时表格正常渲染而不是一行竖线文本，再对比「关于」对话框里的构建提交号与本次源码一致。只验证仓库内构建、不做装包冒烟，容易把未真正生效的修复误报为已修好。
