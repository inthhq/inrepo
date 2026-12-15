---
"inrepo": patch
---

Stop rejecting vendor paths and symlink targets whose names merely start with `..` (for example `..foo/bar.js`) as escaping the vendor directory.
