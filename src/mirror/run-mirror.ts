import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import nodePath from "node:path";
import { isDeepStrictEqual } from "node:util";

import { InrepoError, isInrepoError } from "../cli/errors.js";
import type { InrepoErrorOptions } from "../cli/errors.js";
import { mirrorsFromConfigText } from "../config/load-config.js";
import { asUpstreamGitError } from "../git/clone-package.js";
import { runGitCapture } from "../git/run-git-capture.js";
import { runGitBytes, runGitInput } from "../git/run-git-input.js";
import { runGit } from "../git/run-git.js";
import type { JsonObject } from "../json/unknown.js";
import type { InrepoMirror } from "../types/inrepo-mirror.js";
import { replayAuthorHistory, resolveReplayBase } from "./replay-history.js";
import type { MirrorAuthorCount } from "./replay-history.js";
import { resolveTargetUrl } from "./resolve-target-url.js";
import { selectMirrorPaths } from "./select-mirror-paths.js";

/** Scratch remote used for every target operation, so the checked URL is the pushed URL. */
const TARGET_REMOTE = "inrepo-target";

/** Trailer on every mirror commit naming the source commit it was built from. */
export const MIRROR_SOURCE_TRAILER = "Inrepo-Mirror-Source";
/** Trailer on every mirror commit naming the tree inrepo wrote, to detect later edits. */
export const MIRROR_TREE_TRAILER = "Inrepo-Mirror-Tree";
/** Trailer naming the mirror that wrote a commit, so two mirrors never share a branch. */
export const MIRROR_NAME_TRAILER = "Inrepo-Mirror-Name";

/** Variables that point git at a specific repository, index, or object store. */
const FALLBACK_LOCAL_ENV_VARS = [
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_COMMON_DIR",
  "GIT_DIR",
  "GIT_GRAFT_FILE",
  "GIT_IMPLICIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_NAMESPACE",
  "GIT_NO_REPLACE_OBJECTS",
  "GIT_OBJECT_DIRECTORY",
  "GIT_PREFIX",
  "GIT_REPLACE_REF_BASE",
  "GIT_SHALLOW_FILE",
  "GIT_WORK_TREE",
];

export interface MirrorOptions {
  /** Source revision to publish. Defaults to `HEAD`. */
  ref: string;
  /** Build and report the commit without pushing it. */
  dryRun: boolean;
  /** Publish even if the target has changes inrepo did not make, or is ahead of `ref`. */
  overwrite: boolean;
  /** Subject line for the mirror commit. */
  message?: string;
  /** Source revision to start replaying history after (for `history: "authors"`). */
  since?: string;
}

export interface MirrorChange {
  status: string;
  path: string;
}

export interface MirrorResult {
  sourceCommit: string;
  includedCount: number;
  excludedCount: number;
  /** Target branch tip before this run, or null when the branch is new. */
  previousTip: string | null;
  /** True when the target already holds exactly this content. */
  upToDate: boolean;
  /** Mirror tip commit built by this run; null when up to date. */
  commit: string | null;
  /** Number of commits built (0 when up to date, 1 for snapshot, >=1 for authors). */
  commitCount: number;
  /** Per-author commit counts when `history: "authors"` replays commits. */
  authors?: MirrorAuthorCount[];
  /** True when the commit was pushed (false on a dry run). */
  pushed: boolean;
  changes: MirrorChange[];
}

interface TreeEntry {
  mode: string;
  type: string;
  oid: string;
  path: string;
  /** False when the path's bytes are not valid UTF-8. */
  validPath: boolean;
}

interface Scratch {
  dir: string;
  env: NodeJS.ProcessEnv;
}

const short = (sha: string): string => sha.slice(0, 7);

/** Hide `user:token@` credentials embedded in URLs. */
export const redactCredentials = function redactCredentials(
  text: string
): string {
  return text.replaceAll(
    /(?<scheme>\b[a-z][\d+.a-z-]*:\/\/)[^\s/]+@/giu,
    "$<scheme>***@"
  );
};

/**
 * Environment for git reads of the source repository. Replacement objects
 * (`git replace`) are ignored so the published tree and the config that
 * filters it are exactly what the source commit records.
 */
const hostEnv = function hostEnv(): NodeJS.ProcessEnv {
  return { ...process.env, GIT_NO_REPLACE_OBJECTS: "1" };
};

const tryCapture = async function tryCapture(
  args: string[],
  cwd: string
): Promise<string | null> {
  try {
    return await runGitCapture(args, { cwd, env: hostEnv() });
  } catch {
    return null;
  }
};

const resolveSourceTree = async function resolveSourceTree(
  cwd: string,
  mirror: InrepoMirror,
  ref: string
): Promise<{
  identity: string;
  relDir: string;
  sourceCommit: string;
  tree: string;
}> {
  let prefix: string;
  try {
    // Keep path whitespace: strip only git's terminating newline.
    prefix = (
      await runGitCapture(["rev-parse", "--show-prefix"], {
        cwd,
        env: hostEnv(),
        trim: false,
      })
    ).replace(/\n$/u, "");
  } catch {
    throw new InrepoError(
      "USAGE",
      "inrepo mirror must run inside a git repository"
    );
  }
  const sourceCommit = await tryCapture(
    ["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`],
    cwd
  );
  if (sourceCommit == null) {
    throw new InrepoError(
      "USAGE",
      `Cannot resolve ${JSON.stringify(ref)} to a commit`,
      { details: { ref } }
    );
  }
  const relDir = nodePath.posix
    .join(prefix, mirror.directory ?? "")
    .replace(/\/+$/u, "");
  const normalizedRelDir = relDir === "." ? "" : relDir;
  const spec =
    normalizedRelDir === ""
      ? `${sourceCommit}^{tree}`
      : `${sourceCommit}:${normalizedRelDir}`;
  const tree = await tryCapture(
    ["rev-parse", "--verify", "--end-of-options", spec],
    cwd
  );
  const type =
    tree == null ? null : await tryCapture(["cat-file", "-t", tree], cwd);
  if (tree == null || type !== "tree") {
    throw new InrepoError(
      "CONFIG_INVALID",
      `Mirror "${mirror.name}": directory ${JSON.stringify(mirror.directory ?? ".")} is not a committed directory at ${short(sourceCommit)}`,
      {
        details: {
          directory: mirror.directory ?? ".",
          mirror: mirror.name,
          sourceCommit,
        },
      }
    );
  }
  // Unique across every config in the repository: the name plus a hash of
  // the config directory. The hash keeps the private path out of the public
  // trailer and survives whitespace or line breaks in directory names.
  const configDir = prefix.replace(/\/+$/u, "") || ".";
  const dirHash = createHash("sha256")
    .update(configDir, "utf-8")
    .digest("hex")
    .slice(0, 12);
  return {
    identity: `${mirror.name}@${dirHash}`,
    relDir: normalizedRelDir,
    sourceCommit,
    tree,
  };
};

// ignoreBOM: a leading U+FEFF is part of the file name, not an encoding marker.
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const lossyUtf8 = new TextDecoder("utf-8", { ignoreBOM: true });

/** Every entry under `tree`, read as bytes so non-UTF-8 names are detected. */
const listTree = async function listTree(
  cwd: string,
  tree: string
): Promise<TreeEntry[]> {
  // --full-tree: list `tree` itself, not the subdirectory matching cwd.
  const raw = await runGitBytes(["ls-tree", "-r", "-z", "--full-tree", tree], {
    cwd,
    env: hostEnv(),
  });
  const entries: TreeEntry[] = [];
  let start = 0;
  while (start < raw.length) {
    let end = raw.indexOf(0, start);
    if (end === -1) {
      end = raw.length;
    }
    const record = raw.subarray(start, end);
    start = end + 1;
    const tab = record.indexOf(9);
    if (tab === -1) {
      continue;
    }
    const [mode = "", type = "", oid = ""] = record
      .subarray(0, tab)
      .toString("ascii")
      .split(" ");
    const pathBytes = record.subarray(tab + 1);
    let path: string;
    let validPath = true;
    try {
      path = utf8.decode(pathBytes);
    } catch {
      path = lossyUtf8.decode(pathBytes);
      validPath = false;
    }
    entries.push({ mode, oid, path, type, validPath });
  }
  return entries;
};

/** Refuse entries that cannot be published exactly as committed. */
const assertPublishable = function assertPublishable(
  mirror: InrepoMirror,
  entries: TreeEntry[]
): void {
  const invalid = entries.filter((e) => !e.validPath).map((e) => e.path);
  if (invalid.length > 0) {
    throw new InrepoError(
      "CONFIG_INVALID",
      `Mirror "${mirror.name}": these paths are not valid UTF-8, so they cannot be filtered safely; rename them or exclude a parent directory: ${invalid.join(", ")}`,
      { details: { mirror: mirror.name, paths: invalid } }
    );
  }
  const gitlinks = entries
    .filter((e) => e.type === "commit")
    .map((e) => e.path);
  if (gitlinks.length > 0) {
    throw new InrepoError(
      "CONFIG_INVALID",
      `Mirror "${mirror.name}": submodules cannot be mirrored (their .gitmodules entry stays behind); exclude them: ${gitlinks.join(", ")}`,
      { details: { mirror: mirror.name, paths: gitlinks } }
    );
  }
};

/** Git environment for the scratch repository, isolated from the caller's repository variables. */
const isolatedEnv = async function isolatedEnv(
  dir: string
): Promise<NodeJS.ProcessEnv> {
  const listed = await runGitCapture(["rev-parse", "--local-env-vars"], {
    cwd: dir,
  }).catch(() => "");
  const strip = new Set([...FALLBACK_LOCAL_ENV_VARS, ...listed.split("\n")]);
  // GIT_CONFIG_* carry settings (credentials, transport policy), not repository locations.
  const env: NodeJS.ProcessEnv = Object.fromEntries(
    Object.entries(process.env).filter(
      ([name]) => name.startsWith("GIT_CONFIG") || !strip.has(name)
    )
  );
  env.GIT_TERMINAL_PROMPT = "0";
  return env;
};

/** Build a scratch repository that borrows the host's objects via alternates. */
const initScratchRepo = async function initScratchRepo(
  cwd: string,
  dir: string
): Promise<Scratch> {
  const objects = await runGitCapture(["rev-parse", "--git-path", "objects"], {
    cwd,
    env: hostEnv(),
  });
  const objectFormat = await runGitCapture(
    ["rev-parse", "--show-object-format"],
    { cwd, env: hostEnv() }
  );
  const baseEnv = await isolatedEnv(dir);
  await runGit(["init", "-q", `--object-format=${objectFormat}`, dir], {
    env: baseEnv,
  });
  const gitDir = nodePath.join(dir, ".git");
  await writeFile(
    nodePath.join(gitDir, "objects", "info", "alternates"),
    `${nodePath.resolve(cwd, objects)}\n`,
    "utf-8"
  );
  return {
    dir,
    env: {
      ...baseEnv,
      GIT_DIR: gitDir,
      GIT_INDEX_FILE: nodePath.join(gitDir, "index"),
    },
  };
};

const scratchCapture = async function scratchCapture(
  scratch: Scratch,
  args: string[],
  trim = true
): Promise<string> {
  return await runGitCapture(args, {
    cwd: scratch.dir,
    env: scratch.env,
    trim,
  });
};

/**
 * Add the target as a scratch remote and use it for every target operation.
 * `url.*.pushInsteadOf` or a pushurl in global config could otherwise send
 * the push somewhere other than the repository inrepo fetched and checked.
 */
const addTargetRemote = async function addTargetRemote(
  scratch: Scratch,
  url: string
): Promise<void> {
  await runGit(["remote", "add", TARGET_REMOTE, url], {
    cwd: scratch.dir,
    env: scratch.env,
  });
  // Raw output, not split on newlines: a path may itself contain one. A
  // direction has exactly one URL when --all prints the same as without it.
  const getUrl = async (push: boolean, all: boolean): Promise<string> =>
    await scratchCapture(
      scratch,
      [
        "remote",
        "get-url",
        ...(all ? ["--all"] : []),
        ...(push ? ["--push"] : []),
        TARGET_REMOTE,
      ],
      false
    );
  const fetchUrl = await getUrl(false, false);
  const pushUrl = await getUrl(true, false);
  const single =
    fetchUrl === (await getUrl(false, true)) &&
    pushUrl === (await getUrl(true, true));
  if (!single || fetchUrl !== pushUrl) {
    throw new InrepoError(
      "CONFIG_INVALID",
      `git resolves the mirror target to different or multiple repositories for fetch (${fetchUrl.trim()}) and push (${pushUrl.trim()}), ` +
        "so inrepo cannot check the repository it would publish to. Remove the url.*.pushInsteadOf rule or point the mirror at the push URL.",
      { details: { fetchUrl: fetchUrl.trim(), pushUrl: pushUrl.trim() } }
    );
  }
};

const readTargetTip = async function readTargetTip(
  scratch: Scratch,
  ref: string
): Promise<string | null> {
  const listing = await scratchCapture(scratch, [
    "ls-remote",
    TARGET_REMOTE,
    ref,
  ]);
  const line = listing.split("\n").find((l) => l.endsWith(`\t${ref}`));
  if (!line) {
    return null;
  }
  // Send no "have" lines: the borrowed host objects would otherwise advertise
  // private commit IDs to the target during negotiation.
  await runGit(
    [
      "-c",
      "fetch.negotiationAlgorithm=noop",
      "-c",
      "core.alternateRefsCommand=true",
      "fetch",
      "-q",
      "--no-tags",
      "--depth=1",
      TARGET_REMOTE,
      ref,
    ],
    {
      cwd: scratch.dir,
      env: scratch.env,
    }
  );
  return await scratchCapture(scratch, ["rev-parse", "FETCH_HEAD"]);
};

/** The trailers inrepo wrote on `tip`, or empty values when it has none. */
const readMirrorTrailers = async function readMirrorTrailers(
  scratch: Scratch,
  tip: string
): Promise<{
  name: string | null;
  source: string | null;
  tree: string | null;
}> {
  const raw = await scratchCapture(scratch, [
    // inrepo writes "Key: value"; ignore a user's trailer.separators.
    "-c",
    "trailer.separators=:",
    "log",
    "-1",
    // Decode the message as UTF-8 whatever i18n.logOutputEncoding says.
    "--encoding=UTF-8",
    "--format=%(trailers:only,unfold)",
    tip,
  ]);
  let source: string | null = null;
  let tree: string | null = null;
  let name: string | null = null;
  const seen = new Set<string>();
  for (const line of raw.split("\n")) {
    const sep = line.indexOf(":");
    if (sep === -1) {
      continue;
    }
    // Git compares trailer keys case-insensitively.
    const key = line.slice(0, sep).trim().toLowerCase();
    const value = line.slice(sep + 1).trim();
    if (seen.has(key)) {
      // inrepo never writes a key twice, so any repeated key means another author.
      return { name: null, source: null, tree: null };
    }
    seen.add(key);
    if (key === MIRROR_SOURCE_TRAILER.toLowerCase()) {
      source = value;
    } else if (key === MIRROR_TREE_TRAILER.toLowerCase()) {
      tree = value;
    } else if (key === MIRROR_NAME_TRAILER.toLowerCase()) {
      name = value;
    }
  }
  return { name, source, tree };
};

/** Why a mirror target cannot be published to without `--overwrite`. */
export type MirrorTargetChangedReason =
  | "foreign-tip"
  | "other-mirror"
  | "rollback";

const targetChanged = function targetChanged(
  mirror: InrepoMirror,
  reason: MirrorTargetChangedReason,
  message: string,
  extra: JsonObject
): InrepoError {
  return new InrepoError("MIRROR_TARGET_CHANGED", message, {
    details: { mirror: mirror.name, reason, ...extra },
    nextCommand: `inrepo mirror ${mirror.name} --overwrite`,
  });
};

/** Refuse to publish over target changes inrepo did not make, or to roll it back. */
const assertSafeToPublish = async function assertSafeToPublish(
  cwd: string,
  scratch: Scratch,
  mirror: InrepoMirror,
  tip: string,
  tipTree: string,
  sourceCommit: string,
  identity: string
): Promise<void> {
  const target = `${mirror.git} (${mirror.branch})`;
  const trailers = await readMirrorTrailers(scratch, tip);
  const oid = new RegExp(`^[0-9a-f]{${sourceCommit.length}}$`, "u");
  const previousSource =
    trailers.source != null && oid.test(trailers.source)
      ? trailers.source
      : null;
  if (previousSource == null || trailers.tree !== tipTree) {
    throw targetChanged(
      mirror,
      "foreign-tip",
      `Mirror "${mirror.name}": the tip of ${target}, ${short(tip)}, was not written by inrepo mirror, or was changed after it was. ` +
        "Port any changes made there into this repository, then rerun with --overwrite to replace them.",
      { tip }
    );
  }
  // Checked at the target, so no spelling or URL rewrite of `git` can let two
  // mirrors take turns replacing each other's files on one branch.
  if (trailers.name !== identity) {
    throw targetChanged(
      mirror,
      "other-mirror",
      `Mirror "${mirror.name}": ${target} was last written by mirror ${JSON.stringify(trailers.name)}, not this one (${JSON.stringify(identity)}). ` +
        "Two mirrors cannot share a branch. If this mirror was renamed or its config moved, pass --overwrite on the next run that changes content.",
      { identity, tip, writtenBy: trailers.name ?? "" }
    );
  }
  const known = await tryCapture(
    ["cat-file", "-e", "--end-of-options", `${previousSource}^{commit}`],
    cwd
  );
  if (known == null) {
    throw new InrepoError(
      "MIRROR_HISTORY_MISSING",
      `Mirror "${mirror.name}": ${target} was last mirrored from ${short(previousSource)}, which this clone does not have. ` +
        "Fetch full history (for example, actions/checkout with fetch-depth: 0) or rerun with --overwrite.",
      { details: { mirror: mirror.name, previousSource } }
    );
  }
  const ancestor = await tryCapture(
    ["merge-base", "--is-ancestor", previousSource, sourceCommit],
    cwd
  );
  if (ancestor == null) {
    const shallow = await tryCapture(
      ["rev-parse", "--is-shallow-repository"],
      cwd
    );
    if (shallow === "true") {
      throw new InrepoError(
        "MIRROR_HISTORY_MISSING",
        `Mirror "${mirror.name}": this clone is shallow, so inrepo cannot check that ${short(sourceCommit)} descends from ${short(previousSource)}, the last mirrored commit. ` +
          "Fetch full history (for example, actions/checkout with fetch-depth: 0) or rerun with --overwrite.",
        { details: { mirror: mirror.name, previousSource } }
      );
    }
    throw targetChanged(
      mirror,
      "rollback",
      `Mirror "${mirror.name}": ${target} was last mirrored from ${short(previousSource)}, which is not an ancestor of ${short(sourceCommit)}. ` +
        "Publishing would roll the mirror back; rerun with --overwrite if that is intended.",
      { previousSource, sourceCommit }
    );
  }
};

/**
 * Commit identity: GIT_AUTHOR_* / GIT_COMMITTER_* when set, else this
 * repository's user.name / user.email. Never git's guessed OS identity.
 */
const commitEnv = async function commitEnv(
  cwd: string,
  scratch: Scratch
): Promise<NodeJS.ProcessEnv> {
  const env: NodeJS.ProcessEnv = { ...scratch.env };
  const name = await tryCapture(["config", "user.name"], cwd);
  const email = await tryCapture(["config", "user.email"], cwd);
  // Each role falls back to user.* on its own; neither copies the other's override.
  if (name) {
    env.GIT_AUTHOR_NAME ||= name;
    env.GIT_COMMITTER_NAME ||= name;
  }
  if (email) {
    env.GIT_AUTHOR_EMAIL ||= email;
    env.GIT_COMMITTER_EMAIL ||= email;
  }
  return env;
};

const listChanges = async function listChanges(
  scratch: Scratch,
  fromTree: string | null,
  toTree: string
): Promise<MirrorChange[]> {
  // A new branch diffs against the empty tree (object format agnostic).
  const base =
    fromTree ??
    (await runGitInput(["mktree"], "", {
      cwd: scratch.dir,
      env: scratch.env,
    }));
  const raw = await scratchCapture(
    scratch,
    ["diff-tree", "-r", "-z", "--name-status", base, toTree],
    false
  );
  const fields = raw.split("\0").filter(Boolean);
  const changes: MirrorChange[] = [];
  for (let i = 0; i + 1 < fields.length; i += 2) {
    changes.push({ path: fields[i + 1] ?? "", status: fields[i] ?? "" });
  }
  return changes;
};

/** Build the filtered tree in the scratch index and check it holds exactly `included`. */
const writeFilteredTree = async function writeFilteredTree(
  scratch: Scratch,
  entries: TreeEntry[],
  included: Set<string>
): Promise<string> {
  const selected = entries.filter((e) => included.has(e.path));
  const indexInfo = selected
    .map((e) => `${e.mode} ${e.type} ${e.oid}\t${e.path}\0`)
    .join("");
  await runGitInput(["update-index", "-z", "--index-info"], indexInfo, {
    cwd: scratch.dir,
    env: scratch.env,
  });
  const tree = await scratchCapture(scratch, ["write-tree"]);
  // Compare mode, type, object ID, and exact path bytes of every written entry.
  const expected = new Set(
    selected.map((e) => `${e.mode} ${e.type} ${e.oid}\t${e.path}`)
  );
  const written = (
    await runGitBytes(["ls-tree", "-r", "-z", "--full-tree", tree], {
      cwd: scratch.dir,
      env: scratch.env,
    })
  )
    .toString("utf-8")
    .split("\0")
    .filter(Boolean);
  if (
    written.length !== expected.size ||
    written.some((record) => !expected.has(record))
  ) {
    throw new Error(
      "inrepo mirror built a tree that does not match the selected files; nothing was pushed"
    );
  }
  return tree;
};

/** A failed target fetch or push, as `UPSTREAM_UNAVAILABLE`. */
const upstreamError = function upstreamError(
  error: Error,
  url: string,
  branch: string
): Error {
  return asUpstreamGitError(error, { ref: branch, url });
};

const redactJson = function redactJson(value: JsonObject): JsonObject {
  // SAFETY: redacting string contents keeps the JSON shape intact.
  return JSON.parse(redactCredentials(JSON.stringify(value))) as JsonObject;
};

/**
 * A copy of `error` with URL credentials removed from every field, and with
 * no `cause`: the original carries the unredacted git command line, and error
 * reporting or telemetry would read it.
 */
const redactedError = function redactedError(error: Error): Error {
  if (isInrepoError(error)) {
    const options: InrepoErrorOptions = {};
    if (error.details !== undefined) {
      options.details = redactJson(error.details);
    }
    if (error.hint !== undefined) {
      options.hint = redactCredentials(error.hint);
    }
    if (error.nextCommand !== undefined) {
      options.nextCommand = redactCredentials(error.nextCommand);
    }
    return new InrepoError(
      error.code,
      redactCredentials(error.message),
      options
    );
  }
  return new Error(redactCredentials(error.message));
};

interface MirrorSource {
  /** `<name>@<12-hex sha256 of the config dir>`, recorded in the name trailer. */
  identity: string;
  /** Repo-root relative POSIX path to the mirrored directory, or "" for repo root. */
  relDir: string;
  sourceCommit: string;
  entries: TreeEntry[];
  included: Set<string>;
  excludedCount: number;
}

/** The mirrors declared by the config the source commit itself would load. */
const readCommittedMirrors = async function readCommittedMirrors(
  cwd: string,
  sourceCommit: string
): Promise<InrepoMirror[]> {
  // Same precedence as the loader: inrepo.json, else package.json#inrepo.
  for (const file of ["inrepo.json", "package.json"] as const) {
    const listing = await runGitCapture(["ls-tree", sourceCommit, "--", file], {
      cwd,
      env: hostEnv(),
    });
    if (!listing) {
      continue;
    }
    const [mode = "", type = "", oid = ""] = (
      listing.split("\t")[0] ?? ""
    ).split(" ");
    if (type !== "blob" || (mode !== "100644" && mode !== "100755")) {
      throw new InrepoError(
        "CONFIG_INVALID",
        `${file} is not a regular file at ${short(sourceCommit)}`,
        { details: { file } }
      );
    }
    const text = await runGitCapture(["cat-file", "blob", oid], {
      cwd,
      env: hostEnv(),
      trim: false,
    });
    return mirrorsFromConfigText(text, file, cwd);
  }
  return [];
};

/**
 * The filters come from the config on disk. Refuse unless the source commit's
 * own config declares exactly the same mirror, so an uncommitted edit, a
 * deleted or shadowed config file, or another branch's `--ref` cannot publish
 * files that commit's config excludes.
 */
const assertConfigMatchesSource = async function assertConfigMatchesSource(
  cwd: string,
  mirror: InrepoMirror,
  sourceCommit: string,
  ref: string
): Promise<void> {
  let committed: InrepoMirror | undefined;
  let reason = "";
  try {
    committed = (await readCommittedMirrors(cwd, sourceCommit)).find(
      (m) => m.name === mirror.name
    );
  } catch (error) {
    reason = ` (${error instanceof Error ? error.message : String(error)})`;
  }
  if (committed == null || !isDeepStrictEqual(committed, mirror)) {
    throw new InrepoError(
      "CONFIG_INVALID",
      `Mirror "${mirror.name}" in the config on disk does not match the one committed at ${JSON.stringify(ref)} (${short(sourceCommit)})${reason}. ` +
        `Commit the config, or check out ${JSON.stringify(ref)}, so the filters match the files being published.`,
      {
        details: { mirror: mirror.name, ref, sourceCommit },
        hint: "Commit the config, or check out the revision you are publishing.",
      }
    );
  }
};

/** Resolve and filter the source tree; touches nothing outside the host repository. */
const prepareSource = async function prepareSource(
  cwd: string,
  mirror: InrepoMirror,
  ref: string
): Promise<MirrorSource> {
  const { identity, relDir, sourceCommit, tree } = await resolveSourceTree(
    cwd,
    mirror,
    ref
  );
  await assertConfigMatchesSource(cwd, mirror, sourceCommit, ref);
  const entries = await listTree(cwd, tree);
  const selection = selectMirrorPaths(
    entries.map((e) => e.path),
    mirror.keep,
    mirror.exclude
  );
  if (selection.included.length === 0) {
    throw new InrepoError(
      "CONFIG_INVALID",
      `Mirror "${mirror.name}" would publish no files; check its keep and exclude lists`,
      { details: { mirror: mirror.name } }
    );
  }
  const included = new Set(selection.included);
  assertPublishable(
    mirror,
    entries.filter((e) => included.has(e.path))
  );
  return {
    entries,
    excludedCount: selection.excluded.length,
    identity,
    included,
    relDir,
    sourceCommit,
  };
};

/** Extract the verified source commit recorded on `tip`, or null when `tip` is not a matching mirror commit. */
const readPreviousMirrorSource = async function readPreviousMirrorSource(
  scratch: Scratch,
  tip: string,
  tipTree: string,
  sourceCommitLength: number,
  identity: string
): Promise<string | null> {
  const trailers = await readMirrorTrailers(scratch, tip);
  const oid = new RegExp(`^[0-9a-f]{${sourceCommitLength}}$`, "u");
  if (
    trailers.source == null ||
    !oid.test(trailers.source) ||
    trailers.tree !== tipTree ||
    trailers.name !== identity
  ) {
    return null;
  }
  return trailers.source;
};

const publish = async function publish(
  cwd: string,
  mirror: InrepoMirror,
  opts: MirrorOptions,
  source: MirrorSource,
  scratch: Scratch
): Promise<MirrorResult> {
  const { sourceCommit, entries, identity, included, relDir } = source;
  const preserveAuthors = mirror.history === "authors";
  if (!preserveAuthors && opts.since !== undefined) {
    throw new InrepoError(
      "USAGE",
      `Mirror "${mirror.name}": --since can only be used with mirrors configured with "history": "authors".`,
      { details: { mirror: mirror.name, since: opts.since } }
    );
  }

  const ref = `refs/heads/${mirror.branch}`;
  await runGit(["check-ref-format", ref], { env: scratch.env });
  const url = resolveTargetUrl(cwd, mirror.git);
  await addTargetRemote(scratch, url);
  const newTree = await writeFilteredTree(scratch, entries, included);

  let tip: string | null;
  try {
    tip = await readTargetTip(scratch, ref);
  } catch (error) {
    throw upstreamError(
      error instanceof Error ? error : new Error(String(error)),
      url,
      mirror.branch
    );
  }
  const tipTree =
    tip == null
      ? null
      : await scratchCapture(scratch, ["rev-parse", `${tip}^{tree}`]);
  const base = {
    excludedCount: source.excludedCount,
    includedCount: included.size,
    previousTip: tip,
    sourceCommit,
  };
  if (!preserveAuthors && tipTree === newTree) {
    return {
      ...base,
      changes: [],
      commit: null,
      commitCount: 0,
      pushed: false,
      upToDate: true,
    };
  }
  if (tip != null && tipTree != null && !opts.overwrite) {
    await assertSafeToPublish(
      cwd,
      scratch,
      mirror,
      tip,
      tipTree,
      sourceCommit,
      identity
    );
  }

  const changes = await listChanges(scratch, tipTree, newTree);
  const env = await commitEnv(cwd, scratch);

  let commit: string;
  let commitCount = 1;
  let authors: MirrorAuthorCount[] | undefined;

  if (preserveAuthors) {
    const committerName = env.GIT_COMMITTER_NAME?.trim() ?? "";
    const committerEmail = env.GIT_COMMITTER_EMAIL?.trim() ?? "";
    if (!committerName || !committerEmail) {
      throw new InrepoError(
        "CONFIG_INVALID",
        `Mirror "${mirror.name}": committer identity is not configured; set GIT_COMMITTER_NAME and GIT_COMMITTER_EMAIL or git user.name and user.email.`,
        { details: { mirror: mirror.name } }
      );
    }
    const previousSource =
      tip != null && tipTree != null
        ? await readPreviousMirrorSource(
            scratch,
            tip,
            tipTree,
            sourceCommit.length,
            identity
          )
        : null;
    const replayBase = await resolveReplayBase({
      cwd,
      hostEnv: hostEnv(),
      mirror,
      overwrite: opts.overwrite,
      previousSource,
      since: opts.since,
      sourceCommit,
      tip,
    });
    const replay = await replayAuthorHistory({
      base: replayBase,
      committerEmail,
      committerName,
      cwd,
      expectedTipTree: newTree,
      hostEnv: hostEnv(),
      identity,
      listTreeAt: async (commitSha: string) => {
        const spec =
          relDir === "" ? `${commitSha}^{tree}` : `${commitSha}:${relDir}`;
        const treeOid = await tryCapture(
          ["rev-parse", "--verify", "--end-of-options", spec],
          cwd
        );
        if (treeOid == null) {
          return null;
        }
        const treeType = await tryCapture(["cat-file", "-t", treeOid], cwd);
        if (treeType !== "tree") {
          return null;
        }
        return await listTree(cwd, treeOid);
      },
      message: opts.message,
      mirror,
      mirrorNameTrailer: MIRROR_NAME_TRAILER,
      mirrorSourceTrailer: MIRROR_SOURCE_TRAILER,
      mirrorTreeTrailer: MIRROR_TREE_TRAILER,
      relDir,
      scratch,
      sourceCommit,
      tip,
      tipTree,
    });
    if (replay.commit == null || replay.commitCount === 0) {
      return {
        ...base,
        changes: [],
        commit: null,
        commitCount: 0,
        pushed: false,
        upToDate: true,
      };
    }
    ({ authors, commit, commitCount } = replay);
  } else {
    const commitArgs = [
      "-c",
      "user.useConfigOnly=true",
      // The message is passed as UTF-8; record it as such.
      "-c",
      "i18n.commitEncoding=UTF-8",
      "commit-tree",
      newTree,
    ];
    if (tip != null) {
      commitArgs.push("-p", tip);
    }
    commitArgs.push(
      "-m",
      opts.message ?? `Mirror ${short(sourceCommit)}`,
      "-m",
      `${MIRROR_SOURCE_TRAILER}: ${sourceCommit}\n${MIRROR_TREE_TRAILER}: ${newTree}\n${MIRROR_NAME_TRAILER}: ${identity}`
    );
    commit = await runGitCapture(commitArgs, {
      cwd: scratch.dir,
      env,
    });
  }

  if (!opts.dryRun) {
    // The lease makes the push fail if the branch moved, or appeared, since it was read.
    try {
      await runGit(
        [
          "push",
          "-q",
          `--force-with-lease=${ref}:${tip ?? ""}`,
          TARGET_REMOTE,
          `${commit}:${ref}`,
        ],
        { cwd: scratch.dir, env: scratch.env }
      );
    } catch (error) {
      throw upstreamError(
        error instanceof Error ? error : new Error(String(error)),
        url,
        mirror.branch
      );
    }
  }
  const outcome: MirrorResult = {
    ...base,
    changes,
    commit,
    commitCount,
    pushed: !opts.dryRun,
    upToDate: false,
  };
  if (authors !== undefined) {
    outcome.authors = authors;
  }
  return outcome;
};

/**
 * Publish a filtered snapshot of `mirror.directory` at `opts.ref` to the
 * mirror's target branch as one commit on top of its current tip. Never
 * rewrites target history.
 */
export const runMirror = async function runMirror(
  cwd: string,
  mirror: InrepoMirror,
  opts: MirrorOptions
): Promise<MirrorResult> {
  let dir: string | null = null;
  try {
    const source = await prepareSource(cwd, mirror, opts.ref);
    dir = await mkdtemp(nodePath.join(tmpdir(), "inrepo-mirror-"));
    const scratch = await initScratchRepo(cwd, dir);
    return await publish(cwd, mirror, opts, source, scratch);
  } catch (error) {
    // Git errors echo the target URL. Rethrow a redacted copy only: the
    // original (with any embedded token) must not travel on as `cause`,
    // where error reporting and telemetry would read it.
    throw redactedError(
      error instanceof Error ? error : new Error(String(error))
    );
  } finally {
    if (dir != null) {
      await rm(dir, { force: true, recursive: true });
    }
  }
};
