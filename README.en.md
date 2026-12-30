<div align="center">

<img src="website/favicon.svg" width="72" alt="ZiEdit icon">

# ZiEdit

## Developer verification tiers

Local commits use `npm run gate:changed` by default. A clean worktree returns a successful no-op plan and does not replay the last commit. Use `npm run gate:changed:last-commit` or an explicit `--base <ref>` for historical replay.

Pull requests run one complete frontend suite while retaining platform-specific type, build, smoke, and three-platform Rust checks. Pushes to `main`, manual dispatches, and release tags retain the complete three-platform matrix. Explicit full verification remains available through `npm test`, `npm run typecheck`, `npm run typecheck:test`, `npm run lint:gate`, and `node --test scripts/*.test.mjs`.

**Cross-platform · Offline-first desktop file viewer and editor**

Open large text files, source code, Markdown, CSV/TSV, images, PDFs, and Office documents in one window — with deep two-file comparison built in. Everything runs locally with no account required and no telemetry.

[![Latest release](https://img.shields.io/github/v/release/sylx-c/ZiEdit)](https://github.com/sylx-c/ZiEdit/releases/latest)
[![CI](https://img.shields.io/github/actions/workflow/status/sylx-c/ZiEdit/ci.yml?label=CI)](https://github.com/sylx-c/ZiEdit/actions/workflows/ci.yml)
[![License](https://img.shields.io/badge/license-MIT-blue)](LICENSE)
[![Platform](https://img.shields.io/badge/platform-Windows%20%7C%20macOS%20%7C%20Linux-lightgrey)](https://github.com/sylx-c/ZiEdit/releases/latest)

[中文](README.md) | **[English](README.en.md)**

[Capabilities](#highlights) · [Architecture & Security](#architecture--security-in-depth) · [Formats](#supported-formats) · [Download](#download) · [Build from Source](#build-from-source) · [License](#license)

Network access is strictly optional and limited to two features: a self-configured S3-compatible image host, and Markdown remote image loading (blocked by default; prompts per document with Keep blocked / This session only / Always allow, or configurable in Settings). "Check for Updates" in About opens the official GitHub Releases page in your system browser. Beyond these there is no in-app outbound channel and no telemetry.

</div>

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

### 1 · Lossless three-mode Markdown with ecosystem interop

- **`Source | Preview | Instant` modes** with one-click switching: Preview and Instant Rendering share one kernel — no reparsing, no flash, and reading position plus outline highlight stay intact. New documents open directly in Instant Rendering.
- Offline MathJax math, Mermaid diagrams, syntax highlighting in code blocks (the same colors in preview and when you click in to edit), bounded-width large GFM tables, `[TOC]`, front matter and footnotes; offline export to standalone single-file HTML, Word (`.docx`) and PDF with pre-export offline review and opt-in remote image selection.
- **Multi-span lossless write-back and plain-text interop**: block-level multi-span preservation keeps untouched blocks byte-for-byte intact, punctuation-adjacent emphasis writes back as clean Markdown without backslash noise, and reference links, `==highlight==`, `---` dividers, `<br>` in table cells and foldable callouts round-trip faithfully.
- Optional S3-compatible image hosting (blocks private/loopback and cloud metadata addresses by default, with presets for mainstream clouds and self-hosted services, an explicit LAN toggle, and least-privilege policy examples).

### 2 · Rust-chunked large text, batch replace and column editing

- A Rust engine reads in 64 KB chunks with virtual scrolling — log-scale files open instantly. Files up to 10 MiB edit directly; larger ones stream read-only with a persistent bar for graphical extract, split and merge jobs (outputs open in tabs with one click).
- Staged encoding detection covers GBK, GB18030, UTF-8/16/32, Big5, Shift_JIS and more, with save-as encoding conversion and Unicode normalization.
- Full rectangular selection and column editing: synchronized typing on every line (including IME input), column fill and numbering, case changes, sort and de-duplication, alignment and sums — all aligned by visual column.
- Regex find & replace, cross-file batch replace (with isolated protection copies and conflict-guarded batch revert), and search across files (respects `.gitignore`, scans folders concurrently).

### 3 · Local history snapshots and deep two-file comparison

- **Local history snapshots and operation protection**: a visual per-document history list with time and size, read-only preview, one-click two-file comparison and safe restore, plus isolated protection copies for batch operations — no private database or proprietary format.
- Side-by-side and unified views with side swap, wrapping, and bidirectional selective diff apply (regular two-file compare applies selected changes into left or right editable memory buffers without touching disk). Beyond standard line edits, differences are classified across encoding, homoglyphs, Unicode normalization, invisible characters, trailing whitespace, and BOM.
- Word and Excel files compare directly by text content; normalization and encoding repairs are previewed and saved to a new file, leaving the originals untouched.

### 4 · Multi-format viewing on demand

- One window reads CSV/TSV tables, images, PDFs, Word, Excel, presentations and legacy Office documents. When none of a format is open, its dedicated menus, toolbar buttons and settings stay hidden, keeping the writing surface clean.
- Six light and dark themes (Paper, Frost Blue, Vintage Paper, Graphite, Onyx, Pine Smoke) uniformly cover the editor, Markdown, syntax highlighting and diff views, with all text and interaction contrast meeting WCAG AA (4.5:1).
- File tree, Recent and Favorites panels, command palette, custom font import, minimap and page thumbnails, autosave with crash-recovery snapshots, and a bilingual interface (`zh-CN` / `en-US`).

## Architecture & Security in Depth

- **Layered architecture**: a Rust engine layer (chunked reading, encoding detection, bounded document extraction, diff engine, file-type routing) ↔ thin IPC ↔ a lazy-loaded dual-kernel front end (a CodeMirror 6 editing kernel plus a ProseMirror Markdown kernel; heavy modules such as export and the PDF reader load on first use). The initial static JS payload is about 388 KB and language boot bundles about 454–458 KB, well below the 687.5 KB build budget.
- **Automated test scale**: 2,200+ frontend test cases (vitest) and 570+ Rust unit tests, backed by 60Hz native performance gates and build-size budget checks.
- **Encrypted vault and sealed drafts**: image-host credentials live in an OS user-level encrypted vault (Windows DPAPI, macOS Keychain, Linux Secret Service preferring DH-encrypted sessions); without an available keychain they stay in session memory only, with a notice. Unnamed session drafts are sealed into private storage rather than written in plaintext to `session.json`.
- **Outbound defenses**: no in-app outbound channel beyond the two optional features above. Image-host requests block loopback, private LAN, IPv6 translation prefixes and cloud-metadata endpoints by default, with post-DNS re-validation and timeouts against SSRF and DNS rebinding. The local asset protocol only exposes the open file's folder, rejects user home roots and credential directories, and revokes grants when tabs close.
- **Zero telemetry**: nothing is collected or uploaded, no crash reporting, no accounts.

## Supported Formats

| Format | Mode | Capabilities |
|---|---|---|
| Plain text & logs | Edit / Large-file read-only | Direct editing up to 10 MiB; chunked read-only streaming with direct extract/split/merge, encoding detection, column editing, regex find & cross-file batch replace |
| Source code & configs | Edit / Large-file read-only | Syntax highlighting, code folding, column editing, JSON/XML formatting, and selectable file-association groups in the installer |
| Markdown | Preview / Instant / Source | Live rich formatting, offline MathJax & Mermaid, bounded-width large tables, Focus & Typewriter modes, word count, offline review & HTML / Word / PDF export, local history snapshots |
| CSV / TSV | Table edit / Source | In-place cell editing up to 10 MiB with undo/redo, independent filter/sort columns with in-place editing, switchable delimiters, rectangular selection, and in-table search; larger files open read-only |
| Images | Read-only | Zoom, rotate, and original-file copy for PNG, JPG, GIF, WebP, BMP, and SVG |
| PDF | Read-only | Continuous full-page rendering, selectable text layer, full-text search, bookmark outlines, zoom, rotation, and page thumbnails |
| Office documents | Read-only | Word (`.docx`, etc.) layout pagination & revision details; Excel (`.xlsx`, etc.) sheet tabs & frozen headers; Presentations (`.pptx`, etc.) slide cards; plus legacy & open formats (`.doc`, `.xls`, etc.) |

For keyboard shortcuts, credential storage details, encoding rules, and full walkthroughs, see the [User Guide](docs/USER-GUIDE.md#ziedit-user-guide).

## Download

<p align="center">
<a href="https://github.com/sylx-c/ZiEdit/releases/latest"><img src="https://img.shields.io/badge/Download-Windows_x64-2ea44f?style=for-the-badge" alt="Download the Windows x64 installer (latest release)"></a>
</p>

- **Windows x64**: Download the lightweight NSIS installer (`ZiEdit_<version>_x64-setup.exe`, featuring selectable 5-group file associations) with SHA-256 checksums and GitHub build provenance attestations from the [latest release](https://github.com/sylx-c/ZiEdit/releases/latest). On air-gapped machines without WebView2 Runtime, pre-install Microsoft's official WebView2 Evergreen Standalone Installer. Verified on real hardware.
- **macOS**: The same release includes a `dmg` package (CI build with package license verification, `.app` launch smoke test, and build provenance attestation; untested on real hardware).
- **Linux**: The same release includes `deb` and `rpm` packages (`.deb` verified on WSL2 Ubuntu 22.04; `.rpm` passes CI license verification and Fedora container install/launch smoke test, untested on real hardware).
- **Checking for updates**: ZiEdit performs no background update checks; open **Help → About → Check for Updates** anytime to view the official Releases page in your system browser.
- **Website**: <https://sylx-c.github.io/ZiEdit/> (bilingual overview with light and dark screenshots).

See [docs/CHANGELOG.md](docs/CHANGELOG.md) for version history.

## Build from Source

Built with Tauri 2, Rust, and CodeMirror 6; Markdown Instant Rendering is powered by ProseMirror. Engineering version 1.0.4.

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

See [CONTRIBUTING.md](CONTRIBUTING.md) for development commands, test organization, and pre-submit checks, and [.github/workflows/ci.yml](.github/workflows/ci.yml) for CI definitions. CI runs on every push and pull request: frontend and Rust tests, type and format checks, production build budget checks (initial static JS and language boot JS at or below 687.5 KB, single entry at or below 500 KB), and license and public-content checks.

```bash
npm test                                                # frontend tests (vitest)
cargo test --manifest-path src-tauri/Cargo.toml         # Rust backend tests
```

Please report security vulnerabilities privately as described in [SECURITY.md](SECURITY.md).

## License

Licensed under the [MIT License](LICENSE). Third-party components bundled with the application (MathJax, Mermaid, highlight.js, JetBrains Mono, etc.) are documented in [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md).

Third-party product and platform names mentioned in this repository (such as Windows, macOS, Linux, Word, Excel, PDF, and GitHub) are trademarks of their respective owners and are used solely for compatibility and platform descriptions without any official affiliation.
