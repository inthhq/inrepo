---
"inrepo": patch
---

Rewire `require()` and `import()` calls written directly after a spread, such as `{ ...require("dep") }`, `[...require("dep")]` and `f(...require("dep"))`. The three dots of the spread were mistaken for a property access, so the specifier was neither rewritten nor reported as unresolved, and the vendored package failed with "Cannot find module" when there was no `node_modules` copy. Published CommonJS like fs-extra, hono's and drizzle-orm's cjs builds, and `@prisma/client` uses this form. Property calls such as `obj.require("a")` and `obj?.require("a")` are still left alone.
