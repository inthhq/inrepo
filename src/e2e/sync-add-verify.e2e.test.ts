import { existsSync } from "node:fs";
import { mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import nodePath from "node:path";

import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "vite-plus/test";

import {
  bootstrapHostPackageJson,
  envFor,
  MODES,
  readConfig,
  readJson,
  writeConfig,
} from "../test-utils/e2e-harness.js";
import { makeLocalGitFixture } from "../test-utils/local-git-fixture.js";
import type { LocalGitFixture } from "../test-utils/local-git-fixture.js";
import { runCli } from "../test-utils/run-cli.js";
import { cleanupTmpDir, makeTmpDir } from "../test-utils/tmp-dir.js";

for (const mode of MODES) {
  describe(`CLI: sync / add / verify against a local bare git repo (e2e) [${mode}]`, () => {
    let fx: LocalGitFixture;
    let cwd: string;

    beforeAll(async () => {
      fx = await makeLocalGitFixture();
    });

    afterAll(async () => {
      await fx.cleanup();
    });

    beforeEach(async () => {
      cwd = await makeTmpDir(
        `inrepo-e2e-sync-${mode === "inrepo.json" ? "ij" : "pj"}-`
      );
      await bootstrapHostPackageJson(cwd);
    });

    afterEach(async () => {
      await cleanupTmpDir(cwd);
    });

    test("add (default) vendors module, writes lockfile, updates config, leaves package.json deps alone", async () => {
      const r = await runCli(["add", "--git", fx.url, "upstream"], {
        cwd,
        env: envFor(mode),
      });
      expect(r.exitCode).toBe(0);
      expect(r.stdout).toMatch(
        new RegExp(`Synced "upstream" @ ${fx.c2.slice(0, 7)}`, "u")
      );

      const moduleDir = nodePath.join(cwd, "inrepo_modules", "upstream");
      expect(existsSync(nodePath.join(moduleDir, "README.md"))).toBe(true);
      expect(existsSync(nodePath.join(moduleDir, "src", "index.ts"))).toBe(
        true
      );
      expect(existsSync(nodePath.join(moduleDir, ".git"))).toBe(false);

      const marker = await readJson(
        nodePath.join(moduleDir, ".inrepo-vendor.json")
      );
      expect(marker).toEqual({ commit: fx.c2, gitUrl: fx.url });

      const lock = await readJson(nodePath.join(cwd, "inrepo.lock.json"));
      // SAFETY: value was parsed or constructed by the surrounding function before this assertion.
      expect(
        (lock.modules as Record<string, { commit: string }>).upstream.commit
      ).toBe(fx.c2);

      const pkg = await readJson(nodePath.join(cwd, "package.json"));
      expect(pkg.dependencies).toBeUndefined();
      expect(pkg.devDependencies).toBeUndefined();

      const cfg = await readConfig(cwd, mode);
      expect(cfg.packages).toEqual([{ git: fx.url, name: "upstream" }]);

      // inrepo.json should not exist when config lives in package.json (and vice versa).
      const otherExists = existsSync(
        nodePath.join(
          cwd,
          mode === "inrepo.json" ? "package.json" : "inrepo.json"
        )
      );
      if (mode === "inrepo.json") {
        // package.json always exists in this suite
        expect(otherExists).toBe(true);
        const otherPkg = await readJson(nodePath.join(cwd, "package.json"));
        expect(otherPkg.inrepo).toBeUndefined();
      } else {
        expect(otherExists).toBe(false);
      }
    });

    test("add -D links devDependencies; re-adding keeps the link; --dependency moves it", async () => {
      const r1 = await runCli(["add", "-D", "--git", fx.url, "upstream"], {
        cwd,
        env: envFor(mode),
      });
      expect(r1.exitCode).toBe(0);
      let pkg = await readJson(nodePath.join(cwd, "package.json"));
      expect(pkg.devDependencies).toEqual({
        upstream: "file:inrepo_modules/upstream",
      });
      expect(pkg.dependencies).toBeUndefined();
      let cfg = await readConfig(cwd, mode);
      expect(cfg.packages).toEqual([
        { git: fx.url, name: "upstream", packageJson: "devDependencies" },
      ]);

      // No link flag: the recorded choice stays and is re-applied.
      const r2 = await runCli(["add", "--git", fx.url, "upstream"], {
        cwd,
        env: envFor(mode),
      });
      expect(r2.exitCode).toBe(0);
      pkg = await readJson(nodePath.join(cwd, "package.json"));
      expect(pkg.devDependencies).toEqual({
        upstream: "file:inrepo_modules/upstream",
      });
      cfg = await readConfig(cwd, mode);
      expect(cfg.packages).toEqual([
        { git: fx.url, name: "upstream", packageJson: "devDependencies" },
      ]);

      const r3 = await runCli(
        ["add", "--dependency", "--git", fx.url, "upstream"],
        { cwd, env: envFor(mode) }
      );
      expect(r3.exitCode).toBe(0);
      pkg = await readJson(nodePath.join(cwd, "package.json"));
      expect(pkg.dependencies).toEqual({
        upstream: "file:inrepo_modules/upstream",
      });
      expect(pkg.devDependencies).toBeUndefined();
      cfg = await readConfig(cwd, mode);
      expect(cfg.packages).toEqual([
        { git: fx.url, name: "upstream", packageJson: "dependencies" },
      ]);
    });

    test("--dev and --dev-dependency are aliases for -D", async () => {
      for (const flag of ["--dev", "--dev-dependency"]) {
        const r = await runCli(["add", flag, "--git", fx.url, "upstream"], {
          cwd,
          env: envFor(mode),
        });
        expect(r.exitCode).toBe(0);
        const pkg = await readJson(nodePath.join(cwd, "package.json"));
        expect(pkg.devDependencies).toEqual({
          upstream: "file:inrepo_modules/upstream",
        });
      }
    });

    test("sync links only opted-in packages, is idempotent, and moves buckets from config", async () => {
      await writeFile(
        nodePath.join(cwd, "package.json"),
        `${JSON.stringify(
          {
            dependencies: { "source-only": "^1.0.0" },
            devDependencies: { unrelated: "1.0.0" },
            name: "host",
            version: "0.0.0",
          },
          null,
          2
        )}\n`,
        "utf-8"
      );
      await writeConfig(cwd, mode, {
        packages: [
          { git: fx.url, name: "source-only" },
          { git: fx.url, name: "linked", packageJson: "dependencies" },
          { git: fx.url, name: "@scope/tool", packageJson: "devDependencies" },
        ],
      });

      const expected = {
        dependencies: {
          linked: "file:inrepo_modules/linked",
          "source-only": "^1.0.0",
        },
        devDependencies: {
          "@scope/tool": "file:inrepo_modules/@scope/tool",
          unrelated: "1.0.0",
        },
      };
      for (let run = 0; run < 2; run += 1) {
        const r = await runCli(["sync"], { cwd, env: envFor(mode) });
        expect(r.exitCode).toBe(0);
        const pkg = await readJson(nodePath.join(cwd, "package.json"));
        expect(pkg.dependencies).toEqual(expected.dependencies);
        expect(pkg.devDependencies).toEqual(expected.devDependencies);
      }
      expect(
        existsSync(nodePath.join(cwd, "inrepo_modules", "source-only"))
      ).toBe(true);

      await writeConfig(cwd, mode, {
        packages: [
          { git: fx.url, name: "source-only" },
          { git: fx.url, name: "linked", packageJson: "devDependencies" },
          { git: fx.url, name: "@scope/tool", packageJson: "devDependencies" },
        ],
      });
      const moved = await runCli(["sync"], { cwd, env: envFor(mode) });
      expect(moved.exitCode).toBe(0);
      const pkg = await readJson(nodePath.join(cwd, "package.json"));
      expect(pkg.dependencies).toEqual({ "source-only": "^1.0.0" });
      expect(pkg.devDependencies).toEqual({
        ...expected.devDependencies,
        linked: "file:inrepo_modules/linked",
      });
    });

    test("turning linking off leaves the existing package.json entry untouched", async () => {
      expect(
        (
          await runCli(["add", "--dependency", "--git", fx.url, "upstream"], {
            cwd,
            env: envFor(mode),
          })
        ).exitCode
      ).toBe(0);
      await writeConfig(cwd, mode, {
        packages: [{ git: fx.url, name: "upstream" }],
      });
      const r = await runCli(["sync"], { cwd, env: envFor(mode) });
      expect(r.exitCode).toBe(0);
      const pkg = await readJson(nodePath.join(cwd, "package.json"));
      expect(pkg.dependencies).toEqual({
        upstream: "file:inrepo_modules/upstream",
      });
    });

    test("an invalid package.json fails an explicit link before anything is vendored", async () => {
      const broken =
        mode === "inrepo.json"
          ? `${JSON.stringify({ dependencies: [], name: "host" })}\n`
          : `${JSON.stringify({ dependencies: [], inrepo: [], name: "host" })}\n`;
      await writeFile(nodePath.join(cwd, "package.json"), broken, "utf-8");
      if (mode === "inrepo.json") {
        await writeConfig(cwd, mode, { packages: [] });
      }

      const add = await runCli(
        ["add", "--json", "--dependency", "--git", fx.url, "upstream"],
        { cwd, env: envFor(mode) }
      );
      expect(add.exitCode).toBe(2);
      // SAFETY: --json prints exactly one envelope on stdout.
      const envelope = JSON.parse(add.stdout) as {
        ok: boolean;
        error: { code: string; message: string };
      };
      expect(envelope.ok).toBe(false);
      expect(envelope.error.code).toBe("CONFIG_INVALID");
      expect(envelope.error.message).toMatch(
        /"dependencies" must be a JSON object/u
      );
      expect(existsSync(nodePath.join(cwd, "inrepo_modules"))).toBe(false);
      expect(existsSync(nodePath.join(cwd, "inrepo.lock.json"))).toBe(false);
      expect(await readFile(nodePath.join(cwd, "package.json"), "utf-8")).toBe(
        broken
      );
    });

    test("add --ref pins to a specific commit SHA and records ref in config", async () => {
      const r = await runCli(
        ["add", "--git", fx.url, "--ref", fx.c1, "upstream"],
        {
          cwd,
          env: envFor(mode),
        }
      );
      expect(r.exitCode).toBe(0);

      const idx = await readFile(
        nodePath.join(cwd, "inrepo_modules", "upstream", "src", "index.ts"),
        "utf-8"
      );
      expect(idx).toBe("export const v = 1;\n");
      expect(
        existsSync(
          nodePath.join(cwd, "inrepo_modules", "upstream", "CHANGELOG.md")
        )
      ).toBe(false);

      const marker = await readJson(
        nodePath.join(cwd, "inrepo_modules", "upstream", ".inrepo-vendor.json")
      );
      expect(marker.commit).toBe(fx.c1);

      const cfg = await readConfig(cwd, mode);
      expect(cfg.packages).toEqual([
        { git: fx.url, name: "upstream", ref: fx.c1 },
      ]);
    });

    test("sync replays config: applies keep then exclude, idempotently re-syncs", async () => {
      await writeConfig(cwd, mode, {
        packages: [
          {
            exclude: ["/^src\\/index\\.ts$/"],
            git: fx.url,
            keep: ["src", "package.json"],
            name: "upstream",
          },
        ],
      });

      const r1 = await runCli(["sync"], { cwd, env: envFor(mode) });
      expect(r1.exitCode).toBe(0);
      expect(r1.stdout).toMatch(/Done\. 1 package\(s\) synced/u);

      const moduleDir = nodePath.join(cwd, "inrepo_modules", "upstream");
      expect(existsSync(nodePath.join(moduleDir, "package.json"))).toBe(true);
      expect(existsSync(nodePath.join(moduleDir, "src"))).toBe(true);
      expect(existsSync(nodePath.join(moduleDir, "src", "index.ts"))).toBe(
        false
      );
      expect(existsSync(nodePath.join(moduleDir, "README.md"))).toBe(false);
      expect(existsSync(nodePath.join(moduleDir, "docs"))).toBe(false);
      expect(existsSync(nodePath.join(moduleDir, "CHANGELOG.md"))).toBe(false);

      const r2 = await runCli(["sync"], { cwd, env: envFor(mode) });
      expect(r2.exitCode).toBe(0);
      expect(r2.stderr).toMatch(/Warning: replacing existing checkout/u);
      expect(existsSync(nodePath.join(moduleDir, "src", "index.ts"))).toBe(
        false
      );
    });

    test("sync uses root-level keep/exclude merged with per-package lists", async () => {
      await writeConfig(cwd, mode, {
        exclude: ["/^docs\\//"],
        keep: ["src"],
        packages: [{ git: fx.url, keep: ["package.json"], name: "upstream" }],
      });

      const r = await runCli(["sync"], { cwd, env: envFor(mode) });
      expect(r.exitCode).toBe(0);

      const moduleDir = nodePath.join(cwd, "inrepo_modules", "upstream");
      expect(existsSync(nodePath.join(moduleDir, "src", "index.ts"))).toBe(
        true
      );
      expect(existsSync(nodePath.join(moduleDir, "package.json"))).toBe(true);
      expect(existsSync(nodePath.join(moduleDir, "docs"))).toBe(false);
      expect(existsSync(nodePath.join(moduleDir, "README.md"))).toBe(false);
    });

    test("verify passes after sync, fails after vendor marker tampering, recovers after re-sync", async () => {
      await writeConfig(cwd, mode, {
        packages: [{ git: fx.url, name: "upstream" }],
      });

      expect(
        (await runCli(["sync"], { cwd, env: envFor(mode) })).exitCode
      ).toBe(0);
      const ok = await runCli(["verify"], { cwd });
      expect(ok.exitCode).toBe(0);
      expect(ok.stdout).toMatch(
        /inrepo verify: all lockfile entries match checkouts/u
      );

      await writeFile(
        nodePath.join(cwd, "inrepo_modules", "upstream", ".inrepo-vendor.json"),
        `${JSON.stringify({ commit: "b".repeat(40), gitUrl: fx.url })}\n`,
        "utf-8"
      );
      const bad = await runCli(["verify"], { cwd });
      expect(bad.exitCode).toBe(1);
      expect(bad.stderr).toMatch(
        /vendor marker commit .* does not match lock/u
      );

      expect(
        (await runCli(["sync"], { cwd, env: envFor(mode) })).exitCode
      ).toBe(0);
      expect((await runCli(["verify"], { cwd })).exitCode).toBe(0);
    });

    test("verify fails when vendor directory is missing entirely", async () => {
      await writeConfig(cwd, mode, {
        packages: [{ git: fx.url, name: "upstream" }],
      });
      expect(
        (await runCli(["sync"], { cwd, env: envFor(mode) })).exitCode
      ).toBe(0);
      await rm(nodePath.join(cwd, "inrepo_modules", "upstream"), {
        force: true,
        recursive: true,
      });

      const r = await runCli(["verify"], { cwd });
      expect(r.exitCode).toBe(1);
      expect(r.stderr).toMatch(/Missing directory for "upstream"/u);
    });

    test("add fails cleanly when --git URL is invalid", async () => {
      const r = await runCli(
        ["add", "--git", nodePath.join(cwd, "no-such-repo.git"), "upstream"],
        {
          cwd,
          env: envFor(mode),
        }
      );
      expect(r.exitCode).toBe(1);
      expect(r.stderr).toMatch(/git clone .* failed/u);

      const cfg = await readConfig(cwd, mode);
      expect(cfg.packages).toEqual([]);
    });

    test("add recovers a dangling untracked checkout by snapshotting and replacing it", async () => {
      await writeConfig(cwd, mode, { packages: [] });
      const moduleDir = nodePath.join(cwd, "inrepo_modules", "upstream");
      await mkdir(moduleDir, { recursive: true });
      await writeFile(
        nodePath.join(moduleDir, "local.txt"),
        "left behind by an interrupted add\n",
        "utf-8"
      );

      const r = await runCli(["add", "--git", fx.url, "upstream"], {
        cwd,
        env: envFor(mode),
      });
      expect(r.exitCode).toBe(0);
      expect(r.stderr).toMatch(/Saved checkout backup:/u);
      expect(existsSync(nodePath.join(moduleDir, "README.md"))).toBe(true);
      expect(existsSync(nodePath.join(moduleDir, "local.txt"))).toBe(false);

      const backupRoot = nodePath.join(cwd, ".inrepo", "backups");
      const backups = await readdir(backupRoot);
      expect(backups.length).toBe(1);
      expect(
        await readFile(
          nodePath.join(backupRoot, backups[0], "local.txt"),
          "utf-8"
        )
      ).toBe("left behind by an interrupted add\n");

      const cfg = await readConfig(cwd, mode);
      expect(cfg.packages).toEqual([{ git: fx.url, name: "upstream" }]);
    });
  });
}
