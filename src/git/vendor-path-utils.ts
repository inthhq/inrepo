import { lstat, realpath, rm } from "node:fs/promises";
import nodePath from "node:path";

const isOutside = function isOutside(rel: string): boolean {
  return (
    rel === ".." ||
    rel.startsWith(`..${nodePath.sep}`) ||
    nodePath.isAbsolute(rel)
  );
};

/** Resolve `relPosix` under `destRoot` and ensure it stays inside the vendor tree. */
export const assertSafeUnderDest = function assertSafeUnderDest(
  destRoot: string,
  relPosix: string
): string {
  const abs = nodePath.resolve(destRoot, ...relPosix.split("/"));
  const rel = nodePath.relative(destRoot, abs);
  if (rel === "") {
    throw new Error(
      `Refusing to use the entire vendor directory as a path: ${JSON.stringify(relPosix)}`
    );
  }
  if (isOutside(rel)) {
    throw new Error(
      `Unsafe path (outside vendor dir): ${JSON.stringify(relPosix)}`
    );
  }
  return abs;
};

/**
 * Remove `abs` if it exists, refusing when a symlinked parent leads outside
 * `destRoot` (which must already be a real path). A symlink at `abs` itself is
 * removed, not followed.
 */
export const removeUnderDest = async function removeUnderDest(
  destRoot: string,
  abs: string
): Promise<void> {
  try {
    await lstat(abs);
  } catch (error) {
    if (
      error instanceof Error &&
      "code" in error &&
      (error.code === "ENOENT" || error.code === "ENOTDIR")
    ) {
      return;
    }
    throw error;
  }
  const realParent = await realpath(nodePath.dirname(abs));
  if (isOutside(nodePath.relative(destRoot, realParent))) {
    throw new Error(
      `Unsafe path (symlinked outside vendor dir): ${JSON.stringify(nodePath.relative(destRoot, abs))}`
    );
  }
  await rm(abs, { force: true, recursive: true });
};
