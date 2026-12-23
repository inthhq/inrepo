---
"inrepo": patch
---

Stop rejecting vendor paths and symlink targets whose names merely start with `..` (for example `..foo/bar.js`) as escaping the vendor directory. `exclude` and `keep` now refuse to delete through a symlinked directory that leads outside the vendor directory.
