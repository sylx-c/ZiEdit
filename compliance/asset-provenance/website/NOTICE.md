# New website asset provenance

These files document newly captured ZiEdit website images from this remediation session, not historical image authorship.

- `examples/zh/` and `examples/en/`: original fictional sample notes, task-list code and writing guides created for this capture. No external article, third-party sample or real customer/project data was copied. These new contributions use the repository MIT license in `LICENSE-ZiEdit.txt`.
- `raw/`: unmodified screenshot bytes for the twelve light/dark captures (three views × two languages × two themes) and the OG image. Published files in `website/shots/` and `website/og.png` are byte-for-byte copies.
- `native-capture.json`: executable SHA256, separately recorded current dist hashes, actual loaded native application asset hashes, sample hashes, real application state and screenshot hashes. The review build is separately identified; its loaded assets are recorded independently of the current dist snapshot, not assumed from it. `script.sha256` may carry an `audit` object when the capture script changed after the capture: the diff is reviewed line by line and, if it cannot affect captured pixels, inputs or records (cleanup/refactor only), the hash is updated without recapture.
- `og-capture.json`: real browser/site input hashes and raw website first-viewport capture. The website files are served on a temporary loopback static server; no visual DOM or stylesheet is injected.

Reproduce or validate with `node scripts/capture-website-assets.mjs --native`, `--og`, or `--verify`. Use an independently identified `ziedit-review.exe` and an idle debugging port. `--native` captures both the light and the dark theme through ordinary settings IPC, actual CLI file opening and real controls; it does not alter the application's layout or theme definitions. `--verify` checks recorded samples, image bytes, raw/published identity, script hash and website inputs.

Depicted fonts, application icons and other components retain their respective notices. This capture record does not claim new ownership over those components, establish authorship of replaced historical images, or clear the entire application or website for release. Final binary/website changes require review and, where relevant, recapture. No commit, push or deployment is performed by this script.
