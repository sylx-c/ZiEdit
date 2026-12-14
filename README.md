<div align="center">

<img src="website/favicon.svg" width="72" alt="ZiEdit 图标">

# ZiEdit

**跨平台 · 离线优先的桌面文件查看与编辑工具**

一个窗口覆盖大文本、源代码、Markdown、CSV/TSV、图片、PDF 与 Office 文档阅读，并内置双文件深度对比。全程本地运行，无需账号，不上传用户数据。

[![最新版本](https://img.shields.io/github/v/release/sylx-c/ZiEdit)](https://github.com/sylx-c/ZiEdit/releases/latest)
[![CI](https://img.shields.io/github/actions/workflow/status/sylx-c/ZiEdit/ci.yml?label=CI)](https://github.com/sylx-c/ZiEdit/actions/workflows/ci.yml)
[![许可证](https://img.shields.io/badge/license-MIT-blue)](LICENSE)
[![平台](https://img.shields.io/badge/platform-Windows%20%7C%20macOS%20%7C%20Linux-lightgrey)](https://github.com/sylx-c/ZiEdit/releases/latest)

**[中文](README.md)** | [English](README.en.md)

[核心能力](#核心能力) · [架构与安全](#架构与安全纵深) · [支持格式](#支持格式) · [下载](#下载) · [从源码构建](#从源码构建) · [许可证](#许可证)

应用仅在两处提供可选联网能力：用户自行配置的 S3 兼容图床，以及可在设置中关闭的 Markdown 远程图片加载；此外没有任何出网通道，也不含遥测。

</div>

<div align="center">
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="website/shots/zh/markdown-dark.png">
  <source media="(prefers-color-scheme: light)" srcset="website/shots/zh/markdown.png">
  <img src="website/shots/zh/markdown.png" width="832" alt="ZiEdit 主界面：Markdown 渲染预览（实际界面截图）">
</picture>
</div>

| 纯文本 · 编码自动识别 | 源码 · 语法高亮 |
|:---:|:---:|
| <picture><source media="(prefers-color-scheme: dark)" srcset="website/shots/zh/text-dark.png"><source media="(prefers-color-scheme: light)" srcset="website/shots/zh/text.png"><img src="website/shots/zh/text.png" width="384" alt="ZiEdit 纯文本查看（实际界面截图）"></picture> | <picture><source media="(prefers-color-scheme: dark)" srcset="website/shots/zh/code-dark.png"><source media="(prefers-color-scheme: light)" srcset="website/shots/zh/code.png"><img src="website/shots/zh/code.png" width="384" alt="ZiEdit 源码查看（实际界面截图）"></picture> |

## 核心能力

### 1 · 三态无损 Markdown 与生态互通

- **「源码 | 预览 | 即时」三种形态**一键切换：预览与即时渲染共用同一渲染内核，切换不重新解析、不闪白、阅读位置与大纲高亮延续；新建文档直接进入即时渲染。
- 离线内置 MathJax 公式、Mermaid 图表、代码块语法高亮（预览与点入编辑同一套配色）、可编辑表格、`[TOC]` 目录、Front Matter 与脚注；离线导出为 Word（`.docx`）和 PDF，全程不产生网络请求。
- **与主流 Markdown 笔记、编辑器纯文本互通**：无歧义时保留 `==高亮==` 写回，分隔线默认写回 `---`，表格单元格内换行写回 `<br>`；提示块兼容更多常见类型，支持自定义标题与 `+` / `-` 折叠标记的保真渲染与写回。
- 可选配置 S3 兼容图床（提供主流云厂商与自建服务的预设模板与最小权限策略示例）。

### 2 · Rust 分块大文本与列编辑

- Rust 引擎按 64 KB 分块读取与虚拟滚动，日志级大文件秒开；10 MiB 以内直接编辑，超大文件流式只读。
- 分级探测 GBK、GB18030、UTF-8/16/32、Big5、Shift_JIS 等编码，支持转码另存与 Unicode 规范化另存。
- 完整的矩形选区与列编辑：多行同一位置同步输入（含中文输入法上屏）、列填充与编号、大小写与排序去重、对齐与求和，全部按视觉列对齐。
- 正则查找替换、批量替换与跨文件搜索（遵守 `.gitignore`，目录并发扫描）。

### 3 · 本地历史快照与双文件深度对比

- **本地历史快照**：面向当前文档的可视化历史列表，查看时间与大小、只读预览、一键拉起双文件对比、安全恢复；不引入任何私有数据库或专有文档格式。
- 对比提供并排与统一视图、交换两侧与自动折行；除常规增删改外，还分类标出编码、同形字符、Unicode 规范化、不可见字符、行尾空白与 BOM 差异。
- Word 与 Excel 文件可直接对比文本内容；规范化与编码修复先预览再另存为新文件，原文件不受影响。

### 4 · 按需隐身的多格式查看

- 一个窗口阅读 CSV/TSV 表格、图片、PDF、Word、Excel、演示文稿与旧版 Office 文档；未打开对应格式时，其专属菜单、工具栏按钮与设置项一律保持隐身，写作界面纯净无干扰。
- 六套浅深皮肤（简洁白、冷锋蓝、复古白、石墨、曜石黑、松烟）统一覆盖编辑器、Markdown、代码高亮与差异对比，文字与交互对比度全部满足 WCAG AA（4.5:1）。
- 文件树、最近与收藏、命令面板、字体导入、缩略图与小地图、自动保存与崩溃恢复快照，以及中英双语界面。

## 架构与安全纵深

- **分层架构**：Rust 引擎层（分块读取、编码探测、有界文档提取、差异引擎、文件类型路由）↔ 薄 IPC ↔ 双内核懒加载前端（CodeMirror 6 编辑内核 + ProseMirror Markdown 内核，导出、PDF 等重模块首次用到时加载）。首屏静态 JS 约 388 KB，各语言启动必需 JS 约 454–458 KB，均远低于 687.5 KB 的构建预算上限。
- **自动化测试规模**：前端 2,000 余条测试用例（vitest），Rust 后端近 500 条单元测试，配套原生性能门禁与构建体积预算检查。
- **加密保险库**：图床访问凭据保存在操作系统用户级加密保险库（Windows DPAPI、macOS 钥匙串、Linux Secret Service），无可用钥匙串时仅保留在本次会话内存并明确提示；界面不回显明文密钥。
- **出网防线**：除上述两处可选联网外无任何出网通道；图床请求内置云元数据地址黑名单、私网与链路本地地址校验、DNS 解析后复检与连接超时，抵御 SSRF 与 DNS 重绑定；本地图床图片协议只放行当前打开文件所在目录，关闭标签即收回授权。
- **零遥测**：不采集、不上传任何使用数据；不上报崩溃，不要求账号。

## 支持格式

| 格式 | 模式 | 主要能力 |
|---|---|---|
| 纯文本与日志 | 编辑 / 大文件只读 | 10 MiB 以内直接编辑，超大文件流式只读；编码识别、列编辑、正则查找替换 |
| 源代码与配置 | 编辑 / 大文件只读 | 语法高亮、代码折叠、结构化列编辑、JSON/XML 格式化，支持 20 种源码及常见配置文件系统关联 |
| Markdown | 预览 / 即时 / 源码 | 实时成稿、公式与图表预览、表格编辑、专注与打字机模式、字数统计、离线导出 Word / PDF、本地历史快照 |
| CSV / TSV | 表格编辑 / 源码 | 10 MiB 以内可就地编辑单元格，支持切换分隔符、矩形选区与表内搜索；大文件自动切只读 |
| 图片 | 只读查看 | 支持 PNG、JPG、GIF、WebP、BMP、SVG 缩放、旋转与复制原图 |
| PDF | 只读查看 | 整页连续渲染、可选可复制文字层、全文搜索、书签大纲、缩放旋转与选页小地图 |
| Office 文档 | 只读查看 | Word（`.docx` 等）版式分页与修订明细；Excel（`.xlsx` 等）多表切换与冻结表头；演示文稿（`.pptx` 等）卡片阅读；兼读 `.doc / .xls` 等旧版与开放文档 |

更多快捷键、图床凭据存储、编码与对比细则，请参阅完整的 [使用指南](docs/USER-GUIDE.md)。

## 下载

<p align="center">
<a href="https://github.com/sylx-c/ZiEdit/releases/latest"><img src="https://img.shields.io/badge/%E4%B8%8B%E8%BD%BD-Windows_x64-2ea44f?style=for-the-badge" alt="下载 Windows x64 安装包（前往最新 Release）"></a>
</p>

- **Windows x64**：前往 [Releases 最新版](https://github.com/sylx-c/ZiEdit/releases/latest) 下载 NSIS 安装包（`ZiEdit_<版本>_x64-setup.exe`），附 SHA-256 校验值。经实机验证。
- **macOS**：同一 Release 提供 `dmg` 包（由 CI 构建，未经实机验证）。
- **Linux**：同一 Release 提供 `deb` 与 `rpm` 包（`.deb` 经 WSL2 Ubuntu 22.04 验证；`.rpm` 由 CI 构建、未经实机验证）。
- **项目官网**：<https://sylx-c.github.io/ZiEdit/>（中英双语功能介绍与浅深色界面预览）。

版本变化见 [docs/CHANGELOG.md](docs/CHANGELOG.md)。

## 从源码构建

基于 Tauri 2 + Rust + CodeMirror 6 构建，Markdown 即时渲染基于 ProseMirror。当前工程版本 1.0.2。

环境要求：

- Node.js 24 与 npm
- Rust stable（通过 rustup 安装）
- Linux：`libwebkit2gtk-4.1-dev libappindicator3-dev librsvg2-dev patchelf`
- macOS：Xcode Command Line Tools；Windows：WebView2 运行时（系统自带或自动安装）

```bash
git clone https://github.com/sylx-c/ZiEdit.git
cd ZiEdit
npm ci
npm run tauri dev      # 开发运行
npm run tauri build    # 构建安装包（NSIS / dmg / deb / rpm）
```

构建正式渠道安装包时需设置环境变量 `ZIEDIT_CHANNEL=release`（否则关于页显示开发版）。仅调试前端界面可执行 `npm run dev`。

## 开发与贡献

开发常用命令、测试结构与提交前检查请见 [CONTRIBUTING.md](CONTRIBUTING.md)，CI 流程定义见 [.github/workflows/ci.yml](.github/workflows/ci.yml)。CI 在每次推送与 Pull Request 上执行前端与 Rust 测试、类型与格式检查、生产构建体积预算检查（首屏静态 JS 与各语言启动必需 JS 不高于 687.5 KB、单入口不高于 500 KB）以及许可与公开内容检查。

```bash
npm test                                                # 前端测试（vitest）
cargo test --manifest-path src-tauri/Cargo.toml         # Rust 后端测试
```

安全漏洞请勿公开提交 Issue，请按 [SECURITY.md](SECURITY.md) 的方式私下报告。

## 许可证

本项目基于 [MIT](LICENSE) 许可开源。随应用分发的第三方组件（MathJax、Mermaid、highlight.js、JetBrains Mono 等）完整许可见 [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md)。

文中提及的第三方产品与平台名称（如 Windows、macOS、Linux、Word、Excel、PDF、GitHub 等）归各自权利人所有，仅用于兼容与平台说明，本项目与各权利人无官方关联。
