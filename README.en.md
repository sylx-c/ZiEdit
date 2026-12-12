# ZiEdit

[中文](README.md) | **[English](README.en.md)**

A cross-platform, offline-first desktop file viewer and editor for Windows, macOS, and Linux. Open large text files, source code, Markdown, CSV/TSV, images, PDFs, and Office documents in one window — with deep two-file comparison built in.

Everything runs locally with no account required and no telemetry. Network access is strictly optional and limited to two features: a self-configured S3-compatible image host, and remote Markdown image loading over HTTP(S) (can be disabled in Settings).

[![Latest release](https://img.shields.io/github/v/release/sylx-c/ZiEdit)](https://github.com/sylx-c/ZiEdit/releases/latest)
[![License](https://img.shields.io/badge/license-MIT-blue)](LICENSE)
[![Platform](https://img.shields.io/badge/platform-Windows%20%7C%20macOS%20%7C%20Linux-lightgrey)](https://github.com/sylx-c/ZiEdit/releases/latest)

[Download](#download) · [Website](https://sylx-c.github.io/ZiEdit/) · [User Guide](docs/USER-GUIDE.md#ziedit-user-guide) · [Changelog](docs/CHANGELOG.md)

<div align="center">
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="website/shots/en/markdown-dark.png">
  <source media="(prefers-color-scheme: light)" srcset="website/shots/en/markdown.png">
  <img src="website/shots/en/markdown.png" width="832" alt="ZiEdit main window: rendered Markdown preview (actual interface)">
</picture>
</div>

| Plain text · automatic encoding detection | Source code · syntax highlighting |
|:---:|:---:|
| <picture><source media="(prefers-color-scheme: dark)" srcset="website/shots/en/text-dark.png"><source media="(prefers-color-scheme: light)" srcset="website/shots/en/text.png"><img src="website/shots/en/text.png" width="384" alt="ZiEdit plain-text view (actual interface)"></picture> | <picture><source media="(prefers-color-scheme: dark)" srcset="website/shots/en/code-dark.png"><source media="(prefers-color-scheme: light)" srcset="website/shots/en/code.png"><img src="website/shots/en/code.png" width="384" alt="ZiEdit source view (actual interface)"></picture> |

## Highlights

- **Large files & multi-encoding editing**: Open log-scale files instantly via virtual scrolling and chunked reading, with live log tailing, rectangular column editing, batch replace, bookmarks, and find-in-files. Staged encoding detection covers GBK, GB18030, UTF-8/16/32, Big5, Shift_JIS, and more, with save-as encoding conversion and Unicode normalization.
- **Three-mode Markdown & offline export**: Switch cleanly across `Source | Preview | Instant` (files open in Preview by default; new files open in Instant Rendering). Preview and Instant share one rendering kernel — no reparsing, no flash, and scroll position stays intact. Includes offline MathJax math, Mermaid diagrams, syntax-highlighted code blocks, editable GFM tables, `[TOC]`, front matter, footnotes, offline export to Word (`.docx`) and PDF, and optional S3 image-host upload.
- **Deep two-file comparison**: Side-by-side and unified views with side swap and wrapping. Beyond standard line edits, differences are classified across encoding, homoglyphs, Unicode normalization, invisible characters, trailing whitespace, and BOM. Word and Excel files can also be compared directly by text content.
- **Lightweight workbench & crash safety**: File tree, Recent and Favorites panels, command palette, light and dark themes, custom font import, single-row or two-row title bar layouts, document minimap and page thumbnails, autosave with crash-recovery snapshots, and a bilingual interface (`zh-CN` / `en-US`).

## Supported Formats

| Format | Mode | Capabilities |
|---|---|---|
| Plain text & logs | Edit / Large-file read-only | Direct editing up to 10 MiB; chunked read-only streaming for huge files, encoding detection, column editing, regex find/replace, live log tailing |
| Source code & configs | Edit / Large-file read-only | Syntax highlighting, code folding, column editing, JSON/XML formatting, and system file associations for 20 source-code extensions |
| Markdown | Preview / Instant / Source | Live rich formatting, offline MathJax & Mermaid, editable tables, Focus & Typewriter modes, word count, offline Word / PDF export |
| CSV / TSV | Table edit / Source | In-place cell editing up to 10 MiB, switchable delimiters, rectangular selection, and in-table search; larger files open read-only |
| Images | Read-only | Zoom, rotate, and original-file copy for PNG, JPG, GIF, WebP, BMP, and SVG |
| PDF | Read-only | Continuous full-page rendering, selectable text layer, full-text search, bookmark outlines, zoom, rotation, and page thumbnails |
| Office documents | Read-only | Word (`.docx`, etc.) layout pagination & revision details; Excel (`.xlsx`, etc.) sheet tabs & frozen headers; Presentations (`.pptx`, etc.) slide cards; plus legacy & open formats (`.doc`, `.xls`, etc.) |

For keyboard shortcuts, credential storage details, encoding rules, and full walkthroughs, see the [User Guide](docs/USER-GUIDE.md#ziedit-user-guide).

## Download

<p align="center">
<a href="https://github.com/sylx-c/ZiEdit/releases/latest"><img src="https://img.shields.io/badge/Download-Windows_x64-2ea44f?style=for-the-badge" alt="Download the Windows x64 installer (latest release)"></a>
</p>

- **Windows x64**: Download the NSIS installer (`ZiEdit_<version>_x64-setup.exe`) with SHA-256 checksums from the [latest release](https://github.com/sylx-c/ZiEdit/releases/latest).
- **macOS**: The same release includes a `dmg` package (CI build, untested on real hardware).
- **Linux**: The same release includes `deb` and `rpm` packages (`.deb` verified on WSL2 Ubuntu 22.04; `.rpm` is a CI build, untested on real hardware).
- **Website**: <https://sylx-c.github.io/ZiEdit/> (bilingual overview with light and dark screenshots).

See [docs/CHANGELOG.md](docs/CHANGELOG.md) for version history.

## Build from Source

Built with Tauri 2, Rust, and CodeMirror 6; Markdown Instant Rendering is powered by ProseMirror. Engineering version 1.0.1.

Requirements:

- Node.js 24 and npm
- Rust stable (via rustup)
- Linux: `libwebkit2gtk-4.1-dev libappindicator3-dev librsvg2-dev patchelf`
- macOS: Xcode Command Line Tools; Windows: WebView2 Runtime (preinstalled or auto-installed)

```bash
git clone https://github.com/sylx-c/ZiEdit.git
cd ZiEdit
npm ci
npm run tauri dev      # development run
npm run tauri build    # build installers (NSIS / dmg / deb / rpm)
```

Set `ZIEDIT_CHANNEL=release` when building a release-channel installer (otherwise the About dialog shows a dev build). For frontend-only development without the desktop shell, run `npm run dev`.

## Development & Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) for development commands, test organization, and pre-submit checks, and [.github/workflows/ci.yml](.github/workflows/ci.yml) for CI definitions.

```bash
npm test                                                # frontend tests (vitest)
cargo test --manifest-path src-tauri/Cargo.toml         # Rust backend tests
```

Please report security vulnerabilities privately as described in [SECURITY.md](SECURITY.md).

## License

Licensed under the [MIT License](LICENSE). Third-party components bundled with the application (MathJax, Mermaid, highlight.js, JetBrains Mono, etc.) are documented in [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md).

Third-party product and platform names mentioned in this repository (such as Windows, macOS, Linux, Word, Excel, PDF, and GitHub) are trademarks of their respective owners and are used solely for compatibility and platform descriptions without any official affiliation.
