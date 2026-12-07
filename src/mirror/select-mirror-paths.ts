import { parseExcludeEntries } from "../git/apply-vendor-excludes.js";
import { normalizeRepositoryDirectory } from "../registry/normalize-repository-directory.js";

/** Directory prefixes along rel (e.g. "a/b/c" -> ["a", "a/b"]). */
const ancestorDirectories = function ancestorDirectories(
  relPosix: string
): string[] {
  const parts = relPosix.split("/");
  const out: string[] = [];
  for (let i = 1; i < parts.length; i += 1) {
    out.push(parts.slice(0, i).join("/"));
  }
  return out;
};

const underPrefix = function underPrefix(
  relPosix: string,
  prefix: string
): boolean {
  return relPosix === prefix || relPosix.startsWith(`${prefix}/`);
};

/**
 * Normalize a literal `keep` or `exclude` path so it compares equal to git's
 * paths (`./a//b/` becomes `a/b`). Rejects `..`, absolute paths, backslashes,
 * and entries that name the mirror root itself.
 */
const normalizeLiteral = function normalizeLiteral(
  raw: string,
  label: string
): string {
  const normalized = normalizeRepositoryDirectory(raw, label);
  if (normalized == null) {
    throw new Error(
      `${label} entry ${JSON.stringify(raw)} must name a path inside the mirror directory`
    );
  }
  return normalized;
};

export interface MirrorSelection {
  /** Paths that will be published. */
  included: string[];
  /** Paths left out by `keep` or `exclude`. */
  excluded: string[];
}

export interface MirrorPathMatcher {
  /** True when `relPosix` (relative to the mirror directory) is published. */
  isIncluded: (relPosix: string) => boolean;
}

/**
 * Compile `keep` and `exclude` once so large trees or multi-commit history
 * replays can test paths repeatedly without reparsing regexes.
 */
export const createMirrorPathMatcher = function createMirrorPathMatcher(
  keep: string[],
  exclude: string[]
): MirrorPathMatcher {
  const keepPrefixes = keep.map((k) => normalizeLiteral(k, "keep"));
  const parsed = parseExcludeEntries(exclude);
  const { regexes } = parsed;
  const literals = parsed.literals.map((lit) =>
    normalizeLiteral(lit, "exclude")
  );

  const isExcluded = (relPosix: string): boolean => {
    if (literals.some((lit) => underPrefix(relPosix, lit))) {
      return true;
    }
    if (regexes.length === 0) {
      return false;
    }
    const candidates = [relPosix, ...ancestorDirectories(relPosix)];
    return regexes.some((re) =>
      candidates.some((candidate) => {
        re.lastIndex = 0;
        return re.test(candidate);
      })
    );
  };

  return {
    isIncluded(relPosix: string): boolean {
      const kept =
        keepPrefixes.length === 0 ||
        keepPrefixes.some((prefix) => underPrefix(relPosix, prefix));
      return kept && !isExcluded(relPosix);
    },
  };
};

/**
 * Decide which committed file paths a mirror publishes. Uses the same rules as
 * vendored-module filtering: `keep` prefixes first, then `exclude` literals
 * (a file or a whole directory) and `/regex/` patterns, which match a file or
 * any of its parent directories. Throws on entries that could silently match
 * nothing because of how they are spelled.
 */
export const selectMirrorPaths = function selectMirrorPaths(
  paths: string[],
  keep: string[],
  exclude: string[]
): MirrorSelection {
  const matcher = createMirrorPathMatcher(keep, exclude);
  const included: string[] = [];
  const excluded: string[] = [];
  for (const relPosix of paths) {
    if (matcher.isIncluded(relPosix)) {
      included.push(relPosix);
    } else {
      excluded.push(relPosix);
    }
  }
  return { excluded, included };
};
