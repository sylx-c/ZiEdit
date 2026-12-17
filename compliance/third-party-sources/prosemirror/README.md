# ProseMirror fixed-version license evidence

Review date: 2026-11-23.

This directory contains the prelock review evidence for the exact candidates in `research.md` R02: 12 direct packages plus `orderedmap@2.1.1`, `rope-sequence@1.3.4` and `w3c-keyname@2.2.8`. The review itself did not install, lock, or distribute anything; the integration that followed is recorded under "Outputs and integration" below.

Current runtime closure (since 2026-12-17): 10 direct packages plus the same 3 transitive packages. `prosemirror-gapcursor@1.4.1` and `prosemirror-dropcursor@1.8.4` are marked `historical-not-distributed` in [manifest.json](manifest.json): they were reviewed and integrated with the rest, later removed from `package.json` / `package-lock.json` because no product source imports them, and are no longer distributed. Their original review evidence is retained unchanged below and in the manifest; they are not counted as current runtime packages and have no public notice copy.

## Method and scope

- Each exact `name@version` was downloaded with `npm pack --ignore-scripts`; no dependency installation or package lifecycle script was run.
- The actual tarball SHA-512 was checked against the exact registry version's `dist.integrity`; `resolved`, `integrity`, archive SHA-256, archive identity and every archive member's size/SHA-256 are recorded in [manifest.json](manifest.json).
- Every tarball contained a nonempty `LICENSE` with the complete MIT grant and disclaimer. The original bytes, copyright lines and document hashes are retained. Registry `license` fields are provenance metadata only, not substitutes for license texts.
- The reviewed runtime dependency closure contained the 15 recorded packages (now 10 direct + 3 transitive; see the current-closure note above). Package `devDependencies` are not installed and are not silently treated as runtime packages.
- Three CSS files were found and retained: `prosemirror-view/style/prosemirror.css`, `prosemirror-tables/style/tables.css`, and `prosemirror-gapcursor/style/gapcursor.css` (the last belongs to a package that is no longer distributed). None has a separate copyright header, `@import`, `url()`, data URL, font, image, or other binary asset. Their package license notices remain applicable.
- Source and distribution files were searched for additional license/copyright notices. No image, font, WASM, or native binary payload was present.

## Embedded Atlassian code in prosemirror-tables 1.8.5

The root MIT `LICENSE` is not the whole notice story for this package. `dist/index.js`, `dist/index.cjs`, and `dist/index.js.map` explicitly identify `getSelectionRangeInColumn` and `getSelectionRangeInRow` as original implementations from Atlassian under Apache License 2.0 and link to fixed source files at commit `5f91cb871e8248bc3bae5ddc30bb9fd9200fadbb`.

The evidence directory retains:

- the exact archive `dist/index.js`, source map, and extracted `sourcesContent` for `selection-range.ts`;
- the two original fixed-revision Atlassian source files and `editor-tables/package.json`;
- the original repository `LICENSE` (`Copyright 2022 Atlassian Pty Ltd`) and `editor/editor-tables/LICENSE` (`Copyright 2020 Atlassian Pty Ltd`);
- the official complete Apache License 2.0 text from `https://www.apache.org/licenses/LICENSE-2.0.txt`, expressly referenced by those original Atlassian notices. This standard-license supplement is labelled as such and does not replace or fabricate either copyright notice.

No `NOTICE` file was present in the exact ProseMirror tables archive. This review makes no local source modification. Distribution must retain both the ProseMirror MIT notice and the Atlassian Apache-2.0 notices.

## Outputs and integration

Original redistributable notices are retained under `public/third-party-licenses/prosemirror/`. The review run (T002) deliberately did not modify `package.json` or `package-lock.json`. The same exact versions were then integrated: the 12 direct packages were pinned in `package.json`, and all 15 recorded `name@version` pairs were in `package-lock.json` with the same version and distribution integrity as recorded in `manifest.json` (re-verified 2026-11-24). On 2026-12-17 the direct list was reduced to 10 by removing `prosemirror-gapcursor` and `prosemirror-dropcursor`; the 13 remaining `name@version` pairs are unchanged and the standard root generated manifest is lockfile-driven and therefore covers them. This directory remains the upstream-evidence record; it is not itself the current locked dependency list.

`review: []` means no open evidence item remains in the reviewed candidate scope. It is not a trademark, patent, or zero-risk legal opinion.
