# ProseMirror fixed-version license notices

Reviewed 2026-11-23 and integrated as locked dependencies: the 12 direct packages are pinned to these exact versions in `package.json` / `package-lock.json`, and all 15 `name@version` pairs are in the lockfile with the reviewed archive integrity. This directory keeps the reviewed notice copies for the ProseMirror dependency closure; the repository-wide inventory is the root `../manifest.json`. The exact versions, `resolved`, `integrity`, archive SHA-256, copyright lines and document hashes are recorded in [manifest.json](manifest.json); archive and source-linkage evidence is in `compliance/third-party-sources/prosemirror/`.

Every `packages/<name>-<version>/LICENSE` file is the unmodified `LICENSE` from that exact npm tarball. No registry `license` field is substituted for license text.

| Package | Version | Role | Actual archive notice |
|---|---:|---|---|
| prosemirror-model | 1.25.13 | direct | MIT; Copyright (C) 2015-2017 Marijn Haverbeke and others |
| prosemirror-state | 1.4.4 | direct | MIT; Copyright (C) 2015-2017 Marijn Haverbeke and others |
| prosemirror-view | 1.43.0 | direct | MIT; Copyright (C) 2015-2017 Marijn Haverbeke and others |
| prosemirror-transform | 1.12.7 | direct | MIT; Copyright (C) 2015-2017 Marijn Haverbeke and others |
| prosemirror-commands | 1.7.2 | direct | MIT; Copyright (C) 2015-2017 Marijn Haverbeke and others |
| prosemirror-keymap | 1.2.3 | direct | MIT; Copyright (C) 2015-2017 Marijn Haverbeke and others |
| prosemirror-history | 1.5.2 | direct | MIT; Copyright (C) 2015-2017 Marijn Haverbeke and others |
| prosemirror-inputrules | 1.7.0 | direct | MIT; Copyright (C) 2015-2017 Marijn Haverbeke and others |
| prosemirror-tables | 1.8.5 | direct | MIT plus the embedded Atlassian Apache-2.0 notices below |
| prosemirror-gapcursor | 1.4.1 | direct | MIT; Copyright (C) 2015-2017 Marijn Haverbeke and others |
| prosemirror-dropcursor | 1.8.4 | direct | MIT; Copyright (C) 2015-2017 Marijn Haverbeke and others |
| prosemirror-schema-list | 1.6.1 | direct | MIT; Copyright (C) 2015-2017 Marijn Haverbeke and others |
| orderedmap | 2.1.1 | transitive | MIT; Copyright (C) 2016 Marijn Haverbeke and others |
| rope-sequence | 1.3.4 | transitive | MIT; Copyright (C) 2016 Marijn Haverbeke |
| w3c-keyname | 2.2.8 | transitive | MIT; Copyright (C) 2016 Marijn Haverbeke and others |

## Additional Atlassian notices for prosemirror-tables 1.8.5

The exact tables archive identifies two selection-range implementations as Atlassian Apache-2.0 code. Alongside its original MIT `LICENSE`, this directory therefore carries:

- `ATLASSIAN-ROOT-LICENSE`: original `Copyright 2022 Atlassian Pty Ltd` notice from the linked fixed source revision;
- `ATLASSIAN-EDITOR-TABLES-LICENSE`: original `Copyright 2020 Atlassian Pty Ltd` notice from `editor/editor-tables` at that revision;
- `ATLASSIAN-APACHE-2.0.txt`: the complete official Apache License 2.0 text referenced by both notices, retained as a labelled standard-license supplement rather than presented as a file from the npm archive.

The fixed source revision and original source-file hashes are recorded in the compliance manifest. No `NOTICE` file was found in the exact ProseMirror tables archive.

## CSS review

The dependency closure has exactly three CSS files, all covered by their package notices and containing no separate copyright header or external/data asset reference:

- `prosemirror-view@1.43.0/style/prosemirror.css`, SHA-256 `1234171efd99cd16d1a6754c0f6586d0d8b69573432aff2e671cb6a26c9eaa57`;
- `prosemirror-tables@1.8.5/style/tables.css`, SHA-256 `3fec20590b901e5ecf7d17691df2b053e836ed052894632a199d07081d3019a9`;
- `prosemirror-gapcursor@1.4.1/style/gapcursor.css`, SHA-256 `aeed7c130759271e3412900d613269273c4ba2956bdcb7bdb5f0bf09e4fefdaf`.

The same reviewed versions are locked and the repository's standard root license inventory covers them. These notices may be consolidated into it only without dropping the additional Atlassian notices above.
