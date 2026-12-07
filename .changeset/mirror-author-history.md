---
"inrepo": minor
---

Add `"history": "authors"` mode and `--since <rev>` to `inrepo mirror`. When a mirror sets `"history": "authors"`, `inrepo mirror` replays the source commit DAG onto the target branch instead of squashing into one snapshot commit. Each replayed commit keeps its author name, email, and timestamps, filters its tree through `keep` and `exclude`, omits commits that do not change any included file, and uses sanitized `Mirror <short sha>` subjects with `Inrepo-Mirror-*` trailers. Incremental runs resume automatically from the target tip's `Inrepo-Mirror-Source` trailer, while `--since <rev>` sets the starting boundary on an initial or `--overwrite` run. `--json` mirror results now include `commitCount` and, under `"history": "authors"`, a per-author `authors` summary.
