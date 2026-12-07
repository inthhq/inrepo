import { readFile } from "node:fs/promises";
import nodePath from "node:path";

import { InrepoError } from "../cli/errors.js";
import { runGitCapture } from "../git/run-git-capture.js";
import { runGitBytes, runGitInput } from "../git/run-git-input.js";
import type { InrepoMirror } from "../types/inrepo-mirror.js";
import { createMirrorPathMatcher } from "./select-mirror-paths.js";

const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const lossyUtf8 = new TextDecoder("utf-8", { ignoreBOM: true });

const PASS1_REF = "refs/inrepo-tmp/pass1";
const FINAL_REF = "refs/inrepo-tmp/final";

export interface MirrorAuthorCount {
  count: number;
  email: string;
  name: string;
}

export interface ReplayHistoryResult {
  authors: MirrorAuthorCount[];
  commit: string | null;
  commitCount: number;
}

export interface ReplayTreeEntry {
  mode: string;
  oid: string;
  path: string;
  type: string;
  validPath: boolean;
}

interface RawDiffEntry {
  mode: string;
  oid: string;
  path: string;
  status: string;
  validPath: boolean;
}

interface SourceCommitRecord {
  authorDate: string;
  authorEmail: string;
  authorName: string;
  committerDate: string;
  diffs: RawDiffEntry[];
  parents: string[];
  sha: string;
}

export interface ReplayScratch {
  dir: string;
  env: NodeJS.ProcessEnv;
}

export interface ReplayHistoryParams {
  base: string | null;
  committerEmail: string;
  committerName: string;
  cwd: string;
  expectedTipTree: string;
  hostEnv: NodeJS.ProcessEnv;
  identity: string;
  listTreeAt: (commitSha: string) => Promise<ReplayTreeEntry[] | null>;
  message?: string;
  mirror: InrepoMirror;
  mirrorNameTrailer: string;
  mirrorSourceTrailer: string;
  mirrorTreeTrailer: string;
  relDir: string;
  scratch: ReplayScratch;
  sourceCommit: string;
  tip: string | null;
  tipTree: string | null;
}

const short = (sha: string): string => sha.slice(0, 7);

/** Strip characters that would break a git fast-import identity header line. */
const sanitizeIdentity = function sanitizeIdentity(value: string): string {
  return value.replaceAll(/[\r\n<>]/gu, "").trim();
};

/**
 * Quote a POSIX path for git fast-import so spaces, quotes, backslashes, and
 * control characters are transmitted unambiguously.
 */
const quoteFastImportPath = function quoteFastImportPath(
  relPath: string
): string {
  let out = '"';
  for (const ch of relPath) {
    if (ch === "\\") {
      out += "\\\\";
    } else if (ch === '"') {
      out += '\\"';
    } else if (ch === "\n") {
      out += "\\n";
    } else if (ch === "\r") {
      out += "\\r";
    } else if (ch === "\t") {
      out += "\\t";
    } else {
      out += ch;
    }
  }
  out += '"';
  return out;
};

interface DecodedPath {
  path: string;
  validPath: boolean;
}

const decodePathBytes = function decodePathBytes(bytes: Buffer): DecodedPath {
  try {
    return { path: utf8.decode(bytes), validPath: true };
  } catch {
    return { path: lossyUtf8.decode(bytes), validPath: false };
  }
};

/** Relativize a repo-root path under `relDir`; returns null when outside it. */
const underDirectory = function underDirectory(
  repoPath: string,
  relDir: string
): string | null {
  if (!relDir || relDir === ".") {
    return repoPath;
  }
  const prefix = `${relDir}/`;
  if (!repoPath.startsWith(prefix)) {
    return null;
  }
  return repoPath.slice(prefix.length);
};

const assertEntryPublishable = function assertEntryPublishable(
  mirror: InrepoMirror,
  entry: { mode: string; path: string; validPath: boolean }
): void {
  if (!entry.validPath) {
    throw new InrepoError(
      "CONFIG_INVALID",
      `Mirror "${mirror.name}": these paths are not valid UTF-8, so they cannot be filtered safely; rename them or exclude a parent directory: ${entry.path}`,
      { details: { mirror: mirror.name, paths: [entry.path] } }
    );
  }
  if (entry.mode === "160000") {
    throw new InrepoError(
      "CONFIG_INVALID",
      `Mirror "${mirror.name}": submodules cannot be mirrored (their .gitmodules entry stays behind); exclude them: ${entry.path}`,
      { details: { mirror: mirror.name, paths: [entry.path] } }
    );
  }
};

const splitByteBuffer = function splitByteBuffer(
  buf: Buffer,
  delimiter: number
): Buffer[] {
  const parts: Buffer[] = [];
  let start = 0;
  while (start < buf.length) {
    const idx = buf.indexOf(delimiter, start);
    if (idx === -1) {
      parts.push(buf.subarray(start));
      break;
    }
    parts.push(buf.subarray(start, idx));
    start = idx + 1;
  }
  return parts;
};

const parseRawDiffBuffer = function parseRawDiffBuffer(
  buf: Buffer,
  relDir: string
): RawDiffEntry[] {
  const tokens = splitByteBuffer(buf, 0);
  const diffs: RawDiffEntry[] = [];
  let i = 0;
  while (i < tokens.length) {
    const header = (tokens[i] ?? Buffer.alloc(0)).toString("ascii").trim();
    if (!header.startsWith(":") || i + 1 >= tokens.length) {
      i += 1;
      continue;
    }
    const pathBuf = tokens[i + 1] ?? Buffer.alloc(0);
    i += 2;
    const fields = header.slice(1).split(" ");
    const mode = fields[1] ?? "";
    const oid = fields[3] ?? "";
    const status = (fields[4] ?? "").slice(0, 1);
    const decoded = decodePathBytes(pathBuf);
    const relPath = underDirectory(decoded.path, relDir);
    if (relPath == null) {
      continue;
    }
    diffs.push({
      mode,
      oid,
      path: relPath,
      status,
      validPath: decoded.validPath,
    });
  }
  return diffs;
};

/**
 * Read every commit in `base..sourceCommit` (or all ancestors of `sourceCommit`
 * when `base` is null) in topological order from oldest to newest, with each
 * commit's raw diff against its first parent.
 */
const readCommitHistory = async function readCommitHistory(
  cwd: string,
  hostEnv: NodeJS.ProcessEnv,
  base: string | null,
  sourceCommit: string,
  relDir: string
): Promise<SourceCommitRecord[]> {
  const range = base == null ? sourceCommit : `${base}..${sourceCommit}`;
  const raw = await runGitBytes(
    [
      "log",
      "--topo-order",
      "--reverse",
      "--root",
      "--raw",
      "-z",
      "--diff-merges=first-parent",
      "--no-renames",
      "--no-abbrev",
      "--date=raw",
      "--format=%x1e%H%x1f%P%x1f%an%x1f%ae%x1f%ad%x1f%cd%x1f",
      range,
    ],
    { cwd, env: hostEnv }
  );

  const commits: SourceCommitRecord[] = [];
  for (const chunk of splitByteBuffer(raw, 0x1e)) {
    if (chunk.length === 0) {
      continue;
    }
    const fields: Buffer[] = [];
    let start = 0;
    for (let f = 0; f < 6; f += 1) {
      const idx = chunk.indexOf(0x1f, start);
      if (idx === -1) {
        break;
      }
      fields.push(chunk.subarray(start, idx));
      start = idx + 1;
    }
    if (fields.length < 6) {
      continue;
    }
    const sha = (fields[0] ?? Buffer.alloc(0)).toString("ascii").trim();
    const parentsRaw = (fields[1] ?? Buffer.alloc(0)).toString("ascii").trim();
    const authorName = (fields[2] ?? Buffer.alloc(0)).toString("utf-8");
    const authorEmail = (fields[3] ?? Buffer.alloc(0)).toString("utf-8");
    const authorDate = (fields[4] ?? Buffer.alloc(0)).toString("ascii").trim();
    const committerDate = (fields[5] ?? Buffer.alloc(0))
      .toString("ascii")
      .trim();
    const diffBuf = chunk.subarray(start);
    commits.push({
      authorDate,
      authorEmail,
      authorName,
      committerDate,
      diffs: parseRawDiffBuffer(diffBuf, relDir),
      parents: parentsRaw ? parentsRaw.split(" ") : [],
      sha,
    });
  }
  return commits;
};

const readSingleCommitMeta = async function readSingleCommitMeta(
  cwd: string,
  hostEnv: NodeJS.ProcessEnv,
  commitSha: string
): Promise<SourceCommitRecord> {
  const raw = await runGitCapture(
    [
      "log",
      "-1",
      "--date=raw",
      "--format=%H%x1f%P%x1f%an%x1f%ae%x1f%ad%x1f%cd",
      commitSha,
    ],
    { cwd, env: hostEnv }
  );
  const [
    sha = commitSha,
    parentsRaw = "",
    authorName = "",
    authorEmail = "",
    authorDate = "0 +0000",
    committerDate = authorDate,
  ] = raw.split("\u001F");
  return {
    authorDate: authorDate.trim(),
    authorEmail,
    authorName,
    committerDate: committerDate.trim(),
    diffs: [],
    parents: parentsRaw.trim() ? parentsRaw.trim().split(" ") : [],
    sha: sha.trim(),
  };
};

const tryCaptureHost = async function tryCaptureHost(
  args: string[],
  cwd: string,
  hostEnv: NodeJS.ProcessEnv
): Promise<string | null> {
  try {
    return await runGitCapture(args, { cwd, env: hostEnv });
  } catch {
    return null;
  }
};

/**
 * Decide which source commit marks the boundary already present on the target.
 * Returns null when the full history of `sourceCommit` should be replayed.
 */
export const resolveReplayBase = async function resolveReplayBase(params: {
  cwd: string;
  hostEnv: NodeJS.ProcessEnv;
  mirror: InrepoMirror;
  overwrite: boolean;
  previousSource: string | null;
  since?: string;
  sourceCommit: string;
  tip: string | null;
}): Promise<string | null> {
  const {
    cwd,
    hostEnv,
    mirror,
    overwrite,
    previousSource,
    since,
    sourceCommit,
    tip,
  } = params;

  if (since !== undefined) {
    if (previousSource != null && !overwrite) {
      throw new InrepoError(
        "USAGE",
        `Mirror "${mirror.name}": --since cannot be used on an incremental mirror run without --overwrite (the target already tracks ${short(previousSource)}).`,
        {
          details: { mirror: mirror.name, previousSource, since },
          hint: "Omit --since for incremental runs, or pass --overwrite to start from a new base.",
        }
      );
    }
    const resolved = await tryCaptureHost(
      ["rev-parse", "--verify", "--end-of-options", `${since}^{commit}`],
      cwd,
      hostEnv
    );
    if (resolved == null) {
      throw new InrepoError(
        "USAGE",
        `Cannot resolve --since ${JSON.stringify(since)} to a commit`,
        { details: { since } }
      );
    }
    const isAncestor = await tryCaptureHost(
      ["merge-base", "--is-ancestor", resolved, sourceCommit],
      cwd,
      hostEnv
    );
    if (isAncestor == null) {
      const shallow = await tryCaptureHost(
        ["rev-parse", "--is-shallow-repository"],
        cwd,
        hostEnv
      );
      if (shallow === "true") {
        throw new InrepoError(
          "MIRROR_HISTORY_MISSING",
          `Mirror "${mirror.name}": this clone is shallow, so inrepo cannot verify that ${short(sourceCommit)} descends from --since ${short(resolved)}. Fetch full history (for example, actions/checkout with fetch-depth: 0).`,
          { details: { mirror: mirror.name, since: resolved } }
        );
      }
      throw new InrepoError(
        "USAGE",
        `Mirror "${mirror.name}": --since ${JSON.stringify(since)} (${short(resolved)}) is not an ancestor of ${short(sourceCommit)}.`,
        { details: { mirror: mirror.name, since: resolved, sourceCommit } }
      );
    }
    return resolved;
  }

  if (previousSource != null) {
    const isAncestor = await tryCaptureHost(
      ["merge-base", "--is-ancestor", previousSource, sourceCommit],
      cwd,
      hostEnv
    );
    if (isAncestor != null) {
      return previousSource;
    }
    return null;
  }

  if (tip != null) {
    const isLocalAncestor = await tryCaptureHost(
      ["merge-base", "--is-ancestor", tip, sourceCommit],
      cwd,
      hostEnv
    );
    if (isLocalAncestor != null) {
      return tip;
    }
  }

  return null;
};

/**
 * Pass 1: build the exact filtered tree for every source commit in `commits`
 * via one `git fast-import` run, then return `sourceSha -> treeOid | null`
 * (null when the commit's filtered tree is empty).
 */
const buildFilteredTrees = async function buildFilteredTrees(
  params: ReplayHistoryParams,
  commits: SourceCommitRecord[],
  rangeSet: Set<string>,
  emptyTreeOid: string
): Promise<Map<string, string>> {
  const { listTreeAt, mirror, scratch } = params;
  const matcher = createMirrorPathMatcher(mirror.keep, mirror.exclude);
  const lines: string[] = [];
  const markForSource = new Map<string, number | null>();
  const sourceByMark = new Map<number, string>();
  let nextMark = 1;

  for (const commit of commits) {
    const [firstParent] = commit.parents;
    const isRoot = commit.parents.length === 0;
    const isInterior = firstParent !== undefined && rangeSet.has(firstParent);

    if (isInterior) {
      const includedDiffs = commit.diffs.filter((d) =>
        matcher.isIncluded(d.path)
      );
      if (includedDiffs.length === 0) {
        markForSource.set(commit.sha, markForSource.get(firstParent) ?? null);
        continue;
      }
      for (const diff of includedDiffs) {
        if (diff.status !== "D") {
          assertEntryPublishable(mirror, diff);
        }
      }
      const parentMark = markForSource.get(firstParent) ?? null;
      const mark = nextMark;
      nextMark += 1;
      if (parentMark == null) {
        lines.push(`reset ${PASS1_REF}`);
      }
      lines.push(
        `commit ${PASS1_REF}`,
        `mark :${mark}`,
        "committer inrepo <inrepo@local> 0 +0000",
        "data 0"
      );
      if (parentMark == null) {
        lines.push("deleteall");
      } else {
        lines.push(`from :${parentMark}`);
      }
      for (const diff of includedDiffs) {
        if (diff.status === "D") {
          lines.push(`D ${quoteFastImportPath(diff.path)}`);
        }
      }
      for (const diff of includedDiffs) {
        if (diff.status !== "D") {
          lines.push(
            `M ${diff.mode} ${diff.oid} ${quoteFastImportPath(diff.path)}`
          );
        }
      }
      lines.push("");
      markForSource.set(commit.sha, mark);
      sourceByMark.set(mark, commit.sha);
      continue;
    }

    // Root or boundary commit: construct the full filtered tree directly.
    let includedEntries: {
      mode: string;
      oid: string;
      path: string;
      validPath: boolean;
    }[];
    if (isRoot) {
      includedEntries = commit.diffs.filter(
        (d) => d.status !== "D" && matcher.isIncluded(d.path)
      );
    } else {
      const fullTree = await listTreeAt(commit.sha);
      if (fullTree == null) {
        markForSource.set(commit.sha, null);
        continue;
      }
      includedEntries = fullTree.filter((e) => matcher.isIncluded(e.path));
    }
    for (const entry of includedEntries) {
      assertEntryPublishable(mirror, entry);
    }

    if (includedEntries.length === 0) {
      markForSource.set(commit.sha, null);
      continue;
    }

    const mark = nextMark;
    nextMark += 1;
    lines.push(
      `reset ${PASS1_REF}`,
      `commit ${PASS1_REF}`,
      `mark :${mark}`,
      "committer inrepo <inrepo@local> 0 +0000",
      "data 0",
      "deleteall"
    );
    for (const entry of includedEntries) {
      lines.push(
        `M ${entry.mode} ${entry.oid} ${quoteFastImportPath(entry.path)}`
      );
    }
    lines.push("");
    markForSource.set(commit.sha, mark);
    sourceByMark.set(mark, commit.sha);
  }

  const treeBySource = new Map<string, string>();
  if (sourceByMark.size === 0) {
    for (const commit of commits) {
      treeBySource.set(commit.sha, emptyTreeOid);
    }
    return treeBySource;
  }

  const marksPath = nodePath.join(scratch.dir, "pass1.marks");
  lines.push("done", "");
  await runGitInput(
    ["fast-import", "--quiet", `--export-marks=${marksPath}`],
    lines.join("\n"),
    { cwd: scratch.dir, env: scratch.env }
  );

  const marksText = await readFile(marksPath, "utf-8");
  const commitOidByMark = new Map<number, string>();
  const allOids: string[] = [];
  for (const line of marksText.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed.startsWith(":")) {
      continue;
    }
    const [markToken, oid] = trimmed.split(" ");
    if (!markToken || !oid) {
      continue;
    }
    const markNum = Math.trunc(Number(markToken.slice(1)));
    commitOidByMark.set(markNum, oid);
    allOids.push(oid);
  }

  const treeLines = await runGitInput(
    ["log", "--no-walk", "--stdin", "--format=%H %T"],
    `${allOids.join("\n")}\n`,
    { cwd: scratch.dir, env: scratch.env }
  );
  const treeByCommitOid = new Map<string, string>();
  for (const line of treeLines.split("\n")) {
    const [oid, tree] = line.trim().split(" ");
    if (oid && tree) {
      treeByCommitOid.set(oid, tree);
    }
  }

  for (const commit of commits) {
    const mark = markForSource.get(commit.sha) ?? null;
    if (mark == null) {
      treeBySource.set(commit.sha, emptyTreeOid);
      continue;
    }
    const tmpOid = commitOidByMark.get(mark);
    const tree = tmpOid
      ? (treeByCommitOid.get(tmpOid) ?? emptyTreeOid)
      : emptyTreeOid;
    treeBySource.set(commit.sha, tree);
  }
  return treeBySource;
};

const formatCommitMessage = function formatCommitMessage(params: {
  identity: string;
  mirrorNameTrailer: string;
  mirrorSourceTrailer: string;
  mirrorTreeTrailer: string;
  sourceSha: string;
  subject?: string;
  treeOid: string;
}): string {
  const subject = params.subject ?? `Mirror ${short(params.sourceSha)}`;
  return (
    `${subject}\n\n` +
    `${params.mirrorSourceTrailer}: ${params.sourceSha}\n` +
    `${params.mirrorTreeTrailer}: ${params.treeOid}\n` +
    `${params.mirrorNameTrailer}: ${params.identity}\n`
  );
};

/**
 * Replay the commit DAG from `base..sourceCommit` onto `tip`, preserving each
 * commit's author and dates while filtering every commit's tree and keeping
 * commit messages sanitized.
 */
export const replayAuthorHistory = async function replayAuthorHistory(
  params: ReplayHistoryParams
): Promise<ReplayHistoryResult> {
  const {
    base,
    committerEmail,
    committerName,
    cwd,
    expectedTipTree,
    hostEnv,
    identity,
    message,
    mirror,
    mirrorNameTrailer,
    mirrorSourceTrailer,
    mirrorTreeTrailer,
    relDir,
    scratch,
    sourceCommit,
    tip,
    tipTree,
  } = params;

  const commits = await readCommitHistory(
    cwd,
    hostEnv,
    base,
    sourceCommit,
    relDir
  );
  const emptyTreeOid = await runGitInput(["mktree"], "", {
    cwd: scratch.dir,
    env: scratch.env,
  });

  if (commits.length === 0 && tipTree === expectedTipTree) {
    return { authors: [], commit: null, commitCount: 0 };
  }

  const rangeSet = new Set(commits.map((c) => c.sha));
  const treeBySource =
    commits.length > 0
      ? await buildFilteredTrees(params, commits, rangeSet, emptyTreeOid)
      : new Map<string, string>();

  // Pass 2: build the final commit DAG with exact trailers and authors.
  const mirroredOf = new Map<string, string | null>();
  const mirroredTreeOf = new Map<string, string | null>();
  if (tip != null) {
    mirroredTreeOf.set(tip, tipTree);
  }

  const safeCommitterName = sanitizeIdentity(committerName);
  const safeCommitterEmail = sanitizeIdentity(committerEmail);
  const authorTotals = new Map<string, MirrorAuthorCount>();
  const fastImportLines: string[] = [];
  let nextMark = 1;
  let emittedCount = 0;

  const recordAuthor = (name: string, email: string): void => {
    const key = `${name}\0${email}`;
    const existing = authorTotals.get(key);
    if (existing) {
      existing.count += 1;
    } else {
      authorTotals.set(key, { count: 1, email, name });
    }
  };

  const emitCommit = (
    commit: SourceCommitRecord,
    treeOid: string,
    mappedParents: string[],
    subjectOverride?: string
  ): string => {
    const mark = nextMark;
    nextMark += 1;
    emittedCount += 1;

    const authorName = sanitizeIdentity(commit.authorName) || safeCommitterName;
    const authorEmail =
      sanitizeIdentity(commit.authorEmail) || safeCommitterEmail;
    recordAuthor(authorName, authorEmail);

    const body = formatCommitMessage({
      identity,
      mirrorNameTrailer,
      mirrorSourceTrailer,
      mirrorTreeTrailer,
      sourceSha: commit.sha,
      subject: subjectOverride,
      treeOid,
    });
    const bodyBytes = Buffer.byteLength(body, "utf-8");

    if (mappedParents.length === 0) {
      fastImportLines.push(`reset ${FINAL_REF}`);
    }
    fastImportLines.push(
      `commit ${FINAL_REF}`,
      `mark :${mark}`,
      `author ${authorName} <${authorEmail}> ${commit.authorDate}`,
      `committer ${authorName} <${authorEmail}> ${commit.committerDate}`,
      `data ${bodyBytes}`,
      body
    );
    if (mappedParents.length > 0) {
      fastImportLines.push(`from ${mappedParents[0]}`);
      for (const parent of mappedParents.slice(1)) {
        fastImportLines.push(`merge ${parent}`);
      }
    }
    if (treeOid === emptyTreeOid) {
      fastImportLines.push("deleteall", "");
    } else {
      fastImportLines.push("deleteall", `M 040000 ${treeOid} ""`, "");
    }

    const ref = `:${mark}`;
    mirroredTreeOf.set(ref, treeOid);
    return ref;
  };

  for (const commit of commits) {
    const treeOid = treeBySource.get(commit.sha) ?? emptyTreeOid;

    const mappedParents: string[] = [];
    const seenParents = new Set<string>();
    for (const parent of commit.parents) {
      const mapped = rangeSet.has(parent)
        ? (mirroredOf.get(parent) ?? null)
        : tip;
      if (mapped != null && !seenParents.has(mapped)) {
        seenParents.add(mapped);
        mappedParents.push(mapped);
      }
    }

    // Before any mirrored files exist on this branch, skip empty root commits.
    // Once a parent exists, preserve empty trees if they actually delete files.
    if (treeOid === emptyTreeOid && mappedParents.length === 0) {
      mirroredOf.set(commit.sha, null);
      continue;
    }

    // Skip single-parent commits whose filtered tree is identical to their
    // parent's mirrored tree (for example, test-only or excluded-only commits).
    if (
      mappedParents.length === 1 &&
      mirroredTreeOf.get(mappedParents[0] ?? "") === treeOid
    ) {
      mirroredOf.set(commit.sha, mappedParents[0] ?? null);
      continue;
    }

    const subject =
      commit.sha === sourceCommit && message !== undefined
        ? message
        : undefined;
    const ref = emitCommit(commit, treeOid, mappedParents, subject);
    mirroredOf.set(commit.sha, ref);
  }

  let finalRef = mirroredOf.get(sourceCommit) ?? null;

  // If the replay range was empty (e.g. `--since HEAD`) or every commit in the
  // range touched only excluded paths relative to its parent, yet the target
  // tip still differs from `expectedTipTree`, publish one commit for
  // `sourceCommit` so the target matches the source.
  if ((finalRef == null || finalRef === tip) && tipTree !== expectedTipTree) {
    const tipCommit =
      commits.at(-1) ??
      (await readSingleCommitMeta(cwd, hostEnv, sourceCommit));
    finalRef = emitCommit(
      tipCommit,
      expectedTipTree,
      tip == null ? [] : [tip],
      message
    );
  }

  if (emittedCount === 0 || finalRef == null || finalRef === tip) {
    return { authors: [], commit: null, commitCount: 0 };
  }

  // Ensure FINAL_REF points at `finalRef` (in case a skipped branch commit
  // left another mark later in the stream).
  if (finalRef.startsWith(":")) {
    fastImportLines.push(`reset ${FINAL_REF}`, `from ${finalRef}`, "");
  }
  fastImportLines.push("done", "");

  await runGitInput(["fast-import", "--quiet"], fastImportLines.join("\n"), {
    cwd: scratch.dir,
    env: scratch.env,
  });

  const finalCommit = await runGitCapture(["rev-parse", FINAL_REF], {
    cwd: scratch.dir,
    env: scratch.env,
  });
  const finalTree = await runGitCapture(
    ["rev-parse", `${finalCommit}^{tree}`],
    {
      cwd: scratch.dir,
      env: scratch.env,
    }
  );
  if (finalTree !== expectedTipTree) {
    throw new Error(
      `Mirror "${mirror.name}": history replay produced tree ${short(finalTree)}, expected ${short(expectedTipTree)}; nothing was pushed`
    );
  }

  const authors = [...authorTotals.values()].toSorted(
    (a, b) => b.count - a.count || a.name.localeCompare(b.name)
  );
  return {
    authors,
    commit: finalCommit,
    commitCount: emittedCount,
  };
};
