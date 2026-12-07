import { execFileSync } from "node:child_process";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import nodePath from "node:path";

import { afterEach, beforeEach, describe, expect, test } from "vite-plus/test";

import { runCli } from "../test-utils/run-cli.js";
import { runGit } from "../test-utils/run-git.js";
import { cleanupTmpDir, makeTmpDir } from "../test-utils/tmp-dir.js";

const ENV = { INREPO_NONINTERACTIVE: "1" };

const writeFiles = async function writeFiles(
  root: string,
  files: Record<string, string>
): Promise<void> {
  for (const [rel, contents] of Object.entries(files)) {
    const abs = nodePath.join(root, rel);
    await mkdir(nodePath.dirname(abs), { recursive: true });
    await writeFile(abs, contents, "utf-8");
  }
};

const commitAll = async function commitAll(
  cwd: string,
  files: Record<string, string>,
  message: string
): Promise<string> {
  await writeFiles(cwd, files);
  await runGit(["add", "-A"], cwd);
  await runGit(["commit", "-q", "-m", message], cwd);
  return await runGit(["rev-parse", "HEAD"], cwd);
};

interface MirrorFields {
  directory?: string;
  exclude?: string[];
  git: string;
  history?: "authors" | "snapshot";
  keep?: string[];
}

/** Commit a new inrepo.json holding one mirror named "sdk". */
const commitMirrorConfig = async function commitMirrorConfig(
  cwd: string,
  mirror: MirrorFields,
  configDir = ""
): Promise<string> {
  return await commitAll(
    cwd,
    {
      [nodePath.posix.join(configDir, "inrepo.json")]: `${JSON.stringify({
        mirrors: [{ name: "sdk", ...mirror }],
        packages: [],
      })}\n`,
    },
    "mirror config"
  );
};

/** Paths on `branch` of the bare `target` repository. */
const targetFiles = async function targetFiles(
  target: string,
  branch = "main"
): Promise<string[]> {
  const out = await runGit([
    "--git-dir",
    target,
    "ls-tree",
    "-r",
    "--name-only",
    branch,
  ]);
  return out.split("\n").filter(Boolean);
};

describe("CLI: mirror (e2e)", () => {
  let root: string;
  let host: string;
  let target: string;

  beforeEach(async () => {
    root = await makeTmpDir("inrepo-e2e-mirror-");
    host = nodePath.join(root, "host");
    target = nodePath.join(root, "public.git");
    await runGit(["init", "--bare", "-q", "-b", "main", target]);
    await runGit(["init", "-q", "-b", "main", host]);
    await runGit(["config", "user.name", "Mirror Bot"], host);
    await runGit(["config", "user.email", "mirror@example.com"], host);
    await commitAll(
      host,
      {
        "apps/private/secret.ts": "export const secret = 1;\n",
        "inrepo.json": `${JSON.stringify({
          mirrors: [
            {
              directory: "packages/sdk",
              exclude: [
                String.raw`/\.test\.ts$/`,
                "/(^|/)__tests__$/",
                "internal",
              ],
              git: "../public.git",
              name: "sdk",
            },
          ],
          packages: [],
        })}\n`,
        "packages/sdk/README.md": "# sdk\n",
        "packages/sdk/internal/plan.md": "private plan\n",
        "packages/sdk/src/__tests__/fixture.ts": "fixture\n",
        "packages/sdk/src/index.test.ts": "test\n",
        "packages/sdk/src/index.ts": "export const v = 1;\n",
      },
      "initial"
    );
  });

  afterEach(async () => {
    await cleanupTmpDir(root);
  });

  test("publishes the directory without excluded files, then is up to date", async () => {
    const dry = await runCli(["mirror", "--dry-run"], { cwd: host, env: ENV });
    expect(dry.exitCode).toBe(0);
    expect(dry.stdout).toMatch(/2 file\(s\) selected, 3 left out/u);
    expect(dry.stdout).toMatch(/A {2}src\/index\.ts/u);
    expect(dry.stdout).toMatch(/would push/u);
    expect(await runGit(["--git-dir", target, "branch", "--list"])).toBe("");

    const first = await runCli(["mirror", "sdk"], { cwd: host, env: ENV });
    expect(first.exitCode).toBe(0);
    expect(first.stdout).toMatch(/pushed/u);
    expect(await targetFiles(target)).toEqual(["README.md", "src/index.ts"]);

    const source = await runGit(["rev-parse", "HEAD"], host);
    const message = await runGit([
      "--git-dir",
      target,
      "log",
      "-1",
      "--format=%B",
      "main",
    ]);
    expect(message).toContain(`Inrepo-Mirror-Source: ${source}`);
    expect(
      await runGit(["--git-dir", target, "log", "-1", "--format=%an", "main"])
    ).toBe("Mirror Bot");

    const again = await runCli(["mirror"], { cwd: host, env: ENV });
    expect(again.exitCode).toBe(0);
    expect(again.stdout).toMatch(/is up to date/u);
  });

  test("later runs fast-forward and propagate deletions", async () => {
    expect((await runCli(["mirror"], { cwd: host, env: ENV })).exitCode).toBe(
      0
    );
    const firstTip = await runGit(["--git-dir", target, "rev-parse", "main"]);

    await runGit(["rm", "-q", "packages/sdk/README.md"], host);
    await commitAll(
      host,
      { "packages/sdk/src/extra.ts": "export const e = 1;\n" },
      "second"
    );
    const r = await runCli(["mirror", "-m", "Release 2"], {
      cwd: host,
      env: ENV,
    });
    expect(r.exitCode).toBe(0);
    expect(await targetFiles(target)).toEqual(["src/extra.ts", "src/index.ts"]);
    expect(await runGit(["--git-dir", target, "rev-parse", "main~1"])).toBe(
      firstTip
    );
    expect(
      await runGit(["--git-dir", target, "log", "-1", "--format=%s", "main"])
    ).toBe("Release 2");
  });

  test("refuses to overwrite commits made directly on the target", async () => {
    expect((await runCli(["mirror"], { cwd: host, env: ENV })).exitCode).toBe(
      0
    );
    const clone = nodePath.join(root, "clone");
    await runGit(["clone", "-q", target, clone]);
    await commitAll(clone, { "CONTRIBUTING.md": "hi\n" }, "external fix");
    await runGit(["push", "-q", "origin", "main"], clone);

    await commitAll(host, { "packages/sdk/src/index.ts": "v2\n" }, "v2");
    const blocked = await runCli(["mirror"], { cwd: host, env: ENV });
    expect(blocked.exitCode).not.toBe(0);
    expect(blocked.stderr + blocked.stdout).toMatch(
      /was not written by inrepo mirror/u
    );

    const forced = await runCli(["mirror", "--overwrite"], {
      cwd: host,
      env: ENV,
    });
    expect(forced.exitCode).toBe(0);
    expect(await targetFiles(target)).toEqual(["README.md", "src/index.ts"]);
  });

  test("refuses to roll the target back to an older source commit", async () => {
    const older = await runGit(["rev-parse", "HEAD"], host);
    await commitAll(host, { "packages/sdk/src/index.ts": "v2\n" }, "v2");
    expect((await runCli(["mirror"], { cwd: host, env: ENV })).exitCode).toBe(
      0
    );

    const r = await runCli(["mirror", "--ref", older], {
      cwd: host,
      env: ENV,
    });
    expect(r.exitCode).not.toBe(0);
    expect(r.stderr + r.stdout).toMatch(/would roll the mirror back/u);
  });

  test("errors on an unknown mirror name or missing directory", async () => {
    const unknown = await runCli(["mirror", "nope"], { cwd: host, env: ENV });
    expect(unknown.exitCode).not.toBe(0);
    expect(unknown.stderr + unknown.stdout).toMatch(/No mirror named "nope"/u);

    await commitAll(
      host,
      {
        "inrepo.json": `${JSON.stringify({
          mirrors: [{ directory: "missing", git: target, name: "sdk" }],
        })}\n`,
      },
      "break config"
    );
    const missing = await runCli(["mirror"], { cwd: host, env: ENV });
    expect(missing.exitCode).not.toBe(0);
    expect(missing.stderr + missing.stdout).toMatch(
      /is not a committed directory/u
    );
  });

  test("ignores repository variables inherited from a git hook", async () => {
    const r = await runCli(["mirror"], {
      cwd: host,
      env: {
        ...ENV,
        GIT_DIR: nodePath.join(host, ".git"),
        GIT_INDEX_FILE: nodePath.join(host, ".git", "index"),
        GIT_WORK_TREE: host,
      },
    });
    expect(r.exitCode).toBe(0);
    expect(await targetFiles(target)).toEqual(["README.md", "src/index.ts"]);
    expect(await runGit(["status", "--porcelain"], host)).toBe("");
  });

  test("works from a config in a subdirectory and over file:// with shallow fetches", async () => {
    await commitMirrorConfig(
      host,
      {
        exclude: [String.raw`/\.test\.ts$/`, "internal"],
        git: `file://${target}`,
      },
      "packages/sdk"
    );
    const cwd = nodePath.join(host, "packages", "sdk");
    expect((await runCli(["mirror"], { cwd, env: ENV })).exitCode).toBe(0);
    await commitAll(host, { "packages/sdk/src/more.ts": "more\n" }, "more");
    expect((await runCli(["mirror"], { cwd, env: ENV })).exitCode).toBe(0);
    expect(await targetFiles(target)).toEqual([
      "README.md",
      "inrepo.json",
      "src/__tests__/fixture.ts",
      "src/index.ts",
      "src/more.ts",
    ]);
  });

  test("keep accepts ./ prefixes", async () => {
    await commitMirrorConfig(host, {
      directory: "packages/sdk",
      exclude: [String.raw`/\.test\.ts$/`],
      git: target,
      keep: ["./src/"],
    });
    expect((await runCli(["mirror"], { cwd: host, env: ENV })).exitCode).toBe(
      0
    );
    expect(await targetFiles(target)).toEqual([
      "src/__tests__/fixture.ts",
      "src/index.ts",
    ]);
  });

  test("treats a forged trailer or an amended mirror commit as target changes", async () => {
    expect((await runCli(["mirror"], { cwd: host, env: ENV })).exitCode).toBe(
      0
    );
    const clone = nodePath.join(root, "clone");
    await runGit(["clone", "-q", target, clone]);
    await writeFiles(clone, { "HOTFIX.md": "fix\n" });
    await runGit(["add", "-A"], clone);
    await runGit(["commit", "-q", "--amend", "--no-edit"], clone);
    await runGit(["push", "-q", "-f", "origin", "main"], clone);
    await commitAll(host, { "packages/sdk/src/index.ts": "v2\n" }, "v2");

    const amended = await runCli(["mirror"], { cwd: host, env: ENV });
    expect(amended.exitCode).not.toBe(0);
    expect(amended.stderr + amended.stdout).toMatch(
      /was changed after it was/u
    );

    await writeFiles(clone, { "OTHER.md": "x\n" });
    await runGit(["add", "-A"], clone);
    await runGit(
      ["commit", "-q", "-m", "direct", "-m", "Inrepo-Mirror-Source: HEAD"],
      clone
    );
    await runGit(["push", "-q", "origin", "main"], clone);
    const forged = await runCli(["mirror"], { cwd: host, env: ENV });
    expect(forged.exitCode).not.toBe(0);
    expect(forged.stderr + forged.stdout).toMatch(
      /was not written by inrepo mirror/u
    );
  });

  test("refuses to publish submodules", async () => {
    const head = await runGit(["rev-parse", "HEAD"], host);
    await runGit(
      [
        "update-index",
        "--add",
        "--cacheinfo",
        `160000,${head},packages/sdk/vendor/sub`,
      ],
      host
    );
    await runGit(["commit", "-q", "-m", "add gitlink"], host);
    const r = await runCli(["mirror"], { cwd: host, env: ENV });
    expect(r.exitCode).not.toBe(0);
    expect(r.stderr + r.stdout).toMatch(
      /submodules cannot be mirrored.*packages\/sdk\/vendor\/sub|vendor\/sub/u
    );
  });

  test("keeps credentials in the target URL out of output", async () => {
    await commitMirrorConfig(host, {
      directory: "packages/sdk",
      git: "https://bot:sekrit-token@127.0.0.1:1/acme/sdk.git",
    });
    const r = await runCli(["mirror"], { cwd: host, env: ENV });
    expect(r.exitCode).not.toBe(0);
    expect(r.stderr + r.stdout).not.toContain("sekrit-token");
  });

  test("refuses a BOM-prefixed name that only looks like a kept path", async () => {
    await runGit(["rm", "-q", "packages/sdk/README.md"], host);
    await commitAll(
      host,
      { "packages/sdk/\uFEFFREADME.md": "private\n" },
      "bom name"
    );
    await commitMirrorConfig(host, {
      directory: "packages/sdk",
      git: target,
      keep: ["README.md"],
    });
    const r = await runCli(["mirror"], { cwd: host, env: ENV });
    expect(r.exitCode).not.toBe(0);
    expect(r.stderr + r.stdout).toMatch(/would publish no files/u);
  });

  test("keeps whitespace in the config directory's path", async () => {
    await commitAll(
      host,
      { " sdk/inner.ts": "spaced\n", "sdk/other.ts": "sibling\n" },
      "spaced dirs"
    );
    await commitMirrorConfig(host, { git: target }, " sdk");
    const cwd = nodePath.join(host, " sdk");
    expect((await runCli(["mirror"], { cwd, env: ENV })).exitCode).toBe(0);
    expect(await targetFiles(target)).toEqual(["inner.ts", "inrepo.json"]);
    // The next run must still recognize its own branch.
    await commitAll(host, { " sdk/more.ts": "more\n" }, "more");
    expect((await runCli(["mirror"], { cwd, env: ENV })).exitCode).toBe(0);
    expect(await targetFiles(target)).toContain("more.ts");
  });

  test("resolves a plain relative target path against the config directory", async () => {
    await runGit([
      "init",
      "--bare",
      "-q",
      "-b",
      "main",
      nodePath.join(host, "remotes", "sdk.git"),
    ]);
    await commitMirrorConfig(host, {
      directory: "packages/sdk",
      git: "remotes/sdk.git",
    });
    expect((await runCli(["mirror"], { cwd: host, env: ENV })).exitCode).toBe(
      0
    );
    expect(
      await targetFiles(nodePath.join(host, "remotes", "sdk.git"))
    ).toContain("src/index.ts");
  });

  test("honors git settings passed through GIT_CONFIG_* variables", async () => {
    await commitMirrorConfig(host, {
      directory: "packages/sdk",
      git: `file://${target}`,
    });
    const r = await runCli(["mirror"], {
      cwd: host,
      env: {
        ...ENV,
        GIT_CONFIG_COUNT: "1",
        GIT_CONFIG_KEY_0: "protocol.file.allow",
        GIT_CONFIG_VALUE_0: "never",
      },
    });
    expect(r.exitCode).not.toBe(0);
    expect(await runGit(["--git-dir", target, "branch", "--list"])).toBe("");
  });

  test("does not advertise private commits while fetching the target", async () => {
    expect((await runCli(["mirror"], { cwd: host, env: ENV })).exitCode).toBe(
      0
    );
    await runGit(["checkout", "-q", "-b", "private-work"], host);
    const privateTip = await commitAll(
      host,
      { "apps/private/next.ts": "unreleased\n" },
      "private work"
    );
    await runGit(["checkout", "-q", "main"], host);
    await commitAll(host, { "packages/sdk/src/index.ts": "v2\n" }, "v2");

    const trace = nodePath.join(root, "packet-trace.txt");
    await commitMirrorConfig(host, {
      directory: "packages/sdk",
      git: `file://${target}`,
    });
    const r = await runCli(["mirror", "--overwrite"], {
      cwd: host,
      env: { ...ENV, GIT_TRACE_PACKET: trace },
    });
    expect(r.exitCode).toBe(0);
    const packets = await readFile(trace, "utf-8");
    expect(packets).toMatch(/fetch/u);
    expect(packets).not.toContain(privateTip);
    expect(packets).not.toMatch(/fetch> have /u);
  });

  test("refuses paths that are not valid UTF-8", async () => {
    const blob = await runGit(
      ["hash-object", "-w", "packages/sdk/README.md"],
      host
    );
    // Raw bytes on stdin: the path's 0xFF byte cannot pass through a JS string argument.
    execFileSync("git", ["update-index", "-z", "--index-info"], {
      cwd: host,
      input: Buffer.concat([
        Buffer.from(`100644 blob ${blob}\tpackages/sdk/name`),
        Buffer.from([0xff, 0]),
      ]),
    });
    await runGit(["commit", "-q", "-m", "raw name"], host);
    const r = await runCli(["mirror"], { cwd: host, env: ENV });
    expect(r.exitCode).not.toBe(0);
    expect(r.stderr + r.stdout).toMatch(/not valid UTF-8/u);
  });

  test("refuses filters that do not match the published commit's config", async () => {
    const config = nodePath.join(host, "inrepo.json");
    const committed = await readFile(config, "utf-8");
    await writeFile(config, committed.replace(',"internal"', ""), "utf-8");
    const dirty = await runCli(["mirror"], { cwd: host, env: ENV });
    expect(dirty.exitCode).not.toBe(0);
    expect(dirty.stderr + dirty.stdout).toMatch(
      /does not match the one committed/u
    );
    await writeFile(config, committed, "utf-8");

    await runGit(["checkout", "-q", "-b", "spec-move"], host);
    await commitMirrorConfig(host, {
      directory: "packages/sdk",
      exclude: ["spec"],
      git: "../public.git",
    });
    await runGit(["checkout", "-q", "main"], host);
    const other = await runCli(["mirror", "--ref", "spec-move"], {
      cwd: host,
      env: ENV,
    });
    expect(other.exitCode).not.toBe(0);
    expect(other.stderr + other.stdout).toMatch(
      /does not match the one committed/u
    );
    expect(await runGit(["--git-dir", target, "branch", "--list"])).toBe("");
  });

  test("refuses when a push URL rewrite points away from the checked target", async () => {
    const elsewhere = nodePath.join(root, "elsewhere.git");
    await runGit(["init", "--bare", "-q", "-b", "main", elsewhere]);
    const r = await runCli(["mirror"], {
      cwd: host,
      env: {
        ...ENV,
        GIT_CONFIG_COUNT: "1",
        GIT_CONFIG_KEY_0: `url.${elsewhere}.pushInsteadOf`,
        // The configured "../public.git", as git receives it.
        GIT_CONFIG_VALUE_0: `${host}${nodePath.sep}../public.git`,
      },
    });
    expect(r.exitCode).not.toBe(0);
    expect(r.stderr + r.stdout).toMatch(
      /different or multiple repositories for fetch/u
    );
    expect(await runGit(["--git-dir", elsewhere, "branch", "--list"])).toBe("");
  });

  test("refuses a looser package.json config when the committed inrepo.json is deleted", async () => {
    await writeFile(
      nodePath.join(host, "package.json"),
      `${JSON.stringify({
        inrepo: {
          mirrors: [
            { directory: "packages/sdk", git: "../public.git", name: "sdk" },
          ],
          packages: [],
        },
        name: "host",
      })}\n`,
      "utf-8"
    );
    await runGit(["add", "package.json"], host);
    await runGit(["commit", "-q", "-m", "stale package.json config"], host);
    // Deleted on disk only: the commit still has the stricter inrepo.json.
    await rm(nodePath.join(host, "inrepo.json"));

    const r = await runCli(["mirror"], { cwd: host, env: ENV });
    expect(r.exitCode).not.toBe(0);
    expect(r.stderr + r.stdout).toMatch(/does not match the one committed/u);
    expect(await runGit(["--git-dir", target, "branch", "--list"])).toBe("");
  });

  test("sees config edits hidden by skip-worktree", async () => {
    await runGit(["update-index", "--skip-worktree", "inrepo.json"], host);
    const config = nodePath.join(host, "inrepo.json");
    const committed = await readFile(config, "utf-8");
    await writeFile(config, committed.replace(',"internal"', ""), "utf-8");
    const r = await runCli(["mirror"], { cwd: host, env: ENV });
    expect(r.exitCode).not.toBe(0);
    expect(r.stderr + r.stdout).toMatch(/does not match the one committed/u);
  });

  test("pushes only through the checked remote, whatever global remote config says", async () => {
    const elsewhere = nodePath.join(root, "elsewhere.git");
    await runGit(["init", "--bare", "-q", "-b", "main", elsewhere]);
    const r = await runCli(["mirror"], {
      cwd: host,
      env: {
        ...ENV,
        GIT_CONFIG_COUNT: "1",
        GIT_CONFIG_KEY_0: "remote.inrepo-target.pushurl",
        GIT_CONFIG_VALUE_0: elsewhere,
      },
    });
    expect(r.exitCode).not.toBe(0);
    expect(await runGit(["--git-dir", elsewhere, "branch", "--list"])).toBe("");
    expect(await runGit(["--git-dir", target, "branch", "--list"])).toBe("");
  });

  test("ignores git replace objects when reading the source", async () => {
    const config = nodePath.join(host, "inrepo.json");
    const committed = await readFile(config, "utf-8");
    const looser = committed.replace(',"internal"', "");
    await writeFile(config, looser, "utf-8");
    const looserBlob = await runGit(["hash-object", "-w", "inrepo.json"], host);
    const committedBlob = await runGit(["rev-parse", "HEAD:inrepo.json"], host);
    await runGit(["replace", committedBlob, looserBlob], host);

    const r = await runCli(["mirror"], { cwd: host, env: ENV });
    expect(r.exitCode).not.toBe(0);
    expect(r.stderr + r.stdout).toMatch(/does not match the one committed/u);
    expect(await runGit(["--git-dir", target, "branch", "--list"])).toBe("");
  });

  test("refuses to replace a branch written by a different mirror", async () => {
    expect((await runCli(["mirror"], { cwd: host, env: ENV })).exitCode).toBe(
      0
    );
    await commitMirrorConfig(host, {
      directory: "packages/sdk",
      git: `file://${target}`,
    });
    const renamed = (
      await readFile(nodePath.join(host, "inrepo.json"), "utf-8")
    ).replace('"name":"sdk"', '"name":"other"');
    await commitAll(host, { "inrepo.json": renamed }, "second mirror");
    const r = await runCli(["mirror"], { cwd: host, env: ENV });
    expect(r.exitCode).not.toBe(0);
    expect(r.stderr + r.stdout).toMatch(
      /last written by mirror "sdk@[0-9a-f]{12}"/u
    );
    expect(await targetFiles(target)).toEqual(["README.md", "src/index.ts"]);
  });

  test("tells apart same-named mirrors in different config directories", async () => {
    expect((await runCli(["mirror"], { cwd: host, env: ENV })).exitCode).toBe(
      0
    );
    await commitMirrorConfig(host, { git: `file://${target}` }, "packages/sdk");
    await commitAll(host, { "packages/sdk/src/index.ts": "v2\n" }, "v2");
    const r = await runCli(["mirror"], {
      cwd: nodePath.join(host, "packages", "sdk"),
      env: ENV,
    });
    expect(r.exitCode).not.toBe(0);
    expect(r.stderr + r.stdout).toMatch(
      /last written by mirror "sdk@[0-9a-f]{12}", not this one \("sdk@[0-9a-f]{12}"\)/u
    );
    expect(await targetFiles(target)).toEqual(["README.md", "src/index.ts"]);
  });

  test("treats mixed-case repeated trailers as not written by inrepo", async () => {
    expect((await runCli(["mirror"], { cwd: host, env: ENV })).exitCode).toBe(
      0
    );
    const clone = nodePath.join(root, "clone");
    await runGit(["clone", "-q", target, clone]);
    const message = await runGit(["log", "-1", "--format=%B"], clone);
    const name = /Inrepo-Mirror-Name: (?<value>\S+)/u.exec(message)?.groups
      ?.value;
    // Same tree, so only the repeated trailer can make the run refuse.
    await runGit(
      [
        "commit",
        "-q",
        "--amend",
        "-m",
        `${message}\ninrepo-mirror-name: ${name}`,
      ],
      clone
    );
    await runGit(["push", "-q", "-f", "origin", "main"], clone);
    await commitAll(host, { "packages/sdk/src/index.ts": "v2\n" }, "v2");
    const r = await runCli(["mirror"], { cwd: host, env: ENV });
    expect(r.exitCode).not.toBe(0);
    expect(r.stderr + r.stdout).toMatch(/was not written by inrepo mirror/u);
  });

  test('history: "authors" preserves per-commit authors, dates, and merges while filtering every commit', async () => {
    const commitAs = async (
      files: Record<string, string>,
      message: string,
      authorName: string,
      authorEmail: string,
      authorDate: string
    ): Promise<string> => {
      await writeFiles(host, files);
      await runGit(["add", "-A"], host);
      await runGit(
        [
          "commit",
          "-q",
          `--author=${authorName} <${authorEmail}>`,
          "--date",
          authorDate,
          "-m",
          message,
        ],
        host
      );
      return await runGit(["rev-parse", "HEAD"], host);
    };

    const aliceCommit = await commitAs(
      {
        "packages/sdk/src/alice.test.ts": "secret test\n",
        "packages/sdk/src/alice.ts": "export const alice = 1;\n",
      },
      "private alice feature (#999)",
      "Alice",
      "alice@example.com",
      "2026-01-02T10:00:00Z"
    );
    // Test-only commit should be skipped in the replayed history.
    await commitAs(
      { "packages/sdk/src/only.test.ts": "test only\n" },
      "private test-only tweak",
      "TestOnly",
      "testonly@example.com",
      "2026-01-03T10:00:00Z"
    );
    // Feature branch by Bob merged back into main.
    await runGit(["checkout", "-q", "-b", "bob-feature", aliceCommit], host);
    await commitAs(
      { "packages/sdk/src/bob.ts": "export const bob = 1;\n" },
      "private bob branch commit",
      "Bob",
      "bob@example.com",
      "2026-01-04T10:00:00Z"
    );
    await runGit(["checkout", "-q", "main"], host);
    await runGit(
      ["merge", "-q", "--no-ff", "--no-commit", "bob-feature"],
      host
    );
    await runGit(
      [
        "commit",
        "-q",
        "--author=Alice <alice@example.com>",
        "--date",
        "2026-01-05T10:00:00Z",
        "-m",
        "Merge private PR #1001",
      ],
      host
    );

    await commitMirrorConfig(host, {
      directory: "packages/sdk",
      exclude: [String.raw`/\.test\.ts$/`, "/(^|/)__tests__$/", "internal"],
      git: "../public.git",
      history: "authors",
    });

    const first = await runCli(["mirror"], { cwd: host, env: ENV });
    expect(first.exitCode).toBe(0);

    // Every historical commit on target has only filtered files, no private
    // messages, and committer matching the original author (no mirror bot).
    const logRaw = await runGit([
      "--git-dir",
      target,
      "log",
      "--format=%H|%an|%ae|%cn|%ce|%s",
      "main",
    ]);
    const commits = logRaw.split("\n").filter(Boolean);
    const authors = commits.map((line) => line.split("|")[1]);
    expect(authors).toContain("Alice");
    expect(authors).toContain("Bob");
    expect(authors).not.toContain("TestOnly");
    for (const line of commits) {
      const parts = line.split("|");
      const sha = parts[0] ?? "";
      const authorName = parts[1] ?? "";
      const authorEmail = parts[2] ?? "";
      const committerName = parts[3] ?? "";
      const committerEmail = parts[4] ?? "";
      const subject = parts[5] ?? "";
      expect(committerName).toBe(authorName);
      expect(committerEmail).toBe(authorEmail);
      expect(subject).toMatch(/^Mirror [0-9a-f]{7}$/u);
      expect(subject).not.toContain("private");
      const files = await targetFiles(target, sha);
      expect(files.some((f) => f.endsWith(".test.ts"))).toBe(false);
      expect(files.some((f) => f.startsWith("internal/"))).toBe(false);
    }

    // Incremental run replays only new commits without duplicating earlier ones.
    const countBefore = commits.length;
    await commitAs(
      { "packages/sdk/src/carol.ts": "export const carol = 1;\n" },
      "private carol change",
      "Carol",
      "carol@example.com",
      "2026-01-06T10:00:00Z"
    );
    const second = await runCli(["mirror"], { cwd: host, env: ENV });
    expect(second.exitCode).toBe(0);
    const logAfter = (
      await runGit(["--git-dir", target, "log", "--format=%an", "main"])
    )
      .split("\n")
      .filter(Boolean);
    expect(logAfter.length).toBe(countBefore + 1);
    expect(logAfter[0]).toBe("Carol");

    // Re-running with nothing changed is up to date.
    const third = await runCli(["mirror"], { cwd: host, env: ENV });
    expect(third.exitCode).toBe(0);
    expect(third.stdout + third.stderr).toMatch(/up to date/u);
  });

  test('history: "authors" supports --overwrite --since on a diverged target and rejects invalid --since', async () => {
    const baseSha = await runGit(["rev-parse", "HEAD"], host);

    // Seed target with an unrelated existing commit (simulating a diverged public repo).
    const clone = nodePath.join(root, "seed");
    await runGit(["init", "-q", "-b", "main", clone]);
    await writeFiles(clone, { "README.md": "# old public\n" });
    await runGit(["add", "-A"], clone);
    await runGit(
      [
        "commit",
        "-q",
        "--author=External <ext@example.com>",
        "-m",
        "external tip",
      ],
      clone
    );
    await runGit(["remote", "add", "origin", target], clone);
    await runGit(["push", "-q", "origin", "main"], clone);

    // Snapshot mirror rejects --since.
    const badSnapshot = await runCli(
      ["mirror", "--overwrite", "--since", baseSha],
      { cwd: host, env: ENV }
    );
    expect(badSnapshot.exitCode).not.toBe(0);
    expect(badSnapshot.stderr + badSnapshot.stdout).toMatch(
      /history.*authors/u
    );

    // Add commits by two authors after baseSha, then switch to history: "authors".
    await writeFiles(host, {
      "packages/sdk/src/a.ts": "export const a = 1;\n",
    });
    await runGit(["add", "-A"], host);
    await runGit(
      ["commit", "-q", "--author=Alice <alice@example.com>", "-m", "a"],
      host
    );
    await writeFiles(host, {
      "packages/sdk/src/b.ts": "export const b = 2;\n",
    });
    await runGit(["add", "-A"], host);
    await runGit(
      ["commit", "-q", "--author=Bob <bob@example.com>", "-m", "b"],
      host
    );
    await commitMirrorConfig(host, {
      directory: "packages/sdk",
      exclude: [String.raw`/\.test\.ts$/`, "/(^|/)__tests__$/", "internal"],
      git: "../public.git",
      history: "authors",
    });

    const r = await runCli(["mirror", "--overwrite", "--since", baseSha], {
      cwd: host,
      env: ENV,
    });
    expect(r.exitCode).toBe(0);

    const authors = (
      await runGit(["--git-dir", target, "log", "--format=%an", "main"])
    )
      .split("\n")
      .filter(Boolean);
    // Original target tip ("External") plus only Bob and Alice (not Mirror Bot's pre-base commit).
    expect(authors).toEqual(["Bob", "Alice", "External"]);

    // Subsequent incremental run rejects --since without --overwrite.
    await writeFiles(host, {
      "packages/sdk/src/c.ts": "export const c = 3;\n",
    });
    await runGit(["add", "-A"], host);
    await runGit(["commit", "-q", "-m", "c"], host);
    const badIncremental = await runCli(["mirror", "--since", baseSha], {
      cwd: host,
      env: ENV,
    });
    expect(badIncremental.exitCode).not.toBe(0);
    expect(badIncremental.stderr + badIncremental.stdout).toMatch(
      /incremental mirror run without --overwrite/u
    );
  });

  test('history: "authors" replays change+revert, full tree deletion, and --since HEAD reconciliation', async () => {
    await commitMirrorConfig(host, {
      directory: "packages/sdk",
      exclude: [String.raw`/\.test\.ts$/`, "/(^|/)__tests__$/", "internal"],
      git: "../public.git",
      history: "authors",
    });

    // 1. Initial `--since HEAD` on an empty target reconciles target instead of reporting up-to-date.
    const initial = await runCli(["mirror", "--since", "HEAD"], {
      cwd: host,
      env: ENV,
    });
    expect(initial.exitCode).toBe(0);
    expect(await targetFiles(target)).toEqual(["README.md", "src/index.ts"]);

    // 2. Change + revert yields the same final tree as target tip, yet both commits replay.
    await writeFiles(host, {
      "packages/sdk/src/index.ts": "export const v = 2;\n",
    });
    await runGit(["add", "-A"], host);
    await runGit(
      ["commit", "-q", "--author=Alice <alice@example.com>", "-m", "change"],
      host
    );
    await writeFiles(host, {
      "packages/sdk/src/index.ts": "export const v = 1;\n",
    });
    await runGit(["add", "-A"], host);
    await runGit(
      ["commit", "-q", "--author=Bob <bob@example.com>", "-m", "revert"],
      host
    );
    const revertRun = await runCli(["mirror"], { cwd: host, env: ENV });
    expect(revertRun.exitCode).toBe(0);
    const authorsAfterRevert = (
      await runGit(["--git-dir", target, "log", "-2", "--format=%an", "main"])
    )
      .split("\n")
      .filter(Boolean);
    expect(authorsAfterRevert).toEqual(["Bob", "Alice"]);

    // 3. A commit that deletes every included file followed by recreation preserves the deletion commit.
    await rm(nodePath.join(host, "packages/sdk/README.md"));
    await rm(nodePath.join(host, "packages/sdk/src/index.ts"));
    await runGit(["add", "-A"], host);
    await runGit(
      [
        "commit",
        "-q",
        "--author=Deleter <del@example.com>",
        "-m",
        "delete all included",
      ],
      host
    );
    await writeFiles(host, {
      "packages/sdk/src/reborn.ts": "export const reborn = true;\n",
    });
    await runGit(["add", "-A"], host);
    await runGit(
      ["commit", "-q", "--author=Carol <carol@example.com>", "-m", "recreate"],
      host
    );
    const deleteRun = await runCli(["mirror"], { cwd: host, env: ENV });
    expect(deleteRun.exitCode).toBe(0);
    const recentLog = (
      await runGit([
        "--git-dir",
        target,
        "log",
        "-2",
        "--format=%H|%an",
        "main",
      ])
    )
      .split("\n")
      .filter(Boolean);
    expect(recentLog.map((l) => l.split("|")[1])).toEqual(["Carol", "Deleter"]);
    const deleteSha = recentLog[1]?.split("|")[0] ?? "";
    expect(await targetFiles(target, deleteSha)).toEqual([]);
    expect(await targetFiles(target)).toEqual(["src/reborn.ts"]);
  });
});
