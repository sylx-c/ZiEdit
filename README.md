# ZiEdit

**[中文](README.md)** | [English](README.en.md)

跨平台、离线优先的桌面文件查看与编辑工具，支持 Windows、macOS 与 Linux。一个窗口覆盖大文本、代码、Markdown、CSV/TSV、图片、PDF 与 Office 文档阅读，并内置双文件深度对比。

全程本地运行，无需账号，不上传用户数据。应用仅在两处提供可选联网能力：用户自行配置的 S3 兼容图床，以及可在设置中关闭的 Markdown 远程图片加载。

[![最新版本](https://img.shields.io/github/v/release/sylx-c/ZiEdit)](https://github.com/sylx-c/ZiEdit/releases/latest)
[![许可证](https://img.shields.io/badge/license-MIT-blue)](LICENSE)
[![平台](https://img.shields.io/badge/platform-Windows%20%7C%20macOS%20%7C%20Linux-lightgrey)](https://github.com/sylx-c/ZiEdit/releases/latest)

[立即下载](#下载) · [项目官网](https://sylx-c.github.io/ZiEdit/) · [使用指南](docs/USER-GUIDE.md) · [更新日志](docs/CHANGELOG.md)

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

## 核心特性

- **大文件与多编码编辑**：虚拟滚动与分块读取秒开大日志，支持日志实时跟随、列选区与列编辑、批量替换、书签与全文搜索；分级探测 GBK、GB18030、UTF-8/16/32、Big5、Shift_JIS 等编码，支持转码与 Unicode 规范化另存。
- **Markdown 三态写作与离线导出**：支持「源码 | 预览 | 即时」一键切换（文件默认以预览打开，新建文档直接进入即时渲染），预览与即时渲染共用内核，切换不重新解析、不闪白、位置延续；离线内置 MathJax 公式、Mermaid 图表、代码高亮、可编辑表格、`[TOC]` 目录、Front Matter 与脚注，并支持离线导出为 Word（`.docx`）和 PDF，可选配置 S3 兼容图床。
- **深度双文件对比**：支持并排与统一视图、交换两侧与自动折行；除常规增删改外，还能分类标出编码、同形字符、Unicode 规范化、不可见字符、行尾空白与 BOM 差异，并可直接对比 Word 与 Excel 文件的文本内容。
- **轻量工作台与安全兜底**：内置文件树、最近与收藏、命令面板、多套浅深主题、字体导入、单/双行标题栏布局切换、贯穿多视图的右侧缩略图与选页小地图、自动保存与崩溃恢复快照，以及中英双语界面。

## 支持格式

| 格式 | 模式 | 主要能力 |
|---|---|---|
| 纯文本与日志 | 编辑 / 大文件只读 | 10 MiB 以内直接编辑，超大文件流式只读；编码识别、列编辑、正则查找替换、日志实时跟随 |
| 源代码与配置 | 编辑 / 大文件只读 | 语法高亮、代码折叠、结构化列编辑、JSON/XML 格式化，支持 20 种源码及常见配置文件系统关联 |
| Markdown | 预览 / 即时 / 源码 | 实时成稿、公式与图表预览、表格编辑、专注与打字机模式、字数统计、离线导出 Word / PDF |
| CSV / TSV | 表格编辑 / 源码 | 10 MiB 以内可就地编辑单元格，支持切换分隔符、矩形选区与表内搜索；大文件自动切只读 |
| 图片 | 只读查看 | 支持 PNG、JPG、GIF、WebP、BMP、SVG 缩放、旋转与复制原图 |
| PDF | 只读查看 | 整页连续渲染、可选可复制文字层、全文搜索、书签大纲、缩放旋转与选页小地图 |
| Office 文档 | 只读查看 | Word（`.docx` 等）版式分页与修订明细；Excel（`.xlsx` 等）多表切换与冻结表头；演示文稿（`.pptx` 等）卡片阅读；兼读 `.doc / .xls` 等旧版与开放文档 |

更多快捷键、图床凭据存储、编码与对比细则，请参阅完整的 [使用指南](docs/USER-GUIDE.md)。

## 下载

<p align="center">
<a href="https://github.com/sylx-c/ZiEdit/releases/latest"><img src="https://img.shields.io/badge/%E4%B8%8B%E8%BD%BD-Windows_x64-2ea44f?style=for-the-badge" alt="下载 Windows x64 安装包（前往最新 Release）"></a>
</p>

- **Windows x64**：前往 [Releases 最新版](https://github.com/sylx-c/ZiEdit/releases/latest) 下载 NSIS 安装包（`ZiEdit_<版本>_x64-setup.exe`），附 SHA-256 校验值。
- **macOS**：同一 Release 提供 `dmg` 包（由 CI 构建，未经实机验证）。
- **Linux**：同一 Release 提供 `deb` 与 `rpm` 包（`.deb` 经 WSL2 Ubuntu 22.04 验证；`.rpm` 由 CI 构建、未经实机验证）。
- **项目官网**：<https://sylx-c.github.io/ZiEdit/>（中英双语功能介绍与浅深色界面预览）。

版本变化见 [docs/CHANGELOG.md](docs/CHANGELOG.md)。

## 从源码构建

基于 Tauri 2 + Rust + CodeMirror 6 构建，Markdown 即时渲染基于 ProseMirror。当前工程版本 1.0.1。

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

开发常用命令、测试结构与提交前检查请见 [CONTRIBUTING.md](CONTRIBUTING.md)，CI 流程定义见 [.github/workflows/ci.yml](.github/workflows/ci.yml)。

```bash
npm test                                                # 前端测试（vitest）
cargo test --manifest-path src-tauri/Cargo.toml         # Rust 后端测试
```

安全漏洞请勿公开提交 Issue，请按 [SECURITY.md](SECURITY.md) 的方式私下报告。

## 许可证

本项目基于 [MIT](LICENSE) 许可开源。随应用分发的第三方组件（MathJax、Mermaid、highlight.js、JetBrains Mono 等）完整许可见 [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md)。

文中提及的第三方产品与平台名称（如 Windows、macOS、Linux、Word、Excel、PDF、GitHub 等）归各自权利人所有，仅用于兼容与平台说明，本项目与各权利人无官方关联。
