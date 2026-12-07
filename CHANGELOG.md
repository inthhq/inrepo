# inrepo

## 0.2.0

### Minor Changes

- 52928ac: Add `"history": "authors"` mode and `--since <rev>` to `inrepo mirror`. When a mirror sets `"history": "authors"`, `inrepo mirror` replays the source commit DAG onto the target branch instead of squashing into one snapshot commit. Each replayed commit keeps its author name, email, and timestamps, filters its tree through `keep` and `exclude`, omits commits that do not change any included file, and uses sanitized `Mirror <short sha>` subjects with `Inrepo-Mirror-*` trailers. Incremental runs resume automatically from the target tip's `Inrepo-Mirror-Source` trailer, while `--since <rev>` sets the starting boundary on an initial or `--overwrite` run. `--json` mirror results now include `commitCount` and, under `"history": "authors"`, a per-author `authors` summary.
- 201da50: Make package.json linking explicit and opt-in. `inrepo add` and `inrepo sync` now vendor source only and leave the root `package.json` alone, unless a package's config entry sets `"packageJson": "dependencies"` or `"packageJson": "devDependencies"`. `inrepo add --dependency` records and links `dependencies`, and `-D` (also `--dev` and `--dev-dependency`) records and links `devDependencies`. The two flags are mutually exclusive, and neither can be combined with `--no-save`. Re-running `add` without a flag keeps the recorded choice. The interactive `add` prompt offers "Do not link", `dependencies`, or `devDependencies`, and defaults to "Do not link". When any package opts in, a missing or malformed `package.json` fails with `CONFIG_INVALID` before anything is vendored. Turning linking off does not remove an existing `package.json` entry.

  **Breaking:** the per-package `dev` field is no longer accepted. Config that still has it fails with `CONFIG_INVALID` and a migration hint. Remove `dev` to vendor source only, or replace it with `"packageJson": "dependencies"` or `"packageJson": "devDependencies"` to keep a link. In `--json` output, `add` results and `status` packages report `packageJson` (the linked bucket, or `null`) instead of `dev`, and every `sync`/`add` package result gains `packageJson`.

## 0.1.0

### Minor Changes

- f4ecfb9: Make the CLI drivable by coding agents and scripts.

  - `--json` on every command prints exactly one envelope on stdout, `{ "schemaVersion": 1, "ok": true, "command", "data" }` or `{ "schemaVersion": 1, "ok": false, "command", "error": { "code", "message", "hint", "nextCommand", "details" } }`, and sends all human output to stderr. Each command's `data` is a documented, typed result.
  - Failures carry stable error codes (`USAGE`, `CONFIG_NOT_FOUND`, `CONFIG_INVALID`, `LOCKFILE_INVALID`, `PACKAGE_NOT_FOUND`, `UNCAPTURED_EDITS`, `UPDATE_CONFLICT`, `UPDATE_IN_PROGRESS`, `NO_UPDATE_IN_PROGRESS`, `PATCH_APPLY_FAILED`, `UPSTREAM_UNAVAILABLE`, `VERIFY_FAILED`, `ERROR`), and under `--json` the exit status tells the class of failure: usage, config, lockfile, and unknown-package errors exit 2; update conflicts, uncaptured edits, a paused update, and a patch that no longer applies exit 3; git remote, registry, and network failures exit 4; verify drift and unclassified errors exit 1. Without `--json`, every failure still exits 1, so existing scripts are unaffected.
  - New read-only `inrepo status [<name>]` reports each package's pin, patches, uncaptured edits, and any paused update, with a `condition` and the `nextActions` that move it forward. It never fetches or writes.
  - `--dry-run` for `add`, `sync`, `patch`, and `update` reports what would change without writing config, the lockfile, `package.json`, `inrepo_modules/`, `inrepo_patches/`, or inrepo state under `.inrepo/` (it may fill the gitignored download cache `.inrepo/cache/`). Other commands reject it. A short commit id passed as `--ref` previews as given in `add`/`sync`, and is a `USAGE` error in `update`, since a commit has no moving tip.
  - `inrepo init --agents` adds a short inrepo rules block to the project's `AGENTS.md` (and to a `CLAUDE.md` that does not already defer to `AGENTS.md`). Reruns replace the block in place. If no config can be created (no terminal and no `INREPO_CONFIG`), it fails with `CONFIG_NOT_FOUND` before writing anything.
  - `inrepo patch` still requires `-m "<reason>"` for every patch-series capture, in interactive and non-interactive sessions alike. A missing `-m` is now a `USAGE` error (exit 2) whose `nextCommand` is the exact command to run. Under `--dry-run`, `-m` is optional.
  - The ASCII banner is no longer printed when stdout is not a TTY, under `--json`, or when a CI or coding-agent environment is detected.
  - New docs pages, shipped in the package: `docs/agents.md` (the JSON contract, exit and error codes, the agent loop, and the update conflict loop) and `docs/commands.md` (every command's flags, writes, and JSON shape).

### Patch Changes

- a75f3b0: Keep a leading `[tag]` in a patch subject when `inrepo update` rebases the series, instead of dropping it from the regenerated patch and its file name.
- 85a60e5: Add `inrepo mirror` for publishing a filtered copy of part of your repository to another git repository, such as a public SDK repo. Declare `mirrors` in `inrepo.json` with a target `git` URL, `branch`, source `directory`, and `keep`/`exclude` lists (the same rules as vendored packages). Each run publishes the committed tree at `HEAD` or `--ref` as one commit on top of the target branch, carrying `Inrepo-Mirror-Source`, `Inrepo-Mirror-Tree` and `Inrepo-Mirror-Name` trailers, and never rewrites target history. It refuses to replace changes made directly on the target, or to roll the target back to an older source commit, unless you pass `--overwrite`. Submodules and non-UTF-8 paths are refused, and credentials in the target URL are hidden from output. `--dry-run` lists every change without pushing.

## 0.0.9

### Patch Changes

- b0b7a79: Prefer Node export conditions when rewiring CLI imports and add a full `@c15t/cli@2.2.0` executable parity case study backed by a committed 188-module lock.
- b0b7a79: Rewire imports between vendored packages with the new `rewireImports` config setting. When it is on, `sync` rewrites bare specifiers that name a vendored runtime dependency into relative paths pointing at the sibling `inrepo_modules/<dep>` checkout, so a graph vendored with `--with-deps` resolves as plain source with no `node_modules` lookup. A bare package name resolves to the dependency's `exports`, `module`, or `main` entry file — honoring `import` and `require` conditions — because Node's ESM resolver does no directory or `main` lookup for relative specifiers; subpaths keep their shape. Specifiers are located with a JavaScript lexer in `.js`, `.mjs`, `.cjs`, `.ts`, `.mts`, and `.cts` files, covering `import`, `export … from`, `import(…)`, and `require(…)`, so a package name inside a string, comment, template literal, or regular expression is never touched, and anything that is not a vendored dependency is left alone. A specifier that names a vendored dependency but resolves to no file is reported and left unchanged. The setting is off by default and can be set project-wide or overridden per package. Rewiring is a generated transform applied after the patch series: `inrepo diff` never shows it, `inrepo patch` undoes it before capturing so patches hold only real edits, and `inrepo verify` reapplies it, accepting a correctly rewired tree and flagging a hand-edited specifier. `sync` and `add` now vendor dependencies before the packages that need them and report what was rewritten.
- b0b7a79: Add git patch series support. A package can now keep its committed changes as ordered `inrepo_patches/<package>/series/0001-*.patch` files, generated with `git format-patch --binary` and applied in filename order with `git am --3way` on top of the pinned upstream commit. `sync` and `verify` use the series when one exists and keep using legacy whole-file overlays otherwise, and the new `inrepo migrate <package>` command converts an overlay into a series after verifying that it reproduces the identical tree.
- b0b7a79: Resolve registry packages to immutable source commits using npm `gitHead`, matching release tags, or registry-hosted npm provenance cross-checked against the tarball digest and repository, and discover missing monorepo package directories from the pinned checkout. `inrepo add --with-deps` now gives transitive packages versioned module identities so incompatible versions can coexist, records exact graph edges in lockfile version 4, and replays each instance through sync, verify, diff, patch, and import rewiring.
- b0b7a79: Support packages rooted in monorepo subdirectories, including npm `repository.directory` discovery, explicit `--repository-directory` sources, shared repository snapshots, lockfile v3 provenance, and dependency-graph replay using published workspace dependency rewrites.
- b0b7a79: Update a vendored package by rebasing its patch series. `inrepo update <package> [--ref <ref>]` re-resolves the pinned ref, replays the committed series onto the new upstream commit in an isolated scratch repository, and only then rewrites the series (renumbered from `0001`, with each patch's original subject, author, and date preserved), the config ref, `inrepo.lock.json`, and the generated module. Patches upstream has since adopted are dropped. Conflicts stop the update with the failing patch subject and the conflicted paths, keeping the half-finished rebase under `.inrepo/updates/<package>/repo` for `inrepo update <package> --continue` or `--abort`, and leaving every committed file untouched. Packages with no patches are re-pinned and rebuilt; packages still on the legacy whole-file overlay are told to run `inrepo migrate` first.
- b0b7a79: Capture patches with a reason and review them. `inrepo patch <package> -m "reason"` now appends the current edits in `inrepo_modules/<package>` to the package's patch series as the next numbered `git format-patch` file, using the message as the patch subject; each invocation writes a new patch, and an unchanged module reports that there is nothing to capture. New packages start on the series format, while packages that still carry whole-file snapshots keep the original overlay capture. The new `inrepo diff [package] [--stat]` command renders the effective delta from the pinned upstream commit to the patched tree with git, so deletions, mode changes, symlinks, and binary files all read correctly, and lists each patch's subject, author, and date as the provenance record.
- b0b7a79: Retain integrity-pinned npm artifacts for registry dependencies and fill publish-only runtime files that are absent from immutable git checkouts. Artifact-assisted locks use version 5 and replay offline from a content-addressed cache without replacing repository source.
- b0b7a79: Vendor a package's transitive runtime dependencies with `inrepo add <package> --with-deps`. The whole closure is resolved before anything is written: each `dependencies` range from the pinned checkout is resolved to an exact published version, mapped to its repository and release tag, and recursed into, with overlapping ranges from different dependents unified onto one version and already vendored packages reused rather than re-pinned. `devDependencies` and `peerDependencies` are not followed. Every resolved package is vendored like a hand-added one — config entry, lockfile pin, generated module, empty patch surface — and the resolved tree is printed first. Scoped package names retain their npm directory layout and full graph keys. Non-overlapping ranges and unsupported dependency sources (`workspace:`, `file:`, `link:`, `catalog:`, `npm:` aliases, git or tarball URLs, dist-tags, monorepo package subdirectories, missing repository metadata, missing release tags) fail with the dependents and the reason named, before any package is vendored. The graph itself is recorded under `graph` in `inrepo.lock.json` (raising it to `lockfileVersion: 2`, which older files stay compatible with), so `inrepo sync` and `inrepo verify` replay and check it entirely offline. Plain `inrepo add` is unchanged. `inrepo update <package>` keeps a recorded graph in step with the pin it moves: the package's own version and the resolved version on every edge pointing at it are re-read from the rebuilt checkout, and a dependent whose recorded range the new version no longer satisfies is named in a warning instead of being re-resolved.

## 0.0.8

### Patch Changes

- 75bfd28: Pin dependency versions instead of using caret ranges so `bun install --frozen-lockfile` and the published package resolve identically across machines and CI.
- 75bfd28: Add Homebrew tap support. `inrepo` is now installable via `brew tap inthhq/tap && brew install inrepo` from [inthhq/homebrew-tap](https://github.com/inthhq/homebrew-tap). Each npm release auto-opens a PR there with the new tarball URL and `sha256`, gated by `brew audit --strict --online` and `brew test` before merge.

## 0.0.7

### Patch Changes

- 56e7038: Update the CLI banner artwork, generate its fixed-width terminal padding at runtime, and ask interactive init users if they want to open GitHub to star inrepo.

## 0.0.6

### Patch Changes

- b4803c9: tweaked module repos and .inrepo

## 0.0.5

### Patch Changes

- 638a874: added patch system

## 0.0.4

### Patch Changes

- a4b44cf: We have added patching system to the cli + new cli harness
