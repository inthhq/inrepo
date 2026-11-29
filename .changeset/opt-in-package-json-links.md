---
"inrepo": minor
---

Make package.json linking explicit and opt-in. `inrepo add` and `inrepo sync` now vendor source only and leave the root `package.json` alone, unless a package's config entry sets `"packageJson": "dependencies"` or `"packageJson": "devDependencies"`. `inrepo add --dependency` records and links `dependencies`, and `-D` (also `--dev` and `--dev-dependency`) records and links `devDependencies`. The two flags are mutually exclusive, and neither can be combined with `--no-save`. Re-running `add` without a flag keeps the recorded choice. The interactive `add` prompt offers "Do not link", `dependencies`, or `devDependencies`, and defaults to "Do not link". When any package opts in, a missing or malformed `package.json` fails with `CONFIG_INVALID` before anything is vendored. Turning linking off does not remove an existing `package.json` entry.

**Breaking:** the per-package `dev` field is no longer accepted. Config that still has it fails with `CONFIG_INVALID` and a migration hint. Remove `dev` to vendor source only, or replace it with `"packageJson": "dependencies"` or `"packageJson": "devDependencies"` to keep a link. In `--json` output, `add` results and `status` packages report `packageJson` (the linked bucket, or `null`) instead of `dev`, and every `sync`/`add` package result gains `packageJson`.
